'use strict';
/**
 * Step 10 (SPEC §8.3, §21): the turn-taking hazard model, data/models/turntaking.json, and its numbers-only report
 * data/models/report.md.
 *
 * Rows (§8.3) — one per settled burst B × person P:
 * - bursts: every mined channel is replayed through the live settle rule (fit/settle.js, §8.2 without typing); a
 *   burst is the Director's undecided turns at the deadline, its author the last speech turn's author, `now` the
 *   deadline (the live tick time);
 * - persons: every person with a persona, plus every person with ≥ 200 train messages (stats counts.messages); P is
 *   not the burst's author and posted on the server in the 7 days before `now`;
 * - features: core/features.compute, the live code, over the corpus transcript view (03-segment WindowView, turns up
 *   to `now` only), core/scene.buildScene and core/addressing.analyze (offline: twin HERE, names resolve to humans),
 *   a corpus ActivityView keyed by personId and positioned at `now` (fit/activity.js), P's stats (train split) and,
 *   when step 06 has written it, P's lexicon (`topic`; 0 without it);
 * - label: P posts a speech message in B's channel within H = 300 s after B ends;
 * - split: the conversation of B's last speech turn (step 04); for a low-data person P, B in one of the hold-out
 *   conversations is a test row for P (never train or dev);
 * - sub-sampling (train rows only): every row with `engaged`, `addr` > 0 or y = 1 is kept; the others are kept with
 *   probability 0.2 (deterministic hash of burst × person) and weight 5. Dev and test rows are all kept, weight 1.
 *
 * Fit (fit/irls.js): standardization on the weighted train rows, logit h = b_P + Σ w_k x̃_k + Σ_{addr,aff,engaged}
 * δ_{P,k} x̃_k, L2 λ = 1 on w and λ = 10 on the person offsets (b_P − b0) and δ (shrinkage toward the group b0 =
 * defaultPerson.b), IRLS. The written file is validated by TurnTakingModelSchema and re-read by core/turnTaking
 * loadModel; every metric is computed with the live scorer (turnTaking.hazardOf) on that re-read model.
 *
 * AMENDMENTS A9.3 (fit/recency.js): the train rows are weighted × 0.5^(age / half-life) before the end of train, and a
 * per-person recalibration (logit h = a + s · logit h_model, penalty toward the identity) is fitted on the last 8 weeks
 * of train; both go into the model file and the live scorer applies the recalibration. The half-life is chosen on the
 * last train quarter only (never dev or test): for each candidate, the same procedure (recency fit + recalibration on
 * the 8 weeks before the quarter) runs on the train rows before the quarter and is scored by weighted log-loss on the
 * quarter's train rows; the lowest wins.
 *
 * Report: per person AUC, Brier, ECE (10 equal-width bins; equal-count ECE as a diagnostic), nPos on test and dev
 * (train in-sample too), coefficients, calibration table, per-feature distributions and univariate AUCs (leakage /
 * drift check). Logs and report carry ids and numbers only, never message text.
 */
const fs = require('node:fs');
const path = require('node:path');
const { analyze } = require('../../src/core/addressing');
const { FEATURE_NAMES, FEATURE_PARAMS, compute } = require('../../src/core/features');
const { hash32 } = require('../../src/core/rng');
const { buildScene, compileLexicons, isSpeech } = require('../../src/core/scene');
const { loadModel, hazardOf, rawLogitOf } = require('../../src/core/turnTaking');
const {
  GlobalConfigSchema, GlobalStatsSchema, LexiconSchema, PersonStatsSchema, TurnTakingModelSchema, parseOrThrow,
} = require('../../src/data/schemas');
const {
  baseSources, codeHash, hashFile, hashJson, readJsonIfExists, requireManifest, writeJson, writeFileAtomic, progress,
  parisDate, parisMidnight, addDays, round, DAY_MS,
} = require('./lib/common');
const { TRAIN_END } = require('./04-split');
const { openCorpus, getMeta, rowToTurn, TURN_COLUMNS } = require('./lib/corpus');
const { cli } = require('./lib/runner');
const { WindowView, loadPeople } = require('./03-segment');
const { Settler } = require('./fit/settle');
const { ActivityIndex } = require('./fit/activity');
const { RowStore, SPLITS, featureNorm } = require('./fit/rows');
const { fitHazardModel } = require('./fit/irls');
const { auc, calibration, evaluate } = require('./fit/metrics');
const { recencyWeights, fitRecalibration, probabilities, logLoss } = require('./fit/recency');

/** @typedef {import('./lib/runner').StepContext} StepContext */
/** @typedef {import('./lib/runner').Fingerprint} Fingerprint */
/** @typedef {import('../../src/types').Turn} Turn */
/** @typedef {import('../../src/types').Burst} Burst */
/** @typedef {import('../../src/types').PersonStats} PersonStats */
/** @typedef {import('../../src/types').Lexicon} Lexicon */
/** @typedef {import('../../src/types').TurnTakingModel} TurnTakingModel */
/** @typedef {import('./fit/metrics').Metrics} Metrics */
/** @typedef {import('./fit/rows').SplitName} SplitName */

/** §8.3 constants; changing one refits the model (they are part of the fingerprint). */
const PARAMS = Object.freeze({
  horizonSec: 300,
  minMessages: 200,
  activeDays: 7,
  keepRate: 0.2,
  keepWeight: 5,
  lambdaW: 1,
  lambdaP: 10,
  deltaFeatures: /** @type {readonly string[]} */ (Object.freeze(['addr', 'aff', 'engaged'])),
  maxIter: 50,
  /** A9.3: half-life candidates (days, null = none), chosen on the train rows from `validFrom` to the end of train. */
  recency: Object.freeze({ candidates: Object.freeze([null, 720, 540, 365, 270, 180, 120, 90]), validFrom: '2026-04-01' }),
  /**
   * A9.3: per-person recalibration on the last `weeks` of train, penalty λ toward the identity, λ chosen with the
   * half-life on the last train quarter (1e5 ≈ no recalibration).
   */
  recal: Object.freeze({ weeks: 8, lambdas: Object.freeze([10, 100, 1000, 10_000, 100_000]) }),
});
/** Go-live gate of §22.3 (shown in the report, not enforced here). */
const GATE = Object.freeze({ minPositives: 300, auc: 0.75, ece: 0.05 });
const SEP = '\u001f';

const FIT_FILES = ['settle.js', 'activity.js', 'rows.js', 'irls.js', 'metrics.js', 'recency.js'].map((f) => path.join(__dirname, 'fit', f));
const ENGINE_EXTRA = ['core/timing.js', 'core/turnTaking.js'].map((f) => path.join(__dirname, '..', '..', 'src', ...f.split('/')));

/** @param {string} dataDir */
function modelPaths(dataDir) {
  return {
    dir: path.join(dataDir, 'models'),
    model: path.join(dataDir, 'models', 'turntaking.json'),
    report: path.join(dataDir, 'models', 'report.md'),
  };
}

/** @param {string} statsDir @param {string} personId */
const lexiconFile = (statsDir, personId) => path.join(statsDir, `${personId}.lexicon.json`);

/** GlobalConfig.turnTaking.settle defaults (the live config is not read: it may hold secrets). */
function settleConfig() {
  return GlobalConfigSchema.parse({ version: 2 }).turnTaking.settle;
}

/** @param {StepContext} ctx @returns {Fingerprint} */
function fingerprint(ctx) {
  const m04 = requireManifest(ctx.args.dataDir, '04', '10');
  const m05 = requireManifest(ctx.args.dataDir, '05', '10');
  const people = readJsonIfExists(ctx.paths.people);
  // G7 FIX7A §4 (applied G8 B): the fit reads the lexicon's `terms` only (core/features.js `topic`): the fingerprint
  // hashes them alone, so step 15 (formula tics, dates, casing in the same file) never makes step 10 stale
  /** @type {Record<string, string>} */
  const lexicons = {};
  for (const p of /** @type {{ personId: string }[]} */ (people?.persons ?? [])) {
    const lx = readJsonIfExists(lexiconFile(ctx.paths.statsDir, p.personId));
    if (lx) lexicons[p.personId] = hashJson(lx.terms ?? []);
  }
  const inputs = {
    split: m04.outputHash,
    stats: m05.outputHash,
    people: hashFile(ctx.paths.people),
    lexicons,
    params: { ...PARAMS, settle: settleConfig(), features: FEATURE_NAMES, featureParams: FEATURE_PARAMS },
    code: codeHash(baseSources(__filename, ...FIT_FILES, ...ENGINE_EXTRA, path.join(__dirname, '03-segment.js'))),
  };
  return { hash: hashJson(inputs), inputs };
}

/**
 * @typedef {object} PersonInfo
 * @property {string} personId
 * @property {string|null} personaId
 * @property {PersonStats|null} stats
 * @property {Lexicon|null} lexicon
 * @property {boolean} lowData
 */

/**
 * The modeled persons (§8.3): every persona person, plus every other person with ≥ minMessages train messages.
 * @param {StepContext} ctx
 * @param {{ personId: string, personaId: string|null }[]} persons
 * @param {Set<string>} lowData
 * @returns {{ modeled: PersonInfo[], dropped: string[] }}
 */
function modeledPersons(ctx, persons, lowData) {
  /** @type {PersonInfo[]} */
  const modeled = [];
  /** @type {string[]} */
  const dropped = [];
  for (const p of [...persons].sort((a, b) => (a.personId < b.personId ? -1 : a.personId > b.personId ? 1 : 0))) {
    const file = path.join(ctx.paths.statsDir, `${p.personId}.json`);
    const raw = readJsonIfExists(file);
    const stats = raw ? parseOrThrow(PersonStatsSchema, raw, `stats/${p.personId}.json`) : null;
    if (!p.personaId && (stats?.counts.messages ?? 0) < PARAMS.minMessages) {
      dropped.push(p.personId);
      continue;
    }
    const lexRaw = readJsonIfExists(lexiconFile(ctx.paths.statsDir, p.personId));
    const lexicon = lexRaw ? parseOrThrow(LexiconSchema, lexRaw, `stats/${p.personId}.lexicon.json`) : null;
    modeled.push({ personId: p.personId, personaId: p.personaId ?? null, stats, lexicon, lowData: lowData.has(p.personId) });
  }
  return { modeled, dropped };
}

/**
 * @typedef {object} BuildCounts
 * @property {Record<SplitName, number>} bursts  settled bursts with at least one kept row in that split
 * @property {Record<SplitName, number>} rowsSeen  rows before sub-sampling
 * @property {Record<SplitName, number>} rows  rows kept
 * @property {Record<SplitName, number>} positives
 * @property {number} subsampled  train rows kept with weight keepWeight
 * @property {number} dropped  train rows left out by the sub-sampling
 * @property {number} inactive  burst × person pairs skipped: P not active in the previous 7 days
 * @property {number} turnsPerBurst  mean
 * @property {number} channels
 * @property {number|null} trainFrom  first train burst (UTC ms)
 * @property {number|null} trainTo
 */

/**
 * @typedef {object} RowInfo  one kept row, as seen by the `onRow` hook (tests, diagnostics; never logged)
 * @property {Burst} burst
 * @property {string} lastId  the burst's last speech turn (its conversation gives the split)
 * @property {number} now  tick time (the settle deadline)
 * @property {string} personId
 * @property {SplitName} split
 * @property {0|1} y
 * @property {number} wt
 * @property {Float64Array} x  raw features (FEATURE_NAMES order)
 */

/**
 * Rows of the model (see the file header).
 * @param {StepContext} ctx
 * @param {import('../../src/store/db').Db} db
 * @param {PersonInfo[]} modeled
 * @param {{ personId: string, userIds: string[], personaId: string|null }[]} allPersons
 * @param {{ settleByUserId: Record<string, { q80IntraGapMs: number, pBurst2: number }> }} globalStats
 * @param {{ onRow?: (r: RowInfo) => void }} [hooks]  called for every kept row (tests)
 */
function buildRows(ctx, db, modeled, allPersons, globalStats, hooks = {}) {
  const { log } = ctx;
  const people = loadPeople(ctx, db);
  const lex = compileLexicons(null);
  const guildId = String(getMeta(db, 'guildId') ?? '');
  const H = PARAMS.horizonSec * 1000;
  const activeMs = PARAMS.activeDays * DAY_MS;
  const engagedMs = FEATURE_PARAMS.engagedMs;

  // activity: every speech message of every person, any channel, any split (guild-wide presence)
  const activity = new ActivityIndex();
  for (const r of /** @type {Iterable<Record<string, any>>} */ (db.prepare(`SELECT ts, channel_id, person_id FROM messages
      WHERE author_kind = 'human' AND is_command = 0 AND burst_id IS NOT NULL AND person_id IS NOT NULL`).iterate())) {
    activity.add(String(r.person_id), String(r.channel_id), Number(r.ts));
  }
  activity.seal();
  const view = activity.view();

  /** @type {Map<number, { split: SplitName, holdout: boolean }>} */
  const convs = new Map();
  for (const r of db.all('SELECT id, split, holdout FROM convs')) {
    const s = String(r.split);
    if (s === 'train' || s === 'dev' || s === 'test') convs.set(Number(r.id), { split: s, holdout: Number(r.holdout) === 1 });
  }

  // fast lane (§8.2): the turn pings or replies to a persona person (the live analog: a persona explicitly addressed)
  /** @type {Map<string, string>} */
  const personaPersonOfUser = new Map();
  for (const p of allPersons) if (p.personaId) for (const u of p.userIds) personaPersonOfUser.set(u, p.personId);
  /** @param {Turn} t */
  const explicit = (t) => {
    const self = t.author.personId;
    for (const u of t.mentions.userIds) {
      const p = personaPersonOfUser.get(u);
      if (p && p !== self) return true;
    }
    const r = t.replyTo?.authorId ? personaPersonOfUser.get(t.replyTo.authorId) : undefined;
    return Boolean(r && r !== self);
  };
  const settleCfg = settleConfig();
  const settleOf = (/** @type {string} */ id) => globalStats.settleByUserId[id] ?? null;

  const rows = new RowStore(FEATURE_NAMES.length, 1 << 18);
  const zero = () => /** @type {Record<SplitName, number>} */ ({ train: 0, dev: 0, test: 0 });
  /** @type {BuildCounts} */
  const counts = {
    bursts: zero(), rowsSeen: zero(), rows: zero(), positives: zero(), subsampled: 0, dropped: 0, inactive: 0,
    turnsPerBurst: 0, channels: 0, trainFrom: null, trainTo: null,
  };
  let turnsInBursts = 0;
  let burstsTotal = 0;

  const channels = db.all('SELECT id, parent_id FROM channels WHERE mined = 1 AND ingested > 0 ORDER BY id');
  const rowsStmt = db.prepare(`SELECT ${TURN_COLUMNS}, m.conv_id FROM messages m WHERE m.channel_id = ? ORDER BY m.seq`);
  const prog = progress(log, 'tour de parole : messages', 200_000);

  for (const c of channels) {
    const channelId = String(c.id);
    const chInfo = { guildId, parentId: c.parent_id ? String(c.parent_id) : null };
    const transcript = new WindowView();
    const settler = new Settler({ cfg: settleCfg, settleOf, explicit });
    /** @type {Map<string, number|null>} turn id → conversation (pending turns only) */
    const convOf = new Map();
    counts.channels++;

    /** @param {import('./fit/settle').SettledBurst} fired */
    const onBurst = (fired) => {
      const { turns, now } = fired;
      const speech = turns.filter(isSpeech);
      const last = speech.at(-1);
      const convId = last ? convOf.get(last.id) ?? null : null;
      for (const t of turns) convOf.delete(t.id);
      if (!last || convId === null) return;
      const conv = convs.get(convId);
      if (!conv) return;
      /** @type {Burst} */
      const burst = { channelId, authorId: last.author.id, turns, startTs: turns[0].ts, endTs: /** @type {Turn} */ (turns.at(-1)).ts };
      const scene = buildScene(burst, transcript, lex);
      const A = analyze(burst, transcript, people, () => 'HERE', scene, { lexicons: lex });
      view.now = now;
      burstsTotal++;
      turnsInBursts += turns.length;
      const authorP = last.author.personId;
      /** @type {Set<SplitName>} */
      const seen = new Set();
      for (let j = 0; j < modeled.length; j++) {
        const P = modeled[j];
        if (P.personId === authorP) continue;
        if (!activity.postedWithin(P.personId, now - activeMs, now)) {
          counts.inactive++;
          continue;
        }
        /** @type {SplitName} */
        const split = conv.holdout && P.lowData ? 'test' : conv.split;
        counts.rowsSeen[split]++;
        const next = activity.nextInChannel(P.personId, channelId, burst.endTs);
        const y = next !== null && next - burst.endTs <= H ? 1 : 0;
        let wt = 1;
        if (split === 'train' && y === 0 && !((A.humans[P.personId]?.w ?? 0) > 0)) {
          const lastAny = view.lastPostAnywhere(P.personId);
          const engaged = lastAny !== null && now - lastAny <= engagedMs;
          if (!engaged) {
            if (hash32(`${last.id}${SEP}${P.personId}`) / 4294967296 >= PARAMS.keepRate) {
              counts.dropped++;
              continue;
            }
            wt = PARAMS.keepWeight;
            counts.subsampled++;
          }
        }
        const x = compute({
          personId: P.personId, burst, transcript, addressing: A, scene, activity: view, personStats: P.stats, now,
          lexicon: P.lexicon,
        });
        rows.push(x, y, wt, j, split, now);
        // a burst counts in a split once it has a kept row there (a fully sub-sampled burst does not)
        seen.add(split);
        counts.rows[split]++;
        if (y) counts.positives[split]++;
        hooks.onRow?.({ burst, lastId: last.id, now, personId: P.personId, split, y, wt, x });
        if (split === 'train') {
          counts.trainFrom = counts.trainFrom === null ? now : Math.min(counts.trainFrom, now);
          counts.trainTo = counts.trainTo === null ? now : Math.max(counts.trainTo, now);
        }
      }
      for (const s of seen) counts.bursts[s]++;
    };

    for (const r of /** @type {Iterable<Record<string, any>>} */ (rowsStmt.iterate(channelId))) {
      prog.tick();
      const t = rowToTurn(r, chInfo);
      const fired = settler.due(t.ts);
      if (fired) onBurst(fired);
      transcript.push(t);
      convOf.set(t.id, r.conv_id === null ? null : Number(r.conv_id));
      settler.add(t);
    }
    const rest = settler.flush();
    if (rest) onBurst(rest);
  }
  counts.turnsPerBurst = burstsTotal ? round(turnsInBursts / burstsTotal, 3) : 0;
  return { rows, counts };
}

/**
 * The model file's shape (metrics empty) from a fit.
 * @param {import('./fit/irls').FitResult} fit
 * @param {{ mean: number[], sd: number[] }} norm
 * @param {PersonInfo[]} modeled
 * @param {TurnTakingModel['trainedOn']} trainedOn
 * @returns {TurnTakingModel}
 */
function modelFromFit(fit, norm, modeled, trainedOn) {
  const r6 = (/** @type {number} */ x) => round(x, 6);
  const D = PARAMS.deltaFeatures.length;
  /** @type {TurnTakingModel['persons']} */
  const persons = {};
  modeled.forEach((p, j) => {
    persons[p.personId] = {
      b: r6(fit.b0 + fit.bP[j]),
      delta: { addr: r6(fit.delta[j * D]), aff: r6(fit.delta[j * D + 1]), engaged: r6(fit.delta[j * D + 2]) },
    };
  });
  return {
    version: 1,
    horizonSec: PARAMS.horizonSec,
    features: [...FEATURE_NAMES],
    norm: { mean: norm.mean.map(r6), sd: norm.sd.map(r6) },
    w: Array.from(fit.w, r6),
    persons,
    defaultPerson: { b: r6(fit.b0) },
    metrics: {},
    trainedOn,
  };
}

/**
 * The model's raw logit (rawLogitOf: before any recalibration) for the given rows, in a row-indexed array (NaN
 * elsewhere).
 * @param {ReturnType<typeof loadModel>} hm @param {RowStore} rows @param {PersonInfo[]} modeled
 * @param {...ArrayLike<number>} lists
 */
function rawLogits(hm, rows, modeled, ...lists) {
  const k = rows.k;
  const z = new Float64Array(rows.n).fill(NaN);
  const x = new Float64Array(k);
  for (const idx of lists) {
    for (let r = 0; r < idx.length; r++) {
      const i = idx[r];
      for (let j = 0; j < k; j++) x[j] = rows.X[i * k + j];
      z[i] = rawLogitOf(hm, rows.person[i] >= 0 ? modeled[rows.person[i]].personId : null, x);
    }
  }
  return z;
}

/**
 * @typedef {object} HalfLifeTrial  one half-life candidate, scored on the last train quarter
 * @property {number|null} halfLifeDays
 * @property {number} logLossRaw  weighted log-loss on the quarter, model alone
 * @property {number[]} logLossByLambda  with the recalibration fitted at each PARAMS.recal.lambdas penalty
 * @property {number} logLoss  the best of logLossByLambda (the criterion)
 * @property {number} lambda  its penalty
 * @property {number} iterations
 * @property {({ personId: string, nPos: number, auc: number, ece: number, rate: number, meanP: number }|null)[]} persons
 *   persona persons, quarter metrics with that recalibration
 */

/**
 * A9.3: chooses the recency half-life, and the strength of the per-person recalibration (its penalty toward the
 * identity), on the last train quarter. For each half-life: fit on the train rows before `validFrom` (weights ×
 * 0.5^(age / HL) at `validFrom`), recalibrate on the `weeks` before `validFrom` with each penalty, score the quarter's
 * train rows (weighted log-loss); the lowest (half-life, penalty) wins. Dev and test rows are never read.
 * @param {{ rows: RowStore, train: Int32Array, modeled: PersonInfo[], deltaIdx: number[], log: StepContext['log'] }} o
 * @returns {{ chosen: number|null, lambda: number, trials: HalfLifeTrial[], fitRows: number, quarterRows: number,
 *   quarterPositives: number, from: string, to: string }}
 */
function chooseHalfLife({ rows, train, modeled, deltaIdx, log }) {
  const qFrom = parisMidnight(PARAMS.recency.validFrom);
  const fitIdx = train.filter((i) => rows.ts[i] < qFrom);
  const valIdx = train.filter((i) => rows.ts[i] >= qFrom);
  const recIdx = fitIdx.filter((i) => rows.ts[i] >= qFrom - PARAMS.recal.weeks * 7 * DAY_MS);
  const quarterPositives = valIdx.reduce((s, i) => s + rows.y[i], 0);
  const lambdas = PARAMS.recal.lambdas;
  /** @type {HalfLifeTrial[]} */
  const trials = [];
  if (!fitIdx.length || !valIdx.length || !quarterPositives) {
    return {
      chosen: null, lambda: lambdas[lambdas.length - 1], trials, fitRows: fitIdx.length, quarterRows: valIdx.length, quarterPositives,
      from: PARAMS.recency.validFrom, to: TRAIN_END,
    };
  }
  const norm = featureNorm(rows, fitIdx);
  const valBy = byPerson(rows, valIdx, modeled.length);
  for (const hl of PARAMS.recency.candidates) {
    const fit = fitHazardModel({
      X: rows.X, y: rows.y, wt: recencyWeights(rows, fitIdx, qFrom, hl), person: rows.person, idx: fitIdx, k: rows.k,
      mean: norm.mean, sd: norm.sd, nPersons: modeled.length, deltaIdx,
    }, { lambdaW: PARAMS.lambdaW, lambdaP: PARAMS.lambdaP, maxIter: PARAMS.maxIter });
    const hm = loadModel(modelFromFit(fit, norm, modeled, { from: '', to: '', rows: fitIdx.length, inputHash: 'choix-demi-vie' }));
    const z = rawLogits(hm, rows, modeled, recIdx, valIdx);
    const pRaw = probabilities(z, rows, valIdx, null);
    const byLambda = lambdas.map((lambda) => {
      const recal = fitRecalibration(z, rows, recIdx, modeled.length, lambda);
      const p = probabilities(z, rows, valIdx, recal);
      return { lambda, p, logLoss: logLoss(p, rows, valIdx) };
    });
    const bestL = byLambda.reduce((b, t) => (t.logLoss < b.logLoss ? t : b), byLambda[0]);
    const full = new Float64Array(rows.n);
    valIdx.forEach((i, r) => { full[i] = bestL.p[r]; });
    /** @type {HalfLifeTrial} */
    const trial = {
      halfLifeDays: hl,
      logLossRaw: logLoss(pRaw, rows, valIdx),
      logLossByLambda: byLambda.map((t) => t.logLoss),
      logLoss: bestL.logLoss,
      lambda: bestL.lambda,
      iterations: fit.iterations,
      persons: modeled.map((p, j) => {
        if (!p.personaId || !valBy[j].length) return null;
        const m = metricsOf(full, rows, valBy[j], true);
        return { personId: p.personId, nPos: m.nPos, auc: m.auc, ece: m.ece, rate: m.rate, meanP: m.meanP };
      }),
    };
    trials.push(trial);
    log.info('demi-vie candidate (dernier trimestre train)', {
      halfLifeDays: hl ?? 'aucune', logLossRaw: round(trial.logLossRaw, 5),
      logLossByLambda: Object.fromEntries(byLambda.map((t) => [String(t.lambda), round(t.logLoss, 5)])), iterations: fit.iterations,
    });
  }
  const best = trials.reduce((b, t) => (t.logLoss < b.logLoss ? t : b), trials[0]);
  return {
    chosen: best.halfLifeDays, lambda: best.lambda, trials, fitRows: fitIdx.length, quarterRows: valIdx.length, quarterPositives,
    from: PARAMS.recency.validFrom, to: TRAIN_END,
  };
}

/**
 * Predictions of the live scorer (core/turnTaking hazardOf) for every row.
 * @param {ReturnType<typeof loadModel>} hm @param {RowStore} rows @param {PersonInfo[]} modeled
 */
function predictAll(hm, rows, modeled) {
  const k = rows.k;
  const p = new Float64Array(rows.n);
  const x = new Float64Array(k);
  for (let i = 0; i < rows.n; i++) {
    for (let j = 0; j < k; j++) x[j] = rows.X[i * k + j];
    const person = rows.person[i] >= 0 ? modeled[rows.person[i]].personId : null;
    p[i] = hazardOf(hm, person, x);
  }
  return p;
}

/**
 * Metrics of a subset of rows.
 * @param {Float64Array} p @param {RowStore} rows @param {ArrayLike<number>} idx @param {boolean} weighted
 * @returns {Metrics}
 */
function metricsOf(p, rows, idx, weighted) {
  const pp = new Float64Array(idx.length);
  const yy = new Uint8Array(idx.length);
  const ww = weighted ? new Float64Array(idx.length) : null;
  for (let r = 0; r < idx.length; r++) {
    const i = idx[r];
    pp[r] = p[i];
    yy[r] = rows.y[i];
    if (ww) ww[r] = rows.wt[i];
  }
  return evaluate(pp, yy, ww);
}

/**
 * @param {RowStore} rows @param {Int32Array} idx @param {number} nPersons
 * @returns {Int32Array[]} row indices per person
 */
function byPerson(rows, idx, nPersons) {
  /** @type {number[][]} */
  const lists = Array.from({ length: nPersons }, () => []);
  for (const i of idx) if (rows.person[i] >= 0) lists[rows.person[i]].push(i);
  return lists.map((l) => Int32Array.from(l));
}

/**
 * Per-feature diagnostics: weighted means by class on train, univariate AUC on train (weighted) and test.
 * @param {RowStore} rows @param {Int32Array} train @param {Int32Array} test
 */
function featureDiagnostics(rows, train, test) {
  const k = rows.k;
  return FEATURE_NAMES.map((name, j) => {
    /** @param {Int32Array} idx @param {boolean} weighted */
    const col = (idx, weighted) => {
      const v = new Float64Array(idx.length);
      const y = new Uint8Array(idx.length);
      const w = weighted ? new Float64Array(idx.length) : null;
      let s1 = 0;
      let w1 = 0;
      let s0 = 0;
      let w0 = 0;
      let nz = 0;
      let W = 0;
      for (let r = 0; r < idx.length; r++) {
        const i = idx[r];
        v[r] = rows.X[i * k + j];
        y[r] = rows.y[i];
        const wi = weighted ? rows.wt[i] : 1;
        if (w) w[r] = wi;
        W += wi;
        if (v[r] !== 0) nz += wi;
        if (y[r]) {
          s1 += wi * v[r];
          w1 += wi;
        } else {
          s0 += wi * v[r];
          w0 += wi;
        }
      }
      return { mean1: w1 ? s1 / w1 : NaN, mean0: w0 ? s0 / w0 : NaN, nonZero: W ? nz / W : NaN, auc: auc(v, y, w) };
    };
    const tr = col(train, true);
    const te = col(test, false);
    return { name, train: tr, test: te };
  });
}

/** Periods of the drift table: train rows by Paris year (2019–2021 pooled), then the test rows. */
const DRIFT_PERIODS = Object.freeze(['≤ 2021', '2022', '2023', '2024', '2025', '2026 S1', 'test']);

/**
 * Calibration in the large over time (temporal drift check): per person and period, the weighted observed rate and
 * mean prediction. Dev rows are left out.
 * @param {Float64Array} p @param {RowStore} rows @param {number} nPersons
 * @returns {{ n: number, rate: number, meanP: number }[][]}  [person][period]
 */
function driftTable(p, rows, nPersons) {
  const acc = Array.from({ length: nPersons }, () => DRIFT_PERIODS.map(() => ({ n: 0, w: 0, sy: 0, sp: 0 })));
  const test = SPLITS.indexOf('test');
  const train = SPLITS.indexOf('train');
  for (let i = 0; i < rows.n; i++) {
    const j = rows.person[i];
    if (j < 0) continue;
    let k;
    if (rows.split[i] === test) k = DRIFT_PERIODS.length - 1;
    else if (rows.split[i] === train) k = Math.min(5, Math.max(0, Number(parisDate(rows.ts[i]).slice(0, 4)) - 2021));
    else continue;
    const a = acc[j][k];
    const w = rows.wt[i];
    a.n++;
    a.w += w;
    a.sy += w * rows.y[i];
    a.sp += w * p[i];
  }
  return acc.map((row) => row.map((a) => ({ n: a.n, rate: a.w > 0 ? a.sy / a.w : NaN, meanP: a.w > 0 ? a.sp / a.w : NaN })));
}

/** @param {number} x @param {number} [d] */
const fmt = (x, d = 3) => (Number.isFinite(x) ? x.toFixed(d) : '—');

/**
 * @param {object} o
 * @param {TurnTakingModel} o.model
 * @param {PersonInfo[]} o.modeled
 * @param {string[]} o.dropped
 * @param {BuildCounts} o.counts
 * @param {import('./fit/irls').FitResult} o.fit
 * @param {{ mean: number[], sd: number[], degenerate: boolean[] }} o.norm
 * @param {Record<SplitName, { all: Metrics, persons: (Metrics|null)[] }>} o.metrics
 * @param {ReturnType<typeof calibration>} o.calTest
 * @param {ReturnType<typeof featureDiagnostics>} o.diag
 * @param {ReturnType<typeof driftTable>} o.drift
 * @param {number[]} o.trainRowsPerPerson
 * @param {number[]} o.trainPosPerPerson
 * @param {number} o.durationS
 * @param {ReturnType<typeof chooseHalfLife>} [o.selection]
 */
function renderReport(o) {
  const { model, modeled, counts } = o;
  const L = ['# Modèle de tour de parole (étape 10)', ''];
  L.push(`Ajusté sur le split train (${model.trainedOn.from} → ${model.trainedOn.to}), horizon ${model.horizonSec} s, `
    + `${model.trainedOn.rows} lignes. Chiffres seulement, aucun texte de message. Hash d'entrée ${model.trainedOn.inputHash.slice(0, 12)}.`, '');

  L.push('## Données', '');
  L.push(`- Salons minés rejoués : ${counts.channels} ; rafales réglées (settle §8.2 rejoué, sans frappe) avec au moins une ligne : `
    + `train ${counts.bursts.train}, dev ${counts.bursts.dev}, test ${counts.bursts.test} ; ${fmt(counts.turnsPerBurst, 2)} tours par rafale en moyenne.`);
  L.push(`- Lignes avant sous-échantillonnage : train ${counts.rowsSeen.train}, dev ${counts.rowsSeen.dev}, test ${counts.rowsSeen.test} `
    + `(paires rafale × personne écartées car P inactif depuis 7 j : ${counts.inactive}).`);
  L.push(`- Lignes gardées : train ${counts.rows.train} (dont ${counts.subsampled} tirées à ${PARAMS.keepRate * 100} % avec poids ${PARAMS.keepWeight}, `
    + `${counts.dropped} écartées), dev ${counts.rows.dev}, test ${counts.rows.test}.`);
  L.push(`- Positifs : train ${counts.positives.train}, dev ${counts.positives.dev}, test ${counts.positives.test}.`);
  L.push(`- Personnes modélisées (${modeled.length}) : ${modeled.map((p) => `${p.personId}${p.personaId ? ` (persona ${p.personaId})` : ''}${p.lowData ? ' [peu de données]' : ''}`).join(', ')}.`);
  if (o.dropped.length) L.push(`- Personnes sous ${PARAMS.minMessages} messages (rendues au defaultPerson) : ${o.dropped.join(', ')}.`);
  const noLex = modeled.filter((p) => !p.lexicon).map((p) => p.personId);
  if (noLex.length) L.push(`- Sans lexique (étape 06) : ${noLex.length === modeled.length ? 'toutes' : noLex.join(', ')} → \`topic\` = 0 pour elles.`);
  const deg = FEATURE_NAMES.filter((_, j) => o.norm.degenerate[j]);
  if (deg.length) L.push(`- Features constantes sur le train (écart-type écrit = 1, poids nul) : ${deg.join(', ')}.`);
  L.push('');

  L.push('## Ajustement (IRLS)', '');
  L.push(`- ${o.fit.iterations} itérations, ${o.fit.converged ? 'convergé' : 'NON convergé'}, objectif pénalisé ${fmt(o.fit.objective, 1)}, poids total ${fmt(o.fit.weight, 0)}.`);
  L.push(`- λ = ${PARAMS.lambdaW} sur w, λ = ${PARAMS.lambdaP} sur b_P − b0 et δ ; b0 (defaultPerson.b) = ${fmt(model.defaultPerson.b, 4)} ; durée ${fmt(o.durationS, 0)} s.`, '');
  L.push('| feature | moyenne | écart-type | w (x̃) |', '|---|---|---|---|');
  model.features.forEach((f, j) => L.push(`| ${f} | ${fmt(model.norm.mean[j], 4)} | ${fmt(model.norm.sd[j], 4)} | ${fmt(model.w[j], 4)} |`));
  L.push('', '| personne | b_P | δ addr | δ aff | δ engaged | lignes train | positifs train | recal. a | recal. s | lignes recal. | positifs recal. |',
    '|---|---|---|---|---|---|---|---|---|---|---|');
  modeled.forEach((p, j) => {
    const e = model.persons[p.personId];
    const r = model.recalibration?.persons[p.personId];
    L.push(`| ${p.personId} | ${fmt(e.b, 4)} | ${fmt(e.delta.addr, 4)} | ${fmt(e.delta.aff, 4)} | ${fmt(e.delta.engaged, 4)} | ${o.trainRowsPerPerson[j]} | ${o.trainPosPerPerson[j]} | `
      + `${r ? fmt(r.a, 3) : '—'} | ${r ? fmt(r.s, 3) : '—'} | ${r ? r.n : '—'} | ${r ? r.nPos : '—'} |`);
  });
  L.push('');

  const sel = o.selection;
  if (sel) {
    L.push('## Pondération par récence et recalibration (A9.3)', '');
    L.push(`- Demi-vie retenue : **${model.recency?.halfLifeDays ?? 'aucune'}${model.recency?.halfLifeDays ? ' j' : ''}** (poids des lignes train × 0,5^(âge / demi-vie) avant le ${TRAIN_END}).`);
    L.push(`- Choisie sur le dernier trimestre train (${sel.from} → ${sel.to}, ${sel.quarterRows} lignes, ${sel.quarterPositives} positifs) : `
      + `ajustement sur les ${sel.fitRows} lignes train antérieures pondérées à la date de début du trimestre, recalibration sur les `
      + `${PARAMS.recal.weeks} semaines qui le précèdent (pénalités λ ${PARAMS.recal.lambdas.join(', ')} ; 1e5 ≈ sans recalibration), `
      + 'log-loss pondérée sur le trimestre ; le couple (demi-vie, λ) le plus bas gagne. Dev et test jamais lus.');
    L.push(`- Recalibration par personne (logit h = a + s · logit h_modèle, pénalité λ = ${model.recalibration?.lambda ?? '—'} vers l'identité) ajustée sur les `
      + `${PARAMS.recal.weeks} dernières semaines train (${model.recalibration?.from ?? '—'} → ${model.recalibration?.to ?? '—'}) ; le moteur l'applique (turnTaking.hazardOf).`, '');
    const pp = modeled.filter((p) => p.personaId);
    L.push(`| demi-vie (j) | log-loss (modèle seul) | ${PARAMS.recal.lambdas.map((l) => `log-loss λ ${l}`).join(' | ')} | itérations | ${pp.map((p) => `${p.personId} AUC / ECE`).join(' | ')} |`);
    L.push(`|---|---|${PARAMS.recal.lambdas.map(() => '---').join('|')}|---|${pp.map(() => '---').join('|')}|`);
    for (const t of sel.trials) {
      const cells = pp.map((p) => {
        const r = t.persons[modeled.indexOf(p)];
        return r && r.nPos > 0 ? `${fmt(r.auc)} / ${fmt(r.ece, 4)}` : '—';
      });
      const chosen = t.halfLifeDays === model.recency?.halfLifeDays;
      const ll = t.logLossByLambda.map((v, i) => `${fmt(v, 5)}${chosen && PARAMS.recal.lambdas[i] === model.recalibration?.lambda ? ' ✓' : ''}`);
      L.push(`| ${t.halfLifeDays ?? 'aucune'}${chosen ? ' ✓' : ''} | ${fmt(t.logLossRaw, 5)} | ${ll.join(' | ')} | ${t.iterations} | ${cells.join(' | ')} |`);
    }
    L.push('', 'Métriques par persona du tableau : trimestre de validation, avec la meilleure pénalité de la ligne.', '');
  }

  /** @param {SplitName} split @param {string} title */
  const table = (split, title) => {
    const m = o.metrics[split];
    L.push(`## ${title}`, '');
    L.push('| personne | persona | lignes | positifs | taux observé | p moyen | AUC | Brier | ECE (10 largeur) | ECE (10 effectifs) | porte §22.3 |');
    L.push('|---|---|---|---|---|---|---|---|---|---|---|');
    modeled.forEach((p, j) => {
      const r = m.persons[j];
      if (!r || r.n === 0) {
        L.push(`| ${p.personId} | ${p.personaId ?? '—'} | 0 | 0 | — | — | — | — | — | — | — |`);
        return;
      }
      const gate = split !== 'test' || !p.personaId ? '' : r.nPos < GATE.minPositives ? `n/a (< ${GATE.minPositives} positifs)`
        : r.auc >= GATE.auc && r.ece <= GATE.ece ? 'OK' : `ÉCHEC${r.auc < GATE.auc ? ' AUC' : ''}${r.ece > GATE.ece ? ' ECE' : ''}`;
      L.push(`| ${p.personId} | ${p.personaId ?? '—'} | ${r.n} | ${r.nPos} | ${fmt(r.rate, 4)} | ${fmt(r.meanP, 4)} | ${fmt(r.auc)} | ${fmt(r.brier, 4)} | ${fmt(r.ece, 4)} | ${fmt(r.eceMass, 4)} | ${gate} |`);
    });
    const a = m.all;
    L.push(`| **toutes** | | ${a.n} | ${a.nPos} | ${fmt(a.rate, 4)} | ${fmt(a.meanP, 4)} | ${fmt(a.auc)} | ${fmt(a.brier, 4)} | ${fmt(a.ece, 4)} | ${fmt(a.eceMass, 4)} | |`, '');
  };
  table('test', 'Métriques test (split test ; hold-out des personnes peu fournies)');
  table('dev', 'Métriques dev (5 % des conversations train)');
  table('train', 'Métriques train (dans l\'échantillon, pondérées)');

  const offTest = modeled.filter((p, j) => {
    const r = o.metrics.test.persons[j];
    return p.personaId && r && r.n > 0 && Math.abs(r.rate - r.meanP) > 0.02;
  }).map((p) => p.personId);
  L.push('## Dérive temporelle (calibration globale par période)', '');
  L.push('Taux observé / p moyen (pondérés) des lignes train par année (Paris) et des lignes test. Un écart qui n\'apparaît '
    + 'qu\'en test signale une dérive du comportement (intercept de la personne), pas une fuite.', '');
  L.push(`| personne | ${DRIFT_PERIODS.join(' | ')} |`, `|---|${DRIFT_PERIODS.map(() => '---').join('|')}|`);
  modeled.forEach((p, j) => {
    if (!p.personaId) return;
    L.push(`| ${p.personId} | ${o.drift[j].map((c) => (c.n ? `${fmt(c.rate)} / ${fmt(c.meanP)}` : '—')).join(' | ')} |`);
  });
  L.push('', offTest.length ? `Personas dont |taux observé − p moyen| > 0,02 en test : ${offTest.join(', ')}.` : 'Aucune persona n\'a un écart |taux observé − p moyen| > 0,02 en test.', '');

  L.push('## Calibration test (toutes personnes, 10 classes d\'effectif égal)', '');
  L.push('| classe | lignes | p min | p max | p moyen | taux observé |', '|---|---|---|---|---|---|');
  o.calTest.forEach((b, i) => L.push(`| ${i + 1} | ${b.n} | ${fmt(b.lo, 4)} | ${fmt(b.hi, 4)} | ${fmt(b.meanP, 4)} | ${fmt(b.rate, 4)} |`));
  L.push('');

  L.push('## Diagnostic des features', '');
  L.push('Moyennes par classe (y = 1 / y = 0), part non nulle, AUC univariée ; train pondéré, test brut. Une AUC univariée '
    + 'très haute signalerait une fuite ; un écart train → test, une dérive.', '');
  L.push('| feature | train moy. y=1 | train moy. y=0 | train ≠ 0 | train AUC | test moy. y=1 | test moy. y=0 | test ≠ 0 | test AUC |');
  L.push('|---|---|---|---|---|---|---|---|---|');
  for (const d of o.diag) {
    L.push(`| ${d.name} | ${fmt(d.train.mean1)} | ${fmt(d.train.mean0)} | ${fmt(d.train.nonZero)} | ${fmt(d.train.auc)} | `
      + `${fmt(d.test.mean1)} | ${fmt(d.test.mean0)} | ${fmt(d.test.nonZero)} | ${fmt(d.test.auc)} |`);
  }
  const suspect = o.diag.filter((d) => Math.max(d.train.auc, 1 - d.train.auc) > 0.9).map((d) => d.name);
  L.push('', suspect.length ? `Alerte : AUC univariée > 0,9 sur le train pour ${suspect.join(', ')} (fuite possible).` : 'Aucune feature n\'a une AUC univariée > 0,9 sur le train.');
  return `${L.join('\n')}\n`;
}

/**
 * @param {StepContext} ctx
 * @param {Fingerprint} fp
 */
async function run(ctx, fp) {
  const { log } = ctx;
  const t0 = Date.now();
  const out = modelPaths(ctx.args.dataDir);
  const db = openCorpus(ctx.paths.corpus, { readOnly: true });
  try {
    if (getMeta(db, 'step04') !== getMeta(db, 'epoch')) throw new Error('l\'étape 04 n\'a pas tourné sur ce corpus : relancez-la');
    const peopleJson = readJsonIfExists(ctx.paths.people);
    if (!peopleJson) throw new Error('identity/people.json absent : relancez l\'étape 02');
    /** @type {{ personId: string, userIds: string[], personaId: string|null }[]} */
    const allPersons = peopleJson.persons ?? [];
    const globalRaw = readJsonIfExists(ctx.paths.globalStats);
    if (!globalRaw) throw new Error('stats/_global.json absent : relancez l\'étape 05');
    const globalStats = parseOrThrow(GlobalStatsSchema, globalRaw, 'stats/_global.json');
    const lowData = new Set(/** @type {string[]} */ (readJsonIfExists(ctx.paths.split)?.lowDataPersons ?? []));
    const { modeled, dropped } = modeledPersons(ctx, allPersons, lowData);
    if (modeled.length === 0) throw new Error('aucune personne à modéliser');
    log.info('personnes modélisées', { n: modeled.length, personas: modeled.filter((p) => p.personaId).length, sansLexique: modeled.filter((p) => !p.lexicon).length });

    const { rows, counts } = buildRows(ctx, db, modeled, allPersons, globalStats);
    log.info('lignes construites', { train: counts.rows.train, dev: counts.rows.dev, test: counts.rows.test, posTrain: counts.positives.train, posTest: counts.positives.test });
    const train = rows.indices('train');
    if (train.length === 0 || counts.positives.train === 0) throw new Error('aucune ligne d\'entraînement (ou aucun positif) : corpus trop petit');

    // ── A9.3 half-life, chosen on the last train quarter
    const deltaIdx = PARAMS.deltaFeatures.map((f) => FEATURE_NAMES.indexOf(f));
    const selection = chooseHalfLife({ rows, train, modeled, deltaIdx, log });
    const halfLife = selection.chosen;
    log.info('demi-vie et pénalité de recalibration retenues', { halfLifeDays: halfLife ?? 'aucune', recalLambda: selection.lambda });

    // ── fit (recency-weighted at the end of train)
    const refTs = parisMidnight(addDays(TRAIN_END, 1));
    const norm = featureNorm(rows, train);
    const fit = fitHazardModel({
      X: rows.X, y: rows.y, wt: recencyWeights(rows, train, refTs, halfLife), person: rows.person, idx: train, k: rows.k,
      mean: norm.mean, sd: norm.sd, nPersons: modeled.length, deltaIdx,
    }, {
      lambdaW: PARAMS.lambdaW, lambdaP: PARAMS.lambdaP, maxIter: PARAMS.maxIter,
      onIter: (it) => log.info('IRLS', { iter: it.iter, objective: round(it.objective, 2), step: it.step, maxDelta: round(it.maxDelta, 8) }),
    });
    /** @type {TurnTakingModel} */
    const draft = modelFromFit(fit, norm, modeled, {
      from: counts.trainFrom === null ? '' : parisDate(counts.trainFrom),
      to: counts.trainTo === null ? '' : parisDate(counts.trainTo),
      rows: train.length,
      inputHash: fp.hash,
    });

    // ── A9.3 per-person recalibration on the last weeks of train (the model's raw logit, rows' own weights)
    const recalFromTs = refTs - PARAMS.recal.weeks * 7 * DAY_MS;
    const recalIdx = train.filter((i) => rows.ts[i] >= recalFromTs);
    const zRecal = rawLogits(loadModel(parseOrThrow(TurnTakingModelSchema, draft, 'models/turntaking.json')), rows, modeled, recalIdx);
    const recal = fitRecalibration(zRecal, rows, recalIdx, modeled.length, selection.lambda);
    draft.recency = { halfLifeDays: halfLife, refDate: TRAIN_END, chosenOn: { from: selection.from, to: selection.to } };
    draft.recalibration = {
      from: parisDate(recalFromTs),
      to: TRAIN_END,
      lambda: selection.lambda,
      persons: Object.fromEntries(modeled.map((p, j) => [p.personId, {
        a: round(recal[j].a, 6), s: round(recal[j].s, 6), n: recal[j].n, nPos: recal[j].nPos,
      }])),
    };

    // ── evaluation with the live scorer on the model as the engine will read it (recalibration included)
    const hm = loadModel(parseOrThrow(TurnTakingModelSchema, draft, 'models/turntaking.json'));
    const p = predictAll(hm, rows, modeled);
    /** @type {Record<SplitName, { all: Metrics, persons: (Metrics|null)[] }>} */
    const metrics = /** @type {any} */ ({});
    for (const split of SPLITS) {
      const idx = rows.indices(split);
      const weighted = split === 'train';
      metrics[split] = {
        all: metricsOf(p, rows, idx, weighted),
        persons: byPerson(rows, idx, modeled.length).map((l) => (l.length ? metricsOf(p, rows, l, weighted) : null)),
      };
    }
    /** @type {TurnTakingModel['metrics']} */
    const testMetrics = {};
    modeled.forEach((pi, j) => {
      const m = metrics.test.persons[j];
      if (m && Number.isFinite(m.auc) && Number.isFinite(m.ece) && Number.isFinite(m.brier)) {
        testMetrics[pi.personId] = { auc: round(m.auc, 4), brier: round(m.brier, 5), ece: round(m.ece, 5), nPos: m.nPos };
      }
    });
    const model = parseOrThrow(TurnTakingModelSchema, { ...draft, metrics: testMetrics }, 'models/turntaking.json');
    const missing = allPersons.filter((x) => x.personaId && !Object.hasOwn(model.persons, x.personId)).map((x) => x.personId);
    if (missing.length) throw new Error(`personnes de persona absentes du modèle : ${missing.join(', ')}`);

    const test = rows.indices('test');
    const pTest = Float64Array.from(test, (i) => p[i]);
    const yTest = Uint8Array.from(test, (i) => rows.y[i]);
    const calTest = calibration(pTest, yTest, { mode: 'mass' });
    const diag = featureDiagnostics(rows, train, test);
    const trainBy = byPerson(rows, train, modeled.length);

    fs.mkdirSync(out.dir, { recursive: true });
    writeJson(out.model, model);
    writeFileAtomic(out.report, renderReport({
      model, modeled, dropped, counts, fit, norm, metrics, calTest, diag, drift: driftTable(p, rows, modeled.length), selection,
      trainRowsPerPerson: trainBy.map((l) => l.length),
      trainPosPerPerson: trainBy.map((l) => l.reduce((s, i) => s + rows.y[i], 0)),
      durationS: (Date.now() - t0) / 1000,
    }));

    const headline = Object.fromEntries(modeled.map((pi, j) => {
      const m = metrics.test.persons[j];
      return [pi.personId, m ? { auc: round(m.auc, 3), ece: round(m.ece, 4), nPos: m.nPos } : null];
    }));
    log.info('modèle écrit', { iterations: fit.iterations, converged: fit.converged, aucTest: round(metrics.test.all.auc, 3), eceTest: round(metrics.test.all.ece, 4) });
    return {
      outputs: { model: out.model, report: out.report },
      summary: {
        persons: modeled.length,
        dropped,
        rows: counts.rows,
        positives: counts.positives,
        bursts: counts.bursts,
        iterations: fit.iterations,
        converged: fit.converged,
        halfLifeDays: halfLife,
        recalLambda: selection.lambda,
        halfLifeTrials: selection.trials.map((t) => ({
          halfLifeDays: t.halfLifeDays, logLossRaw: round(t.logLossRaw, 6), logLossByLambda: t.logLossByLambda.map((v) => round(v, 6)), lambda: t.lambda,
        })),
        test: { auc: round(metrics.test.all.auc, 4), ece: round(metrics.test.all.ece, 5), brier: round(metrics.test.all.brier, 5) },
        dev: { auc: round(metrics.dev.all.auc, 4), ece: round(metrics.dev.all.ece, 5), brier: round(metrics.dev.all.brier, 5) },
        headline,
      },
    };
  } finally {
    db.close();
  }
}

/** @type {import('./lib/runner').Step} */
const step = { id: '10', title: 'fit-turntaking', fingerprint, run };
module.exports = { ...step, PARAMS, modelPaths, modeledPersons, buildRows, predictAll, chooseHalfLife, modelFromFit, rawLogits };

if (require.main === module) cli(step);

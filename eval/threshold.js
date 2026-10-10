#!/usr/bin/env node
'use strict';
/**
 * threshold_P of the composer (SPEC §14 "Selection", AMENDMENTS A8.5): the 10th percentile of the candidate score S
 * on REAL dev-split replies, per persona, stored in data/stats/<personId>.json as `scoreThreshold`.
 *
 *   node eval/threshold.js [--data <dir>] [--personas all|a,b] [--quantile 0.1] [--min-n 50] [--seed 42]
 *        [--run <name>] [--write-stats] [--config <global config>]
 *       → data/eval/score-thresholds.json (numbers only); `--write-stats` also sets (or, below --min-n, removes)
 *         `scoreThreshold` in each persona's stats file; `--run`: how many of that run's sent replies score below;
 *         `--config` (default data/config-pipeline.json, as eval/generate.js): the file whose `generation.scoreWeights`
 *         S is measured with (A11.5) — the live config's weights for a threshold the bots will use.
 *
 * S is the composer's own score (post/score.js scoreBreakdown, with the persona's runtime: stats, char LMs,
 * assistantese lexicon), computed on each real reply in the composer's candidate form:
 * - the replies: the persona's PRODUCTION index units of the DEV split (kind reply, target lines ≤ 4 parts: the step-07
 *   form); the eval index holds train units only, and nothing here reads the test split;
 * - plan: sampled by the planner for the unit's ctxType, seeded per unit (planFit as a candidate meets it; an oracle
 *   plan would give every real reply planFit = 1);
 * - rep and ticOver: 0 (a real reply has no bot history to repeat), assistantese counted, echo measured against the turn
 *   the unit answered (`ctx_last`) above the persona's real echo share, as live (post/echo.js); that share is measured
 *   on the production index's TRAIN reply units (trainEchoShare: the runtime here has no index, and a baseline of 0
 *   would charge every real reply its whole echo share, unlike a live candidate).
 * Fewer than `--min-n` dev replies (default 50: below, the 10th percentile is one of the 2–4 lowest scores and too
 * noisy to reject candidates on): no threshold (the composer then takes the best non-rejected candidate, A8.5).
 * Step 05 rewrites the stats files without the field: rerun this after it.
 */
const fs = require('node:fs');
const path = require('node:path');
const { People } = require('../src/core/people');
const { makeRng } = require('../src/core/rng');
const { LEXICONS } = require('../src/core/lexicons');
const { PersonaRuntime } = require('../src/persona/persona');
const { samplePlan } = require('../src/persona/planner');
const { scoreBreakdown } = require('../src/post/score');
const { echoExcess, realEchoShare } = require('../src/post/echo');
const { openDatabase } = require('../src/store/db');
const { PersonStatsSchema, parseOrThrow } = require('../src/data/schemas');
const { readJsonIfExists, writeJson } = require('../scripts/pipeline/lib/common');
const { indexFile } = require('../scripts/pipeline/persona/shared');
const { selectPersonas, simPersonaConfigs, loadRunData } = require('../sim/corpus');
const { evalConfig } = require('./generate');
const { DEFAULT_DATA_DIR, runDirOf, readRun, writeJsonFile, parseCli, runCli, round, mean } = require('./common');

/** @typedef {import('../src/types').CtxType} CtxType */

const CTX_TYPES = new Set(['question_to_me', 'addressed', 'group_q', 'media', 'banter', 'statement', 'opener', 'late']);

/** @param {string} dataDir */
const thresholdsFile = (dataDir) => path.join(dataDir, 'eval', 'score-thresholds.json');

/**
 * Linear-interpolated quantile of sorted values.
 * @param {readonly number[]} sorted @param {number} q
 */
function quantile(sorted, q) {
  if (!sorted.length) return null;
  const x = q * (sorted.length - 1);
  const lo = Math.floor(x);
  const hi = Math.ceil(x);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (x - lo);
}

/**
 * Real dev replies of a persona: its production index units of the dev split.
 * @param {string} dataDir @param {string} personaId
 * @returns {{ id: number, ctxType: CtxType, lines: string[], last: string }[]}
 */
function devReplies(dataDir, personaId) {
  const file = indexFile(dataDir, personaId, 'prod');
  if (!fs.existsSync(file)) return [];
  const db = openDatabase(file, { readOnly: true, selfTest: false });
  try {
    return db.all("SELECT id, ctx_type, ctx_last, target_json FROM units WHERE kind = 'reply' AND split = 'dev' ORDER BY id")
      .map((r) => ({
        id: Number(r.id),
        ctxType: /** @type {CtxType} */ (CTX_TYPES.has(String(r.ctx_type)) && r.ctx_type !== 'opener' ? String(r.ctx_type) : 'statement'),
        lines: /** @type {string[]} */ (JSON.parse(String(r.target_json))),
        last: String(r.ctx_last ?? ''),
      }))
      .filter((u) => Array.isArray(u.lines) && u.lines.length > 0);
  } finally {
    db.close();
  }
}

/**
 * The persona's real echo share (post/echo.js realEchoShare), the baseline of the score's echo term, measured on the
 * TRAIN reply units of its production index (the runtime here has no index, so its realRates are null; the dev
 * replies being scored and the test split stay out of it, as the eval index's train-only runtime does it); null
 * when the index is missing or has no reply with content words.
 * @param {string} dataDir @param {string} personaId
 * @returns {number|null}
 */
function trainEchoShare(dataDir, personaId) {
  const file = indexFile(dataDir, personaId, 'prod');
  if (!fs.existsSync(file)) return null;
  const db = openDatabase(file, { readOnly: true, selfTest: false });
  try {
    const rows = db.all("SELECT ctx_last, target_json FROM units WHERE kind = 'reply' AND split = 'train'");
    const r = realEchoShare(rows.map((x) => ({ lines: /** @type {string[]} */ (JSON.parse(String(x.target_json))), last: String(x.ctx_last ?? '') })));
    return r.n ? r.share : null;
  } finally {
    db.close();
  }
}

/**
 * S of each real reply, as the composer scores a candidate.
 * @param {PersonaRuntime} runtime
 * @param {readonly { id: number, ctxType: CtxType, lines: string[], last?: string }[]} replies
 * @param {string} seed
 * @param {number|null} [echoBase]  the person's real echo share (trainEchoShare); absent → the runtime's, if any
 * @param {Partial<import('../src/post/score').ScoreWeights>|null} [weights]  the config's generation.scoreWeights (A11.5):
 *   the threshold must be measured with the weights the composer scores with
 * @returns {number[]}
 */
function realScores(runtime, replies, seed, echoBase = runtime.realRates?.echo ?? null, weights = null) {
  return replies.map((u) => {
    const plan = samplePlan(runtime.stats, { ctxType: u.ctxType, scales: runtime.cfg.scales }, makeRng(`${seed}|seuil|${runtime.id}|${u.id}`));
    const echo = echoExcess(u.lines, u.last ?? null, echoBase);
    return scoreBreakdown({ lines: [...u.lines], ticOver: 0, rep: 0, echo }, {
      stats: runtime.stats, plan, charLm: runtime.charLm, serverLm: runtime.serverLm, assistantese: LEXICONS.assistantese.terms,
      weights,
    }).S;
  });
}

/**
 * Sets (a number) or removes (null) `scoreThreshold` in a stats file, validated.
 * @param {string} file @param {number|null} value
 */
function patchStats(file, value) {
  const raw = readJsonIfExists(file);
  if (!raw) throw new Error(`${path.basename(file)} absent : lancez l'étape 05`);
  /** @type {Record<string, unknown>} */
  const next = { ...raw };
  if (value === null) delete next.scoreThreshold;
  else next.scoreThreshold = value;
  parseOrThrow(PersonStatsSchema, next, path.basename(file));
  writeJson(file, next);
}

/**
 * @param {{ data: string, personas: string, quantile: number, minN: number, seed: string, run?: string|null, writeStats: boolean,
 *   config?: string|null, out?: (l: string) => void }} o
 */
async function computeThresholds(o) {
  const out = o.out ?? (() => {});
  if (!(o.quantile > 0 && o.quantile < 1)) throw new Error(`--quantile : entre 0 et 1 (${o.quantile})`);
  const runData = loadRunData(o.data);
  const all = selectPersonas(runData.peopleFile, 'all');
  const personas = selectPersonas(runData.peopleFile, o.personas);
  const global = evalConfig(o.config ?? null, o.data);
  const weights = global.generation.scoreWeights;
  const cfgs = simPersonaConfigs(all, 'prod');
  const people = People.load(runData.peopleFile, cfgs);
  const loader = require('../src/main').createDataLoader(o.data);
  const triples = o.run ? readRun(runDirOf(o.data, o.run)).triples : null;
  /** @type {Record<string, any>} */
  const res = {};
  for (const p of personas) {
    const base = /** @type {import('../src/types').PersonaConfig} */ (cfgs.find((c) => c.id === p.personaId));
    // no retrieval index: only the scoring parts of the runtime are used
    const cfg = { ...base, files: { ...base.files, index: null } };
    const runtime = await PersonaRuntime.load(cfg, loader, people, { paths: { globalStats: global.paths.globalStats, denylist: global.paths.denylist } });
    try {
      const replies = devReplies(o.data, p.personaId);
      const echoBase = trainEchoShare(o.data, p.personaId);
      const S = realScores(runtime, replies, o.seed, echoBase, weights).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
      const threshold = S.length >= o.minN ? round(quantile(S, o.quantile)) : null;
      /** @type {Record<string, unknown>} */
      const r = {
        personId: p.personId, n: S.length, threshold, p50: round(quantile(S, 0.5)), mean: round(mean(S)),
        min: round(S[0] ?? null), max: round(S.at(-1) ?? null), charLm: runtime.charLm !== null, echoBase: round(echoBase), written: false,
      };
      if (triples && threshold !== null) {
        const sent = triples.filter((t) => t.personaId === p.personaId && t.generated.kind === 'speak');
        const scores = sent.map((t) => Number(/** @type {any} */ (t.scores)?.candidateScore)).filter((x) => Number.isFinite(x));
        r.run = { sent: scores.length, below: scores.filter((x) => x < threshold).length };
      }
      if (o.writeStats) {
        patchStats(path.join(o.data, 'stats', `${p.personId}.json`), threshold);
        r.written = threshold !== null;
      }
      res[p.personaId] = r;
      out(`seuil ${p.personaId.padEnd(12)} n=${S.length} p${Math.round(o.quantile * 100)}=${threshold ?? '-'} (médiane ${r.p50 ?? '-'})${r.run ? ` · run : ${/** @type {any} */ (r.run).below}/${/** @type {any} */ (r.run).sent} sous le seuil` : ''}${r.written ? ' · écrit' : ''}`);
    } finally {
      runtime.close();
    }
  }
  const doc = {
    version: 1,
    createdAt: new Date().toISOString(),
    method: {
      quantile: o.quantile, minN: o.minN, seed: o.seed, source: 'index de production, unités reply du split dev',
      plan: 'samplePlan(stats, ctxType), graine par unité', rep: 0, ticOver: 0,
      echo: 'part de mots repris du message auquel on répond, au-delà de la part réelle (unités reply du split train)',
      config: o.config ?? null,
      weights,
    },
    personas: res,
  };
  writeJsonFile(thresholdsFile(o.data), doc);
  return doc;
}

/** @param {readonly string[]} argv */
async function main(argv) {
  const a = parseCli(argv, {
    '--data': ['data', 'path'], '--personas': ['personas', 'string'], '--quantile': ['quantile', 'number'], '--min-n': ['minN', 'int'],
    '--seed': ['seed', 'string'], '--run': ['run', 'string'], '--write-stats': ['writeStats', 'flag'], '--config': ['config', 'path'],
  }, { data: DEFAULT_DATA_DIR, personas: 'all', quantile: 0.1, minN: 50, seed: '42', run: '', writeStats: false, config: '' });
  await computeThresholds({ ...a, run: a.run || null, config: a.config || null, out: (l) => process.stdout.write(`${l}\n`) });
  return 0;
}

module.exports = { computeThresholds, devReplies, trainEchoShare, realScores, patchStats, quantile, thresholdsFile, main };

runCli(module, main);

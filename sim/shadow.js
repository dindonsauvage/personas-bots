'use strict';
/**
 * Shadow mode (SPEC §22.1): the real messages of the run's channels stream into the Director at their real
 * timestamps; every persona human's messages are replayed as his persona with `teacherForced: true` (sim/corpus.js).
 * The Director decides on every settled burst as it would live (traces: h, gates, the draw, L), its claims run dry
 * (`dryRun`: they wait, type and "send" without sending, so the persona stays busy and the caps are reserved as live),
 * and nothing it plans enters the transcript (open loop).
 *
 * Messages of the other channels feed presence only (Director.onActivity: the twin's ELSEWHERE, `engaged`). The
 * `--warmup-h` hours before `--from` are loaded first (transcript history and presence), without ticks.
 *
 * `--compose teacher`: at each slot where P really answers (the first message of his burst, or the slots of the eval
 * cases when data/eval/cases/<persona>.jsonl exist), the persona composes from the real prefix with the real composer
 * (PersonaRuntime: bible, stats, index…), with a sampled plan (`--oracle-plan`: the real reply's length and parts);
 * the (context, real, generated) triples go to triples.jsonl. The turn-taking claims keep the dry placeholder.
 */
const fs = require('node:fs');
const path = require('node:path');
const { PersonaRuntime } = require('../src/persona/persona');
const { compose: realCompose } = require('../src/persona/composer');
const { samplePlan } = require('../src/persona/planner');
/** The injected file loader of src/main.js (A7.2), required only when personas load their full runtime. @param {string} dataDir */
const createDataLoader = (dataDir) => require('../src/main').createDataLoader(dataDir);
const { createLogger } = require('../src/obs/log');
const { buildScene, isSpeech, countWords } = require('../src/core/scene');
const { analyze, anchorOf } = require('../src/core/addressing');
const { makeRng } = require('../src/core/rng');
const { readJsonl } = require('../scripts/pipeline/lib/common');
const { createEngine, placeholderComposer, simSecrets } = require('./engine');
const {
  openSimCorpus, selectPersonas, simPersonaConfigs, makeRelabel, loadRunData, simGlobalConfig, simConfigFile, parisRange,
} = require('./corpus');
const { RunRecorder, writeJsonl, runDir } = require('./record');

/** @typedef {import('../src/types').Turn} Turn */
/** @typedef {import('../src/types').Claim} Claim */
/** @typedef {import('./run').SimArgs} SimArgs */

const H_MS = 300_000;
const BURST_GAP_MS = 60_000;
/** Turns of transcript history loaded per run channel before --from. */
const WARMUP_TURNS = 300;

/** @type {readonly ['XS', 'S', 'M', 'L', 'XL']} */
const BUCKETS = ['XS', 'S', 'M', 'L', 'XL'];
/** @param {number} words */
const bucketOfWords = (words) => (words <= 3 ? 0 : words <= 8 ? 1 : words <= 20 ? 2 : words <= 45 ? 3 : 4);

/**
 * @param {SimArgs} a
 * @param {{ out?: (line: string) => void, env?: NodeJS.ProcessEnv }} [o]
 */
async function runShadow(a, { out = () => {}, env = process.env } = {}) {
  if (!a.channels) throw new Error('--channels requis (regex sur les noms de salons, ex. "general|jeux")');
  const data = loadRunData(a.data);
  const from = a.from ?? data.split?.testStart;
  const to = a.to ?? data.split?.testEnd;
  if (!from || !to) throw new Error('--from et --to requis (pas de eval/split.json)');
  const { fromTs, toTs } = parisRange(from, to);
  const corpus = openSimCorpus(a.data);
  const dir = runDir(a.data, 'shadow', a.out);
  try {
    const re = new RegExp(a.channels, 'iu');
    // a channel is selected by its name (case-insensitive) or its id
    const runChannels = [...corpus.channels.values()].filter((c) => re.test(c.name) || re.test(c.id));
    if (!runChannels.length) throw new Error(`aucun salon ne correspond à --channels ${a.channels}`);
    const channelIds = new Set(runChannels.map((c) => c.id));
    const personas = selectPersonas(data.peopleFile, a.personas);
    const configFile = simConfigFile(a);
    const global = simGlobalConfig(configFile, { dryRun: true });
    const personaCfgs = simPersonaConfigs(personas, a.index, global);
    const relabel = makeRelabel(personas);
    const log = createLogger({ level: a.logLevel, sink: (line) => process.stderr.write(`${line}\n`) });
    const teacher = a.compose === 'teacher';
    const placeholder = placeholderComposer();
    const loader = teacher ? createDataLoader(a.data) : null;

    const engine = await createEngine({
      // the history is merged at `from` (as at a boot): turns older than now never tick, an unanswered ping < 5 min may
      global, personaCfgs, peopleFile: data.peopleFile, start: fromTs - 1, seed: a.seed, llm: a.llm,
      cachePath: path.join(a.data, global.paths.llmCache), secrets: a.llm === 'stub' ? null : simSecrets(global, a.data, env),
      compose: placeholder, samplePlan: /** @type {any} */ (samplePlan), model: data.model, globalStats: data.globalStats, log, echo: false,
      guildId: corpus.guildId,
      setupPeople: (people) => corpus.rememberNames(people),
      personas: async (people) => {
        if (teacher && loader) {
          const opts = { log: log.child({ scope: 'persona' }), retrieval: global.retrieval, paths: { globalStats: global.paths.globalStats, denylist: global.paths.denylist } };
          return Promise.all(personaCfgs.map((cfg) => PersonaRuntime.load(cfg, loader, people, opts)));
        }
        return personaCfgs.map((cfg) => ({
          id: cfg.id, personId: cfg.personId, stats: data.stats(/** @type {string} */ (cfg.personId)), lexicon: data.lexicon(/** @type {string} */ (cfg.personId)), cfg,
        }));
      },
    });
    const { director, driver, store, clock } = engine;
    for (const c of runChannels) {
      const parent = c.parentId ? corpus.channels.get(c.parentId) : null;
      director.registerChannel({ id: c.id, name: c.name, parentId: c.parentId, parentName: parent?.name ?? null, isThread: c.isThread });
    }
    const recorder = new RunRecorder(director, { features: a.features, channels: channelIds });
    await director.start();

    // ── warm-up: transcript history of the run channels, presence everywhere (no tick)
    const warmFrom = fromTs - a.warmupH * 3_600_000;
    for (const c of runChannels) {
      const hist = corpus.before(c.id, fromTs, WARMUP_TURNS, warmFrom).map(relabel);
      if (hist.length) await director.bootstrap(c.id, hist);
    }
    for (const t of corpus.between(warmFrom, fromTs)) {
      if (channelIds.has(t.channelId)) continue;
      const r = relabel(t);
      director.onActivity({ channelId: r.channelId, userId: r.author.id, ts: r.ts, bot: r.author.kind === 'extbot' });
    }
    await driver.advanceTo(fromTs);

    // ── teacher forcing: the slots to compose
    const cases = teacher ? loadCases(a.data, personas.map((p) => p.personaId)) : new Map();
    const events = corpus.between(fromTs, toTs);
    /** @type {any[]} */
    const triples = [];
    let composed = 0;
    /** @type {Map<string, Turn>} channel → last turn delivered */
    const lastIn = new Map();
    out(`shadow : ${events.length} messages (${events.filter((t) => channelIds.has(t.channelId)).length} dans ${runChannels.length} salon(s)), ${personas.length} personas`);

    for (let i = 0; i < events.length; i++) {
      const raw = events[i];
      await driver.advanceTo(raw.ts);
      const t = relabel(raw);
      if (!channelIds.has(t.channelId)) {
        director.onActivity({ channelId: t.channelId, userId: t.author.id, ts: t.ts, bot: t.author.kind === 'extbot' });
        continue;
      }
      if (teacher && t.teacherForced && isSpeech(t)) {
        const prev = lastIn.get(t.channelId) ?? null;
        const startsBurst = !prev || prev.author.id !== t.author.id || t.ts - prev.ts > BURST_GAP_MS;
        const kase = prev ? cases.get(prev.id) ?? null : null;
        const wanted = cases.size ? kase !== null && kase.personaId === t.author.personaId : startsBurst && composed < a.composeLimit;
        if (startsBurst && wanted) {
          const realBurst = [t];
          for (let j = i + 1; j < events.length; j++) {
            const n = events[j];
            if (n.channelId !== t.channelId) continue;
            if (n.author.personId !== t.author.personId || n.ts - realBurst[realBurst.length - 1].ts > BURST_GAP_MS) break;
            realBurst.push(n);
          }
          triples.push(await teacherCompose(engine, t, realBurst, kase, a, composed));
          composed++;
        }
      }
      await director.onEvent({ type: 'message', turn: t });
      lastIn.set(t.channelId, t);
    }
    await driver.advanceTo(Math.max(clock.now(), toTs) + H_MS + 60_000);
    await director.stop();

    const meta = {
      mode: 'shadow', from, to, fromTs, toTs, channels: runChannels.map((c) => c.id), personas: personas.map((p) => ({ id: p.personaId, personId: p.personId })),
      seed: a.seed, llm: a.llm, compose: a.compose, index: a.index, horizonSec: global.turnTaking.horizonSec,
      model: data.model ? /** @type {any} */ (data.model).trainedOn?.inputHash ?? 'ajusté' : 'a-priori (FALLBACK_MODEL)',
      warmupH: a.warmupH, triples: triples.length, config: configFile ? path.basename(configFile) : null, caps: global.turnTaking.caps,
      scales: Object.fromEntries(personaCfgs.map((c) => [c.id, { speak: c.scales.speak, initiative: c.scales.initiative, reactions: c.scales.reactions }])),
    };
    const run = recorder.write(dir, store, meta);
    if (teacher) writeJsonl(path.join(dir, 'triples.jsonl'), triples);
    out(`shadow : ${run.counts.turns} tours, ${run.counts.ticks} ticks, ${run.counts.claims} claims${teacher ? `, ${triples.length} triplets` : ''}`);
    await engine.close();
    return { dir, run };
  } finally {
    corpus.close();
  }
}

/**
 * Eval cases of the personas (data/eval/cases/<personaId>.jsonl, WP15 step 12), by the id of their last context
 * message: the reply slot follows it.
 * @param {string} dataDir @param {string[]} personaIds
 * @returns {Map<string, any>}
 */
function loadCases(dataDir, personaIds) {
  /** @type {Map<string, any>} */
  const out = new Map();
  for (const p of personaIds) {
    const file = path.join(dataDir, 'eval', 'cases', `${p}.jsonl`);
    if (!fs.existsSync(file)) continue;
    for (const c of readJsonl(file)) {
      const last = c.contextMsgIds?.at(-1);
      if (last) out.set(String(last), c);
    }
  }
  return out;
}

/**
 * The Director's composer during a teacher-forced composition: the real composer for that claim only, the run's
 * composer (the dry placeholder) for every other claim (stub/cache mode moves virtual time while it waits, so other
 * claims may reach their compose step meanwhile; they must neither call the LLM nor count as teacher outputs).
 * @param {import('../src/types').ComposeFn|null} fallback
 * @param {string} claimId
 * @param {import('../src/types').ComposeFn} [real]
 * @returns {import('../src/types').ComposeFn}
 */
function teacherRouting(fallback, claimId, real = /** @type {any} */ (realCompose)) {
  return (claim, ctx) => {
    if (claim.id === claimId) return real(claim, ctx);
    if (!fallback) return Promise.reject(new Error('aucun composeur injecté'));
    return fallback(claim, ctx);
  };
}

/**
 * One teacher-forced composition (§22.1): persona p composes, from the real prefix, the slot where P really answered.
 * @param {import('./engine').Engine} engine
 * @param {Turn} first P's real message (relabelled), not yet delivered
 * @param {Turn[]} realBurst
 * @param {any} kase  the eval case, or null
 * @param {SimArgs} a
 * @param {number} n
 */
async function teacherCompose(engine, first, realBurst, kase, a, n) {
  const { director, clock } = engine;
  const p = /** @type {string} */ (first.author.personaId);
  const tr = director.transcripts.get(first.channelId);
  // the burst P answers: the speech turns since P's previous one (at most 10)
  const before = tr.turns().filter((t) => isSpeech(t) && !t.deleted);
  let k = before.length;
  while (k > 0 && before[k - 1].author.personaId !== p && before.length - k < 10) k--;
  const turns = before.slice(k);
  const now = clock.now();
  const real = { ids: realBurst.map((t) => t.id), texts: realBurst.map((t) => t.text) };
  const base = { caseId: kase?.caseId ?? null, personaId: p, channelId: first.channelId, ts: first.ts, contextIds: tr.window({}).map((t) => t.id), real };
  if (!turns.length) return { ...base, generated: { kind: 'skip', reason: 'pas de contexte' } };
  const last = turns[turns.length - 1];
  const burst = { channelId: first.channelId, authorId: last.author.id, turns, startTs: turns[0].ts, endTs: last.ts };
  const scene = buildScene(burst, tr);
  const A = analyze(burst, tr, director.people, () => 'AWAY', scene, { personaIds: [p] });
  const ctxType = kase?.ctxType ?? scene.ctxTypeFor(p);
  const w = A.bots[p]?.w ?? 0;
  const cond = w >= 0.7 ? 'addressed' : director.presence.engaged(p, now) ? 'engaged' : 'cold';
  const anchorId = anchorOf(A, p);
  const rng = makeRng(a.seed).fork('teacher', first.id);
  const mode = director.modeFor(p, first.channelId, now);
  let plan = director.planFor(p, { ctxType, scene, twin: 'AWAY', mode, anchor: anchorId ? tr.get(anchorId) ?? null : null }, rng);
  if (a.oraclePlan) {
    const words = realBurst.reduce((s, t) => s + countWords(t.text), 0);
    const bucket = BUCKETS[bucketOfWords(words)];
    plan = { ...plan, bucket, parts: /** @type {1|2|3|4} */ (Math.min(4, Math.max(1, realBurst.length))) };
  }
  /** @type {Claim} */
  const claim = {
    id: `t${first.id}`, personaId: p, channelId: first.channelId, kind: 'reply', anchorId, createdSeq: tr.version, composeSeq: tr.version,
    createdAt: now, cond, L: Math.max(0, first.ts - last.ts), sendAt: now, genStartAt: now, plan, state: 'composing', regen: 0,
    forceReply: false, reason: null, parts: [], sentIds: [], traceId: `teacher-${n}`,
  };
  const saved = director.composeFn;
  // only this claim composes for real: the dry turn-taking claims whose timers fire meanwhile keep the placeholder
  director.composeFn = teacherRouting(saved, claim.id);
  try {
    let settled = false;
    const pending = director.composeClaim(/** @type {any} */ ({ claim, abort: new AbortController(), reactClass: scene.reactClass, llmCalls: 0 }))
      .finally(() => {
        settled = true;
      });
    pending.catch(() => {});
    // stub/cache: a retry backoff waits on virtual time, which only moves when driven
    if (!engine.driver.live) {
      await new Promise((resolve) => setImmediate(resolve));
      if (!settled) await engine.driver.until(() => settled, 10 * 60_000);
    }
    const r = /** @type {any} */ (await pending);
    const generated = r.kind === 'speak' ? { kind: 'speak', texts: r.parts.map((/** @type {any} */ x) => x.text) } : r.kind === 'react' ? { kind: 'react', emoji: r.emoji } : { kind: 'silence', reason: r.reason };
    return { ...base, anchorId, ctxType, cond, plan: { bucket: plan.bucket, parts: plan.parts, ctxType: plan.ctxType }, generated, meta: r.meta ? { calls: r.meta.calls, usd: r.meta.usd, cacheHit: r.meta.cacheHit } : null };
  } catch (e) {
    return { ...base, generated: { kind: 'error', reason: e instanceof Error ? e.name : 'erreur' } };
  } finally {
    director.composeFn = saved;
  }
}

module.exports = { runShadow, loadCases, teacherRouting };

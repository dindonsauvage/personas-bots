#!/usr/bin/env node
'use strict';
/**
 * Teacher-forced generation (SPEC §22.1 "--compose teacher", §22.2; AMENDMENTS A9.7): every eval case of
 * data/eval/cases/<personaId>.jsonl (pipeline step 12) is composed by its persona from the REAL prefix, with the
 * EVAL index (train split only), and the (context ids, real reply, generated reply, plan, scores, cost) triples go
 * to data/eval/runs/<name>/triples.jsonl, with run.json (parameters, counts, cost).
 *
 *   node eval/generate.js --name <run> [--split test|dev] [--per-persona N] [--personas all|a,b] [--llm live|cache|stub]
 *        [--config <v2 config>] [--set a.b=value]... [--seed 42] [--oracle-plan] [--concurrency 3] [--data <dir>] [--fresh]
 *
 * `--set` overrides one key of the run's config (value read as JSON, else a string; the key must exist; the result is
 * validated again): the config-level ablations of §22.2 on `--split dev`, e.g. shots `retrieval.situational=0` (and
 * `retrieval.lowDataSituational`), anchors `retrieval.anchors=0`, `generation.n=1`, penalties
 * `generation.presencePenalty=0`, the reply model `llm.routes.reply.model="…"`. They are recorded in run.json; a run
 * folder made with other parameters (split, seed, oracle plan, config file, overrides: params.json) is not resumed
 * (use --fresh or another name).
 *
 * A dedicated runner rather than `sim/run.js --mode shadow --compose teacher`: shadow replays the whole window through
 * the Director (and, live, moderates every human burst of it), while a case needs only its prefix. The composition is
 * the SAME as shadow's teacher step and as live: Director-equivalent compose deps, real composer (persona/composer.js:
 * retrieval → prompt → persona call → post pipeline → safety), sampled plan (persona/planner.js; `--oracle-plan`: the
 * real reply's bucket, part count and form — an emote alone, a GIF, text), twin AWAY. Only the composing persona's human is replayed as the persona
 * ("Prénom (toi)", teacher-forced); everyone else stays the human they were — shadow relabels every persona human
 * as a bot, which would tell the model it is talking to bots.
 *
 * LLM: `stub` (no key, no network: tests, plumbing), `cache` (record/replay cache read-only: a miss is an error,
 * never a network call), `live` (Mistral, cache read-write, so a rerun is a cache hit; `random_seed` fixed per case).
 * The config defaults to data/config-pipeline.json (A1-bis: a higher dailyUsd). The key comes from MISTRAL_API_KEY,
 * else the v1 `mistralApiKey` of data/config.json, read by code and never printed.
 *
 * Own outputs (AMENDMENTS A11.1): a case is composed with the persona's lines generated for its earlier cases of the
 * run (case order, ≤ 500) as `ownOutputs`, as live; a persona's cases therefore run one after the other, and
 * `--concurrency` personas at a time.
 * Resumable: a case already in triples.jsonl with a result other than `error` is kept (`--fresh` starts over), as long
 * as the run parameters are the same (params.json).
 * G10 `--overlay <dir>`: persona data files that override data/'s for this run only (eval/overlay.js: bibles/<persona>.md,
 * stats/<person>.json, stats/<person>.lexicon.json, lexicon/formulas.json entries for some persons — measured on their
 * TRAIN messages as step 15 does —, config.json personaScales knobs); its hash goes into params.json, its paths into
 * run.json, and the lexicons it changed into <run>/overlay/stats/ (eval/formulas.js and eval/style.js read them for the
 * run). data/ is never written. The personas' configs take the run config's personaScales (withPersonaScales, as live:
 * the G10 length knob `lengthShift`).
 * Console and logs: counts, ids and costs only.
 */
const fs = require('node:fs');
const path = require('node:path');
const { ChannelTranscript } = require('../src/core/transcript');
const { People } = require('../src/core/people');
const { buildScene, isSpeech } = require('../src/core/scene');
const { analyze, anchorOf } = require('../src/core/addressing');
const { makeRng, hash32 } = require('../src/core/rng');
const { frDuration } = require('../src/core/render');
const { channelKindOf, compileChannelKinds } = require('../src/core/channelKinds');
const { resolveMode } = require('../src/modes');
const { LlmClient } = require('../src/llm/client');
const { createStubProvider } = require('../src/llm/providers/stub');
const { PersonaRuntime } = require('../src/persona/persona');
const { compose } = require('../src/persona/composer');
const { samplePlan } = require('../src/persona/planner');
const { replyStyleOf } = require('../src/post/forms');
const { createLogger } = require('../src/obs/log');
const { countWords, bucketOf, formOfLines } = require('../src/post/text');
const { FORMULA_WINDOW } = require('../src/post/repetition');
const { rowToTurn, TURN_COLUMNS } = require('../scripts/pipeline/lib/corpus');
const { readJsonl, readJsonIfExists } = require('../scripts/pipeline/lib/common');
const { channelKindSource, assertNetworkAllowed } = require('../scripts/pipeline/persona/shared');
const { casesFile } = require('../scripts/pipeline/12-evalsets');
const { GlobalConfigSchema } = require('../src/data/schemas');
const { simSecrets } = require('../sim/engine');
const { readOverlay, overlayGlobal, overlayLoader, trainOfCorpus, runLexiconFile, namesSource } = require('./overlay');
const { openSimCorpus, selectPersonas, simPersonaConfigs, makeRelabel, loadRunData, simGlobalConfig } = require('../sim/corpus');
const {
  DEFAULT_DATA_DIR, runDirOf, writeJsonl, appendJsonl, writeJsonFile, parseCli, runCli, replyLine, round,
} = require('./common');

/** @typedef {import('../src/types').Turn} Turn */
/** @typedef {import('../src/types').Claim} Claim */
/** @typedef {import('../src/types').EvalCase} EvalCase */
/** @typedef {import('../src/types').GlobalConfig} GlobalConfig */
/** @typedef {import('../src/types').PersonaConfig} PersonaConfig */
/** @typedef {import('../src/types').Logger} Logger */
/** @typedef {import('./common').Triple} Triple */
/** @typedef {import('../sim/corpus').SimCorpus} SimCorpus */

/**
 * G8: the post flags kept in the triples (what a G8 rule cut, moved or added; data ids, no text). G8 B: a tic added
 * (`tic-add:<id>`), an over-used opener cut or kept on the regeneration. G8 repair 2 (DEV check n° 2 §4: what undid a
 * split message went untraced): the messages of a formula dropped (`formula-line:<id>`), a date phrase or line cut, a tic
 * removed at a line's edge, the plan's messages split at the end (`parts-split`), a laugh cut / alone / kept, a dangling
 * message dropped. G9: a formula's sentence dropped, a recurring motif's or a bible word's message dropped, a long
 * continuation joined, an over-used first word cut or kept, the drawn emoji swapped in or added. G9 repair 2: a motif's
 * or a bible word's sentence dropped. G10: a long continuation cut (no separator), a rare opener or a formula cut by the
 * noCommit last resort. G11: a reply of several messages kept or made by the multi-message catch-up, an emote alone the
 * plan drew put in place of words, a final mark drawn at the person's shares.
 */
const G8_FLAG = /^(?:opener:|tic-add:|emoji-moved$|echo-line$|echo-cut$|long-cut$|long-kept$|assistantese-cut$|opener-div-cut$|opener-div-kept$|clause-split$|formula-line:|date-cut$|tic-cut$|parts-split$|laugh-cut$|laugh-only$|laugh-kept$|dangling$|formula-sentence$|motif-line$|lore-line$|motif-sentence$|lore-sentence$|cont-join$|opener-word-cut$|opener-word-kept$|emoji-swap$|emoji-add$|cont-cut$|opener-forced$|formula-forced:|multi-catchup$|emote-forced$|end-mark$)/;

const ENGAGED_MS = 45 * 60_000;
const BURST_TURNS = 10;
const ADDRESSED_W = 0.7;

/**
 * @typedef {object} GenerateArgs
 * @property {string|null} name
 * @property {string} data
 * @property {'test'|'dev'} split
 * @property {number|null} perPersona  null: every case of the split
 * @property {string} personas
 * @property {'live'|'cache'|'stub'} llm
 * @property {string|null} config
 * @property {string} seed
 * @property {boolean} oraclePlan
 * @property {number} concurrency
 * @property {boolean} fresh
 * @property {'error'|'warn'|'info'|'debug'} logLevel
 * @property {string[]} [set]  config overrides "a.b.c=value" (ablations)
 * @property {string|null} [overlay]  G10: a folder of persona data files overriding data/'s for the run (eval/overlay.js)
 */

/** @param {readonly string[]} argv @returns {GenerateArgs} */
function parseArgs(argv) {
  const a = parseCli(argv, {
    '--name': ['name', 'string'], '--data': ['data', 'path'], '--split': ['split', 'string'], '--per-persona': ['perPersona', 'int'],
    '--personas': ['personas', 'string'], '--llm': ['llm', 'string'], '--config': ['config', 'path'], '--seed': ['seed', 'string'],
    '--oracle-plan': ['oraclePlan', 'flag'], '--concurrency': ['concurrency', 'int'], '--fresh': ['fresh', 'flag'],
    '--log-level': ['logLevel', 'string'], '--set': ['set', 'list'], '--overlay': ['overlay', 'path'],
  }, /** @type {GenerateArgs} */ ({
    name: null, data: DEFAULT_DATA_DIR, split: 'test', perPersona: null, personas: 'all', llm: 'cache', config: null, seed: '42',
    oraclePlan: false, concurrency: 3, fresh: false, logLevel: 'warn', set: [], overlay: null,
  }));
  if (!a.name) throw new Error('--name requis (dossier data/eval/runs/<nom>)');
  if (!['test', 'dev'].includes(a.split)) throw new Error(`--split : test ou dev (${a.split})`);
  if (!['live', 'cache', 'stub'].includes(a.llm)) throw new Error(`--llm : live, cache ou stub (${a.llm})`);
  if (!['error', 'warn', 'info', 'debug'].includes(a.logLevel)) throw new Error(`--log-level : ${a.logLevel}`);
  if (a.concurrency < 1) throw new Error('--concurrency : au moins 1');
  return a;
}

/**
 * The run's global config: the given v2 file, else data/config-pipeline.json, else the defaults (sim settings:
 * every channel allowed, dry run), then the `--set` overrides.
 * @param {string|null} file @param {string} dataDir @param {readonly string[]} [sets]
 */
function evalConfig(file, dataDir, sets = []) {
  const profile = path.join(dataDir, 'config-pipeline.json');
  return applyOverrides(simGlobalConfig(file ?? (fs.existsSync(profile) ? profile : null), { dryRun: true }), sets);
}

/**
 * G11 review (FIX11B: the default run config, data/config-pipeline.json, has no personaScales while the live config gives
 * two personas `lengthShift -1` — a run made with it measures them without their live length knob, and a v1 / v2
 * comparison of them measures nothing): the evaluated personas whose length knob in the run's config (before any overlay)
 * is not the live config's. Only the `personaScales` key of `<data>/config.json` is read (the file holds the v1 key: never
 * copied, never printed). [] without a readable live config.
 * @param {GlobalConfig} global  the run's config, before the overlay
 * @param {string} dataDir
 * @param {readonly string[]} personaIds
 * @returns {{ personaId: string, run: number, live: number }[]}
 */
function lengthShiftDrift(global, dataDir, personaIds) {
  /** @type {Record<string, { lengthShift?: number }>} */
  let live;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8').replace(/^﻿/, ''));
    live = raw && typeof raw.personaScales === 'object' && raw.personaScales ? raw.personaScales : {};
  } catch {
    return [];
  }
  const run = /** @type {Record<string, { lengthShift?: number }>} */ (global.personaScales ?? {});
  return personaIds
    .map((id) => ({ personaId: id, run: Number(run[id]?.lengthShift ?? 0), live: Number(live[id]?.lengthShift ?? 0) }))
    .filter((d) => d.run !== d.live);
}

/**
 * G12 (the FIX11B trap again, for the knob `multiFromReplies`): the evaluated personas whose multi-message knob in the
 * run's config (before any overlay) is not the live config's (only the `personaScales` key of `<data>/config.json` is
 * read). [] without a readable live config. G12 review: `key`, any boolean knob (also `widerShortForms`).
 * @param {GlobalConfig} global  the run's config, before the overlay
 * @param {string} dataDir
 * @param {readonly string[]} personaIds
 * @param {'multiFromReplies'|'widerShortForms'} [key]
 * @returns {{ personaId: string, run: boolean, live: boolean }[]}
 */
function multiKnobDrift(global, dataDir, personaIds, key = 'multiFromReplies') {
  /** @type {Record<string, Record<string, unknown>>} */
  let live;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8').replace(/^﻿/, ''));
    live = raw && typeof raw.personaScales === 'object' && raw.personaScales ? raw.personaScales : {};
  } catch {
    return [];
  }
  const run = /** @type {Record<string, Record<string, unknown>>} */ (global.personaScales ?? {});
  return personaIds
    .map((id) => ({ personaId: id, run: run[id]?.[key] === true, live: live[id]?.[key] === true }))
    .filter((d) => d.run !== d.live);
}

/**
 * Keys `--set` may change: the generation knobs of the §22.2 ablations only. Never safety, paths, modes, budget or a
 * provider's URL (the floor holds in every run, and the API key goes to the configured host only).
 */
const SET_ALLOWED = Object.freeze([
  /^retrieval\.[^.]+$/, /^generation\.[^.]+$/, /^transcript\.[^.]+$/, /^llm\.routes\.[^.]+\.(?:model|fallbackModel)$/,
  /^llm\.providers\.[^.]+\.capabilities\.(?:n|penalties|seed)$/,
]);

/**
 * `--set a.b.c=value` overrides (see the header): JSON value, else the raw string; the key must be an allowed one
 * (SET_ALLOWED) and already exist (a typo is an error, not a silent no-op); the config is validated again.
 * @param {GlobalConfig} global @param {readonly string[]} sets
 * @returns {GlobalConfig}
 */
function applyOverrides(global, sets) {
  if (!sets.length) return global;
  /** @type {any} */
  const raw = structuredClone(global);
  for (const s of sets) {
    const eq = s.indexOf('=');
    if (eq <= 0) throw new Error(`--set : chemin=valeur attendu (${s})`);
    const keyPath = s.slice(0, eq).trim();
    if (!SET_ALLOWED.some((re) => re.test(keyPath))) {
      throw new Error(`--set : ${keyPath} non modifiable (seulement retrieval.*, generation.*, transcript.*, llm.routes.<route>.model|fallbackModel, llm.providers.<p>.capabilities.n|penalties|seed)`);
    }
    const keys = keyPath.split('.');
    const text = s.slice(eq + 1);
    /** @type {unknown} */
    let v;
    try {
      v = JSON.parse(text);
    } catch {
      v = text;
    }
    let o = raw;
    for (const k of keys.slice(0, -1)) {
      if (o === null || typeof o !== 'object' || o[k] === null || typeof o[k] !== 'object') throw new Error(`--set : clé inconnue ${keys.join('.')}`);
      o = o[k];
    }
    const last = /** @type {string} */ (keys.at(-1));
    if (!Object.prototype.hasOwnProperty.call(o, last)) throw new Error(`--set : clé inconnue ${keys.join('.')}`);
    o[last] = v;
  }
  return GlobalConfigSchema.parse(raw);
}

/**
 * The LLM gateway of a run (see the header). Every request's cost is summed in `usage`.
 * @param {GlobalConfig} global
 * @param {{ llm: 'live'|'cache'|'stub', dataDir: string, seed: string, log: Logger, env?: NodeJS.ProcessEnv,
 *   stub?: Parameters<typeof createStubProvider>[0] }} o
 */
function makeLlm(global, o) {
  /** @type {{ calls: number, usd: number, byPurpose: Record<string, { calls: number, usd: number }>, cacheHits: number, errors: number }} */
  const usage = { calls: 0, usd: 0, byPurpose: {}, cacheHits: 0, errors: 0 };
  /** @param {import('../src/llm/types').UsageRecord} rec */
  const onUsage = (rec) => {
    usage.calls++;
    usage.usd += Number(rec.usd) || 0;
    if (rec.cacheHit) usage.cacheHits++;
    if (rec.status !== 'ok' && rec.status !== 'cache') usage.errors++;
    const k = String(rec.purpose ?? 'autre');
    const b = usage.byPurpose[k] ?? (usage.byPurpose[k] = { calls: 0, usd: 0 });
    b.calls++;
    b.usd += Number(rec.usd) || 0;
  };
  const rng = makeRng(`${o.seed}|llm`);
  const log = o.log.child({ scope: 'llm' });
  if (o.llm === 'stub') {
    /** @type {Record<string, any>} */
    const providers = {};
    for (const name of Object.keys(global.llm.providers)) providers[name] = createStubProvider({ name, ...o.stub });
    const g = global.llm;
    // the stub has no quota: no rate limit (route, model, global)
    const routes = /** @type {any} */ (Object.fromEntries(Object.entries(g.routes).map(([k, r]) => [k, r ? { ...r, rps: null } : r])));
    const cfg = { ...g, cache: /** @type {const} */ ('off'), rps: 1000, routes, modelRps: {} };
    return { llm: new LlmClient({ cfg, log, rng, providers, cache: null, timeZone: global.timeZone, onUsage }), usage, providers };
  }
  if (o.llm === 'live') assertNetworkAllowed('eval/generate --llm live');
  const llm = new LlmClient({
    cfg: { ...global.llm, cache: o.llm === 'live' ? 'rw' : 'ro' }, log, rng, secrets: simSecrets(global, o.dataDir, o.env ?? process.env),
    cachePath: path.join(o.dataDir, global.paths.llmCache), timeZone: global.timeZone, onUsage,
  });
  return { llm, usage, providers: null };
}

/**
 * The persona's world: People where only this persona has a bot user id (its human's: teacher forcing), its runtime
 * with the eval index, and the relabelling of its human's turns.
 * @param {{ personaId: string, personId: string, userIds: string[] }} p
 * @param {{ personaId: string, personId: string, userIds: string[] }[]} all
 * @param {any} peopleFile
 * @param {SimCorpus} corpus
 * @param {GlobalConfig} global
 * @param {ReturnType<typeof createDataLoader>} loader
 * @param {Logger} log
 */
async function personaWorld(p, all, peopleFile, corpus, global, loader, log) {
  // G10: the run config's personaScales merged into the personas' scales, as live (the length knob `lengthShift`)
  const cfgs = simPersonaConfigs(all, 'eval', global).map((c) => (c.id === p.personaId ? c : { ...c, discord: { ...c.discord, botUserId: null } }));
  const people = People.load(peopleFile, cfgs);
  corpus.rememberNames(people);
  const cfg = /** @type {PersonaConfig} */ (cfgs.find((c) => c.id === p.personaId));
  const runtime = await PersonaRuntime.load(cfg, loader, people, {
    log: log.child({ scope: 'persona' }), retrieval: global.retrieval,
    paths: { globalStats: global.paths.globalStats, denylist: global.paths.denylist },
  });
  return { p, cfg, people, runtime, relabel: makeRelabel([p]), userIds: new Set(p.userIds) };
}

/** @param {string} dataDir */
const createDataLoader = (dataDir) => require('../src/main').createDataLoader(dataDir);

/**
 * Custom emojis of the guild as the live cache would hold them (name → id), from the corpus (most used id per name).
 * @param {SimCorpus} corpus
 * @returns {Map<string, { id: string, animated: boolean }>}
 */
function corpusEmojis(corpus) {
  /** @type {Map<string, { id: string, animated: boolean }>} */
  const out = new Map();
  try {
    for (const r of corpus.db.all('SELECT name, emoji_id, animated FROM custom_emojis ORDER BY name, n DESC')) {
      if (!out.has(String(r.name))) out.set(String(r.name), { id: String(r.emoji_id), animated: Number(r.animated) === 1 });
    }
  } catch {
    // older corpus without the table: no custom emoji resolves (they are dropped, as live with an empty cache)
  }
  return out;
}

/**
 * @param {SimCorpus} corpus @param {readonly string[]} ids
 * @returns {Turn[]} ascending seq
 */
function turnsById(corpus, ids) {
  if (!ids.length) return [];
  const rows = /** @type {Record<string, any>[]} */ (corpus.db.all(`SELECT ${TURN_COLUMNS} FROM messages m WHERE m.id IN (${ids.map(() => '?').join(',')})`, ...ids));
  return rows.map((r) => toTurn(corpus, r)).sort((a, b) => a.seq - b.seq);
}

/** @param {SimCorpus} corpus @param {Record<string, any>} r */
function toTurn(corpus, r) {
  return rowToTurn(r, { guildId: corpus.guildId, parentId: corpus.channels.get(String(r.channel_id))?.parentId ?? null });
}

/**
 * Own outputs a case's composer sees: as live (persona/composer.js HISTORY.own), the whole known history the G7
 * formula quota counts over (post/repetition.js FORMULA_WINDOW, 500); the other rules slice their own windows.
 */
const OWN_OUTPUTS = FORMULA_WINDOW;

/**
 * AMENDMENTS A11.1: what the persona "already said" when it composes a case: the lines it generated for its EARLIER
 * cases of the run (case order), oldest first, ≤ 500 — as live, where the repetition caps, the tic quota and the
 * retrieval's own-copy filter read the bot's recent outputs. Without them every case was composed as the bot's first
 * message ever, and the smoke-1 eval measured none of its repetition.
 * @param {readonly EvalCase[]} cases  every case of the run, in order
 * @param {ReadonlyMap<string, Triple>} done  results so far
 * @param {EvalCase} kase
 * @returns {string[]}
 */
function ownOutputsBefore(cases, done, kase) {
  /** @type {string[]} */
  const out = [];
  for (const c of cases) {
    if (c.caseId === kase.caseId) break;
    if (c.personaId !== kase.personaId) continue;
    const g = done.get(c.caseId)?.generated;
    if (g?.kind === 'speak') out.push(...(g.lines ?? []));
  }
  return out.slice(-OWN_OUTPUTS);
}

/**
 * G7: the same earlier replies as messages per reply, oldest first (≤ 500): the multi-message quota (post/forms.js
 * multiAllowed), as live (persona/composer.js: the store's outputs grouped by claim).
 * @param {readonly EvalCase[]} cases
 * @param {ReadonlyMap<string, Triple>} done
 * @param {EvalCase} kase
 * @returns {number[]}
 */
function ownReplyPartsBefore(cases, done, kase) {
  /** @type {number[]} */
  const out = [];
  for (const c of cases) {
    if (c.caseId === kase.caseId) break;
    if (c.personaId !== kase.personaId) continue;
    const g = done.get(c.caseId)?.generated;
    if (g?.kind === 'speak' && g.lines?.length) out.push(Math.min(4, g.lines.length));
  }
  return out.slice(-OWN_OUTPUTS);
}

/**
 * Composes one case. Never throws: a failure is an `error` triple (its reason is an error name, no text).
 * @param {EvalCase} kase
 * @param {Awaited<ReturnType<typeof personaWorld>>} world
 * @param {{ corpus: SimCorpus, global: GlobalConfig, llm: any, seed: string, oraclePlan: boolean, guildEmojis: Map<string, any>,
 *   kinds: ReturnType<typeof compileChannelKinds>, log: Logger }} env
 * @param {readonly string[]} [ownOutputs]  the persona's previous generated lines (ownOutputsBefore), oldest first
 * @param {readonly number[]|null} [ownReplyParts]  G7: the same replies as messages per reply (ownReplyPartsBefore);
 *   null → the composer falls back to the transcript's own turns
 * @returns {Promise<Triple>}
 */
async function composeCase(kase, world, env, ownOutputs = [], ownReplyParts = null) {
  const { corpus, global, log } = env;
  const { p, people, runtime, relabel } = world;
  const t0 = Date.now();
  /** @type {Triple} */
  const base = {
    caseId: kase.caseId, personaId: kase.personaId, personId: p.personId, split: kase.split, channelId: kase.channelId,
    convId: kase.convId, ts: 0, ctxType: kase.ctxType, wasAddressed: kase.wasAddressed, bucket: kase.bucket,
    contextIds: [...kase.contextMsgIds], anchorId: null, cond: null, real: [...kase.realReply],
    generated: { kind: 'skip', reason: 'non composé' }, plan: null, scores: null, cost: null,
  };
  try {
    const ctxTurns = turnsById(corpus, kase.contextMsgIds);
    if (ctxTurns.length === 0) return { ...base, generated: { kind: 'skip', reason: 'contexte introuvable' } };
    const lastCtx = ctxTurns[ctxTurns.length - 1];
    const firstRow = corpus.db.get(`SELECT ${TURN_COLUMNS} FROM messages m WHERE m.channel_id = ? AND m.seq > ? ORDER BY m.seq LIMIT 1`,
      kase.channelId, lastCtx.seq);
    const first = firstRow ? toTurn(corpus, /** @type {Record<string, any>} */ (firstRow)) : null;
    if (!first || first.author.personId !== p.personId) return { ...base, generated: { kind: 'skip', reason: 'réponse réelle introuvable' } };
    const now = first.ts;
    base.ts = now;

    // the transcript as the persona would hold it: the real prefix, its human's turns as its own (teacher forcing)
    const ch = corpus.channels.get(kase.channelId);
    const tr = new ChannelTranscript({ channelId: kase.channelId, cfg: global.transcript });
    tr.load(ctxTurns.map(relabel));
    const missing = [...new Set([...ctxTurns, first].map((t) => t.replyTo?.id).filter((id) => id && !tr.has(/** @type {string} */ (id))))];
    for (const t of turnsById(corpus, /** @type {string[]} */ (missing))) tr.addAnchor(relabel(t));

    // the burst P answers: the speech turns since P's previous one (≤ 10), as sim/shadow.js teacherCompose
    const before = tr.turns().filter((t) => isSpeech(t) && !t.deleted);
    let k = before.length;
    while (k > 0 && before[k - 1].author.personaId !== p.personaId && before.length - k < BURST_TURNS) k--;
    const turns = before.slice(k).filter((t) => t.author.personaId !== p.personaId);
    if (!turns.length) return { ...base, generated: { kind: 'skip', reason: 'pas de contexte' } };
    const last = turns[turns.length - 1];
    const burst = { channelId: kase.channelId, authorId: last.author.id, turns, startTs: turns[0].ts, endTs: last.ts };
    const scene = buildScene(burst, tr);
    const A = analyze(burst, tr, people, () => 'AWAY', scene, { personaIds: [p.personaId] });
    const ctxType = kase.ctxType;
    const late = ctxType === 'late';
    const anchorId = late && first.replyTo?.id && tr.get(first.replyTo.id) ? first.replyTo.id : anchorOf(A, p.personaId);
    const anchor = anchorId ? tr.get(anchorId) ?? null : null;
    const w = A.bots[p.personaId]?.w ?? 0;
    const lastPost = Number(corpus.db.get(`SELECT max(ts) AS t FROM messages WHERE author_id IN (${[...world.userIds].map(() => '?').join(',')}) AND ts < ?`,
      ...world.userIds, now)?.t ?? NaN);
    const cond = w >= ADDRESSED_W ? 'addressed' : Number.isFinite(lastPost) && now - lastPost <= ENGAGED_MS ? 'engaged' : 'cold';
    const channel = { id: kase.channelId, name: ch?.name ?? null, isThread: ch?.isThread ?? false };
    const mode = resolveMode(channel.name, p.personaId, { modes: global.modes, personas: [world.cfg] }, [], { now, channelId: kase.channelId });

    // plan (Director.planFor), sampled; --oracle-plan: the real reply's length bucket and parts
    const rng = makeRng(env.seed);
    const lateMs = late && anchor ? Math.max(0, now - anchor.ts) : undefined;
    let plan = samplePlan(runtime.stats, {
      ctxType, scene, twin: 'AWAY', mode, scales: world.cfg.scales,
      anchorLabel: anchor ? people.authorLabel(anchor.author, p.personaId) : undefined, whoIsTwin: false,
      firstName: people.displayName(p.personId), modeCtx: { personaId: p.personaId, twin: 'AWAY', ctxType, scene },
      ...(lateMs !== undefined ? { lateMs, durationText: frDuration(lateMs) } : {}),
    }, rng.fork('plan', kase.caseId));
    plan = { ...plan, twin: 'AWAY' };
    if (env.oraclePlan) {
      // the real reply's length, parts and form (an emote alone, a GIF, text), and since G7 its laugh and emoji
      const words = kase.realReply.reduce((s, l) => s + countWords(l), 0);
      const form = formOfLines(kase.realReply);
      const style = replyStyleOf(kase.realReply);
      plan = {
        ...plan, bucket: bucketOf(words), parts: /** @type {1|2|3|4} */ (Math.min(4, Math.max(1, kase.realReply.length))), gifOk: form === 'gif',
        ...('emoteOnly' in plan ? { emoteOnly: form === 'emote' } : {}),
        ...(style ? { laugh: style.laugh, ...('emoji' in plan ? { emoji: style.emoji } : {}) } : {}),
      };
    }

    /** @type {Claim} */
    const claim = {
      id: `e${hash32(kase.caseId).toString(36)}`, personaId: p.personaId, channelId: kase.channelId, kind: late ? 'late' : 'reply',
      anchorId, createdSeq: tr.version, composeSeq: tr.version, createdAt: now, cond, L: Math.max(0, now - last.ts), sendAt: now,
      genStartAt: now, plan, state: 'composing', regen: 0, forceReply: false, reason: null, parts: [], sentIds: [],
      traceId: `eval-${kase.caseId}`,
    };
    const r = await compose(claim, {
      persona: runtime, llm: env.llm, people, config: global, transcript: tr,
      channel: { id: kase.channelId, name: channel.name, kind: channelKindOf(channel, env.kinds) },
      rng: rng.fork('compose', claim.id, 0), rootRng: rng, maxPersonaCalls: 2, clock: { now: () => now }, mode,
      modeCtx: { channelId: kase.channelId, now, twin: 'AWAY', kind: claim.kind, cond }, memory: null, twinState: 'AWAY',
      twin: { lastPostTs: null }, reactClass: scene.reactClass, guildEmojis: env.guildEmojis, ownOutputs: [...ownOutputs],
      ...(ownReplyParts ? { ownReplyParts: [...ownReplyParts] } : {}),
      // G7 repair 1: the laugh / emoji draws are balanced over the earlier replies as live — not under --oracle-plan
      // (the real reply's forms are the plan)
      formBalance: !env.oraclePlan,
      seed: hash32(`${env.seed}|${kase.caseId}`) % 2_147_483_647, excludeConvIds: [kase.convId], log,
    });
    /** @type {Triple['generated']} */
    let generated;
    if (r.kind === 'speak') {
      const lines = r.parts.map((x) => replyLine(x.text, people)).filter(Boolean);
      generated = lines.length ? { kind: 'speak', lines } : { kind: 'silence', reason: 'vide-apres-normalisation' };
    } else if (r.kind === 'react') {
      generated = { kind: 'react', emoji: r.emoji };
    } else {
      generated = { kind: 'silence', reason: r.reason };
    }
    const m = r.meta;
    // G7 repair 1: the laugh / emoji the pipeline enforced, after the composer's balance (the planner's own draws in
    // `drawn` when the balance changed one)
    const forms = m.forms ?? null;
    const changed = forms?.balanced ?? [];
    return {
      ...base,
      anchorId,
      cond,
      generated,
      plan: {
        // G8 B: the parts the composer asked for (after the multi-message balance), as the laugh / emoji enforced; G8
        // repair 2: the bucket after the length balance
        ctxType: plan.ctxType, bucket: forms?.bucket ?? plan.bucket, parts: forms?.parts ?? plan.parts, laugh: forms?.laugh ?? plan.laugh, gifOk: plan.gifOk, noCommit: plan.noCommit,
        // the A11.1 draw (REPORT2 §4e): null when the persona has no index (no measured rate, no draw); G11: after the
        // composer's emote-alone balance and the A11.1 cap (the planner's own in `drawn`)
        emoteOnly: typeof forms?.emoteOnly === 'boolean' ? forms.emoteOnly : /** @type {{ emoteOnly?: boolean }} */ (plan).emoteOnly ?? null,
        // G7: the emoji draw (null without a measured rate)
        emoji: forms ? forms.emoji : plan.emoji ?? null,
        ...(changed.length ? { drawn: { laugh: plan.laugh, emoji: plan.emoji ?? null, emoteOnly: /** @type {{ emoteOnly?: boolean }} */ (plan).emoteOnly ?? null, parts: plan.parts, bucket: plan.bucket } } : {}),
        oracle: env.oraclePlan,
      },
      scores: {
        candidateScore: r.kind === 'speak' ? round(r.candidateScore) : null, regenerated: m.regenerated,
        // G8 B: the session casing's history (counts)
        ...(m.casing ? { casing: m.casing } : {}),
        // G7 review: the formula ids the composer's "évite : …" hint named, per call (data ids; eval/formulas.js)
        hinted: m.hinted ?? null,
        // G7: `tic` = the formula id a tic-quota reject was over (data id, no text; eval/formulas.js counts them)
        // G8 repair 2: `fallback` — the first answer judged again by the last call's rules (composer.js firstAgain)
        ...(m.fallbackFirst ? { fallbackFirst: true } : {}),
        // G9: the composer's last resort (the person's short reply; a reaction for an addressed claim), the motifs the hint
        // named (a count), the plan's question draw
        ...(m.fallbackShort ? { fallbackShort: true } : {}),
        // G12 review: that short reply came from the last resort's second draw (persona knob widerShortForms)
        ...(m.fallbackWider ? { fallbackWider: true } : {}),
        ...(m.fallbackReaction ? { fallbackReaction: true } : {}),
        // G10: a noCommit claim's last resort (an answer with its opener / formula over quota cut)
        ...(m.fallbackCut ? { fallbackCut: true } : {}),
        ...(m.motifHint ? { motifHint: m.motifHint } : {}),
        // G9 repair 1: the over-used first words the hint named (a count)
        ...(m.openerHint ? { openerHint: m.openerHint } : {}),
        ...(m.forms && typeof m.forms.question === 'boolean' ? { question: m.forms.question } : {}),
        post: m.post.map((pm) => ({ winner: pm.winner, blocked: pm.blocked, ...(pm.fallback ? { fallback: true } : {}), ...(pm.shortFallback ? { shortFallback: true } : {}), ...(pm.forcedCut ? { forcedCut: true } : {}), candidates: pm.candidates.map((c) => ({
          kind: c.kind, reject: c.reject, S: round(c.S),
          ...(c.flags?.some((f) => f.startsWith('tic:')) ? { tic: c.flags.find((f) => f.startsWith('tic:'))?.slice(4) } : {}),
          // G8: the echo share and the G8 cuts (flags: ids and names, no text)
          ...(typeof c.echo === 'number' ? { echo: round(c.echo, 4) } : {}),
          ...(c.flags?.some((f) => G8_FLAG.test(f)) ? { cuts: c.flags.filter((f) => G8_FLAG.test(f)) } : {}),
        })) })),
        // shotIds (unit ids, anchors included): the judge's references must not show them (A11.6, eval/judge.js)
        prompt: m.prompt ? { tokens: m.prompt.tokens, shots: m.prompt.shotIds.length, shotIds: [...m.prompt.shotIds], dropped: m.prompt.dropped } : null,
        params: m.params,
      },
      cost: { usd: round(m.usd, 6) ?? 0, calls: m.calls, model: m.model, fallback: m.fallback, cacheHit: m.cacheHit, ms: Date.now() - t0 },
    };
  } catch (e) {
    log.warn('cas en échec', { case: kase.caseId, error: e instanceof Error ? e.name : 'erreur' });
    return { ...base, generated: { kind: 'error', reason: e instanceof Error ? e.name : 'erreur' } };
  }
}

/**
 * @typedef {object} RunSession  one generate() call that composed cases
 * @property {string|null} at
 * @property {string} llm  live | cache | stub
 * @property {number|null} composed
 * @property {number|null} requests
 * @property {number|null} usd
 * @property {number|null} cacheHits
 * @property {number|null} durationMs
 */

/**
 * The sessions of an existing run.json (one built before sessions were recorded counts as one session).
 * @param {any} prev
 * @returns {RunSession[]}
 */
function runSessions(prev) {
  if (!prev) return [];
  if (Array.isArray(prev.sessions)) return [...prev.sessions];
  return [{
    at: prev.createdAt ?? null, llm: String(prev.llm ?? '?'), composed: prev.counts?.cases ?? null, requests: prev.cost?.requestsThisRun ?? null,
    usd: prev.cost?.usdThisRun ?? null, cacheHits: prev.cost?.cacheHitsThisRun ?? null, durationMs: prev.durationMs ?? null,
  }];
}

/**
 * Cases of a run: per persona (in order), the first `perPersona` cases of the split (step 12 orders them so that any
 * prefix is a stratified sample).
 * @param {string} dataDir @param {readonly string[]} personaIds @param {'test'|'dev'} split @param {number|null} perPersona
 * @returns {EvalCase[]}
 */
function loadCases(dataDir, personaIds, split, perPersona) {
  /** @type {EvalCase[]} */
  const out = [];
  for (const p of personaIds) {
    const all = /** @type {EvalCase[]} */ (readJsonl(casesFile(dataDir, p))).filter((c) => c.split === split);
    out.push(...(perPersona === null ? all : all.slice(0, perPersona)));
  }
  return out;
}

/**
 * Runs the generation; returns the run folder and its run.json.
 * @param {GenerateArgs} a
 * @param {{ out?: (line: string) => void, env?: NodeJS.ProcessEnv, stub?: Parameters<typeof createStubProvider>[0] }} [o]
 */
async function generate(a, o = {}) {
  const out = o.out ?? (() => {});
  const dataDir = a.data;
  const runData = loadRunData(dataDir);
  const personas = selectPersonas(runData.peopleFile, a.personas);
  const overrides = [...(a.set ?? [])];
  // G10: the overlay (eval/overlay.js), checked before anything is written; its personaScales go into the run's config
  const overlay = a.overlay ? readOverlay(a.overlay) : null;
  const runConfig = evalConfig(a.config, dataDir, overrides);
  const global = overlayGlobal(runConfig, overlay);
  // G11 review (FIX11B): a run config whose length knobs are not the live config's is told (the overlay applies after it)
  // and recorded in run.json — a v1 run made with the default config is not « the current data » for those personas
  const drift = lengthShiftDrift(runConfig, dataDir, personas.map((p) => p.personaId));
  if (drift.length) {
    out(`ATTENTION : lengthShift de la config du run différent de data/config.json pour ${drift.map((d) => `${d.personaId} (run ${d.run}, live ${d.live})`).join(', ')} — pour mesurer l'état live, passez une --config qui porte les personaScales de data/config.json${overlay ? ' (l\'overlay s\'applique ensuite)' : ''}`);
  }
  // G12: the same for the multi-message knob (multiFromReplies)
  const multiDrift = multiKnobDrift(runConfig, dataDir, personas.map((p) => p.personaId));
  if (multiDrift.length) {
    out(`ATTENTION : multiFromReplies de la config du run différent de data/config.json pour ${multiDrift.map((d) => `${d.personaId} (run ${d.run}, live ${d.live})`).join(', ')} — pour mesurer l'état live, passez une --config qui porte les personaScales de data/config.json${overlay ? ' (l\'overlay s\'applique ensuite)' : ''}`);
  }
  // G12 review: the same for the last resort's knob (widerShortForms)
  const widerDrift = multiKnobDrift(runConfig, dataDir, personas.map((p) => p.personaId), 'widerShortForms');
  if (widerDrift.length) {
    out(`ATTENTION : widerShortForms de la config du run différent de data/config.json pour ${widerDrift.map((d) => `${d.personaId} (run ${d.run}, live ${d.live})`).join(', ')} — pour mesurer l'état live, passez une --config qui porte les personaScales de data/config.json${overlay ? ' (l\'overlay s\'applique ensuite)' : ''}`);
  }
  const log = createLogger({ level: a.logLevel, sink: (line) => process.stderr.write(`${line}\n`) });
  const dir = runDirOf(dataDir, /** @type {string} */ (a.name));
  fs.mkdirSync(dir, { recursive: true });
  const triplesFile = path.join(dir, 'triples.jsonl');
  const partial = path.join(dir, 'triples.partial.jsonl');
  const paramsFile = path.join(dir, 'params.json');
  const runFile = path.join(dir, 'run.json');
  const params = {
    split: a.split, seed: a.seed, oraclePlan: a.oraclePlan, config: a.config, overrides,
    ...(overlay ? { overlay: { dir: overlay.dir, hash: overlay.hash } } : {}),
  };
  if (a.fresh) for (const f of [triplesFile, partial, paramsFile, runFile, path.join(dir, 'overlay')]) fs.rmSync(f, { force: true, recursive: true });
  const prevRun = readJsonIfExists(runFile);
  const startedAt = new Date().toISOString();
  const before = readJsonIfExists(paramsFile);
  if (before && JSON.stringify(before) !== JSON.stringify(params)) {
    throw new Error(`${path.basename(dir)} : run fait avec d'autres paramètres (${JSON.stringify(before)}) : --fresh ou un autre --name`);
  }
  writeJsonFile(paramsFile, params);

  const cases = loadCases(dataDir, personas.map((p) => p.personaId), a.split, a.perPersona);
  if (!cases.length) throw new Error(`aucun cas ${a.split} : lancez l'étape 12 du pipeline (npm run pipeline -- --only 12)`);
  /** @type {Map<string, Triple>} */
  const done = new Map();
  for (const f of [triplesFile, partial]) {
    for (const t of /** @type {Triple[]} */ (readJsonl(f))) if (t.generated?.kind !== 'error') done.set(t.caseId, t);
  }
  const todo = cases.filter((c) => !done.has(c.caseId));
  out(`génération : ${cases.length} cas (${personas.length} personas, split ${a.split}), ${cases.length - todo.length} déjà faits, LLM ${a.llm}`);

  const { llm, usage } = makeLlm(global, { llm: a.llm, dataDir, seed: a.seed, log, env: o.env, stub: o.stub });
  /** @type {SimCorpus} */
  let corpus;
  try {
    corpus = openSimCorpus(dataDir);
  } catch (e) {
    llm.close();
    throw e;
  }
  /** @type {Map<string, Awaited<ReturnType<typeof personaWorld>>>} */
  const worlds = new Map();
  const t0 = Date.now();
  try {
    const base = createDataLoader(dataDir);
    // G10: the overlay's files first (eval/overlay.js), a formulas.json overlay measured on the corpus's TRAIN messages
    const loader = overlay
      ? overlayLoader(base, overlay, { names: namesSource(runData.peopleFile), trainOf: trainOfCorpus(corpus.db) })
      : base;
    const env = {
      corpus, global, llm, seed: a.seed, oraclePlan: a.oraclePlan, guildEmojis: corpusEmojis(corpus),
      kinds: compileChannelKinds(channelKindSource(dataDir).rules), log,
    };
    /** @param {string} personaId */
    const worldOf = async (personaId) => {
      let w = worlds.get(personaId);
      if (!w) {
        const p = /** @type {{ personaId: string, personId: string, userIds: string[] }} */ (personas.find((x) => x.personaId === personaId));
        w = await personaWorld(p, personas, runData.peopleFile, corpus, global, loader, log);
        worlds.set(personaId, w);
      }
      return w;
    };
    // personas load one by one (shared files are read once per loader); then `concurrency` personas at a time, each
    // composing its cases one after the other in case order, so that a case sees the persona's earlier outputs (A11.1)
    for (const id of new Set(todo.map((c) => c.personaId))) await worldOf(id);
    // G10: the lexicons the overlay changed, for the run's formula gate and style measures (eval/formulas.js, eval/style.js)
    for (const [personId, lex] of /** @type {{ changedLexicons?: Map<string, any> }} */ (loader).changedLexicons ?? []) {
      fs.mkdirSync(path.dirname(runLexiconFile(dir, personId)), { recursive: true });
      writeJsonFile(runLexiconFile(dir, personId), lex);
    }
    const queues = [...new Set(todo.map((c) => c.personaId))].map((id) => todo.filter((c) => c.personaId === id));
    let next = 0;
    let finished = 0;
    const worker = async () => {
      while (next < queues.length) {
        for (const kase of queues[next++]) {
          const t = await composeCase(kase, await worldOf(kase.personaId), env, ownOutputsBefore(cases, done, kase), ownReplyPartsBefore(cases, done, kase));
          done.set(kase.caseId, t);
          appendJsonl(partial, t);
          finished++;
          if (finished % 25 === 0 || finished === todo.length) {
            out(`génération : ${finished}/${todo.length} (${round(usage.usd, 4)} $, ${Math.round((Date.now() - t0) / 1000)} s)`);
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(a.concurrency, Math.max(1, queues.length)) }, worker));
  } finally {
    for (const w of worlds.values()) w.runtime.close();
    llm.close();
    corpus.close();
  }

  const triples = cases.map((c) => done.get(c.caseId)).filter((t) => t !== undefined);
  writeJsonl(triplesFile, triples);
  fs.rmSync(partial, { force: true });
  /** @type {Record<string, number>} */
  const kinds = {};
  for (const t of triples) kinds[t.generated.kind] = (kinds[t.generated.kind] ?? 0) + 1;
  /** @type {Record<string, number>} */
  const models = {};
  for (const t of triples) if (t.cost?.model) models[t.cost.model] = (models[t.cost.model] ?? 0) + 1;
  // every call that composed cases is a session: a resumed or replayed run keeps the live session's provenance and cost
  const sessions = runSessions(prevRun);
  if (todo.length) {
    sessions.push({
      at: startedAt, llm: a.llm, composed: todo.length, requests: usage.calls, usd: round(usage.usd, 6), cacheHits: usage.cacheHits,
      durationMs: Date.now() - t0,
    });
  }
  const modes = [...new Set(sessions.map((s) => s.llm))];
  const run = {
    version: 1,
    kind: 'teacher-forced',
    name: path.basename(dir),
    createdAt: prevRun?.createdAt ?? startedAt,
    updatedAt: new Date().toISOString(),
    split: a.split,
    perPersona: a.perPersona,
    personas: personas.map((p) => ({ id: p.personaId, personId: p.personId, cases: triples.filter((t) => t.personaId === p.personaId).length })),
    llm: modes.length ? modes.join('+') : a.llm,
    seed: a.seed,
    oraclePlan: a.oraclePlan,
    overrides,
    // G10: the overlay's paths and hash (never its content)
    overlay: overlay ? { dir: overlay.dir, hash: overlay.hash, files: overlay.files } : null,
    // G11 review: each persona's length knob as the run used it (overlay included), and where the run config's differed
    // from the live config's (lengthShiftDrift)
    lengthShift: Object.fromEntries(personas.map((p) => [p.personaId, Number(global.personaScales?.[p.personaId]?.lengthShift ?? 0)])),
    lengthShiftDrift: drift,
    // G12: the personas whose multi-message knob was on in the run (overlay included), and the drift from the live config
    multiFromReplies: personas.map((p) => p.personaId).filter((id) => global.personaScales?.[id]?.multiFromReplies === true),
    multiFromRepliesDrift: multiDrift,
    // G12 review: the personas whose last-resort knob was on in the run (overlay included), and the drift
    widerShortForms: personas.map((p) => p.personaId).filter((id) => global.personaScales?.[id]?.widerShortForms === true),
    widerShortFormsDrift: widerDrift,
    index: 'eval',
    routes: { reply: global.llm.routes.reply, replyAddressed: global.llm.routes.replyAddressed },
    models,
    counts: { cases: triples.length, ...kinds },
    cost: {
      usdChat: round(triples.reduce((s, t) => s + (t.cost?.usd ?? 0), 0), 6),
      usdAllSessions: round(sessions.reduce((s, x) => s + (Number(x.usd) || 0), 0), 6),
      requestsAllSessions: sessions.reduce((s, x) => s + (Number(x.requests) || 0), 0),
      usdThisRun: round(usage.usd, 6),
      requestsThisRun: usage.calls,
      cacheHitsThisRun: usage.cacheHits,
      byPurpose: Object.fromEntries(Object.entries(usage.byPurpose).map(([k, v]) => [k, { calls: v.calls, usd: round(v.usd, 6) }])),
    },
    sessions,
    durationMs: Date.now() - t0,
  };
  writeJsonFile(runFile, run);
  out(`génération terminée : ${dir} — ${JSON.stringify(run.counts)}, ${run.cost.usdThisRun} $`);
  return { dir, run };
}

/** @param {readonly string[]} argv */
async function main(argv) {
  const a = parseArgs(argv);
  await generate(a, { out: (l) => process.stdout.write(`${l}\n`) });
  return 0;
}

module.exports = {
  parseArgs, generate, composeCase, ownOutputsBefore, ownReplyPartsBefore, loadCases, makeLlm, evalConfig, applyOverrides, personaWorld, corpusEmojis,
  turnsById, main, lengthShiftDrift, multiKnobDrift,
};

runCli(module, main);

#!/usr/bin/env node
'use strict';
/**
 * threshold_P of the composer (SPEC §14 "Selection", AMENDMENTS A8.5): the 10th percentile of the candidate score S
 * on REAL dev-split replies, per persona, stored in data/stats/<personId>.json as `scoreThreshold`.
 *
 *   node eval/threshold.js [--data <dir>] [--personas all|a,b] [--quantile 0.1] [--min-n 50] [--seed 42]
 *        [--run <name>] [--write-stats]
 *       → data/eval/score-thresholds.json (numbers only); `--write-stats` also sets (or, below --min-n, removes)
 *         `scoreThreshold` in each persona's stats file; `--run`: how many of that run's sent replies score below.
 *
 * S is the composer's own score (post/score.js scoreBreakdown, with the persona's runtime: stats, char LMs,
 * assistantese lexicon), computed on each real reply in the composer's candidate form:
 * - the replies: the persona's PRODUCTION index units of the DEV split (kind reply, target lines ≤ 4 parts: the step-07
 *   form); the eval index holds train units only, and nothing here reads the test split;
 * - plan: sampled by the planner for the unit's ctxType, seeded per unit (planFit as a candidate meets it; an oracle
 *   plan would give every real reply planFit = 1);
 * - rep and ticOver: 0 (a real reply has no bot history to repeat), assistantese counted.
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
 * @returns {{ id: number, ctxType: CtxType, lines: string[] }[]}
 */
function devReplies(dataDir, personaId) {
  const file = indexFile(dataDir, personaId, 'prod');
  if (!fs.existsSync(file)) return [];
  const db = openDatabase(file, { readOnly: true, selfTest: false });
  try {
    return db.all("SELECT id, ctx_type, target_json FROM units WHERE kind = 'reply' AND split = 'dev' ORDER BY id")
      .map((r) => ({
        id: Number(r.id),
        ctxType: /** @type {CtxType} */ (CTX_TYPES.has(String(r.ctx_type)) && r.ctx_type !== 'opener' ? String(r.ctx_type) : 'statement'),
        lines: /** @type {string[]} */ (JSON.parse(String(r.target_json))),
      }))
      .filter((u) => Array.isArray(u.lines) && u.lines.length > 0);
  } finally {
    db.close();
  }
}

/**
 * S of each real reply, as the composer scores a candidate.
 * @param {PersonaRuntime} runtime
 * @param {readonly { id: number, ctxType: CtxType, lines: string[] }[]} replies
 * @param {string} seed
 * @returns {number[]}
 */
function realScores(runtime, replies, seed) {
  return replies.map((u) => {
    const plan = samplePlan(runtime.stats, { ctxType: u.ctxType, scales: runtime.cfg.scales }, makeRng(`${seed}|seuil|${runtime.id}|${u.id}`));
    return scoreBreakdown({ lines: [...u.lines], ticOver: 0, rep: 0 }, {
      stats: runtime.stats, plan, charLm: runtime.charLm, serverLm: runtime.serverLm, assistantese: LEXICONS.assistantese.terms,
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
 *   out?: (l: string) => void }} o
 */
async function computeThresholds(o) {
  const out = o.out ?? (() => {});
  if (!(o.quantile > 0 && o.quantile < 1)) throw new Error(`--quantile : entre 0 et 1 (${o.quantile})`);
  const runData = loadRunData(o.data);
  const all = selectPersonas(runData.peopleFile, 'all');
  const personas = selectPersonas(runData.peopleFile, o.personas);
  const global = evalConfig(null, o.data);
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
      const S = realScores(runtime, replies, o.seed).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
      const threshold = S.length >= o.minN ? round(quantile(S, o.quantile)) : null;
      /** @type {Record<string, unknown>} */
      const r = {
        personId: p.personId, n: S.length, threshold, p50: round(quantile(S, 0.5)), mean: round(mean(S)),
        min: round(S[0] ?? null), max: round(S.at(-1) ?? null), charLm: runtime.charLm !== null, written: false,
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
    '--seed': ['seed', 'string'], '--run': ['run', 'string'], '--write-stats': ['writeStats', 'flag'],
  }, { data: DEFAULT_DATA_DIR, personas: 'all', quantile: 0.1, minN: 50, seed: '42', run: '', writeStats: false });
  await computeThresholds({ ...a, run: a.run || null, out: (l) => process.stdout.write(`${l}\n`) });
  return 0;
}

module.exports = { computeThresholds, devReplies, realScores, patchStats, quantile, thresholdsFile, main };

runCli(module, main);

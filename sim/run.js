#!/usr/bin/env node
'use strict';
/**
 * Simulator (SPEC §22.1): the same Director on a VirtualClock, a seeded Rng, the sim transport, an in-memory store and
 * the LLM in stub, cache or live mode.
 *
 *   node sim/run.js --mode shadow --from 2026-07-01 --to 2026-10-09 --channels "general|jeux" --personas all \
 *                   --llm stub|cache|live --index eval --compose none|teacher --seed 42 --out data/sim/runs/<ts>
 *   node sim/run.js --mode closed --seed-from <convId>|random --hours 3 --humans nonpersona|none --personas all \
 *                   --llm stub|cache|live --compose real|placeholder --runs N [--initiative] [--swap] --out data/sim/runs/<ts>
 *   (--config <file>|-: the global config the run starts from; default <data>/config.json when present, so the live
 *   caps and personaScales apply; "-" = the schema defaults)
 *   node sim/run.js --mode scenario --scenarios "sim/scenarios/*.json" --llm stub        # CI, no key
 *
 * Shadow and closed runs read data/ (corpus, people, stats, models) and write their records under --out (default
 * data/sim/runs/<mode>-<timestamp>, gitignored): run.json, turns.jsonl, ticks.jsonl, claims.jsonl (ids, numbers and
 * reasons only, no message text), plus triples.jsonl with --compose teacher (texts, for eval/style.js). Then
 * `node eval/turns.js --run <dir>` computes the turn-taking metrics. Console output: counts only.
 */
const path = require('node:path');
const { runScenarioFile, scenarioFiles, formatResult } = require('./scenario');

const REPO_ROOT = path.resolve(__dirname, '..');

/**
 * @typedef {object} SimArgs
 * @property {'shadow'|'closed'|'scenario'} mode
 * @property {string} data  data dir
 * @property {string|null} from  YYYY-MM-DD (Paris), inclusive
 * @property {string|null} to  YYYY-MM-DD (Paris), inclusive
 * @property {string|null} channels  regex over channel names (overrides ignoreChannels)
 * @property {string} personas  "all" or a comma list of persona ids
 * @property {'stub'|'cache'|'live'} llm
 * @property {'prod'|'eval'} index
 * @property {'none'|'teacher'|'real'|'placeholder'} compose
 * @property {string} seed
 * @property {string|null} out
 * @property {string|null} seedFrom  closed: a conversation id, or "random"
 * @property {string} split  closed: split of the random conversations
 * @property {number} hours
 * @property {'nonpersona'|'none'} humans
 * @property {number} runs
 * @property {number} prefix  closed: turns of the real prefix
 * @property {string} scenarios
 * @property {string|null} config  the global config file the run starts from (v2, or the live v1 file with its v2
 *   sections); null: `<data>/config.json` when it exists, else the defaults; "-": the defaults
 * @property {'error'|'warn'|'info'|'debug'} logLevel
 * @property {boolean} features  shadow: keep the 18 features of every candidate in ticks.jsonl
 * @property {number} composeLimit  shadow --compose teacher without eval cases: at most this many compositions
 * @property {number} warmupH  shadow: hours of history loaded before --from (presence, transcript)
 * @property {boolean} oraclePlan  shadow --compose teacher: the plan's length bucket and parts come from the real reply
 * @property {boolean} initiative  closed: §16 on (WP17), the other channels' humans replayed as presence
 * @property {boolean} swap  closed: "no twin present" runs (A11.7): each conversation once per persona, only that
 *   persona's human replaced by its bot, every other human (other personas' humans included) replayed verbatim
 */

/**
 * @param {readonly string[]} argv
 * @returns {SimArgs}
 */
function parseArgs(argv) {
  /** @type {SimArgs} */
  const a = {
    mode: 'scenario', data: path.join(REPO_ROOT, 'data'), from: null, to: null, channels: null, personas: 'all', llm: 'stub',
    index: 'eval', compose: 'none', seed: '42', out: null, seedFrom: null, split: 'dev', hours: 3, humans: 'nonpersona', runs: 1,
    prefix: 20, scenarios: path.join(REPO_ROOT, 'sim', 'scenarios', '*.json'), config: null, logLevel: 'warn', features: false,
    composeLimit: 50, warmupH: 24, oraclePlan: false, initiative: false, swap: false,
  };
  let composeSet = false;
  /** @param {number} i @param {string} name */
  const value = (i, name) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`argument manquant après ${name}`);
    return v;
  };
  /** A number, never NaN ("--runs abc" must not silently run nothing). @param {number} i @param {string} name */
  const num = (i, name) => {
    const v = value(i, name);
    const n = Number(v);
    if (v.trim() === '' || !Number.isFinite(n)) throw new Error(`${name} : nombre attendu (${v})`);
    return n;
  };
  /** @template {string} T @param {string} v @param {readonly T[]} allowed @param {string} name @returns {T} */
  const oneOf = (v, allowed, name) => {
    if (!allowed.includes(/** @type {T} */ (v))) throw new Error(`${name} : ${v} (attendu : ${allowed.join(', ')})`);
    return /** @type {T} */ (v);
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--mode': a.mode = oneOf(value(i++, arg), /** @type {const} */ (['shadow', 'closed', 'scenario']), arg); break;
      case '--data': a.data = path.resolve(value(i++, arg)); break;
      case '--from': a.from = value(i++, arg); break;
      case '--to': a.to = value(i++, arg); break;
      case '--channels': a.channels = value(i++, arg); break;
      case '--personas': a.personas = value(i++, arg); break;
      case '--llm': a.llm = oneOf(value(i++, arg), /** @type {const} */ (['stub', 'cache', 'live']), arg); break;
      case '--index': a.index = oneOf(value(i++, arg), /** @type {const} */ (['prod', 'eval']), arg); break;
      case '--compose': a.compose = oneOf(value(i++, arg), /** @type {const} */ (['none', 'teacher', 'real', 'placeholder']), arg); composeSet = true; break;
      case '--seed': a.seed = value(i++, arg); break;
      case '--out': a.out = path.resolve(value(i++, arg)); break;
      case '--seed-from': a.seedFrom = value(i++, arg); break;
      case '--split': a.split = value(i++, arg); break;
      case '--hours': a.hours = num(i++, arg); break;
      case '--humans': a.humans = oneOf(value(i++, arg), /** @type {const} */ (['nonpersona', 'none']), arg); break;
      case '--runs': a.runs = Math.max(1, Math.floor(num(i++, arg))); break;
      case '--prefix': a.prefix = Math.max(1, Math.floor(num(i++, arg))); break;
      case '--scenarios': a.scenarios = value(i++, arg); break;
      case '--config': {
        const v = value(i++, arg);
        a.config = v === '-' ? '-' : path.resolve(v);
        break;
      }
      case '--log-level': a.logLevel = oneOf(value(i++, arg), /** @type {const} */ (['error', 'warn', 'info', 'debug']), arg); break;
      case '--features': a.features = true; break;
      case '--compose-limit': a.composeLimit = Math.max(0, Math.floor(num(i++, arg))); break;
      case '--warmup-h': a.warmupH = Math.max(0, num(i++, arg)); break;
      case '--oracle-plan': a.oraclePlan = true; break;
      case '--initiative': a.initiative = true; break;
      case '--swap': a.swap = true; break;
      default: throw new Error(`option inconnue : ${arg}`);
    }
  }
  if (a.mode === 'closed' && !composeSet) a.compose = 'real';
  if (a.mode === 'shadow' && !['none', 'teacher'].includes(a.compose)) throw new Error('--mode shadow : --compose none|teacher');
  if (a.mode === 'closed' && !['real', 'placeholder'].includes(a.compose)) throw new Error('--mode closed : --compose real|placeholder');
  if (a.mode === 'scenario' && a.llm !== 'stub') throw new Error('--mode scenario : --llm stub uniquement (CI, sans clé)');
  if ((a.initiative || a.swap) && a.mode !== 'closed') throw new Error('--initiative et --swap : --mode closed uniquement');
  if (!Number.isFinite(a.hours) || a.hours <= 0) throw new Error('--hours : nombre d’heures positif attendu');
  return a;
}

/**
 * Runs the CI scenarios; returns the number of failures.
 * @param {SimArgs} a
 * @param {(line: string) => void} out
 */
async function runScenarios(a, out) {
  const files = scenarioFiles(a.scenarios);
  if (!files.length) throw new Error(`aucun scénario : ${a.scenarios}`);
  let failed = 0;
  let known = 0;
  for (const f of files) {
    const r = await runScenarioFile(f);
    if (!r.ok && r.knownIssue) known++;
    else if (!r.ok) failed++;
    out(formatResult(r));
  }
  out(`${files.length - failed - known}/${files.length} scénarios réussis${known ? `, ${known} problème(s) connu(s) en attente de correctif` : ''}`);
  return failed;
}

/**
 * @param {readonly string[]} argv
 * @param {{ out?: (line: string) => void }} [o]
 * @returns {Promise<number>} exit code
 */
async function main(argv, { out = (l) => process.stdout.write(`${l}\n`) } = {}) {
  const a = parseArgs(argv);
  if (a.mode === 'scenario') return (await runScenarios(a, out)) ? 1 : 0;
  if (a.mode === 'shadow') {
    const { runShadow } = require('./shadow');
    const r = await runShadow(a, { out });
    out(`shadow terminé : ${r.dir}`);
    return 0;
  }
  const { runClosed } = require('./closed');
  const r = await runClosed(a, { out });
  out(`closed terminé : ${r.dir}`);
  return 0;
}

module.exports = { parseArgs, main, runScenarios };

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, (e) => {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  });
}

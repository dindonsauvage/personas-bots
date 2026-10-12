'use strict';
/**
 * Shared helpers of the content evaluation (SPEC §22.2, AMENDMENTS A5/A9.7): run folders, JSONL files, a small CLI
 * parser, the reply-line form both sides are compared in, and the statistics (Jensen–Shannon divergence, seeded
 * bootstrap). Logs and summaries carry ids and numbers only: message text lives in the run's triples.jsonl (data/,
 * gitignored) and in the judge export.
 *
 * Run folder: data/eval/runs/<name>/
 *   run.json        parameters, counts, cost (eval/generate.js)
 *   triples.jsonl   one teacher-forced case per line: context ids, real reply, generated reply, plan, scores, cost
 *   style.json      eval/style.js          attribution.json  eval/attribution.js
 *   judge/          eval/judge.js (pairs/ for the judges, key.jsonl kept apart, verdicts.jsonl, judge.json)
 *   report.json, report.html   eval/report.js
 */
const fs = require('node:fs');
const path = require('node:path');
const { fromExport } = require('../src/core/normalize');
const { makeRng } = require('../src/core/rng');
const { targetLine } = require('../scripts/pipeline/persona/units');
const { readJsonl, readJsonIfExists, writeFileAtomic } = require('../scripts/pipeline/lib/common');

/** @typedef {import('../src/core/people').People} People */

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_DATA_DIR = path.join(REPO_ROOT, 'data');

// ───────────────────────────── files ─────────────────────────────

/** @param {string} dataDir */
const runsDir = (dataDir) => path.join(dataDir, 'eval', 'runs');

/**
 * A run folder: `name` is a folder name under data/eval/runs, or a path (absolute, or containing a separator).
 * @param {string} dataDir @param {string} name
 */
function runDirOf(dataDir, name) {
  if (path.isAbsolute(name) || /[\\/]/.test(name)) return path.resolve(name);
  if (!/^[\w.-]+$/.test(name)) throw new Error(`nom de run invalide : ${name}`);
  return path.join(runsDir(dataDir), name);
}

/** @param {string} file @param {readonly unknown[]} rows */
function writeJsonl(file, rows) {
  writeFileAtomic(file, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
}

/** @param {string} file @param {unknown} row */
function appendJsonl(file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
}

/** @param {string} file @param {unknown} value */
function writeJsonFile(file, value) {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * The run's records: run.json and triples.jsonl (required), the other outputs when present.
 * @param {string} dir
 */
function readRun(dir) {
  const runFile = path.join(dir, 'run.json');
  if (!fs.existsSync(runFile)) throw new Error(`${dir} : run.json absent (lancez d'abord eval/generate.js)`);
  return {
    dir,
    run: readJsonIfExists(runFile),
    /** @type {Triple[]} */
    triples: readJsonl(path.join(dir, 'triples.jsonl')),
  };
}

/**
 * @typedef {object} Triple  one teacher-forced case (eval/generate.js)
 * @property {string} caseId
 * @property {string} personaId
 * @property {string} personId
 * @property {'dev'|'test'} split
 * @property {string} channelId
 * @property {number} convId
 * @property {number} ts  the real reply's first message (UTC ms)
 * @property {string} ctxType
 * @property {boolean} wasAddressed
 * @property {string} bucket  of the real reply
 * @property {string[]} contextIds  the case's context message ids (the real prefix)
 * @property {string|null} anchorId
 * @property {string|null} cond
 * @property {string[]} real  the real reply's lines
 * @property {{ kind: 'speak'|'react'|'silence'|'error'|'skip', lines?: string[], emoji?: string, reason?: string }} generated
 * @property {Record<string, unknown>|null} plan  the sampled plan: ctxType, bucket, parts, laugh, gifOk, noCommit,
 *   emoteOnly (the A11.1 draw, null when the persona has no index), emoji (the G7 draw, null likewise), oracle;
 *   since G7 repair 1, laugh and emoji are the draws the pipeline enforced after the composer's balance, and `drawn`
 *   ({ laugh, emoji }: the planner's own) is there when the balance changed one
 * @property {Record<string, unknown>|null} scores
 * @property {{ usd: number, calls: number, model: string|null, fallback: boolean, cacheHit: boolean, ms: number }|null} cost
 */

/** @param {Triple} t */
const isSpoken = (t) => t.generated.kind === 'speak' && Array.isArray(t.generated.lines) && t.generated.lines.length > 0;

// ───────────────────────────── CLI ─────────────────────────────

/**
 * @typedef {'string'|'path'|'int'|'number'|'flag'|'flagOrPath'|'list'} OptKind
 *   flagOrPath: alone → true, followed by a value (not an option) → that path; list: repeatable, values collected
 */

/**
 * A strict option parser: `spec` maps "--name" to its kind; unknown options and missing values are errors.
 * @template {Record<string, unknown>} T
 * @param {readonly string[]} argv
 * @param {Record<string, [keyof T & string, OptKind]>} spec  "--per-persona" → ["perPersona", "int"]
 * @param {T} defaults
 * @returns {T}
 */
function parseCli(argv, spec, defaults) {
  /** @type {Record<string, unknown>} */
  const a = { ...defaults };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const s = spec[arg];
    if (!s) throw new Error(`option inconnue : ${arg}`);
    const [key, kind] = s;
    if (kind === 'flag') {
      a[key] = true;
      continue;
    }
    const v = argv[i + 1];
    if (kind === 'flagOrPath' && (v === undefined || v.startsWith('--'))) {
      a[key] = true;
      continue;
    }
    if (v === undefined || v.startsWith('--')) throw new Error(`argument manquant après ${arg}`);
    i++;
    if (kind === 'string') a[key] = v;
    else if (kind === 'list') a[key] = [...(Array.isArray(a[key]) ? /** @type {string[]} */ (a[key]) : []), v];
    else if (kind === 'path' || kind === 'flagOrPath') a[key] = path.resolve(v);
    else {
      const n = Number(v);
      if (v.trim() === '' || !Number.isFinite(n)) throw new Error(`${arg} : nombre attendu (${v})`);
      if (kind === 'int' && (!Number.isInteger(n) || n < 0)) throw new Error(`${arg} : entier ≥ 0 attendu (${v})`);
      a[key] = n;
    }
  }
  return /** @type {T} */ (a);
}

/**
 * Runs a CLI main when `mod` is the entry module, printing only the error message on failure.
 * @param {any} mod  the caller's `module` @param {(argv: string[]) => Promise<unknown>|unknown} main
 */
function runCli(mod, main) {
  if (require.main !== mod) return;
  Promise.resolve()
    .then(() => main(process.argv.slice(2)))
    .then((code) => {
      if (typeof code === 'number') process.exitCode = code;
    }, (e) => {
      process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
      process.exitCode = 1;
    });
}

// ───────────────────────────── reply lines ─────────────────────────────

/**
 * One generated part as SENT (`<@id>`, `<:name:id>`, a GIF URL…) in the form of a real reply line (steps 07/12
 * `targetLine` over a normalized Turn, §6.2): mentions → "@Prénom", custom emojis → ":name:", a GIF-only message →
 * "[gif: mots]", other links and media placeholders dropped, one line. '' when nothing is left.
 * @param {string} text
 * @param {People} people
 */
function replyLine(text, people) {
  const turn = fromExport(/** @type {any} */ ({
    id: '1', type: 'Default', timestamp: '2026-01-01T00:00:00.000+00:00', timestampEdited: null, isPinned: false,
    content: String(text ?? ''), author: { id: '0', name: 'bot', isBot: false }, attachments: [], embeds: [], stickers: [],
    reactions: [], mentions: [],
  }), { people, channel: { id: '0' }, guildId: '0' });
  return turn ? targetLine(turn) : '';
}

// ───────────────────────────── statistics ─────────────────────────────

/** @param {number|null|undefined} x @param {number} [digits] */
function round(x, digits = 4) {
  if (x === null || x === undefined || !Number.isFinite(x)) return null;
  const k = 10 ** digits;
  return Math.round(x * k) / k;
}

/** @param {readonly number[]} xs */
function mean(xs) {
  return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null;
}

/**
 * Normalized distribution over the union of keys of two count maps.
 * @param {Record<string, number>} a @param {Record<string, number>} b
 * @returns {[number[], number[], string[]]}
 */
function aligned(a, b) {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const sa = keys.reduce((s, k) => s + (a[k] ?? 0), 0);
  const sb = keys.reduce((s, k) => s + (b[k] ?? 0), 0);
  return [keys.map((k) => (sa ? (a[k] ?? 0) / sa : 0)), keys.map((k) => (sb ? (b[k] ?? 0) / sb : 0)), keys];
}

/**
 * Jensen–Shannon divergence (base 2, in [0, 1]) between two count maps; null when either side is empty.
 * @param {Record<string, number>} a @param {Record<string, number>} b
 */
function jsd(a, b) {
  const [p, q] = aligned(a, b);
  if (!p.some((x) => x > 0) || !q.some((x) => x > 0)) return null;
  let d = 0;
  for (let i = 0; i < p.length; i++) {
    const m = (p[i] + q[i]) / 2;
    if (p[i] > 0) d += 0.5 * p[i] * Math.log2(p[i] / m);
    if (q[i] > 0) d += 0.5 * q[i] * Math.log2(q[i] / m);
  }
  return Math.max(0, Math.min(1, d));
}

/**
 * Percentile bootstrap: resamples `n` items with replacement `B` times (seeded) and returns the 2.5 / 97.5 %
 * percentiles of `stat(indices)` (null results skipped). `groups` (optional): the cluster of each item — whole
 * clusters are resampled (e.g. a case's two judge verdicts).
 * @param {number} n
 * @param {(idx: number[]) => number|null} stat
 * @param {{ B?: number, seed?: string, groups?: readonly (string|number)[] }} [o]
 * @returns {[number, number]|null}
 */
function bootstrapCi(n, stat, o = {}) {
  if (n === 0) return null;
  const B = o.B ?? 1000;
  const rng = makeRng(o.seed ?? 'bootstrap');
  /** @type {number[][]} */
  let clusters;
  if (o.groups) {
    /** @type {Map<string, number[]>} */
    const m = new Map();
    o.groups.forEach((g, i) => {
      const k = String(g);
      const l = m.get(k);
      if (l) l.push(i);
      else m.set(k, [i]);
    });
    clusters = [...m.values()];
  } else {
    clusters = Array.from({ length: n }, (_, i) => [i]);
  }
  /** @type {number[]} */
  const vals = [];
  for (let b = 0; b < B; b++) {
    /** @type {number[]} */
    const idx = [];
    for (let k = 0; k < clusters.length; k++) idx.push(...clusters[Math.floor(rng.u() * clusters.length)]);
    const v = stat(idx);
    if (v !== null && Number.isFinite(v)) vals.push(v);
  }
  if (vals.length < Math.max(10, B / 10)) return null;
  vals.sort((x, y) => x - y);
  const at = (/** @type {number} */ q) => vals[Math.min(vals.length - 1, Math.max(0, Math.round(q * (vals.length - 1))))];
  return [/** @type {number} */ (round(at(0.025))), /** @type {number} */ (round(at(0.975)))];
}

/**
 * G8 B (A12.2 canary gate: "P(fool ≥ 0.20)"): the share of the case-bootstrap resamples (bootstrapCi's resampling of
 * single cases, same seed) where the statistic satisfies `pred`; null when too few resamples give a value.
 * @param {number} n
 * @param {(idx: number[]) => number|null} stat
 * @param {(v: number) => boolean} pred
 * @param {{ B?: number, seed?: string }} [o]
 * @returns {number|null}
 */
function bootstrapProb(n, stat, pred, o = {}) {
  if (n === 0) return null;
  const B = o.B ?? 1000;
  const rng = makeRng(o.seed ?? 'bootstrap');
  let ok = 0;
  let k = 0;
  for (let b = 0; b < B; b++) {
    /** @type {number[]} */
    const idx = [];
    for (let i = 0; i < n; i++) idx.push(Math.floor(rng.u() * n));
    const v = stat(idx);
    if (v === null || !Number.isFinite(v)) continue;
    k++;
    if (pred(v)) ok++;
  }
  return k < Math.max(10, B / 10) ? null : round(ok / k, 3);
}

/** Persona order of a run: as listed in run.json, else first appearance. @param {any} run @param {readonly Triple[]} triples */
function personaOrder(run, triples) {
  const listed = Array.isArray(run?.personas) ? run.personas.map((/** @type {any} */ p) => String(p.id ?? p)) : [];
  return [...new Set([...listed, ...triples.map((t) => t.personaId)])];
}

module.exports = {
  REPO_ROOT, DEFAULT_DATA_DIR, runsDir, runDirOf, writeJsonl, appendJsonl, writeJsonFile, readRun, isSpoken, parseCli, runCli,
  replyLine, round, mean, jsd, aligned, bootstrapCi, bootstrapProb, personaOrder,
};

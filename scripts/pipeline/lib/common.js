'use strict';
/**
 * Shared helpers of the offline pipeline (SPEC §21): paths, CLI arguments, hashing, manifests, JSON output,
 * Paris dates, quantiles and shrinkage. Everything derived from chat lives under the data dir (gitignored);
 * logs carry ids, counts and durations only, never message text (SPEC §1).
 *
 * Idempotence: every step recomputes all of its outputs. `data/.manifests/<step>.json` records the step's input
 * hash (upstream manifests, input files, code), its outputs and a summary; run.js skips a step whose input hash is
 * unchanged and whose outputs exist.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { stripBom } = require('../../../src/config/load');
const { createLogger } = require('../../../src/obs/log');
const { hourOfWeek } = require('../../../src/core/features');

/** @typedef {import('../../../src/types').Logger} Logger */

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const DEFAULT_DATA_DIR = path.join(REPO_ROOT, 'data');
const TZ = 'Europe/Paris';
const DAY_MS = 86_400_000;

// ───────────────────────────── CLI ─────────────────────────────

/**
 * @typedef {object} PipelineArgs
 * @property {string|null} exportDir  --export "<dir>" (the folder of DiscordChatExporter .json files)
 * @property {string} dataDir  --data <dir>, default <repo>/data
 * @property {string|null} from  --from NN
 * @property {string|null} only  --only NN
 * @property {boolean} force  --force: re-run the selected steps even when fresh
 * @property {boolean} strict  --strict: step 00 refuses an incomplete export
 * @property {boolean} quiet  --quiet: warnings only
 * @property {string|null} log  --log <file>: exporter log (default: export-json.log next to the export dir)
 * @property {string[]} excludeChannels  --exclude-channels <regex> (repeatable), added to the defaults
 */

/**
 * @param {readonly string[]} argv process.argv.slice(2)
 * @returns {PipelineArgs}
 */
function parseArgs(argv) {
  /** @type {PipelineArgs} */
  const a = {
    exportDir: null, dataDir: DEFAULT_DATA_DIR, from: null, only: null, force: false, strict: false, quiet: false,
    log: null, excludeChannels: [],
  };
  /** @param {number} i @param {string} name */
  const value = (i, name) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`argument manquant après ${name}`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--export': a.exportDir = path.resolve(value(i++, arg)); break;
      case '--data': a.dataDir = path.resolve(value(i++, arg)); break;
      case '--from': a.from = stepId(value(i++, arg)); break;
      case '--only': a.only = stepId(value(i++, arg)); break;
      case '--log': a.log = path.resolve(value(i++, arg)); break;
      case '--exclude-channels': a.excludeChannels.push(value(i++, arg)); break;
      case '--force': a.force = true; break;
      case '--strict': a.strict = true; break;
      case '--quiet': a.quiet = true; break;
      default: throw new Error(`argument inconnu : ${arg}`);
    }
  }
  return a;
}

/** "5" → "05". @param {string} s */
function stepId(s) {
  if (!/^\d{1,2}$/.test(s)) throw new Error(`numéro d'étape attendu (00…14), reçu « ${s} »`);
  return s.padStart(2, '0');
}

/**
 * @param {string} step e.g. "01"
 * @param {{ quiet?: boolean, sink?: (line: string, level: string) => void }} [o]
 * @returns {Logger}
 */
function stepLogger(step, o = {}) {
  /** @type {Parameters<typeof createLogger>[0]} */
  const opts = { level: o.quiet ? 'warn' : 'info', bindings: { scope: `pipeline:${step}` } };
  if (o.sink) opts.sink = o.sink;
  return createLogger(opts);
}

/**
 * Progress lines every `every` items (counts only).
 * @param {Logger} log
 * @param {string} what
 * @param {number} [every]
 */
function progress(log, what, every = 100_000) {
  let n = 0;
  let next = every;
  const t0 = Date.now();
  return {
    /** @param {number} [k] */
    tick(k = 1) {
      n += k;
      if (n >= next) {
        next += every;
        log.info(what, { n, s: Math.round((Date.now() - t0) / 1000) });
      }
    },
    get n() {
      return n;
    },
  };
}

// ───────────────────────────── paths ─────────────────────────────

/**
 * Every file the steps 00–05 read or write, relative to the data dir.
 * @param {string} dataDir
 */
function paths(dataDir) {
  const p = (/** @type {string[]} */ ...segs) => path.join(dataDir, ...segs);
  return {
    dataDir,
    manifests: p('.manifests'),
    corpusDir: p('corpus'),
    corpus: p('corpus', 'corpus.sqlite'),
    exportCheck: p('corpus', 'export-check.json'),
    identityDir: p('identity'),
    confirmed: p('identity', 'confirmed.json'),
    overrides: p('identity', 'message_overrides.jsonl'),
    peopleDraft: p('identity', 'people.draft.json'),
    identityReport: p('identity', 'report.md'),
    people: p('identity', 'people.json'),
    personasDir: p('personas'),
    v1Config: p('config.json'),
    pipelineConfig: p('config-pipeline.json'),
    split: p('eval', 'split.json'),
    statsDir: p('stats'),
    globalStats: p('stats', '_global.json'),
    statsReport: p('stats', '_report.md'),
  };
}

/** @typedef {ReturnType<typeof paths>} Paths */

// ───────────────────────────── hashing ─────────────────────────────

/** @param {string|Buffer} data */
function sha1(data) {
  return crypto.createHash('sha1').update(data).digest('hex');
}

/**
 * JSON with sorted keys (hash input).
 * @param {unknown} v
 * @returns {string}
 */
function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const obj = /** @type {Record<string, unknown>} */ (v);
  return `{${Object.keys(obj).filter((k) => obj[k] !== undefined).sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

/** @param {unknown} v */
function hashJson(v) {
  return sha1(stableStringify(v));
}

/** sha1 of a file's bytes, or null when it does not exist. @param {string} file */
function hashFile(file) {
  if (!fs.existsSync(file)) return null;
  return sha1(fs.readFileSync(file));
}

/**
 * Cheap fingerprint of a large file (size and modification time), like make.
 * @param {string} file
 */
function fileFingerprint(file) {
  const st = fs.statSync(file);
  return `${st.size}:${Math.round(st.mtimeMs)}`;
}

/**
 * Hash of source files (the code of a step and the shared modules it relies on).
 * @param {readonly string[]} files absolute paths
 */
function codeHash(files) {
  return hashJson(files.map((f) => [path.relative(REPO_ROOT, f).replace(/\\/g, '/'), hashFile(f)]));
}

/** All .js and .json files of a directory (not recursive), sorted. @param {string} dir */
function sourcesOf(dir) {
  return fs.readdirSync(dir).filter((f) => /\.(?:js|json)$/.test(f)).sort().map((f) => path.join(dir, f));
}

/**
 * Engine modules the pipeline runs (listed one by one: other packages keep adding files to src/core, which must not
 * re-run the pipeline).
 */
const ENGINE_SOURCES = Object.freeze([
  'core/normalize.js', 'core/people.js', 'core/scene.js', 'core/addressing.js', 'core/features.js', 'core/rng.js',
  'data/schemas.js', 'store/db.js', 'config/load.js', 'post/text.js', 'post/idiolect.js',
]);

/**
 * The source files every step depends on: the pipeline library, the engine modules it reuses and the rule lexicons.
 * @param {...string} extra more absolute paths (the step file itself)
 */
function baseSources(...extra) {
  const src = path.join(REPO_ROOT, 'src');
  return [
    ...sourcesOf(__dirname),
    ...ENGINE_SOURCES.map((f) => path.join(src, ...f.split('/'))),
    ...sourcesOf(path.join(src, 'core', 'lexicons')),
    ...extra,
  ];
}

// ───────────────────────────── files ─────────────────────────────

/**
 * Parsed JSON file, or null when it does not exist. A syntax error names the file only (no content).
 * @param {string} file
 * @returns {any}
 */
function readJsonIfExists(file) {
  if (!fs.existsSync(file)) return null;
  const raw = stripBom(fs.readFileSync(file, 'utf8'));
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${path.basename(file)} : JSON invalide`);
  }
}

/**
 * Writes atomically (temp file + rename), creating the folder.
 * @param {string} file
 * @param {string|Buffer} data
 */
function writeFileAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

/**
 * Pretty JSON (2 spaces, final newline), written atomically; returns its sha1.
 * @param {string} file
 * @param {unknown} value
 */
function writeJson(file, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  writeFileAtomic(file, text);
  return sha1(text);
}

/** Lines of a JSONL file (blank lines skipped), or [] when it does not exist. @param {string} file @returns {any[]} */
function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  let lineNo = 0;
  for (const line of stripBom(fs.readFileSync(file, 'utf8')).split(/\r?\n/)) {
    lineNo++;
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      throw new Error(`${path.basename(file)}:${lineNo} : JSON invalide`);
    }
  }
  return out;
}

// ───────────────────────────── manifests ─────────────────────────────

/**
 * @typedef {object} Manifest
 * @property {1} version
 * @property {string} step
 * @property {string} inputHash
 * @property {string} outputHash  what downstream steps hash as their input
 * @property {Record<string, unknown>} inputs  what went into inputHash (hashes, counts, options)
 * @property {Record<string, string>} outputs  name → path relative to the data dir
 * @property {Record<string, unknown>} summary  counts only
 * @property {string} finishedAt
 * @property {number} durationMs
 */

/** @param {string} dataDir @param {string} step */
function manifestFile(dataDir, step) {
  return path.join(paths(dataDir).manifests, `${step}.json`);
}

/** @param {string} dataDir @param {string} step @returns {Manifest|null} */
function readManifest(dataDir, step) {
  return readJsonIfExists(manifestFile(dataDir, step));
}

/**
 * @param {string} dataDir
 * @param {Omit<Manifest, 'version'|'finishedAt'>} m
 */
function writeManifest(dataDir, m) {
  /** @type {Manifest} */
  const full = { version: 1, ...m, finishedAt: new Date().toISOString() };
  writeJson(manifestFile(dataDir, m.step), full);
  return full;
}

/**
 * The step ran with these inputs and its outputs are still there.
 * @param {string} dataDir
 * @param {string} step
 * @param {string} inputHash
 */
function isFresh(dataDir, step, inputHash) {
  const m = readManifest(dataDir, step);
  if (!m || m.inputHash !== inputHash) return false;
  return Object.values(m.outputs ?? {}).every((rel) => fs.existsSync(path.join(dataDir, rel)));
}

/**
 * Manifest of an upstream step, or a clear error telling which step to run first.
 * @param {string} dataDir
 * @param {string} step
 * @param {string} needer
 * @returns {Manifest}
 */
function requireManifest(dataDir, step, needer) {
  const m = readManifest(dataDir, step);
  if (!m) throw new Error(`l'étape ${needer} a besoin de l'étape ${step} : lancez d'abord npm run pipeline -- --only ${step}`);
  return m;
}

/** @param {string} dataDir @param {string} file */
function rel(dataDir, file) {
  return path.relative(dataDir, file).replace(/\\/g, '/');
}

// ───────────────────────────── time ─────────────────────────────

/** @type {Map<number, string>} */
const dateCache = new Map();
const dateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });

/**
 * Europe/Paris calendar date "YYYY-MM-DD" (constant within a UTC hour: Paris offsets are whole hours).
 * @param {number} ts UTC ms
 */
function parisDate(ts) {
  const h = Math.floor(ts / 3_600_000);
  let d = dateCache.get(h);
  if (d === undefined) {
    d = dateFmt.format(new Date(ts));
    if (dateCache.size > 200_000) dateCache.clear();
    dateCache.set(h, d);
  }
  return d;
}

/**
 * UTC ms of 00:00 Europe/Paris on a calendar date (end bounds: pass the next day).
 * @param {string} date "YYYY-MM-DD"
 */
function parisMidnight(date) {
  const [y, m, d] = date.split('-').map(Number);
  // Paris is UTC+1 or UTC+2: try both offsets and keep the one that lands on that local date at 00:00.
  for (const off of [2, 1]) {
    const ts = Date.UTC(y, m - 1, d, 0 - off, 0, 0);
    if (parisDate(ts) === date && parisDate(ts - 3_600_000) !== date) return ts;
  }
  return Date.UTC(y, m - 1, d, -1, 0, 0);
}

/** @param {string} date "YYYY-MM-DD" @param {number} days */
function addDays(date, days) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** @param {number} ts */
function parisHow(ts) {
  return hourOfWeek(ts, TZ);
}

// ───────────────────────────── statistics ─────────────────────────────

/**
 * 21 quantiles (q0, q5, …, q100), linear interpolation between order statistics; [] → null.
 * @param {ArrayLike<number>} values
 * @returns {number[]|null}
 */
function quantiles21(values) {
  const xs = Float64Array.from(values).sort();
  if (xs.length === 0) return null;
  const out = [];
  for (let i = 0; i <= 20; i++) {
    const pos = (i / 20) * (xs.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.min(xs.length - 1, lo + 1);
    out.push(xs[lo] + (xs[hi] - xs[lo]) * (pos - lo));
  }
  return out;
}

/**
 * Weighted 21 quantiles: the value at cumulative weight share p (interpolated between neighbours).
 * @param {ArrayLike<number>} values
 * @param {ArrayLike<number>|null} weights null = all 1
 * @returns {number[]|null}
 */
function weightedQuantiles21(values, weights) {
  if (!weights) return quantiles21(values);
  const n = values.length;
  if (n === 0) return null;
  const idx = Array.from({ length: n }, (_, i) => i).filter((i) => weights[i] > 0).sort((a, b) => values[a] - values[b]);
  if (idx.length === 0) return null;
  const total = idx.reduce((s, i) => s + weights[i], 0);
  // midpoint cumulative positions, so one value with all the weight gives that value everywhere
  const pos = [];
  let acc = 0;
  for (const i of idx) {
    pos.push((acc + weights[i] / 2) / total);
    acc += weights[i];
  }
  const out = [];
  for (let k = 0; k <= 20; k++) {
    const p = k / 20;
    if (p <= pos[0]) out.push(values[idx[0]]);
    else if (p >= pos[pos.length - 1]) out.push(values[idx[idx.length - 1]]);
    else {
      let j = 1;
      while (pos[j] < p) j++;
      const f = (p - pos[j - 1]) / (pos[j] - pos[j - 1]);
      out.push(values[idx[j - 1]] + (values[idx[j]] - values[idx[j - 1]]) * f);
    }
  }
  return out;
}

/** Empirical-Bayes prior strength of SPEC §21 step 05: (k + 50μ)/(n + 50). */
const PRIOR_N = 50;

/**
 * Shrunk rate (k + PRIOR_N·μ) / (n + PRIOR_N), in [0, 1] when μ is.
 * @param {number} k
 * @param {number} n
 * @param {number} mu
 */
function shrink(k, n, mu) {
  return (k + PRIOR_N * mu) / (n + PRIOR_N);
}

/**
 * Shrunk distribution: each component (k_i + PRIOR_N·μ_i)/(n + PRIOR_N), renormalized.
 * @param {readonly number[]} counts
 * @param {readonly number[]} mu  prior distribution (sums to 1)
 */
function shrinkDist(counts, mu) {
  const n = counts.reduce((s, c) => s + c, 0);
  const raw = counts.map((c, i) => (c + PRIOR_N * (mu[i] ?? 0)) / (n + PRIOR_N));
  return normalize(raw);
}

/**
 * Pointwise blend of two quantile curves, own weight n/(n + m): a thin person borrows the server's shape.
 * @param {number[]|null} own
 * @param {number} n
 * @param {number[]} prior
 * @param {number} [m]
 */
function shrinkQuantiles(own, n, prior, m = 30) {
  if (!own || n <= 0) return prior.slice();
  const w = n / (n + m);
  return own.map((v, i) => w * v + (1 - w) * prior[i]);
}

/** Divides by the sum (uniform when the sum is 0). @param {readonly number[]} xs */
function normalize(xs) {
  const s = xs.reduce((a, b) => a + b, 0);
  if (!(s > 0)) return xs.map(() => 1 / xs.length);
  return xs.map((x) => x / s);
}

/** @param {number} x @param {number} [digits] */
function round(x, digits = 4) {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

/** Rounds every number of a quantile curve or distribution. @param {readonly number[]} xs @param {number} [digits] */
function roundAll(xs, digits = 4) {
  return xs.map((x) => round(x, digits));
}

/** @param {number} x @param {number} lo @param {number} hi */
function clamp(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x));
}

/** @param {readonly number[]} xs */
function median(xs) {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Index of the first element > x in an ascending array (binary search).
 * @param {ArrayLike<number>} arr
 * @param {number} x
 */
function upperBound(arr, x) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Index of the first element ≥ x in an ascending array.
 * @param {ArrayLike<number>} arr
 * @param {number} x
 */
function lowerBound(arr, x) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

module.exports = {
  REPO_ROOT,
  DEFAULT_DATA_DIR,
  TZ,
  DAY_MS,
  PRIOR_N,
  parseArgs,
  stepId,
  stepLogger,
  progress,
  paths,
  sha1,
  stableStringify,
  hashJson,
  hashFile,
  fileFingerprint,
  codeHash,
  baseSources,
  readJsonIfExists,
  readJsonl,
  writeFileAtomic,
  writeJson,
  manifestFile,
  readManifest,
  writeManifest,
  isFresh,
  requireManifest,
  rel,
  parisDate,
  parisMidnight,
  addDays,
  parisHow,
  quantiles21,
  weightedQuantiles21,
  shrink,
  shrinkDist,
  shrinkQuantiles,
  normalize,
  round,
  roundAll,
  clamp,
  median,
  upperBound,
  lowerBound,
};

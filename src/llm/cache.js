'use strict';
/**
 * Content-addressed record/replay cache of LLM answers (SPEC §2, §19.1 `llm.cache`):
 * - off: no cache (production);
 * - rw: a hit is replayed, a miss calls the provider and records the answer (sim, eval);
 * - ro: a hit is replayed, a miss is an error and never reaches the network (CI).
 * The key is the SHA-256 of the canonical request (kind, model, every generation parameter, messages).
 * Storage: SQLite (`*.sqlite`, node:sqlite, loaded only when used), JSON Lines (`*.jsonl`, diffable), or memory.
 * The cache holds generated text: it lives under data/cache/ (gitignored) and is never packed for deploy.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/** How long a SQLite write waits for another process holding the lock. */
const BUSY_TIMEOUT_MS = 5000;

/** @typedef {'off'|'rw'|'ro'} CacheMode */
/** @typedef {{ kind: string, model: string }} EntryMeta */

/**
 * @typedef {object} Backend
 * @property {(key: string) => string|undefined} get  stored JSON
 * @property {(key: string, json: string, meta: EntryMeta, ts: number) => void} set
 * @property {() => number} size
 * @property {() => void} close
 */

/**
 * JSON with sorted object keys; undefined members are dropped (as JSON.stringify does).
 * @param {unknown} value
 * @returns {string}
 */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : stableStringify(v))).join(',')}]`;
  const obj = /** @type {Record<string, unknown>} */ (value);
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

/**
 * Cache key of a request (64 hex chars); its first 16 chars are the `promptHash` of the usage log.
 * @param {'chat'|'embed'|'moderate'} kind
 * @param {string} model
 * @param {object} params everything that changes the answer
 */
function requestKey(kind, model, params) {
  return crypto.createHash('sha256').update(stableStringify({ v: 1, kind, model, params })).digest('hex');
}

/** @returns {Backend} */
function memoryBackend() {
  /** @type {Map<string, string>} */
  const map = new Map();
  return {
    get: (k) => map.get(k),
    set: (k, json) => {
      map.set(k, json);
    },
    size: () => map.size,
    close: () => {},
  };
}

/**
 * Append-only JSON Lines; the last line of a key wins. A torn last line (crash mid-write) is skipped.
 * @param {string} file
 * @param {boolean} writable
 * @returns {Backend}
 */
function jsonlBackend(file, writable) {
  /** @type {Map<string, string>} */
  const map = new Map();
  let tornTail = false;
  if (fs.existsSync(file)) {
    const text = fs.readFileSync(file, 'utf8');
    tornTail = text.length > 0 && !text.endsWith('\n');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (typeof e?.k === 'string' && e.v !== undefined) map.set(e.k, JSON.stringify(e.v));
      } catch {
        // torn line: ignored
      }
    }
  }
  if (writable) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Otherwise the next record would be glued to the torn fragment and lost at the next load.
    if (tornTail) fs.appendFileSync(file, '\n');
  }
  return {
    get: (k) => map.get(k),
    set: (k, json, meta, ts) => {
      map.set(k, json);
      fs.appendFileSync(file, `${JSON.stringify({ k, kind: meta.kind, model: meta.model, ts, v: JSON.parse(json) })}\n`);
    },
    size: () => map.size,
    close: () => {},
  };
}

/**
 * @param {string} file
 * @param {boolean} writable
 * @returns {Backend}
 */
function sqliteBackend(file, writable) {
  const { DatabaseSync } = require('node:sqlite');
  if (writable) fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file, { readOnly: !writable });
  // sim and eval may share one cache file: wait for the other writer instead of failing with SQLITE_BUSY.
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  if (writable) {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec(`CREATE TABLE IF NOT EXISTS llm_cache (
      key TEXT PRIMARY KEY, kind TEXT NOT NULL, model TEXT NOT NULL, created_at INTEGER NOT NULL, value TEXT NOT NULL
    ) WITHOUT ROWID`);
  } else if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'llm_cache'").get()) {
    db.close();
    return memoryBackend();
  }
  const getStmt = db.prepare('SELECT value FROM llm_cache WHERE key = ?');
  const setStmt = writable
    ? db.prepare('INSERT OR REPLACE INTO llm_cache (key, kind, model, created_at, value) VALUES (?, ?, ?, ?, ?)')
    : null;
  const countStmt = db.prepare('SELECT COUNT(*) AS n FROM llm_cache');
  return {
    get: (k) => {
      const row = /** @type {{ value?: unknown }|undefined} */ (getStmt.get(k));
      return typeof row?.value === 'string' ? row.value : undefined;
    },
    set: (k, json, meta, ts) => {
      setStmt?.run(k, meta.kind, meta.model, ts, json);
    },
    size: () => Number(/** @type {{ n: number|bigint }} */ (countStmt.get()).n),
    close: () => db.close(),
  };
}

class LlmCache {
  /**
   * @param {Exclude<CacheMode, 'off'>} mode
   * @param {Backend} backend
   * @param {() => number} now
   */
  constructor(mode, backend, now) {
    this.mode = mode;
    this._backend = backend;
    this._now = now;
  }

  /**
   * Opens the cache for `mode`; null when the mode is "off". `file` null = in memory. In ro mode a missing file
   * is an empty cache (every lookup misses) and nothing is created.
   * @param {string|null} file  *.jsonl → JSON Lines, anything else → SQLite
   * @param {CacheMode} mode
   * @param {{ now?: () => number }} [o]
   * @returns {LlmCache|null}
   */
  static open(file, mode, { now = Date.now } = {}) {
    if (mode === 'off') return null;
    const writable = mode === 'rw';
    /** @type {Backend} */
    let backend;
    if (file === null) backend = memoryBackend();
    else if (!writable && !fs.existsSync(file)) backend = memoryBackend();
    else if (file.endsWith('.jsonl')) backend = jsonlBackend(file, writable);
    else backend = sqliteBackend(file, writable);
    return new LlmCache(mode, backend, now);
  }

  /**
   * A fresh copy of the recorded value, or undefined.
   * @param {string} key
   * @returns {any}
   */
  get(key) {
    const json = this._backend.get(key);
    return json === undefined ? undefined : JSON.parse(json);
  }

  /**
   * Records a value (rw only; ignored in ro).
   * @param {string} key
   * @param {unknown} value JSON-serializable
   * @param {EntryMeta} meta
   */
  set(key, value, meta) {
    if (this.mode !== 'rw') return;
    this._backend.set(key, JSON.stringify(value), meta, this._now());
  }

  size() {
    return this._backend.size();
  }

  close() {
    this._backend.close();
  }
}

module.exports = { LlmCache, requestKey, stableStringify };

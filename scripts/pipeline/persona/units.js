'use strict';
/**
 * Step 07 helpers (SPEC §11.1, §20 index): unit targets, recency-weighted capping, typicality percentiles, anchors,
 * and the index file. Pure apart from `writeIndex` (one SQLite file).
 */
const fs = require('node:fs');
const { openDatabase } = require('../../../src/store/db');
const { analyzeTurn } = require('../../../src/core/scene');
const { hash32 } = require('../../../src/core/rng');
const { copyKey, normalizeForCopy } = require('../../../src/post/anticopy');
const { countWords, bucketOf } = require('../../../src/post/text');

/** @typedef {import('../../../src/types').Turn} Turn */
/** @typedef {import('../../../src/types').Bucket} Bucket */
/** @typedef {import('../../../src/types').CtxType} CtxType */

const MAX_PARTS = 4;
const COPY_MIN_CHARS = 25;
const HALF_LIFE_DAYS = 540;
const DAY_MS = 86_400_000;
const ANCHOR_BAND = Object.freeze([40, 80]);
const ANCHOR_TARGET = 300;

/** §20 index DDL (data/index/<personaId>.sqlite and its eval variant). */
const INDEX_DDL = `
CREATE TABLE units(id INTEGER PRIMARY KEY, kind TEXT CHECK(kind IN('reply','opener')), is_anchor INTEGER,
  conv_id INTEGER, channel_id TEXT, channel_kind TEXT, ts INTEGER, interlocutor TEXT, was_addressed INTEGER,
  ctx_type TEXT, bucket TEXT, parts INTEGER, typicality REAL, split TEXT, tags TEXT,
  ctx_render TEXT, ctx_neutral TEXT, ctx_last TEXT, target_json TEXT);
CREATE VIRTUAL TABLE units_fts USING fts5(ctx_last, content='units', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
CREATE TABLE vecs(id INTEGER PRIMARY KEY, scale REAL, v BLOB);
CREATE TABLE copyset(h TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT);
`;

/**
 * One reply part as the shot's assistant line should show it (§10.3): the message without media placeholders or
 * URLs, on one line; a GIF-only message becomes the output grammar's `[gif: mots]` slot (§14.1), other media-only
 * messages give nothing.
 * @param {Turn} turn
 * @returns {string} '' when nothing is left
 */
function targetLine(turn) {
  const info = analyzeTurn(turn);
  const text = info.content.replace(/\s*\n+\s*/g, ' ').replace(/[ \t]{2,}/g, ' ').trim();
  if (text) return text;
  const gif = turn.media.find((m) => m.kind === 'gif');
  const words = gif ? /^\[gif\s*:\s*(.+)\]$/u.exec(gif.label)?.[1]?.trim() : null;
  return words ? `[gif: ${words}]` : '';
}

/**
 * The reply's parts (≤ 4 non-empty lines).
 * @param {readonly Turn[]} turns
 */
function targetLines(turns) {
  return turns.map(targetLine).filter(Boolean).slice(0, MAX_PARTS);
}

/**
 * Lines whose text is too thin to imitate (§11.1: only media, or shorter than 2 characters).
 * @param {readonly string[]} lines
 */
function thinTarget(lines) {
  const text = lines.filter((l) => !/^\[gif: /.test(l)).join(' ').trim();
  const gifs = lines.filter((l) => /^\[gif: /.test(l)).length;
  return text.length < 2 && gifs === 0;
}

/**
 * @param {readonly string[]} lines
 * @returns {{ bucket: Bucket, parts: number }}
 */
function measure(lines) {
  return { bucket: bucketOf(lines.reduce((s, l) => s + countWords(l), 0)), parts: Math.max(1, Math.min(MAX_PARTS, lines.length)) };
}

/**
 * Uniform in (0, 1) from a key (deterministic sampling).
 * @param {string} key
 */
function hashU(key) {
  return (hash32(key) + 0.5) / 4294967296;
}

/**
 * Recency-weighted sample without replacement (Efraimidis–Spirakis: keep the n largest ln(u)/w, w = 0.5^(age/hl)).
 * The same key for a unit in every index, so the eval index keeps the units the prod index kept, minus dev/test.
 * @template {{ key: string, ts: number }} T
 * @param {readonly T[]} items
 * @param {number} n
 * @param {number} refTs
 * @param {number} [halfLifeDays]
 * @returns {T[]} the kept items, in their input order
 */
function sampleByRecency(items, n, refTs, halfLifeDays = HALF_LIFE_DAYS) {
  if (items.length <= n) return [...items];
  const scored = items.map((it, i) => {
    const w = Math.pow(0.5, Math.max(0, refTs - it.ts) / (halfLifeDays * DAY_MS));
    return { i, k: Math.log(hashU(`unit:${it.key}`)) / Math.max(w, 1e-300) };
  });
  scored.sort((a, b) => b.k - a.k || a.i - b.i);
  const keep = new Set(scored.slice(0, n).map((s) => s.i));
  return items.filter((_, i) => keep.has(i));
}

/**
 * Percentile rank of each value in [0, 100] (ties share the mid rank).
 * @param {readonly number[]} values
 */
function percentileRanks(values) {
  const n = values.length;
  if (n === 0) return [];
  if (n === 1) return [50];
  const order = values.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = new Array(n);
  for (let s = 0; s < n;) {
    let e = s;
    while (e + 1 < n && order[e + 1][0] === order[s][0]) e++;
    const rank = ((s + e) / 2 / (n - 1)) * 100;
    for (let k = s; k <= e; k++) out[order[k][1]] = Math.round(rank * 100) / 100;
    s = e + 1;
  }
  return out;
}

/**
 * About `target` anchors (§11.1): typicality percentile in [40, 80], spread over (kind, ctxType, bucket) cells in
 * proportion to their size (at least 2 per non-empty cell), deterministic order inside a cell.
 * @param {readonly { key: string, kind: string, ctxType: string, bucket: string, pct: number }[]} units
 * @param {{ target?: number, band?: readonly number[] }} [o]
 * @returns {Set<number>} indices of the anchors in `units`
 */
function pickAnchors(units, o = {}) {
  const target = o.target ?? ANCHOR_TARGET;
  const [lo, hi] = o.band ?? ANCHOR_BAND;
  /** @type {Map<string, number[]>} */
  const cells = new Map();
  units.forEach((u, i) => {
    if (u.pct < lo || u.pct > hi) return;
    const k = `${u.kind}|${u.ctxType}|${u.bucket}`;
    const c = cells.get(k);
    if (c) c.push(i);
    else cells.set(k, [i]);
  });
  let inBand = 0;
  for (const c of cells.values()) inBand += c.length;
  /** @type {Set<number>} */
  const out = new Set();
  if (inBand === 0) return out;
  for (const k of [...cells.keys()].sort()) {
    const idx = /** @type {number[]} */ (cells.get(k));
    const quota = Math.min(idx.length, Math.max(2, Math.round((target * idx.length) / inBand)));
    const ordered = [...idx].sort((a, b) => hashU(`anchor:${units[a].key}`) - hashU(`anchor:${units[b].key}`) || a - b);
    for (const i of ordered.slice(0, quota)) out.add(i);
  }
  return out;
}

/**
 * Copyset keys of real messages (§14 step 7): copyKey of every message (and every multi-part reply joined by "\n")
 * whose normalized form has ≥ 25 chars.
 * @param {Iterable<string>} texts
 * @param {Set<string>} [into]
 */
function addCopyKeys(texts, into = new Set()) {
  for (const t of texts) if (t && normalizeForCopy(t).length >= COPY_MIN_CHARS) into.add(copyKey(t));
  return into;
}

/**
 * @typedef {object} IndexRow
 * @property {number} id
 * @property {'reply'|'opener'} kind
 * @property {boolean} isAnchor
 * @property {number|null} convId
 * @property {string} channelId
 * @property {string} channelKind
 * @property {number} ts
 * @property {string|null} interlocutor
 * @property {boolean} wasAddressed
 * @property {CtxType} ctxType
 * @property {Bucket} bucket
 * @property {number} parts
 * @property {number} typicality
 * @property {string} split
 * @property {string[]} tags
 * @property {string} ctxRender
 * @property {string} ctxNeutral
 * @property {string} ctxLast
 * @property {string[]} target
 */

/**
 * Writes one index file from scratch (temp file, then rename): units, FTS, copyset, meta; rollback journal so the
 * single file is complete (read-only opens, data:pack).
 * @param {string} file
 * @param {{ units: readonly IndexRow[], copyset: Iterable<string>, meta: Record<string, string> }} o
 */
function writeIndex(file, o) {
  const tmp = `${file}.tmp-${process.pid}`;
  for (const f of [tmp, `${tmp}-wal`, `${tmp}-shm`]) fs.rmSync(f, { force: true });
  const db = openDatabase(tmp, { selfTest: false });
  try {
    db.exec(INDEX_DDL);
    db.tx(() => {
      const ins = db.prepare(`INSERT INTO units(id, kind, is_anchor, conv_id, channel_id, channel_kind, ts, interlocutor,
        was_addressed, ctx_type, bucket, parts, typicality, split, tags, ctx_render, ctx_neutral, ctx_last, target_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const u of o.units) {
        ins.run(u.id, u.kind, u.isAnchor ? 1 : 0, u.convId, u.channelId, u.channelKind, u.ts, u.interlocutor,
          u.wasAddressed ? 1 : 0, u.ctxType, u.bucket, u.parts, u.typicality, u.split, JSON.stringify(u.tags),
          u.ctxRender, u.ctxNeutral, u.ctxLast, JSON.stringify(u.target));
      }
      db.exec('INSERT INTO units_fts(rowid, ctx_last) SELECT id, ctx_last FROM units');
      const cs = db.prepare('INSERT OR IGNORE INTO copyset(h) VALUES (?)');
      for (const h of o.copyset) cs.run(h);
      const mt = db.prepare('INSERT INTO meta(k, v) VALUES (?, ?)');
      for (const [k, v] of Object.entries(o.meta).sort()) mt.run(k, v);
    });
    db.get('PRAGMA journal_mode = DELETE');
  } finally {
    db.close();
  }
  for (const f of [file, `${file}-wal`, `${file}-shm`]) fs.rmSync(f, { force: true });
  fs.renameSync(tmp, file);
}

module.exports = {
  MAX_PARTS, COPY_MIN_CHARS, HALF_LIFE_DAYS, ANCHOR_BAND, ANCHOR_TARGET, INDEX_DDL,
  targetLine, targetLines, thinTarget, measure, hashU, sampleByRecency, percentileRanks, pickAnchors, addCopyKeys, writeIndex,
};

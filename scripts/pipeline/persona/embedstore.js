'use strict';
/**
 * Embedding store of step 08 (data/cache/embed/<model>.sqlite, gitignored, never packed): the int8 vector (§11.2,
 * persona/retrieval quantize) of every key text already embedded, by sha1(model + text). Rebuilding the indexes
 * (step 07) or re-running step 08 never pays twice for the same text: the store is the resume point.
 */
const crypto = require('node:crypto');
const { openDatabase } = require('../../../src/store/db');

/** @typedef {import('../../../src/store/db').Db} Db */
/** @typedef {{ scale: number, v: Uint8Array }} StoredVec */

/**
 * @param {string} model
 * @param {string} text
 */
function embedKey(model, text) {
  return crypto.createHash('sha1').update(`${model}\n${text}`, 'utf8').digest('hex');
}

/** @param {Int8Array} v */
const asBlob = (v) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);

class EmbedStore {
  /** @param {Db} db */
  constructor(db) {
    this.db = db;
  }

  /** @param {string} file path, or ':memory:' */
  static open(file) {
    const db = openDatabase(file, { selfTest: false });
    db.exec('CREATE TABLE IF NOT EXISTS emb(h TEXT PRIMARY KEY, scale REAL NOT NULL, v BLOB NOT NULL) WITHOUT ROWID');
    return new EmbedStore(db);
  }

  /** @param {string} h @returns {StoredVec|undefined} */
  get(h) {
    const r = this.db.get('SELECT scale, v FROM emb WHERE h = ?', h);
    return r ? { scale: Number(r.scale), v: /** @type {Uint8Array} */ (r.v) } : undefined;
  }

  /** @param {string} h */
  has(h) {
    return Boolean(this.db.get('SELECT 1 AS x FROM emb WHERE h = ?', h));
  }

  /** @param {readonly { h: string, scale: number, v: Int8Array }[]} rows */
  putMany(rows) {
    this.db.tx(() => {
      const st = this.db.prepare('INSERT OR REPLACE INTO emb(h, scale, v) VALUES (?, ?, ?)');
      for (const r of rows) st.run(r.h, r.scale, asBlob(r.v));
    });
  }

  size() {
    return Number(this.db.get('SELECT count(*) AS n FROM emb')?.n ?? 0);
  }

  close() {
    this.db.checkpoint();
    this.db.close();
  }
}

/**
 * Batches of at most `max` texts and about `maxTokens` estimated tokens (chars / 3), in order.
 * @template {{ text: string }} T
 * @param {readonly T[]} items
 * @param {{ max?: number, maxTokens?: number }} [o]
 * @returns {T[][]}
 */
function batches(items, o = {}) {
  const max = o.max ?? 64;
  const maxTokens = o.maxTokens ?? 12_000;
  /** @type {T[][]} */
  const out = [];
  /** @type {T[]} */
  let cur = [];
  let tok = 0;
  for (const it of items) {
    const t = Math.ceil(it.text.length / 3) + 4;
    if (cur.length && (cur.length >= max || tok + t > maxTokens)) {
      out.push(cur);
      cur = [];
      tok = 0;
    }
    cur.push(it);
    tok += t;
  }
  if (cur.length) out.push(cur);
  return out;
}

module.exports = { EmbedStore, embedKey, batches, asBlob };

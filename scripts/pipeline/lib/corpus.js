'use strict';
/**
 * data/corpus/corpus.sqlite (node:sqlite through src/store/db.js): schema, opening, and the Turn view of a
 * message row. Step 01 creates the file from scratch; steps 02–04 fill their own columns and tables
 * (each step clears what it owns before writing, so a re-run gives the same result).
 *
 * Tables:
 *   meta(k, v)                        corpus epoch (changes at every ingest), ingest counts
 *   channels                          one row per export file (thread parent, status, conv gap, mined flag)
 *   messages                          one row per kept message, Turn fields + pipeline columns
 *   reactions(message, key, user)     who reacted with what
 *   authors / author_names            message counts, names and nicknames over time (identity, step 02)
 *   emoji_codes / custom_emojis       ":code:" → unicode, custom emoji names (GlobalStats.inlineEmojiMap)
 *   bursts / convs / reply_edges      step 03
 */
const fs = require('node:fs');
const { openDatabase } = require('../../../src/store/db');

/** @typedef {import('../../../src/store/db').Db} Db */
/** @typedef {import('../../../src/types').Turn} Turn */

/** @type {import('../../../src/store/db').Migration[]} */
const CORPUS_MIGRATIONS = [
  {
    version: 1,
    name: 'corpus',
    up: `
      CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE channels(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT, category_id TEXT, category TEXT, parent_id TEXT,
        is_thread INTEGER NOT NULL DEFAULT 0, file TEXT, status TEXT NOT NULL, export_count INTEGER, ingested INTEGER,
        dropped INTEGER, first_ts INTEGER, last_ts INTEGER, mined INTEGER NOT NULL DEFAULT 1, conv_gap_min REAL);
      CREATE TABLE messages(
        id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, seq INTEGER, ts INTEGER NOT NULL, edited_ts INTEGER,
        paris_date TEXT NOT NULL, paris_how INTEGER NOT NULL, type TEXT, pinned INTEGER NOT NULL DEFAULT 0,
        author_id TEXT NOT NULL, author_is_bot INTEGER NOT NULL DEFAULT 0, author_kind TEXT NOT NULL,
        person_id TEXT, exclude_reason TEXT,
        text_raw TEXT NOT NULL, text TEXT NOT NULL, is_command INTEGER NOT NULL DEFAULT 0,
        reply_to TEXT, reply_to_author TEXT, mentions_json TEXT, media_json TEXT, reactions_json TEXT,
        n_reactions INTEGER NOT NULL DEFAULT 0,
        burst_id INTEGER, conv_id INTEGER, split TEXT);
      CREATE INDEX messages_channel_seq ON messages(channel_id, seq);
      CREATE INDEX messages_author ON messages(author_id);
      CREATE TABLE reactions(message_id TEXT NOT NULL, channel_id TEXT NOT NULL, key TEXT NOT NULL, user_id TEXT NOT NULL,
        PRIMARY KEY(message_id, key, user_id)) WITHOUT ROWID;
      CREATE INDEX reactions_user ON reactions(user_id);
      CREATE TABLE authors(id TEXT PRIMARY KEY, is_bot INTEGER NOT NULL, messages INTEGER NOT NULL, first_ts INTEGER,
        last_ts INTEGER, kind TEXT, person_id TEXT, exclude_reason TEXT);
      CREATE TABLE author_names(author_id TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL, n INTEGER NOT NULL,
        first_ts INTEGER, last_ts INTEGER, PRIMARY KEY(author_id, field, value)) WITHOUT ROWID;
      CREATE TABLE emoji_codes(code TEXT PRIMARY KEY, emoji TEXT NOT NULL, n INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE custom_emojis(name TEXT NOT NULL, emoji_id TEXT NOT NULL, animated INTEGER NOT NULL, n INTEGER NOT NULL,
        PRIMARY KEY(name, emoji_id)) WITHOUT ROWID;
      CREATE TABLE bursts(
        id INTEGER PRIMARY KEY, channel_id TEXT NOT NULL, conv_id INTEGER, author_id TEXT NOT NULL, person_id TEXT,
        first_id TEXT NOT NULL, last_id TEXT NOT NULL, first_seq INTEGER NOT NULL, last_seq INTEGER NOT NULL,
        start_ts INTEGER NOT NULL, end_ts INTEGER NOT NULL, n_msgs INTEGER NOT NULL, n_words INTEGER NOT NULL,
        n_chars INTEGER NOT NULL, question INTEGER, grp INTEGER, laugh_only INTEGER, media_only INTEGER, link_only INTEGER,
        real_world INTEGER, react_class TEXT, addr_json TEXT, ctx_json TEXT, split TEXT);
      CREATE INDEX bursts_channel ON bursts(channel_id, start_ts);
      CREATE TABLE convs(id INTEGER PRIMARY KEY, channel_id TEXT NOT NULL, first_id TEXT NOT NULL, start_ts INTEGER NOT NULL,
        end_ts INTEGER NOT NULL, start_date TEXT NOT NULL, n_msgs INTEGER NOT NULL, n_bursts INTEGER NOT NULL,
        gap_before_ms INTEGER, opener_person TEXT, split TEXT, holdout INTEGER);
      CREATE TABLE reply_edges(burst_id INTEGER PRIMARY KEY, channel_id TEXT NOT NULL, src_author TEXT NOT NULL,
        src_person TEXT, dst_id TEXT, dst_burst INTEGER, dst_author TEXT, dst_person TEXT, kind TEXT NOT NULL, w REAL NOT NULL,
        delta_ms INTEGER);
    `,
  },
];

/**
 * Opens the corpus (creates it when `create`), with its schema. Bulk writers set `synchronous = OFF`.
 * @param {string} file
 * @param {{ create?: boolean, readOnly?: boolean }} [o]
 * @returns {Db}
 */
function openCorpus(file, { create = false, readOnly = false } = {}) {
  if (!create && !fs.existsSync(file)) throw new Error('corpus introuvable : lancez d\'abord l\'étape 01 (ingest)');
  const db = openDatabase(file, { migrations: readOnly ? [] : CORPUS_MIGRATIONS, readOnly, selfTest: false });
  if (!readOnly) db.exec('PRAGMA synchronous = OFF');
  db.exec('PRAGMA cache_size = -200000');
  return db;
}

/** @param {Db} db @param {string} k */
function getMeta(db, k) {
  const v = db.get('SELECT v FROM meta WHERE k = ?', k)?.v;
  return v === undefined ? null : String(v);
}

/** @param {Db} db @param {string} k @param {string} v */
function setMeta(db, k, v) {
  db.run('INSERT INTO meta(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v);
}

/**
 * Runs `fn` over `rows` in transactions of `size` statements (bulk inserts).
 * @template T
 * @param {Db} db
 * @param {Iterable<T>} rows
 * @param {(row: T) => void} fn
 * @param {number} [size]
 */
function inBatches(db, rows, fn, size = 5000) {
  let k = 0;
  db.exec('BEGIN');
  try {
    for (const r of rows) {
      fn(r);
      if (++k % size === 0) {
        db.exec('COMMIT');
        db.exec('BEGIN');
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    if (db.raw.isTransaction) db.exec('ROLLBACK');
    throw e;
  }
}

/** Columns a Turn needs (SELECT list shared by the steps). */
const TURN_COLUMNS = `m.id, m.channel_id, m.seq, m.ts, m.edited_ts, m.author_id, m.author_kind, m.person_id, m.text_raw, m.text,
  m.is_command, m.reply_to, m.reply_to_author, m.mentions_json, m.media_json, m.reactions_json`;

/**
 * Turn view of a message row (SELECT TURN_COLUMNS). The author kind and personId are the ones step 02 resolved
 * (a Deleted User message without an override stays a human without personId). Reply excerpts are not stored.
 * @param {Record<string, any>} r
 * @param {{ guildId: string, parentId: string|null }} ch
 * @returns {Turn}
 */
function rowToTurn(r, ch) {
  return {
    id: r.id,
    channelId: r.channel_id,
    parentId: ch.parentId,
    guildId: ch.guildId,
    seq: Number(r.seq),
    ts: Number(r.ts),
    editedTs: r.edited_ts === null ? null : Number(r.edited_ts),
    deleted: false,
    author: { id: r.author_id, kind: r.author_kind, personId: r.person_id ?? null, personaId: null },
    textRaw: r.text_raw,
    text: r.text,
    replyTo: r.reply_to ? { id: r.reply_to, authorId: r.reply_to_author ?? null, excerpt: '' } : null,
    mentions: r.mentions_json ? JSON.parse(r.mentions_json) : { userIds: [], roleIds: [], everyone: false },
    media: r.media_json ? JSON.parse(r.media_json) : [],
    reactions: r.reactions_json ? JSON.parse(r.reactions_json) : [],
    isCommand: r.is_command === 1,
    nonce: null,
  };
}

/**
 * Per-channel `seq` (1-based) in (ts, snowflake id) order, the order the live transcript would have assigned.
 * @param {Db} db
 */
function assignSeq(db) {
  db.exec(`UPDATE messages SET seq = o.rn FROM (
      SELECT id, row_number() OVER (PARTITION BY channel_id ORDER BY ts, length(id), id) AS rn FROM messages) AS o
    WHERE messages.id = o.id`);
}

module.exports = { CORPUS_MIGRATIONS, openCorpus, getMeta, setMeta, inBatches, rowToTurn, assignSeq, TURN_COLUMNS };

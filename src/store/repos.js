'use strict';
/**
 * Repositories over the runtime store `data/state/runtime.sqlite` (SPEC §20). Text lives here only
 * (`turns`, `outputs`, `facts`, `summaries`); nothing in this file logs.
 *
 * Every method is synchronous. Times are UTC ms passed by the caller (`clock.now()`), so the same code
 * runs on a VirtualClock. Retention lives in ./retention.js.
 */

/** @typedef {import('./db').Db} Db */
/** @typedef {import('./db').Migration} Migration */
/** @typedef {import('./db').Row} Row */
/** @typedef {import('../types').Turn} Turn */
/** @typedef {import('../types').Claim} Claim */
/** @typedef {import('../types').ClaimState} ClaimState */
/** @typedef {import('../types').Part} Part */

/** @type {Migration[]} */
const MIGRATIONS = [
  {
    version: 1,
    name: 'runtime v2',
    up: `
      CREATE TABLE turns(
        id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, seq INTEGER NOT NULL, ts INTEGER NOT NULL, edited_ts INTEGER,
        deleted INTEGER NOT NULL DEFAULT 0, author_id TEXT NOT NULL, kind TEXT NOT NULL,
        anchor_only INTEGER NOT NULL DEFAULT 0, json TEXT NOT NULL);
      CREATE INDEX turns_channel_seq ON turns(channel_id, seq);
      CREATE INDEX turns_author_ts ON turns(author_id, ts);
      CREATE INDEX turns_ts ON turns(ts);

      CREATE TABLE channels(
        id TEXT PRIMARY KEY, name TEXT, parent_id TEXT, last_seen_id TEXT, last_summary_seq INTEGER NOT NULL DEFAULT 0,
        seq_floor INTEGER NOT NULL DEFAULT 0);

      CREATE TABLE claims(
        id TEXT PRIMARY KEY, persona_id TEXT NOT NULL, channel_id TEXT NOT NULL, state TEXT NOT NULL, reason TEXT,
        created_at INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE INDEX claims_state ON claims(state);
      CREATE INDEX claims_created ON claims(created_at);

      CREATE TABLE traces(id TEXT PRIMARY KEY, ts INTEGER NOT NULL, channel_id TEXT, kind TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX traces_ts ON traces(ts);
      CREATE INDEX traces_channel_ts ON traces(channel_id, ts);

      CREATE TABLE outputs(
        id TEXT PRIMARY KEY, persona_id TEXT NOT NULL, channel_id TEXT NOT NULL, ts INTEGER NOT NULL, text TEXT NOT NULL,
        score_json TEXT, prompt_hash TEXT);
      CREATE INDEX outputs_persona_ts ON outputs(persona_id, ts);
      CREATE INDEX outputs_ts ON outputs(ts);

      CREATE TABLE summaries(
        channel_id TEXT NOT NULL, upto_seq INTEGER NOT NULL, ts INTEGER NOT NULL, json TEXT NOT NULL,
        PRIMARY KEY(channel_id, upto_seq));
      CREATE INDEX summaries_ts ON summaries(ts);

      CREATE TABLE facts(
        id INTEGER PRIMARY KEY, subject TEXT NOT NULL, origin TEXT NOT NULL, category TEXT NOT NULL, text TEXT NOT NULL,
        source_ids TEXT NOT NULL DEFAULT '[]', conf REAL NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE INDEX facts_subject ON facts(subject, expires_at);
      CREATE INDEX facts_expires ON facts(expires_at);

      CREATE TABLE counters(key TEXT PRIMARY KEY, window_start INTEGER NOT NULL, value INTEGER NOT NULL) WITHOUT ROWID;
      CREATE INDEX counters_window ON counters(window_start);

      CREATE TABLE llm_calls(
        ts INTEGER NOT NULL, purpose TEXT NOT NULL, model TEXT NOT NULL, in_tok INTEGER NOT NULL, out_tok INTEGER NOT NULL,
        cached_tok INTEGER NOT NULL DEFAULT 0, usd REAL NOT NULL, ms INTEGER NOT NULL, status TEXT NOT NULL,
        cache_hit INTEGER NOT NULL DEFAULT 0, prompt_hash TEXT);
      CREATE INDEX llm_calls_ts ON llm_calls(ts);

      CREATE TABLE mutes(scope TEXT PRIMARY KEY, until INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
    `,
  },
  {
    version: 2,
    name: 'summaries.stale (A7.9)',
    // a deleted message marks the channel's latest summary stale: it is regenerated at the next summary job
    up: 'ALTER TABLE summaries ADD COLUMN stale INTEGER NOT NULL DEFAULT 0;',
  },
];

/** @param {boolean} b */
const bit = (b) => (b ? 1 : 0);

/**
 * a > b for Discord snowflakes (numeric strings of any length); other ids (simulator) by length then text.
 * @param {string} a @param {string} b
 */
function idGreater(a, b) {
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) return BigInt(a) > BigInt(b);
  return a.length !== b.length ? a.length > b.length : a > b;
}

/**
 * What remains of a deleted turn: ids, author, times and seq, no text (C14 "deleted turns are purged immediately").
 * @param {Turn} turn
 * @returns {Turn}
 */
function tombstone(turn) {
  return {
    ...turn,
    deleted: true,
    textRaw: '',
    text: '',
    replyTo: turn.replyTo ? { ...turn.replyTo, excerpt: '' } : null,
    mentions: { userIds: [], roleIds: [], everyone: false },
    media: [],
    reactions: [],
  };
}

// ───────────────────────────── turns ─────────────────────────────

/**
 * Persisted turns, 30 days (§6.1, §20).
 *
 * Write-through contract for core/transcript.js (WP1 `TranscriptStore`); the store never assigns `seq`:
 * - **boot**, per channel (`turns.channelIds()` ∪ `channels.all()`): ring = `turns.recent(channelId, { limit: ramPerChannel })`,
 *   next seq = `turns.maxSeq(channelId) + 1`, gap fill from `channels.get(channelId)?.lastSeenId`.
 * - **new / edit / embedOnly / reaction change**: `turns.upsert(turn)` with the full Turn (an edit keeps its seq),
 *   then `channels.setLastSeen(channelId, turn.id)` for a new turn (it only moves forward).
 * - **bootstrap(channelId, turns)**: `turns.upsertMany(turns)` (one transaction).
 * - **reply anchors fetched outside the ring**: `turns.upsert(turn, { anchorOnly: true })`; refreshes an anchor row but
 *   never overwrites a ring turn, and is excluded from `recent`, `since`, `maxSeq` and `channelIds`.
 * - **delete**: `turns.markDeleted(id, channelId)` = `turns.purge(id)` (or `store.purgeMessage(id, channelId)`, which also drops the facts
 *   derived from it and marks the summaries that may contain it stale, A7.9; a TranscriptStore given the whole Store
 *   uses the latter). The stored text and the reply excerpts quoting
 *   it are purged at once; the row stays as a text-free tombstone, and later upserts of that id are ignored, so a late
 *   edit cannot bring the text back (no resurrection).
 * - **flush()**: nothing to do, writes are synchronous.
 */
class TurnRepo {
  /** @param {Db} db */
  constructor(db) {
    this.db = db;
  }

  /**
   * @param {Turn} turn
   * @param {{ anchorOnly?: boolean }} [o]
   * @returns {boolean} whether a row was written
   */
  upsert(turn, { anchorOnly = false } = {}) {
    if (!turn.id || !turn.channelId) throw new Error('turns.upsert : id et channelId requis');
    const stored = turn.deleted ? tombstone(turn) : turn;
    const values = [
      stored.id, stored.channelId, stored.seq ?? 0, stored.ts, stored.editedTs ?? null, bit(stored.deleted),
      stored.author.id, stored.author.kind, bit(anchorOnly), JSON.stringify(stored),
    ];
    // An anchor-only write refreshes an anchor row (edit, embed, reaction) but never touches a ring turn.
    const sql = `INSERT INTO turns(id, channel_id, seq, ts, edited_ts, deleted, author_id, kind, anchor_only, json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET channel_id = excluded.channel_id, seq = excluded.seq, ts = excluded.ts,
        edited_ts = excluded.edited_ts, deleted = excluded.deleted, author_id = excluded.author_id, kind = excluded.kind,
        anchor_only = excluded.anchor_only, json = excluded.json
      WHERE turns.deleted = 0${anchorOnly ? ' AND turns.anchor_only = 1' : ''}`;
    if (!stored.deleted) return this.db.run(sql, ...values).changes > 0;
    return this.db.tx(() => {
      const written = this.db.run(sql, ...values).changes > 0;
      if (written) this._scrubExcerpts(stored.id, stored.channelId);
      return written;
    });
  }

  /** @param {Turn[]} turns @param {{ anchorOnly?: boolean }} [o] @returns {number} rows written */
  upsertMany(turns, o) {
    return this.db.tx(() => turns.reduce((n, t) => n + bit(this.upsert(t, o)), 0));
  }

  /** @param {string} id @returns {{ turn: Turn, anchorOnly: boolean } | null} */
  get(id) {
    const r = this.db.get('SELECT json, anchor_only FROM turns WHERE id = ?', id);
    return r ? { turn: JSON.parse(r.json), anchorOnly: r.anchor_only === 1 } : null;
  }

  /**
   * The newest `limit` turns of a channel, oldest first (anchor-only rows excluded).
   * @param {string} channelId
   * @param {{ limit?: number, sinceTs?: number, includeDeleted?: boolean }} [o]
   * @returns {Turn[]}
   */
  recent(channelId, { limit = 300, sinceTs = 0, includeDeleted = false } = {}) {
    return this.db.all(
      `SELECT json FROM (
         SELECT json, seq FROM turns
         WHERE channel_id = ? AND anchor_only = 0 AND (deleted = 0 OR ?) AND ts >= ?
         ORDER BY seq DESC LIMIT ?)
       ORDER BY seq ASC`,
      channelId, bit(includeDeleted), sinceTs, limit,
    ).map((r) => JSON.parse(r.json));
  }

  /**
   * Live turns after `afterSeq`, oldest first (summaries, §12).
   * @param {string} channelId @param {number} afterSeq @param {{ limit?: number }} [o]
   * @returns {Turn[]}
   */
  since(channelId, afterSeq, { limit = 1000 } = {}) {
    return this.db.all(
      `SELECT json FROM turns WHERE channel_id = ? AND anchor_only = 0 AND deleted = 0 AND seq > ?
       ORDER BY seq ASC LIMIT ?`,
      channelId, afterSeq, limit,
    ).map((r) => JSON.parse(r.json));
  }

  /**
   * Highest seq a channel ever had, 0 if none: stored turns, or the high-water mark kept by retention when every
   * turn of a quiet channel has aged out (so seq never restarts after a reboot).
   * @param {string} channelId
   */
  maxSeq(channelId) {
    return Number(this.db.get(
      `SELECT max(coalesce((SELECT max(seq) FROM turns WHERE channel_id = :ch AND anchor_only = 0), 0),
                  coalesce((SELECT seq_floor FROM channels WHERE id = :ch), 0)) AS s`,
      { ch: channelId },
    )?.s ?? 0);
  }

  /** Channels that have stored turns. @returns {string[]} */
  channelIds() {
    return this.db.all('SELECT DISTINCT channel_id AS c FROM turns WHERE anchor_only = 0 ORDER BY c').map((r) => r.c);
  }

  /**
   * Purges a deleted message: the row becomes a text-free tombstone and every reply excerpt quoting it is blanked.
   * @param {string} id
   * @param {string|null} [channelId] where to look for quoting replies if the message itself is not stored
   * @returns {boolean} whether the message was stored
   */
  markDeleted(id, channelId = null) {
    return this.db.tx(() => {
      const r = this.db.get('SELECT channel_id, json FROM turns WHERE id = ?', id);
      if (r) this.db.run('UPDATE turns SET deleted = 1, json = ? WHERE id = ?', JSON.stringify(tombstone(JSON.parse(r.json))), id);
      this._scrubExcerpts(id, r ? r.channel_id : channelId);
      return Boolean(r);
    });
  }

  /**
   * The name core/transcript.js's persistence port uses for a deleted message (same as `markDeleted`).
   * @param {string} id @param {string|null} [channelId]
   */
  purge(id, channelId = null) {
    return this.markDeleted(id, channelId);
  }

  /** Blanks the reply excerpts that quote message `id` (in one channel, or everywhere). @param {string} id @param {string|null} channelId */
  _scrubExcerpts(id, channelId) {
    const scrub = `UPDATE turns SET json = json_set(json, '$.replyTo.excerpt', '')
      WHERE json_extract(json, '$.replyTo.id') = ? AND json_extract(json, '$.replyTo.excerpt') != ''`;
    if (channelId) this.db.run(`${scrub} AND channel_id = ?`, id, channelId);
    else this.db.run(scrub, id);
  }

  /** Last turn time of an author (presence at boot). @param {string} authorId @param {string|null} [channelId] */
  lastTsBy(authorId, channelId = null) {
    const r = channelId
      ? this.db.get('SELECT max(ts) AS ts FROM turns WHERE author_id = ? AND channel_id = ? AND anchor_only = 0', authorId, channelId)
      : this.db.get('SELECT max(ts) AS ts FROM turns WHERE author_id = ? AND anchor_only = 0', authorId);
    return r?.ts ?? null;
  }

  /** @param {string} authorId @param {string} channelId @param {number} sinceTs */
  countBy(authorId, channelId, sinceTs) {
    return Number(this.db.get(
      'SELECT count(*) AS n FROM turns WHERE author_id = ? AND channel_id = ? AND anchor_only = 0 AND deleted = 0 AND ts >= ?',
      authorId, channelId, sinceTs,
    )?.n ?? 0);
  }

  /**
   * Retention. Each channel's highest deleted seq goes to `channels.seq_floor` first, so `maxSeq` stays monotonic.
   * @param {number} ts
   */
  deleteOlderThan(ts) {
    return this.db.tx(() => {
      this.db.run(
        `INSERT INTO channels(id, seq_floor)
           SELECT channel_id, max(seq) FROM turns WHERE ts < ? AND anchor_only = 0 GROUP BY channel_id
         ON CONFLICT(id) DO UPDATE SET seq_floor = max(seq_floor, excluded.seq_floor)`,
        ts,
      );
      return this.db.run('DELETE FROM turns WHERE ts < ?', ts).changes;
    });
  }
}

// ───────────────────────────── channels ─────────────────────────────

/**
 * @typedef {object} ChannelRow
 * @property {string} id
 * @property {string|null} name
 * @property {string|null} parentId
 * @property {string|null} lastSeenId
 * @property {number} lastSummarySeq
 */

class ChannelRepo {
  /** @param {Db} db */
  constructor(db) {
    this.db = db;
  }

  /** @param {Row} r @returns {ChannelRow} */
  static row(r) {
    return { id: r.id, name: r.name, parentId: r.parent_id, lastSeenId: r.last_seen_id, lastSummarySeq: r.last_summary_seq };
  }

  /** Records name and parent; keeps lastSeenId and lastSummarySeq. @param {{ id: string, name?: string|null, parentId?: string|null }} c */
  upsert({ id, name = null, parentId = null }) {
    this.db.run(
      `INSERT INTO channels(id, name, parent_id) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = coalesce(excluded.name, name), parent_id = coalesce(excluded.parent_id, parent_id)`,
      id, name, parentId,
    );
  }

  /** @param {string} id @returns {ChannelRow|null} */
  get(id) {
    const r = this.db.get('SELECT * FROM channels WHERE id = ?', id);
    return r ? ChannelRepo.row(r) : null;
  }

  /** @returns {ChannelRow[]} */
  all() {
    return this.db.all('SELECT * FROM channels ORDER BY id').map(ChannelRepo.row);
  }

  /**
   * Moves the gap-fill cursor forward only (an older id, e.g. a late edit, is ignored).
   * @param {string} id @param {string} messageId @returns {boolean} moved
   */
  setLastSeen(id, messageId) {
    return this.db.tx(() => {
      const cur = this.get(id);
      if (cur?.lastSeenId && !idGreater(messageId, cur.lastSeenId)) return false;
      this.db.run(
        `INSERT INTO channels(id, last_seen_id) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET last_seen_id = excluded.last_seen_id`,
        id, messageId,
      );
      return true;
    });
  }

  /** @param {string} id @param {number} seq */
  setLastSummarySeq(id, seq) {
    this.db.run(
      `INSERT INTO channels(id, last_summary_seq) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET last_summary_seq = excluded.last_summary_seq`,
      id, seq,
    );
  }
}

// ───────────────────────────── claims ─────────────────────────────

/** @typedef {Omit<Part, 'text'> & { chars: number }} StoredPart  text lives in `outputs`, not in claims */
/**
 * A claim as persisted: part texts are replaced by their length; extra fields (e.g. the caps `reservation`) are kept.
 * @typedef {Omit<Claim, 'parts'> & { parts: StoredPart[], reservation?: Reservation }} StoredClaim
 */

const UNSENT = /** @type {const} */ (['planned', 'composing', 'typing', 'sending']);

/** Claims, 14 days: decision history for `why`, never reloaded as live work (C16). */
class ClaimRepo {
  /** @param {Db} db */
  constructor(db) {
    this.db = db;
  }

  /** @param {Claim & { reservation?: Reservation }} claim */
  upsert(claim) {
    /** @type {StoredClaim} */
    const stored = {
      ...claim,
      parts: (claim.parts ?? []).map(({ text, ...p }) => ({ ...p, chars: typeof text === 'string' ? text.length : 0 })),
    };
    this.db.run(
      `INSERT INTO claims(id, persona_id, channel_id, state, reason, created_at, json) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET persona_id = excluded.persona_id, channel_id = excluded.channel_id, state = excluded.state,
         reason = excluded.reason, created_at = excluded.created_at, json = excluded.json`,
      claim.id, claim.personaId, claim.channelId, claim.state, claim.reason ?? null, claim.createdAt, JSON.stringify(stored),
    );
  }

  /** @param {string} id @param {ClaimState} state @param {string|null} [reason] @returns {boolean} */
  setState(id, state, reason = null) {
    return this.db.run(
      `UPDATE claims SET state = ?, reason = ?, json = json_set(json, '$.state', ?, '$.reason', ?) WHERE id = ?`,
      state, reason, state, reason, id,
    ).changes > 0;
  }

  /** @param {string} id @returns {StoredClaim|null} */
  get(id) {
    const r = this.db.get('SELECT json FROM claims WHERE id = ?', id);
    return r ? JSON.parse(r.json) : null;
  }

  /** The claim that sent this Discord message. @param {string} messageId @returns {StoredClaim|null} */
  bySentId(messageId) {
    const r = this.db.get(
      `SELECT c.json FROM claims c, json_each(c.json, '$.sentIds') s WHERE s.value = ? ORDER BY c.created_at DESC LIMIT 1`,
      messageId,
    );
    return r ? JSON.parse(r.json) : null;
  }

  /** @param {readonly ClaimState[]} states @returns {StoredClaim[]} */
  byState(states) {
    return this.db.all('SELECT json FROM claims WHERE state IN (SELECT value FROM json_each(?)) ORDER BY created_at, id', JSON.stringify(states))
      .map((r) => JSON.parse(r.json));
  }

  /**
   * Boot rule C16 / §9.2: every claim that was not sent is cancelled. Returns them (now `cancelled`).
   * At boot, prefer `store.cancelUnsentClaims()`, which also releases their caps reservations correctly.
   * @param {string} [reason]
   * @returns {StoredClaim[]}
   */
  cancelUnsent(reason = 'restart') {
    return this.db.tx(() => {
      const open = this.byState(UNSENT);
      for (const c of open) this.setState(c.id, 'cancelled', reason);
      return open.map((c) => ({ ...c, state: /** @type {ClaimState} */ ('cancelled'), reason }));
    });
  }

  /** @param {number} ts */
  deleteOlderThan(ts) {
    return this.db.run('DELETE FROM claims WHERE created_at < ?', ts).changes;
  }
}

// ───────────────────────────── traces ─────────────────────────────

/**
 * @typedef {object} TraceRow
 * @property {string} id
 * @property {number} ts
 * @property {string|null} channelId
 * @property {string} kind  'tick' | 'late' | 'initiative' | 'reaction' | …
 * @property {any} data
 */

/** Decision traces, 14 days (§8.8). */
class TraceRepo {
  /** @param {Db} db */
  constructor(db) {
    this.db = db;
  }

  /** @param {Row} r @returns {TraceRow} */
  static row(r) {
    return { id: r.id, ts: r.ts, channelId: r.channel_id, kind: r.kind, data: JSON.parse(r.json) };
  }

  /** @param {{ id: string, ts: number, channelId?: string|null, kind: string, data: unknown }} t */
  insert({ id, ts, channelId = null, kind, data }) {
    this.db.run('INSERT OR REPLACE INTO traces(id, ts, channel_id, kind, json) VALUES (?, ?, ?, ?, ?)', id, ts, channelId, kind, JSON.stringify(data));
  }

  /** @param {string} id @returns {TraceRow|null} */
  get(id) {
    const r = this.db.get('SELECT * FROM traces WHERE id = ?', id);
    return r ? TraceRepo.row(r) : null;
  }

  /**
   * Newest first.
   * @param {{ channelId?: string|null, kind?: string|null, sinceTs?: number, limit?: number }} [o]
   * @returns {TraceRow[]}
   */
  recent({ channelId = null, kind = null, sinceTs = 0, limit = 50 } = {}) {
    return this.db.all(
      `SELECT * FROM traces WHERE (:ch IS NULL OR channel_id = :ch) AND (:kind IS NULL OR kind = :kind) AND ts >= :since
       ORDER BY ts DESC, id DESC LIMIT :limit`,
      { ch: channelId, kind, since: sinceTs, limit },
    ).map(TraceRepo.row);
  }

  /** The newest trace whose burst contains this message. @param {string} messageId @returns {TraceRow|null} */
  byMessage(messageId) {
    const r = this.db.get(
      `SELECT t.* FROM traces t, json_each(t.json, '$.burst') b WHERE b.value = ? ORDER BY t.ts DESC LIMIT 1`,
      messageId,
    );
    return r ? TraceRepo.row(r) : null;
  }

  /** @param {number} ts */
  deleteOlderThan(ts) {
    return this.db.run('DELETE FROM traces WHERE ts < ?', ts).changes;
  }
}

// ───────────────────────────── outputs ─────────────────────────────

/**
 * @typedef {object} OutputRow  one sent (or dry-run) message of a persona
 * @property {string} id  Discord message id (dry-run: `<claimId>.<partIdx>`)
 * @property {string} personaId
 * @property {string} channelId
 * @property {number} ts
 * @property {string} text
 * @property {any} score  scoring details (numbers only)
 * @property {string|null} promptHash
 */

/** Persona outputs, 30 days: anti-repeat, tic quotas, drift (§14, §20). */
class OutputRepo {
  /** @param {Db} db */
  constructor(db) {
    this.db = db;
  }

  /** @param {Row} r @returns {OutputRow} */
  static row(r) {
    return {
      id: r.id, personaId: r.persona_id, channelId: r.channel_id, ts: r.ts, text: r.text,
      score: r.score_json === null ? null : JSON.parse(r.score_json), promptHash: r.prompt_hash,
    };
  }

  /** @param {{ id: string, personaId: string, channelId: string, ts: number, text: string, score?: unknown, promptHash?: string|null }} o */
  insert({ id, personaId, channelId, ts, text, score = null, promptHash = null }) {
    this.db.run(
      `INSERT OR REPLACE INTO outputs(id, persona_id, channel_id, ts, text, score_json, prompt_hash) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id, personaId, channelId, ts, text, score === null ? null : JSON.stringify(score), promptHash,
    );
  }

  /** @param {string} id @returns {OutputRow|null} */
  get(id) {
    const r = this.db.get('SELECT * FROM outputs WHERE id = ?', id);
    return r ? OutputRepo.row(r) : null;
  }

  /**
   * A persona's outputs, newest first.
   * @param {string} personaId
   * @param {{ limit?: number, sinceTs?: number, channelId?: string|null }} [o]
   * @returns {OutputRow[]}
   */
  recent(personaId, { limit = 50, sinceTs = 0, channelId = null } = {}) {
    return this.db.all(
      `SELECT * FROM outputs WHERE persona_id = :p AND ts >= :since AND (:ch IS NULL OR channel_id = :ch)
       ORDER BY ts DESC, id DESC LIMIT :limit`,
      { p: personaId, since: sinceTs, ch: channelId, limit },
    ).map(OutputRepo.row);
  }

  /** @param {number} ts */
  deleteOlderThan(ts) {
    return this.db.run('DELETE FROM outputs WHERE ts < ?', ts).changes;
  }
}

// ───────────────────────────── summaries ─────────────────────────────

/**
 * @typedef {object} SummaryRow
 * @property {string} channelId
 * @property {number} uptoSeq  last turn seq covered
 * @property {number} ts
 * @property {any} data  the summary call's JSON (§12)
 * @property {boolean} stale  a message it may cover was deleted (A7.9): the memory package must not inject it, nor
 *   feed it as the "previous summary" of a new call; it regenerates the latest at the next summary job (a new `add`
 *   for the channel replaces it) from the newest non-stale summary, or from the stored turns alone
 */

class SummaryRepo {
  /** @param {Db} db */
  constructor(db) {
    this.db = db;
  }

  /** @param {Row} r @returns {SummaryRow} */
  static row(r) {
    return { channelId: r.channel_id, uptoSeq: r.upto_seq, ts: r.ts, data: JSON.parse(r.json), stale: r.stale === 1 };
  }

  /** @param {{ channelId: string, uptoSeq: number, ts: number, data: unknown }} s */
  add({ channelId, uptoSeq, ts, data }) {
    this.db.run('INSERT OR REPLACE INTO summaries(channel_id, upto_seq, ts, json, stale) VALUES (?, ?, ?, ?, 0)', channelId, uptoSeq, ts, JSON.stringify(data));
  }

  /**
   * A message of the channel was deleted (A7.9): marks stale every summary of the channel that may contain it, i.e.
   * with uptoSeq ≥ its `seq` (all of them when `seq` is unknown: not stored, anchor-only, or quoted by later replies).
   * Summaries chain (each summary call also reads the previous one, §12), so not only the latest: the memory job
   * regenerates from the newest summary that is NOT stale, or from the stored turns alone, never from an older
   * summary that still carries the deleted text.
   * @param {string} channelId @param {number|null} [seq]  the deleted turn's seq, null when not stored
   * @returns {boolean} whether a summary was marked
   */
  markStale(channelId, seq = null) {
    const r = seq !== null && seq > 0
      ? this.db.run('UPDATE summaries SET stale = 1 WHERE channel_id = ? AND upto_seq >= ?', channelId, seq)
      : this.db.run('UPDATE summaries SET stale = 1 WHERE channel_id = ?', channelId);
    return r.changes > 0;
  }

  /** @param {string} channelId @returns {SummaryRow|null} */
  latest(channelId) {
    const r = this.db.get('SELECT * FROM summaries WHERE channel_id = ? ORDER BY upto_seq DESC LIMIT 1', channelId);
    return r ? SummaryRepo.row(r) : null;
  }

  /** Newest first. @param {string} channelId @param {number} [limit] @returns {SummaryRow[]} */
  list(channelId, limit = 10) {
    return this.db.all('SELECT * FROM summaries WHERE channel_id = ? ORDER BY upto_seq DESC LIMIT ?', channelId, limit).map(SummaryRepo.row);
  }

  /** @param {number} ts */
  deleteOlderThan(ts) {
    return this.db.run('DELETE FROM summaries WHERE ts < ?', ts).changes;
  }
}

// ───────────────────────────── facts ─────────────────────────────

/**
 * @typedef {object} Fact  §12
 * @property {number} id
 * @property {string} subject  personId, or personaId for a self-claim
 * @property {string} origin  'chat' (from the conversation) | 'self' (said by the bot)
 * @property {string} category
 * @property {string} text
 * @property {string[]} sourceIds  message ids it was derived from
 * @property {number} conf
 * @property {number} createdAt
 * @property {number} expiresAt
 */
/** @typedef {Omit<Fact, 'id'>} NewFact */

class FactRepo {
  /** @param {Db} db */
  constructor(db) {
    this.db = db;
  }

  /** @param {Row} r @returns {Fact} */
  static row(r) {
    return {
      id: r.id, subject: r.subject, origin: r.origin, category: r.category, text: r.text,
      sourceIds: JSON.parse(r.source_ids), conf: r.conf, createdAt: r.created_at, expiresAt: r.expires_at,
    };
  }

  /** @param {NewFact} f @returns {number} id */
  insert(f) {
    if (!Number.isFinite(f.expiresAt)) throw new Error('facts.insert : expiresAt requis (§12 : chaque fait expire)');
    return this.db.run(
      `INSERT INTO facts(subject, origin, category, text, source_ids, conf, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      f.subject, f.origin, f.category, f.text, JSON.stringify(f.sourceIds ?? []), f.conf, f.createdAt, f.expiresAt,
    ).lastInsertRowid;
  }

  /** @param {number} id @returns {Fact|null} */
  get(id) {
    const r = this.db.get('SELECT * FROM facts WHERE id = ?', id);
    return r ? FactRepo.row(r) : null;
  }

  /**
   * Unexpired facts, best first (conf, then newest).
   * @param {{ now: number, subjects?: string[]|null, origin?: string|null, limit?: number }} o
   * @returns {Fact[]}
   */
  active({ now, subjects = null, origin = null, limit = 50 }) {
    return this.db.all(
      `SELECT * FROM facts WHERE expires_at > :now AND (:origin IS NULL OR origin = :origin)
         AND (:subjects IS NULL OR subject IN (SELECT value FROM json_each(:subjects)))
       ORDER BY conf DESC, created_at DESC, id DESC LIMIT :limit`,
      { now, origin, subjects: subjects ? JSON.stringify(subjects) : null, limit },
    ).map(FactRepo.row);
  }

  /** @param {number} id */
  remove(id) {
    return this.db.run('DELETE FROM facts WHERE id = ?', id).changes > 0;
  }

  /** §12: deleting a source message deletes the facts derived from it. @param {string} messageId @returns {number} */
  deleteBySource(messageId) {
    return this.db.run(
      'DELETE FROM facts WHERE id IN (SELECT f.id FROM facts f, json_each(f.source_ids) s WHERE s.value = ?)',
      messageId,
    ).changes;
  }

  /**
   * `pb forget <personId|all>`. "all" deletes every fact, the bots' own self-claims (origin 'self') included
   * (AMENDMENTS A7.9); a personId deletes the facts about that person only.
   * @param {string} subject @returns {number}
   */
  forget(subject) {
    return subject === 'all'
      ? this.db.run('DELETE FROM facts').changes
      : this.db.run('DELETE FROM facts WHERE subject = ?', subject).changes;
  }

  /** @param {number} now */
  deleteExpired(now) {
    return this.db.run('DELETE FROM facts WHERE expires_at <= ?', now).changes;
  }
}

// ───────────────────────────── counters ─────────────────────────────

/** Rolling-window resolution: counts live in 1-minute buckets, `key = <name>#<bucketStart>`. */
const BUCKET_MS = 60_000;
const MAX_WINDOW_MS = 7 * 86_400_000;

/**
 * @typedef {object} CapSpec
 * @property {string} name  e.g. 'persona:<personaId>', 'channel:<id>', 'server' (no '#')
 * @property {number} limit  max units in any rolling window; 0 blocks everything
 * @property {number} windowMs  between 1 min and 7 days
 */

/**
 * Units taken from some counters, to give back on cancel. Plain JSON: it can be stored in the claim.
 * @typedef {object} Reservation
 * @property {string[]} keys  the bucket rows that were incremented
 * @property {number} amount
 * @property {number} remaining  not released yet
 * @property {number} ts
 */

/** @param {number} now */
const bucketOf = (now) => Math.floor(now / BUCKET_MS) * BUCKET_MS;

/** @param {string} name */
function checkName(name) {
  if (typeof name !== 'string' || !name || name.includes('#')) throw new Error(`compteur : nom invalide « ${name} »`);
}

/** @param {number} amount */
function checkAmount(amount) {
  if (!Number.isInteger(amount) || amount < 1) throw new Error(`compteur : quantité entière ≥ 1 attendue (${amount})`);
}

/** @param {readonly CapSpec[]} specs */
function checkSpecs(specs) {
  const seen = new Set();
  for (const s of specs) {
    checkName(s.name);
    if (seen.has(s.name)) throw new Error(`compteur : « ${s.name} » apparaît deux fois`);
    seen.add(s.name);
    if (!Number.isInteger(s.limit) || s.limit < 0) throw new Error(`compteur ${s.name} : limite entière ≥ 0 attendue`);
    if (!(s.windowMs >= BUCKET_MS && s.windowMs <= MAX_WINDOW_MS)) throw new Error(`compteur ${s.name} : fenêtre hors de [1 min, 7 j]`);
  }
}

/**
 * Rolling-window counters and the caps of §8.6 (12/h per persona, 30/h per channel, 60/h server…), reserved at plan
 * time and released on cancel. A window counts every bucket that overlaps it, so it can over-count by up to one
 * minute at its far edge but never under-counts: a cap is never exceeded over any rolling window.
 */
class CounterRepo {
  /** @param {Db} db */
  constructor(db) {
    this.db = db;
  }

  /** Units in the rolling window ending at `now`. @param {string} name @param {number} windowMs @param {number} now */
  count(name, windowMs, now) {
    checkName(name);
    return Number(this.db.get(
      'SELECT coalesce(sum(value), 0) AS n FROM counters WHERE key > ? AND key < ? AND window_start > ?',
      `${name}#`, `${name}$`, now - windowMs - BUCKET_MS,
    )?.n ?? 0);
  }

  /** Unconditional increment (counters that are not caps). @param {string} name @param {number} amount @param {number} now */
  add(name, amount, now) {
    checkName(name);
    checkAmount(amount);
    const b = bucketOf(now);
    this._inc(`${name}#${b}`, b, amount);
  }

  /**
   * The first counter that `amount` more units would overflow, or null. Read-only (the turn-taking gate).
   * @param {readonly CapSpec[]} specs @param {number} now @param {number} [amount]
   * @returns {string|null}
   */
  check(specs, now, amount = 1) {
    checkSpecs(specs);
    checkAmount(amount);
    for (const s of specs) {
      if (this.count(s.name, s.windowMs, now) + amount > s.limit) return s.name;
    }
    return null;
  }

  /**
   * All-or-nothing: takes `amount` units on every counter, or none if one of them would overflow.
   * @param {readonly CapSpec[]} specs @param {number} now @param {number} [amount]
   * @returns {{ reservation: Reservation|null, blocked: string|null }}
   */
  reserve(specs, now, amount = 1) {
    return this.db.tx(() => {
      const blocked = this.check(specs, now, amount);
      if (blocked) return { reservation: null, blocked };
      const b = bucketOf(now);
      const keys = specs.map((s) => `${s.name}#${b}`);
      for (const k of keys) this._inc(k, b, amount);
      return { reservation: { keys, amount, remaining: amount, ts: now }, blocked: null };
    });
  }

  /**
   * Gives back units of a reservation (all that remain by default), in the buckets they were taken from.
   * Updates `reservation.remaining`, so releasing twice gives back nothing the second time.
   * @param {Reservation} reservation @param {number} [amount]
   * @returns {number} units released
   */
  release(reservation, amount = reservation.remaining) {
    const n = Math.min(Math.max(0, Math.floor(amount)), reservation.remaining);
    if (!(n > 0)) return 0; // also NaN from a malformed stored reservation: max(0, value - NULL) would break NOT NULL
    this.db.tx(() => {
      for (const k of reservation.keys) this.db.run('UPDATE counters SET value = max(0, value - ?) WHERE key = ?', n, k);
    });
    reservation.remaining -= n;
    return n;
  }

  /** @param {string} key @param {number} bucket @param {number} amount */
  _inc(key, bucket, amount) {
    this.db.run(
      'INSERT INTO counters(key, window_start, value) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = value + excluded.value',
      key, bucket, amount,
    );
  }

  /** @param {number} ts */
  deleteOlderThan(ts) {
    return this.db.run('DELETE FROM counters WHERE window_start < ?', ts).changes;
  }
}

// ───────────────────────────── llm_calls ─────────────────────────────

/**
 * One provider call (or cache hit), for cost and the budget ladder (§13.2). The LLM client's `UsageRecord`
 * (src/llm/types.js) is a superset: `onUsage: (rec) => store.llmCalls.insert(rec)`.
 * @typedef {object} LlmCall
 * @property {number} ts
 * @property {string} purpose
 * @property {string} model
 * @property {number} inTok
 * @property {number} outTok
 * @property {number} [cachedTok]  usage.prompt_tokens_details.cached_tokens (A1)
 * @property {number} usd
 * @property {number} ms
 * @property {string} status  'ok' | 'cache' | an error kind (counted as an error in `summary`)
 * @property {boolean} [cacheHit]
 * @property {string|null} [promptHash]
 */

class LlmCallRepo {
  /** @param {Db} db */
  constructor(db) {
    this.db = db;
  }

  /** @param {LlmCall} c */
  insert(c) {
    this.db.run(
      `INSERT INTO llm_calls(ts, purpose, model, in_tok, out_tok, cached_tok, usd, ms, status, cache_hit, prompt_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      c.ts, c.purpose, c.model, c.inTok, c.outTok, c.cachedTok ?? 0, c.usd, c.ms, c.status, bit(Boolean(c.cacheHit)), c.promptHash ?? null,
    );
  }

  /** Spend since `ts` (the client passes the start of the local day). @param {number} ts */
  usdSince(ts) {
    return Number(this.db.get('SELECT coalesce(sum(usd), 0) AS usd FROM llm_calls WHERE ts >= ?', ts)?.usd ?? 0);
  }

  /**
   * Totals per purpose and model since `ts`.
   * @param {number} ts
   * @returns {{ purpose: string, model: string, calls: number, inTok: number, outTok: number, cachedTok: number, usd: number, errors: number, cacheHits: number }[]}
   */
  summary(ts) {
    return this.db.all(
      `SELECT purpose, model, count(*) AS calls, sum(in_tok) AS inTok, sum(out_tok) AS outTok, sum(cached_tok) AS cachedTok,
         sum(usd) AS usd, sum(status NOT IN ('ok', 'cache')) AS errors, sum(cache_hit) AS cacheHits
       FROM llm_calls WHERE ts >= ? GROUP BY purpose, model ORDER BY usd DESC, purpose, model`,
      ts,
    ).map((r) => ({
      purpose: r.purpose, model: r.model, calls: r.calls, inTok: r.inTok, outTok: r.outTok, cachedTok: r.cachedTok,
      usd: r.usd, errors: r.errors, cacheHits: r.cacheHits,
    }));
  }

  /** @param {number} ts */
  deleteOlderThan(ts) {
    return this.db.run('DELETE FROM llm_calls WHERE ts < ?', ts).changes;
  }
}

// ───────────────────────────── mutes ─────────────────────────────

/**
 * Mute scope names (§5, §17.7): 'all', 'persona:<id>', 'channel:<id>', 'persona:<id>|channel:<id>'.
 * Other scopes (e.g. 'distress|channel:<id>') are free-form and read with `mutes.until`.
 * @param {{ personaId?: string|null, channelId?: string|null }} o
 */
function muteScope({ personaId = null, channelId = null }) {
  if (personaId && channelId) return `persona:${personaId}|channel:${channelId}`;
  if (personaId) return `persona:${personaId}`;
  if (channelId) return `channel:${channelId}`;
  return 'all';
}

class MuteRepo {
  /** @param {Db} db */
  constructor(db) {
    this.db = db;
  }

  /** Mutes until `until`; an existing longer mute is kept. @param {string} scope @param {number} until @returns {number} effective until */
  set(scope, until) {
    this.db.run('INSERT INTO mutes(scope, until) VALUES (?, ?) ON CONFLICT(scope) DO UPDATE SET until = max(until, excluded.until)', scope, until);
    return Number(this.db.get('SELECT until FROM mutes WHERE scope = ?', scope)?.until);
  }

  /** @param {string} scope @returns {boolean} */
  clear(scope) {
    return this.db.run('DELETE FROM mutes WHERE scope = ?', scope).changes > 0;
  }

  /** End of an active mute, or null. @param {string} scope @param {number} now @returns {number|null} */
  until(scope, now) {
    const r = this.db.get('SELECT until FROM mutes WHERE scope = ? AND until > ?', scope, now);
    return r ? r.until : null;
  }

  /**
   * The longest active mute that applies to this persona and/or channel ('all', the channel, the persona, both).
   * @param {{ personaId?: string|null, channelId?: string|null }} target @param {number} now
   * @returns {{ scope: string, until: number }|null}
   */
  isMuted({ personaId = null, channelId = null }, now) {
    const scopes = ['all'];
    if (channelId) scopes.push(muteScope({ channelId }));
    if (personaId) scopes.push(muteScope({ personaId }));
    if (personaId && channelId) scopes.push(muteScope({ personaId, channelId }));
    const r = this.db.get(
      'SELECT scope, until FROM mutes WHERE scope IN (SELECT value FROM json_each(?)) AND until > ? ORDER BY until DESC LIMIT 1',
      JSON.stringify(scopes), now,
    );
    return r ? { scope: r.scope, until: r.until } : null;
  }

  /** @param {number} now @returns {{ scope: string, until: number }[]} */
  active(now) {
    return this.db.all('SELECT scope, until FROM mutes WHERE until > ? ORDER BY scope', now).map((r) => ({ scope: r.scope, until: r.until }));
  }

  /** @param {number} now */
  deleteExpired(now) {
    return this.db.run('DELETE FROM mutes WHERE until <= ?', now).changes;
  }
}

// ───────────────────────────── kv ─────────────────────────────

/** Small JSON values (budget level announced, genLead window, mode overrides, retention day…). */
class KvRepo {
  /** @param {Db} db */
  constructor(db) {
    this.db = db;
  }

  /**
   * @template T
   * @param {string} k @param {T} fallback
   * @returns {T}
   */
  get(k, fallback) {
    const r = this.db.get('SELECT v FROM kv WHERE k = ?', k);
    return r ? JSON.parse(r.v) : fallback;
  }

  /** @param {string} k @param {unknown} v */
  set(k, v) {
    if (v === undefined) throw new Error(`kv.set(${k}) : undefined n’est pas stockable`);
    this.db.run('INSERT INTO kv(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, JSON.stringify(v));
  }

  /** @param {string} k */
  delete(k) {
    return this.db.run('DELETE FROM kv WHERE k = ?', k).changes > 0;
  }
}

// ───────────────────────────── store ─────────────────────────────

/**
 * The runtime store handed to the LLM client, the director, memory and admin (`app.store()` in src/main.js).
 * Created by `openDb(file)` or `openMemoryStore()` in ./db.js.
 */
class Store {
  /** @param {Db} db */
  constructor(db) {
    this.db = db;
    this.turns = new TurnRepo(db);
    this.channels = new ChannelRepo(db);
    this.claims = new ClaimRepo(db);
    this.traces = new TraceRepo(db);
    this.outputs = new OutputRepo(db);
    this.summaries = new SummaryRepo(db);
    this.facts = new FactRepo(db);
    this.counters = new CounterRepo(db);
    this.llmCalls = new LlmCallRepo(db);
    this.mutes = new MuteRepo(db);
    this.kv = new KvRepo(db);
  }

  /** @returns {boolean} */
  ping() {
    return this.db.ping();
  }

  /**
   * Boot rule C16 with its caps bookkeeping, in one transaction: cancels every unsent claim and gives back the units
   * its parts did not use. Sent parts keep their unit (one per `sentIds` entry, at most what the claim reserved — G14:
   * one unit per claim, so a reply that posted keeps its one unit): a claim interrupted mid-burst must not reopen room
   * for messages that were really posted. Returns the cancelled claims.
   * @param {string} [reason]
   * @returns {StoredClaim[]}
   */
  cancelUnsentClaims(reason = 'restart') {
    return this.db.tx(() => {
      const claims = this.claims.cancelUnsent(reason);
      for (const c of claims) {
        const r = c.reservation;
        if (r && Array.isArray(r.keys)) this.counters.release(r, r.remaining - (c.sentIds?.length ?? 0));
      }
      return claims;
    });
  }

  /**
   * A Discord message was deleted (§5, C14, A7.9): its row becomes a text-free tombstone, the reply excerpts quoting
   * it are blanked, the facts derived from it are dropped, and the channel's summaries that may contain it are marked
   * stale (the latest is regenerated at the next summary job). core/transcript.js's TranscriptStore routes every
   * `markDeleted` here when it is given this Store, so callers need not call it again (a second call is harmless).
   * @param {string} messageId @param {string|null} [channelId]
   */
  purgeMessage(messageId, channelId = null) {
    return this.db.tx(() => {
      const stored = this.turns.get(messageId);
      const ch = stored?.turn.channelId ?? channelId;
      const seq = stored && !stored.anchorOnly ? stored.turn.seq : null;
      return {
        turn: this.turns.markDeleted(messageId, channelId),
        facts: this.facts.deleteBySource(messageId),
        summaryStale: ch ? this.summaries.markStale(ch, seq) : false,
      };
    });
  }

  close() {
    this.db.close();
  }
}

module.exports = {
  MIGRATIONS, Store, TurnRepo, ChannelRepo, ClaimRepo, TraceRepo, OutputRepo, SummaryRepo, FactRepo, CounterRepo,
  LlmCallRepo, MuteRepo, KvRepo, muteScope, tombstone, idGreater, BUCKET_MS, MAX_WINDOW_MS,
};

'use strict';
/**
 * Shared transcript (SPEC §6.1, §4). One ChannelTranscript per channel id (a thread is its own channel):
 * a RAM ring of the newest turns with a per-channel monotonic `seq`, edits / deletes / reactions, the
 * "undecided" marker the Director builds bursts from, and write-through to the store's `turns` table.
 *
 * - `upsert` tells a real edit (raw content changed) from an `embedOnly` update (Discord resolving a link
 *   embed later): the latter refreshes text and media silently.
 * - A deleted turn keeps an empty shell in RAM (staleness rules need `deleted`), is purged from the store at
 *   once (C14: a text-free tombstone, never resurrected), and its text is also removed from the reply excerpts that
 *   quoted it. Given the whole Store, the same delete also drops the facts derived from it and marks the summaries
 *   that may contain it stale (A7.9, Store.purgeMessage).
 * - `seq` restarts from the store's `maxSeq(channelId)` at load (A7.10), so it survives retention and restarts.
 * - Turns returned by these methods are the stored objects: callers treat them as read-only.
 */
const { estimateTokens, isRenderable } = require('./render');
const { nullLogger } = require('../obs/log');

/** @typedef {import('../types').Turn} Turn */
/** @typedef {import('../types').Logger} Logger */

/**
 * Persistence port over the `turns` table (implemented by src/store/repos.js TurnRepo; an in-memory fake in tests).
 * Synchronous like node:sqlite. A write that throws is kept and retried by flush().
 * @typedef {object} TurnRepo
 * @property {(turn: Turn, o?: { anchorOnly?: boolean }) => unknown} upsert  insert or replace by id; ignored for a
 *   deleted message (its tombstone stays: no resurrection)
 * @property {(id: string, channelId?: string) => unknown} purge  a message was deleted (AMENDMENTS A7.9): its row
 *   becomes a text-free tombstone (ids, author, times and seq kept; text, media, mentions and reactions wiped), the
 *   reply excerpts quoting it are blanked, and any later upsert of that id (late edit, re-fetch) is ignored, so the
 *   text can never come back. Deleting a row outright would let a late edit resurrect it.
 * @property {(channelId: string, o: { limit: number, sinceTs: number }) => Turn[]} recent
 *   the newest `limit` live (non-deleted) non-anchor turns of the channel with ts ≥ sinceTs, in ascending seq
 * @property {(channelId: string) => number} [maxSeq]  highest seq the channel ever had (deleted or expired
 *   turns included, kept by retention as a floor), read at load so that seq never goes back after a restart, even
 *   when every turn of a quiet channel has aged out (A7.10)
 */

/**
 * Optional port: the channel's last seen message id, from which the gateway fills the gap at the next boot (§6.1).
 * @typedef {object} LastSeenRepo
 * @property {(channelId: string, messageId: string) => unknown} setLastSeen  only moves forward
 */

/**
 * @typedef {object} TranscriptCfg  GlobalConfig.transcript
 * @property {number} ramPerChannel
 * @property {number} keepDays
 * @property {number} promptTurns
 * @property {number} promptTokens
 */

/** @typedef {'new'|'edit'|'embedOnly'|null} TurnChange */

const DEFAULT_CFG = /** @type {TranscriptCfg} */ ({ ramPerChannel: 300, keepDays: 30, promptTurns: 40, promptTokens: 1400 });
const DEFAULT_CONV_GAP_MIN = 30;
const MAX_ANCHORS = 200;
/** Tokens of a line's "[21:17] Prénom : " prefix, for the window's estimate (render() then fits exactly). */
const LINE_OVERHEAD_TOKENS = 6;
/** render()'s default per-message cut (§6.2 "> 300 chars → …"). */
const RENDER_MAX_CHARS = 300;
const DAY_MS = 86_400_000;

/** @param {Turn} t @returns {Turn} a copy whose arrays the transcript may mutate */
function cloneTurn(t) {
  return {
    ...t,
    author: { ...t.author },
    replyTo: t.replyTo ? { ...t.replyTo } : null,
    mentions: { userIds: [...t.mentions.userIds], roleIds: [...t.mentions.roleIds], everyone: t.mentions.everyone },
    media: t.media.map((m) => ({ ...m })),
    reactions: t.reactions.map((r) => ({ ...r, userIds: [...r.userIds] })),
  };
}

/** @param {Turn} t */
function isHumanTurn(t) {
  return t.author.kind === 'human' || t.teacherForced === true;
}

/** @param {Turn['media']} a @param {Turn['media']} b */
function sameMedia(a, b) {
  return a.length === b.length && a.every((m, i) => m.kind === b[i].kind && m.label === b[i].label);
}

/** Discord snowflakes compare by length, then lexically. @param {string} a @param {string} b */
function compareIds(a, b) {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

/** @param {Turn} a @param {Turn} b */
function byTsThenId(a, b) {
  return a.ts - b.ts || compareIds(a.id, b.id);
}

/**
 * @typedef {object} StorePorts  what TranscriptStore reads from the store (src/store/repos.js Store, or a fake)
 * @property {TurnRepo|null} [turns]
 * @property {LastSeenRepo|null} [channels]
 * @property {(id: string, channelId: string|null) => unknown} [purgeMessage]  the store's full delete (A7.9): tombstone,
 *   facts derived from the message, stale summaries
 */

/**
 * The transcript's persistence port: the store's `turns`, except that a delete goes through `purgeMessage` when the
 * store has it, so that every delete path drops the derived facts and marks the summaries stale (§5, §12, A7.9),
 * not only the paths that remember to call the store themselves.
 * @param {StorePorts|null} store
 * @returns {TurnRepo|null}
 */
function turnPort(store) {
  const turns = store?.turns ?? null;
  const purgeMessage = store?.purgeMessage;
  if (!turns || typeof purgeMessage !== 'function') return turns;
  const maxSeq = turns.maxSeq;
  return {
    upsert: (turn, o) => turns.upsert(turn, o),
    purge: (id, channelId) => purgeMessage.call(store, id, channelId ?? null),
    recent: (channelId, o) => turns.recent(channelId, o),
    ...(typeof maxSeq === 'function' ? { maxSeq: (/** @type {string} */ channelId) => maxSeq.call(turns, channelId) } : {}),
  };
}

class ChannelTranscript {
  /**
   * @param {{
   *   channelId: string, cfg?: Partial<TranscriptCfg>, repo?: TurnRepo|null, seen?: LastSeenRepo|null,
   *   convGapMs?: number, log?: Logger,
   * }} o
   */
  constructor({ channelId, cfg = {}, repo = null, seen = null, convGapMs = DEFAULT_CONV_GAP_MIN * 60_000, log = nullLogger }) {
    this.channelId = channelId;
    this.cfg = { ...DEFAULT_CFG, ...cfg };
    this.repo = repo;
    this.seen = seen;
    this.convGapMs = convGapMs;
    this.log = log;
    /** @type {Turn[]} ascending seq */
    this.ring = [];
    /** @type {Map<string, Turn>} */
    this.byId = new Map();
    /** @type {Map<string, Turn>} reply targets older than the ring (§6.1 anchorOnly) */
    this.anchors = new Map();
    this.lastSeq = 0;
    this.decidedSeq = 0;
    /** @type {number|null} */
    this.lastHuman = null;
    /** @type {Map<string, { turn: Turn, anchorOnly: boolean }>} */
    this.dirty = new Map();
    /** @type {Set<string>} */
    this.purges = new Set();
  }

  /** Last assigned seq. */
  get version() {
    return this.lastSeq;
  }

  /** UTC ms of the newest human (or teacher-forced) turn, null if none. */
  get lastHumanTs() {
    return this.lastHuman;
  }

  /** Id of the newest turn (the gateway's `after` for gap filling), null if empty. */
  get newestId() {
    return this.ring.length ? this.ring[this.ring.length - 1].id : null;
  }

  /** @param {string} id */
  has(id) {
    return this.byId.has(id);
  }

  /** @param {string} id @returns {Turn|undefined} ring turn or cached reply anchor */
  get(id) {
    return this.byId.get(id) ?? this.anchors.get(id);
  }

  /** Every turn in RAM, deleted shells included, ascending seq. */
  turns() {
    return [...this.ring];
  }

  /**
   * Turns read back from the store (ascending seq): they are already decided.
   * @param {readonly Turn[]} turns
   * @param {number} [maxSeq] highest seq ever stored for the channel (deleted or expired turns included)
   */
  load(turns, maxSeq = 0) {
    this.lastSeq = Math.max(this.lastSeq, maxSeq);
    for (const turn of [...turns].sort((a, b) => a.seq - b.seq)) {
      if (this.byId.has(turn.id)) continue;
      const t = cloneTurn(turn);
      this.ring.push(t);
      this.byId.set(t.id, t);
      this.lastSeq = Math.max(this.lastSeq, t.seq);
      if (isHumanTurn(t)) this.lastHuman = Math.max(this.lastHuman ?? -Infinity, t.ts);
    }
    this.evict();
    this.decidedSeq = this.lastSeq;
  }

  /**
   * @param {Turn} turn a normalized turn (its seq is ignored)
   * @param {{ update?: boolean }} [o] update: the turn comes from an edit / embed update event (CoreEvent
   *   'edit'): a message that is not in RAM is then never inserted as a new turn (it would get a fresh seq and
   *   land in the next burst although it may be hours old).
   * @returns {{ turn: Turn, change: TurnChange }} change null: nothing to do (unchanged, deleted, unknown update,
   *   or too old)
   */
  upsert(turn, o = {}) {
    const cur = this.byId.get(turn.id);
    if (cur) return { turn: cur, change: this.update(cur, turn, false) };
    const anchor = this.anchors.get(turn.id);
    if (anchor) {
      this.update(anchor, turn, false);
      return { turn: anchor, change: null };
    }
    if (o.update) return { turn, change: null };
    const oldest = this.ring[0];
    // Older than everything in RAM: an edit event for an evicted message, not a new turn.
    if (oldest && turn.ts < oldest.ts) return { turn, change: null };
    return { turn: this.insert(turn), change: 'new' };
  }

  /** @param {Turn} turn @returns {Turn} */
  insert(turn) {
    const t = cloneTurn(turn);
    t.seq = ++this.lastSeq;
    this.ring.push(t);
    this.byId.set(t.id, t);
    if (isHumanTurn(t)) this.lastHuman = Math.max(this.lastHuman ?? -Infinity, t.ts);
    this.persist(t);
    if (this.seen) {
      try {
        this.seen.setLastSeen(this.channelId, t.id);
      } catch (e) {
        this.log.warn('lastSeenId non enregistré', { channel: this.channelId, error: e instanceof Error ? e.name : 'erreur' });
      }
    }
    this.evict();
    return t;
  }

  /**
   * @param {Turn} cur stored turn
   * @param {Turn} next incoming version
   * @param {boolean} takeReactions the incoming reactions are authoritative (bootstrap re-fetch)
   * @returns {TurnChange}
   */
  update(cur, next, takeReactions) {
    if (cur.deleted) return null;
    /** @type {TurnChange} */
    let change = null;
    const visible = next.text !== cur.text || !sameMedia(next.media, cur.media);
    // Discord moves editedTs only on a user edit, never when it resolves an embed: removing an attachment
    // leaves the content as is but is still an edit.
    const userEdit = next.editedTs !== null && next.editedTs !== cur.editedTs;
    if (next.textRaw !== cur.textRaw || (visible && userEdit)) {
      cur.textRaw = next.textRaw;
      cur.text = next.text;
      cur.media = next.media.map((m) => ({ ...m }));
      cur.mentions = { userIds: [...next.mentions.userIds], roleIds: [...next.mentions.roleIds], everyone: next.mentions.everyone };
      cur.editedTs = next.editedTs ?? cur.editedTs;
      cur.isCommand = next.isCommand;
      change = 'edit';
    } else if (visible) {
      cur.text = next.text;
      cur.media = next.media.map((m) => ({ ...m }));
      change = 'embedOnly';
    }
    let touched = change !== null;
    if (takeReactions && JSON.stringify(next.reactions) !== JSON.stringify(cur.reactions)) {
      cur.reactions = next.reactions.map((r) => ({ ...r, userIds: [...r.userIds] }));
      touched = true;
    }
    if (touched) this.persist(cur, cur.seq === 0 && this.anchors.has(cur.id));
    return change;
  }

  /**
   * Marks a message deleted: empties it in RAM, purges it from the store and from the excerpts quoting it.
   * @param {string} id
   * @returns {Turn|null} the deleted shell, or null if the turn was not in RAM (its row is purged anyway)
   */
  markDeleted(id) {
    const t = this.get(id);
    this.purge(id);
    if (t && !t.deleted) {
      t.deleted = true;
      t.textRaw = '';
      t.text = '';
      t.media = [];
      t.reactions = [];
      t.mentions = { userIds: [], roleIds: [], everyone: false };
      if (t.replyTo) t.replyTo = { ...t.replyTo, excerpt: '' };
      this.anchors.delete(id);
    }
    // Also when the deleted message has left RAM: replies still quote it, and render falls back on the excerpt.
    for (const o of [...this.ring, ...this.anchors.values()]) {
      if (o.replyTo?.id === id && o.replyTo.excerpt) {
        o.replyTo = { ...o.replyTo, excerpt: '' };
        if (!o.deleted) this.persist(o, o.seq === 0 && this.anchors.has(o.id));
      }
    }
    return t ?? null;
  }

  /**
   * @param {string} id message id
   * @param {string} key unicode emoji or ":name:"
   * @param {string} userId
   * @param {boolean} add
   * @returns {boolean} whether anything changed
   */
  applyReaction(id, key, userId, add) {
    const t = this.byId.get(id);
    if (!t || t.deleted) return false;
    let r = t.reactions.find((x) => x.key === key);
    if (add) {
      if (!r) {
        r = { key, count: 0, userIds: [] };
        t.reactions.push(r);
      }
      if (r.userIds.includes(userId)) return false;
      r.userIds.push(userId);
      r.count++;
    } else {
      if (!r) return false;
      const i = r.userIds.indexOf(userId);
      if (i >= 0) r.userIds.splice(i, 1);
      else if (r.count <= r.userIds.length) return false; // every counted user is known, and it is not this one
      r.count = Math.max(0, r.count - 1);
      if (r.count === 0) t.reactions = t.reactions.filter((x) => x !== r);
    }
    this.persist(t);
    return true;
  }

  /**
   * Caches an old reply target fetched once (§6.1): reachable by get(), never in the window or a burst.
   * @param {Turn} turn
   */
  addAnchor(turn) {
    if (this.byId.has(turn.id) || this.anchors.has(turn.id)) return;
    const t = cloneTurn(turn);
    t.seq = 0;
    this.anchors.set(t.id, t);
    if (this.anchors.size > MAX_ANCHORS) this.anchors.delete(/** @type {string} */ (this.anchors.keys().next().value));
    this.persist(t, true);
  }

  /** Live turns after `seq` (deleted ones excluded), ascending. @param {number} seq */
  since(seq) {
    return this.ring.filter((t) => t.seq > seq && !t.deleted);
  }

  /** Live turns not yet handled by a tick (deleted ones excluded), ascending. */
  undecided() {
    return this.since(this.decidedSeq);
  }

  /** @param {number} uptoSeq */
  markDecided(uptoSeq) {
    this.decidedSeq = Math.max(this.decidedSeq, Math.min(uptoSeq, this.lastSeq));
  }

  /**
   * Prompt window candidates (§6.3): the newest renderable turns within maxTurns and an estimate of
   * maxTokens, plus the pinned turns wherever they are (ring or anchors). render() then fits exactly.
   * @param {{ maxTurns?: number, maxTokens?: number, pinIds?: Iterable<string> }} [o]
   * @returns {Turn[]} ascending seq (anchors first)
   */
  window({ maxTurns = this.cfg.promptTurns, maxTokens = this.cfg.promptTokens, pinIds = [] } = {}) {
    const vis = this.ring.filter(isRenderable);
    /** @type {Turn[]} */
    const out = [];
    let tokens = 0;
    for (let i = vis.length - 1; i >= 0 && out.length < maxTurns; i--) {
      // render() shows at most RENDER_MAX_CHARS of a message: a long one must not push the others out
      const cost = estimateTokens(vis[i].text.slice(0, RENDER_MAX_CHARS + 1)) + LINE_OVERHEAD_TOKENS;
      if (out.length && tokens + cost > maxTokens) break;
      out.push(vis[i]);
      tokens += cost;
    }
    const ids = new Set(out.map((t) => t.id));
    for (const id of pinIds) {
      const t = this.get(id);
      if (t && !ids.has(id) && isRenderable(t)) {
        out.push(t);
        ids.add(id);
      }
    }
    return out.sort((a, b) => a.seq - b.seq || a.ts - b.ts);
  }

  /**
   * Conversation id at an instant: conversations split on gaps > convGap; the id is the seq of the
   * conversation's first turn, so it is stable while the conversation lasts. After a gap longer than
   * convGap, `ts` belongs to the conversation the next turn will open (seq of that turn).
   * @param {number} ts
   * @returns {number}
   */
  convIdAt(ts) {
    let i = -1;
    for (let k = this.ring.length - 1; k >= 0; k--) {
      if (this.ring[k].ts <= ts) {
        i = k;
        break;
      }
    }
    if (i < 0) return this.ring.length ? this.ring[0].seq : this.lastSeq + 1;
    if (ts - this.ring[i].ts > this.convGapMs) return this.ring[i].seq + 1;
    while (i > 0 && this.ring[i].ts - this.ring[i - 1].ts <= this.convGapMs) i--;
    return this.ring[i].seq;
  }

  /** Retries failed writes. @returns {number} rows written or purged */
  flush() {
    if (!this.repo) return 0;
    let n = 0;
    for (const id of [...this.purges]) if (this.purge(id)) n++;
    for (const { turn, anchorOnly } of [...this.dirty.values()]) if (this.persist(turn, anchorOnly)) n++;
    return n;
  }

  evict() {
    while (this.ring.length > this.cfg.ramPerChannel) {
      const old = /** @type {Turn} */ (this.ring.shift());
      this.byId.delete(old.id);
    }
  }

  /** @param {Turn} t @param {boolean} [anchorOnly] @returns {boolean} written */
  persist(t, anchorOnly = false) {
    if (!this.repo) return false;
    try {
      this.repo.upsert(t, anchorOnly ? { anchorOnly: true } : undefined);
      this.dirty.delete(t.id);
      return true;
    } catch (e) {
      this.dirty.set(t.id, { turn: t, anchorOnly });
      this.log.warn('écriture du transcript échouée, réessai au prochain flush', { channel: this.channelId, error: e instanceof Error ? e.name : 'erreur' });
      return false;
    }
  }

  /** @param {string} id @returns {boolean} purged */
  purge(id) {
    if (!this.repo) return false;
    this.dirty.delete(id);
    try {
      this.repo.purge(id, this.channelId);
      this.purges.delete(id);
      return true;
    } catch (e) {
      this.purges.add(id);
      this.log.warn('purge du transcript échouée, réessai au prochain flush', { channel: this.channelId, error: e instanceof Error ? e.name : 'erreur' });
      return false;
    }
  }
}

class TranscriptStore {
  /**
   * @param {{
   *   store?: StorePorts|null,
   *   cfg?: Partial<TranscriptCfg>,
   *   now?: () => number,
   *   convGapMin?: (channelId: string) => number|undefined,
   *   log?: Logger,
   * }} [o]
   *   store: the store's repositories (`store.turns`, optionally `store.channels` for lastSeenId), or the whole Store,
   *     whose `purgeMessage` then handles deletes (see turnPort); null keeps everything in RAM (sim, tests).
   *   now: the injected clock's now(), to load only turns younger than keepDays.
   *   convGapMin: per-channel conversation gap (stats/_global.json convGapMinByChannel), default 30 min.
   */
  constructor({ store = null, cfg = {}, now, convGapMin, log = nullLogger } = {}) {
    this.repo = turnPort(store);
    this.seen = store?.channels ?? null;
    this.cfg = { ...DEFAULT_CFG, ...cfg };
    this.now = now;
    this.convGapMin = convGapMin;
    this.log = log;
    /** @type {Map<string, ChannelTranscript>} */
    this.channels = new Map();
  }

  /**
   * The channel's transcript, created on first use and filled from the store.
   * @param {string} channelId
   * @returns {ChannelTranscript}
   */
  get(channelId) {
    let tr = this.channels.get(channelId);
    if (!tr) {
      const gapMin = this.convGapMin?.(channelId) ?? DEFAULT_CONV_GAP_MIN;
      tr = new ChannelTranscript({ channelId, cfg: this.cfg, repo: this.repo, seen: this.seen, convGapMs: gapMin * 60_000, log: this.log });
      if (this.repo) {
        const sinceTs = this.now ? this.now() - this.cfg.keepDays * DAY_MS : 0;
        tr.load(this.repo.recent(channelId, { limit: this.cfg.ramPerChannel, sinceTs }), this.repo.maxSeq?.(channelId) ?? 0);
      }
      this.channels.set(channelId, tr);
    }
    return tr;
  }

  /** @param {string} channelId */
  has(channelId) {
    return this.channels.has(channelId);
  }

  /** @returns {string[]} */
  channelIds() {
    return [...this.channels.keys()];
  }

  /**
   * Merges the history fetched at `ready` (§6.1) after the persisted turns. The fetched turns are marked
   * decided: bootstrapped turns never tick (the Director handles the "unanswered ping < 5 min" exception from
   * `added`). If live turns were already waiting for a tick (events received before this merge), they keep
   * it, and fetched turns newer than them join their burst (they arrived during the fetch). Known turns are
   * refreshed (edits while offline, reactions); unknown turns older than the newest known one are skipped,
   * since they cannot be given a seq in order: the gateway should merge history before live events.
   * @param {string} channelId
   * @param {readonly Turn[]} turns
   * @returns {Promise<{ added: Turn[], updated: number, skipped: number }>}
   */
  async bootstrap(channelId, turns) {
    const tr = this.get(channelId);
    // Live turns that arrived before this merge keep their tick (only the fetched history is marked decided).
    const pending = tr.undecided();
    const newestTs = tr.ring.length ? tr.ring[tr.ring.length - 1].ts : -Infinity;
    /** @type {Turn[]} */
    const added = [];
    let updated = 0;
    let skipped = 0;
    for (const t of [...turns].sort(byTsThenId)) {
      const cur = tr.byId.get(t.id);
      if (cur) {
        const before = JSON.stringify(cur.reactions);
        if (tr.update(cur, t, true) !== null || JSON.stringify(cur.reactions) !== before) updated++;
      } else if (t.ts < newestTs) {
        skipped++;
      } else {
        added.push(tr.insert(t));
      }
    }
    tr.markDecided(pending.length ? pending[0].seq - 1 : tr.version);
    return { added, updated, skipped };
  }

  /** Retries every failed write. @returns {number} */
  flush() {
    let n = 0;
    for (const tr of this.channels.values()) n += tr.flush();
    return n;
  }
}

module.exports = { ChannelTranscript, TranscriptStore, compareIds, byTsThenId };

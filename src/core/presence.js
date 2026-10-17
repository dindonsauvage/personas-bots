'use strict';
/**
 * Presence (SPEC §4, §8.7, C5): who posted or typed where and when, live.
 * - `engaged(p)`: persona p's bot posted anywhere in the guild ≤ engagedMin ago (§8.1 feature 7, live: P's bot);
 * - `twinState(p, ch)`: HERE / ELSEWHERE / AWAY from the human twin's own posts and typing (§8.7);
 * - `status(p)`: the Discord status the bot shows (online / idle / invisible), from `engaged` and the twin's measured
 *   online probability at this hour of the week. Presence is never a hazard multiplier (C5): it drives the status,
 *   reactions, initiative and the "people answer when pinged" floor of §8.4 only;
 * - `activityView()`: the ActivityView of features.compute, keyed by personaId (the bot's posts).
 *
 * Who counts as what: a persona message is its bot's post (a sim teacher-forced turn too: it counts as self, §22.1);
 * a human message is its person's post. A teacher-forced turn is never the twin's post (shadow treats the twin as
 * AWAY). Pure: times are passed in, nothing is read from a clock.
 */
const { hourOfWeek } = require('./features');

/** @typedef {import('../types').Turn} Turn */
/** @typedef {import('../types').PersonaId} PersonaId */
/** @typedef {import('../types').PersonId} PersonId */
/** @typedef {import('../types').PersonStats} PersonStats */
/** @typedef {import('../types').TwinState} TwinState */
/** @typedef {import('../types').PresenceStatus} PresenceStatus */
/** @typedef {import('../types').ActivityView} ActivityView */

const MIN_MS = 60_000;
/** §8.7 HERE also when the twin typed in the channel within this delay. */
const TWIN_TYPING_HERE_MS = 10_000;
/** Posts kept per key and channel (enough for the 10-min fatigue window and the 30-min bot share). */
const KEEP_PER_CHANNEL = 200;
/** Posts older than this are forgotten (recentChan is 0 after 24 h). */
const KEEP_MS = 24 * 3_600_000;
/** status(): online probability thresholds. */
const STATUS_ONLINE_MIN = 0.4;
const STATUS_IDLE_MIN = 0.1;
/** G9: aroundProb without the twin's online probabilities (no stats). */
const AROUND_DEFAULT = 0.1;

/**
 * @typedef {object} PresenceCfg
 * @property {number} engagedMin  turnTaking.engagedMin (45)
 * @property {number} hereMin  turnTaking.twin.hereMin (20)
 * @property {number} elsewhereMin  turnTaking.twin.elsewhereMin (15)
 * @property {string} [timeZone]
 */

/**
 * @typedef {object} PresencePersona
 * @property {PersonaId} id
 * @property {PersonId|null} personId  the human twin
 * @property {PersonStats|null} [stats]  the twin's stats (activity.onlineProb)
 */

/** @typedef {{ last: number, byChannel: Map<string, number[]> }} PostLog */

/** @param {string} personaId */
const botKey = (personaId) => `p:${personaId}`;
/** @param {string} personId */
const humanKey = (personId) => `h:${personId}`;

class Presence {
  /**
   * @param {{ personas: readonly PresencePersona[], cfg: PresenceCfg, isHumanUser?: (userId: string) => PersonId|null }} o
   *   isHumanUser: the person behind a user id, for typing events (People.classify); null for bots and strangers
   */
  constructor({ personas, cfg, isHumanUser = () => null }) {
    this.cfg = { timeZone: 'Europe/Paris', ...cfg };
    /** @type {Map<PersonaId, PresencePersona>} */
    this.personas = new Map(personas.map((p) => [p.id, p]));
    this.isHumanUser = isHumanUser;
    /** @type {Map<string, PostLog>} */
    this.posts = new Map();
    /** @type {Map<string, Map<string, number>>} channel → userId → last typing ts (humans only) */
    this.typing = new Map();
    /** @type {number|null} */
    this.lastHumanPost = null;
  }

  /**
   * Records a posted message (live, bootstrap or history loaded at boot). Deleted, system and external-bot turns are
   * ignored.
   * @param {Turn} turn
   */
  onTurn(turn) {
    if (turn.deleted) return;
    this.onPost(turn.author, turn.channelId, turn.ts, turn.teacherForced === true);
  }

  /**
   * Records a post by this author: a stored turn, or a message seen in a channel the engine does not process (the
   * twin's ELSEWHERE state and "a human posted on the server" are guild-wide, §8.7, §16). System and external-bot
   * authors are ignored.
   * @param {Pick<Turn['author'], 'id'|'kind'|'personId'|'personaId'>} a
   * @param {string} channelId @param {number} ts @param {boolean} [teacherForced]
   */
  onPost(a, channelId, ts, teacherForced = false) {
    if (!Number.isFinite(ts)) return;
    if (a.kind === 'persona' && a.personaId) {
      this.record(botKey(a.personaId), channelId, ts);
      if (teacherForced) this.lastHumanPost = Math.max(this.lastHumanPost ?? -Infinity, ts);
      return;
    }
    if (a.kind === 'human') {
      this.record(humanKey(a.personId ?? `u:${a.id}`), channelId, ts);
      this.lastHumanPost = Math.max(this.lastHumanPost ?? -Infinity, ts);
      // a message ends the author's typing
      this.typing.get(channelId)?.delete(a.id);
    }
  }

  /**
   * Records a typing indicator (humans only; bots' typing is ours).
   * @param {{ channelId: string, userId: string, ts: number }} ev
   */
  onTyping(ev) {
    if (this.isHumanUser(ev.userId) === null) return;
    let ch = this.typing.get(ev.channelId);
    if (!ch) this.typing.set(ev.channelId, (ch = new Map()));
    ch.set(ev.userId, Math.max(ch.get(ev.userId) ?? -Infinity, ev.ts));
  }

  /** @param {string} key @param {string} channelId @param {number} ts */
  record(key, channelId, ts) {
    let log = this.posts.get(key);
    if (!log) this.posts.set(key, (log = { last: -Infinity, byChannel: new Map() }));
    log.last = Math.max(log.last, ts);
    let arr = log.byChannel.get(channelId);
    if (!arr) log.byChannel.set(channelId, (arr = []));
    // keep ascending order (history may arrive slightly out of order)
    let i = arr.length;
    while (i > 0 && arr[i - 1] > ts) i--;
    arr.splice(i, 0, ts);
    const cutoff = arr[arr.length - 1] - KEEP_MS;
    while (arr.length > KEEP_PER_CHANNEL || (arr.length && arr[0] < cutoff)) arr.shift();
  }

  /** @param {string} key @returns {number|null} */
  lastAnywhere(key) {
    const v = this.posts.get(key)?.last;
    return v !== undefined && Number.isFinite(v) ? v : null;
  }

  /** @param {string} key @param {string} channelId @returns {number|null} */
  lastIn(key, channelId) {
    const arr = this.posts.get(key)?.byChannel.get(channelId);
    return arr?.length ? arr[arr.length - 1] : null;
  }

  /** @param {string} key @param {string} channelId @param {number} sinceTs @param {number} [untilTs] */
  countIn(key, channelId, sinceTs, untilTs = Infinity) {
    const arr = this.posts.get(key)?.byChannel.get(channelId) ?? [];
    let n = 0;
    for (const ts of arr) if (ts >= sinceTs && ts <= untilTs) n++;
    return n;
  }

  /** @param {PersonaId} personaId @param {number} now */
  engaged(personaId, now) {
    const last = this.lastAnywhere(botKey(personaId));
    return last !== null && last <= now && now - last <= this.cfg.engagedMin * MIN_MS;
  }

  /**
   * §8.7 twin summary: HERE if the twin posted in this channel ≤ hereMin ago or typed here ≤ 10 s ago; ELSEWHERE if he
   * posted in the guild ≤ elsewhereMin ago; AWAY otherwise (also when the persona has no known twin).
   * @param {PersonaId} personaId @param {string} channelId @param {number} now
   * @returns {TwinState}
   */
  twinState(personaId, channelId, now) {
    const twin = this.personas.get(personaId)?.personId;
    if (!twin) return 'AWAY';
    const key = humanKey(twin);
    const here = this.lastIn(key, channelId);
    if (here !== null && now - here <= this.cfg.hereMin * MIN_MS) return 'HERE';
    const typed = this.typing.get(channelId);
    if (typed) {
      for (const [userId, ts] of typed) {
        if (now - ts <= TWIN_TYPING_HERE_MS && this.isHumanUser(userId) === twin) return 'HERE';
      }
    }
    const anywhere = this.lastAnywhere(key);
    if (anywhere !== null && now - anywhere <= this.cfg.elsewhereMin * MIN_MS) return 'ELSEWHERE';
    return 'AWAY';
  }

  /**
   * G9 (live: 0 reactions in 35 decisions — the reactions asked the bot to be engaged or `online`, and `online` needs the
   * twin's online probability ≥ 0.4 at this hour, which 8 persons of 11 never reach in any of the 168 hours of the week):
   * the probability that the persona is around to see a message now — 1 while its bot is engaged, else the twin's
   * measured online probability at this hour of the week (stats.activity.onlineProb: the share of weeks the person posted
   * in that hour); AROUND_DEFAULT without stats. The person's reaction rate (stats.reactions.perSeen) is measured on the
   * messages they saw while engaged; × this probability, the bot reacts at the person's rate per message of the channel.
   * @param {PersonaId} personaId @param {number} now
   * @returns {number} in [0, 1]
   */
  aroundProb(personaId, now) {
    if (this.engaged(personaId, now)) return 1;
    const prob = this.personas.get(personaId)?.stats?.activity?.onlineProb;
    if (!Array.isArray(prob) || prob.length !== 168) return AROUND_DEFAULT;
    const p = prob[hourOfWeek(now, this.cfg.timeZone)];
    return Number.isFinite(p) ? Math.min(1, Math.max(0, p)) : AROUND_DEFAULT;
  }

  /**
   * Discord status of a persona's bot: online while engaged; otherwise from the twin's online probability at this
   * hour of the week (≥ 0.4 online, ≥ 0.1 idle, else invisible). Without stats: idle.
   * @param {PersonaId} personaId @param {number} now
   * @returns {PresenceStatus}
   */
  status(personaId, now) {
    if (this.engaged(personaId, now)) return 'online';
    const prob = this.personas.get(personaId)?.stats?.activity?.onlineProb;
    if (!Array.isArray(prob) || prob.length !== 168) return 'idle';
    const p = prob[hourOfWeek(now, this.cfg.timeZone)];
    return p >= STATUS_ONLINE_MIN ? 'online' : p >= STATUS_IDLE_MIN ? 'idle' : 'invisible';
  }

  /**
   * §8.4 attention: persona p's bot posted in another channel within `ms`.
   * @param {PersonaId} personaId @param {string} channelId @param {number} ms @param {number} now
   */
  spokeInOtherChannelWithin(personaId, channelId, ms, now) {
    const log = this.posts.get(botKey(personaId));
    if (!log) return false;
    for (const [ch, arr] of log.byChannel) {
      if (ch !== channelId && arr.length && arr[arr.length - 1] <= now && now - arr[arr.length - 1] <= ms) return true;
    }
    return false;
  }

  /**
   * Last time a human started typing in the channel (§8.2 settle, §9.3 S2), or null.
   * @param {string} channelId
   */
  lastHumanTypingTs(channelId) {
    const typed = this.typing.get(channelId);
    if (!typed?.size) return null;
    return Math.max(...typed.values());
  }

  /** Last human post anywhere (teacher-forced included), or null. */
  lastHumanPostTs() {
    return this.lastHumanPost;
  }

  /**
   * ActivityView of features.compute (§4): keyed by personaId (the bot's posts), as the live features read it.
   * @returns {ActivityView}
   */
  activityView() {
    return {
      lastPostAnywhere: (id) => this.lastAnywhere(botKey(id)),
      lastPostInChannel: (id, ch) => this.lastIn(botKey(id), ch),
      countInChannel: (id, ch, sinceTs) => this.countIn(botKey(id), ch, sinceTs),
    };
  }
}

module.exports = { Presence, TWIN_TYPING_HERE_MS, STATUS_ONLINE_MIN, STATUS_IDLE_MIN };

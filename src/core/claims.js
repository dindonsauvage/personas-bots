'use strict';
/**
 * Claims (SPEC §3, §8.6, §9.2): the state machine of one planned bot message and its caps reservation.
 *
 *   planned →(genStartAt, S0 ok)→ composing →(ok, S1 ok)→ typing →(S2 ok)→ sending → sent
 *      ↘ cancelled(reason)               ↘ failed(llm|parse|safety|…)  → silence, caps released
 *
 * Caps (§8.6: 12/h per persona, 30/h per channel, 60/h on the server) are reserved in `create` through the store's
 * rolling counters and given back when a claim ends without posting. G14 (live test 2026-10-18: the channel cap,
 * counted in message parts and reserved at plan.parts + 1 per claim, was full after 13 minutes, then total silence):
 * the hourly caps count REPLIES — one unit per claim, kept once its first part is posted. §8.6 reserves the caps "in
 * Claims.create", where only the claim exists (its parts are a cue the post step may change); a reply of several
 * messages is one turn of the conversation and one composition (cost); the per-message bound stays the C6 hard cap
 * (botChain.maxBotMsgsWithoutHuman, posted messages, A9.1). The claim is saved right after the reservation (with it)
 * and after every change, so a restart can release what a crashed process held (store.cancelUnsentClaims, boot rule
 * C16). Saved claims carry no text (the store keeps part lengths only).
 */
const { nullLogger } = require('../obs/log');

/** @typedef {import('../types').Claim} Claim */
/** @typedef {import('../types').ClaimState} ClaimState */
/** @typedef {import('../types').ClaimKind} ClaimKind */
/** @typedef {import('../types').ClaimCond} ClaimCond */
/** @typedef {import('../types').Plan} Plan */
/** @typedef {import('../types').PersonaId} PersonaId */
/** @typedef {import('../types').Logger} Logger */
/** @typedef {import('../store/repos').Store} Store */
/** @typedef {import('../store/repos').Reservation} Reservation */
/** @typedef {import('../store/repos').CapSpec} CapSpec */

const HOUR_MS = 3_600_000;
const TERMINAL = new Set(['sent', 'cancelled', 'failed']);
/** States in which a claim occupies its channel (§8.6: at most one per channel, except a crossed message). */
const ACTIVE = new Set(['composing', 'typing', 'sending']);
/** Nonces are `<claimId>.<partIdx>` and Discord caps a nonce at 25 characters. */
const MAX_NONCE = 25;

/** @type {Record<ClaimState, readonly ClaimState[]>} */
const TRANSITIONS = {
  planned: ['composing', 'cancelled', 'failed'],
  composing: ['composing', 'typing', 'cancelled', 'failed'],
  typing: ['sending', 'sent', 'cancelled', 'failed'],
  sending: ['typing', 'sent', 'cancelled', 'failed'],
  sent: [],
  cancelled: [],
  failed: [],
};

/**
 * @typedef {object} ClaimInput  a ClaimDraft (turnTaking.decide), a late answer or an initiative
 * @property {PersonaId} personaId
 * @property {string} channelId
 * @property {ClaimKind} kind
 * @property {string|null} anchorId
 * @property {number} createdSeq
 * @property {ClaimCond} cond
 * @property {number} L
 * @property {number} sendAt
 * @property {Plan} plan
 * @property {boolean} forceReply
 */

/**
 * @typedef {object} CapsCfg  GlobalConfig.turnTaking.caps
 * @property {number} personaPerHour
 * @property {number} channelPerHour
 * @property {number} serverPerHour
 * @property {number} [paceFrom]  G14 review: cap pacing (core/director.js capPace)
 */

/** @param {ClaimState} s */
const isTerminal = (s) => TERMINAL.has(s);

class Claims {
  /**
   * @param {{ store: Store, caps: CapsCfg, log?: Logger, newId: () => string }} o
   *   newId: unique claim id (short: it is part of the Discord nonce)
   */
  constructor({ store, caps, log = nullLogger, newId }) {
    this.store = store;
    this.caps = caps;
    this.log = log;
    this.newId = newId;
    /** @type {Map<string, Claim>} live (non-terminal) claims */
    this.live = new Map();
    /** @type {Map<string, Reservation>} */
    this.reservations = new Map();
  }

  /**
   * The §8.6 counters a message of this persona in this channel uses.
   * @param {PersonaId} personaId @param {string} channelId
   * @returns {CapSpec[]}
   */
  capSpecs(personaId, channelId) {
    return [
      { name: `persona:${personaId}`, limit: this.caps.personaPerHour, windowMs: HOUR_MS },
      { name: `channel:${channelId}`, limit: this.caps.channelPerHour, windowMs: HOUR_MS },
      { name: 'server', limit: this.caps.serverPerHour, windowMs: HOUR_MS },
    ];
  }

  /**
   * Turn-taking gate (§8.4 "caps would overflow"): the first counter one more message would overflow, or null.
   * @param {PersonaId} personaId @param {string} channelId @param {number} now
   */
  capsBlocked(personaId, channelId, now) {
    return this.store.counters.check(this.capSpecs(personaId, channelId), now, 1);
  }

  /**
   * G14 review (cap pacing, config turnTaking.caps.paceFrom): the share of its hourly cap the fullest of the persona's,
   * the channel's and the server's counters holds now (units reserved in the rolling hour / limit; a limit of 0 is full).
   * A store error counts as empty (the caps gate itself still holds).
   * @param {PersonaId} personaId @param {string} channelId @param {number} now
   * @returns {number} 0..1 (more when a counter is over its limit)
   */
  capUsage(personaId, channelId, now) {
    let u = 0;
    try {
      for (const s of this.capSpecs(personaId, channelId)) {
        const used = this.store.counters.count(s.name, s.windowMs, now);
        u = Math.max(u, s.limit > 0 ? used / s.limit : 1);
      }
    } catch (e) {
      this.log.warn('plafonds illisibles', { error: e instanceof Error ? e.name : 'erreur' });
      return 0;
    }
    return u;
  }

  /**
   * SPEC §4 Claims.create(draft) → Claim | null (null if the caps are full). G14: reserves ONE unit (the caps count
   * replies, see the module comment) and saves the claim with its reservation.
   * @param {ClaimInput} draft
   * @param {{ now: number, traceId: string, genStartAt: number }} o
   * @returns {Claim|null}
   */
  create(draft, { now, traceId, genStartAt }) {
    const specs = this.capSpecs(draft.personaId, draft.channelId);
    const plan = draft.plan;
    const { reservation } = this.store.counters.reserve(specs, now, 1);
    if (!reservation) return null;
    const id = this.newId();
    if (id.length + 2 > MAX_NONCE) throw new Error(`id de claim trop long pour un nonce Discord : ${id.length}`);
    /** @type {Claim} */
    const claim = {
      id,
      personaId: draft.personaId,
      channelId: draft.channelId,
      kind: draft.kind,
      anchorId: draft.anchorId,
      createdSeq: draft.createdSeq,
      composeSeq: null,
      createdAt: now,
      cond: draft.cond,
      L: draft.L,
      sendAt: draft.sendAt,
      genStartAt,
      plan,
      state: 'planned',
      regen: 0,
      forceReply: draft.forceReply,
      reason: null,
      parts: [],
      sentIds: [],
      traceId,
    };
    this.live.set(id, claim);
    this.reservations.set(id, reservation);
    this.save(claim);
    return claim;
  }

  /** @param {string} id @returns {Claim|null} */
  get(id) {
    return this.live.get(id) ?? null;
  }

  /**
   * Cap units a live claim still holds (G14: 1 until it ends without posting).
   * @param {string} id
   */
  units(id) {
    return this.reservations.get(id)?.remaining ?? 0;
  }

  /** Live claims, oldest first. @returns {Claim[]} */
  all() {
    return [...this.live.values()];
  }

  /**
   * The live claim of a persona (§8.4 gate "busy"), or null.
   * @param {PersonaId} personaId
   */
  activeFor(personaId) {
    for (const c of this.live.values()) if (c.personaId === personaId) return c;
    return null;
  }

  /** Live claims of a channel. @param {string} channelId @returns {Claim[]} */
  activeIn(channelId) {
    return this.all().filter((c) => c.channelId === channelId);
  }

  /** Claims of a channel that are composing, typing or sending. @param {string} channelId @returns {Claim[]} */
  busyIn(channelId) {
    return this.all().filter((c) => c.channelId === channelId && ACTIVE.has(c.state));
  }

  /**
   * Moves a live claim to `state` (checked against §9.2) and saves it. A terminal state releases the unused caps.
   * @param {string} id @param {ClaimState} state @param {string|null} [reason]
   * @returns {Claim}
   */
  transition(id, state, reason = null) {
    const c = this.live.get(id);
    if (!c) throw new Error(`claim inconnue ou terminée : ${id}`);
    if (!TRANSITIONS[c.state].includes(state)) throw new Error(`transition interdite ${c.state} → ${state} (${id})`);
    c.state = state;
    if (reason !== null) c.reason = reason;
    if (isTerminal(state)) this.release(id);
    this.save(c);
    if (isTerminal(state)) {
      this.live.delete(id);
      this.reservations.delete(id);
    }
    return c;
  }

  /**
   * Gives back the reserved unit when no part was posted (G14: a reply that posted keeps its one unit).
   * @param {string} id
   * @param {{ keep?: number }} [o]  units to keep (default: 1 once a part was posted, else 0)
   * @returns {number} units released
   */
  release(id, o = {}) {
    const c = this.live.get(id);
    const r = this.reservations.get(id);
    if (!c || !r) return 0;
    const keep = o.keep ?? Math.min(1, c.sentIds.length);
    try {
      return this.store.counters.release(r, Math.max(0, r.remaining - keep));
    } catch (e) {
      this.log.warn('libération des plafonds échouée', { claim: id, error: e instanceof Error ? e.name : 'erreur' });
      return 0;
    }
  }

  /**
   * Records a posted part and saves the claim (its sentIds stay current for the boot rule).
   * @param {string} id @param {string} messageId
   */
  markSent(id, messageId) {
    const c = this.live.get(id);
    if (!c) return;
    c.sentIds.push(messageId);
    this.save(c);
  }

  /**
   * Saves the claim and its reservation (never throws: a failed write is logged, the claim goes on).
   * @param {Claim} c
   */
  save(c) {
    try {
      const reservation = this.reservations.get(c.id);
      this.store.claims.upsert(reservation ? { ...c, reservation } : c);
    } catch (e) {
      this.log.warn('claim non enregistrée', { claim: c.id, error: e instanceof Error ? e.name : 'erreur' });
    }
  }
}

module.exports = { Claims, TRANSITIONS, isTerminal, ACTIVE, MAX_NONCE };

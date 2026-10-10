'use strict';
/**
 * Transport writes (SPEC §3 Transport, §9.1, §9.4, §17.6). A persona always acts from its own bot account.
 * - typing: Discord shows "… est en train d'écrire" for about 10 s. sendTyping() shows it once (the Director refreshes
 *   it every `typingRefreshMs` itself and stops by not calling again); startTyping() is the transport-owned loop: it
 *   refreshes every `typingRefreshMs` (8 s) until the part is sent, stopTyping() is called (a cancel: "humans do that
 *   too"), or `typingMaxLoopMs` has passed (a loop the caller forgot).
 * - send: `allowedMentions = { parse: [], users: ≤ 1, repliedUser: replyPing }` (never @everyone/@here/roles, never
 *   more than one ping), a reply reference that degrades to a plain message when the anchor was deleted, and the
 *   claim's `nonce` with `enforceNonce` (Discord drops a second message with the same nonce, so a retried request
 *   cannot post twice). Discord caps nonces at 25 characters: longer ones are sent hashed and NonceRegistry maps the
 *   echo back to the claim's nonce.
 * - dryRun (§19.1 "decide+compose+trace, never send"): nothing visible happens (no message, reaction, typing or
 *   presence change); the call is logged and send() returns `{ id: "dry-<nonce>", ts: now }`.
 * Never logs message text (lengths only), nor tokens. Never sends to a DM channel.
 */
const crypto = require('node:crypto');
const { resolveReactionEmoji } = require('../post/emojis');
const { nullLogger } = require('../obs/log');
const { errName } = require('./emojis');

/** @typedef {import('../types').Clock} Clock */
/** @typedef {import('../types').TimerHandle} TimerHandle */
/** @typedef {import('../types').Logger} Logger */
/** @typedef {import('../types').PersonaId} PersonaId */
/** @typedef {import('../types').SendRequest} SendRequest */
/** @typedef {import('../types').PresenceStatus} PresenceStatus */
/** @typedef {import('./emojis').GuildEmojis} GuildEmojis */

const DISCORD_NONCE_MAX = 25;
const CONTENT_MAX = 2000;
/** Nonces of operator messages (admin replies, announcements): the gateway never ingests their echo. */
const ADMIN_NONCE_PREFIX = 'adm.';
/**
 * Discord MessageFlags.SuppressNotifications ("@silent"), set on operator messages only: unlike the nonce it survives
 * a restart (history fetched by REST has no nonce), so the gateway can still tell them from persona turns.
 */
const OPERATOR_FLAG = 4096;
const NONCE_MEMORY = 2000;

/**
 * The subset of a discord.js Client the sender uses.
 * @typedef {object} SenderClient
 * @property {{ id: string, setPresence?: (p: { status: string }) => unknown }|null} [user]
 * @property {{ cache: { get(id: string): any }, fetch(id: string): Promise<any> }} channels
 */

/**
 * @template V
 * @param {Map<string, V>} m @param {string} k @param {V} v @param {number} max
 */
function remember(m, k, v, max) {
  m.delete(k);
  m.set(k, v);
  if (m.size > max) m.delete(/** @type {string} */ (m.keys().next().value));
}

/**
 * Claim nonces (`claimId.partIdx`, §5) ↔ what Discord saw. The echo of our own message may come through the gateway
 * before the REST call returns, may come from another bot's client (which does not see the nonce), or carry the
 * hashed form of a long nonce: resolve() covers the three cases.
 */
class NonceRegistry {
  /** @param {number} [max] */
  constructor(max = NONCE_MEMORY) {
    this.max = max;
    /** @type {Map<string, string>} wire nonce → claim nonce */
    this.byWire = new Map();
    /** @type {Map<string, string>} sent message id → claim nonce */
    this.byMessage = new Map();
    /** @type {Map<string, string[]>} "persona|channel" → nonces being sent, oldest first */
    this.inflight = new Map();
  }

  /** What is sent to Discord for this nonce (≤ 25 characters). @param {string} nonce */
  wire(nonce) {
    const w = nonce.length <= DISCORD_NONCE_MAX
      ? nonce
      : `h${crypto.createHash('sha1').update(nonce).digest('base64url').slice(0, DISCORD_NONCE_MAX - 1)}`;
    remember(this.byWire, w, nonce, this.max);
    return w;
  }

  /** @param {string} personaId @param {string} channelId @param {string} nonce */
  begin(personaId, channelId, nonce) {
    const k = `${personaId}|${channelId}`;
    this.inflight.set(k, [...(this.inflight.get(k) ?? []), nonce]);
  }

  /**
   * @param {string} personaId @param {string} channelId @param {string} nonce
   * @param {string|null} messageId the id Discord returned, null on failure
   */
  done(personaId, channelId, nonce, messageId) {
    const k = `${personaId}|${channelId}`;
    const left = (this.inflight.get(k) ?? []).filter((n) => n !== nonce);
    if (left.length) this.inflight.set(k, left);
    else this.inflight.delete(k);
    if (messageId) remember(this.byMessage, messageId, nonce, this.max);
  }

  /**
   * Claim nonce of a message posted by one of our personas, or null if it was not sent by this process.
   * @param {string} personaId @param {string} channelId @param {string} messageId
   * @param {string|null} wireNonce the nonce the gateway event carried, if any
   * @returns {string|null}
   */
  resolve(personaId, channelId, messageId, wireNonce) {
    if (wireNonce) return this.byWire.get(wireNonce) ?? wireNonce;
    return this.byMessage.get(messageId) ?? this.inflight.get(`${personaId}|${channelId}`)?.[0] ?? null;
  }
}

/**
 * The discord.js payload of a persona message (§9.4, §17.6).
 * @param {SendRequest} m
 * @param {string} wireNonce
 */
function buildPayload(m, wireNonce) {
  const users = [...new Set(m.mentionUserIds ?? [])].slice(0, 1);
  return {
    content: clampContent(m.content),
    nonce: wireNonce,
    enforceNonce: true,
    allowedMentions: { parse: /** @type {string[]} */ ([]), users, repliedUser: Boolean(m.replyTo) && m.replyPing === true },
    ...(m.replyTo ? { reply: { messageReference: m.replyTo, failIfNotExists: false } } : {}),
  };
}

/** Discord rejects messages over 2000 characters: the end is cut rather than losing the whole part. @param {string} s */
function clampContent(s) {
  const t = String(s ?? '');
  if (t.length <= CONTENT_MAX) return t;
  let out = '';
  for (const cp of t) {
    if (out.length + cp.length > CONTENT_MAX - 1) break;
    out += cp;
  }
  return `${out}…`;
}

/** @param {string} what @param {Record<string, unknown>} fields */
function sendError(what, fields) {
  const err = new Error(`${what} (${Object.entries(fields).map(([k, v]) => `${k}=${String(v)}`).join(', ')})`);
  err.name = 'TransportError';
  return err;
}

/**
 * @param {{
 *   clientOf: (personaId: PersonaId) => SenderClient|null,
 *   clock: Clock,
 *   log?: Logger,
 *   dryRun?: boolean | (() => boolean),
 *   typingRefreshMs?: number,
 *   typingMaxLoopMs?: number,
 *   emojis?: () => GuildEmojis,
 *   nonces?: NonceRegistry,
 *   guildId?: () => string|null,
 * }} o
 *   clientOf: the persona's own client when it is connected, else null.
 */
function createSender({
  clientOf, clock, log = nullLogger, dryRun = false, typingRefreshMs = 8000, typingMaxLoopMs = 60000,
  emojis = () => new Map(), nonces = new NonceRegistry(), guildId = () => null,
}) {
  const isDry = typeof dryRun === 'function' ? dryRun : () => dryRun;
  /** @type {Map<string, { handle: TimerHandle|null, startedAt: number, sends: number }>} */
  const loops = new Map();
  let adminSeq = 0;

  /** @param {PersonaId} personaId */
  function requireClient(personaId) {
    const c = clientOf(personaId);
    if (!c) throw sendError('client Discord indisponible', { persona: personaId });
    return c;
  }

  /** @param {SenderClient} client @param {string} channelId */
  async function channelFor(client, channelId) {
    const ch = client.channels.cache.get(channelId) ?? await client.channels.fetch(channelId);
    if (!ch || typeof ch.send !== 'function' || (typeof ch.isDMBased === 'function' && ch.isDMBased())) {
      throw sendError('salon introuvable ou non textuel', { channel: channelId });
    }
    const g = guildId();
    if (g && ch.guildId && ch.guildId !== g) throw sendError('salon hors du serveur configuré', { channel: channelId });
    return ch;
  }

  /** @param {string} key @param {string} [why] */
  function stopLoop(key, why) {
    const loop = loops.get(key);
    if (!loop) return;
    clock.clearInterval(loop.handle);
    loops.delete(key);
    if (why) log.debug('indicateur de frappe arrêté', { key, why, sends: loop.sends });
  }

  /**
   * One "is typing" indicator (Discord shows it for about 10 s). Cosmetic: a failure is logged, never thrown.
   * @param {PersonaId} personaId @param {string} channelId @returns {Promise<boolean>} shown
   */
  async function typeOnce(personaId, channelId) {
    try {
      const ch = await channelFor(requireClient(personaId), channelId);
      await ch.sendTyping();
      return true;
    } catch (e) {
      log.warn('indicateur de frappe en échec', { persona: personaId, channel: channelId, error: errName(e) });
      return false;
    }
  }

  return {
    /**
     * Transport.sendTyping: shows typing once, now. A caller that drives its own loop (core/director.js calls it every
     * typingRefreshMs until the part is sent) stops typing by not calling again. Never rejects.
     * @param {PersonaId} personaId @param {string} channelId
     */
    async sendTyping(personaId, channelId) {
      if (isDry()) {
        log.debug('frappe simulée (dryRun)', { persona: personaId, channel: channelId });
        return;
      }
      await typeOnce(personaId, channelId);
    },

    /**
     * The typing loop owned by the transport (§9.1 "sendTyping every 8 s until send"): typing now, then every
     * `typingRefreshMs`, until send() in that channel, stopTyping(), a failure, or `typingMaxLoopMs`. A second call
     * while the loop runs changes nothing. Resolves after the first indicator.
     * @param {PersonaId} personaId @param {string} channelId
     */
    async startTyping(personaId, channelId) {
      const key = `${personaId}|${channelId}`;
      if (isDry()) {
        log.debug('frappe simulée (dryRun)', { persona: personaId, channel: channelId });
        return;
      }
      if (loops.has(key)) return;
      const loop = { handle: /** @type {TimerHandle|null} */ (null), startedAt: clock.now(), sends: 0 };
      loops.set(key, loop);
      const tick = async () => {
        if (loops.get(key) !== loop) return;
        if (clock.now() - loop.startedAt >= typingMaxLoopMs) {
          stopLoop(key, 'durée max');
          return;
        }
        if (await typeOnce(personaId, channelId)) loop.sends++;
        else stopLoop(key);
      };
      loop.handle = clock.setInterval(() => void tick(), typingRefreshMs);
      await tick();
    },

    /** A cancel after typing started simply stops typing (§9.3). @param {PersonaId} personaId @param {string} channelId */
    stopTyping(personaId, channelId) {
      stopLoop(`${personaId}|${channelId}`, 'arrêt');
    },

    /** Every loop (shutdown). */
    stopAllTyping() {
      for (const key of [...loops.keys()]) stopLoop(key);
    },

    /** @returns {string[]} "persona|channel" of the running loops */
    typingLoops: () => [...loops.keys()],

    /**
     * @param {PersonaId} personaId @param {string} channelId @param {SendRequest} m
     * @returns {Promise<{ id: string, ts: number }>}
     */
    async send(personaId, channelId, m) {
      stopLoop(`${personaId}|${channelId}`);
      if (!m || typeof m.nonce !== 'string' || !m.nonce) throw sendError('nonce requis', { persona: personaId });
      if (!String(m.content ?? '').trim()) throw sendError('message vide', { persona: personaId, channel: channelId });
      const wire = nonces.wire(m.nonce);
      const payload = buildPayload(m, wire);
      const fields = {
        persona: personaId, channel: channelId, nonce: m.nonce, chars: payload.content.length,
        reply: Boolean(m.replyTo), mentions: payload.allowedMentions.users.length,
      };
      if (payload.content.length < String(m.content).length) log.warn('message tronqué à 2000 caractères', fields);
      if (isDry()) {
        log.info('envoi simulé (dryRun)', fields);
        return { id: `dry-${wire}`, ts: clock.now() };
      }
      const ch = await channelFor(requireClient(personaId), channelId);
      nonces.begin(personaId, channelId, m.nonce);
      /** @type {string|null} */
      let sentId = null;
      try {
        const msg = await ch.send(payload);
        sentId = String(msg.id);
        log.info('message envoyé', { ...fields, id: sentId });
        return { id: sentId, ts: Number(msg.createdTimestamp ?? clock.now()) };
      } finally {
        nonces.done(personaId, channelId, m.nonce, sentId);
      }
    },

    /**
     * Operator message (admin reply, budget announcement): no ping at all, never ingested back (admin nonce, and
     * OPERATOR_FLAG for the history read after a restart). In dryRun it is only sent when `operator` is set (the
     * control channel).
     * @param {PersonaId} personaId @param {string} channelId @param {string} content
     * @param {{ operator?: boolean }} [o]
     * @returns {Promise<{ id: string, ts: number }|null>} null when not sent (dryRun)
     */
    async sendPlain(personaId, channelId, content, { operator = false } = {}) {
      const nonce = `${ADMIN_NONCE_PREFIX}${clock.now().toString(36)}.${++adminSeq}`;
      const body = clampContent(content);
      if (isDry() && !operator) {
        log.info('réponse admin non envoyée (dryRun)', { persona: personaId, channel: channelId, chars: body.length });
        return null;
      }
      const ch = await channelFor(requireClient(personaId), channelId);
      nonces.begin(personaId, channelId, nonce);
      /** @type {string|null} */
      let sentId = null;
      try {
        const msg = await ch.send({
          content: body, nonce: nonces.wire(nonce), enforceNonce: true, flags: OPERATOR_FLAG,
          allowedMentions: { parse: [], users: [], repliedUser: false },
        });
        sentId = String(msg.id);
        return { id: sentId, ts: Number(msg.createdTimestamp ?? clock.now()) };
      } finally {
        nonces.done(personaId, channelId, nonce, sentId);
      }
    },

    /**
     * @param {PersonaId} personaId @param {string} channelId @param {string} messageId
     * @param {string} emojiKey unicode or ":name:" (a guild emoji, resolved from the cache)
     */
    async react(personaId, channelId, messageId, emojiKey) {
      const emoji = resolveReactionEmoji(emojiKey, emojis());
      if (!emoji) throw sendError('émoji de réaction introuvable', { persona: personaId });
      if (isDry()) {
        log.info('réaction simulée (dryRun)', { persona: personaId, channel: channelId, message: messageId });
        return;
      }
      const ch = await channelFor(requireClient(personaId), channelId);
      await ch.messages.react(messageId, emoji);
    },

    /** @param {PersonaId} personaId @param {PresenceStatus} status */
    async setStatus(personaId, status) {
      if (!['online', 'idle', 'invisible'].includes(status)) throw sendError('statut inconnu', { status });
      if (isDry()) {
        log.debug('statut simulé (dryRun)', { persona: personaId, status });
        return;
      }
      const user = requireClient(personaId).user;
      if (!user?.setPresence) throw sendError('client Discord pas prêt', { persona: personaId });
      await user.setPresence({ status });
    },
  };
}

/**
 * Whether a discord.js message carries the operator flag (sendPlain). Callers check it on persona messages only:
 * humans may send "@silent" messages too.
 * @param {{ flags?: { has(bit: number): boolean }|number|null }|null|undefined} msg
 */
function hasOperatorFlag(msg) {
  const f = msg?.flags;
  if (typeof f === 'number') return (f & OPERATOR_FLAG) !== 0;
  return Boolean(f?.has?.(OPERATOR_FLAG));
}

/** @typedef {ReturnType<typeof createSender>} Sender */

module.exports = {
  createSender, NonceRegistry, buildPayload, clampContent, hasOperatorFlag, ADMIN_NONCE_PREFIX, OPERATOR_FLAG,
  DISCORD_NONCE_MAX, CONTENT_MAX,
};

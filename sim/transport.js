'use strict';
/**
 * Simulator transport (SPEC §22.1): the Transport the Director talks to in sim/run.js, `node . --sim` and the CI
 * scenarios. It records everything the Director does (sends with the Discord payload's allowed mentions, typing,
 * reactions, statuses) and, like the Discord gateway, feeds our own sends and reactions back as CoreEvents (on the next
 * virtual-clock turn), so the transcript sees the bots' messages and the after-bot tick happens.
 *
 * `start(director)` binds the Director (src/main.js calls it after director.start(); sim/run.js too). Before that, or
 * with `echo: false` (shadow: open loop), sends are recorded only. Records keep the content (needed by the scenario
 * assertions); the run writers of sim/run.js never write it out.
 */
const { buildPayload } = require('../src/discord/sender');
const { nullLogger } = require('../src/obs/log');

/** @typedef {import('../src/types').Turn} Turn */
/** @typedef {import('../src/types').Clock} Clock */
/** @typedef {import('../src/types').Logger} Logger */
/** @typedef {import('../src/types').CoreEvent} CoreEvent */
/** @typedef {import('../src/types').SendRequest} SendRequest */
/** @typedef {import('../src/types').Transport} Transport */
/** @typedef {import('../src/types').PresenceStatus} PresenceStatus */

/** Discord's epoch (snowflake ids). */
const DISCORD_EPOCH = 1_420_070_400_000n;

/**
 * A snowflake-shaped id for a time (the transcript orders ids numerically, then by length).
 * @param {number} ts @param {number} seq
 */
function snowflakeAt(ts, seq) {
  const ms = BigInt(Math.max(0, Math.floor(ts))) - DISCORD_EPOCH;
  return String(((ms > 0n ? ms : 0n) << 22n) + BigInt(seq % 4_194_304));
}

/**
 * What the transport needs from the Director it is bound to (src/core/director.js).
 * @typedef {object} DirectorLike
 * @property {(ev: CoreEvent) => Promise<void>} onEvent
 * @property {{ botUserIdOf: (personaId: string) => string|null|undefined, twinOf: (personaId: string) => { personId: string }|null|undefined,
 *   label: (userId: string, viewer: string|null) => string }} people
 */

/**
 * @typedef {object} SentRecord
 * @property {string} personaId
 * @property {string} channelId
 * @property {string} id
 * @property {number} ts
 * @property {string|null} replyTo
 * @property {string} nonce
 * @property {string} content
 * @property {string[]} mentionUserIds
 * @property {{ parse: string[], users: string[], repliedUser: boolean }} allowedMentions  as the Discord sender builds it
 */

/**
 * @param {{ clock: Clock, log?: Logger, echo?: boolean, guildId?: string, idSeed?: number,
 *   history?: (channelId: string, o: { limit: number, after?: string }) => Turn[],
 *   guildEmojis?: Map<string, { id: string, animated: boolean }> }} o
 *   echo: feed sends and reactions back to the Director (default true); history: answers fetchHistory/fetchMessage;
 *   guildEmojis: the guild's custom emotes (default none; G14 review: the emote repair scenario)
 */
function createSimTransport({ clock, log = nullLogger, echo = true, guildId = '0', idSeed = 0, history, guildEmojis }) {
  /** @type {DirectorLike|null} */
  let director = null;
  let seq = idSeed;
  /** @type {SentRecord[]} */
  const sent = [];
  /** @type {{ personaId: string, channelId: string, ts: number }[]} */
  const typing = [];
  /** @type {{ personaId: string, channelId: string, messageId: string, key: string, ts: number }[]} */
  const reactions = [];
  /** @type {{ personaId: string, status: PresenceStatus, ts: number }[]} */
  const statuses = [];

  /** @param {CoreEvent} ev */
  const feed = (ev) => {
    const d = director;
    if (!echo || !d) return;
    clock.setTimeout(() => {
      d.onEvent(ev).catch((e) => log.warn('sim : écho non traité', { type: ev.type, error: e instanceof Error ? e.name : 'erreur' }));
    }, 0);
  };

  /**
   * The Turn the gateway would build from our own message (§6.2: `<@id>` → `@Label`).
   * @param {string} personaId @param {string} channelId @param {SentRecord} rec
   * @returns {Turn|null}
   */
  const echoTurn = (personaId, channelId, rec) => {
    const d = director;
    if (!d) return null;
    const botId = d.people.botUserIdOf(personaId) ?? `sim-bot:${personaId}`;
    const personId = d.people.twinOf(personaId)?.personId ?? null;
    const ids = [...new Set([...rec.content.matchAll(/<@!?(\d+)>/g)].map((m) => m[1]))];
    const text = rec.content.replace(/<@!?(\d+)>/g, (_, id) => `@${d.people.label(id, null)}`).replace(/<a?:(\w+):\d+>/g, ':$1:');
    return {
      id: rec.id, channelId, parentId: null, guildId, seq: 0, ts: rec.ts, editedTs: null, deleted: false,
      author: { id: botId, kind: 'persona', personId, personaId },
      textRaw: rec.content, text,
      replyTo: rec.replyTo ? { id: rec.replyTo, authorId: null, excerpt: '' } : null,
      mentions: { userIds: ids, roleIds: [], everyone: false },
      media: [], reactions: [], isCommand: false, nonce: rec.nonce,
    };
  };

  /** @type {Transport} */
  const transport = {
    async sendTyping(personaId, channelId) {
      typing.push({ personaId, channelId, ts: clock.now() });
    },
    async send(personaId, channelId, m) {
      const ts = clock.now();
      const id = snowflakeAt(ts, seq++);
      const payload = buildPayload(m, m.nonce);
      /** @type {SentRecord} */
      const rec = {
        personaId, channelId, id, ts, replyTo: m.replyTo ?? null, nonce: m.nonce, content: m.content,
        mentionUserIds: [...(m.mentionUserIds ?? [])],
        allowedMentions: { parse: [...payload.allowedMentions.parse], users: [...payload.allowedMentions.users], repliedUser: payload.allowedMentions.repliedUser },
      };
      sent.push(rec);
      log.debug('sim : message', { persona: personaId, channel: channelId, id, nonce: m.nonce, chars: m.content.length });
      const turn = echoTurn(personaId, channelId, rec);
      if (turn) feed({ type: 'message', turn });
      return { id, ts };
    },
    async react(personaId, channelId, messageId, key) {
      reactions.push({ personaId, channelId, messageId, key, ts: clock.now() });
      const botId = director?.people.botUserIdOf(personaId);
      if (botId) feed({ type: 'reaction', channelId, messageId, key, userId: botId, add: true });
    },
    async setStatus(personaId, status) {
      statuses.push({ personaId, status, ts: clock.now() });
    },
    async fetchMessage(channelId, id) {
      return history?.(channelId, { limit: 1_000_000 }).find((t) => t.id === id) ?? null;
    },
    async fetchHistory(channelId, o) {
      return history?.(channelId, o) ?? [];
    },
    guildEmojis() {
      return new Map(guildEmojis ?? []);
    },
  };

  return Object.assign(transport, {
    sent, typing, reactions, statuses,
    /** Binds the Director whose events this transport feeds (src/main.js, sim/run.js). @param {DirectorLike} d */
    async start(d) {
      director = d;
    },
    /** Unbinds: later sends are recorded only. */
    async stop() {
      director = null;
    },
    /** @param {boolean} on */
    setEcho(on) {
      echo = on;
    },
  });
}

/** @typedef {ReturnType<typeof createSimTransport>} SimTransport */

module.exports = { createSimTransport, snowflakeAt };

'use strict';
/**
 * SYNTHETIC fake Discord for the WP13 tests: duck-typed discord.js clients, guild, channels and messages over one
 * shared in-memory "server". Nothing here touches the network or loads a token. Names and ids are fictional
 * (test/turns/helpers.js people: Camille, Alex, Sam, Léa; personas "exemple" and "lea-bot").
 */
const { EventEmitter } = require('node:events');
const { GlobalConfigSchema, PersonaConfigSchema } = require('../../src/data/schemas');
const { makeSecrets } = require('../../src/config/load');
const { createLogger } = require('../../src/obs/log');
const { IDS, peopleFile } = require('../turns/helpers');
const { People } = require('../../src/core/people');

/** @typedef {import('../../src/types').LoadedConfig} LoadedConfig */

const DISCORD_EPOCH = 1420070400000n;
const CH = Object.freeze({
  spam: IDS.spam, // "spam-de-bots"
  general: IDS.general, // "général" (ignored)
  thread: IDS.thread, // "spam-fil", a thread of spam
  control: '900000000000000104', // "bot-control"
  otherSpam: '900000000000000105', // "autre-spam"
});
const OTHER_GUILD = '900000000000000002';
/**
 * Fake tokens. Deliberately NOT token-shaped: the logger scrubs Discord-token shapes, so a leak of these would show
 * in the captured log lines.
 */
const FAKE_TOKENS = Object.freeze({
  exemple: `faux-jeton-exemple-${process.pid}`,
  'lea-bot': `faux-jeton-lea-${process.pid}`,
});

/** @param {number} ts @param {number} seq */
function snowflake(ts, seq) {
  return String(((BigInt(ts) - DISCORD_EPOCH) << 22n) + BigInt(seq));
}

/** A Collection-like Map (newest first when built from a fetch). @template T @param {[string, T][]} entries */
function collection(entries) {
  return new Map(entries);
}

/** A deferred promise. @template [T=void] */
function deferred() {
  /** @type {(v: T) => void} */
  let resolve = () => {};
  /** @type {(e: unknown) => void} */
  let reject = () => {};
  /** @type {Promise<T>} */
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Polls until fn() is truthy (real event loop turns). @param {() => unknown} fn */
async function waitFor(fn, tries = 200) {
  for (let i = 0; i < tries; i++) {
    if (fn()) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error('waitFor : condition jamais remplie');
}

/**
 * @typedef {object} MsgData  a stored message (shared by every client)
 * @property {string} id
 * @property {string} channelId
 * @property {string} guildId
 * @property {number} createdTimestamp
 * @property {number|null} editedTimestamp
 * @property {string} content
 * @property {{ id: string, bot: boolean, username: string }} author
 * @property {{ messageId: string, type?: number }|null} reference
 * @property {any[]} embeds
 * @property {string|null} nonce
 * @property {number} type
 * @property {number} flags  Discord MessageFlags bits (4096 = SuppressNotifications, our operator messages)
 */

class FakeWorld {
  /**
   * @param {{ start?: number }} [o]
   */
  constructor({ start = Date.UTC(2026, 9, 9, 19, 0) } = {}) {
    this.now = start;
    this.seq = 0;
    /** @type {Map<string, { id: string, name: string, parentId: string|null, isThread: boolean, guildId: string }>} */
    this.channels = new Map();
    this.addChannel({ id: CH.spam, name: 'spam-de-bots' });
    this.addChannel({ id: CH.general, name: 'général' });
    this.addChannel({ id: CH.control, name: 'bot-control' });
    this.addChannel({ id: CH.otherSpam, name: 'autre-spam' });
    this.addChannel({ id: CH.thread, name: 'spam-fil', parentId: CH.spam, isThread: true });
    /** @type {string[]} ids of the active threads */
    this.activeThreads = [CH.thread];
    /** @type {Map<string, MsgData>} */
    this.messages = new Map();
    /** @type {{ id: string, name: string, animated: boolean, available: boolean }[]} */
    this.emojis = [{ id: '700000000000000001', name: 'walter', animated: false, available: true }];
    /** @type {Map<string, FakeClient>} */
    this.clients = new Map();
    /** @type {{ personaId: string, channelId: string, payload: any, id: string }[]} */
    this.sent = [];
    /** @type {{ personaId: string, channelId: string, at: number }[]} */
    this.typing = [];
    /** @type {{ personaId: string, channelId: string, messageId: string, emoji: string }[]} */
    this.reacts = [];
    /** @type {{ personaId: string, status: string }[]} */
    this.presence = [];
    /** @type {{ personaId: string, channelId: string, opts: any }[]} */
    this.fetches = [];
    /** @type {Set<string>} personas whose reads fail (Missing Access) */
    this.failReads = new Set();
    /** @type {Set<string>} personas whose login fails */
    this.failLogin = new Set();
    /** @type {Map<string, Promise<void>>} personas whose login waits for this (a gateway that keeps reconnecting) */
    this.loginGates = new Map();
    /** @type {Promise<void>|null} when set, every history fetch waits for it */
    this.fetchGate = null;
    /** @type {Promise<void>|null} when set, every send waits for it */
    this.sendGate = null;
    /** @type {Map<string, string>} persona → token it logged in with */
    this.logins = new Map();
  }

  /** @param {{ id: string, name: string, parentId?: string|null, isThread?: boolean, guildId?: string }} c */
  addChannel({ id, name, parentId = null, isThread = false, guildId = IDS.guild }) {
    this.channels.set(id, { id, name, parentId, isThread, guildId });
  }

  /** @param {number} [ms] */
  tick(ms = 1000) {
    this.now += ms;
    return this.now;
  }

  /**
   * Stores a message (not delivered: see deliver()).
   * @param {{ channelId?: string, author?: string, bot?: boolean, content?: string, replyTo?: string|null, ts?: number,
   *   nonce?: string|null, embeds?: any[], guildId?: string, flags?: number }} o
   * @returns {MsgData}
   */
  post({ channelId = CH.spam, author = IDS.alex, bot = false, content = 'salut', replyTo = null, ts, nonce = null, embeds = [], guildId, flags = 0 }) {
    const at = ts ?? this.tick();
    const id = snowflake(at, ++this.seq);
    /** @type {MsgData} */
    const m = {
      id, channelId, guildId: guildId ?? this.channels.get(channelId)?.guildId ?? IDS.guild, createdTimestamp: at, editedTimestamp: null,
      content, author: { id: author, bot, username: `u${author.slice(-3)}` }, reference: replyTo ? { messageId: replyTo } : null,
      embeds, nonce, type: replyTo ? 19 : 0, flags,
    };
    this.messages.set(id, m);
    return m;
  }

  /** @param {string} personaId @param {string} userId */
  client(personaId, userId) {
    const c = new FakeClient(this, personaId, userId);
    this.clients.set(personaId, c);
    return c;
  }

  /** Clients that receive gateway events (connected, not excluded). @param {string[]} [only] */
  receivers(only) {
    return [...this.clients.values()].filter((c) => c.connected && (!only || only.includes(c.personaId)));
  }

  /** messageCreate on every connected client. @param {MsgData} m @param {{ only?: string[], wireNonce?: boolean }} [o] */
  deliver(m, { only } = {}) {
    for (const c of this.receivers(only)) c.emit('messageCreate', c.message(m));
  }

  /**
   * Edits (or embed-updates) a stored message and emits messageUpdate everywhere.
   * @param {string} id @param {{ content?: string, embeds?: any[], userEdit?: boolean }} o @param {{ only?: string[] }} [d]
   */
  update(id, { content, embeds, userEdit = true }, { only } = {}) {
    const m = /** @type {MsgData} */ (this.messages.get(id));
    const old = { ...m };
    if (content !== undefined) m.content = content;
    if (embeds !== undefined) m.embeds = embeds;
    if (userEdit) m.editedTimestamp = this.tick();
    for (const c of this.receivers(only)) c.emit('messageUpdate', c.message(old), c.message(m));
  }

  /** @param {string} id @param {{ only?: string[], partial?: boolean }} [o] */
  remove(id, { only, partial = true } = {}) {
    const m = /** @type {MsgData} */ (this.messages.get(id));
    this.messages.delete(id);
    for (const c of this.receivers(only)) {
      c.emit('messageDelete', partial ? { id: m.id, channelId: m.channelId, guildId: m.guildId, partial: true, author: null } : c.message(m));
    }
  }

  /** messageDeleteBulk (a moderator purge) of messages of one channel, as partials. @param {string[]} ids */
  removeBulk(ids) {
    const ms = ids.map((id) => /** @type {MsgData} */ (this.messages.get(id)));
    for (const id of ids) this.messages.delete(id);
    for (const c of this.receivers()) {
      const partials = collection(ms.map((m) => [m.id, { id: m.id, channelId: m.channelId, guildId: m.guildId, partial: true, author: null }]));
      c.emit('messageDeleteBulk', partials, c.channelView(ms[0].channelId));
    }
  }

  /**
   * @param {string} messageId @param {string} userId @param {string|{ id: string, name: string }} emoji
   * @param {boolean} add @param {{ only?: string[] }} [o]
   */
  react(messageId, userId, emoji, add, { only } = {}) {
    const m = /** @type {MsgData} */ (this.messages.get(messageId));
    const e = typeof emoji === 'string' ? { id: null, name: emoji } : emoji;
    for (const c of this.receivers(only)) {
      const msg = c.message(m);
      c.emit(add ? 'messageReactionAdd' : 'messageReactionRemove', { emoji: e, message: msg, partial: false }, { id: userId, bot: false });
    }
  }

  /** @param {string} channelId @param {string} userId @param {{ bot?: boolean, only?: string[] }} [o] */
  typingStart(channelId, userId, { bot = false, only } = {}) {
    const ts = this.tick(10);
    for (const c of this.receivers(only)) {
      c.emit('typingStart', { channel: c.channelView(channelId), user: { id: userId, bot }, startedTimestamp: ts, guild: { id: IDS.guild } });
    }
  }

  /** @param {string} personaId */
  disconnect(personaId) {
    const c = /** @type {FakeClient} */ (this.clients.get(personaId));
    c.connected = false;
    c.emit('shardDisconnect', { code: 1006 }, 0);
  }
}

class FakeClient extends EventEmitter {
  /** @param {FakeWorld} world @param {string} personaId @param {string} userId */
  constructor(world, personaId, userId) {
    super();
    this.world = world;
    this.personaId = personaId;
    this.connected = false;
    this.destroyed = false;
    this.user = {
      id: userId,
      /** @param {{ status: string }} p */
      setPresence: (p) => {
        world.presence.push({ personaId, status: p.status });
      },
    };
    /** @type {Map<string, any>} */
    const views = new Map();
    for (const id of world.channels.keys()) views.set(id, this.channelView(id));
    this.views = views;
    const guild = {
      id: IDS.guild,
      name: 'serveur de test',
      channels: {
        cache: new Map([...views].filter(([id]) => !world.channels.get(id)?.isThread && world.channels.get(id)?.guildId === IDS.guild)),
        fetchActiveThreads: async () => ({ threads: collection(world.activeThreads.map((id) => [id, this.channelView(id)])) }),
      },
      emojis: { fetch: async () => collection(world.emojis.map((e) => [e.id, { ...e, guild: { id: IDS.guild } }])) },
      roles: { cache: new Map() },
    };
    this.guild = guild;
    this.guilds = { cache: new Map([[IDS.guild, guild]]) };
    this.channels = {
      cache: views,
      /** @param {string} id */
      fetch: async (id) => {
        const v = views.get(id) ?? (world.channels.has(id) ? this.channelView(id) : null);
        if (!v) throw Object.assign(new Error('Unknown Channel'), { code: 10003, status: 404 });
        return v;
      },
    };
  }

  /** @param {string} token */
  async login(token) {
    if (this.world.failLogin.has(this.personaId)) throw Object.assign(new Error('An invalid token was provided.'), { code: 'TokenInvalid' });
    this.world.logins.set(this.personaId, token);
    const gate = this.world.loginGates.get(this.personaId);
    if (gate) await gate;
    setImmediate(() => {
      this.connected = true;
      this.emit('clientReady', this);
    });
    return token.slice(0, 0);
  }

  isReady() {
    return this.connected;
  }

  destroy() {
    this.destroyed = true;
    this.connected = false;
  }

  /** @param {string} id */
  channelView(id) {
    const world = this.world;
    const client = this;
    const c = world.channels.get(id);
    if (!c) return null;
    const cached = this.views?.get(id);
    if (cached) return cached;
    const view = {
      id: c.id,
      name: c.name,
      guildId: c.guildId,
      parentId: c.parentId,
      get parent() {
        return c.parentId ? client.channelView(c.parentId) : null;
      },
      isThread: () => c.isThread,
      isTextBased: () => true,
      isDMBased: () => false,
      messages: {
        /** @param {any} arg */
        fetch: async (arg) => {
          world.fetches.push({ personaId: client.personaId, channelId: id, opts: arg });
          if (world.failReads.has(client.personaId)) throw Object.assign(new Error('Missing Access'), { code: 50001, status: 403 });
          if (world.fetchGate) await world.fetchGate;
          if (typeof arg === 'string') {
            const m = world.messages.get(arg);
            if (!m || m.channelId !== id) throw Object.assign(new Error('Unknown Message'), { code: 10008, status: 404 });
            return client.message(m);
          }
          const { limit = 50, before = null } = arg ?? {};
          const list = [...world.messages.values()]
            .filter((m) => m.channelId === id && (!before || BigInt(m.id) < BigInt(before)))
            .sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : -1))
            .slice(0, limit);
          return collection(list.map((m) => [m.id, client.message(m)]));
        },
        /** @param {string} messageId @param {string} emoji */
        react: async (messageId, emoji) => {
          world.reacts.push({ personaId: client.personaId, channelId: id, messageId, emoji });
        },
      },
      /** @param {any} payload */
      send: async (payload) => {
        // the message exists (and may come back through the gateway) before the REST response resolves
        const m = world.post({
          channelId: id, author: client.user.id, bot: true, content: payload.content, replyTo: payload.reply?.messageReference ?? null,
          nonce: payload.nonce ?? null, flags: payload.flags ?? 0,
        });
        world.sent.push({ personaId: client.personaId, channelId: id, payload, id: m.id });
        if (world.sendGate) await world.sendGate;
        return client.message(m);
      },
      sendTyping: async () => {
        world.typing.push({ personaId: client.personaId, channelId: id, at: world.now });
      },
    };
    this.views?.set(id, view);
    return view;
  }

  /** A discord.js-like Message as this client sees it. @param {MsgData} m */
  message(m) {
    const client = this;
    return {
      ...m,
      partial: false,
      member: null,
      attachments: new Map(),
      stickers: new Map(),
      mentions: { users: new Map(), members: null, repliedUser: null },
      reactions: { cache: new Map() },
      get channel() {
        return client.channelView(m.channelId);
      },
      fetch: async () => client.message(/** @type {MsgData} */ (client.world.messages.get(m.id) ?? m)),
    };
  }
}

/**
 * Config of the tests: two enabled personas with (fake) tokens, Alex is the owner.
 * @param {{ global?: Record<string, unknown>, personas?: Record<string, unknown>[], dryRun?: boolean }} [o]
 * @returns {LoadedConfig}
 */
function makeConfig({ global = {}, personas, dryRun = false } = {}) {
  const g = GlobalConfigSchema.parse({
    version: 2, guildId: IDS.guild, dryRun, ignoreChannels: ['^(?!.*spam).*$'],
    admin: { ownerIds: [IDS.alex], controlChannel: 'bot-control' },
    ...global,
  });
  const ps = (personas ?? [
    { version: 2, id: 'exemple', enabled: true, personId: 'camille', botAliases: ['cam-bot'], discord: { botUserId: IDS.botCamille } },
    { version: 2, id: 'lea-bot', enabled: true, personId: 'lea', discord: { botUserId: IDS.botLea } },
  ]).map((p) => PersonaConfigSchema.parse(p));
  return {
    global: g,
    personas: ps,
    secrets: makeSecrets(new Map(), new Map(Object.entries(FAKE_TOKENS))),
    sources: { global: 'config.json', personas: [], migrated: [] },
  };
}

/** @param {LoadedConfig} config */
function makePeople(config) {
  return People.load(peopleFile(), config.personas);
}

/** A logger that keeps every line (to check that no text or token leaks). */
function captureLog(level = /** @type {import('../../src/types').LogLevel} */ ('debug')) {
  /** @type {string[]} */
  const lines = [];
  return { lines, log: createLogger({ level, sink: (l) => lines.push(l) }) };
}

module.exports = { FakeWorld, FakeClient, CH, OTHER_GUILD, FAKE_TOKENS, IDS, snowflake, deferred, waitFor, makeConfig, makePeople, captureLog };

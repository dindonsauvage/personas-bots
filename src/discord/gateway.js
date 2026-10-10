'use strict';
/**
 * Discord ingest and Transport (SPEC §5, §6.1, §3 Transport). One discord.js client per enabled persona that has a
 * token (env DISCORD_TOKEN_<PERSONA> or the tolerated inline token, via loadConfig's secrets; never logged).
 *
 * Ingest (§5 steps 1-2):
 * - Every client listens. Events are deduplicated by (type, id, editedTs) in an LRU of 20k, so whichever client
 *   delivers first is the listener and failover is automatic. Edits also key on a content fingerprint (two embed
 *   updates of one message share editedTs); reactions are deduplicated by state (an add only passes if that user's
 *   reaction is not already on), so a human toggling a reaction is never mistaken for a duplicate.
 * - Only the configured guild; a channel is processed only if `allowedForAny(channel)`. The control channel
 *   (`admin.controlChannel`) is read for owner commands only, never handed on. A message of any other channel of the
 *   guild only reaches the target's `onActivity` (author id, time: presence), never as a turn.
 * - Events are processed in order per channel (one promise chain per channel): normalized (core/normalize) and handed
 *   to the target (the Director, `onEvent`) as CoreEvents. The target applies them to the shared transcript (it owns
 *   the TranscriptStore: one per process, since seq is assigned there). The gateway only READS that TranscriptStore
 *   (reply excerpts, the author of a deleted / reacted message, whether an update changed the content), except for
 *   reply anchors, which it caches there (§6.1). An embed-only update is an `edit` with `contentChanged: false`.
 * - Our personas' own messages come back with the claim nonce (`claimId.partIdx`) even when another bot's client
 *   delivered the echo or it arrived before the REST response (sender.js NonceRegistry). Operator messages (admin
 *   replies) are never handed on: admin nonce live, sender.js OPERATOR_FLAG in the history read after a restart.
 * - Every allowed channel seen is registered with the target (`registerChannel`: names for the policy, modes, traces).
 *
 * Bootstrap (§6.1), once, after the clients are ready (all of them, or `readyTimeoutMs`):
 * - `ready` CoreEvent with every bot user id (registered in People first, so our bots classify as personas); it is
 *   sent again, with the full map, if a client connects later;
 * - the guild emojis are loaded (emojis.js);
 * - for each allowed text channel and each allowed active thread (`guild.channels.fetchActiveThreads()`): persisted
 *   turns are loaded (TranscriptStore.get), then the gap since `lastSeenId` is fetched (the newest `gapFillMax` = 500
 *   messages after it), or the last `bootstrapFetch` = 100 messages when there is none; missing reply targets are
 *   fetched once and cached as anchors; the batch goes to `target.bootstrap(channelId, turns)` (TranscriptStore.bootstrap
 *   plus the "unanswered ping < 5 min" exception: bootstrapped turns never tick), or, for a target without it, as
 *   `{ type: 'message', turn, bootstrap: true }` events.
 * - Live events of a channel are buffered until that channel's history is merged, then processed in arrival order.
 *   A live message that the history fetch also returned is left out of the merge: it stays live and keeps its tick.
 *   Typing events of a buffered channel are dropped (stale by then).
 *
 * Gap fill after a new session (AMENDMENTS A8.8): a client whose session could not be resumed comes back with a new
 * one (discord.js re-identifies and emits `shardReady` again; a resumed session replays what it missed and emits
 * `shardResume`). Events sent while it was away are lost for it. If no other client was connected all along (a host
 * network outage takes every client down together), every allowed channel is filled again exactly as at boot (the
 * newest `gapFillMax` messages after `lastSeenId`, live events of the channel buffered meanwhile), one pass at a time.
 * The guild emojis are loaded again then (and retried with a back-off) while their first load failed.
 *
 * Transport (sender.js for the writes): sendTyping (+ startTyping / stopTyping, the transport-owned 8 s loop), send,
 * react, setStatus, fetchMessage, fetchHistory, guildEmojis; plus channelInfo for the Director. Reads (fetches) go
 * through any ready client, the next one on failure. dryRun: see sender.js. Never logs message text or tokens.
 */
const crypto = require('node:crypto');
const { fromDiscord } = require('../core/normalize');
const { createChannelPolicy } = require('../core/channelPolicy');
const { compareIds } = require('../core/transcript');
const { nullLogger } = require('../obs/log');
const { createEmojiCache, reactionKey, vals, errName } = require('./emojis');
const { createSender, NonceRegistry, ADMIN_NONCE_PREFIX, hasOperatorFlag } = require('./sender');
const { createAdmin } = require('./admin');

/** @typedef {import('../types').Turn} Turn */
/** @typedef {import('../types').CoreEvent} CoreEvent */
/** @typedef {import('../types').Clock} Clock */
/** @typedef {import('../types').TimerHandle} TimerHandle */
/** @typedef {import('../types').Logger} Logger */
/** @typedef {import('../types').LoadedConfig} LoadedConfig */
/** @typedef {import('../types').PersonaId} PersonaId */
/** @typedef {import('../types').SendRequest} SendRequest */
/** @typedef {import('../types').PresenceStatus} PresenceStatus */
/** @typedef {import('../store/repos').Store} Store */
/** @typedef {import('../core/people').People} People */
/** @typedef {import('../core/transcript').TranscriptStore} TranscriptStore */
/** @typedef {import('../core/transcript').ChannelTranscript} ChannelTranscript */
/** @typedef {import('../core/channelPolicy').ChannelPolicy} ChannelPolicy */
/** @typedef {import('../core/channelPolicy').ChannelInfo} ChannelInfo */

/**
 * The subset of a discord.js Client used here (duck-typed: tests pass fakes). Channels, guilds and messages are
 * discord.js objects read through the shapes core/normalize.js documents.
 * @typedef {object} ClientLike
 * @property {(event: string, fn: (...args: any[]) => void) => unknown} on
 * @property {(token: string) => Promise<unknown>} login
 * @property {() => unknown} destroy
 * @property {() => boolean} [isReady]
 * @property {{ id: string, setPresence?: (p: { status: string }) => unknown }|null} [user]
 * @property {{ cache: { get(id: string): any, values(): Iterable<any> }, fetch(id: string): Promise<any> }} channels
 * @property {{ cache: { get(id: string): any, values(): Iterable<any> } }} guilds
 */

/**
 * @typedef {object} ClientState
 * @property {PersonaId} personaId
 * @property {ClientLike} client
 * @property {boolean} ready
 * @property {Promise<void>} settled  resolves at the first ready, or when the login fails
 * @property {() => void} settle
 * @property {boolean} wasReady  the first `clientReady` came (a later `shardReady` is a new session, A8.8)
 * @property {number|null} upSince  since when it has received every event (its first ready, or its last new session)
 * @property {number|null} downAt  when it lost the gateway (disconnect, reconnecting, invalidated); null while connected
 */

/** @typedef {(ev: CoreEvent) => (void|Promise<unknown>)} EventSink */

/**
 * @typedef {object} RegisteredChannel  what registerChannel receives (core/director.js Director#registerChannel)
 * @property {string} id
 * @property {string|null} name
 * @property {string|null} parentId
 * @property {string|null} parentName
 * @property {boolean} isThread
 */

/**
 * What start() hands events to: the Director, or a bare `onEvent` function.
 * @typedef {object} EventTarget
 * @property {EventSink} onEvent
 * @property {(channelId: string, turns: Turn[]) => Promise<unknown>} [bootstrap]  merges a channel's history
 *   (TranscriptStore.bootstrap + the §6.1 ping exception); without it each fetched turn comes as a `message` event
 *   flagged `bootstrap`
 * @property {(c: RegisteredChannel) => void} [registerChannel]  channel names (without it: written to store.channels)
 * @property {(ev: { channelId: string, userId: string, ts: number, bot: boolean }) => void} [onActivity]  a message in a
 *   channel the engine does not process: presence only (core/director.js Director#onActivity: ids and time, no text)
 * @property {TranscriptStore} [transcripts]  the target's TranscriptStore, read by the gateway (createGateway's
 *   `transcripts` option wins)
 */

/** §5: intents and partials, by discord.js enum name. User is added so that a reaction removed by an uncached user is not dropped. */
const INTENTS = Object.freeze(['Guilds', 'GuildMessages', 'MessageContent', 'GuildMessageReactions', 'GuildMessageTyping', 'GuildExpressions']);
const PARTIALS = Object.freeze(['Message', 'Channel', 'Reaction', 'User']);

/** discord.js v14 event names (Events.*), as strings so that tests need no discord.js. */
const EV = Object.freeze({
  ready: 'clientReady', messageCreate: 'messageCreate', messageUpdate: 'messageUpdate', messageDelete: 'messageDelete',
  messageDeleteBulk: 'messageDeleteBulk', reactionAdd: 'messageReactionAdd', reactionRemove: 'messageReactionRemove',
  typingStart: 'typingStart', emojiCreate: 'emojiCreate', emojiUpdate: 'emojiUpdate', emojiDelete: 'emojiDelete',
  shardDisconnect: 'shardDisconnect', shardReconnecting: 'shardReconnecting', shardResume: 'shardResume',
  shardReady: 'shardReady', invalidated: 'invalidated', error: 'error', warn: 'warn',
});

const DEDUPE_MAX = 20_000;
/** Guild emojis whose first load failed are loaded again after this, doubling up to EMOJI_RETRY_MAX_MS. */
const EMOJI_RETRY_MIN_MS = 60_000;
const EMOJI_RETRY_MAX_MS = 30 * 60_000;
const ANCHOR_MEMORY = 5_000;
const MAX_ANCHORS_PER_CHANNEL = 50;
const PAGE = 100;
const REFERENCE_FORWARD = 1;

/**
 * @template V
 * @param {Map<string, V>} m @param {string} k @param {V} v @param {number} max
 */
function remember(m, k, v, max) {
  m.delete(k);
  m.set(k, v);
  if (m.size > max) m.delete(/** @type {string} */ (m.keys().next().value));
}

/** Discord "Unknown Channel" / "Unknown Message", or an HTTP 404: definitive, no other client will do better. @param {unknown} e */
function isNotFound(e) {
  const err = /** @type {{ code?: unknown, status?: unknown }|null} */ (e);
  return err?.code === 10003 || err?.code === 10008 || err?.status === 404;
}

/**
 * Event deduplication across the clients (§5).
 */
class Dedupe {
  /** @param {number} [max] */
  constructor(max = DEDUPE_MAX) {
    this.max = max;
    /** @type {Map<string, true>} */
    this.keys = new Map();
    /** @type {Map<string, boolean>} "message|user|emoji" → reaction on */
    this.reactions = new Map();
  }

  /** True the first time a key is seen. @param {string} key */
  first(key) {
    if (this.keys.has(key)) return false;
    remember(this.keys, key, true, this.max);
    return true;
  }

  /**
   * True when the event changes that user's reaction state (every client sends each add and each remove).
   * @param {string} messageId @param {string} userId @param {string} key @param {boolean} add
   */
  reaction(messageId, userId, key, add) {
    const k = `${messageId}|${userId}|${key}`;
    if (this.reactions.get(k) === add) return false;
    remember(this.reactions, k, add, this.max);
    return true;
  }
}

/**
 * @typedef {object} Job
 * @property {string|null} messageId  a new message (left out of the bootstrap merge while buffered)
 * @property {boolean} ephemeral  dropped instead of buffered (typing)
 * @property {() => Promise<void>} run  never rejects
 */

/**
 * One ordered processing chain per channel, with the bootstrap buffer (§6.1): before the bootstrap plan is known
 * every channel waits; then the planned channels wait until their history is merged, the others run at once.
 */
class Lanes {
  constructor() {
    /** @type {Map<string, { chain: Promise<void>, buffer: Job[], wait: boolean }>} */
    this.map = new Map();
    this.planned = false;
    /** @type {Set<string>} */
    this.waiting = new Set();
    this.running = 0;
    /** @type {(() => void)[]} */
    this.waiters = [];
  }

  /** @param {string} ch */
  lane(ch) {
    let l = this.map.get(ch);
    if (!l) {
      l = { chain: Promise.resolve(), buffer: [], wait: !this.planned || this.waiting.has(ch) };
      this.map.set(ch, l);
    }
    return l;
  }

  /** @param {string} ch @param {Job} job */
  push(ch, job) {
    const l = this.lane(ch);
    if (!l.wait) this.chain(l, job);
    else if (!job.ephemeral) l.buffer.push(job);
  }

  /** @param {{ chain: Promise<void> }} l @param {Job} job */
  chain(l, job) {
    this.running++;
    l.chain = l.chain.then(job.run).finally(() => {
      if (--this.running === 0) for (const w of this.waiters.splice(0)) w();
    });
  }

  /** @param {Iterable<string>} channelIds the channels that will be bootstrapped */
  plan(channelIds) {
    this.planned = true;
    this.waiting = new Set(channelIds);
    for (const ch of [...this.map.keys()]) if (!this.waiting.has(ch)) this.release(ch);
  }

  /**
   * Buffers the new events of these channels again (gap fill after a new session, A8.8) until `release`. Jobs already
   * running finish.
   * @param {Iterable<string>} channelIds
   */
  hold(channelIds) {
    for (const ch of channelIds) {
      this.waiting.add(ch);
      this.lane(ch).wait = true;
    }
  }

  /** Channels whose events are buffered. @returns {string[]} */
  held() {
    return [...this.waiting];
  }

  /** @param {string} ch */
  release(ch) {
    this.waiting.delete(ch);
    const l = this.lane(ch);
    l.wait = false;
    for (const job of l.buffer.splice(0)) this.chain(l, job);
  }

  /** Ids of the new messages buffered for a channel. @param {string} ch @returns {Set<string>} */
  pendingMessageIds(ch) {
    return new Set((this.map.get(ch)?.buffer ?? []).map((j) => j.messageId).filter((x) => x !== null));
  }

  /** Resolves when no job is running (buffered jobs do not count). @returns {Promise<void>} */
  idle() {
    return this.running === 0 ? Promise.resolve() : new Promise((resolve) => this.waiters.push(resolve));
  }
}

/** A Map whose get() reads a live source (normalize's channelNames accepts a Map). */
class LiveNames extends Map {
  /** @param {(id: string) => string|undefined} fn */
  constructor(fn) {
    super();
    this.fn = fn;
  }

  /** @param {string} id */
  get(id) {
    return this.fn(id);
  }
}

/**
 * Policy view of a discord.js channel or thread.
 * @param {any} ch
 * @returns {ChannelInfo}
 */
function channelInfo(ch) {
  const isThread = typeof ch?.isThread === 'function' ? Boolean(ch.isThread()) : false;
  return { name: ch?.name ?? null, parentName: isThread ? ch?.parent?.name ?? null : null, isThread };
}

/** @param {any} ch */
function isTextChannel(ch) {
  if (!ch?.messages) return false;
  return typeof ch.isTextBased === 'function' ? Boolean(ch.isTextBased()) : true;
}

/**
 * Content fingerprint of a message update (part of the edit dedupe key).
 * @param {any} m
 */
function fingerprint(m) {
  const embeds = vals(m?.embeds).map((/** @type {any} */ e) => `${e.url ?? e.data?.url ?? ''}|${e.title ?? e.data?.title ?? ''}|${e.description ?? e.data?.description ?? ''}`);
  const files = vals(m?.attachments).map((/** @type {any} */ a) => a.id ?? a.url ?? '');
  return crypto.createHash('sha1').update(`${m?.content ?? ''}\u0000${embeds.join('\n')}\u0000${files.join(',')}`).digest('base64url').slice(0, 12);
}

/**
 * Whether an update is a user edit, from discord.js's old and new message (when the stored turn is not at hand).
 * @param {any} old @param {any} msg
 */
function isUserEdit(old, msg) {
  const ts = msg.editedTimestamp ?? null;
  if (ts !== null && ts !== (old?.editedTimestamp ?? null)) return true;
  return Boolean(old && !old.partial && typeof old.content === 'string' && old.content !== msg.content);
}

/**
 * Whether an update changes a stored turn's content: the rule of ChannelTranscript.update ('edit', not 'embedOnly').
 * @param {Turn} cur stored @param {Turn} next
 */
function isContentChange(cur, next) {
  if (next.textRaw !== cur.textRaw) return true;
  const visible = next.text !== cur.text || next.media.length !== cur.media.length
    || next.media.some((m, i) => m.kind !== cur.media[i].kind || m.label !== cur.media[i].label);
  return visible && next.editedTs !== null && next.editedTs !== cur.editedTs;
}

/**
 * The newest messages of a channel, at most `limit`, all after `after` when given (gap filling: the NEWEST messages
 * after the cursor, so a gap longer than `limit` loses its oldest part, not the recent context). Ascending ids.
 * @param {any} channel a discord.js text channel (messages.fetch)
 * @param {{ limit: number, after?: string|null }} o
 * @returns {Promise<any[]>}
 */
async function fetchRecent(channel, { limit, after = null }) {
  /** @type {any[]} */
  const out = [];
  /** @type {string|null} */
  let before = null;
  while (out.length < limit) {
    const n = Math.min(PAGE, limit - out.length);
    /** @type {any[]} */
    const batch = vals(await channel.messages.fetch(before ? { limit: n, before } : { limit: n }));
    let done = batch.length < n;
    for (const m of batch) {
      if (after && compareIds(m.id, after) <= 0) done = true;
      else out.push(m);
    }
    if (done || batch.length === 0) break;
    before = batch.reduce((/** @type {string} */ min, m) => (compareIds(m.id, min) < 0 ? m.id : min), String(batch[0].id));
  }
  return out.sort((a, b) => compareIds(a.id, b.id));
}

/** @param {PersonaId} _personaId @returns {ClientLike} */
function defaultCreateClient(_personaId) {
  const { Client, GatewayIntentBits, Partials } = require('discord.js');
  const bits = /** @type {Record<string, number>} */ (/** @type {unknown} */ (GatewayIntentBits));
  const parts = /** @type {Record<string, number>} */ (/** @type {unknown} */ (Partials));
  return /** @type {ClientLike} */ (/** @type {unknown} */ (new Client({
    intents: INTENTS.map((n) => bits[n]),
    partials: PARTIALS.map((n) => parts[n]),
    allowedMentions: { parse: [], repliedUser: false },
    failIfNotExists: false,
  })));
}

/**
 * Normalizes start()'s argument (methods bound, so a Director instance can be passed as is).
 * @param {EventSink|EventTarget|null|undefined} t
 * @returns {Required<Pick<EventTarget, 'onEvent'>> & Omit<EventTarget, 'onEvent'>}
 */
function toTarget(t) {
  if (typeof t === 'function') return { onEvent: t };
  if (!t || typeof t.onEvent !== 'function') throw new TypeError('start() attend le directeur (onEvent) ou une fonction');
  const isStore = typeof t.transcripts?.get === 'function' && typeof t.transcripts?.bootstrap === 'function';
  return {
    onEvent: t.onEvent.bind(t),
    ...(typeof t.bootstrap === 'function' ? { bootstrap: t.bootstrap.bind(t) } : {}),
    ...(typeof t.registerChannel === 'function' ? { registerChannel: t.registerChannel.bind(t) } : {}),
    ...(typeof t.onActivity === 'function' ? { onActivity: t.onActivity.bind(t) } : {}),
    ...(isStore ? { transcripts: t.transcripts } : {}),
  };
}

/**
 * @param {{
 *   config: LoadedConfig,
 *   people: People,
 *   clock: Clock,
 *   log?: Logger,
 *   store?: Store|null,
 *   transcripts?: TranscriptStore|null,
 *   policy?: ChannelPolicy,
 *   llm?: { budget(): { usdToday: number, level: number, dailyUsd: number }, breakerState?(route?: string): string }|null,
 *   createClient?: (personaId: PersonaId) => ClientLike,
 *   readyTimeoutMs?: number,
 *   knownModes?: readonly string[],
 *   memory?: { forget(who: string): number }|null,
 * }} o
 *   people: the shared People (bot user ids are registered in it at ready).
 *   store: lastSeenId, channel names (without a registerChannel target), mutes and the other admin state; null
 *     works (no gap fill, inert admin).
 *   transcripts: the TranscriptStore the target applies events to (read here, anchors cached in it); default: the
 *     target's own `transcripts`; none = no reply excerpts from history, no anchors.
 *   policy: default createChannelPolicy over the enabled personas.
 *   createClient: discord.js Client factory (tests pass fakes; nothing connects before start()).
 *   memory: persona/memory.js Memory, for `pb forget` (A8.9); null: the admin deletes the store's facts only.
 */
function createGateway({
  config, people, clock, log = nullLogger, store = null, transcripts = null, policy, llm = null,
  createClient = defaultCreateClient, readyTimeoutMs = 30_000, knownModes, memory = null,
}) {
  if (!people) throw new Error('createGateway : `people` (core/people.js) est requis');
  const g = config.global;
  const enabled = config.personas.filter((p) => p.enabled);
  const pol = policy ?? createChannelPolicy({ global: g, personas: enabled });
  const nonces = new NonceRegistry();
  const emojis = createEmojiCache({ log });
  const dedupe = new Dedupe();
  const lanes = new Lanes();
  /** @type {Map<PersonaId, ClientState>} */
  const clients = new Map();
  /** @type {Map<string, true>} reply targets already fetched (or missing) */
  const anchorTried = new Map();
  /** @type {Map<string, string>} channel id → "name|parent" last registered */
  const noted = new Map();
  /** @type {string|null} */
  let guildId = g.guildId;
  /** @type {ReturnType<typeof toTarget>} */
  let target = { onEvent: () => {} };
  /** @type {TranscriptStore|null} read only, except for anchors */
  let tstore = transcripts;
  let started = false;
  let stopped = false;
  let readyEmitted = false;
  let bootstrapped = 0;
  /** the boot bootstrap is over: a new session from now on needs a gap fill (A8.8) */
  let bootstrapDone = false;
  /** a new session came during the boot bootstrap: fill once it is over */
  let refillAfterBoot = false;
  /** @type {Promise<void>|null} the gap fill in progress */
  let refilling = null;
  let refillAgain = false;
  let refills = 0;
  /** @type {TimerHandle|null} */
  let emojiRetry = null;
  let emojiRetryMs = EMOJI_RETRY_MIN_MS;

  const channelNames = new LiveNames((id) => findChannel(id)?.name ?? undefined);

  /** @param {ClientState} s */
  function isUp(s) {
    return s.ready && (typeof s.client.isReady === 'function' ? s.client.isReady() : true);
  }

  /** Ready clients, in persona order (the first one is the default reader). */
  function readers() {
    return [...clients.values()].filter(isUp);
  }

  /** @param {PersonaId} personaId */
  function clientOf(personaId) {
    const s = clients.get(personaId);
    return s && isUp(s) ? s.client : null;
  }

  /**
   * Runs a read on the first ready client, the next one on failure ("not found" is final).
   * @template T
   * @param {(c: ClientLike) => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async function withReader(fn) {
    /** @type {unknown} */
    let last = null;
    for (const s of readers()) {
      try {
        return await fn(s.client);
      } catch (e) {
        if (isNotFound(e)) throw e;
        last = e;
        log.debug('lecture Discord en échec, client suivant', { persona: s.personaId, error: errName(e) });
      }
    }
    throw last ?? new Error('aucun client Discord prêt');
  }

  /** @param {string} id @returns {any} */
  function findChannel(id) {
    for (const s of clients.values()) {
      const ch = s.client.channels.cache.get(id);
      if (ch) return ch;
    }
    return null;
  }

  /** @param {ClientLike} c @param {string} id */
  async function channelIn(c, id) {
    const ch = c.channels.cache.get(id) ?? await c.channels.fetch(id);
    if (!isTextChannel(ch)) throw Object.assign(new Error('salon illisible'), { code: 10003 });
    return ch;
  }

  /** @param {any} msg */
  async function channelOf(msg) {
    if (msg.channel) return msg.channel;
    try {
      return findChannel(msg.channelId) ?? await withReader((c) => channelIn(c, msg.channelId));
    } catch {
      return null;
    }
  }

  /** @param {ClientLike} c @returns {any} */
  function guildOf(c) {
    return guildId ? c.guilds.cache.get(guildId) ?? null : null;
  }

  /** @param {string|null|undefined} gid */
  function isOurGuild(gid) {
    return Boolean(gid) && (guildId === null || gid === guildId);
  }

  /** @param {any} msg @returns {Promise<any>} */
  async function ensureFull(msg) {
    if (!msg?.partial) return msg;
    try {
      return await msg.fetch();
    } catch {
      return null;
    }
  }

  /**
   * Registers a channel with the target (names for the policy, the modes and the trace line), once per name.
   * @param {any} ch
   */
  function noteChannel(ch) {
    const info = channelInfo(ch);
    const id = String(ch.id);
    const key = `${info.name ?? ''}|${info.parentName ?? ''}`;
    if (noted.get(id) === key) return;
    noted.set(id, key);
    /** @type {RegisteredChannel} */
    const c = { id, name: info.name ?? null, parentId: info.isThread ? ch.parentId ?? null : null, parentName: info.parentName ?? null, isThread: Boolean(info.isThread) };
    try {
      if (target.registerChannel) target.registerChannel(c);
      else store?.channels.upsert({ id: c.id, name: c.name, parentId: c.parentId });
    } catch (e) {
      log.warn('salon non enregistré', { channel: id, error: errName(e) });
    }
  }

  /**
   * @param {any} msg a full discord.js message
   * @param {ClientLike} client
   * @param {(id: string) => Turn|null|undefined} lookup reply targets
   */
  function toTurn(msg, client, lookup) {
    return fromDiscord(msg, {
      people, guild: guildOf(client), guildId: guildId ?? undefined, channelNames, tz: g.timeZone, lookup,
    });
  }

  /** The stored turn (RAM ring or anchor) of a message, if the channel's transcript has it. @param {string} channelId @param {string} id */
  function stored(channelId, id) {
    return tstore?.get(channelId).get(id) ?? null;
  }

  /** @param {string} channelId @returns {(id: string) => Turn|null} */
  function liveLookup(channelId) {
    return (id) => stored(channelId, id);
  }

  /** @param {CoreEvent} ev */
  async function emit(ev) {
    try {
      await target.onEvent(ev);
    } catch (e) {
      log.warn('événement non traité par le directeur', { type: ev.type, error: errName(e) });
    }
  }

  /**
   * Fetches a reply target once and caches it as an anchor (§6.1). @returns {Promise<boolean>} cached
   * @param {string} channelId @param {string} id @param {ChannelTranscript} tr
   */
  async function fetchAnchor(channelId, id, tr) {
    if (tr.get(id) || anchorTried.has(id)) return false;
    remember(anchorTried, id, true, ANCHOR_MEMORY);
    try {
      const msg = await withReader(async (c) => (await channelIn(c, channelId)).messages.fetch(id));
      const reader = readers()[0];
      const t = msg && reader ? toTurn(msg, reader.client, (x) => tr.get(x) ?? null) : null;
      if (!t || t.deleted || (t.author.kind === 'persona' && hasOperatorFlag(msg))) return false;
      tr.addAnchor(t);
      return true;
    } catch (e) {
      if (!isNotFound(e)) log.debug('message cité non récupéré', { channel: channelId, error: errName(e) });
      return false;
    }
  }

  /** @param {any} msg @returns {string|null} id of the message it replies to (not a forward) */
  function replyTargetOf(msg) {
    const ref = msg?.reference;
    return ref?.messageId && ref.type !== REFERENCE_FORWARD ? String(ref.messageId) : null;
  }

  /** The persona that wrote a message, from the transcript, else from the discord.js message. @param {string} channelId @param {any} msg */
  function personaAuthor(channelId, msg) {
    const t = stored(channelId, String(msg.id));
    if (t) return t.author.kind === 'persona' ? t.author.personaId : null;
    if (!msg.author?.id) return null;
    const c = people.classify(msg.author.id);
    return c.kind === 'persona' ? c.personaId : null;
  }

  /**
   * A message of a channel the engine does not process: presence only (the twin's ELSEWHERE and "a human posted on the
   * server" are guild-wide, §8.7, §16). Ids and time, never text.
   * @param {any} msg
   */
  function noteActivity(msg) {
    if (!target.onActivity) return;
    try {
      target.onActivity({
        channelId: String(msg.channelId), userId: String(msg.author.id), ts: Number(msg.createdTimestamp ?? clock.now()), bot: Boolean(msg.author.bot),
      });
    } catch (e) {
      log.warn('activité non transmise', { channel: String(msg.channelId), error: errName(e) });
    }
  }

  // ───────────────────────────── event handlers (run in the channel's lane) ─────────────────────────────

  /** @param {ClientState} s @param {any} raw */
  async function handleMessage(s, raw) {
    const msg = await ensureFull(raw);
    if (!msg?.author?.id) return;
    const channel = await channelOf(msg);
    if (!channel) return;
    const info = channelInfo(channel);
    const allowed = pol.allowedForAny(info);
    const control = admin.isControlChannel(info);
    const who = people.classify(msg.author.id);
    // our bots post outside the allowed channels only as operators (admin replies): not activity
    if (!allowed && who.kind !== 'persona') noteActivity(msg);
    if (!allowed && !control) return;
    /** @type {string|null} */
    let nonce = null;
    if (who.kind === 'persona' && who.personaId) {
      nonce = nonces.resolve(who.personaId, msg.channelId, msg.id, msg.nonce == null ? null : String(msg.nonce));
      if (nonce?.startsWith(ADMIN_NONCE_PREFIX) || hasOperatorFlag(msg)) return;
    }
    const adm = await admin.onMessage({
      id: msg.id, channelId: msg.channelId, channelName: info.name ?? null, allowed, control,
      authorId: msg.author.id, authorIsBot: Boolean(msg.author.bot), content: String(msg.content ?? ''),
    });
    if (!allowed) return;
    noteChannel(channel);
    const replyTo = replyTargetOf(msg);
    if (tstore && replyTo) await fetchAnchor(msg.channelId, replyTo, tstore.get(msg.channelId));
    const turn = toTurn(msg, s.client, liveLookup(msg.channelId));
    if (!turn) return;
    if (adm.command) turn.isCommand = true;
    if (who.kind === 'persona') turn.nonce = nonce;
    await emit({ type: 'message', turn });
  }

  /** @param {ClientState} s @param {any} old @param {any} raw */
  async function handleUpdate(s, old, raw) {
    const msg = await ensureFull(raw);
    if (!msg?.author?.id) return;
    const channel = await channelOf(msg);
    if (!channel || !pol.allowedForAny(channelInfo(channel))) return;
    const turn = toTurn(msg, s.client, liveLookup(msg.channelId));
    if (!turn) return;
    if (admin.isCommandMessage(msg.author.id, String(msg.content ?? ''))) turn.isCommand = true;
    const cur = stored(msg.channelId, turn.id);
    await emit({ type: 'edit', turn, contentChanged: cur ? isContentChange(cur, turn) : isUserEdit(old, msg) });
  }

  /** @param {any} msg partial or cached message */
  async function handleDelete(msg) {
    const channelId = String(msg.channelId);
    const id = String(msg.id);
    const channel = findChannel(channelId);
    const relevant = channel ? pol.allowedForAny(channelInfo(channel)) : Boolean(tstore?.has(channelId));
    if (!relevant) return;
    const personaId = personaAuthor(channelId, msg);
    // A persona message deleted by a human (§17.7, the bots never delete); operator messages do not count.
    if (personaId && !hasOperatorFlag(msg) && !nonces.resolve(personaId, channelId, id, null)?.startsWith(ADMIN_NONCE_PREFIX)) {
      admin.onPersonaMessageDeleted({ personaId, channelId });
    }
    await emit({ type: 'delete', channelId, id });
  }

  /** @param {any} reaction @param {any} user @param {boolean} add */
  async function handleReaction(reaction, user, add) {
    const message = reaction.message;
    const channelId = String(message.channelId);
    const channel = message.channel ?? findChannel(channelId);
    if (!channel || !pol.allowedForAny(channelInfo(channel))) return;
    const key = reactionKey(reaction.emoji);
    admin.onReaction({ channelId, authorPersonaId: personaAuthor(channelId, message), userId: user.id, key, add });
    await emit({ type: 'reaction', channelId, messageId: String(message.id), key, userId: user.id, add });
  }

  /** @param {any} typing */
  async function handleTyping(typing) {
    const channel = typing.channel;
    if (!channel || !pol.allowedForAny(channelInfo(channel))) return;
    await emit({ type: 'typing', channelId: String(channel.id), userId: String(typing.user.id), ts: Number(typing.startedTimestamp ?? clock.now()) });
  }

  // ───────────────────────────── receiving ─────────────────────────────

  /**
   * @param {string|null|undefined} gid @param {string|null|undefined} channelId @param {string|null} key dedupe key
   * @param {Omit<Job, 'run'> & { run: () => Promise<void> }} job
   */
  function queue(gid, channelId, key, job) {
    if (stopped || !channelId || !isOurGuild(gid)) return;
    if (key !== null && !dedupe.first(key)) return;
    const run = job.run;
    lanes.push(String(channelId), {
      ...job,
      run: () => run().catch((e) => log.warn('événement Discord non traité', { channel: channelId, error: errName(e) })),
    });
  }

  /** @param {ClientState} s */
  function attach(s) {
    const c = s.client;
    /** @param {string} event @param {(...args: any[]) => void} fn */
    const on = (event, fn) => c.on(event, (...args) => {
      try {
        fn(...args);
      } catch (e) {
        log.warn('événement Discord ignoré', { event, persona: s.personaId, error: errName(e) });
      }
    });
    on(EV.ready, () => onClientReady(s));
    on(EV.messageCreate, (m) => queue(m.guildId, m.channelId, `m|${m.id}`, { messageId: String(m.id), ephemeral: false, run: () => handleMessage(s, m) }));
    on(EV.messageUpdate, (old, m) => queue(m.guildId, m.channelId, `e|${m.id}|${m.editedTimestamp ?? ''}|${fingerprint(m)}`, {
      messageId: null, ephemeral: false, run: () => handleUpdate(s, old, m),
    }));
    on(EV.messageDelete, (m) => queue(m.guildId, m.channelId, `d|${m.id}`, { messageId: null, ephemeral: false, run: () => handleDelete(m) }));
    on(EV.messageDeleteBulk, (msgs, ch) => {
      for (const m of vals(msgs)) {
        queue(m.guildId ?? ch?.guildId, m.channelId ?? ch?.id, `d|${m.id}`, { messageId: null, ephemeral: false, run: () => handleDelete(m) });
      }
    });
    /** @param {any} r @param {any} u @param {boolean} add */
    const onReaction = (r, u, add) => {
      const m = r?.message;
      if (!m?.id || !u?.id || !dedupe.reaction(m.id, u.id, reactionKey(r.emoji), add)) return;
      queue(m.guildId, m.channelId, null, { messageId: null, ephemeral: false, run: () => handleReaction(r, u, add) });
    };
    on(EV.reactionAdd, (r, u) => onReaction(r, u, true));
    on(EV.reactionRemove, (r, u) => onReaction(r, u, false));
    on(EV.typingStart, (t) => {
      const userId = t?.user?.id;
      if (!userId || t.user.bot) return;
      const kind = people.classify(userId).kind;
      if (kind === 'persona' || kind === 'extbot') return;
      const ch = t.channel;
      queue(ch?.guildId ?? t.guild?.id, ch?.id, `t|${ch?.id}|${userId}|${t.startedTimestamp ?? ''}`, {
        messageId: null, ephemeral: true, run: () => handleTyping(t),
      });
    });
    on(EV.emojiCreate, (e) => isOurGuild(e?.guild?.id) && emojis.upsert(e));
    on(EV.emojiUpdate, (_old, e) => isOurGuild(e?.guild?.id) && emojis.upsert(e));
    on(EV.emojiDelete, (e) => isOurGuild(e?.guild?.id) && emojis.remove(e));
    on(EV.shardDisconnect, () => {
      s.downAt ??= clock.now();
      log.warn('client Discord déconnecté', { persona: s.personaId });
    });
    on(EV.shardReconnecting, () => {
      s.downAt ??= clock.now();
      log.info('client Discord en reconnexion', { persona: s.personaId });
    });
    // a resumed session replays what it missed: no gap
    on(EV.shardResume, () => {
      s.downAt = null;
      log.info('client Discord reconnecté', { persona: s.personaId });
    });
    on(EV.shardReady, () => onShardReady(s));
    on(EV.invalidated, () => {
      s.ready = false;
      s.downAt ??= clock.now();
      log.error('session Discord invalidée', { persona: s.personaId });
    });
    on(EV.error, (e) => log.warn('erreur du client Discord', { persona: s.personaId, error: errName(e) }));
  }

  /** @returns {Record<PersonaId, string>} */
  function botUserIds() {
    /** @type {Record<PersonaId, string>} */
    const out = {};
    for (const s of clients.values()) if (s.client.user?.id) out[s.personaId] = s.client.user.id;
    return out;
  }

  /**
   * `shardReady` after the client's first ready = a new session (the old one could not be resumed): the events of the
   * gap are lost for this client. A gap fill runs unless another client was connected all along (A8.8).
   * @param {ClientState} s
   */
  function onShardReady(s) {
    if (!s.wasReady || stopped) return; // the first connection: clientReady follows
    const now = clock.now();
    const gapFrom = s.downAt ?? now;
    s.ready = true;
    s.downAt = null;
    s.upSince = now;
    const covered = [...clients.values()].some((o) => o !== s && isUp(o) && o.downAt === null && o.upSince !== null && o.upSince <= gapFrom);
    if (covered) {
      log.info('client Discord : nouvelle session, trou couvert par les autres clients', { persona: s.personaId });
      return;
    }
    log.warn('client Discord : nouvelle session sans autre client connecté : comblement des salons', { persona: s.personaId });
    if (!bootstrapDone) {
      refillAfterBoot = true;
      return;
    }
    void refill('nouvelle-session');
  }

  /** @param {ClientState} s */
  function onClientReady(s) {
    s.ready = true;
    s.wasReady = true;
    s.upSince ??= clock.now();
    s.downAt = null;
    const uid = s.client.user?.id ?? null;
    if (uid) {
      const configured = config.personas.find((p) => p.id === s.personaId)?.discord.botUserId ?? null;
      if (configured && configured !== uid) log.warn('botUserId de la config différent du compte connecté', { persona: s.personaId, configured, actual: uid });
      people.registerBotUser(s.personaId, uid);
    }
    if (guildId === null) guildId = vals(s.client.guilds.cache)[0]?.id ?? null;
    if (guildId && !s.client.guilds.cache.get(guildId)) log.warn('le bot n’est pas sur le serveur configuré', { persona: s.personaId });
    log.info('client Discord prêt', { persona: s.personaId, user: uid });
    s.settle();
    if (readyEmitted) void emit({ type: 'ready', botUserIds: botUserIds() });
  }

  // ───────────────────────────── bootstrap ─────────────────────────────

  /**
   * @param {any} ch a text channel or thread
   * @param {{ refill?: boolean }} [o]  refill: a gap fill after a new session (A8.8), not the boot bootstrap
   */
  async function bootstrapChannel(ch, o = {}) {
    const channelId = String(ch.id);
    const stats = { fetched: 0, added: 0, skipped: 0, anchors: 0 };
    try {
      noteChannel(ch);
      const tr = tstore?.get(channelId) ?? null; // loads the persisted turns
      const lastSeen = store?.channels.get(channelId)?.lastSeenId ?? tr?.newestId ?? null;
      const limit = lastSeen ? g.transcript.gapFillMax : g.transcript.bootstrapFetch;
      const fetched = limit > 0 ? await withReader(async (c) => fetchRecent(await channelIn(c, channelId), { limit, after: lastSeen })) : [];
      // read after the fetch: messages that arrived live while it ran stay live (they keep their tick)
      const live = lanes.pendingMessageIds(channelId);
      const msgs = fetched.filter((m) => !live.has(String(m.id)));
      stats.fetched = msgs.length;
      if (tr) {
        const inBatch = new Set(msgs.map((m) => String(m.id)));
        const targets = [...new Set(msgs.map(replyTargetOf).filter((id) => id !== null && !inBatch.has(id)))];
        for (const id of targets.slice(-MAX_ANCHORS_PER_CHANNEL)) if (await fetchAnchor(channelId, /** @type {string} */ (id), tr)) stats.anchors++;
      }
      const reader = readers()[0];
      /** @type {Map<string, Turn>} */
      const batch = new Map();
      /** @param {string} id */
      const lookup = (id) => batch.get(id) ?? tr?.get(id) ?? null;
      for (const m of msgs) {
        const t = reader ? toTurn(m, reader.client, lookup) : null;
        if (!t || (t.author.kind === 'persona' && hasOperatorFlag(m))) continue; // operator messages are not turns
        if (admin.isCommandMessage(String(m.author?.id ?? ''), String(m.content ?? ''))) t.isCommand = true;
        batch.set(t.id, t);
      }
      // read again: a message whose live event came in while the anchors were fetched stays live too
      const liveNow = lanes.pendingMessageIds(channelId);
      const turns = [...batch.values()].filter((t) => !liveNow.has(t.id));
      if (target.bootstrap) {
        const r = /** @type {{ added?: unknown[], skipped?: number }|undefined} */ (await target.bootstrap(channelId, turns));
        stats.added = Array.isArray(r?.added) ? r.added.length : turns.length;
        stats.skipped = typeof r?.skipped === 'number' ? r.skipped : 0;
      } else {
        for (const turn of turns) await emit({ type: 'message', turn, bootstrap: true });
        stats.added = turns.length;
      }
      if (o.refill) {
        log.info('salon comblé', { channel: channelId, ...stats });
      } else {
        bootstrapped++;
        log.info('salon amorcé', { channel: channelId, gapFill: Boolean(lastSeen), ...stats });
      }
    } catch (e) {
      log.warn(o.refill ? 'comblement du salon en échec' : 'amorçage du salon en échec', { channel: channelId, error: errName(e) });
    } finally {
      lanes.release(channelId);
    }
  }

  /**
   * The allowed text channels of the guild and its allowed active threads, or null without a guild.
   * @returns {Promise<any[]|null>}
   */
  async function bootstrapTargets() {
    const reader = readers()[0];
    const guild = reader ? guildOf(reader.client) : null;
    if (!guild) return null;
    /** @type {any[]} */
    const targets = [];
    for (const ch of vals(guild.channels.cache)) {
      const c = /** @type {any} */ (ch);
      if (!channelInfo(c).isThread && isTextChannel(c) && pol.allowedForAny(channelInfo(c))) targets.push(c);
    }
    try {
      const active = await withReader(async (c) => {
        const gd = guildOf(c);
        if (!gd) throw new Error('serveur absent du cache');
        return gd.channels.fetchActiveThreads();
      });
      for (const th of vals(active?.threads)) {
        const t = /** @type {any} */ (th);
        if (isTextChannel(t) && pol.allowedForAny(channelInfo(t))) targets.push(t);
      }
    } catch (e) {
      log.warn('fils actifs non récupérés', { error: errName(e) });
    }
    return targets;
  }

  async function bootstrapAll() {
    const targets = await bootstrapTargets();
    if (!targets) {
      log.warn('serveur introuvable : pas d’amorçage de l’historique');
      lanes.plan([]);
      return;
    }
    lanes.plan(targets.map((c) => String(c.id)));
    for (const ch of targets) await bootstrapChannel(ch);
    log.info('amorçage terminé', { channels: targets.length, ok: bootstrapped });
  }

  /**
   * A8.8 gap fill of every allowed channel after a new session (see the header). The new events of the known channels
   * are buffered at once (synchronously), before any await, so that they are merged after the history they follow.
   * One pass at a time; a request during a pass runs another one after it.
   * @param {string} reason
   * @returns {Promise<void>}
   */
  function refill(reason) {
    lanes.hold(new Set([...lanes.map.keys(), ...(tstore?.channelIds() ?? [])]));
    if (refilling) {
      refillAgain = true;
      return refilling;
    }
    refilling = (async () => {
      do {
        refillAgain = false;
        refills++;
        try {
          if (!emojis.loaded) await loadEmojis();
          const targets = await bootstrapTargets();
          const ids = new Set((targets ?? []).map((c) => String(c.id)));
          lanes.hold(ids);
          for (const ch of lanes.held()) if (!ids.has(ch)) lanes.release(ch);
          for (const ch of targets ?? []) {
            if (stopped) break;
            await bootstrapChannel(ch, { refill: true });
          }
          log.info('comblement terminé', { reason, channels: ids.size });
        } catch (e) {
          log.warn('comblement en échec', { reason, error: errName(e) });
        } finally {
          // another pass follows: what was held again for it stays held until that pass merges it
          if (!refillAgain || stopped) for (const ch of lanes.held()) lanes.release(ch);
        }
      } while (refillAgain && !stopped);
    })().finally(() => {
      refilling = null;
    });
    return refilling;
  }

  /** Loads the guild emojis; while they never loaded, tries again later (back-off), until stop. */
  async function loadEmojis() {
    const reader = readers()[0];
    const guild = reader ? guildOf(reader.client) : null;
    if (guild) await emojis.load(guild);
    if (emojis.loaded || stopped || emojiRetry) return;
    const delay = emojiRetryMs;
    emojiRetryMs = Math.min(EMOJI_RETRY_MAX_MS, emojiRetryMs * 2);
    emojiRetry = clock.setTimeout(() => {
      emojiRetry = null;
      if (!stopped && !emojis.loaded) void loadEmojis();
    }, delay);
  }

  // ───────────────────────────── writes and operator messages ─────────────────────────────

  const sender = createSender({
    clientOf, clock, log, dryRun: () => g.dryRun, typingRefreshMs: g.timing.typingRefreshMs,
    emojis: emojis.map, nonces, guildId: () => guildId,
  });

  /** @type {import('./admin').AdminReply} */
  async function adminReply(channelId, content, { personaId, control }) {
    const by = personaId && clientOf(personaId) ? personaId : readers()[0]?.personaId;
    if (!by) throw new Error('aucun client Discord prêt');
    await sender.sendPlain(by, channelId, content, { operator: control });
  }

  const admin = createAdmin({
    config, store, people, clock, log, reply: adminReply, llm,
    status: () => ({ clients: clients.size, ready: readers().length }),
    channelName: (id) => findChannel(id)?.name ?? store?.channels.get(id)?.name ?? null,
    knownModes, memory,
  });

  /**
   * Posts an operator message in `admin.controlChannel` (budget ladder §13.2, …). Sent in dryRun too: the control
   * channel is the operator's. @param {string} content @returns {Promise<boolean>} posted
   */
  async function announce(content) {
    const reader = readers()[0];
    const guild = reader ? guildOf(reader.client) : null;
    const ch = guild ? vals(guild.channels.cache).find((/** @type {any} */ c) => admin.isControlChannel(channelInfo(c)) && isTextChannel(c)) : null;
    if (!reader || !ch) {
      log.warn('salon de contrôle introuvable : annonce non postée', { channel: g.admin.controlChannel });
      return false;
    }
    try {
      await sender.sendPlain(reader.personaId, String(/** @type {any} */ (ch).id), content, { operator: true });
      return true;
    } catch (e) {
      log.warn('annonce en échec', { error: errName(e) });
      return false;
    }
  }

  return {
    // ── Transport (§3) ──
    /** @param {PersonaId} personaId @param {string} channelId */
    sendTyping: (personaId, channelId) => sender.sendTyping(personaId, channelId),
    /** @param {PersonaId} personaId @param {string} channelId @param {SendRequest} m */
    send: (personaId, channelId, m) => sender.send(personaId, channelId, m),
    /** @param {PersonaId} personaId @param {string} channelId @param {string} messageId @param {string} emojiKey */
    react: (personaId, channelId, messageId, emojiKey) => sender.react(personaId, channelId, messageId, emojiKey),
    /** @param {PersonaId} personaId @param {PresenceStatus} status */
    setStatus: (personaId, status) => sender.setStatus(personaId, status),

    /**
     * A message as a Turn (not applied to the transcript), or null if it does not exist.
     * @param {string} channelId @param {string} id @returns {Promise<Turn|null>}
     */
    async fetchMessage(channelId, id) {
      try {
        const msg = await withReader(async (c) => (await channelIn(c, channelId)).messages.fetch(id));
        const reader = readers()[0];
        return msg && reader ? toTurn(msg, reader.client, liveLookup(channelId)) : null;
      } catch (e) {
        if (isNotFound(e)) return null;
        throw e;
      }
    },

    /**
     * The newest `limit` messages (after `after` when given), as Turns in ascending order, not applied.
     * @param {string} channelId @param {{ limit: number, after?: string }} o @returns {Promise<Turn[]>}
     */
    async fetchHistory(channelId, { limit, after }) {
      const msgs = await withReader(async (c) => fetchRecent(await channelIn(c, channelId), { limit, after: after ?? null }));
      const reader = readers()[0];
      if (!reader) return [];
      /** @type {Map<string, Turn>} */
      const batch = new Map();
      const live = liveLookup(channelId);
      for (const m of msgs) {
        const t = toTurn(m, reader.client, (x) => batch.get(x) ?? live(x));
        if (t) batch.set(t.id, t);
      }
      return [...batch.values()];
    },

    guildEmojis: () => emojis.map(),

    // ── extensions ──
    /** Transport-owned typing loop (sender.js). @param {PersonaId} personaId @param {string} channelId */
    startTyping: (personaId, channelId) => sender.startTyping(personaId, channelId),
    /** A cancel after typing started (§9.3). @param {PersonaId} personaId @param {string} channelId */
    stopTyping: (personaId, channelId) => sender.stopTyping(personaId, channelId),

    /**
     * Policy view of a channel from the Discord cache (the Director's `channelInfo` dependency), or null if unknown.
     * @param {string} channelId @returns {ChannelInfo|null}
     */
    channelInfo: (channelId) => {
      const ch = findChannel(channelId);
      return ch ? channelInfo(ch) : null;
    },

    /**
     * Logs every client in, waits for them (or readyTimeoutMs), emits `ready`, loads the emojis and bootstraps the
     * history. Resolves when the bootstrap is done. Throws if no client could connect.
     * @param {EventSink|EventTarget} to the Director (onEvent, bootstrap, registerChannel, transcripts), or a function
     */
    async start(to) {
      if (started) throw new Error('passerelle Discord déjà démarrée');
      started = true;
      target = toTarget(to);
      tstore ??= target.transcripts ?? null;
      for (const p of enabled) {
        if (!config.secrets.discordToken(p.id)) {
          log.warn('persona activée sans token Discord : pas de client', { persona: p.id });
          continue;
        }
        /** @type {() => void} */
        let settle = () => {};
        /** @type {Promise<void>} */
        const settled = new Promise((resolve) => {
          settle = () => resolve();
        });
        /** @type {ClientState} */
        const s = { personaId: p.id, client: createClient(p.id), ready: false, settled, settle, wasReady: false, upSince: null, downAt: null };
        clients.set(p.id, s);
        attach(s);
      }
      if (clients.size === 0) throw new Error('aucune persona activée avec un token Discord');
      log.info('connexion des clients Discord', { clients: clients.size, dryRun: g.dryRun });
      // Not awaited: discord.js login() resolves only at the shard's READY and never settles while the gateway keeps
      // reconnecting; readyTimeoutMs bounds the wait (a late client joins later and `ready` is sent again).
      for (const s of clients.values()) {
        const token = /** @type {string} */ (config.secrets.discordToken(s.personaId));
        Promise.resolve().then(() => s.client.login(token)).catch((e) => {
          log.error('connexion Discord échouée', { persona: s.personaId, error: errName(e) });
          s.settle();
        });
      }
      await new Promise((resolve) => {
        const h = clock.setTimeout(() => resolve(undefined), readyTimeoutMs);
        void Promise.all([...clients.values()].map((s) => s.settled)).then(() => {
          clock.clearTimeout(h);
          resolve(undefined);
        });
      });
      if (readers().length === 0) throw new Error('aucun client Discord connecté');
      if (readers().length < clients.size) log.warn('clients Discord pas tous prêts', { ready: readers().length, clients: clients.size });
      readyEmitted = true;
      await emit({ type: 'ready', botUserIds: botUserIds() });
      await loadEmojis();
      try {
        await bootstrapAll();
      } finally {
        bootstrapDone = true;
      }
      if (refillAfterBoot && !stopped) {
        refillAfterBoot = false;
        await refill('nouvelle-session');
      }
    },

    /** Stops typing loops and disconnects every client. */
    async stop() {
      stopped = true;
      clock.clearTimeout(emojiRetry);
      emojiRetry = null;
      sender.stopAllTyping();
      for (const s of clients.values()) {
        s.ready = false;
        try {
          await s.client.destroy();
        } catch (e) {
          log.warn('arrêt du client Discord en échec', { persona: s.personaId, error: errName(e) });
        }
      }
    },

    /** Resolves when the gap fill in progress is over and every queued event has been handed on (tests, shutdown). */
    async idle() {
      while (refilling) await refilling;
      await lanes.idle();
    },

    announce,
    /** §13.2 budget ladder: pass as LlmClient `onBudgetLevel`. @param {{ level: number, prev: number, usdToday: number, dailyUsd: number }} ev */
    announceBudget: (ev) => announce(admin.budgetAnnouncement(ev)),
    botUserIds,
    status: () => ({ clients: clients.size, ready: readers().length, dryRun: g.dryRun, bootstrapped, refills, guild: guildId !== null }),
    /** A8.8 gap fill now (also run by itself after an uncovered new session); resolves when the pass is over. */
    refill: () => refill('manuel'),
    admin,
  };
}

/** @typedef {ReturnType<typeof createGateway>} Gateway */

module.exports = {
  createGateway, fetchRecent, channelInfo, fingerprint, isUserEdit, isContentChange, toTarget, Dedupe, Lanes, INTENTS,
  PARTIALS, EV, defaultCreateClient,
};

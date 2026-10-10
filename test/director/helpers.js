'use strict';
/**
 * SYNTHETIC world for the Director tests (WP10): fictional people Camille, Alex, Sam and Léa, persona ids "exemple",
 * "autre" and "tiers", fake ids 1000…/9000…, invented French lines. No real name, id or message.
 *
 * makeWorld() runs the real Director on a VirtualClock with a seeded rng, the real in-memory store (SQLite :memory:),
 * the real People, the real LlmClient over the stub provider, a fake Transport that records everything and feeds sent
 * messages back as events (like the gateway does), and a stub composer.
 */
const { VirtualClock } = require('../../src/core/clock');
const { makeRng } = require('../../src/core/rng');
const { People } = require('../../src/core/people');
const { Director } = require('../../src/core/director');
const { FEATURE_NAMES } = require('../../src/core/features');
const { openMemoryStore } = require('../../src/store/db');
const { GlobalConfigSchema, PersonaConfigSchema } = require('../../src/data/schemas');
const { LlmClient } = require('../../src/llm/client');
const { createStubProvider } = require('../../src/llm/providers/stub');
const { createLogger } = require('../../src/obs/log');
const { makePersonStats, quantiles } = require('../fixtures/synthetic');

/** @typedef {import('../../src/types').Turn} Turn */
/** @typedef {import('../../src/types').PersonStats} PersonStats */
/** @typedef {import('../../src/types').PeopleFile} PeopleFile */
/** @typedef {import('../../src/types').PersonaConfig} PersonaConfig */
/** @typedef {import('../../src/types').TurnTakingModel} TurnTakingModel */
/** @typedef {import('../../src/types').ComposeResult} ComposeResult */
/** @typedef {import('../../src/types').Claim} Claim */
/** @typedef {import('../../src/types').SendRequest} SendRequest */
/** @typedef {import('../../src/types').LogLevel} LogLevel */
/** @typedef {import('../../src/core/director').ComposeContext} ComposeContext */
/** @typedef {import('../../src/core/director').ComposeFn} ComposeFn */

/** Monday 5 October 2026, 21:00 in Paris (19:00 UTC): an evening, the bots are "online". */
const T0 = Date.UTC(2026, 9, 5, 19, 0, 0);
const S = 1000;
const MIN = 60_000;
const GUILD = '900000000000000001';
const CH = '900000000000000301';
const CH2 = '900000000000000302';

const U = Object.freeze({
  camille: '100000000000000021',
  alex: '100000000000000022',
  sam: '100000000000000023',
  lea: '100000000000000024',
  botExemple: '100000000000000121',
  botAutre: '100000000000000122',
  botTiers: '100000000000000123',
});

/** persona id → [twin personId, bot user id] */
const PERSONAS = Object.freeze({ exemple: ['camille', U.botExemple], autre: ['alex', U.botAutre], tiers: ['sam', U.botTiers] });

/** @returns {PeopleFile} */
function makePeopleFile() {
  return {
    version: 1,
    persons: [
      { personId: 'camille', firstName: 'Camille', pronoun: 'elle', userIds: [U.camille], aliases: [{ a: 'camille', m: 'word' }], personaId: 'exemple' },
      { personId: 'alex', firstName: 'Alex', pronoun: 'il', userIds: [U.alex], aliases: [{ a: 'alex', m: 'word' }], personaId: 'autre' },
      { personId: 'sam', firstName: 'Sam', pronoun: 'il', userIds: [U.sam], aliases: [{ a: 'sam', m: 'word' }], personaId: 'tiers' },
      { personId: 'lea', firstName: 'Léa', pronoun: 'elle', userIds: [U.lea], aliases: [{ a: 'léa', m: 'word' }], personaId: null },
    ],
    thirdPartyBotIds: [],
    legacyPersonaBotIds: [],
  };
}

/**
 * Stats with short latencies (seconds, not hours), no late answers and rare reactions unless overridden.
 * @param {string} personId
 * @param {(s: PersonStats) => void} [edit]
 * @returns {PersonStats}
 */
function makeStats(personId, edit) {
  const s = makePersonStats(personId);
  s.latency = {
    addressed: quantiles(3000, 30_000),
    engaged: quantiles(4000, 60_000),
    cold: quantiles(8000, 120_000),
    late: { rate: 0, delayMs: quantiles(300_000, 3_600_000) },
  };
  s.bursts = { intraGapMs: quantiles(800, 6000), sizeDist: [0.6, 0.25, 0.1, 0.05] };
  s.answerWhenAddressedEngaged = 0.6;
  s.overlapRate = 0;
  s.reactions.perSeen = 0;
  edit?.(s);
  return s;
}

/**
 * Synthetic turn-taking model (pipeline step 10 shape): only the address weight matters. Not addressed: σ(−7) ≈ 0.1 %;
 * a mention or reply (addr 1): σ(5) → capped at 0.97; a vocative name (0.7): σ(1.4) ≈ 0.80; continuity (0.6) ≈ 0.55.
 * @param {Partial<Record<string, number>>} [weights]
 * @param {number} [b]
 * @returns {TurnTakingModel}
 */
function makeModel(weights = { addr: 12 }, b = -7) {
  return {
    version: 1,
    horizonSec: 300,
    features: [...FEATURE_NAMES],
    norm: { mean: FEATURE_NAMES.map(() => 0), sd: FEATURE_NAMES.map(() => 1) },
    w: FEATURE_NAMES.map((n) => weights[n] ?? 0),
    persons: {},
    defaultPerson: { b },
    metrics: {},
    trainedOn: { from: '2020-01-01', to: '2026-06-30', rows: 1000, inputHash: 'synthetic-fixture' },
  };
}

/**
 * @param {Record<string, any>} a @param {Record<string, any>} b
 * @returns {Record<string, any>}
 */
function deepMerge(a, b) {
  /** @type {Record<string, any>} */
  const out = { ...a };
  for (const [k, v] of Object.entries(b ?? {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && a[k] && typeof a[k] === 'object' ? deepMerge(a[k], v) : v;
  }
  return out;
}

/**
 * Increasing snowflake-like ids, one sequence per world (draws are keyed by message ids: a world must not depend on
 * what other tests created before it).
 * @param {number} [base]  distinct bases for worlds sharing a store
 */
function idGenerator(base = 0) {
  let n = 0n;
  return () => String(300000000000000000n + BigInt(base) * 1_000_000n + ++n);
}

const nextId = idGenerator(999);

/**
 * @typedef {object} ComposeCall
 * @property {string} claimId
 * @property {string} personaId
 * @property {number} regen
 * @property {string|null} anchorId
 * @property {number} at
 */

/**
 * Stub composer. `parts` (or `partsFor(claim)`) gives the lines; `delayMs` simulates the LLM; `llm` makes it call the real
 * gateway (route reply, P0 when addressed) so breaker and budget act end to end.
 * @param {{ parts?: string[], partsFor?: (claim: Claim, ctx: ComposeContext) => { text: string, mentionIds?: string[] }[],
 *   delayMs?: number, llm?: LlmClient|null, result?: (claim: Claim) => ComposeResult|null }} [o]
 * @returns {{ compose: ComposeFn, calls: ComposeCall[] }}
 */
function stubComposer(o = {}) {
  /** @type {ComposeCall[]} */
  const calls = [];
  /** @type {ComposeFn} */
  const compose = async (claim, ctx) => {
    calls.push({ claimId: claim.id, personaId: claim.personaId, regen: claim.regen, anchorId: claim.anchorId, at: ctx.now });
    if (o.delayMs) await ctx.clock.sleep(o.delayMs);
    if (o.llm) {
      await o.llm.chat({
        route: 'reply', purpose: 'reply', priority: claim.cond === 'addressed' ? 0 : 1, signal: ctx.signal,
        messages: [{ role: 'user', content: 'transcript synthétique' }],
      });
    }
    const forced = o.result?.(claim);
    if (forced) return forced;
    /** @type {{ text: string, mentionIds?: string[] }[]} */
    const lines = o.partsFor ? o.partsFor(claim, ctx) : (o.parts ?? ['ouais grave']).map((text) => ({ text }));
    return {
      kind: 'speak',
      parts: lines.map((l) => ({ text: l.text, mentionIds: l.mentionIds ?? [], replyTo: null, typingMs: 0, gapMs: 0 })),
      candidateScore: 1,
    };
  };
  return { compose, calls };
}

/**
 * @typedef {object} SentRecord
 * @property {string} personaId
 * @property {string} channelId
 * @property {string} id
 * @property {number} ts
 * @property {SendRequest} m
 */

/**
 * Fake Transport: records everything; sends come back as `message` events (as Discord echoes a bot's own messages),
 * reactions as `reaction` events.
 * @param {{ clock: VirtualClock, onEvent: () => ((ev: import('../../src/types').CoreEvent) => Promise<void>), echo?: boolean,
 *   newId?: () => string }} o
 */
function createFakeTransport({ clock, onEvent, echo = true, newId = nextId }) {
  /** @type {SentRecord[]} */
  const sent = [];
  /** @type {{ personaId: string, channelId: string, ts: number }[]} */
  const typing = [];
  /** @type {{ personaId: string, channelId: string, messageId: string, key: string, ts: number }[]} */
  const reactions = [];
  /** @type {{ personaId: string, status: string }[]} */
  const statuses = [];
  /** @type {import('../../src/types').Transport} */
  const transport = {
    async sendTyping(personaId, channelId) {
      typing.push({ personaId, channelId, ts: clock.now() });
    },
    async send(personaId, channelId, m) {
      const id = newId();
      const ts = clock.now();
      sent.push({ personaId, channelId, id, ts, m });
      if (echo) {
        const [personId, botId] = PERSONAS[/** @type {keyof typeof PERSONAS} */ (personaId)];
        /** @type {Turn} */
        const turn = {
          id, channelId, parentId: null, guildId: GUILD, seq: 0, ts, editedTs: null, deleted: false,
          author: { id: botId, kind: 'persona', personId, personaId },
          textRaw: m.content, text: m.content,
          replyTo: m.replyTo ? { id: m.replyTo, authorId: null, excerpt: '' } : null,
          mentions: { userIds: [...m.mentionUserIds], roleIds: [], everyone: false },
          media: [], reactions: [], isCommand: false, nonce: m.nonce,
        };
        clock.setTimeout(() => {
          void onEvent()({ type: 'message', turn });
        }, 0);
      }
      return { id, ts };
    },
    async react(personaId, channelId, messageId, key) {
      reactions.push({ personaId, channelId, messageId, key, ts: clock.now() });
      const botId = PERSONAS[/** @type {keyof typeof PERSONAS} */ (personaId)][1];
      clock.setTimeout(() => {
        void onEvent()({ type: 'reaction', channelId, messageId, key, userId: botId, add: true });
      }, 0);
    },
    async setStatus(personaId, status) {
      statuses.push({ personaId, status });
    },
    async fetchMessage() {
      return null;
    },
    async fetchHistory() {
      return [];
    },
    guildEmojis() {
      return new Map();
    },
  };
  return { transport, sent, typing, reactions, statuses };
}

/**
 * @typedef {object} WorldOptions
 * @property {string|number} [seed]
 * @property {number} [start]
 * @property {Record<string, any>} [config]  merged into the global config
 * @property {Partial<Record<keyof typeof PERSONAS, (s: PersonStats) => void>>} [stats]  per-persona stats edits
 * @property {(s: PersonStats) => void} [allStats]
 * @property {Record<string, any>} [personaCfg]  merged into every persona config
 * @property {unknown} [model]  default: makeModel(); null = no model file (fallback prior)
 * @property {ReturnType<typeof stubComposer>} [composer]
 * @property {(llm: LlmClient) => ReturnType<typeof stubComposer>} [composerWithLlm]
 * @property {Parameters<typeof createStubProvider>[0]} [stub]
 * @property {number} [spentToday]
 * @property {import('../../src/types').GlobalStats|null} [globalStats]
 * @property {ReturnType<typeof openMemoryStore>} [store]  shared store (restart scenario)
 * @property {number} [idBase]  message id sequence (distinct for worlds sharing a store)
 * @property {boolean} [noLlm]
 */

/** @param {WorldOptions} [o] */
function makeWorld(o = {}) {
  const clock = new VirtualClock(o.start ?? T0);
  const newId = idGenerator(o.idBase ?? 0);
  /** @type {{ line: string, level: LogLevel }[]} */
  const lines = [];
  const log = createLogger({ level: 'debug', sink: (line, level) => lines.push({ line, level }), now: () => clock.now() });
  const store = o.store ?? openMemoryStore();
  const global = GlobalConfigSchema.parse(deepMerge({ version: 2, llm: { rps: 1000 } }, o.config ?? {}));
  /** @type {PersonaConfig[]} */
  const personaCfgs = Object.entries(PERSONAS).map(([id, [personId, botUserId]]) => PersonaConfigSchema.parse(deepMerge({
    version: 2, id, enabled: true, personId, discord: { botUserId },
  }, o.personaCfg ?? {})));
  const people = People.load(makePeopleFile(), personaCfgs);
  const stub = createStubProvider({ name: 'mistral', clock, ...o.stub });
  const llm = o.noLlm ? null : new LlmClient({
    cfg: global.llm, clock, log: log.child({ scope: 'llm' }), rng: makeRng('test-llm'), providers: { mistral: stub }, cache: null,
    spentToday: o.spentToday ?? 0,
  });
  const composer = o.composer ?? (o.composerWithLlm && llm ? o.composerWithLlm(llm) : stubComposer());
  /** @type {Director|null} */
  let director = null;
  const fake = createFakeTransport({ clock, newId, onEvent: () => (ev) => /** @type {Director} */ (director).onEvent(ev) });
  const runtimes = personaCfgs.map((cfg) => {
    const id = /** @type {keyof typeof PERSONAS} */ (cfg.id);
    const personId = PERSONAS[id][0];
    return { id: cfg.id, personId, stats: makeStats(personId, (s) => { o.allStats?.(s); o.stats?.[id]?.(s); }), lexicon: null, cfg };
  });
  director = new Director({
    config: { global, personas: personaCfgs },
    clock,
    rng: makeRng(o.seed ?? process.env.WP10_SEED ?? 'wp10'),
    log,
    store,
    people,
    llm,
    personas: runtimes,
    transport: fake.transport,
    compose: composer.compose,
    model: o.model === undefined ? makeModel() : o.model,
    globalStats: o.globalStats ?? null,
  });
  director.registerChannel({ id: CH, name: 'spam-de-bots' });
  director.registerChannel({ id: CH2, name: 'autre-spam' });
  const d = director;

  /**
   * A human message, posted now.
   * @param {keyof typeof U} who
   * @param {string} text
   * @param {{ mentions?: string[], replyTo?: string, channelId?: string, id?: string, isCommand?: boolean }} [mo]
   * @returns {Promise<Turn>}
   */
  async function say(who, text, mo = {}) {
    const personId = /** @type {string} */ (who);
    /** @type {Turn} */
    const turn = {
      id: mo.id ?? newId(), channelId: mo.channelId ?? CH, parentId: null, guildId: GUILD, seq: 0, ts: clock.now(), editedTs: null,
      deleted: false, author: { id: U[who], kind: 'human', personId, personaId: null }, textRaw: text, text,
      replyTo: mo.replyTo ? { id: mo.replyTo, authorId: null, excerpt: '' } : null,
      mentions: { userIds: mo.mentions ?? [], roleIds: [], everyone: false }, media: [], reactions: [], isCommand: mo.isCommand ?? false,
      nonce: null,
    };
    await d.onEvent({ type: 'message', turn });
    return turn;
  }

  /** Trace rows of a kind (default tick), oldest first. @param {string} [kind] */
  function traces(kind = 'tick') {
    return store.traces.recent({ kind, limit: 1000 }).reverse();
  }

  /** Every stored claim, oldest first. */
  function claims() {
    return store.claims.byState(['planned', 'composing', 'typing', 'sending', 'sent', 'cancelled', 'failed']);
  }

  /** Advances virtual time until `pred()` holds (checked after each timer) or `maxMs` elapsed. @param {() => boolean} pred */
  async function until(pred, maxMs = 10 * MIN) {
    const end = clock.now() + maxMs;
    while (!pred()) {
      const next = clock.nextDue();
      if (next === null || next > end) {
        await clock.advanceTo(end);
        return pred();
      }
      await clock.advanceTo(Math.max(next, clock.now()));
    }
    return true;
  }

  /**
   * Repeats a stimulus until `done()` holds (checked for up to a minute after each one): hazards are capped at 0.97, so a
   * test must not hinge on a single draw of its seed.
   * @template T
   * @param {() => Promise<T>} stimulus @param {() => boolean} done @param {number} [max]
   * @returns {Promise<T>}
   */
  async function repeatUntil(stimulus, done, max = 5) {
    for (let i = 0; i < max; i++) {
      const r = await stimulus();
      if (await until(done, MIN)) return r;
    }
    throw new Error('condition jamais atteinte');
  }

  return {
    clock, store, global, personaCfgs, people, stub, llm, director: d, composer, log, lines, runtimes, nextId: newId,
    ...fake, say, traces, claims, until, repeatUntil,
    advance: (/** @type {number} */ ms) => clock.advanceBy(ms),
  };
}

/**
 * A kit to call turnTaking.decide() directly: a channel transcript, People, three candidate personas and a TickContext
 * with neutral defaults (twins AWAY, nobody engaged, bots online, no gate, budget 0, breaker closed).
 * @param {{ config?: Record<string, any>, stats?: Partial<Record<keyof typeof PERSONAS, (s: PersonStats) => void>>,
 *   model?: unknown, scales?: Record<string, number> }} [o]
 */
function makeDecideKit(o = {}) {
  const { ChannelTranscript } = require('../../src/core/transcript');
  const { loadModel } = require('../../src/core/turnTaking');
  const { decide } = require('../../src/core/turnTaking');
  const realistic = require('../../src/modes/realistic');
  const global = GlobalConfigSchema.parse(deepMerge({ version: 2 }, o.config ?? {}));
  const personaCfgs = Object.entries(PERSONAS).map(([id, [personId, botUserId]]) => PersonaConfigSchema.parse({
    version: 2, id, enabled: true, personId, discord: { botUserId }, ...(o.scales ? { scales: o.scales } : {}),
  }));
  const people = People.load(makePeopleFile(), personaCfgs);
  const personas = personaCfgs.map((c) => {
    const id = /** @type {keyof typeof PERSONAS} */ (c.id);
    return { id: c.id, personId: c.personId, stats: makeStats(PERSONAS[id][0], o.stats?.[id]), lexicon: null, scales: c.scales };
  });
  const tr = new ChannelTranscript({ channelId: CH });
  const newId = idGenerator(7);
  let ts = T0;
  /**
   * @param {keyof typeof U | { persona: keyof typeof PERSONAS }} who
   * @param {string} text
   * @param {{ mentions?: string[], replyTo?: string, gapMs?: number, teacherForced?: boolean }} [mo]
   * @returns {Turn}
   */
  const post = (who, text, mo = {}) => {
    ts += mo.gapMs ?? 10 * S;
    const author = typeof who === 'object'
      ? { id: PERSONAS[who.persona][1], kind: /** @type {const} */ ('persona'), personId: PERSONAS[who.persona][0], personaId: who.persona }
      : { id: U[who], kind: /** @type {const} */ ('human'), personId: /** @type {string} */ (who), personaId: null };
    /** @type {Turn} */
    const t = {
      id: newId(), channelId: CH, parentId: null, guildId: GUILD, seq: 0, ts, editedTs: null, deleted: false, author,
      textRaw: text, text, replyTo: mo.replyTo ? { id: mo.replyTo, authorId: null, excerpt: '' } : null,
      mentions: { userIds: mo.mentions ?? [], roleIds: [], everyone: false }, media: [], reactions: [], isCommand: false, nonce: null,
    };
    if (mo.teacherForced) t.teacherForced = true;
    return tr.upsert(t).turn;
  };
  /** @type {import('../../src/core/turnTaking').HazardModel} */
  const model = loadModel(o.model === undefined ? makeModel() : o.model);
  /**
   * @param {Turn[]} turns  the burst
   * @param {Partial<import('../../src/core/turnTaking').TickContext> & { channelState?: Partial<import('../../src/core/turnTaking').ChannelState> }} [over]
   */
  const tick = (turns, over = {}) => {
    const last = turns[turns.length - 1];
    const now = over.now ?? last.ts + 6 * S;
    const { channelState, ...rest } = over;
    return decide({
      now,
      burst: { channelId: CH, authorId: last.author.id, turns, startTs: turns[0].ts, endTs: last.ts },
      transcript: tr,
      people,
      personas,
      model,
      rng: makeRng('decide-kit'),
      cfg: global.turnTaking,
      timing: global.timing,
      channel: {
        muted: false, distressUntil: null, k: 0, botMsgsSinceHuman: 0, lastHumanTs: now - 1000, initiativeActive: false,
        botShare: 0, humansPresent: true, pingPong: false, ...channelState,
      },
      gate: () => null,
      budgetLevel: 0,
      breakerOpen: false,
      presence: { twinState: () => 'AWAY', engaged: () => false, status: () => 'online', spokeInOtherChannelWithin: () => false },
      activity: { lastPostAnywhere: () => null, lastPostInChannel: () => null, countInChannel: () => 0 },
      mode: () => realistic,
      ...rest,
    });
  };
  return { global, people, personas, tr, post, tick, model };
}

module.exports = {
  T0, S, MIN, GUILD, CH, CH2, U, PERSONAS, makePeopleFile, makeStats, makeModel, makeWorld, makeDecideKit, stubComposer,
  createFakeTransport, nextId, idGenerator, deepMerge,
};

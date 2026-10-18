'use strict';
/**
 * The simulated engine (SPEC §22.1): the real Director on a VirtualClock with a seeded Rng, the sim transport, an
 * in-memory store and the LLM gateway in `stub`, `cache` or `live` mode, plus the driver that moves virtual time.
 *
 * LLM modes:
 * - stub: the deterministic stub provider for every configured provider name (no key, no network, CI);
 * - cache: the configured providers behind the record/replay cache in read-only mode (a miss is an error, never a
 *   network call);
 * - live: the configured providers for real, cache in read-write mode, and a RealClock inside the LlmClient (its queue,
 *   rate limits and retries must follow real time: WP3 review). The driver then waits for the calls in flight before
 *   moving virtual time, so a composition takes no virtual time.
 * The API key comes from MISTRAL_API_KEY, else (read by code, never printed) from the v1 `mistralApiKey` of
 * data/config.json.
 */
const fs = require('node:fs');
const path = require('node:path');
const { VirtualClock, RealClock } = require('../src/core/clock');
const { makeRng } = require('../src/core/rng');
const { People } = require('../src/core/people');
const { Director } = require('../src/core/director');
const { openMemoryStore } = require('../src/store/db');
const { LlmClient } = require('../src/llm/client');
const { createStubProvider } = require('../src/llm/providers/stub');
const { makeSecrets, stripBom } = require('../src/config/load');
const { nullLogger } = require('../src/obs/log');
const { createSimTransport } = require('./transport');

/** @typedef {import('../src/types').GlobalConfig} GlobalConfig */
/** @typedef {import('../src/types').PersonaConfig} PersonaConfig */
/** @typedef {import('../src/types').PeopleFile} PeopleFile */
/** @typedef {import('../src/types').GlobalStats} GlobalStats */
/** @typedef {import('../src/types').Logger} Logger */
/** @typedef {import('../src/types').Secrets} Secrets */
/** @typedef {import('../src/types').ComposeFn} ComposeFn */
/** @typedef {import('../src/types').SamplePlanFn} SamplePlanFn */
/** @typedef {import('../src/store/repos').Store} Store */
/** @typedef {import('../src/core/director').PersonaRuntimeLike} PersonaRuntimeLike */
/** @typedef {import('../src/llm/providers/stub').StubProvider} StubProvider */
/** @typedef {'stub'|'cache'|'live'} LlmMode */

/**
 * Moves virtual time. In live mode, every timer batch is followed by a wait (real time) for the LLM calls in flight,
 * so the Director never runs ahead of an answer it is waiting for.
 */
class SimDriver {
  /**
   * @param {VirtualClock} clock
   * @param {{ live?: boolean, inflight?: () => number, pollMs?: number }} [o]
   */
  constructor(clock, { live = false, inflight = () => 0, pollMs = 20 } = {}) {
    this.clock = clock;
    this.live = live;
    this.inflight = inflight;
    this.pollMs = pollMs;
  }

  /** Waits (real time) until no LLM call is in flight. */
  async settle() {
    if (!this.live) return;
    for (let i = 0; this.inflight() > 0; i++) {
      await new Promise((r) => setTimeout(r, this.pollMs));
      if (i > 30_000) throw new Error('sim : appel LLM bloqué depuis plus de 10 minutes');
    }
  }

  /** Fires every timer due up to `ts`, then sets the time to `ts`. @param {number} ts */
  async advanceTo(ts) {
    const target = Math.max(ts, this.clock.now());
    if (!this.live) {
      await this.clock.advanceTo(target);
      return;
    }
    await this.settle();
    for (let next = this.clock.nextDue(); next !== null && next <= target; next = this.clock.nextDue()) {
      await this.clock.advanceTo(Math.max(next, this.clock.now()));
      await this.settle();
    }
    await this.clock.advanceTo(target);
    await this.settle();
  }

  /** @param {number} ms */
  advanceBy(ms) {
    return this.advanceTo(this.clock.now() + Math.max(0, ms));
  }

  /**
   * Advances until `pred()` holds (checked after each timer batch) or `maxMs` elapsed; returns pred().
   * @param {() => boolean} pred @param {number} maxMs
   */
  async until(pred, maxMs) {
    const end = this.clock.now() + maxMs;
    while (!pred()) {
      const next = this.clock.nextDue();
      if (next === null || next > end) {
        await this.advanceTo(end);
        return pred();
      }
      await this.advanceTo(next);
    }
    return true;
  }
}

/**
 * LLM API keys for live/cache modes: env MISTRAL_API_KEY, else the v1 `mistralApiKey` of data/config.json (never
 * printed or copied).
 * @param {GlobalConfig} global @param {string} dataDir @param {NodeJS.ProcessEnv} env
 * @returns {Secrets}
 */
function simSecrets(global, dataDir, env = process.env) {
  /** @type {Map<string, string>} */
  const keys = new Map();
  let v1Key = null;
  for (const [name, p] of Object.entries(global.llm.providers)) {
    let key = p.apiKeyEnv ? env[p.apiKeyEnv] ?? null : null;
    if (!key && p.type === 'mistral') {
      if (v1Key === null) {
        try {
          const raw = JSON.parse(stripBom(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')));
          v1Key = typeof raw?.mistralApiKey === 'string' ? raw.mistralApiKey : '';
        } catch {
          v1Key = '';
        }
      }
      key = v1Key || null;
    }
    if (key) keys.set(name, key);
  }
  return /** @type {Secrets} */ (makeSecrets(keys, new Map()));
}

/**
 * @typedef {object} EngineOptions
 * @property {GlobalConfig} global
 * @property {PersonaConfig[]} personaCfgs  every persona the run knows (People, channel policy)
 * @property {PeopleFile} peopleFile
 * @property {(people: People) => (PersonaRuntimeLike[]|Promise<PersonaRuntimeLike[]>)} personas  the enabled ones
 * @property {number} start  virtual start, UTC ms
 * @property {string|number} seed
 * @property {LlmMode} [llm]  default stub
 * @property {Parameters<typeof createStubProvider>[0]} [stub]  options of the stub providers (script, responder, moderationRules…)
 * @property {string|null} [cachePath]  cache/live modes: the record/replay cache file
 * @property {Secrets|null} [secrets]  cache/live modes
 * @property {number} [spentToday]
 * @property {ComposeFn|null} [compose]
 * @property {SamplePlanFn|null} [samplePlan]
 * @property {unknown} [model]  parsed turntaking.json (null: the Director's fallback prior)
 * @property {GlobalStats|null} [globalStats]
 * @property {Store} [store]  default: a fresh in-memory store (a restart scenario shares one)
 * @property {Logger} [log]
 * @property {boolean} [echo]  sim transport feeds sends back (default true; shadow: false)
 * @property {string} [guildId]
 * @property {number} [idSeed]  first sequence number of the transport's message ids
 * @property {Map<string, { id: string, animated: boolean }>} [guildEmojis]  the sim transport's custom emotes (default none)
 * @property {(people: People) => void} [setupPeople]  extra People setup (names of corpus authors…)
 * @property {any} [memory]
 */

/**
 * Builds and starts the simulated engine. Nothing touches the network except `llm: 'live'`.
 * @param {EngineOptions} o
 */
async function createEngine(o) {
  const log = o.log ?? nullLogger;
  const clock = new VirtualClock(o.start);
  const store = o.store ?? openMemoryStore();
  const people = People.load(o.peopleFile, o.personaCfgs);
  o.setupPeople?.(people);
  const mode = o.llm ?? 'stub';
  /** @type {Record<string, StubProvider>} */
  const stubs = {};
  let llm;
  if (mode === 'stub') {
    for (const name of Object.keys(o.global.llm.providers)) stubs[name] = createStubProvider({ name, clock, ...o.stub });
    // the stub has no quota: no rate limit (route, model, global), so a call never waits on virtual time it cannot see
    // passing (a teacher-forced composition is awaited outside the timeline); retries and backoff are kept
    const g = o.global.llm;
    const routes = /** @type {any} */ (Object.fromEntries(Object.entries(g.routes).map(([k, r]) => [k, r ? { ...r, rps: null } : r])));
    const cfg = { ...g, cache: /** @type {const} */ ('off'), rps: 1000, routes, modelRps: Object.fromEntries(Object.keys(g.modelRps ?? {}).map((m) => [m, 1000])) };
    llm = new LlmClient({
      cfg, clock, log: log.child({ scope: 'llm' }), rng: makeRng(`${o.seed}|llm`),
      providers: stubs, cache: null, spentToday: o.spentToday ?? 0, timeZone: o.global.timeZone,
    });
  } else {
    const live = mode === 'live';
    llm = new LlmClient({
      cfg: { ...o.global.llm, cache: live ? 'rw' : 'ro' }, clock: live ? new RealClock() : clock, log: log.child({ scope: 'llm' }),
      rng: makeRng(`${o.seed}|llm`), secrets: o.secrets ?? null, cachePath: o.cachePath ?? null, spentToday: o.spentToday ?? 0,
      timeZone: o.global.timeZone,
    });
  }
  // calls in flight (live mode: the driver waits for them)
  let inflight = 0;
  for (const k of /** @type {const} */ (['chat', 'embed', 'moderate'])) {
    const orig = /** @type {any} */ (llm)[k].bind(llm);
    /** @type {any} */ (llm)[k] = (/** @type {any[]} */ ...args) => {
      inflight++;
      return Promise.resolve(orig(...args)).finally(() => {
        inflight--;
      });
    };
  }
  const transport = createSimTransport({
    clock, log: log.child({ scope: 'sim' }), echo: o.echo ?? true, guildId: o.guildId, idSeed: o.idSeed, guildEmojis: o.guildEmojis,
  });
  const personas = await o.personas(people);
  const director = new Director({
    config: { global: o.global, personas: o.personaCfgs }, clock, rng: makeRng(o.seed), log: log.child({ scope: 'director' }), store,
    people, llm, personas, transport, compose: o.compose ?? null, samplePlan: o.samplePlan ?? null, model: o.model ?? null,
    globalStats: o.globalStats ?? null, ...(o.memory ? { memory: o.memory } : {}),
  });
  await transport.start(director);
  const driver = new SimDriver(clock, { live: mode === 'live', inflight: () => inflight });
  return {
    clock, store, people, llm, stubs, transport, director, driver, personas, log,
    /** Stops the Director, then the LLM client and (unless shared) the store. @param {{ keepStore?: boolean }} [c] */
    async close(c = {}) {
      try {
        await director.stop();
      } finally {
        await transport.stop();
        llm.close();
        for (const p of personas) /** @type {any} */ (p).close?.();
        if (!c.keepStore && !o.store) store.close();
      }
    },
  };
}

/** @typedef {Awaited<ReturnType<typeof createEngine>>} Engine */

/**
 * The "compose none" composer of shadow runs and the placeholder of closed runs without bibles: as many parts as the
 * plan says, each about plan.estChars / parts long (realistic typing time), with neutral filler text. Never seen
 * by anyone: in shadow the Director runs dry, in closed runs the parts only feed the transcript.
 * @param {{ silenceRate?: number }} [o]  share of claims answered `[rien]` (closed runs: a rough stand-in)
 * @returns {ComposeFn}
 */
function placeholderComposer(o = {}) {
  return async (claim, ctx) => {
    if (o.silenceRate && ctx.rng.fork('placeholder', claim.id).u() < o.silenceRate) return { kind: 'silence', reason: 'rien' };
    const n = Math.max(1, Math.min(4, claim.plan.parts));
    const len = Math.max(1, Math.round((claim.plan.estChars || 20) / n));
    return {
      kind: 'speak',
      parts: Array.from({ length: n }, () => ({ text: 'x'.repeat(len), mentionIds: [], replyTo: null, typingMs: 0, gapMs: 0 })),
      candidateScore: 0,
    };
  };
}

module.exports = { createEngine, SimDriver, simSecrets, placeholderComposer };

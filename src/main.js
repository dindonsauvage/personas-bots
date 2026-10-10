'use strict';
/**
 * Wiring (SPEC §2): loadConfig → store → People → LlmClient → PersonaRuntimes (injected loader, A7.2) → Memory →
 * Director → Transport (discord | sim), then the retention job and the health endpoint.
 * - LlmClient: record/replay cache at `paths.llmCache`, every call logged to `llm_calls`, today's spend restored
 *   from it at boot (budget day in `timeZone`); each budget level change is also announced in `admin.controlChannel`
 *   (§13.2) when the transport can (the Discord gateway).
 * - Director: WP12's compose and samplePlan, WP14's Memory (which reads the Director's TranscriptStore), the fitted
 *   turn-taking model and `_global.json` when they exist, the gateway's channel names, the owners' `pb mode` overrides.
 * - Transport `discord`: the gateway (WP13) hands every event to the Director (`gateway.start(director)`) after the
 *   Director has started (unsent claims dropped first, C16). Transport `sim`: `sim/transport.js` (WP11) when it exists,
 *   else a placeholder that records sends and does nothing else.
 * - A persona whose files cannot be loaded is logged and left out; the engine stops only if none loads.
 * - `pb forget` (admin, through the gateway) goes through Memory.forget (A8.9).
 * - `--dry-boot`: the whole graph on test/fixtures/data with the sim transport, the stub LLM, an in-memory store and a
 *   virtual clock; one synthetic message, one tick, the claims run to their end, then everything stops (exit 0). No
 *   Discord, no network, no file written, no secret read. With `PB_DATA_DIR` (A8.11) it runs on that data dir instead
 *   (a smoke test of the real data): every persona whose identity is confirmed is loaded for the run (none is enabled
 *   before consent), a missing bible is replaced in memory by a minimal one (logged), and the rest is unchanged (stub
 *   LLM, in-memory store, recording transport, no token or key read from the environment).
 * Logs carry ids, counts and reasons only, never message text or secrets.
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { loadConfig, readJson, identityProblem } = require('./config/load');
const { createLogger } = require('./obs/log');
const { startHealth } = require('./obs/health');
const { startRetention } = require('./store/retention');
const { RealClock, VirtualClock } = require('./core/clock');
const { makeRng } = require('./core/rng');
const { GlobalStatsSchema, DenylistSchema, PeopleFileSchema, parseOrThrow } = require('./data/schemas');
const { openDb, openMemoryStore, openDatabase } = require('./store/db');
const { People } = require('./core/people');
const { LlmClient } = require('./llm/client');
const { createStubProvider } = require('./llm/providers/stub');
const { PersonaRuntime } = require('./persona/persona');
const { compose } = require('./persona/composer');
const { samplePlan } = require('./persona/planner');
const { Memory } = require('./persona/memory');
const { Director } = require('./core/director');
const { createGateway } = require('./discord/gateway');
const { readModeOverrides } = require('./discord/admin');

/** @typedef {import('./types').LoadedConfig} LoadedConfig */
/** @typedef {import('./types').Logger} Logger */
/** @typedef {import('./types').LogLevel} LogLevel */
/** @typedef {import('./types').Clock} Clock */
/** @typedef {import('./types').Rng} Rng */
/** @typedef {import('./types').Turn} Turn */
/** @typedef {import('./types').Transport} Transport */
/** @typedef {import('./types').Store} Store */
/** @typedef {import('./types').ComposeFn} ComposeFn */
/** @typedef {import('./llm/types').Provider} Provider */
/** @typedef {import('./discord/gateway').ClientLike} ClientLike */
/** A Transport plus whatever extras its implementation has (gateway: start, stop, channelInfo, announceBudget). */
/** @typedef {Transport & Record<string, any>} AnyTransport */

/** Modules of packages not written yet: path relative to src/, owning package. */
const LATER = /** @type {const} */ ({
  simTransport: ['../sim/transport', 'WP11'],
});

/**
 * @param {keyof typeof LATER} key
 * @returns {any}
 */
function requireLater(key) {
  const [rel, wp] = LATER[key];
  return requireOptional(rel, wp);
}

/**
 * Requires a module relative to src/, or throws "TODO(<wp>)" if that module itself does not exist yet
 * (a missing dependency inside an existing module is rethrown as is).
 * @param {string} rel
 * @param {string} wp owning work package
 * @returns {any}
 */
function requireOptional(rel, wp) {
  const abs = path.join(__dirname, rel);
  try {
    return require(abs);
  } catch (e) {
    const err = /** @type {NodeJS.ErrnoException} */ (e);
    // Only the first line names the missing module: the "Require stack" below it also lists `abs` itself
    // when the module exists but one of ITS dependencies is missing, which must not read as a TODO.
    const missing = String(err.message).split('\n', 1)[0];
    if (err.code === 'MODULE_NOT_FOUND' && missing.includes(`'${abs}'`)) {
      throw new Error(`TODO(${wp}) : ${rel}.js n'existe pas encore`);
    }
    throw e;
  }
}

/** @param {string} msg */
function usageError(msg) {
  const err = new Error(msg);
  err.name = 'UsageError';
  return err;
}

/**
 * @param {string[]} argv
 * @returns {{ profile: string|null, checkConfig: boolean, dryRun: boolean, dryBoot: boolean, transport: 'discord'|'sim' }}
 */
function parseArgs(argv) {
  const flags = new Set(argv.filter((a) => a.startsWith('--')));
  const known = ['--check-config', '--dry-run', '--sim', '--dry-boot'];
  for (const f of flags) if (!known.includes(f)) throw usageError(`option inconnue : ${f} (connues : ${known.join(', ')})`);
  const positional = argv.filter((a) => !a.startsWith('--'));
  if (positional.length > 1) throw usageError('un seul profil attendu : node . [profil]');
  const dryBoot = flags.has('--dry-boot');
  if (dryBoot && positional.length) throw usageError('--dry-boot tourne sur test/fixtures/data : pas de profil');
  if (dryBoot && flags.has('--check-config')) throw usageError('--dry-boot et --check-config sont exclusifs');
  return {
    profile: positional[0] ?? null,
    checkConfig: flags.has('--check-config'),
    dryRun: flags.has('--dry-run'),
    dryBoot,
    transport: flags.has('--sim') ? 'sim' : 'discord',
  };
}

/**
 * Counts only: safe to log.
 * @param {LoadedConfig} config
 */
function summarize(config) {
  return {
    personas: config.personas.length,
    enabled: config.personas.filter((p) => p.enabled).length,
    withPersonId: config.personas.filter((p) => p.personId !== null).length,
    withToken: config.personas.filter((p) => config.secrets.discordToken(p.id) !== null).length,
    migrated: config.sources.migrated.length,
    llmKeys: Object.keys(config.global.llm.providers).filter((n) => config.secrets.llmKey(n) !== null).length,
    dryRun: config.global.dryRun,
  };
}

/** @param {unknown} e */
const errName = (e) => (e instanceof Error ? e.name : 'erreur');
/** A short error message (ours carry file names and reasons, never chat text). @param {unknown} e */
const errMsg = (e) => (e instanceof Error ? e.message.split('\n', 1)[0].slice(0, 160) : '');

/** @type {Map<string, Intl.DateTimeFormat>} */
const dayFormats = new Map();

/**
 * UTC offset (ms) of `timeZone` at `ts`.
 * @param {number} ts @param {string} timeZone
 */
function tzOffset(ts, timeZone) {
  let f = dayFormats.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    dayFormats.set(timeZone, f);
  }
  /** @type {Record<string, number>} */
  const p = {};
  for (const { type, value } of f.formatToParts(ts)) p[type] = Number(value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ts / 1000) * 1000;
}

/**
 * UTC ms of the local midnight that starts the day of `ts` in `timeZone` (the LLM budget day, §13.2).
 * @param {number} ts @param {string} timeZone
 */
function startOfLocalDay(ts, timeZone) {
  const local = new Date(ts + tzOffset(ts, timeZone));
  const midnightAsUtc = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  // the offset at midnight may differ from the one at `ts` (a DST change during the night): correct once
  const guess = midnightAsUtc - tzOffset(ts, timeZone);
  return midnightAsUtc - tzOffset(guess, timeZone);
}

/**
 * File access injected into src/persona (AMENDMENTS A7.2: no `fs` there), e.g. `PersonaRuntime.load(cfg, loader,
 * people)`. Paths are relative to the data dir (persona `files.*`). A JSON error names the file and position only,
 * never its content (stats and char LMs are derived from chat).
 * @param {string} dataDir
 */
function createDataLoader(dataDir) {
  /** @param {string} rel */
  const abs = (rel) => path.resolve(dataDir, rel);
  return {
    /** @param {string} rel @returns {any} */
    readJson: (rel) => readJson(abs(rel), rel),
    /** A leading BOM (Windows editors, PowerShell 5.1) is dropped, as readJson does. @param {string} rel @returns {string} */
    readText: (rel) => fs.readFileSync(abs(rel), 'utf8').replace(/^﻿/, ''),
    /** @param {string} rel @returns {any} */
    readGzipJson: (rel) => {
      const text = zlib.gunzipSync(fs.readFileSync(abs(rel))).toString('utf8').replace(/^﻿/, '');
      try {
        return JSON.parse(text);
      } catch {
        const err = new Error(`${rel} : JSON invalide`);
        err.name = 'ConfigError';
        throw err;
      }
    },
    /** Read-only (retrieval index, §11). @param {string} rel @returns {import('./store/db').Db} */
    openSqlite: (rel) => openDatabase(abs(rel), { readOnly: true }),
  };
}

/** @typedef {ReturnType<typeof createDataLoader>} DataLoader */

/**
 * Health probes (obs/health): the store must answer. The LLM gateway is reported (breaker state, budget level) but
 * never fails health: an open breaker during a 429 burst must not get the container restarted.
 * @param {{ store: () => any, llm: () => any }} app
 * @returns {Record<string, import('./obs/health').HealthProbe>}
 */
function healthChecks(app) {
  return {
    db: () => app.store().ping(),
    llm: () => {
      try {
        const llm = app.llm();
        return { ok: true, breaker: String(llm.breakerState()), budgetLevel: Number(llm.budget().level) };
      } catch {
        return { ok: true, breaker: 'unknown', budgetLevel: null };
      }
    },
  };
}

/** Discord's epoch (snowflake ids). */
const DISCORD_EPOCH = 1_420_070_400_000n;

/**
 * A snowflake-shaped id for a time (the transcript orders ids numerically).
 * @param {number} ts @param {number} seq
 */
function snowflakeAt(ts, seq) {
  const ms = BigInt(Math.max(0, Math.floor(ts))) - DISCORD_EPOCH;
  return String(((ms > 0n ? ms : 0n) << 22n) + BigInt(seq % 4096));
}

/** Records kept by the placeholder sim transport (oldest dropped first). */
const SIM_KEEP = 1000;

/**
 * Placeholder `sim` transport until WP11's sim/transport.js: records what the Director does (sends, typing, reactions,
 * statuses) and nothing else; sends are not echoed back as events, reads return nothing.
 * @param {{ clock: Clock, log: Logger }} o
 */
function createRecordingTransport({ clock, log }) {
  /** @type {{ personaId: string, channelId: string, id: string, ts: number, replyTo: string|null, nonce: string, content: string }[]} */
  const sent = [];
  /** @type {{ personaId: string, channelId: string, ts: number }[]} */
  const typing = [];
  /** @type {{ personaId: string, channelId: string, messageId: string, key: string, ts: number }[]} */
  const reactions = [];
  /** @type {{ personaId: string, status: string, ts: number }[]} */
  const statuses = [];
  let seq = 0;
  /** @template T @param {T[]} list @param {T} item */
  const keep = (list, item) => {
    list.push(item);
    if (list.length > SIM_KEEP) list.shift();
  };
  /** @type {Transport} */
  const transport = {
    async sendTyping(personaId, channelId) {
      keep(typing, { personaId, channelId, ts: clock.now() });
    },
    async send(personaId, channelId, m) {
      const ts = clock.now();
      const id = snowflakeAt(ts, seq++);
      keep(sent, { personaId, channelId, id, ts, replyTo: m.replyTo ?? null, nonce: m.nonce, content: m.content });
      log.info('sim : message enregistré', { persona: personaId, channel: channelId, id, nonce: m.nonce, chars: m.content.length });
      return { id, ts };
    },
    async react(personaId, channelId, messageId, key) {
      keep(reactions, { personaId, channelId, messageId, key, ts: clock.now() });
    },
    async setStatus(personaId, status) {
      keep(statuses, { personaId, status, ts: clock.now() });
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
  return Object.assign(transport, { sent, typing, reactions, statuses });
}

/** @typedef {ReturnType<typeof createRecordingTransport>} RecordingTransport */

/**
 * @typedef {object} AppInject  replacements for tests and --dry-boot
 * @property {Store} [store]  instead of opening `paths.state`
 * @property {Record<string, Provider>} [llmProviders]  ready-made LLM providers by name (stub); others built from cfg
 * @property {null} [llmCache]  null: no record/replay cache (instead of `paths.llmCache`)
 * @property {Transport} [transport]  instead of the gateway / sim transport
 * @property {(personaId: string) => ClientLike} [createClient]  discord.js Client factory handed to the gateway
 * @property {DataLoader} [loader]  instead of createDataLoader(dataDir) (dry-boot on a real data dir)
 */

/**
 * @typedef {object} App
 * @property {LoadedConfig} config
 * @property {Logger} log
 * @property {Clock} clock
 * @property {Rng} rng
 * @property {() => Store} store
 * @property {() => People} people
 * @property {() => import('./types').GlobalStats|null} globalStats
 * @property {() => unknown} model
 * @property {() => import('./types').Denylist|null} denylist
 * @property {() => LlmClient} llm
 * @property {() => DataLoader} loader
 * @property {() => Promise<PersonaRuntime[]>} personaRuntimes
 * @property {() => Memory} memory
 * @property {() => AnyTransport} transport
 * @property {() => Promise<Director>} director
 * @property {() => Promise<void>} start
 * @property {() => Promise<void>} stop
 */

/**
 * Lazily built application graph: nothing is opened or read until first used.
 * @param {{ config: LoadedConfig, dataDir: string, log: Logger, clock: Clock, rng: Rng, transport: 'discord'|'sim',
 *   inject?: AppInject }} deps
 * @returns {App}
 */
function createApp({ config, dataDir, log, clock, rng, transport, inject = {} }) {
  /** @type {Map<string, any>} */
  const built = new Map();
  /**
   * @template T
   * @param {string} name @param {() => T} factory @returns {() => T}
   */
  const lazy = (name, factory) => () => {
    if (!built.has(name)) built.set(name, factory());
    return built.get(name);
  };
  const g = config.global;
  /** @param {string} rel */
  const dataPath = (rel) => path.join(dataDir, rel);
  /**
   * An optional data file (`paths.*`): parsed, or null (logged) while it does not exist.
   * @template T
   * @param {string} rel @param {string} what @param {(raw: unknown) => T} parse
   * @returns {T|null}
   */
  const optionalData = (rel, what, parse) => {
    const file = dataPath(rel);
    if (!fs.existsSync(file)) {
      log.info(`${what} absent`, { path: rel });
      return null;
    }
    return parse(readJson(file, rel));
  };
  /** @type {{ stop: () => void }|null} */
  let retention = null;
  /** @type {{ close: () => Promise<void> }|null} */
  let health = null;
  let stopping = false;

  /** @type {App} */
  const app = {
    config,
    log,
    clock,
    rng,
    store: lazy('store', () => inject.store ?? openDb(dataPath(g.paths.state), { log: log.child({ scope: 'store' }) })),
    // validated by People.load; absent (before H2): nobody known, every persona disabled by loadConfig
    people: lazy('people', () => People.load(optionalData(g.paths.people, 'people.json', (v) => v), config.personas)),
    /** data/stats/_global.json (settle per author, conversation gaps, §8.2) */
    globalStats: lazy('globalStats', () => optionalData(g.paths.globalStats, 'stats globales', (v) => parseOrThrow(GlobalStatsSchema, v, g.paths.globalStats))),
    /** data/models/turntaking.json, validated by the Director (absent: its fallback prior) */
    model: lazy('model', () => optionalData(g.paths.model, 'modèle de tour de parole', (v) => v)),
    /** data/safety/denylist.json (§17, A7.6), for Memory's fact gate (each PersonaRuntime reads it too) */
    denylist: lazy('denylist', () => optionalData(g.paths.denylist, 'denylist', (v) => parseOrThrow(DenylistSchema, v, g.paths.denylist))),
    llm: lazy('llm', () => new LlmClient({
      cfg: g.llm, secrets: config.secrets, clock, log: log.child({ scope: 'llm' }), timeZone: g.timeZone,
      providers: inject.llmProviders ?? {},
      ...(inject.llmCache === null ? { cache: null } : { cachePath: dataPath(g.paths.llmCache) }),
      // §20 llm_calls: every request is logged; today's spend is restored at boot so a restart keeps the budget ladder
      onUsage: (/** @type {import('./types').LlmUsageRecord} */ rec) => app.store().llmCalls.insert(rec),
      spentToday: app.store().llmCalls.usdSince(startOfLocalDay(clock.now(), g.timeZone)),
      // §13.2: each level change is also announced in admin.controlChannel (the client already logs it)
      onBudgetLevel: (ev) => {
        const t = built.get('transport');
        if (t && typeof t.announceBudget === 'function') {
          Promise.resolve(t.announceBudget(ev)).catch((/** @type {unknown} */ e) => log.warn('annonce du budget en échec', { error: errName(e) }));
        }
      },
    })),
    loader: lazy('loader', () => inject.loader ?? createDataLoader(dataDir)),
    /** The enabled personas that loaded; one that fails is logged and left out (failure means silence). */
    personaRuntimes: lazy('personaRuntimes', async () => {
      const enabled = config.personas.filter((p) => p.enabled);
      const opts = {
        log: log.child({ scope: 'persona' }),
        retrieval: g.retrieval,
        paths: { globalStats: g.paths.globalStats, denylist: g.paths.denylist },
      };
      const loaded = await Promise.allSettled(enabled.map((p) => PersonaRuntime.load(p, app.loader(), app.people(), opts)));
      /** @type {PersonaRuntime[]} */
      const out = [];
      loaded.forEach((r, i) => {
        if (r.status === 'fulfilled') out.push(r.value);
        else log.error('persona non chargée : laissée de côté', { persona: enabled[i].id, error: errName(r.reason), msg: errMsg(r.reason) });
      });
      if (enabled.length && !out.length) throw new Error('aucune persona activée n’a pu être chargée');
      return out;
    }),
    memory: lazy('memory', () => new Memory({
      store: app.store(), llm: app.llm(), people: app.people(), clock, log: log.child({ scope: 'memory' }), cfg: g,
      denylist: app.denylist(),
      convGapMin: (/** @type {string} */ channelId) => app.globalStats()?.convGapMinByChannel?.[channelId],
    })),
    /** The gateway (start, stop, channelInfo, announceBudget…) or the sim transport, as the Director's Transport. */
    transport: lazy('transport', () => {
      if (inject.transport) return /** @type {AnyTransport} */ (inject.transport);
      if (transport === 'sim') return createSimTransport({ clock, log: log.child({ scope: 'sim' }) });
      return /** @type {AnyTransport} */ (createGateway({
        config, people: app.people(), clock, log: log.child({ scope: 'discord' }), store: app.store(), llm: app.llm(),
        memory: app.memory(),
        ...(inject.createClient ? { createClient: inject.createClient } : {}),
      }));
    }),
    director: lazy('director', async () => {
      const personas = await app.personaRuntimes();
      const t = app.transport();
      const memory = app.memory();
      const store = app.store();
      const director = new Director({
        config, clock, rng, log: log.child({ scope: 'director' }), store, people: app.people(), llm: app.llm(), personas,
        transport: t,
        // composer.js accepts the Director's ComposeContext as is (its ComposeDeps are a wider view of the same object)
        compose: /** @type {ComposeFn} */ (/** @type {unknown} */ (compose)),
        samplePlan: /** @type {import('./types').SamplePlanFn} */ (/** @type {unknown} */ (samplePlan)),
        model: app.model(),
        globalStats: app.globalStats(),
        ...(typeof t.channelInfo === 'function' ? { channelInfo: t.channelInfo } : {}),
        modeOverrides: () => readModeOverrides(store, clock.now()),
        memory,
      });
      memory.attachTranscripts(director.transcripts);
      return director;
    }),
    /** Director, then the transport (the gateway bootstraps into it), retention and health. Stops all on failure. */
    async start() {
      try {
        const director = await app.director();
        await director.start();
        const t = app.transport();
        if (typeof t.start === 'function') await t.start(director);
        retention = startRetention({ store: app.store(), clock, log: log.child({ scope: 'store' }), cfg: g });
        health = await startHealth({ cfg: g.health, host: g.health.host, clock, log: log.child({ scope: 'health' }), checks: healthChecks(app) });
        log.info('moteur démarré', { ...summarize(config), loaded: (await app.personaRuntimes()).length, transport: inject.transport ? 'injecté' : transport });
      } catch (e) {
        await app.stop();
        throw e;
      }
    },
    /** Stops whatever was built, in reverse order; every step is attempted. */
    async stop() {
      if (stopping) return;
      stopping = true;
      /** @param {string} what @param {() => unknown} fn */
      const attempt = async (what, fn) => {
        try {
          await fn();
        } catch (e) {
          log.warn('arrêt incomplet', { what, error: errName(e) });
        }
      };
      /** An async part that was built, or null (one that failed to build was already reported). @param {string} name */
      const settled = async (name) => {
        try {
          return built.has(name) ? await built.get(name) : null;
        } catch {
          return null;
        }
      };
      const t = built.get('transport');
      if (t && typeof t.stop === 'function') await attempt('transport', () => t.stop());
      const director = await settled('director');
      if (director) await attempt('director', () => director.stop());
      await attempt('retention', () => retention?.stop());
      await attempt('health', () => health?.close());
      const personas = await settled('personaRuntimes');
      if (personas) await attempt('personas', () => personas.forEach((/** @type {PersonaRuntime} */ p) => p.close()));
      if (built.has('llm')) await attempt('llm', () => built.get('llm').close());
      if (built.has('store')) await attempt('store', () => built.get('store').close());
    },
  };
  return app;
}

/**
 * WP11's sim/transport.js when it exists, else the recording placeholder.
 * @param {{ clock: Clock, log: Logger }} o
 * @returns {AnyTransport}
 */
function createSimTransport(o) {
  try {
    return requireLater('simTransport').createSimTransport(o);
  } catch (e) {
    if (!(e instanceof Error) || !e.message.startsWith('TODO(')) throw e;
    o.log.info('transport sim provisoire : envois enregistrés, rien d’autre');
    return createRecordingTransport(o);
  }
}

// ───────────────────────────── --dry-boot ─────────────────────────────

const DRY_BOOT_DIR = path.join(__dirname, '..', 'test', 'fixtures', 'data');
/** Friday 2026-10-09 20:30 in Paris: an evening, when people are around. */
const DRY_BOOT_START = Date.UTC(2026, 9, 9, 18, 30);
const DRY_BOOT_CHANNEL = Object.freeze({ id: '900000000000000777', name: 'spam-dry-boot' });
/** Virtual time given to the claims after the tick (latency, compose, typing, sends). */
const DRY_BOOT_DRAIN_MS = 30 * 60_000;
const DRY_BOOT_TICK_MAX_MS = 5 * 60_000;

/**
 * Advances a virtual clock until `p` settles.
 * @template T
 * @param {VirtualClock} clock @param {Promise<T>} p @param {number} maxMs @param {string} what
 * @returns {Promise<T>}
 */
async function drive(clock, p, maxMs, what) {
  let done = false;
  const tracked = p.finally(() => {
    done = true;
  });
  tracked.catch(() => {});
  const until = clock.now() + maxMs;
  await clock.advanceBy(0);
  while (!done && clock.now() < until) await clock.advanceBy(1000);
  if (!done) throw new Error(`--dry-boot : ${what} toujours en cours après ${Math.round(maxMs / 1000)} s virtuelles`);
  return tracked;
}

/**
 * @typedef {object} DryBootSummary  ids and counts only
 * @property {string[]} personas  loaded
 * @property {number} notLoaded  enabled personas that failed to load (logged; only on a real data dir)
 * @property {{ reason: string|null, claims: number }} tick
 * @property {{ id: string, persona: string, state: string, reason: string|null }[]} claims  after the drain
 * @property {number} sent  messages recorded by the sim transport
 * @property {Record<string, number>} llmCalls  stub calls by kind
 */

/**
 * A bible good enough to load a persona in a dry-boot on real data while WP16 has not written the real one: front
 * matter from the config and people.json, one neutral line. In memory only, never written.
 * @param {import('./types').PersonaConfig} p
 * @param {import('./types').PeopleFile|null} peopleFile
 */
function placeholderBible(p, peopleFile) {
  const person = peopleFile?.persons.find((x) => x.personId === p.personId);
  return [
    '---',
    `personaId: ${p.id}`,
    `personId: ${p.personId}`,
    `firstName: "${(person?.firstName ?? p.id).replace(/"/g, '')}"`,
    `pronoun: ${person?.pronoun ?? 'il'}`,
    'writtenFrom: "dry-boot"',
    '---',
    '## Noyau',
    'Bible provisoire de l’essai à blanc (aucun trait de personnalité).',
    '',
  ].join('\n');
}

/**
 * The data loader of a dry-boot on real data: a persona's missing bible becomes placeholderBible (logged once each).
 * @param {DataLoader} loader @param {import('./types').PersonaConfig[]} personas
 * @param {import('./types').PeopleFile|null} peopleFile @param {Logger} log
 * @returns {DataLoader}
 */
function withPlaceholderBibles(loader, personas, peopleFile, log) {
  const byBible = new Map(personas.filter((p) => p.files.bible).map((p) => [/** @type {string} */ (p.files.bible), p]));
  return {
    ...loader,
    readText: (rel) => {
      try {
        return loader.readText(rel);
      } catch (e) {
        const p = byBible.get(rel);
        if (!p || /** @type {NodeJS.ErrnoException} */ (e).code !== 'ENOENT') throw e;
        log.warn('bible absente : bible minimale le temps du dry-boot (à écrire, WP16)', { persona: p.id, file: rel });
        return placeholderBible(p, peopleFile);
      }
    },
  };
}

/**
 * `node . --dry-boot`: builds the full graph on the fixture data dir (sim transport, stub LLM, in-memory store,
 * virtual clock), posts one synthetic message addressed to the first persona, ticks once, lets the claims finish,
 * stops everything. Throws on any wiring error.
 * With another data dir (`PB_DATA_DIR`, A8.11: a smoke test of the real data), every persona whose identity is
 * confirmed (people.json) is loaded for the run, and a missing bible is replaced by placeholderBible; the LLM is still
 * the stub, the store in memory, the transport the recording one: nothing is sent, nothing reaches the network,
 * nothing is written, and no token or key is read from the environment.
 * @param {{ logSink?: (line: string, level: LogLevel) => void, dataDir?: string, level?: LogLevel, dryRun?: boolean }} [o]
 *   dryRun (`--dry-run`): the claims compose but send nothing, not even to the sim transport
 * @returns {Promise<DryBootSummary>}
 */
async function dryBoot({ logSink, dataDir = DRY_BOOT_DIR, level = 'info', dryRun = false } = {}) {
  const clock = new VirtualClock(DRY_BOOT_START);
  const log = createLogger({ level, sink: logSink, now: () => clock.now() });
  const real = path.resolve(dataDir) !== path.resolve(DRY_BOOT_DIR);
  if (!fs.existsSync(path.join(dataDir, 'config.json'))) {
    throw new Error(`--dry-boot : ${real ? 'config.json introuvable dans PB_DATA_DIR' : 'données de test introuvables'} (${dataDir})`);
  }
  // env {}: no secret, no PB_DRY_RUN; nothing of the machine leaks in
  const config = loadConfig(null, dataDir, { env: {}, log: log.child({ scope: 'config' }) });
  if (dryRun) config.global.dryRun = true;
  /** @type {DataLoader|undefined} */
  let loader;
  if (real) {
    const rel = config.global.paths.people;
    const peopleFile = fs.existsSync(path.join(dataDir, rel)) ? parseOrThrow(PeopleFileSchema, readJson(path.join(dataDir, rel), rel), rel) : null;
    // no persona is enabled before consent (H3): the smoke test loads every one whose identity is confirmed
    const trial = config.personas.filter((p) => !p.enabled && identityProblem(p, peopleFile) === null).map((p) => p.id);
    config.personas = config.personas.map((p) => (trial.includes(p.id) ? { ...p, enabled: true } : p));
    log.warn('dry-boot sur des données réelles : personas chargées pour l’essai, rien n’est envoyé', {
      personas: config.personas.filter((p) => p.enabled).length, forTrial: trial.length,
    });
    loader = withPlaceholderBibles(createDataLoader(dataDir), config.personas, peopleFile, log.child({ scope: 'dry-boot' }));
  }
  /** @type {Record<string, ReturnType<typeof createStubProvider>>} */
  const stubs = Object.fromEntries(Object.keys(config.global.llm.providers).map((name) => [name, createStubProvider({ name, clock })]));
  const sim = createRecordingTransport({ clock, log: log.child({ scope: 'sim' }) });
  const app = createApp({
    config, dataDir, log, clock, rng: makeRng('dry-boot'), transport: 'sim',
    inject: { store: openMemoryStore(), llmProviders: stubs, llmCache: null, transport: sim, ...(loader ? { loader } : {}) },
  });
  try {
    const director = await app.director();
    const personas = await app.personaRuntimes();
    const enabled = config.personas.filter((p) => p.enabled).length;
    // fixtures: every persona must load; real data: at least one (the others are logged with their reason)
    if (!personas.length || (!real && personas.length < enabled)) throw new Error(`--dry-boot : ${personas.length}/${enabled} persona(s) chargée(s)`);
    await director.start();

    const persona = personas[0];
    const people = app.people();
    const botUserId = people.botUserIdOf(persona.id) ?? persona.cfg.discord.botUserId ?? '100000000000000999';
    await director.onEvent({ type: 'ready', botUserIds: { [persona.id]: botUserId } });
    director.registerChannel({ ...DRY_BOOT_CHANNEL });
    const info = director.channelInfo(DRY_BOOT_CHANNEL.id);
    if (!info || !director.policy.isAllowed(persona.id, info)) throw new Error('--dry-boot : salon de test refusé par ignoreChannels');

    const human = [...people.persons.values()].find((p) => p.personId !== persona.personId && p.userIds.length);
    const now = clock.now();
    /** @type {Turn} */
    const turn = {
      id: snowflakeAt(now, 1), channelId: DRY_BOOT_CHANNEL.id, parentId: null, guildId: config.global.guildId ?? '0', seq: 0, ts: now,
      editedTs: null, deleted: false,
      author: { id: human?.userIds[0] ?? '100000000000000998', kind: 'human', personId: human?.personId ?? null, personaId: null },
      textRaw: `<@${botUserId}> tu joues ce soir ?`, text: `@${people.label(botUserId, null)} tu joues ce soir ?`,
      replyTo: null, mentions: { userIds: [botUserId], roleIds: [], everyone: false }, media: [], reactions: [], isCommand: false,
      nonce: null,
    };
    await director.onEvent({ type: 'message', turn });
    const res = await drive(clock, director.tick(DRY_BOOT_CHANNEL.id, 'dry-boot'), DRY_BOOT_TICK_MAX_MS, 'le tick');
    if (!res) throw new Error('--dry-boot : le tick n’a rien décidé');
    await clock.advanceBy(DRY_BOOT_DRAIN_MS);

    const claims = res.claims.map((c) => ({ id: c.id, persona: c.personaId, state: c.state, reason: c.reason }));
    const unfinished = claims.filter((c) => !['sent', 'cancelled', 'failed'].includes(c.state));
    if (unfinished.length) throw new Error(`--dry-boot : ${unfinished.length} claim(s) pas terminée(s)`);
    /** @type {Record<string, number>} */
    const llmCalls = {};
    for (const s of Object.values(stubs)) for (const c of s.calls) llmCalls[c.kind] = (llmCalls[c.kind] ?? 0) + 1;
    /** @type {DryBootSummary} */
    const summary = {
      personas: personas.map((p) => p.id),
      notLoaded: enabled - personas.length,
      tick: { reason: res.trace.reason ?? null, claims: res.claims.length },
      claims,
      sent: sim.sent.length,
      llmCalls,
    };
    log.info('dry-boot terminé', {
      personas: summary.personas.length, claims: claims.length, states: claims.map((c) => c.state).join(',') || '-',
      sent: summary.sent, llm: Object.entries(llmCalls).map(([k, n]) => `${k}:${n}`).join(',') || '-',
      ...(real ? { notLoaded: summary.notLoaded } : {}),
    });
    return summary;
  } finally {
    await app.stop();
  }
}

// ───────────────────────────── main ─────────────────────────────

/**
 * Process-level guards of a real run: an unhandled rejection is logged (failure means silence, never a crash: the
 * Director already guards its own timers); SIGINT / SIGTERM stop the engine (Discord clients closed, claims cancelled,
 * store closed) before exiting.
 * @param {App} app @param {Logger} log
 */
function installProcessHandlers(app, log) {
  process.on('unhandledRejection', (e) => log.error('promesse rejetée non gérée', { error: errName(e), msg: errMsg(e) }));
  /** @param {NodeJS.Signals} signal */
  const shutdown = (signal) => {
    log.info('arrêt demandé', { signal });
    app.stop()
      .catch((e) => log.error('arrêt en échec', { error: errName(e) }))
      .finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

/**
 * @param {string[]} argv `[profile] [--check-config] [--dry-run] [--sim]` or `--dry-boot`
 * @param {{ env?: NodeJS.ProcessEnv, logSink?: (line: string, level: LogLevel) => void }} [o]
 */
async function main(argv, { env = process.env, logSink } = {}) {
  const args = parseArgs(argv);
  if (args.dryBoot) {
    // A8.11: PB_DATA_DIR (only that variable) points the dry-boot at a real data dir
    await dryBoot({ logSink, dryRun: args.dryRun, ...(env.PB_DATA_DIR ? { dataDir: path.resolve(env.PB_DATA_DIR) } : {}) });
    return;
  }
  const dataDir = path.resolve(env.PB_DATA_DIR || 'data');
  const bootLog = createLogger({ level: 'info', sink: logSink });
  const config = loadConfig(args.profile, dataDir, { env, log: bootLog.child({ scope: 'config' }) });
  if (args.dryRun) config.global.dryRun = true;
  const log = createLogger({ level: config.global.log.level, sink: logSink });

  if (args.checkConfig) {
    log.info('configuration valide', summarize(config));
    return;
  }
  if (!config.global.enabled) {
    log.warn('moteur désactivé (enabled: false dans la config)');
    return;
  }
  const clock = new RealClock();
  const app = createApp({ config, dataDir, log, clock, rng: makeRng(`run-${clock.now()}`), transport: args.transport });
  installProcessHandlers(app, log);
  await app.start();
}

module.exports = {
  main, createApp, parseArgs, summarize, requireLater, requireOptional, healthChecks, startOfLocalDay, createDataLoader, LATER,
  createRecordingTransport, createSimTransport, dryBoot, snowflakeAt, DRY_BOOT_DIR, placeholderBible, withPlaceholderBibles,
};

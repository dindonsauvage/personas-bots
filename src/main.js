'use strict';
/**
 * Wiring (SPEC §2): loadConfig → openDb → People → LlmClient → PersonaRuntimes → Director → Transport (discord|sim).
 * Modules owned by later work packages are required lazily, at call time, so this file loads (and
 * `--check-config` works) before they exist. Constructor shapes follow SPEC §4 where it gives them;
 * the owning package adjusts its call here when it lands.
 */
const path = require('node:path');
const { loadConfig } = require('./config/load');
const { createLogger } = require('./obs/log');
const { RealClock } = require('./core/clock');
const { makeRng } = require('./core/rng');

/** @typedef {import('./types').LoadedConfig} LoadedConfig */
/** @typedef {import('./types').Logger} Logger */
/** @typedef {import('./types').Clock} Clock */
/** @typedef {import('./types').Rng} Rng */

/** Modules of later packages: path relative to src/, owning package. */
const LATER = /** @type {const} */ ({
  db: ['./store/db', 'WP4'],
  people: ['./core/people', 'WP1'],
  llm: ['./llm/client', 'WP3'],
  persona: ['./persona/persona', 'WP12'],
  director: ['./core/director', 'WP10'],
  gateway: ['./discord/gateway', 'WP13'],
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

/**
 * @param {string[]} argv
 * @returns {{ profile: string|null, checkConfig: boolean, dryRun: boolean, transport: 'discord'|'sim' }}
 */
function parseArgs(argv) {
  const flags = new Set(argv.filter((a) => a.startsWith('--')));
  const known = ['--check-config', '--dry-run', '--sim'];
  for (const f of flags) if (!known.includes(f)) throw new Error(`option inconnue : ${f} (connues : ${known.join(', ')})`);
  const positional = argv.filter((a) => !a.startsWith('--'));
  if (positional.length > 1) throw new Error('un seul profil attendu : node . [profil]');
  return {
    profile: positional[0] ?? null,
    checkConfig: flags.has('--check-config'),
    dryRun: flags.has('--dry-run'),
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

/**
 * Lazily built application graph. Nothing from a later package is touched until it is first used.
 * @param {{ config: LoadedConfig, dataDir: string, log: Logger, clock: Clock, rng: Rng, transport: 'discord'|'sim' }} deps
 */
function createApp({ config, dataDir, log, clock, rng, transport }) {
  /** @type {Map<string, any>} */
  const built = new Map();
  /** @param {string} name @param {() => any} factory @returns {() => any} */
  const lazy = (name, factory) => () => {
    if (!built.has(name)) built.set(name, factory());
    return built.get(name);
  };
  const g = config.global;
  /** @param {string} rel */
  const dataPath = (rel) => path.join(dataDir, rel);

  const app = {
    config,
    log,
    clock,
    rng,
    store: lazy('store', () => requireLater('db').openDb(dataPath(g.paths.state), { log: log.child({ scope: 'store' }) })),
    people: lazy('people', () => {
      const { readJson } = require('./config/load');
      return requireLater('people').People.load(readJson(dataPath(g.paths.people), g.paths.people), config.personas);
    }),
    llm: lazy('llm', () => new (requireLater('llm').LlmClient)({
      cfg: g.llm, secrets: config.secrets, store: app.store(), clock, log: log.child({ scope: 'llm' }),
    })),
    personaRuntimes: lazy('personaRuntimes', () => Promise.all(
      config.personas.filter((p) => p.enabled).map((p) => requireLater('persona').PersonaRuntime.load(p, dataDir, app.people())),
    )),
    transport: lazy('transport', () => (transport === 'sim'
      ? requireLater('simTransport').createSimTransport({ clock, log: log.child({ scope: 'sim' }) })
      : requireLater('gateway').createGateway({ config, log: log.child({ scope: 'discord' }), clock }))),
    director: lazy('director', async () => new (requireLater('director').Director)({
      config, clock, rng, log: log.child({ scope: 'director' }), store: app.store(), people: app.people(),
      llm: app.llm(), personas: await app.personaRuntimes(), transport: app.transport(),
    })),
    async start() {
      const director = await app.director();
      await director.start();
      log.info('moteur démarré', summarize(config));
    },
  };
  return app;
}

/**
 * @param {string[]} argv `[profile] [--check-config] [--dry-run] [--sim]`
 * @param {{ env?: NodeJS.ProcessEnv, logSink?: (line: string, level: import('./types').LogLevel) => void }} [o]
 */
async function main(argv, { env = process.env, logSink } = {}) {
  const args = parseArgs(argv);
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
  await app.start();
}

module.exports = { main, createApp, parseArgs, summarize, requireLater, requireOptional, LATER };

'use strict';
/**
 * SYNTHETIC world of the CI scenarios (sim/scenarios/*.json): fictional people Camille, Alex, Sam and Léa, persona ids
 * "exemple" (twin Camille), "autre" (Alex) and "tiers" (Sam), fake ids 1000…/9000…, invented French lines. No real name,
 * id or message. Stats come from the committed synthetic builders (test/fixtures/synthetic.js); the persona "exemple"
 * of the real-composer scenarios is the WP12 fixture persona (test/fixtures/persona: bible, stats, lexicon, char LMs,
 * GIF bank, denylist, and a retrieval index built from its synthetic units into a temp dir).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { FEATURE_NAMES } = require('../src/core/features');
const { GlobalConfigSchema, PersonaConfigSchema } = require('../src/data/schemas');
const { openDatabase } = require('../src/store/db');
const { PersonaRuntime } = require('../src/persona/persona');
const { makePersonStats, quantiles } = require('../test/fixtures/synthetic');

/** @typedef {import('../src/types').PeopleFile} PeopleFile */
/** @typedef {import('../src/types').PersonStats} PersonStats */
/** @typedef {import('../src/types').PersonaConfig} PersonaConfig */
/** @typedef {import('../src/types').GlobalConfig} GlobalConfig */
/** @typedef {import('../src/types').TurnTakingModel} TurnTakingModel */
/** @typedef {import('../src/core/people').People} People */

/** Monday 5 October 2026, 21:00 in Paris (19:00 UTC): an evening, the bots are "online". */
const T0 = Date.UTC(2026, 9, 5, 19, 0, 0);
const GUILD = '900000000000000001';
const CHANNELS = Object.freeze({
  CH: { id: '900000000000000301', name: 'spam-de-bots' },
  CH2: { id: '900000000000000302', name: 'autre-spam' },
});

const U = Object.freeze({
  camille: '100000000000000021',
  alex: '100000000000000022',
  sam: '100000000000000023',
  lea: '100000000000000024',
  'bot:exemple': '100000000000000121',
  'bot:autre': '100000000000000122',
  'bot:tiers': '100000000000000123',
});

/** persona id → [twin personId, bot user id] */
const PERSONAS = Object.freeze({
  exemple: ['camille', U['bot:exemple']], autre: ['alex', U['bot:autre']], tiers: ['sam', U['bot:tiers']],
});

/** @returns {PeopleFile} */
function makePeopleFile() {
  return {
    version: 1,
    persons: [
      { personId: 'camille', firstName: 'Camille', pronoun: 'elle', userIds: [U.camille], aliases: [{ a: 'camille', m: 'word' }, { a: 'cam', m: 'word' }], personaId: 'exemple' },
      { personId: 'alex', firstName: 'Alex', pronoun: 'il', userIds: [U.alex], aliases: [{ a: 'alex', m: 'word' }], personaId: 'autre' },
      { personId: 'sam', firstName: 'Sam', pronoun: 'il', userIds: [U.sam], aliases: [{ a: 'sam', m: 'word' }], personaId: 'tiers' },
      { personId: 'lea', firstName: 'Léa', pronoun: 'elle', userIds: [U.lea], aliases: [{ a: 'léa', m: 'word' }], personaId: null },
    ],
    thirdPartyBotIds: [],
    legacyPersonaBotIds: [],
  };
}

/**
 * Sets a dotted path of a plain object. @param {Record<string, any>} obj @param {string} dotted @param {unknown} value
 */
function setPath(obj, dotted, value) {
  const keys = dotted.split('.');
  let o = obj;
  for (const k of keys.slice(0, -1)) {
    if (!o[k] || typeof o[k] !== 'object') o[k] = {};
    o = o[k];
  }
  o[keys[keys.length - 1]] = value;
}

/**
 * A stats override value: `{ "q": [lo, hi] }` is 21 geometric quantiles from lo to hi; anything else is taken as is.
 * @param {unknown} v
 */
function statValue(v) {
  if (v && typeof v === 'object' && !Array.isArray(v) && Array.isArray(/** @type {any} */ (v).q)) {
    const [lo, hi] = /** @type {any} */ (v).q;
    return quantiles(lo, hi);
  }
  return v;
}

/**
 * Synthetic stats with short latencies (seconds), no late answers, no reactions, no crossed messages (the WP10
 * scenario defaults), then the scenario's dotted overrides.
 * @param {string} personId
 * @param {Record<string, unknown>} [overrides]
 * @returns {PersonStats}
 */
function makeStats(personId, overrides = {}) {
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
  for (const [k, v] of Object.entries(overrides)) setPath(/** @type {any} */ (s), k, statValue(v));
  return s;
}

/**
 * Synthetic turn-taking model (pipeline step 10 shape): only the address weight matters by default. Not addressed:
 * σ(−7) ≈ 0.1 %; a mention or reply (addr 1): σ(5) → capped at 0.97; a vocative name (0.7): σ(1.4) ≈ 0.80.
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
 * The scenarios' global config: defaults, high LLM rate (virtual time), then the scenario's overrides.
 * @param {Record<string, any>} [overrides]
 * @returns {GlobalConfig}
 */
function makeGlobal(overrides = {}) {
  return GlobalConfigSchema.parse(deepMerge({ version: 2, guildId: GUILD, guildName: 'Serveur de test', llm: { rps: 1000 } }, overrides));
}

/**
 * @param {readonly string[]} enabled persona ids enabled in this scenario
 * @param {Record<string, any>} [overrides] merged into every persona config
 * @returns {PersonaConfig[]}
 */
function makePersonaCfgs(enabled, overrides = {}) {
  return Object.entries(PERSONAS).map(([id, [personId, botUserId]]) => PersonaConfigSchema.parse(deepMerge({
    version: 2, id, enabled: enabled.includes(id), personId, discord: { botUserId },
  }, overrides)));
}

const PERSONA_FIXTURE_DIR = path.join(__dirname, '..', 'test', 'fixtures', 'persona', 'data');

/** @type {string|null} */
let indexFile = null;

/** The synthetic retrieval index of the fixture persona, built once per process into a temp dir. */
function fixtureIndex() {
  if (!indexFile) {
    const { buildIndex } = require('../test/fixtures/persona/generate');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-sim-'));
    process.on('exit', () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Windows: a handle still open keeps the file; the OS temp cleanup takes it
      }
    });
    indexFile = path.join(dir, 'exemple.sqlite');
    buildIndex(indexFile);
  }
  return indexFile;
}

/**
 * The real PersonaRuntime of "exemple" from the WP12 fixture data dir (test/fixtures/persona/data), through the
 * same injected loader shape as src/main.js.
 * @param {PersonaConfig} cfg
 * @param {People} people
 * @param {Partial<GlobalConfig['retrieval']>} [retrieval]
 */
async function fixturePersonaRuntime(cfg, people, retrieval = {}) {
  /** @param {string} rel */
  const abs = (rel) => path.join(PERSONA_FIXTURE_DIR, rel);
  const loader = {
    /** @param {string} rel */
    readJson: (rel) => JSON.parse(fs.readFileSync(abs(rel), 'utf8')),
    /** @param {string} rel */
    readText: (rel) => fs.readFileSync(abs(rel), 'utf8'),
    /** @param {string} rel */
    readGzipJson: (rel) => JSON.parse(zlib.gunzipSync(fs.readFileSync(abs(rel))).toString('utf8')),
    openSqlite: () => openDatabase(fixtureIndex(), { readOnly: true }),
  };
  const files = {
    bible: 'bibles/exemple.md', stats: 'stats/camille.json', lexicon: 'stats/camille.lexicon.json',
    charlm: 'stats/camille.charlm.json.gz', index: 'index/exemple.sqlite', gifs: 'gifs/exemple.json',
  };
  return PersonaRuntime.load({ ...cfg, files }, loader, people, { retrieval: { lowDataUnits: 10, ...retrieval } });
}

module.exports = {
  T0, GUILD, CHANNELS, U, PERSONAS, makePeopleFile, makeStats, makeModel, makeGlobal, makePersonaCfgs, deepMerge, setPath,
  fixturePersonaRuntime, quantiles,
};

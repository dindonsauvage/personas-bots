'use strict';
/**
 * loadConfig (SPEC §4, §19): global + persona files, v1 migration, validation, env secrets.
 * Secrets never stay in the returned configs: they live in a `secrets` object that prints as "[redacted]".
 */
const fs = require('node:fs');
const path = require('node:path');
const util = require('node:util');
const { GlobalConfigSchema, PersonaConfigSchema, PeopleFileSchema, parseOrThrow, withPersonaScales } = require('../data/schemas');
const { migrateV1Global, migrateV1Persona, isV2, tokenEnvFor } = require('./migrate');
const { nullLogger } = require('../obs/log');

/** @typedef {import('../types').GlobalConfig} GlobalConfig */
/** @typedef {import('../types').PersonaConfig} PersonaConfig */
/** @typedef {import('../types').PeopleFile} PeopleFile */
/** @typedef {import('../types').LoadedConfig} LoadedConfig */
/** @typedef {import('../types').Secrets} Secrets */
/** @typedef {import('../types').Logger} Logger */

/** @param {string} message */
function configError(message) {
  const err = new Error(message);
  err.name = 'ConfigError';
  return err;
}

/**
 * Drops a UTF-8 byte order mark (Windows editors add one; JSON.parse rejects it).
 * @param {string} s
 */
function stripBom(s) {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

/**
 * Reads a JSON file. A syntax error reports the position, or V8's message with its quoted excerpt
 * of the source removed: that excerpt could be a secret.
 * @param {string} file
 * @param {string} label shown in errors
 * @returns {unknown}
 */
function readJson(file, label) {
  const raw = stripBom(fs.readFileSync(file, 'utf8'));
  try {
    return JSON.parse(raw);
  } catch (e) {
    const msg = e instanceof Error ? e.message : '';
    const where = /line \d+ column \d+/.exec(msg)?.[0]
      ?? /position \d+/.exec(msg)?.[0]
      ?? msg.replace(/"[\s\S]*"/g, '…').slice(0, 80);
    throw configError(`${label} : JSON invalide (${where})`);
  }
}

/**
 * Conventional data paths for the files a persona config leaves null.
 * @param {PersonaConfig} p
 * @returns {PersonaConfig['files']}
 */
function resolvePersonaFiles(p) {
  const f = p.files;
  const pid = p.personId;
  return {
    bible: f.bible ?? `bibles/${p.id}.md`,
    stats: f.stats ?? (pid ? `stats/${pid}.json` : null),
    lexicon: f.lexicon ?? (pid ? `stats/${pid}.lexicon.json` : null),
    charlm: f.charlm ?? (pid ? `stats/${pid}.charlm.json.gz` : null),
    index: f.index ?? `index/${p.id}.sqlite`,
    gifs: f.gifs ?? `gifs/${p.id}.json`,
  };
}

/**
 * `ignoreChannels` of a persona: persona list ∪ global list (§19.3), deduplicated.
 * @param {GlobalConfig} global
 * @param {PersonaConfig} persona
 */
function ignorePatternsFor(global, persona) {
  return [...new Set([...persona.ignoreChannels, ...global.ignoreChannels])];
}

/**
 * @param {Map<string, string>} llmKeys provider name → key
 * @param {Map<string, string>} discordTokens persona id → token
 * @returns {Secrets}
 */
function makeSecrets(llmKeys, discordTokens) {
  return Object.freeze({
    llmKey: (/** @type {string} */ name) => llmKeys.get(name) ?? null,
    discordToken: (/** @type {string} */ id) => discordTokens.get(id) ?? null,
    toJSON: () => '[redacted]',
    [util.inspect.custom]: () => '[Secrets redacted]',
  });
}

/**
 * Why a persona's identity is not resolved (SPEC §24: such a persona stays disabled), or null if it is:
 * its personId must exist in people.json and that person must point back to this persona.
 * @param {PersonaConfig} persona
 * @param {PeopleFile|null} people
 * @returns {string|null}
 */
function identityProblem(persona, people) {
  if (persona.personId === null) return 'personId null';
  if (!people) return 'people.json absent';
  const person = people.persons.find((p) => p.personId === persona.personId);
  if (!person) return 'personId absent de people.json';
  if (person.personaId !== persona.id) return 'people.json associe ce personId à une autre persona';
  return null;
}

/**
 * @param {string} dataDir
 * @param {string} rel
 * @param {Logger} log
 * @returns {PeopleFile|null}
 */
function loadPeople(dataDir, rel, log) {
  const file = path.join(dataDir, rel);
  if (!fs.existsSync(file)) {
    log.info('people.json absent : personas sans personId, affinités v1 non migrées', { path: rel });
    return null;
  }
  return parseOrThrow(PeopleFileSchema, readJson(file, rel), rel);
}

/**
 * v2 top-level sections a v1 global file may carry (A11.7): the live data/config.json is still a v1 file (its
 * `mistralApiKey` and `realNames` are read elsewhere), and the settings chosen since (`personaScales`, caps…) live
 * next to them. Every v2 key except those the v1 migration maps itself.
 */
const V1_OVERLAY_KEYS = Object.freeze(Object.keys(GlobalConfigSchema.shape).filter((k) => !['version', 'ignoreChannels', 'timeZone'].includes(k)));

/**
 * The global config of a parsed file: a v2 file is validated; a v1 file is migrated (SPEC §19.3) and the v2 sections
 * it also holds (V1_OVERLAY_KEYS, validated as v2) are applied on top. `notes`: key names and counts, never values.
 * @param {unknown} raw parsed JSON
 * @param {string} label file name, for errors
 * @param {string[]} [notes]
 * @returns {{ global: GlobalConfig, migrated: boolean }}
 */
function globalFromRaw(raw, label, notes = []) {
  if (isV2(raw)) return { global: parseOrThrow(GlobalConfigSchema, raw, label), migrated: false };
  const isObj = raw !== null && typeof raw === 'object' && !Array.isArray(raw);
  /** @type {Record<string, unknown>} */
  const v1 = isObj ? { .../** @type {Record<string, unknown>} */ (raw) } : {};
  /** @type {Record<string, unknown>} */
  const overlay = {};
  for (const k of V1_OVERLAY_KEYS) {
    if (!Object.hasOwn(v1, k)) continue;
    overlay[k] = v1[k];
    delete v1[k];
  }
  const migrated = migrateV1Global(isObj ? v1 : raw, notes);
  if (!Object.keys(overlay).length) return { global: migrated, migrated: true };
  notes.push(`sections v2 appliquées : ${Object.keys(overlay).sort().join(', ')}`);
  return { global: parseOrThrow(GlobalConfigSchema, { ...migrated, ...overlay }, `${label} (sections v2)`), migrated: true };
}

/**
 * @param {string|null|undefined} [profile] `node . <profile>` → data/config-<profile>.json
 * @param {string} [dataDir]
 * @param {{ env?: NodeJS.ProcessEnv, log?: Logger }} [o]
 * @returns {LoadedConfig}
 * @throws {Error} ConfigError on a missing or invalid file
 */
function loadConfig(profile, dataDir = 'data', { env = process.env, log = nullLogger } = {}) {
  if (profile && !/^[\w-]+$/.test(profile)) throw configError(`profil invalide : ${profile}`);
  const globalRel = profile ? `config-${profile}.json` : 'config.json';
  const globalFile = path.join(dataDir, globalRel);
  if (!fs.existsSync(globalFile)) {
    throw configError(`config introuvable : ${globalFile} (copiez data/config.json.example)`);
  }

  /** @type {string[]} */
  const migrated = [];
  const rawGlobal = readJson(globalFile, globalRel);
  /** @type {string[]} */
  const globalNotes = [];
  const { global, migrated: globalMigrated } = globalFromRaw(rawGlobal, globalRel, globalNotes);
  if (globalMigrated) {
    migrated.push(globalRel);
    log.info('config globale v1 migrée en v2', { file: globalRel, notes: globalNotes.length });
    for (const note of globalNotes) log.info(`migration : ${note}`, { file: globalRel });
  }
  if (env.PB_DRY_RUN === '1') global.dryRun = true;

  const people = loadPeople(dataDir, global.paths.people, log);
  const replyProvider = global.llm.providers[global.llm.routes.reply.provider];

  const personasDir = path.join(dataDir, 'personas');
  const personaFiles = fs.existsSync(personasDir)
    ? fs.readdirSync(personasDir).filter((f) => f.endsWith('.json')).sort()
    : [];

  /** @type {PersonaConfig[]} */
  const personas = [];
  /** @type {Map<string, string>} */
  const discordTokens = new Map();
  for (const file of personaFiles) {
    const rel = `personas/${file}`;
    const id = file.slice(0, -'.json'.length);
    const raw = readJson(path.join(personasDir, file), rel);
    /** @type {PersonaConfig} */
    let persona;
    if (isV2(raw)) {
      persona = parseOrThrow(PersonaConfigSchema, raw, rel);
      if (persona.id !== id) throw configError(`${rel} : "id" (${persona.id}) doit être le nom du fichier (${id})`);
    } else {
      /** @type {string[]} */
      const notes = [];
      persona = migrateV1Persona(raw, people, { id, notes });
      migrated.push(rel);
      log.info('persona v1 migrée en v2 (désactivée)', { persona: id, notes: notes.length });
      for (const note of notes) log.info(`migration : ${note}`, { persona: id });
    }
    const problem = identityProblem(persona, people);
    if (problem && persona.personId !== null && people) {
      log.warn('identité incohérente', { persona: id, personId: persona.personId, reason: problem });
    }
    if (problem && persona.enabled) {
      persona = { ...persona, enabled: false };
      log.warn('persona désactivée : identité non confirmée (H2)', { persona: id, reason: problem });
    }
    const model = persona.llm.model;
    if (model !== null && replyProvider?.type !== 'stub' && !Object.hasOwn(global.llm.prices, model)) {
      throw configError(`${rel} : pas de prix pour le modèle ${model} (llm.prices de ${globalRel})`);
    }

    const tokenEnv = persona.discord.tokenEnv ?? tokenEnvFor(id);
    const fromEnv = env[tokenEnv];
    if (fromEnv) {
      discordTokens.set(id, fromEnv);
    } else if (persona.discord.token) {
      discordTokens.set(id, persona.discord.token);
      log.warn('token Discord inline toléré : préférez la variable d’environnement', { persona: id, env: tokenEnv });
    } else if (persona.enabled) {
      log.warn('persona activée sans token Discord', { persona: id, env: tokenEnv });
    }
    // A11.7: the global personaScales entry of this persona over its own scales (the persona file is never rewritten)
    personas.push(withPersonaScales(global, {
      ...persona,
      discord: { ...persona.discord, tokenEnv, token: null },
      files: resolvePersonaFiles(persona),
    }));
  }
  const scaled = Object.keys(global.personaScales);
  const unknownScaled = scaled.filter((id) => !personas.some((p) => p.id === id));
  if (scaled.length) log.info('échelles d’activité par persona appliquées', { personas: scaled.length - unknownScaled.length });
  if (unknownScaled.length) log.warn('personaScales : persona inconnue', { personas: unknownScaled });

  /** @type {Map<string, string>} */
  const llmKeys = new Map();
  for (const [name, provider] of Object.entries(global.llm.providers)) {
    const key = provider.apiKeyEnv ? env[provider.apiKeyEnv] : undefined;
    if (key) llmKeys.set(name, key);
    else if (provider.type !== 'stub' && provider.apiKeyEnv) {
      log.warn('clé API absente : ce fournisseur LLM est inutilisable', { provider: name, env: provider.apiKeyEnv });
    }
  }

  log.info('configuration chargée', {
    profile: profile ?? null,
    personas: personas.length,
    enabled: personas.filter((p) => p.enabled).length,
    migrated: migrated.length,
    dryRun: global.dryRun,
  });

  return {
    global,
    personas,
    secrets: makeSecrets(llmKeys, discordTokens),
    sources: { global: globalRel, personas: personaFiles.map((f) => `personas/${f}`), migrated },
  };
}

module.exports = {
  loadConfig, readJson, stripBom, resolvePersonaFiles, ignorePatternsFor, makeSecrets, identityProblem, globalFromRaw, V1_OVERLAY_KEYS,
};

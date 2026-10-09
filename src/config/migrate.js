'use strict';
/**
 * v1 → v2 configuration migration (SPEC §19.3). Pure functions: no file access, no logging.
 * Each function can push human-readable notes (key names and counts, never values) into `notes`.
 */
const { GlobalConfigSchema, PersonaConfigSchema, V1GlobalSchema, V1PersonaSchema, parseOrThrow } = require('../data/schemas');

/** @typedef {import('../types').GlobalConfig} GlobalConfig */
/** @typedef {import('../types').PersonaConfig} PersonaConfig */
/** @typedef {import('../types').PeopleFile} PeopleFile */
/** @typedef {import('../types').PersonId} PersonId */

/** v1 `aiFrequence` that maps to scales.speak = 1. */
const V1_SPEAK_BASE = 0.3;
/** v1 `reactionFrequence` that maps to scales.reactions = 1. */
const V1_REACTION_BASE = 0.06;

/** @param {unknown} json */
function isV2(json) {
  return typeof json === 'object' && json !== null && /** @type {{ version?: unknown }} */ (json).version === 2;
}

/**
 * Default env variable holding a persona's Discord token: DISCORD_TOKEN_<ID>.
 * @param {string} personaId
 */
function tokenEnvFor(personaId) {
  return `DISCORD_TOKEN_${personaId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

/**
 * Lowercase and strip accents, for exact alias comparison.
 * @param {string} s
 */
function foldKey(s) {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
}

/** @param {Record<string, unknown>} obj @param {Iterable<string>} used @param {string[]} notes */
function noteIgnoredKeys(obj, used, notes) {
  const usedSet = new Set(used);
  const ignored = Object.keys(obj).filter((k) => !usedSet.has(k)).sort();
  if (ignored.length) notes.push(`clés v1 ignorées : ${ignored.join(', ')}`);
}

/**
 * @param {unknown} v1 parsed v1 data/config.json
 * @param {string[]} [notes]
 * @returns {GlobalConfig}
 */
function migrateV1Global(v1, notes = []) {
  const src = parseOrThrow(V1GlobalSchema, v1, 'config.json (v1)');
  /** @type {Record<string, unknown>} */
  const out = { version: 2 };
  const used = ['version', 'ignoreChannels', 'timeZone', 'realNames', 'mistralApiKey'];
  if (src.ignoreChannels) out.ignoreChannels = src.ignoreChannels;
  if (src.timeZone) out.timeZone = src.timeZone;
  if (src.mistralApiKey) notes.push('mistralApiKey supprimée : la clé se lit dans la variable MISTRAL_API_KEY');
  if (src.realNames) notes.push(`realNames : ${Object.keys(src.realNames).length} entrées, graine de people.draft.json (non migrées)`);
  noteIgnoredKeys(src, used, notes);
  return parseOrThrow(GlobalConfigSchema, out, 'config.json migrée');
}

/**
 * v1 `realNames` (username → first name), the seed of identity/people.draft.json (pipeline step 02).
 * @param {unknown} v1
 * @returns {Record<string, string>}
 */
function realNamesFromV1(v1) {
  return { ...(parseOrThrow(V1GlobalSchema, v1, 'config.json (v1)').realNames ?? {}) };
}

/**
 * Index of exact folded names → personId: personId, first name, every alias.
 * A name shared by two persons maps to null (ambiguous): it must not pick one of them silently.
 * @param {PeopleFile} people
 */
function aliasIndex(people) {
  /** @type {Map<string, PersonId|null>} */
  const index = new Map();
  for (const p of people.persons) {
    for (const name of [p.personId, p.firstName, ...p.aliases.map((a) => a.a)]) {
      const k = foldKey(name);
      if (!k) continue;
      const prev = index.get(k);
      if (prev === undefined) index.set(k, p.personId);
      else if (prev !== p.personId) index.set(k, null);
    }
  }
  return index;
}

/**
 * v1 affinities have substring keys; v2 keeps only keys equal to a known alias, re-keyed by personId.
 * @param {Record<string, number>|null|undefined} affinities
 * @param {PeopleFile|null} people
 * @param {PersonId|null} selfId
 * @param {string[]} notes
 * @returns {Record<PersonId, number>}
 */
function rekeyAffinities(affinities, people, selfId, notes) {
  const entries = Object.entries(affinities ?? {});
  if (!entries.length) return {};
  if (!people) {
    notes.push(`affinities : ${entries.length} non migrées (people.json absent)`);
    return {};
  }
  const index = aliasIndex(people);
  /** @type {Record<PersonId, number>} */
  const out = {};
  let unresolved = 0;
  let ambiguous = 0;
  let self = 0;
  let invalid = 0;
  for (const [key, mult] of entries) {
    const personId = index.get(foldKey(key));
    if (personId === null) ambiguous++;
    else if (!personId) unresolved++;
    else if (personId === selfId) self++;
    else if (!(mult > 0)) invalid++;
    else if (!Object.hasOwn(out, personId)) out[personId] = mult;
  }
  const kept = Object.keys(out).length;
  notes.push(`affinities : ${kept} migrées, ${unresolved} sans alias exact, ${self} sur soi-même, ${invalid} invalides` +
    (ambiguous ? `, ${ambiguous} ambiguës (alias partagé par plusieurs personnes)` : ''));
  return out;
}

/** @param {number|null|undefined} v @param {number} base */
function scaleFrom(v, base) {
  if (v === null || v === undefined || !Number.isFinite(v)) return 1;
  return Math.max(0, Math.round((v / base) * 1000) / 1000);
}

const HHMM = /^([01]?\d|2[0-3]):[0-5]\d$/;

/**
 * @param {unknown} v1 parsed v1 data/personas/<id>.json
 * @param {PeopleFile|null} people confirmed identity file, or null if it does not exist yet
 * @param {{ id: string, notes?: string[] }} o id = file name without .json
 * @returns {PersonaConfig} always disabled: enabling needs consent and a reviewed bible (H3/H4)
 */
function migrateV1Persona(v1, people, { id, notes = [] }) {
  const src = parseOrThrow(V1PersonaSchema, v1, `personas/${id}.json (v1)`);
  const person = people?.persons.find((p) => p.personaId === id) ?? null;
  if (!person) notes.push('personId inconnu (aucune personne de people.json ne pointe vers cette persona)');
  const personId = person?.personId ?? null;

  const routines = src.routines ?? [];
  /** @type {{ between: [string, string], seed: string }[]} */
  const seeds = [];
  let skippedRoutines = 0;
  for (const r of routines) {
    const b = r.between ?? [];
    if (b.length === 2 && HHMM.test(b[0]) && HHMM.test(b[1]) && r.theme && r.theme.trim()) {
      seeds.push({ between: [b[0], b[1]], seed: r.theme.trim() });
    } else {
      skippedRoutines++;
    }
  }
  if (routines.length) notes.push(`routines : ${seeds.length} graines, ${skippedRoutines} ignorées (sans between valide ou sans theme)`);
  const channels = [...new Set(routines.flatMap((r) => r.channels ?? []))];

  noteIgnoredKeys(src, ['version', 'token', 'ignoreChannels', 'aiFrequence', 'reactionFrequence', 'affinities', 'routines'], notes);

  return parseOrThrow(PersonaConfigSchema, {
    version: 2,
    id,
    enabled: false,
    personId,
    discord: { tokenEnv: tokenEnvFor(id), token: src.token || null, botUserId: null },
    ignoreChannels: src.ignoreChannels ?? [],
    scales: {
      speak: scaleFrom(src.aiFrequence, V1_SPEAK_BASE),
      reactions: scaleFrom(src.reactionFrequence, V1_REACTION_BASE),
    },
    affinityOverrides: rekeyAffinities(src.affinities, people, personId, notes),
    initiative: { enabled: true, channels, seeds },
  }, `personas/${id}.json migrée`);
}

module.exports = {
  migrateV1Global,
  migrateV1Persona,
  realNamesFromV1,
  isV2,
  tokenEnvFor,
  foldKey,
  V1_SPEAK_BASE,
  V1_REACTION_BASE,
};

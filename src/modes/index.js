'use strict';
/**
 * Mode hook (SPEC §18): the registry of modes, their resolution per channel and persona, and the invariants.
 *
 * A mode may only ADD behaviour through the hooks of the Mode typedef (src/types.js). Load-time asserts
 * (`validateMode`, `assertModeConfig`) refuse any other key, so a mode cannot carry caps, chain bounds, safety
 * thresholds or prompt-section orders; runtime clamps (`hazardMult`, `timingMult`) bound what the engine takes from
 * a hook. The safety layer re-runs after `postprocess` (composer) and is never configurable by a mode.
 *
 * Resolution order (first that applies wins, AMENDMENTS A8.1): a `pb mode <id> [ttl]` admin override, then
 * `modes.byChannel` (channel-name regex → id), then the persona's `mode`, then `modes.default` (`realistic`).
 * Pure: no I/O.
 */
const realistic = require('./realistic');

/** @typedef {import('../types').Mode} Mode */
/** @typedef {import('../types').PersonaId} PersonaId */
/** @typedef {import('../types').Logger} Logger */

/** Hooks a mode may define (all optional functions). */
const FUNCTION_HOOKS = Object.freeze(['promptSection', 'cueSuffix', 'adjustHazard', 'plannerAdjust', 'generationParams',
  'postprocess', 'initiativeSeeds']);
const ALLOWED_KEYS = new Set(['id', 'description', 'retrieval', 'timingMult', ...FUNCTION_HOOKS]);
const MODE_ID_RE = /^[a-z][a-z0-9_-]*$/;

/** §18 clamps. */
const HAZARD_MULT = Object.freeze({ min: 0.25, max: 4 });
const TIMING_MULT = Object.freeze({ min: 0.5, max: 2 });

/** @param {number} x @param {number} lo @param {number} hi */
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

/**
 * Load-time assert: a Mode object with only the §18 hooks, each of the right type. Returns it frozen.
 * @param {unknown} mode
 * @returns {Mode}
 */
function validateMode(mode) {
  if (!mode || typeof mode !== 'object') throw new TypeError('mode : objet attendu');
  const m = /** @type {Record<string, unknown>} */ (mode);
  if (typeof m.id !== 'string' || !MODE_ID_RE.test(m.id)) throw new TypeError('mode : id invalide');
  for (const k of Object.keys(m)) {
    if (!ALLOWED_KEYS.has(k)) throw new Error(`mode ${m.id} : clé « ${k} » interdite (un mode ne peut qu'ajouter des sections et ajuster dans les bornes)`);
  }
  for (const k of FUNCTION_HOOKS) {
    if (m[k] !== undefined && typeof m[k] !== 'function') throw new TypeError(`mode ${m.id} : ${k} doit être une fonction`);
  }
  if (m.timingMult !== undefined && !(typeof m.timingMult === 'number' && Number.isFinite(m.timingMult) && m.timingMult > 0)) {
    throw new TypeError(`mode ${m.id} : timingMult doit être un nombre > 0`);
  }
  if (m.retrieval !== undefined) {
    const r = /** @type {Record<string, unknown>} */ (m.retrieval);
    if (!r || typeof r !== 'object') throw new TypeError(`mode ${m.id} : retrieval doit être un objet`);
    for (const k of Object.keys(r)) if (k !== 'boostTags' && k !== 'filter') throw new Error(`mode ${m.id} : retrieval.${k} interdit`);
    if (r.filter !== undefined && typeof r.filter !== 'function') throw new TypeError(`mode ${m.id} : retrieval.filter doit être une fonction`);
    if (r.boostTags !== undefined) {
      const b = /** @type {Record<string, unknown>} */ (r.boostTags);
      if (!b || typeof b !== 'object' || Object.values(b).some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
        throw new TypeError(`mode ${m.id} : retrieval.boostTags doit associer des tags à des nombres`);
      }
    }
  }
  return Object.isFrozen(mode) ? /** @type {Mode} */ (mode) : Object.freeze(/** @type {Mode} */ (mode));
}

/**
 * Registry of the known modes (realistic + the given ones, e.g. later `entraide`, `bagarre`).
 * @param {readonly Mode[]} [extra]
 */
function createModeRegistry(extra = []) {
  /** @type {Map<string, Mode>} */
  const byId = new Map([[realistic.id, validateMode(realistic)]]);
  for (const m of extra) {
    const v = validateMode(m);
    if (byId.has(v.id)) throw new Error(`mode ${v.id} déclaré deux fois`);
    byId.set(v.id, v);
  }
  return {
    /** @param {string} id */
    has: (id) => byId.has(id),
    /** @param {string} id @returns {Mode|null} */
    get: (id) => byId.get(id) ?? null,
    ids: () => [...byId.keys()],
  };
}

/** @typedef {ReturnType<typeof createModeRegistry>} ModeRegistry */

const DEFAULT_REGISTRY = createModeRegistry();

/**
 * What resolution reads from the configuration (LoadedConfig-like: `{ modes: global.modes, personas }`).
 * @typedef {object} ModeConfig
 * @property {{ default?: string, byChannel?: Record<string, string> }} [modes]  GlobalConfig.modes
 * @property {readonly { id: string, mode?: string|null }[]} [personas]
 */

/**
 * A `pb mode <id> [ttl]` admin override. Scope: a persona and/or a channel (name or id); neither = everywhere.
 * @typedef {object} ModeOverride
 * @property {string} mode
 * @property {PersonaId|null} [personaId]
 * @property {string|null} [channel]
 * @property {number|null} [until]  UTC ms; null/absent = until cleared
 */

/**
 * The applicable admin override, most specific first (persona + channel, persona, channel, everywhere).
 * @param {readonly ModeOverride[]} overrides
 * @param {string|null} channelName
 * @param {PersonaId} personaId
 * @param {number} now
 * @param {string|null} channelId
 */
function overrideFor(overrides, channelName, personaId, now, channelId) {
  const live = overrides.filter((o) => o && typeof o.mode === 'string' && (o.until == null || o.until > now));
  /** @param {ModeOverride} o */
  const chOk = (o) => o.channel == null || o.channel === channelName || (channelId !== null && o.channel === channelId);
  /** @param {ModeOverride} o */
  const pOk = (o) => o.personaId == null || o.personaId === personaId;
  /** @param {ModeOverride} o */
  const rank = (o) => (o.personaId != null ? 2 : 0) + (o.channel != null ? 1 : 0);
  const hits = live.filter((o) => chOk(o) && pOk(o)).sort((a, b) => rank(b) - rank(a));
  return hits[0]?.mode ?? null;
}

/**
 * Mode id for a channel and persona (A8.1 order: admin override > byChannel > persona mode > default). Does not check
 * that the configured ids are registered; with `registry`, an override naming a mode that is not registered is
 * ignored (resolution goes on with the next source).
 * @param {string|null} channelName
 * @param {PersonaId} personaId
 * @param {ModeConfig} cfg
 * @param {readonly ModeOverride[]} [overrides]
 * @param {{ now?: number, channelId?: string|null, registry?: ModeRegistry|null }} [o]
 */
function resolveModeId(channelName, personaId, cfg, overrides = [], { now = 0, channelId = null, registry = null } = {}) {
  const usable = registry ? overrides.filter((x) => x && registry.has(x.mode)) : overrides;
  const forced = overrideFor(usable, channelName, personaId, now, channelId);
  if (forced) return forced;
  const byChannel = cfg.modes?.byChannel ?? {};
  if (channelName) {
    for (const [pattern, id] of Object.entries(byChannel)) {
      if (new RegExp(pattern, 'i').test(channelName)) return id;
    }
  }
  const own = cfg.personas?.find((p) => p.id === personaId)?.mode;
  if (own) return own;
  return cfg.modes?.default ?? realistic.id;
}

/** @type {WeakSet<object>} */
const warnedUnknown = new WeakSet();

/**
 * SPEC §4 resolveMode(channelName, personaId, cfg, overrides) → Mode, in the A8.1 order. An admin override naming a
 * mode that is not registered is ignored (the next source applies); a configured id that is not registered (a mode
 * removed from the code) falls back to `realistic` with one warning per logger.
 * @param {string|null} channelName
 * @param {PersonaId} personaId
 * @param {ModeConfig} cfg
 * @param {readonly ModeOverride[]} [overrides]
 * @param {{ now?: number, channelId?: string|null, registry?: ModeRegistry, log?: Logger }} [o]
 * @returns {Mode}
 */
function resolveMode(channelName, personaId, cfg, overrides = [], o = {}) {
  const registry = o.registry ?? DEFAULT_REGISTRY;
  const id = resolveModeId(channelName, personaId, cfg, overrides, { now: o.now, channelId: o.channelId, registry });
  const mode = registry.get(id);
  if (mode) return mode;
  if (o.log && !warnedUnknown.has(o.log)) {
    warnedUnknown.add(o.log);
    o.log.warn('mode inconnu, realistic utilisé', { mode: id });
  }
  return /** @type {Mode} */ (registry.get(realistic.id));
}

/**
 * Load-time assert: every mode id named by the configuration is registered.
 * @param {ModeConfig} cfg
 * @param {ModeRegistry} [registry]
 */
function assertModeConfig(cfg, registry = DEFAULT_REGISTRY) {
  const named = [cfg.modes?.default, ...Object.values(cfg.modes?.byChannel ?? {}), ...(cfg.personas ?? []).map((p) => p.mode)];
  for (const id of named) {
    if (id && !registry.has(id)) throw new Error(`mode inconnu dans la configuration : ${id} (connus : ${registry.ids().join(', ')})`);
  }
}

/**
 * Runtime clamp of a mode's hazard multiplier (§8.4: clamp(adjustHazard ?? 1, 0.25, 4)); a non-finite value counts as 1.
 * @param {number|null|undefined} v
 */
function hazardMult(v) {
  return typeof v === 'number' && Number.isFinite(v) ? clamp(v, HAZARD_MULT.min, HAZARD_MULT.max) : 1;
}

/**
 * Runtime clamp of mode.timingMult to [0.5, 2] (absent or invalid = 1).
 * @param {Mode|null|undefined} mode
 */
function timingMult(mode) {
  const v = mode?.timingMult;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? clamp(v, TIMING_MULT.min, TIMING_MULT.max) : 1;
}

module.exports = {
  resolveMode,
  resolveModeId,
  validateMode,
  createModeRegistry,
  assertModeConfig,
  hazardMult,
  timingMult,
  DEFAULT_REGISTRY,
  HAZARD_MULT,
  TIMING_MULT,
  FUNCTION_HOOKS,
};

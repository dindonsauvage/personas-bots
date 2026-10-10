'use strict';
/**
 * Channel policy (SPEC §4, §19.3, C13), ported from master's persona.js `filterChannels` with the same
 * semantics:
 * - each pattern is `new RegExp(p, 'i')` tested on the channel name; a channel without a name is ignored;
 * - the persona's patterns ∪ the global patterns; any match means ignored;
 * - initiative also needs a match of its include patterns when that list is non-empty (old routines[].channels;
 *   the persona list and the global `initiative.channels` must each match when non-empty).
 *
 * threadPolicy picks the name a thread is judged by: "self" (default, the v1 behaviour: the thread's own
 * name), "parent" (its parent channel's name; unknown parent → not allowed), "either" (AMENDMENTS A7.4:
 * allowed if the thread's own name or its parent's name is allowed; each name is judged on its own with the
 * usual rule, ignore wins, so a thread whose own name is ignored is still allowed under an allowed parent).
 */

/**
 * Verbatim port of master persona.js `filterChannels` (the parity test runs both on the same inputs).
 * @param {string[]} channels channel names
 * @param {string[]} ignorePatterns
 * @param {string[]} [patterns] include patterns; empty = every channel
 * @returns {string[]}
 */
function filterChannels(channels, ignorePatterns, patterns = []) {
  return channels.filter((channel) => {
    for (const iPattern of ignorePatterns) if (channel.match(new RegExp(iPattern, 'i'))) return false;
    if (patterns.length === 0) return true;
    for (const pattern of patterns) if (channel.match(new RegExp(pattern, 'i'))) return true;
    return false;
  });
}

/**
 * @typedef {object} ChannelInfo
 * @property {string|null} [name]
 * @property {string|null} [parentName]  parent channel of a thread
 * @property {boolean} [isThread]
 */

/** @typedef {'self'|'parent'|'either'} ThreadPolicy */

/**
 * @typedef {object} PolicyGlobal  what the policy reads from GlobalConfig
 * @property {string[]} [ignoreChannels]
 * @property {ThreadPolicy} [threadPolicy]
 * @property {{ channels?: string[] }} [initiative]
 */

/**
 * @typedef {object} PolicyPersona  what the policy reads from a PersonaConfig
 * @property {string} id
 * @property {string[]} [ignoreChannels]
 * @property {{ channels?: string[] }} [initiative]
 */

/**
 * Names a channel is judged by under the thread policy; null = no usable name (not allowed).
 * @param {ChannelInfo} ch
 * @param {ThreadPolicy} policy
 * @returns {string[]|null} any of them may qualify
 */
function namesFor(ch, policy) {
  const own = ch.name ?? '';
  if (!ch.isThread || policy === 'self') return [own];
  const parent = ch.parentName ?? null;
  if (policy === 'parent') return parent === null ? null : [parent];
  return parent === null ? [own] : [own, parent];
}

/** @param {readonly string[]} patterns */
const compile = (patterns) => patterns.map((p) => new RegExp(p, 'i'));

/**
 * Same test as filterChannels on one name (precompiled: a non-global RegExp keeps no state between tests).
 * An empty name never passes: master read `filterChannels([name], …)[0]` as a boolean, so "" was ignored.
 * @param {string} name
 * @param {RegExp[]} ignore
 * @param {RegExp[][]} includeLists each non-empty list must match
 */
function passes(name, ignore, includeLists) {
  if (!name) return false;
  if (ignore.some((re) => re.test(name))) return false;
  return includeLists.every((list) => list.length === 0 || list.some((re) => re.test(name)));
}

/**
 * @param {{ global: PolicyGlobal, personas: readonly PolicyPersona[] }} o
 *   personas: the personas that count (allowedForAny scans exactly these; pass the enabled ones live)
 */
function createChannelPolicy({ global, personas }) {
  const policy = global.threadPolicy ?? 'self';
  const globalIgnore = global.ignoreChannels ?? [];
  const globalInitiative = compile(global.initiative?.channels ?? []);
  const byId = new Map(personas.map((p) => [p.id, {
    ignore: compile([...(p.ignoreChannels ?? []), ...globalIgnore]),
    initiative: compile(p.initiative?.channels ?? []),
  }]));

  /**
   * @param {string} personaId
   * @param {ChannelInfo} channel
   */
  function isAllowed(personaId, channel) {
    const p = byId.get(personaId);
    const names = namesFor(channel, policy);
    if (!p || !names) return false;
    return names.some((n) => passes(n, p.ignore, []));
  }

  /** @param {ChannelInfo} channel */
  function allowedForAny(channel) {
    for (const id of byId.keys()) if (isAllowed(id, channel)) return true;
    return false;
  }

  /**
   * @param {string} personaId
   * @param {ChannelInfo} channel
   */
  function initiativeAllowed(personaId, channel) {
    const p = byId.get(personaId);
    const names = namesFor(channel, policy);
    if (!p || !names) return false;
    return names.some((n) => passes(n, p.ignore, [p.initiative, globalInitiative]));
  }

  return { isAllowed, allowedForAny, initiativeAllowed, threadPolicy: policy };
}

/** @typedef {ReturnType<typeof createChannelPolicy>} ChannelPolicy */

module.exports = { filterChannels, createChannelPolicy, namesFor };

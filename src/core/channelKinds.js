'use strict';
/**
 * Channel kinds (AMENDMENTS A8.6), the retrieval feature "+0.05 · [u.channelKind = live kind]" of SPEC §11.3.
 *
 * Config `channelKinds` = ordered list of { pattern, kind } over channel names (case-insensitive RegExp, the first
 * that matches wins). Kinds: spam | gaming | media | study | general | voice | thread.
 *   - the channel's (or thread's) own name is tested against the rules;
 *   - no rule matches: a thread is `thread`, any other channel is `general` (unknown → general).
 * The SAME function runs offline (pipeline step 07 writes `units.channel_kind`) and live (the Director passes the
 * kind of the claim's channel to retrieval), so both sides share one vocabulary and one mapping.
 * Pure: no I/O, no dependency.
 */

/** @typedef {'spam'|'gaming'|'media'|'study'|'general'|'voice'|'thread'} ChannelKind */
/** @typedef {{ pattern: string, kind: ChannelKind }} ChannelKindRule */
/** @typedef {{ re: RegExp, kind: ChannelKind }[]} CompiledChannelKinds */

/** @type {readonly ChannelKind[]} */
const CHANNEL_KINDS = Object.freeze(['spam', 'gaming', 'media', 'study', 'general', 'voice', 'thread']);

/**
 * Generic defaults (no server-specific name): the real server's mapping goes in data/config.json.
 * @type {readonly ChannelKindRule[]}
 */
const DEFAULT_CHANNEL_KINDS = Object.freeze([
  { pattern: 'spam', kind: 'spam' },
  { pattern: 'vocal|voice|micro', kind: 'voice' },
  { pattern: '\\bjeux?\\b|game|gaming|league|ranked', kind: 'gaming' },
  { pattern: 'cours|[ée]tude|study|r[ée]vision|devoir|exam|stage|tipe|pr[ée]pa|projet', kind: 'study' },
  { pattern: 'image|photo|vid[ée]o|gif|meme|musique|music|playlist|clip|film|s[ée]rie|anime', kind: 'media' },
].map((r) => Object.freeze(/** @type {ChannelKindRule} */ (r))));

/** @type {WeakMap<readonly ChannelKindRule[], CompiledChannelKinds>} */
const COMPILED = new WeakMap();

/**
 * Compiles the rules once per array (an invalid pattern throws, naming its index; the config schema rejects it first).
 * @param {readonly ChannelKindRule[]} rules
 * @returns {CompiledChannelKinds}
 */
function compileChannelKinds(rules) {
  const hit = COMPILED.get(rules);
  if (hit) return hit;
  const out = rules.map((r, i) => {
    if (!CHANNEL_KINDS.includes(r.kind)) throw new Error(`channelKinds[${i}] : type de salon inconnu (${String(r.kind)})`);
    try {
      return { re: new RegExp(r.pattern, 'i'), kind: r.kind };
    } catch {
      throw new Error(`channelKinds[${i}] : expression régulière invalide`);
    }
  });
  COMPILED.set(rules, out);
  return out;
}

/**
 * Kind of a channel or thread.
 * @param {{ name?: string|null, isThread?: boolean|null }|null|undefined} channel
 * @param {readonly ChannelKindRule[]|CompiledChannelKinds} [rules]  config `channelKinds` (default: the generic list)
 * @returns {ChannelKind}
 */
function channelKindOf(channel, rules = DEFAULT_CHANNEL_KINDS) {
  const compiled = rules.length && 're' in rules[0]
    ? /** @type {CompiledChannelKinds} */ (rules)
    : compileChannelKinds(/** @type {readonly ChannelKindRule[]} */ (rules));
  const name = typeof channel?.name === 'string' ? channel.name : '';
  if (name) for (const r of compiled) if (r.re.test(name)) return r.kind;
  return channel?.isThread ? 'thread' : 'general';
}

module.exports = { CHANNEL_KINDS, DEFAULT_CHANNEL_KINDS, compileChannelKinds, channelKindOf };

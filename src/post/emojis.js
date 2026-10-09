'use strict';
/**
 * Step 10 (SPEC §14): emojis on the winner. Ported from b4d1674 discord-persona.js (`_resolveEmojis`, `getEmoji`,
 * the `_addReaction` fallback) with the v2 rules:
 * - `:name:` → `<:name:id>` / `<a:name:id>` when the emoji is in the guild cache AND in the persona's repertoire;
 * - a standard shortcode (`:joy:`) → its unicode emoji (map from the export's inline emojis);
 * - anything else is removed — never left behind as a bare word (the old code returned `emojiName`).
 */

/** @typedef {import('../types').EmojiP} EmojiP */
/** @typedef {Map<string, { id: string, animated: boolean }>} GuildEmojis  keyed by emoji name (`name` or `:name:`) */

const { emojiKey, tidy } = require('./text');

/** Same shape as the ported regex `(?<!<):([a-zA-Z0-9_]+):(?![0-9])`, but the name needs a letter (not `21:30:`). */
const SHORTCODE_RE = /(?<![\p{L}\p{N}_<]):((?=[A-Za-z0-9_]*[A-Za-z])[A-Za-z0-9_]{2,32}):(?![\p{L}\p{N}_])/gu;
const DISCORD_RE = /<a?:([A-Za-z0-9_]{2,32}):\d+>/g;

/** Common standard shortcodes, used when no map from the export is given. */
const STANDARD_SHORTCODES = Object.freeze({
  ':joy:': '😂', ':rofl:': '🤣', ':skull:': '💀', ':sob:': '😭', ':fire:': '🔥', ':thinking:': '🤔',
  ':heart:': '❤️', ':eyes:': '👀', ':clown:': '🤡', ':thumbsup:': '👍', ':ok_hand:': '👌', ':pray:': '🙏',
  ':cry:': '😢', ':rage:': '😡', ':sweat_smile:': '😅', ':smile:': '😄', ':wink:': '😉', ':100:': '💯',
});

/**
 * @param {GuildEmojis|null|undefined} guild
 * @param {string} name without colons
 */
function lookup(guild, name) {
  return guild?.get(name) ?? guild?.get(`:${name}:`) ?? null;
}

/**
 * @param {readonly EmojiP[]|Iterable<string>} repertoire
 * @returns {Set<string>} emoji keys the persona uses
 */
function repertoireKeys(repertoire) {
  /** @type {Set<string>} */
  const out = new Set();
  for (const e of repertoire) {
    if (typeof e === 'string') out.add(emojiKey(e));
    else if (e.p > 0) out.add(emojiKey(e.key));
  }
  return out;
}

/**
 * @typedef {object} ResolveEmojiOptions
 * @property {Record<string, string>} [inlineEmojiMap]  standard shortcode → unicode (GlobalStats.inlineEmojiMap)
 */

/**
 * @param {string[]} lines
 * @param {GuildEmojis|null|undefined} guildEmojis
 * @param {readonly EmojiP[]|Iterable<string>} repertoire
 * @param {ResolveEmojiOptions} [opts]
 * @returns {string[]}
 */
function resolveEmojis(lines, guildEmojis, repertoire, opts = {}) {
  const rep = repertoireKeys(repertoire);
  /** @type {Record<string, string>} */
  const standard = { ...STANDARD_SHORTCODES, ...(opts.inlineEmojiMap ?? {}) };
  return lines.flatMap((line) => {
    if (/^https?:\/\/\S+$/.test(line)) return [line];
    const out = tidy(
      line
        .replace(DISCORD_RE, (_m, name) => `:${name}:`)
        .replace(SHORTCODE_RE, (_m, /** @type {string} */ name) => {
          const key = `:${name}:`;
          const g = lookup(guildEmojis, name);
          if (g && rep.has(key)) return g.animated ? `<a:${name}:${g.id}>` : `<:${name}:${g.id}>`;
          return Object.hasOwn(standard, key) ? standard[key] : '';
        }),
    );
    return out ? [out] : [];
  });
}

/**
 * Reaction key → what Transport.react sends: unicode as is, `:name:` → `<:name:id>` from the guild cache
 * (the b4d1674 fallback tried unicode first, then the guild emoji by name). null when it cannot be sent.
 * @param {string} key
 * @param {GuildEmojis|null|undefined} guildEmojis
 * @returns {string|null}
 */
function resolveReactionEmoji(key, guildEmojis) {
  const k = emojiKey(key);
  const m = /^:([A-Za-z0-9_]{2,32}):$/.exec(k);
  if (!m) return k ? key : null;
  const g = lookup(guildEmojis, m[1]);
  if (g) return g.animated ? `<a:${m[1]}:${g.id}>` : `<:${m[1]}:${g.id}>`;
  return Object.hasOwn(STANDARD_SHORTCODES, k) ? STANDARD_SHORTCODES[/** @type {keyof typeof STANDARD_SHORTCODES} */ (k)] : null;
}

module.exports = { resolveEmojis, resolveReactionEmoji, STANDARD_SHORTCODES };

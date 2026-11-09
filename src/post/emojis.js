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
/**
 * G15 (live test 2026-10-18: « ouais:thinking: » went out as written — SHORTCODE_RE wants no letter before its colon): a
 * shortcode glued to a word, before it (group 1) and / or after it (group 3); group 2: the name. Not a resolved
 * `<:name:id>` / `<a:name:id>`.
 */
const GLUED_RE = /([\p{L}\p{N}_])?(?<!<a?):((?=[A-Za-z0-9_]*[A-Za-z])[A-Za-z0-9_]{2,32}):([\p{L}\p{N}_])?/gu;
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
  /** @param {string} name */
  const resolve = (name) => {
    const key = `:${name}:`;
    const g = lookup(guildEmojis, name);
    if (g && rep.has(key)) return g.animated ? `<a:${name}:${g.id}>` : `<:${name}:${g.id}>`;
    return Object.hasOwn(standard, key) ? standard[key] : '';
  };
  return lines.flatMap((line) => {
    if (/^https?:\/\/\S+$/.test(line)) return [line];
    const out = tidy(
      line
        .replace(DISCORD_RE, (_m, name) => `:${name}:`)
        // G15: a known shortcode glued to a word is resolved like the others, spaced from it (never sent as written); an
        // unknown one glued before is dropped like any unknown shortcode; one glued after stays (« a:b:c », not an emote)
        .replace(GLUED_RE, (m, /** @type {string|undefined} */ before, /** @type {string} */ name, /** @type {string|undefined} */ after) => {
          if (!before && !after) return m;
          const e = resolve(name);
          if (e) return `${before ? `${before} ` : ''}${e}${after ? ` ${after}` : ''}`;
          return after ? m : before ?? '';
        })
        .replace(SHORTCODE_RE, (_m, /** @type {string} */ name) => resolve(name)),
    );
    return out ? [out] : [];
  });
}

/**
 * G15: a shortcode glued to the word before it (« ouais:thinking: ») gets a space before it (« ouais :thinking: »), and a
 * known one (`known(name)`: a standard shortcode, an emote the persona can send) glued to the word after it a space
 * after it, so that every later rule reads it as the emote it is (post/emoteRepair.js runs it first). Resolved
 * `<:name:id>` emotes and URLs are the caller's to mask.
 * @param {string} line
 * @param {(name: string) => boolean} [known]
 * @returns {{ line: string, n: number }}
 */
function unglueShortcodes(line, known = () => false) {
  let n = 0;
  const out = line.replace(GLUED_RE, (m, /** @type {string|undefined} */ before, /** @type {string} */ name, /** @type {string|undefined} */ after) => {
    if (!before && !after) return m;
    // glued after and unknown: « a:b:c », not an emote
    if (after && !known(name)) return m;
    n++;
    return `${before ? `${before} ` : ''}:${name}:${after ? ` ${after}` : ''}`;
  });
  return { line: out, n };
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

module.exports = { resolveEmojis, resolveReactionEmoji, unglueShortcodes, STANDARD_SHORTCODES };

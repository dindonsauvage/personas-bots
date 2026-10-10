'use strict';
/**
 * Guild emoji cache (SPEC §2, §14 step 10, §15), ported from b4d1674 discord-persona.js: the first client to be
 * ready fetches the guild's custom emojis once (`guild.emojis.fetch()`, unavailable ones dropped). v2 keeps them as a
 * Map name → { id, animated } (Transport.guildEmojis(), read by post/emojis.js) and follows the emoji create /
 * update / delete events instead of never refreshing. The b4d1674 fallback that returned the bare name for an
 * unknown emoji is gone: post/emojis.js removes unknown emojis.
 */
const { nullLogger } = require('../obs/log');

/** @typedef {import('../types').Logger} Logger */
/** @typedef {Map<string, { id: string, animated: boolean }>} GuildEmojis  keyed by the bare name ("walter") */

/**
 * @typedef {object} EmojiLike  a discord.js GuildEmoji / ReactionEmoji (duck-typed)
 * @property {string|null} [id]
 * @property {string|null} [name]
 * @property {boolean|null} [animated]
 * @property {boolean|null} [available]
 */

/**
 * @template T
 * @param {{ values(): Iterable<T> }|T[]|null|undefined} c a discord.js Collection, a Map or an array
 * @returns {T[]}
 */
function vals(c) {
  if (!c) return [];
  return Array.isArray(c) ? [...c] : [...c.values()];
}

/**
 * Reaction / transcript key of an emoji, the rule of core/normalize.js: custom → ":name:", unicode as is.
 * @param {EmojiLike} emoji
 */
function reactionKey(emoji) {
  return emoji.id ? `:${emoji.name ?? '?'}:` : emoji.name ?? '?';
}

/** @param {unknown} e */
function errName(e) {
  if (!(e instanceof Error)) return 'erreur';
  const code = /** @type {{ code?: unknown }} */ (e).code;
  return code === undefined ? e.name : `${e.name}:${String(code)}`;
}

/**
 * @param {{ log?: Logger }} [o]
 */
function createEmojiCache({ log = nullLogger } = {}) {
  /** @type {GuildEmojis} one Map, mutated in place: callers may keep the reference */
  const map = new Map();
  let loaded = false;

  /** @param {EmojiLike} e @returns {boolean} added */
  function put(e) {
    if (!e.id || !e.name || e.available === false) return false;
    const cur = map.get(e.name);
    // Two guild emojis may share a name: the first one stays (same rule as the b4d1674 `find`).
    if (cur && cur.id !== e.id) return false;
    map.set(e.name, { id: e.id, animated: Boolean(e.animated) });
    return true;
  }

  /** @param {EmojiLike} e */
  function drop(e) {
    for (const [name, v] of map) if (v.id === e.id) map.delete(name);
  }

  return {
    /**
     * Fetches every custom emoji of the guild. A failure keeps the current cache (logged, never thrown).
     * @param {{ emojis: { fetch(): Promise<{ values(): Iterable<EmojiLike> }|EmojiLike[]> } }} guild
     * @returns {Promise<number>} emojis in the cache
     */
    async load(guild) {
      try {
        const fetched = vals(await guild.emojis.fetch());
        map.clear();
        for (const e of fetched) put(e);
        loaded = true;
        log.info('émojis du serveur chargés', { count: map.size, skipped: fetched.length - map.size });
      } catch (e) {
        log.warn('chargement des émojis du serveur en échec', { error: errName(e) });
      }
      return map.size;
    },
    /** emojiCreate / emojiUpdate. @param {EmojiLike} emoji */
    upsert(emoji) {
      drop(emoji);
      if (emoji.available === false) return;
      put(emoji);
    },
    /** emojiDelete. @param {EmojiLike} emoji */
    remove(emoji) {
      drop(emoji);
    },
    /** Transport.guildEmojis(). @returns {GuildEmojis} */
    map: () => map,
    get loaded() {
      return loaded;
    },
  };
}

/** @typedef {ReturnType<typeof createEmojiCache>} EmojiCache */

module.exports = { createEmojiCache, reactionKey, vals, errName };

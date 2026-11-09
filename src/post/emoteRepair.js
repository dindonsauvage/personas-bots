'use strict';
/**
 * G14 emote repair (live test 2026-10-18: a reply went out as a bare « :NAME » — a custom emote without its closing
 * colon, its name one letter off the person's emote). A custom emote token that is not a complete known emote is
 * repaired when it maps to exactly one known emote, else dropped — never sent malformed:
 * - `:name` (no closing colon, ≥ 3 characters, a letter): mapped (see mapEmote) → `:known:`, else removed;
 * - `name:` (no opening colon): only the exact name of a known emote (with a capital, a digit or an underscore, or alone
 *   on its line — a word before a colon stays a word) → `:name:`;
 * - `:name:` complete but unknown (« :rirefort: » for « :RireFort: »): mapped → `:known:`; unmapped, it is left to the later
 *   steps as before (idiolect drops what the person never uses, step 10 removes what the guild cannot send); a standard
 *   shortcode (`:joy:`) is never touched.
 * Known emotes: the persona's repertoire (stats and recent rates) that the guild can send — what step 10 resolves.
 * Emoticons (`:DDD`, `:ppp`, `:ooo`), times (`21:30`), URLs and resolved `<:name:id>` are left alone.
 * Pure, no I/O, no text logged.
 */

const { emojiKey, tidy, isGifSlot } = require('./text');
const { unglueShortcodes } = require('./emojis');

/** A resolved Discord emote, masked while the rest is read. */
const DISCORD_RE = /<a?:[A-Za-z0-9_]{2,32}:\d+>/g;
/** A complete `:name:` shortcode (post/text.js SHORTCODE_SRC). */
const COMPLETE_RE = /(?<![\p{L}\p{N}_<]):((?=[A-Za-z0-9_]*[A-Za-z])[A-Za-z0-9_]{2,32}):(?![\p{L}\p{N}_])/gu;
/** `:name` with no closing colon. */
const OPEN_RE = /(?<![\p{L}\p{N}_<:]):((?=[A-Za-z0-9_]*[A-Za-z])[A-Za-z0-9_]{3,32})(?![\p{L}\p{N}_:])/gu;
/** `name:` with no opening colon. */
const CLOSE_RE = /(?<![\p{L}\p{N}_:])((?=[A-Za-z0-9_]*[A-Za-z])[A-Za-z0-9_]{3,32}):(?![\p{L}\p{N}_:])/gu;
/** Emoticons, not emotes: one letter repeated (`:DDD`, `:ppp`, `:ooo`, `:xxx`). */
const EMOTICON_RE = /^([dpox])\1*$/i;
/** Placeholder of a token already read (private-use character, never in a message). */
const MASK = '';

/**
 * The custom emote names the persona can send: its repertoire (`EmojiP` with p > 0, or keys) whose name is in the guild
 * cache. No guild cache: none (step 10 resolves none either).
 * @param {Iterable<import('../types').EmojiP|string>} repertoire
 * @param {Map<string, unknown>|null|undefined} guildEmojis  keyed by `name` or `:name:`
 * @returns {string[]}
 */
function knownEmotes(repertoire, guildEmojis) {
  if (!guildEmojis || guildEmojis.size === 0) return [];
  /** @type {Set<string>} */
  const out = new Set();
  for (const e of repertoire) {
    const key = emojiKey(typeof e === 'string' ? e : e.p > 0 ? e.key : '');
    const m = /^:([A-Za-z0-9_]{2,32}):$/.exec(key);
    if (m && (guildEmojis.has(m[1]) || guildEmojis.has(key))) out.add(m[1]);
  }
  return [...out];
}

/**
 * Optimal string alignment distance ≤ 1 (one insertion, deletion, substitution or swap of neighbours).
 * @param {string} a @param {string} b
 */
function withinOne(a, b) {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) {
    if (a.slice(i + 1) === b.slice(i + 1)) return true;
    return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
  }
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

/**
 * The known emote a written name stands for, when exactly one fits at the first level that has any: the same name; the
 * same name in another case; one letter off (names of ≥ 4 letters); `prefix` (a token cut short: `:name`), the only
 * known name it begins (≥ 4 letters). Null otherwise (none, or several).
 * @param {string} name
 * @param {readonly string[]} known
 * @param {{ prefix?: boolean }} [o]
 * @returns {string|null}
 */
function mapEmote(name, known, o = {}) {
  if (known.includes(name)) return name;
  const low = name.toLowerCase();
  /** @param {(k: string) => boolean} f */
  const only = (f) => {
    const hits = known.filter(f);
    return hits.length === 1 ? hits[0] : hits.length > 1 ? false : null;
  };
  const levels = [
    (/** @type {string} */ k) => k.toLowerCase() === low,
    ...(low.length >= 4 ? [(/** @type {string} */ k) => k.length >= 4 && withinOne(k.toLowerCase(), low)] : []),
    ...(o.prefix && low.length >= 4 ? [(/** @type {string} */ k) => k.toLowerCase().startsWith(low)] : []),
  ];
  for (const f of levels) {
    const r = only(f);
    if (r === false) return null;
    if (r) return r;
  }
  return null;
}

/**
 * @typedef {object} EmoteRepairContext
 * @property {readonly string[]} known  knownEmotes
 * @property {Readonly<Record<string, string>>} [standard]  standard shortcodes (`:joy:` → 😂): never repaired
 */

/**
 * Repairs or drops the malformed custom emote tokens of the lines (see the header).
 * @param {readonly string[]} lines
 * @param {EmoteRepairContext} ctx
 * @returns {{ lines: string[], repaired: number, dropped: number, unglued: number }}
 */
function repairEmotes(lines, ctx) {
  let repaired = 0;
  let dropped = 0;
  let unglued = 0;
  const standard = ctx.standard ?? {};
  /** @type {string[]} */
  const out = [];
  for (const line of lines) {
    if (isGifSlot(line) || /^https?:\/\/\S+$/.test(line) || !line.includes(':')) {
      out.push(line);
      continue;
    }
    /** @type {string[]} */
    const held = [];
    const hold = (/** @type {string} */ s) => {
      held.push(s);
      return `${MASK}${held.length - 1}${MASK}`;
    };
    let s = line.replace(DISCORD_RE, hold).replace(/https?:\/\/\S+/g, hold);
    // G15 (live test 2026-10-18: « ouais:thinking: » went out as written): a shortcode glued to a word gets its space first
    // (glued to the word after it: only a known one — a standard shortcode or an emote of the persona)
    const u = unglueShortcodes(s, (name) => ctx.known.includes(name) || Object.hasOwn(standard, `:${name}:`));
    s = u.line;
    unglued += u.n;
    s = s.replace(COMPLETE_RE, (m, /** @type {string} */ name) => {
      if (ctx.known.includes(name) || Object.hasOwn(standard, m)) return hold(m);
      const to = mapEmote(name, ctx.known);
      if (!to) return hold(m);
      repaired++;
      return hold(`:${to}:`);
    });
    s = s.replace(OPEN_RE, (m, /** @type {string} */ name) => {
      if (EMOTICON_RE.test(name)) return m;
      const to = mapEmote(name, ctx.known, { prefix: true });
      if (to) {
        repaired++;
        return hold(`:${to}:`);
      }
      dropped++;
      return ' ';
    });
    const alone = s.trim();
    s = s.replace(CLOSE_RE, (m, /** @type {string} */ name) => {
      if (!ctx.known.includes(name) || !(/[A-Z0-9_]/.test(name) || alone === m)) return m;
      repaired++;
      return hold(`:${name}:`);
    });
    // held tokens back (a placeholder holds no other one)
    s = s.replace(new RegExp(`${MASK}(\\d+)${MASK}`, 'g'), (_m, i) => held[Number(i)]);
    const t = s === line ? line : tidy(s);
    if (t) out.push(t);
  }
  return { lines: out, repaired, dropped, unglued };
}

module.exports = { repairEmotes, knownEmotes, mapEmote, withinOne };

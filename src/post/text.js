'use strict';
/**
 * Text helpers shared by the post-processing steps (SPEC §14). Pure functions, no I/O.
 * `countWords` / `bucketOf` define how a reply is measured; the stats step of the pipeline should use the same
 * functions so that buckets, quantiles and scores agree.
 */

/** @typedef {import('../types').Bucket} Bucket */

/** @type {readonly Bucket[]} */
const BUCKETS = Object.freeze(['XS', 'S', 'M', 'L', 'XL']);

/**
 * Lowercase and strip accents (NFD).
 * @param {string} s
 */
function fold(s) {
  return s.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
}

/**
 * Comparison form: folded, every run of non-letters/digits becomes one space, trimmed.
 * @param {string} s
 */
function normalizeForCompare(s) {
  return fold(s).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/**
 * Words = whitespace tokens that contain a letter or a digit (an emoji-only token is not a word).
 * @param {string} s
 */
function countWords(s) {
  let n = 0;
  for (const tok of s.split(/\s+/)) if (/[\p{L}\p{N}]/u.test(tok)) n++;
  return n;
}

/**
 * §3 buckets: 1–3, 4–8, 9–20, 21–45, >45 words (0 counts as XS).
 * @param {number} words
 * @returns {Bucket}
 */
function bucketOf(words) {
  if (words <= 3) return 'XS';
  if (words <= 8) return 'S';
  if (words <= 20) return 'M';
  if (words <= 45) return 'L';
  return 'XL';
}

/** @param {Bucket} b */
const bucketIndex = (b) => BUCKETS.indexOf(b);

// ───────────────────────────── GIF slots (grammar → gifs) ─────────────────────────────

const GIF_SLOT_RE = /^\[gif: (.+)\]$/;

/**
 * Canonical in-pipeline form of a `[gif: …]` request; the other steps pass these lines through untouched.
 * @param {string} query
 */
const gifSlot = (query) => `[gif: ${query}]`;
/** @param {string} line */
const isGifSlot = (line) => GIF_SLOT_RE.test(line);
/** @param {string} line @returns {string|null} */
const gifQueryOf = (line) => GIF_SLOT_RE.exec(line)?.[1] ?? null;

// ───────────────────────────── emojis ─────────────────────────────

/** U+FE0F (variation selector 16, emoji presentation). */
const VS16_RE = /\uFE0F/g;

/** One unicode emoji: a flag pair, or a pictograph with its modifiers / variation selector / ZWJ sequence. */
const UNICODE_EMOJI_SRC =
  '(?:[\\u{1F1E6}-\\u{1F1FF}]{2}|(?:\\p{Emoji_Presentation}|\\p{Extended_Pictographic}\\uFE0F)' +
  '(?:\\p{Emoji_Modifier}|\\uFE0F|\\u200D(?:\\p{Emoji_Presentation}|\\p{Extended_Pictographic}\\uFE0F?))*)';
/** A resolved Discord emoji `<:name:id>` / `<a:name:id>`. */
const DISCORD_EMOJI_SRC = '<a?:([A-Za-z0-9_]{2,32}):\\d+>';
/** A `:name:` shortcode (the name has a letter; `21:30:` is not one). */
const SHORTCODE_SRC = '(?<![\\p{L}\\p{N}_<])(:(?=[A-Za-z0-9_]*[A-Za-z])[A-Za-z0-9_]{2,32}:)(?![\\p{L}\\p{N}_])';

/** @returns {RegExp} a fresh global matcher for any emoji token (groups: 1 = discord name, 2 = shortcode) */
const emojiTokenRe = () => new RegExp(`${DISCORD_EMOJI_SRC}|${SHORTCODE_SRC}|${UNICODE_EMOJI_SRC}`, 'gu');

/** G9: a custom emote token (`<:name:id>`, `<a:name:id>`, `:name:`), not a unicode emoji. */
const CUSTOM_EMOTE_RE = new RegExp(`${DISCORD_EMOJI_SRC}|${SHORTCODE_SRC}`, 'gu');

/**
 * G9 (G9 diag P2 §2: a mined tic « aaah » matched the person's n° 1 emote `:OUAAAAH:` — 75 % of its TRAIN hits —, so
 * the emote was cut as a tic over quota, an emote alone was rejected as `tic-only` and a drawn emote never added): the
 * custom emote tokens masked by spaces of the same length (indexes stay valid), unicode emojis kept. Tic and formula
 * tests read the masked text unless the tic is about an emote (ticTargetsEmote).
 * @param {string} s
 */
function maskEmotes(s) {
  return String(s ?? '').replace(CUSTOM_EMOTE_RE, (m) => ' '.repeat(m.length));
}

/** @type {Map<string, boolean>} */
const EMOTE_TARGET = new Map();

/**
 * G9: whether a tic regex is written for an emote name (a literal `:` outside the group syntax `(?:`, `(?i:`, `(?-i:` —
 * a formula like `:a+h+:`): such a tic is tested on the raw text, every other one on maskEmotes.
 * @param {string} src  the regex source
 */
function ticTargetsEmote(src) {
  let v = EMOTE_TARGET.get(src);
  if (v === undefined) {
    v = /:/.test(String(src).replace(/\\./g, '').replace(/\(\?[a-zA-Z]*(?:-[a-zA-Z]+)?:/g, ''));
    if (EMOTE_TARGET.size > 5000) EMOTE_TARGET.clear();
    EMOTE_TARGET.set(src, v);
  }
  return v;
}

/**
 * G9: the text a tic regex is tested on (maskEmotes unless the tic targets an emote).
 * @param {RegExp|string} re  the tic regex (or its source)
 * @param {string} s
 */
const ticText = (re, s) => (ticTargetsEmote(typeof re === 'string' ? re : re.source) ? String(s ?? '') : maskEmotes(s));

/**
 * Comparison key: `:name:` for custom emojis, the unicode sequence without U+FE0F otherwise.
 * @param {string} key
 */
function emojiKey(key) {
  const m = /^<a?:([A-Za-z0-9_]{2,32}):\d+>$/.exec(key);
  if (m) return `:${m[1]}:`;
  return key.replace(VS16_RE, '');
}

/**
 * @typedef {object} EmojiToken
 * @property {string} raw  as written
 * @property {string} key  emojiKey(raw)
 * @property {number} index
 */

/**
 * @param {string} s
 * @returns {EmojiToken[]}
 */
function emojiTokens(s) {
  return [...s.matchAll(emojiTokenRe())].map((m) => ({ raw: m[0], key: emojiKey(m[0]), index: m.index ?? 0 }));
}

/**
 * An "emote seul" message (AMENDMENTS A11.1): at least one emoji / emote (`:name:`, `<:name:id>`, unicode) and no
 * word once they are removed. GIF slots are ignored; nothing but GIFs is not emote-only.
 * @param {string|readonly string[]} text  one message, or the lines of a candidate
 */
function isEmoteOnly(text) {
  const s = (typeof text === 'string' ? [text] : text).filter((l) => !isGifSlot(l)).join(' ');
  if (!s.trim() || emojiTokens(s).length === 0) return false;
  return countWords(s.replace(emojiTokenRe(), ' ')) === 0;
}

// ───────────────────────────── reply forms ─────────────────────────────

/**
 * The form of a reply: an emote alone, a GIF (alone or with text), or text. The planner draws one of them at the
 * person's real rates (`plan.emoteOnly`, `plan.gifOk`), the cue asks for it and the selection prefers it.
 * @typedef {'emote'|'gif'|'text'} ReplyForm
 */

/**
 * @param {readonly string[]} lines  a reply's lines (§6.2 text form, GIF slots as `[gif: …]`)
 * @returns {ReplyForm}
 */
function formOfLines(lines) {
  if (lines.some(isGifSlot)) return 'gif';
  return isEmoteOnly(lines) ? 'emote' : 'text';
}

/**
 * The form a plan asks for: `emoteOnly` (A11.1) wins over `gifOk` (the planner never draws both).
 * @param {{ gifOk?: boolean, emoteOnly?: boolean }} plan
 * @returns {ReplyForm}
 */
function formOfPlan(plan) {
  if (plan.emoteOnly === true) return 'emote';
  return plan.gifOk ? 'gif' : 'text';
}

// ───────────────────────────── similarity ─────────────────────────────

/**
 * Character n-gram set of the folded text, padded with one space on each side.
 * @param {string} s
 * @param {number} [n]
 */
function charShingles(s, n = 4) {
  const t = ` ${fold(s).replace(/\s+/g, ' ').trim()} `;
  /** @type {Set<string>} */
  const out = new Set();
  const cps = Array.from(t);
  if (cps.length <= n) {
    if (t.trim()) out.add(t);
    return out;
  }
  for (let i = 0; i + n <= cps.length; i++) out.add(cps.slice(i, i + n).join(''));
  return out;
}

/**
 * @param {Set<string>} a
 * @param {Set<string>} b
 */
function jaccard(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const x of small) if (big.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

/**
 * Weighted draw from { value: p } (non-positive weights ignored); null when nothing has weight.
 * @param {Record<string, number>} dist
 * @param {number} u uniform in [0, 1)
 * @returns {string|null}
 */
function drawWeighted(dist, u) {
  const entries = Object.entries(dist).filter(([, p]) => p > 0);
  const total = entries.reduce((s, [, p]) => s + p, 0);
  if (total <= 0) return null;
  let acc = 0;
  for (const [v, p] of entries) {
    acc += p / total;
    if (u < acc) return v;
  }
  return entries[entries.length - 1][0];
}

/** @param {string} s */
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Collapse runs of spaces/tabs and trim.
 * @param {string} s
 */
const tidy = (s) => s.replace(/[ \t]{2,}/g, ' ').trim();

module.exports = {
  BUCKETS,
  fold,
  normalizeForCompare,
  countWords,
  bucketOf,
  bucketIndex,
  gifSlot,
  isGifSlot,
  gifQueryOf,
  emojiTokenRe,
  maskEmotes,
  ticTargetsEmote,
  ticText,
  emojiKey,
  emojiTokens,
  isEmoteOnly,
  formOfLines,
  formOfPlan,
  charShingles,
  jaccard,
  drawWeighted,
  escapeRe,
  tidy,
};

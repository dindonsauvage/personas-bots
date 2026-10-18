'use strict';
/**
 * G11 (G10 REPORT §3: one persona's real replies are often a single emote — in his two-person exchanges most of all —, the
 * bot's never; G10 DEV replay: 3 emote-alone replies sent for the 7 plans that drew one, the model writing words under the
 * « Réponds juste par un emote » cue): an emote alone at the person's TRAIN rate. The planner draws `plan.emoteOnly` at the
 * person's rate (A11.1) and the composer balances it over the persona's earlier replies (post/forms.js balancePlanForms);
 * here, a candidate in words under such a plan BECOMES the emote alone the plan drew: the model's own emote when the
 * person sends it alone, else one of the person's emote-alone replies at their TRAIN frequencies. Pure functions, no I/O.
 */

const { isGifSlot, isEmoteOnly, emojiTokens, emojiKey, drawWeighted } = require('./text');

/** G11: emote-alone replies kept in the person's repertoire (the most used). */
const EMOTE_ALONE_MAX = 30;
/** G11: uses an emote-alone reply needs to be one of the person's habits. */
const EMOTE_ALONE_MIN = 2;
/** Recency half-life of the repertoire's weights (step 05's, as post/repetition.js realRates). */
const EMOTE_HALF_LIFE_MS = 540 * 86_400_000;

/**
 * @typedef {object} EmoteAlone  one of the person's emote-alone replies (realRates.emoteAlone)
 * @property {string} text  the reply as written (one message, `:name:` or unicode emotes; G11 review: with or without a
 *   space between them as the person wrote them most — « 😂😂 » is not « 😂 😂 »)
 * @property {string[]} keys  its emotes' keys (emojiKey)
 * @property {number} p  its share of the person's emote-alone replies (recency-weighted)
 */

/**
 * G11 review (one person writes 119 of his 120 replies of several emotes with no space between them, and those make 0.47
 * of his emote-alone repertoire; the keys joined by a space put one between them every time): the emotes of a reply as
 * written — each one's key (`<:name:id>` → `:name:`), a space between two of them only where the person put one.
 * @param {string} line
 * @param {import('./text').EmojiToken[]} toks  emojiTokens(line)
 */
function writtenForm(line, toks) {
  let s = '';
  toks.forEach((t, i) => {
    if (i > 0) {
      const prev = toks[i - 1];
      if (/\s/u.test(line.slice(prev.index + prev.raw.length, t.index))) s += ' ';
    }
    s += t.key;
  });
  return s;
}

/**
 * G11: the person's emote-alone replies (one message, no GIF, no word), recency-weighted, those written at least
 * EMOTE_ALONE_MIN times, the most used first (at most EMOTE_ALONE_MAX); [] when none. G11 review: a reply is its emotes'
 * keys, its `text` the spelling the person wrote it with most (writtenForm).
 * @param {Iterable<{ lines: readonly string[], ts?: number|null }>} replies
 * @returns {EmoteAlone[]}
 */
function emoteAloneForms(replies) {
  const items = [...replies];
  const newest = items.reduce((m, r) => (Number.isFinite(r.ts) && /** @type {number} */ (r.ts) > m ? /** @type {number} */ (r.ts) : m), -Infinity);
  /** @type {Map<string, { w: number, n: number, id: string, keys: string[], spell: Map<string, number> }>} */
  const acc = new Map();
  let total = 0;
  for (const r of items) {
    const lines = (r.lines ?? []).map((l) => String(l ?? '').trim()).filter(Boolean);
    if (lines.length !== 1 || isGifSlot(lines[0]) || !isEmoteOnly(lines)) continue;
    const toks = emojiTokens(lines[0]);
    if (!toks.length) continue;
    const keys = toks.map((t) => t.key);
    const id = keys.join(' ');
    const w = Number.isFinite(r.ts) && Number.isFinite(newest) ? 0.5 ** (Math.max(0, newest - /** @type {number} */ (r.ts)) / EMOTE_HALF_LIFE_MS) : 1;
    const a = acc.get(id) ?? { w: 0, n: 0, id, keys, spell: /** @type {Map<string, number>} */ (new Map()) };
    a.w += w;
    a.n++;
    const written = writtenForm(lines[0], toks);
    a.spell.set(written, (a.spell.get(written) ?? 0) + w);
    acc.set(id, a);
    total += w;
  }
  if (!(total > 0)) return [];
  const kept = [...acc.values()].filter((a) => a.n >= EMOTE_ALONE_MIN).sort((a, b) => b.w - a.w || (a.id < b.id ? -1 : 1)).slice(0, EMOTE_ALONE_MAX);
  const z = kept.reduce((s, a) => s + a.w, 0);
  return kept.map((a) => ({
    text: [...a.spell].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))[0][0],
    keys: a.keys,
    p: Math.round((a.w / z) * 10_000) / 10_000,
  }));
}

/**
 * Whether the guild can send every emote of a reply (a custom `:name:` must be in the guild cache; unicode always; no
 * cache known: only unicode).
 * @param {readonly string[]} keys
 * @param {{ has: (name: string) => boolean }|null|undefined} guildEmojis
 */
function sendable(keys, guildEmojis) {
  return keys.every((k) => {
    const m = /^:([A-Za-z0-9_]{2,32}):$/.exec(k);
    if (!m) return true;
    return Boolean(guildEmojis && (guildEmojis.has(m[1]) || guildEmojis.has(k)));
  });
}

/**
 * G11: the emote alone a candidate in words becomes under a plan that drew one: the first emote of the candidate the person
 * sends alone (one of `forms`' emotes: the model's choice fits the message), else one of the person's emote-alone replies
 * drawn at their shares (`u`); only what the guild can send; null when none (the candidate stays in words).
 * @param {readonly string[]} lines  the candidate (text form: `:name:` emotes)
 * @param {readonly EmoteAlone[]|null|undefined} forms  realRates.emoteAlone
 * @param {{ guildEmojis?: { has: (name: string) => boolean }|null, u: number }} o
 * @returns {string|null}
 */
function forcedEmote(lines, forms, o) {
  const ok = (forms ?? []).filter((f) => f.keys.length && sendable(f.keys, o.guildEmojis));
  if (!ok.length) return null;
  const alone = new Set(ok.flatMap((f) => f.keys));
  for (const l of lines) {
    if (isGifSlot(l)) continue;
    const own = emojiTokens(l).map((t) => t.key).find((k) => alone.has(emojiKey(k)) || alone.has(k));
    if (own) return own;
  }
  const text = drawWeighted(Object.fromEntries(ok.map((f) => [f.text, f.p])), o.u);
  return text;
}

module.exports = { emoteAloneForms, forcedEmote, sendable, writtenForm, EMOTE_ALONE_MAX, EMOTE_ALONE_MIN };

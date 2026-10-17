'use strict';
/**
 * Step 9 (SPEC §14, §11.4): a `[gif: d]` slot is resolved against the persona's own bank: token overlap ≥ 1 with
 * the GIF's slug tokens, ranked by overlap × log(1 + uses), alive URLs only. No match → the line is dropped.
 * A GIF is never sent as a fallback for anything else.
 * G8 B (G7 REPORT §6.4: three bots sent the same GIF three times in a run): a GIF the persona sent within its known own
 * outputs is sent again only within the person's real reuse rate (`gifRepeatRate`, the index units: the share of the
 * person's GIFs that repeat one of their previous GIF_WINDOW replies), the formula quota's mechanics: floor(1.5 × rate ×
 * (GIFs sent + 1)) repeats, no minimum (`recentGifKeys` → `resolveGifs(…, { exclude })`: the next best match is sent,
 * else the slot is dropped). A GIF is known by its slug words (`gifKeyOf`: the bank's slug for a URL of the bank, the
 * words of a `[gif: …]` line), two keys being the same GIF when one starts with the other (a slug is clipped).
 * G10 (G9 REPORT §2: 13 replies with a GIF the bot had already sent, 0 of 13 fooled the judges): a GIF of the persona's
 * last GIF_NO_REPEAT_WINDOW outputs is never sent again, whatever the person's reuse rate; the rate rule above only
 * applies to the older outputs of the known history.
 */

/** @typedef {import('../types').GifBank} GifBank */
/** @typedef {GifBank['gifs'][number]} Gif */

const { fold, isGifSlot, gifQueryOf } = require('./text');
const { formulaAllowance, FORMULA_WINDOW } = require('./repetition');

/** G8 B: the replies a real GIF repeat is looked for in (the persona's whole known history, like the formulas). */
const GIF_WINDOW = FORMULA_WINDOW;
/** G10: the persona's last outputs (messages) whose GIFs are never sent again, whatever the person's reuse rate. */
const GIF_NO_REPEAT_WINDOW = 40;

const STOPWORDS = new Set([
  'le', 'la', 'les', 'un', 'une', 'des', 'de', 'du', 'd', 'l', 'qui', 'que', 'qu', 'et', 'ou', 'au', 'aux', 'en',
  'sur', 'avec', 'pour', 'dans', 'par', 'ce', 'ca', 'cette', 'est', 'il', 'elle', 'on', 'se', 'sa', 'son', 'ses',
  'gif', 'gifs', 'the', 'of', 'a', 'and',
]);

/**
 * Folded content tokens of a description or slug.
 * @param {string} s
 * @returns {string[]}
 */
function gifTokens(s) {
  return [...new Set(fold(s).split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 2 && !STOPWORDS.has(t)))];
}

/**
 * @param {string} query
 * @param {readonly Gif[]} gifs
 * @param {readonly string[]} [exclude]  G8 B: keys of GIFs not to send again (recentGifKeys)
 * @returns {Gif|null}
 */
function pickGif(query, gifs, exclude = []) {
  const q = gifTokens(query);
  if (q.length === 0) return null;
  /** @type {{ gif: Gif, overlap: number, score: number }|null} */
  let best = null;
  for (const gif of gifs) {
    if (!gif.alive) continue;
    if (exclude.length && exclude.some((k) => sameGif(bankKey(gif), k))) continue;
    const toks = new Set(gif.tokens.flatMap(gifTokens));
    const overlap = q.filter((t) => toks.has(t)).length;
    if (overlap < 1) continue;
    const score = overlap * Math.log(1 + gif.uses);
    if (!best || score > best.score || (score === best.score && (overlap > best.overlap || (overlap === best.overlap && gif.uses > best.gif.uses)))) {
      best = { gif, overlap, score };
    }
  }
  return best?.gif ?? null;
}

/**
 * @param {string[]} lines
 * @param {GifBank|GifBank['gifs']|null|undefined} bank
 * @param {{ exclude?: readonly string[] }} [o]  G8 B: GIF keys not to send again
 * @returns {string[]}
 */
function resolveGifs(lines, bank, o = {}) {
  const gifs = Array.isArray(bank) ? bank : bank?.gifs ?? [];
  return lines.flatMap((line) => {
    if (!isGifSlot(line)) return [line];
    const gif = pickGif(gifQueryOf(line) ?? '', gifs, o.exclude ?? []);
    return gif ? [gif.url] : [];
  });
}

// ───────────────────────────── G8 B: GIF reuse ─────────────────────────────

/** The folded words of a slug or a description, one space between them. @param {string} s */
const keyWords = (s) => fold(String(s ?? '')).split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(' ');

/** @param {Gif} gif */
const bankKey = (gif) => keyWords(gif.slug || gif.tokens.join(' '));

/**
 * The key of a GIF line: a `[gif: …]` line's words, a URL's bank slug (the URL's last path segment's words when the bank
 * does not hold it: "…/view/chat-qui-danse-gif-123" → "chat qui danse"); null for another line.
 * @param {string} line
 * @param {GifBank|GifBank['gifs']|null|undefined} [bank]
 * @returns {string|null}
 */
function gifKeyOf(line, bank) {
  const l = String(line ?? '').trim();
  if (isGifSlot(l)) return keyWords(gifQueryOf(l) ?? '') || null;
  if (!/^https?:\/\/\S+$/i.test(l)) return null;
  const gifs = Array.isArray(bank) ? bank : bank?.gifs ?? [];
  const known = gifs.find((g) => g.url === l);
  if (known) return bankKey(known) || null;
  let seg = '';
  try {
    seg = decodeURIComponent(new URL(l).pathname.split('/').filter(Boolean).pop() ?? '');
  } catch {
    return null;
  }
  return keyWords(seg.replace(/\.[a-z0-9]+$/i, '').replace(/-gif-\d+$/i, '').replace(/-\d+$/, '')) || null;
}

/** Two GIF keys of the same GIF: one starts with the other (a slug is clipped), 3 characters at least. @param {string} a @param {string} b */
function sameGif(a, b) {
  if (!a || !b || Math.min(a.length, b.length) < 3) return false;
  return a.startsWith(b) || b.startsWith(a);
}

/**
 * The person's GIF reuse rate: among their GIF lines (the index units in time order), the share that repeat a GIF of
 * their previous GIF_WINDOW replies. null without any GIF.
 * @param {readonly (readonly string[])[]} replies  oldest first, each reply's lines
 * @returns {number|null}
 */
function gifRepeatRate(replies) {
  /** @type {{ i: number, key: string }[]} */
  const seen = [];
  let gifs = 0;
  let repeats = 0;
  replies.forEach((lines, i) => {
    for (const l of lines) {
      const key = gifKeyOf(l);
      if (!key) continue;
      gifs++;
      while (seen.length && seen[0].i < i - GIF_WINDOW) seen.shift();
      if (seen.some((s) => sameGif(s.key, key))) repeats++;
      seen.push({ i, key });
    }
  });
  return gifs ? repeats / gifs : null;
}

/**
 * The GIFs the persona may not send again now: G10, every GIF of its last GIF_NO_REPEAT_WINDOW outputs, always; and
 * (G8 B) its GIF lines' keys within its known own outputs (≤ GIF_WINDOW), when one more repeat would run above the
 * person's reuse rate (formulaAllowance(rate, its GIFs + 1)) — that part only with a rate (an index).
 * @param {readonly string[]|null|undefined} ownOutputs  oldest first (URLs as sent, or `[gif: …]` lines)
 * @param {number|null|undefined} rate  gifRepeatRate
 * @param {GifBank|GifBank['gifs']|null|undefined} [bank]
 * @returns {string[]}
 */
function recentGifKeys(ownOutputs, rate, bank) {
  const outs = ownOutputs ?? [];
  /** @type {string[]} */
  const recent = [];
  for (const o of outs.slice(-GIF_NO_REPEAT_WINDOW)) {
    const key = gifKeyOf(o, bank);
    if (key) recent.push(key);
  }
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return [...new Set(recent)];
  /** @type {string[]} */
  const keys = [];
  let repeats = 0;
  for (const o of outs.slice(-GIF_WINDOW)) {
    const key = gifKeyOf(o, bank);
    if (!key) continue;
    if (keys.some((k) => sameGif(k, key))) repeats++;
    keys.push(key);
  }
  const overRate = keys.length > 0 && repeats + 1 > formulaAllowance(rate, keys.length + 1);
  return [...new Set([...recent, ...(overRate ? keys : [])])];
}

module.exports = { resolveGifs, pickGif, gifTokens, gifKeyOf, sameGif, gifRepeatRate, recentGifKeys, GIF_WINDOW, GIF_NO_REPEAT_WINDOW };

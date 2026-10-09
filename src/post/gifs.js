'use strict';
/**
 * Step 9 (SPEC §14, §11.4): a `[gif: d]` slot is resolved against the persona's own bank: token overlap ≥ 1 with
 * the GIF's slug tokens, ranked by overlap × log(1 + uses), alive URLs only. No match → the line is dropped.
 * A GIF is never sent as a fallback for anything else.
 */

/** @typedef {import('../types').GifBank} GifBank */
/** @typedef {GifBank['gifs'][number]} Gif */

const { fold, isGifSlot, gifQueryOf } = require('./text');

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
 * @returns {Gif|null}
 */
function pickGif(query, gifs) {
  const q = gifTokens(query);
  if (q.length === 0) return null;
  /** @type {{ gif: Gif, overlap: number, score: number }|null} */
  let best = null;
  for (const gif of gifs) {
    if (!gif.alive) continue;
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
 * @returns {string[]}
 */
function resolveGifs(lines, bank) {
  const gifs = Array.isArray(bank) ? bank : bank?.gifs ?? [];
  return lines.flatMap((line) => {
    if (!isGifSlot(line)) return [line];
    const gif = pickGif(gifQueryOf(line) ?? '', gifs);
    return gif ? [gif.url] : [];
  });
}

module.exports = { resolveGifs, pickGif, gifTokens };

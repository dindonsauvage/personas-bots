'use strict';
/**
 * Step 3 (SPEC §14): shape the candidate to the plan, in this order:
 * 1. merge or truncate lines to `plan.parts` (±1 tolerated);
 * 2. total words > p95 × 1.3 → cut at a sentence boundary (`trimToLastSentence`, ported from b4d1674); a line
 *    with no boundary inside the budget is dropped, never cut mid-sentence (AMENDMENTS A11.1);
 * 3. a single line, with `plan.parts ≥ 2`, longer than p75 → split at `.`/`?`/`!`/` mais `, never on commas.
 * G7: before 1., when the reply must be one message (`o.oneMessage`: the plan asks for one, or the person's
 * multi-message quota is used up), its text lines are joined (`joinText`) and 3. does not split.
 * GIF slot lines count as parts but are never merged, cut or split.
 */

/** @typedef {import('../types').Plan} Plan */
/** @typedef {import('../types').PersonStats} PersonStats */

const { countWords, isGifSlot } = require('./text');

/** Indexes in the 21-point quantile arrays (q0, q5, …, q100). */
const Q50 = 10;
const Q75 = 15;
const Q95 = 19;
const LENGTH_SLACK = 1.3;

/**
 * Trim a response to the last complete sentence to avoid a cut-off mid-word/phrase.
 * Ported verbatim from b4d1674 persona.js.
 * @param {string|null|undefined} text
 * @returns {string|null|undefined}
 */
function trimToLastSentence(text) {
  if (!text) return text;
  // Already ends with sentence-ending punctuation, emoji (unicode, custom Discord :nom: or <:nom:id>) → keep as-is
  if (/[.!?…)\]">]\s*$/.test(text) || /(\p{Emoji_Presentation}|<a?:\w+:\d+>|:\w+:)\s*$/u.test(text)) return text;
  // Find the last sentence-ending punctuation or emoji
  const emojiOrPunct = /.*([.!?…)]|\p{Emoji_Presentation}|<a?:\w+:\d+>|:\w+:)\s*/su;
  const match = text.match(emojiOrPunct);
  if (match && match[0].length > text.length * 0.3) {
    return match[0].trim();
  }
  // No good cut point found but text has a comma or linebreak — cut there
  const lastBreak = Math.max(text.lastIndexOf('\n'), text.lastIndexOf(', '));
  if (lastBreak > text.length * 0.3) {
    return text.substring(0, lastBreak).trim();
  }
  // No good cut point at all — return as-is rather than destroying the message
  return text;
}

/**
 * @param {string[]} lines
 * @param {Plan} plan
 * @param {PersonStats} stats
 * @param {Set<string>} [flags]  receives 'long' when the length cut fired, 'multi' when the text lines became one
 * @param {{ oneMessage?: boolean }} [o]  G7: the reply must be one message (the plan asks for one, or the person's
 *   multi-message quota is used up, post/forms.js multiAllowed): its text lines are joined when they fit the budget
 *   together (else the budget cut keeps the first ones), and a long line is never split
 * @returns {string[]}
 */
function shape(lines, plan, stats, flags, o = {}) {
  const budget = Math.max(1, Math.round((stats.length.words[Q95] ?? 20) * LENGTH_SLACK));
  let out = o.oneMessage ? joinText(lines, budget, flags) : lines;
  out = fitParts(out, plan.parts, stats.length.words[Q50] ?? 5);
  const cut = cutToBudget(out, budget);
  if (cut.length !== out.length || cut.some((l, i) => l !== out[i])) flags?.add('long');
  // G7 review: lines too long to join before the cut may leave two (the second trimmed to a sentence): one message
  // still, they fit the budget together now
  out = o.oneMessage ? joinText(cut, budget, flags) : cut;
  if (!o.oneMessage && out.length === 1 && plan.parts >= 2 && !isGifSlot(out[0]) && countWords(out[0]) > (stats.length.words[Q75] ?? 10)) {
    out = splitSentences(out[0], plan.parts);
  }
  return out;
}

/**
 * G7 (G6 REPORT §4 item 3, "setup then punchline" in several messages): the text lines as one message, where the first
 * one was, when they fit the word budget together; GIF slots stay messages of their own. Too long together: unchanged
 * (the budget cut then keeps the first lines that fit).
 * @param {string[]} lines
 * @param {number} budget
 * @param {Set<string>} [flags]
 */
function joinText(lines, budget, flags) {
  const texts = lines.filter((l) => !isGifSlot(l));
  if (texts.length < 2 || texts.reduce((s, l) => s + countWords(l), 0) > budget) return lines;
  flags?.add('multi');
  const first = lines.findIndex((l) => !isGifSlot(l));
  /** @type {string[]} */
  const out = [];
  lines.forEach((l, i) => {
    if (isGifSlot(l)) out.push(l);
    else if (i === first) out.push(texts.map((t) => t.trim()).join(' '));
  });
  return out;
}

/**
 * More than parts + 1 lines: merge short neighbouring fragments (combined ≤ the median length) while possible,
 * then keep the first `parts` lines.
 * @param {string[]} lines
 * @param {number} parts
 * @param {number} mergeMaxWords
 */
function fitParts(lines, parts, mergeMaxWords) {
  if (lines.length <= parts + 1) return lines;
  const out = [...lines];
  while (out.length > parts) {
    let best = -1;
    let bestWords = Infinity;
    for (let i = 0; i + 1 < out.length; i++) {
      if (isGifSlot(out[i]) || isGifSlot(out[i + 1])) continue;
      const w = countWords(out[i]) + countWords(out[i + 1]);
      if (w <= mergeMaxWords && w < bestWords) {
        best = i;
        bestWords = w;
      }
    }
    if (best < 0) break;
    out.splice(best, 2, `${out[best]} ${out[best + 1]}`);
  }
  return out.length <= parts + 1 ? out : out.slice(0, parts);
}

/** A cut that ends like a finished message: final punctuation, a closing bracket/quote or an emoji. */
const ENDS_CLEAN_RE = /[.!?…)\]">]\s*$|(\p{Emoji_Presentation}|<a?:\w+:\d+>|:\w+:)\s*$/u;

/**
 * Keeps whole lines while they fit the word budget; the overflowing line is cut to the budget then trimmed to
 * its last sentence (or clause: comma / line break); later lines are dropped.
 * AMENDMENTS A11.1: a cut is kept only when it ends on such a boundary. `trimToLastSentence` returns its input
 * unchanged when it finds none (the usual case on Discord, where nothing is punctuated): that is a line cut
 * mid-sentence, which reads like a broken message, so the overflowing line is dropped instead. An empty result
 * makes the candidate invalid (another candidate wins, or the regeneration asks for "plus court").
 * @param {string[]} lines
 * @param {number} budget
 */
function cutToBudget(lines, budget) {
  /** @type {string[]} */
  const out = [];
  let used = 0;
  for (const line of lines) {
    if (isGifSlot(line)) {
      out.push(line);
      continue;
    }
    const w = countWords(line);
    if (used + w <= budget) {
      out.push(line);
      used += w;
      continue;
    }
    const room = budget - used;
    if (room > 0) {
      const head = firstWords(line, room);
      const cut = (trimToLastSentence(head) ?? '').trim();
      if (cut && (cut !== head.trim() || ENDS_CLEAN_RE.test(cut))) out.push(cut);
    }
    break;
  }
  return out;
}

/**
 * The text up to (and including) its n-th word.
 * @param {string} s
 * @param {number} n
 */
function firstWords(s, n) {
  let seen = 0;
  const toks = s.split(/(\s+)/);
  let out = '';
  for (const t of toks) {
    if (/[\p{L}\p{N}]/u.test(t)) {
      if (seen === n) break;
      seen++;
    }
    out += t;
  }
  return out.trim();
}

/**
 * Splits after `.`/`?`/`!`/`…` followed by a space, and before ` mais `; never on commas. When there are more
 * segments than parts, neighbours are grouped so that the groups stay balanced.
 * @param {string} line
 * @param {number} parts
 * @returns {string[]}
 */
function splitSentences(line, parts) {
  const segs = line
    .split(/(?<=[.?!…])\s+|\s+(?=mais\s)/iu)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segs.length <= 1) return [line];
  if (segs.length <= parts) return segs;
  const total = segs.reduce((s, x) => s + countWords(x), 0);
  /** @type {string[]} */
  const groups = [];
  let cur = '';
  let acc = 0;
  for (let i = 0; i < segs.length; i++) {
    const remainingSegs = segs.length - i;
    const remainingGroups = parts - groups.length;
    cur = cur ? `${cur} ${segs[i]}` : segs[i];
    acc += countWords(segs[i]);
    const target = (total * (groups.length + 1)) / parts;
    if (remainingGroups > 1 && (acc >= target || remainingSegs - 1 < remainingGroups)) {
      groups.push(cur);
      cur = '';
    }
  }
  if (cur) groups.push(cur);
  return groups;
}

module.exports = { shape, trimToLastSentence, fitParts, cutToBudget, splitSentences, joinText };

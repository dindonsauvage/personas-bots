'use strict';
/**
 * Step 7 (SPEC §14): anti-copy. Real messages must never resurface verbatim.
 * - reject a line (or the joined candidate) whose normalized form has ≥ 25 chars and is in the persona's copyset
 *   (`copy`); the copyset holds `copyKey(msg)` = sha1(normalized msg)[0:16] for every real message of ≥ 25 chars;
 * - reject a longest common substring > 40 chars with any shot's real reply (`copy-shot`);
 * - AMENDMENTS A11.1: reject an exact copy (normalized) of ≥ 3 words of a shot's real reply, one of its lines or the
 *   whole reply, by one candidate line or the whole candidate (`copy-shot`): short copies of the prompt's anchors and
 *   shots went through the two rules above (11 replies of the smoke-1 eval were a real message of the persona).
 * The pipeline (index step 07) must build the copyset with `copyKey` so both sides normalize the same way.
 */

const crypto = require('node:crypto');
const { normalizeForCompare, isGifSlot, countWords } = require('./text');

const COPY_MIN_CHARS = 25;
const LCS_MAX = 40;
/** A11.1: an exact copy of a shot is rejected from this many words. */
const EXACT_MIN_WORDS = 3;

/**
 * @typedef {object} AnticopyContext
 * @property {{ has(h: string): boolean }|null} [copyset]
 * @property {{ target: string[] }[]} [shots]  the few-shot examples of this prompt (their real replies)
 */

/**
 * @param {string} s
 * @returns {string} the copyset normal form: folded, punctuation and spaces collapsed
 */
const normalizeForCopy = (s) => normalizeForCompare(s);

/**
 * @param {string} s
 * @returns {string} 16 hex chars
 */
function copyKey(s) {
  return crypto.createHash('sha1').update(normalizeForCopy(s), 'utf8').digest('hex').slice(0, 16);
}

/**
 * @param {string[]} lines
 * @param {AnticopyContext} ctx
 * @returns {string|undefined} the reject reason, if any
 */
function anticopy(lines, ctx) {
  const texts = lines.filter((l) => !isGifSlot(l));
  if (texts.length === 0) return undefined;
  if (ctx.copyset) {
    const pieces = texts.length > 1 ? [...texts, texts.join('\n')] : texts;
    for (const p of pieces) {
      if (normalizeForCopy(p).length >= COPY_MIN_CHARS && ctx.copyset.has(copyKey(p))) return 'copy';
    }
  }
  const cand = normalizeForCopy(texts.join(' '));
  // A11.1: exact copies of ≥ 3 words (lines and whole candidate vs lines and whole reply of every shot)
  const mine = new Set([...texts, texts.join(' ')].filter((t) => countWords(t) >= EXACT_MIN_WORDS).map(normalizeForCopy).filter(Boolean));
  for (const shot of ctx.shots ?? []) {
    const real = shot.target.filter((l) => !isGifSlot(l));
    if (mine.size && [...real, real.join(' ')].some((t) => mine.has(normalizeForCopy(t)))) return 'copy-shot';
    if (longestCommonSubstring(cand, normalizeForCopy(shot.target.join(' '))) > LCS_MAX) return 'copy-shot';
  }
  return undefined;
}

/**
 * Length (in UTF-16 units) of the longest common contiguous substring; O(n·m) time, O(m) memory.
 * @param {string} a
 * @param {string} b
 */
function longestCommonSubstring(a, b) {
  if (!a || !b) return 0;
  let prev = new Uint16Array(b.length + 1);
  let cur = new Uint16Array(b.length + 1);
  let best = 0;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      cur[j] = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? prev[j - 1] + 1 : 0;
      if (cur[j] > best) best = cur[j];
    }
    [prev, cur] = [cur, prev];
  }
  return best;
}

module.exports = { anticopy, copyKey, normalizeForCopy, longestCommonSubstring };

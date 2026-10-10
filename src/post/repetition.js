'use strict';
/**
 * Step 5 (SPEC §14): repetition.
 * - reject an exact normalized duplicate of one of the persona's last 50 outputs (`repeat`);
 * - reject when the char-4 Jaccard is ≥ 0.5 against the last 30 own outputs (`repeat`), the last 15 channel turns
 *   or the twin's last 20 messages (`echo`, anti-echo);
 * - tic quota: a mined tic that would run above 1.5 × its real rate over the last 40 outputs + the candidate is
 *   removed when it is a pure tic (at the start or end of a line), else counted in `ticOver`.
 * `rep` (max Jaccard) feeds the score. A candidate of ≤ 2 words is not judged by the two rules above ("mdr" or
 * "jsp" twice in a row is how people write), but it has no exemption either (AMENDMENTS A11.1, the smoke-1 eval: the
 * same two-word formula in 9 replies out of 30, an emote alone in half of them): over the last 40 outputs + the
 * candidate, the same short reply (normalized) and emote-only replies are capped at the person's real rate
 * (`realRates`, from the person's real replies), one being always allowed when the window has none (`repeat`).
 */

/** @typedef {import('../types').Lexicon} Lexicon */

const { normalizeForCompare, charShingles, jaccard, countWords, isGifSlot, isEmoteOnly, tidy } = require('./text');

const DUP_WINDOW = 50;
const OWN_WINDOW = 30;
const CHANNEL_WINDOW = 15;
const TWIN_WINDOW = 20;
const TIC_WINDOW = 40;
const JACCARD_MAX = 0.5;
const TIC_RATIO_MAX = 1.5;
const SHORT_WORDS = 2;
/** A11.1: window of the short / emote-only caps (the last 40 outputs). */
const SHORT_WINDOW = 40;

/**
 * A11.1: the person's real reply rates, computed once from their real replies (PersonaRuntime: the index units).
 * @typedef {object} RealRates
 * @property {number} n  replies counted
 * @property {number} emoteOnly  share of the replies that are an emote alone
 * @property {ReadonlyMap<string, number>} short  normalized short reply (≤ 2 words, not emote-only) → share of the replies
 */

/**
 * History texts should be the §6.2 normalized `Turn.text` (`@Prénom`, `:name:`), the form candidates have at this
 * step. Sent Discord tags are mapped back as far as possible: `<:name:id>` → `:name:`, `<@id>` → `@`.
 * @typedef {object} RepetitionContext
 * @property {string[]} [ownOutputs]  the persona's recent outputs, oldest first
 * @property {string[]} [channelTexts]  recent channel turns (text), oldest first
 * @property {string[]} [twinTexts]  the twin's recent messages, oldest first
 * @property {Lexicon|null} [lexicon]
 * @property {RealRates|null} [realRates]  absent → rate 0: no repeat of a short reply / emote alone within the window
 */

/**
 * The real rates of a person's replies (A11.1), each reply given as its lines (§6.2 text form).
 * @param {Iterable<readonly string[]>} replies
 * @returns {RealRates}
 */
function realRates(replies) {
  let n = 0;
  let emote = 0;
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const lines of replies) {
    const kept = lines.map((l) => l.trim()).filter(Boolean);
    if (!kept.length) continue;
    n++;
    if (isEmoteOnly(kept)) {
      emote++;
      continue;
    }
    const text = kept.filter((l) => !isGifSlot(l)).join(' ');
    const key = normalizeForCompare(text);
    if (key && countWords(text) <= SHORT_WORDS) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return { n, emoteOnly: n ? emote / n : 0, short: new Map([...counts].map(([k, c]) => [k, c / n])) };
}

/** @param {string} s */
const untag = (s) => s.replace(/<a?:([A-Za-z0-9_]{2,32}):\d+>/g, ':$1:').replace(/<@[!&]?\d+>/g, '@');

/**
 * @typedef {object} RepetitionResult
 * @property {string} [reject]  'repeat' | 'echo' | 'tic-only'
 * @property {number} ticOver
 * @property {number} rep
 * @property {string[]} lines  the lines after pure-tic removal
 */

/**
 * @param {string[]} lines
 * @param {RepetitionContext} ctx
 * @returns {RepetitionResult}
 */
function repetitionCheck(lines, ctx) {
  const text = lines.filter((l) => !isGifSlot(l)).join(' ');
  if (!text.trim()) return { ticOver: 0, rep: 0, lines };
  const own = (ctx.ownOutputs ?? []).map(untag);
  const short = countWords(text) <= SHORT_WORDS;

  const norm = normalizeForCompare(text);
  const sh = charShingles(text);
  const maxJ = (/** @type {string[]} */ texts) => texts.reduce((m, t) => Math.max(m, jaccard(sh, charShingles(untag(t)))), 0);
  const repOwn = maxJ(own.slice(-OWN_WINDOW));
  const repOther = Math.max(maxJ((ctx.channelTexts ?? []).slice(-CHANNEL_WINDOW)), maxJ((ctx.twinTexts ?? []).slice(-TWIN_WINDOW)));
  const rep = Math.max(repOwn, repOther);

  const emote = isEmoteOnly(lines);
  if (emote || (short && norm)) {
    // A11.1: an emote alone / the same short reply, capped at the person's real rate over the last 40 outputs
    const window = own.slice(-SHORT_WINDOW);
    const rate = (emote ? ctx.realRates?.emoteOnly : ctx.realRates?.short.get(norm)) ?? 0;
    const same = window.filter((o) => (emote ? isEmoteOnly(o) : normalizeForCompare(o) === norm)).length;
    if (same + 1 > Math.max(1, rate * (window.length + 1))) return { reject: 'repeat', ticOver: 0, rep, lines };
  }
  if (!short) {
    if (norm && own.slice(-DUP_WINDOW).some((o) => normalizeForCompare(o) === norm)) return { reject: 'repeat', ticOver: 0, rep, lines };
    if (repOwn >= JACCARD_MAX) return { reject: 'repeat', ticOver: 0, rep, lines };
    if (repOther >= JACCARD_MAX) return { reject: 'echo', ticOver: 0, rep, lines };
  }

  let ticOver = 0;
  let out = lines;
  const window = own.slice(-TIC_WINDOW);
  for (const tic of ctx.lexicon?.tics ?? []) {
    const re = compileTic(tic.regex);
    if (!re || !out.some((l) => !isGifSlot(l) && testRe(re, l))) continue;
    const inWindow = window.filter((o) => testRe(re, o)).length;
    // The candidate's own occurrence is always allowed when the window has none: with a rate of 1 % a window of
    // 40 could otherwise never hold a single one (1/41 > 1.5 %).
    const allowed = Math.max(1, TIC_RATIO_MAX * tic.ratePerMsg * (window.length + 1));
    if (inWindow + 1 <= allowed) continue;
    const removed = removePureTic(out, re);
    if (removed) out = removed;
    else ticOver++;
  }
  const textLeft = out.some((l) => !isGifSlot(l));
  if (!textLeft && lines.some((l) => !isGifSlot(l))) return { reject: 'tic-only', ticOver, rep, lines: out };
  return { ticOver, rep, lines: out };
}

/**
 * Lexicon regexes are validated with the `i` flag (schemas.js); compiled the same way. A regex that matches the
 * empty string (`(?:wesh)?`) would hit every line: ignored like an invalid one.
 * @param {string} src
 * @returns {RegExp|null}
 */
function compileTic(src) {
  try {
    const re = new RegExp(src, 'gi');
    return testRe(re, '') ? null : re;
  } catch {
    return null;
  }
}

/**
 * @param {RegExp} re a global regex (lastIndex is reset)
 * @param {string} s
 */
function testRe(re, s) {
  re.lastIndex = 0;
  const hit = re.test(s);
  re.lastIndex = 0;
  return hit;
}

/**
 * Removes every occurrence when each one sits at the start or the end of its line (only punctuation, emojis or
 * spaces between it and the edge); returns null when one occurrence is inside a sentence.
 * @param {string[]} lines
 * @param {RegExp} re
 * @returns {string[]|null}
 */
function removePureTic(lines, re) {
  /** @type {string[]} */
  const out = [];
  for (const line of lines) {
    if (isGifSlot(line)) {
      out.push(line);
      continue;
    }
    let l = line;
    re.lastIndex = 0;
    const hits = [...line.matchAll(re)];
    for (const m of hits.reverse()) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      const atStart = !/[\p{L}\p{N}]/u.test(l.slice(0, start));
      const atEnd = !/[\p{L}\p{N}]/u.test(l.slice(end));
      if (!atStart && !atEnd) return null;
      l = atStart
        ? `${l.slice(0, start)} ${l.slice(end).replace(/^[\s,;:.!-]+/, '')}`
        : `${l.slice(0, start).replace(/[\s,;:-]+$/, '')}${l.slice(end)}`;
    }
    l = tidy(l);
    if (l) out.push(l);
  }
  return out;
}

module.exports = { repetitionCheck, removePureTic, compileTic, realRates, SHORT_WINDOW };

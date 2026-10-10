'use strict';
/**
 * Step 5 (SPEC §14): repetition.
 * - reject an exact normalized duplicate of one of the persona's last 50 outputs (`repeat`);
 * - reject when the char-4 Jaccard is ≥ 0.5 against the last 30 own outputs (`repeat`), the last 15 channel turns
 *   or the twin's last 20 messages (`echo`, anti-echo);
 * - line level (REPORT2 §4b): reject a reply with a line of ≥ 3 words equal (normalized) to a line of the last 30 own
 *   outputs (`repeat`) or of the last 15 turns of any author, the persona's own included, or of the twin (`echo`);
 * - tic quota: a mined tic that would run above 1.5 × its real rate over the last 40 outputs + the candidate is
 *   removed when it is a pure tic (at the start or end of a line), else counted in `ticOver`.
 * `rep` (max Jaccard) feeds the score. A candidate of ≤ 2 words is not judged by the two rules above ("mdr" or
 * "jsp" twice in a row is how people write), but it has no exemption either (AMENDMENTS A11.1, the smoke-1 eval: the
 * same two-word formula in 9 replies out of 30, an emote alone in half of them): over the last 40 outputs + the
 * candidate, the same short reply (normalized) and emote-only replies are capped at the person's real rate
 * (`realRates`, from the person's real replies), one being always allowed when the window has none (`repeat`).
 */

/** @typedef {import('../types').Lexicon} Lexicon */

const { normalizeForCompare, charShingles, jaccard, countWords, isGifSlot, isEmoteOnly, tidy, emojiTokenRe } = require('./text');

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
/** Line-level anti-echo (REPORT2 §4b): a copied line of at least this many words is an echo. */
const ECHO_LINE_WORDS = 3;

/**
 * A11.1: the person's real reply rates, computed once from their real replies (PersonaRuntime: the index units).
 * @typedef {object} RealRates
 * @property {number} n  replies counted (the shares below are recency-weighted when the replies carry their time)
 * @property {number} emoteOnly  share of the replies that are an emote alone
 * @property {number} gif  share of the replies with a GIF (alone or with text)
 * @property {Readonly<Record<string, { n: number, emoteOnly: number, gif: number }>>} byCtx  the same two rates per
 *   ctxType of the reply (when the replies carry one), shrunk toward the overall rates (CTX_PRIOR pseudo-replies):
 *   a GIF answers a posted media far more often than a question (train: 15 % vs 2 %)
 * @property {ReadonlyMap<string, number>} short  normalized short reply (≤ 2 words, not emote-only) → share of the replies
 * @property {number} [echo]  the person's mean echo share (post/echo.js realEchoShare: content words taken from the
 *   message answered), set by PersonaRuntime from the index units; the score's echo term starts above it
 */

/** Pseudo-replies at the overall rate added to each ctxType cell of RealRates.byCtx. */
const CTX_PRIOR = 30;
/** Recency half-life of the real rates (step 05's, for the stats). */
const RATE_HALF_LIFE_MS = 540 * 86_400_000;

/**
 * One real reply: its lines, and the ctxType it answered and its time (UTC ms) when known.
 * @typedef {readonly string[] | { lines: readonly string[], ctxType?: string|null, ts?: number|null }} RealReply
 */

/**
 * History texts should be the §6.2 normalized `Turn.text` (`@Prénom`, `:name:`), the form candidates have at this
 * step. Sent Discord tags are mapped back as far as possible: `<:name:id>` → `:name:`, `<@id>` → `@`.
 * @typedef {object} RepetitionContext
 * @property {string[]} [ownOutputs]  the persona's recent outputs, oldest first
 * @property {string[]} [channelTexts]  recent channel turns (text), oldest first
 * @property {string[]} [recentTexts]  the channel's recent turns of EVERY author, the persona's own included, oldest
 *   first (line-level anti-echo; absent → channelTexts)
 * @property {string[]} [twinTexts]  the twin's recent messages, oldest first
 * @property {Lexicon|null} [lexicon]
 * @property {RealRates|null} [realRates]  absent → rate 0: no repeat of a short reply / emote alone within the window
 */

/**
 * The real rates of a person's replies (A11.1), each reply given as its lines (§6.2 text form), with its ctxType and
 * timestamp when known. Replies with a timestamp are recency-weighted (half-life RATE_HALF_LIFE_MS before the newest
 * one, step 05's half-life for the stats): the bot imitates the person as they write now.
 * @param {Iterable<RealReply>} replies
 * @returns {RealRates}
 */
function realRates(replies) {
  const items = [...replies].map((r) => (Array.isArray(r)
    ? { lines: /** @type {readonly string[]} */ (r), ctxType: null, ts: null }
    : { lines: /** @type {{ lines: readonly string[] }} */ (r).lines, ctxType: /** @type {{ ctxType?: string|null }} */ (r).ctxType ?? null,
      ts: Number.isFinite(/** @type {{ ts?: number|null }} */ (r).ts) ? /** @type {number} */ (/** @type {{ ts?: number|null }} */ (r).ts) : null }));
  const newest = items.reduce((m, r) => (r.ts !== null && r.ts > m ? r.ts : m), -Infinity);
  let n = 0;
  let wSum = 0;
  let emote = 0;
  let gif = 0;
  /** @type {Map<string, number>} */
  const counts = new Map();
  /** @type {Map<string, { n: number, w: number, emote: number, gif: number }>} */
  const cells = new Map();
  for (const r of items) {
    const kept = r.lines.map((l) => l.trim()).filter(Boolean);
    if (!kept.length) continue;
    const w = r.ts !== null && Number.isFinite(newest) ? 0.5 ** (Math.max(0, newest - r.ts) / RATE_HALF_LIFE_MS) : 1;
    n++;
    wSum += w;
    const isEmote = isEmoteOnly(kept);
    const hasGif = kept.some(isGifSlot);
    if (isEmote) emote += w;
    if (hasGif) gif += w;
    if (r.ctxType) {
      const c = cells.get(r.ctxType) ?? { n: 0, w: 0, emote: 0, gif: 0 };
      c.n++;
      c.w += w;
      if (isEmote) c.emote += w;
      if (hasGif) c.gif += w;
      cells.set(r.ctxType, c);
    }
    if (isEmote) continue;
    const text = kept.filter((l) => !isGifSlot(l)).join(' ');
    const key = normalizeForCompare(text);
    if (key && countWords(text) <= SHORT_WORDS) counts.set(key, (counts.get(key) ?? 0) + w);
  }
  const emoteOnly = wSum ? emote / wSum : 0;
  const gifRate = wSum ? gif / wSum : 0;
  /** @type {Record<string, { n: number, emoteOnly: number, gif: number }>} */
  const byCtx = {};
  for (const [k, c] of [...cells].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    byCtx[k] = {
      n: c.n,
      emoteOnly: (c.emote + CTX_PRIOR * emoteOnly) / (c.w + CTX_PRIOR),
      gif: (c.gif + CTX_PRIOR * gifRate) / (c.w + CTX_PRIOR),
    };
  }
  return { n, emoteOnly, gif: gifRate, byCtx, short: new Map([...counts].map(([k, c]) => [k, c / wSum])) };
}

/**
 * A11.1 cap: one more output matching `same` would exceed the person's real rate over the last SHORT_WINDOW outputs —
 * the expected count, rounded (1.9 expected allows 2: a floor kept every rate below 4.9 % at one per window, about
 * half the real rate of the emote-heaviest persons); one is always allowed.
 * @param {readonly string[]} own  untagged own outputs, oldest first
 * @param {(o: string) => boolean} same
 * @param {number|undefined} rate
 */
function overCap(own, same, rate) {
  const window = own.slice(-SHORT_WINDOW);
  return window.filter(same).length + 1 > Math.max(1, Math.round((rate ?? 0) * (window.length + 1)));
}

/**
 * A11.1: an emote alone now would exceed the person's real emote-alone rate over the last 40 outputs (the composer
 * asks before drawing the cue: a drawn emote alone that the cap would reject is asked as words instead).
 * @param {readonly string[]} ownOutputs  oldest first (sent tags are mapped back)
 * @param {RealRates|null|undefined} rates
 */
function emoteCapReached(ownOutputs, rates) {
  return overCap(ownOutputs.map(untag), (o) => isEmoteOnly(o), rates?.emoteOnly);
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
  if (emote ? emoteCapReached(own, ctx.realRates) : short && norm && overCap(own, (o) => normalizeForCompare(o) === norm, ctx.realRates?.short.get(norm))) {
    // A11.1: an emote alone / the same short reply, capped at the person's real rate over the last 40 outputs
    return { reject: 'repeat', ticOver: 0, rep, lines };
  }
  if (!short) {
    if (norm && own.slice(-DUP_WINDOW).some((o) => normalizeForCompare(o) === norm)) return { reject: 'repeat', ticOver: 0, rep, lines };
    if (repOwn >= JACCARD_MAX) return { reject: 'repeat', ticOver: 0, rep, lines };
    if (repOther >= JACCARD_MAX) return { reject: 'echo', ticOver: 0, rep, lines };
  }
  // REPORT2 §4b: a line (≥ 3 words) copied from an own output is a repeat, from a recent turn of any author (the
  // persona's own turns included) or from the twin an echo, even inside a longer reply (smoke-2: a teacher-forced
  // persona copied its own context message as the first line of a two-line reply; the whole-reply Jaccard above did
  // not see it)
  const long = lines.filter((l) => !isGifSlot(l) && countWords(l) >= ECHO_LINE_WORDS).map((l) => normalizeForCompare(untag(l)));
  if (long.length) {
    /** @param {readonly string[]} texts */
    const lineSet = (texts) => new Set(texts.flatMap((t) => untag(t).split('\n'))
      .filter((t) => countWords(t) >= ECHO_LINE_WORDS).map(normalizeForCompare));
    const ownLines = lineSet(own.slice(-OWN_WINDOW));
    if (long.some((l) => ownLines.has(l))) return { reject: 'repeat', ticOver: 0, rep, lines };
    const recent = lineSet([...(ctx.recentTexts ?? ctx.channelTexts ?? []).slice(-CHANNEL_WINDOW), ...(ctx.twinTexts ?? []).slice(-TWIN_WINDOW)]);
    if (long.some((l) => recent.has(l))) return { reject: 'echo', ticOver: 0, rep, lines };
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
    // a tic inside an emote's name (":aaaah:", "<:aaaah:123>") is that emote: the whole token goes, never a lone ":"
    // (smoke-2: "aaaah" removed from ":AAAAAH:" left ": salut", "salut:", "<: 123>")
    const tokens = [...line.matchAll(emojiTokenRe())].map((t) => [t.index ?? 0, (t.index ?? 0) + t[0].length]);
    /** @type {[number, number][]} spans to remove, last first, never overlapping */
    const spans = [];
    for (const m of hits.reverse()) {
      let start = m.index ?? 0;
      let end = start + m[0].length;
      const tok = tokens.find(([a, b]) => a <= start && end <= b);
      if (tok) [start, end] = tok;
      else if (start > 0 && line[start - 1] === '@') start--; // a name under quota goes with its mention mark
      if (spans.length && start >= spans[spans.length - 1][0]) continue; // a second hit in the same emote
      spans.push([start, end]);
    }
    for (const [start, end] of spans) {
      // emotes count as punctuation here (their names hold letters)
      const atStart = !/[\p{L}\p{N}]/u.test(l.slice(0, start).replace(emojiTokenRe(), ' '));
      const atEnd = !/[\p{L}\p{N}]/u.test(l.slice(end).replace(emojiTokenRe(), ' '));
      if (!atStart && !atEnd) return null;
      // the separator left behind goes, but never the colon of a neighbouring ":emote:"
      l = atStart
        ? `${l.slice(0, start)} ${l.slice(end).replace(/^(?:[\s,;.!-]|:(?![A-Za-z0-9_]{2,32}:))+/, '')}`
        : `${l.slice(0, start).replace(/(?:[\s,;-]|(?<!:[A-Za-z0-9_]{2,32}):)+$/, '')}${l.slice(end)}`;
    }
    l = tidy(l);
    if (l) out.push(l);
  }
  return out;
}

module.exports = { repetitionCheck, removePureTic, compileTic, realRates, emoteCapReached, SHORT_WINDOW };

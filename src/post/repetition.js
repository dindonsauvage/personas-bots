'use strict';
/**
 * Step 5 (SPEC §14): repetition.
 * - reject an exact normalized duplicate of one of the persona's last 50 outputs (`repeat`);
 * - reject when the char-4 Jaccard is ≥ 0.5 against the last 30 own outputs (`repeat`), the last 15 channel turns
 *   or the twin's last 20 messages (`echo`, anti-echo);
 * - line level (REPORT2 §4b): reject a reply with a line of ≥ 3 words equal (normalized) to a line of the last 30 own
 *   outputs (`repeat`) or of the last 15 turns of any author, the persona's own included, or of the twin (`echo`);
 * - tic quota: a mined tic that would run above 1.5 × its real rate over the last 40 outputs + the candidate is
 *   removed when it is a pure tic (at the start or end of a line), else counted in `ticOver`;
 * - formula quota (G7, G6 REPORT §4a/§4b): a tic with a `mode` (a formula, an opener, a laugh or a word the bots
 *   over-played, pipeline step 15 from data/lexicon/formulas.json) is allowed floor(1.5 × rate × (N + k)) uses over the
 *   whole known history (N ≤ 500 own outputs, k = the candidate's lines) — no minimum of one, so that a formula rarer
 *   than 1 in 40 stays rare (the 40-output window let one through per window: 8 to 80 × the real rate). Over quota, a
 *   `reject` formula rejects the candidate (`tic-quota`: cutting a formula out of its sentence breaks it); a `remove`
 *   one is removed when pure, else rejects too. `formulasAtQuota` tells the composer which ones one more use would
 *   break (prompt hint, shots).
 * - G8 (G7 REPORT §6.5 / §4b): an opener formula over quota that leaves cleanly is cut instead of rejecting the
 *   candidate (`openerCuts`; the pipeline's flag `opener:<id>`): an interjection or discourse word ("bah", "et",
 *   "mais"…) before at least two more words, a word followed by a comma, a name (or mention) before a first / second
 *   person word ("Prénom t'as…", never "Prénom qui…"), a stressed pronoun before its subject ("moi je…"); the next word
 *   takes the cut word's case. Any other opener ("t'as", "c'est"…: the sentence would lose its subject) still rejects.
 * - G8 repair 1 (DEV check n° 1): a formula's first use comes as soon as the A12.2 gate's strict reading allows one
 *   (floor(2 × rate × n) ≥ 1, formulaAllowance), the quotas count the outputs without GIF slots (quotaLines, as the
 *   gate), and on the claim's last call an interjection opener is cut before a single word too.
 * - G8 repair 2 (DEV check n° 2: formulas were the first cause of regenerations): a candidate over a formula quota loses
 *   the MESSAGES holding the formula when the reply left stands on its own (dropFormulaLines, dangling.js standsAlone)
 *   and passes the step untouched, instead of being rejected (`formulaLineCuts`); a mined tic removed at a line's edge is
 *   reported (`ticCut`).
 * `rep` (max Jaccard) feeds the score. A candidate of ≤ 2 words is not judged by the two rules above ("mdr" or
 * "jsp" twice in a row is how people write), but it has no exemption either (AMENDMENTS A11.1, the smoke-1 eval: the
 * same two-word formula in 9 replies out of 30, an emote alone in half of them): over the last 40 outputs + the
 * candidate, the same short reply (normalized) and emote-only replies are capped at the person's real rate
 * (`realRates`, from the person's real replies), one being always allowed when the window has none (`repeat`).
 */

/** @typedef {import('../types').Lexicon} Lexicon */

const { normalizeForCompare, charShingles, jaccard, countWords, isGifSlot, isEmoteOnly, tidy, emojiTokenRe, ticText, fold } = require('./text');
const { standsAlone, dropSentences } = require('./dangling');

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
 * G7 formula quota: own outputs a formula tic (`mode` set) is counted over — the whole known history. Live: the store's
 * last outputs of the persona (composer HISTORY.own, 30-day retention, survives a restart), else the transcript's own
 * turns; eval: the persona's lines generated earlier in the run (eval/generate.js OWN_OUTPUTS).
 */
const FORMULA_WINDOW = 500;

/**
 * G8 repair 1: the canary gate's strict reading (AMENDMENTS A12.2: a formula's count ≤ floor(2 × rate × lines), eval/
 * formulas.js strictMax). A formula's FIRST use is allowed as soon as that reading allows one.
 */
const FIRST_USE_RATIO = 2;

/**
 * Uses of a formula allowed over `n` outputs (the window plus the candidate's lines): floor(1.5 × rate × n), no
 * minimum (a rate of 0.3 % allowed the first use after 223 outputs).
 * G8 repair 1 (DEV check n° 1: tic ratio 0.551, formulas at 0.06 × their real rate — the quota kept every formula out
 * of a run's first 13 to 50 lines, where the A12.2 gate allows one use as soon as 2 × rate × lines ≥ 1): the first
 * use comes when floor(2 × rate × n) ≥ 1 (FIRST_USE_RATIO), the long-run bound stays 1.5 × — a run of L lines still
 * holds count ≤ floor(2 × rate × L) by construction (the allowance only grows with n). A rate of 0.3 % allows its first
 * use after 167 outputs.
 * @param {number} rate  real rate per message
 * @param {number} n
 */
function formulaAllowance(rate, n) {
  const r = Number.isFinite(rate) ? Math.max(0, rate) : 0;
  // G9 (G8 REPORT §7 item 4: the replies holding a formula fooled at 0.11 against 0.23 without, even under the quota): the
  // long-run bound is the real rate itself, rounded (FORMULA_RATIO = 1, was 1.5 ×) — the first use still comes when
  // 2 × rate × n ≥ 1, and round(x) ≤ floor(2x) for x ≥ 0.5, so the A12.2 strict reading holds by construction
  return Math.floor(FORMULA_RATIO * r * n + 0.5 + 1e-9);
}

/** G9: the formula quota's long-run bound, × the real rate (rounded: formulaAllowance). */
const FORMULA_RATIO = 1;

/**
 * G8 repair 1: the outputs a quota counts over — GIF slots and bare links left out, as the eval gate counts the
 * generated lines (eval/formulas.js genLines: GIF slots skipped), so that a GIF never makes room for a formula.
 * @param {readonly string[]} own  untagged own outputs
 */
const quotaLines = (own) => own.filter((o) => !isGifSlot(o) && !/^\s*https?:\/\/\S+\s*$/.test(o));

/**
 * The formula tics (`mode` set) one more use of which would run over their quota now, in lexicon order (the composer
 * names them in the prompt and keeps them out of the shots).
 * @param {readonly string[]} ownOutputs  oldest first (sent tags are mapped back)
 * @param {Lexicon|null|undefined} lexicon
 * @returns {Lexicon['tics']}
 */
function formulasAtQuota(ownOutputs, lexicon) {
  const formulas = (lexicon?.tics ?? []).filter((t) => t.mode);
  if (!formulas.length) return [];
  const win = quotaLines(ownOutputs.slice(-FORMULA_WINDOW).map(untag));
  return formulas.filter((t) => {
    const re = compileTic(t.regex);
    return re !== null && win.filter((o) => ticHit(re, o)).length + 1 > formulaAllowance(t.ratePerMsg, win.length + 1);
  });
}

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
 * @property {number} [multi]  G7: the person's recent share of replies of ≥ 2 messages (post/forms.js styleRates), the
 *   rate of the multi-message quota (forms.multiAllowed)
 * @property {{ alone: number, start: number, end: number }} [laughAt]  G7: where the person's laughs sit (a message
 *   of its own, the start or the end of a line): where post/forms.js adds the laugh the plan drew
 * @property {{ alone: number, start: number, end: number, inside: number }} [emojiAt]  G8: where the person's emojis sit
 *   in a reply with words: where post/forms.js puts an emoji (never in front of a line's words)
 * @property {number} [assistantese]  G8: the share of the person's replies holding a phrase of the assistantese lexicon
 *   (the pipeline's assistant-tone quota)
 * @property {number|null} [gifRepeat]  G8 B: the share of the person's GIFs that repeat one of their previous replies'
 *   (post/gifs.js gifRepeatRate): a GIF is sent again within that rate only
 * @property {Readonly<Record<string, number>>|null} [openerTop3]  G8 B: the person's mean share of their 3 most frequent
 *   first words in windows of N messages (post/tics.js openerTop3): the opener diversity rule
 * @property {readonly import('./tics').InsertTic[]} [insertTics]  G8 B: the tics the pipeline may add, with where the person
 *   puts them (post/tics.js insertableTics)
 * @property {number|null} [motif]  G9: the person's share of motif replies (post/motifs.js motifRate): the motif quota
 * @property {Readonly<Record<string, number>>|null} [firstWords]  G9: the person's first-word shares (post/tics.js
 *   firstWordShares): the first-word quota
 * @property {number|null} [contMax]  G9: the words a continuation message of the person may have (post/forms.js
 *   continuationLimit)
 * @property {{ key: string, p: number }[]} [emojis]  G9: the person's recent emoji repertoire (post/forms.js styleRates)
 * @property {number|null} [qGivenInterrog]  G9: P(« ? » | a message opening on an interrogative word) (post/idiolect.js)
 * @property {number|null} [comma]  G9: the share of the person's messages with a comma (the style card)
 * @property {{ period: number, excl: number, question: number, ellipsis: number, none: number }|null} [endMarks]  G9 B:
 *   how the person's messages end (persona/persona.js endMarkShares; the style card)
 * @property {readonly string[]} [questionOpeners]  G9 repair 1: the opener formulas the person mostly asks a question
 *   with (post/tics.js questionOpeners; data ids): the first call's hint names those at quota under a question plan
 * @property {number|null} [bibleShare]  G9 repair 2: the person's share of messages holding one of the bible words
 *   (post/lore.js bibleWordShare): the bible-word quota holds the set at it
 * @property {import('./tics').OpenerTable|null} [openers]  G10: the person's TRAIN opener shares (stats.openers, step 05):
 *   the openers' quota (post/tics.js openerQuota); absent → the G9 first-word quota on `firstWords`
 * @property {import('./forms').JoinSep|null} [joinSep]  G10: how the person joins two sentences in one message
 *   (post/forms.js joinSepOf of stats.joins): a long continuation joined to the message before it (joinLongContinuations)
 * @property {import('./endmarks').FinalMarks|null} [finalMarks]  G11: the person's final marks (period, « ! », « … », none)
 *   and their spellings (post/endmarks.js finalMarkTable): each message's final mark is drawn at those shares
 * @property {readonly import('./emotealone').EmoteAlone[]} [emoteAlone]  G11: the person's emote-alone replies
 *   (post/emotealone.js): the emote alone a reply in words becomes under a plan that drew one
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
 * @property {ReadonlySet<string>|null} [names]  G8: folded first names of the window (post/dangling.js namesOf): an
 *   opener formula that is one of them may be cut before a first / second person word
 * @property {boolean} [lastCall]  G8 repair 1: the claim's last persona call — an interjection opener over quota is cut
 *   before a single word too (DISCOURSE_MIN_REST otherwise): a regeneration that opens on one is no silence
 * @property {boolean} [noLineDrop]  G8 repair 2: no formula line drop (dropFormulaLines; the second pass after one)
 * @property {boolean} [forceCut]  G10: the composer's noCommit last resort — a formula over quota that neither its
 *   sentence nor its message can take away is cut out of its line (forceCutFormulas) rather than rejecting the candidate
 * @property {boolean} [realShort]  G11: the candidate is one of the person's own habitual short replies (the composer's
 *   last resort, post/fallback.js): no mined-tic quota, and a formula is held to the A12.2 gate's strict reading
 *   (realShortAllowance) instead of its quota — the repeat / echo rules and the short-reply cap hold
 */

/**
 * G11 (G10 REPORT §4: the short last resort was itself rejected): the uses of a formula a real short reply of the person may
 * bring the history to — the A12.2 gate's strict reading, floor(2 × rate × n) (eval/formulas.js strictMax): the exemption
 * from the quota never takes the run over the canary gate.
 * @param {number} rate  real rate per message
 * @param {number} n
 */
function realShortAllowance(rate, n) {
  const r = Number.isFinite(rate) ? Math.max(0, rate) : 0;
  return Math.floor(FIRST_USE_RATIO * r * n + 1e-9);
}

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
    const hasGif = kept.some(isGifSlot);
    // G7 repair 1: a GIF with an emote is a GIF reply (the pipeline's form), not an emote alone
    const isEmote = !hasGif && isEmoteOnly(kept);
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
    if (hasGif && isEmoteOnly(text)) continue;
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
 * @property {string} [reject]  'repeat' | 'echo' | 'tic-only' | 'tic-quota'
 * @property {string} [ticId]  with 'tic-quota': the formula over quota (an id of the data, never text)
 * @property {string[]} [ticIds]  with 'tic-quota': every formula over quota the candidate holds, `ticId` first (G7 repair 1)
 * @property {string[]} [openerCuts]  G8: the opener formulas over quota cut from the start of a line (data ids)
 * @property {string[]} [formulaLineCuts]  G8 repair 2: the formulas over quota whose messages were dropped (data ids)
 * @property {boolean} [ticCut]  G8 repair 2: a mined tic over its window quota was removed from a line's edge
 * @property {boolean} [sentenceCut]  G9: the sentences holding a formula over quota were dropped (dropFormulaSentences)
 * @property {string[]} [formulaForced]  G10: the formulas over quota cut out of their line (forceCut; data ids)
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

  // G7 repair 1: a GIF with an emote is the GIF form (its own draw, gifOk), neither an emote alone nor a short reply
  const withGif = lines.some(isGifSlot);
  const emote = !withGif && isEmoteOnly(lines);
  const capped = emote
    ? emoteCapReached(own, ctx.realRates)
    : short && norm && !(withGif && isEmoteOnly(lines)) && overCap(own, (o) => normalizeForCompare(o) === norm, ctx.realRates?.short.get(norm));
  if (capped) {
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
  let ticCut = false;
  let out = lines;
  const window = own.slice(-TIC_WINDOW);
  const history = quotaLines(own.slice(-FORMULA_WINDOW));
  // G11: a real short reply of the person (the composer's last resort) is held to the A12.2 gate, not to the quota
  const allowance = ctx.realShort ? realShortAllowance : formulaAllowance;
  // G8: an opener formula over quota that leaves cleanly is cut first (until none is left: a cut may reveal another)
  /** @type {string[]} */
  const openerCuts = [];
  for (let pass = 0; pass < 3; pass++) {
    let cut = false;
    for (const tic of ctx.lexicon?.tics ?? []) {
      if (tic.kind !== 'opener' || tic.mode !== 'reject') continue;
      const re = compileTic(tic.regex);
      const texts = out.filter((l) => !isGifSlot(l));
      if (!re || !texts.some((l) => ticHit(re, l))) continue;
      const hits = texts.filter((l) => ticHit(re, l)).length;
      const used = history.filter((o) => ticHit(re, o)).length;
      if (used + hits <= allowance(tic.ratePerMsg, history.length + texts.length)) continue;
      const stripped = stripOpener(out, re, ctx.names ?? null, { minRest: ctx.lastCall ? 1 : DISCOURSE_MIN_REST });
      if (!stripped) continue;
      out = stripped;
      openerCuts.push(tic.id);
      cut = true;
    }
    if (!cut) break;
  }
  /** G7 repair 1: every formula over quota the candidate holds (the regeneration cue names them all). @type {string[]} */
  const overQuota = [];
  for (const tic of ctx.lexicon?.tics ?? []) {
    const re = compileTic(tic.regex);
    if (!re || !out.some((l) => !isGifSlot(l) && ticHit(re, l))) continue;
    if (tic.mode) {
      // G7 formula quota: the whole known history, floor, no minimum of one
      const texts = out.filter((l) => !isGifSlot(l));
      const hits = texts.filter((l) => ticHit(re, l)).length;
      const used = history.filter((o) => ticHit(re, o)).length;
      if (used + hits <= allowance(tic.ratePerMsg, history.length + texts.length)) continue;
      const removed = tic.mode === 'remove' ? removePureTic(out, re) : null;
      if (removed) {
        out = removed;
        ticCut = true;
        continue;
      }
      // rejected; the scan goes on only to name the other formulas over quota (final repair run: "T'as peur…" was
      // rejected for its opener alone, the regeneration dropped the opener and kept "peur", then silence)
      overQuota.push(tic.id);
      continue;
    }
    if (overQuota.length) continue;
    // G11: a real short reply of the person is no over-played tic (the short-reply cap holds it to its own rate)
    if (ctx.realShort) continue;
    const inWindow = window.filter((o) => ticHit(re, o)).length;
    // The candidate's own occurrence is always allowed when the window has none: with a rate of 1 % a window of
    // 40 could otherwise never hold a single one (1/41 > 1.5 %).
    const allowed = Math.max(1, TIC_RATIO_MAX * tic.ratePerMsg * (window.length + 1));
    if (inWindow + 1 <= allowed) continue;
    const removed = removePureTic(out, re);
    if (removed) {
      out = removed;
      ticCut = true;
    } else ticOver++;
  }
  const cuts = { ...(openerCuts.length ? { openerCuts } : {}), ...(ticCut ? { ticCut } : {}) };
  if (overQuota.length) {
    // G8 repair 2 (DEV check n° 2: 10 first calls rejected for a formula, a third of the regenerations): the messages
    // holding a formula over quota go when the reply left stands on its own (dangling.js standsAlone: ≥ 2 words, no
    // message continuing a dropped one) and passes the step again untouched by another formula
    // G9 (G8 REPORT §7 item 2: an infinitive opener over quota rejected the reply 14 times, 10 silences): else the
    // SENTENCES holding it go when the line keeps another sentence that stands on its own (dropFormulaSentences)
    // G9 repair 1 (G9 DEV check n° 1: messages dropped for a formula cost a persona 9 % of its first answers' words and
    // most of its replies of several messages): the sentences first — a message keeps its other sentences —, then the
    // messages
    // G10: the noCommit last resort (forceCut) cuts the formula out of its line, last (forceCutFormulas)
    for (const drop of [dropFormulaSentences, dropFormulaLines, ...(ctx.forceCut ? [forceCutFormulas] : [])]) {
      const dropped = ctx.noLineDrop ? null : drop(out, overQuota, ctx);
      if (!dropped) continue;
      const again = repetitionCheck(dropped, { ...ctx, noLineDrop: true, forceCut: false });
      if (!again.reject) {
        const opener = [...openerCuts, ...(again.openerCuts ?? [])];
        return {
          ...again, formulaLineCuts: overQuota, ...(opener.length ? { openerCuts: opener } : {}), ...(ticCut || again.ticCut ? { ticCut: true } : {}),
          ...(drop === dropFormulaSentences ? { sentenceCut: true } : {}),
          ...(drop === forceCutFormulas ? { formulaForced: overQuota } : {}),
        };
      }
    }
    return { reject: 'tic-quota', ticId: overQuota[0], ticIds: overQuota, ticOver: ticOver + 1, rep, lines: out, ...cuts };
  }
  const textLeft = out.some((l) => !isGifSlot(l));
  if (!textLeft && lines.some((l) => !isGifSlot(l))) return { reject: 'tic-only', ticOver, rep, lines: out, ...cuts };
  return { ticOver, rep, lines: out, ...cuts };
}

/**
 * G8 repair 2: the candidate without its messages that hold one of the formulas `ids`, or null when nothing would be
 * dropped or the reply left would not stand on its own (dangling.js standsAlone).
 * @param {readonly string[]} lines
 * @param {readonly string[]} ids  formula ids over quota
 * @param {RepetitionContext} ctx
 * @returns {string[]|null}
 */
function dropFormulaLines(lines, ids, ctx) {
  const res = ids.map((id) => compileTic(ctx.lexicon?.tics.find((t) => t.id === id)?.regex ?? '')).filter((re) => re !== null);
  if (!res.length) return null;
  const keep = lines.map((l) => isGifSlot(l) || !res.some((re) => ticHit(/** @type {RegExp} */ (re), l)));
  if (keep.every(Boolean) || !standsAlone(lines, keep, isGifSlot)) return null;
  return lines.filter((_, i) => keep[i]);
}

/**
 * G9: the candidate without the SENTENCES (split after . ! ? … and a space) that hold one of the formulas `ids`, when each
 * line holding one keeps a sentence with words and the reply left stands on its own (≥ 2 words; a kept sentence that
 * followed a dropped one does not hang on it, dangling.js continuesPrevious); null otherwise (nothing dropped, a line
 * that is one sentence, or what is left would not stand).
 * @param {readonly string[]} lines
 * @param {readonly string[]} ids  formula ids over quota
 * @param {RepetitionContext} ctx
 * @returns {string[]|null}
 */
function dropFormulaSentences(lines, ids, ctx) {
  const res = ids.map((id) => compileTic(ctx.lexicon?.tics.find((t) => t.id === id)?.regex ?? '')).filter((re) => re !== null);
  if (!res.length) return null;
  // G9 repair 2: the sentence rule is shared with the motif and bible-word quotas (dangling.js dropSentences)
  return dropSentences(lines, (s) => res.some((re) => ticHit(/** @type {RegExp} */ (re), s)), isGifSlot);
}

/** G10: words a forced cut (forceCut, the noCommit last resort) never takes away: a negation flips the answer. */
const NEGATION_WORDS = new Set(['non', 'nan', 'nn', 'pas', 'jamais', 'rien', 'personne', 'ni', 'ne', "n'", 'nope', 'aucun', 'aucune']);

/** G10: whether a piece of text holds a negation word (NEGATION_WORDS, or an elided « n' »). @param {string} s */
function holdsNegation(s) {
  return fold(String(s ?? '')).replace(/’/g, "'").split(/[^\p{L}']+/u).filter(Boolean)
    .some((w) => NEGATION_WORDS.has(w) || /^n'/.test(w));
}

/**
 * G10 review (A10.4 f): besides a negation, what keeps an answer written under the noCommit cue from committing anyone —
 * a hedge or a condition (« peut-être », « si », « sauf », « on verra », « jsp », « je pense »…), a reluctance (« bof »,
 * « flemme »), a contrast (« mais », « plutôt »), a question word: a cut that takes one of them away can turn « peut-être
 * que je passe », « je passe, sauf si je bosse » or « comment je viens ce soir » into « je passe » / « je viens ce soir »,
 * a commitment the answer did not make (folded text, plain apostrophes).
 */
const COMMIT_GUARD_RE = new RegExp(`(?<![\\p{L}\\p{N}'])(?:${[
  'si', "s'il", "s'ils", 'sinon', 'sauf', 'mais', 'plutot', 'quoique',
  'peut-?etre', 'pt-?etre', 'ptet(?:e|re)?', 'p-e', 'probablement', 'surement', 'normalement', 'possible', 'possiblement',
  'eventuellement', 'maybe', 'idk', 'jsp', 'jsais', 'chais', 'chai', 'chepa', 'verra', 'verrai', 'verrais', 'verrons', 'voir',
  'depend', 'depends', 'dependra', 'pense', 'penses', 'jpense', 'crois', 'jcrois', 'espere', "j'espere", 'inchallah',
  'inshallah', 'hesite', 'flemme', 'bof', 'mouais',
  'pourquoi', 'pk', 'pq', 'comment', 'quand', 'combien', 'quel', 'quelle', 'quels', 'quelles', 'lequel', 'laquelle',
  'lesquels', 'lesquelles', 'est-ce', 'quoi',
].join('|')})(?![\\p{L}\\p{N}])`, 'u');

/**
 * G10 review: whether a piece of text a noCommit cut would remove holds a negation (holdsNegation), a « ? », a « où » or a
 * COMMIT_GUARD_RE word: such a piece is never cut away under a noCommit plan (forced cuts, joinLongContinuations).
 * @param {string} s
 */
function holdsCommitGuard(s) {
  const raw = String(s ?? '');
  if (/[?¿]/u.test(raw) || /(?<![\p{L}])où(?![\p{L}])/iu.test(raw) || holdsNegation(raw)) return true;
  return COMMIT_GUARD_RE.test(fold(raw).replace(/’/g, "'"));
}

/**
 * G10 review (the 4 noCommit forced cuts of the G10 DEV replay: a subject + verb opener cut to a participle or a noun phrase,
 * an inner word cut out of its sentence — fragments and broken sentences, the G9 REPORT §2 giveaways): a line an opener cut
 * may leave opens on a subject — a personal or demonstrative pronoun, « c'est », « y a », an elided « j' / t' / c' / qu' »,
 * and their chat spellings (« c trop loin », « jai », « tes », « ya »: the idiolect writes them before step 5); not « ce »
 * (« ce truc » is a determiner: « C'est quoi ce truc » never becomes « Ce truc »).
 */
const SUBJECT_START_RE = /^(?:(?:je|tu|il|ils|elle|elles|on|nous|vous|ça|ca|cela|ceci|moi|toi|lui|eux|ya|jsuis|chui|perso|j|t|c|jai|cest|ct|tes|tas)(?![\p{L}\p{N}'’-])|(?:j|t|c|qu|s)['’]\s*\p{L}|y\s*['’]?\s*a(?![\p{L}\p{N}]))/iu;

/** G10 review: whether a line opens on a subject (SUBJECT_START_RE). @param {string} line */
const opensOnSubject = (line) => SUBJECT_START_RE.test(String(line ?? '').trim());

/**
 * G10 (G9 REPORT §3: the 3 silences of the TEST verification were noCommit claims — no short reply may answer a real-life
 * plan — whose answers held an opener or a formula over its quota): the candidate with each formula `ids` holds cut out of
 * its line — an opener (the match at the line's start) with the punctuation and the discourse connector after it; inside
 * a line, the clauses (split after , ; : . ! ? …) holding it — when ≥ 2 words are left on the line; null otherwise. The
 * noCommit last resort only (`forceCut`); the floor rules run after.
 * G10 review: nothing removed may hold a negation, a hedge, a condition, a contrast or a question (holdsCommitGuard: a cut
 * that keeps every negation can still commit — « je passe, sauf si … » → « je passe »); an opener goes only when it stood
 * apart (punctuation after it) or the line left opens on a subject (opensOnSubject: never « T'es parti quand » → « parti quand »);
 * an inner formula goes only with its whole clause, never alone (« t'es pire que lui » → « t'es que lui »: a broken line).
 * @param {readonly string[]} lines
 * @param {readonly string[]} ids  formula ids over quota
 * @param {RepetitionContext} ctx
 * @returns {string[]|null}
 */
function forceCutFormulas(lines, ids, ctx) {
  const res = ids.map((id) => compileTic(ctx.lexicon?.tics.find((t) => t.id === id)?.regex ?? '')).filter((re) => re !== null);
  if (!res.length) return null;
  const words = (/** @type {string} */ s) => countWords(s.replace(emojiTokenRe(), ' '));
  let any = false;
  /** @type {string[]} */
  const out = [];
  for (const line of lines) {
    let l = line;
    for (let pass = 0; pass < 3 && !isGifSlot(l); pass++) {
      const re = /** @type {RegExp|undefined} */ (res.find((r) => ticHit(/** @type {RegExp} */ (r), l)));
      if (!re) break;
      const m = ticExec(re, l);
      if (!m) break;
      /** @type {string|null} */
      let next = null;
      if (!l.slice(0, m.index).trim()) {
        // an opener: the match, then the punctuation and a discourse connector (one that holds no guard word)
        const after = l.slice(m.index + m[0].length);
        const detached = /^\s*[,;:!.…]/u.test(after);
        let rest = after.replace(/^[\s,;:!.…-]+/u, '');
        const conn = AFTER_CUT_CONNECTOR.exec(rest);
        if (conn && !holdsCommitGuard(conn[0]) && words(rest.slice(conn[0].length)) >= 2) rest = rest.slice(conn[0].length).replace(/^[\s,;:!.…-]+/u, '');
        if (!holdsCommitGuard(l.slice(0, l.length - rest.length)) && (detached || opensOnSubject(rest))) next = tidy(rest);
        if (next) {
          const lead = /\p{L}/u.exec(l)?.[0] ?? '';
          next = withFirstCase(next, lead && lead === lead.toUpperCase() && lead !== lead.toLowerCase() ? 'upper' : 'lower');
        }
      } else {
        const clauses = l.split(/(?<=[,;:.!?…])\s+/u);
        const keep = clauses.filter((c) => !ticHit(re, c));
        if (keep.length && keep.length < clauses.length && !clauses.filter((c) => ticHit(re, c)).some(holdsCommitGuard)) {
          next = tidy(keep.join(' ').replace(/[,;:]\s*$/u, ''));
        }
      }
      if (!next || words(next) < 2 || next === l) break;
      l = next;
      any = true;
    }
    out.push(l);
  }
  return any ? out : null;
}

/**
 * G8: words that must follow an interjection / discourse opener for it to be cut (the sentence stands). G8 repair 1:
 * on the claim's last call one word is enough (DEV check n° 1: 2 of the 5 silences were a regenerated short reaction
 * opening on an interjection at quota before a single word, which could not be cut).
 */
const DISCOURSE_MIN_REST = 2;
/**
 * G8: interjections and discourse words an opener may be (folded): cut before ≥ DISCOURSE_MIN_REST more words.
 */
const DISCOURSE_OPENERS = new Set((
  'bah ben beh bon et mais donc alors ah oh eh euh bref enfin genre wsh wesh frr frere bro mec gros ouais ouai oui non nan '
  + 'perso sinon quoi franchement tkt ptn putain serieux attends attend tiens voila'
).split(' '));
/** G8: a stressed pronoun before its own subject ("moi je", "toi t'as"): the pronoun goes, the subject stays. */
const STRESSED_SUBJECT = Object.freeze(/** @type {Record<string, RegExp>} */ ({
  moi: /^(?:je|j['’]|jsuis|chui)(?![\p{L}])|^j['’]/iu,
  toi: /^(?:tu|t['’])(?![\p{L}])|^t['’]/iu,
  nous: /^(?:on|nous)(?![\p{L}])/iu,
  vous: /^vous(?![\p{L}])/iu,
  lui: /^il(?![\p{L}])/iu,
  eux: /^ils(?![\p{L}])/iu,
}));
/** G8: what may follow a name (or a mention) that is cut: a first / second person word, an interjection. */
const AFTER_NAME = /^(?:t['’]|j['’]|c['’]|v['’]|y['’]?\s?a(?![\p{L}])|(?:tu|toi|ton|ta|tes|te|vous|je|moi|on|ça|ca|va|viens|arr[eê]te|regarde|[ée]coute|ouais|oui|non|nan|wsh|frr|mdr+|ptdr+)(?![\p{L}]))/iu;
/** G9: the discourse connectors an opener cut takes along (« mais », « bon », « enfin »…), then a comma if any. */
const AFTER_CUT_CONNECTOR = /^(?:mais|bon|enfin|bref|donc|alors|ben|bah|beh|et|puis)(?![\p{L}\p{N}'’-])[\s,]*/iu;
/** G8: a name before a relative pronoun is a caption ("Prénom qui…"): never cut. */
const CAPTION_END = /\s(?:qui|que|qu['’]|dont)$/iu;

/**
 * G8 (G7 REPORT §6.5): the lines with the opener `re` cut from their start when every one of them can lose it cleanly
 * (see the header), else null. The next word takes the cut word's case (removePureTic's rule).
 * @param {readonly string[]} lines
 * @param {RegExp} re  the opener tic (anchored at the start of the line)
 * @param {ReadonlySet<string>|null} names  folded first names
 * @param {{ minRest?: number }} [o]  openerCut's
 * @returns {string[]|null}
 */
function stripOpener(lines, re, names, o = {}) {
  /** @type {string[]} */
  const out = [];
  let any = false;
  for (const line of lines) {
    if (isGifSlot(line) || !ticHit(re, line)) {
      out.push(line);
      continue;
    }
    // G8 repair 1: an interjection that is a message of its own ("Putain" then "t'as vu ça") goes with its message
    // when another message with words is left (DEV repair run: a regeneration in two messages went silent on it)
    if (aloneOpener(line, re)) {
      any = true;
      continue;
    }
    const cut = openerCut(line, re, names, o);
    if (cut === null) return null;
    out.push(cut);
    any = true;
  }
  if (!out.some((l) => !isGifSlot(l) && /[\p{L}\p{N}]/u.test(l.replace(emojiTokenRe(), ' ')))) return null;
  return any ? out : null;
}

/**
 * G8 repair 1: the line is one interjection / discourse word of DISCOURSE_OPENERS matched by the opener `re`, with
 * nothing but punctuation or emojis after it.
 * @param {string} line @param {RegExp} re
 */
function aloneOpener(line, re) {
  const m = ticExec(re, line);
  if (!m || line.slice(0, m.index).trim()) return false;
  const body = line.slice(m.index, m.index + m[0].length).trim();
  if (body.split(/\s+/).length !== 1 || !DISCOURSE_OPENERS.has(foldWord(body))) return false;
  return !/[\p{L}\p{N}]/u.test(line.slice((m.index ?? 0) + m[0].length).replace(emojiTokenRe(), ' '));
}

/** @param {string} s */
const foldWord = (s) => s.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase().replace(/^@/, '').replace(/[^\p{L}\p{N}'’-]/gu, '');

/**
 * @param {string} line
 * @param {RegExp} re
 * @param {ReadonlySet<string>|null} names
 * @param {{ minRest?: number }} [o]  words that must follow an interjection / discourse opener (default
 *   DISCOURSE_MIN_REST; G8 repair 1: 1 on the claim's last call)
 * @returns {string|null}  the line without its opener, or null when it cannot go cleanly
 */
function openerCut(line, re, names, o = {}) {
  const minRest = Math.max(1, o.minRest ?? DISCOURSE_MIN_REST);
  const m = ticExec(re, line);
  if (!m || line.slice(0, m.index).trim()) return null;
  const body = line.slice(m.index, m.index + m[0].length).trim();
  const words = body.split(/\s+/);
  const first = foldWord(words[0]);
  const afterMatch = line.slice((m.index ?? 0) + m[0].length);
  const afterFirst = line.trimStart().slice(words[0].length);
  /** @type {string|null} */
  let rest = null;
  if (words.length === 1 && !/['’]/.test(body) && /^\s*[,!:…]/u.test(afterMatch)) rest = afterMatch;
  else if ((body.startsWith('@') || names?.has(first)) && !CAPTION_END.test(body) && AFTER_NAME.test(afterMatch.trimStart())) rest = afterMatch;
  // G10: an interjection written long (« Aaaah », « Bahhh ») is the interjection
  else if (words.length === 1 && (DISCOURSE_OPENERS.has(first) || DISCOURSE_OPENERS.has(first.replace(/(\p{L})\1+/gu, '$1'))) && countWords(afterMatch) >= minRest) rest = afterMatch;
  else if (STRESSED_SUBJECT[first]?.test(afterFirst.trimStart())) rest = afterFirst;
  if (rest === null) return null;
  let l = tidy(rest.replace(/^[\s,;:!.…-]+/u, ''));
  // G9 (G9 diag P2 §3: 7 of the 11 G8 replies opening on « Mais » were what an opener cut left — « Putain mais t'as
  // vu » → « mais t'as vu »): a discourse connector right after the cut opener goes with it when the sentence stands
  const conn = AFTER_CUT_CONNECTOR.exec(l);
  if (conn && countWords(l.slice(conn[0].length)) >= minRest) l = tidy(l.slice(conn[0].length).replace(/^[\s,;:!.…-]+/u, ''));
  if (!/[\p{L}\p{N}]/u.test(l.replace(emojiTokenRe(), ' '))) return null;
  // the cut word's case goes to the new first word (an ALLCAPS word or a mention was not drawn: nothing handed on)
  const letters = words[0].replace(/[^\p{L}]/gu, '');
  if (letters && !words[0].startsWith('@') && !(letters.length >= 2 && letters === letters.toUpperCase())) {
    const lead = /\p{L}/u.exec(words[0])?.[0] ?? '';
    l = withFirstCase(l, lead && lead === lead.toUpperCase() ? 'upper' : 'lower');
  }
  return l;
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
 * G9 (G9 diag P2 §2): a tic or formula test — on the text with its custom emotes masked (text.js ticText), unless
 * the tic is written for an emote name: a tic « aaah » no longer matches the emote `:OUAAAAH:`.
 * @param {RegExp} re a global regex (lastIndex is reset)
 * @param {string} s
 */
function ticHit(re, s) {
  return testRe(re, ticText(re, s));
}

/**
 * G9: `re.exec` on the tic's test text (ticText: same length as `s`, so the match's index and length hold for `s`).
 * @param {RegExp} re @param {string} s
 * @returns {RegExpExecArray|null}
 */
function ticExec(re, s) {
  re.lastIndex = 0;
  const m = re.exec(ticText(re, s));
  re.lastIndex = 0;
  return m;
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
    // G9: the matches on the tic's test text (ticText: custom emotes masked unless the tic targets one), so a tic never
    // takes an emote's name for itself; same length, so the indexes hold for the line
    const hits = [...ticText(re, line).matchAll(re)];
    re.lastIndex = 0;
    // a tic written for an emote (":a+h+:") that matches inside one (":aaaah:", "<:aaaah:123>") is that emote: the whole
    // token goes, never a lone ":" (smoke-2: "aaaah" removed from ":OUAAAAH:" left ": salut", "salut:", "<: 123>")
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
    // G7 review: the line's first letter got the person's casing draw (idiolect resampleCasing); a tic cut from the
    // start hands that case on to the new first word ("Mdr c'est ouf" → "C'est ouf", not "c'est ouf": the replay's
    // lowercase starts ran above the person's rate). An ALLCAPS first word ("PTDR") was not drawn: nothing handed on.
    const firstWord = /^\p{L}[\p{L}\p{N}'’-]*/u.exec(line)?.[0] ?? '';
    const firstLetters = firstWord.replace(/[^\p{L}]/gu, '');
    const drawnCase = firstWord && !(firstLetters.length >= 2 && firstLetters === firstLetters.toUpperCase())
      ? (firstWord[0] === firstWord[0].toUpperCase() ? 'upper' : 'lower') : null;
    let cutAtStart = false;
    for (const [start, end] of spans) {
      // emotes count as punctuation here (their names hold letters)
      const atStart = !/[\p{L}\p{N}]/u.test(l.slice(0, start).replace(emojiTokenRe(), ' '));
      const atEnd = !/[\p{L}\p{N}]/u.test(l.slice(end).replace(emojiTokenRe(), ' '));
      if (!atStart && !atEnd) return null;
      if (atStart && start === 0) cutAtStart = true;
      // the separator left behind goes, but never the colon of a neighbouring ":emote:"
      l = atStart
        ? `${l.slice(0, start)} ${l.slice(end).replace(/^(?:[\s,;.!-]|:(?![A-Za-z0-9_]{2,32}:))+/, '')}`
        : `${l.slice(0, start).replace(/(?:[\s,;-]|(?<!:[A-Za-z0-9_]{2,32}):)+$/, '')}${l.slice(end)}`;
    }
    l = tidy(l);
    if (l && cutAtStart && drawnCase) l = withFirstCase(l, drawnCase);
    if (l) out.push(l);
  }
  return out;
}

/**
 * The line with its first word's first letter in `which` case — unless that word is ALLCAPS (≥ 2 letters: "OK", "PTDR")
 * or the line starts with something other than a letter (an emote, a mention, a digit).
 * @param {string} line @param {'upper'|'lower'} which
 */
function withFirstCase(line, which) {
  const word = /^\p{L}[\p{L}\p{N}'’-]*/u.exec(line)?.[0];
  if (!word) return line;
  const letters = word.replace(/[^\p{L}]/gu, '');
  if (letters.length >= 2 && letters === letters.toUpperCase()) return line;
  return (which === 'upper' ? line[0].toUpperCase() : line[0].toLowerCase()) + line.slice(1);
}

module.exports = {
  repetitionCheck, removePureTic, stripOpener, openerCut, compileTic, testRe, ticHit, ticExec, untag, dropFormulaSentences, withFirstCase, realRates,
  realShortAllowance,
  forceCutFormulas, holdsNegation, NEGATION_WORDS, holdsCommitGuard, COMMIT_GUARD_RE, opensOnSubject, SUBJECT_START_RE,
  emoteCapReached, formulasAtQuota, formulaAllowance, quotaLines, DISCOURSE_OPENERS, DISCOURSE_MIN_REST, SHORT_WINDOW,
  FORMULA_WINDOW, TIC_WINDOW, TIC_RATIO_MAX, FIRST_USE_RATIO,
};

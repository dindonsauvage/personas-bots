'use strict';
/**
 * Reply forms at the person's real rates (G7 FIX7B: G6 REPORT P0 item 4, P1 items 5 and 6). Pure functions, no I/O.
 *
 * Measure — PersonaRuntime, once, on the index units (the person's real replies and openers):
 *   styleRates(replies): per reply, a laugh (any text message), an emoji in a text reply (an emote alone is A11.1's
 *   `emoteOnly`), several messages, the words and their bucket per ctxType, the messages per bucket, the lowercase start
 *   per message, and where the laughs sit (a message alone, the start or the end of a line). Recency-weighted with
 *   STYLE_HALF_LIFE_DAYS before the newest reply (chosen on the last train quarter, A9.2 method, never on test: the
 *   person as they write now — one person's replies grew from ~7 to ~11 words over the train years, another's lowercase
 *   starts fell from 40 % to 10 %); per ctxType shrunk toward the overall rate (CTX_PRIOR pseudo-replies).
 *   planStats(stats, rates): the person's stats with the plan's distributions (length.byCtx, partsByBucket) and the
 *   casing (casing.lowerStart) moved to these recent rates, shrunk toward step 05's by STATS_PRIOR pseudo-replies (thin
 *   recent data stays close to step 05). The planner, the idiolect casing and the score read them as before.
 *
 * Apply — post pipeline, right after idiolect (`applyPlanForms`): the planner drew `plan.laugh` and `plan.emoji` at
 *   the person's real reply rates; the candidate follows them:
 *   - laugh false: a laugh at the start or the end of a line (or alone) is cut; a laugh inside a sentence rejects the
 *     candidate (`laugh`) — G6: some personas laughed in 30 to 70 % of their replies, their persons in 4 to 9 %;
 *   - laugh true and no laugh: one of the person's laugh forms (calm ones outside banter, as idiolect) is added at the
 *     end of the last line, or as a message of its own when the plan leaves room for one (where the person's laughs sit);
 *   - emoji false: the emojis of a text reply are dropped (the laugh emojis stay when the plan laughs);
 *   - emoji true and no emoji: one of the person's emojis that the reply can send (unicode, or a custom emote of the
 *     guild) is added at the end of the last line, drawn at the person's own frequencies — G6: Large 3 wrote an
 *     emoji in 3.5 % of its DEV choices (one persona 0 of 28, its person 17 %) and the pipeline lost none of them:
 *     the model did not write them.
 *   - G7 repair 1: on the claim's last persona call (the regeneration) a laugh the plan did not draw that cannot be
 *     cut (inside a sentence, or the reply's only words) is kept rather than costing a silence (`laugh-kept`); the
 *     balance below makes up for it on the next replies. Before that call, a laugh that was the only words besides an
 *     emote rejects too (`laugh` + `laugh-only`: cut, an emote alone the plan did not draw was left — DEV check n° 1).
 * Balance (G7 repair 1, `balancePlanForms`, composer): the planner's independent laugh / emoji draws gave per-persona
 *   shares far from the person's over a few replies (DEV check n° 1: 5 laughs drawn in 11 replies for 2.6 expected,
 *   P = 0.09; 0 emoji in 10 for 1.1, P = 0.36), while the pipeline follows the plan exactly. The composer redraws each
 *   one at `balancedRate`: a systematic sample of the person's overall rate with a random phase, read back from the
 *   persona's own earlier replies (`formHistory`, the same outputs as the repetition rules, no state of its own) —
 *   unbiased, the count over n replies within one of rate × n, the ctxType's rate deciding when; capped at 2 × the
 *   ctxType's rate + BALANCE_SLACK (a form the reply cannot carry — no sendable emoji — never makes every plan ask for
 *   it). Coupled with the planner's draw (`coupledDraw`): a history on target keeps it.
 * Multi-message quota (`multiAllowed`): a reply of ≥ 2 messages is allowed floor(1.5 × rate × (N + 1)) times over the
 *   N known own replies (≤ 500), no minimum of one — the formula quota's mechanics (post/repetition.js); over it, and
 *   whenever the plan asks for one message, the shape step makes one message of the text lines (G6: the 173 multi-line
 *   "setup then punchline" replies fooled the judges at 0.04, one-line replies at 0.14).
 * Emoji placement (G8, G7 REPORT §6.3 / §4a): an emoji never starts a line that has words — G7 test: 13 of the 44
 *   generated replies with an emoji had one there, 0 of 50 real ones, and those replies fooled at 0.07 against 0.17.
 *   `styleRates` measures where the person's emojis sit (`emojiAt`: a message of their own, the start, the end or the
 *   inside of a line, like `laughAt`); `placeEmojis` moves a leading emoji run (never drops it) to the end of its line,
 *   or into a message of its own when the plan leaves room for one, in the person's alone / end proportions; an emoji
 *   the plan drew and the reply lacked is added the same way.
 */

const { countWords, bucketOf, isGifSlot, isEmoteOnly, emojiTokenRe, emojiTokens, emojiKey, drawWeighted, tidy, BUCKETS } = require('./text');
const { laughRe, calmForms, EMOJI_MIN_P, LAUGH_EMOJI_SRC, INTERROGATIVE_START_RE } = require('./idiolect');
const { removePureTic, formulaAllowance, ticHit, FORMULA_WINDOW, TIC_RATIO_MAX } = require('./repetition');

/** @typedef {import('../types').PersonStats} PersonStats */
/** @typedef {import('../types').Plan} Plan */
/** @typedef {import('../types').Rng} Rng */
/** @typedef {import('../types').Bucket} Bucket */

/**
 * Recency half-life of the style rates. Chosen on the last train quarter (2026-04 → 06, estimated from the units before
 * it, 6 personas with ≥ 30 replies there; FIX7B report): mean absolute error, 90 d vs 540 d (step 05's) vs all time —
 * lowercase start 0.032 / 0.046 / 0.073, multi-message share 0.021 / 0.029 / 0.034, words 0.93 / 1.37 / 1.50, laugh
 * 0.013 / 0.011 / 0.017, emoji 0.029 / 0.027 / 0.031.
 */
const STYLE_HALF_LIFE_DAYS = 90;
const STYLE_HALF_LIFE_MS = STYLE_HALF_LIFE_DAYS * 86_400_000;
/** Pseudo-replies at the overall rate added to each ctxType cell. */
const CTX_PRIOR = 30;
/** Pseudo-replies at step 05's distributions added to the recent ones (planStats). */
const STATS_PRIOR = 30;
/** Where a laugh sits when the person's own positions are unknown (all the index units, train split). */
const DEFAULT_LAUGH_AT = Object.freeze({ alone: 0.35, start: 0.22, end: 0.36 });
/**
 * G8: where an emoji of a reply with words sits when the person's own positions are unknown (all the index units, train
 * split, 11 personas: 3,541 alone, 6,106 at the end, 167 at the start, 376 inside a line).
 */
const DEFAULT_EMOJI_AT = Object.freeze({ alone: 0.35, start: 0.02, end: 0.6, inside: 0.03 });
/** A laugh made of emojis (😂, 🤣): a laugh for the plan, kept by the emoji rule when the plan laughs. */
const LAUGH_EMOJI_RE = new RegExp(`^(?:${LAUGH_EMOJI_SRC})$`, 'u');
/** The ctxTypes of the planner. */
const CTX_TYPES = Object.freeze(['question_to_me', 'addressed', 'group_q', 'media', 'banter', 'statement', 'opener', 'late']);

// ───────────────────────────── measure ─────────────────────────────

/**
 * @typedef {object} ReplyStyle  one real reply (no text kept)
 * @property {boolean} text  it has words (not a GIF alone, not an emote alone)
 * @property {boolean} laugh  a laugh token (laughRe with the emoji runs) in one of its text messages
 * @property {boolean} emoji  an emoji token in a text reply
 * @property {boolean} [question]  G9: a « ? » in one of its text messages (a text reply)
 * @property {number} parts  messages, 1–4 (GIF slots count: they are messages)
 * @property {boolean} multi  ≥ 2 messages
 * @property {number} words
 * @property {number} lower  messages starting with a lowercase letter
 * @property {number} cased  messages starting with a letter that has a case
 * @property {'alone'|'start'|'end'|'inside'|null} laughAt  where its first laugh sits
 * @property {'alone'|'start'|'end'|'inside'|null} emojiAt  G8: where its first emoji sits (a reply with words)
 * @property {string[]} [emojiKeys]  G9: the keys of its emojis (a reply with words; emojiKey)
 */

/**
 * @param {readonly string[]} lines  a reply's messages (§6.2 text form, GIF slots as `[gif: …]`)
 * @returns {ReplyStyle|null}  null for an empty reply
 */
function replyStyleOf(lines) {
  const kept = lines.map((l) => String(l ?? '').trim()).filter(Boolean);
  if (!kept.length) return null;
  const texts = kept.filter((l) => !isGifSlot(l));
  const text = texts.length > 0 && !isEmoteOnly(texts);
  let lower = 0;
  let cased = 0;
  for (const l of texts) {
    const c = /^\p{L}/u.exec(l)?.[0];
    if (!c || c.toLowerCase() === c.toUpperCase()) continue;
    cased++;
    if (c === c.toLowerCase()) lower++;
  }
  return {
    text,
    laugh: text && texts.some((l) => laughRe(true).test(l)),
    // G9 repair 1: a « ? » or a message opening on an interrogative word — the person's own questions without a « ? »
    // (P(? | interrogative) 0.21–0.66 on TRAIN) count, so do the persona's whose « ? » idiolect dropped at the person's
    // rate: the same definition on both sides of the balance (styleRates, formHistory)
    question: text && texts.some((l) => /\?/.test(l) || INTERROGATIVE_START_RE.test(l)),
    emoji: text && texts.some((l) => emojiTokens(l).length > 0),
    parts: Math.min(4, kept.length),
    multi: kept.length >= 2,
    words: texts.reduce((s, l) => s + countWords(l), 0),
    lower,
    cased,
    laughAt: text ? laughPosition(texts) : null,
    emojiAt: text ? emojiPosition(texts) : null,
    emojiKeys: text ? texts.flatMap((l) => emojiTokens(l).map((t) => t.key)) : [],
  };
}

/**
 * G8: where the first emoji of a reply with words sits: a message of only emojis (alone), the start or the end of a
 * line with words, or inside it.
 * @param {readonly string[]} texts  the reply's text messages
 * @returns {'alone'|'start'|'end'|'inside'|null}
 */
function emojiPosition(texts) {
  for (const l of texts) {
    const m = emojiTokenRe().exec(l);
    if (!m) continue;
    if (isEmoteOnly(l)) return 'alone';
    const words = (/** @type {string} */ s) => /[\p{L}\p{N}]/u.test(s.replace(emojiTokenRe(), ' '));
    const before = words(l.slice(0, m.index));
    const after = words(l.slice(m.index + m[0].length));
    return !before ? 'start' : !after ? 'end' : 'inside';
  }
  return null;
}

/**
 * Where the first laugh of a reply sits: a message of its own, the start or the end of a line, or inside a sentence.
 * @param {readonly string[]} texts
 * @returns {'alone'|'start'|'end'|'inside'|null}
 */
function laughPosition(texts) {
  for (const l of texts) {
    const m = laughRe(true).exec(l);
    if (!m) continue;
    const words = (/** @type {string} */ s) => /[\p{L}\p{N}]/u.test(s.replace(emojiTokenRe(), ' ').replace(laughRe(true), ' '));
    const before = words(l.slice(0, m.index));
    const after = words(l.slice(m.index + m[0].length));
    return !before && !after ? 'alone' : !before ? 'start' : !after ? 'end' : 'inside';
  }
  return null;
}

/**
 * One real reply for the measure: its lines, and its ctxType and time (UTC ms) when known.
 * @typedef {{ lines: readonly string[], ctxType?: string|null, ts?: number|null }} StyleReply
 */

/**
 * @typedef {object} StyleRates
 * @property {number} n  replies measured
 * @property {number} w  their summed recency weight (the confidence of the recent rates)
 * @property {number} laugh  share of the text replies with a laugh
 * @property {number} emoji  share of the text replies with an emoji
 * @property {number} [question]  G9: share of the text replies with a « ? »
 * @property {number} multi  share of the replies of ≥ 2 messages
 * @property {number|null} lowerStart  share of the messages starting lowercase (null: no message starts with a letter)
 * @property {{ alone: number, start: number, end: number }} laughAt  where the laughs sit (inside a sentence left out)
 * @property {{ alone: number, start: number, end: number, inside: number }} emojiAt  G8: where the emojis of the replies
 *   with words sit (DEFAULT_EMOJI_AT without any)
 * @property {Record<string, { n: number, w: number, laugh: number, emoji: number, multi: number, question?: number }>} byCtx  per ctxType,
 *   shrunk toward the overall rates (CTX_PRIOR)
 * @property {Record<string, number[]>} buckets  P(XS..XL | ctxType), shrunk toward the overall distribution
 * @property {number[]} bucketsAll  P(XS..XL)
 * @property {Record<string, { w: number, p: number[] }>} partsByBucket  P(1..4 messages | bucket) and its weight
 * @property {{ key: string, p: number }[]} [emojis]  G9: the emojis of the person's recent replies with words and their
 *   shares (recency-weighted, unicode and custom; p ≥ EMOJI_REPERTOIRE_MIN)
 * @property {Record<string, number|null>} [wordsByBucket]  G8 repair 2: the mean words of the person's replies of each
 *   length bucket (recency-weighted, replies with words; null: none): the cue's target length (persona/promptBuilder.js)
 */

/**
 * G8 B: the half-life that gives the replies at least `minWeight` of summed recency weight: `halfLifeMs` itself when it
 * does, else a longer one (bisection on its log; infinite — every reply weighs 1 — when there are fewer replies than
 * that). A person who posts little has few replies in the last 90 days (3 canary persons: 12 to 21 of summed weight,
 * G7 FIX7B §2.5): their "recent" rates were the noise of a handful of replies (TRAIN: one person's lowercase starts
 * 0.23 recent against 0.63 over the years, laughs 0.01 against 0.05), while a person who posts a lot keeps the 90 days.
 * @param {readonly number[]} ages  ms before the newest reply (≥ 0), one per reply with a time
 * @param {number} halfLifeMs
 * @param {number} minWeight
 * @returns {number}
 */
function effectiveHalfLife(ages, halfLifeMs, minWeight) {
  const weight = (/** @type {number} */ hl) => ages.reduce((s, a) => s + 0.5 ** (a / hl), 0);
  if (!(minWeight > 0) || !(halfLifeMs > 0) || !Number.isFinite(halfLifeMs) || weight(halfLifeMs) >= minWeight) return halfLifeMs;
  if (ages.length <= minWeight) return Infinity;
  let lo = Math.log(halfLifeMs);
  let hi = lo + Math.log(1e6);
  if (weight(Math.exp(hi)) < minWeight) return Infinity;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (weight(Math.exp(mid)) >= minWeight) hi = mid;
    else lo = mid;
  }
  return Math.exp(hi);
}

/**
 * G8 B: summed recency weight the style rates need at least (effectiveHalfLife). Chosen on TRAIN (FIX8B §2.2, index
 * units): each person's last 60 replies predicted from the replies before them, 11 persons, mean absolute error of the
 * plain 90-day half-life → 100: lowercase start 0.158 → 0.123, length buckets (L1) 0.197 → 0.146, emoji 0.034 → 0.032,
 * multi-message 0.048 → 0.046, laugh 0.025 → 0.025; on the last train quarter (6 persons with ≥ 30 replies there, the
 * FIX7B check) unchanged. 50 and 200 do about as well; 800 or the 540-day half-life lose the casing again.
 */
const STYLE_MIN_WEIGHT = 100;

/**
 * The person's recent reply style (see the header).
 * @param {Iterable<StyleReply>} replies
 * @param {{ halfLifeMs?: number, minWeight?: number }} [o]  minWeight (G8 B): the half-life is stretched until the
 *   replies weigh this much together (STYLE_MIN_WEIGHT; 0 = the plain half-life)
 * @returns {StyleRates|null}  null without any reply
 */
function styleRates(replies, o = {}) {
  const items = [];
  for (const r of replies) {
    const f = replyStyleOf(r.lines ?? []);
    if (!f) continue;
    items.push({ f, ctxType: r.ctxType ?? null, ts: Number.isFinite(r.ts) && /** @type {number} */ (r.ts) > 0 ? /** @type {number} */ (r.ts) : null });
  }
  if (!items.length) return null;
  const newest = items.reduce((m, r) => (r.ts !== null && r.ts > m ? r.ts : m), -Infinity);
  const ages = Number.isFinite(newest) ? items.filter((r) => r.ts !== null).map((r) => Math.max(0, newest - /** @type {number} */ (r.ts))) : [];
  const hl = effectiveHalfLife(ages, o.halfLifeMs ?? STYLE_HALF_LIFE_MS, o.minWeight ?? STYLE_MIN_WEIGHT);
  const weightOf = (/** @type {number|null} */ ts) => (ts !== null && Number.isFinite(newest) && Number.isFinite(hl) && hl > 0
    ? 0.5 ** (Math.max(0, newest - ts) / hl) : 1);
  const acc = () => ({ n: 0, w: 0, wText: 0, laugh: 0, emoji: 0, question: 0, multi: 0, buckets: [0, 0, 0, 0, 0] });
  const all = acc();
  // G8 repair 2: the words of the replies of each bucket and their weight (recency-weighted sums), for wordsByBucket
  const bucketWords = [0, 0, 0, 0, 0];
  const bucketWeight = [0, 0, 0, 0, 0];
  /** @type {Map<string, ReturnType<typeof acc>>} */
  const cells = new Map();
  /** @type {Record<string, number[]>} */
  const parts = Object.fromEntries(BUCKETS.map((b) => [b, [0, 0, 0, 0]]));
  let lowerW = 0;
  let casedW = 0;
  const at = { alone: 0, start: 0, end: 0 };
  const eAt = { alone: 0, start: 0, end: 0, inside: 0 };
  /** G9: the emojis of the replies with words, recency-weighted. @type {Map<string, number>} */
  const emo = new Map();
  for (const { f, ctxType, ts } of items) {
    const w = weightOf(ts);
    const bi = BUCKETS.indexOf(bucketOf(f.words));
    for (const a of ctxType ? [all, cells.get(ctxType) ?? cells.set(ctxType, acc()).get(ctxType)] : [all]) {
      const c = /** @type {ReturnType<typeof acc>} */ (a);
      c.n++;
      c.w += w;
      if (f.multi) c.multi += w;
      if (f.text) {
        c.wText += w;
        if (f.laugh) c.laugh += w;
        if (f.emoji) c.emoji += w;
        if (f.question) c.question += w;
      }
      if (f.text || f.words > 0) c.buckets[bi] += w;
    }
    if (f.text || f.words > 0) parts[BUCKETS[bi]][f.parts - 1] += w;
    if (f.words > 0) {
      bucketWords[bi] += w * f.words;
      bucketWeight[bi] += w;
    }
    lowerW += w * f.lower;
    casedW += w * f.cased;
    if (f.laughAt && f.laughAt !== 'inside') at[f.laughAt] += w;
    if (f.emojiAt) eAt[f.emojiAt] += w;
    for (const k of f.emojiKeys ?? []) emo.set(k, (emo.get(k) ?? 0) + w);
  }
  const share = (/** @type {number} */ x, /** @type {number} */ d) => (d > 0 ? x / d : 0);
  const laugh = share(all.laugh, all.wText);
  const emoji = share(all.emoji, all.wText);
  const question = share(all.question, all.wText);
  const multi = share(all.multi, all.w);
  const bucketsAll = normalize(all.buckets);
  /** @type {StyleRates['byCtx']} */
  const byCtx = {};
  /** @type {Record<string, number[]>} */
  const buckets = {};
  for (const [k, c] of [...cells].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    byCtx[k] = {
      n: c.n,
      w: c.w,
      laugh: (c.laugh + CTX_PRIOR * laugh) / (c.wText + CTX_PRIOR),
      emoji: (c.emoji + CTX_PRIOR * emoji) / (c.wText + CTX_PRIOR),
      question: (c.question + CTX_PRIOR * question) / (c.wText + CTX_PRIOR),
      multi: (c.multi + CTX_PRIOR * multi) / (c.w + CTX_PRIOR),
    };
    buckets[k] = normalize(c.buckets.map((x, i) => x + CTX_PRIOR * bucketsAll[i]));
  }
  /** @type {StyleRates['partsByBucket']} */
  const partsByBucket = {};
  for (const b of BUCKETS) {
    const w = parts[b].reduce((s, x) => s + x, 0);
    partsByBucket[b] = { w, p: w > 0 ? parts[b].map((x) => x / w) : [] };
  }
  const atTotal = at.alone + at.start + at.end;
  const eTotal = eAt.alone + eAt.start + eAt.end + eAt.inside;
  /** @type {Record<string, number|null>} */
  const wordsByBucket = {};
  // the replies with words of each bucket (an emote or a GIF alone has 0 words and counts in XS: left out here)
  BUCKETS.forEach((b, i) => {
    wordsByBucket[b] = bucketWeight[i] > 0 ? Math.round((bucketWords[i] / bucketWeight[i]) * 10) / 10 : null;
  });
  return {
    n: all.n,
    w: all.w,
    laugh,
    emoji,
    question,
    multi,
    wordsByBucket,
    lowerStart: casedW > 0 ? lowerW / casedW : null,
    laughAt: atTotal > 0 ? { alone: at.alone / atTotal, start: at.start / atTotal, end: at.end / atTotal } : { ...DEFAULT_LAUGH_AT },
    // G9 (G9 diag P1 §3: the bot's emojis were the style card's top three, 42 % one emote for 22 % recent, never a
    // unicode one): the person's recent emoji repertoire (p ≥ EMOJI_REPERTOIRE_MIN), where the post pipeline draws a reply's emoji
    emojis: emojiRepertoire(emo),
    emojiAt: eTotal > 0
      ? { alone: eAt.alone / eTotal, start: eAt.start / eTotal, end: eAt.end / eTotal, inside: eAt.inside / eTotal }
      : { ...DEFAULT_EMOJI_AT },
    byCtx,
    buckets,
    bucketsAll,
    partsByBucket,
  };
}

/**
 * G12 (G11 REPORT §4: one persona's replies of several messages fooled the judges 0 times in 13; its share of such replies
 * was its person's overall one while its plans, shorter under the length knob, had the balance push the missing messages into
 * short replies — 5 plans of S over 2 messages in 30 DEV cases, where the person writes 2 messages in 13 % of their S
 * replies): the share of replies of ≥ 2 messages the person's replies imply at the persona's plan length. At the person's
 * own length it is their overall share (`multi`); under the length knob (`lengthShift` -1: M, L, XL → S, M, L, as
 * composer.js shiftProbsDown) the replies with words (bucketed, share f of the replies' weight: Σ partsByBucket.w / w) take
 * the shifted bucket distribution: multi − f × (Σ P(b) × m(b) − Σ P'(b) × m(b)), P the replies' recent bucket distribution
 * (`bucketsAll`), P' it shifted down, m(b) = P(≥ 2 messages | b) from `partsByBucket` (the same replies, recency-weighted;
 * a bucket without replies drops out, the others renormalized); the emote / GIF replies without words keep their share.
 * The persona's knob `multiFromReplies` gives these rates measured on the person's REPLY units only (persona/persona.js).
 * @param {Pick<StyleRates, 'bucketsAll'|'partsByBucket'|'multi'|'w'>} rates
 * @param {0|-1} [lengthShift]
 * @returns {number}
 */
function replyMultiTarget(rates, lengthShift = 0) {
  if (lengthShift !== -1) return rates.multi;
  const p = BUCKETS.map((_, i) => (Number.isFinite(rates.bucketsAll?.[i]) && rates.bucketsAll[i] > 0 ? rates.bucketsAll[i] : 0));
  const q = [p[0], p[1] + p[2], p[3], p[4], 0];
  /** Σ P(b) × m(b) / Σ P(b) over the buckets holding replies (null: none). @param {readonly number[]} probs */
  const mean = (probs) => {
    let s = 0;
    let z = 0;
    BUCKETS.forEach((b, i) => {
      const cell = rates.partsByBucket?.[b];
      if (!(probs[i] > 0) || !cell || !(cell.w > 0) || !Number.isFinite(cell.p?.[0])) return;
      s += probs[i] * Math.min(1, Math.max(0, 1 - cell.p[0]));
      z += probs[i];
    });
    return z > 0 ? s / z : null;
  };
  const own = mean(p);
  const shifted = mean(q);
  const wText = BUCKETS.reduce((s, b) => s + (rates.partsByBucket?.[b]?.w > 0 ? rates.partsByBucket[b].w : 0), 0);
  if (own === null || shifted === null || !(rates.w > 0)) return rates.multi;
  const f = Math.min(1, wText / rates.w);
  return Math.min(1, Math.max(0, rates.multi - f * (own - shifted)));
}

/** G9: the smallest share an emoji keeps in the recent repertoire. */
const EMOJI_REPERTOIRE_MIN = 0.005;

/**
 * G9: weighted emoji counts → the repertoire ({ key, p }, the most used first, p ≥ EMOJI_REPERTOIRE_MIN).
 * @param {ReadonlyMap<string, number>} counts
 * @returns {{ key: string, p: number }[]}
 */
function emojiRepertoire(counts) {
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  if (!(total > 0)) return [];
  return [...counts].map(([key, w]) => ({ key, p: Math.round((w / total) * 10_000) / 10_000 }))
    .filter((e) => e.p >= EMOJI_REPERTOIRE_MIN).sort((a, b) => b.p - a.p || (a.key < b.key ? -1 : 1));
}

/** @param {readonly number[]} xs */
function normalize(xs) {
  const s = xs.reduce((a, b) => a + (b > 0 ? b : 0), 0);
  return s > 0 ? xs.map((x) => (x > 0 ? x / s : 0)) : xs.map(() => 0);
}

/**
 * Two distributions mixed with their weights (null / empty / degenerate rows give way to the other).
 * @param {readonly number[]|null|undefined} recent @param {number} wRecent
 * @param {readonly number[]|null|undefined} prior @param {number} wPrior
 * @param {number} len
 */
function mix(recent, wRecent, prior, wPrior, len) {
  const ok = (/** @type {readonly number[]|null|undefined} */ r) => Array.isArray(r) && r.length === len && r.some((x) => x > 0);
  if (!ok(recent)) return ok(prior) ? [.../** @type {number[]} */ (prior)] : null;
  if (!ok(prior)) return normalize(/** @type {number[]} */ (recent));
  const r = normalize(/** @type {number[]} */ (recent));
  const p = normalize(/** @type {number[]} */ (prior));
  return normalize(r.map((x, i) => wRecent * x + wPrior * p[i]));
}

/** @param {number} x */
const round4 = (x) => Math.round(x * 10_000) / 10_000;

/**
 * The person's stats with the plan's distributions at the recent rates (see the header): length.byCtx (per ctxType),
 * partsByBucket and casing.lowerStart, each shrunk toward step 05's by STATS_PRIOR pseudo-replies.
 * @template {PersonStats} S
 * @param {S} stats
 * @param {StyleRates|null} rates
 * @param {{ prior?: number }} [o]
 * @returns {S}
 */
function planStats(stats, rates, o = {}) {
  if (!rates || !(rates.w > 0)) return stats;
  const K = o.prior ?? STATS_PRIOR;
  /** @type {Record<string, number[]>} */
  const byCtx = { ...stats.length.byCtx };
  for (const c of CTX_TYPES) {
    const row = mix(rates.buckets[c] ?? rates.bucketsAll, rates.w, /** @type {Record<string, number[]>} */ (stats.length.byCtx)[c], K, 5);
    if (row) byCtx[c] = row.map(round4);
  }
  /** @type {Record<string, number[]>} */
  const partsByBucket = { ...stats.partsByBucket };
  for (const b of BUCKETS) {
    const cell = rates.partsByBucket[b];
    const row = mix(cell?.p, cell?.w ?? 0, stats.partsByBucket[b], K, 4);
    if (row) partsByBucket[b] = row.map(round4);
  }
  const lowerStart = rates.lowerStart === null ? stats.casing.lowerStart
    : round4((rates.w * rates.lowerStart + K * stats.casing.lowerStart) / (rates.w + K));
  return {
    ...stats,
    length: { ...stats.length, byCtx: /** @type {PersonStats['length']['byCtx']} */ (byCtx) },
    partsByBucket: /** @type {PersonStats['partsByBucket']} */ (partsByBucket),
    casing: { ...stats.casing, lowerStart },
  };
}

// ───────────────────────────── apply ─────────────────────────────

/** A plan with the planner's optional draws (`emoteOnly` A11.1, `emoji` G7, `question` G9). @typedef {Plan & { emoteOnly?: boolean, emoji?: boolean, question?: boolean }} FormPlan */

/**
 * @typedef {object} PlanFormsOptions
 * @property {Record<string, number>} laughForms  stats.laughs.forms (the person's spellings and their shares)
 * @property {boolean} banter  loud laugh forms (ALLCAPS, elongated) only in banter, as idiolect
 * @property {Rng} rng
 * @property {readonly { key: string, p: number }[]} emojis  the person's emojis this reply can send (sendableEmojis)
 * @property {{ alone: number, start: number, end: number }|null} [laughAt]  where the person's laughs sit
 * @property {readonly RegExp[]} [blocked]  the formulas at quota (post/repetition.js formulasAtQuota): a laugh or an
 *   emoji they match is never added (step 5 would remove it again)
 * @property {boolean} [lastCall]  G7 repair 1: the claim's last persona call (the regeneration): a laugh the plan did
 *   not draw that cannot be cut is kept (`laugh-kept`) instead of rejecting the candidate (then silence)
 * @property {{ alone: number, start: number, end: number, inside: number }|null} [emojiAt]  G8: where the person's emojis
 *   sit (DEFAULT_EMOJI_AT when unknown)
 * @property {number} [parts]  G8: the messages the reply may have (1 when the shape step made one message of it; default
 *   plan.parts): a laugh or an emoji goes into a message of its own only below it
 * @property {number} [emojiRoom]  G9: the messages an emoji may take one of its own within (the claim's reserved ones; default
 *   `parts`)
 * @property {boolean} [startOk]  G8 B: a laugh may go in front of the first line (the session casing redraws the starts)
 * @property {ReadonlySet<string>|null} [names]  G8 B: folded first names (keep their capital behind a laugh put in front)
 * @property {number|null} [lowerStart]  G8: the person's lowercase-start rate, drawn for the first word of a line whose
 *   leading emoji moved (idiolect left that line's case alone: it started with an emoji)
 */

/**
 * @param {string[]} lines  the candidate after idiolect
 * @param {FormPlan} plan
 * @param {PlanFormsOptions} o
 * @returns {{ lines: string[], reject: 'laugh'|null, flags: string[] }}
 */
function applyPlanForms(lines, plan, o) {
  /** @type {string[]} */
  const flags = [];
  const hasText = (/** @type {readonly string[]} */ ls) => ls.some((l) => !isGifSlot(l));
  // an emote alone, a GIF alone: the A11.1 forms, not this rule's
  if (!hasText(lines) || isEmoteOnly(lines)) return { lines, reject: null, flags };
  const parts = o.parts ?? plan.parts ?? 1;
  const emojiAt = o.emojiAt ?? DEFAULT_EMOJI_AT;
  let out = [...lines];

  const laughs = out.some((l) => !isGifSlot(l) && laughRe(true).test(l));
  if (plan.laugh === false && laughs) {
    const cut = removePureTic(out, laughRe(true));
    // G7 repair 1: the laugh was the only words beside an emote, and the plan drew no emote alone (the pipeline would
    // reject that emote alone, and its cue would ask for words the reply had)
    const emoteLeft = cut !== null && hasText(cut) && !cut.some(isGifSlot) && isEmoteOnly(cut) && plan.emoteOnly === false;
    // nothing but the laugh: rejected, unless a drawn GIF is left to send
    if (!cut || emoteLeft || !(hasText(cut) || (plan.gifOk && cut.some(isGifSlot)))) {
      // the last call: a style draw never costs a silence (the balance makes up for it on the next replies)
      if (o.lastCall) flags.push('laugh-kept');
      else return { lines: out, reject: 'laugh', flags: emoteLeft || (cut !== null && !hasText(cut)) ? ['laugh-only'] : [] };
    } else {
      out = cut;
      flags.push('laugh-cut');
      if (!hasText(out)) return { lines: out, reject: null, flags };
    }
  } else if (plan.laugh === true && !laughs) {
    const form = drawLaugh(o.laughForms, o.banter, o.rng.fork('laugh-form').u(), o.blocked ?? []);
    if (form) {
      out = insertLaugh(out, form, parts, o.laughAt ?? DEFAULT_LAUGH_AT, o.rng.fork('laugh-at').u(), { startOk: o.startOk, names: o.names });
      flags.push('laugh-add');
    }
  }

  const keepLaughEmoji = plan.laugh === true;
  const emojis = out.some((l) => !isGifSlot(l) && emojiTokens(l).length > 0);
  if (plan.emoji === false && emojis) {
    const stripped = out
      .map((l) => (isGifSlot(l) ? l : tidy(l.replace(emojiTokenRe(), (m) => (keepLaughEmoji && LAUGH_EMOJI_RE.test(emojiKey(m)) ? m : ' ')))))
      .filter(Boolean);
    if (hasText(stripped) && stripped.join('\n') !== out.join('\n')) {
      out = stripped;
      flags.push('emoji-cut');
    }
  } else if (plan.emoji === true) {
    const pool = o.emojis.filter((e) => (plan.laugh !== false || !LAUGH_EMOJI_RE.test(emojiKey(e.key))) && !isBlocked(e.key, o.blocked ?? []));
    const key = drawWeighted(Object.fromEntries(pool.map((e) => [e.key, e.p])), o.rng.fork('emoji').u());
    // G9 (G9 diag P1 §3, P2 §2): the emoji is the one drawn from the person's recent repertoire (the model's own goes —
    // it took the style card's top three; a laughing one stays when the plan laughs), at the end of the last line or a
    // message of its own at the person's alone share — the claim's reserved messages allowing (`emojiRoom`: an emote
    // message is no part of the plan, nor of the multi-message quota)
    const room = Math.min(4, o.emojiRoom ?? parts);
    if (key) {
      const kept = emojis
        ? out.map((l) => (isGifSlot(l) ? l : tidy(l.replace(emojiTokenRe(), (m) => (keepLaughEmoji && LAUGH_EMOJI_RE.test(emojiKey(m)) ? m : ' ')))))
          .filter(Boolean)
        : out;
      if (hasText(kept)) {
        const i = lastTextIndex(kept);
        out = [...kept];
        if (out.length < room && o.rng.fork('emoji-at').u() < aloneShare(emojiAt)) out.splice(i + 1, 0, key);
        else out[i] = `${out[i]} ${key}`;
        flags.push(emojis ? 'emoji-swap' : 'emoji-add');
      }
    }
  }
  // G8: an emoji never leads a line that has words (moved, not dropped)
  const placed = placeEmojis(out, {
    at: emojiAt, parts: Math.min(4, o.emojiRoom ?? parts), u: o.rng.fork('emoji-place').u(), lowerStart: o.lowerStart ?? null, uCase: o.rng.fork('emoji-case').u(),
  });
  if (placed.moved) {
    out = placed.lines;
    flags.push('emoji-moved');
  }
  return { lines: out, reject: null, flags };
}

/**
 * G8: the share of the person's emojis that are a message of their own, among those a placement can produce (alone, or
 * at the end of a line: a start or an inside position is put at the end).
 * @param {{ alone: number, start: number, end: number, inside: number }} at
 */
function aloneShare(at) {
  const alone = Math.max(0, at.alone);
  const end = Math.max(0, at.end) + Math.max(0, at.start) + Math.max(0, at.inside);
  return alone + end > 0 ? alone / (alone + end) : 0;
}

/**
 * G8: the emoji tokens at the very start of a line, and what follows them (separators after the run trimmed).
 * @param {string} line
 * @returns {{ tokens: string[], rest: string }}
 */
function leadingEmojis(line) {
  /** @type {string[]} */
  const tokens = [];
  let i = 0;
  for (;;) {
    i += /^\s*/.exec(line.slice(i))?.[0].length ?? 0;
    const re = emojiTokenRe();
    re.lastIndex = i;
    const m = re.exec(line);
    if (!m || m.index !== i) break;
    tokens.push(m[0]);
    i += m[0].length;
  }
  return { tokens, rest: line.slice(i).replace(/^[\s,;:.!-]+/u, '') };
}

/**
 * G8 (G7 REPORT §6.3): every line with words that starts with an emoji run gets it moved — to the end of the line, or
 * into a message of its own right after it when the reply may have one more message (`parts`), drawn at the person's
 * alone / end proportions (one draw `u` for the reply). The line's new first word gets the person's case draw
 * (`lowerStart`, `uCase`; idiolect skipped a line that started with an emoji). Lines without words, GIF slots and an
 * emote alone are left as they are.
 * @param {readonly string[]} lines
 * @param {{ at?: { alone: number, start: number, end: number, inside: number }|null, parts?: number, u?: number,
 *   lowerStart?: number|null, uCase?: number }} [o]
 * @returns {{ lines: string[], moved: boolean }}
 */
function placeEmojis(lines, o = {}) {
  const parts = Math.min(4, o.parts ?? 1);
  const alone = (o.u ?? 1) < aloneShare(o.at ?? DEFAULT_EMOJI_AT);
  /** @type {string[]} */
  const out = [];
  let moved = false;
  lines.forEach((line, i) => {
    const words = !isGifSlot(line) && /[\p{L}\p{N}]/u.test(line.replace(emojiTokenRe(), ' '));
    const run = words ? leadingEmojis(line) : null;
    if (!run || !run.tokens.length || !/[\p{L}\p{N}]/u.test(run.rest.replace(emojiTokenRe(), ' '))) {
      out.push(line);
      return;
    }
    moved = true;
    let rest = tidy(run.rest);
    if (typeof o.lowerStart === 'number' && Number.isFinite(o.lowerStart)) {
      rest = caseFirst(rest, (o.uCase ?? 1) < o.lowerStart ? 'lower' : 'upper');
    }
    const emojis = run.tokens.join(' ');
    // lines still to come count toward the messages the reply may have
    if (alone && out.length + (lines.length - i) < parts) {
      out.push(rest, emojis);
    } else {
      out.push(`${rest} ${emojis}`);
    }
  });
  return { lines: moved ? out : [...lines], moved };
}

/**
 * The line with its first letter in `which` case, unless its first word is ALLCAPS (≥ 2 letters) or the line starts
 * with something other than a letter.
 * @param {string} line @param {'upper'|'lower'} which
 */
function caseFirst(line, which) {
  const word = /^\p{L}[\p{L}\p{N}'’-]*/u.exec(line)?.[0];
  if (!word) return line;
  const letters = word.replace(/[^\p{L}]/gu, '');
  if (letters.length >= 2 && letters === letters.toUpperCase()) return line;
  return (which === 'upper' ? line[0].toUpperCase() : line[0].toLowerCase()) + line.slice(1);
}

/** @param {readonly string[]} lines */
function lastTextIndex(lines) {
  for (let i = lines.length - 1; i >= 0; i--) if (!isGifSlot(lines[i])) return i;
  return -1;
}

/** @param {string} s @param {readonly RegExp[]} blocked */
function isBlocked(s, blocked) {
  // G9: tested like a tic (custom emotes masked unless the formula is written for one): a drawn emote is never refused
  // for a tic its name happens to contain (G9 diag P2 §2: `:OUAAAAH:` blocked by the tic « aaah »)
  return blocked.some((re) => ticHit(re, s));
}

/**
 * One of the person's laugh spellings, the loud ones (ALLCAPS, elongated) only in banter (idiolect's rule), never one
 * a formula at quota matches.
 * @param {Record<string, number>} forms @param {boolean} banter @param {number} u
 * @param {readonly RegExp[]} [blocked]
 * @returns {string|null}
 */
function drawLaugh(forms, banter, u, blocked = []) {
  // the emoji forms (😂) are left to the emoji rule: a word form is what a reply without one lacks
  const all = Object.fromEntries(Object.entries(forms ?? {}).filter(([f, p]) => p > 0 && /\p{L}/u.test(f) && !isBlocked(f, blocked)));
  if (!Object.keys(all).length) return null;
  // G8 B: a loud form the person laughs with as a habit is calm (idiolect.js calmForms)
  const calm = calmForms(all);
  return drawWeighted(banter || !Object.keys(calm).length ? all : calm, u);
}

/**
 * The laugh as a message of its own (when the plan leaves room for one more message) or at the end of the last line,
 * in the person's proportions (a laugh at the start of a line is put at the end: the line's casing was drawn for its
 * first word). At the end of a line a capitalized form starts lowercase ("Mdr" is how the person starts a message).
 * G8 B (`startOk`: the session casing redraws every message start afterwards, forms.js applySessionCasing): a laugh
 * the person puts in front goes in front of the first line (G8 DEV replay: one persona's laughs open 6 of its messages
 * in 100, the bot's never did); the line's old first word loses its capital (a name, an ALLCAPS word keep theirs).
 * @param {string[]} lines @param {string} form @param {number} parts @param {{ alone: number, start: number, end: number }} at
 * @param {number} u
 * @param {{ startOk?: boolean, names?: ReadonlySet<string>|null }} [o]
 */
function insertLaugh(lines, form, parts, at, u, o = {}) {
  const room = lines.length < Math.min(4, parts);
  const alone = room ? Math.max(0, at.alone) : 0;
  const start = o.startOk ? Math.max(0, at.start) : 0;
  const end = Math.max(0, at.end) + (o.startOk ? 0 : Math.max(0, at.start));
  const out = [...lines];
  const i = lastTextIndex(out);
  const total = alone + start + end;
  const first = out.findIndex((l) => !isGifSlot(l));
  if (total > 0 && u < alone / total) {
    out.splice(i + 1, 0, form);
  } else if (total > 0 && u < (alone + start) / total && first >= 0 && /^\p{L}/u.test(out[first].trim())) {
    const l = out[first].trim();
    const word = /^\p{L}[\p{L}\p{N}'’-]*/u.exec(l)?.[0] ?? '';
    const letters = word.replace(/[^\p{L}]/gu, '');
    const keep = (letters.length >= 2 && letters === letters.toUpperCase()) || Boolean(o.names?.has(word.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase()));
    out[first] = `${form} ${keep ? l : l[0].toLowerCase() + l.slice(1)}`;
  } else {
    // "Mdr" → "mdr"; "PTDR", "LoL" stay as written
    const capitalized = /^\p{Lu}[^\p{Lu}]*$/u.test(form);
    out[i] = `${out[i]} ${capitalized ? form[0].toLowerCase() + form.slice(1) : form}`;
  }
  return out;
}

/**
 * The person's emojis a reply can send (finalize resolves them): unicode, and custom `:name:` emotes of the guild cache
 * (none without a cache); the repertoire's p ≥ EMOJI_MIN_P, as idiolect keeps them.
 * @param {readonly { key: string, p: number }[]} repertoire
 * @param {{ has: (name: string) => boolean }|null|undefined} guildEmojis
 */
function sendableEmojis(repertoire, guildEmojis) {
  return repertoire.filter((e) => {
    if (!(e.p >= EMOJI_MIN_P) || !e.key.trim()) return false;
    const m = /^:([A-Za-z0-9_]{2,32}):$/.exec(e.key);
    if (!m) return emojiTokens(e.key).length === 1;
    return Boolean(guildEmojis && (guildEmojis.has(m[1]) || guildEmojis.has(e.key)));
  });
}

// ───────────────────────────── balance of the laugh / emoji draws ─────────────────────────────

/**
 * Upper bound of a balanced draw above the ctxType's rate: p ≤ 2 × rate + BALANCE_SLACK. A form the replies never
 * carry (no sendable emoji, a pipeline that cannot add it) leaves a growing deficit: without the cap every plan would
 * ask for it.
 */
const BALANCE_SLACK = 0.2;
/**
 * G9 repair 1: the question draw's balance runs up to this many times the ctxType's share (no slack): a question the
 * model did not write, or a reply the pipeline replaced, is a deficit no plan can make up.
 */
const QUESTION_BALANCE_RATIO = 1.5;
/**
 * G11: the emote-alone draw's balance runs up to this many times the ctxType's share (no slack): an emote alone to a
 * message the person seldom answers so (a question to them) stays rare.
 */
const EMOTE_BALANCE_RATIO = 2;
/**
 * G9 repair 1: a laugh or an emoji (forms the pipeline adds when the plan draws them) a whole one behind the person's
 * share is drawn with at least this probability — the deficit is made up within a reply or two, not left to chance.
 */
const CATCH_UP_P = 0.5;

/**
 * @typedef {object} FormHistory  the persona's own earlier replies with words (ReplyStyle.text), newest last
 * @property {number} n  text replies counted
 * @property {number} laugh  of which with a laugh
 * @property {number} emoji  of which with an emoji
 * @property {number} [question]  G9: of which with a question (a « ? »)
 */

/**
 * G11: the persona's earlier replies (the outputs grouped like formHistory) and how many of them are an emote alone (no
 * GIF): the emote-alone balance (balancePlanForms `emoteOnly`).
 * @param {readonly string[]|null|undefined} ownOutputs  oldest first (§6.2 text form)
 * @param {readonly number[]|null|undefined} [ownReplyParts]
 * @returns {{ replies: number, emote: number }}
 */
function emoteHistory(ownOutputs, ownReplyParts = null) {
  const outs = ownOutputs ?? [];
  const parts = ownReplyParts ?? [];
  const h = { replies: 0, emote: 0 };
  let end = outs.length;
  let k = parts.length - 1;
  while (end > 0) {
    const size = k >= 0 ? Math.max(1, Math.min(end, Math.round(parts[k--]) || 1)) : 1;
    const group = outs.slice(end - size, end).map((l) => String(l ?? '').trim()).filter(Boolean);
    end -= size;
    if (!group.length) continue;
    h.replies++;
    if (!group.some(isGifSlot) && isEmoteOnly(group)) h.emote++;
  }
  return h;
}

/**
 * The laugh / emoji counts of the persona's own earlier text replies: the outputs grouped into replies from the newest
 * end with `ownReplyParts` (messages per reply, oldest first — the multi-message quota's); an output the parts do not
 * cover (no parts, or the oldest ones when the two windows differ) counts as a reply of its own.
 * @param {readonly string[]|null|undefined} ownOutputs  oldest first (§6.2 text form)
 * @param {readonly number[]|null|undefined} [ownReplyParts]
 * @returns {FormHistory}
 */
function formHistory(ownOutputs, ownReplyParts = null) {
  const outs = ownOutputs ?? [];
  const parts = ownReplyParts ?? [];
  const h = { n: 0, laugh: 0, emoji: 0, question: 0 };
  let end = outs.length;
  let k = parts.length - 1;
  while (end > 0) {
    const size = k >= 0 ? Math.max(1, Math.min(end, Math.round(parts[k--]) || 1)) : 1;
    const f = replyStyleOf(outs.slice(end - size, end));
    end -= size;
    if (!f?.text) continue;
    h.n++;
    if (f.laugh) h.laugh++;
    if (f.emoji) h.emoji++;
    if (f.question) h.question++;
  }
  return h;
}

/** @param {number} x */
const unit = (x) => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);

/**
 * P(the form now) so that the persona's replies hold `target` (the person's overall share) like a systematic sample
 * with a random phase: after n replies with `hits` of them, the phase is uniform on the interval consistent with the
 * history, and this reply carries the form when the next `rate` (the ctxType's share) of the cumulative target crosses
 * an integer. Unbiased (n = 0 → `rate`); a history out of reach (more than one away from target × n) gives 0 or 1;
 * then capped at 2 × rate + BALANCE_SLACK (0 when the ctxType's rate is 0).
 * @param {number} rate  the ctxType's share (the planner's draw)
 * @param {number} target  the person's overall share
 * @param {number} n  earlier text replies
 * @param {number} hits  of which with the form
 * @param {number|null} [capRatio]  G9 repair 1: the cap is capRatio × rate instead (a form the pipeline cannot make)
 * @param {number|null} [catchUp]  G9 repair 1: a form the pipeline makes (a laugh, an emoji) a whole one behind the target
 *   (hits + 1 ≤ target × n) has its cap raised to at least catchUp
 */
function balancedRate(rate, target, n, hits, capRatio = null, catchUp = null) {
  const r = unit(rate);
  const t = unit(target);
  let cap = r > 0 ? Math.min(1, capRatio !== null ? capRatio * r : 2 * r + BALANCE_SLACK) : 0;
  if (!(n > 0)) return Math.min(r, cap);
  const due = t * n;
  if (r > 0 && catchUp !== null && hits + 1 <= due + 1e-9) cap = Math.max(cap, unit(catchUp));
  const lo = Math.max(0, hits - due);
  const hi = Math.min(1, hits + 1 - due);
  const p = hi - lo <= 1e-9 ? (hits > due ? 0 : 1) : Math.max(0, hi - Math.max(lo, hits + 1 - due - r)) / (hi - lo);
  return Math.min(unit(p), cap);
}

/**
 * The planner's Bernoulli(p) draw moved to Bernoulli(target): kept when it agrees, flipped with the probability that
 * makes P(true) = target (one more uniform `u`); target = p keeps the draw.
 * @param {boolean} drawn @param {number} p @param {number} target @param {number} u
 */
function coupledDraw(drawn, p, target, u) {
  const a = unit(p);
  const b = unit(target);
  if (b >= a) return drawn || (a < 1 && u < (b - a) / (1 - a));
  return drawn && a > 0 && u < b / a;
}

/**
 * @typedef {object} FormRate  one balanced form: the planner's rate for the ctxType and the person's overall share
 * @property {number} rate
 * @property {number} target
 */

/**
 * G8 B (G7 REPORT §5: replies of several messages 21.6 % generated against 32.4 % real; the model follows a 2-message
 * plan about 2 times in 3, a regeneration asks for one message, the length rule drops last messages): the multi-message
 * draw balanced like the laugh / emoji ones — the plan's P(≥ 2 messages | bucket) (`rate`), the person's share of replies
 * of ≥ 2 messages (`target`), the persona's earlier replies' message counts (`parts`, ownReplyParts). The pipeline's
 * multi-message quota (multiAllowed, 1.5 × the share) still caps it.
 * @typedef {FormRate & { partsRow: readonly number[] }} MultiRate  partsRow: P(1..4 messages | the plan's bucket)
 */

/**
 * The plan's laugh / emoji draws balanced over the persona's earlier replies (see the header). A form without a rate
 * (null: no measured share) or without a boolean draw in the plan is left as is, and so is the emoji of an emote alone.
 * G8 B: `multi` balances the plan's parts (≥ 2 or 1) over `replyParts` the same way; a plan moved to ≥ 2 draws its
 * count from partsRow's 2..4, one moved to 1 gets 1; an emote alone or a GIF plan is left as is.
 * G11: `emoteOnly` balances the plan's emote-alone draw (A11.1) over the persona's earlier replies (`history`: emoteHistory)
 * the same way — at most EMOTE_BALANCE_RATIO × the ctxType's share, never raised under a noCommit plan (an emote alone,
 * a 👍, may commit as much as a « ouais »), never with a GIF; a plan moved to an emote alone is one XS message (`xsChars`)
 * without an emoji or a question draw, one moved off it a text plan of one XS message (the planner's emote plan).
 * @template {FormPlan} P
 * @param {P} plan
 * @param {{ laugh?: FormRate|null, emoji?: FormRate|null, question?: FormRate|null, multi?: MultiRate|null,
 *   emoteOnly?: (FormRate & { history: { replies: number, emote: number }, xsChars?: number|null })|null,
 *   replyParts?: readonly number[]|null, history: FormHistory, rng: Rng }} o  G9: `question` balanced like the others
 * @returns {{ plan: P, changed: ('laugh'|'emoji'|'question'|'multi'|'emoteOnly')[] }}
 */
function balancePlanForms(plan, o) {
  /** @type {('laugh'|'emoji'|'question'|'multi'|'emoteOnly')[]} */
  const changed = [];
  /** @type {P} */
  let out = plan;
  const eo = o.emoteOnly;
  if (eo && typeof plan.emoteOnly === 'boolean' && plan.gifOk !== true) {
    const p = balancedRate(eo.rate, eo.target, eo.history.replies, eo.history.emote, EMOTE_BALANCE_RATIO);
    let next = coupledDraw(plan.emoteOnly, eo.rate, p, o.rng.fork('emoteOnly').u());
    if (next && !plan.emoteOnly && plan.noCommit) next = false;
    if (next !== plan.emoteOnly) {
      out = next
        ? { ...out, emoteOnly: true, bucket: 'XS', parts: 1, ...(typeof plan.emoji === 'boolean' ? { emoji: false } : {}), ...(typeof plan.question === 'boolean' ? { question: false } : {}), ...(Number.isFinite(eo.xsChars) ? { estChars: /** @type {number} */ (eo.xsChars) } : {}) }
        : { ...out, emoteOnly: false };
      changed.push('emoteOnly');
    }
  }
  // the laugh / emoji / question / multi draws of the plan as it now stands (an emote alone has none of them)
  if (out.emoteOnly === true && changed.includes('emoteOnly')) return { plan: out, changed };
  for (const key of /** @type {const} */ (['laugh', 'emoji', 'question'])) {
    const fr = o[key];
    const drawn = plan[key];
    if (!fr || typeof drawn !== 'boolean') continue;
    if (key === 'emoji' && out.emoteOnly === true) continue;
    // G9 repair 1 (G9 DEV check n° 1: one persona's plans asked a question 14 times in 25 for a real share of 0.14 — its
    // questions opened on a formula at quota, were regenerated or replaced by the last resort, the balance saw no « ? »
    // and asked again): the pipeline adds a laugh or an emoji the plan drew, never a question — the question's balance
    // stays within QUESTION_BALANCE_RATIO × the ctxType's share
    // G9 repair 1 (G9 DEV check n° 1: one persona's plans drew no laugh in 23 replies for 1.2 due — the cap of 2 × rate + 0.2
    // let a whole missing laugh wait 4–5 replies at p ≈ 0.3): a laugh or an emoji a whole one behind is drawn at ≥ CATCH_UP_P
    const p = key === 'question'
      ? balancedRate(fr.rate, fr.target, o.history.n, o.history[key] ?? 0, QUESTION_BALANCE_RATIO)
      : balancedRate(fr.rate, fr.target, o.history.n, o.history[key] ?? 0, null, CATCH_UP_P);
    const next = coupledDraw(drawn, fr.rate, p, o.rng.fork(key).u());
    if (next !== drawn) {
      out = { ...out, [key]: next };
      changed.push(key);
    }
  }
  const m = o.multi;
  if (m && o.replyParts && out.emoteOnly !== true && plan.gifOk !== true) {
    const parts = o.replyParts.slice(-FORMULA_WINDOW);
    const drawn = plan.parts >= 2;
    const p = balancedRate(m.rate, m.target, parts.length, parts.filter((x) => x >= 2).length);
    const next = coupledDraw(drawn, m.rate, p, o.rng.fork('multi').u());
    // G8 repair 2 (DEV replays of both G8 checks: 0 of 13 plans of 1–3 words moved to 2 messages came as 2, against 62 %
    // of the 9–20-word plans and 92 % of the longer ones): a plan of 1–3 words is never moved to several messages — the
    // deficit goes to the plans that can carry it (the person's own replies of 1–3 words are seldom several messages)
    if (next && !drawn && plan.bucket === 'XS') {
      // left as drawn
    } else if (next !== drawn) {
      const row = [0, ...m.partsRow.slice(1, 4).map((x) => (Number.isFinite(x) && x > 0 ? x : 0))];
      const w = row.reduce((s, x) => s + x, 0);
      let k = 2;
      if (w > 0) {
        let u = o.rng.fork('multi-parts').u() * w;
        for (let i = 1; i < row.length; i++) {
          u -= row[i];
          if (u < 0) {
            k = i + 1;
            break;
          }
        }
      }
      // never more than the claim reserved (the Director sends at most plan.parts + 1 messages)
      out = { ...out, parts: /** @type {1|2|3|4} */ (next ? Math.min(k, plan.parts + 1) : 1) };
      changed.push('multi');
    }
  }
  return { plan: out, changed };
}

// ───────────────────────────── length balance (G8 repair 2) ─────────────────────────────

/**
 * G8 repair 2: pseudo-replies at the person's mean length the persona's history starts with (the balance moves little
 * on the first replies).
 */
const LENGTH_PRIOR = 3;
/** G8 repair 2: the persona's last replies the length balance looks at. */
const LENGTH_WINDOW = 40;
/** G8 repair 2: the balance asks at most this many times (or this fraction of) the plan's own expected length. */
const LENGTH_MAX_RATIO = 2;

/**
 * G8 repair 2: the words of the persona's own earlier replies with words (oldest first), grouped like formHistory.
 * @param {readonly string[]|null|undefined} ownOutputs
 * @param {readonly number[]|null|undefined} [ownReplyParts]
 * @returns {number[]}
 */
function replyWords(ownOutputs, ownReplyParts = null) {
  const outs = ownOutputs ?? [];
  const parts = ownReplyParts ?? [];
  /** @type {number[]} */
  const out = [];
  let end = outs.length;
  let k = parts.length - 1;
  while (end > 0 && out.length < LENGTH_WINDOW) {
    const size = k >= 0 ? Math.max(1, Math.min(end, Math.round(parts[k--]) || 1)) : 1;
    const f = replyStyleOf(outs.slice(end - size, end));
    end -= size;
    if (f?.text && f.words > 0) out.unshift(f.words);
  }
  return out;
}

/**
 * G8 repair 2 (DEV check n° 2: the replies' mean words at 0.3 to 0.7 × the person's for 6 personas, 1.3 × for one — the
 * model writing below the plan's length, the regenerations' short reactions, and the draw of a dozen replies): the plan's
 * length bucket balanced over the persona's earlier replies, like the laugh / emoji / multi-message draws. The persona's
 * shortfall ratio ρ = (n + K) × T / (Σ words + K × T) over its last replies with words (T: the person's mean words per
 * reply, K = LENGTH_PRIOR pseudo-replies at T), within [1 / LENGTH_MAX_RATIO, LENGTH_MAX_RATIO]; the plan's bucket
 * distribution P(b) is tilted (P(b) × e^(θ × b), θ by bisection) so that its expected words become ρ × its own, and the
 * planner's draw moved to it with the least change (kept with probability min(1, P'(b) / P(b)), else drawn from the
 * excess). A persona that writes as long as the person keeps the planner's draw (ρ = 1).
 * @param {readonly number[]} probs  P(XS..XL) the planner drew from (the ctxType's, shifted by scales.length)
 * @param {readonly (number|null|undefined)[]} words  the person's mean words per bucket (styleRates.wordsByBucket)
 * @param {number} drawn  the planner's bucket index
 * @param {{ target: number, history: readonly number[], u: number, u2: number }} o  target: T; u, u2: uniforms
 * @returns {{ index: number, ratio: number }}
 */
function balancedBucket(probs, words, drawn, o) {
  const W = BUCKETS.map((_, i) => (Number.isFinite(words[i]) && /** @type {number} */ (words[i]) > 0 ? /** @type {number} */ (words[i]) : DEFAULT_BUCKET_WORDS[i]));
  const P = normalize(probs.map((x) => (Number.isFinite(x) && x > 0 ? x : 0)));
  const T = o.target;
  if (!(T > 0) || !P.some((x) => x > 0)) return { index: drawn, ratio: 1 };
  const n = o.history.length;
  const sum = o.history.reduce((s, x) => s + x, 0);
  const ratio = Math.min(LENGTH_MAX_RATIO, Math.max(1 / LENGTH_MAX_RATIO, ((n + LENGTH_PRIOR) * T) / (sum + LENGTH_PRIOR * T)));
  if (Math.abs(ratio - 1) < 0.05) return { index: drawn, ratio };
  const mean = (/** @type {number} */ th) => {
    const w = P.map((p, i) => p * Math.exp(th * i));
    const s = w.reduce((a, b) => a + b, 0);
    return w.reduce((a, x, i) => a + x * W[i], 0) / s;
  };
  const want = mean(0) * ratio;
  let lo = -6;
  let hi = 6;
  for (let k = 0; k < 50; k++) {
    const mid = (lo + hi) / 2;
    if (mean(mid) < want) lo = mid;
    else hi = mid;
  }
  const th = (lo + hi) / 2;
  const tilted = normalize(P.map((p, i) => p * Math.exp(th * i)));
  if (P[drawn] > 0 && o.u < Math.min(1, tilted[drawn] / P[drawn])) return { index: drawn, ratio };
  const excess = tilted.map((q, i) => Math.max(0, q - P[i]));
  const total = excess.reduce((a, b) => a + b, 0);
  if (!(total > 0)) return { index: drawn, ratio };
  let acc = 0;
  for (let i = 0; i < excess.length; i++) {
    acc += excess[i] / total;
    if (o.u2 < acc) return { index: i, ratio };
  }
  return { index: excess.findLastIndex((x) => x > 0), ratio };
}

/** G8 repair 2: words per bucket without the person's measure (§3 buckets' typical chat lengths). */
const DEFAULT_BUCKET_WORDS = Object.freeze([1.9, 5.8, 12.8, 27, 60]);

// ───────────────────────────── session casing (G8 B) ─────────────────────────────

/**
 * G8 B (G7 REPORT §6.4 / §4e: lowercase starts 0.34 generated against 0.76 real for one canary person, 0.26 against
 * 0.51 for another): the lowercase start of a message is a writing-session state, not an independent draw per message.
 * TRAIN, 11 persons: after a lowercase message of the same person in the same channel (≤ 3 h before), the next one
 * starts lowercase 75 to 94 % of the time; after a capital, 4 to 16 % (the marginal: 0.3 % to 83 %). Idiolect drew
 * each line at the marginal rate, and the thin-data persons' recent marginal came from a dozen replies.
 * The model: P(lowercase | k of the session's last m ≤ CASING_MEMORY own messages were lowercase), measured on TRAIN by
 * pipeline step 15 (`lexicon.casing.seq`, keys "k/m"); a session's first message at the person's start rate (the
 * plan's `casing.lowerStart`). Applied last in the candidate pipeline (`applySessionCasing`), after every cut, so that
 * no later step moves it; the session is the persona's own turns in the channel (live: what it sent; teacher-forced
 * eval: the person's real turns of the prefix).
 */
const CASING_GAP_MS = 3 * 3_600_000;
/** G8 B: own messages of the session the casing draw looks at. */
const CASING_MEMORY = 3;

/**
 * Whether a message starts lowercase: the first character is a letter with a case (step 05's `lowerStart`, the eval's
 * measure); null when it starts with anything else (an emoji, a mention, a digit, a link).
 * @param {string} text
 * @returns {boolean|null}
 */
function lowerStartOf(text) {
  const t = String(text ?? '').trim();
  const c = /^\p{L}/u.exec(t)?.[0];
  if (!c || c.toLowerCase() === c.toUpperCase()) return null;
  return c === c.toLowerCase();
}

/**
 * The state key of a session's last messages (oldest first): "k/m", k lowercase among the last m ≤ CASING_MEMORY; null
 * for an empty session (its first message).
 * @param {readonly boolean[]} history
 */
function casingKey(history) {
  const last = history.slice(-CASING_MEMORY);
  return last.length ? `${last.filter(Boolean).length}/${last.length}` : null;
}

/**
 * @typedef {object} CasingModel  G8 B: the person's session casing
 * @property {number} start  P(lowercase) of a session's first message
 * @property {Readonly<Record<string, number>>} seq  P(lowercase | casingKey) (step 15, `lexicon.casing.seq`)
 */

/**
 * P(lowercase) of the next message after `history` (a missing key: the nearest one with the same share, else start).
 * @param {CasingModel} model @param {readonly boolean[]} history
 */
function lowerProb(model, history) {
  const key = casingKey(history);
  if (key === null) return unit(model.start);
  const p = model.seq[key];
  if (Number.isFinite(p)) return unit(p);
  const last = history.at(-1);
  const near = last === undefined ? undefined : model.seq[`${last ? 1 : 0}/1`];
  return unit(Number.isFinite(near) ? /** @type {number} */ (near) : model.start);
}

/**
 * The casing flags of the session the reply continues: the persona's own messages in the channel (oldest first, with
 * their time), cut where two of them are more than CASING_GAP_MS apart, and only if the last one is within it of `now`;
 * messages without a cased first letter are left out, the last CASING_MEMORY flags kept.
 * @param {readonly { text: string, ts: number }[]} own  oldest first
 * @param {number} now
 * @returns {boolean[]}
 */
function sessionCasing(own, now) {
  /** @type {boolean[]} */
  const flags = [];
  let next = now;
  for (let i = own.length - 1; i >= 0; i--) {
    const t = own[i];
    if (!Number.isFinite(t.ts) || next - t.ts > CASING_GAP_MS || t.ts > now) break;
    next = t.ts;
    const f = lowerStartOf(t.text);
    if (f !== null) flags.unshift(f);
    if (flags.length >= CASING_MEMORY) break;
  }
  return flags;
}

/**
 * Measure (pipeline step 15): one person's chronological messages → recency-weighted counts per state key (the key of
 * the session's last messages before each one; "start" for a session's first message) and how many were lowercase.
 * @param {Iterable<{ channelId: string, ts: number, lower: boolean|null }>} msgs  chronological
 * @param {{ halfLifeMs?: number }} [o]  recency of the counts before the newest message (default step 05's 540 days)
 * @returns {Record<string, { w: number, low: number }>}
 */
function casingCounts(msgs, o = {}) {
  const items = [...msgs].filter((m) => m.lower !== null && Number.isFinite(m.ts));
  const newest = items.reduce((m, x) => Math.max(m, x.ts), -Infinity);
  const hl = o.halfLifeMs ?? 540 * 86_400_000;
  /** @type {Map<string, { ts: number, hist: boolean[] }>} */
  const sessions = new Map();
  /** @type {Record<string, { w: number, low: number }>} */
  const out = {};
  for (const m of items) {
    const s = sessions.get(m.channelId);
    const live = s && m.ts - s.ts <= CASING_GAP_MS;
    const key = live ? /** @type {string} */ (casingKey(/** @type {{ hist: boolean[] }} */ (s).hist)) : 'start';
    const w = Number.isFinite(hl) && hl > 0 ? 0.5 ** (Math.max(0, newest - m.ts) / hl) : 1;
    const c = out[key] ?? (out[key] = { w: 0, low: 0 });
    c.w += w;
    if (m.lower) c.low += w;
    if (live) {
      const ss = /** @type {{ ts: number, hist: boolean[] }} */ (s);
      ss.hist.push(/** @type {boolean} */ (m.lower));
      if (ss.hist.length > CASING_MEMORY) ss.hist.shift();
      ss.ts = m.ts;
    } else {
      sessions.set(m.channelId, { ts: m.ts, hist: [/** @type {boolean} */ (m.lower)] });
    }
  }
  return out;
}

/** Pseudo-messages of the pooled table added to each of a person's cells (casingTable). */
const CASING_PRIOR = 20;

/**
 * A person's P(lowercase | key) from their counts, each cell shrunk toward the pooled persons' cell (CASING_PRIOR
 * pseudo-messages); `start` the same way.
 * @param {Record<string, { w: number, low: number }>} counts
 * @param {Record<string, { w: number, low: number }>} pooled
 * @returns {{ start: number, seq: Record<string, number> }}
 */
function casingTable(counts, pooled) {
  const p = (/** @type {string} */ k) => {
    const c = counts[k] ?? { w: 0, low: 0 };
    const q = pooled[k] && pooled[k].w > 0 ? pooled[k].low / pooled[k].w : 0.5;
    return Math.round(((c.low + CASING_PRIOR * q) / (c.w + CASING_PRIOR)) * 10_000) / 10_000;
  };
  /** @type {Record<string, number>} */
  const seq = {};
  for (let m = 1; m <= CASING_MEMORY; m++) for (let k = 0; k <= m; k++) seq[`${k}/${m}`] = p(`${k}/${m}`);
  return { start: p('start'), seq };
}

/**
 * G8 B: the candidate's message starts set by the session casing model (see CASING_GAP_MS): each text line whose first
 * word is a cased letter word (not ALLCAPS, not a link) gets lowercase with lowerProb(model, the session so far) — its
 * earlier lines included —, a capital otherwise. Lines that start otherwise (emoji, mention, digit, GIF) are left as
 * they are; an ALLCAPS start counts as a capital in the session.
 * @param {readonly string[]} lines
 * @param {{ model: CasingModel, history?: readonly boolean[] }} casing
 * @param {Rng} rng
 * @returns {string[]}
 */
function applySessionCasing(lines, casing, rng) {
  const hist = [...(casing.history ?? [])];
  return lines.map((line, i) => {
    if (isGifSlot(line) || /^\s*(?:https?:\/\/|www\.)/i.test(line)) return line;
    const flag = lowerStartOf(line);
    if (flag === null) return line;
    const word = /^\s*(\p{L}[\p{L}\p{N}'’-]*)/u.exec(line)?.[1] ?? '';
    const letters = word.replace(/[^\p{L}]/gu, '');
    if (letters.length >= 2 && letters === letters.toUpperCase()) {
      hist.push(false);
      return line;
    }
    const lower = rng.fork('line', i).u() < lowerProb(casing.model, hist);
    hist.push(lower);
    return caseFirst(line.trimStart(), lower ? 'lower' : 'upper');
  });
}

// ───────────────────────────── multi-message quota ─────────────────────────────

/**
 * One more reply of ≥ 2 messages stays within floor(1.5 × rate × (N + 1)) over the N known own replies (≤ 500, no
 * minimum of one; G8 repair 1: the formula quota's first use, or within the bound with MULTI_PRIOR pseudo-replies at the
 * rate). Unknown history or rate: no quota.
 * @param {readonly number[]|null|undefined} ownReplyParts  messages of each earlier own reply, oldest first
 * @param {number|null|undefined} rate  the person's share of replies of ≥ 2 messages
 */
function multiAllowed(ownReplyParts, rate) {
  if (!ownReplyParts || typeof rate !== 'number' || !Number.isFinite(rate)) return true;
  const win = ownReplyParts.slice(-FORMULA_WINDOW);
  const used = win.filter((p) => p >= 2).length;
  if (used + 1 <= formulaAllowance(rate, win.length + 1)) return true;
  // G8 repair 1 (DEV check n° 1: 8 of 53 plans of several messages joined into one at a run's first replies, the
  // quota not yet open; the plan draws at the person's rate and the balance holds it there, the quota only caps an
  // over-use): MULTI_PRIOR pseudo-replies at the person's rate — the long-run bound stays 1.5 ×
  const r = Math.max(0, rate);
  return used + 1 + MULTI_PRIOR * r <= TIC_RATIO_MAX * r * (win.length + 1 + MULTI_PRIOR) + 1e-9;
}

/**
 * G11 (G10 REPORT §3: one persona's replies of several messages at 0.14 for 0.37 real, 20 planned for 5 sent; G10 DEV
 * replay of 254 cases: 52 replies of several messages sent for 78 at the persons' TRAIN shares — the model writes one line
 * for a third of the plans of several messages, the pipeline drops a message of four in ten of the others (a formula's
 * message, a long continuation joined, the length, an echo), the regeneration asks for one): whether the persona's replies of
 * ≥ 2 messages are a whole reply behind the person's share over its known replies (rate × n − used ≥ 1). Then the pipeline
 * keeps the messages the model wrote and splits one line at a natural boundary even under a plan of one message
 * (post/pipeline.js `multi-catchup`) until the share is caught up. Unknown history or rate: false.
 * @param {readonly number[]|null|undefined} ownReplyParts  messages of each earlier own reply, oldest first
 * @param {number|null|undefined} rate  the person's share of replies of ≥ 2 messages (TRAIN, realRates.multi)
 */
function multiBehind(ownReplyParts, rate) {
  if (!ownReplyParts?.length || typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) return false;
  const win = ownReplyParts.slice(-FORMULA_WINDOW);
  const used = win.filter((p) => p >= 2).length;
  return used + 1 <= Math.min(1, rate) * win.length + 1e-9;
}

/**
 * G8 repair 1: pseudo-replies at the person's multi-message rate the quota starts with (as post/echo.js ECHO_PRIOR): a
 * person at ≥ 25 % may send a reply of several messages from the first one, and over K replies the share stays within
 * 1.5 × the rate + 0.5 × MULTI_PRIOR × the rate / K.
 * G8 repair 2 (DEV check n° 2: an 11 % person's first plans of 2 messages joined into one by the quota, 0 of 10 replies
 * of several messages for 1.1 expected): 10 (was 5) — 11 %: the 3rd reply may be one (was the 5th); 5 %: the 10th
 * (was the 12th).
 */
const MULTI_PRIOR = 10;

// ───────────────────────────── continuation messages (G9) ─────────────────────────────

/**
 * G9 (G8 REPORT §5.1 / §7: « des chutes trop construites, souvent sur plusieurs lignes » — every judge; replies of 2
 * messages fooled at 0.14, of 3 or more at 0.05, one message at 0.25; G9 diags: the model splits a setup and its
 * punchline): a message after the first is a continuation, as long as the person's own continuations at most. TRAIN, 11
 * persons' replies of ≥ 2 messages (G9 FIX9A): a continuation has 4–5 words at the median, 8–13 at the 90th percentile.
 * The quantile of the person's continuation messages a continuation may reach (continuationLimit).
 */
const CONTINUATION_Q = 0.9;
/** G9: the continuation limit without the person's measure (the 11 persons' 90th percentiles: 8 to 13). */
const DEFAULT_CONTINUATION_MAX = 11;

/**
 * G9: the words a continuation message of the person may have (CONTINUATION_Q of their messages after the first, in
 * their replies of ≥ 2 messages with words; emote-alone and GIF messages left out); null with fewer than 30 of them.
 * @param {Iterable<{ lines: readonly string[] }>} replies
 * @returns {number|null}
 */
function continuationLimit(replies) {
  /** @type {number[]} */
  const words = [];
  for (const r of replies) {
    const texts = (r.lines ?? []).map((l) => String(l ?? '').trim()).filter((l) => l && !isGifSlot(l) && !isEmoteOnly(l));
    for (const l of texts.slice(1)) words.push(countWords(l));
  }
  if (words.length < 30) return null;
  words.sort((a, b) => a - b);
  return words[Math.min(words.length - 1, Math.floor(CONTINUATION_Q * words.length))];
}

/**
 * G10: how a person writes two sentences in one message (stats.joins, pipeline step 05 on TRAIN: among their messages of
 * ≥ 6 words, the share with a sentence mark inside — « . », « ! », « ? », « … » before a letter —, the share with a comma
 * inside, and P(a capital after such a mark)).
 * @typedef {object} JoinSep
 * @property {'.'|','|null} mark  the separator a joined continuation takes; null: the person has none (the continuation
 *   is cut instead)
 * @property {boolean} upper  a capital after a period
 */

/** G10: the share of the person's long messages with the mark inside from which the mark is theirs. */
const JOIN_SEP_MIN = 0.05;

/**
 * G10: the person's separator of two sentences in one message (JoinSep) from step 05's `stats.joins`: a period when ≥
 * JOIN_SEP_MIN of their long messages hold one inside (a person who separates sentences with periods), else a comma at
 * that share (the chat's comma splice), else none; null without the stats.
 * @param {{ period?: number, comma?: number, upper?: number }|null|undefined} joins
 * @returns {JoinSep|null}
 */
function joinSepOf(joins) {
  if (!joins) return null;
  const period = Number(joins.period) || 0;
  const comma = Number(joins.comma) || 0;
  /** @type {JoinSep['mark']} */
  const mark = period >= JOIN_SEP_MIN ? '.' : comma >= JOIN_SEP_MIN ? ',' : null;
  return { mark, upper: (Number.isFinite(joins.upper) ? Number(joins.upper) : 0.9) >= 0.5 };
}

/** G10: a message that already ends on a separator: a sentence mark, a comma / colon, an emoji or an emote, a laugh. */
const SEP_END_RE = /(?:[.!?…,;:]|\p{Extended_Pictographic}️?|<a?:\w{2,32}:\d+>|:\w{2,32}:)\s*$/u;

/**
 * G10: `b`'s first letter in the case a separator asks for (`which`), unless its first word is ALLCAPS (≥ 2 letters), a
 * name of `names` (folded) or « I »; a line not opening on a letter is left as is.
 * @param {string} b @param {'upper'|'lower'|null} which @param {ReadonlySet<string>|null} [names]
 */
function caseAfterSep(b, which, names = null) {
  if (!which) return b;
  const word = /^\p{L}[\p{L}\p{N}'’-]*/u.exec(b)?.[0];
  if (!word) return b;
  const letters = word.replace(/[^\p{L}]/gu, '');
  const folded = word.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
  if ((letters.length >= 2 && letters === letters.toUpperCase()) || word === 'I' || names?.has(folded)) return b;
  return (which === 'upper' ? b[0].toUpperCase() : b[0].toLowerCase()) + b.slice(1);
}

/**
 * G10: `a` and `b` as one message with the person's separator between them: `a` already ends on one (SEP_END_RE: a mark,
 * an emoji, a laugh) → a space; else the person's mark (JoinSep) — after a period `b`'s first letter takes the person's
 * case after a period, after a comma, a colon, an emoji or a laugh a lowercase. null when `a` has no separator and the
 * person has none (no gluing: cont-join never glues two sentences without the person's separator).
 * @param {string} a @param {string} b @param {JoinSep|null|undefined} sep @param {ReadonlySet<string>|null} [names]
 * @returns {string|null}
 */
function joinWithSep(a, b, sep, names = null) {
  const x = a.trim();
  const y = b.trim();
  const lastTok = x.split(/\s+/).pop() ?? '';
  const periodCase = sep ? (sep.upper ? 'upper' : 'lower') : null;
  if (/[.!?…]\s*$/u.test(x)) return `${x} ${caseAfterSep(y, periodCase, names)}`;
  if (SEP_END_RE.test(x) || laughRe(true).test(lastTok)) return `${x} ${caseAfterSep(y, 'lower', names)}`;
  if (!sep?.mark) return null;
  return `${x.replace(/[\s,;:–—-]+$/u, '')}${sep.mark} ${caseAfterSep(y, sep.mark === '.' ? periodCase : 'lower', names)}`;
}

/**
 * G10 review (G9 REPORT §2 « phrases collées », the other path: shape.js joinText / fitParts, when a plan of one message
 * or the person's multi-message quota makes two lines one — G10 DEV replay: 4 replies of 253 glued that way, against 1
 * by cont-join after FIX10A): how two of the person's messages become one — joinWithSep with the person's separator; for
 * a person without one (who writes no two sentences in one message), a lowercase run-on rather than a capital in the
 * middle of a line (a name, an ALLCAPS word keep theirs).
 * @param {JoinSep|null} sep  joinSepOf of the person's stats.joins
 * @param {ReadonlySet<string>|null} [names]  folded first names
 * @returns {(a: string, b: string) => string}
 */
function joinForPerson(sep, names = null) {
  return (a, b) => joinWithSep(a, b, sep, names) ?? `${a.trim()} ${caseAfterSep(b.trim(), 'lower', names)}`;
}

/**
 * G9: a message after the first longer than the person's continuations (`max` words) is joined back to the message before
 * it (the setup and its punchline become one message: G6, one-line replies fooled 3 × more than the multi-line ones);
 * GIF slots and emote-alone messages are left as they are.
 * G10 (G9 REPORT §2: the 18 joined replies glued two sentences without any punctuation and fooled the judges at 0.03): the
 * join takes the person's separator (joinWithSep, `sep` = JoinSep); a person without one has the long continuation CUT
 * instead (`cut`), when the messages left still hold ≥ 2 words — else it stays a message of its own (`kept`).
 * @param {readonly string[]} lines
 * @param {number|null|undefined} max  continuationLimit (DEFAULT_CONTINUATION_MAX when unknown)
 * G10 review (A10.4 f): under a noCommit plan the pipeline passes `guard` (repetition.js holdsCommitGuard): a continuation
 * that holds a negation, a hedge, a condition, a contrast or a question is never cut (« ouais grave » + « mais seulement si
 * j'ai fini avant » must not become « ouais grave »): it stays a message of its own (`kept`).
 * @param {JoinSep|null} [sep]  the person's separator (joinSepOf); null / absent: none
 * @param {ReadonlySet<string>|null} [names]  folded first names (their capital stays after a separator)
 * @param {((line: string) => boolean)|null} [guard]  a continuation it holds for is kept rather than cut
 * @returns {{ lines: string[], joined: number, cut: number, kept: number }}
 */
function joinLongContinuations(lines, max, sep = null, names = null, guard = null) {
  const limit = typeof max === 'number' && Number.isFinite(max) && max > 0 ? max : DEFAULT_CONTINUATION_MAX;
  /** @type {string[]} */
  const out = [];
  let joined = 0;
  let cut = 0;
  let kept = 0;
  let prevText = -1;
  const isText = (/** @type {string} */ l) => !isGifSlot(l) && !isEmoteOnly(l);
  lines.forEach((l, i) => {
    const text = isText(l);
    if (text && prevText >= 0 && countWords(l) > limit) {
      const glued = joinWithSep(out[prevText], l, sep, names);
      if (glued !== null) {
        out[prevText] = glued;
        joined++;
        return;
      }
      // no separator: the continuation goes when the rest of the reply still says something
      const left = [...out, ...lines.slice(i + 1)].filter(isText).reduce((s, x) => s + countWords(x), 0);
      if (left >= 2 && !guard?.(l)) {
        cut++;
        return;
      }
      kept++;
    }
    out.push(l);
    if (text) prevText = out.length - 1;
  });
  return { lines: out, joined, cut, kept };
}

/**
 * G9: whether every message after the first text message stays within the continuation limit (fillParts' accept).
 * @param {readonly string[]} lines @param {number|null|undefined} max
 */
function continuationsFit(lines, max) {
  const limit = typeof max === 'number' && Number.isFinite(max) && max > 0 ? max : DEFAULT_CONTINUATION_MAX;
  let seen = false;
  for (const l of lines) {
    if (isGifSlot(l) || isEmoteOnly(l)) continue;
    if (seen && countWords(l) > limit) return false;
    seen = true;
  }
  return true;
}

module.exports = {
  replyStyleOf, laughPosition, emojiPosition, styleRates, replyMultiTarget, planStats, applyPlanForms, drawLaugh, insertLaugh, sendableEmojis,
  multiAllowed, multiBehind, formHistory, emoteHistory, balancedRate, coupledDraw, balancePlanForms, placeEmojis, aloneShare, effectiveHalfLife,
  EMOTE_BALANCE_RATIO,
  replyWords, balancedBucket, LENGTH_PRIOR, LENGTH_WINDOW, LENGTH_MAX_RATIO, DEFAULT_BUCKET_WORDS,
  lowerStartOf, casingKey, lowerProb, sessionCasing, casingCounts, casingTable, applySessionCasing,
  STYLE_HALF_LIFE_DAYS, STYLE_HALF_LIFE_MS, STYLE_MIN_WEIGHT, CTX_PRIOR, STATS_PRIOR, DEFAULT_LAUGH_AT, DEFAULT_EMOJI_AT,
  BALANCE_SLACK, QUESTION_BALANCE_RATIO, CATCH_UP_P, CASING_GAP_MS, CASING_MEMORY, CASING_PRIOR, MULTI_PRIOR,
  continuationLimit, joinLongContinuations, continuationsFit, CONTINUATION_Q, DEFAULT_CONTINUATION_MAX,
  joinSepOf, joinWithSep, JOIN_SEP_MIN, joinForPerson,
};

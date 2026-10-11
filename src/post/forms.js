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
 */

const { countWords, bucketOf, isGifSlot, isEmoteOnly, emojiTokenRe, emojiTokens, emojiKey, drawWeighted, tidy, BUCKETS } = require('./text');
const { laughRe, isLoudForm, EMOJI_MIN_P, LAUGH_EMOJI_SRC } = require('./idiolect');
const { removePureTic, formulaAllowance, FORMULA_WINDOW } = require('./repetition');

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
 * @property {number} parts  messages, 1–4 (GIF slots count: they are messages)
 * @property {boolean} multi  ≥ 2 messages
 * @property {number} words
 * @property {number} lower  messages starting with a lowercase letter
 * @property {number} cased  messages starting with a letter that has a case
 * @property {'alone'|'start'|'end'|'inside'|null} laughAt  where its first laugh sits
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
    emoji: text && texts.some((l) => emojiTokens(l).length > 0),
    parts: Math.min(4, kept.length),
    multi: kept.length >= 2,
    words: texts.reduce((s, l) => s + countWords(l), 0),
    lower,
    cased,
    laughAt: text ? laughPosition(texts) : null,
  };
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
 * @property {number} multi  share of the replies of ≥ 2 messages
 * @property {number|null} lowerStart  share of the messages starting lowercase (null: no message starts with a letter)
 * @property {{ alone: number, start: number, end: number }} laughAt  where the laughs sit (inside a sentence left out)
 * @property {Record<string, { n: number, w: number, laugh: number, emoji: number, multi: number }>} byCtx  per ctxType,
 *   shrunk toward the overall rates (CTX_PRIOR)
 * @property {Record<string, number[]>} buckets  P(XS..XL | ctxType), shrunk toward the overall distribution
 * @property {number[]} bucketsAll  P(XS..XL)
 * @property {Record<string, { w: number, p: number[] }>} partsByBucket  P(1..4 messages | bucket) and its weight
 */

/**
 * The person's recent reply style (see the header).
 * @param {Iterable<StyleReply>} replies
 * @param {{ halfLifeMs?: number }} [o]
 * @returns {StyleRates|null}  null without any reply
 */
function styleRates(replies, o = {}) {
  const hl = o.halfLifeMs ?? STYLE_HALF_LIFE_MS;
  const items = [];
  for (const r of replies) {
    const f = replyStyleOf(r.lines ?? []);
    if (!f) continue;
    items.push({ f, ctxType: r.ctxType ?? null, ts: Number.isFinite(r.ts) && /** @type {number} */ (r.ts) > 0 ? /** @type {number} */ (r.ts) : null });
  }
  if (!items.length) return null;
  const newest = items.reduce((m, r) => (r.ts !== null && r.ts > m ? r.ts : m), -Infinity);
  const weightOf = (/** @type {number|null} */ ts) => (ts !== null && Number.isFinite(newest) && Number.isFinite(hl) && hl > 0
    ? 0.5 ** (Math.max(0, newest - ts) / hl) : 1);
  const acc = () => ({ n: 0, w: 0, wText: 0, laugh: 0, emoji: 0, multi: 0, buckets: [0, 0, 0, 0, 0] });
  const all = acc();
  /** @type {Map<string, ReturnType<typeof acc>>} */
  const cells = new Map();
  /** @type {Record<string, number[]>} */
  const parts = Object.fromEntries(BUCKETS.map((b) => [b, [0, 0, 0, 0]]));
  let lowerW = 0;
  let casedW = 0;
  const at = { alone: 0, start: 0, end: 0 };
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
      }
      if (f.text || f.words > 0) c.buckets[bi] += w;
    }
    if (f.text || f.words > 0) parts[BUCKETS[bi]][f.parts - 1] += w;
    lowerW += w * f.lower;
    casedW += w * f.cased;
    if (f.laughAt && f.laughAt !== 'inside') at[f.laughAt] += w;
  }
  const share = (/** @type {number} */ x, /** @type {number} */ d) => (d > 0 ? x / d : 0);
  const laugh = share(all.laugh, all.wText);
  const emoji = share(all.emoji, all.wText);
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
  return {
    n: all.n,
    w: all.w,
    laugh,
    emoji,
    multi,
    lowerStart: casedW > 0 ? lowerW / casedW : null,
    laughAt: atTotal > 0 ? { alone: at.alone / atTotal, start: at.start / atTotal, end: at.end / atTotal } : { ...DEFAULT_LAUGH_AT },
    byCtx,
    buckets,
    bucketsAll,
    partsByBucket,
  };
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

/** A plan with the planner's optional draws (`emoteOnly` A11.1, `emoji` G7). @typedef {Plan & { emoteOnly?: boolean, emoji?: boolean }} FormPlan */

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
      out = insertLaugh(out, form, plan.parts ?? 1, o.laughAt ?? DEFAULT_LAUGH_AT, o.rng.fork('laugh-at').u());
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
  } else if (plan.emoji === true && !emojis) {
    const pool = o.emojis.filter((e) => (plan.laugh !== false || !LAUGH_EMOJI_RE.test(emojiKey(e.key))) && !isBlocked(e.key, o.blocked ?? []));
    const key = drawWeighted(Object.fromEntries(pool.map((e) => [e.key, e.p])), o.rng.fork('emoji').u());
    if (key) {
      const i = lastTextIndex(out);
      out[i] = `${out[i]} ${key}`;
      flags.push('emoji-add');
    }
  }
  return { lines: out, reject: null, flags };
}

/** @param {readonly string[]} lines */
function lastTextIndex(lines) {
  for (let i = lines.length - 1; i >= 0; i--) if (!isGifSlot(lines[i])) return i;
  return -1;
}

/** @param {string} s @param {readonly RegExp[]} blocked */
function isBlocked(s, blocked) {
  return blocked.some((re) => {
    re.lastIndex = 0;
    const hit = re.test(s);
    re.lastIndex = 0;
    return hit;
  });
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
  const calm = Object.fromEntries(Object.entries(all).filter(([f]) => !isLoudForm(f)));
  return drawWeighted(banter || !Object.keys(calm).length ? all : calm, u);
}

/**
 * The laugh as a message of its own (when the plan leaves room for one more message) or at the end of the last line,
 * in the person's proportions (a laugh at the start of a line is put at the end: the line's casing was drawn for its
 * first word). At the end of a line a capitalized form starts lowercase ("Mdr" is how the person starts a message).
 * @param {string[]} lines @param {string} form @param {number} parts @param {{ alone: number, start: number, end: number }} at
 * @param {number} u
 */
function insertLaugh(lines, form, parts, at, u) {
  const room = lines.length < Math.min(4, parts);
  const alone = room ? Math.max(0, at.alone) : 0;
  const end = Math.max(0, at.end) + Math.max(0, at.start);
  const out = [...lines];
  const i = lastTextIndex(out);
  if (alone + end > 0 && u < alone / (alone + end)) {
    out.splice(i + 1, 0, form);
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
 * @typedef {object} FormHistory  the persona's own earlier replies with words (ReplyStyle.text), newest last
 * @property {number} n  text replies counted
 * @property {number} laugh  of which with a laugh
 * @property {number} emoji  of which with an emoji
 */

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
  const h = { n: 0, laugh: 0, emoji: 0 };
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
 */
function balancedRate(rate, target, n, hits) {
  const r = unit(rate);
  const t = unit(target);
  const cap = r > 0 ? Math.min(1, 2 * r + BALANCE_SLACK) : 0;
  if (!(n > 0)) return Math.min(r, cap);
  const due = t * n;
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
 * The plan's laugh / emoji draws balanced over the persona's earlier replies (see the header). A form without a rate
 * (null: no measured share) or without a boolean draw in the plan is left as is, and so is the emoji of an emote alone.
 * @template {FormPlan} P
 * @param {P} plan
 * @param {{ laugh?: FormRate|null, emoji?: FormRate|null, history: FormHistory, rng: Rng }} o
 * @returns {{ plan: P, changed: ('laugh'|'emoji')[] }}
 */
function balancePlanForms(plan, o) {
  /** @type {('laugh'|'emoji')[]} */
  const changed = [];
  /** @type {P} */
  let out = plan;
  for (const key of /** @type {const} */ (['laugh', 'emoji'])) {
    const fr = o[key];
    const drawn = plan[key];
    if (!fr || typeof drawn !== 'boolean') continue;
    if (key === 'emoji' && plan.emoteOnly === true) continue;
    const p = balancedRate(fr.rate, fr.target, o.history.n, o.history[key]);
    const next = coupledDraw(drawn, fr.rate, p, o.rng.fork(key).u());
    if (next !== drawn) {
      out = { ...out, [key]: next };
      changed.push(key);
    }
  }
  return { plan: out, changed };
}

// ───────────────────────────── multi-message quota ─────────────────────────────

/**
 * One more reply of ≥ 2 messages stays within floor(1.5 × rate × (N + 1)) over the N known own replies (≤ 500, no
 * minimum of one). Unknown history or rate: no quota.
 * @param {readonly number[]|null|undefined} ownReplyParts  messages of each earlier own reply, oldest first
 * @param {number|null|undefined} rate  the person's share of replies of ≥ 2 messages
 */
function multiAllowed(ownReplyParts, rate) {
  if (!ownReplyParts || typeof rate !== 'number' || !Number.isFinite(rate)) return true;
  const win = ownReplyParts.slice(-FORMULA_WINDOW);
  const used = win.filter((p) => p >= 2).length;
  return used + 1 <= formulaAllowance(rate, win.length + 1);
}

module.exports = {
  replyStyleOf, laughPosition, styleRates, planStats, applyPlanForms, drawLaugh, insertLaugh, sendableEmojis, multiAllowed,
  formHistory, balancedRate, coupledDraw, balancePlanForms,
  STYLE_HALF_LIFE_DAYS, STYLE_HALF_LIFE_MS, CTX_PRIOR, STATS_PRIOR, DEFAULT_LAUGH_AT, BALANCE_SLACK,
};

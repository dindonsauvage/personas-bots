'use strict';
/**
 * Planner (SPEC §13.1): the live length cue, sampled from the person's own distributions.
 *
 *   bucket  ~ stats.length.byCtx[ctxType], shifted by scales.length (probs × length^(idx−2), renormalized)
 *   parts   ~ stats.partsByBucket[bucket]
 *           (G7: PersonaRuntime moves length.byCtx and partsByBucket to the person's recent replies, post/forms.js)
 *   laugh   ~ Bernoulli(replyForms.byCtx[ctxType].laugh), the person's share of text replies with a laugh (G7: the post
 *           pipeline cuts a laugh the plan did not draw and adds one it drew, post/forms.js); without it
 *           laughs.rate × (banter ? 2 : 1)
 *   emoji   ~ Bernoulli(replyForms.byCtx[ctxType].emoji) unless emoteOnly (G7, own fork): same enforcement; absent
 *           without a measured rate
 *   gifOk   ~ Bernoulli(replyForms.byCtx[ctxType].gif)   the person's rate of replies with a GIF in this ctxType
 *           (PersonaRuntime, the index units); without it rates.gif × (media ? 2 : 1). true → the cue asks for a GIF
 *           and the selection prefers one; false → a GIF is dropped
 *   emoteOnly ~ Bernoulli(replyForms.byCtx[ctxType].emoteOnly, else rates.emoteOnly)  A11.1, only when the rate is
 *           known, never with gifOk; true → the cue asks for an emote alone and the selection prefers one; false →
 *           the post pipeline rejects an emote alone
 *   noCommit = scene.realWorld && twin ≠ HERE
 *   then mode.plannerAdjust(plan, ctx)
 * Every draw comes from its own fork of the given rng, so adding a draw never shifts the others.
 */
const { reasonText } = require('./promptBuilder');

/** @typedef {import('../types').PersonStats} PersonStats */
/** @typedef {import('../types').Plan} Plan */
/** @typedef {import('../types').Bucket} Bucket */
/** @typedef {import('../types').CtxType} CtxType */
/** @typedef {import('../types').TwinState} TwinState */
/** @typedef {import('../types').Scene} Scene */
/** @typedef {import('../types').Addressing} Addressing */
/** @typedef {import('../types').Mode} Mode */
/** @typedef {import('../types').ModeContext} ModeContext */
/** @typedef {import('../types').Rng} Rng */
/** The plan with the A11.1 `emoteOnly` and G7 `emoji` draws (both in src/types.js Plan). @typedef {Plan} PlanA11 */
/**
 * `stats.replyForms` (PersonaRuntime, to move into src/types.js PersonStats): the person's real rates of an emote
 * alone and of a reply with a GIF (A11.1), and, since G7, of a text reply with a laugh and with an emoji (post/forms.js
 * styleRates), overall and per ctxType.
 * G9: and of text replies with a question (a « ? »).
 * @typedef {{ emoteOnly: number, gif: number, laugh?: number, emoji?: number, question?: number,
 *   byCtx?: Record<string, { n?: number, emoteOnly?: number, gif?: number, laugh?: number, emoji?: number, question?: number }> }} ReplyForms
 */

/** @type {readonly Bucket[]} */
const BUCKETS = Object.freeze(['XS', 'S', 'M', 'L', 'XL']);
/** Used when the stats have no usable row for the context. */
const FALLBACK_BUCKET_PROBS = Object.freeze([0.3, 0.35, 0.25, 0.08, 0.02]);
const FALLBACK_PARTS_PROBS = Object.freeze([0.7, 0.2, 0.08, 0.02]);
/** estChars without stats (typical chat lengths per bucket). @type {Readonly<Record<Bucket, number>>} */
const DEFAULT_EST_CHARS = Object.freeze({ XS: 8, S: 28, M: 70, L: 160, XL: 320 });

/**
 * Index drawn from non-negative weights (null when none is positive).
 * @param {readonly number[]} w
 * @param {number} u
 */
function drawIndex(w, u) {
  const total = w.reduce((s, x) => s + (x > 0 ? x : 0), 0);
  if (!(total > 0)) return null;
  let acc = 0;
  for (let i = 0; i < w.length; i++) {
    if (!(w[i] > 0)) continue;
    acc += w[i] / total;
    if (u < acc) return i;
  }
  for (let i = w.length - 1; i >= 0; i--) if (w[i] > 0) return i;
  return null;
}

/**
 * §13.1 shift: P(bucket i) × length^(i − 2), renormalized (length > 1 favours longer replies).
 * @param {readonly number[]} probs P(XS..XL)
 * @param {number} length scales.length
 * @returns {number[]}
 */
function shiftBuckets(probs, length) {
  const l = length > 0 && Number.isFinite(length) ? length : 1;
  const w = probs.map((p, i) => Math.max(0, p) * l ** (i - 2));
  const s = w.reduce((a, b) => a + b, 0);
  return s > 0 ? w.map((x) => x / s) : [...FALLBACK_BUCKET_PROBS];
}

/** @param {PersonStats|null} stats @param {CtxType} ctxType */
function bucketProbs(stats, ctxType) {
  const byCtx = stats?.length?.byCtx ?? /** @type {Record<string, number[]>} */ ({});
  for (const c of [ctxType, 'statement']) {
    const row = byCtx[/** @type {CtxType} */ (c)];
    if (Array.isArray(row) && row.length === 5 && row.some((p) => p > 0)) return row;
  }
  return FALLBACK_BUCKET_PROBS;
}

/**
 * @typedef {object} PlanInput
 * @property {CtxType} ctxType
 * @property {Pick<Scene, 'realWorld'>|null} [scene]
 * @property {Addressing|null} [addressing]  informational (the director already folded it into ctxType)
 * @property {Mode|null} [mode]
 * @property {ModeContext} [modeCtx]
 * @property {{ length?: number }} [scales]  persona scales
 * @property {TwinState} [twin]  default AWAY
 * @property {string|null} [who]  label of the anchor author as the persona sees it (reason text)
 * @property {string|null} [anchorLabel]  same as `who`, already "le vrai X" for the twin (the director's name)
 * @property {boolean} [whoIsTwin]  the anchor author is the persona's twin ("le vrai X te parle", §10.5)
 * @property {string} [firstName]
 * @property {number|null} [durationMs]  opener: quiet time; late: time since the ping
 * @property {string} [durationText]  the same, already in French ("2 h"); wins over durationMs
 * @property {number} [lateMs]  late claims: delay since the ping (kept in the plan)
 * @property {'gif'|'emote'|null} [ask]  G14: the burst asks this bot for a GIF / an emote (the Director's askFor; the
 *   eval never sets it): that form is drawn — a GIF when `canGif` is not false, an emote alone otherwise for 'emote' —
 *   instead of the rate draw, and the plan keeps `ask`
 * @property {boolean} [canGif]  G14: the persona's GIF bank can send one (default true)
 */

/**
 * @param {PersonStats|null} stats  null (no stats yet): neutral fallback distributions
 * @param {PlanInput} o
 * @param {Rng} rng  e.g. rng.fork('plan', claimId)
 * @returns {Plan}
 */
function samplePlan(stats, o, rng) {
  const ctxType = o.ctxType;
  const probs = shiftBuckets(bucketProbs(stats, ctxType), o.scales?.length ?? 1);
  const bucket = BUCKETS[drawIndex(probs, rng.fork('bucket').u()) ?? 1];
  const partsRow = stats?.partsByBucket?.[bucket];
  const partsProbs = Array.isArray(partsRow) && partsRow.some((p) => p > 0) ? partsRow : FALLBACK_PARTS_PROBS;
  const parts = /** @type {1|2|3|4} */ ((drawIndex(partsProbs, rng.fork('parts').u()) ?? 0) + 1);
  const forms = replyFormRates(stats, ctxType);
  // G7: the share of the person's (text) replies with a laugh in this ctxType when the index measured it, else the
  // per-message rate × 2 in banter (per message, it under-drew the replies of several messages)
  const laughRate = forms.laugh ?? Math.min(1, (stats?.laughs?.rate ?? 0) * (ctxType === 'banter' ? 2 : 1));
  const gifRate = forms.gif ?? Math.min(1, (stats?.rates?.gif ?? 0) * (ctxType === 'media' ? 2 : 1));
  const twin = o.twin ?? 'AWAY';
  const durationMs = o.durationMs ?? (ctxType === 'late' ? o.lateMs ?? null : null);
  // G14: a GIF / emote asked of this bot is that form (the rate draws below still run: their forks do not move)
  const askGif = o.ask === 'gif' && o.canGif !== false;
  const askEmote = o.ask === 'emote';

  /** @type {Plan} */
  let plan = {
    ctxType,
    bucket,
    parts,
    laugh: rng.fork('laugh').u() < laughRate,
    gifOk: rng.fork('gif').u() < gifRate || askGif,
    reasonText: reasonText(ctxType, {
      who: o.who ?? o.anchorLabel ?? null, whoIsTwin: o.whoIsTwin, firstName: o.firstName, durationMs, durationText: o.durationText,
    }),
    twin,
    noCommit: Boolean(o.scene?.realWorld) && twin !== 'HERE',
    estChars: stats?.length?.medianCharsByBucket?.[bucket] ?? DEFAULT_EST_CHARS[bucket],
  };
  if (o.lateMs !== undefined) plan.lateMs = o.lateMs;
  // A11.1: an emote alone at the person's real rate (own fork: the other draws do not move). Never with a GIF: the
  // draw runs on the replies that are not a GIF, at rate / (1 − gifRate), so its overall rate stays the real one
  const emoteRate = forms.emoteOnly ?? emoteOnlyRate(stats);
  if (emoteRate !== null || askEmote) {
    const u = rng.fork('emoteOnly').u();
    /** @type {PlanA11} */ (plan).emoteOnly = !plan.gifOk
      && (askEmote || (emoteRate !== null && u < emoteRate / Math.max(1e-9, 1 - Math.min(gifRate, 0.99))));
    // an emote alone is one very short message (typing time, reserved parts)
    if (/** @type {PlanA11} */ (plan).emoteOnly) {
      plan = { ...plan, bucket: 'XS', parts: 1, estChars: stats?.length?.medianCharsByBucket?.XS ?? DEFAULT_EST_CHARS.XS };
    }
  }
  // G7: an emoji in a reply with words, at the person's real share (own fork); the cue names their emotes and the post
  // pipeline adds or drops one to match (post/forms.js). No measured rate: no draw, the reply keeps what it has
  if (forms.emoji !== null) {
    const u = rng.fork('emoji').u();
    /** @type {PlanA11} */ (plan).emoji = !/** @type {PlanA11} */ (plan).emoteOnly && u < forms.emoji;
  }
  // G9 (G9 diags: 2.8 % of the generated replies held a question for 16.6 % real, 11 personas): a question, at the
  // person's share of text replies with a « ? » in this ctxType (own fork); the cue asks for one when drawn
  if (forms.question !== null) {
    const u = rng.fork('question').u();
    plan.question = !/** @type {PlanA11} */ (plan).emoteOnly && !plan.gifOk && u < forms.question;
  }
  if (o.ask) plan.ask = o.ask;
  if (o.mode?.plannerAdjust) plan = normalizePlan(o.mode.plannerAdjust({ ...plan }, o.modeCtx ?? {}), plan, stats);
  return plan;
}

/**
 * `stats.rates.emoteOnly` (A11.1): set by PersonaRuntime from the person's real replies, null when unknown.
 * @param {PersonStats|null} stats
 * @returns {number|null}
 */
function emoteOnlyRate(stats) {
  const r = /** @type {{ emoteOnly?: unknown }|undefined} */ (stats?.rates)?.emoteOnly;
  return typeof r === 'number' && Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : null;
}

/**
 * The person's real rates of the two non-text reply forms for this ctxType (`stats.replyForms`, PersonaRuntime: the
 * index units — an emote alone, a reply with a GIF; per ctxType, shrunk toward the overall rate): null each when
 * unknown (no index), then the planner falls back to `rates.emoteOnly` and to the message GIF rate (× 2 in media).
 * G7: likewise the shares of text replies with a laugh and with an emoji (post/forms.js styleRates).
 * @param {PersonStats|null} stats
 * @param {CtxType} ctxType
 * @returns {{ emoteOnly: number|null, gif: number|null, laugh: number|null, emoji: number|null, question: number|null }}
 */
function replyFormRates(stats, ctxType) {
  const f = /** @type {{ replyForms?: ReplyForms }|null} */ (stats)?.replyForms;
  if (!f) return { emoteOnly: null, gif: null, laugh: null, emoji: null, question: null };
  const cell = f.byCtx?.[ctxType];
  /** @param {unknown} x */
  const ok = (x) => (typeof x === 'number' && Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : null);
  return {
    emoteOnly: ok(cell?.emoteOnly) ?? ok(f.emoteOnly),
    gif: ok(cell?.gif) ?? ok(f.gif),
    laugh: ok(cell?.laugh) ?? ok(f.laugh),
    emoji: ok(cell?.emoji) ?? ok(f.emoji),
    question: ok(cell?.question) ?? ok(f.question),
  };
}

/**
 * A mode may change the plan, within the type: unknown buckets and part counts fall back, estChars follows the bucket.
 * It may not loosen safety (§18 invariants): the twin state is presence's, and `noCommit` can be added, never removed.
 * @param {Plan} adjusted
 * @param {Plan} original
 * @param {PersonStats|null} stats
 * @returns {Plan}
 */
function normalizePlan(adjusted, original, stats) {
  const bucket = BUCKETS.includes(adjusted.bucket) ? adjusted.bucket : original.bucket;
  const p = Math.round(Number(adjusted.parts));
  const parts = /** @type {1|2|3|4} */ (Number.isFinite(p) ? Math.min(4, Math.max(1, p)) : original.parts);
  const estChars = bucket === original.bucket && Number.isFinite(adjusted.estChars)
    ? adjusted.estChars
    : stats?.length?.medianCharsByBucket?.[bucket] ?? DEFAULT_EST_CHARS[bucket];
  return { ...adjusted, bucket, parts, estChars, twin: original.twin, noCommit: original.noCommit || adjusted.noCommit === true };
}

module.exports = { samplePlan, shiftBuckets, drawIndex, emoteOnlyRate, replyFormRates, bucketProbs, BUCKETS };

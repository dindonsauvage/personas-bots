'use strict';
/**
 * G9 recurring-motif quota (G8 REPORT §5.2 / §7 item 1; G9 BASELINE: the share of a persona's replies holding a word
 * pair shared with ≥ 2 other replies of the persona — 0.24 generated against 0.010 real for one persona, 0.23 / 0.013 and
 * 0.20 / 0.035 for two others; the judges named the pet phrases of each bot, and the replies holding one fooled 0 of 17
 * times for the worst persona). Pure functions, no I/O.
 *
 * A motif is an adjacent word pair (folded, custom emotes masked: the pairs eval/style.js and the G8 / G9 measures read),
 * function words included — « c'est quoi » was the pet phrase of one bot (G9 diag), and the person's own repeats of
 * « c'est pas » are in the person's rate; the pairs the conversation itself holds (what the others wrote in the channel's
 * last turns) are left out of a candidate's (a topic of the channel is no pet phrase). The judges read a bot's replies
 * one after the other, and the eval's cases are far apart in time: the person's rate is measured on replies spread over
 * their history (consecutive real replies share the day's topic, which the live context exclusion leaves free).
 *
 * G9 FIX9A counted, over the persona's last 40 replies, the replies whose pair was in ≥ 2 of the 39 before them, at the
 * person's share of such replies against 39 others (0 to 0.10), round(rate × n). The rule after it replaces that.
 *
 * G9 repair 1 (G9 DEV check n° 1: 6 personas of 11 with a pair in 3 of their 25 replies, 1.3 expected by chance — the
 * quota above counted ONE motif reply per recurring pair, the third, where the measure counts the three replies that
 * hold it, and its rate was measured against 39 other replies where the measure's sample is 25: about 8 × what the
 * measure tolerates): the quota now counts what the measure counts, at the measure's size.
 * - Measure (`motifRate`): the person's mean share of MOTIF replies in random samples of MOTIF_WINDOW of their replies
 *   spread over their history — a motif reply holds a pair found in ≥ MOTIF_K replies of the sample (the eval's motif
 *   share and its TRAIN reference: TRAIN, 11 persons, 0.001 to 0.04).
 * - Apply (`motifQuota`): over the persona's last MOTIF_WINDOW − 1 replies and the candidate, the motif replies (every
 *   reply holding a pair found in ≥ MOTIF_K of them) may be at most floor(MOTIF_RATIO × rate × MOTIF_WINDOW) — the
 *   A12.2 convention, ≤ 2 × the person's —; a candidate that would bring a recurring pair over it (making a new one: its
 *   MOTIF_K replies at once, joining one: itself) loses the messages holding those pairs when the rest stands on its own
 *   (`motif-line`), else is rejected (`motif`). At the persons' rates (≤ 0.04: ≤ 1 motif reply allowed in 25, a recurring
 *   pair making 3) it means: no word pair in 3 of the persona's last 25 replies, the conversation's topic left free.
 * - Prevention (`motifsAtQuota`): the pairs already in MOTIF_K − 1 of the last replies that one more reply would bring over
 *   the quota, named in the first call's hint (the most repeated, then the most recent, first).
 *
 * G9 repair 2 (G9 DEV check n° 2: one persona's impersonal « il » + verb in 3 of its 25 replies, the third freed by the
 * case's context): the conversation's topic is the pairs of its turns holding a content word (contextPairs); a pair of
 * function words only is counted wherever it is. Over the quota, the SENTENCES holding the pair go first when their
 * message keeps another (`sentence`), then the messages.
 */

const { foldText } = require('../core/normalize');
const { isGifSlot, maskEmotes, countWords } = require('./text');
const { standsAlone, dropSentences } = require('./dangling');
const { contentWords } = require('./echo');
const { makeRng } = require('../core/rng');

/**
 * G9 repair 1: the replies a reply's pairs are counted over — the quota's window (the persona's last MOTIF_WINDOW − 1 and
 * the candidate) and the person's measure's sample size: the G9 DEV check's sample (25 replies per persona), where the
 * judges and the eval read a persona's replies one after the other.
 */
const MOTIF_WINDOW = 25;
/** G9 repair 1: replies a pair must be in to be recurring (the eval measure's K = 3). */
const MOTIF_K = 3;
/** Earlier replies a recurring pair must be in (the candidate makes the third). */
const MOTIF_MIN_REPLIES = MOTIF_K - 1;
/** The persona's last replies the quota counts the motif replies over (the candidate included): the window. */
const MOTIF_QUOTA_N = MOTIF_WINDOW;
/** G9 repair 1: the persona's motif share may run up to this many times the person's (A12.2's « ≤ 2 × the real rate »). */
const MOTIF_RATIO = 2;
/** Pairs the composer's hint names at most. */
const MOTIF_HINT = 3;
/** Replies the person's rate is measured on (the most recent), and samples drawn. */
const MOTIF_MEASURE_REPLIES = 6000;
const MOTIF_MEASURE_DRAWS = 400;

/**
 * The motif pairs of some lines (see the header), as "w1 w2" strings.
 * @param {readonly string[]} lines
 * @returns {Set<string>}
 */
function motifPairs(lines) {
  /** @type {Set<string>} */
  const out = new Set();
  for (const l of lines) {
    if (isGifSlot(l)) continue;
    const w = foldText(maskEmotes(l)).match(/[\p{L}\p{N}']+/gu) ?? [];
    for (let i = 0; i + 1 < w.length; i++) out.add(`${w[i]} ${w[i + 1]}`);
  }
  return out;
}

/**
 * The pairs of `pairs` found in at least `min` of the `history` sets.
 * @param {ReadonlySet<string>} pairs
 * @param {readonly ReadonlySet<string>[]} history
 * @param {number} [min]
 * @returns {string[]}
 */
function recurring(pairs, history, min = MOTIF_MIN_REPLIES) {
  /** @type {string[]} */
  const out = [];
  for (const p of pairs) {
    let n = 0;
    for (const h of history) if (h.has(p) && ++n >= min) break;
    if (n >= min) out.push(p);
  }
  return out;
}

/**
 * G9 repair 1: the pairs found in at least MOTIF_K of the sets, and the count of the sets holding one of them (the
 * motif replies of a sample: the eval's motif share × its size).
 * @param {readonly ReadonlySet<string>[]} sets
 * @returns {{ recurringPairs: Set<string>, motifReplies: number }}
 */
function motifCount(sets) {
  /** @type {Map<string, number>} */
  const n = new Map();
  for (const s of sets) for (const p of s) n.set(p, (n.get(p) ?? 0) + 1);
  const recurringPairs = new Set([...n].filter(([, c]) => c >= MOTIF_K).map(([p]) => p));
  let motifReplies = 0;
  if (recurringPairs.size) for (const s of sets) if ([...s].some((p) => recurringPairs.has(p))) motifReplies++;
  return { recurringPairs, motifReplies };
}

/**
 * The person's share of motif replies (see the header). G9 repair 1: the mean share of the replies holding a pair found
 * in ≥ MOTIF_K replies of a random sample of MOTIF_WINDOW of the person's replies (MOTIF_MEASURE_DRAWS samples, drawn
 * without replacement over the whole history with a fixed seed: the eval's measure and its TRAIN reference); null with
 * fewer than 2 × MOTIF_WINDOW replies.
 * @param {readonly (readonly string[])[]} replies  the person's replies (their lines), oldest first
 * @returns {number|null}
 */
function motifRate(replies) {
  const rs = replies.filter((r) => r.some((l) => !isGifSlot(l) && l.trim())).slice(-MOTIF_MEASURE_REPLIES);
  if (rs.length < 2 * MOTIF_WINDOW) return null;
  const pairs = rs.map((r) => motifPairs(r));
  const rng = makeRng('motif-rate');
  let sum = 0;
  for (let d = 0; d < MOTIF_MEASURE_DRAWS; d++) {
    /** @type {Set<number>} */
    const idx = new Set();
    while (idx.size < MOTIF_WINDOW) idx.add(Math.floor(rng.u() * rs.length));
    sum += motifCount([...idx].map((i) => pairs[i])).motifReplies / MOTIF_WINDOW;
  }
  return Math.round((sum / MOTIF_MEASURE_DRAWS) * 10_000) / 10_000;
}

/**
 * G9 repair 1: the motif replies the quota allows over its window: floor(MOTIF_RATIO × rate × MOTIF_WINDOW); a null
 * rate: no quota.
 * @param {number|null|undefined} rate
 */
function motifAllowance(rate) {
  return typeof rate === 'number' && Number.isFinite(rate) ? Math.floor(MOTIF_RATIO * Math.max(0, rate) * MOTIF_WINDOW + 1e-9) : Infinity;
}

/**
 * The persona's own earlier replies (their lines), oldest first: the outputs grouped from the newest end with
 * `ownReplyParts` (messages per reply, as post/forms.js formHistory); an output the parts do not cover is a reply of its
 * own.
 * @param {readonly string[]|null|undefined} ownOutputs  oldest first
 * @param {readonly number[]|null|undefined} [ownReplyParts]
 * @param {number} [max]  replies at most (the newest)
 * @returns {string[][]}
 */
function groupReplies(ownOutputs, ownReplyParts = null, max = MOTIF_WINDOW - 1) {
  const outs = ownOutputs ?? [];
  const parts = ownReplyParts ?? [];
  /** @type {string[][]} */
  const out = [];
  let end = outs.length;
  let k = parts.length - 1;
  while (end > 0 && out.length < max) {
    const size = k >= 0 ? Math.max(1, Math.min(end, Math.round(parts[k--]) || 1)) : 1;
    const r = outs.slice(end - size, end).filter((l) => !isGifSlot(l) && l.trim());
    end -= size;
    if (r.length) out.unshift(r);
  }
  return out;
}

/**
 * @typedef {object} MotifContext
 * @property {readonly string[]|null} [ownOutputs]  the persona's outputs, oldest first
 * @property {readonly number[]|null} [ownReplyParts]
 * @property {number|null} [rate]  the person's motif rate (motifRate); absent → no quota
 * @property {readonly string[]|null} [context]  the channel's recent turns by the others: their pairs are the topic, never
 *   a motif (G9 review: never the persona's own turns — they are its outputs, a pet phrase would free itself)
 */

/**
 * The quota's state (G9 repair 1: the measure's count over the window): the pair sets of the persona's last
 * MOTIF_WINDOW − 1 replies, how many of them are motif replies among themselves, and the motif replies allowed over the
 * window (the candidate included).
 * @param {MotifContext} ctx
 * @returns {{ history: Set<string>[], used: number, allowed: number }}
 */
function motifState(ctx) {
  const history = groupReplies(ctx.ownOutputs, ctx.ownReplyParts).map((r) => motifPairs(r));
  return { history, used: motifCount(history).motifReplies, allowed: motifAllowance(ctx.rate) };
}

/**
 * The pairs of the context turns that are its topic. G9 repair 2 (G9 DEV check n° 2: one persona's pair of two function
 * words — an impersonal « il » + verb — in 3 of its 25 replies, 0.12 for 0.035 real, the third freed because the case's
 * context held it too): a topic is carried by a content word (echo.js contentWords: ≥ 3 letters, no function word, no
 * laugh, no number); a pair of function words only is phrasing — it sits in most contexts — and stays counted, as the
 * person's rate counts it (motifRate: every pair).
 * @param {readonly string[]|null|undefined} texts
 */
const contextPairs = (texts) => new Set([...motifPairs((texts ?? []).flatMap((t) => String(t ?? '').split('\n')))]
  .filter((p) => contentWords(p).size > 0));

/**
 * G9 repair 1: the motif replies of the window with a reply holding `pairs` added to the history.
 * @param {readonly Set<string>[]} history @param {ReadonlySet<string>} pairs
 */
const motifRepliesWith = (history, pairs) => motifCount([...history, pairs]).motifReplies;

/**
 * G9: the motif quota on a candidate (see the header). G9 repair 2: the SENTENCES holding a recurring pair go first, when
 * their message keeps another sentence and the reply left is within the quota (`sentence`: dangling.js dropSentences —
 * the motif rule took a message from 4 replies of several messages in the G9 DEV check n° 2), then the messages.
 * @param {readonly string[]} lines
 * @param {MotifContext} ctx
 * @returns {{ lines: string[], reject: boolean, cut: boolean, sentence?: boolean, pairs: string[] }}
 */
function motifQuota(lines, ctx) {
  const none = { lines: [...lines], reject: false, cut: false, pairs: /** @type {string[]} */ ([]) };
  if (typeof ctx.rate !== 'number' || !Number.isFinite(ctx.rate)) return none;
  const texts = lines.filter((l) => !isGifSlot(l));
  // ≤ 2 words: the short-reply cap's (post/repetition.js A11.1), not this rule's
  if (texts.reduce((s, l) => s + countWords(l), 0) <= 2) return none;
  const topic = contextPairs(ctx.context);
  /** @param {readonly string[]} ls */
  const ownOf = (ls) => new Set([...motifPairs(ls)].filter((p) => !topic.has(p)));
  const own = ownOf(lines);
  if (!own.size) return none;
  const st = motifState(ctx);
  // the candidate's pairs that would be (or are) recurring with it: in ≥ MOTIF_K − 1 of the window's earlier replies
  const rec = recurring(own, st.history);
  if (!rec.length) return none;
  // G9 repair 1: the window's motif replies with the candidate, as the measure counts them (a new recurring pair brings
  // its MOTIF_K replies at once), within the person's rate × 2
  if (motifRepliesWith(st.history, own) <= st.allowed) return none;
  // G9 repair 2: the sentences holding a recurring pair first (the sentences left joined again make new pairs: the reply
  // left must pass the rule as it is)
  const bySentence = dropSentences(lines, (s) => rec.some((p) => motifPairs([s]).has(p)), isGifSlot);
  const again = bySentence ? motifQuota(bySentence, ctx) : null;
  if (bySentence && again && !again.reject && !again.cut) return { lines: bySentence, reject: false, cut: true, sentence: true, pairs: rec };
  // the messages holding a recurring pair go when the reply left stands on its own
  const keep = lines.map((l) => isGifSlot(l) || !rec.some((p) => motifPairs([l]).has(p)));
  if (!keep.every(Boolean) && standsAlone(lines, keep, isGifSlot)) {
    return { lines: lines.filter((_, i) => keep[i]), reject: false, cut: true, pairs: rec };
  }
  return { ...none, reject: true, pairs: rec };
}

/**
 * G9: the recurring pairs the first call's hint names (at most MOTIF_HINT). G9 repair 1: the pairs (the topic left out)
 * already in MOTIF_K − 1 or more of the persona's last replies that one more reply holding them would bring over the
 * quota — the most repeated, then the most recently written, first; [] when none.
 * @param {MotifContext} ctx
 * @returns {string[]}
 */
function motifsAtQuota(ctx) {
  if (typeof ctx.rate !== 'number' || !Number.isFinite(ctx.rate)) return [];
  const st = motifState(ctx);
  const topic = contextPairs(ctx.context);
  /** @type {Map<string, { c: number, last: number }>} */
  const counts = new Map();
  st.history.forEach((h, i) => {
    for (const p of h) {
      if (topic.has(p)) continue;
      const e = counts.get(p) ?? { c: 0, last: -1 };
      e.c++;
      e.last = i;
      counts.set(p, e);
    }
  });
  return [...counts].filter(([p, e]) => e.c >= MOTIF_MIN_REPLIES && motifRepliesWith(st.history, new Set([p])) > st.allowed)
    .sort((a, b) => b[1].c - a[1].c || b[1].last - a[1].last || (a[0] < b[0] ? -1 : 1))
    .slice(0, MOTIF_HINT).map(([p]) => p);
}

module.exports = {
  motifPairs, recurring, motifRate, groupReplies, motifState, motifQuota, motifsAtQuota, motifCount, motifAllowance,
  MOTIF_WINDOW, MOTIF_MIN_REPLIES, MOTIF_QUOTA_N, MOTIF_HINT, MOTIF_K, MOTIF_RATIO,
};

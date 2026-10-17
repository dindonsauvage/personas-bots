'use strict';
/**
 * Accumulators and finalization of data/stats/<personId>.json (SPEC §20 PersonStats, §21 step 05).
 * - every row is added with a recency weight w (half-life 540 d before the end of the train window, or 1 for a
 *   person with fewer than 500 messages in those 540 days); the server accumulator gets the same rows with w = 1;
 * - rates are shrunk toward the server mean, (k + 50μ)/(n + 50); distributions per component; quantile curves are
 *   blended with the server curve, own weight n/(n + 30);
 * - nothing here reads files: 05-stats.js feeds the rows.
 */
const { bucketOf, BUCKETS } = require('../../../src/post/text');
const {
  PRIOR_N, weightedQuantiles21, shrink, shrinkDist, shrinkQuantiles, normalize, round, roundAll, clamp, median,
} = require('./common');

/** @typedef {import('../../../src/types').PersonStats} PersonStats */
/** @typedef {import('../../../src/types').Bucket} Bucket */
/** @typedef {import('../../../src/types').CtxType} CtxType */
/** @typedef {import('../../../src/types').ReactClass} ReactClass */
/** @typedef {import('./style').MessageStyle} MessageStyle */

/** @type {readonly CtxType[]} */
const CTX_TYPES = Object.freeze(['question_to_me', 'addressed', 'group_q', 'media', 'banter', 'statement', 'opener', 'late']);
/** @type {readonly ReactClass[]} */
const REACT_CLASSES = Object.freeze(['laugh', 'media', 'question', 'announce', 'sad', 'other']);
/** @type {readonly ('swear'|'english'|'link'|'gif'|'image'|'selfCorrection'|'edit')[]} */
const RATE_KEYS = Object.freeze(['swear', 'english', 'link', 'gif', 'image', 'selfCorrection', 'edit']);

/**
 * 21 geometric quantiles from lo to hi: the fallback when even the server has no data.
 * @param {number} lo
 * @param {number} hi
 */
function geometricQ(lo, hi) {
  return Array.from({ length: 21 }, (_, i) => Math.round(lo * Math.pow(hi / lo, i / 20)));
}

const DEFAULT_Q = Object.freeze({
  intraGapMs: geometricQ(1000, 60_000),
  addressed: geometricQ(3000, 300_000),
  engaged: geometricQ(4000, 300_000),
  cold: geometricQ(8000, 300_000),
  lateDelayMs: geometricQ(300_000, 28_800_000),
  words: geometricQ(1, 60),
  chars: geometricQ(2, 300),
});

/** Weighted sample (values and weights). */
class Sample {
  constructor() {
    /** @type {number[]} */
    this.v = [];
    /** @type {number[]} */
    this.w = [];
    this.n = 0;
  }

  /** @param {number} v @param {number} [w] */
  add(v, w = 1) {
    if (!Number.isFinite(v)) return;
    this.v.push(v);
    this.w.push(w);
    this.n += w;
  }

  get count() {
    return this.v.length;
  }

  q21() {
    return weightedQuantiles21(this.v, this.w);
  }

  /** @param {number} p in [0, 1] */
  quantile(p) {
    if (this.v.length === 0) return NaN;
    const idx = this.v.map((_, i) => i).sort((a, b) => this.v[a] - this.v[b]);
    const target = p * this.n;
    let acc = 0;
    for (const i of idx) {
      acc += this.w[i];
      if (acc >= target) return this.v[i];
    }
    return this.v[idx[idx.length - 1]];
  }
}

/** k successes out of n (weighted). */
class Rate {
  constructor() {
    this.k = 0;
    this.n = 0;
  }

  /** @param {boolean} hit @param {number} [w] */
  add(hit, w = 1) {
    this.n += w;
    if (hit) this.k += w;
  }

  get raw() {
    return this.n > 0 ? this.k / this.n : NaN;
  }
}

/** Weighted counts of discrete values. */
class Counter {
  constructor() {
    /** @type {Map<string, number>} */
    this.m = new Map();
    this.n = 0;
  }

  /** @param {string} k @param {number} [w] */
  add(k, w = 1) {
    this.m.set(k, (this.m.get(k) ?? 0) + w);
    this.n += w;
  }

  /**
   * Shares, top `max` keys with share ≥ min, renormalized.
   * @param {number} max
   * @param {number} [min]
   * @returns {[string, number][]}
   */
  top(max, min = 0) {
    if (this.n <= 0) return [];
    const kept = [...this.m.entries()].map(([k, v]) => /** @type {[string, number]} */ ([k, v / this.n]))
      .filter(([, p]) => p >= min).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, max);
    const s = kept.reduce((a, [, p]) => a + p, 0);
    return kept.map(([k, p]) => [k, round(p / s)]);
  }
}

/** @param {number} n @returns {number[]} */
const zeros = (n) => new Array(n).fill(0);

class PersonAcc {
  constructor() {
    this.messages = 0;
    this.msgW = 0;
    this.recent540 = 0;
    this.firstTs = Infinity;
    this.lastTs = -Infinity;
    this.words = new Sample();
    this.chars = new Sample();
    this.lowerStart = new Rate();
    this.allCaps = new Rate();
    this.endPeriod = new Rate();
    this.endQGivenQ = new Rate();
    this.spaceBeforeQ = new Rate();
    this.multiExcl = new Rate();
    this.ellipsis = new Rate();
    this.curly = new Rate();
    this.accent = new Rate();
    this.negKeep = new Rate();
    /** @type {Map<string, Counter>} */
    this.variants = new Map();
    this.laughMsg = new Rate();
    this.laughForms = new Counter();
    this.laughCaps = new Rate();
    this.emojiMsg = new Rate();
    this.emojiCount = new Sample();
    this.emojiKeys = new Counter();
    /** @type {Record<string, Rate>} */
    this.rates = Object.fromEntries(RATE_KEYS.map((k) => [k, new Rate()]));
    this.mention = new Rate();
    this.how = zeros(168);
    /** @type {Map<number, { w: number, hows: Set<number> }>} */
    this.weeks = new Map();
    this.intraGap = new Sample();
    /** @type {[number, number][]} (chars of the next part, gap ms) */
    this.typingPairs = [];
    this.sizes = zeros(4);
    /** @type {Record<string, number[]>} */
    this.partsByBucket = Object.fromEntries(BUCKETS.map((b) => [b, zeros(4)]));
    /** @type {Record<string, Sample>} */
    this.charsByBucket = Object.fromEntries(BUCKETS.map((b) => [b, new Sample()]));
    this.turnTokens = new Sample();
    this.turns = 0;
    this.bucketAll = zeros(5);
    /** @type {Record<string, number[]>} */
    this.byCtx = Object.fromEntries(CTX_TYPES.map((c) => [c, zeros(5)]));
    this.latency = { addressed: new Sample(), engaged: new Sample(), cold: new Sample() };
    this.lateRate = new Rate();
    this.lateDelay = new Sample();
    this.answerAE = new Rate();
    this.overlap = new Rate();
    this.replyAdj = new Rate();
    this.replyNonAdj = new Rate();
    this.fatigue = new Sample();
    this.openerHow = zeros(168);
    this.openerGapMin = new Sample();
    this.openerPing = new Rate();
    this.reactSeen = new Rate();
    /** G9 review: reactions on the messages the person did NOT see while engaged (lurking), and those messages' weight by hour of week */
    this.reactIdle = new Rate();
    this.reactIdleHow = zeros(168);
    /** @type {Record<string, Rate>} */
    this.reactByClass = Object.fromEntries(REACT_CLASSES.map((c) => [c, new Rate()]));
    /** @type {Record<string, Counter>} */
    this.reactEmojiByClass = Object.fromEntries(REACT_CLASSES.map((c) => [c, new Counter()]));
    this.reactEmoji = new Counter();
    /** @type {Record<string, Rate>} reactions on messages already carrying ≥ 2 of one emoji, by class */
    this.pileByClass = Object.fromEntries(REACT_CLASSES.map((c) => [c, new Rate()]));
    this.pileSame = new Rate();
    /** @type {Map<string, { replies: number, exposure: number }>} */
    this.affinity = new Map();
    /** @type {Map<string, Counter>} */
    this.aliasUse = new Map();
    /** G10: the messages' opener keys (first word; first two words), weighted (src/post/tics.js openerKeys) */
    this.openerWords = new Counter();
    this.openerBigrams = new Counter();
    /** G10: in the messages of ≥ 6 words, a sentence mark inside, a comma inside, a capital after the mark */
    this.joinPeriod = new Rate();
    this.joinComma = new Rate();
    this.joinUpper = new Rate();
  }

  /**
   * @param {MessageStyle} s
   * @param {{ w: number, ts: number, how: number, week: number, media: string[], mention: boolean, edited: boolean, question: boolean, recent: boolean }} m
   */
  addMessage(s, m) {
    const w = m.w;
    this.messages++;
    this.msgW += w;
    if (m.recent) this.recent540++;
    this.firstTs = Math.min(this.firstTs, m.ts);
    this.lastTs = Math.max(this.lastTs, m.ts);
    if (s.words > 0) {
      this.words.add(s.words, w);
      this.chars.add(s.chars, w);
    }
    if (s.lowerStart !== null) this.lowerStart.add(s.lowerStart, w);
    if (s.words > 0) this.allCaps.add(s.allCaps, w);
    if (s.endPeriod !== null) this.endPeriod.add(s.endPeriod, w);
    if (m.question) this.endQGivenQ.add(s.endQ, w);
    if (s.spaceBeforeQ !== null) this.spaceBeforeQ.add(s.spaceBeforeQ, w);
    this.multiExcl.add(s.multiExcl, w);
    this.ellipsis.add(s.ellipsis, w);
    if (s.curly !== null) this.curly.add(s.curly, w);
    for (let i = 0; i < s.accentKept; i++) this.accent.add(false, w);
    for (let i = 0; i < s.accentOmitted; i++) this.accent.add(true, w);
    for (let i = 0; i < s.negKept; i++) this.negKeep.add(true, w);
    for (let i = 0; i < s.negDropped; i++) this.negKeep.add(false, w);
    for (const [canon, form] of s.variants) {
      let c = this.variants.get(canon);
      if (!c) {
        c = new Counter();
        this.variants.set(canon, c);
      }
      c.add(form, w);
    }
    this.laughMsg.add(s.laughs.length > 0, w);
    for (const f of s.laughs) {
      this.laughForms.add(f, w);
      const letters = f.replace(/[^\p{L}]/gu, '');
      if (letters) this.laughCaps.add(letters.length >= 2 && letters === letters.toUpperCase(), w);
    }
    this.emojiMsg.add(s.emojis.length > 0, w);
    if (s.emojis.length > 0) this.emojiCount.add(s.emojis.length, w);
    for (const e of s.emojis) this.emojiKeys.add(e, w);
    const r = this.rates;
    r.swear.add(s.swear, w);
    r.english.add(s.english, w);
    r.link.add(m.media.includes('link'), w);
    r.gif.add(m.media.includes('gif'), w);
    r.image.add(m.media.includes('image') || m.media.includes('video'), w);
    r.selfCorrection.add(s.selfCorrection, w);
    r.edit.add(m.edited, w);
    this.mention.add(m.mention, w);
    // G10: openers and the separator of two sentences in one message (older MessageStyle objects have neither)
    if (s.opener?.word) {
      this.openerWords.add(s.opener.word, w);
      if (s.opener.bigram) this.openerBigrams.add(s.opener.bigram, w);
    }
    if (s.join) {
      this.joinPeriod.add(s.join.period, w);
      this.joinComma.add(s.join.comma, w);
      if (s.join.upper !== null) this.joinUpper.add(s.join.upper, w);
    }
    this.how[m.how] += w;
    let wk = this.weeks.get(m.week);
    if (!wk) {
      wk = { w, hows: new Set() };
      this.weeks.set(m.week, wk);
    }
    wk.hows.add(m.how);
  }

  /** @param {number} words @param {number} chars @param {number} msgs @param {number} w */
  addTurn(words, chars, msgs, w) {
    const b = bucketOf(words);
    const bi = BUCKETS.indexOf(b);
    const parts = Math.min(4, Math.max(1, msgs)) - 1;
    this.turns++;
    this.sizes[parts] += w;
    this.partsByBucket[b][parts] += w;
    this.charsByBucket[b].add(chars, w);
    this.turnTokens.add(Math.ceil(chars / 3.6) + 2 * (msgs - 1), w);
    this.bucketAll[bi] += w;
    return bi;
  }
}

// ───────────────────────────── finalization ─────────────────────────────

/** @param {number} x */
const r4 = (x) => round(x, 4);

/**
 * Typing speed from consecutive parts of a burst: gap ≈ overhead + chars / cps. Theil–Sen line through the medians
 * of 10 bins of the next part's length (robust to the long pauses that are not typing). cps clamped [2.5, 12].
 * @param {[number, number][]} pairs
 * @returns {{ cps: number, overheadMs: number }|null}
 */
function typingFit(pairs) {
  if (pairs.length < 30) return null;
  const sorted = [...pairs].sort((a, b) => a[0] - b[0]);
  /** @type {[number, number][]} */
  const pts = [];
  for (let b = 0; b < 10; b++) {
    const chunk = sorted.slice(Math.floor((b * sorted.length) / 10), Math.floor(((b + 1) * sorted.length) / 10));
    if (chunk.length) pts.push([median(chunk.map((p) => p[0])), median(chunk.map((p) => p[1]))]);
  }
  /** @type {number[]} */
  const slopes = [];
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) if (pts[j][0] > pts[i][0]) slopes.push((pts[j][1] - pts[i][1]) / (pts[j][0] - pts[i][0]));
  }
  if (slopes.length === 0) return null;
  const slope = median(slopes);
  const cps = clamp(slope > 0 ? 1000 / slope : 12, 2.5, 12);
  const overheadMs = clamp(median(pts.map(([x, y]) => y - (1000 / cps) * x)), 0, 8000);
  return { cps: round(cps, 2), overheadMs: Math.round(overheadMs) };
}

/**
 * @param {Sample} s
 * @param {number[]|null} prior
 * @param {number[]} fallback
 * @param {number} [digits]
 */
function curve(s, prior, fallback, digits = 0) {
  return roundAll(shrinkQuantiles(s.q21(), s.n, prior ?? fallback), digits);
}

/** @param {Rate} r @param {number|null|undefined} mu @param {number} fallback */
function rate(r, mu, fallback) {
  const m = Number.isFinite(mu) ? /** @type {number} */ (mu) : fallback;
  return r4(clamp(shrink(r.k, r.n, m), 0, 1));
}

/** 168 values with mean 1 from weighted counts, shrunk toward a prior shape. @param {number[]} counts @param {number[]|null} prior */
function howShape(counts, prior) {
  const p = prior ? normalize(prior) : zeros(168).map(() => 1 / 168);
  return shrinkDist(counts, p).map((x) => r4(x * 168));
}

/**
 * Weeks (Monday-based, Paris) the person was around, weighted, and per hour of week the weighted share of those
 * weeks with a message in that slot.
 * @param {PersonAcc} a
 * @param {(week: number) => number} weekWeight
 */
function onlineRaw(a, weekWeight) {
  if (a.weeks.size === 0) return { weeks: 0, prob: zeros(168) };
  const ks = [...a.weeks.keys()];
  const first = Math.min(...ks);
  const last = Math.max(...ks);
  let total = 0;
  const hits = zeros(168);
  for (let wk = first; wk <= last; wk++) {
    const ww = weekWeight(wk);
    total += ww;
    const e = a.weeks.get(wk);
    if (e) for (const h of e.hows) hits[h] += ww;
  }
  return { weeks: total, prob: hits.map((x) => (total > 0 ? x / total : 0)) };
}

/**
 * @param {Counter} c
 * @param {Counter|null} prior
 * @param {number} max
 * @returns {{ key: string, p: number }[]}
 */
function emojiDist(c, prior, max) {
  const own = c.top(max, 0.01);
  if (own.length > 0) return own.map(([key, p]) => ({ key, p }));
  return (prior?.top(max, 0.01) ?? []).map(([key, p]) => ({ key, p }));
}

/**
 * G9 review (live: 0 reactions in 35 decisions; TRAIN, last year: the most active reactors react to the messages they do
 * not see while engaged at 0.8–0.9 × their engaged rate): the idle rate per unit of online probability — the idle rate over
 * the mean of the person's onlineProb at the hours of those messages, so that idleAround × onlineProb[hour] averages back
 * to the idle rate over them (src/core/reactions.js: a persona not engaged reacts at idleAround × presence.aroundProb).
 * At most 1; the idle rate itself without any idle message or online probability.
 * @param {number} idleRate
 * @param {readonly number[]} idleHow  the idle messages' weight by hour of week (168)
 * @param {readonly number[]} onlineProb  168
 */
function idleAroundOf(idleRate, idleHow, onlineProb) {
  const w = idleHow.reduce((s, x) => s + x, 0);
  const mean = w > 0 ? idleHow.reduce((s, x, h) => s + x * (onlineProb[h] ?? 0), 0) / w : 0;
  return mean > 0 ? Math.min(1, idleRate / mean) : idleRate;
}

/** G10: openers of at least this share of the server's messages are the server's vocabulary (anyone's possible tic). */
const OPENER_VOCAB_MIN = 0.0005;
/** G10: a person's own openers of at least this share are kept beyond the server's vocabulary. */
const OPENER_OWN_MIN = 0.002;

/**
 * G10 (G9 REPORT §2, the openers the persons almost never use): the opener table of `stats.openers` — the shares of the
 * messages (with a first word) opening with each first word / first two words (src/post/tics.js openerKeys). The server
 * (no prior) keeps its vocabulary (≥ OPENER_VOCAB_MIN); a person gets every key of the server's vocabulary — a share of
 * 0 is information: the person never opens so — and their own keys ≥ OPENER_OWN_MIN, each shrunk toward the server's
 * share ((k + 50 μ) / (n + 50)). Shares rounded to 6 digits, zeros left out (an untracked key has no rule).
 * @param {PersonAcc} a
 * @param {PersonStats|null} S  the server's finalized stats (null: this is the server)
 * @returns {{ words: Record<string, number>, bigrams: Record<string, number> }|undefined}
 */
function openerShares(a, S) {
  const prior = /** @type {{ openers?: { words: Record<string, number>, bigrams?: Record<string, number> } }|null} */ (S)?.openers ?? null;
  const n = a.openerWords.n;
  if (!(n > 0)) return prior ? { words: { ...prior.words }, bigrams: { ...(prior.bigrams ?? {}) } } : undefined;
  /** @param {Counter} counter @param {Record<string, number>|null} table */
  const one = (counter, table) => {
    const keys = new Set([...Object.keys(table ?? {}), ...[...counter.m].filter(([, k]) => k / n >= (table ? OPENER_OWN_MIN : OPENER_VOCAB_MIN)).map(([key]) => key)]);
    /** @type {Record<string, number>} */
    const out = {};
    for (const key of [...keys].sort()) {
      const k = counter.m.get(key) ?? 0;
      const v = round(table ? shrink(k, n, table[key] ?? 0) : k / n, 6);
      if (v > 0) out[key] = v;
    }
    return out;
  };
  return { words: one(a.openerWords, prior?.words ?? null), bigrams: one(a.openerBigrams, prior ? prior.bigrams ?? {} : null) };
}

/**
 * §15 multiplies `perSeen × byClass[cls].lift × pileOnLift`, and perSeen × lift is already the class rate: the
 * pile-on lift is the observed reactions on pile-on messages over what their classes predict (pile-ons are mostly
 * laughs and media, so a lift over the overall rate would count the class twice). Shrunk toward 1 with the weight
 * of PRIOR_N messages at the expected rate.
 * @param {number} k  reactions on pile-on messages (weighted)
 * @param {number} n  pile-on messages seen (weighted)
 * @param {number} expected  Σ over those messages of the class rate
 */
function pileOnLiftOf(k, n, expected) {
  if (!(n > 0) || !(expected > 0)) return 1;
  const e = expected / n;
  return (k + PRIOR_N * e) / (expected + PRIOR_N * e);
}

/**
 * @typedef {object} FinalizeMeta
 * @property {string} personId
 * @property {string} inputHash
 * @property {{ from: string, to: string, halfLifeDays: number|null }} window
 * @property {(week: number) => number} weekWeight
 * @property {number[]|null} serverOnline  mean of the persons' raw onlineProb (prior of onlineProb)
 * @property {number[]|null} serverOpener  mean of the persons' raw opener rates
 * @property {number[]|null} serverBucket  turn-length distribution of the server (prior of the person's)
 */

const DEFAULT_BUCKETS = Object.freeze([0.35, 0.35, 0.2, 0.07, 0.03]);

/**
 * PersonStats (validated by the caller). `server` is the finalized server stats used as prior (null when
 * finalizing the server itself).
 * @param {PersonAcc} a
 * @param {PersonStats|null} server
 * @param {FinalizeMeta} meta
 * @returns {PersonStats}
 */
function finalizeStats(a, server, meta) {
  const S = server;
  const bucketOwn = shrinkDist(a.bucketAll, meta.serverBucket ?? DEFAULT_BUCKETS);
  /** @type {Record<string, number[]>} */
  const byCtx = {};
  for (const c of CTX_TYPES) byCtx[c] = roundAll(shrinkDist(a.byCtx[c], bucketOwn));
  /** @type {Record<string, number[]>} */
  const partsByBucket = {};
  /** @type {Record<string, number>} */
  const medianCharsByBucket = {};
  const defaultChars = { XS: 8, S: 28, M: 70, L: 160, XL: 320 };
  for (const b of BUCKETS) {
    const prior = S?.partsByBucket[b] ?? [0.7, 0.2, 0.07, 0.03];
    partsByBucket[b] = roundAll(shrinkDist(a.partsByBucket[b], prior));
    const s = a.charsByBucket[b];
    const own = s.count ? s.quantile(0.5) : NaN;
    const pr = S?.length.medianCharsByBucket[b] ?? defaultChars[b];
    medianCharsByBucket[b] = Math.round(Number.isFinite(own) ? (s.n * own + 10 * pr) / (s.n + 10) : pr);
  }

  const online = onlineRaw(a, meta.weekWeight);
  const onlinePrior = meta.serverOnline ?? online.prob;
  const onlineProb = online.prob.map((p, i) => r4(clamp((p * online.weeks + 10 * onlinePrior[i]) / (online.weeks + 10), 0, 1)));
  const openerRaw = a.openerHow.map((x) => (online.weeks > 0 ? x / online.weeks : 0));
  const openerPrior = meta.serverOpener ?? openerRaw;
  const openerRatePerHour = openerRaw.map((x, i) => round((x * online.weeks + 10 * openerPrior[i]) / (online.weeks + 10), 5));

  const typing = typingFit(a.typingPairs) ?? S?.typing ?? { cps: 5, overheadMs: 1200 };
  const reactAll = a.reactSeen;
  const reactRate = reactAll.n > 0 ? shrink(reactAll.k, reactAll.n, S?.reactions.perSeen ?? 0.01) : (S?.reactions.perSeen ?? 0.01);
  /** @type {Record<string, { lift: number, emojis: { key: string, p: number }[] }>} */
  const byClass = {};
  let pileK = 0;
  let pileN = 0;
  let pileExpected = 0;
  for (const c of REACT_CLASSES) {
    const rc = a.reactByClass[c];
    const pc = rc.n > 0 ? shrink(rc.k, rc.n, reactRate) : reactRate;
    const serverEmojis = S?.reactions.byClass[c]?.emojis ?? [];
    const own = emojiDist(a.reactEmojiByClass[c], a.reactEmoji, 6);
    byClass[c] = {
      lift: r4(reactRate > 0 ? pc / reactRate : 1),
      emojis: own.length ? own : serverEmojis,
    };
    const pile = a.pileByClass[c];
    pileK += pile.k;
    pileN += pile.n;
    pileExpected += pile.n * pc;
  }
  const pileOnLift = pileOnLiftOf(pileK, pileN, pileExpected);
  // G9 review: the rate on the messages the person did not see while engaged (lurking reactions), and that rate per unit of
  // the person's online probability at the message's hour (the runtime multiplies it by the hour's onlineProb)
  const idleRate = a.reactIdle.n > 0 ? shrink(a.reactIdle.k, a.reactIdle.n, S?.reactions.perIdle ?? reactRate) : (S?.reactions.perIdle ?? reactRate);
  const idleAround = idleAroundOf(idleRate, a.reactIdleHow, onlineProb);

  // affinity: replies / exposure, normalized to mean 1, shrunk toward 1 with n/(n + 50)
  /** @type {Record<string, number>} */
  const affinity = {};
  const ratios = [...a.affinity.entries()].filter(([, e]) => e.exposure > 0).map(([q, e]) => /** @type {[string, number, number]} */ ([q, e.replies / e.exposure, e.exposure]));
  const meanRatio = ratios.length ? ratios.reduce((s, [, r]) => s + r, 0) / ratios.length : 0;
  if (meanRatio > 0) {
    const shrunk = ratios.map(([q, r, n]) => /** @type {[string, number]} */ ([q, 1 + (r / meanRatio - 1) * (n / (n + PRIOR_N))]));
    const m = shrunk.reduce((s, [, v]) => s + v, 0) / shrunk.length;
    for (const [q, v] of shrunk.sort((x, y) => (x[0] < y[0] ? -1 : 1))) affinity[q] = r4(Math.max(0, v / m));
  }

  // variants: the server keeps the canonical forms seen ≥ 20 times; a person's distribution is shrunk toward it
  /** @type {Record<string, Record<string, number>>} */
  const variants = {};
  const canons = S ? Object.keys(S.variants) : [...a.variants.entries()].filter(([, c]) => c.n >= 20).map(([k]) => k);
  for (const canon of canons.sort()) {
    const own = a.variants.get(canon) ?? new Counter();
    const prior = S?.variants[canon] ?? {};
    const forms = [...new Set([...own.m.keys(), ...Object.keys(prior)])].sort();
    if (forms.length === 0) continue;
    const dist = S ? shrinkDist(forms.map((f) => own.m.get(f) ?? 0), forms.map((f) => prior[f] ?? 0)) : normalize(forms.map((f) => own.m.get(f) ?? 0));
    /** @type {Record<string, number>} */
    const out = {};
    forms.forEach((f, i) => {
      if (dist[i] >= 0.005) out[f] = r4(dist[i]);
    });
    if (Object.keys(out).length) variants[canon] = out;
  }

  const laughFormsOwn = a.laughForms.n >= 5 ? a.laughForms.top(12, 0.01) : [];
  const laughForms = laughFormsOwn.length ? Object.fromEntries(laughFormsOwn) : { ...(S?.laughs.forms ?? { mdr: 1 }) };
  const emojiP95 = a.emojiCount.count >= 5 ? a.emojiCount.quantile(0.95) : (S?.emoji.p95PerMsg ?? 1);

  /** @type {Record<string, string[]>} */
  const aliasesUsedFor = {};
  for (const [q, c] of [...a.aliasUse.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1))) {
    if (c.n < 3) continue;
    const forms = [...c.m.entries()].filter(([, n]) => n >= 2 && n / c.n >= 0.05).sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1)).slice(0, 5);
    if (forms.length) aliasesUsedFor[q] = forms.map(([f]) => f);
  }

  /** @type {PersonStats} */
  const st = {
    version: 1,
    personId: meta.personId,
    inputHash: meta.inputHash,
    window: meta.window,
    counts: { messages: a.messages, turns: a.turns, recent540d: a.recent540 },
    activity: { how: howShape(a.how, S ? S.activity.how : null), onlineProb },
    bursts: {
      intraGapMs: curve(a.intraGap, S?.bursts.intraGapMs ?? null, DEFAULT_Q.intraGapMs),
      sizeDist: roundAll(shrinkDist(a.sizes, S?.bursts.sizeDist ?? [0.65, 0.2, 0.08, 0.07])),
    },
    latency: {
      addressed: curve(a.latency.addressed, S?.latency.addressed ?? null, DEFAULT_Q.addressed),
      engaged: curve(a.latency.engaged, S?.latency.engaged ?? null, DEFAULT_Q.engaged),
      cold: curve(a.latency.cold, S?.latency.cold ?? null, DEFAULT_Q.cold),
      late: {
        rate: rate(a.lateRate, S?.latency.late.rate, 0.1),
        delayMs: curve(a.lateDelay, S?.latency.late.delayMs ?? null, DEFAULT_Q.lateDelayMs),
      },
    },
    typing,
    answerWhenAddressedEngaged: rate(a.answerAE, S?.answerWhenAddressedEngaged, 0.6),
    overlapRate: rate(a.overlap, S?.overlapRate, 0.05),
    replyRate: { adjacent: rate(a.replyAdj, S?.replyRate.adjacent, 0.1), nonAdjacent: rate(a.replyNonAdj, S?.replyRate.nonAdjacent, 0.4) },
    mentionRate: rate(a.mention, S?.mentionRate, 0.02),
    length: {
      words: curve(a.words, S?.length.words ?? null, DEFAULT_Q.words, 2),
      chars: curve(a.chars, S?.length.chars ?? null, DEFAULT_Q.chars, 1),
      p99Tokens: Math.round(a.turnTokens.count >= 20 ? a.turnTokens.quantile(0.99) : (S?.length.p99Tokens ?? 80)),
      medianCharsByBucket: /** @type {Record<Bucket, number>} */ (medianCharsByBucket),
      byCtx: /** @type {Record<CtxType, number[]>} */ (byCtx),
    },
    partsByBucket: /** @type {Record<Bucket, number[]>} */ (partsByBucket),
    casing: { lowerStart: rate(a.lowerStart, S?.casing.lowerStart, 0.7), allCapsMsg: rate(a.allCaps, S?.casing.allCapsMsg, 0.02) },
    punct: {
      endPeriod: rate(a.endPeriod, S?.punct.endPeriod, 0.05),
      endQuestionGivenQ: rate(a.endQGivenQ, S?.punct.endQuestionGivenQ, 0.6),
      spaceBeforeQ: rate(a.spaceBeforeQ, S?.punct.spaceBeforeQ, 0.3),
      multiExcl: rate(a.multiExcl, S?.punct.multiExcl, 0.02),
      ellipsis: rate(a.ellipsis, S?.punct.ellipsis, 0.04),
      curlyApostrophe: rate(a.curly, S?.punct.curlyApostrophe, 0.02),
    },
    accentOmission: rate(a.accent, S?.accentOmission, 0.3),
    negationNeKeep: rate(a.negKeep, S?.negationNeKeep, 0.1),
    variants,
    laughs: { rate: rate(a.laughMsg, S?.laughs.rate, 0.1), forms: laughForms, allCapsShare: rate(a.laughCaps, S?.laughs.allCapsShare, 0.05) },
    emoji: {
      rate: rate(a.emojiMsg, S?.emoji.rate, 0.05),
      p95PerMsg: round(Math.max(1, emojiP95), 2),
      repertoire: emojiDist(a.emojiKeys, null, 20),
    },
    rates: /** @type {PersonStats['rates']} */ (Object.fromEntries(RATE_KEYS.map((k) => [k, rate(a.rates[k], S?.rates[k], 0.01)]))),
    reactions: {
      perSeen: r4(reactRate),
      perIdle: r4(idleRate),
      idleAround: r4(idleAround),
      byClass: /** @type {PersonStats['reactions']['byClass']} */ (byClass),
      pileOnLift: r4(pileOnLift),
      pileSame: rate(a.pileSame, S?.reactions.pileSame, 0.5),
    },
    affinity,
    initiative: {
      openerRatePerHour,
      quietGapMinMedian: round(a.openerGapMin.count ? a.openerGapMin.quantile(0.5) : (S?.initiative.quietGapMinMedian ?? 120), 1),
      pingRate: rate(a.openerPing, S?.initiative.pingRate, 0.02),
    },
    aliasesUsedFor,
  };
  if (a.fatigue.count >= 10) st.fatigue = { p90Per10Min: Math.max(1, Math.round(a.fatigue.quantile(0.9))) };
  // G10: the opener table (openerShares) and how the person writes two sentences in one message (forms.js joinSepOf)
  const openers = openerShares(a, S);
  if (openers) st.openers = openers;
  st.joins = {
    period: rate(a.joinPeriod, S?.joins?.period, 0.02),
    comma: rate(a.joinComma, S?.joins?.comma, 0.15),
    upper: rate(a.joinUpper, S?.joins?.upper, 0.9),
  };
  return st;
}

/** Turn-length distribution (XS..XL) of the persons' turns on the server (prior of each person's). @param {PersonAcc} server */
function bucketShares(server) {
  return server.turns > 0 ? normalize(server.bucketAll) : DEFAULT_BUCKETS.slice();
}

/**
 * Server mean of 168-value arrays (persons' raw onlineProb or opener rates).
 * @param {number[][]} arrays
 */
function meanArrays(arrays) {
  if (arrays.length === 0) return null;
  return zeros(168).map((_, i) => arrays.reduce((s, a) => s + a[i], 0) / arrays.length);
}

module.exports = {
  CTX_TYPES, REACT_CLASSES, RATE_KEYS, DEFAULT_Q, Sample, Rate, Counter, PersonAcc, finalizeStats, typingFit, onlineRaw,
  meanArrays, geometricQ, bucketShares, pileOnLiftOf, idleAroundOf, openerShares, OPENER_VOCAB_MIN, OPENER_OWN_MIN,
};

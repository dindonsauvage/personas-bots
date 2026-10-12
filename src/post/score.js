'use strict';
/**
 * Step 8 (SPEC §14): candidate score
 *   S = 1.0·lmZ + 0.8·featLL + 0.6·planFit − 1.0·ticOver − 1.0·rep − 0.8·assistantese − 2.0·echo
 * The weights are the config's `generation.scoreWeights` (AMENDMENTS A11.5: set by the DEV ablation, the char-LM
 * weight and the echo penalty included); WEIGHTS below are its defaults, a missing key falls back to them.
 * - echo (REPORT2 P1 item 8, post/echo.js): the share of the candidate's content words taken from the message it
 *   answers, above the person's own mean share on their real replies (train); 0 when not above. A one-word reply
 *   that repeats the last message's word costs ≈ 1.8, a long reply with one borrowed word ≈ 0.1;
 * - lmZ: mean per-symbol log P_person − log P_server under two order-4 Witten–Bell char LMs, z-scored with the
 *   person LM's mu/sd (measured on dev replies with `meanLogRatio`), clamped to [−5, 5];
 * - featLL: log-likelihood of (word bucket, parts, first-letter casing, final period, emoji count, laughs) under
 *   the person's stats;
 * - planFit: 1 if the bucket matches the plan, 0.5 if adjacent, else 0;
 * - assistantese: hits of the assistantese lexicon.
 *
 * CharLm format (§20): `ctx[h][c]` = count of symbol c after history h, for every history of 0 to order−1
 * symbols ("" = unigram); `total[h]` = Σ_c ctx[h][c]; `wb[h]` = number of distinct c (Witten–Bell T(h)).
 * Each message is one sequence: (order−1) × BOS, its code points (rare ones → UNK), then EOS.
 * P(c|h) = (C(h,c) + T(h)·P(c|h⁻)) / (C(h) + T(h)), recursively down to a uniform over vocab ∪ {EOS, UNK};
 * a missing (pruned) history falls back to the shorter one. `trainCharLm` builds the same format, so the
 * pipeline (step 06) reuses it.
 */

/** @typedef {import('../types').CharLm} CharLm */
/** @typedef {import('../types').PersonStats} PersonStats */
/** @typedef {import('../types').Plan} Plan */

const { countWords, bucketOf, bucketIndex, isGifSlot, emojiTokens, fold, escapeRe } = require('./text');
const { laughReFor } = require('./idiolect');

const BOS = '\u0002';
const EOS = '\u0003';
const UNK = '\u001a';
const SPECIAL_RE = /[\u0002\u0003\u001a]/g;

/**
 * Weights of the S terms (the penalties are subtracted). The defaults of `generation.scoreWeights`
 * (src/data/schemas.js holds the same numbers; a test keeps them equal).
 * @typedef {{ lmZ: number, featLL: number, planFit: number, ticOver: number, rep: number, assistantese: number, echo: number }} ScoreWeights
 */
/** @type {Readonly<ScoreWeights>} */
const WEIGHTS = Object.freeze({ lmZ: 1.0, featLL: 0.8, planFit: 0.6, ticOver: 1.0, rep: 1.0, assistantese: 0.8, echo: 2.0 });

/**
 * The weights S uses: WEIGHTS, with each finite weight of `w` instead (unknown keys ignored).
 * @param {Partial<ScoreWeights>|null|undefined} w
 * @returns {Readonly<ScoreWeights>}
 */
function weightsOf(w) {
  if (!w) return WEIGHTS;
  /** @type {ScoreWeights} */
  const out = { ...WEIGHTS };
  for (const k of /** @type {(keyof ScoreWeights)[]} */ (Object.keys(WEIGHTS))) {
    const v = w[k];
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  }
  return out;
}
const LMZ_CLAMP = 5;
const EPS = 1e-3;

/** Fallback when no assistantese lexicon is injected (the committed one lives in src/core/lexicons). */
const DEFAULT_ASSISTANTESE = [
  'hesite pas', 'hesitez pas', 'je suis la pour', "en tant qu'", 'excellente question', 'bonne question',
  'il est important de', 'en resume', "j'espere que", 'je comprends ton', 'je comprends que', 'absolument',
  "c'est une question", 'voici quelques', 'cependant', 'neanmoins', 'par ailleurs', 'en conclusion',
];

// ───────────────────────────── char LM: training ─────────────────────────────

/**
 * @typedef {object} TrainOptions
 * @property {number} [minCharCount]  rarer code points become UNK (default 2)
 * @property {number} [maxContexts]  pruning: keep the most frequent histories (default 200 000; "" and 1-symbol
 *   histories are always kept)
 */

/**
 * Trains an order-4 Witten–Bell char LM. Pure; mu = 0 and sd = 1 until the caller measures them on dev replies.
 * @param {Iterable<string>} texts one message per item
 * @param {TrainOptions} [opts]
 * @returns {CharLm}
 */
function trainCharLm(texts, opts = {}) {
  const order = 4;
  const minCount = opts.minCharCount ?? 2;
  const maxContexts = opts.maxContexts ?? 200_000;
  const all = [...texts].map((t) => String(t).replace(SPECIAL_RE, ''));

  /** @type {Map<string, number>} */
  const freq = new Map();
  for (const t of all) for (const ch of t) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  const vocabArr = [...freq].filter(([, n]) => n >= minCount).map(([c]) => c).sort();
  const vocab = new Set(vocabArr);

  /** @type {Record<string, Record<string, number>>} */
  const ctx = Object.create(null);
  for (const t of all) {
    const seq = toSymbols(t, vocab, order);
    for (let i = order - 1; i < seq.length; i++) {
      for (let k = 0; k < order; k++) {
        const h = seq.slice(i - k, i).join('');
        const row = (ctx[h] ??= Object.create(null));
        row[seq[i]] = (row[seq[i]] ?? 0) + 1;
      }
    }
  }

  let keys = Object.keys(ctx);
  /** @type {Record<string, number>} */
  const totals = Object.create(null);
  for (const h of keys) totals[h] = Object.values(ctx[h]).reduce((a, b) => a + b, 0);
  if (keys.length > maxContexts) {
    const short = keys.filter((h) => Array.from(h).length <= 1);
    const long = keys.filter((h) => Array.from(h).length > 1).sort((a, b) => totals[b] - totals[a] || (a < b ? -1 : 1));
    keys = [...short, ...long.slice(0, Math.max(0, maxContexts - short.length))];
  }
  keys.sort();

  /** @type {CharLm} */
  const lm = { order, vocab: vocabArr.join(''), ctx: {}, total: {}, wb: {}, mu: 0, sd: 1 };
  for (const h of keys) {
    lm.ctx[h] = Object.fromEntries(Object.entries(ctx[h]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    lm.total[h] = totals[h];
    lm.wb[h] = Object.keys(ctx[h]).length;
  }
  return lm;
}

/**
 * @param {string} text
 * @param {Set<string>} vocab
 * @param {number} order
 * @returns {string[]} BOS × (order − 1), symbols, EOS
 */
function toSymbols(text, vocab, order) {
  /** @type {string[]} */
  const seq = Array(order - 1).fill(BOS);
  for (const ch of String(text).replace(SPECIAL_RE, '')) seq.push(vocab.has(ch) ? ch : UNK);
  seq.push(EOS);
  return seq;
}

// ───────────────────────────── char LM: scoring ─────────────────────────────

/** @type {WeakMap<CharLm, Set<string>>} */
const VOCAB_CACHE = new WeakMap();

/** @param {CharLm} lm */
function vocabOf(lm) {
  let v = VOCAB_CACHE.get(lm);
  if (!v) {
    v = new Set(Array.from(lm.vocab));
    VOCAB_CACHE.set(lm, v);
  }
  return v;
}

/**
 * P(c | history) with Witten–Bell interpolation.
 * @param {CharLm} lm
 * @param {string[]} history the preceding symbols (only the last order − 1 are used)
 * @param {string} c
 */
function charProb(lm, history, c) {
  let p = 1 / (vocabOf(lm).size + 2);
  const maxK = Math.min(lm.order - 1, history.length);
  for (let k = 0; k <= maxK; k++) {
    const h = history.slice(history.length - k).join('');
    const row = lm.ctx[h];
    if (!row) continue;
    const n = lm.total[h] ?? Object.values(row).reduce((a, b) => a + b, 0);
    const t = lm.wb[h] ?? Object.keys(row).length;
    if (n + t <= 0) continue;
    p = ((row[c] ?? 0) + t * p) / (n + t);
  }
  return p;
}

/**
 * Natural-log probability of one message under the LM.
 * @param {CharLm} lm
 * @param {string} text
 * @returns {{ logp: number, n: number }} n = number of predicted symbols (code points + EOS)
 */
function logProb(lm, text) {
  const seq = toSymbols(text, vocabOf(lm), lm.order);
  let logp = 0;
  for (let i = lm.order - 1; i < seq.length; i++) logp += Math.log(charProb(lm, seq.slice(i - lm.order + 1, i), seq[i]));
  return { logp, n: seq.length - (lm.order - 1) };
}

/**
 * Mean per-symbol log-ratio log P_person − log P_server over the given messages (each line is one message).
 * The pipeline uses this same function to measure mu/sd on dev replies and anchor typicality.
 * @param {string|string[]} lines
 * @param {CharLm} personLm
 * @param {CharLm} serverLm
 */
function meanLogRatio(lines, personLm, serverLm) {
  let diff = 0;
  let n = 0;
  for (const l of Array.isArray(lines) ? lines : [lines]) {
    const a = logProb(personLm, l);
    const b = logProb(serverLm, l);
    diff += a.logp - b.logp;
    n += a.n;
  }
  return n ? diff / n : 0;
}

/**
 * @param {string[]} lines
 * @param {CharLm|null|undefined} personLm
 * @param {CharLm|null|undefined} serverLm
 */
function lmZ(lines, personLm, serverLm) {
  const texts = lines.filter((l) => !isGifSlot(l));
  if (!personLm || !serverLm || texts.length === 0) return 0;
  const z = (meanLogRatio(texts, personLm, serverLm) - personLm.mu) / (personLm.sd > 0 ? personLm.sd : 1);
  return Math.max(-LMZ_CLAMP, Math.min(LMZ_CLAMP, z));
}

// ───────────────────────────── stylometric features ─────────────────────────────

/**
 * Linear-interpolated CDF from 21 quantiles (q0 … q100).
 * @param {number[]} q
 * @param {number} x
 */
function cdfFromQuantiles(q, x) {
  if (!q.length || x < q[0]) return 0;
  if (x >= q[q.length - 1]) return 1;
  for (let i = 1; i < q.length; i++) {
    if (x < q[i]) {
      const lo = q[i - 1];
      const span = q[i] - lo;
      const frac = span > 0 ? (x - lo) / span : 1;
      return (i - 1 + frac) / (q.length - 1);
    }
  }
  return 1;
}

/** Upper word count of each bucket (XL is open). */
const BUCKET_MAX = [3, 8, 20, 45, Infinity];

/**
 * @param {number[]} wordsQ
 * @returns {number[]} P(XS..XL)
 */
function bucketProbsFromQuantiles(wordsQ) {
  let prev = 0;
  return BUCKET_MAX.map((max) => {
    const c = max === Infinity ? 1 : cdfFromQuantiles(wordsQ, max + 0.5);
    const p = c - prev;
    prev = c;
    return p;
  });
}

/** @param {number} p */
const lg = (p) => Math.log(Math.max(EPS, Math.min(1, p)));
/** @param {number[]} xs */
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/** Floor of the GIF rate in the GIF-only featLL (A7.7), so a person with no measured GIF is not −∞. */
const GIF_RATE_FLOOR = 0.005;

/**
 * Sum of six log-likelihood terms; line-level features are averaged over lines so a 3-part reply is not
 * penalised three times.
 * A GIF-only candidate (AMENDMENTS A7.7) scores log(max(rates.gif, 0.005)): a GIF must not beat a text answer just
 * because it has no text to judge. In a media or banter context (where a GIF is a natural answer) it scores 0.
 * @param {string[]} lines
 * @param {PersonStats} stats
 * @param {Plan|null} [plan]
 */
function featLL(lines, stats, plan) {
  const texts = lines.filter((l) => !isGifSlot(l));
  if (texts.length === 0) {
    if (lines.length === 0 || plan?.ctxType === 'media' || plan?.ctxType === 'banter') return 0;
    return Math.log(Math.max(stats.rates?.gif ?? 0, GIF_RATE_FLOOR));
  }
  const bucket = bucketOf(texts.reduce((s, l) => s + countWords(l), 0));
  const bi = bucketIndex(bucket);
  const byCtx = plan ? stats.length.byCtx[plan.ctxType] : undefined;
  const pBucket = (byCtx ?? bucketProbsFromQuantiles(stats.length.words))[bi] ?? 0;
  let ll = lg(pBucket);
  ll += lg(stats.partsByBucket[bucket]?.[Math.min(4, lines.length) - 1] ?? 0);

  const casing = texts
    .map((l) => /^\p{L}/u.exec(l)?.[0])
    .filter((c) => c !== undefined)
    .map((c) => (c === c.toLowerCase() ? lg(stats.casing.lowerStart) : lg(1 - stats.casing.lowerStart)));
  ll += mean(casing);

  const periods = texts
    .filter((l) => /[\p{L}\p{N}]$|(?<![.…])\.$/u.test(l))
    .map((l) => (/(?<![.…])\.$/.test(l) ? lg(stats.punct.endPeriod) : lg(1 - stats.punct.endPeriod)));
  ll += mean(periods);

  ll += mean(texts.map((l) => lg(emojiCountProb(emojiTokens(l).length, stats.emoji))));

  const laughLines = texts.map((l) => [...l.matchAll(laughReFor(stats.laughs.forms))].map((m) => m[0]));
  ll += mean(laughLines.map((ls) => lg(ls.length ? stats.laughs.rate : 1 - stats.laughs.rate)));
  const forms = laughLines.flat();
  if (forms.length) ll += mean(forms.map((f) => lg(laughFormProb(f, stats.laughs.forms))));
  return ll;
}

/**
 * P(k emojis in a message): 1 − rate for 0, then a geometric tail (ratio 0.3); counts above p95 are 10× rarer.
 * @param {number} k
 * @param {PersonStats['emoji']} emoji
 */
function emojiCountProb(k, emoji) {
  const rate = Math.min(1, Math.max(0, emoji.rate));
  if (k === 0) return 1 - rate;
  const p = rate * 0.7 * Math.pow(0.3, k - 1);
  return k > Math.max(1, Math.ceil(emoji.p95PerMsg)) ? p / 10 : p;
}

/**
 * @param {string} form
 * @param {Record<string, number>} forms
 */
function laughFormProb(form, forms) {
  if (forms[form] !== undefined) return forms[form];
  const f = fold(form);
  return Object.entries(forms).reduce((s, [k, p]) => (fold(k) === f ? s + p : s), 0);
}

/**
 * @param {string[]} lines
 * @param {Plan|null} [plan]
 */
function planFit(lines, plan) {
  if (!plan) return 0;
  const texts = lines.filter((l) => !isGifSlot(l));
  const d = Math.abs(bucketIndex(bucketOf(texts.reduce((s, l) => s + countWords(l), 0))) - bucketIndex(plan.bucket));
  return d === 0 ? 1 : d === 1 ? 0.5 : 0;
}

/**
 * Compiles assistantese entries: folded phrases (word-bounded) or "/regex/".
 * @param {readonly string[]} terms
 * @returns {RegExp[]}
 */
function compileAssistantese(terms) {
  return terms.flatMap((t) => {
    try {
      if (t.length > 2 && t.startsWith('/') && t.endsWith('/')) return [new RegExp(t.slice(1, -1), 'giu')];
      const src = escapeRe(fold(t)).replace(/'/g, "['’]");
      return [new RegExp(`(?<![\\p{L}\\p{N}])${src}(?![\\p{L}\\p{N}])`, 'giu')];
    } catch {
      return [];
    }
  });
}

/** @type {WeakMap<readonly string[], RegExp[]>} */
const ASSISTANTESE_CACHE = new WeakMap();

/**
 * @param {string[]} lines
 * @param {readonly string[]} [terms]
 */
function assistanteseHits(lines, terms = DEFAULT_ASSISTANTESE) {
  let res = ASSISTANTESE_CACHE.get(terms);
  if (!res) {
    res = compileAssistantese(terms);
    ASSISTANTESE_CACHE.set(terms, res);
  }
  const text = fold(lines.filter((l) => !isGifSlot(l)).join('\n'));
  return res.reduce((n, re) => n + [...text.matchAll(re)].length, 0);
}

/** @type {WeakMap<readonly string[], string[]>} */
const NE_DROPPED = new WeakMap();

/**
 * G8 (moved here from post/pipeline.js by the G8 review, so that the person's real rate and the pipeline's quota count
 * the same phrases): the assistantese terms plus, for each one starting with « n' » (« n'hésite pas »), the form
 * idiolect leaves once it dropped the « ne » (« hésite pas », never after an apostrophe: « j'hésite pas » is not one) —
 * as /regex/ terms on the folded text (compileAssistantese).
 * @param {readonly string[]|undefined} terms
 * @returns {readonly string[]|undefined}
 */
function withNeDropped(terms) {
  if (!terms) return terms;
  let out = NE_DROPPED.get(terms);
  if (!out) {
    const extra = terms.filter((t) => /^n['’]\s*\p{L}/u.test(t)).map((t) => {
      const rest = t.replace(/^n['’]\s*/u, '').normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
      return `/(?<![\\p{L}\\p{N}'’])${rest.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/'/g, "['’]")}(?![\\p{L}\\p{N}])/`;
    });
    out = [...terms, ...extra];
    NE_DROPPED.set(terms, out);
  }
  return out;
}

// ───────────────────────────── total ─────────────────────────────

/**
 * @typedef {object} ScoreContext
 * @property {PersonStats} stats
 * @property {Plan|null} [plan]
 * @property {CharLm|null} [charLm]  the person's LM
 * @property {CharLm|null} [serverLm]
 * @property {readonly string[]} [assistantese]
 * @property {Partial<ScoreWeights>|null} [weights]  config `generation.scoreWeights` (A11.5); absent → WEIGHTS
 */

/**
 * @typedef {object} ScoreBreakdown
 * @property {number} lmZ
 * @property {number} featLL
 * @property {number} planFit
 * @property {number} ticOver
 * @property {number} rep
 * @property {number} assistantese
 * @property {number} echo
 * @property {number} S
 */

/**
 * @typedef {object} ScoredCandidate
 * @property {string[]} lines
 * @property {number} [ticOver]  from repetitionCheck
 * @property {number} [rep]  from repetitionCheck
 * @property {number} [assistantese]  hits already counted on an earlier form of the text (the pipeline counts them
 *   before idiolect too, since dropping `ne` turns « n'hésite pas » into « hésite pas »); the max is kept
 * @property {number} [echo]  post/echo.js echoExcess (the pipeline computes it: it knows the message answered)
 */

/**
 * @param {ScoredCandidate} cand
 * @param {ScoreContext} ctx
 * @returns {ScoreBreakdown}
 */
function scoreBreakdown(cand, ctx) {
  const parts = {
    lmZ: lmZ(cand.lines, ctx.charLm, ctx.serverLm),
    featLL: featLL(cand.lines, ctx.stats, ctx.plan),
    planFit: planFit(cand.lines, ctx.plan),
    ticOver: cand.ticOver ?? 0,
    rep: cand.rep ?? 0,
    assistantese: Math.max(cand.assistantese ?? 0, assistanteseHits(cand.lines, ctx.assistantese)),
    echo: Number.isFinite(cand.echo) ? Math.max(0, /** @type {number} */ (cand.echo)) : 0,
  };
  return { ...parts, S: totalOf(parts, ctx.weights) };
}

/**
 * S of a breakdown's terms under the given weights (WEIGHTS where absent): rescoring a candidate with other weights
 * needs no new char-LM pass (the A11.5 ablation rescores recorded candidates this way).
 * @param {Omit<ScoreBreakdown, 'S'>} parts
 * @param {Partial<ScoreWeights>|null} [weights]
 */
function totalOf(parts, weights) {
  const W = weightsOf(weights);
  return W.lmZ * parts.lmZ +
    W.featLL * parts.featLL +
    W.planFit * parts.planFit -
    W.ticOver * parts.ticOver -
    W.rep * parts.rep -
    W.assistantese * parts.assistantese -
    W.echo * parts.echo;
}

/**
 * @param {ScoredCandidate} cand
 * @param {ScoreContext} ctx
 */
const score = (cand, ctx) => scoreBreakdown(cand, ctx).S;

module.exports = {
  score,
  scoreBreakdown,
  totalOf,
  weightsOf,
  trainCharLm,
  charProb,
  logProb,
  meanLogRatio,
  lmZ,
  featLL,
  planFit,
  assistanteseHits,
  withNeDropped,
  cdfFromQuantiles,
  bucketProbsFromQuantiles,
  DEFAULT_ASSISTANTESE,
  WEIGHTS,
  GIF_RATE_FLOOR,
  BOS,
  EOS,
  UNK,
};

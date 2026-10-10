'use strict';
/**
 * Evaluation metrics of the turn-taking model (SPEC §8.3 report, §22.2): AUC, Brier score, ECE over 10 equal-width
 * bins (the reported one), ECE over 10 equal-count bins (diagnostic: with base rates of a few %, almost every
 * prediction falls in the first equal-width bin), calibration table. Weights are optional (default 1).
 */

/**
 * @typedef {object} Metrics
 * @property {number} n  rows
 * @property {number} nPos
 * @property {number} auc  NaN without both classes
 * @property {number} brier
 * @property {number} ece  10 equal-width bins
 * @property {number} eceMass  10 equal-count bins
 * @property {number} meanP  mean prediction
 * @property {number} rate  observed positive rate
 */

/**
 * Weighted AUC (probability that a random positive scores above a random negative, ties count ½).
 * @param {ArrayLike<number>} p @param {ArrayLike<number>} y @param {ArrayLike<number>|null} [w]
 */
function auc(p, y, w = null) {
  const n = p.length;
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => p[a] - p[b]);
  let negBelow = 0;
  let num = 0;
  let wPos = 0;
  let wNeg = 0;
  for (let s = 0; s < n;) {
    let e = s;
    while (e < n && p[order[e]] === p[order[s]]) e++;
    let gPos = 0;
    let gNeg = 0;
    for (let t = s; t < e; t++) {
      const i = order[t];
      const wi = w ? w[i] : 1;
      if (y[i]) gPos += wi;
      else gNeg += wi;
    }
    num += gPos * (negBelow + 0.5 * gNeg);
    negBelow += gNeg;
    wPos += gPos;
    wNeg += gNeg;
    s = e;
  }
  return wPos > 0 && wNeg > 0 ? num / (wPos * wNeg) : NaN;
}

/** @param {ArrayLike<number>} p @param {ArrayLike<number>} y @param {ArrayLike<number>|null} [w] */
function brier(p, y, w = null) {
  let s = 0;
  let W = 0;
  for (let i = 0; i < p.length; i++) {
    const wi = w ? w[i] : 1;
    const d = p[i] - y[i];
    s += wi * d * d;
    W += wi;
  }
  return W > 0 ? s / W : NaN;
}

/**
 * Calibration bins: equal-width over [0, 1] (`width`) or equal total weight in prediction order (`mass`).
 * @param {ArrayLike<number>} p @param {ArrayLike<number>} y @param {{ bins?: number, mode?: 'width'|'mass', w?: ArrayLike<number>|null }} [o]
 * @returns {{ lo: number, hi: number, n: number, weight: number, meanP: number, rate: number }[]}
 */
function calibration(p, y, o = {}) {
  const bins = o.bins ?? 10;
  const w = o.w ?? null;
  const acc = Array.from({ length: bins }, () => ({ lo: Infinity, hi: -Infinity, n: 0, weight: 0, sp: 0, sy: 0 }));
  if (o.mode === 'mass') {
    const order = Array.from({ length: p.length }, (_, i) => i).sort((a, b) => p[a] - p[b]);
    let W = 0;
    for (let i = 0; i < p.length; i++) W += w ? w[i] : 1;
    let cum = 0;
    for (const i of order) {
      const wi = w ? w[i] : 1;
      const b = Math.min(bins - 1, Math.floor(((cum + wi / 2) / W) * bins));
      cum += wi;
      add(acc[b], p[i], y[i], wi);
    }
  } else {
    for (let i = 0; i < p.length; i++) {
      const b = Math.min(bins - 1, Math.max(0, Math.floor(p[i] * bins)));
      add(acc[b], p[i], y[i], w ? w[i] : 1);
    }
  }
  return acc.map((a) => ({
    lo: a.n ? a.lo : NaN,
    hi: a.n ? a.hi : NaN,
    n: a.n,
    weight: a.weight,
    meanP: a.weight > 0 ? a.sp / a.weight : NaN,
    rate: a.weight > 0 ? a.sy / a.weight : NaN,
  }));
}

/**
 * @param {{ lo: number, hi: number, n: number, weight: number, sp: number, sy: number }} a
 * @param {number} p @param {number} y @param {number} w
 */
function add(a, p, y, w) {
  a.lo = Math.min(a.lo, p);
  a.hi = Math.max(a.hi, p);
  a.n++;
  a.weight += w;
  a.sp += w * p;
  a.sy += w * y;
}

/**
 * Expected calibration error: Σ_b (W_b / W) |rate_b − meanP_b|.
 * @param {ArrayLike<number>} p @param {ArrayLike<number>} y @param {{ bins?: number, mode?: 'width'|'mass', w?: ArrayLike<number>|null }} [o]
 */
function ece(p, y, o = {}) {
  const table = calibration(p, y, o);
  const W = table.reduce((s, b) => s + b.weight, 0);
  if (!(W > 0)) return NaN;
  return table.reduce((s, b) => s + (b.weight > 0 ? (b.weight / W) * Math.abs(b.rate - b.meanP) : 0), 0);
}

/**
 * Every metric at once.
 * @param {ArrayLike<number>} p @param {ArrayLike<number>} y @param {ArrayLike<number>|null} [w]
 * @returns {Metrics}
 */
function evaluate(p, y, w = null) {
  let nPos = 0;
  let sp = 0;
  let sy = 0;
  let W = 0;
  for (let i = 0; i < p.length; i++) {
    const wi = w ? w[i] : 1;
    if (y[i]) nPos++;
    sp += wi * p[i];
    sy += wi * y[i];
    W += wi;
  }
  return {
    n: p.length,
    nPos,
    auc: auc(p, y, w),
    brier: brier(p, y, w),
    ece: ece(p, y, { w, mode: 'width' }),
    eceMass: ece(p, y, { w, mode: 'mass' }),
    meanP: W > 0 ? sp / W : NaN,
    rate: W > 0 ? sy / W : NaN,
  };
}

module.exports = { auc, brier, ece, calibration, evaluate };

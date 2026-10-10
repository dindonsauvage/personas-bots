'use strict';
/**
 * AMENDMENTS A9.3 helpers of step 10: recency weights of the fit, the per-person recalibration (intercept + slope on
 * the model's logit) and the weighted log-loss used to choose the half-life on the last train quarter. Pure functions
 * over the RowStore (fit/rows.js); no I/O, no randomness.
 */
const { sigmoid } = require('./irls');

const DAY_MS = 86_400_000;

/**
 * Row weights × 0.5^(age / halfLifeDays) for the given rows, age = refTs − row time (≥ 0); the other rows keep their
 * weight. halfLifeDays null = no recency weighting (a plain copy).
 * @param {{ n: number, wt: Float32Array, ts: Float64Array }} rows
 * @param {ArrayLike<number>} idx
 * @param {number} refTs
 * @param {number|null} halfLifeDays
 * @returns {Float32Array}
 */
function recencyWeights(rows, idx, refTs, halfLifeDays) {
  const out = rows.wt.slice(0, rows.n);
  if (halfLifeDays === null) return out;
  const scale = halfLifeDays * DAY_MS;
  for (let r = 0; r < idx.length; r++) {
    const i = idx[r];
    out[i] = rows.wt[i] * Math.pow(0.5, Math.max(0, refTs - rows.ts[i]) / scale);
  }
  return out;
}

/**
 * @typedef {object} Recal  logit h = a + s · z (z = the model's logit)
 * @property {number} a
 * @property {number} s
 * @property {number} n  rows
 * @property {number} nPos
 */

/**
 * Per-person recalibration: penalized logistic regression of y on (1, z) over the person's rows, penalty
 * ½ λ (a² + (s − 1)²) toward the identity (a thin person keeps the model as it is). Newton, ≤ 50 steps.
 * @param {ArrayLike<number>} z  the model's logit, indexed by row
 * @param {{ y: Uint8Array, wt: ArrayLike<number>, person: Int16Array }} rows
 * @param {ArrayLike<number>} idx  rows to fit on
 * @param {number} nPersons
 * @param {number} lambda
 * @returns {Recal[]}  one per person index
 */
function fitRecalibration(z, rows, idx, nPersons, lambda) {
  /** @type {number[][]} */
  const lists = Array.from({ length: nPersons }, () => []);
  for (let r = 0; r < idx.length; r++) {
    const i = idx[r];
    if (rows.person[i] >= 0) lists[rows.person[i]].push(i);
  }
  return lists.map((list) => {
    let a = 0;
    let s = 1;
    let nPos = 0;
    for (const i of list) nPos += rows.y[i];
    for (let it = 0; it < 50 && list.length; it++) {
      let ga = -lambda * a;
      let gs = -lambda * (s - 1);
      let haa = lambda;
      let has = 0;
      let hss = lambda;
      for (const i of list) {
        const zi = z[i];
        const h = sigmoid(a + s * zi);
        const w = rows.wt[i];
        const res = w * (rows.y[i] - h);
        const q = w * h * (1 - h);
        ga += res;
        gs += res * zi;
        haa += q;
        has += q * zi;
        hss += q * zi * zi;
      }
      const det = haa * hss - has * has;
      if (!(det > 0)) break;
      let da = (hss * ga - has * gs) / det;
      let ds = (haa * gs - has * ga) / det;
      const big = Math.max(Math.abs(da), Math.abs(ds));
      if (big > 2) {
        da *= 2 / big;
        ds *= 2 / big;
      }
      a += da;
      s += ds;
      if (Math.abs(da) + Math.abs(ds) < 1e-10) break;
    }
    return { a, s, n: list.length, nPos };
  });
}

/**
 * Applies a recalibration to logits: σ(a_P + s_P · z) (σ(z) for a row without a person or without a recalibration).
 * @param {ArrayLike<number>} z @param {{ person: Int16Array }} rows @param {ArrayLike<number>} idx
 * @param {(Recal|null)[]|null} recal  per person index
 * @returns {Float64Array}  aligned with idx
 */
function probabilities(z, rows, idx, recal) {
  const out = new Float64Array(idx.length);
  for (let r = 0; r < idx.length; r++) {
    const i = idx[r];
    const c = recal && rows.person[i] >= 0 ? recal[rows.person[i]] : null;
    out[r] = sigmoid(c ? c.a + c.s * z[i] : z[i]);
  }
  return out;
}

/**
 * Weighted mean log-loss of probabilities `p` (aligned with idx).
 * @param {ArrayLike<number>} p @param {{ y: Uint8Array, wt: ArrayLike<number> }} rows @param {ArrayLike<number>} idx
 */
function logLoss(p, rows, idx) {
  let s = 0;
  let W = 0;
  for (let r = 0; r < idx.length; r++) {
    const i = idx[r];
    const q = Math.min(Math.max(p[r], 1e-12), 1 - 1e-12);
    const w = rows.wt[i];
    s -= w * (rows.y[i] ? Math.log(q) : Math.log(1 - q));
    W += w;
  }
  return W > 0 ? s / W : NaN;
}

module.exports = { recencyWeights, fitRecalibration, probabilities, logLoss, DAY_MS };

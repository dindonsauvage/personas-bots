'use strict';
/**
 * Training/evaluation rows of the turn-taking model (SPEC §8.3), in growable typed arrays: one row = one settled
 * burst × one person. Features are kept raw (FEATURE_NAMES order, float32); standardization is applied by the fit
 * and by the live scorer from the model's `norm`.
 */

/** Row split codes. */
const SPLITS = Object.freeze(/** @type {const} */ (['train', 'dev', 'test']));
/** @typedef {typeof SPLITS[number]} SplitName */

class RowStore {
  /** @param {number} k features per row @param {number} [capacity] */
  constructor(k, capacity = 1 << 16) {
    this.k = k;
    this.n = 0;
    this.cap = capacity;
    this.X = new Float32Array(capacity * k);
    this.y = new Uint8Array(capacity);
    this.wt = new Float32Array(capacity);
    this.person = new Int16Array(capacity);
    this.split = new Uint8Array(capacity);
    /** row time: the burst's tick time (UTC ms) */
    this.ts = new Float64Array(capacity);
  }

  grow() {
    const cap = this.cap * 2;
    const X = new Float32Array(cap * this.k);
    X.set(this.X);
    const y = new Uint8Array(cap);
    y.set(this.y);
    const wt = new Float32Array(cap);
    wt.set(this.wt);
    const person = new Int16Array(cap);
    person.set(this.person);
    const split = new Uint8Array(cap);
    split.set(this.split);
    const ts = new Float64Array(cap);
    ts.set(this.ts);
    Object.assign(this, { cap, X, y, wt, person, split, ts });
  }

  /**
   * @param {ArrayLike<number>} x  raw features (length k)
   * @param {0|1} y @param {number} wt @param {number} person index @param {SplitName} split
   * @param {number} [ts] row time (UTC ms)
   */
  push(x, y, wt, person, split, ts = 0) {
    if (this.n === this.cap) this.grow();
    const i = this.n++;
    const off = i * this.k;
    for (let j = 0; j < this.k; j++) {
      const v = x[j];
      this.X[off + j] = Number.isFinite(v) ? v : 0;
    }
    this.y[i] = y;
    this.wt[i] = wt;
    this.person[i] = person;
    this.split[i] = SPLITS.indexOf(split);
    this.ts[i] = ts;
    return i;
  }

  /** Row indices of a split. @param {SplitName} name */
  indices(name) {
    const code = SPLITS.indexOf(name);
    let m = 0;
    for (let i = 0; i < this.n; i++) if (this.split[i] === code) m++;
    const out = new Int32Array(m);
    m = 0;
    for (let i = 0; i < this.n; i++) if (this.split[i] === code) out[m++] = i;
    return out;
  }
}

/**
 * Weighted mean and sd of every feature over the given rows (the population the fit sees: sub-sampled rows carry
 * their weight). A constant feature gets sd 1 (the live scorer treats sd 0 the same way).
 * @param {RowStore} rows @param {Int32Array} idx
 * @returns {{ mean: number[], sd: number[], degenerate: boolean[] }}
 */
function featureNorm(rows, idx) {
  const { k, X, wt } = rows;
  const s0 = new Float64Array(k);
  const s1 = new Float64Array(k);
  let W = 0;
  for (const i of idx) {
    const w = wt[i];
    W += w;
    const off = i * k;
    for (let j = 0; j < k; j++) s0[j] += w * X[off + j];
  }
  const mean = Array.from(s0, (v) => (W > 0 ? v / W : 0));
  for (const i of idx) {
    const w = wt[i];
    const off = i * k;
    for (let j = 0; j < k; j++) {
      const d = X[off + j] - mean[j];
      s1[j] += w * d * d;
    }
  }
  const sdRaw = Array.from(s1, (v) => (W > 0 ? Math.sqrt(v / W) : 0));
  const degenerate = sdRaw.map((v) => !(v > 1e-9));
  return { mean, sd: sdRaw.map((v, j) => (degenerate[j] ? 1 : v)), degenerate };
}

module.exports = { RowStore, SPLITS, featureNorm };

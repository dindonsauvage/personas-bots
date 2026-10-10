'use strict';
/**
 * Penalized logistic regression of SPEC §8.3, fitted by IRLS (Newton–Raphson on the penalized log-likelihood):
 *
 *   logit h = b0 + Σ_k w_k x̃_k + b'_P + Σ_{k∈D} δ_{P,k} x̃_k        (D = addr, aff, engaged)
 *
 * - x̃ = standardized features (the caller's mean/sd);
 * - b0 is the group intercept (not penalized); b'_P and δ_P are person offsets from the group, penalized with
 *   λ_P (10), so a thin person shrinks toward the group; w is penalized with λ_W (1);
 * - objective (minimized): −Σ_i wt_i [y_i log h_i + (1 − y_i) log(1 − h_i)] + ½ Σ_j λ_j β_j²;
 * - the person's intercept written to the model file is b_P = b0 + b'_P (defaultPerson.b = b0).
 * Rows without a person (index −1) only touch b0 and w. Deterministic (fixed row order, no randomness).
 */

/**
 * @typedef {object} FitData
 * @property {Float32Array} X  raw features, n × k row-major
 * @property {Uint8Array} y
 * @property {Float32Array} wt
 * @property {Int16Array} person  person index or −1
 * @property {Int32Array} idx  the rows to fit on
 * @property {number} k
 * @property {number[]} mean  standardization (length k)
 * @property {number[]} sd
 * @property {number} nPersons
 * @property {number[]} deltaIdx  feature columns with a per-person delta
 */

/**
 * @typedef {object} FitOptions
 * @property {number} [lambdaW]  default 1
 * @property {number} [lambdaP]  default 10
 * @property {number} [maxIter]  default 50
 * @property {number} [tol]  convergence: max |Δβ| below this (default 1e-7)
 * @property {(it: { iter: number, objective: number, step: number, maxDelta: number }) => void} [onIter]
 */

/**
 * @typedef {object} FitResult
 * @property {number} b0
 * @property {Float64Array} w  length k
 * @property {Float64Array} bP  person offsets b'_P (length nPersons)
 * @property {Float64Array} delta  nPersons × |D| row-major
 * @property {number} iterations
 * @property {boolean} converged
 * @property {number} objective
 * @property {number} weight  Σ wt over the fitted rows
 */

/** log(1 + e^x), stable. @param {number} x */
function softplus(x) {
  return x > 0 ? x + Math.log1p(Math.exp(-x)) : Math.log1p(Math.exp(x));
}

/** @param {number} v */
const sigmoid = (v) => (v >= 0 ? 1 / (1 + Math.exp(-v)) : Math.exp(v) / (1 + Math.exp(v)));

/**
 * Solves A x = b for a symmetric positive-definite A (n × n, row-major), by Cholesky. A small jitter is added to
 * the diagonal if the factorization meets a non-positive pivot.
 * @param {Float64Array} A @param {Float64Array} b @param {number} n
 * @returns {Float64Array}
 */
function solveSpd(A, b, n) {
  for (let jitter = 0; jitter < 8; jitter++) {
    const L = new Float64Array(n * n);
    const add = jitter === 0 ? 0 : 1e-10 * Math.pow(100, jitter);
    let ok = true;
    for (let i = 0; i < n && ok; i++) {
      for (let j = 0; j <= i; j++) {
        let s = A[i * n + j] + (i === j ? add : 0);
        for (let m = 0; m < j; m++) s -= L[i * n + m] * L[j * n + m];
        if (i === j) {
          if (!(s > 0)) {
            ok = false;
            break;
          }
          L[i * n + i] = Math.sqrt(s);
        } else {
          L[i * n + j] = s / L[j * n + j];
        }
      }
    }
    if (!ok) continue;
    const z = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let s = b[i];
      for (let m = 0; m < i; m++) s -= L[i * n + m] * z[m];
      z[i] = s / L[i * n + i];
    }
    const x = new Float64Array(n);
    for (let i = n - 1; i >= 0; i--) {
      let s = z[i];
      for (let m = i + 1; m < n; m++) s -= L[m * n + i] * x[m];
      x[i] = s / L[i * n + i];
    }
    return x;
  }
  throw new Error('IRLS : hessienne non définie positive');
}

/**
 * Parameter layout: [b0, w_0 … w_{k−1}, then per person p: b'_p, δ_p,0 … δ_p,|D|−1].
 * @param {FitData} d @param {FitOptions} [o]
 * @returns {FitResult}
 */
function fitHazardModel(d, o = {}) {
  const lambdaW = o.lambdaW ?? 1;
  const lambdaP = o.lambdaP ?? 10;
  const maxIter = o.maxIter ?? 50;
  const tol = o.tol ?? 1e-7;
  const { X, y, wt, person, idx, k, mean, sd, nPersons, deltaIdx } = d;
  const D = deltaIdx.length;
  const perP = 1 + D;
  const P = 1 + k + nPersons * perP;
  const lam = new Float64Array(P);
  lam[0] = 1e-9;
  for (let j = 1; j <= k; j++) lam[j] = lambdaW;
  for (let j = 1 + k; j < P; j++) lam[j] = lambdaP;
  const inv = sd.map((s) => 1 / (s > 0 ? s : 1));

  // standardized rows, computed once (working copy of the fitted rows only)
  const n = idx.length;
  const Z = new Float32Array(n * k);
  let weight = 0;
  for (let r = 0; r < n; r++) {
    const i = idx[r];
    for (let j = 0; j < k; j++) Z[r * k + j] = (X[i * k + j] - mean[j]) * inv[j];
    weight += wt[i];
  }
  // mean log-odds start for b0 (fast first step)
  let pos = 0;
  for (let r = 0; r < n; r++) pos += wt[idx[r]] * y[idx[r]];
  const beta = new Float64Array(P);
  const rate = weight > 0 ? Math.min(Math.max(pos / weight, 1e-6), 1 - 1e-6) : 0.5;
  beta[0] = Math.log(rate / (1 - rate));

  const m = 1 + k + perP;
  const zi = new Int32Array(m);
  const zv = new Float64Array(m);
  /** Fills zi/zv for row r (sparse design vector) and returns its length. @param {number} r */
  const design = (r) => {
    zi[0] = 0;
    zv[0] = 1;
    for (let j = 0; j < k; j++) {
      zi[1 + j] = 1 + j;
      zv[1 + j] = Z[r * k + j];
    }
    const p = person[idx[r]];
    if (p < 0) return 1 + k;
    const off = 1 + k + p * perP;
    zi[1 + k] = off;
    zv[1 + k] = 1;
    for (let t = 0; t < D; t++) {
      zi[2 + k + t] = off + 1 + t;
      zv[2 + k + t] = Z[r * k + deltaIdx[t]];
    }
    return m;
  };

  /** Penalized objective at b. @param {Float64Array} b */
  const objective = (b) => {
    let f = 0;
    for (let r = 0; r < n; r++) {
      const len = design(r);
      let eta = 0;
      for (let a = 0; a < len; a++) eta += b[zi[a]] * zv[a];
      f += wt[idx[r]] * (y[idx[r]] ? softplus(-eta) : softplus(eta));
    }
    for (let j = 0; j < P; j++) f += 0.5 * lam[j] * b[j] * b[j];
    return f;
  };

  let f = objective(beta);
  let converged = false;
  let iter = 0;
  for (iter = 1; iter <= maxIter; iter++) {
    const H = new Float64Array(P * P);
    const g = new Float64Array(P);
    for (let r = 0; r < n; r++) {
      const len = design(r);
      let eta = 0;
      for (let a = 0; a < len; a++) eta += beta[zi[a]] * zv[a];
      const h = sigmoid(eta);
      const w = wt[idx[r]];
      const res = w * (y[idx[r]] - h);
      const s = w * h * (1 - h);
      for (let a = 0; a < len; a++) {
        const ia = zi[a];
        const va = zv[a];
        g[ia] += res * va;
        const sva = s * va;
        const row = ia * P;
        for (let c = a; c < len; c++) H[row + zi[c]] += sva * zv[c];
      }
    }
    for (let j = 0; j < P; j++) {
      g[j] -= lam[j] * beta[j];
      H[j * P + j] += lam[j];
      for (let c = j + 1; c < P; c++) H[c * P + j] = H[j * P + c];
    }
    const delta = solveSpd(H, g, P);
    let maxDelta = 0;
    for (let j = 0; j < P; j++) maxDelta = Math.max(maxDelta, Math.abs(delta[j]));
    // step halving: the Newton step must not increase the objective
    let step = 1;
    let next = new Float64Array(P);
    let fNext = Infinity;
    for (let h = 0; h < 30; h++) {
      for (let j = 0; j < P; j++) next[j] = beta[j] + step * delta[j];
      fNext = objective(next);
      if (fNext <= f + 1e-9 * Math.abs(f)) break;
      step /= 2;
    }
    if (!(fNext <= f + 1e-9 * Math.abs(f))) {
      next = beta;
      fNext = f;
    }
    beta.set(next);
    const gain = f - fNext;
    f = fNext;
    o.onIter?.({ iter, objective: f, step, maxDelta: maxDelta * step });
    if (maxDelta * step < tol || gain <= 1e-12 * Math.max(1, Math.abs(f))) {
      converged = true;
      break;
    }
  }

  const bP = new Float64Array(nPersons);
  const delta = new Float64Array(nPersons * D);
  for (let p = 0; p < nPersons; p++) {
    const off = 1 + k + p * perP;
    bP[p] = beta[off];
    for (let t = 0; t < D; t++) delta[p * D + t] = beta[off + 1 + t];
  }
  return {
    b0: beta[0],
    w: beta.slice(1, 1 + k),
    bP,
    delta,
    iterations: Math.min(iter, maxIter),
    converged,
    objective: f,
    weight,
  };
}

module.exports = { fitHazardModel, solveSpd, softplus, sigmoid };

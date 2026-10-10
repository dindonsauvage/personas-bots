'use strict';
/**
 * AMENDMENTS A9.2 / A9.3 on synthetic numbers only: the latency half-life validation of step 05, the recency weights,
 * the per-person recalibration and the half-life choice of step 10, and the live scorer applying the recalibration.
 * No corpus, no names: persons "camille" and "alex", invented rows.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { weightedKs, validateLatencyHalfLife, LATENCY_HALF_LIFE_DAYS } = require('../../scripts/pipeline/05-stats');
const { recencyWeights, fitRecalibration, probabilities, logLoss, DAY_MS } = require('../../scripts/pipeline/fit/recency');
const { RowStore } = require('../../scripts/pipeline/fit/rows');
const { chooseHalfLife, PARAMS } = require('../../scripts/pipeline/10-fit-turntaking');
const { FEATURE_NAMES } = require('../../src/core/features');
const { loadModel, hazardOf, rawLogitOf } = require('../../src/core/turnTaking');
const { makeRng } = require('../../src/core/rng');
const { parisMidnight } = require('../../scripts/pipeline/lib/common');

const sigmoid = (/** @type {number} */ v) => 1 / (1 + Math.exp(-v));

test('A9.2: weightedKs is the plain KS with unit weights, and weights move the reference CDF', () => {
  assert.equal(weightedKs([1, 2, 3], [1, 1, 1], [1, 2, 3]), 0);
  assert.equal(weightedKs([1, 2], [1, 1], [3, 4]), 1);
  // all the weight on the larger value: the reference becomes "2", like the validation sample
  assert.ok(/** @type {number} */ (weightedKs([1, 2], [1e-9, 1], [2, 2])) < 1e-6);
  assert.equal(weightedKs([], [], [1]), null);
  assert.equal(LATENCY_HALF_LIFE_DAYS, 180);
});

test('A9.2: the latency half-life validation prefers a short half-life when answers slowed down recently', () => {
  const qFrom = Date.UTC(2026, 3, 1);
  const qTo = Date.UTC(2026, 6, 1);
  const rng = makeRng('a9-latency');
  /** @type {{ p: string, cond: string, end: number, L: number }[]} */
  const rows = [];
  // two years of fast answers (≈ 10 s), then the last 120 days before the quarter and the quarter itself slow (≈ 30 s)
  for (let d = 730; d > 0; d -= 1) {
    const end = qFrom - d * DAY_MS;
    rows.push({ p: 'camille', cond: 'engaged', end, L: (d <= 120 ? 30_000 : 10_000) * (0.8 + 0.4 * rng.u()) });
  }
  for (let d = 0; d < 90; d++) rows.push({ p: 'camille', cond: 'engaged', end: qFrom + d * DAY_MS, L: 30_000 * (0.8 + 0.4 * rng.u()) });
  rows.push({ p: 'alex', cond: 'cold', end: qFrom - DAY_MS, L: 5000 }); // too few rows: no cell
  const v = validateLatencyHalfLife(rows, qFrom, qTo);
  assert.equal(v.cells.length, 1);
  assert.equal(v.cells[0].personId, 'camille');
  const ks = Object.fromEntries(v.candidates.map((c) => [String(c.halfLifeDays ?? 'tout'), /** @type {number} */ (c.pooledKs)]));
  assert.ok(ks['180'] < ks['540'] && ks['540'] < ks.tout, JSON.stringify(ks));
  assert.ok(ks['90'] < ks['180']);
});

test('A9.3: recency weights halve every half-life before the reference date, and none is a plain copy', () => {
  const rows = new RowStore(FEATURE_NAMES.length, 4);
  const ref = Date.UTC(2026, 6, 1);
  const x = new Float64Array(FEATURE_NAMES.length);
  rows.push(x, 0, 5, 0, 'train', ref - 180 * DAY_MS);
  rows.push(x, 1, 1, 0, 'train', ref - 360 * DAY_MS);
  rows.push(x, 1, 1, 0, 'train', ref + DAY_MS); // after the reference: weight kept
  const w = recencyWeights(rows, Int32Array.from([0, 1, 2]), ref, 180);
  assert.ok(Math.abs(w[0] - 2.5) < 1e-6 && Math.abs(w[1] - 0.25) < 1e-6 && w[2] === 1);
  assert.deepEqual(Array.from(recencyWeights(rows, Int32Array.from([0, 1]), ref, null)), [5, 1, 1]);
});

test('A9.3: the recalibration recovers intercept and slope; a person without rows keeps the identity', () => {
  const rng = makeRng('a9-recal');
  const n = 20_000;
  const z = new Float64Array(n);
  const y = new Uint8Array(n);
  const person = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    z[i] = (rng.u() - 0.5) * 6;
    y[i] = rng.u() < sigmoid(-1 + 0.6 * z[i]) ? 1 : 0;
  }
  const rows = { y, wt: new Float32Array(n).fill(1), person };
  const idx = Int32Array.from({ length: n }, (_, i) => i);
  const [cam, alex] = fitRecalibration(z, rows, idx, 2, 10);
  assert.ok(Math.abs(cam.a + 1) < 0.1 && Math.abs(cam.s - 0.6) < 0.06, JSON.stringify(cam));
  assert.equal(cam.n, n);
  assert.deepEqual(alex, { a: 0, s: 1, n: 0, nPos: 0 });
  // calibrated probabilities beat the raw ones on this data
  assert.ok(logLoss(probabilities(z, rows, idx, [cam, alex]), rows, idx) < logLoss(probabilities(z, rows, idx, null), rows, idx));
});

test('A9.3: the half-life is chosen on the last train quarter; a drifting behaviour picks a short one', () => {
  const rng = makeRng('a9-hl');
  const rows = new RowStore(FEATURE_NAMES.length, 1 << 14);
  const iAddr = FEATURE_NAMES.indexOf('addr');
  const iEng = FEATURE_NAMES.indexOf('engaged');
  const end = parisMidnight('2026-07-01');
  const start = end - 900 * DAY_MS;
  // the effect of being addressed fades over time while being engaged matters more and more (no recalibration can
  // turn one into the other)
  for (let i = 0; i < 24_000; i++) {
    const ts = start + rng.u() * (end - start - DAY_MS);
    const t = (ts - start) / (end - start);
    const x = new Float64Array(FEATURE_NAMES.length);
    x[iAddr] = rng.u() < 0.3 ? 1 : 0;
    x[iEng] = rng.u() < 0.4 ? 1 : 0;
    const logit = -2 + (3 - 3 * t) * x[iAddr] + 3 * t * x[iEng];
    rows.push(x, rng.u() < sigmoid(logit) ? 1 : 0, 1, i % 2, 'train', ts);
  }
  const train = rows.indices('train');
  const modeled = [
    { personId: 'camille', personaId: 'exemple', stats: null, lexicon: null, lowData: false },
    { personId: 'alex', personaId: null, stats: null, lexicon: null, lowData: false },
  ];
  const deltaIdx = PARAMS.deltaFeatures.map((f) => FEATURE_NAMES.indexOf(f));
  const sel = chooseHalfLife({ rows, train, modeled, deltaIdx, log: /** @type {any} */ ({ info() {} }) });
  assert.equal(sel.trials.length, PARAMS.recency.candidates.length);
  assert.ok(PARAMS.recal.lambdas.includes(sel.lambda));
  assert.ok(sel.trials.every((t) => t.logLossByLambda.length === PARAMS.recal.lambdas.length && t.logLoss === Math.min(...t.logLossByLambda)));
  assert.ok(sel.quarterRows > 0 && sel.fitRows > 0);
  assert.ok(sel.chosen !== null && sel.chosen <= 270, `retenue ${sel.chosen}`);
  const none = /** @type {import('../../scripts/pipeline/10-fit-turntaking').HalfLifeTrial} */ (sel.trials.find((t) => t.halfLifeDays === null));
  const best = sel.trials.find((t) => t.halfLifeDays === sel.chosen);
  assert.ok(best && best.logLoss < none.logLoss);
  assert.equal(sel.from, PARAMS.recency.validFrom);
});

test('A9.3: the live scorer applies the per-person recalibration of the model file', () => {
  const json = {
    version: 1, horizonSec: 300, features: [...FEATURE_NAMES],
    norm: { mean: FEATURE_NAMES.map(() => 0), sd: FEATURE_NAMES.map(() => 1) },
    w: FEATURE_NAMES.map((n) => (n === 'addr' ? 2 : 0)),
    persons: { camille: { b: -2, delta: { addr: 0, aff: 0, engaged: 0 } }, alex: { b: -1, delta: { addr: 0, aff: 0, engaged: 0 } } },
    defaultPerson: { b: -3 }, metrics: {}, trainedOn: { from: '2020-01-01', to: '2026-06-30', rows: 10, inputHash: 'synthetique' },
    recency: { halfLifeDays: 180, refDate: '2026-06-30', chosenOn: { from: '2026-04-01', to: '2026-06-30' } },
    recalibration: { from: '2026-05-06', to: '2026-06-30', lambda: 10, persons: { camille: { a: 0.5, s: 0.5, n: 100, nPos: 10 } } },
  };
  const hm = loadModel(json);
  const x = FEATURE_NAMES.map((n) => (n === 'addr' ? 1 : 0));
  assert.equal(rawLogitOf(hm, 'camille', x), 0);
  assert.ok(Math.abs(hazardOf(hm, 'camille', x) - sigmoid(0.5)) < 1e-12, 'a + s · raw');
  assert.ok(Math.abs(hazardOf(hm, 'alex', x) - sigmoid(1)) < 1e-12, 'no recalibration: raw');
  assert.ok(Math.abs(hazardOf(hm, null, x) - sigmoid(-1)) < 1e-12, 'defaultPerson: raw');
  const { recalibration, recency, ...old } = json;
  assert.ok(Math.abs(hazardOf(loadModel(old), 'camille', x) - 0.5) < 1e-12, 'a file without recalibration still loads');
});

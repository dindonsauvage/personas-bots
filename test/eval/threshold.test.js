'use strict';
/** A8.5 threshold_P (eval/threshold.js) on the SYNTHETIC data: p10 of the composer's S on real dev replies → stats. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const T = require('../../eval/threshold');
const { PersonStatsSchema } = require('../../src/data/schemas');
const { buildEvalData } = require('./wp15-helpers');

/** @type {Awaited<ReturnType<typeof buildEvalData>>} */
let D;
test.before(async () => {
  D = await buildEvalData('pb-wp15-seuil-');
});
test.after(() => fs.rmSync(D.root, { recursive: true, force: true }));

test('quantile: linear interpolation, null when empty', () => {
  assert.equal(T.quantile([1, 2, 3, 4, 5], 0.5), 3);
  assert.equal(T.quantile([0, 10], 0.1), 1);
  assert.equal(T.quantile([7], 0.1), 7);
  assert.equal(T.quantile([], 0.1), null);
});

test('devReplies: dev-split reply units of the production index only', () => {
  const units = T.devReplies(D.dataDir, 'exemple');
  assert.ok(units.length > 0, 'the synthetic production index has dev replies');
  assert.ok(units.every((u) => u.lines.length >= 1 && u.lines.length <= 4 && u.ctxType !== 'opener'));
  assert.deepEqual(T.devReplies(D.dataDir, 'inconnue'), []);
});

test('review FIX6: the echo baseline is the TRAIN replies\' echo share (production index), not 0 for a runtime without index', async () => {
  const { realEchoShare } = require('../../src/post/echo');
  const { WEIGHTS } = require('../../src/post/score');
  const { openDatabase } = require('../../src/store/db');
  const { indexFile } = require('../../scripts/pipeline/persona/shared');
  const { round } = require('../../eval/common');
  const { fixtures } = require('../fixtures/post');
  const db = openDatabase(indexFile(D.dataDir, 'exemple', 'prod'), { readOnly: true, selfTest: false });
  /** @type {Record<string, unknown>[]} */
  let rows;
  try {
    rows = db.all("SELECT split, ctx_last, target_json FROM units WHERE kind = 'reply'");
  } finally {
    db.close();
  }
  const of = (/** @type {string} */ split) => rows.filter((r) => r.split === split)
    .map((r) => ({ lines: /** @type {string[]} */ (JSON.parse(String(r.target_json))), last: String(r.ctx_last ?? '') }));
  const train = realEchoShare(of('train'));
  assert.ok(train.n > 0 && of('dev').length > 0, 'the synthetic production index has train and dev replies');
  assert.equal(T.trainEchoShare(D.dataDir, 'exemple'), train.share, 'train replies only (dev and test left out)');
  assert.equal(T.trainEchoShare(D.dataDir, 'inconnue'), null);
  // realScores honours the baseline: a reply that echoes the whole message answered pays (1 − baseline), not 1
  const rt = /** @type {any} */ ({ id: 'exemple', stats: fixtures().stats, cfg: { scales: {} }, charLm: null, serverLm: null, realRates: null });
  const one = [{ id: 1, ctxType: /** @type {const} */ ('statement'), lines: ['pizza'], last: 'la pizza ?' }];
  const [s0] = T.realScores(rt, one, '42');
  const [s5] = T.realScores(rt, one, '42', 0.5);
  assert.ok(Math.abs((s5 - s0) - WEIGHTS.echo * 0.5) < 1e-9, `${s5 - s0}`);
  // and computeThresholds uses it (reported with the numbers)
  const doc = await T.computeThresholds({ data: D.dataDir, personas: 'exemple', quantile: 0.1, minN: 1, seed: '42', writeStats: false });
  assert.equal(doc.personas.exemple.echoBase, round(train.share));
});

test('A11.5: S of the real replies uses the config\'s generation.scoreWeights (--config), reported in the file', async () => {
  const { WEIGHTS } = require('../../src/post/score');
  const { fixtures } = require('../fixtures/post');
  const rt = /** @type {any} */ ({ id: 'exemple', stats: fixtures().stats, cfg: { scales: {} }, charLm: null, serverLm: null, realRates: null });
  const one = [{ id: 1, ctxType: /** @type {const} */ ('statement'), lines: ['pizza'], last: 'la pizza ?' }];
  const [s0] = T.realScores(rt, one, '42', 0);
  const [off] = T.realScores(rt, one, '42', 0, { echo: 0 });
  assert.ok(Math.abs((off - s0) - WEIGHTS.echo) < 1e-9, 'the whole echo share (1) no longer costs');
  const file = path.join(D.root, 'config-poids.json');
  fs.writeFileSync(file, JSON.stringify({ version: 2, generation: { scoreWeights: { lmZ: 0, featLL: 0, planFit: 0, echo: 0 } } }));
  const base = await T.computeThresholds({ data: D.dataDir, personas: 'exemple', quantile: 0.1, minN: 1, seed: '42', writeStats: false });
  const zero = await T.computeThresholds({ data: D.dataDir, personas: 'exemple', quantile: 0.1, minN: 1, seed: '42', writeStats: false, config: file });
  assert.deepEqual(base.method.weights, { ...WEIGHTS });
  assert.deepEqual(zero.method.weights, { ...WEIGHTS, lmZ: 0, featLL: 0, planFit: 0, echo: 0 });
  // only assistantese (0.8 per hit, rare in real replies) is left: every S is ≤ 0 and the median is 0
  assert.equal(zero.personas.exemple.p50, 0);
  assert.ok(zero.personas.exemple.max <= 0);
  assert.notEqual(base.personas.exemple.p50, 0);
});

test('computeThresholds: p10 of S per persona, deterministic, written to the stats (A8.5) and read back valid', async () => {
  const stats = path.join(D.dataDir, 'stats', 'camille.json');
  const before = JSON.parse(fs.readFileSync(stats, 'utf8'));
  assert.equal(before.scoreThreshold, undefined);
  const doc = await T.computeThresholds({ data: D.dataDir, personas: 'exemple', quantile: 0.1, minN: 1, seed: '42', writeStats: true });
  const r = doc.personas.exemple;
  assert.ok(r.n > 0);
  assert.equal(typeof r.threshold, 'number');
  assert.ok(r.threshold <= r.p50 && r.min <= r.threshold, 'p10 between the min and the median');
  assert.equal(r.written, true);
  const after = JSON.parse(fs.readFileSync(stats, 'utf8'));
  assert.equal(after.scoreThreshold, r.threshold);
  assert.equal(PersonStatsSchema.parse(after).scoreThreshold, r.threshold);
  assert.deepEqual({ ...after, scoreThreshold: undefined }, { ...before, scoreThreshold: undefined }, 'nothing else changes');
  const again = await T.computeThresholds({ data: D.dataDir, personas: 'exemple', quantile: 0.1, minN: 1, seed: '42', writeStats: false });
  assert.equal(again.personas.exemple.threshold, r.threshold, 'deterministic');
  const written = fs.readFileSync(T.thresholdsFile(D.dataDir), 'utf8');
  for (const u of T.devReplies(D.dataDir, 'exemple')) for (const l of u.lines) if (l.length > 12) assert.ok(!written.includes(l), 'numbers only, no reply text');
  // too few dev replies: no threshold, and the field is removed from the stats
  const none = await T.computeThresholds({ data: D.dataDir, personas: 'exemple', quantile: 0.1, minN: 100_000, seed: '42', writeStats: true });
  assert.equal(none.personas.exemple.threshold, null);
  assert.equal(JSON.parse(fs.readFileSync(stats, 'utf8')).scoreThreshold, undefined);
  await assert.rejects(T.computeThresholds({ data: D.dataDir, personas: 'exemple', quantile: 1.5, minN: 1, seed: '42', writeStats: false }), /quantile/);
});

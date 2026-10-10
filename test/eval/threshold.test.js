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

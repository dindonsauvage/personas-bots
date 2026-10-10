'use strict';
/** WP15 attribution classifier (eval/attribution.js) on invented styles; and on the SYNTHETIC corpus. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const A = require('../../eval/attribution');
const { buildEvalData } = require('./wp15-helpers');

/** Three invented writing styles. */
const STYLES = {
  camille: (/** @type {number} */ i) => [`ptdr ${['jsp', 'grave', 'trop nul', 'ouais', 'mdrr'][i % 5]} ${['frr', 'wsh', ''][i % 3]}`.trim()],
  alex: (/** @type {number} */ i) => [`${['Oui', 'Non', 'Peut-être', 'Bien sûr', 'Je pense'][i % 5]}, ${['c\'est vrai.', 'je ne sais pas.', 'pourquoi ?', 'bonne idée.'][i % 4]}`],
  other: (/** @type {number} */ i) => [`hahaha ${['excellent', 'énorme', 'incroyable', 'magnifique'][i % 4]} !!`],
};
const CLASSES = ['alex', 'camille', 'other'];

/** @param {number} n @param {number} offset */
function dataset(n, offset = 0) {
  /** @type {[string[], number][]} */
  const out = [];
  for (let i = offset; i < offset + n; i++) for (const [k, f] of Object.entries(STYLES)) out.push([f(i), CLASSES.indexOf(k)]);
  return out;
}

test('features: sparse, L2-normalized, deterministic hashing', () => {
  const f = A.features(['Salut toi']);
  let norm = 0;
  for (const v of f.val) norm += v * v;
  assert.ok(Math.abs(norm - 1) < 1e-5);
  assert.ok(f.idx.every((i) => i >= 0 && i < A.DIM));
  assert.deepEqual([...A.features(['Salut toi']).idx], [...f.idx]);
  assert.ok(A.features(['']).idx.length > 0, 'boundaries still give char grams');
});

test('train / predict: learns invented styles, balanced accuracy on fresh lines, save/load round trip', () => {
  const { model, history, bestEpoch } = A.train(dataset(40), CLASSES, { epochs: 3, seed: 't', dev: dataset(10, 100) });
  assert.equal(history.length, 3);
  assert.ok(bestEpoch >= 1 && bestEpoch <= 3);
  const acc = A.balancedAccuracy(model, dataset(15, 200));
  assert.ok(/** @type {number} */ (acc.balanced) >= 0.9, String(acc.balanced));
  const p = A.predict(model, STYLES.camille(999));
  assert.equal(p.length, 3);
  assert.ok(Math.abs(p.reduce((s, x) => s + x, 0) - 1) < 1e-9);
  assert.equal(CLASSES[p.indexOf(Math.max(...p))], 'camille');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-wp15-attr-'));
  try {
    A.saveModel(model, dir, { holdout: { balanced: 0.9, perClass: { camille: { n: 10, acc: 0.8 } } } });
    const { model: m2, meta } = A.loadModel(dir);
    assert.deepEqual(m2.classes, CLASSES);
    assert.deepEqual([...A.predict(m2, ['ptdr ouais'])], [...A.predict(model, ['ptdr ouais'])]);
    assert.equal(typeof meta.weightsSha1, 'string');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.throws(() => A.loadModel(path.join(os.tmpdir(), 'pb-wp15-absent')), /--train/);
});

test('scoreRun: generated accuracy ÷ held-out ceiling, paired real accuracy, silences excluded', () => {
  const { model } = A.train(dataset(40), CLASSES, { epochs: 2, seed: 't' });
  const meta = { weightsSha1: 'x', holdout: { balanced: 0.8, perClass: { camille: { n: 10, acc: 0.8 } } } };
  /** @type {any[]} */
  const triples = [
    { caseId: '1', personaId: 'exemple', personId: 'camille', real: STYLES.camille(1), generated: { kind: 'speak', lines: STYLES.camille(7) } },
    { caseId: '2', personaId: 'exemple', personId: 'camille', real: STYLES.camille(2), generated: { kind: 'speak', lines: STYLES.alex(3) } },
    { caseId: '3', personaId: 'exemple', personId: 'camille', real: STYLES.camille(3), generated: { kind: 'silence', reason: 'rien' } },
  ];
  const r = A.scoreRun(triples, model, meta, ['exemple']);
  const s = r.personas.exemple;
  assert.equal(s.cases, 3);
  assert.equal(s.spoken, 2);
  assert.equal(s.genAcc, 0.5);
  assert.equal(s.realAcc, 1);
  assert.equal(s.ceiling, 0.8);
  assert.equal(s.ratio, 0.625);
  assert.equal(s.ratioPaired, 0.5);
  assert.deepEqual(s.genPredicted, { camille: 1, alex: 1 });
  assert.equal(r.perCase.length, 3);
  assert.equal(r.perCase[2].gen, null);
  assert.ok(!JSON.stringify(r).includes('ptdr'), 'no text in the output');
});

test('scoreRun pooled: the ceiling is the persona ceilings weighed by spoken cases, not the balanced accuracy over all classes', () => {
  const { model } = A.train(dataset(40), CLASSES, { epochs: 2, seed: 't' });
  // balanced held-out accuracy (with "other") 0.3; the two persona persons 0.9 and 0.5
  const meta = { weightsSha1: 'x', holdout: { balanced: 0.3, perClass: { camille: { n: 10, acc: 0.9 }, alex: { n: 10, acc: 0.5 } } } };
  /** @type {any[]} */
  const triples = [
    ...[1, 2, 3].map((i) => ({ caseId: `c${i}`, personaId: 'exemple', personId: 'camille', real: STYLES.camille(i), generated: { kind: 'speak', lines: STYLES.camille(i + 10) } })),
    { caseId: 'a1', personaId: 'autre', personId: 'alex', real: STYLES.alex(1), generated: { kind: 'speak', lines: STYLES.alex(11) } },
    { caseId: 'a2', personaId: 'autre', personId: 'alex', real: STYLES.alex(2), generated: { kind: 'silence', reason: 'rien' } },
  ];
  const r = A.scoreRun(triples, model, meta, ['exemple', 'autre']);
  assert.equal(r.personas.exemple.ceiling, 0.9);
  assert.equal(r.personas.autre.ceiling, 0.5);
  assert.equal(r.pooled.spoken, 4);
  assert.equal(r.pooled.ceiling, 0.8, '(3 × 0.9 + 1 × 0.5) / 4');
  assert.ok(Math.abs(/** @type {number} */ (r.pooled.ratio) - /** @type {number} */ (r.pooled.genAcc) / 0.8) < 1e-3);
  assert.equal(r.model.holdoutBalanced, 0.3, 'the balanced accuracy is still reported');
  assert.equal(A.pooledCeiling({ a: { spoken: 0, ceiling: 0.9 }, b: { spoken: 2, ceiling: null } }), null);
});

test('trainModel on the SYNTHETIC corpus: persona persons + other, held-out ceiling per class', async () => {
  const D = await buildEvalData('pb-wp15-attr-corpus-');
  try {
    const meta = A.trainModel({ data: D.dataDir, perClass: 500, epochs: 2, seed: 't' });
    assert.deepEqual(meta.trainCounts && Object.keys(meta.trainCounts).sort(), ['alex', 'camille', 'other'].filter((k) => meta.trainCounts[k]).sort());
    assert.ok(fs.existsSync(path.join(A.modelDir(D.dataDir), 'model.bin.gz')));
    const { model } = A.loadModel(A.modelDir(D.dataDir));
    assert.equal(model.classes.at(-1), A.OTHER);
    assert.ok(model.classes.includes('camille') && model.classes.includes('alex'));
    assert.ok(meta.holdout.perClass.camille.n > 0, 'test-split replies of the persona person');
  } finally {
    fs.rmSync(D.root, { recursive: true, force: true });
  }
});

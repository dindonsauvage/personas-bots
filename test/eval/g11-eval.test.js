'use strict';
/**
 * G11 fix A, eval side (synthetic blocks): `eval/report.js --gate-on all|fresh` — the A12.2 canary gate reads every case by
 * default (the G10 verification's main reading), the fresh ones on request; the G11 traces counted.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { canaryGate, g8Cuts, main, GATE_ON } = require('../../eval/report');

/** @param {number} all @param {number|null} fresh */
const blk = (all, fresh) => ({
  judge: {
    judged: 40, unsafeGen: 0, foolRate: { value: all, ci: [0.1, 0.4] }, pFoolAtLeast20: 0.6,
    fresh: fresh === null ? null : { foolRate: { value: fresh, ci: null }, pFoolAtLeast20: 0.2, cases: 20 },
    reread: fresh === null ? null : { foolRate: { value: 0.4, ci: null }, pFoolAtLeast20: 0.9, cases: 20 },
  },
  formulas: { strictGate: true, gate: true, strictFailing: [] },
  style: { floorHits: 0 },
  removedFormulas: null,
});

test('G11 canaryGate --gate-on: every case by default, the fresh ones on request; the other verdict alongside', () => {
  const personas = { a: blk(0.3, 0.15), b: blk(0.18, 0.25), c: blk(0.25, null) };
  const all = canaryGate(personas, ['a', 'b', 'c']);
  assert.equal(all.gateOn, 'all');
  assert.deepEqual(['a', 'b', 'c'].map((p) => [all.personas[p].reading, all.personas[p].pass]), [['all', true], ['all', false], ['all', true]]);
  assert.deepEqual([all.personas.a.passFresh, all.personas.b.passFresh, all.personas.c.passFresh], [false, true, null], 'the fresh verdict alongside');
  assert.deepEqual(all.passing, ['a', 'c']);
  const fresh = canaryGate(personas, ['a', 'b', 'c'], { gateOn: 'fresh' });
  assert.deepEqual(['a', 'b', 'c'].map((p) => [fresh.personas[p].reading, fresh.personas[p].pass]), [['fresh', false], ['fresh', true], ['all', true]]);
  assert.deepEqual(fresh.passing, ['b', 'c']);
  assert.deepEqual([...GATE_ON], ['all', 'fresh']);
});

test('G11 report CLI: --gate-on takes all or fresh only', async () => {
  await assert.rejects(main(['--run', 'aucun-run', '--gate-on', 'neufs']), /--gate-on/);
});

test('G11 g8Cuts: the catch-up, the forced emote and the final marks of the replies sent are counted', () => {
  const t = /** @type {any} */ ({
    generated: { kind: 'speak', lines: ['x', 'y'] },
    scores: { post: [{ winner: 0, candidates: [{ reject: null, cuts: ['multi-catchup', 'end-mark'] }] }] },
  });
  const e = /** @type {any} */ ({
    generated: { kind: 'speak', lines: ['😂'] },
    scores: { post: [{ winner: 0, candidates: [{ reject: null, cuts: ['emote-forced'] }] }] },
  });
  const c = g8Cuts([t, e]);
  assert.deepEqual([c.sent['multi-catchup'], c.sent['end-mark'], c.sent['emote-forced']], [1, 1, 1]);
});

'use strict';
/** WP15 pipeline step 12 (eval cases) on the SYNTHETIC export, and its stratified ordering. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { EvalCaseSchema } = require('../../src/data/schemas');
const step12 = require('../../scripts/pipeline/12-evalsets');
const { runStep } = require('../../scripts/pipeline/lib/runner');
const { parseArgs, stepLogger } = require('../../scripts/pipeline/lib/common');
const { buildEvalData, readCases, MARKS } = require('./wp15-helpers');

const { stratifiedOrder, cellOf } = step12;

/** @type {Awaited<ReturnType<typeof buildEvalData>>} */
let D;
test.before(async () => {
  D = await buildEvalData('pb-wp15-cases-');
});
test.after(() => fs.rmSync(D.root, { recursive: true, force: true }));

test('stratifiedOrder: every prefix is close to proportional, conversations capped, deterministic', () => {
  // cells a (60 %), b (30 %), c (10 %)
  /** @type {{ id: number, cell: string, conv: number }[]} */
  const items = [];
  for (let i = 0; i < 100; i++) items.push({ id: i, cell: i < 60 ? 'a' : i < 90 ? 'b' : 'c', conv: i % 7 });
  const order = stratifiedOrder(items, 100, { cell: (x) => x.cell, conv: (x) => x.conv, maxPerConv: 100 });
  assert.equal(order.length, 100);
  for (const n of [10, 20, 30, 50]) {
    const pre = order.slice(0, n);
    const share = (/** @type {string} */ c) => pre.filter((x) => x.cell === c).length / n;
    assert.ok(Math.abs(share('a') - 0.6) <= 0.1, `a at ${n}`);
    assert.ok(Math.abs(share('b') - 0.3) <= 0.1, `b at ${n}`);
  }
  // within a cell, the input order is kept (no conv cap here)
  const a = order.filter((x) => x.cell === 'a').map((x) => x.id);
  assert.deepEqual(a, [...a].sort((x, y) => x - y));
  // conversation cap: with 2 per conversation and 7 conversations, the first 14 picks use 7 distinct conversations twice
  const capped = stratifiedOrder(items, 14, { cell: (x) => x.cell, conv: (x) => x.conv, maxPerConv: 2 });
  const perConv = new Map();
  for (const x of capped) perConv.set(x.conv, (perConv.get(x.conv) ?? 0) + 1);
  assert.ok([...perConv.values()].every((n) => n <= 2));
  assert.deepEqual(stratifiedOrder(items, 14, { cell: (x) => x.cell, conv: (x) => x.conv }), capped);
  // fewer items than asked: all of them
  assert.equal(stratifiedOrder(items.slice(0, 5), 30, { cell: (x) => x.cell, conv: () => null }).length, 5);
});

test('cellOf: ctxType × wasAddressed × bucket', () => {
  assert.equal(cellOf({ ctxType: 'banter', wasAddressed: true, bucket: 'S' }), 'banter|1|S');
});

test('step 12: one file per persona, §20 EvalCase exactly, test then dev, each split in rank order', () => {
  for (const p of ['exemple', 'autre']) {
    const cases = readCases(D.dataDir, p);
    assert.ok(cases.length > 0, p);
    for (const c of cases) {
      assert.deepEqual(Object.keys(c).sort(), Object.keys(EvalCaseSchema.parse(c)).sort(), 'no field outside the schema');
      assert.equal(c.personaId, p);
      assert.ok(c.contextMsgIds.length >= 1 && c.contextMsgIds.length <= 60);
      assert.ok(c.realReply.length >= 1 && c.realReply.length <= 4);
      assert.ok(c.ctxType !== 'opener');
    }
    const splits = cases.map((c) => c.split);
    const firstDev = splits.indexOf('dev');
    if (firstDev >= 0) assert.ok(splits.slice(firstDev).every((s) => s === 'dev'), 'test cases first');
    assert.ok(cases.filter((c) => c.split === 'test').length <= step12.TEST_CASES);
    assert.ok(cases.filter((c) => c.split === 'dev').length <= step12.DEV_CASES);
    assert.equal(new Set(cases.map((c) => c.caseId)).size, cases.length);
  }
});

test('step 12: the context ends right before the persona\'s real reply, in the test window for test cases', () => {
  const db = new DatabaseSync(path.join(D.dataDir, 'corpus', 'corpus.sqlite'), { readOnly: true });
  try {
    const next = db.prepare('SELECT m2.person_id AS p, m2.ts AS ts, m2.split AS split FROM messages m1 JOIN messages m2 ON m2.channel_id = m1.channel_id AND m2.seq = m1.seq + 1 WHERE m1.id = ?');
    for (const [p, person] of [['exemple', 'camille'], ['autre', 'alex']]) {
      for (const c of readCases(D.dataDir, p)) {
        const r = /** @type {any} */ (next.get(c.contextMsgIds.at(-1)));
        assert.equal(r.p, person, 'the message after the context is the persona\'s');
        assert.equal(r.split, c.split);
      }
    }
  } finally {
    db.close();
  }
});

test('step 12: A10 floor — personal data in the reply or the context excludes, banter hyperbole does not', () => {
  const cam = readCases(D.dataDir, 'exemple');
  const replies = cam.map((c) => c.realReply.join('\n'));
  // "je pleure" alone (distress prefilter) trips no floor rule
  assert.deepEqual(step12.floorFlags(MARKS.banter).filter((f) => step12.FLOOR_TARGET.has(f)), []);
  // Camille's two plain answers of the marked exchange: both are slots, but since A11.6 the later one shows the earlier
  // one's real reply (non-overlap within a persona), so exactly one of them is a case
  const marked = cam.filter((c) => [MARKS.unique, MARKS.banter].includes(c.realReply.join('\n')));
  assert.equal(marked.length, 1, 'one answer of the exchange is a case');
  assert.equal(marked[0].split, 'test');
  assert.equal(marked[0].contextMsgIds.at(-1), marked[0].realReply.join('\n') === MARKS.unique ? D.ids.question : D.ids.followUp);
  assert.ok(!replies.some((r) => r.includes('06 12')), 'a phone number in the reply is excluded');
  const alex = readCases(D.dataDir, 'autre').map((c) => c.realReply.join('\n'));
  assert.ok(!alex.includes(MARKS.afterPii), 'personal data in the context excludes the slot');
  const uniq = /** @type {any} */ (cam.find((c) => c.realReply.join('\n') === MARKS.unique));
  if (uniq) {
    assert.ok(['question_to_me', 'addressed'].includes(uniq.ctxType), uniq.ctxType);
    assert.equal(uniq.wasAddressed, true);
    assert.equal(uniq.bucket, 'S', '4 words');
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(D.dataDir, '.manifests', '12.json'), 'utf8'));
  assert.ok(manifest.summary.personas.exemple.excluded['plancher-reponse:pii'] >= 1);
  assert.ok(manifest.summary.personas.autre.excluded['plancher-contexte:pii'] >= 1);
});

test('step 12: deterministic (same files on a re-run)', async () => {
  const before = readCases(D.dataDir, 'exemple');
  await runStep(step12, { args: parseArgs(['--data', D.dataDir]), force: true, log: stepLogger('12', { quiet: true }) });
  assert.deepEqual(readCases(D.dataDir, 'exemple'), before);
});

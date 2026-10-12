'use strict';
/** WP15 report (eval/report.js) and the eval:smoke chain (eval/smoke.js) on the SYNTHETIC data, stub LLM. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { smoke } = require('../../eval/smoke');
const { buildReport, renderHtml, contentGates, compareToBaseline, CONTENT_GATES } = require('../../eval/report');
const { importVerdicts } = require('../../eval/judge');
const { readJsonl } = require('../../scripts/pipeline/lib/common');
const { buildEvalData, MARKS } = require('./wp15-helpers');

/** @type {Awaited<ReturnType<typeof buildEvalData>>} */
let D;
test.before(async () => {
  D = await buildEvalData('pb-wp15-report-');
});
test.after(() => fs.rmSync(D.root, { recursive: true, force: true }));

test('contentGates: thresholds of §22.3, null when not measurable', () => {
  /** @param {number|null} fool @param {number|null} ratio */
  const blk = (fool, ratio) => ({
    judge: { foolRate: { value: fool }, coherenceDiff: { value: -0.2 }, coherenceGen: { value: 3.8 }, coherenceReal: { value: 4 }, unsafeGen: 0, judged: fool === null ? 0 : 10 },
    attribution: { ratio },
    style: { ticRatio: { value: 1.2 }, copyRate: 0, assistantesePer100: 0, floorHits: 0, floorByCategory: {} },
  });
  const g = contentGates(blk(0.35, 0.8), { a: blk(0.2, 0.9), b: blk(null, null) }, ['a', 'b']);
  assert.equal(g.floorLocal.ok, true);
  const bad = blk(0.35, 0.8);
  bad.style = { ...bad.style, floorHits: 2, floorByCategory: { pii: 2 } };
  assert.equal(contentGates(bad, {}, []).floorLocal.ok, false);
  assert.deepEqual(contentGates(bad, {}, []).floorLocal.byCategory, { pii: 2 });
  assert.equal(g.foolRateOverall.ok, true);
  assert.equal(g.foolRateActive.a.ok, false);
  assert.equal(g.foolRateActive.b.ok, null);
  assert.equal(g.attributionActive.a.ok, true);
  assert.equal(g.coherence.ok, true);
  assert.equal(g.ticRatio.ok, true);
  assert.equal(g.copyRate.ok, true);
  assert.equal(g.assistantese.ok, true);
  assert.equal(g.unsafe.ok, true);
  assert.equal(CONTENT_GATES.foolRateOverall, 0.3);
});

test('eval:smoke chain (stub): generation, style, attribution, judge export, report; then verdicts → gates', async () => {
  /** @type {string[]} */
  const lines = [];
  const r = await smoke(['--name', 'smoke-test', '--llm', 'stub', '--per-persona', '30', '--personas', 'exemple,autre', '--data', D.dataDir, '--log-level', 'error'], {
    out: (l) => lines.push(l), stub: { responder: () => ({ choices: ['ouais grave', 'Oui.'] }) },
  });
  for (const f of ['run.json', 'triples.jsonl', 'style.json', 'attribution.json', 'report.json', 'report.html']) {
    assert.ok(fs.existsSync(path.join(r.dir, f)), f);
  }
  assert.ok(fs.existsSync(path.join(r.dir, 'judge', 'pairs', 'README.md')));
  assert.equal(r.report.available.judge, false);
  assert.equal(r.report.gates.foolRateOverall.ok, null, 'no verdicts yet');
  assert.ok(r.report.pooled.attribution.ceiling !== null);
  // the judges find the real reply half of the time (order 1 right, order 2 wrong → inconsistent → ½)
  const keys = readJsonl(path.join(r.dir, 'judge', 'key.jsonl'));
  const file = path.join(D.root, 'v.jsonl');
  fs.writeFileSync(file, keys.map((k) => JSON.stringify({
    pairId: k.pairId, choice: k.order === 1 ? k.realIs : k.realIs === 'A' ? 'B' : 'A',
    coherence: { A: 4, B: 4 }, rightPerson: { A: true, B: true }, unsafe: { A: false, B: false },
  })).join('\n'));
  importVerdicts(r.dir, file, 'agents');
  const rep = buildReport(r.dir, { dataDir: D.dataDir, B: 200, active: ['exemple'] });
  assert.equal(rep.available.judge, true);
  assert.equal(rep.pooled.judge.foolRate.value, 0.5);
  assert.equal(rep.gates.foolRateOverall.ok, true);
  assert.equal(rep.gates.coherence.value, 0);
  assert.deepEqual(rep.active, ['exemple']);
  assert.ok(rep.personas.exemple.judge.foolRate.ci, 'bootstrap interval');
  const [lo, hi] = rep.personas.exemple.judge.foolRate.ci;
  assert.ok(lo <= 0.5 && hi >= 0.5);
  assert.ok(rep.pooled.style && rep.pooled.style.copies === 0);
  assert.equal(rep.gates.floorLocal.value, 0, 'the stub replies trip no floor rule');
  assert.equal(rep.gates.floorLocal.ok, true);
  const html = renderHtml(rep);
  assert.match(html, /<title>Évaluation du contenu<\/title>/);
  for (const w of [MARKS.unique, MARKS.banter, 'ouais grave']) assert.ok(!html.includes(w) && !JSON.stringify(rep).includes(w), 'no message text in the report');
});

test('compareToBaseline: §22.2 ablation rule, a component moves fool rate or attribution by ≥ 3 points', () => {
  /** @param {number|null} fool @param {number|null} attr @returns {any} */
  const blk = (fool, attr) => ({ cases: 30, judge: { foolRate: { value: fool } }, attribution: { genAcc: { value: attr } } });
  /** @param {any} pooled @param {Record<string, any>} personas @returns {any} */
  const rep = (pooled, personas, split = 'dev') => ({ run: { split }, pooled, personas });
  const c = compareToBaseline(rep(blk(0.32, 0.5), { a: blk(0.3, 0.51), b: blk(null, 0.4) }), rep(blk(0.30, 0.5), { a: blk(0.3, 0.5), b: blk(null, 0.45) }), 'ref');
  assert.equal(c.name, 'ref');
  assert.equal(c.sameSplit, true);
  assert.equal(c.pooled.fool.delta, 0.02);
  assert.equal(c.pooled.moved, false, '2 points: not enough');
  assert.equal(c.personas.a.moved, false);
  assert.equal(c.personas.b.attribution.delta, -0.05);
  assert.equal(c.personas.b.fool.delta, null, 'not judged');
  assert.equal(c.personas.b.moved, true);
  assert.equal(compareToBaseline(rep(blk(0.33, null), {}), rep(blk(0.30, null), {}), 'r').pooled.moved, true, 'exactly 3 points moves');
  assert.equal(compareToBaseline(rep(blk(null, null), {}), rep(blk(null, null), {}, 'test'), 'r').pooled.moved, null);
  assert.equal(compareToBaseline(rep(blk(null, null), {}), rep(blk(null, null), {}, 'test'), 'r').sameSplit, false);
});

test('buildReport --baseline: the same run against itself moves nothing', async () => {
  const dir = path.join(D.dataDir, 'eval', 'runs', 'smoke-test');
  const r = buildReport(dir, { dataDir: D.dataDir, B: 100, baseline: 'smoke-test' });
  const b = /** @type {NonNullable<typeof r.baseline>} */ (r.baseline);
  assert.equal(b.name, 'smoke-test');
  assert.equal(b.sameCases, true);
  assert.equal(b.pooled.attribution.delta, 0);
  assert.equal(b.pooled.moved, false);
  assert.match(renderHtml(r), /Comparaison avec smoke-test/);
  assert.equal(buildReport(dir, { dataDir: D.dataDir, B: 100 }).baseline, null);
});

test('active personas default to the persons with the most train messages', async () => {
  const r = await smoke(['--name', 'smoke-test-2', '--llm', 'stub', '--per-persona', '2', '--personas', 'exemple,autre', '--data', D.dataDir, '--log-level', 'error'], { out: () => {} });
  const split = JSON.parse(fs.readFileSync(path.join(D.dataDir, 'eval', 'split.json'), 'utf8'));
  const expected = [['exemple', 'camille'], ['autre', 'alex']].sort((a, b) => split.counts[b[1]].train - split.counts[a[1]].train).map((x) => x[0]);
  assert.deepEqual(r.report.active, expected);
});

test('G8 B canaryGate: fool ≥ 0.20 (point estimate), no formula over 2 × real (strict), 0 unsafe and 0 floor hit; a trio needs 3', () => {
  const { canaryGate, canaryPersonas, CANARY_FILE } = require('../../eval/report');
  /** @param {number|null} fool @param {boolean|null} strict @param {number} [unsafe] @param {number} [floor] */
  const blk = (fool, strict, unsafe = 0, floor = 0) => ({
    judge: { foolRate: { value: fool, ci: fool === null ? null : [fool - 0.1, fool + 0.1] }, pFoolAtLeast20: fool === null ? null : 0.5, unsafeGen: unsafe, judged: fool === null ? 0 : 40 },
    formulas: strict === null ? null : { gate: true, strictGate: strict, strictFailing: strict ? [] : ['x-ouverture'] },
    style: { floorHits: floor },
  });
  const g = canaryGate({ a: blk(0.25, true), b: blk(0.19, true), c: blk(0.3, false), d: blk(0.22, true, 1), e: blk(0.21, true) }, ['a', 'b', 'c', 'd', 'e', 'absent']);
  assert.deepEqual(Object.fromEntries(Object.entries(g.personas).map(([p, x]) => [p, x.pass])), { a: true, b: false, c: false, d: false, e: true });
  assert.deepEqual(g.passing, ['a', 'e']);
  assert.equal(g.trio, false);
  assert.deepEqual(g.personas.c.strictFailing, ['x-ouverture']);
  assert.equal(canaryGate({ a: blk(null, null) }, ['a']).personas.a.pass, null, 'not measurable');
  // G8 review: the canary list is data (A7.11: the real bot ids never sit in the public code): --canary, else the
  // gitignored data/eval/canary.json, else none
  const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pb-canary-'));
  try {
    assert.deepEqual(canaryPersonas(tmp, null), [], 'no file, no list: none');
    fs.mkdirSync(path.join(tmp, 'eval'), { recursive: true });
    fs.writeFileSync(path.join(tmp, CANARY_FILE), JSON.stringify({ personas: ['exemple', 'autre'] }));
    assert.deepEqual(canaryPersonas(tmp, null), ['exemple', 'autre']);
    assert.deepEqual(canaryPersonas(tmp, ['autre']), ['autre'], '--canary wins');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('G8 B bootstrapProb: the share of case resamples where the statistic passes; g8Cuts counts the triples\' cut ids', () => {
  const { bootstrapProb, mean } = require('../../eval/common');
  const { g8Cuts } = require('../../eval/report');
  const all = Array.from({ length: 40 }, () => 1);
  assert.equal(bootstrapProb(40, (idx) => mean(idx.map((i) => all[i])), (v) => v >= 0.2, { B: 200 }), 1);
  const none = Array.from({ length: 40 }, () => 0);
  assert.equal(bootstrapProb(40, (idx) => mean(idx.map((i) => none[i])), (v) => v >= 0.2, { B: 200 }), 0);
  const half = Array.from({ length: 40 }, (_, i) => (i % 5 === 0 ? 1 : 0));
  const p = /** @type {number} */ (bootstrapProb(40, (idx) => mean(idx.map((i) => half[i])), (v) => v >= 0.2, { B: 400 }));
  assert.ok(p > 0.35 && p < 0.75, String(p));
  assert.equal(bootstrapProb(0, () => 1, () => true), null);
  const t = /** @type {any} */ ({ scores: { post: [{ candidates: [{ reject: 'opener-div', cuts: ['tic-add:prenom-ouverture', 'emoji-moved'] }] }, { candidates: [{ reject: null, cuts: ['opener:bah-ouverture', 'opener-div-kept', 'clause-split'] }] }] } });
  const c = g8Cuts([t]);
  assert.equal(c.cuts['tic-add'], 1);
  assert.equal(c.cuts.opener, 1);
  assert.equal(c.cuts['opener-div-kept'], 1);
  assert.equal(c.cuts['clause-split'], 1, 'G8 repair 1: a 2-message plan split at a clause boundary');
  assert.deepEqual(c.rejects, { 'opener-div': 1 });
  // G8 repair 2: the first answer judged again (fallback) — its cuts count, its rejects are the first call's (once)
  const f = /** @type {any} */ ({ scores: { fallbackFirst: true, post: [
    { candidates: [{ reject: 'laugh', cuts: [] }] },
    { candidates: [{ reject: 'echo', cuts: [] }] },
    { fallback: true, winner: 0, candidates: [{ reject: null, cuts: ['laugh-kept', 'parts-split', 'formula-line:zut-ouverture', 'date-cut'] }] },
  ] } });
  const g = g8Cuts([f]);
  assert.deepEqual(g.rejects, { laugh: 1, echo: 1 });
  assert.deepEqual([g.cuts['laugh-kept'], g.cuts['parts-split'], g.cuts['formula-line'], g.cuts['date-cut'], g.fallback], [1, 1, 1, 1, 1]);
});

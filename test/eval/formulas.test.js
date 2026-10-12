'use strict';
/** G7 formula gate (eval/formulas.js) and the formula ratio of eval/style.js, on invented lines and formulas. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { formulaMetrics, formulaRefs, gateMax, strictMax, rejections, main } = require('../../eval/formulas');
const { styleMetrics } = require('../../eval/style');
const { compileTic } = require('../../src/post/repetition');

const W = "A-Za-z0-9\\u00C0-\\u024F'\\u2019";
const ZUT = `^\\s*(?:zut)(?![${W}])`;
const HIHI = `(?<![${W}])(?:hihi)(?![${W}])`;

/** @param {string} caseId @param {string[]|null} gen @param {any} [scores] @returns {any} */
const triple = (caseId, gen, scores = {}, personaId = 'exemple') => ({
  caseId, personaId, personId: 'camille', split: 'dev', real: ['peu importe'],
  generated: gen ? { kind: 'speak', lines: gen } : { kind: 'silence', reason: 'no-survivor' }, scores,
});

const refs = () => ({
  formulas: [
    { id: 'zut-ouverture', kind: 'opener', mode: 'reject', rate: 0.01, re: /** @type {RegExp} */ (compileTic(ZUT)) },
    { id: 'hihi', kind: 'laugh', mode: 'remove', rate: 0.2, re: /** @type {RegExp} */ (compileTic(HIHI)) },
  ],
  dates: { year: 0.01, clock: 0.01 },
});

test('gateMax: twice the real rate over the generated lines, rounded up, at least one', () => {
  assert.equal(gateMax(0.003, 100), 1);
  assert.equal(gateMax(0, 100), 1);
  assert.equal(gateMax(0.02, 100), 4);
  assert.equal(gateMax(0.025, 100), 5);
  assert.equal(gateMax(0.026, 100), 6);
});

test('strictMax (G7 review): the A12.2 wording, floor(2 × rate × lines), no use tolerated', () => {
  assert.equal(strictMax(0.003, 40), 0, 'one line in 40 of a 0.3 % formula is 8 × its rate: over the strict gate');
  assert.equal(gateMax(0.003, 40), 1, '… while the tolerant gate lets it through');
  assert.equal(strictMax(0.003, 334), 2);
  assert.equal(strictMax(0.0375, 40), 3);
  assert.equal(gateMax(0.0375, 40), 3);
  assert.equal(strictMax(0.037, 40), 2, '3 in 40 would be 2.03 × 3.7 %');
  assert.equal(gateMax(0.037, 40), 3);
  assert.equal(strictMax(0, 500), 0);
});

test('rejections (G7 review): tic-quota rejects split by whether the call hint named the formula (priming check)', () => {
  const t1 = triple('1', null, { regenerated: true, hinted: [['a', 'b'], ['b']], post: [
    { candidates: [{ reject: 'tic-quota', tic: 'a' }] }, { candidates: [{ reject: 'tic-quota', tic: 'c' }] }] });
  const t2 = triple('2', ['ok'], { hinted: [['a']], post: [{ candidates: [{ reject: null }] }] });
  const t3 = triple('3', ['ok'], { post: [{ candidates: [{ reject: 'tic-quota', tic: 'a' }] }] });
  const r = rejections([t1, t2, t3]);
  assert.deepEqual(r.byHint, {
    a: { hinted: 2, rejectedHinted: 1, rejectedUnhinted: 0 },
    b: { hinted: 2, rejectedHinted: 0, rejectedUnhinted: 0 },
    c: { hinted: 0, rejectedHinted: 0, rejectedUnhinted: 1 },
  }, 'a triple without `hinted` (older runs) is left out of the split');
  assert.deepEqual(r.byFormula, { a: 2, c: 1 });
});

test('formulaMetrics: per formula count, rates, ratio and gate; reply share; dates; post rejections; no text', () => {
  const post = { regenerated: true, post: [{ candidates: [{ reject: 'tic-quota', tic: 'zut-ouverture' }] }, { candidates: [{ reject: 'invented-date' }, { reject: null }] }] };
  const triples = [
    triple('1', ['zut alors', 'hihi']),
    triple('2', ['zut encore', '[gif: chat]']),
    triple('3', ['rien à dire', 'en 2019 et à 21h']),
    triple('4', null, post),
    triple('5', ['hihi hihi']),
  ];
  const r = formulaMetrics(triples, { refs, order: ['exemple'] });
  const p = r.personas.exemple;
  assert.equal(p.cases, 5);
  assert.equal(p.spoken, 4);
  assert.equal(p.genLines, 6, 'GIF slots are not lines');
  const zut = p.perFormula.find((/** @type {any} */ f) => f.id === 'zut-ouverture');
  assert.deepEqual({ count: zut.count, max: zut.max, gate: zut.gate, genPer100: zut.genPer100, realPer100: zut.realPer100 },
    { count: 2, max: 1, gate: false, genPer100: 33.33, realPer100: 1 });
  assert.equal(zut.ratio, 33.33);
  const hihi = p.perFormula.find((/** @type {any} */ f) => f.id === 'hihi');
  assert.deepEqual({ count: hihi.count, max: hihi.max, gate: hihi.gate }, { count: 2, max: 3, gate: true });
  assert.equal(p.gate, false);
  assert.deepEqual(p.failing, ['zut-ouverture']);
  assert.equal(p.replyShare, 0.75, '3 of the 4 spoken replies carry a formula');
  assert.equal(p.lineShare, 0.667);
  // G8 B: the strict reading of the date gate alongside (floor(2 × 0.01 × 6) = 0: one dated line fails it)
  assert.deepEqual(p.years, { count: 1, replies: 1, genPer100: 16.67, realPer100: 1, max: 1, gate: true, strictMax: 0, strictGate: false });
  assert.equal(p.clocks.count, 1);
  assert.equal(p.clocks.replies, 1);
  // G7 DEV check n° 2: one reply of two dated lines is 2 lines (the gate's unit) in 1 reply
  const two = formulaMetrics([triple('1', ['rien à dire', 'à 21h', 'sinon à 14h30'])], { refs, order: ['exemple'] }).personas.exemple;
  assert.deepEqual({ c: two.clocks.count, r: two.clocks.replies, max: two.clocks.max, gate: two.clocks.gate }, { c: 2, r: 1, max: 1, gate: false });
  assert.deepEqual({ q: p.post.ticQuota, d: p.post.inventedDate, regen: p.post.regenerated, s: p.post.silences },
    { q: 1, d: 1, regen: 1, s: { 'no-survivor': 1 } });
  assert.deepEqual(p.post.byFormula, { 'zut-ouverture': 1 });
  assert.deepEqual(r.pooled, { formulas: 2, failing: 1, gate: false, strictFailing: 1, strictGate: false, replyShare: 0.75, lineShare: 0.667 });
  assert.deepEqual({ smax: hihi.strictMax, s: hihi.strictGate, zmax: zut.strictMax, z: zut.strictGate }, { smax: 2, s: true, zmax: 0, z: false });
  const text = JSON.stringify(r);
  for (const w of ['zut alors', 'rien à dire', 'hihi hihi']) assert.ok(!text.includes(w), 'no text in the output');
});

test('formulaRefs reads the formula tics and dates of a lexicon (mined tics ignored); main writes formulas.json', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-formulas-'));
  try {
    const data = path.join(root, 'data');
    fs.mkdirSync(path.join(data, 'stats'), { recursive: true });
    fs.writeFileSync(path.join(data, 'stats', 'camille.lexicon.json'), JSON.stringify({
      personId: 'camille', terms: [],
      tics: [{ id: 'frr', regex: `(?<![${W}])frr(?![${W}])`, ratePerMsg: 0.1 }, { id: 'zut-ouverture', regex: ZUT, ratePerMsg: 0.01, mode: 'reject', kind: 'opener' }],
      dates: { year: 0.002, clock: 0.008 },
    }));
    const r = formulaRefs(data, 'camille');
    assert.deepEqual(r.formulas.map((f) => f.id), ['zut-ouverture']);
    assert.deepEqual(r.dates, { year: 0.002, clock: 0.008 });
    assert.deepEqual(formulaRefs(data, 'personne'), { formulas: [], dates: null });
    const run = path.join(data, 'eval', 'runs', 'r1');
    fs.mkdirSync(run, { recursive: true });
    fs.writeFileSync(path.join(run, 'run.json'), JSON.stringify({ version: 1, personas: [{ id: 'exemple', personId: 'camille' }] }));
    fs.writeFileSync(path.join(run, 'triples.jsonl'), `${[triple('1', ['zut alors']), triple('2', ['ok'])].map((t) => JSON.stringify(t)).join('\n')}\n`);
    /** @type {string[]} */
    const out = [];
    const write = process.stdout.write;
    process.stdout.write = /** @type {any} */ ((/** @type {string} */ s) => { out.push(s); return true; });
    try {
      assert.equal(await main(['--run', 'r1', '--data', data]), 0);
    } finally {
      process.stdout.write = write;
    }
    const saved = JSON.parse(fs.readFileSync(path.join(run, 'formulas.json'), 'utf8'));
    assert.equal(saved.personas.exemple.perFormula[0].count, 1);
    assert.equal(saved.personas.exemple.gate, true, 'one use is always tolerated');
    assert.match(out.join(''), /exemple\s+OK/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('style: formula tics are counted in the tic ratio and alone in formulaRatio', () => {
  const tics = [
    { id: 'frr', re: /** @type {RegExp} */ (compileTic(`(?<![${W}])frr(?![${W}])`)) },
    { id: 'zut-ouverture', re: /** @type {RegExp} */ (compileTic(ZUT)) },
  ];
  const ticRates = { frr: 0.4, 'zut-ouverture': 0.1 };
  const st = (/** @type {string} */ id, /** @type {string[]} */ gen) => ({ ...triple(id, gen), real: ['frr'] });
  const triples = [st('1', ['zut alors']), st('2', ['ok frr']), st('3', ['ok']), st('4', ['ok'])];
  const r = styleMetrics(triples, { refs: () => ({ tics, ticRates, formulaIds: ['zut-ouverture'], copyset: null, close: () => {} }), order: ['exemple'] });
  const s = r.personas.exemple;
  assert.equal(s.formulas, 1);
  assert.equal(s.ticRatio, 1, '2 hits / 4 messages / 0.5');
  assert.equal(s.formulaRatio, 2.5, '1 hit / 4 messages / 0.1');
  assert.equal(s.formulaRatioReal, 0);
  // without formula ids: null
  const plain = styleMetrics(triples, { refs: () => ({ tics, ticRates, copyset: null, close: () => {} }), order: ['exemple'] });
  assert.equal(plain.personas.exemple.formulaRatio, null);
});

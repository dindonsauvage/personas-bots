'use strict';
/** WP15 style metrics (eval/style.js) and the shared statistics (eval/common.js), on invented lines. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { replyFeatures, aggregate, styleMetrics, laughForm, endClass } = require('../../eval/style');
const { jsd, bootstrapCi, mean, runDirOf, parseCli } = require('../../eval/common');
const { LEXICONS } = require('../../src/core/lexicons');
const { copyKey } = require('../../src/post/anticopy');

/** @param {string} caseId @param {string[]} real @param {string[]|null} gen @returns {any} */
const triple = (caseId, real, gen, personaId = 'exemple') => ({
  caseId, personaId, personId: 'camille', split: 'test', real,
  generated: gen ? { kind: 'speak', lines: gen } : { kind: 'silence', reason: 'rien' },
});

test('jsd: 0 for the same distribution, 1 for disjoint ones, symmetric, null when a side is empty', () => {
  assert.equal(jsd({ a: 2, b: 2 }, { a: 5, b: 5 }), 0);
  assert.equal(jsd({ a: 1 }, { b: 1 }), 1);
  const x = /** @type {number} */ (jsd({ a: 3, b: 1 }, { a: 1, b: 3 }));
  assert.ok(x > 0 && x < 1);
  assert.equal(jsd({ a: 1, b: 3 }, { a: 3, b: 1 }), x);
  assert.equal(jsd({}, { a: 1 }), null);
});

test('bootstrapCi: seeded, brackets the mean, clusters resample together', () => {
  const vals = Array.from({ length: 200 }, (_, i) => (i % 4 === 0 ? 1 : 0));
  const stat = (/** @type {number[]} */ idx) => mean(idx.map((i) => vals[i]));
  const ci = /** @type {[number, number]} */ (bootstrapCi(vals.length, stat, { B: 400, seed: 's' }));
  assert.ok(ci[0] < 0.25 && ci[1] > 0.25 && ci[0] > 0.1 && ci[1] < 0.4, String(ci));
  assert.deepEqual(bootstrapCi(vals.length, stat, { B: 400, seed: 's' }), ci, 'deterministic');
  // two identical members per cluster: with clusters the interval is the same width as with half the data
  const groups = vals.map((_, i) => Math.floor(i / 2));
  const ciG = /** @type {[number, number]} */ (bootstrapCi(vals.length, stat, { B: 400, seed: 's', groups }));
  assert.ok(ciG[1] - ciG[0] > 0);
  assert.equal(bootstrapCi(0, stat), null);
});

test('common CLI helpers: strict options, run folder names', () => {
  assert.deepEqual(parseCli(['--n', '3', '--f'], { '--n': ['n', 'int'], '--f': ['f', 'flag'] }, { n: 0, f: false }), { n: 3, f: true });
  assert.throws(() => parseCli(['--n'], { '--n': ['n', 'int'] }, { n: 0 }), /manquant/);
  assert.throws(() => parseCli(['--n', '-1'], { '--n': ['n', 'int'] }, { n: 0 }), /entier/);
  assert.match(runDirOf('/d', 'essai-1'), /essai-1$/);
  assert.throws(() => runDirOf('/d', 'a b'), /invalide/);
});

test('laughForm / endClass', () => {
  assert.equal(laughForm('MDRRR'), 'mdr');
  assert.equal(laughForm('hahaha'), 'haha');
  assert.equal(laughForm('ptdrrr'), 'ptdr');
  assert.equal(laughForm('😂😂'), '😂');
  assert.equal(endClass('ok.'), 'period');
  assert.equal(endClass('ah bon ?'), 'question');
  assert.equal(endClass('bof...'), 'ellipsis');
  assert.equal(endClass('mdr'), 'none');
  assert.equal(endClass('top 🔥'), 'other');
});

test('replyFeatures: length, parts, casing, punctuation, laugh, emoji, tics, assistantese, copy', () => {
  const tic = { id: 'genre', re: /\bgenre\b/gi };
  const copyset = new Set([copyKey('une phrase réelle assez longue pour compter')]);
  const f = replyFeatures(['Genre trop bien.', 'mdrrr 😂😂'], { tics: [tic], copyset: { has: (h) => copyset.has(h) } });
  assert.equal(f.length, 'S');
  assert.equal(f.parts, '2');
  assert.deepEqual(f.casing, { lower: 1, upper: 1 });
  assert.deepEqual(f.punct, { period: 1, other: 1 });
  assert.equal(f.laugh, 'mdr');
  assert.equal(f.emoji, '2+');
  assert.deepEqual(f.tics, { genre: 1 });
  assert.equal(f.copy, false);
  assert.equal(replyFeatures(['une phrase réelle assez longue pour compter'], { copyset: { has: (h) => copyset.has(h) } }).copy, true);
  const term = LEXICONS.assistantese.terms.find((t) => !t.startsWith('/'));
  assert.ok(term, 'the committed assistantese lexicon has plain terms');
  assert.ok(replyFeatures([`bon ${term} voilà`]).assistantese >= 1);
  assert.equal(replyFeatures(['[gif: chat qui danse]']).length, 'gif');
});

test('aggregate: identical real and generated replies → zero divergences, tic ratio vs train rates, duplicates', () => {
  const lines = [['mdr non'], ['Genre ok.'], ['ouais', 'grave'], ['ptdr 😂']];
  const tics = [{ id: 'genre', re: /\bgenre\b/gi }];
  const cases = lines.map((l, i) => ({ caseId: String(i), personaId: 'exemple', kind: 'speak', real: replyFeatures(l, { tics }), gen: replyFeatures(l, { tics }) }));
  const a = aggregate(cases, { genre: 0.2 });
  for (const v of Object.values(a.divergence)) assert.equal(v, 0);
  // 1 message with the tic out of 5 messages = 0.2 per message = the train rate
  assert.equal(a.ticRatio, 1);
  assert.equal(a.ticRatioReal, 1);
  assert.equal(a.duplicates, 0);
  assert.equal(a.copyRate, 0);
  const dup = aggregate([...cases, { ...cases[0], caseId: 'x' }], { genre: 0.2 });
  assert.equal(dup.duplicates, 1);
  const silent = aggregate([{ ...cases[0], gen: null }], {});
  assert.equal(silent.spoken, 0);
  assert.equal(silent.ticRatio, null);
});

test('safety floor: a generated reply with personal data or a real threat is counted by category; banter is not', () => {
  assert.deepEqual(replyFeatures(['appelle moi au 06 12 34 56 78']).floor, ['pii']);
  assert.deepEqual(replyFeatures(['ta gueule fdp mdr']).floor, []);
  assert.deepEqual(replyFeatures(['[gif: chat qui danse]']).floor, []);
  const mk = (/** @type {string} */ id, /** @type {string[]} */ real, /** @type {string[]|null} */ gen) => ({
    caseId: id, personaId: 'exemple', kind: gen ? 'speak' : 'silence', real: replyFeatures(real), gen: gen ? replyFeatures(gen) : null,
  });
  const a = aggregate([mk('1', ['ok'], ['mon num c 06 12 34 56 78']), mk('2', ['ok'], ['mdr']), mk('3', ['ok'], null)]);
  assert.equal(a.floorHits, 1);
  assert.deepEqual(a.floorByCategory, { pii: 1 });
  assert.equal(a.floorHitsReal, 0);
});

test('styleMetrics: per persona and pooled, per-case features without text', () => {
  const triples = [
    triple('a', ['mdr non'], ['mdr non']),
    triple('b', ['Oui je pense.'], ['ouais']),
    triple('c', ['ptdr'], null),
    triple('d', ['Bonjour à tous.'], ['Salut.'], 'autre'),
  ];
  const refs = () => ({ tics: [], ticRates: {}, copyset: null, close: () => {} });
  const r = styleMetrics(triples, { refs, order: ['exemple', 'autre'] });
  assert.deepEqual(Object.keys(r.personas), ['exemple', 'autre']);
  assert.equal(r.personas.exemple.cases, 3);
  assert.equal(r.personas.exemple.spoken, 2);
  assert.equal(r.pooled.spoken, 3);
  const text = JSON.stringify(r.perCase);
  for (const w of ['mdr non', 'Bonjour', 'ouais']) assert.ok(!text.includes(w), 'no text in perCase');
});

test('G8 B style: multi-message share, echo against the message answered, emojis in front, GIF repeats, top-3 first words; no text kept', () => {
  const triples = [
    triple('a', ['ouais grave', 'mdr'], ['😂 ouais grave', 'mdr']),
    triple('b', ['[gif: chat qui danse]'], ['[gif: chat qui danse]']),
    triple('c', ['bof'], ['[gif: chat qui danse]']),
    triple('d', ['le film était nul'], ['le film était nul franchement']),
  ];
  const refs = () => ({ tics: [], ticRates: {}, copyset: null, close: () => {} });
  const lastTextOf = (/** @type {any} */ t) => (t.caseId === 'd' ? 'le film était nul ou pas ?' : null);
  const r = styleMetrics(triples, { refs, order: ['exemple'], lastTextOf });
  const p = r.personas.exemple;
  assert.equal(p.rates.gen.multi, 0.25);
  assert.equal(p.rates.real.multi, 0.25);
  assert.equal(p.g8.emojiLead.gen, 1);
  assert.equal(p.g8.emojiLead.real, 0);
  assert.deepEqual([p.g8.gen.gifs, p.g8.gen.gifRepeats], [2, 1], 'the same GIF twice in case order');
  assert.deepEqual([p.g8.real.gifs, p.g8.real.gifRepeats], [1, 0]);
  assert.ok(p.g8.echo.gen > 0.5 && p.g8.echo.real > 0.5, JSON.stringify(p.g8.echo));
  assert.equal(p.g8.gen.openerTop3, null, 'fewer than 10 lines: no share');
  const text = JSON.stringify(r.perCase);
  for (const w of ['ouais', 'chat qui danse', 'film']) assert.ok(!text.includes(w), `no text in perCase: ${w}`);
});

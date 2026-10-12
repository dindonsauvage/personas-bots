'use strict';
/** G8 B: the formula miner (eval/mine.js) — features of a line, opener classes, the candidates of a person; DEV only. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { lineFeatures, minePerson, namesOf, tokensOf, OPENER_CLASSES } = require('../../eval/mine');
const { compileLexicons } = require('../../src/core/scene');

const lex = compileLexicons(null);
const opts = { names: new Set(['camille', 'alex']), laughToken: lex.laughToken };
/** @param {string} s */
const feats = (s) => lineFeatures(tokensOf(s, lex).tokens, opts);

test('G8 B lineFeatures: openers, n-grams, laughs and the opener classes (an infinitive in front)', () => {
  const f = feats('Manger des pâtes à minuit');
  assert.ok(f.has('open1|manger') && f.has('class|opener:infinitive'));
  assert.ok(!feats('hier soir on a mangé').has('class|opener:infinitive'));
  assert.ok(feats('Clairement pas').has('class|opener:adverb'));
  assert.ok(feats('Tranquillement posé').has('class|opener:adverb'));
  assert.ok(feats('mdrrr trop drôle').has('laugh|mdr'));
  assert.ok(![...feats('Alex il dort')].some((k) => k.startsWith('ng') && k.includes('alex')), 'a name is never a feature');
  assert.equal(OPENER_CLASSES.infinitive[1], '{INF}');
  assert.deepEqual([...namesOf({ persons: [{ personId: 'lea', firstName: 'Léa', aliases: [{ a: 'Lele' }] }] })].sort(), ['lea', 'lele']);
});

test('G8 B minePerson: a class over-played against the person\'s train messages is a candidate with its pattern; under the ratio it is not', () => {
  const gen = ['Manger des pâtes', 'Dormir un peu', 'Jouer ce soir', 'ok pourquoi pas', 'Regarder un film'];
  const triples = gen.map((l, i) => /** @type {any} */ ({ caseId: String(i), convId: i, personId: 'camille', generated: { kind: 'speak', lines: [l] } }));
  const real = Array.from({ length: 200 }, (_, i) => (i === 0 ? 'Manger dehors' : `ouais grave ${i}`));
  const r = minePerson(triples, real, { names: new Set(), lex, minCount: 3, minConvs: 3, ratio: 2 });
  const row = r.rows.find((x) => x.feature === 'class|opener:infinitive');
  assert.ok(row);
  assert.equal(row?.pattern, '{INF}');
  assert.equal(row?.gen, 4);
  assert.equal(r.genLines, 5);
  // the same rate in the real messages: no candidate
  const realToo = Array.from({ length: 10 }, (_, i) => (i < 8 ? 'Manger dehors' : 'ok'));
  assert.ok(!minePerson(triples, realToo, { names: new Set(), lex, minCount: 3, minConvs: 3, ratio: 2 }).rows.some((x) => x.feature === 'class|opener:infinitive'));
});

test('G8 B eval/mine.js refuses a TEST run (no formula is chosen on the test split)', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { main } = require('../../eval/mine');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-mine-'));
  try {
    fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ version: 1, split: 'test' }));
    fs.writeFileSync(path.join(dir, 'triples.jsonl'), `${JSON.stringify({ caseId: '1', personId: 'camille', split: 'test', generated: { kind: 'speak', lines: ['ok'] } })}\n`);
    await assert.rejects(main(['--run', dir, '--data', dir]), /seuls les runs DEV/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

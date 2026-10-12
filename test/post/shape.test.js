'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { shape, trimToLastSentence, fitParts, splitSentences, cutToBudget, fillParts } = require('../../src/post/shape');
const { countWords } = require('../../src/post/text');
const { fixtures, makePlan } = require('../fixtures/post');

// Fixture stats: words p50 = 5, p75 = 9, p95 = 20 → length budget round(20 × 1.3) = 26 words.

test('trimToLastSentence (ported from b4d1674) keeps the original behaviour', () => {
  assert.equal(trimToLastSentence('ça marche.'), 'ça marche.');
  assert.equal(trimToLastSentence('trop drôle 😂'), 'trop drôle 😂');
  assert.equal(trimToLastSentence('regarde :pepe_triste:'), 'regarde :pepe_triste:');
  assert.equal(trimToLastSentence('Première phrase complète. Et la deuxième qui se coupe au mil'), 'Première phrase complète.');
  assert.equal(trimToLastSentence('un truc assez long, et puis la suite qui coupe'), 'un truc assez long');
  assert.equal(trimToLastSentence('aucune ponctuation ici du tout'), 'aucune ponctuation ici du tout');
  assert.equal(trimToLastSentence(''), '');
  assert.equal(trimToLastSentence(null), null);
});

test('lines within plan.parts ± 1 are left alone', () => {
  const { stats } = fixtures();
  assert.deepEqual(shape(['ouais', 'grave'], makePlan({ parts: 1 }), stats), ['ouais', 'grave']);
  assert.deepEqual(shape(['a b', 'c d', 'e f'], makePlan({ parts: 2 }), stats), ['a b', 'c d', 'e f']);
});

test('too many lines: short fragments are merged, then the tail is truncated', () => {
  // merge: fragments of ≤ 5 words together
  assert.deepEqual(fitParts(['ouais', 'grave', 'mdr'], 1, 5), ['ouais grave mdr']);
  // nothing short enough to merge: keep the first `parts` lines
  const long = ['un deux trois quatre', 'cinq six sept huit', 'neuf dix onze douze', 'treize quatorze quinze seize'];
  assert.deepEqual(fitParts(long, 2, 5), long.slice(0, 2));
  // GIF slots are never merged
  assert.deepEqual(fitParts(['a', '[gif: chat]', 'b', 'c'], 1, 5), ['a']);
});

test('over p95 × 1.3 words: cut at a sentence boundary and flag "long"', () => {
  const { stats } = fixtures();
  const flags = new Set();
  const first = 'je sais pas trop quoi te dire sur ce sujet franchement mais bon.';
  const second = 'en vrai le jeu il est bien mais il est beaucoup trop cher pour ce que c’est';
  const out = shape([`${first} ${second}`], makePlan({ parts: 1 }), stats, flags);
  assert.deepEqual(out, [first]);
  assert.ok(flags.has('long'));
  // a later line that does not fit is dropped: with no boundary inside the budget it is not cut mid-sentence (A11.1)
  const flags2 = new Set();
  const twenty = Array.from({ length: 20 }, (_, i) => `m${i}`).join(' ');
  assert.deepEqual(shape([twenty, 'un deux trois quatre cinq six sept huit'], makePlan({ parts: 2 }), stats, flags2), [twenty]);
  assert.ok(flags2.has('long'));
  assert.ok(shape([twenty], makePlan({ parts: 1 }), stats).length === 1);
});

test('A11.1: cutToBudget never emits a line cut mid-sentence', () => {
  const { stats } = fixtures();
  const twenty = Array.from({ length: 20 }, (_, i) => `m${i}`).join(' ');
  // a single unpunctuated line over the budget (26 words) is dropped whole → empty (the candidate becomes invalid)
  const flags = new Set();
  const long = Array.from({ length: 30 }, (_, i) => `mot${i}`).join(' ');
  assert.deepEqual(shape([long], makePlan({ parts: 1 }), stats, flags), []);
  assert.ok(flags.has('long'), 'the regeneration still asks for "plus court"');
  // the overflowing line keeps a cut that ends on a boundary: a sentence, a clause (comma), an emoji
  assert.deepEqual(cutToBudget([twenty, 'un deux trois. quatre cinq six sept huit neuf'], 26), [twenty, 'un deux trois.']);
  assert.deepEqual(cutToBudget([twenty, 'un deux trois quatre, cinq six sept huit neuf'], 26), [twenty, 'un deux trois quatre']);
  assert.deepEqual(cutToBudget([twenty, 'un deux trois quatre cinq 😂 six sept huit'], 26), [twenty, 'un deux trois quatre cinq 😂']);
  assert.deepEqual(cutToBudget([twenty, 'un deux trois quatre cinq :pepe: six sept'], 26), [twenty, 'un deux trois quatre cinq :pepe:']);
  // no boundary: dropped, and the lines after it too
  assert.deepEqual(cutToBudget(['a b c', 'un deux trois quatre cinq six', 'fin'], 5), ['a b c']);
  // GIF slots are never cut
  assert.deepEqual(cutToBudget(['[gif: chat]', 'a b c'], 2), ['[gif: chat]']);
});

test('G8 repair 2: shape keeps one line; fillParts splits it at the end — a sentence end, « mais » past maisWords, else a clause boundary', () => {
  const { stats } = fixtures();
  const two = 'ouais je vois ce que tu veux dire. mais franchement c’est nul';
  assert.deepEqual(shape([two], makePlan({ parts: 2 }), stats), [two], 'shape no longer splits (its new messages met step 5 untested)');
  assert.deepEqual(fillParts([two], 2, { maisWords: 9 }), { lines: ['ouais je vois ce que tu veux dire.', 'mais franchement c’est nul'], split: 1 });
  assert.deepEqual(fillParts(['c’est bien ce jeu mais il est vraiment beaucoup trop cher'], 2, { maisWords: 9 }).lines, [
    'c’est bien ce jeu', 'mais il est vraiment beaucoup trop cher',
  ]);
  // no sentence end: a comma splits (the one nearest the middle; the comma goes)
  const commas = 'bon, alors, franchement, je sais pas, on verra, peut être demain, ou pas';
  assert.deepEqual(fillParts([commas], 2).lines, ['bon, alors, franchement, je sais pas', 'on verra, peut être demain, ou pas']);
  // a short line (≤ maisWords) is split at a sentence end, never before a bare « mais »
  assert.deepEqual(fillParts(['ok. mais non'], 2, { maisWords: 9 }).lines, ['ok.', 'mais non']);
  assert.deepEqual(fillParts(['bien mais non'], 2, { maisWords: 9 }), { lines: ['bien mais non'], split: 0 });
  // the pipeline's veto (step 5 again: a new message opening on a formula at quota…) keeps it one message
  assert.deepEqual(fillParts([two], 2, { maisWords: 9, accept: () => false }), { lines: [two], split: 0 });
  // the veto sees the new messages; the next boundary is tried when the first is refused
  /** @type {string[][]} */
  const seen = [];
  const res = fillParts(['ah ouais. bon, on verra demain soir'], 2, { accept: (ls) => { seen.push(ls); return ls[0] !== 'ah ouais.'; } });
  assert.deepEqual(res.lines, ['ah ouais. bon', 'on verra demain soir']);
  assert.deepEqual(seen[0], ['ah ouais.', 'bon, on verra demain soir']);
  // a last message that would dangle: no split
  assert.deepEqual(fillParts(['ouais, je crois que c’est le truc de'], 2).split, 0);
  // three messages asked: the longest piece is cut again; a GIF is a message, never split
  assert.deepEqual(fillParts(['bon, franchement je sais pas trop, on verra demain'], 3).lines, ['bon', 'franchement je sais pas trop', 'on verra demain']);
  assert.deepEqual(fillParts(['[gif: chat]', 'ouais, c’est chaud quand même'], 2).lines, ['[gif: chat]', 'ouais, c’est chaud quand même']);
  assert.deepEqual(fillParts(['[gif: chat]', 'ouais, c’est chaud quand même'], 3).lines, ['[gif: chat]', 'ouais', 'c’est chaud quand même']);
});

test('G8 repair 1: splitClauses — a comma, else a connector (two words before it), else an opening interjection; never below 3 words', () => {
  const { splitClauses, clauseCut } = require('../../src/post/shape');
  const { stats } = fixtures();
  assert.deepEqual(splitClauses('ouais, c’est chaud quand même', 2), ['ouais', 'c’est chaud quand même']);
  assert.deepEqual(splitClauses('j’ai vu le match genre c’était nul', 2), ['j’ai vu le match', 'genre c’était nul']);
  assert.deepEqual(splitClauses('c’est pas faux du coup on fait quoi', 2), ['c’est pas faux', 'du coup on fait quoi']);
  assert.deepEqual(splitClauses('mdr t’es sérieux là', 2), ['mdr', 't’es sérieux là']);
  assert.deepEqual(splitClauses('ah ouais c’est chaud', 2), ['ah ouais', 'c’est chaud']);
  assert.deepEqual(splitClauses('trop bien ce jeu', 2), ['trop bien ce jeu'], 'no boundary: one message');
  assert.deepEqual(splitClauses('ok mdr', 2), ['ok mdr'], 'under 3 words: never');
  assert.deepEqual(splitClauses('ouais, nul', 2), ['ouais, nul'], 'the second piece needs 2 words');
  assert.equal(clauseCut('ça coûte 1, 5 euros'), null, 'a decimal comma is no boundary');
  // three messages asked: the longest piece is cut again
  assert.deepEqual(splitClauses('bon, franchement je sais pas trop, on verra demain', 3), ['bon', 'franchement je sais pas trop', 'on verra demain']);
  // G8 repair 2: shape no longer splits (fillParts does, at the end of the pipeline)
  const flags = new Set();
  assert.deepEqual(shape(['ouais, c’est chaud quand même'], makePlan({ parts: 2 }), stats, flags), ['ouais, c’est chaud quand même']);
  assert.ok(!flags.has('clause-split'));
});

test('G8 repair 1: the word budget is never below the plan bucket\'s length limit', () => {
  const { stats } = fixtures();
  const q95 = stats.length.words[19];
  const words = Array.from({ length: 40 }, (_, i) => `mot${i}`);
  // a long plan (limit 45 + 14): a 40-word line is not cut to the per-message p95 × 1.3
  const l = shape([words.join(' ')], makePlan({ bucket: 'L', parts: 1 }), stats);
  assert.equal(countWords(l.join(' ')), 40);
  assert.ok(Math.round(q95 * 1.3) < 40, 'the fixture p95 × 1.3 would have cut it');
});

test('more sentences than parts are grouped into balanced parts', () => {
  const out = splitSentences('un deux trois. quatre cinq six. sept huit neuf. dix onze douze', 2);
  assert.equal(out.length, 2);
  assert.deepEqual(out.map(countWords), [6, 6]);
  assert.deepEqual(splitSentences('a b. c d? e f!', 4), ['a b.', 'c d?', 'e f!']);
  assert.deepEqual(splitSentences('pas de coupure ici', 3), ['pas de coupure ici']);
});

test('G7: one message (the plan asks for one, or the multi-message quota is used up): the text lines are joined, a GIF stays, no split', () => {
  const { stats } = fixtures();
  /** @type {Set<string>} */
  const flags = new Set();
  assert.deepEqual(shape(['ouais', 'grave'], makePlan({ parts: 1 }), stats, flags, { oneMessage: true }), ['ouais grave']);
  assert.ok(flags.has('multi'));
  assert.deepEqual(shape(['[gif: chat]', 'trop bien', 'je valide'], makePlan({ parts: 1 }), stats, undefined, { oneMessage: true }),
    ['[gif: chat]', 'trop bien je valide']);
  // too long together (budget 26 words): left as is, the budget cut keeps the first line that fits
  const long = 'un deux trois quatre cinq six sept huit neuf dix onze douze treize quatorze quinze';
  assert.deepEqual(shape([long, long], makePlan({ parts: 2 }), stats, undefined, { oneMessage: true }), [long]);
  // a long single line is not split into the planned parts
  const sentences = 'Première phrase assez longue pour le test. Deuxième phrase qui suit derrière.';
  assert.deepEqual(shape([sentences], makePlan({ parts: 2 }), stats, undefined, { oneMessage: true }), [sentences]);
  // G8 repair 2: without the flag shape leaves it one line too — the split is fillParts' (end of the pipeline)
  assert.equal(shape([sentences], makePlan({ parts: 2 }), stats).length, 1);
  const { joinText } = require('../../src/post/shape');
  assert.deepEqual(joinText(['seul'], 26), ['seul']);
});

test('G7 review: one message holds even when the budget cut keeps a trimmed second line (joined after the cut)', () => {
  const { stats } = fixtures();
  const long = 'un deux trois quatre cinq six sept huit neuf dix onze douze treize quatorze quinze';
  const second = `Ok ça marche on se voit demain alors. ${long}`;
  // too long together (38 words > 26): not joined first; the cut keeps line 1 (15 words) and its first sentence (room 11)
  assert.deepEqual(cutToBudget([long, second], 26), [long, 'Ok ça marche on se voit demain alors.']);
  // … which was sent as two messages under a one-message plan; now joined after the cut
  assert.deepEqual(shape([long, second], makePlan({ parts: 1 }), stats, undefined, { oneMessage: true }), [`${long} Ok ça marche on se voit demain alors.`]);
  // without the flag the two messages stay (the planned parts allow them)
  assert.deepEqual(shape([long, second], makePlan({ parts: 2 }), stats), [long, 'Ok ça marche on se voit demain alors.']);
});

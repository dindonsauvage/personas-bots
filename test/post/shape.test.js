'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { shape, trimToLastSentence, fitParts, splitSentences, cutToBudget } = require('../../src/post/shape');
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

test('one line longer than p75 with parts ≥ 2 is split at . ? ! and before "mais", never on commas', () => {
  const { stats } = fixtures();
  assert.deepEqual(shape(['ouais je vois ce que tu veux dire. mais franchement c’est nul'], makePlan({ parts: 2 }), stats), [
    'ouais je vois ce que tu veux dire.', 'mais franchement c’est nul',
  ]);
  assert.deepEqual(shape(['c’est bien ce jeu mais il est vraiment beaucoup trop cher'], makePlan({ parts: 2 }), stats), [
    'c’est bien ce jeu', 'mais il est vraiment beaucoup trop cher',
  ]);
  // only commas: no split
  const commas = 'bon, alors, franchement, je sais pas, on verra, peut être demain, ou pas';
  assert.deepEqual(shape([commas], makePlan({ parts: 2 }), stats), [commas]);
  // parts = 1: never split
  const two = 'ouais je vois ce que tu veux dire. mais franchement c’est nul';
  assert.deepEqual(shape([two], makePlan({ parts: 1 }), stats), [two]);
  // short line (≤ p75): never split
  assert.deepEqual(shape(['ok. mais non'], makePlan({ parts: 2 }), stats), ['ok. mais non']);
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
  assert.equal(shape([sentences], makePlan({ parts: 2 }), stats).length, 2, 'without the flag it still splits');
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

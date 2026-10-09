'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseGrammar, resolveReaction, normalizeReactionKey } = require('../../src/post/grammar');
const { fixtures } = require('../fixtures/post');

test('[rien] as the first line is a silence vote, whatever its spacing or case', () => {
  for (const raw of ['[rien]', '  [ Rien ]  ', '[rien.]', '[rien]\nmdr']) {
    assert.deepEqual(parseGrammar(raw), { kind: 'silence', lines: [], gifQueries: [] }, raw);
  }
});

test('a stray [rien] or [réaction] after real text is removed, the text is kept', () => {
  assert.deepEqual(parseGrammar('mdr\n[rien]').lines, ['mdr']);
  assert.deepEqual(parseGrammar('ouais [rien]').lines, ['ouais']);
  assert.deepEqual(parseGrammar('ok\n[réaction 😂]').lines, ['ok']);
});

test('a [rien] / [réaction X] wrapped in quotes or markdown is still a vote; a label around it is reported as stray', () => {
  assert.deepEqual(parseGrammar('"[rien]"'), { kind: 'silence', lines: [], gifQueries: [] });
  assert.equal(parseGrammar('**[rien]**').kind, 'silence');
  assert.equal(parseGrammar('« [rien] »\n').kind, 'silence');
  assert.deepEqual(parseGrammar('`[réaction 😂]`'), { kind: 'react', lines: [], reaction: '😂', gifQueries: [] });
  // the label is text: clean() strips it, then the pipeline counts the stray vote
  assert.deepEqual(parseGrammar('Camille : [rien]'), { kind: 'speak', lines: ['Camille :'], gifQueries: [], strayRien: true });
  assert.equal(parseGrammar('[21:42] Camille (toi) : [réaction :pepe_triste:]').strayReaction, ':pepe_triste:');
  // punctuation-only lines without a token are real messages
  assert.deepEqual(parseGrammar('?').lines, ['?']);
  assert.deepEqual(parseGrammar('...\n[rien]'), { kind: 'speak', lines: ['...'], gifQueries: [], strayRien: true });
});

test('[réaction X] as the first line is react-only, with the key normalized', () => {
  assert.deepEqual(parseGrammar('[réaction :pepe_triste:]'), { kind: 'react', lines: [], reaction: ':pepe_triste:', gifQueries: [] });
  assert.equal(parseGrammar('[réaction 😂]').reaction, '😂');
  assert.equal(parseGrammar('[reaction: <:kek:123456>]').reaction, ':kek:');
  assert.equal(parseGrammar('[Réaction kek]').reaction, ':kek:');
  assert.equal(parseGrammar('[réaction ❤️]').reaction, '❤');
  assert.equal(parseGrammar('[réaction😂]').reaction, '😂');
  // a reaction is one emoji
  assert.equal(parseGrammar('[réaction 😂😂]').reaction, '😂');
  assert.equal(parseGrammar('[réaction : 💀 mdr]').reaction, '💀');
  assert.equal(normalizeReactionKey('   '), null);
});

test('[gif: d] becomes a slot line; an inline one is split into its own message', () => {
  const g = parseGrammar('[gif: chat qui danse]');
  assert.deepEqual(g, { kind: 'speak', lines: ['[gif: chat qui danse]'], gifQueries: ['chat qui danse'] });
  assert.deepEqual(parseGrammar('trop bien [gif:  chat ] grave').lines, ['trop bien', '[gif: chat]', 'grave']);
  // the transcript placeholder form, copied by the model
  assert.deepEqual(parseGrammar('[gif : chien triste]').gifQueries, ['chien triste']);
});

test('empty output, blank lines and unknown kinds', () => {
  assert.equal(parseGrammar('').kind, 'empty');
  assert.equal(parseGrammar('\n \n').kind, 'empty');
  assert.equal(parseGrammar('[réaction ]').kind, 'empty');
  assert.deepEqual(parseGrammar('ouais\n\n  grave  ').lines, ['ouais', 'grave']);
});

test('resolveReaction keeps a repertoire emoji with p > 0.02, else falls back to the class top emoji', () => {
  const { stats } = fixtures();
  assert.equal(resolveReaction('😂', stats, 'laugh'), '😂');
  assert.equal(resolveReaction(':pepe_triste:', stats, 'laugh'), ':pepe_triste:');
  // unknown → top of the class (question: 🤔 only)
  assert.equal(resolveReaction('🦄', stats, 'question'), '🤔');
  // known but too rare (p ≤ 0.02)
  const rare = structuredClone(stats);
  rare.emoji.repertoire = [{ key: '🦄', p: 0.02 }];
  assert.equal(resolveReaction('🦄', rare, 'announce'), '🎉');
  // a custom emoji missing from the guild is skipped, then the next available class emoji
  const available = (/** @type {string} */ k) => k !== ':pepe_triste:';
  assert.equal(resolveReaction(':pepe_triste:', stats, 'laugh', available), '😂');
  // nothing available at all
  assert.equal(resolveReaction('🦄', stats, 'question', () => false), null);
});

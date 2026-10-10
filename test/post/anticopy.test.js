'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { anticopy, copyKey, normalizeForCopy, longestCommonSubstring } = require('../../src/post/anticopy');

const REAL = 'franchement ce jeu est vraiment trop bien fait';

test('copyKey: 16 hex chars of sha1 over the normalized text (case, accents, punctuation ignored)', () => {
  assert.match(copyKey(REAL), /^[0-9a-f]{16}$/);
  assert.equal(copyKey('Franchement, ce jeu est VRAIMENT trop bien fait !'), copyKey(REAL));
  assert.equal(copyKey('déjà vu'), copyKey('deja vu'));
  assert.notEqual(copyKey(REAL), copyKey(`${REAL} non`));
  assert.equal(normalizeForCopy('  Ça,  va ?! '), 'ca va');
});

test('a line of ≥ 25 normalized chars found in the copyset is rejected', () => {
  const copyset = new Set([copyKey(REAL), copyKey('mdr ok')]);
  assert.equal(anticopy(['Franchement ce jeu est vraiment trop bien fait.'], { copyset }), 'copy');
  assert.equal(anticopy(['mdr ok'], { copyset }), undefined, 'short lines are never matched');
  assert.equal(anticopy(['ouais', 'autre chose'], { copyset }), undefined);
  // a real message split over two lines is caught on the joined text
  assert.equal(anticopy(['franchement ce jeu', 'est vraiment trop bien fait'], { copyset }), 'copy');
  assert.equal(anticopy(['[gif: chat]'], { copyset }), undefined);
});

test('a common substring > 40 chars with a shot is rejected', () => {
  const shot = { target: ['bon les gars je vous laisse je vais manger avec ma soeur ce soir'] };
  assert.equal(anticopy(['je vous laisse je vais manger avec ma soeur ce soir'], { shots: [shot] }), 'copy-shot');
  assert.equal(anticopy(['je vais manger'], { shots: [shot] }), undefined);
  // exactly 40 chars in common is allowed
  const a = 'x'.repeat(40);
  assert.equal(anticopy([`${a}1`], { shots: [{ target: [`${a}2`] }] }), undefined);
  assert.equal(anticopy([`${a}y1`], { shots: [{ target: [`${a}y2`] }] }), 'copy-shot');
});

test('A11.1: an exact copy of ≥ 3 words of a shot (anchor or situational) is rejected, line or whole reply', () => {
  const shots = [{ target: ['c est pas faux'] }, { target: ['ah ouais', 'trop bien ce truc', '[gif: chat]'] }];
  assert.equal(anticopy(["C'est pas faux !"], { shots }), 'copy-shot', 'normalized: case, apostrophes, punctuation');
  assert.equal(anticopy(['bon', 'trop bien ce truc'], { shots }), 'copy-shot', 'one candidate line = one shot line');
  assert.equal(anticopy(['ah ouais trop bien ce truc'], { shots }), 'copy-shot', 'the whole reply, written on one line');
  assert.equal(anticopy(['ah ouais'], { shots }), undefined, 'under 3 words: allowed');
  assert.equal(anticopy(['c est pas faux du tout'], { shots }), undefined, 'not an exact copy');
  assert.equal(anticopy(['[gif: chat]'], { shots }), undefined);
  assert.equal(anticopy(['c est pas faux'], { shots: [] }), undefined);
});

test('longestCommonSubstring', () => {
  assert.equal(longestCommonSubstring('abcdef', 'zzcdez'), 3);
  assert.equal(longestCommonSubstring('', 'abc'), 0);
  assert.equal(longestCommonSubstring('abc', 'abc'), 3);
});

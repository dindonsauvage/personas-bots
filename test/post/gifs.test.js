'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveGifs, pickGif, gifTokens } = require('../../src/post/gifs');
const { fixtures } = require('../fixtures/post');

const URL = (/** @type {string} */ slug) => `https://tenor.com/view/${slug}`;

test('a slot resolves to the alive GIF with the best overlap × log(1 + uses)', () => {
  const { gifs } = fixtures();
  // "chat qui danse": overlap 2 with chat-qui-danse (uses 5) beats chat-triste (overlap 1)
  assert.deepEqual(resolveGifs(['ok', '[gif: un chat qui danse]'], gifs), ['ok', URL('chat-qui-danse-gif-1001')]);
  // "triste": chien triste (uses 9) beats chat triste (uses 1)
  assert.deepEqual(resolveGifs(['[gif: triste]'], gifs), [URL('chien-triste-gif-1003')]);
  // the dead GIF (chat mort de rire, 40 uses) is never picked
  assert.deepEqual(resolveGifs(['[gif: mort de rire]'], gifs), []);
});

test('no match → the line is dropped; other lines are untouched; any bank shape is accepted', () => {
  const { gifs } = fixtures();
  assert.deepEqual(resolveGifs(['[gif: licorne]', 'mdr'], gifs), ['mdr']);
  assert.deepEqual(resolveGifs(['[gif: chat]'], null), []);
  assert.deepEqual(resolveGifs(['[gif: chien]'], gifs.gifs), [URL('chien-triste-gif-1003')]);
  assert.deepEqual(resolveGifs(['[gif: le de la]'], gifs), [], 'stopwords only');
});

test('tokens are folded, deduplicated and stripped of stopwords; ties prefer more uses', () => {
  assert.deepEqual(gifTokens('Le Chat qui DANSE, chat !'), ['chat', 'danse']);
  assert.deepEqual(gifTokens('éléphant'), ['elephant']);
  const tie = [
    { url: 'https://x.test/a', slug: 'a', tokens: ['chat'], uses: 0, alive: true, checkedAt: '' },
    { url: 'https://x.test/b', slug: 'b', tokens: ['chat'], uses: 0, alive: true, checkedAt: '' },
  ];
  assert.equal(pickGif('chat', tie)?.url, 'https://x.test/a');
});

'use strict';
/** WP13 guild emoji cache (ported from b4d1674 discord-persona.js, SPEC §14 step 10). Mocked guild only. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createEmojiCache, reactionKey } = require('../../src/discord/emojis');
const { resolveEmojis, resolveReactionEmoji } = require('../../src/post/emojis');
const { captureLog } = require('./helpers');

/** @param {any[]} list */
function guildWith(list) {
  return { emojis: { fetch: async () => new Map(list.map((e, i) => [String(i), e])) } };
}

const LIST = [
  { id: '1', name: 'walter', animated: false, available: true },
  { id: '2', name: 'parti', animated: false, available: false },
  { id: '3', name: 'danse', animated: true },
  { id: '4', name: null },
  { id: '5', name: 'walter', animated: false, available: true },
];

test('load keeps available named emojis (first of a duplicated name), as name → { id, animated }', async () => {
  const cache = createEmojiCache();
  assert.equal(cache.loaded, false);
  assert.equal(await cache.load(guildWith(LIST)), 2);
  assert.equal(cache.loaded, true);
  assert.deepEqual([...cache.map()], [['walter', { id: '1', animated: false }], ['danse', { id: '3', animated: true }]]);
});

test('a failed fetch keeps the current cache and only logs', async () => {
  const { lines, log } = captureLog('info');
  const cache = createEmojiCache({ log });
  await cache.load(guildWith(LIST));
  const n = await cache.load({ emojis: { fetch: async () => { throw Object.assign(new Error('boom'), { code: 50001 }); } } });
  assert.equal(n, 2);
  assert.ok(lines.some((l) => l.includes('chargement des émojis du serveur en échec') && l.includes('50001')));
});

test('create / update (rename, unavailable) / delete events keep the Map in place', async () => {
  const cache = createEmojiCache();
  await cache.load(guildWith(LIST));
  const ref = cache.map();
  cache.upsert({ id: '1', name: 'walter2', animated: false });
  cache.upsert({ id: '9', name: 'nouveau', animated: true });
  cache.upsert({ id: '3', name: 'danse', available: false });
  assert.deepEqual([...ref.keys()].sort(), ['nouveau', 'walter2']);
  cache.remove({ id: '9' });
  assert.deepEqual([...cache.map().keys()], ['walter2']);
  assert.equal(cache.map(), ref);
});

test('reactionKey follows core/normalize: custom → ":name:", unicode as is', () => {
  assert.equal(reactionKey({ id: '1', name: 'walter' }), ':walter:');
  assert.equal(reactionKey({ id: null, name: '😂' }), '😂');
});

test('the cache feeds post/emojis.js: repertoire emojis become <:name:id>, reactions resolve', async () => {
  const cache = createEmojiCache();
  await cache.load(guildWith(LIST));
  assert.deepEqual(resolveEmojis([':walter: mdr :danse:'], cache.map(), [{ key: ':walter:', p: 0.2 }]), ['<:walter:1> mdr']);
  assert.equal(resolveReactionEmoji(':danse:', cache.map()), '<a:danse:3>');
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveEmojis, resolveReactionEmoji } = require('../../src/post/emojis');

const guild = new Map([
  ['pepe_triste', { id: '900000000000000501', animated: false }],
  ['danse', { id: '900000000000000502', animated: true }],
  ['kek', { id: '900000000000000503', animated: false }],
]);
const repertoire = [{ key: '😂', p: 0.6 }, { key: ':pepe_triste:', p: 0.3 }, { key: ':danse:', p: 0.1 }];

test(':name: in the guild AND the repertoire → <:name:id> / <a:name:id>', () => {
  assert.deepEqual(resolveEmojis(['bof :pepe_triste:', ':danse: mdr'], guild, repertoire), [
    'bof <:pepe_triste:900000000000000501>', '<a:danse:900000000000000502> mdr',
  ]);
});

test('unknown or unused custom emojis are removed, never left as a bare word', () => {
  // :kek: exists in the guild but the persona never uses it; :inconnu: exists nowhere
  assert.deepEqual(resolveEmojis(['mdr :kek:', ':inconnu: ok'], guild, repertoire), ['mdr', 'ok']);
  assert.deepEqual(resolveEmojis([':kek:'], guild, repertoire), [], 'a line left empty is dropped');
  // an already resolved tag written by the model is re-checked by name
  assert.deepEqual(resolveEmojis(['<:pepe_triste:123> ok', '<:kek:123> ok'], guild, repertoire), ['<:pepe_triste:900000000000000501> ok', 'ok']);
  // without a guild cache nothing custom can be sent
  assert.deepEqual(resolveEmojis(['bof :pepe_triste:'], null, repertoire), ['bof']);
});

test('standard shortcodes → unicode (built-in map, overridable by the export’s inline emojis)', () => {
  assert.deepEqual(resolveEmojis(['mdr :joy:'], guild, repertoire), ['mdr 😂']);
  assert.deepEqual(resolveEmojis(['top :tada:'], guild, repertoire, { inlineEmojiMap: { ':tada:': '🎉' } }), ['top 🎉']);
});

test('times, URLs and unicode emojis are left alone', () => {
  assert.deepEqual(resolveEmojis(['rdv 21:30:00 ok', 'à 21:30: go'], guild, repertoire), ['rdv 21:30:00 ok', 'à 21:30: go']);
  assert.deepEqual(resolveEmojis(['https://tenor.com/view/x:y:z'], guild, repertoire), ['https://tenor.com/view/x:y:z']);
  assert.deepEqual(resolveEmojis(['trop drôle 😂'], guild, repertoire), ['trop drôle 😂']);
});

test('resolveReactionEmoji: unicode as is, custom via the guild cache, else null (b4d1674 fallback)', () => {
  assert.equal(resolveReactionEmoji('😂', guild), '😂');
  assert.equal(resolveReactionEmoji(':kek:', guild), '<:kek:900000000000000503>');
  assert.equal(resolveReactionEmoji(':danse:', guild), '<a:danse:900000000000000502>');
  assert.equal(resolveReactionEmoji(':inconnu:', guild), null);
  assert.equal(resolveReactionEmoji(':joy:', null), '😂');
  assert.equal(resolveReactionEmoji('', guild), null);
});

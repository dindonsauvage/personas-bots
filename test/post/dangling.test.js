'use strict';
/** G7 FIX7B item 8: a reply never ends on a dangling function word (post/dangling.js). Synthetic lines only. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { endsDangling, dropDangling, namesOf } = require('../../src/post/dangling');
const { isGifSlot } = require('../../src/post/text');

test('endsDangling: the "Prénom qui" caption, prepositions, elisions, determiners after a preposition', () => {
  for (const s of [
    'Alex qui', 'mdr Sam qui', 'toi qui', 'le mec qui', '@Léa qui', 'c\'est pour le', 'c\'est un', 'je vais chez', 'il parle de',
    'ouais et', 'pour l\'', 'c\'est ce que', 'il est très', 'je sais pas pourquoi car', 'on y va avec les', 'j\'ai pas trouvé, parce',
  ]) assert.equal(endsDangling(s), true, s);
});

test('endsDangling: what ends a message in chat is never flagged', () => {
  for (const s of [
    'c\'est qui', 'avec qui', 'Devine qui', 't\'es qui', 'qui', 'et', 'mdr', 'je suis pour', 'je fais avec', 'y en a un', 'parce que',
    'j\'aurais dû', 'il est né', 't\'es ou', 'c\'est la', 'mais si', 'j\'en ai pas en', 'Alex qui…', 'Alex qui...', 'Alex qui 💀',
    'Alex qui :kek:', 'Alex qui ?', 'le top 3 de :', 'c\'est comme', 'on se capte quand', 'il a', 'il est',
  ]) assert.equal(endsDangling(s), false, s);
  // a lowercase name is a caption when the name is known
  assert.equal(endsDangling('alex qui'), false);
  assert.equal(endsDangling('alex qui', { names: namesOf(['Alex', 'Sam (bot)']) }), true);
  assert.equal(endsDangling('sam qui', { names: namesOf(['Alex', 'Sam (bot)']) }), true);
});

test('dropDangling: only the last message is judged; it goes while another one is left, else the reply dangles', () => {
  assert.deepEqual(dropDangling(['ouais grave', 'Alex qui'], isGifSlot), { lines: ['ouais grave'], dropped: 1, dangling: false });
  assert.deepEqual(dropDangling(['j\'ai dit que', 't\'es con'], isGifSlot), { lines: ['j\'ai dit que', 't\'es con'], dropped: 0, dangling: false },
    'a sentence split over two messages is how people write');
  assert.deepEqual(dropDangling(['Alex qui'], isGifSlot).dangling, true);
  assert.deepEqual(dropDangling(['Alex qui', '[gif: chat]'], isGifSlot), { lines: ['Alex qui', '[gif: chat]'], dropped: 1, dangling: true },
    'a GIF slot is not a message to judge, nor one to keep alone');
  assert.deepEqual(dropDangling(['ouais', 'il parle de', 'c\'est pour le'], isGifSlot).lines, ['ouais'], 'repeatedly');
  assert.deepEqual(dropDangling([], isGifSlot), { lines: [], dropped: 0, dangling: false });
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { repetitionCheck, removePureTic, realRates } = require('../../src/post/repetition');
const { fixtures } = require('../fixtures/post');

const lexicon = () => fixtures().lexicon; // tics: zinzin 8 %, frr 10 %
/** @param {number} n @param {string} text */
const repeat = (n, text) => Array.from({ length: n }, (_, i) => `${text} ${i}`);

test('an exact normalized duplicate of a recent output is rejected (case, accents and punctuation ignored)', () => {
  const r = repetitionCheck(['Ça me saoule ce jeu !'], { ownOutputs: ['autre chose', 'ca me saoule ce jeu'] });
  assert.equal(r.reject, 'repeat');
  // older than the last 50 outputs: allowed
  const old = ['ca me saoule ce jeu', ...repeat(50, 'filler unique number')];
  assert.equal(repetitionCheck(['ça me saoule ce jeu'], { ownOutputs: old }).reject, undefined);
});

test('sent Discord tags in the history are mapped back to the candidate form', () => {
  const sent = 'bof <:pepe_triste:900000000000000501> grave nul';
  const r = repetitionCheck(['bof :pepe_triste: grave nul'], { ownOutputs: [sent] });
  assert.equal(r.reject, 'repeat');
  assert.equal(r.rep, 1);
  const pinged = repetitionCheck(['franchement t’es trop nul'], { ownOutputs: ['<@100000000000000001> franchement t’es trop nul'] });
  assert.equal(pinged.reject, 'repeat');
});

test('a candidate of ≤ 2 words is never an echo; repeating it is capped at the real rate (A11.1: no exemption)', () => {
  const r = repetitionCheck(['mdr'], { ownOutputs: ['ok'], channelTexts: ['mdr'] });
  assert.equal(r.reject, undefined);
  assert.equal(r.rep, 1);
  // without known rates: the first one in the window is allowed, a second one is a repeat
  assert.equal(repetitionCheck(['mdr'], { ownOutputs: ['mdr', 'mdr'], channelTexts: ['mdr'] }).reject, 'repeat');
  assert.equal(repetitionCheck(['MDR !'], { ownOutputs: ['mdr'] }).reject, 'repeat', 'normalized comparison');
  assert.equal(repetitionCheck(['ah ok'], { ownOutputs: ['mdr'] }).reject, undefined);
});

test('A11.1: same short reply and emote-only replies capped at the real rate over the last 40 outputs', () => {
  const rates = realRates([
    ...Array.from({ length: 8 }, () => ['mdr']), ['MDR'], ['ah bon'], [':ricardo:'], ['un vrai message assez long ici'],
    ...Array.from({ length: 88 }, (_, i) => [`autre message numero ${i}`]), ['  '],
  ]);
  assert.equal(rates.n, 100, 'empty replies are not counted');
  assert.equal(rates.emoteOnly, 0.01);
  assert.equal(rates.short.get('mdr'), 0.09);
  assert.equal(rates.short.get('ah bon'), 0.01);
  assert.equal(rates.short.has('un vrai message assez long ici'), false, 'only replies of ≤ 2 words');
  const filler = (/** @type {number} */ k) => Array.from({ length: k }, (_, i) => `phrase de remplissage ${i}`);
  // "mdr" at 9 %: 0.09 × 41 = 3.69 → 3 in the last 40 outputs + this one is too many, 2 + this one is fine
  assert.equal(repetitionCheck(['mdr'], { ownOutputs: [...filler(38), 'mdr', 'mdr'], realRates: rates }).reject, undefined);
  assert.equal(repetitionCheck(['mdr'], { ownOutputs: [...filler(37), 'mdr', 'mdr', 'mdr'], realRates: rates }).reject, 'repeat');
  // older than the 40-output window: forgotten
  assert.equal(repetitionCheck(['mdr'], { ownOutputs: ['mdr', 'mdr', 'mdr', ...filler(40)], realRates: rates }).reject, undefined);
  // emote alone: any emote-only output counts, whatever the emote; at 1 % only one per window
  assert.equal(repetitionCheck([':OOF:'], { ownOutputs: filler(10), realRates: rates }).reject, undefined);
  assert.equal(repetitionCheck([':OOF:'], { ownOutputs: [...filler(10), '<:ricardo:123456789012345678>'], realRates: rates }).reject, 'repeat');
  assert.equal(repetitionCheck(['😂 😂'], { ownOutputs: [':mlp:'], realRates: rates }).reject, 'repeat');
  // three emotes are "3 words" but still an emote alone: capped too
  assert.equal(repetitionCheck([':a1: :b2: :c3:'], { ownOutputs: [':mlp:'], realRates: rates }).reject, 'repeat');
  // a short reply with a word is not an emote alone
  assert.equal(repetitionCheck(['ouais :ricardo:'], { ownOutputs: [':mlp:'], realRates: rates }).reject, undefined);
});

test('char-4 Jaccard ≥ 0.5: own outputs → repeat; channel turns or twin → echo; rep is the max', () => {
  const cand = ['franchement ce boss est trop dur'];
  assert.equal(repetitionCheck(cand, { ownOutputs: ['franchement ce boss est trop dur mdr'] }).reject, 'repeat');
  assert.equal(repetitionCheck(cand, { channelTexts: ['franchement ce boss est trop dur hein'] }).reject, 'echo');
  assert.equal(repetitionCheck(cand, { twinTexts: ['ce boss est trop dur franchement'] }).reject, 'echo');
  const ok = repetitionCheck(cand, { ownOutputs: ['on lance une partie ce soir'], channelTexts: ['qui vient'] });
  assert.equal(ok.reject, undefined);
  assert.ok(ok.rep > 0 && ok.rep < 0.5, `rep ${ok.rep}`);
  // only the last 15 channel turns count
  const far = ['franchement ce boss est trop dur hein', ...repeat(15, 'autre sujet')];
  assert.equal(repetitionCheck(cand, { channelTexts: far }).reject, undefined);
});

test('tic quota: allowed at cold start, removed when pure once over 1.5 × the real rate, else counted', () => {
  const lex = lexicon();
  // cold start: the first occurrence is always allowed
  assert.deepEqual(repetitionCheck(['zinzin ce boss'], { lexicon: lex, ownOutputs: [] }).lines, ['zinzin ce boss']);
  // 40 outputs with 6 zinzin (15 %) vs 8 % real: over the quota
  const window = [...repeat(6, 'zinzin truc'), ...repeat(34, 'rien a voir')];
  const pure = repetitionCheck(['zinzin, ce boss est nul'], { lexicon: lex, ownOutputs: window });
  assert.deepEqual(pure.lines, ['ce boss est nul']);
  assert.equal(pure.ticOver, 0);
  const atEnd = repetitionCheck(['ce boss est nul zinzin'], { lexicon: lex, ownOutputs: window });
  assert.deepEqual(atEnd.lines, ['ce boss est nul']);
  const inside = repetitionCheck(['ce boss est zinzin de ouf'], { lexicon: lex, ownOutputs: window });
  assert.deepEqual(inside.lines, ['ce boss est zinzin de ouf']);
  assert.equal(inside.ticOver, 1);
  // under the quota (2 in 40 = 5 % ≤ 1.5 × 8 %)
  const fine = [...repeat(2, 'zinzin truc'), ...repeat(38, 'rien a voir')];
  assert.equal(repetitionCheck(['ce boss est zinzin de ouf'], { lexicon: lex, ownOutputs: fine }).ticOver, 0);
});

test('a candidate that was only a tic is rejected as tic-only; GIF slots are kept', () => {
  const window = [...repeat(10, 'frr truc'), ...repeat(30, 'rien a voir')];
  const r = repetitionCheck(['frr'], { lexicon: lexicon(), ownOutputs: window });
  assert.equal(r.reject, 'tic-only');
  assert.deepEqual(removePureTic(['[gif: chat]', 'frr ok'], /\bfrr\b/gi), ['[gif: chat]', 'ok']);
  assert.equal(removePureTic(['ok frr ok'], /\bfrr\b/gi), null);
});

test('an invalid tic regex is ignored', () => {
  const lex = { personId: 'camille', terms: [], tics: [{ id: 'bad', regex: '(', ratePerMsg: 0.1 }] };
  assert.equal(repetitionCheck(['ouais ok'], { lexicon: lex, ownOutputs: [] }).ticOver, 0);
});

test('a tic regex that matches the empty string is ignored (it would hit every candidate)', () => {
  const lex = { personId: 'camille', terms: [], tics: [{ id: 'empty', regex: '(?:wesh)?', ratePerMsg: 0 }] };
  const r = repetitionCheck(['ouais grave'], { lexicon: lex, ownOutputs: Array.from({ length: 40 }, (_, i) => `autre ${i}`) });
  assert.equal(r.ticOver, 0);
  assert.deepEqual(r.lines, ['ouais grave']);
});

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
  // "mdr" at 9 %: 0.09 × 41 = 3.69 → 4 expected: 4 in the last 40 outputs + this one is too many, 3 + this one is fine
  assert.equal(repetitionCheck(['mdr'], { ownOutputs: [...filler(37), 'mdr', 'mdr', 'mdr'], realRates: rates }).reject, undefined);
  assert.equal(repetitionCheck(['mdr'], { ownOutputs: [...filler(36), 'mdr', 'mdr', 'mdr', 'mdr'], realRates: rates }).reject, 'repeat');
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

test('REPORT2 §4a / G9: a tic never takes an emote for itself; a tic written for an emote removes the whole emote, never a lone ":"', () => {
  const re = /(?:aaaah)/gi;
  // G9 (G9 diag P2 §2): a word tic no longer matches inside an emote's name — the emote stays, untouched
  assert.deepEqual(removePureTic([':aaaah: salut'], re), [':aaaah: salut']);
  assert.deepEqual(removePureTic([':aaaah:', 'salut'], re), [':aaaah:', 'salut']);
  assert.deepEqual(removePureTic(['<:aaaah:123456789012345678> salut'], re), ['<:aaaah:123456789012345678> salut']);
  assert.deepEqual(removePureTic([':OUAAAAH_2: ok'], /(?:aaaah)/gi), [':OUAAAAH_2: ok'], 'case and a longer emote name');
  // a tic written for an emote (a literal ":" in its regex) still removes the whole token
  const emote = /:a+h+:/gi;
  assert.deepEqual(removePureTic([':aaaah: salut'], emote), ['salut']);
  assert.deepEqual(removePureTic([':aaaah:', 'salut'], emote), ['salut']);
  assert.deepEqual(removePureTic(['salut :aaaah:'], emote), ['salut']);
  assert.deepEqual(removePureTic(['<:aaaah:123456789012345678> salut'], emote), ['salut']);
  assert.equal(removePureTic(['ok :aaaah: ok'], emote), null, 'an emote inside a sentence stays (counted, not removed)');
  // the word tic in plain text, next to emotes
  assert.deepEqual(removePureTic(['aaaah :chat: ok'], re), [':chat: ok'], 'plain text tic before an emote');
  assert.deepEqual(removePureTic(['ok :chat: aaaah'], re), ['ok :chat:'], 'an emote between the tic and the line end counts as punctuation');
  assert.deepEqual(removePureTic(["@Sam t'es où"], /(?:sam)/gi), ["t'es où"], 'a name under quota goes with its mention mark');
});

test('G9 emote masking: a tic or formula test never matches an emote name, unless the tic is written for one', () => {
  const { ticTargetsEmote, maskEmotes, ticText } = require('../../src/post/text');
  const { ticHit, repetitionCheck: rc, formulasAtQuota } = require('../../src/post/repetition');
  assert.equal(ticTargetsEmote('(?:aaaah)'), false);
  assert.equal(ticTargetsEmote('(?-i:(?<![A-Za-z])A+H+(?![A-Za-z]))'), false, 'group syntax is no literal colon');
  assert.equal(ticTargetsEmote(':a+h+:'), true);
  assert.equal(maskEmotes('ok :OUAAAAH: <:chat:123456789012345678> 😂').length, 'ok :OUAAAAH: <:chat:123456789012345678> 😂'.length);
  assert.ok(!/OUAAAAH|chat/.test(maskEmotes('ok :OUAAAAH: <:chat:123456789012345678> 😂')));
  assert.ok(maskEmotes('😂 mdr').includes('😂'), 'unicode emojis are kept');
  assert.equal(ticText(':a+h+:', ':aaah:'), ':aaah:');
  const re = /(?<![A-Za-z])a{2,}h+(?![A-Za-z])/gi;
  assert.equal(ticHit(re, ':OUAAAAH:'), false);
  assert.equal(ticHit(re, 'aaaah ok'), true);
  // the quota: an emote alone is never a "tic-only" of a word tic, and the emote is never cut as that tic
  const lexicon = { personId: 'exemple', terms: [], tics: [{ id: 'aaah', regex: re.source, ratePerMsg: 0.001 }] };
  const own = Array.from({ length: 30 }, (_, i) => (i % 3 ? `message ${i}` : ':OUAAAAH:'));
  const r = rc([':OUAAAAH_2:'], { lexicon, ownOutputs: own, realRates: { n: 10, emoteOnly: 1, gif: 0, byCtx: {}, short: new Map() } });
  assert.notEqual(r.reject, 'tic-only');
  assert.deepEqual(r.lines, [':OUAAAAH_2:']);
  const r2 = rc(['grave :OUAAAAH:'], { lexicon, ownOutputs: own });
  assert.deepEqual([r2.reject, r2.lines, r2.ticCut], [undefined, ['grave :OUAAAAH:'], undefined]);
  // a formula: its quota counts no emote either
  const f = { id: 'aaah-f', regex: re.source, ratePerMsg: 0.01, mode: /** @type {'remove'} */ ('remove'), kind: /** @type {'word'} */ ('word') };
  assert.deepEqual(formulasAtQuota(own, { personId: 'exemple', terms: [], tics: [f] }).map((t) => t.id), ['aaah-f'], 'no use yet: at quota at 30 lines (1 % rate)');
  assert.equal(rc(['grave :OUAAAAH:'], { lexicon: { personId: 'exemple', terms: [], tics: [f] }, ownOutputs: own }).reject, undefined);
});

test('REPORT2 §4b: a copied line of ≥ 3 words is an echo (recent turns, own turns included) or a repeat (own outputs)', () => {
  const recentTexts = ['salut tout le monde', 'on joue ce soir les gars\net vous'];
  // the second line copies a recent turn's line (here the persona's own context message, teacher-forced)
  assert.equal(repetitionCheck(['ah ouais carrément', 'On joue ce soir les gars !'], { recentTexts }).reject, 'echo');
  // channelTexts is the fallback when recentTexts is absent
  assert.equal(repetitionCheck(['bref', 'salut tout le monde'], { channelTexts: recentTexts }).reject, 'echo');
  // the twin's messages count too
  assert.equal(repetitionCheck(['ok', 'je passe plus tard'], { twinTexts: ['je passe plus tard'] }).reject, 'echo');
  // a line of an own output is a repeat, even when the whole reply is far from it
  const long = 'franchement je comprends pas pourquoi vous relancez encore une partie à cette heure';
  const own = ['autre chose avant', 'grave nul ce jeu'];
  assert.ok(repetitionCheck([long], { ownOutputs: own }).rep < 0.5);
  assert.equal(repetitionCheck([long, 'Grave nul ce jeu.'], { ownOutputs: own }).reject, 'repeat');
  // lines of < 3 words, and older turns, do not count
  assert.equal(repetitionCheck(['ah ok', 'trop bien'], { recentTexts: ['trop bien'] }).reject, undefined);
  const old = ['on joue ce soir les gars', ...repeat(15, 'autre sujet complet')];
  assert.equal(repetitionCheck(['ah bon', 'on joue ce soir les gars'], { recentTexts: old }).reject, undefined);
});

test('realRates: GIF rate and per-ctxType rates shrunk toward the overall rates', () => {
  const replies = [
    ...Array.from({ length: 10 }, () => ({ lines: ['[gif: chat]'], ctxType: 'media' })),
    ...Array.from({ length: 10 }, (_, i) => ({ lines: [`super photo ${i}`], ctxType: 'media' })),
    ...Array.from({ length: 70 }, (_, i) => ({ lines: [`une phrase normale ${i}`], ctxType: 'statement' })),
    ...Array.from({ length: 10 }, () => ({ lines: [':ricardo:'], ctxType: 'statement' })),
  ];
  const r = realRates(replies);
  assert.equal(r.n, 100);
  assert.equal(r.gif, 0.1);
  assert.equal(r.emoteOnly, 0.1);
  // media: (10 + 30 × 0.1) / (20 + 30) = 0.26; statement: (0 + 3) / (80 + 30)
  assert.equal(r.byCtx.media.n, 20);
  assert.ok(Math.abs(r.byCtx.media.gif - 0.26) < 1e-9);
  assert.ok(Math.abs(r.byCtx.statement.gif - 3 / 110) < 1e-9);
  assert.ok(Math.abs(r.byCtx.statement.emoteOnly - 13 / 110) < 1e-9);
  // plain line arrays (no ctxType) still work
  assert.deepEqual(realRates([['[gif: chat]'], ['ok']]).byCtx, {});
});

test('realRates: replies with a time are recency-weighted (half-life 540 days before the newest)', () => {
  const DAY = 86_400_000;
  // one GIF reply now, one text reply 540 days earlier: weights 1 and 0.5
  const r = realRates([{ lines: ['[gif: chat]'], ts: 1000 * DAY }, { lines: ['texte ancien'], ts: 460 * DAY }]);
  assert.ok(Math.abs(r.gif - 1 / 1.5) < 1e-9, String(r.gif));
  assert.equal(r.n, 2);
});

test('emoteCapReached: the A11.1 emote-alone cap, as repetitionCheck applies it', () => {
  const { emoteCapReached } = require('../../src/post/repetition');
  const rates = /** @type {any} */ ({ n: 100, emoteOnly: 0.05, gif: 0, byCtx: {}, short: new Map() });
  const filler = Array.from({ length: 30 }, (_, i) => `phrase ${i} ici`);
  assert.equal(emoteCapReached(filler, rates), false);
  // 5 % × 41 ≈ 2: one emote alone in the window still allows another, two do not
  assert.equal(emoteCapReached([...filler, ':chat:'], rates), false);
  assert.equal(emoteCapReached([...filler, ':chat:', '<:pepe:123456789012345678>'], rates), true);
  assert.equal(repetitionCheck([':ok_hand:'], { ownOutputs: [...filler, ':chat:', ':pepe:'], realRates: rates }).reject, 'repeat');
  assert.equal(emoteCapReached([], null), false, 'one is always allowed');
});

test('G7 repair 1: a GIF with an emote is a GIF reply — neither an emote alone in the real rates nor under the emote / short caps', () => {
  const r = realRates([['[gif: chat]', '😂'], [':kek:'], ['ok'], ['ouais grave']]);
  assert.equal(r.emoteOnly, 0.25, 'only the emote without a GIF');
  assert.equal(r.gif, 0.25);
  assert.deepEqual([...r.short.keys()].sort(), ['ok', 'ouais grave'], 'no short key for the GIF caption emote');
  const rates = { n: 100, emoteOnly: 0, gif: 0.1, byCtx: {}, short: new Map() };
  assert.equal(repetitionCheck(['[gif: chat]', '😂'], { ownOutputs: ['😂'], realRates: rates }).reject, undefined);
  assert.equal(repetitionCheck(['😂'], { ownOutputs: ['😂'], realRates: rates }).reject, 'repeat', 'an emote alone is still capped');
});

'use strict';
/**
 * G9 repair 2 (generic, every persona): a sentence goes before its message for the motif and bible-word quotas; a pair of
 * function words is never the conversation's topic; the bible words are held as a set at the person's share of messages
 * holding one (a word the person never wrote stays out, another one never recycled); a short regeneration whose plan
 * keeps several messages says them in its lead. Synthetic data only (persona "exemple", fictional names).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../../src/post/dangling');
const M = require('../../src/post/motifs');
const L = require('../../src/post/lore');
const P = require('../../src/post/pipeline');
const { isGifSlot } = require('../../src/post/text');
const { makeCtx, makePlan } = require('../fixtures/post');

let fillN = 0;
/** Replies sharing no word pair with each other or with any other filler. @param {number} n */
const filler = (n) => Array.from({ length: n }, () => {
  fillN++;
  return `mot${fillN} autre${fillN} chose${fillN}`;
});
/** @param {any[]} tics */
const lex = (tics) => ({ personId: 'exemple', terms: [], tics });

test('G9 repair 2 dropSentences: the sentences a rule takes go when their message keeps another one', () => {
  const loose = (/** @type {string} */ s) => /loose/.test(s);
  assert.deepEqual(D.dropSentences(['ça va. la loose totale', 'bon ok'], loose, isGifSlot), ['ça va.', 'bon ok']);
  // a message that is one such sentence: no sentence cut (the message rule decides)
  assert.equal(D.dropSentences(['la loose totale', 'bon ok'], loose, isGifSlot), null);
  // a kept sentence that hangs on the dropped one: no cut
  assert.equal(D.dropSentences(['la loose totale. et puis voilà'], loose, isGifSlot), null);
  // nothing to drop, or fewer than 2 words left
  assert.equal(D.dropSentences(['bon ok'], loose, isGifSlot), null);
  assert.equal(D.dropSentences(['ok. la loose'], loose, isGifSlot), null);
  // a GIF slot is never split nor dropped
  assert.deepEqual(D.dropSentences(['[gif: chat]', 'trop bien. la loose'], loose, isGifSlot), ['[gif: chat]', 'trop bien.']);
});

test('G9 repair 2 motifs: a pair of function words in the conversation is no topic; a pair with a content word is', () => {
  // the persona wrote the impersonal pair in 2 of its last replies; the case's context holds it too
  const own = [...filler(8), 'il faut voir ça', ...filler(3), 'bon il faut dormir', ...filler(2)];
  const ctx = { ownOutputs: own, ownReplyParts: null, rate: 0.02, context: ['il faut manger quand même'] };
  const r = M.motifQuota(['il faut y aller'], ctx);
  assert.equal(r.reject, true, 'the third reply holding the function pair is counted');
  assert.deepEqual(r.pairs, ['il faut']);
  assert.deepEqual(M.motifsAtQuota(ctx), ['il faut'], 'and named in the first call\'s hint');
  // a pair with a content word the others wrote is the topic: free, as before
  const raclette = [...filler(8), 'la raclette ce soir', ...filler(3), 'encore la raclette', ...filler(2)];
  const rc = { ownOutputs: raclette, ownReplyParts: null, rate: 0.02, context: ['qui veut de la raclette'] };
  assert.equal(M.motifQuota(['la raclette demain'], rc).reject, false);
  assert.deepEqual(M.motifsAtQuota(rc), []);
  // without the context, the content pair is a motif too
  assert.equal(M.motifQuota(['la raclette demain'], { ...rc, context: [] }).reject, true);
});

test('G9 repair 2 motifs: the sentence holding a recurring pair goes before its message (the reply keeps its messages)', () => {
  const own = [...filler(8), 'franchement la loose', ...filler(3), 'encore la loose ce soir', ...filler(2)];
  const ctx = { ownOutputs: own, ownReplyParts: null, rate: 0.02, context: [] };
  const two = M.motifQuota(['trop la loose. on se voit demain', 'grave'], ctx);
  assert.deepEqual(two, { lines: ['on se voit demain', 'grave'], reject: false, cut: true, sentence: true, pairs: ['la loose'] });
  // one sentence: the message goes (G9), the reply left standing
  const msg = M.motifQuota(['trop la loose', 'on se voit demain'], ctx);
  assert.deepEqual([msg.lines, msg.cut, msg.sentence], [['on se voit demain'], true, undefined]);
  // in the pipeline: flagged `motif-sentence`, two messages kept
  const pc = makeCtx({
    lexicon: lex([]), ownOutputs: own, plan: makePlan({ bucket: 'M', parts: 2 }), maxParts: 3,
    realRates: { n: 10, emoteOnly: 0, gif: 0, byCtx: {}, short: new Map(), motif: 0.02 }, channelTexts: ['salut'], recentTexts: ['salut'],
  });
  const c = P.runCandidate('trop la loose. on se voit demain\ngrave', pc);
  assert.equal(c.reject, null, String(c.reject));
  assert.ok(c.flags.includes('motif-sentence'), c.flags.join(','));
  assert.equal(c.lines.length, 2);
});

test('G9 repair 2 bible words: the person\'s share of messages holding one', () => {
  const words = new Map([['tabouret', 0.002], ['zelda', 0.001]]);
  const lines = [...Array.from({ length: 96 }, (_, i) => `ouais ${i}`), 'le tabouret', 'zelda ce soir', 'Le Tabouret encore', '[gif: chat]', 'ZELDA'];
  assert.equal(L.bibleWordShare(words, lines), 0.04);
  assert.equal(L.bibleWordShare(new Map(), lines), null);
  assert.equal(L.bibleWordShare(null, lines), null);
});

test('G9 repair 2 bible words: the set at the person\'s share, each word once at least, never one the person never wrote', () => {
  const words = new Map([['tabouret', 0.002], ['zelda', 0.001], ['raclette', 0.0015], ['marathon', 0]]);
  const own = filler(40);
  const ctx = { words, share: 0.05, ownOutputs: own, context: ['salut'] };
  // G9: each word alone at round(rate × n) — no use in 41 messages; repair 2: once, the set within round(0.05 × 41) = 2
  assert.equal(L.loreQuota(['ce tabouret quand même'], { ...ctx, share: null }).reject, true);
  assert.deepEqual(L.loreQuota(['ce tabouret quand même'], ctx), { lines: ['ce tabouret quand même'], reject: false, cut: false, words: [] });
  // a word the person never wrote stays out of the conversation's topic
  assert.equal(L.loreQuota(['le marathon encore'], ctx).reject, true);
  assert.equal(L.loreQuota(['le marathon encore'], { ...ctx, context: ['t’as fini le marathon ?'] }).reject, false, 'the topic');
  // the same word again: recycled
  assert.equal(L.loreQuota(['ce tabouret quand même'], { ...ctx, ownOutputs: [...own.slice(1), 'mon tabouret'] }).reject, true);
  // two other words already in the known outputs: the set is at round(0.05 × 41) = 2
  const two = [...own.slice(2), 'zelda ce soir', 'la raclette'];
  assert.equal(L.loreQuota(['ce tabouret quand même'], { ...ctx, ownOutputs: two }).reject, true);
  assert.equal(L.loreQuota(['ce tabouret quand même'], { ...ctx, ownOutputs: two, share: 0.08 }).reject, false, 'round(0.08 × 41) = 3');
  // over it, the sentence goes before its message
  assert.deepEqual(L.loreQuota(['ça va. le marathon quand même', 'grave'], ctx), {
    lines: ['ça va.', 'grave'], reject: false, cut: true, sentence: true, words: ['marathon'],
  });
  assert.deepEqual(L.loreQuota(['le marathon quand même', 'grave ouais'], ctx), { lines: ['grave ouais'], reject: false, cut: true, words: ['marathon'] });
});

test('G9 repair 2 bible words in the pipeline: the person\'s share reaches the quota (realRates.bibleShare)', () => {
  const words = new Map([['tabouret', 0.002]]);
  const base = { lexicon: lex([]), ownOutputs: filler(40), bibleWords: words, recentTexts: ['salut'], channelTexts: ['salut'] };
  const rates = { n: 10, emoteOnly: 0, gif: 0, byCtx: {}, short: new Map() };
  assert.equal(P.runCandidate('ce tabouret quand même', makeCtx({ ...base, realRates: rates })).reject, 'lore', 'no share: the G9 rule');
  assert.equal(P.runCandidate('ce tabouret quand même', makeCtx({ ...base, realRates: { ...rates, bibleShare: 0.05 } })).reject, null);
});

test('G9 repair 2 regeneration cue: a short reaction kept in several messages says them', () => {
  const short = P.buildRegenCue(['repeat'], [], [], null, null, [], { short: true });
  assert.equal(short, ' Réagis plutôt en quelques mots, à chaud, sans te répéter.');
  assert.equal(P.regenCueFor(short, 2), ' Réagis plutôt à chaud, en 2 messages courts, sans te répéter.');
  assert.equal(P.regenCueFor(short, 1), short, 'one message: unchanged');
  // the claim's plan kept (plain lead, the cue line gives the messages): unchanged
  const keep = P.buildRegenCue(['laugh'], [], [], null, null, [], { short: false });
  assert.equal(P.regenCueFor(keep, 3), keep);
  // the quoted reply comes first, the lead after it
  const quoted = P.buildRegenCue(['tic-quota'], ['« zut »'], [], 'zut alors', null, [], { short: true });
  assert.equal(P.regenCueFor(quoted, 2), ' Ta réponse « zut alors » ne va pas. Réagis plutôt à chaud, en 2 messages courts, sans « zut ».');
});

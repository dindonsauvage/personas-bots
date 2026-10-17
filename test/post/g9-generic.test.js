'use strict';
/**
 * G9 fix A (generic, every persona): the first call's hint names only the formulas under pressure, an opener cut takes
 * the connector after it, a formula's sentence goes instead of the reply, the formula quota at the real rate, half the
 * tic additions, the recurring-motif quota. Synthetic data only (persona "exemple", fictional names).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../../src/post/pipeline');
const M = require('../../src/post/motifs');
const T = require('../../src/post/tics');
const { repetitionCheck, openerCut, dropFormulaSentences } = require('../../src/post/repetition');
const { makeCtx, makePlan } = require('../fixtures/post');

/** @typedef {import('../../src/types').LexiconTic} LexiconTic */
const W = "A-Za-z0-9\\u00C0-\\u024F'\\u2019";
/** @param {LexiconTic[]} tics */
const lex = (tics) => ({ personId: 'exemple', terms: [], tics });
/** @type {LexiconTic} */
const INF = { id: 'infinitif-ouverture', kind: 'opener', mode: 'reject', ratePerMsg: 0.001, regex: `^\\s*(?:imaginer|manger|dormir)(?![${W}])`, label: 'une phrase à l’infinitif' };
/** @type {LexiconTic} */
const ZUT = { id: 'zut-ouverture', kind: 'opener', mode: 'reject', ratePerMsg: 0.001, regex: `^\\s*(?:zut)(?![${W}])`, label: '« zut »' };

test('G9 opener cut: the discourse connector after the cut opener goes with it when the sentence stands', () => {
  const re = /^\s*putain(?![a-z])/gi;
  assert.equal(openerCut('Putain mais t’as vu ça', re, null), 'T’as vu ça');
  assert.equal(openerCut('putain, bon on y va ce soir', re, null), 'on y va ce soir');
  assert.equal(openerCut('Putain enfin c’est pas grave', re, null), 'C’est pas grave');
  // too little left after the connector: only the opener goes
  assert.equal(openerCut('Putain mais non', re, null), 'Mais non');
  // a word that only starts like a connector stays
  assert.equal(openerCut('Putain maison vide ce soir', re, null), 'Maison vide ce soir');
  // through step 5: an opener formula over quota
  const PUTAIN = { ...ZUT, id: 'putain-ouverture', regex: `^\\s*(?:putain)(?![${W}])` };
  const r = repetitionCheck(['putain mais je sais pas trop'], { lexicon: lex([PUTAIN]), ownOutputs: [] });
  assert.deepEqual([r.reject, r.lines, r.openerCuts], [undefined, ['je sais pas trop'], ['putain-ouverture']]);
});

test('G9 formula sentence: an opener over quota loses its sentence when the line keeps another that stands (never the reply)', () => {
  const ctx = { lexicon: lex([INF]), ownOutputs: [] };
  const r = repetitionCheck(['Imaginer un truc pareil. Franchement ça me tue'], ctx);
  assert.deepEqual([r.reject, r.lines, r.sentenceCut, r.formulaLineCuts], [undefined, ['Franchement ça me tue'], true, ['infinitif-ouverture']]);
  // one sentence: rejected as before
  assert.equal(repetitionCheck(['Imaginer un truc pareil'], ctx).reject, 'tic-quota');
  // what is left hangs on the dropped sentence: rejected
  assert.equal(repetitionCheck(['Imaginer ça. et en plus il pleut'], ctx).reject, 'tic-quota');
  // a kept sentence before the dropped one
  assert.deepEqual(dropFormulaSentences(['Je sais pas. Manger à 3 h du mat'], ['infinitif-ouverture'], ctx), null, 'the formula is at the line start only');
  // in the pipeline: flagged (data ids only)
  const c = P.runCandidate('Imaginer un truc pareil. Franchement ça me tue', makeCtx({ lexicon: lex([INF]), ownOutputs: [] }));
  assert.equal(c.reject, null);
  assert.ok(c.flags.includes('formula-sentence') && c.flags.includes('formula-line:infinitif-ouverture'), c.flags.join(','));
});

test('G9 insertTic: the pipeline adds a formula up to half its real rate only (INSERT_SHARE)', () => {
  assert.equal(T.INSERT_SHARE, 0.5);
  const tic = /** @type {import('../../src/post/tics').InsertTic} */ ({ id: 'hein', form: 'hein', at: 'end', rate: 0.2, regex: `(?<![${W}])hein(?![${W}])`, formula: true, when: null });
  // 40 outputs at 10 % (half the real 20 %): nothing more is due
  const own = Array.from({ length: 40 }, (_, i) => (i % 10 === 0 ? `phrase ${i} hein` : `phrase banale ${i}`));
  assert.equal(T.insertTic(['c’est nul'], { tics: [tic], ownOutputs: own, personaKey: 'camille' }).added, null);
  // none at all in 40: due again
  const none = Array.from({ length: 40 }, (_, i) => `phrase banale ${i}`);
  assert.equal(T.insertTic(['c’est nul'], { tics: [tic], ownOutputs: none, personaKey: 'camille' }).added, 'hein');
});

test('G9 motifs: word pairs, recurring ones, the person\'s rate spread over the history', () => {
  assert.deepEqual([...M.motifPairs(['C’est la loose', '[gif: chat]', 'ok :chat:'])], ["c'est la", 'la loose']);
  const h = [new Set(['la loose', 'a b']), new Set(['la loose']), new Set(['c d'])];
  assert.deepEqual(M.recurring(new Set(['la loose', 'c d']), h), ['la loose']);
  // a person who never repeats a pair: 0; one with a pet phrase in a reply of 5: about 1
  const varied = Array.from({ length: 200 }, (_, i) => [`mot${i} autre${i} chose${i}`]);
  assert.equal(M.motifRate(varied), 0);
  const pet = Array.from({ length: 200 }, (_, i) => [i % 5 === 0 ? `c’est la loose mot${i}` : `mot${i} autre${i}`]);
  const r = /** @type {number} */ (M.motifRate(pet));
  assert.ok(r > 0.15 && r <= 0.2 + 1e-9, String(r));
  // G9 repair 1: samples of MOTIF_WINDOW (25) replies, 2 × 25 needed
  assert.equal(M.motifRate(varied.slice(0, 2 * M.MOTIF_WINDOW - 1)), null, 'too few replies');
  // the replies of the outputs, grouped with the messages per reply
  assert.deepEqual(M.groupReplies(['a', 'b', 'c', 'd'], [1, 2, 1]), [['a'], ['b', 'c'], ['d']]);
  assert.deepEqual(M.groupReplies(['a', 'b'], null), [['a'], ['b']]);
});

test('G9 motif quota: a third reply with the same pair beyond the person\'s rate loses its message, else is rejected; the topic is free', () => {
  const own = [...Array.from({ length: 16 }, (_, i) => `phrase ${i} banale`), 'franchement la loose totale', 'ouais grave', 'encore la loose ce soir', 'on verra demain'];
  const ctx = { ownOutputs: own, ownReplyParts: own.map(() => 1), rate: 0, context: ['salut tout le monde'] };
  const r = M.motifQuota(['quelle loose ce truc', 'la loose sérieux'], ctx);
  assert.deepEqual([r.reject, r.cut, r.lines, r.pairs], [false, true, ['quelle loose ce truc'], ['la loose']]);
  assert.deepEqual(M.motifQuota(['la loose sérieux'], ctx).reject, true);
  // a pair the conversation holds is the topic, not a pet phrase
  assert.equal(M.motifQuota(['la loose sérieux'], { ...ctx, context: ['c’est la loose ce match'] }).reject, false);
  // G9 repair 1: within the person's rate × 2 over the window as the measure counts it — the third reply makes 3 motif
  // replies at once: allowed from floor(2 × 0.06 × 25) = 3 on, not at 0.03 (1)
  assert.equal(M.motifQuota(['la loose sérieux'], { ...ctx, rate: 0.03 }).reject, true);
  assert.equal(M.motifQuota(['la loose sérieux'], { ...ctx, rate: 0.06 }).reject, false);
  // ≤ 2 words: the short-reply cap's, not this rule's; no rate: no quota
  assert.equal(M.motifQuota(['la loose'], ctx).reject, false);
  assert.equal(M.motifQuota(['la loose sérieux'], { ...ctx, rate: null }).reject, false);
  // the hint names the recurring pairs one more reply would bring over the quota
  assert.deepEqual(M.motifsAtQuota(ctx), ['la loose']);
  assert.deepEqual(M.motifsAtQuota({ ...ctx, rate: 0.06 }), []);
  assert.deepEqual(M.motifsAtQuota({ ...ctx, context: ['la loose'] }), []);
});

test('G9 motif quota in the pipeline: rejected `motif`, the regeneration cue names the pair', () => {
  const own = ['franchement la loose totale', 'ouais grave', 'encore la loose ce soir'];
  const ctx = makeCtx({
    lexicon: lex([]), ownOutputs: own, ownReplyParts: [1, 1, 1], plan: makePlan({ bucket: 'S' }),
    realRates: { n: 100, emoteOnly: 0, gif: 0, byCtx: {}, short: new Map(), motif: 0 }, recentTexts: ['on joue ce soir ?'],
  });
  const c = P.runCandidate('la loose sérieux', ctx);
  assert.equal(c.reject, 'motif');
  const sel = P.selectCandidates([c], ctx);
  assert.equal(sel.kind, 'regenerate');
  assert.match(/** @type {{ cueSuffix: string }} */ (sel).cueSuffix, /sans reprendre tes expressions des messages d’avant \(pas « la loose » \)|sans reprendre tes expressions des messages d’avant \(pas « la loose »\)/);
  // a message without the pair is kept when the other goes
  const two = P.runCandidate('quelle soirée de fou\nla loose sérieux', { ...ctx, plan: makePlan({ bucket: 'S', parts: 2 }) });
  assert.equal(two.reject, null);
  assert.ok(two.flags.includes('motif-line'));
});

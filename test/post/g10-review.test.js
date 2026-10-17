'use strict';
/**
 * G10 review (A10.4 f, the noCommit floor): a cut made under a noCommit plan — the composer's forced cuts of its last
 * resort (repetition.js forceCutFormulas, tics.js forceOpenerCut) and the long continuation cut without a separator
 * (forms.js joinLongContinuations) — never takes away what keeps the answer from committing anyone: a negation, a hedge, a
 * condition, a contrast, a question (holdsCommitGuard); and a forced cut never leaves a fragment (an opener goes only before
 * a subject or when it stood apart; an inner formula only with its whole clause). Synthetic data only (persona "exemple",
 * fictional names).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../../src/post/pipeline');
const T = require('../../src/post/tics');
const F = require('../../src/post/forms');
const { forceCutFormulas, holdsCommitGuard, opensOnSubject, repetitionCheck } = require('../../src/post/repetition');
const { makeCtx, makePlan } = require('../fixtures/post');

/** @typedef {import('../../src/types').LexiconTic} LexiconTic */
const W = "A-Za-z0-9\\u00C0-\\u024F'\\u2019";
/** @param {LexiconTic[]} tics */
const lex = (tics) => ({ personId: 'exemple', terms: [], tics });
/** @param {object} o */
const rates = (o) => /** @type {any} */ ({ n: 10, emoteOnly: 0, gif: 0, byCtx: {}, short: new Map(), ...o });

/** @type {LexiconTic} */
const TRAIN = { id: 'en-train-de', kind: 'formula', mode: 'reject', ratePerMsg: 0.0005, regex: `(?<![${W}])en\\s+train\\s+d(?:e|['’])` };
/** @type {LexiconTic} */
const TAS = { id: 'tas-ouverture', kind: 'opener', mode: 'reject', ratePerMsg: 0.0005, regex: `^\\s*t['’ ]?as(?![${W}])` };
/** @type {LexiconTic} */
const PIRE = { id: 'pire', kind: 'word', mode: 'reject', ratePerMsg: 0.0005, regex: `(?<![${W}])pire(?![${W}])` };

test('G10 review holdsCommitGuard: negations, hedges, conditions, contrasts and questions; not the formulas themselves', () => {
  for (const s of ['peut-être', 'Ptet', 'sauf si je bosse', 'si j’ai le temps', 'on verra', 'faut voir', 'jsp', 'je pense',
    'ça dépend', 'flemme', 'bof', 'mais demain', 'plutôt demain', 'pourquoi', 'comment', 'quand', 'où ça', 'en vrai ?', 'non', 'pas ce soir']) {
    assert.equal(holdsCommitGuard(s), true, s);
  }
  for (const s of ['parce que', 'en train de', 'faut', 't’as', 'clairement', 'ou bien', 'franchement', 'genre']) assert.equal(holdsCommitGuard(s), false, s);
  assert.equal(opensOnSubject('c’est trop loin'), true);
  assert.equal(opensOnSubject('je passe'), true);
  assert.equal(opensOnSubject('y a personne'), true);
  assert.equal(opensOnSubject('c trop loin'), true, 'the chat spellings the idiolect writes before step 5');
  assert.equal(opensOnSubject('jai fini'), true);
  assert.equal(opensOnSubject('vu le prix'), false);
  assert.equal(opensOnSubject('voir ce truc'), false);
  assert.equal(opensOnSubject('la soirée'), false);
  assert.equal(opensOnSubject('ce truc'), false, 'a determiner, not a subject');
  assert.equal(holdsCommitGuard('c’est quoi'), true, 'a question word');
});

test('G10 review forced cuts: a hedge, a condition or a question never goes (« je passe » is a commitment)', () => {
  const ctx = { lexicon: lex([TRAIN, TAS, PIRE]) };
  // an inner formula's clause holding a condition
  assert.equal(forceCutFormulas(['je passe ce soir, sauf si je suis en train de bosser'], ['en-train-de'], ctx), null);
  // a question
  assert.equal(forceCutFormulas(['je passe ce soir, t’es en train de bosser ?'], ['en-train-de'], ctx), null);
  // an opener that holds a hedge (« peut-être ») — the rare-opener forced cut
  assert.equal(T.forceOpenerCut('Peut-être je passe ce soir', 1), null);
  assert.equal(T.forceOpenerCut('Comment je viens ce soir', 1), null);
  assert.equal(T.forceOpenerCut('Faut voir mais je viens', 2), null, '« faut voir » is a hedge');
  // a connector that holds one stays in place
  assert.equal(T.forceOpenerCut('Clairement, mais je bosse demain', 1), 'Mais je bosse demain');
  // through the pipeline (the noCommit last resort's pass): a rare « peut-être » over its quota is rejected, not cut
  const table = { words: { 'peut-etre': 0.001, "c'est": 0.05 }, bigrams: {} };
  const own = [...Array.from({ length: 30 }, (_, i) => `mot${i} phrase banale`), 'peut-être demain'];
  const c = P.runCandidate('peut-être je passe ce soir', makeCtx({ lexicon: lex([]), ownOutputs: own, isRegen: true, forceCut: true, realRates: rates({ openers: table }) }));
  assert.equal(c.reject, 'opener-rare');
});

test('G10 review forced cuts: never a fragment — an opener before a participle, an inner word alone', () => {
  const ctx = { lexicon: lex([TRAIN, TAS, PIRE]) };
  // « T'as vu le prix » → « vu le prix »: refused; before a subject, or standing apart: cut
  assert.equal(forceCutFormulas(['T’as vu le prix du ticket'], ['tas-ouverture'], ctx), null);
  assert.deepEqual(forceCutFormulas(['T’as, je pars dans dix minutes'], ['tas-ouverture'], ctx), ['Je pars dans dix minutes']);
  // « t'es pire que lui » → « t'es que lui »: refused (a word inside its sentence never goes alone)
  assert.equal(forceCutFormulas(['franchement t’es pire que lui'], ['pire'], ctx), null);
  // its whole clause may go
  assert.deepEqual(forceCutFormulas(['je reste chez moi, c’est pire dehors'], ['pire'], ctx), ['je reste chez moi']);
  // repetitionCheck under forceCut: the candidate stays rejected when no clean cut exists
  assert.equal(repetitionCheck(['T’as vu le prix du ticket'], { lexicon: lex([TAS]), ownOutputs: [], forceCut: true }).reject, 'tic-quota');
});

test('G10 review « phrases collées », the shape path: one message made of two lines takes the person\'s separator', () => {
  const { shape } = require('../../src/post/shape');
  const { fixtures } = require('../fixtures/post');
  const stats = fixtures().stats;
  const two = ['la pizza à l’ananas c’est un crime', 'Mais bon chacun ses goûts'];
  const plan = makePlan({ bucket: 'M', parts: 1 });
  // G7 (no separator given): a space, the capital in the middle of the line
  assert.deepEqual(shape(two, plan, stats, new Set(), { oneMessage: true }), ['la pizza à l’ananas c’est un crime Mais bon chacun ses goûts']);
  // a person who writes a comma, a person who writes a period, a person who writes neither (a lowercase run-on)
  const comma = F.joinForPerson({ mark: ',', upper: true });
  assert.deepEqual(shape(two, plan, stats, new Set(), { oneMessage: true, join: comma }), ['la pizza à l’ananas c’est un crime, mais bon chacun ses goûts']);
  assert.deepEqual(shape(two, plan, stats, new Set(), { oneMessage: true, join: F.joinForPerson({ mark: '.', upper: true }) }),
    ['la pizza à l’ananas c’est un crime. Mais bon chacun ses goûts']);
  assert.deepEqual(shape(two, plan, stats, new Set(), { oneMessage: true, join: F.joinForPerson({ mark: null, upper: true }) }),
    ['la pizza à l’ananas c’est un crime mais bon chacun ses goûts']);
  // a name keeps its capital
  assert.equal(F.joinForPerson({ mark: null, upper: true }, new Set(['alex']))('ok', 'Alex a raison'), 'ok Alex a raison');
  // through the pipeline, with the person's stats.joins (realRates.joinSep)
  const c = P.runCandidate(two.join('\n'), makeCtx({ lexicon: lex([]), ownOutputs: [], plan, realRates: rates({ joinSep: { mark: ',', upper: true } }) }));
  assert.ok(c.lines.every((l) => !/crime Mais/.test(l)), JSON.stringify(c.lines.map((l) => l.length)));
});

test('G10 review continuations: under a noCommit plan a long continuation holding a hedge is kept, never cut', () => {
  const cont = 'mais seulement si j’ai fini mon taf avant la soirée de demain soir';
  assert.deepEqual(F.joinLongContinuations(['ouais grave', cont], 6, null, null, holdsCommitGuard),
    { lines: ['ouais grave', cont], joined: 0, cut: 0, kept: 1 });
  assert.deepEqual(F.joinLongContinuations(['ouais grave', cont], 6, null, null), { lines: ['ouais grave'], joined: 0, cut: 1, kept: 0 },
    'without the guard (no noCommit plan): cut as before');
  // a continuation with nothing to guard is still cut under noCommit
  const plain = 'la soirée chez Alex avec tout le monde la semaine prochaine';
  assert.equal(F.joinLongContinuations(['ouais grave', plain], 6, null, null, holdsCommitGuard).cut, 1);
  // through the pipeline: the plan's noCommit decides
  const base = { lexicon: lex([]), ownOutputs: [], realRates: rates({ contMax: 6, joinSep: { mark: null, upper: true } }) };
  const nc = P.runCandidate(`ouais grave\n${cont}`, makeCtx({ ...base, plan: makePlan({ bucket: 'M', parts: 2, noCommit: true }) }));
  assert.ok(!nc.flags.includes('cont-cut'), nc.flags.join(','));
  assert.ok(nc.lines.length >= 2 || nc.reject !== null, JSON.stringify(nc.lines.map((l) => l.length)));
  const free = P.runCandidate(`ouais grave\n${cont}`, makeCtx({ ...base, plan: makePlan({ bucket: 'M', parts: 2 }) }));
  assert.ok(free.flags.includes('cont-cut'), free.flags.join(','));
});

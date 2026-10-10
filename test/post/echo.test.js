'use strict';
/** REPORT2 P1 item 8: echo words (post/echo.js) and their score term. */
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../../src/post/echo');
const Sc = require('../../src/post/score');
const P = require('../../src/post/pipeline');
const { fixtures, makeCtx, makePlan } = require('../fixtures/post');

test('contentWords: folded words of ≥ 3 letters, without function words, fillers, laughs, emotes, links or mention marks', () => {
  const w = E.contentWords('Ouais @Alex la Soirée pizza :pepe_triste: <:chat:123456789012345678> mdrrr hahaha https://exemple.test/x 2024 de ouf');
  assert.deepEqual([...w].sort(), ['alex', 'ouf', 'pizza', 'soiree']);
  assert.equal(E.contentWords('').size, 0);
});

test('echoShare: share of the reply\'s content words found in the message answered; null when the reply has none', () => {
  assert.equal(E.echoShare(['la pizza était froide'], 'qui a pris la pizza ?'), 0.5, 'pizza, froide → 1 of 2');
  assert.equal(E.echoShare(['pizza'], 'qui a pris la pizza ?'), 1);
  assert.equal(E.echoShare(['mdr', ':chat:'], 'qui a pris la pizza ?'), null, 'nothing to echo');
  assert.equal(E.echoShare(['[gif: pizza party]'], 'pizza ?'), null, 'GIF slots are not words');
  assert.equal(E.echoShare(['sandwich'], null), 0, 'no message answered');
});

test('realEchoShare / echoExcess: the person\'s mean share is the baseline; only the excess counts', () => {
  const real = E.realEchoShare([
    { lines: ['pizza froide'], last: 'la pizza ?' }, // 0.5
    { lines: ['sandwich'], last: 'la pizza ?' }, // 0
    { lines: ['mdr'], last: 'la pizza ?' }, // no content word: not counted
    { lines: ['trop bien'], last: null }, // no message answered: not counted
  ]);
  assert.deepEqual(real, { n: 2, share: 0.25 });
  assert.equal(E.echoExcess(['pizza'], 'la pizza ?', 0.25), 0.75);
  assert.equal(E.echoExcess(['pizza froide'], 'la pizza ?', 0.6), 0, 'below the person\'s own share: free');
  assert.equal(E.echoExcess(['pizza'], 'la pizza ?', undefined), 1, 'unknown share: 0 is the baseline');
});

test('score: S −= WEIGHTS.echo × echo; the pipeline prefers the candidate that does not parrot the message answered', () => {
  const { stats } = fixtures();
  const base = Sc.scoreBreakdown({ lines: ['grave'] }, { stats });
  const echoed = Sc.scoreBreakdown({ lines: ['grave'], echo: 0.5 }, { stats });
  assert.equal(base.echo, 0);
  assert.ok(Math.abs(base.S - echoed.S - Sc.WEIGHTS.echo * 0.5) < 1e-12);
  const ctx = makeCtx({ plan: makePlan({ ctxType: 'question_to_me' }), lastText: 'vous mangez quoi ce soir, pizza ou raclette ?', realRates: /** @type {any} */ ({ n: 10, emoteOnly: 0, gif: 0, byCtx: {}, short: new Map(), echo: 0.05 }) });
  const parrot = P.runCandidate('pizza ou raclette', ctx, 0);
  const own = P.runCandidate('des pâtes probablement', ctx, 1);
  assert.ok(parrot.score && parrot.score.echo > 0.9, String(parrot.score?.echo));
  assert.equal(own.score?.echo, 0);
  const noLast = P.runCandidate('pizza ou raclette', makeCtx({ plan: makePlan({ ctxType: 'question_to_me' }) }), 0);
  assert.ok(Math.abs((noLast.S - parrot.S) - Sc.WEIGHTS.echo * /** @type {number} */ (parrot.score?.echo)) < 1e-9, 'the only difference is the echo term');
});

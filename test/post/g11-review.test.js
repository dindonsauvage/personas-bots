'use strict';
/**
 * G11 review of fix A (synthetic data only: persona "exemple", invented sentences):
 * - the subject cuts never leave a first message ending on a pronoun, an interrogative word, a determiner or a tonic
 *   pronoun (« bon ben il » / « faut y aller »);
 * - under a noCommit plan neither the multi-message catch-up nor the subject cuts apply (A10.4 f: the Director may cancel a
 *   claim's remaining parts at S2, a hedge in a later message could stay unsent);
 * - an emote-alone reply is sent as the person writes it (no space added between two emotes).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../../src/post/pipeline');
const S = require('../../src/post/shape');
const EA = require('../../src/post/emotealone');
const E = require('../../src/post/endmarks');
const { emojiTokens } = require('../../src/post/text');
const { makeRng } = require('../../src/core/rng');
const { makeCtx, makePlan } = require('../fixtures/post');

/** @param {object} o */
const rates = (o) => /** @type {any} */ ({ n: 10, emoteOnly: 0, gif: 0, byCtx: {}, short: new Map(), ...o });
/** @param {number} n */
const varied = (n) => Array.from({ length: n }, (_, i) => `mot${i} phrase banale numéro ${i}`);

test('G11 review subjectCuts: never after a pronoun, an interrogative word, a determiner or a tonic pronoun', () => {
  for (const line of [
    'bon ben il faut y aller', 'du coup il y a personne ce soir', 'moi je t’ai dit hier soir', 'bah on t’avait prévenu pourtant',
    'mais comment tu fais ça', 'franchement ça c’est trop bien', 'mais pourquoi tu dis ça', 'alors vous on vous attend',
  ]) {
    assert.deepEqual(S.subjectCuts(line), [], line);
    // the subject cuts add no split of their own to such a line (a G8 / G9 split, if any, is unchanged)
    assert.deepEqual(S.fillParts([line], 2, { subjects: true }).lines, S.fillParts([line], 2).lines, line);
  }
  // the cuts the fix A tests made still hold
  assert.deepEqual(S.subjectCuts('tu as raison c’est trop long'), [['tu as raison', 'c’est trop long']]);
  assert.deepEqual(S.subjectCuts('Pluie ou pas pluie on y va'), [['Pluie ou pas pluie', 'on y va']]);
  assert.deepEqual(S.subjectCuts('t’as cru j’allais courir sous la pluie')[0], ['t’as cru', 'j’allais courir sous la pluie']);
});

test('G11 review noCommit: no multi-message catch-up and no subject cut — the hedge stays in the message it qualifies', async () => {
  const two = ['le film était vraiment bien\non en reparle demain'];
  const hedge = ['je passe ce soir on verra bien'];
  for (const noCommit of [false, true]) {
    // behind the person's share, a plan of one message: the catch-up keeps the model's two lines — never under noCommit
    const behind = makeCtx({ plan: makePlan({ bucket: 'S', parts: 1, noCommit }), maxParts: 2, ownReplyParts: [1, 1, 1, 1, 1], ownOutputs: varied(5), realRates: rates({ multi: 0.4 }) });
    const r = await P.postProcess(two, behind);
    assert.equal(r.kind, 'speak');
    assert.equal(r.kind === 'speak' && r.parts.length, noCommit ? 1 : 2, `catch-up, noCommit ${noCommit}`);
    assert.equal(r.meta.candidates[0].flags.includes('multi-catchup'), !noCommit);
    // a plan of two messages, one unpunctuated line: the subject cut splits it — never under noCommit (the G8 / G9 splits
    // find no boundary in it: one message, as in G10)
    assert.equal(S.fillParts(hedge, 2).split, 0);
    const two2 = makeCtx({ plan: makePlan({ bucket: 'S', parts: 2, noCommit }), maxParts: 3, ownReplyParts: [1, 1, 1, 1, 1], ownOutputs: varied(5), realRates: rates({ multi: 0.4 }) });
    const s = await P.postProcess(hedge, two2);
    assert.equal(s.kind, 'speak');
    assert.equal(s.kind === 'speak' && s.parts.length, noCommit ? 1 : 2, `subject cut, noCommit ${noCommit}`);
  }
});

test('G11 review applyFinalMarks: a mark the person almost never writes stays at its share over a run (no pull to one use)', () => {
  // a person who ends 0.1 % of his messages on « ! », 0.1 % on a period, 0.5 % on « … »: 60 runs of 40 lines, 16.8 due
  const table = { n: 12000, shares: { period: 0.001, excl: 0.001, ellipsis: 0.005, none: 0.993 }, forms: { period: { '.': 1 }, excl: { '!': 1 }, ellipsis: { '...': 1 } } };
  let marks = 0;
  for (let r = 0; r < 60; r++) {
    /** @type {string[]} */
    const own = [];
    for (let i = 0; i < 40; i++) {
      const res = E.applyFinalMarks([`une phrase de test ${i}`], table, makeRng(`rare-${r}-${i}`), { ownOutputs: own });
      own.push(res.lines[0]);
      if (E.markSlot(res.lines[0])?.mark !== 'none') marks++;
    }
  }
  // the fractional shortfall drew about 83 of them (5 × the due count)
  assert.ok(marks <= 30, `${marks} rare marks for 16.8 due`);
  // a whole mark behind is still made up (a punctuating person's balance: test/post/g11-generic)
  assert.equal(E.drawMark({ period: 0.5, excl: 0.5, ellipsis: 0, none: 0 }, { n: 10, period: 10, excl: 0, ellipsis: 0, none: 0 }, 0.4), 'excl');
});

test('G11 review emoteAloneForms: the reply as the person writes it — no space added between two emotes', () => {
  const forms = EA.emoteAloneForms([
    { lines: ['😂😂'], ts: 1 }, { lines: ['😂😂'], ts: 2 }, { lines: ['😂 😂'], ts: 3 },
    { lines: ['<:exemple:123> <:exemple:123>'], ts: 4 }, { lines: [':exemple: :exemple:'], ts: 5 },
  ]);
  assert.deepEqual(forms.map((f) => [f.text, f.keys.length]), [['😂😂', 2], [':exemple: :exemple:', 2]], 'the most written spelling; custom emotes as :name:');
  assert.equal(EA.writtenForm('😂😂😂', emojiTokens('😂😂😂')), '😂😂😂');
  assert.equal(EA.writtenForm('<:exemple:1>  😂', emojiTokens('<:exemple:1>  😂')), ':exemple: 😂');
  // the forced emote of a plan that drew one is that spelling
  assert.equal(EA.forcedEmote(['trop drôle'], forms, { guildEmojis: null, u: 0.1 }), '😂😂');
});

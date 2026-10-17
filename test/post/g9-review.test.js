'use strict';
/**
 * G9 review of the generic post fixes (synthetic text only):
 * - the « il faut » → « faut » family: a bare « faut » whose « il » sits before clitics (« il me faut », « il ne faut »,
 *   « il n'en faut ») is the longer form already — never « il me il faut »; « s il faut » (« s'il » without its apostrophe)
 *   never loses its « il »; step 05 counts them the same way.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { applyVariants, variantMatcher, measureVariants } = require('../../src/post/idiolect');
const { variantHits } = require('../../scripts/pipeline/lib/style');
const { foldText } = require('../../src/core/normalize');
const { makeRng } = require('../../src/core/rng');

/** Every output of the line over many draws. @param {string} line @param {Record<string, Record<string, number>>} v */
function outputs(line, v) {
  const m = variantMatcher(v);
  assert.ok(m);
  const out = new Set();
  for (let i = 0; i < 60; i++) out.add(applyVariants(line, /** @type {any} */ (m), v, makeRng(`g9r-${i}`)));
  return [...out];
}

test('G9 review: « faut » after « il » and clitics is the longer form — never « il me il faut »', () => {
  const v = { 'il faut': { 'il faut': 0.9, faut: 0.1 } };
  for (const line of ['il me faut un chargeur', 'il ne faut pas', "il n'en faut pas", 'il te faut quoi', 'il le faut', 'il nous faut', "qu'il faut", "s'il faut"]) {
    assert.deepEqual(outputs(line, v), [line], line);
  }
  // a bare « faut » is still redrawn (both spellings of the person), and « il faut » too
  assert.deepEqual(outputs('faut y aller', v).sort(), ['faut y aller', 'il faut y aller']);
  assert.deepEqual(outputs('il faut voir', v).sort(), ['faut voir', 'il faut voir']);
  // a « faut » that does not hang on the « il » before it is redrawn
  assert.ok(outputs('il a dit faut voir', v).includes('il a dit il faut voir'));
});

test('G9 review: « s il faut » / « s il y a » (the apostrophe of « s\'il » left out) keep their « il »', () => {
  const v = { 'il faut': { 'il faut': 0.1, faut: 0.9 }, 'il y a': { 'il y a': 0.1, "y'a": 0.9 } };
  assert.deepEqual(outputs('s il faut on y va', v), ['s il faut on y va']);
  assert.deepEqual(outputs('qu il faut', v), ['qu il faut']);
  assert.deepEqual(outputs('s il y a un souci', v), ['s il y a un souci']);
  // elsewhere the long forms are still redrawn
  assert.ok(outputs('il y a un souci', v).includes("y'a un souci"));
});

test('G9 review: the motif quota\'s topic is the others\' turns — the persona\'s own turns never free its pet phrase', () => {
  const P = require('../../src/post/pipeline');
  const { makeCtx, makePlan } = require('../fixtures/post');
  // the persona wrote « la loose » twice in this conversation: its own turns are in recentTexts, not in channelTexts
  const own = ['franchement la loose totale', 'ouais grave', 'encore la loose ce soir'];
  const base = {
    lexicon: { personId: 'exemple', terms: [], tics: [] }, ownOutputs: own, ownReplyParts: [1, 1, 1], plan: makePlan({ bucket: 'S' }),
    realRates: { n: 100, emoteOnly: 0, gif: 0, byCtx: {}, short: new Map(), motif: 0 },
  };
  const live = makeCtx({ ...base, recentTexts: ['on joue ce soir ?', ...own], channelTexts: ['on joue ce soir ?'] });
  assert.equal(P.runCandidate('la loose sérieux', live).reject, 'motif');
  // someone else brought it up: the topic, free
  const topic = makeCtx({ ...base, recentTexts: ['c’est la loose ce match', ...own], channelTexts: ['c’est la loose ce match'] });
  assert.equal(P.runCandidate('la loose sérieux', topic).reject, null);
});

test('G9 review: the measures count « il me faut » as no bare « faut » (load-time and step 05 alike)', () => {
  const lines = ['il me faut un chargeur', 'il ne faut pas', 'faut y aller', 'il faut voir'];
  assert.deepEqual(measureVariants(lines, { 'il faut': ['faut'] }, { minN: 1 }), { 'il faut': { 'il faut': 0.5, faut: 0.5 } });
  assert.deepEqual(variantHits(foldText('il me faut un chargeur')), []);
  assert.deepEqual(variantHits(foldText('il ne faut pas')), []);
  assert.deepEqual(variantHits(foldText('faut y aller')), [['il faut', 'faut']]);
});

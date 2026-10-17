'use strict';
/**
 * G9 fix B on the persona side: the variant families as the person writes them (no spelling they never wrote, the
 * spellings added since the data was built, the recent ones), the end-of-message marks of a person who punctuates, and
 * the style card's variant guard. Synthetic stats and lines only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ownVariants, endMarkShares } = require('../../src/persona/persona');
const { renderStyleCard, variantPhrases, endLine, VARIANT_CARD_MIN } = require('../../src/persona/styleCard');
const { LEXICONS } = require('../../src/core/lexicons');
const { loadFixtures } = require('../fixtures/post');

test('G9 B variants lexicon: the families and spellings added for G9 B', () => {
  const v = LEXICONS.variants.variants;
  assert.ok(v['tu es'].includes("t'est"));
  assert.deepEqual(v.putain, ['ptn']);
  assert.deepEqual(v.tout, ['tt']);
  assert.deepEqual(v.toute, ['tte']);
  assert.deepEqual(v['en train de'], ['entrain de']);
});

test('G9 B ownVariants 1: a family written ≥ 5 times loses the spellings never written; fewer uses leave step 05 as is', () => {
  const stats = { "s'il vous plaît": { "s'il vous plaît": 0.1, svp: 0.9 }, 'il y avait': { 'il y avait': 0.2, "y'avait": 0.8 } };
  const raw = { variants: { "s'il vous plaît": { "s'il vous plaît": 1 }, 'il y avait': { 'il y avait': 1 } }, variantN: { "s'il vous plaît": 6, 'il y avait': 4 } };
  const { variants, measured } = ownVariants(stats, raw, [], []);
  assert.deepEqual(variants["s'il vous plaît"], { "s'il vous plaît": 1 });
  assert.deepEqual(variants['il y avait'], stats['il y avait'], 'fewer than 5 uses: step 05 as is');
  assert.equal(measured.size, 0);
  // without step 06's raw shares: step 05 as is
  assert.deepEqual(ownVariants(stats, null, [], []).variants, stats);
});

test('G9 B ownVariants 2: a spelling added since the data was built is measured on the person\'s lines when they use it', () => {
  const stats = { 'tu es': { 'tu es': 0.3, "t'es": 0.7 } };
  const raw = { variants: { 'tu es': { 'tu es': 0.5, "t'es": 0.5 } }, variantN: { 'tu es': 4 } };
  const writes = [...Array(9).fill("t'est sûr de toi"), 'tu es là', 'tu es sûr'];
  const a = ownVariants(stats, raw, writes, []);
  assert.ok(a.measured.has('tu es'));
  assert.ok(a.variants['tu es']["t'est"] > 0.8, JSON.stringify(a.variants['tu es']));
  // a person who never writes the new spelling keeps step 05's family
  const b = ownVariants(stats, raw, [...Array(8).fill("t'es sûr"), ...Array(4).fill('tu es sûr')], []);
  assert.deepEqual(b.variants['tu es'], stats['tu es']);
  assert.ok(!b.measured.has('tu es'));
});

test('G9 B ownVariants 2: a family step 05 lacks is measured from 10 uses', () => {
  const lines = [...Array(9).fill('tt le temps'), 'tout le temps', 'on a tout vu'];
  const { variants, measured } = ownVariants({}, null, lines, []);
  assert.ok(measured.has('tout'));
  assert.ok(variants.tout.tt > 0.8);
  assert.equal(ownVariants({}, null, lines.slice(0, 5), []).variants.tout, undefined, 'fewer than 10 uses');
});

test('G9 B ownVariants 3: the recent spellings replace step 05\'s when they drift ≥ 0.15 (≥ 20 recent uses)', () => {
  const stats = { "c'est": { "c'est": 0.6, 'c est': 0.4 } };
  const recent = [...Array(19).fill("c'est bon"), 'c est bon'];
  const a = ownVariants(stats, null, [], recent);
  assert.ok(a.measured.has("c'est"));
  assert.equal(a.variants["c'est"]["c'est"], 0.95);
  // close enough to step 05: kept
  const close = [...Array(12).fill("c'est bon"), ...Array(8).fill('c est bon')];
  assert.deepEqual(ownVariants(stats, null, [], close).variants["c'est"], stats["c'est"]);
  // too few recent uses: kept
  assert.deepEqual(ownVariants(stats, null, [], recent.slice(0, 10)).variants["c'est"], stats["c'est"]);
});

test('G9 B endMarkShares: how messages end, trailing emojis left out, null under 50 messages', () => {
  const lines = [...Array(20).fill('Bien joué !'), ...Array(20).fill('Je regarde ça.'), ...Array(5).fill('Lequel ?'), ...Array(5).fill('Hmm…'), ...Array(10).fill('ok :sourire:')];
  const m = /** @type {NonNullable<ReturnType<typeof endMarkShares>>} */ (endMarkShares(lines));
  assert.equal(m.excl, 0.3333);
  assert.equal(m.period, 0.3333);
  assert.equal(m.question, 0.0833);
  assert.equal(m.ellipsis, 0.0833);
  assert.equal(m.none, 0.1667);
  assert.equal(endMarkShares(lines.slice(0, 49)), null);
});

test('G9 B style card: the end-of-message marks for a person who punctuates, « !! » in the never-line', () => {
  const { stats } = loadFixtures();
  const endMarks = { period: 0.45, excl: 0.24, question: 0.19, ellipsis: 0.08, none: 0.04 };
  const punctuates = { ...stats, punct: { ...stats.punct, endPeriod: 0.95, multiExcl: 0.005 } };
  assert.equal(endLine(punctuates, endMarks), 'Fin de message : « . » souvent, « ! » parfois, « ? » parfois, « … » rarement.');
  const card = renderStyleCard(punctuates, null, { endMarks });
  assert.match(card, /Fin de message : « \. » souvent/);
  assert.doesNotMatch(card, /Point final/);
  assert.match(card, /Ce que tu ne fais jamais : point-virgule, « !! »,/);
  // a person who almost never ends on a period keeps « Point final : … », whatever the marks
  assert.equal(endLine(stats, endMarks), `Point final : rarement.`);
  // the never-line names « !! » only for a person who often ends on one « ! »
  assert.match(renderStyleCard(stats, null, { endMarks: { ...endMarks, excl: 0.05 } }), /« ! » multiples/);
  // no marks measured: unchanged
  assert.equal(renderStyleCard(punctuates, null), renderStyleCard(punctuates, null, { endMarks: null }));
});

test('G9 B style card: a variant family the person used fewer than VARIANT_CARD_MIN times is not named', () => {
  const { stats } = loadFixtures();
  const all = variantPhrases(stats);
  assert.ok(all.length > 0);
  const canons = Object.keys(stats.variants ?? {});
  const few = Object.fromEntries(canons.map((c) => [c, VARIANT_CARD_MIN - 1]));
  assert.deepEqual(variantPhrases(stats, few), []);
  const enough = Object.fromEntries(canons.map((c) => [c, VARIANT_CARD_MIN]));
  assert.deepEqual(variantPhrases(stats, enough), all);
  assert.doesNotMatch(renderStyleCard(stats, null, { variantN: few }), /plutôt que/);
});

'use strict';
/**
 * G12 fix (synthetic data only: persona "exemple", fictional forms):
 * - the multi-message share of the knob `multiFromReplies`: measured on the reply units only (openers left out), at the
 *   persona's plan length (post/forms.js replyMultiTarget; persona/persona.js replyMultiStyle);
 * - the last resort's second draw (post/fallback.js drawWiderShortForms): forms written at least twice, never one already
 *   tried, never one written once; drawShortForms unchanged.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { styleRates, replyMultiTarget } = require('../../src/post/forms');
const { replyMultiStyle } = require('../../src/persona/persona');
const { drawShortForms, drawWiderShortForms, commitFree, SHORT_TRIES } = require('../../src/post/fallback');
const { makeRng } = require('../../src/core/rng');

/** @param {number} a @param {number} b @param {number} [eps] */
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≠ ${b}`);

test('G12 replyMultiTarget: the overall share at the person\'s length; under lengthShift -1 the replies with words take the shifted buckets', () => {
  // 110 of reply weight: 100 with words (XS 30, S 40, M 20, L 10), 10 emotes alone (one message)
  const rates = {
    w: 110,
    multi: (30 * 0.05 + 40 * 0.15 + 20 * 0.4 + 10 * 0.6) / 110,
    bucketsAll: [0.3, 0.4, 0.2, 0.1, 0],
    partsByBucket: {
      XS: { w: 30, p: [0.95, 0.05, 0, 0] },
      S: { w: 40, p: [0.85, 0.15, 0, 0] },
      M: { w: 20, p: [0.6, 0.3, 0.1, 0] },
      L: { w: 10, p: [0.4, 0.4, 0.2, 0] },
      XL: { w: 0, p: [] },
    },
  };
  // at the person's own length: their share, as without the knob's length term
  assert.equal(replyMultiTarget(rates), rates.multi);
  assert.equal(replyMultiTarget(rates, 0), rates.multi);
  // -1: M → S, L → M, XL → L (as the length knob moves the plans); the emotes alone keep their share
  close(replyMultiTarget(rates, -1), (100 * (0.3 * 0.05 + 0.6 * 0.15 + 0.1 * 0.4)) / 110);
  assert.ok(replyMultiTarget(rates, -1) < rates.multi);
  // nothing to shift on (no bucketed reply, no weight): the overall share
  assert.equal(replyMultiTarget({ w: 10, multi: 0.25, bucketsAll: [0, 0, 0, 0, 0], partsByBucket: {} }, -1), 0.25);
  assert.equal(replyMultiTarget({ ...rates, w: 0 }, -1), rates.multi);
});

test('G12 replyMultiStyle: the multi share and P(messages | bucket) of the replies only, the rest of the style untouched', () => {
  const ts = Date.UTC(2025, 5, 1);
  // replies: one message of 3 words; openers: two messages, with a laugh — the overall share is pulled up by the openers
  const replies = Array.from({ length: 40 }, (_, i) => ({ lines: ['bon on verra'], ctxType: 'statement', ts: ts + i * 3_600_000, kind: 'reply' }));
  const openers = Array.from({ length: 20 }, (_, i) => ({ lines: ['salut la compagnie', 'mdr quelqu un est la'], ctxType: 'opener', ts: ts + i * 3_600_000 + 60_000, kind: 'opener' }));
  const all = /** @type {NonNullable<ReturnType<typeof styleRates>>} */ (styleRates([...replies, ...openers]));
  const rep = styleRates(replies);
  assert.ok(all.multi > 0.3, 'the openers raise the overall share');
  const out = replyMultiStyle(all, rep, 0);
  close(out.multi, 0, 1e-12);
  assert.deepEqual(out.partsByBucket, rep?.partsByBucket);
  assert.equal(out.laugh, all.laugh, 'the laugh share stays the overall one');
  assert.deepEqual(out.bucketsAll, all.bucketsAll);
  assert.equal(replyMultiStyle(all, null, 0), all, 'no reply unit: as is');
});

test('G12 an emoji held at the person\'s rate by persona data: a `remove` formula without label is cut at the line\'s edge, never named', () => {
  const { formulaRegex, rateOf } = require('../../scripts/pipeline/persona/formulas');
  const { repetitionCheck } = require('../../src/post/repetition');
  const { hintedFormulas } = require('../../src/persona/composer');
  const skull = String.fromCodePoint(0x1f480);
  const f = { id: 'emoji-crane', kind: /** @type {const} */ ('formula'), pattern: `(?:${skull})+`, mode: /** @type {const} */ ('remove') };
  const regex = formulaRegex(f, 'camille|alex');
  // the person's rate: 1 message in 2,000 (TRAIN, as step 15 measures it)
  const texts = [...Array.from({ length: 1999 }, (_, i) => `message banal ${i}`), `trop fort ${skull}`];
  const rate = rateOf(regex, texts);
  close(rate, 1 / 2000);
  /** @type {import('../../src/types').LexiconTic} */
  const tic = { id: f.id, regex, ratePerMsg: rate, kind: 'formula', mode: 'remove' };
  const lexicon = { personId: 'camille', terms: [], tics: [tic] };
  const own = Array.from({ length: 60 }, (_, i) => `autre phrase ${i}`);
  const r = repetitionCheck([`ah ouais trop fort ${skull}${skull}`], { ownOutputs: own, lexicon });
  assert.equal(r.reject, undefined);
  assert.equal(r.ticCut, true);
  assert.deepEqual(r.lines, ['ah ouais trop fort']);
  // a formula without a label is never named in the « évite » hint, even under pressure
  assert.deepEqual(hintedFormulas([tic], new Map([[f.id, 9]]), null, { regen: true }), []);
});

/** @param {[string, number][]} forms */
const table = (forms) => ({
  total: forms.reduce((s, [, n]) => s + n, 0),
  byCtx: {},
  forms: forms.map(([text, n]) => ({ key: text, text, w: n, n, ctx: {} })),
});

test('G12 drawWiderShortForms: generic reactions written ≥ 2 times, none already tried, never one written once; drawShortForms as before', () => {
  const t = table([['mdr', 9], ['wesh', 7], ['ah bon', 3], ['ouais bof', 2], ['quoiii', 2], ['pfff', 1]]);
  const u = () => { const r = makeRng('g12|draw'); return () => r.u(); };
  // the habitual draw is unchanged: the forms written ≥ 5 times only
  const first = drawShortForms(t, 'statement', u());
  assert.deepEqual([...first].sort(), ['mdr', 'wesh']);
  const wider = drawWiderShortForms(t, 'statement', u(), new Set(first));
  // G12 review: generic reactions only (commitFree), whatever the claim — « ouais bof » (an agreement) is not one
  assert.deepEqual([...wider].sort(), ['ah bon', 'quoiii']);
  assert.ok(!wider.includes('pfff'), 'a form written once is tied to its moment');
  assert.ok(wider.every(commitFree));
  // k distinct forms at most; empty table / nothing left → []
  assert.equal(drawWiderShortForms(t, 'statement', u(), new Set(), 2).length, 2);
  assert.equal(drawWiderShortForms(t, 'statement', u(), new Set(), SHORT_TRIES).length, 4);
  assert.deepEqual(drawWiderShortForms(null, 'statement', u(), new Set()), []);
  assert.deepEqual(drawWiderShortForms(t, 'statement', u(), new Set(['mdr', 'wesh', 'ah bon', 'quoiii'])), []);
});

test('G12 review drawWiderShortForms: a form written a few times tied to its moment (a mention, a name, a link, an availability) is never drawn', () => {
  // fictional forms: what the pools of forms written 2 to 4 times hold besides the generic reactions
  const t = table([
    ['ok', 9], ['@Camille', 4], ['Camille !?', 3], ['Alex...', 3], ['serveur-exemple.example.org', 2], ["j'arrive", 2],
    ['FAIS LE', 2], ['merci', 2], ['oh ?', 2], ['ptdrrr', 2], ['AAAAAH', 2],
  ]);
  const u = makeRng('g12-review|moment');
  const wider = drawWiderShortForms(t, 'statement', () => u.u(), new Set(['ok']), 20);
  assert.deepEqual([...wider].sort(), ['AAAAAH', 'oh ?', 'ptdrrr']);
});

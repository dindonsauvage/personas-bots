'use strict';
/**
 * G7 formula quota (post/repetition.js, `mode` tics of pipeline step 15) and the invented-date reject of the post
 * pipeline. Synthetic formulas and names only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { repetitionCheck, formulasAtQuota, formulaAllowance, FORMULA_WINDOW } = require('../../src/post/repetition');
const P = require('../../src/post/pipeline');
const { fixtures, makeCtx } = require('../fixtures/post');

/** @typedef {import('../../src/types').Lexicon} Lexicon */
/** @typedef {import('../../src/types').LexiconTic} LexiconTic */

const W = "A-Za-z0-9\\u00C0-\\u024F'\\u2019";
/** @param {Partial<LexiconTic> & { id: string, regex: string, ratePerMsg: number }} t @returns {LexiconTic} */
const tic = (t) => ({ mode: 'reject', ...t });
/** @param {LexiconTic[]} tics @returns {Lexicon} */
const lex = (tics, extra = {}) => ({ personId: 'exemple', terms: [], tics, ...extra });
const legend = tic({ id: 'legende', regex: `^\\s*(?:@?(?:camille|alex))\\s+qui(?![${W}])`, ratePerMsg: 0.003, label: '« Prénom qui… »' });
const opener = tic({ id: 'zut-ouverture', regex: `^\\s*(?:zut)(?![${W}])`, ratePerMsg: 0.03, label: '« zut » en début de message' });
const laugh = tic({ id: 'hihi', regex: `(?<![${W}])(?:h+i+(?:h+i+)+)(?![${W}])`, ratePerMsg: 0.02, mode: 'remove', label: '« hihi »' });
/** @param {number} n */
const filler = (n) => Array.from({ length: n }, (_, i) => `une phrase banale numero ${i}`);

test('formulaAllowance: floor(1.5 × rate × n), no minimum of one', () => {
  assert.equal(formulaAllowance(0.003, 1), 0);
  assert.equal(formulaAllowance(0.003, 222), 0);
  assert.equal(formulaAllowance(0.003, 223), 1);
  assert.equal(formulaAllowance(0.02, 100), 3);
  assert.equal(formulaAllowance(0, 500), 0);
  assert.equal(formulaAllowance(Number.NaN, 500), 0);
});

test('a reject formula over its quota rejects the candidate (tic-quota): a rare formula stays rare', () => {
  const lexicon = lex([legend]);
  // cold start: 1.5 × 0.3 % × 1 → 0 allowed (the mined tics' 40-output window allowed one per 40, 8 × the rate)
  const r = repetitionCheck(['Camille qui découvre la vie'], { ownOutputs: [], lexicon });
  assert.equal(r.reject, 'tic-quota');
  assert.equal(r.ticId, 'legende');
  // the whole known history counts: after 300 outputs without it, one is allowed (1.5 × 0.003 × 301 = 1.35)
  assert.equal(repetitionCheck(['Camille qui découvre la vie'], { ownOutputs: filler(300), lexicon }).reject, undefined);
  // … but a use 260 outputs ago still counts (outside any 40-output window)
  const used = ['@Alex qui dort', ...filler(299)];
  assert.equal(repetitionCheck(['Camille qui découvre la vie'], { ownOutputs: used, lexicon }).reject, 'tic-quota');
  // a candidate without the formula is untouched
  assert.equal(repetitionCheck(['rien à voir'], { ownOutputs: [], lexicon }).reject, undefined);
});

test('G7 review: a 0.3/100 formula is rejected at its FIRST use within a 40-output history (rates below 1/40 hold)', () => {
  const lexicon = lex([legend]);
  // every history length a 40-output window could show: 1.5 × 0.003 × (n + 1) < 1 → nothing allowed, not even one
  for (const n of [0, 1, 10, 39, 40]) {
    const r = repetitionCheck(['Camille qui découvre la vie'], { ownOutputs: filler(n), lexicon });
    assert.equal(r.reject, 'tic-quota', `history of ${n}`);
    assert.equal(r.ticId, 'legende');
  }
  // the mined-tic rule (no mode) would have let this first use through: one per 40-output window, 8 × the rate
  const { mode, ...minedLike } = legend;
  assert.equal(mode, 'reject');
  assert.equal(repetitionCheck(['Camille qui découvre la vie'], { ownOutputs: filler(40), lexicon: lex([minedLike]) }).reject, undefined);
  // the same through the whole post pipeline (step 5): rejected, the formula id in the meta, never sent
  const ctx = makeCtx({ lexicon, ownOutputs: filler(40), recentTexts: ['salut', 'ça va'] });
  const c = P.runCandidate('Camille qui découvre la vie', ctx);
  assert.equal(c.reject, 'tic-quota');
  assert.ok(c.flags.includes('tic:legende'));
  // first use allowed only once the history reaches 222 outputs (1.5 × 0.003 × 223 = 1.0035)
  assert.equal(repetitionCheck(['Camille qui découvre la vie'], { ownOutputs: filler(221), lexicon }).reject, 'tic-quota');
  assert.equal(repetitionCheck(['Camille qui découvre la vie'], { ownOutputs: filler(222), lexicon }).reject, undefined);
  // formulasAtQuota (the composer's hint and shot filter) agrees at every one of these lengths
  for (const n of [0, 40, 221]) assert.deepEqual(formulasAtQuota(filler(n), lexicon).map((t) => t.id), ['legende']);
  assert.deepEqual(formulasAtQuota(filler(222), lexicon), []);
});

test('the window is the last 500 own outputs; sent tags are mapped back', () => {
  const lexicon = lex([opener]);
  // 3 % × 1.5 × (N + 1): N = 22 → 1 allowed
  assert.equal(repetitionCheck(['zut alors'], { ownOutputs: filler(22), lexicon }).reject, undefined);
  assert.equal(repetitionCheck(['zut alors'], { ownOutputs: filler(21), lexicon }).reject, 'tic-quota');
  // 500 outputs with 22 uses: 1.5 × 0.03 × 501 = 22.5 → 22 allowed → the 23rd is over
  const busy = Array.from({ length: FORMULA_WINDOW }, (_, i) => (i % 22 === 0 && i < 22 * 22 ? `zut ${i}` : `phrase ${i}`));
  assert.equal(busy.filter((o) => o.startsWith('zut')).length, 22);
  assert.equal(repetitionCheck(['zut alors'], { ownOutputs: busy, lexicon }).reject, 'tic-quota');
  // older than 500 outputs: forgotten
  assert.equal(repetitionCheck(['zut alors'], { ownOutputs: ['zut', ...filler(FORMULA_WINDOW)], lexicon }).reject, undefined);
  // an opener only counts at the start of a message
  assert.equal(repetitionCheck(['bon zut alors'], { ownOutputs: [], lexicon }).reject, undefined);
  // a 2-line candidate with the formula twice needs room for two
  assert.equal(repetitionCheck(['zut', 'zut encore'], { ownOutputs: filler(30), lexicon }).reject, 'tic-quota');
  assert.equal(repetitionCheck(['zut', 'zut encore'], { ownOutputs: filler(50), lexicon }).reject, undefined);
});

test('a remove formula over quota is cut when pure, else the candidate is rejected; mined tics keep their rule', () => {
  const lexicon = lex([laugh]);
  const pure = repetitionCheck(['hihi trop bien'], { ownOutputs: [], lexicon });
  assert.equal(pure.reject, undefined);
  assert.deepEqual(pure.lines, ['trop bien']);
  assert.equal(repetitionCheck(['il fait hihi comme un con'], { ownOutputs: [], lexicon }).reject, 'tic-quota');
  // under quota: kept
  assert.deepEqual(repetitionCheck(['hihi trop bien'], { ownOutputs: filler(40), lexicon }).lines, ['hihi trop bien']);
  // a formula alone that is cut leaves nothing: tic-only
  assert.equal(repetitionCheck(['hihi'], { ownOutputs: [], lexicon }).reject, 'tic-only');
  // the fixtures' mined tics (no mode): still the 40-output window with one always allowed
  const mined = fixtures().lexicon;
  assert.ok(mined.tics.every((t) => !t.mode));
  const first = repetitionCheck(['zinzin ce truc'], { ownOutputs: [], lexicon: mined });
  assert.equal(first.reject, undefined);
  assert.deepEqual(first.lines, ['zinzin ce truc']);
});

test('G7 review: a tic cut from the start of a line hands the drawn case on to the next word (lowercase starts held)', () => {
  const { removePureTic } = require('../../src/post/repetition');
  const re = /(?<![A-Za-z])(?:hihi|mdr|ptdr)(?![A-Za-z])/gi;
  assert.deepEqual(removePureTic(['Hihi trop bien'], re), ['Trop bien'], 'capitalized by the casing draw: stays capitalized');
  assert.deepEqual(removePureTic(['hihi Trop bien'], re), ['trop bien'], 'lowercase draw: stays lowercase');
  assert.deepEqual(removePureTic(['PTDR trop bien'], re), ['trop bien'], 'an ALLCAPS laugh was not drawn: nothing handed on');
  assert.deepEqual(removePureTic(['Mdr OK'], re), ['OK'], 'an ALLCAPS next word stays');
  assert.deepEqual(removePureTic(['Mdr :pepe: ouais'], re), [':pepe: ouais'], 'an emote start is left alone');
  assert.deepEqual(removePureTic(['trop bien hihi'], re), ['trop bien'], 'a cut at the end changes nothing');
  // through the formula quota (remove mode)
  const lexicon = lex([laugh]);
  assert.deepEqual(repetitionCheck(['Hihi trop bien'], { ownOutputs: [], lexicon }).lines, ['Trop bien']);
});

test('formulasAtQuota: the formulas one more use of which would break the quota (mined tics never)', () => {
  const mined = { id: 'frr', regex: `(?<![${W}])frr(?![${W}])`, ratePerMsg: 0.1 };
  const lexicon = lex([mined, legend, opener, laugh]);
  assert.deepEqual(formulasAtQuota([], lexicon).map((t) => t.id), ['legende', 'zut-ouverture', 'hihi']);
  assert.deepEqual(formulasAtQuota(filler(40), lexicon).map((t) => t.id), ['legende'], 'zut: 1.5 × 0.03 × 41 = 1.8; hihi: 1.2');
  assert.deepEqual(formulasAtQuota(['zut', ...filler(39)], lexicon).map((t) => t.id), ['legende', 'zut-ouverture']);
  assert.deepEqual(formulasAtQuota(filler(5), null), []);
});

test('pipeline: tic-quota and invented-date are reject reasons with their regeneration cues', async () => {
  const lexicon = lex([legend], { dates: { year: 0.003, clock: 0.01 } });
  const ctx = makeCtx({ lexicon, ownOutputs: ['en 2016 déjà', 'rien', 'rien encore'], recentTexts: ['salut', 'ça va'] });
  assert.equal(P.runCandidate('Camille qui découvre la vie', ctx).reject, 'tic-quota');
  assert.equal(P.runCandidate('en 2012 c’était mieux', ctx).reject, 'invented-date');
  // the year is in the recent messages: not invented
  assert.equal(P.runCandidate('en 2012 c’était mieux', { ...ctx, recentTexts: ['t’étais où en 2012 ?'] }).reject, null);
  // no step-15 rates in the lexicon: no date check
  assert.equal(P.runCandidate('en 2012 c’était mieux', { ...ctx, lexicon: lex([]) }).reject, null);
  const r = await P.postProcess(['Camille qui découvre la vie', 'en 2012 c’était mieux'], ctx);
  assert.equal(r.kind, 'regenerate');
  // G7 repair 1: the reply rejected for the formula is quoted and asked again without it (the other reasons first)
  if (r.kind === 'regenerate') {
    assert.equal(r.cueSuffix, ' Sans date ni heure précise. Ta réponse « camille qui découvre la vie » ne va pas : réécris-la autrement, sans « Prénom qui… ».');
  }
  assert.deepEqual(r.meta.candidates.map((c) => c.reject), ['tic-quota', 'invented-date']);
  assert.ok(r.meta.candidates[0].flags.includes('tic:legende'), 'the formula id (data, no text) is in the meta');
  assert.ok(!JSON.stringify(r.meta).includes('découvre'), 'the quote is in the cue only, never in the meta');
  assert.equal(P.buildRegenCue(['tic-quota'], ['« a »', '« b »', '« a »', '« c »', '« d »']), ' Sans tes formules habituelles (« a », « b », « c »).');
  assert.equal(P.buildRegenCue(['tic-quota']), ' Sans tes formules habituelles.');
  assert.equal(P.buildRegenCue(['tic-quota'], ['« a »'], [], 'bon / a voilà'), ' Ta réponse « bon / a voilà » ne va pas : réécris-la autrement, sans « a ».');
  assert.equal(P.buildRegenCue(['tic-quota'], [], [], 'bon'), ' Sans tes formules habituelles.', 'no label: no quote');
  assert.equal(P.buildRegenCue(['tic-quota', 'long'], ['« a »'], [], 'a b'), ' Plus court. Ta réponse « a b » ne va pas : réécris-la autrement, sans « a ».');
});

test('G7 DEV check n° 2: a 2-message reply with two invented times is rejected, and on the regeneration the line in excess is cut', async () => {
  const { makePlan } = require('../fixtures/post');
  const lexicon = lex([], { dates: { year: 0.004, clock: 0.0133 } });
  const ctx = makeCtx({ lexicon, plan: makePlan({ parts: 2, bucket: 'M' }), ownOutputs: filler(15), recentTexts: ['salut', 'ça va'] });
  const raw = 'on se capte à 21h\nsinon demain 14h30';
  const first = P.runCandidate(raw, ctx);
  assert.equal(first.lines.length, 2, 'two messages, as the plan asks');
  assert.equal(first.reject, 'invented-date');
  const regen = P.runCandidate(raw, { ...ctx, isRegen: true });
  assert.equal(regen.reject, null);
  assert.equal(regen.lines.length, 1);
  assert.match(regen.lines[0], /21h/);
  assert.ok(regen.flags.includes('date-cut'));
  // through postProcess on the regeneration: spoken, one message, the flag in the meta (no text there)
  const r = await P.postProcess([raw], { ...ctx, isRegen: true });
  assert.equal(r.kind, 'speak');
  if (r.kind === 'speak') assert.equal(r.parts.length, 1);
  assert.ok(r.meta.candidates[0].flags.includes('date-cut'));
  // one message (the plan asks for one): the two times sit on one line, one use, allowed
  assert.equal(P.runCandidate(raw, { ...ctx, plan: makePlan() }).reject, null);
});

test('G7 repair 1: every formula over quota is named — the rejection lists them all, the regeneration cue quotes the reply and names them', async () => {
  const word = tic({ id: 'zinzin-mot', regex: `(?<![${W}])zinzin(?![${W}])`, ratePerMsg: 0.001, label: '« zinzin »' });
  const lexicon = lex([laugh, opener, word]);
  const r = repetitionCheck(['zut il est zinzin'], { ownOutputs: [], lexicon });
  assert.deepEqual([r.reject, r.ticId, r.ticIds], ['tic-quota', 'zut-ouverture', ['zut-ouverture', 'zinzin-mot']]);
  // one formula only: as before
  assert.deepEqual(repetitionCheck(['zut alors'], { ownOutputs: [], lexicon }).ticIds, ['zut-ouverture']);
  // a removable one is still cut, not named
  assert.equal(repetitionCheck(['hihi trop bien'], { ownOutputs: [], lexicon }).reject, undefined);
  const res = await P.postProcess(['zut il est zinzin'], makeCtx({ lexicon, ownOutputs: [] }));
  assert.ok(res.meta.candidates[0].flags.includes('tic:zut-ouverture') && res.meta.candidates[0].flags.includes('tic:zinzin-mot'));
  assert.match(res.kind === 'regenerate' ? res.cueSuffix : '', /ne va pas : réécris-la autrement, sans « zut » en début de message, « zinzin »\.$/);
});

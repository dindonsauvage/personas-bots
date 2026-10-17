'use strict';
/**
 * G9 repair 1 (generic, every persona): the motif quota counts what the eval measure counts at its sample size; the
 * question balance counts a question with or without its « ? » and stays within 1.5 × the ctxType's share; a mined
 * interjection the person writes at a message's edge is made up to its real rate; the over-used first words and the
 * person's question openers are named in the first call's hint. Synthetic data only (persona "exemple", fictional names).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../../src/post/motifs');
const T = require('../../src/post/tics');
const F = require('../../src/post/forms');
const { makeRng } = require('../../src/core/rng');

/** @typedef {import('../../src/types').LexiconTic} LexiconTic */
const W = "A-Za-z0-9\\u00C0-\\u024F'\\u2019";

test('G9 repair 1 motifs: the window\'s motif replies as the eval counts them (a new recurring pair brings its 3 replies)', () => {
  const sets = [new Set(['la loose']), new Set(['la loose', 'x y']), new Set(['la loose']), new Set(['x y']), new Set(['a b'])];
  // « la loose » in 3 sets: 3 motif replies; « x y » in 2: none
  assert.deepEqual([...M.motifCount(sets).recurringPairs], ['la loose']);
  assert.equal(M.motifCount(sets).motifReplies, 3);
  assert.equal(M.motifCount([...sets, new Set(['x y'])]).motifReplies, 5, 'a second recurring pair adds its own replies');
  // the allowance: floor(2 × rate × 25); no rate, no quota
  assert.deepEqual([M.motifAllowance(0), M.motifAllowance(0.02), M.motifAllowance(0.06), M.motifAllowance(null)], [0, 1, 3, Infinity]);
  assert.equal(M.MOTIF_WINDOW, 25);
  assert.equal(M.MOTIF_K, 3);
});

test('G9 repair 1 motif quota: only the last 24 replies count, and a candidate joining a recurring pair costs one reply', () => {
  const filler = (/** @type {number} */ n) => Array.from({ length: n }, (_, i) => `mot${i} autre${i} chose${i}`);
  // the pair twice, then 24 other replies: out of the window, free again
  const old = ['franchement la loose totale', 'encore la loose ce soir', ...filler(24)];
  assert.equal(M.motifQuota(['la loose sérieux'], { ownOutputs: old, ownReplyParts: null, rate: 0, context: [] }).reject, false);
  // the same pair twice within the window: the third reply would make 3 motif replies — over 0 (rate 0), over 1 (0.02)
  const near = [...filler(10), 'franchement la loose totale', 'encore la loose ce soir', ...filler(5)];
  const ctx = { ownOutputs: near, ownReplyParts: null, rate: 0.02, context: [] };
  assert.equal(M.motifQuota(['la loose sérieux'], ctx).reject, true);
  // a rate of 0.06 allows 3: one recurring pair, not a fourth reply joining it
  const three = [...near, 'la loose encore une fois'];
  assert.equal(M.motifQuota(['la loose sérieux'], { ...ctx, rate: 0.06 }).reject, false);
  assert.equal(M.motifQuota(['la loose sérieux'], { ...ctx, ownOutputs: three, rate: 0.06 }).reject, true);
  // the hint: the pairs in 2 of the window's replies, the most repeated then the most recent first
  const both = [...filler(5), 'on y va ce soir', 'la loose totale', 'on y va demain', 'la loose encore'];
  assert.deepEqual(M.motifsAtQuota({ ownOutputs: both, ownReplyParts: null, rate: 0, context: [] }), ['la loose', 'on y', 'y va']);
});

test('G9 repair 1 motif rate: the mean motif share of samples of 25 replies (the eval measure)', () => {
  // a pet pair in one reply of 10: a sample of 25 holds 2.5 on average, ≥ 3 a good part of the time
  const pet = Array.from({ length: 400 }, (_, i) => [i % 10 === 0 ? `c’est la loose mot${i}` : `mot${i} autre${i}`]);
  const r = /** @type {number} */ (M.motifRate(pet));
  // the same measure by hand
  const rng = makeRng('check');
  let sum = 0;
  for (let d = 0; d < 2000; d++) {
    const idx = new Set();
    while (idx.size < 25) idx.add(Math.floor(rng.u() * pet.length));
    sum += M.motifCount([...idx].map((i) => M.motifPairs(pet[i]))).motifReplies / 25;
  }
  assert.ok(Math.abs(r - sum / 2000) < 0.02, `${r} vs ${sum / 2000}`);
  assert.ok(r > 0.05 && r < 0.1, String(r));
});

test('G9 repair 1 questions: a question counts with or without its « ? », the balance stays within 1.5 × the share', () => {
  assert.equal(F.replyStyleOf(['pourquoi tu dis ça'])?.question, true);
  assert.equal(F.replyStyleOf(['t’as vu ça ?'])?.question, true);
  assert.equal(F.replyStyleOf(['je dis ça'])?.question, false);
  // a deficit of questions: the laugh's cap is 2 × rate + 0.2, the question's 1.5 × rate
  assert.ok(Math.abs(F.balancedRate(0.1, 0.1, 30, 0) - 0.4) < 1e-9);
  assert.ok(Math.abs(F.balancedRate(0.1, 0.1, 30, 0, F.QUESTION_BALANCE_RATIO) - 0.15) < 1e-9);
  // in balancePlanForms: 200 plans after 30 replies without a question ask at most ~15 %
  let asked = 0;
  for (let i = 0; i < 400; i++) {
    const rng = makeRng(`q${i}`);
    const plan = /** @type {any} */ ({ ctxType: 'statement', bucket: 'S', parts: 1, laugh: false, gifOk: false, noCommit: false, question: rng.fork('d').u() < 0.1 });
    const out = F.balancePlanForms(plan, { question: { rate: 0.1, target: 0.1 }, history: { n: 30, laugh: 0, emoji: 0, question: 0 }, rng });
    if (out.plan.question) asked++;
  }
  assert.ok(asked / 400 > 0.1 && asked / 400 < 0.2, String(asked / 400));
});

test('G9 repair 1 laughs and emojis: a whole one behind the person\'s share is drawn at ≥ 0.5, not left at 2 × rate + 0.2', () => {
  // 30 replies without a laugh for 5 % due (1.5): behind by a whole one
  assert.ok(Math.abs(F.balancedRate(0.05, 0.05, 30, 0) - 0.3) < 1e-9, 'the old cap');
  assert.ok(Math.abs(F.balancedRate(0.05, 0.05, 30, 0, null, F.CATCH_UP_P) - 0.5) < 1e-9);
  // not a whole one behind (0.5 due): the systematic sample as before
  assert.ok(Math.abs(F.balancedRate(0.05, 0.05, 10, 0, null, F.CATCH_UP_P) - F.balancedRate(0.05, 0.05, 10, 0)) < 1e-9);
  // a ctxType where the person never laughs stays at 0
  assert.equal(F.balancedRate(0, 0.05, 30, 0, null, F.CATCH_UP_P), 0);
  // in balancePlanForms: the laugh after 30 replies without one
  let drawn = 0;
  for (let i = 0; i < 400; i++) {
    const rng = makeRng(`l${i}`);
    const plan = /** @type {any} */ ({ ctxType: 'statement', bucket: 'S', parts: 1, laugh: rng.fork('d').u() < 0.05, gifOk: false, noCommit: false });
    if (F.balancePlanForms(plan, { laugh: { rate: 0.05, target: 0.05 }, history: { n: 30, laugh: 0, emoji: 0 }, rng }).plan.laugh) drawn++;
  }
  assert.ok(drawn / 400 > 0.42 && drawn / 400 < 0.58, String(drawn / 400));
});

test('G9 repair 1 mined interjections: an edge interjection of the person is insertable at its whole rate, a word of a sentence is not', () => {
  const bah = /** @type {LexiconTic} */ ({ id: 'bah', regex: `(?<![${W}])bah(?![${W}])`, ratePerMsg: 0.05 });
  const word = /** @type {LexiconTic} */ ({ id: 'objection', regex: `(?<![${W}])objection(?![${W}])`, ratePerMsg: 0.05 });
  const alone = /** @type {LexiconTic} */ ({ id: 'euh', regex: `(?<![${W}])euh+(?![${W}])`, ratePerMsg: 0.05 });
  const lines = [
    ...Array.from({ length: 12 }, (_, i) => `bah ouais ${i}`),
    ...Array.from({ length: 2 }, (_, i) => `je sais bah pas ${i}`),
    ...Array.from({ length: 12 }, (_, i) => `je dis objection votre honneur ${i}`),
    ...Array.from({ length: 12 }, () => 'euh'),
    ...Array.from({ length: 3 }, (_, i) => `euh je sais pas ${i}`),
  ];
  const ins = T.insertableTics({ personId: 'exemple', terms: [], tics: [bah, word, alone] }, lines);
  assert.deepEqual(ins.map((t) => [t.id, t.form, t.at, t.formula]), [['bah', 'bah', 'start', false]]);
  assert.deepEqual(T.minedInterjection(/(?<![a-z])bah(?![a-z])/gi, lines.slice(0, 5)), null, 'too few uses');
  // up to its whole real rate: 5 % of 40 outputs = 2 due, none written → added
  const own = Array.from({ length: 40 }, (_, i) => `phrase banale ${i}`);
  const r = T.insertTic(['on y va ce soir'], { tics: ins, ownOutputs: own, personaKey: 'exemple' });
  assert.deepEqual([r.added, r.lines], ['bah', ['bah on y va ce soir']]);
  // at its rate already: nothing more
  const done = own.map((o, i) => (i % 20 === 0 ? `bah ${o}` : o));
  assert.equal(T.insertTic(['on y va ce soir'], { tics: ins, ownOutputs: done, personaKey: 'exemple' }).added, null);
  assert.equal(T.MINED_INSERT_SHARE, 1);
  assert.equal(T.INSERT_SHARE, 0.5, 'the formulas stay at half their rate');
});

test('G9 repair 1 openers at quota: the top-3 words one more message would push over 1.5 × the person\'s share, as written', () => {
  const top3 = { 10: 0.3, 15: 0.25, 20: 0.22, 30: 0.2, 40: 0.18 };
  const varied = Array.from({ length: 14 }, (_, i) => `mot${i} et la suite`);
  // the persona opened 6 of its 20 messages with « C'est »: 0.4 already, more would break the rule
  const own = [...varied, ...Array.from({ length: 6 }, (_, i) => `C’est la phrase ${i}`)];
  assert.deepEqual(T.openersAtQuota(own, { top3 }), ['c’est']);
  // a varied history: nothing
  assert.deepEqual(T.openersAtQuota(varied, { top3 }), []);
  // short history (below the smallest measured window): nothing
  assert.deepEqual(T.openersAtQuota(own.slice(-5), { top3 }), []);
  // without the person's shares: nothing
  assert.deepEqual(T.openersAtQuota(own, { top3: null }), []);
  // the first-word quota: a word used twice already, over 2 × the person's share of it (2 % of 18: 1 allowed)
  const twice = [...varied, 'Grave la phrase', 'grave pas mal', 'Grave une autre'];
  assert.deepEqual(T.openersAtQuota(twice, { top3: null, shares: { grave: 0.02 } }), ['grave']);
  assert.deepEqual(T.openersAtQuota(twice, { top3: null, shares: { grave: 0.15 } }), [], 'within 2 × a 15 % share');
  assert.deepEqual(T.openersAtQuota(twice.slice(0, -1).concat(['autre chose ici']), { top3: null, shares: {} }).length, 1, 'twice is enough');
  assert.deepEqual(T.openersAtQuota([...varied, 'grave une fois'], { top3: null, shares: {} }), [], 'once is not');
});

test('G9 repair 1 formula drop: the sentence holding a formula over quota goes before its message', () => {
  const { repetitionCheck } = require('../../src/post/repetition');
  /** @type {LexiconTic} */
  const ZUT = { id: 'zut-ouverture', kind: 'opener', mode: 'reject', ratePerMsg: 0.001, regex: `^\\s*(?:zut)(?![${W}])`, label: '« zut »' };
  const ctx = { lexicon: { personId: 'exemple', terms: [], tics: [ZUT] }, ownOutputs: [] };
  const r = repetitionCheck(['on y va ce soir', 'zut alors. c’est ouf ce truc'], ctx);
  assert.deepEqual([r.reject, r.lines, r.sentenceCut, r.formulaLineCuts], [undefined, ['on y va ce soir', 'c’est ouf ce truc'], true, ['zut-ouverture']]);
  // a message that is one sentence still goes whole
  const one = repetitionCheck(['on y va ce soir', 'zut alors'], ctx);
  assert.deepEqual([one.reject, one.lines, one.sentenceCut], [undefined, ['on y va ce soir'], undefined]);
});

test('G9 repair 1 question openers: the opener formulas the person writes with a « ? » ≥ 30 % of the time', () => {
  /** @type {LexiconTic[]} */
  const tics = [
    { id: 'tas-ouverture', kind: 'opener', mode: 'reject', ratePerMsg: 0.01, regex: `^\\s*t['’]as(?![${W}])`, label: '« t’as »' },
    { id: 'je-ouverture', kind: 'opener', mode: 'reject', ratePerMsg: 0.05, regex: `^\\s*je(?![${W}])`, label: '« je »' },
    { id: 'zut', kind: 'word', mode: 'reject', ratePerMsg: 0.01, regex: `(?<![${W}])zut(?![${W}])`, label: '« zut »' },
  ];
  const lines = [
    ...Array.from({ length: 6 }, (_, i) => `t’as vu ${i} ?`), ...Array.from({ length: 6 }, (_, i) => `t’as raison ${i}`),
    ...Array.from({ length: 20 }, (_, i) => `je pense ${i}`), 'je sais pas ?', ...Array.from({ length: 12 }, () => 'zut ?'),
  ];
  assert.deepEqual(T.questionOpeners({ personId: 'exemple', terms: [], tics }, lines), ['tas-ouverture']);
});

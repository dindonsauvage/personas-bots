'use strict';
/**
 * G8 review (independent check of the G8 fixes A and B): the issues found and fixed — the echo budget's cold start (a
 * prior), a long regeneration kept rather than a silence, an emoji left in front by an opener cut, "?!" typing, a first
 * name read as an infinitive opener ({INF}). Synthetic data only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../../src/post/echo');
const P = require('../../src/post/pipeline');
const { idiolect } = require('../../src/post/idiolect');
const F = require('../../scripts/pipeline/persona/formulas');
const { makeRng } = require('../../src/core/rng');
const { makeCtx, makePlan, fixtures } = require('../fixtures/post');

test('G8 review echo prior: a cold budget lets a light echo through, never a whole one; the long-run share stays bounded', () => {
  const last = 'qui veut une pizza ce soir chez Alex ?';
  const cold = { realShare: 0.05, ledger: { n: 0, sum: 0 } };
  // one word of the message answered among five content words (0.2): within (0.3 × 10 + 1.3) × 0.05 = 0.215
  const light = E.echoBudget(['bof la pizza froide ca me tente moyen'], last, cold);
  assert.equal(light.reject, false, String(light.share));
  // a reply made of the other's words is still over it, on the first call
  assert.equal(E.echoBudget(['pizza chez Alex'], last, cold).reject, true);
  // a whole echo stays over the budget even on the last call (its slack: 0.215 + 0.5 < 1)
  assert.equal(E.echoBudget(['ah la pizza'], last, { ...cold, lastCall: true }).reject, true);
  // the bound: replies always taking what the budget allows keep the mean within 1.3 × + 0.3 × P / K of the share
  const ledger = { n: 0, sum: 0 };
  for (let k = 0; k < 200; k++) E.recordEcho(ledger, Math.max(0, Math.min(1, E.echoAllowance(ledger, 0.05))));
  assert.ok(ledger.sum / ledger.n <= 0.05 * (1.3 + (0.3 * E.ECHO_PRIOR + 1.3) / 200) + 1e-9, String(ledger.sum / ledger.n));
  assert.ok(ledger.sum / ledger.n > 0.05 * 1.25, 'the budget is used, not wasted');
});

test('G8 review length: rejected on the first call, kept on the regeneration (long-kept) when no boundary cuts it', () => {
  const long = 'franchement je pense que ce truc va finir par marcher un jour ou l autre si on insiste assez longtemps dessus';
  const ctx = makeCtx({ plan: makePlan({ bucket: 'XS' }) });
  const first = P.runCandidate(long, ctx);
  assert.equal(first.reject, 'long');
  const regen = P.runCandidate(long, { ...ctx, isRegen: true });
  assert.equal(regen.reject, null);
  assert.ok(regen.flags.includes('long-kept'));
  // a sentence boundary still cuts on the regeneration (no flag kept then)
  const cut = P.runCandidate('ah ouais. franchement je pense que ce truc va finir par marcher un jour ou l autre', { ...ctx, isRegen: true });
  assert.equal(cut.reject, null);
  assert.ok(cut.flags.includes('long-cut') && !cut.flags.includes('long-kept'), cut.flags.join(','));
});

test('G8 review: an over-used opener cut by the diversity rule never leaves an emoji in front of the line', () => {
  const top3 = { 20: 0.2, 30: 0.15, 40: 0.15 };
  const own = [...Array.from({ length: 8 }, (_, i) => `franchement non ${i}`), ...Array.from({ length: 14 }, (_, i) => `mot${i} chose`)];
  const realRates = /** @type {any} */ ({ n: 1, emoteOnly: 0, gif: 0, byCtx: {}, short: new Map(), openerTop3: top3 });
  const c = P.runCandidate('franchement 💀 je vois pas', makeCtx({ ownOutputs: own, realRates }));
  assert.equal(c.reject, null);
  assert.ok(c.flags.includes('opener-div-cut'), c.flags.join(','));
  assert.ok(c.lines.every((l) => !/^\s*(?:😂|💀)/u.test(l)), JSON.stringify(c.lines.map((l) => l.length)));
  assert.ok(c.lines.some((l) => l.includes('💀')), 'moved, not dropped');
});

test('G8 review idiolect: "?!" and "…!" keep their marks glued; a plain "!" still takes the person\'s space', () => {
  const f = fixtures();
  const stats = { ...f.stats, punct: { ...f.stats.punct, spaceBeforeQ: 1, endQuestionGivenQ: 1 } };
  for (let i = 0; i < 20; i++) {
    const rng = makeRng(`excl-${i}`);
    const [a, b, c, d] = idiolect(['quoi ?!', 'non mais…!', 'trop bien!', 'genre!?'], stats, f.lexicon, rng, { banter: false });
    assert.ok(/\?!$/.test(a) && !/\? !/.test(a), a);
    assert.ok(/…!$/.test(b), b);
    assert.ok(/ !$/.test(c), c);
    assert.ok(!/! \?/.test(d), d);
  }
});

test('G8 review {INF}: a first name of people.json in -er / -ir opening a message is no infinitive', () => {
  const people = { persons: [{ personId: 'gautier', firstName: 'Gautier', aliases: [{ a: 'olivier' }] }, { personId: 'alex', firstName: 'Alex' }] };
  const re = new RegExp(F.formulaRegex({ id: 'inf', kind: 'opener', pattern: '{INF}' }, F.namesSource(people)), 'i');
  for (const s of ["Gautier t'as vu ?", 'olivier viens', 'gautier']) assert.ok(!re.test(s), s);
  for (const s of ['Manger des pâtes', 'dormir un peu', 'Gauter ça']) assert.ok(re.test(s), s);
});

/** The fixture lexicon plus formulas (synthetic). @param {any[]} extra */
const lexiconWith = (extra) => {
  const f = fixtures();
  return { ...f.lexicon, tics: [...f.lexicon.tics, ...extra] };
};

test('G8 review insertTic: a tic is added only when the lines still pass every formula quota (step 5 again)', () => {
  const bahOpener = { id: 'bah-ouverture', regex: String.raw`^\s*(?:bah)(?![A-Za-z])`, ratePerMsg: 0.5, mode: 'reject', kind: 'opener' };
  const bahEcoute = { id: 'bah-ecoute', regex: String.raw`bah\s+[eé]coute`, ratePerMsg: 0, mode: 'reject', kind: 'word' };
  const insertTics = [{ id: 'bah-ouverture', form: 'bah', at: 'start', rate: 0.5, regex: bahOpener.regex, formula: true, when: null }];
  const realRates = /** @type {any} */ ({ n: 1, emoteOnly: 0, gif: 0, byCtx: {}, short: new Map(), insertTics });
  const own = Array.from({ length: 10 }, (_, i) => `mot${i} chose`);
  const ctx = makeCtx({ ownOutputs: own, realRates, lexicon: lexiconWith([bahOpener, bahEcoute]) });
  const ok = P.runCandidate('je sais pas trop', ctx);
  assert.ok(ok.flags.includes('tic-add:bah-ouverture'), ok.flags.join(','));
  assert.match(ok.lines[0], /^bah /i);
  // "bah écoute…" would be a hit of a formula at rate 0: not added (G8 B added it after step 5 had run)
  const no = P.runCandidate('écoute ça mec', ctx);
  assert.equal(no.reject, null);
  assert.ok(!no.flags.some((f) => f.startsWith('tic-add:')), no.flags.join(','));
  assert.ok(!/^bah/i.test(no.lines[0]));
});

test('G8 review openerDiversity: a cut that brings a formula over quota to the front is no clean cut', () => {
  const top3 = { 20: 0.2, 30: 0.15, 40: 0.15 };
  const own = [...Array.from({ length: 8 }, (_, i) => `franchement non ${i}`), ...Array.from({ length: 14 }, (_, i) => `mot${i} chose`)];
  const tas = { id: 'tas-ouverture', regex: String.raw`^\s*(?:t['’ ]?as)(?![A-Za-z])`, ratePerMsg: 0, mode: 'reject', kind: 'opener' };
  const realRates = /** @type {any} */ ({ n: 1, emoteOnly: 0, gif: 0, byCtx: {}, short: new Map(), openerTop3: top3 });
  const ctx = makeCtx({ ownOutputs: own, realRates, lexicon: lexiconWith([tas]) });
  const c = P.runCandidate("franchement t'as vu ça", ctx);
  assert.equal(c.reject, 'opener-div', 'cutting "franchement" would open on a formula at rate 0');
  const regen = P.runCandidate("franchement t'as vu ça", { ...ctx, isRegen: true });
  assert.equal(regen.reject, null);
  assert.ok(regen.flags.includes('opener-div-kept'));
  assert.match(regen.lines[0], /^franchement/i);
  // without the formula the cut is clean
  const clean = P.runCandidate("franchement t'as vu ça", { ...ctx, lexicon: lexiconWith([]) });
  assert.ok(clean.flags.includes('opener-div-cut'), clean.flags.join(','));
});

test('G8 review maxParts: a plan the multi-message balance raised keeps within the messages the claim reserved', () => {
  const raw = 'ouais grave\non y va ce soir\njsp encore';
  const plan = makePlan({ parts: 2, bucket: 'M' });
  const free = P.runCandidate(raw, makeCtx({ plan }));
  assert.equal(free.lines.length, 3, 'parts + 1 tolerated without a reservation');
  const held = P.runCandidate(raw, makeCtx({ plan, maxParts: 2 }));
  assert.ok(held.lines.length <= 2, String(held.lines.length));
  assert.equal(held.reject, null);
});

test('G8 review assistantese: the « ne »-dropped forms are one shared term set (person\'s rate and pipeline quota)', () => {
  const { assistanteseHits, withNeDropped } = require('../../src/post/score');
  const terms = ["n'hésite pas", 'en effet'];
  const all = /** @type {readonly string[]} */ (withNeDropped(terms));
  assert.equal(withNeDropped(terms), all, 'cached per term list');
  assert.equal(assistanteseHits(['hésite pas à demander'], terms), 0);
  assert.equal(assistanteseHits(['hésite pas à demander'], all), 1);
  assert.equal(assistanteseHits(["j'hésite pas trop"], all), 0, 'after an apostrophe it is no assistant phrase');
});

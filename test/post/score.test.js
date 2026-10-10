'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Sc = require('../../src/post/score');
const { CharLmSchema } = require('../../src/data/schemas');
const { makeCharLm } = require('../fixtures/synthetic');
const { fixtures, makePlan } = require('../fixtures/post');
const { readCorpus } = require('../fixtures/post/generate');

/** @typedef {import('../../src/types').CharLm} CharLm */

/** @param {CharLm} lm */
const symbols = (lm) => [...Array.from(lm.vocab), Sc.EOS, Sc.UNK];

test('trainCharLm: §20 format, consistent counts, deterministic and schema-valid', () => {
  const texts = ['jsp mdr', 'mdr jsp', 'c zinzin'];
  const lm = Sc.trainCharLm(texts, { minCharCount: 1 });
  assert.equal(lm.order, 4);
  assert.deepEqual(Sc.trainCharLm(texts, { minCharCount: 1 }), lm);
  assert.equal(CharLmSchema.safeParse(lm).success, true);
  for (const [h, row] of Object.entries(lm.ctx)) {
    assert.ok(Array.from(h).length <= 3);
    assert.equal(lm.total[h], Object.values(row).reduce((a, b) => a + b, 0));
    assert.equal(lm.wb[h], Object.keys(row).length);
  }
  // unigram history: every symbol of the 3 texts + one EOS each
  assert.equal(lm.total[''], texts.reduce((n, t) => n + Array.from(t).length + 1, 0));
  assert.equal(lm.ctx['\u0002\u0002\u0002'].j, 1);
  // rare characters become UNK
  const rare = Sc.trainCharLm(['aaa b', 'aaa'], { minCharCount: 2 });
  assert.equal(rare.vocab, 'a');
  assert.ok(rare.ctx[''][Sc.UNK] >= 2);
});

test('pruning keeps "" and 1-symbol histories and at most maxContexts histories', () => {
  const person = readCorpus().person;
  const full = Sc.trainCharLm(person, { minCharCount: 1 });
  const pruned = Sc.trainCharLm(person, { minCharCount: 1, maxContexts: 100 });
  assert.ok(Object.keys(full.ctx).length > 100);
  const short = Object.keys(full.ctx).filter((h) => Array.from(h).length <= 1);
  assert.equal(Object.keys(pruned.ctx).length, Math.max(100, short.length));
  for (const h of short) assert.ok(pruned.ctx[h]);
});

test('Witten–Bell probabilities sum to 1 over vocab ∪ {EOS, UNK}, with or without lower orders', () => {
  const { personLm } = fixtures();
  for (const h of [[], ['m'], ['m', 'd'], ['\u0002', '\u0002', '\u0002'], ['z', 'i', 'n'], ['§', '§', '§']]) {
    const s = symbols(personLm).reduce((a, c) => a + Sc.charProb(personLm, h, c), 0);
    assert.ok(Math.abs(s - 1) < 1e-9, `${JSON.stringify(h)} → ${s}`);
  }
  // WP0's fixture LM stores only 3-symbol histories: lower orders fall back to the uniform base
  const tiny = makeCharLm();
  const s = symbols(tiny).reduce((a, c) => a + Sc.charProb(tiny, [' ', 'j', 's'], c), 0);
  assert.ok(Math.abs(s - 1) < 1e-9);
  const { logp, n } = Sc.logProb(personLm, '');
  assert.equal(n, 1);
  assert.ok(Number.isFinite(logp) && logp < 0);
  assert.ok(Number.isFinite(Sc.logProb(personLm, '漢字 ☃').logp));
});

test('lmZ: the person’s own style scores above the server style; dev replies average 0', () => {
  const { personLm, serverLm } = fixtures();
  const own = Sc.lmZ(['jsp frr c zinzin mdr'], personLm, serverLm);
  const formal = Sc.lmZ(['Je ne sais pas, je pense que oui.'], personLm, serverLm);
  assert.ok(own > formal + 2, `own ${own} formal ${formal}`);
  const dev = readCorpus().personDev.map((t) => Sc.lmZ([t], personLm, serverLm));
  const mean = dev.reduce((a, b) => a + b, 0) / dev.length;
  assert.ok(Math.abs(mean) < 0.01, `dev mean ${mean}`);
  assert.equal(Sc.lmZ(['Bonjour, comment allez-vous ?'], personLm, serverLm), -5, 'clamped');
  assert.equal(Sc.lmZ(['jsp'], null, serverLm), 0);
  assert.equal(Sc.lmZ(['[gif: chat]'], personLm, serverLm), 0);
});

test('featLL prefers the person’s measured features', () => {
  const { stats } = fixtures();
  const plan = makePlan({ bucket: 'S', parts: 1 });
  const typical = Sc.featLL(['jsp ce que tu racontes mdr'], stats, plan);
  const atypical = Sc.featLL(['Je ne sais pas du tout ce que tu racontes. 😂😂😂', 'Vraiment.', 'Bref.'], stats, plan);
  assert.ok(typical > atypical + 3, `typical ${typical} atypical ${atypical}`);
  // without a plan the bucket probability comes from the word quantiles
  assert.ok(Number.isFinite(Sc.featLL(['ouais'], stats, null)));
});

test('A7.7: a GIF-only candidate scores log(max(rates.gif, 0.005)), except in a media or banter context', () => {
  const { stats } = fixtures();
  const gif = ['[gif: chat]'];
  assert.equal(stats.rates.gif, 0.02);
  assert.equal(Sc.featLL(gif, stats, makePlan({ ctxType: 'statement' })), Math.log(0.02));
  assert.equal(Sc.featLL(gif, stats, makePlan({ ctxType: 'question_to_me' })), Math.log(0.02));
  assert.equal(Sc.featLL(gif, stats, null), Math.log(0.02));
  assert.equal(Sc.featLL(gif, stats, makePlan({ ctxType: 'media' })), 0);
  assert.equal(Sc.featLL(gif, stats, makePlan({ ctxType: 'banter' })), 0);
  assert.equal(Sc.featLL(gif, { ...stats, rates: { ...stats.rates, gif: 0 } }, makePlan()), Math.log(Sc.GIF_RATE_FLOOR));
  // the GIF-only S is no longer a free +0.3 (planFit only) that beats any text answer to a direct question
  const only = Sc.scoreBreakdown({ lines: gif }, { stats, plan: makePlan({ ctxType: 'question_to_me' }) });
  assert.ok(Math.abs(only.S - (Sc.WEIGHTS.featLL * Math.log(0.02) + Sc.WEIGHTS.planFit * 0.5)) < 1e-12, String(only.S));
  assert.ok(only.S < 0);
});

test('quantile CDF and bucket probabilities', () => {
  const q = Array.from({ length: 21 }, (_, i) => i * 5);
  assert.equal(Sc.cdfFromQuantiles(q, -1), 0);
  assert.equal(Sc.cdfFromQuantiles(q, 50), 0.5);
  assert.equal(Sc.cdfFromQuantiles(q, 1000), 1);
  const p = Sc.bucketProbsFromQuantiles(fixtures().stats.length.words);
  assert.equal(p.length, 5);
  assert.ok(Math.abs(p.reduce((a, b) => a + b, 0) - 1) < 1e-9);
  assert.ok(p.every((x) => x >= 0));
});

test('planFit: 1 same bucket, 0.5 adjacent, 0 otherwise or without a plan', () => {
  const plan = makePlan({ bucket: 'S' });
  assert.equal(Sc.planFit(['un deux trois quatre cinq'], plan), 1);
  assert.equal(Sc.planFit(['ok'], plan), 0.5);
  assert.equal(Sc.planFit([Array.from({ length: 30 }, () => 'mot').join(' ')], plan), 0);
  assert.equal(Sc.planFit(['ok'], null), 0);
});

test('assistantese hits: default list, injected phrases and /regex/ entries, accent- and case-blind', () => {
  assert.equal(Sc.assistanteseHits(['N’hésite pas si tu as besoin, je suis là pour ça']), 2);
  assert.equal(Sc.assistanteseHits(['hésite pas mdr']), 1);
  assert.equal(Sc.assistanteseHits(['ouais grave']), 0);
  const custom = ['bonne journée', '/\\bje reste (?:a|à) ta disposition\\b/'];
  assert.equal(Sc.assistanteseHits(['Bonne journée ! je reste à ta disposition'], custom), 2);
});

test('S = 1.0·lmZ + 0.8·featLL + 0.6·planFit − ticOver − rep − 0.8·assistantese', () => {
  const f = fixtures();
  const ctx = { stats: f.stats, plan: makePlan(), charLm: f.personLm, serverLm: f.serverLm };
  const b = Sc.scoreBreakdown({ lines: ['jsp ce que tu racontes'], ticOver: 1, rep: 0.3 }, ctx);
  const expected = b.lmZ + 0.8 * b.featLL + 0.6 * b.planFit - 1 - 0.3 - 0.8 * b.assistantese;
  assert.ok(Math.abs(b.S - expected) < 1e-12);
  assert.equal(Sc.score({ lines: ['jsp ce que tu racontes'], ticOver: 1, rep: 0.3 }, ctx), b.S);
  // precomputed assistantese hits (counted before idiolect) are kept when higher
  assert.equal(Sc.scoreBreakdown({ lines: ['ok'], assistantese: 2 }, ctx).assistantese, 2);
});

test('A11.5: configurable weights — the config defaults are WEIGHTS, a partial set falls back to them, 0 turns a term off', () => {
  const { GlobalConfigSchema } = require('../../src/data/schemas');
  assert.deepEqual(GlobalConfigSchema.parse({ version: 2 }).generation.scoreWeights, { ...Sc.WEIGHTS }, 'schema defaults = score.js WEIGHTS');
  const f = fixtures();
  const ctx = { stats: f.stats, plan: makePlan(), charLm: f.personLm, serverLm: f.serverLm };
  const cand = { lines: ['jsp ce que tu racontes'], ticOver: 1, rep: 0.3, echo: 0.4 };
  const b = Sc.scoreBreakdown(cand, ctx);
  assert.ok(Math.abs(b.lmZ) > 0 && b.echo === 0.4, 'the fixture candidate has a char-LM term and an echo term');
  // no weights / null / the defaults: the same S
  assert.equal(Sc.scoreBreakdown(cand, { ...ctx, weights: null }).S, b.S);
  assert.equal(Sc.scoreBreakdown(cand, { ...ctx, weights: { ...Sc.WEIGHTS } }).S, b.S);
  // the char-LM term off, then weighed 1.5; the echo penalty off
  const noLm = Sc.scoreBreakdown(cand, { ...ctx, weights: { lmZ: 0 } });
  assert.ok(Math.abs(noLm.S - (b.S - b.lmZ)) < 1e-12);
  assert.equal(noLm.lmZ, b.lmZ, 'the breakdown keeps the raw term');
  assert.ok(Math.abs(Sc.scoreBreakdown(cand, { ...ctx, weights: { lmZ: 1.5 } }).S - (b.S + 0.5 * b.lmZ)) < 1e-12);
  assert.ok(Math.abs(Sc.scoreBreakdown(cand, { ...ctx, weights: { echo: 0 } }).S - (b.S + Sc.WEIGHTS.echo * 0.4)) < 1e-12);
  // totalOf rescores a breakdown without the char LMs; non-finite or unknown keys are ignored
  const { S: _S, ...parts } = b;
  assert.ok(Math.abs(Sc.totalOf(parts, { lmZ: 0.5, echo: 0 }) - (b.S - 0.5 * b.lmZ + Sc.WEIGHTS.echo * 0.4)) < 1e-12);
  assert.deepEqual(Sc.weightsOf(/** @type {any} */ ({ lmZ: Number.NaN, bogus: 3, featLL: 0.4 })), { ...Sc.WEIGHTS, featLL: 0.4 });
  assert.equal(Sc.weightsOf(undefined), Sc.WEIGHTS);
});

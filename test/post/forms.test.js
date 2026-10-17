'use strict';
/** G7 FIX7B: reply forms at the person's real rates (post/forms.js). Synthetic data only. */
const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../../src/post/forms');
const { makeRng } = require('../../src/core/rng');
const { loadFixtures } = require('../fixtures/post');

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 5, 30);

test('replyStyleOf: laugh, emoji in a text reply, messages, words, casing, where the laugh sits', () => {
  const r = /** @type {NonNullable<ReturnType<typeof F.replyStyleOf>>} */ (F.replyStyleOf(['ouais grave mdr', 'Il a raison 😎']));
  assert.deepEqual({ ...r }, { text: true, laugh: true, emoji: true, parts: 2, multi: true, words: 6, lower: 1, cased: 2, laughAt: 'end', emojiAt: 'end', emojiKeys: ['😎'], question: false });
  assert.equal(F.replyStyleOf(['😂'])?.text, false, 'an emote alone is not a text reply');
  assert.equal(F.replyStyleOf(['😂'])?.emoji, false);
  assert.equal(F.replyStyleOf(['[gif: chat qui danse]'])?.text, false);
  assert.equal(F.replyStyleOf(['  ', '']), null);
  assert.equal(F.replyStyleOf(['mdr'])?.laughAt, 'alone');
  assert.equal(F.replyStyleOf(['ptdr il est nul'])?.laughAt, 'start');
  assert.equal(F.replyStyleOf(['il est mdr trop nul'])?.laughAt, 'inside');
  assert.equal(F.replyStyleOf(['ok', '[gif: chat]'])?.multi, true, 'a GIF is a message');
});

test('styleRates: recency-weighted shares, per ctxType shrunk toward the overall rate, buckets and parts', () => {
  /** @type {import('../../src/post/forms').StyleReply[]} */
  const replies = [];
  // old replies (2 years before the newest): long, lowercase, no laugh; recent ones: short, capitalized, laughing
  for (let i = 0; i < 200; i++) replies.push({ lines: ['un deux trois quatre cinq six sept huit neuf dix', 'onze'], ctxType: 'statement', ts: NOW - 730 * DAY });
  for (let i = 0; i < 200; i++) replies.push({ lines: [i % 2 ? 'Ouais mdr' : 'Ouais grave :kek:'], ctxType: i % 4 ? 'statement' : 'banter', ts: NOW - (i % 30) * DAY });
  const r = /** @type {NonNullable<ReturnType<typeof F.styleRates>>} */ (F.styleRates(replies));
  assert.equal(r.n, 400);
  assert.ok(r.laugh > 0.45 && r.laugh <= 0.5, `the recent replies dominate: ${r.laugh}`);
  assert.ok(r.emoji > 0.45 && r.emoji <= 0.5, String(r.emoji));
  assert.ok(r.multi < 0.01, String(r.multi));
  assert.ok(/** @type {number} */ (r.lowerStart) < 0.01, String(r.lowerStart));
  assert.ok(r.bucketsAll[0] > 0.98, 'XS (2 words) dominates');
  assert.equal(r.laughAt.end, 1);
  // per ctxType, shrunk: banter has 50 recent replies, all with a laugh? (i % 4 === 0 → even i → no laugh)
  assert.ok(r.byCtx.banter.laugh < r.laugh, 'banter replies here never laugh: below the overall rate, shrunk toward it');
  assert.ok(r.byCtx.banter.laugh > 0.05, 'shrunk toward the overall rate');
  assert.deepEqual(Object.keys(r.buckets).sort(), ['banter', 'statement']);
  assert.ok(Math.abs(r.partsByBucket.XS.p[0] - 1) < 1e-9);
  // without weighting (infinite half-life) the old replies count as much
  const flat = /** @type {NonNullable<ReturnType<typeof F.styleRates>>} */ (F.styleRates(replies, { halfLifeMs: Infinity }));
  assert.ok(Math.abs(flat.multi - 0.5) < 1e-9 && Math.abs(flat.laugh - 0.25) < 1e-9);
  assert.equal(F.styleRates([]), null);
  assert.equal(F.STYLE_HALF_LIFE_DAYS, 90);
});

test('planStats: the plan distributions and the casing move to the recent rates, shrunk toward step 05; nothing without rates', () => {
  const { stats } = loadFixtures();
  assert.equal(F.planStats(stats, null), stats);
  /** @type {import('../../src/post/forms').StyleReply[]} */
  const replies = [];
  for (let i = 0; i < 300; i++) replies.push({ lines: ['un deux trois quatre cinq six sept huit neuf dix', 'Onze douze'], ctxType: 'statement', ts: NOW - i * DAY });
  const rates = /** @type {NonNullable<ReturnType<typeof F.styleRates>>} */ (F.styleRates(replies));
  const moved = F.planStats(stats, rates);
  assert.notEqual(moved, stats);
  // the replies are all M with 2 messages, lowercase start once in two messages
  assert.ok(moved.length.byCtx.statement[2] > 0.8, JSON.stringify(moved.length.byCtx.statement));
  assert.ok(moved.partsByBucket.M[1] > 0.8, JSON.stringify(moved.partsByBucket.M));
  assert.ok(Math.abs(moved.casing.lowerStart - 0.5) < 0.1, String(moved.casing.lowerStart));
  // every ctxType row is moved toward the overall recent distribution, sums to 1
  for (const row of Object.values(moved.length.byCtx)) assert.ok(Math.abs(row.reduce((a, b) => a + b, 0) - 1) < 1e-3);
  // the rest of the stats untouched
  assert.deepEqual(moved.latency, stats.latency);
  assert.equal(moved.length.p99Tokens, stats.length.p99Tokens);
  // thin recent data: close to step 05 (STATS_PRIOR pseudo-replies)
  const thin = /** @type {NonNullable<ReturnType<typeof F.styleRates>>} */ (F.styleRates(replies.slice(0, 3)));
  const near = F.planStats(stats, thin);
  assert.ok(Math.abs(near.casing.lowerStart - stats.casing.lowerStart) < Math.abs(moved.casing.lowerStart - stats.casing.lowerStart));
});

/** @param {Partial<import('../../src/post/forms').PlanFormsOptions>} [o] @returns {import('../../src/post/forms').PlanFormsOptions} */
const opts = (o = {}) => ({
  laughForms: { mdr: 0.6, Ptdr: 0.3, MDRRR: 0.1 }, banter: false, rng: makeRng('forms'), emojis: [{ key: '😎', p: 0.5 }, { key: ':kek:', p: 0.5 }],
  laughAt: { alone: 0, start: 0, end: 1 }, ...o,
});
/** @param {Record<string, unknown>} o */
const plan = (o) => /** @type {any} */ ({ ctxType: 'statement', bucket: 'S', parts: 1, laugh: false, gifOk: false, reasonText: '', twin: 'AWAY', noCommit: false, estChars: 20, ...o });

test('applyPlanForms, laugh false: cut at a line edge, reject inside a sentence or when nothing else is left', () => {
  assert.deepEqual(F.applyPlanForms(['mdr il est nul'], plan({}), opts()), { lines: ['il est nul'], reject: null, flags: ['laugh-cut'] });
  assert.deepEqual(F.applyPlanForms(['il est nul ptdr', 'ouais'], plan({}), opts()).lines, ['il est nul', 'ouais']);
  assert.deepEqual(F.applyPlanForms(['ouais', 'mdr'], plan({}), opts()).lines, ['ouais'], 'a laugh alone as a message goes');
  assert.equal(F.applyPlanForms(['il est mdr trop nul'], plan({}), opts()).reject, 'laugh');
  assert.equal(F.applyPlanForms(['mdrrr'], plan({}), opts()).reject, 'laugh', 'nothing but the laugh');
  // a drawn GIF is left to send
  assert.deepEqual(F.applyPlanForms(['mdr', '[gif: chat]'], plan({ gifOk: true }), opts()).lines, ['[gif: chat]']);
  // an emote alone / a GIF alone: the A11.1 forms' business
  assert.deepEqual(F.applyPlanForms(['😂'], plan({}), opts()).lines, ['😂']);
  // no laugh draw (laugh undefined): untouched
  assert.deepEqual(F.applyPlanForms(['mdr il est nul'], plan({ laugh: undefined }), opts()).lines, ['mdr il est nul']);
});

test('applyPlanForms, laugh true: a calm form of the person at the end of the last line (lowercased), or alone when the plan leaves room', () => {
  for (let i = 0; i < 30; i++) {
    const r = F.applyPlanForms(['il est nul'], plan({ laugh: true }), opts({ rng: makeRng(`l${i}`) }));
    assert.match(r.lines[0], /^il est nul (?:mdr|ptdr)$/, r.lines[0]);
    assert.deepEqual(r.flags, ['laugh-add']);
  }
  // loud forms only in banter
  const loud = Array.from({ length: 60 }, (_, i) => F.applyPlanForms(['il est nul'], plan({ laugh: true }), opts({ banter: true, rng: makeRng(`b${i}`) })).lines[0]);
  assert.ok(loud.some((l) => l.endsWith('MDRRR')), 'ALLCAPS kept as written');
  // alone: a message of its own when parts allow it
  const alone = F.applyPlanForms(['il est nul'], plan({ laugh: true, parts: 2 }), opts({ laughAt: { alone: 1, start: 0, end: 0 } }));
  assert.equal(alone.lines.length, 2);
  assert.match(alone.lines[1], /^(?:mdr|Ptdr)$/);
  const noRoom = F.applyPlanForms(['il est nul'], plan({ laugh: true, parts: 1 }), opts({ laughAt: { alone: 1, start: 0, end: 0 } }));
  assert.equal(noRoom.lines.length, 1);
  // a laugh already there: unchanged; a form a formula at quota matches is never added
  assert.deepEqual(F.applyPlanForms(['mdr ouais'], plan({ laugh: true }), opts()).lines, ['mdr ouais']);
  const blocked = Array.from({ length: 30 }, (_, i) => F.applyPlanForms(['il est nul'], plan({ laugh: true }), opts({ rng: makeRng(`q${i}`), blocked: [/mdr/gi] })).lines[0]);
  assert.ok(blocked.every((l) => !/mdr/i.test(l)) && blocked.some((l) => /ptdr/.test(l)));
  assert.deepEqual(F.applyPlanForms(['il est nul'], plan({ laugh: true }), opts({ laughForms: { '😂': 1 } })).lines, ['il est nul'], 'no word form: nothing added');
});

test('applyPlanForms, emoji: dropped when the plan has none (the laugh emoji kept when it laughs), added from the sendable ones when drawn', () => {
  assert.deepEqual(F.applyPlanForms(['trop bien 😎', 'ouais :kek:'], plan({ emoji: false }), opts()).lines, ['trop bien', 'ouais']);
  assert.deepEqual(F.applyPlanForms(['trop bien 😂'], plan({ emoji: false, laugh: true }), opts()).lines, ['trop bien 😂']);
  assert.deepEqual(F.applyPlanForms(['😎', 'ok'], plan({ emoji: false }), opts()).lines, ['ok'], 'a message of emojis only goes');
  const added = F.applyPlanForms(['trop bien', 'ouais'], plan({ emoji: true }), opts());
  assert.match(added.lines[1], /^ouais (?:😎|:kek:)$/);
  assert.deepEqual(added.flags, ['emoji-add']);
  assert.deepEqual(F.applyPlanForms(['trop bien 😎'], plan({ emoji: true }), opts()).lines, ['trop bien 😎'], 'already one');
  assert.deepEqual(F.applyPlanForms(['trop bien'], plan({ emoji: true }), opts({ emojis: [] })).lines, ['trop bien'], 'none sendable');
  // a laugh emoji is not added when the plan does not laugh; a blocked one never
  const noLaugh = F.applyPlanForms(['trop bien'], plan({ emoji: true, laugh: false }), opts({ emojis: [{ key: '😂', p: 1 }] }));
  assert.deepEqual(noLaugh.lines, ['trop bien']);
  assert.deepEqual(F.applyPlanForms(['trop bien'], plan({ emoji: true }), opts({ emojis: [{ key: '😎', p: 1 }], blocked: [/😎/gu] })).lines, ['trop bien']);
  assert.deepEqual(F.applyPlanForms(['trop bien 😎'], plan({ emoji: undefined }), opts()).lines, ['trop bien 😎'], 'no draw: untouched');
});

test('sendableEmojis: unicode, and custom emotes only when the guild cache has them; the repertoire floor', () => {
  const rep = [{ key: '😎', p: 0.3 }, { key: ':kek:', p: 0.3 }, { key: ':absent:', p: 0.3 }, { key: '🔥', p: 0.001 }];
  assert.deepEqual(F.sendableEmojis(rep, new Map([['kek', { id: '1', animated: false }]])).map((e) => e.key), ['😎', ':kek:']);
  assert.deepEqual(F.sendableEmojis(rep, null).map((e) => e.key), ['😎'], 'no cache: no custom emote can be sent');
});

test('multiAllowed: floor(1.5 × rate × (N + 1)) over the known replies, no minimum of one; unknown → allowed', () => {
  assert.equal(F.multiAllowed(null, 0.4), true);
  assert.equal(F.multiAllowed([1, 2], undefined), true);
  // G8 repair 1: MULTI_PRIOR pseudo-replies at the rate — G8 repair 2: 10 (was 5); cold start at 0.4: 1 + 10 × 0.4 ≤ 1.5 × 0.4 × 11
  assert.equal(F.MULTI_PRIOR, 10);
  assert.equal(F.multiAllowed([], 0.4), true, 'cold start: the prior opens it (floor(0.6) = 0 alone)');
  assert.equal(F.multiAllowed([], 0.1), false, 'cold start at 0.1: 2 > 1.65');
  assert.equal(F.multiAllowed([1, 1], 0.111), true, 'at 0.111 the third reply may be one: 2.11 ≤ 1.5 × 0.111 × 13');
  assert.equal(F.multiAllowed([1], 0.111), false, 'not the second: 2.11 > 1.5 × 0.111 × 12');
  assert.equal(F.multiAllowed([1], 0.4), true, 'floor(1.2) = 1');
  assert.equal(F.multiAllowed([2], 0.4), true, 'one used: 2 + 4 ≤ 7.2 with the prior');
  assert.equal(F.multiAllowed([2, 2, 2, 2], 0.4), true, 'four used of four: 5 + 4 ≤ 9');
  assert.equal(F.multiAllowed([2, 2, 2, 2, 2], 0.4), false, 'five used of five: 6 + 4 > 9.6');
  assert.equal(F.multiAllowed(Array.from({ length: 8 }, () => 1), 0.05), false, 'floor(2 × 0.05 × 9) = 0: rare multi-message persons wait');
  // G8 repair 1: the first one once floor(2 × rate × (N + 1)) ≥ 1 (the formula quota's first use)
  assert.equal(F.multiAllowed(Array.from({ length: 9 }, () => 1), 0.05), true, 'floor(2 × 0.05 × 10) = 1');
  assert.equal(F.multiAllowed([...Array.from({ length: 600 }, () => 2), ...Array.from({ length: 499 }, () => 1)], 0.1), true, 'the last 500 only');
});

// ───────────────────────────── G7 repair 1 ─────────────────────────────

test('G7 repair 1, applyPlanForms: a laugh that was the only words beside an emote rejects (laugh-only) unless an emote alone was drawn; the last call keeps an uncuttable laugh', () => {
  // the cut would leave an emote alone the plan did not draw: the laugh was the reply's words
  assert.deepEqual(F.applyPlanForms([':kek: mdrrr'], plan({ emoteOnly: false }), opts()), { lines: [':kek: mdrrr'], reject: 'laugh', flags: ['laugh-only'] });
  assert.deepEqual(F.applyPlanForms(['mdrrr'], plan({}), opts()).flags, ['laugh-only'], 'nothing but the laugh');
  assert.deepEqual(F.applyPlanForms(['il est mdr trop nul'], plan({}), opts()).flags, [], 'inside a sentence: no laugh-only');
  // an emote alone drawn: the cut leaves the drawn form; no draw (no index): the old behaviour (cut)
  assert.deepEqual(F.applyPlanForms([':kek: mdrrr'], plan({ emoteOnly: true }), opts()).lines, [':kek:']);
  assert.deepEqual(F.applyPlanForms([':kek: mdrrr'], plan({}), opts()).lines, [':kek:']);
  // the regeneration: a style draw never costs a silence — the laugh stays, flagged (G8: an emote never leads the line)
  for (const [raw, kept, flags] of [[[':kek: mdrrr'], ['mdrrr :kek:'], ['laugh-kept', 'emoji-moved']], [['il est mdr trop nul']], [['mdrrr']]]) {
    const r = F.applyPlanForms(raw, plan({ emoteOnly: false }), opts({ lastCall: true }));
    assert.deepEqual([r.lines, r.reject, r.flags], [kept ?? raw, null, flags ?? ['laugh-kept']], raw.join('|'));
  }
  // a cuttable laugh is still cut on the last call
  assert.deepEqual(F.applyPlanForms(['mdr il est nul'], plan({}), opts({ lastCall: true })).lines, ['il est nul']);
});

test('G7 repair 1, formHistory: own outputs grouped into replies with ownReplyParts; only replies with words count', () => {
  const outs = ['ouais mdr', 'grave', '😂', '[gif: chat]', 'trop bien 😎', 'non', 'carrément ptdr'];
  // replies: [ouais mdr, grave] [😂] [[gif]] [trop bien 😎] [non, carrément ptdr]
  assert.deepEqual(F.formHistory(outs, [2, 1, 1, 1, 2]), { n: 3, laugh: 2, emoji: 1, question: 0 });
  // without parts: one output per reply
  assert.deepEqual(F.formHistory(outs, null), { n: 5, laugh: 2, emoji: 1, question: 0 });
  // parts covering only the newest replies: each older output counts as a reply of its own
  assert.deepEqual(F.formHistory(outs, [1, 2]), { n: 4, laugh: 2, emoji: 1, question: 0 });
  assert.deepEqual(F.formHistory(outs, []), F.formHistory(outs, null));
  assert.deepEqual(F.formHistory([], [1]), { n: 0, laugh: 0, emoji: 0, question: 0 });
  assert.deepEqual(F.formHistory(undefined), { n: 0, laugh: 0, emoji: 0, question: 0 });
});

test('G7 repair 1, balancedRate: the ctxType rate with no history, unbiased, kept within one of the target, capped', () => {
  assert.equal(F.balancedRate(0.3, 0.25, 0, 0), 0.3, 'no history: the planner\'s rate');
  assert.equal(F.balancedRate(0, 0.25, 10, 0), 0, 'a ctxType where the person never laughs stays at 0');
  assert.equal(F.balancedRate(0.25, 0.25, 4, 3), 0, 'two over the target: none now');
  assert.equal(F.balancedRate(0.25, 0.25, 12, 0), Math.min(1, 2 * 0.25 + F.BALANCE_SLACK), 'three under: the cap');
  assert.ok(Math.abs(F.balancedRate(0.25, 0.25, 1, 0) - 0.25 / 0.75) < 1e-9, 'P(hit | no hit yet): rate / (1 − rate)');
  // over many personas: the mean holds the target, and 11 replies stay within ±50 % of it far more often than
  // independent draws (DEV check n° 1: 5 laughs in 11 for 2.6 expected)
  const rate = 0.238;
  const n = 11;
  let sum = 0;
  let inGate = 0;
  let inGateIndep = 0;
  const rng = makeRng('balance');
  for (let k = 0; k < 2000; k++) {
    let hits = 0;
    let indep = 0;
    for (let i = 0; i < n; i++) {
      if (rng.u() < F.balancedRate(rate, rate, i, hits)) hits++;
      if (rng.u() < rate) indep++;
    }
    sum += hits;
    if (Math.abs(hits / n - rate) <= 0.5 * rate) inGate++;
    if (Math.abs(indep / n - rate) <= 0.5 * rate) inGateIndep++;
  }
  assert.ok(Math.abs(sum / (2000 * n) - rate) < 0.01, `unbiased: ${sum / (2000 * n)}`);
  assert.ok(inGate / 2000 > 0.95 && inGateIndep / 2000 < 0.65, `${inGate} vs ${inGateIndep}`);
});

test('G7 repair 1, coupledDraw and balancePlanForms: the draw moves to the balanced rate, kept when on target', () => {
  const rng = makeRng('couple');
  let t = 0;
  let f = 0;
  for (let i = 0; i < 4000; i++) {
    const drawn = rng.u() < 0.2;
    if (F.coupledDraw(drawn, 0.2, 0.5, rng.u())) t++;
    if (F.coupledDraw(drawn, 0.2, 0.05, rng.u())) f++;
  }
  assert.ok(Math.abs(t / 4000 - 0.5) < 0.03 && Math.abs(f / 4000 - 0.05) < 0.015, `${t} ${f}`);
  assert.equal(F.coupledDraw(true, 0.2, 0.2, 0.99), true, 'on target: the draw stays');
  assert.equal(F.coupledDraw(false, 0.2, 0.2, 0), false);
  // a persona that laughed in each of its last replies: the plan's laugh goes; one that never had an emoji: drawn
  const history = { n: 6, laugh: 6, emoji: 0 };
  const p = plan({ laugh: true, emoji: false });
  const out = F.balancePlanForms(p, { laugh: { rate: 0.25, target: 0.25 }, emoji: { rate: 0.2, target: 0.2 }, history, rng: makeRng('b1') });
  assert.equal(out.plan.laugh, false);
  assert.ok(out.changed.includes('laugh'));
  // no rate, no boolean draw, an emote alone: untouched
  assert.equal(F.balancePlanForms(p, { laugh: null, history, rng: makeRng('b2') }).plan, p);
  const emote = plan({ laugh: false, emoji: false, emoteOnly: true });
  assert.equal(F.balancePlanForms(emote, { emoji: { rate: 0.2, target: 0.9 }, history: { n: 20, laugh: 0, emoji: 0 }, rng: makeRng('b3') }).plan.emoji, false);
  const noDraw = plan({ laugh: false });
  assert.equal('emoji' in F.balancePlanForms(noDraw, { emoji: { rate: 0.2, target: 0.9 }, history, rng: makeRng('b4') }).plan, false);
  // deterministic for a given rng
  const again = F.balancePlanForms(p, { laugh: { rate: 0.25, target: 0.25 }, emoji: { rate: 0.2, target: 0.2 }, history, rng: makeRng('b1') });
  assert.deepEqual(again, out);
});

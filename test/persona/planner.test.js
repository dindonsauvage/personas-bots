'use strict';
/** WP12: the planner (SPEC §13.1) and the §10.3 reason texts. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { samplePlan, shiftBuckets, drawIndex, BUCKETS } = require('../../src/persona/planner');
const { reasonText } = require('../../src/persona/promptBuilder');
const { makeRng } = require('../../src/core/rng');
const { loadFixtures } = require('../fixtures/post');

const { stats } = loadFixtures();

test('samplePlan: deterministic for a given rng, every field set', () => {
  const a = samplePlan(stats, { ctxType: 'addressed', who: 'Alex' }, makeRng('p').fork('plan', 'c1'));
  const b = samplePlan(stats, { ctxType: 'addressed', who: 'Alex' }, makeRng('p').fork('plan', 'c1'));
  assert.deepEqual(a, b);
  assert.ok(BUCKETS.includes(a.bucket));
  assert.ok([1, 2, 3, 4].includes(a.parts));
  assert.equal(a.reasonText, 'Alex te parle');
  assert.equal(a.twin, 'AWAY');
  assert.equal(a.estChars, stats.length.medianCharsByBucket[a.bucket]);
});

test('samplePlan: buckets and parts follow the person\'s distributions', () => {
  /** @type {Record<string, number>} */
  const counts = { XS: 0, S: 0, M: 0, L: 0, XL: 0 };
  let twoParts = 0;
  let xs = 0;
  const N = 4000;
  const rng = makeRng('dist');
  for (let i = 0; i < N; i++) {
    const p = samplePlan(stats, { ctxType: 'statement' }, rng.fork(i));
    counts[p.bucket]++;
    if (p.bucket === 'XS') {
      xs++;
      if (p.parts === 2) twoParts++;
    }
  }
  const expected = stats.length.byCtx.statement;
  BUCKETS.forEach((b, i) => assert.ok(Math.abs(counts[b] / N - expected[i]) < 0.03, `${b}: ${counts[b] / N} vs ${expected[i]}`));
  assert.ok(Math.abs(twoParts / xs - stats.partsByBucket.XS[1]) < 0.04);
});

test('samplePlan: scales.length shifts the buckets (×length^(idx−2), renormalized)', () => {
  const longer = shiftBuckets([0.2, 0.2, 0.2, 0.2, 0.2], 2);
  assert.ok(longer[4] > longer[0]);
  assert.ok(Math.abs(longer.reduce((a, b) => a + b, 0) - 1) < 1e-9);
  assert.deepEqual(shiftBuckets([0.2, 0.2, 0.2, 0.2, 0.2], 1), [0.2, 0.2, 0.2, 0.2, 0.2]);
  let longCount = 0;
  let shortCount = 0;
  for (let i = 0; i < 2000; i++) {
    if (['L', 'XL'].includes(samplePlan(stats, { ctxType: 'statement', scales: { length: 3 } }, makeRng(i)).bucket)) longCount++;
    if (['L', 'XL'].includes(samplePlan(stats, { ctxType: 'statement', scales: { length: 1 } }, makeRng(i)).bucket)) shortCount++;
  }
  assert.ok(longCount > shortCount * 2, `${longCount} vs ${shortCount}`);
});

test('samplePlan: laugh doubled in banter, gif doubled in media, noCommit = realWorld && twin ≠ HERE', () => {
  const s = { ...stats, laughs: { ...stats.laughs, rate: 0.3 }, rates: { ...stats.rates, gif: 0.3 } };
  let laughBanter = 0;
  let laughPlain = 0;
  let gifMedia = 0;
  for (let i = 0; i < 3000; i++) {
    if (samplePlan(s, { ctxType: 'banter' }, makeRng(i)).laugh) laughBanter++;
    if (samplePlan(s, { ctxType: 'statement' }, makeRng(i)).laugh) laughPlain++;
    if (samplePlan(s, { ctxType: 'media' }, makeRng(i)).gifOk) gifMedia++;
  }
  assert.ok(Math.abs(laughBanter / 3000 - 0.6) < 0.04);
  assert.ok(Math.abs(laughPlain / 3000 - 0.3) < 0.04);
  assert.ok(Math.abs(gifMedia / 3000 - 0.6) < 0.04);
  const rw = { realWorld: true };
  assert.equal(samplePlan(stats, { ctxType: 'addressed', scene: rw, twin: 'AWAY' }, makeRng(1)).noCommit, true);
  assert.equal(samplePlan(stats, { ctxType: 'addressed', scene: rw, twin: 'ELSEWHERE' }, makeRng(1)).noCommit, true);
  assert.equal(samplePlan(stats, { ctxType: 'addressed', scene: rw, twin: 'HERE' }, makeRng(1)).noCommit, false);
  assert.equal(samplePlan(stats, { ctxType: 'addressed', scene: { realWorld: false } }, makeRng(1)).noCommit, false);
});

test('samplePlan: a missing ctx row falls back to statement; lateMs is kept; mode.plannerAdjust is applied and normalized', () => {
  const s = { ...stats, length: { ...stats.length, byCtx: { ...stats.length.byCtx, late: [0, 0, 0, 0, 0] } } };
  const late = samplePlan(s, { ctxType: 'late', lateMs: 2 * 3_600_000, who: 'Sam' }, makeRng(3));
  assert.equal(late.lateMs, 7_200_000);
  assert.equal(late.reasonText, "Sam t'a parlé il y a 2 h, tu reviens seulement maintenant");
  const mode = {
    id: 'test',
    plannerAdjust: (/** @type {import('../../src/types').Plan} */ p) => ({ ...p, bucket: /** @type {const} */ ('L'), parts: /** @type {any} */ (9) }),
  };
  const adj = samplePlan(stats, { ctxType: 'statement', mode }, makeRng(4));
  assert.equal(adj.bucket, 'L');
  assert.equal(adj.parts, 4);
  assert.equal(adj.estChars, stats.length.medianCharsByBucket.L);
});

test('mode.plannerAdjust cannot loosen safety: noCommit can be added, never removed; the twin state stays', () => {
  const rw = { realWorld: true };
  const loosen = { id: 'm', plannerAdjust: (/** @type {import('../../src/types').Plan} */ p) => ({ ...p, noCommit: false, twin: /** @type {const} */ ('HERE') }) };
  const p = samplePlan(stats, { ctxType: 'addressed', scene: rw, twin: 'AWAY', mode: loosen }, makeRng(6));
  assert.deepEqual([p.noCommit, p.twin], [true, 'AWAY']);
  const tighten = { id: 'm', plannerAdjust: (/** @type {import('../../src/types').Plan} */ q) => ({ ...q, noCommit: true, estChars: NaN }) };
  const q = samplePlan(stats, { ctxType: 'addressed', twin: 'HERE', mode: tighten }, makeRng(6));
  assert.equal(q.noCommit, true);
  assert.equal(q.estChars, stats.length.medianCharsByBucket[q.bucket], 'a broken estChars falls back to the stats');
});

test("samplePlan accepts the Director's input (anchorLabel, durationText) and null stats", () => {
  const p = samplePlan(null, { ctxType: 'late', anchorLabel: 'le vrai Camille', durationText: '2 h', lateMs: 7_200_000 }, makeRng(5));
  assert.equal(p.reasonText, "le vrai Camille t'a parlé il y a 2 h, tu reviens seulement maintenant");
  assert.ok(BUCKETS.includes(p.bucket) && p.estChars > 0 && p.laugh === false && p.gifOk === false);
  assert.equal(samplePlan(stats, { ctxType: 'addressed', anchorLabel: 'Sam', who: 'Alex' }, makeRng(5)).reasonText, 'Alex te parle');
});

test('drawIndex: weights, zeros and the last index', () => {
  assert.equal(drawIndex([0, 1, 0], 0.99), 1);
  assert.equal(drawIndex([1, 1], 0), 0);
  assert.equal(drawIndex([1, 1], 0.9999999), 1);
  assert.equal(drawIndex([0, 0], 0.5), null);
});

test('reasonText: the §10.3 table, the twin variant (§10.5) and durations', () => {
  assert.equal(reasonText('question_to_me', { who: 'Alex' }), 'Alex te pose une question');
  assert.equal(reasonText('addressed', { who: 'Léa (bot)' }), 'Léa (bot) te parle');
  assert.equal(reasonText('group_q', { who: 'Sam' }), 'Sam demande au groupe');
  assert.equal(reasonText('media', { who: 'Sam' }), 'Sam a posté un truc');
  assert.equal(reasonText('banter'), 'ça chambre');
  assert.equal(reasonText('statement'), "tu rebondis si t'as un truc à dire");
  assert.equal(reasonText('opener', { durationMs: 3 * 3_600_000 }), "le salon est calme depuis 3 h ; tu lances un truc si t'en as envie");
  assert.equal(reasonText('late', { who: 'Alex', durationMs: 25 * 60_000 }), "Alex t'a parlé il y a 25 min, tu reviens seulement maintenant");
  assert.equal(reasonText('addressed', { who: 'Camille (le vrai)', whoIsTwin: true, firstName: 'Camille' }), 'le vrai Camille te parle');
  assert.equal(reasonText('addressed'), "quelqu'un te parle");
});

test('A11.1: emoteOnly is drawn at the real rate when known (own fork: the other draws do not move), absent otherwise', () => {
  const known = { ...stats, rates: { ...stats.rates, emoteOnly: 0.2 } };
  let hits = 0;
  for (let i = 0; i < 3000; i++) {
    const p = /** @type {any} */ (samplePlan(known, { ctxType: 'statement' }, makeRng(i)));
    const q = /** @type {any} */ (samplePlan(stats, { ctxType: 'statement' }, makeRng(i)));
    assert.equal(typeof p.emoteOnly, 'boolean');
    assert.equal('emoteOnly' in q, false, 'unknown rate (no index): no draw');
    if (p.emoteOnly) {
      // an emote alone is one very short message, never with a GIF
      hits++;
      assert.deepEqual([p.bucket, p.parts, p.gifOk], ['XS', 1, false]);
      assert.deepEqual({ ...p, emoteOnly: undefined, bucket: q.bucket, parts: q.parts, estChars: q.estChars }, { ...q, emoteOnly: undefined });
    } else {
      assert.deepEqual({ ...p, emoteOnly: undefined }, { ...q, emoteOnly: undefined }, 'bucket, parts, laugh, gifOk unchanged');
    }
  }
  assert.ok(Math.abs(hits / 3000 - 0.2) < 0.03, String(hits));
  const zero = /** @type {any} */ ({ ...stats, rates: { ...stats.rates, emoteOnly: 0 } });
  const never = /** @type {any} */ (samplePlan(zero, { ctxType: 'media' }, makeRng(1)));
  assert.equal(never.emoteOnly, false);
});

test('reply forms: gifOk and emoteOnly are drawn at the per-ctxType rates of stats.replyForms, never both', () => {
  const forms = { emoteOnly: 0.05, gif: 0.04, byCtx: { media: { n: 400, emoteOnly: 0.02, gif: 0.3 }, statement: { n: 900, emoteOnly: 0.1, gif: 0.02 } } };
  const s = /** @type {any} */ ({ ...stats, rates: { ...stats.rates, gif: 0.5, emoteOnly: 0.5 }, replyForms: forms });
  const N = 4000;
  /** @type {Record<string, { gif: number, emote: number }>} */
  const seen = { media: { gif: 0, emote: 0 }, statement: { gif: 0, emote: 0 }, banter: { gif: 0, emote: 0 } };
  for (let i = 0; i < N; i++) {
    for (const ctxType of /** @type {const} */ (['media', 'statement', 'banter'])) {
      const p = /** @type {any} */ (samplePlan(s, { ctxType }, makeRng(`f${i}`)));
      assert.ok(!(p.gifOk && p.emoteOnly), 'one form at most');
      if (p.gifOk) seen[ctxType].gif++;
      if (p.emoteOnly) seen[ctxType].emote++;
    }
  }
  const near = (/** @type {number} */ x, /** @type {number} */ y, /** @type {string} */ m) => assert.ok(Math.abs(x / N - y) < 0.02, `${m}: ${x / N} vs ${y}`);
  near(seen.media.gif, 0.3, 'GIF in media (rates.gif × 2 no longer used)');
  near(seen.media.emote, 0.02, 'emote alone in media');
  near(seen.statement.gif, 0.02, 'GIF in a statement');
  near(seen.statement.emote, 0.1, 'emote alone in a statement (overall rate kept despite the GIF exclusion)');
  near(seen.banter.gif, 0.04, 'unknown ctxType: the overall rate');
  near(seen.banter.emote, 0.05, 'unknown ctxType: the overall rate');
});

test('G7: laugh and emoji are drawn at the per-ctxType rates of stats.replyForms (own forks), the emoji never with an emote alone', () => {
  const forms = {
    emoteOnly: 0.1, gif: 0, laugh: 0.08, emoji: 0.12,
    byCtx: { banter: { n: 300, emoteOnly: 0.1, gif: 0, laugh: 0.4, emoji: 0.2 }, statement: { n: 900, emoteOnly: 0.1, gif: 0, laugh: 0.05, emoji: 0.1 } },
  };
  // the per-message rate × 2 in banter is no longer what the planner draws when the index measured the reply rate
  const s = /** @type {any} */ ({ ...stats, laughs: { ...stats.laughs, rate: 0.5 }, replyForms: forms });
  const N = 4000;
  /** @type {Record<string, { laugh: number, emoji: number, text: number }>} */
  const seen = { banter: { laugh: 0, emoji: 0, text: 0 }, statement: { laugh: 0, emoji: 0, text: 0 }, media: { laugh: 0, emoji: 0, text: 0 } };
  for (let i = 0; i < N; i++) {
    for (const ctxType of /** @type {const} */ (['banter', 'statement', 'media'])) {
      const p = /** @type {any} */ (samplePlan(s, { ctxType }, makeRng(`g7-${i}`)));
      assert.equal(typeof p.emoji, 'boolean');
      if (p.emoteOnly) assert.equal(p.emoji, false, 'an emote alone is not a reply with an emoji');
      else seen[ctxType].text++;
      if (p.laugh) seen[ctxType].laugh++;
      if (p.emoji) seen[ctxType].emoji++;
    }
  }
  const near = (/** @type {number} */ x, /** @type {number} */ y, /** @type {string} */ m) => assert.ok(Math.abs(x - y) < 0.025, `${m}: ${x} vs ${y}`);
  near(seen.banter.laugh / N, 0.4, 'laugh in banter');
  near(seen.statement.laugh / N, 0.05, 'laugh in a statement');
  near(seen.media.laugh / N, 0.08, 'unknown ctxType: the overall laugh rate');
  near(seen.banter.emoji / N, 0.2 * 0.9, 'emoji in banter, on the replies that are not an emote alone');
  near(seen.media.emoji / N, 0.12 * 0.9, 'unknown ctxType: the overall emoji rate');
  // the other draws do not move: without replyForms laugh/emoji, the A11.1 plan is unchanged apart from `emoji`
  const a = /** @type {any} */ (samplePlan({ ...s, replyForms: { ...forms, emoji: undefined, byCtx: {} } }, { ctxType: 'statement' }, makeRng('same')));
  const b = /** @type {any} */ (samplePlan(s, { ctxType: 'statement' }, makeRng('same')));
  assert.equal('emoji' in a, false, 'no measured emoji rate: no draw');
  assert.deepEqual({ ...b, emoji: undefined, laugh: a.laugh }, { ...a, emoji: undefined });
  // no replyForms at all (no index): the old laugh rule, no emoji draw
  const old = /** @type {any} */ (samplePlan(stats, { ctxType: 'banter' }, makeRng('old')));
  assert.equal('emoji' in old, false);
});

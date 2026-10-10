'use strict';
/** timing (SPEC §9.1, §8.2, §8.5, §15). Synthetic stats only. */
const test = require('node:test');
const assert = require('node:assert/strict');
const timing = require('../../src/core/timing');
const { hourOfWeek } = require('../../src/core/features');
const { makeRng } = require('../../src/core/rng');
const { quantiles } = require('../fixtures/synthetic');
const { makeStats, T0 } = require('./helpers');

test('sampleQ: inverse CDF over 21 quantiles, log-linear between points', () => {
  const q = quantiles(1000, 100_000);
  assert.equal(timing.sampleQ(q, 0), q[0]);
  assert.equal(timing.sampleQ(q, 1), q[20]);
  assert.ok(Math.abs(timing.sampleQ(q, 0.5) - q[10]) < 1e-9);
  // halfway between q50 and q55 in log space
  const mid = timing.sampleQ(q, 0.525);
  assert.ok(Math.abs(mid - Math.sqrt(q[10] * q[11])) < 1e-6);
  assert.ok(Math.abs(timing.sampleQ([0, 10], 0.25, { log: false }) - 2.5) < 1e-12);
  assert.equal(timing.sampleQ([0, 10], 0.5), 5, 'linear when a point is 0');
  assert.equal(timing.sampleQ(q, 2), q[20], 'u clamped');
  assert.throws(() => timing.sampleQ([], 0.5));
});

test('latency: §9.1 scales and clamp [minLatencyMs, H·1000]', () => {
  const stats = makeStats('camille');
  stats.latency.cold = quantiles(100, 10_000_000);
  const rng = makeRng('lat');
  for (let i = 0; i < 500; i++) {
    const L = timing.latency(stats, 'cold', rng.fork(i));
    assert.ok(L >= 2000 && L <= 300_000, `${L}`);
  }
  /** @type {import('../../src/types').Rng} */
  const fixed = { seed: 'x', u: () => 0.5, fork: () => fixed, normal: () => 0, pick: (arr) => arr[0] };
  const median = timing.sampleQ(stats.latency.addressed, 0.5);
  assert.ok(Math.abs(timing.latency(stats, 'addressed', fixed, { scale: 2, timingMult: 0.5, timing: { scale: 1.5 } }) - median * 1.5) < 1e-6);
  // no stats: a log-uniform fallback, still clamped
  const L = timing.latency(null, 'addressed', fixed);
  assert.ok(L >= 4000 && L <= 60_000);
});

test('typingMs: overhead + len/cps · U(0.85, 1.15), clamped', () => {
  const stats = makeStats('camille'); // cps 5, overhead 1200
  assert.equal(timing.typingMs(stats, 'x'.repeat(50)), 1200 + 10_000);
  assert.equal(timing.typingMs(stats, 50), 1200 + 10_000, 'a char count works too');
  assert.equal(timing.typingMs(stats, ''), 1200);
  assert.equal(timing.typingMs({ ...stats, typing: { cps: 5, overheadMs: 0 } }, ''), 800, 'typingMinMs');
  assert.equal(timing.typingMs(stats, 'x'.repeat(1000)), 25_000, 'typingMaxMs');
  const rng = makeRng('typing');
  for (let i = 0; i < 200; i++) {
    const t = timing.typingMs(stats, 'x'.repeat(50), rng.fork(i));
    assert.ok(t >= 1200 + 8500 - 1e-9 && t <= 1200 + 11_500 + 1e-9);
  }
  assert.equal(timing.typingMs(null, 'abcde'), 1000 + 1000, 'defaults without stats');
});

test('burstGap: at least 0.8 × typing of the part', () => {
  const stats = makeStats('camille');
  const rng = makeRng('gap');
  for (let i = 0; i < 200; i++) {
    const text = 'x'.repeat(i % 120);
    assert.ok(timing.burstGap(stats, text, rng.fork(i)) >= 0.8 * timing.typingMs(stats, text, null) * 0.85 - 1e-9);
  }
});

test('reactionLatency: LogNormal medians 20 s / 90 s, clamped to [3 s, 5 min]', () => {
  const rng = makeRng('react-lat');
  /** @param {boolean} engaged */
  const draws = (engaged) => Array.from({ length: 2001 }, (_, i) => timing.reactionLatency(rng.fork(engaged ? 'e' : 'i', i), engaged)).sort((a, b) => a - b);
  const e = draws(true);
  const i = draws(false);
  assert.ok(e[0] >= 3000 && i[i.length - 1] <= 300_000);
  assert.ok(Math.abs(e[1000] / 20_000 - 1) < 0.1, `médiane engagée ${e[1000]}`);
  assert.ok(Math.abs(i[1000] / 90_000 - 1) < 0.1, `médiane ${i[1000]}`);
});

test('settleMs: clamp(Q80 + 500) or the default for unknown authors', () => {
  const cfg = { minMs: 2500, maxMs: 12000, defaultMs: 6000, hardCapMs: 30000, typingExtendMs: 10000, fastLaneMs: 1500, afterBotMs: 1500 };
  assert.equal(timing.settleMs(null, cfg), 6000);
  assert.equal(timing.settleMs({ q80IntraGapMs: 4000 }, cfg), 4500);
  assert.equal(timing.settleMs({ q80IntraGapMs: 100 }, cfg), 2500);
  assert.equal(timing.settleMs({ q80IntraGapMs: 60_000 }, cfg), 12000);
});

test('genStartAt, firstPartTimes and GenLead (§9.1)', () => {
  assert.equal(timing.genStartAt({ now: 1000, sendAt: 30_000, typingMs: 5000, genLeadMs: 6000 }), 19_000);
  assert.equal(timing.genStartAt({ now: 25_000, sendAt: 30_000, typingMs: 5000, genLeadMs: 6000 }), 25_000);
  // compose finished early: wait for sendAt, typing shown just before
  assert.deepEqual(timing.firstPartTimes({ sendAt: 30_000, tG: 10_000, typingMs: 4000 }), { sendAt: 30_000, typingStart: 26_000 });
  // compose finished late: at least min(typing, 2 s) of typing
  assert.deepEqual(timing.firstPartTimes({ sendAt: 30_000, tG: 40_000, typingMs: 4000 }), { sendAt: 42_000, typingStart: 40_000 });
  const g = new timing.GenLead({ initMs: 6000, size: 50 });
  assert.equal(g.value(), 6000);
  for (let i = 1; i <= 100; i++) g.record(i * 100);
  // the last 50 samples are 5100 … 10000: p90 (nearest rank, the 45th) = 9500
  assert.equal(g.value(), 9500);
  g.record(NaN);
  assert.equal(g.samples.length, 50);
});

test('lateAnswerDue: clamped to [5 min, maxAgeH], pushed to an hour the twin is usually active', () => {
  const stats = makeStats('camille');
  // active only on Monday 20:00–21:00 (Paris)
  stats.activity.how = stats.activity.how.map((_, how) => (how === 20 ? 5 : 0.01));
  const rng = makeRng('late');
  const now = T0; // Monday 21:00 Paris
  const { dueAt, delayMs } = timing.lateAnswerDue(stats, now, rng, { maxAgeH: 8 });
  assert.equal(hourOfWeek(dueAt), 20, 'pushed to the next Monday 20:00');
  assert.equal(dueAt % 3_600_000, 0, 'at the start of that hour');
  assert.equal(delayMs, dueAt - now);
  const flat = makeStats('camille');
  flat.activity.how = flat.activity.how.map(() => 1);
  for (let i = 0; i < 100; i++) {
    const r = timing.lateAnswerDue(flat, now, rng.fork(i), { maxAgeH: 8 });
    assert.ok(r.delayMs >= 5 * 60_000 && r.delayMs <= 8 * 3_600_000);
  }
});

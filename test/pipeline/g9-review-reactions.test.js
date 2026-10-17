'use strict';
/**
 * G9 review, step 05 reactions (synthetic numbers only): the rate on the messages a person did not see while engaged
 * (perIdle, lurking reactions) and that rate per unit of their online probability at those messages' hours (idleAround),
 * so that idleAround × onlineProb[hour] averages back to perIdle over them; the reactions' own recency half-life.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { PersonAcc, finalizeStats, idleAroundOf } = require('../../scripts/pipeline/lib/stats');
const { REACTION_HALF_LIFE_DAYS, LATENCY_HALF_LIFE_DAYS } = require('../../scripts/pipeline/05-stats');

test('G9 review: idleAround = the idle rate over the mean online probability at the idle messages\' hours (≤ 1)', () => {
  const online = Array.from({ length: 168 }, (_, h) => (h < 84 ? 0.4 : 0.1));
  const how = Array.from({ length: 168 }, (_, h) => (h < 84 ? 3 : 1));
  // mean online over the idle messages = (84·3·0.4 + 84·1·0.1) / (84·4) = 0.325
  assert.ok(Math.abs(idleAroundOf(0.0325, how, online) - 0.1) < 1e-9);
  // the expected reactions over those messages come back to the idle rate
  const expected = how.reduce((s, w, h) => s + w * idleAroundOf(0.0325, how, online) * online[h], 0) / how.reduce((s, w) => s + w, 0);
  assert.ok(Math.abs(expected - 0.0325) < 1e-9);
  // never above 1; without idle messages or online probability: the idle rate itself
  assert.equal(idleAroundOf(0.5, how, online.map(() => 0.01)), 1);
  assert.equal(idleAroundOf(0.02, how.map(() => 0), online), 0.02);
  assert.equal(idleAroundOf(0.02, how, online.map(() => 0)), 0.02);
});

test('G9 review: finalizeStats writes perIdle and idleAround next to perSeen (shrunk toward the server)', () => {
  const meta = {
    personId: 'camille', inputHash: 'x', window: { from: '2025-01-01', to: '2026-06-30', halfLifeDays: null },
    // no week of the person: onlineProb is the server's (0.25 everywhere)
    weekWeight: () => 1, serverOnline: Array.from({ length: 168 }, () => 0.25), serverOpener: null, serverBucket: null,
  };
  const a = new PersonAcc();
  for (let i = 0; i < 20000; i++) a.reactSeen.add(i < 200, 1); // 1 % while engaged
  for (let i = 0; i < 40000; i++) a.reactIdle.add(i < 320, 1); // 0.8 % while not engaged
  a.reactIdleHow[10] = 40000;
  const r = finalizeStats(a, null, meta).reactions;
  assert.ok(Math.abs(r.perSeen - 0.01) < 0.001, String(r.perSeen));
  assert.ok(Math.abs((r.perIdle ?? 0) - 0.008) < 0.001, String(r.perIdle));
  assert.ok(Math.abs((r.idleAround ?? 0) - (r.perIdle ?? 0) / 0.25) < 0.001, String(r.idleAround));
});

test('G9 review: the reactions have their own, shorter half-life (validated on the last train quarter)', () => {
  assert.equal(REACTION_HALF_LIFE_DAYS, 90);
  assert.ok(REACTION_HALF_LIFE_DAYS < LATENCY_HALF_LIFE_DAYS);
});

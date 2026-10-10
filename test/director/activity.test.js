'use strict';
/**
 * AMENDMENTS A10.5 / A11.7 on the Director side, synthetic world of ./helpers.js (Camille, Alex, Sam, Léa): the global
 * `personaScales` reach turn-taking (speak), reactions and initiative (incl. `initiative.statuses`), and the §8.6 caps
 * hold on the messages actually posted (staleness rule 0d at S2).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeWorld, makeModel, stubComposer, U, CH, MIN } = require('./helpers');
const initiative = require('../../src/core/initiative');

test('personaScales: merged over the persona configs by the Director (speak, reactions, initiative), others untouched', () => {
  const w = makeWorld({ config: { personaScales: { exemple: { speak: 0, reactions: 2.5, initiative: 4 } } } });
  const ex = /** @type {any} */ (w.director.personas.get('exemple')).cfg.scales;
  assert.equal(ex.speak, 0);
  assert.equal(ex.reactions, 2.5);
  assert.equal(ex.initiative, 4);
  assert.equal(ex.latency, 1);
  assert.equal(/** @type {any} */ (w.director.personas.get('autre')).cfg.scales.speak, 1);
  assert.deepEqual(w.director.candidateOf(/** @type {any} */ (w.director.personas.get('exemple'))).scales, ex);
});

test('personaScales speak multiplies the hazard: speak 0 never speaks unaddressed, speak 3 triples it', async () => {
  // not addressed: σ(−2) ≈ 0.12 for everyone
  const w = makeWorld({ model: makeModel({ addr: 12 }, -2), config: { personaScales: { exemple: { speak: 0 }, autre: { speak: 3 } } } });
  const turn = await w.say('lea', 'bon je vais manger');
  await w.advance(MIN);
  const t = /** @type {any} */ (w.traces().find((x) => /** @type {any} */ (x).data.burst.includes(turn.id)))?.data;
  const cands = /** @type {any} */ (t?.cands ?? {});
  assert.ok(cands.exemple && cands.autre && cands.tiers, 'three candidates scored');
  assert.equal(cands.exemple.h, 0);
  assert.ok(Math.abs(cands.autre.h - 3 * cands.tiers.h) < 1e-3, `autre ${cands.autre.h} vs tiers ${cands.tiers.h}`);
});

test('initiative: the Director hands its per-persona scales and the configured statuses to initiativeTick', () => {
  const w = makeWorld({ config: { personaScales: { exemple: { initiative: 3 } }, initiative: { statuses: ['online', 'idle', 'invisible'] } } });
  const orig = initiative.initiativeTick;
  /** @type {any} */
  let seen = null;
  initiative.initiativeTick = (t) => {
    seen = t;
    return { fired: [], reason: null, gates: {} };
  };
  try {
    w.director.initiativeLoop();
  } finally {
    initiative.initiativeTick = orig;
  }
  assert.ok(seen, 'initiativeTick called');
  assert.deepEqual(seen.statuses, ['online', 'idle', 'invisible']);
  assert.equal(seen.personas.find((/** @type {any} */ p) => p.id === 'exemple').scale, 3);
  assert.equal(seen.personas.find((/** @type {any} */ p) => p.id === 'autre').scale, 1);
});

test('initiative statuses: an idle persona opens only when "idle" is allowed', () => {
  const quiet = { id: CH, lastSpeechTs: 0, silenced: false, lastTypingTs: null, cooldown: false, initiativeLive: false };
  const stats = /** @type {any} */ ({ initiative: { openerRatePerHour: Array(168).fill(600), quietGapMinMedian: 0, pingRate: 0 } });
  /** @param {any} statuses */
  const run = (statuses) => initiative.initiativeTick({
    now: 10 * 86_400_000, timeZone: 'Europe/Paris', personas: [{ id: 'exemple', stats, scale: 1, enabled: true }], channels: [quiet],
    presence: { status: () => 'idle', lastHumanPostTs: () => 10 * 86_400_000 - MIN }, counters: { persona: () => 0, server: () => 0 },
    allowed: () => true, gate: () => null, rng: require('../../src/core/rng').makeRng('statuses'),
    cfg: /** @type {any} */ ({ enabled: true, scale: 1, quietMin: 45, channelCooldownMin: 180, personaPerDay: 2, serverPerDay: 6, requireHumanActiveMin: 120, channels: [] }),
    ...(statuses ? { statuses } : {}),
  });
  assert.equal(run(null).fired.length, 0, 'default: online only');
  assert.equal(run(['online']).gates.offline, 1);
  assert.equal(run(['online', 'idle']).fired.length, 1);
});

test('rule 0d: a part is dropped at S2 when the persona already POSTED its hourly cap (reservations are made at planning time)', async () => {
  const w = makeWorld({ composer: stubComposer({ parts: ['ah ouais'] }), config: { turnTaking: { caps: { personaPerHour: 2 } } } });
  // two posts of "exemple" in the last hour (e.g. a claim planned 61 min ago that posted late): the reservation
  // counters are empty, the posts are not
  for (const k of [1, 2]) {
    w.store.outputs.insert({ id: `x${k}`, personaId: 'exemple', channelId: CH, ts: w.clock.now() - k * 10 * MIN, text: 'déjà dit' });
  }
  await w.repeatUntil(() => w.say('alex', '@Camille (bot) t’es là ?', { mentions: [U.botExemple] }),
    () => w.claims().some((c) => c.personaId === 'exemple' && ['sent', 'cancelled', 'failed'].includes(c.state)));
  await w.advance(5 * MIN);
  assert.equal(w.sent.filter((x) => x.personaId === 'exemple').length, 0);
  const c = w.claims().find((x) => x.personaId === 'exemple');
  assert.equal(c?.state, 'cancelled');
  assert.equal(c?.reason, 'posted-cap');
});

test('rule 0d: the channel and server caps count every persona\'s posts; under the caps the part goes out', async () => {
  const w = makeWorld({ composer: stubComposer({ parts: ['ah ouais'] }), config: { turnTaking: { caps: { personaPerHour: 10, channelPerHour: 2 } } } });
  assert.equal(w.director.postedCapHit('exemple', CH, w.clock.now()), null);
  w.store.outputs.insert({ id: 'y1', personaId: 'autre', channelId: CH, ts: w.clock.now() - 5 * MIN, text: 'un' });
  assert.equal(w.director.postedCapHit('exemple', CH, w.clock.now()), null);
  w.store.outputs.insert({ id: 'y2', personaId: 'tiers', channelId: CH, ts: w.clock.now() - 4 * MIN, text: 'deux' });
  assert.equal(w.director.postedCapHit('exemple', CH, w.clock.now()), 'channel');
  assert.equal(w.director.postedCapHit('exemple', 'ailleurs', w.clock.now()), null, 'another channel');
  assert.equal(w.director.postedCapHit('exemple', CH, w.clock.now() + 60 * MIN), null, 'an hour later the window is empty');
});

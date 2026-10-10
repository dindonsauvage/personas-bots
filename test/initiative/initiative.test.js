'use strict';
/**
 * WP17: core/initiative.js on its own (pure): the §16 probability, every gate, the daily caps, the draw, and the opener
 * material (memory hooks, seeds, the ping rule). SYNTHETIC data only (persona ids "exemple", "autre", "tiers",
 * people Camille, Alex, Sam, Léa, fake ids).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  initiativeTick, openerProbability, quietNeededMs, activeSeeds, inWindow, localDayUtc, planDeadlineUtc, pickHook, pickPing,
  openerCue, COUNTERS, TYPING_QUIET_MS, PING_ACTIVE_MS, QUESTION_MAX_AGE_MS,
} = require('../../src/core/initiative');
const { hourOfWeek } = require('../../src/core/features');
const { makeRng } = require('../../src/core/rng');
const { expiryOf, parseDeadline } = require('../../src/persona/memory');
const { GlobalConfigSchema } = require('../../src/data/schemas');
const { makePersonStats } = require('../fixtures/synthetic');

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const TZ = 'Europe/Paris';
/** Monday 5 October 2026, 21:00 in Paris. */
const T0 = Date.UTC(2026, 9, 5, 19, 0, 0);
const CH = '900000000000000301';
const CH2 = '900000000000000302';

/** @param {Record<string, any>} [o] */
const cfgOf = (o = {}) => GlobalConfigSchema.parse({ version: 2, initiative: o }).initiative;

/**
 * Stats whose opener rate is `rate` per hour at every hour, with a quiet-gap median.
 * @param {string} personId @param {number} rate @param {number} [quietMed]
 */
function stats(personId, rate, quietMed = 45) {
  const s = makePersonStats(personId);
  s.initiative = { openerRatePerHour: Array(168).fill(rate), quietGapMinMedian: quietMed, pingRate: 0.02 };
  return s;
}

/**
 * A tick input with every gate open: humans active, channels quiet for 3 h, personas online, no counter used.
 * @param {Partial<import('../../src/core/initiative').InitiativeTickInput> & { rate?: number }} [o]
 * @returns {import('../../src/core/initiative').InitiativeTickInput}
 */
function input(o = {}) {
  const rate = o.rate ?? 200;
  const { rate: _r, ...rest } = o;
  return {
    now: T0,
    timeZone: TZ,
    personas: [
      { id: 'exemple', stats: stats('camille', rate), scale: 1, enabled: true },
      { id: 'autre', stats: stats('alex', rate), scale: 1, enabled: true },
      { id: 'tiers', stats: stats('sam', rate), scale: 1, enabled: true },
    ],
    channels: [
      { id: CH, lastSpeechTs: T0 - 3 * HOUR, silenced: false, lastTypingTs: null, cooldown: false, initiativeLive: false },
      { id: CH2, lastSpeechTs: T0 - 3 * HOUR, silenced: false, lastTypingTs: null, cooldown: false, initiativeLive: false },
    ],
    presence: { status: () => 'online', lastHumanPostTs: () => T0 - 30 * MIN },
    counters: { persona: () => 0, server: () => 0 },
    allowed: () => true,
    gate: () => null,
    rng: makeRng('wp17-unit'),
    cfg: cfgOf(),
    budgetLevel: 0,
    breakerOpen: false,
    ...rest,
  };
}

test('§16 probability: rate[how]/60 × scale 0.3 × scales.initiative, halved at budget level 1, capped at 1', () => {
  const s = makePersonStats('camille');
  const how = hourOfWeek(T0, TZ);
  s.initiative.openerRatePerHour = Array(168).fill(0);
  s.initiative.openerRatePerHour[how] = 0.6;
  const cfg = cfgOf();
  assert.equal(openerProbability(s, { how, cfg, scale: 1 }), (0.6 / 60) * 0.3);
  assert.equal(openerProbability(s, { how, cfg, scale: 2 }), (0.6 / 60) * 0.3 * 2);
  assert.equal(openerProbability(s, { how, cfg, scale: 1, budgetLevel: 1 }), (0.6 / 60) * 0.3 * 0.5);
  assert.equal(openerProbability(s, { how: (how + 1) % 168, cfg, scale: 1 }), 0, 'another hour of the week: its own rate');
  assert.equal(openerProbability(s, { how, cfg: cfgOf({ scale: 1000 }), scale: 1 }), 1);
  assert.equal(openerProbability(null, { how, cfg, scale: 1 }), 0, 'no stats: no opener');
  assert.equal(quietNeededMs(stats('x', 1, 90), cfg), 90 * MIN, 'the median quiet gap when longer than quietMin');
  assert.equal(quietNeededMs(stats('x', 1, 10), cfg), 45 * MIN, 'quietMin 45 otherwise');
});

test('fires only when the channel is quiet long enough AND a human posted on the server ≤ 120 min ago', () => {
  const fire = initiativeTick(input());
  assert.equal(fire.fired.length, 2, 'P = 1: one opener per channel, never two personas in one channel');
  assert.deepEqual(new Set(fire.fired.map((f) => f.channelId)), new Set([CH, CH2]));
  assert.equal(new Set(fire.fired.map((f) => f.personaId)).size, 2, 'at most one opener per persona in a tick');
  assert.ok(fire.fired.every((f) => f.p === 1 && f.quietMs === 3 * HOUR));
  // no persona has priority: over many minutes each one gets to open
  /** @type {Set<string>} */
  const first = new Set();
  for (let m = 0; m < 60; m++) first.add(initiativeTick(input({ now: T0 + m * MIN })).fired[0].personaId);
  assert.deepEqual([...first].sort(), ['autre', 'exemple', 'tiers']);

  const notQuiet = initiativeTick(input({
    channels: input().channels.map((c) => ({ ...c, lastSpeechTs: T0 - 44 * MIN })),
  }));
  assert.equal(notQuiet.fired.length, 0);
  assert.ok((notQuiet.gates['not-quiet'] ?? 0) > 0);

  const longMedian = input();
  longMedian.personas = longMedian.personas.map((p) => ({ ...p, stats: stats(p.id, 200, 240) }));
  assert.equal(initiativeTick(longMedian).fired.length, 0, '3 h of quiet < the person’s 4 h median gap');

  assert.equal(initiativeTick(input({ presence: { status: () => 'online', lastHumanPostTs: () => T0 - 121 * MIN } })).reason, 'no-human');
  assert.equal(initiativeTick(input({ presence: { status: () => 'online', lastHumanPostTs: () => null } })).reason, 'no-human');
  assert.equal(initiativeTick(input({ presence: { status: () => 'online', lastHumanPostTs: () => T0 - 120 * MIN } })).fired.length, 2);

  const never = input({ channels: input().channels.map((c) => ({ ...c, lastSpeechTs: null })) });
  assert.ok(initiativeTick(never).fired.every((f) => f.quietMs === Infinity), 'a channel with nothing in it is quiet');
});

test('never in a muted or distressed channel, nor while a human types, nor during the cooldown or a live opener', () => {
  const chans = input().channels;
  for (const [field, value, gate] of /** @type {const} */ ([
    ['silenced', true, 'channel-silenced'],
    ['cooldown', true, 'channel-cooldown'],
    ['initiativeLive', true, 'channel-live'],
    ['lastTypingTs', T0 - TYPING_QUIET_MS, 'channel-typing'],
  ])) {
    const r = initiativeTick(input({ channels: [{ ...chans[0], [field]: value }, chans[1]] }));
    assert.deepEqual(r.fired.map((f) => f.channelId), [CH2], `${field}: only the other channel`);
    assert.equal(r.gates[gate], 1);
  }
  const typedLongAgo = initiativeTick(input({ channels: [{ ...chans[0], lastTypingTs: T0 - TYPING_QUIET_MS - 1 }, chans[1]] }));
  assert.equal(typedLongAgo.fired.length, 2, 'typing more than 2 min ago does not hold it');
});

test('persona gates: offline, disabled, not allowed in the channel, the Director’s gates (muted, busy, caps)', () => {
  /** @param {import('../../src/core/initiative').InitiativeDecision} r */
  const who = (r) => r.fired.map((f) => f.personaId).sort();
  const offline = initiativeTick(input({ presence: { status: (p) => (p === 'autre' ? 'idle' : 'online'), lastHumanPostTs: () => T0 } }));
  assert.deepEqual(who(offline), ['exemple', 'tiers']);
  assert.equal(offline.gates.offline, 1);

  const disabled = input();
  disabled.personas = disabled.personas.map((p) => ({ ...p, enabled: p.id !== 'autre' }));
  assert.deepEqual(who(initiativeTick(disabled)), ['exemple', 'tiers']);

  for (let m = 0; m < 20; m++) {
    const notAllowed = initiativeTick(input({ now: T0 + m * MIN, allowed: (p, ch) => !(p === 'autre' && ch === CH) }));
    assert.equal(notAllowed.fired.length, 2);
    assert.ok(!notAllowed.fired.some((f) => f.personaId === 'autre' && f.channelId === CH));
  }

  const muted = initiativeTick(input({ gate: (p, ch) => (ch === CH ? 'muted' : null) }));
  assert.deepEqual(muted.fired.map((f) => f.channelId), [CH2]);
  assert.ok(muted.gates.muted >= 1);

  const idle = input({ presence: { status: () => 'idle', lastHumanPostTs: () => T0 } });
  assert.equal(initiativeTick(idle).fired.length, 0, '§16: only `online` bots open by default');
  assert.equal(initiativeTick({ ...idle, statuses: ['online', 'idle'] }).fired.length, 2, 'the statuses knob (pending a config field)');

  const zero = input({ rate: 0 });
  assert.equal(initiativeTick(zero).fired.length, 0);
  assert.equal(initiativeTick(zero).gates['rate-zero'], 3);
});

test('daily caps: persona < personaPerDay, server < serverPerDay (counted as the openers fire within a tick)', () => {
  const personaFull = initiativeTick(input({ counters: { persona: (p) => (p === 'autre' ? 2 : 0), server: () => 0 } }));
  assert.deepEqual(personaFull.fired.map((f) => f.personaId).sort(), ['exemple', 'tiers']);
  assert.equal(personaFull.gates['persona-day'], 1);

  assert.equal(initiativeTick(input({ counters: { persona: () => 0, server: () => 6 } })).reason, 'server-day');
  const oneLeft = initiativeTick(input({ counters: { persona: () => 0, server: () => 5 } }));
  assert.equal(oneLeft.fired.length, 1, 'the server cap also counts the openers of this very tick');

  const cfg = cfgOf({ serverPerDay: 1 });
  assert.equal(initiativeTick(input({ cfg })).fired.length, 1);
  assert.equal(initiativeTick(input({ cfg: cfgOf({ personaPerDay: 0 }) })).fired.length, 0);
});

test('global switches: disabled, breaker open, budget ≥ 100 % (addressed only)', () => {
  assert.equal(initiativeTick(input({ cfg: cfgOf({ enabled: false }) })).reason, 'disabled');
  assert.equal(initiativeTick(input({ breakerOpen: true })).reason, 'breaker');
  assert.equal(initiativeTick(input({ budgetLevel: 2 })).reason, 'budget');
  assert.equal(initiativeTick(input({ budgetLevel: 3 })).reason, 'budget');
});

test('the draw: one per (persona, channel, minute), reproducible; the firing rate matches P', () => {
  const rate = 1.2; // per hour → P = 1.2/60 × 0.3 = 0.006 per minute and channel
  const P = (rate / 60) * 0.3;
  const a = initiativeTick(input({ rate: 20 }));
  const b = initiativeTick(input({ rate: 20 }));
  assert.deepEqual(a, b, 'same inputs, same draws');
  let fired = 0;
  const minutes = 15_000;
  const t = input({ rate });
  t.personas = [t.personas[0]];
  const ch = { ...t.channels[0] };
  t.channels = [ch];
  t.presence = { status: () => 'online', lastHumanPostTs: () => t.now };
  for (let m = 0; m < minutes; m++) {
    t.now = T0 + m * MIN;
    ch.lastSpeechTs = t.now - 3 * HOUR;
    fired += initiativeTick(t).fired.length;
  }
  const expected = minutes * P;
  assert.ok(Math.abs(fired - expected) < 4 * Math.sqrt(expected), `fired ${fired} vs expected ${expected.toFixed(1)}`);
});

test('seed windows: Paris local time, wrapping past midnight; mode seeds come after the persona’s', () => {
  // T0 = 21:00 in Paris
  assert.equal(inWindow(['18:00', '23:00'], T0, TZ), true);
  assert.equal(inWindow(['21:01', '23:00'], T0, TZ), false);
  assert.equal(inWindow(['22:00', '02:00'], T0, TZ), false);
  assert.equal(inWindow(['20:00', '02:00'], T0, TZ), true);
  assert.equal(inWindow(['22:00', '02:00'], T0 + 4 * HOUR, TZ), true, '01:00 is inside 22:00 → 02:00');
  assert.equal(inWindow(['00:00', '00:00'], T0, TZ), true, 'equal bounds: all day');
  assert.equal(inWindow(['25:00', '02:00'], T0, TZ), false, 'invalid bound: never');
  assert.deepEqual(activeSeeds([
    { between: ['18:00', '23:00'], seed: 'propose une partie' },
    { between: ['08:00', '12:00'], seed: 'parle du café' },
  ], ['une graine du mode'], T0, TZ), ['propose une partie', 'une graine du mode']);
});

test('plan deadline: decodes persona/memory.js expiryOf for dated plans only (coupling pinned here)', () => {
  const now = T0 - 2 * DAY;
  const dated = expiryOf('plans', '2026-10-05', now, 60);
  assert.equal(planDeadlineUtc({ category: 'plans', expiresAt: /** @type {number} */ (dated) }), parseDeadline('2026-10-05'));
  assert.equal(planDeadlineUtc({ category: 'plans', expiresAt: /** @type {number} */ (expiryOf('plans', null, now, 60)) }), null, 'undated plan');
  assert.equal(planDeadlineUtc({ category: 'jeux', expiresAt: /** @type {number} */ (dated) }), null, 'not a plan');
  assert.equal(localDayUtc(T0, TZ), Date.UTC(2026, 9, 5));
  assert.equal(localDayUtc(Date.UTC(2026, 9, 5, 22, 30), TZ), Date.UTC(2026, 9, 6), '00:30 in Paris is already the next day');
});

test('hooks: a plan due today first (never the twin’s), then an open question ≤ 24 h old, then a seed', () => {
  const now = T0;
  const dueToday = /** @type {number} */ (expiryOf('plans', '2026-10-05', now - DAY, 60));
  const dueTomorrow = /** @type {number} */ (expiryOf('plans', '2026-10-06', now - DAY, 60));
  const rng = makeRng('hooks');
  const summary = { ts: now - 2 * HOUR, stale: false, data: { questions_ouvertes: ['qui vient au tournoi samedi ?'] } };
  const base = { summary, seeds: ['propose une partie'], twinPersonId: 'camille', now, timeZone: TZ, rng };

  const plan = pickHook({ ...base, facts: [
    { subject: 'alex', category: 'plans', text: 'va au cinéma ce soir', expiresAt: dueToday },
    { subject: 'sam', category: 'plans', text: 'part en vacances', expiresAt: dueTomorrow },
  ] });
  assert.deepEqual(plan, { kind: 'plan', subject: 'alex', text: 'va au cinéma ce soir' });
  assert.match(openerCue({ hook: plan, subjectName: 'Alex', ping: null }),
    /^ Piste si ça te dit : Alex va au cinéma ce soir \(c’est prévu pour aujourd’hui ; aucun engagement de ta part\)\.$/,
    'a plan hook carries the no-commitment reminder (A10.4 f): the opener plan has no real-world scene');

  const twinOnly = pickHook({ ...base, facts: [{ subject: 'camille', category: 'plans', text: 'a un rendez-vous', expiresAt: dueToday }] });
  assert.equal(twinOnly?.kind, 'question', 'a plan of the persona’s own twin is never a hook (§8.7)');
  assert.match(openerCue({ hook: twinOnly, ping: null }), /une question restée sans réponse ici, « qui vient au tournoi samedi \? »/);

  const old = pickHook({ ...base, facts: [], summary: { ...summary, ts: now - QUESTION_MAX_AGE_MS - 1 } });
  assert.deepEqual(old, { kind: 'seed', text: 'propose une partie' });
  const stale = pickHook({ ...base, facts: [], summary: { ...summary, stale: true } });
  assert.equal(stale?.kind, 'seed', 'a stale summary is never read');
  assert.equal(pickHook({ ...base, facts: [], summary: null, seeds: [] }), null);
  assert.equal(openerCue({ hook: null, ping: null }), '');
});

test('ping rule: only at the opener ping rate ≥ 5 %, only a human active ≤ 24 h, never the twin, by affinity', () => {
  const now = T0;
  const candidates = [
    { personId: 'camille', userId: '100000000000000021', name: 'Camille', lastPostTs: now - HOUR },
    { personId: 'alex', userId: '100000000000000022', name: 'Alex', lastPostTs: now - 2 * HOUR },
    { personId: 'sam', userId: '100000000000000023', name: 'Sam', lastPostTs: now - PING_ACTIVE_MS - 1 },
    { personId: 'lea', userId: '100000000000000024', name: 'Léa', lastPostTs: null },
  ];
  const base = { candidates, twinPersonId: 'camille', affinity: { alex: 1.4 }, now };
  assert.equal(pickPing({ ...base, pingRate: 0.049, rng: makeRng('p0') }), null, 'a rate under 5 % never pings');
  let pings = 0;
  for (let i = 0; i < 2000; i++) {
    const p = pickPing({ ...base, pingRate: 0.2, rng: makeRng(`p${i}`) });
    if (!p) continue;
    pings++;
    assert.equal(p.personId, 'alex', 'the only active non-twin human');
  }
  assert.ok(Math.abs(pings / 2000 - 0.2) < 0.04, `drawn at the ping rate (${pings}/2000)`);
  assert.equal(pickPing({ ...base, candidates: candidates.filter((c) => c.personId !== 'alex'), pingRate: 1, rng: makeRng('p1') }), null);
  assert.equal(openerCue({ hook: { kind: 'seed', text: 'propose une partie' }, ping: { name: 'Alex' } }),
    ' Piste si ça te dit : propose une partie. Tu peux interpeller @Alex.');

  // affinity weights the choice between active humans
  const two = [...candidates, { personId: 'zoe', userId: '100000000000000025', name: 'Zoé', lastPostTs: now - HOUR }];
  let alex = 0;
  let n = 0;
  for (let i = 0; i < 3000; i++) {
    const p = pickPing({ ...base, candidates: two, affinity: { alex: 3, zoe: 1 }, pingRate: 1, rng: makeRng(`w${i}`) });
    if (!p) continue;
    n++;
    if (p.personId === 'alex') alex++;
  }
  assert.ok(Math.abs(alex / n - 0.75) < 0.04, `affinity 3 vs 1 → 75 % (${(alex / n).toFixed(3)})`);
});

test('counter names hold no "#" (store CounterRepo rule)', () => {
  for (const name of [COUNTERS.persona('exemple'), COUNTERS.server, COUNTERS.channel(CH)]) assert.ok(!name.includes('#'));
});

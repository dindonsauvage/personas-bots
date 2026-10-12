'use strict';
/** turnTaking (SPEC §8.3, §8.4, §8.5): model loading, chain cap, decide gates and policy. Synthetic data only. */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  loadModel, logitOf, hazardOf, scaleToChainCap, fallbackPlan, FALLBACK_MODEL, H_MAX,
} = require('../../src/core/turnTaking');
const { FEATURE_NAMES } = require('../../src/core/features');
const { TurnTakingModelSchema } = require('../../src/data/schemas');
const { createLogger } = require('../../src/obs/log');
const { makeRng } = require('../../src/core/rng');
const { makeDecideKit, makeModel, makeStats, U } = require('./helpers');

/** @param {Partial<Record<string, number>>} values */
const vec = (values) => Float64Array.from(FEATURE_NAMES, (n) => values[n] ?? 0);
const sigmoid = (/** @type {number} */ v) => 1 / (1 + Math.exp(-v));

test('model: the hand-set prior is used only when the file is missing, with a warning', () => {
  /** @type {string[]} */
  const lines = [];
  const log = createLogger({ level: 'debug', sink: (l) => lines.push(l) });
  const m = loadModel(null, { log });
  assert.equal(m.fallback, true);
  assert.equal(lines.filter((l) => l.includes('a priori')).length, 1);
  assert.doesNotThrow(() => TurnTakingModelSchema.parse(FALLBACK_MODEL));
  // idle persona, nobody addressed: about 2 % per settled burst
  assert.ok(Math.abs(hazardOf(m, 'camille', vec({})) - sigmoid(-3.9)) < 1e-12);
  // a mention with a question: likely
  assert.ok(hazardOf(m, 'camille', vec({ addr: 1, question: 1 })) > 0.75);
  // someone else addressed, laugh-only burst: very unlikely
  assert.ok(hazardOf(m, 'camille', vec({ addrOther: 1, laughOnly: 1 })) < 0.005);
  const fitted = loadModel(makeModel(), { log });
  assert.equal(fitted.fallback, false);
});

test('model: a fitted file is aligned by feature name, standardized, with per-person intercepts and deltas', () => {
  const names = [...FEATURE_NAMES].reverse();
  const json = {
    ...makeModel(),
    features: names,
    norm: { mean: names.map((n) => (n === 'addr' ? 0.2 : 0)), sd: names.map((n) => (n === 'addr' ? 0.5 : n === 'heat' ? 0 : 1)) },
    w: names.map((n) => (n === 'addr' ? 2 : n === 'heat' ? 1 : n === 'aff' ? -1 : 0)),
    persons: { camille: { b: 0.5, delta: { addr: 1, aff: 0.5, engaged: 2 } } },
    defaultPerson: { b: -2 },
  };
  const m = loadModel(json);
  const x = vec({ addr: 0.7, heat: 2, aff: 0.3, engaged: 1 });
  const zAddr = (0.7 - 0.2) / 0.5;
  // heat has sd 0 in the file: treated as 1
  const shared = 2 * zAddr + 1 * 2 - 1 * 0.3;
  assert.ok(Math.abs(logitOf(m, 'alex', x) - (-2 + shared)) < 1e-12, 'unknown person: default intercept, no delta');
  assert.ok(Math.abs(logitOf(m, 'camille', x) - (0.5 + shared + 1 * zAddr + 0.5 * 0.3 + 2 * 1)) < 1e-12);
});

test('model: an invalid file is an error, never a silent fallback', () => {
  const bad = { ...makeModel(), w: [1, 2, 3] };
  assert.throws(() => loadModel(bad), /turntaking\.json invalide/);
  assert.throws(() => loadModel({ version: 2 }), /invalide/);
});

test('scaleToChainCap: P(any) ≤ cap, non-addressed hazards scaled first', () => {
  const pAny = (/** @type {number[]} */ h) => 1 - h.reduce((p, v) => p * (1 - v), 1);
  // already under the cap: unchanged
  assert.deepEqual(scaleToChainCap([0.1, 0.2], [false, false], 0.6), [0.1, 0.2]);
  // non-addressed first: the addressed one keeps its hazard
  const a = scaleToChainCap([0.5, 0.5, 0.4], [true, false, false], 0.6);
  assert.equal(a[0], 0.5);
  assert.ok(pAny(a) <= 0.6 + 1e-12 && pAny(a) > 0.6 - 1e-6);
  assert.ok(Math.abs(a[1] / a[2] - 0.5 / 0.4) < 1e-9, 'one common factor');
  // addressed alone above the cap: the others go to 0, the addressed ones are scaled
  const b = scaleToChainCap([0.9, 0.3], [true, false], 0.15);
  assert.equal(b[1], 0);
  assert.ok(Math.abs(pAny(b) - 0.15) < 1e-6);
  // random property
  const rng = makeRng('scale-prop');
  for (let i = 0; i < 2000; i++) {
    const n = 1 + Math.floor(rng.u() * 6);
    const h = Array.from({ length: n }, () => rng.u() * 0.97);
    const addr = Array.from({ length: n }, () => rng.u() < 0.3);
    const cap = rng.u();
    const out = scaleToChainCap(h, addr, cap);
    assert.ok(pAny(out) <= Math.max(cap, 0) + 1e-9, `P(any) ${pAny(out)} > ${cap}`);
    out.forEach((v, j) => assert.ok(v <= h[j] + 1e-12 && v >= 0));
    const pAddr = pAny(h.filter((_, j) => addr[j]));
    if (pAddr <= cap) h.forEach((v, j) => { if (addr[j]) assert.equal(out[j], v); });
  }
});

test('decide: channel gates (muted, distress, chain caps, human idle)', () => {
  const k = makeDecideKit();
  const human = k.post('alex', '@Camille (bot) salut', { mentions: [U.botExemple] });
  assert.equal(k.tick([human], { channelState: { muted: true } }).trace.reason, 'muted');
  assert.equal(k.tick([human], { channelState: { distressUntil: human.ts + 30 * 60_000 } }).trace.reason, 'distress');
  assert.equal(k.tick([human], { channelState: { distressUntil: human.ts - 1 } }).trace.reason, 'winner exemple');

  const bot = k.post({ persona: 'exemple' }, '@Alex (bot) et toi', { mentions: [U.botAutre] });
  assert.equal(k.tick([bot], { channelState: { k: 4 } }).trace.reason, 'chain-cap');
  assert.equal(k.tick([bot], { channelState: { k: 1, botMsgsSinceHuman: 6 } }).trace.reason, 'chain-cap');
  const idle = { k: 1, lastHumanTs: bot.ts - 21 * 60_000 };
  assert.equal(k.tick([bot], { channelState: idle }).trace.reason, 'human-idle');
  assert.notEqual(k.tick([bot], { channelState: { ...idle, initiativeActive: true } }).trace.reason, 'human-idle');
  // a human burst is never stopped by the chain caps
  assert.equal(k.tick([human], { channelState: { k: 9, botMsgsSinceHuman: 9 } }).trace.reason, 'winner exemple');
  // a teacher-forced turn (sim shadow) is a human for chains
  const tf = k.post({ persona: 'autre' }, '@Camille (bot) alors', { mentions: [U.botExemple], teacherForced: true });
  assert.equal(k.tick([tf], { channelState: { k: 9, botMsgsSinceHuman: 9 } }).botBurst, false);
});

test('decide: persona gates (external, author, breaker, budget ladder)', () => {
  const k = makeDecideKit();
  const ping = k.post('lea', '@Camille (bot) tu dis quoi', { mentions: [U.botExemple] });
  const d1 = k.tick([ping], { gate: (p) => (p === 'exemple' ? 'busy' : null) });
  assert.equal(d1.trace.cands?.exemple.gate, 'busy');
  assert.equal(d1.claims.length, 0);

  const own = k.post({ persona: 'exemple' }, 'moi je dis rien');
  assert.equal(k.tick([own], { channelState: { k: 1 } }).trace.cands?.exemple.gate, 'author');

  const br = k.tick([ping], { breakerOpen: true });
  for (const p of ['exemple', 'autre', 'tiers']) assert.equal(br.trace.cands?.[p].gate, 'breaker');
  assert.equal(br.claims.length, 0);

  const off = k.tick([ping], { budgetLevel: 3 });
  for (const p of ['exemple', 'autre', 'tiers']) assert.equal(off.trace.cands?.[p].gate, 'llm-off');

  const two = k.tick([ping], { budgetLevel: 2 });
  assert.equal(two.trace.cands?.exemple.gate, null, 'explicitly addressed (w ≥ 0.9) still answers');
  assert.equal(two.trace.cands?.autre.gate, 'budget');
  assert.equal(two.claims[0]?.personaId, 'exemple');

  // level 1: chattiness × 0.5 (fallback prior: unaddressed hazards are below the cap)
  const p = makeDecideKit({ model: null });
  const open = p.post('lea', 'qqn a vu le match hier ?');
  const h0 = /** @type {number} */ (p.tick([open], { budgetLevel: 0 }).trace.cands?.tiers.h);
  const h1 = /** @type {number} */ (p.tick([open], { budgetLevel: 1 }).trace.cands?.tiers.h);
  assert.ok(Math.abs(h1 - h0 / 2) < 1e-3, `${h1} vs ${h0}/2`);
});

test('decide: twin multipliers and the "answer when pinged" floor', () => {
  const k = makeDecideKit();
  const ping = k.post('lea', '@Camille (bot) t’en penses quoi', { mentions: [U.botExemple] });
  const h0 = sigmoid(-7 + 12);
  /** @param {'HERE'|'ELSEWHERE'|'AWAY'} tw @param {Partial<{ engaged: boolean, status: 'online'|'idle'|'invisible' }>} [pr] */
  const hFor = (tw, pr = {}) => k.tick([ping], {
    presence: {
      twinState: () => tw, engaged: () => pr.engaged ?? false, status: () => pr.status ?? 'online', spokeInOtherChannelWithin: () => false,
    },
  }).trace.cands?.exemple.h;
  assert.ok(Math.abs(/** @type {number} */ (hFor('HERE')) - Math.round(h0 * 0.8 * 1e4) / 1e4) < 2e-4, 'HERE + explicit bot address × 0.8');
  assert.equal(hFor('ELSEWHERE'), 0.6, 'ELSEWHERE × 0.4, then the floor answerWhenAddressedEngaged = 0.6');
  assert.equal(hFor('ELSEWHERE', { status: 'invisible' }), Math.round(h0 * 0.4 * 1e4) / 1e4, 'no floor when away and not engaged');
  assert.equal(hFor('AWAY'), H_MAX);

  // AWAY in a real-life scene, name only: × 0.05 (and the name reaches the bot at 0.7 × 0.2)
  const rw = k.post('lea', 'camille, tu viens ce soir au resto ?');
  const d = k.tick([rw]);
  assert.equal(d.trace.addr?.bots.exemple.why, 'name');
  assert.ok(Math.abs(d.trace.addr.bots.exemple.w - 0.14) < 1e-9);
  const hRw = sigmoid(-7 + 12 * 0.14) * 0.05;
  assert.ok(Math.abs(/** @type {number} */ (d.trace.cands?.exemple.h) - hRw) < 1e-4);

  // with a twin HERE, the floor never applies
  const weak = makeDecideKit({ model: makeModel({ addr: 0 }, -7) });
  const p2 = weak.post('lea', '@Camille (bot) yo', { mentions: [U.botExemple] });
  const here = weak.tick([p2], { presence: { twinState: () => 'HERE', engaged: () => true, status: () => 'online', spokeInOtherChannelWithin: () => false } });
  assert.ok(/** @type {number} */ (here.trace.cands?.exemple.h) < 0.01);
  const away = weak.tick([p2], { presence: { twinState: () => 'AWAY', engaged: () => true, status: () => 'idle', spokeInOtherChannelWithin: () => false } });
  assert.equal(away.trace.cands?.exemple.h, 0.6, 'engaged: the floor applies');
});

test('decide: attention, bot share, ping-pong, mode clamp, scales and chattiness', () => {
  const k = makeDecideKit({ model: null });
  const open = k.post('lea', 'qqn a vu le match hier ?');
  const base = /** @type {number} */ (k.tick([open]).trace.cands?.tiers.h);
  /** @param {Parameters<typeof k.tick>[1]} over */
  const h = (over) => /** @type {number} */ (k.tick([open], over).trace.cands?.tiers.h);
  const near = (/** @type {number} */ a, /** @type {number} */ b) => assert.ok(Math.abs(a - b) < 2e-4, `${a} ≠ ${b}`);
  const elsewhere = { twinState: () => /** @type {const} */ ('AWAY'), engaged: () => false, status: () => /** @type {const} */ ('online'), spokeInOtherChannelWithin: () => true };
  near(h({ presence: elsewhere }), base); // A9.1: attention.factor defaults to 1
  near(h({ presence: elsewhere, cfg: { ...k.global.turnTaking, attention: { otherChannelMin: 5, factor: 0.3 } } }), base * 0.3);
  near(h({ channelState: { botShare: 0.8, humansPresent: true } }), base * 0.3);
  near(h({ channelState: { botShare: 0.8, humansPresent: false } }), base);
  near(h({ mode: () => ({ id: 'test', adjustHazard: () => 100 }) }), base * 4);
  near(h({ mode: () => ({ id: 'test', adjustHazard: () => 0 }) }), base * 0.25);
  near(h({ mode: () => ({ id: 'test', adjustHazard: () => NaN }) }), base);
  near(h({ cfg: { ...k.global.turnTaking, chattiness: 0.5 } }), base * 0.5);
  const scaled = makeDecideKit({ model: null, scales: { speak: 2 } });
  const open2 = scaled.post('lea', 'qqn a vu le match hier ?');
  near(/** @type {number} */ (scaled.tick([open2]).trace.cands?.tiers.h), base * 2);

  const bot = k.post({ persona: 'exemple' }, 'moi je l’ai vu');
  const hb = (/** @type {boolean} */ pp) => /** @type {number} */ (k.tick([bot], { channelState: { k: 1, pingPong: pp } }).trace.cands?.tiers.h);
  near(hb(true), hb(false) * 0.3);
});

test('decide: competing hazards, crossed message, determinism and claim drafts', () => {
  const eager = makeModel({}, 6);
  /** @param {import('../../src/types').PersonStats} s */
  const close = (s) => {
    s.overlapRate = 1;
    s.latency.cold = s.latency.cold.map((_, i) => 10_000 + i * 50);
  };
  const k = makeDecideKit({ model: eager, stats: { exemple: close, autre: close, tiers: close } });
  const m = k.post('lea', 'bon on fait quoi ce soir');
  const cfg = { ...k.global.turnTaking, overlapProbMax: 1 };
  const d = k.tick([m], { cfg });
  assert.equal(d.claims.length, 2, 'maxSpeakersPerTick');
  assert.equal(d.claims[0].forceReply, false);
  assert.equal(d.claims[1].forceReply, true, 'a crossed message always replies');
  assert.ok(d.claims[0].L <= d.claims[1].L, 'the fastest latency wins');
  const dropped = Object.entries(d.trace.cands ?? {}).filter(([, c]) => c.claim === null).map(([p]) => p);
  assert.equal(dropped.length, 1, 'the third one waits for the next tick');
  for (const c of d.claims) {
    assert.equal(c.sendAt, m.ts + c.L);
    assert.ok(c.L >= 2000 && c.L <= 300_000);
    assert.equal(c.anchorId, m.id);
    assert.equal(c.cond, 'cold');
    assert.equal(c.plan.twin, 'AWAY');
    assert.equal(c.createdSeq, m.seq);
  }
  // same inputs, same decision
  const again = k.tick([m], { cfg });
  assert.deepEqual(again.claims, d.claims);
  assert.deepEqual(again.trace, d.trace);
  const single = k.tick([m], { cfg: { ...cfg, maxSpeakersPerTick: 1 } });
  assert.equal(single.claims.length, 1);
});

test('decide: late answers for an addressed persona that did not answer (§8.5)', () => {
  const k = makeDecideKit({ stats: { exemple: (s) => { s.latency.late.rate = 1; } } });
  const ping = k.post('lea', '@Camille (bot) tu réponds jamais', { mentions: [U.botExemple] });
  const d = k.tick([ping], { gate: (p) => (p === 'exemple' ? 'busy' : null) });
  assert.equal(d.lateAnswers.length, 1);
  const l = d.lateAnswers[0];
  assert.equal(l.personaId, 'exemple');
  assert.equal(l.anchorId, ping.id);
  assert.ok(l.delayMs >= 5 * 60_000 && l.delayMs <= 9 * 3_600_000, `${l.delayMs}`);
  assert.equal(d.trace.cands?.exemple.lateMs, l.delayMs);
  // muted or not allowed: no late answer
  assert.equal(k.tick([ping], { gate: (p) => (p === 'exemple' ? 'muted' : null) }).lateAnswers.length, 0);
  const off = makeDecideKit({ config: { turnTaking: { lateAnswer: { enabled: false } } }, stats: { exemple: (s) => { s.latency.late.rate = 1; } } });
  const p2 = off.post('lea', '@Camille (bot) tu réponds jamais', { mentions: [U.botExemple] });
  assert.equal(off.tick([p2], { gate: (p) => (p === 'exemple' ? 'busy' : null) }).lateAnswers.length, 0);
});

test('decide: a bot message landing in a human burst does not make it a bot burst (no chain cap on the human ping)', () => {
  const k = makeDecideKit();
  const ping = k.post('lea', '@Camille (bot) t’en dis quoi', { mentions: [U.botExemple] });
  // a part another bot was already typing lands 1 s later, before the settle
  const inFlight = k.post({ persona: 'autre' }, 'bon moi je file', { gapMs: 1000 });
  const d = k.tick([ping, inFlight], { channelState: { k: 1 } });
  assert.equal(d.botBurst, false);
  assert.equal(d.trace.cands?.exemple.h, H_MAX, 'the ping keeps its hazard (not scaled to c_1 = 0.6)');
  assert.equal(d.trace.cands?.autre.gate, 'author', 'the bot that just posted still does not answer itself');
  // a burst of bot messages only is a bot burst
  const b2 = k.post({ persona: 'tiers' }, 'et moi aussi', { gapMs: 1000 });
  assert.equal(k.tick([inFlight, b2], { channelState: { k: 1 } }).botBurst, true);
});

test('decide: no late answer for a bot’s unanswered ping (it would bypass the chain caps)', () => {
  const k = makeDecideKit({ stats: { exemple: (s) => { s.latency.late.rate = 1; } } });
  const botPing = k.post({ persona: 'autre' }, '@Camille (bot) et toi t’en penses quoi', { mentions: [U.botExemple] });
  const d = k.tick([botPing], { channelState: { k: 1 }, gate: (p) => (p === 'exemple' ? 'busy' : null) });
  assert.equal(d.botBurst, true);
  assert.equal(d.lateAnswers.length, 0);
  // the same ping from a human is answered later
  const humanPing = k.post('lea', '@Camille (bot) et toi t’en penses quoi', { mentions: [U.botExemple] });
  assert.equal(k.tick([humanPing], { gate: (p) => (p === 'exemple' ? 'busy' : null) }).lateAnswers.length, 1);
});

test('fallbackPlan: §13.1 rules on the stats', () => {
  const stats = makeStats('camille');
  const scene = /** @type {any} */ ({ realWorld: true });
  const rng = makeRng('plan');
  const plans = Array.from({ length: 300 }, (_, i) => fallbackPlan(stats, { ctxType: 'addressed', scene, twin: 'AWAY', anchorLabel: 'Léa' }, rng.fork(i)));
  for (const p of plans) {
    assert.ok(['XS', 'S', 'M', 'L', 'XL'].includes(p.bucket));
    assert.ok(p.parts >= 1 && p.parts <= 4);
    assert.equal(p.noCommit, true);
    assert.equal(p.reasonText, 'Léa te parle');
    assert.equal(p.estChars, stats.length.medianCharsByBucket[p.bucket]);
  }
  const here = fallbackPlan(stats, { ctxType: 'late', scene, twin: 'HERE', anchorLabel: 'Léa', durationText: '2 h' }, rng);
  assert.equal(here.noCommit, false);
  assert.equal(here.reasonText, "Léa t'a parlé il y a 2 h, tu reviens seulement maintenant");
  // scales.length shifts the buckets toward long messages
  const longer = Array.from({ length: 300 }, (_, i) => fallbackPlan(stats, { ctxType: 'statement', scene, twin: 'AWAY', scales: { length: 3 } }, rng.fork('l', i)));
  const idx = (/** @type {string} */ b) => ['XS', 'S', 'M', 'L', 'XL'].indexOf(b);
  const mean = (/** @type {{ bucket: string }[]} */ ps) => ps.reduce((s, p) => s + idx(p.bucket), 0) / ps.length;
  assert.ok(mean(longer) > mean(plans) + 0.5);
});

test('decide: a bot addressed by name or @ that drew a reply is never dropped for a faster one', () => {
  const eager = makeModel({}, 6);
  const k = makeDecideKit({
    model: eager,
    stats: {
      exemple: (s) => { s.overlapRate = 0; s.latency.addressed = s.latency.addressed.map((_, i) => 90_000 + i * 50); },
      autre: (s) => { s.overlapRate = 0; s.latency.cold = s.latency.cold.map((_, i) => 5_000 + i * 50); },
      tiers: (s) => { s.overlapRate = 0; s.latency.cold = s.latency.cold.map((_, i) => 5_000 + i * 50); },
    },
  });
  const ping = k.post('lea', '@Camille (bot) tu viens ce soir ?', { mentions: [U.botExemple] });
  const d = k.tick([ping], { cfg: { ...k.global.turnTaking, overlapProbMax: 1 } });
  assert.equal(d.trace.cands?.exemple.fired, true);
  assert.equal(d.claims[0].personaId, 'exemple', 'the addressed bot wins although the others are faster');
  assert.equal(d.claims[0].forceReply, false);
  assert.ok(d.claims.every((c) => c.personaId === 'exemple'), 'a bot 85 s faster is out of the overlap window');
});

test('decide: config overlapAll lets every bot that drew a reply speak (up to maxSpeakersPerTick)', () => {
  const eager = makeModel({}, 6);
  const none = (/** @type {import('../../src/types').PersonStats} */ s) => { s.overlapRate = 0; };
  const k = makeDecideKit({ model: eager, stats: { exemple: none, autre: none, tiers: none } });
  const m = k.post('lea', 'bon on fait quoi ce soir');
  const base = { ...k.global.turnTaking, maxSpeakersPerTick: 5 };
  const fired = Object.values(k.tick([m], { cfg: base }).trace.cands ?? {}).filter((c) => c.fired).length;
  assert.ok(fired >= 2, `${fired}`);
  assert.equal(k.tick([m], { cfg: base }).claims.length, 1, 'default: the overlap draw (rate 0) keeps one');
  const all = k.tick([m], { cfg: { ...base, overlapAll: true } });
  assert.equal(all.claims.length, fired);
  assert.equal(all.claims.filter((c) => c.forceReply).length, fired - 1);
});

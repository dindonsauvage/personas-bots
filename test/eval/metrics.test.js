'use strict';
/**
 * eval/turns.js turn-taking metrics (§22.2) on SYNTHETIC run records: the statistics (AUC, Brier, ECE, KS, quantiles),
 * the shadow metrics (calibration of the live decision, volume, latency, multi-responders, settle) and the closed-run
 * metrics (chains, caps, bot share, cancels, [rien]). Ids are fake, no message text exists in the records.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const E = require('../../eval/turns');

test('auc, brier, ece, ks, quantile', () => {
  assert.equal(E.auc([0.1, 0.4, 0.35, 0.8], [0, 0, 1, 1]), 0.75);
  assert.equal(E.auc([0.5, 0.5], [0, 1]), 0.5, 'ties count half');
  assert.equal(E.auc([0.2, 0.3], [1, 1]), null, 'one class only');
  assert.equal(E.brier([1, 0], [1, 0]), 0);
  assert.equal(E.brier([0.5, 0.5], [1, 0]), 0.25);
  assert.ok(Math.abs(Number(E.ece([0.05, 0.05, 0.95, 0.95], [0, 0, 1, 1])) - 0.05) < 1e-12);
  assert.equal(E.ks([1, 2, 3], [1, 2, 3]), 0);
  assert.equal(E.ks([1, 2], [10, 20]), 1);
  assert.equal(E.ks([], [1]), null);
  assert.equal(E.quantile([1, 2, 3, 4], 0.5), 2.5);
  assert.equal(E.quantile([], 0.5), null);
});

const H = 300_000;
const T = 1_790_000_000_000;

/** A shadow run: two personas; "autre" answers the first burst at +20 s, nobody the second. */
function shadowRecords() {
  const run = {
    mode: 'shadow', from: '2026-09-14', to: '2026-09-14', fromTs: T, toTs: T + 3_600_000, horizonSec: 300,
    personas: [{ id: 'exemple', personId: 'camille' }, { id: 'autre', personId: 'alex' }],
  };
  const turns = [
    { id: 'm1', ch: 'c', ts: T + 1000, a: 'h:lea', sp: 1, rt: null },
    { id: 'm2', ch: 'c', ts: T + 21_000, a: 'tf:autre', sp: 1, rt: 'm1' },
    { id: 'm3', ch: 'c', ts: T + 25_000, a: 'tf:autre', sp: 1, rt: null },
    { id: 'm4', ch: 'c', ts: T + 900_000, a: 'h:lea', sp: 1, rt: null },
    { id: 'm5', ch: 'c', ts: T + 940_000, a: 'h:lea', sp: 1, rt: null },
  ];
  const ticks = [
    {
      id: 't1', ts: T + 7000, ch: 'c', why: 'settle', burst: ['m1'], end: T + 1000, author: 'lea', reason: 'winner autre', k: 0,
      cands: {
        exemple: { h0: 0.1, h: 0.1, u: 0.5, f: 0, tw: 'AWAY', w: 0, e: 0 },
        autre: { h0: 0.8, h: 0.8, u: 0.1, f: 1, tw: 'AWAY', w: 0.7, e: 1, c: 'addressed', L: 15_000, cl: 'c1' },
      },
    },
    { id: 't2', ts: T + 31_000, ch: 'c', why: 'settle', burst: ['m2', 'm3'], end: T + 25_000, author: 'autre', reason: 'silence', k: 0,
      cands: { exemple: { h0: 0.2, h: 0.2, u: 0.6, f: 0, tw: 'AWAY', w: 0, e: 0 }, autre: { g: 'author' } } },
    // a settle tick at +6 s inside Léa's real burst (she goes on 40 s later)
    { id: 't3', ts: T + 906_000, ch: 'c', why: 'settle', burst: ['m4'], end: T + 900_000, author: 'lea', reason: 'silence', k: 0,
      cands: { exemple: { h0: 0.3, h: 0.3, u: 0.9, f: 0, tw: 'AWAY', w: 0, e: 0 }, autre: { h0: 0.05, h: 0.05, u: 0.9, f: 0, tw: 'AWAY', w: 0, e: 1 } } },
  ];
  const claims = [{ id: 'c1', p: 'autre', ch: 'c', kind: 'reply', cond: 'addressed', L: 15_000, createdAt: T + 7000, sendAt: T + 16_000,
    state: 'sent', reason: null, parts: 1, trace: 't1', anchor: 'm1', sent: [T + 16_000] }];
  return { run, turns, ticks, claims };
}

test('shadow metrics (A11.7): with personaScales recorded in run.json, Σh/Σy is also given without the speak scale', () => {
  const { run, turns, ticks, claims } = shadowRecords();
  const m = E.shadowMetrics({ ...run, scales: { autre: { speak: 2, initiative: 1, reactions: 1 } } }, turns, ticks, claims);
  assert.equal(m.volumeA95.byPersona.autre.ratio, 0.85);
  assert.equal(m.volumeA95.byPersona.autre.speak, 2);
  assert.equal(m.volumeA95.byPersona.autre.ratioUnscaled, 0.425);
  assert.equal(m.volumeA95.byPersona.exemple.speak, 1);
});

test('shadow metrics: calibration of h against "speaks within H", volume, latency, multi-responders, settle', () => {
  const { run, turns, ticks, claims } = shadowRecords();
  const m = E.shadowMetrics(run, turns, ticks, claims);
  assert.equal(m.byPersona.autre.n, 2);
  assert.equal(m.byPersona.autre.nPos, 1);
  assert.equal(m.byPersona.autre.auc, 1);
  assert.equal(m.byPersona.autre.gates.author, 1);
  assert.equal(m.byPersona.exemple.n, 3);
  assert.equal(m.byPersona.exemple.nPos, 0);
  assert.equal(m.byPersona.exemple.auc, null, 'no positive: no AUC');
  assert.deepEqual(m.byPersona.autre.volume, { simPerHour: 1, realPerHour: 2, ratio: 0.5, sim: 1, real: 2 });
  assert.equal(m.volume.ratio, 0.5);
  assert.equal(m.latency.addressed.nReal, 1);
  assert.equal(m.latency.addressed.nSim, 1);
  assert.equal(m.latency.addressed.ks, 1, 'simulated 15 s vs real 20 s');
  assert.equal(m.multiResponder.ticks, 3);
  assert.equal(m.multiResponder.sim.multiRate, 0);
  assert.equal(m.settle.ticks, 3);
  assert.equal(m.settle.insideRealBurst, 1);
  assert.equal(m.settle.accuracy, 0.6667);
  assert.equal(m.gatesOriginal.settle, false);
  assert.equal(m.gates.calibration.ok, null, 'no persona with 300 positives');
  assert.equal(m.gates.calibrationMonthly, null);
  // A9.5 volume: Σh / Σy (autre: 0.8 + 0.05 over 1 positive), no persona with 50 positives → no verdict
  // (A11.7: no personaScales in this run, so the ratio without the speak scale is the same)
  assert.deepEqual(m.volumeA95.byPersona.autre, { sumH: 0.85, sumY: 1, ratio: 0.85, speak: 1, ratioUnscaled: 0.85, active: false });
  assert.equal(m.gates.volume, null);
  assert.equal(m.gates.volumeUnscaled, null);
  // A9.5 settle: the bot's send at +16 s lands between m1 (Léa) and m2 (Alex): not inside a burst; Alex's m2 neither
  assert.equal(m.interruption.bot.n, 1);
  assert.equal(m.interruption.bot.inside, 0);
  assert.equal(m.interruption.real.n, 2);
  assert.equal(m.gates.settle, true);
  assert.equal(H, 300_000);
});

test('closed metrics: chains, cap violations, bot share, cancels and [rien]', () => {
  const run = { mode: 'closed', startTs: T, maxChain: 4, caps: { personaPerHour: 12, channelPerHour: 30, serverPerHour: 60 } };
  const seq = ['h:lea', 'p:exemple', 'p:autre', 'p:autre', 'p:exemple', 'h:lea', 'p:tiers', 'p:exemple', 'p:autre', 'p:tiers', 'p:exemple', 'p:autre'];
  const turns = seq.map((a, i) => ({ id: `m${i}`, ch: 'c', ts: T + 1000 + i * 10_000, a, sp: 1, rt: null }));
  const ticks = [{ id: 't', ts: T, ch: 'c', why: 'settle', burst: [], end: T, author: 'x', reason: 'chain-cap', k: 4, cands: { exemple: { g: 'caps' } } }];
  const claims = [
    { id: 'a', p: 'exemple', ch: 'c', kind: 'reply', cond: 'cold', L: 1, createdAt: T, sendAt: T, state: 'cancelled', reason: 'stale', parts: 0, trace: 't', anchor: null, sent: [] },
    { id: 'b', p: 'autre', ch: 'c', kind: 'reply', cond: 'cold', L: 1, createdAt: T, sendAt: T, state: 'cancelled', reason: 'silence:rien', parts: 0, trace: 't', anchor: null, sent: [] },
    { id: 'c', p: 'tiers', ch: 'c', kind: 'reply', cond: 'cold', L: 1, createdAt: T, sendAt: T, state: 'sent', reason: null, parts: 1, trace: 't', anchor: null, sent: [T] },
  ];
  const m = E.closedMetrics(run, turns, ticks, claims);
  assert.deepEqual(m.chains, [3, 6], 'bot bursts between human turns (a run of one bot is one burst)');
  assert.equal(m.violations.chain, 1);
  assert.equal(m.botShare, 0.8333);
  assert.equal(m.maxBotMsgsWithoutHuman, 6);
  assert.deepEqual(m.cancels, { stale: 1, 'silence:rien': 1 });
  assert.equal(m.rien, 1);
  assert.equal(m.capHits.chainCap, 1);
  assert.equal(m.capHits.capsGate, 1);
  const agg = E.aggregateClosed([m, { ...m, chains: [1], violations: { chain: 0, botMsgs: 0, botMsgsSent: 0, personaPerHour: 0, channelPerHour: 0 } }]);
  assert.equal(agg.runs, 2);
  assert.equal(agg.runsWithViolation, 1);
  assert.equal(agg.gates.capViolations, true, 'A9.5: nothing posted over a cap (6 bot messages in a row is the cap itself)');
  assert.equal(agg.gatesOriginal.capViolations, false, 'plan time: a claim planned at k = maxChain');
  assert.equal(agg.runsWithPlanViolation, 1);
  assert.equal(agg.runsWithPostedViolation, 0);
  assert.deepEqual(agg.chainLength.distribution, { 1: 1, 3: 1, 6: 1 });
  assert.equal(agg.chainLength.max, 6);
  assert.equal(agg.rienRate, 0.5);
});

test('closed metrics: chain depth comes from the planning ticks; late answers to humans in a row break no cap (review fix)', () => {
  const run = { mode: 'closed', startTs: T, maxChain: 4, maxBotMsgsWithoutHuman: 6, caps: { personaPerHour: 12, channelPerHour: 30, serverPerHour: 60 } };
  /** @type {any[]} */
  const turns = [];
  /** @type {any[]} */
  const ticks = [];
  /** @type {any[]} */
  const claims = [];
  let n = 0;
  /** @param {string} a @param {number} ts */
  const turn = (a, ts) => {
    const id = `m${++n}`;
    turns.push({ id, ch: 'c', ts, a, sp: 1, rt: null });
    return id;
  };
  /** @param {string} p @param {number} k @param {string[]} burst @param {number} ts @param {string[]} sentIds @param {number[]} sentTs */
  const planned = (p, k, burst, ts, sentIds, sentTs) => {
    const id = `t${ticks.length + 1}`;
    const cl = `c${claims.length + 1}`;
    ticks.push({ id, ts, ch: 'c', why: 'settle', burst, end: ts - 1500, author: 'x', reason: `winner ${p}`, k, cands: { [p]: { h0: 0.5, h: 0.5, u: 0.1, f: 1, tw: 'AWAY', w: 0, e: 1, c: 'cold', L: 1000, cl } } });
    claims.push({ id: cl, p, ch: 'c', kind: 'reply', cond: 'cold', L: 1000, createdAt: ts, sendAt: sentTs[0], state: 'sent', reason: null, parts: sentIds.length, trace: id, anchor: null, sent: sentTs, ids: sentIds });
  };
  // episode 1: three humans in a row, each answered late by another bot (all planned at human ticks, k = 0)
  const h1 = turn('h:lea', T + 1000);
  const h2 = turn('u', T + 2000);
  const h3 = turn('h:sam', T + 3000);
  const b1 = turn('p:exemple', T + 60_000);
  const b2 = turn('p:autre', T + 61_000);
  const b3 = turn('p:tiers', T + 62_000);
  planned('exemple', 0, [h1], T + 8000, [b1], [T + 60_000]);
  planned('autre', 0, [h2], T + 9000, [b2], [T + 61_000]);
  planned('tiers', 0, [h3], T + 10_000, [b3], [T + 62_000]);
  // episode 2: a real bot→bot chain, depth 1 → 4 (k = 0, 1, 2, 3 at the planning ticks)
  const h4 = turn('h:lea', T + 600_000);
  const c1 = turn('p:exemple', T + 610_000);
  const c2 = turn('p:autre', T + 620_000);
  const c3 = turn('p:exemple', T + 630_000);
  const c4 = turn('p:autre', T + 640_000);
  planned('exemple', 0, [h4], T + 605_000, [c1], [T + 610_000]);
  planned('autre', 1, [c1], T + 612_000, [c2], [T + 620_000]);
  planned('exemple', 2, [c2], T + 622_000, [c3], [T + 630_000]);
  planned('autre', 3, [c3], T + 632_000, [c4], [T + 640_000]);
  const ok = E.closedMetrics(run, turns, ticks, claims);
  assert.deepEqual(ok.consecutive, [3, 4], 'bot bursts in a row');
  assert.deepEqual(ok.chains, [1, 4], 'the deepest bot→bot continuation of each episode');
  assert.deepEqual(ok.violations, { chain: 0, botMsgs: 0, botMsgsSent: 0, personaPerHour: 0, channelPerHour: 0 }, 'three late answers in a row are not a chain');
  const agg = E.aggregateClosed([ok]);
  assert.deepEqual(agg.chainLength.distribution, { 1: 1, 4: 1 });
  assert.deepEqual(agg.consecutiveBotBursts.distribution, { 3: 1, 4: 1 });
  assert.equal(agg.runsWithViolation, 0);

  // the engine plans on a bot burst at k = maxChain, and after maxBotMsgsWithoutHuman bot messages: two violations
  const c5 = turn('p:exemple', T + 650_000);
  const c6 = turn('p:autre', T + 660_000);
  planned('exemple', 4, [c4], T + 642_000, [c5], [T + 650_000]);
  for (let i = 0; i < 2; i++) turn('p:tiers', T + 661_000 + i * 1000);
  planned('autre', 3, [`m${n}`], T + 664_000, [c6], [T + 666_000]);
  const bad = E.closedMetrics(run, turns, ticks, claims);
  assert.equal(bad.violations.chain, 1, 'a claim planned at k = maxChain');
  assert.equal(bad.violations.botMsgs, 1, '8 bot messages since the human when the last claim was planned');
  assert.equal(bad.violations.botMsgsSent, 1, 'one episode with 8 bot messages without a human (cap 6)');
  assert.ok(bad.chains.includes(5));
  assert.equal(E.aggregateClosed([bad]).gates.capViolations, false);
});

test('closed metrics: a claim planned below the bot-message cap whose parts carry the episode over it is a violation (gates review)', () => {
  const run = { mode: 'closed', startTs: T, maxChain: 4, maxBotMsgsWithoutHuman: 6 };
  /** @type {any[]} */
  const turns = [{ id: 'h1', ch: 'c', ts: T + 1000, a: 'h:lea', sp: 1, rt: null }];
  /** @type {any[]} */
  const ticks = [];
  /** @type {any[]} */
  const claims = [];
  // planned on bot bursts at k = 1, 2, 3 with 2, 3 then 4 parts: 5 bot messages when the last one is planned (< 6,
  // the Director lets it through), 9 once its parts are out
  /** @type {[string, number, number][]} persona, k at the planning tick, parts */
  const plan = [['exemple', 0, 2], ['autre', 1, 3], ['exemple', 2, 4]];
  let ts = T + 10_000;
  let prev = 'h1';
  plan.forEach(([p, k, n], i) => {
    /** @type {string[]} */
    const ids = [];
    /** @type {number[]} */
    const sent = [];
    for (let j = 0; j < n; j++) {
      const id = `b${i}-${j}`;
      turns.push({ id, ch: 'c', ts, a: `p:${p}`, sp: 1, rt: null });
      ids.push(id);
      sent.push(ts);
      ts += 2000;
    }
    ticks.push({ id: `t${i}`, ts: ts - n * 2000 - 1000, ch: 'c', why: 'settle', burst: [prev], end: ts - n * 2000 - 2500, author: 'x', reason: `winner ${p}`, k, cands: { [p]: { f: 1, cl: `c${i}` } } });
    claims.push({ id: `c${i}`, p, ch: 'c', kind: 'reply', cond: 'cold', L: 1, createdAt: T, sendAt: sent[0], state: 'sent', reason: null, parts: n, trace: `t${i}`, anchor: null, sent, ids });
    prev = ids[ids.length - 1];
    ts += 10_000;
  });
  const m = E.closedMetrics(run, turns, ticks, claims);
  assert.equal(m.maxBotMsgsWithoutHuman, 9);
  assert.equal(m.violations.botMsgs, 0, 'every claim was planned below the cap');
  assert.equal(m.violations.botMsgsSent, 1, '9 bot messages without a human (cap 6)');
  assert.equal(E.aggregateClosed([m]).gates.capViolations, false);
  assert.equal(E.aggregateClosed([m]).gatesOriginal.capViolations, true, 'the plan-time check sees nothing');
});

test('closed metrics (G14 review): the hourly cap violations count replies (claims), not their messages', () => {
  const run = { mode: 'closed', startTs: T, maxChain: 4, maxBotMsgsWithoutHuman: 100, caps: { personaPerHour: 4, channelPerHour: 30, serverPerHour: 60 } };
  /** @param {number} replies @param {boolean} withIds */
  const world = (replies, withIds) => {
    /** @type {any[]} */
    const turns = [];
    /** @type {any[]} */
    const claims = [];
    for (let i = 0; i < replies; i++) {
      const h = T + i * 300_000;
      turns.push({ id: `h${i}`, ch: 'c', ts: h, a: 'h:lea', sp: 1, rt: null });
      const ids = [`b${i}-0`, `b${i}-1`];
      const sent = [h + 20_000, h + 24_000];
      ids.forEach((id, j) => turns.push({ id, ch: 'c', ts: sent[j], a: 'p:exemple', sp: 1, rt: null }));
      claims.push({ id: `c${i}`, p: 'exemple', ch: 'c', kind: 'reply', cond: 'cold', L: 1, createdAt: h, sendAt: sent[0], state: 'sent', reason: null, parts: 2, trace: 'none', anchor: null, sent, ...(withIds ? { ids } : {}) });
    }
    return E.closedMetrics(run, turns, [], claims);
  };
  // 4 replies of 2 messages in an hour: 8 messages, 4 replies — the cap of 4 holds (with or without message ids)
  assert.equal(world(4, true).violations.personaPerHour, 0);
  assert.equal(world(4, false).violations.personaPerHour, 0);
  // a 5th reply in the hour breaks it
  assert.equal(world(5, true).violations.personaPerHour, 1);
  assert.equal(world(5, false).violations.personaPerHour, 1);
});

test('closed metrics (A9.5): bot messages vs the real persona humans of the same conversation, same hours', () => {
  const run = { mode: 'closed', startTs: T, endTs: T + 3 * 3_600_000, hours: 3, maxChain: 4, maxBotMsgsWithoutHuman: 6 };
  const turns = [
    { id: 'h1', ch: 'c', ts: T + 1000, a: 'h:lea', sp: 1, rt: null },
    { id: 'b1', ch: 'c', ts: T + 20_000, a: 'p:exemple', sp: 1, rt: null },
    { id: 'b2', ch: 'c', ts: T + 40_000, a: 'p:autre', sp: 1, rt: null },
    { id: 'h2', ch: 'c', ts: T + 60_000, a: 'h:lea', sp: 1, rt: null },
    { id: 'b3', ch: 'c', ts: T + 80_000, a: 'p:exemple', sp: 1, rt: null },
    { id: 'b4', ch: 'c', ts: T + 4 * 3_600_000, a: 'p:exemple', sp: 1, rt: null }, // after the run's hours
  ];
  const a = E.closedMetrics(run, turns, [], [], { realPersonaMsgs: 4 });
  // A11.7: per persona too (a reference without the per-persona counts gives real 0 each), other humans unknown
  assert.deepEqual(a.volume, { bot: 3, real: 4, hours: 3, otherHumans: null, byPersona: { autre: { bot: 1, real: 0 }, exemple: { bot: 2, real: 0 } } });
  const b = E.closedMetrics(run, turns.slice(0, 3), [], [], { realPersonaMsgs: 0 });
  const agg = E.aggregateClosed([a, b]);
  assert.equal(agg.volume?.bot, 5);
  assert.equal(agg.volume?.real, 4);
  assert.equal(agg.volume?.ratio, 1.25);
  assert.equal(agg.volume?.runsWithoutRealPersona, 1);
  assert.equal(agg.gates.volume, true, 'within ±25 %');
  assert.equal(E.aggregateClosed([a, b, b]).gates.volume, false);
  assert.equal(E.aggregateClosed([E.closedMetrics(run, turns, [], [])]).gates.volume, null, 'no reference, no verdict');
});

test('interruptions (A9.5): a message between two turns of one other author ≤ 60 s apart is inside his burst', () => {
  const idx = new Map([['c', [
    { id: 'a1', ch: 'c', ts: T, a: 'h:lea', sp: 1, rt: null },
    { id: 'p1', ch: 'c', ts: T + 10_000, a: 'tf:exemple', sp: 1, rt: null }, // inside Léa's burst (T → T + 30 s)
    { id: 'a2', ch: 'c', ts: T + 30_000, a: 'h:lea', sp: 1, rt: null },
    { id: 'a3', ch: 'c', ts: T + 100_000, a: 'h:lea', sp: 1, rt: null },
    { id: 'a4', ch: 'c', ts: T + 130_000, a: 'h:lea', sp: 1, rt: null },
    { id: 'p2', ch: 'c', ts: T + 200_000, a: 'tf:exemple', sp: 1, rt: null }, // after Léa: not inside
    { id: 'p3', ch: 'c', ts: T + 205_000, a: 'tf:autre', sp: 1, rt: null }, // between two of Camille's turns? no: p2 then p4 are hers
    { id: 'p4', ch: 'c', ts: T + 210_000, a: 'tf:exemple', sp: 1, rt: null },
  ]]]);
  const sends = new Map([['c', [
    { ts: T + 20_000, p: 'autre' }, // between Camille's p1 and Léa's a2: not inside one author's burst
    { ts: T + 115_000, p: 'autre' }, // inside Léa's burst a3 → a4
    { ts: T + 207_000, p: 'exemple' }, // between her own twin's turns: skipped, then p3 (Alex) and nothing after → not inside
  ]]]);
  const r = E.interruptions(/** @type {any} */ (idx), sends, () => true);
  assert.deepEqual(r.real, { n: 4, inside: 2, rate: 0.5 }, 'p1 inside Léa, p3 inside Camille (p2 → p4, 10 s)');
  assert.deepEqual(r.bot, { n: 3, inside: 1, rate: 0.3333 });
  assert.deepEqual(r.byPersona.autre.bot, { n: 2, inside: 1, rate: 0.5 });
  assert.equal(E.monthOf(Date.UTC(2026, 6, 31, 23, 30)), '2026-08', 'Paris month');
});

test('closed metrics: a claim planned deep in a chain that lands after a human turn starts a chain of 1 (review fix)', () => {
  const run = { mode: 'closed', startTs: T, maxChain: 4, maxBotMsgsWithoutHuman: 6 };
  const turns = [
    { id: 'h1', ch: 'c', ts: T + 1000, a: 'h:lea', sp: 1, rt: null },
    { id: 'b1', ch: 'c', ts: T + 10_000, a: 'p:exemple', sp: 1, rt: null },
    { id: 'h2', ch: 'c', ts: T + 20_000, a: 'tf:autre', sp: 1, rt: null },
    { id: 'b2', ch: 'c', ts: T + 30_000, a: 'p:tiers', sp: 1, rt: null },
  ];
  /** @param {string} id @param {number} k @param {string} burst @param {string} cl */
  const tick = (id, k, burst, cl) => ({ id, ts: T, ch: 'c', why: 'settle', burst: [burst], end: T, author: 'x', reason: 'winner', k, cands: { p: { f: 1, cl } } });
  const ticks = [tick('t1', 0, 'h1', 'c1'), tick('t2', 1, 'b1', 'c2')];
  /** @param {string} id @param {string} p @param {string} trace @param {string} msg @param {number} ts */
  const claim = (id, p, trace, msg, ts) => ({ id, p, ch: 'c', kind: 'reply', cond: 'cold', L: 1, createdAt: T, sendAt: ts, state: 'sent', reason: null, parts: 1, trace, anchor: null, sent: [ts], ids: [msg] });
  const m = E.closedMetrics(run, turns, ticks, [claim('c1', 'exemple', 't1', 'b1', T + 10_000), claim('c2', 'tiers', 't2', 'b2', T + 30_000)]);
  assert.deepEqual(m.consecutive, [1, 1]);
  assert.deepEqual(m.chains, [1, 1], 'tiers answered exemple (depth 2) but a human spoke in between');
});

test('shadow metrics: a burst too close to the end of the replay has no label (review fix)', () => {
  const { run, turns, ticks, claims } = shadowRecords();
  // Léa's burst 2 min before toTs: whoever answers it after toTs was never replayed, so it is not a negative
  const late = { id: 'm9', ch: 'c', ts: run.toTs - 120_000, a: 'h:lea', sp: 1, rt: null };
  const tick = {
    id: 't9', ts: late.ts + 6000, ch: 'c', why: 'settle', burst: ['m9'], end: late.ts, author: 'lea', reason: 'silence', k: 0,
    cands: { exemple: { h0: 0.9, h: 0.9, u: 0.99, f: 0, tw: 'AWAY', w: 1, e: 1 }, autre: { g: 'busy' } },
  };
  const a = E.shadowMetrics(run, turns, ticks, claims);
  const b = E.shadowMetrics(run, [...turns, late], [...ticks, tick], claims);
  assert.equal(b.byPersona.exemple.n, a.byPersona.exemple.n, 'not counted as "did not answer"');
  assert.equal(b.byPersona.autre.gates.busy, 1, 'gates are still counted');
  assert.equal(b.multiResponder.ticks, a.multiResponder.ticks + 1, '30 s are inside the replay');
  assert.equal(b.settle.ticks, a.settle.ticks + 1, '60 s are inside the replay');
});

test('shadow metrics: bursts and sends are found by id and time, not by scanning the channel (review fix: same numbers)', () => {
  const { run, turns, ticks, claims } = shadowRecords();
  // the same records with turns of another channel and many other sends around: identical results for channel "c"
  const noise = Array.from({ length: 50 }, (_, i) => ({ id: `n${i}`, ch: 'other', ts: T + 1000 + i, a: 'h:sam', sp: 1, rt: null }));
  const otherClaims = [{ id: 'cx', p: 'exemple', ch: 'other', kind: 'reply', cond: 'cold', L: 1, createdAt: T, sendAt: T + 5000, state: 'cancelled', reason: 'stale', parts: 0, trace: 'tx', anchor: null, sent: [T + 5000] }];
  const a = E.shadowMetrics(run, turns, ticks, claims);
  const b = E.shadowMetrics(run, [...noise, ...turns], ticks, [...otherClaims, ...claims]);
  assert.deepEqual(b.multiResponder, a.multiResponder);
  assert.deepEqual(b.settle, a.settle);
  assert.deepEqual(b.latency, a.latency);
  // 3 000 ticks over 20 000 turns stay fast (the old scan was ticks × turns)
  const many = Array.from({ length: 20_000 }, (_, i) => ({ id: `s${i}`, ch: 'c', ts: T + i * 1000, a: i % 3 ? 'h:lea' : 'tf:autre', sp: 1, rt: null }));
  const manyTicks = Array.from({ length: 3000 }, (_, i) => ({
    id: `k${i}`, ts: T + i * 6000 + 500, ch: 'c', why: 'settle', burst: [`s${i * 6}`], end: T + i * 6000, author: 'lea', reason: 'silence', k: 0,
    cands: { autre: { h0: 0.1, h: 0.1, u: 0.5, f: 0, tw: 'AWAY', w: 0, e: 1 } },
  }));
  const t0 = Date.now();
  const m = E.shadowMetrics({ ...run, toTs: T + 20_000_000 }, many, manyTicks, []);
  assert.equal(m.settle.ticks, 3000);
  assert.ok(Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
});

test('runMetrics reads a run directory and writes nothing but numbers', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-wp11-run-'));
  try {
    const { run, turns, ticks, claims } = shadowRecords();
    fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify(run));
    for (const [name, rows] of /** @type {const} */ ([['turns', turns], ['ticks', ticks], ['claims', claims]])) {
      fs.writeFileSync(path.join(dir, `${name}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n'));
    }
    const r = E.runMetrics(dir);
    assert.equal(r.mode, 'shadow');
    assert.equal(r.shadow.byPersona.autre.nPos, 1);
    const text = E.formatRunMetrics(r);
    assert.match(text, /settle \(d'origine\) : 0\.6667/);
    assert.match(text, /interruptions \(A9\.5\)/);
    assert.match(text, /volume : 1 msg\/h simulés vs 2 réels/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('latency reference (step 05 definition) keeps the answers that come before the settle tick (gates review)', () => {
  const posts = new Map([
    ['alex', { all: [T - 3_600_000, T + 5000, T + 64_000], byCh: new Map([['c', [T + 5000, T + 64_000]]]) }],
    ['camille', { all: [T - 10 * 86_400_000], byCh: new Map() }],
  ]);
  /** @type {{ ch: string, author: string|null, end: number, addr: Record<string, { w?: number }> }[]} */
  const bursts = [
    { ch: 'c', author: 'lea', end: T + 1000, addr: { alex: { w: 0.7 } } }, // Alex answers 4 s later, before any tick: addressed
    { ch: 'c', author: 'lea', end: T + 30_000, addr: {} }, // 34 s later; engaged (he posted at T + 5 s)
    { ch: 'c', author: 'alex', end: T + 64_000, addr: {} }, // his own burst
    { ch: 'x', author: 'lea', end: T + 2000, addr: {} }, // not a run channel
    { ch: 'c', author: 'lea', end: T + 3_540_000, addr: {} }, // its label window passes the end of the replay
  ];
  const r = E.referenceLatencies(bursts, posts, { channels: new Set(['c']), persons: ['alex', 'camille'], fromTs: T, toTs: T + 3_600_000 });
  assert.deepEqual(r, { addressed: [4000], engaged: [34_000], cold: [] }, 'Camille, silent for 10 days, gives no row');
});

test('shadow metrics: realized bot latency vs the latency reference (gates review)', () => {
  const { run, turns, ticks, claims } = shadowRecords();
  assert.deepEqual(E.realizedLatencies(run, ticks, claims), { addressed: [15_000], engaged: [], cold: [] }, 'first part sent − burst end');
  const without = E.shadowMetrics(run, turns, ticks, claims);
  assert.equal(without.latencyUncond, undefined);
  assert.equal(without.gates.latency, null, 'A9.5 latency gate: the step-05 reference');
  const m = E.shadowMetrics(run, turns, ticks, claims, { addressed: [20_000], engaged: [], cold: [] });
  const lu = m.latencyUncond;
  assert.ok(lu);
  assert.equal(lu.addressed.ks, 1);
  assert.equal(lu.addressed.nSim, 1);
  assert.equal(lu.addressed.nReal, 1);
  assert.equal(lu.engaged.ks, null);
  assert.equal(m.gates.latency, false);
  const text = E.formatRunMetrics({ mode: 'shadow', from: run.from, to: run.to, model: 'x', shadow: m });
  assert.match(text, /référence \(étape 05\) addressed : KS 1/);
  assert.match(text, /latence réalisée vs référence KS ≤ 0\.2 → NON/);
  assert.match(text, /latence A9\.5 \(réalisée vs référence étape 05\) → NON/);
});

test('loadLatencyReference reads step-03 bursts and the persons\' speech from a corpus (synthetic)', () => {
  const { openCorpus } = require('../../scripts/pipeline/lib/corpus');
  const { parisDate, parisHow } = require('../../scripts/pipeline/lib/common');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-gates-ref-'));
  try {
    const run = { fromTs: T, toTs: T + 3_600_000, horizonSec: 300, channels: ['c'], personas: [{ id: 'autre', personId: 'alex' }] };
    assert.equal(E.loadLatencyReference(dir, run), null, 'no corpus');
    const db = openCorpus(path.join(dir, 'corpus', 'corpus.sqlite'), { create: true });
    try {
      /** @param {string} id @param {string} ch @param {number} ts @param {string} person @param {number} burst */
      const msg = (id, ch, ts, person, burst) => db.run(`INSERT INTO messages(id, channel_id, seq, ts, paris_date, paris_how, author_id,
          author_kind, person_id, text_raw, text, burst_id) VALUES (?, ?, 1, ?, ?, ?, ?, 'human', ?, 'x', 'x', ?)`,
      id, ch, ts, parisDate(ts), parisHow(ts), `u-${person}`, person, burst);
      msg('m0', 'other', T - 3_600_000, 'alex', 3);
      msg('m1', 'c', T + 1000, 'lea', 1);
      msg('m2', 'c', T + 5000, 'alex', 2);
      db.run(`INSERT INTO bursts(id, channel_id, author_id, person_id, first_id, last_id, first_seq, last_seq, start_ts, end_ts, n_msgs,
          n_words, n_chars, addr_json) VALUES (1, 'c', 'u-lea', 'lea', 'm1', 'm1', 1, 1, ?, ?, 1, 1, 1, ?)`, T + 1000, T + 1000, '{"alex":{"w":0.7}}');
    } finally {
      db.close();
    }
    assert.deepEqual(E.loadLatencyReference(dir, run), { addressed: [4000], engaged: [], cold: [] });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI arguments', () => {
  assert.throws(() => E.parseArgs([]), /usage/);
  assert.equal(E.parseArgs(['--addressing']).split, 'dev');
  assert.equal(E.parseArgs(['--addressing', '--split', 'train', '--max-convs', '5']).maxConvs, 5);
  assert.throws(() => E.parseArgs(['--addressing', '--bogus']), /option inconnue/);
  // review fix: "--max-convs abc" was NaN, i.e. no limit at all
  assert.throws(() => E.parseArgs(['--addressing', '--max-convs', 'abc']), /entier positif/);
  assert.throws(() => E.parseArgs(['--addressing', '--max-convs', '0']), /entier positif/);
});

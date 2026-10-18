'use strict';
/**
 * Step 10 building blocks (SPEC §8.2, §8.3), on SYNTHETIC data only: historical settle, corpus ActivityView, row
 * store and standardization, penalized IRLS, metrics.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeRng } = require('../../src/core/rng');
const { Settler, FAST_LANE_PBURST2 } = require('../../scripts/pipeline/fit/settle');
const { ActivityIndex } = require('../../scripts/pipeline/fit/activity');
const { RowStore, featureNorm } = require('../../scripts/pipeline/fit/rows');
const { fitHazardModel, solveSpd } = require('../../scripts/pipeline/fit/irls');
const { auc, brier, ece, calibration, evaluate } = require('../../scripts/pipeline/fit/metrics');

/** @typedef {import('../../src/types').Turn} Turn */

const SETTLE = Object.freeze({ minMs: 2500, maxMs: 12000, defaultMs: 6000, hardCapMs: 30000, typingExtendMs: 10000, fastLaneMs: 1500, afterBotMs: 1500 });
const CAMILLE = '100000000000000011';
const ALEX = '100000000000000012';
const BOT = '100000000000000201';

let seq = 0;
/**
 * @param {string} authorId @param {number} ts
 * @param {{ kind?: 'human'|'extbot'|'system', command?: boolean, mentions?: string[], replyTo?: string|null }} [o]
 * @returns {Turn}
 */
function turn(authorId, ts, o = {}) {
  seq++;
  return {
    id: `m${seq}`, channelId: 'c1', parentId: null, guildId: 'g', seq, ts, editedTs: null, deleted: false,
    author: { id: authorId, kind: o.kind ?? 'human', personId: authorId === CAMILLE ? 'camille' : authorId === ALEX ? 'alex' : null, personaId: null },
    textRaw: 'x', text: 'x', replyTo: o.replyTo ? { id: 'mX', authorId: o.replyTo, excerpt: '' } : null,
    mentions: { userIds: o.mentions ?? [], roleIds: [], everyone: false }, media: [], reactions: [],
    isCommand: o.command ?? false, nonce: null,
  };
}

/**
 * Replays turns through a Settler and returns the bursts (ids and tick time).
 * @param {Turn[]} turns
 * @param {{ settle?: Record<string, { q80IntraGapMs: number, pBurst2: number }>, explicit?: (t: Turn) => boolean }} [o]
 */
function replay(turns, o = {}) {
  const settle = o.settle ?? { [CAMILLE]: { q80IntraGapMs: 4000, pBurst2: 0.5 }, [ALEX]: { q80IntraGapMs: 4000, pBurst2: 0.5 } };
  const s = new Settler({ cfg: SETTLE, settleOf: (id) => settle[id] ?? null, explicit: o.explicit ?? (() => false) });
  /** @type {{ ids: string[], now: number }[]} */
  const out = [];
  for (const t of turns) {
    const f = s.due(t.ts);
    if (f) out.push({ ids: f.turns.map((x) => x.id), now: f.now });
    s.add(t);
  }
  const f = s.flush();
  if (f) out.push({ ids: f.turns.map((x) => x.id), now: f.now });
  return out;
}

test('settle: turns within settleMs form one burst, ticked at the last turn + settleMs (§8.2)', () => {
  const a = turn(CAMILLE, 0);
  const b = turn(ALEX, 3000);
  const c = turn(CAMILLE, 20_000);
  const out = replay([a, b, c]);
  assert.deepEqual(out, [{ ids: [a.id, b.id], now: 3000 + 4500 }, { ids: [c.id], now: 20_000 + 4500 }]);
});

test('settle: unknown author → defaultMs; settle clamped to [minMs, maxMs]', () => {
  const lone = turn('100000000000000777', 0);
  assert.deepEqual(replay([lone]), [{ ids: [lone.id], now: 6000 }]);
  const fast = turn(CAMILLE, 0);
  assert.deepEqual(replay([fast], { settle: { [CAMILLE]: { q80IntraGapMs: 100, pBurst2: 0.5 } } })[0].now, 2500);
  const slow = turn(CAMILLE, 0);
  assert.deepEqual(replay([slow], { settle: { [CAMILLE]: { q80IntraGapMs: 50_000, pBurst2: 0.5 } } })[0].now, 12000);
});

test('settle: the hard cap closes a burst 30 s after its first speech turn', () => {
  const turns = Array.from({ length: 11 }, (_, i) => turn(i % 2 ? ALEX : CAMILLE, i * 4000));
  const out = replay(turns);
  assert.equal(out[0].now, 30_000);
  assert.deepEqual(out[0].ids, turns.filter((t) => t.ts <= 30_000).map((t) => t.id));
  assert.deepEqual(out[1].ids, turns.filter((t) => t.ts > 30_000).map((t) => t.id));
});

test('settle: fast lane for a lone explicit ping by an author who rarely bursts', () => {
  const settle = { [CAMILLE]: { q80IntraGapMs: 4000, pBurst2: FAST_LANE_PBURST2 - 0.1 } };
  const ping = turn(CAMILLE, 0, { mentions: [ALEX] });
  const explicit = (/** @type {Turn} */ t) => t.mentions.userIds.length > 0;
  assert.equal(replay([ping], { settle, explicit })[0].now, 1500);
  // a frequent burster does not get the fast lane
  const ping2 = turn(CAMILLE, 0, { mentions: [ALEX] });
  assert.equal(replay([ping2], { settle: { [CAMILLE]: { q80IntraGapMs: 4000, pBurst2: 0.6 } }, explicit })[0].now, 4500);
  // nor a ping that is not the only undecided speech turn
  const first = turn(ALEX, 0);
  const ping3 = turn(CAMILLE, 1000, { mentions: [ALEX] });
  assert.equal(replay([first, ping3], { settle: { ...settle, [ALEX]: { q80IntraGapMs: 4000, pBurst2: 0.5 } }, explicit })[0].now, 5500);
});

test('settle: bots, commands and system turns join the undecided list but never arm the deadline', () => {
  const a = turn(CAMILLE, 0);
  const cmd = turn(ALEX, 1000, { command: true });
  const bot = turn(BOT, 2000, { kind: 'extbot', command: true });
  const late = turn(BOT, 60_000, { kind: 'extbot', command: true });
  const out = replay([a, cmd, bot, late]);
  assert.deepEqual(out, [{ ids: [a.id, cmd.id, bot.id], now: 4500 }], 'the lone trailing bot turn never ticks');
  const b = turn(ALEX, 120_000);
  const out2 = replay([late, b]);
  assert.deepEqual(out2, [{ ids: [late.id, b.id], now: 124_500 }], 'it is decided with the next human burst');
});

/**
 * Parity of the offline Settler and the live Director on 80 seeded random turns.
 * @param {Record<string, any>} config  merged into the world's config
 * @param {boolean} hardCap  the 30 s hard cap must be reached at least once
 */
async function settleParity(config, hardCap) {
  // the Director's own synthetic world (WP10 helpers): a model that never speaks, so only settle ticks happen
  const dir = require('../director/helpers');
  const settleByUserId = {
    [dir.U.alex]: { q80IntraGapMs: 3000, pBurst2: 0.5 },
    [dir.U.lea]: { q80IntraGapMs: 9000, pBurst2: 0.1 },
    [dir.U.camille]: { q80IntraGapMs: 20_000, pBurst2: 0.2 },
  };
  // G14: nor the "answer when pinged" floor, which now also holds while the twin is HERE in an active channel
  const w = dir.makeWorld({
    config,
    model: dir.makeModel({}, -50),
    allStats: (s) => { s.answerWhenAddressedEngaged = 0; },
    globalStats: { version: 1, settleByUserId, convGapMinByChannel: {}, serverMeans: {}, inlineEmojiMap: {} },
  });
  const rng = makeRng('settle-parity');
  const who = /** @type {const} */ (['alex', 'sam', 'lea', 'camille']);
  const bots = [dir.U.botExemple, dir.U.botAutre];
  /** @type {Turn[]} */
  const posted = [];
  for (let i = 0; i < 80; i++) {
    // gaps of k s + 137 ms never land exactly on a deadline (settle values are multiples of 500 ms)
    await w.advance(Math.floor(rng.u() * (rng.u() < 0.2 ? 60 : 14)) * 1000 + 137);
    const author = who[Math.floor(rng.u() * who.length)];
    const ping = rng.u() < 0.3 ? [bots[Math.floor(rng.u() * bots.length)]] : [];
    posted.push(await w.say(author, `message ${i}`, { mentions: ping }));
  }
  await w.advance(dir.MIN);
  const live = w.traces().map((t) => ({ ids: /** @type {string[]} */ (t.data.burst), now: t.ts }));

  const botIds = new Set(/** @type {string[]} */ (bots));
  const s = new Settler({
    cfg: w.global.turnTaking.settle,
    settleOf: (id) => /** @type {Record<string, { q80IntraGapMs: number, pBurst2: number }>} */ (settleByUserId)[id] ?? null,
    explicit: (t) => t.mentions.userIds.some((u) => botIds.has(u)),
  });
  /** @type {{ ids: string[], now: number }[]} */
  const offline = [];
  for (const t of posted) {
    const f = s.due(t.ts);
    if (f) offline.push({ ids: f.turns.map((x) => x.id), now: f.now });
    s.add(t);
  }
  const f = s.flush();
  if (f) offline.push({ ids: f.turns.map((x) => x.id), now: f.now });
  assert.ok(offline.length >= 20, `bursts ${offline.length}`);
  assert.ok(offline.some((b) => b.ids.length >= 3) && offline.some((b) => b.ids.length === 1), 'long and single-turn bursts');
  const tsOf = new Map(posted.map((t) => [t.id, t.ts]));
  const first = (/** @type {{ ids: string[] }} */ b) => /** @type {number} */ (tsOf.get(b.ids[0]));
  if (hardCap) assert.ok(offline.some((b) => b.now === first(b) + 30_000), 'the hard cap is exercised');
  assert.ok(offline.some((b) => b.ids.length === 1 && b.now === first(b) + 1500), 'the fast lane is exercised');
  assert.deepEqual(offline, live);
}

test('settle parity: the offline Settler ticks on the same bursts, at the same times, as the live Director (maxMs 12 s: hard cap reached)', async () => {
  await settleParity({ turnTaking: { settle: { maxMs: 12000 } } }, true);
});

test('settle parity with the A9.1 defaults (maxMs 6 s)', async () => {
  await settleParity({}, false);
});

test('activity view answers as of its cursor and ignores later posts', () => {
  const idx = new ActivityIndex();
  for (const [ch, ts] of /** @type {[string, number][]} */ ([['c1', 1000], ['c1', 5000], ['c2', 3000], ['c1', 9000]])) idx.add('camille', ch, ts);
  idx.seal();
  const v = idx.view();
  v.now = 6000;
  assert.equal(v.lastPostAnywhere('camille'), 5000);
  assert.equal(v.lastPostInChannel('camille', 'c2'), 3000);
  assert.equal(v.countInChannel('camille', 'c1', 0), 2);
  assert.equal(v.countInChannel('camille', 'c1', 4000), 1);
  assert.equal(v.lastPostAnywhere('alex'), null);
  v.now = 500;
  assert.equal(v.lastPostAnywhere('camille'), null);
  assert.equal(v.countInChannel('camille', 'c1', 0), 0);
  assert.equal(idx.nextInChannel('camille', 'c1', 5000), 9000, 'strictly after');
  assert.equal(idx.nextInChannel('camille', 'c1', 9000), null);
  assert.equal(idx.postedWithin('camille', 3000, 3000), true, 'inclusive bounds');
  assert.equal(idx.postedWithin('camille', 5001, 8999), false);
  assert.throws(() => idx.add('camille', 'c1', 1), /scellé/);
});

test('row store grows, keeps splits; featureNorm is weighted and maps constant columns to sd 1', () => {
  const rows = new RowStore(2, 2);
  rows.push([1, 0], 1, 1, 0, 'train');
  rows.push([3, 0], 0, 3, 1, 'train');
  rows.push([NaN, 0], 0, 1, -1, 'test');
  assert.equal(rows.n, 3);
  assert.equal(rows.X[4], 0, 'a non-finite feature is stored as 0');
  assert.deepEqual([...rows.indices('train')], [0, 1]);
  assert.deepEqual([...rows.indices('test')], [2]);
  const norm = featureNorm(rows, rows.indices('train'));
  assert.equal(norm.mean[0], (1 + 3 * 3) / 4);
  assert.ok(Math.abs(norm.sd[0] - Math.sqrt((1 * (1 - 2.5) ** 2 + 3 * (3 - 2.5) ** 2) / 4)) < 1e-12);
  assert.deepEqual([norm.sd[1], norm.degenerate[1]], [1, true]);
});

test('solveSpd solves a symmetric positive-definite system', () => {
  const A = Float64Array.from([4, 1, 0, 1, 3, 1, 0, 1, 2]);
  const x = solveSpd(A, Float64Array.from([1, 2, 3]), 3);
  const back = [0, 1, 2].map((i) => A[i * 3] * x[0] + A[i * 3 + 1] * x[1] + A[i * 3 + 2] * x[2]);
  back.forEach((v, i) => assert.ok(Math.abs(v - [1, 2, 3][i]) < 1e-12));
});

/**
 * Synthetic rows from a known model: logit = b0 + w·x + b'_p + δ_p·x0.
 * @param {number} n @param {{ b0: number, w: number[], bP: number[], d0: number[], sizes?: number[] }} truth @param {string} seed
 */
function synth(n, truth, seed) {
  const rng = makeRng(seed);
  const k = truth.w.length;
  const rows = new RowStore(k, 1024);
  const sizes = truth.sizes ?? truth.bP.map(() => 1);
  const total = sizes.reduce((a, b) => a + b, 0);
  for (let i = 0; i < n; i++) {
    let u = rng.u() * total;
    let p = 0;
    while (u >= sizes[p]) u -= sizes[p++];
    const x = [rng.normal(), rng.u() < 0.3 ? 1 : 0, rng.normal()].slice(0, k);
    const eta = truth.b0 + truth.w.reduce((s, w, j) => s + w * x[j], 0) + truth.bP[p] + truth.d0[p] * x[0];
    const y = rng.u() < 1 / (1 + Math.exp(-eta)) ? 1 : 0;
    rows.push(x, y, 1, p, 'train');
  }
  return rows;
}

/** @param {RowStore} rows @param {number} nPersons @param {{ lambdaW?: number, lambdaP?: number }} [o] */
function fitRows(rows, nPersons, o = {}) {
  const idx = rows.indices('train');
  return fitHazardModel({
    X: rows.X, y: rows.y, wt: rows.wt, person: rows.person, idx, k: rows.k, mean: Array(rows.k).fill(0), sd: Array(rows.k).fill(1),
    nPersons, deltaIdx: [0],
  }, o);
}

test('IRLS recovers the coefficients of a known penalized logistic model', () => {
  const truth = { b0: -2, w: [1.0, 0.8, -0.5], bP: [0.5, -0.5, 0], d0: [0.5, -0.3, 0] };
  const rows = synth(60_000, truth, 'irls-recovery');
  const fit = fitRows(rows, 3);
  assert.ok(fit.converged, 'converged');
  assert.ok(fit.iterations < 20, `iterations ${fit.iterations}`);
  truth.w.forEach((w, j) => assert.ok(Math.abs(fit.w[j] - w) < 0.1, `w${j} ${fit.w[j]} vs ${w}`));
  truth.bP.forEach((b, p) => assert.ok(Math.abs(fit.b0 + fit.bP[p] - (truth.b0 + b)) < 0.12, `b${p}`));
  truth.d0.forEach((d, p) => assert.ok(Math.abs(fit.w[0] + fit.delta[p] - (truth.w[0] + d)) < 0.12, `δ${p}`));
});

test('IRLS: λ_P shrinks a thin person toward the group, λ_W shrinks w', () => {
  const truth = { b0: -1.5, w: [0.7, 0.4, 0], bP: [0, 0, 2.5], d0: [0, 0, 0], sizes: [1, 1, 0.003] };
  const rows = synth(20_000, truth, 'irls-shrink');
  const loose = fitRows(rows, 3, { lambdaP: 1e-3 });
  const tight = fitRows(rows, 3, { lambdaP: 10 });
  // the thin person's intercept relative to the big ones (b0 is the penalty-weighted centre of the persons)
  const gap = (/** @type {ReturnType<typeof fitRows>} */ f) => f.bP[2] - (f.bP[0] + f.bP[1]) / 2;
  assert.ok(gap(loose) > 1.5, `loose ${gap(loose)}`);
  assert.ok(gap(tight) < gap(loose) - 0.3, `tight ${gap(tight)} vs loose ${gap(loose)}`);
  for (const p of [0, 1]) assert.ok(Math.abs(tight.b0 + tight.bP[p] - truth.b0) < 0.1, 'the big persons keep their own intercept');
  const huge = fitRows(rows, 3, { lambdaW: 1e7 });
  assert.ok(Array.from(huge.w).every((w) => Math.abs(w) < 0.01));
});

test('IRLS: a weight of 2 equals a duplicated row; deterministic', () => {
  const base = synth(3000, { b0: -1, w: [0.8], bP: [0.3, -0.3], d0: [0.2, 0] }, 'irls-weights');
  const dup = new RowStore(1, 8);
  const wtd = new RowStore(1, 8);
  for (let i = 0; i < base.n; i++) {
    const x = [base.X[i]];
    const y = /** @type {0|1} */ (base.y[i]);
    const twice = i % 3 === 0;
    dup.push(x, y, 1, base.person[i], 'train');
    if (twice) dup.push(x, y, 1, base.person[i], 'train');
    wtd.push(x, y, twice ? 2 : 1, base.person[i], 'train');
  }
  const a = fitRows(dup, 2);
  const b = fitRows(wtd, 2);
  assert.ok(Math.abs(a.b0 - b.b0) < 1e-6 && Math.abs(a.w[0] - b.w[0]) < 1e-6 && Math.abs(a.delta[0] - b.delta[0]) < 1e-6);
  const c = fitRows(wtd, 2);
  assert.deepEqual([c.b0, ...c.w, ...c.bP, ...c.delta], [b.b0, ...b.w, ...b.bP, ...b.delta]);
});

test('AUC: ranks, ties count ½, weights act as duplicates; NaN without both classes', () => {
  assert.equal(auc([0.1, 0.4, 0.35, 0.8], [0, 0, 1, 1]), 0.75);
  assert.equal(auc([0.5, 0.5], [0, 1]), 0.5);
  assert.equal(auc([0.9, 0.1], [0, 1]), 0);
  assert.ok(Number.isNaN(auc([0.2, 0.3], [1, 1])));
  const weighted = auc([0.1, 0.4, 0.35, 0.8], [0, 0, 1, 1], [1, 3, 1, 2]);
  const duplicated = auc([0.1, 0.4, 0.4, 0.4, 0.35, 0.8, 0.8], [0, 0, 0, 0, 1, 1, 1]);
  assert.ok(Math.abs(weighted - duplicated) < 1e-12);
});

test('Brier and ECE (equal width and equal count) on hand-computed cases', () => {
  assert.equal(brier([0, 1, 0.5], [0, 1, 1]), 0.25 / 3);
  // 10 predictions at 0.05 (1 positive) and 10 at 0.85 (9 positives): width bins 0 and 8
  const p = [...Array(10).fill(0.05), ...Array(10).fill(0.85)];
  const y = [1, ...Array(9).fill(0), ...Array(9).fill(1), 0];
  const e = ece(p, y);
  assert.ok(Math.abs(e - (0.5 * Math.abs(0.1 - 0.05) + 0.5 * Math.abs(0.9 - 0.85))) < 1e-12);
  const table = calibration(p, y, { mode: 'mass', bins: 2 });
  assert.deepEqual(table.map((b) => b.n), [10, 10]);
  assert.ok(Math.abs(ece(p, y, { mode: 'mass', bins: 2 }) - e) < 1e-12);
  // perfectly calibrated: ECE 0
  assert.equal(ece([0.25, 0.25, 0.25, 0.25], [1, 0, 0, 0]), 0);
  const m = evaluate(p, y);
  assert.deepEqual([m.n, m.nPos], [20, 10]);
  assert.ok(Math.abs(m.meanP - 0.45) < 1e-12 && m.rate === 0.5);
});

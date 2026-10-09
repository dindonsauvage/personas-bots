'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { RealClock, VirtualClock, toDelay, MAX_TIMER_MS } = require('../../src/core/clock');

test('VirtualClock fires timers in due order, FIFO on ties, and sets now to each due time', async () => {
  const clock = new VirtualClock(1000);
  /** @type {string[]} */
  const seen = [];
  clock.setTimeout(() => seen.push(`b@${clock.now()}`), 200);
  clock.setTimeout(() => seen.push(`a@${clock.now()}`), 100);
  clock.setTimeout(() => seen.push(`c@${clock.now()}`), 200);
  await clock.advanceTo(1150);
  assert.deepEqual(seen, ['a@1100']);
  assert.equal(clock.now(), 1150);
  await clock.advanceBy(100);
  assert.deepEqual(seen, ['a@1100', 'b@1200', 'c@1200']);
  assert.equal(clock.now(), 1250);
  assert.equal(clock.pending(), 0);
});

test('VirtualClock: timers armed by callbacks fire within the same advance; clearTimeout cancels', async () => {
  const clock = new VirtualClock(0);
  /** @type {number[]} */
  const seen = [];
  const cancelled = clock.setTimeout(() => seen.push(-1), 50);
  clock.setTimeout(() => {
    seen.push(clock.now());
    clock.setTimeout(() => seen.push(clock.now()), 30);
  }, 10);
  clock.clearTimeout(cancelled);
  clock.clearTimeout(null);
  await clock.advanceTo(100);
  assert.deepEqual(seen, [10, 40]);
});

test('VirtualClock intervals repeat until cleared; runUntilIdle guards infinite loops', async () => {
  const clock = new VirtualClock(0);
  let n = 0;
  const h = clock.setInterval(() => n++, 60_000);
  await clock.advanceTo(5 * 60_000);
  assert.equal(n, 5);
  await assert.rejects(clock.runUntilIdle({ maxTimers: 10 }), /boucle infinie/);
  clock.clearInterval(h);
  await clock.runUntilIdle();
  assert.equal(clock.pending(), 0);
});

test('VirtualClock lets async chains awaiting sleep() run to completion in virtual time', async () => {
  const clock = new VirtualClock(0);
  /** @type {string[]} */
  const log = [];
  const job = (async () => {
    await clock.sleep(1000);
    log.push(`gen@${clock.now()}`);
    await Promise.resolve();
    await clock.sleep(500);
    log.push(`send@${clock.now()}`);
  })();
  assert.equal(clock.nextDue(), 1000);
  await clock.runUntilIdle();
  await job;
  assert.deepEqual(log, ['gen@1000', 'send@1500']);
});

test('VirtualClock refuses to go backwards', async () => {
  const clock = new VirtualClock(500);
  await assert.rejects(clock.advanceTo(100), /reculer/);
  await assert.rejects(clock.advanceTo(NaN), /invalide/);
  assert.equal(clock.now(), 500);
});

test('VirtualClock: a NaN or infinite delay fires at once and never blocks the other timers', async () => {
  const clock = new VirtualClock(1000);
  /** @type {string[]} */
  const seen = [];
  // inserted first: before the fix its NaN due time was "earliest" forever and stalled every later timer
  clock.setTimeout(() => seen.push(`nan@${clock.now()}`), NaN);
  clock.setTimeout(() => seen.push(`later@${clock.now()}`), 100);
  clock.setTimeout(() => seen.push(`inf@${clock.now()}`), Infinity);
  clock.setTimeout(() => seen.push(`neg@${clock.now()}`), -5);
  const iv = clock.setInterval(() => seen.push(`iv@${clock.now()}`), NaN);
  await clock.advanceTo(1001);
  clock.clearInterval(iv);
  await clock.advanceTo(1100);
  assert.deepEqual(seen, ['nan@1000', 'inf@1000', 'neg@1000', 'iv@1001', 'later@1100']);
  assert.ok(Number.isFinite(clock.now()));
  assert.equal(clock.pending(), 0);
});

test('toDelay mirrors Node: non-finite or negative delays become 0', () => {
  assert.deepEqual([NaN, Infinity, -Infinity, -3, 0, 12.5].map(toDelay), [0, 0, 0, 0, 0, 12.5]);
  assert.equal(toDelay(/** @type {any} */ ('100')), 0);
  assert.equal(MAX_TIMER_MS, 2147483647);
});

test('RealClock clamps a delay beyond the Node timer limit instead of firing it after 1 ms', async () => {
  const clock = new RealClock();
  let fired = false;
  const h = clock.setTimeout(() => { fired = true; }, 2 ** 32);
  await clock.sleep(20);
  clock.clearTimeout(h);
  assert.equal(fired, false);
});

test('RealClock schedules and cancels real timers', async () => {
  const clock = new RealClock();
  const t0 = clock.now();
  let fired = false;
  const h = clock.setTimeout(() => { fired = true; }, 5);
  clock.clearTimeout(h);
  await clock.sleep(15);
  assert.equal(fired, false);
  assert.ok(clock.now() - t0 >= 10);
  let ticks = 0;
  const iv = clock.setInterval(() => ticks++, 2);
  await clock.sleep(20);
  clock.clearInterval(iv);
  assert.ok(ticks >= 1);
});

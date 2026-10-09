'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeRng, hash32 } = require('../../src/core/rng');

/** @param {import('../../src/types').Rng} rng @param {number} n */
const draws = (rng, n) => Array.from({ length: n }, () => rng.u());

test('same seed, same sequence; different seeds differ', () => {
  assert.deepEqual(draws(makeRng(42), 5), draws(makeRng(42), 5));
  assert.deepEqual(draws(makeRng('42'), 5), draws(makeRng(42), 5));
  assert.notDeepEqual(draws(makeRng(42), 5), draws(makeRng(43), 5));
});

test('fork depends only on (seed, keys), not on what the parent already drew', () => {
  const a = makeRng('sim');
  const b = makeRng('sim');
  draws(b, 100);
  assert.deepEqual(draws(a.fork('speak', 'm1', 'p'), 3), draws(b.fork('speak', 'm1', 'p'), 3));
  assert.deepEqual(draws(a.fork('speak', 'm1').fork('p'), 3), draws(a.fork('speak', 'm1', 'p'), 3));
  assert.notDeepEqual(draws(a.fork('speak', 'm1', 'p'), 3), draws(a.fork('speak', 'm1', 'q'), 3));
  assert.equal(a.fork('x', 1).seed, 'sim\u001fx\u001f1');
});

test('u() is uniform in [0, 1)', () => {
  const xs = draws(makeRng('uniform'), 20000);
  assert.ok(xs.every((x) => x >= 0 && x < 1));
  const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
  assert.ok(Math.abs(mean - 0.5) < 0.01, `mean ${mean}`);
  const bins = new Array(10).fill(0);
  for (const x of xs) bins[Math.floor(x * 10)]++;
  assert.ok(bins.every((c) => Math.abs(c - 2000) < 200), `bins ${bins}`);
});

test('normal() has mean 0 and standard deviation 1', () => {
  const rng = makeRng('normal');
  const xs = Array.from({ length: 20000 }, () => rng.normal());
  const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
  const sd = Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / xs.length);
  assert.ok(xs.every(Number.isFinite));
  assert.ok(Math.abs(mean) < 0.03, `mean ${mean}`);
  assert.ok(Math.abs(sd - 1) < 0.03, `sd ${sd}`);
});

test('pick() covers every element and rejects an empty array', () => {
  const rng = makeRng('pick');
  const seen = new Set(Array.from({ length: 200 }, () => rng.pick(['a', 'b', 'c'])));
  assert.deepEqual([...seen].sort(), ['a', 'b', 'c']);
  assert.throws(() => rng.pick([]), /vide/);
});

test('hash32 is a stable uint32', () => {
  assert.equal(hash32('abc'), hash32('abc'));
  assert.notEqual(hash32('abc'), hash32('abd'));
  const h = hash32('personas-bots');
  assert.ok(Number.isInteger(h) && h >= 0 && h < 2 ** 32);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { applyTypos, AZERTY } = require('../../src/post/typos');
const { makeRng } = require('../../src/core/rng');
const { fixtures } = require('../fixtures/post');

/** @typedef {import('../../src/types').Part} Part */

/** @param {string} text @returns {Part} */
const part = (text) => ({ text, mentionIds: [], replyTo: null, typingMs: 0, gapMs: 0 });
/** @param {number} selfCorrection */
function stats(selfCorrection) {
  const s = structuredClone(fixtures().stats);
  s.rates.selfCorrection = selfCorrection;
  return s;
}

test('the AZERTY adjacency map is symmetric and covers a–z', () => {
  /** @type {Record<string, string>} */
  const map = AZERTY;
  assert.equal(Object.keys(map).length, 26);
  for (const [k, ns] of Object.entries(map)) for (const n of ns) assert.ok(map[n].includes(k), `${k}→${n}`);
});

test('never fires at rate 0', () => {
  const parts = [part('franchement le boss est trop dur')];
  for (let i = 0; i < 50; i++) assert.deepEqual(applyTypos(parts, stats(0), makeRng(i)), parts);
});

test('one adjacent-key typo in a word of ≥ 4 letters; half the time a *mot correction, never a resend', () => {
  const parts = [part('<@100000000000000002> franchement le boss https://x.test/abcd est dur'), part('ok')];
  let corrections = 0;
  for (let i = 0; i < 200; i++) {
    const out = applyTypos(parts, stats(0.5), makeRng(i)); // p = min(1, 2 × 0.5)
    const a = parts[0].text;
    const b = out[0].text;
    assert.equal(a.length, b.length);
    const diff = [...a].map((c, j) => (c === b[j] ? -1 : j)).filter((j) => j >= 0);
    assert.equal(diff.length, 1, b);
    const j = diff[0];
    assert.ok(AZERTY[/** @type {keyof typeof AZERTY} */ (a[j])].includes(b[j]), `${a[j]}→${b[j]}`);
    const word = /\S+$/.exec(a.slice(0, j + 1))?.[0] ?? '';
    assert.ok(!/^(?:<|https?:)/.test(word), 'mentions and URLs are never touched');
    assert.ok(/[\p{L}]/u.test(a[j - 1]), 'never the first letter');
    if (out.length === 3) {
      corrections++;
      assert.match(out[1].text, /^\*\p{L}{4,}$/u);
      assert.ok(a.includes(out[1].text.slice(1)), 'the correction is the right word, not the whole message');
      assert.deepEqual(out[2], parts[1]);
    } else {
      assert.equal(out.length, 2);
    }
  }
  assert.ok(corrections > 70 && corrections < 130, `corrections ${corrections}`);
});

test('nothing typo-able: unchanged', () => {
  const parts = [part('ok mdr 😂')];
  assert.deepEqual(applyTypos(parts, stats(1), makeRng(1)), parts);
});

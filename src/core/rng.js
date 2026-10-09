'use strict';
/**
 * Seeded RNG (SPEC §1, §4): mulberry32 seeded by a hash of a key path. `fork(...keys)` derives a child that
 * depends only on (seed, keys), never on how many numbers the parent already drew, so a decision drawn with
 * `rng.fork('speak', messageId, personaId)` is reproducible whatever else happened in between.
 * `rng.fork('a', 'b')` and `rng.fork('a').fork('b')` are the same generator.
 */

/** @typedef {import('../types').Rng} Rng */
/** @typedef {import('../types').RngKey} RngKey */

const SEP = '\u001f';

/**
 * cyrb53 string hash folded to 32 bits.
 * @param {string} s
 * @returns {number} uint32
 */
function hash32(s) {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h1 ^ h2) >>> 0;
}

/**
 * @param {number} seed uint32
 * @returns {() => number} uniform in [0, 1)
 */
function mulberry32(seed) {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * @param {RngKey} seed e.g. 42 or "sim-2026-10-09"
 * @returns {Rng}
 */
function makeRng(seed) {
  const path = String(seed);
  const u = mulberry32(hash32(path));

  /** @type {Rng} */
  const rng = {
    seed: path,
    u,
    fork: (...keys) => makeRng(keys.length ? path + SEP + keys.map(String).join(SEP) : path),
    normal: () => {
      // Box–Muller; 1 − u is in (0, 1], so the log is finite.
      const r = Math.sqrt(-2 * Math.log(1 - u()));
      return r * Math.cos(2 * Math.PI * u());
    },
    pick: (arr) => {
      if (arr.length === 0) throw new Error('rng.pick: tableau vide');
      return arr[Math.floor(u() * arr.length)];
    },
  };
  return rng;
}

module.exports = { makeRng, hash32 };

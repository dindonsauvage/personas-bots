'use strict';
/**
 * Step 13 (SPEC §14, flag `typos.enabled`, default off): w.p. rates.selfCorrection × 2, one AZERTY adjacent-key
 * typo in a word of ≥ 4 letters; half the time it is followed by a `*mot` correction part. The whole message is
 * never resent (the b4d1674 typo resent the full text after a prefix).
 * The correction part must fit the parts the claim reserved (`maxParts`, the Director sends at most plan.parts + 1,
 * §8.6): when it would not, there is no typo at all (an extra part would push the claim's last part out).
 */

/** @typedef {import('../types').Part} Part */
/** @typedef {import('../types').PersonStats} PersonStats */
/** @typedef {import('../types').Rng} Rng */

/** AZERTY neighbours (same row and the staggered rows above/below). */
const AZERTY = Object.freeze({
  a: 'zq', z: 'aeqs', e: 'zrsd', r: 'etdf', t: 'ryfg', y: 'tugh', u: 'yihj', i: 'uojk', o: 'ipkl', p: 'olm',
  q: 'azsw', s: 'qdzewx', d: 'sferxc', f: 'dgrtcv', g: 'fhtyvb', h: 'gjyubn', j: 'hkuin', k: 'jlio', l: 'kmop',
  m: 'lp', w: 'qsx', x: 'wcsd', c: 'xvdf', v: 'cbfg', b: 'vngh', n: 'bhj',
});

/** @param {string} c */
const neighbours = (c) => /** @type {Record<string, string>} */ (AZERTY)[c.toLowerCase()] ?? '';

/**
 * @param {Part[]} parts
 * @param {PersonStats} stats
 * @param {Rng} rng
 * @param {{ maxParts?: number }} [o]  parts the message may have in all (a correction part included)
 * @returns {Part[]}
 */
function applyTypos(parts, stats, rng, o = {}) {
  if (rng.fork('fire').u() >= Math.min(1, (stats.rates.selfCorrection ?? 0) * 2)) return parts;
  const correct = rng.fork('correct').u() < 0.5;
  if (correct && parts.length + 1 > (o.maxParts ?? Infinity)) return parts;

  /** @type {{ part: number, start: number, word: string }[]} */
  const words = [];
  parts.forEach((p, i) => {
    for (const m of p.text.matchAll(/\S+/g)) {
      const tok = m[0];
      if (/^(?:https?:|www\.|<|:|@)/i.test(tok)) continue;
      const w = /^\p{L}{4,}/u.exec(tok.replace(/^[^\p{L}]+/u, ''))?.[0];
      if (!w || ![...w.slice(1)].some((c) => neighbours(c))) continue;
      words.push({ part: i, start: (m.index ?? 0) + tok.indexOf(w), word: w });
    }
  });
  if (words.length === 0) return parts;

  const pick = rng.fork('word').pick(words);
  const positions = [...pick.word].map((c, i) => i).filter((i) => i > 0 && neighbours(pick.word[i]));
  const pos = rng.fork('pos').pick(positions);
  const orig = pick.word[pos];
  let typo = rng.fork('key').pick([...neighbours(orig)]);
  if (orig !== orig.toLowerCase()) typo = typo.toUpperCase();
  const bad = pick.word.slice(0, pos) + typo + pick.word.slice(pos + 1);

  const target = parts[pick.part];
  const text = target.text.slice(0, pick.start) + bad + target.text.slice(pick.start + pick.word.length);
  /** @type {Part[]} */
  const out = parts.map((p, i) => (i === pick.part ? { ...p, text } : p));
  if (correct) {
    out.splice(pick.part + 1, 0, { text: `*${pick.word}`, mentionIds: [], replyTo: null, typingMs: 0, gapMs: 0 });
  }
  return out;
}

module.exports = { applyTypos, AZERTY };

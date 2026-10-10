'use strict';
/**
 * Step 13 helper (SPEC §21 "lore candidates: phrases used by ≥ 3 people across ≥ 3 months"): shared phrases of the
 * server, mined from token-id sequences held in memory (flat buffers, built by the step).
 *
 * Phrases are word n-grams (n = 3…6) inside one message. Three passes keep the memory bounded on 600k messages:
 *   A. a 2-row count-min sketch of every n-gram that has at least one "rare" token (outside the most frequent words,
 *      or a person's name/alias: phrases about someone are lore);
 *   B. exact counts of the n-grams the sketch lets through (≥ minCount);
 *   C. speakers, months, per-person uses and example messages of the n-grams with an exact count ≥ minCount.
 * Then: ≥ minSpeakers distinct speakers, ≥ minMonths distinct months, no stopword or laugh at either end, and only
 * maximal phrases (an n-gram mostly seen inside a longer kept one is dropped). Pure: no I/O, no text in the result
 * besides the token ids (the caller maps them back to words).
 */

/**
 * @typedef {object} TokenStore  messages as token-id runs
 * @property {Int32Array} toks  every message's word-token ids, back to back
 * @property {Uint32Array} offsets  message i = toks[offsets[i] .. offsets[i+1])
 * @property {Int32Array} speaker  speaker index per message (person or author)
 * @property {Int32Array} person  person index per message, -1 when not a known person
 * @property {Uint16Array} month  month index per message
 * @property {number} n  message count
 */

/**
 * @typedef {object} PhraseOptions
 * @property {number} [minN]
 * @property {number} [maxN]
 * @property {number} [minCount]  occurrences
 * @property {number} [minSpeakers]
 * @property {number} [minMonths]
 * @property {number} [sketchBits]  log2 of each sketch row
 * @property {(id: number) => boolean} isRare  a token that makes an n-gram worth counting
 * @property {(id: number) => boolean} isEdgeBad  a token that may not open or close a phrase (stopword, laugh)
 * @property {number} [maxExamples]  example message indices kept per phrase
 * @property {number} [dominance]  a sub-phrase is dropped when a longer kept phrase has ≥ this share of its count
 * @property {(id: number) => number} [logP]  log probability of a token (unigram): gives each phrase its PMI
 */

/**
 * @typedef {object} Phrase
 * @property {number[]} ids  token ids
 * @property {number} count  occurrences
 * @property {number} speakers  distinct speakers
 * @property {number} months  distinct months
 * @property {number} firstMonth  month index
 * @property {number} lastMonth
 * @property {Map<number, number>} byPerson  person index → occurrences
 * @property {number[]} examples  message indices (first occurrences in store order)
 * @property {number} alone  occurrences in a message that is (almost) only the phrase (≤ n + 2 words)
 * @property {number} pmi  log(count / expected count under independent words); 0 without `logP`
 */

const DEFAULTS = Object.freeze({ minN: 3, maxN: 6, minCount: 8, minSpeakers: 3, minMonths: 3, sketchBits: 23, maxExamples: 6, dominance: 0.75 });

/**
 * Two 32-bit hashes of a token-id run.
 * @param {Int32Array} toks @param {number} start @param {number} n
 * @returns {[number, number]}
 */
function hash2(toks, start, n) {
  let a = 2166136261 ^ n;
  let b = 0x9e3779b9 ^ Math.imul(n, 0x85ebca6b);
  for (let i = start; i < start + n; i++) {
    const t = toks[i];
    a = Math.imul(a ^ t, 16777619);
    b = Math.imul(b ^ (t + 0x7f4a7c15), 0xcc9e2d51);
    b = (b << 13) | (b >>> 19);
  }
  a ^= a >>> 15;
  b ^= b >>> 16;
  return [a >>> 0, Math.imul(b, 0x1b873593) >>> 0];
}

/**
 * Every n-gram start of message `m` that carries at least one rare token: calls fn(start, n).
 * @param {TokenStore} s
 * @param {number} m
 * @param {Required<Pick<PhraseOptions, 'minN'|'maxN'>> & Pick<PhraseOptions, 'isRare'|'isEdgeBad'>} o
 * @param {(start: number, n: number) => void} fn
 */
function forNgrams(s, m, o, fn) {
  const from = s.offsets[m];
  const to = s.offsets[m + 1];
  for (let i = from; i < to; i++) {
    if (o.isEdgeBad(s.toks[i])) continue;
    let rare = false;
    for (let n = 1; n <= o.maxN && i + n <= to; n++) {
      rare ||= o.isRare(s.toks[i + n - 1]);
      if (n < o.minN || !rare || o.isEdgeBad(s.toks[i + n - 1])) continue;
      fn(i, n);
    }
  }
}

/** @param {Int32Array} toks @param {number} start @param {number} n */
const keyOf = (toks, start, n) => Array.prototype.join.call(toks.subarray(start, start + n), ',');

/**
 * @param {TokenStore} store
 * @param {PhraseOptions} opts
 * @returns {Phrase[]} kept phrases, by speakers, months, count (descending), then ids
 */
function minePhrases(store, opts) {
  const o = { ...DEFAULTS, ...opts };
  const size = 1 << o.sketchBits;
  const mask = size - 1;
  const rowA = new Uint32Array(size);
  const rowB = new Uint32Array(size);
  // A. sketch
  for (let m = 0; m < store.n; m++) {
    forNgrams(store, m, o, (i, n) => {
      const [a, b] = hash2(store.toks, i, n);
      rowA[a & mask]++;
      rowB[b & mask]++;
    });
  }
  /** @param {number} i @param {number} n */
  const passes = (i, n) => {
    const [a, b] = hash2(store.toks, i, n);
    return Math.min(rowA[a & mask], rowB[b & mask]) >= o.minCount;
  };
  // B. exact counts of the sketch survivors
  /** @type {Map<string, number>} */
  const exact = new Map();
  for (let m = 0; m < store.n; m++) {
    forNgrams(store, m, o, (i, n) => {
      if (!passes(i, n)) return;
      const k = keyOf(store.toks, i, n);
      exact.set(k, (exact.get(k) ?? 0) + 1);
    });
  }
  for (const [k, c] of exact) if (c < o.minCount) exact.delete(k);
  // C. evidence
  /** @type {Map<string, { ids: number[], count: number, alone: number, speakers: Set<number>, months: Set<number>, byPerson: Map<number, number>, examples: number[] }>} */
  const ev = new Map();
  for (let m = 0; m < store.n; m++) {
    /** @type {Set<string>} */
    const seen = new Set();
    const len = store.offsets[m + 1] - store.offsets[m];
    forNgrams(store, m, o, (i, n) => {
      if (!passes(i, n)) return;
      const k = keyOf(store.toks, i, n);
      if (!exact.has(k)) return;
      let e = ev.get(k);
      if (!e) {
        e = { ids: Array.from(store.toks.subarray(i, i + n)), count: 0, alone: 0, speakers: new Set(), months: new Set(), byPerson: new Map(), examples: [] };
        ev.set(k, e);
      }
      e.count++;
      if (len <= n + 2) e.alone++;
      e.speakers.add(store.speaker[m]);
      e.months.add(store.month[m]);
      const p = store.person[m];
      if (p >= 0) e.byPerson.set(p, (e.byPerson.get(p) ?? 0) + 1);
      if (!seen.has(k) && e.examples.length < o.maxExamples) e.examples.push(m);
      seen.add(k);
    });
  }
  // positions an n-gram can start at (≈ tokens): the expected count of a phrase is positions · Π p(token)
  const logPositions = Math.log(Math.max(1, store.toks.length));
  /** @type {Map<string, Phrase>} */
  const kept = new Map();
  for (const [k, e] of ev) {
    if (e.speakers.size < o.minSpeakers || e.months.size < o.minMonths) continue;
    const months = [...e.months];
    const logP = o.logP;
    const pmi = logP ? Math.log(e.count) - (logPositions + e.ids.reduce((s, id) => s + logP(id), 0)) : 0;
    kept.set(k, {
      ids: e.ids, count: e.count, speakers: e.speakers.size, months: e.months.size,
      firstMonth: Math.min(...months), lastMonth: Math.max(...months), byPerson: e.byPerson, examples: e.examples,
      alone: e.alone, pmi,
    });
  }
  // maximal phrases only
  /** @type {Set<string>} */
  const dominated = new Set();
  for (const p of kept.values()) {
    for (let n = o.minN; n < p.ids.length; n++) {
      for (let i = 0; i + n <= p.ids.length; i++) {
        const sub = p.ids.slice(i, i + n).join(',');
        const q = kept.get(sub);
        if (q && p.count >= o.dominance * q.count) dominated.add(sub);
      }
    }
  }
  return [...kept].filter(([k]) => !dominated.has(k)).map(([, p]) => p)
    .sort((a, b) => b.speakers - a.speakers || b.months - a.months || b.count - a.count || (a.ids.join(',') < b.ids.join(',') ? -1 : 1));
}

/**
 * How much a phrase looks like server lore (a running joke, a meme, a shared formula) rather than a plain collocation:
 * its PMI (capped), how often it is the whole message, its frequency and adoption, and a bonus when it names someone.
 * @param {Phrase} p
 * @param {boolean} [namesSomeone]
 */
function loreScore(p, namesSomeone = false) {
  const pmi = Math.max(0, Math.min(p.pmi, 15));
  return pmi * (0.5 + p.alone / Math.max(1, p.count)) * Math.log(1 + p.count) * Math.sqrt(p.speakers) * (namesSomeone ? 1.5 : 1);
}

/**
 * Builds a TokenStore incrementally.
 */
class TokenStoreBuilder {
  constructor() {
    /** @type {number[]} */
    this.toks = [];
    /** @type {number[]} */
    this.offsets = [0];
    /** @type {number[]} */
    this.speaker = [];
    /** @type {number[]} */
    this.person = [];
    /** @type {number[]} */
    this.month = [];
  }

  /**
   * @param {readonly number[]} ids
   * @param {{ speaker: number, person: number, month: number }} who
   * @returns {number} the message index
   */
  add(ids, who) {
    for (const id of ids) this.toks.push(id);
    this.offsets.push(this.toks.length);
    this.speaker.push(who.speaker);
    this.person.push(who.person);
    this.month.push(who.month);
    return this.speaker.length - 1;
  }

  /** @returns {TokenStore} */
  build() {
    return {
      toks: Int32Array.from(this.toks),
      offsets: Uint32Array.from(this.offsets),
      speaker: Int32Array.from(this.speaker),
      person: Int32Array.from(this.person),
      month: Uint16Array.from(this.month),
      n: this.speaker.length,
    };
  }
}

module.exports = { minePhrases, loreScore, TokenStoreBuilder, hash2, DEFAULTS };

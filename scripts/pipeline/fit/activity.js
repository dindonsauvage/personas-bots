'use strict';
/**
 * Corpus-backed ActivityView (SPEC §4 `activity`, §21 step 10): every speech message of every person (any channel,
 * any split: "engaged" is guild-wide, as the live Presence sees it), indexed by person and by person × channel.
 * `view()` answers as of a movable `now`, so a row built at a burst's settle time never sees a later post.
 * Offline the view is keyed by personId (core/features.js: live it is keyed by personaId).
 */
const { lowerBound, upperBound } = require('../lib/common');

/** @typedef {import('../../../src/types').ActivityView} ActivityView */

/** @param {number[]} xs */
const sortedF64 = (xs) => Float64Array.from(xs).sort();

const EMPTY = new Float64Array(0);

class ActivityIndex {
  constructor() {
    /** @type {Map<string, number[]>} */
    this.rawAll = new Map();
    /** @type {Map<string, Map<string, number[]>>} */
    this.rawChan = new Map();
    /** @type {Map<string, Float64Array>} */
    this.all = new Map();
    /** @type {Map<string, Map<string, Float64Array>>} */
    this.chan = new Map();
    this.sealed = false;
  }

  /**
   * Records a speech message of a person.
   * @param {string} personId @param {string} channelId @param {number} ts
   */
  add(personId, channelId, ts) {
    if (this.sealed) throw new Error('ActivityIndex : déjà scellé');
    let a = this.rawAll.get(personId);
    if (!a) this.rawAll.set(personId, (a = []));
    a.push(ts);
    let byCh = this.rawChan.get(personId);
    if (!byCh) this.rawChan.set(personId, (byCh = new Map()));
    let c = byCh.get(channelId);
    if (!c) byCh.set(channelId, (c = []));
    c.push(ts);
  }

  /** Sorts everything; call once, after the last add(). */
  seal() {
    for (const [p, xs] of this.rawAll) this.all.set(p, sortedF64(xs));
    for (const [p, byCh] of this.rawChan) this.chan.set(p, new Map([...byCh].map(([ch, xs]) => [ch, sortedF64(xs)])));
    this.rawAll.clear();
    this.rawChan.clear();
    this.sealed = true;
    return this;
  }

  /** @param {string} personId */
  allOf(personId) {
    return this.all.get(personId) ?? EMPTY;
  }

  /** @param {string} personId @param {string} channelId */
  chanOf(personId, channelId) {
    return this.chan.get(personId)?.get(channelId) ?? EMPTY;
  }

  /**
   * The person posted anywhere within [lo, hi].
   * @param {string} personId @param {number} lo @param {number} hi
   */
  postedWithin(personId, lo, hi) {
    const a = this.allOf(personId);
    const i = lowerBound(a, lo);
    return i < a.length && a[i] <= hi;
  }

  /**
   * The person's first post in the channel strictly after `ts`, or null.
   * @param {string} personId @param {string} channelId @param {number} ts
   * @returns {number|null}
   */
  nextInChannel(personId, channelId, ts) {
    const a = this.chanOf(personId, channelId);
    const i = upperBound(a, ts);
    return i < a.length ? a[i] : null;
  }

  /**
   * Last post ≤ now in an ascending array, or null.
   * @param {Float64Array} a @param {number} now
   */
  static lastAt(a, now) {
    const i = upperBound(a, now) - 1;
    return i >= 0 ? a[i] : null;
  }

  /**
   * ActivityView (core/features.js) positioned at `cursor.now`; move the cursor instead of building a new view.
   * @returns {ActivityView & { now: number }}
   */
  view() {
    const idx = this;
    return {
      now: -Infinity,
      lastPostAnywhere(id) {
        return ActivityIndex.lastAt(idx.allOf(id), this.now);
      },
      lastPostInChannel(id, ch) {
        return ActivityIndex.lastAt(idx.chanOf(id, ch), this.now);
      },
      countInChannel(id, ch, sinceTs) {
        const a = idx.chanOf(id, ch);
        return Math.max(0, upperBound(a, this.now) - lowerBound(a, sinceTs));
      },
    };
  }
}

module.exports = { ActivityIndex };

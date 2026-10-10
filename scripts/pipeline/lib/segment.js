'use strict';
/**
 * Pure segmentation rules (SPEC §21 steps 03–04): burst gap, conversation gap threshold (valley of the log-gap
 * histogram), stable conversation ids, and the split hash.
 */
const { sha1 } = require('./common');
const { hash32 } = require('../../../src/core/rng');

/** Bursts: same author, consecutive speech messages at most this far apart. */
const BURST_GAP_MS = 60_000;
/** Conversation gap threshold bounds (minutes) and the search range of the valley (seconds). */
const CONV_GAP = Object.freeze({ minMin: 20, maxMin: 60, defaultMin: 30, searchLoSec: 300, searchHiSec: 6 * 3600, minGaps: 300 });
const BIN = 0.1;
const MAX_LOG = 6.5;

/**
 * Conversation gap of a channel (minutes): the least dense point of the smoothed histogram of log10(gap seconds)
 * between 5 min and 6 h (the trough between in-conversation replies and between-conversation silences), clamped to
 * [20, 60] min. null when there are too few gaps (the caller then uses the pooled value).
 * @param {ArrayLike<number>} gapsSec gaps between consecutive speech messages, seconds
 * @param {{ minGaps?: number }} [o]
 * @returns {number|null}
 */
function valleyGapMin(gapsSec, o = {}) {
  const minGaps = o.minGaps ?? CONV_GAP.minGaps;
  if (gapsSec.length < minGaps) return null;
  const nBins = Math.ceil(MAX_LOG / BIN);
  const hist = new Float64Array(nBins);
  for (let i = 0; i < gapsSec.length; i++) {
    const g = Math.max(1, gapsSec[i]);
    hist[Math.min(nBins - 1, Math.floor(Math.log10(g) / BIN))]++;
  }
  const smooth = new Float64Array(nBins);
  for (let i = 0; i < nBins; i++) {
    let s = 0;
    let k = 0;
    for (let j = Math.max(0, i - 2); j <= Math.min(nBins - 1, i + 2); j++) {
      s += hist[j];
      k++;
    }
    smooth[i] = s / k;
  }
  const lo = Math.floor(Math.log10(CONV_GAP.searchLoSec) / BIN);
  const hi = Math.ceil(Math.log10(CONV_GAP.searchHiSec) / BIN);
  let best = lo;
  for (let i = lo; i <= hi; i++) if (smooth[i] < smooth[best]) best = i;
  const sec = 10 ** ((best + 0.5) * BIN);
  return Math.min(CONV_GAP.maxMin, Math.max(CONV_GAP.minMin, Math.round((sec / 60) * 10) / 10));
}

/**
 * Stable conversation id: 52 bits of sha1(first message id), so ids survive a re-export that adds messages and fit
 * in a JS number (EvalCase.convId is an integer).
 * @param {string} firstMessageId
 */
function convIdOf(firstMessageId) {
  return parseInt(sha1(`conv:${firstMessageId}`).slice(0, 13), 16);
}

/**
 * `hash(convId)` of the split rules (§0.2 C15, Split.devRule "hash(convId)%20==0"): cyrb53 (core/rng hash32) of the
 * decimal id.
 * @param {number} convId
 */
function splitHash(convId) {
  return hash32(String(convId));
}

/**
 * `hash(convId)` of the low-data hold-out rule (Split.lowDataRule "hash(convId)%10==0"): an independent (salted)
 * cyrb53. With splitHash for both rules, every dev conversation (h % 20 == 0) would also be a hold-out one
 * (h % 10 == 0), and the hold-out would be 5 % test + 5 % dev instead of the 10 % of §0.2 C15.
 * @param {number} convId
 */
function holdoutHash(convId) {
  return hash32(`holdout:${convId}`);
}

module.exports = { BURST_GAP_MS, CONV_GAP, valleyGapMin, convIdOf, splitHash, holdoutHash };

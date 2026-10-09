'use strict';
/**
 * Circuit breaker (SPEC §13.2): `failures` consecutive failed attempts open it for `openMs`; then it is half-open
 * and lets exactly one probe through. A probe success closes it, a probe failure reopens it for `openMs`.
 * An answer that proves the provider is up (2xx, 400, tier refusal) counts as a success.
 */

/** @typedef {import('../types').Clock} Clock */
/** @typedef {'closed'|'open'|'half-open'} BreakerState */

class Breaker {
  /** @param {{ failures: number, openMs: number, clock: Clock }} o */
  constructor({ failures, openMs, clock }) {
    this._threshold = Math.max(1, failures);
    this._openMs = openMs;
    this._clock = clock;
    this._consecutive = 0;
    /** @type {number|null} */
    this._openUntil = null;
    this._probing = false;
  }

  /** @returns {BreakerState} */
  state() {
    if (this._openUntil === null) return 'closed';
    return this._clock.now() >= this._openUntil ? 'half-open' : 'open';
  }

  /** Consecutive failures so far. */
  failures() {
    return this._consecutive;
  }

  /**
   * May an attempt start now? In half-open state the first caller becomes the probe; later callers are refused
   * until the probe reports.
   */
  allow() {
    const s = this.state();
    if (s === 'closed') return true;
    if (s === 'open' || this._probing) return false;
    this._probing = true;
    return true;
  }

  /** @returns {boolean} true when this closed a non-closed breaker */
  success() {
    const wasOpen = this._openUntil !== null;
    this._consecutive = 0;
    this._openUntil = null;
    this._probing = false;
    return wasOpen;
  }

  /** @returns {boolean} true when this (re)opened the breaker */
  failure() {
    this._consecutive++;
    const probeFailed = this._probing || this.state() === 'half-open';
    this._probing = false;
    if (probeFailed || (this._openUntil === null && this._consecutive >= this._threshold)) {
      this._openUntil = this._clock.now() + this._openMs;
      return true;
    }
    return false;
  }

  /** The attempt ended without a verdict (aborted): frees the probe slot. */
  release() {
    this._probing = false;
  }
}

module.exports = { Breaker };

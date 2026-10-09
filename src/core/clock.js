'use strict';
/**
 * Clocks (SPEC §1, §4): every timer in the engine goes through one of these, so the simulator and the tests
 * can run the same code on virtual time.
 */

/** @typedef {import('../types').Clock} Clock */
/** @typedef {import('../types').TimerHandle} TimerHandle */

/** Node fires any longer timer after 1 ms (TimeoutOverflowWarning): longer delays are clamped to this. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * A delay as both clocks use it: NaN, ±Infinity, negative or non-numeric → 0 (like Node, which uses 1 ms).
 * A NaN due time would otherwise sort before every timer of the VirtualClock and never fire, blocking them all.
 * @param {number} ms
 */
function toDelay(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : 0;
}

/** @implements {Clock} */
class RealClock {
  now() {
    return Date.now();
  }

  /** @param {() => void} fn @param {number} ms @returns {TimerHandle} */
  setTimeout(fn, ms) {
    return setTimeout(fn, Math.min(toDelay(ms), MAX_TIMER_MS));
  }

  /** @param {TimerHandle|null|undefined} h */
  clearTimeout(h) {
    if (h) clearTimeout(/** @type {NodeJS.Timeout} */ (h));
  }

  /** @param {() => void} fn @param {number} ms @returns {TimerHandle} */
  setInterval(fn, ms) {
    return setInterval(fn, Math.min(Math.max(1, toDelay(ms)), MAX_TIMER_MS));
  }

  /** @param {TimerHandle|null|undefined} h */
  clearInterval(h) {
    if (h) clearInterval(/** @type {NodeJS.Timeout} */ (h));
  }

  /** @param {number} ms @returns {Promise<void>} */
  sleep(ms) {
    return new Promise((resolve) => this.setTimeout(resolve, ms));
  }
}

/**
 * @typedef {object} VirtualTimer
 * @property {number} id
 * @property {number} due
 * @property {number} seq  insertion order: timers due at the same instant fire FIFO
 * @property {() => void} fn
 * @property {number|null} every  interval period, or null for a one-shot timer
 */

/** Lets every pending promise chain settle before the next timer fires. */
function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Deterministic virtual time. Nothing fires until `advanceTo` / `advanceBy` / `runUntilIdle` is called.
 * Those are async: after each timer callback they flush microtasks, so async code that only awaits
 * other virtual timers or already-resolved work (stub LLM, in-memory store) runs to completion in order.
 * @implements {Clock}
 */
class VirtualClock {
  /** @param {number} [startTs] UTC ms */
  constructor(startTs = 0) {
    this._now = startTs;
    this._seq = 0;
    /** @type {Map<number, VirtualTimer>} */
    this._timers = new Map();
  }

  now() {
    return this._now;
  }

  /** @param {() => void} fn @param {number} ms @returns {TimerHandle} */
  setTimeout(fn, ms) {
    return this._add(fn, ms, null);
  }

  /** @param {TimerHandle|null|undefined} h */
  clearTimeout(h) {
    if (h) this._timers.delete(/** @type {{ id: number }} */ (h).id);
  }

  /** @param {() => void} fn @param {number} ms @returns {TimerHandle} */
  setInterval(fn, ms) {
    const every = Math.max(1, toDelay(ms));
    return this._add(fn, every, every);
  }

  /** @param {TimerHandle|null|undefined} h */
  clearInterval(h) {
    this.clearTimeout(h);
  }

  /** @param {number} ms @returns {Promise<void>} */
  sleep(ms) {
    return new Promise((resolve) => this.setTimeout(resolve, ms));
  }

  /** Number of armed timers. */
  pending() {
    return this._timers.size;
  }

  /** Due time of the next timer, or null. */
  nextDue() {
    const t = this._peek();
    return t ? t.due : null;
  }

  /**
   * Fires, in order, every timer due at or before `ts` (including timers armed by those callbacks),
   * then sets the time to `ts`. Moving backwards is an error.
   * @param {number} ts
   */
  async advanceTo(ts) {
    if (!Number.isFinite(ts)) throw new Error(`VirtualClock: date invalide (${ts})`);
    if (ts < this._now) throw new Error(`VirtualClock: impossible de reculer (${ts} < ${this._now})`);
    await flushMicrotasks();
    for (let t = this._peek(); t && t.due <= ts; t = this._peek()) {
      await this._fire(t);
    }
    this._now = ts;
  }

  /** @param {number} ms */
  advanceBy(ms) {
    return this.advanceTo(this._now + Math.max(0, ms));
  }

  /**
   * Fires timers until none is left. Intervals never go idle, hence the guard.
   * @param {{ maxTimers?: number }} [o]
   */
  async runUntilIdle({ maxTimers = 100_000 } = {}) {
    await flushMicrotasks();
    let fired = 0;
    for (let t = this._peek(); t; t = this._peek()) {
      if (++fired > maxTimers) throw new Error(`VirtualClock: plus de ${maxTimers} timers, boucle infinie ?`);
      await this._fire(t);
    }
  }

  /** @param {() => void} fn @param {number} ms @param {number|null} every */
  _add(fn, ms, every) {
    const id = ++this._seq;
    this._timers.set(id, { id, due: this._now + toDelay(ms), seq: id, fn, every });
    return { id };
  }

  /** Earliest timer (linear scan: the engine keeps at most a few hundred timers armed). */
  _peek() {
    /** @type {VirtualTimer|null} */
    let best = null;
    for (const t of this._timers.values()) {
      if (!best || t.due < best.due || (t.due === best.due && t.seq < best.seq)) best = t;
    }
    return best;
  }

  /** @param {VirtualTimer} t */
  async _fire(t) {
    this._now = Math.max(this._now, t.due);
    if (t.every === null) {
      this._timers.delete(t.id);
    } else {
      t.due += t.every;
      t.seq = ++this._seq;
    }
    t.fn();
    await flushMicrotasks();
  }
}

module.exports = { RealClock, VirtualClock, toDelay, MAX_TIMER_MS };

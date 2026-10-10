'use strict';
/**
 * Priority limiter (SPEC §13.2): P0 first, FIFO within a priority; at most `concurrency` calls in flight and
 * starts spaced by 1000/rps ms (no burst: the workspace limit is per second). Timers go through the clock.
 *
 * Lanes (AMENDMENTS A1-bis, per-route `rps`): a call may name a lane with its own spacing. A start then needs both
 * the global spacing and its lane's, so a lane runs at min(lane rps, global rps) while the global rps still caps
 * every lane together. A waiter held back by its lane does not block the waiters of other lanes.
 */
const { LlmError } = require('./errors');

/** @typedef {import('../types').Clock} Clock */
/** @typedef {import('../types').TimerHandle} TimerHandle */

/**
 * @typedef {object} Waiter
 * @property {number} priority
 * @property {number} seq
 * @property {Lane|null} lane
 * @property {(release: () => void) => void} resolve
 * @property {(e: Error) => void} reject
 * @property {() => void} detach  removes the abort listener
 */

/** @typedef {{ intervalMs: number, nextStartAt: number }} Lane */

/** @param {number|null|undefined} rps @returns {number} ms between two starts (0 = no spacing) */
function intervalOf(rps) {
  return typeof rps === 'number' && rps > 0 && Number.isFinite(rps) ? 1000 / rps : 0;
}

class PriorityLimiter {
  /**
   * @param {{ concurrency: number, rps: number, clock: Clock, lanes?: Record<string, number|null|undefined> }} o
   *   lanes: rps by lane name (e.g. per LLM route); a lane without a positive rps has no spacing of its own
   */
  constructor({ concurrency, rps, clock, lanes = {} }) {
    this._concurrency = Math.max(1, Math.floor(concurrency));
    this._intervalMs = intervalOf(rps);
    this._clock = clock;
    this._active = 0;
    this._seq = 0;
    /** start time allowed for the next call */
    this._nextStartAt = -Infinity;
    /** @type {Map<string, Lane>} */
    this._lanes = new Map();
    for (const [name, r] of Object.entries(lanes)) {
      const intervalMs = intervalOf(r);
      if (intervalMs > 0) this._lanes.set(name, { intervalMs, nextStartAt: -Infinity });
    }
    /** @type {Waiter[]} */
    this._waiting = [];
    /** @type {TimerHandle|null} */
    this._timer = null;
    this._timerAt = Infinity;
  }

  /**
   * Resolves with a release function once the call may start. Call release exactly once (extra calls are ignored).
   * @param {number} priority 0 (first) … 4
   * @param {AbortSignal} [signal] rejects with LlmError "aborted" while still waiting
   * @param {string|null} [lane] lane name (unknown or unspaced lanes only follow the global spacing)
   * @returns {Promise<() => void>}
   */
  acquire(priority, signal, lane = null) {
    if (signal?.aborted) return Promise.reject(new LlmError('aborted', 'appel annulé'));
    return new Promise((resolve, reject) => {
      /** @type {Waiter} */
      const w = { priority, seq: ++this._seq, lane: (lane !== null && this._lanes.get(lane)) || null, resolve, reject, detach: () => {} };
      if (signal) {
        const onAbort = () => {
          const i = this._waiting.indexOf(w);
          if (i >= 0) {
            this._waiting.splice(i, 1);
            reject(new LlmError('aborted', 'appel annulé'));
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        w.detach = () => signal.removeEventListener('abort', onAbort);
      }
      this._waiting.push(w);
      this._pump();
    });
  }

  /** @returns {{ active: number, waiting: number, byPriority: number[] }} */
  stats() {
    const byPriority = [0, 0, 0, 0, 0];
    for (const w of this._waiting) byPriority[Math.min(4, Math.max(0, w.priority))]++;
    return { active: this._active, waiting: this._waiting.length, byPriority };
  }

  _pump() {
    while (this._active < this._concurrency && this._waiting.length) {
      const now = this._clock.now();
      if (now < this._nextStartAt) {
        this._wakeAt(this._nextStartAt);
        return;
      }
      let best = -1;
      let laneReadyAt = Infinity;
      for (let i = 0; i < this._waiting.length; i++) {
        const w = this._waiting[i];
        if (w.lane && now < w.lane.nextStartAt) {
          laneReadyAt = Math.min(laneReadyAt, w.lane.nextStartAt);
          continue;
        }
        const b = best >= 0 ? this._waiting[best] : null;
        if (!b || w.priority < b.priority || (w.priority === b.priority && w.seq < b.seq)) best = i;
      }
      if (best < 0) {
        this._wakeAt(laneReadyAt);
        return;
      }
      const w = this._waiting.splice(best, 1)[0];
      w.detach();
      this._active++;
      this._nextStartAt = now + this._intervalMs;
      if (w.lane) w.lane.nextStartAt = now + w.lane.intervalMs;
      let released = false;
      w.resolve(() => {
        if (released) return;
        released = true;
        this._active--;
        this._pump();
      });
    }
  }

  /** Pumps again at `at` (an earlier wake-up replaces a later one). @param {number} at */
  _wakeAt(at) {
    if (!Number.isFinite(at) || (this._timer && this._timerAt <= at)) return;
    this._clock.clearTimeout(this._timer);
    this._timerAt = at;
    this._timer = this._clock.setTimeout(() => {
      this._timer = null;
      this._timerAt = Infinity;
      this._pump();
    }, Math.max(0, at - this._clock.now()));
  }
}

module.exports = { PriorityLimiter };

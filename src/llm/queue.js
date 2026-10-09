'use strict';
/**
 * Priority limiter (SPEC §13.2): P0 first, FIFO within a priority; at most `concurrency` calls in flight and
 * starts spaced by 1000/rps ms (no burst: the workspace limit is per second). Timers go through the clock.
 */
const { LlmError } = require('./errors');

/** @typedef {import('../types').Clock} Clock */
/** @typedef {import('../types').TimerHandle} TimerHandle */

/**
 * @typedef {object} Waiter
 * @property {number} priority
 * @property {number} seq
 * @property {(release: () => void) => void} resolve
 * @property {(e: Error) => void} reject
 * @property {() => void} detach  removes the abort listener
 */

class PriorityLimiter {
  /** @param {{ concurrency: number, rps: number, clock: Clock }} o */
  constructor({ concurrency, rps, clock }) {
    this._concurrency = Math.max(1, Math.floor(concurrency));
    this._intervalMs = rps > 0 && Number.isFinite(rps) ? 1000 / rps : 0;
    this._clock = clock;
    this._active = 0;
    this._seq = 0;
    /** start time allowed for the next call */
    this._nextStartAt = -Infinity;
    /** @type {Waiter[]} */
    this._waiting = [];
    /** @type {TimerHandle|null} */
    this._timer = null;
  }

  /**
   * Resolves with a release function once the call may start. Call release exactly once (extra calls are ignored).
   * @param {number} priority 0 (first) … 4
   * @param {AbortSignal} [signal] rejects with LlmError "aborted" while still waiting
   * @returns {Promise<() => void>}
   */
  acquire(priority, signal) {
    if (signal?.aborted) return Promise.reject(new LlmError('aborted', 'appel annulé'));
    return new Promise((resolve, reject) => {
      /** @type {Waiter} */
      const w = { priority, seq: ++this._seq, resolve, reject, detach: () => {} };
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
        if (!this._timer) {
          this._timer = this._clock.setTimeout(() => {
            this._timer = null;
            this._pump();
          }, this._nextStartAt - now);
        }
        return;
      }
      let best = 0;
      for (let i = 1; i < this._waiting.length; i++) {
        const a = this._waiting[i];
        const b = this._waiting[best];
        if (a.priority < b.priority || (a.priority === b.priority && a.seq < b.seq)) best = i;
      }
      const w = this._waiting.splice(best, 1)[0];
      w.detach();
      this._active++;
      this._nextStartAt = now + this._intervalMs;
      let released = false;
      w.resolve(() => {
        if (released) return;
        released = true;
        this._active--;
        this._pump();
      });
    }
  }
}

module.exports = { PriorityLimiter };

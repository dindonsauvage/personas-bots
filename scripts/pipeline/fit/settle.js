'use strict';
/**
 * Historical settle (SPEC §8.2, §8.3 "historical settle uses the same formula without typing"): replays a channel's
 * turns through the Director's settle rule (core/director.js armSettle / onSettle) and yields the settled bursts the
 * live engine would have ticked on.
 *
 * - every turn joins the undecided list (bots, commands and system messages too, as in the live transcript);
 * - a human speech turn (re)arms the deadline: its arrival + settleMs(author) (core/timing.settleMs over
 *   stats/_global.json settleByUserId), or the fast lane (+fastLaneMs) when it is the only undecided speech turn,
 *   its author rarely sends several messages (pBurst2 < 0.3) and it explicitly addresses someone (mention, reply);
 * - hard cap: the deadline never passes the first undecided speech turn + hardCapMs;
 * - the burst fires at its deadline: every undecided turn, `now` = the deadline (the live tick time).
 * Typing indicators are not in the export, so the typing extension is not replayed. Pure: no clock, no I/O.
 */
const { settleMs } = require('../../../src/core/timing');
const { isSpeech } = require('../../../src/core/scene');

/** @typedef {import('../../../src/types').Turn} Turn */
/** @typedef {import('../../../src/core/timing').SettleCfg} SettleCfg */

/** §8.2 fast lane: P(burstSize ≥ 2) of the author below this (core/director.js FAST_LANE_PBURST2). */
const FAST_LANE_PBURST2 = 0.3;

/**
 * @typedef {object} SettledBurst
 * @property {Turn[]} turns  the undecided turns, oldest first
 * @property {number} now  tick time (the deadline)
 */

class Settler {
  /**
   * @param {object} o
   * @param {SettleCfg} o.cfg  GlobalConfig.turnTaking.settle
   * @param {(authorId: string) => ({ q80IntraGapMs: number, pBurst2: number }|null|undefined)} o.settleOf
   *   GlobalStats.settleByUserId entry of an author
   * @param {(turn: Turn) => boolean} o.explicit  the turn explicitly addresses someone (fast lane)
   */
  constructor({ cfg, settleOf, explicit }) {
    this.cfg = cfg;
    this.settleOf = settleOf;
    this.explicit = explicit;
    /** @type {Turn[]} */
    this.pending = [];
    /** @type {number|null} */
    this.deadline = null;
  }

  /**
   * The pending burst, when its deadline passed before a turn arriving at `ts` (call before add()).
   * @param {number} ts
   * @returns {SettledBurst|null}
   */
  due(ts) {
    return this.deadline !== null && ts > this.deadline ? this.fire() : null;
  }

  /**
   * Adds the next turn of the channel (seq order).
   * @param {Turn} turn
   */
  add(turn) {
    this.pending.push(turn);
    if (turn.author.kind !== 'human' || !isSpeech(turn)) return;
    const entry = this.settleOf(turn.author.id) ?? null;
    let deadline = turn.ts + settleMs(entry, this.cfg);
    const speech = this.pending.filter(isSpeech);
    if (speech.length === 1 && (entry?.pBurst2 ?? 1) < FAST_LANE_PBURST2 && this.explicit(turn)) deadline = turn.ts + this.cfg.fastLaneMs;
    const first = speech[0]?.ts ?? turn.ts;
    this.deadline = Math.max(turn.ts, Math.min(deadline, first + this.cfg.hardCapMs));
  }

  /**
   * End of the channel: the pending burst, if a deadline is armed.
   * @returns {SettledBurst|null}
   */
  flush() {
    return this.deadline !== null ? this.fire() : null;
  }

  /** @returns {SettledBurst} */
  fire() {
    const out = { turns: this.pending, now: /** @type {number} */ (this.deadline) };
    this.pending = [];
    this.deadline = null;
    return out;
  }
}

module.exports = { Settler, FAST_LANE_PBURST2 };

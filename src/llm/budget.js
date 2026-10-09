'use strict';
/**
 * USD cost accounting and the daily budget ladder (SPEC §13.2, AMENDMENTS A1).
 * Prices are USD per 1M tokens [input, output, cachedInput?]; cached prompt tokens are billed at cachedInput
 * (input price when absent). The day rolls over at local midnight in the configured time zone.
 */

/** @typedef {import('../types').Clock} Clock */
/** @typedef {import('./types').TokenUsage} TokenUsage */
/** @typedef {import('./types').BudgetSnapshot} BudgetSnapshot */
/** @typedef {import('./types').BudgetLevelEvent} BudgetLevelEvent */
/** @typedef {[number, number, number]} Price */

/** Ladder thresholds as a share of dailyUsd: level 1 (chattiness × 0.5), 2 (addressed only), 3 (LLM off). */
const LADDER = /** @type {const} */ ([0.8, 1.0, 1.2]);

/**
 * Price of a model; an unknown model gets the highest known price of each component, so that the budget
 * over-counts rather than under-counts (load-time validation normally prevents this).
 * @param {Record<string, number[]>} prices
 * @param {string} model
 * @returns {{ price: Price, known: boolean }}
 */
function priceFor(prices, model) {
  const p = Object.hasOwn(prices, model) ? prices[model] : null;
  if (p) return { price: [p[0], p[1], p[2] ?? p[0]], known: true };
  const all = Object.values(prices);
  const max = (/** @type {number} */ i) => Math.max(0, ...all.map((q) => q[i] ?? q[0]));
  return { price: [max(0), max(1), max(2)], known: false };
}

/**
 * @param {Price} price
 * @param {TokenUsage} usage
 * @returns {number} USD
 */
function usdFor(price, usage) {
  const cached = Math.min(usage.cached, usage.in);
  return ((usage.in - cached) * price[0] + cached * price[2] + usage.out * price[1]) / 1e6;
}

/**
 * @param {number} usd
 * @param {number} dailyUsd 0 = nothing may be spent: level 3 as soon as anything was
 * @returns {0|1|2|3}
 */
function ladderLevel(usd, dailyUsd) {
  if (!(dailyUsd > 0)) return usd > 0 ? 3 : 0;
  const r = usd / dailyUsd;
  if (r >= LADDER[2]) return 3;
  if (r >= LADDER[1]) return 2;
  if (r >= LADDER[0]) return 1;
  return 0;
}

/**
 * YYYY-MM-DD of `ts` in `timeZone`.
 * @param {number} ts
 * @param {string} timeZone
 */
function dayKey(ts, timeZone) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ts);
}

class Budget {
  /**
   * @param {{ dailyUsd: number, clock: Clock, timeZone?: string, spentToday?: number,
   *   onLevel?: (ev: BudgetLevelEvent) => void }} o
   */
  constructor({ dailyUsd, clock, timeZone = 'Europe/Paris', spentToday = 0, onLevel }) {
    this._dailyUsd = dailyUsd;
    this._clock = clock;
    this._tz = timeZone;
    this._onLevel = onLevel;
    this._day = dayKey(clock.now(), timeZone);
    // NaN (a broken usage-log sum) would stick until midnight and silently disable the ladder.
    this._usd = Number.isFinite(spentToday) ? Math.max(0, spentToday) : 0;
    /** @type {0|1|2|3} */
    this._level = ladderLevel(this._usd, dailyUsd);
  }

  /** Current state; rolls the day over first. @returns {BudgetSnapshot} */
  snapshot() {
    this._roll();
    return { usdToday: this._usd, level: this._level, dailyUsd: this._dailyUsd, day: this._day };
  }

  /** @param {number} usd */
  add(usd) {
    this._roll();
    if (!(usd > 0)) return;
    this._usd += usd;
    this._setLevel(ladderLevel(this._usd, this._dailyUsd));
  }

  _roll() {
    const day = dayKey(this._clock.now(), this._tz);
    if (day === this._day) return;
    this._day = day;
    this._usd = 0;
    this._setLevel(0);
  }

  /** @param {0|1|2|3} level */
  _setLevel(level) {
    if (level === this._level) return;
    const prev = this._level;
    this._level = level;
    this._onLevel?.({ level, prev, usdToday: this._usd, dailyUsd: this._dailyUsd, day: this._day });
  }
}

module.exports = { Budget, priceFor, usdFor, ladderLevel, dayKey, LADDER };

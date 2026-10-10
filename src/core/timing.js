'use strict';
/**
 * Timing samplers (SPEC §9.1, §8.2, §8.5, §15): inverse-CDF sampling of the persons' measured quantiles, typing
 * time, intra-burst gaps, reaction latency, settle delay, late-answer delay and the compose lead time.
 * Pure: randomness comes from the given Rng, time from the given `now`.
 *
 * All quantile arrays have 21 points (q0, q5, …, q100). Durations interpolate linearly in log space.
 */
const { hourOfWeek } = require('./features');

/** @typedef {import('../types').PersonStats} PersonStats */
/** @typedef {import('../types').ClaimCond} ClaimCond */
/** @typedef {import('../types').Rng} Rng */

const MIN_MS = 60_000;
const HOUR_MS = 3_600_000;

/**
 * @typedef {object} TimingCfg  GlobalConfig.timing
 * @property {number} scale
 * @property {number} minLatencyMs
 * @property {number} genLeadInitMs
 * @property {number} typingMinMs
 * @property {number} typingMaxMs
 * @property {number} typingRefreshMs
 * @property {number} maxRegen
 * @property {number} regenMaxAgeMs
 */

/** Defaults of GlobalConfig.timing (§19.1), for callers that pass a partial config. @type {Readonly<TimingCfg>} */
const TIMING_DEFAULTS = Object.freeze({
  scale: 1,
  minLatencyMs: 2000,
  genLeadInitMs: 6000,
  typingMinMs: 800,
  typingMaxMs: 25000,
  typingRefreshMs: 8000,
  maxRegen: 1,
  regenMaxAgeMs: 90000,
});

/** Typing speed used when a persona has no stats (thin data, tests). */
const DEFAULT_TYPING = Object.freeze({ cps: 5, overheadMs: 1000 });

/** §9.1 first part: typing shown at least this long before the first part, when compose finishes late. */
const FIRST_PART_MIN_TYPING_MS = 2000;
/** §9.1 later parts: the gap is at least this share of the part's typing time. */
const LATER_PART_TYPING_SHARE = 0.8;
/** §15 reaction latency: LogNormal medians (engaged / not), σ, clamp. */
const REACTION = Object.freeze({ engagedMedianMs: 20_000, idleMedianMs: 90_000, sigma: 0.8, minMs: 3000, maxMs: 300_000 });
/** §8.5 late answers: delay clamp and "activity > 10 % of peak" rule. */
const LATE = Object.freeze({ minMs: 5 * MIN_MS, peakShare: 0.1 });

/** @param {number} x @param {number} lo @param {number} hi */
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

/**
 * Inverse CDF of a quantile array (§9.1): u ∈ [0, 1] → value, linear between neighbouring points, in log space when
 * `log` and both points are > 0.
 * @param {readonly number[]} q quantiles, evenly spaced in probability (21 points: q0 … q100)
 * @param {number} u
 * @param {{ log?: boolean }} [o]
 */
function sampleQ(q, u, { log = true } = {}) {
  if (!Array.isArray(q) || q.length === 0) throw new TypeError('sampleQ : tableau de quantiles vide');
  if (q.length === 1) return q[0];
  const pos = clamp(Number.isFinite(u) ? u : 0.5, 0, 1) * (q.length - 1);
  const i = Math.min(Math.floor(pos), q.length - 2);
  const f = pos - i;
  const a = q[i];
  const b = q[i + 1];
  if (f === 0) return a;
  if (f === 1) return b;
  if (log && a > 0 && b > 0) return Math.exp(Math.log(a) + f * (Math.log(b) - Math.log(a)));
  return a + f * (b - a);
}

/**
 * @typedef {object} LatencyOptions
 * @property {number} [scale]  persona scales.latency
 * @property {number} [timingMult]  mode.timingMult (already clamped to [0.5, 2])
 * @property {Partial<TimingCfg>} [timing]  GlobalConfig.timing
 * @property {number} [horizonSec]  turnTaking.horizonSec (upper clamp, §9.1 "H·1000")
 */

/**
 * §9.1 L = clamp(sampleQ(stats.latency[cond]) · scales.latency · timing.scale · timingMult, minLatencyMs, H·1000).
 * @param {PersonStats|null|undefined} stats
 * @param {ClaimCond} cond
 * @param {Rng} rng
 * @param {LatencyOptions} [o]
 */
function latency(stats, cond, rng, o = {}) {
  const t = { ...TIMING_DEFAULTS, ...o.timing };
  const H = (o.horizonSec ?? 300) * 1000;
  const q = stats?.latency?.[cond];
  const base = Array.isArray(q) && q.length ? sampleQ(q, rng.u()) : fallbackLatency(cond, rng);
  return clamp(base * (o.scale ?? 1) * t.scale * (o.timingMult ?? 1), t.minLatencyMs, Math.max(t.minLatencyMs, H));
}

/**
 * Without stats: a log-uniform latency, shorter when addressed.
 * @param {ClaimCond} cond @param {Rng} rng
 */
function fallbackLatency(cond, rng) {
  const [lo, hi] = cond === 'addressed' ? [4000, 60_000] : cond === 'engaged' ? [6000, 120_000] : [15_000, 240_000];
  return sampleQ([lo, hi], rng.u());
}

/** @param {string|number} textOrChars */
const lengthOf = (textOrChars) => (typeof textOrChars === 'number' ? Math.max(0, textOrChars) : [...String(textOrChars ?? '')].length);

/**
 * §9.1 typing(t) = clamp(overheadMs + 1000·len(t)/cps · U(0.85, 1.15), typingMinMs, typingMaxMs).
 * Without an rng the factor is 1 (planning estimates).
 * @param {PersonStats|null|undefined} stats
 * @param {string|number} textOrChars text, or a character count (plan.estChars)
 * @param {Rng|null} [rng]
 * @param {{ timing?: Partial<TimingCfg> }} [o]
 */
function typingMs(stats, textOrChars, rng = null, o = {}) {
  const t = { ...TIMING_DEFAULTS, ...o.timing };
  const cps = stats?.typing?.cps && stats.typing.cps > 0 ? stats.typing.cps : DEFAULT_TYPING.cps;
  const overhead = stats?.typing && stats.typing.overheadMs >= 0 ? stats.typing.overheadMs : DEFAULT_TYPING.overheadMs;
  const jitter = rng ? 0.85 + 0.3 * rng.u() : 1;
  return clamp(overhead + (1000 * lengthOf(textOrChars) / cps) * jitter, t.typingMinMs, t.typingMaxMs);
}

/**
 * §9.1 gap before a later part of a burst: max(sampleQ(stats.bursts.intraGapMs), 0.8 · typing(part)).
 * @param {PersonStats|null|undefined} stats
 * @param {string|number} textOrChars the part being sent
 * @param {Rng} rng
 * @param {{ timing?: Partial<TimingCfg> }} [o]
 */
function burstGap(stats, textOrChars, rng, o = {}) {
  const q = stats?.bursts?.intraGapMs;
  const gap = Array.isArray(q) && q.length ? sampleQ(q, rng.u()) : sampleQ([1500, 8000], rng.u());
  return Math.max(gap, LATER_PART_TYPING_SHARE * typingMs(stats, textOrChars, rng, o));
}

/**
 * §9.1 reaction latency: LogNormal(median 20 s if engaged else 90 s, σ 0.8), clamped to [3 s, 5 min].
 * @param {Rng} rng
 * @param {boolean} engaged
 */
function reactionLatency(rng, engaged) {
  const median = engaged ? REACTION.engagedMedianMs : REACTION.idleMedianMs;
  return clamp(median * Math.exp(REACTION.sigma * rng.normal()), REACTION.minMs, REACTION.maxMs);
}

/**
 * @typedef {object} SettleCfg  GlobalConfig.turnTaking.settle
 * @property {number} minMs
 * @property {number} maxMs
 * @property {number} defaultMs
 * @property {number} hardCapMs
 * @property {number} typingExtendMs
 * @property {number} fastLaneMs
 * @property {number} afterBotMs
 */

/**
 * §8.2 settleMs(a) = clamp(Q80(intra-burst gaps of a) + 500, minMs, maxMs); defaultMs when a is unknown (< 200 msgs:
 * absent from stats/_global.json settleByUserId).
 * @param {{ q80IntraGapMs: number }|null|undefined} entry  GlobalStats.settleByUserId[authorId]
 * @param {SettleCfg} cfg
 */
function settleMs(entry, cfg) {
  if (!entry || !Number.isFinite(entry.q80IntraGapMs)) return cfg.defaultMs;
  return clamp(entry.q80IntraGapMs + 500, cfg.minMs, cfg.maxMs);
}

/**
 * §9.1 genStartAt = max(now, sendAt − typing(estChars) − genLead).
 * @param {{ now: number, sendAt: number, typingMs: number, genLeadMs: number }} o
 */
function genStartAt({ now, sendAt, typingMs: typing, genLeadMs }) {
  return Math.max(now, sendAt - typing - genLeadMs);
}

/**
 * §9.1 first part, compose done at tG: sendAt₁ = max(sendAt, tG + min(typing₁, 2 s));
 * typingStart = max(tG, sendAt₁ − typing₁).
 * @param {{ sendAt: number, tG: number, typingMs: number }} o
 */
function firstPartTimes({ sendAt, tG, typingMs: typing }) {
  const sendAt1 = Math.max(sendAt, tG + Math.min(typing, FIRST_PART_MIN_TYPING_MS));
  return { sendAt: sendAt1, typingStart: Math.max(tG, sendAt1 - typing) };
}

/**
 * Rolling p90 of the last `size` compose durations (§9.1 genLead), `initMs` until the first one.
 */
class GenLead {
  /** @param {{ initMs?: number, size?: number }} [o] */
  constructor({ initMs = TIMING_DEFAULTS.genLeadInitMs, size = 50 } = {}) {
    this.initMs = initMs;
    this.size = size;
    /** @type {number[]} */
    this.samples = [];
  }

  /** @param {number} ms */
  record(ms) {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.samples.push(ms);
    if (this.samples.length > this.size) this.samples.shift();
  }

  /** p90 (nearest rank), or initMs. */
  value() {
    if (!this.samples.length) return this.initMs;
    const s = [...this.samples].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.ceil(0.9 * s.length) - 1)];
  }
}

/**
 * §8.5 late-answer due time: delay ~ late.delayMs clamped to [5 min, maxAgeH], then pushed to the start of the next
 * hour where the twin's activity exceeds 10 % of its peak (an hour he is usually around).
 * @param {PersonStats|null|undefined} stats
 * @param {number} now
 * @param {Rng} rng
 * @param {{ maxAgeH: number, timeZone?: string }} o
 * @returns {{ dueAt: number, delayMs: number }}
 */
function lateAnswerDue(stats, now, rng, { maxAgeH, timeZone = 'Europe/Paris' }) {
  const maxMs = maxAgeH * HOUR_MS;
  const q = stats?.latency?.late?.delayMs;
  const raw = Array.isArray(q) && q.length ? sampleQ(q, rng.u()) : sampleQ([LATE.minMs, 2 * HOUR_MS], rng.u());
  let dueAt = now + Math.round(clamp(raw, LATE.minMs, Math.max(LATE.minMs, maxMs)));
  const how = stats?.activity?.how;
  if (Array.isArray(how) && how.length === 168) {
    const peak = Math.max(...how);
    const active = (/** @type {number} */ ts) => how[hourOfWeek(ts, timeZone)] > LATE.peakShare * peak;
    // Paris offsets are whole hours: UTC hour boundaries are local hour boundaries
    for (let h = 0; h < 168 && !active(dueAt); h++) dueAt = (Math.floor(dueAt / HOUR_MS) + 1) * HOUR_MS;
  }
  return { dueAt, delayMs: dueAt - now };
}

module.exports = {
  sampleQ,
  latency,
  typingMs,
  burstGap,
  reactionLatency,
  settleMs,
  genStartAt,
  firstPartTimes,
  lateAnswerDue,
  GenLead,
  TIMING_DEFAULTS,
  REACTION,
  LATE,
  FIRST_PART_MIN_TYPING_MS,
};

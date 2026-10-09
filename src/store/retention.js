'use strict';
/**
 * Retention job (SPEC §5.7 "nightly", §20 TTLs, C14): turns, outputs and summaries 30 d (`transcript.keepDays`),
 * claims and traces 14 d (`log.traceRetentionDays`), facts at their `expires_at`, expired mutes, counter buckets
 * older than the longest window, LLM call rows after 90 d.
 * Deleted turns are not waiting for this job: `turns.markDeleted` purges them at once.
 */
const { nullLogger } = require('../obs/log');

/** @typedef {import('./repos').Store} Store */
/** @typedef {import('../types').Clock} Clock */
/** @typedef {import('../types').Logger} Logger */

const DAY_MS = 86_400_000;

/**
 * @typedef {object} RetentionPolicy  days to keep
 * @property {number} turnsDays
 * @property {number} outputsDays
 * @property {number} summariesDays
 * @property {number} claimsDays
 * @property {number} tracesDays
 * @property {number} llmCallsDays  not set by the spec: cost history, small rows
 * @property {number} countersDays  must exceed the longest counter window (7 d)
 */

/** @type {Readonly<RetentionPolicy>} */
const DEFAULT_POLICY = Object.freeze({
  turnsDays: 30, outputsDays: 30, summariesDays: 30, claimsDays: 14, tracesDays: 14, llmCallsDays: 90, countersDays: 8,
});

/** The parts of GlobalConfig the job reads (GlobalConfig is assignable to it). */
/** @typedef {{ timeZone?: string, transcript?: { keepDays?: number }, log?: { traceRetentionDays?: number } }} RetentionConfig */

/** @param {RetentionConfig} [cfg] @returns {RetentionPolicy} */
function retentionPolicy(cfg = {}) {
  const keep = cfg.transcript?.keepDays ?? DEFAULT_POLICY.turnsDays;
  const traces = cfg.log?.traceRetentionDays ?? DEFAULT_POLICY.tracesDays;
  return { ...DEFAULT_POLICY, turnsDays: keep, outputsDays: keep, summariesDays: keep, claimsDays: traces, tracesDays: traces };
}

/**
 * Deletes everything past its TTL in one transaction. Returns the rows deleted per table.
 * @param {Store} store @param {number} now @param {RetentionPolicy} [policy]
 */
function runRetention(store, now, policy = DEFAULT_POLICY) {
  /** @param {number} days */
  const before = (days) => now - days * DAY_MS;
  const counts = store.db.tx(() => ({
    turns: store.turns.deleteOlderThan(before(policy.turnsDays)),
    outputs: store.outputs.deleteOlderThan(before(policy.outputsDays)),
    summaries: store.summaries.deleteOlderThan(before(policy.summariesDays)),
    claims: store.claims.deleteOlderThan(before(policy.claimsDays)),
    traces: store.traces.deleteOlderThan(before(policy.tracesDays)),
    facts: store.facts.deleteExpired(now),
    mutes: store.mutes.deleteExpired(now),
    counters: store.counters.deleteOlderThan(before(policy.countersDays)),
    llmCalls: store.llmCalls.deleteOlderThan(before(policy.llmCallsDays)),
  }));
  if (Object.values(counts).some((n) => n > 0)) store.db.checkpoint();
  return counts;
}

/** @type {Map<string, Intl.DateTimeFormat>} */
const formats = new Map();

/**
 * Local calendar day and hour of `ts` in `timeZone`.
 * @param {number} ts @param {string} timeZone
 * @returns {{ day: string, hour: number }} day as YYYY-MM-DD
 */
function localDayHour(ts, timeZone) {
  let f = formats.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
    formats.set(timeZone, f);
  }
  /** @type {Record<string, string>} */
  const p = {};
  for (const { type, value } of f.formatToParts(ts)) p[type] = value;
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

/**
 * The local day to run the job for, or null: once per local day, from `hour` on (and at once if it never ran).
 * @param {string|null} lastDay @param {number} now @param {string} timeZone @param {number} [hour]
 * @returns {string|null}
 */
function retentionDue(lastDay, now, timeZone, hour = 4) {
  const { day, hour: h } = localDayHour(now, timeZone);
  if (lastDay === null) return day;
  return day !== lastDay && h >= hour ? day : null;
}

const KV_LAST_DAY = 'retention.lastDay';

/**
 * Checks every hour (and once now) whether the nightly run is due; the last run day is kept in `kv`, so a restart
 * neither skips nor repeats it. Errors are logged, never thrown.
 * @param {{ store: Store, clock: Clock, log?: Logger, cfg?: RetentionConfig, hour?: number, everyMs?: number }} o
 */
function startRetention({ store, clock, log = nullLogger, cfg = {}, hour = 4, everyMs = 3_600_000 }) {
  const timeZone = cfg.timeZone ?? 'Europe/Paris';
  const policy = retentionPolicy(cfg);
  const check = () => {
    try {
      const now = clock.now();
      const day = retentionDue(store.kv.get(KV_LAST_DAY, /** @type {string|null} */ (null)), now, timeZone, hour);
      if (!day) return null;
      const counts = runRetention(store, now, policy);
      store.kv.set(KV_LAST_DAY, day);
      log.info('rétention', { day, ...counts });
      return counts;
    } catch (e) {
      log.warn('rétention en échec', { err: e });
      return null;
    }
  };
  check();
  const timer = clock.setInterval(check, everyMs);
  return { check, stop: () => clock.clearInterval(timer) };
}

module.exports = { runRetention, retentionPolicy, retentionDue, localDayHour, startRetention, DEFAULT_POLICY, DAY_MS, KV_LAST_DAY };

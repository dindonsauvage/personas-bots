'use strict';
/** Shared helpers of the LLM gateway tests (no network). */
const { GlobalConfigSchema } = require('../../src/data/schemas');
const { createLogger } = require('../../src/obs/log');
const { VirtualClock } = require('../../src/core/clock');
const { LlmClient } = require('../../src/llm/client');
const { createStubProvider } = require('../../src/llm/providers/stub');
const { makeRng } = require('../../src/core/rng');

/** @typedef {import('../../src/types').GlobalConfig['llm']} LlmConfig */
/** @typedef {import('../../src/types').LogLevel} LogLevel */

/** 2026-10-09 12:00 UTC (14:00 in Paris). */
const T0 = Date.UTC(2026, 9, 9, 12, 0, 0);

/**
 * The A1 routes these tests were written against, pinned so that later default changes (A1-bis) keep their meaning.
 * No per-route rps: the timings below follow the global rps only (lanes have their own test).
 */
const TEST_ROUTES = Object.freeze({
  reply: { provider: 'mistral', model: 'mistral-large-2512', fallbackModel: 'mistral-small-latest' },
  cheap: { provider: 'mistral', model: 'mistral-small-latest' },
  embed: { provider: 'mistral', model: 'mistral-embed' },
  moderation: { provider: 'mistral', model: 'mistral-moderation-2603' },
  vision: { provider: 'mistral', model: 'mistral-small-latest' },
  judge: { provider: 'mistral', model: 'mistral-medium-latest' },
});

/**
 * A validated `global.llm` (A1 prices, TEST_ROUTES), overridden by `llm` (`llm.routes` merged route by route). No
 * per-model rps (A8.3) unless `llm.modelRps` is given: the timings follow the global rps only.
 * @param {Record<string, unknown>} [llm]
 * @returns {LlmConfig}
 */
function makeCfg(llm = {}) {
  const routes = { ...TEST_ROUTES, .../** @type {object} */ (llm.routes ?? {}) };
  return GlobalConfigSchema.parse({ version: 2, llm: { rps: 1000, modelRps: {}, ...llm, routes } }).llm;
}

/** Logger that keeps every line. */
function captureLog() {
  /** @type {{ line: string, level: LogLevel }[]} */
  const lines = [];
  const log = createLogger({ level: 'debug', sink: (line, level) => lines.push({ line, level }) });
  /** @param {LogLevel} level @param {RegExp} re */
  const count = (level, re) => lines.filter((l) => l.level === level && re.test(l.line)).length;
  return { log, lines, count };
}

/**
 * Advances the virtual clock timer by timer until `promise` settles; returns it.
 * @template T
 * @param {VirtualClock} clock
 * @param {Promise<T>} promise
 * @returns {Promise<T>}
 */
async function drive(clock, promise) {
  let done = false;
  promise.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < 10_000 && !done; i++) {
    const next = clock.nextDue();
    if (next === null) await new Promise((r) => setImmediate(r));
    else await clock.advanceTo(Math.max(next, clock.now()));
  }
  return promise;
}

/**
 * A client on a virtual clock with stub providers (all routes go to provider "mistral" by default).
 * @param {{ llm?: Record<string, unknown>, stub?: Parameters<typeof createStubProvider>[0],
 *   client?: Partial<ConstructorParameters<typeof LlmClient>[0]>, start?: number }} [o]
 */
function makeClient(o = {}) {
  const clock = new VirtualClock(o.start ?? T0);
  const cap = captureLog();
  const stub = createStubProvider({ name: 'mistral', clock, ...o.stub });
  /** @type {import('../../src/llm/types').UsageRecord[]} */
  const usage = [];
  /** @type {import('../../src/llm/types').BudgetLevelEvent[]} */
  const levels = [];
  const client = new LlmClient({
    cfg: makeCfg(o.llm),
    clock,
    log: cap.log,
    rng: makeRng('test-llm'),
    providers: { mistral: stub },
    cache: null,
    onUsage: (r) => usage.push(r),
    onBudgetLevel: (ev) => levels.push(ev),
    ...o.client,
  });
  return { client, clock, stub, usage, levels, ...cap };
}

/** @param {string} content */
const userMsg = (content) => [{ role: /** @type {const} */ ('user'), content }];

module.exports = { T0, TEST_ROUTES, makeCfg, captureLog, drive, makeClient, userMsg };

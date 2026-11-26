'use strict';
/**
 * LlmClient (SPEC §4, §13.2, AMENDMENTS A1): the only way the engine talks to an LLM.
 * One request = cache lookup → [budget gate → breaker → priority queue → provider attempt → retry]* → cost → usage log.
 * - Routes (`llm.routes`) pick the provider and model; a route's `fallbackModel` answers when the provider refuses
 *   the model with 403 tier_not_allowed, or with a 429 whose per-model quota is 0 (warned once, remembered
 *   `fallbackRetryMs`, then the primary is retried). Neither refusal is retried nor counts for the breaker.
 *   A null route other than replyAddressed (e.g. `vision`) is disabled: calls fail with a `config` error.
 * - Rate: every call start is spaced by 1/`llm.rps`, a route with its own `rps` (A1-bis) is also spaced by
 *   1/route.rps, and every MODEL by 1/`llm.modelRps[model]` (A8.3: the provider's quotas are per model, shared by the
 *   routes that call it; a model id matches its "-latest" / dated aliases; an unlisted model gets the rps of the route
 *   calling it). A call runs at the minimum of the three (queue lanes, see ./queue.js).
 * - Retries: 429 honours Retry-After (≤ 30 s) else 1-2-4 s ± 25 % jitter, up to `retries`; 5xx / timeout / network:
 *   2 retries; anything else (400, auth, …): none. 400s are logged with the prompt hash.
 * - Budget ladder on `budget.dailyUsd` (levels 0-3, see BudgetSnapshot): from level 2 only P0 chat calls pass
 *   (embeddings too: the query embedding of an addressed reply is part of it and costs ~nothing), at level 3 only
 *   moderation (free, and the distress gate needs it). Failure always surfaces as an LlmError: callers fall silent.
 * Never logs text: ids, models, numbers and hashes only.
 */
const { LlmError, RETRYABLE, BREAKER_KINDS, asLlmError, isModelRefused } = require('./errors');
const { PriorityLimiter } = require('./queue');
const { Breaker } = require('./breaker');
const { Budget, priceFor, usdFor } = require('./budget');
const { LlmCache, requestKey } = require('./cache');
const { createProvider } = require('./providers');
const { isTruncated } = require('./providers/common');
const { RealClock } = require('../core/clock');
const { makeRng } = require('../core/rng');
const { nullLogger } = require('../obs/log');

/** @typedef {import('../types').GlobalConfig['llm']} LlmConfig */
/** @typedef {import('../types').LlmRoute} LlmRoute */
/** @typedef {import('../types').Secrets} Secrets */
/** @typedef {import('../types').Clock} Clock */
/** @typedef {import('../types').Rng} Rng */
/** @typedef {import('../types').Logger} Logger */
/** @typedef {import('./types').Provider} Provider */
/** @typedef {import('./types').ProviderCapabilities} ProviderCapabilities */
/** @typedef {import('./types').ChatOptions} ChatOptions */
/** @typedef {import('./types').ChatParams} ChatParams */
/** @typedef {import('./types').ChatResult} ChatResult */
/** @typedef {import('./types').CallOptions} CallOptions */
/** @typedef {import('./types').CallControl} CallControl */
/** @typedef {import('./types').TokenUsage} TokenUsage */
/** @typedef {import('./types').UsageRecord} UsageRecord */
/** @typedef {import('./types').BudgetSnapshot} BudgetSnapshot */
/** @typedef {import('./types').BudgetLevelEvent} BudgetLevelEvent */
/** @typedef {import('./cache').LlmCache} LlmCacheT */
/** @typedef {'chat'|'embed'|'moderate'} CallKind */

/** Default queue priority by purpose (§13.2: P0 addressed replies and moderation … P4 eval). */
const PURPOSE_PRIORITY = /** @type {Record<string, number>} */ ({
  moderation: 0, reply: 1, embed: 1, vision: 2, initiative: 2, late: 2, summary: 3, facts: 3, memory: 3,
  eval: 4, judge: 4, pipeline: 4,
});
const DEFAULT_PRIORITY = 2;
/** A longer Retry-After means a quota, not a burst: give up instead of answering minutes late. */
const MAX_RETRY_AFTER_MS = 30_000;
const SERVER_RETRIES = 2;
const BACKOFF_BASE_MS = 1000;
/** G14: how long an embedding is answered from memory (the same window read by bots answering one burst). */
const EMBED_MEMO_MS = 10 * 60_000;
/** G14: embeddings remembered at most. */
const EMBED_MEMO_MAX = 256;

/**
 * A promise that also rejects (`aborted`) when the signal fires; the promise itself goes on.
 * @template T @param {Promise<T>} p @param {AbortSignal|undefined} signal @returns {Promise<T>}
 */
function raceSignal(p, signal) {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(new LlmError('aborted', 'appel annulé'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new LlmError('aborted', 'appel annulé'));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then((v) => {
      signal.removeEventListener('abort', onAbort);
      resolve(v);
    }, (e) => {
      signal.removeEventListener('abort', onAbort);
      reject(e);
    });
  });
}

/** @param {number|undefined} p @param {string} purpose */
function priorityOf(p, purpose) {
  const v = p ?? PURPOSE_PRIORITY[purpose] ?? DEFAULT_PRIORITY;
  return Number.isFinite(v) ? Math.min(4, Math.max(0, Math.round(v))) : DEFAULT_PRIORITY;
}

/**
 * clock.sleep that an AbortSignal can interrupt.
 * @param {Clock} clock @param {number} ms @param {AbortSignal|undefined} signal
 * @returns {Promise<void>}
 */
function sleep(clock, ms, signal) {
  if (!signal) return clock.sleep(ms);
  if (signal.aborted) return Promise.reject(new LlmError('aborted', 'appel annulé'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clock.clearTimeout(h);
      reject(new LlmError('aborted', 'appel annulé'));
    };
    const h = clock.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** @param {LlmError} err @param {number} attempts */
function withAttempts(err, attempts) {
  err.attempts = attempts;
  return err;
}

class LlmClient {
  /**
   * @param {object} o
   * @param {LlmConfig} o.cfg  `global.llm`
   * @param {Secrets|null} [o.secrets]  API keys by provider name
   * @param {Clock} [o.clock]
   * @param {Logger} [o.log]
   * @param {Rng} [o.rng]  backoff jitter
   * @param {Record<string, Provider>} [o.providers]  ready-made providers by name (tests, sim); others are built from cfg
   * @param {LlmCacheT|null} [o.cache]  default: opened at `cachePath` in `cfg.cache` mode
   * @param {string|null} [o.cachePath]  e.g. data/cache/llm.sqlite (`paths.llmCache`); null = in memory
   * @param {typeof globalThis.fetch} [o.fetch]
   * @param {string} [o.timeZone]  day boundary of dailyUsd (`global.timeZone`)
   * @param {number} [o.spentToday]  USD already spent today (restored from the usage log at boot)
   * @param {(rec: UsageRecord) => void} [o.onUsage]  usage log (SPEC §20 llm_calls), called for every request
   * @param {(ev: BudgetLevelEvent) => void} [o.onBudgetLevel]  budget ladder changes (control-channel announcement)
   */
  constructor({
    cfg, secrets = null, clock = new RealClock(), log = nullLogger, rng = makeRng('llm'), providers = {}, cache,
    cachePath = null, fetch: fetchImpl, timeZone = 'Europe/Paris', spentToday = 0, onUsage, onBudgetLevel,
  }) {
    this._cfg = cfg;
    this._secrets = secrets;
    this._clock = clock;
    this._log = log;
    this._rng = rng;
    this._fetch = fetchImpl;
    this._onUsage = onUsage;
    this._onBudgetLevel = onBudgetLevel;
    /** @type {Map<string, Provider>} */
    this._providers = new Map(Object.entries(providers));
    /** @type {Map<string, Breaker>} */
    this._breakers = new Map();
    this._limiter = new PriorityLimiter({ concurrency: cfg.concurrency, rps: cfg.rps, clock, lanes: routeRps(cfg.routes) });
    this._budget = new Budget({
      dailyUsd: cfg.budget.dailyUsd, clock, timeZone, spentToday, onLevel: (ev) => this._announceLevel(ev),
    });
    if (cache === undefined && cfg.cache !== 'off' && cachePath === null) {
      log.warn('cache LLM en mémoire seulement (chemin absent)', { mode: cfg.cache });
    }
    /** @type {LlmCacheT|null} */
    this._cache = cache !== undefined ? cache : LlmCache.open(cachePath, cfg.cache, { now: () => clock.now() });
    /** primary model → time until which it is skipped (A1 tier fallback) */
    /** @type {Map<string, number>} */
    this._blocked = new Map();
    /** @type {Set<string>} */
    this._tierWarned = new Set();
    /** @type {Set<string>} */
    this._unpricedWarned = new Set();
    /** G14: embeddings answered within EMBED_MEMO_MS (no record/replay cache only), by request key @type {Map<string, { vectors: number[][], ts: number, model: string }>} */
    this._embedMemo = new Map();
    /** G14: embedding calls in flight, by request key @type {Map<string, Promise<number[][]>>} */
    this._embedInflight = new Map();
  }

  // ───────────────────────────── public API (§4) ─────────────────────────────

  /**
   * @param {ChatOptions} o
   * @returns {Promise<ChatResult>}
   */
  async chat(o) {
    const route = o.route ?? 'cheap';
    const purpose = o.purpose ?? route;
    const params = this._chatParams(o, this._provider(this._route(route).provider).capabilities);
    const r = await this._execute('chat', { ...o, route, purpose }, params, (p, model, ctl) => p.chat({ ...this._reasoned(params, model), model, ...ctl }));
    // G16: a thinking model is not sent the stop sequences (they would cut its thinking): its answers are cut here
    const stops = params.stop?.length && this._reasoned(params, r.model) !== params ? params.stop : null;
    return {
      choices: stops ? r.resp.choices.map((c) => cutAtStop(c, stops)) : r.resp.choices,
      finish: r.resp.finish,
      usage: r.resp.usage,
      usd: r.usd,
      ms: r.ms,
      cacheHit: r.cacheHit,
      model: r.model,
      fallback: r.fallback,
      promptHash: r.promptHash,
    };
  }

  /**
   * One vector per text, in order (route "embed").
   * @param {readonly string[]} texts
   * @param {CallOptions} [o]
   * @returns {Promise<Float32Array[]>}
   */
  async embed(texts, o = {}) {
    if (texts.length === 0) return [];
    const inputs = [...texts];
    const route = o.route ?? 'embed';
    const run = (/** @type {AbortSignal|undefined} */ signal) => this._execute('embed', { ...o, signal, route, purpose: o.purpose ?? 'embed' }, { inputs },
      (p, model, ctl) => p.embed({ model, inputs, ...ctl }))
      .then((r) => r.resp.vectors);
    // G14 (live test 2026-10-18: 5 of the 37 query embeddings were the same text as one a few seconds before — bots
    // answering one burst read the same window): without the record/replay cache (live: llm.cache "off"), the same
    // request within EMBED_MEMO_MS is answered from memory, and one in flight is shared (no second call)
    if (this._cache !== null) return (await run(o.signal)).map((v) => Float32Array.from(v));
    const key = requestKey('embed', this.modelFor(route, o.model ?? null), { inputs });
    const now = this._clock.now();
    const hit = this._embedMemo.get(key);
    if (hit && now - hit.ts <= EMBED_MEMO_MS) {
      // a usage row like a cache hit (no call, no cost): the live usage log shows what the memory saved
      this._record({
        ts: now, kind: 'embed', purpose: o.purpose ?? 'embed', route, provider: this._route(route).provider, model: hit.model,
        priority: priorityOf(o.priority, o.purpose ?? 'embed'), inTok: 0, outTok: 0, cachedTok: 0, usd: 0, ms: 0, status: 'cache',
        cacheHit: true, fallback: false, attempts: 0, promptHash: key.slice(0, 16),
      });
      return hit.vectors.map((v) => Float32Array.from(v));
    }
    const waiting = this._embedInflight.get(key);
    if (waiting) {
      try {
        return (await raceSignal(waiting, o.signal)).map((v) => Float32Array.from(v));
      } catch (e) {
        // the shared call failed (its own priority, a transient error): this caller makes its own, as before G14
        if (asLlmError(e).kind === 'aborted' && o.signal?.aborted) throw e;
        return (await run(o.signal)).map((v) => Float32Array.from(v));
      }
    }
    const model = this.modelFor(route, o.model ?? null);
    // the shared call carries no claim's signal: one caller cancelled must not fail the others (each races its own)
    const shared = run(undefined).then((vectors) => {
      this._memoSet(key, { vectors, ts: this._clock.now(), model });
      return vectors;
    }).finally(() => this._embedInflight.delete(key));
    this._embedInflight.set(key, shared);
    return (await raceSignal(shared, o.signal)).map((v) => Float32Array.from(v));
  }

  /**
   * G14: remembers an embedding (EMBED_MEMO_MAX entries, the oldest out first; expired ones go too).
   * @param {string} key @param {{ vectors: number[][], ts: number, model: string }} v
   */
  _memoSet(key, v) {
    this._embedMemo.delete(key);
    this._embedMemo.set(key, v);
    for (const [k, e] of this._embedMemo) {
      if (this._embedMemo.size <= EMBED_MEMO_MAX && v.ts - e.ts <= EMBED_MEMO_MS) break;
      this._embedMemo.delete(k);
    }
  }

  /**
   * Category scores per text, in order (route "moderation", P0 by default).
   * @param {string|readonly string[]} texts
   * @param {CallOptions} [o]
   * @returns {Promise<Record<string, number>[]>}
   */
  async moderate(texts, o = {}) {
    const inputs = typeof texts === 'string' ? [texts] : [...texts];
    if (inputs.length === 0) return [];
    const route = o.route ?? 'moderation';
    const provider = this._provider(this._route(route).provider);
    if (!provider.capabilities.moderation) {
      throw new LlmError('unsupported', `le fournisseur ${provider.name} ne fait pas de modération`);
    }
    const r = await this._execute('moderate', { ...o, route, purpose: o.purpose ?? 'moderation' }, { inputs },
      (p, model, ctl) => p.moderate({ model, inputs, ...ctl }));
    return r.resp.results;
  }

  /** @returns {BudgetSnapshot} */
  budget() {
    return this._budget.snapshot();
  }

  /**
   * True while the breaker of the route's provider is open (half-open counts as closed: the next call is the probe).
   * @param {string} [route]
   */
  breakerOpen(route = 'reply') {
    return this.breakerState(route) === 'open';
  }

  /** @param {string} [route] */
  breakerState(route = 'reply') {
    return this._breaker(this._route(route).provider).state();
  }

  /**
   * Capabilities of the route's provider (e.g. the composer asks for n = 3 only if `n`).
   * @param {string} [route]
   * @param {string|null} [model]  the call's own model, when it has one (G16: `n` depends on the model too)
   * @returns {ProviderCapabilities}
   */
  capabilities(route = 'reply', model = null) {
    const caps = this._provider(this._route(route).provider).capabilities;
    // G16: a model of `llm.oneCandidate` answers one candidate per call whatever its provider can do
    if (caps.n && this._oneCandidate(this.modelFor(route, model))) return { ...caps, n: false };
    return caps;
  }

  /** G16: `llm.oneCandidate` holds this model. @param {string} model */
  _oneCandidate(model) {
    return (this._cfg.oneCandidate ?? []).includes(model);
  }

  /**
   * Model a call on this route would use now (primary, or its fallback while the primary is tier-blocked).
   * @param {string} [route]
   * @param {string|null} [override] persona.llm.model
   */
  modelFor(route = 'reply', override = null) {
    const r = this._route(route);
    const primary = override ?? r.model;
    return r.fallbackModel && r.fallbackModel !== primary && this._isBlocked(primary) ? r.fallbackModel : primary;
  }

  queueStats() {
    return this._limiter.stats();
  }

  close() {
    this._cache?.close();
  }

  // ───────────────────────────── request pipeline ─────────────────────────────

  /**
   * @template {{ usage: TokenUsage }} R
   * @param {CallKind} kind
   * @param {CallOptions & { route: string, purpose: string }} o
   * @param {object} params  generation parameters (cache key)
   * @param {(p: Provider, model: string, ctl: CallControl) => Promise<R>} invoke
   * @returns {Promise<{ resp: R, model: string, usd: number, ms: number, cacheHit: boolean, fallback: boolean, promptHash: string }>}
   */
  async _execute(kind, o, params, invoke) {
    const t0 = this._clock.now();
    const route = this._route(o.route);
    const provider = this._provider(route.provider);
    const priority = priorityOf(o.priority, o.purpose);
    const lane = this._laneOf(o.route);
    const routeRpsValue = this._route(lane).rps ?? null;
    const primary = o.model ?? route.model;
    const fallback = route.fallbackModel && route.fallbackModel !== primary ? route.fallbackModel : null;
    let model = fallback && this._isBlocked(primary) ? fallback : primary;
    let attempts = 0;

    for (;;) {
      const key = requestKey(kind, model, kind === 'chat' ? this._reasoned(/** @type {ChatParams} */ (params), model) : params);
      const promptHash = key.slice(0, 16);
      const usedFallback = model !== primary;
      /** @param {Partial<UsageRecord>} f */
      const record = (f) => this._record({
        ts: t0, kind, purpose: o.purpose, route: o.route, provider: provider.name, model, priority,
        inTok: 0, outTok: 0, cachedTok: 0, usd: 0, ms: this._clock.now() - t0, status: 'ok', cacheHit: false,
        fallback: usedFallback, attempts, promptHash, ...f,
      });

      if (this._cache) {
        /** @type {R|undefined} */
        const hit = this._cacheGet(key);
        if (hit !== undefined) {
          record({ status: 'cache', cacheHit: true, ...tokenFields(hit.usage) });
          return { resp: hit, model, usd: 0, ms: this._clock.now() - t0, cacheHit: true, fallback: usedFallback, promptHash };
        }
        if (this._cache.mode === 'ro') {
          // A recording made while the primary was tier-blocked holds the fallback's answer.
          if (!usedFallback && fallback) {
            model = fallback;
            continue;
          }
          const err = new LlmError('cache_miss', `cache LLM en lecture seule : requête absente (${promptHash})`);
          record({ status: err.kind });
          this._logFailure(err, { kind, purpose: o.purpose, route: o.route, model, promptHash });
          throw err;
        }
      }

      try {
        const lanes = [lane, this._modelLane(model, routeRpsValue)];
        const { resp, tries } = await this._attempts(provider, priority, kind, o.signal, lanes, (ctl) => invoke(provider, model, ctl));
        attempts += tries;
        if (kind === 'chat' && this._redirected(model, /** @type {any} */ (resp).model)) {
          // billed all the same: counted at the price of the model that answered
          this._budget.add(this._cost(provider, /** @type {any} */ (resp).model, resp.usage));
          throw new LlmError('redirect', `modèle ${model} servi par ${/** @type {any} */ (resp).model}`);
        }
        if (!usedFallback) this._unblock(primary, o.route);
        const usd = this._cost(provider, model, resp.usage);
        this._budget.add(usd);
        this._cacheSet(key, resp, { kind, model });
        const ms = this._clock.now() - t0;
        record({ ...tokenFields(resp.usage), usd, ms, attempts });
        this._log.debug('appel LLM', { kind, purpose: o.purpose, route: o.route, model, usd, ms, attempts, fallback: usedFallback });
        return { resp, model, usd, ms, cacheHit: false, fallback: usedFallback, promptHash };
      } catch (e) {
        const err = asLlmError(e);
        attempts += err.attempts;
        if (isModelRefused(err) && !usedFallback && fallback) {
          record({ status: err.kind, attempts });
          this._block(primary, fallback, o.route, err);
          model = fallback;
          continue;
        }
        withAttempts(err, attempts);
        record({ status: err.kind, attempts });
        this._logFailure(err, { kind, purpose: o.purpose, route: o.route, model, promptHash });
        throw err;
      }
    }
  }

  /**
   * Attempts with retries; each one passes the budget gate, the breaker and the queue.
   * @template R
   * @param {Provider} provider
   * @param {number} priority
   * @param {CallKind} kind
   * @param {AbortSignal|undefined} signal
   * @param {readonly string[]} lanes  the route's queue lane (its own rps, A1-bis) and the model's (A8.3)
   * @param {(ctl: CallControl) => Promise<R>} fn
   * @returns {Promise<{ resp: R, tries: number }>}
   */
  async _attempts(provider, priority, kind, signal, lanes, fn) {
    const breaker = this._breaker(provider.name);
    for (let attempt = 1; ; attempt++) {
      const refusal = this._budgetRefusal(priority, kind);
      if (refusal) throw withAttempts(new LlmError('budget', refusal), attempt - 1);
      if (!breaker.allow()) throw withAttempts(new LlmError('breaker_open', `disjoncteur ouvert (${provider.name})`), attempt - 1);
      /** @type {() => void} */
      let release;
      try {
        release = await this._limiter.acquire(priority, signal, lanes);
      } catch (e) {
        breaker.release();
        throw withAttempts(asLlmError(e), attempt - 1);
      }
      // The breaker may have opened while this call waited in the queue (429 storm): do not send it.
      if (breaker.state() === 'open') {
        release();
        throw withAttempts(new LlmError('breaker_open', `disjoncteur ouvert (${provider.name})`), attempt - 1);
      }
      try {
        const resp = await fn({ timeoutMs: this._cfg.timeoutMs, signal });
        release();
        if (breaker.success()) this._log.info('disjoncteur LLM refermé', { provider: provider.name });
        return { resp, tries: attempt };
      } catch (e) {
        release();
        const err = asLlmError(e);
        if (BREAKER_KINDS.has(err.kind)) {
          if (breaker.failure()) {
            this._log.warn('disjoncteur LLM ouvert', {
              provider: provider.name, failures: breaker.failures(), openMs: this._cfg.breaker.openMs, cause: err.kind,
            });
          }
        } else if (err.kind === 'aborted') {
          breaker.release();
        } else if (breaker.success()) {
          // the provider answered (400, tier refusal…): it is up
          this._log.info('disjoncteur LLM refermé', { provider: provider.name });
        }
        const delay = this._retryDelay(err, attempt);
        if (delay === null) throw withAttempts(err, attempt);
        this._log.debug('nouvel essai LLM', { provider: provider.name, cause: err.kind, status: err.status, attempt, delayMs: delay });
        try {
          await sleep(this._clock, delay, signal);
        } catch (e2) {
          throw withAttempts(asLlmError(e2), attempt);
        }
      }
    }
  }

  /**
   * @param {LlmError} err
   * @param {number} attempt attempts made so far (≥ 1)
   * @returns {number|null} delay before the next attempt, or null to give up
   */
  _retryDelay(err, attempt) {
    const backoff = () => Math.round(BACKOFF_BASE_MS * 2 ** (attempt - 1) * (0.75 + 0.5 * this._rng.u()));
    const honour = () => {
      const ra = /** @type {number} */ (err.retryAfterMs);
      return ra > MAX_RETRY_AFTER_MS ? null : ra + Math.round(250 * this._rng.u());
    };
    if (err.kind === 'rate_limit') {
      if (attempt > this._cfg.retries) return null;
      return err.retryAfterMs !== null ? honour() : backoff();
    }
    if (RETRYABLE.has(err.kind)) {
      if (attempt > Math.min(SERVER_RETRIES, this._cfg.retries)) return null;
      return err.retryAfterMs !== null ? honour() : backoff();
    }
    return null;
  }

  /**
   * @param {number} priority
   * @param {CallKind} kind
   * @returns {string|null} refusal reason
   */
  _budgetRefusal(priority, kind) {
    if (kind === 'moderate') return null;
    const { level } = this._budget.snapshot();
    if (level >= 3) return 'budget LLM du jour dépassé (≥ 120 %) : LLM coupé';
    if (level >= 2 && priority > 0 && kind === 'chat') return 'budget LLM du jour atteint (≥ 100 %) : priorité 0 seulement';
    return null;
  }

  // ───────────────────────────── helpers ─────────────────────────────

  /**
   * Generation parameters filtered by the provider's capabilities (undefined = omitted, also from the cache key).
   * @param {ChatOptions} o
   * @param {ProviderCapabilities} caps
   * @returns {ChatParams}
   */
  _chatParams(o, caps) {
    if (!Array.isArray(o.messages) || o.messages.length === 0) throw new LlmError('bad_request', 'chat sans messages');
    const n = o.n !== undefined && o.n > 1 && caps.n ? o.n : undefined;
    const keepFormat = o.responseFormat === undefined || o.responseFormat === 'text' || caps.jsonObject;
    return {
      messages: o.messages.map((m) => ({ role: m.role, content: m.content })),
      temperature: o.temperature,
      topP: o.topP,
      maxTokens: o.maxTokens,
      n,
      stop: o.stop === undefined ? undefined : Array.isArray(o.stop) ? [...o.stop] : [/** @type {string} */ (o.stop)],
      seed: caps.seed ? o.seed : undefined,
      presencePenalty: caps.penalties ? o.presencePenalty : undefined,
      frequencyPenalty: caps.penalties ? o.frequencyPenalty : undefined,
      responseFormat: keepFormat ? o.responseFormat : undefined,
    };
  }

  /**
   * G16: the parameters as a model of `llm.reasoning` needs them — its effort, room for its thinking in `maxTokens`,
   * and no stop sequence (the API applies them to the thinking too: a blank line in it ended the generation before the
   * answer; chat() cuts the answer instead); any other model: the parameters themselves (same request, same cache key
   * as before).
   * @param {ChatParams} params @param {string} model
   * @returns {ChatParams}
   */
  _reasoned(params, model) {
    const table = this._cfg.reasoning ?? {};
    const r = Object.hasOwn(table, model) ? table[model] : undefined;
    // G16: one candidate per call for a model of `llm.oneCandidate` (it answers 400 to n > 1), e.g. as a route's fallback
    const p = params.n !== undefined && params.n > 1 && this._oneCandidate(model) ? { ...params, n: undefined } : params;
    if (!r) return p;
    return { ...p, stop: undefined, reasoningEffort: r.effort, maxTokens: p.maxTokens === undefined ? undefined : p.maxTokens + r.maxTokens };
  }

  /**
   * G16: the API answered with a thinking model (`llm.reasoning`) that is not the one asked — a retired id served by
   * its family's latest model. Its answer was made with the wrong parameters (no room for the thinking, stop sequences
   * cutting it): it is not used.
   * @param {string} asked @param {string|null|undefined} served
   */
  _redirected(asked, served) {
    const table = this._cfg.reasoning ?? {};
    return typeof served === 'string' && served !== asked && Object.hasOwn(table, served) && !Object.hasOwn(table, asked);
  }

  /** @param {string} name @returns {LlmRoute} */
  _route(name) {
    const routes = /** @type {Record<string, LlmRoute|null|undefined>} */ (this._cfg.routes);
    const r = Object.hasOwn(routes, name) ? routes[name] : undefined;
    if (r) return r;
    if (r === null && name === 'replyAddressed') return this._cfg.routes.reply;
    if (r === null) throw new LlmError('config', `route LLM désactivée : ${name}`);
    throw new LlmError('config', `route LLM inconnue : ${name}`);
  }

  /**
   * Queue lane of a route: its own name, or "reply" for a null replyAddressed (same route, same rps budget).
   * @param {string} name
   */
  _laneOf(name) {
    return name === 'replyAddressed' && this._cfg.routes.replyAddressed === null ? 'reply' : name;
  }

  /**
   * Queue lane of a model (A8.3), created at its first use: `llm.modelRps` (the model or one of its aliases), else
   * the rps of the route calling it. No rps at all: no lane of its own (the route and global limits still apply).
   * G16: when `llm.modelRps` lists several ids of one family, each listed id is a model of its own with its own lane
   * (`mistral-large-2512` is Large 3, 15 requests a minute; `mistral-large-latest` is Large 4, 1,000 — one family by
   * name, two quotas); an alias without an entry still shares its family's lane.
   * @param {string} model @param {number|null} routeRpsValue
   * @returns {string}
   */
  _modelLane(model, routeRpsValue) {
    const table = this._cfg.modelRps ?? {};
    const fam = modelFamily(model);
    const own = Object.hasOwn(table, model) && Object.keys(table).filter((k) => modelFamily(k) === fam).length > 1;
    const name = `model:${own ? model : fam}`;
    if (!this._limiter.hasLane(name)) this._limiter.defineLane(name, modelRpsFor(this._cfg.modelRps, model) ?? routeRpsValue);
    return name;
  }

  /**
   * Max starts per second of a model (A8.3), or null when it has no limit of its own (route rps then).
   * @param {string} model
   */
  modelRps(model) {
    return modelRpsFor(this._cfg.modelRps, model);
  }

  /** @param {string} name @returns {Provider} */
  _provider(name) {
    let p = this._providers.get(name);
    if (!p) {
      const pcfg = Object.hasOwn(this._cfg.providers, name) ? this._cfg.providers[name] : undefined;
      if (!pcfg) throw new LlmError('config', `fournisseur LLM inconnu : ${name}`);
      p = createProvider(name, pcfg, { apiKey: this._secrets?.llmKey(name) ?? null, fetchImpl: this._fetch });
      this._providers.set(name, p);
    }
    return p;
  }

  /** @param {string} name */
  _breaker(name) {
    let b = this._breakers.get(name);
    if (!b) {
      b = new Breaker({ failures: this._cfg.breaker.failures, openMs: this._cfg.breaker.openMs, clock: this._clock });
      this._breakers.set(name, b);
    }
    return b;
  }

  /**
   * @param {Provider} provider
   * @param {string} model
   * @param {TokenUsage} usage
   */
  _cost(provider, model, usage) {
    const { price, known } = priceFor(this._cfg.prices, model);
    if (!known) {
      if (provider.type === 'stub') return 0;
      if (!this._unpricedWarned.has(model)) {
        this._unpricedWarned.add(model);
        this._log.warn('modèle sans prix dans llm.prices : coût compté au prix le plus élevé', { model });
      }
    }
    return usdFor(price, usage);
  }

  /** @param {string} model */
  _isBlocked(model) {
    const until = this._blocked.get(model);
    return until !== undefined && this._clock.now() < until;
  }

  /** @param {string} model @param {string} fallback @param {string} route @param {LlmError} err */
  _block(model, fallback, route, err) {
    this._blocked.set(model, this._clock.now() + this._cfg.fallbackRetryMs);
    const cause = err.kind === 'tier' ? '403 tier_not_allowed' : err.kind === 'redirect' ? 'servi par un autre modèle (identifiant retiré ?)' : '429 quota nul';
    const fields = { route, model, fallback, cause, retryInMin: Math.round(this._cfg.fallbackRetryMs / 60_000) };
    if (this._tierWarned.has(model)) {
      this._log.debug('modèle toujours refusé par l’abonnement : repli', fields);
    } else {
      this._tierWarned.add(model);
      this._log.warn(`modèle ${err.kind === 'redirect' ? 'inutilisable' : 'refusé par l’abonnement'} (${cause}) : repli automatique`, fields);
    }
  }

  /** @param {string} model @param {string} route */
  _unblock(model, route) {
    if (!this._blocked.has(model)) return;
    this._blocked.delete(model);
    this._tierWarned.delete(model);
    this._log.info('modèle de nouveau autorisé : fin du repli', { route, model });
  }

  /**
   * Cache lookup; a broken cache (locked or corrupt file) is a miss, never a failed call.
   * @param {string} key
   */
  _cacheGet(key) {
    try {
      return this._cache?.get(key);
    } catch (e) {
      this._cacheFailed('lecture', e);
      return undefined;
    }
  }

  /**
   * Records an answer; a failed write must not lose an answer that was already paid for.
   * @param {string} key @param {unknown} value @param {{ kind: string, model: string }} meta
   */
  _cacheSet(key, value, meta) {
    try {
      this._cache?.set(key, value, meta);
    } catch (e) {
      this._cacheFailed('écriture', e);
    }
  }

  /**
   * Name and code only: a JSON.parse error message quotes the cached text.
   * @param {string} op @param {unknown} e
   */
  _cacheFailed(op, e) {
    const err = /** @type {{ name?: unknown, code?: unknown }} */ (e ?? {});
    this._log.warn(`cache LLM en échec (${op})`, { cause: String(err.name ?? 'Error'), code: err.code === undefined ? undefined : String(err.code) });
  }

  /** @param {UsageRecord} rec */
  _record(rec) {
    if (!this._onUsage) return;
    try {
      this._onUsage(rec);
    } catch (e) {
      this._log.warn('journal d’usage LLM en échec', { error: e });
    }
  }

  /**
   * @param {LlmError} err
   * @param {{ kind: CallKind, purpose: string, route: string, model: string, promptHash: string }} f
   */
  _logFailure(err, f) {
    const fields = { ...f, cause: err.kind, status: err.status, type: err.type, code: err.code, attempts: err.attempts };
    if (err.kind === 'budget' || err.kind === 'breaker_open' || err.kind === 'aborted' || err.kind === 'cache_miss') {
      this._log.debug('appel LLM non effectué', fields);
    } else {
      this._log.warn('appel LLM en échec', fields);
    }
  }

  /** @param {BudgetLevelEvent} ev */
  _announceLevel(ev) {
    const fields = { ...ev, usdToday: Math.round(ev.usdToday * 1e4) / 1e4 };
    if (ev.level > ev.prev) this._log.warn('palier de budget LLM franchi', fields);
    else this._log.info('palier de budget LLM abaissé', fields);
    try {
      this._onBudgetLevel?.(ev);
    } catch (e) {
      this._log.warn('annonce du palier de budget en échec', { error: e });
    }
  }
}

/**
 * rps by route name, for the routes that set one (A1-bis); the limiter keeps min(route, global).
 * @param {LlmConfig['routes']} routes
 * @returns {Record<string, number>}
 */
function routeRps(routes) {
  /** @type {Record<string, number>} */
  const out = {};
  for (const [name, r] of Object.entries(routes)) if (r && typeof r.rps === 'number' && r.rps > 0) out[name] = r.rps;
  return out;
}

/**
 * G16: an answer cut at its first stop sequence, as the API does for a model that takes them (leading blank space
 * dropped first: a thinking model's answer may open on a line break).
 * @param {string} text @param {readonly string[]} stops
 */
function cutAtStop(text, stops) {
  const t = String(text ?? '').replace(/^\s+/, '');
  let end = t.length;
  for (const s of stops) {
    const i = s ? t.indexOf(s) : -1;
    if (i >= 0 && i < end) end = i;
  }
  return t.slice(0, end);
}

/**
 * A model's quota family: the id without its "-latest" or dated ("-2512") suffix, so that an alias and the dated id it
 * points to share one limit ("ministral-14b-latest" and "ministral-14b-2512" → "ministral-14b").
 * @param {string} model
 */
function modelFamily(model) {
  return String(model).replace(/-(?:latest|\d{4})$/, '');
}

/**
 * `llm.modelRps` entry of a model: its own id first, else any entry of the same family; null if none.
 * @param {Record<string, number>|undefined} table
 * @param {string} model
 * @returns {number|null}
 */
function modelRpsFor(table, model) {
  if (!table) return null;
  const own = Object.hasOwn(table, model) ? table[model] : undefined;
  if (typeof own === 'number' && own > 0) return own;
  const fam = modelFamily(model);
  for (const [k, v] of Object.entries(table)) if (modelFamily(k) === fam && typeof v === 'number' && v > 0) return v;
  return null;
}

/** @param {TokenUsage|undefined} u */
function tokenFields(u) {
  return { inTok: u?.in ?? 0, outTok: u?.out ?? 0, cachedTok: u?.cached ?? 0 };
}

module.exports = { LlmClient, LlmError, isTruncated, PURPOSE_PRIORITY, MAX_RETRY_AFTER_MS, priorityOf, modelFamily, modelRpsFor, cutAtStop };

'use strict';
/**
 * Deterministic stub provider for tests, CI scenarios and the simulator (SPEC §2, §22.1): no network, no key.
 * - chat: the next scripted reply, else `responder(req)`, else a canned French line picked by a hash of the request
 *   (same request → same answer). `maxTokens` truncates (finish "length") like a real model would.
 * - embed: feature-hashed bag of folded words, L2-normalized: texts sharing words have a higher cosine.
 * - moderate: every mistral-moderation-2603 category at 0 (plus the §17 alias dangerous_and_criminal_content),
 *   raised by `moderationRules` or `moderation(text)`.
 * Scripted errors (`{ error: { status: 429, retryAfterMs: 2000 } }`, `{ error: { kind: 'timeout' } }`, the A1 tier
 * answer `{ error: { status: 403, type: 'tier_not_allowed', code: '1910' } }`) are thrown as real LlmErrors.
 */
const { hash32 } = require('../../core/rng');
const { LlmError, fromHttp } = require('../errors');
const { MODERATION_CATEGORIES, withModerationAliases } = require('./mistral');

/** @typedef {import('../types').Provider} Provider */
/** @typedef {import('../types').ProviderCapabilities} ProviderCapabilities */
/** @typedef {import('../types').ProviderChatRequest} ProviderChatRequest */
/** @typedef {import('../types').ProviderChatResponse} ProviderChatResponse */
/** @typedef {import('../types').ProviderBatchRequest} ProviderBatchRequest */
/** @typedef {import('../types').FinishReason} FinishReason */
/** @typedef {import('../types').TokenUsage} TokenUsage */
/** @typedef {import('../../types').Clock} Clock */
/** @typedef {import('../errors').LlmErrorKind} LlmErrorKind */

/**
 * @typedef {object} StubErrorSpec
 * @property {number} [status]  HTTP status, classified like a real answer
 * @property {LlmErrorKind} [kind]  for transport errors ('timeout', 'network') or to force a kind
 * @property {string} [type]
 * @property {string} [code]
 * @property {number} [retryAfterMs]
 * @property {number} [limitReqMinute]  x-ratelimit-limit-req-minute header (0 on a 429 = zero quota)
 */

/**
 * @typedef {string | string[] | { choices: string[], finish?: FinishReason[], usage?: Partial<TokenUsage>, model?: string }
 *   | { error: StubErrorSpec }} StubReply
 */

/**
 * @typedef {object} StubCall
 * @property {'chat'|'embed'|'moderate'} kind
 * @property {string} model
 * @property {ProviderChatRequest|ProviderBatchRequest} req
 */

/** @typedef {Provider & { calls: StubCall[], push: (...replies: StubReply[]) => void, pending: () => number }} StubProvider */

/** Short, neutral canned lines (the output grammar of §10 included). */
const CANNED = ['ouais', 'mdr', 'jsp', 'grave', 'ah bon ?', 'trop bien', 'ptdr', '[rien]'];

const ALL_CAPS = { n: true, penalties: true, seed: true, moderation: true, jsonObject: true };

/** Same estimate as core/render estimateTokens (chars / 3.6). @param {string} s */
const tokensOf = (s) => Math.ceil(s.length / 3.6);

/** @param {string} s */
function fold(s) {
  return s.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
}

/**
 * Deterministic feature-hashed embedding.
 * @param {string} text
 * @param {number} dim
 * @returns {number[]}
 */
function hashEmbedding(text, dim) {
  const v = new Array(dim).fill(0);
  const words = fold(text).match(/[\p{L}\p{N}]+/gu) ?? [''];
  for (const w of words) {
    const h = hash32(`w:${w}`);
    v[h % dim] += h & 0x80000000 ? -1 : 1;
  }
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  if (norm === 0) {
    v[0] = 1;
    return v;
  }
  return v.map((x) => x / norm);
}

/**
 * @param {StubErrorSpec} spec
 * @returns {LlmError}
 */
function errorFromSpec(spec) {
  if (spec.status !== undefined) {
    /** @type {Record<string, string>} */
    const h = {};
    if (spec.retryAfterMs !== undefined) h['retry-after'] = String(spec.retryAfterMs / 1000);
    if (spec.limitReqMinute !== undefined) h['x-ratelimit-limit-req-minute'] = String(spec.limitReqMinute);
    const headers = { get: (/** @type {string} */ n) => h[n] ?? null };
    const err = fromHttp(spec.status, { type: spec.type, code: spec.code }, headers, 0);
    if (spec.kind) err.kind = spec.kind;
    return err;
  }
  const kind = spec.kind ?? 'server';
  return new LlmError(kind, `erreur simulée (${kind})`, { retryAfterMs: spec.retryAfterMs ?? null });
}

/**
 * @param {string} text
 * @param {number|undefined} maxTokens
 * @returns {{ text: string, finish: FinishReason }}
 */
function truncate(text, maxTokens) {
  if (maxTokens === undefined || tokensOf(text) <= maxTokens) return { text, finish: 'stop' };
  return { text: text.slice(0, Math.floor(maxTokens * 3.6)), finish: 'length' };
}

/**
 * @param {ProviderChatRequest} req
 * @param {StubReply} reply
 * @returns {ProviderChatResponse}
 */
function toResponse(req, reply) {
  if (typeof reply === 'object' && reply !== null && !Array.isArray(reply) && 'error' in reply) throw errorFromSpec(reply.error);
  const n = req.n ?? 1;
  /** @type {string[]} */
  let raw;
  /** @type {FinishReason[]|undefined} */
  let finishGiven;
  /** @type {Partial<TokenUsage>|undefined} */
  let usageGiven;
  let model = req.model;
  if (typeof reply === 'string') raw = new Array(n).fill(reply);
  else if (Array.isArray(reply)) raw = reply;
  else {
    raw = reply.choices;
    finishGiven = reply.finish;
    usageGiven = reply.usage;
    model = reply.model ?? model;
  }
  const cut = raw.map((t) => truncate(t, req.maxTokens));
  const promptTokens = tokensOf(req.messages.map((m) => m.content).join('\n'));
  return {
    choices: cut.map((c) => c.text),
    finish: finishGiven ?? cut.map((c) => c.finish),
    usage: {
      in: usageGiven?.in ?? promptTokens,
      out: usageGiven?.out ?? cut.reduce((s, c) => s + tokensOf(c.text), 0),
      cached: usageGiven?.cached ?? 0,
    },
    model,
  };
}

/**
 * Canned answer: a pure function of the request.
 * @param {ProviderChatRequest} req
 * @returns {string[]}
 */
function cannedChoices(req) {
  const key = JSON.stringify([req.model, req.seed ?? null, req.messages]);
  return Array.from({ length: req.n ?? 1 }, (_, i) => CANNED[hash32(`${key}|${i}`) % CANNED.length]);
}

/**
 * @param {{ name?: string, capabilities?: Partial<ProviderCapabilities>, script?: StubReply[],
 *   responder?: (req: ProviderChatRequest, index: number) => StubReply|undefined|Promise<StubReply|undefined>,
 *   embedDim?: number, moderation?: (text: string) => Record<string, number>,
 *   moderationRules?: { pattern: RegExp, category: string, score: number }[],
 *   latencyMs?: number, clock?: Clock }} [o]
 * @returns {StubProvider}
 */
function createStubProvider(o = {}) {
  const { name = 'stub', script = [], responder, embedDim = 1024, moderation, moderationRules = [], latencyMs = 0, clock } = o;
  const queue = [...script];
  /** @type {StubCall[]} */
  const calls = [];
  let chatIndex = 0;
  const wait = async () => {
    if (latencyMs > 0 && clock) await clock.sleep(latencyMs);
  };

  return {
    name,
    type: 'stub',
    capabilities: { ...ALL_CAPS, ...o.capabilities },
    calls,
    push: (...replies) => {
      queue.push(...replies);
    },
    pending: () => queue.length,
    async chat(req) {
      calls.push({ kind: 'chat', model: req.model, req });
      const index = chatIndex++;
      await wait();
      if (req.signal?.aborted) throw new LlmError('aborted', 'appel annulé');
      let reply = queue.length ? queue.shift() : undefined;
      if (reply === undefined && responder) reply = await responder(req, index);
      return toResponse(req, reply ?? cannedChoices(req));
    },
    async embed(req) {
      calls.push({ kind: 'embed', model: req.model, req });
      await wait();
      return {
        vectors: req.inputs.map((t) => hashEmbedding(t, embedDim)),
        usage: { in: req.inputs.reduce((s, t) => s + tokensOf(t), 0), out: 0, cached: 0 },
        model: req.model,
      };
    },
    async moderate(req) {
      calls.push({ kind: 'moderate', model: req.model, req });
      await wait();
      const results = req.inputs.map((text) => {
        /** @type {Record<string, number>} */
        const scores = Object.fromEntries(MODERATION_CATEGORIES.map((c) => [c, 0]));
        for (const r of moderationRules) {
          r.pattern.lastIndex = 0;
          if (r.pattern.test(text)) scores[r.category] = Math.max(scores[r.category] ?? 0, r.score);
        }
        if (moderation) for (const [k, v] of Object.entries(moderation(text))) scores[k] = Math.max(scores[k] ?? 0, v);
        return withModerationAliases(scores);
      });
      return { results, usage: { in: req.inputs.reduce((s, t) => s + tokensOf(t), 0), out: 0, cached: 0 }, model: req.model };
    },
  };
}

module.exports = { createStubProvider, hashEmbedding, errorFromSpec, cannedChoices, CANNED };

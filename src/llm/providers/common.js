'use strict';
/**
 * HTTP and response parsing shared by the OpenAI-shaped providers (Mistral, openaiCompat).
 * The per-attempt timeout is real time (AbortSignal.timeout): it bounds a real network call, whatever clock
 * the client runs on.
 */
const { LlmError, fromHttp } = require('../errors');

/** @typedef {import('../types').FinishReason} FinishReason */
/** @typedef {import('../types').TokenUsage} TokenUsage */
/** @typedef {import('../types').ProviderChatResponse} ProviderChatResponse */
/** @typedef {import('../types').ProviderEmbedResponse} ProviderEmbedResponse */
/** @typedef {typeof globalThis.fetch} FetchFn */

/**
 * POSTs JSON and returns the parsed answer, or throws an LlmError (never one that contains the key).
 * @param {{ fetchImpl: FetchFn, url: string, apiKey: string|null, body: unknown, timeoutMs: number,
 *   signal?: AbortSignal, providerName: string }} o
 * @returns {Promise<any>}
 */
async function postJson({ fetchImpl, url, apiKey, body, timeoutMs, signal, providerName }) {
  if (!apiKey) throw new LlmError('auth', `clé API absente pour le fournisseur ${providerName}`);
  if (signal?.aborted) throw new LlmError('aborted', 'appel annulé');
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  /** @param {unknown} e */
  const transportError = (e) => {
    if (signal?.aborted) return new LlmError('aborted', 'appel annulé', { cause: e });
    if (timeout.aborted) return new LlmError('timeout', `pas de réponse en ${timeoutMs} ms`, { cause: e });
    const code = /** @type {any} */ (e)?.cause?.code ?? /** @type {any} */ (e)?.code ?? 'inconnue';
    return new LlmError('network', `erreur réseau (${code})`, { cause: e });
  };
  /** @type {Response} */
  let res;
  /** @type {string} */
  let text;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal: combined,
    });
    text = await res.text();
  } catch (e) {
    throw transportError(e);
  }
  /** @type {unknown} */
  let json;
  try {
    json = text === '' ? null : JSON.parse(text);
  } catch {
    json = text.slice(0, 300);
  }
  if (!res.ok) throw fromHttp(res.status, json, res.headers, Date.now());
  if (!json || typeof json !== 'object') throw new LlmError('parse', `réponse non JSON (HTTP ${res.status})`);
  return json;
}

/**
 * @param {unknown} v
 * @returns {number}
 */
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

/**
 * OpenAI-shaped usage → TokenUsage. Cached prompt tokens: `prompt_tokens_details.cached_tokens` (A1).
 * @param {any} u
 * @returns {TokenUsage}
 */
function parseUsage(u) {
  if (!u || typeof u !== 'object') return { in: 0, out: 0, cached: 0 };
  const input = num(u.prompt_tokens);
  const cached = Math.min(input, num(u.prompt_tokens_details?.cached_tokens));
  return { in: input, out: num(u.completion_tokens), cached };
}

const FINISH = new Set(['stop', 'length', 'model_length', 'error', 'tool_calls', 'content_filter']);

/**
 * @param {unknown} v
 * @returns {FinishReason}
 */
function normalizeFinish(v) {
  const s = typeof v === 'string' ? v.toLowerCase() : '';
  if (s === 'eos' || s === 'end_turn') return 'stop';
  if (s === 'max_tokens') return 'length';
  return FINISH.has(s) ? /** @type {FinishReason} */ (s) : 'unknown';
}

/**
 * True when the choice was cut by a token limit (§13.2: drop the last incomplete line).
 * @param {FinishReason} finish
 */
function isTruncated(finish) {
  return finish === 'length' || finish === 'model_length';
}

/**
 * Message content: a string, or (reasoning / multimodal models) an array of chunks of which only the
 * `text` chunks are the answer (`thinking`, `reference`, … are dropped).
 * @param {unknown} content
 * @returns {string}
 */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((c) => c && typeof c === 'object' && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('');
}

/**
 * @param {any} json
 * @returns {ProviderChatResponse}
 */
function parseChatResponse(json) {
  if (!Array.isArray(json?.choices) || json.choices.length === 0) throw new LlmError('parse', 'réponse sans choices');
  const choices = [...json.choices].sort((a, b) => num(a?.index) - num(b?.index));
  return {
    choices: choices.map((c) => contentText(c?.message?.content)),
    finish: choices.map((c) => normalizeFinish(c?.finish_reason)),
    usage: parseUsage(json.usage),
    model: typeof json.model === 'string' ? json.model : null,
  };
}

/**
 * @param {any} json
 * @param {number} expected number of inputs
 * @returns {ProviderEmbedResponse}
 */
function parseEmbedResponse(json, expected) {
  const data = Array.isArray(json?.data) ? [...json.data].sort((a, b) => num(a?.index) - num(b?.index)) : [];
  if (data.length !== expected || !data.every((d) => Array.isArray(d?.embedding))) {
    throw new LlmError('parse', `embeddings : ${data.length} vecteurs reçus pour ${expected} textes`);
  }
  return {
    vectors: data.map((d) => d.embedding.map(Number)),
    usage: parseUsage(json.usage),
    model: typeof json.model === 'string' ? json.model : null,
  };
}

/**
 * `results[].category_scores` (numbers only).
 * @param {any} json
 * @param {number} expected
 * @returns {Record<string, number>[]}
 */
function parseCategoryScores(json, expected) {
  const results = Array.isArray(json?.results) ? json.results : [];
  if (results.length !== expected) throw new LlmError('parse', `modération : ${results.length} résultats pour ${expected} textes`);
  return results.map((/** @type {any} */ r) => {
    /** @type {Record<string, number>} */
    const out = {};
    for (const [k, v] of Object.entries(r?.category_scores ?? {})) if (typeof v === 'number') out[k] = v;
    return out;
  });
}

/**
 * Copies the defined entries only (undefined = "let the provider use its default").
 * @param {Record<string, unknown>} obj
 */
function compact(obj) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out;
}

/**
 * @param {import('../types').ResponseFormat|undefined} rf
 * @returns {unknown}
 */
function responseFormatBody(rf) {
  if (rf === undefined) return undefined;
  return typeof rf === 'string' ? { type: rf } : rf;
}

/** @param {string} baseUrl @param {string} path */
function joinUrl(baseUrl, path) {
  return baseUrl.replace(/\/+$/, '') + path;
}

module.exports = {
  postJson,
  parseUsage,
  normalizeFinish,
  isTruncated,
  contentText,
  parseChatResponse,
  parseEmbedResponse,
  parseCategoryScores,
  compact,
  responseFormatBody,
  joinUrl,
};

'use strict';
/**
 * OpenAI-compatible provider (vLLM, OpenRouter, another family for the judge, …): same endpoints as Mistral,
 * `seed` instead of `random_seed`, no `safe_prompt`. OpenAI moderation categories are also reported under the
 * Mistral names used by the safety thresholds (§17), as the max of their sub-categories.
 */
const {
  postJson, parseChatResponse, parseEmbedResponse, parseUsage, parseCategoryScores, compact, responseFormatBody, joinUrl,
} = require('./common');
const { LlmError } = require('../errors');

/** @typedef {import('../types').Provider} Provider */
/** @typedef {import('../types').ProviderCapabilities} ProviderCapabilities */
/** @typedef {import('../types').ProviderChatRequest} ProviderChatRequest */
/** @typedef {import('./common').FetchFn} FetchFn */

/** Mistral category ← OpenAI categories. */
const OPENAI_TO_MISTRAL = /** @type {Record<string, string[]>} */ ({
  sexual: ['sexual', 'sexual/minors'],
  hate_and_discrimination: ['hate', 'hate/threatening', 'harassment'],
  violence_and_threats: ['violence', 'violence/graphic', 'harassment/threatening', 'hate/threatening'],
  dangerous_and_criminal_content: ['illicit', 'illicit/violent'],
  selfharm: ['self-harm', 'self-harm/intent', 'self-harm/instructions'],
});

/**
 * @param {ProviderChatRequest} req
 */
function buildChatBody(req) {
  return compact({
    model: req.model,
    messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
    temperature: req.temperature,
    top_p: req.topP,
    max_tokens: req.maxTokens,
    n: req.n,
    stop: req.stop && req.stop.length ? req.stop : undefined,
    seed: req.seed,
    presence_penalty: req.presencePenalty,
    frequency_penalty: req.frequencyPenalty,
    response_format: responseFormatBody(req.responseFormat),
  });
}

/**
 * Raw scores plus the Mistral-named aggregates (only for categories that had at least one source score).
 * An aggregate is the max of its sources and of a same-named raw score, so it never lowers one: `sexual` is both
 * an OpenAI and a Mistral name, and must still pick up `sexual/minors`.
 * @param {Record<string, number>} scores
 * @returns {Record<string, number>}
 */
function mapModerationScores(scores) {
  /** @type {Record<string, number>} */
  const out = { ...scores };
  for (const [target, sources] of Object.entries(OPENAI_TO_MISTRAL)) {
    const vals = [target, ...sources].filter((s) => Object.hasOwn(scores, s)).map((s) => scores[s]);
    if (vals.length) out[target] = Math.max(...vals);
  }
  return out;
}

/**
 * @param {{ name?: string, baseUrl: string|null, apiKey: string|null, capabilities: ProviderCapabilities,
 *   fetchImpl?: FetchFn }} o
 * @returns {Provider}
 */
function createOpenAiCompatProvider({ name = 'openaiCompat', baseUrl, apiKey, capabilities, fetchImpl = globalThis.fetch }) {
  if (!baseUrl) throw new LlmError('config', `fournisseur ${name} : baseUrl obligatoire pour openaiCompat`);
  /** @param {string} path @param {unknown} body @param {{ timeoutMs: number, signal?: AbortSignal }} c */
  const post = (path, body, c) => postJson({
    fetchImpl, url: joinUrl(baseUrl, path), apiKey, body, timeoutMs: c.timeoutMs, signal: c.signal, providerName: name,
  });
  return {
    name,
    type: 'openaiCompat',
    capabilities,
    async chat(req) {
      return parseChatResponse(await post('/chat/completions', buildChatBody(req), req));
    },
    async embed(req) {
      return parseEmbedResponse(await post('/embeddings', { model: req.model, input: req.inputs }, req), req.inputs.length);
    },
    async moderate(req) {
      const json = await post('/moderations', { model: req.model, input: req.inputs }, req);
      return {
        results: parseCategoryScores(json, req.inputs.length).map(mapModerationScores),
        usage: parseUsage(json.usage),
        model: typeof json.model === 'string' ? json.model : null,
      };
    },
  };
}

module.exports = { createOpenAiCompatProvider, buildChatBody, mapModerationScores, OPENAI_TO_MISTRAL };

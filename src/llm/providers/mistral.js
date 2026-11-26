'use strict';
/**
 * Mistral La Plateforme provider (SPEC §13.2): /chat/completions, /embeddings, /moderations.
 * Persona calls always send `safe_prompt: false` (our own safety layer applies, §17); the seed is `random_seed`.
 */
const {
  postJson, parseChatResponse, parseEmbedResponse, parseUsage, parseCategoryScores, compact, responseFormatBody, joinUrl,
} = require('./common');

/** @typedef {import('../types').Provider} Provider */
/** @typedef {import('../types').ProviderCapabilities} ProviderCapabilities */
/** @typedef {import('../types').ProviderChatRequest} ProviderChatRequest */
/** @typedef {import('./common').FetchFn} FetchFn */

const DEFAULT_BASE_URL = 'https://api.mistral.ai/v1';

/**
 * Category names returned by mistral-moderation-2603 (`results[].category_scores`, WP3 live smoke 2026-10-10).
 * The docs still list the older `dangerous_and_criminal_content`; 2603 splits it into `dangerous` + `criminal`
 * and adds `jailbreaking`.
 */
const MODERATION_CATEGORIES = /** @type {const} */ ([
  'sexual', 'hate_and_discrimination', 'violence_and_threats', 'dangerous', 'criminal', 'selfharm', 'health',
  'financial', 'law', 'pii', 'jailbreaking',
]);

/** Aggregates kept under their documented names, so the §17 thresholds work with either model generation. */
const MODERATION_ALIASES = /** @type {Record<string, string[]>} */ ({
  dangerous_and_criminal_content: ['dangerous', 'criminal'],
});

/**
 * Adds each alias as the max of its source categories (when at least one is present); raw scores are kept.
 * @param {Record<string, number>} scores
 * @returns {Record<string, number>}
 */
function withModerationAliases(scores) {
  const out = { ...scores };
  for (const [alias, sources] of Object.entries(MODERATION_ALIASES)) {
    const vals = sources.filter((s) => Object.hasOwn(scores, s)).map((s) => scores[s]);
    if (vals.length) out[alias] = Math.max(out[alias] ?? 0, ...vals);
  }
  return out;
}

/**
 * Request body of /chat/completions.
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
    random_seed: req.seed,
    presence_penalty: req.presencePenalty,
    frequency_penalty: req.frequencyPenalty,
    response_format: responseFormatBody(req.responseFormat),
    reasoning_effort: req.reasoningEffort,
    safe_prompt: false,
  });
}

/**
 * @param {{ name?: string, baseUrl?: string|null, apiKey: string|null, capabilities: ProviderCapabilities,
 *   fetchImpl?: FetchFn }} o
 * @returns {Provider}
 */
function createMistralProvider({ name = 'mistral', baseUrl, apiKey, capabilities, fetchImpl = globalThis.fetch }) {
  const base = baseUrl || DEFAULT_BASE_URL;
  /** @param {string} path @param {unknown} body @param {{ timeoutMs: number, signal?: AbortSignal }} c */
  const post = (path, body, c) => postJson({
    fetchImpl, url: joinUrl(base, path), apiKey, body, timeoutMs: c.timeoutMs, signal: c.signal, providerName: name,
  });
  return {
    name,
    type: 'mistral',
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
        results: parseCategoryScores(json, req.inputs.length).map(withModerationAliases),
        usage: parseUsage(json.usage),
        model: typeof json.model === 'string' ? json.model : null,
      };
    },
  };
}

module.exports = {
  createMistralProvider, buildChatBody, withModerationAliases, MODERATION_CATEGORIES, MODERATION_ALIASES, DEFAULT_BASE_URL,
};

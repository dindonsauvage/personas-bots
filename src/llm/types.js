'use strict';
/*
 * Typedefs of the LLM gateway (SPEC §4, §13.2, AMENDMENTS A1). Import them as `import('./types').ChatOptions`.
 * The client-facing shapes extend the §4 signature: extra fields are additive.
 */

/** @typedef {'system'|'user'|'assistant'} ChatRole */
/** @typedef {{ role: ChatRole, content: string }} ChatMessage */

/**
 * Normalized finish reason. `length` and `model_length` both mean a truncated choice (see isTruncated).
 * @typedef {'stop'|'length'|'model_length'|'error'|'tool_calls'|'content_filter'|'unknown'} FinishReason
 */

/** @typedef {'text'|'json_object'|{ type: string, [k: string]: unknown }} ResponseFormat */

/**
 * Tokens of one request. `cached` is the part of `in` served from the provider's prompt cache
 * (`usage.prompt_tokens_details.cached_tokens`), billed at the cachedInput price.
 * @typedef {object} TokenUsage
 * @property {number} in
 * @property {number} out
 * @property {number} cached
 */

/** @typedef {import('../types').LlmProviderConfig['capabilities']} ProviderCapabilities */

/**
 * Generation parameters as sent to a provider (already filtered by its capabilities; undefined = omitted).
 * @typedef {object} ChatParams
 * @property {ChatMessage[]} messages
 * @property {number} [temperature]
 * @property {number} [topP]
 * @property {number} [maxTokens]
 * @property {number} [n]
 * @property {string[]} [stop]
 * @property {number} [seed]
 * @property {number} [presencePenalty]
 * @property {number} [frequencyPenalty]
 * @property {ResponseFormat} [responseFormat]
 * @property {'low'|'medium'|'high'} [reasoningEffort]  G16: a model of `llm.reasoning` (the client sets it per model)
 */

/**
 * @typedef {object} CallControl
 * @property {number} timeoutMs  per attempt
 * @property {AbortSignal} [signal]
 */

/** @typedef {ChatParams & CallControl & { model: string }} ProviderChatRequest */
/** @typedef {CallControl & { model: string, inputs: string[] }} ProviderBatchRequest */

/**
 * @typedef {object} ProviderChatResponse
 * @property {string[]} choices  text of each choice, in index order
 * @property {FinishReason[]} finish
 * @property {TokenUsage} usage
 * @property {string|null} model  model id reported by the provider (an alias resolves to a dated id)
 */

/**
 * @typedef {object} ProviderEmbedResponse
 * @property {number[][]} vectors  in input order
 * @property {TokenUsage} usage
 * @property {string|null} model
 */

/**
 * @typedef {object} ProviderModerateResponse
 * @property {Record<string, number>[]} results  category → score, in input order
 * @property {TokenUsage} usage
 * @property {string|null} model
 */

/**
 * One LLM backend. Providers are dumb: no retry, queue or cache (that is the client's job); they throw LlmError.
 * @typedef {object} Provider
 * @property {string} name  key in llm.providers
 * @property {'mistral'|'openaiCompat'|'stub'} type
 * @property {ProviderCapabilities} capabilities
 * @property {(req: ProviderChatRequest) => Promise<ProviderChatResponse>} chat
 * @property {(req: ProviderBatchRequest) => Promise<ProviderEmbedResponse>} embed
 * @property {(req: ProviderBatchRequest) => Promise<ProviderModerateResponse>} moderate
 */

/**
 * @typedef {object} CallOptions
 * @property {string} [purpose]  'reply' | 'moderation' | 'summary' | 'facts' | 'embed' | 'eval' | … (usage log, default priority)
 * @property {string} [route]  key in llm.routes
 * @property {string|null} [model]  overrides the route's model (persona.llm.model); the route's fallbackModel still applies
 * @property {number} [priority]  0 (first) … 4; default from the purpose (§13.2)
 * @property {AbortSignal} [signal]  cancels a queued or running call (LlmError kind "aborted")
 */

/**
 * @typedef {object} ChatOptionsOwn
 * @property {ChatMessage[]} messages
 * @property {number} [temperature]
 * @property {number} [topP]
 * @property {number} [maxTokens]
 * @property {number} [n]  clamped to 1 when the provider lacks capabilities.n
 * @property {string|string[]} [stop]
 * @property {number} [seed]  random_seed (sim/eval only)
 * @property {number} [presencePenalty]
 * @property {number} [frequencyPenalty]
 * @property {ResponseFormat} [responseFormat]
 */
/** @typedef {CallOptions & ChatOptionsOwn} ChatOptions */

/**
 * @typedef {object} ChatResult
 * @property {string[]} choices
 * @property {FinishReason[]} finish
 * @property {TokenUsage} usage
 * @property {number} usd  0 on a cache hit
 * @property {number} ms  wall time including queue wait and retries
 * @property {boolean} cacheHit
 * @property {string} model  model actually used
 * @property {boolean} fallback  true when the route's fallbackModel answered (A1)
 * @property {string} promptHash  16 hex chars, also the cache key prefix
 */

/**
 * One row of the usage log (SPEC §20 `llm_calls`), passed to the `onUsage` hook for every request,
 * failed ones included. Never contains text.
 * @typedef {object} UsageRecord
 * @property {number} ts
 * @property {'chat'|'embed'|'moderate'} kind
 * @property {string} purpose
 * @property {string} route
 * @property {string} provider
 * @property {string} model
 * @property {number} priority
 * @property {number} inTok
 * @property {number} outTok
 * @property {number} cachedTok
 * @property {number} usd
 * @property {number} ms
 * @property {string} status  'ok' | 'cache' | an LlmErrorKind
 * @property {boolean} cacheHit
 * @property {boolean} fallback
 * @property {number} attempts  HTTP attempts made (0 for a cache hit)
 * @property {string} promptHash
 */

/**
 * @typedef {object} BudgetSnapshot
 * @property {number} usdToday
 * @property {0|1|2|3} level  0 normal · 1 ≥ 80 % chattiness × 0.5 · 2 ≥ 100 % addressed only · 3 ≥ 120 % LLM off
 * @property {number} dailyUsd
 * @property {string} day  YYYY-MM-DD in the budget's time zone
 */

/**
 * @typedef {object} BudgetLevelEvent
 * @property {0|1|2|3} level
 * @property {0|1|2|3} prev
 * @property {number} usdToday
 * @property {number} dailyUsd
 * @property {string} day
 */

module.exports = {};

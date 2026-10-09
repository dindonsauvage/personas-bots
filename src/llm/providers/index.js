'use strict';
/** Builds a provider from its `llm.providers.<name>` config entry (SPEC §19.1). */
const { createMistralProvider } = require('./mistral');
const { createOpenAiCompatProvider } = require('./openaiCompat');
const { createStubProvider } = require('./stub');

/** @typedef {import('../types').Provider} Provider */
/** @typedef {import('../../types').LlmProviderConfig} LlmProviderConfig */

/**
 * @param {string} name
 * @param {LlmProviderConfig} cfg
 * @param {{ apiKey: string|null, fetchImpl?: typeof globalThis.fetch }} o
 * @returns {Provider}
 */
function createProvider(name, cfg, { apiKey, fetchImpl }) {
  switch (cfg.type) {
    case 'mistral':
      return createMistralProvider({ name, baseUrl: cfg.baseUrl, apiKey, capabilities: cfg.capabilities, fetchImpl });
    case 'openaiCompat':
      return createOpenAiCompatProvider({ name, baseUrl: cfg.baseUrl, apiKey, capabilities: cfg.capabilities, fetchImpl });
    case 'stub':
      return createStubProvider({ name, capabilities: cfg.capabilities });
    default:
      throw new Error(`type de fournisseur LLM inconnu : ${/** @type {any} */ (cfg).type}`);
  }
}

module.exports = { createProvider };

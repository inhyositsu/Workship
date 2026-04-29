// LLM provider abstraction — unified entry for the chat UI.
//
// This module is intentionally decoupled from the task-execution
// pipeline: chat traffic goes Workship server → remote HTTP provider
// directly, using API keys / base URLs stored in the `settings` table.
// See docs/SPEC.md chat section for rationale.
//
// To add a new provider:
//   1. Drop a new adapter file in server/llm/<id>.js exporting
//      async function* chat({ baseUrl, apiKey, model, messages, signal })
//      that yields text deltas (strings).
//   2. Register it in PROVIDERS below with settings key names + label.

const { getSetting } = require('../settings');
const { parseSSE, parseNDJSON } = require('./_sse_helper');

const PROVIDERS = {
  anthropic: {
    label: 'Anthropic',
    baseUrlKey: 'llm_anthropic_base_url',
    apiKeyKey:  'llm_anthropic_api_key',
    modelKey:   'llm_anthropic_model',
    requiresKey: true,
    adapter: require('./anthropic'),
  },
  openai: {
    label: 'OpenAI-compatible',
    baseUrlKey: 'llm_openai_base_url',
    apiKeyKey:  'llm_openai_api_key',
    modelKey:   'llm_openai_model',
    // API key optional: LM Studio / local llama.cpp servers don't need one.
    requiresKey: false,
    adapter: require('./openai_compat'),
  },
  gemini: {
    label: 'Google Gemini',
    baseUrlKey: 'llm_gemini_base_url',
    apiKeyKey:  'llm_gemini_api_key',
    modelKey:   'llm_gemini_model',
    requiresKey: true,
    adapter: require('./gemini'),
  },
  ollama: {
    label: 'Ollama',
    baseUrlKey: 'llm_ollama_base_url',
    apiKeyKey:  null,
    modelKey:   'llm_ollama_model',
    requiresKey: false,
    adapter: require('./ollama'),
  },
  glm: {
    label: 'GLM (z.ai)',
    baseUrlKey: 'llm_glm_base_url',
    apiKeyKey:  'llm_glm_api_key',
    modelKey:   'llm_glm_model',
    requiresKey: true,
    adapter: require('./glm'),
  },
};

function getProviders() {
  return Object.entries(PROVIDERS).map(([id, p]) => {
    const baseUrl = getSetting(p.baseUrlKey, '') || '';
    const model   = getSetting(p.modelKey, '') || '';
    const apiKey  = p.apiKeyKey ? (getSetting(p.apiKeyKey, '') || '') : '';
    const configured =
      !!baseUrl && (p.requiresKey ? !!apiKey : true);
    return { id, label: p.label, model, configured };
  });
}

function getDefaultProvider() {
  return getSetting('llm_default_provider', 'anthropic') || 'anthropic';
}

function resolveProvider(id) {
  const p = PROVIDERS[id];
  if (!p) throw new Error(`unknown provider: ${id}`);
  const baseUrl = (getSetting(p.baseUrlKey, '') || '').replace(/\/+$/, '');
  const apiKey  = p.apiKeyKey ? (getSetting(p.apiKeyKey, '') || '') : '';
  const model   = getSetting(p.modelKey, '') || '';
  if (!baseUrl) throw new Error(`provider ${id} has no base URL configured`);
  if (p.requiresKey && !apiKey) throw new Error(`provider ${id} has no API key configured`);
  return { meta: p, baseUrl, apiKey, model };
}

/**
 * Unified chat entry. Yields string deltas.
 *
 * @param {object} opts
 * @param {string} opts.provider    provider id (anthropic / openai / ollama)
 * @param {string} [opts.model]     override model; falls back to settings
 * @param {Array}  opts.messages    [{role, content}, ...]
 * @param {AbortSignal} [opts.signal]
 */
async function* chat({ provider, model, messages, signal }) {
  const { meta, baseUrl, apiKey, model: defaultModel } = resolveProvider(provider);
  const effectiveModel = model || defaultModel;
  if (!effectiveModel) throw new Error(`provider ${provider} has no model configured`);
  yield* meta.adapter.chat({
    baseUrl,
    apiKey,
    model: effectiveModel,
    messages,
    signal,
  });
}

module.exports = {
  getProviders,
  getDefaultProvider,
  chat,
  parseSSE,
  parseNDJSON,
  PROVIDERS,
};

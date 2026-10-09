'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createMistralProvider, buildChatBody, withModerationAliases } = require('../../src/llm/providers/mistral');
const { createOpenAiCompatProvider, mapModerationScores } = require('../../src/llm/providers/openaiCompat');
const { parseChatResponse, normalizeFinish, isTruncated, contentText } = require('../../src/llm/providers/common');
const { createProvider } = require('../../src/llm/providers');
const { parseRetryAfter, fromHttp, LlmError } = require('../../src/llm/errors');

const CAPS = { n: true, penalties: true, seed: true, moderation: true, jsonObject: true };
/** Synthetic, obviously fake key: it must only ever appear in the Authorization header. */
const KEY = 'cle-de-test';

/**
 * Fake fetch: records requests, answers with `respond(url, body)`.
 * @param {(url: string, body: any) => { status?: number, json?: unknown, text?: string, headers?: Record<string, string> }} respond
 */
function fakeFetch(respond) {
  /** @type {{ url: string, headers: Record<string, string>, body: any }[]} */
  const requests = [];
  /** @type {typeof globalThis.fetch} */
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(String(init?.body));
    requests.push({ url: String(url), headers: /** @type {Record<string, string>} */ (init?.headers), body });
    const r = respond(String(url), body);
    const text = r.text ?? JSON.stringify(r.json ?? {});
    return new Response(text, { status: r.status ?? 200, headers: r.headers ?? { 'content-type': 'application/json' } });
  };
  return { fetchImpl, requests };
}

const CHAT_OK = {
  id: 'x', object: 'chat.completion', model: 'mistral-small-2603', created: 1,
  choices: [
    { index: 1, message: { role: 'assistant', content: [{ type: 'thinking', thinking: [] }, { type: 'text', text: 'deux' }] }, finish_reason: 'length' },
    { index: 0, message: { role: 'assistant', content: 'un' }, finish_reason: 'stop' },
  ],
  usage: { prompt_tokens: 120, completion_tokens: 9, total_tokens: 129, prompt_tokens_details: { cached_tokens: 64 } },
};

test('mistral chat body: snake_case params, random_seed, safe_prompt false, undefined omitted', () => {
  const body = buildChatBody({
    model: 'mistral-small-latest', messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }],
    temperature: 0.8, topP: 0.95, maxTokens: 120, n: 3, stop: ['\n\n'], seed: 42, presencePenalty: 0.1,
    frequencyPenalty: 0.2, responseFormat: 'json_object', timeoutMs: 1000,
  });
  assert.deepEqual(body, {
    model: 'mistral-small-latest', messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }],
    temperature: 0.8, top_p: 0.95, max_tokens: 120, n: 3, stop: ['\n\n'], random_seed: 42, presence_penalty: 0.1,
    frequency_penalty: 0.2, response_format: { type: 'json_object' }, safe_prompt: false,
  });
  const minimal = buildChatBody({ model: 'm', messages: [{ role: 'user', content: 'u' }], stop: [], timeoutMs: 1 });
  assert.deepEqual(Object.keys(minimal).sort(), ['messages', 'model', 'safe_prompt']);
});

test('mistral chat: URL, bearer key, choices in index order, chunk content, finish and cached tokens', async () => {
  const { fetchImpl, requests } = fakeFetch(() => ({ json: CHAT_OK }));
  const p = createMistralProvider({ apiKey: KEY, capabilities: CAPS, fetchImpl, baseUrl: 'https://api.example.test/v1/' });
  const r = await p.chat({ model: 'mistral-small-latest', messages: [{ role: 'user', content: 'u' }], timeoutMs: 1000 });
  assert.equal(requests[0].url, 'https://api.example.test/v1/chat/completions');
  assert.equal(requests[0].headers.authorization, `Bearer ${KEY}`);
  assert.equal(requests[0].body.safe_prompt, false);
  assert.deepEqual(r, { choices: ['un', 'deux'], finish: ['stop', 'length'], usage: { in: 120, out: 9, cached: 64 }, model: 'mistral-small-2603' });
});

test('mistral embed and moderate parse in input order', async () => {
  const { fetchImpl, requests } = fakeFetch((url) => (url.endsWith('/embeddings')
    ? { json: { model: 'mistral-embed', data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }], usage: { prompt_tokens: 7, total_tokens: 7 } } }
    : { json: { id: 'm', model: 'mistral-moderation-2603', results: [{ categories: { pii: false }, category_scores: { pii: 0.1, selfharm: 0.02 } }] } }));
  const p = createMistralProvider({ apiKey: KEY, capabilities: CAPS, fetchImpl });
  const e = await p.embed({ model: 'mistral-embed', inputs: ['a', 'b'], timeoutMs: 1000 });
  assert.deepEqual(e, { vectors: [[1, 0], [0, 1]], usage: { in: 7, out: 0, cached: 0 }, model: 'mistral-embed' });
  assert.equal(requests[0].url, 'https://api.mistral.ai/v1/embeddings');
  assert.deepEqual(requests[0].body, { model: 'mistral-embed', input: ['a', 'b'] });
  const m = await p.moderate({ model: 'mistral-moderation-2603', inputs: ['a'], timeoutMs: 1000 });
  assert.equal(requests[1].url, 'https://api.mistral.ai/v1/moderations');
  assert.deepEqual(m.results, [{ pii: 0.1, selfharm: 0.02 }]);
  assert.deepEqual(m.usage, { in: 0, out: 0, cached: 0 });
  await assert.rejects(p.embed({ model: 'mistral-embed', inputs: ['a', 'b', 'c'], timeoutMs: 1000 }), { kind: 'parse' });
});

test('mistral moderation 2603: dangerous + criminal also reported as dangerous_and_criminal_content (§17 name)', async () => {
  const scores2603 = { sexual: 0.01, dangerous: 0.3, criminal: 0.91, jailbreaking: 0.2, selfharm: 0 };
  const { fetchImpl } = fakeFetch(() => ({ json: { model: 'mistral-moderation-2603', results: [{ category_scores: scores2603 }] } }));
  const p = createMistralProvider({ apiKey: KEY, capabilities: CAPS, fetchImpl });
  const m = await p.moderate({ model: 'mistral-moderation-2603', inputs: ['a'], timeoutMs: 1000 });
  assert.deepEqual(m.results[0], { ...scores2603, dangerous_and_criminal_content: 0.91 });
  assert.deepEqual(withModerationAliases({ dangerous_and_criminal_content: 0.4 }), { dangerous_and_criminal_content: 0.4 });
});

test('HTTP errors → LlmError kinds (A1 tier, 429 Retry-After, 5xx, 400) and the key never leaks', async () => {
  /** @type {{ status: number, json?: unknown, text?: string, headers?: Record<string, string> }[]} */
  const answers = [
    { status: 403, json: { object: 'error', message: 'Your plan does not allow this model', type: 'tier_not_allowed', param: null, code: '1910' } },
    { status: 429, json: { message: 'Requests rate limit exceeded' }, headers: { 'retry-after': '2' } },
    { status: 503, text: 'upstream down' },
    { status: 400, json: { object: 'error', message: 'bad', type: 'invalid_request_error', code: '3051' } },
    { status: 401, json: { message: 'Unauthorized' } },
    // seen live on 2026-10-10: a model with no quota on the plan
    { status: 429, json: { object: 'error', message: 'Rate limit exceeded', type: 'rate_limited', code: '1300' }, headers: { 'x-ratelimit-limit-req-minute': '0', 'x-ratelimit-remaining-req-minute': '0' } },
  ];
  let i = 0;
  const { fetchImpl } = fakeFetch(() => answers[i++]);
  const p = createMistralProvider({ apiKey: KEY, capabilities: CAPS, fetchImpl });
  const call = () => p.chat({ model: 'mistral-large-2512', messages: [{ role: 'user', content: 'u' }], timeoutMs: 1000 });
  /** @type {any[]} */
  const errs = [];
  for (let k = 0; k < answers.length; k++) {
    await assert.rejects(call(), (e) => {
      assert.ok(e instanceof LlmError);
      assert.ok(!String(e.message).includes(KEY) && !String(e.stack).includes(KEY));
      errs.push([e.kind, e.status, e.type, e.code, e.retryAfterMs]);
      return true;
    });
  }
  assert.deepEqual(errs, [
    ['tier', 403, 'tier_not_allowed', '1910', null],
    ['rate_limit', 429, null, null, 2000],
    ['server', 503, null, null, null],
    ['bad_request', 400, 'invalid_request_error', '3051', null],
    ['auth', 401, null, null, null],
    ['quota', 429, 'rate_limited', '1300', null],
  ]);
});

test('transport failures: no key, network error, timeout, caller abort, non-JSON body', async () => {
  const p0 = createMistralProvider({ apiKey: null, capabilities: CAPS, fetchImpl: async () => { throw new Error('jamais appelé'); } });
  await assert.rejects(p0.chat({ model: 'm', messages: [], timeoutMs: 10 }), { kind: 'auth' });

  const boom = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
  const p1 = createMistralProvider({ apiKey: KEY, capabilities: CAPS, fetchImpl: async () => { throw boom; } });
  await assert.rejects(p1.chat({ model: 'm', messages: [], timeoutMs: 1000 }), (e) => e instanceof LlmError && e.kind === 'network' && /ECONNRESET/.test(e.message));

  /** @type {typeof globalThis.fetch} */
  const hang = (_url, init) => new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
  });
  const p2 = createMistralProvider({ apiKey: KEY, capabilities: CAPS, fetchImpl: hang });
  await assert.rejects(p2.chat({ model: 'm', messages: [], timeoutMs: 20 }), { kind: 'timeout' });
  const ac = new AbortController();
  const pending = p2.chat({ model: 'm', messages: [], timeoutMs: 10_000, signal: ac.signal });
  ac.abort();
  await assert.rejects(pending, { kind: 'aborted' });

  const p3 = createMistralProvider({ apiKey: KEY, capabilities: CAPS, fetchImpl: fakeFetch(() => ({ text: '<html>' })).fetchImpl });
  await assert.rejects(p3.chat({ model: 'm', messages: [], timeoutMs: 1000 }), { kind: 'parse' });
});

test('openaiCompat: seed (not random_seed), no safe_prompt, baseUrl required, moderation mapped to Mistral names', async () => {
  const { fetchImpl, requests } = fakeFetch((url) => (url.endsWith('/moderations')
    ? { json: { results: [{ category_scores: { 'self-harm': 0.1, 'self-harm/intent': 0.7, hate: 0.2, harassment: 0.4, violence: 0.05 } }] } }
    : { json: CHAT_OK }));
  const p = createOpenAiCompatProvider({ baseUrl: 'https://llm.example.test/v1', apiKey: KEY, capabilities: CAPS, fetchImpl });
  await p.chat({ model: 'x', messages: [{ role: 'user', content: 'u' }], seed: 5, timeoutMs: 1000 });
  assert.equal(requests[0].body.seed, 5);
  assert.equal('random_seed' in requests[0].body, false);
  assert.equal('safe_prompt' in requests[0].body, false);
  const m = await p.moderate({ model: 'omni', inputs: ['a'], timeoutMs: 1000 });
  assert.equal(m.results[0].selfharm, 0.7);
  assert.equal(m.results[0].hate_and_discrimination, 0.4);
  assert.equal(m.results[0].violence_and_threats, 0.05);
  assert.equal(m.results[0]['self-harm/intent'], 0.7);
  assert.equal('sexual' in mapModerationScores({ hate: 0 }), false);
  assert.throws(() => createOpenAiCompatProvider({ baseUrl: null, apiKey: KEY, capabilities: CAPS }), { kind: 'config' });
});

test('openaiCompat moderation aggregates never lower a same-named raw score (sexual/minors → sexual)', () => {
  assert.equal(mapModerationScores({ sexual: 0.1, 'sexual/minors': 0.9 }).sexual, 0.9);
  assert.equal(mapModerationScores({ hate_and_discrimination: 0.8, hate: 0.1 }).hate_and_discrimination, 0.8);
  assert.equal(mapModerationScores({ selfharm: 0.2, 'self-harm/intent': 0.6 }).selfharm, 0.6);
});

test('createProvider builds each type from its config entry', () => {
  assert.equal(createProvider('mistral', { type: 'mistral', baseUrl: null, apiKeyEnv: 'MISTRAL_API_KEY', capabilities: CAPS }, { apiKey: null }).type, 'mistral');
  assert.equal(createProvider('s', { type: 'stub', baseUrl: null, apiKeyEnv: null, capabilities: CAPS }, { apiKey: null }).type, 'stub');
  assert.equal(createProvider('o', { type: 'openaiCompat', baseUrl: 'https://x.test/v1', apiKeyEnv: null, capabilities: CAPS }, { apiKey: 'k' }).name, 'o');
});

test('finish reasons, truncation, content chunks, Retry-After forms, error bodies', () => {
  assert.deepEqual(['stop', 'LENGTH', 'model_length', 'eos', 'max_tokens', 'weird', null].map(normalizeFinish),
    ['stop', 'length', 'model_length', 'stop', 'length', 'unknown', 'unknown']);
  assert.equal(isTruncated('length'), true);
  assert.equal(isTruncated('model_length'), true);
  assert.equal(isTruncated('stop'), false);
  assert.equal(contentText(null), '');
  assert.equal(contentText([{ type: 'text', text: 'a' }, { type: 'reference', reference_ids: [1] }, { type: 'text', text: 'b' }]), 'ab');
  assert.throws(() => parseChatResponse({ choices: [] }), { kind: 'parse' });
  assert.equal(parseRetryAfter('3', 0), 3000);
  assert.equal(parseRetryAfter('0.5', 0), 500);
  assert.equal(parseRetryAfter(new Date(10_000).toUTCString(), 4_000), 6000);
  assert.equal(parseRetryAfter('bientôt', 0), null);
  assert.equal(parseRetryAfter(null, 0), null);
  assert.equal(fromHttp(403, { error: { type: 'x', code: 1910 } }, null, 0).kind, 'tier');
  assert.equal(fromHttp(403, { detail: 'Forbidden' }, null, 0).kind, 'auth');
  assert.equal(fromHttp(408, null, null, 0).kind, 'timeout');
  assert.equal(fromHttp(422, { detail: [{ msg: 'x' }] }, null, 0).kind, 'bad_request');
});

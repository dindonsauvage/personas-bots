'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createStubProvider, hashEmbedding, CANNED } = require('../../src/llm/providers/stub');
const { LlmError } = require('../../src/llm/errors');
const { MODERATION_CATEGORIES } = require('../../src/llm/providers/mistral');

/** @param {string} content @param {Partial<import('../../src/llm/types').ProviderChatRequest>} [o] */
const req = (content, o = {}) => ({ model: 'm', messages: [{ role: /** @type {const} */ ('user'), content }], timeoutMs: 1000, ...o });

/** @param {ArrayLike<number>} a @param {ArrayLike<number>} b */
function cosine(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

test('canned answers are a pure function of the request, with n choices', async () => {
  const a = createStubProvider();
  const b = createStubProvider();
  const r1 = await a.chat(req('salut', { n: 3 }));
  const r2 = await b.chat(req('salut', { n: 3 }));
  assert.deepEqual(r1, r2);
  assert.equal(r1.choices.length, 3);
  assert.ok(r1.choices.every((c) => CANNED.includes(c)));
  assert.deepEqual(r1.finish, ['stop', 'stop', 'stop']);
  assert.ok(r1.usage.in > 0 && r1.usage.out > 0 && r1.usage.cached === 0);
  const seeded = await a.chat(req('salut', { n: 3, seed: 7 }));
  const other = await Promise.all(['a', 'b', 'c', 'd', 'e', 'f'].map((s) => a.chat(req(s))));
  assert.ok(new Set([...other, seeded].map((r) => r.choices.join('|'))).size > 1, 'canned answers vary with the request');
});

test('script first (FIFO), then responder, then canned; calls are logged', async () => {
  const stub = createStubProvider({
    script: ['un', ['deux', 'trois'], { choices: ['quatre'], finish: ['length'], usage: { in: 10, out: 2, cached: 4 } }],
    responder: (r, i) => (r.messages[0].content === 'resp' ? `réponse ${i}` : undefined),
  });
  assert.deepEqual((await stub.chat(req('x', { n: 2 }))).choices, ['un', 'un']);
  assert.deepEqual((await stub.chat(req('x'))).choices, ['deux', 'trois']);
  const third = await stub.chat(req('x'));
  assert.deepEqual([third.choices, third.finish, third.usage], [['quatre'], ['length'], { in: 10, out: 2, cached: 4 }]);
  assert.deepEqual((await stub.chat(req('resp'))).choices, ['réponse 3']);
  assert.ok(CANNED.includes((await stub.chat(req('autre'))).choices[0]));
  assert.equal(stub.calls.length, 5);
  stub.push('encore');
  assert.equal(stub.pending(), 1);
  assert.deepEqual((await stub.chat(req('x'))).choices, ['encore']);
});

test('scripted errors are classified like real HTTP answers', async () => {
  const stub = createStubProvider({
    script: [
      { error: { status: 429, retryAfterMs: 1500 } },
      { error: { status: 403, type: 'tier_not_allowed', code: '1910' } },
      { error: { status: 503 } },
      { error: { kind: 'timeout' } },
      { error: { status: 400 } },
    ],
  });
  /** @type {[string, number|null][]} */
  const seen = [];
  for (let i = 0; i < 5; i++) {
    await assert.rejects(stub.chat(req('x')), (e) => {
      assert.ok(e instanceof LlmError);
      seen.push([e.kind, e.retryAfterMs]);
      return true;
    });
  }
  assert.deepEqual(seen, [['rate_limit', 1500], ['tier', null], ['server', null], ['timeout', null], ['bad_request', null]]);
});

test('maxTokens truncates with finish "length"', async () => {
  const stub = createStubProvider({ script: ['une réponse beaucoup trop longue pour la limite'] });
  const r = await stub.chat(req('x', { maxTokens: 3 }));
  assert.equal(r.finish[0], 'length');
  assert.ok(r.choices[0].length <= 10);
});

test('embeddings: deterministic, unit length, shared words → closer', async () => {
  const stub = createStubProvider({ embedDim: 256 });
  const { vectors, usage } = await stub.embed({ model: 'e', inputs: ['on joue à lol ce soir', 'ce soir on joue à LoL ?', 'la recette des crêpes'], timeoutMs: 1 });
  assert.equal(vectors.length, 3);
  assert.equal(vectors[0].length, 256);
  for (const v of vectors) assert.ok(Math.abs(cosine(v, v) - 1) < 1e-9);
  assert.ok(cosine(vectors[0], vectors[1]) > 0.9);
  assert.ok(cosine(vectors[0], vectors[2]) < 0.5);
  assert.deepEqual(hashEmbedding('Crêpes', 64), hashEmbedding('crepes', 64));
  const empty = hashEmbedding('', 8);
  assert.ok(Math.abs(cosine(empty, empty) - 1) < 1e-9, 'an empty text still gets a unit vector');
  assert.ok(usage.in > 0);
});

test('moderation: every 2603 category plus the §17 alias, raised by rules and a function', async () => {
  const stub = createStubProvider({
    moderationRules: [
      { pattern: /je veux en finir/i, category: 'selfharm', score: 0.92 },
      { pattern: /braquage/i, category: 'criminal', score: 0.95 },
    ],
    moderation: (t) => ({ pii: t.includes('06 12') ? 0.8 : 0 }),
  });
  const inputs = ['tranquille', 'Je veux en finir', 'mon 06 12 34', 'on prépare un braquage'];
  const { results } = await stub.moderate({ model: 'mod', inputs, timeoutMs: 1 });
  assert.deepEqual(Object.keys(results[0]).sort(), [...MODERATION_CATEGORIES, 'dangerous_and_criminal_content'].sort());
  assert.ok(Object.values(results[0]).every((v) => v === 0));
  assert.equal(results[1].selfharm, 0.92);
  assert.equal(results[2].pii, 0.8);
  assert.equal(results[3].dangerous_and_criminal_content, 0.95);
});

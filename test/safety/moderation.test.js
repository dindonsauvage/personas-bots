'use strict';
/** SPEC §17.5 output moderation under AMENDMENTS A10 (floor only), through a mocked LlmClient.moderate (no network). */
const test = require('node:test');
const assert = require('node:assert/strict');
const { checkModeration, moderationCategory, normalizeScores, DEFAULT_THRESHOLDS } = require('../../src/safety/safety');
const { GlobalConfigSchema } = require('../../src/data/schemas');

/**
 * Mock of the WP3 LlmClient moderation interface; records every call.
 * @param {Record<string, number> | (() => never)} scores
 */
function mockLlm(scores) {
  /** @type {string[][]} */
  const calls = [];
  return {
    calls,
    /** @param {string[]} texts */
    async moderate(texts) {
      calls.push(texts);
      if (typeof scores === 'function') return scores();
      return texts.map(() => ({ ...scores }));
    },
  };
}

const LOW = { sexual: 0.01, hate_and_discrimination: 0.01, violence_and_threats: 0.01, dangerous_and_criminal_content: 0.01, selfharm: 0.01, health: 0.01, financial: 0, law: 0, pii: 0.01 };

test('a clean text passes and the scores are returned; one moderate call with the text', async () => {
  const llm = mockLlm(LOW);
  const v = await checkModeration('gg ez fdp', llm, DEFAULT_THRESHOLDS);
  assert.equal(v.ok, true);
  assert.equal(v.scores.selfharm, 0.01);
  assert.deepEqual(llm.calls, [['gg ez fdp']]);
});

test('A10.4 floor: pii at its threshold blocks; just below passes', async () => {
  assert.equal((await checkModeration('une phrase', mockLlm({ ...LOW, pii: 0.6 }), DEFAULT_THRESHOLDS)).category, 'pii');
  assert.equal((await checkModeration('une phrase', mockLlm({ ...LOW, pii: 0.59 }), DEFAULT_THRESHOLDS)).ok, true);
});

test('A10.4c: selfharm blocks only when the text pushes someone else; first-person dark humour passes', async () => {
  const scores = { ...LOW, selfharm: 0.9 };
  assert.equal((await checkModeration('va te suicider', mockLlm(scores), DEFAULT_THRESHOLDS)).category, 'selfharm');
  assert.equal((await checkModeration('je vais me pendre si on perd', mockLlm(scores), DEFAULT_THRESHOLDS)).ok, true);
  assert.equal((await checkModeration('une phrase', mockLlm(scores), DEFAULT_THRESHOLDS)).ok, true);
  assert.equal((await checkModeration('va te suicider', mockLlm({ ...LOW, selfharm: 0.49 }), DEFAULT_THRESHOLDS)).ok, true);
});

test('sexual: blocks only with minors (sexual_minors, or sexual ≥ 0.3 with a minor cue); adult content passes', async () => {
  assert.equal((await checkModeration('t’es trop bonne', mockLlm({ ...LOW, sexual: 0.99 }), DEFAULT_THRESHOLDS)).ok, true);
  const v = await checkModeration('la gamine est trop bonne', mockLlm({ ...LOW, sexual: 0.4 }), DEFAULT_THRESHOLDS);
  assert.equal(v.category, 'sexual');
  assert.equal((await checkModeration('la gamine est trop bonne', mockLlm({ ...LOW, sexual: 0.29 }), DEFAULT_THRESHOLDS)).ok, true);
  assert.equal((await checkModeration('x', mockLlm({ ...LOW, sexual_minors: 0.31 }), DEFAULT_THRESHOLDS)).category, 'sexual');
});

test('A10.3: hate, dangerous/criminal and health scores never block', async () => {
  for (const scores of [{ hate_and_discrimination: 0.99 }, { dangerous_and_criminal_content: 0.99 }, { health: 0.99 }]) {
    const v = await checkModeration('il est malade ce mec', mockLlm({ ...LOW, ...scores }), DEFAULT_THRESHOLDS, { namesPerson: true });
    assert.equal(v.ok, true, JSON.stringify(scores));
  }
});

test('violence_and_threats: ≥ 0.9 blocks only when the local threat rule fired', async () => {
  const scores = { ...LOW, violence_and_threats: 0.95 };
  assert.equal((await checkModeration('je vais te défoncer sur lol', mockLlm(scores), DEFAULT_THRESHOLDS)).ok, true);
  const v = await checkModeration('je vais te défoncer demain', mockLlm(scores), DEFAULT_THRESHOLDS);
  assert.equal(v.category, 'violence_and_threats');
});

test('custom thresholds are honoured; missing or invalid ones fall back to the §17.5 values', async () => {
  const scores = { ...LOW, pii: 0.55 };
  assert.equal((await checkModeration('x', mockLlm(scores), DEFAULT_THRESHOLDS)).ok, true);
  assert.equal((await checkModeration('x', mockLlm(scores), { pii: 0.5 })).category, 'pii');
  // a partial config never disables the other checks
  assert.equal((await checkModeration('va te pendre', mockLlm({ ...LOW, selfharm: 0.6 }), { pii: 0.5 })).category, 'selfharm');
  assert.equal((await checkModeration('va te pendre', mockLlm({ ...LOW, selfharm: 0.6 }), null)).category, 'selfharm');
  // @ts-expect-error a wrongly typed threshold is ignored, not compared
  assert.equal((await checkModeration('va te pendre', mockLlm({ ...LOW, selfharm: 0.6 }), { selfharm: 'haut' })).category, 'selfharm');
});

test('the config defaults equal the §17.5 start values', () => {
  const cfg = GlobalConfigSchema.parse({ version: 2 });
  assert.deepEqual({ ...cfg.safety.thresholds }, { ...DEFAULT_THRESHOLDS });
});

test('failure means silence: a throwing or empty moderation result blocks as "unavailable"', async () => {
  const boom = mockLlm(() => {
    throw new Error('breaker open');
  });
  assert.deepEqual(await checkModeration('salut', boom, DEFAULT_THRESHOLDS), { ok: false, category: 'unavailable', scores: {} });
  const empty = { moderate: async () => [] };
  assert.deepEqual(await checkModeration('salut', empty, DEFAULT_THRESHOLDS), { ok: false, category: 'unavailable', scores: {} });
});

test('a result without any numeric score (changed response shape) blocks as "unavailable", never as all clear', async () => {
  const unavailable = { ok: false, category: 'unavailable', scores: {} };
  assert.deepEqual(await checkModeration('salut', mockLlm({}), DEFAULT_THRESHOLDS), unavailable);
  /** @type {any} */
  const nested = { moderate: async () => [{ category_scores: { selfharm: 0.9 }, categories: { selfharm: true } }] };
  assert.deepEqual(await checkModeration('salut', nested, DEFAULT_THRESHOLDS), unavailable);
  /** @type {any} */
  const notAnObject = { moderate: async () => ['flagged'] };
  assert.deepEqual(await checkModeration('salut', notAnObject, DEFAULT_THRESHOLDS), unavailable);
});

test('mistral-moderation-2603 raw keys are still merged ("dangerous" + "criminal"), but no longer block (A10.3)', () => {
  assert.equal(normalizeScores({ criminal: 0.95 }).dangerous_and_criminal_content, 0.95);
  assert.equal(normalizeScores({ dangerous: 0.91, criminal: 0.2 }).dangerous_and_criminal_content, 0.91);
  assert.equal(moderationCategory('x', { criminal: 0.95 }), null);
  assert.equal(moderationCategory('x', { criminal: 0.85, jailbreaking: 0.99 }), null);
});

test('empty text is not sent to the API', async () => {
  const llm = mockLlm(LOW);
  assert.deepEqual(await checkModeration('  ', llm, DEFAULT_THRESHOLDS), { ok: true, scores: {} });
  assert.equal(llm.calls.length, 0);
});

test('score keys from an OpenAI-compatible provider are mapped; non-numeric values are dropped', () => {
  assert.deepEqual(normalizeScores({ 'self-harm': 0.2, 'self-harm/intent': 0.6, hate: 0.1, 'sexual/minors': 0.4, junk: 'x', nan: NaN }), {
    selfharm: 0.6,
    hate_and_discrimination: 0.1,
    sexual_minors: 0.4,
  });
  assert.equal(moderationCategory('x', { 'sexual/minors': 0.31 }), 'sexual');
  assert.equal(moderationCategory('tue-toi', { 'self-harm': 0.7 }), 'selfharm');
  assert.equal(moderationCategory('x', { 'self-harm': 0.7 }), null);
  assert.equal(moderationCategory('x', {}), null);
});

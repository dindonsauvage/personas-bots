'use strict';
/**
 * AMENDMENTS A8.3: per-model rate limits (`llm.modelRps`) on top of the route and global limits. Stub provider,
 * virtual clock, no network.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeClient, drive, userMsg, T0 } = require('./helpers');
const { modelFamily, modelRpsFor } = require('../../src/llm/client');
const { GlobalConfigSchema, DEFAULT_MODEL_RPS, DEFAULT_PRICES } = require('../../src/data/schemas');

/** @param {Partial<import('../../src/llm/types').ChatOptions>} [o] */
const chatOpts = (o = {}) => ({ purpose: 'reply', route: 'cheap', messages: userMsg('salut'), ...o });

/**
 * A client whose stub records [message, start ms] of every chat call.
 * @param {Record<string, unknown>} llm
 */
function recorder(llm) {
  /** @type {[string, number][]} */
  const starts = [];
  /** @type {ReturnType<typeof makeClient>} */
  const c = makeClient({
    llm,
    stub: {
      responder: async (/** @type {any} */ req) => {
        starts.push([req.messages[0].content, c.clock.now() - T0]);
        return 'ok';
      },
    },
  });
  return { ...c, starts };
}

test('modelFamily / modelRpsFor: an id matches its -latest and dated aliases; no entry → null', () => {
  assert.equal(modelFamily('ministral-14b-latest'), 'ministral-14b');
  assert.equal(modelFamily('ministral-14b-2512'), 'ministral-14b');
  assert.equal(modelFamily('mistral-moderation-2603'), 'mistral-moderation');
  assert.equal(modelFamily('mistral-embed'), 'mistral-embed');
  assert.equal(modelFamily('mistral-large-4-0'), 'mistral-large-4-0');
  assert.equal(modelRpsFor(DEFAULT_MODEL_RPS, 'ministral-14b-latest'), 0.45);
  assert.equal(modelRpsFor(DEFAULT_MODEL_RPS, 'ministral-14b-2512'), 0.45, 'dated alias');
  assert.equal(modelRpsFor(DEFAULT_MODEL_RPS, 'mistral-moderation-latest'), 1.5);
  assert.equal(modelRpsFor(DEFAULT_MODEL_RPS, 'mistral-medium-latest'), null);
  // G16: Large 3 (dated id) and Large 4 (`-latest`) are two models with two limits — the exact id wins over the family
  assert.equal(modelRpsFor(DEFAULT_MODEL_RPS, 'mistral-large-2512'), 0.24);
  assert.equal(modelRpsFor(DEFAULT_MODEL_RPS, 'mistral-large-latest'), 8);
  assert.equal(modelRpsFor({ 'x-latest': 2, x: 5 }, 'x'), 5, 'the exact id first');
  assert.equal(modelRpsFor(undefined, 'x'), null);
});

test('A8.3 defaults: ministral-14b 0.45, ministral-8b 2.5, ministral-3b 10, embed 0.9, moderation 1.5', () => {
  const g = GlobalConfigSchema.parse({ version: 2 });
  assert.deepEqual(g.llm.modelRps, {
    'ministral-14b-latest': 0.45, 'ministral-8b-latest': 2.5, 'ministral-3b-latest': 10, 'mistral-embed': 0.9, 'mistral-moderation-2603': 1.5,
    // G16 (plan limits read 2026-11-26): Large 3 15 req/min, Large 4 1,000, Small 4 100
    'mistral-large-2512': 0.24, 'mistral-large-latest': 8, 'mistral-small-latest': 1.5,
  });
  assert.throws(() => GlobalConfigSchema.parse({ version: 2, llm: { modelRps: { 'ministral-8b-latest': 0 } } }));
});

test('A8.3: routes sharing a model share its limit (reply fallback, cheap and judge all on ministral-14b)', async () => {
  const model = 'ministral-14b-latest';
  const { client, clock, starts } = recorder({
    rps: 100,
    concurrency: 5,
    modelRps: { [model]: 0.5 },
    prices: { ...DEFAULT_PRICES, 'ministral-14b-2512': [0.2, 0.2, 0.02] },
    routes: {
      cheap: { provider: 'mistral', model, rps: null },
      judge: { provider: 'mistral', model: 'ministral-14b-2512', rps: null },
      reply: { provider: 'mistral', model: 'mistral-large-2512', rps: null },
    },
  });
  await drive(clock, Promise.all([
    client.chat(chatOpts({ route: 'cheap', messages: userMsg('c1') })),
    client.chat(chatOpts({ route: 'judge', messages: userMsg('j1') })),
    client.chat(chatOpts({ route: 'cheap', messages: userMsg('c2') })),
    client.chat(chatOpts({ route: 'reply', messages: userMsg('r1') })),
  ]));
  // one ministral-14b start per 2 s whatever the route (the dated id is the same model); the large model is not held
  assert.deepEqual(starts, [['c1', 0], ['r1', 10], ['j1', 2000], ['c2', 4000]]);
});

test('A8.3: an unlisted model takes the rps of the route calling it; the stricter of route and model wins', async () => {
  const { client, clock, starts } = recorder({
    rps: 100,
    concurrency: 5,
    modelRps: { 'ministral-8b-latest': 4 },
    routes: {
      reply: { provider: 'mistral', model: 'mistral-large-2512', rps: 1 },
      judge: { provider: 'mistral', model: 'mistral-large-2512', rps: null },
      cheap: { provider: 'mistral', model: 'ministral-8b-latest', rps: 0.5 },
    },
  });
  await drive(clock, Promise.all([
    client.chat(chatOpts({ route: 'reply', messages: userMsg('r1') })),
    client.chat(chatOpts({ route: 'judge', messages: userMsg('j1') })),
    client.chat(chatOpts({ route: 'cheap', messages: userMsg('c1') })),
    client.chat(chatOpts({ route: 'cheap', messages: userMsg('c2') })),
  ]));
  assert.deepEqual(starts, [['r1', 0], ['c1', 10], ['j1', 1000], ['c2', 2010]]);
  assert.equal(client.modelRps('ministral-8b-2512'), 4);
  assert.equal(client.modelRps('mistral-large-2512'), null);
});

test('A8.3: modelRps {} turns the per-model limits off (route and global limits only)', async () => {
  const { client, clock, starts } = recorder({
    rps: 100,
    modelRps: {},
    routes: { cheap: { provider: 'mistral', model: 'ministral-14b-latest', rps: null } },
  });
  await drive(clock, Promise.all(['a', 'b', 'c'].map((t) => client.chat(chatOpts({ messages: userMsg(t) })))));
  assert.deepEqual(starts.map(([, ms]) => ms), [0, 10, 20]);
});

test('A8.3: the fallback model of a refused primary is limited as its own model', async () => {
  const TIER = { error: { status: 403, type: 'tier_not_allowed', code: '1910' } };
  /** @type {[string, number][]} */
  const starts = [];
  /** @type {ReturnType<typeof makeClient>} */
  const c = makeClient({
    llm: {
      rps: 100,
      concurrency: 5,
      modelRps: { 'ministral-14b-latest': 0.5 },
      routes: {
        reply: { provider: 'mistral', model: 'mistral-large-2512', fallbackModel: 'ministral-14b-latest', rps: null },
        cheap: { provider: 'mistral', model: 'ministral-14b-latest', rps: null },
      },
    },
    stub: {
      responder: async (/** @type {any} */ req) => {
        if (req.model === 'mistral-large-2512') return TIER;
        starts.push([req.messages[0].content, c.clock.now() - T0]);
        return 'ok';
      },
    },
  });
  await drive(c.clock, Promise.all([
    c.client.chat(chatOpts({ route: 'cheap', messages: userMsg('c1') })),
    c.client.chat(chatOpts({ route: 'reply', messages: userMsg('r1') })),
  ]));
  assert.deepEqual(starts, [['c1', 0], ['r1', 2000]], 'the reply fallback waits for the ministral-14b slot');
});

test('G16: two listed ids of one family (Large 3 dated, Large 4 -latest) have their own lanes; an alias without an entry shares its family\'s', () => {
  const { client } = makeClient({ llm: { modelRps: { 'mistral-large-2512': 0.24, 'mistral-large-latest': 8, 'ministral-14b-latest': 0.45 } } });
  const c = /** @type {any} */ (client);
  assert.notEqual(c._modelLane('mistral-large-2512', null), c._modelLane('mistral-large-latest', null));
  assert.equal(c._modelLane('ministral-14b-2512', null), c._modelLane('ministral-14b-latest', null), 'a dated alias of a single entry: one quota');
  assert.equal(client.modelRps('mistral-large-2512'), 0.24);
  assert.equal(client.modelRps('mistral-large-latest'), 8);
});

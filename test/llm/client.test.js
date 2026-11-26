'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeClient, drive, userMsg, T0 } = require('./helpers');
const { LlmClient } = require('../../src/llm/client');
const { LlmError } = require('../../src/llm/errors');
const { VirtualClock } = require('../../src/core/clock');

const TIER = { error: { status: 403, type: 'tier_not_allowed', code: '1910' } };
const HOUR = 3_600_000;

/** @param {Partial<import('../../src/llm/types').ChatOptions>} [o] */
const chatOpts = (o = {}) => ({ purpose: 'reply', route: 'cheap', messages: userMsg('salut'), ...o });

test('chat: result shape, served model, USD with cached tokens at the cachedInput price (A1)', async () => {
  const { client, clock, usage } = makeClient({
    stub: { script: [{ choices: ['ok'], usage: { in: 1000, out: 100, cached: 400 }, model: 'mistral-small-2603' }] },
  });
  const r = await drive(clock, client.chat(chatOpts()));
  assert.deepEqual(r.choices, ['ok']);
  assert.deepEqual(r.finish, ['stop']);
  assert.deepEqual(r.usage, { in: 1000, out: 100, cached: 400 });
  // small = [0.15, 0.6, 0.15] USD / 1M (G16: Small 4 lists no cached price — cached tokens at the full input price):
  // 600 × 0.15 + 400 × 0.15 + 100 × 0.6
  assert.ok(Math.abs(r.usd - 210e-6) < 1e-12);
  assert.equal(r.model, 'mistral-small-latest');
  assert.equal(r.fallback, false);
  assert.equal(r.cacheHit, false);
  assert.match(r.promptHash, /^[0-9a-f]{16}$/);
  assert.ok(Math.abs(client.budget().usdToday - 210e-6) < 1e-12);
  assert.equal(usage.length, 1);
  assert.deepEqual(Object.keys(usage[0]).sort(), [
    'attempts', 'cacheHit', 'cachedTok', 'fallback', 'inTok', 'kind', 'model', 'ms', 'outTok', 'priority', 'promptHash',
    'provider', 'purpose', 'route', 'status', 'ts', 'usd',
  ]);
  assert.deepEqual([usage[0].status, usage[0].inTok, usage[0].outTok, usage[0].cachedTok, usage[0].priority], ['ok', 1000, 100, 400, 1]);
});

test('capabilities filter the request: n, seed, penalties, json format; stop is normalized', async () => {
  const caps = { n: false, penalties: false, seed: false, moderation: true, jsonObject: false };
  const { client, clock, stub } = makeClient({ stub: { capabilities: caps } });
  const r = await drive(clock, client.chat(chatOpts({
    n: 3, seed: 4, presencePenalty: 0.1, frequencyPenalty: 0.1, responseFormat: 'json_object', stop: '\n\n', temperature: 0.8,
  })));
  const sent = /** @type {any} */ (stub.calls[0].req);
  assert.equal(r.choices.length, 1);
  for (const k of ['n', 'seed', 'presencePenalty', 'frequencyPenalty', 'responseFormat']) assert.equal(sent[k], undefined, k);
  assert.deepEqual(sent.stop, ['\n\n']);
  assert.equal(sent.temperature, 0.8);
  assert.equal(sent.timeoutMs, 20000);
  assert.deepEqual(client.capabilities('cheap'), stub.capabilities);

  const full = makeClient();
  await drive(full.clock, full.client.chat(chatOpts({ n: 3, seed: 4, presencePenalty: 0.1 })));
  const sent2 = /** @type {any} */ (full.stub.calls[0].req);
  assert.deepEqual([sent2.n, sent2.seed, sent2.presencePenalty], [3, 4, 0.1]);
  await assert.rejects(full.client.chat(chatOpts({ messages: [] })), { kind: 'bad_request' });
  await assert.rejects(full.client.chat(chatOpts({ route: 'nope' })), { kind: 'config' });
});

test('A1: 403 tier_not_allowed → fallbackModel, warned once, remembered 1 h, then the primary is retried', async () => {
  const { client, clock, stub, usage, count } = makeClient({ stub: { script: [TIER, 'repli'] } });
  const o = chatOpts({ route: 'reply' });
  const r1 = await drive(clock, client.chat(o));
  assert.deepEqual([r1.choices, r1.model, r1.fallback], [['repli'], 'mistral-small-latest', true]);
  assert.deepEqual(stub.calls.map((c) => c.model), ['mistral-large-2512', 'mistral-small-latest']);
  assert.deepEqual(usage.map((u) => [u.status, u.model, u.fallback]), [
    ['tier', 'mistral-large-2512', false], ['ok', 'mistral-small-latest', true],
  ]);
  assert.equal(client.modelFor('reply'), 'mistral-small-latest');
  assert.equal(client.breakerState('reply'), 'closed');

  // within the hour: straight to the fallback, no new warning
  await drive(clock, client.chat(o));
  assert.equal(stub.calls[2].model, 'mistral-small-latest');

  // after the hour: the primary is tried again; still blocked → fallback, debug only
  await clock.advanceBy(HOUR);
  stub.push(TIER, 'repli 2');
  const r3 = await drive(clock, client.chat(o));
  assert.equal(r3.fallback, true);
  assert.deepEqual(stub.calls.slice(3).map((c) => c.model), ['mistral-large-2512', 'mistral-small-latest']);
  assert.equal(count('warn', /refusé par l’abonnement \(403 tier_not_allowed\)/), 1);

  // the user upgraded: the primary answers, the fallback ends
  await clock.advanceBy(HOUR);
  stub.push('large !');
  const r4 = await drive(clock, client.chat(o));
  assert.deepEqual([r4.model, r4.fallback, r4.choices], ['mistral-large-2512', false, ['large !']]);
  assert.equal(client.modelFor('reply'), 'mistral-large-2512');
  assert.equal(count('info', /fin du repli/), 1);
});

test('A1: a persona model override keeps the route fallback; a route without fallback surfaces the tier error', async () => {
  const { client, clock, stub } = makeClient({ stub: { script: [TIER, 'ok', TIER] } });
  const r = await drive(clock, client.chat(chatOpts({ route: 'reply', model: 'mistral-medium-latest' })));
  assert.deepEqual([r.model, r.fallback], ['mistral-small-latest', true]);
  assert.equal(stub.calls[0].model, 'mistral-medium-latest');
  await assert.rejects(drive(clock, client.chat(chatOpts({ route: 'judge' }))), (e) => e instanceof LlmError && e.kind === 'tier' && e.attempts === 1);
});

test('a zero-quota 429 (limit-req-minute 0) is not retried, spares the breaker and triggers the route fallback', async () => {
  const ZERO = { error: { status: 429, type: 'rate_limited', code: '1300', limitReqMinute: 0 } };
  const { client, clock, stub, count } = makeClient({ llm: { breaker: { failures: 2, openMs: 60_000 } }, stub: { script: [ZERO, ZERO, ZERO, 'repli'] } });
  await assert.rejects(drive(clock, client.chat(chatOpts())), { kind: 'quota', attempts: 1 });
  await assert.rejects(drive(clock, client.chat(chatOpts())), { kind: 'quota', attempts: 1 });
  assert.equal(client.breakerState('cheap'), 'closed');
  assert.ok(clock.now() - T0 < 100, 'no backoff wait');

  const r = await drive(clock, client.chat(chatOpts({ route: 'reply' })));
  assert.deepEqual([r.model, r.fallback, r.choices], ['mistral-small-latest', true, ['repli']]);
  assert.deepEqual(stub.calls.map((c) => c.model).slice(2), ['mistral-large-2512', 'mistral-small-latest']);
  assert.equal(count('warn', /refusé par l’abonnement \(429 quota nul\)/), 1);
});

test('replyAddressed null uses the reply route', async () => {
  const { client, clock, stub } = makeClient();
  await drive(clock, client.chat(chatOpts({ route: 'replyAddressed', priority: 0 })));
  assert.equal(stub.calls[0].model, 'mistral-large-2512');
});

test('429 honours Retry-After (virtual time) and the usage row counts the attempts', async () => {
  const { client, clock, usage } = makeClient({ stub: { script: [{ error: { status: 429, retryAfterMs: 2000 } }, 'ok'] } });
  const r = await drive(clock, client.chat(chatOpts()));
  assert.deepEqual(r.choices, ['ok']);
  assert.ok(clock.now() - T0 >= 2000 && clock.now() - T0 <= 2250, String(clock.now() - T0));
  assert.equal(usage.at(-1)?.attempts, 2);
});

test('429 without Retry-After: 1-2-4 s backoff with jitter, then gives up after `retries`', async () => {
  const e429 = { error: { status: 429 } };
  const ok = makeClient({ stub: { script: [e429, e429, e429, 'ok'] } });
  await drive(ok.clock, ok.client.chat(chatOpts()));
  const waited = ok.clock.now() - T0;
  assert.ok(waited >= 0.75 * 7000 && waited <= 1.25 * 7000, String(waited));
  assert.equal(ok.stub.calls.length, 4);

  const ko = makeClient({ stub: { script: [e429, e429, e429, e429, 'jamais'] } });
  await assert.rejects(drive(ko.clock, ko.client.chat(chatOpts())), (e) => e instanceof LlmError && e.kind === 'rate_limit' && e.attempts === 4);
  assert.equal(ko.stub.calls.length, 4);
  assert.equal(ko.usage.at(-1)?.status, 'rate_limit');
});

test('5xx and timeouts: 2 retries; 400: none, logged with the prompt hash; long Retry-After: none', async () => {
  const s = makeClient({ stub: { script: [{ error: { status: 502 } }, { error: { kind: 'timeout' } }, { error: { status: 500 } }, 'x'] } });
  await assert.rejects(drive(s.clock, s.client.chat(chatOpts())), { kind: 'server', attempts: 3 });
  assert.equal(s.stub.calls.length, 3);

  const b = makeClient({ stub: { script: [{ error: { status: 400 } }, 'x'] } });
  await assert.rejects(drive(b.clock, b.client.chat(chatOpts())), { kind: 'bad_request', attempts: 1 });
  assert.equal(b.stub.calls.length, 1);
  const line = b.lines.find((l) => l.level === 'warn' && /appel LLM en échec/.test(l.line));
  assert.match(String(line?.line), /promptHash=[0-9a-f]{16}/);

  const q = makeClient({ stub: { script: [{ error: { status: 429, retryAfterMs: 120_000 } }, 'x'] } });
  await assert.rejects(drive(q.clock, q.client.chat(chatOpts())), { kind: 'rate_limit', attempts: 1 });
});

test('breaker (scenario 8): consecutive failures open it, calls fail fast, half-open probe closes or reopens it', async () => {
  const fail = { error: { status: 503 } };
  const { client, clock, stub, count } = makeClient({
    llm: { retries: 0, breaker: { failures: 5, openMs: 60_000 } },
    stub: { script: [fail, fail, fail, fail, fail] },
  });
  for (let i = 0; i < 5; i++) await assert.rejects(drive(clock, client.chat(chatOpts())), { kind: 'server' });
  assert.equal(client.breakerOpen(), true);
  assert.equal(count('warn', /disjoncteur LLM ouvert/), 1);
  await assert.rejects(drive(clock, client.chat(chatOpts())), { kind: 'breaker_open', attempts: 0 });
  await assert.rejects(drive(clock, client.embed(['x'])), { kind: 'breaker_open' });
  assert.equal(stub.calls.length, 5);

  await clock.advanceBy(60_000);
  assert.equal(client.breakerState(), 'half-open');
  assert.equal(client.breakerOpen(), false);
  stub.push(fail);
  await assert.rejects(drive(clock, client.chat(chatOpts())), { kind: 'server' });
  assert.equal(client.breakerOpen(), true, 'a failed probe reopens it');

  await clock.advanceBy(60_000);
  const r = await drive(clock, client.chat(chatOpts()));
  assert.equal(r.choices.length, 1);
  assert.equal(client.breakerState(), 'closed');
  assert.equal(count('info', /disjoncteur LLM refermé/), 1);
});

test('breaker: retries of one call count, so a 429 storm stops hammering mid-call', async () => {
  const e429 = { error: { status: 429, retryAfterMs: 100 } };
  const { client, clock, stub } = makeClient({ llm: { breaker: { failures: 3, openMs: 60_000 } }, stub: { script: [e429, e429, e429, e429] } });
  await assert.rejects(drive(clock, client.chat(chatOpts())), { kind: 'breaker_open', attempts: 3 });
  assert.equal(stub.calls.length, 3);
});

test('breaker: calls already queued when it opens are not sent', async () => {
  const fail = { error: { status: 503 } };
  const { client, clock, stub } = makeClient({
    llm: { retries: 0, concurrency: 1, breaker: { failures: 1, openMs: 60_000 } },
    stub: { script: [fail, fail, fail], latencyMs: 1000 },
  });
  const calls = ['a', 'b', 'c'].map((t) => client.chat(chatOpts({ messages: userMsg(t) })).catch((e) => e.kind));
  assert.deepEqual(await drive(clock, Promise.all(calls)), ['server', 'breaker_open', 'breaker_open']);
  assert.equal(stub.calls.length, 1);
  assert.deepEqual(client.queueStats(), { active: 0, waiting: 0, byPriority: [0, 0, 0, 0, 0] });
});

test('budget ladder: levels announced once, level 2 = P0 only, level 3 = moderation only, reset at Paris midnight', async () => {
  // dailyUsd 0.001; each call on mistral-small costs 1000 × 0.15 / 1M = 0.00015
  const call = { choices: ['x'], usage: { in: 1000, out: 0, cached: 0 } };
  const { client, clock, stub, levels, count } = makeClient({ llm: { budget: { dailyUsd: 0.001 } } });
  const spend = async (/** @type {number} */ k, reply = call) => {
    for (let i = 0; i < k; i++) {
      stub.push(reply);
      await drive(clock, client.chat(chatOpts({ priority: 0 })));
    }
  };
  await spend(5); // 0.00075
  assert.equal(client.budget().level, 0);
  await spend(1); // 0.0009 → 90 %
  assert.equal(client.budget().level, 1);
  await spend(1); // 0.00105 → 105 %
  assert.equal(client.budget().level, 2);
  await assert.rejects(drive(clock, client.chat(chatOpts({ priority: 1 }))), { kind: 'budget' });
  await assert.rejects(drive(clock, client.chat(chatOpts({ purpose: 'summary' }))), { kind: 'budget' });
  // the query embedding of an addressed reply (default embed priority 1) still passes at level 2
  assert.equal((await drive(clock, client.embed(['x']))).length, 1);
  await spend(1, { choices: ['x'], usage: { in: 2000, out: 0, cached: 0 } }); // P0 still passes: 0.00135 → 135 %
  assert.equal(client.budget().level, 3);
  await assert.rejects(drive(clock, client.chat(chatOpts({ priority: 0 }))), { kind: 'budget' });
  await assert.rejects(drive(clock, client.embed(['y'])), { kind: 'budget' });
  const mod = await drive(clock, client.moderate(['tranquille']));
  assert.equal(mod.length, 1);
  assert.deepEqual(levels.map((l) => [l.prev, l.level]), [[0, 1], [1, 2], [2, 3]]);
  assert.equal(count('warn', /palier de budget LLM franchi/), 3);

  // 2026-10-09 22:00 UTC = 2026-10-10 00:00 in Paris
  await clock.advanceTo(Date.UTC(2026, 9, 9, 22, 0, 0));
  const b = client.budget();
  assert.deepEqual([b.level, b.usdToday, b.day], [0, 0, '2026-10-10']);
  assert.deepEqual(levels.at(-1), { level: 0, prev: 3, usdToday: 0, dailyUsd: 0.001, day: '2026-10-10' });
});

test('budget: spentToday restores the day, an unpriced non-stub model is over-counted', async () => {
  const { client } = makeClient({ llm: { budget: { dailyUsd: 1 } }, client: { spentToday: 1.1 } });
  assert.equal(client.budget().level, 2);
  const { priceFor, usdFor } = require('../../src/llm/budget');
  const { price, known } = priceFor({ a: [1, 2], b: [3, 1, 0.5] }, 'inconnu');
  assert.deepEqual([price, known], [[3, 2, 1], false]);
  assert.deepEqual(priceFor({ a: [1, 2] }, 'a').price, [1, 2, 1]);
  assert.equal(usdFor([1, 2, 0.1], { in: 1_000_000, out: 0, cached: 2_000_000 }), 0.1);
});

test('budget: a NaN spentToday (broken usage-log sum) does not disable the ladder', () => {
  const { Budget } = require('../../src/llm/budget');
  const b = new Budget({ dailyUsd: 1, clock: new VirtualClock(T0), spentToday: NaN });
  assert.deepEqual([b.snapshot().usdToday, b.snapshot().level], [0, 0]);
  b.add(0.9);
  assert.deepEqual([b.snapshot().usdToday, b.snapshot().level], [0.9, 1]);
});

test('queue: P0 overtakes waiting P3/P4, FIFO within a priority, concurrency bound respected', async () => {
  const { client, clock, stub } = makeClient({ llm: { concurrency: 1 }, stub: { latencyMs: 1000 } });
  const tags = ['p4', 'p3', 'p1a', 'p0', 'p1b'];
  const prios = [4, 3, 1, 0, 1];
  const all = Promise.all(tags.map((t, i) => client.chat(chatOpts({ messages: userMsg(t), priority: prios[i] }))));
  await drive(clock, all);
  assert.deepEqual(stub.calls.map((c) => /** @type {any} */ (c.req).messages[0].content), ['p4', 'p0', 'p1a', 'p1b', 'p3']);
  assert.equal(clock.now() - T0, 5000);
});

test('queue: rps spaces call starts; concurrency caps calls in flight', async () => {
  /** @type {number[]} */
  const starts = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const { client, clock } = makeClient({
    llm: { rps: 2, concurrency: 2 },
    stub: {
      responder: async () => {
        starts.push(clock.now() - T0);
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await clock.sleep(1500);
        inFlight--;
        return 'ok';
      },
    },
  });
  await drive(clock, Promise.all([1, 2, 3, 4].map(() => client.chat(chatOpts()))));
  assert.deepEqual(starts, [0, 500, 1500, 2000]);
  assert.equal(maxInFlight, 2);
});

test('A1-bis: a route rps spaces that route at min(route, global); other routes are not held back by it', async () => {
  /** @type {[string, number][]} */
  const starts = [];
  const routes = {
    cheap: { provider: 'mistral', model: 'mistral-small-latest', rps: 0.4 },
    reply: { provider: 'mistral', model: 'mistral-large-2512', rps: 10 },
  };
  const { client, clock } = makeClient({
    llm: { rps: 2, concurrency: 5, routes },
    stub: {
      responder: async (/** @type {any} */ req) => {
        starts.push([req.messages[0].content, clock.now() - T0]);
        return 'ok';
      },
    },
  });
  const calls = [
    ...['c1', 'c2', 'c3'].map((t) => client.chat(chatOpts({ route: 'cheap', messages: userMsg(t) }))),
    ...['r1', 'r2'].map((t) => client.chat(chatOpts({ route: 'reply', messages: userMsg(t) }))),
  ];
  await drive(clock, Promise.all(calls));
  // cheap: one start per 2500 ms (its 0.4 rps); reply: route rps 10 is above the global 2, so 500 ms apart;
  // the reply calls take the global slots the cheap lane leaves free
  assert.deepEqual(starts, [['c1', 0], ['r1', 500], ['r2', 1000], ['c2', 2500], ['c3', 5000]]);
});

test('A1-bis: replyAddressed null shares the reply lane; a disabled (null) route is a config error', async () => {
  /** @type {number[]} */
  const starts = [];
  const { client, clock } = makeClient({
    llm: { rps: 1000, routes: { reply: { provider: 'mistral', model: 'mistral-large-2512', rps: 1 }, vision: null } },
    stub: { responder: async () => { starts.push(clock.now() - T0); return 'ok'; } },
  });
  await drive(clock, Promise.all([
    client.chat(chatOpts({ route: 'reply' })),
    client.chat(chatOpts({ route: 'replyAddressed', priority: 0 })),
  ]));
  assert.deepEqual(starts, [0, 1000]);
  await assert.rejects(client.chat(chatOpts({ route: 'vision' })), (e) => e instanceof LlmError && e.kind === 'config' && /désactivée/.test(e.message));
});

test('A1-bis defaults: reply falls back to ministral-14b, cheap to ministral-8b (zero-quota 429 or tier 403)', async () => {
  const ZERO = { error: { status: 429, type: 'rate_limited', code: '1300', limitReqMinute: 0 } };
  const { GlobalConfigSchema } = require('../../src/data/schemas');
  const { VirtualClock: VC } = require('../../src/core/clock');
  const { createStubProvider } = require('../../src/llm/providers/stub');
  const clock = new VC(T0);
  const stub = createStubProvider({ name: 'mistral', clock, script: [TIER, 'repli', ZERO, 'repli 8b'] });
  const client = new LlmClient({ cfg: GlobalConfigSchema.parse({ version: 2 }).llm, clock, providers: { mistral: stub }, cache: null });
  const r = await drive(clock, client.chat(chatOpts({ route: 'reply' })));
  assert.deepEqual([r.model, r.fallback], ['ministral-14b-latest', true]);
  const c = await drive(clock, client.chat(chatOpts({ route: 'cheap' })));
  assert.deepEqual([c.model, c.fallback], ['ministral-8b-latest', true]);
  assert.deepEqual(stub.calls.map((x) => x.model), ['mistral-small-latest', 'ministral-14b-latest', 'ministral-14b-latest', 'ministral-8b-latest']);
});

test('A1-bis lanes: a call held back by its lane can be aborted; the lane slot it never used stays free', async () => {
  const { PriorityLimiter } = require('../../src/llm/queue');
  const clock = new VirtualClock(T0);
  const q = new PriorityLimiter({ concurrency: 3, rps: 1000, clock, lanes: { slow: 0.5 } });
  /** @type {[string, number][]} */
  const starts = [];
  /** @param {string} name @param {AbortSignal} [signal] */
  const go = (name, signal) => q.acquire(1, signal, 'slow').then((release) => { starts.push([name, clock.now() - T0]); release(); });
  const a = go('a');
  const ac = new AbortController();
  const b = go('b', ac.signal);
  await clock.advanceBy(500);
  ac.abort();
  await assert.rejects(b, { kind: 'aborted' });
  const c = go('c');
  await clock.advanceBy(1500);
  await Promise.all([a, c]);
  // c takes the 2 s slot that b left; nothing else waits or stays armed
  assert.deepEqual(starts, [['a', 0], ['c', 2000]]);
  assert.deepEqual(q.stats(), { active: 0, waiting: 0, byPriority: [0, 0, 0, 0, 0] });
  assert.equal(clock.pending(), 0);
});

test('abort: a queued call is withdrawn and never reaches the provider', async () => {
  const { client, clock, stub, usage } = makeClient({ llm: { concurrency: 1 }, stub: { latencyMs: 1000 } });
  const ac = new AbortController();
  const first = client.chat(chatOpts({ messages: userMsg('a') }));
  const second = client.chat(chatOpts({ messages: userMsg('b'), signal: ac.signal }));
  await new Promise((r) => setImmediate(r));
  ac.abort();
  await assert.rejects(second, { kind: 'aborted' });
  await drive(clock, first);
  assert.equal(stub.calls.length, 1);
  assert.equal(usage.find((u) => u.status === 'aborted')?.attempts, 0);
  assert.deepEqual(client.queueStats(), { active: 0, waiting: 0, byPriority: [0, 0, 0, 0, 0] });
});

test('embed and moderate: vectors in order, scores per text, priced and logged', async () => {
  const { client, clock, usage } = makeClient();
  const v = await drive(clock, client.embed(['un deux', 'trois']));
  assert.equal(v.length, 2);
  assert.ok(v[0] instanceof Float32Array);
  assert.equal(v[0].length, 1024);
  assert.deepEqual(await client.embed([]), []);
  const m = await drive(clock, client.moderate('salut'));
  assert.equal(typeof m[0].selfharm, 'number');
  assert.deepEqual(usage.map((u) => [u.kind, u.route, u.model, u.priority]), [
    ['embed', 'embed', 'mistral-embed', 1], ['moderate', 'moderation', 'mistral-moderation-2603', 0],
  ]);
  assert.ok(usage[0].usd > 0);
  assert.equal(usage[1].usd, 0);
});

test('a broken cache never fails a call: read error = miss, write error = answer kept, no text in the log', async () => {
  const broken = /** @type {any} */ ({
    mode: 'rw',
    // Node's JSON.parse message quotes its input: the warning must not carry it
    get: () => JSON.parse('texte privé'),
    set: () => {
      throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' });
    },
    close: () => {},
  });
  const { client, clock, stub, lines, count } = makeClient({ client: { cache: broken } });
  const r = await drive(clock, client.chat(chatOpts()));
  assert.deepEqual([r.choices.length, r.cacheHit, stub.calls.length], [1, false, 1]);
  assert.equal(count('warn', /cache LLM en échec \(lecture\) cause=SyntaxError/), 1);
  assert.equal(count('warn', /cache LLM en échec \(écriture\) cause=Error code=ERR_SQLITE_ERROR/), 1);
  assert.ok(lines.every((l) => !l.line.includes('privé')), 'no cached text in the log');

  const ro = makeClient({ client: { cache: { ...broken, mode: 'ro' } } });
  await assert.rejects(drive(ro.clock, ro.client.chat(chatOpts())), { kind: 'cache_miss' });
  assert.equal(ro.stub.calls.length, 0);
});

test('moderate on a provider without the capability is refused locally', async () => {
  const { client } = makeClient({ stub: { capabilities: { moderation: false } } });
  await assert.rejects(client.moderate(['x']), { kind: 'unsupported' });
});

test('logs never carry message text nor choices; a throwing usage hook does not break the call', async () => {
  const secretText = 'texte privé qui ne doit jamais sortir';
  const { client, clock, lines } = makeClient({
    stub: { script: [secretText, { error: { status: 400 } }] },
    client: { onUsage: () => { throw new Error('hook cassé'); } },
  });
  const r = await drive(clock, client.chat(chatOpts({ messages: userMsg(secretText) })));
  assert.deepEqual(r.choices, [secretText]);
  await assert.rejects(drive(clock, client.chat(chatOpts({ messages: userMsg(secretText) }))));
  assert.ok(lines.length > 0);
  assert.ok(lines.every((l) => !l.line.includes('privé')), 'no text in the log');
  assert.ok(lines.some((l) => /journal d’usage LLM en échec/.test(l.line)));
});

test('the client builds real providers from the config and reads the key from secrets', async () => {
  const { makeCfg } = require('./helpers');
  const { makeSecrets } = require('../../src/config/load');
  /** @type {string[]} */
  const auth = [];
  /** @type {typeof globalThis.fetch} */
  const fetchImpl = async (_url, init) => {
    auth.push(/** @type {Record<string, string>} */ (init?.headers).authorization);
    return new Response(JSON.stringify({ model: 'mistral-small-2603', choices: [{ index: 0, message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 1 } }), { status: 200 });
  };
  const client = new LlmClient({ cfg: makeCfg(), secrets: makeSecrets(new Map([['mistral', 'cle-synthetique']]), new Map()), fetch: fetchImpl, cache: null });
  const r = await client.chat(chatOpts());
  assert.deepEqual(r.choices, ['ok']);
  assert.deepEqual(auth, ['Bearer cle-synthetique']);

  const noKey = new LlmClient({ cfg: makeCfg(), fetch: fetchImpl, cache: null });
  await assert.rejects(noKey.chat(chatOpts()), { kind: 'auth' });
});

test('G16 llm.reasoning: a model that always thinks gets its effort and room for the thinking in maxTokens; others are untouched', async () => {
  /** @type {any[]} */
  const seen = [];
  const { client, clock } = makeClient({
    llm: {
      routes: { cheap: { provider: 'mistral', model: 'mistral-large-latest', fallbackModel: null, rps: 100 } },
      reasoning: { 'mistral-large-latest': { effort: 'low', maxTokens: 1500 } },
    },
    stub: { responder: async (/** @type {any} */ req) => { seen.push(req); return 'ok'; } },
  });
  await drive(clock, client.chat(chatOpts({ maxTokens: 77, n: 3 })));
  assert.equal(seen[0].model, 'mistral-large-latest');
  assert.equal(seen[0].reasoningEffort, 'low');
  assert.equal(seen[0].maxTokens, 1577);
  await drive(clock, client.chat(chatOpts({ maxTokens: 77, model: 'mistral-small-latest' })));
  assert.equal(seen[1].model, 'mistral-small-latest');
  assert.equal(seen[1].reasoningEffort, undefined);
  assert.equal(seen[1].maxTokens, 77);
  // the default table: Large 4 at low effort
  const { GlobalConfigSchema } = require('../../src/data/schemas');
  assert.deepEqual(GlobalConfigSchema.parse({ version: 2 }).llm.reasoning, { 'mistral-large-latest': { effort: 'low', maxTokens: 1500 } });
});

test('G16 llm.reasoning: no stop sequence is sent to a thinking model — its answers are cut at the first one here', async () => {
  const { cutAtStop } = require('../../src/llm/client');
  assert.equal(cutAtStop('\n\nouais grave\n\nautre chose', ['\n\n', '\n—']), 'ouais grave');
  assert.equal(cutAtStop('ouais\n— non', ['\n\n', '\n—']), 'ouais');
  assert.equal(cutAtStop('ouais', ['\n\n']), 'ouais');
  /** @type {any[]} */
  const seen = [];
  const { client, clock } = makeClient({
    llm: {
      routes: { cheap: { provider: 'mistral', model: 'mistral-large-latest', fallbackModel: null, rps: 100 } },
      reasoning: { 'mistral-large-latest': { effort: 'low', maxTokens: 1500 } },
    },
    stub: { responder: async (/** @type {any} */ req) => { seen.push(req); return req.model === 'mistral-large-latest' ? '\nsalut toi\n\nligne en trop' : 'salut toi\n\nligne en trop'; } },
  });
  const r = await drive(clock, client.chat(chatOpts({ maxTokens: 50, stop: ['\n\n'] })));
  assert.equal(seen[0].stop, undefined);
  assert.deepEqual(r.choices, ['salut toi']);
  // another model keeps its stop sequences in the request (the API cuts), and its answer is returned as it came
  const r2 = await drive(clock, client.chat(chatOpts({ maxTokens: 50, stop: ['\n\n'], model: 'mistral-small-latest' })));
  assert.deepEqual(seen[1].stop, ['\n\n']);
  assert.deepEqual(r2.choices, ['salut toi\n\nligne en trop']);
});

test('G16 redirect: an answer served by a thinking model that was not asked (a retired id) is dropped — the route falls back, the model is set aside', async () => {
  /** @type {any[]} */
  const seen = [];
  const { client, clock, lines } = makeClient({
    llm: {
      routes: { cheap: { provider: 'mistral', model: 'mistral-large-2512', fallbackModel: 'mistral-small-latest', rps: 100 } },
      reasoning: { 'mistral-large-latest': { effort: 'low', maxTokens: 1500 } },
    },
    stub: {
      responder: async (/** @type {any} */ req) => {
        seen.push(req.model);
        // the API serves the retired id with the family's latest model, without any error
        return req.model === 'mistral-large-2512' ? { choices: ['"'], usage: { in: 100, out: 60, cached: 0 }, model: 'mistral-large-latest' } : 'ouais grave';
      },
    },
  });
  const r = await drive(clock, client.chat(chatOpts({ maxTokens: 50 })));
  assert.deepEqual(r.choices, ['ouais grave']);
  assert.deepEqual([r.model, r.fallback], ['mistral-small-latest', true]);
  assert.deepEqual(seen, ['mistral-large-2512', 'mistral-small-latest']);
  // the next call goes straight to the fallback (the model is set aside for fallbackRetryMs)
  await drive(clock, client.chat(chatOpts({ maxTokens: 50 })));
  assert.deepEqual(seen, ['mistral-large-2512', 'mistral-small-latest', 'mistral-small-latest']);
  // the dropped answer was billed: counted at the price of the model that answered (Large 4: 100 × 0.7 + 60 × 2.1)
  assert.ok(client.budget().usdToday >= (100 * 0.7 + 60 * 2.1) / 1e6);
  void lines;
});

test('G16 llm.oneCandidate: capabilities(route) says one candidate for Large 3, and its request never carries n', async () => {
  /** @type {any[]} */
  const seen = [];
  const { client, clock } = makeClient({
    llm: { routes: { cheap: { provider: 'mistral', model: 'mistral-small-latest', fallbackModel: null, rps: 100 }, reply: { provider: 'mistral', model: 'mistral-large-2512', fallbackModel: null, rps: 100 } } },
    stub: { responder: async (/** @type {any} */ req) => { seen.push(req); return 'ok'; } },
  });
  assert.equal(client.capabilities('cheap').n, true);
  assert.equal(client.capabilities('reply').n, false);
  assert.equal(client.capabilities('reply', 'mistral-small-latest').n, true, 'a persona\'s own model decides');
  await drive(clock, client.chat(chatOpts({ route: 'reply', n: 3 })));
  await drive(clock, client.chat(chatOpts({ route: 'cheap', n: 3 })));
  assert.deepEqual(seen.map((r) => [r.model, r.n]), [['mistral-large-2512', undefined], ['mistral-small-latest', 3]]);
});

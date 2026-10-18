'use strict';
/**
 * G14 B (live test 2026-10-18: 5 of the 37 query embeddings repeated a text embedded seconds before — bots answering one
 * burst read the same window): without the record/replay cache, the same embedding request within 10 min is answered
 * from memory and one in flight is shared. Stub provider, virtual clock, no network.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeClient, drive } = require('./helpers');
const { LlmCache } = require('../../src/llm/cache');

const embedCalls = (/** @type {any} */ stub) => stub.calls.filter((/** @type {any} */ c) => c.kind === 'embed').length;

test('G14 embed memo: the same text again → no second call (a usage row like a cache hit), same vectors', async () => {
  const { client, clock, stub, usage } = makeClient();
  const a = await drive(clock, client.embed(['qui joue ce soir']));
  const b = await drive(clock, client.embed(['qui joue ce soir']));
  assert.equal(embedCalls(stub), 1);
  assert.deepEqual([...b[0]], [...a[0]]);
  assert.notEqual(a[0], b[0], 'a fresh copy each time');
  assert.deepEqual(usage.map((u) => [u.kind, u.status, u.cacheHit, u.usd]), [['embed', 'ok', false, usage[0].usd], ['embed', 'cache', true, 0]]);
  // another text, or another order of texts: a call
  await drive(clock, client.embed(['autre chose']));
  assert.equal(embedCalls(stub), 2);
});

test('G14 embed memo: concurrent identical requests share one call; one cancelled caller does not fail the other', async () => {
  const { client, clock, stub } = makeClient({ stub: { latencyMs: 500 } });
  const ac = new AbortController();
  const p1 = client.embed(['même fenêtre'], { signal: ac.signal });
  const p2 = client.embed(['même fenêtre']);
  ac.abort();
  await assert.rejects(drive(clock, p1), { kind: 'aborted' });
  const v2 = await drive(clock, p2);
  assert.equal(v2.length, 1);
  assert.equal(embedCalls(stub), 1);
});

test('G14 embed memo: expires after 10 min; errors are not remembered; off with the record/replay cache (eval)', async () => {
  const { client, clock, stub } = makeClient();
  await drive(clock, client.embed(['texte']));
  await clock.advanceTo(clock.now() + 10 * 60_000 + 1);
  await drive(clock, client.embed(['texte']));
  assert.equal(embedCalls(stub), 2);

  const failing = makeClient({ stub: { script: [] } });
  let n = 0;
  failing.stub.embed = async () => {
    n++;
    if (n === 1) throw Object.assign(new Error('boom'), { status: 400 });
    return { vectors: [[1, 0]], usage: { in: 1, out: 0, cached: 0 }, model: 'mistral-embed' };
  };
  await assert.rejects(drive(failing.clock, failing.client.embed(['x'])));
  assert.equal((await drive(failing.clock, failing.client.embed(['x']))).length, 1);
  assert.equal(n, 2);

  const cached = makeClient({ client: { cache: LlmCache.open(null, 'rw') } });
  await drive(cached.clock, cached.client.embed(['y']));
  await drive(cached.clock, cached.client.embed(['y']));
  assert.equal(embedCalls(cached.stub), 1, 'the record/replay cache answers (no memory of its own)');
  assert.deepEqual(cached.usage.map((u) => u.status), ['ok', 'cache']);
});

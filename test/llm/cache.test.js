'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { LlmCache, requestKey, stableStringify } = require('../../src/llm/cache');
const { makeClient, drive, userMsg } = require('./helpers');

/** @param {import('node:test').TestContext} t */
function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-llm-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const VALUE = { choices: ['ouais'], finish: ['stop'], usage: { in: 3, out: 1, cached: 0 }, model: 'm-2603' };

test('stableStringify / requestKey: key order and undefined members do not matter, content does', () => {
  assert.equal(stableStringify({ b: 1, a: [1, { y: 2, x: undefined, z: null }] }), '{"a":[1,{"y":2,"z":null}],"b":1}');
  const k = requestKey('chat', 'm', { messages: [{ role: 'user', content: 'a' }], temperature: 0.8, n: undefined });
  assert.match(k, /^[0-9a-f]{64}$/);
  assert.equal(k, requestKey('chat', 'm', { temperature: 0.8, messages: [{ content: 'a', role: 'user' }] }));
  assert.notEqual(k, requestKey('chat', 'm2', { messages: [{ role: 'user', content: 'a' }], temperature: 0.8 }));
  assert.notEqual(k, requestKey('chat', 'm', { messages: [{ role: 'user', content: 'a' }], temperature: 0.9 }));
  assert.notEqual(k, requestKey('embed', 'm', { messages: [{ role: 'user', content: 'a' }], temperature: 0.8 }));
});

test('mode off → no cache; memory cache replays fresh copies', () => {
  assert.equal(LlmCache.open('x.sqlite', 'off'), null);
  const c = /** @type {LlmCache} */ (LlmCache.open(null, 'rw'));
  c.set('k', VALUE, { kind: 'chat', model: 'm' });
  const got = c.get('k');
  assert.deepEqual(got, VALUE);
  got.choices.push('modifié');
  assert.deepEqual(c.get('k'), VALUE);
  assert.equal(c.get('absent'), undefined);
});

for (const ext of ['sqlite', 'jsonl']) {
  test(`${ext}: rw records and survives a reopen; ro replays and never writes`, (t) => {
    const file = path.join(tmpDir(t), 'sub', `llm.${ext}`);
    const rw = /** @type {LlmCache} */ (LlmCache.open(file, 'rw', { now: () => 42 }));
    rw.set('k1', VALUE, { kind: 'chat', model: 'm' });
    rw.set('k2', { vectors: [[0.5, -0.25]] }, { kind: 'embed', model: 'e' });
    rw.set('k1', { ...VALUE, choices: ['remplacé'] }, { kind: 'chat', model: 'm' });
    assert.equal(rw.size(), 2);
    rw.close();

    const ro = /** @type {LlmCache} */ (LlmCache.open(file, 'ro'));
    assert.deepEqual(ro.get('k1').choices, ['remplacé']);
    assert.deepEqual(ro.get('k2'), { vectors: [[0.5, -0.25]] });
    ro.set('k3', VALUE, { kind: 'chat', model: 'm' });
    assert.equal(ro.get('k3'), undefined);
    ro.close();
  });
}

test('ro on a missing file is an empty cache and creates nothing; a torn jsonl line is skipped', (t) => {
  const dir = tmpDir(t);
  const missing = path.join(dir, 'nope', 'llm.sqlite');
  const ro = /** @type {LlmCache} */ (LlmCache.open(missing, 'ro'));
  assert.equal(ro.get('k'), undefined);
  assert.equal(fs.existsSync(path.dirname(missing)), false);

  const file = path.join(dir, 'llm.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ k: 'a', v: VALUE })}\n{"k":"b","v":{"cho`);
  const c = /** @type {LlmCache} */ (LlmCache.open(file, 'ro'));
  assert.deepEqual(c.get('a'), VALUE);
  assert.equal(c.get('b'), undefined);
});

test('jsonl: a record appended after a torn last line survives the reopen', (t) => {
  const file = path.join(tmpDir(t), 'llm.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ k: 'a', v: VALUE })}\n{"k":"b","v":{"cho`);
  const rw = /** @type {LlmCache} */ (LlmCache.open(file, 'rw'));
  rw.set('c', VALUE, { kind: 'chat', model: 'm' });
  rw.close();
  const ro = /** @type {LlmCache} */ (LlmCache.open(file, 'ro'));
  assert.deepEqual([ro.get('a'), ro.get('b'), ro.get('c')], [VALUE, undefined, VALUE]);
});

test('sqlite: a write waits for another process holding the lock instead of failing (busy timeout)', async (t) => {
  const file = path.join(tmpDir(t), 'llm.sqlite');
  /** @type {LlmCache} */ (LlmCache.open(file, 'rw')).close();
  const holder = [
    "const { DatabaseSync } = require('node:sqlite');",
    'const db = new DatabaseSync(process.argv[1]);',
    "db.exec('BEGIN IMMEDIATE');",
    "process.stdout.write('locked\\n');",
    "setTimeout(() => { db.exec('COMMIT'); db.close(); }, 300);",
  ].join('\n');
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', holder, file], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => {
      if (String(d).includes('locked')) resolve(undefined);
    });
    child.on('error', reject);
    child.on('exit', (code) => reject(new Error(`le processus verrou s'est arrêté (${code})`)));
  });
  const rw = /** @type {LlmCache} */ (LlmCache.open(file, 'rw'));
  rw.set('k', VALUE, { kind: 'chat', model: 'm' });
  assert.deepEqual(rw.get('k'), VALUE);
  rw.close();
  assert.equal(await exited, 0);
});

test('client rw: an identical request is replayed (no call, no cost); other params miss', async () => {
  const cache = /** @type {LlmCache} */ (LlmCache.open(null, 'rw'));
  const { client, clock, stub, usage } = makeClient({ client: { cache } });
  const o = { purpose: 'eval', route: 'cheap', messages: userMsg('salut'), temperature: 0.8, seed: 3 };
  const first = await drive(clock, client.chat(o));
  const spent = client.budget().usdToday;
  const second = await drive(clock, client.chat({ ...o }));
  assert.equal(stub.calls.length, 1);
  assert.equal(first.cacheHit, false);
  assert.equal(second.cacheHit, true);
  assert.equal(second.usd, 0);
  assert.deepEqual(second.choices, first.choices);
  assert.equal(second.promptHash, first.promptHash);
  assert.equal(client.budget().usdToday, spent);
  assert.deepEqual(usage.map((u) => [u.status, u.cacheHit, u.attempts]), [['ok', false, 1], ['cache', true, 0]]);
  await drive(clock, client.chat({ ...o, temperature: 0.9 }));
  assert.equal(stub.calls.length, 2);
});

test('client ro: a miss is an error and never reaches the provider', async () => {
  const cache = /** @type {LlmCache} */ (LlmCache.open(null, 'ro'));
  const { client, clock, stub, usage } = makeClient({ client: { cache } });
  await assert.rejects(drive(clock, client.chat({ purpose: 'reply', route: 'cheap', messages: userMsg('x') })), { kind: 'cache_miss' });
  await assert.rejects(drive(clock, client.embed(['x'])), { kind: 'cache_miss' });
  assert.equal(stub.calls.length, 0);
  assert.deepEqual(usage.map((u) => u.status), ['cache_miss', 'cache_miss']);
});

test('client ro replays a run recorded while the primary model was tier-blocked (fallback key)', async () => {
  const rwCache = /** @type {LlmCache} */ (LlmCache.open(null, 'rw'));
  const rec = makeClient({ client: { cache: rwCache }, stub: { script: [{ error: { status: 403, type: 'tier_not_allowed', code: '1910' } }, 'enregistré'] } });
  const o = { purpose: 'reply', route: 'reply', messages: userMsg('yo'), seed: 1 };
  const live = await drive(rec.clock, rec.client.chat(o));
  assert.equal(live.fallback, true);

  // same backend, read-only: copy the entries through a ro view
  const roCache = new LlmCache('ro', /** @type {any} */ (rwCache)._backend, () => 0);
  const replay = makeClient({ client: { cache: roCache } });
  const r = await drive(replay.clock, replay.client.chat(o));
  assert.deepEqual([r.cacheHit, r.fallback, r.model, r.choices], [true, true, 'mistral-small-latest', ['enregistré']]);
  assert.equal(replay.stub.calls.length, 0);
});

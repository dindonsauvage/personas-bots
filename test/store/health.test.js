'use strict';
/** WP4: health endpoint (obs/health) on an ephemeral local port. */
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { createHealthServer, startHealth, sanitizeCheck } = require('../../src/obs/health');
const { openMemoryStore } = require('../../src/store/db');
const { createLogger } = require('../../src/obs/log');

/** @param {number} port @param {string} [p] @param {string} [method] */
async function get(port, p = '/health', method = 'GET') {
  const res = await fetch(`http://127.0.0.1:${port}${p}`, { method });
  const text = await res.text();
  return { status: res.status, type: res.headers.get('content-type'), body: text ? JSON.parse(text) : null };
}

test('GET /health → 200 with every check; the store ping is a check', async (t) => {
  const store = openMemoryStore();
  const h = createHealthServer({ checks: { db: () => store.ping(), llm: () => ({ ok: true, budgetLevel: 0, breaker: 'closed' }) } });
  const port = await h.listen(0, '127.0.0.1');
  t.after(() => h.close());
  const r = await get(port);
  assert.equal(r.status, 200);
  assert.equal(r.type, 'application/json; charset=utf-8');
  assert.equal(r.body.status, 'ok');
  assert.deepEqual(r.body.checks, { db: { ok: true }, llm: { ok: true, budgetLevel: 0, breaker: 'closed' } });
  assert.equal(typeof r.body.uptimeS, 'number');
  assert.equal((await get(port, '/')).status, 200);
  assert.equal((await get(port, '/healthz?x=1')).status, 200);
  store.close();
  const after = await get(port);
  assert.equal(after.status, 503, 'a closed store fails the check');
  assert.deepEqual(after.body.checks.db, { ok: false, error: 'Error' });
});

test('a failing, throwing or slow check gives 503 without leaking messages', async (t) => {
  const h = createHealthServer({
    timeoutMs: 50,
    checks: {
      bad: () => false,
      boom: () => { throw new TypeError('secret détail du message'); },
      slow: () => new Promise((resolve) => setTimeout(() => resolve(true), 1000).unref()),
      ok: async () => true,
    },
  });
  const port = await h.listen(0, '127.0.0.1');
  t.after(() => h.close());
  const r = await get(port);
  assert.equal(r.status, 503);
  assert.deepEqual(r.body.checks, { bad: { ok: false }, boom: { ok: false, error: 'TypeError' }, slow: { ok: false, error: 'timeout' }, ok: { ok: true } });
  assert.ok(!JSON.stringify(r.body).includes('secret'));
});

test('404, 405 and HEAD', async (t) => {
  const h = createHealthServer();
  const port = await h.listen(0, '127.0.0.1');
  t.after(() => h.close());
  assert.equal((await get(port, '/metrics')).status, 404);
  assert.equal((await get(port, '/health', 'POST')).status, 405);
  const head = await get(port, '/health', 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.body, null);
});

test('a server error after listen is logged, never thrown (health must not stop the bots)', async (t) => {
  /** @type {string[]} */
  const lines = [];
  const h = createHealthServer({ log: createLogger({ sink: (l) => lines.push(l) }) });
  const port = await h.listen(0, '127.0.0.1');
  t.after(() => h.close());
  h.server.emit('error', Object.assign(new Error('accept EMFILE'), { code: 'EMFILE' }));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /WARN  health : erreur serveur code=EMFILE/);
  assert.equal((await get(port)).status, 200, 'still serving');
});

test('sanitizeCheck keeps booleans, numbers and short labels only', () => {
  assert.deepEqual(sanitizeCheck(true), { ok: true });
  assert.deepEqual(sanitizeCheck(null), { ok: false, error: 'invalid' });
  assert.deepEqual(
    sanitizeCheck({ ok: 1, n: 3, x: NaN, label: 'half-open', text: 'du texte avec des espaces', nested: { a: 1 }, 'bad key': 1, none: null }),
    { ok: false, n: 3, label: 'half-open', none: null },
  );
});

test('startHealth: port 0 disables it; a busy port is logged, not thrown', async (t) => {
  /** @type {string[]} */
  const lines = [];
  const log = createLogger({ level: 'info', sink: (l) => lines.push(l) });
  assert.equal(await startHealth({ cfg: { port: 0 }, log }), null);
  assert.match(lines[0], /endpoint health désactivé/);

  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', () => resolve(undefined)));
  t.after(() => blocker.close());
  const addr = blocker.address();
  const busy = typeof addr === 'object' && addr ? addr.port : 0;
  assert.equal(await startHealth({ cfg: { port: busy }, host: '127.0.0.1', log }), null);
  assert.match(lines[1], new RegExp(`WARN  endpoint health indisponible port=${busy} code=EADDRINUSE`));

  const free = await startHealth({ cfg: { port: busy + 1 }, host: '127.0.0.1', log, checks: { x: () => true } });
  if (free) {
    t.after(() => free.close());
    assert.equal((await get(busy + 1)).status, 200);
    assert.match(lines[2], new RegExp(`endpoint health en écoute port=${busy + 1}`));
  }
});

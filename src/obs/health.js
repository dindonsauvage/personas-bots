'use strict';
/**
 * Tiny HTTP health endpoint (SPEC §2 obs/health, §19.1 `health.port`; `0` disables it).
 * GET or HEAD on `/`, `/health` or `/healthz` → 200 `{"status":"ok",…}`, or 503 `{"status":"fail",…}` when a check
 * fails, throws or times out. The body holds booleans, numbers and short labels only (no text, no error messages).
 */
const http = require('node:http');
const { nullLogger } = require('./log');
const { RealClock } = require('../core/clock');

/** @typedef {import('../types').Clock} Clock */
/** @typedef {import('../types').Logger} Logger */
/** @typedef {{ ok: boolean, [k: string]: string|number|boolean|null }} HealthCheck */
/** @typedef {() => HealthCheck | boolean | Promise<HealthCheck | boolean>} HealthProbe  e.g. `() => store.ping()` */
/** @typedef {{ status: 'ok'|'fail', uptimeS: number, checks: Record<string, HealthCheck> }} HealthReport */

const PATHS = new Set(['/', '/health', '/healthz']);
const LABEL = /^[\w.:-]{0,40}$/;

/**
 * Keeps booleans, finite numbers, null and short label-like strings; `ok` is forced to a boolean.
 * @param {unknown} v
 * @returns {HealthCheck}
 */
function sanitizeCheck(v) {
  if (typeof v === 'boolean') return { ok: v };
  if (!v || typeof v !== 'object') return { ok: false, error: 'invalid' };
  /** @type {HealthCheck} */
  const out = { ok: /** @type {any} */ (v).ok === true };
  for (const [k, x] of Object.entries(v)) {
    if (k === 'ok' || !LABEL.test(k)) continue;
    if (typeof x === 'boolean' || x === null || (typeof x === 'number' && Number.isFinite(x))) out[k] = x;
    else if (typeof x === 'string' && LABEL.test(x)) out[k] = x;
  }
  return out;
}

/**
 * @param {HealthProbe} probe @param {number} timeoutMs @param {Clock} clock
 * @returns {Promise<HealthCheck>}
 */
async function runCheck(probe, timeoutMs, clock) {
  /** @type {import('../types').TimerHandle|undefined} */
  let timer;
  const timeout = new Promise((resolve) => {
    timer = clock.setTimeout(() => resolve({ ok: false, error: 'timeout' }), timeoutMs);
  });
  try {
    return sanitizeCheck(await Promise.race([Promise.resolve().then(probe), timeout]));
  } catch (e) {
    const name = e instanceof Error ? e.name : 'Error';
    return { ok: false, error: LABEL.test(name) ? name : 'Error' };
  } finally {
    clock.clearTimeout(timer);
  }
}

/**
 * @param {{ checks?: Record<string, HealthProbe>, clock?: Clock, timeoutMs?: number, log?: Logger }} [o]
 */
function createHealthServer({ checks = {}, clock = new RealClock(), timeoutMs = 2000, log = nullLogger } = {}) {
  const startedAt = clock.now();

  /** @returns {Promise<HealthReport>} */
  async function snapshot() {
    const entries = await Promise.all(Object.entries(checks).map(async ([k, p]) => /** @type {const} */ ([k, await runCheck(p, timeoutMs, clock)])));
    return {
      status: entries.every(([, c]) => c.ok) ? 'ok' : 'fail',
      uptimeS: Math.max(0, Math.round((clock.now() - startedAt) / 1000)),
      checks: Object.fromEntries(entries),
    };
  }

  const server = http.createServer((req, res) => {
    const url = (req.url ?? '/').split('?')[0];
    /** @param {number} code @param {unknown} body @param {Record<string, string>} [headers] */
    const send = (code, body, headers = {}) => {
      const json = JSON.stringify(body);
      res.writeHead(code, {
        'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
        'content-length': String(Buffer.byteLength(json)), ...headers,
      });
      res.end(req.method === 'HEAD' ? undefined : json);
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { error: 'method' }, { allow: 'GET, HEAD' });
    if (!PATHS.has(url)) return send(404, { error: 'not found' });
    snapshot().then(
      (r) => send(r.status === 'ok' ? 200 : 503, r),
      (e) => {
        log.warn('health : erreur interne', { err: e });
        send(500, { status: 'fail' });
      },
    );
    return undefined;
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  server.keepAliveTimeout = 1000;

  return {
    server,
    snapshot,
    /**
     * Resolves with the bound port (pass 0 for an ephemeral one, as the tests do). The server does not keep the
     * process alive on its own. Loopback by default: enough for a Docker HEALTHCHECK run inside the container;
     * pass '0.0.0.0' to let an outside monitor reach it.
     * @param {number} port @param {string} [host]
     * @returns {Promise<number>}
     */
    listen(port, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          // a later server error (e.g. `accept` EMFILE) without a listener would crash the whole process
          server.on('error', (e) => log.warn('health : erreur serveur', { code: /** @type {NodeJS.ErrnoException} */ (e).code ?? 'error' }));
          server.unref();
          const a = server.address();
          resolve(typeof a === 'object' && a ? a.port : port);
        });
      });
    },
    /** @returns {Promise<void>} */
    close() {
      return new Promise((resolve) => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

/**
 * Starts the endpoint on `cfg.port`, or does nothing when it is 0. A port already in use is logged and skipped:
 * health is optional and must never stop the bots.
 * @param {{ cfg: { port: number }, checks?: Record<string, HealthProbe>, clock?: Clock, log?: Logger, host?: string, timeoutMs?: number }} o
 * @returns {Promise<ReturnType<typeof createHealthServer>|null>}
 */
async function startHealth({ cfg, checks, clock, log = nullLogger, host, timeoutMs }) {
  if (!cfg.port) {
    log.info('endpoint health désactivé (health.port = 0)');
    return null;
  }
  const h = createHealthServer({ checks, clock, log, timeoutMs });
  try {
    const port = await h.listen(cfg.port, host);
    log.info('endpoint health en écoute', { port });
    return h;
  } catch (e) {
    log.warn('endpoint health indisponible', { port: cfg.port, code: /** @type {NodeJS.ErrnoException} */ (e).code ?? 'error' });
    return null;
  }
}

module.exports = { createHealthServer, startHealth, sanitizeCheck, runCheck };

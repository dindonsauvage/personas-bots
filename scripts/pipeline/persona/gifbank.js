'use strict';
/**
 * Step 11 helpers (SPEC §11.4, §21; port of the legacy validate-gifs.js): GIF links of a message, their slug words,
 * and the HEAD liveness check (bounded concurrency, timeouts, retries on throttling).
 */
const { linkPlaceholder } = require('../../../src/core/normalize');
const { gifTokens } = require('../../../src/post/gifs');

const GIF_HOST = /(?:^|\.)(?:tenor\.com|tenor\.co|giphy\.com|klipy\.com)$/;
const URL_RE = /https?:\/\/[^\s<>"'()[\]]+/g;
const TIMEOUT_MS = 8000;
const CONCURRENCY = 20;
const RETRIES = 2;

/**
 * Canonical GIF page URLs in a raw message text (query, fragment and trailing punctuation dropped; tracking
 * subdomains such as media.giphy.com kept as written).
 * @param {string} raw
 * @returns {string[]}
 */
function gifUrls(raw) {
  /** @type {string[]} */
  const out = [];
  for (const m of String(raw ?? '').matchAll(URL_RE)) {
    let u;
    try {
      u = new URL(m[0].replace(/[.,;:!?…*_~|]+$/u, ''));
    } catch {
      continue;
    }
    const host = u.hostname.toLowerCase().replace(/^(?:www|m)\./, '');
    if (!GIF_HOST.test(host)) continue;
    const pathname = u.pathname.replace(/\/+$/, '');
    if (!pathname) continue;
    out.push(`https://${host}${pathname}`);
  }
  return out;
}

/**
 * Slug words of a GIF URL, as normalize writes them in the transcript ("[gif : crying cat]" → "crying cat").
 * @param {string} url
 */
function gifSlug(url) {
  const label = linkPlaceholder(url, null, null).label;
  return /^\[gif\s*:\s*(.+)\]$/u.exec(label)?.[1]?.trim() ?? '';
}

/**
 * @typedef {object} CheckResult
 * @property {boolean|null} alive  null: unknown (throttled or unreachable after the retries)
 * @property {number|null} status
 */

/**
 * HEAD a GIF page (redirects not followed: a 3xx counts as alive, like the legacy script); 405 → a GET whose body is
 * not read. 429 / 5xx / network errors are retried; still failing → unknown.
 * @param {string} url
 * @param {{ fetch: typeof globalThis.fetch, timeoutMs?: number, retries?: number, sleep?: (ms: number) => Promise<void> }} o
 * @returns {Promise<CheckResult>}
 */
async function checkUrl(url, o) {
  const timeoutMs = o.timeoutMs ?? TIMEOUT_MS;
  const sleep = o.sleep ?? ((/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms)));
  let method = 'HEAD';
  /** @type {number|null} */
  let last = null;
  for (let attempt = 0; attempt <= (o.retries ?? RETRIES); attempt++) {
    try {
      const res = await o.fetch(url, {
        method, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; personas-bots gif check)' },
      });
      last = res.status;
      try {
        await res.body?.cancel();
      } catch {
        // the body is never needed
      }
      if (res.status === 405 && method === 'HEAD') {
        method = 'GET';
        attempt--;
        continue;
      }
      if (res.status >= 200 && res.status < 400) return { alive: true, status: res.status };
      if (res.status === 404 || res.status === 410 || (res.status >= 400 && res.status < 500 && res.status !== 429)) {
        return { alive: false, status: res.status };
      }
    } catch {
      last = null;
    }
    if (attempt < (o.retries ?? RETRIES)) await sleep(1000 * (attempt + 1));
  }
  return { alive: null, status: last };
}

/**
 * Runs `fn` over `items` with at most `n` in flight; results in input order.
 * @template T, R
 * @param {readonly T[]} items
 * @param {number} n
 * @param {(item: T, i: number) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
async function mapPool(items, n, fn) {
  /** @type {R[]} */
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
  return out;
}

module.exports = { GIF_HOST, TIMEOUT_MS, CONCURRENCY, gifUrls, gifSlug, gifTokens, checkUrl, mapPool };

'use strict';
/**
 * LlmError and HTTP error classification (SPEC §13.2 retry rules, AMENDMENTS A1 tier fallback).
 * Messages carry status, type and code only: a provider's own message stays in `providerMessage` (debug use).
 */

/**
 * `tier`: 403 tier_not_allowed (A1). `quota`: 429 with `x-ratelimit-limit-req-minute: 0`, i.e. the plan gives this
 * model no quota at all (seen live on 2026-10-10 for mistral-small/medium): retrying is pointless, the route
 * fallback applies as for `tier`. `redirect` (G16): the API answered with another model than the one asked — a
 * retired id is served by the family's latest model without any error (seen 2026-11-26: `mistral-large-2402` answered
 * by `mistral-large-latest`, a model that thinks before it answers and needs other parameters); the route fallback
 * applies as for `tier`.
 * @typedef {'rate_limit'|'quota'|'server'|'timeout'|'network'|'bad_request'|'auth'|'tier'|'not_found'|'parse'
 *   |'breaker_open'|'budget'|'cache_miss'|'aborted'|'unsupported'|'config'|'redirect'} LlmErrorKind
 */

/** Kinds worth another attempt (§13.2: 429 honours Retry-After, else backoff; 5xx and transport errors: 2 retries). */
const RETRYABLE = new Set(['rate_limit', 'server', 'timeout', 'network']);
/** Kinds that count as a failure for the circuit breaker: the provider is unhealthy or refuses us. */
const BREAKER_KINDS = new Set([...RETRYABLE, 'auth']);

class LlmError extends Error {
  /**
   * @param {LlmErrorKind} kind
   * @param {string} message
   * @param {{ status?: number|null, type?: string|null, code?: string|null, retryAfterMs?: number|null,
   *   providerMessage?: string|null, cause?: unknown }} [o]
   */
  constructor(kind, message, { status = null, type = null, code = null, retryAfterMs = null, providerMessage = null, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'LlmError';
    /** @type {LlmErrorKind} */
    this.kind = kind;
    this.status = status;
    this.type = type;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
    this.providerMessage = providerMessage;
    /** HTTP attempts made by the client before giving up (set by the client). */
    this.attempts = 0;
  }
}

/**
 * Retry-After header: delay in seconds (possibly fractional) or an HTTP date.
 * @param {string|null|undefined} value
 * @param {number} nowMs
 * @returns {number|null} ms ≥ 0, or null when absent/unparseable
 */
function parseRetryAfter(value, nowMs) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  if (s === '') return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
  const ts = Date.parse(s);
  return Number.isNaN(ts) ? null : Math.max(0, ts - nowMs);
}

/**
 * Error fields of a JSON error body: Mistral `{object:"error", message, type, code}`, OpenAI `{error:{…}}`,
 * FastAPI `{detail: …}`.
 * @param {unknown} body
 * @returns {{ type: string|null, code: string|null, message: string|null }}
 */
function errorFields(body) {
  if (!body || typeof body !== 'object') return { type: null, code: null, message: typeof body === 'string' ? body : null };
  const b = /** @type {Record<string, any>} */ (body);
  const e = b.error && typeof b.error === 'object' ? b.error : b;
  const str = (/** @type {unknown} */ v) => (v === null || v === undefined || v === '' ? null : String(v));
  const message = str(e.message) ?? (typeof b.detail === 'string' ? b.detail : b.detail ? JSON.stringify(b.detail) : null);
  return { type: str(e.type), code: str(e.code), message: message === null ? null : message.slice(0, 300) };
}

/**
 * @param {string|null} type
 * @param {string|null} code
 */
function isTierBody(type, code) {
  return type === 'tier_not_allowed' || code === '1910';
}

/**
 * The model cannot be used as asked (A1 fallback applies): 403 tier_not_allowed, a zero quota, or (G16) an answer that
 * came from another model. @param {LlmError} e
 */
function isModelRefused(e) {
  return e.kind === 'tier' || e.kind === 'quota' || e.kind === 'redirect';
}

/**
 * Classifies a non-2xx HTTP answer.
 * @param {number} status
 * @param {unknown} body parsed JSON (or raw text)
 * @param {{ get(name: string): string|null }|null} headers
 * @param {number} nowMs
 * @returns {LlmError}
 */
function fromHttp(status, body, headers, nowMs) {
  const { type, code, message } = errorFields(body);
  const o = { status, type, code, providerMessage: message };
  const detail = [type, code ? `code ${code}` : null].filter(Boolean).join(', ');
  const msg = `HTTP ${status}${detail ? ` (${detail})` : ''}`;
  if (status === 429) {
    if (headers?.get('x-ratelimit-limit-req-minute') === '0') return new LlmError('quota', `${msg} : quota nul pour ce modèle`, o);
    return new LlmError('rate_limit', msg, { ...o, retryAfterMs: parseRetryAfter(headers?.get('retry-after'), nowMs) });
  }
  if (status === 403 && isTierBody(type, code)) return new LlmError('tier', msg, o);
  if (status === 401 || status === 403) return new LlmError('auth', msg, o);
  if (status === 404) return new LlmError('not_found', msg, o);
  if (status === 408) return new LlmError('timeout', msg, o);
  if (status >= 500) return new LlmError('server', msg, { ...o, retryAfterMs: parseRetryAfter(headers?.get('retry-after'), nowMs) });
  return new LlmError('bad_request', msg, o);
}

/**
 * Anything thrown by a provider → LlmError (a programming error becomes kind "parse" so it is never retried).
 * @param {unknown} e
 * @returns {LlmError}
 */
function asLlmError(e) {
  if (e instanceof LlmError) return e;
  const name = e instanceof Error ? e.name : 'Error';
  return new LlmError('parse', `erreur inattendue du fournisseur (${name})`, { cause: e });
}

module.exports = {
  LlmError, RETRYABLE, BREAKER_KINDS, parseRetryAfter, errorFields, fromHttp, asLlmError, isTierBody, isModelRefused,
};

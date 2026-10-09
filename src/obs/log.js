'use strict';
/**
 * Line logger (SPEC §1 privacy): at info and above, logs carry ids, labels, numbers and reasons only.
 * - fields named like message text (text, content, prompt, choices, …, or any key ending in "text") are replaced
 *   by their length unless the level is debug;
 * - every string under a key named like a secret (token, apiKey, secrets, …), at any depth, is always redacted;
 * - anything shaped like a Discord token or a `Bearer` credential is scrubbed from every string, the message included.
 * Logging never throws (BigInt, functions, toJSON objects are handled).
 */

/** @typedef {import('../types').Logger} Logger */
/** @typedef {import('../types').LogLevel} LogLevel */
/** @typedef {import('../types').LogFields} LogFields */

/** @type {Record<LogLevel, number>} */
const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };

const TEXT_KEYS = new Set([
  'text', 'textRaw', 'content', 'prompt', 'messages', 'lines', 'raw', 'excerpt', 'reply', 'output', 'body', 'candidates',
  'choices', 'summary', 'query', 'transcript', 'shots', 'facts', 'bible',
]);
const SECRET_KEY = /^(?!.*env$).*(token|api[-_]?key|secret|password|authorization)/i;
const DISCORD_TOKEN = /[MNO][\w-]{23,27}\.[\w-]{6}\.[\w-]{27,40}/g;
const BEARER = /\bBearer\s+[\w.~+/-]+=*/gi;
const MAX_DEPTH = 4;

/** @param {string} s */
function scrub(s) {
  return s.replace(DISCORD_TOKEN, '[redacted]').replace(BEARER, 'Bearer [redacted]');
}

/** @param {string} key */
function isTextKey(key) {
  return TEXT_KEYS.has(key) || /text$/i.test(key);
}

/**
 * @param {unknown} value
 * @param {string} key
 * @param {boolean} allowText
 * @param {number} depth
 * @param {boolean} [inSecret] an ancestor key is named like a secret
 * @returns {unknown}
 */
function sanitize(value, key, allowText, depth, inSecret = false) {
  const secret = inSecret || SECRET_KEY.test(key);
  if (typeof value === 'string') {
    if (secret) return '[redacted]';
    if (!allowText && isTextKey(key)) return `[texte masqué: ${value.length} car.]`;
    return scrub(value);
  }
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'function' || typeof value === 'symbol') return `[${typeof value}]`;
  if (value === null || typeof value !== 'object') return value;
  if (!allowText && isTextKey(key)) return '[texte masqué]';
  if (depth >= MAX_DEPTH) return '[…]';
  if (value instanceof Error) return secret ? '[redacted]' : scrub(`${value.name}: ${value.message}`);
  const toJSON = /** @type {{ toJSON?: unknown }} */ (value).toJSON;
  if (typeof toJSON === 'function') {
    // Date → ISO string, Secrets → "[redacted]"; a throwing toJSON must not break the log line.
    try {
      return sanitize(toJSON.call(value), key, allowText, depth + 1, secret);
    } catch {
      return '[non sérialisable]';
    }
  }
  if (Array.isArray(value)) return value.map((v) => sanitize(v, key, allowText, depth + 1, secret));
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = sanitize(v, k, allowText, depth + 1, secret);
  return out;
}

/** @param {unknown} v */
function formatValue(v) {
  if (typeof v === 'string') return /[\s="]/.test(v) || v === '' ? JSON.stringify(v) : v;
  if (typeof v === 'number' && !Number.isInteger(v)) return String(Math.round(v * 1e4) / 1e4);
  if (v === undefined) return 'undefined';
  return typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v);
}

/**
 * Pure formatting step, exported for tests.
 * @param {LogLevel} level
 * @param {string} msg
 * @param {LogFields} fields
 * @param {number} ts
 */
function formatLine(level, msg, fields, ts) {
  const allowText = level === 'debug';
  const { scope, ...rest } = fields;
  let line = `${new Date(ts).toISOString()} ${level.toUpperCase().padEnd(5)}`;
  if (typeof scope === 'string' && scope) line += ` [${scope}]`;
  line += ` ${scrub(msg)}`;
  for (const [k, v] of Object.entries(rest)) {
    if (v === undefined) continue;
    line += ` ${k}=${formatValue(sanitize(v, k, allowText, 0))}`;
  }
  return line;
}

/** @param {string} line @param {LogLevel} level */
function defaultSink(line, level) {
  (level === 'error' || level === 'warn' ? process.stderr : process.stdout).write(line + '\n');
}

/**
 * @param {{ level?: LogLevel, sink?: (line: string, level: LogLevel) => void, now?: () => number, bindings?: LogFields }} [o]
 * @returns {Logger}
 */
function createLogger({ level = 'info', sink = defaultSink, now = Date.now, bindings = {} } = {}) {
  if (!(level in LEVELS)) throw new Error(`niveau de log inconnu : ${level}`);
  const max = LEVELS[level];
  /** @param {LogLevel} l */
  const enabled = (l) => LEVELS[l] <= max;
  /** @param {LogLevel} l @returns {(msg: string, fields?: LogFields) => void} */
  const emit = (l) => (msg, fields) => {
    if (enabled(l)) sink(formatLine(l, msg, { ...bindings, ...fields }, now()), l);
  };
  return {
    level,
    enabled,
    error: emit('error'),
    warn: emit('warn'),
    info: emit('info'),
    debug: emit('debug'),
    child: (more) => createLogger({ level, sink, now, bindings: { ...bindings, ...more } }),
  };
}

/** A logger that drops everything (tests, pure helpers). */
const nullLogger = createLogger({ level: 'error', sink: () => {} });

module.exports = { createLogger, formatLine, nullLogger, LEVELS };

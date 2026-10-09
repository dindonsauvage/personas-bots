'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLogger, formatLine } = require('../../src/obs/log');

/** A token-shaped string built at runtime so that no token literal sits in the repo. */
const FAKE_TOKEN = ['M', 'x'.repeat(25), '.', 'y'.repeat(6), '.', 'z'.repeat(30)].join('');

/** @param {import('../../src/types').LogLevel} level */
function capture(level) {
  /** @type {{ line: string, level: string }[]} */
  const lines = [];
  const log = createLogger({ level, sink: (line, l) => lines.push({ line, level: l }), now: () => Date.UTC(2026, 9, 9, 21, 42) });
  return { log, lines };
}

test('levels below the threshold are dropped', () => {
  const { log, lines } = capture('info');
  log.debug('détail');
  log.info('tick', { ch: 'c1', h: 0.41234 });
  log.warn('attention');
  log.error('boum');
  assert.deepEqual(lines.map((l) => l.level), ['info', 'warn', 'error']);
  assert.equal(lines[0].line, '2026-10-09T21:42:00.000Z INFO  tick ch=c1 h=0.4123');
  assert.equal(log.enabled('debug'), false);
  assert.throws(() => createLogger({ level: /** @type {any} */ ('verbose') }), /inconnu/);
});

test('message text never appears at info, only its length', () => {
  const { log, lines } = capture('info');
  log.info('compose', { persona: 'exemple', text: 'un vrai message privé', parts: [{ text: 'secret aussi', typingMs: 900 }] });
  const line = lines[0].line;
  assert.ok(!line.includes('vrai message'));
  assert.ok(!line.includes('secret aussi'));
  assert.match(line, /text="\[texte masqué: 21 car\.\]"/);
  assert.match(line, /typingMs/);
});

test('debug may show text; secrets are redacted at every level', () => {
  const { log, lines } = capture('debug');
  log.debug('prompt', { text: 'visible en debug', token: 'abc', apiKey: 'def', tokenEnv: 'DISCORD_TOKEN_X', inTokens: 1200 });
  const line = lines[0].line;
  assert.match(line, /text="visible en debug"/);
  assert.match(line, /token=\[redacted\]/);
  assert.match(line, /apiKey=\[redacted\]/);
  assert.match(line, /tokenEnv=DISCORD_TOKEN_X/);
  assert.match(line, /inTokens=1200/);
});

test('Discord-token-shaped strings are scrubbed everywhere, the message included', () => {
  const { log, lines } = capture('info');
  log.error(`échec ${FAKE_TOKEN}`, { err: new Error(`login ${FAKE_TOKEN}`), detail: { reason: FAKE_TOKEN } });
  assert.ok(!lines[0].line.includes(FAKE_TOKEN));
  assert.equal(lines[0].line.split('[redacted]').length - 1, 3);
});

test('every string under a secret-named key is redacted at any depth, numbers stay visible', () => {
  const { log, lines } = capture('debug');
  log.info('appel', {
    secrets: { mistral: 'cle-en-clair', nested: ['aussi-en-clair'] },
    apiKeys: { mistral: 'cle-2' },
    headers: { Authorization: 'Basic abc', accept: 'json' },
    usage: { tokens: { in: 1200, out: 35 } },
  });
  const line = lines[0].line;
  for (const leaked of ['cle-en-clair', 'aussi-en-clair', 'cle-2', 'Basic abc']) assert.ok(!line.includes(leaked), leaked);
  assert.match(line, /"accept":"json"/);
  assert.match(line, /"tokens":\{"in":1200,"out":35\}/);
});

test('LLM outputs and other text-like keys are masked at info; Bearer credentials are scrubbed', () => {
  const { log, lines } = capture('info');
  log.info('chat', { choices: ['réponse privée'], summary: 'résumé privé', replyText: 'privé aussi', model: 'm' });
  log.warn('http Authorization: Bearer abc.DEF-123', { err: new Error('401 with Bearer xyz789') });
  assert.ok(!lines[0].line.includes('privé'), lines[0].line);
  assert.match(lines[0].line, /model=m/);
  assert.ok(!lines[1].line.includes('abc.DEF-123') && !lines[1].line.includes('xyz789'), lines[1].line);
  assert.match(lines[1].line, /Bearer \[redacted\]/);
});

test('logging never throws: BigInt, functions, Dates, toJSON secrets and throwing toJSON', () => {
  const { log, lines } = capture('info');
  const secrets = { llmKey: () => 'cle', toJSON: () => '[redacted]' };
  const bad = { toJSON() { throw new Error('boum'); } };
  log.info('divers', { n: 12n, nested: { n: 2n ** 70n }, fn: () => 1, at: new Date(0), secrets, bad });
  const line = lines[0].line;
  assert.match(line, / n=12 /);
  assert.match(line, /"n":"1180591620717411303424"/);
  assert.match(line, /fn=\[function\]/);
  assert.match(line, /at=1970-01-01T00:00:00\.000Z/);
  assert.match(line, /secrets=\[redacted\]/);
  assert.match(line, /bad="\[non sérialisable\]"/);
});

test('child loggers carry bindings and a [scope]', () => {
  const { log, lines } = capture('info');
  log.child({ scope: 'director', ch: 'c1' }).info('silence', { reason: 'chain-cap' });
  assert.match(lines[0].line, /INFO {2}\[director\] silence ch=c1 reason=chain-cap$/);
});

test('formatLine quotes strings with spaces and serializes objects', () => {
  const line = formatLine('warn', 'x', { a: 'deux mots', b: { c: [1, 2] }, d: undefined, e: null }, 0);
  assert.equal(line, '1970-01-01T00:00:00.000Z WARN  x a="deux mots" b={"c":[1,2]} e=null');
});

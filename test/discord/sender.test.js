'use strict';
/**
 * WP13 sender (SPEC §3 Transport, §9.1, §9.4, §17.6): typing loop every 8 s, nonce, allowedMentions, reactions,
 * presence, dryRun. Mocked channels only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createSender, NonceRegistry, buildPayload, clampContent, hasOperatorFlag, ADMIN_NONCE_PREFIX, OPERATOR_FLAG,
} = require('../../src/discord/sender');
const { VirtualClock } = require('../../src/core/clock');
const { captureLog } = require('./helpers');

const T0 = Date.UTC(2026, 9, 9, 19, 0);
const GUILD = '900000000000000001';

/**
 * @param {{ dryRun?: boolean, typingMaxLoopMs?: number, ready?: boolean }} [o]
 */
function setup({ dryRun = false, typingMaxLoopMs = 60_000, ready = true } = {}) {
  const clock = new VirtualClock(T0);
  const calls = { typing: /** @type {[string, number][]} */ ([]), sent: /** @type {any[]} */ ([]), reacts: /** @type {any[]} */ ([]), presence: /** @type {any[]} */ ([]) };
  /** @param {string} id @param {Record<string, unknown>} [extra] */
  const channel = (id, extra = {}) => ({
    id, guildId: GUILD, isDMBased: () => false,
    /** @param {any} p */
    send: async (p) => {
      calls.sent.push({ channel: id, ...p });
      return { id: `msg${calls.sent.length}`, createdTimestamp: clock.now() };
    },
    sendTyping: async () => void calls.typing.push([id, clock.now()]),
    messages: { react: async (/** @type {string} */ mid, /** @type {string} */ e) => void calls.reacts.push([id, mid, e]) },
    ...extra,
  });
  /** @type {Map<string, any>} */
  const cache = new Map([
    ['c1', channel('c1')], ['c2', channel('c2')], ['c3', channel('c3')],
    ['dm', channel('dm', { isDMBased: () => true })],
    ['foreign', channel('foreign', { guildId: '900000000000000002' })],
    ['broken', channel('broken', { sendTyping: async () => { throw Object.assign(new Error('Missing Permissions'), { code: 50013 }); } })],
  ]);
  const client = {
    user: { id: 'bot1', setPresence: (/** @type {any} */ p) => void calls.presence.push(p) },
    channels: { cache, fetch: async (/** @type {string} */ id) => cache.get(id) ?? null },
  };
  const { lines, log } = captureLog('info');
  const nonces = new NonceRegistry();
  const sender = createSender({
    clientOf: (p) => (ready && p === 'exemple' ? client : null), clock, log, dryRun, typingRefreshMs: 8000, typingMaxLoopMs,
    emojis: () => new Map([['walter', { id: '7', animated: false }], ['danse', { id: '8', animated: true }]]),
    nonces, guildId: () => GUILD,
  });
  return { clock, calls, sender, lines, nonces };
}

/** @param {Partial<import('../../src/types').SendRequest>} [o] @returns {import('../../src/types').SendRequest} */
function req(o = {}) {
  return { content: 'ouais', mentionUserIds: [], replyPing: false, nonce: 'c_1.0', ...o };
}

test('payload: parse [] always, at most one user ping, repliedUser only for a reply with replyPing, reply never fails on a deleted anchor', () => {
  assert.deepEqual(buildPayload(req({ mentionUserIds: ['11', '22', '11'], replyPing: true }), 'c_1.0'), {
    content: 'ouais', nonce: 'c_1.0', enforceNonce: true, allowedMentions: { parse: [], users: ['11'], repliedUser: false },
  });
  const reply = buildPayload(req({ replyTo: '99', replyPing: true }), 'w');
  assert.deepEqual(reply.allowedMentions, { parse: [], users: [], repliedUser: true });
  assert.deepEqual(reply.reply, { messageReference: '99', failIfNotExists: false });
  assert.equal(buildPayload(req({ replyTo: '99', replyPing: false }), 'w').allowedMentions.repliedUser, false);
});

test('clampContent keeps ≤ 2000 UTF-16 units without splitting an emoji', () => {
  assert.equal(clampContent('court'), 'court');
  const long = clampContent('a'.repeat(2500));
  assert.equal(long.length, 2000);
  assert.ok(long.endsWith('…'));
  const emojis = clampContent('😂'.repeat(1500));
  assert.ok(emojis.length <= 2000);
  assert.doesNotMatch(emojis, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
});

test('sendTyping (Transport) shows typing once per call, starts no loop and never rejects', async () => {
  const { clock, calls, sender, lines } = setup();
  await sender.sendTyping('exemple', 'c1');
  await clock.advanceBy(8000);
  await sender.sendTyping('exemple', 'c1');
  await clock.advanceBy(60_000);
  assert.deepEqual(calls.typing, [['c1', T0], ['c1', T0 + 8000]], 'a caller that stops calling stops typing (a cancel)');
  assert.deepEqual(sender.typingLoops(), []);
  await sender.sendTyping('exemple', 'broken');
  await sender.sendTyping('lea-bot', 'c1');
  assert.equal(lines.filter((l) => l.includes('indicateur de frappe en échec')).length, 2);
});

test('startTyping loop: refreshed every 8 s until the part is sent; a second start is a no-op', async () => {
  const { clock, calls, sender } = setup();
  await sender.startTyping('exemple', 'c1');
  await sender.startTyping('exemple', 'c1');
  assert.deepEqual(calls.typing, [['c1', T0]]);
  await clock.advanceBy(8000);
  await clock.advanceBy(8000);
  assert.deepEqual(calls.typing.map(([, t]) => t - T0), [0, 8000, 16000]);
  await sender.send('exemple', 'c1', req());
  await clock.advanceBy(30_000);
  assert.equal(calls.typing.length, 3, 'send stops the loop');
  assert.deepEqual(sender.typingLoops(), []);
});

test('startTyping loop: stopTyping (a cancel) ends it; a forgotten loop ends after typingMaxLoopMs; a failure stops it quietly', async () => {
  const { clock, calls, sender, lines } = setup();
  await sender.startTyping('exemple', 'c2');
  sender.stopTyping('exemple', 'c2');
  await clock.advanceBy(20_000);
  assert.equal(calls.typing.filter(([c]) => c === 'c2').length, 1);

  await sender.startTyping('exemple', 'c3');
  await clock.advanceBy(120_000);
  assert.equal(calls.typing.filter(([c]) => c === 'c3').length, 8, '0, 8, …, 56 s then stop at 60 s');
  assert.deepEqual(sender.typingLoops(), []);

  await sender.startTyping('exemple', 'broken');
  assert.deepEqual(sender.typingLoops(), []);
  assert.ok(lines.some((l) => l.includes('indicateur de frappe en échec')));
});

test('send: returns the Discord id and time, logs no text; refuses DMs, other guilds, empty parts, missing nonce or client', async () => {
  const { sender, calls, lines } = setup();
  const secret = 'phrase très personnelle';
  const r = await sender.send('exemple', 'c1', req({ content: secret, nonce: 'c_7.1' }));
  assert.deepEqual(r, { id: 'msg1', ts: T0 });
  assert.equal(calls.sent[0].nonce, 'c_7.1');
  assert.equal(calls.sent[0].enforceNonce, true);
  assert.ok(lines.every((l) => !l.includes(secret)));
  assert.ok(lines.some((l) => l.includes('message envoyé') && l.includes(`chars=${secret.length}`)));
  await assert.rejects(sender.send('exemple', 'dm', req()), /salon introuvable ou non textuel/);
  await assert.rejects(sender.send('exemple', 'foreign', req()), /hors du serveur/);
  await assert.rejects(sender.send('exemple', 'c1', req({ content: '  ' })), /message vide/);
  await assert.rejects(sender.send('exemple', 'c1', req({ nonce: '' })), /nonce requis/);
  await assert.rejects(sender.send('lea-bot', 'c1', req()), /client Discord indisponible/);
});

test('react: unicode as is, a guild emoji as <:name:id> / <a:name:id>, an unknown one is refused', async () => {
  const { sender, calls } = setup();
  await sender.react('exemple', 'c1', 'm1', '😂');
  await sender.react('exemple', 'c1', 'm1', ':walter:');
  await sender.react('exemple', 'c1', 'm1', ':danse:');
  assert.deepEqual(calls.reacts, [['c1', 'm1', '😂'], ['c1', 'm1', '<:walter:7>'], ['c1', 'm1', '<a:danse:8>']]);
  await assert.rejects(sender.react('exemple', 'c1', 'm1', ':inconnu:'), /émoji de réaction introuvable/);
});

test('setStatus sets the presence of the persona’s own client', async () => {
  const { sender, calls } = setup();
  await sender.setStatus('exemple', 'idle');
  await sender.setStatus('exemple', 'invisible');
  assert.deepEqual(calls.presence, [{ status: 'idle' }, { status: 'invisible' }]);
  await assert.rejects(sender.setStatus('exemple', /** @type {any} */ ('dnd')), /statut inconnu/);
});

test('dryRun: no message, reaction, typing or presence; send returns a dry id; operator messages still go out', async () => {
  const { sender, calls, clock } = setup({ dryRun: true });
  assert.deepEqual(await sender.send('exemple', 'c1', req({ nonce: 'c_3.0' })), { id: 'dry-c_3.0', ts: T0 });
  await sender.react('exemple', 'c1', 'm1', '😂');
  await sender.sendTyping('exemple', 'c1');
  await sender.startTyping('exemple', 'c1');
  await clock.advanceBy(20_000);
  await sender.setStatus('exemple', 'idle');
  assert.equal(await sender.sendPlain('exemple', 'c1', 'info'), null);
  assert.deepEqual([calls.sent.length, calls.reacts.length, calls.typing.length, calls.presence.length], [0, 0, 0, 0]);
  const r = await sender.sendPlain('exemple', 'c1', 'statut', { operator: true });
  assert.equal(r?.id, 'msg1');
  assert.deepEqual(calls.sent[0].allowedMentions, { parse: [], users: [], repliedUser: false });
  assert.ok(String(calls.sent[0].nonce).startsWith(ADMIN_NONCE_PREFIX));
  assert.equal(calls.sent[0].flags, OPERATOR_FLAG, 'operator messages are @silent: recognisable after a restart');
});

test('hasOperatorFlag reads discord.js bit fields and raw numbers', () => {
  assert.equal(hasOperatorFlag({ flags: OPERATOR_FLAG | 4 }), true);
  assert.equal(hasOperatorFlag({ flags: 4 }), false);
  assert.equal(hasOperatorFlag({ flags: { has: (/** @type {number} */ b) => b === OPERATOR_FLAG } }), true);
  assert.equal(hasOperatorFlag({ flags: null }), false);
  assert.equal(hasOperatorFlag(null), false);
});

test('NonceRegistry: ≤ 25 characters on the wire, and the echo resolves to the claim nonce in every order', () => {
  const n = new NonceRegistry();
  assert.equal(n.wire('c_1.0'), 'c_1.0');
  const long = `c_${'y'.repeat(40)}.2`;
  const w = n.wire(long);
  assert.ok(w.length <= 25);
  assert.equal(n.wire(long), w, 'deterministic');
  assert.equal(n.resolve('p', 'c', 'm0', w), long);
  assert.equal(n.resolve('p', 'c', 'm0', 'autre'), 'autre', 'a nonce from another run is kept as is');
  n.begin('p', 'c', 'c_2.0');
  n.begin('p', 'c', 'c_3.0');
  assert.equal(n.resolve('p', 'c', 'm1', null), 'c_2.0', 'in flight, oldest first');
  n.done('p', 'c', 'c_2.0', 'm1');
  assert.equal(n.resolve('p', 'c', 'm1', null), 'c_2.0', 'by the id REST returned');
  assert.equal(n.resolve('p', 'c', 'm9', null), 'c_3.0');
  n.done('p', 'c', 'c_3.0', null);
  assert.equal(n.resolve('p', 'c', 'm9', null), null);
});

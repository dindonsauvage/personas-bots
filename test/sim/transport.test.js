'use strict';
/**
 * sim/transport.js: records what the Director does and feeds our own sends and reactions back as CoreEvents, like the
 * Discord gateway (synthetic ids and lines).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { VirtualClock } = require('../../src/core/clock');
const { createSimTransport, snowflakeAt } = require('../../sim/transport');

const T0 = Date.UTC(2026, 9, 5, 19, 0, 0);

/** A director double: People lookups and the events it receives. */
function fakeDirector() {
  /** @type {any[]} */
  const events = [];
  return {
    events,
    onEvent: async (/** @type {any} */ ev) => {
      events.push(ev);
    },
    people: {
      botUserIdOf: (/** @type {string} */ p) => (p === 'exemple' ? '100000000000000121' : null),
      twinOf: (/** @type {string} */ p) => (p === 'exemple' ? { personId: 'camille' } : null),
      label: (/** @type {string} */ id) => (id === '100000000000000022' ? 'Alex' : 'Inconnu'),
    },
  };
}

test('snowflake ids increase with time and stay distinct within a millisecond', () => {
  assert.ok(BigInt(snowflakeAt(T0 + 1, 0)) > BigInt(snowflakeAt(T0, 5)));
  assert.notEqual(snowflakeAt(T0, 1), snowflakeAt(T0, 2));
});

test('send: recorded with the Discord allowed mentions, echoed as our persona\'s message on the next clock turn', async () => {
  const clock = new VirtualClock(T0);
  const t = createSimTransport({ clock, guildId: '900000000000000001' });
  const d = fakeDirector();
  await t.start(d);
  const res = await t.send('exemple', '900000000000000301', {
    content: '<@100000000000000022> tu viens ?', replyTo: '300000000000000001', mentionUserIds: ['100000000000000022', '100000000000000023'],
    replyPing: false, nonce: 'c1.0',
  });
  assert.equal(t.sent.length, 1);
  assert.deepEqual(t.sent[0].allowedMentions, { parse: [], users: ['100000000000000022'], repliedUser: false });
  assert.equal(d.events.length, 0, 'not before the clock turns');
  await clock.advanceBy(0);
  assert.equal(d.events.length, 1);
  const turn = d.events[0].turn;
  assert.equal(turn.id, res.id);
  assert.deepEqual(turn.author, { id: '100000000000000121', kind: 'persona', personId: 'camille', personaId: 'exemple' });
  assert.equal(turn.text, '@Alex tu viens ?');
  assert.deepEqual(turn.mentions.userIds, ['100000000000000022']);
  assert.equal(turn.replyTo.id, '300000000000000001');
  assert.equal(turn.nonce, 'c1.0');
});

test('react, typing, status are recorded; reactions are echoed; echo off records only', async () => {
  const clock = new VirtualClock(T0);
  const t = createSimTransport({ clock });
  const d = fakeDirector();
  await t.start(d);
  await t.react('exemple', 'ch', 'm1', '😂');
  await t.sendTyping('exemple', 'ch');
  await t.setStatus('exemple', 'online');
  await clock.advanceBy(0);
  assert.deepEqual(d.events.map((e) => e.type), ['reaction']);
  assert.equal(d.events[0].userId, '100000000000000121');
  assert.equal(t.typing.length, 1);
  assert.equal(t.statuses[0].status, 'online');
  t.setEcho(false);
  await t.send('exemple', 'ch', { content: 'ok', mentionUserIds: [], replyPing: false, nonce: 'c2.0' });
  await clock.advanceBy(0);
  assert.equal(d.events.length, 1, 'shadow: open loop');
  await t.stop();
  await t.send('exemple', 'ch', { content: 'ok', mentionUserIds: [], replyPing: false, nonce: 'c3.0' });
  assert.equal(t.sent.length, 2);
  assert.equal(t.guildEmojis().size, 0);
  assert.equal(await t.fetchMessage('ch', 'x'), null);
  assert.deepEqual(await t.fetchHistory('ch', { limit: 10 }), []);
});

test('src/main.js picks this transport for `--sim` and binds it to the Director', () => {
  const { createSimTransport: viaMain } = require('../../src/main');
  const t = viaMain({ clock: new VirtualClock(T0), log: require('../../src/obs/log').nullLogger });
  assert.equal(typeof t.start, 'function');
  assert.ok(Array.isArray(t.sent));
});

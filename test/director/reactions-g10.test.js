'use strict';
/**
 * G10 (item 6, closed-run check on the last TRAIN quarter: the bots reacted at 0.69 × the persons): the persons' rates are
 * per message seen, the Director decides once per burst — a burst of k messages gives k chances, 1 − (1 − P)^k. Synthetic
 * data only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { decideReactions } = require('../../src/core/reactions');
const { makeRng } = require('../../src/core/rng');
const { GlobalConfigSchema } = require('../../src/data/schemas');
const { makeStats, T0, CH, MIN, U } = require('./helpers');

const cfg = GlobalConfigSchema.parse({ version: 2 }).reactions;

/**
 * The share of 4000 bursts reacted to.
 * @param {number|undefined} messages
 */
function rate(messages) {
  let n = 0;
  const stats = makeStats('camille', (s) => {
    s.reactions.perSeen = 0.05;
    for (const c of Object.values(s.reactions.byClass)) c.lift = 1;
  });
  for (let i = 0; i < 4000; i++) {
    /** @type {any} */
    const turn = {
      id: `m${i}`, channelId: CH, parentId: null, guildId: 'g', seq: 1, ts: T0, editedTs: null, deleted: false,
      author: { id: U.lea, kind: 'human', personId: 'lea', personaId: null }, textRaw: 'ok', text: 'ok', replyTo: null,
      mentions: { userIds: [], roleIds: [], everyone: false }, media: [], reactions: [], isCommand: false, nonce: null,
    };
    n += decideReactions({
      turn, reactClass: 'other', botMessage: false, rng: makeRng('g10-react'), cfg, now: T0 + MIN,
      personas: [{ id: 'exemple', stats, scale: 1, engaged: true, twin: 'AWAY', twinUserIds: [U.camille], botUserId: 'bot', eligible: true, usedLastHour: 0, around: 1 }],
      ...(messages !== undefined ? { messages } : {}),
    }).length;
  }
  return n / 4000;
}

test('G10 reactions: a burst of k messages gives the person k chances at the per-message rate', () => {
  const one = rate(undefined);
  assert.ok(Math.abs(one - 0.05) < 0.012, String(one));
  assert.ok(Math.abs(rate(1) - one) < 1e-9, 'default: one message');
  const three = rate(3);
  assert.ok(Math.abs(three - (1 - 0.95 ** 3)) < 0.015, String(three));
  assert.ok(Math.abs(rate(0) - one) < 1e-9, 'at least one');
});

'use strict';
/**
 * G9 review: a persona not engaged reacts at the person's idle rate per unit of online probability (stats idleAround,
 * step 05) × its online probability now, an engaged one at perSeen; stats without idleAround keep perSeen × around (G9 A).
 * Synthetic data only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { decideReactions } = require('../../src/core/reactions');
const { makeRng } = require('../../src/core/rng');
const { GlobalConfigSchema } = require('../../src/data/schemas');
const { makeStats, T0, CH, MIN, U } = require('./helpers');

const cfg = GlobalConfigSchema.parse({ version: 2 }).reactions;

/**
 * The share of 4000 messages reacted to.
 * @param {{ engaged: boolean, around: number, idleAround?: number }} o
 */
function rate(o) {
  let n = 0;
  for (let i = 0; i < 4000; i++) {
    const stats = makeStats('camille', (s) => {
      s.reactions.perSeen = 0.02;
      if (o.idleAround !== undefined) s.reactions.idleAround = o.idleAround;
      for (const c of Object.values(s.reactions.byClass)) c.lift = 1;
    });
    /** @type {any} */
    const turn = {
      id: `m${i}`, channelId: CH, parentId: null, guildId: 'g', seq: 1, ts: T0, editedTs: null, deleted: false,
      author: { id: U.lea, kind: 'human', personId: 'lea', personaId: null }, textRaw: 'ok', text: 'ok', replyTo: null,
      mentions: { userIds: [], roleIds: [], everyone: false }, media: [], reactions: [], isCommand: false, nonce: null,
    };
    n += decideReactions({
      turn, reactClass: 'other', botMessage: false, rng: makeRng('g9r-react'), cfg, now: T0 + MIN,
      personas: [{ id: 'exemple', stats, scale: 1, engaged: o.engaged, twin: 'AWAY', twinUserIds: [U.camille], botUserId: 'bot', eligible: true, usedLastHour: 0, around: o.around }],
    }).length;
  }
  return n / 4000;
}

test('G9 review: not engaged → idleAround × around; engaged → perSeen; no idleAround → perSeen × around', () => {
  // idle: 0.2 per unit of online probability × 0.25 now = 0.05 (perSeen × 0.25 would be 0.005)
  assert.ok(Math.abs(rate({ engaged: false, around: 0.25, idleAround: 0.2 }) - 0.05) < 0.012);
  // engaged (around 1): the engaged rate, whatever idleAround
  assert.ok(Math.abs(rate({ engaged: true, around: 1, idleAround: 0.2 }) - 0.02) < 0.008);
  // older stats: G9 A's perSeen × around
  assert.ok(Math.abs(rate({ engaged: false, around: 0.25 }) - 0.005) < 0.004);
  assert.equal(rate({ engaged: false, around: 0, idleAround: 0.2 }), 0);
});

'use strict';
/** Reactions (SPEC §15): from the measured habits, with the limits. Synthetic data only. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { decideReactions } = require('../../src/core/reactions');
const { makeRng } = require('../../src/core/rng');
const { GlobalConfigSchema } = require('../../src/data/schemas');
const { makeStats, U, T0, CH, MIN } = require('./helpers');

/** @typedef {import('../../src/types').Turn} Turn */

const cfg = GlobalConfigSchema.parse({ version: 2 }).reactions;

/** @param {Partial<Turn>} [o] @returns {Turn} */
function msg(o = {}) {
  return {
    id: 'm1', channelId: CH, parentId: null, guildId: 'g', seq: 1, ts: T0, editedTs: null, deleted: false,
    author: { id: U.lea, kind: 'human', personId: 'lea', personaId: null }, textRaw: 'mdr', text: 'mdr', replyTo: null,
    mentions: { userIds: [], roleIds: [], everyone: false }, media: [], reactions: [], isCommand: false, nonce: null, ...o,
  };
}

/**
 * @param {string} id @param {Partial<import('../../src/core/reactions').ReactionCandidate>} [o]
 * @returns {import('../../src/core/reactions').ReactionCandidate}
 */
function cand(id, o = {}) {
  const stats = makeStats('camille', (s) => { s.reactions.perSeen = 1; });
  return {
    id, stats, scale: 1, engaged: true, twin: 'AWAY', twinUserIds: [U.camille], botUserId: `bot-${id}`, eligible: true, usedLastHour: 0, ...o,
  };
}

test('a likely reaction uses the class emojis, with a latency in [3 s, 5 min]', () => {
  const c = cand('exemple');
  /** @type {any} */ (c.stats).reactions.byClass.question.lift = 2;
  const out = decideReactions({ turn: msg(), reactClass: 'question', botMessage: false, personas: [c], rng: makeRng('r'), cfg, now: T0 + MIN });
  assert.equal(out.length, 1);
  assert.equal(out[0].emoji, '🤔', 'the question class repertoire');
  assert.equal(out[0].messageId, 'm1');
  assert.ok(out[0].delayMs >= 3000 && out[0].delayMs <= 300_000);
});

test('limits: own message, already reacted, per hour, too old, deleted, ineligible, max per message', () => {
  const base = { reactClass: /** @type {const} */ ('laugh'), botMessage: false, rng: makeRng('r2'), cfg, now: T0 + MIN };
  const own = msg({ author: { id: 'bot-exemple', kind: 'persona', personId: 'camille', personaId: 'exemple' } });
  assert.equal(decideReactions({ ...base, turn: own, personas: [cand('exemple')] }).length, 0);
  const reacted = msg({ reactions: [{ key: '😂', count: 1, userIds: ['bot-exemple'] }] });
  assert.equal(decideReactions({ ...base, turn: reacted, personas: [cand('exemple')] }).length, 0);
  assert.equal(decideReactions({ ...base, turn: msg(), personas: [cand('exemple', { usedLastHour: 6 })] }).length, 0);
  assert.equal(decideReactions({ ...base, turn: msg(), personas: [cand('exemple')], now: T0 + 31 * MIN }).length, 0);
  assert.equal(decideReactions({ ...base, turn: msg({ deleted: true }), personas: [cand('exemple')] }).length, 0);
  assert.equal(decideReactions({ ...base, turn: msg(), personas: [cand('exemple', { eligible: false })] }).length, 0);
  const three = ['exemple', 'autre', 'tiers'].map((id) => cand(id));
  assert.equal(decideReactions({ ...base, turn: msg(), personas: three }).length, 2, 'maxBotPerMessage');
  assert.equal(decideReactions({ ...base, turn: msg(), personas: three, botReactors: 1 }).length, 1);
  assert.equal(decideReactions({ ...base, turn: msg(), personas: three, cfg: { ...cfg, enabled: false } }).length, 0);
});

test('pile-on: ≥ 2 of an emoji of the repertoire → that emoji (pileSame = 1); never one the twin already put', () => {
  const pile = msg({ reactions: [{ key: '💀', count: 3, userIds: [U.alex, U.sam, U.lea] }] });
  const c = cand('exemple');
  /** @type {any} */ (c.stats).reactions.pileSame = 1;
  const out = decideReactions({ turn: pile, reactClass: 'other', botMessage: false, personas: [c], rng: makeRng('r3'), cfg, now: T0 + MIN });
  assert.equal(out[0]?.emoji, '💀');
  const twinPile = msg({ reactions: [{ key: '💀', count: 2, userIds: [U.camille, U.alex] }] });
  assert.equal(decideReactions({ turn: twinPile, reactClass: 'other', botMessage: false, personas: [c], rng: makeRng('r3'), cfg, now: T0 + MIN }).length, 0);
});

test('probability: perSeen × lift, × 0.5 on bot messages, × 0.3 when the twin is HERE', () => {
  /** @param {Partial<import('../../src/core/reactions').ReactionCandidate>} o @param {boolean} [bot] */
  const rate = (o, bot = false) => {
    let n = 0;
    for (let i = 0; i < 4000; i++) {
      const c = cand('exemple', o);
      /** @type {any} */ (c.stats).reactions.perSeen = 0.1;
      n += decideReactions({ turn: msg({ id: `m${i}` }), reactClass: 'other', botMessage: bot, personas: [c], rng: makeRng('rate'), cfg, now: T0 + MIN }).length;
    }
    return n / 4000;
  };
  const base = rate({});
  assert.ok(Math.abs(base - 0.1) < 0.02, `${base}`);
  assert.ok(Math.abs(rate({}, true) - 0.05) < 0.015);
  assert.ok(Math.abs(rate({ twin: 'HERE' }) - 0.03) < 0.012);
  assert.ok(Math.abs(rate({ scale: 2 }) - 0.2) < 0.025);
});

test('config reactions.twinHereFactor replaces the × 0.3 while the twin is HERE (1: no reduction)', () => {
  let n = 0;
  for (let i = 0; i < 4000; i++) {
    const c = cand('exemple', { twin: 'HERE' });
    /** @type {any} */ (c.stats).reactions.perSeen = 0.1;
    n += decideReactions({ turn: msg({ id: `h${i}` }), reactClass: 'other', botMessage: false, personas: [c], rng: makeRng('rate'), cfg: { ...cfg, twinHereFactor: 1 }, now: T0 + MIN }).length;
  }
  assert.ok(Math.abs(n / 4000 - 0.1) < 0.02, `${n / 4000}`);
});

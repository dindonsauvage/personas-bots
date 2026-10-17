'use strict';
/**
 * G9 (live: 0 emoji reactions in 35 decisions): a persona whose twin is never `online` (an online probability below 0.4
 * at every hour, as 8 persons of 11 on the real data) still reacts — at the person's rate per message seen
 * (stats.reactions.perSeen × the class lift) × the chance it is around (presence.aroundProb: the twin's online probability
 * at this hour), with the class's emojis. Simulated clock, stub composer; synthetic data only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { decideReactions } = require('../../src/core/reactions');
const { makeRng } = require('../../src/core/rng');
const { GlobalConfigSchema } = require('../../src/data/schemas');
const { makeWorld, stubComposer, U, MIN } = require('./helpers');

test('G9 reactions: never-online twins react at perSeen × lift × their online probability, with the class emojis', async () => {
  const PER_SEEN = 0.05;
  const ONLINE = 0.25;
  const N = 400;
  const w = makeWorld({
    config: { reactions: { personaPerHour: 1000, maxBotPerMessage: 3 } },
    // the bots never speak: no persona is ever engaged, only the online probability counts
    composer: stubComposer({ result: () => ({ kind: 'silence', reason: 'rien' }) }),
    allStats: (s) => {
      s.reactions.perSeen = PER_SEEN;
      for (const c of Object.values(s.reactions.byClass)) c.lift = 1;
      s.activity.onlineProb = s.activity.onlineProb.map(() => ONLINE);
    },
  });
  await w.director.start();
  for (let i = 0; i < N; i++) {
    await w.say('lea', `ok ${i}`);
    await w.advance(2 * MIN);
  }
  await w.advance(10 * MIN);
  await w.director.stop();
  const byPersona = Object.fromEntries(['exemple', 'autre', 'tiers'].map((p) => [p, w.reactions.filter((r) => r.personaId === p).length]));
  const total = Object.values(byPersona).reduce((a, b) => a + b, 0);
  // 3 personas × N × 0.05 × 0.25 = 15 expected (Poisson sd ≈ 3.9); the old status gate (online ≥ 0.4) gave 0
  assert.ok(total >= 5 && total <= 30, `${total} réactions (${JSON.stringify(byPersona)})`);
  // the emojis come from the class repertoire of the message ("ok": class other)
  const stats = w.director.personas.get('exemple')?.stats;
  const allowed = new Set(Object.values(stats?.reactions.byClass ?? {}).flatMap((c) => c.emojis.map((e) => e.key)));
  assert.ok(w.reactions.every((r) => allowed.has(r.key)), w.reactions.map((r) => r.key).join(' '));
});

test('G9 decideReactions: the `around` probability weighs P (1 by default, the engaged persona)', () => {
  const cfg = GlobalConfigSchema.parse({ version: 2 }).reactions;
  const { makeStats, T0, CH } = require('./helpers');
  /** @param {number|undefined} around */
  const rate = (around) => {
    let n = 0;
    for (let i = 0; i < 3000; i++) {
      const stats = makeStats('camille', (s) => {
        s.reactions.perSeen = 0.2;
        for (const c of Object.values(s.reactions.byClass)) c.lift = 1;
      });
      /** @type {any} */
      const turn = {
        id: `m${i}`, channelId: CH, parentId: null, guildId: 'g', seq: 1, ts: T0, editedTs: null, deleted: false,
        author: { id: U.lea, kind: 'human', personId: 'lea', personaId: null }, textRaw: 'ok', text: 'ok', replyTo: null,
        mentions: { userIds: [], roleIds: [], everyone: false }, media: [], reactions: [], isCommand: false, nonce: null,
      };
      n += decideReactions({
        turn, reactClass: 'other', botMessage: false, rng: makeRng('g9-around'), cfg, now: T0 + MIN,
        personas: [{ id: 'exemple', stats, scale: 1, engaged: false, twin: 'AWAY', twinUserIds: [U.camille], botUserId: 'bot', eligible: true, usedLastHour: 0, ...(around === undefined ? {} : { around }) }],
      }).length;
    }
    return n / 3000;
  };
  const full = rate(undefined);
  const quarter = rate(0.25);
  assert.ok(Math.abs(full - 0.2) < 0.03, String(full));
  assert.ok(Math.abs(quarter - 0.05) < 0.015, String(quarter));
  assert.equal(rate(0), 0);
});

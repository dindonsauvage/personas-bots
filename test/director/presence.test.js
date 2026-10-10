'use strict';
/** Presence (SPEC §8.7, C5): twin state, engaged, status, activity view. Synthetic data only. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { Presence } = require('../../src/core/presence');
const { makeStats, U, PERSONAS, T0, CH, CH2, MIN, S } = require('./helpers');

/** @typedef {import('../../src/types').Turn} Turn */

/** @type {Record<string, string>} */
const HUMAN_OF = { [U.camille]: 'camille', [U.alex]: 'alex', [U.sam]: 'sam', [U.lea]: 'lea' };

function kit() {
  return new Presence({
    personas: Object.entries(PERSONAS).map(([id, [personId]]) => ({ id, personId, stats: makeStats(personId) })),
    cfg: { engagedMin: 45, hereMin: 20, elsewhereMin: 15 },
    isHumanUser: (uid) => HUMAN_OF[uid] ?? null,
  });
}

/**
 * @param {string} channelId @param {number} ts
 * @param {{ human?: string, persona?: keyof typeof PERSONAS, teacherForced?: boolean }} who
 * @returns {Turn}
 */
function turn(channelId, ts, who) {
  const author = who.persona
    ? { id: PERSONAS[who.persona][1], kind: /** @type {const} */ ('persona'), personId: PERSONAS[who.persona][0], personaId: who.persona }
    : { id: U[/** @type {keyof typeof U} */ (who.human)], kind: /** @type {const} */ ('human'), personId: who.human ?? null, personaId: null };
  /** @type {Turn} */
  const t = {
    id: `m${ts}`, channelId, parentId: null, guildId: 'g', seq: 1, ts, editedTs: null, deleted: false, author, textRaw: 'x', text: 'x',
    replyTo: null, mentions: { userIds: [], roleIds: [], everyone: false }, media: [], reactions: [], isCommand: false, nonce: null,
  };
  if (who.teacherForced) t.teacherForced = true;
  return t;
}

test('twin state: HERE (posted here ≤ 20 min, or typing here ≤ 10 s), ELSEWHERE (guild ≤ 15 min), AWAY', () => {
  const p = kit();
  assert.equal(p.twinState('exemple', CH, T0), 'AWAY');
  p.onTurn(turn(CH, T0, { human: 'camille' }));
  assert.equal(p.twinState('exemple', CH, T0 + 19 * MIN), 'HERE');
  assert.equal(p.twinState('exemple', CH2, T0 + 14 * MIN), 'ELSEWHERE');
  assert.equal(p.twinState('exemple', CH2, T0 + 16 * MIN), 'AWAY');
  assert.equal(p.twinState('exemple', CH, T0 + 21 * MIN), 'AWAY');
  // typing in the channel
  p.onTyping({ channelId: CH2, userId: U.camille, ts: T0 + 30 * MIN });
  assert.equal(p.twinState('exemple', CH2, T0 + 30 * MIN + 9 * S), 'HERE');
  assert.equal(p.twinState('exemple', CH2, T0 + 30 * MIN + 11 * S), 'AWAY');
  // someone else's posts never make the twin present
  p.onTurn(turn(CH, T0 + 40 * MIN, { human: 'alex' }));
  assert.equal(p.twinState('exemple', CH, T0 + 40 * MIN), 'AWAY');
});

test('a teacher-forced turn counts as the bot, never as the twin (sim shadow)', () => {
  const p = kit();
  p.onTurn(turn(CH, T0, { persona: 'exemple', teacherForced: true }));
  assert.equal(p.twinState('exemple', CH, T0 + MIN), 'AWAY');
  assert.equal(p.engaged('exemple', T0 + MIN), true);
  assert.equal(p.lastHumanPostTs(), T0);
});

test('engaged, status and the activity view', () => {
  const p = kit();
  // Monday 21:00 Paris: the twin's measured online probability is high
  assert.equal(p.status('exemple', T0), 'online');
  // Tuesday 04:00 Paris: low
  assert.equal(p.status('exemple', T0 + 7 * 60 * MIN), 'invisible');
  p.onTurn(turn(CH, T0 + 7 * 60 * MIN, { persona: 'exemple' }));
  assert.equal(p.engaged('exemple', T0 + 7 * 60 * MIN + 44 * MIN), true);
  assert.equal(p.status('exemple', T0 + 7 * 60 * MIN + 44 * MIN), 'online');
  assert.equal(p.engaged('exemple', T0 + 7 * 60 * MIN + 46 * MIN), false);

  const view = p.activityView();
  const t1 = T0 + 7 * 60 * MIN;
  p.onTurn(turn(CH, t1 + MIN, { persona: 'exemple' }));
  p.onTurn(turn(CH2, t1 + 2 * MIN, { persona: 'exemple' }));
  assert.equal(view.lastPostAnywhere('exemple'), t1 + 2 * MIN);
  assert.equal(view.lastPostInChannel('exemple', CH), t1 + MIN);
  assert.equal(view.countInChannel('exemple', CH, t1), 2);
  assert.equal(view.lastPostAnywhere('autre'), null);
  assert.equal(p.spokeInOtherChannelWithin('exemple', CH, 5 * MIN, t1 + 3 * MIN), true);
  assert.equal(p.spokeInOtherChannelWithin('exemple', CH2, 5 * MIN, t1 + 3 * MIN), true);
  assert.equal(p.spokeInOtherChannelWithin('exemple', CH2, 1 * MIN, t1 + 3 * MIN), false);
});

test('onPost: a post seen outside the processed channels counts for ELSEWHERE and "a human posted", without a turn', () => {
  const p = kit();
  const OTHER = '900000000000000399';
  p.onPost({ id: U.camille, kind: 'human', personId: 'camille', personaId: null }, OTHER, T0);
  assert.equal(p.twinState('exemple', CH, T0 + 10 * MIN), 'ELSEWHERE');
  assert.equal(p.lastHumanPostTs(), T0);
  // external bots and system authors are ignored; an invalid time is ignored
  p.onPost({ id: '100000000000000777', kind: 'extbot', personId: null, personaId: null }, OTHER, T0 + MIN);
  p.onPost({ id: U.alex, kind: 'human', personId: 'alex', personaId: null }, OTHER, Number.NaN);
  assert.equal(p.lastHumanPostTs(), T0);
});

test('human typing: tracked per channel, cleared by the author\'s message, bots ignored', () => {
  const p = kit();
  p.onTyping({ channelId: CH, userId: U.alex, ts: T0 });
  p.onTyping({ channelId: CH, userId: U.botAutre, ts: T0 + S });
  assert.equal(p.lastHumanTypingTs(CH), T0);
  p.onTurn(turn(CH, T0 + 2 * S, { human: 'alex' }));
  assert.equal(p.lastHumanTypingTs(CH), null);
});

'use strict';
/**
 * AMENDMENTS A9.1 on the Director side, synthetic world of ./helpers.js (Camille, Alex, Sam, Léa): the C6 hard cap
 * checked on the messages actually sent (staleness rule 0b at S0, S1 and S2), and the new turn-taking defaults
 * (attention factor 1, settle cap 6 s).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeWorld, stubComposer, U, CH, GUILD, S, MIN } = require('./helpers');
const { quantiles } = require('../fixtures/synthetic');
const { GlobalConfigSchema } = require('../../src/data/schemas');

/**
 * A message of the persona bot "autre" that the Director did not plan (another process, a crossed claim…).
 * @param {ReturnType<typeof makeWorld>} w @param {string} text
 */
async function otherBot(w, text) {
  await w.director.onEvent({
    type: 'message',
    turn: {
      id: w.nextId(), channelId: CH, parentId: null, guildId: GUILD, seq: 0, ts: w.clock.now(), editedTs: null, deleted: false,
      author: { id: U.botAutre, kind: 'persona', personId: 'alex', personaId: 'autre' }, textRaw: text, text,
      replyTo: null, mentions: { userIds: [], roleIds: [], everyone: false }, media: [], reactions: [], isCommand: false, nonce: null,
    },
  });
}

test('A9.1 defaults: attention factor 1, settle cap 6 s', () => {
  const g = GlobalConfigSchema.parse({ version: 2 });
  assert.equal(g.turnTaking.attention.factor, 1);
  assert.equal(g.turnTaking.settle.maxMs, 6000);
});

test('A9.1 rule 0b at S2: a claim whose parts would carry the channel over maxBotMsgsWithoutHuman stops at the cap', async () => {
  const composer = stubComposer({ parts: ['un', 'deux', 'trois', 'quatre'] });
  const w = makeWorld({ composer, config: { turnTaking: { botChain: { maxBotMsgsWithoutHuman: 2 } } }, stats: { exemple: (s) => { s.partsByBucket = { XS: [0, 0, 0, 1], S: [0, 0, 0, 1], M: [0, 0, 0, 1], L: [0, 0, 0, 1], XL: [0, 0, 0, 1] }; } } });
  await w.repeatUntil(() => w.say('alex', '@Camille (bot) raconte', { mentions: [U.botExemple] }), () => w.sent.length > 0);
  await w.advance(5 * MIN);
  const mine = w.sent.filter((x) => x.personaId === 'exemple');
  assert.equal(mine.length, 2, 'two parts out, the rest dropped');
  const c = w.claims().find((x) => x.personaId === 'exemple');
  assert.equal(c?.state, 'sent');
  assert.equal(c?.reason, 'chain-cap');
});

test('A9.1 rule 0b at S1: bot messages landing during the compose cancel the claim', async () => {
  const composer = stubComposer({ delayMs: 20 * S });
  const w = makeWorld({ composer, config: { turnTaking: { botChain: { maxBotMsgsWithoutHuman: 2 } } } });
  await w.repeatUntil(() => w.say('alex', '@Camille (bot) t’en penses quoi ?', { mentions: [U.botExemple] }), () => composer.calls.length > 0);
  await otherBot(w, 'premier');
  await otherBot(w, 'second');
  await w.advance(5 * MIN);
  assert.equal(w.sent.filter((x) => x.personaId === 'exemple').length, 0);
  const c = w.claims().find((x) => x.personaId === 'exemple');
  assert.equal(c?.state, 'cancelled');
  assert.equal(c?.reason, 'chain-cap');
});

test('A9.1 rule 0b at S0: a claim planned on a human tick is cancelled when bots filled the channel meanwhile', async () => {
  const slow = (/** @type {import('../../src/types').PersonStats} */ s) => { s.latency.addressed = quantiles(120_000, 240_000); };
  const composer = stubComposer();
  const w = makeWorld({ composer, config: { turnTaking: { botChain: { maxBotMsgsWithoutHuman: 2 } } }, stats: { exemple: slow } });
  await w.repeatUntil(() => w.say('alex', '@Camille (bot) t’es là ?', { mentions: [U.botExemple] }),
    () => w.claims().some((x) => x.personaId === 'exemple'));
  await otherBot(w, 'premier');
  await otherBot(w, 'second');
  await w.advance(10 * MIN);
  assert.equal(composer.calls.length, 0, 'never composed');
  const c = w.claims().find((x) => x.personaId === 'exemple');
  assert.equal(c?.state, 'cancelled');
  assert.equal(c?.reason, 'chain-cap');
});

test('A9.1: a human turn resets the count, so the next claim goes out', async () => {
  const w = makeWorld({ config: { turnTaking: { botChain: { maxBotMsgsWithoutHuman: 2 } } } });
  await otherBot(w, 'premier');
  await otherBot(w, 'second');
  await w.advance(MIN);
  await w.repeatUntil(() => w.say('alex', '@Camille (bot) et toi ?', { mentions: [U.botExemple] }), () => w.sent.some((x) => x.personaId === 'exemple'));
  assert.ok(w.sent.some((x) => x.personaId === 'exemple'));
});

'use strict';
/**
 * G16 (live test 2026-11-10, paraphrased): a bot's message landed while a human was still writing; the pending messages
 * of three authors made one burst read from its last message — the bot's — and the human's follow-ups (« send it »,
 * « show ») to the bot he was talking with went unanswered. The pending turns are now cut at the humans' last message
 * (Director.runTick, humanCut), and a follow-up addresses the interlocutor (core/addressing.js).
 * SYNTHETIC world (Camille, Alex, Sam, Léa; personas "exemple", "autre", "tiers").
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeWorld, makeModel, U, S, MIN } = require('./helpers');
const { quantiles } = require('../fixtures/synthetic');
const { humanCut } = require('../../src/core/director');

/** @typedef {import('../../src/types').Turn} Turn */

const GUILD = '900000000000000001';
const CH = '900000000000000301';
const BOTS = /** @type {const} */ ({ autre: ['alex', U.botAutre], tiers: ['sam', U.botTiers], exemple: ['camille', U.botExemple] });

/**
 * A persona bot's message arriving from Discord (not one of the Director's own claims).
 * @param {ReturnType<typeof makeWorld>} w @param {keyof typeof BOTS} persona @param {string} text @param {{ replyTo?: Turn }} [o]
 */
async function botSays(w, persona, text, o = {}) {
  /** @type {Turn} */
  const turn = {
    id: w.nextId(), channelId: CH, parentId: null, guildId: GUILD, seq: 0, ts: w.clock.now(), editedTs: null, deleted: false,
    author: { id: BOTS[persona][1], kind: 'persona', personId: BOTS[persona][0], personaId: persona }, textRaw: text, text,
    replyTo: o.replyTo ? { id: o.replyTo.id, authorId: o.replyTo.author.id, excerpt: '' } : null,
    mentions: { userIds: [], roleIds: [], everyone: false }, media: [], reactions: [], isCommand: false, nonce: null,
  };
  await w.director.onEvent({ type: 'message', turn });
  return turn;
}

test('G16 humanCut: pending turns are cut at the last human speech turn when a bot\'s speech follows it', () => {
  /** @param {string} kinds  h = human, b = persona bot, f = teacher-forced persona turn, x = not speech */
  const turns = (kinds) => /** @type {Turn[]} */ (/** @type {unknown} */ ([...kinds].map((k, i) => ({
    id: `t${i}`, seq: i + 1, text: k === 'x' ? '' : 'salut', media: [], isCommand: k === 'x', deleted: false,
    author: { id: `u${k}`, kind: k === 'h' ? 'human' : 'persona', personId: 'p', personaId: k === 'h' ? null : 'exemple' },
    ...(k === 'f' ? { teacherForced: true } : {}),
  }))));
  assert.equal(humanCut(turns('')), -1);
  assert.equal(humanCut(turns('h')), -1);
  assert.equal(humanCut(turns('hhh')), -1);
  assert.equal(humanCut(turns('b')), -1, 'a bot burst');
  assert.equal(humanCut(turns('bbh')), -1, 'the human closes the burst: one burst as before');
  assert.equal(humanCut(turns('hb')), 0);
  assert.equal(humanCut(turns('bhbhhhb')), 5, 'the nine-message case: cut after the human\'s last message');
  assert.equal(humanCut(turns('hbb')), 0);
  assert.equal(humanCut(turns('fb')), 0, 'a teacher-forced turn is the human himself');
  assert.equal(humanCut(turns('hxb')), 0);
  assert.equal(humanCut(turns('hbx')), 0);
});

test('G16: a bot\'s message landing during a human\'s burst no longer takes the burst — the human part is decided first, under his name', async () => {
  const w = makeWorld({ seed: 'g16-split' });
  const ask = await w.say('lea', 'vous avez des gifs de chats');
  await w.advance(MIN);
  const promise = await botSays(w, 'autre', "j'en ai un de raton laveur", { replyTo: ask });
  await w.advance(30 * S);
  const before = w.traces().length;
  await w.say('lea', 'ptdrr wtf');
  await w.advance(S);
  await w.say('lea', 'envoie');
  await w.advance(S);
  const show = await w.say('lea', 'montre');
  await w.advance(S);
  // another bot's message lands before Léa's burst settles
  const aside = await botSays(w, 'tiers', 'bon moi je vais manger');
  await w.advance(2 * MIN);
  const ticks = w.traces().slice(before).map((t) => /** @type {any} */ (t.data)).filter((t) => (t.burst ?? []).length > 0);
  const human = ticks.find((t) => t.burst.includes(show.id));
  assert.ok(human, 'a tick on the human\'s messages');
  assert.equal(human?.burst.includes(aside.id), false, 'the bot\'s message is not part of it');
  assert.equal(human?.author, 'lea');
  assert.deepEqual(human?.addr?.bots?.autre, { w: 0.9, why: 'followUp' }, 'the follow-up reaches the bot she was talking with');
  assert.equal(human?.addr?.bots?.tiers, undefined);
  const bot = ticks.find((t) => t.burst.includes(aside.id));
  assert.ok(bot, 'the bot\'s message gets its own tick');
  assert.deepEqual(bot?.burst, [aside.id]);
  assert.equal(bot?.author, 'tiers');
  // the bot she was talking with answers her follow-up
  const claim = w.claims().find((c) => c.personaId === 'autre' && c.anchorId === show.id);
  assert.ok(claim, 'a reply planned on the follow-up');
  assert.equal(claim?.cond, 'addressed');
  void promise;
});

// ───────────────────────────── GIF requests ─────────────────────────────

/** Every persona fires on anything (σ(5) → 0.97), with latencies long enough for the conversation to go on meanwhile. */
const slowEager = {
  model: makeModel({}, 5),
  allStats: (/** @type {any} */ s) => {
    s.latency.cold = quantiles(60_000, 80_000);
    s.latency.engaged = quantiles(60_000, 80_000);
    s.latency.addressed = quantiles(60_000, 80_000);
    s.latency.late.rate = 0;
  },
};

test('G16 GIF: a bot busy with another reply when GIFs are asked of the group draws on the request once it is free', async () => {
  const w = makeWorld({ ...slowEager, seed: 'g16-gif-busy', config: { turnTaking: { overlapAll: true, maxSpeakersPerTick: 3 } } });
  // the three bots are pinged: each has a reply under way that answers its ping (an addressed reply stays on its message)
  const ping = await w.say('alex', '@Camille (bot) @Alex (bot) @Sam (bot) vous êtes là ?', { mentions: [U.botExemple, U.botAutre, U.botTiers] });
  assert.ok(await w.until(() => w.director.claims.all().length === 3, MIN), 'three replies under way');
  const ask = await w.say('lea', 'envoyez moi vos meilleurs gifs');
  await w.advance(20 * S);
  const tick = w.traces().map((t) => /** @type {any} */ (t.data)).find((t) => (t.burst ?? []).includes(ask.id));
  assert.deepEqual(Object.values(tick.cands).map((c) => /** @type {any} */ (c).gate), ['busy', 'busy', 'busy'], 'everyone was busy when it was asked');
  assert.equal(w.claims().filter((c) => c.anchorId === ask.id).length, 0);
  await w.advance(170 * S);
  const pings = w.claims().filter((c) => c.anchorId === ping.id);
  assert.equal(pings.length, 3);
  assert.ok(pings.every((c) => c.state === 'sent' && !c.plan.ask), 'the pings were answered as planned');
  const onAsk = w.claims().filter((c) => c.anchorId === ask.id);
  assert.ok(onAsk.length >= 1, 'once free, bots draw on the request');
  assert.ok(onAsk.every((c) => c.plan.ask === 'gif' && c.plan.gifOk === true), 'in the form it asks for');
  assert.equal(new Set(onAsk.map((c) => c.personaId)).size, onAsk.length, 'one reply per bot');
  await w.advance(10 * MIN);
  assert.equal(w.claims().filter((c) => c.anchorId === ask.id).length, onAsk.length, 'the request closes: nothing more is planned on it');
});

test('G16 GIF: a reply moved onto the message that follows the request (« funny ones ») takes the request\'s form', async () => {
  const w = makeWorld({ ...slowEager, seed: 'g16-gif-run' });
  await w.say('lea', 'qqn a vu le match de hier soir ?');
  assert.ok(await w.until(() => w.director.claims.all().length > 0, MIN));
  const first = /** @type {import('../../src/types').Claim} */ (w.director.claims.all()[0]);
  await w.advance(5 * S);
  await w.say('lea', 'bon envoyez tous votre meilleur gif');
  await w.advance(3 * S);
  const next = await w.say('lea', 'drôle de préférence');
  await w.advance(4 * MIN);
  const stored = w.store.claims.get(first.id);
  assert.equal(stored?.state, 'sent');
  assert.equal(stored?.anchorId, next.id, 'moved onto the latest human message');
  assert.equal(stored?.plan.ask, 'gif', 'which goes on with the request made just before');
  assert.equal(stored?.plan.gifOk, true);
  assert.equal(w.claims().filter((c) => c.personaId === first.personaId && c.plan.ask === 'gif').length, 1, 'and no second GIF reply from it');
});

test('G16 GIF: « send it » to the bot that just promised one asks for it; the same words after an ordinary line ask for nothing', async () => {
  const w = makeWorld({ seed: 'g16-gif-follow' });
  const q = await w.say('lea', 'vous avez des trucs drôles à montrer');
  await w.advance(MIN);
  await botSays(w, 'autre', "j'en ai un de raton laveur qui mange", { replyTo: q });
  await w.advance(20 * S);
  const go = await w.say('lea', 'envoie');
  assert.ok(await w.until(() => w.claims().some((c) => c.anchorId === go.id), MIN), 'the bot she follows up with answers');
  const c = w.claims().find((x) => x.anchorId === go.id);
  assert.equal(c?.personaId, 'autre');
  assert.equal(c?.plan.ask, 'gif');
  assert.equal(c?.plan.gifOk, true);

  const w2 = makeWorld({ seed: 'g16-gif-follow-2' });
  const q2 = await w2.say('lea', "t'as vu le match hier");
  await w2.advance(MIN);
  await botSays(w2, 'autre', "ouais c'était nul", { replyTo: q2 });
  await w2.advance(20 * S);
  const go2 = await w2.say('lea', 'raconte');
  assert.ok(await w2.until(() => w2.claims().some((x) => x.anchorId === go2.id), MIN));
  assert.equal(w2.claims().find((x) => x.anchorId === go2.id)?.plan.ask, undefined, 'a follow-up, not a request for a GIF');

  // a request still open in the channel: « go on, send » to a bot that answered it in words is that request
  const w3 = makeWorld({ seed: 'g16-gif-follow-3' });
  const ask = await w3.say('lea', 'qqn a un gif de chat ?');
  await w3.advance(30 * S);
  await botSays(w3, 'tiers', 'mdr ok', { replyTo: ask });
  await w3.advance(20 * S);
  const go3 = await w3.say('lea', 'vas-y envoie');
  assert.ok(await w3.until(() => w3.claims().some((x) => x.anchorId === go3.id && x.personaId === 'tiers'), MIN));
  assert.equal(w3.claims().find((x) => x.anchorId === go3.id && x.personaId === 'tiers')?.plan.ask, 'gif');

  // « allez » after a bot's « attends » asks for nothing (no request open, nothing promised to show)
  const w4 = makeWorld({ seed: 'g16-gif-follow-4' });
  const q4 = await w4.say('lea', 'on lance une partie ?');
  await w4.advance(MIN);
  await botSays(w4, 'autre', 'attends je finis un truc', { replyTo: q4 });
  await w4.advance(20 * S);
  const go4 = await w4.say('lea', 'allez');
  assert.ok(await w4.until(() => w4.claims().some((x) => x.anchorId === go4.id), MIN));
  assert.equal(w4.claims().find((x) => x.anchorId === go4.id)?.plan.ask, undefined);
});

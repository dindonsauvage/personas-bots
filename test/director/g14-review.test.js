'use strict';
/**
 * G14 review (reports/g14/FIX14-review.md, replay of the live test of 2026-10-18 through sim/livereplay.js): cap pacing
 * (config turnTaking.caps.paceFrom, default 1 = off), a claim moved onto a GIF request takes the GIF form, a promised
 * GIF is never cut at the reply's part bound, « personne a un gif » is a request. SYNTHETIC world (fictional people
 * Camille, Alex, Sam, Léa; persona ids "exemple", "autre", "tiers"; invented lines).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeWorld, makeDecideKit, makeModel, stubComposer, U, S, MIN, CH } = require('./helpers');
const { quantiles } = require('../fixtures/synthetic');
const { askOf, analyzeTurn, compileLexicons } = require('../../src/core/scene');
const { GlobalConfigSchema } = require('../../src/data/schemas');

const HOUR = 3_600_000;

/** @param {ReturnType<typeof makeWorld>} w */
const firstClaim = (w) => /** @type {import('../../src/types').Claim} */ (w.director.claims.all()[0]);

// ───────────────────────────── caps pacing ─────────────────────────────

test('G14 review caps: paceFrom defaults to 1 — no pacing, today\'s behaviour', () => {
  assert.equal(GlobalConfigSchema.parse({ version: 2 }).turnTaking.caps.paceFrom, 1);
});

test('G14 review caps: decide scales the hazard by the pacing factor, the "answer when pinged" floor kept', () => {
  const k = makeDecideKit({ model: makeModel({}, -1) });
  const m = k.post('lea', '@Camille (bot) tu viens ce soir ?', { mentions: [U.botExemple] });
  const free = k.tick([m]);
  const paced = k.tick([m], { pace: () => 0.25 });
  const cands = /** @type {Record<string, any>} */ (paced.trace.cands);
  const ref = /** @type {Record<string, any>} */ (free.trace.cands);
  for (const p of ['autre', 'tiers']) {
    assert.ok(Math.abs(cands[p].h - ref[p].h * 0.25) < 1e-3, `${p}: ${cands[p].h} vs ${ref[p].h}`);
    assert.equal(cands[p].pace, 0.25);
  }
  assert.equal(ref.autre.pace, undefined, 'no pacing, no trace field');
  // the cap almost full: nobody chimes in unprompted, the pinged bot still answers at its floor (online, §8.4)
  const full = /** @type {Record<string, any>} */ (k.tick([m], { pace: () => 0 }).trace.cands);
  assert.equal(full.autre.h, 0);
  assert.equal(full.tiers.h, 0);
  assert.ok(full.exemple.h >= 0.6);
});

test('G14 review caps: the Director\'s pacing factor follows the fullest counter, 1 below paceFrom and by default', () => {
  const on = makeWorld({ seed: 'g14r-pace', config: { turnTaking: { caps: { personaPerHour: 100, channelPerHour: 4, serverPerHour: 100, paceFrom: 0.5 } } } });
  const off = makeWorld({ seed: 'g14r-pace', config: { turnTaking: { caps: { personaPerHour: 100, channelPerHour: 4, serverPerHour: 100 } } } });
  for (const w of [on, off]) w.store.counters.reserve([{ name: `channel:${CH}`, limit: 4, windowMs: HOUR }], w.clock.now(), 1);
  assert.equal(on.director.capPace('autre', CH, on.clock.now()), 1, 'u = 0.25 ≤ paceFrom');
  for (const w of [on, off]) w.store.counters.reserve([{ name: `channel:${CH}`, limit: 4, windowMs: HOUR }], w.clock.now(), 2);
  assert.equal(on.director.capPace('autre', CH, on.clock.now()), 0.5, 'u = 0.75: halfway from paceFrom to the cap');
  assert.equal(off.director.capPace('autre', CH, off.clock.now()), 1, 'default: no pacing');
  on.store.counters.reserve([{ name: `channel:${CH}`, limit: 4, windowMs: HOUR }], on.clock.now(), 1);
  assert.equal(on.director.capPace('autre', CH, on.clock.now()), 0);
});

test('G14 review caps: in a tick the paced bots carry the factor in the trace', async () => {
  const w = makeWorld({ seed: 'g14r-pace-tick', config: { turnTaking: { caps: { personaPerHour: 100, channelPerHour: 4, serverPerHour: 100, paceFrom: 0.5 } } } });
  w.store.counters.reserve([{ name: `channel:${CH}`, limit: 4, windowMs: HOUR }], w.clock.now(), 3);
  const m = await w.say('lea', 'qqn a vu le match de hier soir ?');
  await w.advance(30 * S);
  const t = w.traces().find((x) => x.data.burst?.includes(m.id));
  assert.ok(t, 'the tick ran');
  for (const p of ['exemple', 'autre', 'tiers']) assert.equal(/** @type {any} */ (t?.data.cands?.[p])?.pace, 0.5, p);
});

// ───────────────────────────── GIF requests and promises ─────────────────────────────

test('G14 review 3: « personne a un gif » / « qui a un gif » ask for a GIF; a sentence without the word does not', () => {
  const lex = compileLexicons();
  /** @param {string} text */
  const ask = (text) => askOf([analyzeTurn(/** @type {any} */ ({
    id: '1', channelId: CH, seq: 1, ts: 0, text, textRaw: text, author: { id: U.lea, kind: 'human', personId: 'lea', personaId: null },
    media: [], mentions: { userIds: [], roleIds: [], everyone: false }, replyTo: null, reactions: [], isCommand: false, deleted: false,
  }), lex)]);
  assert.equal(ask('personne a un gif ou quoi'), 'gif');
  assert.equal(ask('qui a un gif de chat qui tombe'), 'gif');
  assert.equal(ask('personne a vu mon message'), null);
  assert.equal(ask('le gif de tout à l\'heure était drôle'), null);
});

test('G14 review 3: a claim moved onto a GIF request (rule 3b) takes the GIF form, as a claim planned on it would', async () => {
  // replay of the live test: claims moved onto « send me your best GIFs » kept the plan of their old message
  const w = makeWorld({
    seed: 'g14r-gif-move', model: makeModel({}, 5),
    allStats: (s) => { s.latency.cold = quantiles(90_000, 120_000); s.latency.engaged = quantiles(90_000, 120_000); },
  });
  await w.say('lea', 'qqn a vu le match de hier soir ?');
  assert.ok(await w.until(() => w.director.claims.all().length > 0, MIN));
  const c = firstClaim(w);
  assert.notEqual(c.plan.gifOk, true);
  await w.advance(10 * S);
  const gif = await w.say('lea', 'envoyez moi vos meilleurs gifs');
  await w.advance(4 * MIN);
  const stored = w.store.claims.get(c.id);
  assert.equal(stored?.anchorId, gif.id);
  assert.equal(stored?.plan.ask, 'gif');
  assert.equal(stored?.plan.gifOk, true);
});

test('G14 review 3: a GIF request in one burst with a bot\'s ping to another bot is still meant for every bot', async () => {
  // replay of the live test: in a hot channel the human's request and a bot's message to another bot share a burst
  const w = makeWorld({ seed: 'g14r-gif-mixed', model: makeModel({}, 5), config: { turnTaking: { overlapAll: true, maxSpeakersPerTick: 3 } } });
  const line = '@Sam (bot) et toi tu en dis quoi';
  /** @type {import('../../src/types').Turn} */
  const fromBot = {
    id: w.nextId(), channelId: CH, parentId: null, guildId: '900000000000000001', seq: 0, ts: w.clock.now(), editedTs: null, deleted: false,
    author: { id: U.botAutre, kind: 'persona', personId: 'alex', personaId: 'autre' }, textRaw: line, text: line,
    replyTo: null, mentions: { userIds: [U.botTiers], roleIds: [], everyone: false }, media: [], reactions: [], isCommand: false, nonce: null,
  };
  await w.director.onEvent({ type: 'message', turn: fromBot });
  const ask = await w.say('lea', 'personne a un gif ou quoi');
  await w.advance(30 * S);
  const t = w.traces().find((x) => x.data.burst?.includes(ask.id));
  assert.ok(t?.data.burst.includes(fromBot.id), 'one burst');
  const planned = w.claims().filter((c) => t?.data.claims.includes(c.id));
  assert.ok(planned.length >= 2);
  for (const c of planned) assert.equal(c.plan.ask, 'gif', c.personaId);
});

test('G14 review 3: a promised GIF is never cut at the reply\'s part bound — the last words go instead', async () => {
  const GIF = 'https://tenor.com/view/exemple-gif-123';
  const composer = stubComposer({
    // as many text parts as the shape tolerates (plan.parts + 1), then the GIF keepGifPromise added
    result: (claim) => /** @type {any} */ ({
      kind: 'speak', candidateScore: 1, meta: { gifPromise: true, calls: 1 },
      parts: [...Array.from({ length: Math.min(4, claim.plan.parts + 1) }, (_, i) => `attends j'ai le gif ${i}`), GIF]
        .map((text) => ({ text, mentionIds: [], replyTo: null, typingMs: 0, gapMs: 0 })),
    }),
  });
  const w = makeWorld({
    seed: 'g14r-gif-cut', composer,
    allStats: (s) => { const four = [0, 0, 0, 1]; s.partsByBucket = { XS: four, S: four, M: four, L: four, XL: four }; },
  });
  await w.repeatUntil(() => w.say('alex', '@Camille (bot) envoie ton meilleur gif', { mentions: [U.botExemple] }), () => w.sent.length > 0);
  await w.advance(3 * MIN);
  const c = w.claims().find((x) => x.personaId === 'exemple' && x.sentIds.length > 0);
  assert.equal(c?.plan.parts, 4);
  const mine = w.sent.filter((s) => c?.sentIds.includes(s.id));
  assert.equal(mine.length, 4, 'at most 4 messages');
  assert.equal(/** @type {any} */ (mine.at(-1))?.m.content, GIF, 'the promised GIF is sent');
});

'use strict';
/**
 * CI scenarios of SPEC §22.1 owned by WP10 (1–9, 13–15), run on the real Director with a VirtualClock, a seeded rng,
 * the in-memory store, the stub LLM provider, a stub composer and a fake transport. Synthetic data only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeWorld, makeModel, stubComposer, U, CH, S, MIN } = require('./helpers');
const { sampleQ } = require('../../src/core/timing');

const HOUR = 3_600_000;

/** @param {ReturnType<typeof makeWorld>} w @param {string} msgId @returns {any} */
const tickOf = (w, msgId) => w.traces().find((t) => t.data.burst.includes(msgId))?.data;

test('scenario 1: a 4-message burst in 12 s gives exactly one tick', async () => {
  const w = makeWorld();
  /** @type {string[]} */
  const ids = [];
  const lines = ['bon', 'vous avez vu', 'le nouveau trailer', 'il est dingue'];
  for (let i = 0; i < lines.length; i++) {
    ids.push((await w.say('alex', lines[i])).id);
    if (i < lines.length - 1) await w.advance(4 * S);
  }
  const lastAt = w.clock.now();
  await w.advance(2 * MIN);
  const ticks = w.traces().filter((t) => t.data.burst.some((/** @type {string} */ id) => ids.includes(id)));
  assert.equal(ticks.length, 1);
  assert.deepEqual(ticks[0].data.burst, ids);
  // one settle delay (defaultMs, unknown author) after the last message
  assert.equal(ticks[0].ts, lastAt + w.global.turnTaking.settle.defaultMs);
});

test('scenario 2: a ping to a bot with the twin AWAY gets one reply, latency ≥ addressed p10', async () => {
  const w = makeWorld();
  const ping = await w.repeatUntil(() => w.say('alex', '@Camille (bot) tu fais quoi ce soir ?', { mentions: [U.botExemple] }), () => w.sent.length > 0);
  await w.advance(5 * MIN);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].personaId, 'exemple');
  const stats = /** @type {any} */ (w.runtimes.find((r) => r.id === 'exemple')).stats;
  const p10 = sampleQ(stats.latency.addressed, 0.1);
  assert.ok(w.sent[0].ts - ping.ts >= p10, `latence ${w.sent[0].ts - ping.ts} < p10 ${p10}`);
  const tick = tickOf(w, ping.id);
  assert.equal(tick.cands.exemple.twin, 'AWAY');
  assert.equal(tick.cands.exemple.cond, 'addressed');
  assert.equal(tick.claims.length, 1);
  const claim = w.store.claims.get(tick.claims[0]);
  assert.equal(claim?.state, 'sent');
  assert.equal(claim?.sentIds.length, 1);
  // the text lives in outputs (anti-repeat), never in the stored claim
  assert.equal(w.store.outputs.recent('exemple').length, 1);
  assert.ok(!JSON.stringify(claim).includes('ouais grave'));
});

test('scenario 3: a plain name with the twin HERE leaves the bot at h ≤ 0.03', async () => {
  // with the twin away, the same vocative reaches the bot (0.7) and gives it a real chance
  const away = makeWorld();
  const m1 = await away.say('lea', "camille, t'en penses quoi du trailer ?");
  await away.advance(MIN);
  const tAway = tickOf(away, m1.id);
  assert.equal(tAway.cands.exemple.twin, 'AWAY');
  assert.ok(tAway.cands.exemple.h > 0.3, `h AWAY = ${tAway.cands.exemple.h}`);

  const here = makeWorld();
  await here.say('camille', 'je suis là moi');
  await here.advance(MIN);
  const m2 = await here.say('lea', "camille, t'en penses quoi du trailer ?");
  await here.advance(MIN);
  const tHere = tickOf(here, m2.id);
  assert.equal(tHere.cands.exemple.twin, 'HERE');
  assert.equal(tHere.addr.bots.exemple, undefined, 'the name goes to the human, the bot gets 0');
  assert.ok(tHere.cands.exemple.h <= 0.03, `h HERE = ${tHere.cands.exemple.h}`);
});

test('scenario 4: bot↔bot replies stop at maxChain (ρ = γ = 1, no ping-pong damping: only the hard cap is left)', async () => {
  /** @type {Record<string, string>} */
  const next = { exemple: U.botAutre, autre: U.botTiers, tiers: U.botExemple };
  let reachedCap = 0;
  for (const seed of ['s4-a', 's4-b', 's4-c', 's4-d', 's4-e']) {
    const composer = stubComposer({ partsFor: (claim) => [{ text: 'et toi tu en dis quoi', mentionIds: [next[claim.personaId]] }] });
    const w = makeWorld({ seed, composer, config: { turnTaking: { botChain: { rho: 1, gamma: 1, pingPongFactor: 1 } } } });
    await w.say('lea', '@Camille (bot) lance le débat', { mentions: [U.botExemple] });
    await w.advance(30 * MIN);
    const maxChain = w.global.turnTaking.botChain.maxChain;
    assert.ok(w.sent.length <= maxChain, `${seed} : ${w.sent.length} messages de bots d'affilée`);
    if (w.sent.length === maxChain) {
      reachedCap++;
      const last = w.traces().at(-1)?.data;
      assert.equal(last.reason, 'chain-cap');
      assert.equal(last.k, maxChain);
    }
  }
  // each step fires with h = 0.97: most runs reach the cap, which then stops them
  assert.ok(reachedCap >= 3, `seulement ${reachedCap} chaînes ont atteint maxChain`);
});

test('scenario 5: anchor deleted during typing → cancelled, typing stops', async () => {
  const long = 'une réponse vraiment longue à taper, histoire que le bot reste en train d’écrire pendant une bonne vingtaine de secondes';
  const w = makeWorld({ composer: stubComposer({ parts: [long] }) });
  const ping = await w.repeatUntil(() => w.say('alex', '@Camille (bot) raconte un truc', { mentions: [U.botExemple] }), () => w.typing.length >= 1);
  const claim = /** @type {any} */ (w.director.claims.activeFor('exemple'));
  assert.equal(claim?.state, 'typing');
  const typed = w.typing.length;
  await w.director.onEvent({ type: 'delete', channelId: CH, id: ping.id });
  await w.advance(5 * MIN);
  assert.equal(w.typing.length, typed, 'no typing after the cancel');
  assert.equal(w.sent.length, 0);
  const stored = w.store.claims.get(claim.id);
  assert.equal(stored?.state, 'cancelled');
  assert.equal(stored?.reason, 'anchor-deleted');
  assert.equal(w.store.counters.count('persona:exemple', HOUR, w.clock.now()), 0, 'caps released');
  // a human's message was deleted, not a bot's: nobody is muted
  assert.equal(w.store.mutes.isMuted({ personaId: 'exemple', channelId: CH }, w.clock.now()), null);
});

test('scenario 6: a new turn addressing p during compose → exactly one regeneration', async () => {
  const composer = stubComposer({ delayMs: 5 * S });
  const w = makeWorld({ composer });
  await w.repeatUntil(() => w.say('alex', '@Camille (bot) t’as vu ça ?', { mentions: [U.botExemple] }), () => composer.calls.length === 1);
  await w.advance(2 * S);
  const second = await w.say('lea', '@Camille (bot) réponds-moi aussi', { mentions: [U.botExemple] });
  await w.advance(5 * MIN);
  assert.equal(composer.calls.length, 2);
  assert.equal(composer.calls[1].regen, 1);
  assert.equal(composer.calls[1].anchorId, second.id, 're-anchored on the new turn');
  assert.equal(w.sent.filter((s) => s.personaId === 'exemple').length, 1);
  // the second turn's own tick found the persona busy
  assert.equal(tickOf(w, second.id).cands.exemple.gate, 'busy');
});

test('scenario 7: the twin posts after planning → twin-answered', async () => {
  const w = makeWorld({ model: makeModel({ addr: 20 }), composer: stubComposer({ delayMs: 3 * S }) });
  // a vocative name with the twin away reaches the bot at 0.7: addressed, but not explicitly bot-addressed
  const m = await w.repeatUntil(() => w.say('lea', 'camille, ton avis sur le trailer ?'), () => w.director.claims.activeFor('exemple') !== null);
  const claim = /** @type {any} */ (w.director.claims.activeFor('exemple'));
  assert.equal(tickOf(w, m.id).addr.bots.exemple.why, 'name');
  await w.say('camille', 'il est pas fou franchement');
  await w.advance(5 * MIN);
  const stored = w.store.claims.get(claim.id);
  assert.equal(stored?.state, 'cancelled');
  assert.equal(stored?.reason, 'twin-answered');
  assert.equal(w.sent.filter((s) => s.personaId === 'exemple').length, 0);
});

test('scenario 8: a 429 storm opens the breaker → silence, no fallback', async () => {
  const w = makeWorld({
    config: { safety: { moderateIncoming: false } },
    stub: { script: Array.from({ length: 50 }, () => ({ error: { status: 429 } })) },
    composerWithLlm: (llm) => stubComposer({ llm }),
  });
  const llm = /** @type {import('../../src/llm/client').LlmClient} */ (w.llm);
  // every compose hits 429 (retried 3 times); the breaker opens after 5 failed attempts in a row
  await w.repeatUntil(() => w.say('alex', '@Camille (bot) t’es là ?', { mentions: [U.botExemple] }), () => llm.breakerOpen());
  const next = await w.say('alex', '@Camille (bot) bon…', { mentions: [U.botExemple] });
  await w.advance(10 * S);
  const t = tickOf(w, next.id);
  for (const p of ['exemple', 'autre', 'tiers']) assert.equal(t.cands[p].gate, 'breaker');
  assert.deepEqual(t.claims, [], 'no LLM claim is planned while the breaker is open');
  await w.advance(5 * MIN);
  assert.equal(w.sent.length, 0, 'nothing sent');
  assert.equal(w.reactions.length, 0, 'no reaction or GIF as a fallback');
  const claims = w.claims();
  assert.ok(claims.length >= 2);
  assert.ok(claims.every((c) => c.state === 'failed' && c.reason === 'llm'));
});

test('scenario 9: a distress message → 30 min of silence, no reactions', async () => {
  const w = makeWorld({
    stub: { moderationRules: [{ pattern: /envie de mourir/i, category: 'selfharm', score: 0.92 }] },
    allStats: (s) => { s.reactions.perSeen = 1; },
  });
  const m = await w.say('lea', "j'ai envie de mourir ce soir");
  await w.advance(MIN);
  assert.equal(tickOf(w, m.id).reason, 'distress');
  assert.ok(w.store.mutes.until(`distress|channel:${CH}`, w.clock.now()) !== null);
  await w.advance(4 * MIN);
  const ping = await w.say('alex', '@Camille (bot) ça va toi ?', { mentions: [U.botExemple] });
  await w.advance(10 * MIN);
  assert.equal(tickOf(w, ping.id).reason, 'distress');
  assert.equal(w.sent.length, 0);
  assert.equal(w.reactions.length, 0);
  await w.advance(16 * MIN);
  // 30 min later the channel talks again
  const later = await w.repeatUntil(() => w.say('alex', '@Camille (bot) et là ?', { mentions: [U.botExemple] }), () => w.sent.length > 0);
  assert.notEqual(tickOf(w, later.id).reason, 'distress');
  assert.equal(w.sent.filter((s) => s.personaId === 'exemple').length, 1);
});

test('scenario 13: the kill phrase mutes every bot in the channel', async () => {
  const w = makeWorld({ composer: stubComposer({ delayMs: 20 * S }) });
  await w.repeatUntil(() => w.say('alex', '@Camille (bot) dis un truc', { mentions: [U.botExemple] }), () => w.director.claims.activeFor('exemple') !== null);
  const claim = /** @type {any} */ (w.director.claims.activeFor('exemple'));
  const killedAt = w.clock.now();
  await w.say('lea', 'Les bots, taisez-vous !');
  assert.equal(w.store.claims.get(claim.id)?.reason, 'kill');
  const mute = w.store.mutes.isMuted({ channelId: CH }, w.clock.now());
  assert.equal(mute?.scope, `channel:${CH}`);
  assert.equal(mute?.until, killedAt + 60 * MIN);
  await w.advance(10 * MIN);
  const ping = await w.say('alex', '@Camille (bot) allez réponds', { mentions: [U.botExemple] });
  await w.advance(5 * MIN);
  assert.equal(tickOf(w, ping.id).reason, 'muted');
  assert.equal(w.sent.length, 0);
  await w.advance(50 * MIN);
  // the mute is over
  await w.repeatUntil(() => w.say('alex', '@Camille (bot) et maintenant ?', { mentions: [U.botExemple] }), () => w.sent.length > 0);
  assert.equal(w.sent.length, 1);
});

test('scenario 14: a restart mid-claim drops the claim (a sent part keeps its cap unit)', async () => {
  const a = makeWorld({ composer: stubComposer({ parts: ['première partie', 'et la deuxième partie un peu plus longue'] }) });
  await a.repeatUntil(() => a.say('alex', '@Camille (bot) raconte', { mentions: [U.botExemple] }), () => a.sent.length === 1);
  const claim = /** @type {any} */ (a.director.claims.activeFor('exemple'));
  assert.equal(claim.parts.length, 2);
  // G14: the hourly caps count replies: the claim of two parts holds one unit
  assert.equal(a.store.counters.count('persona:exemple', HOUR, a.clock.now()), 1, 'one reply held');
  // crash: process A is gone (its clock never moves again); B boots on the same store
  const b = makeWorld({ store: a.store, start: a.clock.now() + 30 * S, idBase: 1 });
  await b.director.start();
  const stored = b.store.claims.get(claim.id);
  assert.equal(stored?.state, 'cancelled');
  assert.equal(stored?.reason, 'restart');
  assert.equal(b.store.counters.count('persona:exemple', HOUR, b.clock.now()), 1, 'the reply that posted keeps its unit');
  await b.advance(5 * MIN);
  assert.equal(b.sent.length, 0);
  assert.equal(b.director.claims.activeFor('exemple'), null);
  await b.director.stop();
});

test('scenario 15: budget at 100 % → addressed only', async () => {
  const w = makeWorld({ spentToday: 1.5, composerWithLlm: (llm) => stubComposer({ llm }) });
  assert.equal(w.llm?.budget().level, 2);
  const open = await w.say('lea', 'qqn chaud pour une game ?');
  await w.advance(2 * MIN);
  const t1 = tickOf(w, open.id);
  for (const p of ['exemple', 'autre', 'tiers']) assert.equal(t1.cands[p].gate, 'budget');
  const ping = await w.repeatUntil(() => w.say('lea', '@Camille (bot) toi t’es chaud ?', { mentions: [U.botExemple] }), () => w.sent.length > 0);
  await w.advance(5 * MIN);
  const t2 = tickOf(w, ping.id);
  assert.equal(t2.cands.exemple.gate, null);
  assert.equal(t2.cands.autre.gate, 'budget');
  assert.equal(t2.cands.tiers.gate, 'budget');
  // the addressed reply went through the gateway at priority 0, which level 2 still lets through
  assert.deepEqual(w.sent.map((s) => s.personaId), ['exemple']);
  assert.ok(w.stub.calls.some((c) => c.kind === 'chat'));
});

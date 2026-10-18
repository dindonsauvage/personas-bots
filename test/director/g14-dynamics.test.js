'use strict';
/**
 * G14 (live test of 2026-10-18 on a test server, reconstructed in reports/g14/FIX14A.md): conversation dynamics.
 * SYNTHETIC world (fictional people Camille, Alex, Sam, Léa; persona ids "exemple", "autre", "tiers"; invented lines).
 * 1. stale replies: a reply whose conversation moved on (2 newer human messages, a change of subject) is dropped and the
 *    persona draws again on the newer turns; in a hot channel a bot in the conversation answers within 45 s;
 * 2. bot↔bot chains: a reply to a bot message is dropped once a human writes; a bot message that answered something
 *    older than the humans' latest message is answered by no bot;
 * 3. addressed bots answer THAT message (no move onto a bot's message), the floor holds with the twin HERE in an active
 *    channel and no late answer is scheduled there; a GIF request draws the GIF form;
 * 4. config turnTaking.twin.cancelOnTwinAnswer;
 * 5. the hourly caps count replies (claims), not their messages.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeWorld, makeDecideKit, makeModel, stubComposer, U, S, MIN, CH } = require('./helpers');
const { quantiles } = require('../fixtures/synthetic');
const { buildScene, askOf, analyzeTurn } = require('../../src/core/scene');
const { HOT_MAX_LATENCY_MS, fallbackPlan } = require('../../src/core/turnTaking');
const { changesSubject, contentStems, anchorContext } = require('../../src/core/topic');

/** @typedef {import('../../src/types').Turn} Turn */

/** Every persona fires on anything (σ(5) → 0.97), cold and engaged latencies 90–120 s (time for the conversation to move). */
const slowEager = {
  model: makeModel({}, 5),
  allStats: (/** @type {any} */ s) => {
    s.latency.cold = quantiles(90_000, 120_000);
    s.latency.engaged = quantiles(90_000, 120_000);
  },
};

/** @param {ReturnType<typeof makeWorld>} w */
const firstClaim = (w) => /** @type {import('../../src/types').Claim} */ (w.director.claims.all()[0]);

// ───────────────────────────── 1. stale replies ─────────────────────────────

test('G14 1: two newer human messages before composing → the reply moves onto the latest of them (moved-on), never composed on the old one', async () => {
  // G14 review: at S0 the claim is moved onto the latest human message (the persona had drawn its turn), not dropped
  const w = makeWorld({ ...slowEager, seed: 'g14-moved' });
  const q = await w.say('lea', 'qqn a vu le match de hier soir ?');
  assert.ok(await w.until(() => w.director.claims.all().length > 0, MIN));
  const c = firstClaim(w);
  assert.equal(c.anchorId, q.id);
  const sendAt = c.sendAt;
  await w.advance(10 * S);
  await w.say('lea', 'bon sinon je repeins ma cuisine en vert');
  await w.advance(10 * S);
  const b = await w.say('lea', 'il me faut trois pots de peinture');
  await w.advance(4 * MIN);
  const stored = w.store.claims.get(c.id);
  assert.equal(stored?.state, 'sent');
  assert.equal(stored?.anchorId, b.id, 'it answers the latest human message');
  assert.equal(stored?.cond, c.cond, 'not addressed by it: its condition and latency stay');
  assert.equal(stored?.sendAt, sendAt);
  const calls = w.composer.calls.filter((x) => x.claimId === c.id);
  assert.deepEqual(calls.map((x) => x.anchorId), [b.id], 'one composition, on the latest message');
  // nothing of that persona was sent about the old question
  assert.equal(w.claims().filter((x) => x.personaId === c.personaId && x.anchorId === q.id && x.sentIds.length > 0).length, 0);
});

test('G14 1: moved on, but every newer human message is meant for someone else → dropped (moved-on), the persona draws again', async () => {
  const w = makeWorld({ ...slowEager, seed: 'g14-moved-other' });
  const q = await w.say('lea', 'qqn a vu le match de hier soir ?');
  assert.ok(await w.until(() => w.director.claims.all().length > 0, MIN));
  const c = firstClaim(w);
  // pings to another persona's bot (explicitly someone else's message)
  const other = c.personaId === 'autre' ? { id: 'tiers', bot: U.botTiers, label: '@Sam (bot)' } : { id: 'autre', bot: U.botAutre, label: '@Alex (bot)' };
  await w.advance(10 * S);
  const a = await w.say('lea', `${other.label} tu repeins ta cuisine en vert ?`, { mentions: [other.bot] });
  await w.advance(10 * S);
  const b = await w.say('lea', `${other.label} il te faut combien de pots de peinture`, { mentions: [other.bot] });
  await w.advance(4 * MIN);
  const stored = w.store.claims.get(c.id);
  assert.equal(stored?.state, 'cancelled');
  assert.equal(stored?.reason, 'moved-on');
  assert.equal(w.composer.calls.filter((x) => x.claimId === c.id).length, 0, 'dropped before composing: no LLM call');
  // the fresh tick: only that persona draws again, on the newer (already decided) turns
  const fresh = w.traces().filter((t) => t.data.burst.includes(b.id) && t.data.cands?.[c.personaId]?.gate === null);
  assert.ok(fresh.length >= 1, 'a fresh draw on the newer turns');
  assert.ok(fresh.at(-1)?.data.burst.includes(a.id));
  assert.equal(w.claims().filter((x) => x.personaId === c.personaId && x.anchorId === q.id && x.sentIds.length > 0).length, 0);
});

test('G14 1: one newer human message that changes the subject → moved onto it (topic); one on the same subject → sent on the anchor', async () => {
  const w = makeWorld({ ...slowEager, seed: 'g14-topic' });
  const q = await w.say('lea', 'qqn a vu le match de hier soir ?');
  assert.ok(await w.until(() => w.director.claims.all().length > 0, MIN));
  const c = firstClaim(w);
  await w.advance(10 * S);
  const t = await w.say('lea', 'bon sinon je repeins ma cuisine en vert ce weekend');
  await w.advance(4 * MIN);
  assert.equal(w.store.claims.get(c.id)?.anchorId, t.id);
  assert.notEqual(w.store.claims.get(c.id)?.anchorId, q.id);
  assert.deepEqual(w.composer.calls.filter((x) => x.claimId === c.id).map((x) => x.anchorId), [t.id]);

  const v = makeWorld({ ...slowEager, seed: 'g14-topic' });
  await v.say('lea', 'qqn a vu le match de hier soir ?');
  assert.ok(await v.until(() => v.director.claims.all().length > 0, MIN));
  const d = firstClaim(v);
  await v.advance(10 * S);
  await v.say('lea', 'le match était vraiment nul');
  await v.advance(4 * MIN);
  assert.equal(v.store.claims.get(d.id)?.state, 'sent', 'same subject, a single message: the reply goes');
});

test('G14 1: composed while the conversation moved → composed again once on the fresh context (the latest human message)', async () => {
  // latencies of 20–30 s: the claim is young enough to be composed again (timing.regenMaxAgeMs 90 s)
  const w = makeWorld({
    model: makeModel({}, 5), seed: 'g14-s1', composer: stubComposer({ delayMs: 20 * S }),
    allStats: (s) => { s.latency.cold = quantiles(20_000, 30_000); s.latency.engaged = quantiles(20_000, 30_000); },
  });
  const q = await w.say('lea', 'qqn a vu le match de hier soir ?');
  assert.ok(await w.until(() => w.director.claims.all().some((c) => c.state === 'composing'), 3 * MIN));
  const c = /** @type {import('../../src/types').Claim} */ (w.director.claims.all().find((x) => x.state === 'composing'));
  await w.say('lea', 'au fait vous avez des nouvelles du déménagement de sam');
  const last = await w.say('lea', 'il part toujours à lyon');
  await w.advance(4 * MIN);
  const stored = w.store.claims.get(c.id);
  assert.equal(stored?.regen, 1, 'one more composition (A8.4 budget)');
  assert.equal(stored?.anchorId, last.id, 'it answers the latest human message, not the old question');
  assert.notEqual(stored?.anchorId, q.id);
  assert.equal(w.composer.calls.filter((x) => x.claimId === c.id).length, 2);
});

test('G14 1: composed while the conversation moved, no persona call left → dropped, no new draw (a hot channel cannot loop)', async () => {
  const composer = stubComposer({
    delayMs: 20 * S,
    // a composition that already spent the claim's 2 persona calls (its own regeneration)
    result: () => /** @type {any} */ ({ kind: 'speak', parts: [{ text: 'ouais', mentionIds: [], replyTo: null, typingMs: 0, gapMs: 0 }], candidateScore: 1, meta: { calls: 2 } }),
  });
  const w = makeWorld({ ...slowEager, seed: 'g14-s1b', composer });
  await w.say('lea', 'qqn a vu le match de hier soir ?');
  assert.ok(await w.until(() => w.director.claims.all().some((c) => c.state === 'composing'), 3 * MIN));
  const c = /** @type {import('../../src/types').Claim} */ (w.director.claims.all().find((x) => x.state === 'composing'));
  await w.say('lea', 'au fait vous avez des nouvelles du déménagement de sam');
  await w.say('lea', 'il part toujours à lyon');
  await w.advance(30 * S);
  const stored = w.store.claims.get(c.id);
  assert.equal(stored?.state, 'cancelled');
  assert.equal(stored?.reason, 'moved-on');
  assert.equal(stored?.sentIds.length, 0);
});

test('G14 1: a bot addressed by a human answers THAT message even when the conversation goes on (no moved-on)', async () => {
  const w = makeWorld({ seed: 'g14-addr', allStats: (s) => { s.latency.addressed = quantiles(60_000, 90_000); } });
  const ping = await w.repeatUntil(() => w.say('alex', '@Camille (bot) tu viens à la soirée samedi ?', { mentions: [U.botExemple] }),
    () => w.director.claims.activeFor('exemple') !== null);
  const c = /** @type {import('../../src/types').Claim} */ (w.director.claims.activeFor('exemple'));
  await w.advance(5 * S);
  await w.say('lea', 'moi je regarde un documentaire sur les pieuvres');
  await w.say('lea', 'elles ont trois coeurs en vrai');
  await w.advance(4 * MIN);
  const stored = w.store.claims.get(c.id);
  assert.equal(stored?.state, 'sent');
  assert.equal(stored?.anchorId, ping.id);
});

test('G14 1: in a hot channel a bot in the conversation answers within 45 s (engaged / addressed quantiles, capped)', () => {
  const k = makeDecideKit({ model: makeModel({}, 5), stats: { exemple: (s) => { s.latency.engaged = quantiles(60_000, 280_000); s.latency.cold = quantiles(60_000, 280_000); } } });
  const t = k.post('lea', 'et du coup vous jouez à quoi ce soir');
  const engaged = { twinState: () => /** @type {const} */ ('AWAY'), engaged: (/** @type {string} */ p) => p === 'exemple', status: () => /** @type {const} */ ('online'), spokeInOtherChannelWithin: () => false };
  const hot = k.tick([t], { presence: engaged, channelState: { hot: true } });
  const cold = k.tick([t], { presence: engaged, channelState: { hot: false } });
  assert.equal(hot.trace.cands?.exemple.cond, 'engaged');
  assert.ok(/** @type {number} */ (hot.trace.cands?.exemple.L) <= HOT_MAX_LATENCY_MS, 'capped in a hot channel');
  assert.ok(/** @type {number} */ (cold.trace.cands?.exemple.L) > HOT_MAX_LATENCY_MS, 'its own (long) latency otherwise');
  assert.equal(hot.trace.hot, true);
  // a cold bot (not in the conversation) keeps its cold latency, even in a hot channel
  const kc = makeDecideKit({ model: makeModel({}, 5), stats: { autre: (s) => { s.latency.cold = quantiles(60_000, 280_000); } } });
  const tc = kc.post('lea', 'et du coup vous jouez à quoi ce soir');
  const hc = kc.tick([tc], { presence: engaged, channelState: { hot: true } });
  assert.equal(hc.trace.cands?.autre.cond, 'cold');
  assert.ok(/** @type {number} */ (hc.trace.cands?.autre.L) >= 60_000);
});

test('G14 1: the Director sees a hot / active channel from the transcript', async () => {
  const w = makeWorld({ seed: 'g14-hot', model: makeModel({}, -50) });
  await w.say('lea', 'premier message');
  let st = w.director.channelState(CH, w.clock.now());
  assert.equal(st.hot, false);
  assert.equal(st.active, false);
  await w.advance(10 * S);
  await w.say('alex', 'deuxième message');
  await w.advance(10 * S);
  await w.say('lea', 'troisième message');
  st = w.director.channelState(CH, w.clock.now());
  assert.equal(st.active, true, '3 messages within 5 min');
  assert.equal(st.hot, false);
  await w.advance(10 * S);
  await w.say('sam', 'quatrième message');
  st = w.director.channelState(CH, w.clock.now());
  assert.equal(st.hot, true, '4 messages within 2 min');
  await w.advance(10 * MIN);
  st = w.director.channelState(CH, w.clock.now());
  assert.equal(st.hot, false);
  assert.equal(st.active, false);
});

test('G14 1: topic — content words, change of subject, replies to the anchor continue it', () => {
  const k = makeDecideKit();
  const a = k.post('lea', 'qui pour une partie de belote ce soir ?');
  const same = k.post('alex', 'moi je veux bien une belote');
  const other = k.post('alex', 'vous avez vu le prix des billets de train');
  const reply = k.post('alex', 'vous avez vu le prix des billets de train', { replyTo: a.id });
  const short = k.post('alex', 'MINECRAFT');
  const ref = anchorContext(a, k.tr.turns());
  const o = { thread: new Set([a.id]), lookup: (/** @type {string} */ id) => k.tr.get(id) };
  assert.equal(changesSubject(same, ref, o), false);
  assert.equal(changesSubject(other, ref, o), true);
  assert.equal(changesSubject(reply, ref, o), false, 'a reply to the anchor goes on with it');
  assert.equal(changesSubject(short, ref, o), false, 'one word is too little to judge');
  // function words, laughs and names are no content; stems compare « rentré » and « rentres »
  assert.deepEqual([...contentStems(k.post('lea', 'mdr camille elle est rentrée'), { names: new Set(['camille']) })], ['rentr']);
});

// ───────────────────────────── 2. bot↔bot chains ─────────────────────────────

test('G14 2: a reply planned on a bot message moves onto the human message as soon as a human writes (human-spoke)', async () => {
  const composer = stubComposer({
    partsFor: (claim) => (claim.personaId === 'exemple' ? [{ text: '@Alex (bot) et toi t’en penses quoi', mentionIds: [U.botAutre] }] : [{ text: 'bof' }]),
  });
  const w = makeWorld({
    seed: 'g14-chain', composer,
    config: { turnTaking: { botChain: { rho: 1, gamma: 1, pingPongFactor: 1 } } },
    stats: { autre: (s) => { s.latency.addressed = quantiles(60_000, 90_000); } },
  });
  await w.repeatUntil(() => w.say('lea', '@Camille (bot) lance un sujet', { mentions: [U.botExemple] }), () => w.director.claims.activeFor('autre') !== null);
  const c = /** @type {import('../../src/types').Claim} */ (w.director.claims.activeFor('autre'));
  const anchor = w.director.transcripts.get(CH).get(/** @type {string} */ (c.anchorId));
  assert.equal(anchor?.author.personaId, 'exemple', 'planned on the bot message');
  await w.advance(5 * S);
  const h = await w.say('lea', 'bon on change de sujet, qui a faim');
  await w.advance(3 * MIN);
  const stored = w.store.claims.get(c.id);
  assert.equal(stored?.anchorId, h.id, 'the human\'s latest message wins (G14 review: moved at S0, not dropped)');
  assert.equal(stored?.state, 'sent');
  assert.deepEqual(w.composer.calls.filter((x) => x.claimId === c.id).map((x) => x.anchorId), [h.id], 'never composed for the bot message');
});

/** G14 review: a bot message from another persona's bot that pings persona p (synthetic). @param {ReturnType<typeof makeWorld>} w @param {string} p @param {string} text */
function botPing(w, p, text) {
  const bots = /** @type {Record<string, [string, string, string]>} */ ({ exemple: [U.botExemple, 'Camille', 'camille'], autre: [U.botAutre, 'Alex', 'alex'], tiers: [U.botTiers, 'Sam', 'sam'] });
  const from = p === 'autre' ? 'tiers' : 'autre';
  const line = `@${bots[p][1]} (bot) ${text}`;
  /** @type {Turn} */
  const turn = {
    id: w.nextId(), channelId: CH, parentId: null, guildId: '900000000000000001', seq: 0, ts: w.clock.now(), editedTs: null, deleted: false,
    author: { id: bots[from][0], kind: 'persona', personId: bots[from][2], personaId: from }, textRaw: line, text: line,
    replyTo: null, mentions: { userIds: [bots[p][0]], roleIds: [], everyone: false }, media: [], reactions: [], isCommand: false, nonce: null,
  };
  return turn;
}

test('G14 review 2: a bot message re-addressing p that a human message followed does not take the claim — the human\'s does', async () => {
  // replay of the live test: a claim moved at S0 onto a bot's ping (rule 2) after which the human had already written
  // answered that bot, on the topic the human had left
  const w = makeWorld({ ...slowEager, seed: 'g14r-over', composer: stubComposer({ partsFor: () => [{ text: 'bof' }] }),
    config: { turnTaking: { botChain: { rho: 1, gamma: 1, pingPongFactor: 1 } } } });
  await w.say('lea', 'qqn a vu le match de hier soir ?');
  assert.ok(await w.until(() => w.director.claims.all().length > 0, MIN));
  const c = firstClaim(w);
  await w.advance(5 * S);
  const fromBot = botPing(w, c.personaId, 'et le match alors');
  await w.director.onEvent({ type: 'message', turn: fromBot });
  await w.advance(5 * S);
  const h = await w.say('lea', 'bon sinon je repeins ma cuisine en vert ce weekend');
  await w.advance(4 * MIN);
  const stored = w.store.claims.get(c.id);
  assert.notEqual(stored?.anchorId, fromBot.id, 'not moved onto the bot message the human followed');
  assert.equal(stored?.anchorId, h.id);
  assert.deepEqual(w.composer.calls.filter((x) => x.claimId === c.id).map((x) => x.anchorId), [h.id]);
});

test('G14 review 2: a claim moved by rule 3b onto a message that does not address it is not exempt from rule 3b any more', async () => {
  // replay of the live test: a claim addressed once (by a bot's ping) then moved onto a human message kept the
  // « addressed » exemption (rt.addrW is the highest weight ever) and was sent after the next change of subject
  const w = makeWorld({ seed: 'g14r-anchorw', composer: stubComposer({ partsFor: () => [{ text: 'bof' }] }), model: makeModel({}, 5),
    config: { turnTaking: { botChain: { rho: 1, gamma: 1, pingPongFactor: 1 } } },
    allStats: (s) => { s.latency.cold = quantiles(150_000, 160_000); s.latency.engaged = quantiles(150_000, 160_000); s.latency.addressed = quantiles(150_000, 160_000); } });
  await w.say('lea', 'qqn a vu le match de hier soir ?');
  assert.ok(await w.until(() => w.director.claims.all().length > 0, MIN));
  const c = firstClaim(w);
  await w.advance(5 * S);
  await w.director.onEvent({ type: 'message', turn: botPing(w, c.personaId, 'et le match alors') });
  await w.advance(5 * S);
  const h1 = await w.say('lea', 'bon sinon je repeins ma cuisine en vert ce weekend');
  // the claim (addressed once by the bot) is moved onto h1 at S0, then the subject changes again before it is sent
  assert.ok(await w.until(() => w.store.claims.get(c.id)?.anchorId === h1.id, 4 * MIN));
  const h2 = await w.say('lea', 'au fait le concert de samedi est annulé, remboursement en ligne');
  await w.advance(4 * MIN);
  const stored = w.store.claims.get(c.id);
  assert.notEqual(stored?.state === 'sent' ? stored.anchorId : null, h1.id, 'never sent on the left subject');
  assert.ok(stored?.state !== 'sent' || stored.anchorId === h2.id, 'sent only on the latest subject');
  assert.ok(stored?.state === 'sent' || ['topic', 'moved-on'].includes(String(stored?.reason)), `dropped by rule 3b (${stored?.reason})`);
});

test('G14 2: a bot message that answered something older than the latest human message gets no bot reply (human-moved-on)', async () => {
  const w = makeWorld({
    seed: 'g14-stale-burst', composer: stubComposer({ delayMs: 15 * S }),
    config: { turnTaking: { botChain: { rho: 1, gamma: 1, pingPongFactor: 1 } } },
  });
  const ping = await w.repeatUntil(() => w.say('alex', '@Camille (bot) tu as fini le livre ?', { mentions: [U.botExemple] }),
    () => w.director.claims.all().some((c) => c.personaId === 'exemple' && c.state === 'composing'));
  // a human writes while the addressed bot composes: the bot still answers the ping (it was addressed)
  await w.say('lea', 'au fait le resto de demain est annulé');
  assert.ok(await w.until(() => w.sent.some((s) => s.personaId === 'exemple'), 3 * MIN));
  await w.advance(30 * S);
  const sent = /** @type {any} */ (w.sent.find((s) => s.personaId === 'exemple'));
  const claim = w.claims().find((c) => c.sentIds.includes(sent.id));
  assert.equal(claim?.anchorId, ping.id);
  const botTick = w.traces().find((t) => t.data.burst.includes(sent.id) && t.data.author === 'exemple');
  assert.equal(botTick?.data.reason, 'human-moved-on');
  assert.deepEqual(botTick?.data.claims, []);
});

test('G14 2: decide — a stale bot burst plans nothing', () => {
  const k = makeDecideKit({ model: makeModel({}, 5) });
  const b = k.post({ persona: 'exemple' }, 'et toi alors');
  const stale = k.tick([b], { channelState: { k: 1, staleBotBurst: true } });
  assert.equal(stale.trace.reason, 'human-moved-on');
  assert.equal(stale.claims.length, 0);
  const fresh = k.tick([b], { channelState: { k: 1, staleBotBurst: false } });
  assert.notEqual(fresh.trace.reason, 'human-moved-on');
  assert.ok(Object.values(fresh.trace.cands ?? {}).some((c) => !c.gate), 'the candidates are scored');
});

// ───────────────────────────── 3. addressed bots ─────────────────────────────

test('G14 3: a claim answering a human ping is never moved onto a bot message that addresses it', async () => {
  const w = makeWorld({ seed: 'g14-anchor', allStats: (s) => { s.latency.addressed = quantiles(60_000, 90_000); } });
  const ping = await w.repeatUntil(() => w.say('alex', '@Camille (bot) soirée chez toi samedi ?', { mentions: [U.botExemple] }),
    () => w.director.claims.activeFor('exemple') !== null);
  const c = /** @type {import('../../src/types').Claim} */ (w.director.claims.activeFor('exemple'));
  await w.advance(5 * S);
  /** @type {Turn} */
  const fromBot = {
    id: w.nextId(), channelId: CH, parentId: null, guildId: '900000000000000001', seq: 0, ts: w.clock.now(), editedTs: null, deleted: false,
    author: { id: U.botAutre, kind: 'persona', personId: 'alex', personaId: 'autre' }, textRaw: '@Camille (bot) le build full pen', text: '@Camille (bot) le build full pen',
    replyTo: null, mentions: { userIds: [U.botExemple], roleIds: [], everyone: false }, media: [], reactions: [], isCommand: false, nonce: null,
  };
  await w.director.onEvent({ type: 'message', turn: fromBot });
  await w.advance(4 * MIN);
  const stored = w.store.claims.get(c.id);
  assert.equal(stored?.anchorId, ping.id, 'still the human ping');
  assert.equal(stored?.state, 'sent');
});

test('G14 3: pinged with the twin HERE in an active channel → the floor holds and no late answer; quiet channel → late path kept', () => {
  const k = makeDecideKit({
    model: makeModel({}, -9),
    stats: { exemple: (s) => { s.answerWhenAddressedEngaged = 0.9; s.latency.late = { rate: 1, delayMs: quantiles(3_600_000, 7_200_000) }; } },
  });
  const t = k.post('camille', '@Camille (bot) escalade ?', { mentions: [U.botExemple] });
  const here = { twinState: (/** @type {string} */ p) => /** @type {import('../../src/types').TwinState} */ (p === 'exemple' ? 'HERE' : 'AWAY'), engaged: () => false, status: () => /** @type {const} */ ('invisible'), spokeInOtherChannelWithin: () => false };
  const active = k.tick([t], { presence: here, channelState: { active: true } });
  assert.ok(/** @type {number} */ (active.trace.cands?.exemple.h) >= 0.9, 'the floor');
  assert.equal(active.lateAnswers.length, 0);
  if (!active.trace.cands?.exemple.fired) assert.equal(active.trace.cands?.exemple.lateSkip, true);
  const quiet = k.tick([t], { presence: here, channelState: { active: false } });
  assert.ok(/** @type {number} */ (quiet.trace.cands?.exemple.h) < 0.1, 'twin HERE in a quiet channel: no floor (as before)');
  assert.deepEqual(quiet.lateAnswers.map((l) => l.personaId), ['exemple'], 'the late path stays for a quiet channel');
});

test('G14 3: GIF / emote requests (scene.ask) — the word with a request cue, never a GIF posted or a GIF mentioned', () => {
  const k = makeDecideKit();
  /** @param {string} text */
  const ask = (text) => askOf([analyzeTurn(k.post('lea', text))]);
  assert.equal(ask('envoyez moi vos meilleurs gifs'), 'gif');
  assert.equal(ask("t'as un gif de chat ?"), 'gif');
  assert.equal(ask('balance un gif'), 'gif');
  assert.equal(ask("j'ai vu un gif hier"), null);
  assert.equal(ask('envoie ton emote préférée'), 'emote');
  assert.equal(ask('la soirée de samedi ?'), null);
  const gif = k.post('lea', '[gif : chat qui danse]');
  gif.media = [{ kind: 'gif', label: '[gif : chat qui danse]' }];
  assert.equal(askOf([analyzeTurn(gif)]), null, 'a GIF posted is no request');
  const scene = buildScene({ channelId: CH, authorId: U.lea, turns: [k.post('lea', 'envoyez vos gifs')], startTs: 0, endTs: 0 }, k.tr);
  assert.equal(scene.ask, 'gif');
});

test('G14 3: a GIF request meant for the bots draws the GIF form in their plans (ask kept), not for a bot asked nothing', async () => {
  const w = makeWorld({ seed: 'g14-gif', model: makeModel({}, 5) });
  const req = await w.say('lea', 'envoyez moi vos meilleurs gifs');
  assert.ok(await w.until(() => w.claims().some((c) => c.anchorId === req.id), MIN));
  const planned = w.claims().filter((c) => c.anchorId === req.id);
  assert.ok(planned.length >= 1);
  for (const c of planned) {
    assert.equal(c.plan.ask, 'gif');
    assert.equal(c.plan.gifOk, true);
  }
  // fallbackPlan: the same rule without the persona planner; no ask → unchanged
  const scene = /** @type {any} */ ({ realWorld: false });
  const rng = { u: () => 0.99, fork: () => rng, normal: () => 0 };
  assert.equal(fallbackPlan(null, { ctxType: 'group_q', scene, twin: 'AWAY', ask: 'gif' }, /** @type {any} */ (rng)).gifOk, true);
  assert.equal(fallbackPlan(null, { ctxType: 'group_q', scene, twin: 'AWAY', ask: 'gif', canGif: false }, /** @type {any} */ (rng)).gifOk, false);
  assert.equal(fallbackPlan(null, { ctxType: 'group_q', scene, twin: 'AWAY' }, /** @type {any} */ (rng)).ask, undefined);
});

test('G14 3: askFor — a request addressed to one bot is not the others\'', () => {
  const w = makeWorld({ seed: 'g14-askfor', model: makeModel({}, -50) });
  const k = makeDecideKit();
  const t = k.post('lea', '@Camille (bot) envoie un gif', { mentions: [U.botExemple] });
  const { analyze } = require('../../src/core/addressing');
  const burst = { channelId: CH, authorId: U.lea, turns: [t], startTs: t.ts, endTs: t.ts };
  const scene = buildScene(burst, k.tr);
  const A = analyze(burst, k.tr, k.people, () => 'AWAY', scene, { personaIds: ['exemple', 'autre', 'tiers'] });
  assert.equal(w.director.askFor(scene, A, { id: 'exemple', personId: 'camille' }), 'gif');
  assert.equal(w.director.askFor(scene, A, { id: 'autre', personId: 'alex' }), null);
});

// ───────────────────────────── 4. twin key ─────────────────────────────

test('G14 4: twin.cancelOnTwinAnswer false keeps a bot\'s pending claim when its twin writes (default true cancels it)', async () => {
  for (const [cancelOnTwinAnswer, expected] of /** @type {const} */ ([[true, 'cancelled'], [false, 'sent']])) {
    const w = makeWorld({
      seed: 'g14-twin', model: makeModel({ addr: 20 }, -7), composer: stubComposer({ delayMs: 3 * S }),
      config: { turnTaking: { twin: { cancelOnTwinAnswer } } },
    });
    await w.repeatUntil(() => w.say('lea', 'camille, ton avis sur le trailer ?'), () => w.director.claims.activeFor('exemple') !== null);
    const c = /** @type {import('../../src/types').Claim} */ (w.director.claims.activeFor('exemple'));
    await w.say('camille', 'il est pas fou franchement');
    await w.advance(5 * MIN);
    const stored = w.store.claims.get(c.id);
    assert.equal(stored?.state, expected, `cancelOnTwinAnswer ${cancelOnTwinAnswer}`);
    if (cancelOnTwinAnswer) assert.equal(stored?.reason, 'twin-answered');
  }
});

// ───────────────────────────── 5. caps count replies ─────────────────────────────

test('G14 5: the hourly caps count replies — two replies of two messages fill a cap of 2, the third ping is gated `caps`', async () => {
  const w = makeWorld({
    seed: 'g14-caps', composer: stubComposer({ parts: ['première partie', 'et la deuxième'] }),
    config: { turnTaking: { caps: { personaPerHour: 2, channelPerHour: 30, serverPerHour: 60 } } },
  });
  for (let i = 0; i < 2; i++) {
    const before = w.sent.length;
    await w.repeatUntil(() => w.say('alex', `@Camille (bot) question ${i} ?`, { mentions: [U.botExemple] }), () => w.sent.length >= before + 2);
    await w.advance(2 * MIN);
  }
  assert.equal(w.sent.filter((s) => s.personaId === 'exemple').length, 4, 'four messages');
  assert.equal(w.store.counters.count('persona:exemple', 3_600_000, w.clock.now()), 2, 'two replies');
  const third = await w.say('alex', '@Camille (bot) et une troisième ?', { mentions: [U.botExemple] });
  await w.advance(2 * MIN);
  const t = w.traces().find((x) => x.data.burst.includes(third.id));
  assert.equal(t?.data.cands.exemple.gate, 'caps');
  // the posted-cap rule counts the first message of each reply (score.part 0)
  assert.equal(w.director.postedCapHit('exemple', CH, w.clock.now()), 'persona');
  assert.deepEqual(w.store.outputs.recent('exemple').map((o) => o.score?.part).sort(), [0, 0, 1, 1]);
});

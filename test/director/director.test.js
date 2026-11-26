'use strict';
/**
 * Director behaviour beyond the CI scenarios (SPEC §5, §8.2, §8.5, §9, §15, §17.7): settle, multi-part sends, edits,
 * deletes, twin stop reactions, dry run, late answers, bootstrap pings, privacy of logs. Synthetic data only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeWorld, makeModel, stubComposer, U, CH, CH2, GUILD, PERSONAS, S, MIN } = require('./helpers');

/** @typedef {import('../../src/types').Turn} Turn */

/** @param {ReturnType<typeof makeWorld>} w @param {string} msgId @returns {any} */
const tickOf = (w, msgId) => w.traces().find((t) => t.data.burst.includes(msgId))?.data;

/**
 * A persona bot's message posted now (e.g. a part it was already typing), as the gateway forwards it.
 * @param {ReturnType<typeof makeWorld>} w @param {keyof typeof PERSONAS} personaId @param {string} text
 * @returns {Turn}
 */
const botTurn = (w, personaId, text) => ({
  id: w.nextId(), channelId: CH, parentId: null, guildId: GUILD, seq: 0, ts: w.clock.now(), editedTs: null, deleted: false,
  author: { id: PERSONAS[personaId][1], kind: 'persona', personId: PERSONAS[personaId][0], personaId },
  textRaw: text, text, replyTo: null, mentions: { userIds: [], roleIds: [], everyone: false }, media: [], reactions: [],
  isCommand: false, nonce: null,
});

test('settle: typing extends the deadline, the hard cap bounds it, per-author settle and the fast lane', async () => {
  const w = makeWorld({
    globalStats: {
      version: 1, settleByUserId: { [U.alex]: { q80IntraGapMs: 3000, pBurst2: 0.5 }, [U.lea]: { q80IntraGapMs: 9000, pBurst2: 0.1 } },
      convGapMinByChannel: {}, serverMeans: {}, inlineEmojiMap: {},
    },
  });
  // alex: 3 s + 0.5 s
  const a = await w.say('alex', 'premier message');
  await w.advance(10 * S);
  assert.equal(w.traces().find((t) => t.data.burst.includes(a.id))?.ts, a.ts + 3500);

  // typing keeps the burst open (10 s after the last typing), never more than 30 s after its first message
  await w.advance(MIN);
  const b = await w.say('alex', 'je tape encore');
  for (let i = 1; i <= 5; i++) {
    await w.advance(3 * S);
    await w.director.onEvent({ type: 'typing', channelId: CH, userId: U.alex, ts: w.clock.now() });
  }
  await w.advance(MIN);
  const tb = w.traces().find((t) => t.data.burst.includes(b.id));
  assert.equal(tb?.ts, b.ts + 25 * S, 'last typing at +15 s, +10 s');
  const c = await w.say('alex', 'et encore');
  for (let i = 1; i <= 15; i++) {
    await w.advance(3 * S);
    await w.director.onEvent({ type: 'typing', channelId: CH, userId: U.alex, ts: w.clock.now() });
  }
  await w.advance(MIN);
  assert.equal(w.traces().find((t) => t.data.burst.includes(c.id))?.ts, c.ts + 30 * S, 'hard cap');

  // fast lane: one message pinging a bot, from someone who rarely sends bursts
  await w.advance(MIN);
  const d = await w.say('lea', '@Camille (bot) vite', { mentions: [U.botExemple] });
  await w.advance(5 * S);
  assert.equal(w.traces().find((t) => t.data.burst.includes(d.id))?.ts, d.ts + 1500);
});

test('commands and external bots never trigger a tick', async () => {
  const w = makeWorld();
  const cmd = await w.say('alex', '!play musique', { isCommand: true });
  await w.advance(MIN);
  assert.equal(tickOf(w, cmd.id), undefined);
  /** @type {Turn} */
  const ext = {
    id: w.nextId(), channelId: CH, parentId: null, guildId: GUILD, seq: 0, ts: w.clock.now(), editedTs: null, deleted: false,
    author: { id: '100000000000000777', kind: 'extbot', personId: null, personaId: null }, textRaw: 'Lecture en cours', text: 'Lecture en cours',
    replyTo: null, mentions: { userIds: [], roleIds: [], everyone: false }, media: [], reactions: [], isCommand: false, nonce: null,
  };
  await w.director.onEvent({ type: 'message', turn: ext });
  await w.advance(MIN);
  assert.equal(w.traces().length, 0);
});

test('a multi-part claim: typing before each part, nonces, one bot tick after the last part', async () => {
  const w = makeWorld({ composer: stubComposer({ parts: ['ah ouais', 'carrément même'] }) });
  const ping = await w.repeatUntil(() => w.say('alex', '@Camille (bot) t’es chaude ?', { mentions: [U.botExemple] }), () => w.sent.length > 0);
  await w.advance(5 * MIN);
  assert.equal(w.sent.length, 2);
  const claimId = tickOf(w, ping.id).claims[0];
  assert.deepEqual(w.sent.map((s) => s.m.nonce), [`${claimId}.0`, `${claimId}.1`]);
  assert.ok(w.sent[1].ts - w.sent[0].ts >= 0.8 * 800, 'a gap between parts');
  assert.ok(w.typing.filter((t) => t.ts >= w.sent[0].ts && t.ts < w.sent[1].ts).length >= 1, 'typing again before part 2');
  const botTicks = w.traces().filter((t) => t.data.author === 'exemple');
  assert.equal(botTicks.length, 1);
  assert.deepEqual(botTicks[0].data.burst, w.sent.map((s) => s.id));
  assert.ok(botTicks[0].ts >= w.sent[1].ts + 1500);
  const stored = w.store.claims.get(claimId);
  assert.deepEqual(stored?.sentIds, w.sent.map((s) => s.id));
  assert.equal(w.store.outputs.recent('exemple').length, 2);
  // G14: the hourly caps count replies — the two parts are one reply, one unit
  assert.equal(w.store.counters.count('persona:exemple', 3_600_000, w.clock.now()), 1);
});

test('edits: an embed-only update changes nothing, a significant edit of the anchor cancels the claim', async () => {
  const w = makeWorld({ composer: stubComposer({ delayMs: 10 * S }) });
  const ping = await w.repeatUntil(() => w.say('alex', '@Camille (bot) regarde https://exemple.test/x', { mentions: [U.botExemple] }), () => w.director.claims.activeFor('exemple') !== null);
  const claim = /** @type {any} */ (w.director.claims.activeFor('exemple'));
  // embed resolved later: same raw content, new text, no editedTs
  await w.director.onEvent({ type: 'edit', turn: { ...ping, text: `${ping.text} [lien exemple.test]` }, contentChanged: false });
  assert.equal(w.director.claims.activeFor('exemple')?.id, claim.id);
  // a small edit (typo) keeps it
  const fixed = { ...ping, textRaw: `${ping.textRaw} !`, text: `${ping.text} !`, editedTs: w.clock.now() };
  await w.director.onEvent({ type: 'edit', turn: fixed, contentChanged: true });
  assert.equal(w.director.claims.activeFor('exemple')?.id, claim.id);
  // a different message: cancelled
  const rewritten = { ...ping, textRaw: 'laisse tomber en fait', text: 'laisse tomber en fait', editedTs: w.clock.now() + 1 };
  await w.director.onEvent({ type: 'edit', turn: rewritten, contentChanged: true });
  assert.equal(w.store.claims.get(claim.id)?.reason, 'anchor-edited');
  // an edit of a message the director never saw is not inserted
  await w.director.onEvent({ type: 'edit', turn: { ...ping, id: w.nextId(), editedTs: w.clock.now() }, contentChanged: true });
  await w.advance(5 * MIN);
  assert.equal(w.sent.length, 0);
});

test('a human deleting a bot message, or the twin reacting 🛑 to it, mutes that persona in the channel for 60 min', async () => {
  const w = makeWorld();
  await w.repeatUntil(() => w.say('alex', '@Camille (bot) dis bonjour', { mentions: [U.botExemple] }), () => w.sent.length > 0);
  await w.advance(5 * MIN);
  assert.equal(w.sent.length, 1);
  await w.director.onEvent({ type: 'delete', channelId: CH, id: w.sent[0].id });
  const mute = w.store.mutes.isMuted({ personaId: 'exemple', channelId: CH }, w.clock.now());
  assert.equal(mute?.scope, `persona:exemple|channel:${CH}`);
  const ping = await w.say('alex', '@Camille (bot) reviens', { mentions: [U.botExemple] });
  await w.advance(MIN);
  assert.equal(tickOf(w, ping.id).cands.exemple.gate, 'muted');
  // the other channel is not muted
  assert.equal(w.store.mutes.isMuted({ personaId: 'exemple', channelId: CH2 }, w.clock.now()), null);

  const w2 = makeWorld();
  await w2.repeatUntil(() => w2.say('lea', '@Alex (bot) salut', { mentions: [U.botAutre] }), () => w2.sent.length > 0);
  await w2.advance(5 * MIN);
  assert.equal(w2.sent[0]?.personaId, 'autre');
  // someone else's 🛑 does nothing; the twin's does
  await w2.director.onEvent({ type: 'reaction', channelId: CH, messageId: w2.sent[0].id, key: '🛑', userId: U.lea, add: true });
  assert.equal(w2.store.mutes.isMuted({ personaId: 'autre', channelId: CH }, w2.clock.now()), null);
  await w2.director.onEvent({ type: 'reaction', channelId: CH, messageId: w2.sent[0].id, key: '❌', userId: U.alex, add: true });
  assert.ok(w2.store.mutes.isMuted({ personaId: 'autre', channelId: CH }, w2.clock.now()));
});

test('dry run: decide, compose and trace, but nothing is sent, typed, reacted or shown', async () => {
  const w = makeWorld({ config: { dryRun: true }, allStats: (s) => { s.reactions.perSeen = 1; } });
  await w.director.start();
  const ping = await w.repeatUntil(() => w.say('alex', '@Camille (bot) mdr', { mentions: [U.botExemple] }), () => w.claims().some((c) => c.state === 'sent'));
  await w.advance(5 * MIN);
  assert.equal(w.sent.length, 0);
  assert.equal(w.typing.length, 0);
  assert.equal(w.reactions.length, 0);
  assert.equal(w.statuses.length, 0);
  const claimId = tickOf(w, ping.id).claims[0];
  assert.equal(w.store.claims.get(claimId)?.state, 'sent');
  assert.equal(w.store.outputs.get(`${claimId}.0`)?.personaId, 'exemple');
  assert.ok(w.lines.some((l) => l.line.includes('dry-run')));
  await w.director.stop();
});

test('late answer (§8.5): an unanswered ping is answered later as a `late` claim, unless someone answered', async () => {
  // the bot almost never answers on the spot, but always comes back later
  const opts = {
    model: makeModel({ addr: 0 }, -9),
    allStats: (/** @type {import('../../src/types').PersonStats} */ s) => {
      s.latency.late = { rate: 1, delayMs: s.latency.late.delayMs.map(() => 10 * MIN) };
      s.answerWhenAddressedEngaged = 0;
      s.activity.how = s.activity.how.map(() => 1);
    },
  };
  const w = makeWorld(opts);
  const ping = await w.say('alex', '@Camille (bot) tu dors ?', { mentions: [U.botExemple] });
  await w.advance(MIN);
  const t = tickOf(w, ping.id);
  assert.equal(t.cands.exemple.fired, false);
  assert.equal(t.cands.exemple.lateMs, 10 * MIN);
  await w.advance(15 * MIN);
  assert.equal(w.sent.length, 1);
  const late = w.traces('late');
  assert.equal(late.length, 1);
  const claim = w.store.claims.get(late[0].data.claims[0]);
  assert.equal(claim?.kind, 'late');
  assert.equal(claim?.plan.ctxType, 'late');
  assert.match(claim?.plan.reasonText ?? '', /tu reviens seulement maintenant/);
  assert.equal(w.sent[0].m.replyTo, ping.id, 'a late answer replies to the ping');

  // the twin answered meanwhile: no late answer
  const w2 = makeWorld(opts);
  await w2.say('alex', '@Camille (bot) tu dors ?', { mentions: [U.botExemple] });
  await w2.advance(MIN);
  await w2.say('camille', 'elle dort oui');
  await w2.advance(15 * MIN);
  assert.equal(w2.traces('late').length, 0);
  assert.equal(w2.sent.length, 0);
});

test('reactions go on while the LLM breaker is open (no LLM involved)', async () => {
  const w = makeWorld({ allStats: (s) => { s.reactions.perSeen = 1; } });
  // a gateway whose breaker is open (scenario 8 opens a real one); moderation fails like every other call
  /** @type {any} */ (w.director).llm = {
    breakerOpen: () => true, budget: () => ({ level: 0 }), moderate: async () => { throw new Error('breaker'); },
  };
  const joke = await w.say('lea', 'mdrrr la tête du chat');
  await w.advance(6 * MIN);
  assert.equal(tickOf(w, joke.id).cands.exemple.gate, 'breaker');
  assert.equal(w.sent.length, 0);
  assert.ok(w.reactions.some((r) => r.messageId === joke.id), 'a reaction was sent');
  assert.ok(w.reactions.filter((r) => r.messageId === joke.id).length <= 2, 'at most 2 bot reactions per message');
});

test('bootstrap: only a fresh, unanswered ping of a persona ticks', async () => {
  const w = makeWorld();
  const now = w.clock.now();
  /** @param {string} id @param {number} ts @param {string} text @param {string[]} [mentions] @returns {Turn} */
  const t = (id, ts, text, mentions = []) => ({
    id, channelId: CH, parentId: null, guildId: GUILD, seq: 0, ts, editedTs: null, deleted: false,
    author: { id: U.alex, kind: 'human', personId: 'alex', personaId: null }, textRaw: text, text, replyTo: null,
    mentions: { userIds: mentions, roleIds: [], everyone: false }, media: [], reactions: [], isCommand: false, nonce: null,
  });
  const old = t('300000000000009001', now - 20 * MIN, '@Camille (bot) vieux ping', [U.botExemple]);
  const fresh = t('300000000000009002', now - 2 * MIN, '@Camille (bot) ping récent', [U.botExemple]);
  await w.director.bootstrap(CH, [old, fresh]);
  await w.advance(5 * MIN);
  assert.equal(tickOf(w, old.id), undefined);
  const tf = tickOf(w, fresh.id);
  assert.ok(tf, 'the fresh ping ticked');
  assert.equal(tf.cands.exemple.h, 0.97);
  assert.equal(w.sent.length, tf.cands.exemple.fired ? 1 : 0);

  const w2 = makeWorld();
  const now2 = w2.clock.now();
  const ping = t('300000000000009003', now2 - 3 * MIN, '@Camille (bot) t’es là', [U.botExemple]);
  /** @type {Turn} */
  const answer = { ...t('300000000000009004', now2 - 2 * MIN, 'oui oui'), author: { id: U.camille, kind: 'human', personId: 'camille', personaId: null } };
  await w2.director.bootstrap(CH, [ping, answer]);
  await w2.advance(5 * MIN);
  assert.equal(w2.traces().length, 0, 'the twin answered: no tick');
});

test('one claim composing per channel: a second persona waits for the first one', async () => {
  const composer = stubComposer({ delayMs: 8 * S });
  const w = makeWorld({ composer });
  await w.repeatUntil(() => w.say('alex', '@Camille (bot) et toi ?', { mentions: [U.botExemple] }), () => composer.calls.length >= 1);
  await w.advance(S);
  await w.repeatUntil(() => w.say('lea', '@Sam (bot) et toi alors ?', { mentions: [U.botTiers] }), () => composer.calls.length >= 2);
  await w.advance(5 * MIN);
  assert.equal(composer.calls.length >= 2, true);
  const [first, second] = composer.calls;
  assert.equal(first.personaId, 'exemple');
  assert.equal(second.personaId, 'tiers');
  assert.ok(second.at >= first.at + 8 * S, 'the second compose started after the first claim left composing');
});

test('logs never contain message text, even at debug level', async () => {
  const w = makeWorld({ composer: stubComposer({ parts: ['réponse confidentielle zébu'] }) });
  await w.say('alex', '@Camille (bot) phrase secrète ornithorynque', { mentions: [U.botExemple] });
  await w.say('lea', "j'ai envie de mourir ornithorynque");
  await w.advance(10 * MIN);
  assert.ok(w.lines.length > 0);
  for (const { line } of w.lines) {
    assert.ok(!/ornithorynque|zébu|secrète|confidentielle/.test(line), line);
  }
});

test('start mirrors the status, stop cancels live claims', async () => {
  const w = makeWorld({ composer: stubComposer({ delayMs: 30 * S }) });
  await w.director.start();
  assert.deepEqual(w.statuses.map((s) => s.personaId).sort(), ['autre', 'exemple', 'tiers']);
  await w.repeatUntil(() => w.say('alex', '@Camille (bot) yo', { mentions: [U.botExemple] }), () => w.director.claims.activeFor('exemple') !== null);
  const id = /** @type {any} */ (w.director.claims.activeFor('exemple')).id;
  await w.director.stop();
  assert.equal(w.store.claims.get(id)?.reason, 'shutdown');
  await w.advance(5 * MIN);
  assert.equal(w.sent.length, 0);
});

test('S2: a new turn addressing the persona between two parts drops the rest and ticks again', async () => {
  const w = makeWorld({ composer: stubComposer({ parts: ['première partie', 'et une deuxième partie bien plus longue à taper pour laisser le temps'] }) });
  await w.repeatUntil(() => w.say('alex', '@Camille (bot) raconte', { mentions: [U.botExemple] }), () => w.sent.length === 1);
  const first = /** @type {any} */ (w.director.claims.activeFor('exemple'));
  const again = await w.say('lea', '@Camille (bot) attends deux secondes', { mentions: [U.botExemple] });
  await w.advance(5 * MIN);
  const stored = w.store.claims.get(first.id);
  assert.equal(stored?.state, 'sent', 'one part was posted');
  assert.equal(stored?.reason, 'readdressed');
  assert.equal(stored?.sentIds.length, 1);
  // the new turn's own tick (the persona still typing part 2: busy), then the fresh tick once the rest was dropped
  const ticks = w.traces().filter((t) => t.data.burst.includes(again.id));
  assert.equal(ticks.length, 2);
  assert.ok(ticks[0].data.burst.includes(w.sent[0].id), 'the posted part was decided with the burst that followed it');
  assert.equal(ticks[0].data.cands.exemple.gate, 'busy');
  assert.equal(ticks[1].data.cands.exemple.gate, null);
  // the others already drew on these turns at their own tick: no second chance (it would inflate multi-replies)
  assert.equal(ticks[1].data.cands.autre.gate, 'decided');
  assert.equal(ticks[1].data.cands.tiers.gate, 'decided');
  assert.equal(w.director.transcripts.get(CH).undecided().length, 0);
  // G14: one cap unit per reply that posted (the caps count replies, not their messages)
  const kept = w.store.counters.count('persona:exemple', 3_600_000, w.clock.now());
  assert.equal(kept, w.claims().filter((c) => c.personaId === 'exemple' && c.sentIds.length > 0).length);
});

test('an injected planner (persona/planner.js samplePlan) gets the anchor label, twin state and scales', async () => {
  /** @type {any[]} */
  const seen = [];
  const w = makeWorld();
  /** @type {any} */ (w.director).samplePlan = (/** @type {any} */ stats, /** @type {any} */ o, /** @type {any} */ rng) => {
    seen.push({ o, stats: stats?.personId, rng: typeof rng.u });
    return { ctxType: o.ctxType, bucket: 'S', parts: 1, laugh: false, gifOk: false, reasonText: `${o.anchorLabel} te parle`, twin: 'HERE', noCommit: false, estChars: 20 };
  };
  await w.repeatUntil(() => w.say('alex', '@Camille (bot) salut', { mentions: [U.botExemple] }), () => w.sent.length > 0);
  assert.ok(seen.length >= 1);
  const o = seen[0].o;
  assert.equal(o.anchorLabel, 'Alex');
  assert.equal(o.twin, 'AWAY');
  assert.equal(o.ctxType, 'addressed');
  assert.equal(o.whoIsTwin, false);
  assert.equal(o.firstName, 'Camille');
  assert.deepEqual(o.scales, w.personaCfgs[0].scales);
  assert.equal(seen[0].stats, 'camille');
  const claim = w.claims()[0];
  assert.equal(claim.plan.reasonText, 'Alex te parle');
  assert.equal(claim.plan.twin, 'AWAY', 'the director keeps the real twin state');
});

test('A8.9: every 60 s loop runs memory.summarizeDue on every known channel (quiet ones too: "closed"), also in dryRun', async () => {
  for (const dryRun of [false, true]) {
    const w = makeWorld({ config: { dryRun } });
    /** @type {string[][]} */
    const passes = [];
    /** @type {any} */ (w.director).memory = { summarizeDue: async (/** @type {string[]} */ ids) => { passes.push([...ids].sort()); } };
    await w.director.start();
    await w.say('lea', 'bon on parle de quoi');
    await w.say('alex', 'de rien du tout', { channelId: CH2 });
    await w.advance(61 * S);
    assert.deepEqual(passes.at(-1), [CH, CH2].sort());
    const before = passes.length;
    await w.advance(2 * MIN);
    assert.equal(passes.length, before + 2, 'nothing new: the channels are still checked (a conversation closes without a turn)');
    await w.director.stop();
  }
});

test('A8.9: one summary pass at a time; a memory with only maybeSummarize gets the channels one by one', async () => {
  const w = makeWorld();
  /** @type {(() => void)[]} */
  const pending = [];
  let started = 0;
  /** @type {any} */ (w.director).memory = { summarizeDue: () => new Promise((r) => { started++; pending.push(() => r(undefined)); }) };
  await w.director.start();
  await w.say('lea', 'salut');
  await w.advance(3 * MIN);
  assert.equal(started, 1, 'a slow pass is not stacked up');
  for (const f of pending) f();
  await w.advance(MIN);
  assert.equal(started, 2);

  const old = makeWorld();
  /** @type {string[]} */
  const calls = [];
  /** @type {any} */ (old.director).memory = { maybeSummarize: async (/** @type {string} */ ch) => { calls.push(ch); } };
  await old.director.start();
  await old.say('lea', 'salut');
  await old.advance(61 * S);
  assert.deepEqual(calls, [CH]);
  await w.director.stop();
  await old.director.stop();
});

test('distress: a human burst is moderated even when a bot message lands before its settle (§17.2)', async () => {
  const w = makeWorld({ stub: { moderationRules: [{ pattern: /envie de mourir/i, category: 'selfharm', score: 0.92 }] } });
  const m = await w.say('lea', "j'ai envie de mourir ce soir");
  await w.advance(S);
  const b = botTurn(w, 'autre', 'bon moi je file');
  await w.director.onEvent({ type: 'message', turn: b });
  await w.advance(MIN);
  const t = tickOf(w, m.id);
  // G16: the pending turns are cut at the human's last message — his burst is decided (and moderated) on its own
  assert.deepEqual(t.burst, [m.id], 'the human message alone: the bot message that landed after it gets its own tick');
  assert.equal(t.reason, 'distress');
  assert.ok(w.store.mutes.until(`distress|channel:${CH}`, w.clock.now()) !== null);
  assert.equal(t.k, 0, 'a burst with a human turn is not a bot burst');
  assert.equal(tickOf(w, b.id).reason, 'distress', 'the bot message, decided right after, meets the distress silence');
});

test('distress: a moderation answer without usable scores falls back on the lexicon (not "all clear")', async () => {
  const w = makeWorld();
  /** @type {any} */ (w.llm).moderate = async () => [{}];
  const m = await w.say('lea', "j'ai envie de mourir ce soir");
  await w.advance(MIN);
  assert.equal(tickOf(w, m.id).reason, 'distress');
  const w2 = makeWorld();
  /** @type {any} */ (w2.llm).moderate = async () => [{}];
  const ok = await w2.say('lea', 'on se fait une game ce soir');
  await w2.advance(MIN);
  assert.notEqual(tickOf(w2, ok.id).reason, 'distress');
});

test('a delete is handed to memory at once (facts derived through stale summaries, A7.9)', async () => {
  const w = makeWorld();
  /** @type {[string, string|null][]} */
  const calls = [];
  /** @type {any} */ (w.director).memory = { onDelete: (/** @type {string} */ id, /** @type {string|null} */ ch) => { calls.push([id, ch]); } };
  const m = await w.say('lea', 'un message à effacer');
  await w.director.onEvent({ type: 'delete', channelId: CH, id: m.id });
  assert.deepEqual(calls, [[m.id, CH]]);
  // a failing memory does not break the delete
  /** @type {any} */ (w.director).memory = { onDelete: () => { throw new Error('panne'); } };
  const m2 = await w.say('lea', 'un autre');
  await w.director.onEvent({ type: 'delete', channelId: CH, id: m2.id });
  assert.equal(w.director.transcripts.get(CH).get(m2.id)?.deleted, true);
});

test('guild-wide activity: the twin posting in an unprocessed channel makes him ELSEWHERE (§8.7), nothing stored', async () => {
  const OTHER = '900000000000000399';
  const w = makeWorld();
  w.director.onActivity({ channelId: OTHER, userId: U.camille, ts: w.clock.now(), bot: false });
  assert.equal(w.director.transcripts.has(OTHER), false);
  assert.equal(w.store.turns.channelIds().includes(OTHER), false);
  const m = await w.say('lea', "camille, t'en penses quoi du trailer ?");
  await w.advance(MIN);
  const t = tickOf(w, m.id);
  assert.equal(t.cands.exemple.twin, 'ELSEWHERE');
  assert.equal(t.addr.bots.exemple, undefined, 'the name goes to the human who is around');
  // a bot account that is not a persona is not a human being around
  const w2 = makeWorld();
  w2.director.onActivity({ channelId: OTHER, userId: '100000000000000999', ts: w2.clock.now(), bot: true });
  assert.equal(w2.director.presence.lastHumanPostTs(), null);
  w2.director.onActivity({ channelId: OTHER, userId: '100000000000000998', ts: w2.clock.now(), bot: false });
  assert.equal(w2.director.presence.lastHumanPostTs(), w2.clock.now());
});

test('an owner mute written to the store during compose cancels the claim before anything is sent', async () => {
  const composer = stubComposer({ delayMs: 10 * S });
  const w = makeWorld({ composer });
  await w.repeatUntil(() => w.say('alex', '@Camille (bot) dis un truc', { mentions: [U.botExemple] }), () => composer.calls.length === 1);
  const claim = /** @type {any} */ (w.director.claims.activeFor('exemple'));
  // `pb mute all 2h` (admin): written to the store; the director is not called
  w.store.mutes.set('all', w.clock.now() + 120 * MIN);
  await w.advance(5 * MIN);
  assert.equal(w.sent.length, 0);
  assert.equal(w.store.claims.get(claim.id)?.state, 'cancelled');
  assert.equal(w.store.claims.get(claim.id)?.reason, 'muted');
  assert.equal(w.store.counters.count('persona:exemple', 3_600_000, w.clock.now()), 0, 'caps released');
});

test('a stop arriving while a part is being posted keeps that part (cap unit, sentIds) and drops the rest', async () => {
  const w = makeWorld({ composer: stubComposer({ parts: ['première partie', 'et la deuxième partie'] }) });
  const send = w.transport.send.bind(w.transport);
  let killed = false;
  /** @type {any} */ (w.transport).send = async (/** @type {string} */ personaId, /** @type {string} */ channelId, /** @type {any} */ m) => {
    // the kill phrase lands while Discord is still answering the first send
    if (!killed) {
      killed = true;
      await w.say('lea', 'bots chut');
    }
    return send(personaId, channelId, m);
  };
  await w.repeatUntil(() => w.say('alex', '@Camille (bot) raconte', { mentions: [U.botExemple] }), () => w.sent.length === 1);
  await w.advance(5 * MIN);
  assert.equal(w.sent.length, 1, 'the second part is dropped');
  const stored = w.claims().find((c) => c.personaId === 'exemple');
  assert.equal(stored?.state, 'sent');
  assert.equal(stored?.reason, 'kill');
  assert.deepEqual(stored?.sentIds, [w.sent[0].id]);
  assert.equal(w.store.counters.count('persona:exemple', 3_600_000, w.clock.now()), 1, 'the posted part keeps its unit');
});

test('a composer’s [réaction] never repeats an emoji the twin already put on the message (§8.7)', async () => {
  /** @param {boolean} twinReacts */
  const run = async (twinReacts) => {
    const w = makeWorld({ composer: stubComposer({ result: () => ({ kind: 'react', emoji: '😂' }) }) });
    await w.repeatUntil(async () => {
      const ping = await w.say('lea', '@Camille (bot) regarde ça', { mentions: [U.botExemple] });
      if (twinReacts) await w.director.onEvent({ type: 'reaction', channelId: CH, messageId: ping.id, key: '😂', userId: U.camille, add: true });
      return ping;
    }, () => w.claims().some((c) => c.reason === 'reaction'));
    await w.advance(10 * MIN);
    return w.reactions.filter((r) => r.personaId === 'exemple');
  };
  assert.equal((await run(false)).length, 1, 'the reaction is sent');
  assert.equal((await run(true)).length, 0, 'not when the twin already put that emoji');
});

test('reactions on a human burst whose anchor is a bot message use the bot-message factor (× 0.5)', async () => {
  const w = makeWorld({
    config: { reactions: { personaPerHour: 1000 } },
    allStats: (s) => {
      s.reactions.perSeen = 1;
      for (const c of Object.values(s.reactions.byClass)) c.lift = Math.max(1, c.lift);
    },
  });
  for (let i = 0; i < 30; i++) {
    await w.say('lea', 'ok');
    await w.advance(S);
    await w.director.onEvent({ type: 'message', turn: botTurn(w, 'tiers', 'bon moi je file manger') });
    await w.advance(MIN);
  }
  await w.advance(10 * MIN);
  const onBot = w.reactions.filter((r) => w.director.transcripts.get(CH).get(r.messageId)?.author.kind === 'persona');
  // p = 1 for a human message (2 reactions every time, the per-message maximum); 0.5 per persona on a bot message
  assert.ok(onBot.length >= 10 && onBot.length <= 48, `${onBot.length} réactions sur 30 messages de bot`);
});

test('fresh tick: only the dropped persona draws again on decided turns; undecided turns are open to everyone', async () => {
  const w = makeWorld();
  const t1 = await w.say('lea', '@Camille (bot) attends', { mentions: [U.botExemple] });
  await w.advance(MIN);
  assert.ok(tickOf(w, t1.id), 't1 had its own tick');
  // t2 still waits for its settle: the others must get their draw on it
  const t2 = await w.say('alex', 'et sinon quoi de neuf');
  const r1 = await w.director.tick(CH, 'fresh', [t2, t1], 'exemple');
  assert.deepEqual(r1?.trace.burst, [t1.id, t2.id], 'in seq order');
  assert.equal(w.director.transcripts.get(CH).undecided().length, 0);
  assert.notEqual(r1?.trace.cands?.autre.gate, 'decided');
  assert.notEqual(r1?.trace.cands?.tiers.gate, 'decided');
  // now both are decided
  const r2 = await w.director.tick(CH, 'fresh', [{ ...t1 }, { ...t2 }], 'exemple');
  assert.equal(r2?.trace.cands?.autre.gate, 'decided');
  assert.equal(r2?.trace.cands?.tiers.gate, 'decided');
  assert.notEqual(r2?.trace.cands?.exemple.gate, 'decided');
});

test('an error in a timer (late answer, reaction, loop) is logged and swallowed, never thrown into the clock', async () => {
  const w = makeWorld({
    model: makeModel({ addr: 0 }, -9),
    allStats: (s) => {
      s.latency.late = { rate: 1, delayMs: s.latency.late.delayMs.map(() => 10 * MIN) };
      s.answerWhenAddressedEngaged = 0;
      s.activity.how = s.activity.how.map(() => 1);
      // G9: the reaction's P is weighed by the chance the persona is around (presence.aroundProb): always online here
      s.activity.onlineProb = s.activity.onlineProb.map(() => 1);
      s.reactions.perSeen = 1;
      for (const c of Object.values(s.reactions.byClass)) c.lift = Math.max(1, c.lift);
    },
  });
  // a planner that chokes on a persona's stats (late answers plan at fire time)
  /** @type {any} */ (w.director).samplePlan = () => { throw new Error('stats inattendues'); };
  // a store that fails when a reaction reserves its hourly unit
  const reserve = w.store.counters.reserve.bind(w.store.counters);
  /** @type {any} */ (w.store.counters).reserve = (/** @type {any} */ specs, /** @type {number} */ now, /** @type {number} */ amount) => {
    if (String(specs?.[0]?.name).startsWith('react:')) throw new Error('base verrouillée');
    return reserve(specs, now, amount);
  };
  await w.director.start();
  /** @type {any} */ (w.director.transport).setStatus = () => { throw new Error('pas de passerelle'); };
  await w.say('alex', '@Camille (bot) mdrrr tu dors ?', { mentions: [U.botExemple] });
  // a RealClock would crash the process here; the VirtualClock rethrows from advance()
  await w.advance(20 * MIN);
  assert.equal(w.sent.length, 0);
  assert.equal(w.reactions.length, 0);
  const errors = w.lines.filter((l) => l.level === 'error' && l.line.includes('minuterie en échec'));
  assert.ok(errors.some((l) => l.line.includes('late')), 'late answer failure logged');
  assert.ok(errors.some((l) => l.line.includes('reaction')), 'reaction failure logged');
  await w.director.stop();
});

test('submit (initiative, late) keeps the tick gates: nothing is planned into a silenced channel', async () => {
  const w = makeWorld();
  /** @type {import('../../src/types').Plan} */
  const plan = { ctxType: 'opener', bucket: 'S', parts: 1, laugh: false, gifOk: false, reasonText: 'le salon est calme', twin: 'AWAY', noCommit: false, estChars: 20 };
  /** @param {string} channelId */
  const draft = (channelId) => ({
    personaId: 'exemple', channelId, kind: /** @type {const} */ ('initiative'), anchorId: null, createdSeq: 0,
    cond: /** @type {const} */ ('cold'), L: 0, sendAt: w.clock.now() + 5 * S, plan, forceReply: false,
  });
  w.store.mutes.set(`distress|channel:${CH}`, w.clock.now() + 30 * MIN);
  assert.equal(w.director.submit(draft(CH)), null);
  assert.equal(w.traces('initiative').at(-1)?.data.reason, 'silenced');
  w.store.mutes.set(`persona:exemple|channel:${CH2}`, w.clock.now() + 60 * MIN);
  assert.equal(w.director.submit(draft(CH2)), null);
  assert.equal(w.traces('initiative').at(-1)?.data.reason, 'muted');
  assert.equal(w.store.counters.count('persona:exemple', 3_600_000, w.clock.now()), 0, 'no cap reserved');
  // elsewhere it goes through the normal pipeline
  const ok = w.director.submit({ ...draft(CH2), personaId: 'autre' });
  assert.ok(ok);
  await w.advance(2 * MIN);
  assert.deepEqual(w.sent.map((s) => [s.personaId, s.channelId]), [['autre', CH2]]);
});

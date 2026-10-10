'use strict';
/**
 * WP13 gateway (SPEC §5, §6.1): ingest, dedupe, failover, bootstrap ordering, anchors, kill switches, own-message
 * nonces, admin wiring, dryRun. Mocked discord.js clients only (helpers.js): no connection, no token.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createGateway, INTENTS, PARTIALS, defaultCreateClient, fetchRecent, Dedupe, Lanes, toTarget, isContentChange } = require('../../src/discord/gateway');
const { TranscriptStore } = require('../../src/core/transcript');
const { VirtualClock } = require('../../src/core/clock');
const { openMemoryStore } = require('../../src/store/db');
const { FakeWorld, CH, OTHER_GUILD, FAKE_TOKENS, IDS, deferred, waitFor, makeConfig, makePeople, captureLog } = require('./helpers');

/** @typedef {import('../../src/types').CoreEvent} CoreEvent */
/** @typedef {import('../../src/types').Turn} Turn */
/** @typedef {CoreEvent | { type: 'bootstrap', channelId: string, ids: string[] }} Logged */

const USERS = /** @type {Record<string, string>} */ ({ exemple: IDS.botCamille, 'lea-bot': IDS.botLea, autre: '100000000000000103' });

/**
 * A Director-like target: it owns the TranscriptStore and applies every event to it, as core/director.js does.
 * @param {TranscriptStore} transcripts @param {Logged[]} events
 */
function fakeDirector(transcripts, events) {
  /** @type {import('../../src/discord/gateway').RegisteredChannel[]} */
  const channels = [];
  return {
    transcripts,
    channels,
    /** @param {CoreEvent} ev */
    onEvent(ev) {
      events.push(ev);
      if (ev.type === 'message') transcripts.get(ev.turn.channelId).upsert(ev.turn);
      else if (ev.type === 'edit') transcripts.get(ev.turn.channelId).upsert(ev.turn, { update: true });
      else if (ev.type === 'delete') transcripts.get(ev.channelId).markDeleted(ev.id);
      else if (ev.type === 'reaction') transcripts.get(ev.channelId).applyReaction(ev.messageId, ev.key, ev.userId, ev.add);
    },
    /** @param {string} channelId @param {Turn[]} turns */
    async bootstrap(channelId, turns) {
      events.push({ type: 'bootstrap', channelId, ids: turns.map((t) => t.id) });
      return transcripts.bootstrap(channelId, turns);
    },
    /** @param {import('../../src/discord/gateway').RegisteredChannel} c */
    registerChannel(c) {
      channels.push(c);
    },
  };
}

/**
 * @param {{
 *   config?: ReturnType<typeof makeConfig>, withStore?: boolean, plain?: boolean, start?: boolean,
 *   beforeStart?: (world: FakeWorld, store: import('../../src/store/repos').Store|null) => void,
 * }} [o]
 *   plain: the target is a bare onEvent function (no transcript, no bootstrap method)
 */
async function setup({ config = makeConfig(), withStore = true, plain = false, start = true, beforeStart } = {}) {
  const world = new FakeWorld();
  const clock = new VirtualClock(world.now);
  const people = makePeople(config);
  const store = withStore ? openMemoryStore() : null;
  const transcripts = plain ? null : new TranscriptStore({ store, cfg: config.global.transcript, now: () => clock.now() });
  const { lines, log } = captureLog();
  /** @type {Logged[]} */
  const events = [];
  const director = transcripts ? fakeDirector(transcripts, events) : null;
  const gw = createGateway({
    config, people, clock, log, store, readyTimeoutMs: 5000,
    createClient: (p) => world.client(p, USERS[p]),
  });
  beforeStart?.(world, store);
  const sink = director ?? ((/** @type {CoreEvent} */ ev) => void events.push(ev));
  if (start) {
    await gw.start(sink);
    await gw.idle();
  }
  return { world, clock, people, store, transcripts, lines, events, gw, config, sink, director };
}

/**
 * @template {Logged['type']} T
 * @param {Logged[]} events @param {T} type
 * @returns {Extract<Logged, { type: T }>[]}
 */
function ofType(events, type) {
  return /** @type {any[]} */ (events.filter((e) => e.type === type));
}

/** @param {Logged} e @returns {Turn} */
function turnOf(e) {
  assert.ok(e.type === 'message' || e.type === 'edit');
  return e.turn;
}

/** @param {TranscriptStore|null} t @param {string} [ch] */
const tr = (t, ch = CH.spam) => /** @type {TranscriptStore} */ (t).get(ch);

test('§5 intents and partials; the default factory builds a discord.js Client without connecting', async () => {
  assert.deepEqual([...INTENTS], ['Guilds', 'GuildMessages', 'MessageContent', 'GuildMessageReactions', 'GuildMessageTyping', 'GuildExpressions']);
  for (const p of ['Message', 'Channel', 'Reaction']) assert.ok(PARTIALS.includes(p), p);
  const { GatewayIntentBits, Partials } = require('discord.js');
  const c = /** @type {any} */ (defaultCreateClient('exemple'));
  try {
    for (const n of INTENTS) assert.ok(c.options.intents.has(/** @type {any} */ (GatewayIntentBits)[n]), n);
    for (const n of PARTIALS) assert.ok(c.options.partials.includes(/** @type {any} */ (Partials)[n]), n);
    assert.deepEqual(c.options.allowedMentions, { parse: [], repliedUser: false });
    assert.equal(c.isReady(), false);
  } finally {
    await c.destroy();
  }
});

test('start: each enabled persona logs in with its own token, bot users are registered, ready comes first, tokens are never logged', async () => {
  const { world, events, people, lines, gw } = await setup();
  assert.equal(world.logins.get('exemple'), FAKE_TOKENS.exemple);
  assert.equal(world.logins.get('lea-bot'), FAKE_TOKENS['lea-bot']);
  assert.deepEqual(events[0], { type: 'ready', botUserIds: { exemple: IDS.botCamille, 'lea-bot': IDS.botLea } });
  assert.equal(people.classify(IDS.botLea).kind, 'persona');
  assert.equal(gw.guildEmojis().get('zebre')?.id, '700000000000000001');
  assert.deepEqual(gw.status(), { clients: 2, ready: 2, dryRun: false, bootstrapped: 3, refills: 0, guild: true });
  for (const t of Object.values(FAKE_TOKENS)) assert.ok(lines.every((l) => !l.includes(t)), 'token in the log');
});

test('start: a failed login or a persona without token leaves the others working; no client at all throws', async () => {
  const config = makeConfig({
    personas: [
      { version: 2, id: 'exemple', enabled: true, personId: 'camille' },
      { version: 2, id: 'lea-bot', enabled: true, personId: 'lea' },
      { version: 2, id: 'autre', enabled: true, personId: 'sam' },
      { version: 2, id: 'eteint', enabled: false, personId: 'alex' },
    ],
  });
  const { gw, lines, world } = await setup({ config, beforeStart: (w) => w.failLogin.add('lea-bot') });
  assert.deepEqual([...world.logins.keys()], ['exemple']);
  assert.equal(gw.status().ready, 1);
  assert.ok(lines.some((l) => l.includes('connexion Discord échouée') && l.includes('lea-bot')));
  assert.ok(lines.some((l) => l.includes('sans token Discord') && l.includes('autre')));

  const none = await setup({ config, start: false, beforeStart: (w) => ['exemple', 'lea-bot'].forEach((p) => w.failLogin.add(p)) });
  await assert.rejects(none.gw.start(() => {}), /aucun client Discord connecté/);
});

test('dedupe: a message received by every client is handed on once', async () => {
  const { world, events, transcripts, gw } = await setup();
  events.length = 0;
  const m = world.post({ content: 'yo la team' });
  world.deliver(m);
  world.deliver(m); // a gateway replay
  await gw.idle();
  const msgs = ofType(events, 'message');
  assert.equal(msgs.length, 1);
  const t = turnOf(msgs[0]);
  assert.equal(t.id, m.id);
  assert.equal(t.author.personId, 'alex');
  assert.equal(/** @type {any} */ (msgs[0]).bootstrap, undefined);
  assert.deepEqual(tr(transcripts).undecided().map((x) => x.id), [m.id]);
  assert.ok(Number(tr(transcripts).get(m.id)?.seq) > 0);
});

test('Dedupe: keys pass once; reaction states pass only when they change (toggles are not duplicates)', () => {
  const d = new Dedupe(3);
  assert.equal(d.first('a'), true);
  assert.equal(d.first('a'), false);
  for (const k of ['b', 'c', 'd']) d.first(k);
  assert.equal(d.first('a'), true, 'evicted after max keys');
  assert.equal(d.reaction('m', 'u', '😂', true), true);
  assert.equal(d.reaction('m', 'u', '😂', true), false);
  assert.equal(d.reaction('m', 'u', '😂', false), true);
  assert.equal(d.reaction('m', 'u', '😂', true), true);
});

test('failover: a disconnected client is covered by the others; reads fall back to the next client, "not found" does not', async () => {
  const { world, events, gw } = await setup();
  events.length = 0;
  world.disconnect('exemple');
  const m = world.post({ content: 'il y a quelqu’un ?' });
  world.deliver(m);
  await gw.idle();
  assert.equal(ofType(events, 'message').length, 1);
  assert.equal(gw.status().ready, 1);

  const fresh = await setup();
  fresh.world.post({ content: 'un' });
  fresh.world.failReads.add('exemple');
  fresh.world.fetches.length = 0;
  const hist = await fresh.gw.fetchHistory(CH.spam, { limit: 10 });
  assert.equal(hist.length, 1);
  assert.deepEqual(fresh.world.fetches.map((f) => f.personaId), ['exemple', 'lea-bot']);
  fresh.world.failReads.clear();
  fresh.world.fetches.length = 0;
  assert.equal(await fresh.gw.fetchMessage(CH.spam, '1234567890123456789'), null);
  assert.equal(fresh.world.fetches.length, 1, 'a missing message is not asked again from another client');
});

test('bootstrap: history is merged first; live events of the channel wait for it, keep their order and their tick', async () => {
  /** @type {string[]} */
  const old = [];
  const { world, events, transcripts, gw, sink } = await setup({
    start: false,
    beforeStart: (w) => {
      old.push(w.post({ content: 'vieux 1' }).id, w.post({ content: 'vieux 2' }).id);
    },
  });
  const gate = deferred();
  world.fetchGate = gate.promise;
  const starting = gw.start(sink);
  await waitFor(() => world.fetches.some((f) => f.channelId === CH.spam));
  const live = world.post({ content: 'quelqu’un est là ?' });
  world.deliver(live); // arrives while spam's history is being fetched: buffered
  world.typingStart(CH.spam, IDS.sam); // stale by the time the channel is released: dropped
  gate.resolve();
  await starting;
  await gw.idle();

  const spamLog = events.flatMap((e) => {
    if (e.type === 'bootstrap' && e.channelId === CH.spam) return [['bootstrap', ...e.ids]];
    if (e.type === 'message' && e.turn.channelId === CH.spam) return [['message', e.turn.id, e.bootstrap === true]];
    return [];
  });
  assert.deepEqual(spamLog, [['bootstrap', old[0], old[1]], ['message', live.id, false]], 'the live message is left out of the merge');
  assert.equal(ofType(events, 'typing').length, 0);
  const t = tr(transcripts);
  assert.deepEqual(t.turns().map((x) => x.id), [...old, live.id]);
  assert.deepEqual(t.undecided().map((x) => x.id), [live.id], 'history is decided, the live message is not');
});

test('bootstrap: gap fill from lastSeenId takes the newest gapFillMax messages after it, page by page; no lastSeenId → last bootstrapFetch', async () => {
  const config = makeConfig({ global: { transcript: { gapFillMax: 150, bootstrapFetch: 100 } } });
  /** @type {string[]} */
  const ids = [];
  const { world, transcripts, store, events } = await setup({
    config,
    beforeStart: (w, st) => {
      for (let i = 0; i < 260; i++) ids.push(w.post({ content: `m${i}` }).id);
      for (let i = 0; i < 120; i++) w.post({ channelId: CH.otherSpam, content: `o${i}` });
      /** @type {import('../../src/store/repos').Store} */ (st).channels.setLastSeen(CH.spam, ids[99]);
    },
  });
  const spam = /** @type {TranscriptStore} */ (transcripts).get(CH.spam).turns();
  assert.equal(spam.length, 150);
  assert.equal(spam[0].id, ids[110]);
  assert.equal(spam[149].id, ids[259]);
  const pages = world.fetches.filter((f) => f.channelId === CH.spam).map((f) => f.opts);
  assert.deepEqual(pages, [{ limit: 100 }, { limit: 50, before: ids[160] }]);
  assert.equal(/** @type {import('../../src/store/repos').Store} */ (store).channels.get(CH.spam)?.lastSeenId, ids[259]);
  assert.equal(/** @type {TranscriptStore} */ (transcripts).get(CH.otherSpam).turns().length, 100);
  assert.deepEqual(ofType(events, 'bootstrap').map((e) => [e.channelId, e.ids.length]), [[CH.spam, 150], [CH.otherSpam, 100], [CH.thread, 0]]);
});

test('fetchRecent stops at the cursor and returns ascending ids', async () => {
  const world = new FakeWorld();
  const ids = Array.from({ length: 7 }, (_, i) => world.post({ content: `x${i}` }).id);
  const ch = world.client('exemple', IDS.botCamille).channelView(CH.spam);
  assert.deepEqual((await fetchRecent(ch, { limit: 50, after: ids[2] })).map((m) => m.id), ids.slice(3));
  assert.deepEqual((await fetchRecent(ch, { limit: 3 })).map((m) => m.id), ids.slice(4));
});

test('bootstrap covers allowed channels and active threads only; events of ignored channels are dropped', async () => {
  const { world, events, transcripts, gw, director } = await setup({
    beforeStart: (w) => {
      w.post({ channelId: CH.thread, content: 'dans le fil' });
      w.post({ channelId: CH.general, content: 'ailleurs' });
    },
  });
  const fetched = new Set(world.fetches.map((f) => f.channelId));
  assert.deepEqual([...fetched].sort(), [CH.spam, CH.thread, CH.otherSpam].sort());
  assert.equal(tr(transcripts, CH.thread).turns()[0]?.parentId, CH.spam);
  assert.deepEqual(director?.channels.map((c) => [c.id, c.name, c.parentId, c.parentName, c.isThread]), [
    [CH.spam, 'spam-de-bots', null, null, false],
    [CH.otherSpam, 'autre-spam', null, null, false],
    [CH.thread, 'spam-fil', CH.spam, 'spam-de-bots', true],
  ]);
  assert.deepEqual(gw.channelInfo(CH.thread), { name: 'spam-fil', parentName: 'spam-de-bots', isThread: true });

  events.length = 0;
  world.deliver(world.post({ channelId: CH.general, content: 'salut le général' }));
  await gw.idle();
  assert.equal(events.length, 0);
  assert.equal(/** @type {TranscriptStore} */ (transcripts).has(CH.general), false);
});

test('anchors: a reply target outside the batch is fetched once and cached as an anchor (excerpt filled, not in the window)', async () => {
  const config = makeConfig({ global: { transcript: { bootstrapFetch: 2 } } });
  /** @type {Record<string, string>} */
  const id = {};
  const { world, transcripts, gw } = await setup({
    config,
    beforeStart: (w) => {
      id.a = w.post({ content: 'vieux message cité' }).id;
      id.x = w.post({ content: 'remplissage' }).id;
      id.b = w.post({ content: 'je réponds', replyTo: id.a }).id;
    },
  });
  const tr = /** @type {TranscriptStore} */ (transcripts).get(CH.spam);
  assert.equal(tr.get(id.a)?.seq, 0);
  assert.equal(tr.window().some((t) => t.id === id.a), false);
  assert.equal(tr.get(id.b)?.replyTo?.excerpt, 'vieux message cité');
  const single = () => world.fetches.filter((f) => f.opts === id.a).length;
  assert.equal(single(), 1);

  const c = world.post({ content: 'moi aussi', replyTo: id.a });
  world.deliver(c);
  await gw.idle();
  assert.equal(single(), 1, 'never fetched twice');
  assert.equal(tr.get(c.id)?.replyTo?.excerpt, 'vieux message cité');
});

test('edits: a content edit is an edit event, an embed-only update has contentChanged false, each once', async () => {
  const { world, events, gw } = await setup();
  const m = world.post({ content: 'regarde https://example.com/page' });
  world.deliver(m);
  await gw.idle();
  events.length = 0;
  world.update(m.id, { embeds: [{ url: 'https://example.com/page', title: 'Une page' }], userEdit: false });
  await gw.idle();
  world.update(m.id, { content: 'regarde ça https://example.com/page' });
  await gw.idle();
  const edits = ofType(events, 'edit');
  assert.equal(edits.length, 2);
  assert.equal(/** @type {any} */ (edits[0]).contentChanged, false);
  assert.match(turnOf(edits[0]).text, /\[lien example\.com : « Une page »\]/);
  assert.equal(/** @type {any} */ (edits[1]).contentChanged, true);
  assert.match(turnOf(edits[1]).text, /^regarde ça/);
});

test('deletes: tombstone + delete event once; a human deleting a persona message mutes that persona in the channel', async () => {
  const { world, events, transcripts, store, clock, gw } = await setup();
  const bot = world.post({ author: IDS.botCamille, bot: true, content: 'ouais grave' });
  const human = world.post({ author: IDS.sam, content: 'bof' });
  world.deliver(bot);
  world.deliver(human);
  await gw.idle();
  events.length = 0;
  world.remove(human.id);
  await gw.idle();
  const s = /** @type {import('../../src/store/repos').Store} */ (store);
  assert.equal(s.mutes.isMuted({ personaId: 'exemple', channelId: CH.spam }, clock.now()), null);
  world.remove(bot.id);
  await gw.idle();
  assert.deepEqual(ofType(events, 'delete'), [{ type: 'delete', channelId: CH.spam, id: human.id }, { type: 'delete', channelId: CH.spam, id: bot.id }]);
  const tr = /** @type {TranscriptStore} */ (transcripts).get(CH.spam);
  assert.equal(tr.get(bot.id)?.deleted, true);
  assert.equal(tr.get(bot.id)?.text, '');
  assert.equal(s.turns.get(bot.id)?.turn.text, '');
  assert.equal(s.mutes.isMuted({ personaId: 'exemple', channelId: CH.spam }, clock.now())?.scope, `persona:exemple|channel:${CH.spam}`);
  assert.equal(s.mutes.isMuted({ personaId: 'lea-bot', channelId: CH.spam }, clock.now()), null);
});

test('reactions: deduplicated by state across clients, toggles pass; the twin’s 🛑 mutes his bot in the channel', async () => {
  const { world, events, transcripts, store, clock, gw } = await setup();
  const bot = world.post({ author: IDS.botCamille, bot: true, content: 'mdr' });
  world.deliver(bot);
  await gw.idle();
  events.length = 0;
  world.react(bot.id, IDS.alex, '😂', true);
  world.react(bot.id, IDS.alex, '😂', false);
  world.react(bot.id, IDS.alex, '😂', true);
  world.react(bot.id, IDS.sam, { id: '700000000000000001', name: 'zebre' }, true);
  await gw.idle();
  assert.deepEqual(ofType(events, 'reaction').map((e) => [/** @type {any} */ (e).key, /** @type {any} */ (e).add]), [['😂', true], ['😂', false], ['😂', true], [':zebre:', true]]);
  const tr = /** @type {TranscriptStore} */ (transcripts).get(CH.spam);
  assert.deepEqual(tr.get(bot.id)?.reactions.map((r) => [r.key, r.count]), [['😂', 1], [':zebre:', 1]]);

  const s = /** @type {import('../../src/store/repos').Store} */ (store);
  world.react(bot.id, IDS.alex, '🛑', true); // not the twin
  await gw.idle();
  assert.equal(s.mutes.isMuted({ personaId: 'exemple', channelId: CH.spam }, clock.now()), null);
  world.react(bot.id, IDS.camille, '🛑', true); // the twin
  await gw.idle();
  assert.ok(s.mutes.isMuted({ personaId: 'exemple', channelId: CH.spam }, clock.now()));
});

test('typing: a human typing is handed on once; our bots and external bots are ignored', async () => {
  const { world, events, gw } = await setup();
  events.length = 0;
  world.typingStart(CH.spam, IDS.sam);
  world.typingStart(CH.spam, IDS.botLea, { bot: true });
  world.typingStart(CH.general, IDS.sam);
  await gw.idle();
  const t = ofType(events, 'typing');
  assert.equal(t.length, 1);
  assert.deepEqual({ ...t[0], ts: 0 }, { type: 'typing', channelId: CH.spam, userId: IDS.sam, ts: 0 });
});

test('own messages come back with the claim nonce: from another client, before the REST response, or hashed', async () => {
  const { world, events, gw } = await setup();
  events.length = 0;
  const r = await gw.send('exemple', CH.spam, { content: 'ok', nonce: 'c_1.0', mentionUserIds: [], replyPing: false });
  const echo1 = /** @type {any} */ (world.messages.get(r.id));
  world.deliver({ ...echo1, nonce: null }, { only: ['lea-bot'] }); // another bot's client does not see the nonce
  await gw.idle();

  const gate = deferred();
  world.sendGate = gate.promise;
  const pending = gw.send('exemple', CH.spam, { content: 'deux', nonce: 'c_2.0', mentionUserIds: [], replyPing: false });
  await waitFor(() => world.sent.length === 2);
  world.deliver({ .../** @type {any} */ (world.messages.get(world.sent[1].id)), nonce: null }); // the echo before the REST response
  await gw.idle();
  gate.resolve();
  await pending;
  world.sendGate = null;

  const long = `c_${'x'.repeat(40)}.0`;
  const r3 = await gw.send('exemple', CH.spam, { content: 'trois', nonce: long, mentionUserIds: [], replyPing: false });
  assert.ok(String(world.sent[2].payload.nonce).length <= 25);
  world.deliver(/** @type {any} */ (world.messages.get(r3.id))); // carries the hashed nonce
  await gw.idle();

  const turns = ofType(events, 'message').map(turnOf);
  assert.deepEqual(turns.map((t) => [t.author.kind, t.author.personaId, t.nonce]), [
    ['persona', 'exemple', 'c_1.0'], ['persona', 'exemple', 'c_2.0'], ['persona', 'exemple', long],
  ]);
});

test('admin: owner commands in the control channel are answered there and never stored; @bot info answers from that bot; kill phrase mutes', async () => {
  const { world, events, transcripts, store, clock, gw } = await setup();
  events.length = 0;
  const s = /** @type {import('../../src/store/repos').Store} */ (store);
  const tr = /** @type {TranscriptStore} */ (transcripts).get(CH.spam);

  world.deliver(world.post({ channelId: CH.control, author: IDS.alex, content: 'pb mute exemple 30m' }));
  await gw.idle();
  assert.equal(world.sent.length, 1);
  assert.equal(world.sent[0].channelId, CH.control);
  assert.match(world.sent[0].payload.content, /^muet : exemple partout jusqu'à/);
  assert.deepEqual(world.sent[0].payload.allowedMentions, { parse: [], users: [], repliedUser: false });
  assert.ok(s.mutes.isMuted({ personaId: 'exemple', channelId: CH.spam }, clock.now()));
  assert.equal(events.length, 0);

  world.deliver(world.post({ author: IDS.sam, content: 'pb mute all' })); // not an owner: plain chat
  await gw.idle();
  assert.equal(world.sent.length, 1);
  assert.equal(turnOf(events[0]).isCommand, false);

  const info = world.post({ author: IDS.sam, content: `<@${IDS.botLea}> info` });
  world.deliver(info);
  await gw.idle();
  assert.equal(world.sent.length, 2);
  assert.equal(world.sent[1].personaId, 'lea-bot');
  assert.match(world.sent[1].payload.content, /^lea-bot \(bot de Léa\) · activé · mode realistic/);
  assert.equal(tr.get(info.id)?.isCommand, true);
  world.deliver(/** @type {any} */ (world.messages.get(world.sent[1].id))); // the reply's echo
  await gw.idle();
  assert.equal(tr.has(world.sent[1].id), false, 'operator messages are never ingested');
  world.remove(world.sent[1].id, { partial: false });
  await gw.idle();
  assert.equal(s.mutes.isMuted({ personaId: 'lea-bot', channelId: CH.spam }, clock.now()), null, 'deleting an operator message is no kill switch');

  const kill = world.post({ author: IDS.sam, content: 'bon les bots taisez-vous' });
  world.deliver(kill);
  await gw.idle();
  assert.equal(s.mutes.isMuted({ channelId: CH.spam }, clock.now())?.scope, `channel:${CH.spam}`);
  assert.equal(tr.has(kill.id), true, 'a kill phrase is still a turn');
});

test('dryRun: nothing visible is sent; send returns a dry id; operator replies only in the control channel', async () => {
  const { world, gw } = await setup({ config: makeConfig({ dryRun: true }) });
  const r = await gw.send('exemple', CH.spam, { content: 'coucou', nonce: 'c_9.0', mentionUserIds: [], replyPing: false });
  assert.equal(r.id, 'dry-c_9.0');
  await gw.react('exemple', CH.spam, '1', '😂');
  await gw.sendTyping('exemple', CH.spam);
  await gw.setStatus('exemple', 'idle');
  assert.deepEqual([world.sent.length, world.reacts.length, world.typing.length, world.presence.length], [0, 0, 0, 0]);

  world.deliver(world.post({ author: IDS.sam, content: `<@${IDS.botLea}> info` }));
  world.deliver(world.post({ channelId: CH.control, author: IDS.alex, content: 'pb statut' }));
  await gw.idle();
  assert.deepEqual(world.sent.map((x) => x.channelId), [CH.control]);
  assert.match(world.sent[0].payload.content, /^statut : 2\/2 clients connectés · dryRun oui/);
});

test('other guilds and DMs are ignored', async () => {
  const otherChannel = '900000000000000201';
  const { world, events, gw } = await setup({
    beforeStart: (w) => w.addChannel({ id: otherChannel, name: 'spam-ailleurs', guildId: OTHER_GUILD }),
  });
  events.length = 0;
  world.deliver(world.post({ channelId: otherChannel, content: 'autre serveur' }));
  const dm = world.post({ content: 'en privé' });
  /** @type {any} */ (dm).guildId = null;
  world.deliver(dm);
  await gw.idle();
  assert.equal(events.length, 0);
});

test('a bare onEvent target: history comes as message events flagged bootstrap; edits are judged from Discord’s old/new', async () => {
  const { world, events, gw } = await setup({ plain: true, beforeStart: (w) => void w.post({ content: 'historique' }) });
  const boot = ofType(events, 'message');
  assert.equal(boot.length, 1);
  assert.equal(/** @type {any} */ (boot[0]).bootstrap, true);
  events.length = 0;
  const m = world.post({ content: 'live' });
  world.deliver(m);
  await gw.idle();
  world.update(m.id, { content: 'live corrigé' });
  await gw.idle();
  assert.deepEqual(events.map((e) => e.type), ['message', 'edit']);
  assert.equal(turnOf(events[0]).seq, 0);
  assert.equal(/** @type {any} */ (events[1]).contentChanged, true);
});

test('stop: typing loops end and every client is destroyed', async () => {
  const { world, clock, gw } = await setup();
  await gw.startTyping('exemple', CH.spam);
  assert.equal(world.typing.length, 1);
  await gw.stop();
  await clock.advanceBy(30_000);
  assert.equal(world.typing.length, 1);
  assert.ok([...world.clients.values()].every((c) => c.destroyed));
  world.deliver(world.post({ content: 'après arrêt' }));
});

test('a class instance (like core/director.js) is a target: methods bound, its TranscriptStore read by the gateway', async () => {
  const config = makeConfig();
  const world = new FakeWorld();
  const clock = new VirtualClock(world.now);
  const store = openMemoryStore();
  class MiniDirector {
    constructor() {
      this.transcripts = new TranscriptStore({ store, cfg: config.global.transcript, now: () => clock.now() });
      /** @type {string[]} */
      this.seen = [];
    }

    /** @param {CoreEvent} ev */
    async onEvent(ev) {
      this.seen.push(ev.type);
      if (ev.type === 'message') this.transcripts.get(ev.turn.channelId).upsert(ev.turn);
    }

    /** @param {string} channelId @param {Turn[]} turns */
    async bootstrap(channelId, turns) {
      this.seen.push(`bootstrap:${turns.length}`);
      return this.transcripts.bootstrap(channelId, turns);
    }
  }
  const d = new MiniDirector();
  assert.equal(toTarget(d).transcripts, d.transcripts);
  assert.equal(toTarget(() => {}).bootstrap, undefined);
  assert.throws(() => toTarget(/** @type {any} */ ({})), /onEvent/);
  const quoted = world.post({ content: 'déjà là' });
  const gw = createGateway({ config, people: makePeople(config), clock, store, createClient: (p) => world.client(p, USERS[p]) });
  await gw.start(d);
  const reply = world.post({ content: 'je cite', replyTo: quoted.id });
  world.deliver(reply);
  await gw.idle();
  assert.deepEqual(d.seen, ['ready', 'bootstrap:1', 'bootstrap:0', 'bootstrap:0', 'message']);
  assert.equal(d.transcripts.get(CH.spam).get(reply.id)?.replyTo?.excerpt, 'déjà là', 'excerpt read from the target’s transcript');
  assert.equal(store.channels.get(CH.spam)?.name, 'spam-de-bots', 'no registerChannel: names go to the store');
});

test('isContentChange follows the transcript rule: raw text, or a visible change with a new editedTs', () => {
  const base = /** @type {Turn} */ ({ textRaw: 'a https://x.fr', text: 'a [lien x.fr]', editedTs: null, media: [{ kind: 'link', label: '[lien x.fr]' }] });
  assert.equal(isContentChange(base, { ...base, textRaw: 'b https://x.fr' }), true);
  assert.equal(isContentChange(base, { ...base, text: 'a [lien x.fr : « T »]', media: [{ kind: 'link', label: '[lien x.fr : « T »]' }] }), false, 'embed only');
  assert.equal(isContentChange(base, { ...base, text: 'a', media: [], editedTs: 5 }), true, 'attachment removed by an edit');
});

test('start: a login that never settles does not hold the others past readyTimeoutMs; the late client joins with a new ready', { timeout: 10_000 }, async () => {
  const gate = deferred();
  const { world, clock, events, gw, sink } = await setup({ start: false, beforeStart: (w) => void w.loginGates.set('lea-bot', gate.promise) });
  const starting = gw.start(sink);
  await waitFor(() => world.clients.get('exemple')?.connected);
  await clock.advanceBy(5000); // readyTimeoutMs of setup()
  await starting;
  await gw.idle();
  assert.equal(gw.status().ready, 1);
  assert.equal(gw.status().bootstrapped, 3, 'history merged with the clients that are up');
  events.length = 0;
  const m = world.post({ content: 'ça marche quand même' });
  world.deliver(m);
  await gw.idle();
  assert.deepEqual(ofType(events, 'message').map((e) => turnOf(e).id), [m.id], 'live events are not held back');

  gate.resolve();
  await waitFor(() => gw.status().ready === 2);
  assert.deepEqual(ofType(events, 'ready').at(-1), { type: 'ready', botUserIds: { exemple: IDS.botCamille, 'lea-bot': IDS.botLea } });
});

test('bootstrap: a message whose live event comes in while the reply anchors are fetched stays live (keeps its tick)', async () => {
  const config = makeConfig({ global: { transcript: { bootstrapFetch: 2 } } });
  /** @type {Record<string, string>} */
  const id = {};
  const { world, events, transcripts, gw, sink } = await setup({
    config,
    start: false,
    beforeStart: (w) => {
      id.a = w.post({ content: 'vieux message cité' }).id;
      w.post({ content: 'remplissage' });
      id.b = w.post({ content: 'je réponds', replyTo: id.a }).id;
    },
  });
  const history = deferred();
  const anchor = deferred();
  world.fetchGate = history.promise;
  const starting = gw.start(sink);
  await waitFor(() => world.fetches.some((f) => f.channelId === CH.spam));
  const live = world.post({ content: 'quelqu’un ?' }); // in the page the history fetch returns…
  world.fetchGate = anchor.promise;
  history.resolve();
  await waitFor(() => world.fetches.some((f) => f.opts === id.a));
  world.deliver(live); // …but its live event only comes while the anchor is being fetched
  anchor.resolve();
  await starting;
  await gw.idle();

  const spamLog = events.flatMap((e) => {
    if (e.type === 'bootstrap' && e.channelId === CH.spam) return [['bootstrap', ...e.ids]];
    if (e.type === 'message' && e.turn.channelId === CH.spam) return [['message', e.turn.id, e.bootstrap === true]];
    return [];
  });
  assert.deepEqual(spamLog, [['bootstrap', id.b], ['message', live.id, false]]);
  assert.deepEqual(tr(transcripts).undecided().map((x) => x.id), [live.id]);
});

test('operator messages (@silent flag): not turns when read back from the history after a restart, nor live without a known nonce; deleting one mutes nobody', async () => {
  /** @type {Record<string, string>} */
  const id = {};
  const { world, events, transcripts, store, clock, gw } = await setup({
    beforeStart: (w) => {
      id.ask = w.post({ author: IDS.sam, content: `<@${IDS.botLea}> info` }).id;
      id.reply = w.post({ author: IDS.botLea, bot: true, content: 'lea-bot (bot de Léa) · activé', flags: 4096 }).id;
      id.bot = w.post({ author: IDS.botLea, bot: true, content: 'un vrai message du bot' }).id;
    },
  });
  const t = tr(transcripts);
  assert.deepEqual(t.turns().map((x) => x.id), [id.ask, id.bot]);
  assert.equal(t.get(id.ask)?.isCommand, true);

  events.length = 0;
  const old = world.post({ author: IDS.botCamille, bot: true, content: 'exemple · activé', flags: 4096 }); // an earlier run's reply
  world.deliver(old);
  await gw.idle();
  assert.equal(ofType(events, 'message').length, 0);
  world.remove(old.id, { partial: false });
  await gw.idle();
  const s = /** @type {import('../../src/store/repos').Store} */ (store);
  assert.equal(s.mutes.isMuted({ personaId: 'exemple', channelId: CH.spam }, clock.now()), null);

  world.deliver(world.post({ author: IDS.sam, content: `<@${IDS.botCamille}> info` }));
  await gw.idle();
  assert.equal(world.sent.at(-1)?.payload.flags, 4096, 'every operator message is flagged');
  const part = await gw.send('exemple', CH.spam, { content: 'ok', nonce: 'c_5.0', mentionUserIds: [], replyPing: false });
  assert.equal(/** @type {any} */ (world.messages.get(part.id)).flags, 0, 'persona parts never are');
});

test('announceBudget posts the §13.2 line in the control channel (dryRun included), as an operator message', async () => {
  const { world, gw } = await setup({ config: makeConfig({ dryRun: true }) });
  assert.equal(await gw.announceBudget({ level: 1, prev: 0, usdToday: 1.2, dailyUsd: 1.5 }), true);
  assert.deepEqual(world.sent.map((x) => x.channelId), [CH.control]);
  assert.match(world.sent[0].payload.content, /^budget LLM : le palier monte à 1 \(bavardage × 0,5\)/);
  assert.deepEqual(world.sent[0].payload.allowedMentions, { parse: [], users: [], repliedUser: false });
  assert.equal(world.sent[0].payload.flags, 4096);
});

test('bulk delete (a moderator purge): one delete event per message, once', async () => {
  const { world, events, transcripts, gw } = await setup();
  const a = world.post({ author: IDS.sam, content: 'un' });
  const b = world.post({ author: IDS.sam, content: 'deux' });
  world.deliver(a);
  world.deliver(b);
  await gw.idle();
  events.length = 0;
  world.removeBulk([a.id, b.id]);
  await gw.idle();
  assert.deepEqual(ofType(events, 'delete').map((e) => /** @type {any} */ (e).id), [a.id, b.id]);
  assert.equal(tr(transcripts).get(a.id)?.deleted, true);
});

test('activity: a message of a channel the engine does not process reaches onActivity only (ids, time); our bots’ posts there do not', async () => {
  const { world, events, gw, director, transcripts } = await setup({ start: false });
  /** @type {{ channelId: string, userId: string, ts: number, bot: boolean }[]} */
  const activity = [];
  await gw.start({ ...(/** @type {ReturnType<typeof fakeDirector>} */ (director)), onActivity: (ev) => void activity.push(ev) });
  await gw.idle();
  events.length = 0;
  const human = world.post({ channelId: CH.general, author: IDS.sam, content: 'salut le général' });
  world.deliver(human);
  world.deliver(world.post({ channelId: CH.general, author: IDS.botCamille, bot: true, content: 'message opérateur' }));
  await gw.idle();
  assert.deepEqual(activity, [{ channelId: CH.general, userId: IDS.sam, ts: human.createdTimestamp, bot: false }]);
  assert.equal(events.length, 0, 'never a turn');
  assert.equal(/** @type {TranscriptStore} */ (transcripts).has(CH.general), false);
  world.deliver(world.post({ author: IDS.sam, content: 'dans le spam' }));
  await gw.idle();
  assert.equal(activity.length, 1, 'an allowed channel gives a turn, not activity');
  assert.equal(ofType(events, 'message').length, 1);
  assert.equal(toTarget({ onEvent() {}, onActivity() {} }).onActivity !== undefined, true);
});

test('Lanes: nothing runs before the plan; unplanned channels are released at plan time, planned ones on release()', async () => {
  const lanes = new Lanes();
  /** @type {string[]} */
  const ran = [];
  /** @param {string} name @param {string|null} [messageId] @param {boolean} [ephemeral] */
  const job = (name, messageId = null, ephemeral = false) => ({ messageId, ephemeral, run: async () => void ran.push(name) });
  lanes.push('a', job('a1', 'm1'));
  lanes.push('b', job('b1'));
  lanes.push('a', job('a-typing', null, true));
  await lanes.idle();
  assert.deepEqual(ran, []);
  assert.deepEqual([...lanes.pendingMessageIds('a')], ['m1']);
  lanes.plan(['a']);
  await lanes.idle();
  assert.deepEqual(ran, ['b1']);
  lanes.push('a', job('a2'));
  lanes.release('a');
  await lanes.idle();
  assert.deepEqual(ran, ['b1', 'a1', 'a2']);
});

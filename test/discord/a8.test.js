'use strict';
/**
 * AMENDMENTS A8 on the Discord side: the gap fill after a new session (A8.8), `pb forget` through Memory.forget
 * (A8.9), case-insensitive `pb mode`, and the guild emojis loaded again after a failed first load. Mocked discord.js
 * clients only (helpers.js): no connection, no token.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createGateway } = require('../../src/discord/gateway');
const { createAdmin, readModeOverrides } = require('../../src/discord/admin');
const { TranscriptStore } = require('../../src/core/transcript');
const { VirtualClock } = require('../../src/core/clock');
const { openMemoryStore } = require('../../src/store/db');
const { FakeWorld, CH, IDS, makeConfig, makePeople, captureLog } = require('./helpers');

/** @typedef {import('../../src/types').CoreEvent} CoreEvent */
/** @typedef {import('../../src/types').Turn} Turn */

const USERS = /** @type {Record<string, string>} */ ({ exemple: IDS.botCamille, 'lea-bot': IDS.botLea });

/** A Director-like target that applies events to its TranscriptStore and records the bootstrap merges. */
async function setup() {
  const config = makeConfig();
  const world = new FakeWorld();
  const clock = new VirtualClock(world.now);
  const people = makePeople(config);
  const store = openMemoryStore();
  const transcripts = new TranscriptStore({ store, cfg: config.global.transcript, now: () => clock.now() });
  const { lines, log } = captureLog();
  /** @type {{ channelId: string, ids: string[] }[]} */
  const merges = [];
  /** @type {string[]} */
  const live = [];
  const target = {
    transcripts,
    /** @param {CoreEvent} ev */
    onEvent(ev) {
      if (ev.type === 'message') {
        live.push(ev.turn.id);
        transcripts.get(ev.turn.channelId).upsert(ev.turn);
      }
    },
    /** @param {string} channelId @param {Turn[]} turns */
    async bootstrap(channelId, turns) {
      merges.push({ channelId, ids: turns.map((t) => t.id) });
      return transcripts.bootstrap(channelId, turns);
    },
  };
  const gw = createGateway({ config, people, clock, log, store, readyTimeoutMs: 5000, createClient: (p) => world.client(p, USERS[p]) });
  await gw.start(target);
  await gw.idle();
  merges.length = 0;
  return { world, clock, gw, store, transcripts, lines, merges, live };
}

/**
 * The client of a persona drops off the gateway and comes back with a NEW session (discord.js re-identifies and emits
 * shardReady again).
 * @param {FakeWorld} world @param {string} personaId
 */
function newSession(world, personaId) {
  const c = /** @type {import('./helpers').FakeClient} */ (world.clients.get(personaId));
  c.connected = true;
  c.emit('shardReady', 0, new Set());
}

test('A8.8: every client lost the gateway, one comes back with a new session → the allowed channels are filled again', async () => {
  const { world, gw, merges, live, transcripts, lines } = await setup();
  const before = world.post({ content: 'avant la coupure' });
  world.deliver(before);
  await gw.idle();
  world.disconnect('exemple');
  world.disconnect('lea-bot');
  // sent while no client listened: lost for the live path
  const missed = [world.post({ content: 'pendant la coupure 1' }), world.post({ content: 'pendant la coupure 2' })];
  newSession(world, 'exemple');
  // a live message of the new session, arriving during the fill: buffered, merged after the history, keeps its tick
  const after = world.post({ content: 'après la coupure' });
  world.deliver(after);
  await gw.idle(); // waits for the pass the new session started
  const spam = merges.filter((m) => m.channelId === CH.spam);
  assert.equal(spam.length, 1, 'one gap fill pass');
  assert.deepEqual(spam[0].ids, missed.map((m) => m.id), 'the gap, without the live message nor what was known');
  assert.deepEqual(transcripts.get(CH.spam).turns().map((t) => t.id).slice(-4), [before.id, ...missed.map((m) => m.id), after.id]);
  assert.ok(live.includes(after.id));
  assert.equal(gw.status().refills, 1);
  // an explicit pass finds nothing new
  await gw.refill();
  assert.deepEqual(merges.filter((m) => m.channelId === CH.spam).at(-1)?.ids, []);
  assert.equal(gw.status().refills, 2);
  assert.ok(lines.some((l) => /nouvelle session sans autre client connecté/.test(l)));
  assert.ok(lines.every((l) => !/pendant la coupure/.test(l)), 'no message text in the logs');
});

test('A8.8: a new session while another client stayed connected needs no gap fill', async () => {
  const { world, gw, merges, lines } = await setup();
  world.disconnect('exemple');
  world.deliver(world.post({ content: 'reçu par lea-bot' }));
  newSession(world, 'exemple');
  await gw.idle();
  assert.equal(merges.length, 0);
  assert.equal(gw.status().refills, 0);
  assert.ok(lines.some((l) => /trou couvert par les autres clients/.test(l)));

  // a resumed session (shardResume: Discord replays what was missed) is not a new session either
  world.disconnect('lea-bot');
  const c = /** @type {any} */ (world.clients.get('lea-bot'));
  c.connected = true;
  c.emit('shardResume', 0, 3);
  await gw.idle();
  assert.equal(gw.status().refills, 0);
});

test('A8.9: `pb forget` goes through Memory.forget when the gateway is given the memory', async () => {
  const config = makeConfig();
  const people = makePeople(config);
  const clock = new VirtualClock(Date.UTC(2026, 9, 9, 19, 42));
  /** @type {string[]} */
  const forgotten = [];
  /** @type {string[]} */
  const replies = [];
  const admin = createAdmin({
    config, store: openMemoryStore(), people, clock,
    reply: async (_ch, content) => void replies.push(content),
    memory: { forget: (who) => { forgotten.push(who); return 3; } },
  });
  const msg = (/** @type {string} */ content) => ({
    id: '1', channelId: CH.spam, channelName: 'spam-de-bots', allowed: true, control: false, authorId: IDS.alex, authorIsBot: false, content,
  });
  await admin.onMessage(msg('pb forget Sam'));
  await admin.onMessage(msg('pb forget all'));
  assert.deepEqual(forgotten, ['sam', 'all']);
  assert.deepEqual(replies, ['3 fait(s) oublié(s) sur Sam', 'mémoire effacée : 3 fait(s) et engagements des bots oubliés']);

  // the gateway hands its memory to its admin
  const world = new FakeWorld();
  const gwForgotten = /** @type {string[]} */ ([]);
  const gw = createGateway({
    config, people, clock, store: openMemoryStore(), createClient: (p) => world.client(p, USERS[p]),
    memory: { forget: (who) => { gwForgotten.push(who); return 0; } },
  });
  assert.match(gw.admin.run({ name: 'forget', args: ['camille'] }, msg('')), /0 fait\(s\) oublié\(s\) sur Camille/);
  assert.deepEqual(gwForgotten, ['camille']);
});

test('`pb mode` ids are case-insensitive (WP13 review #9)', async () => {
  const config = makeConfig();
  const store = openMemoryStore();
  const clock = new VirtualClock(Date.UTC(2026, 9, 9, 19, 42));
  /** @type {string[]} */
  const replies = [];
  const admin = createAdmin({
    config, store, people: makePeople(config), clock, knownModes: ['realistic', 'bagarre'],
    reply: async (_ch, content) => void replies.push(content),
  });
  await admin.onMessage({
    id: '1', channelId: CH.spam, channelName: 'spam-de-bots', allowed: true, control: false, authorId: IDS.alex, authorIsBot: false,
    content: 'pb mode Bagarre 1h',
  });
  assert.deepEqual(readModeOverrides(store, clock.now()).map((o) => o.mode), ['bagarre']);
  assert.match(replies[0], /^mode forcé : bagarre/);
});

test('guild emojis whose first load failed are loaded again later (back-off), never after stop (WP13 review #6)', async () => {
  const config = makeConfig();
  const world = new FakeWorld();
  const clock = new VirtualClock(world.now);
  let fail = true;
  let fetches = 0;
  const gw = createGateway({
    config, people: makePeople(config), clock, store: openMemoryStore(), readyTimeoutMs: 5000,
    createClient: (p) => {
      const c = world.client(p, USERS[p]);
      const real = c.guild.emojis.fetch;
      c.guild.emojis.fetch = async () => {
        fetches++;
        if (fail) throw Object.assign(new Error('Missing Access'), { code: 50001 });
        return real();
      };
      return c;
    },
  });
  await gw.start(() => {});
  assert.equal(gw.guildEmojis().size, 0);
  assert.equal(fetches, 1);
  fail = false;
  await clock.advanceBy(60_000);
  assert.equal(fetches, 2);
  assert.equal(gw.guildEmojis().get('zebre')?.id, '700000000000000001');
  await clock.advanceBy(60 * 60_000);
  assert.equal(fetches, 2, 'loaded: no more retries');
  await gw.stop();
});

'use strict';
/**
 * WP13 admin (SPEC §2, §8.8, §12, §17.7, §18): `@bot info`, owner `pb …` commands, kill switches. Real in-memory
 * store, synthetic people (Alex is the owner; Camille is the twin of persona "exemple", Léa of "lea-bot").
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createAdmin, parseCommand, parseDuration, formatDuration, parseInfoRequest, isKillPhrase, parseMessageRef,
  readModeOverrides, isStopKey,
} = require('../../src/discord/admin');
const { resolveModeId } = require('../../src/modes');
const { VirtualClock } = require('../../src/core/clock');
const { openMemoryStore } = require('../../src/store/db');
const { muteScope } = require('../../src/store/repos');
const { CH, IDS, makeConfig, makePeople, captureLog } = require('./helpers');

/** 21:42 in Paris (CEST) on 2026-10-09. */
const NOW = Date.UTC(2026, 9, 9, 19, 42);
const MIN = 60_000;

/**
 * @param {{ config?: ReturnType<typeof makeConfig>, llm?: any, withStore?: boolean, knownModes?: string[] }} [o]
 */
function setup({ config = makeConfig(), llm = null, withStore = true, knownModes } = {}) {
  const clock = new VirtualClock(NOW);
  const store = withStore ? openMemoryStore() : null;
  const people = makePeople(config);
  /** @type {{ channelId: string, content: string, personaId: string|null, control: boolean }[]} */
  const replies = [];
  const { lines, log } = captureLog('info');
  const admin = createAdmin({
    config, store, people, clock, log, llm, knownModes,
    reply: async (channelId, content, o) => void replies.push({ channelId, content, ...o }),
    status: () => ({ clients: 2, ready: 2 }),
    channelName: (id) => (id === CH.spam ? 'spam-de-bots' : null),
  });
  /** @param {string} content @param {Partial<import('../../src/discord/admin').AdminMessage>} [o] */
  const msg = (content, o = {}) => ({
    id: '1', channelId: CH.spam, channelName: 'spam-de-bots', allowed: true, control: false,
    authorId: IDS.alex, authorIsBot: false, content, ...o,
  });
  /** @param {string} content @param {Partial<import('../../src/discord/admin').AdminMessage>} [o] */
  const say = async (content, o) => {
    const before = replies.length;
    const r = await admin.onMessage(msg(content, o));
    return { ...r, reply: replies.length > before ? replies[replies.length - 1].content : null };
  };
  return { clock, store: /** @type {import('../../src/store/repos').Store} */ (store), people, replies, lines, admin, say, config };
}

test('parseCommand: only known sub-commands, so "pb" as French slang stays chat', () => {
  assert.deepEqual(parseCommand('pb mute exemple 30m'), { name: 'mute', args: ['exemple', '30m'] });
  assert.deepEqual(parseCommand('  PB Statut'), { name: 'statut', args: [] });
  assert.equal(parseCommand('pb status')?.name, 'statut');
  assert.equal(parseCommand('pb help')?.name, 'aide');
  for (const s of ['pb de co', 'pb', 'pbmute all', 'gros pb mute', 'pb, mute']) assert.equal(parseCommand(s), null, s);
});

test('parseDuration / formatDuration', () => {
  /** @type {[string, number|null][]} */
  const cases = [
    ['30m', 30 * MIN], ['30 min', 30 * MIN], ['2h', 120 * MIN], ['1h30', 90 * MIN], ['1j', 1440 * MIN], ['1d', 1440 * MIN],
    ['90s', 90_000], ['45', 45 * MIN], ['1,5h', 90 * MIN], ['0', null], ['abc', null], ['-5m', null], ['', null],
  ];
  for (const [s, ms] of cases) assert.equal(parseDuration(s), ms, s);
  assert.deepEqual([45 * MIN, 120 * MIN, 90 * MIN, 3 * 1440 * MIN].map(formatDuration), ['45 min', '2 h', '1 h 30', '3 j']);
});

test('parseInfoRequest, isKillPhrase, parseMessageRef, isStopKey', () => {
  assert.equal(parseInfoRequest('<@123456789012345678> info'), '123456789012345678');
  assert.equal(parseInfoRequest('<@!123456789012345678>   INFO ?'), '123456789012345678');
  assert.equal(parseInfoRequest('info <@123456789012345678>'), null);
  assert.equal(parseInfoRequest('<@123456789012345678> infos'), null);

  const phrases = ['les bots taisez-vous', 'bots chut'];
  for (const s of ['les bots taisez-vous', 'Bon, LES BOTS TAISEZ-VOUS !!', 'bots chut', 'les bots taisez vous stp']) assert.equal(isKillPhrase(s, phrases), true, s);
  for (const s of ['robots chut', 'les bots taisez', 'chut']) assert.equal(isKillPhrase(s, phrases), false, s);

  assert.equal(parseMessageRef('https://discord.com/channels/900000000000000001/900000000000000101/1111111111111111111'), '1111111111111111111');
  assert.equal(parseMessageRef('<https://canary.discord.com/channels/1/2/3>'), '3');
  assert.equal(parseMessageRef('t_9f2'), 't_9f2');
  assert.equal(parseMessageRef('deux mots'), null);
  assert.equal(parseMessageRef(''), null);

  assert.equal(isStopKey('🛑'), true);
  assert.equal(isStopKey('❌'), true);
  assert.equal(isStopKey('🛑️'), true);
  assert.equal(isStopKey('✅'), false);
});

test('owner only: a friend’s "pb mute all" is plain chat (no reply, no mute, logged by id)', async () => {
  const { say, store, clock, lines } = setup();
  const r = await say('pb mute all', { authorId: IDS.sam });
  assert.deepEqual(r, { command: false, kill: false, reply: null });
  assert.deepEqual(store.mutes.active(clock.now()), []);
  assert.ok(lines.some((l) => l.includes('commande pb ignorée') && l.includes(IDS.sam)));
  assert.equal((await say('pb aide', { authorIsBot: true })).command, false);
});

test('pb mute: persona, twin name, all, "ici", durations; errors are answered', async () => {
  const { say, store, clock } = setup();
  assert.deepEqual(await say('pb mute exemple 30m'), { command: true, kill: false, reply: "muet : exemple partout jusqu'à 22:12" });
  assert.equal(store.mutes.until(muteScope({ personaId: 'exemple' }), clock.now()), NOW + 30 * MIN);
  assert.equal((await say('pb mute all ici')).reply, "muet : tous les bots dans #spam-de-bots jusqu'à 22:42");
  assert.equal((await say('pb mute Léa 2h')).reply, "muet : lea-bot partout jusqu'à 23:42");
  assert.match(String((await say('pb mute all 3j')).reply), /^muet : tous les bots partout jusqu'à 12\/10.*21:42$/);
  assert.equal((await say('pb mute personne')).reply, 'usage : `pb mute <persona|all> [durée] [ici]`');
  assert.equal((await say('pb mute exemple bientot')).reply, 'durée illisible : bientot');
});

test('pb unmute: by persona, here, or everything; the distress silence is never lifted by hand', async () => {
  const { say, store, clock } = setup();
  const until = NOW + 60 * MIN;
  for (const s of ['all', 'persona:exemple', `persona:exemple|channel:${CH.spam}`, `channel:${CH.spam}`, `persona:lea-bot|channel:${CH.general}`, `distress|channel:${CH.spam}`]) {
    store.mutes.set(s, until);
  }
  const scopes = () => store.mutes.active(clock.now()).map((x) => x.scope).sort();
  await say('pb unmute exemple');
  assert.deepEqual(scopes(), ['all', `channel:${CH.spam}`, `distress|channel:${CH.spam}`, `persona:lea-bot|channel:${CH.general}`].sort());
  await say('pb unmute ici');
  assert.deepEqual(scopes(), ['all', `distress|channel:${CH.spam}`, `persona:lea-bot|channel:${CH.general}`].sort());
  const r = await say('pb unmute');
  assert.match(String(r.reply), /^levé : /);
  assert.deepEqual(scopes(), [`distress|channel:${CH.spam}`]);
  assert.equal((await say('pb unmute')).reply, 'aucun mute à lever');
});

test('pb forget: one person (id or first name) or all, self-claims included', async () => {
  const { say, store } = setup();
  const base = { origin: 'chat', category: 'jeux', text: 'fait synthétique', sourceIds: [], conf: 0.8, createdAt: NOW, expiresAt: NOW + 86_400_000 };
  store.facts.insert({ ...base, subject: 'camille' });
  store.facts.insert({ ...base, subject: 'alex' });
  store.facts.insert({ ...base, subject: 'alex' });
  store.facts.insert({ ...base, subject: 'exemple', origin: 'self' });
  assert.equal((await say('pb forget camille')).reply, '1 fait(s) oublié(s) sur Camille');
  assert.equal((await say('pb forget Alex')).reply, '2 fait(s) oublié(s) sur Alex');
  assert.equal((await say('pb forget inconnu')).reply, 'personne inconnue : inconnu');
  assert.equal((await say('pb forget all')).reply, 'mémoire effacée : 1 fait(s) et engagements des bots oubliés');
  assert.deepEqual(store.facts.active({ now: NOW }), []);
});

test('pb mode: registered modes only, scoped overrides (here / persona / ttl) read by modes/index.js', async () => {
  const { say, store, clock, config } = setup({ knownModes: ['realistic', 'bagarre'] });
  assert.equal((await say('pb mode chaos')).reply, 'mode inconnu : chaos (connus : realistic, bagarre)');
  assert.equal((await say('pb mode bagarre 1h ici')).reply, "mode forcé : bagarre (#spam-de-bots) jusqu'à 22:42");
  assert.equal((await say('pb mode realistic exemple')).reply, 'mode forcé : realistic (exemple)');
  const live = readModeOverrides(store, clock.now());
  assert.deepEqual(live, [
    { mode: 'bagarre', personaId: null, channel: CH.spam, until: NOW + 60 * MIN },
    { mode: 'realistic', personaId: 'exemple', channel: null, until: null },
  ]);
  const cfg = { modes: config.global.modes, personas: config.personas };
  assert.equal(resolveModeId('spam-de-bots', 'lea-bot', cfg, live, { now: clock.now(), channelId: CH.spam }), 'bagarre');
  assert.match(String((await say('pb mode')).reply), /^modes forcés : bagarre .* ; realistic \(exemple\)$/);
  await say('pb mode reset ici');
  assert.deepEqual(readModeOverrides(store, clock.now()).map((o) => o.mode), ['realistic']);
  await say('pb mode bagarre 1h');
  await clock.advanceBy(2 * 60 * MIN);
  assert.deepEqual(readModeOverrides(store, clock.now()).map((o) => o.mode), ['realistic'], 'expired override dropped');
  assert.equal((await say('pb mode reset')).reply, 'mode forcé retiré');
  assert.deepEqual(readModeOverrides(store, clock.now()), []);
  assert.equal((await say('pb mode bagarre plop')).reply, 'argument illisible : plop');
});

test('pb why <link>: condensed trace in a code block, no message text', async () => {
  const { say, store } = setup();
  store.traces.insert({
    id: 't_1', ts: NOW, channelId: CH.spam, kind: 'tick',
    data: { burst: ['1111111111111111111'], author: 'alex', scene: { q: true, group: false, rw: false }, k: 0, addr: { bots: {} }, cands: { exemple: { gate: 'busy' } }, claims: [], reason: 'silence' },
  });
  const r = await say(`pb why https://discord.com/channels/${IDS.guild}/${CH.spam}/1111111111111111111`);
  assert.match(String(r.reply), /^```\ntrace t_1 · tick/);
  assert.match(String(r.reply), /exemple : écarté \(busy\)/);
  assert.equal((await say('pb why')).reply, 'usage : `pb why <lien du message|id>`');
});

test('pb statut and pb aide', async () => {
  const llm = { budget: () => ({ usdToday: 0.12, level: 0, dailyUsd: 1.5 }), breakerState: () => 'closed' };
  const { say, store } = setup({ llm });
  store.mutes.set(`channel:${CH.spam}`, NOW + 60 * MIN);
  assert.equal((await say('pb statut')).reply, [
    'statut : 2/2 clients connectés · dryRun non · budget LLM 0.12 $ / 1.50 $ (palier 0) · disjoncteur closed',
    "muets : tous les bots dans #spam-de-bots jusqu'à 22:42",
  ].join('\n'));
  assert.match(String((await say('pb aide')).reply), /défaut 60 min/);
  const bare = setup({ withStore: false });
  assert.equal((await bare.say('pb statut')).reply, 'stockage indisponible : commande impossible');
});

test('@bot info: anyone, answered by that bot, at most once per 30 s per channel; unknown users are no command', async () => {
  const { say, replies, clock, store } = setup();
  const r = await say(`<@${IDS.botCamille}> info`, { authorId: IDS.sam });
  assert.deepEqual(r, { command: true, kill: false, reply: 'exemple (bot de Camille) · activé · mode realistic' });
  assert.equal(replies[0].personaId, 'exemple');
  assert.equal((await say(`<@${IDS.botCamille}> info`, { authorId: IDS.sam })).reply, null);
  await clock.advanceBy(31_000);
  store.mutes.set(muteScope({ channelId: CH.spam }), NOW + 60 * MIN);
  assert.equal((await say(`<@${IDS.botCamille}> info`)).reply, "exemple (bot de Camille) · activé · mode realistic · muet ici jusqu'à 22:42");
  assert.equal((await say(`<@${IDS.sam}> info`)).command, false);
});

test('kill phrase: any human mutes every bot of the channel; bots and ignored channels cannot', async () => {
  const { say, store, clock } = setup();
  assert.deepEqual(await say('les bots taisez-vous', { authorId: IDS.botLea }), { command: false, kill: false, reply: null });
  assert.deepEqual(await say('bots chut', { allowed: false }), { command: false, kill: false, reply: null });
  assert.deepEqual(await say('bon les bots taisez-vous', { authorId: IDS.sam }), { command: false, kill: true, reply: null });
  assert.deepEqual(store.mutes.isMuted({ personaId: 'exemple', channelId: CH.spam }, clock.now()), { scope: `channel:${CH.spam}`, until: NOW + 60 * MIN });
});

test('kill switches: persona message deleted; the twin’s 🛑/❌ only', () => {
  const { admin, store, clock } = setup();
  const muted = (/** @type {string} */ p) => store.mutes.isMuted({ personaId: p, channelId: CH.spam }, clock.now());
  const base = { channelId: CH.spam, add: true };
  assert.equal(admin.onReaction({ ...base, authorPersonaId: 'exemple', userId: IDS.alex, key: '🛑' }), false);
  assert.equal(admin.onReaction({ ...base, authorPersonaId: 'exemple', userId: IDS.camille, key: '✅' }), false);
  assert.equal(admin.onReaction({ ...base, authorPersonaId: 'exemple', userId: IDS.camille, key: '🛑', add: false }), false);
  assert.equal(admin.onReaction({ ...base, authorPersonaId: null, userId: IDS.camille, key: '🛑' }), false);
  assert.equal(muted('exemple'), null);
  assert.equal(admin.onReaction({ ...base, authorPersonaId: 'exemple', userId: IDS.camille, key: '🛑' }), true);
  assert.equal(admin.onReaction({ ...base, authorPersonaId: 'lea-bot', userId: IDS.lea, key: '❌' }), true);
  assert.ok(muted('exemple') && muted('lea-bot'));
  assert.equal(admin.onPersonaMessageDeleted({ personaId: 'lea-bot', channelId: CH.general }), true);
  assert.ok(store.mutes.isMuted({ personaId: 'lea-bot', channelId: CH.general }, clock.now()));
});

test('budget announcement, command detection without side effects, control channel', () => {
  const { admin } = setup();
  assert.equal(admin.budgetAnnouncement({ level: 2, prev: 1, usdToday: 1.52, dailyUsd: 1.5 }),
    "budget LLM : le palier monte à 2 (réponses adressées seulement) · 1.52 $ dépensés sur 1.50 $ aujourd'hui");
  assert.equal(admin.isCommandMessage(IDS.alex, 'pb statut'), true);
  assert.equal(admin.isCommandMessage(IDS.sam, 'pb statut'), false);
  assert.equal(admin.isCommandMessage(IDS.sam, `<@${IDS.botLea}> info`), true);
  assert.equal(admin.isControlChannel({ name: 'Bot-Control', isThread: false }), true);
  assert.equal(admin.isControlChannel({ name: 'bot-control', isThread: true }), false);
});

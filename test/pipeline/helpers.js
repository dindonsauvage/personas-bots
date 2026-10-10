'use strict';
/**
 * SYNTHETIC DiscordChatExporter export for the pipeline tests: fictional people (Camille, Alex, Sam, Léa), fake ids
 * (1000…/9000…), invented French lines. No real name, id or message. Everything is written into a temp folder.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const GUILD = '900000000000000001';
const CH = Object.freeze({
  general: '900000000000000102',
  spam: '900000000000000103',
  commands: '900000000000000104',
  thread: '900000000000000105',
  secret: '900000000000000106',
});
const U = Object.freeze({
  camille: '100000000000000011',
  alex: '100000000000000012',
  sam: '100000000000000013',
  lea: '100000000000000014',
  deleted: '100000000000000099',
  extbot: '100000000000000201',
  oldbot: '100000000000000301',
});
const NAMES = /** @type {Record<string, [string, string]>} */ ({
  [U.camille]: ['camille_x', 'Cam la best'],
  [U.alex]: ['alex_y', 'AX'],
  [U.sam]: ['sam_z', 'Sammy'],
  [U.lea]: ['lea_w', 'Léa'],
  [U.deleted]: ['Deleted User', 'Deleted User'],
  [U.extbot]: ['Juke', 'Juke'],
  [U.oldbot]: ['VieuxBot', 'VieuxBot'],
});

/** Paris-evening timestamps: 19:00 UTC in summer is 21:00 in Paris. */
const DAY = 86_400_000;
const MIN = 60_000;

/** @param {number} ms */
function iso(ms) {
  return `${new Date(ms - 4 * 3_600_000).toISOString().replace('Z', '')}-04:00`;
}

let nextId = 1_200_000_000_000_000_000n;
function newId() {
  nextId += 1000n;
  return String(nextId);
}

/**
 * @typedef {object} Msg
 * @property {string} id
 * @property {string} type
 * @property {string} timestamp
 * @property {string|null} timestampEdited
 * @property {boolean} isPinned
 * @property {string} content
 * @property {any} author
 * @property {any[]} attachments
 * @property {any[]} embeds
 * @property {any[]} stickers
 * @property {any[]} reactions
 * @property {any[]} mentions
 * @property {any[]} inlineEmojis
 * @property {any} [reference]
 */

/**
 * @param {string} userId
 * @param {number} ts
 * @param {string} content
 * @param {Partial<Msg> & { replyTo?: string, react?: [string, string[]][] }} [o]
 * @returns {Msg}
 */
function msg(userId, ts, content, o = {}) {
  const [name, nickname] = NAMES[userId];
  const isBot = userId === U.extbot || userId === U.oldbot;
  const mentionIds = [...content.matchAll(/<@!?(\d+)>/g)].map((m) => m[1]);
  /** @type {Msg} */
  const m = {
    id: o.id ?? newId(),
    type: o.type ?? (o.replyTo ? 'Reply' : 'Default'),
    timestamp: iso(ts),
    timestampEdited: o.timestampEdited ?? null,
    isPinned: false,
    content,
    author: { id: userId, name, discriminator: '0000', nickname, color: null, isBot, roles: [{ id: '700000000000000001', name: 'Membre', color: null, position: 1 }], avatarUrl: '' },
    attachments: o.attachments ?? [],
    embeds: o.embeds ?? [],
    stickers: [],
    reactions: (o.react ?? []).map(([emoji, users]) => ({
      emoji: emoji.startsWith(':') ? { id: '800000000000000001', name: emoji.slice(1, -1), code: emoji.slice(1, -1), isAnimated: false } : { id: '', name: emoji, code: emoji === '😂' ? 'joy' : 'skull', isAnimated: false },
      count: users.length,
      users: users.map((u) => ({ id: u, name: NAMES[u][0], nickname: NAMES[u][1], isBot: false })),
    })),
    mentions: mentionIds.map((id) => ({ id, name: NAMES[id]?.[0] ?? 'x', nickname: NAMES[id]?.[1] ?? 'x', isBot: false })),
    inlineEmojis: content.includes('😂') ? [{ id: '', name: '😂', code: 'joy', isAnimated: false }] : [],
  };
  if (o.replyTo) m.reference = { type: 'Default', messageId: o.replyTo, channelId: CH.general, guildId: GUILD };
  return m;
}

/** Deterministic little PRNG for the generator. @param {number} seed */
function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** @type {Record<string, string[]>} */
const LINES = Object.freeze({
  [U.camille]: ['mdr non', 'ouais grave', 'jsp trop', 'ptdr t\'es nul', 'je sais pas', 'ça marche', 'on verra demain', 'MDRRR'],
  [U.alex]: ['Oui je pense.', 'C\'est pas faux.', 'Je ne sais pas.', 'Pourquoi ?', 'D\'accord.', 'Il y a un souci.', 'haha'],
  [U.sam]: ['bah ouais', 'jsuis là', 'ptdr', 'c pas grave', 'tkt', 'ok', 'mdrr'],
  [U.lea]: ['coucou', 'je viens ce soir', 'super', 'ahah oui'],
});

/**
 * The synthetic channels: a long "général" history (2025-01 → 2026-08, crossing the 2026-07-01 test split), a spam
 * channel, a command channel, a thread of général, a channel the bots cannot read, plus the exporter's log.
 * @param {string} root folder that receives json/ and export-json.log
 */
function writeExport(root) {
  const rnd = lcg(42);
  const jsonDir = path.join(root, 'json');
  fs.mkdirSync(jsonDir, { recursive: true });
  /** @type {Msg[]} */
  const general = [];
  const ids = { deletedOverride: '', deletedKept: '' };
  const humans = [U.camille, U.alex, U.sam];
  const start = Date.UTC(2025, 0, 6, 19, 0, 0);
  const pick = (/** @type {readonly string[]} */ arr) => arr[Math.floor(rnd() * arr.length)];

  // 120 evenings of chat, every 5 days: short conversations with vocatives and replies
  for (let d = 0; d < 120; d++) {
    let t = start + d * 5 * DAY + Math.floor(rnd() * 60) * MIN;
    const n = 6 + Math.floor(rnd() * 8);
    /** @type {Msg|null} */
    let prev = null;
    for (let k = 0; k < n; k++) {
      const vocative = k === 1 && d % 3 === 0;
      const who = vocative ? [U.alex, U.sam, U.lea][(d / 3) % 3] : k === 0 && d % 4 === 0 ? U.lea : pick(humans);
      const lines = LINES[who];
      let content = pick(lines);
      /** @type {Partial<Msg> & { replyTo?: string, react?: [string, string[]][] }} */
      const o = {};
      if (vocative) content = `cam, ${pick(['tu viens ?', 't\'es là ?', 'tu joues ce soir ?'])}`;
      if (k === 2 && d % 7 === 0 && prev) o.replyTo = prev.id;
      if (k === 3 && d % 5 === 0) content = `<@${U.alex}> regarde ça https://tenor.com/view/crying-cat-gif-123`;
      if (k === 4 && d % 6 === 0) o.attachments = [{ id: newId(), url: 'https://cdn.discordapp.com/attachments/1/2/photo_vacances.png', fileName: 'photo_vacances.png', fileSizeBytes: 10 }];
      if (rnd() < 0.15) o.react = [['😂', [pick(humans.filter((h) => h !== who))]]];
      if (k === 0 && d % 9 === 0) o.timestampEdited = iso(t + MIN);
      const m = msg(who, t, content, o);
      general.push(m);
      // the addressee of a "cam, …" vocative answers next
      if (content.startsWith('cam,')) {
        t += 20_000 + Math.floor(rnd() * 20_000);
        general.push(msg(U.camille, t, pick(['ouais j\'arrive', 'oui oui', 'non pas ce soir'])));
      }
      prev = m;
      t += 15_000 + Math.floor(rnd() * 90_000);
      // a burst: same author again within 60 s
      if (rnd() < 0.2) {
        general.push(msg(who, t, pick(lines)));
        t += 20_000;
      }
    }
  }
  // Deleted User: two messages, one of them attributed by an override
  const tDel = start + 30 * DAY;
  const del1 = msg(U.deleted, tDel, 'salut tout le monde');
  const del2 = msg(U.deleted, tDel + MIN, 'je suis plus là');
  ids.deletedOverride = del1.id;
  ids.deletedKept = del2.id;
  general.push(del1, del2);
  // legacy persona bot and third-party bot output, a command, a pin, a dropped system message
  general.push(msg(U.oldbot, tDel + 2 * MIN, 'je suis un vieux bot'));
  general.push(msg(U.sam, tDel + 3 * MIN, '!play une chanson'));
  general.push(msg(U.extbot, tDel + 3 * MIN + 5000, 'Lecture : une chanson'));
  general.push(msg(U.alex, tDel + 4 * MIN, '', { type: 'ChannelPinnedMessage' }));
  general.push(msg(U.alex, tDel + 5 * MIN, 'Fil créé', { type: 'ThreadCreated' }));
  // messages with neither text nor media (an embed without link): stored, but not speech (no burst)
  general.push(msg(U.camille, tDel + 6 * MIN, '', { embeds: [{ title: 'carte', description: '' }] }));
  general.push(msg(U.camille, start + 400 * DAY, '', { embeds: [{ title: 'carte', description: '' }] }));
  general.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

  const thread = [msg(U.camille, start + 10 * DAY, 'un fil pour en parler'), msg(U.alex, start + 10 * DAY + MIN, 'Bonne idée.')];
  const spam = [msg(U.sam, start + 11 * DAY, 'test spam'), msg(U.camille, start + 11 * DAY + 30_000, 'mdr 😂')];
  const commands = [msg(U.sam, start + 12 * DAY, '!help'), msg(U.extbot, start + 12 * DAY + 2000, 'Aide du bot')];

  const files = [
    { name: 'Salons Textuels - général', channel: { id: CH.general, type: 'GuildTextChat', categoryId: '900000000000000010', category: 'Salons Textuels', name: 'général', topic: null }, messages: general },
    { name: 'Salons Textuels - spam-de-bots', channel: { id: CH.spam, type: 'GuildTextChat', categoryId: '900000000000000010', category: 'Salons Textuels', name: 'spam-de-bots', topic: null }, messages: spam },
    { name: 'Salons Textuels - commandes-bots', channel: { id: CH.commands, type: 'GuildTextChat', categoryId: '900000000000000010', category: 'Salons Textuels', name: 'commandes-bots', topic: null }, messages: commands },
    { name: 'général - Fil test', channel: { id: CH.thread, type: 'GuildPublicThread', categoryId: CH.general, category: 'général', name: 'Fil test', topic: null }, messages: thread },
    { name: 'secret', channel: { id: CH.secret, type: 'GuildTextChat', categoryId: null, category: null, name: 'secret', topic: null }, messages: [] },
  ];
  for (const f of files) {
    const body = {
      guild: { id: GUILD, name: 'Serveur test', iconUrl: '' },
      channel: f.channel,
      dateRange: { after: null, before: null },
      exportedAt: '2026-10-09T18:00:00.000-04:00',
      messages: f.messages,
      messageCount: f.messages.length,
    };
    fs.writeFileSync(path.join(jsonDir, `Serveur test - ${f.name} [${f.channel.id}].json`), JSON.stringify(body, null, 2));
  }
  const log = [
    'Fetching channels...', "Fetched 'Salons Textuels / général'.", 'Exporting 5 channel(s)...',
    '\u001b[38;5;12mSalons Textuels / g\u0082n\u0082ral\u001b[0m: 47%', '\u001b[38;5;12mSalons Textuels / g\u0082n\u0082ral\u001b[0m: 100%',
    '\u001b[38;5;12mSalons Textuels / spam-de-bots\u001b[0m: 100%', '\u001b[38;5;12mSalons Textuels / commandes-bots\u001b[0m: 98%',
    '\u001b[38;5;12mSalons Textuels / g\u0082n\u0082ral / Fil test\u001b[0m: 100%',
    'Successfully exported 4 channel(s).', '', 'Failed to export the following channel(s):',
    `secret: Request to 'channels/${CH.secret}/messages?limit=1' failed: forbidden.`,
  ].join('\r\n');
  fs.writeFileSync(path.join(root, 'export-json.log'), Buffer.from(log, 'latin1'));
  const all = [...general, ...thread, ...spam, ...commands];
  return { jsonDir, ids, texts: all.map((m) => m.content).filter((c) => c.length >= 6), counts: { general: general.length, all: all.length } };
}

/**
 * Data dir with the confirmed identities, two persona config files (names only) and one message override.
 * @param {string} dataDir
 * @param {{ deletedOverride: string }} ids
 */
function writeData(dataDir, ids) {
  fs.mkdirSync(path.join(dataDir, 'identity'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'personas'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'personas', 'exemple.json'), '{}');
  fs.writeFileSync(path.join(dataDir, 'personas', 'autre.json'), '{}');
  fs.writeFileSync(path.join(dataDir, 'identity', 'confirmed.json'), JSON.stringify({
    version: 1,
    persons: [
      { personId: 'camille', firstName: 'Camille', pronoun: 'elle', userIds: [U.camille], personaId: 'exemple' },
      { personId: 'alex', firstName: 'Alex', pronoun: 'il', userIds: [U.alex], personaId: 'autre', aliases: [{ a: 'AX', m: 'case' }] },
      { personId: 'sam', firstName: 'Sam', pronoun: 'il', userIds: [U.sam], personaId: 'inexistante' },
    ],
    deletedUserIds: [U.deleted],
    legacyPersonaBotIds: [U.oldbot],
    thirdPartyBotIds: [],
  }, null, 2));
  fs.writeFileSync(path.join(dataDir, 'identity', 'message_overrides.jsonl'),
    `${JSON.stringify({ id: ids.deletedOverride, personId: 'alex', conf: 0.99, rule: 'test' })}\n`);
}

/** @param {string} prefix */
function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

module.exports = { GUILD, CH, U, DAY, MIN, iso, msg, writeExport, writeData, tempDir };

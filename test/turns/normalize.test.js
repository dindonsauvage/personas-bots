'use strict';
/** SPEC §6.2 normalization: golden table on both sources (live discord.js shape and DiscordChatExporter JSON). */
const test = require('node:test');
const assert = require('node:assert/strict');
const { fromDiscord, fromExport, foldText, foldPair, isCommand, meaningfulName, urlKey, parseExportTs, clipUnits } = require('../../src/core/normalize');
const { TurnSchema } = require('../../src/data/schemas');
const { IDS, makePeople, paris } = require('./helpers');

/** @typedef {import('../../src/types').Turn} Turn */

const TS_EXPORT = '2026-10-09T15:42:00.5-04:00'; // = 19:42:00.500 UTC = 21:42 Paris
const TS_UTC = Date.UTC(2026, 9, 9, 19, 42, 0, 500);

/**
 * DiscordChatExporter message (only the fields the exporter always writes, plus overrides).
 * @param {Record<string, any>} o
 */
function xmsg(o = {}) {
  return {
    id: '800000000000000001',
    type: 'Default',
    timestamp: TS_EXPORT,
    timestampEdited: null,
    callEndedTimestamp: null,
    isPinned: false,
    content: '',
    author: { id: IDS.alex, name: 'alex_du_93', discriminator: '0000', nickname: 'Alex', color: null, isBot: false, roles: [], avatarUrl: 'https://cdn.example/a.png' },
    attachments: [],
    embeds: [],
    stickers: [],
    reactions: [],
    mentions: [],
    inlineEmojis: [],
    ...o,
  };
}

const EXPORT_CHANNEL = { id: IDS.spam, type: 'GuildTextChat', categoryId: '900000000000000900', category: 'Salons', name: 'spam-de-bots' };

/**
 * @param {Record<string, any>} rec
 * @param {Record<string, any>} [ctx]
 */
function viaExport(rec, ctx = {}) {
  return fromExport(/** @type {any} */ (rec), { channel: EXPORT_CHANNEL, guildId: IDS.guild, people: makePeople(), ...ctx });
}

/**
 * discord.js-like Message (collections as Maps, like discord.js Collection).
 * @param {Record<string, any>} o
 */
function dmsg(o = {}) {
  const { attachments = [], embeds = [], stickers = [], ...rest } = o;
  return {
    id: '800000000000000001',
    type: 0,
    channelId: IDS.spam,
    guildId: IDS.guild,
    content: '',
    createdTimestamp: TS_UTC,
    editedTimestamp: null,
    nonce: null,
    webhookId: null,
    author: { id: IDS.alex, bot: false, username: 'alex_du_93', globalName: 'Alex' },
    member: { displayName: 'Alex' },
    flags: { has: () => false },
    attachments: new Map(attachments.map((/** @type {any} */ a, /** @type {number} */ i) => [String(i), a])),
    embeds,
    stickers: new Map(stickers.map((/** @type {any} */ s, /** @type {number} */ i) => [String(i), s])),
    poll: null,
    reference: null,
    reactions: { cache: new Map() },
    mentions: { users: new Map(), members: new Map(), repliedUser: null },
    channel: { isThread: () => false, parentId: '900000000000000900' },
    ...rest,
  };
}

/**
 * @param {Record<string, any>} msg
 * @param {Record<string, any>} [ctx]
 */
function viaDiscord(msg, ctx = {}) {
  return fromDiscord(/** @type {any} */ (msg), { people: makePeople(), ...ctx });
}

/** @param {Turn|null} t @returns {Turn} */
function ok(t) {
  assert.ok(t, 'turn attendu');
  return t;
}

// ───────────────────────────── golden table (content) ─────────────────────────────

/** Rows of §6.2 that depend on the content only (same input for both sources). */
const CONTENT_ROWS = [
  { name: 'user mention → directory label', content: `<@${IDS.alex}> t'es là ?`, text: "@Alex t'es là ?" },
  { name: 'nick mention of a persona bot', content: `<@!${IDS.botCamille}> salut`, text: '@Camille (bot) salut' },
  { name: 'role and channel', content: `<@&${IDS.role}> go <#${IDS.general}>`, text: '@les-joueurs go #général', ctx: { roleNames: { [IDS.role]: 'les-joueurs' }, channelNames: new Map([[IDS.general, 'général']]) } },
  { name: 'unknown role and channel', content: '<@&900000000000000556> <#900000000000000557>', text: '@rôle #salon' },
  { name: 'custom emojis', content: 'trop bien <:pepe_triste:900000000000000600> <a:dance:900000000000000601>', text: 'trop bien :pepe_triste: :dance:' },
  { name: 'spoiler kept', content: 'la fin ||il meurt||', text: 'la fin ||il meurt||' },
  { name: 'link without embed', content: 'regarde https://example.org/page.', text: 'regarde [lien example.org].' },
  { name: 'suppressed-embed link', content: 'doc <https://docs.example.org/x>', text: 'doc [lien docs.example.org]' },
  { name: 'masked link', content: 'lis [cet article](https://example.org/a)', text: 'lis [lien example.org : « cet article »]' },
  { name: 'discord message link', content: 'https://discord.com/channels/1/2/3', text: '[lien message discord]' },
  { name: 'image URL', content: 'https://i.example.org/chat.png', text: '[image]' },
  { name: 'discord CDN file with a meaningful name', content: 'https://cdn.discordapp.com/attachments/1/2/plage_ete.jpg', text: '[image : plage ete]' },
  { name: 'giphy URL slug', content: 'https://giphy.com/gifs/funny-cat-AbCdEf123', text: '[gif : funny cat]' },
  { name: 'timestamp markup', content: 'rdv <t:1791573720:R>', text: 'rdv 9 oct. 2026, 21:22' },
  { name: '@everyone stays as text', content: '@everyone ce soir', text: '@everyone ce soir' },
];

for (const row of CONTENT_ROWS) {
  test(`§6.2 ${row.name} (export and live give the same text)`, () => {
    const a = ok(viaExport(xmsg({ content: row.content }), row.ctx));
    const b = ok(viaDiscord(dmsg({ content: row.content }), row.ctx));
    assert.equal(a.text, row.text);
    assert.equal(b.text, row.text);
    assert.deepEqual(b.media, a.media);
    assert.equal(a.textRaw, row.content);
  });
}

test('§6.2 unknown user mention uses the remembered nickname, sanitized', () => {
  const content = `<@${IDS.stranger}> salut`;
  const a = ok(viaExport(xmsg({ content, mentions: [{ id: IDS.stranger, name: 'zz', nickname: 'Zoé_42 [admin]' }] })));
  assert.equal(a.text, '@Zoé 42 admin salut');
  const b = ok(viaDiscord(dmsg({ content, mentions: { users: new Map([[IDS.stranger, { id: IDS.stranger, username: 'zz', globalName: 'Zoé' }]]), members: new Map(), repliedUser: null } })));
  assert.equal(b.text, '@Zoé salut');
  assert.equal(ok(viaExport(xmsg({ content }))).text, '@Inconnu salut');
});

// ───────────────────────────── golden table (embeds) ─────────────────────────────

test('§6.2 tenor URL and gifv embed → [gif : slug words]', () => {
  const url = 'https://tenor.com/view/crying-cat-gif-123';
  const a = ok(viaExport(xmsg({ content: url, embeds: [{ title: '', url, description: '', video: { url: 'https://x/y.mp4' } }] })));
  const b = ok(viaDiscord(dmsg({ content: url, embeds: [{ data: { type: 'gifv', url } }] })));
  for (const t of [a, b]) {
    assert.equal(t.text, '[gif : crying cat]');
    assert.deepEqual(t.media, [{ kind: 'gif', label: '[gif : crying cat]' }]);
  }
  assert.equal(ok(viaExport(xmsg({ content: 'https://tenor.com/fr/view/je-suis-mort-gif-98765' }))).text, '[gif : je suis mort]');
  assert.equal(ok(viaExport(xmsg({ content: 'https://tenor.com/bA1b2.gif' }))).text, '[gif]');
  assert.equal(ok(viaExport(xmsg({ content: 'https://klipy.com/gifs/chat-qui-danse-12' }))).text, '[gif : chat qui danse]');
});

test('§6.2 YouTube link with embed → [lien youtube : « title ≤ 60 »], matched across URL forms', () => {
  const title = 'Silksong – Sea of Sorrow : la bande-annonce officielle complète en 4K HDR';
  const a = ok(viaExport(xmsg({
    content: 'trop hâte https://youtu.be/AbC123xyz',
    embeds: [{ title, url: 'https://www.youtube.com/watch?v=AbC123xyz', description: '', author: { name: 'Chaîne' } }],
  })));
  assert.equal(a.text, 'trop hâte [lien youtube : « Silksong – Sea of Sorrow : la bande-annonce officielle comp… »]');
  assert.equal(a.media[0].kind, 'link');
  const b = ok(viaDiscord(dmsg({
    content: 'https://www.youtube.com/watch?v=AbC123xyz&t=42',
    embeds: [{ data: { type: 'video', url: 'https://www.youtube.com/watch?v=AbC123xyz', title: 'Court' } }],
  })));
  assert.equal(b.text, '[lien youtube : « Court »]');
  // the embed has not arrived yet (live): placeholder without title; embedOnly refreshes it later
  assert.equal(ok(viaDiscord(dmsg({ content: 'https://youtu.be/AbC123xyz' }))).text, '[lien youtube]');
});

test('§6.2 tweet → [tweet : « first 100 chars »]; other link with embed → [lien domain : « title »]', () => {
  const desc = 'a'.repeat(60) + ' ' + 'b'.repeat(60);
  const t = ok(viaExport(xmsg({ content: 'https://x.com/someone/status/1234567890', embeds: [{ url: 'https://twitter.com/someone/status/1234567890', title: 'someone', description: desc }] })));
  assert.equal(t.text, `[tweet : « ${'a'.repeat(60)} ${'b'.repeat(38)}… »]`);
  const n = ok(viaExport(xmsg({ content: 'https://www.lemonde.fr/article/x', embeds: [{ url: 'https://www.lemonde.fr/article/x', title: 'Un titre', description: '' }] })));
  assert.equal(n.text, '[lien lemonde.fr : « Un titre »]');
});

// ───────────────────────────── golden table (attachments, stickers, polls) ─────────────────────────────

const ATTACHMENTS = [
  { fileName: 'image.png', text: '[image]', kind: 'image' },
  { fileName: 'image0.jpg', text: '[image]', kind: 'image' },
  { fileName: 'IMG_1234.JPG', text: '[image]', kind: 'image' },
  { fileName: 'Screenshot_20240101-120000.png', text: '[image]', kind: 'image' },
  { fileName: 'a3f9c2e1d4b5c6d7.png', text: '[image]', kind: 'image' },
  { fileName: 'plage_ete-2024.jpg', text: '[image : plage ete 2024]', kind: 'image' },
  { fileName: 'video.mp4', text: '[vidéo]', kind: 'video' },
  { fileName: 'voice-message.ogg', text: '[vocal]', kind: 'audio' },
  { fileName: 'mon_son.mp3', text: '[audio : mon son]', kind: 'audio' },
  { fileName: 'rapport final.pdf', text: '[fichier : rapport final.pdf]', kind: 'file' },
  { fileName: 'danse.gif', text: '[gif : danse]', kind: 'gif' },
  { fileName: 'SPOILER_image.png', text: '||[image]||', kind: 'image' },
];

for (const a of ATTACHMENTS) {
  test(`§6.2 attachment ${a.fileName} → ${a.text}`, () => {
    const x = ok(viaExport(xmsg({ attachments: [{ id: '1', url: `https://cdn.discordapp.com/attachments/1/2/${a.fileName}`, fileName: a.fileName, fileSizeBytes: 10 }] })));
    assert.equal(x.text, a.text);
    assert.deepEqual(x.media, [{ kind: a.kind, label: a.text }]);
    const voice = a.fileName.startsWith('voice-message');
    const d = ok(viaDiscord(dmsg({
      flags: { has: (/** @type {number} */ bit) => voice && bit === 8192 },
      attachments: [{ name: a.fileName, url: `https://cdn.discordapp.com/attachments/1/2/${a.fileName}`, contentType: null }],
    })));
    assert.equal(d.text, a.text);
  });
}

test('§6.2 text, then attachments, stickers and polls in order', () => {
  const x = ok(viaExport(xmsg({
    content: 'regardez',
    attachments: [{ id: '1', url: 'https://cdn.discordapp.com/attachments/1/2/image.png', fileName: 'image.png', fileSizeBytes: 1 }],
    stickers: [{ id: '1', name: 'Coucou', format: 'Png', sourceUrl: 'https://x' }],
    poll: { question: { text: 'On mange où ce soir ?' } },
  })));
  assert.equal(x.text, 'regardez [image] [sticker : Coucou] [sondage : « On mange où ce soir ? »]');
  assert.deepEqual(x.media.map((m) => m.kind), ['image', 'sticker', 'poll']);
  const d = ok(viaDiscord(dmsg({ content: '', stickers: [{ name: 'Coucou' }], poll: { question: { text: 'Pizza ?' } } })));
  assert.equal(d.text, '[sticker : Coucou] [sondage : « Pizza ? »]');
});

test('§6.2 forwarded message → [transfert : « … »]', () => {
  const x = ok(viaExport(xmsg({
    reference: { type: 'Forward', messageId: '700000000000000001', channelId: '1', guildId: null },
    forwardedMessage: { timestamp: TS_EXPORT, timestampEdited: null, content: 'regardez ça', attachments: [], embeds: [], stickers: [] },
  })));
  assert.equal(x.text, '[transfert : « regardez ça »]');
  assert.equal(x.replyTo, null);
  const d = ok(viaDiscord(dmsg({ reference: { messageId: '700000000000000001', type: 1 }, messageSnapshots: new Map([['1', { content: 'regardez ça' }]]) })));
  assert.equal(d.text, x.text);
});

// ───────────────────────────── system messages, commands ─────────────────────────────

test('§6.2 pins become system turns "[X a épinglé un message]"; other system types are dropped', () => {
  const x = ok(viaExport(xmsg({ type: 'ChannelPinnedMessage', content: 'Pinned a message.', reference: { type: 'Default', messageId: '7', channelId: '1', guildId: null } })));
  assert.equal(x.author.kind, 'system');
  assert.equal(x.author.personId, 'alex');
  assert.equal(x.text, '[Alex a épinglé un message]');
  assert.equal(x.replyTo, null);
  const d = ok(viaDiscord(dmsg({ type: 6, author: { id: IDS.botCamille, bot: true, username: 'cam' } })));
  assert.equal(d.text, '[Camille (bot) a épinglé un message]');
  for (const type of ['GuildMemberJoin', 'ThreadCreated', '46', 'RecipientAdd', 'Call']) assert.equal(viaExport(xmsg({ type })), null, type);
  for (const type of [7, 18, 46, 3]) assert.equal(viaDiscord(dmsg({ type })), null, String(type));
  assert.equal(viaDiscord(dmsg({ content: null, author: null })), null, 'unfetched partial message');
});

test('§6.2 commands and external-bot output are flagged isCommand (never persona messages)', () => {
  assert.equal(ok(viaExport(xmsg({ content: '!play une chanson' }))).isCommand, true);
  assert.equal(ok(viaExport(xmsg({ content: 'salut tout le monde' }))).isCommand, false);
  const ext = ok(viaExport(xmsg({ content: 'Bravo, tu as trouvé le mot !', author: { id: IDS.extBot, name: 'Motus', nickname: 'Motus', isBot: true } })));
  assert.equal(ext.author.kind, 'extbot');
  assert.equal(ext.isCommand, true);
  const unknownBot = ok(viaExport(xmsg({ type: '20', content: '', interaction: { id: '1', name: 'roll' }, author: { id: '100000000000000888', name: 'Dé', isBot: true } })));
  assert.equal(unknownBot.author.kind, 'extbot');
  assert.equal(unknownBot.isCommand, true);
  const webhook = ok(viaDiscord(dmsg({ content: 'annonce', webhookId: '1', author: { id: '100000000000000889', bot: true, username: 'hook' } })));
  assert.equal(webhook.isCommand, true);
  const persona = ok(viaDiscord(dmsg({ content: '?quoi', author: { id: IDS.botLea, bot: true, username: 'lea' } })));
  assert.equal(persona.author.kind, 'persona');
  assert.equal(persona.author.personaId, 'lea-bot');
  assert.equal(persona.author.personId, 'lea');
  assert.equal(persona.isCommand, false);
});

test('isCommand: ^[!$%?;/.]\\w, m!, known prefixes', () => {
  for (const t of ['!play x', '  !skip', '$wa', '%help', '?ok', ';play', '/r/france', '.p truc', 'm!help', 'M!info', '->rank', 'pls beg', 'owo hunt', '-play musique', 't!daily']) {
    assert.equal(isCommand(t), true, t);
  }
  for (const t of ['salut', '?', '??', '...', '!!', '-plus tard', ':)', '||spoil||', 'https://x', '']) assert.equal(isCommand(t), false, t);
});

// ───────────────────────────── replies, reactions, mentions, times, ids ─────────────────────────────

test('replies carry the target id, author and an excerpt ≤ 80 chars (via lookup)', () => {
  const long = 'x'.repeat(100);
  /** @param {string} id @returns {any} */
  const lookup = (id) => (id === '700000000000000001' ? { id, deleted: false, author: { id: IDS.sam }, text: long } : null);
  const x = ok(viaExport(xmsg({ type: 'Reply', content: 'grave', reference: { type: 'Default', messageId: '700000000000000001', channelId: IDS.spam, guildId: IDS.guild } }), { lookup }));
  assert.deepEqual(x.replyTo, { id: '700000000000000001', authorId: IDS.sam, excerpt: `${'x'.repeat(79)}…` });
  const d = ok(viaDiscord(dmsg({ type: 19, content: 'grave', reference: { messageId: '700000000000000002', type: 0 }, mentions: { users: new Map(), members: new Map(), repliedUser: { id: IDS.lea } } })));
  assert.deepEqual(d.replyTo, { id: '700000000000000002', authorId: IDS.lea, excerpt: '' });
  assert.equal(ok(viaExport(xmsg({ type: 'Reply', content: 'ok', reference: null }))).replyTo, null);
});

test('reply excerpt ≤ 80 UTF-16 units (TurnSchema) even with emojis; surrogate pairs never split', () => {
  const emojis = '😂'.repeat(100);
  /** @param {string} id @returns {any} */
  const lookup = (id) => ({ id, deleted: false, author: { id: IDS.sam }, text: emojis });
  const t = ok(viaDiscord(dmsg({ type: 19, content: 'grave', reference: { messageId: '700000000000000003', type: 0 } }), { lookup }));
  const ex = t.replyTo?.excerpt ?? '';
  assert.ok(ex.length <= 80, String(ex.length));
  assert.equal(ex, `${'😂'.repeat(39)}…`);
  assert.equal(TurnSchema.safeParse(t).success, true);
  assert.equal(clipUnits('abc', 80), 'abc');
  assert.equal(clipUnits(`a${'😂'.repeat(3)}`, 6), 'a😂😂…');
});

test('reactions: unicode key or ":name:", counts and users', () => {
  const x = ok(viaExport(xmsg({
    content: 'mdr',
    reactions: [
      { emoji: { id: '', name: '💀', code: 'skull', isAnimated: false, imageUrl: 'x' }, count: 2, users: [{ id: IDS.sam }, { id: IDS.lea }] },
      { emoji: { id: '900000000000000600', name: 'pepe_triste', code: 'pepe_triste', isAnimated: false, imageUrl: 'x' }, count: 1, users: [] },
    ],
  })));
  assert.deepEqual(x.reactions, [{ key: '💀', count: 2, userIds: [IDS.sam, IDS.lea] }, { key: ':pepe_triste:', count: 1, userIds: [] }]);
  const d = ok(viaDiscord(dmsg({
    reactions: { cache: new Map([['💀', { emoji: { id: null, name: '💀' }, count: 3, users: { cache: new Map([[IDS.sam, { id: IDS.sam }]]) } }]]) },
  })));
  assert.deepEqual(d.reactions, [{ key: '💀', count: 3, userIds: [IDS.sam] }]);
});

test('mentions are parsed from the raw content', () => {
  const x = ok(viaExport(xmsg({ content: `<@${IDS.alex}> <@!${IDS.alex}> <@&${IDS.role}> @here` })));
  assert.deepEqual(x.mentions, { userIds: [IDS.alex], roleIds: [IDS.role], everyone: true });
});

test('export timestamps carry an offset: converted to UTC ms; edits too', () => {
  const x = ok(viaExport(xmsg({ content: 'a', timestampEdited: '2026-10-09T16:00:00+02:00' })));
  assert.equal(x.ts, TS_UTC);
  assert.equal(x.editedTs, Date.UTC(2026, 9, 9, 14, 0, 0));
  assert.equal(parseExportTs('2022-06-01T16:00:33.74-04:00'), Date.UTC(2022, 5, 1, 20, 0, 33, 740));
  assert.equal(parseExportTs('2022-06-01T16:00:33'), Date.UTC(2022, 5, 1, 16, 0, 33));
  assert.throws(() => parseExportTs('hier'), /horodatage invalide/);
});

test('identity by id: persona bots, humans, ranged shared ids, legacy and unknown bots', () => {
  const noe = ok(viaExport(xmsg({ content: 'a', timestamp: '2020-06-01T12:00:00+00:00', author: { id: IDS.deletedUser, name: 'Deleted User', isBot: false } })));
  assert.deepEqual(noe.author, { id: IDS.deletedUser, kind: 'human', personId: 'noe', personaId: null });
  const later = ok(viaExport(xmsg({ content: 'a', timestamp: '2022-06-01T12:00:00+00:00', author: { id: IDS.deletedUser, name: 'Deleted User', isBot: false } })));
  assert.deepEqual(later.author, { id: IDS.deletedUser, kind: 'human', personId: null, personaId: null });
  const legacy = ok(viaExport(xmsg({ content: 'a', author: { id: IDS.legacyBot, name: 'vieux', isBot: true } })));
  assert.equal(legacy.author.kind, 'extbot');
});

test('threads: parentId from the export category or from the live channel', () => {
  const thread = { ...EXPORT_CHANNEL, id: IDS.thread, type: 'GuildPublicThread', categoryId: IDS.spam };
  const x = ok(viaExport(xmsg({ content: 'a' }), { channel: thread }));
  assert.equal(x.parentId, IDS.spam);
  assert.equal(x.channelId, IDS.thread);
  assert.equal(ok(viaExport(xmsg({ content: 'a' }))).parentId, null);
  const d = ok(viaDiscord(dmsg({ content: 'a', channelId: IDS.thread, channel: { isThread: () => true, parentId: IDS.spam } })));
  assert.equal(d.parentId, IDS.spam);
  assert.equal(ok(viaDiscord(dmsg({ content: 'a' }))).parentId, null);
});

test('every normalized turn is a valid §3 Turn; > 300 chars are stored whole', () => {
  const long = 'mot '.repeat(120).trim();
  const t = ok(viaExport(xmsg({ content: long })));
  assert.equal(t.text, long);
  assert.equal(TurnSchema.safeParse(t).success, true);
  const d = ok(viaDiscord(dmsg({ content: 'x', nonce: 12345 })));
  assert.equal(d.nonce, '12345');
  assert.equal(TurnSchema.safeParse(d).success, true);
});

// ───────────────────────────── folding and helpers ─────────────────────────────

test('foldText: lowercase, accents stripped, ≥ 3 repeats → 2, apostrophes and no-break spaces', () => {
  assert.equal(foldText('ÉCOUTE Ça'), 'ecoute ca');
  assert.equal(foldText('Camilleeee mdrrrrr ???'), 'camillee mdrr ??');
  assert.equal(foldText('t’es où'), "t'es ou");
  assert.equal(foldText(`ok${String.fromCharCode(0x202f)}?`), 'ok ?');
  assert.equal(foldText('aaaAAA'), 'aa');
  for (const s of ['Ça va ?', 'MDRRRR', 'Œuvre', 'naïve']) assert.equal(foldText(foldText(s)), foldText(s));
  const { folded, cased } = foldPair('JO Éric veNNNNu');
  assert.equal(folded, 'jo eric vennu');
  assert.equal(cased, 'JO Eric veNNu');
  assert.equal(folded.length, cased.length);
});

test('meaningful file names and URL keys', () => {
  for (const n of ['image', 'unknown', 'IMG_2024', 'Screenshot_1', '20240101_120000', 'a3f9c2e1', 'aB3kD9xQ7zP2', 'xy']) assert.equal(meaningfulName(n), false, n);
  for (const n of ['plage', 'Facture EDF', 'mon_son', 'carte-du-monde']) assert.equal(meaningfulName(n), true, n);
  assert.equal(urlKey('https://youtu.be/abc?t=1'), urlKey('https://www.youtube.com/watch?v=abc'));
  assert.equal(urlKey('https://x.com/a/status/42'), urlKey('https://twitter.com/a/status/42?s=20'));
  assert.equal(urlKey('https://www.Example.org/Path/'), urlKey('https://example.org/path'));
});

test('paris() helper matches Intl (sanity of the fixtures)', () => {
  assert.equal(paris(21, 42), Date.UTC(2026, 9, 9, 19, 42));
});

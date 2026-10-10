'use strict';
/**
 * Step 01 (SPEC §21): export → data/corpus/corpus.sqlite.
 * - streams every usable file of step 00 with stream-json;
 * - timestamps carry the exporter's offset (-04:00): parsed to UTC ms, with `paris_date` and `paris_how`
 *   (dow*24+hour, Monday 0, Europe/Paris);
 * - text from `normalize.fromExport` with the People built from identity/confirmed.json (the same function that
 *   writes people.json in step 02, so mention labels agree), dropped system messages counted, commands flagged;
 * - reactions with their users, inline emoji codes (":joy:" → 😂) and custom emoji names collected; the per-message
 *   `roles` arrays are not kept;
 * - one row per message id (a duplicate id keeps its first occurrence, in file name order).
 * The corpus is rebuilt from scratch in a temporary file, then renamed: a re-run gives the same corpus.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { People } = require('../../src/core/people');
const { fromExport } = require('../../src/core/normalize');
const {
  baseSources, codeHash, hashJson, parisDate, parisHow, progress, readJsonIfExists, requireManifest,
} = require('./lib/common');
const { readHeader, streamMessages } = require('./lib/export');
const { openCorpus, setMeta, assignSeq } = require('./lib/corpus');
const { parseConfirmed, buildPeopleFile, personaIdsFromDir, labelHash } = require('./lib/identity');
const { cli } = require('./lib/runner');

/** @typedef {import('./lib/runner').StepContext} StepContext */
/** @typedef {import('./lib/runner').Fingerprint} Fingerprint */
/** @typedef {import('../../src/types').Turn} Turn */
/** @typedef {import('../../src/types').PeopleFile} PeopleFile */

/**
 * Step 00 statuses whose file is ingested. A partial file (log below 100 %, or messageCount ≠ parsed) is ingested
 * with a warning: step 00 already reported it, `--strict` refuses it, and dropping a whole channel silently would be
 * worse than mining what is there (§21: development may start on a partial export).
 */
const INGESTED = new Set(['ok', 'reexported', 'unknown', 'incomplete', 'mismatch']);
const PARTIAL = new Set(['incomplete', 'mismatch']);

/**
 * The People file used to normalize the text: confirmed persons and bot ids, no mined aliases (aliases do not
 * change the text). Without confirmed.json every human is unknown and mentions show their display names.
 * @param {import('./lib/common').Paths} p
 * @param {{ botAuthorIds?: string[] }} check
 * @param {(msg: string) => void} [warn]
 * @returns {PeopleFile}
 */
function ingestPeople(p, check, warn = () => {}) {
  const raw = readJsonIfExists(p.confirmed);
  if (!raw) {
    warn('identity/confirmed.json absent : identités non résolues dans le texte');
    return { version: 1, persons: [], thirdPartyBotIds: [...(check.botAuthorIds ?? [])], legacyPersonaBotIds: [] };
  }
  return buildPeopleFile(parseConfirmed(raw), { botIds: check.botAuthorIds ?? [], personaIds: personaIdsFromDir(p.personasDir) }).people;
}

/** @param {StepContext} ctx @returns {Fingerprint} */
function fingerprint(ctx) {
  const m00 = requireManifest(ctx.args.dataDir, '00', '01');
  const check = readJsonIfExists(ctx.paths.exportCheck);
  if (!check) throw new Error('export-check.json absent : relancez l\'étape 00');
  const inputs = {
    exportCheck: m00.outputHash,
    labels: labelHash(ingestPeople(ctx.paths, check)),
    code: codeHash(baseSources(__filename)),
  };
  return { hash: hashJson(inputs), inputs };
}

/** @param {string} file */
function removeDb(file) {
  for (const f of [file, `${file}-wal`, `${file}-shm`]) fs.rmSync(f, { force: true });
}

/**
 * @typedef {object} AuthorAgg
 * @property {boolean} isBot
 * @property {number} n
 * @property {number} first
 * @property {number} last
 * @property {Map<string, { field: string, value: string, n: number, first: number, last: number }>} names
 */

/**
 * @param {StepContext} ctx
 * @param {Fingerprint} fp
 */
async function run(ctx, fp) {
  const { log } = ctx;
  const check = readJsonIfExists(ctx.paths.exportCheck);
  const peopleFile = ingestPeople(ctx.paths, check, (msg) => log.warn(msg));
  const people = People.load(peopleFile, []);
  const exportDir = ctx.args.exportDir ?? check.exportDir;
  const channelNames = new Map(Object.entries(/** @type {Record<string, string>} */ (check.channelNames ?? {})));
  const roleNames = new Map(Object.entries(/** @type {Record<string, string>} */ (check.roleNames ?? {})));
  const guildId = String(check.guildId);

  const building = `${ctx.paths.corpus}.building`;
  removeDb(building);
  fs.mkdirSync(ctx.paths.corpusDir, { recursive: true });
  const db = openCorpus(building, { create: true });

  const insertMsg = db.prepare(`INSERT INTO messages(id, channel_id, ts, edited_ts, paris_date, paris_how, type, pinned,
      author_id, author_is_bot, author_kind, person_id, text_raw, text, is_command, reply_to, reply_to_author,
      mentions_json, media_json, reactions_json, n_reactions)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertReaction = db.prepare('INSERT OR IGNORE INTO reactions(message_id, channel_id, key, user_id) VALUES (?, ?, ?, ?)');
  const insertChannel = db.prepare(`INSERT INTO channels(id, name, type, category_id, category, parent_id, is_thread, file,
      status, export_count, ingested, dropped, first_ts, last_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

  /** @type {Map<string, AuthorAgg>} */
  const authors = new Map();
  /** @type {Map<string, { emoji: string, n: number }>} */
  const emojiCodes = new Map();
  /** @type {Map<string, { name: string, id: string, animated: boolean, n: number }>} */
  const customEmojis = new Map();
  /** @type {Set<string>} */
  const seen = new Set();
  const prog = progress(log, 'messages lus');
  let duplicates = 0;
  let droppedTotal = 0;

  /** @param {string} id @param {string} field @param {unknown} value @param {number} ts @param {boolean} isBot */
  const noteName = (id, field, value, ts, isBot) => {
    let a = authors.get(id);
    if (!a) {
      a = { isBot, n: 0, first: ts, last: ts, names: new Map() };
      authors.set(id, a);
    }
    if (typeof value !== 'string' || !value) return a;
    const k = `${field}\u0000${value}`;
    const e = a.names.get(k);
    if (e) {
      e.n++;
      e.first = Math.min(e.first, ts);
      e.last = Math.max(e.last, ts);
    } else a.names.set(k, { field, value, n: 1, first: ts, last: ts });
    return a;
  };
  /** @param {any} e emoji object of the export (inlineEmojis item or reaction.emoji) */
  const noteEmoji = (e) => {
    if (!e?.name) return;
    if (e.id) {
      const k = `${e.name}\u0000${e.id}`;
      const c = customEmojis.get(k);
      if (c) c.n++;
      else customEmojis.set(k, { name: String(e.name), id: String(e.id), animated: Boolean(e.isAnimated), n: 1 });
    } else if (e.code) {
      const c = emojiCodes.get(String(e.code));
      if (c) c.n++;
      else emojiCodes.set(String(e.code), { emoji: String(e.name), n: 1 });
    }
  };

  /** @type {{ file: string, channelId: string, status: string, messageCount: number|null }[]} */
  const fileList = check.files;
  for (const f of fileList) {
    const file = path.join(exportDir, f.file);
    const h = readHeader(file);
    const parentId = h.channel.type && /thread/i.test(h.channel.type) ? h.channel.categoryId : null;
    if (!INGESTED.has(f.status)) {
      insertChannel.run(h.channel.id, h.channel.name, h.channel.type, h.channel.categoryId, h.channel.category, parentId,
        parentId ? 1 : 0, f.file, f.status, f.messageCount ?? 0, 0, 0, null, null);
      continue;
    }
    if (PARTIAL.has(f.status)) log.warn('salon partiel ingéré tel quel', { channel: h.channel.id, status: f.status });
    /** @type {Map<string, string>} reply targets of this file: id → author id */
    const authorOf = new Map();
    /** @param {string} id @returns {Turn|null} */
    const lookup = (id) => {
      const a = authorOf.get(id);
      return a ? /** @type {Turn} */ (/** @type {unknown} */ ({ author: { id: a }, deleted: false, text: '' })) : null;
    };
    const nctx = { channel: h.channel, people, guildId, channelNames, roleNames, lookup };
    let ingested = 0;
    let dropped = 0;
    let first = Infinity;
    let last = -Infinity;
    db.exec('BEGIN');
    await streamMessages(file, (rec) => {
      prog.tick();
      const id = String(rec.id);
      authorOf.set(id, String(rec.author.id));
      if (seen.has(id)) {
        duplicates++;
        return;
      }
      seen.add(id);
      const turn = fromExport(rec, nctx);
      for (const e of rec.inlineEmojis ?? []) noteEmoji(e);
      for (const r of rec.reactions ?? []) noteEmoji(r.emoji);
      if (!turn) {
        dropped++;
        return;
      }
      const isBot = Boolean(rec.author.isBot);
      const a = noteName(turn.author.id, 'name', rec.author.name, turn.ts, isBot);
      noteName(turn.author.id, 'nick', rec.author.nickname, turn.ts, isBot);
      a.n++;
      a.first = Math.min(a.first, turn.ts);
      a.last = Math.max(a.last, turn.ts);
      first = Math.min(first, turn.ts);
      last = Math.max(last, turn.ts);
      const m = turn.mentions;
      const hasMentions = m.userIds.length > 0 || m.roleIds.length > 0 || m.everyone;
      const nReactions = turn.reactions.reduce((s, r) => s + r.count, 0);
      insertMsg.run(
        turn.id, turn.channelId, turn.ts, turn.editedTs, parisDate(turn.ts), parisHow(turn.ts), String(rec.type ?? 'Default'),
        rec.isPinned ? 1 : 0, turn.author.id, isBot ? 1 : 0, turn.author.kind, turn.author.personId,
        turn.textRaw, turn.text, turn.isCommand ? 1 : 0, turn.replyTo?.id ?? null, turn.replyTo?.authorId ?? null,
        hasMentions ? JSON.stringify(m) : null, turn.media.length ? JSON.stringify(turn.media) : null,
        turn.reactions.length ? JSON.stringify(turn.reactions) : null, nReactions,
      );
      for (const r of turn.reactions) for (const u of r.userIds) insertReaction.run(turn.id, turn.channelId, r.key, u);
      if (++ingested % 5000 === 0) {
        db.exec('COMMIT');
        db.exec('BEGIN');
      }
    });
    db.exec('COMMIT');
    droppedTotal += dropped;
    insertChannel.run(h.channel.id, h.channel.name, h.channel.type, h.channel.categoryId, h.channel.category, parentId,
      parentId ? 1 : 0, f.file, f.status, f.messageCount ?? null, ingested, dropped,
      Number.isFinite(first) ? first : null, Number.isFinite(last) ? last : null);
    log.info('salon ingéré', { channel: h.channel.id, ingested, dropped });
  }

  db.exec('BEGIN');
  const insAuthor = db.prepare('INSERT INTO authors(id, is_bot, messages, first_ts, last_ts) VALUES (?, ?, ?, ?, ?)');
  const insName = db.prepare('INSERT INTO author_names(author_id, field, value, n, first_ts, last_ts) VALUES (?, ?, ?, ?, ?, ?)');
  for (const [id, a] of authors) {
    insAuthor.run(id, a.isBot ? 1 : 0, a.n, a.n ? a.first : null, a.n ? a.last : null);
    for (const e of a.names.values()) insName.run(id, e.field, e.value, e.n, e.first, e.last);
  }
  const insCode = db.prepare('INSERT INTO emoji_codes(code, emoji, n) VALUES (?, ?, ?)');
  for (const [code, e] of emojiCodes) insCode.run(code, e.emoji, e.n);
  const insCustom = db.prepare('INSERT INTO custom_emojis(name, emoji_id, animated, n) VALUES (?, ?, ?, ?)');
  for (const e of customEmojis.values()) insCustom.run(e.name, e.id, e.animated ? 1 : 0, e.n);
  db.exec('COMMIT');

  log.info('numérotation des messages (seq)');
  assignSeq(db);
  // replies to a message of another file (a thread replying into its parent): author from the corpus
  db.exec(`UPDATE messages SET reply_to_author = (SELECT t.author_id FROM messages t WHERE t.id = messages.reply_to)
    WHERE reply_to IS NOT NULL AND reply_to_author IS NULL`);
  const counts = /** @type {Record<string, number>} */ (db.get(`SELECT count(*) AS messages, count(DISTINCT channel_id) AS channels,
    sum(is_command) AS commands, sum(reply_to IS NOT NULL) AS replies, sum(edited_ts IS NOT NULL) AS edited FROM messages`));
  const summary = {
    messages: Number(counts.messages),
    channelsWithMessages: Number(counts.channels),
    files: fileList.length,
    authors: authors.size,
    commands: Number(counts.commands ?? 0),
    replies: Number(counts.replies ?? 0),
    edited: Number(counts.edited ?? 0),
    droppedSystem: droppedTotal,
    duplicates,
    reactions: Number(db.get('SELECT count(*) AS n FROM reactions')?.n ?? 0),
    emojiCodes: emojiCodes.size,
    customEmojis: customEmojis.size,
  };
  // a rebuilt corpus has none of the columns and tables of steps 02–04: they must run again even when their own
  // inputs did not change, so every build gets a new output hash
  const build = crypto.randomUUID();
  db.tx(() => {
    setMeta(db, 'epoch', fp.hash);
    setMeta(db, 'build', build);
    setMeta(db, 'guildId', guildId);
    setMeta(db, 'ingest', JSON.stringify(summary));
  });
  db.close();
  removeDb(ctx.paths.corpus);
  fs.renameSync(building, ctx.paths.corpus);
  log.info('corpus écrit', { messages: summary.messages, authors: summary.authors });
  return { outputs: { corpus: ctx.paths.corpus }, outputHash: hashJson({ input: fp.hash, build }), summary };
}

/** @type {import('./lib/runner').Step} */
const step = { id: '01', title: 'ingest', fingerprint, run };
module.exports = { ...step, INGESTED };

if (require.main === module) cli(step);

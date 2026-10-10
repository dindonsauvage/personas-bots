#!/usr/bin/env node
'use strict';
/**
 * SYNTHETIC data dir of the fictional persona "exemple" (person "camille") for the WP12 tests:
 *   data/identity/people.json, data/stats/{camille.json, camille.lexicon.json, camille.charlm.json.gz,
 *   _server.charlm.json.gz, _global.json}, data/gifs/exemple.json, data/safety/denylist.json
 * (stats, lexicon, char LMs and GIFs reuse the WP6 post fixtures; data/bibles/exemple.md is hand-written).
 * The §20 retrieval index is not committed (binary): `buildIndex(file)` builds it from units.js — the tests call it
 * into a temp dir. Vectors come from the stub provider's hashed embedding, so a stub LLM retrieves sensibly.
 *
 *   node test/fixtures/persona/generate.js                    rewrite the JSON files
 *   node test/fixtures/persona/generate.js --index <file>     also write an index
 */
const fs = require('node:fs');
const path = require('node:path');
const { openDatabase } = require('../../../src/store/db');
const { People } = require('../../../src/core/people');
const { renderShotContext } = require('../../../src/core/render');
const { countWords, bucketOf } = require('../../../src/post/text');
const { copyKey, normalizeForCopy } = require('../../../src/post/anticopy');
const { hashEmbedding } = require('../../../src/llm/providers/stub');
const { keyText, quantize } = require('../../../src/persona/retrieval');
const { loadFixtures } = require('../post');
const { UNITS, CHANNELS } = require('./units');

/** @typedef {import('../../../src/types').Turn} Turn */
/** @typedef {import('../../../src/types').PeopleFile} PeopleFile */

const DIR = __dirname;
const DATA = path.join(DIR, 'data');
const EMBED_DIM = 1024;

/** Fake ids (1000…/9000…), the same scheme as the other synthetic fixtures. */
const IDS = Object.freeze({
  guild: '900000000000000001',
  camille: '100000000000000001',
  alex: '100000000000000002',
  sam: '100000000000000003',
  lea: '100000000000000004',
  botCamille: '100000000000000101',
  botLea: '100000000000000102',
});

/** @returns {PeopleFile} */
function makePeopleFile() {
  return {
    version: 1,
    persons: [
      { personId: 'camille', firstName: 'Camille', pronoun: 'elle', userIds: [IDS.camille],
        aliases: [{ a: 'camille', m: 'word' }, { a: 'cam', m: 'word' }], personaId: 'exemple' },
      { personId: 'alex', firstName: 'Alex', pronoun: 'il', userIds: [IDS.alex],
        aliases: [{ a: 'alex', m: 'word' }, { a: 'AX', m: 'case' }], personaId: null },
      { personId: 'sam', firstName: 'Sam', pronoun: 'il', userIds: [IDS.sam],
        aliases: [{ a: 'sam', m: 'vocativeOnly' }], personaId: null },
      { personId: 'lea', firstName: 'Léa', pronoun: 'elle', userIds: [IDS.lea],
        aliases: [{ a: 'léa', m: 'word' }], personaId: 'lea-bot' },
    ],
    thirdPartyBotIds: [],
    legacyPersonaBotIds: [],
  };
}

/** Persona configs People needs (bot accounts). */
const PERSONAS = Object.freeze([
  { id: 'exemple', personId: 'camille', botAliases: ['camille-bot'], discord: { botUserId: IDS.botCamille } },
  { id: 'lea-bot', personId: 'lea', botAliases: [], discord: { botUserId: IDS.botLea } },
]);

function makePeople() {
  return People.load(makePeopleFile(), PERSONAS);
}

/** The JSON data files, by path relative to data/. @returns {Record<string, unknown>} */
function jsonFiles() {
  const f = loadFixtures();
  return {
    'identity/people.json': makePeopleFile(),
    'stats/camille.json': f.stats,
    'stats/camille.lexicon.json': f.lexicon,
    'stats/_global.json': {
      version: 1,
      settleByUserId: {},
      convGapMinByChannel: {},
      serverMeans: {},
      inlineEmojiMap: { ':joy:': '😂', ':skull:': '💀' },
    },
    'gifs/exemple.json': f.gifs,
    'safety/denylist.json': { version: 1, global: ['terme-global-test'], byPerson: { camille: ['terme-prive-test'] } },
  };
}

/** Gzipped files copied byte for byte from the post fixtures. */
const GZ_FILES = Object.freeze({
  'stats/camille.charlm.json.gz': 'person.charlm.json.gz',
  'stats/_server.charlm.json.gz': 'server.charlm.json.gz',
});

/** @param {string} [root] */
function writeData(root = DATA) {
  for (const [rel, value] of Object.entries(jsonFiles())) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  }
  for (const [rel, src] of Object.entries(GZ_FILES)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.copyFileSync(path.join(DIR, '..', 'post', src), path.join(root, rel));
  }
}

/**
 * Turns of a unit's context.
 * @param {import('./units').UnitSource} u
 * @param {People} people
 * @returns {Turn[]}
 */
function contextTurns(u, people) {
  const end = Date.parse(u.at);
  const ch = CHANNELS[u.ch];
  return u.ctx.map(([who, text], i) => {
    const c = people.classify(IDS[who]);
    return {
      id: `${u.id * 10 + i}`,
      channelId: ch.id,
      parentId: null,
      guildId: IDS.guild,
      seq: i + 1,
      ts: end - (u.ctx.length - i) * 60_000,
      editedTs: null,
      deleted: false,
      author: { id: IDS[who], kind: 'human', personId: c.personId, personaId: null },
      textRaw: text,
      text,
      replyTo: null,
      mentions: { userIds: [], roleIds: [], everyone: false },
      media: [],
      reactions: [],
      isCommand: false,
      nonce: null,
    };
  });
}

/** §20 index DDL (data/index/<personaId>.sqlite). */
const INDEX_DDL = `
CREATE TABLE units(id INTEGER PRIMARY KEY, kind TEXT CHECK(kind IN('reply','opener')), is_anchor INTEGER,
  conv_id INTEGER, channel_id TEXT, channel_kind TEXT, ts INTEGER, interlocutor TEXT, was_addressed INTEGER,
  ctx_type TEXT, bucket TEXT, parts INTEGER, typicality REAL, split TEXT, tags TEXT,
  ctx_render TEXT, ctx_neutral TEXT, ctx_last TEXT, target_json TEXT);
CREATE VIRTUAL TABLE units_fts USING fts5(ctx_last, content='units', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
CREATE TABLE vecs(id INTEGER PRIMARY KEY, scale REAL, v BLOB);
CREATE TABLE copyset(h TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT);
`;

/**
 * Writes the §20 index of the synthetic units.
 * @param {string} file  e.g. a temp dir path, or ':memory:' (then the open Db is returned)
 * @param {{ units?: import('./units').UnitSource[], meta?: Record<string, string> }} [o]
 */
function buildIndex(file, o = {}) {
  const units = o.units ?? UNITS;
  const people = makePeople();
  const db = openDatabase(file);
  db.exec(INDEX_DDL);
  const neutral = (/** @type {Turn} */ t) => people.authorLabel(t.author, null);
  db.tx(() => {
    for (const u of units) {
      const turns = contextTurns(u, people);
      const lastOther = [...u.ctx].reverse().find(([who]) => who !== 'camille');
      const words = u.target.reduce((s, l) => s + countWords(l), 0);
      const ctxNeutral = keyText(turns, neutral);
      const ch = CHANNELS[u.ch];
      db.run(
        `INSERT INTO units(id, kind, is_anchor, conv_id, channel_id, channel_kind, ts, interlocutor, was_addressed, ctx_type,
          bucket, parts, typicality, split, tags, ctx_render, ctx_neutral, ctx_last, target_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        u.id, u.kind, u.anchor ? 1 : 0, u.conv, ch.id, ch.kind, Date.parse(u.at), lastOther ? lastOther[0] : null,
        u.ctxType === 'addressed' || u.ctxType === 'question_to_me' ? 1 : 0, u.ctxType, bucketOf(words),
        Math.min(4, u.target.length), u.anchor ? 60 : 50, 'train', JSON.stringify(u.tags ?? []),
        renderShotContext(turns, 'camille', people), ctxNeutral, turns[turns.length - 1].text, JSON.stringify(u.target),
      );
      const { scale, v } = quantize(hashEmbedding(ctxNeutral, EMBED_DIM));
      db.run('INSERT INTO vecs(id, scale, v) VALUES (?, ?, ?)', u.id, scale, new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
      for (const piece of [...u.target, u.target.join('\n')]) {
        if (normalizeForCopy(piece).length >= 25) db.run('INSERT OR IGNORE INTO copyset(h) VALUES (?)', copyKey(piece));
      }
    }
    db.exec('INSERT INTO units_fts(rowid, ctx_last) SELECT id, ctx_last FROM units');
    const meta = {
      channel_names: JSON.stringify(Object.fromEntries(Object.values(CHANNELS).map((c) => [c.id, c.name]))),
      units: String(units.length),
      ...o.meta,
    };
    for (const [k, v] of Object.entries(meta)) db.run('INSERT INTO meta(k, v) VALUES (?, ?)', k, v);
  });
  if (file === ':memory:') return db;
  db.close();
  return null;
}

if (require.main === module) {
  writeData();
  const i = process.argv.indexOf('--index');
  if (i > 0 && process.argv[i + 1]) buildIndex(path.resolve(process.argv[i + 1]));
  console.log('fixtures persona régénérées');
}

module.exports = { IDS, PERSONAS, DATA, EMBED_DIM, makePeopleFile, makePeople, jsonFiles, GZ_FILES, writeData, buildIndex, contextTurns };

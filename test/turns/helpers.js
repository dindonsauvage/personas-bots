'use strict';
/**
 * SYNTHETIC fixtures for the WP1 tests (fictional people, fake ids 1000…/9000…). No real chat data.
 */
const { People } = require('../../src/core/people');

/** @typedef {import('../../src/types').Turn} Turn */
/** @typedef {import('../../src/types').PeopleFile} PeopleFile */

const IDS = Object.freeze({
  guild: '900000000000000001',
  spam: '900000000000000101',
  general: '900000000000000102',
  thread: '900000000000000103',
  camille: '100000000000000001',
  alex: '100000000000000002',
  sam: '100000000000000003',
  lea: '100000000000000004',
  botCamille: '100000000000000101',
  botLea: '100000000000000102',
  extBot: '100000000000000201',
  legacyBot: '100000000000000301',
  deletedUser: '100000000000000999',
  stranger: '100000000000000777',
  role: '900000000000000555',
});

/** @returns {PeopleFile} */
function peopleFile() {
  return {
    version: 1,
    persons: [
      {
        personId: 'camille', firstName: 'Camille', pronoun: 'elle', userIds: [IDS.camille],
        aliases: [{ a: 'camille', m: 'word' }, { a: 'cam', m: 'word' }], personaId: 'exemple',
      },
      {
        personId: 'alex', firstName: 'Alex', pronoun: 'il', userIds: [IDS.alex],
        aliases: [{ a: 'alex', m: 'word' }, { a: 'AX', m: 'case' }], personaId: null,
      },
      {
        personId: 'sam', firstName: 'Sam', pronoun: 'il', userIds: [IDS.sam],
        aliases: [{ a: 'sam', m: 'vocativeOnly' }], personaId: null, displayFallback: 'Sam',
      },
      {
        personId: 'lea', firstName: 'Léa', pronoun: 'elle', userIds: [IDS.lea],
        aliases: [{ a: 'léa', m: 'word' }, { a: 'lele', m: 'word' }], personaId: 'lea-bot',
      },
      {
        personId: 'noe', firstName: 'Noé', pronoun: 'il', userIds: [],
        idRanges: [{ userId: IDS.deletedUser, from: '2020-01-01', to: '2020-12-31' }],
        aliases: [], personaId: null,
      },
    ],
    thirdPartyBotIds: [IDS.extBot],
    legacyPersonaBotIds: [IDS.legacyBot],
  };
}

const PERSONAS = Object.freeze([
  { id: 'exemple', personId: 'camille', botAliases: ['cam-bot'], discord: { botUserId: IDS.botCamille } },
  { id: 'lea-bot', personId: 'lea', botAliases: [], discord: { botUserId: IDS.botLea } },
]);

/** A fresh People (it remembers display names, so each test gets its own). */
function makePeople() {
  return People.load(peopleFile(), PERSONAS);
}

/** UTC ms of a Paris wall-clock time on 2026-10-09 (CEST, UTC+2). @param {number} h @param {number} m */
function paris(h, m, s = 0) {
  return Date.UTC(2026, 9, 9, h - 2, m, s);
}

/**
 * A normalized-looking turn (authors resolved like normalize does).
 * @param {Partial<Turn> & { id: string, by?: keyof typeof IDS, text?: string }} o
 * @returns {Turn}
 */
function turn(o) {
  const { by = 'alex', text = 'salut', ...rest } = o;
  const people = makePeople();
  const userId = IDS[by];
  const c = people.classify(userId);
  /** @type {Turn['author']} */
  const author = {
    id: userId,
    kind: c.kind === 'unknown' ? 'human' : c.kind,
    personId: c.personId,
    personaId: c.personaId,
  };
  return {
    channelId: IDS.spam,
    parentId: null,
    guildId: IDS.guild,
    seq: 0,
    ts: paris(21, 0),
    editedTs: null,
    deleted: false,
    author,
    textRaw: text,
    text,
    replyTo: null,
    mentions: { userIds: [], roleIds: [], everyone: false },
    media: [],
    reactions: [],
    isCommand: c.kind === 'extbot',
    nonce: null,
    ...rest,
  };
}

/**
 * In-memory TurnRepo (the store package implements the real one over SQLite).
 * `failNext` makes the next write throw, to test flush() retries.
 */
function memoryRepo() {
  /** @type {Map<string, { turn: Turn, anchorOnly: boolean }>} */
  const rows = new Map();
  const repo = {
    rows,
    failNext: 0,
    /** @param {Turn} t @param {{ anchorOnly?: boolean }} [o] */
    upsert(t, o) {
      if (repo.failNext > 0) {
        repo.failNext--;
        throw new Error('disque plein');
      }
      rows.set(t.id, { turn: structuredClone(t), anchorOnly: Boolean(o?.anchorOnly) });
    },
    /** @param {string} id */
    purge(id) {
      if (repo.failNext > 0) {
        repo.failNext--;
        throw new Error('disque plein');
      }
      rows.delete(id);
    },
    /** @param {string} channelId @param {{ limit: number, sinceTs: number }} o */
    recent(channelId, o) {
      const list = [...rows.values()]
        .filter((r) => !r.anchorOnly && r.turn.channelId === channelId && r.turn.ts >= o.sinceTs)
        .map((r) => structuredClone(r.turn))
        .sort((a, b) => a.seq - b.seq);
      return list.slice(-o.limit);
    },
  };
  return repo;
}

/** In-memory lastSeenId port (store `channels.setLastSeen`). */
function memorySeen() {
  /** @type {Map<string, string>} */
  const last = new Map();
  return {
    last,
    /** @param {string} channelId @param {string} messageId */
    setLastSeen(channelId, messageId) {
      last.set(channelId, messageId);
    },
  };
}

module.exports = { IDS, PERSONAS, peopleFile, makePeople, paris, turn, memoryRepo, memorySeen };

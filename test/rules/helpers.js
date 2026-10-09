'use strict';
/**
 * SYNTHETIC fixtures for the rule tests (addressing, scene, features): fictional people and fake ids
 * (1000…/9000…), invented French chat lines. No real name, id or message.
 *
 * FakePeople implements the part of People (core/people.js, §4) the rules use, with the same contract
 * (matchNames/matchBotAliases fold their input; positions in foldText(text)), so the rules are tested on their own.
 * test/rules/addressing.test.js runs every case against the real People too.
 */
const { foldPair, foldText } = require('../../src/core/normalize');

/** @typedef {import('../../src/types').Turn} Turn */
/** @typedef {import('../../src/types').Burst} Burst */
/** @typedef {import('../../src/types').PeopleFile} PeopleFile */
/** @typedef {import('../../src/types').Person} Person */
/** @typedef {import('../../src/types').TwinState} TwinState */
/** @typedef {import('../../src/core/scene').TranscriptLike} TranscriptLike */

const GUILD = '900000000000000001';
const CHANNEL = '900000000000000101';
/** Monday 5 October 2026, 21:00 in Paris (19:00 UTC, CEST). */
const T0 = Date.UTC(2026, 9, 5, 19, 0, 0);
const S = 1000;
const MIN = 60_000;

/** Fake Discord user ids of the fictional humans and of their persona bots. */
const U = Object.freeze({
  camille: '100000000000000011',
  alex: '100000000000000012',
  pierrel: '100000000000000013',
  sam: '100000000000000014',
  noemie: '100000000000000015',
  lea: '100000000000000016',
  cambot: '100000000000000111',
  alexbot: '100000000000000112',
  pebot: '100000000000000113',
  extbot: '100000000000000201',
  stranger: '100000000000000999',
});

/** @returns {PeopleFile} */
function makePeopleFile() {
  return {
    version: 1,
    persons: [
      { personId: 'camille', firstName: 'Camille', pronoun: 'elle', userIds: [U.camille],
        aliases: [{ a: 'camille', m: 'word' }, { a: 'cam', m: 'word' }], personaId: 'cambot' },
      { personId: 'alex', firstName: 'Alex', pronoun: 'il', userIds: [U.alex], aliases: [{ a: 'alex', m: 'word' }], personaId: 'alexbot' },
      { personId: 'pierrel', firstName: 'Pierre-Élie', pronoun: 'il', userIds: [U.pierrel],
        aliases: [{ a: 'pierre-élie', m: 'word' }, { a: 'PE', m: 'case' }], personaId: 'pebot' },
      { personId: 'sam', firstName: 'Sam', pronoun: 'il', userIds: [U.sam], aliases: [{ a: 'sam', m: 'vocativeOnly' }], personaId: null },
      { personId: 'noemie', firstName: 'Noémie', pronoun: 'elle', userIds: [U.noemie], aliases: [{ a: 'noémie', m: 'word' }], personaId: null },
      { personId: 'lea', firstName: 'Léa', pronoun: 'elle', userIds: [U.lea], aliases: [{ a: 'léa', m: 'word' }], personaId: null },
    ],
    thirdPartyBotIds: [U.extbot],
    legacyPersonaBotIds: [],
  };
}

/** Persona configs as People needs them. */
function makePersonas() {
  return [
    { id: 'cambot', personId: 'camille', botAliases: ['faux camille'], discord: { botUserId: U.cambot } },
    { id: 'alexbot', personId: 'alex', botAliases: [], discord: { botUserId: U.alexbot } },
    { id: 'pebot', personId: 'pierrel', botAliases: [], discord: { botUserId: U.pebot } },
  ];
}

const WORD_CHAR = /[\p{L}\p{N}]/u;

/**
 * Whole-word occurrences of `needle` in `hay`; boundaries are read in `folded` (same length as hay).
 * @param {string} hay
 * @param {string} folded
 * @param {string} needle
 */
function occurrences(hay, folded, needle) {
  /** @type {{ start: number, end: number }[]} */
  const out = [];
  if (!needle) return out;
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + 1)) {
    let end = i + needle.length;
    while (end < folded.length && folded[end] === needle[needle.length - 1] && WORD_CHAR.test(folded[end])) end++;
    const before = i === 0 || !WORD_CHAR.test(folded[i - 1]);
    const after = end >= folded.length || !WORD_CHAR.test(folded[end]);
    if (before && after) out.push({ start: i, end });
  }
  return out;
}

class FakePeople {
  /**
   * @param {PeopleFile} file
   * @param {ReturnType<typeof makePersonas>} personas
   * @param {{ caseInsensitive?: boolean }} [o]  caseInsensitive: match `m:'case'` aliases on the folded text (a sloppier People)
   */
  constructor(file, personas, o = {}) {
    this.o = o;
    /** @type {Map<string, Person>} */
    this.persons = new Map(file.persons.map((p) => [p.personId, p]));
    /** @type {Map<string, string>} */
    this.humans = new Map(file.persons.flatMap((p) => p.userIds.map((u) => /** @type {[string, string]} */ ([u, p.personId]))));
    /** @type {Map<string, { id: string, personId: string }>} */
    this.bots = new Map(personas.map((p) => [p.discord.botUserId, p]));
    this.extBots = new Set(file.thirdPartyBotIds);
    /** @type {{ personaId: string, folded: string }[]} */
    this.botAliases = personas.flatMap((p) => {
      const first = foldText(this.persons.get(p.personId)?.firstName ?? '');
      return [...p.botAliases, `faux ${first}`, `bot ${first}`, `${first} (bot)`].map((a) => ({ personaId: p.id, folded: foldText(a) }));
    });
  }

  /** @param {string} userId */
  classify(userId) {
    const bot = this.bots.get(userId);
    if (bot) return { kind: 'persona', personId: bot.personId, personaId: bot.id };
    const personId = this.humans.get(userId);
    if (personId) return { kind: 'human', personId, personaId: null };
    return { kind: this.extBots.has(userId) ? 'extbot' : 'unknown', personId: null, personaId: null };
  }

  /** @param {string} personId */
  person(personId) {
    return this.persons.get(personId) ?? null;
  }

  /** @param {string} personId */
  personaOfPerson(personId) {
    return this.persons.get(personId)?.personaId ?? null;
  }

  /** @param {string} userId */
  label(userId) {
    const c = this.classify(userId);
    const first = (/** @type {string} */ pid) => this.persons.get(pid)?.firstName ?? pid;
    if (c.kind === 'persona' && c.personId) return `${first(c.personId)} (bot)`;
    if (c.kind === 'human' && c.personId) return first(c.personId);
    return 'Inconnu';
  }

  /** @param {string} text */
  matchNames(text) {
    const { folded, cased } = foldPair(text);
    const botSpans = this.matchBotAliases(text);
    /** @type {{ personId: string, start: number, end: number, vocative: boolean }[]} */
    const out = [];
    for (const p of this.persons.values()) {
      for (const al of p.aliases) {
        const a = foldPair(al.a);
        const strict = al.m === 'case' && !this.o.caseInsensitive;
        for (const span of occurrences(strict ? cased : folded, folded, strict ? a.cased : a.folded)) {
          if (!botSpans.some((b) => span.start < b.end && b.start < span.end)) out.push({ personId: p.personId, ...span, vocative: false });
        }
      }
    }
    return out;
  }

  /** @param {string} text */
  matchBotAliases(text) {
    const folded = foldText(text);
    return this.botAliases.flatMap((b) => occurrences(folded, folded, b.folded).map((s) => ({ personaId: b.personaId, ...s })));
  }
}

/** Author records by key. */
const AUTHORS = Object.freeze(/** @type {const} */ ({
  camille: { id: U.camille, kind: 'human', personId: 'camille', personaId: null },
  alex: { id: U.alex, kind: 'human', personId: 'alex', personaId: null },
  pierrel: { id: U.pierrel, kind: 'human', personId: 'pierrel', personaId: null },
  sam: { id: U.sam, kind: 'human', personId: 'sam', personaId: null },
  noemie: { id: U.noemie, kind: 'human', personId: 'noemie', personaId: null },
  lea: { id: U.lea, kind: 'human', personId: 'lea', personaId: null },
  stranger: { id: U.stranger, kind: 'human', personId: null, personaId: null },
  cambot: { id: U.cambot, kind: 'persona', personId: 'camille', personaId: 'cambot' },
  alexbot: { id: U.alexbot, kind: 'persona', personId: 'alex', personaId: 'alexbot' },
  pebot: { id: U.pebot, kind: 'persona', personId: 'pierrel', personaId: 'pebot' },
  extbot: { id: U.extbot, kind: 'extbot', personId: null, personaId: null },
}));

/** @typedef {keyof typeof AUTHORS} AuthorKey */

let autoSeq = 0;

/**
 * @param {{ by?: AuthorKey, text?: string, ts?: number, seq?: number, id?: string, replyTo?: { id: string, authorId: string|null },
 *   mentions?: string[], everyone?: boolean, media?: Turn['media'], isCommand?: boolean, teacherForced?: boolean }} o
 * @returns {Turn}
 */
function turn(o) {
  const seq = o.seq ?? ++autoSeq;
  const text = o.text ?? '';
  /** @type {Turn} */
  const t = {
    id: o.id ?? `m${seq}`,
    channelId: CHANNEL,
    parentId: null,
    guildId: GUILD,
    seq,
    ts: o.ts ?? T0,
    editedTs: null,
    deleted: false,
    author: { ...AUTHORS[o.by ?? 'lea'] },
    textRaw: text,
    text,
    replyTo: o.replyTo ? { ...o.replyTo, excerpt: '…' } : null,
    mentions: { userIds: o.mentions ?? [], roleIds: [], everyone: o.everyone ?? false },
    media: o.media ?? [],
    reactions: [],
    isCommand: o.isCommand ?? false,
    nonce: null,
  };
  if (o.teacherForced) t.teacherForced = true;
  return t;
}

/**
 * @param {Turn[]} turns
 * @returns {Burst}
 */
function burstOf(turns) {
  return { channelId: CHANNEL, authorId: turns[0].author.id, turns, startTs: turns[0].ts, endTs: turns[turns.length - 1].ts };
}

/**
 * In-memory transcript over every turn (history and burst).
 * @param {Turn[]} turns
 * @returns {TranscriptLike}
 */
function transcriptOf(turns) {
  const byId = new Map(turns.map((t) => [t.id, t]));
  return {
    since: (seq) => turns.filter((t) => t.seq > seq),
    get: (id) => byId.get(id) ?? null,
    version: Math.max(0, ...turns.map((t) => t.seq)),
  };
}

/**
 * A conversation: history lines then burst lines, all by default 30 s apart ending at T0; seqs follow.
 * @param {Parameters<typeof turn>[0][]} history
 * @param {Parameters<typeof turn>[0][]} burst
 */
function scenario(history, burst) {
  const all = [...history, ...burst];
  const n = all.length;
  const made = all.map((o, i) => turn({ ts: T0 - (n - 1 - i) * 30 * S, ...o, seq: 1000 + i, id: o.id ?? `m${1000 + i}` }));
  const hist = made.slice(0, history.length);
  const b = burstOf(made.slice(history.length));
  return { history: hist, burst: b, transcript: transcriptOf(made) };
}

/** @param {TwinState} [state] @returns {(personaId: string) => TwinState} */
const twins = (state = 'HERE') => () => state;

module.exports = {
  GUILD, CHANNEL, T0, S, MIN, U, AUTHORS,
  makePeopleFile, makePersonas, FakePeople, turn, burstOf, transcriptOf, scenario, twins,
};

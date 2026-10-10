'use strict';
/**
 * Identity (SPEC §21 step 02, §20 people.json, AMENDMENTS A3/A4/A4-bis).
 *
 * The human-confirmed facts live in `data/identity/confirmed.json` (gitignored, H2): persons with their user ids,
 * first name, pronoun, persona link and seed aliases; the legacy persona bot accounts; Discord's shared
 * "Deleted User" placeholder ids. `people.json` is generated from it by step 02 (plus the aliases mined from the
 * corpus) and by nothing else, so the labels step 01 writes into the corpus text and the people.json the engine
 * loads always agree. To change an identity, edit confirmed.json and re-run the pipeline.
 */
const fs = require('node:fs');
const { z, PeopleFileSchema, parseOrThrow } = require('../../../src/data/schemas');
const { foldText } = require('../../../src/core/normalize');
const { hashJson } = require('./common');

/** @typedef {import('../../../src/types').PeopleFile} PeopleFile */
/** @typedef {import('../../../src/types').Person} Person */
/** @typedef {import('../../../src/types').PersonAlias} PersonAlias */

const Id = z.string().regex(/^\d{5,25}$/, 'identifiant Discord attendu');
const AliasSchema = z.object({ a: z.string().min(1), m: z.enum(['word', 'case', 'vocativeOnly']) });

const ConfirmedPersonSchema = z.object({
  personId: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, 'personId : minuscules ascii, chiffres, _ ou -'),
  firstName: z.string().min(1),
  pronoun: z.enum(['il', 'elle']),
  userIds: z.array(Id).default(() => []),
  idRanges: z.array(z.object({ userId: Id, from: z.string().optional(), to: z.string().optional() })).optional(),
  personaId: z.string().min(1).nullable().default(null),
  aliases: z.array(AliasSchema).default(() => []),
  /** folded forms the miner must never propose for this person (e.g. a too ambiguous short form) */
  rejectAliases: z.array(z.string().min(1)).default(() => []),
  displayFallback: z.string().min(1).optional(),
  note: z.string().optional(),
});

const ConfirmedSchema = z.object({
  version: z.literal(1),
  persons: z.array(ConfirmedPersonSchema),
  /** Discord's shared placeholder of deleted accounts: never a person by id (A4-bis) */
  deletedUserIds: z.array(Id).default(() => []),
  /** the old persona bot accounts: their messages are bot output, never mined */
  legacyPersonaBotIds: z.array(Id).default(() => []),
  /** extra third-party bots not flagged isBot in the export (isBot authors are added automatically) */
  thirdPartyBotIds: z.array(Id).default(() => []),
  note: z.string().optional(),
}).superRefine((c, ctx) => {
  const seen = new Set();
  c.persons.forEach((p, i) => {
    for (const key of [`p:${p.personId}`, ...p.userIds.map((u) => `u:${u}`), ...(p.personaId ? [`a:${p.personaId}`] : [])]) {
      if (seen.has(key)) ctx.addIssue({ code: 'custom', message: `doublon ${key.slice(2)}`, path: ['persons', i] });
      seen.add(key);
    }
    for (const u of p.userIds) {
      if (c.deletedUserIds.includes(u) || c.legacyPersonaBotIds.includes(u)) {
        ctx.addIssue({ code: 'custom', message: 'un id de compte supprimé ou de bot ne peut pas être une personne', path: ['persons', i] });
      }
    }
  });
});

/** @typedef {import('zod').output<typeof ConfirmedSchema>} Confirmed */
/** @typedef {Confirmed['persons'][number]} ConfirmedPerson */

/**
 * @param {unknown} raw parsed confirmed.json
 * @returns {Confirmed}
 */
function parseConfirmed(raw) {
  return parseOrThrow(ConfirmedSchema, raw, 'identity/confirmed.json');
}

/**
 * Persona config ids = the file names of data/personas/*.json (the files themselves hold tokens: never read here).
 * @param {string} dir
 * @returns {string[]}
 */
function personaIdsFromDir(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => /^[A-Za-z0-9][A-Za-z0-9_-]*\.json$/.test(f)).map((f) => f.slice(0, -5)).sort();
}

/**
 * Alias of a first name: "word" (folded) from 3 letters on, "case" (as written) below, e.g. "AX".
 * @param {string} firstName
 * @returns {PersonAlias}
 */
function firstNameAlias(firstName) {
  const f = foldText(firstName.trim());
  return f.replace(/[^\p{L}\p{N}]/gu, '').length <= 2 ? { a: firstName.trim(), m: 'case' } : { a: f, m: 'word' };
}

/**
 * Comparison key of an alias: its folded form (case aliases keep their case).
 * @param {PersonAlias} al
 */
function aliasKey(al) {
  return al.m === 'case' ? `case:${al.a.trim()}` : foldText(al.a.trim());
}

/**
 * @typedef {object} BuildOptions
 * @property {Iterable<string>} [botIds]  ids flagged isBot in the export (third-party bots unless legacy)
 * @property {readonly string[]} [personaIds]  persona config ids that exist (data/personas/*.json); null = no check
 * @property {Map<string, PersonAlias[]>} [mined]  accepted mined aliases per personId
 */

/**
 * people.json (§20) from the confirmed facts. Persons sorted by personId; aliases: first name, confirmed seeds,
 * mined ones (minus rejectAliases and anything that is another person's first name or seed alias).
 * A persona link whose config file does not exist is dropped (and reported by the caller).
 * @param {Confirmed} c
 * @param {BuildOptions} [o]
 * @returns {{ people: PeopleFile, droppedPersonaLinks: string[] }}
 */
function buildPeopleFile(c, o = {}) {
  const personaIds = o.personaIds ? new Set(o.personaIds) : null;
  /** @type {string[]} */
  const droppedPersonaLinks = [];
  /** @type {Map<string, string>} alias key → personId (first names and seeds: protected) */
  const owned = new Map();
  for (const p of c.persons) {
    for (const al of [firstNameAlias(p.firstName), ...p.aliases]) owned.set(aliasKey(al), p.personId);
  }
  const persons = [...c.persons].sort((a, b) => (a.personId < b.personId ? -1 : a.personId > b.personId ? 1 : 0)).map((p) => {
    const reject = new Set(p.rejectAliases.map((a) => foldText(a.trim())));
    /** @type {PersonAlias[]} */
    const aliases = [];
    const keys = new Set();
    /** @param {PersonAlias} al @param {boolean} seed */
    const add = (al, seed) => {
      const k = aliasKey(al);
      if (!al.a.trim() || keys.has(k)) return;
      if (!seed && (reject.has(foldText(al.a.trim())) || (owned.has(k) && owned.get(k) !== p.personId))) return;
      keys.add(k);
      aliases.push({ a: al.m === 'case' ? al.a.trim() : foldText(al.a.trim()), m: al.m });
    };
    add(firstNameAlias(p.firstName), true);
    for (const al of p.aliases) add(al, true);
    for (const al of o.mined?.get(p.personId) ?? []) add(al, false);
    let personaId = p.personaId;
    if (personaId && personaIds && !personaIds.has(personaId)) {
      droppedPersonaLinks.push(`${p.personId}→${personaId}`);
      personaId = null;
    }
    /** @type {Person} */
    const person = {
      personId: p.personId,
      firstName: p.firstName,
      pronoun: p.pronoun,
      userIds: [...p.userIds],
      aliases,
      personaId,
    };
    if (p.idRanges?.length) person.idRanges = p.idRanges.map((r) => ({ ...r }));
    if (p.displayFallback) person.displayFallback = p.displayFallback;
    return person;
  });
  const legacy = new Set(c.legacyPersonaBotIds);
  const thirdParty = [...new Set([...(o.botIds ?? []), ...c.thirdPartyBotIds])].filter((id) => !legacy.has(id)).sort(compareIds);
  const people = parseOrThrow(PeopleFileSchema, {
    version: 1,
    persons,
    thirdPartyBotIds: thirdParty,
    legacyPersonaBotIds: [...legacy].sort(compareIds),
  }, 'people.json généré');
  return { people, droppedPersonaLinks };
}

/** Snowflake order (numeric). @param {string} a @param {string} b */
function compareIds(a, b) {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

/**
 * The part of people.json that changes the corpus text (mention labels, author kinds): hashed into step 01's input.
 * @param {PeopleFile} p
 */
function labelHash(p) {
  return hashJson({
    persons: p.persons.map((x) => [x.personId, x.firstName, x.displayFallback ?? null, x.userIds, x.idRanges ?? null, x.personaId]),
    bots: [p.thirdPartyBotIds, p.legacyPersonaBotIds],
  });
}

// ───────────────────────────── alias mining (decision part; the corpus scan is in 02-identity.js) ─────────────────────────────

/**
 * Never proposed as an alias: generic address terms, interjections and very common words seen at vocative
 * positions (the evidence test would mostly reject them anyway; this list makes it certain).
 */
const ALIAS_STOP = new Set([
  'mec', 'mecs', 'gros', 'grosse', 'frero', 'frere', 'freres', 'frerot', 'reuf', 'bro', 'poto', 'potes', 'wesh', 'wsh', 'chef',
  'boss', 'khey', 'kheys', 'akhi', 'bg', 'bebe', 'cheri', 'cherie', 'mon', 'ma', 'les', 'gars', 'mdr', 'ptdr', 'lol', 'xd',
  'oui', 'ouais', 'non', 'nan', 'bon', 'bah', 'ben', 'ah', 'oh', 'eh', 'hein', 'quoi', 'merci', 'stp', 'svp', 'pls', 'salut',
  'slt', 'yo', 'cc', 'coucou', 'bonjour', 'bonsoir', 'gg', 'ok', 'okay', 'oki', 'mais', 'et', 'ou', 'donc', 'alors', 'tu', 'toi',
  'vous', 'on', 'il', 'elle', 'je', 'moi', 'nous', 'ils', 'elles', 'ca', 'ce', 'cette', 'le', 'la', 'un', 'une', 'des', 'du',
  'de', 'a', 'en', 'pour', 'par', 'avec', 'sur', 'pas', 'plus', 'tout', 'tous', 'rien', 'jamais', 'si', 'aussi', 'trop',
  'tres', 'bien', 'mal', 'ptn', 'putain', 'fdp', 'ntm', 'tg', 'connard', 'batard', 'encule', 'mdrr', 'jpp', 'wtf',
  'genre', 'franchement', 'vraiment', 'jsp', 'tkt', 'bref', 'voila', 'attends', 'attend', 'regarde', 'viens', 'vas', 'va',
  'fais', 'dis', 'arrete', 'bravo', 'pardon', 'dsl', 'desole', 'chaud', 'go', 'gogo', 'allez', 'aller', 'the', 'you', 'what',
  'everyone', 'here', 'bot', 'bots', 'hmm', 'mmh', 'euh', 'heu', 'ahh', 'aah', 'ohh', 'oof', 'yep', 'nope', 'wow', 'bruh',
  'nice', 'yes', 'no', 'ouin', 'please', 'stop', 'merde', 'bordel', 'con', 'conne', 'lien', 'hate', 'aide',
]);

/**
 * @typedef {object} AliasEvidence
 * @property {string} token  folded
 * @property {Map<string, number>} votes  personId → vocative uses whose evidence (reply target, single mention,
 *   next speaker within 3 min) is that person
 * @property {Map<string, Map<string, number>>} votesByAuthor  personId → author id → votes
 * @property {number} vocative  uses at a vocative position (with or without evidence)
 * @property {number} total  uses anywhere
 * @property {number} upper  vocative uses written in capitals
 */

/**
 * @typedef {object} AliasDecision
 * @property {string} token
 * @property {string|null} personId  the person the decision is about
 * @property {boolean} accepted
 * @property {'own'|'data'|null} path  own: derived from that person's names; data: evidence alone
 * @property {PersonAlias|null} alias
 * @property {string} reason  "ok" or why not
 * @property {number} votes  votes for that person
 * @property {number} precision  votes / all votes of the token
 * @property {number} lift  precision / base share of that person
 * @property {number} authors  distinct authors voting for that person
 * @property {number} vocativeShare  vocative uses / all uses of the token
 */

const ALIAS_RULES = Object.freeze({
  /** own path: a token derived from the person's own names (first name, usernames, nicknames, persona id) */
  ownMinVotes: 5,
  ownMinAuthors: 2,
  ownMinLift: 1.5,
  ownMinPrecision: 0.1,
  /** data path: any token, evidence alone (strict: in a busy dyad the next speaker is predictable) */
  dataMinVotes: 30,
  dataMinPrecision: 0.5,
  dataMinLift: 2,
  dataMinAuthors: 5,
  dataMaxTopAuthorShare: 0.5,
  maxSecondShare: 0.5,
  /** names are used both to call and to refer to someone: interjections are (almost) only at vocative positions */
  dataVocativeShare: [0.35, 0.8],
  minVocativeShare3: 0.25,
  caseUpperShare: 0.7,
});

const LEET = /** @type {Record<string, string>} */ ({ 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't' });

/**
 * Tokens a display name gives as alias candidates: the folded words (digits read as letters: "z0rg0n" → "zorgon"),
 * camel-case parts of ≥ 3 letters, the whole name squeezed, and prefixes / suffixes of ≥ 3 letters of words of
 * ≥ 5 letters (nicknames are often a cut name).
 * @param {string} raw
 * @returns {Set<string>}
 */
function nameTokens(raw) {
  /** @type {Set<string>} */
  const out = new Set();
  const camel = String(raw).replace(/(\p{Ll}{3,})(\p{Lu}\p{Ll}{2,})/gu, '$1 $2');
  for (const s of [String(raw), camel]) {
    const f = foldText(s).replace(/[013457]/g, (d) => LEET[d]);
    const whole = f.replace(/[^\p{L}]/gu, '');
    if (whole.length >= 3 && whole.length <= 24) out.add(whole);
    for (const t of f.split(/[^\p{L}]+/u)) if (t.length >= 3) out.add(t);
  }
  for (const t of [...out]) {
    if (t.length < 5) continue;
    for (let k = 3; k < t.length; k++) {
      out.add(t.slice(0, k));
      out.add(t.slice(t.length - k));
    }
  }
  return out;
}

/**
 * Decides whether a token is an alias (pure). `owners` are the persons whose own names give this token: for them a
 * weaker evidence suffices (their share of the evidence must still be ≥ 1.5 × their base share); any other token
 * must pass the strict data rules. `base` is each person's share among the evidence of all messages, so that a very
 * active person does not collect every interjection.
 * @param {AliasEvidence} ev
 * @param {Map<string, number>} base personId → share
 * @param {readonly string[]} [owners]
 * @param {Partial<typeof ALIAS_RULES>} [rules]
 * @returns {AliasDecision}
 */
function decideAlias(ev, base, owners = [], rules = {}) {
  const r = { ...ALIAS_RULES, ...rules };
  const all = [...ev.votes.values()].reduce((s, v) => s + v, 0);
  const vocativeShare = ev.total > 0 ? ev.vocative / ev.total : 0;
  /** @param {string|null} p */
  const stats = (p) => {
    const votes = p ? ev.votes.get(p) ?? 0 : 0;
    const precision = all > 0 ? votes / all : 0;
    const share = p ? base.get(p) ?? 0 : 0;
    const byAuthor = p ? ev.votesByAuthor.get(p) ?? new Map() : new Map();
    return { votes, precision, lift: share > 0 ? precision / share : 0, authors: byAuthor.size, topAuthor: Math.max(0, ...byAuthor.values()) };
  };
  /** @param {string|null} p @param {'own'|'data'|null} path @param {string} reason @returns {AliasDecision} */
  const out = (p, path, reason) => {
    const s = stats(p);
    return {
      token: ev.token, personId: p, accepted: reason === 'ok', path, alias: reason === 'ok' ? aliasFor(ev, r) : null, reason,
      votes: s.votes, precision: s.precision, lift: s.lift, authors: s.authors, vocativeShare,
    };
  };
  const ranked = [...ev.votes.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const best = ranked[0]?.[0] ?? null;
  if (ALIAS_STOP.has(ev.token) || ev.token.length < 2 || /^\d+$/.test(ev.token)) return out(owners[0] ?? best, null, 'mot courant');

  const own = [...owners].map((p) => ({ p, s: stats(p) }))
    .filter(({ s }) => s.votes >= r.ownMinVotes && s.authors >= r.ownMinAuthors && s.lift >= r.ownMinLift && s.precision >= r.ownMinPrecision)
    .sort((a, b) => b.s.lift - a.s.lift || (a.p < b.p ? -1 : 1));
  if (own.length > 0) return out(own[0].p, 'own', 'ok');
  if (owners.length > 0 && !owners.includes(/** @type {string} */ (best))) return out(owners[0], 'own', 'indices insuffisants pour ce nom');

  const s = stats(best);
  const second = ranked[1]?.[1] ?? 0;
  if (s.votes < r.dataMinVotes) return out(best, 'data', 'trop peu d\'indices');
  if (s.precision < r.dataMinPrecision) return out(best, 'data', 'cible trop dispersée');
  if (s.lift < r.dataMinLift) return out(best, 'data', 'pas plus fréquent que le hasard');
  if (second > r.maxSecondShare * s.votes) return out(best, 'data', 'deux personnes plausibles');
  if (s.authors < r.dataMinAuthors || s.topAuthor > r.dataMaxTopAuthorShare * s.votes) return out(best, 'data', 'employé par trop peu de personnes');
  if (vocativeShare < r.dataVocativeShare[0] || vocativeShare > r.dataVocativeShare[1]) return out(best, 'data', 'pas un usage de nom');
  return out(best, 'data', 'ok');
}

/**
 * Mode of an accepted alias: ≤ 2 letters → "case" when mostly written in capitals ("AX"), else "vocativeOnly";
 * 3 letters often used outside the vocative → "vocativeOnly"; otherwise "word".
 * @param {AliasEvidence} ev
 * @param {typeof ALIAS_RULES} r
 * @returns {PersonAlias}
 */
function aliasFor(ev, r) {
  const letters = ev.token.replace(/[^\p{L}\p{N}]/gu, '').length;
  if (letters <= 2) {
    return ev.vocative > 0 && ev.upper / ev.vocative >= r.caseUpperShare
      ? { a: ev.token.toUpperCase(), m: 'case' }
      : { a: ev.token, m: 'vocativeOnly' };
  }
  if (letters === 3 && ev.total > 0 && ev.vocative / ev.total < r.minVocativeShare3) return { a: ev.token, m: 'vocativeOnly' };
  return { a: ev.token, m: 'word' };
}

module.exports = {
  ConfirmedSchema,
  parseConfirmed,
  personaIdsFromDir,
  firstNameAlias,
  aliasKey,
  buildPeopleFile,
  labelHash,
  compareIds,
  nameTokens,
  ALIAS_STOP,
  ALIAS_RULES,
  decideAlias,
};

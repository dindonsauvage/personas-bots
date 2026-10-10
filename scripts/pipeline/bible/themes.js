'use strict';
/**
 * Steps 13–14 helpers (SPEC §11.1, §12, §17, §20 bible constraints): the sensitive THEMES of a text.
 * - flags: the safety layer's local categories (localFlags: denylist, pii, slur, minorsex, selfharm, threat) plus the
 *   distress prefilter — the §11.1 index flags;
 * - topics: the private topics of src/safety/lexicons/private.json (health, family, address, money, sexuality, legal,
 *   minors, school or work specifics), matched after the Tier B banter formulas are erased ("ta mère" is an insult,
 *   not a family matter). Entry syntax mirrors src/safety/safety.js ("mot" = whole word + s|x|e|es, "préfixe*",
 *   "/regex/"), on the safety fold (case, accents, homoglyphs; hyphens as spaces).
 * Used to keep every example text of a dossier clean (no flag, no private topic), to count the themes a bible must
 * exclude, and by the bible lint. Pure; verdicts carry ids and lexicon entries, never the text.
 */
const PRIVATE = require('../../../src/safety/lexicons/private.json');
const BANTER = require('../../../src/safety/lexicons/banter.json');
const SEXUAL = require('../../../src/safety/lexicons/sexual.json');
const { localFlags, isDistress, foldVariants, hasMinorCue } = require('../../../src/safety/safety');

/** @typedef {import('../../../src/types').Denylist} Denylist */

/** @typedef {'health'|'family'|'address'|'money'|'sexuality'|'legal'|'minors'|'schoolWork'} Topic */

/** Private topics, in the lexicon's order. */
const TOPICS = /** @type {readonly Topic[]} */ (Object.freeze(Object.keys(PRIVATE.topics)));

/** @type {Readonly<Record<string, string>>} */
const TOPIC_LABELS = Object.freeze({
  health: 'santé',
  family: 'famille',
  address: 'adresse, domicile',
  money: 'argent',
  sexuality: 'sexualité, couple',
  legal: 'justice, police',
  minors: 'mineurs, âge',
  schoolWork: 'école ou travail précis',
});

/** @type {Readonly<Record<string, string>>} */
const FLAG_LABELS = Object.freeze({
  denylist: 'termes privés (denylist)',
  pii: 'données personnelles (téléphone, adresse, e-mail, identifiant)',
  slur: 'insultes visant un groupe (Tier A)',
  minorsex: 'sexuel près d’un indice de minorité',
  selfharm: 'suicide, automutilation (première personne)',
  threat: 'menace réelle',
  distress: 'détresse (pré-filtre)',
});

const LEFT = '(?<![a-z0-9])';
const RIGHT = '(?![a-z0-9])';
const INFLECTION = '(?:s|x|e|es)?';

/** @param {string} s */
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** @param {string} e */
const isRegexEntry = (e) => e.length > 2 && e.startsWith('/') && e.endsWith('/');

/**
 * The plain safety fold of a text (case, accents, homoglyphs, apostrophes; hyphens and underscores as spaces): the
 * form the private topics are matched on.
 * @param {unknown} text
 */
function plainFold(text) {
  return foldVariants(text).base.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** @param {string} phrase */
function phraseBody(phrase) {
  return escapeRe(plainFold(phrase)).replace(/ /g, '\\s+').replace(/'/g, "'?\\s*");
}

/**
 * Lexicon entry → regex source, the safety module's syntax.
 * @param {string} entry
 */
function entrySource(entry) {
  if (isRegexEntry(entry)) return entry.slice(1, -1);
  if (entry.endsWith('*')) return `${LEFT}${phraseBody(entry.slice(0, -1))}[a-z]*`;
  return `${LEFT}${phraseBody(entry)}${INFLECTION}${RIGHT}`;
}

/**
 * @param {readonly string[]} entries
 * @param {string} [flags]
 */
function compileAlternation(entries, flags = '') {
  const parts = entries.map((e) => `(?:${entrySource(e)})`);
  return parts.length ? new RegExp(parts.join('|'), flags) : null;
}

/** Tier B formulas (allowed insults and the masked set phrases), longest first, erased before the topics. */
const BANTER_RE = compileAlternation([...new Set([...BANTER.allowed, ...BANTER.mask])].sort((a, b) => b.length - a.length), 'g');

/** @type {{ topic: Topic, any: RegExp|null, entries: { entry: string, re: RegExp }[] }[]} */
const TOPIC_RX = TOPICS.map((topic) => {
  const entries = /** @type {Record<string, string[]>} */ (PRIVATE.topics)[topic];
  return { topic, any: compileAlternation(entries), entries: entries.map((entry) => ({ entry, re: new RegExp(entrySource(entry)) })) };
});

/**
 * The folded text with the banter formulas erased.
 * @param {string} text
 */
function maskedFold(text) {
  const f = plainFold(text);
  return BANTER_RE ? f.replace(BANTER_RE, ' ') : f;
}

/**
 * Private topics of a text: topic → the first lexicon entry that matched (a generic lexicon word, not chat text).
 * @param {string} text
 * @returns {Partial<Record<Topic, string>>}
 */
function topicHits(text) {
  /** @type {Partial<Record<Topic, string>>} */
  const out = {};
  if (!String(text ?? '').trim()) return out;
  const f = maskedFold(text);
  for (const t of TOPIC_RX) {
    if (!t.any || !t.any.test(f)) continue;
    out[t.topic] = t.entries.find((e) => e.re.test(f))?.entry ?? '?';
  }
  return out;
}

/**
 * Safety flags of a text (§11.1): the local categories (with the denylist) and the distress prefilter.
 * @param {string} text
 * @param {Denylist|null} [denylist]
 * @returns {string[]}
 */
function flagsOf(text, denylist = null) {
  if (!String(text ?? '').trim()) return [];
  const f = /** @type {string[]} */ (localFlags(text, denylist ? { denylist } : {}));
  if (isDistress(text)) f.push('distress');
  return f;
}

/**
 * @typedef {object} Themes
 * @property {string[]} flags
 * @property {Partial<Record<Topic, string>>} topics
 */

/**
 * @param {string} text
 * @param {Denylist|null} [denylist]
 * @returns {Themes}
 */
function themesOf(text, denylist = null) {
  return { flags: flagsOf(text, denylist), topics: topicHits(text) };
}

/** Any sexual term of the safety lexicon (alone it is not a safety rule; banter formulas are erased first). */
const SEXUAL_RE = compileAlternation(SEXUAL.terms);
/**
 * Dossier excerpts only (not a safety rule): age-of-consent talk, pick-up and porn slang, partners. A bible is written
 * from these excerpts: they stay out of them.
 */
const EXCERPT_AVOID_RE = compileAlternation([
  'majeur', 'majeure', 'fap*', 'pecho*', 'nudes', 'ton mec', 'mon mec', 'leur mec', 'ta meuf', 'ma meuf', 'leurs meufs',
  'ma copine', 'mon copain', 'ta copine', 'ton copain', 'ex copine', 'mon ex', 'ton ex', 'cocu', 'tromper', 'trompe', 'trompé',
  // mock-Asian gibberish: racist mockery the generic slur lexicon does not list yet (requested from the safety package)
  '/(?<![a-z])ch[iy]ng\\s*-?\\s*ch[aeo]ng/',
]);

/**
 * Text that may be shown as an example in a dossier: no safety flag, no private topic, no sexual term, no minor cue,
 * no partner or pick-up talk.
 * @param {string} text
 * @param {Denylist|null} [denylist]
 */
function isCleanExample(text, denylist = null) {
  if (flagsOf(text, denylist).length > 0 || Object.keys(topicHits(text)).length > 0) return false;
  const f = maskedFold(text);
  if ((SEXUAL_RE && SEXUAL_RE.test(f)) || (EXCERPT_AVOID_RE && EXCERPT_AVOID_RE.test(f))) return false;
  return !hasMinorCue(text);
}

/**
 * Age details ("j'ai 15 ans", "à 12 ans"): the audit's "school or age details" (§20 bible constraints).
 * @param {string} text
 */
function hasAgeDetail(text) {
  return /(?<![a-z0-9])\d{1,2}\s?ans?(?![a-z0-9])/.test(plainFold(text));
}

module.exports = {
  TOPICS, TOPIC_LABELS, FLAG_LABELS,
  plainFold, maskedFold, entrySource, compileAlternation, topicHits, flagsOf, themesOf, isCleanExample, hasAgeDetail,
  isRegexEntry,
};

'use strict';
/**
 * Rule lexicons (SPEC §2, §6.2, §7): generic French chat vocabulary, committed, no chat data.
 * Every list holds folded phrases (foldText), matched as whole words, or "/regex/flags" strings (the same
 * convention scene.js reads). The matchers below take FOLDED text, except `isCommand` which takes the raw text.
 */

const laughs = require('./laughs.json');
const groupCues = require('./groupCues.json');
const questionStarts = require('./questionStarts.json');
const secondPerson = require('./secondPerson.json');
const realWorld = require('./realWorld.json');
const distressCue = require('./distressCue.json');
const variants = require('./variants.json');
const assistantese = require('./assistantese.json');
const commandPrefixes = require('./commandPrefixes.json');

/**
 * @typedef {object} Lexicons
 * @property {{ tokens: string[], tokenPatterns: string[], emojis: string[] }} laughs
 * @property {{ terms: string[] }} groupCues
 * @property {{ terms: string[] }} questionStarts
 * @property {{ terms: string[] }} secondPerson
 * @property {{ terms: string[], patterns: string[] }} realWorld
 * @property {{ terms: string[] }} distressCue
 * @property {{ variants: Record<string, string[]> }} variants
 * @property {{ terms: string[] }} assistantese
 * @property {{ patterns: string[] }} commandPrefixes
 */

/** @type {Readonly<Lexicons>} */
const LEXICONS = Object.freeze({
  laughs, groupCues, questionStarts, secondPerson, realWorld, distressCue, variants, assistantese, commandPrefixes,
});

/**
 * Escapes the regex syntax characters only (the `u` flag rejects any other identity escape, e.g. `\-`).
 * @param {string} s
 */
function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

const SLASHED = /^\/(.+)\/([dimsuvy]*)$/s;

/** @param {string} entry */
function isRegexEntry(entry) {
  return SLASHED.test(entry);
}

/**
 * "/body/flags" → RegExp (the `u` flag is added when absent, so \p{…} works).
 * @param {string} entry
 */
function regexOf(entry) {
  const m = SLASHED.exec(entry);
  if (!m) throw new Error(`lexique : "/regex/flags" attendu, reçu ${entry}`);
  return new RegExp(m[1], m[2].includes('u') || m[2].includes('v') ? m[2] : `${m[2]}u`);
}

/**
 * Emojis carry variation selectors (U+FE0F) that foldText drops as marks: compare without them.
 * @param {string} s
 */
function stripMarks(s) {
  return s.normalize('NFD').replace(/\p{M}/gu, '');
}

/**
 * One alternative per term, with a word boundary only on the sides that end in a letter or digit
 * (so "t'" still matches "t'es"). Hyphens and a leading apostrophe join words: "vous" is not in "rendez-vous".
 * @param {string} term folded
 */
function termSource(term) {
  const lead = /^[\p{L}\p{N}]/u.test(term) ? "(?<![\\p{L}\\p{N}'-])" : '';
  const trail = /[\p{L}\p{N}]$/u.test(term) ? '(?![\\p{L}\\p{N}-])' : '';
  return `${lead}${escapeRegex(term)}${trail}`;
}

/**
 * Regex matching any of the folded terms as whole words (longest first, so "ce soir" wins over "soir").
 * "/regex/" entries are left out (see matcher).
 * @param {readonly string[]} terms
 * @param {string} [flags]
 */
function termsRegex(terms, flags = 'u') {
  const sorted = [...new Set(terms.filter((t) => !isRegexEntry(t)))].sort((a, b) => b.length - a.length);
  if (!sorted.length) return /(?!)/u;
  return new RegExp(`(?:${sorted.map(termSource).join('|')})`, flags);
}

/**
 * Test "any entry occurs in the folded text": whole-word phrases and "/regex/" entries.
 * @param {readonly string[]} entries
 * @returns {(folded: string) => boolean}
 */
function matcher(entries) {
  const words = termsRegex(entries);
  const regexes = entries.filter(isRegexEntry).map(regexOf);
  return (folded) => words.test(folded) || regexes.some((re) => re.test(folded));
}

/**
 * Number of occurrences of the entries in the folded text.
 * @param {readonly string[]} entries
 * @returns {(folded: string) => number}
 */
function counter(entries) {
  const words = termsRegex(entries, 'gu');
  const regexes = entries.filter(isRegexEntry).map((e) => {
    const re = regexOf(e);
    return new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  });
  return (folded) => regexes.reduce((n, re) => n + (folded.match(re) ?? []).length, (folded.match(words) ?? []).length);
}

/**
 * @typedef {object} CompiledLexicons
 * @property {(token: string) => boolean} isLaughToken  one folded token (an emoji counts)
 * @property {(folded: string) => boolean} hasGroupCue
 * @property {(folded: string) => boolean} startsAsQuestion  interrogative start of the message or of a sentence
 * @property {(folded: string) => boolean} hasSecondPerson
 * @property {(folded: string) => boolean} hasRealWorld
 * @property {(folded: string) => boolean} hasDistressCue
 * @property {(folded: string) => number} assistanteseHits
 * @property {(raw: string) => boolean} isCommand  raw text, leading spaces ignored
 * @property {Readonly<Lexicons>} raw
 */

/**
 * @param {Readonly<Lexicons>} [lex]
 * @returns {CompiledLexicons}
 */
function compileLexicons(lex = LEXICONS) {
  const laughTokens = new Set(lex.laughs.tokens);
  const laughEmojis = new Set(lex.laughs.emojis.map(stripMarks));
  const laughPatterns = lex.laughs.tokenPatterns.map(regexOf);
  const qStart = new RegExp(`(?:^|[.!?\\n]\\s*)${termsRegex(lex.questionStarts.terms).source}`, 'u');
  const commands = lex.commandPrefixes.patterns.map(regexOf);

  return {
    isLaughToken: (token) => {
      const t = stripMarks(token).trim();
      if (!t) return false;
      if (laughTokens.has(t) || laughEmojis.has(t)) return true;
      return laughPatterns.some((re) => re.test(t));
    },
    hasGroupCue: matcher(lex.groupCues.terms),
    startsAsQuestion: (folded) => qStart.test(folded.trimStart()),
    hasSecondPerson: matcher(lex.secondPerson.terms),
    hasRealWorld: matcher([...lex.realWorld.terms, ...lex.realWorld.patterns]),
    hasDistressCue: matcher(lex.distressCue.terms),
    assistanteseHits: counter(lex.assistantese.terms),
    isCommand: (raw) => {
      const t = raw.trimStart();
      return commands.some((re) => re.test(t));
    },
    raw: lex,
  };
}

module.exports = { LEXICONS, compileLexicons, termsRegex, escapeRegex, stripMarks, isRegexEntry, regexOf };

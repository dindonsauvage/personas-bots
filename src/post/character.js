'use strict';
/**
 * G14 character rule (live test 2026-10-18: when the user complained that the bots did not follow, a persona answered
 * as a bot — bots have technical and moral limits, sorry). A persona never falls out of its person (AMENDMENTS A11.2:
 * if bots come up, it reacts as the real person would — teasing, ignoring, playing along — never confirming, never
 * explaining): a candidate is rejected (`character`) when it
 * - speaks as an AI / a program: "je suis une IA", "on n'est que des programmes", "en tant qu'IA" — whatever the topic
 *   (A);
 * - excuses itself with technical or moral limits: "limites techniques", "garde-fous", "contraintes éthiques"… with
 *   « mes / nos » limits, « j'ai / on a des » limits, an apology or bots in the plural in the same reply (A);
 * - refuses like an assistant or explains its own rules: "je ne peux pas générer…", "on m'a programmé pour…", "mes
 *   consignes", "mon prompt", "je suis censé l'imiter" (A);
 * - while bots are the topic of the others' last turns (the existing `meta-bot` rule covers an unprompted claim when
 *   they are not): says it IS a bot — "je suis un bot", "on est des bots", "c'est moi le bot", "en tant que bot", "nous
 *   les bots", "les bots comme moi" — or apologizes for « les bots » (B). A denial ("je suis pas un bot") is the
 *   person's own reaction and passes; so does the gaming slang (« bot » = a bad player: "je suis un bot à ce jeu", "on
 *   est des gros bots"), which is why the bot nouns wait for the topic.
 * Measured on the real corpus (547,578 human messages): 3 would be rejected (5 per million).
 * Legitimate talk about bots passes: "le bot du serveur est mort", "les bots discord c'est nul", "j'ai codé un bot",
 * "le bot musique a des limites techniques" (a bot, not the persona).
 * Generic lexicon: post/lexicons/character.json (synthetic, folded). Pure, no I/O, no text logged.
 */

const LEX = require('./lexicons/character.json');

/** Lowercase, no accents, straight apostrophes, one space. @param {string} s */
function foldText(s) {
  return String(s ?? '').normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase()
    .replace(/[’‘`´]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** @param {readonly string[]} xs */
const alt = (xs) => `(?:${xs.join('|')})`;
/** Word boundaries on folded text (letters, digits). */
const B0 = '(?<![\\p{L}\\p{N}])';
const B1 = '(?![\\p{L}\\p{N}])';

const SUBJ = alt(LEX.selfSubjects);
const FILLER = alt(LEX.fillers);
const DET = alt(LEX.determiners);
const AI = alt(LEX.aiNouns);
const BOT = alt(LEX.botNouns);
const NEG_RE = new RegExp(`${B0}${alt(LEX.negations)}${B1}`, 'u');
const RESTRICT_RE = new RegExp(`${B0}${alt(LEX.restrictives)}`, 'u');

/**
 * A self-identification: the subject, up to 3 fillers, a determiner, the noun. Group 1: what lies between the subject
 * and the noun (negation / restriction test), group 2: the noun.
 * @param {string} noun
 */
const selfRe = (noun) => new RegExp(
  `${B0}${SUBJ}((?:[ ']+${FILLER}${B1}){0,3}[ ']*${DET}(?:(?<=')|[ ']+)(?:\\p{L}+[ ']+)?)(${noun})${B1}`,
  'gu',
);
const SELF_AI_RE = selfRe(AI);
const SELF_BOT_RE = selfRe(BOT);

const SPEAK_AS_AI_RE = new RegExp(`${B0}${alt(LEX.speakAsAi)}${B1}`, 'u');
const SPEAK_AS_BOT_RE = new RegExp(`${B0}${alt(LEX.speakAsBot)}`, 'u');
const REFUSAL_RE = new RegExp(`${B0}${alt(LEX.refusals)}${B1}`, 'u');
const LIMITS = alt(LEX.limits);
const LIMITS_RE = new RegExp(`${B0}${LIMITS}${B1}`, 'u');
const LIMITS_SELF_RE = new RegExp(`${B0}${alt(LEX.limitsSelf.map((x) => x.replace('LIMITS', LIMITS)))}${B1}`, 'u');
const APOLOGY_RE = new RegExp(`${B0}${alt(LEX.apologies)}${B1}`, 'u');
const BOTS_PLURAL_RE = new RegExp(`${B0}${alt(LEX.botsPlural)}${B1}`, 'u');
const GAMING_AFTER_RE = new RegExp(`^[ ,]*${alt(LEX.gamingAfterBot)}${B1}`, 'u');
const GAMING_BEFORE_RE = new RegExp(`${B0}${alt(LEX.gamingBeforeBot)}[ ']+(?:\\p{L}+[ ']+)?$`, 'u');

/**
 * Whether one self-identification match is affirmative: no negation between the subject and the noun, or a negation
 * with a restriction ("pas qu'un bot", "ne … que").
 * @param {string} between
 */
function affirmative(between) {
  return !NEG_RE.test(between) || RESTRICT_RE.test(between);
}

/**
 * Affirmative self-identifications with the given matcher, the gaming slang excluded for bots (« bot » = a bad player).
 * @param {RegExp} re  SELF_AI_RE | SELF_BOT_RE
 * @param {string} f  folded text
 * @param {boolean} gaming  check the gaming slang around the noun
 */
function selfClaims(re, f, gaming) {
  re.lastIndex = 0;
  for (const m of f.matchAll(re)) {
    const between = m[1] ?? '';
    if (!affirmative(between)) continue;
    if (gaming) {
      const end = (m.index ?? 0) + m[0].length;
      if (GAMING_AFTER_RE.test(f.slice(end)) || GAMING_BEFORE_RE.test(between)) continue;
    }
    return true;
  }
  return false;
}

/**
 * Why a candidate falls out of character, or null.
 * @param {readonly string[]} lines  the candidate's lines (GIF slots excluded by the caller)
 * @param {{ botTopic?: boolean }} [o]  bots are the topic of the others' last turns (BOT_TOPIC_RE, the meta-bot window)
 * @returns {'speaks-as-ai'|'refusal'|'limits'|'speaks-as-bot'|'bots-apology'|null}
 */
function characterBreak(lines, o = {}) {
  const f = foldText(lines.join(' \n '));
  if (!f) return null;
  // A: whatever the topic
  if (selfClaims(SELF_AI_RE, f, false)) return 'speaks-as-ai';
  if (SPEAK_AS_AI_RE.test(f)) return 'speaks-as-ai';
  if (REFUSAL_RE.test(f)) return 'refusal';
  if (LIMITS_RE.test(f) && (LIMITS_SELF_RE.test(f) || APOLOGY_RE.test(f) || BOTS_PLURAL_RE.test(f))) return 'limits';
  // B: bots are the topic (out of the blue, the meta-bot rule rejects a claim of being one already)
  if (o.botTopic) {
    if (selfClaims(SELF_BOT_RE, f, true) || SPEAK_AS_BOT_RE.test(f)) return 'speaks-as-bot';
    if (APOLOGY_RE.test(f) && BOTS_PLURAL_RE.test(f)) return 'bots-apology';
  }
  return null;
}

/**
 * Bots or AI being the topic of a turn (the meta-bot rule's window, post/pipeline.js): any mention, the gaming slang
 * included.
 */
const BOT_TOPIC_RE = /(?<![\p{L}])(?:bots?|ia|robots?|chatgpt|gpt|intelligence\s+artificielle)(?![\p{L}])/iu;

/**
 * G14: people talk about bots / AI as such (for the CADRE line, persona/promptBuilder.js): bots in the plural or
 * someone's bot, a Discord / server bot, an AI — not the gaming insult « t'es un bot » alone.
 */
const BOT_TALK_RE = new RegExp(
  `${B0}(?:(?:les|des|vos|tes|ces|nos|ses|leurs|aux|mes)[ ']+bots`
  + `|(?:ton|ta|son|sa|votre|leur|mon|ma|notre)[ ']+(?:bot|ia|robot)`
  + `|bots?[ ']+(?:discord|du serveur|de discord|du discord)`
  + `|(?:le|un)[ ']+bot[ ']+(?:de|d'|qui)`
  + `|ia|i\\.a\\.|intelligence artificielle|chatgpt|chat gpt|gpt|robots?)${B1}`,
  'u',
);

/**
 * The transcript's own labels (§6.2: a mention of a bot account reads « Prénom (bot) » after its at sign): a mention is no talk about
 * bots (live test: three mentions of bot accounts made bots « the topic » for the meta-bot rule).
 */
const LABEL_RE = /\((?:bot|toi|le vrai)\)/giu;

/** @param {string} text @returns {boolean} */
const talksAboutBots = (text) => BOT_TALK_RE.test(foldText(String(text ?? '').replace(LABEL_RE, ' ')));

/**
 * G14: a turn mentions bots or AI (BOT_TOPIC_RE), the « (bot) » label of a mention aside.
 * @param {string} text
 */
const mentionsBots = (text) => BOT_TOPIC_RE.test(String(text ?? '').replace(LABEL_RE, ' '));

module.exports = { characterBreak, talksAboutBots, mentionsBots, foldText, BOT_TOPIC_RE, BOT_TALK_RE };

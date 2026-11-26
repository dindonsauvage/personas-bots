'use strict';
/**
 * Addressing rules (SPEC §7.1, §7.2): who a settled burst talks to, from mentions, replies, bot aliases, names
 * in vocative or reference position, conversational continuity and group cues. No LLM.
 *
 * Signals are computed per message and combined by max. A plain name is twin-aware: it goes to the human, and
 * also to his bot while the human is AWAY (× 0.2 when the scene is about real life). Offline (pipeline step 03,
 * §7.4 validation) the same code runs with `twinState = () => 'HERE'`, so names resolve to humans only.
 *
 * People.matchNames finds every alias span, `vocativeOnly` ones included (AMENDMENTS A7.3); the filtering is done
 * here: the position rules decide vocative vs reference (the `vocative` hint of a match is not used), a
 * `vocativeOnly` alias counts only at a vocative position, names joined by "et" share one position (so "camille et
 * sam vous venez ?" addresses both, even when "sam" is vocativeOnly), and `m:'case'` aliases are enforced ("JO" ≠
 * "jo") whatever People does with case.
 * A vocative name is an address (0.7) only with a 2nd person, a question or an imperative in its message; bare, it is
 * 0.5 (AMENDMENTS A9.4).
 * The vocative/reference rules were tuned on the dev split only (AMENDMENTS A8.2): third-person clauses, object verbs,
 * quotes, enumerations, "et X ?" and bare-name answers are references (namePositionDetail names the deciding rule;
 * `node eval/turns.js --addressing` measures the precision per signal).
 * Pure and deterministic.
 */
const { foldPair, foldText } = require('./normalize');
const {
  analyzeTurn, buildScene, bindAddressing, burstTimeline, compileLexicons, isSpeech, lexiconsOf, speakerKey, speechText,
  tokenize,
} = require('./scene');

/** @typedef {import('../types').Addressing} Addressing */
/** @typedef {import('../types').Burst} Burst */
/** @typedef {import('../types').Turn} Turn */
/** @typedef {import('../types').TurnAuthor} TurnAuthor */
/** @typedef {import('../types').Scene} Scene */
/** @typedef {import('../types').Person} Person */
/** @typedef {import('../types').PersonId} PersonId */
/** @typedef {import('../types').PersonaId} PersonaId */
/** @typedef {import('../types').TwinState} TwinState */
/** @typedef {import('../types').BotAddressWhy} BotAddressWhy */
/** @typedef {import('../types').HumanAddressWhy} HumanAddressWhy */
/** @typedef {import('./scene').TranscriptLike} TranscriptLike */
/** @typedef {import('./scene').LexiconsInput} LexiconsInput */
/** @typedef {import('./scene').CompiledLexicons} CompiledLexicons */
/** @typedef {import('./scene').TurnInfo} TurnInfo */

/**
 * @typedef {object} NameMatch
 * @property {PersonId} personId
 * @property {number} start  position in foldText(text)
 * @property {number} end
 * @property {boolean} [vocative]  People's hint, ignored: the position rules below decide
 */

/**
 * @typedef {object} BotAliasMatch
 * @property {PersonaId} personaId
 * @property {number} start  position in foldText(text)
 * @property {number} end
 */

/**
 * The part of People (core/people.js, §4) used here. matchNames / matchBotAliases take the text unfolded (case
 * kept, for `m:'case'` aliases) and return positions in foldText(text).
 * @typedef {object} PeopleLike
 * @property {(userId: string, ts?: number) => { kind: string, personId?: PersonId|null, personaId?: PersonaId|null }} classify
 * @property {(personId: PersonId) => (Person|null|undefined)} person
 * @property {(personId: PersonId) => (PersonaId|null|undefined)} personaOfPerson
 * @property {(text: string) => NameMatch[]} matchNames
 * @property {(text: string) => BotAliasMatch[]} matchBotAliases
 * @property {(userId: string, viewer: null) => string} [label]  directory label, as normalize writes a mention
 */

/**
 * @typedef {object} AnalyzeOptions
 * @property {LexiconsInput} [lexicons]  the same ones given to buildScene
 * @property {PersonaId[]} [personaIds]  personas that get an `anchorFor` entry even when not addressed
 */

/** @typedef {{ kind: 'bot', id: PersonaId } | { kind: 'human', id: PersonId }} Target */
/** @typedef {{ w: number, why: BotAddressWhy, msgId: string }} Entry */
/** @typedef {{ userId: string, personId: PersonId|null, personaId: PersonaId|null, key: string }} Self */

/**
 * Signal weights (§7.1). A9.4: a vocative name counts 0.7 only when its message also speaks to someone (2nd person),
 * asks (question) or tells (imperative); a bare vocative ("alex trop drôle", "merci alex") is 0.5, below the 0.7 of
 * an address (it was answered no more often than the previous speaker).
 */
const W = Object.freeze({ mention: 1, reply: 1, botAlias: 0.9, vocative: 0.7, bareVocative: 0.5, reference: 0.3, continuity: 0.6, followUp: 0.9 });
/** A target is explicit from this weight (§7.2 explicitOtherTarget). */
const EXPLICIT_MIN = 0.7;
/** Name resolved to an AWAY twin's bot in a real-life scene (§7.2). */
const REAL_WORLD_AWAY = 0.2;
/** Continuity: the last interlocutor spoke ≤ 3 min before. */
const CONTINUITY_MS = 3 * 60_000;
/**
 * G16 follow-up (live test 2026-11-10: « envoie », « montre » right after a bot's « j'en ai un », and « à quoi ? » after
 * another bot's answer, were read as addressed to nobody — another bot answered beside the point): a message without
 * any explicit target that is a short question (at most this many words, no group cue) or opens on an imperative,
 * written right after the message of the speaker its author is talking with, is meant for that speaker. Measured on
 * the dev conversations (eval/turns.js --addressing, G2p « who answers »): the short question is answered by that
 * speaker in 81 % of 430 cases, the imperative in 73 % of 95 (a reply: 68 %, a mention: 66 %, the previous speaker: 63 %)
 * — hence a weight at the level of an explicit address to the bot (0.9).
 */
const FOLLOW_UP_MAX_WORDS = 4;
/** "le bot" = the only persona that spoke in the last 10 turns. */
const LE_BOT_TURNS = 10;
/** `anchorFor` key of the default anchor (no persona id can be "*"). */
const ANY_PERSONA = '*';
/** @type {Record<BotAddressWhy, number>} tie-break between equal weights */
const WHY_RANK = { mention: 5, reply: 4, botAlias: 3, name: 2, followUp: 1.5, continuity: 1 };

const LE_BOT_RE = /(?<![\p{L}\p{N}'-])le bot(?![\p{L}\p{N}-])/u;
/** Word right after a name that makes it the subject of a third-person clause: "camille est nulle", "camille m'a dit". */
const THIRD_PERSON_NEXT_RE = /^(?:[lmnst]'|qu')?(?:il|elle|lui|a|est|avait|etait|sera|va|fait|dit|sont|ont|etaient|avaient|vont|font)$/u;
/**
 * "à toi" folds to "a toi": after a name it hands over the turn ("alex à toi") or says goodbye ("alex à demain",
 * "merci alex à plus"); it is not "alex a …".
 */
const A_TOI_RE = /^\s*a\s+(?:toi|vous|moi|nous|demain|toute|tte|table|la prochaine|plus tard|tout a l'heure|tt a l'heure|plus(?=\s*(?:$|[^\s\p{L}\p{N}])))(?![\p{L}\p{N}'-])/u;
/**
 * Word right before a name that makes it an object or complement: "j'ai vu camille", "avec camille", "d'alex",
 * "ni alex", "envie d alex", "rip alex". Not "la" nor "sur": folded, they are also "là" and "sûr" ("t'es là camille ?").
 */
const OBJECT_INTRO = new Set(['de', 'du', 'des', 'a', 'au', 'aux', 'avec', 'pour', 'chez', 'par', 'contre', 'sans', 'vers',
  'entre', 'comme', 'que', 'qui', 'le', 'les', 'un', 'une', 'mon', 'ma', 'mes', 'ton', 'ta', 'tes', 'son', 'sa',
  'ses', 'notre', 'nos', 'votre', 'vos', 'leur', 'leurs', 'vu', 'voir', 'vois', 'appelle', 'appeler', 'demande', 'demander',
  'est', "c'est", 'cest', 'pas', "d'", "l'", "qu'",
  // tuned on the dev split (A8.2)
  'ni', 'd', 'meme', 'sauf', 'apres', 'avant', 'devant', 'derriere', 'pendant', 'depuis', 'selon', 'rip', 'when', 'like',
  'typical']);
/** Verbs right before a name that take it as their object, unless the message speaks to someone ("je t'aime alex"). */
const VERB_INTRO = new Set(['imite', 'voudrais', 'veux', 'aime', 'connais', 'sera', 'etait', 'serait', 'soit', 'fut']);
/**
 * Word right after a name that opens a third-person clause about him (A8.2, dev split): negation ("alex n'a pas",
 * "alex n aime pas"), a reflexive or object clitic ("alex s'en sort", "alex me saoule", "alex en a"), a relative ("alex
 * qui vient"), an apposition ("alex le goat"). "la" is left out (folded, it is also "là").
 */
const CLITIC_NEXT_RE = /^(?:n|ne|n'.*|s|se|s'.*|me|m'.*|l|l'.*|le|les|lui|leur|y|qui|que|qu'.*|dont|aussi|non|devant|derriere|dans|avec|chez|sous|pour|sans|contre|pire|mieux|version|mode)$/u;
/** "alex en a", "alex en train de …" (not "alex en vrai …", which may speak to him). */
const EN_CLAUSE_RE = /^\s*en\s+(?:a|ont|avait|avaient|est|sont|train|fait|veut|peut)(?![\p{L}\p{N}'-])/u;
/**
 * Third-person verb forms right after a name (A8.2): imperfect and conditional ("alex jouait", "alex dirait"), and the
 * present or future of frequent verbs whose imperative differs ("alex vient" ≠ "viens", "alex bondit" ≠ "bondis").
 */
const THIRD_VERB_NEXT_RE = /^(?:\p{L}{2,}(?:ait|aient)|peut|veut|doit|sait|vient|revient|devient|tient|part|sort|dort|ment|sent|voit|met|prend|comprend|apprend|attend|entend|repond|perd|connait|ecrit|lit|rit|finit|bondit|jouit|choisit|reussit|boit|croit|suit|vit|aura|ira|fera|pourra|voudra|devra|saura|viendra|dira)$/u;
/** Names joined by "et", "ou" or a comma share one position: "camille et alex vous venez ?", "alex, sam et moi". */
const COORD_RE = /^\s*(?:et|ou|&|\+|,)\s*$/u;
/** "et X ?": "what about X?", a question about him. */
const ET_ONLY_RE = /^\s*et\s*$/u;
/** A name followed by "et <word>" and no second person: "alex et moi on y va", "alex et léo ont vu". */
const ET_NEXT_RE = /^\s*et\s+[\p{L}\p{N}]/u;
/**
 * Third-person subject or possessive after a name opening the sentence: "alex on dirait il dort", "alex range sa
 * chambre" (with the 2nd person it would be "ta chambre").
 */
const RESUMPTIVE_RE = /(?<![\p{L}\p{N}'-])(?:il|elle|ils|elles|son|sa|ses)(?![\p{L}\p{N}'-])/u;
/** Third-person subject before a message-final name: right dislocation, "il est nul camille". */
const THIRD_SUBJECT_RE = /(?<![\p{L}\p{N}-])(?:il|elle)(?![\p{L}\p{N}'-])/u;
const IMPERSONAL_RE = /(?<![\p{L}\p{N}'-])il (?:faut|fallait|y a|y'a|ya|parait|pleut|reste|manque)(?![\p{L}\p{N}-])/gu;
const NEXT_WORD_RE = /^\s*([\p{L}\p{N}]+(?:['-][\p{L}\p{N}]+)*'?)/u;
const PREV_WORD_RE = /([\p{L}\p{N}]+(?:['-][\p{L}\p{N}]+)*'?)\s*$/u;
/**
 * A9.4 imperative cue (folded text): a request word anywhere ("stp", "svp"), a pronominal imperative ("dis-moi",
 * "calme-toi", "vas-y"), or a clause opening (interjections and the names skipped) on a verb used as an imperative
 * ("regarde alex", "alex, viens voir"). Verbs whose 3rd person reads as often as their imperative in a statement
 * about someone ("alex joue ce soir") are left out.
 */
const REQUEST_RE = /(?<![\p{L}\p{N}'-])(?:stp|svp|pls|plz|steuplait|stoplait|s'il (?:te|vous) pla[iî]t)(?![\p{L}\p{N}'-])/u;
const PRONOMINAL_IMPERATIVE_RE = /(?<![\p{L}\p{N}'-])(?!rendez-vous)\p{L}{2,}-(?:moi|toi|nous|vous|le|la|les|lui|leur|en|y)(?![\p{L}\p{N}'-])/u;
const IMPERATIVE_VERBS = new Set(['viens', 'venez', 'va', 'vas', 'vazy', 'vasy', 'allez', 'regarde', 'regardez', 'ecoute', 'ecoutez',
  'attends', 'attend', 'attendez', 'arrete', 'arretez', 'dis', 'dites', 'fais', 'faites', 'envoie', 'envoyez', 'montre', 'montrez',
  'donne', 'donnez', 'prends', 'prenez', 'mets', 'mettez', 'laisse', 'laissez', 'lache', 'calme', 'tiens', 'tenez', 'reponds',
  'repondez', 'rejoins', 'rejoignez', 'ramene', 'raconte', 'racontez', 'explique', 'expliquez', 'ouvre', 'essaie', 'essaye', 'lis',
  'lisez', 'ecris', 'appelle', 'bouge', 'bougez', 'sors', 'oublie', 'avoue', 'imagine', 'tais', 'taisez', 'ferme', 'check', 'go',
  'rentre', 'reveille', 'cherche', 'aide', 'aidez', 'invite', 'lance', 'clique', 'mp', 'dm']);
const CLAUSE_WORD_RE = /[\p{L}\p{N}]+(?:['-][\p{L}\p{N}]+)*'?/gu;

/**
 * A9.4: the message tells someone to do something (see REQUEST_RE, PRONOMINAL_IMPERATIVE_RE, IMPERATIVE_VERBS).
 * @param {string} folded  the message's folded name text
 * @param {readonly { start: number, end: number }[]} names  name spans in `folded`, blanked before reading clauses
 * @param {CompiledLexicons} lex
 */
function imperativeCue(folded, names, lex) {
  if (REQUEST_RE.test(folded) || PRONOMINAL_IMPERATIVE_RE.test(folded)) return true;
  let text = folded;
  for (const s of names) text = `${text.slice(0, s.start)}${' '.repeat(s.end - s.start)}${text.slice(s.end)}`;
  for (const clause of text.split(/[.!?,;:\n]/u)) {
    for (const [word] of clause.matchAll(CLAUSE_WORD_RE)) {
      if (IMPERATIVE_VERBS.has(word)) return true;
      if (!lex.filler(word) && !lex.laughToken(word)) break;
    }
  }
  return false;
}

/** @param {number} x */
const r6 = (x) => Math.round(x * 1e6) / 1e6;

/**
 * The author of one message. A persona bot is not its human twin (it may name or ping him), except a sim
 * teacher-forced turn, which is the human himself relabelled as his persona.
 * @param {Turn} turn
 * @returns {Self}
 */
function selfOf(turn) {
  const a = turn.author;
  const bot = a.kind === 'persona' && a.personaId ? a.personaId : null;
  return {
    userId: a.id,
    personId: bot !== null && turn.teacherForced !== true ? null : a.personId,
    personaId: bot,
    key: speakerKey(a),
  };
}

/** @param {Self} self @param {Target} t */
const isSelf = (self, t) => (t.kind === 'bot' ? t.id === self.personaId : t.id === self.personId);

/** @param {{ kind: string, personId?: PersonId|null, personaId?: PersonaId|null }} c @returns {Target|null} */
function targetOf(c) {
  if (c.kind === 'persona' && c.personaId) return { kind: 'bot', id: c.personaId };
  if (c.kind === 'human' && c.personId) return { kind: 'human', id: c.personId };
  return null;
}

/**
 * Author of the replied-to message: the transcript's turn first (it carries the sim's teacher-forced relabelling),
 * else People.
 * @param {Turn} m
 * @param {TranscriptLike|null|undefined} transcript
 * @param {PeopleLike} people
 */
function replyTarget(m, transcript, people) {
  if (!m.replyTo) return null;
  const anchor = transcript?.get?.(m.replyTo.id);
  if (anchor) return targetOf(anchor.author);
  return m.replyTo.authorId ? targetOf(people.classify(m.replyTo.authorId, m.ts)) : null;
}

/**
 * Keeps the max weight; equal weights keep the stronger reason, and the later message for the same reason.
 * @param {Map<string, Entry>} map
 * @param {string} id
 * @param {number} w
 * @param {BotAddressWhy} why
 * @param {string} msgId
 */
function putEntry(map, id, w, why, msgId) {
  const cur = map.get(id);
  if (!cur || w > cur.w || (w === cur.w && WHY_RANK[why] > WHY_RANK[cur.why])) map.set(id, { w, why, msgId });
  else if (w === cur.w && why === cur.why) cur.msgId = msgId;
}

/**
 * The last other speaker the author is alternating with (§7.1 continuity): newest other speaker within 3 min who
 * either answered the author's previous turn, is the only other speaker of those 3 min, or replied to/pinged the author.
 * @param {Self} self
 * @param {Turn[]} before  oldest first
 * @param {number} refTs
 * @returns {{ target: Target, ts: number, exchange?: boolean }|null}  exchange (G16): he answered the author or spoke to
 *   him (a reply, a ping), rather than merely being the only other speaker
 */
function lastInterlocutor(self, before, refTs) {
  const conv = before.filter(isSpeech);
  let i = conv.length - 1;
  while (i >= 0 && speakerKey(conv[i].author) === self.key) i--;
  if (i < 0) return null;
  const x = conv[i];
  if (refTs - x.ts > CONTINUITY_MS) return null;
  const xKey = speakerKey(x.author);
  let j = i;
  while (j >= 0 && speakerKey(conv[j].author) === xKey) j--;
  const answeredSelf = j >= 0 && speakerKey(conv[j].author) === self.key;
  const onlyOther = conv.every((t) => t.ts < refTs - CONTINUITY_MS || speakerKey(t.author) === self.key || speakerKey(t.author) === xKey);
  const towardSelf = x.replyTo?.authorId === self.userId || x.mentions.userIds.includes(self.userId);
  if (!answeredSelf && !onlyOther && !towardSelf) return null;
  const target = targetOf(x.author);
  return target ? { target, ts: x.ts, exchange: answeredSelf || towardSelf } : null;
}

/**
 * The last speech turn before the message is another speaker's question, at most 3 min old: a message that is only a
 * name then answers it ("c'est qui ?" → "camille").
 * @param {Self} self
 * @param {Turn[]} before  oldest first
 * @param {number} refTs
 * @param {CompiledLexicons} lex
 */
function answersQuestion(self, before, refTs, lex) {
  for (let i = before.length - 1; i >= 0; i--) {
    const t = before[i];
    if (!isSpeech(t)) continue;
    if (speakerKey(t.author) === self.key) return false;
    return refTs - t.ts <= CONTINUITY_MS && analyzeTurn(t, lex).question;
  }
  return false;
}

/**
 * G16: a message in a follow-up form — a short question (« à quoi ? », « pourquoi », « genre ? ») or a
 * message that opens on an imperative (« envoie », « montre », « vas-y raconte »).
 * @param {import('./scene').TurnInfo} info @param {string} text  nameTextOf(…) @param {PeopleLike} people
 * @param {CompiledLexicons} lex
 */
function followUp(info, text, people, lex) {
  if (info.laughOnly || info.emojiOnly || info.placeholderOnly || info.words === 0 || info.words > FOLLOW_UP_MAX_WORDS) return false;
  return info.question || imperativeCue(foldText(text), people.matchNames(text), lex);
}

/**
 * @param {Turn[]} before
 * @param {Self} self
 * @returns {PersonaId|null}
 */
function soleRecentPersona(before, self) {
  /** @type {Set<PersonaId>} */
  const personas = new Set();
  for (const t of before.slice(-LE_BOT_TURNS)) {
    if (t.author.kind === 'persona' && t.author.personaId && t.author.personaId !== self.personaId) personas.add(t.author.personaId);
  }
  return personas.size === 1 ? [...personas][0] : null;
}

/**
 * @param {string} text
 * @param {CompiledLexicons} lex
 */
function onlyFillers(text, lex) {
  return tokenize(text).every((t) => t.k !== 'word' || lex.filler(t.t) || lex.laughToken(t.t));
}

/**
 * Right dislocation: a message-final name after a third-person subject and no second person ("il est nul camille").
 * @param {string} before
 * @param {boolean} secondPerson
 */
function dislocated(before, secondPerson) {
  if (secondPerson) return false;
  const clause = (before.split(/[.!?\n]/u).pop() ?? '').replace(IMPERSONAL_RE, ' ');
  return THIRD_SUBJECT_RE.test(clause);
}

/**
 * @typedef {object} NameContext
 * @property {boolean} [answer]  the previous turn of another speaker (≤ 3 min) asked a question: a message that is only
 *   a name answers it ("c'est qui ?" → "camille")
 * @property {boolean} [question]  the message asks something (A9.4: a vocative with a question is an address)
 */

/**
 * @typedef {object} NamePositionDetail
 * @property {'vocative'|'reference'} pos
 * @property {string} rule  the rule that decided (eval/turns.js tuning report)
 */

/**
 * Vocative or reference position of a name (or of names joined by "et", "ou" or a comma) spanning [start, end) of a
 * folded text (§7.1), with the rule that decided. In order:
 * - reference: a third-person verb or pronoun right after ("alex est nul", "alex il est nul");
 * - reference, when the message does not speak to someone (no 2nd person): a clitic, negation or relative right after
 *   ("alex n'a pas", "alex s'en sort", "alex qui vient"), a third-person verb form ("alex jouait", "alex vient");
 * - reference: a preposition, article or object verb right before ("avec alex", "j'ai vu alex"); an object verb
 *   without 2nd person ("j'imite alex"); "et alex ?" (a question about him); a quote or a rating ("alex : 1/10");
 * - reference: the message is only the name, answering another speaker's question;
 * - vocative: only interjections before it in its sentence or clause, unless (no 2nd person) the sentence goes on
 *   about him ("alex on dirait il dort", "alex et moi on y va");
 * - only punctuation, emojis, laughs or interjections after it: vocative, unless dislocated ("il est nul alex");
 * - followed by `?` or `!`, or by `,` in a message that speaks to someone: vocative; otherwise reference (a comma
 *   without 2nd person is mostly an enumeration: "alex, sam et moi").
 * Thresholds and lists were tuned on the dev split only (AMENDMENTS A8.2, eval/turns.js --addressing).
 * @param {string} folded
 * @param {number} start
 * @param {number} end
 * @param {boolean} secondPerson  the message uses the 2nd person
 * @param {LexiconsInput} [lexicons]
 * @param {NameContext} [ctx]
 * @returns {NamePositionDetail}
 */
function namePositionDetail(folded, start, end, secondPerson, lexicons, ctx = {}) {
  const lex = compileLexicons(lexicons);
  const before = folded.slice(0, start);
  const after = folded.slice(end);
  /** @param {string} rule @returns {NamePositionDetail} */
  const ref = (rule) => ({ pos: 'reference', rule });
  /** @param {string} rule @returns {NamePositionDetail} */
  const voc = (rule) => ({ pos: 'vocative', rule });
  const next = NEXT_WORD_RE.exec(after)?.[1];
  const handover = A_TOI_RE.test(after);
  if (next && THIRD_PERSON_NEXT_RE.test(next) && !handover) return ref('suivi-3e-personne');
  if (next && !secondPerson && !handover && (CLITIC_NEXT_RE.test(next) || THIRD_VERB_NEXT_RE.test(next) || EN_CLAUSE_RE.test(after))) {
    return ref('suivi-clitique-ou-verbe');
  }
  const prev = PREV_WORD_RE.exec(before)?.[1];
  if (prev && OBJECT_INTRO.has(prev)) return ref('precede-objet');
  // "j'imite alex": the verb without its elided subject
  if (prev && !secondPerson && VERB_INTRO.has(prev.replace(/^\p{L}+'/u, ''))) return ref('precede-verbe');
  const clause = before.split(/[.!?\n,;:]/u).pop() ?? '';
  if (ET_ONLY_RE.test(clause)) return ref('et-x');
  if (/^\s*:/u.test(after)) return ref('citation');
  const rest = after.split(/[.!?\n]/u)[0] ?? '';
  if (ctx.answer && onlyFillers(before, lex) && !/[?!]/u.test(after) && !/\p{L}/u.test(after.replace(/[\p{L}\p{N}]+(?:['-][\p{L}\p{N}]+)*/gu, (w) => (lex.filler(w) || lex.laughToken(w) ? '' : w)))) {
    return ref('reponse');
  }
  if (onlyFillers(clause, lex)) {
    if (!secondPerson && (ET_NEXT_RE.test(after) || RESUMPTIVE_RE.test(rest.replace(IMPERSONAL_RE, ' ')))) return ref('sujet-du-propos');
    return voc('debut');
  }
  if (onlyFillers(after, lex)) return dislocated(before, secondPerson) ? ref('dislocation') : voc('fin');
  if (/^\s*[?!]/u.test(after)) return voc('ponctuation');
  if (/^\s*,/u.test(after)) return secondPerson ? voc('virgule') : ref('virgule-enumeration');
  return ref('defaut');
}

/**
 * Vocative or reference position of a name (see namePositionDetail).
 * @param {string} folded
 * @param {number} start
 * @param {number} end
 * @param {boolean} secondPerson  the message uses the 2nd person
 * @param {LexiconsInput} [lexicons]
 * @param {NameContext} [ctx]
 * @returns {'vocative'|'reference'}
 */
function namePosition(folded, start, end, secondPerson, lexicons, ctx) {
  return namePositionDetail(folded, start, end, secondPerson, lexicons, ctx).pos;
}

/**
 * `slice` is `alias`, possibly stretched by repeating its last character ("alexx").
 * @param {string} slice
 * @param {string} alias
 */
function sameAlias(slice, alias) {
  if (slice === alias) return true;
  if (!alias || !slice.startsWith(alias)) return false;
  const last = alias[alias.length - 1];
  return [...slice.slice(alias.length)].every((c) => c === last);
}

/**
 * How a matched span relates to the person's aliases: 'case' / 'word' / 'vocativeOnly', or null when the span
 * is only a `m:'case'` alias written in the wrong case ("jo" for "JO"). Spans that match no alias (People may
 * also match first names) count as 'word'.
 * @param {NameMatch} m
 * @param {PeopleLike} people
 * @param {{ folded: string, cased: string }} pair  foldPair of the text given to matchNames
 * @returns {'word'|'case'|'vocativeOnly'|null}
 */
function aliasMode(m, people, pair) {
  const person = people.person(m.personId);
  if (!person) return 'word';
  const sliceF = pair.folded.slice(m.start, m.end);
  const sliceC = pair.cased.slice(m.start, m.end);
  let caseMiss = false;
  /** @type {'word'|'vocativeOnly'|null} */
  let mode = null;
  for (const al of person.aliases ?? []) {
    const a = foldPair(al.a.trim());
    if (al.m === 'case') {
      if (sameAlias(sliceC, a.cased)) return 'case';
      if (sameAlias(sliceF, a.folded)) caseMiss = true;
    } else if (sameAlias(sliceF, a.folded) && (al.m === 'word' || mode === null)) {
      mode = al.m;
    }
  }
  return mode ?? (caseMiss ? null : 'word');
}

/**
 * Text of a message in which names are read: the scene's (mentions, channels and custom emojis removed), with
 * multi-word mention labels ("@Le Grand Chef") removed exactly when People can give them.
 * @param {Turn} m
 * @param {TurnInfo} info
 * @param {PeopleLike} people
 */
function nameTextOf(m, info, people) {
  if (m.mentions.userIds.length === 0 || typeof people.label !== 'function') return info.nameText;
  const label = people.label.bind(people);
  return speechText(info.content, m.mentions.userIds.map((uid) => `@${label(uid, null)}`));
}

/**
 * Name weights of one message: 0.7 vocative with a 2nd person, a question or an imperative in the message, 0.5 bare
 * vocative (A9.4), 0.3 reference; `vocativeOnly` aliases only count at a vocative position.
 * Spans inside a bot alias ("faux camille") and the author's own name are skipped.
 * @param {string} text  nameTextOf(…)
 * @param {boolean} secondPerson
 * @param {PeopleLike} people
 * @param {BotAliasMatch[]} botSpans
 * @param {CompiledLexicons} lex
 * @param {Self} self
 * @param {NameContext} [ctx]
 * @returns {Map<PersonId, number>}
 */
function nameWeights(text, secondPerson, people, botSpans, lex, self, ctx = {}) {
  const pair = foldPair(text);
  const F = pair.folded;
  /** @type {{ personId: PersonId, start: number, end: number, mode: 'word'|'case'|'vocativeOnly' }[]} */
  const found = [];
  for (const m of people.matchNames(text)) {
    if (!(m.end > m.start) || botSpans.some((b) => m.start < b.end && b.start < m.end)) continue;
    const mode = aliasMode(m, people, pair);
    if (mode !== null) found.push({ personId: m.personId, start: m.start, end: m.end, mode });
  }
  const spans = found
    .filter((m) => !found.some((o) => o.start <= m.start && o.end >= m.end && o.end - o.start > m.end - m.start))
    .sort((a, b) => a.start - b.start || a.end - b.end);

  /** @type {Map<PersonId, number>} */
  const out = new Map();
  /** @type {boolean|null} A9.4 cue, computed once when a vocative is found */
  let cue = null;
  for (let i = 0; i < spans.length;) {
    let j = i;
    while (j + 1 < spans.length && spans[j + 1].start >= spans[j].end && COORD_RE.test(F.slice(spans[j].end, spans[j + 1].start))) j++;
    const pos = namePosition(F, spans[i].start, spans[j].end, secondPerson, lex, ctx);
    if (pos === 'vocative' && cue === null) cue = secondPerson || ctx.question === true || imperativeCue(F, spans, lex);
    const w = pos === 'vocative' ? (cue ? W.vocative : W.bareVocative) : W.reference;
    for (const m of spans.slice(i, j + 1)) {
      if (m.personId === self.personId || (pos === 'reference' && m.mode === 'vocativeOnly')) continue;
      out.set(m.personId, Math.max(out.get(m.personId) ?? 0, w));
    }
    i = j + 1;
  }
  return out;
}

/**
 * Plain record sorted by id (stable trace JSON).
 * @param {Map<string, Entry>} map
 * @returns {Record<string, { w: number, why: BotAddressWhy }>}
 */
function entriesOut(map) {
  /** @type {Record<string, { w: number, why: BotAddressWhy }>} */
  const out = {};
  for (const id of [...map.keys()].sort()) {
    const e = /** @type {Entry} */ (map.get(id));
    out[id] = { w: e.w, why: e.why };
  }
  return out;
}

/**
 * SPEC §4 analyze(burst, transcript, people, twinState, scene) → Addressing. Also binds the result to `scene`
 * so that scene.ctxTypeFor(p) sees it.
 *
 * - `bots` / `humans`: max over the burst's messages of mention 1.0, reply 1.0, bot alias 0.9 ("le bot" when a
 *   single persona spoke in the last 10 turns), name 0.7 vocative with a 2nd person, question or imperative / 0.5
 *   bare vocative (A9.4) / 0.3 reference (twin-aware), continuity 0.6.
 *   Each message is read from its own author's point of view (§7.1 "per message m, author a"), so a burst that
 *   mixes authors is handled too.
 * - `explicitOtherTarget`: some target has w ≥ 0.7 (per candidate, use explicitOtherTargetFor).
 * - `anchorFor[p]`: the message addressing p, else the last question, else the last message; `anchorFor['*']` is
 *   that default for any persona (see anchorOf).
 * @param {Burst} burst
 * @param {TranscriptLike|null|undefined} transcript
 * @param {PeopleLike} people
 * @param {(personaId: PersonaId) => TwinState} twinState
 * @param {Scene|null} [scene]  from buildScene (built here with `opts.lexicons` when absent)
 * @param {AnalyzeOptions} [opts]
 * @returns {Addressing}
 */
function analyze(burst, transcript, people, twinState, scene, opts = {}) {
  // default: the lexicons the scene was built with, so that both read the burst alike
  const lex = opts.lexicons != null || !scene ? compileLexicons(opts.lexicons) : lexiconsOf(scene);
  const sc = scene ?? buildScene(burst, transcript, lex);
  const speech = burst.turns.filter(isSpeech);
  const timeline = burstTimeline(burst, transcript);
  const position = new Map(timeline.map((t, i) => [t, i]));

  /** @type {Map<PersonaId, Entry>} */
  const bots = new Map();
  /** @type {Map<PersonId, Entry>} */
  const humans = new Map();
  /** @param {Target} t @param {number} w @param {BotAddressWhy} why @param {string} msgId */
  const put = (t, w, why, msgId) => putEntry(t.kind === 'bot' ? bots : humans, t.id, w, why, msgId);
  /** @type {Map<string, { target: Target, ts: number }>} per author: the single explicit target of his last such message */
  const told = new Map();

  for (const m of speech) {
    const self = selfOf(m);
    const history = timeline.slice(0, position.get(m) ?? 0);
    const heard = lastInterlocutor(self, history, m.ts);
    const said = told.get(self.key);
    const partner = said && (!heard || said.ts >= heard.ts) ? said : heard;
    const info = analyzeTurn(m, lex);
    /** @type {(Target|null)[]} explicit targets of this message (null: someone unknown) */
    const explicit = [];
    /** @param {Target|null} t @param {number} w @param {BotAddressWhy} why */
    const signal = (t, w, why) => {
      if (t && isSelf(self, t)) return;
      explicit.push(t);
      if (t) put(t, w, why, m.id);
    };

    for (const uid of m.mentions.userIds) signal(targetOf(people.classify(uid, m.ts)), W.mention, 'mention');
    if (m.replyTo) signal(replyTarget(m, transcript, people), W.reply, 'reply');
    const text = nameTextOf(m, info, people);
    const botSpans = people.matchBotAliases(text);
    for (const b of botSpans) signal({ kind: 'bot', id: b.personaId }, W.botAlias, 'botAlias');
    if (LE_BOT_RE.test(foldText(text))) {
      const p = soleRecentPersona(history, self);
      if (p) signal({ kind: 'bot', id: p }, W.botAlias, 'botAlias');
    }
    const answer = answersQuestion(self, history, m.ts, lex);
    for (const [personId, w] of nameWeights(text, info.secondPerson, people, botSpans, lex, self, { answer, question: info.question })) {
      put({ kind: 'human', id: personId }, w, 'name', m.id);
      // twin-aware (§7.2): the name also reaches the bot while its human is AWAY, never the author's own bot
      const p = people.personaOfPerson(personId);
      if (p && p !== self.personaId && twinState(p) === 'AWAY') {
        put({ kind: 'bot', id: p }, r6(w * (sc.realWorld ? REAL_WORLD_AWAY : 1)), 'name', m.id);
      }
      if (w >= EXPLICIT_MIN) explicit.push({ kind: 'human', id: personId });
    }

    if (explicit.length === 0 && info.secondPerson && partner && m.ts - partner.ts <= CONTINUITY_MS && !isSelf(self, partner.target)) {
      put(partner.target, W.continuity, 'continuity', m.id);
    }
    // G16: a follow-up to the speaker the author is in an exchange with (see FOLLOW_UP_MAX_WORDS)
    if (explicit.length === 0 && heard?.exchange && !isSelf(self, heard.target) && !info.group) {
      if (followUp(info, text, people, lex)) put(heard.target, W.followUp, 'followUp', m.id);
    }
    if (explicit.length === 1 && explicit[0]) told.set(self.key, { target: explicit[0], ts: m.ts });
  }

  const lastQuestion = [...speech].reverse().find((t) => analyzeTurn(t, lex).question);
  const defaultAnchor = (lastQuestion ?? speech.at(-1) ?? burst.turns.at(-1))?.id;
  /** @type {Record<PersonaId, string>} */
  const anchorFor = {};
  if (defaultAnchor !== undefined) anchorFor[ANY_PERSONA] = defaultAnchor;
  for (const p of [...new Set([...(opts.personaIds ?? []), ...bots.keys()])].sort()) {
    const id = bots.get(p)?.msgId ?? defaultAnchor;
    if (id !== undefined) anchorFor[p] = id;
  }

  /** @type {Addressing} */
  const addressing = {
    bots: entriesOut(bots),
    humans: /** @type {Addressing['humans']} */ (entriesOut(humans)),
    group: sc.group,
    question: sc.question,
    explicitOtherTarget: [...bots.values(), ...humans.values()].some((e) => e.w >= EXPLICIT_MIN),
    anchorFor,
  };
  bindAddressing(sc, addressing);
  return addressing;
}

/**
 * Feature `addrOther` (§7.2, §8.1): someone other than this candidate has w ≥ 0.7. Offline the candidate is the
 * human `personId`. Live it is the bot `personaId`; its human twin `personId` is the same candidate only when the
 * address reached the bot too (a name while the twin is AWAY). A ping to the human, or his name while he is HERE
 * or ELSEWHERE ("the bot gets 0"), addresses someone else (as in ctxType).
 * @param {Addressing} addressing
 * @param {{ personId?: PersonId|null, personaId?: PersonaId|null }} who
 */
function explicitOtherTargetFor(addressing, who) {
  const bot = who.personaId ?? null;
  const human = bot === null || Object.hasOwn(addressing.bots, bot) ? who.personId ?? null : null;
  return Object.entries(addressing.bots).some(([p, e]) => p !== bot && e.w >= EXPLICIT_MIN)
    || Object.entries(addressing.humans).some(([p, e]) => p !== human && e.w >= EXPLICIT_MIN);
}

/**
 * Anchor message id for a persona (§7.2), or null for an empty burst.
 * @param {Addressing} addressing
 * @param {PersonaId} personaId
 */
function anchorOf(addressing, personaId) {
  return addressing.anchorFor[personaId] ?? addressing.anchorFor[ANY_PERSONA] ?? null;
}

module.exports = {
  analyze,
  explicitOtherTargetFor,
  anchorOf,
  namePosition,
  namePositionDetail,
  imperativeCue,
  W,
  EXPLICIT_MIN,
  ANY_PERSONA,
};

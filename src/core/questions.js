'use strict';
/**
 * G15 (live test 2026-10-20: a question to the whole group — where do we meet? — was asked three times and never answered:
 * the replies planned on it were dropped as "the conversation moved on" when the human asked again; direct questions got
 * answers beside the point): a human's question that waits for an answer. Pure, word-based (no LLM call, the same code in
 * the simulator); nothing here logs or keeps text beyond the content stems of core/topic.js.
 *
 * - A QUESTION: a human's speech turn that asks with a « ? » (Scene.question of the turn alone; a question opener without
 *   one — « vous avez vu le trailer » — is often a remark), to the group (no explicit addressee, or a group cue) or to a
 *   persona bot (addressed, w ≥ 0.7); a question to a human is the humans' business.
 * - ANSWERED: a later turn of someone else that replies to it (or to one of its repeats), shares one of its content
 *   words (on its topic), or is a bot's reply planned on the asker's message (its anchor: the last ask or a later message
 *   of the asker — its words may be its own); for a question to a bot, any message of that bot (or of its twin). A
 *   question whose reply a persona chose not to send (a silence, a reaction, a blocked answer) is not pressed either.
 * - REPEATED: a later turn of the same human, within REPEAT_MS of the last ask, that asks it again — a question (a « ? »,
 *   a question opener, or an interrogative word at its end: « on se retrouve où bordel ») sharing a content word with it, or a
 *   message saying it was not answered or calling for one (REASK_RE: « t'as pas répondu », « ma question », « alors ? »,
 *   « vous dormez », « allô ? »). A remark on the same topic is no repeat, nor a message explicitly meant for someone
 *   else (a new question to him).
 * - PRESSING: repeated, or — a question to the group — unanswered OPEN_MS after its last ask (a question to a bot has
 *   the "answer when pinged" floor already). A reply planned on a pressing question answers it within PRESS_MAX_LATENCY_MS
 *   and the conversation's newer messages do not move it (Director rule 3b), like an addressed reply. A pressing question raises the answer hazard of the
 *   personas present so that one of them answers with probability PRESS_ANY (turnTaking.decide, pressFloor), the bot
 *   it was asked to at least PRESS_TARGET, and the reply's cue asks for a real answer (Plan.answerQ,
 *   persona/promptBuilder.js answerCue). Its repeats do not count as the conversation moving on (Director rule 3b).
 */
const { contentStems } = require('./topic');
const { foldText } = require('./normalize');

/** @typedef {import('../types').Turn} Turn */
/** @typedef {import('../types').PersonaId} PersonaId */

/** A question still unanswered this long after its last ask is pressing (its natural window, in a lively chat). */
const OPEN_MS = 90_000;
/** A repeat comes within this long of the last ask; past it, the question is dropped. */
const REPEAT_MS = 10 * 60_000;
/** Open questions kept per channel (the newest). */
const MAX_OPEN = 3;
/** A pressing question to the group: one of the personas present answers with this probability (at least). */
const PRESS_ANY = 0.9;
/** A pressing question to a bot: that bot answers with this probability (at least). */
const PRESS_TARGET = 0.9;
/** A reply planned on a pressing question is sent within this delay of it. */
const PRESS_MAX_LATENCY_MS = 45_000;

/**
 * Words that say a question was not answered or ask it again (folded text; the whole message for the bare ones).
 */
const REASK_RE = /(?<![\p{L}\p{N}])(?:(?:pas|personne|toujours pas|tjrs pas|tjr pas|jamais)\s+(?:[\p{L}']+\s+){0,2}r[eé]pondu|personne (?:ne )?r[eé]pond\p{L}*|ma question|r[eé]pondez|r[eé]ponds(?:\s+(?:moi|stp|svp))?|j'attends|j attends|j'ai pos[eé] une question|j'ai demand[eé]|vous dormez|y a (?:quelqu'un|personne))(?![\p{L}\p{N}])|^\s*(?:alors|du coup|bon|donc|et donc|allo|allô|oh[eé]|eh oh|youhou|hello|hey|wesh)?\s*\?{1,}\s*$|^\s*(?:allo+|allô+|oh[eé]+|eh oh|youhou+)\s*[!.…]*\s*$/u;

/** An interrogative word at the end of a message (folded), a filler or two after it: « on se retrouve ou bordel ». */
const ASK_END_RE = /(?<![\p{L}\p{N}])(?:ou|quoi|qui|quand|comment|combien|pourquoi|lequel|laquelle|lesquels)(?:\s+(?:bordel|putain|ptn|alors|la|donc|frr|frero|wesh|mdr|ptdr|hein|du coup|enfin|bref))*\s*[.!…]*\s*$/u;

/**
 * @typedef {object} OpenQuestion
 * @property {string} id  the first ask's turn id
 * @property {string} authorId
 * @property {PersonaId|null} target  the persona bot it was asked to; null: the group
 * @property {string[]} askIds  the asks, oldest first (the first one and its repeats)
 * @property {string} lastAskId
 * @property {number} lastAskTs
 * @property {number} lastAskSeq
 * @property {boolean} [settled]  a persona's composition on it ended without a message (silence, reaction, block): no
 *   press when its window ends
 * @property {Set<string>} stems  content stems of every ask (core/topic.js)
 * @property {boolean} pressing
 */

/**
 * Content stems of a turn (core/topic.js, names left out).
 * @param {Turn} t @param {ReadonlySet<string>} names
 */
function stemsOf(t, names) {
  const out = contentStems(t, { names });
  for (const w of TIME_STEMS) out.delete(w);
  return out;
}

/**
 * Stems of time words (core/topic.js STEM letters): « ce soir », « samedi » say when, not what about — two questions
 * sharing only one are not the same question.
 */
const TIME_STEMS = new Set(['soir', 'matin', 'midi', 'aprem', 'apres', 'demai', 'aujou', 'hier', 'lundi', 'mardi', 'mercr', 'jeudi', 'vendr',
  'samed', 'diman', 'weeke', 'week', 'semai', 'heure', 'minut', 'nuit', 'tard', 'tantô', 'tanto', 'maint', 'bient']);

/**
 * A new open question from a human's turn, or null.
 * @param {Turn} t
 * @param {{ question: boolean, group: boolean, target: PersonaId|null, toOther: boolean, names: ReadonlySet<string> }} o
 *   question: the turn asks (Scene.question); target: the persona bot it addresses (w ≥ 0.7), if any; toOther: it is
 *   explicitly meant for someone else (a human, another bot)
 * @returns {OpenQuestion|null}
 */
function openQuestion(t, o) {
  if (t.author.kind !== 'human' || !o.question || !String(t.text ?? '').includes('?')) return null;
  if (!o.target && o.toOther && !o.group) return null;
  return {
    id: t.id, authorId: t.author.id, target: o.target, askIds: [t.id], lastAskId: t.id, lastAskTs: t.ts, lastAskSeq: t.seq,
    stems: new Set(stemsOf(t, o.names)), pressing: false,
  };
}

/**
 * Whether `t` asks `q` again: the same human, within REPEAT_MS of the last ask, a question sharing a content word with it,
 * or a message saying it was not answered.
 * @param {Turn} t @param {OpenQuestion} q @param {ReadonlySet<string>} names
 * @param {boolean} [asks]  `t` is a question (Scene.question of the turn alone); its « ? » and its last word count too
 * @param {boolean} [toOther]  `t` is explicitly meant for someone else than the question's target (a new question to him)
 */
function repeats(t, q, names, asks = false, toOther = false) {
  if (t.author.kind !== 'human' || t.author.id !== q.authorId || t.id === q.lastAskId || toOther) return false;
  if (!(t.ts >= q.lastAskTs && t.ts - q.lastAskTs <= REPEAT_MS)) return false;
  const f = foldText(t.text ?? '');
  if (REASK_RE.test(f)) return true;
  if (!(asks || f.includes('?') || ASK_END_RE.test(f))) return false;
  for (const w of stemsOf(t, names)) if (q.stems.has(w)) return true;
  return false;
}

/**
 * Whether `t` answers `q`: someone else, replying to one of its asks or on its topic (a shared content word); a question
 * to a bot is answered by that bot (or its twin) only.
 * @param {Turn} t @param {OpenQuestion} q
 * @param {{ names: ReadonlySet<string>, twinOf?: (p: PersonaId) => string|null, anchor?: Turn|null }} o  anchor: the
 *   message a bot's reply was planned on (its claim's anchor)
 */
function answers(t, q, o) {
  if (t.author.id === q.authorId || t.deleted || t.isCommand) return false;
  if (q.target) {
    const twin = o.twinOf?.(q.target) ?? null;
    return (t.author.kind === 'persona' && t.author.personaId === q.target) || (twin !== null && t.author.kind === 'human' && t.author.personId === twin);
  }
  if (t.replyTo?.id && q.askIds.includes(t.replyTo.id)) return true;
  if (o.anchor && o.anchor.author.id === q.authorId && o.anchor.seq >= q.lastAskSeq) return true;
  for (const w of stemsOf(t, o.names)) if (q.stems.has(w)) return true;
  return false;
}

/**
 * Records a repeat of `q` (it becomes pressing).
 * @param {OpenQuestion} q @param {Turn} t
 */
function addAsk(q, t) {
  q.askIds.push(t.id);
  q.lastAskId = t.id;
  q.lastAskTs = t.ts;
  q.lastAskSeq = t.seq;
  q.pressing = true;
  q.settled = false;
}

/**
 * The hazard floor of each of `n` personas present so that one of them answers with probability PRESS_ANY.
 * @param {number} n
 */
function pressFloor(n) {
  if (!(n >= 1)) return 0;
  return 1 - Math.pow(1 - PRESS_ANY, 1 / n);
}

module.exports = {
  openQuestion, repeats, answers, addAsk, pressFloor, stemsOf, REASK_RE, ASK_END_RE, OPEN_MS, REPEAT_MS, MAX_OPEN, PRESS_ANY, PRESS_TARGET, PRESS_MAX_LATENCY_MS,
};

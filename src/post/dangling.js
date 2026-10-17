'use strict';
/**
 * A reply never ends on a dangling function word (G7 FIX7B, G6 REPORT §4 item 5: replies cut after « qui »).
 *
 * Root cause (G6 LLM cache): the model's own choice ended there — one line, finish "stop", the "Prénom qui…" caption
 * the model went on with after a blank line or a dash (the §13.2 stop sequences "\n\n", "\n—" end the choice) — and no
 * step looked at how a reply ends. 12 of the 4 764 recorded choices end on a function word. Removing a tic, a laugh or
 * an emoji at the end of a line can leave the same ending: the guard runs on the candidate after every rewrite (post
 * pipeline, after step 5) and again on the winner after the emoji resolution.
 *
 * Only the LAST message of a reply is judged: people split a sentence over two messages (« j'ai dit que » / « t'es
 * con »), the next message finishes it. Conservative on purpose (a false positive costs a regeneration; on the
 * persons' real messages the rule flags < 0.1 %): only words that cannot end a French message whatever the spelling
 * of the chat — not « la » (« là »), « ou » (« où »), « sa » (« ça »), « si », « en », « a », « est », « quand »,
 * « pour » (« je suis pour »), « comme », « qui » in a question (« c'est qui »). A message ending on « … », « ? »,
 * « ! », « : » (it introduces the next one) or an emoji is never dangling, nor is a one-word message.
 */

const { countWords, emojiTokenRe } = require('./text');

/** Lowercase, curly apostrophes straightened; accents kept (« dû », « né », « dé » are not « du », « ne », « de »). @param {string} s */
const low = (s) => s.toLowerCase().replace(/’/g, "'");

/** Prepositions and conjunctions no message ends on. */
const ALWAYS = new Set([
  'de', 'du', 'des', 'au', 'aux', 'dans', 'chez', 'parmi', 'malgré', 'malgre', 'et', 'car', 'puisque', 'lorsque', 'parce',
  'très', 'tres', 'ne', 'ni',
]);
/** The elided words: « l' », « qu' »… at the very end. */
const ELIDED = new Set(["l'", "d'", "j'", "qu'", "n'", "s'", "c'", "m'", "t'", "jusqu'", "lorsqu'", "puisqu'"]);
/** Determiners: dangling after a preposition or « c'est » (« pour le », « c'est un »; « la » is « là »). */
const DETERMINERS = new Set([
  'le', 'les', 'un', 'une', 'ce', 'cet', 'cette', 'ces', 'mon', 'mes', 'ton', 'tes', 'son', 'ses', 'notre', 'votre', 'nos',
  'vos', 'leurs',
]);
/** What makes a determiner dangle when it comes right before it (not « a »: « y en a un »). */
const DET_LEADS = new Set([...ALWAYS, "c'est", 'cest', 'pour', 'avec', 'contre', 'vers', 'par', 'sur', 'sans', 'à']);
/** Before « qui », these make a question (« c'est qui », « avec qui », « t'es qui »): not dangling. */
const QUI_QUESTION = new Set([
  "c'est", 'cest', 'c', 'est', 'es', "t'es", 'tes', 'sont', 'était', 'etait', 'a', 'à', 'de', 'avec', 'pour', 'par',
  'chez', 'sur', 'contre', 'vers', 'et', 'ou', 'mais', 'alors', 'donc', 'qui', 'dis', 'dit', 'genre', 'sinon', 'bah',
  'ben', 'mdr', 'ptdr', 'hein', 'quoi', 'ah', 'oh', 'eh',
]);
/** Before « qui », these start a relative clause the message never finishes (« toi qui »). */
const QUI_PRONOUNS = new Set(['toi', 'moi', 'lui', 'elle', 'eux', 'elles', 'nous', 'vous', 'celui', 'celle', 'ceux', 'celles', 'ça', 'ca', 'cela']);
/** Capitalized verbs that ask « who » in two words (« Devine qui »): not a name. */
const QUI_VERBS = new Set(['devine', 'devinez', 'regarde', 'regardez', 'demande', 'dis', 'dites', 'sais', 'vois', 'voilà', 'voila', 'imagine']);
/** Before « X qui »: « le mec qui », « un gars qui ». */
const QUI_DETERMINERS = new Set([...DETERMINERS, 'la', 'du', 'au', 'aux', 'des']);

/**
 * @param {string} line  one message (§6.2 text form)
 * @param {{ names?: ReadonlySet<string> }} [o]  lowercase first names / labels of the people around (a lowercase name
 *   before « qui » is a caption too)
 * @returns {boolean}
 */
function endsDangling(line, o = {}) {
  const t = String(line ?? '').trim().replace(/[\s,;–—-]+$/u, '');
  if (!t || /(?:\.{3}|…|[?!.:])$/u.test(t)) return false;
  // an emoji, an emote or a mention as the last token is a complete ending ("Prénom qui 💀")
  if (/(?:\p{Extended_Pictographic}|️|<a?:\w+:\d+>|:\w{2,32}:|<@!?\d+>)$/u.test(t)) return false;
  const toks = t.split(/\s+/);
  if (toks.length < 2) return false;
  const lastRaw = toks[toks.length - 1];
  const last = low(lastRaw);
  if (ELIDED.has(last)) return true;
  const prevRaw = toks[toks.length - 2];
  const prev = low(prevRaw).replace(/^[«"(]+|[»")]+$/gu, '');
  if (ALWAYS.has(last)) return true;
  if (DETERMINERS.has(last)) return DET_LEADS.has(prev);
  if (last === 'qui') {
    if (QUI_QUESTION.has(prev)) return false;
    // a name, a mention or a pronoun before it: the "Prénom qui…" caption ("Alex qui", "toi qui")
    if (QUI_PRONOUNS.has(prev) || prevRaw.startsWith('@') || o.names?.has(prev)) return true;
    // a capitalized word is a name ("Alex qui", "mdr Sam qui"), unless it asks who ("Devine qui")
    if (/^\p{Lu}/u.test(prevRaw) && !QUI_VERBS.has(prev)) return true;
    return toks.length >= 3 && QUI_DETERMINERS.has(low(toks[toks.length - 3]));
  }
  // « parce que » ends a reply in chat; « ce que », « pour que », « alors que » do not
  if (last === 'que') return prev !== 'parce';
  return false;
}

/**
 * The guard on a reply: while its last message (`isSkipped` lines left aside: GIF slots, URLs) dangles, that message
 * goes; nothing left → the reply is dangling.
 * @param {readonly string[]} lines
 * @param {(line: string) => boolean} isSkipped
 * @param {{ names?: ReadonlySet<string> }} [o]
 * @returns {{ lines: string[], dropped: number, dangling: boolean }}
 */
function dropDangling(lines, isSkipped, o = {}) {
  const out = [...lines];
  let dropped = 0;
  for (;;) {
    let i = out.length - 1;
    while (i >= 0 && isSkipped(out[i])) i--;
    if (i < 0 || !endsDangling(out[i], o)) break;
    out.splice(i, 1);
    dropped++;
  }
  if (dropped && !out.some((l) => !isSkipped(l))) return { lines: [...lines], dropped, dangling: true };
  return { lines: out, dropped, dangling: false };
}

/**
 * G8 repair 2: first words with which a message continues the one before it (a coordination, a relative, a preposition
 * the line hangs on, a third-person subject whose referent was there): « et qui nous… », « comme un vrai… », « pour
 * montrer… », « de l'humanité entière », « il va… ». Folded (« à » is « a »), apostrophe kept (« qu' », « d' »). Not
 * « mais », « donc », « alors », « genre », « en »: a chat message opens on them on its own (« mais non », « en vrai »).
 */
const CONTINUATION = new Set([
  'et', 'ou', 'ni', 'car', 'puisque', 'parce', 'comme', 'qui', 'que', "qu'", 'dont', 'pour', 'avec', 'sans', 'sauf', 'puis',
  'ensuite', 'il', 'elle', 'ils', 'elles', 'de', 'du', 'des', "d'", 'a', 'au', 'aux', 'par', 'sur', 'dans', 'chez', 'vers',
  'contre',
]);

/**
 * G8 repair 2: whether a message reads as the continuation of a previous one (its first word is in CONTINUATION, once
 * leading emojis, punctuation and a laugh-free space are skipped). A rule that drops a reply's earlier message (a dated
 * line, a formula line, an echo line) keeps the reply only when what becomes its first message does not continue the
 * dropped one: « il a qu'à jouer à X » / « comme un vrai gamer » never becomes « comme un vrai gamer » alone.
 * @param {string} line
 * @returns {boolean}
 */
function continuesPrevious(line) {
  const t = low(String(line ?? '').replace(emojiTokenRe(), ' ')).normalize('NFD').replace(/\p{M}+/gu, '');
  const m = /^[^\p{L}\p{N}]*(\p{L}+'?)/u.exec(t);
  if (!m || !CONTINUATION.has(m[1])) return false;
  return !OPENING_PHRASE_RE.test(t.slice(m.index + m[0].length - m[1].length));
}

/** G8 repair 2: set phrases a message opens on although their first word is in CONTINUATION (folded). */
const OPENING_PHRASE_RE = /^(?:du coup|de base|de toute fa[cç]on|de rien|de ouf|des fois|par contre|par exemple|sur le coup|sur ma vie|a la base|a mon avis|a part [cç]a|a plus|dans tous les cas|avec plaisir|pour moi|pour le coup|pour de vrai|comme d'hab|comme toujours|comme quoi|que dalle|qui sait|qui ca|il y a|il faut|il parait)(?![\p{L}])/u;

/**
 * G8 repair 2: a reply left by dropping some of its messages stands on its own: words are left (at least `minWords`), and
 * when a dropped message came before the first one left, that one does not continue it (continuesPrevious).
 * @param {readonly string[]} before  the reply's messages
 * @param {readonly boolean[]} keep  per message, kept or dropped
 * @param {(line: string) => boolean} isSkipped  messages that are no text (GIF slots)
 * @param {{ minWords?: number }} [o]  default 2
 * @returns {boolean}
 */
function standsAlone(before, keep, isSkipped, o = {}) {
  const words = before.reduce((s, l, i) => s + (keep[i] && !isSkipped(l) ? countWords(l.replace(emojiTokenRe(), ' ')) : 0), 0);
  if (words < (o.minWords ?? 2)) return false;
  const first = before.findIndex((l, i) => keep[i] && !isSkipped(l));
  if (first < 0) return false;
  const droppedBefore = before.some((l, i) => i < first && !keep[i] && !isSkipped(l));
  return !(droppedBefore && continuesPrevious(before[first]));
}

/**
 * G9 repair 2 (G9 DEV check n° 2: 7 of the 26 first answers written in ≥ 2 messages that came out in one lost the other
 * to the motif or the bible-word rule — a message dropped 5 times, the answer rejected twice): the reply without the
 * SENTENCES (split after . ! ? … and a space) `hits` takes, when every line holding one keeps a sentence with words, no
 * kept sentence that followed a dropped one hangs on it (continuesPrevious) and at least 2 words are left; null otherwise
 * (nothing dropped, a line that is one such sentence, a hit spanning a split, or what is left would not stand). Shared by
 * the formula (repetition.js dropFormulaSentences, G9), the motif (motifs.js) and the bible-word (lore.js) rules: the
 * sentence goes before the message.
 * @param {readonly string[]} lines
 * @param {(sentence: string) => boolean} hits
 * @param {(line: string) => boolean} isSkipped  messages that are no text (GIF slots)
 * @returns {string[]|null}
 */
function dropSentences(lines, hits, isSkipped) {
  let any = false;
  /** @type {string[]} */
  const out = [];
  for (const line of lines) {
    if (isSkipped(line) || !hits(line)) {
      out.push(line);
      continue;
    }
    const sentences = line.split(/(?<=[.!?…])\s+/u).map((s) => s.trim()).filter(Boolean);
    if (sentences.length < 2) return null;
    const keep = sentences.map((s) => !hits(s));
    // the hit spans two sentences (a match the split broke): no clean cut
    if (keep.every(Boolean)) return null;
    const kept = sentences.filter((_, i) => keep[i]);
    if (!kept.some((s) => /[\p{L}\p{N}]/u.test(s.replace(emojiTokenRe(), ' ')))) return null;
    // a kept sentence right after a dropped one must stand on its own
    for (let i = 1; i < sentences.length; i++) if (keep[i] && !keep[i - 1] && continuesPrevious(sentences[i])) return null;
    out.push(kept.join(' '));
    any = true;
  }
  if (!any) return null;
  const words = out.filter((l) => !isSkipped(l)).reduce((s, l) => s + countWords(l), 0);
  return words >= 2 ? out : null;
}

/**
 * Lowercase first words of labels (« Alex », « Sam (bot) ») for the « qui » rule.
 * @param {readonly (string|null|undefined)[]|null|undefined} labels
 * @returns {Set<string>}
 */
function namesOf(labels) {
  return new Set((labels ?? []).map((l) => low(String(l ?? '').replace(/\s*\(.*\)\s*$/u, '').trim().split(/\s+/)[0] ?? '')).filter((x) => x.length >= 2));
}

module.exports = { endsDangling, dropDangling, namesOf, continuesPrevious, standsAlone, dropSentences, CONTINUATION };

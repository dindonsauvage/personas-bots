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
 * Lowercase first words of labels (« Alex », « Sam (bot) ») for the « qui » rule.
 * @param {readonly (string|null|undefined)[]|null|undefined} labels
 * @returns {Set<string>}
 */
function namesOf(labels) {
  return new Set((labels ?? []).map((l) => low(String(l ?? '').replace(/\s*\(.*\)\s*$/u, '').trim().split(/\s+/)[0] ?? '')).filter((x) => x.length >= 2));
}

module.exports = { endsDangling, dropDangling, namesOf };

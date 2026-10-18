'use strict';
/**
 * G14 (live test of 2026-10-18: the human changed the subject five times in sixteen minutes and the bots went on about
 * the previous game for minutes): whether a newer human message took the conversation away from what a claim answers,
 * from the words alone (no LLM call, the same code in the simulator).
 *
 * Content words: the folded word tokens of a message (core/scene.js analyzeTurn nameText: media placeholders, URLs,
 * mentions and custom emotes left out) without an elided article or pronoun (« l'enclos » → « enclos »), of at least 3 letters, a repeated final letter
 * squeezed (« noirrr » → « noir »), that are not function words or chat fillers (STOPWORDS, the laugh and filler
 * lexicons) nor a person's name or alias (People): they are compared on their first STEM letters (« rentré » /
 * « rentres »).
 * A message CHANGES THE SUBJECT of a claim when it has at least MIN_WORDS content words and none of them — or, from
 * MANY_WORDS words, at most SHARED_MAX of them — occurs in the claim's reference: its anchor, the ANCHOR_CONTEXT speech
 * turns before it, and the message the new one replies to. A reply to the anchor itself (or to the persona's own
 * message) continues the thread. Pure; nothing here logs or keeps text.
 */
const { analyzeTurn, compileLexicons, isSpeech, tokenize } = require('./scene');
const { foldText } = require('./normalize');

/** @typedef {import('../types').Turn} Turn */
/** @typedef {import('./scene').LexiconsInput} LexiconsInput */

/** Letters a content word is compared on. */
const STEM = 5;
/** A message needs this many content words to be judged at all (a single « MINECRAFT » or « escalade ? » is not). */
const MIN_WORDS = 2;
/** From this many content words, a message sharing at most SHARED_MAX of them still changes the subject. */
const MANY_WORDS = 4;
const SHARED_MAX = 0.25;
/** Speech turns before the anchor that belong to its reference (what was being talked about when it was written). */
const ANCHOR_CONTEXT = 3;

/**
 * Function words, auxiliaries and chat fillers (folded: lower case, no accents). They carry no subject.
 * @type {ReadonlySet<string>}
 */
const STOPWORDS = new Set(`
bot bots le la les un une des du de au aux et ou mais donc car ni que qui quoi quel quelle quels quelles dont ce cet cette ces
ca cela ceci celui celle ceux celles se sa son ses mon ma mes ton ta tes notre nos votre vos leur leurs je tu il elle
on nous vous ils elles me te moi toi lui eux soi en ne pas plus rien jamais tout tous toute toutes tres trop bien mal
bon bonne bons bonnes sur sous dans par pour avec sans chez entre vers comme selon depuis pendant contre ici voila
voici aussi encore deja meme memes alors puis apres avant ensuite enfin quand comment pourquoi combien peu beaucoup
assez vraiment juste toujours souvent parfois surtout presque tellement autre autres chaque quelque quelques plusieurs
oui non ouais ouai nan nope mouais bah ben bref genre truc trucs chose choses machin mec mecs gars meuf frere frero
wesh wsh frr zebi putain ptn merde mdr ptdr xptdr lol xd jsp jpp tkt stp svp cv osef askip jcrois jpense jsuis chui
jvais jveux jsais jpeux jai cest yen yas ya pti ptit petit petite petits petites grand grande gros grosse vrai vraie
etre suis es est sommes etes sont etais etait etions etiez etaient serai sera seront serait seraient ete soit sois
avoir ai as avons avez ont avais avait avions aviez avaient aurai aura auront aurait auraient eu aie ait
faire fais fait faisons faites font faisait ferai fera ferait feront
aller vais vas va allons allez vont allait irai ira irait iront alle allee
pouvoir peux peut pouvons pouvez peuvent pouvait pourrai pourra pourrait pu
vouloir veux veut voulons voulez veulent voulait voudrais voudrait voulu
dire dis dit disons disent disait
voir vois voit voyons voyez voient voyait vu vue
savoir sais sait savons savez savent savait su
falloir faut fallait faudrait faudra
venir viens vient venons venez viennent venait venu
mettre mets met mettons mettez mettent mis
prendre prends prend prenons prenez prennent pris
donner donne donnes donnent donnait
parler parle parles parlent
passer passe passes passent
trouver trouve trouves trouvent
falloir fallu
`.split(/\s+/u).filter(Boolean));

/** An elided article, pronoun or conjunction at the start of a token (« l'enclos », « j'ai », « qu'il »). */
const ELISION_RE = /^(?:[cdjlmnst]|qu|jusqu|lorsqu|puisqu|quoiqu)['’]/u;

/** @type {WeakMap<object, Set<string>>} */
const namesCache = new WeakMap();

/**
 * The folded words of every person's aliases and first names (People): a name says who, not what about.
 * @param {{ aliases?: readonly { folded: string }[], persons?: Map<string, { firstName?: string|null }> }|null|undefined} people
 * @returns {Set<string>}
 */
function namesOf(people) {
  if (!people) return new Set();
  const hit = namesCache.get(people);
  if (hit) return hit;
  /** @type {Set<string>} */
  const out = new Set();
  for (const al of people.aliases ?? []) for (const w of String(al.folded ?? '').split(/[^\p{L}\p{N}]+/u)) if (w.length >= 3) out.add(w);
  for (const p of people.persons?.values() ?? []) {
    for (const w of foldText(String(p.firstName ?? '')).split(/[^\p{L}\p{N}]+/u)) if (w.length >= 3) out.add(w);
  }
  namesCache.set(people, out);
  return out;
}

/**
 * Content-word stems of a turn (see the module comment).
 * @param {Turn} turn
 * @param {{ names?: ReadonlySet<string>, lexicons?: LexiconsInput }} [o]
 * @returns {Set<string>}
 */
function contentStems(turn, o = {}) {
  const lex = compileLexicons(o.lexicons);
  const info = analyzeTurn(turn, lex);
  /** @type {Set<string>} */
  const out = new Set();
  for (const tok of tokenize(foldText(info.nameText))) {
    if (tok.k !== 'word') continue;
    const w = tok.t.replace(ELISION_RE, '').replace(/(\p{L})\1+$/u, '$1');
    if ([...w].length < 3 || /^\p{N}+$/u.test(w)) continue;
    if (STOPWORDS.has(w) || lex.laughToken(w) || lex.filler(w) || o.names?.has(w)) continue;
    out.add([...w].slice(0, STEM).join(''));
  }
  return out;
}

/**
 * The reference a newer message is compared with: the anchor and the ANCHOR_CONTEXT speech turns before it, oldest
 * first (deleted turns left out).
 * @param {Turn} anchor
 * @param {readonly Turn[]} turns  the channel's turns, ascending seq
 * @returns {Turn[]}
 */
function anchorContext(anchor, turns) {
  const before = turns.filter((t) => t.seq < anchor.seq && isSpeech(t)).slice(-ANCHOR_CONTEXT);
  return [...before, anchor];
}

/**
 * Whether `turn` changes the subject of a claim whose reference is `ref` (see the module comment).
 * @param {Turn} turn  a newer human message
 * @param {readonly Turn[]} ref  anchorContext(anchor, …)
 * @param {{ names?: ReadonlySet<string>, lexicons?: LexiconsInput, thread?: ReadonlySet<string>,
 *   lookup?: (id: string) => Turn|undefined }} [o]  thread: ids a reply to which continues the thread (the anchor, the
 *   persona's own messages); lookup: the message a reply answers, added to the reference
 * @returns {boolean}
 */
function changesSubject(turn, ref, o = {}) {
  const target = turn.replyTo?.id ?? null;
  if (target && o.thread?.has(target)) return false;
  const words = contentStems(turn, o);
  if (words.size < MIN_WORDS) return false;
  /** @type {Set<string>} */
  const known = new Set();
  const replied = target ? o.lookup?.(target) : undefined;
  for (const r of replied && !replied.deleted ? [...ref, replied] : ref) for (const s of contentStems(r, o)) known.add(s);
  let shared = 0;
  for (const w of words) if (known.has(w)) shared++;
  return shared === 0 || (words.size >= MANY_WORDS && shared / words.size <= SHARED_MAX);
}

module.exports = {
  contentStems, changesSubject, anchorContext, namesOf, STOPWORDS, STEM, MIN_WORDS, MANY_WORDS, SHARED_MAX, ANCHOR_CONTEXT,
};

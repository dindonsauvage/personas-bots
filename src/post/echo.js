'use strict';
/**
 * Echo words (REPORT2 P1 item 8): the content words of a reply that were already in the message it answers.
 * smoke-2: 51 generated replies out of 317 reused a content word of the last message, against 25 real ones, and the
 * judges named "the joke built on the last word" in every persona. The score (step 8) takes off the part of a
 * candidate's echo share that is above the person's own mean share, measured on their real replies (train): a person
 * who often picks up the other's word keeps doing it, a candidate that parrots more than the person does pays for it.
 *
 *   share(reply, last) = |content words of the reply that are in `last`| / |content words of the reply|
 *   echo = max(0, share − realShare)        (S −= WEIGHTS.echo × echo, post/score.js)
 *
 * Content words: folded tokens of ≥ 3 letters or digits, not a function word, a chat filler or a laugh, once emotes,
 * GIF slots, links and mention marks are gone (a name stays a content word). Pure functions, no I/O.
 */
const { fold, isGifSlot, emojiTokenRe } = require('./text');

/** Folded French (and a little English) function words and chat fillers of ≥ 3 letters: never echo words. */
const STOPWORDS = new Set((
  'les des une est pas que qui quoi dans pour avec sur par mais plus tout tous toute toutes fait faire fais font sont son '
  + 'ses leur leurs elle ils elles nous vous lui eux ont avait avais etait etais etaient sera serait aurait aussi tres bien '
  + 'comme quand alors donc car cette ces cet celui celle ceux cela ici aux moi toi mon ton mes tes nos vos notre votre '
  + 'ouais ouai oui non nan nope yes deja encore jamais rien trop peu beaucoup souvent toujours depuis vers chez sans sous '
  + 'entre apres avant quel quelle quels quelles quoi pourquoi comment combien cest suis etre avoir ete vais vas faut peut '
  + 'peux veut veux dit dis dire genre truc trucs chose bah ben bon euh hein okay mdr mdrr ptdr lol jpp jsp tkt tqt wsh '
  + 'wesh meme tant avez avons etes sommes ceci voila voici aussi juste vraiment carrement grave ptn putain bref enfin '
  + 'autre autres the and for you are was not but can have has this that with from they what just yeah yep'
).split(' '));

/** A laugh or an interjection made of repeated letters (folded): "hahaha", "mdrrr", "ptdrr", "xdd", "aaah", "ouiii". */
const LAUGH_RE = /^(?:(?:ha|ah|hi|he|ho|hu)+h?|x+d+|m+d+r+|p+t+d+r+|l+o+l+|j+p+t*|a+h*|o+h*|e+u+h+)$/;

/**
 * The content words of a text (see the header).
 * @param {string} text
 * @returns {Set<string>}
 */
function contentWords(text) {
  const s = fold(String(text ?? '')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(emojiTokenRe(), ' ')
    .replace(/<@[!&]?\d+>/g, ' ')
    .replace(/@/g, ' '));
  return new Set((s.match(/[\p{L}\p{N}]{3,}/gu) ?? [])
    .filter((w) => !STOPWORDS.has(w) && !LAUGH_RE.test(w) && !/^\d+$/.test(w)));
}

/**
 * Share of the reply's content words found in `last` (the message it answers); null when the reply has none (an
 * emote, a laugh, a GIF: nothing to echo).
 * @param {readonly string[]} lines  the reply's lines
 * @param {string|null|undefined} last
 * @returns {number|null}
 */
function echoShare(lines, last) {
  const words = contentWords(lines.filter((l) => !isGifSlot(l)).join(' '));
  if (words.size === 0) return null;
  if (!last) return 0;
  const prev = contentWords(last);
  let k = 0;
  for (const w of words) if (prev.has(w)) k++;
  return k / words.size;
}

/**
 * The person's real echo share: the mean share over their real replies that have content words (train units: the
 * reply and the turn it answered).
 * @param {Iterable<{ lines: readonly string[], last: string|null|undefined }>} replies
 * @returns {{ n: number, share: number }}
 */
function realEchoShare(replies) {
  let n = 0;
  let sum = 0;
  for (const r of replies) {
    if (!r.last) continue;
    const s = echoShare(r.lines, r.last);
    if (s === null) continue;
    n++;
    sum += s;
  }
  return { n, share: n ? sum / n : 0 };
}

/**
 * The score's echo term: the candidate's share above the person's real share (0 when unknown or not above).
 * @param {readonly string[]} lines
 * @param {string|null|undefined} last
 * @param {number|null|undefined} realShare  null/undefined: the person's share is unknown (no index) → 0 is used
 */
function echoExcess(lines, last, realShare) {
  const s = echoShare(lines, last);
  if (s === null) return 0;
  return Math.max(0, s - (Number.isFinite(realShare) ? /** @type {number} */ (realShare) : 0));
}

module.exports = { contentWords, echoShare, realEchoShare, echoExcess, STOPWORDS };

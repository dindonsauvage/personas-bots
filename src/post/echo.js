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
 *
 * G8 (G7 REPORT §6.2 / §4c: the bots took the last message's words twice as often as the people, 0.095 against 0.041,
 * and an echoed reply fooled the judges at 0.06 against 0.18 for some personas; with n = 1 and no threshold_P the score
 * never chose between candidates, so the term above did nothing): `echoBudget`, a post-pipeline rule —
 *   - line filter: a line of ≥ 2 content words that all come from the message answered (a copy with the small words
 *     changed) goes when another line with words is left (`echo-line`);
 *   - budget: the persona's mean echo share over its accepted replies stays within ECHO_MAX_RATIO × the person's real
 *     mean share (`EchoLedger`, kept by the composer): a candidate whose share would break it loses its most echoing
 *     lines while words are left (`echo-cut`), else it is rejected (`echo`; the regeneration asks for a reaction without
 *     the other's words). No minimum: a cold start allows no echo until the replies without one make room for it.
 *   The score's free share shrinks to what the budget has left (`echoAllowance`).
 * G8 repair 1: the claim's last call takes its slack only once the earlier slacks are paid back (`lastCallSlack`).
 */
const { fold, isGifSlot, emojiTokenRe } = require('./text');
const { standsAlone } = require('./dangling');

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
 * G8 repair 2: the reply's own spellings of its content words found in `last` (the words its echo share counts), in
 * order, at most `max` (the regeneration cue names them: DEV check n° 2, a regeneration told only that the quoted reply
 * « reprend ses mots » wrote the same word again in 3 cases of 3).
 * @param {readonly string[]} lines
 * @param {string|null|undefined} last
 * @param {number} [max]  default 3
 * @returns {string[]}
 */
function echoedWords(lines, last, max = 3) {
  if (!last) return [];
  const prev = contentWords(last);
  /** @type {Map<string, string>} */
  const out = new Map();
  const text = lines.filter((l) => !isGifSlot(l)).join(' ').replace(/https?:\/\/\S+/g, ' ').replace(emojiTokenRe(), ' ');
  for (const w of text.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? []) {
    const parts = contentWords(w);
    for (const p of parts) if (prev.has(p) && !out.has(p)) out.set(p, w.replace(/['’-]+$/u, ''));
    if (out.size >= max) break;
  }
  return [...out.values()];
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

/** G8: the persona's mean echo share stays within this many times the person's real mean share (G8 order: ≤ 1.3×). */
const ECHO_MAX_RATIO = 1.3;
/** G8: a line with at least this many content words, all from the message answered, is an echo line. */
const ECHO_LINE_MIN_WORDS = 2;
/**
 * G8: the echo share the claim's last call (the regeneration) may take beyond the budget — half an echoed reply, paid
 * back by the next replies (the ledger counts it): a regeneration that still borrows a word is less often a silence, and
 * the overdraft stays bounded. DEV stub replay (324 cases; a regeneration answered with another seed's first answer, the
 * worst case): 0.5 keeps every persona's share within 1.2 × the person's, 1 let three of them reach 2.1 to 3.5 ×; G7's
 * real regenerations after an echoing first answer echoed 0.17 on average (8 cases), the first answers ≈ 0.4.
 */
const ECHO_LAST_CALL_SLACK = 0.5;
/**
 * G8 review: pseudo-replies at the person's real share the budget starts with (a prior). Without it a cold ledger (a
 * deployment, a restart, every eval run: the ledger lives in memory) allowed 1.3 × the real share (≈ 0.03 to 0.08) to
 * the first reply, so any reply taking one word of the message answered was rejected for its first ten replies or so
 * (G8 DEV stub replay: 30 first-call `echo` rejects in 324 cases, 15 of the 41 silences started there). With P
 * pseudo-replies the first reply may carry (0.3 × P + 1.3) × the real share.
 * G8 repair 1 (DEV check: two 6-case personas at 1.57 and 2.81 × their real share, the prior's headroom 0.3 × P × the
 * share never going away): the prior gives way to the persona's own replies — P − n pseudo-replies after n replies, none
 * from the P-th on: over K > P replies the mean stays within 1.3 × the real share (+ the last calls' slacks), over
 * K ≤ P within (1.3 + 0.3 × (P − K + 1) / K) × it.
 */
const ECHO_PRIOR = 10;

/**
 * G8: the persona's accepted replies that had content words (n) and their summed echo share (sum) — in memory, per
 * process (PersonaRuntime.echoLedger; the composer adds each reply it sends).
 * @typedef {{ n: number, sum: number }} EchoLedger
 */

/**
 * G8: the echo share one more reply may carry: ECHO_MAX_RATIO × realShare × (n + P + 1) − (sum + P × realShare), P =
 * max(0, ECHO_PRIOR − n) pseudo-replies at the real share (G8 repair 1: the prior gives way; may be negative); Infinity
 * when the person's share is unknown (no rule).
 * @param {EchoLedger|null|undefined} ledger
 * @param {number|null|undefined} realShare
 */
function echoAllowance(ledger, realShare) {
  if (!Number.isFinite(realShare)) return Infinity;
  const r = /** @type {number} */ (realShare);
  // G8 repair 1: the prior gives way to the persona's own replies (one pseudo-reply less per reply counted)
  const prior = Math.max(0, ECHO_PRIOR - (ledger?.n ?? 0));
  const n = (ledger?.n ?? 0) + prior;
  const sum = (ledger?.sum ?? 0) + prior * r;
  return ECHO_MAX_RATIO * r * (n + 1) - sum;
}

/**
 * G8 repair 1 (DEV check n° 1: one persona at 2.04 × its real share over 12 cases — 7 regenerations, two of them
 * echoing replies let through by the slack, the second while the first was not paid back: the prior's headroom and
 * three replies without echo had made the allowance positive again): the slack the claim's last call may take beyond
 * the allowance — ECHO_LAST_CALL_SLACK when the persona's actual replies are within the budget on their own (sum ≤
 * ECHO_MAX_RATIO × realShare × n, the prior left out: an earlier slack is paid back), else 0. Over K replies the slacks
 * taken are then at most 1 + ECHO_MAX_RATIO × realShare × K / (the share each one took).
 * @param {EchoLedger|null|undefined} ledger
 * @param {number|null|undefined} realShare
 */
function lastCallSlack(ledger, realShare) {
  if (!Number.isFinite(realShare)) return ECHO_LAST_CALL_SLACK;
  const n = ledger?.n ?? 0;
  const sum = ledger?.sum ?? 0;
  // G8 repair 2 (DEV check n° 2: two 6-case personas at 4.7 and 2.2 × their real share, each from ONE regeneration at
  // 0.5 taken by the slack at their 3rd and 5th reply): no slack while the prior still stands in for the persona's own
  // replies (n < ECHO_PRIOR) — a slack of 0.5 is 10 to 15 replies of the person's echo, which a short history cannot
  // pay back; the prior's headroom stays
  if (n < ECHO_PRIOR) return 0;
  return sum <= ECHO_MAX_RATIO * /** @type {number} */ (realShare) * n + 1e-9 ? ECHO_LAST_CALL_SLACK : 0;
}

/**
 * G8: adds one sent reply's echo share to the ledger (a reply without content words, share null, is not counted).
 * @param {EchoLedger|null|undefined} ledger
 * @param {number|null|undefined} share
 */
function recordEcho(ledger, share) {
  if (!ledger || typeof share !== 'number' || !Number.isFinite(share)) return;
  ledger.n++;
  ledger.sum += share;
}

/**
 * G8: the line filter and the echo budget (see the header).
 * @param {readonly string[]} lines  the candidate
 * @param {string|null|undefined} last  the message answered
 * @param {{ realShare?: number|null, ledger?: EchoLedger|null, lastCall?: boolean }} o  no ledger or no real share: the
 *   line rule only; `lastCall`: the claim's regeneration (ECHO_LAST_CALL_SLACK)
 * @returns {{ lines: string[], share: number|null, reject: boolean, lineCut: boolean, cut: boolean }}
 */
function echoBudget(lines, last, o) {
  const prev = last ? contentWords(last) : new Set();
  const textCount = (/** @type {readonly string[]} */ ls) => ls.filter((l) => !isGifSlot(l) && countLetters(l) > 0).length;
  /** @param {string} l */
  const echoed = (l) => {
    const w = contentWords(l);
    let k = 0;
    for (const x of w) if (prev.has(x)) k++;
    return { k, size: w.size };
  };
  let out = [...lines];
  let lineCut = false;
  if (prev.size) {
    // a line that copies the other's content words: gone when other words are left (G8 repair 2: and the reply left
    // stands on its own — DEV check n° 2: « Le pire ennemi » / « De l'humanité entière » lost its first message)
    const flags = out.map((l) => {
      if (isGifSlot(l)) return true;
      const e = echoed(l);
      return !(e.size >= ECHO_LINE_MIN_WORDS && e.k === e.size);
    });
    const keep = out.filter((_, i) => flags[i]);
    if (keep.length < out.length && textCount(keep) > 0 && standsAlone(out, flags, isGifSlot, { minWords: 1 })) {
      out = keep;
      lineCut = true;
    }
  }
  let share = echoShare(out, last);
  // no ledger (a caller that keeps none): the line rule only; the claim's last call may overdraw the budget by
  // ECHO_LAST_CALL_SLACK (an echo there costs the next replies their own, never a silence of its own) — G8 repair 1:
  // only when the replies so far are within the budget on their own (lastCallSlack: one slack at a time, until the next
  // replies paid it back)
  const allowance = o.ledger
    ? echoAllowance(o.ledger, o.realShare) + (o.lastCall ? lastCallSlack(o.ledger, o.realShare) : 0) : Infinity;
  if (share === null || share <= 0 || share <= allowance + 1e-9) return { lines: out, share, reject: false, lineCut, cut: false };
  // over the budget: the most echoing lines go while words are left
  let cut = false;
  while (share !== null && share > allowance + 1e-9) {
    const texts = out.map((l, i) => ({ l, i })).filter((x) => !isGifSlot(x.l) && echoed(x.l).k > 0);
    if (!texts.length || textCount(out) <= 1) break;
    const lineShare = (/** @type {string} */ l) => echoed(l).k / Math.max(1, echoed(l).size);
    // the line with the highest share goes first (the later one on a tie)
    const worst = texts.sort((a, b) => lineShare(b.l) - lineShare(a.l) || b.i - a.i)[0];
    const next = out.filter((_, i) => i !== worst.i);
    // G8 repair 2: never a reply left that continues the dropped message (« il a qu'à jouer à X » / « comme un vrai
    // gamer » sent as « comme un vrai gamer »)
    if (textCount(next) === 0 || !standsAlone(out, out.map((_, i) => i !== worst.i), isGifSlot, { minWords: 1 })) break;
    out = next;
    cut = true;
    share = echoShare(out, last);
  }
  if (share !== null && share > allowance + 1e-9) return { lines: [...lines], share: echoShare(lines, last), reject: true, lineCut: false, cut: false };
  return { lines: out, share, reject: false, lineCut, cut };
}

/** Letters or digits in a line once its emojis are gone (a line with words). @param {string} l */
function countLetters(l) {
  return /[\p{L}\p{N}]/u.test(String(l).replace(emojiTokenRe(), ' ')) ? 1 : 0;
}

module.exports = {
  contentWords, echoShare, echoedWords, realEchoShare, echoExcess, echoAllowance, lastCallSlack, recordEcho, echoBudget, STOPWORDS,
  ECHO_MAX_RATIO, ECHO_LINE_MIN_WORDS, ECHO_LAST_CALL_SLACK, ECHO_PRIOR,
};

'use strict';
/**
 * G9 bible keyword quota (G9 diag P1 §6: a bible keyword the person writes 0.03 times in 100 lines thrown at a neutral
 * message; P3 §4, P8 §3, P7 §1, P9 §5: the bible's lore and markers recycled in 5 to 20 % of the replies
 * for about 1 % of the person's messages). Pure functions, no I/O.
 *
 * The KEYWORDS of the persona's bible — its explicit keyword lists (lore, opinions, interests) and lore titles, and the
 * marked words of its prose (noyau, voix, humour, méta, relations, lore texts): quoted expressions (« … », "…"), words
 * capitalized inside a sentence (a game, a show, a nickname), ALLCAPS words — that the person RARELY writes (a share of
 * their real messages below BIBLE_WORD_RATE, PersonaRuntime on the index units): the bible names them, the model takes
 * them, the person seldom does. People's names are left out (`isName`: addressing someone is no lore). Such a word is free
 * when the conversation holds it (the channel's recent turns and the participants' labels: a topic someone brought up);
 * otherwise its uses over the persona's known outputs stay within the person's rate (post/repetition.js formulaAllowance:
 * round(rate × n)) — over it, the messages holding it go when the reply left stands on its own (`lore-line`), else the
 * candidate is rejected (`lore`: the regeneration asks a short reaction without it).
 * G9 repair 2: with the person's share of messages holding any of the words (bibleWordShare), the SET is held at that
 * share and each word against recycling (loreQuota); a sentence goes before its message.
 */

const { foldText } = require('../core/normalize');
const { isGifSlot, maskEmotes } = require('./text');
const { STOPWORDS } = require('./echo');
const { standsAlone, dropSentences } = require('./dangling');
const { formulaAllowance, quotaLines, untag, FORMULA_WINDOW } = require('./repetition');

/** A bible keyword the person writes in fewer than this share of their messages is quota'd. */
const BIBLE_WORD_RATE = 0.003;
/** Keywords of a bible kept at most (the rarest first). */
const BIBLE_WORDS_MAX = 200;
/** Real messages the rates are measured on, at most (the most recent). */
const BIBLE_WORD_LINES = 20_000;

/** @param {string} s @returns {string[]} folded word tokens (letters and digits; apostrophes split) */
const tokens = (s) => foldText(maskEmotes(String(s ?? ''))).match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * The marked words of a prose text: quoted expressions, words capitalized inside a sentence, ALLCAPS words.
 * @param {string} text
 * @returns {string[]}  as written (not folded)
 */
function markedWords(text) {
  /** @type {string[]} */
  const out = [];
  for (const m of String(text ?? '').matchAll(/«\s*([^»]{1,60}?)\s*»|"([^"\n]{1,60})"/gu)) out.push(...(m[1] ?? m[2] ?? '').split(/\s+/));
  for (const m of String(text ?? '').matchAll(/(?<=[\p{L}\p{N},;:)]\s+)(\p{Lu}[\p{L}\p{N}'’-]*)/gu)) out.push(m[1]);
  for (const m of String(text ?? '').matchAll(/(?<![\p{L}\p{N}])(\p{Lu}{2,}[\p{N}]*)(?![\p{L}\p{N}])/gu)) out.push(m[1]);
  return out;
}

/**
 * The bible's keyword candidates (see the header), folded.
 * @param {import('../types').Bible} bible
 * @returns {Set<string>}
 */
function bibleKeywords(bible) {
  const listed = [
    ...(bible.lore ?? []).flatMap((l) => [l.title, ...(l.keywords ?? [])]),
    ...(bible.opinions ?? []).flatMap((o) => o.keywords ?? []),
    ...(bible.interets ?? []).flatMap((i) => i.keywords ?? []),
  ];
  const prose = [
    bible.noyau, bible.voix, bible.humour, bible.meta, ...Object.values(bible.relations ?? {}),
    ...(bible.lore ?? []).map((l) => l.text), ...(bible.opinions ?? []).map((o) => o.position),
  ].filter((x) => typeof x === 'string');
  const words = [...listed.flatMap((x) => tokens(x)), ...prose.flatMap((p) => markedWords(p)).flatMap((w) => tokens(w))];
  // a 2-letter word only when written ALLCAPS in the prose (« VN »), never « le », « de »
  const caps = new Set(prose.flatMap((p) => [...p.matchAll(/(?<![\p{L}\p{N}])(\p{Lu}{2})(?![\p{L}\p{N}])/gu)].map((m) => tokens(m[1])[0])));
  return new Set(words.filter((w) => (w.length >= 3 || caps.has(w)) && !STOPWORDS.has(w) && !/^\d+$/.test(w)));
}

/**
 * The bible's rare keywords and the person's rate of each (see the header).
 * @param {import('../types').Bible} bible
 * @param {readonly string[]} lines  the person's real messages (oldest first)
 * @param {{ isName?: (word: string) => boolean }} [o]  people's names (left out)
 * @returns {Map<string, number>|null}  word → share of the person's messages holding it; null without messages
 */
function bibleWords(bible, lines, o = {}) {
  const real = lines.slice(-BIBLE_WORD_LINES).filter((l) => !isGifSlot(l) && l.trim());
  if (real.length < 200) return null;
  const words = new Set([...bibleKeywords(bible)].filter((w) => !o.isName?.(w)));
  if (!words.size) return new Map();
  /** @type {Map<string, number>} */
  const hits = new Map([...words].map((w) => [w, 0]));
  for (const l of real) for (const w of new Set(tokens(l))) if (hits.has(w)) hits.set(w, /** @type {number} */ (hits.get(w)) + 1);
  return new Map([...hits].map(([w, k]) => /** @type {[string, number]} */ ([w, k / real.length]))
    .filter(([, r]) => r < BIBLE_WORD_RATE)
    .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, BIBLE_WORDS_MAX)
    .map(([w, r]) => [w, Math.round(r * 1e6) / 1e6]));
}

/**
 * G9 repair 2: the person's share of messages holding at least one of the bible words (`words`, bibleWords) — the same
 * messages bibleWords measured each word on; null without messages or words. TRAIN index units, 11 persons: 0.029 to
 * 0.053 (a word below BIBLE_WORD_RATE each, 58 to 113 words a bible).
 * @param {ReadonlyMap<string, number>|null|undefined} words
 * @param {readonly string[]} lines  the person's real messages (oldest first)
 * @returns {number|null}
 */
function bibleWordShare(words, lines) {
  if (!words?.size) return null;
  const real = lines.slice(-BIBLE_WORD_LINES).filter((l) => !isGifSlot(l) && l.trim());
  if (!real.length) return null;
  let any = 0;
  for (const l of real) if (tokens(l).some((w) => words.has(w))) any++;
  return Math.round((any / real.length) * 1e6) / 1e6;
}

/**
 * @typedef {object} LoreContext
 * @property {ReadonlyMap<string, number>|null} [words]  bibleWords
 * @property {number|null} [share]  G9 repair 2: bibleWordShare — the person's share of messages holding any of the words;
 *   absent → each word at its own rate alone (the G9 rule)
 * @property {readonly string[]|null} [ownOutputs]  oldest first
 * @property {readonly string[]|null} [context]  the channel's recent turns and the participants' labels (a word they hold
 *   is the topic: free)
 */

/**
 * G9: the bible-keyword quota on a candidate (see the header).
 * G9 repair 2 (G9 DEV check n° 2: 12 first answers rejected `lore` and 4 messages dropped `lore-line` in 255 cases — the
 * main cause of one persona's regenerations, 6 of 11, and the loss of most of another's replies of several messages —
 * while the sent replies held 0 bible word out of the conversation for 0.029 to 0.053 of the persons' messages): each word
 * alone at round(rate × n) allows a word of rate r its first use after 1 / (2r) messages (0.15 %: 333), so a run of 30
 * messages could hold none of the 58 to 113 words, where the person writes one in 3 to 5 % of their messages. With
 * `share`, the rule holds the SET at the person's share and each word against recycling:
 * - a word the person never wrote (rate 0) stays out of the conversation's topic, as before;
 * - another one at most max(1, round(rate × n)) times over the known outputs (n: FORMULA_WINDOW and the candidate's lines):
 *   once at least, never twice before the person's own rate allows it;
 * - the messages holding one (the candidate's, out of the topic, and the known outputs', topic or not: the person's share
 *   counts every message) at most round(share × n) (repetition.js formulaAllowance).
 * Over it, the SENTENCES holding the words go first when their message keeps another (dangling.js dropSentences), then
 * the messages (`lore-line`), else the candidate is rejected (`lore`).
 * @param {readonly string[]} lines
 * @param {LoreContext} ctx
 * @returns {{ lines: string[], reject: boolean, cut: boolean, sentence?: boolean, words: string[] }}
 */
function loreQuota(lines, ctx) {
  const none = { lines: [...lines], reject: false, cut: false, words: /** @type {string[]} */ ([]) };
  const words = ctx.words;
  if (!words?.size) return none;
  const lineWords = lines.map((l) => (isGifSlot(l) ? new Set() : new Set(tokens(l).filter((w) => words.has(w)))));
  const found = new Set(lineWords.flatMap((s) => [...s]));
  if (!found.size) return none;
  const topic = new Set((ctx.context ?? []).flatMap((t) => tokens(t)));
  const history = quotaLines((ctx.ownOutputs ?? []).slice(-FORMULA_WINDOW).map(untag)).map((o) => new Set(tokens(o)));
  const texts = lines.filter((l) => !isGifSlot(l)).length;
  const n = history.length + texts;
  const share = typeof ctx.share === 'number' && Number.isFinite(ctx.share) ? ctx.share : null;
  const outOfTopic = [...found].filter((w) => !topic.has(w));
  let over = outOfTopic.filter((w) => {
    const rate = /** @type {number} */ (words.get(w));
    const used = history.filter((h) => h.has(w)).length;
    const hits = lineWords.filter((s) => s.has(w)).length;
    if (share === null) return used + hits > formulaAllowance(rate, n);
    if (!(rate > 0)) return true;
    return used + hits > Math.max(1, formulaAllowance(rate, n));
  });
  if (share !== null && !over.length && outOfTopic.length) {
    const fresh = lineWords.filter((s) => [...s].some((w) => !topic.has(w))).length;
    const usedLines = history.filter((h) => [...h].some((w) => words.has(w))).length;
    if (usedLines + fresh > formulaAllowance(share, n)) over = outOfTopic;
  }
  if (!over.length) return none;
  // G9 repair 2: the sentences holding the words first, the reply left passing the rule as it is
  const bySentence = dropSentences(lines, (s) => tokens(s).some((w) => over.includes(w)), isGifSlot);
  if (bySentence && !loreQuota(bySentence, ctx).words.length) return { lines: bySentence, reject: false, cut: true, sentence: true, words: over };
  const keep = lines.map((l, i) => isGifSlot(l) || !over.some((w) => lineWords[i].has(w)));
  if (!keep.every(Boolean) && standsAlone(lines, keep, isGifSlot)) {
    return { lines: lines.filter((_, i) => keep[i]), reject: false, cut: true, words: over };
  }
  return { ...none, reject: true, words: over };
}

module.exports = { bibleWords, bibleWordShare, bibleKeywords, markedWords, loreQuota, BIBLE_WORD_RATE, BIBLE_WORDS_MAX };

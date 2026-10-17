'use strict';
/**
 * Per-message style measures for step 05 (SPEC §20 PersonStats; §14 idiolect). They are measured with the same
 * helpers the post-processing uses to rewrite and score a reply (src/post/text.js countWords / emojiTokens,
 * src/post/idiolect.js laughRe, core/lexicons/variants.json), so that a rate means the same thing at both ends.
 * Text = the message without media placeholders and URLs (core/scene.analyzeTurn `content`).
 */
const { countWords, emojiTokens } = require('../../../src/post/text');
const { laughRe, longerHeadRe } = require('../../../src/post/idiolect');
const { openerKeys } = require('../../../src/post/tics');
const { LEXICONS } = require('../../../src/core/lexicons');
const { foldText } = require('../../../src/core/normalize');

/**
 * High-frequency accented words whose accent people drop in chat. Same list as src/post/idiolect.js ACCENT_WORDS
 * minus the forms whose unaccented spelling is another word (à/a, là/la, où/ou, sûr/sur).
 */
const ACCENT_WORDS = [
  'ça', 'déjà', 'été', 'très', 'même', 'après', 'être', 'frère', 'problème', 'génial', 'voilà', 'vérité', 'première',
  'écoute', 'école', 'énorme', 'évidemment', 'mère', 'père', 'fête', 'tête', 'arrête', 'bientôt', 'plutôt', 'sûrement',
  'français', 'reçu', 'peut-être', 'complètement', 'réel', 'réellement',
];
const ACCENTED = new Set(ACCENT_WORDS);
const UNACCENTED = new Set(ACCENT_WORDS.map((w) => w.normalize('NFD').replace(/\p{M}+/gu, '')));

/** Negation with or without "ne" (folded text): subject, optional ne/n', optional clitic, verb, pas/jamais/rien/personne. */
const NEGATION_RE = /(?<![\p{L}'])(?:je|j'|tu|t'|il|elle|on|nous|vous|ils|elles|c'|ce|ca|y|qui)\s*(ne\s+|n')?(?:(?:me|m'|te|t'|se|s'|le|la|les|l'|lui|leur|y|en)\s*)?\p{L}+\s+(?:pas|jamais|rien|personne)(?![\p{L}])/gu;

const SWEAR_RE = /(?<![\p{L}\p{N}])(?:putain|ptn|merde|bordel|fdp|ntm|connard|connasse|con|conne|encule|batard|chier|nique|niquer|foutre|salope|pute|tg|ftg|ta gueule|bite|couilles?|pd)(?![\p{L}\p{N}])/u;

const ENGLISH = new Set(['the', 'you', 'your', 'what', 'this', 'that', 'with', 'have', 'just', "don't", "i'm", "it's", "can't",
  'why', 'how', 'who', 'when', 'are', 'was', 'were', 'will', 'would', 'should', 'could', 'about', 'from', 'they', 'them',
  'there', 'their', 'been', 'because', 'really', 'know', 'think', 'want', 'going', 'gonna', 'wanna', 'fuck', 'shit', 'guys',
  'my', 'me', 'is', 'it', 'and', 'of', 'to', 'in', 'do', 'not', 'but', 'so', 'be', 'get', 'got', 'like', 'yeah', 'yes']);
/** Words of ENGLISH that are also French: a hit only when another, distinctly English word is there. */
const ENGLISH_WEAK = new Set(['me', 'is', 'it', 'and', 'of', 'to', 'in', 'do', 'not', 'but', 'so', 'be', 'like', 'yes']);

// ───────────────────────────── lexical variants (core/lexicons/variants.json) ─────────────────────────────

/** @type {Map<string, { canon: string, form: string }>} folded form → its canonical form and spelling */
const VARIANT_FORMS = new Map();
for (const [canon, forms] of Object.entries(LEXICONS.variants.variants)) {
  for (const form of [canon, ...forms]) {
    const k = foldText(form).replace(/\s+/g, ' ').trim();
    if (k && !VARIANT_FORMS.has(k)) VARIANT_FORMS.set(k, { canon, form });
  }
}
const VARIANT_RE = new RegExp(`(?<![\\p{L}\\p{N}'])(?:${[...VARIANT_FORMS.keys()].sort((a, b) => b.length - a.length)
  .map((f) => f.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&').replace(/ /g, '\\s+')).join('|')})(?![\\p{L}\\p{N}'])`, 'gu');

/**
 * G9: the folded form `k` of the family `canon` ends a longer form of it whose head `before` ends with. G9 review: the
 * head may be followed by clitics (« il me faut », « il n'en faut ») — src/post/idiolect.js longerHeadRe, the idiolect's rule.
 * @param {string} k @param {string} canon @param {string} before
 */
function heldByLonger(k, canon, before) {
  const b = before.replace(/\s+/g, ' ');
  for (const f of [canon, ...(LEXICONS.variants.variants[canon] ?? [])]) {
    const g = foldText(f).replace(/\s+/g, ' ').trim();
    if (g.length > k.length && g.endsWith(` ${k}`) && longerHeadRe(g.slice(0, g.length - k.length)).test(b)) return true;
  }
  return false;
}

/**
 * Canonical form → spelling of each variant occurrence (one-letter forms like "c" only before a word, as in
 * idiolect.applyVariants).
 * @param {string} folded
 * @returns {[string, string][]}
 */
function variantHits(folded) {
  /** @type {[string, string][]} */
  const out = [];
  for (const m of folded.matchAll(VARIANT_RE)) {
    const k = m[0].replace(/\s+/g, ' ');
    if (k.length === 1 && !/^\s+\p{L}/u.test(folded.slice((m.index ?? 0) + 1))) continue;
    const v = VARIANT_FORMS.get(k);
    // G9: a short form that ends a longer form of its family, with the rest of it in front ("s'il faut": the "il" elided
    // onto "s'"), is that longer form: not a variant (the idiolect leaves it as written, post/idiolect.js heldByLongerForm)
    if (v && heldByLonger(k, v.canon, folded.slice(0, m.index ?? 0))) continue;
    if (v) out.push([v.canon, v.form]);
  }
  return out;
}

// ───────────────────────────── per message ─────────────────────────────

/**
 * @typedef {object} MessageStyle
 * @property {number} words  post/text countWords of the text
 * @property {number} chars
 * @property {boolean|null} lowerStart  null when the text does not start with a letter
 * @property {boolean} allCaps  ≥ 4 letters, all capitals
 * @property {boolean|null} endPeriod  null when the end is neither a letter/digit nor a single "."
 * @property {boolean} endQ  ends with "?"
 * @property {boolean|null} spaceBeforeQ  null unless endQ
 * @property {boolean} multiExcl
 * @property {boolean} ellipsis
 * @property {boolean|null} curly  null without apostrophe
 * @property {number} accentKept
 * @property {number} accentOmitted
 * @property {number} negKept
 * @property {number} negDropped
 * @property {[string, string][]} variants
 * @property {string[]} laughs  as written
 * @property {string[]} emojis  keys (unicode or ":name:")
 * @property {boolean} swear
 * @property {boolean} english
 * @property {boolean} selfCorrection
 * @property {{ word: string|null, bigram: string|null }} opener  G10: the message's opener keys (src/post/tics.js openerKeys)
 * @property {{ period: boolean, comma: boolean, upper: boolean|null }|null} join  G10: in a message of ≥ JOIN_MIN_WORDS
 *   words, a sentence mark inside (« . », « ! », « ? », « … » then a letter), a comma inside, and whether the letter after
 *   the first such mark is a capital (null without one); null for a shorter message
 */

/** G10: the words a message needs to hold two sentences (stats.joins). */
const JOIN_MIN_WORDS = 6;

/**
 * @param {string} content text without media placeholders (core/scene.analyzeTurn(turn).content)
 * @returns {MessageStyle}
 */
function messageStyle(content) {
  const text = content.trim();
  const folded = foldText(text);
  const letters = text.replace(/[^\p{L}]/gu, '');
  const first = /^\p{L}/u.test(text) ? text[0] : null;
  const endQ = /\?\s*$/.test(text);
  const endsWord = /[\p{L}\p{N}]$/u.test(text);
  const endsPeriod = /(?<![.…])\.$/.test(text);
  let accentKept = 0;
  let accentOmitted = 0;
  for (const w of text.toLowerCase().match(/[\p{L}]+(?:-[\p{L}]+)?/gu) ?? []) {
    if (ACCENTED.has(w)) accentKept++;
    else if (UNACCENTED.has(w)) accentOmitted++;
  }
  let negKept = 0;
  let negDropped = 0;
  for (const m of folded.matchAll(NEGATION_RE)) {
    if (m[1]) negKept++;
    else negDropped++;
  }
  const words = folded.match(/[\p{L}']+/gu) ?? [];
  const eng = words.filter((w) => ENGLISH.has(w));
  const strongEng = eng.filter((w) => !ENGLISH_WEAK.has(w));
  const nWords = countWords(text);
  const inner = nWords >= JOIN_MIN_WORDS ? /[\p{L}\p{N})][.!?…]+\s+(\p{L})/u.exec(text) : null;
  return {
    opener: openerKeys(text),
    join: nWords >= JOIN_MIN_WORDS ? {
      period: inner !== null,
      comma: /\p{L},\s+\p{L}/u.test(text),
      upper: inner ? inner[1] === inner[1].toUpperCase() && inner[1] !== inner[1].toLowerCase() : null,
    } : null,
    words: nWords,
    chars: text.length,
    lowerStart: first === null || first.toLowerCase() === first.toUpperCase() ? null : first === first.toLowerCase(),
    allCaps: letters.length >= 4 && letters === letters.toUpperCase() && letters !== letters.toLowerCase(),
    endPeriod: endsWord || endsPeriod ? endsPeriod : null,
    endQ,
    spaceBeforeQ: endQ ? /\s\?+\s*$/.test(text) : null,
    multiExcl: /!{2,}/.test(text),
    ellipsis: /\.{3}|…/.test(text),
    curly: /['’]/.test(text) ? text.includes('’') : null,
    accentKept,
    accentOmitted,
    negKept,
    negDropped,
    variants: variantHits(folded),
    laughs: [...text.matchAll(laughRe(true))].map((m) => m[0]),
    emojis: emojiTokens(text).map((e) => e.key),
    swear: SWEAR_RE.test(folded),
    english: strongEng.length >= 1 && eng.length >= 2 && eng.length / Math.max(1, words.length) >= 0.3,
    selfCorrection: /^\*\S{2,}/u.test(text) && words.length <= 3,
  };
}

module.exports = { messageStyle, variantHits, ACCENT_WORDS, VARIANT_FORMS, JOIN_MIN_WORDS };

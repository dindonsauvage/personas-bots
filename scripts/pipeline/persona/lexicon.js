'use strict';
/**
 * Step 06 helpers (SPEC §20 Lexicon, §21 step 06): distinctive terms (Fightin' Words), tics, raw variant counts.
 * Pure functions over token counts; the step file does the I/O.
 *
 * - Terms: log-odds ratio with an informative Dirichlet prior (Monroe, Colaresi & Quinn 2008), person vs the rest of
 *   the server, z-scored. Terms are the folded tokens core/features.js reads for its `topic` feature (core/scene
 *   `analyzeTurn` tokens without punctuation: words and emojis, plus bigrams of consecutive tokens), so a lexicon term
 *   is matched live exactly as it was counted.
 * - Tics (§20: z > 4, ≥ 20 occurrences): word unigrams / bigrams among those terms that are not laughs, lexical
 *   variants (core/lexicons/variants.json has its own resampling), names, stopwords or numbers, used across many
 *   conversations and months, and mostly at the start or the end of a message (a verbal tic, not a topic word).
 *   `id` is the person's most frequent SURFACE spelling (lowercased, accents kept): the style card prints it
 *   (« id »). `regex` matches every spelling seen (case-insensitive, compiled by post/repetition.js with flags "gi",
 *   so no \p{…}: the word boundary is an explicit Latin-letter class).
 * - Variants: raw per-canonical counts, the canonical form's own share included (the shrunk distribution used by the
 *   idiolect lives in stats/<personId>.json, step 05).
 */
const { foldText } = require('../../../src/core/normalize');
const { ticText } = require('../../../src/post/text');

/** Prior sample size α0 of the informative Dirichlet prior (α_w = α0 · server share of w). */
const ALPHA0 = 1000;
const TERMS_MAX = 300;
const TERM_MIN_OWN = 5;
/**
 * Tic rule (calibrated on the real corpus, counts only): interjections and discourse markers open the message
 * (« euh … », « bah … », « wtf … ») or are the whole message; topic words (games, places, time words) sit inside or
 * at the end. minMonthsShare: the term must recur over that share of the person's active months (≥ minMonths).
 */
const TIC = Object.freeze({
  zMin: 4, minCount: 20, minConvs: 10, minMonths: 6, minMonthsShare: 0.15, minStartShare: 0.4, minAloneShare: 0.3,
  max: 10, maxForms: 8, minFormCount: 2,
});
/** Spam-like message (one token repeated, or a wall of text): kept out of the LMs, lexicons and units. */
const DEGENERATE = Object.freeze({ maxChars: 1500, minTokens: 30, minDistinctShare: 0.3 });

/** Word characters of a tic regex boundary (non-unicode regex: Latin letters, digits, Latin-1 and Latin Extended-A/B). */
const WORD_CLASS = 'A-Za-z0-9\\u00C0-\\u024F';
/** Surface word tokens, the same shape as core/scene's word tokens (inner apostrophes and hyphens join). */
const SURFACE_WORD_RE = /[\p{L}\p{N}]+(?:['-][\p{L}\p{N}]+)*'?/gu;

/**
 * French function words (folded) that are never tics, however over-used: articles, pronouns, prepositions,
 * auxiliaries and other grammatical words.
 */
const STOPWORDS = new Set(`
le la les l' l un une des de du d' d et ou mais donc or ni car que qu' qu qui quoi dont ou a au aux en dans par pour sur
sous avec sans chez vers entre comme si ne n' n pas plus moins tres je j' j tu t' t il elle on nous vous ils elles me m'
m te se s' s moi toi lui leur leurs eux ce c' c ca cela ceci ces cet cette mon ma mes ton ta tes son sa ses notre nos
votre vos y est es suis sont sommes etes etait etais etaient ete etre ai as avons avez ont avait avais avaient avoir eu
fait fais faire va vas vais vont aller peut peux veux veut dit dire tout tous toute toutes rien meme aussi alors quand
the a to of and is it i you in
`.trim().split(/\s+/));

/**
 * @param {number} own   occurrences of the term for the person
 * @param {number} all   occurrences on the whole server (person included)
 * @param {number} nOwn  person's token total (same token space)
 * @param {number} nAll  server's token total
 * @param {number} [alpha0]
 * @returns {number} z-score of the log-odds ratio, person vs the rest of the server
 */
function logOddsZ(own, all, nOwn, nAll, alpha0 = ALPHA0) {
  const eps = 1e-9;
  const a = alpha0 * (nAll > 0 ? all / nAll : 0) + eps;
  const rest = Math.max(0, all - own);
  const nRest = Math.max(0, nAll - nOwn);
  const d = Math.log((own + a) / Math.max(eps, nOwn + alpha0 - own - a))
    - Math.log((rest + a) / Math.max(eps, nRest + alpha0 - rest - a));
  const v = 1 / (own + a) + 1 / (rest + a);
  return d / Math.sqrt(v);
}

/**
 * Fightin' Words over one token space.
 * @param {Map<string, number>} own
 * @param {Map<string, number>} all
 * @param {{ alpha0?: number, minOwn?: number }} [o]
 * @returns {{ t: string, z: number, n: number }[]} every term with ≥ minOwn occurrences, by z descending
 */
function fightinWords(own, all, o = {}) {
  const minOwn = o.minOwn ?? TERM_MIN_OWN;
  let nOwn = 0;
  for (const v of own.values()) nOwn += v;
  let nAll = 0;
  for (const v of all.values()) nAll += v;
  /** @type {{ t: string, z: number, n: number }[]} */
  const out = [];
  for (const [t, n] of own) {
    if (n < minOwn) continue;
    out.push({ t, z: logOddsZ(n, Math.max(n, all.get(t) ?? n), nOwn, Math.max(nAll, nOwn), o.alpha0), n });
  }
  return out.sort((a, b) => b.z - a.z || (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
}

/**
 * Terms of one message, the way core/features.js burstTerms reads them: non-punctuation tokens (words, emojis) and
 * bigrams of consecutive ones (punctuation skipped).
 * @param {readonly { t: string, k: string }[]} tokens core/scene analyzeTurn(turn).tokens
 * @returns {{ uni: string[], bi: string[] }}
 */
function messageTerms(tokens) {
  const toks = tokens.filter((t) => t.k !== 'punct');
  /** @type {string[]} */
  const bi = [];
  for (let i = 1; i < toks.length; i++) bi.push(`${toks[i - 1].t} ${toks[i].t}`);
  return { uni: toks.map((t) => t.t), bi };
}

/** @param {Map<string, number>} m @param {string} k @param {number} [by] */
function inc(m, k, by = 1) {
  m.set(k, (m.get(k) ?? 0) + by);
}

/**
 * Surface word tokens of a text: lowercased, NFC, curly apostrophes straightened, each with its folded key.
 * @param {string} text
 * @returns {{ s: string, k: string }[]}
 */
function surfaceWords(text) {
  const t = String(text ?? '').normalize('NFC').replace(/[’‘ʼ`´]/g, "'").toLowerCase();
  return [...t.matchAll(SURFACE_WORD_RE)].map((m) => ({ s: m[0], k: foldText(m[0]) }));
}

/** @param {string} s */
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * Regex of a tic over its surface spellings (unigram "frr", bigram "de ouf" → any non-word separator between the
 * words). Compiled by post/repetition.js with flags "gi" (no `u`): plain classes only.
 * @param {readonly string[]} forms lowercased surface spellings
 */
function ticRegex(forms) {
  const alts = [...new Set(forms.filter(Boolean))]
    .sort((a, b) => b.length - a.length || (a < b ? -1 : 1))
    .map((f) => f.split(' ').map((w) => escapeRe(w).replace(/'/g, "['\\u2019]")).join(`[^${WORD_CLASS}]+`));
  return `(?<![${WORD_CLASS}'\\u2019])(?:${alts.join('|')})(?![${WORD_CLASS}'\\u2019])`;
}

/**
 * Per-candidate evidence gathered over the person's messages (second pass of step 06).
 * @typedef {object} TicEvidence
 * @property {number} n  occurrences
 * @property {Set<string>} convs
 * @property {Set<string>} months
 * @property {number} edge  occurrences at the first or last word of the message
 * @property {number} start  occurrences at the first word
 * @property {number} alone  messages made of the term alone
 * @property {Map<string, number>} forms  surface spelling → occurrences
 */

/**
 * Accumulates tic evidence for candidate keys (folded unigrams or bigrams) over one message.
 * @param {Map<string, TicEvidence>} acc  key → evidence (only the candidate keys are present)
 * @param {string} text  message text without mentions, links or custom emojis (core/scene `nameText`)
 * @param {{ conv: string, month: string }} where
 */
function addTicEvidence(acc, text, where) {
  const words = surfaceWords(text);
  const last = words.length - 1;
  /** @param {string} key @param {string} form @param {number} first index of its first word @param {number} end index of its last word */
  const hit = (key, form, first, end) => {
    const e = acc.get(key);
    if (!e) return;
    e.n++;
    e.convs.add(where.conv);
    e.months.add(where.month);
    if (first === 0 || end === last) e.edge++;
    if (first === 0) e.start++;
    if (first === 0 && end === last) e.alone++;
    inc(e.forms, form);
  };
  words.forEach((w, i) => {
    hit(w.k, w.s, i, i);
    if (i > 0) hit(`${words[i - 1].k} ${w.k}`, `${words[i - 1].s} ${w.s}`, i - 1, i);
  });
}

/** @returns {TicEvidence} */
function newEvidence() {
  return { n: 0, convs: new Set(), months: new Set(), edge: 0, start: 0, alone: 0, forms: new Map() };
}

/**
 * Is a folded term eligible as a tic at all (before the evidence)?
 * @param {string} t folded unigram or bigram
 * @param {{ isLaugh: (tok: string) => boolean, excluded: ReadonlySet<string> }} o
 *   excluded: folded names, aliases and variant forms
 */
function ticEligible(t, o) {
  const words = t.split(' ');
  if (words.length > 2) return false;
  if (words.some((w) => !/^[\p{L}][\p{L}\p{N}'-]*$/u.test(w))) return false; // words only: no emoji, no number
  if (words.some((w) => o.isLaugh(w) || o.excluded.has(w))) return false;
  if (o.excluded.has(t)) return false;
  if (words.every((w) => STOPWORDS.has(w))) return false;
  if (words.length === 1 && (STOPWORDS.has(t) || t.replace(/'/g, '').length < 2)) return false;
  return true;
}

/**
 * Picks the tics among the scored candidates with their evidence.
 * @param {{ t: string, z: number }[]} candidates  eligible terms with z > zMin, by z descending
 * @param {Map<string, TicEvidence>} evidence
 * @param {{ activeMonths?: number }} [o]  months in which the person wrote (for minMonthsShare)
 * @returns {{ key: string, id: string, regex: string, z: number }[]}
 */
function pickTics(candidates, evidence, o = {}) {
  /** @type {{ key: string, id: string, regex: string, z: number }[]} */
  const out = [];
  const chosen = new Set();
  const minMonths = Math.max(TIC.minMonths, Math.ceil(TIC.minMonthsShare * (o.activeMonths ?? 0)));
  for (const c of candidates) {
    if (out.length >= TIC.max) break;
    const e = evidence.get(c.t);
    if (!e || e.n < TIC.minCount || e.convs.size < TIC.minConvs || e.months.size < minMonths) continue;
    if (e.start / e.n < TIC.minStartShare && e.alone / e.n < TIC.minAloneShare) continue;
    // a bigram made of an already chosen unigram tic adds nothing
    if (c.t.includes(' ') && c.t.split(' ').some((w) => chosen.has(w))) continue;
    const forms = [...e.forms].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    const kept = forms.filter(([, n]) => n >= TIC.minFormCount).slice(0, TIC.maxForms).map(([f]) => f);
    const spellings = kept.length ? kept : [forms[0][0]];
    out.push({ key: c.t, id: forms[0][0], regex: ticRegex(spellings), z: c.z });
    chosen.add(c.t);
  }
  return out;
}

/**
 * Messages whose text contains the tic (the rate post/repetition.js compares outputs against).
 * @param {string} regex
 * @param {readonly string[]} texts
 */
function ticRate(regex, texts) {
  if (texts.length === 0) return 0;
  const re = new RegExp(regex, 'i');
  let n = 0;
  // G9 (G9 diag P2 §2): on the text with its custom emotes masked (src/post/text.js ticText), as the post pipeline
  // tests it — a tic « aaah » no longer counts the emote `:OUAAAAH:` among its uses
  for (const t of texts) if (re.test(ticText(regex, t))) n++;
  return n / texts.length;
}

/**
 * Spam-like text: a wall of text, or ≥ 30 tokens of which fewer than 30 % are distinct ("lol lol lol …").
 * @param {string} text
 * @param {readonly { t: string }[]} [tokens] its tokens when already computed (any tokenizer)
 */
function isDegenerate(text, tokens) {
  if (text.length > DEGENERATE.maxChars) return true;
  const toks = tokens ? tokens.map((t) => t.t) : text.split(/\s+/).filter(Boolean);
  if (toks.length < DEGENERATE.minTokens) return false;
  return new Set(toks).size / toks.length < DEGENERATE.minDistinctShare;
}

/**
 * Raw variant shares per canonical form (the canonical form's own occurrences included).
 * @param {Map<string, Map<string, number>>} counts canonical → spelling → occurrences
 * @param {number} [minN]
 * @returns {{ variants: Record<string, Record<string, number>>, variantN: Record<string, number> }}
 */
function variantShares(counts, minN = 5) {
  /** @type {Record<string, Record<string, number>>} */
  const variants = {};
  /** @type {Record<string, number>} */
  const variantN = {};
  for (const canon of [...counts.keys()].sort()) {
    const forms = /** @type {Map<string, number>} */ (counts.get(canon));
    let n = 0;
    for (const v of forms.values()) n += v;
    if (n < minN) continue;
    variantN[canon] = n;
    variants[canon] = Object.fromEntries([...forms].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .map(([f, k]) => [f, Math.round((k / n) * 1e4) / 1e4]));
  }
  return { variants, variantN };
}

module.exports = {
  ALPHA0, TERMS_MAX, TERM_MIN_OWN, TIC, DEGENERATE, STOPWORDS, WORD_CLASS,
  logOddsZ, fightinWords, messageTerms, inc, surfaceWords, ticRegex, addTicEvidence, newEvidence, ticEligible, pickTics,
  ticRate, isDegenerate, variantShares,
};

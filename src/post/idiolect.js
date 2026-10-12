'use strict';
/**
 * Step 4 (SPEC §14): idiolect — stateless resampling of every line to the person's measured rates.
 * Executed per line in this order (word-level rewrites first, so casing and punctuation see the final words):
 * negation `ne` → lexical variants → accents → laughs → emojis → first-char casing → final `.` / `?` → apostrophes.
 * Every draw goes through `rng.fork(…)`, so the result depends only on (rng seed, line, occurrence).
 * GIF slot lines pass through untouched.
 */

/** @typedef {import('../types').PersonStats} PersonStats */
/** @typedef {import('../types').Lexicon} Lexicon */
/** @typedef {import('../types').Rng} Rng */

const { isGifSlot, escapeRe, drawWeighted, emojiTokenRe, emojiKey, tidy } = require('./text');

const SHORTCODE_NAME_RE = /^:([A-Za-z0-9_]{2,32}):$/;

/** Minimal personal probability for a variant / emoji to be produced. */
const VARIANT_MIN_P = 0.03;
const EMOJI_MIN_P = 0.01;
const ACCENT_MIN_RATE = 0.4;

const NEG_WORD_RE = /^(?:pas|plus|jamais|rien|personne|gu[eè]re|aucune?)$/iu;
/** @type {Record<string, string>} */
const ELISION = { je: "j'", ce: "c'", me: "m'", te: "t'", se: "s'", que: "qu'" };

/** High-frequency words whose accents are commonly dropped in chat. */
const ACCENT_WORDS = [
  'ça', 'déjà', 'là', 'où', 'à', 'été', 'très', 'même', 'après', 'être', 'frère', 'problème', 'génial', 'voilà',
  'vérité', 'première', 'écoute', 'école', 'énorme', 'évidemment', 'mère', 'père', 'fête', 'tête', 'arrête',
  'bientôt', 'plutôt', 'sûr', 'sûrement', 'français', 'reçu', 'peut-être', 'complètement', 'réel', 'réellement',
];
const ACCENT_RE = new RegExp(`(?<![\\p{L}\\p{N}])(?:${ACCENT_WORDS.map(escapeRe).join('|')})(?![\\p{L}\\p{N}])`, 'giu');

/**
 * Laugh words: haha, ahah, mdr, ptdr, lol, xd, hihi, jpp. G8 repair 2 (DEV replay: « sans jouer à LoL ? » became « sans
 * jouer à mdr », the laugh spelling of the person put in place of the game): « LoL » written so (L, o, L) is the game,
 * never a laugh.
 */
const LAUGH_SRC = '(?<![\\p{L}\\p{N}])(?!(?-i:LoL)(?![\\p{L}\\p{N}]))(?:p?tdr+|mdr+|l+o+l+|x+d+|(?:a?h)?(?:ha){2,}h?|(?:ah){2,}h?|hi(?:hi)+|jpp)(?![\\p{L}\\p{N}])';
/** A run of laughing emojis counts as one laugh. */
const LAUGH_EMOJI_SRC = '(?:😂|🤣)+';

/**
 * @param {boolean} [withEmoji] also match 😂 / 🤣 runs
 * @returns {RegExp}
 */
const laughRe = (withEmoji = true) => new RegExp(withEmoji ? `${LAUGH_SRC}|${LAUGH_EMOJI_SRC}` : LAUGH_SRC, 'giu');

/**
 * The laughing emojis are laughs only for a person whose measured laugh forms include an emoji; otherwise the
 * emoji step handles them (mapped onto the person's own emoji).
 * @param {Record<string, number>} forms
 */
const laughReFor = (forms) => laughRe(Object.keys(forms ?? {}).some((f) => /\p{Extended_Pictographic}/u.test(f)));

/** Emojis that can stand in for one another (first match wins), e.g. 😂 → the person's own laugh emoji. */
const EMOJI_GROUPS = [
  ['😂', '🤣', '😹', '😆', '😅', '💀', '😭'],
  ['😢', '😥', '😞', '😔', '🥲', '☹', '🙁'],
  ['❤', '😍', '🥰', '💕', '💖', '😘', '♥'],
  ['👍', '👌', '✅', '👏', '🙏'],
  ['🤔', '🧐'],
  ['😡', '😠', '🤬', '💢'],
  ['😮', '😲', '😱', '🤯', '😳'],
  ['🔥', '💯'],
  ['🙄', '😒', '😑', '😐'],
].map((g) => g.map(emojiKey));

/**
 * @typedef {object} IdiolectOptions
 * @property {boolean} [banter]  ALLCAPS / elongated laugh forms are allowed only in banter
 * @property {Record<string, string>} [inlineEmojiMap]  standard shortcode → unicode (GlobalStats.inlineEmojiMap)
 */

/**
 * @param {string[]} lines
 * @param {PersonStats} stats
 * @param {Lexicon|null|undefined} _lexicon  reserved (§4 signature); tic quotas live in repetition.js
 * @param {Rng} rng
 * @param {IdiolectOptions} [opts]
 * @returns {string[]}
 */
function idiolect(lines, stats, _lexicon, rng, opts = {}) {
  const variants = variantMatcher(stats.variants);
  return lines.flatMap((line, i) => {
    if (isGifSlot(line)) return [line];
    const r = rng.fork('line', i);
    let l = dropNegation(line, stats.negationNeKeep, r.fork('ne'));
    if (variants) l = applyVariants(l, variants, stats.variants, r.fork('variants'));
    if (stats.accentOmission >= ACCENT_MIN_RATE) l = omitAccents(l, stats.accentOmission, r.fork('accents'));
    l = resampleLaughs(l, stats.laughs.forms, Boolean(opts.banter), r.fork('laughs'));
    l = resampleEmojis(l, stats.emoji, opts.inlineEmojiMap ?? {});
    l = tidy(l);
    if (!l) return [];
    l = resampleCasing(l, stats.casing.lowerStart, r.fork('case').u());
    l = resampleEndPunct(l, stats.punct, r.fork('punct'));
    l = setApostrophes(l, r.fork('apostrophe').u() < stats.punct.curlyApostrophe);
    return [l];
  });
}

// ───────────────────────────── negation ─────────────────────────────

/**
 * Drops `ne` / `n'` of a negation (`ne … pas/plus/jamais/rien/personne`) w.p. 1 − keep, with elision:
 * `je n'ai pas` → `j'ai pas`, `ce n'est pas` → `c'est pas`, `il n'y a pas` → `il y a pas`.
 * @param {string} line
 * @param {number} keep
 * @param {Rng} rng
 */
function dropNegation(line, keep, rng) {
  const re = /(?<![\p{L}\p{N}'’])(?:(je|ce|me|te|se|que)\s+)?(ne\s+|n['’])(?=([\p{L}\p{N}'’-]+(?:\s+[\p{L}\p{N}'’-]+){0,3}))/giu;
  let k = 0;
  return line.replace(re, (m, /** @type {string|undefined} */ pron, /** @type {string} */ neTok, /** @type {string} */ following) => {
    const isNegation = following.split(/\s+/).some((t) => NEG_WORD_RE.test(t.replace(/[^\p{L}]+$/u, '')));
    if (!isNegation || rng.fork(k++).u() < keep) return m;
    if (!pron) return '';
    if (!/^n['’]/i.test(neTok)) return `${pron} `;
    const elided = ELISION[pron.toLowerCase()] ?? `${pron} `;
    return pron[0] === pron[0].toUpperCase() ? elided[0].toUpperCase() + elided.slice(1) : elided;
  });
}

// ───────────────────────────── lexical variants ─────────────────────────────

/** @param {string} s */
const normApos = (s) => s.toLowerCase().replace(/’/g, "'").replace(/\s+/g, ' ');

/**
 * @param {Record<string, Record<string, number>>} variants
 * @returns {{ re: RegExp, formToCanon: Map<string, string> }|null}
 */
function variantMatcher(variants) {
  /** @type {Map<string, string>} */
  const formToCanon = new Map();
  for (const [canon, dist] of Object.entries(variants ?? {})) {
    for (const f of [canon, ...Object.keys(dist)]) {
      const key = normApos(f);
      if (key.trim() && !formToCanon.has(key)) formToCanon.set(key, canon);
    }
  }
  if (formToCanon.size === 0) return null;
  const src = [...formToCanon.keys()]
    .sort((a, b) => b.length - a.length)
    .map((f) => escapeRe(f).replace(/'/g, "['’]").replace(/ /g, '\\s+'))
    .join('|');
  return { re: new RegExp(`(?<![\\p{L}\\p{N}'’])(?:${src})(?![\\p{L}\\p{N}'’])`, 'giu'), formToCanon };
}

/**
 * Every occurrence of a variant family is redrawn from the person's distribution, restricted to the forms the
 * person actually uses (p ≥ 0.03), so a form the person almost never writes never survives.
 * @param {string} line
 * @param {{ re: RegExp, formToCanon: Map<string, string> }} matcher
 * @param {Record<string, Record<string, number>>} variants
 * @param {Rng} rng
 */
function applyVariants(line, matcher, variants, rng) {
  let k = 0;
  return line.replace(matcher.re, (m, /** @type {number} */ offset, /** @type {string} */ whole) => {
    // A one-letter form ("c" for "c'est") only counts in lowercase and before a word: not "plan C", not "le c."
    if (m.length === 1 && (m !== m.toLowerCase() || !/^\s+\p{L}/u.test(whole.slice(offset + 1)))) return m;
    const canon = matcher.formToCanon.get(normApos(m));
    const dist = canon === undefined ? {} : variants[canon];
    /** @type {Record<string, number>} */
    const usable = Object.fromEntries(Object.entries(dist).filter(([, p]) => p >= VARIANT_MIN_P));
    const v = drawWeighted(usable, rng.fork(k++).u());
    return v === null ? m : matchCase(m, v);
  });
}

/**
 * @param {string} src
 * @param {string} repl
 */
function matchCase(src, repl) {
  const letters = src.replace(/[^\p{L}]/gu, '');
  if (letters.length >= 2 && letters === letters.toUpperCase() && letters !== letters.toLowerCase()) return repl.toUpperCase();
  const first = letters[0];
  if (first && first === first.toUpperCase() && first !== first.toLowerCase()) return repl[0].toUpperCase() + repl.slice(1);
  return repl;
}

// ───────────────────────────── accents, laughs, emojis ─────────────────────────────

/**
 * @param {string} line
 * @param {number} rate
 * @param {Rng} rng
 */
function omitAccents(line, rate, rng) {
  let k = 0;
  return line.replace(ACCENT_RE, (m) => (rng.fork(k++).u() < rate ? m.normalize('NFD').replace(/\p{M}+/gu, '') : m));
}

/** @param {string} form */
const isLoudForm = (form) => {
  const letters = form.replace(/[^\p{L}]/gu, '');
  const allCaps = letters.length >= 2 && letters === letters.toUpperCase() && letters !== letters.toLowerCase();
  return allCaps || /(\p{L})\1{2,}/iu.test(form);
};

/**
 * G8 B: a loud form (ALLCAPS, elongated) that is a habit of the person — at least this share of their laughs — is not
 * an emphasis: allowed outside banter too (TRAIN: one person laughs "XD" in 55 % of their laughs, another "Mdrrr" in
 * 25 %; calm-only, their bots laughed with their rarer forms, and the attribution model missed the person's laugh).
 */
const LOUD_HABIT_SHARE = 0.2;

/**
 * The calm laugh forms of a distribution (outside banter): not loud, or loud as a habit (LOUD_HABIT_SHARE).
 * @param {Record<string, number>} all  form → share (> 0)
 * @returns {Record<string, number>}
 */
function calmForms(all) {
  const total = Object.values(all).reduce((s, p) => s + p, 0) || 1;
  return Object.fromEntries(Object.entries(all).filter(([f, p]) => !isLoudForm(f) || p / total >= LOUD_HABIT_SHARE));
}

/**
 * @param {string} line
 * @param {Record<string, number>} forms
 * @param {boolean} banter
 * @param {Rng} rng
 */
function resampleLaughs(line, forms, banter, rng) {
  const all = Object.fromEntries(Object.entries(forms ?? {}).filter(([, p]) => p > 0));
  if (Object.keys(all).length === 0) return line;
  const calm = calmForms(all);
  const dist = banter || Object.keys(calm).length === 0 ? all : calm;
  let k = 0;
  return line.replace(laughReFor(forms), (m, /** @type {number} */ offset, /** @type {string} */ whole) => {
    const form = drawWeighted(dist, rng.fork(k++).u()) ?? m;
    // An emoji laugh glued to a word ("drôle😂") becomes a separate word ("drôle mdr").
    const before = offset > 0 && /[\p{L}\p{N}]/u.test(whole[offset - 1]) && /^[\p{L}\p{N}]/u.test(form) ? ' ' : '';
    const next = whole.slice(offset + m.length, offset + m.length + 2);
    const after = /^[\p{L}\p{N}]/u.test(next) && /[\p{L}\p{N}]$/u.test(form) ? ' ' : '';
    return before + form + after;
  });
}

/**
 * Drops the emojis the person never uses, maps close ones onto the person's own (😂 → their laugh emoji) and caps
 * the count per message at max(1, ⌈p95PerMsg⌉) (0 when the person has no repertoire).
 * @param {string} line
 * @param {PersonStats['emoji']} emoji
 * @param {Record<string, string>} inlineEmojiMap
 */
function resampleEmojis(line, emoji, inlineEmojiMap) {
  /** @type {Map<string, { key: string, p: number }>} */
  const rep = new Map();
  for (const e of emoji.repertoire) if (e.p >= EMOJI_MIN_P) rep.set(emojiKey(e.key), e);
  const cap = rep.size === 0 || emoji.rate <= 0 ? 0 : Math.max(1, Math.ceil(emoji.p95PerMsg));
  let count = 0;
  return line.replace(emojiTokenRe(), (m) => {
    let key = emojiKey(m);
    let raw = m;
    // A standard shortcode the person does not use as a custom emoji (`:joy:`) is its unicode emoji.
    if (SHORTCODE_NAME_RE.test(key) && !rep.has(key) && inlineEmojiMap[key]) {
      raw = inlineEmojiMap[key];
      key = emojiKey(raw);
    }
    const isCustom = SHORTCODE_NAME_RE.test(key);
    const out = rep.has(key) ? (isCustom ? key : raw) : closestEmoji(key, rep);
    if (!out || count >= cap) return '';
    count++;
    return out;
  });
}

/**
 * @param {string} key
 * @param {Map<string, { key: string, p: number }>} rep
 * @returns {string|null}
 */
function closestEmoji(key, rep) {
  const group = EMOJI_GROUPS.find((g) => g.includes(key));
  if (!group) return null;
  const best = group.map((k) => rep.get(k)).filter((e) => e !== undefined).sort((a, b) => b.p - a.p)[0];
  return best ? best.key : null;
}

// ───────────────────────────── casing and punctuation ─────────────────────────────

/**
 * Lowercase the first letter w.p. lowerStart, else capitalize it. Lines starting with something other than a
 * letter (emoji, mention, digit…), a URL or an ALLCAPS word are left alone.
 * @param {string} line
 * @param {number} lowerStart
 * @param {number} u
 */
function resampleCasing(line, lowerStart, u) {
  if (/^(?:https?:\/\/|www\.)/i.test(line)) return line;
  const word = /^\p{L}[\p{L}\p{N}'’-]*/u.exec(line)?.[0];
  if (!word) return line;
  const letters = word.replace(/[^\p{L}]/gu, '');
  if (letters.length >= 2 && letters === letters.toUpperCase()) return line;
  const first = line[0];
  return (u < lowerStart ? first.toLowerCase() : first.toUpperCase()) + line.slice(1);
}

/**
 * - a final `?` is kept w.p. endQuestionGivenQ, written ` ?` w.p. spaceBeforeQ; G8 B: a final `!` gets a space before it
 *   w.p. spaceBeforeQ too;
 * - a final single `.` is kept w.p. endPeriod; a line ending in a letter/digit (not a laugh nor a URL, which a
 *   period would break) gets one w.p. endPeriod.
 * @param {string} line
 * @param {PersonStats['punct']} punct
 * @param {Rng} rng
 */
function resampleEndPunct(line, punct, rng) {
  const q = /\s*(\?+)$/.exec(line);
  if (q) {
    const body = line.slice(0, q.index);
    if (!body.trim()) return line;
    if (rng.fork('q').u() >= punct.endQuestionGivenQ) return body.trimEnd();
    // G8 review: "!?" stays glued (the space goes before a run of marks, never inside it: "quoi! ?")
    if (/[!.…]$/.test(body)) return line;
    return body + (rng.fork('qspace').u() < punct.spaceBeforeQ ? ' ' : '') + q[1];
  }
  // G8 B: a final "!" gets the space the person puts before a "?" (French typing: TRAIN, the share of "!" with a space
  // before it follows the "?" one within a few points for 9 persons of 11 — 0.98 / 0.99, 0.09 / 0.09…); G8 review: a
  // "!" after another mark ("?!", "…!") is left as written ("quoi ? !" is nobody's typing)
  const e = /\s*(!+)$/.exec(line);
  if (e) {
    const body = line.slice(0, e.index);
    if (!body.trim() || /[?.…]\s*$/.test(body)) return line;
    return body.trimEnd() + (rng.fork('espace').u() < punct.spaceBeforeQ ? ' ' : '') + e[1];
  }
  const keep = rng.fork('period').u() < punct.endPeriod;
  if (/(?<![.…])\.$/.test(line)) return keep || line.length === 1 ? line : line.slice(0, -1).trimEnd();
  if (keep && /[\p{L}\p{N}]$/u.test(line) && !endsWithLaughOrUrl(line)) return `${line}.`;
  return line;
}

/** @param {string} line */
function endsWithLaughOrUrl(line) {
  const last = line.split(/\s+/).pop() ?? '';
  return /^(?:https?:\/\/|www\.)/i.test(last) || new RegExp(`^(?:${LAUGH_SRC})$`, 'iu').test(last);
}

/**
 * @param {string} line
 * @param {boolean} curly
 */
function setApostrophes(line, curly) {
  const a = curly ? '’' : "'";
  return line
    .split(/(\s+)/)
    .map((t) => (/:\/\//.test(t) ? t : t.replace(/['’]/g, a)))
    .join('');
}

module.exports = {
  idiolect,
  dropNegation,
  applyVariants,
  variantMatcher,
  omitAccents,
  resampleLaughs,
  resampleEmojis,
  resampleCasing,
  resampleEndPunct,
  setApostrophes,
  LAUGH_SRC,
  LAUGH_EMOJI_SRC,
  laughRe,
  laughReFor,
  isLoudForm,
  calmForms,
  EMOJI_MIN_P,
  LOUD_HABIT_SHARE,
};

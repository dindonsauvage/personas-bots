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
 * @property {number|null} [qGivenInterrog]  G9: the person's P(« ? » | a message opening on an interrogative word)
 *   (questionRates): such a line without one gets it at that rate (resampleEndPunct)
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
    l = resampleEndPunct(l, stats.punct, r.fork('punct'), opts.qGivenInterrog ?? null);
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
    // G9: a short form that ends a longer form of its family, written with the rest of it in front ("s'il faut": the
    // "il" elided onto "s'"), is the longer form already: left as written (never "s'il il faut")
    if (canon !== undefined && heldByLongerForm(normApos(m), canon, variants[canon], whole.slice(0, offset))) return m;
    // G9 review: « s il faut » (« s'il » without its apostrophe) never loses its « il » (« s faut »)
    if (elidedSubjectBefore(normApos(m), whole.slice(0, offset))) return m;
    const dist = canon === undefined ? {} : variants[canon];
    /** @type {Record<string, number>} */
    const usable = Object.fromEntries(Object.entries(dist).filter(([, p]) => p >= VARIANT_MIN_P));
    const v = drawWeighted(usable, rng.fork(k++).u());
    return v === null ? m : matchCase(m, v);
  });
}

/**
 * G9: a match `form` of the family `canon` is the tail of a longer form of the same family whose head the text before it
 * ends with ("faut" after "s'il " — "il faut").
 * @param {string} form  normalized (normApos)
 * @param {string} canon
 * @param {Record<string, number>|undefined} dist
 * @param {string} before  the text before the match
 */
function heldByLongerForm(form, canon, dist, before) {
  const b = normApos(before);
  for (const f of [canon, ...Object.keys(dist ?? {})]) {
    const g = normApos(f);
    if (g.length > form.length && g.endsWith(` ${form}`) && longerHeadRe(g.slice(0, g.length - form.length)).test(b)) return true;
  }
  return false;
}

/**
 * G9 review (« il me faut » became « il me il faut », « il ne faut pas » « il ne il faut pas »: the head of the longer form
 * is often separated from its tail by clitic pronouns or the negation): the clitics that may sit between them.
 */
const HEAD_CLITICS = "(?:(?:ne|n|me|m|te|t|se|s|lui|nous|vous|leur|le|la|les|l|en|y)(?:\\s+|'\\s*))*";
/** @type {Map<string, RegExp>} */
const HEAD_RE = new Map();

/**
 * G9 review: the text before a short form ends with the head of a longer form of its family (« il ») — the head written
 * as a word of its own or elided onto the word before (« s'il », « qu'il »), then any clitics (« il me », « il n'en »).
 * @param {string} head  the longer form minus its short tail (« il »), normalized (normApos)
 * @returns {RegExp}
 */
function longerHeadRe(head) {
  const h = head.trim();
  let re = HEAD_RE.get(h);
  if (!re) {
    re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(h).replace(/ /g, '\\s+')}(?:\\s+|'\\s*)${HEAD_CLITICS}$`, 'iu');
    HEAD_RE.set(h, re);
  }
  return re;
}

/**
 * G9 review (« s il faut », the apostrophe of « s'il » left out, became « s faut »; « s il y a » « s y'a »): a form opening on
 * the subject « il » right after a word it is elided onto (« s », « qu ») is left as written.
 * @param {string} form  the matched form (normApos)
 * @param {string} before  the text before it
 */
function elidedSubjectBefore(form, before) {
  return /^il(?:\s|$)/iu.test(form) && /(?<![\p{L}\p{N}])(?:s|qu)\s+$/iu.test(before);
}

/**
 * G9: the person's shares of the variant families of `families` (canonical → its variants, core/lexicons/variants.json)
 * on their real messages, for the families with at least `minN` occurrences (canonical form included) — the families
 * step 05's stats do not have yet (a family added to the lexicon after the stats ran: "il faut" → "faut").
 * @param {readonly string[]} lines  the person's real messages
 * @param {Readonly<Record<string, readonly string[]>>} families
 * @param {{ minN?: number }} [o]
 * @returns {Record<string, Record<string, number>>}
 */
function measureVariants(lines, families, o = {}) {
  /** @type {Record<string, Record<string, number>>} */
  const dists = {};
  for (const [canon, forms] of Object.entries(families)) dists[canon] = Object.fromEntries([canon, ...forms].map((f) => [f, 1]));
  const matcher = variantMatcher(dists);
  if (!matcher) return {};
  /** @type {Map<string, Map<string, number>>} */
  const counts = new Map();
  for (const line of lines) {
    for (const m of String(line ?? '').matchAll(matcher.re)) {
      const text = m[0];
      const offset = m.index ?? 0;
      if (text.length === 1 && (text !== text.toLowerCase() || !/^\s+\p{L}/u.test(line.slice(offset + 1)))) continue;
      const canon = matcher.formToCanon.get(normApos(text));
      if (canon === undefined || heldByLongerForm(normApos(text), canon, dists[canon], line.slice(0, offset))) continue;
      const form = [canon, ...(families[canon] ?? [])].find((f) => normApos(f) === normApos(text)) ?? canon;
      const c = counts.get(canon) ?? new Map();
      c.set(form, (c.get(form) ?? 0) + 1);
      counts.set(canon, c);
    }
  }
  /** @type {Record<string, Record<string, number>>} */
  const out = {};
  for (const [canon, c] of counts) {
    const n = [...c.values()].reduce((a, b) => a + b, 0);
    if (n < (o.minN ?? 20)) continue;
    // every form of the family, the unused ones at 0: the idiolect matches them, and redraws them into the person's
    out[canon] = Object.fromEntries([canon, ...(families[canon] ?? [])].map((f) => [f, Math.round(((c.get(f) ?? 0) / n) * 10_000) / 10_000]));
  }
  return out;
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
 * @param {number|null} [qGivenInterrog]  G9: the person's P(« ? » | a message opening on an interrogative word); null: no rule
 */
function resampleEndPunct(line, punct, rng, qGivenInterrog = null) {
  // G9 (G9 diag P1 §4: the bot's lines opening on « pourquoi / c'est quoi » ended without « ? » 15 times in 16, the
  // person's 74 % with one; 2.8 % of the generated replies held a « ? » for 16.6 % real, 11 personas): a line opening on
  // an interrogative word and ending on a word gets one at the person's P(? | interrogative), spaced as theirs
  if (typeof qGivenInterrog === 'number' && INTERROGATIVE_START_RE.test(line) && /[\p{L}\p{N}]$/u.test(line)
    && !endsWithLaughOrUrl(line) && rng.fork('q-interrog').u() < qGivenInterrog) {
    return line + (rng.fork('qspace').u() < punct.spaceBeforeQ ? ' ' : '') + '?';
  }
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

/**
 * G9: a message opening on an interrogative word (pourquoi, comment, c'est quoi, qui, où, quand, combien, est-ce,
 * qu'est-ce, quel…) — the class P(? | interrogative) is measured on (questionRates).
 */
const INTERROGATIVE_START_RE = /^\s*(?:pourquoi|pk|pq|comment|c['’]?est\s+quoi|qui|o[uù]|quand|combien|est[- ]ce|qu['’]est[- ]ce|quel(?:le)?s?)(?![\p{L}\p{N}])/iu;

/**
 * G9: P(« ? » | a message opening on an interrogative word) over the person's real messages; null with fewer than 20
 * such messages.
 * @param {readonly string[]} lines  the person's real messages
 * @returns {number|null}
 */
function questionRates(lines) {
  let n = 0;
  let q = 0;
  for (const l of lines) {
    const t = String(l ?? '').trim();
    if (!INTERROGATIVE_START_RE.test(t)) continue;
    n++;
    if (/\?\s*$/.test(t)) q++;
  }
  return n >= 20 ? Math.round((q / n) * 10_000) / 10_000 : null;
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
  questionRates,
  measureVariants,
  heldByLongerForm,
  longerHeadRe,
  elidedSubjectBefore,
  INTERROGATIVE_START_RE,
  LAUGH_SRC,
  LAUGH_EMOJI_SRC,
  laughRe,
  laughReFor,
  isLoudForm,
  calmForms,
  EMOJI_MIN_P,
  LOUD_HABIT_SHARE,
};

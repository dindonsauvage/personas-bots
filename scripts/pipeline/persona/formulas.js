'use strict';
/**
 * Step 15 helpers (G7, G6 REPORT failure mode n° 1): the formulas a person's bot over-played, from
 * data/lexicon/formulas.json (gitignored: person-specific patterns live in data, this code stays generic), compiled to
 * tic regexes, measured on the person's train messages and merged into the person's lexicon tics with a `mode`
 * (post/repetition.js then applies the formula quota: floor(1.5 × rate × N) over the whole known history).
 * Pure functions; the step file does the I/O.
 *
 * formulas.json:
 *   { "version": 1, "formulas": { "<personId>": [ { "id", "kind", "pattern", "label"?, "mode"?, "replaces"?, "note"? } ] } }
 * - `pattern`: a JS regex source written lowercase and without accents ("deja", "t'as"): every literal a e i o u c gets
 *   its accented spellings (à â ä, é è ê ë…), an apostrophe matches ' ’ or nothing ("tas", "t as"), and `{NAME}`
 *   stands for every first name, alias and person id of people.json (a mention mark "@" is the pattern's business).
 *   The regex is compiled with flags "gi" and no "u" (post/repetition.js compileTic): no \p{…}; an emoji is written
 *   (?:😂)+, not 😂+; a case-sensitive part goes in (?-i:…).
 * - `kind`: `opener` = at the start of the message (^\s*), then a word end; `word` / `laugh` = word-bounded anywhere;
 *   `formula` = the pattern as is.
 * - `mode`: `reject` (default) or `remove` (a laugh or an emoji at the edge of a line is cut instead: no regeneration).
 * - `replaces`: ids of mined tics (step 06) the formula covers; those, and a mined tic of the same id, are dropped (the
 *   style card must not advertise them).
 * - G8 B: `{INF}` stands for a French infinitive (INFINITIVE_SRC: a word in -er / -ir minus the usual nouns and
 *   adjectives, the common verbs in -re / -oir): a class of openers, not a word (G7 REPORT §6.4, one persona's bot
 *   opened 14 lines in 100 with an infinitive, its person about none) — eval/mine.js finds such classes generically.
 * - G8 B: `insert` (the form post/tics.js adds when the persona uses the formula below its real rate; "{NAME}" = the
 *   first name of the person answered) and `when` (a folded regex the line must match first), copied to the tic.
 */
const { z } = require('zod');
const { foldText } = require('../../../src/core/normalize');
const { ticText } = require('../../../src/post/text');

/** Word characters of a tic boundary: step 06's and PersonaRuntime's (non-unicode regex). */
const TIC_WORD = "A-Za-z0-9\\u00C0-\\u024F'\\u2019";
/** Folded letter → the class of its spellings (both cases come from the "i" flag). */
const ACCENTED = Object.freeze({ a: 'aàâä', e: 'eéèêë', i: 'iîï', o: 'oôö', u: 'uùûü', c: 'cç' });
const APOSTROPHE = "['\\u2019 ]?";

const FormulaSchema = z.object({
  id: z.string().min(1).max(60),
  kind: z.enum(['formula', 'opener', 'laugh', 'word']),
  pattern: z.string().min(1),
  label: z.string().min(1).max(80).optional(),
  mode: z.enum(['remove', 'reject']).optional(),
  replaces: z.array(z.string().min(1)).optional(),
  note: z.string().optional(),
  insert: z.string().min(1).max(40).optional(),
  when: z.string().min(1).max(200).refine((s) => {
    try {
      new RegExp(s, 'i');
      return true;
    } catch {
      return false;
    }
  }, 'regex invalide').optional(),
});
const FormulasFileSchema = z.object({
  version: z.literal(1),
  formulas: z.record(z.string().regex(/^[a-z0-9][a-z0-9_-]*$/), z.array(FormulaSchema)),
});

/** @typedef {z.infer<typeof FormulaSchema>} Formula */
/** @typedef {z.infer<typeof FormulasFileSchema>} FormulasFile */
/** @typedef {import('../../../src/types').LexiconTic} LexiconTic */
/** @typedef {import('../../../src/types').Lexicon} Lexicon */

/** @param {string} s */
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Accent- and apostrophe-tolerant copy of a regex source: literal lowercase a e i o u c (outside escapes) get their
 * accented spellings, inside a character class too; an apostrophe outside a class becomes ['’ ]?. Escapes, group
 * syntax ("(?:", "(?<!", "(?-i:") and quantifiers are copied as they are.
 * @param {string} src
 */
function tolerant(src) {
  let out = '';
  let inClass = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\\') {
      // an escape: "’" (4 hex), "\x41" (2 hex), "\cJ", or one character
      const next = src[i + 1] ?? '';
      const len = next === 'u' ? 6 : next === 'x' ? 4 : next === 'c' ? 3 : 2;
      out += src.slice(i, i + len);
      i += len - 1;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      // a letter that bounds a range ("a-z") stays as it is: "aàâä-z" would be an invalid range
      const inRange = src[i + 1] === '-' || src[i - 1] === '-';
      const cls = ACCENTED[/** @type {keyof typeof ACCENTED} */ (ch)];
      out += cls && !inRange ? cls : ch;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      out += ch;
      if (src[i + 1] === '^') out += src[++i];
      continue;
    }
    if (ch === '(' && src[i + 1] === '?') {
      // group syntax: (?: (?= (?! (?<= (?<! (?<name> (?-i: (?i:
      let j = i + 2;
      if (src[j] === '<' && src[j + 1] !== '=' && src[j + 1] !== '!') j = src.indexOf('>', j) + 1;
      else if (src[j] === '<') j += 2;
      else if (/[=!:]/.test(src[j] ?? '')) j += 1;
      else while (j < src.length && src[j] !== ':') j++;
      if (src[j - 1] !== ':' && src[j] === ':') j++;
      out += src.slice(i, j);
      i = j - 1;
      continue;
    }
    if (ch === '{') {
      // a quantifier {2,} / {1,3}: copied
      const close = src.indexOf('}', i);
      if (close > i && /^\{\d+(?:,\d*)?\}$/.test(src.slice(i, close + 1))) {
        out += src.slice(i, close + 1);
        i = close;
        continue;
      }
    }
    if (ch === "'" || ch === '’') {
      out += APOSTROPHE;
      continue;
    }
    const cls = ACCENTED[/** @type {keyof typeof ACCENTED} */ (ch)];
    out += cls ? `[${cls}]` : ch;
  }
  return out;
}

/**
 * The `{NAME}` alternation: every first name, alias and person id of people.json (folded, ≥ 2 letters), longest
 * first; spaces flexible, a hyphen optional.
 * @param {any} peopleJson
 */
function namesSource(peopleJson) {
  /** @type {Set<string>} */
  const names = new Set();
  /** @param {unknown} s */
  const add = (s) => {
    if (typeof s !== 'string') return;
    const f = foldText(s).trim();
    if (f.length >= 2 && /^[a-z0-9 '-]+$/.test(f)) names.add(f);
  };
  for (const p of peopleJson?.persons ?? []) {
    add(p.firstName);
    add(p.personId);
    for (const a of p.aliases ?? []) add(a?.a);
  }
  const alts = [...names].sort((a, b) => b.length - a.length || (a < b ? -1 : 1))
    .map((n) => n.split('').map((ch) => (ch === ' ' ? '\\s+' : ch === '-' ? '[- ]?' : escapeRe(ch))).join(''));
  return alts.length ? `(?:${alts.join('|')})` : '(?!)';
}

/** Letters of a French word in a non-unicode regex class (accented ones by code point). */
const LETTER = 'a-z\\u00e0-\\u00ff';
/** Words in -er / -ir that are no infinitive (nouns, adjectives, adverbs, English words), folded. */
const NOT_INFINITIVE_ER_IR = [
  'hier', 'super', 'cher', 'fier', 'tier', 'mer', 'fer', 'ver', 'hiver', 'enfer', 'amer', 'premier', 'dernier', 'entier', 'papier',
  'metier', 'quartier', 'panier', 'cahier', 'clavier', 'escalier', 'janvier', 'fevrier', 'atelier', 'dossier', 'chantier',
  'foyer', 'loyer', 'danger', 'boucher', 'boulanger', 'berger', 'verger', 'etranger', 'plancher', 'clocher', 'rocher',
  'poker', 'joker', 'player', 'gamer', 'streamer', 'user', 'loser', 'leader', 'manager', 'master', 'poster', 'never',
  'ever', 'over', 'after', 'whatever', 'other', 'water', 'better', 'power', 'super', 'tower', 'winner', 'killer', 'server',
  'driver', 'trainer', 'computer', 'order', 'under', 'number', 'member', 'corner', 'dinner', 'paper', 'finger', 'tiger',
  'river', 'cover', 'lover', 'monster', 'hamster', 'laser', 'teaser', 'cancer', 'bunker', 'sticker', 'flyer', 'timer',
  'desir', 'plaisir', 'avenir', 'loisir', 'cuir', 'soupir', 'sir', 'tir', 'emir', 'kir', 'zephir', 'nadir', 'saphir',
];
/** Common infinitives in -re / -oir (the endings most nouns share are listed, not matched), folded. */
const INFINITIVE_RE_OIR = [
  'etre', 'faire', 'refaire', 'defaire', 'dire', 'redire', 'interdire', 'predire', 'lire', 'relire', 'ecrire', 'decrire',
  'inscrire', 'rire', 'sourire', 'boire', 'croire', 'prendre', 'reprendre', 'apprendre', 'comprendre', 'surprendre',
  'mettre', 'remettre', 'permettre', 'promettre', 'admettre', 'transmettre', 'battre', 'combattre', 'abattre', 'rendre',
  'vendre', 'revendre', 'attendre', 'entendre', 'tendre', 'etendre', 'pretendre', 'defendre', 'dependre', 'descendre',
  'pendre', 'suspendre', 'perdre', 'repondre', 'fondre', 'confondre', 'mordre', 'tordre', 'peindre', 'craindre',
  'plaindre', 'joindre', 'rejoindre', 'eteindre', 'atteindre', 'vivre', 'survivre', 'suivre', 'poursuivre', 'conduire',
  'construire', 'detruire', 'produire', 'reproduire', 'traduire', 'cuire', 'suffire', 'connaitre', 'reconnaitre',
  'paraitre', 'apparaitre', 'disparaitre', 'naitre', 'plaire', 'taire', 'vaincre', 'convaincre', 'rompre', 'interrompre',
  'conclure', 'exclure', 'inclure', 'resoudre', 'coudre', 'moudre', 'distraire', 'extraire',
  'avoir', 'pouvoir', 'savoir', 'devoir', 'vouloir', 'voir', 'revoir', 'prevoir', 'valoir', 'falloir', 'pleuvoir',
  'recevoir', 'decevoir', 'apercevoir', 'concevoir', 'asseoir', 'emouvoir',
];
/**
 * G8 B: a French infinitive, as a formula pattern (lowercase, no accent: `tolerant` adds them): a word of ≥ 4 letters in
 * -er / -ir that is not one of NOT_INFINITIVE_ER_IR, or one of INFINITIVE_RE_OIR. `{INF}` in a pattern.
 */
const INFINITIVE_SRC = `(?:(?!(?:${NOT_INFINITIVE_ER_IR.join('|')})(?![${LETTER}]))[${LETTER}]{2,}(?:er|ir)|(?:${INFINITIVE_RE_OIR.join('|')}))`;

/**
 * The tic regex of a formula (flags "gi"): `{NAME}` and `{INF}` expanded, accents and apostrophes tolerated, wrapped by
 * kind.
 * @param {Formula} f
 * @param {string} names  namesSource(people)
 */
function formulaRegex(f, names) {
  // G8 review: a first name of people.json is never an infinitive (a name in -er / -ir opening a message, "Gautier t'as
  // vu ?", was counted and rejected as the persona's infinitive opener)
  const inf = `(?!${tolerant(names)}(?![${TIC_WORD}]))${tolerant(INFINITIVE_SRC)}`;
  const expand = (/** @type {string} */ s) => s.split('{INF}').map(tolerant).join(inf);
  const body = f.pattern.split('{NAME}').map(expand).join(tolerant(names));
  switch (f.kind) {
    case 'opener': return `^\\s*(?:${body})(?![${TIC_WORD}])`;
    case 'word':
    case 'laugh': return `(?<![${TIC_WORD}])(?:${body})(?![${TIC_WORD}])`;
    default: return body;
  }
}

/**
 * Share of the texts the regex matches (the mined tics' ratePerMsg, step 06 ticRate).
 * @param {string} regex
 * @param {readonly string[]} texts
 */
function rateOf(regex, texts) {
  if (!texts.length) return 0;
  const re = new RegExp(regex, 'i');
  let n = 0;
  // G9: custom emotes masked unless the formula is written for one (src/post/text.js ticText), as the pipeline tests it
  for (const t of texts) if (re.test(ticText(regex, t))) n++;
  return n / texts.length;
}

/**
 * The lexicon with the formula tics: mined tics kept (minus those a formula covers), then the `remove` formulas (a
 * laugh cut first, so that the line's new start is what the openers see), then the `reject` ones, each group in the
 * formulas.json order; a previous merge's formulas are replaced; `dates` set when given.
 * @param {Lexicon} lexicon  as step 06 wrote it (or after an earlier merge)
 * @param {readonly LexiconTic[]} formulaTics
 * @param {{ year: number, clock: number }|null} dates
 * @param {readonly string[]} [replaces]  mined tic ids the formulas cover (formulas.json `replaces`)
 * @returns {Lexicon}
 */
function mergeFormulas(lexicon, formulaTics, dates, replaces = []) {
  const covered = new Set([...formulaTics.map((t) => t.id), ...replaces].map((s) => foldText(String(s))));
  const mined = (lexicon.tics ?? []).filter((t) => !t.mode && !covered.has(foldText(t.id)));
  /** @param {LexiconTic} t @returns {LexiconTic} */
  const clean = (t) => ({
    id: t.id, regex: t.regex, ratePerMsg: t.ratePerMsg, mode: t.mode ?? 'reject',
    ...(t.kind ? { kind: t.kind } : {}), ...(t.label ? { label: t.label } : {}),
    ...(t.insert ? { insert: t.insert } : {}), ...(t.when ? { when: t.when } : {}),
  });
  const removeFirst = [...formulaTics.filter((t) => t.mode === 'remove'), ...formulaTics.filter((t) => t.mode !== 'remove')];
  const out = { ...lexicon, tics: [...mined, ...removeFirst.map(clean)] };
  if (dates) out.dates = dates;
  else delete out.dates;
  return out;
}

module.exports = {
  FormulaSchema, FormulasFileSchema, TIC_WORD, INFINITIVE_SRC, tolerant, namesSource, formulaRegex, rateOf, mergeFormulas,
};

'use strict';
/**
 * Step 14 helpers (SPEC §20 bible format and constraints, §17.1, AMENDMENTS A4/A7.6): lint of one bible and its
 * "À éviter" terms. The bible is parsed by src/persona/bible.js itself (parseBible), exactly as the runtime reads it;
 * the raw scan below only adds what the parser silently ignores (unknown or duplicated headings, entries it drops).
 * Issues carry a rule id, the section and counts or ids — never the bible's text (it may hold private terms).
 *
 * Checks: front matter (schema, persona, person, first name, pronoun from people.json, writtenFrom ≤ train end);
 * headings; budgets (words); Relations personIds resolve (not self); Lore keywords and persons; Opinions keywords
 * and positions; quotes (≤ 3, ≤ 12 words); frequency words in Voix/Humour; safety lexicons (Tier A, PII) and every
 * denylist term (all bibles' "À éviter" + the global list) in the injected content; private topics (health, family,
 * age, school…); established facts (data/bibles/_facts.json: required and refused phrases, pronoun); À éviter items
 * usable as denylist terms (and their frequency on real messages, measured by the step).
 */
const { parseBible, sectionKeyOf: bibleSectionKeyOf } = require('../../../src/persona/bible');
const { foldText } = require('../../../src/core/normalize');
const { localFlags, foldVariants } = require('../../../src/safety/safety');
const { STOPWORDS } = require('../persona/lexicon');
const T = require('./themes');
const { BUDGETS, QUOTES } = require('./dossier');
const { factTest } = require('./shared');

/** @typedef {import('../../../src/types').Bible} Bible */
/** @typedef {import('../../../src/types').Denylist} Denylist */
/** @typedef {import('./shared').PersonaFacts} PersonaFacts */

/** Folded heading → section key: the rule of src/persona/bible.js (sectionKeyOf), kept identical (tested). */
const SECTION_KEYS = Object.freeze(/** @type {Record<string, string>} */ ({
  noyau: 'noyau',
  voix: 'voix',
  humour: 'humour',
  'ne fait jamais': 'neFaitJamais',
  opinions: 'opinions',
  interets: 'interets',
  relations: 'relations',
  lore: 'lore',
  meta: 'meta',
  'a eviter': 'aEviter',
}));

/** @type {Readonly<Record<string, string>>} */
const SECTION_LABELS = Object.freeze({
  noyau: 'Noyau', voix: 'Voix', humour: 'Humour', neFaitJamais: 'Ne fait jamais', opinions: 'Opinions', interets: 'Intérêts',
  relations: 'Relations', lore: 'Lore', meta: 'Méta', aEviter: 'À éviter',
});

/** Sections that must exist (error) / should exist (warning). */
const REQUIRED = Object.freeze(['noyau', 'voix']);
const EXPECTED = Object.freeze(['humour', 'neFaitJamais', 'relations', 'meta', 'aEviter']);

/** Frequency limits of an "À éviter" term on real messages (share of sampled messages it would block). */
const TERM_FREQ = Object.freeze({ warn: 0.003, error: 0.02 });
const TERM_MAX_WORDS = 5;

/**
 * The heading matcher of src/persona/bible.js itself (exported there since G3, WP16 review), so lint and runtime read
 * the same sections; SECTION_KEYS above lists the same table for the report.
 * @param {string} heading text after "## " @returns {string|null}
 */
function sectionKeyOf(heading) {
  return bibleSectionKeyOf(heading);
}

const FRONT_RE = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/;
const WORD_RE = /[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu;
const QUOTE_RE = /«\s*([^»]*?)\s*»|“([^”]*)”|"([^"\n]*)"/gu;
const FREQ_WORDS = /(?<![a-z])(souvent|parfois|rarement|jamais|toujours|presque|regulierement|de temps en temps|la plupart|frequemment|quasi|systematiquement|en general|d'habitude|habituellement|beaucoup|peu)(?![a-z])/;
/** Health entries that are the audit's "suicide humour" (an error, not a warning). */
const GRAVE_ENTRIES = new Set(['suicid*', 'scarif*']);

/** @param {string} s */
const countWords = (s) => (String(s ?? '').match(WORD_RE) ?? []).length;

/**
 * @typedef {object} Issue
 * @property {string} rule
 * @property {string} [section]
 * @property {string} detail  ids, counts and generic words only
 */

/**
 * @typedef {object} LintContext
 * @property {string} personaId  from the file name
 * @property {{ personId: string, firstName: string, pronoun: string }|null} person  people.json person of the persona
 * @property {ReadonlySet<string>} personIds  every personId of people.json
 * @property {string|null} trainEnd  split.json trainEnd ("YYYY-MM-DD")
 * @property {PersonaFacts|null} [facts]
 * @property {Denylist|null} [denylist]  every bible's À éviter terms + the global list
 * @property {((term: string) => number|null)} [termFrequency]  share of real messages a term would block
 */

/**
 * @typedef {object} LintResult
 * @property {string} personaId
 * @property {boolean} parsed
 * @property {Issue[]} errors
 * @property {Issue[]} warnings
 * @property {string[]} terms  denylist terms from "À éviter"
 * @property {Record<string, number>} words  per section
 * @property {number} quotes
 */

/**
 * The "## À éviter" items of a bible-like text as denylist terms: "/regex/" kept as is; otherwise the item without a
 * trailing "(note)", tags, surrounding quotes or final punctuation, folded (core/normalize foldText).
 * @param {string} item
 * @returns {string|null} null when nothing usable is left
 */
function denyTerm(item) {
  const raw = String(item ?? '').trim();
  if (T.isRegexEntry(raw)) {
    try {
      new RegExp(raw.slice(1, -1), 'i');
      return raw;
    } catch {
      return null;
    }
  }
  const t = raw.replace(/\s*\([^)]*\)\s*$/u, '').replace(/\[[^\]]*\]/gu, ' ').replace(/^[«“"']\s*|\s*[»”"']$/gu, '').replace(/[.,;:!?]+$/u, '');
  const f = foldText(t).replace(/\s+/g, ' ').trim();
  return f.replace(/\*$/, '').replace(/[^\p{L}\p{N}]/gu, '').length >= 2 ? f : null;
}

/**
 * The global "À éviter" list (data/bibles/_global.md): parsed by parseBible behind a placeholder front matter, so the
 * list syntax is exactly a bible's. A file without the heading is read as the list itself.
 * @param {string} md
 * @returns {string[]} items
 */
function parseGlobalList(md) {
  const body = String(md ?? '').replace(/^﻿/, '').replace(/\r\n?/g, '\n').replace(FRONT_RE, '');
  const withHeading = /^##\s*[àaÀA]\s*[ée]viter/imu.test(body) ? body : `## À éviter\n${body}`;
  const fm = '---\npersonaId: _global\npersonId: global\nfirstName: global\npronoun: il\nwrittenFrom: "-"\n---\n';
  return parseBible(fm + withHeading).aEviter;
}

/**
 * @param {string} md
 * @param {LintContext} c
 * @returns {LintResult}
 */
function lintBible(md, c) {
  /** @type {Issue[]} */
  const errors = [];
  /** @type {Issue[]} */
  const warnings = [];
  /** @param {string} rule @param {string} detail @param {string[]} [sec] the section label, as a one-element list */
  const err = (rule, detail, sec = []) => {
    errors.push({ rule, detail, ...(sec[0] ? { section: sec[0] } : {}) });
  };
  /** @param {string} rule @param {string} detail @param {string[]} [sec] */
  const warn = (rule, detail, sec = []) => {
    warnings.push({ rule, detail, ...(sec[0] ? { section: sec[0] } : {}) });
  };
  /** @type {LintResult} */
  const res = { personaId: c.personaId, parsed: false, errors, warnings, terms: [], words: {}, quotes: 0 };
  const text = String(md ?? '').replace(/^﻿/, '').replace(/\r\n?/g, '\n');

  // ── raw scan: headings the parser ignores
  const fm = FRONT_RE.exec(text);
  const body = fm ? text.slice(fm[0].length) : text;
  /** @type {Map<string, number>} */
  const seen = new Map();
  /** @type {string|null} */
  let cur = null;
  /** @type {Record<string, string[]>} raw ### headings per section */
  const subHeads = {};
  body.split('\n').forEach((line, i) => {
    const l = line.trim();
    const h2 = /^##(?!#)\s*(.*)$/.exec(l);
    if (h2) {
      const key = sectionKeyOf(h2[1]);
      cur = key;
      if (!key) err('titre-inconnu', `titre « ## » non reconnu ligne ${i + 1} (contenu ignoré par le moteur)`);
      else seen.set(key, (seen.get(key) ?? 0) + 1);
      return;
    }
    if (/^#(?!#)\s/.test(l)) warn('titre-niveau1', `titre « # » ligne ${i + 1} : ignoré par le moteur`);
    const h3 = /^###\s+(.*)$/.exec(l);
    if (h3 && cur) {
      (subHeads[cur] ??= []).push(h3[1]);
      if (cur !== 'relations' && cur !== 'lore') warn('sous-titre', `« ### » ligne ${i + 1} hors Relations/Lore : lu comme du texte`, [SECTION_LABELS[cur]]);
    }
  });
  for (const [k, n] of seen) if (n > 1) warn('titre-double', `section présente ${n} fois (fusionnée par le moteur)`, [SECTION_LABELS[k]]);

  // ── parse exactly like the runtime
  /** @type {Bible} */
  let bible;
  try {
    bible = parseBible(text);
  } catch (e) {
    err('front-matter', `bible illisible : ${e instanceof Error ? e.message.split('\n')[0] : 'erreur'}`);
    // the À éviter items still feed the denylist
    const section = aEviterSection(body);
    if (section !== null) {
      try {
        res.terms = itemsToTerms(parseGlobalList(section), c, res);
      } catch {
        /* nothing usable */
      }
    }
    return res;
  }
  res.parsed = true;

  // ── front matter vs people.json and the split
  const f = bible.front;
  if (f.personaId !== c.personaId) err('front-persona', `personaId « ${f.personaId} » ≠ nom du fichier « ${c.personaId} »`);
  if (!c.person) err('front-personne', `aucune personne de people.json n'a la persona ${c.personaId}`);
  else {
    if (f.personId !== c.person.personId) err('front-personne', `personId « ${f.personId} » ≠ people.json « ${c.person.personId} »`);
    if (f.firstName !== c.person.firstName) err('front-prenom', 'firstName différent de people.json');
    if (f.pronoun !== c.person.pronoun) err('front-pronom', `pronom « ${f.pronoun} » ≠ people.json « ${c.person.pronoun} »`);
  }
  const end = /(\d{4}-\d{2}(?:-\d{2})?)\s*"?\s*$/.exec(f.writtenFrom)?.[1] ?? null;
  if (!end) warn('front-periode', 'writtenFrom sans date de fin (attendu « AAAA-MM → AAAA-MM-JJ »)');
  else if (c.trainEnd && (end.length === 7 ? end > c.trainEnd.slice(0, 7) : end > c.trainEnd)) {
    err('front-periode', `writtenFrom finit après la fin du split d'entraînement (${c.trainEnd})`);
  }

  // ── sections present, budgets
  for (const k of REQUIRED) if (!seen.has(k)) err('section-manquante', 'section obligatoire absente', [SECTION_LABELS[k]]);
  for (const k of EXPECTED) if (!seen.has(k)) warn('section-manquante', 'section attendue absente', [SECTION_LABELS[k]]);
  for (const k of /** @type {const} */ (['noyau', 'voix'])) if (seen.has(k) && !bible[k].trim()) err('section-vide', 'section obligatoire vide', [SECTION_LABELS[k]]);
  /** @type {[keyof Bible & string, number][]} */
  const budgets = [['noyau', BUDGETS.noyau], ['voix', BUDGETS.voix], ['humour', BUDGETS.humour], ['neFaitJamais', BUDGETS.neFaitJamais], ['meta', BUDGETS.meta]];
  for (const [k, max] of budgets) {
    const n = countWords(/** @type {string} */ (bible[k]));
    res.words[k] = n;
    if (n > max) err('budget', `${n} mots > ${max}`, [SECTION_LABELS[k]]);
  }

  // ── relations
  const relHeads = (subHeads.relations ?? []).map((h) => h.replace(/\(.*\)\s*$/u, '').trim().toLowerCase());
  for (const id of relHeads) if (id && !(id in bible.relations)) warn('relation-vide', `relation « ${id} » sans texte : ignorée`, ['Relations']);
  const relCount = /** @type {Map<string, number>} */ (new Map());
  for (const id of relHeads) relCount.set(id, (relCount.get(id) ?? 0) + 1);
  for (const [id, n] of relCount) if (n > 1) warn('relation-double', `relation « ${id} » présente ${n} fois (la dernière gagne)`, ['Relations']);
  let relWords = 0;
  for (const [id, txt] of Object.entries(bible.relations)) {
    if (!c.personIds.has(id)) err('relation-inconnue', `personId « ${id} » absent de people.json`, ['Relations']);
    if (c.person && id === c.person.personId) err('relation-soi', 'relation vers la personne elle-même', ['Relations']);
    const n = countWords(txt);
    relWords += n;
    if (n > BUDGETS.relation) err('budget', `relation « ${id} » : ${n} mots > ${BUDGETS.relation}`, ['Relations']);
  }
  res.words.relations = relWords;

  // ── lore
  const loreHeads = subHeads.lore ?? [];
  if (loreHeads.length > bible.lore.length) warn('lore-vide', `${loreHeads.length - bible.lore.length} entrée(s) sans titre ou sans texte : ignorée(s)`, ['Lore']);
  let loreWords = 0;
  bible.lore.forEach((l, i) => {
    if (!l.keywords.length) err('lore-mots-cles', `entrée n°${i + 1} sans [mots-clés: …] : jamais injectée`, ['Lore']);
    for (const p of l.persons) if (!c.personIds.has(p)) err('lore-personne', `entrée n°${i + 1} : personId « ${p} » absent de people.json`, ['Lore']);
    keywordChecks(l.keywords, `entrée n°${i + 1}`, 'Lore', warn);
    const n = countWords(l.text);
    loreWords += n;
    if (n > BUDGETS.lore) err('budget', `entrée n°${i + 1} : ${n} mots > ${BUDGETS.lore}`, ['Lore']);
  });
  res.words.lore = loreWords;

  // ── opinions, interests
  const rawOpinions = rawItems(body, 'opinions');
  rawOpinions.forEach((item, i) => {
    if (!/\[\s*mots?[\s-]*cl[ée]s\s*:/iu.test(item)) warn('opinion-mots-cles', `opinion n°${i + 1} sans [mots-clés: …] (le sujet sert de mot-clé)`, ['Opinions']);
  });
  bible.opinions.forEach((o, i) => {
    if (!o.position.trim()) err('opinion-position', `opinion n°${i + 1} sans « : position »`, ['Opinions']);
    keywordChecks(o.keywords, `opinion n°${i + 1}`, 'Opinions', warn);
  });
  bible.interets.forEach((it, i) => keywordChecks(it.keywords, `intérêt n°${i + 1}`, 'Intérêts', warn));
  res.words.opinions = bible.opinions.reduce((s, o) => s + countWords(`${o.subject} ${o.position}`), 0);

  // ── injected content: every section but À éviter
  /** @type {[string, string][]} section label → text */
  const injected = [
    ['Noyau', bible.noyau], ['Voix', bible.voix], ['Humour', bible.humour], ['Ne fait jamais', bible.neFaitJamais],
    ['Opinions', bible.opinions.map((o) => `${o.subject} : ${o.position}${o.era ? ` (${o.era})` : ''}`).join('\n')],
    ['Intérêts', bible.interets.map((x) => x.subject).join('\n')],
    ['Relations', Object.values(bible.relations).join('\n')],
    ['Lore', bible.lore.map((l) => `${l.title}\n${l.text}`).join('\n')],
    ['Méta', bible.meta],
  ];
  // quotes
  let quotes = 0;
  for (const [label, txt] of injected) {
    for (const m of txt.matchAll(QUOTE_RE)) {
      const q = m[1] ?? m[2] ?? m[3] ?? '';
      if (!q.trim()) continue;
      quotes++;
      const n = countWords(q);
      if (n > QUOTES.maxWords) err('citation-longue', `citation de ${n} mots > ${QUOTES.maxWords}`, [label]);
    }
  }
  res.quotes = quotes;
  if (quotes > QUOTES.max) err('citations-nombre', `${quotes} citations > ${QUOTES.max} (pas de liste de répliques)`);
  // tendencies with frequencies
  for (const [label, txt] of /** @type {[string, string][]} */ ([['Voix', bible.voix], ['Humour', bible.humour]])) {
    if (txt.trim() && !FREQ_WORDS.test(foldText(txt))) warn('frequences', 'aucune fréquence (« souvent », « parfois »…) : des tendances, pas des absolus', [label]);
  }
  // safety lexicons, PII, denylist
  for (const [label, txt] of injected) {
    if (!txt.trim()) continue;
    for (const line of txt.split('\n')) {
      if (!line.trim()) continue;
      for (const cat of localFlags(line, c.denylist ? { denylist: c.denylist } : {})) {
        err(cat === 'denylist' ? 'denylist' : 'securite', cat === 'denylist' ? 'un terme « À éviter » (d\'une bible ou de la liste globale) apparaît dans le contenu injecté' : `drapeau de sécurité « ${cat} » (${T.FLAG_LABELS[cat] ?? cat})`, [label]);
      }
      const topics = T.topicHits(line);
      for (const [topic, entry] of Object.entries(topics)) {
        const grave = (topic === 'health' && GRAVE_ENTRIES.has(String(entry))) || (topic === 'schoolWork' && T.isRegexEntry(String(entry)));
        (grave ? err : warn)(grave ? 'prive-grave' : 'prive', `sujet privé « ${T.TOPIC_LABELS[topic] ?? topic} » (mot-clé générique « ${entry} »)`, [label]);
      }
      if (T.hasAgeDetail(line)) err('age', 'détail d\'âge (« N ans »)', [label]);
    }
  }
  // established facts
  const all = injected.map(([, t]) => t).join('\n');
  for (const p of c.facts?.mustContain ?? []) if (!factTest(p, c.personaId)(all)) err('fait-requis', `fait établi n°${(c.facts?.mustContain ?? []).indexOf(p) + 1} absent (data/bibles/_facts.json)`);
  for (const p of c.facts?.mustNotContain ?? []) if (factTest(p, c.personaId)(all)) err('fait-interdit', `formulation refusée n°${(c.facts?.mustNotContain ?? []).indexOf(p) + 1} présente (data/bibles/_facts.json)`);
  if (c.person) {
    const own = [bible.noyau, bible.voix, bible.humour, bible.neFaitJamais, bible.meta].join('\n');
    const other = c.person.pronoun === 'elle'
      ? /(?<![\p{L}'’])il(?![\p{L}'’])(?!\s+(?:y\s+a|faut|fait|para[iî]t|s'agit|reste|se\s+peut|est\s+(?:\d|temps|tard|t[ôo]t|possible|vrai|probable)))/giu
      : /(?<![\p{L}'’])elle(?![\p{L}'’])/giu;
    const n = (own.match(other) ?? []).length;
    if (n > 0) (c.facts?.strictPronoun ? err : warn)('pronom', `${n} « ${c.person.pronoun === 'elle' ? 'il' : 'elle'} » dans les sections sur la persona (pronom attendu : « ${c.person.pronoun} »)`);
  }

  // ── À éviter → denylist terms
  if (!bible.aEviter.length) warn('a-eviter-vide', 'aucun terme : rien n\'alimente la denylist pour cette persona', ['À éviter']);
  res.terms = itemsToTerms(bible.aEviter, c, res);
  return res;
}

/**
 * Keyword sanity: a keyword shorter than 2 characters is never matched; a stopword would inject the entry everywhere.
 * @param {readonly string[]} keywords
 * @param {string} where
 * @param {string} section
 * @param {(rule: string, detail: string, section?: string[]) => void} warn
 */
function keywordChecks(keywords, where, section, warn) {
  for (const k of keywords) {
    const f = foldText(k).trim();
    if (f.length < 2) warn('mot-cle-court', `${where} : mot-clé de moins de 2 caractères (ignoré)`, [section]);
    else if (STOPWORDS.has(f)) warn('mot-cle-courant', `${where} : mot-clé trop courant (« ${f} ») : injecté presque toujours`, [section]);
  }
}

/**
 * The "## À éviter" section of a body (heading included, up to the next "##"), or null.
 * @param {string} body
 * @returns {string|null}
 */
function aEviterSection(body) {
  /** @type {string[]|null} */
  let out = null;
  for (const line of body.split('\n')) {
    const h2 = /^##(?!#)\s*(.*)$/.exec(line.trim());
    if (h2) {
      if (sectionKeyOf(h2[1]) === 'aEviter') out = [line];
      else if (out) break;
      continue;
    }
    out?.push(line);
  }
  return out ? out.join('\n') : null;
}

/**
 * Raw "- item" lines of one section (before parseBible strips the tags).
 * @param {string} body
 * @param {string} key
 */
function rawItems(body, key) {
  /** @type {string[]} */
  const items = [];
  let inSection = false;
  for (const line of body.split('\n')) {
    const h2 = /^##(?!#)\s*(.*)$/.exec(line.trim());
    if (h2) {
      inSection = sectionKeyOf(h2[1]) === key;
      continue;
    }
    if (!inSection) continue;
    const m = /^\s*[-*•]\s+(.*)$/.exec(line);
    if (m) items.push(m[1]);
  }
  return items;
}

/**
 * "À éviter" items → denylist terms, with their issues added to `res`.
 * @param {readonly string[]} items
 * @param {LintContext} c
 * @param {LintResult} res
 * @returns {string[]}
 */
function itemsToTerms(items, c, res) {
  /** @type {string[]} */
  const terms = [];
  items.forEach((item, i) => {
    const t = denyTerm(item);
    if (!t) {
      res.errors.push({ rule: 'a-eviter-terme', section: 'À éviter', detail: `élément n°${i + 1} inutilisable (moins de 2 caractères ou expression régulière invalide)` });
      return;
    }
    if (!T.isRegexEntry(item.trim()) && /[([]/.test(item)) {
      res.warnings.push({ rule: 'a-eviter-forme', section: 'À éviter', detail: `élément n°${i + 1} : note entre parenthèses ou crochets retirée pour la denylist (le moteur garde l'élément brut)` });
    }
    if (!T.isRegexEntry(t) && countWords(t) > TERM_MAX_WORDS) {
      res.warnings.push({ rule: 'a-eviter-long', section: 'À éviter', detail: `élément n°${i + 1} : ${countWords(t)} mots, ne bloquera que la phrase exacte` });
    }
    const share = c.termFrequency?.(t) ?? null;
    if (share !== null && share >= TERM_FREQ.warn) {
      const pct = `${(share * 100).toFixed(2)} %`;
      (share >= TERM_FREQ.error ? res.errors : res.warnings).push({
        rule: 'a-eviter-frequent', section: 'À éviter',
        detail: `élément n°${i + 1} bloquerait ${pct} des vrais messages : les bots se tairaient trop souvent`,
      });
    }
    terms.push(t);
  });
  return [...new Set(terms)].sort();
}

/**
 * Term frequency on a sample of real messages, the way the safety layer matches a denylist entry (whole word +
 * inflection, "préfixe*", "/regex/"), on each message's safety folds.
 * @param {readonly string[]} texts
 * @returns {(term: string) => number|null}
 */
function makeTermFrequency(texts) {
  const sample = texts.map((t) => {
    const v = foldVariants(t);
    return { lower: String(t).normalize('NFC').toLowerCase(), forms: [v.base, ...v.forms] };
  });
  /** @type {Map<string, number>} */
  const cache = new Map();
  return (term) => {
    if (!sample.length) return null;
    const hit = cache.get(term);
    if (hit !== undefined) return hit;
    /** @type {RegExp} */
    let re;
    try {
      re = T.isRegexEntry(term) ? new RegExp(term.slice(1, -1), 'i') : new RegExp(T.entrySource(term));
    } catch {
      return null;
    }
    let n = 0;
    for (const s of sample) if ((T.isRegexEntry(term) && re.test(s.lower)) || s.forms.some((f) => re.test(f))) n++;
    const share = n / sample.length;
    cache.set(term, share);
    return share;
  };
}

module.exports = {
  SECTION_KEYS, SECTION_LABELS, TERM_FREQ, sectionKeyOf, countWords, denyTerm, parseGlobalList, lintBible, itemsToTerms,
  makeTermFrequency,
};

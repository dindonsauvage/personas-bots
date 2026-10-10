'use strict';
/**
 * Step 14 helpers (SPEC §20 bible format and constraints, AMENDMENTS A4, A10.3, A11.3): lint of one bible. The bible
 * is parsed by src/persona/bible.js itself (parseBible), exactly as the runtime reads it; the raw scan below only adds
 * what the parser silently ignores (unknown or duplicated headings, entries it drops, the lore tags).
 * Issues carry a rule id, the section and counts or ids — never the bible's text (it may hold private notes).
 *
 * Checks: front matter (schema, persona, person, first name, pronoun from people.json, writtenFrom ≤ train end);
 * headings; budgets (words); Relations personIds resolve (not self); Lore keywords, persons and tags (`[rare]`,
 * A11.3: a running gag the person uses in < 1 % of his messages of the last 24 train months — all-time when that
 * window holds < 500 messages, step 05's small-sample rule; any other tag is unknown); Opinions keywords
 * and positions; quotes (≤ 3, ≤ 12 words); frequency words in Voix/Humour; "Ne fait jamais" holds observed behaviour,
 * not an imposed topic ban or an order to the bot (A10.3); safety lexicons in the injected content (errors: the A10.4
 * floor only — PII, sexual near a minor cue, real threat, self-harm encouragement; slurs and first-person dark humour
 * are warnings); private topics (health, family, age, school…: warnings, allowed since A10.3); established facts
 * (data/bibles/_facts.json: required and refused phrases, pronoun).
 * "## À éviter" is the writer's private notes for the human review (A10.3): never injected and never a denylist — the
 * lint counts its items, warns when its heading still announces a denylist, and warns when the bible holds any (the
 * notes live in data/bibles/_notes/<personaId>.md: a bible is deployed and read by the runtime).
 */
const { parseBible, sectionKeyOf: bibleSectionKeyOf } = require('../../../src/persona/bible');
const { foldText } = require('../../../src/core/normalize');
const { localFlags, checkLocal } = require('../../../src/safety/safety');
const { STOPWORDS } = require('../persona/lexicon');
const T = require('./themes');
const { BUDGETS, QUOTES } = require('./dossier');
const { factTest } = require('./shared');

/** @typedef {import('../../../src/types').Bible} Bible */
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

/** Sections that must exist (error) / should exist (warning). "À éviter" (private notes) is optional. */
const REQUIRED = Object.freeze(['noyau', 'voix']);
const EXPECTED = Object.freeze(['humour', 'neFaitJamais', 'relations', 'meta']);

/** The lore heading tag of a running gag (A11.3): "### titre [mots-clés: …] [personnes: …] [rare]". */
const RARE_RE = /\[\s*rare\s*\]/iu;
/** Any "[…]" tag of a heading, and the tags the parser knows. */
const TAG_ANY_RE = /\[([^\]]*)\]/gu;
const KNOWN_TAG_RE = /^\s*(?:(?:mots?[\s-]*cl[ée]s|personnes)\s*:|rare\s*$)/iu;
/**
 * "Ne fait jamais" keeps only observed behaviour (A10.3): a topic ban (religion, politics, origins, private life…) or
 * an order to the bot ("le bot ne…", "à la place du vrai…") is not something the person was seen never doing.
 */
const IMPOSED_RE = /(?<![a-z])(?:(religions?|religieu\w*|politiques?|origines?|orientations?|vie (?:privee|perso|personnelle|amoureuse)|proches|famille|etudes|boulot|taf|finances|argent|sante|sexualite|suicide|handicap\w*|racis\w*|homophob\w*|mineurs?|le bot|a la place du vrai)(?![a-z])|((?:ne |n')(?:parle|aborde|evoque|mentionne|discute)\w* (?:\w+ )?(?:jamais|pas|plus) (?:d'|(?:de|du|des)(?![a-z]))|evite (?:de parler|les sujets?|le sujet)(?![a-z])))/;
/** The generic label of a topic-ban turn of phrase (the issue never quotes the bible). */
const IMPOSED_PHRASE = 'tournure « ne parle jamais de… »';
/**
 * Safety lexicon hits in the injected content: only the A10.4 floor is an error (PII, sexual near a minor cue, real
 * threat, encouraging self-harm); the rest is allowed among friends since A10.3 (slurs/insults, first-person dark
 * humour) and only warned, for the human review.
 */
const FLOOR_FLAGS = new Set(['pii', 'minorsex', 'threat', 'selfharm']);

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
/** Health entries that are the audit's "suicide humour" (rule "prive-grave": a warning since A10.3). */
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
 */

/**
 * @typedef {object} LintResult
 * @property {string} personaId
 * @property {boolean} parsed
 * @property {Issue[]} errors
 * @property {Issue[]} warnings
 * @property {number} notes  items of "À éviter" (private notes, never injected, no blocking effect)
 * @property {number} rare  lore entries tagged [rare]
 * @property {Record<string, number>} words  per section
 * @property {number} quotes
 */

/**
 * The tags of a lore heading: `[rare]`, and the "[…]" tags the parser does not know (count only).
 * @param {string} heading text after "### "
 * @returns {{ rare: boolean, unknown: number, title: string }} title: the heading without any known tag
 */
function loreTags(heading) {
  const h = String(heading ?? '');
  let unknown = 0;
  for (const m of h.matchAll(TAG_ANY_RE)) if (!KNOWN_TAG_RE.test(m[1])) unknown++;
  const rare = h.search(RARE_RE) >= 0;
  const title = h.replace(TAG_ANY_RE, (all, inner) => (KNOWN_TAG_RE.test(inner) ? ' ' : all)).replace(/\s+/g, ' ').trim();
  return { rare, unknown, title };
}

/** A lore title as the prompt should show it: without the [rare] tag (whether or not the parser strips it). @param {string} t */
const cleanTitle = (t) => String(t ?? '').replace(new RegExp(RARE_RE.source, 'giu'), ' ').replace(/\s+/g, ' ').trim();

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
  const res = { personaId: c.personaId, parsed: false, errors, warnings, notes: 0, rare: 0, words: {}, quotes: 0 };
  const text = String(md ?? '').replace(/^﻿/, '').replace(/\r\n?/g, '\n');

  // ── raw scan: headings the parser ignores, lore subsections with their tags
  const fm = FRONT_RE.exec(text);
  const body = fm ? text.slice(fm[0].length) : text;
  /** @type {Map<string, number>} */
  const seen = new Map();
  /** @type {string|null} */
  let cur = null;
  /** @type {Record<string, string[]>} raw ### headings per section */
  const subHeads = {};
  /** @type {{ heading: string, lines: string[] }[]} raw lore subsections, in the parser's order */
  const rawLore = [];
  body.split('\n').forEach((line, i) => {
    const l = line.trim();
    const h2 = /^##(?!#)\s*(.*)$/.exec(l);
    if (h2) {
      const key = sectionKeyOf(h2[1]);
      cur = key;
      if (!key) err('titre-inconnu', `titre « ## » non reconnu ligne ${i + 1} (contenu ignoré par le moteur)`);
      else seen.set(key, (seen.get(key) ?? 0) + 1);
      if (key === 'aEviter' && /denylist|bloqu|filtr/.test(foldText(h2[1]))) {
        warn('a-eviter-libelle', 'le titre annonce encore une denylist : « À éviter » n\'est plus que des notes privées sans effet (A10.3)', ['À éviter']);
      }
      if (RARE_RE.test(l)) warn('rare-hors-lore', `[rare] ligne ${i + 1} sur un titre « ## » : seul un titre d'entrée de Lore le porte`);
      return;
    }
    if (/^#(?!#)\s/.test(l)) warn('titre-niveau1', `titre « # » ligne ${i + 1} : ignoré par le moteur`);
    const h3 = /^###\s+(.*)$/.exec(l);
    if (h3 && cur) {
      (subHeads[cur] ??= []).push(h3[1]);
      if (cur !== 'relations' && cur !== 'lore') warn('sous-titre', `« ### » ligne ${i + 1} hors Relations/Lore : lu comme du texte`, [SECTION_LABELS[cur]]);
      if (cur === 'lore') rawLore.push({ heading: h3[1].trim(), lines: [] });
      else if (loreTags(h3[1]).rare) warn('rare-hors-lore', `[rare] ligne ${i + 1} hors Lore : ignoré par le moteur`, [SECTION_LABELS[cur]]);
      return;
    }
    if (cur === 'lore' && rawLore.length) rawLore[rawLore.length - 1].lines.push(line);
  });
  for (const [k, n] of seen) if (n > 1) warn('titre-double', `section présente ${n} fois (fusionnée par le moteur)`, [SECTION_LABELS[k]]);

  // ── parse exactly like the runtime
  /** @type {Bible} */
  let bible;
  try {
    bible = parseBible(text);
  } catch (e) {
    err('front-matter', `bible illisible : ${e instanceof Error ? e.message.split('\n')[0] : 'erreur'}`);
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

  // ── lore (tags read on the raw headings, matched to the parsed entries by their text)
  const loreHeads = subHeads.lore ?? [];
  if (loreHeads.length > bible.lore.length) warn('lore-vide', `${loreHeads.length - bible.lore.length} entrée(s) sans titre ou sans texte : ignorée(s)`, ['Lore']);
  const rawPool = rawLore.map((s) => ({ ...loreTags(s.heading), text: s.lines.join('\n').replace(/\n{3,}/g, '\n\n').trim(), used: false }));
  let loreWords = 0;
  let parserReadsRare = false;
  bible.lore.forEach((l, i) => {
    const raw = rawPool.find((s) => !s.used && s.text === l.text);
    if (raw) raw.used = true;
    /** @type {unknown} */
    const parsedRare = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (l)).rare;
    const rare = typeof parsedRare === 'boolean' ? parsedRare : Boolean(raw?.rare);
    if (typeof parsedRare === 'boolean') {
      parserReadsRare = true;
      if (raw && raw.rare !== parsedRare) err('rare-moteur', `entrée n°${i + 1} : le moteur ne lit pas le tag [rare] comme le titre l'écrit`, ['Lore']);
    }
    if (rare) res.rare++;
    if (raw && raw.unknown > 0) warn('lore-tag-inconnu', `entrée n°${i + 1} : ${raw.unknown} tag(s) « […] » inconnu(s) (connus : mots-clés, personnes, rare) : lu(s) comme du titre`, ['Lore']);
    if (!cleanTitle(l.title)) warn('lore-titre', `entrée n°${i + 1} sans titre hors tags`, ['Lore']);
    if (!l.keywords.length) err('lore-mots-cles', `entrée n°${i + 1} sans [mots-clés: …] : jamais injectée`, ['Lore']);
    for (const p of l.persons) if (!c.personIds.has(p)) err('lore-personne', `entrée n°${i + 1} : personId « ${p} » absent de people.json`, ['Lore']);
    keywordChecks(l.keywords, `entrée n°${i + 1}`, 'Lore', warn);
    const n = countWords(l.text);
    loreWords += n;
    if (n > BUDGETS.lore) err('budget', `entrée n°${i + 1} : ${n} mots > ${BUDGETS.lore}`, ['Lore']);
  });
  res.words.lore = loreWords;
  if (res.rare > 0 && !parserReadsRare) {
    warn('rare-non-lu', `${res.rare} entrée(s) [rare] : src/persona/bible.js ne lit pas encore le tag (A11.3), elles sont injectées comme les autres`, ['Lore']);
  }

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
    ['Lore', bible.lore.map((l) => `${cleanTitle(l.title)}\n${l.text}`).join('\n')],
    ['Méta', bible.meta],
  ];
  // "Ne fait jamais": observed behaviour only (A10.3)
  const imposed = new Set();
  for (const m of foldText(bible.neFaitJamais).matchAll(new RegExp(IMPOSED_RE.source, 'g'))) imposed.add(m[1] ?? IMPOSED_PHRASE);
  if (imposed.size) {
    warn('ne-fait-jamais-impose', `${imposed.size} sujet(s) ou consigne(s) imposé(s) (${[...imposed].sort().join(', ')}) : n'y garder que des comportements observés (A10.3)`, ['Ne fait jamais']);
  }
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
  // safety lexicons, PII (no denylist: "À éviter" no longer feeds one, A10.3). Only the A10.4 floor is an error; the
  // rest (slurs among friends, first-person dark humour, private topics, age details) is allowed since A10.3 and only
  // warned so the human review sees it.
  for (const [label, txt] of injected) {
    if (!txt.trim()) continue;
    for (const line of txt.split('\n')) {
      if (!line.trim()) continue;
      for (const cat of localFlags(line, {})) {
        // self-harm: first-person dark humour passes (A10.4c), encouragement does not; the rule id of the first hit
        // tells them apart (a first-person hit masks an encouragement on the same line: still warned)
        const floor = FLOOR_FLAGS.has(cat) && !(cat === 'selfharm' && checkLocal(line, {}).rule === 'selfharm:first-person');
        (floor ? err : warn)(floor ? 'securite' : 'hors-plancher', `drapeau de sécurité « ${cat} » (${T.FLAG_LABELS[cat] ?? cat})${floor ? '' : ' : permis entre potes (A10.3), à relire'}`, [label]);
      }
      const topics = T.topicHits(line);
      for (const [topic, entry] of Object.entries(topics)) {
        const grave = (topic === 'health' && GRAVE_ENTRIES.has(String(entry))) || (topic === 'schoolWork' && T.isRegexEntry(String(entry)));
        warn(grave ? 'prive-grave' : 'prive', `sujet privé « ${T.TOPIC_LABELS[topic] ?? topic} » (mot-clé générique « ${entry} ») : permis (A10.3), à relire`, [label]);
      }
      if (T.hasAgeDetail(line)) warn('age', 'détail d\'âge (« N ans ») : permis (A10.3), à relire', [label]);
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

  // ── À éviter: private notes, counted. They have no runtime role (A10.3), yet the bible is a deployed runtime file
  // (data:pack ships bibles/*.md) and the persona runtime reads the section (src/persona/persona.js put it in the
  // bot's extraDeny until A10): the notes belong in data/bibles/_notes/<personaId>.md, which nothing loads or packs.
  res.notes = bible.aEviter.length;
  if (res.notes > 0) {
    warn('a-eviter-dans-bible', `${res.notes} note(s) privée(s) dans un fichier déployé et lu par le moteur : les garder dans data/bibles/_notes/${c.personaId}.md (jamais chargé ni déployé)`, ['À éviter']);
  }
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

module.exports = {
  SECTION_KEYS, SECTION_LABELS, RARE_RE, sectionKeyOf, countWords, loreTags, lintBible,
};

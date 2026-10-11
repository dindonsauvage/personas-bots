'use strict';
/**
 * Persona bible (SPEC §20 format, §10.2 use): `data/bibles/<personaId>.md`, French, written offline and reviewed (H4).
 *
 *   ---                                  front matter (BibleFrontmatterSchema)
 *   personaId: exemple
 *   …
 *   tics: "ah ouais | ah ouai ; genre"   optional: formulas under the tic quota, never injected (REPORT2 P1 item 7)
 *   ---
 *   ## Noyau / ## Voix / ## Humour / ## Ne fait jamais / ## Méta      free text
 *   ## Opinions     - sujet [mots-clés: a, b] : position (époque)
 *   ## Intérêts     - sujet [mots-clés: …]
 *   ## Relations    ### <personId> + text
 *   ## Lore         ### titre [mots-clés: …] [personnes: …] [rare] + text  ([rare]: optional, A11.3)
 *   ## À éviter     - terme ou sujet privé (never injected: it feeds the denylist)
 *
 * Headings are matched without case or accents, and a trailing note in parentheses is ignored
 * ("## Noyau (≤200 mots)"). Unknown sections are ignored.
 * selectBible picks what the prompt injects for the current window: ≤ 4 opinions and ≤ 2 lore entries whose
 * keywords occur in the current topic (G7: the last TOPIC_TURNS (10) turns, the others' lines for lore; lore about the
 * people present first), and the relations of the people present.
 * A `[rare]` lore entry (running gag, A11.3) needs a keyword in the last RECENT_TURNS (5) turns and only one gets in.
 * Pure: the text comes from the injected loader (AMENDMENTS A7.2).
 */
const { BibleFrontmatterSchema, parseOrThrow } = require('../data/schemas');
const { foldText } = require('../core/normalize');
const { estimateTokens } = require('../core/render');

/** @typedef {import('../types').Bible} Bible */
/** @typedef {import('../types').PersonId} PersonId */
/** @typedef {Bible['opinions'][number]} Opinion */
/**
 * A lore entry; `rare` (A11.3, heading suffix "[rare]") until src/types.js Bible carries the field.
 * @typedef {Bible['lore'][number] & { rare?: boolean }} LoreEntry
 */
/**
 * A formula of the person under the tic quota (front matter `tics`, REPORT2 P1 item 7): its spellings, the first
 * one being its id. PersonaRuntime measures its real rate on the person's replies and adds it to the quota (post
 * repetition.js) — never to the prompt: unlike the mined tics, the style card does not list it.
 * @typedef {{ id: string, forms: string[] }} BibleTic
 */
/** The parsed bible with its quota formulas (until src/types.js Bible carries the field). @typedef {Bible & { tics: BibleTic[] }} BibleWithTics */

/**
 * §10.2 limits. relationTokens 90 (A9.6): a relation is written in ≤ 60 words (dossier BUDGETS.relation), ≈ 90
 * tokens. rareLore 1 (A11.3): at most one `[rare]` lore entry per prompt (counted inside `lore`).
 */
const LIMITS = Object.freeze({ opinions: 4, relations: 6, lore: 2, relationTokens: 90, rareLore: 1 });
/** A11.3: a `[rare]` lore entry is injected only when one of its keywords is in the last RECENT_TURNS turns. */
const RECENT_TURNS = 5;
/**
 * G7 (G6 REPORT P1 item 7): the current topic — opinions and lore need a keyword in the last TOPIC_TURNS turns (lore:
 * the others' lines), not anywhere in the window (40 turns: old topics came back, topics got mixed); lore ≤ 2 (was 4).
 */
const TOPIC_TURNS = 10;

/** Folded heading → section key. */
const SECTION_KEYS = /** @type {const} */ ({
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
});

/** @typedef {typeof SECTION_KEYS[keyof typeof SECTION_KEYS]} SectionKey */

/** "[mots-clés: a, b]" / "[mots clés : …]" / "[personnes: …]" tags. */
const TAG_RE = /\[\s*(mots?[\s-]*cl[ée]s|personnes)\s*:\s*([^\]]*)\]/giu;
/**
 * A11.3: a lore heading may end with "[rare]" (any case, spaces allowed). Parsed into `rare` and kept out of the title;
 * selectBible injects such an entry only on a keyword in the recent turns, at most LIMITS.rareLore per prompt.
 */
const RARE_RE = /\[\s*rare\s*\]/giu;

/** @param {string} msg */
function bibleError(msg) {
  const err = new Error(`bible : ${msg}`);
  err.name = 'ConfigError';
  return err;
}

/**
 * Minimal YAML front matter: `key: value` lines, optional quotes, `#` comments.
 * @param {string} block
 * @returns {Record<string, string>}
 */
function parseFrontmatter(block) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const raw of block.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    const q = /^(["'])(.*)\1(?:\s+#.*)?$/.exec(v);
    if (q) v = q[2];
    else v = v.replace(/\s+#.*$/, '').trim();
    out[m[1]] = v;
  }
  return out;
}

/** @param {string} heading text after "## " */
function sectionKeyOf(heading) {
  const k = foldText(heading.replace(/\(.*\)\s*$/u, '')).replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim();
  return /** @type {Record<string, SectionKey>} */ (SECTION_KEYS)[k] ?? null;
}

/** @param {string} s */
const splitList = (s) => s.split(/[,;]/).map((x) => x.trim()).filter(Boolean);

/**
 * Removes the tags from a line and returns them.
 * @param {string} s
 * @returns {{ rest: string, keywords: string[], persons: string[], rare: boolean }}
 */
function takeTags(s) {
  /** @type {string[]} */
  const keywords = [];
  /** @type {string[]} */
  const persons = [];
  let rare = false;
  const rest = s
    .replace(TAG_RE, (_, kind, list) => {
      (foldText(kind).startsWith('personnes') ? persons : keywords).push(...splitList(list));
      return ' ';
    })
    .replace(RARE_RE, () => {
      rare = true;
      return ' ';
    });
  return { rest: rest.replace(/\s+/g, ' ').trim(), keywords, persons, rare };
}

/** @param {string[]} lines */
const textOf = (lines) => lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();

/** "- item" lines (continuation lines are appended to the previous item). @param {string[]} lines */
function listItems(lines) {
  /** @type {string[]} */
  const items = [];
  for (const l of lines) {
    const m = /^\s*[-*•]\s+(.*)$/.exec(l);
    if (m) items.push(m[1].trim());
    else if (l.trim() && items.length) items[items.length - 1] += ` ${l.trim()}`;
  }
  return items.filter(Boolean);
}

/**
 * "sujet [mots-clés: a, b] : position (époque)".
 * @param {string} item
 * @returns {Opinion|null}
 */
function parseOpinion(item) {
  const { rest, keywords } = takeTags(item);
  const m = /^(.*?)\s*:\s+(.*)$/su.exec(rest) ?? /^(.*?)\s*:(.*)$/su.exec(rest);
  const subject = (m ? m[1] : rest).trim();
  let position = (m ? m[2] : '').trim();
  /** @type {string|null} */
  let era = null;
  const e = /\s*\(([^()]*)\)\s*$/u.exec(position);
  if (e && e.index > 0) {
    era = e[1].trim() || null;
    position = position.slice(0, e.index).trim();
  }
  if (!subject) return null;
  return { subject, keywords: keywords.length ? keywords : [subject], position, era };
}

/**
 * "### heading" blocks inside a section.
 * @param {string[]} lines
 * @returns {{ heading: string, lines: string[] }[]}
 */
function subsections(lines) {
  /** @type {{ heading: string, lines: string[] }[]} */
  const out = [];
  for (const l of lines) {
    const m = /^###\s+(.*)$/.exec(l.trim());
    if (m) out.push({ heading: m[1].trim(), lines: [] });
    else if (out.length) out[out.length - 1].lines.push(l);
  }
  return out;
}

/**
 * Front matter `tics: "a | a2 ; b"`: formula groups separated by ";", spellings by "|" (REPORT2 P1 item 7: the
 * formulas the bot over-used, under the tic quota at their real rate). Empty groups are skipped; a spelling is
 * at most 40 characters, a group at most 8 spellings, at most 12 groups.
 * @param {string|undefined} raw
 * @returns {BibleTic[]}
 */
function parseTics(raw) {
  if (!raw) return [];
  /** @type {BibleTic[]} */
  const out = [];
  for (const group of raw.split(';')) {
    const forms = [...new Set(group.split('|').map((f) => f.trim().replace(/\s+/g, ' ')).filter((f) => f && f.length <= 40))].slice(0, 8);
    if (forms.length && !out.some((t) => t.id === forms[0])) out.push({ id: forms[0], forms });
    if (out.length >= 12) break;
  }
  return out;
}

/**
 * Parses a bible file (front matter validated with the §20 schema).
 * @param {string} md
 * @returns {BibleWithTics}
 */
function parseBible(md) {
  const text = String(md ?? '').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const fm = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  if (!fm) throw bibleError('front matter « --- » absent');
  const rawFront = parseFrontmatter(fm[1]);
  const front = parseOrThrow(BibleFrontmatterSchema, rawFront, 'bible (front matter)');

  /** @type {Partial<Record<SectionKey, string[]>>} */
  const sections = {};
  /** @type {string[]|null} */
  let cur = null;
  for (const line of text.slice(fm[0].length).split('\n')) {
    const h = /^##(?!#)\s*(.*)$/.exec(line.trim());
    if (h) {
      const key = sectionKeyOf(h[1]);
      cur = key ? (sections[key] ??= []) : null;
      continue;
    }
    cur?.push(line);
  }
  const lines = (/** @type {SectionKey} */ k) => sections[k] ?? [];

  /** @type {Record<PersonId, string>} */
  const relations = {};
  for (const s of subsections(lines('relations'))) {
    const id = s.heading.replace(/\(.*\)\s*$/u, '').trim().toLowerCase();
    const body = textOf(s.lines);
    if (id && body) relations[id] = body;
  }

  /** @type {BibleWithTics} */
  const bible = {
    front,
    noyau: textOf(lines('noyau')),
    voix: textOf(lines('voix')),
    humour: textOf(lines('humour')),
    neFaitJamais: textOf(lines('neFaitJamais')),
    opinions: listItems(lines('opinions')).map(parseOpinion).filter((o) => o !== null),
    interets: listItems(lines('interets')).map((item) => {
      const { rest, keywords } = takeTags(item);
      const subject = rest.replace(/\s*:.*$/su, '').trim();
      return { subject, keywords: keywords.length ? keywords : [subject] };
    }).filter((i) => i.subject),
    relations,
    lore: subsections(lines('lore')).map((s) => {
      const { rest, keywords, persons, rare } = takeTags(s.heading);
      /** @type {LoreEntry} */
      const entry = { title: rest, keywords, persons: persons.map((p) => p.toLowerCase()), text: textOf(s.lines), rare };
      return entry;
    }).filter((l) => l.title && l.text),
    meta: textOf(lines('meta')),
    aEviter: listItems(lines('aEviter')),
    tics: parseTics(rawFront.tics),
  };
  return bible;
}

// ───────────────────────────── selection for the prompt ─────────────────────────────

/** @type {Map<string, RegExp>} */
const KEYWORD_RES = new Map();

/** Whole-word test of a keyword (folded) in folded text. @param {string} keyword @returns {RegExp|null} */
function keywordRe(keyword) {
  const k = foldText(keyword).trim();
  if (k.length < 2) return null;
  let re = KEYWORD_RES.get(k);
  if (!re) {
    const src = k.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&').replace(/\s+/g, '\\s+');
    re = new RegExp(`(?<![\\p{L}\\p{N}])${src}(?![\\p{L}\\p{N}])`, 'u');
    KEYWORD_RES.set(k, re);
  }
  return re;
}

/**
 * Number of distinct keywords present in the folded window.
 * @param {readonly string[]} keywords
 * @param {string} windowFolded
 */
function keywordHits(keywords, windowFolded) {
  let n = 0;
  for (const k of new Set(keywords)) if (keywordRe(k)?.test(windowFolded)) n++;
  return n;
}

/**
 * Cuts a text to about `maxTokens` (chars / 3.6) on a word boundary.
 * @param {string} s
 * @param {number} maxTokens
 */
function clipTokens(s, maxTokens) {
  const flat = s.replace(/\s+/g, ' ').trim();
  if (estimateTokens(flat) <= maxTokens) return flat;
  const cut = flat.slice(0, Math.floor(maxTokens * 3.6) - 1);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > cut.length / 2 ? cut.slice(0, sp) : cut).replace(/[\s,;:.]+$/u, '')}…`;
}

/**
 * @typedef {object} BibleSelection
 * @property {Opinion[]} opinions  ≤ 4, by keyword hits
 * @property {{ personId: PersonId, text: string }[]} relations  ≤ 6, in `peopleInWindow` order, ≤ LIMITS.relationTokens (90) tokens each
 * @property {LoreEntry[]} lore  ≤ 2 (G7), keyword match required, entries about the people present first; at most
 *   LIMITS.rareLore (1) `[rare]` entry, and only when one of its keywords is in the last RECENT_TURNS turns (A11.3)
 */

/**
 * @typedef {object} SelectOptions
 * @property {readonly PersonId[]} peopleInWindow  people present, addressee first
 * @property {string} windowFolded  folded text of the prompt window
 * @property {string} [recentFolded]  folded text of the window's last RECENT_TURNS (5) turns (promptBuilder
 *   recentFoldedOf: the persona's own lines left out): the only text a `[rare]` lore entry's keywords are matched
 *   against (A11.3); absent → no rare entry
 * @property {string} [topicFolded]  G7: folded text of the last TOPIC_TURNS turns: the opinions' keywords are matched
 *   against it; absent → windowFolded
 * @property {string} [loreFolded]  G7: the same turns without the persona's own lines: the other lore entries' keywords
 *   are matched against it; absent → windowFolded
 */

/**
 * §10.2: what the prompt injects for this window.
 * @param {Bible} bible
 * @param {SelectOptions} o
 * @returns {BibleSelection}
 */
function selectBible(bible, { peopleInWindow, windowFolded, recentFolded = '', topicFolded, loreFolded }) {
  const folded = foldText(windowFolded ?? '');
  const recent = foldText(recentFolded ?? '');
  const topic = topicFolded === undefined ? folded : foldText(topicFolded);
  const loreText = loreFolded === undefined ? folded : foldText(loreFolded);
  const present = new Set(peopleInWindow);

  const opinions = bible.opinions
    .map((o, i) => ({ o, i, hits: keywordHits(o.keywords, topic) }))
    .filter((x) => x.hits > 0)
    .sort((a, b) => b.hits - a.hits || a.i - b.i)
    .slice(0, LIMITS.opinions)
    .map((x) => x.o);

  /** @type {{ personId: PersonId, text: string }[]} */
  const relations = [];
  for (const pid of peopleInWindow) {
    if (relations.length >= LIMITS.relations) break;
    if (pid === bible.front.personId || relations.some((r) => r.personId === pid)) continue;
    const text = bible.relations[pid];
    if (text) relations.push({ personId: pid, text: clipTokens(text, LIMITS.relationTokens) });
  }

  // A11.3: a [rare] entry (running gag) is matched against the recent turns only, and one at most gets in
  const ranked = /** @type {LoreEntry[]} */ (bible.lore)
    .map((l, i) => ({ l, i, rare: l.rare === true, people: l.persons.filter((p) => present.has(p)).length }))
    .map((x) => ({ ...x, hits: keywordHits(x.l.keywords, x.rare ? recent : loreText) }))
    .filter((x) => x.hits > 0)
    .sort((a, b) => Number(b.people > 0) - Number(a.people > 0) || b.hits - a.hits || b.people - a.people || a.i - b.i);
  /** @type {LoreEntry[]} */
  const lore = [];
  let rares = 0;
  for (const x of ranked) {
    if (lore.length >= LIMITS.lore) break;
    if (x.rare && rares++ >= LIMITS.rareLore) continue;
    lore.push(x.l);
  }

  return { opinions, relations, lore };
}

module.exports = { parseBible, parseTics, selectBible, parseFrontmatter, keywordHits, clipTokens, sectionKeyOf, LIMITS, RECENT_TURNS, TOPIC_TURNS };

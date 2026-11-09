'use strict';
/**
 * People directory (SPEC §4, §20): user ids ↔ personId ↔ personaId ↔ labels ↔ aliases ↔ twin.
 * Identity is by id only (people.json, human-confirmed at H2); names are matched in text, never trusted as ids.
 *
 * Labels (§6.3), for a viewer persona V:
 *   V's own bot "Prénom (toi)", V's twin "Prénom (le vrai)", other persona bots "Prénom" (G15: their plain first name;
 *   the neutral render, viewer null, keeps "Prénom (bot)"), humans "Prénom" (or displayFallback, or a sanitized
 *   nickname), external bots "[bot Name]". viewText applies the same labels to the "Prénom (bot)" written in a text.
 * A shot viewer is a person (`{ personId }`): that person's own lines get "(toi)" (§10.3).
 */
const { PeopleFileSchema, parseOrThrow } = require('../data/schemas');
const { foldPair, foldText } = require('./normalize');
const { compileLexicons } = require('./lexicons');

/** @typedef {import('../types').Person} Person */
/** @typedef {import('../types').PeopleFile} PeopleFile */
/** @typedef {import('../types').PersonId} PersonId */
/** @typedef {import('../types').PersonaId} PersonaId */
/** @typedef {import('../types').TurnAuthor} TurnAuthor */
/** @typedef {import('../types').Turn} Turn */

/**
 * What People needs from a persona config (PersonaConfig satisfies it).
 * @typedef {object} PersonaLike
 * @property {string} id
 * @property {string|null} [personId]
 * @property {string[]} [botAliases]
 * @property {{ botUserId?: string|null }} [discord]
 */

/**
 * Whose eyes a label is written for: a persona id (live prompt), a person (shots), or null (neutral). `twinsHere`
 * (People.twinsHereIn): the persona bots whose human is in the same window — those keep « Prénom (bot) ».
 * @typedef {PersonaId | { personaId?: PersonaId|null, personId?: PersonId|null, twinsHere?: ReadonlySet<PersonaId>|null }
 *   | null | undefined} Viewer
 */

/**
 * @typedef {object} NameMatch
 * @property {PersonId} personId
 * @property {number} start  index in foldText(input)
 * @property {number} end  exclusive
 * @property {boolean} vocative  start or end of a sentence, or right before "," "?" "!" (§7.1); a hint only,
 *   addressing applies its own position rules
 * @property {boolean} thirdPerson  followed by third-person grammar (il, elle, a, est, avait…): a reference
 * @property {'word'|'case'|'vocativeOnly'} m  mode of the alias that matched
 */

const LEX = compileLexicons();
const WORD_CHAR = /[\p{L}\p{N}]/u;
const MAX_REMEMBERED = 5000;
const DAY_MS = 86_400_000;

/** Words that may precede a vocative name at the start of a sentence ("eh camille", "oh bah camille"). */
const LEAD_INTERJECTIONS = new Set([
  'yo', 'wesh', 'eh', 'he', 'oh', 'ho', 'hey', 'ah', 'bah', 'ben', 'bon', 'mais', 'oui', 'ouais', 'non', 'nan', 'merci',
  'stp', 'svp', 'dis', 'tiens', 'ok', 'okay', 'salut', 'slt', 'coucou', 'cc', 'bonjour', 'bjr', 'bonsoir', 'bsr', 'allo',
  'alors', 'allez', 'aller', 'hello', 're', 'ptn', 'putain', 'frero', 'gros', 'mec', 'ow', 'oe', 'et', 'toi',
]);
/** Words that may follow a vocative name at the end of a message ("viens camille stp", "bien joué camille mdr"). */
const TAIL_INTERJECTIONS = new Set(['stp', 'svp', 'pls', 'merci', 'frero', 'frere', 'gros', 'mec', 'wesh', 'quoi', 'hein', 'la', 'non', 'oh']);
const THIRD_PERSON = /^\s*,?\s*(?:il|elle|a|est|avait|etait|va|fait|dit|sera|serait|aurait)(?![\p{L}\p{N}])/u;

/** @param {string} s @param {number} i */
function isBoundary(s, i) {
  return i < 0 || i >= s.length || !WORD_CHAR.test(s[i]);
}

/** @param {string} s */
function words(s) {
  return s.split(/[^\p{L}\p{N}']+/u).filter(Boolean);
}

/** Control, zero-width, bidi and BOM characters (built from code points so the source stays plain ASCII). */
const INVISIBLE = new RegExp(`[${[[0x00, 0x1f], [0x7f, 0x7f], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x206f], [0xfeff, 0xfeff]]
  .map(([a, b]) => `${String.fromCharCode(a)}-${String.fromCharCode(b)}`).join('')}]`, 'g');

/**
 * Display name as it may appear in a label: no control or zero-width characters, no markup or
 * characters of the transcript format, at most 24 characters. Parentheses go too, so that a nickname
 * cannot pose as a label suffix ("Camille (le vrai)", "Léa (bot)").
 * @param {string|null|undefined} s
 */
function sanitizeName(s) {
  const t = String(s ?? '')
    .normalize('NFC')
    .replace(INVISIBLE, '')
    .replace(/[[\]()@#:↪«»`*_~|<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return [...t].slice(0, 24).join('').trim();
}

/**
 * Vocative position (§7.1): only interjections between the start of the sentence and the name, or only
 * punctuation, emojis, laughs and a few tail words between it and the end of the message (or a "!" "?"),
 * or the name directly followed by "," "?" "!".
 * @param {string} folded
 * @param {number} start
 * @param {number} end
 */
function isVocative(folded, start, end) {
  const after = folded.slice(end);
  const next = after.trimStart()[0];
  if (next === ',' || next === '?' || next === '!') return true;
  const sentence = folded.slice(0, start).split(/[.!?\n]/).pop() ?? '';
  const lead = words(sentence);
  if (lead.length === 0 || (lead.length <= 2 && lead.every((w) => LEAD_INTERJECTIONS.has(w)))) return true;
  // A "." does not end the vocative zone: "j'ai vu camille. il…" is a reference.
  const tail = words(after.split(/[!?\n]/)[0]);
  return tail.length <= 2 && tail.every((w) => TAIL_INTERJECTIONS.has(w) || LEX.isLaughToken(w));
}

/**
 * Keeps the longest of overlapping matches (two persons sharing the exact same span are both kept: ambiguous).
 * @template {{ start: number, end: number }} M
 * @param {M[]} found
 * @param {(m: M) => string} who
 * @returns {M[]}
 */
function pruneOverlaps(found, who) {
  const sorted = [...found].sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  /** @type {M[]} */
  const kept = [];
  for (const m of sorted) {
    const clash = kept.find((k) => m.start < k.end && m.end > k.start);
    if (!clash) kept.push(m);
    else if (clash.start === m.start && clash.end === m.end && who(clash) !== who(m) && !kept.some((k) => k.start === m.start && who(k) === who(m))) kept.push(m);
  }
  return kept;
}

/**
 * Occurrences of `needle` in `hay` on word boundaries; a name stretched by repeating its last letter
 * ("alexx", folded from "alexxxx") still matches.
 * @param {string} hay text searched (folded or case-preserving)
 * @param {string} folded folded text, same length as hay
 * @param {string} needle
 * @returns {{ start: number, end: number }[]}
 */
function occurrences(hay, folded, needle) {
  /** @type {{ start: number, end: number }[]} */
  const out = [];
  if (!needle) return out;
  const lastIsWord = WORD_CHAR.test(needle[needle.length - 1]);
  const firstIsWord = WORD_CHAR.test(needle[0]);
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + 1)) {
    let end = i + needle.length;
    if (lastIsWord) {
      const last = folded[end - 1];
      while (end < folded.length && folded[end] === last) end++;
    }
    if ((!firstIsWord || isBoundary(folded, i - 1)) && (!lastIsWord || isBoundary(folded, end))) out.push({ start: i, end });
  }
  return out;
}

/**
 * @param {string|undefined} s ISO date or date-time
 * @param {boolean} isEnd a date-only end bound includes that whole day
 */
function parseBound(s, isEnd) {
  if (s === undefined) return isEnd ? Infinity : -Infinity;
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return NaN;
  return isEnd && /^\d{4}-\d{2}-\d{2}$/.test(s) ? ms + DAY_MS : ms;
}

/**
 * @param {Viewer} v
 * @returns {{ personaId: PersonaId|null, personId: PersonId|null, twinsHere: ReadonlySet<PersonaId>|null }}
 */
function viewerOf(v) {
  if (!v) return { personaId: null, personId: null, twinsHere: null };
  if (typeof v === 'string') return { personaId: v, personId: null, twinsHere: null };
  return { personaId: v.personaId ?? null, personId: v.personId ?? null, twinsHere: v.twinsHere ?? null };
}

class People {
  /**
   * @param {PeopleFile} file validated people.json
   * @param {readonly PersonaLike[]} [personas]
   */
  constructor(file, personas = []) {
    /** @type {Map<PersonId, Person>} */
    this.persons = new Map(file.persons.map((p) => [p.personId, p]));
    /** @type {Map<string, PersonId>} */
    this.byUserId = new Map();
    for (const p of file.persons) for (const u of p.userIds) this.byUserId.set(u, p.personId);
    /** @type {{ userId: string, from: number, to: number, personId: PersonId }[]} */
    this.ranges = file.persons.flatMap((p) => (p.idRanges ?? []).map((r) => ({
      userId: r.userId, from: parseBound(r.from, false), to: parseBound(r.to, true), personId: p.personId,
    })));
    /** @type {Set<string>} */
    this.extBots = new Set([...file.thirdPartyBotIds, ...file.legacyPersonaBotIds]);
    /** @type {Map<PersonaId, PersonaLike>} */
    this.personas = new Map(personas.map((p) => [p.id, p]));
    /** @type {Map<string, PersonaId>} */
    this.botUsers = new Map();
    /** @type {Map<PersonaId, string>} */
    this.botUserOf = new Map();
    for (const p of personas) if (p.discord?.botUserId) this.registerBotUser(p.id, p.discord.botUserId);
    /** @type {Map<string, string>} */
    this.names = new Map();
    /** @type {RegExp|null|undefined} G15: the « Prénom (bot) » matcher of viewText (botLabelRe), built once */
    this.botLabelCache = undefined;
    /** @type {Map<string, PersonaId>|undefined} G15: display name → persona, for viewText */
    this.botLabelNames = undefined;

    const firstNames = new Map();
    for (const p of file.persons) {
      const k = foldText(p.firstName.trim());
      firstNames.set(k, (firstNames.get(k) ?? 0) + 1);
    }
    /** @type {Map<PersonId, string>} */
    this.displayNames = new Map(file.persons.map((p) => {
      const first = p.firstName.trim();
      const shared = (firstNames.get(foldText(first)) ?? 0) > 1;
      return [p.personId, (shared && p.displayFallback?.trim()) || first || p.displayFallback?.trim() || p.personId];
    }));

    /** @type {{ personId: PersonId, m: 'word'|'case'|'vocativeOnly', folded: string, cased: string }[]} */
    this.aliases = [];
    for (const p of file.persons) {
      for (const al of p.aliases) {
        const { folded, cased } = foldPair(al.a.trim());
        if (folded) this.aliases.push({ personId: p.personId, m: al.m, folded, cased });
      }
    }

    /** @type {{ personaId: PersonaId, folded: string }[]} */
    this.botAliases = [];
    for (const p of personas) {
      const first = this.twinOf(p.id)?.firstName.trim();
      const f = first ? foldText(first) : '';
      const implicit = f.length >= 2 ? [`bot ${f}`, `${f} bot`, `${f}-bot`, `${f} (bot)`, `faux ${f}`] : [];
      const all = new Set([...(p.botAliases ?? []).map((a) => foldText(a.trim())), ...implicit]);
      for (const folded of all) if (folded) this.botAliases.push({ personaId: p.id, folded });
    }
  }

  /**
   * @param {unknown} peopleJson parsed people.json (validated here), or null when the file does not exist yet
   * @param {readonly PersonaLike[]} [personaConfigs]
   * @returns {People}
   */
  static load(peopleJson, personaConfigs = []) {
    /** @type {PeopleFile} */
    const file = peopleJson === null || peopleJson === undefined
      ? { version: 1, persons: [], thirdPartyBotIds: [], legacyPersonaBotIds: [] }
      : parseOrThrow(PeopleFileSchema, peopleJson, 'people.json');
    return new People(file, personaConfigs);
  }

  // ───────────── identity ─────────────

  /**
   * By id only. `ts` resolves `idRanges` (e.g. Discord's shared "Deleted User" id, by date range).
   * A human's personaId is null here (see personaOfPerson); a persona bot's personId is its twin's.
   * @param {string} userId
   * @param {number} [ts] UTC ms of the message
   * @returns {{ kind: 'human'|'persona'|'extbot'|'unknown', personId: PersonId|null, personaId: PersonaId|null }}
   */
  classify(userId, ts) {
    const personaId = this.botUsers.get(userId);
    if (personaId) return { kind: 'persona', personId: this.twinOf(personaId)?.personId ?? null, personaId };
    let personId = this.byUserId.get(userId) ?? null;
    if (!personId && ts !== undefined) {
      personId = this.ranges.find((r) => r.userId === userId && ts >= r.from && ts < r.to)?.personId ?? null;
    }
    if (personId) return { kind: 'human', personId, personaId: null };
    if (this.extBots.has(userId)) return { kind: 'extbot', personId: null, personaId: null };
    return { kind: 'unknown', personId: null, personaId: null };
  }

  /** @param {PersonId} personId @returns {Person|null} */
  person(personId) {
    return this.persons.get(personId) ?? null;
  }

  /** @param {PersonId} personId @returns {PersonaId|null} */
  personaOfPerson(personId) {
    const fromPerson = this.persons.get(personId)?.personaId;
    if (fromPerson) return fromPerson;
    for (const p of this.personas.values()) if (p.personId === personId) return p.id;
    return null;
  }

  /** The human a persona imitates. @param {PersonaId} personaId @returns {Person|null} */
  twinOf(personaId) {
    for (const p of this.persons.values()) if (p.personaId === personaId) return p;
    const pid = this.personas.get(personaId)?.personId;
    return pid ? this.persons.get(pid) ?? null : null;
  }

  /** @param {PersonaId} personaId @param {string} userId */
  registerBotUser(personaId, userId) {
    const previous = this.botUserOf.get(personaId);
    if (previous && previous !== userId) this.botUsers.delete(previous);
    this.botUsers.set(userId, personaId);
    this.botUserOf.set(personaId, userId);
  }

  /** @param {PersonaId} personaId @returns {string|null} */
  botUserIdOf(personaId) {
    return this.botUserOf.get(personaId) ?? null;
  }

  /** @returns {PersonaId[]} */
  personaIds() {
    return [...this.personas.keys()];
  }

  /**
   * Remembers the display name of a user, used only for users outside people.json (§6.3 "sanitized nickname").
   * @param {string} userId
   * @param {string|null|undefined} name
   */
  rememberName(userId, name) {
    const clean = sanitizeName(name);
    if (!clean || this.names.get(userId) === clean) return;
    this.names.delete(userId);
    this.names.set(userId, clean);
    if (this.names.size > MAX_REMEMBERED) this.names.delete(/** @type {string} */ (this.names.keys().next().value));
  }

  // ───────────── labels ─────────────

  /** First name, or displayFallback when two persons share it. @param {PersonId} personId */
  displayName(personId) {
    return this.displayNames.get(personId) ?? personId;
  }

  /**
   * G15 (live test 2026-10-20: the bots called each other « bot », the prompt labelled them « Prénom (bot) »): a viewer
   * (a persona, or a shot's person) reads another persona bot under its plain first name, like the person it imitates;
   * its own bot stays « Prénom (toi) »; only the neutral render (viewer null: summaries, the memory call's legend, the
   * mention text core/normalize.js stores) keeps « Prénom (bot) », so that what a bot wrote is still told apart there.
   * G15 review (test server: a bot and its human read under one first name, who asked and who answered got mixed up):
   * a bot whose human is in the same window (viewer.twinsHere) keeps « Prénom (bot) ».
   * @param {PersonaId} personaId @param {Viewer} [viewer]
   */
  personaLabel(personaId, viewer) {
    const twin = this.twinOf(personaId);
    const name = twin ? this.displayName(twin.personId) : personaId;
    const v = viewerOf(viewer);
    if (v.personaId === personaId) return `${name} (toi)`;
    return (v.personaId || v.personId) && !v.twinsHere?.has(personaId) ? name : `${name} (bot)`;
  }

  /**
   * G15 review: the persona bots (other than the viewer's own) whose human wrote one of `turns` while the bot is there
   * too — it wrote one of them, or a text mentions its account (« Prénom (bot) ») —: under the same first name, the two
   * would be one person to the viewer. Empty without such a pair (the teacher-forced eval: no persona bot writes).
   * @param {readonly Turn[]} turns @param {Viewer} [viewer]
   * @returns {Set<PersonaId>}
   */
  twinsHereIn(turns, viewer) {
    const self = viewerOf(viewer).personaId;
    /** @type {Set<PersonaId>} */
    const humans = new Set();
    /** @type {Set<PersonaId>} */
    const bots = new Set();
    let mentions = '';
    for (const t of turns) {
      if (t.deleted || t.isCommand) continue;
      const a = t.author;
      if (a.kind === 'human' && a.personId) {
        const p = this.personaOfPerson(a.personId);
        if (p && p !== self) humans.add(p);
      } else if (a.kind === 'persona' && a.personaId && a.personaId !== self && t.teacherForced !== true) bots.add(a.personaId);
      if (String(t.text ?? '').includes('(bot)')) mentions += ` ${t.text} /`;
    }
    /** @type {Set<PersonaId>} */
    const out = new Set();
    if (!humans.size) return out;
    const re = mentions ? this.botLabelRe() : null;
    if (re) for (const m of mentions.matchAll(re)) { const p = this.botLabelNames?.get(m[1]); if (p) bots.add(p); }
    for (const p of humans) if (bots.has(p)) out.add(p);
    return out;
  }

  /**
   * G15: a text as a viewer reads it. The neutral label of a persona bot written in a text — the « @Prénom (bot) » of a
   * mention of its account (Turn.text, core/normalize.js), « Prénom (bot) » in a summary or a memory line — becomes the
   * viewer's label of it: « Prénom (toi) » for its own bot, « Prénom » for another one. A neutral viewer (null) reads
   * the text as written.
   * @param {string} text @param {Viewer} [viewer]
   * @returns {string}
   */
  viewText(text, viewer) {
    const s = String(text ?? '');
    const v = viewerOf(viewer);
    if ((!v.personaId && !v.personId) || !s.includes('(bot)')) return s;
    const re = this.botLabelRe();
    if (!re) return s;
    return s.replace(re, (m, /** @type {string} */ name) => {
      const p = this.botLabelNames?.get(name);
      if (p && p === v.personaId) return `${name} (toi)`;
      return p && v.twinsHere?.has(p) ? m : name;
    });
  }

  /**
   * « Prénom (bot) » of every persona (its neutral label), longest name first; null without personas.
   * @returns {RegExp|null}
   */
  botLabelRe() {
    if (this.botLabelCache !== undefined) return this.botLabelCache;
    /** @type {Map<string, PersonaId>} */
    const names = new Map();
    for (const id of this.personas.keys()) {
      const twin = this.twinOf(id);
      names.set(twin ? this.displayName(twin.personId) : id, id);
    }
    for (const p of this.persons.values()) if (p.personaId && !names.has(this.displayName(p.personId))) names.set(this.displayName(p.personId), p.personaId);
    this.botLabelNames = names;
    const alts = [...names.keys()].filter(Boolean).sort((a, b) => b.length - a.length).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    this.botLabelCache = alts.length ? new RegExp(`(?<![\\p{L}\\p{N}])(${alts.join('|')}) \\(bot\\)`, 'gu') : null;
    return this.botLabelCache;
  }

  /** @param {PersonId} personId @param {Viewer} [viewer] */
  personLabel(personId, viewer) {
    const v = viewerOf(viewer);
    const name = this.displayName(personId);
    if (v.personId === personId) return `${name} (toi)`;
    if (v.personaId && this.personaOfPerson(personId) === v.personaId) return `${name} (le vrai)`;
    return name;
  }

  /**
   * @param {string} userId
   * @param {Viewer} [viewerPersonaId]
   */
  label(userId, viewerPersonaId) {
    const c = this.classify(userId);
    if (c.kind === 'persona' && c.personaId) return this.personaLabel(c.personaId, viewerPersonaId);
    if (c.kind === 'human' && c.personId) return this.personLabel(c.personId, viewerPersonaId);
    const name = this.names.get(userId);
    if (c.kind === 'extbot') return `[bot ${name ?? 'externe'}]`;
    return name ?? 'Inconnu';
  }

  /**
   * Label of a Turn's author. Uses the author's resolved ids, so a date-ranged identity or a sim
   * teacher-forced turn (a human relabelled as his persona) is labelled correctly.
   * @param {TurnAuthor} author
   * @param {Viewer} [viewer]
   */
  authorLabel(author, viewer) {
    if (author.personaId && author.kind !== 'human' && author.kind !== 'extbot') return this.personaLabel(author.personaId, viewer);
    if (author.personId) return this.personLabel(author.personId, viewer);
    if (author.kind === 'extbot') return `[bot ${this.names.get(author.id) ?? 'externe'}]`;
    return this.label(author.id, viewer);
  }

  // ───────────── names in text ─────────────

  /**
   * Plain aliases of persons in a text (§7.1). `m:'case'` aliases (e.g. "JO") need the case: pass the
   * normalized text itself, or an already folded text plus `caseKept`, the same text folded without
   * lowercasing (same length, char for char). Spans covered by a bot alias ("faux camille", "camille (bot)")
   * are not names of the human.
   * Every match is returned, `vocativeOnly` aliases included, with this module's `vocative` hint
   * (AMENDMENTS A7.3): filtering is the caller's job (core/addressing.js keeps a `vocativeOnly` alias only at a
   * vocative position by its own rules, e.g. names joined by "et" share one: "camille et sam vous venez ?").
   * @param {string} text
   * @param {string} [caseKept]
   * @returns {NameMatch[]} positions in foldText(text)
   */
  matchNames(text, caseKept) {
    const pair = foldPair(text);
    const folded = pair.folded;
    const keptCase = caseKept === undefined ? null : foldPair(caseKept).cased;
    const cased = keptCase !== null && keptCase.length === folded.length && keptCase.toLowerCase() === folded ? keptCase : pair.cased;
    const botSpans = this.findBotAliases(folded);
    /** @type {NameMatch[]} */
    const found = [];
    for (const al of this.aliases) {
      const hay = al.m === 'case' ? cased : folded;
      for (const { start, end } of occurrences(hay, folded, al.m === 'case' ? al.cased : al.folded)) {
        if (botSpans.some((s) => start < s.end && end > s.start)) continue;
        found.push({ personId: al.personId, start, end, vocative: isVocative(folded, start, end), thirdPerson: THIRD_PERSON.test(folded.slice(end)), m: al.m });
      }
    }
    return pruneOverlaps(found, (m) => m.personId);
  }

  /**
   * Bot aliases (persona `botAliases` plus "bot <prénom>", "<prénom> bot", "<prénom>-bot", "<prénom> (bot)",
   * "faux <prénom>"). The "le bot" rule needs the transcript and belongs to addressing.
   * @param {string} text
   * @returns {{ personaId: PersonaId, start: number, end: number }[]} positions in foldText(text)
   */
  matchBotAliases(text) {
    return this.findBotAliases(foldText(text));
  }

  /** @param {string} folded */
  findBotAliases(folded) {
    /** @type {{ personaId: PersonaId, start: number, end: number }[]} */
    const found = [];
    for (const b of this.botAliases) {
      for (const span of occurrences(folded, folded, b.folded)) found.push({ personaId: b.personaId, ...span });
    }
    return pruneOverlaps(found, (m) => m.personaId);
  }

  /**
   * "@Name" written by a persona → the Discord user to mention (§14 step 11). "Camille (bot)" or a bot alias
   * gives the persona's bot account; a first name or alias gives the human. Ambiguous or unknown → null.
   * G15: the persona reads the other bots under their plain first names (personaLabel), so a plain name may mean the
   * bot: with `prefer` (the user ids the reply is about, most relevant first: the author answered, then the latest
   * speakers), the first of the person's accounts — the human's or his persona bot's — found there wins; none found: the
   * human, as before.
   * @param {string} name
   * @param {{ prefer?: readonly string[] }} [o]
   * @returns {{ userId: string, kind: 'human'|'persona' } | null}
   */
  resolveOutputMention(name, o = {}) {
    const raw = String(name ?? '').trim().replace(/^@+/, '').trim();
    if (!raw) return null;
    const f = foldText(raw);
    let personaIds = [...new Set(this.botAliases.filter((b) => b.folded === f).map((b) => b.personaId))];
    const botForm = /^(.+?)\s*\(\s*bot\s*\)$/u.exec(f);
    if (!personaIds.length && botForm) {
      personaIds = [...new Set(this.personIdsNamed(botForm[1]).map((pid) => this.personaOfPerson(pid)).filter((x) => x !== null))];
    }
    if (personaIds.length || botForm) {
      if (personaIds.length !== 1) return null;
      const userId = this.botUserOf.get(personaIds[0]);
      return userId ? { userId, kind: 'persona' } : null;
    }
    const pids = this.personIdsNamed(f);
    if (pids.length !== 1) return null;
    const humanIds = this.persons.get(pids[0])?.userIds ?? [];
    if (o.prefer?.length) {
      const persona = this.personaOfPerson(pids[0]);
      const botId = persona ? this.botUserOf.get(persona) ?? null : null;
      for (const id of o.prefer) {
        if (humanIds.includes(id)) break;
        if (botId !== null && id === botId) return { userId: botId, kind: 'persona' };
      }
    }
    const userId = humanIds[0];
    return userId ? { userId, kind: 'human' } : null;
  }

  /** @param {string} folded @returns {PersonId[]} */
  personIdsNamed(folded) {
    /** @type {Set<PersonId>} */
    const out = new Set();
    for (const p of this.persons.values()) {
      if (p.personId === folded || foldText(p.firstName.trim()) === folded || foldText(this.displayName(p.personId)) === folded) out.add(p.personId);
    }
    for (const al of this.aliases) if (al.folded === folded) out.add(al.personId);
    return [...out];
  }
}

module.exports = { People, sanitizeName, isVocative };

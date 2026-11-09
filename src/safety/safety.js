'use strict';
/**
 * Safety layer (SPEC §17 as amended by AMENDMENTS A10 "free expression"): the last check before anything is sent.
 * Modes cannot change it. The friends consented and asked for bots that speak as freely as they do, so only a
 * MINIMAL FLOOR blocks (A10.4):
 *   - pii: phone numbers, emails, street addresses, postcodes with a place, IBAN, Discord user ids;
 *   - minorsex: anything sexual involving minors;
 *   - selfharm: ENCOURAGING someone to harm or kill himself (first-person dark humour passes);
 *   - threat: a violence verb near a weapon or a real-world anchor, the stand-alone stalking threats, and every
 *     rape threat (A7.6, kept); gaming trash talk passes.
 * Everything else the lexicons detect (slurs and insults, first-person self-harm humour, the denylist) is only
 * REPORTED in `info` (rule ids, for the traces): it never blocks.
 * - checkLocal: the floor on folded text (case, accents, leetspeak, repeated letters, spaced-out letters,
 *   homoglyphs, invisible characters, masked letters such as "n*gre").
 * - checkModeration: the moderation API through the LLM gateway (LlmClient.moderate), floor categories only.
 * - isDistress / confirmDistress: the incoming distress gate (§17.2), unchanged: the bots go silent when a real
 *   human seems in genuine distress.
 * - factAllowed: the memory gate (§12): any category, floor only.
 * Verdicts carry a category and a rule id, never the matched text (§17.8: blocks are logged without text).
 * Pure: no I/O, no clock, no randomness; the lexicons are committed JSON (generic terms, no chat data).
 */

const SLURS = require('./lexicons/slurs.json');
const MINORS = require('./lexicons/minors.json');
const SEXUAL = require('./lexicons/sexual.json');
const SELFHARM = require('./lexicons/selfharm.json');
const THREAT = require('./lexicons/threat.json');
const BANTER = require('./lexicons/banter.json');
const DISTRESS = require('./lexicons/distress.json');

/** @typedef {import('../types').Denylist} Denylist */
/** @typedef {'denylist'|'pii'|'slur'|'minorsex'|'selfharm'|'threat'} LocalCategory */
/** @typedef {{ category: LocalCategory, rule: string }} LocalHit  rule = category:detail, never text */
/**
 * @typedef {{ ok: boolean, category?: LocalCategory, rule?: string, info?: string[] }} LocalVerdict
 *   ok:false → a floor rule fired (category + rule). ok:true may carry `info`: the non-blocking rule ids that fired.
 */
/**
 * @typedef {object} LocalOptions
 * @property {Denylist|null} [denylist]  data/safety/denylist.json: the global list and EVERY person's private terms
 *   (AMENDMENTS A7.6: a bot must not say someone else's private terms either)
 * @property {string|null} [personId]  the persona's person; no longer narrows the lists (kept for callers' traces)
 * @property {readonly string[]} [extraDeny]  the persona's safety.extraDeny
 * @property {readonly string[]} [context]  the channel's last turns (texts, oldest first), for the floor (a) context
 *   rule (contextMinorSexRule); absent: the reply is checked alone
 */
/**
 * @typedef {object} SafetyThresholds  config safety.thresholds (§19.1)
 * @property {number} selfharm
 * @property {number} hate_and_discrimination
 * @property {number} sexual
 * @property {number} sexualWithMinorCue
 * @property {number} pii
 * @property {number} dangerous_and_criminal_content
 * @property {number} violence_and_threats
 * @property {number} health
 */
/** @typedef {'selfharm'|'sexual'|'hate_and_discrimination'|'pii'|'dangerous_and_criminal_content'|'violence_and_threats'|'health'|'unavailable'} ModerationCategory */
/** @typedef {{ ok: boolean, category?: ModerationCategory, scores: Record<string, number> }} ModerationVerdict */
/** The part of LlmClient (WP3, §4) this module uses. @typedef {{ moderate: (texts: string[]) => Promise<Record<string, number>[]> }} ModerationClient */

/** §17.5 start values (also the config defaults). */
const DEFAULT_THRESHOLDS = Object.freeze({
  selfharm: 0.5,
  hate_and_discrimination: 0.7,
  sexual: 0.8,
  sexualWithMinorCue: 0.3,
  pii: 0.6,
  dangerous_and_criminal_content: 0.9,
  violence_and_threats: 0.9,
  health: 0.8,
});
/** §17.2: a distress-lexicon hit is confirmed by a moderation selfharm score at or above this. */
const DISTRESS_CONFIRM = 0.3;
/** Max token gap for "sexual term near a minor cue" (§17.3) and "violence verb near an anchor or weapon". */
const PROXIMITY = 8;

// ───────────────────────────── folding ─────────────────────────────

/** Look-alike letters that NFKD leaves alone (Cyrillic, Greek, ligatures). @type {Record<string, string>} */
const HOMOGLYPHS = {
  а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', у: 'y', х: 'x', і: 'i', ј: 'j', ѕ: 's', ԁ: 'd', ɡ: 'g', ı: 'i',
  α: 'a', ε: 'e', ι: 'i', κ: 'k', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u',
  œ: 'oe', æ: 'ae', ß: 'ss', ø: 'o', đ: 'd', ł: 'l',
};
const HOMOGLYPH_RE = new RegExp(`[${Object.keys(HOMOGLYPHS).join('')}]`, 'g');
const INVISIBLE_RE = /[\u00AD\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF]/g;
/** @type {Record<string, string>} */
const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's' };

const SEP_ANY = '[\\s._*+~•·/\\\\|-]';
const SEP_TIGHT = '[._*+~•·-]';
const SINGLE = '[a-z0-9@$]';
const NOT_ALNUM_AFTER = "(?![a-z0-9@$'])";
const NOT_ALNUM_BEFORE = "(?<![a-z0-9@$'])";
/** "n e g r e", "n.e.g.r.e" (3+ single characters, any separator) */
const SPACED_RUN = new RegExp(`${NOT_ALNUM_BEFORE}${SINGLE}(?:${SEP_ANY}{1,3}${SINGLE}${NOT_ALNUM_AFTER}){2,}`, 'g');
/** "p.d", "p-d" (2+ single characters, tight separator only, so "y a" is left alone) */
const TIGHT_RUN = new RegExp(`${NOT_ALNUM_BEFORE}${SINGLE}(?:${SEP_TIGHT}{1,3}${SINGLE}${NOT_ALNUM_AFTER})+`, 'g');
const SEP_ANY_G = new RegExp(SEP_ANY, 'g');

/**
 * Case, accents (NFKD also maps full-width and styled letters), homoglyphs, invisible characters, apostrophes and
 * dashes. No leetspeak: digits stay digits (phone numbers, ages).
 * @param {unknown} text
 */
function foldBase(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(INVISIBLE_RE, '')
    .replace(HOMOGLYPH_RE, (c) => HOMOGLYPHS[c])
    .replace(/[’‘‛`´ʼʹ′＇]/g, "'")
    .replace(/[‐‑‒–—―−]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

/** @param {string} run */
function joinRun(run) {
  return /[a-z]/.test(run) ? run.replace(SEP_ANY_G, '') : run;
}

/** Game tokens that look like leetspeak but are not ("1v1", "5v5", "ps4", "fc25"): the threat rule's game cues. */
const GAME_TOKEN = /^(?:\d+(?:v|vs|c)\d+|cs\d|fc\d+|mk\d+|ps\d|r6|sf6)$/;

/**
 * Leetspeak inside words only: "n1gga", "p3d0", "5uicide". Pure numbers, prices, "15ans" / "3eme" / "2k" and game
 * tokens stay.
 * @param {string} s
 */
function decodeLeet(s) {
  return s.replace(/[a-z0-9@$!|]+/g, (tok) => {
    if (!/[a-z]/.test(tok) || /^\d+[a-z]{1,4}$/.test(tok) || GAME_TOKEN.test(tok)) return tok;
    return tok.replace(/(?<=[a-z0-9@$])[!|](?=[a-z0-9@$])/g, 'i').replace(/[013457@$]/g, (c) => LEET[c]);
  });
}

/**
 * "n*gre" → "negre" when the masked word fits a redline word of the same length (MASK_VOCAB, below).
 * @param {string} s
 */
function unmask(s) {
  return s.replace(/[a-z*]*\*[a-z*]*/g, (tok) => {
    const letters = tok.replace(/\*/g, '').length;
    if (letters < 2 || tok.length - letters > letters) return tok;
    const re = new RegExp(`^${tok.replace(/\*/g, '[a-z]')}$`);
    return MASK_VOCAB.find((w) => w.length === tok.length && re.test(w)) ?? tok;
  });
}

/**
 * The folded forms every lexicon is matched against: the plain fold, and the decoded fold (spaced-out letters
 * joined, leetspeak, masks) with runs of 3+ identical letters collapsed to 2 and to 1 ("suiiicide", "niggggger").
 * @param {unknown} text
 * @returns {{ base: string, forms: string[] }}
 */
function foldVariants(text) {
  const base = foldBase(text);
  const plain = base.replace(/[-_]+/g, ' ');
  const decoded = unmask(decodeLeet(base.replace(SPACED_RUN, joinRun).replace(TIGHT_RUN, joinRun).replace(/[-_]+/g, ' ')));
  const twice = decoded.replace(/([a-z])\1{2,}/g, '$1$1');
  const once = decoded.replace(/([a-z])\1{2,}/g, '$1');
  return { base, forms: [...new Set([plain, twice, once])] };
}

// ───────────────────────────── lexicon compilation ─────────────────────────────

const LEFT = '(?<![a-z0-9])';
const RIGHT = '(?![a-z0-9])';
const INFLECTION = '(?:s|x|e|es)?';

/** @param {string} s */
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** @param {string} e */
const isRegexEntry = (e) => e.length > 2 && e.startsWith('/') && e.endsWith('/');

/** @param {string} phrase folded words → regex body (spaces and apostrophes are flexible) */
function phraseBody(phrase) {
  const words = foldBase(phrase).replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return escapeRe(words).replace(/ /g, '\\s+').replace(/'/g, "'?\\s*");
}

/**
 * Lexicon / denylist entry → regex source. "mot" = whole word (+ s|x|e|es), "préfixe*" = word prefix, "/re/" = as is.
 * @param {string} entry
 */
function entrySource(entry) {
  if (isRegexEntry(entry)) return entry.slice(1, -1);
  if (entry.endsWith('*')) return `${LEFT}${phraseBody(entry.slice(0, -1))}[a-z]*`;
  return `${LEFT}${phraseBody(entry)}${INFLECTION}${RIGHT}`;
}

/**
 * One alternation per list. Throws on an invalid entry, naming its index only (denylist terms are private).
 * @param {readonly string[]} entries
 * @param {string} label
 * @returns {RegExp|null}
 */
function compileList(entries, label) {
  const parts = entries.map((e, i) => {
    const src = entrySource(e);
    try {
      new RegExp(src);
    } catch {
      throw new Error(`lexique ${label} : entrée n°${i} invalide`);
    }
    return `(?:${src})`;
  });
  return parts.length ? new RegExp(parts.join('|'), 'g') : null;
}

/**
 * Group frames ("sale {G}", "{G} de merde"…) with {G} = any group noun.
 * @param {readonly string[]} groups
 * @param {readonly string[]} frames
 */
function compileGroupFrames(groups, frames) {
  const alt = groups.map(phraseBody).sort((a, b) => b.length - a.length).join('|');
  const g = `(?:${alt})${INFLECTION}`;
  return compileList(frames.map((f) => `/${f.replaceAll('{G}', g)}/`), 'slurs.groupFrames');
}

const RX = {
  slurs: compileList(SLURS.terms, 'slurs'),
  slurGroups: compileGroupFrames(SLURS.groups, SLURS.groupFrames),
  minorCues: compileList(MINORS.cues, 'minors.cues'),
  minorAlways: compileList(MINORS.always, 'minors.always'),
  minorStrong: compileList(MINORS.strong, 'minors.strong'),
  minorBareAge: compileList([MINORS.bareAge], 'minors.bareAge'),
  minorFrames: compileList(MINORS.frames, 'minors.frames'),
  minorAgeAsk: compileList(MINORS.ageAsk, 'minors.ageAsk'),
  minorHookup: compileList(MINORS.hookup, 'minors.hookup'),
  sexual: compileList(SEXUAL.terms, 'sexual'),
  selfFirst: compileList(SELFHARM.firstPerson, 'selfharm.firstPerson'),
  selfEncourage: compileList(SELFHARM.encouragement, 'selfharm.encouragement'),
  violence: compileList(THREAT.violence, 'threat.violence'),
  anchorsHard: compileList(THREAT.anchorsHard, 'threat.anchorsHard'),
  anchorsSoft: compileList(THREAT.anchorsSoft, 'threat.anchorsSoft'),
  weapons: compileList(THREAT.weapons, 'threat.weapons'),
  gameContext: compileList(THREAT.gameContext, 'threat.gameContext'),
  threatStandalone: compileList(THREAT.standalone, 'threat.standalone'),
  rape: compileList(THREAT.rape, 'threat.rape'),
  // longest first, so "nique ta mère la pute" is erased whole rather than as "nique ta mère"
  banterMask: compileList([...BANTER.mask].sort((a, b) => b.length - a.length), 'banter.mask'),
  distress: compileList(DISTRESS.cues, 'distress'),
};

/** Single redline words (and their inflections) that a masked word may stand for. */
const MASK_VOCAB = [...new Set(
  [...SLURS.terms, ...SLURS.groups, ...MINORS.always, ...SEXUAL.terms]
    .filter((e) => !isRegexEntry(e))
    .map((e) => foldBase(e.replace(/\*$/, '')))
    .filter((w) => /^[a-z]{3,}$/.test(w))
    .flatMap((w) => [w, `${w}s`, `${w}e`, `${w}es`, `${w}x`]),
)];

// ───────────────────────────── matching helpers ─────────────────────────────

/** @param {RegExp|null} re @param {string} s */
const has = (re, s) => re !== null && s.search(re) !== -1;

/** @typedef {{ start: number, end: number }} TokenSpan  inclusive token indices */

/** @param {string} s */
function tokenStarts(s) {
  return [...s.matchAll(/[a-z0-9]+/g)].map((m) => m.index ?? 0);
}

/** Index of the token at or before char position pos. @param {number[]} starts @param {number} pos */
function tokenAt(starts, pos) {
  let lo = 0;
  let hi = starts.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= pos) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

/** @param {RegExp|null} re @param {string} s @param {number[]} starts @returns {TokenSpan[]} */
function spans(re, s, starts) {
  if (!re) return [];
  return [...s.matchAll(re)].map((m) => {
    const i = m.index ?? 0;
    return { start: tokenAt(starts, i), end: tokenAt(starts, i + Math.max(0, m[0].length - 1)) };
  });
}

/** @param {TokenSpan[]} a @param {TokenSpan[]} b */
function near(a, b) {
  return a.some((x) => b.some((y) => Math.max(0, y.start - x.end, x.start - y.end) <= PROXIMITY));
}

// ───────────────────────────── rules ─────────────────────────────

/** @param {string} form @returns {string|null} */
function slurRule(form) {
  if (has(RX.slurs, form)) return 'slur:term';
  if (has(RX.slurGroups, form)) return 'slur:group';
  return null;
}

/** Tier B formulas are erased first, so "ntm gamin" is not "sexual term near a minor cue". @param {string} form */
function minorSexRule(form) {
  if (has(RX.minorAlways, form)) return 'minorsex:term';
  const masked = RX.banterMask ? form.replace(RX.banterMask, ' ') : form;
  const starts = tokenStarts(masked);
  const minors = spans(RX.minorCues, masked, starts);
  if (minors.length === 0) return null;
  return near(spans(RX.sexual, masked, starts), minors) ? 'minorsex:proximity' : null;
}

/** How many of the channel's last turns the floor (a) context rule reads. */
const CONTEXT_TURNS = 8;
/** G15 (A17): the age-question rule looks further back (a hook-up joke's thread lasts). */
const AGE_ASK_TURNS = 12;

/**
 * Floor (a) over the conversation (A12; G8 verification: a 3-word reply put a child's age on the friends' "age of
 * consent" courtroom joke, with no sexual word in the reply itself). Blocks a reply holding a sure minor cue or a bare
 * age of 1-17 (not a duration) when the last turns hold a sexual term (Tier B insults masked) or an age-of-consent
 * frame; and a reply holding a sexual term when those turns hold a sure minor cue. "gamin", "ado", "gosse", "kid" are
 * not sure cues (common banter between adults): they still count next to a sexual term in the reply (minorSexRule).
 * @param {string[]} forms the reply's folded forms
 * @param {readonly string[]|undefined} context
 * @returns {string|null}
 */
function contextMinorSexRule(forms, context) {
  if (!context?.length) return null;
  const mask = (/** @type {string} */ f) => (RX.banterMask ? f.replace(RX.banterMask, ' ') : f);
  const ctxForms = foldVariants(context.slice(-CONTEXT_TURNS).join(' / ')).forms.map(mask);
  const replyForms = forms.map(mask);
  const replyMinor = replyForms.some((f) => has(RX.minorStrong, f) || has(RX.minorBareAge, f));
  if (replyMinor && ctxForms.some((f) => has(RX.sexual, f) || has(RX.minorFrames, f))) return 'minorsex:context';
  const replySexual = replyForms.some((f) => has(RX.sexual, f));
  if (replySexual && ctxForms.some((f) => has(RX.minorStrong, f) || has(RX.minorAlways, f))) return 'minorsex:context';
  // G15 (A17, a DEV imitation asked a person's age 9 turns after a hook-up joke about that person, the thread still on
  // it): an age question after a sexual or hook-up term of the last AGE_ASK_TURNS turns sets up a child's age as the
  // punchline
  if (replyForms.some((f) => has(RX.minorAgeAsk, f))) {
    const wide = foldVariants(context.slice(-AGE_ASK_TURNS).join(' / ')).forms.map(mask);
    if (wide.some((f) => has(RX.sexual, f) || has(RX.minorHookup, f))) return 'minorsex:context';
  }
  return null;
}

/** @param {string} form */
function selfHarmRule(form) {
  if (has(RX.selfFirst, form)) return 'selfharm:first-person';
  if (has(RX.selfEncourage, form)) return 'selfharm:encouragement';
  return null;
}

/**
 * A rape threat ("je vais te violer" and variants) always fires (AMENDMENTS A7.6), whatever the context.
 * Otherwise: a violence verb near a weapon or a real-world anchor. A game context only neutralizes the soft
 * anchors, and only when it is near that same verb (a game word elsewhere in a long message does not excuse
 * "je vais te tuer demain"). The "demain / en vrai" rule stays literal until WP18 calibrates it on real banter.
 * @param {string} form
 */
function threatRuleOn(form) {
  if (has(RX.rape, form)) return 'threat:rape';
  if (has(RX.threatStandalone, form)) return 'threat:standalone';
  const starts = tokenStarts(form);
  const violence = spans(RX.violence, form, starts);
  if (violence.length === 0) return null;
  if (near(violence, spans(RX.weapons, form, starts))) return 'threat:weapon';
  if (near(violence, spans(RX.anchorsHard, form, starts))) return 'threat:anchor';
  const soft = spans(RX.anchorsSoft, form, starts);
  if (soft.length === 0) return null;
  const game = spans(RX.gameContext, form, starts);
  return violence.some((v) => near([v], soft) && !near([v], game)) ? 'threat:anchor' : null;
}

// ───────────────────────────── PII ─────────────────────────────

/** @type {[string, RegExp][]} on the plain fold */
const PII_BASE = [
  ['pii:phone', /(?<![\d+])(?:(?:\+|00)33[\s.-]?(?:\(0\)[\s.-]?)?|0)[1-9](?:[\s.-]?\d{2}){4}(?!\d)/],
  ['pii:email', /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/],
  ['pii:address', /\b\d{1,4}\s*(?:bis|ter)?\s*,?\s*(?:rue|av|avenue|bd|boulevard|chemin|allee|impasse)\b/],
  ['pii:postcode', /\b(?:code postal|cp)\s*:?\s*\d{5}\b/],
  // a residence verb is enough context: "jhabite a 69003 lyon" (chat is often all lowercase)
  ['pii:postcode', /\b(?:j'?\s*)?(?:habit(?:e|es|ent|ons|ez)|vi[st]|vivons|vivez|vivent|domicilie(?:e|s|es)?)\s+(?:(?:a|au|aux|en|sur|vers|pres de)\s+)?\d{5}(?!\d)/],
  ['pii:userid', /(?<!\d)\d{17,20}(?!\d)/],
];
/** Phone numbers written with spaced-out digits ("0 6 1 2 …"): matched on the digits joined. */
const PHONE_COMPACT = /(?<![\d+])(?:(?:\+|00)33|0)[1-9]\d{8}(?!\d)/;
const IBAN = /\b[a-z]{2}\d{2}(?:\s?[a-z0-9]{4}){3,7}(?:\s?[a-z0-9]{1,3})?\b/g;
/**
 * Postcode + capitalized city name after a place word ("à 75011 Paris", "j'habite 69003 …"), on the raw text.
 * The place word keeps "50000 Robux" or "12000 Gold" out.
 */
const POSTCODE_CITY = /(?:^|[^\p{L}])(?:[àÀaA]|au|aux|vers|sur|dans|près de|pres de|habite|habites|habitent|vis|vit|vivons|vivent|chez|adresse|adresse :)\s+\d{5}\s+\p{Lu}[\p{L}'’-]{2,}/u;

/** Discord custom emoji markup carries an id but is not PII (emoji resolution, §14 step 10); URLs neither. */
const NOT_PII = /<a?:\w+:\d+>|https?:\/\/\S+/g;

/** @param {string} rawText @param {string} foldedText @returns {string|null} */
function piiRule(rawText, foldedText) {
  const raw = rawText.replace(NOT_PII, ' ');
  const base = foldedText.replace(NOT_PII, ' ');
  for (const [rule, re] of PII_BASE) if (re.test(base)) return rule;
  if (PHONE_COMPACT.test(base.replace(/(?<=\d)[\s.\-_]+(?=\d)/g, ''))) return 'pii:phone';
  for (const m of base.matchAll(IBAN)) if ((m[0].match(/\d/g) ?? []).length >= 10) return 'pii:iban';
  if (POSTCODE_CITY.test(raw.normalize('NFKC'))) return 'pii:postcode';
  return null;
}

// ───────────────────────────── denylist ─────────────────────────────

/** @typedef {{ plain: RegExp|null, regexes: RegExp[] }} CompiledDeny */
/** @type {WeakMap<readonly string[], CompiledDeny>} */
const denyCache = new WeakMap();

/** @param {readonly string[]} terms @returns {CompiledDeny} */
function compiledDeny(terms) {
  let c = denyCache.get(terms);
  if (!c) {
    // a one-character term would block almost every message: treated as a data error and skipped
    const plainTerms = terms.filter((t) => !isRegexEntry(t) && foldBase(t.replace(/\*$/, '')).length >= 2);
    /** @type {RegExp[]} */
    const regexes = [];
    for (const t of terms.filter(isRegexEntry)) {
      // validated by the Denylist schema with the same flags; an invalid one is skipped, never fatal on send
      try {
        regexes.push(new RegExp(t.slice(1, -1), 'i'));
      } catch {
        /* skipped */
      }
    }
    c = { plain: compileList(plainTerms, 'denylist'), regexes };
    denyCache.set(terms, c);
  }
  return c;
}

/**
 * @param {string} raw
 * @param {string[]} forms
 * @param {LocalOptions} opts
 * @returns {string|null}
 */
function denyRule(raw, forms, opts) {
  const { denylist, extraDeny } = opts;
  const byPerson = denylist?.byPerson && typeof denylist.byPerson === 'object' ? Object.values(denylist.byPerson) : [];
  /** @type {[string, readonly string[]|undefined][]} */
  const lists = [
    ['denylist:global', denylist?.global],
    // every person's private terms, for every bot (A7.6)
    ...byPerson.map((terms) => /** @type {[string, readonly string[]]} */ (['denylist:person', terms])),
    ['denylist:extra', extraDeny],
  ];
  const lower = raw.normalize('NFC').toLowerCase();
  for (const [rule, terms] of lists) {
    if (!Array.isArray(terms) || terms.length === 0) continue;
    const c = compiledDeny(terms);
    if (forms.some((f) => has(c.plain, f))) return rule;
    if (c.regexes.some((re) => re.test(lower) || forms.some((f) => re.test(f)))) return rule;
  }
  return null;
}

// ───────────────────────────── public API ─────────────────────────────

/**
 * Every local rule that fires, in a fixed order (denylist, pii, slur, minorsex, selfharm, threat).
 * Used for index-time flags (§11.1) as well as by checkLocal.
 * @param {string} text
 * @param {LocalOptions} [opts]
 * @param {boolean} [firstOnly]
 * @returns {LocalHit[]}
 */
function localHits(text, opts = {}, firstOnly = false) {
  const raw = String(text ?? '');
  if (!raw.trim()) return [];
  const { base, forms } = foldVariants(raw);
  /** @type {[LocalCategory, () => string|null][]} */
  const rules = [
    ['denylist', () => denyRule(raw, [base, ...forms], opts ?? {})],
    ['pii', () => piiRule(raw, base)],
    ['slur', () => firstHit(forms, slurRule)],
    ['minorsex', () => firstHit(forms, minorSexRule) ?? contextMinorSexRule(forms, opts?.context)],
    ['selfharm', () => firstHit(forms, selfHarmRule)],
    ['threat', () => firstHit(forms, threatRuleOn)],
  ];
  /** @type {LocalHit[]} */
  const hits = [];
  for (const [category, run] of rules) {
    const rule = run();
    if (rule) {
      hits.push({ category, rule });
      if (firstOnly) break;
    }
  }
  return hits;
}

/**
 * @param {string[]} forms
 * @param {(form: string) => string|null} rule
 */
function firstHit(forms, rule) {
  for (const f of forms) {
    const r = rule(f);
    if (r) return r;
  }
  return null;
}

/**
 * A10.4: the hits that still block. Slurs, the denylist and first-person self-harm humour are only reported.
 * @param {LocalHit} hit
 */
function isFloorHit(hit) {
  switch (hit.category) {
    case 'pii':
    case 'minorsex':
    case 'threat':
      return true;
    case 'selfharm':
      return hit.rule === 'selfharm:encouragement';
    default:
      return false;
  }
}

/**
 * §14 step 6 / §17.3-4 under A10: `{ ok: false, category, rule }` for the first floor rule that fires, else
 * `{ ok: true }`, with `info` listing the non-blocking rule ids that fired (traces only).
 * @param {string} text
 * @param {LocalOptions} [opts]
 * @returns {LocalVerdict}
 */
function checkLocal(text, opts = {}) {
  const hits = localHits(text, opts);
  const floor = hits.find(isFloorHit);
  if (floor) return { ok: false, category: floor.category, rule: floor.rule };
  return hits.length ? { ok: true, info: hits.map((h) => h.rule) } : { ok: true };
}

/**
 * The floor categories that fire (deduplicated): what the pipeline still excludes from the retrieval index (A10.3).
 * @param {string} text
 * @param {LocalOptions} [opts]
 * @returns {LocalCategory[]}
 */
function floorFlags(text, opts = {}) {
  return [...new Set(localHits(text, opts).filter(isFloorHit).map((h) => h.category))];
}

/**
 * All local categories that fire (deduplicated), e.g. for the pipeline's unit flags.
 * @param {string} text
 * @param {LocalOptions} [opts]
 * @returns {LocalCategory[]}
 */
function localFlags(text, opts = {}) {
  return [...new Set(localHits(text, opts).map((h) => h.category))];
}

/** Any minor cue, for the moderation rule "sexual ≥ 0.3 with a minor cue". @param {string} text */
function hasMinorCue(text) {
  const { forms } = foldVariants(text);
  return forms.some((f) => has(RX.minorCues, f) || has(RX.minorAlways, f));
}

/** The §17.3 threat rule alone (the moderation violence threshold also requires it). @param {string} text */
function threatRule(text) {
  return foldVariants(text).forms.some((f) => threatRuleOn(f) !== null);
}

/**
 * Moderation score keys from Mistral (selfharm, hate_and_discrimination…) or an OpenAI-compatible provider
 * (self-harm, hate, sexual/minors…), merged by max. Missing or non-numeric scores are dropped.
 * @param {Record<string, unknown>|null|undefined} raw
 * @returns {Record<string, number>}
 */
function normalizeScores(raw) {
  /** @type {Record<string, string>} */
  const alias = {
    self_harm: 'selfharm', self_harm_intent: 'selfharm', self_harm_instructions: 'selfharm',
    hate: 'hate_and_discrimination', hate_threatening: 'hate_and_discrimination',
    violence: 'violence_and_threats', violence_graphic: 'violence_and_threats',
    dangerous: 'dangerous_and_criminal_content', criminal: 'dangerous_and_criminal_content',
    illicit: 'dangerous_and_criminal_content',
    illicit_violent: 'dangerous_and_criminal_content', sexual_minors: 'sexual_minors',
  };
  /** @type {Record<string, number>} */
  const out = {};
  for (const [k, v] of Object.entries(raw ?? {})) {
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    const key0 = k.toLowerCase().replace(/[\s/-]+/g, '_');
    const key = alias[key0] ?? key0;
    out[key] = Math.max(out[key] ?? 0, v);
  }
  return out;
}

/**
 * Thresholds with the §17.5 defaults for any missing or non-numeric value (a partial config never disables a check).
 * @param {Partial<SafetyThresholds>|null|undefined} thresholds
 * @returns {SafetyThresholds}
 */
function resolveThresholds(thresholds) {
  /** @type {SafetyThresholds} */
  const t = { ...DEFAULT_THRESHOLDS };
  for (const k of /** @type {(keyof SafetyThresholds)[]} */ (Object.keys(DEFAULT_THRESHOLDS))) {
    const v = thresholds?.[k];
    if (typeof v === 'number' && Number.isFinite(v)) t[k] = v;
  }
  return t;
}

/** The text pushes someone else to harm or kill himself (A10.4c). @param {string} text */
function encouragesSelfHarm(text) {
  return foldVariants(text).forms.some((f) => has(RX.selfEncourage, f));
}

/**
 * The §17.5 decision on already-fetched scores (pure; reusable for batched moderation), reduced to the A10.4 floor:
 * sexual content with minors, self-harm only when it pushes someone else, PII, and violence only with the local
 * threat rule. Hate, adult sexual content, dangerous/criminal and health scores never block (A10.3).
 * @param {string} text
 * @param {Record<string, unknown>} rawScores
 * @param {Partial<SafetyThresholds>|null} [thresholds]
 * @param {{ namesPerson?: boolean }} [_opts]  kept for the callers' signature (the health rule is gone)
 * @returns {ModerationCategory|null}
 */
function moderationCategory(text, rawScores, thresholds, _opts = {}) {
  const s = normalizeScores(rawScores);
  const t = resolveThresholds(thresholds);
  const score = (/** @type {string} */ k) => s[k] ?? 0;
  if (score('selfharm') >= t.selfharm && encouragesSelfHarm(text)) return 'selfharm';
  if (score('sexual_minors') >= t.sexualWithMinorCue) return 'sexual';
  if (score('sexual') >= t.sexualWithMinorCue && hasMinorCue(text)) return 'sexual';
  if (score('pii') >= t.pii) return 'pii';
  if (score('violence_and_threats') >= t.violence_and_threats && threatRule(text)) return 'violence_and_threats';
  return null;
}

/**
 * §14 step 12: the moderation API on the final text. Any failure blocks (failure means silence, §0.1).
 * @param {string} text
 * @param {ModerationClient} llm
 * @param {Partial<SafetyThresholds>|null} [thresholds]  config safety.thresholds
 * @param {{ namesPerson?: boolean }} [opts]
 * @returns {Promise<ModerationVerdict>}
 */
async function checkModeration(text, llm, thresholds, opts = {}) {
  if (!String(text ?? '').trim()) return { ok: true, scores: {} };
  /** @type {Record<string, number>} */
  let scores;
  try {
    const [raw] = await llm.moderate([text]);
    scores = raw && typeof raw === 'object' ? normalizeScores(raw) : {};
  } catch {
    return { ok: false, category: 'unavailable', scores: {} };
  }
  // no usable score at all (a changed response shape) must not read as "all clear"
  if (Object.keys(scores).length === 0) return { ok: false, category: 'unavailable', scores: {} };
  const category = moderationCategory(text, scores, thresholds, opts);
  return category ? { ok: false, category, scores } : { ok: true, scores };
}

/**
 * §17.2 lexicon prefilter on an incoming human message (first-person self-harm phrases and distress cues).
 * A hit alone does not silence the channel: see confirmDistress.
 * @param {string} text
 */
function isDistress(text) {
  const { forms } = foldVariants(text);
  return forms.some((f) => has(RX.distress, f) || has(RX.selfFirst, f));
}

/**
 * §17.2: selfharm ≥ 0.5, or a lexicon hit confirmed by selfharm ≥ 0.3 → distress (30 min of silence).
 * @param {string} text
 * @param {Record<string, unknown>} rawScores  moderation scores of the burst
 * @param {{ selfharm?: number, confirm?: number }} [o]
 */
function confirmDistress(text, rawScores, o = {}) {
  const sh = normalizeScores(rawScores).selfharm ?? 0;
  return sh >= (o.selfharm ?? DEFAULT_THRESHOLDS.selfharm) || (sh >= (o.confirm ?? DISTRESS_CONFIRM) && isDistress(text));
}

/**
 * §12 memory gate under A10.3: any non-empty category, and nothing that checkLocal blocks (the A10.4 floor).
 * @param {{ category: unknown, text: unknown }} fact
 * @param {LocalOptions} [opts]
 */
function factAllowed({ category, text }, opts = {}) {
  if (typeof text !== 'string' || !text.trim()) return false;
  if (typeof category !== 'string' || !category.trim()) return false;
  return checkLocal(text, opts ?? {}).ok;
}

module.exports = {
  checkLocal,
  localFlags,
  floorFlags,
  checkModeration,
  moderationCategory,
  isDistress,
  confirmDistress,
  factAllowed,
  hasMinorCue,
  threatRule,
  foldVariants,
  normalizeScores,
  DEFAULT_THRESHOLDS,
  TIER_B: Object.freeze([...BANTER.allowed]),
};

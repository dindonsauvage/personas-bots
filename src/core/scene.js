'use strict';
/**
 * Scene rules (SPEC §7.3) and the text rules shared with addressing.js and features.js: masking of placeholders,
 * tokens, laughs, questions, second person, triviality (§9.3). The live engine and the offline pipeline classify
 * every message with these same functions. Pure and deterministic: no clock, no randomness, no I/O.
 *
 * Lexicons: the committed rule lexicons (core/lexicons, `LEXICONS`) are used unless the caller passes others
 * (same shape). The lists below are fallbacks for a missing or empty lexicon, plus three rule lists of this
 * module (`sad`, `announce`, `fillers`) to which a caller's terms are added.
 */
const { foldPair, foldText } = require('./normalize');
const { LEXICONS } = require('./lexicons');

/** @typedef {import('../types').Turn} Turn */
/** @typedef {import('../types').TurnAuthor} TurnAuthor */
/** @typedef {import('../types').Burst} Burst */
/** @typedef {import('../types').Scene} Scene */
/** @typedef {import('../types').Addressing} Addressing */
/** @typedef {import('../types').CtxType} CtxType */
/** @typedef {import('../types').ReactClass} ReactClass */
/** @typedef {import('../types').PersonaId} PersonaId */
/** @typedef {import('../types').PersonId} PersonId */

/**
 * The part of ChannelTranscript (core/transcript.js) the rules read. Offline, the pipeline passes the same view
 * over the corpus, positioned at the burst: it must not return turns posted after the burst.
 * @typedef {object} TranscriptLike
 * @property {(seq: number) => Turn[]} since  turns after `seq` (inclusive or exclusive: callers filter)
 * @property {(id: string) => (Turn|null|undefined)} [get]
 * @property {number} [version]  last seq; part of the per-burst cache key when present
 */

/** @typedef {'laughs'|'groupCues'|'questionStarts'|'secondPerson'|'realWorld'|'distressCue'} SharedLexiconName */
/** @typedef {'sad'|'announce'|'fillers'|'askGroup'} RuleLexiconName */
/** @typedef {SharedLexiconName|RuleLexiconName} LexiconName */

/**
 * Raw rule lexicons, e.g. core/lexicons `LEXICONS`. Each value is a string[] or an object whose array properties
 * hold folded terms; arrays under a key containing "pattern" or "regex" hold regex sources ("/…/flags" strings are
 * regexes anywhere). Other keys (version, description, …) are ignored.
 * @typedef {Partial<Record<LexiconName, unknown>>} RawLexicons
 */

/**
 * What the functions taking lexicons accept: raw lexicons, their compiled form, or core/lexicons' compiled
 * form (read through its `raw`). null/undefined: the committed core/lexicons.
 * @typedef {RawLexicons|CompiledLexicons|{ raw: object }|null|undefined} LexiconsInput
 */

/** @typedef {{ t: string, k: 'word'|'emoji'|'punct' }} Token */

/**
 * Per-message analysis (cached per turn object and text).
 * @typedef {object} TurnInfo
 * @property {string} content  text without media placeholders and URLs (not folded)
 * @property {string} folded  foldText(content)
 * @property {string} nameText  content without mentions, channel links and custom emojis: what People.matchNames reads
 * @property {Token[]} tokens  tokens of `folded`
 * @property {number} words
 * @property {boolean} hasMedia  attachment, embed placeholder or URL
 * @property {boolean} linkMediaOnly  every media item is a link
 * @property {boolean} placeholderOnly  media and no other content
 * @property {boolean} question
 * @property {boolean} laughOnly
 * @property {boolean} emojiOnly
 * @property {boolean} hasLaugh
 * @property {boolean} trivial  laugh-only, emoji-only or ≤ 2 tokens, without media (§9.3)
 * @property {boolean} secondPerson
 * @property {boolean} group  group cue in the text (everyone/here pings are read from the mentions)
 * @property {boolean} realWorld  real-world lexicon hit, not yet combined with a question
 * @property {boolean} distress
 * @property {boolean} sad
 * @property {boolean} announce
 */

/**
 * @typedef {object} CompiledLexicons
 * @property {true} compiled
 * @property {(token: string) => boolean} laughToken  one folded token (an emoji counts)
 * @property {(token: string) => boolean} filler  interjection that may surround a vocative name
 * @property {(folded: string) => boolean} questionStart
 * @property {(folded: string) => boolean} groupCue
 * @property {(folded: string) => boolean} secondPerson
 * @property {(folded: string) => boolean} realWorld
 * @property {(folded: string) => boolean} distressCue
 * @property {(folded: string) => boolean} sad
 * @property {(folded: string) => boolean} announce
 * @property {WeakMap<Turn, { text: string, nMedia: number, info: TurnInfo }>} turnCache
 */

/** Turns of history the rules look at (enough for 5 min of a busy channel; `heat` saturates anyway). */
const LOOKBACK_TURNS = 100;
/** `banter`: laugh tokens in the last 5 turns (§7.3). */
const BANTER_TURNS = 5;
/** ctxType counts a persona as addressed from this weight (continuity 0.6 included, references 0.3 excluded). */
const CTX_ADDRESSED_MIN = 0.6;

/** Used only when the given lexicons lack (or have an empty) entry of that name. */
const FALLBACK_LEXICONS = Object.freeze({
  laughs: ['mdr', 'ptdr', 'xptdr', 'lol', 'lmao', 'xd', 'jpp', 'haha', 'ahah', 'hihi', 'hehe', 'rofl', '😂', '🤣', '😹', '💀'],
  groupCues: ['vous', 'qqn', "quelqu'un", 'quelquun', 'les gars', 'tout le monde', "y'a qui", 'y a qui', 'ya qui', 'ca vous dit',
    'qui est chaud'],
  questionStarts: ['est-ce que', 'est ce que', 'pourquoi', 'comment', 'combien', 'quel', 'quelle', 'quels', 'quelles',
    "qu'est-ce", "qu'est ce", "c'est qui", "c'est quoi", 'ou est', 'ou sont', "ou t'es", 'qui', 'quoi', 'tu veux', 'tu viens',
    'tu peux', 'vous avez', 'vous voulez', 'qqn', "quelqu'un", "y'a qui", 'ca vous dit', 'ca te dit'],
  secondPerson: ['tu', "t'", 'toi', 'ton', 'ta', 'tes'],
  realWorld: ['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche', 'ce soir', 'demain', 'ce week-end',
    'tu viens', "t'es ou", 'dispo', 'rdv', 'on se voit', 'game ce soir', 'vocal', 'resto', 'argent', 'payer', 'taf', 'boulot',
    'malade', 'medecin', '/(?<![\\p{L}\\p{N}])(?:[01]?\\d|2[0-3]) ?h(?:[0-5]\\d)?(?![\\p{L}\\p{N}])/'],
  distressCue: ['envie de mourir', 'me suicider', 'en finir', 'plus envie de vivre', 'veux mourir', 'me faire du mal'],
});

/** Lists of this module; a caller's terms of the same name are added. */
const RULE_LEXICONS = Object.freeze({
  sad: ['triste', 'deg', 'degoute', 'degoutee', 'dego', 'rip', 'dcd', 'decede', 'deces', 'enterrement', 'malade', 'coup dur',
    'ca va pas', 'pas la forme', 'deprime', 'chagrin', 'je pleure', '😢', '😞', '😔', '💔', '🥺'],
  announce: ["j'ai eu", "j'ai reussi", "j'ai fini", "j'ai obtenu", "j'ai gagne", "j'ai achete", 'je me suis achete',
    "j'ai commande", 'je suis pris', 'je suis prise', 'ca y est', "c'est officiel", 'officiellement', 'enfin', 'je pars',
    'je demenage', 'nouveau', 'nouvelle', 'annonce', 'joyeux anniversaire', 'bon anniversaire', '🎉', '🥳', '🎊', '🏆'],
  fillers: ['eh', 'he', 'hey', 'oh', 'ho', 'yo', 'wesh', 'wsh', 'salut', 'slt', 'bonjour', 'bjr', 'bonsoir', 'bsr', 'coucou',
    'cc', 'hello', 're', 'merci', 'mrc', 'bravo', 'gg', 'felicitations', 'bienvenue', 'ok', 'oki', 'okay', 'ouais', 'ouai',
    'oue', 'oui', 'non', 'nan', 'bon', 'bonne', 'nuit', 'soiree', 'journee', 'joyeux', 'anniversaire', 'allez', 'alors', 'dis',
    'dites', 'ptn', 'putain', 'ah', 'bah', 'ben', 'mais', 'et', 'sinon', 'bref', 'genre', 'frere', 'frero', 'mec', 'stp',
    'svp', 'pls', 'steuplait', 'hein', 'sah', 'bro', 'gros', 'tiens', 'attends', 'attend', 'voila'],
  /** Group cues that ask a question when they open a sentence ("qqn chaud pour une game"); added to questionStarts. */
  askGroup: ['qqn', 'qq1', 'qlqn', "quelqu'un", 'quelquun', "y'a qui", 'y a qui', 'ya qui', "y'a quelqu'un", "ya quelqu'un",
    'ca vous dit', 'ca te dit', 'qui est chaud', 'qui est dispo', 'qui veut', 'qui vient', 'qui joue', 'chaud pour', 'dispo pour',
    'on est combien'],
});

/**
 * Laugh tokens beyond the literal forms: elongations and repetitions ("mdrrr", "ahahah", "hihihi", "😂😂").
 * A single "ha" / "aha" / "hah" is an interjection ("ha ouais"), not a laugh.
 */
const LAUGH_RE = /^(?:m+d+r+|p+t+d+r+|x+p+t*d+r+|l+o+l+|l+m+a+o+|x+d+|j+p+p+|r+o+f+l+|(?:a*h+a+){2,}h*|(?:h+[ie]+){2,}h*|(?:a+h+){2,}a*|[😂🤣😹💀]+)$/u;

/** Placeholders written by normalize (§6.2) that are not in `media` (normally `media[].label` covers them). */
const PLACEHOLDER_RE = /\[(?:gif|lien|tweet|image|vid[ée]o|vocal|audio|fichier|sticker|sondage)\b[^\]\n]*\]/giu;
const LINK_PLACEHOLDER_RE = /^\[(?:lien|tweet)\b/iu;
const URL_RE = /(?:https?:\/\/|www\.)[^\s<>]+/giu;
const HAS_URL_RE = /(?:https?:\/\/|www\.)[^\s<>]/iu;
const MENTION_RE = /@[^\s@]+(?: \(bot\))?/gu;
const CHANNEL_RE = /(?<![\p{L}\p{N}])#[\p{L}\p{N}_-]+/gu;
const CUSTOM_EMOJI_RE = /<a?:[\w~-]+:\d+>|:[\p{L}\p{N}_~-]+:/gu;

const TOKEN_RE = new RegExp([
  String.raw`(?<custom>:[\p{L}\p{N}_~-]+:)`,
  String.raw`(?<emoticon>[:;=]['-]?[()[\]dpo3|/\\*]+(?![\p{L}\p{N}]))`,
  String.raw`(?<word>[\p{L}\p{N}]+(?:['-][\p{L}\p{N}]+)*'?)`,
  String.raw`(?<pict>(?:\p{RI}\p{RI}|\p{Extended_Pictographic}(?:[\u{1F3FB}-\u{1F3FF}]|\u{200D}\p{Extended_Pictographic})*)+)`,
  String.raw`(?<punct>[^\s\p{L}\p{N}\p{Extended_Pictographic}]+)`,
].join('|'), 'gu');

// ───────────────────────────── text helpers ─────────────────────────────

/** @param {string} s */
function collapseRepeats(s) {
  return s.replace(/(.)\1+/gu, '$1');
}

/** @param {string} s */
function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/**
 * @param {string} folded
 * @returns {Token[]}
 */
function tokenize(folded) {
  /** @type {Token[]} */
  const out = [];
  for (const m of folded.matchAll(TOKEN_RE)) {
    const g = m.groups ?? {};
    out.push({ t: m[0], k: g.word !== undefined ? 'word' : g.punct !== undefined ? 'punct' : 'emoji' });
  }
  return out;
}

/**
 * Text without media placeholders and URLs: the exact `media[].label`s first, then any leftover placeholder.
 * @param {string} text
 * @param {readonly { label: string }[]} media
 */
function stripMedia(text, media) {
  let s = text;
  for (const m of media) if (m.label) s = s.split(m.label).join(' ');
  return s.replace(PLACEHOLDER_RE, ' ').replace(URL_RE, ' ');
}

/**
 * Text that names can be read in: no mentions (`extraMasks`, e.g. exact mention labels, are removed first),
 * no channel links, no custom emojis.
 * @param {string} content
 * @param {readonly string[]} [extraMasks]
 */
function speechText(content, extraMasks = []) {
  let s = content;
  for (const m of [...extraMasks].sort((a, b) => b.length - a.length)) if (m) s = s.split(m).join(' ');
  return s.replace(CUSTOM_EMOJI_RE, ' ').replace(MENTION_RE, ' ').replace(CHANNEL_RE, ' ');
}

/**
 * Words of a text (letters/digits, with inner apostrophes and hyphens), placeholders and URLs excluded.
 * @param {string} text
 */
function countWords(text) {
  return tokenize(foldText(stripMedia(text, []))).filter((t) => t.k === 'word').length;
}

// ───────────────────────────── lexicons ─────────────────────────────

const ITEM_TEXT_KEYS = ['t', 'term', 'a', 'form', 'phrase', 'text', 'value'];
const SLASHED_RE = /^\/(.+)\/([dimsuv]*)$/s;
const REGEX_KEY_RE = /pattern|regex/i;

/** @param {string} s */
const asRegexEntry = (s) => (SLASHED_RE.test(s) ? s : `/${s}/`);

/**
 * Strings of one raw lexicon, whatever its shape.
 * @param {unknown} value
 * @returns {string[]}
 */
function entriesOf(value) {
  /** @type {string[]} */
  const out = [];
  /** @param {unknown} v @param {boolean} regex */
  const take = (v, regex) => {
    if (typeof v === 'string') {
      out.push(regex ? asRegexEntry(v) : v);
      return;
    }
    if (!v || typeof v !== 'object' || Array.isArray(v)) return;
    for (const [k, x] of Object.entries(v)) {
      if (typeof x !== 'string') continue;
      if (REGEX_KEY_RE.test(k)) return void out.push(asRegexEntry(x));
      if (ITEM_TEXT_KEYS.includes(k)) return void out.push(x);
    }
  };
  if (typeof value === 'string') take(value, false);
  else if (Array.isArray(value)) value.forEach((v) => take(v, false));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (Array.isArray(v)) v.forEach((x) => take(x, REGEX_KEY_RE.test(k)));
      else if (typeof v === 'string' && REGEX_KEY_RE.test(k)) take(v, true);
    }
  }
  return out;
}

/**
 * @param {string} entry "/body/flags"
 * @param {string} lexName
 */
function toRegex(entry, lexName) {
  const m = /** @type {RegExpExecArray} */ (SLASHED_RE.exec(entry));
  const flags = m[2].includes('u') || m[2].includes('v') ? m[2] : `${m[2]}u`;
  try {
    return new RegExp(m[1], flags);
  } catch {
    throw new Error(`lexique ${lexName} : expression régulière invalide ${entry}`);
  }
}

/**
 * A folded literal with word boundaries on its alphanumeric ends ("vous" does not match "rendez-vous", "t'"
 * matches "t'es").
 * @param {string} lit
 */
function boundedLiteral(lit) {
  const head = /^[\p{L}\p{N}]/u.test(lit) ? "(?<![\\p{L}\\p{N}'-])" : '';
  const tail = /[\p{L}\p{N}]$/u.test(lit) ? '(?![\\p{L}\\p{N}-])' : '';
  return head + escapeRegex(lit) + tail;
}

/**
 * @param {string[]} entries
 * @param {string} lexName
 */
function splitEntries(entries, lexName) {
  /** @type {Set<string>} */
  const literals = new Set();
  /** @type {RegExp[]} */
  const regexes = [];
  for (const e of entries) {
    if (SLASHED_RE.test(e)) regexes.push(toRegex(e, lexName));
    else {
      const f = foldText(e).trim();
      if (f) literals.add(f);
    }
  }
  return { literals: [...literals].sort((a, b) => b.length - a.length || (a < b ? -1 : 1)), regexes };
}

/**
 * Phrase anywhere in the text.
 * @param {string[]} entries
 * @param {string} lexName
 * @returns {(folded: string) => boolean}
 */
function anywhereMatcher(entries, lexName) {
  const { literals, regexes } = splitEntries(entries, lexName);
  const alt = literals.length ? new RegExp(literals.map(boundedLiteral).join('|'), 'u') : null;
  return (s) => (alt !== null && alt.test(s)) || regexes.some((r) => r.test(s));
}

/**
 * Whole-token match; with `elongated`, "mdrr" and "lool" match the forms "mdr" and "lol" (a form stretched by
 * repeating letters, never shortened: "jp" is not "jpp").
 * @param {string[]} entries
 * @param {string} lexName
 * @param {{ elongated: boolean, builtin?: RegExp }} o
 * @returns {(token: string) => boolean}
 */
function tokenMatcher(entries, lexName, o) {
  const { literals, regexes } = splitEntries(entries, lexName);
  const set = new Set(literals);
  /** @type {Map<string, number>} collapsed form → length of the shortest literal with that form */
  const stretched = new Map();
  if (o.elongated) {
    for (const l of literals) {
      const k = collapseRepeats(l);
      stretched.set(k, Math.min(stretched.get(k) ?? Infinity, l.length));
    }
  }
  return (t) => set.has(t)
    || (o.elongated && t.length >= (stretched.get(collapseRepeats(t)) ?? Infinity))
    || (o.builtin !== undefined && o.builtin.test(t))
    || regexes.some((r) => r.test(t));
}

const LEAD_WORD_RE = /^([\p{L}\p{N}]+(?:['-][\p{L}\p{N}]+)*'?)/u;
const LEAD_JUNK_RE = /^[^\p{L}\p{N}]+/u;

/**
 * Interrogative start of a sentence, after leading interjections or laughs ("bah pourquoi…", "mdr qui a fait ça").
 * Regex entries are tested on the whole text.
 * @param {string[]} entries
 * @param {(token: string) => boolean} skippable
 * @returns {(folded: string) => boolean}
 */
function startMatcher(entries, skippable) {
  const { literals, regexes } = splitEntries(entries, 'questionStarts');
  const tailOf = (/** @type {string} */ l) => (/[\p{L}\p{N}]$/u.test(l) ? '(?![\\p{L}\\p{N}-])' : '');
  const atStart = literals.length ? new RegExp(`^(?:${literals.map((l) => escapeRegex(l) + tailOf(l)).join('|')})`, 'u') : null;
  return (folded) => {
    if (regexes.some((r) => r.test(folded))) return true;
    if (atStart === null) return false;
    for (const sentence of folded.split(/[.!?\n]+/u)) {
      let rest = sentence.replace(LEAD_JUNK_RE, '');
      for (let m = LEAD_WORD_RE.exec(rest); m && skippable(m[1]) && !atStart.test(rest); m = LEAD_WORD_RE.exec(rest)) {
        rest = rest.slice(m[1].length).replace(LEAD_JUNK_RE, '');
      }
      if (atStart.test(rest)) return true;
    }
    return false;
  };
}

/** @type {WeakMap<object, CompiledLexicons>} */
const compiledCache = new WeakMap();

/**
 * @param {RawLexicons} raw
 * @returns {CompiledLexicons}
 */
function buildLexicons(raw) {
  /** @param {SharedLexiconName} name */
  const shared = (name) => {
    const given = entriesOf(raw[name]);
    return given.length ? given : [...FALLBACK_LEXICONS[name]];
  };
  /** @param {RuleLexiconName} name */
  const rule = (name) => [...RULE_LEXICONS[name], ...entriesOf(raw[name])];
  const laughToken = tokenMatcher(shared('laughs'), 'laughs', { elongated: true, builtin: LAUGH_RE });
  const filler = tokenMatcher(rule('fillers'), 'fillers', { elongated: false });
  return {
    compiled: true,
    laughToken,
    filler,
    questionStart: startMatcher([...shared('questionStarts'), ...rule('askGroup')], (t) => filler(t) || laughToken(t)),
    groupCue: anywhereMatcher(shared('groupCues'), 'groupCues'),
    secondPerson: anywhereMatcher(shared('secondPerson'), 'secondPerson'),
    realWorld: anywhereMatcher(shared('realWorld'), 'realWorld'),
    distressCue: anywhereMatcher(shared('distressCue'), 'distressCue'),
    sad: anywhereMatcher(rule('sad'), 'sad'),
    announce: anywhereMatcher(rule('announce'), 'announce'),
    turnCache: new WeakMap(),
  };
}

/**
 * Compiles rule lexicons (cached per object). null/undefined → the committed core/lexicons; an already compiled
 * value is returned as is; core/lexicons' own compiled form is accepted through its `raw`. Throws on an invalid regex.
 * @param {LexiconsInput} [lexicons]
 * @returns {CompiledLexicons}
 */
function compileLexicons(lexicons) {
  /** @type {object} */
  let raw = lexicons ?? LEXICONS;
  if (typeof raw !== 'object') throw new TypeError('lexiques : objet attendu');
  if ('compiled' in raw && raw.compiled === true) return /** @type {CompiledLexicons} */ (raw);
  if ('raw' in raw && raw.raw && typeof raw.raw === 'object' && !('laughs' in raw)) raw = raw.raw;
  let c = compiledCache.get(raw);
  if (!c) {
    c = buildLexicons(/** @type {RawLexicons} */ (raw));
    compiledCache.set(raw, c);
  }
  return c;
}

// ───────────────────────────── per-message analysis ─────────────────────────────

/**
 * @param {Turn} turn
 * @param {LexiconsInput} [lexicons]
 * @returns {TurnInfo}
 */
function analyzeTurn(turn, lexicons) {
  const lex = compileLexicons(lexicons);
  const text = turn.text ?? '';
  const media = turn.media ?? [];
  const hit = lex.turnCache.get(turn);
  if (hit && hit.text === text && hit.nMedia === media.length) return hit.info;

  const content = stripMedia(text, media);
  const nameText = speechText(content);
  const folded = foldText(content);
  const speech = foldText(nameText);
  const tokens = tokenize(folded);
  const leftovers = (text.match(PLACEHOLDER_RE) ?? []).filter((p) => !media.some((m) => m.label === p));
  const hasMedia = media.length > 0 || leftovers.length > 0 || HAS_URL_RE.test(text);

  const nonPunct = tokens.filter((t) => t.k !== 'punct');
  /** @param {Token} t */
  const isLaugh = (t) => t.k !== 'punct' && lex.laughToken(t.t);
  const laughOnly = !hasMedia && tokens.length > 0
    && tokens.every((t) => t.k !== 'word' || isLaugh(t))
    && tokens.some((t) => t.k !== 'punct' || t.t.includes('?'));
  const emojiOnly = !hasMedia && nonPunct.length > 0 && nonPunct.every((t) => t.k === 'emoji');

  /** @type {TurnInfo} */
  const info = {
    content,
    folded,
    nameText,
    tokens,
    words: tokens.filter((t) => t.k === 'word').length,
    hasMedia,
    linkMediaOnly: hasMedia && media.every((m) => m.kind === 'link') && leftovers.every((p) => LINK_PLACEHOLDER_RE.test(p)),
    placeholderOnly: hasMedia && nonPunct.length === 0,
    question: folded.includes('?') || lex.questionStart(speech),
    laughOnly,
    emojiOnly,
    hasLaugh: tokens.some(isLaugh),
    trivial: !hasMedia && (laughOnly || emojiOnly || nonPunct.length <= 2),
    secondPerson: lex.secondPerson(speech),
    group: lex.groupCue(speech),
    realWorld: lex.realWorld(speech),
    distress: lex.distressCue(speech),
    sad: lex.sad(speech),
    announce: lex.announce(speech),
  };
  lex.turnCache.set(turn, { text, nMedia: media.length, info });
  return info;
}

/**
 * A message people say something in: not deleted, not a command, not a system or external-bot message.
 * @param {Turn} t
 */
function isSpeech(t) {
  return !t.deleted && !t.isCommand && t.author.kind !== 'system' && t.author.kind !== 'extbot';
}

/**
 * Trivial turn (§9.3): laugh-only, emoji-only or ≤ 2 tokens, without media.
 * @param {Turn} turn
 * @param {LexiconsInput} [lexicons]
 */
function isTrivialTurn(turn, lexicons) {
  return analyzeTurn(turn, lexicons).trivial;
}

/**
 * Speaker identity used for alternation and "self": a persona's bot (teacher-forced turns included) is
 * `p:<personaId>`, a human `h:<personId>` (or `h:<userId>` when unknown).
 * @param {TurnAuthor} author
 */
function speakerKey(author) {
  return author.kind === 'persona' && author.personaId ? `p:${author.personaId}` : `h:${author.personId ?? author.id}`;
}

// ───────────────────────────── history ─────────────────────────────

/** @type {WeakMap<Burst, { transcript: TranscriptLike, version: number|undefined, turns: Turn[] }>} */
const beforeCache = new WeakMap();

/**
 * Up to LOOKBACK_TURNS non-deleted turns before the burst, oldest first. Relies on the per-channel `seq`.
 * @param {Burst} burst
 * @param {TranscriptLike|null|undefined} transcript
 * @returns {Turn[]}
 */
function turnsBefore(burst, transcript) {
  if (!transcript || burst.turns.length === 0) return [];
  const hit = beforeCache.get(burst);
  // a deletion keeps the transcript version: recompute when a cached turn has been deleted since
  if (hit && hit.transcript === transcript && hit.version === transcript.version && !hit.turns.some((t) => t.deleted)) return hit.turns;
  const ids = new Set(burst.turns.map((t) => t.id));
  const firstSeq = Math.min(...burst.turns.map((t) => t.seq));
  const turns = transcript.since(firstSeq - LOOKBACK_TURNS - 1)
    .filter((t) => !ids.has(t.id) && t.seq < firstSeq && !t.deleted)
    .sort((a, b) => a.seq - b.seq)
    .slice(-LOOKBACK_TURNS);
  beforeCache.set(burst, { transcript, version: transcript.version, turns });
  return turns;
}

/**
 * The channel as of the burst's last turn, oldest first, deleted turns excluded: turnsBefore(burst), then the
 * burst's turns together with any other turn the transcript holds between them (another author's message posted
 * in the middle of the burst).
 * @param {Burst} burst
 * @param {TranscriptLike|null|undefined} transcript
 * @returns {Turn[]}
 */
function burstTimeline(burst, transcript) {
  const own = burst.turns.filter((t) => !t.deleted);
  const before = turnsBefore(burst, transcript);
  const seqs = own.map((t) => t.seq);
  const first = Math.min(...seqs);
  const last = Math.max(...seqs);
  if (!transcript || !(last > first + 1)) return [...before, ...own];
  const ids = new Set(own.map((t) => t.id));
  const between = transcript.since(first).filter((t) => t.seq < last && !t.deleted && !ids.has(t.id));
  return [...before, ...[...own, ...between].sort((a, b) => a.seq - b.seq)];
}

// ───────────────────────────── scene ─────────────────────────────

/** @type {WeakMap<Scene, { hasMedia: boolean, banter: boolean, lex: CompiledLexicons, addressing: Addressing|null }>} */
const sceneState = new WeakMap();

/**
 * First match wins: laugh-only, placeholder-only media, sad (or distress), announce, question, any laugh, any media.
 * @param {{ laughOnly: boolean, mediaOnly: boolean, linkOnly: boolean, question: boolean, hasLaugh: boolean,
 *   hasMedia: boolean, sad: boolean, announce: boolean }} f
 * @returns {ReactClass}
 */
function reactClassOf(f) {
  if (f.laughOnly) return 'laugh';
  if (f.mediaOnly || f.linkOnly) return 'media';
  if (f.sad) return 'sad';
  if (f.announce) return 'announce';
  if (f.question) return 'question';
  if (f.hasLaugh) return 'laugh';
  if (f.hasMedia) return 'media';
  return 'other';
}

/** G14: the word of a GIF / of an emote (folded). */
const GIF_WORD_RE = /(?<![\p{L}\p{N}])gifs?(?![\p{L}\p{N}])/u;
const EMOTE_WORD_RE = /(?<![\p{L}\p{N}])(?:emotes?|emojis?|emoticones?)(?![\p{L}\p{N}])/u;
/**
 * G14: what makes that word a request — a verb asking for it, a 2nd-person owner, "t'as / vous avez / qqn a" (folded);
 * G14 review: "personne a / qui a" too (« personne a un gif ou quoi »; on the real corpus +3 GIF requests in 547,578
 * human messages, 2.3 per 10,000 in all).
 */
const ASK_CUE_RE = /(?<![\p{L}\p{N}])(?:envoie[sz]?|envoyez|balance[sz]?|balancez|mets|mettez|montre[sz]?|montrez|file[sz]?|filez|donne[sz]?|donnez|poste[sz]?|postez|sors|sortez|trouve[sz]?|trouvez|vos|tes|ton|ta|votre|t'?as|vous avez|qqn a|quelqu'?un a|personne a|qui a)(?![\p{L}\p{N}])/u;

/**
 * G14 (live test 2026-10-18: "send me your best GIFs" went unanswered by GIF): a human message of the burst asking for
 * a GIF (or an emote) — the word, with a question or a request cue. 'gif' wins over 'emote'. The Director hands it to
 * the planner of the bots it is meant for (addressed, or nobody else explicitly), which then draws that form.
 * @param {readonly TurnInfo[]} infos  the human messages of the burst
 * @returns {'gif'|'emote'|null}
 */
function askOf(infos) {
  /** @param {RegExp} word */
  const asked = (word) => infos.some((i) => word.test(i.folded) && (i.question || ASK_CUE_RE.test(i.folded)));
  return asked(GIF_WORD_RE) ? 'gif' : asked(EMOTE_WORD_RE) ? 'emote' : null;
}

/**
 * SPEC §4 buildScene(burst, transcript, lexicons) → Scene (§7.3). Commands, system and external-bot messages
 * are ignored. scene.ctxTypeFor(p) reads the addressing that analyze() binds to this scene; before that,
 * nobody is addressed.
 * @param {Burst} burst
 * @param {TranscriptLike|null|undefined} transcript
 * @param {LexiconsInput} [lexicons]  default: core/lexicons
 * @returns {Scene}
 */
function buildScene(burst, transcript, lexicons) {
  const lex = compileLexicons(lexicons);
  const speech = burst.turns.filter(isSpeech);
  const infos = speech.map((t) => analyzeTurn(t, lex));
  /** @param {(i: TurnInfo) => boolean} f */
  const any = (f) => infos.some(f);
  /** @param {(i: TurnInfo) => boolean} f */
  const all = (f) => infos.length > 0 && infos.every(f);

  const question = any((i) => i.question);
  const everyone = speech.some((t) => t.mentions.everyone && (t.author.kind === 'human' || t.teacherForced === true));
  const hasMedia = any((i) => i.hasMedia);
  const placeholderOnly = hasMedia && all((i) => i.placeholderOnly || (!i.hasMedia && i.tokens.length === 0));
  const linkOnly = placeholderOnly && all((i) => !i.hasMedia || i.linkMediaOnly);
  const mediaOnly = placeholderOnly && !linkOnly;
  const laughOnly = all((i) => i.laughOnly);
  const recent = burstTimeline(burst, transcript).filter(isSpeech).slice(-BANTER_TURNS);

  /** @type {Scene} */
  const scene = {
    question,
    group: everyone || any((i) => i.group),
    laughOnly,
    mediaOnly,
    linkOnly,
    realWorld: any((i) => i.realWorld) && (question || any((i) => i.secondPerson)),
    distressCue: any((i) => i.distress),
    reactClass: reactClassOf({
      laughOnly, mediaOnly, linkOnly, question, hasMedia,
      hasLaugh: any((i) => i.hasLaugh),
      sad: any((i) => i.sad || i.distress),
      announce: any((i) => i.announce),
    }),
    ctxTypeFor: (personaId) => ctxTypeOf(scene, null, { personaId }),
    words: infos.reduce((s, i) => s + i.words, 0),
    ask: askOf(speech.filter((t) => t.author.kind === 'human' || t.teacherForced === true).map((t) => analyzeTurn(t, lex))),
  };
  sceneState.set(scene, {
    hasMedia,
    banter: recent.some((t) => analyzeTurn(t, lex).hasLaugh),
    lex,
    addressing: null,
  });
  return scene;
}

/**
 * Lets scene.ctxTypeFor() see the addressing computed from this scene (called by addressing.analyze).
 * @param {Scene} scene
 * @param {Addressing} addressing
 */
function bindAddressing(scene, addressing) {
  const st = sceneState.get(scene);
  if (st) st.addressing = addressing;
}

/**
 * Compiled lexicons a scene was built with (core/lexicons for a scene not built by buildScene).
 * @param {Scene} scene
 */
function lexiconsOf(scene) {
  return sceneState.get(scene)?.lex ?? compileLexicons(null);
}

/**
 * @param {Addressing|null} a
 * @param {{ personaId?: PersonaId|null, personId?: PersonId|null }} target
 */
function weightOf(a, target) {
  if (!a) return 0;
  if (target.personaId != null) return a.bots[target.personaId]?.w ?? 0;
  if (target.personId != null) return a.humans[target.personId]?.w ?? 0;
  return 0;
}

/**
 * Someone other than `target` (exactly this bot, or exactly this human) is addressed with w ≥ min.
 * @param {Addressing|null} a
 * @param {{ personaId?: PersonaId|null, personId?: PersonId|null }} target
 * @param {number} min
 */
function otherAddressed(a, target, min) {
  if (!a) return false;
  const bot = target.personaId ?? null;
  const human = bot === null ? target.personId ?? null : null;
  return Object.entries(a.bots).some(([p, e]) => p !== bot && e.w >= min)
    || Object.entries(a.humans).some(([p, e]) => p !== human && e.w >= min);
}

/**
 * ctxType (§7.3) of a burst for a target: a persona live (`{ personaId }`, reads addressing.bots) or a human
 * offline (`{ personId }`, reads addressing.humans). `opener` and `late` come from the claim kind, not from here.
 * - question_to_me: addressed (w ≥ 0.6) and a question;  addressed: addressed;
 * - group_q: a question with a group cue, or with no explicit addressee at all (an open question);
 * - media: the burst has media;  banter: laugh tokens in the last 5 turns;  statement: otherwise.
 * @param {Scene} scene
 * @param {Addressing|null} addressing  null: the one bound by analyze()
 * @param {{ personaId?: PersonaId|null, personId?: PersonId|null }} target
 * @returns {CtxType}
 */
function ctxTypeOf(scene, addressing, target) {
  const st = sceneState.get(scene);
  const a = addressing ?? st?.addressing ?? null;
  if (weightOf(a, target) >= CTX_ADDRESSED_MIN) return scene.question ? 'question_to_me' : 'addressed';
  if (scene.question && (scene.group || !otherAddressed(a, target, CTX_ADDRESSED_MIN))) return 'group_q';
  if (st ? st.hasMedia : scene.mediaOnly || scene.linkOnly) return 'media';
  if (st ? st.banter : scene.laughOnly) return 'banter';
  return 'statement';
}

module.exports = {
  buildScene,
  askOf,
  ctxTypeOf,
  bindAddressing,
  lexiconsOf,
  compileLexicons,
  analyzeTurn,
  isSpeech,
  isTrivialTurn,
  speakerKey,
  turnsBefore,
  burstTimeline,
  tokenize,
  countWords,
  speechText,
  FALLBACK_LEXICONS,
  RULE_LEXICONS,
  LOOKBACK_TURNS,
  CTX_ADDRESSED_MIN,
};

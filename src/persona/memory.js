'use strict';
/**
 * Memory (SPEC §12, §4, §8.7): what a persona remembers beyond the prompt window.
 *
 * - **Summary**, per channel: ≤ 120 words "where the conversation stands", written by the cheap route (JSON mode,
 *   temperature 0.2) from a neutral render of the turns since the last summary plus the previous summary, when
 *   ≥ `memory.summaryEvery` turns have fallen out of the prompt window, or when a conversation closes (gap > convGap
 *   after ≥ 10 turns). Injected only when the prompt window does not reach the start of the conversation; the
 *   previous conversation's summary only while it is < 6 h old (A8.7); an initiative opener asks for the channel's
 *   summary whatever the window and its age (`includeSummary: true`, A8.9). The injected text (resume, then running
 *   jokes, then open questions) is capped at 120 words in total (A8.7).
 * - **Facts** `{subject, category, text, sourceIds, conf, expiresAt}`, from the same call: whitelisted categories and
 *   the safety.factAllowed privacy gate (every person's private terms included, A7.6). Plans expire at their deadline
 *   + 2 d, the others after `memory.factsTtlDays`. ≤ 5 about the people in the window, never about the persona's twin.
 * - **Self-claims**: what a bot stated (`engagements_bots`), origin 'self', `memory.selfClaimTtlDays`; ≤ 3 by keyword
 *   overlap with the window (or said in the last 24 h).
 *
 * Privacy and twin rules:
 * - a fact must cite (by line number) at least one HUMAN message of the batch: a bot's line never becomes a fact
 *   about a person; and its subject (`qui`) must be grounded in its cited human lines (A8.7): the author of one of
 *   them, a person one of them names or mentions, or the person one of them replies to (a bot's line naming someone
 *   grounds nothing). Its `sourceIds` are every message the call saw (reply targets quoted in "↪" included) plus the
 *   previous summary it read (`summary:<channelId>:<uptoSeq>`), so deleting any of them deletes the fact (§12), and
 *   a summary that goes stale takes the facts derived through it along (A7.9);
 * - a deleted message marks the summaries that may contain it stale (Store.purgeMessage): a stale summary is never
 *   injected nor read as "previous summary"; the latest is regenerated at the next job from the newest valid one.
 *   A result whose input lost a message during the LLM call is discarded;
 * - `forget` purges the facts and records when, so that a regeneration from older messages cannot bring them back;
 * - twin precedence ("fait foi"): a fact cited from its subject's own message gets conf 1, supersedes the older
 *   hearsay on the same subject and category (and older first-hand facts sharing a keyword), and hides the hearsay
 *   on that topic from the prompt.
 *
 * G15 (live test 2026-10-20: the same gag came back session after session, and the summaries' comments on « the bots »
 * reached every prompt): an item given to a prompt (a running gag, an open question, an opener's hint — server-wide —,
 * another fact, a bot's own claim, the previous conversation's summary — per bot) is not given again for `memory.reuseCooldownHours`; an item the
 * bot's own recent outputs already used is left out; at most `memory.gagsPerPrompt` running gags per prompt; a memory line
 * that comments on « the bots » / « the humans » is never injected; the persona reads every name as in its transcript
 * (People.viewText: another bot by its plain first name). A new summary does not carry a running gag or an open question
 * of the previous one that its messages did not bring back.
 *
 * Logs carry ids, counts and reasons only, never text. Pure (SPEC §1): store, LLM, clock, transcripts and denylist
 * are injected.
 */
const { render, isRenderable, estimateTokens, hhmm } = require('../core/render');
const { foldText } = require('../core/normalize');
const { RealClock } = require('../core/clock');
const { factAllowed, checkLocal, foldVariants } = require('../safety/safety');
const { charShingles, jaccard, escapeRe } = require('../post/text');
const { STOPWORDS: TOPIC_STOPWORDS, namesOf, STEM } = require('../core/topic');
const { nullLogger } = require('../obs/log');
const PRIVATE = require('../safety/lexicons/private.json');

/** @typedef {import('../types').Turn} Turn */
/** @typedef {import('../types').PersonId} PersonId */
/** @typedef {import('../types').PersonaId} PersonaId */
/** @typedef {import('../types').MemoryBlock} MemoryBlock */
/** @typedef {import('../types').Denylist} Denylist */
/** @typedef {import('../types').Clock} Clock */
/** @typedef {import('../types').Logger} Logger */
/** @typedef {import('../store/repos').Store} Store */
/** @typedef {import('../store/repos').SummaryRow} SummaryRow */
/** @typedef {import('../store/repos').Fact} Fact */
/** @typedef {import('../store/repos').NewFact} NewFact */
/** @typedef {import('../core/people').People} People */
/** @typedef {import('../llm/types').ChatOptions} ChatOptions */

/**
 * The part of LlmClient (src/llm/client.js) memory uses.
 * @typedef {{ chat: (o: ChatOptions) => Promise<{ choices: string[], finish?: string[], usd?: number }> }} MemoryLlm
 */

/**
 * Optional port: core/transcript.js TranscriptStore (RAM view of the prompt window and conversation boundaries).
 * @typedef {object} TranscriptsPort
 * @property {(channelId: string) => boolean} has
 * @property {(channelId: string) => { window: () => Turn[], convIdAt: (ts: number) => number, convGapMs?: number }} get
 */

/**
 * The parts of GlobalConfig memory reads (GlobalConfig is assignable to it).
 * @typedef {object} MemoryConfig
 * @property {string} [timeZone]
 * @property {{ summaryEvery?: number, factsTtlDays?: number, selfClaimTtlDays?: number, reuseCooldownHours?: number,
 *   gagsPerPrompt?: number }} [memory]
 * @property {{ promptTurns?: number, promptTokens?: number, ramPerChannel?: number, keepDays?: number }} [transcript]
 */

/**
 * @typedef {object} MemoryDeps
 * @property {Store} store  runtime store (summaries, facts, turns, kv)
 * @property {MemoryLlm} llm
 * @property {People} people
 * @property {Clock} [clock]
 * @property {Logger} [log]
 * @property {MemoryConfig} [cfg]
 * @property {TranscriptsPort|null} [transcripts]  window / conversation start from RAM; else read from the store
 * @property {Denylist|null} [denylist]  data/safety/denylist.json (global + every person's private terms, A7.6)
 * @property {(channelId: string) => number|undefined} [convGapMin]  stats/_global.json convGapMinByChannel
 */

/**
 * @typedef {object} ForPromptOptions
 * @property {number} [windowStartSeq]  seq of the oldest turn the prompt really renders (default: the transcript window)
 * @property {boolean} [includeSummary]  true: always (initiative openers, §16); false: never; default: §12 rule
 */

/**
 * G15: what one prompt may take from memory (Memory._reuse).
 * @typedef {object} Reuse
 * @property {(scope: string, kind: string, text: string) => string} key  cooldown key of an item (scope `all` or a persona)
 * @property {(key: string) => boolean} cooling  given to a prompt within the cooldown
 * @property {(text: string, min?: number) => boolean} used  the persona's own recent outputs already used it (min shared stems,
 *   default 2)
 * @property {() => number} gagsLeft
 * @property {(key: string) => void} take
 * @property {(key: string) => void} takeGag
 * @property {() => void} commit
 */

/**
 * @typedef {{ due: false, reason: string }
 *   | { due: true, reason: 'stale'|'window'|'closed', turns: Turn[], uptoSeq: number, prev: SummaryRow|null }} SummaryPlan
 */

/**
 * Counts only (safe to log).
 * @typedef {object} SummarizeResult
 * @property {boolean} ran  a summary row was written
 * @property {string} reason  'stale' | 'window' | 'closed', or why nothing was written ('waiting', 'nothing', 'busy',
 *   'backoff', 'llm', 'parse', 'changed', 'error')
 * @property {number} [uptoSeq]
 * @property {number} [facts]  facts stored
 * @property {number} [selfClaims]  self-claims stored
 * @property {Record<string, number>} [dropped]  facts and claims dropped, by reason
 */

const DAY_MS = 86_400_000;
const MIN_MS = 60_000;
/** §12: a conversation "closes" after a gap longer than convGap, with at least this many turns to summarize. */
const CLOSE_MIN_TURNS = 10;
/** Same default as core/transcript.js. */
const DEFAULT_CONV_GAP_MIN = 30;
/** One call reads at most this many turns (the newest ones): a summary is about where things stand now. */
const MAX_BATCH_TURNS = 150;
/** Turns read from the store to find them (bounded scan, newest end). */
const SCAN_TURNS = 600;
const INPUT_MAX_TOKENS = 4500;
/**
 * Fits the largest answer the job keeps (120-word resume, 5 + 5 items, MAX_FACTS_OUT facts, MAX_CLAIMS_OUT claims,
 * ≈ 1.1k tokens): a cut answer is unreadable JSON, and the same batch would fail again after the back-off.
 */
const OUTPUT_MAX_TOKENS = 1500;
const SUMMARY_WORDS = 120;
/** A8.7: the summary injected in a prompt (resume + running jokes + open questions) is capped at this many words. */
const PROMPT_SUMMARY_WORDS = 120;
/** A part of the injected summary is clipped only if at least this many words fit; else it is left out. */
const PROMPT_SUMMARY_MIN_PART = 8;
/** A8.7: the previous conversation's summary is injected only while it is younger than this. */
const PREV_SUMMARY_MAX_AGE_MS = 6 * 3_600_000;
const ITEM_WORDS = 25;
const FACT_WORDS = 30;
const MAX_ITEMS = 5;
const MAX_FACTS_OUT = 12;
const MAX_CLAIMS_OUT = 6;
const MAX_LEGEND = 40;
/** conf of a fact reported by someone else than its subject (first-hand = 1, §12 twin precedence). */
const HEARSAY_CONF = 0.6;
const PLAN_GRACE_DAYS = 2;
/** A plan without a date: not in the spec; plans go stale fast. */
const PLAN_UNDATED_DAYS = 14;
const PLAN_MAX_DAYS = 365;
const PROMPT_FACTS = 5;
const PROMPT_FACTS_PER_SUBJECT = 2;
const PROMPT_SELF_CLAIMS = 3;
/** A self-claim younger than this is "said recently" even without keyword overlap. */
const SELF_RECENT_MS = DAY_MS;
const RECENT_FACT_MS = 7 * DAY_MS;
/** Texts at least this close (char-3 Jaccard) are the same fact. */
const DUP_JACCARD = 0.75;
const RETRY_MIN_MS = 5 * MIN_MS;
const RETRY_MAX_MS = 60 * MIN_MS;
/** Every summary row of a channel (30-day retention), for the stale-summary purge. */
const ALL_SUMMARIES = 100_000;
const KV_FORGOTTEN = 'memory.forgotten';
const SUMMARY_SOURCE = 'summary:';
/** A rendered turn line starts with its time (render.js); gap markers and "[…]" do not. */
const TURN_LINE = /^\[\d{2}:\d{2}\] /;
/** G15: the cooldown marks of the memory items given to prompts (key → time), in the store's kv. */
const KV_REUSE = 'memory.reuse';
/** G15: the persona's own outputs (the newest within the cooldown) an item may already be used in. */
const REUSE_OWN_OUTPUTS = 30;
/** G15: the cooldown marks kept, at most (the oldest go first). */
const REUSE_MAX_MARKS = 2000;
/**
 * G15: a memory line about « the bots » / « the humans » as such — the memory call's comments on the bots' answers
 * (« les bots répondent à côté », « aucun humain n'intervient »), never something a friend remembers. The labels
 * « (bot) », « (toi) », « (le vrai) » are left out first.
 */
const META_RE = /(?<![\p{L}\p{N}])(?:bots?|robots?|humains?)(?![\p{L}\p{N}])/iu;
const LABEL_RE = /\((?:bot|toi|le vrai)\)/giu;
/** G15: a fact of this category is a running gag (the per-prompt gag limit counts it). */
const GAG_CATEGORY_RE = /running|blague|vanne|gag/iu;
/** G15: an elided article or pronoun at the start of a word (« l'enclos »). */
const ELISION_RE = /^(?:[cdjlmnst]|qu|jusqu|lorsqu|puisqu|quoiqu)'/u;

/** @type {Readonly<MemoryBlock>} */
const EMPTY_BLOCK = Object.freeze({ summary: null, facts: [], selfClaims: [] });

// ───────────────────────────── categories ─────────────────────────────

/** Same key as safety.factAllowed (accents, case, "_"/"-" and spaces around "/" ignored). @param {unknown} c */
function categoryKey(c) {
  return foldVariants(String(c ?? '')).base.replace(/[_-]+/g, ' ').replace(/\s*\/\s*/g, '/').replace(/\s+/g, ' ').trim();
}

/** Display label of the canonical categories whose private.json key is folded. @type {Record<string, string>} */
const CATEGORY_LABELS = { medias: 'médias', 'etudes/boulot': 'études/boulot' };
/** folded variant → canonical key (the §12 whitelist, src/safety/lexicons/private.json) */
const CATEGORY_OF = new Map(
  Object.entries(PRIVATE.categories).flatMap(([key, variants]) => [key, ...variants].map((v) => /** @type {[string, string]} */ ([categoryKey(v), key]))),
);

/**
 * The category of a fact: a known label is canonicalized (private.json synonyms); since A10.3 any other short
 * non-empty label is kept as its own category. Null only for an empty or overlong label.
 * @param {unknown} category
 * @returns {{ key: string, label: string }|null}
 */
function canonicalCategory(category) {
  const folded = categoryKey(category);
  const key = CATEGORY_OF.get(folded);
  if (key) return { key, label: CATEGORY_LABELS[key] ?? key };
  const label = String(category ?? '').trim().toLowerCase();
  return folded && label.length <= 40 ? { key: folded, label } : null;
}

/** @param {string} category */
const catKey = (category) => canonicalCategory(category)?.key ?? categoryKey(category);

// ───────────────────────────── small text helpers ─────────────────────────────

/** @param {unknown} v */
const str = (v) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
/** @param {string} s */
const oneLine = (s) => s.replace(/\s+/g, ' ').trim();

/** @param {string} s @param {number} n */
function clipWords(s, n) {
  const words = s.split(' ').filter(Boolean);
  return words.length <= n ? words.join(' ') : `${words.slice(0, n).join(' ').replace(/[\s,;:]+$/u, '')}…`;
}

/** @param {unknown} v @returns {unknown[]} */
const list = (v) => (Array.isArray(v) ? v : []);

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

const STOPWORDS = new Set((
  'les des une est pas que qui quoi dans pour avec sur par mais plus tout tous toute toutes fait faire font sont son '
  + 'ses leur leurs elle ils elles nous vous lui eux ont avait etait sera aussi tres bien comme quand alors donc car '
  + 'cette ces cet celui celle ceux cela ici aux moi toi mon ton mes tes nos vos ouais oui non deja encore jamais '
  + 'rien trop peu beaucoup souvent toujours moment depuis vers chez sans sous entre apres avant quel quelle '
  + 'joue jouer aime adore deteste veut pense trouve prefere dit dire the and for you are was not but can have has '
  + 'this that with from they what'
).split(' '));

/** Content words (≥ 3 letters, no stopword) of a folded text. @param {string} folded @returns {Set<string>} */
function wordSet(folded) {
  return new Set((folded.match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter((w) => !STOPWORDS.has(w)));
}

/** @param {Set<string>} a @param {Set<string>} b */
function overlap(a, b) {
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n;
}

/** @param {string} a @param {string} b */
function sameFact(a, b) {
  const fa = foldText(a).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const fb = foldText(b).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return fa === fb || jaccard(charShingles(fa, 3), charShingles(fb, 3)) >= DUP_JACCARD;
}

/**
 * G15: the content stems of a memory line or an output (core/topic.js's words: no function word, filler or person's name,
 * compared on their first STEM letters; numbers of two digits or more kept: « 10 euros »).
 * @param {string} text @param {ReadonlySet<string>} names
 * @returns {Set<string>}
 */
function stemsOf(text, names) {
  /** @type {Set<string>} */
  const out = new Set();
  const f = foldText(String(text ?? '').replace(LABEL_RE, ' ').replace(/<a?:\w+:\d+>|<@[!&]?\d+>/g, ' ')).replace(/[’‘]/g, "'");
  for (const raw of f.split(/[^\p{L}\p{N}']+/u)) {
    const w = raw.replace(/^'+|'+$/g, '').replace(ELISION_RE, '').replace(/(\p{L})\1+$/u, '$1');
    if (/^\p{N}+$/u.test(w)) {
      if (w.length >= 2) out.add(w);
      continue;
    }
    if ([...w].length < 3 || TOPIC_STOPWORDS.has(w) || STOPWORDS.has(w) || names.has(w)) continue;
    out.add([...w].slice(0, STEM).join(''));
  }
  return out;
}

/**
 * G15: `item` is used in `text` (both stems): they share min(`min`, |item|) stems (2 by default).
 * @param {ReadonlySet<string>} item @param {ReadonlySet<string>} text @param {number} [min]
 */
function usedIn(item, text, min = 2) {
  const need = Math.min(min, item.size);
  if (!need) return false;
  let n = 0;
  for (const w of item) if (text.has(w) && ++n >= need) return true;
  return false;
}

/** G15: a memory line about the bots / humans as such (META_RE). @param {string} text */
function isMeta(text) {
  return META_RE.test(String(text ?? '').replace(LABEL_RE, ' '));
}

/** @param {string} text */
const sentencesOf = (text) => text.split(/(?<=[.!?…])\s+/u).map((x) => x.trim()).filter(Boolean);

/**
 * Keeps the sentences that checkLocal accepts (redlines, PII, private terms): a summary is injected into every
 * persona's prompt for days.
 * @param {string} text @param {Denylist|null} denylist
 */
function safeSentences(text, denylist) {
  return text.split(/(?<=[.!?…])\s+/u).filter((s) => s.trim() && checkLocal(s, { denylist }).ok).join(' ').trim();
}

// ───────────────────────────── dates ─────────────────────────────

/** @type {Map<string, Intl.DateTimeFormat>} */
const FORMATS = new Map();

/** @param {string} tz @param {'long'|'iso'} kind */
function fmt(tz, kind) {
  const k = `${tz}|${kind}`;
  let f = FORMATS.get(k);
  if (!f) {
    f = kind === 'long'
      ? new Intl.DateTimeFormat('fr-FR', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
      : new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
    FORMATS.set(k, f);
  }
  return f;
}

/** "2026-10-09" in the time zone. @param {number} ts @param {string} tz */
function isoDay(ts, tz) {
  /** @type {Record<string, string>} */
  const p = {};
  for (const { type, value } of fmt(tz, 'iso').formatToParts(ts)) p[type] = value;
  return `${p.year}-${p.month}-${p.day}`;
}

/**
 * A plan's deadline (AAAA-MM-JJ, or JJ/MM/AAAA), as UTC midnight of that day; null if absent or invalid.
 * @param {unknown} v
 * @returns {number|null}
 */
function parseDeadline(v) {
  const s = str(v).trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  /** @type {number[]} */
  let ymd;
  if (m) ymd = [Number(m[1]), Number(m[2]), Number(m[3])];
  else if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s))) ymd = [Number(m[3]), Number(m[2]), Number(m[1])];
  else return null;
  const [y, mo, d] = ymd;
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const ts = Date.UTC(y, mo - 1, d);
  return new Date(ts).getUTCDate() === d ? ts : null;
}

/**
 * §12 expiry: plans at their deadline + 2 days (undated plans after 14 days), the others after factsTtlDays.
 * null: a plan whose deadline is already past.
 * @param {string} key canonical category
 * @param {unknown} echeance
 * @param {number} now
 * @param {number} factsTtlDays
 * @returns {number|null}
 */
function expiryOf(key, echeance, now, factsTtlDays) {
  if (key !== 'plans') return now + factsTtlDays * DAY_MS;
  const deadline = parseDeadline(echeance);
  if (deadline === null) return now + Math.min(PLAN_UNDATED_DAYS, factsTtlDays) * DAY_MS;
  const exp = deadline + DAY_MS + PLAN_GRACE_DAYS * DAY_MS; // end of the deadline day, + 2 d (covers any time zone)
  if (exp <= now) return null;
  return Math.min(exp, now + PLAN_MAX_DAYS * DAY_MS);
}

// ───────────────────────────── window and conversation ─────────────────────────────

/**
 * seq of the oldest turn of the prompt window over `turns` (ascending, renderable): the newest ≤ maxTurns within an
 * estimate of maxTokens, as ChannelTranscript.window() computes it. null if there is no turn.
 * @param {readonly Turn[]} turns
 * @param {number} maxTurns
 * @param {number} maxTokens
 * @returns {number|null}
 */
function windowStart(turns, maxTurns, maxTokens) {
  let tokens = 0;
  let n = 0;
  /** @type {number|null} */
  let start = null;
  for (let i = turns.length - 1; i >= 0 && n < maxTurns; i--) {
    const cost = estimateTokens(turns[i].text.slice(0, 301)) + 6;
    if (n > 0 && tokens + cost > maxTokens) break;
    tokens += cost;
    n++;
    start = turns[i].seq;
  }
  return start;
}

/**
 * seq of the first turn of the conversation going on at `now` (as ChannelTranscript.convIdAt): after a gap longer
 * than gapMs, the conversation the next turn will open (last seq + 1).
 * @param {readonly Turn[]} turns ascending
 * @param {number} now
 * @param {number} gapMs
 */
function convStart(turns, now, gapMs) {
  if (!turns.length) return 1;
  let i = turns.length - 1;
  if (now - turns[i].ts > gapMs) return turns[i].seq + 1;
  while (i > 0 && turns[i].ts - turns[i - 1].ts <= gapMs) i--;
  return turns[i].seq;
}

// ───────────────────────────── summary call ─────────────────────────────

/**
 * Neutral render (viewer = none, §12) of a batch, each turn line numbered "(n) " so that facts can cite their
 * sources. `shown[n - 1]` is the turn of line n; empty when the render's format was not recognized (then no fact
 * can cite anything, and none is kept).
 * @param {readonly Turn[]} turns
 * @param {{ people: People, tz: string, now: number, lookup?: (id: string) => Turn|null|undefined }} o
 * @returns {{ text: string, shown: Turn[], seen: Turn[] }} seen: every turn the call may have read
 */
function numberedRender(turns, o) {
  const vis = turns.filter(isRenderable).sort((a, b) => a.ts - b.ts || a.seq - b.seq);
  if (!vis.length) return { text: '', shown: [], seen: [] };
  const { text } = render(vis, {
    viewer: null, people: o.people, tz: o.tz, now: o.now, maxTokens: INPUT_MAX_TOKENS, maxTurns: vis.length,
    lookup: o.lookup, reactionsMaxAgeMin: 0,
  });
  const lines = text.split('\n');
  const count = lines.filter((l) => TURN_LINE.test(l)).length;
  if (count === 0 || count > vis.length) return { text, shown: [], seen: vis };
  // render keeps the newest turns that fit (no pins): the turn lines are the last `count` turns, in order
  const shown = vis.slice(vis.length - count);
  let k = 0;
  return { text: lines.map((l) => (TURN_LINE.test(l) ? `(${++k}) ${l}` : l)).join('\n'), shown, seen: shown };
}

/**
 * Who appears in a batch, as the render names them → the id the call must answer with.
 * @param {readonly Turn[]} turns
 * @param {People} people
 * @returns {Map<string, string>} label → personId (humans) or personaId (bots)
 */
function participants(turns, people) {
  /** @type {Map<string, string>} */
  const out = new Map();
  const add = (/** @type {string} */ label, /** @type {string} */ id) => {
    if (out.size < MAX_LEGEND && label && !out.has(label)) out.set(label, id);
  };
  for (const t of turns) {
    const a = t.author;
    if (a.kind === 'persona' && a.personaId) add(people.authorLabel(a, null), a.personaId);
    else if (a.kind === 'human' && a.personId) add(people.personLabel(a.personId, null), a.personId);
  }
  for (const t of turns) for (const m of people.matchNames(t.text)) add(people.personLabel(m.personId, null), m.personId);
  return out;
}

const SYSTEM_PROMPT = [
  'Tu tiens la mémoire d’un serveur Discord entre potes. On te donne le résumé précédent (s’il existe) et les nouveaux messages, numérotés.',
  'Réponds uniquement par un objet JSON de cette forme :',
  '{"resume":"…","blagues_en_cours":["…"],"questions_ouvertes":["…"],"faits":[{"qui":"<identifiant>","categorie":"jeux","fait":"…","echeance":null,"sources":[1]}],"engagements_bots":[{"bot":"<identifiant>","dit":"…","sources":[2]}]}',
  '',
  'Règles :',
  '- resume : où en est la conversation, en 120 mots maximum, factuel, sans jugement ni longue citation. Reprends le résumé précédent seulement s’il éclaire la suite. Écris les noms comme dans la discussion (« X (bot) » pour un bot). Dis qui a dit ou fait quoi, sans commenter « les bots », « les humains » ni la qualité des réponses.',
  '- blagues_en_cours : les vannes ou running gags actifs dans les nouveaux messages (pas ceux du résumé précédent qui n’y reviennent pas), 5 maximum, quelques mots chacun.',
  '- questions_ouvertes : les questions des nouveaux messages restées sans réponse, 5 maximum.',
  '- faits : seulement ce que des HUMAINS écrivent dans les nouveaux messages, sur eux-mêmes ou sur un autre humain. qui = l’identifiant de la personne concernée (liste des participants). categorie = un mot court (jeux, loisirs, plans, médias, opinions, études/boulot, running jokes, ou tout autre sujet : couple, famille, santé…). fait = une phrase courte à la 3e personne, sans le prénom (ex. « joue à Valorant en ce moment »). echeance = la date AAAA-MM-JJ d’un plan daté, sinon null. sources = les numéros des messages d’où vient le fait.',
  '- Jamais de numéro de téléphone, d’adresse précise, d’email ni de coordonnées bancaires. Jamais de fait tiré du message d’un bot ni du résumé précédent.',
  '- engagements_bots : ce qu’un bot (« X (bot) ») a affirmé ou promis : un avis, un choix, une promesse. bot = l’identifiant du bot. dit = ce qu’il a dit, en une phrase courte sans son nom (ex. « Silksong est le jeu de l’année »). sources = les numéros de ses messages.',
  '- Rien d’inventé ni de déduit : dans le doute, rien. Listes vides s’il n’y a rien.',
].join('\n');

/**
 * §12 summary call messages (French).
 * @param {{ now: number, tz: string, legend: Map<string, string>, prevText: string, transcript: string }} o
 * @returns {ChatOptions['messages']}
 */
function summaryMessages({ now, tz, legend, prevText, transcript }) {
  const people = [...legend].map(([label, id]) => `- ${label} → ${id}`);
  const user = [
    `Nous sommes le ${fmt(tz, 'long').format(now)}, ${hhmm(now, tz)} ; aujourd’hui = ${isoDay(now, tz)}.`,
    '',
    'Participants (nom affiché → identifiant) :',
    ...(people.length ? people : ['- (aucun)']),
    '',
    'Résumé précédent :',
    prevText || 'aucun',
    '',
    'Nouveaux messages (numérotés) :',
    transcript,
  ].join('\n');
  return [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: user }];
}

/**
 * The JSON object of a summary answer (code fences and text around it tolerated), or null.
 * @param {unknown} raw
 * @returns {Record<string, unknown>|null}
 */
function parseSummaryJson(raw) {
  const s = str(raw).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  for (const cand of [s, s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1)]) {
    try {
      const v = JSON.parse(cand);
      if (isObj(v)) return v;
    } catch {
      // next candidate
    }
  }
  return null;
}

/** @param {unknown} v @param {number} words */
function items(v, words) {
  return list(v).map((x) => clipWords(oneLine(str(x)), words)).filter(Boolean).slice(0, MAX_ITEMS);
}

/**
 * Summary text for a prompt (also the "previous summary" of the next call): resume, running jokes, open questions.
 * With `maxWords` (the prompt, A8.7) the parts are taken in that order while they fit; the first that does not is
 * clipped (when at least PROMPT_SUMMARY_MIN_PART words are left), the rest is left out.
 * @param {unknown} data a summaries row's data
 * @param {number} [maxWords]
 */
function summaryText(data, maxWords = Infinity) {
  if (!isObj(data)) return '';
  /** @param {unknown} v */
  const joined = (v) => {
    const xs = list(v).map((x) => oneLine(str(x)).replace(/[\s.;,]+$/u, '')).filter(Boolean);
    if (!xs.length) return '';
    const s = xs.join(' ; ');
    return /[?!…]$/u.test(s) ? s : `${s}.`;
  };
  const parts = [oneLine(str(data.resume))];
  const jokes = joined(data.blagues_en_cours);
  if (jokes) parts.push(`Blagues en cours : ${jokes}`);
  const questions = joined(data.questions_ouvertes);
  if (questions) parts.push(`Questions en suspens : ${questions}`);
  /** @type {string[]} */
  const out = [];
  let left = maxWords;
  for (const p of parts.filter(Boolean)) {
    const n = p.split(' ').filter(Boolean).length;
    if (n <= left) {
      out.push(p);
      left -= n;
      continue;
    }
    if (left >= PROMPT_SUMMARY_MIN_PART) out.push(clipWords(p, left));
    break;
  }
  return out.join(' ');
}

/**
 * Line numbers cited by a fact → those lines' turns.
 * @param {unknown} v
 * @param {readonly Turn[]} shown
 * @returns {Turn[]}
 */
function citedTurns(v, shown) {
  /** @type {Set<number>} */
  const nums = new Set();
  for (const x of Array.isArray(v) ? v : v === null || v === undefined ? [] : [v]) {
    const m = /\d+/.exec(str(x));
    const n = m ? Number(m[0]) : NaN;
    if (Number.isInteger(n) && n >= 1 && n <= shown.length) nums.add(n);
  }
  return [...nums].map((n) => shown[n - 1]);
}

/** @param {string} channelId @param {number} uptoSeq */
const summarySourceId = (channelId, uptoSeq) => `${SUMMARY_SOURCE}${channelId}:${uptoSeq}`;

/** @param {string} id @returns {{ channelId: string, uptoSeq: number }|null} */
function parseSummarySource(id) {
  if (!id.startsWith(SUMMARY_SOURCE)) return null;
  const rest = id.slice(SUMMARY_SOURCE.length);
  const i = rest.lastIndexOf(':');
  const uptoSeq = Number(rest.slice(i + 1));
  return i > 0 && Number.isInteger(uptoSeq) ? { channelId: rest.slice(0, i), uptoSeq } : null;
}

// ───────────────────────────── Memory ─────────────────────────────

class Memory {
  /** @param {MemoryDeps} deps */
  constructor({ store, llm, people, clock = new RealClock(), log = nullLogger, cfg = {}, transcripts = null, denylist = null, convGapMin }) {
    this.store = store;
    this.llm = llm;
    this.people = people;
    this.clock = clock;
    this.log = log;
    this.transcripts = transcripts;
    this.denylist = denylist;
    this.convGapMin = convGapMin;
    this.cfg = {
      tz: cfg.timeZone ?? 'Europe/Paris',
      summaryEvery: cfg.memory?.summaryEvery ?? 30,
      factsTtlDays: cfg.memory?.factsTtlDays ?? 60,
      selfClaimTtlDays: cfg.memory?.selfClaimTtlDays ?? 30,
      // G15: 0 turns the cooldown off (as before G15); 5 gags per prompt is the pre-G15 maximum
      reuseCooldownMs: Math.max(0, cfg.memory?.reuseCooldownHours ?? 48) * 3_600_000,
      gagsPerPrompt: Math.max(0, Math.min(MAX_ITEMS, cfg.memory?.gagsPerPrompt ?? 1)),
      promptTurns: cfg.transcript?.promptTurns ?? 40,
      promptTokens: cfg.transcript?.promptTokens ?? 1400,
      ramPerChannel: cfg.transcript?.ramPerChannel ?? 300,
      keepDays: cfg.transcript?.keepDays ?? 30,
    };
    /** channels with a summary call in flight */
    /** @type {Set<string>} */
    this._inflight = new Set();
    /** @type {Map<string, { failures: number, retryAt: number }>} */
    this._backoff = new Map();
    /** per channel, the stale summaries (`uptoSeq@ts`) whose derived facts are already purged */
    /** @type {Map<string, Set<string>>} */
    this._purgedStale = new Map();
  }

  /**
   * Lets the owner of the TranscriptStore (the Director) plug it in after construction; without it the window and
   * the conversation start are recomputed from the store, with the same rules.
   * @param {TranscriptsPort|null} transcripts
   */
  attachTranscripts(transcripts) {
    this.transcripts = transcripts;
  }

  // ───────────── prompt (§10.2 MÉMOIRE) ─────────────

  /**
   * The MÉMOIRE section's data for persona `personaId` in `channelId`: the summary (if the window does not reach the
   * conversation start), ≤ 5 facts about the people in the window (never its twin) and ≤ 3 of its own recent claims.
   * Never throws: a failure gives an empty block (and a warning).
   * @param {PersonaId} personaId
   * @param {string} channelId
   * @param {Iterable<PersonId>} peopleInWindow  people in the window, plus the addressee
   * @param {string} windowFolded  the window's text (folded or not), for keyword overlap
   * @param {ForPromptOptions} [o]
   * @returns {MemoryBlock}
   */
  forPrompt(personaId, channelId, peopleInWindow, windowFolded, o = {}) {
    try {
      const now = this.clock.now();
      const twin = this.people.twinOf(personaId)?.personId ?? null;
      const subjects = [...new Set(peopleInWindow ?? [])].filter((p) => typeof p === 'string' && p && p !== twin);
      const winWords = wordSet(foldText(windowFolded ?? ''));
      const staleOf = this._staleCache();
      // G15: the cooldown marks and the persona's own recent outputs; what this prompt takes is marked once, at the end
      const reuse = this._reuse(personaId, now);
      const block = {
        summary: this._summaryFor(personaId, channelId, now, o, reuse),
        facts: this._factsFor(subjects, winWords, now, staleOf, reuse, personaId),
        selfClaims: this._selfClaimsFor(personaId, winWords, now, staleOf, reuse),
      };
      reuse.commit();
      return block;
    } catch (e) {
      this.log.warn('mémoire indisponible pour le prompt', { persona: personaId, channel: channelId, error: e instanceof Error ? e.name : 'erreur' });
      return { summary: null, facts: [], selfClaims: [] };
    }
  }

  /**
   * @param {PersonaId} personaId @param {string} channelId @param {number} now @param {ForPromptOptions} o
   * @param {Reuse} reuse  G15
   * @returns {string|null}
   */
  _summaryFor(personaId, channelId, now, o, reuse) {
    if (o.includeSummary === false) return null;
    const s = this.store.summaries.list(channelId, 200).find((r) => !r.stale) ?? null;
    if (!s) return null;
    const view = this._channelView(channelId, now, o);
    if (o.includeSummary !== true) {
      // §12: only when the window does not reach the conversation start, and only a summary of this conversation or
      // of the one right before it; the one before only while it is fresh (A8.7: < 6 h)
      if (view.windowStartSeq === null || view.windowStartSeq <= view.convStartSeq) return null;
      if (s.uptoSeq < view.convStartSeq - 1) return null;
      if (s.uptoSeq < view.convStartSeq && now - s.ts >= PREV_SUMMARY_MAX_AGE_MS) return null;
    }
    const data = this._promptSummaryData(personaId, channelId, s, s.uptoSeq < view.convStartSeq, reuse);
    const text = data ? safeSentences(summaryText(data, PROMPT_SUMMARY_WORDS), this.denylist) : '';
    return text ? this._forViewer(text, personaId) : null;
  }

  /**
   * G15: the parts of a summary a prompt gets. No part that comments on « the bots » / « the humans » (isMeta); at most
   * memory.gagsPerPrompt running gags, none given to a prompt within the cooldown (server-wide) nor already used in the
   * persona's own recent outputs. A summary of a previous conversation (`previous`: an opener's, or a reply's while it is
   * fresh, A8.7) goes to each persona once per cooldown, without the sentences and open questions its own outputs used
   * (and an open question once per cooldown server-wide); the summary of the conversation going on is its running
   * context (no cooldown on it). Null: nothing left.
   * @param {PersonaId} personaId @param {string} channelId @param {SummaryRow} s @param {boolean} previous @param {Reuse} reuse
   * @returns {Record<string, unknown>|null}
   */
  _promptSummaryData(personaId, channelId, s, previous, reuse) {
    const data = isObj(s.data) ? s.data : {};
    const sumKey = `${personaId}|s:${channelId}:${s.uptoSeq}`;
    if (previous && reuse.cooling(sumKey)) return null;
    const resume = sentencesOf(oneLine(str(data.resume))).filter((x) => !isMeta(x) && !(previous && reuse.used(x)));
    /** @type {string[]} */
    const gags = [];
    for (const g of items(data.blagues_en_cours, ITEM_WORDS)) {
      if (reuse.gagsLeft() <= 0) break;
      const key = reuse.key('all', 'g', g);
      if (isMeta(g) || reuse.cooling(key) || reuse.used(g)) continue;
      gags.push(g);
      reuse.takeGag(key);
    }
    const questions = items(data.questions_ouvertes, ITEM_WORDS)
      .filter((q) => !isMeta(q) && !(previous && (reuse.cooling(reuse.key('all', 'q', q)) || reuse.used(q))));
    if (previous) {
      reuse.take(sumKey);
      for (const q of questions) reuse.take(reuse.key('all', 'q', q));
    }
    if (!resume.length && !gags.length && !questions.length) return null;
    return { resume: resume.join(' '), blagues_en_cours: gags, questions_ouvertes: questions };
  }

  /**
   * @param {string} channelId @param {number} now @param {ForPromptOptions} o
   * @returns {{ windowStartSeq: number|null, convStartSeq: number }}
   */
  _channelView(channelId, now, o) {
    const given = typeof o.windowStartSeq === 'number' ? o.windowStartSeq : null;
    if (this.transcripts?.has(channelId)) {
      const tr = this.transcripts.get(channelId);
      const first = tr.window().find((t) => t.seq > 0);
      return { windowStartSeq: given ?? first?.seq ?? null, convStartSeq: tr.convIdAt(now) };
    }
    const turns = this.store.turns.recent(channelId, { limit: this.cfg.ramPerChannel, sinceTs: now - this.cfg.keepDays * DAY_MS });
    return {
      windowStartSeq: given ?? windowStart(turns.filter(isRenderable), this.cfg.promptTurns, this.cfg.promptTokens),
      convStartSeq: convStart(turns, now, this._convGapMs(channelId)),
    };
  }

  /**
   * The viewer's own bot "X (bot)" → "X (toi)", its twin "X" → "X (le vrai)", as in its transcript (§6.3); G15: another
   * persona bot "Y (bot)" → "Y" (People.viewText, its transcript label).
   * @param {string} text @param {PersonaId} personaId
   */
  _forViewer(text, personaId) {
    const twin = this.people.twinOf(personaId);
    let out = text;
    if (twin) {
      const name = this.people.displayName(twin.personId);
      out = out.split(`${name} (bot)`).join(`${name} (toi)`);
      const plain = new RegExp(`(?<![\\p{L}\\p{N}])(?<!\\bde )(?<!\\bd['’])${escapeRe(name)}(?![\\p{L}\\p{N}])(?!\\s*\\()`, 'gu');
      out = out.replace(plain, `${name} (le vrai)`);
    }
    return typeof this.people.viewText === 'function' ? this.people.viewText(out, personaId) : out;
  }

  /**
   * @param {PersonId[]} subjects @param {Set<string>} winWords @param {number} now
   * @param {(channelId: string) => Set<number>} staleOf
   * @param {Reuse} reuse  G15: a fact given to a prompt within the cooldown (a running gag: server-wide; another fact: to
   *   this persona, or to an opener's hint), used in the persona's own recent outputs or about the bots is left out; a
   *   running-gag fact counts in the gag limit
   * @param {PersonaId} personaId  G15: the viewer (names as in its transcript)
   * @returns {MemoryBlock['facts']}
   */
  _factsFor(subjects, winWords, now, staleOf, reuse, personaId) {
    if (!subjects.length) return [];
    const rows = this.store.facts.active({ now, subjects, origin: 'chat', limit: 200 }).filter((f) => this._usable(f, staleOf));
    // "fait foi": once a person said something himself on a topic, what others reported on it is left out
    const firstHand = new Set(rows.filter((f) => f.conf >= 1).map((f) => `${f.subject}|${catKey(f.category)}`));
    const scored = rows
      .filter((f) => f.conf >= 1 || !firstHand.has(`${f.subject}|${catKey(f.category)}`))
      .map((f) => ({
        f,
        s: 2 * Math.min(3, overlap(wordSet(foldText(f.text)), winWords)) + f.conf + (now - f.createdAt < RECENT_FACT_MS ? 0.5 : 0),
      }))
      .sort((a, b) => b.s - a.s || b.f.createdAt - a.f.createdAt || b.f.id - a.f.id);
    /** @type {Map<string, number>} */
    const perSubject = new Map();
    /** @type {MemoryBlock['facts']} */
    const out = [];
    for (const { f } of scored) {
      if (out.length >= PROMPT_FACTS) break;
      const n = perSubject.get(f.subject) ?? 0;
      if (n >= PROMPT_FACTS_PER_SUBJECT) continue;
      // G15: no comment on the bots, no fact given within the cooldown or already used by the persona, gags counted.
      // G15 review: a running gag cools down server-wide (the live test's recycled gag went from bot to bot); an ordinary
      // fact per bot (server-wide, 4 facts were left for 94 prompts of the live test; per bot, 40) — and server-wide
      // after an opener took it as its hint (noteHook)
      const gag = GAG_CATEGORY_RE.test(f.category);
      const key = reuse.key(gag ? 'all' : personaId, 'f', f.text);
      const hooked = !gag && reuse.cooling(reuse.key('all', 'f', f.text));
      if (isMeta(f.text) || hooked || reuse.cooling(key) || reuse.used(f.text) || (gag && reuse.gagsLeft() <= 0)) continue;
      if (gag) reuse.takeGag(key);
      else reuse.take(key);
      perSubject.set(f.subject, n + 1);
      out.push({ subject: f.subject, category: f.category, text: this._forViewer(f.text, personaId) });
    }
    return out;
  }

  /**
   * @param {PersonaId} personaId @param {Set<string>} winWords @param {number} now
   * @param {(channelId: string) => Set<number>} staleOf
   * @param {Reuse} reuse  G15: a claim given to this persona's prompt within the cooldown, or that its own outputs of the
   *   cooldown share a word with — the bot said it then: a claim is its own words (live test 2026-10-20: an opener played
   *   again the claim of the session before) — is left out (and one about the bots)
   * @returns {string[]}
   */
  _selfClaimsFor(personaId, winWords, now, staleOf, reuse) {
    const picked = this.store.facts.active({ now, subjects: [personaId], origin: 'self', limit: 100 })
      .filter((f) => this._usable(f, staleOf) && !isMeta(f.text) && !reuse.cooling(reuse.key(personaId, 'c', f.text)) && !reuse.used(f.text, 1))
      .map((f) => ({ f, o: overlap(wordSet(foldText(f.text)), winWords) }))
      .filter(({ f, o }) => o > 0 || now - f.createdAt < SELF_RECENT_MS)
      .sort((a, b) => b.o - a.o || b.f.createdAt - a.f.createdAt || b.f.id - a.f.id)
      .slice(0, PROMPT_SELF_CLAIMS);
    for (const { f } of picked) reuse.take(reuse.key(personaId, 'c', f.text));
    return picked.map(({ f }) => this._forViewer(f.text, personaId));
  }

  /**
   * G15: what a prompt may take from memory (memory.reuseCooldownHours, memory.gagsPerPrompt): the cooldown marks (kv
   * KV_REUSE, `<scope>|<kind>:<stems>` → time; scope `all` server-wide, else a persona id), the stems of the persona's own
   * outputs of the cooldown, the gags left; `commit` marks what the prompt took (read again first: compositions run side
   * by side). The cooldown at 0: nothing is marked nor left out (as before G15).
   * @param {PersonaId} personaId @param {number} now
   * @returns {Reuse}
   */
  _reuse(personaId, now) {
    const ms = this.cfg.reuseCooldownMs;
    const names = namesOf(this.people);
    /** @returns {Record<string, number>} */
    const read = () => {
      const v = this.store.kv.get(KV_REUSE, /** @type {Record<string, number>} */ ({}));
      return isObj(v) ? /** @type {Record<string, number>} */ (v) : {};
    };
    const marks = ms > 0 ? read() : {};
    /** @type {Set<string>[]} */
    let own = [];
    if (ms > 0) {
      try {
        own = this.store.outputs.recent(personaId, { sinceTs: now - ms, limit: REUSE_OWN_OUTPUTS }).map((r) => stemsOf(r.text, names));
      } catch {
        own = [];
      }
    }
    /** @type {Set<string>} */
    const taken = new Set();
    let gags = this.cfg.gagsPerPrompt;
    return {
      key: (scope, kind, text) => `${scope}|${kind}:${[...stemsOf(text, names)].sort().slice(0, 8).join(' ') || oneLine(foldText(text)).slice(0, 60)}`,
      cooling: (key) => ms > 0 && typeof marks[key] === 'number' && now - marks[key] < ms,
      used: (text, min = 2) => {
        if (!own.length) return false;
        const st = stemsOf(text, names);
        return own.some((o) => usedIn(st, o, min));
      },
      gagsLeft: () => gags,
      take: (key) => {
        if (ms > 0) taken.add(key);
      },
      takeGag: (key) => {
        gags--;
        if (ms > 0) taken.add(key);
      },
      commit: () => {
        if (!(ms > 0) || !taken.size) return;
        /** @type {Record<string, number>} */
        const next = {};
        for (const [k, ts] of Object.entries(read())) if (typeof ts === 'number' && now - ts < ms) next[k] = ts;
        for (const k of taken) next[k] = now;
        const keys = Object.keys(next);
        if (keys.length > REUSE_MAX_MARKS) for (const k of keys.sort((a, b) => next[a] - next[b]).slice(0, keys.length - REUSE_MAX_MARKS)) delete next[k];
        this.store.kv.set(KV_REUSE, next);
      },
    };
  }

  /**
   * G15: an opener's hint material (core/initiative.js pickHook) under the prompt's memory rules: the facts and the last
   * summary's open questions not given to a prompt within the cooldown, not used in the persona's own recent outputs,
   * not about the bots. noteHook marks the one the opener picked.
   * @template {{ text: string }} F
   * @template {{ data?: any }|null} S
   * @param {PersonaId} personaId @param {{ facts: F[], summary: S }} m @param {number} [now]
   * @returns {{ facts: F[], summary: S }}
   */
  forHook(personaId, { facts, summary }, now = this.clock.now()) {
    const reuse = this._reuse(personaId, now);
    const ok = (/** @type {unknown} */ t, /** @type {string} */ kind) => typeof t === 'string' && !isMeta(t)
      && !reuse.cooling(reuse.key('all', kind, t)) && !reuse.used(t);
    const qs = summary && isObj(summary.data) ? list(summary.data.questions_ouvertes) : null;
    return {
      facts: facts.filter((f) => ok(f.text, 'f')),
      summary: qs ? /** @type {S} */ ({ ...summary, data: { ...summary?.data, questions_ouvertes: qs.filter((q) => ok(q, 'q')) } }) : summary,
    };
  }

  /**
   * G15: the opener's hint (a plan fact or an open question) is marked like a fact / question given to a prompt.
   * @param {PersonaId} personaId @param {{ kind: string, text: string }|null} hook @param {number} [now]
   */
  noteHook(personaId, hook, now = this.clock.now()) {
    if (!hook || (hook.kind !== 'plan' && hook.kind !== 'question')) return;
    const reuse = this._reuse(personaId, now);
    reuse.take(reuse.key('all', hook.kind === 'plan' ? 'f' : 'q', hook.text));
    reuse.commit();
  }

  /**
   * Read-time checks: the privacy gate again (the denylist may have grown since), and not derived from a summary
   * that went stale (A7.9; normally purged already, see onDelete).
   * @param {Fact} f @param {(channelId: string) => Set<number>} staleOf
   */
  _usable(f, staleOf) {
    if (!factAllowed({ category: f.category, text: f.text }, { denylist: this.denylist })) return false;
    for (const id of f.sourceIds) {
      const s = parseSummarySource(id);
      if (s && staleOf(s.channelId).has(s.uptoSeq)) return false;
    }
    return true;
  }

  /** Stale summary seqs per channel, read once per call. @returns {(channelId: string) => Set<number>} */
  _staleCache() {
    /** @type {Map<string, Set<number>>} */
    const cache = new Map();
    return (channelId) => {
      let s = cache.get(channelId);
      if (!s) {
        s = new Set(this.store.summaries.list(channelId, 200).filter((r) => r.stale).map((r) => r.uptoSeq));
        cache.set(channelId, s);
      }
      return s;
    };
  }

  // ───────────── summary job (§12, §5.6 memory queue) ─────────────

  /**
   * Whether the channel needs a summary now, and of which turns (pure read).
   * - 'stale': the latest summary lost a message (A7.9): redo it from the newest valid one;
   * - 'window': ≥ summaryEvery turns since the last summary have fallen out of the prompt window;
   * - 'closed': the conversation closed (gap > convGap) with ≥ 10 turns since the last summary.
   * @param {string} channelId
   * @param {number} [now]
   * @returns {SummaryPlan}
   */
  summaryDue(channelId, now = this.clock.now()) {
    const rows = this.store.summaries.list(channelId, 200);
    const latest = rows[0] ?? null;
    if (latest?.stale) {
      const prev = rows.find((r) => !r.stale) ?? null;
      const turns = this._turnsIn(channelId, prev?.uptoSeq ?? 0, latest.uptoSeq).slice(-MAX_BATCH_TURNS);
      return { due: true, reason: 'stale', turns, uptoSeq: latest.uptoSeq, prev };
    }
    const pending = this._turnsIn(channelId, latest?.uptoSeq ?? 0, this.store.turns.maxSeq(channelId));
    if (!pending.length) return { due: false, reason: 'nothing' };
    const start = windowStart(pending, this.cfg.promptTurns, this.cfg.promptTokens) ?? Infinity;
    const fallen = pending.filter((t) => t.seq < start);
    if (fallen.length >= this.cfg.summaryEvery) {
      return { due: true, reason: 'window', turns: fallen.slice(-MAX_BATCH_TURNS), uptoSeq: fallen[fallen.length - 1].seq, prev: latest };
    }
    const last = pending[pending.length - 1];
    if (now - last.ts > this._convGapMs(channelId) && pending.length >= CLOSE_MIN_TURNS) {
      return { due: true, reason: 'closed', turns: pending.slice(-MAX_BATCH_TURNS), uptoSeq: last.seq, prev: latest };
    }
    return { due: false, reason: 'waiting' };
  }

  /**
   * Runs the summary call for the channel if one is due (see summaryDue). For the Director's 60 s memory loop.
   * Never throws; one call at a time per channel; after a failure the channel waits 5 min, doubling up to 1 h.
   * @param {string} channelId
   * @returns {Promise<SummarizeResult>}
   */
  async maybeSummarize(channelId) {
    if (this._inflight.has(channelId)) return { ran: false, reason: 'busy' };
    const now = this.clock.now();
    const b = this._backoff.get(channelId);
    if (b && now < b.retryAt) return { ran: false, reason: 'backoff' };
    this._inflight.add(channelId);
    try {
      this._purgeStaleDerived(channelId);
      const plan = this.summaryDue(channelId, now);
      if (!plan.due) return { ran: false, reason: plan.reason };
      return await this._summarize(channelId, plan, now);
    } catch (e) {
      this._failed(channelId, now);
      this.log.warn('résumé de salon en échec', { channel: channelId, error: e instanceof Error ? e.name : 'erreur' });
      return { ran: false, reason: 'error' };
    } finally {
      this._inflight.delete(channelId);
    }
  }

  /**
   * maybeSummarize on each channel, one after the other (they share the cheap route's rate limit).
   * @param {Iterable<string>} channelIds
   * @returns {Promise<Record<string, SummarizeResult>>}
   */
  async summarizeDue(channelIds) {
    /** @type {Record<string, SummarizeResult>} */
    const out = {};
    for (const ch of channelIds) out[ch] = await this.maybeSummarize(ch);
    return out;
  }

  /**
   * @param {string} channelId
   * @param {Extract<SummaryPlan, { due: true }>} plan
   * @param {number} now
   * @returns {Promise<SummarizeResult>}
   */
  async _summarize(channelId, plan, now) {
    const tz = this.cfg.tz;
    const prevData = plan.prev ? plan.prev.data : null;
    const rendered = numberedRender(plan.turns, { people: this.people, tz, now, lookup: (id) => this.store.turns.get(id)?.turn ?? null });
    if (!rendered.seen.length) {
      // a stale summary whose messages are all gone: carry the previous valid one forward (or an empty one), no call
      this.store.summaries.add({ channelId, uptoSeq: plan.uptoSeq, ts: now, data: { ...emptyData(plan, 0), ...(isObj(prevData) ? pickSummary(prevData) : {}) } });
      this.store.channels.setLastSummarySeq(channelId, plan.uptoSeq);
      return { ran: true, reason: plan.reason, uptoSeq: plan.uptoSeq, facts: 0, selfClaims: 0 };
    }

    const legend = participants(rendered.seen, this.people);
    // messages quoted from outside the batch ("↪ X « … »" lines) were read too: sources, and watched during the call
    const seenIds = new Set(rendered.seen.map((t) => t.id));
    const quoted = [...new Set(rendered.seen.map((t) => t.replyTo?.id ?? '').filter((id) => id && !seenIds.has(id)))];
    const quotedLive = quoted.filter((id) => {
      const r = this.store.turns.get(id);
      return r !== null && !r.turn.deleted;
    });
    /** @type {{ choices: string[], finish?: string[], usd?: number }} */
    let res;
    try {
      res = await this.llm.chat({
        purpose: 'summary', route: 'cheap', priority: 3, temperature: 0.2, responseFormat: 'json_object', maxTokens: OUTPUT_MAX_TOKENS,
        messages: summaryMessages({ now, tz, legend, prevText: summaryText(prevData), transcript: rendered.text }),
      });
    } catch (e) {
      this._failed(channelId, now);
      const kind = /** @type {{ kind?: unknown }} */ (e ?? {}).kind;
      const quiet = kind === 'budget' || kind === 'breaker_open' || kind === 'aborted' || kind === 'cache_miss';
      this.log[quiet ? 'debug' : 'warn']('résumé de salon : appel LLM en échec', { channel: channelId, cause: typeof kind === 'string' ? kind : 'erreur' });
      return { ran: false, reason: 'llm' };
    }

    // A7.9: a message read by the call (or the previous summary) was deleted meanwhile: the answer may quote it
    if (this._changedDuring(channelId, rendered.seen, plan.prev, quotedLive)) {
      this.log.debug('résumé de salon écarté : un message lu a été supprimé pendant l’appel', { channel: channelId });
      return { ran: false, reason: 'changed' };
    }
    const json = parseSummaryJson(res.choices[0]);
    if (!json) {
      this._failed(channelId, now);
      this.log.warn('résumé de salon illisible (JSON attendu)', { channel: channelId, finish: res.finish?.[0] ?? 'inconnu' });
      return { ran: false, reason: 'parse' };
    }

    const t1 = this.clock.now();
    const sourceIds = [
      ...seenIds, ...quoted, ...(plan.prev ? [summarySourceId(channelId, plan.prev.uptoSeq)] : []),
    ];
    /** @type {Record<string, number>} */
    const dropped = {};
    const drop = (/** @type {string} */ why) => {
      dropped[why] = (dropped[why] ?? 0) + 1;
    };
    const forgotten = this._forgotten();
    const facts = this._factsFrom(json, rendered.shown, legend, sourceIds, forgotten, t1, drop);
    const claims = this._claimsFrom(json, rendered.shown, rendered.seen, legend, sourceIds, forgotten, t1, drop);
    // G15 (live test 2026-10-20: the same running gags and open questions went from summary to summary): an item of the
    // previous summary is carried only when the new messages bring it back (its words in them)
    const names = namesOf(this.people);
    /** @type {Set<string>} */
    const batch = new Set();
    for (const t of rendered.seen) for (const w of stemsOf(t.text, names)) batch.add(w);
    /** @param {unknown} prevList @returns {(item: string) => boolean} */
    const fresh = (prevList) => {
      const prev = list(prevList).map((x) => str(x)).filter(Boolean);
      return (item) => {
        const st = stemsOf(item, names);
        const carried = prev.some((p) => sameFact(p, item) || usedIn(st, stemsOf(p, names)));
        return !carried || usedIn(st, batch);
      };
    };
    const prevParts = isObj(prevData) ? /** @type {Record<string, unknown>} */ (prevData) : {};
    const data = {
      ...emptyData(plan, rendered.seen.length),
      resume: safeSentences(clipWords(oneLine(str(json.resume ?? json['résumé'])), SUMMARY_WORDS), this.denylist),
      blagues_en_cours: items(json.blagues_en_cours, ITEM_WORDS).map((s) => safeSentences(s, this.denylist)).filter(Boolean)
        .filter(fresh(prevParts.blagues_en_cours)),
      questions_ouvertes: items(json.questions_ouvertes, ITEM_WORDS).map((s) => safeSentences(s, this.denylist)).filter(Boolean)
        .filter(fresh(prevParts.questions_ouvertes)),
    };

    const stored = this.store.db.tx(() => {
      this.store.summaries.add({ channelId, uptoSeq: plan.uptoSeq, ts: t1, data });
      this.store.channels.setLastSummarySeq(channelId, plan.uptoSeq);
      let nf = 0;
      let nc = 0;
      for (const f of facts) if (this._insertFact(f)) nf++;
      for (const c of claims) if (this._insertFact(c)) nc++;
      return { nf, nc };
    });
    this._backoff.delete(channelId);
    this.log.info('résumé de salon', {
      channel: channelId, reason: plan.reason, uptoSeq: plan.uptoSeq, turns: rendered.seen.length,
      factsStored: stored.nf, selfClaimsStored: stored.nc, dropped, usd: res.usd ?? 0,
    });
    return { ran: true, reason: plan.reason, uptoSeq: plan.uptoSeq, facts: stored.nf, selfClaims: stored.nc, dropped };
  }

  /**
   * Facts of a summary answer that pass every gate.
   * @param {Record<string, unknown>} json @param {Turn[]} shown @param {Map<string, string>} legend
   * @param {string[]} sourceIds @param {Record<string, number>} forgotten @param {number} now
   * @param {(why: string) => void} drop
   * @returns {NewFact[]}
   */
  _factsFrom(json, shown, legend, sourceIds, forgotten, now, drop) {
    /** @type {NewFact[]} */
    const out = [];
    for (const f of list(json.faits).slice(0, MAX_FACTS_OUT)) {
      if (!isObj(f)) {
        drop('shape');
        continue;
      }
      const subject = this._resolvePerson(f.qui, legend);
      if (!subject) {
        drop('person');
        continue;
      }
      const cat = canonicalCategory(f.categorie);
      if (!cat) {
        drop('category');
        continue;
      }
      const text = clipWords(oneLine(str(f.fait)), FACT_WORDS);
      if (!text) {
        drop('shape');
        continue;
      }
      if (!factAllowed({ category: cat.label, text }, { denylist: this.denylist })) {
        drop('privacy');
        continue;
      }
      // only what a human wrote becomes a fact about a person; a bot's line never does
      const cited = citedTurns(f.sources, shown);
      const human = cited.filter((t) => t.author.kind === 'human');
      if (!human.length) {
        drop('source');
        continue;
      }
      // A8.7: the subject must be someone the cited HUMAN lines are about (author, named, mentioned, replied to): a
      // bot's line naming someone never grounds a fact about him either
      if (!this._groundedSubjects(human).has(subject)) {
        drop('grounding');
        continue;
      }
      if (this._isForgotten([subject, ...this._named(text)], human, forgotten)) {
        drop('forgotten');
        continue;
      }
      const expiresAt = expiryOf(cat.key, f.echeance, now, this.cfg.factsTtlDays);
      if (expiresAt === null) {
        drop('expired');
        continue;
      }
      const firstHand = human.some((t) => t.author.personId === subject);
      out.push({
        subject, origin: 'chat', category: cat.label, text, sourceIds, conf: firstHand ? 1 : HEARSAY_CONF, createdAt: now, expiresAt,
      });
    }
    return out;
  }

  /**
   * Self-claims (engagements_bots): only for a bot that spoke in the batch.
   * @param {Record<string, unknown>} json @param {Turn[]} shown @param {Turn[]} seen @param {Map<string, string>} legend
   * @param {string[]} sourceIds @param {Record<string, number>} forgotten @param {number} now
   * @param {(why: string) => void} drop
   * @returns {NewFact[]}
   */
  _claimsFrom(json, shown, seen, legend, sourceIds, forgotten, now, drop) {
    /** @type {NewFact[]} */
    const out = [];
    const botLines = seen.filter((t) => t.author.kind === 'persona' && t.author.personaId);
    const bots = new Set(botLines.map((t) => /** @type {string} */ (t.author.personaId)));
    for (const c of list(json.engagements_bots).slice(0, MAX_CLAIMS_OUT)) {
      if (!isObj(c)) {
        drop('shape');
        continue;
      }
      const raw = oneLine(str(c.bot));
      const bot = bots.has(raw) ? raw : legend.get(raw) ?? null;
      if (!bot || !bots.has(bot)) {
        drop('bot');
        continue;
      }
      const text = clipWords(oneLine(str(c.dit)), FACT_WORDS);
      if (!text) {
        drop('shape');
        continue;
      }
      if (!factAllowed({ category: 'opinions', text }, { denylist: this.denylist })) {
        drop('privacy');
        continue;
      }
      const cited = citedTurns(c.sources, shown).filter((t) => t.author.personaId === bot && t.author.kind === 'persona');
      const own = cited.length ? cited : botLines.filter((t) => t.author.personaId === bot);
      const twin = this.people.twinOf(bot)?.personId;
      if (this._isForgotten([...(twin ? [twin] : []), ...this._named(text)], own, forgotten)) {
        drop('forgotten');
        continue;
      }
      out.push({
        subject: bot, origin: 'self', category: 'opinions', text, sourceIds, conf: 1, createdAt: now,
        expiresAt: now + this.cfg.selfClaimTtlDays * DAY_MS,
      });
    }
    return out;
  }

  /**
   * A personId from the call's `qui` (an id, a displayed name, or a first name / alias that names one person only).
   * @param {unknown} qui @param {Map<string, string>} legend
   * @returns {PersonId|null}
   */
  _resolvePerson(qui, legend) {
    const s = oneLine(str(qui)).replace(/^@+/, '');
    if (!s) return null;
    if (this.people.person(s)) return s;
    const fromLegend = legend.get(s);
    if (fromLegend && this.people.person(fromLegend)) return fromLegend;
    const ids = this.people.personIdsNamed(foldText(s));
    return ids.length === 1 ? ids[0] : null;
  }

  /** Persons a text names. @param {string} text @returns {PersonId[]} */
  _named(text) {
    return [...new Set(this.people.matchNames(text).map((m) => m.personId))];
  }

  /**
   * Who a fact citing these lines may be about (A8.7): their human authors, the persons they name or mention, and
   * the persons they reply to.
   * @param {readonly Turn[]} cited
   * @returns {Set<PersonId>}
   */
  _groundedSubjects(cited) {
    /** @type {Set<PersonId>} */
    const out = new Set();
    /** @param {string|null|undefined} userId */
    const human = (userId) => {
      if (!userId) return;
      const c = this.people.classify(userId);
      if (c.kind === 'human' && c.personId) out.add(c.personId);
    };
    for (const t of cited) {
      if (t.author.kind === 'human' && t.author.personId) out.add(t.author.personId);
      for (const p of this._named(t.text)) out.add(p);
      for (const u of t.mentions?.userIds ?? []) human(u);
      human(t.replyTo?.authorId);
    }
    return out;
  }

  /**
   * Inserts a fact unless the same one is already known (a restatement refreshes it: new sources and expiry).
   * A first-hand fact supersedes the older hearsay on the same subject and category, and older first-hand facts
   * on it that share a keyword (§12 twin precedence).
   * @param {NewFact} f
   * @returns {boolean} a fact was added or refreshed (false: skipped, or a duplicate within the same batch)
   */
  _insertFact(f) {
    const existing = this.store.facts.active({ now: f.createdAt, subjects: [f.subject], origin: f.origin, limit: 500 });
    const dup = existing.find((e) => sameFact(e.text, f.text));
    if (dup) {
      if (f.conf < dup.conf) return false;
      this.store.facts.remove(dup.id);
    }
    const counted = !dup || dup.createdAt < f.createdAt;
    if (f.origin === 'chat' && f.conf >= 1) {
      const key = catKey(f.category);
      const words = wordSet(foldText(f.text));
      for (const e of existing) {
        if (e === dup || e.createdAt >= f.createdAt || catKey(e.category) !== key) continue;
        if (e.conf < 1 || overlap(words, wordSet(foldText(e.text))) > 0) this.store.facts.remove(e.id);
      }
    }
    this.store.facts.insert(f);
    return counted;
  }

  /**
   * After the call: was a message it read (quoted ones included) deleted, or the previous summary made stale,
   * meanwhile?
   * @param {string} channelId @param {Turn[]} seen @param {SummaryRow|null} prev
   * @param {string[]} quotedLive  quoted messages that were stored and not deleted when the batch was rendered
   */
  _changedDuring(channelId, seen, prev, quotedLive) {
    for (const t of seen) {
      const r = this.store.turns.get(t.id);
      if (!r || r.turn.deleted) return true;
      // the store blanks the excerpts quoting a deleted message, stored or not
      if (t.replyTo?.excerpt && !r.turn.replyTo?.excerpt) return true;
    }
    for (const id of quotedLive) {
      const r = this.store.turns.get(id);
      if (!r || r.turn.deleted) return true;
    }
    if (!prev) return false;
    const row = this.store.summaries.list(channelId, 200).find((s) => s.uptoSeq === prev.uptoSeq);
    return !row || row.stale;
  }

  /** @param {string} channelId @param {number} now */
  _failed(channelId, now) {
    const failures = (this._backoff.get(channelId)?.failures ?? 0) + 1;
    this._backoff.set(channelId, { failures, retryAt: now + Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (failures - 1)) });
  }

  /**
   * Live renderable turns with afterSeq < seq ≤ uptoSeq, oldest first; at most the newest SCAN_TURNS.
   * @param {string} channelId @param {number} afterSeq @param {number} uptoSeq
   */
  _turnsIn(channelId, afterSeq, uptoSeq) {
    if (uptoSeq <= afterSeq) return [];
    const from = Math.max(afterSeq, uptoSeq - SCAN_TURNS);
    return this.store.turns.since(channelId, from, { limit: SCAN_TURNS + 1 }).filter((t) => t.seq <= uptoSeq && isRenderable(t));
  }

  /** @param {string} channelId */
  _convGapMs(channelId) {
    const tr = this.transcripts?.has(channelId) ? this.transcripts.get(channelId) : null;
    if (tr && typeof tr.convGapMs === 'number') return tr.convGapMs;
    return (this.convGapMin?.(channelId) ?? DEFAULT_CONV_GAP_MIN) * MIN_MS;
  }

  // ───────────── forgetting and deletes (§12, A7.9) ─────────────

  /**
   * `pb forget <personId|all>`. A person: the facts about them, the facts and self-claims that name them, and the
   * self-claims of their bot. "all": every fact, the bots' self-claims included (A7.9). The time is remembered, so a
   * later summary of older messages cannot bring them back. Summaries are kept (they follow the transcript).
   * @param {PersonId|'all'} who
   * @returns {number} facts deleted
   */
  forget(who) {
    const target = oneLine(str(who));
    if (!target) throw new Error('forget : personId ou « all » attendu');
    const now = this.clock.now();
    const removed = this.store.db.tx(() => {
      let n = this.store.facts.forget(target);
      if (target !== 'all') {
        const persona = this.people.personaOfPerson(target);
        if (persona) n += this.store.facts.forget(persona);
        for (const f of this.store.facts.active({ now: 0, limit: 100_000 })) {
          if (this.people.matchNames(f.text).some((m) => m.personId === target) && this.store.facts.remove(f.id)) n++;
        }
      }
      const map = this._forgotten();
      map[target] = now;
      // older marks cannot matter once the messages they guard have left the store
      const horizon = now - (this.cfg.keepDays + 1) * DAY_MS;
      for (const [k, ts] of Object.entries(map)) if (ts < horizon) delete map[k];
      this.store.kv.set(KV_FORGOTTEN, map);
      return n;
    });
    this.log.info('mémoire : oubli', { who: target, removed });
    return removed;
  }

  /** @returns {Record<string, number>} personId | 'all' → time of the last forget */
  _forgotten() {
    const v = this.store.kv.get(KV_FORGOTTEN, /** @type {Record<string, number>} */ ({}));
    return isObj(v) ? /** @type {Record<string, number>} */ ({ ...v }) : {};
  }

  /**
   * A fact about these persons, drawn from these messages, was forgotten after they were written.
   * @param {PersonId[]} persons @param {Turn[]} from @param {Record<string, number>} forgotten
   */
  _isForgotten(persons, from, forgotten) {
    if (!from.length) return false;
    const newest = Math.max(...from.map((t) => t.ts));
    return [...persons, 'all'].some((p) => typeof forgotten[p] === 'number' && forgotten[p] >= newest);
  }

  /**
   * A Discord message was deleted (§5, §12, A7.9): tombstone, facts derived from it, summaries that may contain it
   * marked stale (Store.purgeMessage, idempotent: the transcript may have run it already), and the facts derived
   * through those summaries. The latest summary is regenerated at the next summary job.
   * @param {string} messageId
   * @param {string|null} [channelId]  the event's channel (when the message itself is not stored)
   * @param {{ purged?: boolean }} [o]  purged: Store.purgeMessage already ran for it (the Director's TranscriptStore
   *   does it on markDeleted): only the facts derived through the stale summaries are left to purge (one facts scan
   *   instead of two)
   * @returns {{ facts: number, summaryStale: boolean }}
   */
  onDelete(messageId, channelId = null, o = {}) {
    const r = o.purged ? { facts: 0, summaryStale: false } : this.store.purgeMessage(messageId, channelId);
    const ch = this.store.turns.get(messageId)?.turn.channelId ?? channelId;
    const facts = r.facts + (ch ? this._purgeStaleDerived(ch) : 0);
    this.log.debug('mémoire : message supprimé', { channel: ch, removed: facts, summaryStale: r.summaryStale });
    return { facts, summaryStale: r.summaryStale };
  }

  /**
   * Deletes the facts derived through a stale summary of the channel (A7.9). Each stale summary is handled once:
   * deleteBySource scans every fact's sources, stale rows stay until retention, and this runs at every job and delete.
   * No fact can name a summary once it is stale (a call whose previous summary goes stale is discarded); one
   * regenerated at the same uptoSeq has a new ts, so it is handled again if it goes stale again.
   * @param {string} channelId
   */
  _purgeStaleDerived(channelId) {
    const done = this._purgedStale.get(channelId);
    /** @type {Set<string>} */
    const stale = new Set();
    let n = 0;
    for (const s of this.store.summaries.list(channelId, ALL_SUMMARIES)) {
      if (!s.stale) continue;
      const key = `${s.uptoSeq}@${s.ts}`;
      if (!done?.has(key)) n += this.store.facts.deleteBySource(summarySourceId(channelId, s.uptoSeq));
      stale.add(key);
    }
    if (stale.size) this._purgedStale.set(channelId, stale);
    else this._purgedStale.delete(channelId);
    return n;
  }
}

/**
 * @param {Extract<SummaryPlan, { due: true }>} plan @param {number} turns
 */
function emptyData(plan, turns) {
  return {
    v: 1, resume: '', blagues_en_cours: /** @type {string[]} */ ([]), questions_ouvertes: /** @type {string[]} */ ([]),
    reason: plan.reason, turns, fromSeq: plan.turns[0]?.seq ?? null, prevUptoSeq: plan.prev?.uptoSeq ?? null,
  };
}

/** @param {Record<string, unknown>} data */
function pickSummary(data) {
  return { resume: str(data.resume), blagues_en_cours: items(data.blagues_en_cours, ITEM_WORDS), questions_ouvertes: items(data.questions_ouvertes, ITEM_WORDS) };
}

module.exports = {
  Memory,
  EMPTY_BLOCK,
  canonicalCategory,
  expiryOf,
  parseDeadline,
  windowStart,
  convStart,
  numberedRender,
  participants,
  summaryMessages,
  parseSummaryJson,
  summaryText,
  summarySourceId,
  parseSummarySource,
  wordSet,
  SYSTEM_PROMPT,
  HEARSAY_CONF,
  MAX_BATCH_TURNS,
  CLOSE_MIN_TURNS,
};

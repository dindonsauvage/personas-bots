'use strict';
/**
 * Openers and tics at the person's real rates (G8 B). Pure functions, no I/O.
 *
 * Opener diversity (G7 REPORT §6.4: one bot opened 37 % of its replies with its 3 most frequent first words, its
 * person 14 %; DEV mining, eval/mine.js: a persona's top first word at 12 to 16 lines in 100 for 0.03 to 0.06 real):
 *   the first word of each message (folded, GIF slots and lines without a word first left out). `openerTop3`
 *   (PersonaRuntime, the index units in time order) measures the person's mean share of their 3 most frequent first
 *   words in windows of N consecutive messages (OPENER_WINDOWS: the share depends on N); `openerDiversity` (post
 *   pipeline) puts the candidate's messages after the persona's last ≤ OPENER_WINDOW own messages and, from
 *   OPENER_MIN_N messages on, when the top-3 share runs above OPENER_RATIO × the person's at that N and a message of the
 *   candidate opens with one of those words (a second use in the window at least), cuts that opener when it leaves
 *   cleanly (post/repetition.js openerCut: an interjection, a word before a comma, a name before a 2nd person, a stressed
 *   pronoun), else rejects the candidate (`opener-div`) — on the claim's last call it is kept (a style quota never
 *   costs a silence).
 *
 * Tic insertion (G7 REPORT §2: tic ratio 0.54; G8 DEV replay: the mined tics at 1.75 × their rate, the formulas at
 *   0.02 × theirs — the quota without a minimum and the "évite" hint keep them out at a run's start, and the persons'
 *   names in front and discourse openers are what tell them apart): a formula that has a form to add (`insert`, data,
 *   step 15; "{NAME}" = the first name of the person answered; `when`: what the line must start with) is added when the
 *   persona uses it below its real rate: over its known own lines (≤ 500) plus the candidate's, floor(rate × n + φ)
 *   uses are due (φ: a fixed phase per persona and formula, a systematic sample: unbiased, within one of rate × n),
 *   never above its quota (floor(1.5 × rate × n)); at most one per reply, the most overdue; at the start of the first
 *   message (`start`, an opener) or the end of the last one (`end`, before its final punctuation and emojis), where the
 *   person puts it (TRAIN). Laughs are the plan's (post/forms.js), emojis too; the mined tics are left to the model
 *   (one added would take the place of the model's own next one under the 40-message rule). G9 repair 1: except the mined
 *   interjections the person writes at a message's edge (minedInterjection), made up to their whole real rate
 *   (MINED_INSERT_SHARE) — the model left them at 0.66 × in G9 DEV check n° 1.
 *
 * G10 openers' quota (openerQuota): the person's first words and first two words measured on TRAIN by step 05
 * (stats.openers); a rare opener stays within twice the person's rate over the whole known history (cut, else rejected).
 */

const { fold, countWords, isGifSlot, emojiTokenRe, tidy } = require('./text');
const {
  openerCut, compileTic, ticHit, ticExec, untag, formulaAllowance, holdsCommitGuard, opensOnSubject, DISCOURSE_OPENERS, FORMULA_WINDOW, TIC_WINDOW,
  TIC_RATIO_MAX,
} = require('./repetition');
const { laughRe } = require('./idiolect');
const { hash32 } = require('../core/rng');

/** @typedef {import('../types').Lexicon} Lexicon */
/** @typedef {import('../types').LexiconTic} LexiconTic */
/** @typedef {import('../types').Rng} Rng */

// ───────────────────────────── openers ─────────────────────────────

/** Own messages (with a first word) the opener diversity looks at, at most. */
const OPENER_WINDOW = 40;
/**
 * Below this many messages (window + candidate) the top-3 share says nothing: no check. G8 repair 1 (DEV check n° 1:
 * one persona opened 7 of its first 12 lines with its 3 most frequent first words, 0.58 against 0.34 for the person at
 * 12 messages, and the rule, from 20 messages on, never acted in a run or a canary's first days): 10, with the person's
 * share measured at 10 and 15 messages too (OPENER_WINDOWS) — the share of a short window is higher, so the comparison
 * stays at the same N. A table without the small windows (measured before) keeps its own smallest one as the minimum.
 */
const OPENER_MIN_N = 10;
/** The window sizes the person's top-3 share is measured at (interpolated between them). */
const OPENER_WINDOWS = Object.freeze([10, 15, 20, 30, 40]);
/** The persona's top-3 share may run up to this many times the person's. */
const OPENER_RATIO = 1.5;

/**
 * The first word of a message, folded (letters, digits, inner apostrophes and hyphens; a leading "@" dropped); null for
 * a GIF slot or a message that starts with something else (an emoji, punctuation).
 * @param {string} line
 * @returns {string|null}
 */
function firstWordOf(line) {
  if (isGifSlot(line)) return null;
  const t = untag(String(line ?? '')).trim().replace(/^@/, '');
  const m = /^[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*['’]?/u.exec(t);
  return m ? fold(m[0]).replace(/’/g, "'") : null;
}

/**
 * Share of a window's messages opening with its 3 most frequent first words.
 * @param {readonly string[]} words
 */
function top3Share(words) {
  if (!words.length) return 0;
  /** @type {Map<string, number>} */
  const c = new Map();
  for (const w of words) c.set(w, (c.get(w) ?? 0) + 1);
  const top = [...c.values()].sort((a, b) => b - a).slice(0, 3);
  return top.reduce((s, x) => s + x, 0) / words.length;
}

/**
 * The person's mean top-3 share in windows of N consecutive messages, for each N of OPENER_WINDOWS (non-overlapping
 * windows from the newest message back, at most `maxWindows` each: the person as they write now).
 * @param {readonly string[]} firstWords  the person's messages' first words, oldest first (nulls left out before)
 * @param {{ maxWindows?: number }} [o]
 * @returns {Record<string, number>|null}  null with fewer messages than the largest window
 */
function openerTop3(firstWords, o = {}) {
  const maxWindows = o.maxWindows ?? 100;
  const largest = OPENER_WINDOWS[OPENER_WINDOWS.length - 1];
  if (firstWords.length < largest) return null;
  /** @type {Record<string, number>} */
  const out = {};
  for (const n of OPENER_WINDOWS) {
    let sum = 0;
    let k = 0;
    for (let end = firstWords.length; end - n >= 0 && k < maxWindows; end -= n, k++) sum += top3Share(firstWords.slice(end - n, end));
    out[String(n)] = k ? Math.round((sum / k) * 10_000) / 10_000 : 0;
  }
  return out;
}

/**
 * The person's top-3 share at N messages, interpolated between the measured window sizes (clamped at both ends).
 * @param {Readonly<Record<string, number>>} table @param {number} n
 */
function realTop3At(table, n) {
  const sizes = OPENER_WINDOWS.filter((w) => Number.isFinite(table[String(w)]));
  if (!sizes.length) return null;
  if (n <= sizes[0]) return table[String(sizes[0])];
  for (let i = 1; i < sizes.length; i++) {
    if (n <= sizes[i]) {
      const a = sizes[i - 1];
      const b = sizes[i];
      return table[String(a)] + ((n - a) / (b - a)) * (table[String(b)] - table[String(a)]);
    }
  }
  return table[String(sizes[sizes.length - 1])];
}

/**
 * @typedef {object} OpenerContext
 * @property {readonly string[]} [ownOutputs]  the persona's last outputs, oldest first
 * @property {Readonly<Record<string, number>>|null} [top3]  the person's top-3 shares (openerTop3); absent → no check
 * @property {ReadonlySet<string>|null} [names]  folded first names (openerCut: a name before a 2nd person)
 * @property {boolean} [lastCall]  the claim's last persona call: kept rather than rejected
 * @property {(lines: string[]) => boolean} [accept]  G8 review: whether the lines after a cut still pass the formula
 *   quotas (a cut may bring a formula over quota to the front: "bah t'as vu" → "t'as vu"); a refused cut is no clean cut
 */

/**
 * G8 B: the opener diversity rule (see the header).
 * @param {readonly string[]} lines  the candidate
 * @param {OpenerContext} ctx
 * @returns {{ lines: string[], reject: boolean, cut: number, kept: boolean, share: number|null, real: number|null, word: string|null }}
 */
function openerDiversity(lines, ctx) {
  const none = { lines: [...lines], reject: false, cut: 0, kept: false, share: null, real: null, word: null };
  if (!ctx.top3) return none;
  // G8 repair 1: never below the smallest window the person's share was measured at (no extrapolation to short ones)
  const measured = OPENER_WINDOWS.filter((w) => Number.isFinite(ctx.top3?.[String(w)]));
  const minN = Math.max(OPENER_MIN_N, measured.length ? measured[0] : Infinity);
  const hist = (ctx.ownOutputs ?? []).map(firstWordOf).filter((w) => w !== null).slice(-OPENER_WINDOW);
  let out = [...lines];
  let cut = 0;
  for (let pass = 0; pass < 3; pass++) {
    const cand = out.map(firstWordOf);
    const words = /** @type {string[]} */ ([...hist, ...cand.filter((w) => w !== null)]);
    const n = words.length;
    const real = realTop3At(ctx.top3, n);
    if (n < minN || real === null) return { ...none, lines: out, cut };
    const share = top3Share(words);
    if (share <= OPENER_RATIO * real + 1e-9) return { ...none, lines: out, cut, share, real };
    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1);
    const top = new Set([...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 3).filter(([, c]) => c >= 2).map(([w]) => w));
    const offending = cand.map((w, i) => (w !== null && top.has(w) ? i : -1)).filter((i) => i >= 0);
    if (!offending.length) return { ...none, lines: out, cut, share, real };
    // the cut opener's line: its new first word must not be another over-used one
    let changed = false;
    for (const i of offending) {
      // the word as written (accents, case), for openerCut's regex
      const raw = /^\s*@?([\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*['’]?)/u.exec(untag(out[i]))?.[1];
      if (!raw) continue;
      const re = new RegExp(`^\\s*@?${raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'iu');
      const c = openerCut(out[i], re, ctx.names ?? null);
      if (c === null) continue;
      const next = firstWordOf(c);
      if (next !== null && top.has(next)) continue;
      const after = out.map((l, j) => (j === i ? c : l));
      if (ctx.accept && !ctx.accept(after)) continue;
      out = after;
      cut++;
      changed = true;
    }
    if (!changed) {
      const word = /** @type {string} */ (cand[offending[0]]);
      if (ctx.lastCall) return { lines: out, reject: false, cut, kept: true, share, real, word };
      return { lines: [...lines], reject: true, cut: 0, kept: false, share, real, word };
    }
  }
  return { ...none, lines: out, cut };
}

/**
 * G9: a first word may open at most max(1, floor(OPENER_WORD_RATIO × its share of the person's messages × n)) of the
 * persona's last n messages (window + candidate; the A12.2 strict reading's 2 ×, one use always allowed).
 */
const OPENER_WORD_RATIO = 2;
/** G9: first words below this share of the person's messages are not kept in the table (they count as 0). */
const FIRST_WORD_MIN_SHARE = 0.002;
/** G9: a first word below this share of the person's messages is alien to them: over its quota and not cut, it rejects. */
const ALIEN_SHARE = 0.002;

/**
 * G9: the person's first-word shares (firstWordOf over their real messages), the words of at least FIRST_WORD_MIN_SHARE.
 * @param {readonly string[]} lines  the person's real messages
 * @returns {Record<string, number>|null}  null without any first word
 */
function firstWordShares(lines) {
  /** @type {Map<string, number>} */
  const c = new Map();
  let n = 0;
  for (const l of lines) {
    const w = firstWordOf(l);
    if (w === null) continue;
    c.set(w, (c.get(w) ?? 0) + 1);
    n++;
  }
  if (!n) return null;
  /** @type {Record<string, number>} */
  const out = {};
  for (const [w, k] of [...c].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) {
    if (k / n < FIRST_WORD_MIN_SHARE) break;
    out[w] = Math.round((k / n) * 10_000) / 10_000;
  }
  return out;
}

/**
 * G9 (G9 diag P1 §2: one bot opened 17.7 % of its messages with « c'est » for 3.7 % real, 6.3 % with « pourquoi » for
 * 0.6 %, 5.1 % with « faut » for 0.01 %; P2 §3: « mais » 12 % for 2.5 %): the first-word quota — a message of the
 * candidate whose first word w was already used more than max(1, floor(2 × share(w) × (n + 1))) times over the persona's
 * last OPENER_WINDOW messages (plus the candidate's earlier ones) has that opener cut when it leaves cleanly
 * (repetition.js openerCut: an interjection, a discourse word, a name, a stressed pronoun — and `accept`), else the
 * candidate is rejected (`opener-word`) when the word is alien to the person (ALIEN_SHARE), else kept (`kept`); on the
 * claim's last call it is kept (a style quota never costs a silence).
 * @param {readonly string[]} lines
 * @param {{ ownOutputs?: readonly string[], shares?: Readonly<Record<string, number>>|null, names?: ReadonlySet<string>|null,
 *   lastCall?: boolean, accept?: (lines: string[]) => boolean }} ctx
 * @returns {{ lines: string[], reject: boolean, cut: number, kept: boolean, word: string|null }}
 */
function openerWordQuota(lines, ctx) {
  const none = { lines: [...lines], reject: false, cut: 0, kept: false, word: /** @type {string|null} */ (null) };
  if (!ctx.shares) return none;
  const shares = ctx.shares;
  const hist = (ctx.ownOutputs ?? []).map(firstWordOf).filter((w) => w !== null).slice(-OPENER_WINDOW);
  let out = [...lines];
  let cut = 0;
  for (let i = 0; i < out.length; i++) {
    for (let pass = 0; pass < 3; pass++) {
      const w = firstWordOf(out[i]);
      if (w === null) break;
      const before = /** @type {string[]} */ ([...hist, ...out.slice(0, i).map(firstWordOf).filter((x) => x !== null)]);
      const used = before.filter((x) => x === w).length;
      const allowed = Math.max(1, Math.floor(OPENER_WORD_RATIO * (shares[w] ?? 0) * (before.length + 1) + 1e-9));
      if (used + 1 <= allowed) break;
      const raw = /^\s*@?([\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*['’]?)/u.exec(untag(out[i]))?.[1];
      const re = raw ? new RegExp(`^\\s*@?${raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'iu') : null;
      const c = re ? openerCut(out[i], re, ctx.names ?? null) : null;
      const after = c === null ? null : out.map((l, j) => (j === i ? c : l));
      if (after && (!ctx.accept || ctx.accept(after))) {
        out = after;
        cut++;
        continue;
      }
      // G9 DEV replay (g9-baseline's answers: 46 first calls of 255 rejected when every over-used opener that could not go
      // rejected — a person's common word twice in a short window is how people write too): only a word ALIEN to the
      // person (a share below ALIEN_SHARE: « faut » for someone who keeps the « il ») rejects; another one is kept
      if (ctx.lastCall || (shares[w] ?? 0) >= ALIEN_SHARE) return { lines: out, reject: false, cut, kept: true, word: w };
      return { lines: [...lines], reject: true, cut: 0, kept: false, word: w };
    }
  }
  return { ...none, lines: out, cut };
}

// ───────────────────────────── G10: the openers' quota from the person's TRAIN distribution ─────────────────────────────

/**
 * G10 (G9 REPORT §2: openers the persons almost never use — « faut / il faut » 30 generated for 5 real, « pourquoi » 29
 * for 6, « c'est quoi » 14 for 1, « Aaaah » —, while the G9 first-word quota only cut or kept them): the opener keys of a
 * message, as pipeline step 05 measures them on the person's TRAIN messages (stats.openers) — its first word and its first
 * two words (a space between them, nothing else: « bah, faut » has no two-word key), folded, plain apostrophes, a run of
 * three or more of the same letter written twice (« Aaaah » → « aah », kept apart from « ah »). null parts when absent
 * (a GIF slot, a message opening on an emoji or a punctuation mark, one word).
 * @param {string} line
 * @returns {{ word: string|null, bigram: string|null }}
 */
function openerKeys(line) {
  if (isGifSlot(line)) return { word: null, bigram: null };
  const t = untag(String(line ?? '')).trim().replace(/^@/, '');
  const m = /^([\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*['’]?)(?:[ \t]+([\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*))?/u.exec(t);
  if (!m) return { word: null, bigram: null };
  const key = (/** @type {string} */ s) => fold(s).replace(/’/g, "'").replace(/(\p{L})\1{2,}/gu, '$1$1');
  const word = key(m[1]);
  return { word, bigram: m[2] ? `${word} ${key(m[2])}` : null };
}

/**
 * G10: from this share of the person's messages on, an opener is COMMON: the G9 first-word rule (OPENER_WINDOW, cut or
 * kept); below it, the opener's uses over the persona's whole known history hold to the person's rate (openerAllowance).
 */
const OPENER_COMMON_SHARE = 0.01;

/**
 * G10: the uses of a rare opener (share < OPENER_COMMON_SHARE) allowed over `n` messages of the persona's known history
 * (the candidate's included): twice the person's rate, one use tolerated — the A12.2 gate's tolerant reading
 * (eval/formulas.js gateMax). (A strict reading for the openers a person almost never uses — floor(2 × share × n) under
 * 0.05 % — rejected 19 more first answers of the 255 of the G9 DEV check n° 3 replayed, mostly first uses of ordinary words
 * and of names: not kept. One use per run is no tic; « faut » 8 times in 60 cases was.)
 * @param {number} share @param {number} n
 */
function openerAllowance(share, n) {
  const s = Number.isFinite(share) ? Math.max(0, share) : 0;
  return Math.max(1, Math.ceil(OPENER_WORD_RATIO * s * n - 1e-9));
}

/**
 * G10: the line without its first `k` words (and the punctuation and discourse connector after them, repetition.js
 * openerCut's tail rule), when at least 2 words are left and none of the removed words is a negation; null otherwise. The
 * cut words' case goes to the new first word. Only for the noCommit last resort (a cut that may leave a rougher line).
 * G10 review: nothing removed may hold a hedge, a condition, a contrast or a question either (repetition.js
 * holdsCommitGuard: « Peut-être je passe ce soir » never becomes « Je passe ce soir »), a connector that holds one stays,
 * and the words go only when they stood apart (punctuation after them) or the line left opens on a subject
 * (repetition.js opensOnSubject: never a participle or an infinitive left alone, « T'es parti quand » → « parti quand »).
 * @param {string} line @param {number} k
 * @returns {string|null}
 */
function forceOpenerCut(line, k) {
  const t = String(line ?? '').trim();
  const re = new RegExp(`^\\s*@?(?:[\\p{L}\\p{N}]+(?:['’-][\\p{L}\\p{N}]+)*['’]?)(?:[ \\t]+(?:[\\p{L}\\p{N}]+(?:['’-][\\p{L}\\p{N}]+)*['’]?)){${Math.max(0, k - 1)}}`, 'u');
  const m = re.exec(t);
  if (!m) return null;
  // never a negation, a hedge, a condition, a contrast or a question (repetition.js holdsCommitGuard, A10.4 f)
  if (holdsCommitGuard(m[0])) return null;
  const detached = /^\s*[,;:!.…]/u.test(t.slice(m[0].length));
  let rest = tidy(t.slice(m[0].length).replace(/^[\s,;:!.…-]+/u, ''));
  const conn = /^(?:mais|bon|enfin|bref|donc|alors|ben|bah|beh|et|puis)(?![\p{L}\p{N}'’-])[\s,]*/iu.exec(rest);
  if (conn && !holdsCommitGuard(conn[0]) && countWords(rest.slice(conn[0].length)) >= 2) rest = tidy(rest.slice(conn[0].length).replace(/^[\s,;:!.…-]+/u, ''));
  if (countWords(rest.replace(emojiTokenRe(), ' ')) < 2) return null;
  if (!detached && !opensOnSubject(rest)) return null;
  const lead = /\p{L}/u.exec(t)?.[0] ?? '';
  const upper = lead !== '' && lead === lead.toUpperCase() && lead !== lead.toLowerCase();
  const word = /^\p{L}[\p{L}\p{N}'’-]*/u.exec(rest)?.[0] ?? '';
  const letters = word.replace(/[^\p{L}]/gu, '');
  if (!word || (letters.length >= 2 && letters === letters.toUpperCase())) return rest;
  return (upper ? rest[0].toUpperCase() : rest[0].toLowerCase()) + rest.slice(1);
}

/**
 * @typedef {object} OpenerTable  G10: the person's opener shares on TRAIN (stats.openers, pipeline step 05)
 * @property {Readonly<Record<string, number>>} words
 * @property {Readonly<Record<string, number>>} [bigrams]
 */

/**
 * G10: the openers' quota (see openerKeys). For each message of the candidate, its two-word key then its first word, when
 * the person's table tracks them (the server's common openers and the person's own: a content word nobody opens with is
 * no tic):
 * - a COMMON first word (≥ OPENER_COMMON_SHARE): the G9 rule (the last OPENER_WINDOW messages, max(1, floor(2 × share ×
 *   (n + 1))) uses) — cut when it leaves cleanly, else kept;
 * - a RARE key: its uses over the persona's known history (≤ FORMULA_WINDOW messages with a first word, the candidate's
 *   earlier ones included) within openerAllowance — over it, the opener is cut when it leaves cleanly (repetition.js
 *   openerCut: an interjection, a discourse word, a name, a stressed pronoun; `accept`), else the candidate is rejected
 *   (`opener-rare`: the regeneration's short reaction, then the composer's last resort) — on the claim's last call too:
 *   the person's short reply rather than an opener the person never writes. With `force` (the noCommit last resort, which
 *   sends no short reply) the key's words are cut instead (forceOpenerCut: never a negation, ≥ 2 words left).
 * @param {readonly string[]} lines
 * A first word that is a name (`names`, `isName`: the people of the window, the persons' aliases) is the person spoken
 * to: no rule.
 * @param {{ ownOutputs?: readonly string[], table: OpenerTable, names?: ReadonlySet<string>|null, isName?: ((w: string) => boolean)|null,
 *   lastCall?: boolean, force?: boolean, accept?: (lines: string[]) => boolean }} ctx
 * @returns {{ lines: string[], reject: boolean, cut: number, forced: number, kept: boolean, word: string|null }}
 */
function openerQuota(lines, ctx) {
  const words = ctx.table.words ?? {};
  const bigrams = ctx.table.bigrams ?? {};
  const keysOf = (/** @type {string} */ l) => openerKeys(l);
  const hist = quotaLinesOf(ctx.ownOutputs ?? []).map(keysOf).filter((k) => k.word !== null).slice(-FORMULA_WINDOW);
  const hist40 = hist.slice(-OPENER_WINDOW).map((k) => /** @type {string} */ (k.word));
  let out = [...lines];
  let cut = 0;
  let forced = 0;
  let kept = false;
  /** @type {string|null} */
  let keptWord = null;
  for (let i = 0; i < out.length; i++) {
    for (let pass = 0; pass < 3; pass++) {
      const k = keysOf(out[i]);
      if (k.word === null) break;
      // a name in front is the person spoken to (who is there), no style: the vocative is the addressing rules' business
      if (ctx.names?.has(k.word) || ctx.isName?.(k.word)) break;
      const before = out.slice(0, i).map(keysOf).filter((x) => x.word !== null);
      /** @type {{ key: string, two: boolean, share: number }|null} */
      let over = null;
      // the two-word key first (« c'est quoi » under a common « c'est »)
      for (const [key, two] of /** @type {[string|null, boolean][]} */ ([[k.bigram, true], [k.word, false]])) {
        if (key === null) continue;
        const table = two ? bigrams : words;
        if (!Object.hasOwn(table, key)) continue;
        const share = table[key];
        if (share >= OPENER_COMMON_SHARE) {
          if (two) continue;
          // G9's rule for a common first word: the last OPENER_WINDOW messages
          const recent = [...hist40, ...before.map((x) => /** @type {string} */ (x.word))].slice(-OPENER_WINDOW);
          const used40 = recent.filter((x) => x === key).length;
          if (used40 + 1 > Math.max(1, Math.floor(OPENER_WORD_RATIO * share * (recent.length + 1) + 1e-9))) over = { key, two, share };
        } else {
          const all = [...hist, ...before];
          const used = all.filter((x) => (two ? x.bigram : x.word) === key).length;
          if (used + 1 > openerAllowance(share, all.length + 1)) over = { key, two, share };
        }
        if (over) break;
      }
      if (!over) break;
      const raw = /^\s*@?([\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*['’]?)/u.exec(untag(out[i]))?.[1];
      const re = raw ? new RegExp(`^\\s*@?${raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'iu') : null;
      const c = re ? openerCut(out[i], re, ctx.names ?? null, ctx.lastCall ? { minRest: 1 } : {}) : null;
      const after = c === null ? null : out.map((l, j) => (j === i ? c : l));
      if (after && (!ctx.accept || ctx.accept(after))) {
        out = after;
        cut++;
        continue;
      }
      if (over.share >= OPENER_COMMON_SHARE) {
        // a common first word that cannot go: kept (G9: a person's common word twice in a short window is how people write)
        kept = true;
        keptWord ??= over.key;
        break;
      }
      if (ctx.force) {
        const f = forceOpenerCut(out[i], over.two ? 2 : 1);
        const fa = f === null ? null : out.map((l, j) => (j === i ? f : l));
        if (fa && (!ctx.accept || ctx.accept(fa))) {
          out = fa;
          forced++;
          continue;
        }
      }
      return { lines: [...lines], reject: true, cut: 0, forced: 0, kept: false, word: over.key };
    }
  }
  return { lines: out, reject: false, cut, forced, kept, word: keptWord };
}

/** G10: own outputs a quota counts (GIF slots and bare links left out, repetition.js quotaLines). @param {readonly string[]} own */
const quotaLinesOf = (own) => own.map((o) => untag(String(o ?? ''))).filter((o) => !isGifSlot(o) && !/^\s*https?:\/\/\S+\s*$/.test(o));

/**
 * G10: the rare openers (openerQuota) one more message opening on which would now run over their allowance, among those
 * the persona wrote in its last OPENER_WINDOW messages (a key it never wrote is not named: naming primes), the most used
 * first, as the persona wrote them last (lowercase; generated text: to the model only).
 * @param {readonly string[]} ownOutputs  oldest first
 * @param {OpenerTable|null|undefined} table
 * @returns {string[]}
 */
function rareOpenersAtQuota(ownOutputs, table) {
  if (!table) return [];
  const own = quotaLinesOf(ownOutputs ?? []);
  const hist = own.map((o) => ({ k: openerKeys(o), o })).filter((x) => x.k.word !== null).slice(-FORMULA_WINDOW);
  const recent = hist.slice(-OPENER_WINDOW);
  /** @type {Map<string, { n: number, text: string }>} */
  const cands = new Map();
  for (const { k, o } of recent) {
    for (const [key, two] of /** @type {[string|null, boolean][]} */ ([[k.bigram, true], [k.word, false]])) {
      if (key === null) continue;
      const share = (two ? table.bigrams ?? {} : table.words)[key];
      if (typeof share !== 'number' || share >= OPENER_COMMON_SHARE) continue;
      const used = hist.filter((x) => (two ? x.k.bigram : x.k.word) === key).length;
      if (used + 1 <= openerAllowance(share, hist.length + 1)) continue;
      const words = untag(o).trim().replace(/^@/, '').split(/\s+/).slice(0, two ? 2 : 1).join(' ').toLowerCase();
      cands.set(key, { n: used, text: words.replace(/[,;:!?.…]+$/u, '') });
    }
  }
  return [...cands.values()].sort((a, b) => b.n - a.n).map((c) => c.text).filter((t, i, a) => t && a.indexOf(t) === i).slice(0, OPENER_HINT);
}

/** G9 repair 1: over-used first words the first call's hint names at most. */
const OPENER_HINT = 2;

/**
 * G9 repair 1 (G9 DEV check n° 1: one persona opened 12 of its 22 messages with its 3 most frequent first words, 0.545
 * for 0.265 real — the opener diversity rejected 6 first answers, and each regeneration, the claim's last call, kept its
 * over-used opener, as a style rule must there): prevention before the rejection — the first words a message opening with
 * which would now break the opener diversity (openerDiversity: the window's top-3 share above OPENER_RATIO × the person's
 * at that size, a top-3 word used twice) or the first-word quota (openerWordQuota: more than 2 × the person's share of the
 * word, a word used twice already — the quota keeps such a word when it cannot be cut, the hint asks before), the most
 * used first, at most OPENER_HINT: the composer names them in the first call's « évite : … » hint (G9 repair 1 live
 * check: with the diversity rule alone, one persona still opened 4 of 21 messages with « c'est », 3 × its share, and 3
 * with « t'as », 19 × its share).
 * @param {readonly string[]} ownOutputs  oldest first
 * @param {{ top3?: Readonly<Record<string, number>>|null, shares?: Readonly<Record<string, number>>|null }} rates
 * @returns {string[]}  the first words as the persona wrote them last (lowercase; generated text: to the model only)
 */
function openersAtQuota(ownOutputs, rates) {
  const hist = (ownOutputs ?? []).map(firstWordOf).filter((w) => w !== null).slice(-OPENER_WINDOW);
  if (!hist.length) return [];
  /** @type {Map<string, string>} folded → as written (the last use) */
  const written = new Map();
  for (const o of ownOutputs ?? []) {
    const w = firstWordOf(o);
    const raw = /^\s*@?([\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*['’]?)/u.exec(untag(String(o ?? '')))?.[1];
    if (w !== null && raw) written.set(w, raw.toLowerCase());
  }
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const w of hist) counts.set(/** @type {string} */ (w), (counts.get(/** @type {string} */ (w)) ?? 0) + 1);
  /** @type {string[]} */
  const out = [];
  const measured = rates.top3 ? OPENER_WINDOWS.filter((w) => Number.isFinite(rates.top3?.[String(w)])) : [];
  const minN = Math.max(OPENER_MIN_N, measured.length ? measured[0] : Infinity);
  for (const [w, c] of [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) {
    let over = false;
    // the opener diversity, with one more message opening on w
    const words = [...hist, w];
    const real = rates.top3 ? realTop3At(rates.top3, words.length) : null;
    if (real !== null && words.length >= minN && c >= 2 && top3Share(words) > OPENER_RATIO * real + 1e-9) {
      const next = new Map(counts).set(w, c + 1);
      const top = [...next].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 3).map(([x]) => x);
      over = top.includes(w);
    }
    // the first-word quota (openerWordQuota: 2 × the person's share of the word), for a word already used twice
    if (!over && rates.shares && c >= 2) over = c + 1 > Math.max(1, Math.floor(OPENER_WORD_RATIO * (rates.shares[w] ?? 0) * (hist.length + 1) + 1e-9));
    if (over) out.push(written.get(/** @type {string} */ (w)) ?? /** @type {string} */ (w));
    if (out.length >= OPENER_HINT) break;
  }
  return out;
}

/** G9 repair 1: uses an opener formula needs in the person's messages for its question share to be read there. */
const QUESTION_OPENER_MIN_USES = 10;
/** G9 repair 1: the share of those uses in a message with a « ? » that makes it one of the person's question openers. */
const QUESTION_OPENER_SHARE = 0.3;

/**
 * G9 repair 1 (G9 DEV check n° 1: 21 of the formula interventions — 14 rejections, 7 messages dropped — were one
 * « t'as / tu as » opener formula, the plan's question cue made it the model's way to ask, and a formula at 0.5–0.9 % of
 * the messages cannot be used before 55 to 100 lines under the A12.2 strict reading): the opener formulas (`mode` set,
 * kind `opener`) the person writes in a message with a « ? » at least QUESTION_OPENER_SHARE of the time (≥
 * QUESTION_OPENER_MIN_USES uses in their TRAIN messages): the composer names those at quota in the first call's hint when
 * the plan draws a question.
 * @param {Lexicon|null|undefined} lexicon
 * @param {readonly string[]} lines  the person's real messages (TRAIN)
 * @returns {string[]}  formula ids (data)
 */
function questionOpeners(lexicon, lines) {
  /** @type {string[]} */
  const out = [];
  for (const t of lexicon?.tics ?? []) {
    if (!t.mode || t.kind !== 'opener') continue;
    const re = compileTic(t.regex);
    if (!re) continue;
    let n = 0;
    let q = 0;
    for (const l of lines) {
      const s = String(l ?? '');
      if (!ticHit(re, s)) continue;
      n++;
      if (/\?/.test(s)) q++;
    }
    if (n >= QUESTION_OPENER_MIN_USES && q >= QUESTION_OPENER_SHARE * n) out.push(t.id);
  }
  return out;
}

// ───────────────────────────── tic insertion ─────────────────────────────

/**
 * Interjections (folded, letter runs collapsed: "heuuu" → "heu"): a line that already opens with one gets no tic in
 * front of it; one of them as a formula's form is placed at the end of the message when the person puts it there.
 */
const INTERJECTIONS = new Set((
  'bah ben beh bon euh heu eh oh ah aah oula oulah ohla olala ohlala ptn putain bordel merde mince puree wsh wesh frr '
  + 'wtf what bruh omg damn hein han ahi aie pf pff ouf hm hmm mh mmh ah_yes oh_yes ah_bon bon_bah'
).split(' ').map((s) => s.replace(/_/g, ' ')));
/** Of those, the ones that close a message ("c'est nul hein"). */
const END_INTERJECTIONS = new Set(['hein']);

/** Folded with runs of a letter collapsed ("Heuuu" → "heu"). @param {string} s */
const squash = (s) => fold(s).replace(/(\p{L})\1+/gu, '$1').trim();

/**
 * @typedef {object} InsertTic  one tic the pipeline may add
 * @property {string} id
 * @property {string} form  what is added ("{NAME}": the first name of the person answered)
 * @property {'start'|'end'} at
 * @property {number} rate  real rate per message
 * @property {string} regex  the tic's regex (counts its uses)
 * @property {boolean} formula  a formula (`mode`): its quota is floor(1.5 × rate × n), else the mined 40-message rule
 * @property {string|null} when  a regex (folded line) the line must match first
 */

/**
 * The tics of a lexicon the pipeline may add (see the header), with where the person puts them: `at` from the formula's
 * kind (an opener at the start) or, for a mined interjection, from the person's real messages (`lines`: the index
 * units' messages) — the end only when it sits there more often than at the start.
 * @param {Lexicon|null|undefined} lexicon
 * @param {readonly string[]} [lines]  the person's real messages (TRAIN)
 * @returns {InsertTic[]}
 */
function insertableTics(lexicon, lines = []) {
  /** @type {InsertTic[]} */
  const out = [];
  for (const t of lexicon?.tics ?? []) {
    if (!(t.ratePerMsg > 0) || t.kind === 'laugh') continue;
    const re = compileTic(t.regex);
    if (!re) continue;
    // G9 repair 1: a mined interjection the person writes at a line's edge (minedInterjection: its form and place)
    if (!t.mode) {
      const mined = minedInterjection(re, lines);
      if (mined) out.push({ id: t.id, form: mined.form, at: mined.at, rate: t.ratePerMsg, regex: t.regex, formula: false, when: null });
      continue;
    }
    // a formula with a form to add (data)
    const form = t.insert ? t.insert : null;
    if (!form) continue;
    /** @type {'start'|'end'} */
    let at = 'start';
    if (t.kind !== 'opener' && form !== '{NAME}') {
      let start = 0;
      let end = 0;
      for (const l of lines) {
        const s = String(l ?? '').trim();
        const m = ticExec(re, s);
        if (!m) continue;
        const before = /[\p{L}\p{N}]/u.test(s.slice(0, m.index).replace(emojiTokenRe(), ' '));
        const after = /[\p{L}\p{N}]/u.test(s.slice(m.index + m[0].length).replace(emojiTokenRe(), ' '));
        if (!before) start++;
        else if (!after) end++;
      }
      at = end > start || (start + end === 0 && END_INTERJECTIONS.has(squash(form))) ? 'end' : 'start';
    }
    out.push({ id: t.id, form, at, rate: t.ratePerMsg, regex: t.regex, formula: Boolean(t.mode), when: t.when ?? null });
  }
  return out;
}

/**
 * G9: the share of a formula's real rate the pipeline may add (insertTic); G8 B made up the whole rate (the hint kept the
 * model off every formula then), the G8 TEST replies with an added formula fooled at 0.11 against 0.23 without.
 */
const INSERT_SHARE = 0.5;

/**
 * G9 repair 1 (G9 DEV check n° 1: the mined tics at 0.66 × their real rate — 11 for 16.6 due —, the interjections the
 * persons write most at 0: one at 4.35 % of the messages 0 of 1.2 due, another's at 1.90 % 0 of 0.7): the share of a
 * mined interjection's real rate the pipeline may make up (insertTic) — the whole of it: an interjection the person
 * writes alone at a message's edge (minedInterjection) is how they write, not a formula the bots over-played.
 */
const MINED_INSERT_SHARE = 1;
/** G9 repair 1: uses of a mined tic in the person's messages for its form and place to be read there. */
const MINED_MIN_USES = 10;
/** G9 repair 1: share of those uses at a message's edge (nothing but punctuation or emojis before or after it). */
const MINED_EDGE_SHARE = 0.7;

/**
 * G9 repair 1: a mined tic the pipeline may add — its uses in the person's real messages (TRAIN, the index units) are
 * ≥ MINED_MIN_USES, ≥ MINED_EDGE_SHARE of them at a message's edge (a message of its own included, but not most of
 * them), and its most frequent form there is an interjection (INTERJECTIONS, letter runs collapsed); the form as the
 * person writes it most (lowercase: the session casing sets the first letter), at the edge where they put it most
 * (a tie: the end for « hein »). null otherwise (a word of a sentence: « objection », « go »…).
 * @param {RegExp} re  the tic (global)
 * @param {readonly string[]} lines
 * @returns {{ form: string, at: 'start'|'end' }|null}
 */
function minedInterjection(re, lines) {
  let uses = 0;
  let start = 0;
  let end = 0;
  let alone = 0;
  /** @type {Map<string, number>} */
  const forms = new Map();
  for (const l of lines) {
    const s = String(l ?? '').trim();
    const m = ticExec(re, s);
    if (!m) continue;
    uses++;
    const before = /[\p{L}\p{N}]/u.test(s.slice(0, m.index).replace(emojiTokenRe(), ' '));
    const after = /[\p{L}\p{N}]/u.test(s.slice(m.index + m[0].length).replace(emojiTokenRe(), ' '));
    if (before && after) continue;
    // a message of its own counts as an edge use, not as a side
    if (!before && after) start++;
    else if (before && !after) end++;
    else alone++;
    const f = m[0].trim().toLowerCase().replace(/’/g, "'");
    if (f) forms.set(f, (forms.get(f) ?? 0) + 1);
  }
  // mostly a message of its own: adding it in front of (or after) words is not how the person writes it
  if (uses < MINED_MIN_USES || start + end + alone < MINED_EDGE_SHARE * uses || alone > start + end) return null;
  const form = [...forms].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0];
  if (!form || !INTERJECTIONS.has(squash(form))) return null;
  return { form, at: end > start || (end === start && END_INTERJECTIONS.has(squash(form))) ? 'end' : 'start' };
}

/** A fixed phase in [0, 1) per persona and tic (the systematic sample's). @param {string} key */
const phaseOf = (key) => (hash32(key) + 0.5) / 4_294_967_296;

/**
 * @typedef {object} InsertContext
 * @property {readonly InsertTic[]|null} [tics]
 * @property {readonly string[]} [ownOutputs]  oldest first
 * @property {string} [personaKey]  the phase's key (the persona's person id)
 * @property {string|null} [addressee]  the first name of the person the reply answers ({NAME})
 * @property {ReadonlySet<string>|null} [names]  folded first names (a name keeps its capital when a tic goes in front)
 * @property {(lines: string[]) => boolean} [accept]  G8 review: whether the lines with the tic added still pass every
 *   formula quota (the added form may be another formula's hit too — "bah" is a word formula of its own, "bah écoute"
 *   one more —, or make one: a name in front of "qui…" is the "Prénom qui" caption); a refused one is not added
 */

/**
 * G8 B: the most overdue tic added to the candidate (see the header), or the lines as they were.
 * @param {readonly string[]} lines
 * @param {InsertContext} ctx
 * @returns {{ lines: string[], added: string|null }}
 */
function insertTic(lines, ctx) {
  const tics = ctx.tics ?? [];
  const texts = lines.filter((l) => !isGifSlot(l) && /[\p{L}\p{N}]/u.test(l.replace(emojiTokenRe(), ' ')));
  if (!tics.length || !texts.length) return { lines: [...lines], added: null };
  const history = (ctx.ownOutputs ?? []).map(untag).filter((l) => !isGifSlot(l) && l.trim()).slice(-FORMULA_WINDOW);
  const recent = history.slice(-TIC_WINDOW);
  const n = history.length + texts.length;
  /** @type {{ t: InsertTic, gap: number, line: string, index: number }|null} */
  let best = null;
  for (const t of tics) {
    const re = compileTic(t.regex);
    if (!re || texts.some((l) => ticHit(re, l))) continue;
    const used = history.filter((l) => ticHit(re, l)).length;
    // G9 (G8 REPORT §7 item 4: fewer tic additions): the pipeline makes up at most INSERT_SHARE of the real rate, the
    // model writes the rest on its own now that the first call's hint names only the pressured formulas
    // G9 repair 1: a mined interjection up to its whole real rate (MINED_INSERT_SHARE)
    const share = t.formula ? INSERT_SHARE : MINED_INSERT_SHARE;
    const due = Math.floor(share * t.rate * n + phaseOf(`${ctx.personaKey ?? ''}|${t.id}`));
    if (used + 1 > due) continue;
    // never above the tic's own quota (post/repetition.js)
    const quota = t.formula ? formulaAllowance(t.rate, n) : Math.max(1, TIC_RATIO_MAX * t.rate * (recent.length + 1));
    if ((t.formula ? used : recent.filter((l) => ticHit(re, l)).length) + 1 > quota) continue;
    const index = t.at === 'start' ? lines.findIndex((l) => texts.includes(l)) : lines.length - 1 - [...lines].reverse().findIndex((l) => texts.includes(l));
    const added = withTic(lines[index], t, ctx);
    if (added === null) continue;
    if (ctx.accept && !ctx.accept(lines.map((l, i) => (i === index ? added : l)))) continue;
    const gap = share * t.rate * n - used;
    if (!best || gap > best.gap) best = { t, gap, line: added, index };
  }
  if (!best) return { lines: [...lines], added: null };
  const b = best;
  return { lines: lines.map((l, i) => (i === b.index ? b.line : l)), added: b.t.id };
}

/**
 * The line with the tic added, or null when it does not fit there: the line already opens with an interjection, a
 * laugh, a name or a mention (start), `when` does not match, {NAME} without an addressee or with the name already in
 * the line.
 * @param {string} line @param {InsertTic} t @param {InsertContext} ctx
 * @returns {string|null}
 */
function withTic(line, t, ctx) {
  const l = line.trim();
  if (t.when && !new RegExp(t.when, 'i').test(fold(l))) return null;
  let form = t.form;
  if (form === '{NAME}') {
    const name = ctx.addressee?.trim();
    if (!name || fold(l).includes(fold(name))) return null;
    form = name;
  }
  if (t.at === 'end') {
    if (countWords(l) < 2) return null;
    const m = /((?:\s*(?:[?!.…]+|<a?:\w+:\d+>|:\w{2,32}:|\p{Extended_Pictographic}\uFE0F?))*)\s*$/u.exec(l);
    const tail = m ? m[1] : '';
    const body = l.slice(0, l.length - (m ? m[0].length : 0)).replace(/[,;:]\s*$/, '');
    return tidy(`${body} ${form}${tail}`);
  }
  const first = firstWordOf(l);
  if (first === null || l.startsWith('@')) return null;
  if (DISCOURSE_OPENERS.has(first) || INTERJECTIONS.has(squash(first)) || laughRe(true).test(first) || ctx.names?.has(first)) return null;
  // the old first word loses the capital the line's casing gave it (a name, "I", an ALLCAPS word keep theirs)
  const word = /^\p{L}[\p{L}\p{N}'’-]*/u.exec(l)?.[0] ?? '';
  const letters = word.replace(/[^\p{L}]/gu, '');
  const keep = !word || (letters.length >= 2 && letters === letters.toUpperCase()) || ctx.names?.has(fold(word)) || word === 'I';
  const rest = keep ? l : l[0].toLowerCase() + l.slice(1);
  return `${form} ${rest}`;
}

module.exports = {
  firstWordOf, top3Share, openerTop3, realTop3At, openerDiversity, insertableTics, insertTic, withTic, phaseOf, INSERT_SHARE,
  minedInterjection, MINED_INSERT_SHARE, MINED_MIN_USES, MINED_EDGE_SHARE,
  firstWordShares, openerWordQuota, openersAtQuota, OPENER_HINT, OPENER_WORD_RATIO, FIRST_WORD_MIN_SHARE, ALIEN_SHARE,
  openerKeys, openerQuota, openerAllowance, forceOpenerCut, rareOpenersAtQuota, OPENER_COMMON_SHARE,
  questionOpeners, QUESTION_OPENER_MIN_USES, QUESTION_OPENER_SHARE,
  INTERJECTIONS, OPENER_WINDOW, OPENER_MIN_N, OPENER_WINDOWS, OPENER_RATIO,
};

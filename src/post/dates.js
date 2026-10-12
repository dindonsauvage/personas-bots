'use strict';
/**
 * Invented dates and clock times (G6 REPORT §4d, failure mode n° 2): the bots wrote a year in 33 replies out of 658
 * against 4 real ones, a clock time in 23 against 5, and none of those replies fooled a judge. Pure, no I/O.
 *
 * - `yearsIn`: the years 1900–2099 a text names ("en 2019", "2021 c'était"), not an amount ("2000 balles", "1500 €")
 *   nor a piece of a longer number ("120000", "2019,5").
 * - `clockTimesIn`: the clock times ("14h", "18h30", "9:15", "à 3h", "vers 9h du mat"), normalized "H:MM", never a
 *   duration: "1h de queue", "pendant 2h", "j'ai dormi 3h", "2h après", "dans 1h", "24h" (no hour > 23). A bare hour
 *   ≤ 12 ("3h") is a clock time only with a clock cue before it ("à", "vers", "demain", "rdv"…) or after it ("du
 *   matin", "pile", "et demie"): alone it is more often a duration in this chat; with minutes ("18h30") or ≥ 13
 *   ("14h") it is a clock time unless a duration cue says otherwise.
 * - `inventedDate` (post pipeline, `invented-date`): a candidate naming a year / a clock time that none of the last 15
 *   messages of the channel names is "inventing" it; that is allowed until the persona reached its real rate (share
 *   of its real messages with a year / a clock time, train split, `lexicon.dates`, pipeline step 15) over its known
 *   own outputs. G8 (G7 REPORT §5, open question §5.7: 5 of the 6 generated years were invented, every persona at the
 *   tolerated maximum of one): the formula quota's mechanics (post/repetition.js formulaAllowance) — over the last
 *   DATE_WINDOW outputs + the candidate's lines, floor(1.5 × rate × n), NO minimum of one (a 0.3 % year rate allows
 *   the first invented year after 223 lines); a date one of the last 15 messages names is always allowed.
 *   G7 DEV check n° 2: the unit is the LINE (a message), as the eval gate counts it (eval/formulas.js) and as the formula
 *   quota counts a candidate (post/repetition.js): a candidate of k lines naming a date is k uses, not one — a 2-line
 *   reply with two invented clock times went through the "at least one" whole and the gate counted 2 for a maximum of
 *   1. Every dated line of the candidate counts once one of its dates is invented (the gate does not tell the
 *   context's dates apart either); GIF slots and blank lines are no lines, in the candidate as in the history.
 * - `trimInventedDates` (post pipeline): the same verdict, and on the claim's last persona call (the regeneration,
 *   `lastCall`) the lines in excess are cut instead — the last line holding an invented date of the kind over the
 *   rate first, again until the candidate holds — when words are left (`date-cut`, the model of forms.js
 *   `laugh-kept`: a style cap never costs a silence when the rest of the reply can be sent); else it rejects.
 *   G8 repair 2 (DEV check n° 2: 8 first calls rejected for an invented date, 4 of their regenerations silent): at every
 *   call, and first the date's PHRASE (cutDatePhrase: « … depuis 2018 », « … à 23h30 ce soir » → « … ce soir », a year
 *   used as a modifier « Shrek 2024 », a time at a line's edge), then the line when the reply left stands on its own
 *   (dangling.js standsAlone; on the last call, words left is enough).
 */

const { fold, isGifSlot, countWords, emojiTokenRe } = require('./text');
const { formulaAllowance } = require('./repetition');
const { endsDangling, standsAlone } = require('./dangling');

/** Own outputs the date cap looks at (the formula quota's window: the whole known history, up to 500). */
const DATE_WINDOW = 500;
/** Recent channel messages a year or a clock time may come from (not invented then). */
const CONTEXT_TURNS = 15;

const YEAR_RE = /(?<![\p{L}\p{N}.,:/'’-])((?:19|20)\d\d)(?![\p{N}]|[.,]\d)(?!\s*(?:€|\$|£|%|k\b|euros?|balles|boules|e\b|pts?\b|points?|abonn|vues|followers|subs?\b|mots|pages|messages|msgs?|fois|personnes|gens|km|kg|m\b|g\b|cv\b|ch\b|tours|pieces|pièces|elo|mmr|lp\b|rp\b|v-?bucks|gemmes|kills?|morts|ans\b|jours|heures|minutes|min\b|sec|secondes|mb|go\b|mo\b|gb\b|tb\b|hz|fps|w\b|watts?))/giu;

/** h:mm / hhmm / "14h" / "9:15", hours 0–23 (the minutes when given). */
const CLOCK_RE = /(?<![\p{L}\p{N}:.,/])([01]?\d|2[0-3])\s?(?:h\s?([0-5]\d)?|:([0-5]\d))(?![\p{L}\p{N}])/giu;

/** Folded words right before a time that make it a duration (or a relative time): "pendant 2h", "dans 1h". */
const DURATION_BEFORE = /(?:^|[^\p{L}])(?:pendant|depuis|durant|en|dans|il y a|y a|ya|fait|faut|faudrait|plus de|moins de|au moins|presque|environ|toutes les|tous les|chaque|les|perdu|passe|passee|passer|joue|jouer|dormi|dormir|dors|dort|attendu|attendre|attends|mis|mets|met|mettre|prend|prends|pris|prendre|dure|durer|duree|bosse|bosser|taffe|taffer|charge|chargement|\+|~)\s*$/u;
/** Folded words right after a time that make it a duration: "1h de queue", "2h d'attente", "3h apres". */
const DURATION_AFTER = /^\s*(?:de\s|d['’]|du\s+(?:jeu|taf|sommeil|trajet|film|cours|boulot|live|stream)|plus tard|apres|avant|plus tot|max|maximum|minimum|chrono|par jour|\/j|par semaine|a attendre|sur\s|en tout|en moyenne|de plus|d'affilee|non[- ]stop|a peine|pile poil)/u;
/** Folded words right before a bare hour (≤ 12, no minutes) that make it a clock time: "à 3h", "vers 9h". */
const CLOCK_BEFORE = /(?:^|[^\p{L}])(?:a|vers|des|avant|apres|jusqu['’]?\s?a|jusqu|pour|demain|ce soir|ce matin|cet aprem|cette nuit|aujourd['’]?hui|ajd|hier|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|soir|matin|aprem|rdv|rendez-vous|reveil|reveille|leve|couche|rentre|parti|arrive|debut|commence|finit|fini|ouvre|ferme|sortie|sort)\s*$/u;
/** Folded words right after a bare hour that make it a clock time: "9h du mat", "3h pile". */
const CLOCK_AFTER = /^\s*(?:du mat|du soir|de l['’]?aprem|du matin|de la nuit|pile|et demie?|et quart|moins le quart|moins quart|am\b|pm\b)/u;

/**
 * The years a text names, in order (as written).
 * @param {string} text
 * @returns {string[]}
 */
function yearsIn(text) {
  return [...String(text ?? '').matchAll(YEAR_RE)].map((m) => m[1]);
}

/**
 * The clock times a text names, normalized "H:MM" (hours without a leading zero), durations left out.
 * `loose` (G7 review: the recent messages a time may come from): every hour-like token counts, cue or not — "3h" in
 * the context then licenses "à 3h" in the reply (strict, the bare "3h" is no clock time and the reply's was "invented").
 * @param {string} text
 * @param {{ loose?: boolean }} [o]
 * @returns {string[]}
 */
function clockTimesIn(text, o = {}) {
  const s = fold(String(text ?? ''));
  /** @type {string[]} */
  const out = [];
  for (const m of s.matchAll(CLOCK_RE)) {
    const h = Number(m[1]);
    const minutes = m[2] ?? m[3] ?? null;
    if (!o.loose) {
      const at = m.index ?? 0;
      const before = s.slice(Math.max(0, at - 24), at);
      const after = s.slice(at + m[0].length, at + m[0].length + 24);
      if (DURATION_AFTER.test(after) || DURATION_BEFORE.test(before)) continue;
      if (minutes === null && h <= 12 && !CLOCK_BEFORE.test(before) && !CLOCK_AFTER.test(after)) continue;
    }
    out.push(`${h}:${minutes ?? '00'}`);
  }
  return out;
}

/** @param {string} text */
const hasYear = (text) => yearsIn(text).length > 0;
/** @param {string} text */
const hasClockTime = (text) => clockTimesIn(text).length > 0;

/**
 * The person's real rates (share of messages naming a year / a clock time), pipeline step 15, `lexicon.dates`.
 * @typedef {{ year: number, clock: number }} DateRates
 */

/**
 * @typedef {object} DateContext
 * @property {readonly string[]} [recentTexts]  the channel's last messages of every author, oldest first
 * @property {readonly string[]} [ownOutputs]  the persona's last outputs (one per message), oldest first (sent tags do
 *   not matter here)
 * @property {DateRates|null} [rates]  absent → no check (the step-15 data is not there)
 */

/** @typedef {'year'|'clock'} DateKind */
/** @type {readonly DateKind[]} */
const KINDS = Object.freeze(['year', 'clock']);

/**
 * The lines a date can count on: GIF slots and blank lines are none (the eval gate's lines).
 * @param {readonly string[]} lines
 */
const textLinesOf = (lines) => lines.filter((l) => !isGifSlot(l) && String(l ?? '').trim() !== '');

/**
 * What the verdict needs from the context, computed once.
 * @param {DateContext} ctx
 */
function dateState(ctx) {
  const rates = ctx.rates;
  if (!rates) return null;
  const recent = (ctx.recentTexts ?? []).slice(-CONTEXT_TURNS);
  const known = {
    year: new Set(recent.flatMap(yearsIn)),
    clock: new Set(recent.flatMap((t) => clockTimesIn(t, { loose: true }))),
  };
  const own = textLinesOf((ctx.ownOutputs ?? []).slice(-DATE_WINDOW));
  return {
    rates,
    known,
    ownLines: own.length,
    ownDated: { year: own.filter(hasYear).length, clock: own.filter(hasClockTime).length },
  };
}

/** @param {DateKind} kind */
const hasOf = (kind) => (kind === 'year' ? hasYear : hasClockTime);

/**
 * A line naming a date of `kind` that the recent messages do not name.
 * @param {string} line @param {DateKind} kind @param {NonNullable<ReturnType<typeof dateState>>} st
 */
function inventsIn(line, kind, st) {
  const dates = kind === 'year' ? yearsIn(line) : clockTimesIn(line);
  return dates.some((d) => !st.known[kind].has(d));
}

/**
 * The kind of date the candidate's text lines would invent above the person's real rate, or null: one of its dates is
 * absent from the recent messages, and its dated lines plus the history's run above floor(1.5 × rate × lines) (G8: the
 * formula quota, no minimum).
 * @param {readonly string[]} texts  the candidate's text lines (textLinesOf)
 * @param {NonNullable<ReturnType<typeof dateState>>} st
 * @returns {DateKind|null}
 */
function verdictOf(texts, st) {
  const n = st.ownLines + texts.length;
  for (const kind of KINDS) {
    if (!texts.some((l) => inventsIn(l, kind, st))) continue;
    const rate = st.rates[kind];
    const used = st.ownDated[kind] + texts.filter(hasOf(kind)).length;
    if (used > formulaAllowance(Number.isFinite(rate) ? rate : 0, n)) return kind;
  }
  return null;
}

/**
 * The detail the candidate would invent above the person's real rate: 'year', 'clock', or null.
 * @param {readonly string[]} lines  the candidate's lines (GIF slots carry no date)
 * @param {DateContext} ctx
 * @returns {DateKind|null}
 */
function inventedDate(lines, ctx) {
  const st = dateState(ctx);
  return st ? verdictOf(textLinesOf(lines), st) : null;
}

/**
 * G8 repair 2: the word before a date that belongs to its phrase (folded): « en 2018 », « depuis 2018 », « à 22h »,
 * « vers 3h », « jusqu'à 2h », « de 2003 ».
 */
const DATE_PREP = new Set([
  'en', 'depuis', 'de', 'des', "d'", 'avant', 'apres', "jusqu'a", "jusqu'en", 'jusqua', 'vers', 'pour', 'a', 'entre', 'fin',
  'debut', 'mi', 'dans', 'ds', 'sur', 'par', 'au',
]);
/** G8 repair 2: what may follow a clock time inside its phrase (folded): « 3h du mat », « 9h pile », « 8h et demie ». */
const CLOCK_TAIL = /^\s*(?:du mat(?:in)?|du soir|de l['’]?aprem|de la nuit|pile|et demie?|et quart|moins le quart|moins quart)(?![\p{L}])/u;
/** G8 repair 2: a date phrase is at most this many words (« jusqu'à 3h du matin »). */
const DATE_PHRASE_WORDS = 5;
/** G8 repair 2: words the line keeps once a date phrase is cut out of it. */
const DATE_CUT_MIN_WORDS = 2;

/**
 * The spans of the invented dates of `kind` in a line (index into the line, end exclusive): the date token, with the
 * preposition before it and, for a clock time, its tail (« du mat », « pile »).
 * @param {string} line @param {DateKind} kind @param {NonNullable<ReturnType<typeof dateState>>} st
 * @returns {[number, number][]}
 */
function dateSpans(line, kind, st) {
  /** @type {[number, number][]} */
  const spans = [];
  const re = kind === 'year' ? new RegExp(YEAR_RE.source, YEAR_RE.flags) : new RegExp(CLOCK_RE.source, CLOCK_RE.flags);
  for (const m of line.matchAll(re)) {
    const value = kind === 'year' ? m[1] : clockTimesIn(m[0], { loose: true })[0];
    // a time the strict reading does not take for a clock time (a duration) is not invented here
    if (kind === 'clock' && !clockTimesIn(line).includes(value)) continue;
    if (!value || st.known[kind].has(value)) continue;
    let start = m.index ?? 0;
    let end = start + m[0].length;
    if (kind === 'clock') {
      const tail = CLOCK_TAIL.exec(fold(line.slice(end)));
      if (tail) end += tail[0].length;
    }
    // the preposition right before (« en », « à », an elided « d' », « jusqu'à »)
    const before = line.slice(0, start);
    const head = /([\p{L}'’]+)\s*$/u.exec(before);
    if (head && DATE_PREP.has(fold(head[1]).replace(/’/g, "'"))) {
      start = head.index ?? start;
    } else if (kind === 'clock' && before.trim() && line.slice(end).replace(/[\s.!?…,;]+$/u, '').trim()) {
      // a clock time inside a sentence without a preposition: leave it to the line rule (a year there is a modifier,
      // « la coupe du monde 2018 », « Shrek 2024 »: it goes alone)
      continue;
    }
    spans.push([start, end]);
  }
  return spans;
}

/**
 * G8 repair 2: the line without its invented date phrases of `kind`, or null when the cut would not leave a message (the
 * phrase too long, fewer than DATE_CUT_MIN_WORDS words left, or a dangling end).
 * @param {string} line @param {DateKind} kind @param {NonNullable<ReturnType<typeof dateState>>} st
 * @returns {string|null}
 */
function cutDatePhrase(line, kind, st) {
  const spans = dateSpans(line, kind, st);
  if (!spans.length) return null;
  let out = line;
  for (const [a, b] of [...spans].sort((x, y) => y[0] - x[0])) {
    if (countWords(out.slice(a, b)) > DATE_PHRASE_WORDS) return null;
    out = `${out.slice(0, a)} ${out.slice(b)}`;
  }
  out = out.replace(/\s+([,;.!?…])/gu, '$1').replace(/^[\s,;:-]+/u, '').replace(/[\s,;:-]+$/u, '').replace(/,(?=[.!?…])/gu, '').replace(/[ \t]{2,}/g, ' ').trim();
  if (countWords(out.replace(emojiTokenRe(), ' ')) < DATE_CUT_MIN_WORDS) return null;
  if (endsDangling(out)) return null;
  return out;
}

/**
 * `inventedDate`, with the date cut rather than the candidate rejected when the rest stands (see the header). G8 repair 2
 * (DEV check n° 2: 8 first calls rejected for an invented date, half of their regenerations silent): at EVERY call, the
 * last line holding an invented date of the kind over the rate first loses the date's phrase (« … depuis 2018 »,
 * « … à 23h30 ce soir » → « … ce soir »: cutDatePhrase), else goes when the reply left stands on its own (dangling.js
 * standsAlone: words left, no message continuing a dropped one), again until the candidate holds; else it rejects.
 * @param {readonly string[]} lines
 * @param {DateContext & { lastCall?: boolean }} ctx  lastCall: the claim's last persona call (the regeneration): a line
 *   may go even when what is left opens on a continuation (G8: words left is enough there)
 * @returns {{ lines: string[], reject: DateKind|null, cut: number }}  cut: phrases and lines removed (0 when rejected)
 */
function trimInventedDates(lines, ctx) {
  const st = dateState(ctx);
  if (!st) return { lines: [...lines], reject: null, cut: 0 };
  let out = [...lines];
  let kind = verdictOf(textLinesOf(out), st);
  let cut = 0;
  while (kind) {
    const k = kind;
    let i = out.length - 1;
    while (i >= 0 && (isGifSlot(out[i]) || !inventsIn(out[i], k, st))) i--;
    if (i < 0) break;
    const phrase = cutDatePhrase(out[i], k, st);
    if (phrase !== null && !inventsIn(phrase, k, st)) {
      out = out.map((l, j) => (j === i ? phrase : l));
    } else {
      const keep = out.map((_, j) => j !== i);
      // words must be left (an emote, a GIF or punctuation alone is no reply the person chose to write)
      if (countWords(textLinesOf(out.filter((_, j) => keep[j])).join(' ').replace(emojiTokenRe(), ' ')) === 0) break;
      if (!ctx.lastCall && !standsAlone(out, keep, isGifSlot, { minWords: 1 })) break;
      out = out.filter((_, j) => keep[j]);
    }
    cut++;
    kind = verdictOf(textLinesOf(out), st);
  }
  return kind ? { lines: [...lines], reject: kind, cut: 0 } : { lines: out, reject: null, cut };
}

module.exports = {
  yearsIn, clockTimesIn, hasYear, hasClockTime, inventedDate, trimInventedDates, cutDatePhrase, DATE_WINDOW, CONTEXT_TURNS,
};

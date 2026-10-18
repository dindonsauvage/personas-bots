'use strict';
/**
 * Step 3 (SPEC §14): shape the candidate to the plan, in this order:
 * 1. merge or truncate lines to `plan.parts` (±1 tolerated);
 * 2. total words > p95 × 1.3 → cut at a sentence boundary (`trimToLastSentence`, ported from b4d1674); a line
 *    with no boundary inside the budget is dropped, never cut mid-sentence (AMENDMENTS A11.1);
 * 3. (G8 B, G8 repair 1: a single line with `plan.parts ≥ 2` was split here at a sentence end or a clause boundary.)
 *    G8 repair 2: no longer here — `fillParts` splits at the end of the candidate pipeline, where the new messages are
 *    checked against step 5 (a split here gave step 5 new message starts, and later steps removed its pieces).
 * G7: before 1., when the reply must be one message (`o.oneMessage`: the plan asks for one, or the person's
 * multi-message quota is used up), its text lines are joined (`joinText`) and 3. does not split.
 * GIF slot lines count as parts but are never merged, cut or split.
 * G8 (G7 REPORT §6.1: replies of ≤ 2 words fooled the judges at 0.29, of ≥ 7 words at 0.08; the plan's length is drawn
 * from the person's real replies in the context type): `enforceLength`, right after `shape`, holds the plan's length —
 * a candidate longer than the plan's bucket by more than a margin (LENGTH_MARGIN) loses its last messages, or the end
 * of its line at a sentence boundary (. ! ? …), when that leaves it within the limit; otherwise it is rejected (`long`).
 */

/** @typedef {import('../types').Plan} Plan */
/** @typedef {import('../types').PersonStats} PersonStats */

const { countWords, isGifSlot, emojiTokenRe } = require('./text');
const { endsDangling, continuesPrevious } = require('./dangling');

/** Indexes in the 21-point quantile arrays (q0, q5, …, q100). */
const Q50 = 10;
const Q75 = 15;
const Q95 = 19;
const LENGTH_SLACK = 1.3;

/**
 * Trim a response to the last complete sentence to avoid a cut-off mid-word/phrase.
 * Ported verbatim from b4d1674 persona.js.
 * @param {string|null|undefined} text
 * @returns {string|null|undefined}
 */
function trimToLastSentence(text) {
  if (!text) return text;
  // Already ends with sentence-ending punctuation, emoji (unicode, custom Discord :nom: or <:nom:id>) → keep as-is
  if (/[.!?…)\]">]\s*$/.test(text) || /(\p{Emoji_Presentation}|<a?:\w+:\d+>|:\w+:)\s*$/u.test(text)) return text;
  // Find the last sentence-ending punctuation or emoji
  const emojiOrPunct = /.*([.!?…)]|\p{Emoji_Presentation}|<a?:\w+:\d+>|:\w+:)\s*/su;
  const match = text.match(emojiOrPunct);
  if (match && match[0].length > text.length * 0.3) {
    return match[0].trim();
  }
  // No good cut point found but text has a comma or linebreak — cut there
  const lastBreak = Math.max(text.lastIndexOf('\n'), text.lastIndexOf(', '));
  if (lastBreak > text.length * 0.3) {
    return text.substring(0, lastBreak).trim();
  }
  // No good cut point at all — return as-is rather than destroying the message
  return text;
}

/**
 * @param {string[]} lines
 * @param {Plan} plan
 * @param {PersonStats} stats
 * @param {Set<string>} [flags]  receives 'long' when the length cut fired, 'multi' when the text lines became one
 * @param {{ oneMessage?: boolean, maxParts?: number, join?: ((a: string, b: string) => string)|null }} [o]  G7: the reply must be one message (the plan asks for one, or the person's
 *   multi-message quota is used up, post/forms.js multiAllowed): its text lines are joined when they fit the budget
 *   together (else the budget cut keeps the first ones), and a long line is never split. `maxParts` (G8 review): the
 *   messages the claim reserved — a plan the multi-message balance raised by one keeps no extra tolerance beyond them
 *   (the Director drops what exceeds its reservation)
 *   G10 review: `join` — how two messages become one (the pipeline's: the person's separator, post/forms.js joinWithSep);
 *   absent, a space (the G7 rule, which glued two sentences: « … un crime Mais bon … », the G9 REPORT §2 sign)
 * @returns {string[]}
 */
function shape(lines, plan, stats, flags, o = {}) {
  // G8 repair 1: the word budget never below the plan's own length limit (enforceLength's) — the person's per-message
  // p95 × 1.3 (13 to 25 words) cut the reply of a plan drawn long (21–45 words) before the plan's rule could judge it
  const budget = Math.max(1, Math.round((stats.length.words[Q95] ?? 20) * LENGTH_SLACK), lengthLimit(plan.bucket));
  let out = o.oneMessage ? joinText(lines, budget, flags, o.join) : lines;
  out = fitParts(out, plan.parts, stats.length.words[Q50] ?? 5, o.maxParts ?? Infinity, o.join);
  const cut = cutToBudget(out, budget);
  if (cut.length !== out.length || cut.some((l, i) => l !== out[i])) flags?.add('long');
  // G7 review: lines too long to join before the cut may leave two (the second trimmed to a sentence): one message
  // still, they fit the budget together now
  // G8 repair 2: a plan of ≥ 2 messages answered in one line is no longer split here but at the end of the pipeline
  // (fillParts): a split made here gave new message starts to step 5 (« Trop tard » / « j'ai déjà… » rejected for an
  // opener formula the one line did not hold) and pieces later steps removed (a laugh the plan did not draw, an
  // interjection at quota: DEV check n° 2, 5 clause splits, all back to one message)
  return o.oneMessage ? joinText(cut, budget, flags, o.join) : cut;
}

/**
 * G8 repair 2 (DEV check n° 2: replies of several messages 0.194 against 0.304 expected — the model wrote one line for
 * 18 of the 35 first answers to a plan of ≥ 2 messages, and the shape step's splits never survived): the plan's
 * messages hold at the end of the candidate pipeline, after every cut and quota, before the session casing. While the
 * candidate has fewer messages than `target`, its longest text line that has a boundary is split there — a sentence end
 * (. ! ? …, and « mais » in a line longer than `maisWords`), else a clause boundary (clauseCut: a comma, a connector, an
 * opening interjection) — and the split is kept only when `accept` takes the new messages as they are (the pipeline:
 * step 5 again, untouched — no formula opening a new message over its quota, no tic left alone) and the last message does
 * not dangle. A line without such a boundary stays one message.
 * G11 (`subjects`): last, before a clause that opens on its subject in a line without punctuation (subjectCuts: « t'as
 * raison c'est horrible » → « t'as raison » / « c'est horrible »).
 * @param {readonly string[]} lines  the candidate (GIF slots are messages, never split)
 * @param {number} target  the messages the plan asks for (≤ what the claim reserved)
 * @param {{ accept?: (lines: string[]) => boolean, maisWords?: number, names?: ReadonlySet<string>, subjects?: boolean }} [o]
 * @returns {{ lines: string[], split: number }}
 */
function fillParts(lines, target, o = {}) {
  let out = [...lines];
  let split = 0;
  const accept = o.accept ?? (() => true);
  while (out.length < Math.min(4, target)) {
    const order = out.map((l, i) => ({ i, w: isGifSlot(l) ? -1 : countWords(l) })).filter((x) => x.w > 0).sort((a, b) => b.w - a.w || a.i - b.i);
    let done = false;
    for (const { i } of order) {
      for (const pieces of splitsOf(out[i], o.maisWords ?? 10, { subjects: Boolean(o.subjects) })) {
        const next = [...out.slice(0, i), ...pieces, ...out.slice(i + 1)];
        const lastText = [...next].reverse().find((l) => !isGifSlot(l)) ?? '';
        if (endsDangling(lastText, { names: o.names })) continue;
        if (!accept(next)) continue;
        out = next;
        split++;
        done = true;
        break;
      }
      if (done) break;
    }
    if (!done) break;
  }
  return { lines: out, split };
}

/**
 * G8 repair 2: the ways one line may become two messages, the most natural first: its sentences (two balanced groups),
 * then its best clause cut (clauseCut).
 * @param {string} line @param {number} maisWords  « mais » splits a line longer than this
 * @param {{ subjects?: boolean }} [o]  G11: the subject cuts last (subjectCuts)
 * @returns {[string, string][]}
 */
function splitsOf(line, maisWords, o = {}) {
  /** @type {[string, string][]} */
  const out = [];
  const s = splitSentences(line, 2, { mais: countWords(line) > maisWords });
  if (s.length === 2) out.push([s[0], s[1]]);
  const c = clauseCut(line);
  if (c && !out.some(([a]) => a === c[0])) out.push(c);
  // G9 (G8 REPORT §5.1: the second message is a short follow-up, not a punchline): then the line's last sentence, else
  // its last clause, as a short second message (the caller's `accept` holds it to the person's continuation length)
  for (const t of tailCuts(line)) if (!out.some(([a]) => a === t[0])) out.push(t);
  // G11 (G10 DEV replay: the model answered a plan of several messages in one unpunctuated line in 45 % of the candidates,
  // and fillParts split 5 % of them): before a clause opening on its subject
  if (o.subjects) for (const t of subjectCuts(line)) if (!out.some(([a]) => a === t[0])) out.push(t);
  // each message has words (an emoji is placed by the emoji rule, never split off here), and the second does not hang
  // on the first (« Putain » / « de merde »), unless it opens on one of the connectors a message opens with
  return out.filter(([a, b]) => hasWords(a) && hasWords(b) && (!continuesPrevious(b) || CONNECTOR_START_RE.test(b)));
}

/**
 * G9: the splits of a line that leave its END as the second message: before its last sentence (. ! ? … then a space),
 * then before its last comma, then before its last connector of CLAUSE_CONNECTOR_RE; each first piece keeps ≥ 2 words.
 * @param {string} line
 * @returns {[string, string][]}
 */
function tailCuts(line) {
  const t = line.trim();
  /** @type {[string, string][]} */
  const out = [];
  /** @param {number} i @param {number} j */
  const add = (i, j) => {
    const a = t.slice(0, i).trim().replace(/,$/, '');
    const b = t.slice(j).trim();
    if (countWords(a) >= 2 && countWords(b) >= 2) out.push([a, b]);
  };
  const sent = [...t.matchAll(/[.!?…]+\s+/g)].at(-1);
  if (sent) add((sent.index ?? 0) + sent[0].trimEnd().length, (sent.index ?? 0) + sent[0].length);
  const comma = [...t.matchAll(/,\s+/g)].filter((m) => !(/\d$/.test(t.slice(0, m.index ?? 0)) && /^\d/.test(t.slice((m.index ?? 0) + m[0].length)))).at(-1);
  if (comma) add(comma.index ?? 0, (comma.index ?? 0) + comma[0].length);
  const conn = [...t.matchAll(CLAUSE_CONNECTOR_RE)].at(-1);
  if (conn) add(conn.index ?? 0, (conn.index ?? 0) + conn[0].length);
  return out;
}

/**
 * G11: a clause opening on its subject inside a line (« c'est », « j'… », « t'… », « je », « tu », « t'as », « t'es », « on »,
 * « y a », « faut », and their chat spellings) — not « il / elle » (a third person hangs on the referent before it,
 * dangling.js CONTINUATION), not « ça » / « moi » / « toi » (a complement as often as a subject).
 */
const SUBJECT_START_RE = /\s+(?=(?:(?:c|j|t)['’]\p{L}|(?:c['’]?est|je|jsuis|chui|jpense|tu|tas|tes|on|ya|faut)(?![\p{L}\p{N}'’])|y\s?['’]?\s?a(?![\p{L}\p{N}])))/giu;
/** G11: a first piece opening on a subordinating word stays with the clause after it (« si tu veux » / « je passe »). */
const SUBORDINATE_START_RE = /^\s*(?:si|s['’]il|s['’]ils|quand|lorsque|lorsqu['’]|parce|pcq|psk|comme|puisque|puisqu['’]|m[eê]me\s+si|alors\s+que|pendant\s+que|d[eè]s\s+que|avant\s+que|pour\s+que|sans\s+que|bien\s+que|vu\s+que|tant\s+que)(?![\p{L}\p{N}])/iu;
/**
 * G11: the last words of a first piece that ask for the clause after it (a conjunction, a preposition, a determiner, a verb
 * of saying or thinking: « je pense » / « on devrait » is one sentence), folded, apostrophe kept.
 */
const SUBJECT_CUT_LEFT_END = new Set([
  'que', "qu'", 'qui', 'si', 'quand', 'ou', 'où', 'et', 'mais', 'donc', 'car', 'parce', 'comme', 'de', 'du', 'des', "d'", 'à', 'a',
  'au', 'aux', 'le', 'la', 'les', 'un', 'une', 'mon', 'ton', 'son', 'pour', 'avec', 'sans', 'sur', 'dans', 'par', 'en', 'ne',
  "n'", 'genre', 'pense', 'penses', 'pensais', 'crois', 'croyais', 'trouve', 'trouves', 'sais', 'savais', 'dis', 'dit',
  'disais', 'vois', 'imagine', 'espere', 'espère', 'suppose', 'veux', 'voulais', 'jpense', 'jcrois', 'jsais', 'jdis',
  'jtrouve', 'est', 'sont', 'était', 'etait', 'ai', 'as', 'avait', 'va', 'vais', 'vas', 'fait', 'faut', 'peut', 'peux', 'dois',
  'doit', "d'ailleurs", 'ailleurs', 'enfin', 'bref', 'puis', 'alors', 'sinon', 'bon', 'ben', 'bah', 'coup', 'dcp', 'aussi',
  'franchement', 'perso', 'après', 'apres', 'ensuite', 'même', 'meme', 'surtout', 'quoique', 'sauf', 'plutôt', 'plutot',
]);
/**
 * G11 review (synthetic probes: « bon ben il » / « faut y aller », « du coup il » / « y a personne », « moi je » / « t'ai
 * dit », « mais comment » / « tu fais ça », « franchement ça » / « c'est trop bien »): the words a first piece cannot end
 * on either — a subject or object pronoun (the clause after it is its own verb), an interrogative word, a possessive or
 * demonstrative determiner, and a tonic pronoun (before a subject it is one dislocated clause: « moi je… », « ça c'est… »).
 */
const SUBJECT_CUT_PRONOUNS = new Set([
  'je', 'tu', 'il', 'elle', 'ils', 'elles', 'on', 'nous', 'vous', 'me', 'te', 'se', 'lui', 'leur', 'y', 'moi', 'toi', 'eux',
  'ça', 'ca', 'cela', 'ceci', 'ce', 'cet', 'cette', 'ces', 'ma', 'ta', 'sa', 'mes', 'tes', 'ses', 'nos', 'vos', 'notre', 'votre',
  'leurs', 'comment', 'pourquoi', 'combien', 'pk', 'pq', 'quel', 'quelle', 'quels', 'quelles', 'lequel', 'laquelle',
  'lesquels', 'lesquelles',
]);

/**
 * G11: the splits of a line before a clause that opens on its subject (SUBJECT_START_RE), each piece ≥ 2 words, the first
 * not opening on a subordinating word (SUBORDINATE_START_RE) nor ending on a word that asks for the clause after it
 * (SUBJECT_CUT_LEFT_END; G11 review: nor on a pronoun, an interrogative word or a determiner, SUBJECT_CUT_PRONOUNS) nor on a
 * comma-free run of punctuation; the cut nearest the middle first. Lines of a punctuated
 * person split at their marks first (splitsOf); this is the unpunctuated chat line « t'as raison c'est horrible ».
 * @param {string} line
 * @returns {[string, string][]}
 */
function subjectCuts(line) {
  const t = line.trim();
  if (countWords(t) < 4 || SUBORDINATE_START_RE.test(t)) return [];
  /** @type {[string, string][]} */
  const out = [];
  for (const m of t.matchAll(SUBJECT_START_RE)) {
    const i = m.index ?? 0;
    const a = t.slice(0, i).trim();
    const b = t.slice(i + m[0].length).trim();
    if (countWords(a) < 2 || countWords(b) < 2 || /[,;:–—-]$/u.test(a)) continue;
    const last = (a.split(/\s+/).pop() ?? '').toLowerCase().replace(/’/g, "'").replace(/[.!?…]+$/u, '');
    if (SUBJECT_CUT_LEFT_END.has(last) || SUBJECT_CUT_PRONOUNS.has(last)) continue;
    out.push([a, b]);
  }
  return out.sort((x, y) => Math.abs(countWords(x[0]) - countWords(x[1])) - Math.abs(countWords(y[0]) - countWords(y[1])));
}

/** @param {string} s */
const hasWords = (s) => countWords(s.replace(emojiTokenRe(), ' ')) > 0;
/** G8 repair 2: a message opening on a connector of CLAUSE_CONNECTOR_RE (« parce que… », « car… »). */
const CONNECTOR_START_RE = /^\s*(?:mais|genre|parce\s+que|pcq|psk|donc|du\s+coup|dcp|en\s+vrai|sinon|car|apr[eè]s|enfin|bref)(?![\p{L}\p{N}])/iu;

/**
 * G8 repair 1: the connectors a second message may open with (TRAIN, eval index units: 13 % of the real replies of ≥ 2
 * messages open their second message with one of these).
 */
const CLAUSE_CONNECTOR_RE = /\s+(?=(?:mais|genre|parce\s+que|pcq|psk|donc|du\s+coup|dcp|en\s+vrai|sinon|car|apr[eè]s|enfin|bref)(?![\p{L}\p{N}]))/giu;
/** G8 repair 1: an interjection or a laugh that opens a line and may be a message of its own (TRAIN: 12 % of them). */
const LEAD_INTERJECTION_RE = /^((?:ah\s+(?:ouais|bon|oui)|oh\s+(?:putain|ptn|la)|ah|oh|eh|bah|ben|beh|bon|euh|heu|ouais|ouai|oui|non|nan|wsh|wesh|ptn|putain|bordel|merde|mdr+|ptdr+|xd+|lol|jpp|ok|okay|(?:ha){2,}h?)[!?.…]*)\s+(?=\S)/iu;

/**
 * G8 repair 1: a line of a plan of ≥ 2 messages cut into `parts` messages at clause boundaries, where people split a
 * thought (TRAIN, eval index units of ≥ 2 messages: the first message has ≤ 2 words in 37 % of them, the first never
 * ends on a comma — the comma goes —, the second opens with a connector in 13 %, the first is an interjection or a laugh
 * in 12 %): a comma first (the cut nearest the middle), else before a connector, else after an opening interjection;
 * the first piece keeps ≥ 1 word, the second ≥ 2. The longest piece is cut again while the plan asks for more. A line
 * without such a boundary stays one message.
 * @param {string} line
 * @param {number} parts
 * @returns {string[]}
 */
function splitClauses(line, parts) {
  /** @type {string[]} */
  const out = [line.trim()];
  while (out.length < parts) {
    /** @type {{ i: number, pieces: [string, string] }|null} */
    let best = null;
    out.forEach((piece, i) => {
      const c = clauseCut(piece);
      if (c && (!best || countWords(piece) > countWords(out[best.i]))) best = { i, pieces: c };
    });
    if (!best) break;
    const b = /** @type {{ i: number, pieces: [string, string] }} */ (best);
    out.splice(b.i, 1, ...b.pieces);
  }
  return out;
}

/**
 * The best clause cut of one piece (see splitClauses), or null.
 * @param {string} s
 * @returns {[string, string]|null}
 */
function clauseCut(s) {
  const t = s.trim();
  if (countWords(t) < 3) return null;
  /** @type {[string, string][]} */
  const commas = [];
  for (const m of t.matchAll(/,\s+/g)) {
    const i = m.index ?? 0;
    if (/\d$/.test(t.slice(0, i)) && /^\d/.test(t.slice(i + m[0].length))) continue;
    commas.push([t.slice(0, i).trim(), t.slice(i + m[0].length).trim()]);
  }
  /** @type {[string, string][]} */
  const connectors = [];
  for (const m of t.matchAll(CLAUSE_CONNECTOR_RE)) {
    const i = m.index ?? 0;
    connectors.push([t.slice(0, i).trim(), t.slice(i).trim()]);
  }
  /** @type {[string, string][]} */
  const leads = [];
  const lead = LEAD_INTERJECTION_RE.exec(t);
  if (lead) leads.push([lead[1].trim(), t.slice(lead[0].length).trim()]);
  // before a connector, two words at least on its left ("bien mais non" stays one message, G8 B)
  for (const [cuts, minLeft] of /** @type {[[string, string][], number][]} */ ([[commas, 1], [connectors, 2], [leads, 1]])) {
    const ok = cuts.filter(([a, b]) => countWords(a) >= minLeft && countWords(b) >= 2);
    if (!ok.length) continue;
    return ok.sort((x, y) => Math.abs(countWords(x[0]) - countWords(x[1])) - Math.abs(countWords(y[0]) - countWords(y[1])))[0];
  }
  return null;
}

/**
 * G7 (G6 REPORT §4 item 3, "setup then punchline" in several messages): the text lines as one message, where the first
 * one was, when they fit the word budget together; GIF slots stay messages of their own. Too long together: unchanged
 * (the budget cut then keeps the first lines that fit).
 * G10 review: the lines joined by `join` (the person's separator, post/pipeline.js) when given, else by a space.
 * @param {string[]} lines
 * @param {number} budget
 * @param {Set<string>} [flags]
 * @param {((a: string, b: string) => string)|null} [join]
 */
function joinText(lines, budget, flags, join = null) {
  const texts = lines.filter((l) => !isGifSlot(l));
  if (texts.length < 2 || texts.reduce((s, l) => s + countWords(l), 0) > budget) return lines;
  flags?.add('multi');
  const first = lines.findIndex((l) => !isGifSlot(l));
  /** @type {string[]} */
  const out = [];
  lines.forEach((l, i) => {
    if (isGifSlot(l)) out.push(l);
    else if (i === first) out.push(texts.map((t) => t.trim()).reduce((a, b) => (join ? join(a, b) : `${a} ${b}`)));
  });
  return out;
}

/**
 * More than parts + 1 lines: merge short neighbouring fragments (combined ≤ the median length) while possible,
 * then keep the first `parts` lines.
 * @param {string[]} lines
 * @param {number} parts
 * @param {number} mergeMaxWords
 * @param {number} [maxParts]  G8 review: the messages the claim reserved (default: no limit beyond parts + 1)
 * @param {((a: string, b: string) => string)|null} [join]  G10 review: how two fragments merge (joinText's `join`)
 */
function fitParts(lines, parts, mergeMaxWords, maxParts = Infinity, join = null) {
  // G8 review: the ±1 tolerance never goes beyond the messages the claim reserved (`maxParts`)
  const top = Math.max(1, Math.min(parts + 1, maxParts));
  if (lines.length <= top) return lines;
  const out = [...lines];
  while (out.length > Math.min(parts, top)) {
    let best = -1;
    let bestWords = Infinity;
    for (let i = 0; i + 1 < out.length; i++) {
      if (isGifSlot(out[i]) || isGifSlot(out[i + 1])) continue;
      const w = countWords(out[i]) + countWords(out[i + 1]);
      if (w <= mergeMaxWords && w < bestWords) {
        best = i;
        bestWords = w;
      }
    }
    if (best < 0) break;
    out.splice(best, 2, join ? join(out[best], out[best + 1]) : `${out[best]} ${out[best + 1]}`);
  }
  return out.length <= top ? out : out.slice(0, Math.min(parts, top));
}

/** A cut that ends like a finished message: final punctuation, a closing bracket/quote or an emoji. */
const ENDS_CLEAN_RE = /[.!?…)\]">]\s*$|(\p{Emoji_Presentation}|<a?:\w+:\d+>|:\w+:)\s*$/u;

/**
 * Keeps whole lines while they fit the word budget; the overflowing line is cut to the budget then trimmed to
 * its last sentence (or clause: comma / line break); later lines are dropped.
 * AMENDMENTS A11.1: a cut is kept only when it ends on such a boundary. `trimToLastSentence` returns its input
 * unchanged when it finds none (the usual case on Discord, where nothing is punctuated): that is a line cut
 * mid-sentence, which reads like a broken message, so the overflowing line is dropped instead. An empty result
 * makes the candidate invalid (another candidate wins, or the regeneration asks for "plus court").
 * @param {string[]} lines
 * @param {number} budget
 */
function cutToBudget(lines, budget) {
  /** @type {string[]} */
  const out = [];
  let used = 0;
  for (const line of lines) {
    if (isGifSlot(line)) {
      out.push(line);
      continue;
    }
    const w = countWords(line);
    if (used + w <= budget) {
      out.push(line);
      used += w;
      continue;
    }
    const room = budget - used;
    if (room > 0) {
      const head = firstWords(line, room);
      const cut = (trimToLastSentence(head) ?? '').trim();
      if (cut && (cut !== head.trim() || ENDS_CLEAN_RE.test(cut))) out.push(cut);
    }
    break;
  }
  return out;
}

/**
 * The text up to (and including) its n-th word.
 * @param {string} s
 * @param {number} n
 */
function firstWords(s, n) {
  let seen = 0;
  const toks = s.split(/(\s+)/);
  let out = '';
  for (const t of toks) {
    if (/[\p{L}\p{N}]/u.test(t)) {
      if (seen === n) break;
      seen++;
    }
    out += t;
  }
  return out.trim();
}

/**
 * Splits after `.`/`?`/`!`/`…` followed by a space, and before ` mais `; never on commas. When there are more
 * segments than parts, neighbours are grouped so that the groups stay balanced.
 * @param {string} line
 * @param {number} parts
 * @param {{ mais?: boolean }} [o]  G8 B: split before " mais " too (default true)
 * @returns {string[]}
 */
function splitSentences(line, parts, o = {}) {
  const segs = line
    .split(o.mais === false ? /(?<=[.?!…])\s+/u : /(?<=[.?!…])\s+|\s+(?=mais\s)/iu)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segs.length <= 1) return [line];
  if (segs.length <= parts) return segs;
  const total = segs.reduce((s, x) => s + countWords(x), 0);
  /** @type {string[]} */
  const groups = [];
  let cur = '';
  let acc = 0;
  for (let i = 0; i < segs.length; i++) {
    const remainingSegs = segs.length - i;
    const remainingGroups = parts - groups.length;
    cur = cur ? `${cur} ${segs[i]}` : segs[i];
    acc += countWords(segs[i]);
    const target = (total * (groups.length + 1)) / parts;
    if (remainingGroups > 1 && (acc >= target || remainingSegs - 1 < remainingGroups)) {
      groups.push(cur);
      cur = '';
    }
  }
  if (cur) groups.push(cur);
  return groups;
}

/** G8: the largest word count of each bucket (§3; XL is open). @type {Readonly<Record<import('../types').Bucket, number>>} */
const BUCKET_UPPER = Object.freeze({ XS: 3, S: 8, M: 20, L: 45, XL: Infinity });

/**
 * G8: words a candidate may have above its plan's bucket. G9 (G8 REPORT §7 item 3, G8 repair 2 question 1: a reply 5 words
 * or more above the real one fooled at 0.10, a fifth of the replies; 16 words or more 0.01): max(1, ⌈LENGTH_MARGIN × the
 * bucket's upper bound⌉) — XS 3 + 1, S 8 + 2, M 20 + 3, L 45 + 7 (was 0.3: + 2, + 3, + 6, + 14).
 * @param {import('../types').Bucket} bucket
 */
function lengthLimit(bucket) {
  const up = BUCKET_UPPER[bucket] ?? BUCKET_UPPER.S;
  return Number.isFinite(up) ? up + Math.max(1, Math.ceil(LENGTH_MARGIN * up)) : Infinity;
}

/** G9: the share of a bucket's upper bound a candidate may run above it (lengthLimit; G8: 0.3). */
const LENGTH_MARGIN = 0.15;

/**
 * G8: the plan's length enforced (see the header). Cuts keep whole messages first (the last ones go), then a sentence
 * boundary inside the first message that crosses the limit; never a comma or a word (A11.1: no line cut mid-sentence).
 * @param {string[]} lines  the candidate after shape
 * @param {import('../types').Bucket} bucket  the bucket the limit comes from (the plan's)
 * @returns {{ lines: string[], cut: boolean, reject: 'long'|null, words: number, limit: number }}
 */
function enforceLength(lines, bucket) {
  const limit = lengthLimit(bucket);
  const words = lines.filter((l) => !isGifSlot(l)).reduce((s, l) => s + countWords(l), 0);
  if (words <= limit) return { lines, cut: false, reject: null, words, limit };
  /** @type {string[]} */
  const out = [];
  let used = 0;
  for (const line of lines) {
    if (isGifSlot(line)) {
      out.push(line);
      continue;
    }
    const w = countWords(line);
    if (used + w <= limit) {
      out.push(line);
      used += w;
      continue;
    }
    // the line that crosses the limit: its longest head ending on a sentence boundary that fits
    const head = sentenceHead(line, limit - used);
    if (head) {
      out.push(head);
      used += countWords(head);
    }
    break;
  }
  if (used === 0) return { lines, cut: false, reject: 'long', words, limit };
  return { lines: out, cut: true, reject: null, words: used, limit };
}

/**
 * The longest head of `line` that ends on a sentence boundary (. ! ? … then a space) and has 1..maxWords words; null
 * when there is none.
 * @param {string} line @param {number} maxWords
 */
function sentenceHead(line, maxWords) {
  if (maxWords < 1) return null;
  let best = null;
  for (const m of line.matchAll(/[.!?…]+(?=\s)/g)) {
    const head = line.slice(0, (m.index ?? 0) + m[0].length).trim();
    const w = countWords(head);
    if (w >= 1 && w <= maxWords) best = head;
    if (w > maxWords) break;
  }
  return best;
}

module.exports = {
  shape, trimToLastSentence, fitParts, cutToBudget, splitSentences, splitClauses, clauseCut, joinText, enforceLength,
  lengthLimit, sentenceHead, fillParts, splitsOf, tailCuts, subjectCuts, BUCKET_UPPER, Q75, LENGTH_MARGIN,
};

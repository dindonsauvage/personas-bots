'use strict';
/**
 * Style card (SPEC §10.2): the numeric part of "COMMENT TU ÉCRIS", generated deterministically from the person's
 * measured stats and lexicon, never hand-written. Frequencies are words, not numbers, except where the spec asks for
 * a count ("~1 message sur N"):
 *   < 5 % presque jamais · 5–15 % rarement · 15–35 % parfois · 35–65 % souvent · > 65 % presque toujours
 */
const { cdfFromQuantiles } = require('../post/score');

/** @typedef {import('../types').PersonStats} PersonStats */
/** @typedef {import('../types').Lexicon} Lexicon */

/**
 * §10.2 frequency words.
 * @param {number} p in [0, 1]
 */
function freq(p) {
  const x = Number.isFinite(p) ? p : 0;
  if (x < 0.05) return 'presque jamais';
  if (x < 0.15) return 'rarement';
  if (x < 0.35) return 'parfois';
  if (x <= 0.65) return 'souvent';
  return 'presque toujours';
}

/** "12 %" @param {number} p */
const pct = (p) => `${Math.round(Math.max(0, Math.min(1, p)) * 100)} %`;

/** "~1 message sur N" denominator, or null when the rate is ~0. @param {number} rate */
function oneIn(rate) {
  if (!(rate > 0.005)) return null;
  return Math.max(1, Math.round(1 / rate));
}

/**
 * Smallest n such that at least half of the messages have fewer than n words.
 * @param {number[]} wordsQ 21 quantiles of words per message
 */
function medianBound(wordsQ) {
  for (let n = 1; n < 1000; n++) if (cdfFromQuantiles(wordsQ, n - 0.5) >= 0.5) return n;
  return 1000;
}

/** @param {PersonStats} stats */
function lengthLine(stats) {
  const w = stats.length.words;
  const under12 = cdfFromQuantiles(w, 11.5);
  const single = stats.bursts.sizeDist[0] ?? 1;
  let burst = '';
  if (single < 0.6) burst = " Tu préfères 2 messages courts d'affilée à une longue phrase.";
  else if (single > 0.85) burst = ' Tu envoies presque toujours un seul message à la fois.';
  return `- Longueur : la moitié de tes messages font moins de ${medianBound(w)} mots ; ${pct(under12)} moins de 12.${burst}`;
}

/**
 * G9 B: a person whose messages end with « . » rather than nothing at least this often (stats.punct.endPeriod) gets the
 * mix of their end-of-message marks instead of « Point final : … »; marks below END_MARK_MIN of their messages are not
 * named.
 */
const END_PERIOD_PUNCTUATES = 0.5;
const END_MARK_MIN = 0.05;
/** G9 B: from this share of messages ending with « ! », the never-line names « !! » rather than « « ! » multiples ». */
const END_MARK_EXCL_NAMED = 0.1;

/** @typedef {{ period: number, excl: number, question: number, ellipsis: number, none: number }} EndMarks */

/**
 * @param {PersonStats} stats @param {EndMarks|null|undefined} endMarks
 * @returns {string}  « Point final : … » or, for a person who punctuates (G9 B), « Fin de message : « . » souvent, … »
 */
function endLine(stats, endMarks) {
  // G9 B (G9 diag P4 §1: the card said « Point final : presque toujours » — the period against no mark — for a person
  // who ends 25 % of their messages with « ! » and the bot wrote none in 30 lines): their marks, each with its frequency
  if (endMarks && stats.punct.endPeriod >= END_PERIOD_PUNCTUATES) {
    const marks = /** @type {[string, number][]} */ ([['« . »', endMarks.period], ['« ! »', endMarks.excl], ['« ? »', endMarks.question], ['« … »', endMarks.ellipsis]])
      .filter(([, p]) => p >= END_MARK_MIN);
    if (marks.length) return `Fin de message : ${marks.map(([m, p]) => `${m} ${freq(p)}`).join(', ')}.`;
  }
  return `Point final : ${freq(stats.punct.endPeriod)}.`;
}

/** @param {PersonStats} stats @param {{ comma?: number|null, endMarks?: EndMarks|null }} [extra] */
function punctLine(stats, extra = {}) {
  // G9 (G9 diag P1 §7: commas in 3.5 % of the raw answers for 12.5 % of the person's messages): the person's comma rate
  const comma = typeof extra.comma === 'number' && Number.isFinite(extra.comma) ? ` Virgule dans un message : ${freq(extra.comma)}.` : '';
  return `- Majuscule en début de message : ${freq(1 - stats.casing.lowerStart)}. ${endLine(stats, extra.endMarks)} `
    + `« ? » sur une question : ${freq(stats.punct.endQuestionGivenQ)}.${comma}`;
}

/** G9 B: uses of a variant family the person needs for the card to name it (step 06's counts; G9 diag P4 §6). */
const VARIANT_CARD_MIN = 20;

/**
 * Up to 4 variants the person prefers to the standard form: « jsp » plutôt que « je sais pas » when the variant is
 * the person's majority form, « c » pour « c'est » when it is a frequent minority form (≥ 25 %).
 * G9 B (G9 diag P4 §6: step 05's prior made the card announce « svp » plutôt que « s'il vous plaît » for a person who
 * wrote the family 6 times, never « svp »): with the person's own uses per family (`ownN`), a family used fewer than
 * VARIANT_CARD_MIN times is not named.
 * @param {PersonStats} stats
 * @param {Readonly<Record<string, number>>|null} [ownN]
 */
function variantPhrases(stats, ownN = null) {
  /** @type {{ text: string, p: number }[]} */
  const out = [];
  for (const [canon, dist] of Object.entries(stats.variants ?? {})) {
    if (ownN && (ownN[canon] ?? 0) < VARIANT_CARD_MIN) continue;
    const entries = Object.entries(dist).filter(([v]) => v !== canon).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    if (!entries.length) continue;
    const [v, p] = entries[0];
    const canonP = dist[canon] ?? 0;
    if (p > canonP && p >= 0.5) out.push({ text: `« ${v} » plutôt que « ${canon} »`, p });
    else if (p >= 0.25) out.push({ text: `« ${v} » pour « ${canon} »`, p });
  }
  return out.sort((a, b) => b.p - a.p || (a.text < b.text ? -1 : 1)).slice(0, 4).map((x) => x.text);
}

/** @param {PersonStats} stats @param {Readonly<Record<string, number>>|null} [ownN]  G9 B (variantPhrases) */
function variantLine(stats, ownN = null) {
  const v = variantPhrases(stats, ownN);
  const ne = stats.negationNeKeep < 0.2 ? 'Tu laisses tomber le « ne ».' : '';
  const parts = [v.length ? `${v.join(', ')}.` : '', ne].filter(Boolean);
  return parts.length ? `- ${parts.join(' ')}` : null;
}

/** @param {PersonStats} stats */
function laughEmojiLine(stats) {
  const forms = Object.entries(stats.laughs.forms ?? {}).filter(([, p]) => p > 0)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 4);
  const laughs = stats.laughs.rate < 0.02 || !forms.length
    ? 'presque jamais'
    : forms.map(([f, p]) => `${f} (${pct(p)})`).join(', ');
  const n = oneIn(stats.emoji.rate);
  // G9 (G9 diag P1 §3: the model took the first of the three emotes the card named, 42 % of its emojis for 22 % real):
  // no emoji named — the post pipeline draws it from the person's recent repertoire
  const emojis = n === null ? 'presque jamais' : `~1 message sur ${n}`;
  return `- Rires : ${laughs}. Emojis : ${emojis}.`;
}

/**
 * The mined tics only: a formula under quota (`mode`, G7 pipeline step 15) is never advertised (the G6 eval: Large 3
 * over-plays whatever the prompt names, "rarement" or not).
 * @param {Lexicon|null|undefined} lexicon
 */
function ticLine(lexicon) {
  const tics = [...(lexicon?.tics ?? [])]
    .filter((t) => t.ratePerMsg > 0 && !t.mode)
    .sort((a, b) => b.ratePerMsg - a.ratePerMsg || (a.id < b.id ? -1 : 1))
    .slice(0, 3);
  if (!tics.length) return null;
  const list = tics.map((t) => `« ${t.id} » (~1 message sur ${oneIn(t.ratePerMsg) ?? 200})`).join(', ');
  return `- Tics, à leur vraie fréquence, ne les force pas : ${list}. Jamais deux tics dans le même message.`;
}

/** @param {PersonStats} stats @param {EndMarks|null} [endMarks]  G9 B */
function neverLine(stats, endMarks = null) {
  const never = ['point-virgule'];
  // G9 B (G9 diag P4 §1): for a person who often ends on one « ! », « « ! » multiples » read as « no « ! » »
  if (stats.punct.multiExcl < 0.02) never.push((endMarks?.excl ?? 0) >= END_MARK_EXCL_NAMED ? '« !! »' : '« ! » multiples');
  if (stats.punct.ellipsis < 0.01) never.push('points de suspension');
  never.push('listes', 'phrases de prof');
  return `- Ce que tu ne fais jamais : ${never.join(', ')}.`;
}

/**
 * @param {PersonStats} stats
 * @param {Lexicon|null} [lexicon]
 * @param {{ comma?: number|null, endMarks?: EndMarks|null, variantN?: Readonly<Record<string, number>>|null }} [extra]  G9: the
 *   person's share of messages with a comma (PersonaRuntime, index units); G9 B: how their messages end (endLine,
 *   neverLine) and their own uses of each variant family (variantPhrases)
 * @returns {string} lines starting with "- ", joined by "\n"
 */
function renderStyleCard(stats, lexicon = null, extra = {}) {
  return [lengthLine(stats), punctLine(stats, extra), variantLine(stats, extra.variantN ?? null), laughEmojiLine(stats), ticLine(lexicon),
    neverLine(stats, extra.endMarks ?? null)]
    .filter((l) => l !== null)
    .join('\n');
}

module.exports = { renderStyleCard, freq, medianBound, variantPhrases, endLine, VARIANT_CARD_MIN };

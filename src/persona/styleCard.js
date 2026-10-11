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

/** @param {PersonStats} stats */
function punctLine(stats) {
  return `- Majuscule en début de message : ${freq(1 - stats.casing.lowerStart)}. Point final : ${freq(stats.punct.endPeriod)}. `
    + `« ? » sur une question : ${freq(stats.punct.endQuestionGivenQ)}.`;
}

/**
 * Up to 4 variants the person prefers to the standard form: « jsp » plutôt que « je sais pas » when the variant is
 * the person's majority form, « c » pour « c'est » when it is a frequent minority form (≥ 25 %).
 * @param {PersonStats} stats
 */
function variantPhrases(stats) {
  /** @type {{ text: string, p: number }[]} */
  const out = [];
  for (const [canon, dist] of Object.entries(stats.variants ?? {})) {
    const entries = Object.entries(dist).filter(([v]) => v !== canon).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    if (!entries.length) continue;
    const [v, p] = entries[0];
    const canonP = dist[canon] ?? 0;
    if (p > canonP && p >= 0.5) out.push({ text: `« ${v} » plutôt que « ${canon} »`, p });
    else if (p >= 0.25) out.push({ text: `« ${v} » pour « ${canon} »`, p });
  }
  return out.sort((a, b) => b.p - a.p || (a.text < b.text ? -1 : 1)).slice(0, 4).map((x) => x.text);
}

/** @param {PersonStats} stats */
function variantLine(stats) {
  const v = variantPhrases(stats);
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
  const top = [...(stats.emoji.repertoire ?? [])].sort((a, b) => b.p - a.p).slice(0, 3).map((e) => e.key);
  const emojis = n === null ? 'presque jamais' : `~1 message sur ${n}${top.length ? ` (${top.join(' ')})` : ''}`;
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

/** @param {PersonStats} stats */
function neverLine(stats) {
  const never = ['point-virgule'];
  if (stats.punct.multiExcl < 0.02) never.push('« ! » multiples');
  if (stats.punct.ellipsis < 0.01) never.push('points de suspension');
  never.push('listes', 'phrases de prof');
  return `- Ce que tu ne fais jamais : ${never.join(', ')}.`;
}

/**
 * @param {PersonStats} stats
 * @param {Lexicon|null} [lexicon]
 * @returns {string} lines starting with "- ", joined by "\n"
 */
function renderStyleCard(stats, lexicon = null) {
  return [lengthLine(stats), punctLine(stats), variantLine(stats), laughEmojiLine(stats), ticLine(lexicon), neverLine(stats)]
    .filter((l) => l !== null)
    .join('\n');
}

module.exports = { renderStyleCard, freq, medianBound, variantPhrases };

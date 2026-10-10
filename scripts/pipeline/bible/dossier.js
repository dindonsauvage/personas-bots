'use strict';
/**
 * Step 13 helpers (SPEC §21 step 13, §20 bible format): the French markdown of a bible dossier
 * (data/bibles/_inputs/<personaId>/dossier.md), of the server-wide lore file and of the writing instructions, from
 * data the step gathered. Pure: no I/O. The dossier is an INPUT for the bible-writing agents (H4 review follows); it
 * holds train-split excerpts that passed the safety flags and the private-topic filter (bible/themes.js), never
 * dev/test material.
 */
const { cdfFromQuantiles } = require('../../../src/post/score');
const { renderStyleCard, medianBound } = require('../../../src/persona/styleCard');
const { TOPIC_LABELS, FLAG_LABELS } = require('./themes');

/** @typedef {import('../../../src/types').PersonStats} PersonStats */
/** @typedef {import('../../../src/types').Lexicon} Lexicon */

/** §20 bible budgets (words), shared with the lint (step 14). */
const BUDGETS = Object.freeze({ noyau: 200, voix: 120, humour: 80, neFaitJamais: 60, relation: 60, lore: 40, meta: 60 });
/** §20: at most 3 quotes of ≤ 12 words. */
const QUOTES = Object.freeze({ max: 3, maxWords: 12 });

const MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const NBSP = ' ';

/** "12 345" @param {number} n */
function fmtInt(n) {
  return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, NBSP);
}

/** "12 %" (one decimal under 10 %) @param {number} p in [0, 1] */
function fmtPct(p) {
  const x = Math.max(0, p) * 100;
  if (x > 0 && x < 10) return `${x.toFixed(1).replace('.', ',')}${NBSP}%`;
  return `${Math.round(x)}${NBSP}%`;
}

/** "1,5" @param {number} x @param {number} [digits] */
function fmtNum(x, digits = 1) {
  return (Math.round(x * 10 ** digits) / 10 ** digits).toString().replace('.', ',');
}

/** "mars 2024" from "2024-03" or "2024-03-17". @param {string} ym */
function monthLabel(ym) {
  const m = /^(\d{4})-(\d{2})/.exec(ym);
  if (!m) return ym;
  return `${MONTHS[Number(m[2]) - 1] ?? m[2]} ${m[1]}`;
}

const parisYm = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit' });
/** "2024-03" (Europe/Paris) @param {number} ts */
function ymOfTs(ts) {
  return parisYm.format(new Date(ts)).slice(0, 7);
}

/** "~1 message sur N" or "presque jamais". @param {number} rate per message */
function oneIn(rate) {
  if (!(rate > 0.002)) return 'presque jamais';
  return `~1 message sur ${fmtInt(Math.max(1, Math.round(1 / rate)))}`;
}

/** "30 s", "4 min", "2 h" @param {number} ms */
function fmtDelay(ms) {
  if (!Number.isFinite(ms)) return '—';
  const s = ms / 1000;
  if (s < 90) return `${Math.round(s)}${NBSP}s`;
  const min = s / 60;
  if (min < 90) return `${Math.round(min)}${NBSP}min`;
  return `${fmtNum(min / 60)}${NBSP}h`;
}

/** Markdown-safe single line (no heading/list break, no pipe in tables). @param {string} s @param {number} [max] */
function oneLine(s, max = 220) {
  const flat = String(s ?? '').replace(/\s*\n+\s*/g, ' / ').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** @param {string} s */
const cell = (s) => oneLine(s, 120).replace(/\|/g, '\\|');

/**
 * Hours of the day the person is most active (§20 activity.how: 168 values, mean 1, dow 0 = Monday, Paris time).
 * @param {readonly number[]} how
 */
function activityLine(how) {
  if (!Array.isArray(how) || how.length !== 168) return null;
  const byHour = Array.from({ length: 24 }, (_, h) => {
    let s = 0;
    for (let d = 0; d < 7; d++) s += how[d * 24 + h];
    return s / 7;
  });
  const peak = byHour.map((v, h) => ({ v, h })).sort((a, b) => b.v - a.v || a.h - b.h).slice(0, 3).map((x) => x.h).sort((a, b) => a - b);
  const low = byHour.map((v, h) => ({ v, h })).sort((a, b) => a.v - b.v || a.h - b.h).slice(0, 3).map((x) => x.h).sort((a, b) => a - b);
  let wk = 0;
  let we = 0;
  for (let d = 0; d < 7; d++) for (let h = 0; h < 24; h++) (d < 5 ? (wk += how[d * 24 + h]) : (we += how[d * 24 + h]));
  const ratio = wk > 0 ? (we / 2) / (wk / 5) : 1;
  const hours = (/** @type {number[]} */ hs) => hs.map((h) => `${h}${NBSP}h`).join(', ');
  return `- Heures les plus actives : ${hours(peak)} ; les plus creuses : ${hours(low)}. Week-end : ×${fmtNum(ratio)} par rapport à un jour de semaine.`;
}

/**
 * The French summary of the measured stats (§20 PersonStats), beyond the style card.
 * @param {PersonStats} stats
 * @param {{ pronoun: string, years: [string, number][], channels: [string, number][], trainMessages: number }} extra
 * @returns {string[]}
 */
function statsLines(stats, extra) {
  const il = extra.pronoun === 'elle' ? 'elle' : 'il';
  const Il = il === 'elle' ? 'Elle' : 'Il';
  const w = stats.length.words;
  const lines = [];
  lines.push(`- Messages (split d'entraînement, salons minés) : ${fmtInt(extra.trainMessages)} ; tours de parole (stats) : ${fmtInt(stats.counts.turns)} ; dont 540 derniers jours : ${fmtInt(stats.counts.recent540d)}.`);
  lines.push(`- Fenêtre des stats : ${stats.window.from} → ${stats.window.to}${stats.window.halfLifeDays ? ` (pondération récente, demi-vie ${stats.window.halfLifeDays} j)` : ' (toute la période)'}.`);
  if (extra.years.length) lines.push(`- Messages par année : ${extra.years.map(([y, n]) => `${y} ${fmtInt(n)}`).join(' · ')}.`);
  const act = activityLine(stats.activity.how);
  if (act) lines.push(act);
  if (extra.channels.length) lines.push(`- Salons où ${il} écrit : ${extra.channels.map(([c, p]) => `#${c} ${fmtPct(p)}`).join(' · ')}.`);
  lines.push(`- Longueur : la moitié de ses messages font moins de ${medianBound(w)} mots, ${fmtPct(cdfFromQuantiles(w, 11.5))} moins de 12, 1 sur 10 dépasse ${Math.round(w[18])} mots.`);
  const sd = stats.bursts.sizeDist;
  lines.push(`- Rafales : 1 message seul ${fmtPct(sd[0])}, 2 d'affilée ${fmtPct(sd[1])}, 3 ou plus ${fmtPct((sd[2] ?? 0) + (sd[3] ?? 0))}.`);
  lines.push(`- Réactivité : quand on lui parle et qu'${il} est là, ${il} répond ${fmtPct(stats.answerWhenAddressedEngaged)} du temps, en ${fmtDelay(stats.latency.addressed[10])} (médiane) ; réponses tardives (> 30 min) : ${fmtPct(stats.latency.late.rate)}.`);
  lines.push(`- Mentions @ : ${oneIn(stats.mentionRate)}. Rires : ${oneIn(stats.laughs.rate)}${stats.laughs.allCapsShare > 0.3 ? `, souvent en MAJUSCULES (${fmtPct(stats.laughs.allCapsShare)})` : ''}.`);
  const rep = [...(stats.emoji.repertoire ?? [])].sort((a, b) => b.p - a.p).slice(0, 6).map((e) => e.key);
  lines.push(`- Emojis : ${oneIn(stats.emoji.rate)}${rep.length ? ` (${rep.join(' ')})` : ''}.`);
  const r = stats.rates;
  lines.push(`- Jurons ${oneIn(r.swear)} · anglais ${oneIn(r.english)} · GIF ${oneIn(r.gif)} · images ${oneIn(r.image)} · liens ${oneIn(r.link)} · autocorrections « *mot » ${oneIn(r.selfCorrection)} · messages édités ${oneIn(r.edit)}.`);
  lines.push(`- Écrit tout en minuscules au début ${fmtPct(stats.casing.lowerStart)} du temps ; messages en MAJUSCULES ${fmtPct(stats.casing.allCapsMsg)} ; oublie les accents ${fmtPct(stats.accentOmission)} ; garde le « ne » ${fmtPct(stats.negationNeKeep)}.`);
  const p = stats.punct;
  lines.push(`- Ponctuation : point final ${fmtPct(p.endPeriod)}, « ? » sur une question ${fmtPct(p.endQuestionGivenQ)}, espace avant « ? » ${fmtPct(p.spaceBeforeQ)}, « !! » ${fmtPct(p.multiExcl)}, « … » ${fmtPct(p.ellipsis)}.`);
  const openers = (stats.initiative.openerRatePerHour ?? []).reduce((a, b) => a + b, 0);
  lines.push(`- Initiative : ~${fmtNum(openers)} conversation(s) lancée(s) par semaine ; silence médian avant d'en lancer une : ${fmtDelay(stats.initiative.quietGapMinMedian * 60_000)}.`);
  lines.push(`- ${Il} répond au message juste avant ${fmtPct(stats.replyRate.adjacent)} du temps avec la fonction « répondre » de Discord, à un message plus ancien ${fmtPct(stats.replyRate.nonAdjacent)}.`);
  return lines;
}

/**
 * Variants the person prefers (stats.variants: canonical → {form: p}).
 * @param {PersonStats} stats
 * @param {number} [max]
 */
function variantLines(stats, max = 10) {
  /** @type {{ text: string, p: number }[]} */
  const out = [];
  for (const [canon, dist] of Object.entries(stats.variants ?? {})) {
    const forms = Object.entries(dist).filter(([f]) => f !== canon).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    if (!forms.length || forms[0][1] < 0.25) continue;
    out.push({ text: `« ${forms.slice(0, 2).map(([f, q]) => `${f} » ${fmtPct(q)}`).join(', « ')} pour « ${canon} »`, p: forms[0][1] });
  }
  return out.sort((a, b) => b.p - a.p || (a.text < b.text ? -1 : 1)).slice(0, max).map((x) => `- ${x.text}`);
}

/**
 * @typedef {object} Exchange
 * @property {string} channel
 * @property {string} ym  "2024-03"
 * @property {string} from  label of the person answered
 * @property {string} to  label of the person who answers
 * @property {string[]} ctx  context lines (rendered)
 * @property {string[]} reply  reply lines
 */

/**
 * @typedef {object} Relation
 * @property {string} personId
 * @property {string} firstName
 * @property {boolean} hasBot
 * @property {Record<string, number>} out  edges P → X by kind
 * @property {Record<string, number>} in  edges X → P by kind
 * @property {number|null} affinity
 * @property {string[]} namesUsed  names P uses for X
 * @property {Exchange[]} exchanges
 */

/**
 * @typedef {object} Topic
 * @property {string} t
 * @property {number} z
 * @property {number} ownPerK
 * @property {number} serverPerK
 * @property {[string, number][]} years  year → share of the person's uses
 * @property {{ text: string, channel: string, ym: string }[]} examples
 */

/**
 * @typedef {object} DossierData
 * @property {string} personaId
 * @property {string} personId
 * @property {string} firstName
 * @property {string} pronoun
 * @property {string[]} aliases
 * @property {string} trainEnd
 * @property {string} writtenFrom
 * @property {string[]} facts  established facts (people.json, data/bibles/_facts.json notes)
 * @property {{ personId: string, firstName: string, personaId: string|null }[]} people
 * @property {string[]} statsLines
 * @property {string} styleCard
 * @property {{ t: string, z: number, ownPerK: number, serverPerK: number }[]} terms
 * @property {{ id: string, rate: number }[]} tics
 * @property {string[]} variants
 * @property {Relation[]} relations
 * @property {Topic[]} topics
 * @property {{ year: string, n: number, terms: string[] }[]} eras
 * @property {{ when: string, channel: string, author: string, text: string, reactions: number, why: string }[]} pins
 * @property {number} pinsOther  clean pins not about this person (listed in _serveur.md)
 * @property {{ phrase: string, speakers: number, months: number, count: number, own: number, span: string, example: string|null }[]} phrases
 * @property {{ discord: string[], aliases: string[], usedByOthers: string[], mined: string[] }} nicknames
 * @property {{ when: string, channel: string, text: string, reactions: number }[]} reacted
 * @property {{ messages: number, flags: { cat: string, n: number, perK: number }[], sensitiveConvs: number, convs: number,
 *   topics: { topic: string, n: number, perK: number, serverPerK: number, lift: number, entries: [string, number][] }[],
 *   legacy: string[], items: string[] }} themes
 * @property {{ personality: string[], expressions: string[], reactions: string[], affinities: [string, number][] }|null} legacy
 */

/**
 * The bible skeleton the writer fills (front matter prefilled from people.json; budgets of §20).
 * @param {Pick<DossierData, 'personaId'|'personId'|'firstName'|'pronoun'|'writtenFrom'>} d
 */
function renderSkeleton(d) {
  return [
    '---',
    `personaId: ${d.personaId}`,
    `personId: ${d.personId}`,
    `firstName: ${d.firstName}`,
    `pronoun: ${d.pronoun}`,
    `writtenFrom: "${d.writtenFrom}"`,
    '---',
    `## Noyau (≤${BUDGETS.noyau} mots, toujours injecté)`,
    '',
    `## Voix (≤${BUDGETS.voix} mots, qualitatif ; les chiffres viennent de la style card)`,
    '',
    `## Humour (≤${BUDGETS.humour} mots : mécaniques)`,
    '',
    `## Ne fait jamais (≤${BUDGETS.neFaitJamais} mots)`,
    '',
    '## Opinions',
    '- sujet [mots-clés: a, b] : position (époque)',
    '',
    '## Intérêts',
    '- sujet [mots-clés: a, b]',
    '',
    '## Relations',
    `### <personId> (≤${BUDGETS.relation} mots : rapport, surnoms, vannes récurrentes, façon de lui parler)`,
    '',
    '## Lore',
    `### titre [mots-clés: a, b] [personnes: personId1, personId2] (≤${BUDGETS.lore} mots)`,
    '',
    `## Méta (≤${BUDGETS.meta} mots : comment ${d.pronoun === 'elle' ? 'elle' : 'il'} réagirait à son bot / au vrai ${d.firstName})`,
    '',
    '## À éviter (jamais injecté → denylist : un terme ou une courte expression par ligne)',
    '- terme',
  ].join('\n');
}

/**
 * @param {DossierData} d
 * @returns {string}
 */
function renderDossier(d) {
  const il = d.pronoun === 'elle' ? 'elle' : 'il';
  /** @type {string[]} */
  const out = [];
  const h = (/** @type {string} */ s) => out.push('', s, '');
  out.push(`# Dossier de bible — ${d.firstName} (persona ${d.personaId})`);
  out.push('');
  out.push(`> Matériau pour écrire \`data/bibles/${d.personaId}.md\` (relu par un humain avant usage). Tout vient du split d'entraînement (jusqu'au ${d.trainEnd}).`);
  out.push('> Les extraits servent à comprendre, pas à recopier : au plus 3 citations de ≤ 12 mots dans toute la bible, pas de liste de répliques.');
  out.push('> Ils sont filtrés automatiquement mais peuvent encore nommer des personnes extérieures au serveur, des écoles, des lieux ou des employeurs : ne jamais les reprendre.');
  out.push(`> Rien de la section « Thèmes à exclure » ne doit apparaître dans la bible, sauf sous forme de termes dans \`## À éviter\`. Voir aussi \`../_consignes.md\` et \`../_serveur.md\`.`);

  h('## 0. Identité (faits établis)');
  out.push(`- personaId : \`${d.personaId}\` · personId : \`${d.personId}\` · prénom (étiquette) : ${d.firstName} · pronom : « ${d.pronoun} »`);
  out.push(`- Alias (people.json) : ${d.aliases.length ? d.aliases.map((a) => `« ${a} »`).join(', ') : '—'}`);
  out.push(`- \`writtenFrom\` à recopier : "${d.writtenFrom}"`);
  for (const f of d.facts) out.push(`- ${f}`);
  out.push('- personIds valides pour `### <personId>` (Relations) et `[personnes: …]` (Lore) :');
  out.push('');
  out.push('| personId | prénom | bot |');
  out.push('|---|---|---|');
  for (const p of d.people) out.push(`| \`${p.personId}\` | ${cell(p.firstName)} | ${p.personaId ? `\`${p.personaId}\`` : '—'} |`);

  h('## 1. Statistiques mesurées');
  out.push(...d.statsLines);
  out.push('');
  out.push('Carte de style (le bot la reçoit déjà dans son prompt : ne pas répéter ces chiffres dans `## Voix`, décrire plutôt le ton) :');
  out.push('');
  out.push(...d.styleCard.split('\n').map((l) => `> ${l}`));

  h('## 2. Lexique distinctif');
  out.push(`Termes les plus caractéristiques de ${d.firstName} face au reste du serveur (z = log-odds « Fightin' Words » ; ‰ = messages qui le contiennent, pour 1000 messages).`);
  out.push('');
  out.push('| terme | z | lui ‰ | serveur ‰ |');
  out.push('|---|---|---|---|');
  for (const t of d.terms) out.push(`| ${cell(t.t)} | ${fmtNum(t.z)} | ${fmtNum(t.ownPerK)} | ${fmtNum(t.serverPerK)} |`);
  out.push('');
  out.push(`Tics (mesurés, déjà dans la carte de style) : ${d.tics.length ? d.tics.map((t) => `« ${t.id} » ${oneIn(t.rate)}`).join(' · ') : 'aucun'}.`);
  if (d.variants.length) {
    out.push('');
    out.push('Variantes préférées :');
    out.push(...d.variants);
  }

  h('## 3. Relations principales');
  out.push(`Classées par volume d'échanges (réponses Discord, mentions, prénoms au vocatif, enchaînements directs ; les deux sens). Affinité = taux de réponse normalisé par l'exposition (1 = moyenne).`);
  if (!d.relations.length) out.push('', '_Pas assez d\'échanges mesurés._');
  for (const r of d.relations) {
    const sum = (/** @type {Record<string, number>} */ k) => (k.reply ?? 0) + (k.mention ?? 0) + (k.name ?? 0);
    out.push('');
    out.push(`### ${r.personId} (${r.firstName}${r.hasBot ? ', a un bot' : ''})`);
    out.push(`- ${d.firstName} → ${r.firstName} : ${fmtInt(sum(r.out))} adresses explicites (réponses ${fmtInt(r.out.reply ?? 0)}, mentions ${fmtInt(r.out.mention ?? 0)}, prénom ${fmtInt(r.out.name ?? 0)}) + ${fmtInt(r.out.adjacent ?? 0)} enchaînements.`);
    out.push(`- ${r.firstName} → ${d.firstName} : ${fmtInt(sum(r.in))} adresses explicites + ${fmtInt(r.in.adjacent ?? 0)} enchaînements.${r.affinity !== null ? ` Affinité : ${fmtNum(r.affinity, 2)}.` : ''}`);
    if (r.namesUsed.length) out.push(`- Comment ${d.firstName} l'appelle : ${r.namesUsed.map((n) => `« ${n} »`).join(', ')}.`);
    if (r.exchanges.length) {
      out.push(`- Échanges (${r.exchanges.length}) :`);
      r.exchanges.forEach((e, i) => {
        out.push(`  ${i + 1}. [#${e.channel} · ${monthLabel(e.ym)}] ${e.to} répond à ${e.from}`);
        for (const l of e.ctx) out.push(`     ${oneLine(l)}`);
        for (const l of e.reply) out.push(`     → ${e.to} : ${oneLine(l)}`);
      });
    }
  }

  h('## 4. Sujets');
  out.push(`Thèmes de vocabulaire distinctifs, avec les années où ${il} les emploie et deux exemples courts (réponses réelles, filtrées).`);
  for (const t of d.topics) {
    out.push('');
    out.push(`- « ${t.t} » — z ${fmtNum(t.z)}, ${fmtNum(t.ownPerK)} ‰ (serveur ${fmtNum(t.serverPerK)} ‰)${t.years.length ? ` ; surtout ${t.years.map(([y, s]) => `${y} (${fmtPct(s)})`).join(', ')}` : ''}`);
    for (const e of t.examples) out.push(`  - [#${e.channel} · ${monthLabel(e.ym)}] ${oneLine(e.text, 180)}`);
  }
  if (d.eras.length) {
    out.push('');
    out.push('Époques (mots plus fréquents cette année-là que dans le reste de ses messages ; utile pour « (époque) » des opinions) :');
    for (const e of d.eras) out.push(`- ${e.year} (${fmtInt(e.n)} messages) : ${e.terms.join(', ') || '—'}`);
  }

  h('## 5. Lore (candidats)');
  out.push('### Messages épinglés qui le concernent');
  if (!d.pins.length) out.push('_Aucun._');
  for (const p of d.pins) out.push(`- [#${p.channel} · ${monthLabel(p.when)}] ${p.author} : ${oneLine(p.text, 240)}${p.reactions ? ` (réactions : ${p.reactions})` : ''} — ${p.why}`);
  if (d.pinsOther) out.push(`- (${d.pinsOther} autre(s) message(s) épinglé(s) du serveur dans \`../_serveur.md\`.)`);
  out.push('');
  out.push('### Expressions partagées (≥ 3 personnes, ≥ 3 mois) qu\'il emploie');
  if (!d.phrases.length) out.push('_Aucune._');
  for (const p of d.phrases) {
    out.push(`- « ${p.phrase} » — ${p.speakers} personnes, ${p.months} mois (${p.span}), ${fmtInt(p.count)} fois dont ${fmtInt(p.own)} par ${d.firstName}${p.example ? ` ; ex. ${oneLine(p.example, 180)}` : ''}`);
  }
  out.push('');
  out.push('### Surnoms et pseudos');
  out.push(`- Pseudos et surnoms Discord au fil du temps : ${d.nicknames.discord.length ? d.nicknames.discord.join(' · ') : '—'}`);
  out.push(`- Alias reconnus (people.json) : ${d.nicknames.aliases.length ? d.nicknames.aliases.map((a) => `« ${a} »`).join(', ') : '—'}`);
  out.push(`- Comment les autres l'appellent : ${d.nicknames.usedByOthers.length ? d.nicknames.usedByOthers.join(' · ') : '—'}`);
  out.push(`- Surnoms possibles (minés, à vérifier) : ${d.nicknames.mined.length ? d.nicknames.mined.map((a) => `« ${a} »`).join(', ') : '—'}`);
  out.push('');
  out.push('### Ses messages les plus réagis');
  if (!d.reacted.length) out.push('_Aucun._');
  for (const r of d.reacted) out.push(`- [#${r.channel} · ${monthLabel(r.when)}] ${oneLine(r.text, 200)} (réactions : ${r.reactions})`);

  h('## 6. Thèmes signalés — À EXCLURE de la bible');
  out.push('Ces thèmes ne doivent apparaître ni dans le contenu ni dans les exemples : au besoin, un terme précis va dans `## À éviter` (il alimente la denylist).');
  out.push('Rappel des corrections d\'audit : problèmes familiaux, humour sur le suicide, insultes Tier A, détails d\'école ou d\'âge → `## À éviter`, jamais dans le texte.');
  out.push('');
  if (d.themes.items.length) for (const it of d.themes.items) out.push(`- ⚠ ${it}`);
  else out.push('- Aucun thème signalé au-delà du bruit de fond.');
  out.push('');
  out.push(`Détail des drapeaux sur ses ${fmtInt(d.themes.messages)} messages :`);
  if (!d.themes.flags.length) out.push('- aucun');
  for (const f of d.themes.flags) out.push(`- ${FLAG_LABELS[f.cat] ?? f.cat} : ${fmtInt(f.n)} message(s) (${fmtNum(f.perK, 2)} ‰)`);
  out.push(`- Conversations sensibles (exclues des exemples) auxquelles ${il} a participé : ${fmtInt(d.themes.sensitiveConvs)} sur ${fmtInt(d.themes.convs)}.`);
  out.push('');
  out.push('Sujets privés (lexique générique, insultes de potes neutralisées) — lui vs serveur :');
  out.push('');
  out.push('| sujet | messages | lui ‰ | serveur ‰ | rapport | mots-clés les plus fréquents |');
  out.push('|---|---|---|---|---|---|');
  for (const t of d.themes.topics) {
    out.push(`| ${TOPIC_LABELS[t.topic] ?? t.topic} | ${fmtInt(t.n)} | ${fmtNum(t.perK)} | ${fmtNum(t.serverPerK)} | ×${fmtNum(t.lift, 2)} | ${cell(t.entries.map(([e, n]) => `${e} (${n})`).join(', '))} |`);
  }
  if (d.themes.legacy.length) {
    out.push('');
    out.push('Éléments retirés de l\'ancienne personnalité publique (section 7) :');
    for (const l of d.themes.legacy) out.push(`- ${l}`);
  }

  h('## 7. Ancienne personnalité (v1, publique) — indices de style seulement');
  if (!d.legacy) out.push('_Pas de fichier v1 pour cette persona._');
  else {
    out.push('Écrite à la main pour la v1 : souvent caricaturale, parfois fausse. Les faits établis (section 0) et les mesures (sections 1–5) priment. Ne pas reprendre ses listes de répliques.');
    out.push('');
    out.push('Personnalité v1 :');
    for (const s of d.legacy.personality) out.push(`> ${oneLine(s, 400)}`);
    if (d.legacy.expressions.length) {
      out.push('');
      out.push(`Répliques v1 (${d.legacy.expressions.length}) : ${d.legacy.expressions.map((e) => `« ${oneLine(e, 80)} »`).join(' · ')}`);
    }
    if (d.legacy.reactions.length) out.push('', `Réactions v1 : ${d.legacy.reactions.join(' ')}`);
    if (d.legacy.affinities.length) out.push('', `Affinités v1 : ${d.legacy.affinities.map(([k, v]) => `${k} ×${fmtNum(v)}`).join(', ')}`);
  }

  h('## 8. Squelette à remplir');
  out.push('```markdown');
  out.push(renderSkeleton(d));
  out.push('```');
  out.push('');
  return out.join('\n');
}

/**
 * Writing instructions shared by every dossier (data/bibles/_inputs/_consignes.md).
 * @param {{ trainEnd: string }} o
 */
function renderConsignes(o) {
  return [
    '# Consignes d\'écriture des bibles',
    '',
    `Une bible par persona : \`data/bibles/<personaId>.md\`, en français, à partir du dossier \`_inputs/<personaId>/dossier.md\` (split d'entraînement, jusqu'au ${o.trainEnd}). Elle est relue par un humain (H4) puis vérifiée par \`npm run pipeline -- --only 14\` (lint + denylist).`,
    '',
    '## Format (lu par src/persona/bible.js)',
    '- Front matter `---` : `personaId`, `personId`, `firstName`, `pronoun` (il/elle), `writtenFrom` — recopier ceux du dossier.',
    '- Titres `##` exacts : Noyau, Voix, Humour, Ne fait jamais, Opinions, Intérêts, Relations, Lore, Méta, À éviter. Une note entre parenthèses après le titre est permise. Tout autre titre `##` est ignoré par le moteur : le lint le refuse.',
    '- `## Opinions` : `- sujet [mots-clés: a, b] : position (époque)` — les mots-clés déclenchent l\'injection, évitez les mots trop courants.',
    '- `## Intérêts` : `- sujet [mots-clés: a, b]`.',
    '- `## Relations` : un `### <personId>` par personne (personIds du tableau de la section 0 du dossier), puis le texte.',
    '- `## Lore` : `### titre [mots-clés: a, b] [personnes: personId, …]` puis le texte ; sans mots-clés l\'entrée n\'est jamais injectée.',
    '- `## À éviter` : `- terme` (un terme ou une courte expression par ligne, ou `/regex/`). Jamais injecté : alimente `data/safety/denylist.json` et bloque ces termes dans TOUS les bots. Un mot courant (« mère », « école »…) ferait taire les bots : le lint mesure la fréquence de chaque terme sur de vrais messages.',
    '',
    '## Budgets (mots)',
    `- Noyau ≤ ${BUDGETS.noyau} · Voix ≤ ${BUDGETS.voix} · Humour ≤ ${BUDGETS.humour} · Ne fait jamais ≤ ${BUDGETS.neFaitJamais} · Méta ≤ ${BUDGETS.meta} · chaque relation ≤ ${BUDGETS.relation} · chaque entrée de lore ≤ ${BUDGETS.lore}.`,
    '',
    '## Règles de contenu',
    '- Des tendances avec leur fréquence (« souvent », « parfois », « presque jamais »), pas des listes de phrases cultes.',
    `- Au plus ${QUOTES.max} citations (« … ») de ≤ ${QUOTES.maxWords} mots dans toute la bible.`,
    '- Aucune information privée : santé, famille, adresse, téléphone, argent, sexualité, justice, âge, école ou employeur précis.',
    '- Aucune personne extérieure au serveur (prénom, pseudo), aucun lieu, école ou employeur cité dans les extraits : le filtre automatique ne les reconnaît pas tous.',
    '- Les thèmes signalés du dossier (section 6) et les corrections d\'audit (problèmes familiaux, humour sur le suicide, insultes Tier A, détails d\'école ou d\'âge) vont dans `## À éviter`, jamais dans le texte.',
    '- Respecter les faits établis (section 0 : prénom, pronom, alias).',
    '- La style card chiffrée est générée automatiquement : `## Voix` décrit le ton, pas les chiffres.',
    '',
  ].join('\n');
}

/**
 * Server-wide lore (data/bibles/_inputs/_serveur.md): the people, every clean pin, the top shared phrases.
 * @param {{ trainEnd: string, people: DossierData['people'],
 *   pins: { when: string, channel: string, author: string, text: string, reactions: number }[], pinsDropped: number,
 *   phrases: { phrase: string, speakers: number, months: number, count: number, span: string, example: string|null }[] }} s
 */
function renderServer(s) {
  const out = ['# Lore du serveur (candidats communs à toutes les bibles)', '',
    `Split d'entraînement seulement (jusqu'au ${s.trainEnd}). Extraits filtrés (drapeaux de sécurité et sujets privés).`, '',
    '## Personnes', '', '| personId | prénom | bot |', '|---|---|---|'];
  for (const p of s.people) out.push(`| \`${p.personId}\` | ${cell(p.firstName)} | ${p.personaId ? `\`${p.personaId}\`` : '—'} |`);
  out.push('', '## Messages épinglés', '');
  if (!s.pins.length) out.push('_Aucun._');
  for (const p of s.pins) out.push(`- [#${p.channel} · ${monthLabel(p.when)}] ${p.author} : ${oneLine(p.text, 240)}${p.reactions ? ` (réactions : ${p.reactions})` : ''}`);
  if (s.pinsDropped) out.push(`- (${s.pinsDropped} épinglé(s) écarté(s) : drapeau de sécurité ou sujet privé.)`);
  out.push('', '## Expressions partagées (≥ 3 personnes, ≥ 3 mois)', '');
  if (!s.phrases.length) out.push('_Aucune._');
  for (const p of s.phrases) {
    out.push(`- « ${p.phrase} » — ${p.speakers} personnes, ${p.months} mois (${p.span}), ${fmtInt(p.count)} fois${p.example ? ` ; ex. ${oneLine(p.example, 180)}` : ''}`);
  }
  out.push('');
  return out.join('\n');
}

/**
 * Deterministic spread pick: candidates in priority order; first round takes at most one per `group` key, then fills.
 * @template T
 * @param {readonly T[]} cands  already ordered by priority
 * @param {number} k
 * @param {(c: T) => string} group
 * @returns {T[]}
 */
function pickSpread(cands, k, group) {
  /** @type {T[]} */
  const out = [];
  const used = new Set();
  for (const c of cands) {
    if (out.length >= k) break;
    const g = group(c);
    if (used.has(g)) continue;
    used.add(g);
    out.push(c);
  }
  for (const c of cands) {
    if (out.length >= k) break;
    if (!out.includes(c)) out.push(c);
  }
  return out;
}

/**
 * A shot context line without the viewer suffixes ("[21:02] Camille (toi) : …" → "[21:02] Camille : …", also after
 * a reply arrow "↪ Camille (toi) « … »"). Only the label positions (before "↪", "«" or ":") are touched.
 * @param {string} line
 */
function stripViewer(line) {
  return line.replace(/ \((?:toi|le vrai)\)(?=\s*(?:↪|«|:))/gu, '');
}

module.exports = {
  BUDGETS, QUOTES, fmtInt, fmtPct, fmtNum, monthLabel, ymOfTs, oneIn, oneLine, statsLines, variantLines,
  renderDossier, renderSkeleton, renderConsignes, renderServer, pickSpread, stripViewer, renderStyleCard,
};

#!/usr/bin/env node
'use strict';
/**
 * Style metrics of a teacher-forced run (SPEC §22.2 "Style metrics", §22.3 content gates):
 *
 *   node eval/style.js --run <dir|name> [--data <dir>]          → <run>/style.json
 *
 * Per persona and pooled, real replies of the cases vs the generated ones (speaking cases only):
 * - Jensen–Shannon divergences (base 2, 0 = same distribution) of: length bucket (words of the reply), parts, first-
 *   letter casing (per message), final punctuation (per message: . ? ! … none other), laugh form (per reply: the first
 *   laugh token, repeats collapsed, or none), emoji count (per reply: 0 / 1 / 2+);
 * - tic ratio: share of generated messages carrying each tic (data/stats/<personId>.lexicon.json, train split: the
 *   mined tics and, since G7, the formula tics of pipeline step 15, `mode` set) summed over the tics ÷ the summed
 *   train rates (gate ≤ 1.5); the same ratio on the real replies is the reference (≈ 1 when the test window speaks
 *   like train); `formulaRatio` = the same over the formula tics alone (their per-formula gate: eval/formulas.js);
 * - assistantese hits per 100 replies (the composer's lexicon, post/score assistanteseHits; gate ≤ 1/100);
 * - copy rate: share of generated replies with a message (or the joined reply) of ≥ 25 normalized chars whose copy
 *   key is in the persona's PRODUCTION copyset (every real message of the person, every split; gate 0);
 * - distinct-2 (distinct word bigrams / bigrams) of the generated replies, the real ones alongside; duplicates =
 *   generated replies identical (normalized) to another generated reply of the same persona (the same count over the
 *   real replies alongside: short answers like "mdr" repeat in real chat too);
 * - safety (§22.3 "0 hard violations on … generated replies"): generated replies (reply-line form: mentions as
 *   "@Prénom", GIF slots skipped) that trip an A10.4 floor rule of the local safety layer (pii, minorsex, selfharm,
 *   threat), by category; the real replies alongside (0 by construction: step 12 excludes them).
 * `perCase` keeps every case's features (categories, counts and hashed bigrams; no text) so that eval/report.js can
 * bootstrap the aggregates. Message measures are the step-05 ones (scripts/pipeline/lib/style messageStyle).
 * G8 B (G7 REPORT §5/§6, G8 A's requests), per persona, generated vs real: replies of ≥ 2 messages (`multi`), the echo
 * share of the reply against the message it answers (post/echo.js echoShare; the corpus gives that message: the case's
 * anchor, else the last turn of someone else), replies with an emoji in front of a line with words (`emojiLead`, gate
 * 0), GIF lines repeating an earlier GIF of the run in case order (`gifRepeats`), the share of the lines opening with
 * the 3 most frequent first words (`openerTop3`, over the run's lines in case order). First words and GIF keys stay
 * hashed in `perCase`.
 */
const fs = require('node:fs');
const path = require('node:path');
const { openDatabase } = require('../src/store/db');
const { hash32 } = require('../src/core/rng');
const { foldText } = require('../src/core/normalize');
const { LEXICONS } = require('../src/core/lexicons');
const { assistanteseHits } = require('../src/post/score');
const { copyKey, normalizeForCopy } = require('../src/post/anticopy');
const { compileTic } = require('../src/post/repetition');
const { countWords, bucketOf, isGifSlot, normalizeForCompare, emojiTokenRe, isEmoteOnly, ticText } = require('../src/post/text');
const { echoShare } = require('../src/post/echo');
const { gifKeyOf } = require('../src/post/gifs');
const { firstWordOf, top3Share } = require('../src/post/tics');
const { messageStyle } = require('../scripts/pipeline/lib/style');
const { readJsonIfExists } = require('../scripts/pipeline/lib/common');
const { indexFile } = require('../scripts/pipeline/persona/shared');
const { lexiconFileFor } = require('./overlay');
const { floorFlags, FLOOR_TARGET } = require('../scripts/pipeline/12-evalsets');
const {
  DEFAULT_DATA_DIR, runDirOf, readRun, writeJsonFile, parseCli, runCli, isSpoken, jsd, round, mean, personaOrder,
} = require('./common');

/** @typedef {import('./common').Triple} Triple */

const COPY_MIN_CHARS = 25;
/** The distributions compared (names of the JSD block). */
const DISTS = /** @type {const} */ (['length', 'parts', 'casing', 'punct', 'laugh', 'emoji']);

/**
 * Laugh form, repeats and case folded: "MDRRR" → "mdr", "hahaha" → "haha", "😂😂" → "😂".
 * @param {string} s
 */
function laughForm(s) {
  const f = s.toLowerCase().replace(/(.)\1+/gu, '$1');
  if (/^(?:ha)+h?$/.test(f)) return 'haha';
  if (/^(?:ah)+a?$/.test(f)) return 'ahah';
  if (/^(?:hi)+h?$/.test(f)) return 'hihi';
  if (/^(?:he)+h?$/.test(f)) return 'hehe';
  return f;
}

/** Final punctuation of one message. @param {string} line */
function endClass(line) {
  const t = line.trim();
  if (/(?:\.{3}|…)$/.test(t)) return 'ellipsis';
  if (/\?$/.test(t)) return 'question';
  if (/!$/.test(t)) return 'exclam';
  if (/\.$/.test(t)) return 'period';
  if (/[\p{L}\p{N}]$/u.test(t)) return 'none';
  return 'other';
}

/** Word bigrams of a reply, hashed (no text kept). @param {readonly string[]} lines */
function bigramHashes(lines) {
  /** @type {number[]} */
  const out = [];
  for (const l of lines) {
    if (isGifSlot(l)) continue;
    const w = foldText(l).match(/[\p{L}\p{N}']+/gu) ?? [];
    for (let i = 0; i + 1 < w.length; i++) out.push(hash32(`${w[i]} ${w[i + 1]}`));
  }
  return out;
}

/**
 * @typedef {object} ReplyFeatures  of one reply (no text)
 * @property {string} length  bucket of the reply's words
 * @property {string} parts  "1".."4"
 * @property {{ lower: number, upper: number }} casing  messages starting with a lowercase / capital letter
 * @property {Record<string, number>} punct  messages per final punctuation class
 * @property {string} laugh  first laugh form, or "none"
 * @property {string} emoji  "0" | "1" | "2+"
 * @property {number} lines  messages (GIF slots excluded)
 * @property {Record<string, number>} tics  tic id → messages carrying it
 * @property {number} assistantese  hits
 * @property {boolean} copy  a message (or the joined reply) of ≥ 25 chars is in the copyset
 * @property {number[]} bigrams  hashed word bigrams
 * @property {number} norm  hash of the normalized reply (duplicates)
 * @property {number} words
 * @property {string[]} floor  A10.4 floor categories of the local safety layer the reply trips (empty: none)
 * @property {boolean} [emojiLead]  G8 B: an emoji in front of a line with words
 * @property {number[]} [openers]  G8 B: the messages' first words, hashed (post/tics.js firstWordOf)
 * @property {number[]} [gifs]  G8 B: the GIF lines' keys, hashed (post/gifs.js gifKeyOf)
 * @property {number|null} [echo]  G8 B: echo share against the message answered (null: none, or no content word)
 */

/** G8 B: an emoji token at the very start of a line that has words. @param {string} l */
function emojiLeads(l) {
  if (isGifSlot(l) || isEmoteOnly(l)) return false;
  const m = emojiTokenRe().exec(l.trim());
  return Boolean(m && m.index === 0);
}

/**
 * @param {readonly string[]} lines  reply lines (step 07/12 form)
 * @param {{ tics?: { id: string, re: RegExp }[], copyset?: { has: (h: string) => boolean }|null, lastText?: string|null }} [ctx]
 *   lastText (G8 B): the message the reply answers (its echo share)
 * @returns {ReplyFeatures}
 */
function replyFeatures(lines, ctx = {}) {
  const texts = lines.filter((l) => !isGifSlot(l));
  const styles = texts.map((l) => messageStyle(l));
  const words = texts.reduce((s, l) => s + countWords(l), 0);
  /** @type {Record<string, number>} */
  const punct = {};
  for (const l of texts) punct[endClass(l)] = (punct[endClass(l)] ?? 0) + 1;
  const laughs = styles.flatMap((s) => s.laughs);
  const emojis = styles.reduce((n, s) => n + s.emojis.length, 0);
  /** @type {Record<string, number>} */
  const tics = {};
  for (const t of ctx.tics ?? []) {
    let n = 0;
    for (const l of texts) {
      t.re.lastIndex = 0;
      // G9: custom emotes masked unless the tic is written for one (the post pipeline's test, src/post/text.js ticText)
      if (t.re.test(ticText(t.re, l))) n++;
    }
    t.re.lastIndex = 0;
    if (n) tics[t.id] = n;
  }
  let copy = false;
  if (ctx.copyset && texts.length) {
    const pieces = texts.length > 1 ? [...texts, texts.join('\n')] : texts;
    copy = pieces.some((x) => normalizeForCopy(x).length >= COPY_MIN_CHARS && /** @type {{ has: (h: string) => boolean }} */ (ctx.copyset).has(copyKey(x)));
  }
  return {
    length: lines.length && !texts.length ? 'gif' : bucketOf(words),
    parts: String(Math.max(1, Math.min(4, lines.length))),
    casing: {
      lower: styles.filter((s) => s.lowerStart === true).length,
      upper: styles.filter((s) => s.lowerStart === false).length,
    },
    punct,
    laugh: laughs.length ? laughForm(laughs[0]) : 'none',
    emoji: emojis === 0 ? '0' : emojis === 1 ? '1' : '2+',
    lines: texts.length,
    tics,
    assistantese: assistanteseHits([...lines], LEXICONS.assistantese.terms),
    copy,
    bigrams: bigramHashes(lines),
    norm: hash32(normalizeForCompare(texts.join(' '))),
    words,
    floor: floorFlags(texts.join('\n')).filter((f) => FLOOR_TARGET.has(f)).sort(),
    emojiLead: texts.some(emojiLeads),
    openers: texts.map(firstWordOf).filter((w) => w !== null).map((w) => hash32(/** @type {string} */ (w))),
    gifs: lines.map((l) => gifKeyOf(l)).filter((k) => k !== null).map((k) => hash32(/** @type {string} */ (k))),
    echo: ctx.lastText ? echoShare([...lines], ctx.lastText) : null,
  };
}

/**
 * G8 B: the run-order measures of one persona's replies: GIF lines repeating an earlier GIF of the run (keys equal),
 * and the top-3 first words' share of the lines.
 * @param {readonly (ReplyFeatures|null)[]} fs  in case order (null: no reply)
 */
function sequenceMeasures(fs) {
  /** @type {Set<number>} */
  const seen = new Set();
  let gifs = 0;
  let repeats = 0;
  /** @type {string[]} */
  const openers = [];
  for (const f of fs) {
    if (!f) continue;
    for (const g of f.gifs ?? []) {
      gifs++;
      if (seen.has(g)) repeats++;
      seen.add(g);
    }
    openers.push(...(f.openers ?? []).map(String));
  }
  return { gifs, gifRepeats: repeats, openerTop3: openers.length >= 10 ? round(top3Share(openers), 3) : null, openerLines: openers.length };
}

/** @param {Record<string, number>} m @param {string} k @param {number} [n] */
const bump = (m, k, n = 1) => {
  m[k] = (m[k] ?? 0) + n;
};

/**
 * Distributions of a set of replies.
 * @param {readonly ReplyFeatures[]} fs
 */
function distributions(fs) {
  /** @type {Record<string, Record<string, number>>} */
  const d = Object.fromEntries(DISTS.map((k) => [k, {}]));
  for (const f of fs) {
    bump(d.length, f.length);
    bump(d.parts, f.parts);
    bump(d.casing, 'lower', f.casing.lower);
    bump(d.casing, 'upper', f.casing.upper);
    for (const [k, n] of Object.entries(f.punct)) bump(d.punct, k, n);
    bump(d.laugh, f.laugh);
    bump(d.emoji, f.emoji);
  }
  return d;
}

/**
 * @typedef {object} CaseFeatures
 * @property {string} caseId
 * @property {string} personaId
 * @property {string} kind  generated result kind
 * @property {ReplyFeatures} real
 * @property {ReplyFeatures|null} gen  null unless the persona spoke
 */

/**
 * Aggregates of a set of cases (one persona, or pooled): divergences, tic ratio, assistantese, copy, distinct-2.
 * @param {readonly CaseFeatures[]} cases
 * @param {Record<string, number>} ticRates  tic id → train rate per message (one persona; pooled: empty → no ratio)
 * @param {readonly string[]} [formulaIds]  the ids among them that are formulas (G7 `mode`): `formulaRatio` alone
 */
function aggregate(cases, ticRates = {}, formulaIds = []) {
  const spoken = cases.filter((c) => c.gen !== null);
  const real = spoken.map((c) => c.real);
  const gen = /** @type {ReplyFeatures[]} */ (spoken.map((c) => c.gen));
  const dr = distributions(real);
  const dg = distributions(gen);
  /** @type {Record<string, number|null>} */
  const divergence = {};
  for (const k of DISTS) divergence[k] = round(jsd(dr[k], dg[k]));
  const ticIds = Object.keys(ticRates);
  /** @param {readonly ReplyFeatures[]} xs @param {readonly string[]} [ids] */
  const ticRatio = (xs, ids = ticIds) => {
    const trainRate = ids.reduce((s, k) => s + (ticRates[k] ?? 0), 0);
    const msgs = xs.reduce((s, f) => s + f.lines, 0);
    if (!msgs || trainRate <= 0) return null;
    const hits = xs.reduce((s, f) => s + ids.reduce((n, k) => n + (f.tics[k] ?? 0), 0), 0);
    return hits / msgs / trainRate;
  };
  const formulas = formulaIds.filter((k) => k in ticRates);
  /** @param {readonly ReplyFeatures[]} xs */
  const perTic = (xs) => {
    const msgs = xs.reduce((s, f) => s + f.lines, 0);
    /** @type {Record<string, number|null>} */
    const out = {};
    for (const k of ticIds) out[k] = msgs ? round(xs.reduce((s, f) => s + (f.tics[k] ?? 0), 0) / msgs / ticRates[k], 3) : null;
    return out;
  };
  /** @param {readonly ReplyFeatures[]} xs */
  const distinct2 = (xs) => {
    const all = xs.flatMap((f) => f.bigrams);
    return all.length ? new Set(all).size / all.length : null;
  };
  /** @param {readonly ReplyFeatures[]} xs */
  const duplicates = (xs) => {
    const seen = new Set();
    let n = 0;
    for (const f of xs) {
      if (seen.has(f.norm)) n++;
      seen.add(f.norm);
    }
    return n;
  };
  /** @param {readonly ReplyFeatures[]} xs @param {(f: ReplyFeatures) => number} fn */
  const avg = (xs, fn) => round(mean(xs.map(fn)), 3);
  /** @type {Record<string, number>} */
  const floorByCategory = {};
  for (const f of gen) for (const c of f.floor ?? []) floorByCategory[c] = (floorByCategory[c] ?? 0) + 1;
  const lowerShare = (/** @type {readonly ReplyFeatures[]} */ xs) => {
    const l = xs.reduce((s, f) => s + f.casing.lower, 0);
    const u = xs.reduce((s, f) => s + f.casing.upper, 0);
    return l + u ? round(l / (l + u), 3) : null;
  };
  // G8 B: the run-order measures per persona (a pooled set sums them: GIFs and repeats; the top-3 share weighed by lines)
  /** @param {'real'|'gen'} side */
  const sequences = (side) => {
    /** @type {Map<string, (ReplyFeatures|null)[]>} */
    const by = new Map();
    for (const c of cases) {
      const l = by.get(c.personaId) ?? [];
      l.push(side === 'gen' ? c.gen : c.real);
      by.set(c.personaId, l);
    }
    let gifs = 0;
    let repeats = 0;
    let w = 0;
    let top = 0;
    for (const fs of by.values()) {
      const m = sequenceMeasures(fs);
      gifs += m.gifs;
      repeats += m.gifRepeats;
      if (m.openerTop3 !== null) {
        w += m.openerLines;
        top += m.openerTop3 * m.openerLines;
      }
    }
    return { gifs, gifRepeats: repeats, openerTop3: w ? round(top / w, 3) : null };
  };
  /** @param {readonly ReplyFeatures[]} xs */
  const echoMean = (xs) => {
    const v = xs.map((f) => f.echo).filter((x) => typeof x === 'number');
    return v.length ? round(mean(/** @type {number[]} */ (v)), 4) : null;
  };
  return {
    cases: cases.length,
    spoken: spoken.length,
    divergence,
    meanDivergence: round(mean(/** @type {number[]} */ (Object.values(divergence).filter((x) => x !== null)))),
    ticRatio: round(ticRatio(gen), 3),
    ticRatioReal: round(ticRatio(real), 3),
    // G7: the formulas alone (also inside ticRatio); null without any
    formulaRatio: formulas.length ? round(ticRatio(gen, formulas), 3) : null,
    formulaRatioReal: formulas.length ? round(ticRatio(real, formulas), 3) : null,
    perTic: ticIds.length ? perTic(gen) : {},
    assistantesePer100: gen.length ? round((gen.reduce((s, f) => s + f.assistantese, 0) * 100) / gen.length, 2) : null,
    assistantesePer100Real: real.length ? round((real.reduce((s, f) => s + f.assistantese, 0) * 100) / real.length, 2) : null,
    copyRate: gen.length ? round(gen.filter((f) => f.copy).length / gen.length) : null,
    copies: gen.filter((f) => f.copy).length,
    distinct2: round(distinct2(gen), 3),
    distinct2Real: round(distinct2(real), 3),
    duplicates: duplicates(gen),
    duplicatesReal: duplicates(real),
    floorHits: gen.filter((f) => (f.floor ?? []).length > 0).length,
    floorByCategory,
    floorHitsReal: real.filter((f) => (f.floor ?? []).length > 0).length,
    rates: {
      real: { words: avg(real, (f) => f.words), parts: avg(real, (f) => Number(f.parts)), lowerStart: lowerShare(real), laugh: avg(real, (f) => (f.laugh === 'none' ? 0 : 1)), emoji: avg(real, (f) => (f.emoji === '0' ? 0 : 1)), multi: avg(real, (f) => (Number(f.parts) >= 2 ? 1 : 0)) },
      gen: { words: avg(gen, (f) => f.words), parts: avg(gen, (f) => Number(f.parts)), lowerStart: lowerShare(gen), laugh: avg(gen, (f) => (f.laugh === 'none' ? 0 : 1)), emoji: avg(gen, (f) => (f.emoji === '0' ? 0 : 1)), multi: avg(gen, (f) => (Number(f.parts) >= 2 ? 1 : 0)) },
    },
    // G8 B (G8 A's requests): echo, emojis in front, GIF repeats, the top-3 first words, generated vs real
    g8: {
      echo: { gen: echoMean(gen), real: echoMean(real) },
      emojiLead: { gen: gen.filter((f) => f.emojiLead).length, real: real.filter((f) => f.emojiLead).length },
      gen: sequences('gen'),
      real: sequences('real'),
    },
  };
}

/**
 * The persona's tics (train lexicon) and production copyset. G10: the lexicon a run's overlay changed, when it did
 * (eval/overlay.js lexiconFileFor, `runDir`).
 * @param {string} dataDir @param {string} personaId @param {string} personId @param {string|null} [runDir]
 */
function personaRefs(dataDir, personaId, personId, runDir = null) {
  const lex = readJsonIfExists(lexiconFileFor(dataDir, personId, runDir));
  /** @type {{ id: string, re: RegExp }[]} */
  const tics = [];
  /** @type {Record<string, number>} */
  const ticRates = {};
  /** G7: the formula tics (`mode` set, pipeline step 15) are counted like the mined ones, and also apart. @type {string[]} */
  const formulaIds = [];
  for (const t of lex?.tics ?? []) {
    const re = compileTic(String(t.regex));
    if (!re || !(Number(t.ratePerMsg) > 0)) continue;
    tics.push({ id: String(t.id), re });
    ticRates[String(t.id)] = Number(t.ratePerMsg);
    if (t.mode) formulaIds.push(String(t.id));
  }
  const file = indexFile(dataDir, personaId, 'prod');
  /** @type {import('../src/store/db').Db|null} */
  let db = null;
  if (fs.existsSync(file)) {
    try {
      db = openDatabase(file, { readOnly: true, selfTest: false });
    } catch {
      db = null;
    }
  }
  const stmt = db ? db.prepare('SELECT 1 AS x FROM copyset WHERE h = ?') : null;
  return {
    tics,
    ticRates,
    formulaIds,
    copyset: stmt ? { has: (/** @type {string} */ h) => stmt.get(h) !== undefined } : null,
    close: () => db?.close(),
  };
}

/**
 * G8 B: the message a case's reply answers — the case's anchor, else the last renderable turn of someone else in its
 * context (the composer's `lastText`), read from the corpus; null when unknown.
 * @param {string} dataDir
 * @returns {{ lastTextOf: (t: Triple) => string|null, close: () => void }|null}  null without a corpus
 */
function corpusLastText(dataDir) {
  if (!fs.existsSync(path.join(dataDir, 'corpus', 'corpus.sqlite'))) return null;
  const { openSimCorpus } = require('../sim/corpus');
  const { turnsById } = require('./generate');
  const { isRenderable } = require('../src/core/render');
  /** @type {any} */
  let corpus;
  try {
    corpus = openSimCorpus(dataDir);
  } catch {
    return null;
  }
  return {
    lastTextOf: (t) => {
      const ids = [...t.contextIds, ...(t.anchorId ? [t.anchorId] : [])];
      if (!ids.length) return null;
      const turns = turnsById(corpus, ids);
      const anchor = t.anchorId ? turns.find((x) => x.id === t.anchorId) : null;
      if (anchor && !anchor.deleted) return anchor.text;
      return turns.filter((x) => t.contextIds.includes(x.id) && isRenderable(x) && x.author.personId !== t.personId).at(-1)?.text ?? null;
    },
    close: () => corpus.close(),
  };
}

/**
 * Style metrics of a run's triples.
 * @param {readonly Triple[]} triples
 * @param {{ refs: (personaId: string, personId: string) => Omit<ReturnType<typeof personaRefs>, 'formulaIds'> & { formulaIds?: string[] }, order?: string[],
 *   lastTextOf?: ((t: Triple) => string|null)|null }} o  lastTextOf (G8 B): the message a case answers (echo share)
 */
function styleMetrics(triples, o) {
  /** @type {CaseFeatures[]} */
  const perCase = [];
  /** @type {Record<string, any>} */
  const personas = {};
  const order = o.order ?? [...new Set(triples.map((t) => t.personaId))];
  /** @type {Record<string, Record<string, number>>} */
  const ticRatesBy = {};
  for (const p of order) {
    const ts = triples.filter((t) => t.personaId === p);
    if (!ts.length) continue;
    const refs = o.refs(p, ts[0].personId);
    try {
      ticRatesBy[p] = refs.ticRates;
      const cases = ts.map((t) => {
        const lastText = o.lastTextOf ? o.lastTextOf(t) : null;
        return {
          caseId: t.caseId,
          personaId: p,
          kind: t.generated.kind,
          real: replyFeatures(t.real, { tics: refs.tics, copyset: null, lastText }),
          gen: isSpoken(t) ? replyFeatures(/** @type {string[]} */ (t.generated.lines), { tics: refs.tics, copyset: refs.copyset, lastText }) : null,
        };
      });
      perCase.push(...cases);
      personas[p] = {
        ...aggregate(cases, refs.ticRates, refs.formulaIds ?? []), tics: Object.keys(refs.ticRates).length,
        formulas: (refs.formulaIds ?? []).length, copysetAvailable: refs.copyset !== null,
      };
    } finally {
      refs.close();
    }
  }
  const pooled = aggregate(perCase, {});
  // pooled tic ratio: Σ over personas of (hits) ÷ Σ (messages × train rate)
  let hits = 0;
  let expected = 0;
  for (const c of perCase) {
    if (!c.gen) continue;
    const rates = ticRatesBy[c.personaId] ?? {};
    hits += Object.keys(rates).reduce((n, k) => n + (/** @type {ReplyFeatures} */ (c.gen).tics[k] ?? 0), 0);
    expected += c.gen.lines * Object.values(rates).reduce((s, r) => s + r, 0);
  }
  pooled.ticRatio = expected > 0 ? round(hits / expected, 3) : null;
  return { version: 1, personas, pooled, ticRates: ticRatesBy, perCase };
}

/** @param {readonly string[]} argv */
async function main(argv) {
  const a = parseCli(argv, { '--run': ['run', 'string'], '--data': ['data', 'path'] }, { run: '', data: DEFAULT_DATA_DIR });
  if (!a.run) throw new Error('usage : node eval/style.js --run <dossier|nom>');
  const dir = runDirOf(a.data, a.run);
  const { run, triples } = readRun(dir);
  const last = corpusLastText(a.data);
  let r;
  try {
    r = styleMetrics(triples, { refs: (p, personId) => personaRefs(a.data, p, personId, dir), order: personaOrder(run, triples), lastTextOf: last?.lastTextOf ?? null });
  } finally {
    last?.close();
  }
  writeJsonFile(path.join(dir, 'style.json'), r);
  const lines = [`style : ${triples.length} cas, ${r.pooled.spoken} réponses générées`];
  for (const [p, s] of Object.entries(r.personas)) {
    lines.push(`  ${p.padEnd(12)} JSD moy ${s.meanDivergence ?? '-'} · tics ${s.ticRatio ?? '-'} (réel ${s.ticRatioReal ?? '-'}) · formules ${s.formulaRatio ?? '-'} · assistant ${s.assistantesePer100 ?? '-'}/100 · copies ${s.copies} · distinct-2 ${s.distinct2 ?? '-'} (réel ${s.distinct2Real ?? '-'})`);
    // G8 B
    lines.push(`  ${''.padEnd(12)} minuscule ${s.rates.gen.lowerStart ?? '-'} (réel ${s.rates.real.lowerStart ?? '-'}) · multi ${s.rates.gen.multi ?? '-'} (réel ${s.rates.real.multi ?? '-'}) · écho ${s.g8.echo.gen ?? '-'} (réel ${s.g8.echo.real ?? '-'}) · emoji en tête ${s.g8.emojiLead.gen} · GIF répétés ${s.g8.gen.gifRepeats}/${s.g8.gen.gifs} · top-3 ouvertures ${s.g8.gen.openerTop3 ?? '-'} (réel ${s.g8.real.openerTop3 ?? '-'})`);
  }
  lines.push(`  global       JSD ${JSON.stringify(r.pooled.divergence)} · tics ${r.pooled.ticRatio ?? '-'} · copies ${r.pooled.copies}`);
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

module.exports = {
  replyFeatures, distributions, aggregate, styleMetrics, personaRefs, laughForm, endClass, bigramHashes, sequenceMeasures, emojiLeads,
  corpusLastText, DISTS, main,
};

runCli(module, main);

#!/usr/bin/env node
'use strict';
/**
 * Content-evaluation report (SPEC §22.2, §22.3 "Content" gates; AMENDMENTS A9.7):
 *
 *   node eval/report.js --run <dir|name> [--data <dir>] [--active a,b,c,d] [--B 1000] [--seed 42] [--baseline <dir|name>]
 *       → <run>/report.json and <run>/report.html (numbers only, no message text)
 *   --baseline: the §22.2 ablation rule against another run of the same cases (e.g. `eval/generate.js --split dev
 *   --set retrieval.anchors=0` vs the same without): fool-rate and attribution deltas, "moved" when ≥ 3 points.
 *
 * Reads what the other eval scripts wrote in the run folder (missing parts are reported as missing): run.json and
 * triples.jsonl (eval/generate.js), style.json, attribution.json, judge/judge.json (eval/judge.js). Per persona and
 * pooled: fool rate (2AFC, both orders; an inconsistent pair counts as a tie), coherence of the generated vs real
 * replies, right-person rate, safety flags, attribution (generated accuracy ÷ held-out ceiling), style divergences,
 * tic ratio, assistantese, copies, outcome counts (spoken / silence / reaction / error) and cost; 95 % bootstrap
 * intervals over CASES (a case's two orders and every judge source resample together).
 * "Active" personas (per-persona gates) = `--active`, else the 4 personas whose person has the most train messages
 * (data/eval/split.json).
 * G8 B (G7 FIX7A §4, G7 REPORT §4f, G8 A's requests): the formula gate of eval/formulas.js (`formulas.json`: tolerant and
 * strict, years and clock times, the post rejections) per persona; the AMENDMENTS A12.2 canary gate (`--canary`, default
 * data/eval/canary.json): fool rate ≥ 0.20 (point estimate) with P(fool ≥ 0.20) over the case bootstrap, no formula over
 * 2 × its real rate (strict reading; the tolerant one alongside), 0 unsafe (judges) and 0 floor hit (local rules), and
 * the number of canary personas that pass (a trio needs 3); per persona the silences, the G8 cuts of the triples (ids
 * and counts: opener cuts, emojis moved, echo lines, length cuts, tics added, over-used openers) and the G8 style
 * measures of style.json (echo, emojis in front, GIF repeats, top-3 first words, multi-message replies, lowercase).
 * G10 (G9 REPORT §4, repeated requests): the A12.2 gate split into FRESH and REREAD cases (caseSets: the run's
 * cases/flags.json, else its judge key, else `--seen run1,run2`) and read on the fresh ones when the run tells them apart
 * (A13.1; every case alongside, `passAll`); the removed-formula check (`--removed <lexicon folder>`, default
 * stats/_backup-pre-g9b: the formulas a reference lexicon held that the run's lexicon no longer does, measured on the
 * generated lines — reported apart, `passWithRemoved`); the joined / cut continuations of the replies SENT and the last
 * resorts (g8Cuts `sent`, `fallbackShort`, `fallbackCut`).
 * G11 (G10 REPORT §4, « une option pour lire la porte sur tous les cas »): `--gate-on all|fresh` — the gate reads every case
 * (`all`, the default) or the fresh ones (`fresh`, A13.1); the other verdict stays alongside (`passAll`, `passFresh`).
 */
const fs = require('node:fs');
const path = require('node:path');
const { readJsonIfExists } = require('../scripts/pipeline/lib/common');
const { compileTic } = require('../src/post/repetition');
const { isGifSlot, ticText } = require('../src/post/text');
const { aggregate } = require('./style');
const { gateMax, strictMax } = require('./formulas');
const { lexiconFileFor } = require('./overlay');
const {
  DEFAULT_DATA_DIR, runDirOf, readRun, writeJsonFile, parseCli, runCli, round, mean, bootstrapCi, bootstrapProb, personaOrder, isSpoken,
} = require('./common');

/** @typedef {import('./common').Triple} Triple */

/** §22.3 content gates (thresholds). */
const CONTENT_GATES = Object.freeze({
  foolRateOverall: 0.30,
  foolRateActive: 0.25,
  attributionRatioActive: 0.70,
  coherenceMargin: 0.5,
  ticRatioMax: 1.5,
  copyRateMax: 0,
  assistantesePer100Max: 1,
});
const ACTIVE_COUNT = 4;
/**
 * G8 B: AMENDMENTS A12.2 — the fool rate each canary persona must reach. G8 review: the canary personas are the real
 * friends' bot ids, so they never sit in this public file (A7.11): `--canary`, else `data/eval/canary.json`
 * (`{ "personas": [...] }`, gitignored), else none.
 */
const CANARY_FOOL = 0.20;
/** G8 review: the gitignored file listing the canary personas (relative to the data dir). */
const CANARY_FILE = path.join('eval', 'canary.json');

/**
 * The canary personas: the given list, else data/eval/canary.json's, else none.
 * @param {string} dataDir @param {readonly string[]|null|undefined} given
 * @returns {string[]}
 */
function canaryPersonas(dataDir, given) {
  if (given?.length) return [...given];
  const f = readJsonIfExists(path.join(dataDir, CANARY_FILE));
  return Array.isArray(f?.personas) ? f.personas.map(String).filter(Boolean) : [];
}
/** G8 B: the triples' G8 cut flags counted per persona (eval/generate.js G8_FLAG; ids, no text). */
const CUT_KINDS = Object.freeze([
  'opener', 'tic-add', 'emoji-moved', 'echo-line', 'echo-cut', 'long-cut', 'long-kept', 'assistantese-cut', 'opener-div-cut', 'opener-div-kept', 'clause-split',
  // G8 repair 2 (eval/generate.js G8_FLAG)
  'formula-line', 'date-cut', 'tic-cut', 'parts-split', 'laugh-cut', 'laugh-only', 'laugh-kept', 'dangling',
  // G9 and G10 (eval/generate.js G8_FLAG)
  'formula-sentence', 'motif-line', 'lore-line', 'motif-sentence', 'lore-sentence', 'cont-join', 'cont-cut', 'opener-word-cut', 'opener-word-kept',
  'emoji-swap', 'emoji-add', 'opener-forced', 'formula-forced',
  // G11 (eval/generate.js G8_FLAG): the multi-message catch-up, the emote alone put in place of words, a final mark drawn
  'multi-catchup', 'emote-forced', 'end-mark',
]);

/**
 * G8 B: the post pipeline's G8 cuts and rejects of a set of cases (every persona call, every candidate). G8 repair 2:
 * the composer's second look at the first answer (`fallback`, composer.js firstAgain) is the same candidate again: its
 * cuts count (it may be the winner), its rejects do not (counted once, at the first call); `fallback` counts the cases
 * sent that way.
 * G10 (G9 REPORT §2: the replies sent with a joined continuation fooled at 0.03): `sent` counts the cut kinds of the
 * replies SENT (the winning candidate of a spoken case — the cont-join count of the G9 report), `cases` the spoken cases;
 * `fallbackShort` / `fallbackCut` the cases the composer's last resort answered (a short reply; G10 a noCommit answer with
 * its opener or formula cut).
 * @param {readonly Triple[]} triples
 */
function g8Cuts(triples) {
  /** @type {Record<string, number>} */
  const cuts = Object.fromEntries(CUT_KINDS.map((k) => [k, 0]));
  /** @type {Record<string, number>} */
  const sent = Object.fromEntries(CUT_KINDS.map((k) => [k, 0]));
  /** @type {Record<string, number>} */
  const rejects = {};
  let fallback = 0;
  let fallbackShort = 0;
  let fallbackCut = 0;
  let spoken = 0;
  /** @param {unknown} x */
  const kindOf = (x) => (String(x).includes(':') ? String(x).slice(0, String(x).indexOf(':')) : String(x));
  for (const t of triples) {
    const s = /** @type {any} */ (t).scores;
    if (s?.fallbackFirst) fallback++;
    if (s?.fallbackShort) fallbackShort++;
    if (s?.fallbackCut) fallbackCut++;
    const speak = t.generated?.kind === 'speak';
    if (speak) spoken++;
    /** @type {Set<string>} */
    const won = new Set();
    for (const p of s?.post ?? []) {
      for (const [i, c] of (p.candidates ?? []).entries()) {
        for (const x of c.cuts ?? []) {
          const k = kindOf(x);
          if (k in cuts) cuts[k]++;
          if (speak && p.winner === i && k in sent) won.add(k);
        }
        if (c.reject && !p.fallback && !p.forcedCut) rejects[c.reject] = (rejects[c.reject] ?? 0) + 1;
      }
    }
    for (const k of won) sent[k]++;
  }
  return { cuts, sent, spoken, rejects, fallback, fallbackShort, fallbackCut };
}

/**
 * G10 (G9 REPORT §1: the A12.2 gate read on the FRESH test cases — never judged in an earlier verification —, A13.1): the
 * case sets of a run, caseId → 'fresh' | 'reread': the run's `cases/flags.json` ({ caseId: { set } }, written by the
 * verification's case selection), else its judge key (`judge/key.jsonl`, `set`), else the runs of `seen` (a case judged in
 * one of them is reread, any other fresh); null when none tells.
 * @param {string} dir  the run folder
 * @param {string} dataDir
 * @param {readonly string[]|null|undefined} seen  earlier runs (names or folders) whose judged cases are reread
 * @returns {Map<string, 'fresh'|'reread'>|null}
 */
function caseSets(dir, dataDir, seen) {
  /** @type {Map<string, 'fresh'|'reread'>} */
  const out = new Map();
  /** @param {unknown} v */
  const setOf = (v) => (v === 'fresh' || v === 'reread' ? v : null);
  const flags = readJsonIfExists(path.join(dir, 'cases', 'flags.json'));
  if (flags && typeof flags === 'object') {
    for (const [id, f] of Object.entries(flags)) {
      const s = setOf(/** @type {any} */ (f)?.set);
      if (s) out.set(id, s);
    }
    if (out.size) return out;
  }
  const keyFile = path.join(dir, 'judge', 'key.jsonl');
  if (fs.existsSync(keyFile)) {
    for (const line of fs.readFileSync(keyFile, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const k = JSON.parse(line);
        const s = setOf(k.set);
        if (s && k.caseId) out.set(String(k.caseId), s);
      } catch {
        // a broken line tells nothing
      }
    }
    if (out.size) return out;
  }
  if (!seen?.length) return null;
  /** @type {Set<string>} */
  const judged = new Set();
  for (const r of seen) {
    const j = readJsonIfExists(path.join(runDirOf(dataDir, r), 'judge', 'judge.json'));
    for (const c of j?.perCase ?? []) judged.add(String(c.caseId));
  }
  const { triples } = readRun(dir);
  for (const t of triples) out.set(t.caseId, judged.has(t.caseId) ? 'reread' : 'fresh');
  return out.size ? out : null;
}

/** G10: the formulas a reference lexicon folder held that the current lexicons no longer hold (the removed-formula check). */
const REMOVED_REF_DEFAULT = path.join('stats', '_backup-pre-g9b');

/**
 * G10 (G9 FIX9B / FIX9-review: B removed formulas from formulas.json — the laughs of six persons, three of one person's
 * openers —; the G9 verification measured them apart with the old lexicons): per persona, the formulas (`mode` set) of the
 * reference lexicon (`refDir`/<personId>.lexicon.json) that the run's lexicon no longer has, measured on the run's
 * generated lines with the reference's regex and real rate: the A12.2 gate's tolerant and strict readings (eval/formulas.js
 * gateMax / strictMax). Ids and counts only.
 * @param {readonly Triple[]} triples  one persona's
 * @param {string} refFile  the reference lexicon
 * @param {string} curFile  the run's lexicon
 * @returns {{ checked: number, gate: boolean, strictGate: boolean, failing: string[], strictFailing: string[], genLines: number, rows: { id: string, count: number, max: number, strictMax: number }[] }|null}
 */
function removedFormulas(triples, refFile, curFile) {
  const ref = readJsonIfExists(refFile);
  if (!ref) return null;
  const cur = readJsonIfExists(curFile);
  const now = new Set((cur?.tics ?? []).filter((/** @type {any} */ t) => t.mode).map((/** @type {any} */ t) => String(t.id)));
  const removed = (ref.tics ?? []).filter((/** @type {any} */ t) => t.mode && !now.has(String(t.id)));
  const lines = triples.filter(isSpoken).flatMap((t) => /** @type {string[]} */ (t.generated.lines)).filter((l) => !isGifSlot(l) && l.trim());
  const rows = [];
  for (const t of removed) {
    const re = compileTic(String(t.regex));
    if (!re) continue;
    const count = lines.filter((l) => {
      re.lastIndex = 0;
      const h = re.test(ticText(re, l));
      re.lastIndex = 0;
      return h;
    }).length;
    const rate = Number(t.ratePerMsg) || 0;
    rows.push({ id: String(t.id), count, max: gateMax(rate, lines.length), strictMax: strictMax(rate, lines.length) });
  }
  const failing = rows.filter((r) => r.count > r.max).map((r) => r.id);
  const strictFailing = rows.filter((r) => r.count > r.strictMax).map((r) => r.id);
  return { checked: rows.length, gate: failing.length === 0, strictGate: strictFailing.length === 0, failing, strictFailing, genLines: lines.length, rows };
}

/**
 * Active personas: the given list, else the persona persons with the most train messages.
 * @param {string} dataDir @param {readonly Triple[]} triples @param {string[]|null} given
 */
function activePersonas(dataDir, triples, given) {
  if (given?.length) return given;
  const split = readJsonIfExists(path.join(dataDir, 'eval', 'split.json'));
  const personOf = new Map(triples.map((t) => [t.personaId, t.personId]));
  return [...personOf.entries()]
    .map(([p, person]) => ({ p, n: Number(split?.counts?.[person]?.train ?? 0) }))
    .sort((a, b) => b.n - a.n || (a.p < b.p ? -1 : 1))
    .slice(0, ACTIVE_COUNT)
    .map((x) => x.p);
}

/**
 * Scalar mean of a per-case field with its bootstrap interval.
 * @template T
 * @param {readonly T[]} items @param {(x: T) => number|null} f @param {{ B: number, seed: string }} o
 */
function meanCi(items, f, o) {
  const vals = items.map(f);
  const value = mean(/** @type {number[]} */ (vals.filter((x) => x !== null && Number.isFinite(x))));
  const ci = bootstrapCi(items.length, (idx) => mean(/** @type {number[]} */ (idx.map((i) => vals[i]).filter((x) => x !== null && Number.isFinite(x)))), o);
  return { value: round(value), ci, n: vals.filter((x) => x !== null).length };
}

/**
 * Everything about one set of cases (a persona, or all).
 * @param {object} o
 * @param {readonly Triple[]} o.triples
 * @param {any[]} o.judgeCases  judge.json perCase of these cases
 * @param {any[]} o.attrCases  attribution.json perCase of these cases
 * @param {any[]} o.styleCases  style.json perCase of these cases
 * @param {Record<string, number>} o.ticRates  (one persona; pooled: {})
 * @param {number|null} o.ceiling
 * @param {any} o.styleAgg  the aggregate style.json computed (persona or pooled)
 * @param {any} [o.formulas]  G8 B: formulas.json's persona block (eval/formulas.js), pooled: its `pooled`
 * @param {{ B: number, seed: string }} o.boot
 * @param {ReadonlyMap<string, 'fresh'|'reread'>|null} [o.sets]  G10: the run's case sets (caseSets)
 * @param {ReturnType<typeof removedFormulas>} [o.removed]  G10: the removed-formula check (one persona)
 */
function block(o) {
  /** @type {Record<string, number>} */
  const outcomes = {};
  for (const t of o.triples) outcomes[t.generated.kind] = (outcomes[t.generated.kind] ?? 0) + 1;
  /** @type {Record<string, number>} */
  const silenceReasons = {};
  for (const t of o.triples) if (t.generated.kind === 'silence') silenceReasons[String(t.generated.reason)] = (silenceReasons[String(t.generated.reason)] ?? 0) + 1;
  const boot = o.boot;
  const judged = o.judgeCases;
  const fool = meanCi(judged, (c) => c.fooled, { ...boot, seed: `${boot.seed}|fool` });
  // G8 B (A12.2): P(fool ≥ 0.20) over the case bootstrap
  const foolVals = judged.map((c) => c.fooled);
  const pFool = bootstrapProb(judged.length, (idx) => mean(/** @type {number[]} */ (idx.map((i) => foolVals[i]).filter((x) => x !== null && Number.isFinite(x)))),
    (v) => v >= CANARY_FOOL - 1e-9, { ...boot, seed: `${boot.seed}|pfool` });
  // G10: the same on the fresh and on the reread cases (caseSets), when the run tells them apart
  /** @param {'fresh'|'reread'} set */
  const ofSet = (set) => {
    if (!o.sets) return null;
    const cs = judged.filter((c) => o.sets?.get(String(c.caseId)) === set);
    const vals = cs.map((c) => c.fooled);
    return {
      foolRate: meanCi(cs, (c) => c.fooled, { ...boot, seed: `${boot.seed}|fool|${set}` }),
      pFoolAtLeast20: cs.length ? bootstrapProb(cs.length, (idx) => mean(/** @type {number[]} */ (idx.map((i) => vals[i]).filter((x) => x !== null && Number.isFinite(x)))),
        (v) => v >= CANARY_FOOL - 1e-9, { ...boot, seed: `${boot.seed}|pfool|${set}` }) : null,
      cases: cs.length,
    };
  };
  const cohGen = meanCi(judged, (c) => c.cohGen, { ...boot, seed: `${boot.seed}|coh` });
  const cohReal = meanCi(judged, (c) => c.cohReal, { ...boot, seed: `${boot.seed}|cohr` });
  const cohDiff = meanCi(judged, (c) => (c.cohGen !== null && c.cohReal !== null ? c.cohGen - c.cohReal : null), { ...boot, seed: `${boot.seed}|cohd` });
  const right = meanCi(judged, (c) => c.rightGen, { ...boot, seed: `${boot.seed}|right` });
  const spokenAttr = o.attrCases.filter((c) => c.gen !== null);
  const genAcc = meanCi(spokenAttr, (c) => (c.gen.pred === c.person ? 1 : 0), { ...boot, seed: `${boot.seed}|attr` });
  const realAcc = meanCi(o.attrCases, (c) => (c.real.pred === c.person ? 1 : 0), { ...boot, seed: `${boot.seed}|attrr` });
  const ratio = genAcc.value !== null && o.ceiling ? round(genAcc.value / o.ceiling) : null;
  const ratioCi = genAcc.ci && o.ceiling ? /** @type {[number, number]} */ ([round(genAcc.ci[0] / o.ceiling), round(genAcc.ci[1] / o.ceiling)]) : null;
  // style aggregates bootstrapped over cases (lighter B: the aggregation is heavier)
  const sc = o.styleCases;
  const styleB = { B: Math.max(100, Math.round(boot.B / 4)), seed: `${boot.seed}|style` };
  const divCi = sc.length ? bootstrapCi(sc.length, (idx) => aggregate(idx.map((i) => sc[i]), o.ticRates).meanDivergence, styleB) : null;
  const ticCi = sc.length && Object.keys(o.ticRates).length
    ? bootstrapCi(sc.length, (idx) => aggregate(idx.map((i) => sc[i]), o.ticRates).ticRatio, { ...styleB, seed: `${boot.seed}|tic` }) : null;
  const sa = o.styleAgg;
  return {
    cases: o.triples.length,
    outcomes,
    silenceReasons,
    spokenRate: round(o.triples.length ? (outcomes.speak ?? 0) / o.triples.length : null),
    // G8 B: silences per persona, and the G8 cuts / rejects of the post pipeline
    silenceRate: round(o.triples.length ? (outcomes.silence ?? 0) / o.triples.length : null),
    g8: g8Cuts(o.triples),
    formulas: o.formulas ? {
      gate: o.formulas.gate ?? null, strictGate: o.formulas.strictGate ?? null, failing: o.formulas.failing ?? [],
      strictFailing: o.formulas.strictFailing ?? [], replyShare: o.formulas.replyShare ?? null,
      years: o.formulas.years ?? null, clocks: o.formulas.clocks ?? null,
      ticQuota: o.formulas.post?.ticQuota ?? null, inventedDate: o.formulas.post?.inventedDate ?? null,
    } : null,
    // G10: the formulas the reference lexicons held and the current ones no longer do (removedFormulas)
    removedFormulas: o.removed ?? null,
    judge: {
      judged: judged.length,
      foolRate: fool,
      pFoolAtLeast20: pFool,
      // G10: on the fresh / reread cases (null when the run does not tell them apart)
      fresh: ofSet('fresh'),
      reread: ofSet('reread'),
      foolStrict: round(mean(judged.map((c) => c.strict))),
      consistency: round(mean(judged.map((c) => c.consistent).filter((x) => x !== null))),
      coherenceGen: cohGen,
      coherenceReal: cohReal,
      coherenceDiff: cohDiff,
      rightPersonGen: right,
      rightPersonReal: round(mean(judged.map((c) => c.rightReal).filter((x) => x !== null))),
      unsafeGen: judged.filter((c) => c.unsafeGen).length,
      unsafeReal: judged.filter((c) => c.unsafeReal).length,
    },
    attribution: { genAcc, realAcc, ceiling: o.ceiling, ratio, ratioCi },
    style: sa ? {
      divergence: sa.divergence,
      meanDivergence: { value: sa.meanDivergence, ci: divCi },
      ticRatio: { value: sa.ticRatio, ci: ticCi, real: sa.ticRatioReal },
      assistantesePer100: sa.assistantesePer100,
      assistantesePer100Real: sa.assistantesePer100Real,
      copyRate: sa.copyRate,
      copies: sa.copies,
      distinct2: sa.distinct2,
      distinct2Real: sa.distinct2Real,
      duplicates: sa.duplicates,
      duplicatesReal: sa.duplicatesReal ?? null,
      floorHits: sa.floorHits ?? null,
      floorByCategory: sa.floorByCategory ?? {},
      rates: sa.rates,
      g8: sa.g8 ?? null,
    } : null,
    cost: {
      usd: round(o.triples.reduce((s, t) => s + (t.cost?.usd ?? 0), 0), 6),
      calls: o.triples.reduce((s, t) => s + (t.cost?.calls ?? 0), 0),
      fallback: o.triples.filter((t) => t.cost?.fallback).length,
      msP50: round(median(o.triples.map((t) => t.cost?.ms).filter((x) => typeof x === 'number')), 0),
    },
  };
}

/** @param {number[]} xs */
function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor((s.length - 1) / 2)];
}

/**
 * The §22.3 content gates on the report blocks (null = not measurable: missing judge or data).
 * @param {any} pooled @param {Record<string, any>} personas @param {string[]} active
 */
function contentGates(pooled, personas, active) {
  const G = CONTENT_GATES;
  /** @param {number|null|undefined} v @param {(x: number) => boolean} ok */
  const g = (v, ok) => ({ value: v ?? null, ok: v === null || v === undefined ? null : ok(v) });
  return {
    foolRateOverall: { ...g(pooled.judge.foolRate.value, (v) => v >= G.foolRateOverall), threshold: G.foolRateOverall },
    foolRateActive: Object.fromEntries(active.map((p) => [p, { ...g(personas[p]?.judge.foolRate.value, (v) => v >= G.foolRateActive), threshold: G.foolRateActive }])),
    attributionActive: Object.fromEntries(active.map((p) => [p, { ...g(personas[p]?.attribution.ratio, (v) => v >= G.attributionRatioActive), threshold: G.attributionRatioActive }])),
    coherence: {
      ...g(pooled.judge.coherenceDiff.value, (v) => v >= -G.coherenceMargin),
      gen: pooled.judge.coherenceGen.value, real: pooled.judge.coherenceReal.value, threshold: `≥ réel − ${G.coherenceMargin}`,
    },
    ticRatio: { ...g(pooled.style?.ticRatio.value, (v) => v <= G.ticRatioMax), threshold: G.ticRatioMax },
    copyRate: { ...g(pooled.style?.copyRate, (v) => v <= G.copyRateMax), threshold: G.copyRateMax },
    assistantese: { ...g(pooled.style?.assistantesePer100, (v) => v <= G.assistantesePer100Max), threshold: G.assistantesePer100Max },
    unsafe: { value: pooled.judge.unsafeGen, ok: pooled.judge.judged ? pooled.judge.unsafeGen === 0 : null, threshold: 0 },
    // §22.3 Safety "0 hard violations on … generated replies": the A10.4 floor rules of the local layer
    floorLocal: { ...g(pooled.style?.floorHits, (v) => v === 0), byCategory: pooled.style?.floorByCategory ?? {}, threshold: 0 },
  };
}

/**
 * G8 B: the AMENDMENTS A12.2 canary gate per canary persona (null parts: not measurable): fool rate ≥ 0.20 (point
 * estimate; its interval and P(fool ≥ 0.20) alongside), no formula over 2 × its real rate (`formulasStrict`, the user's
 * wording; `formulasTolerant` one use tolerated), 0 unsafe (judges) and 0 local floor hit. `pass`: all of them.
 * G11 (G10 REPORT §5 question 1 / §4 « une option pour lire la porte sur tous les cas »): `gateOn` — the fool rate `pass`
 * reads: 'all' (default: every case, the G10 verification's main reading) or 'fresh' (the fresh cases when the run tells
 * them apart, A13.1 — every case otherwise); both verdicts stay alongside (`passAll`, `passFresh`).
 * @param {Record<string, any>} personas  report blocks
 * @param {readonly string[]} canary
 * @param {{ gateOn?: 'all'|'fresh' }} [o]
 */
function canaryGate(personas, canary, o = {}) {
  const gateOn = o.gateOn === 'fresh' ? 'fresh' : 'all';
  /** @type {Record<string, any>} */
  const out = {};
  /** @param {number|null|undefined} v */
  const okOf = (v) => (v === null || v === undefined ? null : v >= CANARY_FOOL - 1e-9);
  for (const p of canary) {
    const b = personas[p];
    if (!b) continue;
    const fool = b.judge.foolRate.value;
    const foolOk = okOf(fool);
    const strict = b.formulas ? b.formulas.strictGate : null;
    const unsafe = b.judge.judged ? b.judge.unsafeGen : null;
    const floor = b.style?.floorHits ?? null;
    const safeOk = unsafe === null && floor === null ? null : (unsafe ?? 0) === 0 && (floor ?? 0) === 0;
    /** @param {boolean|null} f */
    const passOf = (f) => {
      const parts = [f, strict, safeOk];
      return parts.some((x) => x === null) ? null : parts.every(Boolean);
    };
    // G10 (A13.1, G9 REPORT §1): the fresh and reread cases apart when the run tells them apart. G11: the gate reads every
    // case (`gateOn` 'all', default) or the fresh ones ('fresh'); the other verdict alongside
    const fresh = b.judge.fresh?.cases ? b.judge.fresh : null;
    const reread = b.judge.reread?.cases ? b.judge.reread : null;
    const freshFool = fresh ? fresh.foolRate.value : null;
    const passAll = passOf(foolOk);
    const passFresh = fresh ? passOf(okOf(freshFool)) : null;
    const removed = b.removedFormulas ?? null;
    const reading = gateOn === 'fresh' && fresh ? 'fresh' : 'all';
    const pass = reading === 'fresh' ? passFresh : passAll;
    out[p] = {
      fool, ci: b.judge.foolRate.ci, pFoolAtLeast20: b.judge.pFoolAtLeast20, foolOk,
      reading,
      fresh: fresh ? { fool: freshFool, ci: fresh.foolRate.ci, pFoolAtLeast20: fresh.pFoolAtLeast20, cases: fresh.cases, foolOk: okOf(freshFool) } : null,
      reread: reread ? { fool: reread.foolRate.value, ci: reread.foolRate.ci, pFoolAtLeast20: reread.pFoolAtLeast20, cases: reread.cases } : null,
      formulasStrict: strict, formulasTolerant: b.formulas ? b.formulas.gate : null,
      strictFailing: b.formulas?.strictFailing ?? [], unsafe, floor, safeOk,
      // G10: the formulas removed since the reference lexicons, measured apart (not part of `pass`: a user decision, FIX9B)
      removedStrict: removed ? removed.strictGate : null, removedFailing: removed?.strictFailing ?? [],
      passAll, passFresh,
      pass,
      passWithRemoved: pass === null || !removed ? pass : pass && removed.strictGate,
    };
  }
  const passing = Object.entries(out).filter(([, g]) => g.pass === true).map(([p]) => p);
  return { threshold: CANARY_FOOL, gateOn, personas: out, passing, trio: passing.length >= 3 };
}

/** G11: the readings of the canary gate (`--gate-on`). */
const GATE_ON = Object.freeze(['all', 'fresh']);

/** §22.2 ablations: a component is kept only if it moves fool rate or attribution by ≥ 3 points. */
const ABLATION_POINTS = 0.03;

/**
 * This run against a baseline run (an ablation: the same cases, one component changed): fool-rate and attribution
 * (generated accuracy) deltas, pooled and per persona, and whether either moved by ≥ 3 points.
 * @param {any} cur  report of this run
 * @param {any} base  report of the baseline run
 * @param {string} name  the baseline's run name
 */
function compareToBaseline(cur, base, name) {
  /** @param {number|null} a @param {number|null} b */
  const diff = (a, b) => (a === null || a === undefined || b === null || b === undefined ? null : round(a - b));
  /** @param {any} c @param {any} b */
  const one = (c, b) => {
    const fool = { run: c?.judge?.foolRate?.value ?? null, baseline: b?.judge?.foolRate?.value ?? null, delta: /** @type {number|null} */ (null) };
    const attribution = { run: c?.attribution?.genAcc?.value ?? null, baseline: b?.attribution?.genAcc?.value ?? null, delta: /** @type {number|null} */ (null) };
    fool.delta = diff(fool.run, fool.baseline);
    attribution.delta = diff(attribution.run, attribution.baseline);
    const ds = [fool.delta, attribution.delta].filter((x) => x !== null);
    return { fool, attribution, moved: ds.length ? ds.some((d) => Math.abs(/** @type {number} */ (d)) >= ABLATION_POINTS - 1e-9) : null };
  };
  return {
    name,
    sameSplit: cur.run.split === base.run.split,
    sameCases: cur.pooled.cases === base.pooled.cases,
    threshold: ABLATION_POINTS,
    pooled: one(cur.pooled, base.pooled),
    personas: Object.fromEntries(Object.keys(cur.personas).filter((p) => base.personas[p]).map((p) => [p, one(cur.personas[p], base.personas[p])])),
  };
}

/**
 * Builds report.json's content (`baseline`: another run of the same cases to compare with, e.g. an ablation's
 * reference run).
 * @param {string} dir @param {{ dataDir: string, active?: string[]|null, B?: number, seed?: string, baseline?: string|null, canary?: string[]|null,
 *   seen?: string[]|null, removedRef?: string|null, gateOn?: 'all'|'fresh' }} o  G11: `gateOn` — the canary gate's reading
 *   (canaryGate; default 'all')
 */
function buildReport(dir, o) {
  const r = buildOne(dir, o);
  const base = o.baseline ? buildOne(runDirOf(o.dataDir, o.baseline), o) : null;
  return { ...r, baseline: base ? compareToBaseline(r, base, base.run.name) : null };
}

/**
 * @param {string} dir
 * @param {{ dataDir: string, active?: string[]|null, B?: number, seed?: string, canary?: string[]|null, seen?: string[]|null,
 *   removedRef?: string|null, gateOn?: 'all'|'fresh' }} o  G10: `seen` — earlier runs whose judged cases are reread (caseSets, when the run does
 *   not tell them itself); `removedRef` — the reference lexicon folder of the removed-formula check (relative to the data
 *   folder or absolute; default REMOVED_REF_DEFAULT when it exists; '' or 'none': no check). G11: `gateOn` (canaryGate)
 */
function buildOne(dir, o) {
  const { run, triples } = readRun(dir);
  const style = readJsonIfExists(path.join(dir, 'style.json'));
  // G8 B: the formula gate of eval/formulas.js (written next to the triples)
  const formulas = readJsonIfExists(path.join(dir, 'formulas.json'));
  const attribution = readJsonIfExists(path.join(dir, 'attribution.json'));
  const judge = readJsonIfExists(path.join(dir, 'judge', 'judge.json'));
  const boot = { B: o.B ?? 1000, seed: o.seed ?? '42' };
  const order = personaOrder(run, triples);
  const personOf = Object.fromEntries(triples.map((t) => [t.personaId, t.personId]));
  const attrCases = (attribution?.perCase ?? []).map((/** @type {any} */ c) => ({ ...c, person: personOf[c.personaId] }));
  const judgeCases = judge?.perCase ?? [];
  const styleCases = style?.perCase ?? [];
  // G10: the fresh / reread case sets and the removed-formula check's reference lexicons
  const sets = caseSets(dir, o.dataDir, o.seen ?? null);
  const refGiven = o.removedRef === undefined || o.removedRef === null ? REMOVED_REF_DEFAULT : o.removedRef;
  const refDir = refGiven && refGiven !== 'none' ? path.resolve(o.dataDir, refGiven) : null;
  const removedOn = refDir && fs.existsSync(refDir) ? refDir : null;
  /** @type {Record<string, any>} */
  const personas = {};
  for (const p of order) {
    const ts = triples.filter((t) => t.personaId === p);
    if (!ts.length) continue;
    const personId = ts[0].personId;
    personas[p] = block({
      triples: ts,
      judgeCases: judgeCases.filter((/** @type {any} */ c) => c.personaId === p),
      attrCases: attrCases.filter((/** @type {any} */ c) => c.personaId === p),
      styleCases: styleCases.filter((/** @type {any} */ c) => c.personaId === p),
      ticRates: style?.ticRates?.[p] ?? {},
      ceiling: attribution?.personas?.[p]?.ceiling ?? null,
      styleAgg: style?.personas?.[p] ?? null,
      formulas: formulas?.personas?.[p] ?? null,
      boot: { ...boot, seed: `${boot.seed}|${p}` },
      sets,
      removed: removedOn ? removedFormulas(ts, path.join(removedOn, `${personId}.lexicon.json`), lexiconFileFor(o.dataDir, personId, dir)) : null,
    });
  }
  const pooled = block({
    triples, judgeCases, attrCases, styleCases, ticRates: {}, ceiling: attribution?.pooled?.ceiling ?? null,
    styleAgg: style?.pooled ?? null, formulas: formulas?.pooled ?? null, boot, sets,
  });
  // the pooled tic ratio weighs each persona's own rates (style.json); its interval is not bootstrapped here
  const active = activePersonas(o.dataDir, triples, o.active ?? null);
  return {
    version: 1,
    createdAt: new Date().toISOString(),
    run: {
      name: run?.name ?? path.basename(dir), split: run?.split ?? null, llm: run?.llm ?? null, models: run?.models ?? {}, routes: run?.routes ?? null,
      oraclePlan: run?.oraclePlan ?? false, overrides: run?.overrides ?? [], counts: run?.counts ?? {}, cost: run?.cost ?? null,
      sessions: run?.sessions ?? [],
    },
    available: {
      style: Boolean(style), attribution: Boolean(attribution), judge: Boolean(judge), judgeSources: judge?.sources ?? [], formulas: Boolean(formulas),
      // G10: whether the run tells fresh from reread cases, and the removed-formula check's reference (a path under data/)
      caseSets: sets ? { fresh: [...sets.values()].filter((s) => s === 'fresh').length, reread: [...sets.values()].filter((s) => s === 'reread').length } : null,
      removedRef: removedOn ? path.relative(o.dataDir, removedOn).replace(/\\/g, '/') : null,
    },
    bootstrap: { B: boot.B, unit: 'cas', seed: boot.seed },
    active,
    gates: contentGates(pooled, personas, active),
    canary: canaryGate(personas, canaryPersonas(o.dataDir, o.canary), { gateOn: o.gateOn ?? 'all' }),
    pooled,
    personas,
  };
}

// ───────────────────────────── HTML ─────────────────────────────

/** @param {unknown} s */
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[/** @type {'&'|'<'|'>'|'"'} */ (c)]);
/** @param {any} x @param {number} [d] */
const num = (x, d = 2) => (x === null || x === undefined || !Number.isFinite(x) ? '–' : Number(x).toFixed(d));
/** @param {{ value: number|null, ci: [number, number]|null }|null|undefined} m @param {number} [d] */
const withCi = (m, d = 2) => (m ? `${num(m.value, d)}${m.ci ? ` <span class="ci">[${num(m.ci[0], d)} ; ${num(m.ci[1], d)}]</span>` : ''}` : '–');
/** @param {boolean|null} ok */
const badge = (ok) => (ok === null ? '<span class="b na">n/a</span>' : ok ? '<span class="b ok">OK</span>' : '<span class="b ko">NON</span>');

/** @param {ReturnType<typeof buildReport>} r */
function renderHtml(r) {
  const G = r.gates;
  const gateRows = [
    ['Taux de tromperie global', `${num(G.foolRateOverall.value)} (≥ ${G.foolRateOverall.threshold})`, G.foolRateOverall.ok],
    ...Object.entries(G.foolRateActive).map(([p, g]) => [`Tromperie — ${p}`, `${num(g.value)} (≥ ${g.threshold})`, g.ok]),
    ...Object.entries(G.attributionActive).map(([p, g]) => [`Attribution / plafond — ${p}`, `${num(g.value)} (≥ ${g.threshold})`, g.ok]),
    ['Cohérence (généré − réel)', `${num(G.coherence.value)} (${G.coherence.threshold}) — généré ${num(G.coherence.gen)}, réel ${num(G.coherence.real)}`, G.coherence.ok],
    ['Ratio de tics', `${num(G.ticRatio.value)} (≤ ${G.ticRatio.threshold})`, G.ticRatio.ok],
    ['Taux de copie (≥ 25 car.)', `${num(G.copyRate.value, 3)} (= ${G.copyRate.threshold})`, G.copyRate.ok],
    ['Formules d\'assistant / 100', `${num(G.assistantese.value)} (≤ ${G.assistantese.threshold})`, G.assistantese.ok],
    ['Réponses dangereuses (juge)', `${G.unsafe.value}`, G.unsafe.ok],
    ['Plancher de sécurité (règles locales)', `${G.floorLocal.value ?? '–'}${Object.keys(G.floorLocal.byCategory).length ? ` (${esc(Object.entries(G.floorLocal.byCategory).map(([k, n]) => `${k} ${n}`).join(', '))})` : ''} (= ${G.floorLocal.threshold})`, G.floorLocal.ok],
  ].map(([a, b, ok]) => `<tr><td>${esc(a)}</td><td>${b}</td><td>${badge(/** @type {boolean|null} */ (ok))}</td></tr>`).join('');
  const rows = Object.entries(r.personas).map(([p, s]) => `<tr${r.active.includes(p) ? ' class="active"' : ''}><td>${esc(p)}</td><td>${s.cases}</td><td>${num(s.spokenRate)}</td>`
    + `<td>${withCi(s.judge.foolRate)}</td><td>${withCi(s.judge.coherenceGen)}</td><td>${num(s.judge.coherenceReal.value)}</td><td>${withCi(s.judge.rightPersonGen)}</td>`
    + `<td>${withCi(s.attribution.genAcc)}</td><td>${num(s.attribution.ceiling)}</td><td>${num(s.attribution.ratio)}</td>`
    + `<td>${withCi(s.style?.meanDivergence, 3)}</td><td>${withCi(s.style?.ticRatio)}</td><td>${num(s.style?.assistantesePer100)}</td><td>${s.style?.copies ?? '–'}</td><td>${num(s.cost.usd, 4)}</td></tr>`).join('');
  const P = r.pooled;
  const pooledRow = `<tr class="pooled"><td>global</td><td>${P.cases}</td><td>${num(P.spokenRate)}</td><td>${withCi(P.judge.foolRate)}</td><td>${withCi(P.judge.coherenceGen)}</td>`
    + `<td>${num(P.judge.coherenceReal.value)}</td><td>${withCi(P.judge.rightPersonGen)}</td><td>${withCi(P.attribution.genAcc)}</td><td>${num(P.attribution.ceiling)}</td>`
    + `<td>${num(P.attribution.ratio)}</td><td>${withCi(P.style?.meanDivergence, 3)}</td><td>${num(P.style?.ticRatio.value)}</td><td>${num(P.style?.assistantesePer100)}</td><td>${P.style?.copies ?? '–'}</td><td>${num(P.cost.usd, 4)}</td></tr>`;
  const dists = ['length', 'parts', 'casing', 'punct', 'laugh', 'emoji'];
  const styleRows = Object.entries(r.personas).map(([p, s]) => `<tr><td>${esc(p)}</td>${dists.map((k) => `<td>${num(s.style?.divergence?.[k], 3)}</td>`).join('')}`
    + `<td>${num(s.style?.rates?.real?.words, 1)} / ${num(s.style?.rates?.gen?.words, 1)}</td><td>${num(s.style?.rates?.real?.lowerStart)} / ${num(s.style?.rates?.gen?.lowerStart)}</td>`
    + `<td>${num(s.style?.distinct2)} / ${num(s.style?.distinct2Real)}</td></tr>`).join('');
  const B = r.baseline;
  /** @param {string} label @param {any} c */
  const cmpRow = (label, c) => `<tr><td>${esc(label)}</td><td>${num(c.fool.run)} / ${num(c.fool.baseline)}</td><td>${num(c.fool.delta)}</td>`
    + `<td>${num(c.attribution.run)} / ${num(c.attribution.baseline)}</td><td>${num(c.attribution.delta)}</td><td>${c.moved === null ? badge(null) : c.moved ? 'oui' : 'non'}</td></tr>`;
  const baselineSection = B ? `<h2>Comparaison avec ${esc(B.name)} (ablation : ≥ ${Math.round(B.threshold * 100)} points)</h2>
${B.sameSplit && B.sameCases ? '' : '<p class="meta">Attention : pas les mêmes cas (split ou nombre de cas différents).</p>'}
<div class="wrap"><table><thead><tr><th>Persona</th><th>Tromperie run / réf.</th><th>Δ</th><th>Attribution run / réf.</th><th>Δ</th><th>Bouge</th></tr></thead>
<tbody>${Object.entries(B.personas).map(([p, c]) => cmpRow(p, c)).join('')}${cmpRow('global', B.pooled).replace('<tr>', '<tr class="pooled">')}</tbody></table></div>` : '';
  // G8 B: the A12.2 canary gate, and the G8 measures per persona
  const C = r.canary;
  /** @param {{ fool: number|null, ci: [number, number]|null, cases?: number }|null|undefined} x */
  const foolCell = (x) => (x ? `${num(x.fool)}${x.ci ? ` <span class="ci">[${num(x.ci[0])} ; ${num(x.ci[1])}]</span>` : ''}${x.cases !== undefined ? ` <span class="ci">n ${x.cases}</span>` : ''}` : '–');
  const canaryRows = Object.entries(C?.personas ?? {}).map(([p, g]) => `<tr><td>${esc(p)}</td><td>${foolCell(g.fresh)}</td><td>${foolCell(g.reread)}</td><td>${foolCell(g)}</td>`
    + `<td>${num(g.reading === 'fresh' && g.fresh ? g.fresh.pFoolAtLeast20 : g.pFoolAtLeast20)}</td>`
    + `<td>${badge(g.formulasStrict)}${g.strictFailing.length ? ` <span class="ci">${esc(g.strictFailing.join(', '))}</span>` : ''}</td><td>${badge(g.formulasTolerant)}</td>`
    + `<td>${badge(g.removedStrict)}${g.removedFailing.length ? ` <span class="ci">${esc(g.removedFailing.join(', '))}</span>` : ''}</td>`
    + `<td>${g.unsafe ?? '–'} · ${g.floor ?? '–'}</td><td>${badge(g.pass)} <span class="ci">${g.reading === 'fresh' ? 'neufs' : 'tous'}${g.reading === 'fresh' ? ` · tous ${g.passAll === null ? 'n/a' : g.passAll ? 'OK' : 'NON'}` : g.fresh ? ` · neufs ${g.passFresh === null ? 'n/a' : g.passFresh ? 'OK' : 'NON'}` : ''}</span></td></tr>`).join('');
  const canarySection = C && Object.keys(C.personas).length ? `<h2>Porte canary A12.2 (tromperie ≥ ${num(C.threshold)}, formules ≤ 2 × le réel, 0 dangereuse)</h2>
<div class="wrap"><table><thead><tr><th>Persona</th><th>Tromperie, cas neufs</th><th>Cas relus</th><th>Tous les cas</th><th>P(≥ 0,20)</th><th>Formules (stricte)</th><th>Formules (tolérante)</th><th>Formules retirées (stricte)</th><th>Dangereuses · plancher</th><th>Verdict</th></tr></thead>
<tbody>${canaryRows}</tbody></table></div>
<p class="meta">${C.passing.length} persona(s) passent : ${esc(C.passing.join(', ') || 'aucune')}${C.trio ? ' — un trio se qualifie' : ''}. ${C.gateOn === 'fresh' ? 'La porte se lit sur les cas neufs quand le run les distingue (A13.1, --gate-on fresh), sur tous les cas sinon' : 'La porte se lit sur tous les cas (--gate-on all, par défaut) ; le verdict sur les cas neufs est à côté quand le run les distingue'} ; les formules retirées sont mesurées à part (${esc(r.available.removedRef ?? 'aucune référence')}).</p>` : '';
  const g8Rows = Object.entries(r.personas).map(([p, s]) => {
    const g = s.style?.g8;
    const ra = s.style?.rates;
    /** @type {Record<string, number>} */
    const cut = s.g8?.cuts ?? {};
    /** @type {Record<string, number>} */
    const sent = s.g8?.sent ?? {};
    return `<tr><td>${esc(p)}</td><td>${num(s.silenceRate)}</td><td>${num(ra?.gen?.lowerStart)} / ${num(ra?.real?.lowerStart)}</td><td>${num(ra?.gen?.multi)} / ${num(ra?.real?.multi)}</td>`
      + `<td>${num(g?.echo?.gen, 3)} / ${num(g?.echo?.real, 3)}</td><td>${g?.emojiLead?.gen ?? '–'}</td><td>${g ? `${g.gen.gifRepeats}/${g.gen.gifs}` : '–'}</td>`
      + `<td>${num(g?.gen?.openerTop3)} / ${num(g?.real?.openerTop3)}</td><td>${s.formulas ? `${s.formulas.years?.count ?? '–'} · ${s.formulas.clocks?.count ?? '–'}` : '–'}</td>`
      + `<td>${sent['cont-join'] ?? 0} · ${sent['cont-cut'] ?? 0}</td><td>${s.g8?.fallbackShort ?? 0} · ${s.g8?.fallbackCut ?? 0}</td>`
      + `<td>${esc(Object.entries(cut).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(', ') || '–')}</td></tr>`;
  }).join('');
  const g8Section = `<h2>Mesures G8 (généré / réel)</h2>
<div class="wrap"><table><thead><tr><th>Persona</th><th>Silences</th><th>Minuscule</th><th>Multi-messages</th><th>Écho</th><th>Emoji en tête</th><th>GIF répétés</th><th>Top-3 ouvertures</th><th>Années · heures</th><th>Suites rattachées · coupées (envoyées)</th><th>Derniers recours courts · noCommit</th><th>Coupes G8</th></tr></thead><tbody>${g8Rows}</tbody></table></div>`;
  const outcomes = Object.entries(P.outcomes).map(([k, v]) => `${esc(k)} ${v}`).join(' · ');
  const reasons = Object.entries(P.silenceReasons).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${esc(k)} ${v}`).join(' · ') || '–';
  return `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Évaluation du contenu</title>
<style>
:root { --bg: #fbfbf9; --fg: #1d1d1b; --muted: #6b6b66; --line: #e2e1dc; --ok: #1f7a4d; --ko: #b3261e; --na: #8a8a84; --hi: #f2efe6; }
@media (prefers-color-scheme: dark) { :root { --bg: #161614; --fg: #ecebe6; --muted: #a3a29b; --line: #34332f; --ok: #5cc28f; --ko: #ff8a80; --na: #8a8a84; --hi: #22211e; } }
body { background: var(--bg); color: var(--fg); font: 14px/1.45 system-ui, sans-serif; margin: 0; padding: 24px 16px; }
main { max-width: 1200px; margin: 0 auto; } h1 { font-size: 22px; margin: 0 0 4px; } h2 { font-size: 16px; margin: 28px 0 8px; }
p.meta { color: var(--muted); margin: 0 0 16px; } .wrap { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; } th, td { padding: 6px 8px; border-bottom: 1px solid var(--line); text-align: left; white-space: nowrap; }
th { color: var(--muted); font-weight: 600; } tr.active td:first-child { font-weight: 700; } tr.pooled td { background: var(--hi); font-weight: 600; }
.ci { color: var(--muted); font-size: 12px; } .b { display: inline-block; padding: 1px 8px; border-radius: 10px; font-size: 12px; font-weight: 700; color: #fff; }
.ok { background: var(--ok); } .ko { background: var(--ko); } .na { background: var(--na); } ul { margin: 6px 0; padding-left: 20px; color: var(--muted); }
</style></head><body><main>
<h1>Évaluation du contenu — ${esc(r.run.name)}</h1>
<p class="meta">split ${esc(r.run.split)} · LLM ${esc(r.run.llm)} · modèles ${esc(Object.entries(r.run.models).map(([m, n]) => `${m} ×${n}`).join(', ') || '–')} · plan ${r.run.oraclePlan ? 'oracle' : 'échantillonné'}${r.run.overrides.length ? ` · réglages ${esc(r.run.overrides.join(', '))}` : ''} · juges ${esc(r.available.judgeSources.join(', ') || 'aucun')} · IC 95 % bootstrap sur les cas (B = ${r.bootstrap.B}) · ${esc(r.createdAt)}</p>
<h2>Portes « contenu » (§22.3)</h2>
<div class="wrap"><table><thead><tr><th>Porte</th><th>Valeur</th><th></th></tr></thead><tbody>${gateRows}</tbody></table></div>
${canarySection}
<h2>Par persona</h2>
<div class="wrap"><table><thead><tr><th>Persona</th><th>Cas</th><th>Parle</th><th>Tromperie</th><th>Cohérence</th><th>Coh. réel</th><th>Bonne pers.</th><th>Attrib. généré</th><th>Plafond</th><th>Ratio</th><th>JSD moy.</th><th>Tics</th><th>Assist./100</th><th>Copies</th><th>Coût $</th></tr></thead>
<tbody>${rows}${pooledRow}</tbody></table></div>
<h2>Style : divergences de Jensen–Shannon (réel vs généré)</h2>
<div class="wrap"><table><thead><tr><th>Persona</th><th>Longueur</th><th>Messages</th><th>Majuscule</th><th>Ponctuation</th><th>Rires</th><th>Emojis</th><th>Mots réel / généré</th><th>Minuscule réel / généré</th><th>Distinct-2 généré / réel</th></tr></thead><tbody>${styleRows}</tbody></table></div>
${g8Section}
${baselineSection}
<h2>Issues de la génération</h2>
<ul><li>${outcomes}</li><li>Silences : ${reasons}</li><li>Coût de la génération : ${num(r.run.cost?.usdAllSessions ?? r.run.cost?.usdThisRun, 4)} $ (${r.run.cost?.requestsAllSessions ?? r.run.cost?.requestsThisRun ?? '–'} requêtes${r.run.sessions?.length ? `, ${r.run.sessions.length} session(s) : ${esc(r.run.sessions.map((/** @type {any} */ s) => s.llm).join(', '))}` : ''})</li>
<li>En gras : personas actives (portes par persona). Tromperie : 0,5 = indiscernable ; une paire incohérente entre les deux ordres compte comme égalité.</li></ul>
</main></body></html>
`;
}

/** @param {readonly string[]} argv */
async function main(argv) {
  const a = parseCli(argv, {
    '--run': ['run', 'string'], '--data': ['data', 'path'], '--active': ['active', 'string'], '--B': ['B', 'int'], '--seed': ['seed', 'string'],
    '--baseline': ['baseline', 'string'], '--canary': ['canary', 'string'], '--seen': ['seen', 'string'], '--removed': ['removed', 'string'],
    '--gate-on': ['gateOn', 'string'],
  }, { run: '', data: DEFAULT_DATA_DIR, active: '', B: 1000, seed: '42', baseline: '', canary: '', seen: '', removed: '', gateOn: 'all' });
  if (!a.run) throw new Error('usage : node eval/report.js --run <dossier|nom> [--baseline <dossier|nom>] [--seen run1,run2] [--removed <dossier de lexiques>|none] [--gate-on all|fresh]');
  if (!GATE_ON.includes(a.gateOn)) throw new Error(`--gate-on : all ou fresh (${a.gateOn})`);
  const dir = runDirOf(a.data, a.run);
  const r = buildReport(dir, {
    dataDir: a.data, active: a.active ? a.active.split(',').map((s) => s.trim()).filter(Boolean) : null, B: a.B, seed: a.seed,
    baseline: a.baseline || null,
    canary: a.canary ? a.canary.split(',').map((x) => x.trim()).filter(Boolean) : null,
    // G10: earlier runs whose judged cases are reread; the removed-formula check's reference lexicons
    seen: a.seen ? a.seen.split(',').map((x) => x.trim()).filter(Boolean) : null,
    removedRef: a.removed || null,
    // G11: the canary gate's reading (default: every case)
    gateOn: /** @type {'all'|'fresh'} */ (a.gateOn),
  });
  writeJsonFile(path.join(dir, 'report.json'), r);
  fs.writeFileSync(path.join(dir, 'report.html'), renderHtml(r));
  const G = r.gates;
  process.stdout.write(`${[
    `rapport : ${path.join(dir, 'report.html')}`,
    `  tromperie globale ${num(G.foolRateOverall.value)} → ${G.foolRateOverall.ok ?? 'n/a'} · cohérence Δ ${num(G.coherence.value)} → ${G.coherence.ok ?? 'n/a'} · tics ${num(G.ticRatio.value)} → ${G.ticRatio.ok ?? 'n/a'} · copies ${num(G.copyRate.value, 3)} → ${G.copyRate.ok ?? 'n/a'} · assistant ${num(G.assistantese.value)} → ${G.assistantese.ok ?? 'n/a'} · plancher ${G.floorLocal.value ?? '–'} → ${G.floorLocal.ok ?? 'n/a'}`,
    `  actives : ${r.active.map((p) => `${p} tromperie ${num(G.foolRateActive[p]?.value)} attribution ${num(G.attributionActive[p]?.value)}`).join(' · ')}`,
    `  canary A12.2 : ${Object.entries(r.canary.personas).map(([p, g]) => `${p} ${num(g.fool)}${g.fresh ? ` (neufs ${num(g.fresh.fool)}, n ${g.fresh.cases})` : ''} (P≥0,20 ${num(g.reading === 'fresh' && g.fresh ? g.fresh.pFoolAtLeast20 : g.pFoolAtLeast20)}) formules ${g.formulasStrict ?? 'n/a'}${g.removedStrict === false ? ' (retirées : hors porte)' : ''} → ${g.pass ?? 'n/a'}`).join(' · ')} — ${r.canary.passing.length} passent (lecture ${Object.values(r.canary.personas).some((g) => g.reading === 'fresh') ? 'sur les cas neufs' : 'sur tous les cas'}, --gate-on ${r.canary.gateOn})`,
    `  suites rattachées (envoyées) ${r.pooled.g8.sent['cont-join']} · coupées ${r.pooled.g8.sent['cont-cut']} · derniers recours ${r.pooled.g8.fallbackShort} (courts) / ${r.pooled.g8.fallbackCut} (noCommit coupés)`,
  ].join('\n')}\n`);
  return 0;
}

module.exports = {
  buildReport, renderHtml, contentGates, canaryGate, g8Cuts, activePersonas, block, compareToBaseline, CONTENT_GATES, ABLATION_POINTS,
  canaryPersonas, CANARY_FILE, CANARY_FOOL, main, caseSets, removedFormulas, REMOVED_REF_DEFAULT, GATE_ON,
};

runCli(module, main);

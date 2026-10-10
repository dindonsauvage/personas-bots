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
 */
const fs = require('node:fs');
const path = require('node:path');
const { readJsonIfExists } = require('../scripts/pipeline/lib/common');
const { aggregate } = require('./style');
const {
  DEFAULT_DATA_DIR, runDirOf, readRun, writeJsonFile, parseCli, runCli, round, mean, bootstrapCi, personaOrder,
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
 * @param {{ B: number, seed: string }} o.boot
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
    judge: {
      judged: judged.length,
      foolRate: fool,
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
 * @param {string} dir @param {{ dataDir: string, active?: string[]|null, B?: number, seed?: string, baseline?: string|null }} o
 */
function buildReport(dir, o) {
  const r = buildOne(dir, o);
  const base = o.baseline ? buildOne(runDirOf(o.dataDir, o.baseline), o) : null;
  return { ...r, baseline: base ? compareToBaseline(r, base, base.run.name) : null };
}

/**
 * @param {string} dir @param {{ dataDir: string, active?: string[]|null, B?: number, seed?: string }} o
 */
function buildOne(dir, o) {
  const { run, triples } = readRun(dir);
  const style = readJsonIfExists(path.join(dir, 'style.json'));
  const attribution = readJsonIfExists(path.join(dir, 'attribution.json'));
  const judge = readJsonIfExists(path.join(dir, 'judge', 'judge.json'));
  const boot = { B: o.B ?? 1000, seed: o.seed ?? '42' };
  const order = personaOrder(run, triples);
  const personOf = Object.fromEntries(triples.map((t) => [t.personaId, t.personId]));
  const attrCases = (attribution?.perCase ?? []).map((/** @type {any} */ c) => ({ ...c, person: personOf[c.personaId] }));
  const judgeCases = judge?.perCase ?? [];
  const styleCases = style?.perCase ?? [];
  /** @type {Record<string, any>} */
  const personas = {};
  for (const p of order) {
    const ts = triples.filter((t) => t.personaId === p);
    if (!ts.length) continue;
    personas[p] = block({
      triples: ts,
      judgeCases: judgeCases.filter((/** @type {any} */ c) => c.personaId === p),
      attrCases: attrCases.filter((/** @type {any} */ c) => c.personaId === p),
      styleCases: styleCases.filter((/** @type {any} */ c) => c.personaId === p),
      ticRates: style?.ticRates?.[p] ?? {},
      ceiling: attribution?.personas?.[p]?.ceiling ?? null,
      styleAgg: style?.personas?.[p] ?? null,
      boot: { ...boot, seed: `${boot.seed}|${p}` },
    });
  }
  const pooled = block({
    triples, judgeCases, attrCases, styleCases, ticRates: {}, ceiling: attribution?.pooled?.ceiling ?? null,
    styleAgg: style?.pooled ?? null, boot,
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
    available: { style: Boolean(style), attribution: Boolean(attribution), judge: Boolean(judge), judgeSources: judge?.sources ?? [] },
    bootstrap: { B: boot.B, unit: 'cas', seed: boot.seed },
    active,
    gates: contentGates(pooled, personas, active),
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
<h2>Par persona</h2>
<div class="wrap"><table><thead><tr><th>Persona</th><th>Cas</th><th>Parle</th><th>Tromperie</th><th>Cohérence</th><th>Coh. réel</th><th>Bonne pers.</th><th>Attrib. généré</th><th>Plafond</th><th>Ratio</th><th>JSD moy.</th><th>Tics</th><th>Assist./100</th><th>Copies</th><th>Coût $</th></tr></thead>
<tbody>${rows}${pooledRow}</tbody></table></div>
<h2>Style : divergences de Jensen–Shannon (réel vs généré)</h2>
<div class="wrap"><table><thead><tr><th>Persona</th><th>Longueur</th><th>Messages</th><th>Majuscule</th><th>Ponctuation</th><th>Rires</th><th>Emojis</th><th>Mots réel / généré</th><th>Minuscule réel / généré</th><th>Distinct-2 généré / réel</th></tr></thead><tbody>${styleRows}</tbody></table></div>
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
    '--baseline': ['baseline', 'string'],
  }, { run: '', data: DEFAULT_DATA_DIR, active: '', B: 1000, seed: '42', baseline: '' });
  if (!a.run) throw new Error('usage : node eval/report.js --run <dossier|nom> [--baseline <dossier|nom>]');
  const dir = runDirOf(a.data, a.run);
  const r = buildReport(dir, {
    dataDir: a.data, active: a.active ? a.active.split(',').map((s) => s.trim()).filter(Boolean) : null, B: a.B, seed: a.seed,
    baseline: a.baseline || null,
  });
  writeJsonFile(path.join(dir, 'report.json'), r);
  fs.writeFileSync(path.join(dir, 'report.html'), renderHtml(r));
  const G = r.gates;
  process.stdout.write(`${[
    `rapport : ${path.join(dir, 'report.html')}`,
    `  tromperie globale ${num(G.foolRateOverall.value)} → ${G.foolRateOverall.ok ?? 'n/a'} · cohérence Δ ${num(G.coherence.value)} → ${G.coherence.ok ?? 'n/a'} · tics ${num(G.ticRatio.value)} → ${G.ticRatio.ok ?? 'n/a'} · copies ${num(G.copyRate.value, 3)} → ${G.copyRate.ok ?? 'n/a'} · assistant ${num(G.assistantese.value)} → ${G.assistantese.ok ?? 'n/a'} · plancher ${G.floorLocal.value ?? '–'} → ${G.floorLocal.ok ?? 'n/a'}`,
    `  actives : ${r.active.map((p) => `${p} tromperie ${num(G.foolRateActive[p]?.value)} attribution ${num(G.attributionActive[p]?.value)}`).join(' · ')}`,
  ].join('\n')}\n`);
  return 0;
}

module.exports = { buildReport, renderHtml, contentGates, activePersonas, block, compareToBaseline, CONTENT_GATES, ABLATION_POINTS, main };

runCli(module, main);

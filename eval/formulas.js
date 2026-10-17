#!/usr/bin/env node
'use strict';
/**
 * Formula gate of a teacher-forced run (G7, AMENDMENTS A12.2 canary gate "no over-played formula"):
 *
 *   node eval/formulas.js --run <dir|name> [--data <dir>]          → <run>/formulas.json
 *
 * The formulas are the persona's lexicon tics with a `mode` (data/stats/<personId>.lexicon.json, pipeline step 15 from
 * data/lexicon/formulas.json); their real rate is the share of the person's train messages they match. Per persona and
 * per formula, over the generated lines of the speaking cases (GIF slots skipped):
 *   count (lines matching), genLines, genPer100, realPer100, ratio = genPer100 ÷ realPer100,
 *   gate = count ≤ max(1, ceil(2 × realRate × genLines))   (≤ 2 × the real rate, one use always tolerated);
 *   strictGate = count ≤ floor(2 × realRate × genLines)     (G7 review: the A12.2 wording, no use tolerated);
 * plus the combined formula share (replies / lines carrying at least one formula), the years and clock times written
 * (post/dates.js, same gate against the step-15 `dates` rates, counted per line, with the replies holding one; context
 * years are not told apart: conservative), and
 * the post pipeline's rejections of the run (`tic-quota`, `invented-date`, from the triples' post meta) with the
 * silences. Output: ids and numbers only (never a line of text, never a pattern).
 */
const path = require('node:path');
const { compileTic } = require('../src/post/repetition');
const { isGifSlot, ticText } = require('../src/post/text');
const { hasYear, hasClockTime } = require('../src/post/dates');
const { readJsonIfExists } = require('../scripts/pipeline/lib/common');
const { lexiconFileFor } = require('./overlay');
const { DEFAULT_DATA_DIR, runDirOf, readRun, writeJsonFile, parseCli, runCli, isSpoken, round, personaOrder } = require('./common');

/** @typedef {import('./common').Triple} Triple */

/**
 * The formula gate's maximum count: twice the real rate over the generated lines, rounded up, at least one.
 * @param {number} realRate per message @param {number} genLines
 */
const gateMax = (realRate, genLines) => Math.max(1, Math.ceil(2 * Math.max(0, realRate) * genLines - 1e-9));

/**
 * G7 review: the canary gate as the user worded it (A12.2: "each formula's generated rate ≤ 2× its real rate"), no use
 * tolerated: floor(2 × realRate × genLines). `gate` above tolerates one use and rounds up (one line in 40 of a 0.3 %
 * formula is 8 × its rate); the post quota (floor(1.5 × rate × N), no minimum) keeps both by construction.
 * @param {number} realRate @param {number} genLines
 */
const strictMax = (realRate, genLines) => Math.floor(2 * Math.max(0, realRate) * genLines + 1e-9);

/**
 * The formulas and date rates of a person (lexicon of step 15); empty without it. G10: a run made with an overlay that
 * changed the person's lexicon (eval/generate.js --overlay) is measured against that lexicon (`runDir`).
 * @param {string} dataDir @param {string} personId @param {string|null} [runDir]
 * @returns {{ formulas: { id: string, kind: string|null, mode: string, rate: number, re: RegExp }[], dates: { year: number, clock: number }|null }}
 */
function formulaRefs(dataDir, personId, runDir = null) {
  const lex = readJsonIfExists(lexiconFileFor(dataDir, personId, runDir));
  const formulas = [];
  for (const t of lex?.tics ?? []) {
    if (!t.mode) continue;
    const re = compileTic(String(t.regex));
    if (!re) continue;
    formulas.push({ id: String(t.id), kind: t.kind ?? null, mode: String(t.mode), rate: Number(t.ratePerMsg) || 0, re });
  }
  const d = lex?.dates;
  return { formulas, dates: d && Number.isFinite(d.year) && Number.isFinite(d.clock) ? { year: d.year, clock: d.clock } : null };
}

/** @param {RegExp} re @param {string} s */
function hit(re, s) {
  re.lastIndex = 0;
  // G9: custom emotes masked unless the formula is written for one (the post pipeline's test, src/post/text.js ticText)
  const h = re.test(ticText(re, s));
  re.lastIndex = 0;
  return h;
}

/**
 * The post pipeline's rejections and silences of one persona's cases (triples' scores.post meta).
 * @param {readonly Triple[]} ts
 */
function rejections(ts) {
  /** @type {Record<string, number>} */
  const rejects = {};
  /** @type {Record<string, number>} formula id → tic-quota rejects (eval/generate.js keeps the id as `tic`) */
  const byFormula = {};
  /**
   * G7 review (priming check, FIX7A question 2): per formula, the persona calls whose hint named it, the tic-quota
   * rejects for it when named and when not named (eval/generate.js `scores.hinted`, one id list per call).
   * @type {Record<string, { hinted: number, rejectedHinted: number, rejectedUnhinted: number }>}
   */
  const byHint = {};
  const cell = (/** @type {string} */ id) => (byHint[id] ??= { hinted: 0, rejectedHinted: 0, rejectedUnhinted: 0 });
  let regenerated = 0;
  /** @type {Record<string, number>} */
  const silences = {};
  for (const t of ts) {
    const s = /** @type {any} */ (t).scores ?? {};
    if (s.regenerated) regenerated++;
    const hinted = Array.isArray(s.hinted) ? s.hinted : null;
    for (const ids of hinted ?? []) for (const id of Array.isArray(ids) ? ids : []) cell(String(id)).hinted++;
    for (const [k, p] of (s.post ?? []).entries()) {
      // G8 repair 2: the composer's second look at the first answer (`fallback`) is no new candidate: counted once
      // G10: nor the noCommit last resort's pass with its cuts (`forcedCut`)
      if (p.fallback || p.forcedCut) continue;
      for (const c of p.candidates ?? []) {
        if (c.reject) rejects[c.reject] = (rejects[c.reject] ?? 0) + 1;
        if (c.reject === 'tic-quota' && c.tic) {
          byFormula[c.tic] = (byFormula[c.tic] ?? 0) + 1;
          if (hinted) {
            if ((hinted[k] ?? []).includes(c.tic)) cell(c.tic).rejectedHinted++;
            else cell(c.tic).rejectedUnhinted++;
          }
        }
      }
    }
    if (t.generated.kind === 'silence') {
      const r = String(/** @type {any} */ (t.generated).reason ?? 'silence');
      silences[r] = (silences[r] ?? 0) + 1;
    }
  }
  return { ticQuota: rejects['tic-quota'] ?? 0, inventedDate: rejects['invented-date'] ?? 0, byFormula, byHint, rejects, regenerated, silences };
}

/**
 * Formula and date metrics of a run's triples.
 * @param {readonly Triple[]} triples
 * @param {{ refs: (personId: string) => ReturnType<typeof formulaRefs>, order?: string[] }} o
 */
function formulaMetrics(triples, o) {
  /** @type {Record<string, any>} */
  const personas = {};
  const order = o.order ?? [...new Set(triples.map((t) => t.personaId))];
  let replies = 0;
  let repliesWith = 0;
  let lines = 0;
  let linesWith = 0;
  let failing = 0;
  let strictFailing = 0;
  let checked = 0;
  for (const p of order) {
    const ts = triples.filter((t) => t.personaId === p);
    if (!ts.length) continue;
    const refs = o.refs(ts[0].personId);
    const spoken = ts.filter(isSpoken);
    const replyLines = spoken.map((t) => (/** @type {string[]} */ (t.generated.lines)).filter((l) => !isGifSlot(l) && l.trim()));
    const genLines = replyLines.reduce((s, ls) => s + ls.length, 0);
    const rows = refs.formulas.map((f) => {
      const count = replyLines.reduce((s, ls) => s + ls.filter((l) => hit(f.re, l)).length, 0);
      const genPer100 = genLines ? (100 * count) / genLines : null;
      const realPer100 = 100 * f.rate;
      const max = gateMax(f.rate, genLines);
      const smax = strictMax(f.rate, genLines);
      return {
        id: f.id, kind: f.kind, mode: f.mode, count, genLines, genPer100: round(genPer100, 2), realPer100: round(realPer100, 3),
        ratio: genPer100 !== null && realPer100 > 0 ? round(genPer100 / realPer100, 2) : count > 0 ? null : 0,
        max, gate: count <= max, strictMax: smax, strictGate: count <= smax,
      };
    });
    const withFormula = replyLines.map((ls) => ls.filter((l) => refs.formulas.some((f) => hit(f.re, l))).length);
    const repliesWithFormula = withFormula.filter((n) => n > 0).length;
    const linesWithFormula = withFormula.reduce((s, n) => s + n, 0);
    /** @param {(l: string) => boolean} has @param {number|undefined} rate */
    const dateRow = (has, rate) => {
      // G7 DEV check n° 2: lines (the gate's unit) and replies (one reply of two dated lines failed a gate of 1)
      const perReply = replyLines.map((ls) => ls.filter(has).length);
      const count = perReply.reduce((s, n) => s + n, 0);
      const max = rate === undefined ? null : gateMax(rate, genLines);
      // G8 B (no minimum in the post cap any more, post/dates.js): the strict reading, as for the formulas
      const smax = rate === undefined ? null : strictMax(rate, genLines);
      return {
        count, replies: perReply.filter((n) => n > 0).length,
        genPer100: genLines ? round((100 * count) / genLines, 2) : null, realPer100: rate === undefined ? null : round(100 * rate, 3),
        max, gate: max === null ? null : count <= max, strictMax: smax, strictGate: smax === null ? null : count <= smax,
      };
    };
    const fails = rows.filter((r) => !r.gate).map((r) => r.id);
    const strictFails = rows.filter((r) => !r.strictGate).map((r) => r.id);
    personas[p] = {
      personId: ts[0].personId,
      cases: ts.length,
      spoken: spoken.length,
      genLines,
      formulas: rows.length,
      gate: rows.every((r) => r.gate),
      failing: fails,
      strictGate: strictFails.length === 0,
      strictFailing: strictFails,
      replyShare: spoken.length ? round(repliesWithFormula / spoken.length, 3) : null,
      lineShare: genLines ? round(linesWithFormula / genLines, 3) : null,
      years: dateRow(hasYear, refs.dates?.year),
      clocks: dateRow(hasClockTime, refs.dates?.clock),
      post: rejections(ts),
      perFormula: rows,
    };
    replies += spoken.length;
    repliesWith += repliesWithFormula;
    lines += genLines;
    linesWith += linesWithFormula;
    failing += fails.length;
    strictFailing += strictFails.length;
    checked += rows.length;
  }
  return {
    version: 1,
    personas,
    pooled: {
      formulas: checked,
      failing,
      gate: failing === 0,
      strictFailing,
      strictGate: strictFailing === 0,
      replyShare: replies ? round(repliesWith / replies, 3) : null,
      lineShare: lines ? round(linesWith / lines, 3) : null,
    },
  };
}

/** @param {readonly string[]} argv */
async function main(argv) {
  const a = parseCli(argv, { '--run': ['run', 'string'], '--data': ['data', 'path'] }, { run: '', data: DEFAULT_DATA_DIR });
  if (!a.run) throw new Error('usage : node eval/formulas.js --run <dossier|nom>');
  const dir = runDirOf(a.data, a.run);
  const { run, triples } = readRun(dir);
  const r = formulaMetrics(triples, { refs: (personId) => formulaRefs(a.data, personId, dir), order: personaOrder(run, triples) });
  writeJsonFile(path.join(dir, 'formulas.json'), r);
  const out = [`formules : ${triples.length} cas, ${r.pooled.formulas} formules suivies, ${r.pooled.failing} au-dessus de 2 × le réel (stricte, sans usage toléré : ${r.pooled.strictFailing}) (part des réponses avec formule ${r.pooled.replyShare ?? '-'})`];
  for (const [p, s] of Object.entries(r.personas)) {
    out.push(`  ${p.padEnd(12)} ${s.gate ? 'OK   ' : 'ÉCHEC'} lignes ${s.genLines} · formules ${s.formulas} · hors porte ${s.failing.join(', ') || '-'} (stricte ${s.strictFailing.join(', ') || '-'}) · réponses avec formule ${s.replyShare ?? '-'} · années ${s.years.count}/${s.years.max ?? '-'} (${s.years.replies} rép.) · heures ${s.clocks.count}/${s.clocks.max ?? '-'} (${s.clocks.replies} rép.) · rejets quota ${s.post.ticQuota}, date ${s.post.inventedDate}`);
  }
  process.stdout.write(`${out.join('\n')}\n`);
  return 0;
}

module.exports = { formulaMetrics, formulaRefs, gateMax, strictMax, rejections, main };

runCli(module, main);

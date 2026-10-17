'use strict';
/**
 * Step 15 (G7, G6 REPORT §4a/§4b/§4d): formula quotas and date rates, merged into data/stats/<personId>.lexicon.json.
 *
 * Inputs: data/lexicon/formulas.json (gitignored, optional: per personId the formulas, openers, laughs and words the
 * bots over-played — format in persona/formulas.js), identity/people.json ({NAME}), the TRAIN split of the corpus
 * (step 06's messages: humans, mined channels, no command), the lexicons of step 06.
 * For every persona's person with a lexicon:
 * - each formula of the person → a lexicon tic { id, regex, ratePerMsg (share of the person's train messages it
 *   matches), mode ('reject' by default), kind, label }; mined tics it covers (`replaces`, same id) are dropped, a
 *   previous run's formulas are replaced (idempotent);
 * - `dates`: share of the person's train messages naming a year / a clock time (src/post/dates.js), the real rates of
 *   the post pipeline's `invented-date` cap.
 * - G8 B `casing`: the session casing model (src/post/forms.js casingCounts / casingTable): P(lowercase start | the
 *   person's last ≤ 3 messages in the same channel within 3 h), recency-weighted (540 days), each cell shrunk toward the
 *   persona persons' pooled cell; the post pipeline's last casing pass.
 * - G8 B: a formula may carry `insert` (the form the post pipeline adds when the persona uses it below its real rate:
 *   post/tics.js) and `when` (a folded regex the line must match first), copied to the tic.
 * Step 06 rewrites the lexicons without them: this step's fingerprint carries step 06's output hash, so a pipeline run
 * re-applies it (after `--only 06`, run `--only 15`).
 * Logs and the manifest carry ids and counts only (never message text, never the patterns).
 */
const fs = require('node:fs');
const path = require('node:path');
const { LexiconSchema, parseOrThrow } = require('../../src/data/schemas');
const { analyzeTurn, compileLexicons } = require('../../src/core/scene');
const { hasYear, hasClockTime } = require('../../src/post/dates');
const { lowerStartOf, casingCounts, casingTable } = require('../../src/post/forms');
const { baseSources, codeHash, hashFile, hashJson, readJsonIfExists, requireManifest, writeJson, progress, round } = require('./lib/common');
const { openCorpus } = require('./lib/corpus');
const { isDegenerate } = require('./persona/lexicon');
const { lexiconFile, personasOf } = require('./persona/shared');
const F = require('./persona/formulas');
const { cli } = require('./lib/runner');

/** @typedef {import('./lib/runner').StepContext} StepContext */
/** @typedef {import('./lib/runner').Fingerprint} Fingerprint */
/** @typedef {import('../../src/types').Turn} Turn */
/** @typedef {import('../../src/types').LexiconTic} LexiconTic */

/** @param {string} dataDir */
const formulasFile = (dataDir) => path.join(dataDir, 'lexicon', 'formulas.json');

/** @param {StepContext} ctx @returns {Fingerprint} */
function fingerprint(ctx) {
  const dataDir = ctx.args.dataDir;
  const m04 = requireManifest(dataDir, '04', '15');
  const m06 = requireManifest(dataDir, '06', '15');
  const inputs = {
    split: m04.outputHash,
    lexicon: m06.outputHash,
    people: hashFile(ctx.paths.people),
    formulas: hashFile(formulasFile(dataDir)),
    code: codeHash(baseSources(__filename, require.resolve('./persona/formulas'), require.resolve('./persona/shared'),
      require.resolve('./persona/lexicon'), require.resolve('../../src/post/dates'), require.resolve('../../src/post/forms'))),
  };
  return { hash: hashJson(inputs), inputs };
}

/**
 * The formulas file, validated (absent → no formula: the step still writes the date rates and drops old formulas).
 * @param {string} dataDir
 * @returns {import('./persona/formulas').FormulasFile}
 */
function readFormulas(dataDir) {
  const raw = readJsonIfExists(formulasFile(dataDir));
  if (raw === null) return { version: 1, formulas: {} };
  const r = F.FormulasFileSchema.safeParse(raw);
  if (!r.success) throw new Error(`lexicon/formulas.json invalide : ${r.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).slice(0, 3).join(' ; ')}`);
  return r.data;
}

/**
 * Compiles a person's formulas (an invalid regex or a duplicate id is an error naming the id, never the pattern).
 * @param {readonly import('./persona/formulas').Formula[]} list
 * @param {string} names
 * @param {string} personId
 */
function compileFormulas(list, names, personId) {
  const seen = new Set();
  return list.map((f) => {
    if (seen.has(f.id)) throw new Error(`lexicon/formulas.json : ${personId}/${f.id} en double`);
    seen.add(f.id);
    const regex = F.formulaRegex(f, names);
    try {
      const re = new RegExp(regex, 'gi');
      re.lastIndex = 0;
      if (re.test('')) throw new Error('vide');
    } catch {
      throw new Error(`lexicon/formulas.json : ${personId}/${f.id} : motif invalide (ou qui reconnaît le texte vide)`);
    }
    return { f, regex };
  });
}

/**
 * The persons' TRAIN messages the formulas are measured on (step 06's selection: humans, mined channels, no command, in a
 * burst; content without media placeholders and links, degenerate messages left out), in time order, and (G8 B) the casing
 * flag of every message with content. G10: shared with eval/generate.js --overlay (a formulas.json overlay measured the
 * same way, for the run only).
 * @param {{ prepare: (sql: string) => { iterate: (...a: any[]) => Iterable<any> } }} db  the corpus, read-only
 * @param {readonly string[]} targets  person ids
 * @param {{ tick?: () => void }} [o]
 * @returns {{ texts: Map<string, string[]>, casingMsgs: Map<string, { channelId: string, ts: number, lower: boolean|null }[]> }}
 */
function trainTexts(db, targets, o = {}) {
  const lex = compileLexicons(null);
  /** @type {Map<string, string[]>} */
  const texts = new Map(targets.map((p) => [p, []]));
  /** @type {Map<string, { channelId: string, ts: number, lower: boolean|null }[]>} */
  const casingMsgs = new Map(targets.map((p) => [p, []]));
  if (!targets.length) return { texts, casingMsgs };
  const marks = targets.map(() => '?').join(', ');
  const stmt = db.prepare(`SELECT m.person_id, m.text, m.media_json, m.channel_id, m.ts FROM messages m JOIN channels c ON c.id = m.channel_id
    WHERE m.author_kind = 'human' AND m.is_command = 0 AND m.burst_id IS NOT NULL AND c.mined = 1 AND m.split = 'train'
    AND m.person_id IN (${marks}) ORDER BY m.ts, m.id`);
  for (const r of /** @type {Iterable<Record<string, any>>} */ (stmt.iterate(...targets))) {
    o.tick?.();
    const media = r.media_json ? JSON.parse(r.media_json) : [];
    const info = analyzeTurn(/** @type {Turn} */ (/** @type {unknown} */ ({ text: String(r.text ?? ''), media })), lex);
    const content = info.content.trim();
    if (!content) continue;
    casingMsgs.get(String(r.person_id))?.push({ channelId: String(r.channel_id), ts: Number(r.ts), lower: lowerStartOf(content) });
    if (isDegenerate(content, info.tokens)) continue;
    texts.get(String(r.person_id))?.push(content);
  }
  return { texts, casingMsgs };
}

/**
 * G10 (eval/generate.js --overlay): a person's lexicon with the formulas of `list` (formulas.json entries for that person)
 * in place of its formulas, measured on the person's TRAIN messages (`own`, trainTexts) exactly as this step does; the
 * mined tics, the dates and the casing kept as they are.
 * @param {import('../../src/types').Lexicon} lexicon
 * @param {readonly import('./persona/formulas').Formula[]} list
 * @param {string} names  F.namesSource(people)
 * @param {string} personId
 * @param {readonly string[]} own
 * @returns {import('../../src/types').Lexicon}
 */
function withFormulas(lexicon, list, names, personId, own) {
  const compiled = compileFormulas(list, names, personId);
  /** @type {LexiconTic[]} */
  const tics = compiled.map(({ f, regex }) => ({
    id: f.id, regex, ratePerMsg: round(F.rateOf(regex, own), 6), mode: f.mode ?? 'reject', kind: f.kind,
    ...(f.label ? { label: f.label } : {}), ...(f.insert ? { insert: f.insert } : {}), ...(f.when ? { when: f.when } : {}),
  }));
  const merged = F.mergeFormulas(lexicon, tics, lexicon.dates ?? null, compiled.flatMap(({ f }) => f.replaces ?? []));
  return { ...lexicon, tics: merged.tics };
}

/** @param {StepContext} ctx */
async function run(ctx) {
  const { log } = ctx;
  const dataDir = ctx.args.dataDir;
  const peopleJson = readJsonIfExists(ctx.paths.people);
  if (!peopleJson) throw new Error('identity/people.json absent : relancez l\'étape 02');
  const file = readFormulas(dataDir);
  const names = F.namesSource(peopleJson);
  const targets = personasOf(peopleJson).map((p) => p.personId).filter((p) => fs.existsSync(lexiconFile(dataDir, p)));
  for (const p of Object.keys(file.formulas)) {
    if (!targets.includes(p)) log.warn('formules ignorées : personne sans persona ou sans lexique', { person: p });
  }
  const compiled = new Map(targets.map((p) => [p, compileFormulas(file.formulas[p] ?? [], names, p)]));

  // the persons' train messages (step 06's selection; content without media placeholders and links), in time order
  const db = openCorpus(ctx.paths.corpus, { readOnly: true });
  /** @type {ReturnType<typeof trainTexts>} */
  let train;
  try {
    train = trainTexts(db, targets, { tick: progress(log, 'formules : messages', 200_000).tick });
  } finally {
    db.close();
  }
  const { texts, casingMsgs } = train;
  // G8 B: the session casing counts per person, and the pooled cells every person's table is shrunk toward
  /** @type {Map<string, Record<string, { w: number, low: number }>>} */
  const casingBy = new Map(targets.map((p) => [p, casingCounts(/** @type {any[]} */ (casingMsgs.get(p)))]));
  /** @type {Record<string, { w: number, low: number }>} */
  const pooledCasing = {};
  const personaPersons = new Set(personasOf(peopleJson).map((p) => p.personId));
  for (const [p, counts] of casingBy) {
    if (!personaPersons.has(p)) continue;
    for (const [k, c] of Object.entries(counts)) {
      const s = pooledCasing[k] ?? (pooledCasing[k] = { w: 0, low: 0 });
      // each person weighs at most 1,000 messages per cell: the pooled table is the persons', not the busiest one's
      const f = c.w > 1000 ? 1000 / c.w : 1;
      s.w += c.w * f;
      s.low += c.low * f;
    }
  }

  /** @type {Record<string, string>} */
  const outputs = {};
  /** @type {string[]} */
  const hashes = [];
  /** @type {Record<string, unknown>} */
  const perPerson = {};
  for (const p of targets) {
    const own = /** @type {string[]} */ (texts.get(p));
    const lexFile = lexiconFile(dataDir, p);
    const lexicon = parseOrThrow(LexiconSchema, readJsonIfExists(lexFile), `stats/${p}.lexicon.json`);
    const list = /** @type {{ f: import('./persona/formulas').Formula, regex: string }[]} */ (compiled.get(p));
    /** @type {LexiconTic[]} */
    const tics = list.map(({ f, regex }) => ({
      id: f.id, regex, ratePerMsg: round(F.rateOf(regex, own), 6), mode: f.mode ?? 'reject', kind: f.kind,
      ...(f.label ? { label: f.label } : {}), ...(f.insert ? { insert: f.insert } : {}), ...(f.when ? { when: f.when } : {}),
    }));
    const dates = own.length
      ? { year: round(own.filter(hasYear).length / own.length, 6), clock: round(own.filter(hasClockTime).length / own.length, 6) }
      : null;
    const merged = F.mergeFormulas(lexicon, tics, dates, list.flatMap(({ f }) => f.replaces ?? []));
    // G8 B: the session casing table (no message with a cased start: none)
    const counts = /** @type {Record<string, { w: number, low: number }>} */ (casingBy.get(p));
    const casing = Object.values(counts).some((c) => c.w > 0) ? casingTable(counts, pooledCasing) : null;
    // the step-06 extras the schema does not list (variants, variantN, messages) are kept as they were
    const raw = readJsonIfExists(lexFile);
    const out = { ...raw, tics: merged.tics, ...(merged.dates ? { dates: merged.dates } : {}), ...(casing ? { casing } : {}) };
    if (!merged.dates) delete out.dates;
    if (!casing) delete out.casing;
    parseOrThrow(LexiconSchema, out, `stats/${p}.lexicon.json`);
    hashes.push(writeJson(lexFile, out));
    outputs[`${p}.lexicon`] = lexFile;
    perPerson[p] = {
      messages: own.length,
      formulas: tics.length,
      zeroRate: tics.filter((t) => t.ratePerMsg === 0).length,
      minedKept: merged.tics.filter((t) => !t.mode).length,
      yearPer100: dates ? round(dates.year * 100, 3) : null,
      clockPer100: dates ? round(dates.clock * 100, 3) : null,
      casingStart: casing ? casing.start : null,
      casingAfterLower: casing ? casing.seq['1/1'] : null,
      casingAfterUpper: casing ? casing.seq['0/1'] : null,
    };
    log.info('formules fusionnées', { person: p, ...(/** @type {object} */ (perPerson[p])) });
  }
  return { outputs, outputHash: hashJson(hashes), summary: { persons: perPerson } };
}

/** @type {import('./lib/runner').Step} */
const step = { id: '15', title: 'formulas', fingerprint, run };
module.exports = { ...step, formulasFile, readFormulas, compileFormulas, trainTexts, withFormulas };

if (require.main === module) cli(step);

'use strict';
/**
 * Step 14 (SPEC §21, §17.1, §20): bible lint + denylist.
 *   data/bibles/<personaId>.md → data/bibles/_lint.md and _lint.json (report: rule ids, sections, counts — never the
 *   bibles' text), and data/safety/denylist.json (§20 Denylist): `byPerson[personId]` = every bible's "## À éviter"
 *   terms, `global` = the list of data/bibles/_global.md (optional, same list syntax). Files starting with "_" are not
 *   bibles. Bibles are parsed by src/persona/bible.js exactly as the runtime reads them; the checks are in
 *   bible/lint.js. The frequency of each term on real train messages is measured when the corpus is there (a common
 *   word in "À éviter" would silence every bot).
 * The denylist is written whenever there is at least one bible or a global list (even with lint errors: the terms
 * are safety terms); with neither, an existing denylist is left untouched. `--strict` fails the step on lint errors
 * (after writing the report).
 */
const fs = require('node:fs');
const path = require('node:path');
const { DenylistSchema, parseOrThrow } = require('../../src/data/schemas');
const { stripBom } = require('../../src/config/load');
const {
  baseSources, codeHash, hashFile, hashJson, readJsonIfExists, readManifest, writeJson, writeFileAtomic,
} = require('./lib/common');
const { openCorpus } = require('./lib/corpus');
const { safetySources } = require('./06-lexicon');
const { wp8Paths, personasOf } = require('./persona/shared');
const { biblePaths, readFacts } = require('./bible/shared');
const Lint = require('./bible/lint');
const { cli } = require('./lib/runner');

/** @typedef {import('./lib/runner').StepContext} StepContext */
/** @typedef {import('./lib/runner').Fingerprint} Fingerprint */
/** @typedef {import('../../src/types').Denylist} Denylist */
/** @typedef {import('./bible/lint').LintResult} LintResult */
/** @typedef {import('./bible/lint').Issue} Issue */

/** Real messages sampled for the term-frequency check. */
const SAMPLE = 40_000;

/** Bible files of the data dir (not the "_*" files), sorted. @param {string} dir */
function bibleFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.md') && !f.startsWith('_')).sort();
}

/** @param {StepContext} ctx @returns {Fingerprint} */
function fingerprint(ctx) {
  const dataDir = ctx.args.dataDir;
  const B = biblePaths(dataDir);
  const src = path.join(__dirname, '..', '..', 'src');
  const inputs = {
    bibles: bibleFiles(B.biblesDir).map((f) => [f, hashFile(path.join(B.biblesDir, f))]),
    global: hashFile(B.global),
    facts: hashFile(B.facts),
    people: hashFile(ctx.paths.people),
    split: hashFile(ctx.paths.split),
    corpus: readManifest(dataDir, '04')?.outputHash ?? null,
    params: { SAMPLE, freq: Lint.TERM_FREQ },
    code: codeHash(baseSources(__filename, path.join(__dirname, '06-lexicon.js'), path.join(__dirname, 'persona', 'shared.js'),
      ...['lint.js', 'themes.js', 'dossier.js', 'shared.js'].map((f) => path.join(__dirname, 'bible', f)),
      ...['persona/bible.js', 'persona/styleCard.js', 'post/score.js'].map((f) => path.join(src, ...f.split('/'))),
      ...safetySources())),
  };
  return { hash: hashJson(inputs), inputs };
}

/**
 * Up to SAMPLE train messages of humans (every k-th row), or [] when there is no corpus.
 * @param {StepContext} ctx
 * @returns {string[]}
 */
function sampleTexts(ctx) {
  if (!fs.existsSync(ctx.paths.corpus)) return [];
  const db = openCorpus(ctx.paths.corpus, { readOnly: true });
  try {
    const where = "split = 'train' AND author_kind = 'human' AND is_command = 0 AND length(text) > 0";
    const total = Number(db.get(`SELECT count(*) AS n FROM messages WHERE ${where}`)?.n ?? 0);
    if (!total) return [];
    const k = Math.max(1, Math.ceil(total / SAMPLE));
    return db.all(`SELECT text FROM messages WHERE ${where} AND (rowid % ?) = 0 LIMIT ?`, k, SAMPLE).map((r) => String(r.text));
  } finally {
    db.close();
  }
}

/**
 * @param {StepContext} ctx
 * @param {Fingerprint} _fp
 */
async function run(ctx, _fp) {
  const { log } = ctx;
  const dataDir = ctx.args.dataDir;
  const B = biblePaths(dataDir);
  const W = wp8Paths(dataDir);
  const peopleJson = readJsonIfExists(ctx.paths.people);
  if (!peopleJson) throw new Error('identity/people.json absent : relancez l\'étape 02');
  const personas = personasOf(peopleJson);
  /** @type {any[]} */
  const persons = peopleJson.persons ?? [];
  const personIds = new Set(persons.map((p) => String(p.personId)));
  const split = readJsonIfExists(ctx.paths.split);
  const trainEnd = split?.trainEnd ? String(split.trainEnd) : null;
  const facts = readFacts(B.facts);

  // ── read every bible and the global list, collect the terms first (the content check uses all of them)
  const files = bibleFiles(B.biblesDir);
  const known = new Set(personas.map((x) => x.personaId));
  /** @type {Map<string, string>} personaId → text */
  const texts = new Map();
  for (const f of files) texts.set(path.basename(f, '.md'), stripBom(fs.readFileSync(path.join(B.biblesDir, f), 'utf8')));
  const globalText = fs.existsSync(B.global) ? stripBom(fs.readFileSync(B.global, 'utf8')) : null;
  const sample = sampleTexts(ctx);
  const termFrequency = sample.length ? Lint.makeTermFrequency(sample) : undefined;
  log.info('lint des bibles : début', { bibles: texts.size, personas: personas.length, global: globalText !== null, sample: sample.length });

  /** @param {string} personaId @param {import('./bible/lint').LintContext['denylist']} denylist @param {boolean} withFreq */
  const contextOf = (personaId, denylist, withFreq) => {
    const p = persons.find((x) => x.personaId === personaId);
    return {
      personaId,
      person: p ? { personId: String(p.personId), firstName: String(p.firstName), pronoun: String(p.pronoun) } : null,
      personIds, trainEnd, facts: facts[personaId] ?? null, denylist,
      ...(withFreq && termFrequency ? { termFrequency } : {}),
    };
  };
  // first pass: terms only
  /** @type {Record<string, string[]>} */
  const byPerson = {};
  for (const [id, md] of texts) {
    const ctxP = contextOf(id, null, false);
    if (!ctxP.person) continue;
    const terms = Lint.lintBible(md, ctxP).terms;
    if (terms.length) byPerson[ctxP.person.personId] = [...new Set([...(byPerson[ctxP.person.personId] ?? []), ...terms])].sort();
  }
  /** @type {LintResult} */
  const globalRes = { personaId: '_global', parsed: globalText !== null, errors: [], warnings: [], terms: [], words: {}, quotes: 0 };
  if (globalText !== null) {
    try {
      globalRes.terms = Lint.itemsToTerms(Lint.parseGlobalList(globalText), { personaId: '_global', person: null, personIds, trainEnd, ...(termFrequency ? { termFrequency } : {}) }, globalRes);
    } catch (e) {
      globalRes.errors.push({ rule: 'front-matter', detail: `liste globale illisible : ${e instanceof Error ? e.message.split('\n')[0] : 'erreur'}` });
    }
  }
  /** @type {Denylist} */
  const denylist = parseOrThrow(DenylistSchema, {
    version: 1,
    global: [...new Set(globalRes.terms)].sort(),
    byPerson: Object.fromEntries(Object.keys(byPerson).sort().map((k) => [k, byPerson[k]])),
  }, 'safety/denylist.json');

  // second pass: the full lint, with every term
  /** @type {LintResult[]} */
  const results = [];
  for (const { personaId } of personas) {
    const md = texts.get(personaId);
    if (md === undefined) {
      results.push({
        personaId, parsed: false, errors: [{ rule: 'bible-absente', detail: `data/bibles/${personaId}.md n'existe pas` }],
        warnings: [], terms: [], words: {}, quotes: 0,
      });
      continue;
    }
    results.push(Lint.lintBible(md, contextOf(personaId, denylist, true)));
  }
  for (const id of texts.keys()) {
    if (!known.has(id)) results.push({ personaId: id, parsed: false, errors: [], warnings: [{ rule: 'bible-orpheline', detail: 'aucune persona de people.json ne porte cet id : fichier ignoré' }], terms: [], words: {}, quotes: 0 });
  }
  if (globalText !== null) results.push(globalRes);

  // ── outputs
  /** @type {Record<string, string>} */
  const outputs = {};
  const anyTerms = texts.size > 0 || globalText !== null;
  let denylistHash = null;
  if (anyTerms) {
    denylistHash = writeJson(W.denylist, denylist);
    outputs.denylist = W.denylist;
  }
  const errors = results.reduce((s, r) => s + r.errors.length, 0);
  const warnings = results.reduce((s, r) => s + r.warnings.length, 0);
  const report = {
    version: 1, trainEnd, frequencySample: sample.length,
    denylist: anyTerms ? { written: true, global: denylist.global.length, byPerson: Object.fromEntries(Object.entries(denylist.byPerson).map(([k, v]) => [k, v.length])) } : { written: false },
    totals: { bibles: texts.size, personas: personas.length, errors, warnings, clean: results.filter((r) => r.parsed && r.errors.length === 0 && r.personaId !== '_global').length },
    results: results.map((r) => ({ personaId: r.personaId, parsed: r.parsed, errors: r.errors, warnings: r.warnings, terms: r.terms.length, words: r.words, quotes: r.quotes })),
  };
  writeJson(B.lintJson, report);
  writeFileAtomic(B.lintReport, renderReport(report));
  outputs.report = B.lintReport;
  outputs.json = B.lintJson;
  log.info('lint des bibles : fin', { bibles: texts.size, clean: report.totals.clean, errors, warnings, denylist: anyTerms });
  if (errors > 0) log.warn('lint des bibles : erreurs à corriger (voir data/bibles/_lint.md)', { errors });
  if (ctx.args.strict && errors > 0) throw new Error(`${errors} erreur(s) de lint dans les bibles (data/bibles/_lint.md)`);
  return {
    outputs,
    outputHash: hashJson({ denylist: denylistHash, report: report.totals }),
    summary: { ...report.totals, denylist: report.denylist },
  };
}

/**
 * @param {{ trainEnd: string|null, frequencySample: number, denylist: Record<string, unknown>,
 *   totals: Record<string, number>, results: { personaId: string, parsed: boolean, errors: Issue[], warnings: Issue[], terms: number, words: Record<string, number>, quotes: number }[] }} r
 */
function renderReport(r) {
  const out = ['# Lint des bibles', '',
    `- Bibles : ${r.totals.bibles} pour ${r.totals.personas} personas ; propres : ${r.totals.clean} ; erreurs : ${r.totals.errors} ; avertissements : ${r.totals.warnings}.`,
    `- Fin du split d'entraînement : ${r.trainEnd ?? 'inconnue'} ; fréquence des termes « À éviter » mesurée sur ${r.frequencySample} vrais messages.`,
    `- Denylist : ${r.denylist.written ? `écrite (data/safety/denylist.json) — global ${r.denylist.global}, par personne ${JSON.stringify(r.denylist.byPerson)}` : 'non écrite (ni bible ni liste globale)'}.`,
    ''];
  for (const x of r.results) {
    const status = x.errors.length ? `✗ ${x.errors.length} erreur(s)` : x.parsed ? '✓' : '—';
    out.push(`## ${x.personaId} — ${status}${x.warnings.length ? `, ${x.warnings.length} avertissement(s)` : ''}`);
    if (x.parsed) {
      out.push(`- Mots : ${Object.entries(x.words).map(([k, v]) => `${k} ${v}`).join(' · ') || '—'} ; citations : ${x.quotes} ; termes « À éviter » : ${x.terms}.`);
    }
    for (const e of x.errors) out.push(`- ERREUR [${e.rule}]${e.section ? ` (${e.section})` : ''} : ${e.detail}`);
    for (const w of x.warnings) out.push(`- attention [${w.rule}]${w.section ? ` (${w.section})` : ''} : ${w.detail}`);
    out.push('');
  }
  return out.join('\n');
}

/** @type {import('./lib/runner').Step} */
const step = { id: '14', title: 'bible-lint', fingerprint, run };
module.exports = { ...step, bibleFiles, sampleTexts, renderReport, SAMPLE };

if (require.main === module) cli(step);

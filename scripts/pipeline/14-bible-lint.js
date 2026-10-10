'use strict';
/**
 * Step 14 (SPEC §21, §20; AMENDMENTS A10.3, A11.3): bible lint.
 *   data/bibles/<personaId>.md → data/bibles/_lint.md and _lint.json (report: rule ids, sections, counts — never the
 *   bibles' text). Files starting with "_" are not bibles. Bibles are parsed by src/persona/bible.js exactly as the
 *   runtime reads it; the checks are in bible/lint.js.
 * "## À éviter" is the writer's private notes (A10.3): never injected and no longer a denylist. The step still writes
 * data/safety/denylist.json (§20 shape) so that every reader finds the file, but EMPTY (no global term, no per-person
 * term): a stale list from before A10 can no longer block anything. It is written whenever there is at least one
 * bible; with none, an existing file is left untouched. A data/bibles/_global.md list (the old global denylist) is
 * ignored, with a warning. `--strict` fails the step on lint errors (after writing the report).
 */
const fs = require('node:fs');
const path = require('node:path');
const { DenylistSchema, parseOrThrow } = require('../../src/data/schemas');
const { stripBom } = require('../../src/config/load');
const { baseSources, codeHash, hashFile, hashJson, readJsonIfExists, writeJson, writeFileAtomic } = require('./lib/common');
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

/** The denylist written by the step (A10.3: nothing blocks). @type {Denylist} */
const EMPTY_DENYLIST = Object.freeze({ version: 1, global: [], byPerson: {} });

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
    code: codeHash(baseSources(__filename, path.join(__dirname, '06-lexicon.js'), path.join(__dirname, 'persona', 'shared.js'),
      ...['lint.js', 'themes.js', 'dossier.js', 'shared.js'].map((f) => path.join(__dirname, 'bible', f)),
      ...['persona/bible.js', 'persona/styleCard.js', 'post/score.js'].map((f) => path.join(src, ...f.split('/'))),
      ...safetySources())),
  };
  return { hash: hashJson(inputs), inputs };
}

/** @param {string} personaId @param {Issue[]} errors @param {Issue[]} [warnings] @returns {LintResult} */
const emptyResult = (personaId, errors, warnings = []) => ({ personaId, parsed: false, errors, warnings, notes: 0, rare: 0, words: {}, quotes: 0 });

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

  const files = bibleFiles(B.biblesDir);
  const known = new Set(personas.map((x) => x.personaId));
  /** @type {Map<string, string>} personaId → text */
  const texts = new Map();
  for (const f of files) texts.set(path.basename(f, '.md'), stripBom(fs.readFileSync(path.join(B.biblesDir, f), 'utf8')));
  const hasGlobal = fs.existsSync(B.global);
  log.info('lint des bibles : début', { bibles: texts.size, personas: personas.length });

  /** @type {LintResult[]} */
  const results = [];
  for (const { personaId } of personas) {
    const md = texts.get(personaId);
    if (md === undefined) {
      results.push(emptyResult(personaId, [{ rule: 'bible-absente', detail: `data/bibles/${personaId}.md n'existe pas` }]));
      continue;
    }
    const p = persons.find((x) => x.personaId === personaId);
    results.push(Lint.lintBible(md, {
      personaId,
      person: p ? { personId: String(p.personId), firstName: String(p.firstName), pronoun: String(p.pronoun) } : null,
      personIds, trainEnd, facts: facts[personaId] ?? null,
    }));
  }
  for (const id of texts.keys()) {
    if (!known.has(id)) results.push(emptyResult(id, [], [{ rule: 'bible-orpheline', detail: 'aucune persona de people.json ne porte cet id : fichier ignoré' }]));
  }
  if (hasGlobal) {
    results.push(emptyResult('_global', [], [{ rule: 'liste-globale-ignoree', detail: 'data/bibles/_global.md ignoré : plus aucune denylist (A10.3)' }]));
  }

  // ── outputs: the report, and the empty denylist when there is a bible
  /** @type {Record<string, string>} */
  const outputs = {};
  const written = texts.size > 0;
  let denylistHash = null;
  if (written) {
    denylistHash = writeJson(W.denylist, parseOrThrow(DenylistSchema, EMPTY_DENYLIST, 'safety/denylist.json'));
    outputs.denylist = W.denylist;
  }
  const errors = results.reduce((s, r) => s + r.errors.length, 0);
  const warnings = results.reduce((s, r) => s + r.warnings.length, 0);
  const report = {
    version: 2, trainEnd,
    denylist: { written, empty: true },
    totals: {
      bibles: texts.size, personas: personas.length, errors, warnings,
      clean: results.filter((r) => r.parsed && r.errors.length === 0).length,
      rare: results.reduce((s, r) => s + r.rare, 0),
    },
    results: results.map((r) => ({ personaId: r.personaId, parsed: r.parsed, errors: r.errors, warnings: r.warnings, notes: r.notes, rare: r.rare, words: r.words, quotes: r.quotes })),
  };
  writeJson(B.lintJson, report);
  writeFileAtomic(B.lintReport, renderReport(report));
  outputs.report = B.lintReport;
  outputs.json = B.lintJson;
  log.info('lint des bibles : fin', { bibles: texts.size, clean: report.totals.clean, errors, warnings, rare: report.totals.rare, denylist: written ? 'vide' : 'non écrite' });
  if (errors > 0) log.warn('lint des bibles : erreurs à corriger (voir data/bibles/_lint.md)', { errors });
  if (ctx.args.strict && errors > 0) throw new Error(`${errors} erreur(s) de lint dans les bibles (data/bibles/_lint.md)`);
  return {
    outputs,
    outputHash: hashJson({ denylist: denylistHash, report: report.totals }),
    summary: { ...report.totals, denylist: report.denylist },
  };
}

/**
 * @param {{ trainEnd: string|null, denylist: { written: boolean }, totals: Record<string, number>,
 *   results: { personaId: string, parsed: boolean, errors: Issue[], warnings: Issue[], notes: number, rare: number, words: Record<string, number>, quotes: number }[] }} r
 */
function renderReport(r) {
  const out = ['# Lint des bibles', '',
    `- Bibles : ${r.totals.bibles} pour ${r.totals.personas} personas ; propres : ${r.totals.clean} ; erreurs : ${r.totals.errors} ; avertissements : ${r.totals.warnings} ; entrées de lore [rare] : ${r.totals.rare}.`,
    `- Fin du split d'entraînement : ${r.trainEnd ?? 'inconnue'}.`,
    `- « À éviter » : notes privées, jamais injectées, sans effet de blocage (A10.3). Denylist : ${r.denylist.written ? 'écrite vide (data/safety/denylist.json)' : 'non écrite (aucune bible)'}.`,
    ''];
  for (const x of r.results) {
    const status = x.errors.length ? `✗ ${x.errors.length} erreur(s)` : x.parsed ? '✓' : '—';
    out.push(`## ${x.personaId} — ${status}${x.warnings.length ? `, ${x.warnings.length} avertissement(s)` : ''}`);
    if (x.parsed) {
      out.push(`- Mots : ${Object.entries(x.words).map(([k, v]) => `${k} ${v}`).join(' · ') || '—'} ; citations : ${x.quotes} ; lore [rare] : ${x.rare} ; notes « À éviter » : ${x.notes}.`);
    }
    for (const e of x.errors) out.push(`- ERREUR [${e.rule}]${e.section ? ` (${e.section})` : ''} : ${e.detail}`);
    for (const w of x.warnings) out.push(`- attention [${w.rule}]${w.section ? ` (${w.section})` : ''} : ${w.detail}`);
    out.push('');
  }
  return out.join('\n');
}

/** @type {import('./lib/runner').Step} */
const step = { id: '14', title: 'bible-lint', fingerprint, run };
module.exports = { ...step, bibleFiles, renderReport, EMPTY_DENYLIST };

if (require.main === module) cli(step);

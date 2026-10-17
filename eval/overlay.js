'use strict';
/**
 * G10: `eval/generate.js --overlay <dir>` — persona data files that override data/'s for ONE run only, so that variants
 * (a bible, a formula list, a stats file, a length knob) are generated without touching data/. The overlay folder uses the
 * same relative paths as data/:
 *   bibles/<personaId>.md                   a persona's bible
 *   stats/<personId>.json                    a person's stats (validated as any stats file)
 *   stats/<personId>.lexicon.json            a person's lexicon
 *   lexicon/formulas.json                    the formulas.json entries of some persons ({ "version": 1, "formulas": { "<personId>":
 *                                            [...] } }): those persons' formulas are replaced, measured on their TRAIN messages
 *                                            exactly as pipeline step 15 does (15-formulas.js withFormulas), the others untouched
 *   config.json                              { "personaScales": { "<personaId>": { … } } } only: merged over the run's config
 *                                            (each key given replaces the run config's for that persona: lengthShift…)
 * Anything else is refused (an error naming the path): never the safety files, the identity, an index, the global stats
 * or another config key — the floor and the paths hold in every run. The overlay's content hash goes into the run's
 * params (a run is never resumed with another overlay) and run.json lists the paths (never the content). Pure helpers
 * plus file reads; nothing here writes into data/.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { PersonaScalesSchema, GlobalConfigSchema, z } = require('../src/data/schemas');
const F = require('../scripts/pipeline/persona/formulas');

/** Step 15's helpers, required when an overlay holds formulas (eval/formulas.js and eval/style.js need only lexiconFileFor). */
const step15 = () => require('../scripts/pipeline/15-formulas');

/** @typedef {import('../src/types').GlobalConfig} GlobalConfig */
/** @typedef {import('../src/types').Lexicon} Lexicon */
/** @typedef {import('../src/main').DataLoader} DataLoader */

/** The engine's data loader (required lazily, as eval/generate.js does). @param {string} dir @returns {DataLoader} */
const createDataLoader = (dir) => require('../src/main').createDataLoader(dir);

/** The overlay paths allowed (relative, forward slashes). */
const OVERLAY_ALLOWED = Object.freeze([
  /^bibles\/[A-Za-z0-9][A-Za-z0-9_-]*\.md$/,
  /^stats\/[a-z0-9][a-z0-9_-]*(?:\.lexicon)?\.json$/,
  /^lexicon\/formulas\.json$/,
  /^config\.json$/,
]);

const OverlayConfigSchema = z.strictObject({
  personaScales: z.record(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/), PersonaScalesSchema),
});

/**
 * @typedef {object} Overlay
 * @property {string} dir  absolute
 * @property {string[]} files  relative paths, sorted
 * @property {string} hash  sha-256 of the paths and contents
 * @property {import('../scripts/pipeline/persona/formulas').FormulasFile|null} formulas
 * @property {Record<string, z.infer<typeof PersonaScalesSchema>>|null} personaScales
 */

/** @param {string} root @param {string} [sub] @returns {string[]} relative paths (forward slashes) */
function walk(root, sub = '') {
  /** @type {string[]} */
  const out = [];
  for (const e of fs.readdirSync(path.join(root, sub), { withFileTypes: true })) {
    const rel = sub ? `${sub}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(root, rel));
    else out.push(rel);
  }
  return out;
}

/**
 * Reads and checks an overlay folder (see the header).
 * @param {string} dir
 * @returns {Overlay}
 */
function readOverlay(dir) {
  const abs = path.resolve(dir);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error(`--overlay : dossier introuvable (${dir})`);
  const files = walk(abs).sort();
  const refused = files.filter((f) => !OVERLAY_ALLOWED.some((re) => re.test(f)));
  if (refused.length) throw new Error(`--overlay : fichiers non pris en charge : ${refused.join(', ')} (seulement bibles/<persona>.md, stats/<personne>.json, stats/<personne>.lexicon.json, lexicon/formulas.json, config.json avec personaScales)`);
  if (!files.length) throw new Error(`--overlay : dossier vide (${dir})`);
  const h = crypto.createHash('sha256');
  for (const f of files) h.update(`${f}\0`).update(fs.readFileSync(path.join(abs, f))).update('\0');
  const loader = createDataLoader(abs);
  /** @type {Overlay['formulas']} */
  let formulas = null;
  if (files.includes('lexicon/formulas.json')) {
    const r = F.FormulasFileSchema.safeParse(loader.readJson('lexicon/formulas.json'));
    if (!r.success) throw new Error(`--overlay : lexicon/formulas.json invalide : ${r.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).slice(0, 3).join(' ; ')}`);
    formulas = r.data;
  }
  /** @type {Overlay['personaScales']} */
  let personaScales = null;
  if (files.includes('config.json')) {
    const r = OverlayConfigSchema.safeParse(loader.readJson('config.json'));
    if (!r.success) throw new Error(`--overlay : config.json : seul « personaScales » est accepté (${r.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).slice(0, 3).join(' ; ')})`);
    personaScales = r.data.personaScales;
  }
  return { dir: abs, files, hash: h.digest('hex').slice(0, 16), formulas, personaScales };
}

/**
 * The run's config with the overlay's personaScales merged in (per persona, each key given replaces the config's).
 * @param {GlobalConfig} global @param {Overlay|null} overlay
 * @returns {GlobalConfig}
 */
function overlayGlobal(global, overlay) {
  if (!overlay?.personaScales) return global;
  /** @type {Record<string, any>} */
  const scales = { ...global.personaScales };
  for (const [id, entry] of Object.entries(overlay.personaScales)) scales[id] = { ...(scales[id] ?? {}), ...entry };
  return GlobalConfigSchema.parse({ ...global, personaScales: scales });
}

/**
 * A data loader reading the overlay's files first (same relative paths), data/'s otherwise; a person's lexicon gets the
 * overlay's formulas.json entries for that person (measured on their TRAIN messages: `trainOf`). Every read lexicon that
 * the overlay changed is recorded in `changedLexicons` (person id → lexicon) for the run's formula gate.
 * @param {DataLoader} base
 * @param {Overlay} overlay
 * @param {{ names: string, trainOf: (personIds: readonly string[]) => Map<string, string[]> }} o  names: F.namesSource of
 *   people.json; trainOf: the persons' TRAIN messages (15-formulas.js trainTexts on the corpus)
 * @returns {DataLoader & { changedLexicons: Map<string, Lexicon> }}
 */
function overlayLoader(base, overlay, o) {
  const own = createDataLoader(overlay.dir);
  const has = (/** @type {string} */ rel) => overlay.files.includes(rel.replace(/\\/g, '/'));
  /** @type {Map<string, Lexicon>} */
  const changedLexicons = new Map();
  const formulaPersons = Object.keys(overlay.formulas?.formulas ?? {});
  /** @type {Map<string, string[]>|null} */
  let train = null;
  return {
    changedLexicons,
    readJson: (rel) => {
      const norm = rel.replace(/\\/g, '/');
      const value = has(norm) ? own.readJson(norm) : base.readJson(rel);
      const m = /^stats\/([a-z0-9][a-z0-9_-]*)\.lexicon\.json$/.exec(norm);
      if (!m) return value;
      const personId = m[1];
      if (!formulaPersons.includes(personId)) {
        if (has(norm)) changedLexicons.set(personId, value);
        return value;
      }
      train ??= o.trainOf(formulaPersons);
      const lex = step15().withFormulas(value, /** @type {any} */ (overlay.formulas).formulas[personId], o.names, personId, train.get(personId) ?? []);
      changedLexicons.set(personId, lex);
      return lex;
    },
    readText: (rel) => (has(rel) ? own.readText(rel.replace(/\\/g, '/')) : base.readText(rel)),
    readGzipJson: (rel) => base.readGzipJson(rel),
    openSqlite: (rel) => base.openSqlite(rel),
  };
}

/**
 * The persons' TRAIN messages of a corpus, as step 15 measures formulas on them.
 * @param {{ prepare: (sql: string) => { iterate: (...a: any[]) => Iterable<any> } }} db
 * @returns {(personIds: readonly string[]) => Map<string, string[]>}
 */
const trainOfCorpus = (db) => (personIds) => step15().trainTexts(db, personIds).texts;

/**
 * Where a run keeps the lexicons its overlay changed (eval/formulas.js and eval/style.js read them for that run).
 * @param {string} runDir @param {string} personId
 */
const runLexiconFile = (runDir, personId) => path.join(runDir, 'overlay', 'stats', `${personId}.lexicon.json`);

/**
 * A person's lexicon file for a run: the one its overlay changed (runLexiconFile), else data/'s.
 * @param {string} dataDir @param {string} personId @param {string|null} [runDir]
 */
function lexiconFileFor(dataDir, personId, runDir = null) {
  const own = runDir ? runLexiconFile(runDir, personId) : null;
  return own && fs.existsSync(own) ? own : path.join(dataDir, 'stats', `${personId}.lexicon.json`);
}

module.exports = {
  readOverlay, overlayGlobal, overlayLoader, trainOfCorpus, runLexiconFile, lexiconFileFor, OVERLAY_ALLOWED, OverlayConfigSchema,
  namesSource: F.namesSource,
};

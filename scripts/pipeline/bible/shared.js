'use strict';
/**
 * Shared helpers of steps 13–14 (WP16): paths under data/bibles/, the optional hand-written facts file, the global
 * "À éviter" list, and the legacy v1 personas read from git (`git show cec17fc:data/personas/<id>.json.example`,
 * public history; read-only). The helpers live in scripts/pipeline/bible/, not in lib/: lib/ is part of the code hash
 * of steps 00–05.
 *
 * data/bibles/ (gitignored):
 *   <personaId>.md            the bibles (written by agents from the dossiers, reviewed by a human: H4)
 *   _inputs/                  step 13 output: one dossier per persona, _serveur.md, _consignes.md
 *   _facts.json               optional, hand-written: established facts per persona (notes shown in the dossier,
 *                             phrases the lint requires or refuses)
 *   _global.md                optional: the server-wide "## À éviter" list (same list syntax as a bible)
 *   _lint.md, _lint.json      step 14 report
 */
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { REPO_ROOT, readJsonIfExists } = require('../lib/common');

/** The commit the legacy v1 persona examples are read from (SPEC §1 branch rules, WP0 report). */
const LEGACY_COMMIT = 'cec17fc';

/** @param {string} dataDir */
function biblePaths(dataDir) {
  const dir = path.join(dataDir, 'bibles');
  return {
    biblesDir: dir,
    inputsDir: path.join(dir, '_inputs'),
    facts: path.join(dir, '_facts.json'),
    global: path.join(dir, '_global.md'),
    lintReport: path.join(dir, '_lint.md'),
    lintJson: path.join(dir, '_lint.json'),
  };
}

/** @param {string} dataDir @param {string} personaId */
const bibleFile = (dataDir, personaId) => path.join(dataDir, 'bibles', `${personaId}.md`);

/**
 * @typedef {object} PersonaFacts
 * @property {string[]} notes  shown in the dossier ("Fait établi : …")
 * @property {string[]} mustContain  literal (case and accents ignored) or "/regex/flags": must appear in the injected content
 * @property {string[]} mustNotContain  same syntax: must not appear anywhere in the injected content
 * @property {boolean} strictPronoun  the opposite pronoun in the persona's own sections is an error, not a warning
 */

/** @param {unknown} v @param {string} what */
function stringList(v, what) {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new Error(`bibles/_facts.json : ${what} doit être une liste de textes`);
  return /** @type {string[]} */ (v);
}

/**
 * data/bibles/_facts.json → per persona facts (empty when the file does not exist). Format:
 *   { "version": 1, "personas": { "<personaId>": { "notes": [], "mustContain": [], "mustNotContain": [], "strictPronoun": false } } }
 * Errors name the file and the field, never the content.
 * @param {string} file
 * @returns {Record<string, PersonaFacts>}
 */
function readFacts(file) {
  const raw = readJsonIfExists(file);
  if (raw === null) return {};
  if (!raw || typeof raw !== 'object' || raw.version !== 1 || !raw.personas || typeof raw.personas !== 'object') {
    throw new Error('bibles/_facts.json : format attendu { "version": 1, "personas": { … } }');
  }
  /** @type {Record<string, PersonaFacts>} */
  const out = {};
  for (const [id, f] of Object.entries(/** @type {Record<string, any>} */ (raw.personas))) {
    if (!f || typeof f !== 'object') throw new Error(`bibles/_facts.json : persona ${id} : objet attendu`);
    const facts = {
      notes: stringList(f.notes, `${id}.notes`),
      mustContain: stringList(f.mustContain, `${id}.mustContain`),
      mustNotContain: stringList(f.mustNotContain, `${id}.mustNotContain`),
      strictPronoun: f.strictPronoun === true,
    };
    for (const p of [...facts.mustContain, ...facts.mustNotContain]) factTest(p, id);
    out[id] = facts;
  }
  return out;
}

/** @param {string} s */
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A facts pattern → a test on a text: "/body/flags" as is, or a literal matched as whole words, case and accents
 * ignored.
 * @param {string} p
 * @param {string} [where] persona id, for the error message
 * @returns {(text: string) => boolean}
 */
function factTest(p, where = '?') {
  const m = /^\/(.+)\/([a-z]*)$/s.exec(p);
  if (m) {
    /** @type {RegExp} */
    let re;
    try {
      re = new RegExp(m[1], m[2].replace(/g/g, ''));
    } catch {
      throw new Error(`bibles/_facts.json : persona ${where} : expression régulière invalide`);
    }
    return (text) => re.test(text);
  }
  const fold = (/** @type {string} */ s) => s.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(fold(p).trim()).replace(/\s+/g, '\\s+')}(?![\\p{L}\\p{N}])`, 'u');
  return (text) => re.test(fold(text));
}

/**
 * Reads the legacy v1 persona example of a persona id from git (null when git, the commit or the file is missing).
 * @param {string} [repoRoot]
 * @param {string} [commit]
 * @returns {(personaId: string) => string|null}
 */
function gitLegacyReader(repoRoot = REPO_ROOT, commit = LEGACY_COMMIT) {
  /** @type {Map<string, string|null>} */
  const cache = new Map();
  return (personaId) => {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(personaId)) return null;
    if (cache.has(personaId)) return cache.get(personaId) ?? null;
    /** @type {string|null} */
    let text = null;
    try {
      text = execFileSync('git', ['-C', repoRoot, 'show', `${commit}:data/personas/${personaId}.json.example`], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000, windowsHide: true,
      });
    } catch {
      text = null;
    }
    cache.set(personaId, text);
    return text;
  };
}

module.exports = { LEGACY_COMMIT, biblePaths, bibleFile, readFacts, factTest, gitLegacyReader };

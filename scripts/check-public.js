#!/usr/bin/env node
'use strict';
/**
 * Pre-commit guard for the public repo (SPEC §21). Fails when a staged file:
 * - is under data/ and is not an *.example;
 * - contains something shaped like a Discord token or an API-key-like value (≥ 24 alphanumeric chars);
 * - contains a real Discord id found in the local (gitignored) data files.
 * Never prints the offending value, only the file, the line and the reason.
 *
 *   node scripts/check-public.js            scan the staged files (what the hook runs)
 *   node scripts/check-public.js --all      scan every committable file (tracked or not ignored), working tree
 *   node scripts/check-public.js --install  install it as .git/hooks/pre-commit (npm run hooks)
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DISCORD_TOKEN = /[MNO][\w-]{23,27}\.[\w-]{6}\.[\w-]{27,40}/;
const API_KEY_LIKE = /(?:api[_-]?key|apikey|secret|token|password)["']?\s*[:=]\s*["']?[A-Za-z0-9]{24,}/i;
const SNOWFLAKE = /\b\d{15,21}\b/g;
/** A long run of letters and digits in a file name; a key if it mixes lower case, upper case and digits. */
const LONG_ALNUM = /[A-Za-z0-9]{32,}/g;
const HOOK_MARK = '# check-public (personas-bots)';

/** @param {string} run */
function looksLikeKey(run) {
  return /[a-z]/.test(run) && /[A-Z]/.test(run) && /\d/.test(run);
}

/**
 * The path as it may be printed: token- or key-shaped parts of a file name (a key once ended up in a
 * file name, SPEC §0.1) are replaced by "…".
 * @param {string} relPath
 */
function displayPath(relPath) {
  return relPath
    .replace(new RegExp(DISCORD_TOKEN.source, 'g'), '…')
    .replace(LONG_ALNUM, (run) => (looksLikeKey(run) ? '…' : run));
}

/**
 * @param {string} relPath repo-relative, forward slashes
 * @returns {string|null} reason
 */
function checkPath(relPath) {
  if (relPath.startsWith('data/') && !relPath.endsWith('.example')) {
    return 'fichier sous data/ (seuls les *.example sont publics)';
  }
  if (DISCORD_TOKEN.test(relPath)) return 'nom de fichier qui ressemble à un token Discord';
  if ([...relPath.matchAll(LONG_ALNUM)].some((m) => looksLikeKey(m[0]))) return 'nom de fichier qui ressemble à une clé d’API';
  return null;
}

/**
 * @param {string} text
 * @param {Set<string>} realIds Discord ids from the local private data
 * @param {RegExp|null} [realNames]  G9 review (A7.11): the persons' real first names, person / persona ids and aliases
 *   (loadRealNames, folded), matched as whole words on the folded line
 * @returns {{ line: number, reason: string }[]}
 */
function scanContent(text, realIds, realNames = null) {
  /** @type {{ line: number, reason: string }[]} */
  const found = [];
  text.split(/\r?\n/).forEach((l, i) => {
    if (DISCORD_TOKEN.test(l)) found.push({ line: i + 1, reason: 'ressemble à un token Discord' });
    if (API_KEY_LIKE.test(l)) found.push({ line: i + 1, reason: 'ressemble à une clé d’API' });
    for (const m of l.matchAll(SNOWFLAKE)) {
      if (realIds.has(m[0])) {
        found.push({ line: i + 1, reason: 'contient un vrai identifiant Discord (présent dans data/)' });
        break;
      }
    }
    // the package's "author" field is the project's author by design (A8.13), not a persona
    if (realNames && !AUTHOR_FIELD.test(l) && realNames.test(foldName(l))) {
      found.push({ line: i + 1, reason: 'contient un vrai prénom, pseudo ou id de persona (A7.11 : noms synthétiques seulement)' });
    }
  });
  return found;
}

/** G9 review: lowercase, accents and curly apostrophes folded (names are compared folded). @param {unknown} s */
const foldName = (s) => String(s ?? '').normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase().replace(/’/g, "'");

/** G9 review: names shorter than this are not checked (two letters match ordinary words). */
const NAME_MIN = 3;
/** G9 review: a package.json "author" line (A8.13: the project's author stays as is). */
const AUTHOR_FIELD = /^\s*"author"\s*:/;

/**
 * G9 review (A7.11: committed comments, tests and fixtures name nobody real — the G9 comments cited the diag reports by
 * persona handle): the real names known locally — every person's first name, person id, persona id and alias of
 * data/identity/people.json (≥ NAME_MIN characters) — as one whole-word matcher on folded text; null without the file.
 * @param {string} dataDir
 * @returns {RegExp|null}
 */
function loadRealNames(dataDir) {
  /** @type {Set<string>} */
  const names = new Set();
  try {
    const text = fs.readFileSync(path.join(dataDir, 'identity', 'people.json'), 'utf8');
    const people = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    for (const p of people.persons ?? []) {
      const aliases = (p.aliases ?? []).map((/** @type {any} */ a) => (typeof a === 'string' ? a : a?.a));
      for (const n of [p.firstName, p.personId, p.personaId, ...aliases]) {
        const k = foldName(n).trim();
        if (k.length >= NAME_MIN) names.add(k);
      }
    }
  } catch {
    return null;
  }
  if (!names.size) return null;
  const alt = [...names].sort((a, b) => b.length - a.length).map((n) => n.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&').replace(/\s+/g, '\\s+')).join('|');
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${alt})(?![\\p{L}\\p{N}_])`, 'u');
}

/**
 * Every id-shaped string in a JSON value.
 * @param {unknown} v
 * @param {Set<string>} out
 */
function collectIds(v, out) {
  if (typeof v === 'string') {
    for (const m of v.matchAll(SNOWFLAKE)) out.add(m[0]);
  } else if (Array.isArray(v)) {
    for (const x of v) collectIds(x, out);
  } else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      collectIds(k, out);
      collectIds(x, out);
    }
  }
}

/**
 * Real ids known locally: people files, persona configs (botUserId), global configs (guildId, ownerIds).
 * @param {string} dataDir
 */
function loadRealIds(dataDir) {
  /** @type {Set<string>} */
  const ids = new Set();
  const dirs = [dataDir, path.join(dataDir, 'personas'), path.join(dataDir, 'identity')];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const text = fs.readFileSync(path.join(dir, f), 'utf8');
        collectIds(JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text), ids);
      } catch {
        // unreadable private file: nothing to compare against
      }
    }
  }
  return ids;
}

/** @param {string[]} args @param {string} [cwd] */
function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 });
}

/** @param {Buffer} buf */
function isBinary(buf) {
  return buf.subarray(0, 8000).includes(0);
}

/**
 * @param {{ paths: string[], read: (p: string) => Buffer|null, realIds: Set<string>, realNames?: RegExp|null }} o
 * @returns {string[]} one message per problem
 */
function findViolations({ paths, read, realIds, realNames = null }) {
  /** @type {string[]} */
  const problems = [];
  for (const p of paths) {
    const shown = displayPath(p);
    const reason = checkPath(p);
    if (reason) problems.push(`${shown} : ${reason}`);
    const buf = read(p);
    if (!buf || isBinary(buf)) continue;
    for (const f of scanContent(buf.toString('utf8'), realIds, realNames)) problems.push(`${shown}:${f.line} : ${f.reason}`);
  }
  return problems;
}

/** @param {string} top */
function install(top) {
  const hooksDir = path.resolve(top, git(['rev-parse', '--git-path', 'hooks'], top).toString().trim());
  const hook = path.join(hooksDir, 'pre-commit');
  if (fs.existsSync(hook) && !fs.readFileSync(hook, 'utf8').includes(HOOK_MARK)) {
    console.error(`${hook} existe déjà et n'a pas été installé par ce script : rien n'est modifié.`);
    process.exitCode = 1;
    return;
  }
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.writeFileSync(hook, `#!/bin/sh\n${HOOK_MARK}: refuse secrets and private data\nexec node scripts/check-public.js\n`, { mode: 0o755 });
  console.log(`hook pre-commit installé : ${path.relative(top, hook)}`);
}

function main() {
  const args = new Set(process.argv.slice(2));
  // The repo this script lives in, whatever the current directory.
  const top = git(['rev-parse', '--show-toplevel'], path.join(__dirname, '..')).toString().trim();
  if (args.has('--install')) return install(top);

  const all = args.has('--all');
  const listed = all
    ? git(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], top)
    : git(['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR'], top);
  const paths = listed.toString('utf8').split('\0').filter(Boolean);
  /** @param {string} p */
  const read = (p) => {
    if (!all) return git(['show', `:${p}`], top);
    const file = path.join(top, p);
    return fs.existsSync(file) ? fs.readFileSync(file) : null;
  };
  const problems = findViolations({ paths, read, realIds: loadRealIds(path.join(top, 'data')), realNames: loadRealNames(path.join(top, 'data')) });
  if (problems.length) {
    console.error(`check-public : ${problems.length} problème(s), commit refusé :`);
    for (const p of problems) console.error(`  ${p}`);
    process.exitCode = 1;
  } else {
    console.log(`check-public : ${paths.length} fichier(s) vérifié(s), rien à signaler.`);
  }
}

if (require.main === module) main();

module.exports = { checkPath, displayPath, scanContent, findViolations, collectIds, loadRealIds, loadRealNames, foldName, DISCORD_TOKEN, API_KEY_LIKE };

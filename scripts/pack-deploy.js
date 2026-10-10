#!/usr/bin/env node
'use strict';
/**
 * `npm run data:pack` (SPEC §21): data/deploy.tar, what the production server's DATA_DIR needs and nothing else:
 *   config*.json, personas/, identity/people.json, stats/ (the shared `_*` files and the files of the persons who
 *   have a bot), index/*.sqlite (production indexes, not index/eval/), models/, gifs/, bibles/*.md, safety/
 * Never corpus/, eval/, sim/, cache/, state/, .manifests/, nor the committed *.example files.
 * The tar (POSIX ustar, built-ins only) also carries .deploy-manifest.json (path, bytes, sha1 of every file).
 * SQLite files still in WAL mode are checkpointed first, so each packed file is complete.
 * The pack holds secrets (config.json, personas/*.json): it is written next to the data, its content is never printed.
 *   node scripts/pack-deploy.js [--data <dir>] [--out <file>]
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DEFAULT_DATA = path.join(__dirname, '..', 'data');
const BLOCK = 512;

/**
 * @typedef {object} Rule
 * @property {string} group
 * @property {(rel: string) => boolean} test  rel = path relative to the data dir, "/" separators
 */

/** @type {readonly Rule[]} */
const RULES = Object.freeze([
  { group: 'config', test: (r) => /^config(?:-[\w.-]+)?\.json$/.test(r) },
  { group: 'personas', test: (r) => /^personas\/[^/]+$/.test(r) },
  { group: 'identity', test: (r) => r === 'identity/people.json' },
  { group: 'stats', test: (r) => /^stats\/[^/]+$/.test(r) },
  { group: 'index', test: (r) => /^index\/[^/]+\.sqlite$/.test(r) },
  { group: 'models', test: (r) => /^models\/.+/.test(r) },
  { group: 'gifs', test: (r) => /^gifs\/[^/]+\.json$/.test(r) },
  // bibles/_*.md (lint report, global avoid-list source) are pipeline files, not runtime ones (WP16 review)
  { group: 'bibles', test: (r) => /^bibles\/[^/_][^/]*\.md$/.test(r) },
  { group: 'safety', test: (r) => /^safety\/.+/.test(r) },
]);
/** Never packed, whatever the rules say. */
const NEVER = /^(?:corpus|eval|sim|cache|state|\.manifests)\/|\.example$|\.tmp-\d+$|-(?:wal|shm|journal)$|(?:^|\/)deploy\.tar$/;

/** @param {string} dir @param {string} [base] @returns {string[]} */
function walk(dir, base = '') {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) return walk(path.join(dir, e.name), rel);
    return e.isFile() ? [rel] : [];
  });
}

/**
 * Person ids that have a bot (people.json `personaId`), or null when people.json is absent or unreadable (then every
 * per-person stats file is packed).
 * @param {string} dataDir
 * @returns {Set<string>|null}
 */
function personaPersons(dataDir) {
  try {
    const people = JSON.parse(fs.readFileSync(path.join(dataDir, 'identity', 'people.json'), 'utf8').replace(/^﻿/, ''));
    if (!Array.isArray(people?.persons)) return null;
    return new Set(people.persons.filter((/** @type {any} */ p) => typeof p?.personaId === 'string' && p.personaId)
      .map((/** @type {any} */ p) => String(p.personId)));
  } catch {
    return null;
  }
}

/**
 * The files of the pack, sorted, with their group. Data minimization: the per-person files of stats/ (stats, lexicon,
 * char LM) are packed only for the persons who have a bot — the runtime reads nothing else of a person without one;
 * the shared `_*` files always go.
 * @param {string} dataDir
 * @returns {{ rel: string, group: string }[]}
 */
function selectFiles(dataDir) {
  const withBot = personaPersons(dataDir);
  /** @type {{ rel: string, group: string }[]} */
  const out = [];
  for (const rel of walk(dataDir).sort()) {
    if (NEVER.test(rel)) continue;
    const rule = RULES.find((r) => r.test(rel));
    if (!rule) continue;
    const person = rule.group === 'stats' ? /^stats\/([^/._][^/.]*)\./.exec(rel)?.[1] : undefined;
    if (person && withBot && !withBot.has(person)) continue;
    out.push({ rel, group: rule.group });
  }
  return out;
}

/**
 * A SQLite file still in WAL mode is folded back into one file (checkpoint + rollback journal).
 * @param {string} file
 */
function settleSqlite(file) {
  if (!fs.existsSync(`${file}-wal`)) return false;
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.exec('PRAGMA journal_mode = DELETE');
  } finally {
    db.close();
  }
  return true;
}

/**
 * @param {Buffer} buf @param {string} s @param {number} off @param {number} len
 */
function put(buf, s, off, len) {
  Buffer.from(s, 'utf8').copy(buf, off, 0, len);
}

/** @param {number} n @param {number} width digits */
const octal = (n, width) => `${n.toString(8).padStart(width, '0')}\0`;

/**
 * One ustar header block.
 * @param {string} name "a/b.json" or "a/" for a directory
 * @param {{ size: number, mtime: number, dir?: boolean }} o
 */
function header(name, o) {
  const buf = Buffer.alloc(BLOCK, 0);
  let nm = name;
  let prefix = '';
  if (Buffer.byteLength(nm) > 100) {
    const cut = nm.lastIndexOf('/', nm.length - 2);
    prefix = nm.slice(0, cut);
    nm = nm.slice(cut + 1);
    if (Buffer.byteLength(nm) > 100 || Buffer.byteLength(prefix) > 155) throw new Error(`chemin trop long pour tar : ${name}`);
  }
  put(buf, nm, 0, 100);
  put(buf, octal(o.dir ? 0o755 : 0o644, 7), 100, 8);
  put(buf, octal(0, 7), 108, 8);
  put(buf, octal(0, 7), 116, 8);
  put(buf, octal(o.dir ? 0 : o.size, 11), 124, 12);
  put(buf, octal(Math.max(0, Math.floor(o.mtime)), 11), 136, 12);
  put(buf, '        ', 148, 8);
  put(buf, o.dir ? '5' : '0', 156, 1);
  put(buf, 'ustar\0', 257, 6);
  put(buf, '00', 263, 2);
  put(buf, 'node', 265, 32);
  put(buf, 'node', 297, 32);
  put(buf, prefix, 345, 155);
  let sum = 0;
  for (const b of buf) sum += b;
  put(buf, `${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return buf;
}

/**
 * Writes a tar of `files` (paths relative to `root`), plus extra in-memory entries, to `out` (temp file + rename).
 * @param {string} root
 * @param {readonly string[]} files
 * @param {string} out
 * @param {{ extra?: { rel: string, data: Buffer|(() => Buffer) }[], onFile?: (rel: string, bytes: number, sha1: string) => void }} [o]
 *   extra: in-memory entries written after the files (a function is called then, e.g. a manifest of the files)
 */
function writeTar(root, files, out, o = {}) {
  const tmp = `${out}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, 'w');
  try {
    const dirs = new Set();
    /** @param {string} rel */
    const ensureDirs = (rel) => {
      const parts = rel.split('/').slice(0, -1);
      for (let i = 1; i <= parts.length; i++) {
        const d = `${parts.slice(0, i).join('/')}/`;
        if (dirs.has(d)) continue;
        dirs.add(d);
        fs.writeSync(fd, header(d, { size: 0, mtime: Date.now() / 1000, dir: true }));
      }
    };
    const chunk = Buffer.alloc(1 << 20);
    for (const rel of files) {
      const abs = path.join(root, ...rel.split('/'));
      const st = fs.statSync(abs);
      ensureDirs(rel);
      fs.writeSync(fd, header(rel, { size: st.size, mtime: st.mtimeMs / 1000 }));
      const h = crypto.createHash('sha1');
      const src = fs.openSync(abs, 'r');
      let copied = 0;
      try {
        for (;;) {
          const n = fs.readSync(src, chunk, 0, chunk.length, null);
          if (n <= 0) break;
          fs.writeSync(fd, chunk, 0, n);
          h.update(chunk.subarray(0, n));
          copied += n;
        }
      } finally {
        fs.closeSync(src);
      }
      if (copied !== st.size) throw new Error(`fichier modifié pendant l'archivage : ${rel}`);
      const pad = (BLOCK - (copied % BLOCK)) % BLOCK;
      if (pad) fs.writeSync(fd, Buffer.alloc(pad));
      o.onFile?.(rel, copied, h.digest('hex'));
    }
    for (const e of o.extra ?? []) {
      const data = typeof e.data === 'function' ? e.data() : e.data;
      ensureDirs(e.rel);
      fs.writeSync(fd, header(e.rel, { size: data.length, mtime: Date.now() / 1000 }));
      fs.writeSync(fd, data);
      const pad = (BLOCK - (data.length % BLOCK)) % BLOCK;
      if (pad) fs.writeSync(fd, Buffer.alloc(pad));
    }
    fs.writeSync(fd, Buffer.alloc(BLOCK * 2));
  } finally {
    fs.closeSync(fd);
  }
  fs.rmSync(out, { force: true });
  fs.renameSync(tmp, out);
}

/**
 * @param {{ dataDir?: string, out?: string, log?: (line: string) => void }} [o]
 * @returns {{ out: string, files: number, bytes: number, groups: Record<string, number>, warnings: string[] }}
 */
function pack(o = {}) {
  const dataDir = path.resolve(o.dataDir ?? DEFAULT_DATA);
  const out = path.resolve(o.out ?? path.join(dataDir, 'deploy.tar'));
  const log = o.log ?? (() => {});
  if (!fs.existsSync(dataDir)) throw new Error(`dossier de données introuvable : ${dataDir}`);
  const files = selectFiles(dataDir);
  for (const f of files) if (f.rel.endsWith('.sqlite') && settleSqlite(path.join(dataDir, f.rel))) log(`WAL replié : ${f.rel}`);
  /** @type {Record<string, number>} */
  const groups = {};
  for (const f of files) groups[f.group] = (groups[f.group] ?? 0) + 1;

  /** @type {string[]} */
  const warnings = [];
  const rels = new Set(files.map((f) => f.rel));
  const personaIds = files.filter((f) => f.group === 'personas' && f.rel.endsWith('.json')).map((f) => path.basename(f.rel, '.json'));
  for (const id of personaIds) {
    for (const need of [`index/${id}.sqlite`, `gifs/${id}.json`, `bibles/${id}.md`]) if (!rels.has(need)) warnings.push(`absent : ${need}`);
  }
  for (const need of ['identity/people.json', 'stats/_global.json', 'stats/_server.charlm.json.gz', 'models/turntaking.json', 'safety/denylist.json']) {
    if (!rels.has(need)) warnings.push(`absent : ${need}`);
  }

  /** @type {{ path: string, bytes: number, sha1: string }[]} */
  const manifest = [];
  writeTar(dataDir, files.map((f) => f.rel), out, {
    onFile: (rel, bytes, sha1) => manifest.push({ path: rel, bytes, sha1 }),
    extra: [{
      rel: '.deploy-manifest.json',
      data: () => Buffer.from(`${JSON.stringify({ version: 1, builtAt: new Date().toISOString(), files: manifest }, null, 2)}\n`),
    }],
  });
  const bytes = manifest.reduce((s, f) => s + f.bytes, 0);
  return { out, files: files.length, bytes, groups, warnings };
}

/** @param {readonly string[]} argv */
function parseArgs(argv) {
  /** @type {{ dataDir?: string, out?: string }} */
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i + 1];
    if (argv[i] === '--data' && v) a.dataDir = argv[++i];
    else if (argv[i] === '--out' && v) a.out = argv[++i];
    else throw new Error(`argument inconnu : ${argv[i]}`);
  }
  return a;
}

if (require.main === module) {
  try {
    const res = pack({ ...parseArgs(process.argv.slice(2)), log: (l) => console.log(l) });
    for (const w of res.warnings) console.warn(`attention : ${w}`);
    console.log(`data:pack : ${res.files} fichiers, ${(res.bytes / 1e6).toFixed(1)} Mo → ${res.out}`);
    console.log(`  ${Object.entries(res.groups).map(([g, n]) => `${g} ${n}`).join(' · ')}`);
  } catch (e) {
    console.error(`data:pack : échec : ${/** @type {Error} */ (e).message}`);
    process.exitCode = 1;
  }
}

module.exports = { pack, selectFiles, personaPersons, writeTar, header, settleSqlite, RULES, NEVER };

'use strict';
/**
 * Thin node:sqlite wrapper (SPEC §0.2 C8, §2, §24): WAL, a statement cache, synchronous transactions,
 * versioned migrations recorded in `schema_migrations`, and a startup self-test proving that FTS5 with
 * `remove_diacritics 2` and the JSON functions work. Kept small on purpose so that `better-sqlite3` can drop in.
 *
 * - `openDatabase(file, o)`: generic, usable by other packages (LLM cache, retrieval index, corpus).
 * - `openDb(file, o)`: the runtime store `data/state/runtime.sqlite` (§20), returned with its repositories.
 * - `openMemoryStore(o)`: the same store in memory, for the simulator and the tests.
 *
 * All calls are synchronous: a transaction runs inside one event-loop turn, so it is atomic for this process,
 * and `BEGIN IMMEDIATE` makes it atomic against other processes using the same file (e.g. scripts/why.js).
 */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { nullLogger } = require('../obs/log');
const { Store, MIGRATIONS } = require('./repos');

/** @typedef {import('../types').Logger} Logger */
/** @typedef {import('node:sqlite').SQLInputValue} SqlValue */
/** @typedef {SqlValue | Record<string, SqlValue>} SqlParam */
/** @typedef {Record<string, any>} Row  plain object (node:sqlite rows have a null prototype) */

/**
 * @typedef {object} Migration
 * @property {number} version  strictly increasing positive integer
 * @property {string} name
 * @property {string | ((db: Db) => void)} up  SQL script, or a function run inside the migration transaction
 */

/**
 * @typedef {object} OpenOptions
 * @property {Logger} [log]
 * @property {Migration[]} [migrations]
 * @property {boolean} [readOnly]  no migrations, no WAL switch (the file must exist)
 * @property {boolean} [selfTest]  default true
 * @property {number} [timeoutMs]  busy timeout, default 5000
 * @property {() => number} [now]  timestamps of applied migrations
 */

const MEMORY = ':memory:';

class Db {
  /**
   * @param {DatabaseSync} raw
   * @param {string} file
   * @param {boolean} [readOnly]
   */
  constructor(raw, file, readOnly = false) {
    this.raw = raw;
    this.file = file;
    this.readOnly = readOnly;
    /** @type {Map<string, import('node:sqlite').StatementSync>} */
    this._stmts = new Map();
    this._savepoint = 0;
  }

  get isMemory() {
    return this.file === MEMORY;
  }

  get isOpen() {
    return this.raw.isOpen;
  }

  /** @param {string} sql */
  prepare(sql) {
    let st = this._stmts.get(sql);
    if (!st) {
      st = this.raw.prepare(sql);
      this._stmts.set(sql, st);
    }
    return st;
  }

  /** @param {string} sql @param {...SqlParam} params @returns {Row|undefined} */
  get(sql, ...params) {
    const row = this.prepare(sql).get(.../** @type {any[]} */ (params));
    return row ? { ...row } : undefined;
  }

  /** @param {string} sql @param {...SqlParam} params @returns {Row[]} */
  all(sql, ...params) {
    return this.prepare(sql).all(.../** @type {any[]} */ (params)).map((r) => ({ ...r }));
  }

  /** @param {string} sql @param {...SqlParam} params @returns {{ changes: number, lastInsertRowid: number }} */
  run(sql, ...params) {
    const r = this.prepare(sql).run(.../** @type {any[]} */ (params));
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }

  /** Runs one or more statements without parameters. @param {string} sql */
  exec(sql) {
    this.raw.exec(sql);
  }

  /**
   * Runs `fn` in a transaction (a savepoint when nested) and returns its result; rolls back if it throws.
   * `fn` must be synchronous: an async function would commit before its awaits run.
   * @template T
   * @param {() => T} fn
   * @returns {T}
   */
  tx(fn) {
    const nested = this.raw.isTransaction;
    const sp = `pb_sp_${++this._savepoint}`;
    this.exec(nested ? `SAVEPOINT ${sp}` : 'BEGIN IMMEDIATE');
    try {
      const out = fn();
      if (out && typeof (/** @type {any} */ (out).then) === 'function') {
        throw new Error('Db.tx : la fonction doit être synchrone');
      }
      this.exec(nested ? `RELEASE ${sp}` : 'COMMIT');
      return out;
    } catch (e) {
      if (nested) {
        this.exec(`ROLLBACK TO ${sp}`);
        this.exec(`RELEASE ${sp}`);
      } else if (this.raw.isTransaction) {
        this.exec('ROLLBACK');
      }
      throw e;
    }
  }

  /** Highest applied migration version (0 for a fresh file). */
  schemaVersion() {
    const has = this.get("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'");
    if (!has) return 0;
    return Number(this.get('SELECT coalesce(max(version), 0) AS v FROM schema_migrations')?.v ?? 0);
  }

  /**
   * Applies the migrations newer than the file, each in its own transaction.
   * @param {Migration[]} migrations
   * @param {() => number} [now]
   * @returns {number[]} versions applied
   */
  migrate(migrations, now = Date.now) {
    checkMigrations(migrations);
    this.exec(`CREATE TABLE IF NOT EXISTS schema_migrations(
      version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)`);
    const current = this.schemaVersion();
    const latest = migrations.length ? migrations[migrations.length - 1].version : 0;
    if (current > latest) {
      throw new Error(`${path.basename(this.file)} : schéma v${current} plus récent que le code (v${latest}), mettez le code à jour`);
    }
    /** @type {number[]} */
    const applied = [];
    for (const m of migrations) {
      if (m.version <= current) continue;
      this.tx(() => {
        if (typeof m.up === 'string') this.exec(m.up);
        else m.up(this);
        this.run('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)', m.version, m.name, now());
      });
      applied.push(m.version);
    }
    if (applied.length) this.exec(`PRAGMA user_version = ${latest}`);
    return applied;
  }

  /** Cheap liveness probe (health endpoint). */
  ping() {
    return this.get('SELECT 1 AS ok')?.ok === 1;
  }

  /** Folds the WAL back into the main file (after retention). No-op in memory or read-only. */
  checkpoint() {
    if (!this.isMemory && !this.readOnly) this.get('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  /** Idempotent. */
  close() {
    if (!this.raw.isOpen) return;
    this._stmts.clear();
    try {
      this.exec('PRAGMA optimize');
    } catch {
      // read-only files cannot store statistics; closing matters more
    }
    this.raw.close();
  }
}

/** @param {Migration[]} migrations */
function checkMigrations(migrations) {
  let prev = 0;
  for (const m of migrations) {
    if (!Number.isInteger(m.version) || m.version <= prev) {
      throw new Error(`migrations : versions entières strictement croissantes attendues (${m.version} après ${prev})`);
    }
    prev = m.version;
  }
}

/**
 * Proves at startup that this SQLite build has what the engine relies on (§0.2 C8, §11.2, §24):
 * FTS5 with `unicode61 remove_diacritics 2` (accent-insensitive French search) and JSON1.
 * Uses a TEMP table, so it also works on read-only files and leaves nothing behind.
 * @param {Db} db
 */
function selfTest(db) {
  const version = String(db.get('SELECT sqlite_version() AS v')?.v);
  try {
    db.exec("CREATE VIRTUAL TABLE temp.pb_selftest USING fts5(t, tokenize = 'unicode61 remove_diacritics 2')");
    try {
      db.run('INSERT INTO temp.pb_selftest(t) VALUES (?)', 'Ça a été complètement ÉCLATÉ hier');
      for (const q of ['eclate', 'éclaté', 'ete', 'ca']) {
        const n = db.get('SELECT count(*) AS n FROM temp.pb_selftest WHERE pb_selftest MATCH ?', q)?.n;
        if (n !== 1) throw new Error(`la requête « ${q} » ne trouve pas le texte accentué`);
      }
    } finally {
      db.exec('DROP TABLE IF EXISTS temp.pb_selftest');
    }
    const j = db.get(`SELECT json_extract('{"a":["x"]}', '$.a[0]') AS v,
      (SELECT count(*) FROM json_each('["1","2"]')) AS n`);
    if (j?.v !== 'x' || j?.n !== 2) throw new Error('fonctions JSON absentes');
  } catch (e) {
    throw new Error(`SQLite ${version} inutilisable (FTS5 remove_diacritics 2 / JSON) : ${/** @type {Error} */ (e).message}`);
  }
  return { sqlite: version };
}

/**
 * Opens (and creates, unless read-only) a SQLite file with the engine's pragmas, migrations and self-test.
 * @param {string} file path, or ':memory:'
 * @param {OpenOptions} [o]
 * @returns {Db}
 */
function openDatabase(file, { migrations = [], readOnly = false, selfTest: doSelfTest = true, timeoutMs = 5000, now = Date.now } = {}) {
  const memory = file === MEMORY;
  if (!memory && !readOnly) fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const raw = new DatabaseSync(file, { readOnly, timeout: timeoutMs, enableForeignKeyConstraints: true });
  const db = new Db(raw, file, readOnly);
  try {
    if (!memory && !readOnly) {
      db.get('PRAGMA journal_mode = WAL');
      db.exec('PRAGMA synchronous = NORMAL');
    }
    if (doSelfTest) selfTest(db);
    if (!readOnly && migrations.length) db.migrate(migrations, now);
  } catch (e) {
    raw.close();
    throw e;
  }
  return db;
}

/**
 * The runtime store (`data/state/runtime.sqlite`, §20): migrated, self-tested, with its repositories.
 * Signature used by src/main.js: `openDb(dataPath(paths.state), { log })`.
 * @param {string} file
 * @param {Omit<OpenOptions, 'migrations'|'readOnly'>} [o]
 * @returns {Store}
 */
function openDb(file, { log = nullLogger, ...o } = {}) {
  const before = Date.now();
  const db = openDatabase(file, { ...o, migrations: MIGRATIONS });
  log.info('base runtime ouverte', {
    file: db.isMemory ? MEMORY : path.basename(file),
    schema: db.schemaVersion(),
    ms: Date.now() - before,
  });
  return new Store(db);
}

/**
 * In-memory variant for the simulator and the tests: the same schema, repositories and SQL as production.
 * @param {Omit<OpenOptions, 'migrations'|'readOnly'>} [o]
 */
function openMemoryStore(o = {}) {
  return openDb(MEMORY, o);
}

module.exports = { Db, openDatabase, openDb, openMemoryStore, selfTest, checkMigrations, MEMORY };

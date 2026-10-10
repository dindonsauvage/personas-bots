'use strict';
/** WP4: node:sqlite wrapper — WAL, migrations, transactions, FTS5 self-test, in-memory variant. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openDatabase, openDb, openMemoryStore, selfTest, checkMigrations, Db } = require('../../src/store/db');
const { MIGRATIONS } = require('../../src/store/repos');
const { createLogger } = require('../../src/obs/log');

/** @param {import('node:test').TestContext} t */
function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** @type {import('../../src/store/db').Migration[]} */
const TWO = [
  { version: 1, name: 'a', up: 'CREATE TABLE a(x INTEGER)' },
  { version: 2, name: 'b', up: (db) => db.run('INSERT INTO a(x) VALUES (?)', 42) },
];

test('openDatabase creates the folder, switches the file to WAL and applies migrations once', (t) => {
  const file = path.join(tmpDir(t), 'state', 'nested', 'x.sqlite');
  const db = openDatabase(file, { migrations: TWO, now: () => 1234 });
  assert.ok(fs.existsSync(file));
  assert.equal(db.get('PRAGMA journal_mode')?.journal_mode, 'wal');
  assert.equal(db.schemaVersion(), 2);
  assert.equal(db.get('PRAGMA user_version')?.user_version, 2);
  assert.deepEqual(db.all('SELECT version, name, applied_at FROM schema_migrations ORDER BY version'), [
    { version: 1, name: 'a', applied_at: 1234 },
    { version: 2, name: 'b', applied_at: 1234 },
  ]);
  db.close();
  db.close(); // idempotent

  const again = openDatabase(file, { migrations: TWO });
  assert.deepEqual(again.all('SELECT x FROM a'), [{ x: 42 }], 'migration 2 did not run twice');
  assert.deepEqual(again.migrate(TWO), []);
  again.close();
});

test('a new migration is applied on top; a schema newer than the code is refused', (t) => {
  const file = path.join(tmpDir(t), 'x.sqlite');
  openDatabase(file, { migrations: TWO.slice(0, 1) }).close();
  const db = openDatabase(file, { migrations: TWO });
  assert.equal(db.schemaVersion(), 2);
  db.close();
  assert.throws(() => openDatabase(file, { migrations: TWO.slice(0, 1) }), /schéma v2 plus récent que le code \(v1\)/);
});

test('a failing migration rolls back entirely and is not recorded', (t) => {
  const file = path.join(tmpDir(t), 'x.sqlite');
  const bad = [...TWO, { version: 3, name: 'bad', up: 'CREATE TABLE c(x); INSERT INTO nope VALUES (1);' }];
  assert.throws(() => openDatabase(file, { migrations: bad }), /no such table: nope/);
  const raw = new DatabaseSync(file);
  assert.equal(raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'c'").get()?.n, 0);
  assert.equal(raw.prepare('SELECT max(version) AS v FROM schema_migrations').get()?.v, 2);
  raw.close();
});

test('checkMigrations demands strictly increasing integer versions', () => {
  assert.throws(() => checkMigrations([{ version: 2, name: 'a', up: '' }, { version: 2, name: 'b', up: '' }]), /strictement croissantes/);
  assert.throws(() => checkMigrations([{ version: 1.5, name: 'a', up: '' }]), /strictement croissantes/);
  assert.throws(() => checkMigrations([{ version: 0, name: 'a', up: '' }]), /strictement croissantes/);
  checkMigrations([]);
});

test('tx commits, rolls back on error, nests with savepoints and refuses async functions', () => {
  const db = openDatabase(':memory:', { migrations: TWO.slice(0, 1) });
  db.tx(() => db.run('INSERT INTO a(x) VALUES (1)'));
  assert.throws(() => db.tx(() => {
    db.run('INSERT INTO a(x) VALUES (2)');
    throw new Error('boom');
  }), /boom/);
  db.tx(() => {
    db.run('INSERT INTO a(x) VALUES (3)');
    assert.throws(() => db.tx(() => {
      db.run('INSERT INTO a(x) VALUES (4)');
      throw new Error('inner');
    }), /inner/);
    db.tx(() => db.run('INSERT INTO a(x) VALUES (5)'));
  });
  assert.deepEqual(db.all('SELECT x FROM a ORDER BY x').map((r) => r.x), [1, 3, 5]);
  assert.throws(() => db.tx(() => Promise.resolve()), /synchrone/);
  assert.equal(db.raw.isTransaction, false);
  assert.deepEqual(db.all('SELECT x FROM a ORDER BY x').map((r) => r.x), [1, 3, 5]);
  db.close();
});

test('rows are plain objects and statements are cached', () => {
  const db = openDatabase(':memory:');
  const row = db.get('SELECT 1 AS a');
  assert.equal(Object.getPrototypeOf(row), Object.prototype);
  assert.equal(db.prepare('SELECT 1'), db.prepare('SELECT 1'));
  assert.equal(db.get('SELECT 1 WHERE 0'), undefined);
  assert.equal(db.ping(), true);
  db.close();
  assert.equal(db.isOpen, false);
});

test('self-test: FTS5 with remove_diacritics 2 and JSON1 work on this SQLite build', () => {
  const db = openDatabase(':memory:', { selfTest: false });
  const r = selfTest(db);
  assert.match(r.sqlite, /^3\.\d+\.\d+$/);
  assert.equal(db.get("SELECT count(*) AS n FROM temp.sqlite_master WHERE name = 'pb_selftest'")?.n, 0, 'temp table dropped');
  db.close();
});

test('self-test failure is reported with the SQLite version', () => {
  const db = openDatabase(':memory:', { selfTest: false });
  // simulate a build whose FTS5 does not fold accents: the probe table name is taken by an incompatible table
  db.exec('CREATE TEMP TABLE pb_selftest(t)');
  assert.throws(() => selfTest(db), /SQLite 3\.\d+\.\d+ inutilisable \(FTS5 remove_diacritics 2 \/ JSON\)/);
  db.close();
});

test('read-only open: no migration, no write, self-test still runs', (t) => {
  const file = path.join(tmpDir(t), 'idx.sqlite');
  openDatabase(file, { migrations: TWO }).close();
  const ro = openDatabase(file, { readOnly: true, migrations: [...TWO, { version: 3, name: 'c', up: 'CREATE TABLE c(x)' }] });
  assert.equal(ro.schemaVersion(), 2);
  assert.throws(() => ro.run('INSERT INTO a(x) VALUES (1)'), /readonly/i);
  assert.equal(ro.readOnly, true);
  ro.checkpoint(); // a WAL checkpoint on a read-only connection would throw "disk I/O error"
  ro.close();
  assert.throws(() => openDatabase(path.join(path.dirname(file), 'missing.sqlite'), { readOnly: true }), /unable to open/i);
});

test('openDb: runtime schema migrated, logs the file name only (never the folder)', (t) => {
  const dir = tmpDir(t);
  /** @type {string[]} */
  const lines = [];
  const log = createLogger({ level: 'info', sink: (l) => lines.push(l) });
  const store = openDb(path.join(dir, 'state', 'runtime.sqlite'), { log });
  assert.equal(store.db.schemaVersion(), MIGRATIONS[MIGRATIONS.length - 1].version);
  const tables = store.db.all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map((r) => r.name);
  for (const name of ['turns', 'channels', 'claims', 'traces', 'outputs', 'summaries', 'facts', 'counters', 'llm_calls', 'mutes', 'kv', 'schema_migrations']) {
    assert.ok(tables.includes(name), name);
  }
  assert.equal(lines.length, 1);
  assert.match(lines[0], new RegExp(`base runtime ouverte file=runtime\\.sqlite schema=${MIGRATIONS[MIGRATIONS.length - 1].version} `));
  assert.ok(!lines[0].includes(dir));
  store.close();
});

test('openMemoryStore: same schema, independent instances', () => {
  const a = openMemoryStore();
  const b = openMemoryStore();
  assert.ok(a.db instanceof Db);
  assert.equal(a.db.isMemory, true);
  a.kv.set('x', 1);
  assert.equal(b.kv.get('x', null), null);
  assert.equal(a.ping(), true);
  a.close();
  b.close();
});

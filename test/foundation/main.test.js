'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { main, parseArgs, createApp, summarize, requireOptional, healthChecks, startOfLocalDay, createDataLoader } = require('../../src/main');
const { openMemoryStore, openDatabase } = require('../../src/store/db');
const { loadConfig } = require('../../src/config/load');
const { createLogger } = require('../../src/obs/log');
const { VirtualClock } = require('../../src/core/clock');
const { makeRng } = require('../../src/core/rng');

const V2_DIR = path.join(__dirname, '..', 'fixtures', 'data');

test('parseArgs: optional profile and known flags only', () => {
  assert.deepEqual(parseArgs([]), { profile: null, checkConfig: false, dryRun: false, dryBoot: false, transport: 'discord' });
  assert.deepEqual(parseArgs(['active', '--dry-run', '--sim']), { profile: 'active', checkConfig: false, dryRun: true, dryBoot: false, transport: 'sim' });
  assert.equal(parseArgs(['--check-config']).checkConfig, true);
  assert.equal(parseArgs(['--dry-boot']).dryBoot, true);
  assert.throws(() => parseArgs(['--verbose']), /option inconnue/);
  assert.throws(() => parseArgs(['a', 'b']), /un seul profil/);
  assert.throws(() => parseArgs(['active', '--dry-boot']), /pas de profil/);
  assert.throws(() => parseArgs(['--dry-boot', '--check-config']), /exclusifs/);
});

test('main --check-config validates the data dir, logs counts and returns', async () => {
  /** @type {string[]} */
  const lines = [];
  const logSink = (/** @type {string} */ l) => { lines.push(l); };
  await main(['--check-config'], { env: { PB_DATA_DIR: V2_DIR }, logSink });
  assert.match(lines.at(-1) ?? '', /configuration valide personas=1 enabled=1 withPersonId=1 withToken=0 migrated=0 llmKeys=0 dryRun=false$/);
  await assert.rejects(main(['absent', '--check-config'], { env: { PB_DATA_DIR: V2_DIR }, logSink }), /config introuvable/);
});

test('requireOptional: a missing module is a TODO naming its package; an existing one loads', () => {
  assert.throws(() => requireOptional('./does/not/exist', 'WP99'), /^Error: TODO\(WP99\) : \.\/does\/not\/exist\.js n'existe pas encore$/);
  assert.equal(typeof requireOptional('./core/rng', 'WP0').makeRng, 'function');
});

test('requireOptional: an existing module with a missing dependency rethrows the real error, not a TODO', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-main-'));
  try {
    fs.writeFileSync(path.join(dir, 'mod.js'), "module.exports = require('./dependance-absente');\n");
    const rel = path.relative(path.join(__dirname, '..', '..', 'src'), path.join(dir, 'mod'));
    assert.throws(() => requireOptional(rel, 'WP99'), (/** @type {NodeJS.ErrnoException} */ e) => {
      assert.equal(e.code, 'MODULE_NOT_FOUND');
      assert.match(e.message, /dependance-absente/);
      assert.doesNotMatch(e.message, /TODO/);
      return true;
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createApp builds nothing eagerly', () => {
  const config = loadConfig(null, V2_DIR, { env: {} });
  const app = createApp({
    config, dataDir: V2_DIR, log: createLogger({ sink: () => {} }), clock: new VirtualClock(0), rng: makeRng(1), transport: 'sim',
  });
  assert.equal(app.config, config);
  for (const k of /** @type {const} */ ([
    'store', 'people', 'globalStats', 'model', 'denylist', 'llm', 'loader', 'personaRuntimes', 'memory', 'transport', 'director', 'start', 'stop',
  ])) {
    assert.equal(typeof app[k], 'function');
  }
  assert.equal(summarize(config).personas, 1);
});

test('startOfLocalDay: local midnight in UTC ms, across both DST changes', () => {
  // 2026-10-09 15:00 UTC = 17:00 in Paris (CEST, UTC+2) → midnight = 2026-10-08 22:00 UTC
  assert.equal(startOfLocalDay(Date.UTC(2026, 9, 9, 15), 'Europe/Paris'), Date.UTC(2026, 9, 8, 22));
  // 23:30 UTC is already the next day in Paris
  assert.equal(startOfLocalDay(Date.UTC(2026, 9, 9, 23, 30), 'Europe/Paris'), Date.UTC(2026, 9, 9, 22));
  // 2026-10-25: CEST → CET at 03:00; midnight was still CEST (22:00 UTC the day before)
  assert.equal(startOfLocalDay(Date.UTC(2026, 9, 25, 12), 'Europe/Paris'), Date.UTC(2026, 9, 24, 22));
  // 2026-03-29: CET → CEST at 02:00; midnight was CET (23:00 UTC the day before)
  assert.equal(startOfLocalDay(Date.UTC(2026, 2, 29, 12), 'Europe/Paris'), Date.UTC(2026, 2, 28, 23));
  assert.equal(startOfLocalDay(Date.UTC(2026, 9, 9, 3), 'UTC'), Date.UTC(2026, 9, 9));
});

test('the LLM client is wired to the store: usage rows are logged and today\'s spend is restored at boot', () => {
  const config = loadConfig(null, V2_DIR, { env: {} });
  const now = Date.UTC(2026, 9, 9, 15);
  const store = openMemoryStore();
  const row = { purpose: 'reply', model: 'mistral-large-2512', inTok: 100, outTok: 10, usd: 0.25, ms: 900, status: 'ok' };
  store.llmCalls.insert({ ...row, ts: Date.UTC(2026, 9, 8, 21, 59) }); // 23:59 in Paris the day before: not today
  store.llmCalls.insert({ ...row, ts: Date.UTC(2026, 9, 8, 22, 1) });
  store.llmCalls.insert({ ...row, ts: now - 1000 });
  const app = createApp({ config, dataDir: V2_DIR, log: createLogger({ sink: () => {} }), clock: new VirtualClock(now), rng: makeRng(1), transport: 'sim' });
  app.store = () => store;
  const llm = app.llm();
  assert.equal(llm.budget().usdToday, 0.5);
  assert.ok(llm._onUsage);
  llm._onUsage({ ...row, ts: now, kind: 'chat', route: 'reply', provider: 'mistral', priority: 1, cachedTok: 0, cacheHit: false, fallback: false, attempts: 1, promptHash: 'abcd' });
  assert.equal(store.llmCalls.summary(now)[0].calls, 1);
  store.close();
});

test('health: the store is checked; the LLM breaker is reported but never fails health', async () => {
  const breaker = { state: 'open' };
  const fakeLlm = { breakerState: () => breaker.state, budget: () => ({ level: 2 }) };
  const checks = healthChecks({ store: () => ({ ping: () => true }), llm: () => fakeLlm });
  assert.equal(await checks.db(), true);
  assert.deepEqual(await checks.llm(), { ok: true, breaker: 'open', budgetLevel: 2 });
  const broken = healthChecks({ store: () => ({ ping: () => false }), llm: () => { throw new Error('pas de client'); } });
  assert.deepEqual(await broken.llm(), { ok: true, breaker: 'unknown', budgetLevel: null });
  assert.equal(await broken.db(), false);
});

test('A7.2: the data loader injected into src/persona reads JSON, text, gzipped JSON and SQLite, relative to the data dir', (t) => {
  const loader = createDataLoader(V2_DIR);
  assert.equal(loader.readJson('stats/camille.json').personId, 'camille');
  assert.equal(loader.readGzipJson('stats/camille.charlm.json.gz').order, 4);
  assert.equal(typeof loader.readText('identity/people.json'), 'string');
  assert.throws(() => loader.readJson('absent.json'), /ENOENT/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-loader-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  openDatabase(path.join(dir, 'index', 'x.sqlite'), { migrations: [{ version: 1, name: 'a', up: 'CREATE TABLE units(id INTEGER)' }] }).close();
  const db = createDataLoader(dir).openSqlite('index/x.sqlite');
  assert.deepEqual(db.all("SELECT name FROM sqlite_master WHERE name = 'units'"), [{ name: 'units' }]);
  assert.throws(() => db.run('INSERT INTO units(id) VALUES (1)'), /readonly|read-only|lecture/i);
  db.close();
  // a broken file is named, its content is never quoted
  fs.writeFileSync(path.join(dir, 'bad.json.gz'), require('node:zlib').gzipSync('{"texte privé": '));
  assert.throws(() => createDataLoader(dir).readGzipJson('bad.json.gz'), (/** @type {Error} */ e) => /bad\.json\.gz : JSON invalide/.test(e.message) && !e.message.includes('privé'));
});

test('data loader: a UTF-8 BOM (Windows editors, PowerShell 5.1) is dropped from text and gzipped JSON', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-loader-bom-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'bible.md'), '\uFEFF---\npersonaId: exemple\n---\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'lm.json.gz'), require('node:zlib').gzipSync('\uFEFF{"order":4}'));
  const loader = createDataLoader(dir);
  assert.ok(loader.readText('bible.md').startsWith('---\n'));
  assert.deepEqual(loader.readGzipJson('lm.json.gz'), { order: 4 });
});

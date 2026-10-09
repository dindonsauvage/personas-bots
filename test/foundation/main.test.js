'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { main, parseArgs, createApp, summarize, requireOptional } = require('../../src/main');
const { loadConfig } = require('../../src/config/load');
const { createLogger } = require('../../src/obs/log');
const { VirtualClock } = require('../../src/core/clock');
const { makeRng } = require('../../src/core/rng');

const V2_DIR = path.join(__dirname, '..', 'fixtures', 'data');

test('parseArgs: optional profile and known flags only', () => {
  assert.deepEqual(parseArgs([]), { profile: null, checkConfig: false, dryRun: false, transport: 'discord' });
  assert.deepEqual(parseArgs(['active', '--dry-run', '--sim']), { profile: 'active', checkConfig: false, dryRun: true, transport: 'sim' });
  assert.equal(parseArgs(['--check-config']).checkConfig, true);
  assert.throws(() => parseArgs(['--verbose']), /option inconnue/);
  assert.throws(() => parseArgs(['a', 'b']), /un seul profil/);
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
  for (const k of /** @type {const} */ (['store', 'people', 'llm', 'personaRuntimes', 'transport', 'director', 'start'])) {
    assert.equal(typeof app[k], 'function');
  }
  assert.equal(summarize(config).personas, 1);
});

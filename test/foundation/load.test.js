'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const util = require('node:util');
const { loadConfig, ignorePatternsFor } = require('../../src/config/load');
const { createLogger } = require('../../src/obs/log');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const V2_DIR = path.join(FIXTURES, 'data');
const V1_DIR = path.join(FIXTURES, 'data-v1');

/** Secret-shaped values built at runtime (no literal in the repo). */
const FAKE_TOKEN = ['N', 'q'.repeat(25), '.', 'w'.repeat(6), '.', 'e'.repeat(30)].join('');
const FAKE_KEY = 'k'.repeat(32);

function captureLog() {
  /** @type {string[]} */
  const lines = [];
  return { lines, log: createLogger({ level: 'debug', sink: (l) => lines.push(l) }) };
}

/** @param {Record<string, unknown>} files relative path → JSON value or raw string */
function tmpDataDir(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-load-'));
  for (const [rel, value] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  }
  return dir;
}

test('v2 data dir: validated configs, conventional file paths, secrets from env only', () => {
  const { lines, log } = captureLog();
  const cfg = loadConfig(null, V2_DIR, { env: { DISCORD_TOKEN_EXEMPLE: FAKE_TOKEN, MISTRAL_API_KEY: FAKE_KEY }, log });
  assert.equal(cfg.global.guildName, 'Serveur de test');
  assert.equal(cfg.global.llm.cache, 'ro');
  assert.deepEqual(cfg.sources, { global: 'config.json', personas: ['personas/exemple.json'], migrated: [] });
  const [p] = cfg.personas;
  assert.equal(p.id, 'exemple');
  assert.equal(p.enabled, true);
  assert.equal(p.personId, 'camille');
  assert.deepEqual(p.files, {
    bible: 'bibles/exemple.md', stats: 'stats/camille.json', lexicon: 'stats/camille.lexicon.json',
    charlm: 'stats/camille.charlm.json.gz', index: 'index/exemple.sqlite', gifs: 'gifs/exemple.json',
  });
  assert.equal(cfg.secrets.discordToken('exemple'), FAKE_TOKEN);
  assert.equal(cfg.secrets.llmKey('mistral'), FAKE_KEY);
  assert.equal(cfg.secrets.llmKey('autre'), null);
  for (const dump of [JSON.stringify(cfg), util.inspect(cfg, { depth: 10 }), lines.join('\n')]) {
    assert.ok(!dump.includes(FAKE_TOKEN));
    assert.ok(!dump.includes(FAKE_KEY));
  }
  assert.ok(!lines.some((l) => l.includes('WARN')), lines.join('\n'));
});

test('v1 data dir is migrated: personas disabled, inline token moved to secrets, nothing secret logged', () => {
  const { lines, log } = captureLog();
  const cfg = loadConfig(undefined, V1_DIR, { env: {}, log });
  assert.deepEqual(cfg.sources.migrated, ['config.json', 'personas/exemple.json', 'personas/muet.json']);
  assert.deepEqual(cfg.personas.map((p) => [p.id, p.enabled, p.personId]), [['exemple', false, 'camille'], ['muet', false, null]]);
  const exemple = cfg.personas[0];
  assert.equal(exemple.discord.token, null);
  assert.equal(exemple.discord.tokenEnv, 'DISCORD_TOKEN_EXEMPLE');
  assert.equal(cfg.secrets.discordToken('exemple'), '<DISCORD_TOKEN>');
  assert.deepEqual(exemple.affinityOverrides, { alex: 1.8 });
  assert.equal(exemple.files.stats, 'stats/camille.json');
  assert.equal(cfg.personas[1].files.stats, null);
  const all = lines.join('\n');
  assert.ok(!all.includes('<DISCORD_TOKEN>') && !all.includes('<MISTRAL_API_KEY>'));
  assert.ok(!all.includes('amie fictive'));
  assert.match(all, /token Discord inline toléré/);
  assert.match(all, /clé API absente/);
  assert.match(all, /configuration chargée profile=null personas=2 enabled=0 migrated=3/);
});

test('profiles select data/config-<profile>.json and are validated', () => {
  const dir = tmpDataDir({ 'config-test.json': { version: 2, dryRun: true }, 'config.json': { version: 2 } });
  try {
    assert.equal(loadConfig('test', dir, { env: {} }).global.dryRun, true);
    assert.equal(loadConfig(null, dir, { env: {} }).global.dryRun, false);
    assert.equal(loadConfig(null, dir, { env: { PB_DRY_RUN: '1' } }).global.dryRun, true);
    assert.deepEqual(loadConfig(null, dir, { env: {} }).personas, []);
    assert.throws(() => loadConfig('../config', dir, { env: {} }), /profil invalide/);
    assert.throws(() => loadConfig('absent', dir, { env: {} }), /config introuvable.*config-absent\.json/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('broken files fail loudly without quoting their content', () => {
  const secret = 'Zx9secretvalue';
  const dir = tmpDataDir({
    'config.json': `{ "version": 2, "x": ${secret} }`,
    'personas/a.json': { version: 2, id: 'b' },
  });
  try {
    assert.throws(() => loadConfig(null, dir, { env: {} }), (/** @type {Error} */ e) => {
      assert.equal(e.name, 'ConfigError');
      assert.match(e.message, /^config\.json : JSON invalide \(.+\)$/);
      assert.ok(!e.message.includes(secret.slice(1)));
      assert.ok(!e.message.includes('version'));
      return true;
    });
    fs.writeFileSync(path.join(dir, 'config.json'), `{ "version": 2 "${secret}": 1 }`);
    assert.throws(() => loadConfig(null, dir, { env: {} }), /^ConfigError: config\.json : JSON invalide \(line 1 column \d+\)$/);
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ version: 2 }));
    assert.throws(() => loadConfig(null, dir, { env: {} }), /"id" \(b\) doit être le nom du fichier \(a\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a UTF-8 byte order mark (Windows editors) is accepted', () => {
  const dir = tmpDataDir({ 'config.json': `${String.fromCharCode(0xfeff)}{ "version": 2, "dryRun": true }` });
  try {
    assert.equal(loadConfig(null, dir, { env: {} }).global.dryRun, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an enabled persona whose identity is not confirmed in people.json stays disabled (SPEC §24)', () => {
  const people = {
    version: 1,
    persons: [
      { personId: 'camille', firstName: 'Camille', pronoun: 'elle', userIds: ['1'], aliases: [], personaId: 'exemple' },
      { personId: 'alex', firstName: 'Alex', pronoun: 'il', userIds: ['2'], aliases: [], personaId: null },
    ],
    thirdPartyBotIds: [],
    legacyPersonaBotIds: [],
  };
  /** @param {string} id @param {string} personId */
  const persona = (id, personId) => ({ version: 2, id, enabled: true, personId });
  const files = {
    'config.json': { version: 2 },
    'identity/people.json': people,
    'personas/exemple.json': persona('exemple', 'camille'), // resolved
    'personas/fantome.json': persona('fantome', 'inconnu'), // personId not in people.json
    'personas/usurpe.json': persona('usurpe', 'alex'), // alex does not point back to this persona
  };
  const dir = tmpDataDir(files);
  try {
    const { lines, log } = captureLog();
    const cfg = loadConfig(null, dir, { env: {}, log });
    assert.deepEqual(cfg.personas.map((p) => [p.id, p.enabled]), [['exemple', true], ['fantome', false], ['usurpe', false]]);
    assert.equal(lines.filter((l) => /persona désactivée : identité non confirmée/.test(l)).length, 2);
    assert.match(lines.join('\n'), /persona=usurpe reason="people\.json associe ce personId à une autre persona"/);

    fs.rmSync(path.join(dir, 'identity'), { recursive: true });
    const noPeople = loadConfig(null, dir, { env: {}, log: captureLog().log });
    assert.deepEqual(noPeople.personas.map((p) => p.enabled), [false, false, false]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a persona llm.model override must have a price in the global config', () => {
  const dir = tmpDataDir({
    'config.json': { version: 2 },
    'personas/a.json': { version: 2, id: 'a', llm: { model: 'mistral-small-latest' } },
  });
  try {
    assert.equal(loadConfig(null, dir, { env: {} }).personas[0].llm.model, 'mistral-small-latest');
    fs.writeFileSync(path.join(dir, 'personas', 'a.json'), JSON.stringify({ version: 2, id: 'a', llm: { model: 'mistral-tiny' } }));
    assert.throws(() => loadConfig(null, dir, { env: {} }), /personas\/a\.json : pas de prix pour le modèle mistral-tiny/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ignorePatternsFor = persona list ∪ global list', () => {
  const cfg = loadConfig(null, V2_DIR, { env: {} });
  const persona = { ...cfg.personas[0], ignoreChannels: ['cours', '^(?!.*spam).*$'] };
  assert.deepEqual(ignorePatternsFor(cfg.global, persona), ['cours', '^(?!.*spam).*$']);
});

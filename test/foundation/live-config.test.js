'use strict';
/**
 * Local-only check (skipped when data/config.json is absent, e.g. in CI): the live data dir, v1 or v2,
 * loads through loadConfig, and no secret reaches the logs or the serialized config.
 * Prints counts only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const util = require('node:util');
const { loadConfig, stripBom } = require('../../src/config/load');
const { createLogger } = require('../../src/obs/log');

const DATA = path.join(__dirname, '..', '..', 'data');
const present = fs.existsSync(path.join(DATA, 'config.json'));

test('the live local data dir loads (v1 migrated or v2) without leaking secrets', { skip: !present && 'pas de data/config.json local' }, (t) => {
  /** @type {string[]} */
  const lines = [];
  const log = createLogger({ level: 'debug', sink: (l) => lines.push(l) });
  const cfg = loadConfig(null, DATA, { env: process.env, log });

  assert.ok(cfg.personas.length > 0);
  assert.equal(new Set(cfg.personas.map((p) => p.id)).size, cfg.personas.length);
  for (const p of cfg.personas) {
    assert.equal(p.discord.token, null);
    if (cfg.sources.migrated.includes(`personas/${p.id}.json`)) assert.equal(p.enabled, false);
  }

  /** @type {string[]} */
  const secrets = [];
  for (const p of cfg.personas) {
    const tok = cfg.secrets.discordToken(p.id);
    if (tok) secrets.push(tok);
  }
  for (const name of Object.keys(cfg.global.llm.providers)) {
    const key = cfg.secrets.llmKey(name);
    if (key) secrets.push(key);
  }
  const raw = JSON.parse(stripBom(fs.readFileSync(path.join(DATA, 'config.json'), 'utf8')));
  if (typeof raw.mistralApiKey === 'string' && raw.mistralApiKey) secrets.push(raw.mistralApiKey);

  const dumps = [lines.join('\n'), JSON.stringify(cfg), util.inspect(cfg, { depth: 20 })];
  let leaks = 0;
  for (const s of secrets) for (const d of dumps) if (d.includes(s)) leaks++;
  assert.equal(leaks, 0, 'un secret apparaît dans les logs ou la config sérialisée');

  t.diagnostic(`personas=${cfg.personas.length} enabled=${cfg.personas.filter((p) => p.enabled).length} ` +
    `migrated=${cfg.sources.migrated.length} withToken=${cfg.personas.filter((p) => cfg.secrets.discordToken(p.id)).length} ` +
    `secretsChecked=${secrets.length} logLines=${lines.length}`);
});

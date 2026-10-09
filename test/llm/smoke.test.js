'use strict';
/** scripts/smoke-llm.js key resolution (no network). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveKey } = require('../../scripts/smoke-llm');

test('resolveKey: env first, then the v1 mistralApiKey of config.json, else none', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-smoke-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(resolveKey({}, dir), { key: null, source: 'aucune' });
  fs.writeFileSync(path.join(dir, 'config.json'), `﻿${JSON.stringify({ mistralApiKey: 'cle-synthetique', ignoreChannels: [] })}`);
  assert.deepEqual(resolveKey({}, dir), { key: 'cle-synthetique', source: 'data/config.json (mistralApiKey v1)' });
  assert.equal(resolveKey({ MISTRAL_API_KEY: 'depuis-env' }, dir).key, 'depuis-env');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ version: 2 }));
  assert.equal(resolveKey({}, dir).key, null);
});

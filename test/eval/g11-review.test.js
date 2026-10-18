'use strict';
/**
 * G11 review, eval side (SYNTHETIC data, stub LLM, temp folders): eval/generate.js tells a run config whose length knobs
 * (personaScales.<id>.lengthShift) are not the live config's — FIX11B: the default config has no personaScales, so a v1
 * run of a persona at lengthShift -1 measured it without its knob — and records the knobs the run used in run.json.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { generate, parseArgs, lengthShiftDrift } = require('../../eval/generate');
const { readRun } = require('../../eval/common');
const { GlobalConfigSchema } = require('../../src/data/schemas');
const { buildEvalData } = require('./wp15-helpers');

/** @param {string} file @param {unknown} v */
const writeJson = (file, v) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(v));
};

test('G11 review lengthShiftDrift: the personas whose run-config knob is not the live one; nothing without a live config', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-g11r-drift-'));
  try {
    const none = GlobalConfigSchema.parse({ version: 2 });
    assert.deepEqual(lengthShiftDrift(none, root, ['exemple']), [], 'no live config');
    // the live config: a v1-style file with other keys (never read) and the personaScales
    writeJson(path.join(root, 'config.json'), { timeZone: 'Europe/Paris', personaScales: { exemple: { speak: 2, lengthShift: -1 }, autre: { speak: 1 } } });
    assert.deepEqual(lengthShiftDrift(none, root, ['exemple', 'autre']), [{ personaId: 'exemple', run: 0, live: -1 }]);
    const same = GlobalConfigSchema.parse({ version: 2, personaScales: { exemple: { lengthShift: -1 } } });
    assert.deepEqual(lengthShiftDrift(same, root, ['exemple', 'autre']), []);
    fs.writeFileSync(path.join(root, 'config.json'), '{ pas du json');
    assert.deepEqual(lengthShiftDrift(none, root, ['exemple']), [], 'unreadable: no drift told');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** @type {Awaited<ReturnType<typeof buildEvalData>>|null} */
let D = null;
test.after(() => {
  if (D) fs.rmSync(D.root, { recursive: true, force: true });
});

test('G11 review generate: a run config without the live length knob is told and recorded; with it, nothing told', async () => {
  D = await buildEvalData('pb-g11r-gen-');
  const data = D.dataDir;
  writeJson(path.join(data, 'config.json'), { personaScales: { exemple: { lengthShift: -1 } } });
  const words = ['tabouret', 'marmotte', 'citrouille', 'parapluie'];
  let k = 0;
  const stub = { responder: () => ({ choices: [words[k++ % words.length]] }) };
  /** @type {string[]} */
  const lines = [];
  const base = { data, llm: /** @type {const} */ ('stub'), personas: 'exemple', logLevel: /** @type {const} */ ('error'), perPersona: 1 };
  const r = await generate({ ...parseArgs(['--name', 'g11r-default']), ...base }, { out: (l) => lines.push(l), stub });
  assert.ok(lines.some((l) => /ATTENTION : lengthShift/.test(l) && /exemple \(run 0, live -1\)/.test(l)), lines.join(' | '));
  const { run } = readRun(r.dir);
  assert.deepEqual([run.lengthShift, run.lengthShiftDrift], [{ exemple: 0 }, [{ personaId: 'exemple', run: 0, live: -1 }]]);
  // a run config carrying the live personaScales: nothing told, the knob recorded
  const cfg = path.join(D.root, 'config-run.json');
  writeJson(cfg, { version: 2, personaScales: { exemple: { lengthShift: -1 } } });
  /** @type {string[]} */
  const lines2 = [];
  const r2 = await generate({ ...parseArgs(['--name', 'g11r-live', '--config', cfg]), ...base }, { out: (l) => lines2.push(l), stub });
  assert.ok(!lines2.some((l) => /ATTENTION/.test(l)), lines2.join(' | '));
  const run2 = readRun(r2.dir).run;
  assert.deepEqual([run2.lengthShift, run2.lengthShiftDrift], [{ exemple: -1 }, []]);
});

'use strict';
/**
 * The CI scenarios of SPEC §22.1 (sim/scenarios/*.json, synthetic): each one runs on the real Director with the stub
 * LLM (VirtualClock, seeded Rng, sim transport, in-memory store). A scenario that carries `knownIssue` documents an
 * engine defect whose fix is pending in another package: it runs as a todo (reported, not failing the suite) and is
 * flagged as soon as it passes.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runScenarioFile, scenarioFiles, formatResult } = require('../../sim/scenario');

const files = scenarioFiles(path.join(__dirname, '..', '..', 'sim', 'scenarios', '*.json'));

// G14: the 18 of §22.1 (01–18), then the later ones (19–26: conversation dynamics of the 2026-10-18 live test)
test('the 18 CI scenarios of §22.1 are committed, numbered 01–18, then the later ones, consecutive with unique ids', () => {
  const ids = files.map((f) => JSON.parse(fs.readFileSync(f, 'utf8')).id);
  assert.ok(ids.length >= 18);
  assert.deepEqual(ids, Array.from({ length: ids.length }, (_, i) => String(i + 1).padStart(2, '0')));
});

for (const file of files) {
  const scn = JSON.parse(fs.readFileSync(file, 'utf8'));
  const name = `scénario ${scn.id} : ${scn.title}`;
  test(name, scn.knownIssue ? { todo: scn.knownIssue } : {}, async () => {
    const r = await runScenarioFile(file);
    assert.ok(r.ok, formatResult(r));
    assert.ok(r.checks > 0, 'au moins une vérification finale');
  });
}

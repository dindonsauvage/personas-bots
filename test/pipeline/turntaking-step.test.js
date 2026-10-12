'use strict';
/**
 * End to end: step 10 (SPEC §8.3, §21) after steps 00 → 05 on the SYNTHETIC export of test/pipeline/helpers.js,
 * in a temp data dir. Only the steps 00–05 and 10 run (other packages' steps are left out).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { main, discoverSteps } = require('../../scripts/pipeline/run');
const step10 = require('../../scripts/pipeline/10-fit-turntaking');
const { parseArgs, paths, stepLogger, parisMidnight } = require('../../scripts/pipeline/lib/common');
const { openCorpus } = require('../../scripts/pipeline/lib/corpus');
const { TurnTakingModelSchema, GlobalStatsSchema } = require('../../src/data/schemas');
const { FEATURE_NAMES } = require('../../src/core/features');
const { isSpeech } = require('../../src/core/scene');
const { loadModel, hazardOf } = require('../../src/core/turnTaking');
const { writeExport, writeData, tempDir, DAY, MIN } = require('./helpers');

const root = tempDir('pb-step10-');
const exp = writeExport(path.join(root, 'export'));
const dataDir = path.join(root, 'data');
writeData(dataDir, exp.ids);
/** @type {string[]} */
const lines = [];
const sink = (/** @type {string} */ line) => lines.push(line);
const args = ['--export', exp.jsonDir, '--data', dataDir];
const steps = discoverSteps().filter((s) => s.id <= '05' || s.id === '10');
const modelFile = path.join(dataDir, 'models', 'turntaking.json');
const reportFile = path.join(dataDir, 'models', 'report.md');

/** @param {string} rel */
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(dataDir, rel), 'utf8'));

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('steps 00 → 05 then 10 run on the synthetic export', async () => {
  const res = await main(args, { sink, steps });
  assert.deepEqual(res.ran, ['00', '01', '02', '03', '04', '05', '10']);
  assert.ok(fs.existsSync(modelFile) && fs.existsSync(reportFile));
});

test('rows match an independent recomputation from the corpus: labels, as-of features, splits, sub-sampling', () => {
  const ctx = { args: parseArgs(['--data', dataDir]), paths: paths(dataDir), log: stepLogger('10', { sink }) };
  const people = readJson('identity/people.json');
  const split = readJson('eval/split.json');
  const lowData = new Set(/** @type {string[]} */ (split.lowDataPersons));
  const { modeled } = step10.modeledPersons(ctx, people.persons, lowData);
  const statsOf = new Map(modeled.map((p) => [p.personId, p.stats]));
  const globalStats = GlobalStatsSchema.parse(readJson('stats/_global.json'));
  const db = openCorpus(path.join(dataDir, 'corpus', 'corpus.sqlite'), { readOnly: true });
  try {
    /** @type {import('../../scripts/pipeline/10-fit-turntaking').RowInfo[]} */
    const seen = [];
    const { rows, counts } = step10.buildRows(ctx, db, modeled, people.persons, globalStats, { onRow: (r) => seen.push(r) });
    assert.equal(seen.length, rows.n);
    assert.equal(counts.rows.train + counts.rows.dev + counts.rows.test, rows.n);
    // P's speech messages, straight from the corpus (not through fit/activity.js)
    const speech = 'author_kind = \'human\' AND is_command = 0 AND burst_id IS NOT NULL AND person_id = ?';
    /** @param {string} sql @param {...(string|number)} a @returns {number|null} */
    const one = (sql, ...a) => {
      const v = db.get(sql, ...a)?.v;
      return v === null || v === undefined ? null : Number(v);
    };
    /** @param {string} name */
    const I = (name) => FEATURE_NAMES.indexOf(name);
    const testStart = parisMidnight(split.testStart);
    for (const r of seen) {
      const { burst, now, personId: P, x } = r;
      const ch = burst.channelId;
      const said = burst.turns.filter(isSpeech);
      const last = /** @type {import('../../src/types').Turn} */ (said.at(-1));
      assert.equal(last.id, r.lastId);
      assert.notEqual(last.author.personId, P, 'P is never the burst author');
      assert.ok(now >= burst.endTs && now <= said[0].ts + 30_000, 'ticked at the settle deadline (hard cap)');
      // label: P speaks in the channel within H after the burst ends; P said nothing there between the end and the tick
      const next = one(`SELECT min(ts) AS v FROM messages WHERE ${speech} AND channel_id = ? AND ts > ?`, P, ch, burst.endTs);
      assert.equal(r.y, next !== null && next - burst.endTs <= 300_000 ? 1 : 0, 'label');
      if (next !== null) assert.ok(next > now, 'no post of P in the channel between the burst end and the tick');
      // active on the server in the 7 days before the tick
      const lastAny = one(`SELECT max(ts) AS v FROM messages WHERE ${speech} AND ts <= ?`, P, now);
      assert.ok(lastAny !== null && now - lastAny <= 7 * DAY, 'active in the previous 7 days');
      // features that read P's activity see nothing after the tick
      assert.equal(x[I('engaged')], now - lastAny <= 45 * MIN ? 1 : 0, 'engaged as of the tick');
      const lastHere = one(`SELECT max(ts) AS v FROM messages WHERE ${speech} AND channel_id = ? AND ts <= ?`, P, ch, now);
      const recent = lastHere !== null && now - lastHere <= DAY ? Math.exp(-(now - lastHere) / 300_000) : 0;
      assert.ok(Math.abs(x[I('recentChan')] - recent) < 1e-12, 'recentChan as of the tick');
      const n10 = /** @type {number} */ (one(`SELECT count(*) AS v FROM messages WHERE ${speech} AND channel_id = ? AND ts >= ? AND ts <= ?`, P, ch, now - 10 * MIN, now));
      const p90 = statsOf.get(P)?.fatigue?.p90Per10Min;
      assert.ok(Math.abs(x[I('fatigue')] - n10 / (typeof p90 === 'number' && p90 > 0 ? Math.max(p90, 1) : 3)) < 1e-12, 'fatigue as of the tick');
      // split: the conversation of the burst's last speech turn; a low-data person's hold-out conversations are test
      const conv = db.get('SELECT c.split, c.holdout FROM messages m JOIN convs c ON c.id = m.conv_id WHERE m.id = ?', r.lastId);
      assert.ok(conv, 'the last speech turn has a conversation');
      assert.equal(r.split, Number(conv.holdout) === 1 && lowData.has(P) ? 'test' : conv.split, 'split');
      // sub-sampling (§8.3): train only; positives, addressed and engaged rows are always kept with weight 1
      const keepAll = r.y === 1 || x[I('addr')] > 0 || x[I('engaged')] === 1;
      assert.equal(r.wt, r.split === 'train' && !keepAll ? 5 : 1, 'weight');
    }
    assert.ok(seen.some((r) => r.wt === 5), 'some rows are sub-sampled');
    assert.ok(seen.some((r) => r.split === 'test' && r.now < testStart), 'low-data hold-out rows before the test window');
    assert.ok(seen.some((r) => r.split === 'test' && r.now >= testStart), 'test-window rows');
    // a burst counts in a split only with a kept row there
    for (const s of /** @type {const} */ (['train', 'dev', 'test'])) {
      assert.equal(counts.bursts[s], new Set(seen.filter((r) => r.split === s).map((r) => r.lastId)).size, `bursts ${s}`);
    }
  } finally {
    db.close();
  }
});

test('the model validates, has every feature and every persona person, and loads in the live scorer', () => {
  const model = TurnTakingModelSchema.parse(readJson('models/turntaking.json'));
  assert.deepEqual(model.features, [...FEATURE_NAMES]);
  assert.equal(model.horizonSec, 300);
  assert.equal(model.w.length, FEATURE_NAMES.length);
  // persona persons of the synthetic people.json: camille (exemple), alex (autre); sam's persona file does not exist
  const people = readJson('identity/people.json');
  for (const p of people.persons.filter((/** @type {any} */ x) => x.personaId)) assert.ok(model.persons[p.personId], p.personId);
  assert.ok(model.trainedOn.rows > 0);
  assert.match(model.trainedOn.from, /^\d{4}-\d\d-\d\d$/);
  assert.ok(model.trainedOn.to <= '2026-06-30', 'trained on the train split only');
  const hm = loadModel(model);
  assert.equal(hm.fallback, false);
  // the w of `addr` is positive: being addressed raises the hazard (camille answers "cam, …" in the generator)
  assert.ok(model.w[FEATURE_NAMES.indexOf('addr')] > 0, `w_addr ${model.w[FEATURE_NAMES.indexOf('addr')]}`);
  const base = new Float64Array(FEATURE_NAMES.length);
  const pinged = Float64Array.from(base);
  pinged[FEATURE_NAMES.indexOf('addr')] = 1;
  assert.ok(hazardOf(hm, 'camille', pinged) > hazardOf(hm, 'camille', base));
  const expected = 1 / (1 + Math.exp(-(model.defaultPerson.b + model.w.reduce((s, w, j) => s - (w * model.norm.mean[j]) / model.norm.sd[j], 0))));
  assert.ok(Math.abs(hazardOf(hm, 'inconnu', base) - expected) < 1e-12, 'an unknown person uses defaultPerson.b');
  for (const m of Object.values(model.metrics)) {
    assert.ok(m.auc >= 0 && m.auc <= 1 && m.brier >= 0 && m.ece >= 0 && m.nPos >= 1);
  }
});

test('the manifest summary and the report carry numbers only', () => {
  const m = readJson('.manifests/10.json');
  assert.ok(m.summary.rows.train > 0 && m.summary.positives.train > 0);
  assert.ok(m.summary.rows.test > 0, 'test rows (time split and low-data hold-out)');
  const report = fs.readFileSync(reportFile, 'utf8');
  for (const h of ['## Données', '## Ajustement (IRLS)', '## Métriques test', '## Métriques dev', '## Diagnostic des features']) assert.ok(report.includes(h), h);
  assert.match(report, /\| camille \| exemple \|/);
  for (const t of exp.texts) assert.ok(!report.includes(t), 'no message text in the report');
});

test('idempotent and deterministic: a second run skips 10, a forced run writes the same model', async () => {
  const before = fs.readFileSync(modelFile, 'utf8');
  const again = await main(args, { sink, steps });
  assert.ok(again.skipped.includes('10'), `skipped ${again.skipped.join(',')}`);
  const forced = await main([...args, '--only', '10'], { sink, steps });
  assert.deepEqual(forced.ran, ['10']);
  assert.equal(fs.readFileSync(modelFile, 'utf8'), before);
});

test('a new lexicon (step 06) makes step 10 run again and feeds `topic`', async () => {
  fs.writeFileSync(path.join(dataDir, 'stats', 'camille.lexicon.json'), JSON.stringify({
    personId: 'camille', terms: [{ t: 'mdr', z: 4 }, { t: 'ouais', z: 3 }], tics: [],
  }));
  const res = await main(args, { sink, steps });
  assert.deepEqual(res.ran, ['10']);
  const model = TurnTakingModelSchema.parse(readJson('models/turntaking.json'));
  assert.ok(model.norm.sd[FEATURE_NAMES.indexOf('topic')] !== 1 || model.norm.mean[FEATURE_NAMES.indexOf('topic')] !== 0, 'topic is no longer constant');
});

test('G8 B: step 15 adding formula tics, dates and the casing table to a lexicon does not make step 10 stale (terms only)', async () => {
  const file = path.join(dataDir, 'stats', 'camille.lexicon.json');
  const lx = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({
    ...lx, tics: [{ id: 'x-ouverture', regex: '^\\s*x', ratePerMsg: 0.01, mode: 'reject', kind: 'opener' }],
    dates: { year: 0.001, clock: 0.01 }, casing: { start: 0.3, seq: { '1/1': 0.9, '0/1': 0.1 } },
  }));
  const res = await main(args, { sink, steps });
  assert.deepEqual(res.ran, [], 'nothing to run: the terms did not change');
  // a change of the terms still does
  fs.writeFileSync(file, JSON.stringify({ ...lx, terms: [...lx.terms, { t: 'grave', z: 2 }] }));
  const again = await main(args, { sink, steps });
  assert.deepEqual(again.ran, ['10']);
});

test('logs carry counts and ids, never message text', () => {
  const joined = lines.join('\n');
  assert.ok(joined.includes('pipeline:10'));
  for (const t of exp.texts) assert.ok(!joined.includes(t), `message text in the logs: ${t.slice(0, 12)}…`);
});

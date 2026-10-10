'use strict';
/**
 * End to end: steps 00 → 05 on a SYNTHETIC export (test/pipeline/helpers.js), in a temp data dir.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { main, discoverSteps } = require('../../scripts/pipeline/run');
const { PeopleFileSchema, PersonStatsSchema, GlobalStatsSchema, SplitSchema } = require('../../src/data/schemas');
const { writeExport, writeData, tempDir, CH, U } = require('./helpers');

const root = tempDir('pb-pipeline-');
const exp = writeExport(path.join(root, 'export'));
const dataDir = path.join(root, 'data');
writeData(dataDir, exp.ids);
/** @type {string[]} */
const lines = [];
const sink = (/** @type {string} */ line) => lines.push(line);
const args = ['--export', exp.jsonDir, '--data', dataDir];
/** Steps 00–05 only: the later steps (WP8, WP9, WP16) have their own tests and some reach the network. */
const STEPS = discoverSteps().filter((s) => s.id <= '05');

/** @param {string} rel */
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(dataDir, rel), 'utf8'));
/** @param {string} sql @param {...any} params @returns {any[]} */
function query(sql, ...params) {
  const db = new DatabaseSync(path.join(dataDir, 'corpus', 'corpus.sqlite'), { readOnly: true });
  try {
    return db.prepare(sql).all(...params).map((r) => ({ ...r }));
  } finally {
    db.close();
  }
}

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('pipeline 00 → 05 runs on the synthetic export', async () => {
  const res = await main(args, { sink, steps: STEPS });
  assert.deepEqual(res.ran, ['00', '01', '02', '03', '04', '05']);
  for (const step of res.ran) assert.ok(fs.existsSync(path.join(dataDir, '.manifests', `${step}.json`)), step);
});

test('00: statuses from the files and the exporter log (unavailable ≠ empty), threads and parents', () => {
  const check = readJson('corpus/export-check.json');
  assert.equal(check.complete, true);
  const byId = Object.fromEntries(check.files.map((/** @type {any} */ f) => [f.channelId, f]));
  assert.equal(byId[CH.secret].status, 'unavailable');
  assert.equal(byId[CH.general].status, 'ok');
  assert.equal(byId[CH.general].logPct, 100);
  assert.equal(byId[CH.commands].status, 'ok', '98 % in a successful run is complete');
  assert.equal(byId[CH.thread].isThread, true);
  assert.equal(byId[CH.thread].parentId, CH.general);
  assert.equal(check.totals.threads, 1);
  assert.equal(check.totals.messages, exp.counts.all);
  assert.ok(check.botAuthorIds.includes(U.extbot) && check.botAuthorIds.includes(U.oldbot));
});

test('01: one row per message, UTC timestamps, Paris dates, seq, system messages dropped, commands flagged', () => {
  const [{ n }] = query('SELECT count(*) AS n FROM messages');
  assert.equal(n, exp.counts.all - 1, 'the ThreadCreated system message is dropped, the pin is kept');
  const [pin] = query("SELECT author_kind, text FROM messages WHERE type = 'ChannelPinnedMessage'");
  assert.equal(pin.author_kind, 'system');
  const seqs = query('SELECT channel_id, min(seq) AS a, max(seq) AS b, count(*) AS n FROM messages GROUP BY channel_id');
  for (const s of seqs) assert.deepEqual([s.a, s.b], [1, s.n]);
  const [cmd] = query("SELECT is_command FROM messages WHERE text_raw = '!play une chanson'");
  assert.equal(cmd.is_command, 1);
  const [gif] = query("SELECT text, media_json, mentions_json FROM messages WHERE text_raw LIKE '%tenor.com%' LIMIT 1");
  assert.match(gif.text, /^@Alex regarde ça \[gif : crying cat\]$/);
  assert.equal(JSON.parse(gif.mentions_json).userIds[0], U.alex);
  const [d] = query('SELECT ts, paris_date, paris_how FROM messages ORDER BY ts LIMIT 1');
  assert.equal(typeof d.ts, 'number');
  assert.match(d.paris_date, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(d.paris_how >= 0 && d.paris_how < 168);
  const codes = query('SELECT code, emoji FROM emoji_codes');
  assert.ok(codes.some((c) => c.code === 'joy' && c.emoji === '😂'));
  const ch = query('SELECT id, status, ingested FROM channels ORDER BY id');
  assert.equal(ch.find((c) => c.id === CH.secret)?.status, 'unavailable');
});

test('02: identities, bots, Deleted User override, people.json and the report', () => {
  const people = PeopleFileSchema.parse(readJson('identity/people.json'));
  assert.deepEqual(people.persons.map((p) => p.personId), ['alex', 'camille', 'sam']);
  assert.equal(people.persons.find((p) => p.personId === 'camille')?.personaId, 'exemple');
  assert.equal(people.persons.find((p) => p.personId === 'sam')?.personaId, null, 'no data/personas/inexistante.json');
  assert.deepEqual(people.legacyPersonaBotIds, [U.oldbot]);
  assert.deepEqual(people.thirdPartyBotIds, [U.extbot]);
  const cam = people.persons.find((p) => p.personId === 'camille');
  assert.ok(cam?.aliases.some((a) => a.a === 'cam'), `mined alias "cam": ${JSON.stringify(cam?.aliases)}`);
  assert.ok(cam?.aliases.some((a) => a.a === 'camille' && a.m === 'word'));
  const alex = people.persons.find((p) => p.personId === 'alex');
  assert.ok(alex?.aliases.some((a) => a.a === 'AX' && a.m === 'case'));

  const [over] = query('SELECT person_id, exclude_reason FROM messages WHERE id = ?', exp.ids.deletedOverride);
  assert.deepEqual({ ...over }, { person_id: 'alex', exclude_reason: null });
  const [kept] = query('SELECT person_id, exclude_reason, author_kind FROM messages WHERE id = ?', exp.ids.deletedKept);
  assert.deepEqual({ ...kept }, { person_id: null, exclude_reason: 'deleted-user-unassigned', author_kind: 'human' });
  const bots = query('SELECT DISTINCT author_kind, exclude_reason FROM messages WHERE author_id IN (?, ?) ORDER BY 2', U.extbot, U.oldbot);
  assert.deepEqual(bots.map((b) => [b.author_kind, b.exclude_reason]), [['extbot', 'legacy-persona-bot'], ['extbot', 'third-party-bot']]);
  const [lea] = query('SELECT DISTINCT person_id, exclude_reason FROM messages WHERE author_id = ?', U.lea);
  assert.deepEqual({ ...lea }, { person_id: null, exclude_reason: 'unresolved-human' });

  const report = fs.readFileSync(path.join(dataDir, 'identity', 'report.md'), 'utf8');
  assert.match(report, /Deleted User/);
  assert.match(report, /par année : 2025 : 2/);
  assert.match(report, new RegExp(`id \`${U.lea}\` — \\d+ messages, du 2025-`));
  assert.match(report, /salons principaux : #général/);
  assert.match(report, /appliquées : 1/);
  const draft = readJson('identity/people.draft.json');
  const leaDraft = draft.unresolved.find((/** @type {any} */ u) => u.userId === U.lea);
  assert.ok(leaDraft.messages > 0 && Object.keys(leaDraft.monthly).length > 3);
  assert.equal(draft.unresolved.find((/** @type {any} */ u) => u.userId === U.deleted).byYear['2025'], 2);
});

test('03: bursts, conversations, reply edges, mined channels', () => {
  const [{ bursts }] = query('SELECT count(*) AS bursts FROM bursts');
  assert.ok(bursts > 500);
  const multi = query('SELECT count(*) AS n FROM bursts WHERE n_msgs >= 2');
  assert.ok(multi[0].n > 10);
  const convs = query('SELECT count(*) AS n, min(n_msgs) AS lo FROM convs');
  assert.ok(convs[0].n >= 120 && convs[0].lo >= 1);
  const kinds = query('SELECT kind, count(*) AS n FROM reply_edges GROUP BY kind').map((r) => r.kind).sort();
  assert.deepEqual(kinds.filter((k) => ['adjacent', 'reply'].includes(k)), ['adjacent', 'reply']);
  const mined = Object.fromEntries(query('SELECT id, mined FROM channels').map((r) => [r.id, r.mined]));
  assert.equal(mined[CH.commands], 0);
  assert.equal(mined[CH.general], 1);
  const voc = query(`SELECT b.addr_json, b.ctx_json FROM bursts b JOIN messages m ON m.id = b.first_id
    WHERE m.text LIKE 'cam, tu viens%' LIMIT 1`)[0];
  assert.equal(JSON.parse(voc.addr_json).camille.w, 0.7);
  assert.equal(JSON.parse(voc.ctx_json).camille, 'question_to_me');
  const unsplit = query('SELECT count(*) AS n FROM messages WHERE burst_id IS NOT NULL AND conv_id IS NULL');
  assert.equal(unsplit[0].n, 0);
});

test('04: time split + dev hash, split.json valid', () => {
  const split = SplitSchema.parse(readJson('eval/split.json'));
  assert.equal(split.trainEnd, '2026-06-30');
  assert.ok(split.testEnd >= '2026-07-01');
  assert.ok(split.counts.camille.train > 50 && split.counts.camille.test > 0);
  assert.deepEqual(split.lowDataPersons, ['alex', 'camille'], 'personas with < 300 test messages');
  const wrong = query("SELECT count(*) AS n FROM messages WHERE split = 'train' AND paris_date > '2026-06-30'");
  assert.equal(wrong[0].n, 0);
  const dev = query("SELECT count(*) AS n FROM convs WHERE split = 'dev'");
  assert.ok(dev[0].n >= 1);
});

test('05: every person has schema-valid stats, plus _global.json', () => {
  for (const p of ['camille', 'alex', 'sam']) {
    const s = PersonStatsSchema.parse(readJson(`stats/${p}.json`));
    assert.ok(s.counts.messages > 0, p);
    assert.equal(s.window.halfLifeDays, null, 'fewer than 500 recent messages: all-time');
  }
  const cam = PersonStatsSchema.parse(readJson('stats/camille.json'));
  assert.ok(cam.casing.lowerStart > 0.6, `camille writes lowercase: ${cam.casing.lowerStart}`);
  assert.ok(cam.bursts.intraGapMs[0] >= 0 && cam.bursts.intraGapMs[20] <= 60_000, 'gaps inside bursts only');
  for (const k of /** @type {const} */ (['addressed', 'engaged', 'cold'])) {
    assert.ok(cam.latency[k].every((x, i, a) => x >= 0 && x <= 300_000 && (i === 0 || x >= a[i - 1])), k);
  }
  const alex = PersonStatsSchema.parse(readJson('stats/alex.json'));
  assert.ok(alex.casing.lowerStart < cam.casing.lowerStart);
  assert.ok(alex.punct.endPeriod > cam.punct.endPeriod);
  assert.ok(Object.keys(cam.laughs.forms).some((f) => /mdr/i.test(f)));
  assert.ok(cam.latency.addressed[10] < 60_000, 'camille answers "cam, …" within a minute');
  assert.ok(alex.aliasesUsedFor.camille?.includes('cam'), JSON.stringify(alex.aliasesUsedFor));
  const g = GlobalStatsSchema.parse(readJson('stats/_global.json'));
  assert.equal(g.inlineEmojiMap[':joy:'], '😂');
  assert.ok(g.convGapMinByChannel[CH.general] >= 20 && g.convGapMinByChannel[CH.general] <= 60);
  assert.ok(Object.keys(g.settleByUserId).includes(U.camille));
  assert.match(fs.readFileSync(path.join(dataDir, 'stats', '_report.md'), 'utf8'), /\| camille \| exemple \|/);
});

test('idempotent: a second run skips every step; a forced run gives the same files', async () => {
  const before = ['identity/people.json', 'eval/split.json', 'stats/camille.json', 'stats/_global.json']
    .map((f) => fs.readFileSync(path.join(dataDir, f), 'utf8'));
  const again = await main(args, { sink, steps: STEPS });
  assert.deepEqual(again.skipped, ['00', '01', '02', '03', '04', '05']);
  const forced = await main([...args, '--from', '01'], { sink, steps: STEPS });
  assert.deepEqual(forced.ran, ['01', '02', '03', '04', '05']);
  const after = ['identity/people.json', 'eval/split.json', 'stats/camille.json', 'stats/_global.json']
    .map((f) => fs.readFileSync(path.join(dataDir, f), 'utf8'));
  assert.deepEqual(after, before);
});

test('05: the low-data persons\' hold-out conversations give them no rows', () => {
  const m05 = readJson('.manifests/05.json');
  assert.ok(m05.summary.heldOutRows > 0, `rows left out: ${m05.summary.heldOutRows}`);
});

/** @returns {number} bursts or convs whose split step 04 has not written */
const unsplit = () => query("SELECT (SELECT count(*) FROM bursts WHERE split IS NULL) + (SELECT count(*) FROM convs WHERE split IS NULL) AS n")[0].n;

test('a step re-run alone that rewrites the corpus makes the later steps run again', async () => {
  assert.equal(unsplit(), 0);
  // 03 drops and rewrites convs and bursts (and their split): 04 must run again although its own inputs are the same
  await main([...args, '--only', '03'], { sink, steps: STEPS });
  const after03 = await main(args, { sink, steps: STEPS });
  assert.ok(after03.ran.includes('04'), `ran ${after03.ran.join(',')}`);
  assert.equal(unsplit(), 0);
  // 01 rebuilds the corpus from scratch: 02, 03 and 04 must run again
  await main([...args, '--only', '01'], { sink, steps: STEPS });
  const after01 = await main(args, { sink, steps: STEPS });
  for (const s of ['02', '03', '04']) assert.ok(after01.ran.includes(s), `ran ${after01.ran.join(',')}`);
  assert.equal(unsplit(), 0);
  assert.ok(query('SELECT count(*) AS n FROM messages WHERE exclude_reason IS NOT NULL')[0].n > 0, 'step 02 columns are back');
});

test('a step that fails half-way leaves no manifest: the next run does it again', async () => {
  const steps = STEPS.map((s) => (s.id !== '03' ? s : {
    ...s,
    run: async (/** @type {any} */ ctx, /** @type {any} */ fp) => {
      ctx.log.info('arrêt simulé');
      const db = new DatabaseSync(path.join(dataDir, 'corpus', 'corpus.sqlite'));
      db.exec('DELETE FROM bursts');
      db.close();
      throw new Error('panne simulée');
    },
  }));
  await assert.rejects(main([...args, '--only', '03'], { sink, steps }), /panne simulée/);
  assert.equal(fs.existsSync(path.join(dataDir, '.manifests', '03.json')), false);
  const res = await main(args, { sink, steps: STEPS });
  assert.ok(res.ran.includes('03') && res.ran.includes('04'), `ran ${res.ran.join(',')}`);
  assert.ok(query('SELECT count(*) AS n FROM bursts')[0].n > 500);
  assert.equal(unsplit(), 0);
});

test('01: a partial channel (log below 100 %, no successful run) is ingested with a warning, not dropped', async () => {
  const root2 = tempDir('pb-partial-');
  try {
    const exp2 = writeExport(path.join(root2, 'export'));
    const logFile = path.join(root2, 'export', 'export-json.log');
    const partialLog = fs.readFileSync(logFile, 'latin1').split('\r\n')
      .filter((l) => !/Successfully exported|g\u0082n\u0082ral\u001b\[0m: 100%/.test(l)).join('\r\n');
    fs.writeFileSync(logFile, Buffer.from(partialLog, 'latin1'));
    const data2 = path.join(root2, 'data');
    writeData(data2, exp2.ids);
    /** @type {string[]} */
    const warn = [];
    const steps = discoverSteps().filter((s) => s.id === '00' || s.id === '01');
    await main(['--export', exp2.jsonDir, '--data', data2], { steps, sink: (l, level) => { if (level === 'warn') warn.push(l); } });
    const check = JSON.parse(fs.readFileSync(path.join(data2, 'corpus', 'export-check.json'), 'utf8'));
    assert.equal(check.files.find((/** @type {any} */ f) => f.channelId === CH.general).status, 'incomplete');
    assert.equal(check.complete, false);
    const db = new DatabaseSync(path.join(data2, 'corpus', 'corpus.sqlite'), { readOnly: true });
    try {
      const row = /** @type {any} */ (db.prepare('SELECT ingested FROM channels WHERE id = ?').get(CH.general));
      assert.equal(row.ingested, exp2.counts.general - 1, 'every message but the dropped system one');
    } finally {
      db.close();
    }
    assert.ok(warn.some((l) => l.includes('partiel')), 'warned');
  } finally {
    fs.rmSync(root2, { recursive: true, force: true });
  }
});

test('a human edit of people.json is never overwritten silently', async () => {
  const file = path.join(dataDir, 'identity', 'people.json');
  const edited = fs.readFileSync(file, 'utf8').replace('"Sam"', '"Samuel"');
  fs.writeFileSync(file, edited);
  await main([...args, '--only', '02'], { sink, steps: STEPS });
  assert.equal(fs.readFileSync(file, 'utf8'), edited);
  assert.ok(fs.existsSync(path.join(dataDir, 'identity', 'people.proposed.json')));
});

test('logs carry counts and ids, never message text', () => {
  assert.ok(lines.length > 20);
  const joined = lines.join('\n');
  for (const t of exp.texts) assert.ok(!joined.includes(t), `message text in the logs: ${t.slice(0, 12)}…`);
});

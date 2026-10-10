'use strict';
/**
 * sim/run.js shadow and closed modes end to end on a SYNTHETIC data dir (tiny corpus.sqlite with the pipeline schema,
 * people.json, stats): teacher forcing, the run records (no message text), and eval/turns.js on them.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs, main } = require('../../sim/run');
const { runShadow, teacherRouting } = require('../../sim/shadow');
const { runClosed } = require('../../sim/closed');
const { makeRelabel, authorKey, parisRange } = require('../../sim/corpus');
const { runMetrics, formatRunMetrics } = require('../../eval/turns');
const F = require('../../sim/fixtures');
const { makeDataDir, CH } = require('./helpers');

/** @param {string} file */
const jsonl = (file) => fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('CLI arguments', () => {
  assert.equal(parseArgs([]).mode, 'scenario');
  const s = parseArgs(['--mode', 'shadow', '--channels', 'gen', '--from', '2026-09-14', '--to', '2026-09-14', '--compose', 'none']);
  assert.deepEqual([s.mode, s.compose, s.llm], ['shadow', 'none', 'stub']);
  assert.equal(parseArgs(['--mode', 'closed']).compose, 'real', 'closed composes for real by default');
  assert.throws(() => parseArgs(['--mode', 'shadow', '--compose', 'real']), /compose none\|teacher/);
  assert.throws(() => parseArgs(['--mode', 'scenario', '--llm', 'live']), /stub uniquement/);
  assert.throws(() => parseArgs(['--mode', 'warp']), /--mode/);
  assert.throws(() => parseArgs(['--nope']), /option inconnue/);
  // review fix: a non-numeric value is an error, not NaN (which ran zero closed runs or no composition at all)
  for (const opt of ['--runs', '--prefix', '--hours', '--compose-limit', '--warmup-h']) {
    assert.throws(() => parseArgs(['--mode', 'closed', opt, 'abc']), /nombre attendu/, opt);
  }
  assert.equal(parseArgs(['--mode', 'closed', '--runs', '3.7']).runs, 3);
});

test('teacher forcing: a persona human becomes his persona (bot id = his user id), mentions and replies follow', () => {
  const relabel = makeRelabel([{ personaId: 'exemple', personId: 'camille', userIds: [F.U.camille] }]);
  /** @type {any} */
  const t = {
    id: '1', channelId: 'c', parentId: null, guildId: 'g', seq: 1, ts: 0, editedTs: null, deleted: false,
    author: { id: F.U.camille, kind: 'human', personId: 'camille', personaId: null }, textRaw: 'x', text: 'x',
    replyTo: { id: '0', authorId: F.U.camille, excerpt: '' }, mentions: { userIds: [F.U.camille, F.U.alex], roleIds: [], everyone: false },
    media: [], reactions: [], isCommand: false, nonce: null,
  };
  const r = relabel(t);
  assert.deepEqual(r.author, { id: F.U.camille, kind: 'persona', personId: 'camille', personaId: 'exemple' });
  assert.equal(r.teacherForced, true);
  assert.equal(authorKey(r), 'tf:exemple');
  const other = relabel({ ...t, author: { id: F.U.alex, kind: 'human', personId: 'alex', personaId: null } });
  assert.equal(other.teacherForced, undefined);
  assert.equal(authorKey(other), 'h:alex');
  const { fromTs, toTs } = parisRange('2026-09-14', '2026-09-14');
  assert.equal(toTs - fromTs, 86_400_000);
});

test('shadow --compose none on a synthetic day: records, teacher-forced turns, no text, metrics', async () => {
  const data = makeDataDir();
  const out = path.join(data, 'sim', 'runs', 'shadow-test');
  const a = parseArgs(['--mode', 'shadow', '--data', data, '--from', '2026-09-14', '--to', '2026-09-14', '--channels', '^général$',
    '--compose', 'none', '--seed', 't', '--out', out, '--log-level', 'error']);
  /** @type {string[]} */
  const lines = [];
  const r = await runShadow(a, { out: (l) => lines.push(l) });
  assert.equal(r.dir, out);
  const run = JSON.parse(fs.readFileSync(path.join(out, 'run.json'), 'utf8'));
  assert.equal(run.mode, 'shadow');
  assert.deepEqual(run.channels, [CH.gen]);
  assert.equal(run.personas.length, 3);
  const turns = jsonl(path.join(out, 'turns.jsonl'));
  assert.equal(turns.length, 23, 'every message of #général that day (the other channel feeds presence only)');
  assert.ok(turns.some((t) => t.a === 'tf:autre') && turns.some((t) => t.a === 'h:lea') && turns.some((t) => t.a === 'x'));
  assert.ok(!turns.some((t) => t.a === 'h:alex'), 'persona humans are replayed as their personas');
  const ticks = jsonl(path.join(out, 'ticks.jsonl'));
  assert.ok(ticks.length >= 8);
  assert.ok(ticks.every((t) => t.why && Array.isArray(t.burst) && t.cands));
  const scored = ticks.flatMap((t) => Object.values(t.cands)).filter((c) => !c.g);
  assert.ok(scored.length > 0 && scored.every((c) => c.h >= 0 && c.h <= 0.97 && c.tw === 'AWAY'), 'the twin is AWAY in shadow');
  const raw = fs.readFileSync(path.join(out, 'turns.jsonl'), 'utf8') + fs.readFileSync(path.join(out, 'ticks.jsonl'), 'utf8')
    + fs.readFileSync(path.join(out, 'claims.jsonl'), 'utf8');
  for (const s of ['tu viens', 'le jeu', 'le meilleur']) assert.ok(!raw.includes(s), 'no message text in the records');
  const m = runMetrics(out);
  assert.equal(m.mode, 'shadow');
  assert.equal(m.shadow.byPersona.autre.volume.real, 7);
  assert.ok(m.shadow.settle.ticks > 0);
  assert.match(formatRunMetrics(m), /settle \(d'origine\) :/);
  assert.match(formatRunMetrics(m), /interruptions \(A9\.5\)/);
  assert.ok(m.shadow.interruption.real.n > 0 && m.shadow.volumeA95.byPersona.autre.sumY === m.shadow.byPersona.autre.nPos);
  assert.ok(lines.some((l) => /ticks/.test(l)));
});

test('shadow --compose teacher: the persona composes each real reply slot from the real prefix (stub LLM)', async () => {
  const data = makeDataDir();
  fs.mkdirSync(path.join(data, 'bibles'), { recursive: true });
  fs.copyFileSync(path.join(__dirname, '..', 'fixtures', 'persona', 'data', 'bibles', 'exemple.md'), path.join(data, 'bibles', 'exemple.md'));
  const out = path.join(data, 'sim', 'runs', 'teacher-test');
  const a = parseArgs(['--mode', 'shadow', '--data', data, '--from', '2026-09-14', '--to', '2026-09-14', '--channels', '^général$',
    '--personas', 'exemple', '--compose', 'teacher', '--seed', 't', '--out', out, '--log-level', 'error']);
  const r = await runShadow(a);
  assert.ok(r.run.triples >= 2, 'Camille answers several times that day');
  const triples = jsonl(path.join(out, 'triples.jsonl'));
  assert.equal(triples.length, r.run.triples);
  for (const t of triples) {
    assert.equal(t.personaId, 'exemple');
    assert.ok(t.real.ids.length >= 1 && t.real.texts.length === t.real.ids.length);
    assert.ok(['speak', 'silence', 'react', 'skip'].includes(t.generated.kind), JSON.stringify(t.generated));
    assert.ok(Array.isArray(t.contextIds));
  }
  assert.ok(triples.some((t) => t.generated.kind !== 'skip'), 'at least one real composition');
});

test('teacher forcing: only the teacher claim uses the real composer; the dry claims keep the placeholder (review fix)', async () => {
  /** @type {string[]} */
  const used = [];
  const fallback = /** @type {any} */ (async (/** @type {any} */ c) => {
    used.push(`placeholder:${c.id}`);
    return { kind: 'silence', reason: 'rien' };
  });
  const real = /** @type {any} */ (async (/** @type {any} */ c) => {
    used.push(`real:${c.id}`);
    return { kind: 'silence', reason: 'rien' };
  });
  const route = teacherRouting(fallback, 'tX', real);
  await route(/** @type {any} */ ({ id: 'c1' }), /** @type {any} */ ({}));
  await route(/** @type {any} */ ({ id: 'tX' }), /** @type {any} */ ({}));
  assert.deepEqual(used, ['placeholder:c1', 'real:tX']);
  await assert.rejects(teacherRouting(null, 'tX', real)(/** @type {any} */ ({ id: 'c2' }), /** @type {any} */ ({})), /composeur/);
});

test('closed --compose placeholder: the bots go on from a real prefix; chains and caps measured', async () => {
  const data = makeDataDir();
  const out = path.join(data, 'sim', 'runs', 'closed-test');
  const a = parseArgs(['--mode', 'closed', '--data', data, '--seed-from', '1', '--prefix', '6', '--hours', '1', '--humans', 'none',
    '--compose', 'placeholder', '--runs', '2', '--seed', 't', '--out', out, '--log-level', 'error']);
  const r = await runClosed(a);
  assert.equal(r.runs.length, 2);
  const runs = JSON.parse(fs.readFileSync(path.join(out, 'runs.json'), 'utf8'));
  assert.equal(runs.runs.length, 2);
  // every bot message of the run is tied to its claim (eval/turns.js: chain depth from the planning tick)
  for (const r of runs.runs) {
    const claims = jsonl(path.join(out, r.dir, 'claims.jsonl'));
    const turns = jsonl(path.join(out, r.dir, 'turns.jsonl'));
    const ids = new Set(claims.flatMap((c) => c.ids));
    for (const c of claims) assert.equal(c.ids.length, c.sent.length);
    const bots = turns.filter((t) => t.a.startsWith('p:'));
    assert.ok(bots.every((t) => ids.has(t.id)), 'each bot turn belongs to a recorded claim');
  }
  const m = runMetrics(out);
  assert.equal(m.mode, 'closed');
  assert.equal(m.closed.runs, 2);
  assert.equal(m.closed.runsWithViolation, 0);
  assert.ok(m.closed.chainLength.max <= 4);
  assert.ok(m.closed.consecutiveBotBursts.max >= m.closed.chainLength.max);
  assert.match(formatRunMetrics(m), /violations de plafond/);
});

test('main --mode scenario runs the committed scenarios (exit code 0)', async () => {
  /** @type {string[]} */
  const lines = [];
  const code = await main(['--mode', 'scenario', '--scenarios', path.join(__dirname, '..', '..', 'sim', 'scenarios', '0[123]-*.json')], { out: (l) => lines.push(l) });
  assert.equal(code, 0);
  assert.match(lines.at(-1) ?? '', /3\/3 scénarios réussis/);
});

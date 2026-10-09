'use strict';
/** WP4 exit criterion: retention (30 d turns/outputs/summaries, 14 d claims/traces, facts by expires_at, …). */
const test = require('node:test');
const assert = require('node:assert/strict');
const { openMemoryStore } = require('../../src/store/db');
const { runRetention, retentionPolicy, retentionDue, localDayHour, startRetention, DEFAULT_POLICY, DAY_MS, KV_LAST_DAY } = require('../../src/store/retention');
const { VirtualClock } = require('../../src/core/clock');
const { createLogger } = require('../../src/obs/log');
const { makeTurn, IDS } = require('../fixtures/synthetic');

const NOW = Date.UTC(2026, 9, 9, 2, 30, 0); // 04:30 in Paris (CEST)

/** @param {import('../../src/store/repos').Store} s @param {string} id @param {number} ageDays */
function seedAll(s, id, ageDays) {
  const ts = NOW - ageDays * DAY_MS;
  s.turns.upsert(makeTurn({ id: `t${id}`, ts, seq: Number(id) }));
  s.outputs.insert({ id: `o${id}`, personaId: 'exemple', channelId: IDS.channelSpam, ts, text: 'x' });
  s.summaries.add({ channelId: IDS.channelSpam, uptoSeq: Number(id), ts, data: {} });
  s.claims.upsert({
    id: `c${id}`, personaId: 'exemple', channelId: IDS.channelSpam, kind: 'reply', anchorId: null, createdSeq: 0, composeSeq: null,
    createdAt: ts, cond: 'cold', L: 1, sendAt: ts, genStartAt: ts,
    plan: { ctxType: 'statement', bucket: 'S', parts: 1, laugh: false, gifOk: false, reasonText: '', twin: 'AWAY', noCommit: false, estChars: 10 },
    state: 'sent', regen: 0, forceReply: false, reason: null, parts: [], sentIds: [], traceId: `tr${id}`,
  });
  s.traces.insert({ id: `tr${id}`, ts, channelId: IDS.channelSpam, kind: 'tick', data: {} });
  s.llmCalls.insert({ ts, purpose: 'reply', model: 'm', inTok: 1, outTok: 1, usd: 0, ms: 1, status: 'ok' });
  s.counters.add(`n${id}`, 1, ts);
}

/** @param {import('../../src/store/repos').Store} s @param {string} table */
const count = (s, table) => Number(s.db.get(`SELECT count(*) AS n FROM ${table}`)?.n);

test('runRetention deletes past each TTL and keeps the rest', () => {
  const s = openMemoryStore();
  seedAll(s, '1', 0.5);
  seedAll(s, '2', 10);
  seedAll(s, '3', 20);
  seedAll(s, '4', 31);
  seedAll(s, '5', 100);
  const fact = { subject: 'alex', origin: 'chat', category: 'jeux', text: 'x', sourceIds: [], conf: 1, createdAt: NOW - DAY_MS };
  s.facts.insert({ ...fact, expiresAt: NOW - 1 });
  s.facts.insert({ ...fact, expiresAt: NOW });
  s.facts.insert({ ...fact, expiresAt: NOW + 1 });
  s.mutes.set('all', NOW - 1);
  s.mutes.set('channel:x', NOW + 60_000);

  const counts = runRetention(s, NOW);
  assert.deepEqual(counts, { turns: 2, outputs: 2, summaries: 2, claims: 3, traces: 3, facts: 2, mutes: 1, counters: 4, llmCalls: 1 });
  assert.equal(count(s, 'turns'), 3);
  assert.deepEqual(s.claims.byState(['sent']).map((c) => c.id), ['c2', 'c1']);
  assert.equal(count(s, 'facts'), 1);
  assert.deepEqual(s.mutes.active(NOW).map((m) => m.scope), ['channel:x']);
  assert.equal(count(s, 'llm_calls'), 4);
  assert.deepEqual(runRetention(s, NOW), { turns: 0, outputs: 0, summaries: 0, claims: 0, traces: 0, facts: 0, mutes: 0, counters: 0, llmCalls: 0 });
  s.close();
});

test('retention keeps each channel seq monotonic when every turn of a quiet channel ages out', () => {
  const s = openMemoryStore();
  const CH = IDS.channelSpam;
  const CH2 = IDS.channelGeneral;
  s.channels.upsert({ id: CH, name: 'spam' });
  s.channels.setLastSummarySeq(CH, 40);
  s.turns.upsert(makeTurn({ id: '1', seq: 41, ts: NOW - 40 * DAY_MS }));
  s.turns.upsert(makeTurn({ id: '2', seq: 42, ts: NOW - 35 * DAY_MS }));
  // CH2 has no channels row; an old anchor-only row there must not become a high-water mark
  s.turns.upsert(makeTurn({ id: '3', seq: 999, ts: NOW - 35 * DAY_MS, channelId: CH2 }), { anchorOnly: true });
  s.turns.upsert(makeTurn({ id: '4', seq: 6, ts: NOW - 31 * DAY_MS, channelId: CH2 }));
  s.turns.upsert(makeTurn({ id: '5', seq: 7, ts: NOW - DAY_MS, channelId: CH2 }));

  assert.equal(runRetention(s, NOW).turns, 4);
  assert.deepEqual(s.turns.recent(CH), []);
  assert.equal(s.turns.maxSeq(CH), 42, 'a restart continues at 43, not at 1');
  assert.equal(s.turns.maxSeq(CH2), 7);
  assert.deepEqual(s.channels.get(CH), { id: CH, name: 'spam', parentId: null, lastSeenId: null, lastSummarySeq: 40 }, 'cursors kept');
  assert.ok(s.channels.get(CH2), 'a channel known only from its turns is still listed at boot');

  // a later run with older rows never lowers the mark; new turns raise maxSeq as usual
  s.turns.upsert(makeTurn({ id: '6', seq: 43, ts: NOW }));
  runRetention(s, NOW + 40 * DAY_MS);
  assert.equal(s.turns.maxSeq(CH), 43);
  assert.equal(s.turns.maxSeq('900000000000000999'), 0);
  s.close();
});

test('a counter bucket inside the longest window survives retention', () => {
  const s = openMemoryStore();
  s.counters.add('initiative:a', 1, NOW - 6.5 * DAY_MS);
  runRetention(s, NOW);
  assert.equal(s.counters.count('initiative:a', 7 * DAY_MS, NOW), 1);
  s.close();
});

test('retentionPolicy reads transcript.keepDays and log.traceRetentionDays', () => {
  assert.deepEqual(retentionPolicy(), DEFAULT_POLICY);
  assert.deepEqual(retentionPolicy({ transcript: { keepDays: 7 }, log: { traceRetentionDays: 3 } }), {
    ...DEFAULT_POLICY, turnsDays: 7, outputsDays: 7, summariesDays: 7, claimsDays: 3, tracesDays: 3,
  });
});

test('retentionDue: once per local day, from 04:00, at once if it never ran (DST-aware)', () => {
  const tz = 'Europe/Paris';
  assert.deepEqual(localDayHour(Date.UTC(2026, 9, 9, 22, 30), tz), { day: '2026-10-10', hour: 0 });
  assert.deepEqual(localDayHour(Date.UTC(2026, 11, 9, 22, 30), tz), { day: '2026-12-09', hour: 23 }, 'CET in winter');
  assert.equal(retentionDue(null, Date.UTC(2026, 9, 9, 0, 0), tz), '2026-10-09');
  assert.equal(retentionDue('2026-10-08', Date.UTC(2026, 9, 9, 1, 59), tz), null, '03:59 local');
  assert.equal(retentionDue('2026-10-08', Date.UTC(2026, 9, 9, 2, 0), tz), '2026-10-09', '04:00 local');
  assert.equal(retentionDue('2026-10-09', Date.UTC(2026, 9, 9, 20, 0), tz), null);
  assert.equal(retentionDue('2026-10-07', Date.UTC(2026, 9, 9, 20, 0), tz), '2026-10-09', 'missed days run once');
});

test('startRetention: runs at boot, then nightly on the virtual clock, remembers the day across restarts', async () => {
  const s = openMemoryStore();
  const clock = new VirtualClock(Date.UTC(2026, 9, 9, 18, 0)); // 20:00 local
  /** @type {string[]} */
  const lines = [];
  const log = createLogger({ level: 'info', sink: (l) => lines.push(l), now: () => clock.now() });
  s.turns.upsert(makeTurn({ id: 'old', ts: clock.now() - 40 * DAY_MS }));

  const job = startRetention({ store: s, clock, log, cfg: { timeZone: 'Europe/Paris' } });
  assert.equal(s.kv.get(KV_LAST_DAY, null), '2026-10-09');
  assert.equal(s.turns.get('old'), null);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /rétention day=2026-10-09 turns=1 /);

  s.turns.upsert(makeTurn({ id: 'old2', ts: clock.now() - 40 * DAY_MS }));
  await clock.advanceTo(Date.UTC(2026, 9, 10, 1, 30)); // 03:30 local: not yet
  assert.ok(s.turns.get('old2'));
  await clock.advanceTo(Date.UTC(2026, 9, 10, 2, 30)); // the 04:xx check
  assert.equal(s.turns.get('old2'), null);
  assert.equal(s.kv.get(KV_LAST_DAY, null), '2026-10-10');
  job.stop();
  assert.equal(clock.pending(), 0);

  // a restart the same day does not run again
  const again = startRetention({ store: s, clock, log });
  assert.equal(again.check(), null);
  again.stop();
  assert.equal(lines.length, 2);
  s.close();
});

test('startRetention logs a failure instead of throwing', () => {
  const s = openMemoryStore();
  const clock = new VirtualClock(0);
  /** @type {string[]} */
  const lines = [];
  const log = createLogger({ level: 'info', sink: (l) => lines.push(l) });
  s.close();
  const job = startRetention({ store: s, clock, log });
  job.stop();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /WARN {2}rétention en échec/);
});

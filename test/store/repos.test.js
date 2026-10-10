'use strict';
/** WP4: runtime repositories (§20) — turns write-through contract, claims, traces, outputs, memory tables, mutes, kv. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openDb, openMemoryStore } = require('../../src/store/db');
const { muteScope, idGreater, tombstone } = require('../../src/store/repos');
const { makeTurn, IDS } = require('../fixtures/synthetic');

/** @typedef {import('../../src/types').Claim} Claim */

const T0 = Date.UTC(2026, 9, 9, 19, 0, 0);
const CH = IDS.channelSpam;
const CH2 = IDS.channelGeneral;

/** @param {string} id @param {number} seq @param {Partial<import('../../src/types').Turn> & { authorId?: string }} [o] */
const turn = (id, seq, o = {}) => makeTurn({ id, seq, ts: T0 + seq * 1000, text: `message ${seq}`, ...o });

/** @param {Partial<Claim>} [o] @returns {Claim} */
function makeClaim(o = {}) {
  return {
    id: 'c_1', personaId: 'exemple', channelId: CH, kind: 'reply', anchorId: '1001', createdSeq: 3, composeSeq: null,
    createdAt: T0, cond: 'addressed', L: 8200, sendAt: T0 + 8200, genStartAt: T0 + 1000,
    plan: { ctxType: 'addressed', bucket: 'S', parts: 2, laugh: false, gifOk: false, reasonText: 'on te parle', twin: 'AWAY', noCommit: false, estChars: 28 },
    state: 'planned', regen: 0, forceReply: false, reason: null,
    parts: [{ text: 'grave', mentionIds: [], replyTo: null, typingMs: 1500, gapMs: 0 }, { text: 'jsp mdr', mentionIds: [], replyTo: null, typingMs: 1800, gapMs: 900 }],
    sentIds: [], traceId: 't_1', ...o,
  };
}

test('turns: upsert, get, recent (newest N, oldest first), since, maxSeq, channelIds', () => {
  const s = openMemoryStore();
  assert.equal(s.turns.upsertMany([1, 2, 3, 4, 5].map((i) => turn(`10${i}`, i))), 5);
  s.turns.upsert(turn('201', 1, { channelId: CH2 }));
  assert.deepEqual(s.turns.get('103'), { turn: turn('103', 3), anchorOnly: false });
  assert.equal(s.turns.get('nope'), null);
  assert.deepEqual(s.turns.recent(CH, { limit: 3 }).map((t) => t.seq), [3, 4, 5]);
  assert.deepEqual(s.turns.recent(CH, { sinceTs: T0 + 4000 }).map((t) => t.id), ['104', '105']);
  assert.deepEqual(s.turns.since(CH, 3).map((t) => t.id), ['104', '105']);
  assert.equal(s.turns.maxSeq(CH), 5);
  assert.equal(s.turns.maxSeq('900000000000000999'), 0);
  assert.deepEqual(s.turns.channelIds(), [CH, CH2]);

  // an edit keeps the row (same id), replaces the content
  s.turns.upsert(turn('103', 3, { text: 'corrigé', textRaw: 'corrigé', editedTs: T0 + 9000 }));
  assert.equal(s.turns.get('103')?.turn.text, 'corrigé');
  assert.equal(s.db.get('SELECT count(*) AS n FROM turns')?.n, 6);
  s.close();
});

test('turns: anchor-only rows never overwrite a real turn and stay out of the ring queries', () => {
  const s = openMemoryStore();
  s.turns.upsert(turn('101', 1));
  assert.equal(s.turns.upsert(turn('101', 0, { text: 'ancienne version' }), { anchorOnly: true }), false);
  assert.equal(s.turns.get('101')?.turn.text, 'message 1');
  assert.equal(s.turns.upsert(turn('050', 0, { ts: T0 - 86_400_000 }), { anchorOnly: true }), true);
  assert.equal(s.turns.get('050')?.anchorOnly, true);
  assert.deepEqual(s.turns.recent(CH).map((t) => t.id), ['101']);
  assert.equal(s.turns.maxSeq(CH), 1);
  // an anchor-only write refreshes the anchor row itself (the anchor was edited after it was cached)
  assert.equal(s.turns.upsert(turn('050', 0, { ts: T0 - 86_400_000, text: 'édité', textRaw: 'édité' }), { anchorOnly: true }), true);
  assert.equal(s.turns.get('050')?.turn.text, 'édité');
  assert.equal(s.turns.get('050')?.anchorOnly, true);
  // the anchor later arrives as a real turn: it is promoted, and anchor-only writes no longer touch it
  s.turns.upsert(turn('050', 7));
  assert.equal(s.turns.get('050')?.anchorOnly, false);
  assert.equal(s.turns.upsert(turn('050', 0, { text: 'périmé' }), { anchorOnly: true }), false);
  assert.equal(s.turns.get('050')?.turn.seq, 7);
  s.close();
});

test('turns satisfies the core/transcript.js persistence port: upsert, purge(id), recent({ limit, sinceTs })', () => {
  const s = openMemoryStore();
  /** @type {import('../../src/core/transcript').TurnRepo} type-checked against WP1's port declaration */
  const port = s.turns;
  port.upsert(turn('101', 1, { text: 'à effacer', textRaw: 'à effacer' }));
  port.upsert(turn('102', 2, { replyTo: { id: '101', authorId: IDS.alex, excerpt: 'à effacer' } }));
  assert.equal(port.purge('101'), true);
  assert.ok(!JSON.stringify(s.db.all('SELECT json FROM turns')).includes('effacer'), 'text and quoting excerpt purged');
  assert.deepEqual(port.recent(CH, { limit: 300, sinceTs: T0 }).map((t) => t.id), ['102']);
  assert.equal(port.purge('999'), false, 'unknown id: nothing stored, no throw');
  s.close();
});

test('turns: a delete purges the text and quoting excerpts at once, and a late edit cannot bring it back', () => {
  const s = openMemoryStore();
  s.turns.upsert(turn('101', 1, { text: 'secret', textRaw: 'secret', media: [{ kind: 'image', label: 'photo' }],
    reactions: [{ key: '😂', count: 1, userIds: [IDS.sam] }] }));
  s.turns.upsert(turn('102', 2, { replyTo: { id: '101', authorId: IDS.alex, excerpt: 'secret' } }));
  s.turns.upsert(turn('201', 1, { channelId: CH2, replyTo: { id: '101', authorId: IDS.alex, excerpt: 'secret' } }));
  assert.equal(s.turns.markDeleted('101'), true);
  const dead = s.turns.get('101')?.turn;
  assert.equal(dead?.deleted, true);
  assert.equal(dead?.text, '');
  assert.equal(dead?.textRaw, '');
  assert.deepEqual(dead?.media, []);
  assert.deepEqual(dead?.reactions, []);
  assert.equal(dead?.seq, 1, 'seq and ids kept');
  assert.equal(s.turns.get('102')?.turn.replyTo?.excerpt, '');
  assert.equal(s.turns.get('201')?.turn.replyTo?.excerpt, 'secret', 'other channels are not scanned when the row is known');
  const raw = JSON.stringify(s.db.all('SELECT json FROM turns WHERE channel_id = ?', CH));
  assert.ok(!raw.includes('secret'));

  // late edit / re-fetch of a deleted message: ignored
  assert.equal(s.turns.upsert(turn('101', 1, { text: 'secret', textRaw: 'secret' })), false);
  assert.equal(s.turns.get('101')?.turn.text, '');
  assert.deepEqual(s.turns.recent(CH).map((t) => t.id), ['102']);
  assert.deepEqual(s.turns.recent(CH, { includeDeleted: true }).map((t) => t.id), ['101', '102']);
  assert.deepEqual(s.turns.since(CH, 0).map((t) => t.id), ['102']);

  // unknown message: quoting excerpts are scrubbed in the given channel
  s.turns.upsert(turn('103', 3, { replyTo: { id: '099', authorId: null, excerpt: 'vieux' } }));
  assert.equal(s.turns.markDeleted('099', CH), false);
  assert.equal(s.turns.get('103')?.turn.replyTo?.excerpt, '');
  s.close();
});

test('turns: a turn upserted as deleted is stored as a tombstone', () => {
  const s = openMemoryStore();
  s.turns.upsert(turn('101', 1, { text: 'x', textRaw: 'x' }));
  s.turns.upsert(turn('102', 2, { replyTo: { id: '101', authorId: IDS.alex, excerpt: 'x' } }));
  s.turns.upsert(turn('101', 1, { deleted: true, text: 'x', textRaw: 'x' }));
  assert.deepEqual(s.turns.get('101')?.turn, tombstone(turn('101', 1, { deleted: true })));
  assert.equal(s.turns.get('102')?.turn.replyTo?.excerpt, '');
  s.close();
});

test('turns: activity helpers', () => {
  const s = openMemoryStore();
  s.turns.upsertMany([turn('101', 1), turn('102', 2), turn('103', 3, { authorId: IDS.sam }), turn('201', 1, { channelId: CH2, ts: T0 + 50_000 })]);
  assert.equal(s.turns.lastTsBy(IDS.alex), T0 + 50_000);
  assert.equal(s.turns.lastTsBy(IDS.alex, CH), T0 + 2000);
  assert.equal(s.turns.lastTsBy(IDS.camille), null);
  assert.equal(s.turns.countBy(IDS.alex, CH, T0 + 1500), 1);
  s.close();
});

test('channels: upsert keeps cursors, lastSeen only moves forward (snowflake order)', () => {
  const s = openMemoryStore();
  s.channels.upsert({ id: CH, name: 'spam-de-bots' });
  assert.equal(s.channels.setLastSeen(CH, '999999999999999999'), true);
  assert.equal(s.channels.setLastSeen(CH, '1000000000000000000'), true, 'longer snowflake is newer');
  assert.equal(s.channels.setLastSeen(CH, '999999999999999999'), false);
  s.channels.setLastSummarySeq(CH, 42);
  s.channels.upsert({ id: CH, name: 'spam-renommé' });
  assert.deepEqual(s.channels.get(CH), { id: CH, name: 'spam-renommé', parentId: null, lastSeenId: '1000000000000000000', lastSummarySeq: 42 });
  s.channels.setLastSeen(CH2, 'm5');
  assert.equal(s.channels.get(CH2)?.name, null);
  assert.deepEqual(s.channels.all().map((c) => c.id), [CH, CH2]);
  assert.equal(idGreater('m10', 'm9'), true);
  assert.equal(idGreater('20', '3'), true);
  s.close();
});

test('claims: part texts are not stored, state changes, lookup by sent id, boot cancels the unsent', () => {
  const s = openMemoryStore();
  s.claims.upsert(makeClaim());
  const stored = s.claims.get('c_1');
  assert.deepEqual(stored?.parts.map((p) => p.chars), [5, 7]);
  assert.ok(!JSON.stringify(s.db.all('SELECT json FROM claims')).includes('jsp mdr'));
  assert.equal(stored?.plan.reasonText, 'on te parle');

  assert.equal(s.claims.setState('c_1', 'typing'), true);
  assert.equal(s.claims.get('c_1')?.state, 'typing');
  s.claims.upsert(makeClaim({ id: 'c_2', state: 'sent', sentIds: ['5001', '5002'], createdAt: T0 + 1 }));
  s.claims.upsert(makeClaim({ id: 'c_3', state: 'cancelled', reason: 'stale' }));
  s.claims.upsert({ ...makeClaim({ id: 'c_4', state: 'planned' }), reservation: { keys: ['server#0'], amount: 1, remaining: 1, ts: 0 } });
  assert.equal(s.claims.bySentId('5002')?.id, 'c_2');
  assert.equal(s.claims.bySentId('5003'), null);

  const cancelled = s.claims.cancelUnsent();
  assert.deepEqual(cancelled.map((c) => [c.id, c.state, c.reason]), [['c_1', 'cancelled', 'restart'], ['c_4', 'cancelled', 'restart']]);
  assert.deepEqual(cancelled[1].reservation, { keys: ['server#0'], amount: 1, remaining: 1, ts: 0 });
  assert.equal(s.claims.get('c_1')?.reason, 'restart');
  assert.equal(s.db.get("SELECT state FROM claims WHERE id = 'c_4'")?.state, 'cancelled');
  assert.deepEqual(s.claims.byState(['sent']).map((c) => c.id), ['c_2']);
  assert.equal(s.claims.setState('nope', 'sent'), false);
  s.close();
});

test('traces: insert, get, recent filters, byMessage', () => {
  const s = openMemoryStore();
  s.traces.insert({ id: 't_1', ts: T0, channelId: CH, kind: 'tick', data: { burst: ['101', '102'], claims: [] } });
  s.traces.insert({ id: 't_2', ts: T0 + 10, channelId: CH, kind: 'late', data: { burst: ['102'], claims: [] } });
  s.traces.insert({ id: 't_3', ts: T0 + 20, channelId: CH2, kind: 'tick', data: { burst: ['201'], claims: [] } });
  assert.deepEqual(s.traces.get('t_1')?.data, { burst: ['101', '102'], claims: [] });
  assert.deepEqual(s.traces.recent().map((t) => t.id), ['t_3', 't_2', 't_1']);
  assert.deepEqual(s.traces.recent({ channelId: CH }).map((t) => t.id), ['t_2', 't_1']);
  assert.deepEqual(s.traces.recent({ kind: 'tick', limit: 1 }).map((t) => t.id), ['t_3']);
  assert.equal(s.traces.byMessage('102')?.id, 't_2');
  assert.equal(s.traces.byMessage('101')?.id, 't_1');
  assert.equal(s.traces.byMessage('999'), null);
  s.close();
});

test('outputs: newest first per persona, optional channel filter', () => {
  const s = openMemoryStore();
  s.outputs.insert({ id: '5001', personaId: 'exemple', channelId: CH, ts: T0, text: 'grave', score: { total: 0.4 }, promptHash: 'ab' });
  s.outputs.insert({ id: '5002', personaId: 'exemple', channelId: CH2, ts: T0 + 5, text: 'jsp' });
  s.outputs.insert({ id: '5003', personaId: 'autre', channelId: CH, ts: T0 + 9, text: 'ok' });
  assert.deepEqual(s.outputs.recent('exemple').map((o) => o.text), ['jsp', 'grave']);
  assert.deepEqual(s.outputs.recent('exemple', { channelId: CH }).map((o) => o.id), ['5001']);
  assert.deepEqual(s.outputs.get('5001'), { id: '5001', personaId: 'exemple', channelId: CH, ts: T0, text: 'grave', score: { total: 0.4 }, promptHash: 'ab' });
  assert.equal(s.outputs.get('5002')?.score, null);
  s.close();
});

test('summaries: latest and list per channel', () => {
  const s = openMemoryStore();
  assert.equal(s.summaries.latest(CH), null);
  s.summaries.add({ channelId: CH, uptoSeq: 30, ts: T0, data: { resume: 'a' } });
  s.summaries.add({ channelId: CH, uptoSeq: 60, ts: T0 + 1, data: { resume: 'b' } });
  s.summaries.add({ channelId: CH, uptoSeq: 60, ts: T0 + 2, data: { resume: 'b2' } });
  assert.deepEqual(s.summaries.latest(CH), { channelId: CH, uptoSeq: 60, ts: T0 + 2, data: { resume: 'b2' }, stale: false });
  assert.deepEqual(s.summaries.list(CH).map((x) => x.uptoSeq), [60, 30]);
  s.close();
});

test('summaries (A7.9): a deleted message marks every summary that may contain it stale; a new one clears it', () => {
  const s = openMemoryStore();
  assert.equal(s.summaries.markStale(CH, 5), false, 'no summary yet');
  s.summaries.add({ channelId: CH, uptoSeq: 30, ts: T0, data: { resume: 'a' } });
  s.summaries.add({ channelId: CH, uptoSeq: 60, ts: T0 + 1, data: { resume: 'b' } });
  assert.equal(s.summaries.markStale(CH, 61), false, 'a message after the summary is not in it');
  assert.equal(s.summaries.latest(CH)?.stale, false);
  // seq 45: only in the latest (uptoSeq 60); the older one (30) stays a clean base for the regeneration
  assert.equal(s.summaries.markStale(CH, 45), true);
  assert.deepEqual(s.summaries.list(CH).map((x) => [x.uptoSeq, x.stale]), [[60, true], [30, false]]);
  // seq 12: in both, since each summary call reads the previous summary (§12) — the older one must not be the base
  assert.equal(s.summaries.markStale(CH, 12), true);
  assert.deepEqual(s.summaries.list(CH).map((x) => [x.uptoSeq, x.stale]), [[60, true], [30, true]]);
  s.summaries.add({ channelId: CH, uptoSeq: 75, ts: T0 + 2, data: { resume: 'c' } });
  assert.equal(s.summaries.latest(CH)?.stale, false, 'the regenerated summary is fresh');
  assert.equal(s.summaries.markStale(CH2), false);
  assert.equal(s.summaries.markStale(CH, null), true, 'unknown seq: every summary of the channel is marked, to be safe');
  assert.deepEqual(s.summaries.list(CH).map((x) => x.stale), [true, true, true]);
  s.close();
});

test('migration v2 adds summaries.stale to an existing v1 file, keeping its rows', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-repos-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'runtime.sqlite');
  const { openDatabase } = require('../../src/store/db');
  const { MIGRATIONS } = require('../../src/store/repos');
  const v1 = openDatabase(file, { migrations: MIGRATIONS.slice(0, 1) });
  v1.run('INSERT INTO summaries(channel_id, upto_seq, ts, json) VALUES (?, ?, ?, ?)', CH, 10, T0, '{"resume":"v1"}');
  v1.close();
  const s = openDb(file);
  assert.equal(s.db.schemaVersion(), 2);
  assert.deepEqual(s.summaries.latest(CH), { channelId: CH, uptoSeq: 10, ts: T0, data: { resume: 'v1' }, stale: false });
  s.close();
});

test('facts: active filters, delete by source message, forget, expiry required', () => {
  const s = openMemoryStore();
  const base = { origin: 'chat', category: 'jeux', conf: 0.7, createdAt: T0, expiresAt: T0 + 86_400_000 };
  const a = s.facts.insert({ ...base, subject: 'alex', text: 'joue à un jeu', sourceIds: ['101', '102'] });
  s.facts.insert({ ...base, subject: 'sam', text: 'a fini le jeu', sourceIds: ['103'], conf: 1 });
  s.facts.insert({ ...base, subject: 'exemple', origin: 'self', text: 'a promis une game', sourceIds: [] });
  s.facts.insert({ ...base, subject: 'alex', text: 'expiré', sourceIds: [], expiresAt: T0 });
  assert.deepEqual(s.facts.active({ now: T0 }).map((f) => f.subject), ['sam', 'exemple', 'alex'], 'conf, then newest');
  assert.deepEqual(s.facts.active({ now: T0, subjects: ['alex'] }).map((f) => f.text), ['joue à un jeu']);
  assert.deepEqual(s.facts.active({ now: T0, origin: 'self' }).map((f) => f.subject), ['exemple']);
  assert.deepEqual(s.facts.get(a)?.sourceIds, ['101', '102']);
  assert.equal(s.facts.deleteBySource('102'), 1);
  assert.equal(s.facts.get(a), null);
  assert.equal(s.facts.forget('sam'), 1);
  // `pb forget all` (A7.9): every fact, the bots' own self-claims included
  assert.equal(s.facts.active({ now: T0, origin: 'self' }).length, 1);
  assert.equal(s.facts.forget('all'), 2);
  assert.equal(s.db.get('SELECT count(*) AS n FROM facts')?.n, 0);
  assert.throws(() => s.facts.insert({ ...base, subject: 'x', text: 'y', sourceIds: [], expiresAt: /** @type {any} */ (null) }), /expiresAt requis/);
  s.close();
});

test('purgeMessage: tombstone + derived facts + stale summary in one go', () => {
  const s = openMemoryStore();
  s.turns.upsert(turn('101', 1));
  s.turns.upsert(turn('102', 2));
  s.facts.insert({ subject: 'alex', origin: 'chat', category: 'jeux', text: 'x', sourceIds: ['101'], conf: 1, createdAt: T0, expiresAt: T0 + 1e9 });
  assert.deepEqual(s.purgeMessage('101'), { turn: true, facts: 1, summaryStale: false }, 'no summary yet');
  s.summaries.add({ channelId: CH, uptoSeq: 1, ts: T0, data: {} });
  assert.deepEqual(s.purgeMessage('102'), { turn: true, facts: 0, summaryStale: false }, 'seq 2 is after the summary');
  assert.deepEqual(s.purgeMessage('101'), { turn: true, facts: 0, summaryStale: true });
  assert.equal(s.summaries.latest(CH)?.stale, true);
  // a message that was never stored: the channel's latest summary is marked, to be safe
  s.summaries.add({ channelId: CH, uptoSeq: 2, ts: T0, data: {} });
  assert.deepEqual(s.purgeMessage('999', CH), { turn: false, facts: 0, summaryStale: true });
  assert.deepEqual(s.purgeMessage('998'), { turn: false, facts: 0, summaryStale: false }, 'unknown channel');
  // the tombstone is never resurrected by a late upsert
  assert.equal(s.turns.upsert(turn('101', 1, { text: 'revenu', textRaw: 'revenu' })), false);
  assert.equal(s.turns.get('101')?.turn.text, '');
  s.close();
});

test('llmCalls: spend since a time and per-purpose summary', () => {
  const s = openMemoryStore();
  const call = { purpose: 'reply', model: 'mistral-small-latest', inTok: 3600, outTok: 105, usd: 0.0006, ms: 900, status: 'ok' };
  s.llmCalls.insert({ ...call, ts: T0 - 10 });
  s.llmCalls.insert({ ...call, ts: T0, cachedTok: 1000, promptHash: 'h1' });
  s.llmCalls.insert({ ...call, ts: T0 + 1, status: 'error:429', usd: 0 });
  s.llmCalls.insert({ ...call, ts: T0 + 2, purpose: 'moderation', model: 'mistral-moderation-2603', usd: 0, status: 'cache', cacheHit: true });
  assert.ok(Math.abs(s.llmCalls.usdSince(T0) - 0.0006) < 1e-12);
  assert.deepEqual(s.llmCalls.summary(T0), [
    { purpose: 'reply', model: 'mistral-small-latest', calls: 2, inTok: 7200, outTok: 210, cachedTok: 1000, usd: 0.0006, errors: 1, cacheHits: 0 },
    { purpose: 'moderation', model: 'mistral-moderation-2603', calls: 1, inTok: 3600, outTok: 105, cachedTok: 0, usd: 0, errors: 0, cacheHits: 1 },
  ]);
  s.close();
});

test('mutes: scopes, longest mute wins, expiry', () => {
  const s = openMemoryStore();
  assert.equal(muteScope({}), 'all');
  assert.equal(muteScope({ personaId: 'exemple', channelId: CH }), `persona:exemple|channel:${CH}`);
  const kill = s.mutes.set(muteScope({ channelId: CH }), T0 + 3_600_000);
  assert.equal(kill, T0 + 3_600_000);
  assert.equal(s.mutes.set(muteScope({ channelId: CH }), T0 + 60_000), T0 + 3_600_000, 'shorter mute does not shorten');
  s.mutes.set(muteScope({ personaId: 'exemple', channelId: CH2 }), T0 + 7_200_000);
  assert.deepEqual(s.mutes.isMuted({ personaId: 'exemple', channelId: CH }, T0), { scope: `channel:${CH}`, until: T0 + 3_600_000 });
  assert.deepEqual(s.mutes.isMuted({ personaId: 'exemple', channelId: CH2 }, T0)?.until, T0 + 7_200_000);
  assert.equal(s.mutes.isMuted({ personaId: 'autre', channelId: CH2 }, T0), null);
  assert.equal(s.mutes.isMuted({ channelId: CH }, T0 + 3_600_000), null, 'expired at until');
  s.mutes.set('all', T0 + 10);
  assert.equal(s.mutes.isMuted({ personaId: 'autre' }, T0)?.scope, 'all');
  assert.equal(s.mutes.until('all', T0), T0 + 10);
  assert.equal(s.mutes.clear('all'), true);
  assert.equal(s.mutes.until('all', T0), null);
  assert.deepEqual(s.mutes.active(T0).map((m) => m.scope), [`channel:${CH}`, `persona:exemple|channel:${CH2}`]);
  assert.equal(s.mutes.deleteExpired(T0 + 3_600_000), 1);
  s.close();
});

test('kv: JSON values with a fallback', () => {
  const s = openMemoryStore();
  assert.equal(s.kv.get('x', 7), 7);
  s.kv.set('x', { a: [1, 'deux'] });
  assert.deepEqual(s.kv.get('x', null), { a: [1, 'deux'] });
  s.kv.set('x', null);
  assert.equal(s.kv.get('x', 7), null);
  assert.equal(s.kv.delete('x'), true);
  assert.throws(() => s.kv.set('y', undefined), /undefined/);
  s.close();
});

test('the file store survives a reopen (write-through persistence)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'runtime.sqlite');
  const a = openDb(file);
  a.turns.upsertMany([turn('101', 1), turn('102', 2)]);
  a.channels.setLastSeen(CH, '102');
  a.close();
  const b = openDb(file);
  assert.deepEqual(b.turns.recent(CH).map((x) => x.id), ['101', '102']);
  assert.equal(b.turns.maxSeq(CH), 2);
  assert.equal(b.channels.get(CH)?.lastSeenId, '102');
  b.close();
});

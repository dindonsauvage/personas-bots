'use strict';
/** WP4 exit criterion: caps counters (§8.6) — all-or-nothing reservation, release, rolling windows, persistence. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openDb, openMemoryStore } = require('../../src/store/db');
const { BUCKET_MS } = require('../../src/store/repos');
const { makeRng } = require('../../src/core/rng');

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 9, 9, 19, 0, 0);

/** The three §8.6 caps for one claim. @param {string} persona @param {string} channel */
const caps = (persona, channel) => [
  { name: `persona:${persona}`, limit: 12, windowMs: HOUR },
  { name: `channel:${channel}`, limit: 30, windowMs: HOUR },
  { name: 'server', limit: 60, windowMs: HOUR },
];

test('reserve takes one unit on every counter, up to the limit', () => {
  const s = openMemoryStore();
  for (let i = 0; i < 12; i++) {
    const r = s.counters.reserve(caps('a', 'c1'), T0 + i * 1000);
    assert.ok(r.reservation, `reservation ${i}`);
    assert.equal(r.blocked, null);
  }
  const over = s.counters.reserve(caps('a', 'c1'), T0 + 20_000);
  assert.deepEqual(over, { reservation: null, blocked: 'persona:a' });
  assert.equal(s.counters.count('persona:a', HOUR, T0 + 20_000), 12);
  assert.equal(s.counters.count('channel:c1', HOUR, T0 + 20_000), 12);
  assert.equal(s.counters.count('server', HOUR, T0 + 20_000), 12);
  s.close();
});

test('all-or-nothing: a full counter blocks the reservation and nothing is taken on the others', () => {
  const s = openMemoryStore();
  for (let p = 0; p < 5; p++) for (let i = 0; i < 6; i++) assert.ok(s.counters.reserve(caps(`p${p}`, 'c1'), T0).reservation);
  assert.equal(s.counters.count('channel:c1', HOUR, T0), 30);
  const blocked = s.counters.reserve(caps('p9', 'c1'), T0);
  assert.equal(blocked.blocked, 'channel:c1');
  assert.equal(s.counters.count('persona:p9', HOUR, T0), 0, 'persona counter untouched');
  assert.equal(s.counters.count('server', HOUR, T0), 30, 'server counter untouched');
  // another channel still has room, until the server cap
  for (let i = 0; i < 30; i++) assert.ok(s.counters.reserve(caps(`q${i % 5}`, 'c2'), T0).reservation);
  assert.equal(s.counters.reserve(caps('z', 'c3'), T0).blocked, 'server');
  s.close();
});

test('check is read-only and reports the first counter that would overflow', () => {
  const s = openMemoryStore();
  const spec = [{ name: 'persona:a', limit: 2, windowMs: HOUR }];
  assert.equal(s.counters.check(spec, T0), null);
  assert.equal(s.counters.check(spec, T0, 3), 'persona:a');
  assert.equal(s.counters.count('persona:a', HOUR, T0), 0);
  assert.ok(s.counters.reserve(spec, T0, 2).reservation);
  assert.equal(s.counters.check(spec, T0), 'persona:a');
  assert.equal(s.counters.check([{ name: 'x', limit: 0, windowMs: HOUR }], T0), 'x', 'limit 0 blocks everything');
  s.close();
});

test('release gives the units back (once), even after the window has moved on', () => {
  const s = openMemoryStore();
  const spec = [{ name: 'persona:a', limit: 3, windowMs: HOUR }];
  const r1 = s.counters.reserve(spec, T0, 2).reservation;
  assert.ok(r1);
  assert.equal(s.counters.reserve(spec, T0 + 1000, 2).blocked, 'persona:a');
  assert.equal(s.counters.release(r1, 1), 1, 'partial: one part was sent');
  assert.equal(r1.remaining, 1);
  assert.equal(s.counters.count('persona:a', HOUR, T0 + 1000), 1);
  assert.equal(s.counters.release(r1), 1);
  assert.equal(s.counters.release(r1), 0, 'double release is a no-op');
  assert.equal(s.counters.count('persona:a', HOUR, T0 + 1000), 0);

  const r2 = s.counters.reserve(spec, T0 + 5 * 60_000, 3).reservation;
  assert.ok(r2);
  const later = T0 + 40 * 60_000;
  assert.equal(s.counters.reserve(spec, later).blocked, 'persona:a');
  s.counters.release(r2); // cancelled 35 min later: the units come back in the bucket they were taken from
  assert.equal(s.counters.count('persona:a', HOUR, later), 0);
  assert.ok(s.counters.reserve(spec, later, 3).reservation);
  // a reservation survives JSON (stored inside a claim)
  const r3 = JSON.parse(JSON.stringify(s.counters.reserve([{ name: 'other', limit: 1, windowMs: HOUR }], later).reservation));
  assert.equal(s.counters.release(r3), 1);
  assert.equal(s.counters.count('other', HOUR, later), 0);
  s.close();
});

test('rolling window: units leave the window one hour (at most one bucket more) after they were taken', () => {
  const s = openMemoryStore();
  const spec = [{ name: 'persona:a', limit: 12, windowMs: HOUR }];
  for (let i = 0; i < 12; i++) assert.ok(s.counters.reserve(spec, T0 + i * 60_000).reservation);
  assert.equal(s.counters.reserve(spec, T0 + HOUR - 1).blocked, 'persona:a');
  assert.equal(s.counters.reserve(spec, T0 + HOUR + 30_000).blocked, 'persona:a', 'conservative at the far edge');
  assert.ok(s.counters.reserve(spec, T0 + HOUR + BUCKET_MS).reservation, 'the first unit has left the window');
  s.close();
});

test('property: under random load no cap is ever exceeded over any rolling hour', () => {
  const s = openMemoryStore();
  const rng = makeRng('wp4-caps');
  const personas = ['a', 'b', 'c', 'd'];
  const channels = ['c1', 'c2'];
  /** @type {{ ts: number, persona: string, channel: string, units: number, res: import('../../src/store/repos').Reservation }[]} */
  const kept = [];
  let now = T0;
  for (let i = 0; i < 3000; i++) {
    now += Math.floor(rng.u() * 90_000);
    const persona = rng.pick(personas);
    const channel = rng.pick(channels);
    const amount = 1 + Math.floor(rng.u() * 3);
    const { reservation } = s.counters.reserve(caps(persona, channel), now, amount);
    if (!reservation) continue;
    if (rng.u() < 0.25) {
      s.counters.release(reservation, rng.u() < 0.5 ? amount : 1);
    }
    if (reservation.remaining > 0) kept.push({ ts: now, persona, channel, units: reservation.remaining, res: reservation });
  }
  assert.ok(kept.length > 300, `enough traffic (${kept.length})`);
  /** @param {(k: typeof kept[number]) => boolean} f @param {number} limit @param {string} what */
  const assertWindow = (f, limit, what) => {
    const ev = kept.filter(f);
    for (let i = 0, j = 0, sum = 0; i < ev.length; i++) {
      sum += ev[i].units;
      while (ev[j].ts <= ev[i].ts - HOUR) sum -= ev[j++].units;
      assert.ok(sum <= limit, `${what}: ${sum} > ${limit} in the hour before ${ev[i].ts}`);
    }
  };
  for (const p of personas) assertWindow((k) => k.persona === p, 12, `persona ${p}`);
  for (const c of channels) assertWindow((k) => k.channel === c, 30, `channel ${c}`);
  assertWindow(() => true, 60, 'server');
  s.close();
});

test('add and count for plain counters; invalid specs are refused', () => {
  const s = openMemoryStore();
  s.counters.add('reactions:a', 1, T0);
  s.counters.add('reactions:a', 2, T0 + 30 * 60_000);
  assert.equal(s.counters.count('reactions:a', HOUR, T0 + 59 * 60_000), 3);
  assert.equal(s.counters.count('reactions:a', HOUR, T0 + 2 * HOUR), 0);
  assert.equal(s.counters.count('reactions', HOUR, T0 + 59 * 60_000), 0, 'a name is not a prefix match');
  assert.throws(() => s.counters.add('bad#name', 1, T0), /nom invalide/);
  assert.throws(() => s.counters.add('x', 0, T0), /quantité/);
  assert.throws(() => s.counters.reserve([{ name: 'x', limit: 1, windowMs: HOUR }, { name: 'x', limit: 2, windowMs: HOUR }], T0), /deux fois/);
  assert.throws(() => s.counters.reserve([{ name: 'x', limit: -1, windowMs: HOUR }], T0), /limite/);
  assert.throws(() => s.counters.reserve([{ name: 'x', limit: 1, windowMs: 1000 }], T0), /fenêtre/);
  assert.throws(() => s.counters.reserve([{ name: 'x', limit: 1, windowMs: 8 * 86_400_000 }], T0), /fenêtre/);
  assert.throws(() => s.counters.reserve([{ name: 'x', limit: 1, windowMs: HOUR }], T0, 1.5), /quantité/);
  s.close();
});

test('daily window (initiative per day) on the same buckets', () => {
  const s = openMemoryStore();
  const spec = [{ name: 'initiative:a', limit: 2, windowMs: 86_400_000 }];
  assert.ok(s.counters.reserve(spec, T0).reservation);
  assert.ok(s.counters.reserve(spec, T0 + 6 * HOUR).reservation);
  assert.equal(s.counters.reserve(spec, T0 + 23 * HOUR).blocked, 'initiative:a');
  assert.ok(s.counters.reserve(spec, T0 + 24 * HOUR + BUCKET_MS).reservation);
  s.close();
});

/**
 * @param {string} id @param {import('../../src/types').ClaimState} state @param {string[]} sentIds @param {unknown} [reservation]
 * @returns {import('../../src/types').Claim}
 */
const claimWith = (id, state, sentIds, reservation) => /** @type {any} */ ({
  id, personaId: 'a', channelId: 'c1', kind: 'reply', anchorId: null, createdSeq: 0, composeSeq: null, createdAt: T0,
  cond: 'cold', L: 1, sendAt: T0, genStartAt: T0,
  plan: { ctxType: 'statement', bucket: 'S', parts: 3, laugh: false, gifOk: false, reasonText: '', twin: 'AWAY', noCommit: false, estChars: 10 },
  state, regen: 0, forceReply: false, reason: null, parts: [], sentIds, traceId: 't', ...(reservation ? { reservation } : {}),
});

test('boot (C16): cancelUnsentClaims gives back only the units of parts that were never sent', () => {
  const s = openMemoryStore();
  const spec = caps('a', 'c1');
  const r1 = s.counters.reserve(spec, T0, 3).reservation; // planned: nothing sent
  const r2 = s.counters.reserve(spec, T0, 3).reservation; // typing part 2: part 1 already posted
  const r3 = s.counters.reserve(spec, T0, 2).reservation; // sent: not touched
  assert.ok(r1 && r2 && r3);
  s.claims.upsert(claimWith('c_1', 'planned', [], r1));
  s.claims.upsert(claimWith('c_2', 'typing', ['5001'], r2));
  s.claims.upsert(claimWith('c_3', 'sent', ['5002', '5003'], r3));
  s.claims.upsert(claimWith('c_4', 'composing', [], { keys: ['persona:a#0'], amount: 1 })); // malformed: no `remaining`
  s.claims.upsert(claimWith('c_5', 'composing', []));
  assert.equal(s.counters.count('persona:a', HOUR, T0), 8);

  const cancelled = s.cancelUnsentClaims();
  assert.deepEqual(cancelled.map((c) => [c.id, c.state, c.reason]), [
    ['c_1', 'cancelled', 'restart'], ['c_2', 'cancelled', 'restart'], ['c_4', 'cancelled', 'restart'], ['c_5', 'cancelled', 'restart'],
  ]);
  assert.equal(s.counters.count('persona:a', HOUR, T0), 3, 'the posted part of c_2 and both parts of c_3 still count');
  assert.equal(s.counters.count('server', HOUR, T0), 3);
  assert.equal(cancelled[1].reservation?.remaining, 1);
  assert.deepEqual(s.cancelUnsentClaims(), [], 'a second boot finds nothing to cancel');
  assert.equal(s.counters.count('persona:a', HOUR, T0), 3);
  s.close();
});

test('reservations persist in the file across a restart', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'runtime.sqlite');
  const a = openDb(file);
  const spec = [{ name: 'server', limit: 2, windowMs: HOUR }];
  assert.ok(a.counters.reserve(spec, T0, 2).reservation);
  a.close();
  const b = openDb(file);
  assert.equal(b.counters.reserve(spec, T0 + 1000).blocked, 'server');
  b.close();
});

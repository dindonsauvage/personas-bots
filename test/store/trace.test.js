'use strict';
/** WP4: decision traces (§8.8) — console line, storage, why/explain. Synthetic persona ids only (A2). */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createTracer, formatTraceLine, explain, formatExplain, fmtP, fmtMs } = require('../../src/obs/trace');
const { openMemoryStore } = require('../../src/store/db');
const { VirtualClock } = require('../../src/core/clock');
const { createLogger } = require('../../src/obs/log');

/** @typedef {import('../../src/obs/trace').DecisionTrace} DecisionTrace */

const TS = Date.UTC(2026, 9, 9, 19, 42, 10); // 21:42 in Paris
const CH = '900000000000000101';

/** The §8.8 example, with synthetic personas. @returns {DecisionTrace} */
function example() {
  return {
    traceId: 't_9f2', ts: TS, ch: CH, burst: ['9001', '9002'], author: 'alex',
    scene: { q: true, group: false, rw: false },
    addr: { bots: { exemple: { w: 0.7, why: 'name' } } }, k: 0,
    cands: {
      exemple: { gate: null, x: [0.7, 0], h0: 0.41, twin: 'AWAY', h: 0.41, u: 0.22, fired: true, cond: 'addressed', L: 8200, claim: 'c_77' },
      autre: { gate: 'busy' },
      tiers: { gate: null, h0: 0.06, twin: 'AWAY', h: 0.06, u: 0.5, fired: false },
      quart: { gate: null, h0: 0.02, twin: 'HERE', h: 0.01, u: 0.9, fired: false },
      cinq: { gate: 'disabled' },
    },
    claims: ['c_77'], reason: 'winner exemple',
  };
}

const lineOptions = {
  channelName: (/** @type {string} */ id) => (id === CH ? 'spam' : null),
  label: (/** @type {string} */ a) => a[0].toUpperCase() + a.slice(1),
};

test('the console line reproduces the §8.8 example', () => {
  assert.equal(
    formatTraceLine(example(), lineOptions),
    '#spam 21:42 burst(Alex×2,q) addr=exemple:.7 → exemple .41@+8.2s | autre busy | tiers .06 | silence-rest',
  );
});

test('lines without a claim start with the reason; drops, late answers, flags and unknown channels', () => {
  assert.equal(
    formatTraceLine({ traceId: 't', ts: TS, ch: '42', burst: ['1'], author: 'alex', claims: [], reason: 'chain-cap' }),
    '#42 21:42 burst(alex×1) → chain-cap',
  );
  const t = example();
  t.claims = [];
  t.reason = 'silence';
  t.scene = { q: false, group: true, rw: true };
  if (t.cands) {
    t.cands.exemple = { ...t.cands.exemple, fired: false, lateMs: 25 * 60_000, claim: undefined };
    t.cands.tiers = { ...t.cands.tiers, fired: true, L: 4000, claim: null };
  }
  assert.equal(
    formatTraceLine(t, lineOptions),
    '#spam 21:42 burst(Alex×2,g,rw) addr=exemple:.7 → silence | tiers .06@+4.0s drop | autre busy | exemple late+25m | silence-rest',
  );
});

test('a claim without candidates (initiative, late answer) still ends with its reason', () => {
  assert.equal(
    formatTraceLine({ traceId: 't', ts: TS, ch: CH, burst: [], author: 'exemple', claims: ['c_9'], reason: 'initiative exemple' }, lineOptions),
    '#spam 21:42 burst(Exemple×0) → initiative exemple',
  );
});

test('number formats', () => {
  assert.deepEqual([0.41, 0.7, 0.06, 1, 0, 0.004, 0.999, NaN].map(fmtP), ['.41', '.7', '.06', '1', '0', '.004', '1', '?']);
  assert.deepEqual([8200, 99_999, 25 * 60_000, 3 * 3_600_000, undefined].map(fmtMs), ['8.2s', '100.0s', '25m', '3.0h', '?']);
});

test('the line carries no message text even when the trace is large', () => {
  const line = formatTraceLine(example(), lineOptions);
  assert.ok(!/[«»]/.test(line));
  assert.ok(line.length < 200);
});

test('record stores the trace and logs one info line; ids are unique', () => {
  const store = openMemoryStore();
  const clock = new VirtualClock(TS);
  /** @type {string[]} */
  const lines = [];
  const log = createLogger({ level: 'info', sink: (l) => lines.push(l), now: () => clock.now() });
  const tracer = createTracer({ clock, store, log, ...lineOptions });
  const ids = new Set(Array.from({ length: 100 }, () => tracer.newId()));
  assert.equal(ids.size, 100);
  assert.match(tracer.newId('c'), /^c_[0-9a-z]+_[0-9a-z]+$/);

  tracer.record(example());
  tracer.record({ ...example(), traceId: 't_late', claims: [], reason: 'late-cancel' }, 'late');
  assert.equal(store.traces.get('t_9f2')?.kind, 'tick');
  assert.deepEqual(store.traces.get('t_9f2')?.data, example());
  assert.equal(store.traces.get('t_late')?.kind, 'late');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /INFO  #spam 21:42 burst\(Alex×2,q\) addr=exemple:\.7 → exemple \.41@\+8\.2s/);
  assert.match(lines[1], / kind=late$/);
  store.close();
});

test('record survives a store failure', () => {
  const store = openMemoryStore();
  store.close();
  /** @type {string[]} */
  const lines = [];
  const tracer = createTracer({ clock: new VirtualClock(TS), store, log: createLogger({ sink: (l) => lines.push(l) }) });
  tracer.record(example());
  assert.equal(lines.length, 2);
  assert.match(lines[0], /WARN  trace non enregistrée traceId=t_9f2/);
});

test('record never throws on a malformed trace or a failing label callback (a tick must not break)', () => {
  const store = openMemoryStore();
  /** @type {string[]} */
  const lines = [];
  const log = createLogger({ sink: (l) => lines.push(l) });
  const tracer = createTracer({ clock: new VirtualClock(TS), store, log, ...lineOptions });
  // invalid time, no burst, no claims: the row is refused (ts NOT NULL) but the tick goes on
  tracer.record(/** @type {any} */ ({ traceId: 't_nan', ts: NaN, ch: CH, author: 'alex', reason: 'silence' }));
  assert.match(lines[0], /WARN  trace non enregistrée traceId=t_nan/);
  assert.match(lines[1], /INFO  #spam --:-- burst\(Alex×0\) → silence$/);

  const throwing = createTracer({ clock: new VirtualClock(TS), store, log, label: () => { throw new Error('boom'); } });
  throwing.record(example());
  assert.ok(store.traces.get('t_9f2'), 'stored before the line is formatted');
  assert.match(lines[2], /WARN  ligne de trace illisible traceId=t_9f2/);
  assert.equal(lines.length, 3);
  store.close();
});

test('explain follows message → trace → claims → output; formatExplain hides the text by default', () => {
  const store = openMemoryStore();
  const tracer = createTracer({ clock: new VirtualClock(TS), store });
  tracer.record(example());
  store.claims.upsert({
    id: 'c_77', personaId: 'exemple', channelId: CH, kind: 'reply', anchorId: '9002', createdSeq: 2, composeSeq: 3, createdAt: TS,
    cond: 'addressed', L: 8200, sendAt: TS + 8200, genStartAt: TS + 1000,
    plan: { ctxType: 'addressed', bucket: 'S', parts: 1, laugh: false, gifOk: false, reasonText: '', twin: 'AWAY', noCommit: false, estChars: 20 },
    state: 'sent', regen: 0, forceReply: false, reason: null,
    parts: [{ text: 'coup dur', mentionIds: [], replyTo: null, typingMs: 2000, gapMs: 0 }], sentIds: ['9100'], traceId: 't_9f2',
  });
  store.outputs.insert({ id: '9100', personaId: 'exemple', channelId: CH, ts: TS + 8200, text: 'coup dur', score: { total: 0.5 } });

  for (const ref of ['9100', 'c_77', 't_9f2', '9001']) {
    const r = explain(store, ref);
    assert.equal(r.trace?.id, 't_9f2', ref);
    assert.deepEqual(r.claims.map((c) => c.id), ['c_77'], ref);
  }
  const fromSent = explain(store, '9100');
  assert.equal(fromSent.output?.id, '9100');
  const text = formatExplain(fromSent);
  assert.match(text, /trace t_9f2 · tick · salon 900000000000000101/);
  assert.match(text, /exemple : h0=\.41 jumeau=AWAY h=\.41 u=\.22 → tiré \(addressed, L=8\.2s\) → c_77/);
  assert.match(text, /autre : écarté \(busy\)/);
  assert.match(text, /claim c_77 \(exemple, reply\) : sent · 1 partie\(s\), 8 car\. · envoyés 1/);
  assert.ok(!text.includes('coup dur'));
  assert.match(formatExplain(fromSent, { withText: true }), /« coup dur »/);
  assert.match(formatExplain(explain(store, 'inconnu')), /rien trouvé/);
  store.close();
});

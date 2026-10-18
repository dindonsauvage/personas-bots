'use strict';
/** Claims (SPEC §8.6, §9.2): caps reservation, state machine, persistence. Synthetic data, in-memory store. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { Claims } = require('../../src/core/claims');
const { openMemoryStore } = require('../../src/store/db');
const { T0, CH } = require('./helpers');

const HOUR = 3_600_000;

/** @param {{ personaPerHour?: number, channelPerHour?: number, serverPerHour?: number }} [caps] */
function kit(caps = {}) {
  const store = openMemoryStore();
  let n = 0;
  const claims = new Claims({
    store, caps: { personaPerHour: 12, channelPerHour: 30, serverPerHour: 60, ...caps }, newId: () => `c${(n++).toString(36)}`,
  });
  /** @param {Partial<import('../../src/core/claims').ClaimInput>} [o] */
  const draft = (o = {}) => ({
    personaId: 'exemple', channelId: CH, kind: /** @type {const} */ ('reply'), anchorId: 'm1', createdSeq: 3, cond: /** @type {const} */ ('addressed'),
    L: 9000, sendAt: T0 + 9000, forceReply: false,
    plan: { ctxType: /** @type {const} */ ('addressed'), bucket: /** @type {const} */ ('S'), parts: /** @type {1|2|3|4} */ (2), laugh: false, gifOk: false, reasonText: 'Léa te parle', twin: /** @type {const} */ ('AWAY'), noCommit: false, estChars: 28 },
    ...o,
  });
  const count = (/** @type {string} */ name) => store.counters.count(name, HOUR, T0);
  return { store, claims, draft, count };
}

// G14: the hourly caps count replies — one unit per claim, whatever its parts (claims.js module comment)
test('create reserves ONE unit (a reply) on the three caps and saves the claim with its reservation', () => {
  const { store, claims, draft, count } = kit();
  const c = claims.create(draft(), { now: T0, traceId: 't1', genStartAt: T0 + 1000 });
  assert.ok(c);
  assert.equal(c.state, 'planned');
  assert.equal(c.genStartAt, T0 + 1000);
  assert.equal(c.plan.parts, 2, 'the plan keeps its parts');
  assert.equal(claims.units(c.id), 1);
  assert.equal(count('persona:exemple'), 1);
  assert.equal(count(`channel:${CH}`), 1);
  assert.equal(count('server'), 1);
  const stored = /** @type {any} */ (store.claims.get(c.id));
  assert.equal(stored.state, 'planned');
  assert.equal(stored.reservation.remaining, 1);
  assert.equal(claims.activeFor('exemple')?.id, c.id);
  assert.deepEqual(claims.activeIn(CH).map((x) => x.id), [c.id]);
  assert.deepEqual(claims.busyIn(CH), []);
});

test('caps: blocked → null; a reply of several parts takes one unit (G14), the plan is never cut', () => {
  const { claims, draft } = kit({ personaPerHour: 2 });
  assert.equal(claims.capsBlocked('exemple', CH, T0), null);
  const a = claims.create(draft({ plan: { ...draft().plan, parts: 3 } }), { now: T0, traceId: 't', genStartAt: T0 });
  assert.equal(a?.plan.parts, 3, 'three messages, one reply');
  assert.equal(claims.capsBlocked('exemple', CH, T0), null, 'one reply of 2 left');
  const b = claims.create(draft({ plan: { ...draft().plan, parts: 4 } }), { now: T0, traceId: 't', genStartAt: T0 });
  assert.equal(b?.plan.parts, 4);
  assert.equal(claims.capsBlocked('exemple', CH, T0), 'persona:exemple');
  assert.equal(claims.create(draft(), { now: T0, traceId: 't', genStartAt: T0 }), null);
  // another persona is not blocked by this persona's cap
  assert.ok(claims.create(draft({ personaId: 'autre' }), { now: T0, traceId: 't', genStartAt: T0 }));
});

test('state machine (§9.2): legal transitions only; a reply that posted keeps its unit, one that did not gives it back', () => {
  const { store, claims, draft, count } = kit();
  const c = /** @type {import('../../src/types').Claim} */ (claims.create(draft(), { now: T0, traceId: 't', genStartAt: T0 }));
  assert.throws(() => claims.transition(c.id, 'sending'), /transition interdite/);
  claims.transition(c.id, 'composing');
  claims.transition(c.id, 'composing');
  assert.equal(claims.busyIn(CH).length, 1);
  assert.equal(count('persona:exemple'), 1);
  claims.transition(c.id, 'typing');
  claims.transition(c.id, 'sending');
  claims.markSent(c.id, 'out1');
  claims.transition(c.id, 'typing');
  assert.deepEqual(/** @type {any} */ (store.claims.get(c.id)).sentIds, ['out1']);
  claims.transition(c.id, 'cancelled', 'anchor-deleted');
  assert.equal(count('persona:exemple'), 1, 'the reply that posted keeps its unit');
  // a claim that ends without posting gives its unit back
  const d = /** @type {import('../../src/types').Claim} */ (claims.create(draft(), { now: T0, traceId: 't', genStartAt: T0 }));
  assert.equal(count('persona:exemple'), 2);
  claims.transition(d.id, 'cancelled', 'stale');
  assert.equal(count('persona:exemple'), 1);
  assert.equal(claims.get(c.id), null);
  assert.equal(claims.activeFor('exemple'), null);
  const stored = /** @type {any} */ (store.claims.get(c.id));
  assert.equal(stored.state, 'cancelled');
  assert.equal(stored.reason, 'anchor-deleted');
  assert.equal(stored.reservation.remaining, 1);
  assert.throws(() => claims.transition(c.id, 'sent'), /inconnue ou terminée/);
});

test('stored claims never contain the part text', () => {
  const { store, claims, draft } = kit();
  const c = /** @type {import('../../src/types').Claim} */ (claims.create(draft(), { now: T0, traceId: 't', genStartAt: T0 }));
  c.parts = [{ text: 'texte privé du message', mentionIds: [], replyTo: null, typingMs: 1000, gapMs: 0 }];
  claims.save(c);
  const raw = JSON.stringify(store.claims.get(c.id));
  assert.ok(!raw.includes('texte privé'));
  assert.ok(raw.includes('"chars":22'));
});

test('boot rule C16 with the store: unsent claims are cancelled and their unused units released', () => {
  const { store, claims, draft, count } = kit();
  const c = /** @type {import('../../src/types').Claim} */ (claims.create(draft(), { now: T0, traceId: 't', genStartAt: T0 }));
  claims.transition(c.id, 'composing');
  claims.transition(c.id, 'typing');
  claims.transition(c.id, 'sending');
  claims.markSent(c.id, 'out1');
  // the process dies here; the next one boots
  const dropped = store.cancelUnsentClaims('restart');
  assert.deepEqual(dropped.map((x) => x.id), [c.id]);
  assert.equal(count('persona:exemple'), 1);
});

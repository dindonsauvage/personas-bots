'use strict';
/**
 * G15 point 3 (live test 2026-10-20, paraphrased: a question to the whole group — where do we meet? — was asked three
 * times and never answered; the replies planned on it were dropped as "the conversation moved on" when the human asked
 * again): core/questions.js (open question, repeat, answer, press floor), turnTaking.decide's press, the Director's
 * open questions (repeat → press on its tick; a group question unanswered past its window → a fresh tick), staleness rule
 * 3a and rule 3b's exemption. SYNTHETIC world (Camille, Alex, Sam, Léa; personas "exemple", "autre", "tiers").
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeWorld, makeDecideKit, makeModel, stubComposer, U, S, MIN } = require('./helpers');
const { quantiles } = require('../fixtures/synthetic');
const Q = require('../../src/core/questions');
const { namesOf } = require('../../src/core/topic');
const { H_MAX } = require('../../src/core/turnTaking');

/** @typedef {import('../../src/types').Turn} Turn */

test('G15 questions: a « ? » question of a human to the group or to a bot opens; to a human, or without « ? », not', () => {
  const k = makeDecideKit();
  const names = namesOf(k.people);
  const q = k.post('alex', 'on se retrouve à la gare ou au café ce soir ?');
  const g = Q.openQuestion(q, { question: true, group: false, target: null, toOther: false, names });
  assert.ok(g);
  assert.equal(g?.target, null);
  assert.deepEqual(g?.askIds, [q.id]);
  assert.equal(Q.openQuestion(q, { question: true, group: false, target: 'autre', toOther: false, names })?.target, 'autre');
  assert.equal(Q.openQuestion(q, { question: true, group: false, target: null, toOther: true, names }), null, 'meant for someone else');
  assert.ok(Q.openQuestion(q, { question: true, group: true, target: null, toOther: true, names }), 'a group cue wins');
  const remark = k.post('alex', 'vous avez vu le nouveau trailer');
  assert.equal(Q.openQuestion(remark, { question: true, group: false, target: null, toOther: false, names }), null, 'no « ? »');
  const bot = k.post({ persona: 'autre' }, 'on joue ce soir ?');
  assert.equal(Q.openQuestion(bot, { question: true, group: false, target: null, toOther: false, names }), null, 'a bot asks nothing that waits');
});

test('G15 questions: repeats (a question on its words, or « t\'as pas répondu », « allô ? ») by the same human, in time', () => {
  const k = makeDecideKit();
  const names = namesOf(k.people);
  const first = k.post('alex', 'on se retrouve à la gare ou au café ce soir ?');
  const q = /** @type {import('../../src/core/questions').OpenQuestion} */ (Q.openQuestion(first, { question: true, group: false, target: null, toOther: false, names }));
  for (const text of ['ok mais on se retrouve où bordel', 'bon on se retrouve où alors ?', 'et personne m\'a répondu', 'allô ?', 'vous dormez ou quoi', '??', 'ma question tient toujours']) {
    assert.equal(Q.repeats(k.post('alex', text), q, names), true, text);
  }
  for (const text of ['je prends un thé en attendant', 'la gare est fermée de toute façon', 'on joue à quoi ce soir ?']) {
    assert.equal(Q.repeats(k.post('alex', text), q, names), false, text);
  }
  assert.equal(Q.repeats(k.post('sam', 'on se retrouve où ?'), q, names), false, 'another human');
  assert.equal(Q.repeats(k.post('alex', 'on se retrouve où ?'), q, names, true, true), false, 'explicitly meant for someone else: a new question');
  assert.equal(Q.repeats(k.post('alex', 'on se retrouve où ?', { gapMs: Q.REPEAT_MS + MIN }), q, names), false, 'too late');
  Q.addAsk(q, k.post('alex', 'alors ?'));
  assert.equal(q.pressing, true);
  assert.equal(q.askIds.length, 2);
});

test('G15 questions: answered by a reply, on its topic, or a bot\'s reply planned on the asker; a question to a bot by that bot', () => {
  const k = makeDecideKit();
  const names = namesOf(k.people);
  const first = k.post('alex', 'on se retrouve à la gare ou au café ce soir ?');
  const q = /** @type {import('../../src/core/questions').OpenQuestion} */ (Q.openQuestion(first, { question: true, group: false, target: null, toOther: false, names }));
  assert.equal(Q.answers(k.post('sam', 'au café'), q, { names }), true, 'on its topic');
  assert.equal(Q.answers(k.post('sam', 'ouais', { replyTo: first.id }), q, { names }), true, 'a reply');
  assert.equal(Q.answers(k.post({ persona: 'autre' }, 'dix minutes chrono'), q, { names }), false, 'beside the point');
  assert.equal(Q.answers(k.post({ persona: 'autre' }, 'jsp'), q, { names, anchor: first }), true, 'planned on the asker\'s message');
  assert.equal(Q.answers(k.post('alex', 'au café ?'), q, { names }), false, 'the asker himself');
  const toBot = /** @type {import('../../src/core/questions').OpenQuestion} */ (Q.openQuestion(first, { question: true, group: false, target: 'autre', toOther: false, names }));
  assert.equal(Q.answers(k.post({ persona: 'tiers' }, 'au café'), toBot, { names }), false, 'someone else');
  assert.equal(Q.answers(k.post({ persona: 'autre' }, 'mdr'), toBot, { names }), true, 'that bot, whatever it says');
});

test('G15 press floor: one of n present personas answers with probability PRESS_ANY', () => {
  for (const n of [1, 2, 5, 11]) {
    const f = Q.pressFloor(n);
    assert.ok(Math.abs(1 - Math.pow(1 - f, n) - Q.PRESS_ANY) < 1e-9, String(n));
  }
  assert.equal(Q.pressFloor(0), 0);
});

test('G15 decide: a pressing group question floors the present personas (not the absent, not one whose twin is here) and its claims answer it', () => {
  const k = makeDecideKit({ model: makeModel({}, -9) });
  const q1 = k.post('alex', 'on se retrouve à la gare ou au café ce soir ?');
  const q2 = k.post('alex', 'bon on se retrouve où alors ?');
  const plain = k.tick([q2]);
  assert.equal(plain.trace.press, undefined);
  for (const c of Object.values(plain.trace.cands ?? {})) assert.ok((c.h ?? 0) < 0.01);
  const press = { questionId: q1.id, anchorId: q2.id, target: null };
  const presence = {
    twinState: (/** @type {string} */ p) => (p === 'tiers' ? 'HERE' : 'AWAY'), engaged: (/** @type {string} */ p) => p === 'exemple',
    status: (/** @type {string} */ p) => (p === 'autre' ? 'online' : 'invisible'), spokeInOtherChannelWithin: () => false,
  };
  const d = k.tick([q2], { channelState: { press }, presence: /** @type {any} */ (presence) });
  assert.equal(d.trace.press, q1.id);
  const floor = Q.pressFloor(2);
  assert.equal(d.trace.cands?.exemple?.press, Math.round(floor * 1e4) / 1e4, 'engaged');
  assert.equal(d.trace.cands?.autre?.press, Math.round(floor * 1e4) / 1e4, 'online');
  assert.equal(d.trace.cands?.tiers?.press, undefined, 'its twin is here: he answers himself');
  for (const c of d.claims) {
    assert.equal(c.anchorId, q2.id, 'the latest ask');
    assert.equal(c.plan.answerQ, q1.id);
    assert.equal(c.plan.ctxType, 'group_q');
    assert.ok(c.L <= Q.PRESS_MAX_LATENCY_MS);
  }
  // a question to a bot: that bot only, to PRESS_TARGET
  const t = k.tick([q2], { channelState: { press: { ...press, target: 'autre' } } });
  assert.equal(t.trace.cands?.autre?.press, Q.PRESS_TARGET);
  assert.equal(t.trace.cands?.exemple?.press, undefined);
  assert.ok((t.trace.cands?.autre?.h ?? 0) >= Math.min(Q.PRESS_TARGET, H_MAX));
});

/** Personas that never fire on their own (σ(-9)), cold / engaged latencies 5–15 s. */
const shy = {
  model: makeModel({}, -9),
  allStats: (/** @type {any} */ s) => {
    s.latency.cold = quantiles(5000, 15000);
    s.latency.engaged = quantiles(5000, 15000);
  },
};

test('G15 Director: the human asking again makes the question pressing on that tick; the persona present answers the latest ask', async () => {
  const w = makeWorld({ ...shy, seed: 'g15-repeat', composer: stubComposer({ parts: ['jsp moi'] }) });
  // a persona around: it posted a minute ago (engaged)
  await w.director.onEvent({ type: 'message', turn: { ...(await w.say('alex', 'salut')), id: '1556700000000000001', author: { id: U.botExemple, kind: 'persona', personId: 'camille', personaId: 'exemple' }, text: 'j\'arrive', textRaw: 'j\'arrive', seq: 0 } });
  await w.advance(20 * S);
  const q1 = await w.say('alex', 'on se retrouve à la gare ou au café ce soir ?');
  await w.advance(40 * S);
  const done = await w.repeatUntil(() => w.say('alex', 'bon on se retrouve où alors ?'), () => w.claims().some((c) => c.plan.answerQ === q1.id && c.sentIds.length > 0));
  assert.ok(done, 'an answer was sent');
  const ans = w.claims().find((c) => c.plan.answerQ === q1.id && c.sentIds.length > 0);
  assert.notEqual(ans?.anchorId, q1.id, 'on the repeat');
  const pressed = w.traces().filter((t) => t.data.press === q1.id);
  assert.ok(pressed.length >= 1);
  assert.ok(pressed.some((t) => typeof t.data.cands?.[String(ans?.personaId)]?.press === 'number'), 'a persona present (engaged or online) was floored');
});

test('G15 Director: a group question nobody answers within its window gets a fresh tick that presses it (once per ask)', async () => {
  const w = makeWorld({ ...shy, seed: 'g15-overdue', composer: stubComposer({ parts: ['au café'] }) });
  await w.director.onEvent({ type: 'message', turn: { ...(await w.say('sam', 'yo')), id: '1556700000000000002', author: { id: U.botExemple, kind: 'persona', personId: 'camille', personaId: 'exemple' }, text: 'yo', textRaw: 'yo', seq: 0 } });
  await w.advance(20 * S);
  const q1 = await w.say('alex', 'qui est chaud pour une raclette samedi ?');
  await w.advance(Q.OPEN_MS + 20 * S);
  const pressTicks = w.traces().filter((t) => t.data.press === q1.id);
  assert.equal(pressTicks.length, 1, 'one fresh tick when the window ended');
  await w.advance(5 * MIN);
  assert.equal(w.traces().filter((t) => t.data.press === q1.id).length, 1, 'once per ask');
});

test('G15 review: the end-of-window tick draws only the personas it presses (no second draw for the others)', async () => {
  const w = makeWorld({ ...shy, seed: 'g15-overdue-only', composer: stubComposer({ parts: ['au café'] }) });
  await w.director.onEvent({ type: 'message', turn: { ...(await w.say('sam', 'yo')), id: '1556700000000000003', author: { id: U.botExemple, kind: 'persona', personId: 'camille', personaId: 'exemple' }, text: 'yo', textRaw: 'yo', seq: 0 } });
  await w.advance(20 * S);
  const q1 = await w.say('alex', 'qui est chaud pour une raclette samedi ?');
  await w.advance(Q.OPEN_MS + 20 * S);
  const press = w.traces().filter((t) => t.data.press === q1.id);
  assert.equal(press.length, 1);
  const cands = Object.entries(press[0].data.cands ?? {});
  const floored = cands.filter(([, c]) => typeof c.press === 'number').map(([p]) => p);
  assert.ok(floored.length >= 1, 'a persona present is floored');
  for (const [p, c] of cands) {
    if (floored.includes(p)) continue;
    assert.ok(c.gate, `${p} does not draw again on the question (${JSON.stringify(c)})`);
  }
});

test('G15 review: a group question is not pressed at the end of its window once another human spoke (he may have answered it)', async () => {
  const w = makeWorld({ ...shy, seed: 'g15-overdue-human', composer: stubComposer({ parts: ['au café'] }) });
  await w.director.onEvent({ type: 'message', turn: { ...(await w.say('sam', 'yo')), id: '1556700000000000004', author: { id: U.botExemple, kind: 'persona', personId: 'camille', personaId: 'exemple' }, text: 'yo', textRaw: 'yo', seq: 0 } });
  await w.advance(20 * S);
  const q1 = await w.say('alex', 'on mange où ce soir ?');
  await w.advance(20 * S);
  // an answer the topic test cannot see (no shared content word, no Discord reply)
  await w.say('sam', 'kfc direct');
  await w.advance(Q.OPEN_MS + 20 * S);
  assert.equal(w.traces().filter((t) => t.data.press === q1.id).length, 0, 'no end-of-window press');
  // the asker asking again is still pressed on its own tick
  await w.say('alex', 'bon on mange où alors ?');
  await w.advance(30 * S);
  assert.ok(w.traces().some((t) => t.data.press === q1.id), 'a repeat is pressed');
});

test('G15 Director: a question answered on its topic, or a question to a bot, is not pressed when its window ends', async () => {
  const w = makeWorld({ ...shy, seed: 'g15-answered' });
  const q1 = await w.say('alex', 'qui est chaud pour une raclette samedi ?');
  await w.advance(20 * S);
  await w.say('sam', 'moi pour la raclette');
  const q2 = await w.say('lea', '@Camille (bot) tu viens samedi ?', { mentions: [U.botExemple] });
  await w.advance(Q.OPEN_MS + 30 * S);
  assert.equal(w.traces().filter((t) => t.data.press === q1.id || t.data.press === q2.id).length, 0);
});

test('G15 staleness: the asker asking again is no "moved on" — a reply planned on the question moves onto the latest ask', async () => {
  // every persona eager on the first ask, slow (time for the human to ask again before it composes)
  const w = makeWorld({
    seed: 'g15-3a', model: makeModel({}, 5),
    allStats: (/** @type {any} */ s) => {
      s.latency.cold = quantiles(60_000, 80_000);
      s.latency.engaged = quantiles(60_000, 80_000);
    },
  });
  const q1 = await w.say('alex', 'on se retrouve à la gare ou au café ce soir ?');
  assert.ok(await w.until(() => w.director.claims.all().length > 0, MIN));
  const c = /** @type {import('../../src/types').Claim} */ (w.director.claims.all()[0]);
  assert.equal(c.anchorId, q1.id);
  await w.advance(10 * S);
  await w.say('alex', 'je demande hein');
  await w.advance(10 * S);
  const q2 = await w.say('alex', 'bon on se retrouve où alors ?');
  await w.advance(3 * MIN);
  const stored = w.store.claims.get(c.id);
  assert.equal(stored?.state, 'sent', 'not dropped as moved on');
  assert.equal(stored?.anchorId, q2.id, 'it answers the latest ask');
  assert.equal(stored?.plan.answerQ, q1.id);
});

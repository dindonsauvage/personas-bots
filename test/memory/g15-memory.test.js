'use strict';
/**
 * G15 point 4 (live test 2026-10-20, paraphrased: the same running gag — a debt among friends —
 * came back session after session through the summaries, the facts and the bots' own claims; the summaries' comments on
 * « the bots » reached the prompts) and point 1 (the persona reads the other bots by their plain first names in its
 * memory lines too). SYNTHETIC people (Camille ↔ « exemple », Léa ↔ « lea-bot », Alex, Sam), stub LLM, virtual clock.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CH, MIN, DAY, makeMemory, answer } = require('./helpers');

const HOUR = 60 * MIN;

/**
 * A previous conversation (seq 1 → 20) and a new one far enough for the window not to reach its start.
 * @param {any} m  makeMemory()
 */
async function twoConversations(m) {
  m.chatter(20, MIN);
  m.add([{ by: 'alex', text: 'on reprend', ts: m.lastTs + 2 * HOUR }]);
  m.chatter(60, MIN);
  await m.clock.advanceTo(m.lastTs + MIN);
}

const PREVIOUS = {
  resume: 'Léa (bot) et Alex ont parlé des dix euros du bowling. Les bots répondent à côté depuis le début. Aucun humain n’intervient.',
  blagues_en_cours: ['les dix euros du bowling', 'le clavier cassé', 'les réponses absurdes des bots'],
  questions_ouvertes: ['qui ramène les boissons samedi ?'],
};

test('G15 summary: no comment on the bots, other bots by their plain first names, one running gag per prompt', async () => {
  const m = makeMemory();
  await twoConversations(m);
  m.store.summaries.add({ channelId: CH, uptoSeq: 20, ts: m.clock.now() - HOUR, data: PREVIOUS });
  const s = String(m.memory.forPrompt('exemple', CH, [], '').summary);
  assert.match(s, /^Léa et Alex ont parlé des dix euros du bowling\./);
  assert.ok(!/\(bot\)/.test(s), s);
  assert.ok(!/bots|humain/i.test(s), `no meta sentence or gag: ${s}`);
  assert.match(s, /Blagues en cours : les dix euros du bowling\./);
  assert.ok(!s.includes('clavier'), 'one gag per prompt');
  assert.match(s, /Questions en suspens : qui ramène les boissons samedi \?/);
});

test('G15 cooldown: a gag goes to one prompt server-wide; the previous conversation once per persona; 0 turns it off', async () => {
  const m = makeMemory();
  await twoConversations(m);
  m.store.summaries.add({ channelId: CH, uptoSeq: 20, ts: m.clock.now() - HOUR, data: PREVIOUS });
  const first = String(m.memory.forPrompt('exemple', CH, [], '').summary);
  assert.match(first, /dix euros du bowling\./);
  // another persona, a minute later: the summary of that conversation, but the next gag (the first one was given)
  await m.clock.advanceTo(m.clock.now() + MIN);
  const other = String(m.memory.forPrompt('lea-bot', CH, [], '').summary);
  assert.match(other, /Blagues en cours : le clavier cassé\./);
  assert.ok(!other.includes('Questions en suspens'), 'an open question once per cooldown, server-wide');
  // the same persona again: the previous conversation was given to it within the cooldown
  assert.equal(m.memory.forPrompt('exemple', CH, [], '').summary, null);
  // after the cooldown (48 h by default) it may come back (the summary is too old for a reply by then: an opener asks)
  await m.clock.advanceTo(m.clock.now() + 49 * HOUR);
  assert.match(String(m.memory.forPrompt('exemple', CH, [], '', { includeSummary: true }).summary), /dix euros/);
  // reuseCooldownHours 0: as before G15 (no mark, every gag up to gagsPerPrompt)
  const off = makeMemory({ cfg: { memory: { reuseCooldownHours: 0, gagsPerPrompt: 5 } } });
  await twoConversations(off);
  off.store.summaries.add({ channelId: CH, uptoSeq: 20, ts: off.clock.now() - HOUR, data: PREVIOUS });
  for (let i = 0; i < 2; i++) assert.match(String(off.memory.forPrompt('exemple', CH, [], '').summary), /dix euros du bowling ; le clavier cassé\./);
  assert.equal(off.store.kv.get('memory.reuse', null), null);
});

test('G15 own outputs: a fact, a claim, a gag or a sentence the persona already used is left out', async () => {
  const m = makeMemory();
  await twoConversations(m);
  const now = m.clock.now();
  m.store.outputs.insert({ id: 'o1', personaId: 'exemple', channelId: CH, ts: now - 2 * HOUR, text: 'mdr les dix euros du bowling encore' });
  m.store.outputs.insert({ id: 'o2', personaId: 'exemple', channelId: CH, ts: now - HOUR, text: 'le tournoi de belote c’était truqué' });
  m.store.summaries.add({ channelId: CH, uptoSeq: 20, ts: now - HOUR, data: PREVIOUS });
  const s = String(m.memory.forPrompt('exemple', CH, [], '').summary);
  assert.ok(!s.includes('dix euros'), `the sentence and the gag it played: ${s}`);
  assert.match(s, /Blagues en cours : le clavier cassé\./);
  m.fact('alex', 'a perdu le tournoi de belote truqué', { category: 'jeux' });
  m.fact('alex', 'joue à Valorant', { category: 'jeux' });
  m.fact('exemple', 'le tournoi de belote était truqué', { origin: 'self', category: 'opinions', createdAt: now - MIN });
  m.fact('exemple', 'les pâtes au beurre c’est la vie', { origin: 'self', category: 'opinions', createdAt: now - MIN });
  const block = m.memory.forPrompt('exemple', CH, ['alex'], '');
  assert.deepEqual(block.facts.map((f) => f.text), ['joue à Valorant']);
  assert.deepEqual(block.selfClaims, ['les pâtes au beurre c’est la vie']);
  // given to that prompt: not again to that bot within the cooldown (G15 review: an ordinary fact per bot, a claim for its
  // bot); another bot may still get it
  const again = m.memory.forPrompt('lea-bot', CH, ['alex'], '');
  assert.deepEqual(again.facts.map((f) => f.text).sort(), ['a perdu le tournoi de belote truqué', 'joue à Valorant']);
  const mine = m.memory.forPrompt('exemple', CH, ['alex'], '');
  assert.deepEqual(mine.facts, [], 'given to exemple within the cooldown, or used in its own outputs');
  assert.deepEqual(mine.selfClaims, []);
});

test('G15 facts and claims: names as the viewer reads them, no comment on the bots, a running-gag fact counts as the gag', async () => {
  const m = makeMemory();
  const now = m.clock.now();
  m.fact('alex', 'invite Léa (bot) et Camille (bot) à la soirée', { category: 'plans' });
  m.fact('sam', 'trouve que les bots répondent à côté', { category: 'opinions' });
  m.fact('sam', 'le coup du parapluie volé', { category: 'running jokes' });
  m.fact('alex', 'le pari perdu sur la pizza', { category: 'running jokes' });
  m.fact('lea-bot', 'a dit que Camille (bot) triche', { origin: 'self', category: 'opinions', createdAt: now - MIN });
  const block = m.memory.forPrompt('exemple', CH, ['alex', 'sam'], '');
  const texts = block.facts.map((f) => f.text);
  assert.ok(texts.includes('invite Léa et Camille (toi) à la soirée'), texts.join(' | '));
  assert.ok(!texts.some((t) => /bots/.test(t)));
  assert.equal(texts.filter((t) => /parapluie|pizza/.test(t)).length, 1, 'one running gag per prompt');
  assert.deepEqual(m.memory.forPrompt('lea-bot', CH, [], '').selfClaims, ['a dit que Camille triche']);
});

test('G15 opener hint: the same rules (cooldown, own outputs, no comment on the bots); the hint picked is marked', async () => {
  const m = makeMemory();
  const now = m.clock.now();
  const summary = { channelId: CH, uptoSeq: 3, ts: now - HOUR, stale: false, data: { questions_ouvertes: ['qui ramène les boissons ?', 'les bots vont-ils répondre ?', 'qui paye le parking ?'] } };
  m.store.outputs.insert({ id: 'o1', personaId: 'exemple', channelId: CH, ts: now - HOUR, text: 'c’est pas moi qui paye le parking' });
  const h = m.memory.forHook('exemple', { facts: [], summary });
  assert.deepEqual(h.summary?.data.questions_ouvertes, ['qui ramène les boissons ?']);
  m.memory.noteHook('exemple', { kind: 'question', text: 'qui ramène les boissons ?' });
  const h2 = m.memory.forHook('lea-bot', { facts: [], summary });
  assert.deepEqual(h2.summary?.data.questions_ouvertes, ['qui paye le parking ?']);
});

test('G15 summary job: a gag or an open question of the previous summary is carried only when the new messages bring it back', async () => {
  const m = makeMemory({
    script: [answer({
      resume: 'Ça parle de jeux.',
      blagues_en_cours: ['le clavier cassé', 'les dix euros du bowling', 'le nouveau surnom de Sam'],
      questions_ouvertes: ['qui ramène les boissons samedi ?', 'on joue à quoi ce soir ?'],
    })],
  });
  m.store.summaries.add({ channelId: CH, uptoSeq: 0, ts: m.clock.now() - DAY, data: PREVIOUS });
  m.add([
    { by: 'alex', text: 'mon clavier est encore cassé' },
    ...Array.from({ length: 11 }, (_, i) => /** @type {const} */ ({ by: 'sam', text: `on joue à quoi ce soir, partie numéro ${i}` })),
  ]);
  await m.clock.advanceTo(m.lastTs + 31 * MIN);
  const r = await m.summarize();
  assert.equal(r.ran, true);
  const s = m.store.summaries.latest(CH);
  // « dix euros » and « boissons » came from the previous summary and did not come back; the clavier did
  assert.deepEqual(s?.data.blagues_en_cours, ['le clavier cassé', 'le nouveau surnom de Sam']);
  assert.deepEqual(s?.data.questions_ouvertes, ['on joue à quoi ce soir ?']);
  // the memory call is told not to comment on the bots and to keep the gags of the new messages only
  const sys = String(/** @type {any} */ (m.stub.calls.find((c) => c.kind === 'chat'))?.req.messages[0].content);
  assert.match(sys, /sans commenter « les bots »/);
  assert.match(sys, /actifs dans les nouveaux messages/);
});

test('G15 review: a running-gag fact cools down server-wide, an ordinary fact per bot, an opener hint server-wide', async () => {
  const m = makeMemory();
  m.fact('sam', 'le coup du parapluie volé', { category: 'running jokes' });
  m.fact('alex', 'part au ski en février', { category: 'plans' });
  const a = m.memory.forPrompt('exemple', CH, ['alex', 'sam'], '').facts.map((f) => f.text).sort();
  assert.deepEqual(a, ['le coup du parapluie volé', 'part au ski en février']);
  const b = m.memory.forPrompt('lea-bot', CH, ['alex', 'sam'], '').facts.map((f) => f.text);
  assert.deepEqual(b, ['part au ski en février'], 'the gag went to exemple: not to another bot within the cooldown');
  // an opener's hint is marked server-wide: no prompt gets that fact again within the cooldown
  const m2 = makeMemory();
  m2.fact('alex', 'part au ski en février', { category: 'plans' });
  m2.memory.noteHook('exemple', { kind: 'plan', text: 'part au ski en février' });
  assert.deepEqual(m2.memory.forPrompt('lea-bot', CH, ['alex'], '').facts, []);
});

'use strict';
/** WP14 Memory.forPrompt (SPEC §10.2 MÉMOIRE, §12, §8.7): summary rule, facts, self-claims. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CH, MIN, DAY, makeMemory } = require('./helpers');
const { TranscriptStore } = require('../../src/core/transcript');
const { HEARSAY_CONF } = require('../../src/persona/memory');

test('facts: people in the window only, never the persona’s twin, ≤ 5 and ≤ 2 per person, unexpired, overlap first', () => {
  const m = makeMemory();
  const now = m.clock.now();
  m.fact('camille', 'joue à Hades'); // the twin of "exemple"
  m.fact('alex', 'collectionne les figurines', { category: 'loisirs', createdAt: now - 2 * DAY });
  m.fact('alex', 'joue à Valorant', { createdAt: now - 3 * DAY });
  m.fact('alex', 'aime les jeux de rythme', { category: 'opinions', createdAt: now - 2 * DAY });
  m.fact('sam', 'joue à Rocket League');
  m.fact('sam', 'regarde du foot', { category: 'loisirs' });
  m.fact('lea', 'joue à Zelda');
  m.fact('lea', 'fait du roller', { category: 'loisirs' });
  m.fact('noe', 'joue aux échecs'); // not in the window
  m.fact('alex', 'joue à Tetris', { expiresAt: now }); // expired
  const block = m.memory.forPrompt('exemple', CH, ['camille', 'alex', 'sam', 'lea', 'alex'], 'qui veut une partie de VALORANT ?');
  assert.equal(block.facts.length, 5);
  assert.deepEqual(block.facts[0], { subject: 'alex', category: 'jeux', text: 'joue à Valorant' }); // keyword overlap first
  assert.ok(block.facts.every((f) => f.subject !== 'camille' && f.subject !== 'noe' && f.text !== 'joue à Tetris'));
  for (const who of ['alex', 'sam', 'lea']) assert.ok(block.facts.filter((f) => f.subject === who).length <= 2, who);
  // another persona does see Camille's facts
  assert.deepEqual(m.memory.forPrompt('lea-bot', CH, ['camille', 'lea'], '').facts.map((f) => f.text), ['joue à Hades']);
  assert.deepEqual(m.memory.forPrompt('exemple', CH, [], 'valorant').facts, []);
});

test('facts: hearsay is hidden once the person said it himself (fait foi); stale sources re-checked on read; the denylist no longer hides a fact (A10.3)', () => {
  const denylist = { version: /** @type {const} */ (1), global: [], byPerson: { sam: ['surnom secret'] } };
  const m = makeMemory({ denylist });
  const now = m.clock.now();
  m.fact('alex', 'joue à LoL', { conf: HEARSAY_CONF });
  m.fact('alex', 'joue à Valorant');
  m.fact('alex', 'va au ciné dimanche', { conf: HEARSAY_CONF, category: 'plans' }); // hearsay on another topic: kept
  m.fact('sam', 'a un surnom secret', { category: 'running jokes' }); // a denylist term: kept since A10.3
  m.fact('alex', 'joue à Hades', { sourceIds: ['m1', `summary:${CH}:7`] }); // derived through a summary now stale
  m.store.summaries.add({ channelId: CH, uptoSeq: 7, ts: now, data: { resume: 'Résumé.' } });
  m.store.summaries.markStale(CH, 3);
  const block = m.memory.forPrompt('lea-bot', CH, ['alex', 'sam'], '');
  assert.deepEqual(block.facts.map((f) => f.text).sort(), ['a un surnom secret', 'joue à Valorant', 'va au ciné dimanche']);
});

test('self-claims: ≤ 3 of the persona’s own, by keyword overlap, or said in the last 24 h', () => {
  const m = makeMemory();
  const now = m.clock.now();
  /** @param {string} subject @param {string} text @param {number} age */
  const claim = (subject, text, age) => m.fact(subject, text, { origin: 'self', category: 'opinions', createdAt: now - age });
  claim('exemple', 'Silksong est le jeu de l’année', 3 * DAY);
  claim('exemple', 'Valorant est surcoté', 2 * DAY);
  claim('exemple', 'les pâtes au beurre c’est la vie', 2 * MIN);
  claim('exemple', 'le foot c’est nul', 3 * DAY);
  claim('exemple', 'Hollow Knight est meilleur que Silksong', 4 * DAY);
  claim('lea-bot', 'Silksong est nul', MIN);
  m.fact('exemple', 'joue à Silksong'); // not a self-claim (origin chat)
  assert.deepEqual(m.memory.forPrompt('exemple', CH, [], 'silksong ou valorant ce soir ?').selfClaims, [
    'Valorant est surcoté', 'Silksong est le jeu de l’année', 'Hollow Knight est meilleur que Silksong',
  ]);
  assert.deepEqual(m.memory.forPrompt('exemple', CH, [], '').selfClaims, ['les pâtes au beurre c’est la vie']);
  assert.deepEqual(m.memory.forPrompt('lea-bot', CH, [], 'silksong').selfClaims, ['Silksong est nul']);
});

const SUMMARY = {
  resume: 'Camille (bot) a lancé un débat sur Silksong et Camille a répondu.',
  blagues_en_cours: ['le clavier cassé'],
  questions_ouvertes: ['qui vient samedi ?'],
};

test('summary: injected only when the window does not reach the conversation start, with the viewer’s labels', async () => {
  // G15: no reuse cooldown here (the same summary is read for several viewers in a row; g15-memory.test.js covers it)
  const m = makeMemory({ cfg: { memory: { reuseCooldownHours: 0 } } });
  m.chatter(60, MIN); // one conversation; the window keeps the newest 40 turns (seq 21 → 60)
  await m.clock.advanceTo(m.lastTs + MIN);
  m.store.summaries.add({ channelId: CH, uptoSeq: 20, ts: m.clock.now(), data: SUMMARY });
  assert.equal(m.memory.forPrompt('exemple', CH, [], '').summary,
    'Camille (toi) a lancé un débat sur Silksong et Camille (le vrai) a répondu. Blagues en cours : le clavier cassé. '
    + 'Questions en suspens : qui vient samedi ?');
  // G15: another persona bot by its plain first name, as in the viewer's transcript
  assert.equal(m.memory.forPrompt('lea-bot', CH, [], '').summary,
    'Camille a lancé un débat sur Silksong et Camille a répondu. Blagues en cours : le clavier cassé. '
    + 'Questions en suspens : qui vient samedi ?');
  // the composer's real window reaches the conversation start; or the caller opts out
  assert.equal(m.memory.forPrompt('lea-bot', CH, [], '', { windowStartSeq: 1 }).summary, null);
  assert.equal(m.memory.forPrompt('lea-bot', CH, [], '', { includeSummary: false }).summary, null);
  // A7.9: a stale summary is never injected, even when asked for
  m.store.summaries.markStale(CH, 5);
  assert.equal(m.memory.forPrompt('lea-bot', CH, [], '', { includeSummary: true }).summary, null);
});

test('summary: not for a short conversation (unless asked, e.g. an opener), nor from an older conversation', async () => {
  const m = makeMemory({ cfg: { memory: { reuseCooldownHours: 0 } } });
  m.chatter(20, MIN);
  m.add([{ by: 'alex', text: 'on reprend', ts: m.lastTs + 3 * 60 * MIN }]); // a new conversation starts at seq 21
  m.chatter(9, MIN);
  await m.clock.advanceTo(m.lastTs + MIN);
  m.store.summaries.add({ channelId: CH, uptoSeq: 20, ts: m.clock.now(), data: SUMMARY });
  assert.equal(m.memory.forPrompt('lea-bot', CH, [], '').summary, null); // the window shows the whole conversation
  assert.match(String(m.memory.forPrompt('lea-bot', CH, [], '', { includeSummary: true }).summary), /^Camille a lancé/);

  m.chatter(50, MIN); // the conversation grows past the window
  await m.clock.advanceTo(m.lastTs + MIN);
  assert.match(String(m.memory.forPrompt('lea-bot', CH, [], '').summary), /^Camille a lancé/); // summary right before it
  const m2 = makeMemory();
  m2.chatter(20, MIN);
  m2.add([{ by: 'alex', text: 'on reprend', ts: m2.lastTs + 3 * 60 * MIN }]);
  m2.chatter(60, MIN);
  await m2.clock.advanceTo(m2.lastTs + MIN);
  m2.store.summaries.add({ channelId: CH, uptoSeq: 10, ts: m2.clock.now(), data: SUMMARY }); // an older conversation
  assert.equal(m2.memory.forPrompt('lea-bot', CH, [], '').summary, null);
});

test('summary: the TranscriptStore view gives the same answer as the store view', async () => {
  const m = makeMemory({ cfg: { memory: { reuseCooldownHours: 0 } }, transcripts: (store, clock) => new TranscriptStore({ store, now: () => clock.now() }) });
  m.chatter(60, MIN);
  await m.clock.advanceTo(m.lastTs + MIN);
  m.store.summaries.add({ channelId: CH, uptoSeq: 20, ts: m.clock.now(), data: SUMMARY });
  const viaStore = m.memory.forPrompt('lea-bot', CH, [], '').summary;
  m.transcripts?.get(CH); // loads the channel into RAM: from now on the transcript answers
  assert.equal(m.transcripts?.has(CH), true);
  assert.equal(m.memory.forPrompt('lea-bot', CH, [], '').summary, viaStore);
  assert.notEqual(viaStore, null);
  assert.equal(m.memory.forPrompt('lea-bot', CH, [], '', { windowStartSeq: 1 }).summary, null);
  m.memory.attachTranscripts(null); // back to the store view
  assert.equal(m.memory.forPrompt('lea-bot', CH, [], '').summary, viaStore);
});

test('summary: a denylist term no longer drops a sentence at read time (A10.3); the floor still would', async () => {
  const denylist = { version: /** @type {const} */ (1), global: ['silksong'], byPerson: {} };
  const m = makeMemory({ denylist });
  m.chatter(60, MIN);
  await m.clock.advanceTo(m.lastTs + MIN);
  m.store.summaries.add({ channelId: CH, uptoSeq: 20, ts: m.clock.now(), data: SUMMARY });
  const summary = String(m.memory.forPrompt('lea-bot', CH, [], '').summary);
  assert.match(summary, /Silksong/);
  assert.match(summary, /Blagues en cours : le clavier cassé\. Questions en suspens : qui vient samedi \?$/);
});

test('forPrompt never throws: a broken store gives an empty block and a warning without text', () => {
  const m = makeMemory();
  m.store.close();
  assert.deepEqual(m.memory.forPrompt('exemple', CH, ['alex'], 'valorant'), { summary: null, facts: [], selfClaims: [] });
  assert.equal(m.lines.filter((l) => l.level === 'warn' && /mémoire indisponible/.test(l.line)).length, 1);
});

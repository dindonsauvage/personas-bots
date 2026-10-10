'use strict';
/**
 * AMENDMENTS A8.7 (memory caps, previous-summary age, fact grounding), A8.9 (onDelete after the transcript's purge) and
 * A8.10 (private.json legal topic). Synthetic people of test/turns/helpers.js; stub LLM on a virtual clock.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeMemory, answer, CH, MIN, IDS } = require('./helpers');
const { summaryText } = require('../../src/persona/memory');
const { factAllowed } = require('../../src/safety/safety');

const HOUR = 60 * MIN;

/** @param {number} n @param {string} w */
const words = (n, w) => Array.from({ length: n }, (_, i) => `${w}${i + 1}`).join(' ');
/** @param {string|null} s */
const count = (s) => (s ?? '').split(' ').filter(Boolean).length;

test('A8.7: the injected summary is capped at 120 words in all (resume first, then jokes clipped, questions left out)', async () => {
  const data = { resume: `${words(100, 'r')}.`, blagues_en_cours: [words(30, 'b')], questions_ouvertes: [words(10, 'q')] };
  assert.equal(count(summaryText(data)), 100 + 4 + 30 + 4 + 10, 'uncapped for the summary call itself');
  const capped = summaryText(data, 120);
  assert.ok(count(capped) <= 120, `${count(capped)} mots`);
  assert.match(capped, /^r1 .* r100\. Blagues en cours : b1 .*…$/);
  assert.ok(!capped.includes('Questions'));
  // a part that would leave fewer than 8 words is left out rather than cut to a stub
  assert.equal(summaryText({ resume: `${words(115, 'r')}.`, blagues_en_cours: ['une blague'] }, 120), `${words(115, 'r')}.`);

  const m = makeMemory();
  m.chatter(60, MIN);
  await m.clock.advanceTo(m.lastTs + MIN);
  m.store.summaries.add({ channelId: CH, uptoSeq: 20, ts: m.clock.now(), data });
  const injected = m.memory.forPrompt('lea-bot', CH, [], '').summary;
  assert.ok(count(injected) <= 120 && count(injected) > 100);
});

test('A8.7: the previous conversation’s summary is injected only while it is < 6 h old; the current one’s whatever its age', async () => {
  const data = { resume: 'Ils parlaient du tournoi.', blagues_en_cours: [], questions_ouvertes: [] };
  /** @param {number} ageMs @param {number} uptoSeq */
  const setup = async (ageMs, uptoSeq) => {
    const m = makeMemory();
    m.chatter(20, MIN);
    m.add([{ by: 'alex', text: 'on reprend', ts: m.lastTs + 3 * HOUR }]); // a new conversation starts at seq 21
    m.chatter(60, MIN); // longer than the window
    await m.clock.advanceTo(m.lastTs + MIN);
    m.store.summaries.add({ channelId: CH, uptoSeq, ts: m.clock.now() - ageMs, data });
    return m.memory.forPrompt('lea-bot', CH, [], '').summary;
  };
  assert.equal(await setup(HOUR, 20), 'Ils parlaient du tournoi.', 'previous conversation, 1 h old');
  assert.equal(await setup(7 * HOUR, 20), null, 'previous conversation, 7 h old');
  assert.equal(await setup(7 * HOUR, 30), 'Ils parlaient du tournoi.', 'this conversation, however old the row');
});

test('A8.7: a fact’s subject must be the author, a person named or mentioned, or the person replied to, in its cited lines', async () => {
  const m = makeMemory({
    script: [answer({
      faits: [
        { qui: 'alex', categorie: 'jeux', fait: 'joue à Valorant', sources: [1] }, // author
        { qui: 'sam', categorie: 'jeux', fait: 'joue à Valorant lui aussi', sources: [1] }, // Sam is not in line 1
        { qui: 'sam', categorie: 'jeux', fait: 'est fort à Tetris', sources: [2] }, // named
        { qui: 'alex', categorie: 'loisirs', fait: 'fait du vélo', sources: [3] }, // the person replied to
        { qui: 'lea', categorie: 'plans', fait: 'vient à la LAN', sources: [4] }, // mentioned
        { qui: 'lea', categorie: 'jeux', fait: 'a une Switch', sources: [1, 3] }, // nowhere
      ],
    })],
  });
  const [first] = m.add([
    { by: 'alex', text: 'je me suis remis à Valorant' },
    { by: 'alex', text: 'sam est trop fort à Tetris' },
  ]);
  m.add([
    { by: 'sam', text: 'et toi tu fais toujours du vélo ?', extra: { replyTo: { id: first.id, authorId: IDS.alex, excerpt: 'je me suis remis' } } },
    { by: 'camille', text: 'tu viens samedi ?', extra: { mentions: { userIds: [IDS.lea], roleIds: [], everyone: false } } },
  ]);
  m.chatter(8, MIN);
  await m.clock.advanceTo(m.lastTs + 2 * HOUR); // the conversation closed
  const r = await m.summarize();
  assert.equal(r.ran, true, JSON.stringify(r));
  assert.equal(r.dropped?.grounding, 2);
  const kept = m.store.facts.active({ now: m.clock.now(), subjects: ['alex', 'sam', 'lea'], origin: 'chat' }).map((f) => `${f.subject}:${f.text}`).sort();
  assert.deepEqual(kept, ['alex:fait du vélo', 'alex:joue à Valorant', 'lea:vient à la LAN', 'sam:est fort à Tetris']);
});

test('A8.7 (LEFT review): a bot line naming someone never grounds a fact about him, even cited with a human line', async () => {
  const m = makeMemory({
    script: [answer({
      faits: [
        // line 1 is the bot's (it names Sam), line 2 Alex's (no Sam): Sam is grounded by the bot line only → dropped
        { qui: 'sam', categorie: 'jeux', fait: 'a lâché Valorant', sources: [1, 2] },
        // the same human line grounds its own author
        { qui: 'alex', categorie: 'jeux', fait: 'a lâché Valorant', sources: [1, 2] },
      ],
    })],
  });
  m.add([
    { by: 'botCamille', text: 'sam il a lâché Valorant non ?' },
    { by: 'alex', text: 'ouais moi aussi j’ai arrêté' },
  ]);
  m.chatter(8, MIN);
  await m.clock.advanceTo(m.lastTs + 2 * HOUR);
  const r = await m.summarize();
  assert.equal(r.ran, true, JSON.stringify(r));
  assert.equal(r.dropped?.grounding, 1);
  const kept = m.store.facts.active({ now: m.clock.now(), subjects: ['alex', 'sam'], origin: 'chat' }).map((f) => f.subject);
  assert.deepEqual(kept, ['alex']);
});

test('A8.9/N3: onDelete after the transcript already purged the message only purges what came through stale summaries', () => {
  const m = makeMemory();
  const [t] = m.add([{ by: 'alex', text: 'je joue à Valorant' }]);
  let purges = 0;
  const real = m.store.purgeMessage.bind(m.store);
  m.store.purgeMessage = (/** @type {string} */ id, /** @type {string|null} */ ch) => {
    purges++;
    return real(id, ch);
  };
  m.memory.onDelete(t.id, CH, { purged: true });
  assert.equal(purges, 0);
  m.memory.onDelete(t.id, CH);
  assert.equal(purges, 1);
});

test('A8.10: the legal topic of private.json blocks an arrest, not "j’ai arrêté LoL"', () => {
  /** @param {string} text */
  const ok = (text) => factAllowed({ category: 'jeux', text }, { denylist: null });
  for (const text of ['a arrêté LoL', 'a arrêté de jouer à Valorant', 'il a arrêté le tournoi']) assert.equal(ok(text), true, text);
  for (const text of ['s’est fait arrêter samedi', 'a été arrêté par les flics', 'peut se faire arrêter', 'arrêtée par la police']) {
    assert.equal(ok(text), false, text);
  }
});

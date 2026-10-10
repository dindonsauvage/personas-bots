'use strict';
/** WP14 forgetting and deletes (SPEC §12 "Forgetting", §5, AMENDMENTS A7.9): purge, staleness, regeneration. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { CH, MIN, DAY, IDS, answer, makeMemory } = require('./helpers');
const { turn } = require('../turns/helpers');

/** @typedef {ReturnType<typeof makeMemory>} M */

/** 12 turns: Alex about Valorant (line 1), Sam about Rocket League (line 2), a bot line (3), then chatter. @param {M} m */
function batch(m) {
  const head = m.add([
    { by: 'alex', text: 'je me suis remis à valorant' },
    { by: 'sam', text: 'moi je suis sur rocket league' },
    { by: 'botCamille', text: 'valorant c’est surcoté' },
  ]);
  return [...head, ...m.chatter(9, MIN)];
}

const ALEX_FACT = { qui: 'alex', categorie: 'jeux', fait: 'joue à Valorant en ce moment', sources: [1] };
const SAM_FACT = { qui: 'sam', categorie: 'jeux', fait: 'joue à Rocket League', sources: [2] };
const CLAIM = { bot: 'exemple', dit: 'Valorant est surcoté', sources: [3] };

test('forget(person): their facts, the facts and self-claims naming them, their bot’s self-claims; others kept', () => {
  const m = makeMemory();
  m.fact('alex', 'joue à Valorant');
  m.fact('sam', 'joue souvent avec Alex');
  m.fact('lea', 'joue à Zelda');
  m.fact('camille', 'organise une LAN', { category: 'plans' });
  m.fact('exemple', 'Alex est nul à Valorant', { origin: 'self', category: 'opinions' });
  m.fact('exemple', 'Silksong est le jeu de l’année', { origin: 'self', category: 'opinions' });
  m.fact('lea-bot', 'Zelda est surcoté', { origin: 'self', category: 'opinions' });
  const all = () => m.store.facts.active({ now: m.clock.now() }).map((f) => f.text).sort();

  assert.equal(m.memory.forget('alex'), 3);
  assert.deepEqual(all(), ['Silksong est le jeu de l’année', 'Zelda est surcoté', 'joue à Zelda', 'organise une LAN']);
  assert.equal(m.memory.forget('camille'), 2); // her fact, and the self-claims of her bot "exemple"
  assert.deepEqual(all(), ['Zelda est surcoté', 'joue à Zelda']);
  assert.equal(m.memory.forget('all'), 2); // A7.9: "all" also deletes the bots' self-claims
  assert.deepEqual(all(), []);
  assert.throws(() => m.memory.forget(''), /personId/);
  assert.ok(m.lines.some((l) => /mémoire : oubli/.test(l.line) && /who=alex/.test(l.line)));
  for (const { line } of m.lines) assert.doesNotMatch(line, /valorant|zelda|silksong/i, line);
});

test('forget is remembered: a summary of older messages cannot bring the facts back; newer messages can', async () => {
  const m = makeMemory({
    script: [
      answer({ faits: [ALEX_FACT, { qui: 'sam', categorie: 'jeux', fait: 'joue avec Alex', sources: [2] }], engagements_bots: [{ bot: 'exemple', dit: 'Alex est nul', sources: [3] }] }),
      answer({ faits: [ALEX_FACT] }),
    ],
  });
  batch(m);
  await m.clock.advanceTo(m.lastTs + 60 * MIN);
  m.memory.forget('alex'); // e.g. "pb forget" just before the job, or while the call runs
  const r = await m.summarize();
  assert.equal(r.facts, 0);
  assert.equal(r.selfClaims, 0);
  assert.deepEqual(r.dropped, { forgotten: 3 });

  m.add([{ by: 'alex', text: 'valorant encore ce soir', ts: m.clock.now() + MIN }]);
  m.chatter(9, MIN);
  await m.clock.advanceTo(m.lastTs + 60 * MIN);
  assert.equal((await m.summarize()).facts, 1);
});

test('onDelete: the facts derived from the message go, its summaries go stale (A7.9), the next job regenerates', async () => {
  const m = makeMemory({
    script: [
      answer({ resume: 'Alex parle de Valorant et Sam de Rocket League.', faits: [ALEX_FACT, SAM_FACT], engagements_bots: [CLAIM] }),
      answer({ resume: 'Sam parle de Rocket League.', faits: [{ ...SAM_FACT, sources: [1] }] }),
    ],
  });
  const turns = batch(m);
  await m.clock.advanceTo(m.lastTs + 60 * MIN);
  assert.equal((await m.summarize()).facts, 2);
  const now = () => m.clock.now();
  assert.match(String(m.memory.forPrompt('lea-bot', CH, ['alex'], '', { includeSummary: true }).summary), /Alex parle de Valorant/);

  // Alex deletes his message
  assert.deepEqual(m.memory.onDelete(turns[0].id, CH), { facts: 3, summaryStale: true });
  const stored = m.store.turns.get(turns[0].id);
  assert.equal(stored?.turn.deleted, true);
  assert.equal(stored?.turn.text, '');
  assert.equal(m.store.facts.active({ now: now() }).length, 0); // every fact of that call: it read the message
  assert.equal(m.store.summaries.latest(CH)?.stale, true);
  const block = m.memory.forPrompt('lea-bot', CH, ['alex', 'sam'], 'valorant', { includeSummary: true });
  assert.deepEqual(block, { summary: null, facts: [], selfClaims: [] });

  // the next job regenerates the summary without the message (no valid summary before it: from the turns alone)
  const plan = m.memory.summaryDue(CH);
  assert.equal(plan.due && plan.reason, 'stale');
  assert.equal(plan.due && plan.prev, null);
  assert.equal(plan.due && plan.turns.some((t) => t.id === turns[0].id), false);
  const r = await m.summarize();
  assert.deepEqual([r.ran, r.reason, r.uptoSeq, r.facts], [true, 'stale', 12, 1]);
  const prompt = m.userPrompt(1);
  assert.doesNotMatch(prompt, /remis à valorant/);
  assert.match(prompt, /Résumé précédent :\naucun\n/);
  assert.match(prompt, /^\(1\) \[\d{2}:\d{2}\] Sam : moi je suis sur rocket league$/m);
  const s = m.store.summaries.latest(CH);
  assert.equal(s?.stale, false);
  assert.equal(s?.uptoSeq, 12);
  assert.equal(s?.data.resume, 'Sam parle de Rocket League.');
  assert.deepEqual(m.store.facts.active({ now: now() }).map((f) => f.text), ['joue à Rocket League']);
  assert.deepEqual(await m.summarize(), { ran: false, reason: 'nothing' });
  assert.ok(m.lines.every(({ line }) => !/valorant|rocket/i.test(line)));
});

test('a stale summary takes the facts derived through it, even when the delete went through the store only', async () => {
  const m = makeMemory({
    script: [
      answer({ resume: 'Un.' }),
      answer({ resume: 'Deux.', faits: [{ qui: 'sam', categorie: 'jeux', fait: 'joue à Rocket League', sources: [1] }] }),
      answer({ resume: 'Trois.' }),
    ],
  });
  const first = batch(m);
  await m.clock.advanceTo(m.lastTs + 60 * MIN);
  await m.summarize(); // S1, seq 1 → 12
  m.add([{ by: 'sam', text: 'rocket league ce soir', ts: m.clock.now() + MIN }]);
  m.chatter(11, MIN);
  await m.clock.advanceTo(m.lastTs + 60 * MIN);
  assert.equal((await m.summarize()).facts, 1); // S2, seq 13 → 24, read S1
  const fact = m.store.facts.active({ now: m.clock.now() })[0];
  assert.ok(fact.sourceIds.includes(`summary:${CH}:12`));

  // a message of the first batch is deleted, as core/transcript.js does it (Store.purgeMessage, not Memory.onDelete)
  m.store.purgeMessage(first[2].id, CH);
  assert.deepEqual(m.store.summaries.list(CH).map((s) => [s.uptoSeq, s.stale]), [[24, true], [12, true]]);
  assert.equal(m.store.facts.active({ now: m.clock.now() }).length, 1); // still in the table…
  assert.deepEqual(m.memory.forPrompt('lea-bot', CH, ['sam'], 'rocket').facts, []); // …but never injected

  const r = await m.summarize(); // purges what came through stale summaries, then regenerates S2 from the turns
  assert.deepEqual([r.ran, r.reason, r.uptoSeq], [true, 'stale', 24]);
  assert.equal(m.store.facts.active({ now: m.clock.now() }).length, 0);
  assert.match(m.userPrompt(2), /Résumé précédent :\naucun\n/);
  assert.doesNotMatch(m.userPrompt(2), /c’est surcoté/);
  assert.equal(m.store.summaries.latest(CH)?.data.resume, 'Trois.');
});

test('onDelete also purges what came through stale summaries (the Director’s delete path)', async () => {
  const m = makeMemory({
    script: [answer(), answer({ faits: [{ qui: 'sam', categorie: 'jeux', fait: 'joue à Rocket League', sources: [1] }] })],
  });
  const first = batch(m);
  await m.clock.advanceTo(m.lastTs + 60 * MIN);
  await m.summarize();
  m.add([{ by: 'sam', text: 'rocket league ce soir', ts: m.clock.now() + MIN }]);
  m.chatter(11, MIN);
  await m.clock.advanceTo(m.lastTs + 60 * MIN);
  await m.summarize();
  assert.deepEqual(m.memory.onDelete(first[5].id), { facts: 1, summaryStale: true });
  assert.equal(m.store.facts.active({ now: m.clock.now() }).length, 0);
  // a second delete event for the same message is harmless
  assert.deepEqual(m.memory.onDelete(first[5].id, CH), { facts: 0, summaryStale: true });
});

test('a message deleted while the call runs: the answer is discarded, the next job redoes it without the message', async () => {
  /** @type {M} */
  let m;
  /** @type {string[]} */
  let ids = [];
  m = makeMemory({
    responder: (_req, i) => {
      if (i === 0) m.store.purgeMessage(ids[0], CH); // the delete event lands during the call
      return answer({ resume: i === 0 ? 'Avec le message.' : 'Sans le message.', faits: [{ ...SAM_FACT, sources: [1] }] });
    },
  });
  ids = batch(m).map((t) => t.id);
  await m.clock.advanceTo(m.lastTs + 60 * MIN);
  assert.deepEqual(await m.summarize(), { ran: false, reason: 'changed' });
  assert.equal(m.store.summaries.latest(CH), null);
  assert.equal(m.store.facts.active({ now: m.clock.now() }).length, 0);

  const r = await m.summarize(); // no back-off: nothing failed
  assert.equal(r.ran, true);
  assert.doesNotMatch(m.userPrompt(1), /remis à valorant/);
  assert.equal(m.store.summaries.latest(CH)?.data.resume, 'Sans le message.');
});

test('a previous summary made stale while the call runs: the answer is discarded too', async () => {
  /** @type {M} */
  let m;
  /** @type {string[]} */
  let ids = [];
  m = makeMemory({
    responder: (_req, i) => {
      if (i === 1) m.store.purgeMessage(ids[4], CH); // a message of the first batch, during the second call
      return answer({ resume: `Résumé ${i + 1}.` });
    },
  });
  ids = batch(m).map((t) => t.id);
  await m.clock.advanceTo(m.lastTs + 60 * MIN);
  await m.summarize();
  m.add([{ by: 'sam', text: 'suite', ts: m.clock.now() + MIN }]);
  m.chatter(11, MIN);
  await m.clock.advanceTo(m.lastTs + 60 * MIN);
  assert.deepEqual(await m.summarize(), { ran: false, reason: 'changed' });
  assert.equal(m.store.summaries.latest(CH)?.uptoSeq, 12);
  assert.equal(m.store.summaries.latest(CH)?.stale, true);
  const r = await m.summarize(); // regenerates S1 first (the latest one), then the second batch
  assert.deepEqual([r.reason, r.uptoSeq], ['stale', 12]);
  assert.equal((await m.summarize()).uptoSeq, 24);
});

test('a reply quoting a message from outside the batch: the quoted message is a source of the batch’s facts', async () => {
  const m = makeMemory({ script: [answer({ faits: [{ qui: 'alex', categorie: 'jeux', fait: 'joue à Valorant tous les soirs', sources: [1] }] })] });
  // an older message known only as a reply anchor (fetched outside the ring): its text reaches the call in the "↪"
  m.store.turns.upsert(turn({ id: 'ancien', by: 'alex', text: 'je joue à valorant tous les soirs', ts: m.clock.now() - 2 * DAY }), { anchorOnly: true });
  m.add([{ by: 'sam', text: 'grave, t’es accro', extra: { replyTo: { id: 'ancien', authorId: IDS.alex, excerpt: 'je joue à valorant tous les soirs' } } }]);
  m.chatter(10, MIN);
  await m.clock.advanceTo(m.lastTs + 60 * MIN);
  assert.equal((await m.summarize()).facts, 1);
  assert.match(m.userPrompt(), /^\(1\) \[\d{2}:\d{2}\] Sam ↪ Alex « je joue à valorant tous les soirs » : grave, t’es accro$/m);
  assert.ok(m.store.facts.active({ now: m.clock.now() })[0].sourceIds.includes('ancien'));

  // first summary of the channel (no previous one to go stale with it): only the source id can take the fact along
  assert.deepEqual(m.memory.onDelete('ancien', CH), { facts: 1, summaryStale: true });
  assert.equal(m.store.facts.active({ now: m.clock.now() }).length, 0);
});

test('a quoted message deleted while the call runs (stored or not): the answer is discarded', async () => {
  for (const stored of [true, false]) {
    /** @type {M} */
    let m;
    m = makeMemory({
      responder: (_req, i) => {
        if (i === 0) m.store.purgeMessage('ancien', CH);
        return answer({ resume: `Résumé ${i + 1}.`, faits: [{ ...SAM_FACT, sources: [1] }] });
      },
    });
    if (stored) m.store.turns.upsert(turn({ id: 'ancien', by: 'alex', text: 'vieux message', ts: m.clock.now() - DAY }), { anchorOnly: true });
    m.add([{ by: 'sam', text: 'moi je suis sur rocket league', extra: { replyTo: { id: 'ancien', authorId: IDS.alex, excerpt: 'vieux message' } } }]);
    m.chatter(10, MIN);
    await m.clock.advanceTo(m.lastTs + 60 * MIN);
    assert.deepEqual(await m.summarize(), { ran: false, reason: 'changed' }, `stored: ${stored}`);
    assert.equal(m.store.summaries.latest(CH), null);
    assert.equal(m.store.facts.active({ now: m.clock.now() }).length, 0);
    const r = await m.summarize(); // redone without the quoted text
    assert.equal(r.ran, true);
    assert.doesNotMatch(m.userPrompt(1), /vieux message/);
  }
});

test('facts derived through stale summaries are purged once per stale summary, however many the channel has', () => {
  const m = makeMemory();
  const now = m.clock.now();
  for (let seq = 1; seq <= 205; seq++) m.store.summaries.add({ channelId: CH, uptoSeq: seq, ts: now - DAY, data: { resume: `R${seq}.` } });
  const through = (/** @type {number} */ seq) => m.fact('sam', `fait ${seq}`, { sourceIds: ['m0', `summary:${CH}:${seq}`] });
  through(1); // older than the newest 200 summaries
  through(150);
  let scans = 0;
  const deleteBySource = m.store.facts.deleteBySource.bind(m.store.facts);
  m.store.facts.deleteBySource = (id) => {
    if (id.startsWith('summary:')) scans++;
    return deleteBySource(id);
  };

  // a message the store does not know is deleted: every summary of the channel goes stale (WP4)
  assert.deepEqual(m.memory.onDelete('inconnu', CH), { facts: 2, summaryStale: true });
  assert.equal(m.store.facts.active({ now }).length, 0);
  assert.equal(scans, 205);
  // the next deletes and jobs do not scan the facts again for the same stale summaries
  m.memory.onDelete('inconnu-2', CH);
  m.memory.onDelete('inconnu-3', CH);
  assert.equal(scans, 205);

  // a summary regenerated at the same uptoSeq (new ts) that goes stale again is handled again
  m.store.summaries.add({ channelId: CH, uptoSeq: 205, ts: now, data: { resume: 'R205 bis.' } });
  through(205);
  m.memory.onDelete('inconnu-4', CH);
  assert.equal(scans, 206);
  assert.equal(m.store.facts.active({ now }).length, 0);
});

test('a stale summary whose messages are all gone is carried over from the previous valid one, without a call', async () => {
  const m = makeMemory({ script: [answer({ resume: 'Un.' }), answer({ resume: 'Deux.' })] });
  batch(m);
  await m.clock.advanceTo(m.lastTs + 60 * MIN);
  await m.summarize();
  const late = m.add([{ by: 'sam', text: 'suite', ts: m.clock.now() + MIN }]);
  m.chatter(9, MIN);
  await m.clock.advanceTo(m.lastTs + 60 * MIN);
  await m.summarize(); // S2 over seq 13 → 22
  // every message of the second batch is deleted (seq 13 first: only S2 goes stale)
  for (let seq = 13; seq <= 22; seq++) m.memory.onDelete(`m${seq}`, CH);
  assert.equal(late[0].id, 'm13');
  const calls = m.stub.calls.length;
  const r = await m.summarize();
  assert.deepEqual([r.ran, r.reason, r.uptoSeq], [true, 'stale', 22]);
  assert.equal(m.stub.calls.length, calls);
  const s = m.store.summaries.latest(CH);
  assert.equal(s?.stale, false);
  assert.equal(s?.data.resume, 'Un.');
});

'use strict';
/** SPEC §6.1 / §4 transcript: seq, edit / delete / embedOnly, reactions, window, undecided, store port. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ChannelTranscript, TranscriptStore, compareIds } = require('../../src/core/transcript');
const { render } = require('../../src/core/render');
const { IDS, makePeople, paris, turn, memoryRepo, memorySeen } = require('./helpers');

/** @typedef {import('../../src/types').Turn} Turn */

/** @param {Partial<ConstructorParameters<typeof ChannelTranscript>[0]>} [o] */
const channel = (o = {}) => new ChannelTranscript({ channelId: IDS.spam, ...o });

test('upsert: new turns get a monotonic seq; the caller\'s object is not mutated', () => {
  const tr = channel();
  const input = turn({ id: 'a', ts: paris(21, 0) });
  const r1 = tr.upsert(input);
  const r2 = tr.upsert(turn({ id: 'b', ts: paris(21, 1) }));
  assert.equal(r1.change, 'new');
  assert.equal(r1.turn.seq, 1);
  assert.equal(r2.turn.seq, 2);
  assert.equal(input.seq, 0);
  assert.equal(tr.version, 2);
  assert.equal(tr.newestId, 'b');
  assert.equal(tr.get('a')?.text, 'salut');
});

test('upsert: same content → null; raw content changed → edit; text or media only → embedOnly', () => {
  const tr = channel();
  tr.upsert(turn({ id: 'a', textRaw: 'https://youtu.be/x', text: '[lien youtube]', media: [{ kind: 'link', label: '[lien youtube]' }] }));
  assert.equal(tr.upsert(turn({ id: 'a', textRaw: 'https://youtu.be/x', text: '[lien youtube]', media: [{ kind: 'link', label: '[lien youtube]' }] })).change, null);
  const embed = tr.upsert(turn({ id: 'a', textRaw: 'https://youtu.be/x', text: '[lien youtube : « Titre »]', media: [{ kind: 'link', label: '[lien youtube : « Titre »]' }] }));
  assert.equal(embed.change, 'embedOnly');
  assert.equal(tr.get('a')?.text, '[lien youtube : « Titre »]');
  assert.equal(tr.get('a')?.editedTs, null);
  const edit = tr.upsert(turn({ id: 'a', textRaw: 'en fait non', text: 'en fait non', editedTs: paris(21, 5), media: [] }));
  assert.equal(edit.change, 'edit');
  assert.equal(edit.turn.seq, 1);
  assert.equal(edit.turn.editedTs, paris(21, 5));
  assert.equal(tr.version, 1);
});

test('an edit event for a message older than the ring is not a new turn', () => {
  const tr = channel();
  tr.upsert(turn({ id: 'a', ts: paris(21, 0) }));
  const r = tr.upsert(turn({ id: 'old', ts: paris(19, 0), textRaw: 'modifié', text: 'modifié' }));
  assert.equal(r.change, null);
  assert.equal(tr.has('old'), false);
  assert.equal(tr.version, 1);
});

test('markDeleted: empty shell in RAM, purged from the store and from quoting excerpts', () => {
  const repo = memoryRepo();
  const tr = channel({ repo });
  tr.upsert(turn({ id: 'a', text: 'secret', textRaw: 'secret', reactions: [{ key: '💀', count: 1, userIds: [IDS.sam] }] }));
  tr.upsert(turn({ id: 'b', ts: paris(21, 1), text: 'lol', replyTo: { id: 'a', authorId: IDS.alex, excerpt: 'secret' } }));
  assert.ok(repo.rows.has('a'));
  const shell = tr.markDeleted('a');
  assert.equal(shell?.deleted, true);
  assert.equal(shell?.text, '');
  assert.equal(shell?.textRaw, '');
  assert.deepEqual(shell?.reactions, []);
  assert.equal(repo.rows.has('a'), false);
  assert.equal(tr.get('b')?.replyTo?.excerpt, '');
  assert.equal(repo.rows.get('b')?.turn.replyTo?.excerpt, '');
  assert.equal(JSON.stringify([...repo.rows.values()]).includes('secret'), false);
  // edits and reactions of a deleted message are ignored; it leaves bursts and windows
  assert.equal(tr.upsert(turn({ id: 'a', textRaw: 'revenu', text: 'revenu' })).change, null);
  assert.equal(tr.applyReaction('a', '😂', IDS.sam, true), false);
  assert.deepEqual(tr.undecided().map((t) => t.id), ['b']);
  assert.deepEqual(tr.window().map((t) => t.id), ['b']);
  // a delete for a message not in RAM still purges its row
  repo.rows.set('z', { turn: turn({ id: 'z' }), anchorOnly: false });
  assert.equal(tr.markDeleted('z'), null);
  assert.equal(repo.rows.has('z'), false);
});

test('applyReaction: add, duplicate, remove, unknown users with counts only', () => {
  const tr = channel();
  tr.upsert(turn({ id: 'a', reactions: [{ key: '👍', count: 3, userIds: [] }] }));
  assert.equal(tr.applyReaction('a', '💀', IDS.sam, true), true);
  assert.equal(tr.applyReaction('a', '💀', IDS.sam, true), false);
  assert.equal(tr.applyReaction('a', '💀', IDS.lea, true), true);
  assert.deepEqual(tr.get('a')?.reactions.find((r) => r.key === '💀'), { key: '💀', count: 2, userIds: [IDS.sam, IDS.lea] });
  assert.equal(tr.applyReaction('a', '💀', IDS.sam, false), true);
  assert.equal(tr.applyReaction('a', '💀', IDS.alex, false), false);
  assert.equal(tr.applyReaction('a', '💀', IDS.lea, false), true);
  assert.equal(tr.get('a')?.reactions.some((r) => r.key === '💀'), false);
  // bootstrap counts without user lists: a removal by an unseen user still decrements
  assert.equal(tr.applyReaction('a', '👍', IDS.alex, false), true);
  assert.equal(tr.get('a')?.reactions[0].count, 2);
  assert.equal(tr.applyReaction('absent', '👍', IDS.alex, true), false);
});

test('since / undecided / markDecided; lastHumanTs counts humans and teacher-forced turns only', () => {
  const tr = channel();
  tr.upsert(turn({ id: 'h1', by: 'alex', ts: paris(21, 0) }));
  tr.upsert(turn({ id: 'b1', by: 'botLea', ts: paris(21, 1) }));
  assert.equal(tr.lastHumanTs, paris(21, 0));
  tr.upsert(turn({ id: 'tf', by: 'camille', ts: paris(21, 2), teacherForced: true, author: { id: IDS.camille, kind: 'persona', personId: 'camille', personaId: 'exemple' } }));
  assert.equal(tr.lastHumanTs, paris(21, 2));
  assert.deepEqual(tr.undecided().map((t) => t.id), ['h1', 'b1', 'tf']);
  tr.markDecided(2);
  assert.deepEqual(tr.undecided().map((t) => t.id), ['tf']);
  assert.deepEqual(tr.since(1).map((t) => t.id), ['b1', 'tf']);
  tr.markDecided(1);
  assert.deepEqual(tr.undecided().map((t) => t.id), ['tf']);
  tr.markDecided(99);
  assert.deepEqual(tr.undecided(), []);
  tr.upsert(turn({ id: 'h2', ts: paris(21, 3) }));
  assert.deepEqual(tr.undecided().map((t) => t.id), ['h2']);
});

test('ring keeps the newest ramPerChannel turns', () => {
  const tr = channel({ cfg: { ramPerChannel: 3 } });
  for (let i = 0; i < 5; i++) tr.upsert(turn({ id: `m${i}`, ts: paris(21, i) }));
  assert.deepEqual(tr.turns().map((t) => t.id), ['m2', 'm3', 'm4']);
  assert.equal(tr.has('m0'), false);
  assert.equal(tr.version, 5);
});

test('window: newest renderable turns within the budget, plus pins (ring or anchors), renderable by render()', () => {
  const tr = channel();
  for (let i = 0; i < 10; i++) tr.upsert(turn({ id: `m${i}`, ts: paris(21, i), text: `message ${i}` }));
  tr.upsert(turn({ id: 'cmd', ts: paris(21, 11), text: '!play', isCommand: true }));
  tr.addAnchor(turn({ id: 'anc', ts: paris(18, 0), text: 'vieux message cité' }));
  const w = tr.window({ maxTurns: 3, pinIds: ['m1', 'anc', 'nope'] });
  assert.deepEqual(w.map((t) => t.id), ['anc', 'm1', 'm7', 'm8', 'm9']);
  const tight = tr.window({ maxTurns: 40, maxTokens: 20 });
  assert.deepEqual(tight.map((t) => t.id), ['m8', 'm9']);
  const { text } = render(w, { viewer: null, people: makePeople(), maxTurns: 3, pinIds: ['m1', 'anc'] });
  assert.equal(text.split('\n')[0], '[18:00] Alex (plus haut) : vieux message cité');
});

test('anchors: reachable by get(), never in bursts, refreshed silently, persisted as anchorOnly', () => {
  const repo = memoryRepo();
  const tr = channel({ repo });
  tr.upsert(turn({ id: 'a', ts: paris(21, 0) }));
  tr.addAnchor(turn({ id: 'anc', ts: paris(10, 0), text: 'cité' }));
  assert.equal(tr.get('anc')?.text, 'cité');
  assert.equal(repo.rows.get('anc')?.anchorOnly, true);
  assert.deepEqual(tr.undecided().map((t) => t.id), ['a']);
  assert.equal(tr.upsert(turn({ id: 'anc', ts: paris(10, 0), textRaw: 'cité (modifié)', text: 'cité (modifié)' })).change, null);
  assert.equal(tr.get('anc')?.text, 'cité (modifié)');
  assert.equal(repo.rows.get('anc')?.anchorOnly, true);
  assert.equal(tr.version, 1);
});

test('convIdAt: conversations split on gaps > convGap; id = seq of their first turn', () => {
  const tr = channel({ convGapMs: 30 * 60_000 });
  tr.upsert(turn({ id: 'a', ts: paris(20, 0) }));
  tr.upsert(turn({ id: 'b', ts: paris(20, 10) }));
  tr.upsert(turn({ id: 'c', ts: paris(21, 0) }));
  tr.upsert(turn({ id: 'd', ts: paris(21, 20) }));
  assert.equal(tr.convIdAt(paris(20, 5)), 1);
  assert.equal(tr.convIdAt(paris(20, 30)), 1);
  assert.equal(tr.convIdAt(paris(21, 20)), 3);
  assert.equal(tr.convIdAt(paris(21, 49)), 3);
  assert.equal(tr.convIdAt(paris(22, 0)), 5);
  assert.equal(tr.convIdAt(paris(19, 0)), 1);
  assert.equal(channel().convIdAt(paris(19, 0)), 1);
});

test('write-through to the store; failed writes are retried by flush()', () => {
  const repo = memoryRepo();
  const tr = channel({ repo });
  tr.upsert(turn({ id: 'a' }));
  assert.equal(repo.rows.get('a')?.turn.seq, 1);
  repo.failNext = 1;
  tr.upsert(turn({ id: 'b', ts: paris(21, 1) }));
  assert.equal(repo.rows.has('b'), false);
  assert.equal(tr.flush(), 1);
  assert.equal(repo.rows.get('b')?.turn.seq, 2);
  repo.failNext = 1;
  tr.markDeleted('a');
  assert.equal(repo.rows.has('a'), true);
  assert.equal(tr.flush(), 1);
  assert.equal(repo.rows.has('a'), false);
  assert.equal(tr.flush(), 0);
});

test('TranscriptStore: lazy per-channel transcripts loaded from the store (keepDays), already decided', () => {
  const repo = memoryRepo();
  const first = new TranscriptStore({ store: { turns: repo }, now: () => paris(22, 0) });
  first.get(IDS.spam).upsert(turn({ id: 'a', ts: paris(21, 0) }));
  first.get(IDS.spam).upsert(turn({ id: 'b', ts: paris(21, 1) }));
  first.get(IDS.general).upsert(turn({ id: 'g', channelId: IDS.general, ts: paris(21, 2) }));
  repo.upsert(turn({ id: 'ancient', seq: 0, ts: paris(21, 0) - 40 * 86_400_000 }));

  const second = new TranscriptStore({ store: { turns: repo }, now: () => paris(22, 0), cfg: { keepDays: 30 } });
  const tr = second.get(IDS.spam);
  assert.deepEqual(tr.turns().map((t) => t.id), ['a', 'b']);
  assert.equal(tr.version, 2);
  assert.deepEqual(tr.undecided(), []);
  assert.equal(tr.upsert(turn({ id: 'c', ts: paris(21, 3) })).turn.seq, 3);
  assert.equal(second.get(IDS.spam), tr);
  assert.deepEqual(second.channelIds(), [IDS.spam]);
  assert.equal(new TranscriptStore().get(IDS.spam).version, 0);
});

test('TranscriptStore: seq continues after the store\'s maxSeq; new turns move lastSeenId', () => {
  const repo = Object.assign(memoryRepo(), { maxSeq: () => 41 });
  const seen = memorySeen();
  const store = new TranscriptStore({ store: { turns: repo, channels: seen } });
  const tr = store.get(IDS.spam);
  assert.equal(tr.version, 41);
  assert.equal(tr.upsert(turn({ id: 'n1' })).turn.seq, 42);
  assert.equal(seen.last.get(IDS.spam), 'n1');
  tr.upsert(turn({ id: 'n1', textRaw: 'modifié', text: 'modifié' }));
  tr.addAnchor(turn({ id: 'anc', ts: paris(10, 0) }));
  assert.equal(seen.last.get(IDS.spam), 'n1');
});

test('bootstrap: merges fetched history after persisted turns, refreshes known ones, never ticks', async () => {
  const repo = memoryRepo();
  const store = new TranscriptStore({ store: { turns: repo } });
  const tr = store.get(IDS.spam);
  tr.upsert(turn({ id: '800000000000000010', ts: paris(21, 0), text: 'avant', textRaw: 'avant' }));
  tr.markDecided(tr.version); // as if loaded from the store
  const res = await store.bootstrap(IDS.spam, [
    turn({ id: '800000000000000012', ts: paris(21, 5) }),
    turn({ id: '800000000000000010', ts: paris(21, 0), text: 'après', textRaw: 'après', reactions: [{ key: '💀', count: 2, userIds: [] }] }),
    turn({ id: '800000000000000011', ts: paris(21, 5) }),
    turn({ id: '800000000000000001', ts: paris(20, 0) }),
  ]);
  assert.deepEqual(res.added.map((t) => t.id), ['800000000000000011', '800000000000000012']);
  assert.equal(res.updated, 1);
  assert.equal(res.skipped, 1);
  assert.equal(tr.get('800000000000000010')?.text, 'après');
  assert.equal(tr.get('800000000000000010')?.reactions[0].count, 2);
  assert.deepEqual(tr.undecided(), []);
  assert.equal(tr.version, 3);
  assert.ok(repo.rows.has('800000000000000012'));
});

test('bootstrap after live events: the waiting live turns keep their tick; history is still decided', async () => {
  const store = new TranscriptStore();
  const tr = store.get(IDS.spam);
  tr.upsert(turn({ id: '800000000000000020', ts: paris(21, 0) }));
  tr.markDecided(tr.version); // persisted, decided
  tr.upsert(turn({ id: '800000000000000030', ts: paris(21, 30), text: 'camille tu es là ?', textRaw: 'camille tu es là ?' })); // live, before the merge
  const res = await store.bootstrap(IDS.spam, [
    turn({ id: '800000000000000025', ts: paris(21, 10) }), // older than the live turn: cannot get a seq in order
    turn({ id: '800000000000000030', ts: paris(21, 30), text: 'camille tu es là ?', textRaw: 'camille tu es là ?' }),
    turn({ id: '800000000000000031', ts: paris(21, 30, 5) }), // arrived during the fetch
  ]);
  assert.deepEqual(res.added.map((t) => t.id), ['800000000000000031']);
  assert.equal(res.skipped, 1);
  assert.deepEqual(tr.undecided().map((t) => t.id), ['800000000000000030', '800000000000000031']);
  // without waiting live turns, everything fetched is decided
  const quiet = new TranscriptStore();
  await quiet.bootstrap(IDS.spam, [turn({ id: '800000000000000040', ts: paris(21, 0) })]);
  assert.deepEqual(quiet.get(IDS.spam).undecided(), []);
});

test('upsert(turn, { update: true }): an edit or embed update for a message not in RAM is never a new turn', () => {
  const tr = channel();
  // empty ring: a plain upsert would have inserted it
  assert.equal(tr.upsert(turn({ id: 'x', ts: paris(21, 0), textRaw: 'modifié', text: 'modifié', editedTs: paris(21, 5) }), { update: true }).change, null);
  assert.equal(tr.has('x'), false);
  tr.upsert(turn({ id: 'a', ts: paris(20, 0) }));
  // newer than the oldest ring turn, but unknown (e.g. skipped at bootstrap): not new either
  assert.equal(tr.upsert(turn({ id: 'y', ts: paris(20, 30), textRaw: 'modifié', text: 'modifié' }), { update: true }).change, null);
  assert.deepEqual(tr.undecided().map((t) => t.id), ['a']);
  assert.equal(tr.version, 1);
  // known turns are still updated
  assert.equal(tr.upsert(turn({ id: 'a', ts: paris(20, 0), textRaw: 'autre', text: 'autre', editedTs: paris(20, 1) }), { update: true }).change, 'edit');
});

test('an attachment removed by an edit (same content, editedTs moved) is an edit, not embedOnly', () => {
  const tr = channel();
  const img = [{ kind: /** @type {const} */ ('image'), label: '[image]' }];
  tr.upsert(turn({ id: 'a', textRaw: 'regardez', text: 'regardez [image]', media: img }));
  const r = tr.upsert(turn({ id: 'a', textRaw: 'regardez', text: 'regardez', media: [], editedTs: paris(21, 2) }));
  assert.equal(r.change, 'edit');
  assert.equal(r.turn.editedTs, paris(21, 2));
  // the same editedTs again with an embed resolved afterwards: embedOnly
  const e = tr.upsert(turn({ id: 'a', textRaw: 'regardez', text: 'regardez [lien]', media: [{ kind: 'link', label: '[lien]' }], editedTs: paris(21, 2) }));
  assert.equal(e.change, 'embedOnly');
});

test('markDeleted clears the excerpts quoting it even when it left RAM, in anchors too; shells are not re-written', () => {
  const repo = memoryRepo();
  const tr = channel({ repo });
  tr.addAnchor(turn({ id: 'anc', ts: paris(18, 0), text: 'cité', replyTo: { id: 'gone', authorId: IDS.sam, excerpt: 'texte supprimé' } }));
  tr.upsert(turn({ id: 'r', ts: paris(21, 0), text: 'lol', replyTo: { id: 'gone', authorId: IDS.sam, excerpt: 'texte supprimé' } }));
  tr.upsert(turn({ id: 'b', ts: paris(21, 1), text: 'moi aussi', replyTo: { id: 'r', authorId: IDS.alex, excerpt: 'lol' } }));
  assert.equal(tr.markDeleted('gone'), null, 'not in RAM');
  assert.equal(tr.get('r')?.replyTo?.excerpt, '');
  assert.equal(tr.get('anc')?.replyTo?.excerpt, '');
  assert.equal(repo.rows.get('anc')?.anchorOnly, true);
  assert.equal(JSON.stringify([...repo.rows.values()]).includes('texte supprimé'), false);
  const { text } = render(tr.window({ pinIds: ['anc'] }), { viewer: null, people: makePeople(), lookup: (id) => tr.get(id) });
  assert.doesNotMatch(text, /supprimé/);
  assert.match(text, /\[21:00\] Alex ↪ Sam : lol/);
  // the deleted shell drops the excerpt it quoted; deleting its target later does not bring its row back
  tr.markDeleted('b');
  assert.equal(tr.get('b')?.replyTo?.excerpt, '');
  assert.equal(repo.rows.has('b'), false);
  tr.markDeleted('r');
  assert.equal(repo.rows.has('b'), false);
});

test('window: a very long message costs at most what render() shows of it (300 chars)', () => {
  const tr = channel();
  for (let i = 0; i < 5; i++) tr.upsert(turn({ id: `m${i}`, ts: paris(21, i), text: `message ${i}` }));
  tr.upsert(turn({ id: 'long', ts: paris(21, 6), text: 'x'.repeat(5000) }));
  tr.upsert(turn({ id: 'last', ts: paris(21, 7), text: 'fin' }));
  const w = tr.window({ maxTurns: 40, maxTokens: 200 });
  assert.deepEqual(w.map((t) => t.id), ['m0', 'm1', 'm2', 'm3', 'm4', 'long', 'last']);
  const { text, tokens } = render(w, { viewer: null, people: makePeople(), maxTokens: 200 });
  assert.ok(tokens <= 200, String(tokens));
  assert.equal(text.split('\n').length, 7);
});

test('with the real store: a delete leaves a tombstone nothing resurrects; seq is restored from maxSeq after retention (A7.9, A7.10)', async () => {
  const { openMemoryStore } = require('../../src/store/db');
  const { runRetention } = require('../../src/store/retention');
  const store = openMemoryStore();
  const t0 = paris(21, 0);
  const DAY = 86_400_000;
  const allText = () => JSON.stringify(store.db.all('SELECT json FROM turns'));

  const first = new TranscriptStore({ store, now: () => t0 + 60_000 }).get(IDS.spam);
  first.upsert(turn({ id: '800000000000000101', ts: t0, text: 'secret', textRaw: 'secret' }));
  first.upsert(turn({ id: '800000000000000102', ts: t0 + 1000, text: 'lol', replyTo: { id: '800000000000000101', authorId: IDS.alex, excerpt: 'secret' } }));
  first.markDeleted('800000000000000101');
  const row = store.turns.get('800000000000000101');
  assert.deepEqual([row?.turn.deleted, row?.turn.seq, row?.turn.text], [true, 1, ''], 'a text-free tombstone, seq kept');
  assert.equal(allText().includes('secret'), false);

  // after a restart: a late edit, a re-fetch or a direct write cannot bring the text back
  const store2 = new TranscriptStore({ store, now: () => t0 + 120_000 });
  const second = store2.get(IDS.spam);
  assert.deepEqual(second.turns().map((t) => t.id), ['800000000000000102']);
  assert.equal(second.version, 2);
  second.upsert(turn({ id: '800000000000000101', ts: t0, text: 'secret revenu', textRaw: 'secret revenu', editedTs: t0 + 5000 }), { update: true });
  await store2.bootstrap(IDS.spam, [turn({ id: '800000000000000101', ts: t0, text: 'secret revenu', textRaw: 'secret revenu' })]);
  assert.equal(store.turns.upsert(turn({ id: '800000000000000101', seq: 1, ts: t0, text: 'secret revenu', textRaw: 'secret revenu' })), false);
  assert.equal(allText().includes('revenu'), false);

  // retention empties the quiet channel; the next load continues after the old seqs (never back to 1)
  runRetention(store, t0 + 40 * DAY);
  assert.equal(store.turns.recent(IDS.spam).length, 0);
  const third = new TranscriptStore({ store, now: () => t0 + 40 * DAY }).get(IDS.spam);
  assert.equal(third.version, 2);
  assert.equal(third.upsert(turn({ id: '800000000000000200', ts: t0 + 40 * DAY })).turn.seq, 3);
  store.close();
});

test('with the whole Store, markDeleted also drops the derived facts and marks the summaries stale (A7.9)', () => {
  const { openMemoryStore } = require('../../src/store/db');
  const store = openMemoryStore();
  const t0 = paris(21, 0);
  const DAY_MS = 86_400_000;
  const tr = new TranscriptStore({ store, now: () => t0 + 60_000 }).get(IDS.spam);
  tr.upsert(turn({ id: '800000000000000301', ts: t0, text: 'je joue à un jeu', textRaw: 'je joue à un jeu' }));
  tr.upsert(turn({ id: '800000000000000302', ts: t0 + 1000, text: 'ok' }));
  const fact = { subject: 'alex', origin: 'chat', category: 'jeux', conf: 0.7, createdAt: t0, expiresAt: t0 + DAY_MS };
  const derived = store.facts.insert({ ...fact, text: 'joue à un jeu', sourceIds: ['800000000000000301'] });
  const other = store.facts.insert({ ...fact, text: 'dit ok', sourceIds: ['800000000000000302'] });
  store.summaries.add({ channelId: IDS.spam, uptoSeq: 2, ts: t0 + 2000, data: { resume: 'parle de jeux' } });

  tr.markDeleted('800000000000000301');
  assert.equal(store.turns.get('800000000000000301')?.turn.text, '');
  assert.equal(store.facts.get(derived), null, 'the fact derived from the deleted message is gone');
  assert.notEqual(store.facts.get(other), null);
  assert.equal(store.summaries.latest(IDS.spam)?.stale, true);

  // a repo-only store (tests, sim fakes) keeps the plain turns purge
  const repo = memoryRepo();
  const plain = new TranscriptStore({ store: { turns: repo } }).get(IDS.spam);
  plain.upsert(turn({ id: 'x' }));
  plain.markDeleted('x');
  assert.equal(repo.rows.has('x'), false);
  store.close();
});

test('compareIds orders snowflakes numerically', () => {
  assert.ok(compareIds('99', '100') < 0);
  assert.ok(compareIds('800000000000000012', '800000000000000011') > 0);
  assert.equal(compareIds('5', '5'), 0);
});

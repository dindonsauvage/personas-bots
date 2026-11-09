'use strict';
/** SPEC §6.3 render: snapshots, gap markers, reply arrows, reactions, window and pins, Europe/Paris times. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { render, renderShotContext, gapMarker, estimateTokens, headerLine, frDuration, hhmm } = require('../../src/core/render');
const { makePeople, paris, turn, IDS } = require('./helpers');

/** @typedef {import('../../src/types').Turn} Turn */

/** The §6.3 example, with fictional people (viewer: the persona "exemple", Camille's bot). */
function exampleTurns() {
  return [
    turn({ id: 't0', by: 'alex', ts: paris(20, 52), text: 'on fait quoi ce soir' }),
    turn({ id: 't1', by: 'alex', ts: paris(21, 17), text: 'qqn a vu le trailer du dlc' }),
    turn({ id: 't2', by: 'botLea', ts: paris(21, 18), text: 'non envoie' }),
    turn({ id: 't3', by: 'alex', ts: paris(21, 18, 30), text: '[lien youtube : « Silksong – Sea of Sorrow »]' }),
    turn({ id: 'cmd', by: 'alex', ts: paris(21, 19), text: '!play silksong', isCommand: true }),
    turn({ id: 'ext', by: 'extBot', ts: paris(21, 19, 5), text: 'Lecture de silksong' }),
    turn({
      id: 't4', by: 'sam', ts: paris(21, 20), text: "ça a l'air éclaté",
      replyTo: { id: 't3', authorId: IDS.alex, excerpt: '' },
      reactions: [{ key: '💀', count: 2, userIds: [IDS.alex, IDS.lea] }],
    }),
    turn({ id: 'gone', by: 'lea', ts: paris(21, 20, 30), text: '', deleted: true }),
    turn({ id: 't5', by: 'botCamille', ts: paris(21, 21), text: 'coup dur' }),
    turn({ id: 't6', by: 'camille', ts: paris(21, 22), text: "c'est moi la vraie\net je confirme" }),
  ];
}

test('snapshot: the §6.3 example for the viewer persona', () => {
  const people = makePeople();
  const { text, tokens } = render(exampleTurns(), { viewer: 'exemple', people, now: paris(21, 42), maxTurns: 6 });
  assert.equal(text, [
    '— 25 min plus tard —',
    '[21:17] Alex : qqn a vu le trailer du dlc',
    // G15: another persona bot by its plain first name
    '[21:18] Léa : non envoie',
    '[21:18] Alex : [lien youtube : « Silksong – Sea of Sorrow »]',
    "[21:20] Sam : ça a l'air éclaté   (réactions : 💀×2)",
    '[21:21] Camille (toi) : coup dur',
    "[21:22] Camille (le vrai) : c'est moi la vraie / et je confirme",
  ].join('\n'));
  assert.equal(tokens, estimateTokens(text));
});

test('snapshot: neutral viewer, reply arrow when the target is not the previous turn', () => {
  const people = makePeople();
  const turns = exampleTurns();
  const t4 = /** @type {Turn} */ (turns.find((t) => t.id === 't4'));
  t4.replyTo = { id: 't1', authorId: IDS.alex, excerpt: '' };
  const { text } = render(turns, { viewer: null, people, now: paris(22, 30) });
  assert.equal(text, [
    '[20:52] Alex : on fait quoi ce soir',
    '— 25 min plus tard —',
    '[21:17] Alex : qqn a vu le trailer du dlc',
    '[21:18] Léa (bot) : non envoie',
    '[21:18] Alex : [lien youtube : « Silksong – Sea of Sorrow »]',
    "[21:20] Sam ↪ Alex « qqn a vu le trailer du dlc » : ça a l'air éclaté",
    '[21:21] Camille (bot) : coup dur',
    "[21:22] Camille : c'est moi la vraie / et je confirme",
  ].join('\n'));
});

test('reply arrows: lookup outside the window, stored excerpt, commands, deleted targets', () => {
  const people = makePeople();
  people.rememberName(IDS.extBot, 'Motus');
  const old = turn({ id: 'old', by: 'lea', ts: paris(18, 0), text: 'un très long message qui dépasse largement la limite de cinquante caractères' });
  const ext = turn({ id: 'ext', by: 'extBot', ts: paris(21, 0), text: 'Le mot était CHAT' });
  const dead = turn({ id: 'dead', by: 'sam', ts: paris(21, 1), text: '', deleted: true });
  const turns = [
    ext,
    dead,
    turn({ id: 'a', by: 'alex', ts: paris(21, 2), text: 'ah ouais', replyTo: { id: 'old', authorId: IDS.lea, excerpt: 'ignoré' } }),
    turn({ id: 'b', by: 'alex', ts: paris(21, 3), text: 'nul', replyTo: { id: 'ext', authorId: IDS.extBot, excerpt: '' } }),
    turn({ id: 'c', by: 'alex', ts: paris(21, 4), text: 'quoi', replyTo: { id: 'dead', authorId: IDS.sam, excerpt: '' } }),
    turn({ id: 'd', by: 'alex', ts: paris(21, 5), text: 'hein', replyTo: { id: 'nowhere', authorId: IDS.camille, excerpt: 'texte gardé à la réception' } }),
    turn({ id: 'e', by: 'alex', ts: paris(21, 6), text: 'bof', replyTo: { id: 'nowhere2', authorId: null, excerpt: '' } }),
  ];
  const { text } = render(turns, { viewer: 'exemple', people, lookup: (id) => (id === 'old' ? old : undefined) });
  assert.equal(text, [
    '[21:02] Alex ↪ Léa « un très long message qui dépasse largement la… » : ah ouais',
    '[21:03] Alex ↪ [bot Motus] : nul',
    '[21:04] Alex ↪ Sam « (supprimé) » : quoi',
    '[21:05] Alex ↪ Camille (le vrai) « texte gardé à la réception » : hein',
    '[21:06] Alex : bof',
  ].join('\n'));
});

test('reactions: only turns ≤ 30 min old with ≥ 2 reactions in total', () => {
  const people = makePeople();
  const r2 = [{ key: '😂', count: 1, userIds: [IDS.sam] }, { key: ':pepe:', count: 1, userIds: [IDS.lea] }];
  const turns = [
    turn({ id: 'old', ts: paris(20, 0), text: 'vieux', reactions: [{ key: '💀', count: 5, userIds: [] }] }),
    turn({ id: 'one', ts: paris(20, 50), text: 'un seul', reactions: [{ key: '💀', count: 1, userIds: [IDS.sam] }] }),
    turn({ id: 'two', ts: paris(20, 51), text: 'deux', reactions: r2 }),
    turn({ id: 'many', ts: paris(20, 52), text: 'plein', reactions: [{ key: '👍', count: 2, userIds: [] }, { key: '😂', count: 3, userIds: [] }] }),
  ];
  const { text } = render(turns, { viewer: null, people, now: paris(21, 0) });
  assert.equal(text, [
    '[20:00] Alex : vieux',
    '— 50 min plus tard —',
    '[20:50] Alex : un seul',
    '[20:51] Alex : deux   (réactions : 😂, :pepe:)',
    '[20:52] Alex : plein   (réactions : 😂×3, 👍×2)',
  ].join('\n'));
});

test('gap markers: minutes, hours, next day, days (calendar days in Europe/Paris)', () => {
  const tz = 'Europe/Paris';
  assert.equal(gapMarker(paris(21, 0), paris(21, 14), tz), null);
  assert.equal(gapMarker(paris(21, 0), paris(21, 15), tz), '— 15 min plus tard —');
  assert.equal(gapMarker(paris(12, 0), paris(14, 0), tz), '— 2 h plus tard —');
  assert.equal(gapMarker(paris(12, 0), paris(13, 32), tz), '— 1 h 30 plus tard —');
  assert.equal(gapMarker(paris(12, 0), paris(13, 58), tz), '— 2 h plus tard —');
  assert.equal(gapMarker(paris(10, 0), paris(9, 0) + 2 * 86_400_000, tz), '— 2 jours plus tard —');
  assert.equal(gapMarker(paris(21, 0), paris(21, 20), tz, 30), null);
  // 17:00 → 00:30 Paris (15:00 → 22:30 UTC, the same UTC day): the Paris calendar decides
  assert.equal(gapMarker(Date.UTC(2026, 9, 9, 15, 0), Date.UTC(2026, 9, 9, 22, 30), tz), '— le lendemain —');
  assert.equal(gapMarker(Date.UTC(2026, 9, 9, 15, 0), Date.UTC(2026, 9, 9, 22, 30), 'UTC'), '— 7 h 30 plus tard —');
});

test('gap markers: a chat going past midnight is "N min / N h plus tard", not "le lendemain" (under 6 h)', () => {
  const tz = 'Europe/Paris';
  assert.equal(gapMarker(paris(23, 50), paris(23, 50) + 20 * 60_000, tz), '— 20 min plus tard —');
  // 22:00 → 00:30 Paris (20:00 → 22:30 UTC)
  assert.equal(gapMarker(Date.UTC(2026, 9, 9, 20, 0), Date.UTC(2026, 9, 9, 22, 30), tz), '— 2 h 30 plus tard —');
  assert.equal(gapMarker(paris(23, 0), paris(23, 0) + 6 * 3_600_000, tz), '— le lendemain —');
  assert.equal(gapMarker(paris(23, 0), paris(23, 0) + 6 * 3_600_000 - 60_000, tz), '— 6 h plus tard —');
});

test('times are Europe/Paris through Intl, winter and summer', () => {
  assert.equal(hhmm(Date.UTC(2026, 0, 15, 20, 5)), '21:05');
  assert.equal(hhmm(Date.UTC(2026, 6, 15, 20, 5)), '22:05');
  assert.equal(hhmm(Date.UTC(2026, 6, 15, 20, 5), 'UTC'), '20:05');
});

test('window: newest ≤ maxTurns and ≤ maxTokens, cut on turn boundaries, newest always kept', () => {
  const people = makePeople();
  const turns = Array.from({ length: 60 }, (_, i) => turn({ id: `m${i}`, ts: paris(20, 0) + i * 30_000, text: `message numéro ${i} ${'blabla '.repeat(10)}` }));
  const a = render(turns, { viewer: null, people, maxTurns: 40, maxTokens: 100_000 });
  assert.equal(a.text.split('\n').length, 40);
  assert.match(a.text, /^\[20:10\] Alex : message numéro 20 /);
  const b = render(turns, { viewer: null, people, maxTokens: 300 });
  assert.ok(b.tokens <= 300, String(b.tokens));
  assert.ok(b.text.endsWith(`message numéro 59 ${'blabla '.repeat(10).trim()}`));
  assert.ok(b.text.split('\n').length < 40);
  const c = render(turns, { viewer: null, people, maxTokens: 1 });
  assert.equal(c.text.split('\n').length, 1);
  assert.match(c.text, /message numéro 59/);
  assert.deepEqual(render([], { viewer: null, people }), { text: '', tokens: 0 });
});

test('pinned turns outside the window stay, labelled " (plus haut)", with "[…]" for the skipped turns', () => {
  const people = makePeople();
  const turns = [
    turn({ id: 'p', by: 'alex', ts: paris(20, 0), text: 'camille tu viens ce soir ?' }),
    turn({ id: 'x1', by: 'sam', ts: paris(20, 1), text: 'moi je viens' }),
    turn({ id: 'x2', by: 'sam', ts: paris(20, 2), text: 'enfin peut-être' }),
    turn({ id: 'y', by: 'alex', ts: paris(20, 40), text: 'bon' }),
    turn({ id: 'z', by: 'botLea', ts: paris(20, 41), text: 'mdr', replyTo: { id: 'p', authorId: IDS.alex, excerpt: '' } }),
  ];
  const { text } = render(turns, { viewer: 'exemple', people, maxTurns: 2, pinIds: ['p', 'y'] });
  assert.equal(text, [
    '[20:00] Alex (plus haut) : camille tu viens ce soir ?',
    '[…]',
    '— 38 min plus tard —',
    '[20:40] Alex : bon',
    '[20:41] Léa ↪ Alex « camille tu viens ce soir ? » : mdr',
  ].join('\n'));
});

test('long texts are rendered truncated to 300 chars with "…"; system pins render as is', () => {
  const people = makePeople();
  const long = 'é'.repeat(350);
  const { text } = render([
    turn({ id: 'l', ts: paris(21, 0), text: long }),
    turn({ id: 's', ts: paris(21, 1), text: '[Alex a épinglé un message]', author: { id: IDS.alex, kind: 'system', personId: 'alex', personaId: null } }),
  ], { viewer: null, people });
  assert.equal(text, `[21:00] Alex : ${'é'.repeat(300)}…\n[21:01] [Alex a épinglé un message]`);
});

test('pins get the viewer\'s label: "(le vrai)" for the twin, "(toi)" for the viewer\'s own bot', () => {
  const people = makePeople();
  const pins = [
    turn({ id: 'p1', ts: paris(21, 0), text: '[Camille a épinglé un message]', author: { id: IDS.camille, kind: 'system', personId: 'camille', personaId: null } }),
    turn({ id: 'p2', ts: paris(21, 1), text: '[Camille (bot) a épinglé un message]', author: { id: IDS.botCamille, kind: 'system', personId: 'camille', personaId: 'exemple' } }),
    turn({ id: 'p3', ts: paris(21, 2), text: '[Alex a épinglé un message]', author: { id: IDS.alex, kind: 'system', personId: 'alex', personaId: null } }),
  ];
  assert.equal(render(pins, { viewer: 'exemple', people }).text, [
    '[21:00] [Camille (le vrai) a épinglé un message]',
    '[21:01] [Camille (toi) a épinglé un message]',
    '[21:02] [Alex a épinglé un message]',
  ].join('\n'));
  assert.equal(render(pins, { viewer: null, people }).text.split('\n')[0], '[21:00] [Camille a épinglé un message]');
});

test('renderShotContext: the viewer PERSON is "(toi)", no reactions', () => {
  const people = makePeople();
  const turns = [
    turn({ id: 'a', by: 'camille', ts: paris(21, 2), text: 'franchement je suis la meilleure', reactions: [{ key: '💀', count: 4, userIds: [] }] }),
    turn({ id: 'b', by: 'alex', ts: paris(21, 3), text: 'euh' }),
    turn({ id: 'c', by: 'alex', ts: paris(21, 3, 10), text: "t'es sûre" }),
  ];
  assert.equal(renderShotContext(turns, 'alex', people), [
    '[21:02] Camille : franchement je suis la meilleure',
    '[21:03] Alex (toi) : euh',
    "[21:03] Alex (toi) : t'es sûre",
  ].join('\n'));
});

test('header line and French durations', () => {
  assert.equal(headerLine('spam-de-bots', paris(21, 42)), '[maintenant — #spam-de-bots · vendredi 9 octobre 2026 · 21:42]');
  assert.equal(frDuration(20_000), 'quelques secondes');
  assert.equal(frDuration(25 * 60_000), '25 min');
  assert.equal(frDuration(3 * 3_600_000), '3 h');
  assert.equal(frDuration(86_400_000), '1 jour');
  assert.equal(frDuration(3 * 86_400_000), '3 jours');
  assert.equal(frDuration(21 * 86_400_000), '3 semaines');
  assert.equal(frDuration(90 * 86_400_000), '3 mois');
  assert.equal(frDuration(400 * 86_400_000), 'un an');
});

test('estimateTokens = ceil(chars / 3.6)', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abcd'), 2);
  assert.equal(estimateTokens('a'.repeat(36)), 10);
});

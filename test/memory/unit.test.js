'use strict';
/** WP14 pure helpers of src/persona/memory.js: categories, expiry, JSON parsing, numbered render, window maths. */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  canonicalCategory, expiryOf, parseDeadline, parseSummaryJson, summaryText, numberedRender, participants, windowStart, convStart,
  summarySourceId, parseSummarySource, wordSet, SYSTEM_PROMPT,
} = require('../../src/persona/memory');
const { makePeople, paris, turn } = require('../turns/helpers');

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 9, 9, 18, 0);

test('canonicalCategory: the known labels and their spellings; since A10.3 any other short label is kept as is', () => {
  assert.deepEqual(canonicalCategory('Jeux vidéo'), { key: 'jeux', label: 'jeux' });
  assert.deepEqual(canonicalCategory('études/boulot (général)'), { key: 'etudes/boulot', label: 'études/boulot' });
  assert.deepEqual(canonicalCategory('Médias'), { key: 'medias', label: 'médias' });
  assert.deepEqual(canonicalCategory('running_jokes'), { key: 'running jokes', label: 'running jokes' });
  assert.deepEqual(canonicalCategory('plans'), { key: 'plans', label: 'plans' });
  assert.deepEqual(canonicalCategory('Santé'), { key: 'sante', label: 'santé' });
  assert.deepEqual(canonicalCategory('famille'), { key: 'famille', label: 'famille' });
  for (const c of ['', '   ', null, 'x'.repeat(41)]) assert.equal(canonicalCategory(c), null, String(c));
});

test('expiry: plans at their deadline + 2 days, undated plans 14 days, past plans dropped, others factsTtlDays', () => {
  assert.equal(parseDeadline('2026-10-10'), Date.UTC(2026, 9, 10));
  assert.equal(parseDeadline('2026-10-10T21:00'), Date.UTC(2026, 9, 10));
  assert.equal(parseDeadline('10/10/2026'), Date.UTC(2026, 9, 10));
  for (const bad of ['2026-02-31', '2026-13-01', 'samedi', '', null, 20261010]) assert.equal(parseDeadline(bad), null, String(bad));
  assert.equal(expiryOf('plans', '2026-10-10', NOW, 60), Date.UTC(2026, 9, 10) + 3 * DAY);
  assert.equal(expiryOf('plans', null, NOW, 60), NOW + 14 * DAY);
  assert.equal(expiryOf('plans', null, NOW, 7), NOW + 7 * DAY);
  assert.equal(expiryOf('plans', '2026-10-01', NOW, 60), null);
  assert.equal(expiryOf('plans', '2026-10-07', NOW, 60), Date.UTC(2026, 9, 7) + 3 * DAY); // still within the 2 days
  assert.equal(expiryOf('plans', '2030-01-01', NOW, 60), NOW + 365 * DAY);
  assert.equal(expiryOf('jeux', '2026-10-10', NOW, 60), NOW + 60 * DAY);
});

test('parseSummaryJson: plain, fenced or wrapped JSON objects; anything else is null', () => {
  assert.deepEqual(parseSummaryJson('{"resume":"a"}'), { resume: 'a' });
  assert.deepEqual(parseSummaryJson('```json\n{"resume":"a"}\n```'), { resume: 'a' });
  assert.deepEqual(parseSummaryJson('Voici : {"resume":"a","faits":[]} voilà'), { resume: 'a', faits: [] });
  for (const bad of ['', 'ouais', '[1,2]', '{"resume":', null, undefined, 42]) assert.equal(parseSummaryJson(bad), null, String(bad));
});

test('summaryText: resume, running jokes and open questions in one paragraph', () => {
  assert.equal(summaryText({ resume: 'Ils parlent de jeux.', blagues_en_cours: ['le clavier cassé.', ''], questions_ouvertes: ['qui vient ?', 'on joue à quoi'] }),
    'Ils parlent de jeux. Blagues en cours : le clavier cassé. Questions en suspens : qui vient ? ; on joue à quoi.');
  assert.equal(summaryText({ resume: '', blagues_en_cours: [], questions_ouvertes: [] }), '');
  assert.equal(summaryText(null), '');
  assert.equal(summaryText({ resume: 42, blagues_en_cours: 'x' }), '42');
});

test('numberedRender: each turn line numbered in order; gap markers, commands and deleted turns are not', () => {
  const people = makePeople();
  const turns = [
    turn({ id: 'a1', seq: 1, by: 'alex', text: 'yo', ts: paris(20, 0) }),
    turn({ id: 'a2', seq: 2, by: 'sam', text: '!roll', ts: paris(20, 1), isCommand: true }),
    turn({ id: 'a3', seq: 3, by: 'lea', text: 'supprimé', ts: paris(20, 2), deleted: true }),
    turn({ id: 'a4', seq: 4, by: 'botCamille', text: 'salut', ts: paris(20, 50) }),
    turn({ id: 'a5', seq: 5, by: 'camille', text: 'ok', ts: paris(20, 51), replyTo: { id: 'a1', authorId: null, excerpt: 'yo' } }),
  ];
  const r = numberedRender(turns, { people, tz: 'Europe/Paris', now: paris(21, 0) });
  assert.equal(r.text, [
    '(1) [20:00] Alex : yo',
    '— 50 min plus tard —',
    '(2) [20:50] Camille (bot) : salut',
    '(3) [20:51] Camille ↪ Alex « yo » : ok',
  ].join('\n'));
  assert.deepEqual(r.shown.map((t) => t.id), ['a1', 'a4', 'a5']);
  assert.deepEqual(r.seen.map((t) => t.id), ['a1', 'a4', 'a5']);
  assert.deepEqual(numberedRender([], { people, tz: 'Europe/Paris', now: 0 }), { text: '', shown: [], seen: [] });
  assert.deepEqual([...participants(r.shown, people)], [['Alex', 'alex'], ['Camille (bot)', 'exemple'], ['Camille', 'camille']]);
});

test('windowStart and convStart mirror the transcript window and conversation id', () => {
  /** @param {number} seq @param {number} min */
  const t = (seq, min, text = 'x') => turn({ id: `w${seq}`, seq, text, ts: paris(20, 0) + min * 60_000 });
  const turns = Array.from({ length: 50 }, (_, i) => t(i + 1, i));
  assert.equal(windowStart(turns, 40, 1400), 11);
  assert.equal(windowStart(turns, 40, 30), 47); // 1 + 6 tokens a line: 4 lines fit in 30
  assert.equal(windowStart(turns, 40, 1), 50); // the newest turn always stays
  assert.equal(windowStart([], 40, 1400), null);
  assert.equal(convStart(turns, paris(20, 49), 30 * 60_000), 1);
  const gap = [...turns.slice(0, 10), ...turns.slice(10).map((x) => ({ ...x, ts: x.ts + 3 * 3_600_000 }))];
  assert.equal(convStart(gap, gap[gap.length - 1].ts + 60_000, 30 * 60_000), 11);
  assert.equal(convStart(gap, gap[gap.length - 1].ts + 31 * 60_000, 30 * 60_000), 51); // closed: the next turn opens one
  assert.equal(convStart([], NOW, 1), 1);
});

test('summary source ids round-trip, keywords skip stopwords, the prompt asks for JSON with the §12 fields', () => {
  assert.equal(summarySourceId('123', 45), 'summary:123:45');
  assert.deepEqual(parseSummarySource('summary:salon:a:45'), { channelId: 'salon:a', uptoSeq: 45 });
  assert.equal(parseSummarySource('123456'), null);
  assert.deepEqual([...wordSet('il joue a valorant avec les potes ce soir')], ['valorant', 'potes', 'soir']);
  for (const k of ['resume', 'blagues_en_cours', 'questions_ouvertes', 'faits', 'engagements_bots', 'echeance', 'sources', 'JSON']) {
    assert.ok(SYSTEM_PROMPT.includes(k), k);
  }
});

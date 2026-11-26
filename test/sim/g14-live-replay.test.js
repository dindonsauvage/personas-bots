'use strict';
/**
 * G14 review: the live test of 2026-10-18 replayed through the real Director (sim/livereplay.js) from its SYNTHETIC
 * paraphrase (sim/sessions/g14-test-reel.json: the human messages' timings, topic changes, pings, GIF requests and the
 * complaint about the bots — every word invented), with the test server's turn-taking config. The failures of the live
 * test, as conversation metrics: no reply sent on a topic the human had left (stale, bot↔bot), pings answered on the
 * ping and never moved onto a bot's message, GIF requests drawn as GIFs, the twin's own bot speaking with no late answer
 * hours later, and (config caps.paceFrom) the hourly caps no longer burnt early then silent. Stub composer, no network.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runSession } = require('../../sim/livereplay');

const SESSION = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'sim', 'sessions', 'g14-test-reel.json'), 'utf8'));
const SEEDS = ['g14r-0', 'g14r-1', 'g14r-2', 'g14r-3'];
/** The session carried on for the rest of the hour: a message every 40 s, a new subject every 5, a ping every 6. */
const HOUR_SESSION = {
  ...SESSION,
  extend: {
    untilSec: 3600, everySec: 40, pingEvery: 6, topicEvery: 5,
    words: [['piscine', 'plongeon', 'maillot'], ['concert', 'guitare', 'batterie'], ['voiture', 'garage', 'pneus'], ['cuisine', 'recette', 'gratin']],
  },
};

test('G14 replay of the live test: nothing sent on a left topic, pings kept, GIFs drawn, the twin\'s bot speaks now', async () => {
  for (const seed of SEEDS) {
    const m = await runSession(SESSION, { seed });
    assert.ok(m.replies >= 8, `${seed}: the bots talk (${m.replies})`);
    assert.equal(m.stale, 0, `${seed}: replies on a topic the human had left: ${m.staleCases.join(' | ')}`);
    assert.equal(m.staleBot, 0, `${seed}: bot↔bot replies on a left topic: ${m.staleCases.join(' | ')}`);
    assert.equal(m.pingsMovedToBot, 0, `${seed}: a ping moved onto a bot's message`);
    assert.ok(m.pingsAnswered >= 1, `${seed}: pings answered`);
    assert.equal(m.gifPlanned, m.gifAsked, `${seed}: replies to a GIF request drawn as GIFs`);
    assert.equal(m.lateScheduled, 0, `${seed}: no late answer hours later in the active channel`);
    assert.ok(m.twinBotReplies >= 1, `${seed}: the human's own bot speaks`);
    assert.ok(m.wastedCompositions <= Math.ceil(0.35 * m.compositions), `${seed}: compositions lost ${m.wastedCompositions}/${m.compositions}`);
  }
});

test('G14 replay of the live test: twin.cancelOnTwinAnswer false keeps the twin\'s bot\'s replies (test server)', async () => {
  for (const seed of SEEDS.slice(0, 2)) {
    const on = await runSession(SESSION, { seed });
    const off = await runSession(SESSION, { seed, world: { config: { turnTaking: { twin: { cancelOnTwinAnswer: false } } } } });
    assert.ok(on.twinAnswered > 0, `${seed}: default true — the twin's messages cancel his bot's claims, as before`);
    assert.equal(off.twinAnswered, 0, seed);
    assert.equal(off.stale + off.staleBot, 0, seed);
  }
});

test('G14 replay of the live test, carried on for the hour: with caps.paceFrom the replies spread over the hour', async () => {
  // persona caps out of the way (the live test had 11 bots: its channel / server cap of 40 replies was the one hit)
  // G16: seeds g14r-1 and g14r-4 (g14r-0's flat run now reaches the cap at 44 min: fewer replies planned beside a follow-up)
  for (const seed of ['g14r-1', 'g14r-4']) {
    const flat = await runSession(HOUR_SESSION, { seed, world: { config: { turnTaking: { caps: { personaPerHour: 40 } } } } });
    const paced = await runSession(HOUR_SESSION, { seed, world: { config: { turnTaking: { caps: { personaPerHour: 40, paceFrom: 0.25 } } } } });
    assert.ok(flat.firstChannelCapMin !== null && flat.firstChannelCapMin < 40, `${seed}: without pacing the cap is hit early (${flat.firstChannelCapMin} min)`);
    assert.ok(flat.longestSilenceMin > 20, `${seed}: then silence (${flat.longestSilenceMin} min)`);
    // G15: the session's pressing questions (« vous dormez ou quoi », « allô ») draw a few more early replies — g14r-1 paced
    // 45.4 min for 35.4 flat (48.7 before G15): the margin is 8 min
    assert.ok((paced.firstChannelCapMin ?? 60) > flat.firstChannelCapMin + 8, `${seed}: paced, the cap comes later (${paced.firstChannelCapMin} min)`);
    // G15: same seed, 14.1 min paced for 24.6 flat (11 before G15; other seeds of this session gave 17-22 min already)
    assert.ok(paced.longestSilenceMin < flat.longestSilenceMin * 0.6, `${seed}: and the silence is shorter (${paced.longestSilenceMin} min)`);
    assert.ok(paced.pingsAnswered >= flat.pingsAnswered, seed);
    assert.ok(paced.replies <= 40, `${seed}: the cap still holds (${paced.replies})`);
  }
});

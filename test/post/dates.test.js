'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { yearsIn, clockTimesIn, hasYear, hasClockTime, inventedDate, trimInventedDates, DATE_WINDOW } = require('../../src/post/dates');

test('yearsIn: years 1900–2099, not amounts nor pieces of longer numbers', () => {
  assert.deepEqual(yearsIn('en 2019 on était au lycée'), ['2019']);
  assert.deepEqual(yearsIn('la saison 2021-2022'), ['2021']);
  assert.deepEqual(yearsIn('vers 1998 ou 2003'), ['1998', '2003']);
  assert.deepEqual(yearsIn('2000 balles le PC'), []);
  assert.deepEqual(yearsIn('1500 € quand même'), []);
  assert.deepEqual(yearsIn('j’ai 2048 elo'), []);
  assert.deepEqual(yearsIn('id 120000 et 20190'), []);
  assert.deepEqual(yearsIn('2019,5 de moyenne'), []);
  assert.deepEqual(yearsIn('lien site.com/2020/page'), []);
  assert.deepEqual(yearsIn(':emote2019: ok'), []);
  assert.deepEqual(yearsIn('1800 ou 2100'), []);
  assert.ok(hasYear('depuis 2015') && !hasYear('depuis longtemps'));
});

test('clockTimesIn: 14h, 18h30, 9:15 are clock times; durations are not', () => {
  assert.deepEqual(clockTimesIn('rdv 14h devant'), ['14:00']);
  assert.deepEqual(clockTimesIn('on se voit à 18h30'), ['18:30']);
  assert.deepEqual(clockTimesIn('il est 9:15'), ['9:15']);
  assert.deepEqual(clockTimesIn('à 3h du mat'), ['3:00']);
  assert.deepEqual(clockTimesIn('vers 9h'), ['9:00']);
  assert.deepEqual(clockTimesIn('demain 8h pile'), ['8:00']);
  assert.deepEqual(clockTimesIn('de 10h à 14h30'), ['14:30'], 'a bare 10h after "de" stays ambiguous; 14h30 is a time');
  // durations
  assert.deepEqual(clockTimesIn('1h de queue pour rien'), []);
  assert.deepEqual(clockTimesIn("2h d'attente"), []);
  assert.deepEqual(clockTimesIn('pendant 2h'), []);
  assert.deepEqual(clockTimesIn("j'ai dormi 3h"), []);
  assert.deepEqual(clockTimesIn('2h après il revient'), []);
  assert.deepEqual(clockTimesIn('dans 1h je pars'), []);
  assert.deepEqual(clockTimesIn('15h de jeu ce week-end'), []);
  assert.deepEqual(clockTimesIn('il y a 14h'), []);
  assert.deepEqual(clockTimesIn('24h sans dormir'), [], 'no hour above 23');
  assert.deepEqual(clockTimesIn('ça fait 3h'), []);
  assert.deepEqual(clockTimesIn('3h tout seul'), [], 'a bare hour ≤ 12 without a clock cue is not counted');
  // not times at all
  assert.deepEqual(clockTimesIn('3 haricots'), []);
  assert.deepEqual(clockTimesIn('score 3:2'), []);
  assert.deepEqual(clockTimesIn('2h30min de film'), []);
  assert.ok(hasClockTime('à 21h') && !hasClockTime('1h de route'));
});

test('inventedDate: a year or a time absent from the last 15 messages, over the real rate of the known own outputs', () => {
  const rates = { year: 0.004, clock: 0.01 };
  const filler = (/** @type {number} */ n) => Array.from({ length: n }, (_, i) => `message banal ${i}`);
  // without rates (no step-15 data): no check
  assert.equal(inventedDate(['en 2019 c’était mieux'], { recentTexts: [], ownOutputs: [], rates: null }), null);
  // no date: nothing to check
  assert.equal(inventedDate(['ok'], { rates }), null);
  // G8: no minimum of one (the formula quota) — the first invented year is rejected while floor(1.5 × 0.004 × n) = 0
  assert.equal(inventedDate(['en 2019 c’était mieux'], { recentTexts: filler(5), ownOutputs: filler(10), rates }), 'year');
  // … and allowed once the A12.2 strict gate allows one (G8 repair 1: 2 × 0.004 × 125 = 1, n = 125 lines with the
  // candidate's; it was 1.5 × rate × n, n = 167)
  assert.equal(inventedDate(['en 2019 c’était mieux'], { recentTexts: filler(5), ownOutputs: filler(123), rates }), 'year');
  assert.equal(inventedDate(['en 2019 c’était mieux'], { recentTexts: filler(5), ownOutputs: filler(124), rates }), null);
  // a second one within the window
  assert.equal(inventedDate(['en 2017 aussi'], { recentTexts: filler(5), ownOutputs: [...filler(10), 'en 2019 c’était mieux'], rates }), 'year');
  // the same year named in the last 15 messages is not invented
  assert.equal(inventedDate(['en 2017 aussi'], { recentTexts: ['t’étais où en 2017 ?'], ownOutputs: [...filler(10), 'en 2019'], rates }), null);
  // … but one older than the last 15 messages is
  assert.equal(inventedDate(['en 2017 aussi'], { recentTexts: ['en 2017', ...filler(15)], ownOutputs: [...filler(10), 'en 2019'], rates }), 'year');
  // a long history: floor(1.5 × 0.004 × 501) = 3 allowed
  const long = [...filler(DATE_WINDOW - 1), 'en 2019'];
  assert.equal(inventedDate(['en 2017 aussi'], { recentTexts: [], ownOutputs: long, rates }), null);
  // clock times: same mechanics with their own rate; a duration never counts
  assert.equal(inventedDate(['rdv 21h'], { recentTexts: [], ownOutputs: [...filler(20), 'à 18h30'], rates }), 'clock');
  assert.equal(inventedDate(['rdv 21h'], { recentTexts: [], ownOutputs: filler(66), rates }), null, 'floor(1.5 × 0.01 × 67) = 1');
  assert.equal(inventedDate(['rdv 21h'], { recentTexts: ['on dit 21h ?'], ownOutputs: [...filler(20), 'à 18h30'], rates }), null);
  assert.equal(inventedDate(['1h de queue'], { recentTexts: [], ownOutputs: [...filler(20), 'à 18h30'], rates }), null);
  // GIF slots carry no date
  assert.equal(inventedDate(['[gif: 2019 rewind]'], { recentTexts: [], ownOutputs: ['en 2019'], rates }), null);
});

test('G7 review: a time the context names without a cue ("3h" alone) is not invented by a reply that names it ("à 3h")', () => {
  const rates = { year: 0.004, clock: 0.01 };
  const own = [...Array.from({ length: 20 }, (_, i) => `message ${i}`), 'à 18h30'];
  assert.deepEqual(clockTimesIn('3h tout seul'), [], 'strict: a bare hour is no clock time');
  assert.deepEqual(clockTimesIn('3h tout seul', { loose: true }), ['3:00']);
  assert.deepEqual(clockTimesIn('pendant 2h', { loose: true }), ['2:00'], 'loose: the context side only, durations too');
  assert.equal(inventedDate(['ok à 3h alors'], { recentTexts: ['on part 3h ?'], ownOutputs: own, rates }), null);
  // another time is still invented; a duration in the reply still never counts
  assert.equal(inventedDate(['ok à 4h alors'], { recentTexts: ['on part 3h ?'], ownOutputs: own, rates }), 'clock');
  assert.equal(inventedDate(['ça fait 3h que j’attends'], { recentTexts: [], ownOutputs: own, rates }), null);
  // the years of the context: the same year is not invented, in any of the last 15 messages
  assert.equal(inventedDate(['en 2018 déjà'], { recentTexts: ['depuis 2018 en vrai', ...Array.from({ length: 14 }, () => 'x')], ownOutputs: [...own, 'en 2019'], rates }), null);
});

test('G7 DEV check n° 2: a candidate of k dated lines is k uses, as the eval gate counts them (not one)', () => {
  const rates = { year: 0.004, clock: 0.0133 };
  // G8: 50 lines without a date, so that floor(1.5 × 0.0133 × 51) = 1 use is allowed
  const own = Array.from({ length: 50 }, (_, i) => `message banal ${i}`);
  // 2 lines each with an invented time: 2 > floor(1.5 × 0.0133 × 52) = 1
  assert.equal(inventedDate(['on se capte à 21h', 'sinon demain 14h30'], { recentTexts: [], ownOutputs: own, rates }), 'clock');
  // one dated line: within the allowance
  assert.equal(inventedDate(['on se capte à 21h', 'sinon demain'], { recentTexts: [], ownOutputs: own, rates }), null);
  // the same for years (rate 0.004: none allowed yet)
  assert.equal(inventedDate(['en 2017 déjà', 'et en 2019 pareil'], { recentTexts: [], ownOutputs: own, rates }), 'year');
  // one invented, one from the context: both lines count (the gate does not tell them apart)
  assert.equal(inventedDate(['ok pour 21h', 'ou à 18h30 alors'], { recentTexts: ['on dit 21h ?'], ownOutputs: own, rates }), 'clock');
  // every date from the context: nothing invented, no check
  assert.equal(inventedDate(['ok pour 21h', 'ou à 18h30 alors'], { recentTexts: ['21h ou 18h30 ?'], ownOutputs: own, rates }), null);
  // two times in ONE line: one line, one use (the gate's unit)
  assert.equal(inventedDate(['à 21h ou à 22h30'], { recentTexts: [], ownOutputs: own, rates }), null);
  // GIF slots and blank lines are no lines: not in the candidate's count, nor in the history's
  assert.equal(inventedDate(['à 21h', '[gif: horloge]'], { recentTexts: [], ownOutputs: [...own, '[gif: 2019]', ''], rates }), null);
  // 40 text lines + 35 GIF slots + 1 dated line, then 1 more: floor(1.5 × 0.02 × 42) = 1 → used 2 > 1 (with the GIF
  // slots counted as lines it would have been floor(1.5 × 0.02 × 77) = 2: allowed)
  const withGifs = [...Array.from({ length: 40 }, (_, i) => `message ${i}`), ...Array.from({ length: 35 }, () => '[gif: chat]'), 'à 18h30'];
  assert.equal(inventedDate(['rdv 21h'], { recentTexts: [], ownOutputs: withGifs, rates: { year: 0, clock: 0.02 } }), 'clock');
});

test('G8 repair 2: trimInventedDates cuts the invented date (its phrase, else its line) at every call, when the rest stands', () => {
  const rates = { year: 0.004, clock: 0.0133 };
  // G8 (no minimum): 60 undated lines, floor(1.5 × 0.0133 × 61..64) = 1 use allowed
  const own = Array.from({ length: 60 }, (_, i) => `message banal ${i}`);
  const ctx = { recentTexts: [], ownOutputs: own, rates };
  const two = ['on se capte à 21h', 'sinon demain 14h30'];
  // the last line with an invented time loses the time (an edge needs no preposition), the first one (allowed) stays —
  // on the first call as on the last (G7: rejected before the last call)
  assert.deepEqual(trimInventedDates(two, ctx), { lines: ['on se capte à 21h', 'sinon demain'], reject: null, cut: 1 });
  assert.deepEqual(trimInventedDates(two, { ...ctx, lastCall: true }), { lines: ['on se capte à 21h', 'sinon demain'], reject: null, cut: 1 });
  // the phrase goes with its preposition and a clock time's tail
  const used = [...own, 'rdv à 18h30'];
  assert.deepEqual(trimInventedDates(['grave', 'on part à 21h ce soir', 'ça marche'], { ...ctx, ownOutputs: used }),
    { lines: ['grave', 'on part ce soir', 'ça marche'], reject: null, cut: 1 });
  assert.deepEqual(trimInventedDates(['jsuis debout jusqu’à 3h du mat'], { ...ctx, ownOutputs: used }).lines, ['jsuis debout']);
  assert.deepEqual(trimInventedDates(['j’ai vu pire depuis 2018 franchement'], { ...ctx, ownOutputs: used }).lines, ['j’ai vu pire franchement']);
  // a year is a modifier inside a sentence; a clock time there without a preposition is left to the line rule
  assert.deepEqual(trimInventedDates(['Shrek 2024 président'], { ...ctx, ownOutputs: used }).lines, ['Shrek président']);
  // fewer than two words left once the phrase is cut: the line goes when the reply left stands (not « ou »)
  assert.deepEqual(trimInventedDates(['ou à 18h30', 'ok pour 21h'], { ...ctx, recentTexts: ['on dit 21h ?'] }),
    { lines: ['ok pour 21h'], reject: null, cut: 1 });
  // the line left would continue the dropped one: rejected before the last call, dropped on it (words left is enough)
  assert.equal(trimInventedDates(['21h30', 'et après on voit'], { ...ctx, ownOutputs: used }).reject, 'clock');
  assert.deepEqual(trimInventedDates(['21h30', 'et après on voit'], { ...ctx, ownOutputs: used, lastCall: true }).lines, ['et après on voit']);
  // nothing would be left but a GIF, an emote or nothing at all: rejected even on the last call
  assert.equal(trimInventedDates(['21h30'], { ...ctx, ownOutputs: used, lastCall: true }).reject, 'clock');
  assert.equal(trimInventedDates(['à 21h', '[gif: horloge]'], { ...ctx, ownOutputs: used, lastCall: true }).reject, 'clock');
  assert.equal(trimInventedDates(['21h30', ':pepe:'], { ...ctx, ownOutputs: used, lastCall: true }).reject, 'clock');
  // years and clock times over the rate together: both are cut (here whole lines: « déjà » alone, nothing after « à 21h »)
  assert.deepEqual(trimInventedDates(['bof', 'en 2017 déjà', 'à 21h'], { ...ctx, ownOutputs: [...used, 'en 2019'] }),
    { lines: ['bof'], reject: null, cut: 2 });
  // within the rate, or no step-15 rates: nothing to do
  assert.deepEqual(trimInventedDates(['on se capte à 21h', 'ok'], { ...ctx, lastCall: true }), { lines: ['on se capte à 21h', 'ok'], reject: null, cut: 0 });
  assert.deepEqual(trimInventedDates(two, { ...ctx, rates: null, lastCall: true }), { lines: two, reject: null, cut: 0 });
});

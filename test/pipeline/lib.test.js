'use strict';
/** Unit tests of the pipeline helpers (pure functions, SYNTHETIC inputs only). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  quantiles21, weightedQuantiles21, shrink, shrinkDist, shrinkQuantiles, parisDate, parisMidnight, addDays, parseArgs,
  stableStringify, hashJson,
} = require('../../scripts/pipeline/lib/common');
const { valleyGapMin, convIdOf, splitHash } = require('../../scripts/pipeline/lib/segment');
const { parseExportLog, nameSkeleton, logName, readHeader, readMessageCount, streamMessages } = require('../../scripts/pipeline/lib/export');
const { decideAlias, buildPeopleFile, parseConfirmed, firstNameAlias, labelHash, nameTokens } = require('../../scripts/pipeline/lib/identity');
const { messageStyle } = require('../../scripts/pipeline/lib/style');
const { typingFit, Sample, PersonAcc, finalizeStats, pileOnLiftOf } = require('../../scripts/pipeline/lib/stats');
const { fileStatus } = require('../../scripts/pipeline/00-check-export');
const { vocativeTokens } = require('../../scripts/pipeline/02-identity');
const { WindowView, loadPeople } = require('../../scripts/pipeline/03-segment');
const { convSplit } = require('../../scripts/pipeline/04-split');
const { findLateAnswer } = require('../../scripts/pipeline/05-stats');
const { paths } = require('../../scripts/pipeline/lib/common');
const { openCorpus } = require('../../scripts/pipeline/lib/corpus');
const { compileLexicons } = require('../../src/core/scene');
const { tempDir, msg, U } = require('./helpers');

test('quantiles21: 21 points, interpolated; weighted version agrees on equal weights and follows the weights', () => {
  const q = /** @type {number[]} */ (quantiles21([0, 10, 20, 30, 40]));
  assert.equal(q.length, 21);
  assert.deepEqual([q[0], q[10], q[20]], [0, 20, 40]);
  assert.equal(quantiles21([]), null);
  const w = /** @type {number[]} */ (weightedQuantiles21([5], [2]));
  assert.ok(w.every((x) => x === 5));
  const heavy = /** @type {number[]} */ (weightedQuantiles21([1, 100], [99, 1]));
  assert.ok(heavy[10] < 3, 'the median follows the heavy value');
  assert.equal(heavy[20], 100);
  for (let i = 1; i < 21; i++) assert.ok(heavy[i] >= heavy[i - 1]);
});

test('shrinkage: (k + 50μ)/(n + 50), distributions and quantile curves', () => {
  assert.equal(shrink(0, 0, 0.3), 0.3);
  assert.equal(shrink(50, 50, 0), 0.5);
  const d = shrinkDist([10, 0], [0.5, 0.5]);
  assert.ok(Math.abs(d[0] + d[1] - 1) < 1e-12 && d[0] > 0.5);
  assert.deepEqual(shrinkQuantiles(null, 0, [1, 2]), [1, 2]);
  assert.deepEqual(shrinkQuantiles([10, 20], 30, [0, 0]), [5, 10]);
});

test('Paris dates around the DST changes; parisMidnight is local midnight', () => {
  assert.equal(parisDate(Date.UTC(2026, 2, 28, 23, 30)), '2026-03-29');
  assert.equal(parisDate(Date.UTC(2026, 9, 24, 21, 59)), '2026-10-24');
  assert.equal(parisDate(Date.UTC(2026, 9, 24, 22, 0)), '2026-10-25');
  assert.equal(parisMidnight('2026-07-01'), Date.UTC(2026, 5, 30, 22, 0));
  assert.equal(parisMidnight('2026-01-15'), Date.UTC(2026, 0, 14, 23, 0));
  assert.equal(addDays('2026-06-30', 1), '2026-07-01');
});

test('parseArgs reads the npm run pipeline options', () => {
  const a = parseArgs(['--export', 'x', '--from', '5', '--force']);
  assert.equal(a.from, '05');
  assert.equal(a.force, true);
  assert.throws(() => parseArgs(['--bogus']), /argument inconnu/);
  assert.throws(() => parseArgs(['--only', 'abc']), /numéro d'étape/);
});

test('hashing is key-order independent', () => {
  assert.equal(stableStringify({ b: 1, a: [2, { d: 3, c: 4 }] }), '{"a":[2,{"c":4,"d":3}],"b":1}');
  assert.equal(hashJson({ a: 1, b: 2 }), hashJson({ b: 2, a: 1 }));
});

test('conversation gap: valley of the log-gap histogram, clamped [20, 60] min; too few gaps → null', () => {
  /** @type {number[]} */
  const gaps = [];
  for (let i = 0; i < 2000; i++) gaps.push(10 + (i % 50));          // in-conversation replies, 10–60 s
  for (let i = 0; i < 400; i++) gaps.push(4 * 3600 + i * 60);        // between conversations, hours
  const g = /** @type {number} */ (valleyGapMin(gaps));
  assert.ok(g >= 20 && g <= 60, String(g));
  assert.equal(valleyGapMin([1, 2, 3]), null);
});

test('conversation ids are stable 52-bit integers; split rules (C15)', () => {
  const id = convIdOf('1234567890123456789');
  assert.equal(id, convIdOf('1234567890123456789'));
  assert.ok(Number.isSafeInteger(id) && id < 2 ** 52);
  assert.notEqual(id, convIdOf('1234567890123456790'));
  assert.equal(convSplit(id, '2026-07-01').split, 'test');
  const s = convSplit(id, '2026-06-30').split;
  assert.equal(s, splitHash(id) % 20 === 0 ? 'dev' : 'train');
  let dev = 0;
  for (let i = 0; i < 4000; i++) if (convSplit(convIdOf(String(i)), '2025-01-01').split === 'dev') dev++;
  assert.ok(dev > 120 && dev < 280, `≈ 5 % dev, got ${dev}`);
});

test('low-data hold-out: 10 % of the conversations, independent of dev (not a subset of it)', () => {
  let holdout = 0;
  let devHoldout = 0;
  let dev = 0;
  for (let i = 0; i < 6000; i++) {
    const s = convSplit(convIdOf(`h${i}`), '2025-01-01');
    if (s.holdout) holdout++;
    if (s.split === 'dev') dev++;
    if (s.holdout && s.split === 'dev') devHoldout++;
  }
  assert.ok(holdout > 480 && holdout < 720, `≈ 10 % hold-out, got ${holdout}`);
  // with one hash for both rules every dev conversation was a hold-out one and only half of the hold-out was test
  assert.ok(devHoldout < dev / 3, `dev ∩ hold-out ≈ 10 % of dev, got ${devHoldout} of ${dev}`);
  assert.equal(convSplit(convIdOf('h1'), '2026-08-01').split, 'test');
});

test('exporter log: ANSI codes, wrapped lines, mangled accents, failures with channel ids', () => {
  const raw = Buffer.from([
    '\u001b[38;5;12mCatégorie / g\u0082n\u0082ral\u001b[0m: 47%',
    '\u001b[38;5;12mCatégorie / g\u0082n\u0082ral\u001b[0m: 100%',
    '\u001b[38;5;12mCatégorie / un nom très long\u001b[0m: ',
    '100%',
    'Successfully exported 2 channel(s).',
    'Failed to export the following channel(s):',
    "Catégorie / caché: Request to 'channels/900000000000000777/messages?limit=1' failed: forbidden.",
  ].join('\r\n'), 'latin1');
  const log = parseExportLog(raw);
  assert.equal(log.progress.get(nameSkeleton('Catégorie / général')), 100);
  assert.equal(log.progress.get(nameSkeleton('Catégorie / un nom très long')), 100);
  assert.equal(log.succeeded, 2);
  assert.deepEqual(log.failed.map((f) => [f.channelId, f.reason]), [['900000000000000777', 'forbidden']]);
  const parent = { id: '1', type: 'GuildTextChat', categoryId: null, category: 'Salons', name: 'général' };
  const thread = { id: '2', type: 'GuildPublicThread', categoryId: '1', category: 'général', name: 'Fil' };
  assert.equal(logName(thread, (id) => (id === '1' ? parent : undefined)), 'Salons / général / Fil');
});

test('file status: unavailable is not empty, a re-export of a failed channel is fine, mismatches and partial logs fail', () => {
  const ok = { parsed: 10, messageCount: 10, badRecords: 0, parseError: false };
  const log = { failed: false, pct: 100, logPresent: true, runSucceeded: true };
  assert.equal(fileStatus(ok, log), 'ok');
  assert.equal(fileStatus({ ...ok, parsed: 0, messageCount: 0 }, { ...log, failed: true }), 'unavailable');
  assert.equal(fileStatus({ ...ok, parsed: 0, messageCount: 0 }, log), 'empty');
  assert.equal(fileStatus(ok, { ...log, failed: true }), 'reexported');
  assert.equal(fileStatus({ ...ok, messageCount: 11 }, log), 'mismatch');
  assert.equal(fileStatus(ok, { ...log, pct: 56, runSucceeded: false }), 'incomplete');
  assert.equal(fileStatus(ok, { ...log, pct: null }), 'unknown');
  assert.equal(fileStatus({ ...ok, badRecords: 1 }, log), 'invalid');
});

test('export file: header without parsing the messages, trailing messageCount, streamed messages', async () => {
  const dir = tempDir('pb-export-');
  try {
    const file = path.join(dir, 'x.json');
    const body = {
      guild: { id: '900000000000000001', name: 'S' },
      channel: { id: '900000000000000102', type: 'GuildTextChat', categoryId: null, category: null, name: 'général', topic: null },
      dateRange: { after: null, before: null },
      exportedAt: '2026-10-09T18:00:00-04:00',
      messages: [msg(U.camille, Date.UTC(2026, 0, 1), 'a'), msg(U.alex, Date.UTC(2026, 0, 2), 'b')],
      messageCount: 2,
    };
    fs.writeFileSync(file, `﻿${JSON.stringify(body, null, 2)}`);
    const h = readHeader(file);
    assert.equal(h.channel.name, 'général');
    assert.equal(readMessageCount(file), 2);
    /** @type {string[]} */
    const seen = [];
    assert.equal(await streamMessages(file, (m) => seen.push(m.content)), 2);
    assert.deepEqual(seen, ['a', 'b']);
    fs.writeFileSync(file, '{"guild":{"id":"1"},"channel":{"id":"2"},"messages":[{"id":');
    await assert.rejects(streamMessages(file, () => {}), /JSON invalide/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('export header: a channel named "messages" is not the messages key', () => {
  const dir = tempDir('pb-export-');
  try {
    const file = path.join(dir, 'x.json');
    const body = {
      guild: { id: '900000000000000001', name: 'S' },
      channel: { id: '900000000000000102', type: 'GuildTextChat', categoryId: null, category: 'messages', name: 'messages', topic: 'les "messages": [épinglés]' },
      dateRange: { after: null, before: null },
      exportedAt: '2026-10-09T18:00:00-04:00',
      messages: [msg(U.camille, Date.UTC(2026, 0, 1), 'a')],
      messageCount: 1,
    };
    fs.writeFileSync(file, JSON.stringify(body, null, 2));
    const h = readHeader(file);
    assert.equal(h.channel.id, '900000000000000102');
    assert.equal(h.channel.name, 'messages');
    assert.equal(h.exportedAt, '2026-10-09T18:00:00-04:00');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * @param {Record<string, number>} votes
 * @param {Record<string, Record<string, number>>} byAuthor
 * @param {Partial<{ vocative: number, total: number, upper: number }>} [o]
 */
function evidence(votes, byAuthor, o = {}) {
  return {
    token: o.vocative === undefined ? 'cam' : 'ax',
    votes: new Map(Object.entries(votes)),
    votesByAuthor: new Map(Object.entries(byAuthor).map(([p, m]) => [p, new Map(Object.entries(m))])),
    vocative: o.vocative ?? 20,
    total: o.total ?? 40,
    upper: o.upper ?? 0,
  };
}

test('alias decision, own-name path: a token of the person\'s own names needs only to point to that person', () => {
  const base = new Map([['camille', 0.1], ['alex', 0.5], ['sam', 0.4]]);
  // the busy alex is the next speaker more often, but camille gets 3× her base share
  const own = decideAlias(evidence({ camille: 6, alex: 10 }, { camille: { a: 3, b: 3 } }), base, ['camille']);
  assert.equal(own.accepted, true);
  assert.equal(own.path, 'own');
  assert.equal(own.personId, 'camille');
  assert.deepEqual(own.alias, { a: 'cam', m: 'word' });
  assert.equal(decideAlias(evidence({ camille: 4, alex: 10 }, { camille: { a: 2, b: 2 } }), base, ['camille']).accepted, false, 'too few votes');
  assert.equal(decideAlias(evidence({ camille: 6, alex: 10 }, { camille: { a: 6 } }), base, ['camille']).accepted, false, 'one author only');
  const flat = new Map([['camille', 0.4], ['alex', 0.6]]);
  assert.equal(decideAlias(evidence({ camille: 6, alex: 10 }, { camille: { a: 3, b: 3 } }), flat, ['camille']).accepted, false, 'not above chance');
});

test('alias decision, data path: strict evidence, several authors, a name-like vocative share', () => {
  const base = new Map([['camille', 0.2], ['alex', 0.4], ['sam', 0.4]]);
  const authors = { a: 8, b: 8, c: 8, d: 8, e: 8 };
  const good = evidence({ camille: 40, alex: 5 }, { camille: authors });
  const d = decideAlias(good, base);
  assert.equal(d.accepted, true);
  assert.equal(d.path, 'data');
  assert.equal(decideAlias(evidence({ camille: 18 }, { camille: authors }), base).reason, 'trop peu d\'indices');
  assert.equal(decideAlias(evidence({ camille: 40, alex: 30, sam: 30 }, { camille: authors }), base).accepted, false);
  assert.equal(decideAlias(evidence({ camille: 40 }, { camille: { a: 36, b: 1, c: 1, d: 1, e: 1 } }), base).reason, 'employé par trop peu de personnes');
  assert.equal(decideAlias(evidence({ camille: 40 }, { camille: authors }, { vocative: 39, total: 40 }), base).reason, 'pas un usage de nom', 'an interjection, not a name');
  const busy = new Map([['camille', 0.6], ['alex', 0.4]]);
  assert.equal(decideAlias(evidence({ camille: 40, alex: 5 }, { camille: authors }), busy).reason, 'pas plus fréquent que le hasard');
  assert.equal(decideAlias({ ...good, token: 'mec' }, base).reason, 'mot courant');
  const ax = decideAlias(evidence({ camille: 40 }, { camille: authors }, { vocative: 20, upper: 18 }), base);
  assert.deepEqual(ax.alias, { a: 'AX', m: 'case' });
  const axl = decideAlias(evidence({ camille: 40 }, { camille: authors }, { vocative: 20, upper: 2 }), base);
  assert.deepEqual(axl.alias, { a: 'ax', m: 'vocativeOnly' });
});

test('name tokens: words, digits read as letters, camel case, cut forms', () => {
  const t = nameTokens('xX_Z0rg0n_Xx');
  for (const k of ['zorgon', 'zor', 'zorg', 'rgon']) assert.ok(t.has(k), k);
  const c = nameTokens('LordZorgon');
  for (const k of ['lord', 'zorgon', 'lordzorgon']) assert.ok(c.has(k), k);
  assert.ok(!nameTokens('Al').has('al'), 'no token under 3 letters');
});

test('people.json from the confirmed facts: first names, seeds, mined aliases, persona links, bot lists', () => {
  const c = parseConfirmed({
    version: 1,
    persons: [
      { personId: 'camille', firstName: 'Camille', pronoun: 'elle', userIds: ['100000000000000011'], personaId: 'exemple', rejectAliases: ['cami'] },
      { personId: 'alex', firstName: 'AX', pronoun: 'il', userIds: ['100000000000000012'], personaId: 'absente' },
    ],
    deletedUserIds: ['100000000000000099'],
    legacyPersonaBotIds: ['100000000000000301'],
  });
  const mined = new Map([['camille', [{ a: 'cam', m: /** @type {const} */ ('word') }, { a: 'cami', m: /** @type {const} */ ('word') }, { a: 'AX', m: /** @type {const} */ ('case') }]]]);
  const { people, droppedPersonaLinks } = buildPeopleFile(c, {
    botIds: ['100000000000000201', '100000000000000301'], personaIds: ['exemple'], mined,
  });
  assert.deepEqual(people.persons.map((p) => p.personId), ['alex', 'camille']);
  const cam = people.persons[1];
  assert.deepEqual(cam.aliases, [{ a: 'camille', m: 'word' }, { a: 'cam', m: 'word' }], 'rejected and other people\'s names dropped');
  assert.deepEqual(people.persons[0].aliases, [{ a: 'AX', m: 'case' }]);
  assert.equal(people.persons[0].personaId, null);
  assert.deepEqual(droppedPersonaLinks, ['alex→absente']);
  assert.deepEqual(people.thirdPartyBotIds, ['100000000000000201']);
  assert.deepEqual(people.legacyPersonaBotIds, ['100000000000000301']);
  assert.deepEqual(firstNameAlias('Léa'), { a: 'lea', m: 'word' });
  assert.deepEqual(firstNameAlias('AX'), { a: 'AX', m: 'case' });
  assert.equal(labelHash(people), labelHash(buildPeopleFile(c, { botIds: ['100000000000000201'], personaIds: ['exemple'] }).people),
    'mined aliases do not change the labels');
  assert.throws(() => parseConfirmed({ version: 1, persons: [{ personId: 'x', firstName: 'X', pronoun: 'il', userIds: ['100000000000000099'] }], deletedUserIds: ['100000000000000099'] }));
});

test('message style: casing, punctuation, laughs, emojis, variants, negation, accents', () => {
  const a = messageStyle('jsp mdr 😂');
  assert.equal(a.lowerStart, true);
  assert.deepEqual(a.laughs, ['mdr', '😂']);
  assert.deepEqual(a.emojis, ['😂']);
  assert.deepEqual(a.variants, [['je sais pas', 'jsp']]);
  assert.equal(a.endPeriod, null);
  const b = messageStyle('Je ne sais pas. C\'est très bien.');
  assert.equal(b.lowerStart, false);
  assert.equal(b.endPeriod, true);
  assert.equal(b.negKept, 1);
  assert.equal(b.accentKept, 1);
  const c = messageStyle('c pas grave, j\'ai pas vu ca');
  assert.equal(c.negDropped, 1);
  assert.equal(c.accentOmitted, 1);
  assert.ok(c.variants.some(([canon, form]) => canon === 'c\'est pas' && form === 'c pas'));
  const q = messageStyle('tu viens ?');
  assert.equal(q.endQ, true);
  assert.equal(q.spaceBeforeQ, true);
  assert.equal(messageStyle('it’s okay').curly, true);
  assert.equal(messageStyle('what are you doing with that').english, true);
  assert.equal(messageStyle('je suis là').english, false);
  assert.equal(messageStyle('MDRRR TROP BIEN').allCaps, true);
  assert.equal(messageStyle('*mot').selfCorrection, true);
});

test('typing fit: Theil–Sen line gap = overhead + chars / cps', () => {
  /** @type {[number, number][]} */
  const pairs = [];
  for (let i = 0; i < 200; i++) {
    const chars = 5 + (i % 60);
    pairs.push([chars, 1200 + chars * 200 + (i % 7) * 10]);
  }
  const fit = /** @type {{ cps: number, overheadMs: number }} */ (typingFit(pairs));
  assert.ok(Math.abs(fit.cps - 5) < 0.3, String(fit.cps));
  assert.ok(Math.abs(fit.overheadMs - 1230) < 100, String(fit.overheadMs));
  assert.equal(typingFit(pairs.slice(0, 5)), null);
  const s = new Sample();
  for (const v of [1, 2, 3, 4]) s.add(v);
  assert.equal(s.quantile(0.5), 2);
});

test('vocative tokens: first / last words and words before , ? ! at a vocative position only', () => {
  const lex = compileLexicons(null);
  assert.deepEqual(vocativeTokens('cam, tu viens ?', [], lex).vocatives.map((v) => v.token), ['cam']);
  assert.deepEqual(vocativeTokens('salut zed', [], lex).vocatives.map((v) => v.token), ['zed']);
  // a name in reference position is never a candidate (the first and last words are; the evidence test sorts them out)
  assert.ok(!vocativeTokens('j\'ai vu zed avec lui hier', [], lex).vocatives.some((v) => v.token === 'zed'));
  // mentions and media placeholders are not words of the message
  assert.deepEqual(vocativeTokens('@Camille zorglub [image]', [{ kind: 'image', label: '[image]' }], lex).vocatives.map((v) => v.token), ['zorglub']);
  const up = vocativeTokens('AX tu viens', [], lex).vocatives[0];
  assert.deepEqual(up, { token: 'ax', upper: true });
});

test('pile-on lift is relative to the class rate (§15 already multiplies the class lift)', () => {
  const meta = {
    personId: 'camille', inputHash: 'x', window: { from: '2025-01-01', to: '2026-06-30', halfLifeDays: null },
    weekWeight: () => 1, serverOnline: null, serverOpener: null, serverBucket: null,
  };
  /** @param {number} pileReacted reactions on the 400 laugh pile-ons */
  const accWith = (pileReacted) => {
    const a = new PersonAcc();
    for (let i = 0; i < 2000; i++) a.reactByClass.laugh.add(i < 400, 1);    // 20 % on laughs
    for (let i = 0; i < 18000; i++) a.reactByClass.other.add(i < 180, 1);   // 1 % elsewhere
    for (let i = 0; i < 20000; i++) a.reactSeen.add(i < 580, 1);
    for (let i = 0; i < 400; i++) a.pileByClass.laugh.add(i < pileReacted, 1);
    return a;
  };
  // pile-ons are laughs, reacted to at the laugh rate: no extra lift (the old overall-rate lift said ≈ 6)
  const flat = finalizeStats(accWith(80), null, meta).reactions;
  assert.ok(Math.abs(flat.pileOnLift - 1) < 0.05, `pileOnLift ${flat.pileOnLift}`);
  assert.ok(flat.byClass.laugh.lift > 5, 'the class lift carries the laugh effect');
  const piled = finalizeStats(accWith(240), null, meta).reactions;
  assert.ok(piled.pileOnLift > 2.5 && piled.pileOnLift < 3, `3× the laugh rate, shrunk: ${piled.pileOnLift}`);
  assert.equal(pileOnLiftOf(0, 0, 0), 1, 'no pile-on seen: neutral');
});

test('late answer: matched by person across accounts, by user id when the author is unknown, within the window', () => {
  const H = 3_600_000;
  const list = {
    ts: [1000, 2000 + H, 3000 + H, 9 * H],
    dst: ['100000000000000099', '100000000000000099', '100000000000000011', '100000000000000011'],
    dstPerson: ['alex', 'alex', 'camille', 'camille'],
    id: [1, 2, 3, 4],
  };
  // camille posted the address from another account; the name edge points to her first account
  assert.equal(findLateAnswer(list, 1500, { personId: 'camille', userId: '100000000000000077' }, 8 * H), 2);
  assert.equal(findLateAnswer(list, 1500, { personId: null, userId: '100000000000000099' }, 8 * H), 1);
  assert.equal(findLateAnswer(list, 3500 + H, { personId: 'camille', userId: '100000000000000011' }, 8 * H), 3);
  assert.equal(findLateAnswer(list, 3500 + H, { personId: 'camille', userId: '100000000000000011' }, H), -1, 'beyond the window');
  assert.equal(findLateAnswer(list, 500, { personId: 'sam', userId: '100000000000000013' }, 8 * H), -1);
});

test('step 03 labels unknown users like step 01 wrote them: the nickname wins over the account name', () => {
  const dir = tempDir('pb-people-');
  try {
    const p = paths(dir);
    fs.mkdirSync(p.identityDir, { recursive: true });
    fs.writeFileSync(p.people, JSON.stringify({ version: 1, persons: [], thirdPartyBotIds: [], legacyPersonaBotIds: [] }));
    const db = openCorpus(path.join(dir, 'corpus.sqlite'), { create: true });
    try {
      const ins = db.prepare('INSERT INTO author_names(author_id, field, value, n, first_ts, last_ts) VALUES (?, ?, ?, ?, ?, ?)');
      ins.run(U.lea, 'name', 'lea_w', 10, 1, 50);
      ins.run(U.lea, 'nick', 'Léa W', 10, 1, 50);
      ins.run(U.lea, 'nick', 'Ancien pseudo', 3, 1, 20);
      ins.run(U.sam, 'nick', 'Sammy', 2, 1, 10);
      ins.run(U.sam, 'name', 'sam_z', 5, 1, 30);
      const people = loadPeople(/** @type {any} */ ({ paths: p }), db);
      assert.equal(people.label(U.lea, null), 'Léa W', 'latest nickname');
      assert.equal(people.label(U.sam, null), 'sam z', 'no nickname on the latest messages: the account name (sanitized)');
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WindowView: since(seq) and get(id) over a sliding window', () => {
  const v = new WindowView();
  for (let i = 1; i <= 1500; i++) v.push(/** @type {any} */ ({ id: `m${i}`, seq: i }));
  assert.equal(v.version, 1500);
  assert.deepEqual(v.since(1499).map((t) => t.seq), [1499, 1500]);
  assert.equal(v.get('m1'), null, 'old turns leave the window');
  assert.equal(v.get('m1500')?.seq, 1500);
});

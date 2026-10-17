'use strict';
/**
 * G8 fix B (G7 REPORT §6.4, §4d/§4e, §5): the style rates' minimum weight, the session casing, the multi-message
 * balance, a laugh in front, the GIF reuse cap, the opener diversity, the tics added at the real rate. Synthetic data only
 * (fictional Camille, Alex, Sam).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../../src/post/forms');
const T = require('../../src/post/tics');
const G = require('../../src/post/gifs');
const P = require('../../src/post/pipeline');
const { makeRng } = require('../../src/core/rng');
const { makeCtx, makePlan, fixtures } = require('../fixtures/post');

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 5, 1);
const W = "A-Za-z0-9\\u00C0-\\u024F'\\u2019";

// ───────────────────────────── style rates: minimum weight ─────────────────────────────

test('G8 B effectiveHalfLife: the half-life stretches until the replies weigh minWeight; infinite with fewer replies', () => {
  const hl = 90 * DAY;
  const recent = Array.from({ length: 300 }, (_, i) => (i % 30) * DAY);
  assert.equal(F.effectiveHalfLife(recent, hl, 100), hl, 'enough recent weight: unchanged');
  const old = [...Array.from({ length: 5 }, () => 0), ...Array.from({ length: 300 }, () => 1000 * DAY)];
  const longer = F.effectiveHalfLife(old, hl, 100);
  assert.ok(longer > hl && Number.isFinite(longer));
  const w = old.reduce((s, a) => s + 0.5 ** (a / longer), 0);
  assert.ok(Math.abs(w - 100) < 1, `weighs about 100: ${w}`);
  assert.equal(F.effectiveHalfLife(Array.from({ length: 50 }, () => 500 * DAY), hl, 100), Infinity, 'fewer replies than the weight');
  assert.equal(F.effectiveHalfLife(old, hl, 0), hl, 'no minimum: the plain half-life');
});

test('G8 B styleRates: a person who posted little lately is measured on enough replies (STYLE_MIN_WEIGHT), not a handful', () => {
  /** @type {import('../../src/post/forms').StyleReply[]} */
  const replies = [];
  // 400 old replies, lowercase; 6 recent ones, capitalized
  for (let i = 0; i < 400; i++) replies.push({ lines: ['ouais grave'], ctxType: 'statement', ts: NOW - (700 + i) * DAY });
  for (let i = 0; i < 6; i++) replies.push({ lines: ['Ouais grave'], ctxType: 'statement', ts: NOW - i * DAY });
  const plain = /** @type {any} */ (F.styleRates(replies, { minWeight: 0 }));
  const min = /** @type {any} */ (F.styleRates(replies));
  assert.ok(plain.lowerStart < 0.2, `the 6 recent replies decide alone: ${plain.lowerStart}`);
  assert.ok(min.lowerStart > 0.8, `the older replies count again: ${min.lowerStart}`);
  assert.equal(F.STYLE_MIN_WEIGHT, 100);
});

// ───────────────────────────── session casing ─────────────────────────────

test('G8 B session casing: lowerStartOf, the state key, P(lowercase) after the session\'s last messages', () => {
  assert.equal(F.lowerStartOf('ouais'), true);
  assert.equal(F.lowerStartOf('Ouais'), false);
  assert.equal(F.lowerStartOf('😂 ouais'), null);
  assert.equal(F.lowerStartOf('@Alex ouais'), null);
  assert.equal(F.casingKey([]), null);
  assert.equal(F.casingKey([true, false, true, true]), '2/3', 'the last 3');
  const model = { start: 0.3, seq: { '1/1': 0.9, '0/1': 0.1, '2/2': 0.95 } };
  assert.equal(F.lowerProb(model, []), 0.3);
  assert.equal(F.lowerProb(model, [true]), 0.9);
  assert.equal(F.lowerProb(model, [true, true]), 0.95);
  assert.equal(F.lowerProb(model, [false, true, true]), 0.9, 'a missing key: the last message\'s 1-message cell');
  // the session: own messages ≤ 3 h apart, the last one ≤ 3 h before now; uncased starts left out
  const own = [
    { text: 'Vieux message', ts: NOW - 10 * 3_600_000 },
    { text: 'bon', ts: NOW - 2 * 3_600_000 },
    { text: '😂', ts: NOW - 90 * 60_000 },
    { text: 'Ok', ts: NOW - 60 * 60_000 },
  ];
  assert.deepEqual(F.sessionCasing(own, NOW), [true, false]);
  assert.deepEqual(F.sessionCasing(own, NOW + 5 * 3_600_000), [], 'the session is over');
});

test('G8 B casingCounts / casingTable: per state key on a person\'s messages, shrunk toward the pooled cells', () => {
  const msgs = [];
  let ts = NOW - 30 * DAY;
  // sessions in two channels: lowercase runs and capital runs
  for (let s = 0; s < 20; s++) {
    const lower = s % 2 === 0;
    for (let k = 0; k < 4; k++) msgs.push({ channelId: s % 3 ? 'a' : 'b', ts: (ts += 60_000), lower });
    ts += 10 * 3_600_000;
  }
  const counts = F.casingCounts(msgs);
  assert.equal(Math.round(counts.start.w), 20);
  assert.ok(counts['1/1'].low / counts['1/1'].w > 0.99 && counts['0/1'].low === 0);
  const table = F.casingTable(counts, { '1/1': { w: 100, low: 50 }, start: { w: 100, low: 50 } });
  // 10 lowercase transitions at "1/1": (10 + 20 × 0.5) / (10 + 20); a cell the pool lacks shrinks toward 0.5
  assert.ok(Math.abs(table.seq['1/1'] - 2 / 3) < 1e-3, String(table.seq['1/1']));
  assert.ok(Math.abs(table.seq['0/1'] - 1 / 3) < 1e-3, String(table.seq['0/1']));
  assert.equal(Object.keys(table.seq).length, 9);
});

test('G8 B applySessionCasing: each message start follows the session (its earlier lines included); ALLCAPS, emojis, mentions, GIFs untouched', () => {
  const model = { start: 0.5, seq: { '1/1': 1, '0/1': 0, '1/2': 0.5, '2/2': 1, '0/2': 0, '2/3': 1, '3/3': 1, '1/3': 0, '0/3': 0 } };
  const rng = makeRng('casing-test');
  assert.deepEqual(F.applySessionCasing(['Ouais', 'Grave'], { model, history: [true] }, rng), ['ouais', 'grave']);
  assert.deepEqual(F.applySessionCasing(['ouais', 'grave'], { model, history: [false] }, rng), ['Ouais', 'Grave']);
  assert.deepEqual(F.applySessionCasing(['MDR ok', '😂 ok', '@Alex ok', '[gif: chat]', 'https://x.y/z'], { model, history: [true] }, rng),
    ['MDR ok', '😂 ok', '@Alex ok', '[gif: chat]', 'https://x.y/z']);
});

test('G8 B pipeline: with a casing model the session decides every message start, last (no casing → idiolect\'s own draw)', () => {
  const model = { start: 0.5, seq: Object.fromEntries(['0/1', '0/2', '0/3', '1/1', '1/2', '1/3', '2/2', '2/3', '3/3'].map((k) => [k, k.startsWith('0') ? 0 : 1])) };
  const plan = makePlan({ parts: 2, bucket: 'M' });
  const lower = P.runCandidate('Franchement je sais pas\nOn verra demain', makeCtx({ plan, casing: { model, history: [true, true] } }));
  assert.equal(lower.reject, null);
  assert.ok(lower.lines.every((l) => /^\p{Ll}/u.test(l)), lower.lines.join('|'));
  const upper = P.runCandidate('franchement je sais pas\non verra demain', makeCtx({ plan, casing: { model, history: [false] } }));
  assert.ok(upper.lines.every((l) => /^\p{Lu}/u.test(l)), upper.lines.join('|'));
});

// ───────────────────────────── multi-message balance ─────────────────────────────

test('G8 B balancePlanForms multi: a persona below its share of several-message replies gets more 2-message plans, never above the claim\'s reserve', () => {
  const history = { n: 0, laugh: 0, emoji: 0 };
  const multi = { rate: 0.3, target: 0.4, partsRow: [0.7, 0.2, 0.08, 0.02] };
  const plan = /** @type {any} */ ({ ...makePlan({ parts: 1 }), laugh: false });
  const flat = Array.from({ length: 30 }, () => 1);
  let moved = 0;
  for (let i = 0; i < 200; i++) {
    const r = F.balancePlanForms(plan, { multi, replyParts: flat, history, rng: makeRng(`multi-${i}`) });
    if (r.plan.parts >= 2) {
      moved++;
      assert.equal(r.plan.parts, 2, 'plan.parts + 1 at most');
      assert.deepEqual(r.changed, ['multi']);
    }
  }
  assert.ok(moved > 100, `30 one-message replies under a 0.4 share: most plans move (${moved}/200)`);
  // above the share: a 2-message plan goes back to one message
  const many = Array.from({ length: 30 }, () => 2);
  let back = 0;
  for (let i = 0; i < 200; i++) if (F.balancePlanForms({ ...plan, parts: 2 }, { multi, replyParts: many, history, rng: makeRng(`back-${i}`) }).plan.parts === 1) back++;
  assert.ok(back > 100, String(back));
  // an emote alone or a GIF plan is left as it is; no history: the plan's own draw
  assert.equal(F.balancePlanForms({ ...plan, gifOk: true }, { multi, replyParts: flat, history, rng: makeRng('gif') }).changed.length, 0);
  assert.equal(F.balancePlanForms({ ...plan, emoteOnly: true }, { multi, replyParts: flat, history, rng: makeRng('emote') }).changed.length, 0);
  assert.equal(F.balancePlanForms(plan, { multi: null, replyParts: flat, history, rng: makeRng('none') }).changed.length, 0);
});

// ───────────────────────────── a laugh in front ─────────────────────────────

test('G8 B insertLaugh: with the session casing (startOk) a laugh the person puts in front goes in front; without it, at the end', () => {
  const at = { alone: 0, start: 1, end: 0 };
  assert.deepEqual(F.insertLaugh(['Grave il est fort'], 'ptdr', 1, at, 0.5, { startOk: true }), ['ptdr grave il est fort']);
  assert.deepEqual(F.insertLaugh(['Alex il est fort'], 'ptdr', 1, at, 0.5, { startOk: true, names: new Set(['alex']) }), ['ptdr Alex il est fort'], 'a name keeps its capital');
  assert.deepEqual(F.insertLaugh(['Grave il est fort'], 'ptdr', 1, at, 0.5), ['Grave il est fort ptdr']);
});

// ───────────────────────────── GIF reuse ─────────────────────────────

test('G8 B gifKeyOf / sameGif / gifRepeatRate: a GIF is known by its slug words, a clipped slug is the same GIF', () => {
  const bank = [{ url: 'https://tenor.com/view/chat-qui-danse-gif-123', slug: 'chat qui danse', tokens: ['chat', 'danse'], uses: 3, alive: true, checkedAt: '' }];
  assert.equal(G.gifKeyOf('[gif: Chat qui danse fort]'), 'chat qui danse fort');
  assert.equal(G.gifKeyOf('https://tenor.com/view/chat-qui-danse-gif-123', bank), 'chat qui danse');
  assert.equal(G.gifKeyOf('https://tenor.com/view/chien-qui-saute-gif-9'), 'chien qui saute');
  assert.equal(G.gifKeyOf('salut'), null);
  assert.ok(G.sameGif('chat qui danse fort', 'chat qui danse') && !G.sameGif('chat', 'chien'));
  // the person: 4 GIFs, one repeat
  assert.equal(G.gifRepeatRate([['[gif: chat]'], ['ok'], ['[gif: chien]'], ['[gif: chat]'], ['[gif: lapin]']]), 0.25);
  assert.equal(G.gifRepeatRate([['ok']]), null);
});

test('G8 B recentGifKeys / resolveGifs: a GIF already sent is excluded once the persona used its share of repeats; the next match is sent', () => {
  const gifs = [
    { url: 'https://tenor.com/view/chat-qui-danse-gif-1', slug: 'chat qui danse', tokens: ['chat', 'danse'], uses: 9, alive: true, checkedAt: '' },
    { url: 'https://tenor.com/view/chat-qui-dort-gif-2', slug: 'chat qui dort', tokens: ['chat', 'dort'], uses: 2, alive: true, checkedAt: '' },
  ];
  // G10: the rate rule reads the outputs older than the last GIF_NO_REPEAT_WINDOW (those are never sent again)
  const own = ['ok', '[gif: chat qui danse]', ...Array.from({ length: G.GIF_NO_REPEAT_WINDOW }, (_, i) => `phrase ${i}`)];
  assert.deepEqual(G.recentGifKeys(own, 0, gifs), ['chat qui danse'], 'a person who never repeats: no repeat allowed');
  assert.deepEqual(G.recentGifKeys(own, 0.9, gifs), [], 'the person\'s reuse rate allows a repeat');
  assert.deepEqual(G.recentGifKeys(own, null, gifs), [], 'no rate (no index): no cap');
  assert.deepEqual(G.recentGifKeys(['ok', '[gif: chat qui danse]', 'mdr'], 0.9, gifs), ['chat qui danse'], 'G10: within the last 40 outputs, never again');
  assert.deepEqual(G.resolveGifs(['[gif: chat]'], gifs), [gifs[0].url]);
  assert.deepEqual(G.resolveGifs(['[gif: chat]'], gifs, { exclude: ['chat qui danse'] }), [gifs[1].url]);
  assert.deepEqual(G.resolveGifs(['[gif: danse]'], gifs, { exclude: ['chat qui danse'] }), [], 'no other match: the slot goes');
});

test('G8 B pipeline: the GIF the persona already sent is not sent again beyond its real reuse rate', async () => {
  const { gifs } = fixtures();
  const first = gifs.gifs.find((g) => g.alive);
  assert.ok(first);
  const slot = `[gif: ${first.slug}]`;
  const plan = makePlan({ gifOk: true, bucket: 'XS' });
  const base = { plan, ownOutputs: ['ok', slot, 'mdr'], realRates: /** @type {any} */ ({ gifRepeat: 0, n: 1, emoteOnly: 0, gif: 0.1, byCtx: {}, short: new Map() }) };
  const r = await P.postProcess([slot], makeCtx(base));
  if (r.kind === 'speak') assert.ok(r.parts.every((p) => p.text !== first.url), 'not the same GIF');
  const free = await P.postProcess([slot], makeCtx({ ...base, realRates: /** @type {any} */ ({ ...base.realRates, gifRepeat: null }) }));
  assert.equal(free.kind, 'speak');
});

// ───────────────────────────── opener diversity ─────────────────────────────

test('G8 B firstWordOf / top3Share / openerTop3 / realTop3At', () => {
  assert.equal(T.firstWordOf("C'est ouf"), "c'est");
  assert.equal(T.firstWordOf('@Alex viens'), 'alex');
  assert.equal(T.firstWordOf('😂 ok'), null);
  assert.equal(T.firstWordOf('[gif: chat]'), null);
  assert.equal(T.top3Share(['a', 'a', 'b', 'c', 'd', 'e']), 4 / 6);
  const words = Array.from({ length: 80 }, (_, i) => `w${i % 20}`);
  const table = /** @type {Record<string, number>} */ (T.openerTop3(words));
  // G8 repair 1: measured at 10 and 15 messages too (a short window's share is higher: 20 distinct words in turn)
  assert.deepEqual(Object.keys(table), ['10', '15', '20', '30', '40']);
  assert.equal(table['10'], 0.3);
  assert.equal(table['15'], 0.2);
  assert.equal(table['20'], 0.15);
  assert.equal(T.openerTop3(words.slice(0, 10)), null, 'fewer messages than the largest window');
  assert.equal(T.realTop3At({ 20: 0.2, 30: 0.15, 40: 0.1 }, 25), 0.175);
  assert.equal(T.realTop3At({ 20: 0.2, 30: 0.15, 40: 0.1 }, 50), 0.1);
});

test('G8 B openerDiversity: an over-used first word is cut when it leaves cleanly, else rejected (kept on the last call); nothing below 20 messages', () => {
  const top3 = { 20: 0.25, 30: 0.2, 40: 0.18 };
  const filler = Array.from({ length: 21 }, (_, i) => `mot${i} truc`);
  const heavy = [...Array.from({ length: 8 }, () => 'bah ouais'), ...filler.slice(0, 12)];
  const cut = T.openerDiversity(['bah je sais pas trop'], { ownOutputs: heavy, top3 });
  assert.deepEqual([cut.reject, cut.cut, cut.lines], [false, 1, ['je sais pas trop']]);
  const stuck = Array.from({ length: 8 }, () => "c'est bon");
  const own = [...stuck, ...filler.slice(0, 12)];
  const rej = T.openerDiversity(["c'est nul"], { ownOutputs: own, top3 });
  assert.equal(rej.reject, true);
  assert.equal(rej.word, "c'est");
  const kept = T.openerDiversity(["c'est nul"], { ownOutputs: own, top3, lastCall: true });
  assert.deepEqual([kept.reject, kept.kept, kept.lines], [false, true, ["c'est nul"]]);
  assert.equal(T.openerDiversity(["c'est nul"], { ownOutputs: stuck, top3 }).reject, false, 'below 10 messages: no check');
  // G8 repair 1: a table without the 10 / 15 windows (measured before) keeps 20 as its minimum
  assert.equal(T.openerDiversity(["c'est nul"], { ownOutputs: [...stuck, ...filler.slice(0, 5)], top3 }).reject, false, '14 messages, smallest window 20');
  // … with them, the rule acts from 10 messages on, against the person's share at that N
  const small = { 10: 0.34, 15: 0.3, ...top3 };
  const early = [...Array.from({ length: 6 }, () => "c'est bon"), ...filler.slice(0, 5)];
  const r12 = T.openerDiversity(["c'est nul"], { ownOutputs: early, top3: small });
  assert.equal(r12.reject, true, 'top-3 share 9 of 12 messages (one word 7 times): 0.75 > 1.5 × 0.324');
  assert.ok(Math.abs(/** @type {number} */ (r12.real) - (0.34 + (2 / 5) * (0.3 - 0.34))) < 1e-9);
  assert.equal(T.openerDiversity(["c'est nul"], { ownOutputs: early.slice(0, 6), top3: small }).reject, false, '7 messages: below 10');
  assert.equal(T.openerDiversity(['grave nul'], { ownOutputs: own, top3 }).reject, false, 'its opener is not an over-used one');
  assert.equal(T.openerDiversity(["c'est nul"], { ownOutputs: own, top3: null }).reject, false, 'no measure: no rule');
});

test('G8 B pipeline: opener-div rejects with a cue naming the word; the regeneration keeps it', async () => {
  const top3 = { 20: 0.2, 30: 0.15, 40: 0.15 };
  const own = [...Array.from({ length: 8 }, (_, i) => `juste non ${i}`), ...Array.from({ length: 14 }, (_, i) => `mot${i} chose`)];
  const realRates = /** @type {any} */ ({ n: 1, emoteOnly: 0, gif: 0, byCtx: {}, short: new Map(), openerTop3: top3 });
  const ctx = makeCtx({ ownOutputs: own, realRates });
  const c = P.runCandidate('juste pas faux', ctx);
  assert.equal(c.reject, 'opener-div');
  const sel = P.selectCandidates([c], ctx);
  assert.equal(sel.kind, 'regenerate');
  if (sel.kind === 'regenerate') assert.match(sel.cueSuffix, /commence ta phrase autrement \(pas par « juste »\)/);
  const regen = P.runCandidate('juste pas faux', { ...ctx, isRegen: true });
  assert.equal(regen.reject, null);
  assert.ok(regen.flags.includes('opener-div-kept'));
  // a discourse opener is cut instead (no regeneration)
  const own2 = [...Array.from({ length: 8 }, (_, i) => `franchement non ${i}`), ...Array.from({ length: 14 }, (_, i) => `mot${i} chose`)];
  const cut = P.runCandidate('franchement je vois pas', makeCtx({ ownOutputs: own2, realRates }));
  assert.equal(cut.reject, null);
  assert.ok(cut.flags.includes('opener-div-cut'));
  assert.match(cut.lines[0], /^je vois pas/i);
});

// ───────────────────────────── tics added at the real rate ─────────────────────────────

/** @param {Partial<import('../../src/types').LexiconTic>} o @returns {import('../../src/types').LexiconTic} */
const tic = (o) => /** @type {any} */ ({ id: 'x', regex: 'x', ratePerMsg: 0.05, ...o });

test('G8 B insertableTics: formulas with a form to add only (the mined tics stay the model\'s), at the start for an opener, where the person puts a word', () => {
  const lexicon = /** @type {any} */ ({ personId: 'camille', terms: [], tics: [
    tic({ id: 'bah', regex: `(?<![${W}])bah(?![${W}])` }),
    tic({ id: 'prenom-ouverture', regex: `^\\s*(?:alex|sam)(?![${W}])`, mode: 'reject', kind: 'opener', insert: '{NAME}' }),
    tic({ id: 'hein', regex: `(?<![${W}])hein(?![${W}])`, mode: 'reject', kind: 'word', insert: 'hein' }),
    tic({ id: 'rire', regex: 'mdr', mode: 'remove', kind: 'laugh', insert: 'mdr' }),
    tic({ id: 'sans', regex: 'zz', mode: 'reject', kind: 'word' }),
  ] });
  const out = T.insertableTics(lexicon, ["c'est nul hein", 'ok hein', 'hein ?']);
  assert.deepEqual(out.map((t) => `${t.id}:${t.at}`), ['prenom-ouverture:start', 'hein:end']);
});

test('G8 B insertTic: the most overdue formula is added when the persona is below its real rate, never above its quota; at most one', () => {
  const tics = /** @type {import('../../src/post/tics').InsertTic[]} */ ([
    { id: 'prenom-ouverture', form: '{NAME}', at: 'start', rate: 0.2, regex: `^\\s*@?(?:alex|sam)(?![${W}])`, formula: true, when: null },
    { id: 'moi-je', form: 'moi', at: 'start', rate: 0.2, regex: `^\\s*moi\\s+je(?![${W}])`, formula: true, when: '^je(?![a-z])' },
    { id: 'hein', form: 'hein', at: 'end', rate: 0.2, regex: `(?<![${W}])hein(?![${W}])`, formula: true, when: null },
  ]);
  const own = Array.from({ length: 30 }, (_, i) => `phrase banale ${i}`);
  const r = T.insertTic(['T\'as vu le match'], { tics, ownOutputs: own, personaKey: 'camille', addressee: 'Alex', names: new Set(['alex']) });
  assert.ok(r.added === 'prenom-ouverture' || r.added === 'hein', String(r.added));
  if (r.added === 'prenom-ouverture') assert.deepEqual(r.lines, ["Alex t'as vu le match"]);
  else assert.deepEqual(r.lines, ['T\'as vu le match hein']);
  // the line must match `when`; "moi" goes before "je"
  const moi = T.insertTic(['Je pense pas'], { tics: [tics[1]], ownOutputs: own, personaKey: 'camille' });
  assert.deepEqual(moi, { lines: ['moi je pense pas'], added: 'moi-je' });
  assert.equal(T.insertTic(['On verra'], { tics: [tics[1]], ownOutputs: own, personaKey: 'camille' }).added, null);
  // already at its rate: nothing; no history: the quota allows nothing yet
  const used = own.map((l, i) => (i % 4 === 0 ? `Alex ${l}` : l));
  assert.equal(T.insertTic(['ok cool'], { tics: [tics[0]], ownOutputs: used, personaKey: 'camille', addressee: 'Sam' }).added, null);
  assert.equal(T.insertTic(['ok cool'], { tics: [tics[0]], ownOutputs: [], personaKey: 'camille', addressee: 'Sam' }).added, null);
  // {NAME} without an addressee, or with the name already there: nothing
  assert.equal(T.insertTic(['ok cool'], { tics: [tics[0]], ownOutputs: own, personaKey: 'camille', addressee: null }).added, null);
  assert.equal(T.insertTic(['ok Sam'], { tics: [tics[0]], ownOutputs: own, personaKey: 'camille', addressee: 'Sam' }).added, null);
  // the end: before the final punctuation and emojis
  assert.equal(T.withTic('c\'est nul ?', tics[2], {}), 'c\'est nul hein ?');
  assert.equal(T.withTic('c\'est nul 😂', tics[2], {}), 'c\'est nul hein 😂');
  // never in front of an interjection, a laugh or a mention
  assert.equal(T.withTic('bah ouais', tics[0], { addressee: 'Sam' }), null);
  assert.equal(T.withTic('mdr ouais', tics[0], { addressee: 'Sam' }), null);
  assert.equal(T.withTic('@Alex ouais', tics[0], { addressee: 'Sam' }), null);
});

test('G8 B pipeline: a tic added is flagged by its id (tic-add:<id>), never its text', () => {
  const insertTics = [{ id: 'prenom-ouverture', form: '{NAME}', at: 'start', rate: 0.5, regex: `^\\s*@?(?:alex|sam)(?![${W}])`, formula: true, when: null }];
  const realRates = /** @type {any} */ ({ n: 1, emoteOnly: 0, gif: 0, byCtx: {}, short: new Map(), insertTics });
  const own = Array.from({ length: 20 }, (_, i) => `phrase banale ${i}`);
  const c = P.runCandidate('tu viens ce soir', makeCtx({ ownOutputs: own, realRates, addressee: 'Alex' }));
  assert.equal(c.reject, null);
  assert.ok(c.flags.includes('tic-add:prenom-ouverture'), c.flags.join(','));
  assert.match(c.lines[0], /^Alex tu viens/i);
});

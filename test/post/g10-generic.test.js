'use strict';
/**
 * G10 fix A (generic, every persona; G9 REPORT §2 / §3): a GIF of the last 40 outputs is never sent again; the openers'
 * quota from the person's TRAIN distribution (step 05 `stats.openers`); a long continuation joined with the person's
 * separator, else cut; the noCommit last resort cuts the offending opener / formula instead of rejecting. Synthetic data
 * only (persona "exemple", fictional names).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../../src/post/pipeline');
const T = require('../../src/post/tics');
const F = require('../../src/post/forms');
const G = require('../../src/post/gifs');
const { repetitionCheck, forceCutFormulas, holdsNegation } = require('../../src/post/repetition');
const { makeCtx, makePlan, fixtures } = require('../fixtures/post');

/** @typedef {import('../../src/types').LexiconTic} LexiconTic */
const W = "A-Za-z0-9\\u00C0-\\u024F'\\u2019";
/** @param {LexiconTic[]} tics */
const lex = (tics) => ({ personId: 'exemple', terms: [], tics });
/** @param {object} o */
const rates = (o) => /** @type {any} */ ({ n: 10, emoteOnly: 0, gif: 0, byCtx: {}, short: new Map(), ...o });

// ───────────────────────────── 1. GIFs ─────────────────────────────

test('G10 GIFs: a GIF of the persona\'s last 40 outputs is never sent again, whatever the person\'s reuse rate', async () => {
  const gifs = [
    { url: 'https://tenor.com/view/chat-qui-danse-gif-1', slug: 'chat qui danse', tokens: ['chat', 'danse'], uses: 9, alive: true, checkedAt: '' },
    { url: 'https://tenor.com/view/chat-qui-dort-gif-2', slug: 'chat qui dort', tokens: ['chat', 'dort'], uses: 2, alive: true, checkedAt: '' },
  ];
  assert.equal(G.GIF_NO_REPEAT_WINDOW, 40);
  // sent as a URL (live, eval) or written as a slot: the same GIF
  const own = ['ok', gifs[0].url, 'mdr'];
  assert.deepEqual(G.recentGifKeys(own, 1, gifs), ['chat qui danse'], 'a person who always repeats: still not within 40');
  assert.deepEqual(G.recentGifKeys(own, null, gifs), ['chat qui danse'], 'no rate (no index): not within 40 either');
  // 40 outputs later, the person's rate decides again
  const later = [...own, ...Array.from({ length: 40 }, (_, i) => `phrase ${i}`)];
  assert.deepEqual(G.recentGifKeys(later, 1, gifs), []);
  // through the pipeline: the next match is sent, never the same GIF
  const ctx = makeCtx({ plan: makePlan({ gifOk: true, bucket: 'XS' }), gifs: { version: 1, personaId: 'exemple', gifs }, ownOutputs: own, realRates: rates({ gifRepeat: 1, gif: 0.1 }) });
  const r = await P.postProcess(['[gif: chat]'], ctx);
  assert.equal(r.kind, 'speak');
  assert.ok(r.kind === 'speak' && r.parts.every((p) => p.text !== gifs[0].url), 'not the same GIF');
  assert.ok(r.kind === 'speak' && r.parts.some((p) => p.text === gifs[1].url), 'the next match');
});

// ───────────────────────────── 2. openers ─────────────────────────────

test('G10 openerKeys: the first word and the first two words, folded, a long letter run written twice', () => {
  assert.deepEqual(T.openerKeys("C'est quoi ce truc"), { word: "c'est", bigram: "c'est quoi" });
  assert.deepEqual(T.openerKeys('Aaaaah ok je vois'), { word: 'aah', bigram: 'aah ok' });
  assert.deepEqual(T.openerKeys('Ah ok'), { word: 'ah', bigram: 'ah ok' });
  assert.deepEqual(T.openerKeys('Faut voir'), { word: 'faut', bigram: 'faut voir' });
  assert.deepEqual(T.openerKeys('bah, faut voir'), { word: 'bah', bigram: null }, 'a comma between: no two-word key');
  assert.deepEqual(T.openerKeys('😂 ok'), { word: null, bigram: null });
  assert.deepEqual(T.openerKeys('[gif: chat]'), { word: null, bigram: null });
  assert.deepEqual(T.openerKeys('Pourquoi'), { word: 'pourquoi', bigram: null });
});

test('G10 openerAllowance: twice the person\'s rate over the known history, one use tolerated (the A12.2 tolerant reading)', () => {
  assert.equal(T.openerAllowance(0.004, 75), 1, 'ceil(2 × 0.004 × 75) = 1');
  assert.equal(T.openerAllowance(0.004, 300), 3);
  assert.equal(T.openerAllowance(0.0001, 75), 1, 'one use per run, even for an opener the person almost never writes');
  assert.equal(T.openerAllowance(0, 500), 1);
});

/** A person's table: « faut » and « pourquoi » rare (0.4 %), « c'est » common with a rare « c'est quoi », « aah » alien. */
const TABLE = {
  words: { faut: 0.004, pourquoi: 0.004, "c'est": 0.05, mais: 0.03, ouais: 0.06, ah: 0.02, aah: 0.0001, clairement: 0.001, 'peut-etre': 0.002 },
  bigrams: { "c'est quoi": 0.002, 'il faut': 0.0003, "c'est pas": 0.01 },
};
const varied = Array.from({ length: 30 }, (_, i) => `mot${i} phrase banale`);

test('G10 openerQuota: a rare opener over twice the person\'s rate is cut when clean, else rejected — on the last call too', () => {
  // first use in the run: tolerated
  assert.deepEqual(T.openerQuota(['faut voir ce truc'], { ownOutputs: varied, table: TABLE }).reject, false);
  // a second one in 31 messages: ceil(2 × 0.004 × 32) = 1 → over; « faut » cannot go cleanly → rejected
  const once = [...varied, 'faut le faire'];
  const r = T.openerQuota(['faut voir ce truc'], { ownOutputs: once, table: TABLE });
  assert.deepEqual([r.reject, r.word], [true, 'faut']);
  assert.equal(T.openerQuota(['faut voir ce truc'], { ownOutputs: once, table: TABLE, lastCall: true }).reject, true, 'never kept: the last resort answers');
  // the two-word key under a common first word
  const cq = [...varied, "c'est quoi ça"];
  assert.deepEqual(T.openerQuota(["c'est quoi ce délire"], { ownOutputs: cq, table: TABLE }).word, "c'est quoi");
  assert.equal(T.openerQuota(["c'est pas grave"], { ownOutputs: cq, table: TABLE }).reject, false, 'a common two-word key: no rule');
  // an opener the person almost never writes: once per run; an interjection goes cleanly
  assert.equal(T.openerQuota(['Aaaah ok je vois le truc'], { ownOutputs: varied, table: TABLE }).cut, 0);
  const aah = T.openerQuota(['Aaaah ok je vois le truc'], { ownOutputs: [...varied, 'aaah bon'], table: TABLE });
  assert.deepEqual([aah.reject, aah.cut, aah.lines], [false, 1, ['Ok je vois le truc']]);
  // a name in front is the person spoken to: no rule
  const named = [...varied, 'alex tu viens'];
  const tableWithName = { ...TABLE, words: { ...TABLE.words, alex: 0.0001 } };
  assert.equal(T.openerQuota(['alex tu viens ou quoi'], { ownOutputs: named, table: tableWithName }).reject, true);
  assert.equal(T.openerQuota(['alex tu viens ou quoi'], { ownOutputs: named, table: tableWithName, names: new Set(['alex']) }).reject, false);
  assert.equal(T.openerQuota(['alex tu viens ou quoi'], { ownOutputs: named, table: tableWithName, isName: (w) => w === 'alex' }).reject, false);
  // a common first word: the G9 rule (cut when clean, else kept)
  const mais = Array.from({ length: 30 }, (_, i) => (i % 3 === 0 ? `mais phrase ${i}` : `ouais phrase ${i}`));
  const m = T.openerQuota(['mais je sais pas trop'], { ownOutputs: mais, table: TABLE });
  assert.deepEqual([m.reject, m.cut, m.lines], [false, 1, ['je sais pas trop']]);
  // an opener the table does not track (a content word): no rule
  assert.equal(T.openerQuota(['tabouret rouge partout'], { ownOutputs: [...varied, 'tabouret bleu'], table: TABLE }).reject, false);
  // the noCommit last resort cuts it instead (never a negation, ≥ 2 words left; G10 review: the line left opens on a
  // subject, else the words stood apart)
  const twice = [...varied, 'clairement le meilleur'];
  const f = T.openerQuota(['clairement c’est trop loin ce soir'], { ownOutputs: twice, table: TABLE, lastCall: true, force: true });
  assert.deepEqual([f.reject, f.forced, f.lines], [false, 1, ['c’est trop loin ce soir']]);
  assert.equal(T.openerQuota(['faut voir ce truc'], { ownOutputs: once, table: TABLE, lastCall: true, force: true }).reject, true,
    'G10 review: an infinitive left alone (« voir ce truc ») is no answer');
  assert.equal(T.forceOpenerCut('non faut pas', 1), null, 'a negation never goes');
  assert.equal(T.forceOpenerCut('Clairement tu dis ça', 1), 'Tu dis ça');
  assert.equal(T.forceOpenerCut('Clairement, trop loin', 1), 'Trop loin', 'words that stood apart go');
  assert.equal(T.forceOpenerCut('Pourquoi tu dis ça', 1), null, 'G10 review: a question word never goes');
});

test('G10 openers in the pipeline: `opener-rare` asks a SHORT reaction, the cue names the opener; the table replaces the G9 shares', () => {
  const once = [...varied, 'faut le faire'];
  const ctx = makeCtx({ lexicon: lex([]), ownOutputs: once, realRates: rates({ openers: TABLE, firstWords: { faut: 0.5 } }) });
  const c = P.runCandidate('faut voir ce truc', ctx);
  assert.equal(c.reject, 'opener-rare');
  assert.equal(P.regenKeepsPlan([c]), false, 'a short reaction (not the claim\'s plan)');
  const sel = /** @type {any} */ (P.selectCandidates([c], ctx));
  assert.match(sel.cueSuffix, /Réagis plutôt en quelques mots/);
  assert.match(sel.cueSuffix, /commence ta phrase autrement \(pas par « faut » ?\)/);
  // the noCommit last resort's pass (forceCut) cuts it (G10 review: when the line left opens on a subject)
  const ctx2 = makeCtx({ lexicon: lex([]), ownOutputs: [...varied, 'clairement le meilleur'], realRates: rates({ openers: TABLE }) });
  const forced = P.runCandidate('clairement je passe pas ce soir', { ...ctx2, isRegen: true, forceCut: true });
  assert.deepEqual([forced.reject, forced.flags.includes('opener-forced')], [null, true]);
  assert.equal(P.runCandidate('faut voir ce truc', { ...ctx, isRegen: true, forceCut: true }).reject, 'opener-rare');
  // without the table (older stats): the G9 first-word quota, unchanged
  const g9 = P.runCandidate('faut voir ce truc', makeCtx({ lexicon: lex([]), ownOutputs: once, realRates: rates({ firstWords: { faut: 0.5 } }) }));
  assert.equal(g9.reject, null);
});

test('G10 rareOpenersAtQuota: the hint names the rare openers the persona wrote, at quota', () => {
  const own = [...varied, 'faut le faire', "c'est quoi ça"];
  assert.deepEqual(T.rareOpenersAtQuota(own, TABLE).sort(), ["c'est quoi", 'faut']);
  assert.deepEqual(T.rareOpenersAtQuota(varied, TABLE), [], 'nothing written: nothing named');
  assert.deepEqual(T.rareOpenersAtQuota(own, null), []);
});

test('G10 step 05: the opener keys and the inner separators of a message (lib/style.js), the opener table (lib/stats.js)', () => {
  const { messageStyle } = require('../../scripts/pipeline/lib/style');
  const { PersonAcc, finalizeStats, openerShares } = require('../../scripts/pipeline/lib/stats');
  const s = messageStyle("C'est quoi ce délire. Je comprends rien du tout");
  assert.deepEqual(s.opener, { word: "c'est", bigram: "c'est quoi" });
  assert.deepEqual(s.join, { period: true, comma: false, upper: true });
  assert.equal(messageStyle('ouais grave').join, null, 'too short to hold two sentences');
  assert.deepEqual(messageStyle('bah ouais, on y va ce soir avec eux').join, { period: false, comma: true, upper: null });
  // the server keeps its vocabulary; a person gets every key of it (a 0 is information) and their own, shrunk
  const server = new PersonAcc();
  const person = new PersonAcc();
  const m = { ts: 0, how: 0, week: 0, media: [], mention: false, edited: false, question: false, recent: true };
  for (let i = 0; i < 1000; i++) server.addMessage(messageStyle(i % 10 === 0 ? 'faut voir ça' : `ouais phrase ${i % 7}`), { ...m, w: 1 });
  for (let i = 0; i < 200; i++) person.addMessage(messageStyle(i % 2 === 0 ? 'ouais grave' : 'mais non'), { ...m, w: 1 });
  const srv = /** @type {any} */ (openerShares(server, null));
  assert.equal(srv.words.faut, 0.1);
  assert.equal(srv.words.ouais, 0.9);
  const own = /** @type {any} */ (openerShares(person, /** @type {any} */ ({ openers: srv })));
  assert.ok(own.words.faut > 0 && own.words.faut < 0.03, String(own.words.faut));
  assert.equal(own.words.mais, 0.4, '(100 + 50 × 0) / (200 + 50): the person\'s own key, shrunk');
  // finalizeStats writes them, with the join rates
  const st = /** @type {any} */ (finalizeStats(person, null, { personId: 'camille', inputHash: 'x', window: { from: '', to: '', halfLifeDays: null }, weekWeight: () => 1, serverOnline: null, serverOpener: null, serverBucket: null }));
  assert.ok(st.openers && st.openers.words.ouais > 0);
  assert.deepEqual(Object.keys(st.joins).sort(), ['comma', 'period', 'upper']);
  const { PersonStatsSchema } = require('../../src/data/schemas');
  assert.ok(PersonStatsSchema.safeParse({ ...fixtures().stats, openers: st.openers, joins: st.joins }).success);
});

// ───────────────────────────── 3. continuations ─────────────────────────────

test('G10 continuations: joined with the person\'s separator, never glued; without one the long continuation is cut', () => {
  const long = 'tu te rends compte que la carte graphique coûte plus cher que ta voiture';
  assert.deepEqual(F.joinSepOf({ period: 0.19, comma: 0.17, upper: 0.99 }), { mark: '.', upper: true });
  assert.deepEqual(F.joinSepOf({ period: 0.01, comma: 0.2, upper: 0.8 }), { mark: ',', upper: true });
  assert.deepEqual(F.joinSepOf({ period: 0.002, comma: 0.008, upper: 0.8 }), { mark: null, upper: true });
  assert.equal(F.joinSepOf(null), null);
  // a period, the person's case after it
  assert.equal(F.joinWithSep('quand t’achètes un pc', 'Tu te rends compte', { mark: '.', upper: true }), 'quand t’achètes un pc. Tu te rends compte');
  assert.equal(F.joinWithSep('quand t’achètes un pc', 'Tu te rends compte', { mark: '.', upper: false }), 'quand t’achètes un pc. tu te rends compte');
  // a comma: a lowercase after it (a name keeps its capital)
  assert.equal(F.joinWithSep('quand t’achètes un pc', 'Tu te rends compte', { mark: ',', upper: true }), 'quand t’achètes un pc, tu te rends compte');
  assert.equal(F.joinWithSep('ok', 'Alex a raison', { mark: ',', upper: true }, new Set(['alex'])), 'ok, Alex a raison');
  // the first message already ends on a separator: a space (no second mark)
  assert.equal(F.joinWithSep('c’est ouf !', 'Tu te rends compte', null), 'c’est ouf ! Tu te rends compte');
  assert.equal(F.joinWithSep('trop bien 😂', 'Tu te rends compte', null), 'trop bien 😂 tu te rends compte');
  assert.equal(F.joinWithSep('trop bien mdr', 'Tu te rends compte', null), 'trop bien mdr tu te rends compte');
  // no separator at all: never glued
  assert.equal(F.joinWithSep('quand t’achètes un pc', 'tu te rends compte', null), null);
  assert.equal(F.joinWithSep('quand t’achètes un pc', 'tu te rends compte', { mark: null, upper: true }), null);
  // the person without a separator: the continuation is cut; kept as its own message when nothing else would be left
  assert.deepEqual(F.joinLongContinuations(['quand t’achètes un pc', long], 8, null), { lines: ['quand t’achètes un pc'], joined: 0, cut: 1, kept: 0 });
  assert.deepEqual(F.joinLongContinuations(['ah', long], 8, null), { lines: ['ah', long], joined: 0, cut: 0, kept: 1 });
  assert.equal(F.continuationsFit(['ah', long], 8), false);
  assert.equal(F.continuationsFit(['ah', 'ok cool'], 8), true);
  // in the pipeline: `cont-cut` without the person's separator, `cont-join` with it
  const base = { lexicon: lex([]), ownOutputs: [], plan: makePlan({ bucket: 'M', parts: 2 }) };
  const cut = P.runCandidate(`quand t’achètes un pc\n${long}`, makeCtx({ ...base, realRates: rates({ contMax: 6, joinSep: { mark: null, upper: true } }) }));
  assert.ok(cut.flags.includes('cont-cut') && !cut.flags.includes('cont-join'), cut.flags.join(','));
  const joined = P.runCandidate(`quand t’achètes un pc\n${long}`, makeCtx({ ...base, realRates: rates({ contMax: 6, joinSep: { mark: '.', upper: true } }) }));
  assert.ok(joined.flags.includes('cont-join'), joined.flags.join(','));
  assert.ok(joined.lines.some((l) => /pc\. /i.test(l)), JSON.stringify(joined.lines.map((l) => l.length)));
});

// ───────────────────────────── 4. noCommit forced cut ─────────────────────────────

/** @type {LexiconTic} */
const PARCE = { id: 'parce-que-ouverture', kind: 'opener', mode: 'reject', ratePerMsg: 0.0005, regex: `^\\s*(?:parce\\s+que|parce\\s+qu['’ ]?)(?![${W}])` };
/** @type {LexiconTic} */
const TRAIN = { id: 'en-train-de', kind: 'formula', mode: 'reject', ratePerMsg: 0.0005, regex: `(?<![${W}])en\\s+train\\s+d(?:e|['’])` };

test('G10 forceCutFormulas: an opener formula cut with its tail, an inner formula\'s clause (else the match), never a negation', () => {
  const ctx = { lexicon: lex([PARCE, TRAIN]) };
  assert.deepEqual(forceCutFormulas(['Parce que c’est trop loin ce soir'], ['parce-que-ouverture'], ctx), ['C’est trop loin ce soir']);
  assert.deepEqual(forceCutFormulas(['je peux pas, je suis en train de bosser'], ['en-train-de'], ctx), ['je peux pas']);
  // G10 review: an inner formula goes with its whole clause, never alone (« je suis bosser là » is a broken line)
  assert.equal(forceCutFormulas(['je suis en train de bosser là'], ['en-train-de'], ctx), null);
  assert.equal(forceCutFormulas(['non je suis pas en train de bosser'], ['en-train-de'], ctx), null);
  assert.equal(holdsNegation('nan'), true);
  assert.equal(holdsNegation('n’importe'), true, 'conservative: an elided n\' counts');
  assert.equal(holdsNegation('parce que'), false);
  // nothing cut: null; too little left: null
  assert.equal(forceCutFormulas(['ça marche'], ['parce-que-ouverture'], ctx), null);
  assert.equal(forceCutFormulas(['parce que oui'], ['parce-que-ouverture'], ctx), null);
  // step 5 with forceCut only: otherwise rejected as before
  assert.equal(repetitionCheck(['Parce que c’est trop loin'], { lexicon: lex([PARCE]), ownOutputs: [] }).reject, 'tic-quota');
  const f = repetitionCheck(['Parce que c’est trop loin'], { lexicon: lex([PARCE]), ownOutputs: [], forceCut: true });
  assert.deepEqual([f.reject, f.lines, f.formulaForced], [undefined, ['C’est trop loin'], ['parce-que-ouverture']]);
  const c = P.runCandidate('Parce que c’est trop loin', makeCtx({ lexicon: lex([PARCE]), ownOutputs: [], isRegen: true, forceCut: true }));
  assert.ok(c.reject === null && c.flags.includes('formula-forced:parce-que-ouverture'), c.flags.join(','));
});

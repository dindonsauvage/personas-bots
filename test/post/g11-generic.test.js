'use strict';
/**
 * G11 fix A (generic, every persona; G10 REPORT §3 / §4): the noCommit last resort draws only the person's short reactions
 * that commit nobody, and a real short reply is exempt from the opener rules and the tic / formula quotas (within the A12.2
 * gate); the multi-message catch-up (a persona behind the person's TRAIN share keeps the model's messages and splits a line
 * before a clause opening on its subject); the final mark drawn at the person's TRAIN shares; an emote alone the plan drew.
 * Synthetic data only (persona "exemple", fictional names).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../../src/post/pipeline');
const F = require('../../src/post/forms');
const S = require('../../src/post/shape');
const E = require('../../src/post/endmarks');
const EA = require('../../src/post/emotealone');
const FB = require('../../src/post/fallback');
const { repetitionCheck, realShortAllowance, formulaAllowance } = require('../../src/post/repetition');
const { makeRng } = require('../../src/core/rng');
const { makeCtx, makePlan } = require('../fixtures/post');

/** @typedef {import('../../src/types').LexiconTic} LexiconTic */
const W = "A-Za-z0-9\\u00C0-\\u024F'\\u2019";
/** @param {LexiconTic[]} tics */
const lex = (tics) => ({ personId: 'exemple', terms: [], tics });
/** @param {object} o */
const rates = (o) => /** @type {any} */ ({ n: 10, emoteOnly: 0, gif: 0, byCtx: {}, short: new Map(), ...o });
/** @param {number} n @param {string} [tag] */
const varied = (n, tag = 'mot') => Array.from({ length: n }, (_, i) => `${tag}${i} phrase banale numéro ${i}`);

// ───────────────────────────── 1. the noCommit last resort ─────────────────────────────

test('G11 commitFree: a laugh, an interjection, « jsp », « on verra » commit nobody; a yes, a no, an availability, « tkt » do', () => {
  for (const t of ['mdr', 'Ptdrrr', 'ah', 'Ahhh', 'euh', 'wtf', 'jsp', 'je sais pas', 'Jsais pas', 'on verra', 'ah bon ?', 'oula', 'pfff', 'Bordel', 'quoi ?', 'mdr 😂', 'hmm ok?'.replace(' ok', '')]) {
    assert.equal(FB.commitFree(t), true, t);
  }
  for (const t of ['ouais', 'oui', 'ok', 'grave', 'vas-y', 'go', 'chaud', 'nan', 'non', 'jpeux pas', "j'arrive", 'tkt', 'dispo', 'ça marche', 'ah ouais', 'mdr ok', '👍', '', 'c chaud']) {
    assert.equal(FB.commitFree(t), false, t);
  }
});

test('G11 drawShortForms with a filter: only the forms it accepts; a thin person reaches down to the forms written twice, never once', () => {
  const table = {
    total: 30,
    byCtx: {},
    forms: [
      { key: 'ouais', text: 'ouais', w: 10, n: 10, ctx: {} },
      { key: 'mdr', text: 'mdr', w: 8, n: 8, ctx: {} },
      { key: 'euh', text: 'euh', w: 3, n: 3, ctx: {} },
      { key: 'jsp', text: 'jsp', w: 2, n: 2, ctx: {} },
      { key: 'ah bon', text: 'ah bon', w: 1, n: 1, ctx: {} },
    ],
  };
  const u = () => 0.5;
  // no filter: the habitual forms only (n ≥ 5), as G9
  assert.deepEqual(new Set(FB.drawShortForms(table, 'statement', u)), new Set(['ouais', 'mdr']));
  // filter: « ouais » never; « mdr » the only habitual one → the forms written at least twice join it, never « ah bon » (once)
  const f = FB.drawShortForms(table, 'statement', u, FB.SHORT_TRIES, FB.commitFree);
  assert.deepEqual(new Set(f), new Set(['mdr', 'euh', 'jsp']));
  assert.ok(!f.includes('ouais') && !f.includes('ah bon'));
  // nothing passes: none
  assert.deepEqual(FB.drawShortForms({ ...table, forms: [table.forms[0]] }, 'statement', u, FB.SHORT_TRIES, FB.commitFree), []);
});

test('G11 realShort: a real short reply is held to the A12.2 strict reading, not to the formula quota; no mined-tic quota', () => {
  /** @type {LexiconTic} */
  const JSP = { id: 'jsp', kind: 'word', mode: 'reject', ratePerMsg: 0.03, regex: `(?<![${W}])jsp(?![${W}])` };
  // 30 own outputs with 1 « jsp »: the quota allows round(0.03 × 31) = 1 → a second one is over; the gate floor(2 × 0.03 × 31) = 1
  const own1 = [...varied(29), 'jsp'];
  assert.equal(formulaAllowance(0.03, 31), 1);
  assert.equal(realShortAllowance(0.03, 31), 1);
  const shortOk = rates({ short: new Map([['jsp', 0.2]]) });
  assert.equal(repetitionCheck(['jsp'], { ownOutputs: own1, lexicon: lex([JSP]), realRates: shortOk }).reject, 'tic-quota');
  assert.equal(repetitionCheck(['jsp'], { ownOutputs: own1, lexicon: lex([JSP]), realRates: shortOk, realShort: true }).reject, 'tic-quota', 'over the gate too: still rejected');
  // 60 outputs, 2 « jsp »: the quota round(0.03 × 61) = 2 is used up, the gate floor(2 × 0.03 × 61) = 3 allows a third
  const own2 = [...varied(58), 'jsp', 'ah jsp'];
  assert.equal(repetitionCheck(['jsp'], { ownOutputs: own2, lexicon: lex([JSP]), realRates: shortOk }).reject, 'tic-quota', 'the quota: 3 uses > 2');
  assert.equal(repetitionCheck(['jsp'], { ownOutputs: own2, lexicon: lex([JSP]), realRates: shortOk, realShort: true }).reject, undefined, 'within the gate: passes');
  // a mined tic (no mode) over its 40-message window: removed from a reply, never from a real short reply
  /** @type {LexiconTic} */
  const MDR = { id: 'mdr', ratePerMsg: 0.01, regex: `(?<![${W}])mdr(?![${W}])` };
  const own3 = ['mdr', 'mdr ok', ...varied(10)];
  const mdrOk = rates({ short: new Map([['mdr', 0.2]]) });
  assert.equal(repetitionCheck(['mdr'], { ownOutputs: own3, lexicon: lex([MDR]), realRates: mdrOk }).reject, 'tic-only');
  assert.equal(repetitionCheck(['mdr'], { ownOutputs: own3, lexicon: lex([MDR]), realRates: mdrOk, realShort: true }).reject, undefined);
});

test('G11 realShort in the pipeline: a short reply the rare-opener rule would reject passes; the floor still refuses', async () => {
  const table = { words: { wesh: 0.0005, ouais: 0.05 }, bigrams: {} };
  const own = [...varied(30), 'wesh la mif'];
  const plan = makePlan({ bucket: 'XS', parts: 1 });
  const base = { plan, ownOutputs: own, realRates: rates({ openers: table }), isRegen: true, lengthBucket: /** @type {const} */ ('XS') };
  const no = await P.postProcess(['wesh'], makeCtx(base));
  assert.equal(no.kind, 'silence', 'a rare opener over its allowance: no survivor on the last call');
  assert.equal(no.meta.candidates[0].reject, 'opener-rare');
  const yes = await P.postProcess(['wesh'], makeCtx({ ...base, realShort: true }));
  assert.equal(yes.kind, 'speak');
  const floored = await P.postProcess(['wesh'], makeCtx({ ...base, realShort: true, checkLocal: () => ({ ok: false, category: 'pii' }) }));
  assert.equal(floored.kind, 'silence', 'the floor holds');
  assert.equal(floored.meta.candidates[0].reject, 'safety:pii');
});

// ───────────────────────────── 2. multi-message catch-up ─────────────────────────────

test('G11 multiBehind: a whole reply behind the person\'s share of replies of several messages', () => {
  assert.equal(F.multiBehind([1, 1, 1], 0.4), true, '3 replies, 0 multi, 1.2 due');
  assert.equal(F.multiBehind([1, 1], 0.4), false, '0.8 due: not a whole one');
  assert.equal(F.multiBehind([2, 1, 1], 0.4), false, '1 of 1.2');
  assert.equal(F.multiBehind([1, 1, 1, 1, 1], 0.4), true);
  assert.equal(F.multiBehind([], 0.4), false);
  assert.equal(F.multiBehind([1, 1, 1], null), false);
  assert.equal(F.multiBehind(null, 0.4), false);
});

test('G11 catch-up in the pipeline: behind, a plan of one message keeps the model\'s two; on target, they are joined (G7)', async () => {
  // one answer of the model in two lines (a raw choice: the lines separated by a newline)
  const two = ['le film était vraiment bien\non en reparle demain'];
  const plan = makePlan({ bucket: 'S', parts: 1 });
  const behind = makeCtx({ plan, maxParts: 2, ownReplyParts: [1, 1, 1, 1, 1], ownOutputs: varied(5), realRates: rates({ multi: 0.4 }) });
  const r = await P.postProcess(two, behind);
  assert.equal(r.kind, 'speak');
  assert.equal(r.kind === 'speak' && r.parts.length, 2);
  assert.ok(r.meta.candidates[0].flags.includes('multi-catchup'));
  const onTarget = makeCtx({ plan, maxParts: 2, ownReplyParts: [2, 1, 2, 1, 1], ownOutputs: varied(7), realRates: rates({ multi: 0.4 }) });
  const j = await P.postProcess(two, onTarget);
  assert.equal(j.kind === 'speak' && j.parts.length, 1, 'joined as before');
  assert.ok(!j.meta.candidates[0].flags.includes('multi-catchup'));
  // behind, one line of S or more is split at a natural boundary even under a plan of one message
  const split = await P.postProcess(['tu as raison c’est trop long'], behind);
  assert.equal(split.kind === 'speak' && split.parts.length, 2);
  // an XS plan behind keeps the model's two messages but never splits one line
  const xs = makeCtx({ plan: makePlan({ bucket: 'XS', parts: 1 }), maxParts: 2, ownReplyParts: [1, 1, 1, 1, 1], ownOutputs: varied(5), realRates: rates({ multi: 0.4 }) });
  // (« ouais » / « c’est clair » is a split fillParts would make: the opening interjection)
  const one = await P.postProcess(['ouais c’est clair'], xs);
  assert.equal(one.kind === 'speak' && one.parts.length, 1);
  const xsTwo = await P.postProcess(['ouais\nc’est clair'], xs);
  assert.equal(xsTwo.kind === 'speak' && xsTwo.parts.length, 2, 'the model\'s own two messages kept');
  // a real short reply (the last resort) is never split nor kept in two
  const rs = await P.postProcess(two, { ...behind, realShort: true });
  assert.equal(rs.kind === 'speak' && rs.parts.length, 1);
});

test('G11 subjectCuts: before a clause opening on its subject in an unpunctuated line; never after a word that asks for it', () => {
  assert.deepEqual(S.subjectCuts('tu as raison c’est trop long'), [['tu as raison', 'c’est trop long']]);
  assert.deepEqual(S.subjectCuts('Pluie ou pas pluie on y va'), [['Pluie ou pas pluie', 'on y va']]);
  assert.deepEqual(S.subjectCuts('t’as cru j’allais courir sous la pluie')[0], ['t’as cru', 'j’allais courir sous la pluie']);
  assert.deepEqual(S.subjectCuts('il a dit que c’est nul'), [], 'after « que »');
  assert.deepEqual(S.subjectCuts('je pense on devrait y aller'), [], 'a verb of thinking asks for its clause');
  assert.deepEqual(S.subjectCuts('si tu veux je passe'), [], 'a subordinate first piece');
  assert.deepEqual(S.subjectCuts('le film d’ailleurs c’est elle qui l’a choisi'), [], 'a connector asks for what follows');
  assert.deepEqual(S.subjectCuts('il est parti hier soir'), [], 'no subject inside (« il » first)');
  assert.deepEqual(S.subjectCuts('ça va'), []);
  // fillParts takes it only with `subjects`, after the G8 / G9 cuts
  assert.deepEqual(S.fillParts(['tu as raison c’est trop long'], 2).split, 0);
  assert.deepEqual(S.fillParts(['tu as raison c’est trop long'], 2, { subjects: true }).lines, ['tu as raison', 'c’est trop long']);
});

// ───────────────────────────── 3. final marks ─────────────────────────────

/** A punctuating person: 30 periods, 15 « ! » (written « ! »), 10 « ... », 5 none (and questions, laughs left out). */
const PUNCT_LINES = [
  ...Array.from({ length: 30 }, (_, i) => `Je suis passé au marché numéro ${i}.`),
  ...Array.from({ length: 15 }, (_, i) => `C’est trop bien ${i} !`),
  ...Array.from({ length: 10 }, (_, i) => `Bon on verra ${i}...`),
  ...Array.from({ length: 5 }, (_, i) => `Pas vraiment ${i}`),
  ...Array.from({ length: 8 }, (_, i) => `Tu viens ${i} ?`),
  'Trop drôle mdr', 'https://exemple.test/x',
];

test('G11 markSlot / finalMarkTable: the final mark of a message, emojis kept after it; questions, laughs and links left out', () => {
  assert.deepEqual(E.markSlot('ok super !'), { core: 'ok super', mark: 'excl', form: ' !', tail: '' });
  assert.deepEqual(E.markSlot('ok super... 😂'), { core: 'ok super', mark: 'ellipsis', form: '...', tail: ' 😂' });
  assert.deepEqual(E.markSlot('ok super.'), { core: 'ok super', mark: 'period', form: '.', tail: '' });
  assert.deepEqual(E.markSlot('ok super'), { core: 'ok super', mark: 'none', form: '', tail: '' });
  for (const l of ['tu viens ?', 'trop drôle mdr', 'https://exemple.test/x', '😂', '[gif: chat]', 'regarde :', 'ok :)']) assert.equal(E.markSlot(l), null, l);
  const t = /** @type {NonNullable<ReturnType<typeof E.finalMarkTable>>} */ (E.finalMarkTable(PUNCT_LINES));
  assert.equal(t.n, 60);
  assert.deepEqual(t.shares, { period: 0.5, excl: 0.25, ellipsis: 0.1667, none: 0.0833 });
  assert.deepEqual(t.forms, { period: { '.': 1 }, excl: { ' !': 1 }, ellipsis: { '...': 1 } });
  assert.equal(E.finalMarkTable(PUNCT_LINES.slice(0, 20)), null, 'fewer than 50 messages: no table');
});

test('G11 applyFinalMarks: each message drawn at the person\'s shares, balanced over the persona\'s own last messages', () => {
  const table = /** @type {NonNullable<ReturnType<typeof E.finalMarkTable>>} */ (E.finalMarkTable(PUNCT_LINES));
  /** @type {string[]} */
  const own = [];
  const counts = { period: 0, excl: 0, ellipsis: 0, none: 0 };
  for (let i = 0; i < 240; i++) {
    const r = E.applyFinalMarks([`une phrase de test ${i}`], table, makeRng(`fm-${i}`), { ownOutputs: own });
    own.push(r.lines[0]);
    const s = /** @type {NonNullable<ReturnType<typeof E.markSlot>>} */ (E.markSlot(r.lines[0]));
    counts[s.mark]++;
  }
  // held near the due counts (120, 60, 40, 20): independent draws would stray by their binomial spread (± 8 for the periods)
  assert.ok(Math.abs(counts.period - 120) <= 4 && Math.abs(counts.excl - 60) <= 4 && Math.abs(counts.ellipsis - 40) <= 4 && Math.abs(counts.none - 20) <= 4, JSON.stringify(counts));
  // the emojis after the mark, a question untouched, the change an `accept` refuses left out
  const r = E.applyFinalMarks(['tu viens ?', 'trop bien 😂'], { n: 60, shares: { period: 0, excl: 1, ellipsis: 0, none: 0 }, forms: { period: {}, excl: { ' !': 1 }, ellipsis: {} } }, makeRng('x'));
  assert.deepEqual(r.lines, ['tu viens ?', 'trop bien ! 😂']);
  const refused = E.applyFinalMarks(['trop bien'], { n: 60, shares: { period: 1, excl: 0, ellipsis: 0, none: 0 }, forms: { period: { '.': 1 }, excl: {}, ellipsis: {} } }, makeRng('x'), { accept: () => false });
  assert.deepEqual(refused, { lines: ['trop bien'], changed: 0 });
  assert.deepEqual(E.applyFinalMarks(['trop bien.'], null, makeRng('x')).lines, ['trop bien.'], 'no table: as written');
});

test('G11 final marks in the pipeline: the person\'s « ! » and « ... » reach the reply; a person without marks keeps none', async () => {
  const table = E.finalMarkTable(PUNCT_LINES);
  /** @type {Record<string, number>} */
  const seen = {};
  for (let i = 0; i < 40; i++) {
    const r = await P.postProcess([`je regarde le match ce soir ${i}`], makeCtx({ rng: makeRng(`pfm-${i}`), realRates: rates({ finalMarks: table }) }));
    assert.equal(r.kind, 'speak');
    const s = E.markSlot(r.kind === 'speak' ? r.parts[0].text : '');
    if (s) seen[s.mark] = (seen[s.mark] ?? 0) + 1;
  }
  assert.ok((seen.excl ?? 0) >= 5 && (seen.ellipsis ?? 0) >= 3 && (seen.period ?? 0) >= 12, JSON.stringify(seen));
  const bare = E.finalMarkTable([...Array.from({ length: 60 }, (_, i) => `pas de point ${i}`)]);
  const b = await P.postProcess(['Je regarde le match ce soir.'], makeCtx({ realRates: rates({ finalMarks: bare }) }));
  assert.ok(b.kind === 'speak' && !/[.!…]$/.test(b.parts[0].text));
});

// ───────────────────────────── 4. emote alone ─────────────────────────────

test('G11 emoteAloneForms / forcedEmote: the person\'s emote-alone replies; the model\'s own emote first, else a draw; never unsendable', () => {
  const replies = [
    ...Array.from({ length: 6 }, (_, i) => ({ lines: [':exemple:'], ts: 1000 + i })),
    ...Array.from({ length: 3 }, (_, i) => ({ lines: ['😂😂'], ts: 2000 + i })),
    { lines: [':rare:'], ts: 3000 },
    { lines: ['ok :exemple:'], ts: 3001 },
    { lines: [':exemple:', 'mdr'], ts: 3002 },
  ];
  const forms = EA.emoteAloneForms(replies);
  // G11 review: as the person wrote it (no space between the two emotes)
  assert.deepEqual(forms.map((f) => f.text), [':exemple:', '😂😂'], 'written ≥ 2 times, one message, no word');
  const guild = { has: (/** @type {string} */ n) => n === 'exemple' };
  assert.equal(EA.forcedEmote(['trop drôle 😂'], forms, { guildEmojis: guild, u: 0.9 }), '😂', 'the model\'s own emote the person sends alone');
  assert.equal(EA.forcedEmote(['trop drôle'], forms, { guildEmojis: guild, u: 0.1 }), ':exemple:');
  assert.equal(EA.forcedEmote(['trop drôle'], forms, { guildEmojis: null, u: 0.1 }), '😂😂', 'no guild cache: unicode only');
  assert.equal(EA.forcedEmote(['trop drôle'], [], { guildEmojis: guild, u: 0.1 }), null);
});

test('G11 emote alone in the pipeline: a plan that drew one gets it; never under noCommit; text when the person has none', async () => {
  const forms = [{ text: '😂', keys: ['😂'], p: 1 }];
  const plan = makePlan({ bucket: 'XS', parts: 1, emoteOnly: true });
  const r = await P.postProcess(['ah ouais carrément c’est le meilleur film de l’année franchement'], makeCtx({ plan, realRates: rates({ emoteOnly: 0.05, emoteAlone: forms }) }));
  assert.equal(r.kind, 'speak');
  assert.deepEqual(r.kind === 'speak' && r.parts.map((p) => p.text), ['😂']);
  assert.ok(r.meta.candidates[0].flags.includes('emote-forced'));
  const nc = await P.postProcess(['ah ouais carrément'], makeCtx({ plan: { ...plan, noCommit: true }, realRates: rates({ emoteOnly: 0.05, emoteAlone: forms }) }));
  assert.ok(!nc.meta.candidates[0].flags.includes('emote-forced'), 'never under noCommit');
  const none = await P.postProcess(['ah ouais carrément'], makeCtx({ plan, realRates: rates({ emoteOnly: 0.05, emoteAlone: [] }) }));
  assert.ok(!none.meta.candidates[0].flags.includes('emote-forced'));
});

test('G11 emote-alone balance: behind the person\'s share, a plan moves to an emote alone (XS, one message); never under noCommit', () => {
  const plan = { ...makePlan({ bucket: 'S', parts: 2, laugh: false }), emoteOnly: false, emoji: true, question: true };
  const history = { replies: 40, emote: 0 };
  const base = { history: { n: 40, laugh: 0, emoji: 0, question: 0 }, rng: makeRng('eo') };
  const r = F.balancePlanForms(plan, { ...base, emoteOnly: { rate: 0.5, target: 0.5, history, xsChars: 6 } });
  assert.deepEqual([r.plan.emoteOnly, r.plan.bucket, r.plan.parts, r.plan.emoji, r.plan.question, r.plan.estChars], [true, 'XS', 1, false, false, 6]);
  assert.deepEqual(r.changed, ['emoteOnly']);
  const nc = F.balancePlanForms({ ...plan, noCommit: true }, { ...base, emoteOnly: { rate: 0.5, target: 0.5, history, xsChars: 6 } });
  assert.equal(nc.plan.emoteOnly, false);
  // on target: as drawn
  const on = F.balancePlanForms(plan, { ...base, emoteOnly: { rate: 0.1, target: 0.1, history: { replies: 40, emote: 5 }, xsChars: 6 } });
  assert.equal(on.plan.emoteOnly, false);
  // no rate (no index): no balance
  assert.deepEqual(F.balancePlanForms(plan, { ...base, emoteOnly: null }).changed.includes('emoteOnly'), false);
  assert.deepEqual(F.emoteHistory(['ok', '😂', 'mdr', ':exemple:', '[gif: chat]'], [1, 1, 1, 1, 1]), { replies: 5, emote: 2 });
});

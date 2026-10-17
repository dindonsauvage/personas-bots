'use strict';
/**
 * G9 fix A (generic, every persona), part B: the first-word quota, the continuation messages, the length margin, the
 * emoji drawn from the recent repertoire, the questions, « il faut » → « faut », the bible words, the person's short
 * replies (the composer's last resort). Synthetic data only (persona "exemple", fictional names).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../../src/post/pipeline');
const T = require('../../src/post/tics');
const F = require('../../src/post/forms');
const I = require('../../src/post/idiolect');
const L = require('../../src/post/lore');
const Fb = require('../../src/post/fallback');
const S = require('../../src/post/shape');
const { makeRng } = require('../../src/core/rng');
const { makeCtx, makePlan, fixtures } = require('../fixtures/post');

/** @param {import('../../src/types').LexiconTic[]} tics */
const lex = (tics) => ({ personId: 'exemple', terms: [], tics });

test('G9 first-word quota: no first word over 2 × the person\'s share of it (one use always allowed); cut when clean, kept on the last call', () => {
  const shares = { "c'est": 0.04, mais: 0.025, ouais: 0.05 };
  const own = Array.from({ length: 30 }, (_, i) => (i % 6 === 0 ? `mais phrase ${i}` : `ouais phrase ${i}`));
  // « mais » 5 times in 30: max(1, floor(2 × 0.025 × 31)) = 1 → over; a discourse word: cut
  const r = T.openerWordQuota(['mais je sais pas trop'], { ownOutputs: own, shares });
  assert.deepEqual([r.reject, r.cut, r.lines], [false, 1, ['je sais pas trop']]);
  // a first word of the person that cannot go (« c'est »): kept (a common word twice in a short window is how people write)
  const cest = Array.from({ length: 30 }, (_, i) => (i % 5 === 0 ? `c'est bon ${i}` : `ouais phrase ${i}`));
  const kept = T.openerWordQuota(["c'est nul"], { ownOutputs: cest, shares });
  assert.deepEqual([kept.reject, kept.kept, kept.lines], [false, true, ["c'est nul"]]);
  // a word ALIEN to the person (below ALIEN_SHARE): once in the window, not twice — rejected, kept on the last call
  assert.equal(T.openerWordQuota(['pourquoi pas'], { ownOutputs: ['ouais'], shares }).reject, false);
  assert.equal(T.openerWordQuota(['pourquoi pas'], { ownOutputs: ['pourquoi ça', 'ouais'], shares }).reject, true);
  assert.equal(T.openerWordQuota(['pourquoi pas'], { ownOutputs: ['pourquoi ça', 'ouais'], shares, lastCall: true }).kept, true);
  // within the share: untouched; no table: no rule
  const varied = Array.from({ length: 30 }, (_, i) => `mot${i} phrase`);
  assert.equal(T.openerWordQuota(['ouais grave'], { ownOutputs: [...varied, 'ouais ok'], shares }).reject, false);
  assert.equal(T.openerWordQuota(['mais non'], { ownOutputs: own, shares: null }).reject, false);
  // the person's table: shares of their first words (≥ 0.2 %)
  assert.deepEqual(T.firstWordShares(['ouais ok', 'Ouais non', "c'est bon", 'mais bon']), { ouais: 0.5, "c'est": 0.25, mais: 0.25 });
  // through the pipeline: the cut is flagged, the reject named in the cue
  const alien = Array.from({ length: 30 }, (_, i) => (i % 5 === 0 ? `faut voir ${i}` : `ouais phrase ${i}`));
  const ctx = makeCtx({ lexicon: lex([]), ownOutputs: alien, realRates: { n: 10, emoteOnly: 0, gif: 0, byCtx: {}, short: new Map(), firstWords: shares } });
  const c = P.runCandidate('faut voir ce truc', ctx);
  assert.equal(c.reject, 'opener-word');
  const sel = /** @type {any} */ (P.selectCandidates([c], ctx));
  assert.match(sel.cueSuffix, /commence ta phrase autrement \(pas par « faut » ?\)/);
  const keptFlag = P.runCandidate("c'est nul ce truc", { ...ctx, ownOutputs: cest });
  assert.equal(keptFlag.reject, null);
  assert.ok(keptFlag.flags.includes('opener-word-kept'));
});

test('G9 continuations: a message after the first longer than the person\'s continuations joins the one before (no setup + punchline)', () => {
  const long = 'tu te rends compte que la carte graphique coûte plus cher que ta voiture';
  // G10: joined with the person's separator (here a comma), never glued; without one, cut (see g10-generic.test.js)
  const comma = /** @type {const} */ ({ mark: ',', upper: false });
  assert.deepEqual(F.joinLongContinuations(['quand t’achètes un pc', long], 8, comma), { lines: [`quand t’achètes un pc, ${long}`], joined: 1, cut: 0, kept: 0 });
  assert.deepEqual(F.joinLongContinuations(['ouais', 'grave il a raison'], 8, comma), { lines: ['ouais', 'grave il a raison'], joined: 0, cut: 0, kept: 0 });
  // emote-alone and GIF messages are no continuation
  assert.equal(F.joinLongContinuations(['ok', ':chat:', '[gif: un chat qui danse sur une table en bois vernie]'], 2).joined, 0);
  assert.equal(F.continuationsFit(['ah', long], 8), false);
  // the person's limit: the 90th percentile of their messages after the first
  const replies = Array.from({ length: 40 }, (_, i) => ({ lines: ['ok', Array.from({ length: (i % 10) + 1 }, () => 'mot').join(' ')] }));
  assert.equal(F.continuationLimit(replies), 10);
  assert.equal(F.continuationLimit(replies.slice(0, 5)), null, 'fewer than 30 continuations');
  // in the pipeline: flagged, and no message after the first beyond the limit
  const ctx = makeCtx({ lexicon: lex([]), ownOutputs: [], plan: makePlan({ bucket: 'M', parts: 2 }), realRates: { n: 10, emoteOnly: 0, gif: 0, byCtx: {}, short: new Map(), contMax: 6, joinSep: comma } });
  const c = P.runCandidate(`quand t’achètes un pc\n${long}`, ctx);
  assert.equal(c.reject, null);
  assert.ok(c.flags.includes('cont-join'), c.flags.join(','));
  assert.ok(c.lines.slice(1).every((l) => l.split(' ').length <= 6), JSON.stringify(c.lines.map((l) => l.split(' ').length)));
});

test('G9 length: the margin above the plan is 15 % of the bucket\'s upper bound (at least one word)', () => {
  assert.equal(S.LENGTH_MARGIN, 0.15);
  assert.deepEqual(['XS', 'S', 'M', 'L'].map((b) => S.lengthLimit(/** @type {any} */ (b))), [4, 10, 23, 52]);
  // the persona call keeps the G8 room in max_tokens (a truncated answer loses its last line)
  const { planMaxTokens } = require('../../src/persona/composer');
  assert.equal(planMaxTokens(40, 'M', { maxTokensMax: 300 }), 52);
});

test('G9 emojis: a drawn emoji replaces the model\'s (the person\'s recent repertoire), alone within the claim\'s reserved messages', () => {
  const opts = { laughForms: { mdr: 1 }, banter: false, rng: makeRng('g9-emoji'), emojis: [{ key: '🫵', p: 1 }] };
  const plan = /** @type {any} */ ({ ...makePlan({ parts: 1 }), emoji: true });
  // the model's 😎 goes, the drawn 🫵 comes, at the end
  const swap = F.applyPlanForms(['trop bien 😎'], plan, { ...opts, emojiAt: { alone: 0, start: 0, end: 1, inside: 0 } });
  assert.deepEqual([swap.lines, swap.flags], [['trop bien 🫵'], ['emoji-swap']]);
  // alone: a plan of one message, the claim reserved two (emojiRoom), the person sends them alone
  const alone = F.applyPlanForms(['trop bien'], plan, { ...opts, emojiAt: { alone: 1, start: 0, end: 0, inside: 0 }, parts: 1, emojiRoom: 2 });
  assert.deepEqual(alone.lines, ['trop bien', '🫵']);
  // without the room (G8): at the end
  const end = F.applyPlanForms(['trop bien'], plan, { ...opts, emojiAt: { alone: 1, start: 0, end: 0, inside: 0 }, parts: 1 });
  assert.deepEqual(end.lines, ['trop bien 🫵']);
  // a laugh emoji stays when the plan laughs
  const laugh = F.applyPlanForms(['trop bien 😂'], { ...plan, laugh: true }, { ...opts, emojiAt: { alone: 0, start: 0, end: 1, inside: 0 } });
  assert.deepEqual(laugh.lines, ['trop bien 😂 🫵']);
  // the recent repertoire (styleRates.emojis): unicode and custom, recency-weighted
  const rates = F.styleRates([{ lines: ['ok 🫵'], ts: Date.UTC(2026, 0, 1) }, { lines: ['ok :chat:'], ts: Date.UTC(2026, 0, 2) }]);
  assert.deepEqual(rates?.emojis?.map((e) => e.key).sort(), [':chat:', '🫵']);
  // the style card names no emoji any more
  const { renderStyleCard } = require('../../src/persona/styleCard');
  assert.match(renderStyleCard(fixtures().stats), /Emojis : ~1 message sur \d+\./);
});

test('G9 questions: « ? » on a line opening on an interrogative word at the person\'s rate; the plan draws a question at the person\'s share', () => {
  const punct = { endPeriod: 0, endQuestionGivenQ: 1, spaceBeforeQ: 1, multiExcl: 0, ellipsis: 0, curlyApostrophe: 0 };
  assert.equal(I.resampleEndPunct('pourquoi tu dis ça', punct, makeRng('q'), 1), 'pourquoi tu dis ça ?');
  assert.equal(I.resampleEndPunct('c’est quoi ce truc', { ...punct, spaceBeforeQ: 0 }, makeRng('q'), 1), 'c’est quoi ce truc?');
  assert.equal(I.resampleEndPunct('pourquoi tu dis ça', punct, makeRng('q'), 0), 'pourquoi tu dis ça');
  assert.equal(I.resampleEndPunct('ouais grave', punct, makeRng('q'), 1), 'ouais grave');
  assert.equal(I.resampleEndPunct('quand je rentre mdr', punct, makeRng('q'), 1), 'quand je rentre mdr', 'never after a laugh');
  assert.equal(I.questionRates([...Array(15).fill('pourquoi pas ?'), ...Array(15).fill('pourquoi pas')]), 0.5);
  assert.equal(I.questionRates(['pourquoi ?']), null, 'fewer than 20');
  // the planner's draw: the person's share of text replies with a « ? » in the ctxType
  const { samplePlan } = require('../../src/persona/planner');
  const stats = /** @type {any} */ ({ ...fixtures().stats, replyForms: { emoteOnly: 0, gif: 0, question: 0.3, byCtx: { banter: { question: 0.3 } } } });
  let n = 0;
  for (let i = 0; i < 400; i++) if (samplePlan(stats, { ctxType: 'banter' }, makeRng(`plan-q-${i}`)).question) n++;
  assert.ok(n > 80 && n < 160, String(n));
  // the cue asks for one (a real one, not a polite relaunch); a shot's cue says the real reply asked one
  const { cueLine, QUESTION_CUE } = require('../../src/persona/promptBuilder');
  assert.ok(cueLine('Camille', 'ça chambre', 'S', 1, 'text', { question: true }).includes(QUESTION_CUE));
  assert.ok(!cueLine('Camille', 'ça chambre', 'S', 1, 'text', { question: false }).includes(QUESTION_CUE));
  assert.ok(!cueLine('Camille', 'ça chambre', 'S', 1, 'gif', { question: true }).includes(QUESTION_CUE));
  // the balance counts the persona's earlier questions
  assert.equal(F.formHistory(['ah bon ?', 'ouais']).question, 1);
});

test('G9 « il faut » → « faut »: the family at the person\'s rate, never a « s\'il il faut »', () => {
  const { LEXICONS } = require('../../src/core/lexicons');
  assert.deepEqual(LEXICONS.variants.variants['il faut'], ['faut']);
  const v = { 'il faut': { 'il faut': 1, faut: 0 } };
  const m = /** @type {NonNullable<ReturnType<typeof I.variantMatcher>>} */ (I.variantMatcher(v));
  assert.equal(I.applyVariants('Faut voir', m, v, makeRng('v')), 'Il faut voir');
  assert.equal(I.applyVariants('s’il faut on y va', m, v, makeRng('v')), 's’il faut on y va');
  assert.equal(I.applyVariants('qu’il faut faire', m, v, makeRng('v')), 'qu’il faut faire');
  // measured on the person's messages (a family step 05's stats do not have yet)
  const lines = [...Array(15).fill('il faut voir'), ...Array(5).fill('faut voir'), ...Array(10).fill('s’il faut y aller')];
  assert.deepEqual(I.measureVariants(lines, { 'il faut': ['faut'] }), { 'il faut': { 'il faut': 0.75, faut: 0.25 } });
  // a form the person never writes is in the family at 0 (redrawn into theirs)
  assert.deepEqual(I.measureVariants(Array(20).fill('il faut voir'), { 'il faut': ['faut'] }), { 'il faut': { 'il faut': 1, faut: 0 } });
  assert.deepEqual(I.measureVariants(lines.slice(0, 10), { 'il faut': ['faut'] }), {}, 'fewer than 20 uses');
  // step 05's count (next pipeline run) reads « s'il faut » as no variant either
  const { variantHits } = require('../../scripts/pipeline/lib/style');
  const { foldText } = require('../../src/core/normalize');
  assert.deepEqual(variantHits(foldText('s’il faut y aller')), []);
  assert.deepEqual(variantHits(foldText('faut y aller')), [['il faut', 'faut']]);
});

test('G9 bible words: a word of the bible the person seldom writes stays within their rate, unless the conversation holds it', () => {
  const bible = /** @type {any} */ ({
    noyau: 'Camille adore le « tabouret » et les « pâtes » au beurre, joue à Zelda et lit des VN.', voix: '', humour: '', meta: '', relations: {},
    lore: [{ title: 'Le marathon', keywords: ['course'], persons: [], text: 'une histoire de marathon avec Alex' }], opinions: [], interets: [],
  });
  // the keywords: the lists, the lore titles, the quoted, capitalized-inside or ALLCAPS words of the prose
  assert.deepEqual([...L.bibleKeywords(bible)].sort(), ['alex', 'course', 'marathon', 'pates', 'tabouret', 'vn', 'zelda']);
  const real = [...Array.from({ length: 400 }, (_, i) => `ouais pâtes ${i}`), 'le tabouret mdr'];
  const words = /** @type {Map<string, number>} */ (L.bibleWords(bible, real, { isName: (w) => w === 'alex' }));
  assert.ok(words.has('tabouret') && words.has('marathon') && words.has('vn'), [...words.keys()].join(','));
  assert.ok(!words.has('pates'), 'a word the person often writes is free');
  assert.ok(!words.has('adore'), 'an ordinary word of the prose is no keyword');
  assert.ok(!words.has('alex'), 'a person\'s name is no lore');
  const ctx = { words, ownOutputs: Array.from({ length: 40 }, (_, i) => `phrase ${i}`), context: ['salut'] };
  assert.equal(L.loreQuota(['ce tabouret quand même'], ctx).reject, true);
  assert.deepEqual(L.loreQuota(['ouais grave', 'ce tabouret quand même'], ctx), { lines: ['ouais grave'], reject: false, cut: true, words: ['tabouret'] });
  assert.equal(L.loreQuota(['ce tabouret quand même'], { ...ctx, context: ['t’as vu le tabouret ?'] }).reject, false, 'the topic of the channel');
  assert.equal(L.loreQuota(['ce tabouret quand même'], { ...ctx, words: null }).reject, false);
  // in the pipeline: rejected `lore`, the cue names the word
  const pc = makeCtx({ lexicon: lex([]), ownOutputs: ctx.ownOutputs, bibleWords: words, recentTexts: ['salut'] });
  const c = P.runCandidate('ce tabouret quand même', pc);
  assert.equal(c.reject, 'lore');
  const sel = /** @type {any} */ (P.selectCandidates([c], pc));
  assert.match(sel.cueSuffix, /sans ressortir tes sujets fétiches \(pas « tabouret » ?\)/);
});

test('G9 short forms: the person\'s short replies by ctxType, drawn without replacement', () => {
  const replies = [
    ...Array.from({ length: 20 }, () => ({ lines: ['ouais'], ctxType: 'statement' })),
    ...Array.from({ length: 10 }, () => ({ lines: ['jsp'], ctxType: 'question_to_me' })),
    ...Array.from({ length: 5 }, () => ({ lines: ['Mdr'], ctxType: 'banter' })),
    { lines: ['mdr'], ctxType: 'banter' },
    { lines: ['une phrase de plus de deux mots'], ctxType: 'statement' },
    { lines: [':chat:'], ctxType: 'statement' },
  ];
  const t = /** @type {NonNullable<ReturnType<typeof Fb.shortForms>>} */ (Fb.shortForms(replies));
  assert.deepEqual(t.forms.map((f) => [f.key, f.text]), [['ouais', 'ouais'], ['jsp', 'jsp'], ['mdr', 'Mdr']]);
  let i = 0;
  const seq = [0.1, 0.5, 0.9, 0.3];
  const draw = Fb.drawShortForms(t, 'question_to_me', () => seq[i++ % seq.length], 3);
  assert.equal(new Set(draw).size, 3);
  // the ctxType's own replies weigh most
  let jsp = 0;
  for (let k = 0; k < 200; k++) if (Fb.drawShortForms(t, 'question_to_me', () => ((k * 0.618034) % 1), 1)[0] === 'jsp') jsp++;
  assert.ok(jsp > 80, String(jsp));
  assert.deepEqual(Fb.drawShortForms(null, 'statement', () => 0.5), []);
  // a form written twice only is tied to its moment: never drawn while habitual ones exist
  const t2 = /** @type {NonNullable<ReturnType<typeof Fb.shortForms>>} */ (Fb.shortForms([...replies, { lines: ['viens jouer'], ctxType: 'statement' }, { lines: ['viens jouer'], ctxType: 'statement' }]));
  assert.ok(t2.forms.some((f) => f.key === 'viens jouer' && f.n === 2));
  for (let k = 0; k < 50; k++) assert.ok(!Fb.drawShortForms(t2, 'statement', () => ((k * 0.37) % 1), 3).includes('viens jouer'));
});

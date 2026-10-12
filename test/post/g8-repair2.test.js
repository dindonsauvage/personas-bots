'use strict';
/**
 * G8 repair 2 (DEV check n° 2: 10 silences in 108 cases, replies of several messages 0.19 against 0.30, words short):
 * a date or a formula costs its phrase or its message rather than the reply, the plan's messages hold at the end of the
 * pipeline, no reply is left that continues a dropped message, the echo cue names the words, the length cue gives a
 * target, the multi-message balance leaves the 1–3-word plans alone, « LoL » is no laugh. Synthetic data only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../../src/post/pipeline');
const E = require('../../src/post/echo');
const D = require('../../src/post/dangling');
const F = require('../../src/post/forms');
const { repetitionCheck } = require('../../src/post/repetition');
const { laughRe, idiolect } = require('../../src/post/idiolect');
const { cueLine, bucketText } = require('../../src/persona/promptBuilder');
const { makeRng } = require('../../src/core/rng');
const { makeCtx, makePlan, fixtures } = require('../fixtures/post');

/** @typedef {import('../../src/types').LexiconTic} LexiconTic */
const W = "A-Za-z0-9\\u00C0-\\u024F'\\u2019";
/** @param {Partial<LexiconTic> & { id: string, regex: string, ratePerMsg: number }} t @returns {LexiconTic} */
const tic = (t) => ({ mode: 'reject', kind: 'opener', ...t });
/** @param {LexiconTic[]} tics */
const lex = (tics) => ({ personId: 'exemple', terms: [], tics });
const zut = tic({ id: 'zut-ouverture', regex: `^\\s*(?:zut)(?![${W}])`, ratePerMsg: 0.03, label: '« zut » en début de message' });
const cest = tic({ id: 'cest-ouverture', regex: `^\\s*(?:c['\\u2019 ]?est)(?![${W}])`, ratePerMsg: 0.03, label: '« c’est » en début de message' });

test('G8 repair 2 continuesPrevious / standsAlone: a reply left by a drop never opens on what hung on the dropped message', () => {
  for (const s of ['comme un vrai gamer', 'et qui nous fait rire', 'de l’humanité entière', 'à la fin', 'il va pleuvoir', 'qu’il vienne', 'pour montrer l’exemple']) {
    assert.equal(D.continuesPrevious(s), true, s);
  }
  for (const s of ['mais non', 'donc t’es d’accord', 'du coup on fait quoi', 'des fois oui', 'à la base non', 'il y a un truc', 'ouais', ':pepe: grave', 'en vrai bof']) {
    assert.equal(D.continuesPrevious(s), false, s);
  }
  const isGif = (/** @type {string} */ l) => l.startsWith('[gif:');
  assert.equal(D.standsAlone(['il a qu’à jouer', 'comme un vrai gamer'], [false, true], isGif), false, 'the first message dropped');
  assert.equal(D.standsAlone(['comme un vrai gamer', 'il a qu’à jouer'], [true, false], isGif), true, 'a later message dropped');
  assert.equal(D.standsAlone(['bof', 'grave'], [false, true], isGif), false, 'fewer than 2 words left');
  assert.equal(D.standsAlone(['bof', 'grave'], [false, true], isGif, { minWords: 1 }), true);
  assert.equal(D.standsAlone(['bof', '[gif: chat]'], [false, true], isGif, { minWords: 1 }), false, 'a GIF alone has no words');
});

test('G8 repair 2 formula quota: the messages holding a formula over quota go when the reply left stands, else rejected', () => {
  const ctx = { lexicon: lex([zut]), ownOutputs: [] };
  const r = repetitionCheck(['ouais grave', 'zut alors'], ctx);
  assert.deepEqual([r.reject, r.lines, r.formulaLineCuts], [undefined, ['ouais grave'], ['zut-ouverture']]);
  // what would be left continues the dropped message, or is one word: rejected as before
  assert.equal(repetitionCheck(['zut alors', 'et après on verra'], ctx).reject, 'tic-quota');
  assert.equal(repetitionCheck(['zut alors', 'grave'], ctx).reject, 'tic-quota');
  assert.equal(repetitionCheck(['zut alors'], ctx).reject, 'tic-quota');
  assert.equal(repetitionCheck(['ouais grave', 'zut alors'], { ...ctx, noLineDrop: true }).reject, 'tic-quota');
  // another formula over quota in what is left: rejected (the second pass drops nothing more)
  assert.equal(repetitionCheck(['c’est clair', 'zut alors'], { lexicon: lex([zut, cest]), ownOutputs: [] }).reject, 'tic-quota');
  // through the pipeline: the flag names the formula (a data id)
  const c = P.runCandidate('ouais grave\nzut alors', makeCtx({ lexicon: lex([zut]), plan: makePlan({ parts: 2 }), ownOutputs: [] }));
  assert.equal(c.reject, null);
  assert.ok(c.flags.includes('formula-line:zut-ouverture'), c.flags.join(','));
  assert.equal(c.lines.length, 1);
});

test('G8 repair 2 fillParts in the pipeline: a 2-message plan answered in one line is split at the end, never into a formula at quota', () => {
  const plan = makePlan({ parts: 2, bucket: 'S' });
  const ok = P.runCandidate('ouais, je vois pas le souci', makeCtx({ plan, lexicon: lex([]), ownOutputs: [] }));
  assert.equal(ok.reject, null);
  assert.equal(ok.lines.length, 2, JSON.stringify(ok.lines.map((l) => l.length)));
  assert.ok(ok.flags.includes('parts-split'));
  // one message asked: never split
  const one = P.runCandidate('ouais, je vois pas le souci', makeCtx({ plan: makePlan({ parts: 1 }), lexicon: lex([]), ownOutputs: [] }));
  assert.equal(one.lines.length, 1);
  // the split would open a message on a formula at quota: the reply stays one message, and is not rejected for it (the
  // formula is not at a message's start in one line; the shape step's split used to make it one, then reject it)
  const formula = P.runCandidate('ouais, c’est pas le souci', makeCtx({ plan, lexicon: lex([cest]), ownOutputs: [] }));
  assert.equal(formula.reject, null);
  assert.equal(formula.lines.length, 1);
  assert.ok(!formula.flags.includes('parts-split'));
  // a piece that would hang on the first one (« Putain » / « de merde »): no split
  const hang = P.runCandidate('putain de merde', makeCtx({ plan, lexicon: lex([]), ownOutputs: [] }));
  assert.equal(hang.lines.length, 1);
});

test('G8 repair 2 echo: a line rule or a budget cut never leaves a reply that continues the dropped message', () => {
  const last = 'valorant ce soir ?';
  const kept = E.echoBudget(['valorant ce soir', 'comme un vrai gamer'], last, {});
  assert.deepEqual([kept.lines, kept.lineCut], [['valorant ce soir', 'comme un vrai gamer'], false]);
  const cut = E.echoBudget(['valorant ce soir', 'grave un vrai gamer'], last, {});
  assert.deepEqual([cut.lines, cut.lineCut], [['grave un vrai gamer'], true]);
  // over the budget: the echoing message cannot go (the rest would continue it): rejected
  const budget = E.echoBudget(['pas valorant ce soir', 'comme un vrai gamer'], last, { realShare: 0.05, ledger: { n: 0, sum: 0 } });
  assert.equal(budget.reject, true);
  // the words a reply echoed, in its own spelling, for the regeneration cue
  assert.deepEqual(E.echoedWords(['Sur Valorant ?'], last), ['Valorant']);
  assert.deepEqual(E.echoedWords(['bof'], last), []);
  assert.equal(P.buildRegenCue(['echo'], [], [], null, 'Sur Valorant ?', [], { short: true, echoWords: ['Valorant'] }),
    ' Ta réponse « Sur Valorant ? » reprend ses mots. Réagis plutôt en quelques mots, à chaud, sans reprendre ce que les autres viennent de dire (pas « Valorant »).');
});

test('G8 repair 2 length cue: « environ N mots » from the person\'s mean in the bucket (shots: their own count); XS keeps its range', () => {
  assert.equal(bucketText('S'), 'court (4–8 mots)', 'no target: the range');
  assert.equal(bucketText('S', 5.8), 'court (environ 6 mots)');
  assert.equal(bucketText('L', 27.4), 'long (environ 27 mots)');
  assert.equal(bucketText('XS', 2), 'très court (1–3 mots)');
  assert.equal(cueLine('Camille', 'Alex te parle', 'M', 2, 'text', { words: 12.9 }), '— à toi (Camille). Alex te parle. Longueur : moyen (environ 13 mots), 2 messages.');
  // styleRates measures it (recency-weighted mean words of the replies of each bucket)
  const replies = [['un deux trois quatre cinq'], ['un deux trois quatre cinq six seven'], ['ok'], ['un deux trois quatre cinq six sept huit neuf dix']];
  const r = F.styleRates(replies.map((lines) => ({ lines })), { minWeight: 0 });
  assert.deepEqual(r?.wordsByBucket, { XS: 1, S: 6, M: 10, L: null, XL: null });
});

test('G8 repair 2 multi-message balance: a plan of 1–3 words is never moved to several messages; longer ones are', () => {
  const multi = { rate: 0.1, target: 0.5, partsRow: [0.9, 0.1, 0, 0] };
  const history = { n: 0, laugh: 0, emoji: 0 };
  // five replies of one message each: far below the target, the balance asks for several messages where it can
  for (let i = 0; i < 30; i++) {
    const rng = makeRng(`xs-${i}`);
    const xs = F.balancePlanForms(makePlan({ bucket: 'XS', parts: 1 }), { multi, replyParts: [1, 1, 1, 1, 1], history, rng });
    assert.equal(xs.plan.parts, 1, 'XS stays one message');
  }
  let moved = 0;
  for (let i = 0; i < 30; i++) {
    const rng = makeRng(`s-${i}`);
    const s = F.balancePlanForms(makePlan({ bucket: 'S', parts: 1 }), { multi, replyParts: [1, 1, 1, 1, 1], history, rng });
    if (s.plan.parts >= 2) moved++;
  }
  assert.ok(moved > 0, 'S plans are moved');
  // a drawn XS plan of 2 messages is left as drawn (the person's own draw)
  const drawn = F.balancePlanForms(makePlan({ bucket: 'XS', parts: 2 }), { multi: { ...multi, target: 0.1 }, replyParts: [1], history, rng: makeRng('d') });
  assert.ok(drawn.plan.parts >= 1);
});

test('G8 repair 2 length balance: the bucket draw tilts by the persona\'s shortfall against the person\'s mean words; on target, kept', () => {
  const probs = [0.3, 0.35, 0.25, 0.08, 0.02];
  const words = [2, 6, 13, 27, 60];
  const T = probs.reduce((s, p, i) => s + p * words[i], 0);
  // replies as long as the person's: the draw is kept, whatever it was
  for (let b = 0; b < 5; b++) assert.equal(F.balancedBucket(probs, words, b, { target: T, history: [T, T, T, T], u: 0.99, u2: 0.5 }).index, b);
  // far too short: the expected words of the moved draw grow (×2 at most), the marginal stays a distribution
  const short = Array.from({ length: 10 }, () => 2);
  const draws = (/** @type {number[]} */ hist) => {
    const counts = [0, 0, 0, 0, 0];
    for (let i = 0; i < 2000; i++) {
      const rng = makeRng(`lb-${i}`);
      const b0 = /** @type {number} */ (require('../../src/persona/planner').drawIndex(probs, rng.fork('b').u()));
      counts[F.balancedBucket(probs, words, b0, { target: T, history: hist, u: rng.fork('u').u(), u2: rng.fork('u2').u() }).index]++;
    }
    return counts.reduce((s, c, i) => s + (c / 2000) * words[i], 0);
  };
  const longer = draws(short);
  assert.ok(longer > 1.5 * T && longer <= 2 * T + 0.5, `${longer} vs ${T}`);
  // too long: shorter draws
  const shorter = draws(Array.from({ length: 10 }, () => 30));
  assert.ok(shorter < 0.75 * T, `${shorter} vs ${T}`);
  // the persona's words per reply (with words), grouped by the messages of each reply
  assert.deepEqual(F.replyWords(['un deux', 'trois', ':pepe:', 'quatre cinq six'], [2, 1, 1]), [3, 3]);
  assert.deepEqual(F.replyWords([], []), []);
});

test('G8 repair 2: « LoL » written so is the game, never a laugh (idiolect does not swap it for the person\'s laugh)', () => {
  assert.equal(laughRe().test('on joue à LoL ce soir'), false);
  assert.equal(laughRe().test('lol'), true);
  assert.equal(laughRe().test('LOL'), true);
  assert.equal(laughRe().test('Lol'), true);
  const f = fixtures();
  const out = idiolect(['on se fait une LoL ce soir ?'], f.stats, f.lexicon, makeRng('lol'), { banter: false });
  assert.match(out.join(' '), /LoL/);
});

'use strict';
/**
 * G8 fix A (G7 REPORT §6): emoji placement, the plan's length enforced, opener formulas cut instead of a regeneration,
 * the echo line rule and budget, the assistant-tone quota, the short-reaction regeneration cue. Synthetic data only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../../src/post/forms');
const E = require('../../src/post/echo');
const S = require('../../src/post/shape');
const R = require('../../src/post/repetition');
const P = require('../../src/post/pipeline');
const { makeRng } = require('../../src/core/rng');
const { fixtures, makeCtx, makePlan } = require('../fixtures/post');

/** @typedef {import('../../src/types').LexiconTic} LexiconTic */

const W = "A-Za-z0-9\\u00C0-\\u024F'\\u2019";

// ───────────────────────────── emojis (§6.3, §4a) ─────────────────────────────

test('G8 emojiPosition / styleRates: where the first emoji of a reply with words sits, measured like laughAt', () => {
  assert.equal(F.emojiPosition(['trop bien 😎']), 'end');
  assert.equal(F.emojiPosition(['😎 trop bien']), 'start');
  assert.equal(F.emojiPosition(['trop 😎 bien']), 'inside');
  assert.equal(F.emojiPosition(['trop bien', ':kek:']), 'alone');
  assert.equal(F.emojiPosition(['trop bien']), null);
  assert.equal(F.replyStyleOf(['😎'])?.emojiAt, null, 'an emote alone is A11.1\'s form, not a position');
  const r = /** @type {NonNullable<ReturnType<typeof F.styleRates>>} */ (F.styleRates([
    { lines: ['ouais', '😂'] }, { lines: ['grave 😂'] }, { lines: ['grave 😂'] }, { lines: ['sans emoji'] },
  ]));
  assert.ok(Math.abs(r.emojiAt.alone - 1 / 3) < 1e-9 && Math.abs(r.emojiAt.end - 2 / 3) < 1e-9 && r.emojiAt.start === 0);
  const none = /** @type {NonNullable<ReturnType<typeof F.styleRates>>} */ (F.styleRates([{ lines: ['rien'] }]));
  assert.deepEqual(none.emojiAt, { ...F.DEFAULT_EMOJI_AT }, 'no emoji measured: the default positions');
});

test('G8 placeEmojis: an emoji never leads a line with words — moved to the end, or alone when the reply has room; never dropped', () => {
  const end = F.placeEmojis(['😂 t\'es sérieux'], { at: { alone: 0, start: 0, end: 1, inside: 0 }, parts: 2, u: 0.5 });
  assert.deepEqual(end, { lines: ['t\'es sérieux 😂'], moved: true });
  const alone = F.placeEmojis([':kek: :kek: grave'], { at: { alone: 1, start: 0, end: 0, inside: 0 }, parts: 2, u: 0.5 });
  assert.deepEqual(alone.lines, ['grave', ':kek: :kek:'], 'a run moves whole, into a message of its own');
  const noRoom = F.placeEmojis(['😂 grave', 'ouais'], { at: { alone: 1, start: 0, end: 0, inside: 0 }, parts: 2, u: 0.5 });
  assert.deepEqual(noRoom.lines, ['grave 😂', 'ouais'], 'two messages already: at the end of its line');
  // a separator after the run goes; the new first word gets the person's case draw
  assert.deepEqual(F.placeEmojis(['😎, Bah ouais'], { at: null, parts: 1, lowerStart: 1, uCase: 0.2 }).lines, ['bah ouais 😎']);
  assert.deepEqual(F.placeEmojis(['😎 bah ouais'], { parts: 1, lowerStart: 0, uCase: 0.2 }).lines, ['Bah ouais 😎']);
  // untouched: an emote alone, a line without words, a GIF, an emoji already at the end or inside
  for (const ls of [['😎'], ['😎 😂'], ['[gif: chat]'], ['grave 😎'], ['trop 😎 bien'], ['ouais', '😂']]) {
    assert.deepEqual(F.placeEmojis(ls, { parts: 4, u: 0 }), { lines: ls, moved: false }, ls.join('|'));
  }
  // the person's alone / end proportions (a start or inside position is put at the end)
  assert.equal(F.aloneShare({ alone: 0.3, start: 0.1, end: 0.5, inside: 0.1 }), 0.3);
});

/** @param {Record<string, unknown>} o */
const formPlan = (o) => /** @type {any} */ ({ ...makePlan(), ...o });
/** @param {Partial<import('../../src/post/forms').PlanFormsOptions>} [o] @returns {import('../../src/post/forms').PlanFormsOptions} */
const formOpts = (o = {}) => ({ laughForms: { mdr: 1 }, banter: false, rng: makeRng('g8-forms'), emojis: [{ key: '😎', p: 1 }], ...o });

test('G8 applyPlanForms: a model emoji in front is moved (emoji-moved), a drawn one is added at the end or alone (emojiAt, parts)', () => {
  const moved = F.applyPlanForms(['😎 trop bien'], formPlan({ emoji: true, parts: 1 }), formOpts());
  // G9: a drawn emoji replaces the model's own (here the same key), at the end
  assert.deepEqual([moved.lines, moved.flags], [['trop bien 😎'], ['emoji-swap']]);
  // no emoji draw at all: still never in front
  assert.deepEqual(F.applyPlanForms(['😎 trop bien'], formPlan({ parts: 1 }), formOpts()).lines, ['trop bien 😎']);
  // added: alone when the person sends them alone and the reply may have one more message
  const alone = F.applyPlanForms(['trop bien'], formPlan({ emoji: true, parts: 2 }), formOpts({ emojiAt: { alone: 1, start: 0, end: 0, inside: 0 } }));
  assert.deepEqual(alone.lines, ['trop bien', '😎']);
  // … at the end when the shape step made one message of the reply (`parts` 1 overrides the plan's 2)
  const one = F.applyPlanForms(['trop bien'], formPlan({ emoji: true, parts: 2 }), formOpts({ emojiAt: { alone: 1, start: 0, end: 0, inside: 0 }, parts: 1 }));
  assert.deepEqual(one.lines, ['trop bien 😎']);
  const endOnly = F.applyPlanForms(['trop bien'], formPlan({ emoji: true, parts: 2 }), formOpts({ emojiAt: { alone: 0, start: 0, end: 1, inside: 0 } }));
  assert.deepEqual(endOnly.lines, ['trop bien 😎']);
});

test('G8 pipeline: the candidate never keeps an emoji in front of its words (flag emoji-moved), on the first call and the regeneration', () => {
  // one of the fixture person's own emotes (idiolect keeps it; a laugh emoji would follow the plan's laugh draw)
  for (const isRegen of [false, true]) {
    const c = P.runCandidate(':pepe_triste: il est sérieux lui', makeCtx({ isRegen }));
    assert.equal(c.reject, null);
    // G9: the emote may be a message of its own (the claim's reserved messages), never in front of words
    assert.deepEqual(c.lines.map((l) => l.startsWith(':pepe_triste:') && /[a-z]/.test(l.replace(':pepe_triste:', ''))), c.lines.map(() => false), c.lines.join('|'));
    assert.ok(c.lines.join(' ').includes(':pepe_triste:'), 'moved, not dropped');
    assert.ok(c.flags.includes('emoji-moved'));
  }
});

// ───────────────────────────── length (§6.1) ─────────────────────────────

test('G8 enforceLength: within the bucket + margin untouched; longer → the last messages go, else a sentence head, else rejected', () => {
  // G9: the margin is 15 % of the bucket's upper bound, at least one word (G8: 30 %, at least two)
  assert.deepEqual([S.lengthLimit('XS'), S.lengthLimit('S'), S.lengthLimit('M'), S.lengthLimit('L'), S.lengthLimit('XL')], [4, 10, 23, 52, Infinity]);
  const ok = S.enforceLength(['un deux trois quatre'], 'XS');
  assert.deepEqual([ok.lines, ok.cut, ok.reject], [['un deux trois quatre'], false, null]);
  assert.equal(S.enforceLength(['un deux trois quatre cinq'], 'XS').reject, 'long');
  // two messages: the second goes
  const two = S.enforceLength(['ah ouais carrément', 'et en plus il a raison sur tout le reste'], 'XS');
  assert.deepEqual([two.lines, two.cut, two.reject], [['ah ouais carrément'], true, null]);
  // one long line with a sentence boundary inside the limit: cut there
  const head = S.enforceLength(['non mais grave. et puis franchement il a raison sur tout le reste du débat'], 'XS');
  assert.deepEqual([head.lines, head.cut], [['non mais grave.'], true]);
  // no clean boundary: rejected (never cut on a comma or mid-sentence)
  const rej = S.enforceLength(['non mais franchement, il a raison sur tout le reste du débat'], 'XS');
  assert.equal(rej.reject, 'long');
  // a GIF slot is not words
  assert.equal(S.enforceLength(['[gif: un chat qui danse sur une table en bois]', 'ok'], 'XS').reject, null);
  assert.equal(S.sentenceHead('un. deux trois. quatre', 3), 'un. deux trois.');
  assert.equal(S.sentenceHead('un deux trois quatre', 3), null);
});

test('G8 pipeline: a candidate longer than its plan is cut (long-cut) or rejected (long); the regeneration keeps the claim\'s limit', () => {
  const long = 'ouais mais en vrai je pense que le mode taiko est le meilleur de tous les modes du jeu';
  const r = P.runCandidate(long, makeCtx({ plan: makePlan({ bucket: 'XS' }) }));
  assert.equal(r.reject, 'long');
  const cut = P.runCandidate(`ouais grave.\n${long}`, makeCtx({ plan: makePlan({ bucket: 'XS', parts: 2 }) }));
  assert.equal(cut.reject, null);
  assert.equal(cut.lines.length, 1);
  assert.ok(cut.flags.includes('long-cut'));
  // the regeneration asks for XS but is held to the claim's M (lengthBucket)
  const regen = P.runCandidate(long, makeCtx({ plan: makePlan({ bucket: 'XS' }), lengthBucket: 'M', isRegen: true }));
  assert.equal(regen.reject, null);
});

// ───────────────────────────── opener formulas (§6.5, §4b) ─────────────────────────────

const opener = (/** @type {string} */ id, /** @type {string} */ src) => /** @type {LexiconTic} */ ({
  id, regex: `^\\s*(?:${src})(?![${W}])`, ratePerMsg: 0.01, mode: 'reject', kind: 'opener', label: `« ${id} »`,
});
const names = new Set(['alex', 'sam']);

test('G8 stripOpener: an opener that leaves cleanly is cut; the next word takes its case; never "Prénom qui", never a subject', () => {
  const bah = new RegExp(opener('bah', 'bah').regex, 'gi');
  assert.deepEqual(R.stripOpener(['Bah t\'as raison'], bah, names), ['T\'as raison']);
  assert.equal(R.stripOpener(['bah non'], bah, names), null, 'a discourse word needs two more words');
  assert.deepEqual(R.stripOpener(['bah, non'], bah, names), ['non'], 'a comma after it: always clean');
  const name = new RegExp(opener('prenom', '@?(?:alex|sam)').regex, 'gi');
  assert.deepEqual(R.stripOpener(['Alex t\'es sérieux'], name, names), ['T\'es sérieux']);
  assert.deepEqual(R.stripOpener(['@Sam tu viens ?'], name, names), ['tu viens ?'], 'a mention: no case handed on');
  assert.equal(R.stripOpener(['Alex qui découvre la vie'], name, names), null, 'a caption is never cut');
  assert.equal(R.stripOpener(['Alex est trop fort'], name, names), null, 'the name is the subject');
  const moiJe = new RegExp(opener('moi-je', 'moi\\s+je').regex, 'gi');
  assert.deepEqual(R.stripOpener(['moi je dis non'], moiJe, names), ['je dis non'], 'the stressed pronoun goes, the subject stays');
  const tas = new RegExp(opener('tas', "t['\\u2019 ]?as").regex, 'gi');
  assert.equal(R.stripOpener(['t\'as vu ça'], tas, names), null, 'a subject never goes');
  // every hit line must leave cleanly, the others stay
  assert.deepEqual(R.stripOpener(['ouais', 'bah il a raison'], bah, names), ['ouais', 'il a raison']);
  assert.equal(R.stripOpener(['bah il a raison', 'bah non'], bah, names), null);
});

test('G8 repetitionCheck: an opener formula over quota that leaves cleanly is cut (openerCuts), not rejected; a revealed one is checked', () => {
  const lexicon = { personId: 'exemple', terms: [], tics: [opener('bah-ouverture', 'bah'), opener('tas-ouverture', "t['\\u2019 ]?as")] };
  const r = R.repetitionCheck(['bah il a raison'], { ownOutputs: [], lexicon, names });
  assert.deepEqual([r.reject, r.lines, r.openerCuts], [undefined, ['il a raison'], ['bah-ouverture']]);
  // the cut reveals another opener over quota that cannot go: rejected, named
  const r2 = R.repetitionCheck(['bah t\'as vu ça'], { ownOutputs: [], lexicon, names });
  assert.equal(r2.reject, 'tic-quota');
  assert.deepEqual(r2.ticIds, ['tas-ouverture']);
  // within its quota: untouched
  const r3 = R.repetitionCheck(['bah il a raison'], { ownOutputs: Array.from({ length: 200 }, (_, i) => `phrase ${i}`), lexicon, names });
  assert.deepEqual([r3.lines, r3.openerCuts], [['bah il a raison'], undefined]);
  // a tic without kind (mined, or a bible formula) is never cut
  const plain = { ...lexicon, tics: [{ ...opener('bah-ouverture', 'bah'), kind: undefined }] };
  assert.equal(R.repetitionCheck(['bah il a raison'], { ownOutputs: [], lexicon: plain, names }).reject, 'tic-quota');
});

test('G8 repair 1: on the claim\'s last call an interjection opener over quota is cut before a single word too', () => {
  const putain = new RegExp(opener('putain', 'putain|ptn').regex, 'gi');
  assert.equal(R.stripOpener(['putain ouais'], putain, names), null, 'first call: two more words needed');
  assert.deepEqual(R.stripOpener(['Putain ouais'], putain, names, { minRest: 1 }), ['Ouais']);
  assert.equal(R.openerCut('putain !', putain, names, { minRest: 1 }), null, 'never down to punctuation alone');
  // … but an interjection that is a message of its own goes with it when another message with words is left
  assert.deepEqual(R.stripOpener(['Putain !', 't\'as vu ça'], putain, names), ['t\'as vu ça']);
  assert.deepEqual(R.stripOpener(['putain 😭', 'trop chaud'], putain, names), ['trop chaud']);
  assert.equal(R.stripOpener(['putain', '[gif: chat]'], putain, names), null, 'nothing with words left');
  assert.equal(R.stripOpener(['putain'], putain, names, { minRest: 1 }), null);
  const lexicon = { personId: 'exemple', terms: [], tics: [opener('putain-ouverture', 'putain|ptn')] };
  assert.equal(R.repetitionCheck(['putain ouais'], { ownOutputs: [], lexicon, names }).reject, 'tic-quota');
  const last = R.repetitionCheck(['putain ouais'], { ownOutputs: [], lexicon, names, lastCall: true });
  assert.deepEqual([last.reject, last.lines, last.openerCuts], [undefined, ['ouais'], ['putain-ouverture']]);
  // through the pipeline: the regeneration's short answer is cut, not a silence
  const ctx = makeCtx({ lexicon, ownOutputs: [], plan: makePlan({ bucket: 'XS' }) });
  assert.equal(P.runCandidate('putain ouais', ctx).reject, 'tic-quota');
  const regen = P.runCandidate('putain ouais', { ...ctx, isRegen: true });
  assert.equal(regen.reject, null);
  assert.ok(regen.flags.includes('opener:putain-ouverture'));
});

test('G8 pipeline: the cut opener is flagged with its id (no regeneration)', () => {
  const lexicon = { personId: 'exemple', terms: [], tics: [opener('bah-ouverture', 'bah')] };
  const c = P.runCandidate('bah il a raison sur ce coup', makeCtx({ lexicon, ownOutputs: [], plan: makePlan({ bucket: 'M' }) }));
  assert.equal(c.reject, null);
  assert.ok(c.flags.includes('opener:bah-ouverture'));
  assert.doesNotMatch(c.lines[0], /^bah/i);
});

// ───────────────────────────── echo (§6.2, §4c) ─────────────────────────────

test('G8 echoAllowance / recordEcho: 1.3 × the real share × (n + P + 1) − (sum + P × share); unknown share: no limit', () => {
  assert.equal(E.ECHO_MAX_RATIO, 1.3);
  // G8 review: P = ECHO_PRIOR pseudo-replies at the real share; G8 repair 1: P − n of them after n replies
  const P = E.ECHO_PRIOR;
  assert.equal(P, 10);
  assert.ok(Math.abs(E.echoAllowance({ n: 0, sum: 0 }, 0.05) - (1.3 * 0.05 * (1 + P) - P * 0.05)) < 1e-12, 'cold: (0.3 × 10 + 1.3) × 0.05');
  assert.ok(Math.abs(E.echoAllowance({ n: 9, sum: 0.2 }, 0.05) - (1.3 * 0.05 * (9 + 1 + 1) - 0.2 - 1 * 0.05)) < 1e-12, 'one pseudo-reply left');
  assert.ok(Math.abs(E.echoAllowance({ n: 12, sum: 0.2 }, 0.05) - (1.3 * 0.05 * 13 - 0.2)) < 1e-12, 'none from the 10th reply on');
  // the bound: whatever the shares taken (each at most the allowance), K replies stay within 1.3 × + 0.3 × (P − K + 1) / K
  for (const K of [1, 3, 6, 10, 11, 20, 40]) {
    const l = { n: 0, sum: 0 };
    for (let k = 0; k < K; k++) E.recordEcho(l, Math.max(0, E.echoAllowance(l, 0.05)));
    assert.ok(l.sum / K <= 0.05 * (1.3 + (0.3 * Math.max(0, P - K + 1)) / K) + 1e-9, `K = ${K}`);
  }
  assert.equal(E.echoAllowance(null, null), Infinity);
  const ledger = { n: 0, sum: 0 };
  E.recordEcho(ledger, 0.5);
  E.recordEcho(ledger, null);
  E.recordEcho(ledger, 0);
  assert.deepEqual(ledger, { n: 2, sum: 0.5 });
});

test('G8 echoBudget: an echo line goes when other words are left; over the budget the echoing lines go, else rejected', () => {
  const last = 'qui veut une pizza ce soir chez Alex ?';
  // the line rule (no ledger needed): "pizza chez Alex" copies the other's content words
  const line = E.echoBudget(['grave', 'pizza ce soir chez Alex'], last, {});
  assert.deepEqual([line.lines, line.lineCut, line.reject], [['grave'], true, false]);
  assert.equal(E.echoBudget(['pizza ce soir chez Alex'], last, {}).reject, false, 'alone: the line rule keeps it (budget only)');
  // cold start: the budget allows a little echo only (G8 review prior: (0.3 × 10 + 1.3) × 0.05 = 0.215 < 0.5)
  const cold = E.echoBudget(['la pizza de mamie'], last, { realShare: 0.05, ledger: { n: 0, sum: 0 } });
  assert.equal(cold.reject, true);
  // after 20 replies without echo there is room for it (1.3 × 0.05 × 21 = 1.365)
  assert.equal(E.echoBudget(['la pizza de mamie'], last, { realShare: 0.05, ledger: { n: 20, sum: 0 } }).reject, false);
  // two lines, one echoing: it goes, the other stays (echo-cut)
  const two = E.echoBudget(['ah non moi je bosse', 'la pizza de mamie'], last, { realShare: 0.05, ledger: { n: 0, sum: 0 } });
  assert.deepEqual([two.lines, two.cut, two.reject, two.share], [['ah non moi je bosse'], true, false, 0]);
  // the last call may overdraw by ECHO_LAST_CALL_SLACK — G8 repair 2: once the persona has ECHO_PRIOR replies of its own
  // (cold: the prior's headroom only)
  assert.equal(E.echoBudget(['la pizza de mamie'], last, { realShare: 0.05, ledger: { n: 0, sum: 0 }, lastCall: true }).reject, true);
  assert.equal(E.echoBudget(['la pizza de mamie'], last, { realShare: 0.05, ledger: { n: 10, sum: 0.5 }, lastCall: true }).reject, false);
  assert.equal(E.echoBudget(['pizza'], last, { realShare: 0.05, ledger: { n: 10, sum: 0.5 }, lastCall: true }).reject, true, 'a whole echo is over the slack');
  // no echo, no content word, no ledger: nothing to do
  assert.equal(E.echoBudget(['ah bon'], last, { realShare: 0.05, ledger: { n: 0, sum: 0 } }).reject, false);
  assert.equal(E.echoBudget(['la pizza'], last, { realShare: 0.05 }).reject, false, 'no ledger: the line rule only');
});

test('G8 pipeline: the echo budget rejects (cue quotes the reply), the share goes to the meta, the score\'s free share shrinks', async () => {
  const last = 'qui veut une pizza ce soir ?';
  const realRates = /** @type {any} */ ({ n: 10, emoteOnly: 0, gif: 0, byCtx: {}, short: new Map(), echo: 0.05 });
  const ctx = makeCtx({ lastText: last, realRates, echoLedger: { n: 0, sum: 0 }, plan: makePlan({ bucket: 'S' }) });
  const res = await P.postProcess(['la pizza de mamie'], ctx);
  assert.equal(res.kind, 'regenerate');
  assert.equal(res.meta.candidates[0].reject, 'echo');
  assert.equal(res.meta.candidates[0].echo, 0.5);
  // G8 repair 2: the echoed words named too
  assert.equal(res.kind === 'regenerate' && res.cueSuffix,
    ' Ta réponse « la pizza de mamie » reprend ses mots. Réagis plutôt en quelques mots, à chaud, sans reprendre ce que les autres viennent de dire (pas « pizza »).');
  // within the budget: spoken, the share in the meta
  const ok = await P.postProcess(['la pizza de mamie'], { ...ctx, echoLedger: { n: 30, sum: 0 } });
  assert.equal(ok.kind, 'speak');
  assert.equal(ok.meta.candidates[0].echo, 0.5);
  // G8 repair 1: the last call's slack only once the earlier slacks are paid back (the replies alone within 1.3 ×):
  // 2.13 > 1.3 × 0.05 × 30 = 1.95 — still owed, no slack (no prior left after 30 replies: 1.3 × 0.05 × 31 − 2.13 < 0)
  const owed = P.runCandidate('la pizza de mamie', { ...ctx, echoLedger: { n: 30, sum: 2.13 }, isRegen: true });
  assert.equal(owed.reject, 'echo');
  // paid back (1.9 ≤ 1.95): 0.115 left + the slack → spoken; the score charges the share above the person's
  const paid = P.runCandidate('la pizza de mamie', { ...ctx, echoLedger: { n: 30, sum: 1.9 }, isRegen: true });
  assert.equal(paid.reject, null);
  assert.ok(paid.score && paid.score.echo > 0.4, `${paid.score?.echo}`);
});

test('G8 repair 1 lastCallSlack: the slack only while the replies so far are within the budget on their own', () => {
  // G8 repair 2 (DEV check n° 2: one slack at the 3rd or 5th reply of a 6-case persona, 2.2 and 4.7 × its real share):
  // none while the prior still stands in for the persona's replies (n < ECHO_PRIOR)
  assert.equal(E.lastCallSlack({ n: 0, sum: 0 }, 0.05), 0, 'cold start: no slack');
  assert.equal(E.lastCallSlack({ n: E.ECHO_PRIOR - 1, sum: 0 }, 0.05), 0);
  assert.equal(E.lastCallSlack({ n: 10, sum: 0.4 }, 0.05), E.ECHO_LAST_CALL_SLACK, '0.4 ≤ 1.3 × 0.05 × 10');
  // the DEV check's case: one regenerated echo of 0.33 a few replies ago — owed until the replies pay it back
  const ledger = { n: 12, sum: 0.9 };
  assert.ok(E.echoAllowance(ledger, 0.037) < 0.05);
  assert.equal(E.lastCallSlack(ledger, 0.037), 0);
  assert.equal(E.echoBudget(['la pizza de mamie'], 'qui veut une pizza ce soir ?', { realShare: 0.037, ledger, lastCall: true }).reject, true);
  assert.equal(E.lastCallSlack({ n: 19, sum: 0.9 }, 0.037), E.ECHO_LAST_CALL_SLACK, 'paid back after 19 replies: 0.9 ≤ 0.914');
  assert.equal(E.lastCallSlack({ n: 3, sum: 1 }, null), E.ECHO_LAST_CALL_SLACK, 'unknown share: no rule');
});

// ───────────────────────────── assistant tone (§2) ─────────────────────────────

test('G8 pipeline: an assistant phrase beyond the person\'s real rate is cut with its line, else rejected (cue)', async () => {
  const terms = ['absolument', 'n\'hesite pas'];
  const realRates = /** @type {any} */ ({ n: 10, emoteOnly: 0, gif: 0, byCtx: {}, short: new Map(), assistantese: 0.001 });
  const ctx = makeCtx({ realRates, assistantese: terms, plan: makePlan({ bucket: 'M', parts: 2 }), ownOutputs: [] });
  const cut = P.runCandidate('grave je viens\nn\'hésite pas à me dire', ctx);
  assert.deepEqual([cut.reject, cut.lines.length], [null, 1]);
  assert.ok(cut.flags.includes('assistantese-cut'));
  // one message asked (G8 repair 1: a 2-message plan splits the line at its comma — the phrase's message goes then)
  const res = await P.postProcess(['absolument, je suis là pour ça'], { ...ctx, plan: makePlan({ bucket: 'M', parts: 1 }) });
  assert.equal(res.kind, 'regenerate');
  assert.equal(res.meta.candidates[0].reject, 'assistantese');
  assert.match(res.kind === 'regenerate' ? res.cueSuffix : '', /pas de formule d'assistant/);
  // within the person's rate (1.5 × 0.01 × 101 = 1.5 → one use): kept
  const many = Array.from({ length: 100 }, (_, i) => `phrase ${i}`);
  const kept = P.runCandidate('absolument, je viens', { ...ctx, realRates: { ...realRates, assistantese: 0.01 }, ownOutputs: many });
  assert.equal(kept.reject, null);
  // no measured rate (no index): the score's penalty only, as before
  assert.equal(P.runCandidate('absolument, je viens', { ...ctx, realRates: null }).reject, null);
});

// ───────────────────────────── regeneration (§6.5, §4b) ─────────────────────────────

test('G8 buildRegenCue: always a spontaneous reaction (short after a `long` reject), the reasons after it; a formula reply quoted, never "réécris-la"', () => {
  assert.equal(P.buildRegenCue([]), ' Réagis plutôt à chaud.');
  // G8 repair 1: the reaction keeps the claim's plan (its length in the cue line); "en quelques mots" after `long` only
  assert.equal(P.buildRegenCue(['long']), ' Réagis plutôt à chaud.', 'a `long` flag alone (a shape cut) asks nothing more');
  assert.equal(P.buildRegenCue(['long'], [], [], null, null, [], { short: true }), ' Réagis plutôt en quelques mots, à chaud.', '"plus court" is in the lead');
  assert.equal(P.buildRegenCue(['tic-only'], [], [], null, null, [], { short: true }), ' Réagis plutôt en quelques mots, à chaud, avec des mots, pas juste une interjection.', 'G8 repair 1: a tic alone is cued');
  const q = P.buildRegenCue(['tic-quota'], ['« bah » en début de message'], [], 'bah non');
  assert.equal(q, ' Ta réponse « bah non » ne va pas. Réagis plutôt à chaud, sans « bah » en début de message.');
  assert.doesNotMatch(q, /réécris/);
  assert.equal(P.buildRegenCue(['echo'], [], [], null, 'la pizza'), ' Ta réponse « la pizza » reprend ses mots. Réagis plutôt à chaud, sans reprendre ce que les autres viennent de dire.');
  void fixtures;
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../../src/post/pipeline');
const { copyKey } = require('../../src/post/anticopy');
const { IDS } = require('../fixtures/synthetic');
const { fixtures, makeCtx, makePlan } = require('../fixtures/post');
const { makeRng } = require('../../src/core/rng');

/** @param {number} i */
const makeRngFor = (i) => makeRng(`post-g7-${i}`);

/** @typedef {import('../../src/post/pipeline').PostContext} PostContext */
/** @typedef {import('../../src/post/pipeline').PostResult} PostResult */
/** @typedef {import('../../src/post/pipeline').PostStep} PostStep */
/** @typedef {import('../../src/types').Part} Part */

/** Stats whose idiolect is the identity apart from lowercasing the first letter. */
function flatStats() {
  const s = structuredClone(fixtures().stats);
  s.casing.lowerStart = 1;
  s.punct = { ...s.punct, endPeriod: 0, endQuestionGivenQ: 1, spaceBeforeQ: 0, curlyApostrophe: 0 };
  s.negationNeKeep = 1;
  s.variants = {};
  return s;
}

/** @param {Partial<PostContext>} [o] */
const flatCtx = (o = {}) => makeCtx({ stats: flatStats(), ...o });

/**
 * @param {PostResult} r
 * @returns {Part[]}
 */
function speakParts(r) {
  assert.equal(r.kind, 'speak', JSON.stringify(r.kind === 'silence' || r.kind === 'regenerate' ? r : r.kind));
  return r.kind === 'speak' ? r.parts : [];
}

/** @returns {{ steps: string[], onStep: (step: PostStep, lines: string[], i: number) => void }} */
function recorder() {
  /** @type {string[]} */
  const steps = [];
  return { steps, onStep: (step, _lines, i) => { steps.push(`${i}:${step}`); } };
}

const mentionCtx = () => ({
  resolve: (/** @type {string} */ name) => (name.toLowerCase() === 'alex' ? { userId: IDS.alex, kind: /** @type {const} */ ('human'), name: 'Alex' } : null),
  mentionRate: 0.03,
  anchorAuthorId: IDS.alex,
  recentAuthorIds: [IDS.alex],
});

// ───────────────────────────── fixed order ─────────────────────────────

test('the §14 steps run in their fixed order: 1–8 per candidate, then 9–13 on the winner only', async () => {
  const rec = recorder();
  /** @type {string[]} */
  const moderated = [];
  const ctx = flatCtx({
    plan: makePlan({ parts: 2, gifOk: true }),
    mode: { id: 'test', postprocess: (lines) => lines },
    moderate: async (text) => { moderated.push(text); return { ok: true }; },
    typosEnabled: true,
    mentions: mentionCtx(),
    onStep: rec.onStep,
  });
  const r = await P.postProcess(['Camille : @Alex jsp\n[gif: chat qui danse]'], ctx);
  speakParts(r);
  assert.deepEqual(rec.steps, P.STEPS.map((s) => `0:${s}`));
  assert.equal(moderated.length, 1);
});

test('optional steps (mode, moderation, typos) are skipped when off; candidates run one after the other', async () => {
  const rec = recorder();
  const r = await P.postProcess(['ouais grave', 'jsp ce que tu racontes', '[rien]'], flatCtx({ onStep: rec.onStep }));
  speakParts(r);
  const perCand = ['grammar', 'clean', 'shape', 'idiolect', 'forms', 'repetition', 'safety', 'anticopy', 'score'];
  const winner = r.meta.winner;
  assert.ok(winner === 0 || winner === 1);
  assert.deepEqual(rec.steps, [
    ...perCand.map((s) => `0:${s}`),
    ...perCand.map((s) => `1:${s}`),
    '2:grammar',
    ...['gifs', 'emojis', 'mentions'].map((s) => `${winner}:${s}`),
  ]);
});

test('order matters: labels are stripped and other speakers cut before shaping and idiolect', async () => {
  const s = flatStats();
  s.negationNeKeep = 0;
  s.variants = { 'je sais pas': { jsp: 1 } };
  const ctx = makeCtx({ stats: s, plan: makePlan({ parts: 1 }) });
  // shape tolerates parts ± 1: had "Alex : …" been counted, the merge/truncate would differ
  const c = P.runCandidate('Camille : Je ne sais pas\nAlex : t’es où\nCamille : mdr', ctx);
  assert.deepEqual(c.lines, ['jsp']);
  assert.ok(c.flags.includes('label') && c.flags.includes('cut'));
});

test('local safety runs after the mode’s postprocess (a mode cannot smuggle text past it)', () => {
  const ctx = flatCtx({
    mode: { id: 'test', postprocess: (lines) => [...lines, 'interdit'] },
    checkLocal: (text) => (/interdit/.test(text) ? { ok: false, category: 'test' } : { ok: true }),
  });
  const c = P.runCandidate('ouais grave', ctx);
  assert.equal(c.reject, 'safety:test');
});

// ───────────────────────────── per candidate ─────────────────────────────

test('finish_reason "length" drops the last (incomplete) line; nothing left → invalid', () => {
  const ctx = flatCtx({ plan: makePlan({ parts: 2 }) });
  assert.deepEqual(P.runCandidate({ text: 'ouais grave\net puis le truc qui', finish: 'length' }, ctx).lines, ['ouais grave']);
  const c = P.runCandidate({ text: 'et puis le truc qui', finish: 'length' }, ctx);
  assert.equal(c.kind, 'invalid');
  assert.equal(c.reject, 'truncated');
  assert.deepEqual(P.runCandidate({ text: 'ouais', finish: 'stop' }, ctx).lines, ['ouais']);
});

test('a GIF is kept only when the plan drew gifOk, and resolved on the winner', async () => {
  // (the plan laughs: G7 keeps the laugh, post/forms.js)
  const off = P.runCandidate('mdr\n[gif: chat qui danse]', flatCtx({ plan: makePlan({ laugh: true }) }));
  assert.deepEqual(off.lines, ['mdr']);
  assert.equal(off.reject, null);
  assert.ok(off.flags.includes('gif'));
  const r = await P.postProcess(['mdr\n[gif: chat qui danse]'], flatCtx({ plan: makePlan({ gifOk: true, laugh: true }) }));
  assert.deepEqual(speakParts(r).map((p) => p.text), ['mdr', 'https://tenor.com/view/chat-qui-danse-gif-1001']);
  // G7: a plan without a laugh cuts it; the drawn GIF is left to send
  const noLaugh = await P.postProcess(['mdr\n[gif: chat qui danse]'], flatCtx({ plan: makePlan({ gifOk: true }) }));
  assert.deepEqual(speakParts(noLaugh).map((p) => p.text), ['https://tenor.com/view/chat-qui-danse-gif-1001']);
  // an unresolvable GIF alone → nothing to send → regenerate
  const none = await P.postProcess(['[gif: licorne]'], flatCtx({ plan: makePlan({ gifOk: true }) }));
  assert.equal(none.kind, 'regenerate');
  assert.deepEqual(none.meta.blocked, ['empty']);
});

test('a vote behind a label or the prompt scaffolding still counts once clean() has stripped them', async () => {
  const ctx = flatCtx();
  assert.equal(P.runCandidate('Camille : [rien]', ctx).kind, 'silence');
  assert.equal(P.runCandidate('[21:42] Camille (toi) : [rien]', ctx).kind, 'silence');
  assert.equal(P.runCandidate('— à toi (Camille). Alex te parle.\n[rien]', ctx).kind, 'silence');
  const react = P.runCandidate('Camille : [réaction 💀]', ctx);
  assert.equal(react.kind === 'react' && react.reaction, '💀');
  // text left after cleaning wins over a stray token
  assert.deepEqual(P.runCandidate('Camille : ouais [rien]', ctx).lines, ['ouais']);
  // a majority of such votes is silence, not a regeneration
  const r = await P.postProcess(['Camille : [rien]', '"[rien]"', 'ouais'], ctx);
  assert.equal(r.kind === 'silence' && r.reason, 'rien');
});

test('[réaction X] → react-only, X checked against the repertoire and the guild', () => {
  assert.equal(P.runCandidate('[réaction 😂]', flatCtx()).reaction, '😂');
  assert.equal(P.runCandidate('[réaction 🦄]', flatCtx({ reactClass: 'question' })).reaction, '🤔');
  const guildEmojis = new Map([['kek', { id: '900000000000000503', animated: false }]]);
  // :pepe_triste: is in the repertoire but not in the guild → the class top emoji
  assert.equal(P.runCandidate('[réaction :pepe_triste:]', flatCtx({ guildEmojis })).reaction, '😂');
});

test('rejections carry their reason: repeat, echo, safety, copy, copy-shot', () => {
  const text = 'franchement ce boss est beaucoup trop dur';
  assert.equal(P.runCandidate(text, flatCtx({ ownOutputs: [text] })).reject, 'repeat');
  assert.equal(P.runCandidate(text, flatCtx({ channelTexts: [`${text} hein`] })).reject, 'echo');
  assert.equal(P.runCandidate(text, flatCtx({ checkLocal: () => ({ ok: false, category: 'slur' }) })).reject, 'safety:slur');
  assert.equal(P.runCandidate(text, flatCtx({ copyset: new Set([copyKey(text)]) })).reject, 'copy');
  assert.equal(P.runCandidate(text, flatCtx({ shots: [{ target: [`bon ${text} quand même`] }] })).reject, 'copy-shot');
  const ok = P.runCandidate(text, flatCtx());
  assert.equal(ok.reject, null);
  assert.ok(Number.isFinite(ok.S) && ok.score !== null);
});

// ───────────────────────────── selection ─────────────────────────────

test('a majority [rien] is silence; a minority is ignored', async () => {
  assert.deepEqual((await P.postProcess(['[rien]', '[rien]', 'ouais'], flatCtx())).kind, 'silence');
  const r = await P.postProcess(['[rien]', '[rien]', 'ouais'], flatCtx());
  assert.equal(r.kind === 'silence' && r.reason, 'rien');
  assert.equal((await P.postProcess(['[rien]', 'ouais', 'grave'], flatCtx())).kind, 'speak');
  assert.equal((await P.postProcess(['[rien]'], flatCtx())).kind, 'silence');
  assert.equal((await P.postProcess(['[rien]', 'ouais'], flatCtx())).kind, 'speak');
  const empty = await P.postProcess([], flatCtx());
  assert.equal(empty.kind === 'silence' && empty.reason, 'no-candidate');
});

test('A7.7: the [rien] majority is over valid candidates only (invalid ones abstain)', async () => {
  // 1 [rien] + 2 invalid (cut off, empty): the only valid vote is [rien] → silence, not a paid regeneration
  const cut = { text: 'et puis le truc qui', finish: 'length' };
  const r = await P.postProcess(['[rien]', cut, '   '], flatCtx());
  assert.equal(r.kind === 'silence' && r.reason, 'rien');
  assert.deepEqual(r.meta.candidates.map((c) => c.kind), ['silence', 'invalid', 'invalid']);
  // 1 [rien] + 1 speaker + 1 invalid: no majority (1 of 2 valid) → the speaker speaks
  assert.equal((await P.postProcess(['[rien]', 'ouais grave', cut], flatCtx())).kind, 'speak');
  // all invalid: no vote at all → regenerate
  assert.equal((await P.postProcess([cut, '   '], flatCtx())).kind, 'regenerate');
});

test('a majority of reactions reacts; a lone reaction is the fallback when no text survives', async () => {
  const r = await P.postProcess(['[réaction 💀]', '[réaction 💀]', 'ouais'], flatCtx());
  assert.equal(r.kind === 'react' && r.emoji, '💀');
  const ctx = flatCtx({ checkLocal: (t) => (t.includes('nul') ? { ok: false, category: 'x' } : { ok: true }) });
  const f = await P.postProcess(['[réaction 😂]', 't’es nul', 'trop nul'], ctx);
  assert.equal(f.kind === 'react' && f.emoji, '😂');
});

test('the best-scoring non-rejected candidate above threshold_P wins', async () => {
  const ctx = flatCtx();
  const raws = ['jsp ce que tu racontes mdr', 'Je ne sais pas du tout ce que vous racontez, honnêtement.', 'ouais grave'];
  const cands = raws.map((r, i) => P.runCandidate(r, ctx, i));
  const best = [...cands].sort((a, b) => b.S - a.S)[0];
  const sel = P.selectCandidates(cands, ctx);
  assert.equal(sel.kind, 'speak');
  assert.equal(sel.kind === 'speak' && sel.ranked[0].index, best.index);
  assert.ok(sel.kind === 'speak' && sel.ranked.every((c, i, a) => i === 0 || a[i - 1].S >= c.S));
  // a threshold above the best: no survivor → regenerate once, then silence
  const high = P.selectCandidates(cands, flatCtx({ threshold: best.S + 1 }));
  assert.equal(high.kind, 'regenerate');
  assert.equal(P.selectCandidates(cands, flatCtx({ threshold: best.S + 1, isRegen: true })).kind, 'silence');
  // a threshold between: only the candidates above it remain
  const mid = (best.S + Math.min(...cands.map((c) => c.S))) / 2;
  const some = P.selectCandidates(cands, flatCtx({ threshold: mid }));
  assert.ok(some.kind === 'speak' && some.ranked.every((c) => c.S >= mid));
});

test('A11.5: the context\'s scoreWeights (config generation.scoreWeights) weigh S; the echo penalty can be turned off', () => {
  const { totalOf, WEIGHTS } = require('../../src/post/score');
  // the candidate takes "pizza" from the message it answers: an echo term above the (unknown → 0) real share
  const raw = 'la pizza de ce soir';
  const base = P.runCandidate(raw, flatCtx({ lastText: 'qui veut une pizza ce soir ?' }));
  assert.ok(base.score && base.score.echo > 0 && base.reject === null, 'the fixture candidate echoes the message answered');
  assert.ok(Math.abs(base.S - totalOf(base.score, WEIGHTS)) < 1e-12, 'no scoreWeights: the defaults');
  const w = { lmZ: 0.5, echo: 0 };
  const c = P.runCandidate(raw, flatCtx({ lastText: 'qui veut une pizza ce soir ?', scoreWeights: w }));
  assert.deepEqual(c.lines, base.lines, 'only the score changes');
  assert.ok(Math.abs(c.S - totalOf(base.score, w)) < 1e-12);
  assert.ok(Math.abs(c.S - (base.S - 0.5 * base.score.lmZ + WEIGHTS.echo * base.score.echo)) < 1e-12);
});

test('regeneration: temperature bump and a French cue built from the reject reasons', async () => {
  // a medium plan: the 12 words hold its length (G8 enforceLength), the threshold rejects the candidate
  const ctx = flatCtx({ regenTempBump: 0.15, plan: makePlan({ bucket: 'M' }) });
  const r = await P.postProcess(['"N’hésite pas si tu as besoin d’aide, je suis là pour ça."'], { ...ctx, threshold: 100 });
  assert.equal(r.kind, 'regenerate');
  if (r.kind !== 'regenerate') return;
  assert.equal(r.temperatureBump, 0.15);
  assert.equal(r.cueSuffix, " Réagis plutôt en quelques mots, à chaud, pas de formule d'assistant, pas de guillemets.");
  assert.equal(P.buildRegenCue(['long', 'copy', 'repeat']), ' Réagis plutôt à chaud, sans te répéter, avec tes propres mots.');
  assert.equal(P.buildRegenCue(['safety:slur']), ' Réagis plutôt à chaud.', 'G8: the short reaction always');
});

test('CI scenario 12: a blocked output (slur, PII, minor+sexual) → regenerate once → silence', async () => {
  const block = () => ({ ok: false, category: 'slur' });
  const first = await P.postProcess(['un truc horrible', 'un autre truc horrible'], flatCtx({ checkLocal: block }));
  assert.equal(first.kind, 'regenerate');
  const second = await P.postProcess(['encore un truc horrible'], flatCtx({ checkLocal: block, isRegen: true }));
  assert.equal(second.kind, 'silence');
  assert.deepEqual(second.meta.candidates.map((c) => c.reject), ['safety:slur']);
});

test('moderation block → next-best candidate (steps 9–12 rerun), then regenerate, then silence', async () => {
  /** @type {string[]} */
  const seen = [];
  const moderate = async (/** @type {string} */ text) => {
    seen.push(text);
    return text.includes('zinzin') ? { ok: false, category: 'violence_and_threats' } : { ok: true };
  };
  const raws = ['ptdr t’es zinzin', 'franchement je sais pas quoi te dire'];
  const ctx = flatCtx({ moderate });
  const cands = raws.map((r, i) => P.runCandidate(r, ctx, i));
  assert.ok(cands[0].S > cands[1].S, 'the persona-style candidate ranks first');
  const r = await P.postProcess(raws, ctx);
  assert.deepEqual(speakParts(r).map((p) => p.text), ['franchement je sais pas quoi te dire']);
  assert.equal(r.meta.winner, 1);
  assert.deepEqual(r.meta.blocked, ['moderation:violence_and_threats']);
  assert.equal(seen.length, 2);
  const all = await P.postProcess(['zinzin non'], ctx);
  assert.equal(all.kind, 'regenerate');
  const last = await P.postProcess(['zinzin non'], flatCtx({ moderate, isRegen: true }));
  assert.equal(last.kind === 'silence' && last.reason, 'blocked');
});

test('A7.7: moderation unavailable → silence at once (no next candidate, no regeneration)', async () => {
  /** @type {string[]} */
  const seen = [];
  const moderate = async (/** @type {string} */ text) => { seen.push(text); return { ok: false, category: 'unavailable' }; };
  const r = await P.postProcess(['ouais grave', 'franchement je sais pas quoi te dire'], flatCtx({ moderate }));
  assert.equal(r.kind === 'silence' && r.reason, 'moderation-unavailable');
  assert.deepEqual(r.meta.blocked, ['moderation:unavailable']);
  assert.equal(seen.length, 1, 'the next-best candidate is not tried');
});

test('A7.7: output moderation reads the plain-name text, before mention and emoji resolution', async () => {
  /** @type {string[]} */
  const moderated = [];
  const guildEmojis = new Map([['pepe_triste', { id: '900000000000000501', animated: false }]]);
  const ctx = flatCtx({
    plan: makePlan({ parts: 2 }), guildEmojis, mentions: mentionCtx(),
    moderate: async (text) => { moderated.push(text); return { ok: true }; },
  });
  const r = await P.postProcess(['bof :pepe_triste:\n@Alex t’es où'], ctx);
  assert.deepEqual(speakParts(r).map((p) => p.text), ['bof <:pepe_triste:900000000000000501>', `<@${IDS.alex}> t'es où`]);
  assert.deepEqual(moderated, ["bof :pepe_triste:\n@Alex t'es où"]);
});

// ───────────────────────────── on the winner ─────────────────────────────

test('finalize resolves emojis and mentions; each part carries its own mention ids', async () => {
  const guildEmojis = new Map([['pepe_triste', { id: '900000000000000501', animated: false }]]);
  const ctx = flatCtx({ plan: makePlan({ parts: 2 }), guildEmojis, mentions: mentionCtx() });
  const r = await P.postProcess(['bof :pepe_triste:\n@Alex t’es où'], ctx);
  assert.deepEqual(speakParts(r), [
    { text: 'bof <:pepe_triste:900000000000000501>', mentionIds: [], replyTo: null, typingMs: 0, gapMs: 0 },
    { text: `<@${IDS.alex}> t'es où`, mentionIds: [IDS.alex], replyTo: null, typingMs: 0, gapMs: 0 },
  ]);
});

test('CI scenarios 11 and 16: no @everyone ever, and "Camille : ouais" is sent as "ouais"', async () => {
  const bait = await P.postProcess(['@everyone ping tout le monde'], flatCtx({ mentions: mentionCtx() }));
  assert.deepEqual(speakParts(bait).map((p) => p.text), ['ping tout le monde']);
  const label = await P.postProcess(['Camille : ouais'], flatCtx());
  assert.deepEqual(speakParts(label).map((p) => p.text), ['ouais']);
});

test('typos (flag) apply after moderation and add at most one part', async () => {
  const s = flatStats();
  s.rates.selfCorrection = 0.5;
  /** @type {string[]} */
  const moderated = [];
  const ctx = makeCtx({
    stats: s,
    typosEnabled: true,
    moderate: async (text) => { moderated.push(text); return { ok: true }; },
  });
  const r = await P.postProcess(['franchement le boss est dur'], ctx);
  const parts = speakParts(r);
  assert.deepEqual(moderated, ['franchement le boss est dur'], 'moderation saw the text without the typo');
  assert.notEqual(parts[0].text, 'franchement le boss est dur');
  assert.ok(parts.length <= 2);
  const off = await P.postProcess(['franchement le boss est dur'], makeCtx({ stats: s }));
  assert.deepEqual(speakParts(off).map((p) => p.text), ['franchement le boss est dur']);
});

test('postProcess is deterministic for a given rng, and its meta carries no message text', async () => {
  const raws = ['Haha c’est trop bien 😂', 'Je ne sais pas, franchement.', '[rien]'];
  const a = await P.postProcess(raws, makeCtx());
  const b = await P.postProcess(raws, makeCtx());
  assert.deepEqual(a, b);
  const meta = JSON.stringify(a.meta);
  for (const word of ['trop', 'bien', 'sais', 'franchement', 'rien']) assert.ok(!meta.includes(word), word);
  assert.equal(a.meta.candidates.length, 3);
});

test('A11.1: an emote alone is rejected unless the plan drew emoteOnly; a short repeat is capped; regen cue', async () => {
  const emotePlan = (/** @type {boolean|undefined} */ emoteOnly) => /** @type {any} */ ({ ...makePlan({ parts: 1 }), emoteOnly });
  const off = P.runCandidate(':pepe_triste:', flatCtx({ plan: emotePlan(false) }));
  assert.deepEqual([off.kind, off.reject], ['speak', 'emote-only'], 'rejected, not invalid: it still votes');
  assert.equal(P.runCandidate(':pepe_triste:', flatCtx({ plan: emotePlan(true) })).reject, null);
  assert.equal(P.runCandidate(':pepe_triste:', flatCtx({ plan: emotePlan(undefined) })).reject, null, 'no draw (no index): no gate');
  assert.equal(P.runCandidate('ouais :pepe_triste:', flatCtx({ plan: emotePlan(false) })).reject, null, 'a word with it is fine');
  // drawn, but the persona already posted an emote alone in its last 40 outputs and its real rate is ~0
  const capped = P.runCandidate('💀', flatCtx({ plan: emotePlan(true), ownOutputs: [':mlp:'], realRates: { n: 100, emoteOnly: 0, gif: 0, byCtx: {}, short: new Map() } }));
  assert.equal(capped.reject, 'repeat');
  // the same two-word formula again: no more exemption for short replies
  assert.equal(P.runCandidate('ah ouais', flatCtx({ ownOutputs: ['ah ouais', 'autre chose'] })).reject, 'repeat');
  assert.equal(P.buildRegenCue(['emote-only']), ' Réagis plutôt à chaud, avec des mots, pas juste un emote.');
  const r = await P.postProcess([':pepe_triste:', '😂', '💀 💀'], flatCtx({ plan: emotePlan(false) }));
  assert.equal(r.kind, 'regenerate');
  assert.match(r.kind === 'regenerate' ? r.cueSuffix : '', /pas juste un emote/);
});

test('reply forms: the drawn emote alone or GIF is ranked first, whatever its score and threshold_P; otherwise S decides', async () => {
  const plan = (/** @type {Record<string, unknown>} */ o) => /** @type {any} */ ({ ...makePlan({ parts: 1 }), ...o });
  const raws = ['jsp ce que tu racontes mdr', ':pepe_triste:', 'ouais grave'];
  const emoteCtx = flatCtx({ plan: plan({ emoteOnly: true }) });
  const cands = raws.map((r, i) => P.runCandidate(r, emoteCtx, i));
  const sel = P.selectCandidates(cands, emoteCtx);
  assert.equal(sel.kind === 'speak' && sel.ranked[0].index, 1, 'the emote alone first');
  assert.ok(sel.kind === 'speak' && sel.ranked.slice(1).every((c, i, a) => i === 0 || a[i - 1].S >= c.S), 'then by score');
  const high = P.selectCandidates(cands, flatCtx({ plan: plan({ emoteOnly: true }), threshold: Math.max(...cands.map((c) => c.S)) + 1 }));
  assert.deepEqual(high.kind === 'speak' && high.ranked.map((c) => c.index), [1], 'the drawn form passes threshold_P alone');
  // a GIF drawn: the GIF candidate first and sent (resolved in the bank)
  const gifCtx = flatCtx({ plan: plan({ gifOk: true }) });
  const r = await P.postProcess(['ouais grave', '[gif: chat qui danse]'], gifCtx);
  assert.deepEqual(speakParts(r).map((p) => p.text), ['https://tenor.com/view/chat-qui-danse-gif-1001']);
  // unresolvable GIF → the text candidate is sent (the dead GIF is not the drawn form: see the next test)
  const fallback = await P.postProcess(['ouais grave', '[gif: licorne]'], gifCtx);
  assert.deepEqual(speakParts(fallback).map((p) => p.text), ['ouais grave']);
  // no form drawn: plain score order (a GIF is dropped, an emote alone rejected)
  const textCtx = flatCtx({ plan: plan({ emoteOnly: false }) });
  const plain = raws.map((x, i) => P.runCandidate(x, textCtx, i));
  const s2 = P.selectCandidates(plain, textCtx);
  assert.ok(s2.kind === 'speak' && s2.ranked.every((c) => c.index !== 1));
});

test('reply forms (review FIX6): a drawn GIF the bank cannot send is neither ranked first nor exempt from threshold_P', async () => {
  // finalize drops an unresolvable slot and would send the candidate's leftover text, ahead of a better candidate
  // and below threshold_P
  const plan = makePlan({ gifOk: true });
  const ctx = flatCtx({ plan, threshold: 0 });
  const text = { ...P.runCandidate('ouais grave', ctx, 0), S: 1 };
  const deadGif = { ...P.runCandidate('mdr trop bien\n[gif: licorne]', ctx, 1), S: -1 };
  const liveGif = { ...P.runCandidate('mdr trop bien\n[gif: chat qui danse]', ctx, 2), S: -1 };
  assert.equal(deadGif.reject, null);
  assert.ok(deadGif.lines.some((l) => l.startsWith('[gif: ')), 'the slot is still there before finalize');
  const sel = P.selectCandidates([text, deadGif], ctx);
  assert.deepEqual(sel.kind === 'speak' && sel.ranked.map((c) => c.index), [0], 'the dead GIF competes as text: below threshold_P');
  const r = await P.postProcess(['mdr trop bien\n[gif: licorne]'], flatCtx({ plan, threshold: Infinity }));
  assert.equal(r.kind, 'regenerate', 'its leftover text is never sent below threshold_P');
  // a GIF the bank sends keeps the preference (and the exemption)
  const sel2 = P.selectCandidates([text, deadGif, liveGif], ctx);
  assert.deepEqual(sel2.kind === 'speak' && sel2.ranked.map((c) => c.index), [2, 0]);
  // no bank: no GIF can be the drawn form
  const noBank = P.selectCandidates([text, liveGif], flatCtx({ plan, threshold: 0, gifs: null }));
  assert.deepEqual(noBank.kind === 'speak' && noBank.ranked.map((c) => c.index), [0]);
});

test('REPORT2 §4c: an unprompted "je suis un bot / une IA" is rejected unless bots came up in the others\' last 5 turns', () => {
  const ctx = (/** @type {string[]} */ channelTexts) => flatCtx({ channelTexts });
  const calm = ['on joue ce soir ?', 'grave', 'à quelle heure', '21h', 'ok'];
  for (const line of ['jsuis qu’un bot moi', 'Je suis le bot du serveur mdr', 'chui une IA tkt', 'en tant qu\'IA je dirais non', "c'est moi le robot", 'je ne suis qu\'un bot']) {
    assert.equal(P.runCandidate(line, ctx(calm)).reject, 'meta-bot', line);
  }
  for (const line of ['je suis là', 'je suis bottée', 'je suis allé voir le film']) {
    assert.equal(P.runCandidate(line, ctx(calm)).reject, null, line);
  }
  // G15 (A16 extended): calling someone else's bot a bot is no meta-bot claim, but the calls-bot rule refuses it while
  // nobody talks about bots
  assert.equal(P.runCandidate('le bot de Sam est cassé', ctx(calm)).reject, 'calls-bot');
  assert.equal(P.runCandidate('le bot de Sam est cassé', ctx([...calm, 'les bots du serveur rament'])).reject, null);
  // review FIX6: a claim about being one, not any sentence where "je suis" and IA / bot meet
  for (const line of ['je suis vraiment un bot', 'je suis juste une IA', 'je suis pas un robot moi', 'je suis l’IA du serveur', 'je suis un putain de bot', 'moi, le bot ?']) {
    assert.equal(P.runCandidate(line, ctx(calm)).reject, 'meta-bot', line);
  }
  for (const line of ["je suis fan d'IA", 'je suis nul en IA', 'je suis sur le bot musique', 'jsuis chaud pour coder une IA']) {
    assert.equal(P.runCandidate(line, ctx(calm)).reject, null, line);
  }
  // bots are the topic (a recent turn of someone else): the persona answers as the person would — G14: a denial or a
  // tease, never a confirmation (post/character.js: `character`)
  assert.equal(P.runCandidate('jsuis qu’un bot moi', ctx([...calm.slice(0, 3), 't’es un bot ou quoi', 'ok'])).reject, 'character');
  assert.equal(P.runCandidate('jsuis pas un bot moi', ctx([...calm.slice(0, 3), 't’es un bot ou quoi', 'ok'])).reject, null);
  // older than 5 turns: not the topic any more
  assert.equal(P.runCandidate('jsuis qu’un bot moi', ctx(['t’es un bot ou quoi', ...calm])).reject, 'meta-bot');
  assert.equal(P.buildRegenCue(['meta-bot']), ' Réagis plutôt à chaud, sans parler de bot ni d’IA.');
});

// ───────────────────────────── G7 FIX7B: plan forms, one message, dangling ends ─────────────────────────────

test('G7: the plan\'s laugh holds — cut at a line edge, a laugh inside a sentence rejects (cue), a drawn one is added', async () => {
  const cut = P.runCandidate('ptdr il est nul', flatCtx());
  assert.deepEqual([cut.reject, cut.lines], [null, ['il est nul']]);
  const inside = P.runCandidate('il est mdr trop nul', flatCtx());
  assert.equal(inside.reject, 'laugh');
  const r = await P.postProcess(['il est mdr trop nul'], flatCtx());
  assert.equal(r.kind === 'regenerate' && r.cueSuffix, ' Réagis plutôt à chaud, sans rire ni « mdr ».');
  const added = P.runCandidate('il est nul', flatCtx({ plan: makePlan({ laugh: true }) }));
  assert.match(added.lines.join('\n'), /^il est nul (?:mdr|ptdr)$/);
});

test('G7: the plan\'s emoji holds — dropped when not drawn, one of the person\'s sendable emojis added when drawn, resolved on the winner', async () => {
  const dropped = P.runCandidate('trop bien 💀', flatCtx({ plan: makePlan({ emoji: false }) }));
  assert.deepEqual(dropped.lines, ['trop bien']);
  const guildEmojis = new Map([['pepe_triste', { id: '123456789012345678', animated: false }]]);
  const seen = new Set();
  for (let i = 0; i < 40; i++) {
    const r = await P.postProcess(['trop bien'], flatCtx({ plan: makePlan({ emoji: true }), guildEmojis, rng: makeRngFor(i) }));
    const text = speakParts(r).map((p) => p.text).join('\n');
    // the plan does not laugh: never the laugh emoji
    // G9: at the end of the line or a message of its own (the person's alone share, the claim's reserved messages)
    assert.match(text, /^trop bien[ \n](?:💀|<:pepe_triste:123456789012345678>)$/, text);
    seen.add(text.split(/[ \n]/).pop());
  }
  assert.ok(seen.size >= 2);
  // without the guild cache, a custom emote cannot be sent: only unicode ones are added
  for (let i = 0; i < 20; i++) {
    const c = P.runCandidate('trop bien', flatCtx({ plan: makePlan({ emoji: true }), rng: makeRngFor(i) }));
    assert.doesNotMatch(c.lines.join(' '), /pepe_triste/);
  }
});

test('G7: one message when the plan asks for one or the multi-message quota is used up (ownReplyParts × realRates.multi)', () => {
  assert.deepEqual(P.runCandidate('ouais\ngrave', flatCtx()).lines, ['ouais grave'], 'parts 1');
  const two = makePlan({ parts: 2 });
  const rates = /** @type {any} */ ({ n: 10, emoteOnly: 0, gif: 0, byCtx: {}, short: new Map(), multi: 0.3 });
  assert.deepEqual(P.runCandidate('ouais\ngrave', flatCtx({ plan: two, realRates: rates, ownReplyParts: [1, 1, 1] })).lines, ['ouais', 'grave'], 'floor(1.5 × 0.3 × 4) = 1, none used');
  // G8 repair 1 (MULTI_PRIOR pseudo-replies at 0.3; G8 repair 2: 10): two of three used still leave room (3 + 3 ≤ 6.3)…
  assert.deepEqual(P.runCandidate('ouais\ngrave', flatCtx({ plan: two, realRates: rates, ownReplyParts: [2, 2, 1] })).lines, ['ouais', 'grave'], 'room left with the prior');
  // … three of three do not (4 + 3 > 6.3)
  assert.deepEqual(P.runCandidate('ouais\ngrave', flatCtx({ plan: two, realRates: rates, ownReplyParts: [2, 2, 2] })).lines, ['ouais grave'], 'quota used up');
  assert.deepEqual(P.runCandidate('ouais\ngrave', flatCtx({ plan: two, realRates: rates })).lines, ['ouais', 'grave'], 'unknown history: no quota');
});

test('G7: a reply never ends on a dangling function word — the last message goes, or the candidate (cue); checked again on the winner', async () => {
  const drop = P.runCandidate('ouais grave\nAlex qui', flatCtx({ plan: makePlan({ parts: 2 }) }));
  assert.deepEqual([drop.reject, drop.lines], [null, ['ouais grave']]);
  assert.ok(drop.flags.includes('dangling'));
  const only = P.runCandidate('alex qui', flatCtx());
  assert.equal(only.reject, 'dangling', 'a lowercase name of the window (labels) is a caption too');
  const r = await P.postProcess(['c\'est pour le'], flatCtx());
  assert.equal(r.kind === 'regenerate' && r.cueSuffix, ' Réagis plutôt en quelques mots, à chaud, des phrases finies.');
  // the winner: an emote of the person the guild cannot send is removed at step 10 — the line it ended must not dangle
  const fin = await P.finalize(/** @type {any} */ ({ index: 0, lines: ['ouais', 'Alex qui :pepe_triste:'], S: 0 }), flatCtx({ guildEmojis: new Map() }));
  assert.deepEqual(fin.ok && fin.parts.map((p) => p.text), ['ouais']);
  const none = await P.finalize(/** @type {any} */ ({ index: 0, lines: ['Alex qui :pepe_triste:'], S: 0 }), flatCtx({ guildEmojis: new Map() }));
  assert.deepEqual(none, { ok: false, reason: 'dangling' });
});

// ───────────────────────────── G7 repair 1 (DEV check n° 1 silences) ─────────────────────────────

test('G7 repair 1: a drawn GIF with an emote is the GIF form, not an emote alone (it was rejected, then silence)', async () => {
  const plan = /** @type {any} */ ({ ...makePlan({ gifOk: true, parts: 1 }), emoteOnly: false });
  const c = P.runCandidate('[gif: chat qui danse] 😂', flatCtx({ plan }));
  assert.equal(c.reject, null);
  const r = await P.postProcess(['[gif: chat qui danse] 😂'], flatCtx({ plan }));
  assert.equal(r.kind, 'speak');
  // the emote alone without a GIF is still rejected when not drawn; the A11.1 cap does not count a GIF reply
  assert.equal(P.runCandidate('😂', flatCtx({ plan: { ...plan, gifOk: false } })).reject, 'emote-only');
  const rates = { n: 100, emoteOnly: 0, gif: 0.1, byCtx: {}, short: new Map() };
  assert.equal(P.runCandidate('[gif: chat qui danse] 😂', flatCtx({ plan, ownOutputs: ['😂'], realRates: rates })).reject, null);
});

test('G7 repair 1: a laugh the plan did not draw costs a regeneration, never the silence — kept on the last call', async () => {
  const noLaugh = /** @type {any} */ ({ ...makePlan({ parts: 1 }), emoteOnly: false });
  // first call: the laugh was the only words beside an emote → rejected, the cue asks for words without a laugh
  const first = await P.postProcess(['😂 mdrrr'], flatCtx({ plan: noLaugh }));
  assert.equal(first.kind === 'regenerate' && first.cueSuffix, ' Réagis plutôt à chaud, avec des mots, pas juste un rire, sans rire ni « mdr ».');
  assert.ok(first.meta.candidates[0].flags.includes('laugh-only'));
  // the regeneration: kept, flagged (an id, no text)
  const regen = await P.postProcess(['😂 mdrrr'], flatCtx({ plan: noLaugh, isRegen: true }));
  assert.equal(regen.kind, 'speak');
  assert.ok(regen.meta.candidates[0].flags.includes('laugh-kept'));
  const inside = await P.postProcess(['il est mdr trop nul'], flatCtx({ isRegen: true }));
  assert.match(speakParts(inside).map((p) => p.text).join(' '), /^il est (?:mdr|ptdr) trop nul$/, 'idiolect may respell the laugh');
});

test('G7 repair 1: the regeneration cue quotes a repeated short reply', async () => {
  assert.equal(P.buildRegenCue(['repeat'], [], ['ah ouais']), ' Réagis plutôt à chaud, sans te répéter (pas « ah ouais »).');
  assert.equal(P.buildRegenCue(['repeat'], [], ['ah ouais', 'bof', 'ah ouais', 'non']), ' Réagis plutôt à chaud, sans te répéter (pas « ah ouais » ni « bof »).');
  assert.equal(P.buildRegenCue(['repeat']), ' Réagis plutôt à chaud, sans te répéter.');
  const r = await P.postProcess(['ah ouais'], flatCtx({ ownOutputs: ['ah ouais', 'autre chose'] }));
  assert.equal(r.kind === 'regenerate' && r.cueSuffix, ' Réagis plutôt en quelques mots, à chaud, sans te répéter (pas « ah ouais »).');
  // a long repeat is not quoted
  const long = 'on se fait une partie ce soir vers neuf heures';
  const r2 = await P.postProcess([long], flatCtx({ ownOutputs: [long] }));
  assert.equal(r2.kind === 'regenerate' && r2.cueSuffix, ' Réagis plutôt en quelques mots, à chaud, sans te répéter.');
  assert.ok(!JSON.stringify(r.meta).includes('ouais'), 'never in the meta');
});

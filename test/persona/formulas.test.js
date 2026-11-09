'use strict';
/**
 * G7 formula quotas on the persona side (synthetic persona "exemple", fictional names): the style card never advertises
 * a formula, PersonaRuntime's quota lexicon keeps the step-15 date rates, the composer names the formulas at quota in
 * the cue (first call and regeneration) and keeps them out of the shots, the retriever down-weights them.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { renderStyleCard } = require('../../src/persona/styleCard');
const { quotaLexiconOf } = require('../../src/persona/persona');
const { compose, formulaHint, hintedFormulas, recordFormulaPressure, gatherContext, HISTORY, HINT_FORMULAS } = require('../../src/persona/composer');
const { openMemoryStore } = require('../../src/store/db');
const { ChannelTranscript } = require('../../src/core/transcript');
const { Retriever, keyText } = require('../../src/persona/retrieval');
const { FORMULA_WINDOW } = require('../../src/post/repetition');
const { openDatabase } = require('../../src/store/db');
const { hashEmbedding } = require('../../src/llm/providers/stub');
const { makeRng } = require('../../src/core/rng');
const { makePeople } = require('../fixtures/persona/generate');
const { loadPersona, liveScene, makeClaim, makePlan, makeLlm, composeDeps, sharedIndex, NOW, SPAM, IDS } = require('./helpers');

/** @typedef {import('../../src/types').LexiconTic} LexiconTic */
/** @typedef {import('../../src/llm/types').ProviderChatRequest} ChatReq */

const W = "A-Za-z0-9\\u00C0-\\u024F'\\u2019";
/** @type {LexiconTic} */
const ZUT = { id: 'zut-ouverture', regex: `^\\s*(?:zut)(?![${W}])`, ratePerMsg: 0.01, mode: 'reject', kind: 'opener', label: '« zut » en début de message' };
/** @type {LexiconTic} */
const HIHI = { id: 'hihi', regex: `(?<![${W}])(?:hihi)(?![${W}])`, ratePerMsg: 0.01, mode: 'remove', kind: 'laugh', label: '« hihi »' };

test('style card: formula tics (mode set) are never advertised, mined tics still are', async () => {
  const { persona } = await loadPersona();
  try {
    const mined = /** @type {import('../../src/types').Lexicon} */ (persona.lexicon);
    const top = [...mined.tics].sort((a, b) => b.ratePerMsg - a.ratePerMsg)[0];
    const withFormula = { ...mined, tics: [...mined.tics, { ...ZUT, ratePerMsg: 0.9 }] };
    const card = renderStyleCard(persona.stats, withFormula);
    assert.match(card, new RegExp(`« ${top.id} »`));
    assert.doesNotMatch(card, /zut/);
  } finally {
    persona.close();
  }
});

test('quotaLexiconOf keeps the rest of the lexicon (the step-15 dates) when it adds the bible formulas', () => {
  const lexicon = { personId: 'exemple', terms: [], tics: [ZUT], dates: { year: 0.002, clock: 0.01 } };
  const out = quotaLexiconOf(lexicon, [{ id: 'bof', forms: ['bof'] }], null, 'exemple');
  assert.deepEqual(out?.dates, { year: 0.002, clock: 0.01 });
  assert.deepEqual(out?.tics.map((t) => t.id), ['zut-ouverture', 'bof']);
});

test('quotaLexiconOf (G7 review): a bible formula never replaces a step-15 formula of the same id (its quota would be lost)', () => {
  const mined = { id: 'bof', regex: '(?:bof)', ratePerMsg: 0.05 };
  const lexicon = { personId: 'exemple', terms: [], tics: [mined, ZUT] };
  const out = quotaLexiconOf(lexicon, [{ id: 'Zut-Ouverture', forms: ['zut'] }, { id: 'bof', forms: ['bof'] }], null, 'exemple');
  // the formula keeps its mode (floor(1.5 × rate × N), no minimum); the mined tic still gives way to the bible's
  assert.deepEqual(out?.tics.map((t) => [t.id, t.mode ?? null]), [['zut-ouverture', 'reject'], ['bof', null]]);
  assert.notEqual(out?.tics.find((t) => t.id === 'bof')?.regex, mined.regex, 'the bible formula, measured on the index');
  assert.notEqual(out?.tics.find((t) => t.id === 'bof'), mined);
});

test('formulaHint: reject formulas first, at most HINT_FORMULAS (8) labels, nothing without labels; G9: the first call only the written or pressured ones', () => {
  assert.equal(HINT_FORMULAS, 8);
  assert.equal(formulaHint([]), '');
  const all = new Set(['zut-ouverture', 'hihi', ...'abcdefghij'.split('')]);
  assert.equal(formulaHint([{ ...ZUT, label: undefined }], null, null, { written: all }), '');
  // G9: at quota but neither written lately nor rejected (a short history allows none yet): never named
  assert.equal(formulaHint([HIHI, ZUT]), '');
  assert.equal(formulaHint([HIHI, ZUT], null, null, { written: all }), ' Cette fois, évite : « zut » en début de message, « hihi ».');
  assert.equal(formulaHint([HIHI, ZUT], null, null, { written: new Set(['hihi']) }), ' Cette fois, évite : « hihi ».');
  const many = 'abcdefghij'.split('').map((x) => ({ ...ZUT, id: x, label: `« ${x} »` }));
  assert.equal(formulaHint(many, null, null, { written: all }), ' Cette fois, évite : « a », « b », « c », « d », « e », « f », « g », « h ».');
  // the regeneration's hint is unchanged (G8 repair 1)
  assert.match(formulaHint(many, null, null, { regen: true }), /« a », .*« j »\./);
  assert.equal(HISTORY.own, FORMULA_WINDOW, 'the composer reads the whole known history (500 own outputs)');
});

test('formulaHint (G7 review): the formulas the persona was recently rejected for come first; the cue-named ones are left out', () => {
  const many = 'abcdefghij'.split('').map((x) => ({ ...ZUT, id: x, label: `« ${x} »` }));
  /** @type {Map<string, number>} */
  const pressure = new Map();
  // the model keeps writing "j" (last in the lexicon order, never named by the order alone)
  assert.deepEqual([...recordFormulaPressure(pressure, { candidates: [{ flags: ['tic:j', 'long'] }] })], ['j']);
  recordFormulaPressure(pressure, { candidates: [{ flags: ['tic:i'] }] });
  assert.deepEqual([...pressure], [['j', 0.9], ['i', 1]], 'older rejections decay');
  // G9: the first call names only the pressured (and recently written) formulas, the most pressured first
  assert.equal(formulaHint(many, pressure), ' Cette fois, évite : « i », « j ».');
  assert.deepEqual(hintedFormulas(many, pressure, null, { written: new Set(['a', 'b']) }).map((t) => t.id), ['i', 'j', 'a', 'b']);
  // the regeneration cue names "i" itself: the hint names the others
  assert.deepEqual(hintedFormulas(many, pressure, new Set(['i'])).map((t) => t.id), ['j']);
  assert.deepEqual(hintedFormulas(many, pressure, new Set(['i']), { regen: true }).map((t) => t.id), ['j', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
  // no flag, no change; no pressure map (a stub persona), no crash
  recordFormulaPressure(pressure, { candidates: [{ flags: [] }] });
  assert.equal(pressure.get('i'), 1);
  // G9: a formula cut from a reply (an opener, its message dropped) is pressure too, but not one the cue names
  assert.deepEqual([...recordFormulaPressure(pressure, { candidates: [{ flags: ['opener:c', 'formula-line:d'] }] })], []);
  assert.ok((pressure.get('c') ?? 0) >= 1 && (pressure.get('d') ?? 0) >= 1);
  assert.deepEqual([...recordFormulaPressure(null, { candidates: [{ flags: ['tic:a'] }] })], ['a']);
});

test('compose: the formulas at quota are named in the cue (first call and regeneration) and passed to retrieval', async () => {
  const { persona, people } = await loadPersona();
  try {
    const { transcript } = liveScene(people);
    const quotaLexicon = { personId: 'exemple', terms: [], tics: [ZUT, HIHI] };
    /** @type {any[]} */
    const queries = [];
    const retriever = /** @type {import('../../src/persona/retrieval').Retriever} */ (persona.retriever);
    const spy = Object.assign(Object.create(retriever), {
      search: (/** @type {any} */ q, /** @type {any} */ e) => {
        queries.push(q);
        return retriever.search(q, e);
      },
    });
    const p = Object.assign(Object.create(persona), { quotaLexicon, retriever: spy });
    // the first answer opens with the formula at quota (rejected: tic-quota), the regeneration does not
    const l = makeLlm({ script: [['zut alors'], ['bah non franchement']] });
    const deps = { ...composeDeps({ persona: p, people, transcript, ...l }), ownOutputs: [] };
    const res = await compose(makeClaim(), deps);
    assert.equal(res.kind, 'speak');
    const calls = l.stub.calls.filter((c) => c.kind === 'chat').map((c) => /** @type {ChatReq} */ (c.req));
    assert.equal(calls.length, 2);
    const lastLine = (/** @type {ChatReq} */ c) => String(c.messages.at(-1)?.content ?? '').split('\n').at(-1) ?? '';
    // G9: nothing written yet, nothing rejected yet: the first call names no formula
    assert.doesNotMatch(lastLine(calls[0]), /Cette fois, évite/);
    // G7 review: the regeneration cue names the formula the first answer broke; the hint names the others (no repeat).
    // G7 repair 1: it quotes the rejected answer; G8: and asks for a short reaction without the formula, not a rewrite (G8 repair 1: a formula can recur)
    // G9 repair 2: the regeneration's plan keeps 2 messages here (cue line « 2 messages »): the short lead says them
    assert.match(lastLine(calls[1]), /2 messages\. Cette fois, évite : « hihi »\. Ta réponse « zut alors » ne va pas\. Réagis plutôt à chaud, en 2 messages courts, sans « zut » en début de message\. Réponds vraiment à sa question\.$/);
    assert.deepEqual(res.meta.hinted, [[], ['hihi', 'zut-ouverture']]);
    assert.ok((p.formulaPressure?.get('zut-ouverture') ?? 0) >= 1, 'the rejection is remembered for the next claims');
    assert.equal(queries.length, 1);
    assert.deepEqual(queries[0].avoid.map((/** @type {RegExp} */ re) => re.test('zut alors')), [true, false]);
    // with a long enough history, nothing is at quota: no hint, nothing avoided
    const l2 = makeLlm({ script: [['bah non']] });
    queries.length = 0;
    // (G9 repair 1: varied first words — a filler opening every message on one word would be named as an over-used opener)
    const filler = Array.from({ length: 300 }, (_, i) => `phrase${i} banale`);
    await compose(makeClaim(), { ...composeDeps({ persona: p, people, transcript, ...l2 }), ownOutputs: filler });
    const [only] = l2.stub.calls.filter((c) => c.kind === 'chat').map((c) => /** @type {ChatReq} */ (c.req));
    assert.doesNotMatch(String(only.messages.at(-1)?.content ?? ''), /Cette fois/);
    assert.deepEqual(queries[0].avoid, []);
  } finally {
    persona.close();
  }
});

test('G7 review — live: the quota reads the store outputs (the whole history, after a restart too), else the transcript', async () => {
  const { persona, people } = await loadPersona();
  try {
    // 0.5 %: one use allowed from 133 known outputs on (1.5 × 0.005 × 134 ≥ 1); the old 50-output read never allowed it
    const quotaLexicon = { personId: 'exemple', terms: [], tics: [{ ...ZUT, ratePerMsg: 0.005 }] };
    // G9: without the composer's last resort (the person's short replies, a reaction): the silence this test reads
    const p = Object.assign(Object.create(persona), {
      quotaLexicon, formulaPressure: new Map(), shortForms: null,
      stats: { ...persona.stats, reactions: { ...persona.stats.reactions, byClass: {} } },
    });
    const store = openMemoryStore();
    /** @param {number} n @param {(i: number) => string} text */
    const fill = (n, text) => {
      for (let i = 0; i < n; i++) {
        store.outputs.insert({ id: `k${i}.0`, personaId: persona.id, channelId: SPAM.id, ts: NOW - (n - i) * 60_000, text: text(i) });
      }
    };
    const run = async (/** @type {any} */ transcript) => {
      const l = makeLlm({ script: [['zut alors'], ['zut encore']] });
      const res = await compose(makeClaim(), composeDeps({ persona: p, people, transcript, ...l }, { store }));
      return res.kind === 'speak' ? 'speak' : res.meta.post.map((x) => x.candidates[0].reject).join('+');
    };
    fill(300, (i) => `phrase ${i} <@${IDS.alex}>`);
    assert.equal(await run(liveScene(people).transcript), 'speak', '300 stored outputs: the first use is allowed');
    // a restart: a fresh transcript (nothing of the persona in RAM), the same store — the same history
    assert.equal(await run(new ChannelTranscript({ channelId: SPAM.id })), 'speak');
    // two uses 290+ outputs ago are counted: 2 used, round(0.005 × 301) = 2 allowed (G9; G8: floor(1.5 × …)) → rejected, twice → silence
    fill(300, (i) => (i < 2 ? 'zut alors' : `phrase ${i}`));
    // G8 repair 2: then the first answer judged again by the last call's rules (composer firstAgain), the same formula
    assert.equal(await run(liveScene(people).transcript), 'tic-quota+tic-quota+tic-quota');
    // no store: the transcript's own turns are the history (one here): 1.5 × 0.005 × 2 < 1 → rejected
    const { transcript } = liveScene(people);
    const l = makeLlm({ script: [['zut alors'], ['zut encore']] });
    const deps = composeDeps({ persona: p, people, transcript, ...l });
    assert.deepEqual(gatherContext(makeClaim(), { ...deps, config: l.config, channel: { id: SPAM.id, name: SPAM.name, kind: SPAM.kind } }, NOW).ownOutputs, ['ptdr']);
    const res = await compose(makeClaim(), deps);
    assert.deepEqual(res.meta.post.map((x) => x.candidates[0].reject), ['tic-quota', 'tic-quota', 'tic-quota']);
    assert.equal(res.meta.post[2].fallback, true, 'the third look is the first answer under the last call\'s rules');
    store.close();
  } finally {
    persona.close();
  }
});

test('retrieval: a unit carrying an avoided formula loses 0.3 and is never an anchor', async (t) => {
  const r = Retriever.open(openDatabase(sharedIndex(), { readOnly: true }), { cfg: { lowDataUnits: 10 } });
  t.after(() => r.close());
  const people = makePeople();
  const { turns } = liveScene(people);
  const q = {
    keyText: keyText(turns, (x) => people.authorLabel(x.author, null)),
    ctxLast: turns[turns.length - 1].text,
    plan: makePlan(),
    anchorAuthor: { personId: 'alex', userId: IDS.alex },
    channelKind: SPAM.kind,
    now: NOW,
    rng: makeRng('retrieval-formulas'),
    personaId: 'exemple',
    channelId: SPAM.id,
    liveConvId: 42,
  };
  const embed = async (/** @type {string} */ x) => hashEmbedding(x, 1024);
  const base = await r.search(q, embed);
  const best = base[base.length - 1];
  const word = best.target.join(' ').split(/\s+/).find((w) => w.length >= 4) ?? best.target[0];
  const avoid = [new RegExp(`(?<![${W}])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![${W}])`, 'i')];
  const after = await r.search({ ...q, avoid }, embed);
  const again = after.find((s) => s.unitId === best.unitId);
  assert.ok(!again || again.score <= best.score - 0.3 + 1e-9, 'the unit is pushed down by W.formula');
  // anchors never carry an avoided formula: avoiding everything leaves no anchor at all
  const none = await r.search({ ...q, avoid: [/./] }, embed);
  assert.ok(none.every((s) => !s.isAnchor));
  assert.ok(base.some((s) => s.isAnchor));
});

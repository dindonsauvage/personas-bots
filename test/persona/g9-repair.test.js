'use strict';
/**
 * G9 repair 1 in the composer (synthetic persona "exemple", fictional names): the last resort tries first the short
 * forms that agree with the plan's laugh draw; a question plan names the person's question openers at quota in the first
 * call's hint; the over-used first words are named there too.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { compose } = require('../../src/persona/composer');
const { loadPersona, liveScene, makeLlm, composeDeps, makeClaim, makePlan } = require('./helpers');

/** @typedef {import('../../src/llm/types').ProviderChatRequest} ChatReq */

let loaded = /** @type {Awaited<ReturnType<typeof loadPersona>>|null} */ (null);
async function setup() {
  loaded ??= await loadPersona();
  return loaded;
}
test.after(() => loaded?.persona.close());

/** The same line twice in each answer: rejected at every call (a repeat), so the claim ends with no survivor. */
const COPY = 'j ai arrêté pour ma santé mentale\nj ai arrêté pour ma santé mentale';
const script = () => [[COPY, COPY, COPY], [COPY, COPY, COPY]];
const W = "A-Za-z0-9\\u00C0-\\u024F'\\u2019";

test('G9 repair 1: the last resort tries first the short forms that agree with the plan\'s laugh draw', async () => {
  const { persona, people } = await setup();
  const shortForms = {
    total: 1001,
    byCtx: {},
    forms: [{ key: 'mdr', text: 'mdr', w: 1000, n: 1000, ctx: {} }, { key: 'grave', text: 'grave', w: 1, n: 5, ctx: {} }],
  };
  const p = Object.assign(Object.create(persona), { shortForms });
  for (const [laugh, want] of /** @type {const} */ ([[false, 'grave'], [true, 'mdr']])) {
    const { transcript } = liveScene(people);
    const res = await compose(makeClaim({ plan: makePlan({ laugh }) }), { ...composeDeps({ persona: p, people, transcript, ...makeLlm({ script: script() }) }), formBalance: false });
    assert.equal(res.kind, 'speak', `laugh ${laugh}`);
    assert.equal(res.meta.fallbackShort, true);
    assert.deepEqual(res.kind === 'speak' && res.parts.map((x) => x.text.toLowerCase()), [want]);
  }
});

test('G9 repair 1: a question plan names the person\'s question openers at quota in the first call\'s hint, another plan does not', async () => {
  const { persona, people } = await setup();
  /** @type {import('../../src/types').LexiconTic} */
  const ZUT = { id: 'zut-ouverture', kind: 'opener', mode: 'reject', ratePerMsg: 0.001, regex: `^\\s*(?:zut)(?![${W}])`, label: '« zut » en début de message' };
  const p = Object.assign(Object.create(persona), {
    quotaLexicon: { personId: 'exemple', terms: [], tics: [ZUT] }, formulaPressure: new Map(),
    realRates: { ...persona.realRates, questionOpeners: ['zut-ouverture'] },
  });
  /** @param {boolean} question */
  const firstCue = async (question) => {
    const { transcript } = liveScene(people);
    const l = makeLlm({ script: [['bah non franchement']] });
    const res = await compose(makeClaim({ plan: makePlan({ question }) }), { ...composeDeps({ persona: p, people, transcript, ...l }), ownOutputs: [], formBalance: false });
    const [first] = l.stub.calls.filter((c) => c.kind === 'chat').map((c) => /** @type {ChatReq} */ (c.req));
    return { cue: String(first.messages.at(-1)?.content ?? '').split('\n').at(-1) ?? '', hinted: res.meta.hinted };
  };
  const q = await firstCue(true);
  assert.match(q.cue, /Cette fois, évite : « zut » en début de message\./);
  assert.deepEqual(q.hinted, [['zut-ouverture']]);
  const n = await firstCue(false);
  assert.doesNotMatch(n.cue, /Cette fois/);
});

test('G9 repair 1: the over-used first words are named in the first call\'s hint (meta.openerHint)', async () => {
  const { persona, people } = await setup();
  const p = Object.assign(Object.create(persona), {
    realRates: { ...persona.realRates, openerTop3: { 10: 0.3, 15: 0.25, 20: 0.22, 30: 0.2, 40: 0.18 } },
  });
  const own = [...Array.from({ length: 14 }, (_, i) => `mot${i} et la suite`), ...Array.from({ length: 6 }, (_, i) => `Grave la phrase ${i}`)];
  const { transcript } = liveScene(people);
  const l = makeLlm({ script: [['bah non franchement']] });
  const res = await compose(makeClaim(), { ...composeDeps({ persona: p, people, transcript, ...l }), ownOutputs: own, formBalance: false });
  const [first] = l.stub.calls.filter((c) => c.kind === 'chat').map((c) => /** @type {ChatReq} */ (c.req));
  assert.match(String(first.messages.at(-1)?.content ?? ''), /évite : (?:.*, )?« grave » en début de message\.$/);
  assert.equal(res.meta.openerHint, 1);
});

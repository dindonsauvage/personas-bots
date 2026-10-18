'use strict';
/**
 * G11 fix A, composer side (synthetic persona "exemple", fictional names): the last resort.
 * - under noCommit, once the forced cut sends nothing, one of the person's short reactions that commit nobody (a laugh, an
 *   interjection, « jsp »), never a « ouais » nor a reaction (A10.4 f);
 * - the person's own short reply is exempt from the rare-opener rule (G10 REPORT §4: a last resort rejected by it).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { compose } = require('../../src/persona/composer');
const { commitFree } = require('../../src/post/fallback');
const { loadPersona, liveScene, makeLlm, composeDeps, makeClaim, makePlan } = require('./helpers');

let loaded = /** @type {Awaited<ReturnType<typeof loadPersona>>|null} */ (null);
async function setup() {
  loaded ??= await loadPersona();
  return loaded;
}
test.after(() => loaded?.persona.close());

/** An answer rejected at every call whatever the plan (A11.2: never « je suis un bot » out of the blue). */
const META = 'je suis un bot moi';
const script = () => [[META, META, META], [META, META, META]];

/**
 * The fixture persona with these short forms (text, uses) and real rates.
 * @param {any} persona @param {[string, number][]} forms @param {Record<string, unknown>} [rr]
 */
const withShort = (persona, forms, rr = {}) => Object.assign(Object.create(persona), {
  shortForms: {
    total: forms.reduce((s, [, n]) => s + n, 0),
    byCtx: {},
    forms: forms.map(([text, n]) => ({ key: text, text, w: n, n, ctx: {} })),
  },
  realRates: { ...persona.realRates, short: new Map(forms.map(([t]) => [t, 0.2])), ...rr },
});

test('G11 noCommit last resort: after the forced cut, a short reaction that commits nobody — never « ouais », never a reaction', async () => {
  const { persona, people } = await setup();
  const { transcript } = liveScene(people);
  const p = withShort(persona, [['ouais', 40], ['ok', 20], ['euh', 8], ['jsp', 6]]);
  for (let i = 0; i < 6; i++) {
    const res = await compose(makeClaim({ id: `c_nc_${i}`, plan: makePlan({ noCommit: true, parts: 1 }) }), composeDeps({ persona: p, people, transcript, ...makeLlm({ script: script() }) }));
    assert.equal(res.kind, 'speak', res.kind === 'silence' ? res.reason : '');
    assert.equal(res.meta.fallbackShort, true);
    const text = res.kind === 'speak' ? res.parts.map((x) => x.text).join(' ') : '';
    assert.ok(commitFree(text), text);
    assert.ok(!/ouais|ok/i.test(text), text);
  }
  // only committing forms: silence — an addressed claim gets no reaction either (a 👍 commits as much as a « ouais »)
  const q = withShort(persona, [['ouais', 40], ['ok', 20]]);
  const none = await compose(makeClaim({ plan: makePlan({ noCommit: true }) }), composeDeps({ persona: q, people, transcript, ...makeLlm({ script: script() }) }));
  assert.equal(none.kind, 'silence');
  assert.equal(none.meta.fallbackReaction, undefined);
  // the same claim without noCommit: « ouais » is the person's habit, it answers
  const plain = await compose(makeClaim({ plan: makePlan({ noCommit: false }) }), composeDeps({ persona: q, people, transcript, ...makeLlm({ script: script() }) }));
  assert.equal(plain.kind, 'speak');
  assert.equal(plain.meta.fallbackShort, true);
});

test('G11 last resort: the person\'s own short reply is exempt from the rare-opener rule (G10: one persona\'s 2 silences)', async () => {
  const { persona, people } = await setup();
  const { transcript } = liveScene(people);
  const openers = { words: { wesh: 0.0005, ouais: 0.05 }, bigrams: {} };
  const p = withShort(persona, [['wesh', 9]], { openers });
  const own = [...Array.from({ length: 30 }, (_, i) => `phrase banale ${i} sans rien`), 'wesh la mif'];
  const res = await compose(makeClaim({ plan: makePlan({ parts: 1 }) }), composeDeps({ persona: p, people, transcript, ...makeLlm({ script: script() }) }, { ownOutputs: own, ownReplyParts: own.map(() => 1) }));
  assert.equal(res.kind, 'speak', res.kind === 'silence' ? res.reason : '');
  assert.equal(res.meta.fallbackShort, true);
  assert.match(res.kind === 'speak' ? res.parts[0].text : '', /wesh/i);
});

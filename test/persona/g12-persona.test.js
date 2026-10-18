'use strict';
/**
 * G12 fix, persona side (synthetic persona "exemple", fictional names and forms):
 * - the last resort's second draw: when every habitual short form is refused by the A11.1 short-reply cap (each one sent
 *   recently at the person's rate), one of the person's other forms written at least twice rather than a silence — never
 *   a form written once; an addressed claim still reacts first (the G9 order kept); G12 review: only for a persona whose
 *   knob personaScales.<id>.widerShortForms is on, and only generic reactions (commitFree);
 * - the knob personaScales.<id>.multiFromReplies: the runtime's multi-message share and P(messages | bucket) measured on the
 *   reply units only, at the persona's length knob; without the knob, as before.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { compose } = require('../../src/persona/composer');
const { styleRates, replyMultiTarget } = require('../../src/post/forms');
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
 * The fixture persona with these short forms (text, uses) and a low real rate for each (A11.1 cap: one per 40 outputs).
 * G12 review: `wider` — the persona's knob personaScales.<id>.widerShortForms (the second draw), on by default here.
 * @param {any} persona @param {[string, number][]} forms @param {boolean} [wider]
 */
const withShort = (persona, forms, wider = true) => Object.assign(Object.create(persona), {
  shortForms: {
    total: forms.reduce((s, [, n]) => s + n, 0),
    byCtx: {},
    forms: forms.map(([text, n]) => ({ key: text, text, w: n, n, ctx: {} })),
  },
  realRates: { ...persona.realRates, short: new Map(forms.map(([t]) => [t, 0.01])) },
  scales: { ...persona.scales, widerShortForms: wider },
});

/** The persona's recent outputs: plain lines, then the two habitual forms (both at their A11.1 cap now). */
const own = [...Array.from({ length: 20 }, (_, i) => `phrase banale numero ${i} sans rien`), 'wesh', 'bof'];

test('G12 last resort: the habitual forms all at their short-reply cap → another form written at least twice, never a silence', async () => {
  const { persona, people } = await setup();
  const { transcript } = liveScene(people);
  const p = withShort(persona, [['wesh', 9], ['bof', 7], ['ah bon', 3], ['pfff', 1]]);
  const extra = { ownOutputs: own, ownReplyParts: own.map(() => 1) };
  for (let i = 0; i < 4; i++) {
    const claim = makeClaim({ id: `c_g12_${i}`, cond: 'engaged', plan: makePlan({ parts: 1, laugh: false }) });
    const res = await compose(claim, composeDeps({ persona: p, people, transcript, ...makeLlm({ script: script() }) }, extra));
    assert.equal(res.kind, 'speak', res.kind === 'silence' ? res.reason : '');
    assert.equal(res.meta.fallbackShort, true);
    assert.equal(res.meta.fallbackWider, true, 'G12 review: the second draw is traced');
    assert.equal(res.kind === 'speak' ? res.parts.map((x) => x.text).join(' ').toLowerCase() : '', 'ah bon');
  }
  // only forms written once besides the capped ones: still a silence (a form written once is tied to its moment)
  const q = withShort(persona, [['wesh', 9], ['bof', 7], ['pfff', 1]]);
  const none = await compose(makeClaim({ cond: 'engaged', plan: makePlan({ parts: 1 }) }), composeDeps({ persona: q, people, transcript, ...makeLlm({ script: script() }) }, extra));
  assert.equal(none.kind, 'silence');
});

test('G12 review last resort: without the persona knob the G11 last resort is unchanged (a silence); with it, never a form tied to its moment', async () => {
  const { persona, people } = await setup();
  const { transcript } = liveScene(people);
  const extra = { ownOutputs: own, ownReplyParts: own.map(() => 1) };
  // knob off (every persona but the one it is set for): the habitual forms at their cap → a silence, as with the G11 code
  const off = withShort(persona, [['wesh', 9], ['bof', 7], ['ah bon', 3]], false);
  const res = await compose(makeClaim({ id: 'c_g12r_off', cond: 'engaged', plan: makePlan({ parts: 1, laugh: false }) }), composeDeps({ persona: off, people, transcript, ...makeLlm({ script: script() }) }, extra));
  assert.equal(res.kind, 'silence');
  assert.equal(res.kind === 'silence' ? res.reason : '', 'no-survivor');
  // knob on, but the forms written 2 to 4 times are a name, a mention, an agreement: none is drawn → a silence
  const tied = withShort(persona, [['wesh', 9], ['bof', 7], ['Camille !?', 3], ['@Alex', 2], ['carrément', 2]]);
  const res2 = await compose(makeClaim({ id: 'c_g12r_tied', cond: 'engaged', plan: makePlan({ parts: 1, laugh: false }) }), composeDeps({ persona: tied, people, transcript, ...makeLlm({ script: script() }) }, extra));
  assert.equal(res2.kind, 'silence');
});

test('G12 last resort: a habitual form that passes is sent as before; an addressed claim still reacts before the second draw', async () => {
  const { persona, people } = await setup();
  const { transcript } = liveScene(people);
  const p = withShort(persona, [['wesh', 9], ['bof', 7], ['ah bon', 3]]);
  // no recent use: the habitual draw answers, the second draw is never reached
  const fresh = await compose(makeClaim({ cond: 'engaged', plan: makePlan({ parts: 1, laugh: false }) }), composeDeps({ persona: p, people, transcript, ...makeLlm({ script: script() }) }));
  assert.equal(fresh.kind, 'speak');
  assert.equal(fresh.meta.fallbackWider, undefined, 'a habitual form: no second draw');
  assert.ok(['wesh', 'bof'].includes(fresh.kind === 'speak' ? fresh.parts[0].text.toLowerCase() : ''));
  // addressed (the fixture's reaction emojis): the reaction keeps its place before the wider forms
  const extra = { ownOutputs: own, ownReplyParts: own.map(() => 1) };
  const addressed = await compose(makeClaim({ cond: 'addressed', plan: makePlan({ parts: 1 }) }), composeDeps({ persona: p, people, transcript, ...makeLlm({ script: script() }) }, extra));
  assert.equal(addressed.kind, 'react');
  assert.equal(addressed.meta.fallbackReaction, true);
  // under noCommit the wider forms are commit-free ones too, and no reaction
  const nc = await compose(makeClaim({ cond: 'addressed', plan: makePlan({ parts: 1, noCommit: true }) }), composeDeps({ persona: p, people, transcript, ...makeLlm({ script: script() }) }, extra));
  assert.equal(nc.kind, 'speak', nc.kind === 'silence' ? nc.reason : '');
  assert.equal(nc.kind === 'speak' ? nc.parts[0].text.toLowerCase() : '', 'ah bon');
});

test('G12 multiFromReplies: the runtime measures the multi share on the reply units at its length knob; without it, as before', async () => {
  const plain = await loadPersona();
  const knob = await loadPersona({ cfg: { scales: { multiFromReplies: true } } });
  const shifted = await loadPersona({ cfg: { scales: { multiFromReplies: true, lengthShift: -1 } } });
  try {
    const r = /** @type {NonNullable<typeof plain.persona.retriever>} */ (plain.persona.retriever);
    const units = r.units.map((u) => ({ lines: r.target(u), ctxType: u.ctxType, ts: u.ts || null, kind: u.kind }));
    const all = /** @type {NonNullable<ReturnType<typeof styleRates>>} */ (styleRates(units));
    const rep = /** @type {NonNullable<ReturnType<typeof styleRates>>} */ (styleRates(units.filter((u) => u.kind === 'reply')));
    // without the knob: the overall share (G7), unchanged
    assert.equal(plain.persona.realRates?.multi, all.multi);
    assert.deepEqual(plain.persona.styleRates?.partsByBucket, all.partsByBucket);
    // with it: the replies' share at the plan length, their P(messages | bucket)
    assert.equal(knob.persona.realRates?.multi, replyMultiTarget(rep, 0));
    assert.deepEqual(knob.persona.styleRates?.partsByBucket, rep.partsByBucket);
    assert.equal(knob.persona.styleRates?.laugh, all.laugh);
    // with the length knob too: the share the shifted plans imply
    assert.equal(shifted.persona.realRates?.multi, replyMultiTarget(rep, -1));
  } finally {
    plain.persona.close();
    knob.persona.close();
    shifted.persona.close();
  }
});

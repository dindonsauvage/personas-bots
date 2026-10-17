'use strict';
/**
 * G10 fix A, composer side (synthetic persona "exemple", fictional names):
 * - the noCommit last resort: no short reply may answer a real-life plan (A10.4 f), so the claim's answers — written under
 *   the noCommit cue — are judged again with their opener / formula over quota CUT (never a negation, ≥ 2 words left)
 *   instead of the silence (G9 REPORT §3: verif-g9's 3 silences);
 * - the per-persona length knob (config personaScales.<id>.lengthShift = -1): a plan of M / L / XL one bucket shorter.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { compose, lengthShifted, lengthShiftOf, shiftProbsDown } = require('../../src/persona/composer');
const { loadPersona, liveScene, makeLlm, composeDeps, makeClaim, makePlan } = require('./helpers');

/** @typedef {import('../../src/types').LexiconTic} LexiconTic */
const W = "A-Za-z0-9\\u00C0-\\u024F'\\u2019";
/** @type {LexiconTic} */
const PARCE = { id: 'parce-que-ouverture', kind: 'opener', mode: 'reject', ratePerMsg: 0.0005, regex: `^\\s*(?:parce\\s+que|parce\\s+qu['’ ]?)(?![${W}])` };

let loaded = /** @type {Awaited<ReturnType<typeof loadPersona>>|null} */ (null);
async function setup() {
  loaded ??= await loadPersona();
  return loaded;
}
test.after(() => loaded?.persona.close());

/** The fixture persona with a formula the answers break (an opener at 0.05 %: no use allowed at a run's start). @param {any} persona */
const withParce = (persona) => Object.assign(Object.create(persona), {
  quotaLexicon: { ...(persona.quotaLexicon ?? { personId: 'camille', terms: [] }), tics: [...(persona.quotaLexicon?.tics ?? []), PARCE] },
});
/** A repeated line: rejected at every call. */
const COPY = 'j ai arrêté pour ma santé mentale\nj ai arrêté pour ma santé mentale';

test('G10 noCommit: the last resort cuts the opener formula out of the answer instead of the silence; the floor still runs', async () => {
  const { persona, people } = await setup();
  const { transcript } = liveScene(people);
  const p = withParce(persona);
  const first = 'Parce que c’est trop loin ce soir';
  const script = () => [[first, first, first], [COPY, COPY, COPY]];
  const res = await compose(makeClaim({ plan: makePlan({ noCommit: true, parts: 1 }) }), composeDeps({ persona: p, people, transcript, ...makeLlm({ script: script() }) }));
  assert.equal(res.kind, 'speak', res.kind === 'silence' ? res.reason : '');
  assert.equal(res.meta.fallbackCut, true);
  assert.equal(res.meta.fallbackShort, undefined, 'never a short reply under noCommit');
  const text = res.kind === 'speak' ? res.parts.map((x) => x.text).join(' / ') : '';
  assert.ok(!/parce/i.test(text) && /trop loin/i.test(text), text);
  const last = /** @type {any} */ (res.meta.post.at(-1));
  assert.equal(last.forcedCut, true);
  assert.ok(last.candidates.some((/** @type {any} */ c) => c.flags.includes('formula-forced:parce-que-ouverture')));
  // nothing cuttable (a repeat), or a cut that would leave one word: silence as before
  const none = await compose(makeClaim({ plan: makePlan({ noCommit: true }) }), composeDeps({ persona: p, people, transcript, ...makeLlm({ script: [[COPY, COPY, COPY], [COPY, COPY, COPY]] }) }));
  assert.deepEqual([none.kind, none.meta.fallbackCut], ['silence', undefined]);
  const tiny = 'Parce que non';
  const neg = await compose(makeClaim({ plan: makePlan({ noCommit: true, parts: 1 }) }), composeDeps({ persona: p, people, transcript, ...makeLlm({ script: [[tiny, tiny, tiny], [COPY, COPY, COPY]] }) }));
  assert.deepEqual([neg.kind, neg.meta.fallbackCut], ['silence', undefined]);
  // the floor holds on the cut answer: a local refusal is silence
  const floored = Object.assign(Object.create(p), {});
  // (G10 review: the line left opens on a subject, as a forced cut now asks)
  const phone = 'Parce que tu m’appelles au 06 12 34 56 78 ce soir';
  const blocked = await compose(makeClaim({ plan: makePlan({ noCommit: true, parts: 1 }) }), composeDeps({ persona: floored, people, transcript, ...makeLlm({ script: [[phone, phone, phone], [COPY, COPY, COPY]] }) }));
  assert.equal(blocked.kind, 'silence', 'a phone number stays blocked (floor d)');
  assert.ok(blocked.meta.post.some((pm) => pm.candidates.some((c) => String(c.reject).startsWith('safety'))), 'refused by the local floor');
});

test('G10 length knob: lengthShifted asks a plan of M / L / XL one bucket shorter; XS, S, a GIF or an emote alone as drawn', async () => {
  const { persona } = await setup();
  const stats = persona.stats;
  const m = lengthShifted(makePlan({ bucket: 'M', parts: 2 }), stats, 0.1);
  assert.equal(m.bucket, 'S');
  assert.ok(m.parts >= 1 && m.parts <= 4);
  assert.equal(m.estChars, stats.length.medianCharsByBucket.S);
  assert.equal(lengthShifted(makePlan({ bucket: 'XL' }), stats, 0.5).bucket, 'L');
  assert.equal(lengthShifted(makePlan({ bucket: 'L' }), stats, 0.5).bucket, 'M');
  for (const b of /** @type {const} */ (['XS', 'S'])) assert.equal(lengthShifted(makePlan({ bucket: b }), stats, 0.5).bucket, b);
  assert.equal(lengthShifted(makePlan({ bucket: 'M', gifOk: true }), stats, 0.5).bucket, 'M', 'a GIF keeps its plan');
  assert.deepEqual(shiftProbsDown([0.1, 0.2, 0.3, 0.25, 0.15]), [0.1, 0.5, 0.25, 0.15, 0]);
  assert.equal(lengthShiftOf({ scales: { lengthShift: -1 } }), -1);
  assert.equal(lengthShiftOf({ scales: { lengthShift: 0 } }), 0);
  assert.equal(lengthShiftOf({}), 0);
});

test('G10 length knob in the composer: personaScales lengthShift -1 asks the shorter bucket and enforces it; 0 leaves the plan', async () => {
  const { people } = await setup();
  const shifted = await loadPersona({ people, cfg: { scales: { lengthShift: -1 } } });
  try {
    const { transcript } = liveScene(people);
    const claim = makeClaim({ plan: makePlan({ bucket: 'L', parts: 1 }) });
    const r = await compose(claim, composeDeps({ persona: shifted.persona, people, transcript, ...makeLlm({ script: [['ouais grave', 'ouais grave', 'ouais grave']] }) }, { formBalance: false }));
    assert.equal(r.meta.forms?.bucket, 'M');
    assert.ok(r.meta.forms?.balanced.includes('length-shift'));
    // with the balance on, the length balance aims at the shifted distribution (never back to the long buckets)
    const b = await compose(claim, composeDeps({ persona: shifted.persona, people, transcript, ...makeLlm({ script: [['ouais grave', 'ouais grave', 'ouais grave']] }) }));
    assert.notEqual(b.meta.forms?.bucket, 'XL');
  } finally {
    shifted.persona.close();
  }
  const { persona } = await setup();
  const { transcript } = liveScene(people);
  const r0 = await compose(makeClaim({ plan: makePlan({ bucket: 'L', parts: 1 }) }), composeDeps({ persona, people, transcript, ...makeLlm({ script: [['ouais grave', 'ouais grave', 'ouais grave']] }) }, { formBalance: false }));
  assert.equal(r0.meta.forms?.bucket, 'L', 'default 0: the plan as drawn');
});

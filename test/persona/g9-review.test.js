'use strict';
/**
 * G9 review of the composer's last resort and own thread (synthetic persona "exemple", fictional names):
 * - no short reply nor reaction for a noCommit plan (the last resort calls no LLM, so nothing reads the noCommit cue:
 *   a habitual « ouais » to « tu viens ce soir ? » would commit the real person, A10.4 f), nor for an initiative;
 * - the moderation unavailable is silence at once (A7.7), never retried on the next short form.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { compose } = require('../../src/persona/composer');
const { loadPersona, liveScene, makeLlm, composeDeps, makeClaim, makePlan } = require('./helpers');

let loaded = /** @type {Awaited<ReturnType<typeof loadPersona>>|null} */ (null);
async function setup() {
  loaded ??= await loadPersona();
  return loaded;
}
test.after(() => loaded?.persona.close());

/** The same line twice in each answer: rejected at every call (a repeat), so the claim ends with no survivor. */
const COPY = 'j ai arrêté pour ma santé mentale\nj ai arrêté pour ma santé mentale';
const script = () => [[COPY, COPY, COPY], [COPY, COPY, COPY]];

test('G9 review: a noCommit plan never gets the last resort — silence, no short reply, no reaction (A10.4 f)', async () => {
  const { persona, people } = await setup();
  const { transcript } = liveScene(people);
  // the same claim without noCommit takes the short reply (the fixture persona has some)
  const ok = await compose(makeClaim(), composeDeps({ persona, people, transcript, ...makeLlm({ script: script() }) }));
  assert.equal(ok.meta.fallbackShort, true);
  const res = await compose(makeClaim({ plan: makePlan({ noCommit: true }) }), composeDeps({ persona, people, transcript, ...makeLlm({ script: script() }) }));
  assert.deepEqual([res.kind, res.kind === 'silence' && res.reason, res.meta.fallbackShort, res.meta.fallbackReaction], ['silence', 'no-survivor', undefined, undefined]);
  // an addressed claim without any short reply would react: not under noCommit either (a 👍 commits too)
  const noShort = Object.assign(Object.create(persona), { shortForms: null });
  const r2 = await compose(makeClaim({ plan: makePlan({ noCommit: true }) }), composeDeps({ persona: noShort, people, transcript, ...makeLlm({ script: script() }) }));
  assert.deepEqual([r2.kind, r2.meta.fallbackReaction], ['silence', undefined]);
});

test('G9 review: an initiative (opener) with no survivor stays silent — no short reply out of nowhere', async () => {
  const { persona, people } = await setup();
  const { transcript } = liveScene(people);
  const claim = makeClaim({ kind: 'initiative', anchorId: null, cond: 'cold', plan: makePlan({ ctxType: 'opener' }) });
  const res = await compose(claim, composeDeps({ persona, people, transcript, ...makeLlm({ script: script() }) }));
  assert.deepEqual([res.kind, res.kind === 'silence' && res.reason, res.meta.calls], ['silence', 'no-survivor', 2]);
  assert.equal(res.meta.fallbackShort, undefined);
  assert.equal(res.meta.fallbackReaction, undefined);
});

test('G9 review: the CADRE allows a real question without naming any words (the model plays what the prompt names)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const snap = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'persona', 'prompt.snapshot.txt'), 'utf8');
  const line = snap.split(/\r?\n/).find((l) => l.startsWith('Tu n\'es pas un assistant'));
  assert.ok(line && /Une vraie question de pote, oui/.test(line), String(line));
  assert.ok(!/[«»"]/.test(line), line);
});

test('G9 review: the moderation unavailable on the last resort is silence at once (A7.7), the next short forms untried', async () => {
  const { persona, people } = await setup();
  const { transcript } = liveScene(people);
  const l = makeLlm({ script: script() });
  let moderations = 0;
  l.stub.moderate = async () => {
    moderations++;
    throw new Error('moderation down');
  };
  const res = await compose(makeClaim(), composeDeps({ persona, people, transcript, ...l }));
  assert.deepEqual([res.kind, res.kind === 'silence' && res.reason], ['silence', 'moderation-unavailable']);
  assert.equal(res.meta.fallbackShort, undefined);
  assert.equal(res.meta.fallbackReaction, undefined, 'no reaction either: A7.7 silence');
  // one short form tried (one moderation call), not every form of the draw (the fixture has several)
  assert.ok(persona.shortForms && persona.shortForms.forms.length >= 2, 'the fixture has several short forms to try');
  assert.equal(moderations, 1);
});

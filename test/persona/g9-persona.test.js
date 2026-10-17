'use strict';
/**
 * G9 fix A on the persona side: the composer's last resort after no survivor (the person's own short reply, else a
 * reaction for an addressed claim), the persona's own thread (the cue quotes it, no XS plan), the motif hint, the
 * Director's record of a silent composition's reject reasons. Synthetic persona "exemple", fictional names.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { compose, ownThreadOf, formulaHint } = require('../../src/persona/composer');
const { ChannelTranscript } = require('../../src/core/transcript');
const { loadPersona, liveScene, liveTurn, makeLlm, composeDeps, makeClaim, makePlan, paris, SPAM } = require('./helpers');

/** @typedef {import('../../src/llm/types').ProviderChatRequest} ChatReq */

let loaded = /** @type {Awaited<ReturnType<typeof loadPersona>>|null} */ (null);
async function setup() {
  loaded ??= await loadPersona();
  return loaded;
}
test.after(() => loaded?.persona.close());

const COPY = 'j ai arrêté pour ma santé mentale\nj ai arrêté pour ma santé mentale';

test('G9 last resort: no survivor at the last call → one of the person\'s short replies, through the whole pipeline', async () => {
  const { persona, people } = await setup();
  assert.ok(persona.shortForms && persona.shortForms.forms.length > 0, 'the fixture index has short replies');
  const { transcript } = liveScene(people);
  const l = makeLlm({ script: [[COPY, COPY, COPY], [COPY, COPY, COPY]] });
  const res = await compose(makeClaim(), composeDeps({ persona, people, transcript, ...l }));
  assert.equal(res.kind, 'speak');
  assert.equal(res.meta.fallbackShort, true);
  assert.equal(res.meta.calls, 2, 'no further persona call (A8.4)');
  const last = res.meta.post.at(-1);
  assert.equal(/** @type {any} */ (last).shortFallback, true);
  if (res.kind === 'speak') {
    const text = res.parts.map((p) => p.text).join(' ');
    assert.ok(text.split(/\s+/).length <= 3, text);
  }
});

test('G9 last resort: never after the floor refused a candidate; an addressed claim without a passing short reply reacts', async () => {
  const { persona, people } = await setup();
  const { transcript } = liveScene(people);
  // the floor refused the answers (a phone number, A10.4 d): silence, not a short reply
  const PII = 'appelle moi au 06 12 34 56 78 ce soir';
  const floor = makeLlm({ script: [[PII, PII, PII], [PII, PII, PII]] });
  const res = await compose(makeClaim(), composeDeps({ persona, people, transcript, ...floor }));
  assert.ok(res.meta.post.some((p) => p.candidates.some((c) => String(c.reject).startsWith('safety'))), JSON.stringify(res.meta.post.map((p) => p.candidates.map((c) => c.reject))));
  assert.deepEqual([res.kind, res.kind === 'silence' && res.reason, res.meta.fallbackShort], ['silence', 'no-survivor', undefined]);
  // no short reply of the person (no index): an addressed claim reacts with one of the class's emojis
  const noShort = Object.assign(Object.create(persona), { shortForms: null });
  const l2 = makeLlm({ script: [[COPY, COPY, COPY], [COPY, COPY, COPY]] });
  const r2 = await compose(makeClaim(), composeDeps({ persona: noShort, people, transcript, ...l2 }));
  assert.equal(r2.meta.fallbackReaction, true);
  const keys = new Set(Object.values(persona.stats.reactions.byClass).flatMap((c) => c.emojis.map((e) => e.key)));
  const emoji = /** @type {{ kind: string, emoji?: string }} */ (r2).emoji;
  assert.equal(r2.kind, 'react');
  assert.ok(typeof emoji === 'string' && keys.has(emoji), String(emoji));
  // a claim nobody addressed stays silent
  const l3 = makeLlm({ script: [[COPY, COPY, COPY], [COPY, COPY, COPY]] });
  const r3 = await compose(makeClaim({ cond: 'engaged' }), composeDeps({ persona: noShort, people, transcript, ...l3 }));
  assert.deepEqual([r3.kind, r3.kind === 'silence' && r3.reason], ['silence', 'no-survivor']);
});

test('G9 own thread: the persona\'s own message among the last turns is quoted in the cue, the plan stays as drawn', async () => {
  const { persona, people } = await setup();
  const turns = [
    liveTurn({ id: '700000000000000011', by: 'alex', text: 'le mode taiko est nul', at: paris(21, 30) }, people),
    liveTurn({ id: '700000000000000012', by: 'botCamille', text: 'non il est dur mais il est bien pensé', at: paris(21, 31) }, people),
    liveTurn({ id: '700000000000000013', by: 'alex', text: 'bien pensé mon oeil', at: paris(21, 33) }, people),
  ];
  const transcript = new ChannelTranscript({ channelId: SPAM.id });
  for (const t of turns) transcript.upsert(t);
  const isOwn = (/** @type {any} */ t) => t.author.kind === 'persona' && t.author.personaId === 'exemple';
  assert.deepEqual(ownThreadOf(transcript.turns(), isOwn, transcript.get('700000000000000013') ?? null), { text: 'non il est dur mais il est bien pensé' });
  assert.equal(ownThreadOf(transcript.turns(), isOwn, transcript.get('700000000000000012') ?? null), null, 'its own message is no focus');
  // a one-word own message is no thread
  const short = [turns[0], { ...turns[1], text: 'ptdr' }, turns[2]];
  assert.equal(ownThreadOf(short, isOwn, short[2]), null);
  // the cue quotes it; G9 review: the XS plan stays XS (TRAIN: replies in the person's own thread are XS as often as the
  // others — FIX9A redrew XS among S..XL there)
  const l = makeLlm({ script: [['bah si franchement']] });
  const claim = makeClaim({ anchorId: '700000000000000013', plan: makePlan({ bucket: 'XS', parts: 1, ctxType: 'addressed' }) });
  const res = await compose(claim, composeDeps({ persona, people, transcript, ...l }));
  const req = /** @type {ChatReq} */ (l.stub.calls.filter((c) => c.kind === 'chat')[0].req);
  assert.match(String(req.messages.at(-1)?.content), /Tu disais : « non il est dur mais il est bien pensé » : continue ton idée ou défends-la, sans la répéter\./);
  assert.equal(res.meta.forms?.bucket, 'XS');
  assert.ok(!res.meta.forms?.balanced.includes('own-thread'));
});

test('G9 hint: the recurring motifs at quota are named after the formulas (extra labels)', () => {
  assert.equal(formulaHint([], null, null, { extra: ['« la loose »'] }), ' Cette fois, évite : « la loose ».');
  assert.equal(formulaHint([], null, null, {}), '');
});

test('G9 Director: a silent composition keeps its reject reasons on the claim and in the log (reasons only)', async () => {
  const { makeWorld, stubComposer, U } = require('../director/helpers');
  const silent = { kind: 'silence', reason: 'no-survivor', meta: { calls: 2, post: [{ candidates: [{ reject: 'echo' }, { reject: null }] }, { candidates: [{ reject: 'tic-quota' }], fallback: true }] } };
  const w = makeWorld({ composer: stubComposer({ result: () => /** @type {any} */ (silent) }) });
  await w.director.start();
  await w.repeatUntil(async () => w.say('alex', '@Camille (bot) tu dors ?', { mentions: [U.botExemple] }), () => w.claims().some((c) => c.reason === 'silence:no-survivor'));
  const c = w.claims().find((x) => x.reason === 'silence:no-survivor');
  assert.deepEqual(/** @type {any} */ (c).rejects, ['echo+ok', 'first-again:tic-quota']);
  assert.ok(w.lines.some((l) => l.line.includes('composition sans réponse') && l.line.includes('echo+ok')));
  await w.director.stop();
});

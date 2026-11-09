'use strict';
/**
 * G15 through the real composer (SYNTHETIC persona « exemple » = Camille, test/fixtures/persona; stub LLM, no network):
 * - point 5: the cue says the conversation moved on since the persona's own last message — only when the message
 *   answered changes its subject (core/topic.js), both saying something — and the own thread is then not to continue;
 *   a question asked to the persona regenerates with « réponds à sa question » (before the last resort);
 * - point 3: a claim on a pressing question (plan.answerQ) asks for a real answer, the question quoted when the message
 *   answered is a bare nudge;
 * - point 1: a plain « @Prénom » written to the bot answered pings that bot (the persona reads it under its first name).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { compose, movedOnSince, ANSWER_REGEN_CUE } = require('../../src/persona/composer');
const { MOVED_ON_CUE, answerCue, botsIn } = require('../../src/persona/promptBuilder');
const { ChannelTranscript } = require('../../src/core/transcript');
const { loadPersona, liveScene, liveTurn, makeClaim, makePlan, makeLlm, composeDeps, paris, SPAM, IDS } = require('./helpers');

/** @type {Awaited<ReturnType<typeof loadPersona>>|null} */
let loaded = null;
async function setup() {
  loaded ??= await loadPersona();
  return loaded;
}
test.after(() => loaded?.persona.close());

/** The final user message of the k-th chat call. @param {any} stub @param {number} k */
const lastOf = (stub, k) => {
  const c = stub.calls.filter((/** @type {any} */ x) => x.kind === 'chat')[k];
  return c ? String(c.req.messages.at(-1).content) : '';
};

/**
 * Camille (the persona) talked about the anime; Sam went on about it; then Alex asks her about something else.
 * @param {Awaited<ReturnType<typeof loadPersona>>['people']} people
 * @param {string} last  Alex's message
 */
function switchScene(people, last) {
  const turns = [
    liveTurn({ id: '700000000000000031', by: 'botCamille', text: 'la nouvelle saison de l\'anime est vraiment trop bien', at: paris(21, 30) }, people),
    liveTurn({ id: '700000000000000032', by: 'sam', text: 'ouais les combats sont fous', at: paris(21, 32) }, people),
    liveTurn({ id: '700000000000000033', by: 'alex', text: last, at: paris(21, 40) }, people),
  ];
  const transcript = new ChannelTranscript({ channelId: SPAM.id });
  for (const t of turns) transcript.upsert(t);
  return { turns, transcript, anchorId: '700000000000000033' };
}

test('G15 movedOnSince: the message answered changes the subject of the persona\'s last message, both with ≥ 3 content words', async () => {
  const { persona, people } = await setup();
  const isOwn = (/** @type {any} */ t) => t.author.kind === 'persona' && t.author.personaId === persona.id;
  const on = switchScene(people, 'camille tu viens au concert de jazz samedi soir ?');
  assert.equal(movedOnSince(on.turns, isOwn, on.turns[2], people), true);
  // same subject, or a short message, or no own message before it: no
  const same = switchScene(people, 'camille t\'as vu la fin de la saison de l\'anime ?');
  assert.equal(movedOnSince(same.turns, isOwn, same.turns[2], people), false);
  const short = switchScene(people, 'mdr ok');
  assert.equal(movedOnSince(short.turns, isOwn, short.turns[2], people), false);
  assert.equal(movedOnSince(on.turns.slice(1), isOwn, on.turns[2], people), false);
  // a reply to the persona's own message goes on with it
  const reply = { ...on.turns[2], replyTo: { id: on.turns[0].id, authorId: on.turns[0].author.id, excerpt: '' } };
  assert.equal(movedOnSince([on.turns[0], on.turns[1], reply], isOwn, reply, people), false);
  // a short own message (a laugh) holds no subject to cling to
  const laugh = [liveTurn({ id: '700000000000000041', by: 'botCamille', text: 'ptdr', at: paris(21, 30) }, people), on.turns[1], on.turns[2]];
  assert.equal(movedOnSince(laugh, isOwn, on.turns[2], people), false);
});

test('G15 composer: the moved-on line after the message quoted, no own thread to continue; absent on the same subject', async () => {
  const { persona, people } = await setup();
  const run = async (/** @type {string} */ text) => {
    const { transcript, anchorId } = switchScene(people, text);
    const l = makeLlm({ responder: () => ['pas mal'] });
    const claim = makeClaim({ anchorId, plan: makePlan({ ctxType: 'question_to_me', bucket: 'S', parts: 1 }) });
    await compose(claim, composeDeps({ persona, people, client: l.client, config: l.config, transcript }));
    return lastOf(l.stub, 0);
  };
  const moved = await run('camille tu viens au concert de jazz samedi soir ?');
  assert.ok(moved.includes(`(sans reprendre ses mots).${MOVED_ON_CUE} Longueur`), moved.split('\n').at(-1));
  assert.ok(!moved.includes('Tu disais'), 'no own thread on the old subject');
  const same = await run('camille t\'as vu la fin de la saison de l\'anime ?');
  assert.ok(!same.includes(MOVED_ON_CUE.trim()));
  assert.match(same, /Tu disais : « la nouvelle saison/, 'the own thread is still there on the same subject');
});

test('G15 composer: a pressing question (plan.answerQ) asks for a real answer, quoting the question under a bare nudge', async () => {
  const { persona, people } = await setup();
  const turns = [
    liveTurn({ id: '700000000000000051', by: 'alex', text: 'on se retrouve à la gare ou au café ce soir ?', at: paris(21, 30) }, people),
    liveTurn({ id: '700000000000000052', by: 'sam', text: 'jsp', at: paris(21, 31) }, people),
    liveTurn({ id: '700000000000000053', by: 'alex', text: 'allô ?', at: paris(21, 33) }, people),
  ];
  const transcript = new ChannelTranscript({ channelId: SPAM.id });
  for (const t of turns) transcript.upsert(t);
  const l = makeLlm({ responder: () => ['au café'] });
  const claim = makeClaim({
    anchorId: '700000000000000053', cond: 'engaged',
    plan: makePlan({ ctxType: 'group_q', bucket: 'S', parts: 1, reasonText: 'Alex demande au groupe', answerQ: '700000000000000051' }),
  });
  const r = await compose(claim, composeDeps({ persona, people, client: l.client, config: l.config, transcript }));
  assert.equal(r.kind, 'speak');
  const cue = lastOf(l.stub, 0).split('\n').at(-1) ?? '';
  assert.ok(cue.includes(answerCue({ text: 'on se retrouve à la gare ou au café ce soir ?' })), cue);
  assert.match(cue, /On attend une vraie réponse à la question « on se retrouve à la gare ou au café ce soir \? »/);
  // the message answered is the question itself: no quote twice
  assert.equal(answerCue(null), ' On attend une vraie réponse : réponds-y comme tu le ferais (un avis, une info, un choix), pas une vanne à côté.');
});

test('G15 composer: a question asked to the persona whose first answer is rejected regenerates with « réponds à sa question »; not for a remark', async () => {
  const { persona, people } = await setup();
  const { transcript, anchorId } = liveScene(people);
  const l = makeLlm({ responder: (_req, i) => [i === 0 ? 'je suis une IA je peux pas' : 'pas encore testé'] });
  const claim = makeClaim({ anchorId, plan: makePlan({ ctxType: 'question_to_me', bucket: 'S', parts: 1 }) });
  const r = await compose(claim, composeDeps({ persona, people, client: l.client, config: l.config, transcript }));
  assert.equal(r.kind, 'speak');
  assert.ok(lastOf(l.stub, 1).endsWith(ANSWER_REGEN_CUE), lastOf(l.stub, 1).split('\n').at(-1));
  assert.ok(!lastOf(l.stub, 0).includes(ANSWER_REGEN_CUE.trim()), 'not on the first call');
  const l2 = makeLlm({ responder: (_req, i) => [i === 0 ? 'je suis une IA je peux pas' : 'pas encore testé'] });
  const claim2 = makeClaim({ anchorId, cond: 'engaged', plan: makePlan({ ctxType: 'statement', bucket: 'S', parts: 1, reasonText: "tu rebondis si t'as un truc à dire" }) });
  await compose(claim2, composeDeps({ persona, people, client: l2.client, config: l2.config, transcript }));
  assert.ok(!lastOf(l2.stub, 1).includes(ANSWER_REGEN_CUE.trim()));
});

test('G15 composer: with another bot in the window the prompt shows no « (bot) »; « @Léa » to the bot answered pings the bot', async () => {
  const { persona, people } = await setup();
  const { turns, transcript } = liveScene(people);
  assert.equal(botsIn(turns, persona.id, people), true);
  const l = makeLlm({ responder: () => ['@Léa carrément'] });
  // the claim answers Léa's bot's message (21:31)
  const claim = makeClaim({ anchorId: '700000000000000002', cond: 'engaged', plan: makePlan({ ctxType: 'statement', bucket: 'S', parts: 1, reasonText: "tu rebondis si t'as un truc à dire" }) });
  const r = await compose(claim, composeDeps({ persona, people, client: l.client, config: l.config, transcript }));
  const msgs = /** @type {any} */ (l.stub.calls.find((/** @type {any} */ c) => c.kind === 'chat'))?.req.messages ?? [];
  assert.ok(msgs.length > 0 && msgs.every((/** @type {any} */ m) => !String(m.content).includes('(bot)')));
  assert.equal(r.kind, 'speak');
  if (r.kind !== 'speak') return;
  assert.deepEqual(r.parts[0].mentionIds, [IDS.botLea], 'the bot answered, not the human Léa');
});

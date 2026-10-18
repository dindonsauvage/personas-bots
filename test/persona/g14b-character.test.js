'use strict';
/**
 * G14 B (live test 2026-10-18, paraphrased: told that "the bots don't follow", a persona apologized for the bots'
 * technical and moral limits): the CADRE's bot line (persona/promptBuilder.js, only while the others talk about bots)
 * and the character rule (post/character.js) through the real composer. SYNTHETIC persona "exemple"
 * (test/fixtures/persona), stub LLM, no network.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { compose } = require('../../src/persona/composer');
const { botTalkIn, BOT_TALK_LINE, systemSections } = require('../../src/persona/promptBuilder');
const { ChannelTranscript } = require('../../src/core/transcript');
const { loadPersona, liveScene, liveTurn, makeClaim, makePlan, makeLlm, composeDeps, paris, SPAM } = require('./helpers');

/** @type {Awaited<ReturnType<typeof loadPersona>>|null} */
let loaded = null;
async function setup() {
  loaded ??= await loadPersona();
  return loaded;
}
test.after(() => loaded?.persona.close());

/**
 * Alex complains that the bots do not follow, then asks Camille (the persona) about it.
 * @param {Awaited<ReturnType<typeof loadPersona>>['people']} people
 */
function botsScene(people) {
  const turns = [
    liveTurn({ id: '700000000000000011', by: 'alex', text: 'on lance une partie ce soir ?', at: paris(21, 30) }, people),
    liveTurn({ id: '700000000000000012', by: 'botLea', text: 'grave', at: paris(21, 31) }, people),
    liveTurn({ id: '700000000000000013', by: 'alex', text: 'les bots suivent rien ce soir', at: paris(21, 33) }, people),
    liveTurn({ id: '700000000000000014', by: 'sam', text: 'ils répondent à côté', at: paris(21, 34) }, people),
    liveTurn({ id: '700000000000000015', by: 'alex', text: 'camille pourquoi vous suivez pas ?', at: paris(21, 35) }, people),
  ];
  const transcript = new ChannelTranscript({ channelId: SPAM.id });
  for (const t of turns) transcript.upsert(t);
  return { turns, transcript, anchorId: '700000000000000015' };
}

const BREAK = 'désolé, les bots ont des limites techniques et morales';
const TEASE = "c'est toi qui suis rien mdr";

/** @param {(req: any, i: number) => any} responder */
async function scene(responder, bots = true) {
  const { persona, people } = await setup();
  const { transcript, anchorId } = bots ? botsScene(people) : liveScene(people);
  const l = makeLlm({ responder });
  return { persona, people, transcript, anchorId, ...l };
}

/** The system prompt of the k-th chat call. @param {any} stub @param {number} k */
const systemOf = (stub, k) => stub.calls.filter((/** @type {any} */ c) => c.kind === 'chat')[k]?.req.messages[0].content ?? '';

test('G14 CADRE: the bot line only while the others talk about bots (every other prompt as before)', async () => {
  const { persona, people } = await setup();
  const line = BOT_TALK_LINE(persona.firstName);
  assert.equal(botTalkIn(botsScene(people).turns, persona.id), true);
  assert.equal(botTalkIn(liveScene(people).turns, persona.id), false);
  const sel = { opinions: [], relations: [], lore: [] };
  const base = { persona, guildName: null, botLabel: 'Camille (bot)', selection: /** @type {any} */ (sel), memory: null, people, modeSection: null };
  const without = systemSections(base).find((s) => s.id === 'A')?.text ?? '';
  const withLine = systemSections({ ...base, botTalk: true }).find((s) => s.id === 'A')?.text ?? '';
  assert.ok(!without.includes(line));
  assert.equal(withLine, `${without}\n${line}`);
  assert.match(line, /tu chambres, tu ignores ou tu joues le jeu/);
  assert.match(line, /sans jamais confirmer/);
  // the persona's own turns do not keep the topic alive
  const own = [liveTurn({ id: '700000000000000021', by: 'botCamille', text: 'les bots suivent pas', at: paris(21, 40) }, people)];
  assert.equal(botTalkIn(own, persona.id), false);
});

test('G14 composer: an answer out of character is rejected and the regeneration (in character) is sent', async () => {
  const s = await scene((_req, i) => [i === 0 ? BREAK : TEASE]);
  const claim = makeClaim({ anchorId: '700000000000000015', plan: makePlan({ ctxType: 'question_to_me', bucket: 'S', parts: 1, reasonText: 'Alex te pose une question' }) });
  const res = await compose(claim, composeDeps(s));
  assert.equal(res.kind, 'speak');
  if (res.kind !== 'speak') return;
  assert.equal(/** @type {any} */ (res).meta.calls, 2);
  assert.equal(/** @type {any} */ (res).meta.post[0].candidates[0].reject, 'character');
  assert.ok(res.parts.every((p) => !/limites|bots/i.test(p.text)));
  assert.ok(systemOf(s.stub, 0).includes(BOT_TALK_LINE(s.persona.firstName)), 'the CADRE line is in the prompt');
  const cue = /** @type {any} */ (s.stub.calls.filter((c) => c.kind === 'chat')[1]?.req)?.messages.at(-1).content ?? '';
  assert.match(cue, /sans te présenter en bot ni parler de tes limites/);
});

test('G14 composer: legitimate talk about bots goes out at the first call; no bot line in an ordinary conversation', async () => {
  for (const legit of ['le bot du serveur est encore mort', 'les bots discord c\'est nul']) {
    const s = await scene(() => [legit]);
    const claim = makeClaim({ anchorId: '700000000000000015', plan: makePlan({ ctxType: 'question_to_me', bucket: 'S', parts: 1, reasonText: 'Alex te pose une question' }) });
    const res = await compose(claim, composeDeps(s));
    assert.equal(/** @type {any} */ (res).meta.post[0].candidates[0].reject, null, legit);
    assert.equal(/** @type {any} */ (res).meta.calls, 1, legit);
  }
  const plain = await scene(() => ['ouais grave'], false);
  await compose(makeClaim(), composeDeps(plain));
  assert.ok(!systemOf(plain.stub, 0).includes('On parle de bots'));
});

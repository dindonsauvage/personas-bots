'use strict';
/**
 * G15 point 1 (live test 2026-10-20, paraphrased: the bots called each other « bot » — their prompt labelled the other
 * persona bots « Prénom (bot) », and a human's mention of a bot read « @Prénom (bot) »): what a persona reads names the
 * other persona bots by their plain first names; its own bot stays « (toi) », its twin « (le vrai) »; the neutral render
 * (memory call, stored mention text) keeps « (bot) »; a plain « @Prénom » written by a persona names the bot when the
 * bot, not the human, is the one in the conversation. SYNTHETIC people (Camille ↔ « exemple », Léa ↔ « lea-bot »).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { IDS, makePeople, paris, turn } = require('./helpers');
const { render } = require('../../src/core/render');

test('G15 labels: another persona bot by its plain first name for a persona or a shot viewer; « (bot) » only in the neutral render', () => {
  const p = makePeople();
  assert.equal(p.label(IDS.botLea, 'exemple'), 'Léa');
  assert.equal(p.label(IDS.botLea, { personId: 'alex' }), 'Léa');
  assert.equal(p.label(IDS.botLea, null), 'Léa (bot)');
  assert.equal(p.label(IDS.botCamille, 'exemple'), 'Camille (toi)');
  assert.equal(p.label(IDS.camille, 'exemple'), 'Camille (le vrai)');
  assert.equal(p.authorLabel({ id: IDS.botLea, kind: 'persona', personId: 'lea', personaId: 'lea-bot' }, 'exemple'), 'Léa');
});

test('G15 viewText: the « Prénom (bot) » written in a text becomes the viewer\'s label (other bot: plain; own bot: toi)', () => {
  const p = makePeople();
  const s = '@Léa (bot) et @Camille (bot) vous venez ? Léa (bot) a dit oui';
  assert.equal(p.viewText(s, 'exemple'), '@Léa et @Camille (toi) vous venez ? Léa a dit oui');
  assert.equal(p.viewText(s, 'lea-bot'), '@Léa (toi) et @Camille vous venez ? Léa (toi) a dit oui');
  assert.equal(p.viewText(s, null), s, 'neutral: as written');
  // a person's name with « (bot) » that is no persona's label is left alone; so is a word glued to it
  assert.equal(p.viewText('Alex (bot) ? HyperLéa (bot)', 'exemple'), 'Alex (bot) ? HyperLéa (bot)');
  assert.equal(p.viewText('rien à voir', 'exemple'), 'rien à voir');
});

test('G15 render: a mention of another bot reads « @Prénom », the transcript has no « (bot) » for a persona viewer', () => {
  const p = makePeople();
  const turns = [
    turn({ id: 'a', by: 'botLea', ts: paris(21, 0), text: 'on lance une partie ?' }),
    turn({ id: 'b', by: 'alex', ts: paris(21, 1), text: '@Léa (bot) carrément', replyTo: { id: 'a', authorId: IDS.botLea, excerpt: '' } }),
    turn({ id: 'c', by: 'sam', ts: paris(21, 2), text: 'mdr', replyTo: { id: 'b', authorId: IDS.alex, excerpt: '' } }),
    turn({ id: 'd', by: 'sam', ts: paris(21, 3), text: '@Camille (bot) tu viens ?' }),
    turn({ id: 'e', by: 'sam', ts: paris(21, 4), text: 'grave', replyTo: { id: 'b', authorId: IDS.alex, excerpt: '' } }),
  ];
  const { text } = render(turns, { viewer: 'exemple', people: p });
  assert.ok(!text.includes('(bot)'), text);
  assert.match(text, /\[21:00\] Léa : on lance une partie \?/);
  assert.match(text, /\[21:01\] Alex : @Léa carrément/);
  assert.match(text, /\[21:03\] Sam : @Camille \(toi\) tu viens \?/);
  assert.match(text, /\[21:04\] Sam ↪ Alex « @Léa carrément » : grave/, 'the reply excerpt too');
  // the neutral render keeps what a bot wrote apart (memory call)
  assert.match(render(turns, { viewer: null, people: p }).text, /\[21:00\] Léa \(bot\) : on lance/);
});

test('G15 resolveOutputMention: a plain « @Prénom » names the bot when the bot is the one in the conversation', () => {
  const p = makePeople();
  p.registerBotUser('lea-bot', IDS.botLea);
  // no context: the human, as before
  assert.deepEqual(p.resolveOutputMention('@Léa'), { userId: IDS.lea, kind: 'human' });
  // the bot is the author answered / a recent speaker, the human is not
  assert.deepEqual(p.resolveOutputMention('@Léa', { prefer: [IDS.botLea, IDS.alex] }), { userId: IDS.botLea, kind: 'persona' });
  assert.deepEqual(p.resolveOutputMention('@Léa', { prefer: [IDS.alex, IDS.botLea] }), { userId: IDS.botLea, kind: 'persona' });
  // the human comes first (answered, or more recent): the human
  assert.deepEqual(p.resolveOutputMention('@Léa', { prefer: [IDS.lea, IDS.botLea] }), { userId: IDS.lea, kind: 'human' });
  assert.deepEqual(p.resolveOutputMention('@Léa', { prefer: [IDS.alex] }), { userId: IDS.lea, kind: 'human' });
  // « (bot) » still names the bot account, whatever the context
  assert.deepEqual(p.resolveOutputMention('@Léa (bot)', { prefer: [IDS.lea] }), { userId: IDS.botLea, kind: 'persona' });
});

test('G15 review: a bot whose human is in the window too keeps « Prénom (bot) » (the two would read as one person)', () => {
  const p = makePeople();
  const turns = [
    turn({ id: 'a', by: 'botLea', ts: paris(21, 0), text: 'on lance une partie ?' }),
    turn({ id: 'b', by: 'lea', ts: paris(21, 1), text: 'non moi je dors' }),
    turn({ id: 'c', by: 'alex', ts: paris(21, 2), text: '@Léa (bot) vas-y lance', replyTo: { id: 'a', authorId: IDS.botLea, excerpt: '' } }),
  ];
  assert.deepEqual([...p.twinsHereIn(turns, 'exemple')], ['lea-bot']);
  const { text } = render(turns, { viewer: 'exemple', people: p });
  assert.match(text, /\[21:00\] Léa \(bot\) : on lance une partie \?/);
  assert.match(text, /\[21:01\] Léa : non moi je dors/);
  assert.match(text, /\[21:02\] Alex ↪ Léa \(bot\) « on lance une partie \? » : @Léa \(bot\) vas-y lance/);
  const v = { personaId: 'exemple', twinsHere: p.twinsHereIn(turns, 'exemple') };
  assert.equal(p.viewText('@Léa (bot) vas-y', v), '@Léa (bot) vas-y');
  assert.equal(p.authorLabel({ id: IDS.botLea, kind: 'persona', personId: 'lea', personaId: 'lea-bot' }, v), 'Léa (bot)');
  // the bot's own view: its human is « (le vrai) », itself « (toi) » — nothing changes
  assert.deepEqual([...p.twinsHereIn(turns, 'lea-bot')], []);
  assert.match(render(turns, { viewer: 'lea-bot', people: p }).text, /\[21:00\] Léa \(toi\) : on lance/);
  // only the human, or only a mention without the human: plain first names as before
  assert.deepEqual([...p.twinsHereIn([turns[1]], 'exemple')], []);
  assert.deepEqual([...p.twinsHereIn([turns[0], turns[2]], 'exemple')], []);
  // the human and a mention of the bot's account: the bot is there too
  assert.deepEqual([...p.twinsHereIn([turns[1], turns[2]], 'exemple')], ['lea-bot']);
  // a teacher-forced turn (the eval's human replayed as the persona) is no bot
  const tf = { ...turns[0], teacherForced: true };
  assert.deepEqual([...p.twinsHereIn([tf, turns[1]], 'exemple')], []);
});

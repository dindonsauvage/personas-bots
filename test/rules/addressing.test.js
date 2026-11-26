'use strict';
/**
 * Addressing rules (SPEC §7.1, §7.2) on synthetic French chat lines: vocative vs reference, the case-sensitive
 * alias "JO", twin-aware resolution, mentions, replies, bot aliases, continuity, anchors. Every case runs against
 * the FakePeople double and against the real People (core/people.js).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { analyze, explicitOtherTargetFor, anchorOf, namePosition } = require('../../src/core/addressing');
const { buildScene } = require('../../src/core/scene');
const { foldText } = require('../../src/core/normalize');
const { FakePeople, makePeopleFile, makePersonas, scenario, twins, U, T0, MIN } = require('./helpers');

/** @typedef {import('../../src/types').Addressing} Addressing */
/** @typedef {import('../../src/types').TwinState} TwinState */
/** @typedef {import('../../src/core/addressing').PeopleLike} PeopleLike */
/** @typedef {Parameters<typeof scenario>[0]} Lines */

/** @type {[string, () => PeopleLike][]} */
const IMPLS = [['FakePeople', () => new FakePeople(makePeopleFile(), makePersonas())]];
try {
  const { People } = require('../../src/core/people');
  IMPLS.push(['People', () => People.load(makePeopleFile(), makePersonas())]);
} catch (err) {
  test('real People', { skip: `core/people.js not loadable: ${/** @type {Error} */ (err).message}` }, () => {});
}

/**
 * @param {PeopleLike} people
 * @param {Lines} history
 * @param {Lines} burstLines
 * @param {{ twin?: TwinState, personaIds?: string[] }} [o]
 */
function run(people, history, burstLines, o = {}) {
  const { burst, transcript } = scenario(history, burstLines);
  const scene = buildScene(burst, transcript);
  const A = analyze(burst, transcript, people, twins(o.twin), scene, { personaIds: o.personaIds });
  return { A, scene, burst };
}

/**
 * One message by Léa (no persona), no history.
 * @param {PeopleLike} people
 * @param {string} text
 * @param {{ twin?: TwinState, mentions?: string[] }} [o]
 */
const say = (people, text, o = {}) => run(people, [], [{ by: 'lea', text, mentions: o.mentions }], o).A;

/** Weights only, for compact assertions. @param {Addressing['bots']|Addressing['humans']} r */
const weights = (r) => Object.fromEntries(Object.entries(r).map(([k, e]) => [k, e.w]));

/**
 * [text, personId, expected weight] — a vocative is 0.7 with a 2nd person, a question or an imperative in the message,
 * 0.5 bare (A9.4), a reference 0.3 (§7.1).
 */
const NAME_CASES = /** @type {const} */ ([
  ["camille t'en penses quoi", 'camille', 0.7],
  ["t'en penses quoi camille", 'camille', 0.7],
  ["t'en penses quoi camille ?", 'camille', 0.7],
  ['il est nul alex', 'alex', 0.3],
  ['alex il est nul', 'alex', 0.3],
  ['alex est nul', 'alex', 0.3],
  ["alex m'a saoulé", 'alex', 0.3],
  ["j'ai vu alex hier au parc", 'alex', 0.3],
  ['salut alex ça va', 'alex', 0.5],
  ["ouais alex, t'as raison", 'alex', 0.7],
  ["mdr. alex t'es nul", 'alex', 0.7],
  ["j'ai parlé à alex", 'alex', 0.3],
  ["c'est qui alex ?", 'alex', 0.3],
  ["l'ami d'alex est là", 'alex', 0.3],
  ['bien joué alex mdr', 'alex', 0.5],
  ['viens alex stp', 'alex', 0.7],
  ['alexxx tu fous quoi', 'alex', 0.7],
  ["Noémie t'es où ?", 'noemie', 0.7],
  ["NOEMIE T'ES OU", 'noemie', 0.7],
  ['cam, tu viens ?', 'camille', 0.7],
  ["t'es là camille ?", 'camille', 0.7],
  ["t'es sûr alex ?", 'alex', 0.7],
  ['alex à toi de jouer', 'alex', 0.7],
  ['alex a gagné', 'alex', 0.3],
  // "à" folds to "a": a farewell after the name is not "alex a …"
  ['salut alex à demain', 'alex', 0.5],
  ['merci alex à plus', 'alex', 0.5],
  ['alex à table !', 'alex', 0.5],
  // A9.4: an imperative makes a vocative an address; a bare vocative stays below 0.7
  ['alex regarde ça', 'alex', 0.7],
  ['regarde alex', 'alex', 0.7],
  ['alex, viens voir', 'alex', 0.7],
  ['dis-moi alex', 'alex', 0.7],
  ['alex stp', 'alex', 0.7],
  ['alex trop drôle', 'alex', 0.5],
  ['alex joue ce soir', 'alex', 0.5],
  ['alex a plus de vies que toi', 'alex', 0.3],
  // the case-sensitive alias "JO"
  ['JO ?', 'jeanol', 0.7],
  ['JO est en retard', 'jeanol', 0.3],
  ["t'as vu JO hier", 'jeanol', 0.3],
  ['Jean-Olivier viens voir', 'jeanol', 0.7],
  // a vocativeOnly alias
  ['sam tu viens ?', 'sam', 0.7],
]);

/** [text, personId] — not a name of that person at all. */
const NOT_NAMES = /** @type {const} */ ([
  ['jo ?', 'jeanol'],
  ['Jo tu viens', 'jeanol'],
  ['super, à plus', 'jeanol'],
  ['le joujou de ma voisine', 'jeanol'],
  ["j'ai vu sam hier", 'sam'],
  ['@Alex tu viens ?', 'alex'],
  ['on se fait une partie de camembert', 'camille'],
]);

for (const [implName, makePeople] of IMPLS) {
  test(`${implName}: vocative (0.7 with a cue, 0.5 bare) vs reference (0.3)`, () => {
    const people = makePeople();
    const got = NAME_CASES.map(([text, personId]) => [text, personId, say(people, text).humans[personId]?.w]);
    assert.deepEqual(got, NAME_CASES.map((c) => [...c]));
    for (const [text, personId] of NAME_CASES) assert.equal(say(people, text).humans[personId]?.why, 'name', text);
    const absent = NOT_NAMES.map(([text, personId]) => [text, say(people, text).humans[personId]]);
    assert.deepEqual(absent, NOT_NAMES.map(([text]) => [text, undefined]));
  });

  test(`${implName}: names joined by "et" share one position`, () => {
    const people = makePeople();
    assert.deepEqual(weights(say(people, 'alex et camille vous venez ?').humans), { alex: 0.7, camille: 0.7 });
    assert.deepEqual(weights(say(people, 'alex et camille sont nuls').humans), { alex: 0.3, camille: 0.3 });
    assert.deepEqual(weights(say(people, "j'ai vu alex et camille").humans), { alex: 0.3, camille: 0.3 });
  });

  test(`${implName}: A7.3 shared vocative — a vocativeOnly alias joined by "et" to a vocative name is addressed`, () => {
    const people = makePeople();
    assert.deepEqual(weights(say(people, 'camille et sam vous venez ?').humans), { camille: 0.7, sam: 0.7 });
    assert.deepEqual(weights(say(people, 'sam et camille vous venez ?').humans), { camille: 0.7, sam: 0.7 });
    // at a reference position the vocativeOnly alias is dropped, the word alias stays a reference
    assert.deepEqual(weights(say(people, 'camille et sam sont nuls').humans), { camille: 0.3 });
    assert.deepEqual(weights(say(people, "j'ai vu camille et sam").humans), { camille: 0.3 });
  });

  test(`${implName}: twin-aware name resolution (§7.2)`, () => {
    const people = makePeople();
    const text = "camille t'en penses quoi";
    for (const twin of /** @type {const} */ (['HERE', 'ELSEWHERE'])) {
      const A = say(people, text, { twin });
      assert.deepEqual(A.humans, { camille: { w: 0.7, why: 'name' } }, twin);
      assert.deepEqual(A.bots, {}, `${twin}: the bot gets 0`);
    }
    const away = say(people, text, { twin: 'AWAY' });
    assert.deepEqual(away.humans, { camille: { w: 0.7, why: 'name' } });
    assert.deepEqual(away.bots, { cambot: { w: 0.7, why: 'name' } });

    const realLife = run(people, [], [{ by: 'lea', text: 'camille tu viens samedi ?' }], { twin: 'AWAY' });
    assert.equal(realLife.scene.realWorld, true);
    assert.deepEqual(weights(realLife.A.bots), { cambot: 0.14 }, '× 0.2 in a real-life scene');
    assert.deepEqual(weights(realLife.A.humans), { camille: 0.7 });

    assert.deepEqual(weights(say(people, 'il est nul alex', { twin: 'AWAY' }).bots), { alexbot: 0.3 });
    assert.deepEqual(say(people, "Noémie t'es où ?", { twin: 'AWAY' }).bots, {}, 'no persona, no bot');
  });

  test(`${implName}: mentions address exactly the pinged account`, () => {
    const people = makePeople();
    const bot = say(people, "@Camille (bot) t'es nulle", { mentions: [U.cambot], twin: 'AWAY' });
    assert.deepEqual(bot.bots, { cambot: { w: 1, why: 'mention' } });
    assert.deepEqual(bot.humans, {}, 'the mention label is not read as a name');
    const human = say(people, '@Camille tu viens ?', { mentions: [U.camille], twin: 'AWAY' });
    assert.deepEqual(human.humans, { camille: { w: 1, why: 'mention' } });
    assert.deepEqual(human.bots, {}, 'pinging the human is not resolved to the bot');
    assert.deepEqual(say(people, '@Inconnu tu viens ?', { mentions: [U.stranger] }).humans, {});
  });

  test(`${implName}: replies address the author of the replied message`, () => {
    const people = makePeople();
    const toBot = run(people, [{ by: 'cambot', text: 'je suis la meilleure', id: 'b1' }],
      [{ by: 'lea', text: "n'importe quoi", replyTo: { id: 'b1', authorId: U.cambot } }]);
    assert.deepEqual(toBot.A.bots, { cambot: { w: 1, why: 'reply' } });

    const toHuman = run(people, [{ by: 'alex', text: 'je suis le meilleur', id: 'h1' }],
      [{ by: 'lea', text: "n'importe quoi", replyTo: { id: 'h1', authorId: U.alex } }]);
    assert.deepEqual(toHuman.A.humans, { alex: { w: 1, why: 'reply' } });

    const unknownAnchor = run(people, [], [{ by: 'lea', text: 'hein', replyTo: { id: 'gone', authorId: U.alexbot } }]);
    assert.deepEqual(unknownAnchor.A.bots, { alexbot: { w: 1, why: 'reply' } }, 'anchor not in the transcript → People');

    const shadow = run(people, [{ by: 'alexbot', text: 'je dis un truc', id: 't1', teacherForced: true }],
      [{ by: 'lea', text: 'ah bon', replyTo: { id: 't1', authorId: U.alex } }]);
    assert.deepEqual(shadow.A.bots, { alexbot: { w: 1, why: 'reply' } }, 'sim relabelling wins over the raw author id');

    const own = run(people, [{ by: 'lea', text: 'je reviens', id: 'own' }], [{ by: 'lea', text: 'bon', replyTo: { id: 'own', authorId: U.lea } }]);
    assert.deepEqual([own.A.bots, own.A.humans], [{}, {}]);
  });

  test(`${implName}: bot aliases (0.9) and "le bot"`, () => {
    const people = makePeople();
    const faux = say(people, "faux camille t'es nulle");
    assert.deepEqual(faux.bots, { cambot: { w: 0.9, why: 'botAlias' } });
    assert.equal(faux.humans.camille, undefined, 'a name inside a bot alias is not the human');
    assert.deepEqual(weights(say(people, 'camille (bot) dis un truc').bots), { cambot: 0.9 });

    const one = run(people, [{ by: 'cambot', text: 'je suis là' }, { by: 'alex', text: 'ok' }], [{ by: 'lea', text: "le bot il dit n'importe quoi" }]);
    assert.deepEqual(one.A.bots, { cambot: { w: 0.9, why: 'botAlias' } });
    const two = run(people, [{ by: 'cambot', text: 'je suis là' }, { by: 'alexbot', text: 'moi aussi' }],
      [{ by: 'lea', text: "le bot il dit n'importe quoi" }]);
    assert.deepEqual(two.A.bots, {}, 'two personas spoke: ambiguous');
  });

  test(`${implName}: continuity (0.6) to the last interlocutor`, () => {
    const people = makePeople();
    const chat = /** @type {Lines} */ ([{ by: 'lea', text: "t'as vu le match hier" }, { by: 'alexbot', text: "ouais c'était nul" }]);
    assert.deepEqual(run(people, chat, [{ by: 'lea', text: "tu dis n'importe quoi" }]).A.bots, { alexbot: { w: 0.6, why: 'continuity' } });

    const stale = /** @type {Lines} */ ([{ by: 'lea', text: "t'as vu le match", ts: T0 - 6 * MIN }, { by: 'alexbot', text: 'ouais', ts: T0 - 4 * MIN }]);
    assert.deepEqual(run(people, stale, [{ by: 'lea', text: "tu dis n'importe quoi" }]).A.bots, {}, 'older than 3 min');

    const other = run(people, chat, [{ by: 'lea', text: "camille tu dis n'importe quoi" }]);
    assert.deepEqual([weights(other.A.bots), weights(other.A.humans)], [{}, { camille: 0.7 }], 'another vocative wins');

    const pinged = run(people, chat, [{ by: 'lea', text: '@Inconnu tu viens', mentions: [U.stranger] }]);
    assert.deepEqual(pinged.A.bots, {}, 'a ping to someone else is another target');

    const third = /** @type {Lines} */ ([...chat, { by: 'noemie', text: 'vous parlez de quoi' }]);
    assert.deepEqual(run(people, third, [{ by: 'lea', text: "tu dis n'importe quoi" }]).A.bots, {}, 'alternation broken');

    const answered = /** @type {Lines} */ ([
      { by: 'lea', text: "t'as vu le match hier", id: 'q1' }, { by: 'alexbot', text: 'ouais' },
      { by: 'noemie', text: 'moi je dormais', replyTo: { id: 'q1', authorId: U.lea } },
    ]);
    assert.deepEqual(run(people, answered, [{ by: 'lea', text: 'tu rates rien' }]).A.humans, { noemie: { w: 0.6, why: 'continuity' } });

    assert.deepEqual(run(people, chat, [{ by: 'lea', text: "c'est n'importe quoi" }]).A.bots, {}, 'no second person');
  });

  test(`${implName}: G16 follow-up (0.9) — a short question or an imperative right after the interlocutor's message`, () => {
    const people = makePeople();
    // the bot answered Léa: her short question and her bare imperative are meant for it
    const chat = /** @type {Lines} */ ([{ by: 'lea', text: 'vous avez des gifs de chats' }, { by: 'alexbot', text: "j'en ai un de raton laveur" }]);
    assert.deepEqual(run(people, chat, [{ by: 'lea', text: 'envoie' }]).A.bots, { alexbot: { w: 0.9, why: 'followUp' } });
    assert.deepEqual(run(people, chat, [{ by: 'lea', text: 'à quoi ?' }]).A.bots, { alexbot: { w: 0.9, why: 'followUp' } });
    assert.deepEqual(run(people, chat, [{ by: 'lea', text: 'vas-y montre' }]).A.bots, { alexbot: { w: 0.9, why: 'followUp' } });
    const two = run(people, chat, [{ by: 'lea', text: 'ptdrr wtf' }, { by: 'lea', text: 'envoie' }, { by: 'lea', text: 'montre', id: 'f2' }, { by: 'lea', text: 'ahhhh' }], { personaIds: ['alexbot', 'cambot'] });
    assert.deepEqual(weights(two.A.bots), { alexbot: 0.9 });
    assert.equal(anchorOf(two.A, 'alexbot'), 'f2', 'anchored on the latest follow-up, not on the last message');
    assert.equal(explicitOtherTargetFor(two.A, { personId: 'camille', personaId: 'cambot' }), true, 'for the other bots it is meant for someone else');

    // not a follow-up: a statement, a laugh, a long question, a group cue, an explicit other target
    assert.deepEqual(run(people, chat, [{ by: 'lea', text: 'trop bien' }]).A.bots, {});
    assert.deepEqual(run(people, chat, [{ by: 'lea', text: 'ptdrr' }]).A.bots, {});
    assert.deepEqual(run(people, chat, [{ by: 'lea', text: 'et sinon on mange où ce soir les gars ?' }]).A.bots, {});
    assert.deepEqual(run(people, chat, [{ by: 'lea', text: 'qqn a mieux ?' }]).A.bots, {});
    const other = run(people, chat, [{ by: 'lea', text: 'camille envoie' }]);
    assert.deepEqual([weights(other.A.bots), weights(other.A.humans)], [{}, { camille: 0.7 }]);

    // the 2nd-person continuity still reads as before when the follow-up form is absent
    assert.deepEqual(run(people, chat, [{ by: 'lea', text: "tu dis n'importe quoi là franchement" }]).A.bots, { alexbot: { w: 0.6, why: 'continuity' } });

    // not in an exchange: the previous speaker is only the other speaker of the last minutes, he was not talking to her
    const aside = /** @type {Lines} */ ([{ by: 'alexbot', text: 'bon je vais manger' }]);
    assert.deepEqual(run(people, aside, [{ by: 'lea', text: 'pourquoi ?' }]).A.bots, {});
    // someone else spoke in between: the follow-up goes to that speaker only if he was in an exchange with her
    const third = /** @type {Lines} */ ([...chat, { by: 'noemie', text: 'moi je dors' }]);
    assert.deepEqual(run(people, third, [{ by: 'lea', text: 'envoie' }]).A.bots, {});
    // older than 3 min
    const stale = /** @type {Lines} */ ([{ by: 'lea', text: 'vous avez des gifs', ts: T0 - 6 * MIN }, { by: 'alexbot', text: "j'en ai un", ts: T0 - 4 * MIN }]);
    assert.deepEqual(run(people, stale, [{ by: 'lea', text: 'envoie' }]).A.bots, {});
  });

  test(`${implName}: group and question come from the scene`, () => {
    const people = makePeople();
    const g = say(people, 'qqn chaud pour une game');
    assert.deepEqual([g.group, g.question], [true, true]);
    const everyone = run(people, [], [{ by: 'lea', text: '@everyone soirée ce soir', everyone: true }]).A;
    assert.equal(everyone.group, true);
  });

  test(`${implName}: explicitOtherTarget`, () => {
    const people = makePeople();
    const A = say(people, "alex t'en penses quoi");
    assert.equal(A.explicitOtherTarget, true);
    assert.equal(explicitOtherTargetFor(A, { personId: 'alex', personaId: 'alexbot' }), true, 'twin HERE: the human is addressed, not his bot');
    assert.equal(explicitOtherTargetFor(A, { personId: 'camille', personaId: 'cambot' }), true);
    assert.equal(explicitOtherTargetFor(A, { personId: 'alex' }), false, 'offline subject');
    const away = say(people, "alex t'en penses quoi", { twin: 'AWAY' });
    assert.equal(explicitOtherTargetFor(away, { personId: 'alex', personaId: 'alexbot' }), false, 'the name reached both: one candidate');
    const realLife = say(people, 'alex tu viens samedi ?', { twin: 'AWAY' });
    assert.equal(explicitOtherTargetFor(realLife, { personId: 'alex', personaId: 'alexbot' }), false, 'also when discounted (× 0.2)');
    const ping = say(people, '@Alex tu viens ?', { mentions: [U.alex], twin: 'AWAY' });
    assert.equal(explicitOtherTargetFor(ping, { personId: 'alex', personaId: 'alexbot' }), true, 'a ping to the human is not for the bot');
    assert.equal(say(people, 'il est nul alex').explicitOtherTarget, false, 'a reference is not explicit');
  });

  test(`${implName}: per-persona anchor (§7.2)`, () => {
    const people = makePeople();
    const { A, burst } = run(people, [], [
      { by: 'lea', text: 'salut' },
      { by: 'lea', text: '@Camille (bot) tu fais quoi', mentions: [U.cambot] },
      { by: 'lea', text: 'allo ?' },
    ], { personaIds: ['alexbot'] });
    const [m1, m2, m3] = burst.turns.map((t) => t.id);
    assert.equal(A.anchorFor.cambot, m2, 'the message addressing the persona');
    assert.equal(A.anchorFor.alexbot, m3, 'else the last question');
    assert.equal(anchorOf(A, 'jobot'), m3);
    assert.notEqual(m1, m3);
    const noQuestion = run(people, [], [{ by: 'lea', text: "c'est quoi ce jeu ?" }, { by: 'lea', text: 'bref' }]);
    assert.equal(anchorOf(noQuestion.A, 'cambot'), noQuestion.burst.turns[0].id);
    const plain = run(people, [], [{ by: 'lea', text: 'salut' }, { by: 'lea', text: 'bref' }]);
    assert.equal(anchorOf(plain.A, 'cambot'), plain.burst.turns[1].id, 'else the last message');

    const best = run(people, [], [{ by: 'lea', text: "j'ai vu alex" }, { by: 'lea', text: "alex t'en penses quoi ?" }], { twin: 'AWAY' });
    assert.deepEqual(weights(best.A.bots), { alexbot: 0.7 }, 'max over the burst');
    assert.equal(best.A.anchorFor.alexbot, best.burst.turns[1].id);
  });

  test(`${implName}: the author never addresses himself; commands address nobody`, () => {
    const people = makePeople();
    assert.deepEqual(run(people, [], [{ by: 'camille', text: 'camille elle est trop forte' }]).A.humans, {});
    assert.deepEqual(run(people, [], [{ by: 'cambot', text: "@Camille (bot) c'est moi", mentions: [U.cambot] }]).A.bots, {});
    assert.deepEqual(weights(run(people, [], [{ by: 'camille', text: 'faux camille tais-toi' }]).A.bots), { cambot: 0.9 },
      'the twin can address his own bot');
    const cmd = run(people, [], [{ by: 'lea', text: '!kick alex', isCommand: true }]).A;
    assert.deepEqual([cmd.bots, cmd.humans], [{}, {}]);
  });

  test(`${implName}: each message is read from its own author's point of view (mixed or interleaved bursts)`, () => {
    const people = makePeople();
    const mixed = run(people, [], [{ by: 'lea', text: 'qqn chaud ?' }, { by: 'alex', text: '@Léa moi', mentions: [U.lea] }]);
    assert.deepEqual(mixed.A.humans, { lea: { w: 1, why: 'mention' } }, "the second author's ping of the first author counts");

    const exchange = run(people, [], [
      { by: 'lea', text: "t'as vu le match hier" }, { by: 'alexbot', text: "ouais c'était nul" }, { by: 'lea', text: "tu dis n'importe quoi" },
    ]);
    assert.deepEqual(exchange.A.bots, { alexbot: { w: 0.6, why: 'continuity' } }, "Léa's interlocutor inside the burst");

    // only Léa's turns form the burst; the bot answered in between
    const { burst, transcript } = scenario([], [
      { by: 'lea', text: "t'as vu le match hier" }, { by: 'alexbot', text: "ouais c'était nul" }, { by: 'lea', text: "tu dis n'importe quoi" },
    ]);
    const own = { ...burst, turns: [burst.turns[0], burst.turns[2]] };
    const A = analyze(own, transcript, people, twins(), buildScene(own, transcript));
    assert.deepEqual(A.bots, { alexbot: { w: 0.6, why: 'continuity' } }, 'a turn posted between two burst turns is history');
  });

  test(`${implName}: a persona bot is not its human twin (it can name or ping him); a teacher-forced turn is`, () => {
    const people = makePeople();
    const ping = run(people, [], [{ by: 'cambot', text: "@Camille t'es où ?", mentions: [U.camille] }], { twin: 'AWAY' }).A;
    assert.deepEqual([ping.humans, ping.bots], [{ camille: { w: 1, why: 'mention' } }, {}]);
    const named = run(people, [], [{ by: 'cambot', text: 'camille tu viens ?' }], { twin: 'AWAY' }).A;
    assert.deepEqual([weights(named.humans), named.bots], [{ camille: 0.7 }, {}], 'never resolved to the author bot itself');
    const shadow = run(people, [], [{ by: 'cambot', text: 'camille tu viens ?', teacherForced: true }], { twin: 'AWAY' }).A;
    assert.deepEqual([shadow.humans, shadow.bots], [{}, {}], 'the human himself, relabelled by the sim');
  });

  test(`${implName}: without opts.lexicons, analyze reads the burst with the scene's lexicons`, () => {
    const people = makePeople();
    const { burst, transcript } = scenario([{ by: 'lea', text: 'on parle de quoi' }, { by: 'alexbot', text: 'du match' }],
      [{ by: 'lea', text: "vous dites n'importe quoi" }]);
    const custom = buildScene(burst, transcript, { secondPerson: ['vous'] });
    assert.deepEqual(analyze(burst, transcript, people, twins(), custom).bots, { alexbot: { w: 0.6, why: 'continuity' } });
    const core = buildScene(burst, transcript);
    assert.deepEqual(analyze(burst, transcript, people, twins(), core).bots, {}, '"vous" is not the 2nd person singular');
  });

  test(`${implName}: scene.ctxTypeFor sees the addressing`, () => {
    const people = makePeople();
    const { scene } = run(people, [], [{ by: 'lea', text: '@Camille (bot) tu viens ?', mentions: [U.cambot] }]);
    assert.equal(scene.ctxTypeFor('cambot'), 'question_to_me');
    assert.equal(scene.ctxTypeFor('alexbot'), 'statement');
  });

  test(`${implName}: deterministic`, () => {
    const make = () => run(makePeople(), [{ by: 'alexbot', text: 'ouais' }], [{ by: 'lea', text: "JO t'en penses quoi ?" }, { by: 'lea', text: 'tu dis rien' }], { twin: 'AWAY' }).A;
    assert.deepEqual(make(), make());
  });
}

test('a People that ignores case still cannot match "jo" for the case alias "JO"', () => {
  const sloppy = new FakePeople(makePeopleFile(), makePersonas(), { caseInsensitive: true });
  assert.equal(sloppy.matchNames('jo ?').length, 1, 'the double does match it');
  assert.equal(say(sloppy, 'jo ?').humans.jeanol, undefined);
  assert.equal(say(sloppy, 'JO ?').humans.jeanol?.w, 0.7);
});

test('namePosition on folded text', () => {
  /** @param {string} text @param {string} name */
  const pos = (text, name) => {
    const f = foldText(text);
    const i = f.indexOf(name);
    return namePosition(f, i, i + name.length, /(?:^|\s)(?:tu|t'|toi)/u.test(f));
  };
  assert.equal(pos('eh oh alex viens', 'alex'), 'vocative');
  assert.equal(pos('il est où alex ?', 'alex'), 'reference', 'right dislocation');
  assert.equal(pos("t'as vu ce qu'il a fait alex", 'alex'), 'vocative', 'second person: a vocative after all');
  assert.equal(pos('il faut venir alex', 'alex'), 'vocative', 'impersonal "il faut"');
  assert.equal(pos('demande à alex', 'alex'), 'reference');
  assert.equal(pos("en vrai alex a raison", 'alex'), 'reference');
});

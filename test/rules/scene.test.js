'use strict';
/** Scene rules (SPEC §7.3) on synthetic French chat lines. */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildScene, ctxTypeOf, analyzeTurn, isTrivialTurn, compileLexicons, countWords, tokenize, turnsBefore, burstTimeline,
} = require('../../src/core/scene');
const { LEXICONS, compileLexicons: compileCoreLexicons } = require('../../src/core/lexicons');
const { turn, burstOf, scenario, T0, S, MIN } = require('./helpers');

/** @typedef {import('../../src/types').Addressing} Addressing */
/** @typedef {import('../../src/types').Turn} Turn */

/** @param {string} text @param {Partial<Parameters<typeof turn>[0]>} [o] */
const info = (text, o = {}) => analyzeTurn(turn({ text, ...o }));
/** @param {string[]} texts */
const sceneOf = (...texts) => buildScene(burstOf(texts.map((text, i) => turn({ text, ts: T0 + i * S }))), null);

/**
 * @param {Partial<Addressing>} [a]
 * @returns {Addressing}
 */
const addr = (a = {}) => ({ bots: {}, humans: {}, group: false, question: false, explicitOtherTarget: false, anchorFor: {}, ...a });

const IMAGE = [{ kind: /** @type {const} */ ('image'), label: '[image]' }];

test('question: "?", interrogative starts (after interjections or laughs), never inside placeholders or URLs', () => {
  for (const text of [
    'PE ?', 'tu viens ce soir', 'est-ce que qqn a vu le match', 'bah pourquoi il a fait ça', 'mdr qui a fait ça',
    "c'est quoi ce jeu", 'vous faites quoi', 'qqn chaud pour une game', 'chaud pour une game', "ok. y'a qui ce soir",
  ]) assert.equal(info(text).question, true, text);
  for (const text of ["j'ai mangé des pâtes", 'celui qui perd paye', 'il est nul camille', 'bien joué']) {
    assert.equal(info(text).question, false, text);
  }
  const yt = [{ kind: /** @type {const} */ ('link'), label: '[lien youtube : « pourquoi ? »]' }];
  assert.equal(info('[lien youtube : « pourquoi ? »]', { media: yt }).question, false);
  assert.equal(info('https://example.com/page?q=1').question, false);
});

test('group: cues as whole words, @everyone/@here only from a human', () => {
  assert.equal(sceneOf('qqn chaud pour une game').group, true);
  assert.equal(sceneOf('vous faites quoi ce soir').group, true);
  assert.equal(sceneOf('les gars venez voir').group, true);
  assert.equal(sceneOf('on a rendez-vous demain').group, false, '"vous" inside "rendez-vous"');
  assert.equal(sceneOf("j'ai faim").group, false);

  const ping = (/** @type {Parameters<typeof turn>[0]} */ o) => buildScene(burstOf([turn({ text: '@everyone soirée ce soir', everyone: true, ...o })]), null);
  assert.equal(ping({ by: 'lea' }).group, true);
  assert.equal(ping({ by: 'cambot' }).group, false, 'a persona bot cannot rally the group');
  assert.equal(ping({ by: 'cambot', teacherForced: true }).group, true, 'teacher-forced turns count as human');
});

test('laughOnly: every token a laugh, an emoji or "?"', () => {
  for (const text of ['mdrrrr', 'PTDRRR 😂', '😂😂', '?', 'XD', 'ahahahah', 'mdr.', ':pepe_rire:']) {
    assert.equal(sceneOf(text).laughOnly, true, text);
  }
  for (const text of ["mdr t'es nul", '...', 'ok']) assert.equal(sceneOf(text).laughOnly, false, text);
  assert.equal(buildScene(burstOf([turn({ text: '[image]', media: IMAGE })]), null).laughOnly, false);
  assert.equal(sceneOf('mdrrr', 'ptdr').laughOnly, true, 'every message of the burst');
  assert.equal(sceneOf('mdrrr', 'non mais sérieux').laughOnly, false);
});

test('laugh tokens: stretched forms of a laugh, not a shorter word nor a lone "ha"', () => {
  const core = compileLexicons(null);
  for (const t of ['haha', 'ahah', 'ahahah', 'hahah', 'mdrrr', 'jpp', 'lool', 'xd']) assert.equal(core.laughToken(t), true, t);
  for (const t of ['ha', 'hah', 'ah', 'jp']) assert.equal(core.laughToken(t), false, t);
  assert.equal(compileLexicons({ laughs: ['mdr'] }).laughToken('aha'), false, 'the built-in rule needs two "ha"');
  const custom = compileLexicons({ laughs: ['jpp', 'lol'] });
  assert.deepEqual(['jp', 'jppp', 'lol', 'lool', 'lo'].map((t) => custom.laughToken(t)), [false, true, true, true, false]);
  assert.equal(info('ha ouais').hasLaugh, false, '"ha ouais" is "ah ouais"');
  assert.equal(sceneOf('ha ouais').reactClass, 'other');
});

test('mediaOnly / linkOnly: placeholders only', () => {
  const one = (/** @type {string} */ text, /** @type {Turn['media']} */ media = []) => buildScene(burstOf([turn({ text, media })]), null);
  const image = one('[image]', IMAGE);
  assert.deepEqual([image.mediaOnly, image.linkOnly], [true, false]);
  const gif = one('[gif : crying cat]', [{ kind: 'gif', label: '[gif : crying cat]' }]);
  assert.deepEqual([gif.mediaOnly, gif.linkOnly], [true, false]);
  const yt = one('[lien youtube : « Un titre »]', [{ kind: 'link', label: '[lien youtube : « Un titre »]' }]);
  assert.deepEqual([yt.mediaOnly, yt.linkOnly], [false, true]);
  const bare = one('https://example.com/un-article');
  assert.deepEqual([bare.mediaOnly, bare.linkOnly], [false, true]);
  const captioned = one('regarde ça [image]', IMAGE);
  assert.deepEqual([captioned.mediaOnly, captioned.linkOnly], [false, false]);
  const mixed = buildScene(burstOf([
    turn({ text: '[image]', media: IMAGE }),
    turn({ text: '[lien]', media: [{ kind: 'link', label: '[lien]' }], ts: T0 + S }),
  ]), null);
  assert.deepEqual([mixed.mediaOnly, mixed.linkOnly], [true, false]);
});

test('realWorld: a real-life cue together with a question or the second person', () => {
  for (const text of ['tu viens samedi ?', "t'es dispo ce soir", 'on se voit à 21h ?', 'demain tu bosses ?']) {
    assert.equal(sceneOf(text).realWorld, true, text);
  }
  for (const text of ['demain je bosse', "samedi c'était cool", "j'ai joué 2h"]) assert.equal(sceneOf(text).realWorld, false, text);
  assert.equal(sceneOf('on se voit samedi', "t'es chaud ?").realWorld, true, 'combined over the burst');
});

test('distressCue: lexicon prefilter only', () => {
  assert.equal(sceneOf("j'ai envie de mourir").distressCue, true);
  assert.equal(sceneOf('je meurs de rire').distressCue, false);
});

test('reactClass', () => {
  assert.equal(sceneOf('mdrrr').reactClass, 'laugh');
  assert.equal(buildScene(burstOf([turn({ text: '[image]', media: IMAGE })]), null).reactClass, 'media');
  assert.equal(sceneOf('je suis trop triste').reactClass, 'sad');
  assert.equal(sceneOf("j'ai eu mon permis").reactClass, 'announce');
  assert.equal(sceneOf('vous faites quoi ?').reactClass, 'question');
  assert.equal(sceneOf('il est tombé dans les escaliers mdr').reactClass, 'laugh');
  assert.equal(sceneOf('je mange des pâtes').reactClass, 'other');
});

test('words: placeholders and URLs excluded, elisions and hyphens kept in one word', () => {
  assert.equal(countWords('salut ça va [image] https://example.com/x'), 3);
  assert.equal(countWords("t'en penses quoi"), 3);
  assert.equal(countWords('peut-être 😂 !!'), 1);
  assert.equal(sceneOf('salut ça va', "t'en penses quoi").words, 6);
  assert.deepEqual(tokenize('ok :pepe: 😂😂 !'), [
    { t: 'ok', k: 'word' }, { t: ':pepe:', k: 'emoji' }, { t: '😂😂', k: 'emoji' }, { t: '!', k: 'punct' },
  ]);
});

test('commands, deleted, system and external-bot messages are not speech', () => {
  const s = buildScene(burstOf([turn({ text: '!play camille ?', isCommand: true })]), null);
  assert.deepEqual([s.question, s.words, s.laughOnly, s.reactClass], [false, 0, false, 'other']);
  const ext = buildScene(burstOf([turn({ by: 'extbot', text: 'qqn veut jouer ?' })]), null);
  assert.equal(ext.question, false);
});

test('isTrivialTurn (§9.3): laugh-only, emoji-only or ≤ 2 tokens, never with media', () => {
  for (const text of ['ouais grave', 'mdr', '😂', 'ok', '?', 'PE ?']) assert.equal(isTrivialTurn(turn({ text })), true, text);
  for (const text of ['ok je vois ce que tu veux dire', 'non mais sérieux']) assert.equal(isTrivialTurn(turn({ text })), false, text);
  assert.equal(isTrivialTurn(turn({ text: '[image]', media: IMAGE })), false);
});

test('ctxTypeFor: question_to_me, addressed, group_q, media, banter, statement', () => {
  const q = sceneOf('tu viens ce soir ?');
  assert.equal(ctxTypeOf(q, addr({ bots: { cambot: { w: 0.7, why: 'name' } } }), { personaId: 'cambot' }), 'question_to_me');
  assert.equal(ctxTypeOf(q, addr({ bots: { cambot: { w: 0.6, why: 'continuity' } } }), { personaId: 'cambot' }), 'question_to_me');
  assert.equal(ctxTypeOf(q, addr({ bots: { cambot: { w: 0.3, why: 'name' } } }), { personaId: 'cambot' }), 'group_q', 'a reference is not an address');
  assert.equal(ctxTypeOf(q, addr(), { personaId: 'cambot' }), 'group_q', 'open question');
  assert.equal(ctxTypeOf(q, addr({ humans: { alex: { w: 0.7, why: 'name' } } }), { personaId: 'cambot' }), 'statement',
    'a question to someone else');
  assert.equal(ctxTypeOf(q, addr({ humans: { camille: { w: 0.7, why: 'name' } } }), { personaId: 'cambot' }), 'statement',
    "a question to the persona's twin is not for the bot");
  assert.equal(ctxTypeOf(q, addr({ humans: { camille: { w: 0.7, why: 'name' } } }), { personId: 'camille' }), 'question_to_me',
    'offline: the human is the target');

  const told = sceneOf('je suis trop fort à ce jeu');
  assert.equal(ctxTypeOf(told, addr({ bots: { cambot: { w: 1, why: 'mention' } } }), { personaId: 'cambot' }), 'addressed');
  assert.equal(ctxTypeOf(told, addr(), { personaId: 'cambot' }), 'statement');

  const groupQ = sceneOf('les gars vous venez ?');
  assert.equal(ctxTypeOf(groupQ, addr({ humans: { alex: { w: 0.7, why: 'name' } } }), { personaId: 'cambot' }), 'group_q');

  const media = buildScene(burstOf([turn({ text: 'regardez [image]', media: IMAGE })]), null);
  assert.equal(ctxTypeOf(media, addr(), { personaId: 'cambot' }), 'media');

  const { burst, transcript } = scenario([{ by: 'alex', text: 'mdrrr il est tombé' }], [{ by: 'lea', text: 'il se relève même pas' }]);
  assert.equal(ctxTypeOf(buildScene(burst, transcript), addr(), { personaId: 'cambot' }), 'banter');
  const old = scenario(
    [{ by: 'alex', text: 'mdrrr' }, ...['un', 'deux', 'trois', 'quatre', 'cinq'].map((w) => ({ by: /** @type {const} */ ('lea'), text: `message ${w}` }))],
    [{ by: 'lea', text: 'bon bref' }],
  );
  assert.equal(ctxTypeOf(buildScene(old.burst, old.transcript), addr(), { personaId: 'cambot' }), 'statement', 'laugh older than 5 turns');
});

test('lexicons: core/lexicons by default, other shapes accepted, rule lists extended, bad regex rejected', () => {
  assert.equal(compileLexicons(null), compileLexicons(LEXICONS), 'null means the committed lexicons');
  assert.equal(compileLexicons(compileCoreLexicons()), compileLexicons(LEXICONS), "core/lexicons' compiled form is accepted");
  const custom = compileLexicons({
    laughs: ['kekw'],
    groupCues: { terms: ['la mif'] },
    questionStarts: ['/\\p{L}-tu(?![\\p{L}\\p{N}])/'],
    realWorld: { terms: ['concert'], patterns: ['\\bpiscine\\b'] },
    sad: [{ t: 'la loose' }],
  });
  assert.equal(custom.laughToken('kekw'), true);
  assert.equal(custom.laughToken('mdrrr'), true, 'elongations are a rule, not lexicon content');
  assert.equal(custom.groupCue('salut la mif'), true);
  assert.equal(custom.groupCue('vous'), false, 'a given lexicon replaces the fallback list');
  assert.equal(custom.questionStart('viens-tu demain'), true);
  assert.equal(custom.realWorld('on va a la piscine'), true);
  assert.equal(custom.realWorld('le concert de demain'), true);
  assert.equal(custom.sad('la loose totale'), true);
  assert.equal(custom.sad('je suis triste'), true, 'rule lists keep their own terms');
  assert.equal(custom.secondPerson("t'es la"), true, 'missing lexicon → fallback list');
  assert.throws(() => compileLexicons({ laughs: ['/(/'] }), /expression régulière invalide/);
});

test('history: turnsBefore returns the turns before the burst, oldest first, without deleted ones', () => {
  const { burst, transcript, history } = scenario(
    [{ by: 'alex', text: 'un' }, { by: 'camille', text: 'deux' }, { by: 'alex', text: 'trois' }],
    [{ by: 'lea', text: 'quatre' }],
  );
  history[1].deleted = true;
  assert.deepEqual(turnsBefore({ ...burst }, transcript).map((t) => t.text), ['un', 'trois']);
  assert.deepEqual(turnsBefore(burst, null), []);

  const again = scenario([{ by: 'alex', text: 'un' }, { by: 'camille', text: 'deux' }], [{ by: 'lea', text: 'trois' }]);
  assert.deepEqual(turnsBefore(again.burst, again.transcript).map((t) => t.text), ['un', 'deux']);
  again.history[1].deleted = true; // a deletion keeps the transcript version
  assert.deepEqual(turnsBefore(again.burst, again.transcript).map((t) => t.text), ['un'], 'same burst object, no stale cache');
});

test('burstTimeline: history, then the burst with any turn posted between its turns', () => {
  const { burst, transcript } = scenario([{ by: 'camille', text: 'avant' }],
    [{ by: 'lea', text: 'un' }, { by: 'alex', text: 'entre' }, { by: 'lea', text: 'deux' }]);
  const own = { ...burst, turns: [burst.turns[0], burst.turns[2]] };
  assert.deepEqual(burstTimeline(own, transcript).map((t) => t.text), ['avant', 'un', 'entre', 'deux']);
  assert.deepEqual(burstTimeline(own, null).map((t) => t.text), ['un', 'deux']);
  assert.deepEqual(burstTimeline(burst, transcript).map((t) => t.text), ['avant', 'un', 'entre', 'deux']);
});

test('deterministic: same input, same scene', () => {
  const make = () => {
    const { burst, transcript } = scenario([{ by: 'alex', text: 'mdr' }], [{ by: 'lea', text: 'qqn chaud ce soir ?' }, { by: 'lea', text: '[image]', media: IMAGE }]);
    const s = buildScene(burst, transcript);
    return { ...s, ctxTypeFor: s.ctxTypeFor('cambot') };
  };
  assert.deepEqual(make(), make());
  assert.ok(T0 > 0 && MIN === 60_000);
});

'use strict';
/**
 * WP12: the prompt builder (SPEC §10) on the synthetic fixture index and bible: a full prompt snapshot, the
 * builder invariants (strict alternation ending on user, no live line as an assistant turn, budget drops F, D, G
 * then shots down to 4) and the §10.3/§10.5 variants.
 * Snapshot: test/fixtures/persona/prompt.snapshot.txt — rewrite it with UPDATE_SNAPSHOTS=1 after a deliberate change.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildMessages, assertAlternation, NO_COMMIT_LINE, twinLine, bucketText, shotMessages, recentFoldedOf, cueLine } = require('../../src/persona/promptBuilder');
const { keyText } = require('../../src/persona/retrieval');
const { estimateTokens } = require('../../src/core/render');
const { hashEmbedding } = require('../../src/llm/providers/stub');
const { makeRng } = require('../../src/core/rng');
const { loadPersona, liveScene, liveTurn, makePlan, NOW, SPAM, IDS, paris } = require('./helpers');

/** @typedef {import('../../src/persona/promptBuilder').BuildInput} BuildInput */

const SNAPSHOT = path.join(__dirname, '..', 'fixtures', 'persona', 'prompt.snapshot.txt');

/** @type {Awaited<ReturnType<typeof loadPersona>>|null} */
let loaded = null;
async function setup() {
  loaded ??= await loadPersona();
  return loaded;
}
test.after(() => loaded?.persona.close());

/**
 * Shots + input of the live scene.
 * @param {Partial<BuildInput>} [o]
 * @param {{ extraTurns?: import('../../src/types').Turn[] }} [x]
 */
async function sceneInput(o = {}, x = {}) {
  const { persona, people } = await setup();
  const { turns, transcript, anchorId } = liveScene(people);
  for (const t of x.extraTurns ?? []) transcript.upsert(t);
  const all = transcript.turns();
  const plan = o.plan ?? makePlan();
  const shots = await /** @type {import('../../src/persona/retrieval').Retriever} */ (persona.retriever).search({
    keyText: keyText(all, (t) => people.authorLabel(t.author, null)),
    ctxLast: turns[turns.length - 1].text,
    plan,
    anchorAuthor: { personId: 'alex', userId: IDS.alex },
    channelKind: SPAM.kind,
    now: NOW,
    rng: makeRng('prompt-test'),
    personaId: 'exemple',
    channelId: SPAM.id,
    liveConvId: 1,
  }, async (text) => hashEmbedding(text, 1024));
  /** @type {BuildInput} */
  const input = {
    persona,
    plan,
    liveTurns: transcript.window({ pinIds: [anchorId] }),
    shots,
    memory: null,
    mode: null,
    channel: { name: SPAM.name },
    now: NOW,
    twinState: plan.twin,
    people,
    twinLastTs: NOW - 3 * 86_400_000,
    guildName: 'Serveur de test',
    pinIds: [anchorId],
    lookup: (id) => transcript.get(id),
    addresseeId: 'alex',
    ...o,
  };
  return { input, turns, shots, people, persona };
}

/** @param {{ role: string, content: string }[]} messages */
const asText = (messages) => messages.map((m) => `[${m.role}]\n${m.content}`).join('\n\n') + '\n';

test('snapshot: the full prompt of the fixture scene (system, 8 shots, live message)', async () => {
  const { input } = await sceneInput({
    memory: {
      summary: 'Alex et Sam parlaient du nouveau mode de osu.',
      facts: [
        { subject: 'alex', category: 'jeux', text: 'a fini le niveau 3 du nouveau mode' },
        { subject: 'camille', category: 'jeux', text: 'fait sur la jumelle : ne doit jamais sortir' },
      ],
      selfClaims: ['le mode taiko est surcoté'],
    },
  });
  const { messages, meta } = buildMessages(input);
  const text = asText(messages);
  if (process.env.UPDATE_SNAPSHOTS === '1') fs.writeFileSync(SNAPSHOT, text);
  assert.ok(fs.existsSync(SNAPSHOT), 'snapshot absent : lancer avec UPDATE_SNAPSHOTS=1');
  assert.equal(text, fs.readFileSync(SNAPSHOT, 'utf8').replace(/\r\n/g, '\n'));
  assert.equal(messages.length, 1 + 2 * 8 + 1);
  assert.deepEqual(meta.sections, ['A', 'B', 'C', 'D', 'E', 'G', 'H', 'I']);
  assert.deepEqual(meta.dropped, []);
  assert.doesNotMatch(text, /jumelle/, 'facts about the twin are never given to her bot');
  assert.doesNotMatch(text, /terme-prive-test|sujet privé/, 'the bible "À éviter" list is never injected');
});

test('A11.3 recentFoldedOf: the last 5 turns, the persona\'s own lines left out; a [rare] lore entry follows it', async () => {
  const { persona, people } = await setup();
  /** @param {number} i @param {any} by @param {string} text */
  const t = (i, by, text) => liveTurn({ id: `70000000000000020${i}`, by, text, at: paris(21, 30 + i) }, people);
  const turns = [t(1, 'alex', 'le Tournoi'), t(2, 'sam', 'un'), t(3, 'botCamille', 'la panne'), t(4, 'lea', 'deux'), t(5, 'alex', 'trois'), t(6, 'sam', 'quatre')];
  const f = recentFoldedOf(turns, 'exemple');
  assert.doesNotMatch(f, /tournoi/, 'older than the last 5 turns');
  assert.doesNotMatch(f, /panne/, "the persona's own line never triggers its rare lore");
  assert.match(f, /deux[\s\S]*quatre/);
  assert.match(recentFoldedOf(turns, 'autre'), /panne/, "another persona's bot line counts");

  // wired into buildMessages: the rare entry only when the recent turns name it, the normal one from the whole window
  const bible = {
    ...persona.bible,
    lore: [
      { title: 'La panne', keywords: ['panne'], persons: [], text: 'Gag rare.', rare: true },
      { title: 'Le tournoi', keywords: ['tournoi'], persons: [], text: 'Souvenir.' },
    ],
  };
  const base = { persona: { ...persona, bible }, plan: makePlan(), shots: [], channel: { name: SPAM.name }, now: NOW, people };
  const sys = (/** @type {any[]} */ live) => buildMessages({ ...base, liveTurns: live }).messages[0].content;
  assert.doesNotMatch(sys(turns), /Gag rare/, 'the bot said it itself, nobody else');
  assert.match(sys(turns), /Le tournoi : Souvenir/);
  assert.match(sys([...turns, t(7, 'lea', 'encore la panne')]), /La panne : Gag rare/);
});

test('A11.2: the FORMAT section carries the realism rules (RÈGLES untouched)', async () => {
  const { input } = await sceneInput();
  const sys = buildMessages(input).messages[0].content;
  const format = sys.slice(sys.indexOf('# FORMAT'));
  assert.match(format, /Réponds d'abord concrètement/);
  assert.match(format, /Pas de réplique inventée « X : … »/);
  assert.match(format, /ne reprends pas les mots du dernier message/);
  assert.match(format, /une vanne tient en une ligne/);
  assert.match(format, /bot ou une IA/);
  assert.match(format, /Seulement tes propres emotes/);
});

test('invariants: strict alternation ending on user; assistant turns are only real shot replies', async () => {
  const { input, turns, shots } = await sceneInput();
  const { messages } = buildMessages(input);
  assertAlternation(messages);
  assert.equal(messages[0].role, 'system');
  assert.equal(messages[messages.length - 1].role, 'user');
  const assistants = messages.filter((m) => m.role === 'assistant').map((m) => m.content);
  assert.deepEqual(assistants, shots.map((s) => s.target.join('\n')));
  // every live line — the persona's own bot line included — is inside the final user message, labelled
  const live = messages[messages.length - 1].content;
  for (const t of turns) assert.ok(live.includes(t.text), t.text);
  assert.match(live, /\[21:38\] Camille \(toi\) : ptdr/);
  // G15: another persona bot by its plain first name, and no « (bot) » anywhere in the prompt
  assert.match(live, /\[21:31\] Léa : moi j'ai fini le mode taiko/);
  assert.ok(!messages.some((m) => m.content.includes('(bot)')));
  assert.ok(!assistants.some((a) => a.includes("t'en penses quoi")));
});

test('assertAlternation rejects broken layouts', () => {
  const sys = { role: /** @type {const} */ ('system'), content: 's' };
  const u = { role: /** @type {const} */ ('user'), content: 'u' };
  const a = { role: /** @type {const} */ ('assistant'), content: 'a' };
  assert.doesNotThrow(() => assertAlternation([sys, u, a, u]));
  assert.throws(() => assertAlternation([sys, u, a]), /dernier message/);
  assert.throws(() => assertAlternation([sys, u, u]), /alternance/);
  assert.throws(() => assertAlternation([u, a, u]), /system/);
  assert.throws(() => assertAlternation([sys, u, { ...a, content: ' ' }, u]), /vide/);
});

test('budgets: sections F, D, G are dropped in that order, then shots down to 4 (anchors kept)', async () => {
  const { people } = await setup();
  const extra = [liveTurn({ id: '700000000000000006', by: 'sam', text: 'et le quiz de jeudi ? après le raid', at: paris(21, 41) }, people)];
  const memory = { summary: 'Ils parlaient de osu.', facts: [], selfClaims: [] };
  const { input } = await sceneInput({ memory }, { extraTurns: extra });
  const full = buildMessages(input);
  assert.deepEqual(full.meta.sections, ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I']);
  const sys = full.meta.tokens.system;
  const sections = full.messages[0].content.split('\n\n# ').map((s, i) => (i ? `# ${s}` : s));
  /** System tokens without the sections whose heading starts with one of `drop`. @param {string[]} drop */
  const without = (drop) => estimateTokens(sections.filter((s) => !drop.some((h) => s.startsWith(h))).join('\n\n'));
  assert.equal(without([]), sys);

  assert.deepEqual(buildMessages({ ...input, budgets: { system: sys - 1 } }).meta.dropped, ['F']);
  assert.deepEqual(buildMessages({ ...input, budgets: { system: without(['# LORE']) } }).meta.dropped, ['F']);
  assert.deepEqual(buildMessages({ ...input, budgets: { system: without(['# LORE']) - 1 } }).meta.dropped, ['F', 'D']);
  const all3 = buildMessages({ ...input, budgets: { system: without(['# LORE', '# CE QUE TU PENSES']) - 1 } });
  assert.deepEqual(all3.meta.dropped, ['F', 'D', 'G']);
  assert.deepEqual(all3.meta.sections, ['A', 'B', 'C', 'E', 'H', 'I'], 'A/B/C/E/H/I are never dropped');
  assert.deepEqual(buildMessages({ ...input, budgets: { system: 10 } }).meta.sections, ['A', 'B', 'C', 'E', 'H', 'I']);

  const shotsTight = buildMessages({ ...input, budgets: { shots: 1 } });
  assert.equal(shotsTight.meta.shotIds.length, 4, 'never fewer than 4 shots');
  assert.equal(shotsTight.meta.shotsDropped, full.meta.shotIds.length - 4);
  assert.deepEqual(shotsTight.meta.shotIds.slice(0, 2), full.meta.shotIds.slice(0, 2), 'anchors kept');
  // the best situational shots survive (the last ones of the ascending order)
  assert.deepEqual(shotsTight.meta.shotIds.slice(2), full.meta.shotIds.slice(-2));
  assertAlternation(shotsTight.messages);

  const totalTight = buildMessages({ ...input, budgets: { total: full.meta.tokens.total - 1 } });
  assert.deepEqual(totalTight.meta.dropped, ['F'], 'the total budget drops F first too');
});

test('cue variants: noCommit line, mode cue suffix and section, regeneration cue, bucket texts', async () => {
  const mode = {
    id: 'test',
    promptSection: () => '# MODE TEST\nSection du mode.',
    cueSuffix: () => ' Suffixe du mode.',
  };
  const { input } = await sceneInput({ plan: makePlan({ noCommit: true, bucket: 'XS', parts: 1 }), mode, extraCue: ' Plus court.' });
  const { messages, meta } = buildMessages(input);
  const live = messages[messages.length - 1].content;
  assert.ok(live.endsWith(`— à toi (Camille). Alex te pose une question. Longueur : très court (1–3 mots), un seul message.${NO_COMMIT_LINE} Suffixe du mode. Plus court.`));
  assert.ok(meta.sections.indexOf('M') === meta.sections.indexOf('H') - 1, 'mode section right before RÈGLES');
  assert.match(messages[0].content, /# MODE TEST\nSection du mode\.\n\n# RÈGLES/);
  // §18: a mode section is capped at 200 tokens (whole lines)
  const long = { id: 'long', promptSection: () => ['# MODE LONG', ...Array.from({ length: 80 }, (_, i) => `ligne ${i} du mode, assez longue`)].join('\n') };
  const clipped = buildMessages({ ...input, mode: long }).messages[0].content.split('\n\n').find((s) => s.startsWith('# MODE LONG')) ?? '';
  assert.ok(estimateTokens(clipped) <= 200 && clipped.split('\n').length > 5);
  assert.deepEqual(['XS', 'S', 'M', 'L', 'XL'].map((b) => bucketText(/** @type {any} */ (b))), [
    'très court (1–3 mots)', 'court (4–8 mots)', 'moyen (9–20 mots)', 'long (21–45 mots)', 'très long',
  ]);
});

test('the twin line follows the live twinState (late binding), not the state at plan time', async () => {
  const { input } = await sceneInput({ plan: makePlan({ twin: 'AWAY' }), twinState: 'HERE' });
  const live = buildMessages(input).messages.at(-1)?.content ?? '';
  assert.match(live, /^\[maintenant — [^\n]*\]\nLe vrai Camille est là et lit\.\n/);
  const { input: noLive } = await sceneInput({ plan: makePlan({ twin: 'ELSEWHERE' }), twinState: undefined });
  assert.match(buildMessages(noLive).messages.at(-1)?.content ?? '', /\nLe vrai Camille est connecté ailleurs sur le serveur\.\n/);
});

test('a multi-line real message stays one assistant line (one line = one message; never a "\\n\\n" stop)', async () => {
  const { people } = await setup();
  const shot = {
    unitId: 900, isAnchor: false, channelId: SPAM.id, channelName: SPAM.name, ts: paris(20, 0), interlocutor: 'alex', convId: 1,
    ctxRender: '[20:00] Alex : ça dit quoi', target: ['ligne un\n\nligne deux', '  ok  '], bucket: /** @type {const} */ ('S'),
    parts: 2, ctxType: /** @type {const} */ ('statement'), score: 0.5,
  };
  const [user, assistant] = shotMessages(shot, { firstName: 'Camille', people, tz: 'Europe/Paris' });
  assert.equal(assistant.content, 'ligne un ligne deux\nok');
  assert.ok(!assistant.content.includes('\n\n'));
  // G8 repair 2: the shot's cue gives its real reply's length (5 words)
  assert.match(user.content, /Longueur : court \(environ 5 mots\), 2 messages\.$/);
});

test('G7: the cue says "un seul message", a drawn emoji goes at the end (G8: no emote named; shots: what the real reply had), quotes the message answered', async () => {
  const { people } = await setup();
  const shot = (/** @type {string[]} */ target) => ({
    unitId: 901, isAnchor: false, channelId: SPAM.id, channelName: SPAM.name, ts: paris(20, 0), interlocutor: 'alex', convId: 1,
    ctxRender: '[20:00] Alex : ça dit quoi', target, bucket: /** @type {const} */ ('S'), parts: 1,
    ctxType: /** @type {const} */ ('statement'), score: 0.5,
  });
  const [plain] = shotMessages(shot(['ouais tranquille']), { firstName: 'Camille', people, tz: 'Europe/Paris' });
  assert.match(plain.content, /Longueur : très court \(1–3 mots\), un seul message\.$/);
  const [withEmoji] = shotMessages(shot(['ouais tranquille 😎']), { firstName: 'Camille', people, tz: 'Europe/Paris' });
  assert.match(withEmoji.content, /un seul message\. Avec un emote à la fin\.$/);
  // an emote alone keeps its own form text, without the emoji phrase
  const [emote] = shotMessages(shot(['😎']), { firstName: 'Camille', people, tz: 'Europe/Paris' });
  assert.doesNotMatch(emote.content, /Avec un emote/);

  // G8 (G7 REPORT §6.3: the model led with the favourites the cue listed): where the emote goes, no emote named
  assert.equal(cueLine('Camille', 'Alex te parle', 'S', 1, 'text', { emoji: true }),
    '— à toi (Camille). Alex te parle. Longueur : court (4–8 mots), un seul message. Avec un emote à la fin.');
  assert.equal(cueLine('Camille', 'Alex te parle', 'S', 2, 'text', { focus: { who: 'Alex', text: 'tu viens  ce soir\nou pas' } }),
    '— à toi (Camille). Alex te parle. Son message : « tu viens ce soir ou pas » (sans reprendre ses mots). Longueur : court (4–8 mots), 2 messages.');
  assert.equal(cueLine('Camille', "tu rebondis si t'as un truc à dire", 'XS', 1, 'text', { focus: { who: 'Sam', text: 'un deux trois quatre cinq six sept huit neuf dix onze douze treize quatorze quinze seize dix-sept dix-huit dix-neuf vingt vingt-et-un' } }),
    "— à toi (Camille). tu rebondis si t'as un truc à dire. Dernier message, de Sam : « un deux trois quatre cinq six sept huit neuf dix onze douze treize quatorze quinze seize dix-sept dix-huit dix-neuf vingt… » (sans reprendre ses mots). Longueur : très court (1–3 mots), un seul message.");
  // nothing to quote (a media alone): no quote
  assert.equal(cueLine('Camille', 'Alex a posté un truc', 'XS', 1, 'text', { focus: { who: 'Alex', text: '  ' } }),
    '— à toi (Camille). Alex a posté un truc. Longueur : très court (1–3 mots), un seul message.');
});

test('twin lines (§10.3) and the AWAY duration', () => {
  assert.equal(twinLine('HERE', 'Camille', { now: NOW }), 'Le vrai Camille est là et lit.');
  assert.equal(twinLine('ELSEWHERE', 'Camille', { now: NOW }), 'Le vrai Camille est connecté ailleurs sur le serveur.');
  assert.equal(twinLine('AWAY', 'Camille', { now: NOW, lastPostTs: NOW - 3 * 86_400_000 }), "Le vrai Camille n'a rien écrit depuis 3 jours.");
  assert.equal(twinLine('AWAY', 'Camille', { now: NOW, lastPostTs: null }), "Le vrai Camille n'a rien écrit depuis longtemps.");
});

test('opener variant (§10.5): last ≤ 10 turns, a gap marker up to now, opener reason', async () => {
  const { people } = await setup();
  const many = Array.from({ length: 14 }, (_, i) => liveTurn({
    id: `71000000000000${String(i).padStart(4, '0')}`, by: i % 2 ? 'sam' : 'alex', text: `message numéro ${i}`, at: paris(18, i),
  }, people));
  const plan = makePlan({ ctxType: 'opener', reasonText: "le salon est calme depuis 3 h ; tu lances un truc si t'en as envie", bucket: 'S', parts: 1 });
  const { input } = await sceneInput({ plan, kind: 'initiative', liveTurns: many, pinIds: [], shots: [] });
  const { messages } = buildMessages(input);
  const live = messages[messages.length - 1].content;
  assert.equal((live.match(/message numéro/g) ?? []).length, 10);
  assert.doesNotMatch(live, /message numéro 3\b/);
  assert.match(live, /\[18:13\] Sam : message numéro 13\n— 3 h 30 plus tard —\n— à toi \(Camille\)\. le salon est calme depuis 3 h/);
  assert.equal(messages.length, 2, 'no shot: system + final user');
});

test('empty sections are omitted; a persona with pronoun "il" gets the masculine twin sentences', async () => {
  const { persona, people } = await setup();
  const bible = { ...persona.bible, noyau: '', opinions: [], lore: [], meta: '' };
  const { input } = await sceneInput({ persona: { ...persona, bible, pronoun: 'il' }, people });
  const { messages, meta } = buildMessages(input);
  assert.deepEqual(meta.sections, ['A', 'C', 'E', 'H', 'I']);
  assert.match(messages[0].content, /ce qu'il dit fait foi et tu ne parles jamais à sa place/);
  assert.match(messages[0].content, /- Camille \(le vrai\) : toi en humain\. S'il parle, ce qu'il dit fait foi ; tu ne le répètes pas, tu peux le chambrer\./);
  assert.match(messages[0].content, /réagis comme Camille le ferait\.\n/);
});

test('A9.6 budgets: system 2100, shots 960, live 1500, total 4400 (measured on the real bibles)', () => {
  const { DEFAULT_BUDGETS } = require('../../src/persona/promptBuilder');
  const { LIMITS } = require('../../src/persona/bible');
  assert.deepEqual({ ...DEFAULT_BUDGETS }, { system: 2100, shots: 960, live: 1500, total: 4400 });
  assert.equal(LIMITS.relationTokens, 90);
});

test('reply forms: a drawn emote alone or GIF replaces the length hint, in the live cue and in the shots\' cues', async () => {
  const { people } = await setup();
  const { FORM_TEXT } = require('../../src/persona/promptBuilder');
  const cueOf = async (/** @type {Record<string, unknown>} */ o) => {
    const { input } = await sceneInput({ plan: /** @type {any} */ ({ ...makePlan({ bucket: 'M', parts: 2 }), ...o }) });
    return buildMessages(input).messages.at(-1)?.content.split('\n').at(-1) ?? '';
  };
  // an emote cue lists the person's own emotes (idiolect drops any other), most used first
  const { emoteFavourites } = require('../../src/persona/promptBuilder');
  const { persona: p0 } = await setup();
  const emotes = emoteFavourites(p0.stats);
  assert.ok(emotes.length > 0 && emotes.length <= 6);
  assert.deepEqual(emotes, [...p0.stats.emoji.repertoire].filter((e) => e.p >= 0.01).sort((a, b) => b.p - a.p).slice(0, 6).map((e) => e.key));
  assert.equal(await cueOf({ emoteOnly: true }), `— à toi (Camille). Alex te pose une question. ${FORM_TEXT.emote} Tes emotes habituels : ${emotes.join(' · ')}.`);
  assert.deepEqual(emoteFavourites(null), []);
  // a GIF cue lists the person's most used GIFs, each described so that the bank resolves it
  const gifCue = await cueOf({ gifOk: true, emoteOnly: false });
  const { gifFavourites } = require('../../src/persona/promptBuilder');
  const { pickGif } = require('../../src/post/gifs');
  const { persona } = await setup();
  const favs = gifFavourites(persona.gifs);
  assert.ok(favs.length > 0 && favs.length <= 6);
  assert.equal(gifCue, `— à toi (Camille). Alex te pose une question. ${FORM_TEXT.gif} Tes GIF habituels : ${favs.map((d) => `[gif: ${d}]`).join(' · ')}.`);
  for (const d of favs) assert.ok(pickGif(d, persona.gifs?.gifs ?? []), d);
  const uses = (/** @type {string} */ d) => Math.max(...(persona.gifs?.gifs ?? []).filter((g) => g.tokens.slice(0, 4).join(' ') === d).map((g) => g.uses));
  assert.ok(favs.every((d, i) => i === 0 || uses(favs[i - 1]) >= uses(d)), 'most used first');
  assert.deepEqual(gifFavourites(null), []);
  // G8 repair 2: the person's mean length in the bucket (styleRates.wordsByBucket of the fixture index)
  assert.equal(await cueOf({ gifOk: false, emoteOnly: false }), '— à toi (Camille). Alex te pose une question. Longueur : moyen (environ 10 mots), 2 messages.');
  // the shots teach the same mapping, from their real reply
  const shot = (/** @type {string[]} */ target) => shotMessages({
    unitId: 901, isAnchor: false, channelId: SPAM.id, channelName: SPAM.name, ts: paris(20, 0), interlocutor: 'alex', convId: 1,
    ctxRender: '[20:00] Alex : regarde', target, bucket: /** @type {const} */ ('XS'), parts: 1, ctxType: /** @type {const} */ ('media'), score: 0.5,
  }, { firstName: 'Camille', people, tz: 'Europe/Paris' })[0].content;
  assert.ok(shot([':pepe_triste:']).endsWith(FORM_TEXT.emote));
  assert.ok(shot(['[gif: chat qui danse]']).endsWith(FORM_TEXT.gif));
  assert.ok(shot(['mdr', '[gif: chat qui danse]']).endsWith(FORM_TEXT.gif));
  assert.match(shot(['mdr trop bien']), /Longueur : très court \(1–3 mots\), un seul message\.$/);
});

test('G8 B: a shot\'s header gives its relative age, never a month nor a year (G7 FIX7A §4)', async () => {
  const { relativeAge } = require('../../src/persona/promptBuilder');
  const DAYMS = 86_400_000;
  const now = Date.UTC(2026, 5, 1);
  assert.equal(relativeAge(now - 10 * DAYMS, now), 'récemment');
  assert.equal(relativeAge(now - 100 * DAYMS, now), 'il y a quelques mois');
  assert.equal(relativeAge(now - 400 * DAYMS, now), 'il y a un an environ');
  assert.equal(relativeAge(now - 1000 * DAYMS, now), 'il y a quelques années');
  assert.equal(relativeAge(now - 2000 * DAYMS, now), 'il y a longtemps');
  const { people } = await setup();
  const shot = {
    unitId: 902, isAnchor: false, channelId: SPAM.id, channelName: SPAM.name, ts: paris(20, 0), interlocutor: 'alex', convId: 1,
    ctxRender: '[20:00] Alex : ça dit quoi', target: ['ouais'], bucket: /** @type {const} */ ('XS'), parts: 1,
    ctxType: /** @type {const} */ ('statement'), score: 0.5,
  };
  const [user] = shotMessages(shot, { firstName: 'Camille', people, tz: 'Europe/Paris', now: shot.ts + 800 * DAYMS });
  assert.match(user.content, /^\[exemple réel — #[^,\]]+, il y a quelques années\]\n/);
  assert.doesNotMatch(user.content.split('\n')[0], /(?:19|20)\d\d|janvier|février|mars|avril|mai|juin|juillet|août|septembre|octobre|novembre|décembre/);
  // without `now`: no age at all
  const [bare] = shotMessages(shot, { firstName: 'Camille', people, tz: 'Europe/Paris' });
  assert.match(bare.content, /^\[exemple réel — #[^,\]]+\]\n/);
});

test('config turnTaking.twin.announceHere false: no twin line while the twin is HERE (the other states keep theirs)', async () => {
  const { input } = await sceneInput({ plan: makePlan({ twin: 'AWAY' }), twinState: 'HERE' });
  const live = buildMessages({ ...input, announceTwinHere: false }).messages.at(-1)?.content ?? '';
  assert.doesNotMatch(live, /Le vrai Camille est là/);
  assert.match(live, /^\[maintenant — [^\n]*\]\n/);
  const { input: away } = await sceneInput({ plan: makePlan({ twin: 'ELSEWHERE' }), twinState: undefined });
  assert.match(buildMessages({ ...away, announceTwinHere: false }).messages.at(-1)?.content ?? '', /\nLe vrai Camille est connecté ailleurs sur le serveur\.\n/);
});

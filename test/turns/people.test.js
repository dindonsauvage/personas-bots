'use strict';
/** SPEC §4 People: identity by id, labels with viewer suffixes, aliases (word / case / vocativeOnly), mentions. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { People, sanitizeName } = require('../../src/core/people');
const { foldText } = require('../../src/core/normalize');
const { IDS, PERSONAS, peopleFile, makePeople } = require('./helpers');

/** @param {ReturnType<typeof makePeople>} p @param {string} text @param {string} [caseKept] */
const names = (p, text, caseKept) => p.matchNames(text, caseKept).map((m) => `${m.personId}@${m.start}-${m.end}${m.vocative ? ':voc' : ''}${m.thirdPerson ? ':3p' : ''}`);

test('load validates people.json and accepts its absence', () => {
  assert.throws(() => People.load({ version: 1, persons: [{ personId: 'X' }] }, []), /people\.json invalide/);
  const empty = People.load(null, PERSONAS);
  assert.equal(empty.classify(IDS.alex).kind, 'unknown');
  assert.equal(empty.label(IDS.botCamille, null), 'exemple (bot)');
});

test('classify by id: persona bots, humans, external and legacy bots, unknown', () => {
  const p = makePeople();
  assert.deepEqual(p.classify(IDS.botCamille), { kind: 'persona', personId: 'camille', personaId: 'exemple' });
  assert.deepEqual(p.classify(IDS.camille), { kind: 'human', personId: 'camille', personaId: null });
  assert.deepEqual(p.classify(IDS.extBot), { kind: 'extbot', personId: null, personaId: null });
  assert.deepEqual(p.classify(IDS.legacyBot), { kind: 'extbot', personId: null, personaId: null });
  assert.deepEqual(p.classify(IDS.stranger), { kind: 'unknown', personId: null, personaId: null });
  // a legacy bot account registered at ready as a persona's bot becomes that persona
  p.registerBotUser('lea-bot', IDS.legacyBot);
  assert.equal(p.classify(IDS.legacyBot).personaId, 'lea-bot');
  assert.equal(p.classify(IDS.botLea).kind, 'unknown');
  assert.equal(p.botUserIdOf('lea-bot'), IDS.legacyBot);
});

test('idRanges resolve a shared id by date only (inclusive date-only end)', () => {
  const p = makePeople();
  assert.equal(p.classify(IDS.deletedUser).kind, 'unknown');
  assert.equal(p.classify(IDS.deletedUser, Date.UTC(2020, 5, 1)).personId, 'noe');
  assert.equal(p.classify(IDS.deletedUser, Date.UTC(2020, 11, 31, 23, 59)).personId, 'noe');
  assert.equal(p.classify(IDS.deletedUser, Date.UTC(2021, 0, 1, 0, 1)).kind, 'unknown');
  assert.equal(p.classify(IDS.deletedUser, Date.UTC(2019, 11, 31)).kind, 'unknown');
});

test('twins: person ↔ persona', () => {
  const p = makePeople();
  assert.equal(p.personaOfPerson('camille'), 'exemple');
  assert.equal(p.personaOfPerson('alex'), null);
  assert.equal(p.twinOf('lea-bot')?.personId, 'lea');
  assert.equal(p.twinOf('inconnue'), null);
  assert.equal(p.person('sam')?.firstName, 'Sam');
  assert.equal(p.person('personne'), null);
  assert.deepEqual(p.personaIds(), ['exemple', 'lea-bot']);
});

test('labels (§6.3): (toi), (le vrai), (bot), plain humans, [bot X], nicknames', () => {
  const p = makePeople();
  assert.equal(p.label(IDS.botCamille, 'exemple'), 'Camille (toi)');
  assert.equal(p.label(IDS.camille, 'exemple'), 'Camille (le vrai)');
  // G15: another persona bot reads under its plain first name; only the neutral render keeps « (bot) »
  assert.equal(p.label(IDS.botLea, 'exemple'), 'Léa');
  assert.equal(p.label(IDS.botLea, null), 'Léa (bot)');
  assert.equal(p.label(IDS.lea, 'exemple'), 'Léa');
  assert.equal(p.label(IDS.alex, 'exemple'), 'Alex');
  assert.equal(p.label(IDS.botCamille, null), 'Camille (bot)');
  assert.equal(p.label(IDS.camille, null), 'Camille');
  assert.equal(p.label(IDS.extBot, null), '[bot externe]');
  p.rememberName(IDS.extBot, 'Motus');
  assert.equal(p.label(IDS.extBot, 'exemple'), '[bot Motus]');
  assert.equal(p.label(IDS.stranger, null), 'Inconnu');
  p.rememberName(IDS.stranger, `  Zoé${String.fromCharCode(0x200b)} <3 `);
  assert.equal(p.label(IDS.stranger, null), 'Zoé 3');
  // shot viewer = a person: his own lines are "(toi)", no "(le vrai)"
  assert.equal(p.label(IDS.alex, { personId: 'alex' }), 'Alex (toi)');
  assert.equal(p.label(IDS.camille, { personId: 'alex' }), 'Camille');
});

test('authorLabel follows the resolved author (teacher-forced and ranged identities)', () => {
  const p = makePeople();
  assert.equal(p.authorLabel({ id: IDS.camille, kind: 'persona', personId: 'camille', personaId: 'exemple' }, 'exemple'), 'Camille (toi)');
  assert.equal(p.authorLabel({ id: IDS.deletedUser, kind: 'human', personId: 'noe', personaId: null }, null), 'Noé');
  assert.equal(p.authorLabel({ id: IDS.alex, kind: 'system', personId: 'alex', personaId: null }, 'exemple'), 'Alex');
  assert.equal(p.authorLabel({ id: IDS.extBot, kind: 'extbot', personId: null, personaId: null }, null), '[bot externe]');
});

test('a first name shared by two persons falls back to displayFallback', () => {
  const file = peopleFile();
  file.persons.push({ personId: 'alex2', firstName: 'Alex', pronoun: 'il', userIds: ['100000000000000005'], aliases: [], personaId: null, displayFallback: 'Alex B' });
  const p = People.load(file, PERSONAS);
  assert.equal(p.label('100000000000000005', null), 'Alex B');
  assert.equal(p.label(IDS.alex, null), 'Alex');
});

test('sanitizeName strips controls, markup and transcript characters, max 24 chars', () => {
  assert.equal(sanitizeName('**Gros_Bg** [FR] : ↪'), 'Gros Bg FR');
  assert.equal(sanitizeName('a'.repeat(40)), 'a'.repeat(24));
  assert.equal(sanitizeName(null), '');
});

test('a stranger\'s nickname cannot pose as a label suffix "(bot)" / "(toi)" / "(le vrai)"', () => {
  const p = makePeople();
  p.rememberName(IDS.stranger, 'Camille (le vrai)');
  assert.equal(p.label(IDS.stranger, 'exemple'), 'Camille le vrai');
  p.rememberName(IDS.stranger, 'Léa(bot)');
  assert.doesNotMatch(p.label(IDS.stranger, null), /[()]/);
});

test('matchNames: word aliases on word boundaries, accents and elongations folded', () => {
  const p = makePeople();
  assert.deepEqual(names(p, 'Camille tu viens ?'), ['camille@0-7:voc']);
  assert.deepEqual(names(p, 'cam'), ['camille@0-3:voc']);
  assert.deepEqual(names(p, 'le camion de cam est là'), ['camille@13-16:3p']);
  assert.deepEqual(names(p, 'LEA viens'), ['lea@0-3:voc']);
  assert.deepEqual(names(p, 'merci léaaaa'), ['lea@6-10:voc']);
  assert.deepEqual(names(p, 'galexie'), []);
  assert.deepEqual(names(p, "d'alex"), ['alex@2-6:voc']);
});

test('matchNames: m:"case" aliases need the case ("AX" ≠ "ax"), from the text or caseKept', () => {
  const p = makePeople();
  assert.deepEqual(names(p, 'AX tu fais quoi'), ['alex@0-2:voc']);
  assert.deepEqual(names(p, 'ax tu fais quoi'), []);
  const raw = 'AX tu fais quoi';
  assert.deepEqual(names(p, foldText(raw)), []);
  assert.deepEqual(names(p, foldText(raw), 'AX tu fais quoi'), ['alex@0-2:voc']);
  // a caseKept that does not line up with the text is ignored
  assert.deepEqual(names(p, foldText(raw), 'AX'), []);
});

test('matchNames: vocative positions (§7.1) and vocativeOnly aliases', () => {
  const p = makePeople();
  assert.deepEqual(names(p, 'tu viens sam ?'), ['sam@9-12:voc']);
  assert.deepEqual(names(p, 'eh sam tu viens'), ['sam@3-6:voc']);
  assert.deepEqual(names(p, 'bien joué sam mdr'), ['sam@10-13:voc']);
  // A7.3: a vocativeOnly alias outside a vocative position is returned too (flag false); addressing filters it
  assert.deepEqual(names(p, "j'ai vu sam hier"), ['sam@8-11']);
  assert.deepEqual(names(p, "c'est nul. sam t'en penses quoi"), ['sam@11-14:voc']);
  assert.deepEqual(names(p, "j'ai vu alex hier"), ['alex@8-12']);
  assert.deepEqual(names(p, 'alex a dit que non'), ['alex@0-4:voc:3p']);
  assert.deepEqual(names(p, "j'ai vu alex. il dort"), ['alex@8-12']);
  assert.deepEqual(names(p, "j'ai vu alex, il dort"), ['alex@8-12:voc:3p']);
});

test('matchNames returns every match with its alias mode, so addressing can apply the shared-vocative rule (A7.3)', () => {
  const p = makePeople();
  const all = p.matchNames('camille et sam vous venez ?');
  assert.deepEqual(all.map((m) => [m.personId, m.vocative, m.m]), [['camille', true, 'word'], ['sam', false, 'vocativeOnly']]);
});

test('names inside a bot alias are not the human; bot aliases include implicit forms', () => {
  const p = makePeople();
  assert.deepEqual(names(p, 'le faux camille raconte nimp'), []);
  assert.deepEqual(names(p, 'cam-bot tais toi'), []);
  const bots = (/** @type {string} */ t) => p.matchBotAliases(t).map((m) => `${m.personaId}@${m.start}-${m.end}`);
  assert.deepEqual(bots('le faux camille raconte nimp'), ['exemple@3-15']);
  assert.deepEqual(bots('cam-bot tais toi'), ['exemple@0-7']);
  assert.deepEqual(bots('Léa (bot) et bot léa'), ['lea-bot@0-9', 'lea-bot@13-20']);
  assert.deepEqual(bots('leabot'), []);
  assert.deepEqual(bots('rendez-vous'), []);
});

test('resolveOutputMention: humans by name or alias, bots by "(bot)" or bot alias, ambiguity → null', () => {
  const p = makePeople();
  assert.deepEqual(p.resolveOutputMention('@Alex'), { userId: IDS.alex, kind: 'human' });
  assert.deepEqual(p.resolveOutputMention('lele'), { userId: IDS.lea, kind: 'human' });
  assert.deepEqual(p.resolveOutputMention('@Léa (bot)'), { userId: IDS.botLea, kind: 'persona' });
  assert.deepEqual(p.resolveOutputMention('cam-bot'), { userId: IDS.botCamille, kind: 'persona' });
  assert.equal(p.resolveOutputMention('@Alex (bot)'), null);
  assert.equal(p.resolveOutputMention('Noé'), null);
  assert.equal(p.resolveOutputMention('Personne'), null);
  assert.equal(p.resolveOutputMention('@'), null);
  const file = peopleFile();
  file.persons[1].aliases.push({ a: 'cam', m: 'word' });
  assert.equal(People.load(file, PERSONAS).resolveOutputMention('cam'), null);
});

test('rememberName keeps a bounded, sanitized cache', () => {
  const p = makePeople();
  for (let i = 0; i < 5100; i++) p.rememberName(`2${String(i).padStart(17, '0')}`, `user${i}`);
  assert.ok(p.names.size <= 5000);
  p.rememberName(IDS.stranger, '');
  assert.equal(p.names.has(IDS.stranger), false);
});

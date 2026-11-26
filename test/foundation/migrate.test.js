'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../../src/config/migrate');
const F = require('../fixtures/synthetic');

const V1_GLOBAL = {
  ignoreChannels: ['g[ée]n[ée]ral', '^(?!.*spam).*$'],
  frequenceFactor: 2,
  timeZone: 'Europe/Paris',
  mistralApiKey: '<MISTRAL_API_KEY>',
  mistralModel: 'mistral-small-latest',
  realNames: { camille_du_93: 'Camille' },
};

const V1_PERSONA = {
  token: '<DISCORD_TOKEN>',
  personality: 'Tu es Camille, une amie fictive.',
  aiFrequence: 0.15,
  reactionFrequence: 0.03,
  reactions: ['😂'],
  affinities: { alex: 1.8, CAM: 2, sa: 1.2, inconnu: 1.1, 'Sam': 0 },
  routines: [
    { between: ['18:00', '23:00'], frequence: 0.002, theme: 'propose une partie' },
    { between: ['10:00', '1:00'], frequence: 0.001, expressions: ['salut'] },
    { between: ['10:00'], theme: 'incomplet' },
  ],
};

test('migrateV1Global keeps ignoreChannels and timeZone, drops the API key, notes the rest', () => {
  /** @type {string[]} */
  const notes = [];
  const g = M.migrateV1Global(V1_GLOBAL, notes);
  assert.equal(g.version, 2);
  assert.deepEqual(g.ignoreChannels, V1_GLOBAL.ignoreChannels);
  assert.equal(g.timeZone, 'Europe/Paris');
  assert.equal(g.llm.routes.reply.model, 'mistral-small-latest');
  assert.equal(g.llm.routes.replyAddressed?.model, 'mistral-large-2512', 'G16: the addressed replies keep Large 3');
  assert.ok(!JSON.stringify(g).includes('<MISTRAL_API_KEY>'));
  assert.ok(notes.some((n) => n.startsWith('mistralApiKey supprimée')));
  assert.ok(notes.some((n) => n.includes('realNames : 1 entrées')));
  assert.ok(notes.some((n) => n === 'clés v1 ignorées : frequenceFactor, mistralModel'));
  assert.ok(notes.every((n) => !n.includes('camille_du_93')));
  assert.deepEqual(M.realNamesFromV1(V1_GLOBAL), { camille_du_93: 'Camille' });
});

test('migrateV1Global: an empty v1 config gives the v2 defaults; invalid v1 regexes are rejected', () => {
  assert.deepEqual(M.migrateV1Global({}).ignoreChannels, ['^(?!.*spam).*$']);
  assert.throws(() => M.migrateV1Global({ ignoreChannels: ['(oops'] }), /régulière/);
  assert.throws(() => M.migrateV1Global({ ignoreChannels: 'spam' }), /ignoreChannels/);
});

test('migrateV1Persona maps scales, token, routines and re-keys affinities by exact alias', () => {
  /** @type {string[]} */
  const notes = [];
  const p = M.migrateV1Persona(V1_PERSONA, F.makePeople(), { id: 'exemple', notes });
  assert.equal(p.version, 2);
  assert.equal(p.id, 'exemple');
  assert.equal(p.enabled, false);
  assert.equal(p.personId, 'camille');
  assert.deepEqual(p.discord, { tokenEnv: 'DISCORD_TOKEN_EXEMPLE', token: '<DISCORD_TOKEN>', botUserId: null });
  assert.equal(p.scales.speak, 0.5); // 0.15 / 0.3
  assert.equal(p.scales.reactions, 0.5); // 0.03 / 0.06
  assert.equal(p.scales.latency, 1);
  // "alex" exact → alex; "CAM" → camille = self, dropped; "sa" is only a substring of "sam", dropped; Sam ×0 invalid
  assert.deepEqual(p.affinityOverrides, { alex: 1.8 });
  assert.deepEqual(p.initiative.seeds, [{ between: ['18:00', '23:00'], seed: 'propose une partie' }]);
  assert.deepEqual(p.initiative.channels, []);
  assert.ok(notes.includes('affinities : 1 migrées, 2 sans alias exact, 1 sur soi-même, 1 invalides'));
  assert.ok(notes.includes('routines : 1 graines, 2 ignorées (sans between valide ou sans theme)'));
  assert.ok(notes.some((n) => n.startsWith('clés v1 ignorées : personality, reactions')));
});

test('migrateV1Persona: an alias shared by two persons is ambiguous and never picks one of them', () => {
  const people = F.makePeople();
  people.persons[1].aliases.push({ a: 'Max', m: 'word' }); // alex
  people.persons[2].aliases.push({ a: 'max', m: 'word' }); // sam
  /** @type {string[]} */
  const notes = [];
  const p = M.migrateV1Persona({ affinities: { MAX: 1.5, sam: 0.8, alex: 1.2 } }, people, { id: 'exemple', notes });
  assert.deepEqual(p.affinityOverrides, { sam: 0.8, alex: 1.2 });
  assert.ok(notes.includes('affinities : 2 migrées, 0 sans alias exact, 0 sur soi-même, 0 invalides, 1 ambiguës (alias partagé par plusieurs personnes)'));
});

test('migrateV1Persona without people.json: no personId, affinities dropped; ids become env names', () => {
  /** @type {string[]} */
  const notes = [];
  const p = M.migrateV1Persona({ aiFrequence: null, affinities: { alex: 2 } }, null, { id: 'autre-bot', notes });
  assert.equal(p.personId, null);
  assert.deepEqual(p.affinityOverrides, {});
  assert.equal(p.discord.tokenEnv, 'DISCORD_TOKEN_AUTRE_BOT');
  assert.equal(p.discord.token, null);
  assert.equal(p.scales.speak, 1);
  assert.ok(notes.includes('affinities : 1 non migrées (people.json absent)'));
  assert.ok(notes.some((n) => n.startsWith('personId inconnu')));
});

test('migrateV1Persona rejects malformed v1 values without echoing them', () => {
  assert.throws(
    () => M.migrateV1Persona({ token: 12345, aiFrequence: 'beaucoup' }, null, { id: 'x' }),
    (/** @type {Error} */ e) => /token/.test(e.message) && /aiFrequence/.test(e.message) && !e.message.includes('beaucoup'),
  );
});

test('helpers', () => {
  assert.equal(M.isV2({ version: 2 }), true);
  assert.equal(M.isV2({ version: 1 }), false);
  assert.equal(M.isV2(null), false);
  assert.equal(M.foldKey('  Élodie '), 'elodie');
  assert.equal(M.tokenEnvFor('ex3mple'), 'DISCORD_TOKEN_EX3MPLE');
});

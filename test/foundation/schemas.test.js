'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const S = require('../../src/data/schemas');
const F = require('../fixtures/synthetic');
const { emitSchemas } = require('../../scripts/emit-schemas');

const ROOT = path.join(__dirname, '..', '..');
const FIXTURES = path.join(ROOT, 'test', 'fixtures', 'data');
/** @param {string} file */
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('a minimal global config gets every default, with the AMENDMENTS A1 routes and prices', () => {
  const g = S.GlobalConfigSchema.parse({ version: 2 });
  assert.equal(g.enabled, true);
  assert.equal(g.dryRun, false);
  assert.deepEqual(g.llm.routes.reply, { provider: 'mistral', model: 'mistral-large-2512', fallbackModel: 'mistral-small-latest' });
  assert.equal(g.llm.routes.cheap.model, 'mistral-small-latest');
  assert.equal(g.llm.routes.embed.model, 'mistral-embed');
  assert.equal(g.llm.routes.moderation.model, 'mistral-moderation-2603');
  assert.equal(g.llm.routes.judge.model, 'mistral-medium-latest');
  assert.equal(g.llm.routes.replyAddressed, null);
  assert.deepEqual(g.llm.prices['mistral-large-2512'], [0.5, 1.5, 0.05]);
  assert.deepEqual(g.llm.prices['mistral-moderation-2603'], [0, 0, 0]);
  assert.equal(g.llm.fallbackRetryMs, 3_600_000);
  assert.equal(g.llm.providers.mistral.apiKeyEnv, 'MISTRAL_API_KEY');
  assert.equal(g.turnTaking.botChain.maxChain, 4);
  assert.equal(g.turnTaking.settle.afterBotMs, 1500);
  assert.equal(g.safety.thresholds.sexualWithMinorCue, 0.3);
  assert.deepEqual(g.ignoreChannels, ['^(?!.*spam).*$']);
  // defaults are fresh objects, never shared between parses
  const g2 = S.GlobalConfigSchema.parse({ version: 2 });
  g2.llm.prices['mistral-embed'][0] = 99;
  g2.ignoreChannels.push('x');
  assert.equal(S.GlobalConfigSchema.parse({ version: 2 }).llm.prices['mistral-embed'][0], 0.1);
  assert.equal(S.GlobalConfigSchema.parse({ version: 2 }).ignoreChannels.length, 1);
});

test('config errors name the path, never the value', () => {
  const secret = 'ne-doit-jamais-apparaitre';
  assert.throws(
    () => S.parseOrThrow(S.PersonaConfigSchema, { version: 2, id: 'x', discord: { token: secret, tokn: secret } }, 'personas/x.json'),
    (/** @type {Error} */ err) => {
      assert.match(err.message, /personas\/x\.json invalide/);
      assert.match(err.message, /tokn/);
      assert.ok(!err.message.includes(secret));
      return true;
    },
  );
});

test('global config rejects typos, invalid regexes, unknown providers and unpriced models', () => {
  assert.throws(() => S.parseOrThrow(S.GlobalConfigSchema, { version: 2, chatiness: 2 }, 'c'), /chatiness/);
  assert.throws(() => S.parseOrThrow(S.GlobalConfigSchema, { version: 2, ignoreChannels: ['(spam'] }, 'c'), /expression régulière invalide/);
  assert.throws(
    () => S.parseOrThrow(S.GlobalConfigSchema, { version: 2, llm: { routes: { cheap: { provider: 'anthropic', model: 'm' } } } }, 'c'),
    /fournisseur inconnu/,
  );
  assert.throws(
    () => S.parseOrThrow(S.GlobalConfigSchema, { version: 2, llm: { routes: { cheap: { provider: 'mistral', model: 'mistral-tiny' } } } }, 'c'),
    /pas de prix pour le modèle mistral-tiny/,
  );
  // inherited Object.prototype names are not prices
  assert.throws(
    () => S.parseOrThrow(S.GlobalConfigSchema, { version: 2, llm: { routes: { cheap: { provider: 'mistral', model: 'constructor' } } } }, 'c'),
    /pas de prix pour le modèle constructor/,
  );
  // an unknown time zone fails at load time, not at the first render
  assert.throws(() => S.parseOrThrow(S.GlobalConfigSchema, { version: 2, timeZone: 'Europe/Pariss' }, 'c'), /fuseau horaire IANA inconnu/);
  assert.equal(S.GlobalConfigSchema.parse({ version: 2, timeZone: 'America/Montreal' }).timeZone, 'America/Montreal');
  assert.equal(S.isValidTimeZone('UTC'), true);
  // `providers` replaces the default list as a whole: routes left on mistral then need it declared again
  const onlyStub = { version: 2, llm: { providers: { stub: { type: 'stub' } }, routes: { reply: { provider: 'stub', model: 'canned' } } } };
  assert.throws(() => S.parseOrThrow(S.GlobalConfigSchema, onlyStub, 'c'), /fournisseur inconnu : mistral/);
  const stub = S.GlobalConfigSchema.parse({
    ...onlyStub,
    llm: { ...onlyStub.llm, providers: { stub: { type: 'stub' }, mistral: { type: 'mistral', apiKeyEnv: 'MISTRAL_API_KEY' } } },
  });
  assert.equal(stub.llm.routes.reply.model, 'canned');
  assert.equal(stub.llm.routes.cheap.provider, 'mistral');
  assert.equal(stub.llm.providers.stub.capabilities.n, false);
});

test('persona config: defaults, and an enabled persona needs a personId', () => {
  const p = S.PersonaConfigSchema.parse({ version: 2, id: 'exemple' });
  assert.equal(p.enabled, false);
  assert.equal(p.personId, null);
  assert.deepEqual(p.scales, { speak: 1, latency: 1, reactions: 1, initiative: 1, length: 1, mentions: 1 });
  assert.deepEqual(p.initiative, { enabled: true, channels: [], seeds: [] });
  assert.throws(() => S.parseOrThrow(S.PersonaConfigSchema, { version: 2, id: 'exemple', enabled: true }, 'p'), /personId confirmé/);
  assert.throws(
    () => S.parseOrThrow(S.PersonaConfigSchema, { version: 2, id: 'e', initiative: { seeds: [{ between: ['25:00', '1:00'], seed: 's' }] } }, 'p'),
    /HH:MM/,
  );
});

test('committed *.example files are valid v2 files', () => {
  S.parseOrThrow(S.GlobalConfigSchema, readJson(path.join(ROOT, 'data', 'config.json.example')), 'config.json.example');
  S.parseOrThrow(S.PeopleFileSchema, readJson(path.join(ROOT, 'data', 'identity', 'people.json.example')), 'people.json.example');
  const personas = fs.readdirSync(path.join(ROOT, 'data', 'personas')).filter((f) => f.endsWith('.json.example'));
  assert.ok(personas.length >= 1);
  for (const f of personas) {
    const p = S.parseOrThrow(S.PersonaConfigSchema, readJson(path.join(ROOT, 'data', 'personas', f)), f);
    assert.equal(p.id, f.replace(/\.json\.example$/, ''));
    assert.equal(p.discord.token, null);
  }
});

test('synthetic fixture files validate and match their builders', () => {
  assert.deepEqual(S.PersonStatsSchema.parse(readJson(path.join(FIXTURES, 'stats', 'camille.json'))), F.makePersonStats('camille'));
  S.GlobalStatsSchema.parse(readJson(path.join(FIXTURES, 'stats', '_global.json')));
  S.LexiconSchema.parse(readJson(path.join(FIXTURES, 'stats', 'camille.lexicon.json')));
  const lm = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(FIXTURES, 'stats', 'camille.charlm.json.gz'))).toString('utf8'));
  assert.deepEqual(S.CharLmSchema.parse(lm), F.makeCharLm());
  assert.deepEqual(S.PeopleFileSchema.parse(readJson(path.join(FIXTURES, 'identity', 'people.json'))), F.makePeople());
  S.TurnSchema.parse(F.makeTurn({ id: '900000000000001001' }));
});

test('data schemas enforce shapes and cross-field rules', () => {
  const people = F.makePeople();
  people.persons[1].userIds.push(people.persons[0].userIds[0]);
  assert.throws(() => S.parseOrThrow(S.PeopleFileSchema, people, 'people.json'), /userId en double/);

  const stats = F.makePersonStats();
  stats.bursts.intraGapMs.pop();
  assert.throws(() => S.parseOrThrow(S.PersonStatsSchema, stats, 'stats'), /intraGapMs/);

  const model = {
    version: 1, horizonSec: 300, features: ['addr', 'group'], norm: { mean: [0, 0], sd: [1, 1] }, w: [0.5],
    persons: {}, defaultPerson: { b: -3 }, metrics: {}, trainedOn: { from: 'a', to: 'b', rows: 0, inputHash: 'h' },
  };
  assert.throws(() => S.parseOrThrow(S.TurnTakingModelSchema, model, 'model'), /w doit avoir 2 valeurs/);
  assert.throws(() => S.parseOrThrow(S.DenylistSchema, { version: 1, global: ['/(x/'], byPerson: {} }, 'deny'), /régulière/);
  S.DenylistSchema.parse({ version: 1, global: ['/\\bmot\\b/', 'terme'], byPerson: { camille: ['x'] } });
  assert.throws(() => S.parseOrThrow(S.LexiconSchema, { ...F.makeLexicon(), tics: [{ id: 't', regex: '[', ratePerMsg: 0 }] }, 'lex'), /régulière/);
});

test('docs/schemas is up to date with src/data/schemas.js (run `npm run schemas`)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-schemas-'));
  try {
    const written = emitSchemas(tmp);
    const docs = path.join(ROOT, 'docs', 'schemas');
    assert.deepEqual(fs.readdirSync(docs).filter((f) => f.endsWith('.schema.json')).sort(), [...written].sort());
    /** @param {string} file (CRLF-tolerant: git may convert line endings on Windows) */
    const read = (file) => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    for (const f of written) assert.equal(read(path.join(docs, f)), read(path.join(tmp, f)), f);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

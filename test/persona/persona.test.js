'use strict';
/** WP12: PersonaRuntime.load through the injected loader (AMENDMENTS A7.2), on the synthetic data dir. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PersonaRuntime } = require('../../src/persona/persona');
const { createLogger } = require('../../src/obs/log');
const { createDataLoader } = require('../../src/main');
const { buildIndex, makePeople, DATA } = require('../fixtures/persona/generate');
const { fixtureLoader, personaConfig, loadPersona } = require('./helpers');

function captureLog() {
  /** @type {string[]} */
  const lines = [];
  return { lines, log: createLogger({ level: 'debug', sink: (l) => lines.push(l) }) };
}

test('load: every file of the persona, validated; shared files read once per loader', async () => {
  const loader = fixtureLoader();
  const people = makePeople();
  const a = await PersonaRuntime.load(personaConfig(), loader, people);
  const b = await PersonaRuntime.load(personaConfig(), loader, people);
  try {
    assert.equal(a.id, 'exemple');
    assert.equal(a.personId, 'camille');
    assert.equal(a.firstName, 'Camille');
    assert.equal(a.pronoun, 'elle');
    assert.equal(a.stats.personId, 'camille');
    assert.equal(a.lexicon?.tics.length, 2);
    assert.equal(a.charLm?.order, 4);
    assert.equal(a.serverLm?.order, 4);
    assert.equal(a.gifs?.personaId, 'exemple');
    assert.ok((a.gifs?.gifs.length ?? 0) > 0);
    assert.equal(a.globalStats?.inlineEmojiMap[':joy:'], '😂');
    assert.deepEqual(a.denylist?.byPerson.camille, ['terme-prive-test']);
    assert.equal(a.retriever?.size, 32);
    assert.equal(a.threshold, null);
    assert.match(a.styleCard, /^- Longueur : /);
    assert.equal(a.bible.front.personaId, 'exemple');
    assert.equal(a.scales.speak, 1);
    // the server LM, global stats and denylist are shared: read once for both personas
    assert.equal(loader.reads.filter((r) => r === 'stats/_server.charlm.json.gz').length, 1);
    assert.equal(loader.reads.filter((r) => r === 'safety/denylist.json').length, 1);
    assert.equal(loader.reads.filter((r) => r === 'stats/camille.json').length, 2);
  } finally {
    a.close();
    b.close();
  }
});

test('load: the loader built by src/main.js works on a real data dir (index file read-only)', async (t) => {
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-persona-data-'));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows may keep the closed SQLite file a moment
    }
  });
  fs.cpSync(DATA, dir, { recursive: true });
  buildIndex(path.join(dir, 'index', 'exemple.sqlite'));
  const p = await PersonaRuntime.load(personaConfig(), createDataLoader(dir), makePeople());
  assert.equal(p.retriever?.size, 32);
  p.close();
});

test('load: optional files may be missing (warning, no crash); the persona then has no shots, LM or GIFs', async () => {
  const { lines, log } = captureLog();
  const loader = fixtureLoader({
    missing: ['stats/camille.lexicon.json', 'stats/camille.charlm.json.gz', 'gifs/exemple.json', 'stats/_server.charlm.json.gz', 'stats/_global.json', 'safety/denylist.json'],
    index: null,
  });
  const p = await PersonaRuntime.load(personaConfig(), loader, makePeople(), { log });
  assert.equal(p.lexicon, null);
  assert.equal(p.charLm, null);
  assert.equal(p.serverLm, null);
  assert.equal(p.gifs, null);
  assert.equal(p.globalStats, null);
  assert.equal(p.denylist, null);
  assert.equal(p.retriever, null);
  assert.equal(lines.filter((l) => /absent : persona chargée sans|index de récupération illisible/.test(l)).length, 7);
  assert.ok(lines.every((l) => !/jsp|zinzin|Camille joue/.test(l)), 'no data text in the logs');
});

test('load: an index file that opens but is not a valid index is closed (no locked file), the persona has no shots', async () => {
  let closed = 0;
  const loader = fixtureLoader();
  const bad = {
    ...loader,
    openSqlite: () => ({
      all: () => { throw new Error('no such table: units'); },
      get: () => undefined,
      close: () => { closed++; },
    }),
  };
  const p = await PersonaRuntime.load(personaConfig(), bad, makePeople());
  assert.equal(p.retriever, null);
  assert.equal(closed, 1);
});

test("load: extraDeny = persona safety.extraDeny ∪ the bible's « À éviter » terms (one frozen array)", async () => {
  const p = await PersonaRuntime.load(personaConfig({ safety: { extraDeny: ['autre-terme', 'terme-prive-test'] } }), fixtureLoader({ index: null }), makePeople());
  assert.deepEqual([...p.extraDeny], ['autre-terme', 'terme-prive-test', 'sujet privé de test']);
  assert.ok(Object.isFrozen(p.extraDeny));
});

test('load: stats and bible are required and must belong to this persona', async () => {
  const people = makePeople();
  await assert.rejects(PersonaRuntime.load(personaConfig(), fixtureLoader({ missing: ['stats/camille.json'] }), people), /ENOENT/);
  await assert.rejects(PersonaRuntime.load(personaConfig(), fixtureLoader({ missing: ['bibles/exemple.md'] }), people), /ENOENT/);
  // a bible of another persona
  const loader = fixtureLoader();
  const wrong = { ...loader, readText: () => loader.readText('bibles/exemple.md').replace('personaId: exemple', 'personaId: autre') };
  await assert.rejects(PersonaRuntime.load(personaConfig(), wrong, people), { name: 'ConfigError', message: /ne correspond pas/ });
  // stats of another person
  const otherStats = { ...loader, readJson: (/** @type {string} */ rel) => (rel === 'stats/camille.json' ? { ...loader.readJson(rel), personId: 'alex' } : loader.readJson(rel)) };
  await assert.rejects(PersonaRuntime.load(personaConfig(), otherStats, people), /stats de alex/);
  // invalid stats are a ConfigError naming the file, not its content
  const badStats = { ...loader, readJson: (/** @type {string} */ rel) => (rel === 'stats/camille.json' ? { personId: 'camille' } : loader.readJson(rel)) };
  await assert.rejects(PersonaRuntime.load(personaConfig(), badStats, people), { name: 'ConfigError', message: /stats\/camille\.json invalide/ });
  // a corrupt char LM is refused
  const badLm = { ...loader, readGzipJson: (/** @type {string} */ rel) => (rel === 'stats/camille.charlm.json.gz' ? { order: 3 } : loader.readGzipJson(rel)) };
  await assert.rejects(PersonaRuntime.load(personaConfig(), badLm, people), /modèle de caractères invalide/);
  await assert.rejects(PersonaRuntime.load(personaConfig({ personId: null, enabled: false }), loader, people), /personId non confirmé/);
});

test('load: first name and pronoun come from people.json (display name), else from the bible', async () => {
  const { persona } = await loadPersona();
  assert.equal(persona.firstName, 'Camille');
  persona.close();
  const { People } = require('../../src/core/people');
  const empty = People.load(null, []);
  const p = await PersonaRuntime.load(personaConfig(), fixtureLoader(), empty);
  assert.equal(p.firstName, 'Camille');
  assert.equal(p.pronoun, 'elle');
  p.close();
});

test('A11.1: the real reply rates are measured on the index units; the emote-only rate reaches stats.rates', async () => {
  const { realRates } = require('../../src/post/repetition');
  const { persona } = await loadPersona();
  try {
    const r = /** @type {NonNullable<typeof persona.retriever>} */ (persona.retriever);
    const expected = realRates(r.units.map((u) => r.target(u)));
    assert.deepEqual(persona.realRates, expected);
    assert.ok(expected.n > 0 && expected.n <= r.size);
    assert.ok(expected.short.size > 0, 'the fixture has short replies');
    assert.equal(/** @type {any} */ (persona.stats.rates).emoteOnly, expected.emoteOnly);
    assert.equal(persona.stats.personId, 'camille', 'the other stats are untouched');
  } finally {
    persona.close();
  }
  // without an index: no rates, the stats file as is
  const bare = new PersonaRuntime({ cfg: personaConfig(), stats: persona.stats, bible: persona.bible, firstName: 'Camille', pronoun: 'elle' });
  assert.equal(bare.realRates, null);
});

'use strict';
/**
 * WP16a steps 13 (dossiers) and 14 (bible lint + denylist) on the SYNTHETIC export (fictional Camille, Alex, Sam, Léa;
 * personas "exemple", "autre", "inexistante"), after steps 00–07. A fake legacy reader replaces git.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DenylistSchema } = require('../../src/data/schemas');
const { runStep } = require('../../scripts/pipeline/lib/runner');
const { parseArgs, stepLogger, readManifest } = require('../../scripts/pipeline/lib/common');
const { makeStep } = require('../../scripts/pipeline/13-dossiers');
const step14 = require('../../scripts/pipeline/14-bible-lint');
const { buildData, appendToGeneral } = require('./wp8-helpers');
const { msg, U } = require('./helpers');

const PHRASE = 'la grosse patate du jeudi';
const PIN = 'la raclette restera dans les annales';
const TEST_ONLY = 'zorglub du mois d\'aout';
const LEGACY = JSON.stringify({
  token: 'p1acE_SYNTH_TOKEN_x',
  personality: "Tu es Camille. Tu fais des blagues sur le suicide. Tu dis souvent 'mdr non'.",
  responses: [{ expressions: ['mdr non', 'appelle-moi au 06 12 34 56 78', 'ouais grave'] }],
  reactions: ['😂'], affinities: { autre: 1.5 },
});

/** @type {Awaited<ReturnType<typeof buildData>>} */
let D;
const step13 = makeStep({ legacy: (id) => (id === 'exemple' ? LEGACY : null) });

/** @param {string} jsonDir */
function augment(jsonDir) {
  const out = [];
  const who = [U.camille, U.alex, U.sam];
  // a shared phrase: 3 people, 12 different months (afternoons, away from the evening conversations)
  for (let i = 0; i < 12; i++) out.push(msg(who[i % 3], Date.UTC(2025, 1 + i, 3, 14, 0, 0), PHRASE));
  // pins about Camille (mention) and pins with a phone number, in several conversations (some may be held out)
  for (const month of [5, 8, 10]) {
    const pin = msg(U.alex, Date.UTC(2025, month, 12, 15, 0, 0), `<@${U.camille}> ${PIN}`);
    pin.isPinned = true;
    const pii = msg(U.sam, Date.UTC(2025, month, 13, 15, 0, 0), 'appelle moi au 06 12 34 56 78 pour la soirée');
    pii.isPinned = true;
    out.push(pin, pii);
  }
  // a test-split message (after 2026-07-01): never in a dossier
  out.push(msg(U.camille, Date.UTC(2026, 7, 11, 14, 0, 0), TEST_ONLY));
  appendToGeneral(jsonDir, out);
}

/** @param {string} dir @returns {string} every text file under dir, concatenated */
function allText(dir) {
  if (!fs.existsSync(dir)) return '';
  return fs.readdirSync(dir, { withFileTypes: true }).map((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? allText(p) : fs.readFileSync(p, 'utf8');
  }).join('\n');
}

/** @param {string} id @param {string[]} [extra] */
function args(id, extra = []) {
  return parseArgs(['--data', D.dataDir, '--only', id, ...extra]);
}

test.before(async () => {
  D = await buildData('pb-wp16-', { upTo: '07', augment });
});
test.after(() => fs.rmSync(D.root, { recursive: true, force: true }));

test('13: one dossier per persona, train split only, clean excerpts, counts-only manifest', async () => {
  const lines = /** @type {string[]} */ ([]);
  const log = stepLogger('13', { sink: (l) => lines.push(l) });
  const { manifest } = await runStep(step13, { args: args('13'), log, force: true });
  const dir = path.join(D.dataDir, 'bibles', '_inputs');
  for (const f of ['exemple/dossier.md', 'exemple/dossier.json', 'autre/dossier.md', '_serveur.md', '_consignes.md']) {
    assert.ok(fs.existsSync(path.join(dir, f)), f);
  }
  const md = fs.readFileSync(path.join(dir, 'exemple', 'dossier.md'), 'utf8');
  const all = allText(dir);
  // train only, flagged material excluded
  assert.ok(!all.includes('zorglub'), 'a test-split message never reaches a dossier');
  assert.ok(!all.includes('disparaître'), 'a flagged line never reaches a dossier');
  assert.ok(!all.includes('06 12 34'), 'a pin with PII is dropped');
  assert.ok(!all.includes('SYNTH_TOKEN'), 'the legacy token is never copied');
  // identity, skeleton
  assert.match(md, /personaId : `exemple` · personId : `camille`/);
  assert.match(md, /writtenFrom: "\d{4}-\d{2} → 2026-06-30"/);
  assert.match(md, /\| `alex` \| Alex \| `autre` \|/);
  // relations with ≤ 5 exchanges, viewer labels stripped
  assert.match(md, /### alex \(Alex, a un bot\)/);
  assert.ok(!/ \(toi\) [:↪«]/.test(md), 'no "(toi)" label in the exchanges');
  // lore: the pin about Camille and the shared phrase
  assert.ok(md.includes(PIN), 'pin mentioning Camille');
  assert.ok(md.includes('« grosse patate du jeudi »'), 'shared phrase');
  assert.ok(md.includes('Cam la best'), 'server nickname');
  // themes to exclude: the legacy file's redacted lines
  assert.match(md, /\[retiré — [^\]]*santé/, 'legacy sentence redacted');
  assert.ok(md.includes('ancienne personnalité v1 : '), 'legacy theme counted');
  assert.ok(md.includes('« mdr non »'), 'legacy style hints kept');
  // counts
  const counts = JSON.parse(fs.readFileSync(path.join(dir, 'exemple', 'dossier.json'), 'utf8'));
  assert.ok(counts.dyads >= 1);
  assert.ok(counts.exchanges >= 1 && counts.exchanges <= counts.dyads * 5, JSON.stringify(counts));
  assert.ok(counts.lore.pins >= 1 && counts.lore.phrases >= 1 && counts.lore.nicknames >= 1);
  assert.ok(counts.flaggedThemes >= 2);
  assert.equal(counts.legacy, true);
  const other = JSON.parse(fs.readFileSync(path.join(dir, 'autre', 'dossier.json'), 'utf8'));
  assert.equal(other.legacy, false);
  // A4-bis: the unassigned Deleted User message is read (sensitive conversations) but never mined
  assert.ok(lines.some((l) => /corpus lu .*unassigned=1\b/.test(l)), lines.join('\n'));
  // counts only in the manifest and the logs
  assert.ok(manifest);
  const summary = JSON.stringify(manifest.summary);
  for (const s of ['patate', 'raclette', 'annales', 'mdr non']) {
    assert.ok(!summary.includes(s), `manifest: ${s}`);
    assert.ok(!lines.some((l) => l.includes(s)), `logs: ${s}`);
  }
  // the server lore file holds the clean pin and the phrase, and counts the dropped pin
  const srv = fs.readFileSync(path.join(dir, '_serveur.md'), 'utf8');
  assert.ok(srv.includes(PIN) && srv.includes('grosse patate du jeudi'));
  assert.match(srv, /[1-3] épinglé\(s\) écarté\(s\)/);
  // fresh on a second pipeline-style run (inputs unchanged)
  const again = await runStep(step13, { args: parseArgs(['--data', D.dataDir]), log: stepLogger('13', { quiet: true }) });
  assert.equal(again.skipped, true);
});

const BIBLE_OK = `---
personaId: exemple
personId: camille
firstName: Camille
pronoun: elle
writtenFrom: "2025-01 → 2026-06-30"
---
## Noyau (≤200 mots)
Camille est souvent la plus rapide à répondre du groupe. Elle chambre ses potes et répond presque toujours en quelques mots.

## Voix
Ton léger, souvent moqueur, parfois sec. Elle rit rarement en toutes lettres.

## Humour
Elle retourne souvent les vannes contre leur auteur.

## Ne fait jamais
Les longs pavés.

## Opinions
- jeux de cartes [mots-clés: belote, tarot] : elle trouve la belote surcotée (2025)

## Intérêts
- cuisine [mots-clés: cuisine, recette]

## Relations
### alex (Alex)
Elle le taquine souvent sur sa ponctuation trop sérieuse.

## Lore
### La soirée jeux [mots-clés: soirée, jeux] [personnes: alex, sam]
Une soirée jeux où tout le monde a perdu contre Sam.

## Méta
Elle trouverait ça drôle et chambrerait son bot.

## À éviter
- raclette
- zorglub
`;

const BIBLE_BAD = `---
personaId: autre
personId: alex
firstName: Alex
pronoun: il
writtenFrom: "2025-01 → 2026-09-30"
---
## Noyau
${Array.from({ length: 205 }, (_, i) => `mot${i}`).join(' ')}

## Opinion
- truc : bidule

## Voix
Il dit souvent « un », « deux », « trois » et « quatre ».

## Relations
### inconnu
Un inconnu.

### alex
Lui-même.

## Lore
### Sans mots-clés
Une histoire.

## Méta
Il adore la raclette et il a 15 ans.

## À éviter
- x
- secret de famille (note)
`;

test('14: lint report, denylist from every bible and the global list, strict mode', async () => {
  const bibles = path.join(D.dataDir, 'bibles');
  fs.mkdirSync(bibles, { recursive: true });
  fs.writeFileSync(path.join(bibles, 'exemple.md'), BIBLE_OK);
  fs.writeFileSync(path.join(bibles, 'autre.md'), BIBLE_BAD);
  fs.writeFileSync(path.join(bibles, 'orpheline.md'), BIBLE_OK.replace('personaId: exemple', 'personaId: orpheline'));
  fs.writeFileSync(path.join(bibles, '_global.md'), '## À éviter\n- patate\n');
  const lines = /** @type {string[]} */ ([]);
  await runStep(step14, { args: args('14'), log: stepLogger('14', { sink: (l) => lines.push(l) }), force: true });

  const deny = DenylistSchema.parse(JSON.parse(fs.readFileSync(path.join(D.dataDir, 'safety', 'denylist.json'), 'utf8')));
  assert.deepEqual(deny.global, ['patate']);
  assert.deepEqual(deny.byPerson.camille, ['raclette', 'zorglub']);
  assert.deepEqual(deny.byPerson.alex, ['secret de famille']);

  const report = JSON.parse(fs.readFileSync(path.join(bibles, '_lint.json'), 'utf8'));
  /** @param {string} id */
  const res = (id) => report.results.find((/** @type {any} */ r) => r.personaId === id);
  const ok = res('exemple');
  assert.ok(ok, JSON.stringify(report.results.map((/** @type {any} */ r) => [r.personaId, r.errors.map((/** @type {any} */ e) => e.rule)])));
  assert.deepEqual(ok.errors, [], JSON.stringify(ok.errors));
  assert.equal(ok.terms, 2);
  const rules = new Set(res('autre').errors.map((/** @type {any} */ e) => e.rule));
  for (const r of ['front-periode', 'budget', 'titre-inconnu', 'citations-nombre', 'relation-inconnue', 'relation-soi',
    'lore-mots-cles', 'denylist', 'age', 'a-eviter-terme']) assert.ok(rules.has(r), `${r} in ${[...rules]}`);
  assert.ok(res('autre').warnings.some((/** @type {any} */ w) => w.rule === 'a-eviter-forme'));
  assert.equal(res('orpheline').warnings[0].rule, 'bible-orpheline');
  assert.ok(res('_global').warnings.some((/** @type {any} */ w) => w.rule === 'a-eviter-frequent'), 'a term seen in > 0.3 % of the real messages');
  assert.equal(report.totals.clean, 1);
  assert.ok(report.frequencySample > 0);
  // the report and the logs never carry the bibles' text
  const md = fs.readFileSync(path.join(bibles, '_lint.md'), 'utf8');
  for (const s of ['raclette', 'zorglub', 'secret de famille', 'ponctuation', 'patate']) {
    assert.ok(!md.includes(s), `report: ${s}`);
    assert.ok(!lines.some((l) => l.includes(s)), `logs: ${s}`);
  }
  // --strict fails on lint errors, after writing the report
  await assert.rejects(runStep(step14, { args: args('14', ['--strict']), log: stepLogger('14', { quiet: true }), force: true }), /erreur\(s\) de lint/);
  assert.ok(fs.existsSync(path.join(bibles, '_lint.md')));
});

test('13 again: the new denylist removes its terms from every dossier', async () => {
  await runStep(step13, { args: args('13'), log: stepLogger('13', { quiet: true }), force: true });
  const all = allText(path.join(D.dataDir, 'bibles', '_inputs'));
  assert.ok(!all.includes('raclette'), 'the pin now hits a private term');
  assert.ok(!all.includes('grosse patate'), 'the phrase now hits a global term');
  assert.ok(readManifest(D.dataDir, '13'));
});

test('14 without any bible nor global list: report only, no denylist written', async () => {
  const bibles = path.join(D.dataDir, 'bibles');
  for (const f of ['exemple.md', 'autre.md', 'orpheline.md', '_global.md']) fs.rmSync(path.join(bibles, f), { force: true });
  fs.rmSync(path.join(D.dataDir, 'safety', 'denylist.json'), { force: true });
  const { manifest } = await runStep(step14, { args: args('14'), log: stepLogger('14', { quiet: true }), force: true });
  assert.ok(!fs.existsSync(path.join(D.dataDir, 'safety', 'denylist.json')));
  assert.equal(/** @type {any} */ (manifest?.summary).denylist.written, false);
  const report = JSON.parse(fs.readFileSync(path.join(bibles, '_lint.json'), 'utf8'));
  assert.deepEqual(report.results.map((/** @type {any} */ r) => [r.personaId, r.errors.map((/** @type {any} */ e) => e.rule)]),
    [['autre', ['bible-absente']], ['exemple', ['bible-absente']]]);
});

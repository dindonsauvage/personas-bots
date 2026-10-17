'use strict';
/** SPEC §21 repo hygiene: ignore rules, the check-public guard, synthetic examples and fixtures. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { checkPath, scanContent, findViolations, collectIds, loadRealIds, loadRealNames } = require('../../scripts/check-public');

const ROOT = path.join(__dirname, '..', '..');
/** Secret-shaped values built at runtime, so that no such literal sits in the repo. */
const FAKE_TOKEN = ['O', 'a'.repeat(24), '.', 'b'.repeat(6), '.', 'c'.repeat(27)].join('');
const FAKE_KEY = 'A1'.repeat(16);

/** @param {string} dir @returns {string[]} repo-relative paths, forward slashes */
function walk(dir) {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return [];
  return fs.readdirSync(abs, { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    return e.isDirectory() ? walk(rel) : [rel];
  });
}

test('.gitignore is exactly the §21 rule set', () => {
  const lines = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8').split(/\r?\n/).filter(Boolean);
  assert.deepEqual(lines, ['/data/**', '!/data/**/', '!/data/**/*.example', 'node_modules/', '.env']);
});

test('checkPath: only *.example files may be committed under data/', () => {
  assert.match(String(checkPath('data/config.json')), /data\//);
  assert.match(String(checkPath('data/personas/x.json')), /data\//);
  assert.equal(checkPath('data/personas/x.json.example'), null);
  assert.equal(checkPath('test/fixtures/data/config.json'), null);
  assert.equal(checkPath('src/main.js'), null);
});

test('checkPath flags token- or key-shaped file names, and the printed path never shows them', () => {
  const keyName = `notes/${'aB3'.repeat(11)}.txt`; // mixed-case run of 33, like a Mistral key
  const tokenName = `x/${FAKE_TOKEN}.json`;
  assert.match(String(checkPath(keyName)), /clé d’API/);
  assert.match(String(checkPath(tokenName)), /token Discord/);
  // long but not key-like: lowercase hex hashes, plain words
  assert.equal(checkPath(`cache/${'ab12'.repeat(10)}.bin`), null);
  assert.equal(checkPath('docs/schemas/turntaking-model.schema.json'), null);
  const problems = findViolations({ paths: [keyName, tokenName], read: () => Buffer.from('ok'), realIds: new Set() });
  assert.deepEqual(problems, ['notes/….txt : nom de fichier qui ressemble à une clé d’API', 'x/….json : nom de fichier qui ressemble à un token Discord']);
});

test('scanContent flags token shapes, API-key-like values and real ids, with line numbers only', () => {
  const real = new Set(['123456789012345678']);
  const text = [
    'ok',
    `const t = "${FAKE_TOKEN}";`,
    `"mistralApiKey": "${FAKE_KEY}"`,
    'MISTRAL_API_KEY=' + FAKE_KEY,
    'user 123456789012345678 here',
    'user 123456789012345679 fine',
    '"tokenEnv": "DISCORD_TOKEN_EXEMPLE", "apiKeyEnv": "MISTRAL_API_KEY"',
  ].join('\n');
  assert.deepEqual(scanContent(text, real), [
    { line: 2, reason: 'ressemble à un token Discord' },
    { line: 3, reason: 'ressemble à une clé d’API' },
    { line: 4, reason: 'ressemble à une clé d’API' },
    { line: 5, reason: 'contient un vrai identifiant Discord (présent dans data/)' },
  ]);
});

test('findViolations combines path and content checks and skips binaries', () => {
  /** @type {Record<string, Buffer>} */
  const files = {
    'data/config.json': Buffer.from('{}'),
    'src/a.js': Buffer.from(`x = '${FAKE_TOKEN}'`),
    'img.png': Buffer.from([0x89, 0x50, 0, 0x01]),
    'src/ok.js': Buffer.from('ok'),
  };
  const problems = findViolations({ paths: Object.keys(files), read: (p) => files[p] ?? null, realIds: new Set() });
  assert.equal(problems.length, 2);
  assert.match(problems[0], /^data\/config\.json : /);
  assert.match(problems[1], /^src\/a\.js:1 : ressemble à un token Discord$/);
  assert.ok(problems.every((p) => !p.includes(FAKE_TOKEN)));
});

test('G9 review: scanContent flags real first names, person / persona ids and aliases as whole words (A7.11), never the author field', () => {
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-names-'));
  try {
    fs.mkdirSync(path.join(dir, 'identity'));
    // synthetic people file: the real one lives in the gitignored data/
    fs.writeFileSync(path.join(dir, 'identity', 'people.json'), JSON.stringify({
      version: 1,
      persons: [{ personId: 'zoltan', firstName: 'Zoltán', pronoun: 'il', userIds: [], aliases: [{ a: 'zozo', m: 'word' }, { a: 'zz', m: 'word' }], personaId: 'zol-tan9' }],
    }));
    const names = loadRealNames(dir);
    assert.ok(names);
    const text = [
      'ok',
      '// G9 (diag zol-tan9 §2): …',
      'const who = "ZOLTAN";',
      'salut zozo',
      'zozotte and zoltanesque are other words',
      'zz is too short to be checked',
      '  "author": "Zoltan",',
    ].join('\n');
    assert.deepEqual(scanContent(text, new Set(), names).map((f) => f.line), [2, 3, 4]);
    assert.equal(loadRealNames(path.join(dir, 'nothing')), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('G9 review: the committed sources and tests name nobody real (names from the local data/ when present)', () => {
  const names = loadRealNames(path.join(ROOT, 'data'));
  if (!names) return;
  const paths = ['src', 'eval', 'scripts', 'sim', 'test'].flatMap((d) => walk(d)).filter((p) => /\.(?:js|json|md|txt)$/.test(p));
  assert.ok(paths.length > 50);
  const problems = findViolations({ paths, read: (p) => fs.readFileSync(path.join(ROOT, p)), realIds: new Set(), realNames: names });
  assert.deepEqual(problems, []);
});

test('collectIds finds ids in keys and values', () => {
  /** @type {Set<string>} */
  const out = new Set();
  collectIds({ '111111111111111111': ['x 222222222222222222', { a: 3 }], b: '42' }, out);
  assert.deepEqual([...out].sort(), ['111111111111111111', '222222222222222222']);
});

test('committed examples, fixtures and generated docs pass check-public (real ids from the local data/)', () => {
  const paths = [
    ...walk('data').filter((p) => p.endsWith('.example')),
    ...walk('test/fixtures'),
    ...walk('docs'),
  ];
  assert.ok(paths.length > 5);
  const problems = findViolations({
    paths,
    read: (p) => fs.readFileSync(path.join(ROOT, p)),
    realIds: loadRealIds(path.join(ROOT, 'data')),
  });
  assert.deepEqual(problems, []);
});

test('*.example files are synthetic: placeholders, no id-shaped numbers, no inline token', () => {
  const examples = walk('data').filter((p) => p.endsWith('.example'));
  assert.ok(examples.length >= 3);
  for (const rel of examples) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(text, /\d{15,}/, rel);
    assert.doesNotMatch(text, /"token"\s*:\s*"/, rel);
  }
});

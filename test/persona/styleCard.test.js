'use strict';
/** WP12: the deterministic style card (SPEC §10.2), on the synthetic post-fixture stats. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { renderStyleCard, freq, medianBound, variantPhrases } = require('../../src/persona/styleCard');
const { loadFixtures } = require('../fixtures/post');

test('freq: the §10.2 frequency words and their boundaries', () => {
  assert.equal(freq(0), 'presque jamais');
  assert.equal(freq(0.049), 'presque jamais');
  assert.equal(freq(0.05), 'rarement');
  assert.equal(freq(0.149), 'rarement');
  assert.equal(freq(0.15), 'parfois');
  assert.equal(freq(0.35), 'souvent');
  assert.equal(freq(0.65), 'souvent');
  assert.equal(freq(0.66), 'presque toujours');
  assert.equal(freq(NaN), 'presque jamais');
});

test('renderStyleCard: exact rendering on the fixture stats and lexicon', () => {
  const { stats, lexicon } = loadFixtures();
  assert.equal(renderStyleCard(stats, lexicon), [
    '- Longueur : la moitié de tes messages font moins de 6 mots ; 81 % moins de 12.',
    '- Majuscule en début de message : rarement. Point final : rarement. « ? » sur une question : souvent.',
    "- « jsp » plutôt que « je sais pas », « c » pour « c'est ». Tu laisses tomber le « ne ».",
    // G9: no emoji named (the post pipeline draws it from the person's recent repertoire)
    '- Rires : mdr (55 %), ptdr (35 %), MDRRR (10 %). Emojis : ~1 message sur 17.',
    '- Tics, à leur vraie fréquence, ne les force pas : « frr » (~1 message sur 10), « zinzin » (~1 message sur 13). Jamais deux tics dans le même message.',
    '- Ce que tu ne fais jamais : point-virgule, « ! » multiples, listes, phrases de prof.',
  ].join('\n'));
});

test('renderStyleCard: deterministic, and lines vanish or change with the stats', () => {
  const { stats } = loadFixtures();
  assert.equal(renderStyleCard(stats, null), renderStyleCard(stats, null));
  const plain = {
    ...stats,
    variants: {},
    negationNeKeep: 0.9,
    laughs: { ...stats.laughs, rate: 0 },
    emoji: { ...stats.emoji, rate: 0 },
    bursts: { ...stats.bursts, sizeDist: [0.4, 0.4, 0.1, 0.1] },
    punct: { ...stats.punct, multiExcl: 0.2, ellipsis: 0 },
  };
  const card = renderStyleCard(plain, { personId: 'camille', terms: [], tics: [] });
  assert.doesNotMatch(card, /plutôt que|laisses tomber|Tics/);
  assert.match(card, /Rires : presque jamais\. Emojis : presque jamais\./);
  assert.match(card, /Tu préfères 2 messages courts d'affilée à une longue phrase\./);
  assert.match(card, /point-virgule, points de suspension, listes/);
  assert.doesNotMatch(card, /« ! » multiples/);
  assert.equal(card.split('\n').length, 4);
});

test('medianBound: half of the messages have fewer than n words', () => {
  const q = Array.from({ length: 21 }, (_, i) => i + 1); // median 11
  assert.equal(medianBound(q), 12);
  assert.equal(medianBound(new Array(21).fill(3)), 4);
});

test('variantPhrases: majority variants first, frequent minority forms, at most 4', () => {
  /** @type {any} */
  const stats = {
    variants: {
      'je sais pas': { jsp: 0.8, 'je sais pas': 0.2 },
      "c'est": { "c'est": 0.6, c: 0.4 },
      ouais: { ouais: 0.95, oui: 0.05 },
      a: { a: 0.1, b: 0.9 }, d: { d: 0.1, e: 0.9 }, f: { f: 0.1, g: 0.9 },
    },
  };
  const v = variantPhrases(stats);
  assert.equal(v.length, 4);
  assert.ok(!v.some((x) => x.includes('oui')), 'a rare variant is not a habit');
  assert.ok(v.includes('« jsp » plutôt que « je sais pas »'));
});

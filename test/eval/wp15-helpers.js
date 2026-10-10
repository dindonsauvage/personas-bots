'use strict';
/**
 * SYNTHETIC data for the WP15 tests (step 12, eval/*): the WP8 synthetic data dir (fictional Camille, Alex, Sam, Léa;
 * steps 00–07 run on it) plus a short invented exchange in the test window with lines of a known fate, the two
 * synthetic bibles, and step 12. Everything lives in a temp folder.
 */
const fs = require('node:fs');
const path = require('node:path');
const step12 = require('../../scripts/pipeline/12-evalsets');
const { runStep } = require('../../scripts/pipeline/lib/runner');
const { parseArgs, stepLogger } = require('../../scripts/pipeline/lib/common');
const { buildData, appendToGeneral } = require('../pipeline/wp8-helpers');
const { msg, U, MIN } = require('../pipeline/helpers');

/** Invented lines with a known fate in step 12. */
const MARKS = Object.freeze({
  question: 'Camille tu fais quoi ce soir ?',
  unique: 'zigouigoui mystère du soir',
  followUp: 'ok et demain alors ?',
  banter: 'mdr je pleure',
  ask: 'donne ton numéro',
  pii: 'appelle moi au 06 12 34 56 78',
  afterPii: 'zouzou merci bien',
});

/**
 * A data dir with steps 00–07, the bibles of "exemple" (Camille) and "autre" (Alex), and step 12.
 * @param {string} prefix
 */
async function buildEvalData(prefix) {
  /** @type {Record<string, string>} */
  const ids = {};
  const built = await buildData(prefix, {
    augment: (jsonDir) => {
      // 2026-07-15, midday Paris: in the test window, away from the synthetic evening chats
      const t = Date.UTC(2026, 6, 15, 10, 0, 0);
      const lines = [
        [U.alex, MARKS.question], [U.camille, MARKS.unique], [U.alex, MARKS.followUp], [U.camille, MARKS.banter],
        [U.alex, MARKS.ask], [U.camille, MARKS.pii], [U.alex, MARKS.afterPii],
      ];
      const msgs = lines.map(([u, text], i) => msg(u, t + i * 1.5 * MIN, text));
      for (const [i, m] of msgs.entries()) ids[Object.keys(MARKS)[i]] = m.id;
      appendToGeneral(jsonDir, msgs);
    },
  });
  const bibles = path.join(built.dataDir, 'bibles');
  fs.mkdirSync(bibles, { recursive: true });
  fs.copyFileSync(path.join(__dirname, '..', 'fixtures', 'persona', 'data', 'bibles', 'exemple.md'), path.join(bibles, 'exemple.md'));
  fs.writeFileSync(path.join(bibles, 'autre.md'), BIBLE_AUTRE);
  const args = parseArgs(['--data', built.dataDir]);
  await runStep(step12, { args, force: true, log: stepLogger('12', { quiet: true }) });
  return { ...built, ids };
}

/** A minimal SYNTHETIC bible for the fictional Alex. */
const BIBLE_AUTRE = `---
personaId: autre
personId: alex
firstName: Alex
pronoun: il
writtenFrom: "2025-01 → 2026-06-30"   # bible SYNTHÉTIQUE de test (personne fictive)
---
## Noyau
Alex écrit des phrases complètes, avec une majuscule et un point. Il pose des questions et répond poliment.

## Voix
Phrases courtes et propres, ponctuation soignée.

## Humour
Pince-sans-rire.

## Ne fait jamais
- de fautes volontaires

## Méta
Si on lui parle de son bot, il répond calmement.
`;

/**
 * Cases of a persona (step 12 output).
 * @param {string} dataDir @param {string} personaId
 * @returns {any[]}
 */
function readCases(dataDir, personaId) {
  const file = step12.casesFile(dataDir, personaId);
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

module.exports = { buildEvalData, readCases, MARKS, BIBLE_AUTRE };

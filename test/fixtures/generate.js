#!/usr/bin/env node
'use strict';
/**
 * Rewrites the synthetic fixture data dirs from test/fixtures/synthetic.js:
 *   test/fixtures/data/     a v2 data dir (config, persona, people, stats, lexicon, char LM)
 *   test/fixtures/data-v1/  a v1 data dir for the migration tests
 * Run: node test/fixtures/generate.js
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const S = require('./synthetic');

/** @param {string} file @param {unknown} value */
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

/** @param {string} root */
function generate(root = __dirname) {
  const v2 = path.join(root, 'data');
  writeJson(path.join(v2, 'config.json'), {
    version: 2,
    guildId: S.IDS.guild,
    guildName: 'Serveur de test',
    ignoreChannels: ['^(?!.*spam).*$'],
    admin: { ownerIds: [S.IDS.owner] },
    llm: { cache: 'ro' },
  });
  writeJson(path.join(v2, 'personas', 'exemple.json'), {
    version: 2,
    id: 'exemple',
    enabled: true,
    personId: 'camille',
    discord: { tokenEnv: 'DISCORD_TOKEN_EXEMPLE', botUserId: S.IDS.botCamille },
    botAliases: ['camille-bot', 'bot camille'],
    affinityOverrides: { alex: 1.3 },
    initiative: { seeds: [{ between: ['18:00', '23:00'], seed: 'propose une partie' }] },
  });
  writeJson(path.join(v2, 'identity', 'people.json'), S.makePeople());
  writeJson(path.join(v2, 'stats', 'camille.json'), S.makePersonStats('camille'));
  writeJson(path.join(v2, 'stats', '_global.json'), S.makeGlobalStats());
  writeJson(path.join(v2, 'stats', 'camille.lexicon.json'), S.makeLexicon('camille'));
  fs.writeFileSync(path.join(v2, 'stats', 'camille.charlm.json.gz'), zlib.gzipSync(JSON.stringify(S.makeCharLm())));

  const v1 = path.join(root, 'data-v1');
  writeJson(path.join(v1, 'config.json'), {
    ignoreChannels: ['g[ée]n[ée]ral', '^(?!.*spam).*$'],
    frequenceFactor: 2,
    delayAddional: 2000,
    timeZone: 'Europe/Paris',
    mistralApiKey: '<MISTRAL_API_KEY>',
    mistralModel: 'mistral-small-latest',
    botChainMax: 3,
    realNames: { camille_du_93: 'Camille', alex_x: 'Alex' },
  });
  writeJson(path.join(v1, 'personas', 'exemple.json'), {
    token: '<DISCORD_TOKEN>',
    delay: 3000,
    typingTime: 1500,
    personality: 'Tu es Camille, une amie fictive.',
    aiFrequence: 0.15,
    reactions: ['😂'],
    reactionFrequence: 0.03,
    affinities: { alex: 1.8, cam: 2, sa: 1.2, inconnu: 1.1 },
    typos: { chance: 0.03, corrections: ['*'] },
    routines: [
      { between: ['18:00', '23:00'], frequence: 0.002, theme: 'propose une partie' },
      { between: ['10:00', '1:00'], frequence: 0.001, expressions: ['salut'] },
    ],
  });
  writeJson(path.join(v1, 'personas', 'muet.json'), { token: '<DISCORD_TOKEN>' });
  writeJson(path.join(v1, 'identity', 'people.json'), S.makePeople());
}

if (require.main === module) {
  generate();
  console.log('fixtures régénérées');
}

module.exports = { generate };

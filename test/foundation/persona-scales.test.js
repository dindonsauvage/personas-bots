'use strict';
/**
 * AMENDMENTS A10.5 / A11.7: per-persona activity scales in the global config (`personaScales`), merged at load over the
 * persona's own scales (the persona files are never rewritten); a v1 global file may carry v2 sections; the
 * `initiative.statuses` knob. Synthetic data only (persona ids "exemple", "autre"; Camille, Alex).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadConfig, globalFromRaw, V1_OVERLAY_KEYS } = require('../../src/config/load');
const { GlobalConfigSchema, PersonaConfigSchema, withPersonaScales, parseOrThrow } = require('../../src/data/schemas');
const { createLogger } = require('../../src/obs/log');

/** @param {Record<string, unknown>} files */
function tmpDataDir(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-scales-'));
  for (const [rel, value] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  }
  return dir;
}

const PEOPLE = {
  version: 1,
  persons: [
    { personId: 'camille', firstName: 'Camille', pronoun: 'elle', userIds: ['100000000000000021'], aliases: [], personaId: 'exemple' },
    { personId: 'alex', firstName: 'Alex', pronoun: 'il', userIds: ['100000000000000022'], aliases: [], personaId: 'autre' },
  ],
  thirdPartyBotIds: [],
  legacyPersonaBotIds: [],
};

test('schema: personaScales defaults to {}, only speak/initiative/reactions, non-negative; initiative.statuses defaults to online', () => {
  const g = GlobalConfigSchema.parse({ version: 2 });
  assert.deepEqual(g.personaScales, {});
  assert.deepEqual(g.initiative.statuses, ['online']);
  const ok = GlobalConfigSchema.parse({ version: 2, personaScales: { exemple: { speak: 3, initiative: 2 } }, initiative: { statuses: ['online', 'idle'] } });
  assert.deepEqual(ok.personaScales.exemple, { speak: 3, initiative: 2 });
  assert.deepEqual(ok.initiative.statuses, ['online', 'idle']);
  assert.throws(() => parseOrThrow(GlobalConfigSchema, { version: 2, personaScales: { exemple: { latency: 2 } } }, 'c'), /ConfigError|invalide/);
  assert.throws(() => parseOrThrow(GlobalConfigSchema, { version: 2, personaScales: { exemple: { speak: -1 } } }, 'c'), /invalide/);
  assert.throws(() => parseOrThrow(GlobalConfigSchema, { version: 2, personaScales: { 'pas un id!': { speak: 1 } } }, 'c'), /invalide/);
  assert.throws(() => parseOrThrow(GlobalConfigSchema, { version: 2, initiative: { statuses: [] } }, 'c'), /invalide/);
  assert.throws(() => parseOrThrow(GlobalConfigSchema, { version: 2, initiative: { statuses: ['dnd'] } }, 'c'), /invalide/);
});

test('withPersonaScales: replaces only the given keys, keeps the others, is idempotent, leaves other personas alone', () => {
  const g = GlobalConfigSchema.parse({ version: 2, personaScales: { exemple: { speak: 3, reactions: 0 } } });
  const p = PersonaConfigSchema.parse({ version: 2, id: 'exemple', scales: { speak: 0.5, latency: 1.2, initiative: 2 } });
  const q = withPersonaScales(g, p);
  assert.deepEqual(q.scales, { speak: 3, latency: 1.2, reactions: 0, initiative: 2, length: 1, mentions: 1, lengthShift: 0 });
  assert.equal(p.scales.speak, 0.5, 'the input is not mutated');
  assert.deepEqual(withPersonaScales(g, q), q, 'idempotent');
  assert.equal(withPersonaScales(g, q), q, 'nothing to change: same object');
  const other = PersonaConfigSchema.parse({ version: 2, id: 'autre' });
  assert.equal(withPersonaScales(g, other), other);
});

test('G10 the length knob: personaScales.<id>.lengthShift is 0 or -1 (default 0) and reaches the persona\'s scales', () => {
  const g = GlobalConfigSchema.parse({ version: 2, personaScales: { exemple: { lengthShift: -1 } } });
  assert.deepEqual(g.personaScales.exemple, { lengthShift: -1 });
  for (const bad of [1, -2, 0.5, '-1']) {
    assert.throws(() => parseOrThrow(GlobalConfigSchema, { version: 2, personaScales: { exemple: { lengthShift: bad } } }, 'c'), /invalide/, String(bad));
  }
  const p = PersonaConfigSchema.parse({ version: 2, id: 'exemple' });
  assert.equal(p.scales.lengthShift, 0, 'default: the plan as drawn');
  assert.equal(withPersonaScales(g, p).scales.lengthShift, -1);
  assert.equal(withPersonaScales(GlobalConfigSchema.parse({ version: 2, personaScales: { exemple: { lengthShift: 0 } } }), withPersonaScales(g, p)).scales.lengthShift, 0);
  assert.throws(() => PersonaConfigSchema.parse({ version: 2, id: 'exemple', scales: { lengthShift: 2 } }));
});

test('G12 the multi-message knob: personaScales.<id>.multiFromReplies is a boolean, absent by default, and reaches the persona\'s scales', () => {
  const g = GlobalConfigSchema.parse({ version: 2, personaScales: { exemple: { multiFromReplies: true, lengthShift: -1 } } });
  assert.deepEqual(g.personaScales.exemple, { multiFromReplies: true, lengthShift: -1 });
  for (const bad of [1, 0, 'true', null]) {
    assert.throws(() => parseOrThrow(GlobalConfigSchema, { version: 2, personaScales: { exemple: { multiFromReplies: bad } } }, 'c'), /invalide/, String(bad));
  }
  const p = PersonaConfigSchema.parse({ version: 2, id: 'exemple' });
  assert.equal(p.scales.multiFromReplies, undefined, 'absent: the persona file is as before (no key added)');
  const q = withPersonaScales(g, p);
  assert.equal(q.scales.multiFromReplies, true);
  assert.equal(q.scales.lengthShift, -1);
  assert.equal(withPersonaScales(g, q), q, 'idempotent');
  assert.equal(withPersonaScales(GlobalConfigSchema.parse({ version: 2, personaScales: { exemple: { multiFromReplies: false } } }), q).scales.multiFromReplies, false);
  // another persona of the same config is left alone
  const other = PersonaConfigSchema.parse({ version: 2, id: 'autre' });
  assert.equal(withPersonaScales(g, other), other);
  assert.throws(() => PersonaConfigSchema.parse({ version: 2, id: 'exemple', scales: { multiFromReplies: 'oui' } }));
});

test('G12 review the last-resort knob: personaScales.<id>.widerShortForms is a boolean, absent by default, and reaches the persona\'s scales', () => {
  const g = GlobalConfigSchema.parse({ version: 2, personaScales: { exemple: { widerShortForms: true, speak: 2 } } });
  assert.deepEqual(g.personaScales.exemple, { widerShortForms: true, speak: 2 });
  for (const bad of [1, 'true', null]) {
    assert.throws(() => parseOrThrow(GlobalConfigSchema, { version: 2, personaScales: { exemple: { widerShortForms: bad } } }, 'c'), /invalide/, String(bad));
  }
  const p = PersonaConfigSchema.parse({ version: 2, id: 'exemple' });
  assert.equal(p.scales.widerShortForms, undefined, 'absent: the G11 last resort');
  const q = withPersonaScales(g, p);
  assert.equal(q.scales.widerShortForms, true);
  assert.equal(q.scales.speak, 2);
  assert.equal(withPersonaScales(g, q), q, 'idempotent');
  assert.equal(withPersonaScales(g, PersonaConfigSchema.parse({ version: 2, id: 'autre' })).scales.widerShortForms, undefined);
});

test('loadConfig (v2): personaScales are merged into the persona configs, an unknown persona id is warned about', () => {
  const dir = tmpDataDir({
    'config.json': { version: 2, personaScales: { exemple: { speak: 2.5, initiative: 3 }, fantome: { speak: 2 } } },
    'identity/people.json': PEOPLE,
    'personas/exemple.json': { version: 2, id: 'exemple', personId: 'camille', scales: { speak: 0.8, latency: 1.5 } },
    'personas/autre.json': { version: 2, id: 'autre', personId: 'alex' },
  });
  /** @type {string[]} */
  const lines = [];
  const cfg = loadConfig(null, dir, { env: {}, log: createLogger({ level: 'debug', sink: (l) => lines.push(l) }) });
  const ex = /** @type {any} */ (cfg.personas.find((p) => p.id === 'exemple'));
  const au = /** @type {any} */ (cfg.personas.find((p) => p.id === 'autre'));
  assert.equal(ex.scales.speak, 2.5);
  assert.equal(ex.scales.initiative, 3);
  assert.equal(ex.scales.latency, 1.5, 'a key not in personaScales keeps the persona file value');
  assert.equal(au.scales.speak, 1);
  assert.ok(lines.some((l) => l.includes('WARN') && l.includes('fantome')), 'unknown persona id in personaScales');
  // the persona file itself is untouched
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'personas', 'exemple.json'), 'utf8')).scales.speak, 0.8);
});

test('a v1 global file may carry v2 sections (personaScales, turnTaking…): applied on top of the migration, v1 keys still ignored', () => {
  assert.ok(V1_OVERLAY_KEYS.includes('personaScales') && V1_OVERLAY_KEYS.includes('turnTaking'));
  assert.ok(!V1_OVERLAY_KEYS.includes('version') && !V1_OVERLAY_KEYS.includes('timeZone'));
  /** @type {string[]} */
  const notes = [];
  const { global, migrated } = globalFromRaw({
    ignoreChannels: ['^(?!.*spam).*$'], timeZone: 'Europe/Paris', mistralApiKey: 'x'.repeat(8), botChainMax: 3,
    personaScales: { exemple: { speak: 4 } }, turnTaking: { caps: { personaPerHour: 20 } },
  }, 'config.json', notes);
  assert.equal(migrated, true);
  assert.equal(global.version, 2);
  assert.deepEqual(global.personaScales, { exemple: { speak: 4 } });
  assert.equal(global.turnTaking.caps.personaPerHour, 20);
  assert.equal(global.turnTaking.caps.channelPerHour, 30, 'the other fields keep their defaults');
  assert.deepEqual(global.ignoreChannels, ['^(?!.*spam).*$']);
  assert.ok(notes.some((n) => n.includes('personaScales') && n.includes('turnTaking')));
  assert.ok(!JSON.stringify(global).includes('x'.repeat(8)), 'the v1 key never reaches the config');
  // an invalid v2 section in a v1 file is an error, like in a v2 file
  assert.throws(() => globalFromRaw({ personaScales: { exemple: { speak: 'beaucoup' } } }, 'config.json'), /invalide/);
  // a plain v1 file: unchanged behaviour
  const plain = globalFromRaw({ timeZone: 'Europe/Paris' }, 'config.json');
  assert.deepEqual(plain.global.personaScales, {});
  // a v2 file goes through as before
  assert.equal(globalFromRaw({ version: 2, personaScales: { autre: { reactions: 2 } } }, 'c').migrated, false);
});

test('loadConfig (v1 global + v2 sections): the migrated personas get the scales, the persona files stay v1', () => {
  const dir = tmpDataDir({
    'config.json': { timeZone: 'Europe/Paris', personaScales: { exemple: { speak: 3 } } },
    'identity/people.json': PEOPLE,
    'personas/exemple.json': { aiFrequence: 0.15, reactionFrequence: 0.06 },
  });
  const cfg = loadConfig(null, dir, { env: {} });
  assert.deepEqual(cfg.sources.migrated, ['config.json', 'personas/exemple.json']);
  const [p] = cfg.personas;
  assert.equal(p.scales.speak, 3, 'personaScales wins over the v1 aiFrequence mapping (0.15 / 0.3 = 0.5)');
  assert.equal(p.scales.reactions, 1);
});

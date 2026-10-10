'use strict';
/** SPEC §19.3 / C13: filterChannels parity with master persona.js, threadPolicy, initiative include patterns. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { filterChannels, createChannelPolicy, namesFor } = require('../../src/core/channelPolicy');
const { GlobalConfigSchema, PersonaConfigSchema } = require('../../src/data/schemas');

/* eslint-disable */
/**
 * ORACLE: master persona.js `filterChannels` (commit cec17fc), copied verbatim.
 * @param {string[]} channels
 * @param {string[]} ignorePatterns
 * @param {string[]} patterns
 * @returns {string[]}
 */
function masterFilterChannels(channels, ignorePatterns, patterns = []) {
    return channels.filter(channel => {
        for (let iPattern of ignorePatterns)
            if (channel.match(new RegExp(iPattern, "i")))
                return false;
        if (patterns.length == 0) return true;
        for (let pattern of patterns)
            if (channel.match(new RegExp(pattern, "i")))
                return true;
        return false;
    });
}
/* eslint-enable */

const NAMES = [
  'spam', 'spam-de-bots', 'SPAM', 'Spam du soir', 'mon-spam-à-moi', 'général', 'general', 'GÉNÉRAL', 'yons-les-kheys', 'cours',
  'cours-de-spam', 'citation', 'citations-du-jour', 'bot-control', 'commandes-bots', '', 'croquette-league-of-losers', 'spams', 'sp4m',
];
const IGNORE_SETS = [
  [],
  ['g[ée]n[ée]ral', 'yons', 'cours', 'citation', '^(?!.*spam).*$'],
  ['^(?!.*spam).*$'],
  ['spam'],
  ['^spam$', 'BOT'],
  ['CITATION', '^$'],
];
const INCLUDE_SETS = [[], ['spam'], ['^spam-de-bots$', 'croquette'], ['ZZZ']];

test('filterChannels is the master function: same output on a grid of names × ignore × include patterns', () => {
  let cases = 0;
  for (const ignore of IGNORE_SETS) {
    for (const include of INCLUDE_SETS) {
      assert.deepEqual(filterChannels(NAMES, ignore, include), masterFilterChannels(NAMES, ignore, include), `${ignore} / ${include}`);
      cases++;
    }
  }
  assert.equal(cases, IGNORE_SETS.length * INCLUDE_SETS.length);
  assert.deepEqual(filterChannels(['spam-de-bots', 'général'], ['^(?!.*spam).*$']), ['spam-de-bots']);
});

/**
 * How master's callers read filterChannels: `if (!filterChannels([channel], ignore)[0]) return null` (so a
 * channel named "" is ignored), and a routine channel is picked among the returned names, found by name.
 * @param {string} name @param {string[]} ignore @param {string[]} [include]
 */
const masterAllows = (name, ignore, include = []) => Boolean(masterFilterChannels([name], ignore, include)[0]);

test('isAllowed = master filterChannels on persona ∪ global patterns (threadPolicy self)', () => {
  for (const globalIgnore of IGNORE_SETS) {
    for (const personaIgnore of IGNORE_SETS) {
      const policy = createChannelPolicy({ global: { ignoreChannels: globalIgnore }, personas: [{ id: 'p', ignoreChannels: personaIgnore }] });
      for (const name of NAMES) {
        const master = masterAllows(name, personaIgnore.concat(globalIgnore));
        assert.equal(policy.isAllowed('p', { name }), master, `${name} / ${personaIgnore} / ${globalIgnore}`);
        assert.equal(policy.isAllowed('p', { name, isThread: true, parentName: 'général' }), master, `thread ${name}`);
      }
    }
  }
});

test('initiativeAllowed = master routine filter (ignore + include), plus the global include list', () => {
  for (const ignore of IGNORE_SETS) {
    for (const include of INCLUDE_SETS) {
      const policy = createChannelPolicy({ global: { ignoreChannels: ignore }, personas: [{ id: 'p', initiative: { channels: include } }] });
      for (const name of NAMES) {
        assert.equal(policy.initiativeAllowed('p', { name }), masterAllows(name, ignore, include), `${name} / ${ignore} / ${include}`);
      }
    }
  }
  const both = createChannelPolicy({ global: { initiative: { channels: ['spam'] } }, personas: [{ id: 'p', initiative: { channels: ['bots'] } }] });
  assert.equal(both.initiativeAllowed('p', { name: 'spam-de-bots' }), true);
  assert.equal(both.initiativeAllowed('p', { name: 'spam' }), false);
  assert.equal(both.initiativeAllowed('p', { name: 'bots' }), false);
  assert.equal(both.isAllowed('p', { name: 'bots' }), true);
});

test('threadPolicy: self (own name), parent (parent name, unknown parent denied), either (any allowed name)', () => {
  const global = { ignoreChannels: ['^(?!.*spam).*$'] };
  const personas = [{ id: 'p' }];
  const spamThread = { name: 'débat du soir', isThread: true, parentName: 'spam-de-bots' };
  const generalThread = { name: 'spam de liens', isThread: true, parentName: 'général' };
  const self = createChannelPolicy({ global: { ...global, threadPolicy: 'self' }, personas });
  const parent = createChannelPolicy({ global: { ...global, threadPolicy: 'parent' }, personas });
  const either = createChannelPolicy({ global: { ...global, threadPolicy: 'either' }, personas });
  assert.deepEqual([self.isAllowed('p', spamThread), self.isAllowed('p', generalThread)], [false, true]);
  assert.deepEqual([parent.isAllowed('p', spamThread), parent.isAllowed('p', generalThread)], [true, false]);
  assert.deepEqual([either.isAllowed('p', spamThread), either.isAllowed('p', generalThread)], [true, true]);
  assert.equal(parent.isAllowed('p', { name: 'spam du jour', isThread: true }), false);
  assert.equal(either.isAllowed('p', { name: 'spam du jour', isThread: true }), true);
  // A7.4 "either": ignore wins per name — an explicitly ignored thread name does not veto an allowed parent, and
  // neither name passes when both are ignored
  const personaIgnore = createChannelPolicy({ global: { ...global, threadPolicy: 'either' }, personas: [{ id: 'p', ignoreChannels: ['secret'] }] });
  assert.equal(personaIgnore.isAllowed('p', { name: 'spam-secret', isThread: true, parentName: 'spam-de-bots' }), true);
  assert.equal(personaIgnore.isAllowed('p', { name: 'spam-secret', isThread: true, parentName: 'spam-secret-bis' }), false);
  assert.equal(personaIgnore.initiativeAllowed('p', { name: 'spam-secret', isThread: true, parentName: 'spam-de-bots' }), true);
  // a channel that is not a thread is judged by its own name under every policy
  for (const pol of [self, parent, either]) assert.equal(pol.isAllowed('p', { name: 'spam', parentName: 'général' }), true);
  assert.deepEqual(namesFor({ name: null }, 'self'), ['']);
});

test('a channel without a name is never allowed, even with no ignore pattern (master parity)', () => {
  const open = createChannelPolicy({ global: { ignoreChannels: [] }, personas: [{ id: 'p' }] });
  assert.equal(open.isAllowed('p', { name: 'spam' }), true);
  for (const name of ['', null, undefined]) {
    assert.equal(open.isAllowed('p', { name }), false, String(name));
    assert.equal(open.initiativeAllowed('p', { name }), false, String(name));
    assert.equal(open.allowedForAny({ name }), false, String(name));
  }
  assert.equal(masterAllows('', []), false, 'master oracle');
  // under "either", a nameless thread may still qualify by its parent's name
  const either = createChannelPolicy({ global: { ignoreChannels: ['^(?!.*spam).*$'], threadPolicy: 'either' }, personas: [{ id: 'p' }] });
  assert.equal(either.isAllowed('p', { name: '', isThread: true, parentName: 'spam-de-bots' }), true);
});

test('allowedForAny scans the given personas; unknown personas are never allowed', () => {
  const policy = createChannelPolicy({
    global: { ignoreChannels: ['^(?!.*spam).*$'] },
    personas: [{ id: 'a', ignoreChannels: ['bots'] }, { id: 'b', ignoreChannels: ['soir'] }],
  });
  assert.equal(policy.allowedForAny({ name: 'spam-de-bots' }), true);
  assert.equal(policy.allowedForAny({ name: 'spam-bots-du-soir' }), false);
  assert.equal(policy.allowedForAny({ name: 'général' }), false);
  assert.equal(policy.isAllowed('inconnu', { name: 'spam' }), false);
  assert.equal(policy.initiativeAllowed('inconnu', { name: 'spam' }), false);
  assert.equal(createChannelPolicy({ global: {}, personas: [] }).allowedForAny({ name: 'spam' }), false);
});

test('works on parsed configs (defaults: global ignore keeps only *spam*, threadPolicy self)', () => {
  const global = GlobalConfigSchema.parse({ version: 2 });
  const persona = PersonaConfigSchema.parse({ version: 2, id: 'exemple', ignoreChannels: ['nuit'], initiative: { channels: ['^spam$'] } });
  const policy = createChannelPolicy({ global, personas: [persona] });
  assert.equal(policy.threadPolicy, 'self');
  assert.equal(policy.isAllowed('exemple', { name: 'spam-de-bots' }), true);
  assert.equal(policy.isAllowed('exemple', { name: 'spam-de-nuit' }), false);
  assert.equal(policy.isAllowed('exemple', { name: 'général' }), false);
  assert.equal(policy.initiativeAllowed('exemple', { name: 'spam' }), true);
  assert.equal(policy.initiativeAllowed('exemple', { name: 'spam-de-bots' }), false);
});

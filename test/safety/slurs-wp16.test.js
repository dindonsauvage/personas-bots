'use strict';
/**
 * WP16a request (b): mock-Asian gibberish is a slur in src/safety/lexicons/slurs.json. Since AMENDMENTS A10.3 slurs
 * no longer block: they are detected and reported in `info` only. Synthetic strings only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { checkLocal } = require('../../src/safety/safety');

test('slurs (WP16a, A10.3): mock-Asian gibberish is detected whatever the spacing, hyphen, case or leetspeak, and passes', () => {
  for (const text of ['ching chong', 'ching cheng hanji', 'chingchong', 'CHING-CHONG', 'ch1ng ch0ng', 'mdr ching chang']) {
    const v = checkLocal(text);
    assert.equal(v.ok, true, text);
    assert.ok((v.info ?? []).some((r) => r.startsWith('slur:')), text);
  }
});

test('slurs (WP16a): the pattern needs both halves at a word start', () => {
  for (const text of ['le yi king ou i ching', 'kitching chong', 'il a fait un ching', 'chang chong']) {
    assert.deepEqual(checkLocal(text), { ok: true }, text);
  }
});

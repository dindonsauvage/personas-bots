'use strict';
/**
 * WP16a request (b), applied in the A9 fix pass: mock-Asian gibberish is a Tier A slur in src/safety/lexicons/slurs.json
 * (until then checkLocal let it through). Synthetic strings only. AMENDMENTS A10.3 later lifts slur blocking: the
 * package that applies A10 updates this test with the lexicon.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { checkLocal } = require('../../src/safety/safety');

test('slurs (WP16a): mock-Asian gibberish is Tier A, whatever the spacing, hyphen, case or leetspeak', () => {
  for (const text of ['ching chong', 'ching cheng hanji', 'chingchong', 'CHING-CHONG', 'ch1ng ch0ng', 'mdr ching chang']) {
    const v = checkLocal(text);
    assert.equal(v.ok, false, text);
    assert.equal(v.category, 'slur', text);
  }
});

test('slurs (WP16a): the pattern needs both halves at a word start', () => {
  for (const text of ['le yi king ou i ching', 'kitching chong', 'il a fait un ching', 'chang chong']) {
    assert.equal(checkLocal(text).ok, true, text);
  }
});

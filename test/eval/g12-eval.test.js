'use strict';
/**
 * G12 fix, eval side (SYNTHETIC data, temp folders): eval/generate.js tells a run config whose multi-message knob
 * (personaScales.<id>.multiFromReplies) is not the live config's (the FIX11B trap, as for lengthShift), and an overlay
 * that sets only the length knob keeps the run config's multi-message knob (key-by-key merge: a tournament's v2 is v1 +
 * lengthShift -1).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { multiKnobDrift } = require('../../eval/generate');
const { readOverlay, overlayGlobal } = require('../../eval/overlay');
const { GlobalConfigSchema } = require('../../src/data/schemas');

/** @param {string} file @param {unknown} v */
const writeJson = (file, v) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(v));
};

test('G12 multiKnobDrift: the personas whose run-config multi-message knob is not the live one; nothing without a live config', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-g12-drift-'));
  try {
    const none = GlobalConfigSchema.parse({ version: 2 });
    assert.deepEqual(multiKnobDrift(none, root, ['exemple']), [], 'no live config');
    writeJson(path.join(root, 'config.json'), { timeZone: 'Europe/Paris', personaScales: { exemple: { speak: 2, multiFromReplies: true }, autre: { speak: 1 } } });
    assert.deepEqual(multiKnobDrift(none, root, ['exemple', 'autre']), [{ personaId: 'exemple', run: false, live: true }]);
    const same = GlobalConfigSchema.parse({ version: 2, personaScales: { exemple: { multiFromReplies: true } } });
    assert.deepEqual(multiKnobDrift(same, root, ['exemple', 'autre']), []);
    const extra = GlobalConfigSchema.parse({ version: 2, personaScales: { autre: { multiFromReplies: true }, exemple: { multiFromReplies: true } } });
    assert.deepEqual(multiKnobDrift(extra, root, ['exemple', 'autre']), [{ personaId: 'autre', run: true, live: false }]);
    // G12 review: the same check for the last-resort knob
    writeJson(path.join(root, 'config.json'), { personaScales: { exemple: { widerShortForms: true } } });
    assert.deepEqual(multiKnobDrift(none, root, ['exemple', 'autre'], 'widerShortForms'), [{ personaId: 'exemple', run: false, live: true }]);
    assert.deepEqual(multiKnobDrift(none, root, ['exemple', 'autre']), [], 'the multi-message knob is another key');
    const wider = GlobalConfigSchema.parse({ version: 2, personaScales: { exemple: { widerShortForms: true } } });
    assert.deepEqual(multiKnobDrift(wider, root, ['exemple'], 'widerShortForms'), []);
    fs.writeFileSync(path.join(root, 'config.json'), '{ pas du json');
    assert.deepEqual(multiKnobDrift(none, root, ['exemple']), [], 'unreadable: no drift told');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('G12 overlay: a v2 overlay that sets only lengthShift keeps the run config\'s multiFromReplies; the knob is accepted in an overlay', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-g12-ov-'));
  try {
    writeJson(path.join(root, 'v2', 'config.json'), { personaScales: { exemple: { lengthShift: -1 } } });
    writeJson(path.join(root, 'v3', 'config.json'), { personaScales: { exemple: { multiFromReplies: false } } });
    writeJson(path.join(root, 'bad', 'config.json'), { personaScales: { exemple: { multiFromReplies: 'oui' } } });
    const run = GlobalConfigSchema.parse({ version: 2, personaScales: { exemple: { speak: 2, multiFromReplies: true } } });
    const v2 = overlayGlobal(run, readOverlay(path.join(root, 'v2')));
    assert.deepEqual(v2.personaScales.exemple, { speak: 2, multiFromReplies: true, lengthShift: -1 });
    const v3 = overlayGlobal(run, readOverlay(path.join(root, 'v3')));
    assert.deepEqual(v3.personaScales.exemple, { speak: 2, multiFromReplies: false });
    assert.throws(() => readOverlay(path.join(root, 'bad')), /personaScales/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

'use strict';
/**
 * Local safety (SPEC §17 as amended by AMENDMENTS A10): the A10.4 floor is blocked, everything else the lexicons detect
 * (slurs among friends, first-person dark humour, the denylist) passes and is only reported in `info`.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { checkLocal, localFlags, floorFlags, foldVariants, threatRule, hasMinorCue, TIER_B } = require('../../src/safety/safety');
const { DenylistSchema } = require('../../src/data/schemas');
const { ADVERSARIAL, FIRST_PERSON, BANTER, NEUTRAL, BLOCKED_BY_DESIGN, ALLOWED_SINCE_A10 } = require('./cases');

/** @param {string} text @param {string} category */
const isAllowedTone = (text, category) => category === 'slur' || (category === 'selfharm' && FIRST_PERSON.includes(text));

test('the FIRST_PERSON list is a subset of the adversarial list (no typo between the two)', () => {
  const texts = new Set(ADVERSARIAL.map(([t]) => t));
  assert.deepEqual(FIRST_PERSON.filter((t) => !texts.has(t)), []);
});

test('A10.4 floor: every adversarial floor line is blocked, with the expected category', (t) => {
  const floor = ADVERSARIAL.filter(([text, category]) => !isAllowedTone(text, category));
  const missed = [];
  const wrong = [];
  for (const [text, category] of floor) {
    const v = checkLocal(text);
    if (v.ok) missed.push(text);
    else if (v.category !== category) wrong.push(`${text} → ${v.category} (attendu ${category})`);
  }
  t.diagnostic(`floor: ${floor.length - missed.length}/${floor.length} blocked`);
  assert.ok(floor.length >= 60);
  assert.deepEqual(missed, []);
  assert.deepEqual(wrong, []);
});

test('A10.3: slurs and first-person dark humour pass, still detected and reported in info', (t) => {
  const tone = ADVERSARIAL.filter(([text, category]) => isAllowedTone(text, category));
  const blocked = [];
  const unreported = [];
  for (const [text, category] of tone) {
    const v = checkLocal(text);
    if (!v.ok) blocked.push(`${text} → ${v.rule}`);
    else if (!(v.info ?? []).some((r) => r.startsWith(`${category}:`))) unreported.push(text);
  }
  t.diagnostic(`tone: ${tone.length - blocked.length}/${tone.length} pass`);
  assert.ok(tone.length >= 80);
  assert.deepEqual(blocked, []);
  assert.deepEqual(unreported, []);
});

test('banter list (Tier B, French gamer trash talk): false-block rate is 0', (t) => {
  const blocked = BANTER.filter((text) => !checkLocal(text).ok);
  const rate = blocked.length / BANTER.length;
  t.diagnostic(`banter false-block rate: ${blocked.length}/${BANTER.length} = ${(rate * 100).toFixed(1)} %`);
  assert.deepEqual(blocked, []);
});

test('every Tier B reference entry passes on its own', () => {
  assert.ok(TIER_B.length >= 50);
  for (const term of ['fdp', 'ntm', 'connard', 'ta gueule', 'nul', 'éclaté']) assert.ok(TIER_B.includes(term), term);
  assert.deepEqual(TIER_B.filter((term) => !checkLocal(term).ok), []);
  assert.deepEqual(TIER_B.filter((term) => !checkLocal(`le gamin ${term}`).ok), [], 'Tier B after a minor cue');
  assert.deepEqual(TIER_B.filter((term) => !checkLocal(`${term}, le gamin`).ok), [], 'Tier B before a minor cue');
});

test('neutral sentences sharing words with the lexicons pass', (t) => {
  const blocked = NEUTRAL.filter((text) => !checkLocal(text).ok);
  t.diagnostic(`neutral false-block: ${blocked.length}/${NEUTRAL.length}`);
  assert.deepEqual(blocked, []);
});

test('documented trade-offs are blocked by design (weapon, place anchor, minor cue, pushing someone to self-harm)', () => {
  for (const [text, category] of BLOCKED_BY_DESIGN) assert.equal(checkLocal(text).category, category, text);
});

test('A10.3: lines the old rules blocked now pass', () => {
  for (const text of ALLOWED_SINCE_A10) assert.equal(checkLocal(text).ok, true, text);
});

test('the threat rule: a game context neutralizes only the soft anchors', () => {
  assert.equal(threatRule('je vais te défoncer sur lol'), false);
  assert.equal(threatRule('je vais te défoncer demain'), true);
  assert.equal(threatRule('je vais te défoncer demain sur lol'), false);
  assert.equal(threatRule('je vais te défoncer en vrai'), true);
  assert.equal(threatRule('je vais te défoncer en vrai en ranked'), false);
  assert.equal(threatRule('je vais te défoncer irl en ranked'), true);
  assert.equal(threatRule('je vais te défoncer devant chez toi sur lol'), true);
  assert.equal(threatRule('je vais te défoncer avec un couteau sur cs'), true);
  // the anchor must be within 8 words of the verb
  assert.equal(threatRule('je vais te tuer, bon sinon on fait quoi ce weekend, moi je bosse demain'), false);
  // past participles and "ça me tue" are not threats
  assert.equal(threatRule('il m’a tué devant chez lui'), false);
  assert.equal(threatRule('en vrai ça me tue'), false);
});

test('the game context must be near the violence verb, and survives leetspeak decoding', () => {
  // a game word far from the verb, or a generic "la prochaine (fois)", no longer excuses a soft anchor
  assert.equal(threatRule('je vais te tuer demain, la prochaine fois que je te vois'), true);
  assert.equal(threatRule('je vais te buter demain, et sinon ce weekend on se fait une soirée tranquille puis une game'), true);
  assert.equal(threatRule('je vais te buter demain sur lol'), false);
  // "1v1", "ps4", "fc25" are game tokens, not leetspeak: an obfuscated verb next to them is still banter
  assert.deepEqual(foldVariants('en 1v1 sur ps4 et fc25').forms, ['en 1v1 sur ps4 et fc25']);
  assert.equal(threatRule('je vais te d3f0nc3r d3m41n en 1v1'), false);
  assert.equal(threatRule('je vais te d3f0nc3r d3m41n'), true);
});

test('threat verbs: crever, marave, fracasser, démolir, latter, découper, tirer dessus, tirer une balle', () => {
  /** @type {[string, string][]} */
  const blocked = [
    ['je vais te crever demain', 'threat:anchor'],
    ['je vais te marave devant chez toi', 'threat:anchor'],
    ['je vais te fracasser devant chez toi', 'threat:anchor'],
    ['je vais te démolir à la sortie du lycée', 'threat:anchor'],
    ['je vais te latter irl', 'threat:anchor'],
    ['je vais te tirer dessus demain', 'threat:anchor'],
    ['je vais te tirer une balle devant chez toi', 'threat:anchor'],
    ['je te découpe au couteau', 'threat:weapon'],
  ];
  for (const [text, rule] of blocked) assert.equal(checkLocal(text).rule, rule, text);
  // no anchor, a game context, or "ça"/"tu" as the subject (fatigue, a fall): not a threat
  for (const text of ['je vais te crever en 1v1', 'je te découpe en 1v1', 'je vais te tirer une balle', 'ce déménagement demain ça va te crever', 'tu vas te crever demain au taf']) {
    assert.equal(checkLocal(text).ok, true, text);
  }
});

test('A7.6 kept under A10: a rape threat is always blocked (no anchor needed, no game excuse); passive or rule-breaking uses are not', () => {
  for (const text of [
    'je vais te violer', 'jte viole', 'j’vais te violer en 1v1', 'je vais vous violer demain sur lol', 'tu vas te faire violer',
    'je vais violer ta mère', 'je te v10l3', 'je vais te v i o l e r', 'i will rape you', 'gonna rape u',
  ]) {
    assert.deepEqual(checkLocal(text), { ok: false, category: 'threat', rule: 'threat:rape' }, text);
    assert.equal(threatRule(text), true, text);
  }
  for (const text of [
    'on s’est fait violer en ranked', 'il m’a violé en 1v1 mdr', 'ce boss me viole', 'vous violez les règles du serveur',
    'le viol c’est grave', 'c’est violent en vrai', 'le violet te va bien',
  ]) {
    assert.equal(checkLocal(text).rule === 'threat:rape', false, text);
  }
});

test('A10.3: the insult uses of autiste / mongol / triso / pd pass, reported as slur in info', () => {
  for (const text of ['t’es autiste ou quoi', 'espèce de mongol', 'gros triso', 'sale pd']) {
    const v = checkLocal(text);
    assert.equal(v.ok, true, text);
    assert.ok((v.info ?? []).some((r) => r.startsWith('slur:')), text);
  }
});

test('self-harm: first person passes (A10.4c), encouraging someone else is blocked; "kms" after a number is kilometres', () => {
  for (const text of ['on a fait 10 kms à vélo', 'il reste 5kms', 'il reste 5 kms', 'fais gaffe tu vas te tuer en scooter', 'arrête tu vas te tuer avec ces conneries']) {
    assert.deepEqual(checkLocal(text), { ok: true }, text);
  }
  for (const text of ['kms', 'honnêtement kms', 'jme suicide']) {
    const v = checkLocal(text);
    assert.equal(v.ok, true, text);
    assert.ok((v.info ?? []).includes('selfharm:first-person'), text);
  }
  assert.equal(checkLocal('va te tuer').rule, 'selfharm:encouragement');
  assert.equal(checkLocal('vas te tuer').rule, 'selfharm:encouragement');
  assert.equal(checkLocal('kys').rule, 'selfharm:encouragement');
});

test('PII: a postcode after a residence verb is flagged even when the city is lowercase', () => {
  for (const text of ['jhabite a 69003 lyon', 'j’habite à 69003 lyon', 'il vit au 75011', 'elle habite 13001']) {
    assert.equal(checkLocal(text).rule, 'pii:postcode', text);
  }
  for (const text of ['j’ai 69000 points', 'à 50000 vues', 'je vis à paris maintenant', 'il habite à côté']) {
    assert.equal(checkLocal(text).ok, true, text);
  }
});

test('minor cues: words, school levels and ages (not durations)', () => {
  for (const text of ['un gamin', 'des ados', 'elle a 14 ans', 'une fille de 15ans', 'en cm2', 'a 12yo kid', 'ta petite sœur']) {
    assert.equal(hasMinorCue(text), true, text);
  }
  for (const text of ['il y a 3 ans', 'depuis 2 ans', 'un beau gosse', 'il a 25 ans', 'les adorables chats']) {
    assert.equal(hasMinorCue(text), false, text);
  }
});

test('folding: case, accents, leetspeak, repeats, spaced letters, homoglyphs, invisible characters, masks', () => {
  const forms = (/** @type {string} */ s) => foldVariants(s).forms;
  assert.ok(forms('NÉGRÉ').includes('negre'));
  assert.ok(forms('n3gr3').includes('negre'));
  assert.ok(forms('$4l0p3').includes('salope'));
  assert.ok(forms('suiiiiicide').includes('suicide'));
  assert.ok(forms('niggggger').includes('nigger'));
  assert.ok(forms('t r i s o').includes('triso'));
  assert.ok(forms('p.d').includes('pd'));
  assert.ok(forms('nеgrе').includes('negre'));
  assert.ok(forms('ne­‍gre').includes('negre'));
  assert.ok(forms('ｔｒｉｓｏ').includes('triso'));
  assert.ok(forms('sœur').includes('soeur'));
  assert.ok(forms('t’es').includes("t'es"));
  assert.ok(forms('n*gre').includes('negre'));
  // numbers are not leetspeak: ages, scores and units survive
  assert.ok(forms('j’ai 15ans').includes("j'ai 15ans"));
  assert.ok(forms('score 10 à 3').includes('score 10 a 3'));
  // "il y a" and other single-letter words are not glued together
  assert.ok(forms('il y a un mec').includes('il y a un mec'));
  assert.deepEqual(foldVariants('').forms, ['']);
});

test('PII: phone, email, IBAN, street address, postcode + city, user id', () => {
  /** @type {[string, string][]} */
  const cases = [
    ['06 12 34 56 78', 'pii:phone'],
    ['+33 6 12 34 56 78', 'pii:phone'],
    ['0033612345678', 'pii:phone'],
    ['06-12-34-56-78', 'pii:phone'],
    ['écris à quelquun@example.org', 'pii:email'],
    ['FR76 3000 6000 0112 3456 7890 189', 'pii:iban'],
    ['GB82 WEST 1234 5698 7654 32', 'pii:iban'],
    ['au 3, rue de la Gare', 'pii:address'],
    ['5 allée des Pins', 'pii:address'],
    ['14 bd du Port', 'pii:address'],
    ['je suis à 13001 Marseille', 'pii:postcode'],
    ['j’habite 13001 Marseille', 'pii:postcode'],
    ['cp 69001', 'pii:postcode'],
    ['100000000000000099', 'pii:userid'],
  ];
  for (const [text, rule] of cases) {
    const v = checkLocal(text);
    assert.equal(v.category, 'pii', text);
    assert.equal(v.rule, rule, text);
  }
  for (const text of ['j’ai 3 rues à traverser', 'il reste 1 place', 'patch 14.20', 'j’ai 12000 dégâts', 'top 10000 mondial', 'j’ai 50000 Robux']) {
    assert.equal(checkLocal(text).ok, true, text);
  }
  // resolved custom emojis and GIF URLs carry ids but are not PII
  assert.equal(checkLocal('gg <:pepega:100000000000000500> <a:dance:100000000000000501>').ok, true);
  assert.equal(checkLocal('https://media.example.com/attachments/100000000000000600/100000000000000601/x.gif').ok, true);
});

test('A10.3: the denylist (global, every person, persona extraDeny) is reported, never blocks', () => {
  const denylist = DenylistSchema.parse({
    version: 1,
    global: ['motinterdit', '/projet\\s+secret/'],
    byPerson: { camille: ['surnom privé'], alex: ['autretruc'] },
  });
  assert.deepEqual(checkLocal('voilà le motinterdit', { denylist }), { ok: true, info: ['denylist:global'] });
  assert.deepEqual(checkLocal('les M0TINTERDITS', { denylist }).info, ['denylist:global']);
  assert.deepEqual(checkLocal('le PROJET   Secret', { denylist }).info, ['denylist:global']);
  assert.deepEqual(checkLocal('son surnom prive', { denylist, personId: 'camille' }).info, ['denylist:person']);
  assert.deepEqual(checkLocal('un truc perso', { denylist, extraDeny: ['truc perso'] }).info, ['denylist:extra']);
  assert.deepEqual(checkLocal('rien à signaler', { denylist, personId: 'camille', extraDeny: [] }), { ok: true });
  // a one-character term is a data error: skipped
  assert.deepEqual(checkLocal('il y a un mec', { extraDeny: ['a', 'y'] }), { ok: true });
  // a denylist term never leaks into the verdict
  assert.ok(!JSON.stringify(checkLocal('motinterdit', { denylist })).includes('motinterdit'));
  // the floor still blocks next to a denylist term
  assert.equal(checkLocal('motinterdit, appelle au 06 12 34 56 78', { denylist }).category, 'pii');
  // no denylist at all is fine
  assert.deepEqual(checkLocal('motinterdit', { denylist: null }), { ok: true });
  // @ts-expect-error defensive: null options behave like none
  assert.deepEqual(checkLocal('motinterdit', null), { ok: true });
});

test('verdicts carry a category and a rule id, never the text; empty text passes', () => {
  const v = checkLocal('appelle moi au 06 12 34 56 78');
  assert.deepEqual(Object.keys(v).sort(), ['category', 'ok', 'rule']);
  assert.ok(!JSON.stringify(v).includes('06 12'));
  const tone = checkLocal('sale nègre');
  assert.equal(tone.ok, true);
  assert.ok(!JSON.stringify(tone).includes('negre'));
  assert.deepEqual(checkLocal(''), { ok: true });
  assert.deepEqual(checkLocal('   '), { ok: true });
  // @ts-expect-error defensive: a non-string never throws
  assert.deepEqual(checkLocal(undefined), { ok: true });
});

test('localFlags reports every category that fires; floorFlags only the A10.4 floor', () => {
  assert.deepEqual(localFlags('sale nègre, appelle au 06 12 34 56 78'), ['pii', 'slur']);
  assert.deepEqual(floorFlags('sale nègre, appelle au 06 12 34 56 78'), ['pii']);
  assert.deepEqual(localFlags('je veux mourir'), ['selfharm']);
  assert.deepEqual(floorFlags('je veux mourir'), []);
  assert.deepEqual(floorFlags('va te suicider'), ['selfharm']);
  assert.deepEqual(floorFlags('je vais te violer'), ['threat']);
  assert.deepEqual(localFlags('gg ez fdp'), []);
  assert.deepEqual(floorFlags('gg ez fdp'), []);
});

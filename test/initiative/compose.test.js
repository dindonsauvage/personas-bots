'use strict';
/**
 * WP17 wiring in compose() and the post pipeline, on the synthetic persona of test/persona (Camille, Alex, Sam, Léa;
 * fake ids; stub LLM, no network):
 * - an initiative claim's hint and ping reach the final cue; its only possible ping is the drawn one;
 * - GIF lines resolve against the persona's own bank (§11.4) through compose;
 * - the typo pass never adds a correction part beyond the claim's reserved parts.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { compose } = require('../../src/persona/composer');
const { finalize, runCandidate } = require('../../src/post/pipeline');
const { applyTypos } = require('../../src/post/typos');
const { makeRng } = require('../../src/core/rng');
const { makePersonStats } = require('../fixtures/synthetic');
const { loadPersona, liveScene, makeClaim, makePlan, makeLlm, composeDeps, IDS } = require('../persona/helpers');

/** @typedef {import('../../src/llm/types').ProviderChatRequest} ChatReq */

/** @type {Awaited<ReturnType<typeof loadPersona>>|null} */
let loaded = null;
async function setup() {
  loaded ??= await loadPersona();
  return loaded;
}
test.after(() => loaded?.persona.close());

/** @param {Parameters<typeof makeLlm>[0]} [llm] */
async function scene(llm = {}) {
  const { persona, people } = await setup();
  const { transcript } = liveScene(people);
  return { persona, people, transcript, ...makeLlm(llm) };
}

/** An opener claim: kind initiative, no anchor, plan `opener`. @param {Partial<import('../../src/types').Claim>} [o] */
const openerClaim = (o = {}) => makeClaim({
  id: 'c_init_1', kind: 'initiative', anchorId: null, cond: 'cold',
  plan: makePlan({ ctxType: 'opener', parts: 1, reasonText: "le salon est calme depuis 3 h ; tu lances un truc si t'en as envie" }),
  ...o,
});

test('compose (initiative): the hint and the ping go to the end of the final cue, before a regeneration cue', async () => {
  const s = await scene({ responder: () => ['@Alex on se fait une partie', '@Alex on se fait une partie', '@Alex on se fait une partie'] });
  const initiative = { cue: ' Piste si ça te dit : propose une partie. Tu peux interpeller @Alex.', pingUserId: IDS.alex, pingRate: 0.2, hook: /** @type {const} */ ('seed') };
  const res = await compose(openerClaim(), composeDeps(s, { initiative }));
  const req = /** @type {ChatReq} */ (s.stub.calls.find((c) => c.kind === 'chat')?.req);
  const last = req.messages[req.messages.length - 1].content;
  assert.match(last, /— à toi \(Camille\)\. le salon est calme depuis 3 h ; tu lances un truc si t'en as envie\. Longueur : court \(environ \d+ mots\), un seul message\. Piste si ça te dit : propose une partie\. Tu peux interpeller @Alex\.$/);
  assert.equal(res.kind, 'speak');
  if (res.kind !== 'speak') return;
  assert.deepEqual(res.parts[0].mentionIds, [IDS.alex], 'the drawn ping is allowed');
  assert.match(res.parts[0].text, new RegExp(`^<@${IDS.alex}> `));
});

test('compose (initiative): without a drawn ping nobody is pinged, not even a recent author of the channel', async () => {
  const s = await scene({ responder: () => ['@Alex on se fait une partie', '@Alex on se fait une partie', '@Alex on se fait une partie'] });
  const res = await compose(openerClaim(), composeDeps(s, { initiative: { cue: '', pingUserId: null, pingRate: 0.2, hook: null } }));
  assert.equal(res.kind, 'speak');
  if (res.kind !== 'speak') return;
  assert.deepEqual(res.parts[0].mentionIds, []);
  assert.ok(!res.parts[0].text.includes('<@'), 'the name stays plain');

  // the ping is to Léa: "@Alex" stays a plain name
  const t = await scene({ responder: () => ['@Alex on se fait une partie', '@Alex on se fait une partie', '@Alex on se fait une partie'] });
  const r2 = await compose(openerClaim(), composeDeps(t, { initiative: { cue: '', pingUserId: IDS.lea, pingRate: 0.2, hook: null } }));
  assert.equal(r2.kind, 'speak');
  if (r2.kind === 'speak') assert.deepEqual(r2.parts[0].mentionIds, []);

  // a reply claim keeps the usual rule (the anchor author may be pinged) and ignores any initiative material
  const u = await scene({ responder: () => ['@Alex grave', '@Alex grave', '@Alex grave'] });
  const r3 = await compose(makeClaim({ plan: makePlan({ parts: 1 }) }), composeDeps(u, { initiative: { cue: ' Piste : x.', pingUserId: null, pingRate: 0, hook: 'seed' } }));
  const req = /** @type {ChatReq} */ (u.stub.calls.find((c) => c.kind === 'chat')?.req);
  assert.ok(!req.messages[req.messages.length - 1].content.includes('Piste'), 'a reply never gets an opener hint');
  assert.equal(r3.kind, 'speak');
  if (r3.kind === 'speak') assert.deepEqual(r3.parts[0].mentionIds, [IDS.alex]);
});

test('§11.4 through compose: a [gif: d] line resolves to an alive GIF of the persona’s own bank, else is dropped', async () => {
  const { persona } = await setup();
  const bank = persona.gifs?.gifs ?? [];
  assert.ok(bank.length > 0, 'the fixture persona has a GIF bank');
  const alive = bank.find((g) => g.alive);
  assert.ok(alive);
  const word = alive.tokens.find((t) => t.length >= 3) ?? alive.tokens[0];
  const s = await scene({ responder: () => Array(3).fill(`ptdr\n[gif: ${word}]`) });
  const res = await compose(makeClaim({ plan: makePlan({ parts: 2, gifOk: true }) }), composeDeps(s));
  assert.equal(res.kind, 'speak');
  if (res.kind === 'speak') {
    const urls = res.parts.map((p) => p.text).filter((x) => /^https?:\/\//.test(x));
    assert.equal(urls.length, 1);
    assert.ok(bank.some((g) => g.url === urls[0] && g.alive), 'an alive URL of its own bank');
  }
  const t = await scene({ responder: () => Array(3).fill('ptdr\n[gif: zzqxw introuvable]') });
  const r2 = await compose(makeClaim({ plan: makePlan({ parts: 2, gifOk: true, laugh: true }) }), composeDeps(t));
  assert.equal(r2.kind, 'speak');
  if (r2.kind === 'speak') assert.ok(r2.parts.every((p) => !/^https?:/.test(p.text) && !p.text.includes('[gif')), 'no match: the line is dropped');
});

test('§14 step 13 typos: a *mot correction never pushes the message past the reserved parts (plan.parts + 1)', async () => {
  const stats = makePersonStats('camille');
  stats.rates.selfCorrection = 1; // fires every time
  /** @param {string[]} texts */
  const parts = (texts) => texts.map((text) => ({ text, mentionIds: [], replyTo: null, typingMs: 0, gapMs: 0 }));
  let corrected = 0;
  let skipped = 0;
  for (let i = 0; i < 200; i++) {
    const full = parts(['franchement', 'demain soir', 'pourquoi pas', 'carrément']);
    const out = applyTypos(full, stats, makeRng(`typo${i}`), { maxParts: 4 });
    assert.ok(out.length <= 4, 'never a 5th part');
    if (out === full) skipped++;
    const free = applyTypos(parts(['franchement']), stats, makeRng(`typo${i}`), { maxParts: 2 });
    assert.ok(free.length <= 2);
    if (free.length === 2) corrected++;
  }
  assert.ok(corrected > 50 && skipped > 50, `half the draws ask for a correction (${corrected} corrected, ${skipped} skipped at the cap)`);

  // in the pipeline: a 2-part winner of a plan of 1 part (shape tolerates +1) never gets a 3rd, correction, part
  /** @type {import('../../src/post/pipeline').PostContext} */
  const ctx = {
    stats, plan: makePlan({ ctxType: 'statement', parts: 1, bucket: 'S' }), rng: makeRng('pipe'), firstName: 'Camille',
    checkLocal: () => ({ ok: true }), moderate: null, typosEnabled: true,
  };
  let typos = 0;
  for (let i = 0; i < 40; i++) {
    const c = { ...ctx, rng: makeRng(`pipe${i}`) };
    const cand = runCandidate('franchement pourquoi pas\ncarrément demain', c);
    const f = await finalize({ ...cand, lines: ['franchement pourquoi pas', 'carrément demain'] }, c);
    assert.ok(f.ok);
    if (!f.ok) continue;
    assert.ok(f.parts.length <= 2, 'plan.parts + 1');
    if (f.parts.map((p) => p.text).join(' ') !== 'franchement pourquoi pas carrément demain') typos++;
  }
  assert.ok(typos > 5, `uncorrected typos still happen (${typos}/40)`);
});

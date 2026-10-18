'use strict';
/**
 * G14 (live test 2026-10-18): a GIF / emote asked of a bot draws that form in its plan (persona/planner.js `ask`), and
 * a reply that promises a GIF sends one of the person's favourites after it (persona/composer.js keepGifPromise,
 * persona/gifPromise.js). SYNTHETIC persona "exemple" (test/fixtures/persona), stub LLM, no network.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { samplePlan } = require('../../src/persona/planner');
const { compose } = require('../../src/persona/composer');
const { promisesGif } = require('../../src/persona/gifPromise');
const { makeRng } = require('../../src/core/rng');
const { makePersonStats } = require('../fixtures/synthetic');
const { loadPersona, liveScene, makeClaim, makePlan, makeLlm, composeDeps } = require('./helpers');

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
  const l = makeLlm(llm);
  return { persona, people, transcript, ...l };
}

const GIF_URL = /^https:\/\/tenor\.com\/view\//;

test('G14 planner: ask gif → the GIF form (no emote alone, no question), ask kept; canGif false → the rate draw; no ask → unchanged', () => {
  const stats = makePersonStats('camille');
  /** @type {any} */ (stats).replyForms = { emoteOnly: 0.2, gif: 0, question: 0.5, byCtx: {} };
  for (let i = 0; i < 20; i++) {
    const seed = `g14-plan-${i}`;
    const base = samplePlan(stats, { ctxType: 'group_q' }, makeRng(seed));
    const gif = samplePlan(stats, { ctxType: 'group_q', ask: 'gif' }, makeRng(seed));
    assert.equal(gif.gifOk, true);
    assert.equal(gif.ask, 'gif');
    assert.equal(/** @type {any} */ (gif).emoteOnly, false);
    assert.notEqual(gif.question, true);
    // an emote alone drawn by the base plan is XS; otherwise the other draws do not move
    if (/** @type {any} */ (base).emoteOnly !== true) assert.equal(gif.bucket, base.bucket, 'the other draws do not move');
    const none = samplePlan(stats, { ctxType: 'group_q', ask: 'gif', canGif: false }, makeRng(seed));
    assert.equal(none.gifOk, false, 'the bank cannot send one: the rate draw (0 here)');
    const emote = samplePlan(stats, { ctxType: 'group_q', ask: 'emote' }, makeRng(seed));
    assert.equal(/** @type {any} */ (emote).emoteOnly, true);
    assert.equal(emote.parts, 1);
    assert.equal(base.ask, undefined);
    assert.deepEqual(samplePlan(stats, { ctxType: 'group_q', ask: null }, makeRng(seed)), base);
  }
});

test('G14 promisesGif: a first-person promise (asked) or a promise naming the GIF', () => {
  assert.equal(promisesGif("tkt j'en ai un de ouf", true), true);
  assert.equal(promisesGif('attends je cherche', true), true);
  assert.equal(promisesGif('je vous envoie ça', true), true);
  assert.equal(promisesGif("j'ai pas de gif", true), false);
  assert.equal(promisesGif('mdr non', true), false);
  assert.equal(promisesGif("tkt j'en ai un de ouf", false), false, 'not asked: the reply must name the GIF');
  assert.equal(promisesGif("attends j'ai le gif parfait", false), true);
  assert.equal(promisesGif('le gif de hier était nul', false), false);
});

test('G14 composer: asked for a GIF, a reply that promises one in words gets one of the favourites after it', async () => {
  const s = await scene({ responder: () => ["tkt j'en ai un de ouf", "tkt j'en ai un de ouf", "tkt j'en ai un de ouf"] });
  const claim = makeClaim({ plan: makePlan({ ctxType: 'group_q', bucket: 'S', parts: 1, ask: 'gif', gifOk: true, reasonText: 'Alex demande au groupe' }) });
  const res = await compose(claim, composeDeps(s));
  assert.equal(res.kind, 'speak');
  if (res.kind !== 'speak') return;
  assert.ok(res.parts.length >= 2, 'the words, then the GIF');
  assert.match(/** @type {string} */ (res.parts.at(-1)?.text), GIF_URL);
  assert.ok(res.parts.slice(0, -1).every((p) => !GIF_URL.test(p.text)));
  assert.equal(/** @type {any} */ (res).meta.gifPromise, true);
  // the favourite is one of the bank's alive GIFs
  const alive = (s.persona.gifs?.gifs ?? []).filter((g) => g.alive).map((g) => g.url);
  assert.ok(alive.includes(/** @type {string} */ (res.parts.at(-1)?.text)));
});

test('G14 composer: no promise, or a GIF already sent, or not asked and no GIF named → the reply goes as it is', async () => {
  const plain = await scene({ responder: () => ['mdr non', 'mdr non', 'mdr non'] });
  const asked = makeClaim({ plan: makePlan({ ctxType: 'group_q', bucket: 'XS', parts: 1, ask: 'gif', gifOk: true, reasonText: 'Alex demande au groupe' }) });
  const r1 = await compose(asked, composeDeps(plain));
  if (r1.kind === 'speak') {
    assert.ok(r1.parts.every((p) => !GIF_URL.test(p.text)));
    assert.notEqual(/** @type {any} */ (r1).meta.gifPromise, true);
  }
  const notAsked = await scene({ responder: () => ["tkt j'en ai un de ouf", "tkt j'en ai un de ouf", "tkt j'en ai un de ouf"] });
  const r2 = await compose(makeClaim(), composeDeps(notAsked));
  if (r2.kind === 'speak') assert.ok(r2.parts.every((p) => !GIF_URL.test(p.text)), 'not asked: a vague promise sends nothing');
});

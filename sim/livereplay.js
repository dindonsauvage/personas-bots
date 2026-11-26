'use strict';
/**
 * G14 review: replay of a scripted human session (sim/sessions/*.json, a SYNTHETIC paraphrase of a live test: same
 * timings, topic changes, pings, requests — invented words) on the real Director (VirtualClock, stub composer, stub
 * LLM), and the conversation metrics of the live failures: replies sent on a topic the humans had left, bot↔bot replies
 * on a left topic, pings answered on the ping or moved onto a bot's message, GIF requests, the twin's own bot (answers,
 * late answers), the hourly caps (first refusal, longest silence, pings left unanswered) and the compositions spent.
 * Counts and ids only; nothing is written.
 *
 * Session file: { "world": {scenario world}, "human": "<fixture person>", "tailSec": n,
 *   "messages": [{ "at": seconds, "text", "topic": label|null (null: trivial, no topic), "ping": personaId,
 *                  "replyToLastBot": bool, "ask": "gif" }],
 *   "extend": { "untilSec", "everySec", "pingEvery", "topicEvery", "words": [[…], …] } (optional generated tail) }
 */
const F = require('./fixtures');
const { makeWorld } = require('./scenario');
const { snowflakeAt } = require('./transport');

const ALL_STATES = /** @type {const} */ (['planned', 'composing', 'typing', 'sending', 'sent', 'cancelled', 'failed']);
const MIN = 60_000;
/** G16: a GIF / emote request stays open this long (core/director.js ASK_OPEN_MS). */
const ASK_OPEN_MS = 3 * MIN;

/**
 * The session's messages, the generated tail included.
 * @param {Record<string, any>} session
 * @returns {Record<string, any>[]}
 */
function messagesOf(session) {
  const out = [...session.messages];
  const x = session.extend;
  if (!x) return out;
  const bots = Object.keys(F.PERSONAS);
  let i = 0;
  for (let at = (out.at(-1)?.at ?? 0) + x.everySec; at <= x.untilSec; at += x.everySec, i++) {
    const k = Math.floor(i / x.topicEvery);
    const words = x.words[k % x.words.length];
    const ping = i % x.pingEvery === x.pingEvery - 1 ? bots[Math.floor(i / x.pingEvery) % bots.length] : null;
    const label = ping ? `@${F.makePeopleFile().persons.find((p) => p.personaId === ping)?.firstName} (bot) ` : '';
    out.push({ at, text: `${label}${words[i % words.length]} ${words[(i + 1) % words.length]} ${ping ? 'tu en penses quoi ?' : 'ce weekend'}`, topic: `x${k}`, ping });
  }
  return out;
}

/**
 * @param {Record<string, any>} session
 * @param {{ seed?: string, world?: Record<string, any> }} [o]  world: deep-merged over the session's world
 */
async function runSession(session, o = {}) {
  const scn = { id: 'live-replay', seed: o.seed ?? 'live-replay', world: F.deepMerge(session.world ?? {}, o.world ?? {}) };
  const world = await makeWorld(scn);
  const { engine } = world;
  const d = engine.director;
  const t0 = engine.clock.now();
  const who = session.human ?? 'camille';
  const userId = F.U[/** @type {keyof typeof F.U} */ (who)];
  const CH = F.CHANNELS.CH.id;
  /** @type {Map<string, { id: string, ts: number, topic: string|null, ping: string|null, to: string|null, ask: string|null }>} */
  const humans = new Map();
  let n = 0;
  try {
    for (const m of messagesOf(session)) {
      const at = t0 + m.at * 1000;
      if (at > engine.clock.now()) await engine.driver.advanceBy(at - engine.clock.now());
      const now = engine.clock.now();
      const lastBot = m.replyToLastBot ? engine.transport.sent.at(-1) ?? null : null;
      const pingId = m.ping ? F.PERSONAS[/** @type {keyof typeof F.PERSONAS} */ (m.ping)][1] : null;
      /** @type {import('../src/types').Turn} */
      const turn = {
        id: snowflakeAt(now, 3_000_000 + ++n), channelId: CH, parentId: null, guildId: F.GUILD, seq: 0, ts: now, editedTs: null,
        deleted: false, author: { id: userId, kind: 'human', personId: who, personaId: null }, textRaw: m.text, text: m.text,
        replyTo: lastBot ? { id: lastBot.id, authorId: F.PERSONAS[/** @type {keyof typeof F.PERSONAS} */ (lastBot.personaId)][1], excerpt: '' } : null,
        mentions: { userIds: pingId ? [pingId] : [], roleIds: [], everyone: false }, media: [], reactions: [], isCommand: false, nonce: null,
      };
      humans.set(turn.id, { id: turn.id, ts: now, topic: m.topic ?? null, ping: m.ping ?? null, to: lastBot?.personaId ?? null, ask: m.ask ?? null });
      await d.onEvent({ type: 'message', turn });
    }
    await engine.driver.advanceBy((session.tailSec ?? 180) * 1000);
    return metricsOf(engine, world.calls, humans, t0);
  } finally {
    await engine.close();
  }
}

/**
 * @param {any} engine @param {{ claimId: string }[]} calls
 * @param {Map<string, { id: string, ts: number, topic: string|null, ping: string|null, to: string|null, ask: string|null }>} humans
 * @param {number} t0
 */
function metricsOf(engine, calls, humans, t0) {
  const { store, transport } = engine;
  /** @type {any[]} */
  const claims = store.claims.byState(ALL_STATES);
  const sent = /** @type {any[]} */ (transport.sent);
  /** @type {any[]} */
  const ticks = store.db.all("SELECT json FROM traces WHERE kind = 'tick' ORDER BY ts, id").map((/** @type {any} */ r) => JSON.parse(String(r.json)));
  const hs = [...humans.values()].sort((a, b) => a.ts - b.ts);
  /** the topic of the humans' latest message with one, strictly before ts @param {number} ts */
  const topicAt = (ts) => {
    let t = null;
    for (const h of hs) if (h.ts < ts && h.topic) t = h.topic;
    return t;
  };
  const firstSend = new Map();
  const sentById = new Map(sent.map((s) => [s.id, s]));
  for (const s of sent) {
    const id = String(s.nonce ?? '').split('.')[0];
    if (!firstSend.has(id) || firstSend.get(id) > s.ts) firstSend.set(id, s.ts);
  }
  const replies = claims.filter((c) => c.sentIds.length > 0);
  let stale = 0;
  let staleBot = 0;
  let staleExempt = 0;
  /** @type {string[]} */
  const staleCases = [];
  const sec = (/** @type {number} */ ts) => Math.round((ts - t0) / 1000);
  for (const c of replies) {
    const ts = firstSend.get(c.id);
    if (ts === undefined || !c.anchorId) continue;
    const now = topicAt(ts);
    const h = humans.get(c.anchorId);
    if (h) {
      if (h.topic && now && h.topic !== now) {
        // an addressed bot answers THAT message (a ping, or a reply to its own message): by design (rule 3b); G16: so
        // does a reply in the form a request asked for (a GIF sent within the request's open window, rule 3c)
        if (h.ping === c.personaId || h.to === c.personaId || (h.ask && c.plan?.ask === h.ask && ts - h.ts <= ASK_OPEN_MS)) staleExempt++;
        else {
          stale++;
          staleCases.push(`${c.personaId} ${c.cond} ancre ${sec(h.ts)}s/${h.topic} envoi ${sec(ts)}s/${now}`);
        }
      }
    } else {
      const b = sentById.get(c.anchorId);
      if (b && topicAt(b.ts) !== now) {
        staleBot++;
        staleCases.push(`${c.personaId} ${c.cond} ancre bot ${sec(b.ts)}s/${topicAt(b.ts)} envoi ${sec(ts)}s/${now}`);
      }
    }
  }
  const pings = hs.filter((h) => h.ping).map((h) => {
    const mine = claims.filter((c) => c.personaId === h.ping);
    const tick = [...ticks].reverse().find((t) => Array.isArray(t.burst) && t.burst.includes(h.id));
    const atTick = mine.filter((c) => (tick?.claims ?? []).includes(c.id));
    return {
      at: Math.round((h.ts - t0) / 1000), persona: h.ping,
      // G15: a reply moved onto the human's repeat of the same question answers it too (plan.answerQ: its first ask)
      answered: mine.some((c) => (c.anchorId === h.id || c.plan?.answerQ === h.id) && c.sentIds.length > 0),
      movedToBot: atTick.some((c) => c.anchorId !== h.id && !humans.has(c.anchorId)),
      lateMs: tick?.cands?.[String(h.ping)]?.lateMs ?? null,
    };
  });
  const asks = hs.filter((h) => h.ask);
  const askClaims = claims.filter((c) => asks.some((a) => a.id === c.anchorId));
  const capTicks = ticks.filter((t) => Object.values(t.cands ?? {}).some((c) => /** @type {any} */ (c).gate === 'caps'));
  const channelCapTicks = ticks.filter((t) => Object.values(t.cands ?? {}).filter((c) => /** @type {any} */ (c).gate === 'caps').length >= 2);
  // longest stretch without any bot message while the humans talk (from the first to the last human message)
  const times = [...sent.map((s) => s.ts), hs.at(-1)?.ts ?? t0].filter((ts) => ts >= (hs[0]?.ts ?? t0)).sort((a, b) => a - b);
  let silence = 0;
  let prev = hs[0]?.ts ?? t0;
  for (const ts of times) {
    silence = Math.max(silence, ts - prev);
    prev = ts;
  }
  const sentClaims = new Set(replies.map((c) => c.id));
  /** @type {Record<string, number>} compositions not sent, by the end reason of their claim */
  const wastedBy = {};
  const byId = new Map(claims.map((c) => [c.id, c]));
  for (const k of calls.filter((x) => !sentClaims.has(x.claimId))) {
    const r = String(byId.get(k.claimId)?.reason ?? byId.get(k.claimId)?.state ?? '?').split(':')[0];
    wastedBy[r] = (wastedBy[r] ?? 0) + 1;
  }
  /** @type {Record<string, number>} */
  const ends = {};
  for (const c of claims) {
    const k = `${c.state}${c.reason ? `:${String(c.reason).split(':')[0]}` : ''}`;
    ends[k] = (ends[k] ?? 0) + 1;
  }
  return {
    ends,
    replies: replies.length,
    messages: sent.length,
    stale,
    staleExempt,
    staleBot,
    staleCases,
    pings,
    pingsAnswered: pings.filter((p) => p.answered).length,
    pingsMovedToBot: pings.filter((p) => p.movedToBot).length,
    gifAsked: askClaims.length,
    gifPlanned: askClaims.filter((c) => c.plan?.gifOk === true).length,
    twinBotReplies: replies.filter((c) => c.personaId === 'exemple').length,
    twinAnswered: claims.filter((c) => c.reason === 'twin-answered').length,
    lateScheduled: ticks.filter((t) => Object.values(t.cands ?? {}).some((c) => /** @type {any} */ (c).lateMs)).length,
    lateClaims: claims.filter((c) => c.kind === 'late').length,
    firstCapsMin: capTicks.length ? +((capTicks[0].ts - t0) / MIN).toFixed(1) : null,
    firstChannelCapMin: channelCapTicks.length ? +((channelCapTicks[0].ts - t0) / MIN).toFixed(1) : null,
    longestSilenceMin: +(silence / MIN).toFixed(1),
    compositions: calls.length,
    wastedCompositions: calls.filter((c) => !sentClaims.has(c.claimId)).length,
    wastedBy,
  };
}

module.exports = { runSession, messagesOf, metricsOf };

'use strict';
/**
 * G14 (live test 2026-10-18: asked for GIFs, a bot answered in words that it had a great one, and never sent it): a
 * reply that PROMISES a GIF the persona can send. The composer then sends one of the person's favourite GIFs after it
 * (persona/composer.js keepGifPromise), through the whole post pipeline (floor, moderation, GIF repeat rules).
 *
 * - The claim answers a request for a GIF (plan.ask 'gif', the Director's askFor): a promise is a first-person "I have
 *   one / wait / I'm sending it" (« j'en ai un », « attends », « je t'envoie », « tiens », « tkt », …).
 * - Otherwise the reply must name the GIF itself (« attends j'ai le gif parfait »).
 * Folded text (lower case, no accents); nothing is logged.
 */
const { foldText } = require('../core/normalize');

const GIF_WORD_RE = /(?<![\p{L}\p{N}])gifs?(?![\p{L}\p{N}])/u;
/** A first-person promise of something about to be sent (folded). */
const PROMISE_RE = new RegExp([
  "j'?en ai (?:un|une|des|plein|trop|un paquet)",
  "j'?ai (?:le|un|une|des|ce|cette|celui|un truc|exactement)",
  'attends?', 'att', 'atta', 'bouge pas', 'deux sec', '2 sec', '2s', 'une sec', '1 sec',
  "je (?:te |vous |t'|l'|les |en )*(?:envoie|balance|mets|poste|cherche|trouve|sors|file)",
  "j'?(?:envoie|balance|cherche|arrive)", 'tiens', 'regarde[sz]?', 'en voila', 'voila', 'tkt', 'ca arrive', 'il arrive',
].map((p) => `(?<![\\p{L}\\p{N}])${p}(?![\\p{L}\\p{N}])`).join('|'), 'u');

/**
 * Whether a reply's text promises a GIF (see the module comment).
 * @param {string} text  the reply's messages, joined
 * @param {boolean} asked  the claim answers a request for a GIF (plan.ask === 'gif')
 * @returns {boolean}
 */
function promisesGif(text, asked) {
  const f = foldText(String(text ?? ''));
  if (!PROMISE_RE.test(f)) return false;
  return asked || GIF_WORD_RE.test(f);
}

module.exports = { promisesGif, PROMISE_RE, GIF_WORD_RE };

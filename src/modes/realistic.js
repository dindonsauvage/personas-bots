'use strict';
/**
 * The `realistic` mode (SPEC §18, C17): the identity. It adds no prompt section, no cue, and changes no hazard,
 * plan, timing, retrieval or post-processing: every hook falls back to the engine's defaults.
 */

/** @type {import('../types').Mode} */
const realistic = Object.freeze({ id: 'realistic' });

module.exports = realistic;

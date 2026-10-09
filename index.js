'use strict';
// Entry point: `node . [profile] [--check-config]` (profile → data/config-<profile>.json).
require('./src/main')
  .main(process.argv.slice(2))
  .catch((/** @type {unknown} */ err) => {
    console.error(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
    process.exitCode = 1;
  });

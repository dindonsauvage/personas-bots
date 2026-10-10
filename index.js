'use strict';
// Entry point: `node . [profile] [--check-config] [--dry-run] [--sim]` or `node . --dry-boot [--dry-run]`
// (profile → data/config-<profile>.json; --dry-boot runs on test/fixtures/data, or on PB_DATA_DIR when it is set).
require('./src/main')
  .main(process.argv.slice(2))
  .catch((/** @type {unknown} */ err) => {
    console.error(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
    process.exitCode = 1;
  });

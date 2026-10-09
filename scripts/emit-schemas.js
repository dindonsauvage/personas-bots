#!/usr/bin/env node
'use strict';
/**
 * `npm run schemas`: writes the zod schemas of src/data/schemas.js as JSON Schema (draft 2020-12)
 * into docs/schemas/<name>.schema.json. Config schemas are emitted in "input" mode (fields with
 * defaults are optional); data schemas in "output" mode. Refinements (cross-field checks) are code-only.
 */
const fs = require('node:fs');
const path = require('node:path');
const { z, EMITTED } = require('../src/data/schemas');

/**
 * @param {string} outDir
 * @returns {string[]} written file names
 */
function emitSchemas(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  /** @type {string[]} */
  const written = [];
  for (const [name, { schema, io }] of Object.entries(EMITTED)) {
    const json = z.toJSONSchema(schema, { io, target: 'draft-2020-12', unrepresentable: 'any' });
    const file = `${name}.schema.json`;
    fs.writeFileSync(path.join(outDir, file), JSON.stringify(json, null, 2) + '\n');
    written.push(file);
  }
  return written;
}

if (require.main === module) {
  const outDir = path.resolve(process.argv[2] ?? path.join(__dirname, '..', 'docs', 'schemas'));
  const written = emitSchemas(outDir);
  console.log(`${written.length} schémas écrits dans ${path.relative(process.cwd(), outDir) || '.'}`);
}

module.exports = { emitSchemas };

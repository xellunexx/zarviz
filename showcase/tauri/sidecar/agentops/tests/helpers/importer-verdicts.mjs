// What the Jarvis importer says about policy files. Used by tests\Test-AgentOps-Adoption.ps1 -JarvisImporter <path>.
//
//   node importer-verdicts.mjs <path to agentpolicy.mjs> <policy.json> [<policy.json> ...]
//
// Read-only: the importer's exported function parseAgentOpsRegistry validates an object in memory
// (checkExecutableExists: false). Nothing is imported into Jarvis, saved, approved or launched.
// Output: one line "RESULT <json>", keyed by each file's name without ".json":
//   { ok, error, accepted: [agent ids], invalid: { <agent id>: [the importer's reasons] } }
import fs from 'node:fs';
import nodePath from 'node:path';
import { pathToFileURL } from 'node:url';

const [, , modulePath, ...files] = process.argv;
if (!modulePath || files.length === 0) {
  console.error('usage: node importer-verdicts.mjs <path to agentpolicy.mjs> <policy.json> [...]');
  process.exit(2);
}
const importer = await import(pathToFileURL(nodePath.resolve(modulePath)).href);
if (typeof importer.parseAgentOpsRegistry !== 'function') {
  console.error(`${modulePath} does not export parseAgentOpsRegistry`);
  process.exit(3);
}
const out = {};
for (const file of files) {
  const key = nodePath.basename(file, '.json');
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    out[key] = { ok: false, error: `not readable JSON: ${e.message}`, accepted: [], invalid: {} };
    continue;
  }
  const r = importer.parseAgentOpsRegistry(raw, { sourcePath: null });
  out[key] = r.ok
    ? { ok: true, error: null, accepted: r.candidates.map((c) => c.id), invalid: Object.fromEntries(r.invalid.map((i) => [i.id, i.errors])) }
    : { ok: false, error: String(r.error), accepted: [], invalid: {} };
}
console.log('RESULT ' + JSON.stringify(out));

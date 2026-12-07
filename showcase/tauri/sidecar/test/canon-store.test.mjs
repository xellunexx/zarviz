// AC3 Canon Store & Unclipped Rendering Tests (T-CAN1..2):
// - writeCanonEntries / upsertCanonEntry write Data/canon.json and call syncCanonEntriesToIndex
// - ensureBuiltinCanon seeds canon:agentops-v4-delegation-policy with all real paths & never overwrites operator edits
// - knowledge.mjs renders matched canon entries FIRST and UNCLIPPED (before Memories/Skills/Routines)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');
const modUrl = (name) => pathToFileURL(path.join(sidecarDir, name)).href;

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-canon-store-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
delete process.env.JARVIS_DATA_DIR;
delete process.env.JARVIS_SKILLS_DIR;
process.on('exit', () => { try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {} });

const memunify = await import(modUrl('memunify.mjs'));
const knowledge = await import(modUrl('knowledge.mjs'));
const ctxtrigger = await import(modUrl('ctxtrigger.mjs'));

// T-CAN1: writeCanonEntries, upsertCanonEntry, and ensureBuiltinCanon write Data/canon.json + sync to knowledge-index.json
// and NEVER overwrite an operator-edited canon entry.
function testTCAN1RealCanonStoreAndNoOverwrite() {
  assert.equal(typeof memunify.writeCanonEntries, 'function', 'T-CAN1: memunify exports writeCanonEntries');
  assert.equal(typeof memunify.upsertCanonEntry, 'function', 'T-CAN1: memunify exports upsertCanonEntry');
  assert.equal(typeof memunify.ensureBuiltinCanon, 'function', 'T-CAN1: memunify exports ensureBuiltinCanon');

  const canonFile = path.join(tmpHome, 'Jarvis', 'Data', 'canon.json');
  const indexFile = path.join(tmpHome, 'Jarvis', 'Data', 'knowledge-index.json');

  // Seed built-in canon
  const seeded = memunify.ensureBuiltinCanon({ canonFile, indexFile });
  assert.ok(fs.existsSync(canonFile), 'T-CAN1: Data/canon.json created on disk');
  assert.ok(fs.existsSync(indexFile), 'T-CAN1: knowledge-index.json synced by syncCanonEntriesToIndex');

  const diskCanon = JSON.parse(fs.readFileSync(canonFile, 'utf8'));
  const pol = diskCanon.entries.find((e) => e.id === 'agentops-v4-delegation-policy');
  assert.ok(pol, 'T-CAN1: canon.json contains agentops-v4-delegation-policy');
  assert.equal(pol.templateSha256, '70F06F88D508', 'T-CAN1: templateSha256 matches canon 70F06F88D508');
  assert.ok(Array.isArray(pol.paths) && pol.paths.some((p) => p.includes('DELEGATION-BRIEF-v4.template.md')), 'T-CAN1: includes real template path');
  assert.ok(pol.paths.some((p) => p.includes('check-brief-v4.ps1')), 'T-CAN1: includes real checker path');
  assert.ok(pol.paths.some((p) => p.includes('LANE-RULES-v2.md')), 'T-CAN1: includes real LANE-RULES-v2 path');
  assert.ok(pol.paths.some((p) => p.includes('lane-init.ps1')) && pol.paths.some((p) => p.includes('lane-verify.ps1')), 'T-CAN1: includes lane scripts');
  assert.ok(pol.paths.some((p) => p.includes('AGENTOPS-V4-GUIDEv4.1.md')) && pol.paths.some((p) => p.includes('install-agentops-v4.1.ps1')), 'T-CAN1: includes guide and installer paths');
  // A built-in canon entry is LAW text that agents are told to read: every path it names must exist on this machine,
  // so a moved or deleted file (e.g. a retired checkout) fails here instead of sending agents to a missing file.
  for (const e of memunify.BUILTIN_CANON_ENTRIES) for (const p of e.paths ?? []) assert.ok(fs.existsSync(p), `T-CAN1: built-in canon ${e.id} names a missing path: ${p}`);

  const idx = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  const idxPol = idx.entries['canon:agentops-v4-delegation-policy'];
  assert.ok(idxPol, 'T-CAN1: canon:agentops-v4-delegation-policy synced into knowledge-index.json');
  assert.ok(Array.isArray(idxPol.paths) && idxPol.paths.length >= 9, 'T-CAN1: buildCanonIndexEntry preserves paths[]');
  assert.ok(Array.isArray(idxPol.intents) && idxPol.intents.includes('delegation_prompt'), 'T-CAN1: buildCanonIndexEntry preserves intents[]');
  assert.ok(typeof idxPol.checkCommand === 'string' && idxPol.checkCommand.includes('check-brief-v4.ps1'), 'T-CAN1: preserves checkCommand');

  // Operator edits the canon entry -> ensureBuiltinCanon MUST NEVER overwrite operator edits in canon.json, knowledge-index.json, or returned entries!
  const customText = 'OPERATOR CUSTOM CANON POLICY: do not clobber me on startup.';
  memunify.upsertCanonEntry({ ...pol, text: customText }, { canonFile, indexFile });
  const res2 = memunify.ensureBuiltinCanon({ canonFile, indexFile });
  const afterSeed = JSON.parse(fs.readFileSync(canonFile, 'utf8'));
  const afterPol = afterSeed.entries.find((e) => e.id === 'agentops-v4-delegation-policy');
  assert.equal(afterPol.text, customText, 'T-CAN1: ensureBuiltinCanon NEVER overwrites an operator-edited canon entry');
  const afterIdx = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  assert.equal(afterIdx.entries['canon:agentops-v4-delegation-policy']?.text, customText, 'T-CAN1(R8): ensureBuiltinCanon NEVER overwrites operator-edited canon entry in knowledge-index.json');
  const returnedPol = res2.entries.find((e) => e.id === 'agentops-v4-delegation-policy');
  assert.equal(returnedPol?.text, customText, 'T-CAN1(R8): ensureBuiltinCanon returned entries preserve operator edit');
  assert.ok(seeded.added >= 1, 'T-CAN1: first ensureBuiltinCanon reported added entries');
  console.log('T-CAN1 pass: canon.json writer + syncCanonEntriesToIndex wired; operator edits preserved');
}

// T-CAN2: Matched canon:agentops-v4-delegation-policy renders FIRST (before Memories/Skills/Routines) and UNCLIPPED.
function testTCAN2CanonRendersFirstAndUnclipped() {
  const canonFile = path.join(tmpHome, 'Jarvis', 'Data', 'canon2.json');
  const indexFile = path.join(tmpHome, 'Jarvis', 'Data', 'idx2.json');
  memunify.ensureBuiltinCanon({ canonFile, indexFile });
  const idx = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  const polText = idx.entries['canon:agentops-v4-delegation-policy'].text;
  assert.ok(polText.length > 200, 'T-CAN2 setup: canon policy text is >200 chars (would be clipped by 110-char card clip)');

  const out = knowledge.assembleKnowledge({
    text: 'Give me a prompt for cloud code to run the memory tests',
    registry: { ...idx.subjects, ...ctxtrigger.DEFAULT_SUBJECT_ALIASES },
    entries: {
      ...idx.entries,
      'fact:f_c1': { kind: 'fact', id: 'f_c1', keywords: ['delegation-common'], context: 'Common rule' },
      'skill:design-brief-for-agent': { kind: 'skill', id: 'design-brief-for-agent', keywords: ['design-brief-for-agent'], paths: ['Skills'], project: 'AgentOps', howToSummary: 'Brief design' },
    },
    facts: [{ id: 'f_c1', text: 'Always verify tests before done.' }],
    skills: [{ slug: 'design-brief-for-agent', name: 'design-brief-for-agent', description: 'Brief design' }],
    jobs: [],
    intents: ctxtrigger.DEFAULT_INTENTS,
    uncapped: true,
    baseFacts: [],
  });

  const canonPos = out.text.indexOf('Canon policy (LAW');
  const memPos = out.text.indexOf('Memories (keyword-linked');
  const skillPos = out.text.indexOf('Skill cards (');
  assert.ok(canonPos >= 0, 'T-CAN2: Canon policy header rendered in triangle');
  assert.ok(memPos > canonPos, 'T-CAN2: Canon policy renders BEFORE Memories');
  if (skillPos >= 0) assert.ok(skillPos > canonPos, 'T-CAN2: Canon policy renders BEFORE Skill cards');
  assert.ok(out.text.includes('DELEGATION-BRIEF-v4.template.md'), 'T-CAN2: template path unclipped');
  assert.ok(out.text.includes('check-brief-v4.ps1'), 'T-CAN2: checker path unclipped');
  assert.ok(out.text.includes('install-agentops-v4.1.ps1'), 'T-CAN2: tail of policy text is NOT clipped');
  console.log('T-CAN2 pass: canon:agentops-v4-delegation-policy renders first and unclipped');
}

testTCAN1RealCanonStoreAndNoOverwrite();
testTCAN2CanonRendersFirstAndUnclipped();
console.log('canon-store AC3 tests: passed');

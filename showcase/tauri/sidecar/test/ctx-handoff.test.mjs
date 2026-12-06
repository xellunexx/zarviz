// S12 Cross-Model Handoff Packet, Stale-Brief Alert, Codemap Staleness Guard & Canon-05 Telemetry Tests:
// T17: Start work on Claude with 2 pinned rules, 2 open commitments, 2 working-set items, 1 active lane;
//      switch to Devin and Gemini/Local -> handoff packet built from canon carries identical rules, open items,
//      commitments, and active lane state sized to each model's packetMax with zero lost context;
//      detectStaleBriefs flags changed brief deps and never flags quiet lanes.
// T23: Record codemap tied to git commit A, make commit B on tracked repo, invoke projectMap.lookup() and
//      lanes codemap guard -> visibly labels codemap "STALE (A vs HEAD B)" and syncs codemap pointer to canon index.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');
const modUrl = (name) => pathToFileURL(path.join(sidecarDir, name)).href;

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-s12-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
delete process.env.JARVIS_DATA_DIR;
delete process.env.JARVIS_SKILLS_DIR;

const store = await import(modUrl('store.mjs'));
const workingset = await import(modUrl('workingset.mjs'));
const knowledge = await import(modUrl('knowledge.mjs'));
const ctxlayers = await import(modUrl('ctxlayers.mjs'));
const rolling = await import(modUrl('rolling.mjs'));
const projectmap = await import(modUrl('projectmap.mjs'));
const lanesMod = await import(modUrl('lanes.mjs'));
const handoff = await import(modUrl('handoff.mjs'));

const INDEX_FILE = path.join(store.DIR, 'knowledge-index.json');

// T17: Cross-model handoff packet reads from canon and transfers identical state across Claude -> Devin -> Gemini/Local.
async function testT17CrossModelHandoffAndStaleBriefAlert() {
  // 1. Profile sizing checks (MI01).
  const pClaude = handoff.profileFor({ provider: 'anthropic', model: 'claude-opus-4-6', contextWindow: 200_000 });
  const pDevin = handoff.profileFor({ provider: 'devin', model: 'swe-2-1-max', contextWindow: 262_000 });
  const pGemini = handoff.profileFor({ provider: 'agy', model: 'gemini-4-neon-xhigh' });
  const pLocal = handoff.profileFor({ provider: 'local', model: 'qwen-32k', contextWindow: 32_768 });

  assert.equal(pClaude.family, 'claude');
  assert.equal(pClaude.packetMax, 12_000);
  assert.equal(pDevin.family, 'devin');
  assert.equal(pDevin.packetMax, 12_000);
  assert.equal(pGemini.known, false, 'T17/MI01: unknown window falls back to safe default');
  assert.equal(pGemini.packetMax, 2_560, 'T17/MI01: safe default packetMax is 2,560');
  assert.equal(pLocal.packetMax, 2_621, 'T17/MI01: local 32k packetMax is floor(0.08 * 32768) = 2621');

  // 2. Seed canonical stores (facts/rules, commitments, working set, active lane, rolling receipts).
  const r1 = await store.addFact('Always verify outputs before reporting done.', { rule: true, memoryType: 'rule', keywords: ['verify'] });
  const r2 = await store.addFact('Never bypass safety gates.', { rule: true, memoryType: 'rule', keywords: ['safety'] });
  const c1 = await store.addCommitment('Review build3 final ship checklist', Date.now() + 3_600_000);
  const c2 = await store.addCommitment('Confirm release exe swap', Date.now() + 7_200_000);
  const w1 = await workingset.addWorkingItem({ kind: 'open', text: 'Verify cross-model handoff packet on Devin switch', ref: 's12-open-1' });
  const w2 = await workingset.addWorkingItem({ kind: 'promise', text: 'Report final push SHA to Xel', ref: 'lane-active-12' });
  await store.flushWrites();

  const activeLanes = [{ id: 'lane-active-12', name: 'Final release lane', state: 'working' }];
  const roll = rolling.buildRollingState([
    { role: 'user', content: 'Switch from Claude to Devin and continue S12 handoff.' },
    { role: 'assistant', content: 'Building canonical handoff packet now.' },
  ], { sessionId: 'sess-t17' });

  const canonIndex = knowledge.loadKnowledgeIndex(INDEX_FILE);
  const common = {
    canonIndex,
    facts: store.listFacts(),
    commitments: store.openCommitments(),
    workingItems: workingset.listWorkingItems({ status: 'open' }),
    activeLanes,
    rolling: roll,
  };

  // Build packets for Claude, Devin, Gemini (unknown floor), and Local (32k).
  const pktClaude = handoff.buildPacket({ ...common, profile: pClaude });
  const pktDevin = handoff.buildPacket({ ...common, profile: pDevin });
  const pktGemini = handoff.buildPacket({ ...common, profile: pGemini });
  const pktLocal = handoff.buildPacket({ ...common, profile: pLocal });

  for (const [label, pkt, prof] of [
    ['Claude', pktClaude, pClaude],
    ['Devin', pktDevin, pDevin],
    ['Gemini', pktGemini, pGemini],
    ['Local', pktLocal, pLocal],
  ]) {
    assert.ok(pkt.tokens <= prof.packetMax, `T17(${label}): packet (${pkt.tokens}) <= packetMax (${prof.packetMax})`);
    assert.ok(pkt.text.includes(r1.text), `T17(${label}): rule 1 present`);
    assert.ok(pkt.text.includes(r2.text), `T17(${label}): rule 2 present`);
    assert.ok(pkt.text.includes(c1.id), `T17(${label}): commitment 1 id present`);
    assert.ok(pkt.text.includes(c2.id), `T17(${label}): commitment 2 id present`);
    assert.ok(pkt.text.includes(w1.id) && pkt.text.includes(w1.text), `T17(${label}): working item 1 present`);
    assert.ok(pkt.text.includes(w2.id) && pkt.text.includes(w2.text), `T17(${label}): working item 2 present`);
    assert.ok(pkt.text.includes('lane-active-12'), `T17(${label}): active lane present`);
    assert.ok(!pkt.text.includes('thinking_signature'), `T17(${label}): zero model-specific thinking syntax`);
  }

  // 3. Stale-brief alert: flags ONLY active lane whose real file/commit dependency changed; NEVER flags quiet lanes!
  const depFile = path.join(tmpHome, 'DESIGN-doc.md');
  fs.writeFileSync(depFile, 'version 1', 'utf8');
  const hash1 = handoff.hashDepFile(depFile);
  fs.writeFileSync(depFile, 'version 2 updated decision', 'utf8');

  const staleAlerts = handoff.detectStaleBriefs([
    { id: 'lane-active-stale', state: 'working', briefDeps: [{ path: depFile, hash: hash1 }] },
    { id: 'lane-quiet-done', state: 'finished', briefDeps: [{ path: depFile, hash: hash1 }] },
    { id: 'lane-quiet-idle', state: 'idle', briefDeps: [{ path: depFile, hash: hash1 }] },
  ]);
  assert.equal(staleAlerts.length, 1, 'T17(stale-brief): flags ONLY the active lane whose dep changed');
  assert.equal(staleAlerts[0].laneId, 'lane-active-stale');
  assert.ok(staleAlerts[0].reason.includes('DESIGN-doc.md'), 'T17(stale-brief): names exact changed dependency');

  // 4. canon-05 telemetry summary.
  const telemetry = handoff.buildCanon05Telemetry({ canonIndex, workingItems: workingset.listWorkingItems({ status: 'open' }), activeLanes });
  assert.ok(telemetry.canonEntries >= 6 && telemetry.openWorking === 2 && telemetry.activeLanes === 1, 'S12: canon-05 telemetry counts accurate');
  console.log(`T17 pass: Claude/Devin/Gemini/Local handoff packets carry identical rules/commitments/working/lanes; stale-brief ignores quiet lanes`);
}

// T23: Codemap tied to git commit A, make new commit B on tracked repo ->
// projectMap.lookup() and lanes codemap guard visibly label "STALE (A vs HEAD B)" and sync codemap pointer to canon index.
async function testT23CodemapStalenessGuardAndCanonPointer() {
  const repoDir = path.join(tmpHome, 'tracked-repo');
  const codemapDir = path.join(tmpHome, 'codemap');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(codemapDir, { recursive: true });

  const git = (...args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim();
  git('init');
  git('config', 'user.email', 'test@jarvis.local');
  git('config', 'user.name', 'Jarvis Test');
  fs.writeFileSync(path.join(repoDir, 'app.mjs'), 'export const v = 1;\n', 'utf8');
  git('add', 'app.mjs');
  git('commit', '-m', 'commit A');
  const shaA = git('rev-parse', '--short', 'HEAD');

  // Record codemap at commit A.
  fs.writeFileSync(path.join(codemapDir, 'latest.json'), JSON.stringify({
    commit: shaA,
    dir: shaA,
    builtAt: Date.now(),
  }), 'utf8');

  // Fresh state at commit A -> NOT stale.
  const freshCheck = projectmap.checkCodemapStaleness({ codemapDir, repoDir, indexFile: INDEX_FILE });
  assert.equal(freshCheck.stale, false, 'T23: codemap matching HEAD is fresh');

  // Make commit B on tracked repo -> codemap is now STALE (A vs HEAD B)!
  fs.writeFileSync(path.join(repoDir, 'app.mjs'), 'export const v = 2;\n', 'utf8');
  git('add', 'app.mjs');
  git('commit', '-m', 'commit B');
  const shaB = git('rev-parse', '--short', 'HEAD');
  assert.notEqual(shaA, shaB);

  const staleCheck = projectmap.checkCodemapStaleness({ codemapDir, repoDir, indexFile: INDEX_FILE });
  assert.equal(staleCheck.stale, true, 'T23: codemap behind HEAD is flagged stale');
  assert.equal(staleCheck.label, `STALE (${shaA} vs HEAD ${shaB})`, 'T23: exact STALE (A vs HEAD B) label');

  // Verify projectMap.lookup() surfaces codemap staleness warning!
  const pm = projectmap.createProjectMap({ repoDir, dataDir: store.DIR, codemapDir });
  const lookedUp = pm.lookup({ section: 'all' });
  assert.equal(lookedUp.codemap?.stale, true, 'T23: projectMap.lookup() exposes stale codemap status');
  assert.equal(lookedUp.codemap?.label, `STALE (${shaA} vs HEAD ${shaB})`, 'T23: projectMap.lookup() labels STALE (A vs HEAD B)');

  // Verify lanes.mjs codemap staleness warning helper for lane briefs.
  assert.equal(typeof lanesMod.codemapBriefWarning, 'function', 'T23: lanes.mjs exports codemapBriefWarning');
  const laneWarn = lanesMod.codemapBriefWarning({ codemapDir, repoDir, indexFile: INDEX_FILE });
  assert.ok(laneWarn && laneWarn.includes(`STALE (${shaA} vs HEAD ${shaB})`), 'T23: lanes brief guard warns before lane relies on stale line numbers');

  // Verify canonical codemap pointer landed in knowledge-index.json unconditionally!
  const idx = knowledge.loadKnowledgeIndex(INDEX_FILE);
  const cmEntry = idx.entries['codemap:jarvis'];
  assert.ok(cmEntry, 'T23(canon): codemap:jarvis pointer synced to knowledge-index.json');
  assert.equal(cmEntry.stale, true, 'T23(canon): stale flag synced');
  assert.equal(cmEntry.commit, shaA, 'T23(canon): codemap commit synced');
  assert.equal(cmEntry.head, shaB, 'T23(canon): current HEAD synced');
  assert.equal(cmEntry.confidence, 'disputed', 'T23(canon): stale codemap marked disputed in canon index');
  console.log(`T23 pass: codemap staleness detected as "${staleCheck.label}" in lookup, lane brief guard, and canon index`);
}

try {
  await testT17CrossModelHandoffAndStaleBriefAlert();
  await testT23CodemapStalenessGuardAndCanonPointer();
  console.log('ctx-handoff tests: all passed');
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}

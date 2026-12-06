// S07 Capture Router, D3 learnSkills/learnFacts Split, Expiry, CAS Merge & Canon Staging Tests:
// T05 (expiresAt excluded from active prompts, retrievable verbatim from archives),
// T08 (learnSkills:false stops auto-learned skills on 7-tool turn; voice ordinary words queue zero facts),
// T09 (routeCapture rejects recurring job duplicated as skill; update_job refreshes keyword index immediately),
// T22 (concurrent remote syncPass merge + local confirm write loses zero facts, writes *.before-merge.json, indexes both),
// plus S6 canon staging loader into canonical knowledge-index.json.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');
const modUrl = (name) => pathToFileURL(path.join(sidecarDir, name)).href;
const SIDEKICK = path.join(sidecarDir, 'sidekick.mjs');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-s07-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
delete process.env.JARVIS_DATA_DIR;
delete process.env.JARVIS_SKILLS_DIR;

const store = await import(modUrl('store.mjs'));
const jobs = await import(modUrl('jobs.mjs'));
const skills = await import(modUrl('skills.mjs'));
const knowledge = await import(modUrl('knowledge.mjs'));
const ctxlayers = await import(modUrl('ctxlayers.mjs'));
const brain = await import(modUrl('brain.mjs'));
const rq = await import(modUrl('reviewqueue.mjs'));
const memunify = await import(modUrl('memunify.mjs'));

const INDEX_FILE = path.join(store.DIR, 'knowledge-index.json');
const MEMORY_FILE = path.join(store.DIR, 'memory.json');

// T05: Expired facts (expiresAt < now) are excluded from active prompts (selectFacts / assembleCore / listActiveFacts)
// while preserved verbatim in memory.json and retrievable via listExpiredFacts().
async function testT05ExpiryFilteringAndVerbatimArchive() {
  const now = Date.now();
  const yesterday = now - 86_400_000;
  const tomorrow = now + 86_400_000;

  const exp1 = await store.addFact('Yesterday promo code EXPIRED-999 valid until yesterday.', {
    memoryType: 'history',
    keywords: ['promo'],
    context: 'One-day promo note',
    expiresAt: yesterday,
  });
  const exp2 = await store.addFact('Single-day API quota cap 5000 requests for 2026-12-05.', {
    memoryType: 'history',
    keywords: ['quota'],
    context: 'Daily quota note',
    expiresAt: now - 3_600_000,
  });
  const active = await store.addFact('Current staging server runs on port 7200.', {
    memoryType: 'history',
    keywords: ['staging'],
    context: 'Active staging config',
    expiresAt: tomorrow,
  });
  await store.flushWrites();

  assert.equal(typeof store.listActiveFacts, 'function', 'T05: store exports listActiveFacts');
  assert.equal(typeof store.listExpiredFacts, 'function', 'T05: store exports listExpiredFacts');

  const activeList = store.listActiveFacts(now);
  assert.ok(!activeList.some((f) => f.id === exp1.id), 'T05: expired fact 1 excluded from listActiveFacts');
  assert.ok(!activeList.some((f) => f.id === exp2.id), 'T05: expired fact 2 excluded from listActiveFacts');
  assert.ok(activeList.some((f) => f.id === active.id), 'T05: non-expired fact present in listActiveFacts');

  const selected = store.selectFacts(store.listFacts(), 'promo quota staging', 40, now);
  assert.ok(!selected.some((f) => f.id === exp1.id), 'T05: selectFacts excludes expired fact 1');
  assert.ok(!selected.some((f) => f.id === exp2.id), 'T05: selectFacts excludes expired fact 2');

  const core = ctxlayers.assembleCore({ facts: store.listFacts(), commitments: [], now });
  assert.ok(!core.text.includes('EXPIRED-999'), 'T05: Core excludes expired fact');

  // Original expired records MUST still be retrievable verbatim from archives / memory.json.
  const expiredList = store.listExpiredFacts(now);
  assert.equal(expiredList.find((f) => f.id === exp1.id)?.text, exp1.text, 'T05: expired fact 1 retrievable verbatim');
  assert.equal(expiredList.find((f) => f.id === exp2.id)?.text, exp2.text, 'T05: expired fact 2 retrievable verbatim');
  console.log('T05 pass: expired facts excluded from active prompts and preserved verbatim for archive retrieval');
}

// T08: D3 split — learnSkills defaults false (zero auto-learned skills on 7-tool turn),
// learnFacts defaults true; spoken turn with ordinary words "save the file to the print queue" queues zero facts.
async function testT08LearnSkillsSplitAndVoiceGuard() {
  assert.equal(typeof memunify.resolveCaptureSwitches, 'function', 'T08: memunify exports resolveCaptureSwitches');
  const defaults = memunify.resolveCaptureSwitches({});
  assert.equal(defaults.learnSkills, false, 'T08(D3): learnSkills defaults to false');
  assert.equal(defaults.learnFacts, true, 'T08(D3): learnFacts defaults to true');

  // 7-tool successful turn under default config must NOT trigger auto-skill learning.
  const learnSkillDecision = brain.shouldLearn({
    on: defaults.learnSkills,
    okTools: 7,
    errors: 0,
    aborted: false,
    system: false,
    saved: false,
  });
  assert.equal(learnSkillDecision, false, 'T08: 7-tool turn queues zero auto-learned skills under default learnSkills:false');

  // Ordinary voice turn must queue zero facts even though learnFacts is true.
  const voiceAllowed = rq.mayQueueSource({
    byVoice: true,
    text: 'save the file to the print queue',
    on: defaults.learnFacts,
  });
  assert.equal(voiceAllowed, false, 'T08: voice turn with ordinary words queues zero facts');

  // Explicit typed fact still allowed when learnFacts is true.
  assert.equal(rq.mayQueueSource({ byVoice: false, text: 'I prefer dark mode', on: defaults.learnFacts }), true, 'T08: typed fact candidate still allowed under learnFacts:true');
  console.log('T08 pass: learnSkills defaults false (0 auto skills on 7-tool turn), learnFacts true, ordinary voice turn blocked');
}

// T09: routeCapture rejects duplicating a recurring job ("every 2 hours run closeout") as a skill,
// pointing to the existing job instead; update_job immediately updates knowledge-index.json for "closeout" turns.
async function testT09CaptureRouterCrossKindDedupeAndUpdateJobParity() {
  assert.equal(typeof memunify.routeCapture, 'function', 'T09: memunify exports routeCapture');
  const now = Date.now() + 60_000;
  const existingJob = await jobs.addJob({
    title: 'Closeout routine',
    brief: 'Every 2 hours run closeout check and report status.',
    type: 'researcher',
    due: now + 3_600_000,
    repeat: 'every 2 hours',
  }, now);
  await store.flushWrites();

  const routed = memunify.routeCapture({
    kind: 'skill',
    candidate: {
      name: 'Closeout routine',
      description: 'Every 2 hours run closeout check and report status',
      steps: '1. Run closeout every 2 hours.',
      keywords: ['closeout'],
    },
    jobs: jobs.listJobs(),
    skills: skills.listSkills(),
    facts: store.listFacts(),
  });
  assert.equal(routed.action, 'reject_existing_job', 'T09: routeCapture rejects duplicating an existing recurring job as a skill');
  assert.equal(routed.existingJob?.id, existingJob.id, 'T09: routeCapture points to the existing job id');

  // Also test reviewQueue with jobs wired rejects skill duplicating a job.
  const qDir = path.join(tmpHome, 'pending-t09');
  const queue = rq.createReviewQueue({
    dir: qDir,
    existingJobs: () => jobs.listJobs(),
    routeCaptureEnabled: () => true,
  });
  const qRes = await queue.queue('skill', {
    name: 'Closeout routine',
    description: 'Every 2 hours run closeout check',
    steps: '1. Run closeout.',
    keywords: ['closeout'],
    paths: ['closeout'],
    project: 'ops',
    howToSummary: 'Run closeout every 2 hours',
    context: 'Recurring closeout check',
  }, { why: 'explicit', source: 'typed' });
  assert.equal(qRes.status, 'duplicate_job', 'T09: reviewQueue refuses duplicating existing recurring job as a skill');
  assert.equal(qRes.existingJob?.id, existingJob.id);

  // Updating the job's schedule via updateJob immediately updates knowledge-index.json for the next "closeout" turn.
  const updated = await jobs.updateJob(existingJob.id, { repeat: 'daily' }, now + 1000);
  const idx = knowledge.loadKnowledgeIndex(INDEX_FILE);
  assert.equal(idx.entries[`job:${updated.id}`]?.frequency, 'daily', 'T09: updateJob immediately refreshes frequency in knowledge-index.json');
  const assembled = knowledge.assembleKnowledge({
    text: 'what is the closeout schedule',
    registry: idx.subjects,
    entries: idx.entries,
    facts: store.listFacts(),
    skills: skills.listSkills(),
    jobs: jobs.listJobs(),
  });
  assert.ok(assembled.text.includes('daily'), 'T09: next closeout keyword turn immediately sees updated daily schedule');
  console.log('T09 pass: routeCapture rejects recurring job-as-skill duplicate; updateJob immediately updates closeout keyword turn');
}

// T22: Concurrent remote syncPass merge + local confirm-card write to memory.json:
// neither fact is lost, no partial JSON, *.before-merge.json backup created, knowledge-index.json includes both.
async function testT22ConcurrentSyncMergeAndLocalWrite() {
  const baseFact = await store.addFact('Base shared fact before concurrent merge.', { memoryType: 'history', keywords: ['merge'] });
  await store.flushWrites();

  // Take sync snapshot BEFORE concurrent local write + remote merge.
  const snap = store.syncSnapshot();
  const remoteFact = {
    id: 'fremote99',
    text: 'Remote fact added on laptop during concurrent sync.',
    createdAt: Date.now() - 5000,
    memoryType: 'history',
    keywords: ['laptop'],
    context: 'Added remotely',
  };

  // Concurrent local confirm-card write happens AFTER snap was taken!
  const localFact = await store.addFact('Local fact confirmed on card during concurrent sync.', {
    memoryType: 'history',
    keywords: ['desktop'],
    context: 'Confirmed locally',
  });
  await store.flushWrites();

  // CAS merge (applySynced with mergeOnConflict: true) merges remote + local without losing either and writes *.before-merge.json.
  const merged = await store.applySynced(
    { commitments: snap.commitments, facts: [...snap.facts, remoteFact] },
    snap.basis,
    { mergeOnConflict: true },
  );
  assert.equal(merged, true, 'T22: CAS merge succeeds when local concurrent write occurred');
  await store.flushWrites();

  const backupFiles = fs.readdirSync(store.DIR).filter((n) => n.endsWith('.before-merge.json'));
  assert.ok(backupFiles.length >= 1, 'T22: *.before-merge.json backup exists when merge occurred');

  // Verify valid JSON on disk containing ALL three facts (base, remote, local).
  const disk = JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'));
  assert.ok(disk.facts.some((f) => f.id === baseFact.id), 'T22: base fact preserved');
  assert.ok(disk.facts.some((f) => f.id === localFact.id), 'T22: local confirm-card fact preserved');
  assert.ok(disk.facts.some((f) => f.id === remoteFact.id), 'T22: remote synced fact preserved');

  // Verify knowledge-index.json includes BOTH remote and local facts immediately.
  const idx = knowledge.loadKnowledgeIndex(INDEX_FILE);
  assert.ok(idx.entries[`fact:${localFact.id}`], 'T22: knowledge-index.json includes local fact');
  assert.ok(idx.entries[`fact:${remoteFact.id}`], 'T22: knowledge-index.json includes remote fact');
  console.log('T22 pass: concurrent sync merge preserved local & remote facts, created *.before-merge.json, indexed both');
}

// S6 canon staging loader: canon entries sync unconditionally into knowledge-index.json.
async function testS6CanonStagingLoader() {
  assert.equal(typeof memunify.syncCanonEntriesToIndex, 'function', 'S07: memunify exports syncCanonEntriesToIndex');
  const stagingFile = path.join(tmpHome, 'canon-staging.json');
  fs.writeFileSync(stagingFile, JSON.stringify({
    version: 1,
    entries: [
      { id: 'canon-01', text: 'Synchronization across skills, memory, rules, and routines is canonical and unavoidable.', keywords: ['canon', 'memory'], context: 'Core architectural invariant' },
    ],
  }, null, 2), 'utf8');

  const loaded = memunify.loadCanonStaging(stagingFile);
  assert.equal(loaded.length, 1, 'S07: loadCanonStaging reads staged canon entries');
  memunify.syncCanonEntriesToIndex(loaded, INDEX_FILE);

  const idx = knowledge.loadKnowledgeIndex(INDEX_FILE);
  const entry = idx.entries['canon:canon-01'];
  assert.ok(entry, 'S07(canon): canon:canon-01 synced to knowledge-index.json');
  assert.ok(entry.keywords.includes('canon') && entry.context && entry.source && entry.confidence, 'S07(canon): canon entry has full canonical metadata');
  console.log('S6 canon loader pass: canon entries loaded and synced into knowledge-index.json');
}

// S07-W1 (S07-A): Production reviewQueue singleton must be configurable with real listJobs() (no second instance, no cycle)
// so auto-learned skill candidates see existing recurring jobs and reject cross-kind duplicates.
async function testS07W1SingletonReviewQueueSeesExistingJobs() {
  const { reviewQueue } = await import(modUrl('reviewqueue.mjs'));
  assert.equal(typeof reviewQueue.configure, 'function', 'S07-W1: reviewQueue singleton exports configure()');

  const job = await jobs.addJob({
    title: 'Morning inbox triage',
    brief: 'Check inbox every morning and summarize urgent mail.',
    due: Date.now() + 3_600_000,
    repeat: 'daily',
  });
  await store.flushWrites();

  reviewQueue.configure({
    existingJobs: () => jobs.listJobs(),
    routeCaptureEnabled: () => true,
  });

  const res = await reviewQueue.queue('skill', {
    name: 'Morning inbox triage skill',
    description: 'Every morning check inbox and summarize urgent mail.',
    steps: '1. Open inbox\n2. Summarize urgent mail',
    keywords: ['inbox', 'triage'],
    paths: ['inbox'],
    project: 'mail',
    howToSummary: 'Check inbox every morning and summarize urgent mail.',
    context: 'Daily inbox routine',
  }, { source: 'learn_skill' });
  assert.equal(res.status, 'duplicate_job', `S07-W1: singleton reviewQueue must reject skill duplicating job ${job.id}, got ${res.status}`);
  assert.equal(res.existingJob?.id, job.id, 'S07-W1: returned existingJob matches real jobs.listJobs() entry');

  const sidekickSrc = fs.readFileSync(SIDEKICK, 'utf8');
  assert.match(sidekickSrc, /reviewQueue\.configure\(\{[\s\S]{0,200}existingJobs:\s*\(\)\s*=>\s*listJobs\(\)/, 'S07-W1: sidekick.mjs wires real listJobs() into singleton reviewQueue.configure()');
  console.log('S07-W1 pass: production reviewQueue singleton checks real listJobs() and rejects cross-kind job duplicate');
}

// S07-W2 (S07-B): Real sidekick.mjs live parity (resync + livePrompt prepareTurnParity) loads Data/canon.json
// through readCanonEntries and syncs canon entries into knowledge-index.json automatically.
async function testS07W2LiveParityReadsCanonEntriesInProduction() {
  assert.equal(typeof memunify.readCanonEntries, 'function', 'S07-W2: memunify exports readCanonEntries()');

  const skHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-s07-canon-')));
  try {
    const skDataRoot = path.join(skHome, 'data');
    const skDataDir = path.join(skDataRoot, 'Jarvis', 'Data');
    fs.mkdirSync(skDataDir, { recursive: true });
    fs.writeFileSync(path.join(skDataDir, 'settings.json'), JSON.stringify({
      onboarded: true,
      introDone: true,
      ctxLayers: 'on',
    }));
    fs.writeFileSync(path.join(skDataDir, 'canon.json'), JSON.stringify({
      version: 1,
      entries: [
        { id: 'canon-live-01', text: 'All memory, skills, rules, and routines form one canonical index.', keywords: ['canon', 'unify'], context: 'Production canon staging entry' },
      ],
    }, null, 2), 'utf8');

    const env = { ...process.env, HOME: skHome, USERPROFILE: skHome, JARVIS_DATA_DIR: skDataRoot, JARVIS_DEVIN: path.join(skHome, 'no-devin.cmd') };
    for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$|^AGENTOPS_/.test(k)) delete env[k];
    const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '', stderr = '';
    const uiMsgs = [];
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.on('data', (d) => {
      buf += d;
      for (let idx = buf.indexOf('\n'); idx >= 0; idx = buf.indexOf('\n')) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.type === 'ui' && msg.msg) uiMsgs.push(msg.msg);
        } catch {}
      }
    });
    const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
    const waitFor = async (pred, label, ms = 10_000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const hit = pred();
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.fail(`S07-W2: timed out waiting for ${label}\nuiMsgs=${JSON.stringify(uiMsgs.slice(-8))}\nstderr=${stderr.slice(-1000)}`);
    };
    try {
      send({ type: 'ui_ready' });
      await new Promise((r) => setTimeout(r, 300));
      send({ type: 'write_tap' });
      const askMsg = await waitFor(() => uiMsgs.find((m) => m.kind === 'ask' && m.bar === true), 'ask bar');
      send({ type: 'answer', id: askMsg.id, text: 'Jarvis, resync', trusted: true });
      await waitFor(() => uiMsgs.find((m) => m.kind === 'say' && typeof m.text === 'string' && m.text.includes('Resynced local state')), 'resync summary');

      const idxPath = path.join(skDataDir, 'knowledge-index.json');
      assert.ok(fs.existsSync(idxPath), 'S07-W2: live sidekick created knowledge-index.json');
      const idx = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
      assert.ok(idx.entries['canon:canon-live-01'], 'S07-W2: live sidekick parity synced Data/canon.json entry into knowledge-index.json');
      assert.equal(idx.entries['canon:canon-live-01'].kind, 'canon');
    } finally {
      child.stdin.end();
      child.kill();
      await new Promise((r) => child.once('exit', r));
    }

    // Also verify prepareTurnParity inside livePrompt passes listCanonEntries.
    const sidekickSrc = fs.readFileSync(SIDEKICK, 'utf8');
    assert.match(sidekickSrc, /prepareTurnParity\(\{[\s\S]{0,400}listCanonEntries/, 'S07-W2: livePrompt prepareTurnParity passes listCanonEntries');
  } finally {
    fs.rmSync(skHome, { recursive: true, force: true, maxRetries: 5 });
  }
  console.log('S07-W2 pass: live sidekick.mjs parity (resync + livePrompt) reads Data/canon.json and syncs canon entries to knowledge-index.json');
}

try {
  await testT05ExpiryFilteringAndVerbatimArchive();
  await testT08LearnSkillsSplitAndVoiceGuard();
  await testT09CaptureRouterCrossKindDedupeAndUpdateJobParity();
  await testT22ConcurrentSyncMergeAndLocalWrite();
  await testS6CanonStagingLoader();
  await testS07W1SingletonReviewQueueSeesExistingJobs();
  await testS07W2LiveParityReadsCanonEntriesInProduction();
  console.log('mem-unify-capture tests: all passed');
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}

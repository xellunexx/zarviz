// CTX P0 golden gates G01/G02/G05: identity and standing rules are Core memory, never budget-trimmed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assembleCore, isIdentityFact, markIdentityFacts } from '../ctxlayers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const golden = fs.readFileSync(path.join(here, 'fixtures', 'ctx', 'golden.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const row = (id) => golden.find((x) => x.id === id);
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
const noise = (n) => Array.from({ length: n }, (_, i) => ({ id: `noise${i}`, text: `ordinary noise fact ${i} about errands and objects`, memoryType: 'history', createdAt: i + 1, updatedAt: i + 1 }));
const results = [];

function run(id, fn) {
  if (only && only !== id) return;
  fn();
  results.push(id);
}

run('G01', () => {
  const spec = row('G01');
  const f0 = spec.setup.facts[0];
  assert.equal(isIdentityFact(f0), true, 'classifier marks the address preference as identity');
  const legacy = { ...f0 }; delete legacy.memoryType;
  assert.equal(isIdentityFact(legacy), true, 'legacy production facts without memoryType are still classified by their narrow identity text');
  const facts = markIdentityFacts([legacy, ...noise(spec.setup.noiseFacts)]);
  assert.equal(facts.find((f) => f.id === 'f98a93d')?.identity, true, 'identity flag is set by the classifier');
  for (const probe of spec.probes) {
    for (const budgetTokens of [1, 8, 40]) {
      const core = assembleCore({ facts, commitments: [], text: probe, budgetTokens });
      assert.ok(core.text.includes('Ochak wants to be called Xel, never sir.'), `${probe}: identity text present at budget ${budgetTokens}`);
      assert.ok(core.identityIds.includes('f98a93d'), `${probe}: identity id present`);
    }
  }
  console.log('G01 pass: Xel identity in Core on 11/11 probes and at starvation budgets');
});

run('G02', () => {
  const spec = row('G02');
  const facts = markIdentityFacts(spec.setup.facts);
  for (const probe of spec.probes) {
    const core = assembleCore({ facts, commitments: [], text: probe, budgetTokens: 1 });
    for (const f of spec.setup.facts) assert.ok(core.text.includes(f.text), `${probe}: ${f.id} present`);
  }
  console.log('G02 pass: language and tone identity in Core on 3/3 probes');
});

run('G05', () => {
  const spec = row('G05');
  const rules = spec.setup.rules.map((text, i) => ({ id: `rule${i}`, text, rule: true, memoryType: 'rule' }));
  const noiseRules = Array.from({ length: spec.setup.rulesNoise }, (_, i) => ({ id: `ruleNoise${i}`, text: `standing noise rule ${i}: keep the operator informed`, rule: true, memoryType: 'rule' }));
  const facts = [...rules, ...noiseRules, ...noise(20)];
  for (const probe of spec.probes) {
    const core = assembleCore({ facts, commitments: [], text: probe, budgetTokens: 1 });
    for (const f of [...rules, ...noiseRules]) assert.ok(core.text.includes(f.text), `${probe}: rule ${f.id} verbatim in Core`);
  }
  console.log('G05 pass: every rule:true fact verbatim in Core on 3/3 probes');
});

run('N1', () => {
  const both = { id: 'fboth', text: 'Call him Xel, never sir.', rule: true, createdAt: 1 };
  const core = assembleCore({ facts: [both], commitments: [] });
  assert.equal(core.text.split('fboth:').length - 1, 1, 'N1: an identity+rule fact renders once');
  assert.ok(core.identityIds.includes('fboth'));
  assert.ok(core.ruleIds.includes('fboth'));
  console.log('N1 pass: identity+rule fact renders once');
});

run('N2', () => {
  const fakes = [
    'The project name is Atlas and it ships in March.',
    'The quarterly report for the bank was written in English.',
    'The tone generator in the synth rack is broken.',
    'Formal verification paper is due on Friday.',
    "Xel's dog has the nickname Rex.",
    'Never say the launch date to the client before Monday.',
  ];
  for (const text of fakes) assert.equal(isIdentityFact({ id: 'x', text }), false, `N2: not identity without memoryType: ${text}`);
  assert.equal(isIdentityFact({ id: 'x', text: 'Ochak is called Xel, never sir' }), true, 'N2: explicit naming pattern still qualifies without memoryType');
  assert.equal(isIdentityFact({ id: 'x', text: 'Call him Xel, never sir.', memoryType: 'history' }), false, 'N2: explicit non-preference type stays excluded');
  console.log('N2 pass: identity heuristic rejects the six non-identity probes');
});

run('N3-dropped', () => {
  const bg = [
    'Името ми е Xel',
    'Говори ми на български',
    'Отговаряй кратко и ясно',
    'Не ми казвай сър',
  ];
  for (const text of bg) assert.equal(isIdentityFact({ id: 'b', text, memoryType: 'preference' }), false, `N3-dropped: Bulgarian identity phrase is not detected: ${text}`);
  assert.equal(isIdentityFact({ id: 'x', text: 'Ochak is called Xel, never sir' }), true, 'N3-dropped: English explicit naming pattern still qualifies without memoryType');
  console.log('N3-dropped pass: Bulgarian identity detection removed');
});

if (!results.length && !['T02', 'T06', 'T10'].includes(only)) throw new Error(`no golden test selected${only ? ` by ${only}` : ''}`);

// S01 adversarial tests (T02, T06, T10): isolated JARVIS_DATA_DIR per test, never touching real Data.
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

const sidecarDir = path.resolve(here, '..');
const repoRoot = path.resolve(sidecarDir, '..', '..', '..');
const modUrl = (name) => pathToFileURL(path.join(sidecarDir, name)).href;

function runIsolated(script) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-s01-'));
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: sidecarDir,
      env: { ...process.env, JARVIS_DATA_DIR: tmp },
      encoding: 'utf8',
    });
    return out.trim();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

run('T02', () => {
  const out = runIsolated(`
    import assert from 'node:assert/strict';
    import { createReviewQueue } from ${JSON.stringify(modUrl('reviewqueue.mjs'))};
    import { addFact, listFacts, openCommitments } from ${JSON.stringify(modUrl('store.mjs'))};
    import { assembleCore, markIdentityFacts } from ${JSON.stringify(modUrl('ctxlayers.mjs'))};
    import { assembleKnowledge } from ${JSON.stringify(modUrl('knowledge.mjs'))};
    const rq = createReviewQueue();
    const ruleText = 'Always report exact failing test output before proposing a fix.';
    const q = await rq.queue('fact', { text: ruleText, keywords: ['testing'], memoryType: 'rule', context: 'debugging invariant' }, { source: 'typed', why: 'explicit' });
    assert.equal(q.status, 'queued');
    const c = await rq.confirm(q.item.id);
    assert.equal(c.ok, true, 'confirm succeeded');
    assert.equal(c.rule, true, 'T02: reviewQueue.confirm must treat memoryType=rule as rule:true');
    assert.equal(c.saved.rule, true, 'T02: confirming memoryType=rule must persist rule:true');
    for (let i = 0; i < 150; i++) await addFact(\`Ordinary background note number \${i} about miscellaneous topics.\`);
    const all = listFacts();
    assert.ok(all.length >= 151);
    const probes = ['hello', 'weather?', 'check build', 'thanks', 'status of repo', 'random errand', 'done', 'next step', 'ok', 'coffee'];
    for (let turn = 0; turn < 100; turn++) {
      const msg = \`\${probes[turn % probes.length]} turn \${turn}\`;
      const layered = markIdentityFacts(all);
      const core = assembleCore({ facts: layered, commitments: openCommitments() });
      assert.ok(core.text.includes(ruleText), \`T02: pinned rule missing on turn \${turn}\`);
      assert.ok(!core.text.includes('Memory fallback'), 'T02: Core memory must never label pinned rules as fallback selection');
      const rest = layered.filter((f) => f.identity !== true && f.rule !== true);
      const know = assembleKnowledge({ text: msg, facts: rest, skills: [], jobs: [] });
      assert.ok(!know.text.includes(ruleText), 'T02: pinned rule stays in Core, not duplicated in fallback');
    }
    console.log('T02_OK');
  `);
  assert.ok(out.includes('T02_OK'));
  console.log('T02 pass: confirmed memoryType=rule persists rule:true and appears in Core on 100/100 turns');
});

run('T06', () => {
  const out = runIsolated(`
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import { createReviewQueue } from ${JSON.stringify(modUrl('reviewqueue.mjs'))};
    import * as store from ${JSON.stringify(modUrl('store.mjs'))};
    import { loadKnowledgeIndex, KNOWLEDGE_FILE } from ${JSON.stringify(modUrl('knowledge.mjs'))};
    import { assembleCore } from ${JSON.stringify(modUrl('ctxlayers.mjs'))};
    const rq = createReviewQueue();
    const q = await rq.queue('fact', { text: 'Alpha channel uses strict verification.', keywords: ['alpha'], memoryType: 'rule', context: 'why alpha matters' }, { source: 'typed', why: 'explicit' });
    const c = await rq.confirm(q.item.id);
    assert.equal(c.ok, true);
    const saved = store.listFacts().find((f) => f.id === c.saved.id);
    assert.equal(saved.memoryType, 'rule', 'T06: addFact must persist memoryType in memory.json');
    assert.deepEqual(saved.keywords, ['alpha'], 'T06: addFact must persist keywords in memory.json');
    assert.equal(saved.context, 'why alpha matters', 'T06: addFact must persist context in memory.json');
    assert.equal(saved.rule, true, 'T06: addFact must persist rule:true for memoryType=rule');
    // Deleting knowledge-index.json must not lose metadata stored in memory.json.
    fs.rmSync(KNOWLEDGE_FILE, { force: true });
    const disk = JSON.parse(fs.readFileSync(path.join(store.DIR, 'memory.json'), 'utf8'));
    const diskFact = disk.facts.find((f) => f.id === c.saved.id);
    assert.equal(diskFact.memoryType, 'rule', 'T06: memoryType survives on disk without knowledge-index.json');
    assert.deepEqual(diskFact.keywords, ['alpha'], 'T06: keywords survive on disk without knowledge-index.json');
    assert.equal(diskFact.context, 'why alpha matters', 'T06: context survives on disk without knowledge-index.json');
    // Legacy hydration: fact with only {id,text,createdAt,usedAt} hydrated from knowledge-index without rewriting text.
    assert.equal(typeof store.hydrateFactsFromKnowledge, 'function', 'T06: store must export hydrateFactsFromKnowledge');
    const legacyFact = { id: 'flegacy1', text: 'Never touch the sacred root folder directly.', createdAt: 100, usedAt: 200 };
    const entries = { 'fact:flegacy1': { kind: 'fact', id: 'flegacy1', memoryType: 'rule', keywords: ['erp'], context: 'root protection' } };
    const hydrated = store.hydrateFactsFromKnowledge([legacyFact], entries);
    assert.equal(hydrated[0].text, legacyFact.text, 'T06: hydration must never rewrite legacy fact text');
    assert.equal(hydrated[0].memoryType, 'rule', 'T06: legacy memoryType hydrated');
    assert.deepEqual(hydrated[0].keywords, ['erp'], 'T06: legacy keywords hydrated');
    assert.equal(hydrated[0].context, 'root protection', 'T06: legacy context hydrated');
    assert.equal(hydrated[0].rule, true, 'T06: legacy rule hydrated into rule:true');
    const core = assembleCore({ facts: hydrated, commitments: [] });
    assert.ok(core.text.includes(legacyFact.text), 'T06: hydrated legacy rule reaches Core memory');
    console.log('T06_OK');
  `);
  assert.ok(out.includes('T06_OK'));
  console.log('T06 pass: addFact persists memoryType/keywords/context and legacy facts hydrate without text rewrite');
});

run('T10', () => {
  // F3: Behavioral assertions only (zero source-text regex matching):
  // 1. Spawn real sidekick.mjs with isolated home, open panel, assert ctxLayers starts off, toggle ctxlayers
  //    through the public settings/menu path (off -> on -> off), and assert panel state + settings.json update.
  // 2. Verify prompt assembly behaviorally when ctxLayers is on (Identity + Rules pinned in Core, legacy hydrated)
  //    vs off (byte-identical legacy path without Core memory).
  const sidekickPath = path.join(sidecarDir, 'sidekick.mjs');
  const out = runIsolated(`
    import assert from 'node:assert/strict';
    import { spawn } from 'node:child_process';
    import fs from 'node:fs';
    import path from 'node:path';
    import { createInterface } from 'node:readline';
    import { assembleCore, markIdentityFacts } from ${JSON.stringify(modUrl('ctxlayers.mjs'))};
    import { assembleKnowledge } from ${JSON.stringify(modUrl('knowledge.mjs'))};
    import * as store from ${JSON.stringify(modUrl('store.mjs'))};

    const dataDir = store.DIR;
    fs.mkdirSync(dataDir, { recursive: true });
    const settingsFile = path.join(dataDir, 'settings.json');
    fs.writeFileSync(settingsFile, JSON.stringify({ onboarded: true, setupVersion: 2, introDone: true }), 'utf8');

    const child = spawn(process.execPath, [${JSON.stringify(sidekickPath)}], {
      cwd: ${JSON.stringify(sidecarDir)},
      env: { ...process.env, JARVIS_NO_UPDATE_CHECK: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const panelStates = [];
    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      try {
        const msg = JSON.parse(line);
        if (msg?.type === 'panel' && msg?.msg?.kind === 'state' && msg.msg.state) {
          panelStates.push(msg.msg.state);
        }
      } catch {}
    });

    const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\\n');
    const waitFor = async (pred, label, timeoutMs = 12000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error('T10 timeout waiting for ' + label + ' (states=' + panelStates.length + ')');
    };

    try {
      send({ type: 'panel_open' });
      await waitFor(() => panelStates.length >= 1, 'initial panel state');
      assert.equal(panelStates.at(-1).ctxLayers, false, 'T10: ctxLayers defaults to false in panel state');

      const n1 = panelStates.length;
      send({ type: 'menu', id: 'ctxlayers' });
      await waitFor(() => panelStates.length > n1 && panelStates.at(-1).ctxLayers === true, 'ctxLayers toggle on');
      assert.equal(panelStates.at(-1).ctxLayers, true, 'T10: panel state reflects ctxLayers on after public toggle');
      await waitFor(() => {
        try { return JSON.parse(fs.readFileSync(settingsFile, 'utf8')).ctxLayers === 'on'; } catch { return false; }
      }, 'settings.json ctxLayers=on');

      const n2 = panelStates.length;
      send({ type: 'menu', id: 'ctxlayers' });
      await waitFor(() => panelStates.length > n2 && panelStates.at(-1).ctxLayers === false, 'ctxLayers toggle off');
      assert.equal(panelStates.at(-1).ctxLayers, false, 'T10: panel state reflects ctxLayers off after second toggle');
      await waitFor(() => {
        try { return JSON.parse(fs.readFileSync(settingsFile, 'utf8')).ctxLayers === 'off'; } catch { return false; }
      }, 'settings.json ctxLayers=off');
    } finally {
      try { child.kill(); } catch {}
    }

    // Behavioral prompt comparison: on vs off with legacy hydration.
    const legacyFacts = [
      { id: 'f1', text: 'Call him Xel, never sir.', createdAt: 1 },
      { id: 'f2', text: 'Always verify outputs.', createdAt: 2 },
    ];
    const entries = { 'fact:f2': { kind: 'fact', id: 'f2', memoryType: 'rule', keywords: ['verify'], context: 'Always verify' } };
    const hydrated = markIdentityFacts(store.hydrateFactsFromKnowledge(legacyFacts, entries));
    const coreOn = assembleCore({ facts: hydrated, commitments: [] });
    assert.ok(coreOn.text.includes('Call him Xel, never sir.'), 'T10: ctxLayers on pins identity in Core');
    assert.ok(coreOn.text.includes('Always verify outputs.'), 'T10: ctxLayers on hydrates legacy rule into Core');

    const offA = assembleKnowledge({ text: 'hello', facts: legacyFacts, skills: [], jobs: [] });
    const offB = assembleKnowledge({ text: 'hello', facts: legacyFacts, skills: [], jobs: [] });
    assert.equal(offA.text, offB.text, 'T10: ctxLayers off path is deterministic and byte-identical');
    assert.ok(!offA.text.includes('Core memory (always current):'), 'T10: ctxLayers off path omits Core memory');
    console.log('T10_OK');
  `);
  assert.ok(out.includes('T10_OK'));
  console.log('T10 pass: behavioral ctxLayers toggle via sidekick panel state, settings persistence, and on/off prompt check');
});

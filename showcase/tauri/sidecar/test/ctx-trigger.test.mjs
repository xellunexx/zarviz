// S08 Generic Unicode Trigger (D2), Uncapped Keyword Triangle (D4), >2,500-tok Split Hint & B8 Sig Fix Tests:
// T07: 160 facts, 20 skills, 6 jobs; tag 15 facts + 3 skills + 2 jobs under "apollo" (plus non-Latin alias);
//      "apollo status" and non-Latin alias both load ALL 20 items (0 dropped by 40-fact or 12-card cap),
//      >2,500-token keyword emits splitHint without dropping any item, ctxtrigger.mjs has zero language-specific code,
//      and B8: latestActivity log churn does not alter #work prompt signature.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(sidecarDir, '..', '..', '..');
const PANEL_JS = process.env.JARVIS_PANEL_JS || path.join(repoRoot, 'showcase', 'panel', 'panel.js');
const SIDEKICK = path.join(sidecarDir, 'sidekick.mjs');
const modUrl = (name) => pathToFileURL(path.join(sidecarDir, name)).href;

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-s08-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
delete process.env.JARVIS_DATA_DIR;
delete process.env.JARVIS_SKILLS_DIR;

const ctxtrigger = await import(modUrl('ctxtrigger.mjs'));
const knowledge = await import(modUrl('knowledge.mjs'));
const agentmonitor = await import(modUrl('agentmonitor.mjs'));

// T07: 160 facts, 20 skills, 6 jobs; 15 facts + 3 skills + 2 jobs tagged "apollo" + non-Latin alias.
function testT07UncappedKeywordTriangleAndGenericUnicodeTrigger() {
  const facts = Array.from({ length: 160 }, (_, i) => ({
    id: `f${i}`,
    text: i < 15
      ? `Apollo operational detail #${i}: orbital telemetry verification step ${i}`
      : `Ordinary background fact #${i} about miscellaneous daily errands`,
    memoryType: 'history',
    keywords: i < 15 ? ['apollo'] : ['misc'],
    context: i < 15 ? `Apollo context #${i}` : `Misc ${i}`,
    createdAt: 1000 + i,
  }));
  const skills = Array.from({ length: 20 }, (_, i) => ({
    slug: i < 3 ? `apollo-skill-${i}` : `other-skill-${i}`,
    name: i < 3 ? `Apollo Skill ${i}` : `Other Skill ${i}`,
    description: i < 3 ? `How to execute apollo workflow ${i}` : `Other workflow ${i}`,
  }));
  const jobs = Array.from({ length: 6 }, (_, i) => ({
    id: `j${i}`,
    title: i < 2 ? `Apollo Routine ${i}` : `Other Routine ${i}`,
    brief: i < 2 ? `Check apollo cluster ${i}` : `Other job ${i}`,
    repeat: 'daily',
    type: 'researcher',
  }));

  const registry = {
    apollo: { label: 'apollo', aliases: ['apollo', 'аполо', 'アポロ'] },
    misc: { label: 'misc', aliases: ['misc'] },
  };
  const entries = {};
  for (let i = 0; i < 15; i++) {
    entries[`fact:f${i}`] = { kind: 'fact', id: `f${i}`, keywords: ['apollo'], context: `Apollo context #${i}` };
  }
  for (let i = 0; i < 3; i++) {
    entries[`skill:apollo-skill-${i}`] = {
      kind: 'skill',
      id: `apollo-skill-${i}`,
      keywords: ['apollo'],
      project: 'Apollo',
      paths: [`scripts/apollo-${i}.sh`],
      howToSummary: `Run apollo skill ${i}`,
    };
  }
  for (let i = 0; i < 2; i++) {
    entries[`job:j${i}`] = {
      kind: 'job',
      id: `j${i}`,
      keywords: ['apollo'],
      why: `Apollo check ${i}`,
      when: '08:00',
      frequency: 'daily',
      service: 'researcher',
      accounts: ['local'],
      access: 'active',
    };
  }
  // Q3: add filler distractor subjects so 'apollo' (20 entries) sits under the unconditional 5% explicit-keyword ceiling.
  for (let i = 0; i < 390; i++) {
    const kw = `afill${i}`;
    registry[kw] = { label: kw, aliases: [kw] };
    entries[`fact:afill${i}`] = { kind: 'fact', id: `afill${i}`, keywords: [kw], context: `Filler ${i}` };
  }

  // Test English query AND non-Latin alias queries (Cyrillic & Katakana data aliases — zero hardcoded language code).
  for (const query of ['apollo status', 'аполо статус', 'アポロ status', 'apollo check']) {
    const out = knowledge.assembleKnowledge({
      text: query,
      registry,
      entries,
      facts,
      skills,
      jobs,
      uncapped: true,
    });
    assert.ok(out.active.includes('apollo'), `T07(${query}): apollo keyword must trigger`);
    // All 15 facts, 3 skills, and 2 jobs = 20 items MUST appear — ZERO silently dropped by 40-fact or 12-card cap!
    for (let i = 0; i < 15; i++) {
      assert.ok(out.factIds.includes(`f${i}`) && out.text.includes(`f${i}:`), `T07(${query}): apollo fact f${i} must appear (never cut by 12-card/40-fact cap)`);
    }
    for (let i = 0; i < 3; i++) {
      assert.ok(out.text.includes(`apollo-skill-${i}`), `T07(${query}): apollo skill ${i} must appear`);
    }
    for (let i = 0; i < 2; i++) {
      assert.ok(out.text.includes(`j${i}:`), `T07(${query}): apollo job j${i} must appear`);
    }
  }
  // Exact match only (Q2=B): prefix-similar token "apollonian" must NOT false-trigger "apollo".
  const prefixNoHit = knowledge.assembleKnowledge({
    text: 'apollonian check',
    registry,
    entries,
    facts,
    skills,
    jobs,
    uncapped: true,
  });
  assert.ok(!prefixNoHit.active.includes('apollo'), 'T07(exact-only): "apollonian check" must NOT match "apollo"');

  // D4: Broad keyword exceeding 2,500 tokens loads EVERY item as compact 1-line cards (never drops) + emits splitHint!
  const megaFacts = Array.from({ length: 120 }, (_, i) => ({
    id: `mf${i}`,
    text: `Platform architecture detail number ${i}: comprehensive operational specification for subsystem ${i} with full provenance and safety invariants`,
    memoryType: 'history',
    keywords: ['platform'],
    context: `Subsystem ${i} specification context`,
    createdAt: 2000 + i,
  }));
  const megaEntries = Object.fromEntries([
    ...megaFacts.map((f) => [
      `fact:${f.id}`,
      { kind: 'fact', id: f.id, keywords: ['platform'], context: f.context },
    ]),
    // Q3: add filler distractor subjects so 'platform' (120 entries) sits under the unconditional 5% ceiling.
    ...Array.from({ length: 2300 }, (_, i) => [
      `fact:pfill${i}`,
      { kind: 'fact', id: `pfill${i}`, keywords: [`pfill${i}`], context: `Filler ${i}` },
    ]),
  ]);
  const megaOut = knowledge.assembleKnowledge({
    text: 'platform overview',
    registry: { platform: { label: 'platform', aliases: ['platform'] } },
    entries: megaEntries,
    facts: megaFacts,
    skills: [],
    jobs: [],
    uncapped: true,
    baseFacts: [],
  });
  assert.equal(megaOut.factIds.length, 120, 'T07(D4): ALL 120 mega-keyword facts loaded, zero dropped');
  assert.ok(megaOut.splitHint && /split/i.test(megaOut.splitHint), 'T07(D4): >2,500-token keyword emits panel split hint');

  // Off-switch: legacy40 mode restores 12-card cap cleanly.
  const legacyOut = knowledge.assembleKnowledge({
    text: 'platform overview',
    registry: { platform: { label: 'platform', aliases: ['platform'] } },
    entries: megaEntries,
    facts: megaFacts,
    skills: [],
    jobs: [],
    uncapped: false,
    baseFacts: [],
  });
  assert.ok(legacyOut.factIds.length <= 12, `T07(legacy40): legacy mode caps cards at 12 (got ${legacyOut.factIds.length})`);

  // D2: Verify ctxtrigger.mjs contains zero language-specific regexes or hardcoded non-Latin characters.
  const trigSrc = fs.readFileSync(path.join(sidecarDir, 'ctxtrigger.mjs'), 'utf8');
  assert.doesNotMatch(trigSrc, /[\u0400-\u04ff]/, 'T07(D2): ctxtrigger.mjs contains zero Cyrillic literals');
  assert.doesNotMatch(trigSrc, /bulgarian|cyrillic/i, 'T07(D2): ctxtrigger.mjs contains zero language-specific code');

  console.log('T07 pass: 15 facts + 3 skills + 2 jobs all loaded uncapped across English/Unicode/prefix, >2500-tok splitHint emitted, zero language-specific code');
}

// B8: latestActivity log churn on a running agent must NOT change #work prompt signature.
function testB8StableWorkSignatureIgnoresLatestActivityChurn() {
  assert.equal(typeof agentmonitor.stableWorkSignature, 'function', 'B8: agentmonitor exports stableWorkSignature');
  const a1 = [{ id: 'ag1', source: 'external', state: 'running', active: true, needsAttention: false, latestActivity: 'compiling file 1/200...' }];
  const a2 = [{ id: 'ag1', source: 'external', state: 'running', active: true, needsAttention: false, latestActivity: 'compiling file 142/200...' }];
  const a3 = [{ id: 'ag1', source: 'external', state: 'failed', active: false, needsAttention: true, latestActivity: 'exit code 1' }];

  assert.equal(
    agentmonitor.stableWorkSignature(a1),
    agentmonitor.stableWorkSignature(a2),
    'B8: changing latestActivity on steady running agent must NOT change #work signature',
  );
  assert.notEqual(
    agentmonitor.stableWorkSignature(a1),
    agentmonitor.stableWorkSignature(a3),
    'B8: actual state change (running -> failed) MUST change #work signature',
  );
  console.log('B8 pass: #work signature ignores volatile latestActivity churn and reacts to state changes');
}

// Helper: execute real showcase/panel/panel.js in a minimal DOM harness and inspect rendered text.
function renderRealPanel(statePatch, tabName = 'memory') {
  const byId = new Map();
  class FakeEl {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.attrs = new Map();
      this.listeners = new Map();
      this.className = '';
      this._id = '';
      this.textContent = '';
      this.hidden = false;
      this.style = { setProperty() {} };
      this.dataset = {};
      this.classList = {
        _set: new Set(),
        add: (...xs) => xs.forEach((x) => this.classList._set.add(x)),
        remove: (...xs) => xs.forEach((x) => this.classList._set.delete(x)),
        toggle: (x, f) => (f === undefined ? (this.classList._set.has(x) ? this.classList._set.delete(x) : this.classList._set.add(x)) : (f ? this.classList._set.add(x) : this.classList._set.delete(x))),
        contains: (x) => this.classList._set.has(x),
      };
    }
    get id() { return this._id; }
    set id(v) { this._id = String(v); if (this._id) byId.set(this._id, this); }
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'id') this.id = v; }
    removeAttribute(k) { this.attrs.delete(k); }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    addEventListener(ev, fn) { this.listeners.set(ev, fn); }
    append(...kids) {
      for (const k of kids) {
        if (k == null || k === false) continue;
        this.children.push(typeof k === 'string' ? { textContent: k, children: [] } : k);
      }
    }
    replaceChildren(...kids) { this.children = []; this.append(...kids); }
    replaceWith() {}
    remove() {}
    focus() {}
    getClientRects() { return [{ width: 100, height: 20 }]; }
    getBoundingClientRect() { return { top: 0, left: 0, width: 600, height: 400 }; }
    querySelectorAll() { return []; }
    querySelector() { return null; }
    closest() { return { scrollTop: 0 }; }
    get scrollTop() { return 0; }
    set scrollTop(_) {}
    get offsetHeight() { return 20; }
    get clientHeight() { return 400; }
    get scrollHeight() { return 200; }
  }
  const body = new FakeEl('body');
  const root = new FakeEl('main'); root.id = 'page';
  const nav = new FakeEl('nav'); nav.id = 'nav';
  const note = new FakeEl('div'); note.id = 'note';
  const hdr = new FakeEl('div'); hdr.id = 'hdr';
  const ver = new FakeEl('span'); ver.id = 'ver';
  const foot = new FakeEl('div'); foot.id = 'foot';
  const content = new FakeEl('div'); content.id = 'content';
  const title = new FakeEl('h1'); title.id = 'title';
  const doc = {
    body,
    documentElement: new FakeEl('html'),
    activeElement: null,
    createElement: (t) => new FakeEl(t),
    getElementById: (id) => {
      if (!byId.has(id)) { const n = new FakeEl('div'); n.id = id; }
      return byId.get(id);
    },
    querySelector: () => new FakeEl('div'),
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  const win = {
    document: doc,
    location: { search: '' },
    __TAURI__: { core: { invoke: async () => null } },
    addEventListener: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    navigator: { clipboard: { writeText: async () => {} } },
    fetch: async () => ({ json: async () => ({ updates: [] }) }),
    URLSearchParams,
    setTimeout: (fn) => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    console,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Set,
    Map,
    RegExp,
    Number,
    String,
    Boolean,
    Promise,
    Error,
  };
  win.window = win;
  win.globalThis = win;
  const ctx = vm.createContext(win);
  vm.runInContext(fs.readFileSync(PANEL_JS, 'utf8'), ctx, { filename: 'panel.js' });

  const baseState = {
    version: '0.2.12',
    status: { state: 'ready', line: 'Ready' },
    update: { available: null, checking: false, result: null },
    name: 'JARVIS',
    look: 'jarvis',
    looks: [['jarvis', 'JARVIS']],
    size: 'default',
    sizes: [['default', 'Default']],
    providers: [],
    localServers: [],
    facts: [],
    rules: [],
    ruleStatus: { count: 0, cap: 30, tokens: 0, tokenCap: 2500, over: false },
    reviewQueue: [],
    jobs: [],
    connections: [],
    memorySinks: [],
    skills: [],
    commitments: [],
    recent: [],
    learnSkills: false,
    learnFacts: true,
    ctxLayers: true,
    keywordSplitHint: null,
    tab: tabName,
    ...statePatch,
  };
  win.__panel({ kind: 'state', state: baseState });
  const collectText = (node) => {
    if (!node) return '';
    const own = typeof node.textContent === 'string' ? node.textContent : '';
    const kids = Array.isArray(node.children) ? node.children.map(collectText).join('\n') : '';
    return [own, kids].filter(Boolean).join('\n');
  };
  return {
    text: [...byId.values()].map(collectText).join('\n'),
    byId,
  };
}

// S08-W1 (S08-A): panel.js visibly renders state.keywordSplitHint with keyword and item count on the Memory page.
function testS08W1PanelRendersKeywordSplitHint() {
  const hint = 'Broad keyword(s) (platform) loaded 120 compact cards (~3200 tokens). Consider splitting into narrower keywords.';
  const rendered = renderRealPanel({ keywordSplitHint: hint }, 'memory');
  assert.ok(rendered.text.includes('platform'), `S08-W1: panel.js Memory page must display broad keyword name, got:\n${rendered.text.slice(0, 400)}`);
  assert.ok(rendered.text.includes('120'), `S08-W1: panel.js Memory page must display loaded item count (120)`);
  assert.match(rendered.text, /split/i, 'S08-W1: panel.js Memory page must display split-keyword hint');

  const noHint = renderRealPanel({ keywordSplitHint: null }, 'memory');
  assert.ok(!noHint.byId.has('keyword-split-hint') || !noHint.text.includes('Consider splitting'), 'S08-W1: no split hint shown when keywordSplitHint is null');
  console.log('S08-W1 pass: real panel.js renders keywordSplitHint with keyword and item count');
}

// S08-W2 (S08-B): Per-section memory signatures resend ONLY changed sections and use stableWorkSignature for #work
// so ticking timestamps / latestActivity churn does NOT resend unchanged sections or #work.
async function testS08W2PerSectionSignaturesAndStableWorkInSidekick() {
  const ctxlayers = await import(modUrl('ctxlayers.mjs'));
  assert.equal(typeof ctxlayers.composeMemorySections, 'function', 'S08-W2: ctxlayers exports composeMemorySections');

  const workSig1 = agentmonitor.stableWorkSignature([
    { id: 'r1', source: 'external', state: 'running', active: true, needsAttention: false, latestActivity: 'tick 04:01' },
  ]);
  const workSig2 = agentmonitor.stableWorkSignature([
    { id: 'r1', source: 'external', state: 'running', active: true, needsAttention: false, latestActivity: 'tick 04:09' },
  ]);
  assert.equal(workSig1, workSig2, 'S08-W2: stableWorkSignature ignores timestamp/latestActivity churn');

  const turn1 = ctxlayers.composeMemorySections([
    { key: 'core', label: 'Core memory', text: 'Core identity: Xel\nRule: Always test.' },
    { key: 'working', label: 'Working set', text: '- w1: Finish S08' },
    { key: 'knowledge', label: 'Knowledge', text: '- f1: Node 22 runtime' },
    { key: 'work', label: 'Agents & work', text: 'External run r1: tick 04:01', sigInput: workSig1 },
  ], null);
  assert.deepEqual(turn1.changedKeys.sort(), ['core', 'knowledge', 'work', 'working'], 'S08-W2: first turn sends all non-empty sections');
  assert.ok(turn1.block.includes('Core identity: Xel'), 'S08-W2: turn 1 includes core');
  assert.ok(turn1.block.includes('External run r1: tick 04:01'), 'S08-W2: turn 1 includes work');

  // Turn 2: ONLY knowledge changes, AND work's display text has new timestamp while workSig stays identical!
  const turn2 = ctxlayers.composeMemorySections([
    { key: 'core', label: 'Core memory', text: 'Core identity: Xel\nRule: Always test.' },
    { key: 'working', label: 'Working set', text: '- w1: Finish S08' },
    { key: 'knowledge', label: 'Knowledge', text: '- f1: Node 22 runtime\n- f2: Tauri 2 desktop' },
    { key: 'work', label: 'Agents & work', text: 'External run r1: tick 04:09', sigInput: workSig2 },
  ], turn1.nextSigs);
  assert.deepEqual(turn2.changedKeys, ['knowledge'], `S08-W2: ONLY changed section (knowledge) must resend, got: ${JSON.stringify(turn2.changedKeys)}`);
  assert.ok(turn2.block.includes('Tauri 2 desktop'), 'S08-W2: turn 2 includes updated knowledge section');
  assert.ok(!turn2.block.includes('Core identity: Xel'), 'S08-W2: turn 2 omits unchanged core section');
  assert.ok(!turn2.block.includes('Finish S08'), 'S08-W2: turn 2 omits unchanged working section');
  assert.ok(!turn2.block.includes('tick 04:09'), 'S08-W2: turn 2 omits #work because stableWorkSignature did not change');

  // Turn 3: Nothing changes (except work timestamp) -> empty delta block!
  const turn3 = ctxlayers.composeMemorySections([
    { key: 'core', label: 'Core memory', text: 'Core identity: Xel\nRule: Always test.' },
    { key: 'working', label: 'Working set', text: '- w1: Finish S08' },
    { key: 'knowledge', label: 'Knowledge', text: '- f1: Node 22 runtime\n- f2: Tauri 2 desktop' },
    { key: 'work', label: 'Agents & work', text: 'External run r1: tick 04:15', sigInput: workSig2 },
  ], turn2.nextSigs);
  assert.deepEqual(turn3.changedKeys, [], 'S08-W2: zero sections resend when only timestamps changed');
  assert.equal(turn3.block, '', 'S08-W2: empty block when no section changed');

  // Verify production sidekick.mjs wires composeMemorySections + agentMonitor.workSignature() in withLive/livePrompt.
  const skSrc = fs.readFileSync(SIDEKICK, 'utf8');
  assert.match(skSrc, /composeMemorySections\(/, 'S08-W2: sidekick.mjs withLive uses per-section composeMemorySections()');
  assert.match(skSrc, /agentMonitor\.workSignature\(\)/, 'S08-W2: sidekick.mjs wires agentMonitor.workSignature() (stableWorkSignature) for #work');
  console.log('S08-W2 pass: per-section signatures resend only changed sections and use stableWorkSignature for #work in production');
}

try {
  testT07UncappedKeywordTriangleAndGenericUnicodeTrigger();
  testB8StableWorkSignatureIgnoresLatestActivityChurn();
  testS08W1PanelRendersKeywordSplitHint();
  await testS08W2PerSectionSignaturesAndStableWorkInSidekick();
  console.log('ctx-trigger tests: all passed');
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}

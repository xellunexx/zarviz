// Codemap generator tests. Run one: node test/codemap.test.mjs --only CM-T01
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSON_BUDGET, buildCodemap, cardText, collectVerification, findMatchingBrace, verifyCodemap } from '../codemap.mjs';

const TESTS = new Map();
const test = (id, fn) => TESTS.set(id, fn);
const slash = (p) => p.split(path.sep).join('/');
const tmpdir = (name) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), name)));
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function tempRepo(name = 'jarvis-codemap-') {
  const repo = tmpdir(name);
  git(repo, 'init', '-b', 'main');
  return repo;
}
function write(repo, rel, text) {
  const file = path.join(repo, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}
function commitAll(repo, message = 'fixture') {
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', message);
}

test('CM-T00', async () => {
  const repo = tempRepo();
  write(repo, 'a.mjs', 'export function alpha() { return 1; }\n');
  write(repo, 'dist/generated.mjs', 'export function ignoredDist() {}\n');
  write(repo, '.env', 'TOKEN=abc\n');
  write(repo, 'node_modules/pack/index.mjs', 'export function ignoredPackage() {}\n');
  commitAll(repo);
  const out = path.join(repo, 'out-map');
  const r = await buildCodemap({ repo, outDir: out });
  assert.equal(r.mismatches.length, 0);
  assert.ok(r.map.files['a.mjs'], 'the real module is mapped');
  assert.ok(!r.map.files['dist/generated.mjs'], 'generated output is ignored');
  assert.ok(!r.map.files['.env'], 'secrets-shaped files are ignored');
  assert.ok(!r.map.files['node_modules/pack/index.mjs'], 'dependencies are ignored');
  assert.ok(fs.existsSync(path.join(out, r.sha7, 'codemap.json')));
  assert.ok(fs.existsSync(path.join(out, 'latest.json')));
});

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
let realMapRun = null;
async function realBuild() {
  if (!realMapRun) {
    const out = tmpdir('jarvis-codemap-real-');
    realMapRun = await buildCodemap({ repo: repoRoot, outDir: out, write: true });
    realMapRun.out = out;
  }
  return realMapRun;
}
// Independent source readers for codemap parity (T2 / H4 / R-HONEST #1):
// Derive exact expected sets directly from repo sources without hard-coded counts or calling codemap.mjs's scanners.
function cmCanStartRegex(src, slashIdx) {
  let j = slashIdx - 1;
  while (j >= 0 && /\s/.test(src[j])) j--;
  if (j < 0) return true;
  if ('([{:;,=!&|?+-*%^~<>'.includes(src[j])) return true;
  const word = /[A-Za-z_$][\w$]*$/.exec(src.slice(Math.max(0, j - 15), j + 1))?.[0];
  return word === 'return' || word === 'case' || word === 'throw' || word === 'typeof' || word === 'void' || word === 'in' || word === 'of';
}
function cmSkipRegex(src, start) {
  let i = start + 1, inClass = false;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) { i++; while (i < src.length && /[a-z]/i.test(src[i])) i++; return i; }
    else if (ch === '\n') return start + 1;
    i++;
  }
  return i;
}
function cmSkipTemplate(src, start) {
  let i = start + 1;
  while (i < src.length) {
    if (src[i] === '\\') { i += 2; continue; }
    if (src[i] === '`') return i + 1;
    if (src[i] === '$' && src[i + 1] === '{') {
      const end = cmFindBlockEnd(src, i + 1);
      if (end < 0) return src.length;
      i = end + 1;
      continue;
    }
    i++;
  }
  return src.length;
}
function cmFindBlockEnd(src, openIdx) {
  let depth = 0, i = openIdx;
  while (i < src.length) {
    const ch = src[i], nx = src[i + 1];
    if (ch === '/' && nx === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (ch === '/' && nx === '*') { i += 2; while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++; i += 2; continue; }
    if (ch === '/' && cmCanStartRegex(src, i)) { i = cmSkipRegex(src, i); continue; }
    if (ch === "'" || ch === '"') { const q = ch; i++; while (i < src.length && src[i] !== q) { if (src[i] === '\\') i++; i++; } i++; continue; }
    if (ch === '`') { i = cmSkipTemplate(src, i); continue; }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return i; }
    i++;
  }
  return -1;
}
function independentToolNames() {
  const files = execFileSync('git', ['ls-files', 'showcase/tauri/sidecar/*.mjs'], { cwd: repoRoot, encoding: 'utf8' })
    .trim().split('\n').filter((x) => x && !x.includes('/test/'));
  const found = [];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(repoRoot, ...rel.split('/')), 'utf8');
    for (let i = 0; i < src.length; i++) {
      const ch = src[i], nx = src[i + 1];
      if (ch === '/' && nx === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
      if (ch === '/' && nx === '*') { i += 2; while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++; i++; continue; }
      if (ch === '/' && cmCanStartRegex(src, i)) { i = cmSkipRegex(src, i) - 1; continue; }
      if (ch === "'" || ch === '"') { const q = ch; i++; while (i < src.length && src[i] !== q) { if (src[i] === '\\') i++; i++; } continue; }
      if (ch === '`') { i = cmSkipTemplate(src, i) - 1; continue; }
      if (ch !== '{') continue;
      const end = cmFindBlockEnd(src, i);
      if (end <= i) continue;
      const chunk = src.slice(i + 1, end);
      const keys = new Set();
      let nm = null, d = 0, p = 0, b = 0;
      for (let k = 0; k < chunk.length; k++) {
        const c = chunk[k], c2 = chunk[k + 1];
        if (c === '/' && c2 === '/') { while (k < chunk.length && chunk[k] !== '\n') k++; continue; }
        if (c === '/' && c2 === '*') { k += 2; while (k < chunk.length && !(chunk[k] === '*' && chunk[k + 1] === '/')) k++; k++; continue; }
        if (c === '/' && cmCanStartRegex(chunk, k)) { k = cmSkipRegex(chunk, k) - 1; continue; }
        if (c === "'" || c === '"') { const q = c; k++; while (k < chunk.length && chunk[k] !== q) { if (chunk[k] === '\\') k++; k++; } continue; }
        if (c === '`') { k = cmSkipTemplate(chunk, k) - 1; continue; }
        if (c === '{') d++; else if (c === '}') d--;
        else if (c === '(') p++; else if (c === ')') p--;
        else if (c === '[') b++; else if (c === ']') b--;
        else if (d === 0 && p === 0 && b === 0) {
          const km = /^(name|parameters|execute)\s*:/.exec(chunk.slice(k));
          if (km && (k === 0 || /[\s,{]/.test(chunk[k - 1]))) {
            keys.add(km[1]);
            if (km[1] === 'name') {
              const vm = /^name\s*:\s*['"]([a-z][a-z0-9_-]+)['"]/.exec(chunk.slice(k));
              if (vm) nm = vm[1];
            }
          }
        }
      }
      if (nm && keys.has('name') && keys.has('parameters') && keys.has('execute')) found.push(nm);
    }
  }
  return found.sort();
}
function independentTauriCommands() {
  const mainRs = fs.readFileSync(path.join(repoRoot, 'showcase', 'tauri', 'src-tauri', 'src', 'main.rs'), 'utf8');
  const m = /tauri::generate_handler!\s*\[([\s\S]*?)\]/.exec(mainRs);
  assert.ok(m, 'main.rs must contain tauri::generate_handler![...]');
  return m[1].split(',').map((s) => s.replace(/\/\/[^\n]*/g, '').trim()).filter(Boolean).sort();
}
function independentOnMenuIds() {
  const sk = fs.readFileSync(path.join(repoRoot, 'showcase', 'tauri', 'sidecar', 'sidekick.mjs'), 'utf8');
  const om = /\basync\s+function\s+onMenu\s*\([^)]*\)\s*\{/.exec(sk);
  assert.ok(om, 'sidekick.mjs must define async function onMenu(...)');
  const openIdx = om.index + om[0].length - 1;
  const closeIdx = cmFindBlockEnd(sk, openIdx);
  assert.ok(closeIdx > openIdx, 'onMenu body must have balanced braces');
  const body = sk.slice(openIdx + 1, closeIdx);
  const out = [];
  for (const line of body.split(/\r?\n/)) {
    for (const m of line.matchAll(/(?<!\.)\bid\s*={2,3}\s*['"]([^'"]+)['"]/g)) {
      const pre = line.slice(0, m.index);
      if (!/\.\s*$/.test(pre) && !/typeof\s+(?:[\w$.()\[\]]+\s*)?$/.test(pre.slice(-30))) out.push(m[1]);
    }
    for (const m of line.matchAll(/(?<!\.)\bid\.startsWith\(\s*['"]([^'"]+)['"]/g)) {
      const pre = line.slice(0, m.index);
      if (!/\.\s*$/.test(pre)) out.push(`${m[1]}*`);
    }
  }
  return out.sort();
}
const SLICE_TOOLS = ['working_set', 'ctx_source', 'ship_brief', 'list_keywords'];
const assertToolInventory = (map) => {
  const expectedTools = independentToolNames();
  const actualTools = map.tools.map((t) => t.name).sort();
  for (const name of SLICE_TOOLS) assert.ok(actualTools.includes(name), `deliberate tool ${name} is mapped`);
  assert.deepEqual(actualTools, expectedTools, 'mapped tool set must exactly match declared sidecar tool objects');
  assert.equal(map.tools.length, expectedTools.length, 'mapped tool count must match declared sidecar tool count');
};
const base = (p) => slash(p).split('/').pop();
const edgeHas = (map, kind, a, b) => map.edges.some((e) => e[0] === kind && e[1] === base(a) && e[2] === base(b));
const sourceLines = (rel) => fs.readFileSync(path.join(repoRoot, ...rel.split('/')), 'utf8').split(/\r?\n/);
const uniqueSourceLine = (rel, anchor, label) => {
  const lines = sourceLines(rel);
  const hits = [];
  lines.forEach((text, i) => {
    const match = anchor instanceof RegExp ? anchor.test(text) : text.includes(anchor);
    if (match) hits.push(i + 1);
  });
  assert.equal(hits.length, 1, `${label} anchor must match exactly one line (${hits.length})`);
  return { line: hits[0], lines };
};

test('CM-T01', async () => {
  const r = await realBuild();
  const rows = execFileSync('git', ['ls-files', 'showcase/tauri/sidecar/*.mjs'], { cwd: repoRoot, encoding: 'utf8' }).trim().split('\n').filter((x) => x && !x.includes('/test/'));
  const seen = new Set(r.map.symbols.map((s) => `${s.file}:${s.line}`));
  const missing = [];
  let exportLines = 0;
  for (const rel of rows) {
    const text = fs.readFileSync(path.join(repoRoot, ...rel.split('/')), 'utf8');
    text.split(/\r?\n/).forEach((line, i) => {
      if (/^export\s+(?:async\s+)?(?:function|const|let|class)\s+|^export\s*\{/.test(line)) {
        exportLines++;
        if (!seen.has(`${rel}:${i + 1}`)) missing.push(`${rel}:${i + 1}`);
      }
    });
  }
  assert.deepEqual(missing, [], `unmapped export lines (${missing.length}/${exportLines})`);
  assertToolInventory(r.map);
  const expectedTauri = independentTauriCommands();
  assert.deepEqual(r.map.boundary.tauriCommands.map((x) => x.name).sort(), expectedTauri, 'mapped tauri commands must match main.rs generate_handler!');
  assert.equal(r.map.boundary.tauriCommands.length, expectedTauri.length);
  const tests = execFileSync('git', ['ls-files', 'showcase/tauri/sidecar/test/*.test.mjs'], { cwd: repoRoot, encoding: 'utf8' }).trim().split('\n').filter(Boolean);
  const missingLinks = [];
  for (const rel of tests) {
    const text = fs.readFileSync(path.join(repoRoot, ...rel.split('/')), 'utf8');
    const specs = [...text.matchAll(/(?:from\s+|import\s*\(\s*)['"](\.\.\/[^'"]+\.mjs)['"]/g)].map((m) => m[1]);
    for (const spec of new Set(specs)) {
      const target = slash(path.posix.normalize(path.posix.join('showcase/tauri/sidecar/test', spec)));
      if (r.map.files[target] && !edgeHas(r.map, 'test', rel, target)) missingLinks.push(`${rel}→${target}`);
    }
  }
  assert.deepEqual(missingLinks, []);
});

test('CM-T02', async () => {
  const r = await realBuild();
  assertToolInventory(r.map);
  for (const t of r.map.tools) {
    assert.match(t.name, /^[a-z][a-z0-9_-]*$/);
    assert.ok(t.parameters > t.line, `${t.name} has parameters after its name line`);
    assert.ok(t.exec >= t.parameters, `${t.name} has execute with or after parameters`);
  }
  const badFiles = ['capabilities.mjs', 'speaker.mjs', 'secondbrain.mjs', 'intro.mjs', 'gemini.mjs'];
  assert.deepEqual(r.map.tools.filter((t) => badFiles.some((x) => t.file.endsWith(x))), []);
  assert.ok(!r.map.tools.some((t) => t.file.endsWith('sidekick.mjs') && ['gemini', 'claude', 'devin'].includes(t.name)));
});

test('CM-T03', async () => {
  const r = await realBuild();
  assert.equal(r.mismatches.length, 0, JSON.stringify(r.mismatches.slice(0, 5)));
  const v = verifyCodemap({ repo: repoRoot, outDir: r.out });
  assert.ok(v.total > 1000, `real cited-line verification is non-vacuous (${v.total})`);
  assert.deepEqual(v.misses.slice(0, 3), []);
  assert.equal(v.ok, true);
});

test('CM-T04', async () => {
  const r = await realBuild();
  assert.equal(r.map.version, 1);
  assert.ok(Buffer.byteLength(r.outputs['index.md']) <= 4096);
  // Budget raised to JSON_BUDGET (512 KiB) for S04-S12 canonical context-layer modules.
  assert.ok(Buffer.byteLength(r.outputs['codemap.json']) <= JSON_BUDGET);
  for (const [name, text] of Object.entries(r.outputs)) if (name.startsWith('cards/')) assert.ok(Buffer.byteLength(text) <= 8192, `${name} over budget`);
  for (const key of ['files', 'symbols', 'tools', 'stores', 'boundary', 'config', 'edges', 'safetyCore', 'commands']) assert.ok(key in r.map, `${key} missing`);
  const json = JSON.parse(r.outputs['codemap.json']);
  assert.equal(json.version, 1);
  assert.ok(json.tools.length > 0 && json.symbols.length > 0);
});

test('CM-T06', async () => {
  const repo = tempRepo();
  write(repo, 'a.mjs', 'export function alpha() { return 1; }\n');
  commitAll(repo);
  const out = tmpdir('jarvis-codemap-out-');
  const a = await buildCodemap({ repo, outDir: out, builtAt: 111 });
  const b = await buildCodemap({ repo, outDir: out, builtAt: 222 });
  const strip = (s) => s.replace(/"builtAt":\d+/g, '"builtAt":0');
  assert.equal(strip(a.outputs['codemap.json']), strip(b.outputs['codemap.json']));
  assert.equal(strip(a.outputs['index.md']), strip(b.outputs['index.md']));
  await Promise.all([
    buildCodemap({ repo, outDir: out, builtAt: 333 }),
    buildCodemap({ repo, outDir: out, builtAt: 444 }),
  ]);
  const latest = JSON.parse(fs.readFileSync(path.join(out, 'latest.json'), 'utf8'));
  const dir = path.join(out, latest.dir);
  assert.ok(fs.existsSync(path.join(dir, 'codemap.json')));
  assert.ok(fs.existsSync(path.join(dir, 'index.md')));
  assert.ok(fs.readdirSync(path.join(dir, 'cards')).length > 0);
});

test('CM-T07', async () => {
  const repo = tempRepo();
  const file = write(repo, 'a.mjs', 'export function alpha() { return 1; }\n');
  commitAll(repo);
  const out = path.join(repo, 'out-map');
  const first = await buildCodemap({ repo, outDir: out });
  assert.ok(first.ms <= 3000, `full build ${Math.round(first.ms)} ms`);
  fs.writeFileSync(file, 'export function alpha() { return 2; }\nexport const beta = 2;\n');
  const second = await buildCodemap({ repo, outDir: out });
  assert.ok(second.ms <= 500, `incremental-shape build ${Math.round(second.ms)} ms`);
  const real = await realBuild();
  const t0 = performance.now();
  const card = cardText({ repo: repoRoot, outDir: real.out, query: 'memory' });
  const ms = performance.now() - t0;
  assert.ok(ms <= 100, `card lookup ${Math.round(ms)} ms`);
  const samples = [];
  for (let i = 0; i < 5; i++) {
    const warm0 = performance.now();
    cardText({ repo: repoRoot, outDir: real.out, query: 'memory' });
    samples.push(performance.now() - warm0);
  }
  const median = [...samples].sort((a, b) => a - b)[2];
  assert.ok(median <= 100, `warm card lookup median ${Math.round(median)} ms (${samples.map((x) => Math.round(x)).join(',')})`);
  assert.match(card, /^## card: memory/m);
});

test('CM-T08', async () => {
  const repo = tempRepo();
  write(repo, 'a.mjs', '// fixture\nexport function alpha() { return 1; }\n');
  write(repo, 'secret.mjs', 'export const token = "cm-fake-key-123456789";\n');
  commitAll(repo);
  const out = path.join(repo, 'out-map');
  const reads = [];
  const oldRead = fs.readFileSync;
  fs.readFileSync = function (p, ...args) { reads.push(String(p)); return oldRead.call(fs, p, ...args); };
  try { await buildCodemap({ repo, outDir: out }); } finally { fs.readFileSync = oldRead; }
  assert.ok(!reads.some((p) => slash(p).toLowerCase().includes('/jarvis/data')), 'read under Jarvis Data');
  const json = fs.readFileSync(path.join(out, JSON.parse(fs.readFileSync(path.join(out, 'latest.json'), 'utf8')).dir, 'codemap.json'), 'utf8');
  assert.ok(!json.includes('cm-fake-key-123456789'), 'planted key leaked into codemap output');
  const { createProjectMap } = await import('../projectmap.mjs');
  const pm = createProjectMap({ repoRoot, cacheFile: path.join(repo, 'pm-cache.json'), dataDir: path.join(repo, 'data'), home: repo });
  const expected = Object.keys(pm.lookup({ section: 'project' }).safetyArchitecture).sort();
  const real = await realBuild();
  assert.deepEqual(real.map.safetyCore.map((x) => x.key).sort(), expected);
  assert.ok(real.map.safetyCore.some((x) => x.path === 'showcase/tauri/sidecar/safety.mjs'));
});

test('CM-T09', async () => {
  const r = await realBuild();
  const panelFile = 'showcase/panel/panel.js';
  const sidekickFile = 'showcase/tauri/sidecar/sidekick.mjs';
  const rustFile = 'showcase/tauri/src-tauri/src/main.rs';
  const panelAct = uniqueSourceLine(panelFile, "state.learnSkills != null ? toggle('Learn skills'", 'panel learnskills act');
  const panel = r.map.boundary.panel.find((x) => x.act === 'learnskills');
  assert.equal(panel?.line, panelAct.line);
  const panelText = panelAct.lines;
  const actHelper = uniqueSourceLine(panelFile, "const act = (id, away = false) => { if (away) hide(); send({ type: 'menu', id }); };", 'panel act helper');
  const sendHelper = uniqueSourceLine(panelFile, "const send = (msg) => invoke('sidecar_send', { msg }).catch(() => {});", 'panel send helper');
  assert.match(panelText[actHelper.line - 1], /\bact\b/, 'panel.js act helper');
  assert.match(panelText[sendHelper.line - 1], /\bsend\b/, 'panel.js send helper');
  const tauriLine = uniqueSourceLine(rustFile, /^fn sidecar_send\(app: AppHandle, msg: Value\) \{$/, 'tauri sidecar_send');
  const tauri = r.map.boundary.tauriCommands.find((x) => x.name === 'sidecar_send');
  assert.equal(tauri?.line, tauriLine.line);
  const stdinLine = uniqueSourceLine(sidekickFile, "if (m.type === 'menu') onMenu(m.id, m.via).catch((e) => console.error('menu', e));", 'stdin menu dispatch');
  const stdin = r.map.boundary.stdin.find((x) => x.type === 'menu');
  assert.equal(stdin?.line, stdinLine.line);
  const onMenuLine = uniqueSourceLine(sidekickFile, /^async function onMenu\(id, via\) \{$/, 'onMenu function');
  assert.ok(r.map.internals.some((x) => x.name === 'onMenu' && x.line === onMenuLine.line));
  const learnskillsLine = uniqueSourceLine(sidekickFile, "else if (id === 'learnskills') { config.learnSkills = !resolveCaptureSwitches(config).learnSkills; saveConfig(); if (!config.learnSkills) dropLearn(); menu(); panel(); }", 'learnskills menu id');
  const menu = r.map.boundary.menu.find((x) => x.id === 'learnskills');
  assert.equal(menu?.line, learnskillsLine.line);
  assert.equal(menu?.handler, 'onMenu');
  assert.ok(menu.config.includes('learnSkills'));
  // D3 split (Q1=A / C3): fact learning reads only resolveCaptureSwitches(config).learnFacts; skill learning reads only .learnSkills.
  const d3Anchors = [
    ['fold', "const learned = await learnFacts(out.facts, { source: sourceForMessages(s, folded), why: 'fold' });"],
    ['learnFacts', 'const factOn = resolveCaptureSwitches(config).learnFacts;'],
    ['memory', 'const got = out ? await learnFacts(out.facts, { source: sourceForMessages(s, messages), why }) : [];'],
    ['queue source gate', "if (!mayQueueSource({ byVoice: !!meta.byVoice, text: meta.text ?? '', on: resolveCaptureSwitches(config).learnSkills })) {"],
    ['run gate', 'if (!p || !config.model || !resolveCaptureSwitches(config).learnSkills) return;'],
    ['shouldLearn', 'learnAfter = !config.lite && shouldLearn({ on: resolveCaptureSwitches(config).learnSkills, okTools: learn.ok, errors: learn.bad, aborted: stalled || controller.signal.aborted, system: !turnWords, saved: learn.saved });'],
  ];
  for (const [label, anchor] of d3Anchors) {
    uniqueSourceLine(sidekickFile, anchor, `D3 capture switch ${label}`);
  }
});

test('CM-T10', async () => {
  const r = await realBuild();
  const tool = (name) => r.map.tools.find((x) => x.name === name);
  const has = (name, call, write = null) => {
    const t = tool(name);
    assert.ok(t, `${name} missing`);
    assert.ok(t.calls.includes(call), `${name} missing call ${call}: ${t.calls.join(',')}`);
    if (write) assert.ok(t.writes.includes(write), `${name} missing write ${write}: ${t.writes.join(',')}`);
  };
  has('remember_fact', 'reviewqueue.mjs#queue', 'pending/facts');
  has('remember_commitment', 'store.mjs#addCommitment', 'memory.json');
  has('forget_fact', 'store.mjs#forgetFact', 'memory.json');
  has('forget_fact', 'knowledge.mjs#removeKnowledgeEntry');
  has('run_agent_policy', 'agentpolicy.mjs#executePolicyLaunch', 'run.json');
  assert.ok(tool('save_skill').calls.includes('reviewqueue.mjs#queue'));
  assert.ok(tool('save_skill').writes.includes('pending/skills'));
  assert.ok(tool('schedule_job').calls.includes('jobs.mjs#addJob'));
  assert.ok(tool('schedule_job').calls.includes('knowledge.mjs#upsertKnowledgeEntry'));
  assert.ok(tool('use_skill').calls.includes('skills.mjs#readSkill'));
  assert.ok(tool('read_file').calls.includes('safety.mjs#checkRead'));
  assert.ok(tool('local_lookup'), 'local_lookup exists');
});

test('CM-T11', async () => {
  const sidecar = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  for (const rel of ['codemap.mjs', 'test/codemap.test.mjs']) {
    const buf = fs.readFileSync(path.join(sidecar, ...rel.split('/')));
    const bad = [];
    buf.forEach((byte, at) => { if (byte < 0x09) bad.push(`${at}:0x${byte.toString(16)}`); });
    assert.deepEqual(bad.slice(0, 5), [], `${rel} contains control bytes that make git treat source as binary`);
  }
});

const storeOf = (map, name) => map.stores.find((x) => x.name === name);
const sourceLine = (rel, line) => fs.readFileSync(path.join(repoRoot, ...rel.split('/')), 'utf8').split(/\r?\n/)[line - 1] ?? '';

test('CM-T12', async () => {
  const r = await realBuild();
  for (const [name, ownerFile] of [['memory.json', 'showcase/tauri/sidecar/store.mjs'], ['jobs.json', 'showcase/tauri/sidecar/jobs.mjs'], ['mcp.json', 'showcase/tauri/sidecar/capabilities.mjs'], ['pending/facts', 'showcase/tauri/sidecar/reviewqueue.mjs'], ['pending/skills', 'showcase/tauri/sidecar/reviewqueue.mjs']]) {
    const st = storeOf(r.map, name);
    assert.ok(st, `${name} missing`);
    assert.equal(st.ownerFile, ownerFile, `${name} owner`);
    const line = Number(String(st.owner).split(':').pop());
    const cited = sourceLine(st.ownerFile, line);
    assert.ok(cited.includes('path.join') && cited.includes(name.split('/').pop()), `${name} owner cites its path definition: ${st.owner}`);
  }
  const verification = collectVerification(r.map);
  for (const name of ['pending/facts', 'pending/skills']) {
    const row = verification.find((x) => x.id === `store-owner:${name}`);
    assert.equal(row?.token, name.split('/').pop(), `verify checks the terminal path token for ${name}`);
  }
  const kinds = new Set(verification.map((x) => x.kind));
  for (const kind of ['store-owner', 'store-writer', 'store-reader', 'config-key', 'edge', 'test-per-module', 'command', 'safety-core']) assert.ok(kinds.has(kind), `verify covers ${kind}`);
});

test('CM-T13', async () => {
  const r = await realBuild();
  assert.ok(!storeOf(r.map, 'mcp.json')?.writers.includes('capabilities.mjs#saveDisk'), 'saveDisk must not write mcp.json');
  assert.ok(!storeOf(r.map, 'logs/facts')?.readers.includes('reviewqueue.mjs#list'), 'reviewqueue list must not read logs/facts');
  assert.ok(!storeOf(r.map, 'pending/facts')?.writers.includes('reviewqueue.mjs#addTombstone'), 'addTombstone must not write pending/facts');
  assert.ok(!storeOf(r.map, 'pending/skills')?.writers.includes('reviewqueue.mjs#addTombstone'), 'addTombstone must not write pending/skills');
  const remember = r.map.tools.find((x) => x.name === 'remember_fact');
  assert.ok(remember?.writes.includes('pending/facts'), `remember_fact writes pending/facts: ${remember?.writes?.join(',')}`);
  assert.ok(storeOf(r.map, 'jobs.json')?.readers.includes('jobs.mjs#load'), 'jobs.json keeps its real reader');
});

test('CM-T14', async () => {
  const r = await realBuild();
  const primitive = new Set(['string', 'number', 'object', 'boolean', 'undefined', 'function']);
  assert.deepEqual(r.map.boundary.menu.filter((x) => primitive.has(x.id.replace(/\*$/, ''))).map((x) => x.id), []);
  assert.deepEqual(r.map.boundary.stdin.filter((x) => primitive.has(x.type)).map((x) => x.type), []);
});

test('CM-T15', async () => {
  const cases = [
    'function f() { const re = /}/; return 1; }',
    'function f() { const re = /\\{/; return 1; }',
    'function f() { const re = /[}]/; return 1; }',
    'function f() { const re = / } /; return 1; }',
    'function f() { const a = b / c / d; return a; }',
    'function f() { const s = `x${ {a:1} }`; return s; }',
  ];
  for (const src of cases) assert.equal(findMatchingBrace(src, src.indexOf('{')), src.lastIndexOf('}'), src);
});

test('CM-T16', async () => {
  const r = await realBuild();
  const boundary = cardText({ repo: repoRoot, outDir: r.out, query: 'learnskills' });
  assert.match(boundary, /panel acts:/);
  assert.match(boundary, /menu ids:/);
  const safety = cardText({ repo: repoRoot, outDir: r.out, query: 'safety-core' });
  assert.match(safety, /safety\.mjs/);
});

test('CM-T17', async () => {
  const r = await realBuild();
  for (const rel of ['showcase/holo/build-kit.mjs', 'showcase/holo/engine.js', 'showcase/holo/presets.js', 'showcase/holo/three-entry.mjs', 'showcase/onboarding/onboarding.js', 'showcase/tauri/sidecar/beats/make.mjs', 'showcase/tauri/src-tauri/build.rs', 'showcase/tauri/src-tauri/voice-win/tests/wake_e2e.rs']) assert.ok(r.map.files[rel], `${rel} mapped`);
  assert.ok(!r.map.files['showcase/holo/three-kit.js'], 'vendored three-kit stays unmapped');
});

const card = (r, q) => cardText({ repo: repoRoot, outDir: r.out, query: q });
test('CM-T18', async () => {
  const r = await realBuild();
  const text = card(r, 'remember_fact');
  assert.match(text, /remember_fact/);
  assert.match(text, /writes:[^\n]*pending\/facts/);
});
test('CM-T19', async () => {
  const r = await realBuild();
  const text = card(r, 'learnskills');
  for (const re of [/panel acts:/, /sidecar_send/, /menu ids:/, /learnskills/, /learnSkills/]) assert.match(text, re);
});
test('CM-T20', async () => {
  const r = await realBuild();
  const text = card(r, 'reviewqueue');
  for (const name of ['knowledge.test.mjs', 'rememberfact.test.mjs', 'reviewqueue.test.mjs']) assert.ok(text.includes(name), `${name} in card`);
});
test('CM-T21', async () => {
  const r = await realBuild();
  assert.match(card(r, 'jobs.json'), /jobs\.json\([^)]*readers:[^)]*jobs\.mjs#load/);
});
test('CM-T22', async () => {
  const r = await realBuild();
  const text = card(r, 'safety-core');
  for (const name of ['safety.mjs', 'selfedit.mjs', 'agentpolicy.mjs', 'ccguard.mjs', 'tools.mjs', 'sidekick.mjs']) assert.ok(text.includes(name), `${name} in safety-core card`);
});

test('CM-T23', async () => {
  const repo = tempRepo();
  write(repo, 'a.mjs', 'export function alpha() { return 1; }\n');
  write(repo, 'secrets.mjs', 'export const legitimate = 1;\n');
  for (const rel of ['secret.key', 'cert.pem', 'credentials.json', 'credentials-prod.json']) write(repo, rel, 'export const hidden = 1;\n');
  commitAll(repo);
  const r = await buildCodemap({ repo, outDir: path.join(repo, 'out-map') });
  for (const rel of ['secret.key', 'cert.pem', 'credentials.json', 'credentials-prod.json']) assert.ok(!r.map.files[rel], `${rel} unreachable`);
  assert.ok(r.map.files['secrets.mjs'], 'source modules named like secrets stay mapped');
});

test('CM-T24', async () => {
  const r = await realBuild();
  const tool = (name) => r.map.tools.find((x) => x.name === name);
  assert.deepEqual(tool('remember_fact')?.writes ?? [], ['pending/facts'], 'remember_fact writes only the facts review substore');
  assert.deepEqual(tool('save_skill')?.writes ?? [], ['pending/skills'], 'save_skill writes only the skills review substore');
  for (const name of ['pending/facts', 'pending/skills']) {
    assert.ok(!storeOf(r.map, name)?.writers.includes('reviewqueue.mjs#createReviewQueue'), `${name} is written by the nested queue function, not the factory`);
  }
});

test('CM-T25', async () => {
  const r = await realBuild();
  const menu = r.map.boundary.menu;
  const outside = menu.filter((x) => x.handler !== 'onMenu').map((x) => `${x.id}@${x.line}:${x.handler}`);
  assert.deepEqual(outside, [], 'menu ids are extracted only inside onMenu or its proven menu delegates');
  const ids = new Set(menu.map((x) => x.id));
  for (const expected of ['show', 'ask', 'stop', 'thoughts', 'new', 'review_confirm_all', 'voicestudio_check', 'desktop_popups']) {
    assert.ok(ids.has(expected), `real onMenu id "${expected}" must be extracted`);
  }
  const expectedMenuIds = independentOnMenuIds();
  assert.deepEqual(menu.map((x) => x.id).sort(), expectedMenuIds, 'mapped onMenu id set must match sidekick.mjs onMenu');
  assert.equal(menu.length, expectedMenuIds.length, 'exact proven onMenu id count must match sidekick.mjs onMenu');
});

test('CM-T26', async () => {
  const source = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
  const cmT07 = /test\('CM-T07'[\s\S]*?\n\}\);/.exec(source)?.[0] ?? '';
  assert.match(cmT07, /const t0 = performance\.now\(\);\s*\r?\n\s*const card = cardText\(\{ repo: repoRoot, outDir: real\.out, query: 'memory' \}\);\s*\r?\n\s*const ms = performance\.now\(\) - t0;\s*\r?\n\s*assert\.ok\(ms <= 100\s*,/, 'CM-T07 keeps the original one cold lookup <=100 ms oracle');
});

test('CM-T27', async () => {
  const r = await realBuild();
  const tool = (name) => r.map.tools.find((x) => x.name === name);
  assert.deepEqual(tool('list_commitments')?.writes ?? [], [], 'read-only expression-body list_commitments must not inherit writes from schedule_job');
  assert.ok(!tool('list_commitments')?.calls.includes('jobs.mjs#addJob'), 'list_commitments must not include schedule_job calls');
  assert.deepEqual(tool('agent_report')?.writes ?? [], [], 'read-only expression-body agent_report must not inherit writes from trailing object literal');
  assert.deepEqual(tool('schedule_job')?.writes ?? [], ['jobs.json'], 'schedule_job still writes jobs.json');
  const toolsCard = card(r, 'tools');
  assert.match(toolsCard, /list_commitments:\d+→exec:\d+(?!\s+writes:)/, 'tools card must not claim writes for list_commitments');

  const repo = tempRepo();
  write(repo, 'store.mjs', "import fs from 'node:fs';\nimport path from 'node:path';\nexport const ITEMS_FILE = path.join(DIR, 'items.json');\nexport function readItems() { return fs.readFileSync(ITEMS_FILE, 'utf8'); }\nexport function saveItem(x) { fs.writeFileSync(ITEMS_FILE, JSON.stringify(x)); }\n");
  write(repo, 'tools.mjs', [
    "import { readItems, saveItem } from './store.mjs';",
    'export function createTools() {',
    '  return [',
    '    {',
    "      name: 'list_items',",
    '      parameters: {},',
    "      execute: async () => readItems() || 'none',",
    '    },',
    '    {',
    "      name: 'add_item',",
    '      parameters: {},',
    '      execute: async (x) => {',
    '        saveItem(x);',
    "        return 'ok';",
    '      },',
    '    },',
    '    {',
    "      name: 'quick_save',",
    '      parameters: {},',
    '      execute: async ({ a }) => saveItem({',
    '        a,',
    '      }),',
    '    },',
    '    {',
    "      name: 'after_quick',",
    '      parameters: {},',
    "      execute: async () => 'done',",
    '    },',
    '  ];',
    '}',
    '',
  ].join('\n'));
  commitAll(repo);
  const synth = await buildCodemap({ repo, outDir: path.join(repo, 'out-map') });
  const st = (name) => synth.map.tools.find((x) => x.name === name);
  assert.deepEqual(st('list_items')?.writes ?? [], [], 'expression-body tool must not swallow writes from the next tool');
  assert.deepEqual(st('add_item')?.writes ?? [], ['items.json'], 'block-body writer tool keeps its own write');
  assert.deepEqual(st('quick_save')?.writes ?? [], ['items.json'], 'multiline expression-body arrow tool keeps its own write');
  assert.deepEqual(st('after_quick')?.writes ?? [], [], 'tool following multiline expression-body arrow stays isolated');
});

test('CM-T28', async () => {
  const repo = tempRepo();
  const rqSrc = fs.readFileSync(path.join(repoRoot, 'showcase', 'tauri', 'sidecar', 'reviewqueue.mjs'), 'utf8');
  write(repo, 'showcase/tauri/sidecar/reviewqueue.mjs', rqSrc);
  write(repo, 'showcase/tauri/sidecar/tools.mjs', [
    "import { reviewQueue } from './reviewqueue.mjs';",
    'export function createTools() {',
    '  return [',
    '    {',
    "      name: 'queue_fact_lit',",
    '      parameters: {},',
    "      execute: async (args) => { return await reviewQueue.queue('fact', args); },",
    '    },',
    '    {',
    "      name: 'queue_skill_lit',",
    '      parameters: {},',
    "      execute: async (args) => { return await reviewQueue.queue('skill', args); },",
    '    },',
    '    {',
    "      name: 'queue_dynamic_nonlit',",
    '      parameters: {},',
    '      execute: async ({ kind, payload }) => { return await reviewQueue.queue(kind, payload); },',
    '    },',
    '    {',
    "      name: 'queue_expr_nonlit',",
    '      parameters: {},',
    "      execute: async ({ isSkill, payload }) => { return await reviewQueue.queue(isSkill ? 'skill' : 'fact', payload); },",
    '    },',
    '  ];',
    '}',
    '',
  ].join('\n'));
  commitAll(repo);
  const out = path.join(repo, 'out-map');
  const synth = await buildCodemap({ repo, outDir: out });
  const st = (name) => synth.map.tools.find((x) => x.name === name);
  assert.deepEqual(st('queue_fact_lit')?.writes ?? [], ['pending/facts'], 'literal fact call resolves to pending/facts');
  assert.deepEqual(st('queue_skill_lit')?.writes ?? [], ['pending/skills'], 'literal skill call resolves to pending/skills');
  assert.deepEqual(st('queue_dynamic_nonlit')?.writes ?? [], ['unproven'], 'non-literal identifier kind records unproven, never [] or concrete store');
  assert.deepEqual(st('queue_expr_nonlit')?.writes ?? [], ['unproven'], 'non-literal ternary kind records unproven, never [] or concrete store');
  assert.ok(!synth.map.stores.some((s) => s.name === 'unproven'), 'unproven sentinel must not appear as a concrete store entry');
  const synthCard = cardText({ repo, outDir: out, query: 'tools' });
  assert.match(synthCard, /queue_dynamic_nonlit:\d+→exec:\d+\s+writes:unproven\b/, 'non-literal tool card displays writes:unproven');
  assert.match(synthCard, /queue_expr_nonlit:\d+→exec:\d+\s+writes:unproven\b/, 'ternary non-literal tool card displays writes:unproven');

  const real = await realBuild();
  const rt = (name) => real.map.tools.find((x) => x.name === name);
  assert.deepEqual(rt('remember_fact')?.writes ?? [], ['pending/facts'], 'remember_fact writes only pending/facts');
  assert.deepEqual(rt('save_skill')?.writes ?? [], ['pending/skills'], 'save_skill writes only pending/skills');
  assert.ok(!real.map.stores.some((s) => s.name === 'unproven'), 'real map must not include a synthetic unproven store');
});

test('CM-T29', async () => {
  const real = await realBuild();
  const menu = real.map.boundary.menu;
  const elevenProp = uniqueSourceLine('showcase/tauri/sidecar/sidekick.mjs', "config.elevenlabsModel = id.slice(16); saveConfig(); if (tts().id === 'elevenlabs') speech.setModel(config.elevenlabsModel); menu();", 'elevenlabs property access');
  const geminiProp = uniqueSourceLine('showcase/tauri/sidecar/sidekick.mjs', "config.geminiModel = id.slice(12); saveConfig(); if (tts().id === 'gemini') speech.setModel(config.geminiModel); menu();", 'gemini property access');
  const falseProps = menu.filter((x) => (x.id === 'elevenlabs' && x.line === elevenProp.line) || (x.id === 'gemini' && x.line === geminiProp.line));
  assert.deepEqual(falseProps, [], 'property access tts().id === must never count as a menu id');
  const expectedMenuIds = independentOnMenuIds();
  assert.deepEqual(menu.map((x) => x.id).sort(), expectedMenuIds, 'exact proven onMenu id set without property-access false positives');
  assert.equal(menu.length, expectedMenuIds.length, 'exact proven onMenu id count without property-access false positives');
  assert.deepEqual(menu.filter((x) => x.handler !== 'onMenu'), [], 'all remaining menu ids are inside onMenu');

  const repo = tempRepo();
  write(repo, 'showcase/tauri/sidecar/sidekick.mjs', [
    'async function onMenu(id) {',
    "  if (id === 'real_item') return 1;",
    "  if (tts().id === 'fake_prop') return 2;",
    "  if (obj?.id === 'fake_opt') return 3;",
    "  if (id.startsWith('real_prefix:')) return 4;",
    "  if (item.id.startsWith('fake_prefix:')) return 5;",
    '}',
    '',
  ].join('\n'));
  commitAll(repo);
  const synth = await buildCodemap({ repo, outDir: path.join(repo, 'out-map') });
  assert.deepEqual(
    synth.map.boundary.menu.map((x) => x.id),
    ['real_item', 'real_prefix:*'],
    'only bare id comparisons/startsWith count as menu ids, never .id or ?.id property access'
  );
});

test('CM-T05', async () => {
  const repo = tempRepo();
  const file = write(repo, 'a.mjs', 'export function alpha() { return 1; }\n');
  commitAll(repo);
  const firstHead = git(repo, 'rev-parse', 'HEAD');
  const out = tmpdir('jarvis-codemap-out-');
  const built = await buildCodemap({ repo, outDir: out });
  const fresh = cardText({ repo, outDir: out, query: 'infra' });
  assert.match(fresh.split(/\r?\n/)[0], /^## card: infra\s+@\w{7} fresh \(\d+\/\d+ files match\)/);
  fs.writeFileSync(file, 'export function alpha() { return 2; }\n');
  const stale = cardText({ repo, outDir: out, query: 'infra' });
  assert.match(stale.split(/\r?\n/)[0], /STALE: a\.mjs changed since @\w{7}; read cited lines directly/);
  fs.rmSync(file);
  const missing = cardText({ repo, outDir: out, query: 'infra' });
  assert.match(missing.split(/\r?\n/)[0], /STALE: a\.mjs changed since/);
  write(repo, 'a.mjs', 'export function alpha() { return 1; }\n');
  write(repo, 'b.mjs', 'export const beta = 1;\n');
  commitAll(repo);
  assert.notEqual(git(repo, 'rev-parse', 'HEAD'), firstHead);
  const moved = cardText({ repo, outDir: out, query: 'infra' });
  assert.match(moved.split(/\r?\n/)[0], /repo moved to \w{7}; these files unchanged/);
  assert.equal(built.sha7, JSON.parse(fs.readFileSync(path.join(out, 'latest.json'), 'utf8')).dir);
});

const onlyAt = process.argv.indexOf('--only');
const only = onlyAt >= 0 ? process.argv[onlyAt + 1] : '';
const ids = only ? [only] : [...TESTS.keys()];
for (const id of ids) {
  const fn = TESTS.get(id);
  assert.ok(fn, `unknown codemap test ${id}`);
  await fn();
  console.log(`${id}: passed`);
}
console.log('codemap tests: passed');

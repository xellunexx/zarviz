// Real before/after prompt measurement on the lane's copied memory/job/skill stores.
// It executes each tree's own stablePrompt/livePrompt code in an instrumented copy of that tree; the only injected
// code is an early benchmark exit once module initialization is complete, just before the runtime timers start.
// No prompt content is printed, sizes only.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const lane = process.env.KMR_MIGRATION_COPY ?? 'C:/Users/ochak/agentops/lanes/kmr/migration-cli';
const copiedData = path.join(lane, 'input-copy', 'Data');
const copiedSkills = path.join(lane, 'input-copy', 'Skills');
const copiedIndex = path.join(lane, 'output', 'knowledge-index.json');
for (const f of [path.join(copiedData, 'memory.json'), path.join(copiedData, 'jobs.json'), copiedIndex]) {
  if (!fs.existsSync(f)) throw new Error(`Missing copied migration input/output: ${f}`);
}

const here = path.resolve('.');
const scratch = path.join(path.resolve('..'), '.promptbench-run');
fs.rmSync(scratch, { recursive: true, force: true });
fs.mkdirSync(scratch, { recursive: true });
if (!process.env.KEEP_PROMPTBENCH) process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));

const copyDir = (from, to) => fs.cpSync(from, to, { recursive: true });
const writeJson = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, 2)); };
const shaFile = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function shaTree(root) {
  const hash = createHash('sha256');
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name), rel = path.relative(root, full).replace(/\\/g, '/');
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) hash.update(rel).update('\0').update(fs.readFileSync(full)).update('\0');
    }
  };
  if (fs.existsSync(root)) walk(root);
  return hash.digest('hex');
}
const fixtureHashes = (home) => ({
  memoryJson: shaFile(path.join(home, 'Jarvis', 'Data', 'memory.json')),
  jobsJson: shaFile(path.join(home, 'Jarvis', 'Data', 'jobs.json')),
  knowledgeIndexJson: shaFile(path.join(home, 'Jarvis', 'Data', 'knowledge-index.json')),
  skillsTree: shaTree(path.join(home, 'Jarvis', 'Skills')),
});
const inputHashes = {
  memoryJson: shaFile(path.join(copiedData, 'memory.json')),
  jobsJson: shaFile(path.join(copiedData, 'jobs.json')),
  knowledgeIndexJson: shaFile(copiedIndex),
  skillsTree: shaTree(copiedSkills),
};

function makeFixtureHome(label) {
  const home = path.join(scratch, `fixture-home-${label}`);
  copyDir(copiedData, path.join(home, 'Jarvis', 'Data'));
  copyDir(copiedSkills, path.join(home, 'Jarvis', 'Skills'));
  fs.copyFileSync(copiedIndex, path.join(home, 'Jarvis', 'Data', 'knowledge-index.json'));
  return home;
}

function extractTar(buffer, root) {
  let off = 0;
  while (off + 512 <= buffer.length) {
    const head = buffer.subarray(off, off + 512);
    if (head.every((b) => b === 0)) break;
    let name = head.subarray(0, 100).toString().replace(/\0.*$/, '');
    const prefix = head.subarray(345, 500).toString().replace(/\0.*$/, '');
    if (prefix) name = `${prefix}/${name}`;
    const size = parseInt(head.subarray(124, 136).toString().replace(/\0.*$/, '').trim() || '0', 8);
    const type = String.fromCharCode(head[156]);
    const body = buffer.subarray(off + 512, off + 512 + size);
    const dest = path.join(root, name);
    if (type === '5') fs.mkdirSync(dest, { recursive: true });
    else if (type === '0' || type === '\0') { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, body); }
    off += 512 + Math.ceil(size / 512) * 512;
  }
}

function extractBase() {
  const root = path.join(scratch, 'base-tree');
  fs.mkdirSync(root, { recursive: true });
  const tar = path.join(scratch, 'base.tar');
  execFileSync('git', ['archive', '--format=tar', '-o', tar, '1567e57', 'showcase/tauri/sidecar'], { cwd: path.resolve('..', '..', '..') });
  extractTar(fs.readFileSync(tar), root);
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  return path.join(root, 'showcase', 'tauri', 'sidecar');
}

function copyCurrent() {
  const root = path.join(scratch, 'current-tree');
  const dest = path.join(root, 'showcase', 'tauri', 'sidecar');
  fs.cpSync(here, dest, {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(here, src).replace(/\\/g, '/');
      return rel !== 'node_modules' && !rel.startsWith('node_modules/') && rel !== 'dist' && !rel.startsWith('dist/') && rel !== '.promptbench-run' && !rel.startsWith('.promptbench-run/');
    },
  });
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  return dest;
}

function instrument(tree) {
  const sharedModules = path.join(here, 'node_modules'), linkedModules = path.join(tree, 'node_modules');
  if (fs.existsSync(sharedModules) && !fs.existsSync(linkedModules)) fs.symlinkSync(sharedModules, linkedModules, 'junction');
  const file = path.join(tree, 'sidekick.mjs');
  let s = fs.readFileSync(file, 'utf8');
  const needle = String.fromCharCode(10) + 'let retired =';
  const at = s.indexOf(needle);
  if (at < 0) throw new Error(`benchmark startup anchor missing in ${file}`);
  const insertAt = at + 1;
  const hook = `
if (process.env.JARVIS_PROMPT_BENCH) {
  const context = process.env.JARVIS_PROMPT_CONTEXT ?? '';
  const stable = system();
  const liveBlock = livePrompt(context);
  const { writeFileSync: writeBenchFile } = await import('node:fs');
  writeBenchFile(process.env.JARVIS_PROMPT_OUT, JSON.stringify({
    systemChars: stable.length,
    liveTurnChars: liveBlock.turn.length,
    memoryChars: liveBlock.memory.length,
    knowledgeChars: liveBlock.knowledgeChars ?? null,
    activeKeywords: liveBlock.activeKeywords ?? [],
    assembledCoreChars: stable.length + liveBlock.turn.length + liveBlock.memory.length,
  }));
  process.exit(0);
}
`;
  s = s.slice(0, insertAt) + hook + s.slice(insertAt);
  fs.writeFileSync(file, s);
}

function benchmarkEnv(home, context, outFile) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/(?:^|_)(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|TOKEN|SECRET|PASSWORD)$/i.test(key)) delete env[key];
  }
  delete env.JARVIS_HANDS;
  delete env.JARVIS_AGENT;
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    JARVIS_DATA_DIR: home,
    JARVIS_PROMPT_BENCH: '1',
    JARVIS_PROMPT_CONTEXT: context,
    JARVIS_PROMPT_OUT: outFile,
  };
}

function measure(tree, home, context) {
  const outFile = path.join(scratch, `measure-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  const inputsBefore = fixtureHashes(home);
  execFileSync(process.execPath, [path.join(tree, 'sidekick.mjs')], {
    cwd: tree,
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 4 * 1024 * 1024,
    env: benchmarkEnv(home, context, outFile),
  });
  const inputsAfter = fixtureHashes(home);
  if (JSON.stringify(inputsBefore) !== JSON.stringify(inputsAfter)) throw new Error(`benchmark child changed copied memory/job/skill inputs for ${JSON.stringify(context)}`);
  if (!fs.existsSync(outFile)) throw new Error(`benchmark copy produced no measurement for ${JSON.stringify(context)}`);
  return JSON.parse(fs.readFileSync(outFile, 'utf8'));
}

const probes = [
  ['hello', 'hello'],
  ['youtube Price Tag status', 'youtube Price Tag status'],
  ['Hey Jarvis voice turn', 'Hey Jarvis, what is the Price Tag status?'],
  ['thanks Jarvis', 'thanks Jarvis'],
  ['Good morning Jarvis', 'Good morning Jarvis'],
];
const baseTree = extractBase();
const currentTree = copyCurrent();
instrument(baseTree);
instrument(currentTree);
const rows = [];
for (const [label, context] of probes) {
  const before = measure(baseTree, makeFixtureHome(`before-${rows.length}`), context);
  const after = measure(currentTree, makeFixtureHome(`after-${rows.length}`), context);
  rows.push({
    probe: label,
    before,
    after,
    delta: {
      systemChars: after.systemChars - before.systemChars,
      liveTurnChars: after.liveTurnChars - before.liveTurnChars,
      memoryChars: after.memoryChars - before.memoryChars,
      assembledCoreChars: after.assembledCoreChars - before.assembledCoreChars,
    },
  });
}
const voice = rows.find((r) => r.probe === 'Hey Jarvis voice turn');
if (!voice) throw new Error('voice probe missing');
if ((voice.after.activeKeywords ?? []).includes('jarvis')) throw new Error('wake-word turn still activates the jarvis subject');

const scenario = {
  data: 'copied memory.json, jobs.json, Skills, and migrated knowledge-index.json from the KMR migration fixture',
  settings: fs.existsSync(path.join(copiedData, 'settings.json')) ? 'copied settings.json' : 'default settings: the copied input has no settings.json',
  secondBrain: 'off (default settings)',
  desktop: 'quiet benchmark process: no frontmost window, agents, connections, screen attachment, or live call state',
  inputShape: 'raw probe text passed as the livePrompt relevance context; not a timestamped production user message',
  turnState: 'fresh first turn in a new child process for each probe; no sticky active-keyword state from earlier turns',
  machineCaches: 'cold-cache first run: the copied fixture has no machine-local caches; the asynchronous capability scan is not started, while project-map construction still happens synchronously inside the real prompt builder',
  repoRoots: 'each materialized tree has its own .git sentinel, preventing gitRoot from escaping into the real worktree',
  clock: 'wall clock at measuredAt; copied due commitments remain date-dependent',
  metric: 'assembledCoreChars = system() + livePrompt().turn + livePrompt().memory; it excludes live-state wrapper/header, user-message text, transcript framing, tool schemas, provider overhead, and hidden model prompts',
  platform: `${process.platform}/${process.arch}`,
  inputHashes,
};
const result = { measuredAt: new Date().toISOString(), method: 'execute instrumented exact sidekick prompt builders on copied fixture Data', baseCommit: '1567e57', scenario, rows };
writeJson(path.join(scratch, 'promptsize-real.json'), result);
fs.mkdirSync(path.join(lane, 'output'), { recursive: true });
writeJson(path.join(lane, 'output', 'promptsize-real.json'), result);
console.log('promptsize-real.json written');
for (const r of rows) {
  console.log(`${r.probe}: stable ${r.before.systemChars} -> ${r.after.systemChars} (${r.delta.systemChars >= 0 ? '+' : ''}${r.delta.systemChars}), memory ${r.before.memoryChars} -> ${r.after.memoryChars} (${r.delta.memoryChars >= 0 ? '+' : ''}${r.delta.memoryChars}), assembled core ${r.before.assembledCoreChars} -> ${r.after.assembledCoreChars} (${r.delta.assembledCoreChars >= 0 ? '+' : ''}${r.delta.assembledCoreChars})`);
}

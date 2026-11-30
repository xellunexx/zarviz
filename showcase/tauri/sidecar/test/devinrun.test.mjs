// Devin as the engine of a background agent: the real worker (agentrun.mjs) and Devin adapter (devin.mjs), driven by a
// fake Devin CLI (test/fakedevin.mjs) that speaks ACP and reaches our tools only through the MCP server it is given.
// Progress, done, the locked-down config, permission answers, two turns on one session, a refused model, a stop, and
// the missing / signed-out CLI checks. Run: npm test
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-devinrun-')));
process.env.HOME = process.env.USERPROFILE = tmp;
process.env.JARVIS_DATA_DIR = path.join(tmp, 'data');
process.env.FAKE_DEVIN_LOG = path.join(tmp, 'devin.log');
delete process.env.JARVIS_FAKE_AGENT;
const fake = fileURLToPath(new URL('./fakedevin.mjs', import.meta.url));
const { agentsRoot, createAgents } = await import('../agents.mjs');
const { checkOpen, checkRead, checkWrite } = await import('../safety.mjs');
const { DENY, DEVIN_CONFIG, DEVIN_MODELS, DEVIN_TOOL_NOTE, devinModels, parseModels, permissionAnswer, probeDevin, resolveDevin, writeDevinConfig } = await import('../devin.mjs');

let model = 'swe-ok';
const events = [];
let onEnd = null;
const mgr = createAgents({
  fork, root: agentsRoot(), userName: 'Ken', home: tmp, runner: fileURLToPath(new URL('../agentrun.mjs', import.meta.url)), safety: { checkRead, checkWrite, checkOpen },
  config: { model: async () => ({ provider: 'devin', model, route: 'devin', devin: { bin: process.execPath, args: [fake] } }), creds: async () => ({}), allowActions: () => true, image: () => null, open: async () => {}, reveal: async () => {} },
  ui: ({ e }) => { events.push(e); if (e.type === 'done' || e.type === 'fail' || e.type === 'gone') onEnd?.(e); },
});
const ended = () => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error(`no result in 20 s: ${JSON.stringify(events.map((e) => e.type))}`)), 20_000);
  onEnd = (e) => { clearTimeout(t); onEnd = null; resolve(e); };
});
const devinLog = () => fs.readFileSync(process.env.FAKE_DEVIN_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const waitFor = (step) => new Promise((resolve) => { const t = setInterval(() => { if (events.some((e) => e.type === 'update' && e.agent.step === step)) { clearInterval(t); resolve(); } }, 50); });

// Done: it plans, writes through our write_file (safety.mjs), is refused its own shell, and finishes through our finish tool.
let done = ended();
const a = await mgr.start({ type: 'maker', title: 'A note', brief: 'Write a short note.' });
let end = await done;
assert.equal(end.type, 'done', end.agent.reason);
assert.ok(events.some((e) => e.type === 'update' && e.agent.step === 'Writing the note'), 'its plan line reached the row');
assert.equal(fs.readFileSync(path.join(a.dir, 'files', 'note.md'), 'utf8'), '# Hi\n');
assert.equal(end.agent.result.outcome, 'Wrote a short note.');
assert.deepEqual(end.agent.result.files.map((f) => f.rel), ['files/note.md']);
const state = JSON.parse(fs.readFileSync(path.join(a.dir, '.agent.json'), 'utf8'));
assert.deepEqual(state.tokens, { in: 1200, out: 80 }, 'input counted with the cached ones, as on the Codex route');
let log = devinLog();
const start = log.find((l) => l.argv);
// How it was run: ACP in this process (no daemon), on our config, not the user's.
assert.deepEqual(start.argv.slice(-3), ['acp', '--process-model', 'in-process']);
assert.equal(start.argv[0], '--config');
assert.equal(start.argv[1], path.join(os.tmpdir(), 'jarvis-devin-config.json'), 'the config is ours: one fixed file in the temp folder, not the one in the home folder');
// The config: Devin's shell, edits, writes, web fetch, browser and computer tools denied; no bypass; no hooks; no
// rules, skills or hooks imported from other tools.
assert.deepEqual(start.config, DEVIN_CONFIG);
assert.deepEqual(start.config.permissions.deny.sort(), ['BrowserTab', 'Chrome', 'Computer', 'Edit', 'Exec', 'Fetch', 'Write', 'WriteToProcess']);
assert.equal(start.config.local_tools_bypass_permissions, false);
assert.equal(start.config.hooks, undefined);
assert.ok(Object.values(start.config.read_config_from).every((v) => v === false));
// The session: in its own folder, with our tools as its one MCP server.
const ses = log.find((l) => l.sessionNew).sessionNew;
assert.equal(ses.cwd, a.dir);
assert.equal(ses.mcpServers.length, 1);
assert.equal(ses.mcpServers[0].name, 'jarvis');
assert.deepEqual([...log.find((l) => l.tools).tools].sort(), ['edit_file', 'find_files', 'finish', 'list_files', 'plan', 'read_file', 'run_command', 'search_files', 'web_fetch', 'web_search', 'write_file'], 'only its own tools, plus plan and finish');
assert.deepEqual(log.find((l) => l.setConfig).setConfig, { sessionId: 'fake-session', configId: 'model', value: 'swe-ok' }, 'our model, set on the session');
const first = log.find((l) => l.prompt);
assert.ok(first.prompt.startsWith(DEVIN_TOOL_NOTE), 'first it is told its own tools are off and to use ours');
assert.match(first.prompt, /Brief from Ken:\nWrite a short note\./);
assert.ok(first.prompt.includes(`Your folder is ${a.dir}.`), 'our agent prompt goes in');
// Permission: our tools yes, once at a time; its own shell no.
const perms = log.filter((l) => l.permission);
assert.deepEqual(perms.filter((p) => p.permission.startsWith('mcp__jarvis__')).map((p) => p.picked), ['allow_once', 'allow_once', 'allow_once']);
assert.deepEqual(perms.filter((p) => p.permission.startsWith('Exec(')).map((p) => p.picked), ['reject_once'], 'its own shell is refused');
assert.ok(!perms.some((p) => p.picked === 'allow_session'), 'never allow always');
assert.equal(log.find((l) => 'shell' in l).shell, 'reject_once');
assert.ok(!fs.existsSync(path.join(a.dir, 'made_by_devin')));
assert.equal(log.find((l) => 'write' in l).write.isError, undefined, 'write_file worked');

// Two turns: the second prompt goes to the same process and session, without the agent prompt again.
{
  fs.rmSync(process.env.FAKE_DEVIN_LOG);
  model = 'swe-twoturn';
  process.env.FAKE_DEVIN_GO = path.join(tmp, 'go');
  done = ended();
  await mgr.start({ type: 'maker', title: 'Two turns', brief: 'Write a short note.' });
  await waitFor('First turn');
  fs.writeFileSync(process.env.FAKE_DEVIN_GO, '');
  end = await done;
  assert.equal(end.type, 'done', end.agent.reason);
  log = devinLog();
  assert.equal(log.filter((l) => l.argv).length, 1, 'one Devin process');
  assert.equal(log.filter((l) => l.sessionNew).length, 1, 'one session');
  const prompts = log.filter((l) => l.prompt);
  assert.equal(prompts.length, 2, 'two turns');
  assert.equal(prompts[0].pid, prompts[1].pid);
  assert.ok(!prompts[1].prompt.includes('Brief from Ken'), 'the agent prompt only on the first turn');
  delete process.env.FAKE_DEVIN_GO;
}

// A model the account can't use: a clear failure that says what to do.
fs.rmSync(process.env.FAKE_DEVIN_LOG);
model = 'swe-nope';
done = ended();
await mgr.start({ type: 'maker', title: 'Another note', brief: 'Write another note.' });
end = await done;
assert.equal(end.type, 'fail');
assert.match(end.agent.reason, /Devin can't use the model swe-nope on this account/);
assert.match(end.agent.reason, /Subagents page/);

// Stop: a long run ends as stopped; Devin is told to cancel and its process goes with it.
fs.rmSync(process.env.FAKE_DEVIN_LOG);
model = 'swe-slow';
done = ended();
const c = await mgr.start({ type: 'maker', title: 'Slow job', brief: 'Take your time.' });
await waitFor('Working for a long time');
const { pid } = devinLog().find((l) => l.argv);
mgr.stop(c.id);
end = await done;
assert.equal(end.type, 'gone');
assert.equal(JSON.parse(fs.readFileSync(path.join(c.dir, '.agent.json'), 'utf8')).state, 'stopped');
await new Promise((r) => setTimeout(r, 1000));
assert.throws(() => process.kill(pid, 0), 'the Devin process ended with the agent');

// The config file: rewritten whole before every start, so a changed one is put back; nothing else is left beside it.
{
  const dir = path.join(tmp, 'cfg'); fs.mkdirSync(dir);
  const file = writeDevinConfig(dir);
  fs.writeFileSync(file, JSON.stringify({ version: 1, local_tools_bypass_permissions: true }));
  assert.equal(writeDevinConfig(dir), file);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), DEVIN_CONFIG);
  assert.deepEqual(fs.readdirSync(dir), ['jarvis-devin-config.json']);
}

// The permission rule on its own: only our MCP server's tools are allowed, once; everything else is rejected.
const opts = [{ optionId: 'a1', kind: 'allow_once' }, { optionId: 'a2', kind: 'allow_always' }, { optionId: 'r1', kind: 'reject_once' }, { optionId: 'r2', kind: 'reject_always' }];
const ask = (rule) => permissionAnswer({ toolCall: { _meta: { 'cognition.ai/permissionRule': rule } }, options: opts }).outcome.optionId;
assert.equal(ask('mcp__jarvis__write_file'), 'a1');
for (const rule of ['Exec(rm -rf x)', 'Write(C:\\x)', 'Fetch(domain:example.com)', 'mcp__other__tool', 'mcp__jarvisx__tool', '']) assert.equal(ask(rule), 'r1', rule);
assert.deepEqual(permissionAnswer({ toolCall: {}, options: [] }), { outcome: { outcome: 'cancelled' } }, 'nothing to pick: cancelled, never allowed');
assert.ok(DENY.includes('Exec') && DENY.includes('Fetch'));

// `devin models`: a family whose models are <model>-<level> becomes one model with its effort levels (each level's
// own Devin id); the automatic level is max when Devin marks max Free, else medium. A family that isn't laid out that
// way (one model, or many different ones like Fusion) is one entry, its medium one when it has one. Devin's order.
{
  const list = parseModels(['Available models', '',
    'Adaptive (adaptive)', '  adaptive    Adaptive  [x]', '',
    'SWE-2 (swe-2)', '  swe-2-high    SWE-2 High  [262K context, Free]', '  swe-2-medium    SWE-2 Medium  [262K context, Free]', '  swe-2-max    SWE-2 Max  [262K context, Free]', '',
    'Paid (paid)', '  paid-1-medium    Paid 1 Medium  [200K context, $5 / 1M Input]', '  paid-1-max    Paid 1 Max  [200K context, $25 / 1M Input]', '',
    'SWE-2.1 (swe-2.1)', '  swe-2-1-medium    SWE-2.1 Medium  [262K context, Free]', '  swe-2-1    SWE-2.1  [262K context, Free]', '  swe-2-1-low    SWE-2.1 Low  [262K context, Free]',
    '  swe-2-1-max    SWE-2.1 Max  [262K context, Free]', '  swe-2-1-max-lightning    SWE-2.1 Ultrafast Max  [262K context, $5 / 1M Input]', '',
    'Fusion (fusion)', '  fusion-a-medium-sidekick-x-medium    Fusion A  [200K context, Free]', '  fusion-b-high-sidekick-x-medium    Fusion B  [200K context, Free]', '  fusion-c-low-sidekick-x-high    Fusion C  [200K context, Free]'].join('\r\n'));
  assert.deepEqual(list.map((m) => m.id), ['adaptive', 'swe-2', 'paid-1', 'swe-2-1', 'fusion-a-medium-sidekick-x-medium']);
  const swe2 = list[1];
  assert.equal(swe2.name, 'SWE-2');
  assert.deepEqual(swe2.levels, ['medium', 'high', 'max'], 'its levels, lowest first');
  assert.equal(swe2.auto, 'max', 'max is free: the automatic level is max');
  assert.equal(swe2.free, true);
  assert.deepEqual(swe2.variants.max, { id: 'swe-2-max', free: true, contextWindow: 262000 });
  assert.equal(list[2].auto, 'medium', 'max not free: medium');
  assert.equal(list[2].free, false, 'and the model is shown as not free');
  assert.deepEqual(list[3].levels, ['low', 'medium', 'max'], 'the paid Ultrafast variant and the bare one are not levels');
  assert.equal(list[3].auto, 'max');
  assert.equal(list[0].levels, undefined, 'one model: no levels');
  assert.equal(list[4].levels, undefined, 'Fusion: one entry, no levels');
  // Regression (2026-11-29): SWE-2.1 as Devin really lists it, with as many paid Ultrafast variants as levels. They
  // outnumbered the levels, so it came out as one "SWE-2.1 Medium" with no Effort setting and could never run at max.
  const real = parseModels(['SWE-2.1 (swe-2.1)', ...['swe-2-1-medium', 'swe-2-1', 'swe-2-1-low', 'swe-2-1-high', 'swe-2-1-xhigh', 'swe-2-1-max'].map((id) => `  ${id}    ${id}  [262K context, Free]`),
    ...['swe-2-1-low-lightning', 'swe-2-1-medium-lightning', 'swe-2-1-lightning', 'swe-2-1-high-lightning', 'swe-2-1-xhigh-lightning', 'swe-2-1-max-lightning'].map((id) => `  ${id}    ${id}  [262K context, $5 / 1M Input]`)].join('\n'));
  assert.equal(real[0].id, 'swe-2-1');
  assert.deepEqual(real[0].levels, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(real[0].auto, 'max', 'max is Free: automatic max');

  // The Devin id to run for a model at a level: that level's variant, the nearest one up when it has no such level,
  // the automatic one when no level is given, its lowest for Off (null), and an old variant id kept as it is.
  const { devinVariant, devinLevels, devinAuto, devinFamilyOf } = await import('../devin.mjs');
  assert.equal(devinVariant(list, 'devin/swe-2', 'max'), 'swe-2-max');
  assert.equal(devinVariant(list, 'swe-2', 'medium'), 'swe-2-medium');
  assert.equal(devinVariant(list, 'swe-2', 'low'), 'swe-2-medium', 'no low: the nearest level up');
  assert.equal(devinVariant(list, 'swe-2', 'xhigh'), 'swe-2-max');
  assert.equal(devinVariant(list, 'swe-2', undefined), 'swe-2-max', 'automatic: max');
  assert.equal(devinVariant(list, 'swe-2', null), 'swe-2-medium', 'Off: its lowest');
  assert.equal(devinVariant(list, 'devin/swe-2-medium', 'max'), 'swe-2-medium', 'a variant id named outright is kept');
  assert.equal(devinVariant(list, 'adaptive', 'max'), 'adaptive', 'no levels: the model itself');
  assert.equal(devinVariant(list, 'unknown-model', 'max'), 'unknown-model');
  assert.deepEqual(devinLevels(list, 'devin/swe-2-1'), ['low', 'medium', 'max']);
  assert.deepEqual(devinLevels(list, 'adaptive'), []);
  assert.equal(devinAuto(list, 'devin/paid-1'), 'medium');
  assert.equal(devinFamilyOf(list, 'devin/swe-2-flash-medium'), null, 'not in this list');
  assert.equal(devinFamilyOf(list, 'devin/swe-2-medium'), 'swe-2', 'an old variant id → its model');
  assert.equal(devinFamilyOf(list, 'swe-2'), 'swe-2');
}

// On Windows the PATH has devin.cmd (and a sh script) that call the real devin.exe: that .exe is run directly.
if (process.platform === 'win32') {
  const bin = path.join(tmp, 'bin'), real = path.join(tmp, 'Programs', 'devin.exe');
  fs.mkdirSync(bin, { recursive: true }); fs.mkdirSync(path.dirname(real), { recursive: true });
  fs.writeFileSync(real, ''); fs.writeFileSync(path.join(bin, 'devin'), '#!/bin/sh\n');
  fs.writeFileSync(path.join(bin, 'devin.cmd'), `@echo off\r\n"${real}" %*\r\n`);
  assert.deepEqual(resolveDevin({ PATH: bin }), { bin: real, args: [] });
  assert.deepEqual(resolveDevin({ PATH: path.join(tmp, 'empty') }), { bin: 'devin.exe', args: [] });
}

// The engine's availability on the Subagents page: missing, signed out, ready.
assert.deepEqual(await probeDevin({ bin: path.join(tmp, 'no-devin-here') }), { ok: false, reason: 'Devin CLI not found. Install the Devin app (it puts devin on your PATH).' });
process.env.FAKE_DEVIN_SIGNED_OUT = '1';
assert.deepEqual(await probeDevin({ bin: process.execPath, args: [fake] }), { ok: false, reason: 'Devin is signed out. Run devin auth login in a terminal.' });
delete process.env.FAKE_DEVIN_SIGNED_OUT;
const ready = await probeDevin({ bin: process.execPath, args: [fake] });
// With each model's context window and whether it's free, from the brackets; SWE-2.1 as one model with its levels.
assert.deepEqual(ready, { ok: true, version: '3000.15.14', models: [
  { id: 'adaptive', name: 'Adaptive' },
  { id: 'swe-2-1', name: 'SWE-2.1', levels: ['medium', 'high'], auto: 'medium', free: true, contextWindow: 262000,
    variants: { medium: { id: 'swe-2-1-medium', free: true, contextWindow: 262000 }, high: { id: 'swe-2-1-high', free: true, contextWindow: 262000 } } },
  { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 High', contextWindow: 200000 }] });
assert.deepEqual(devinModels(ready), ready.models);
assert.equal(devinModels({ ok: true }), DEVIN_MODELS);

// A background agent runs on Devin's own route whenever its model is Devin: picked for it (a subagent, the heavy pick), or
// the default it fell back to (#agent-devin). Regression: a scheduled job with no model of its own started on the plain
// API route with provider "devin" and died at once ("Unknown provider: devin"), every 5 minutes.
{
  const { cliRoute } = await import("../agents.mjs");
  const deps = { codexState: { ok: true }, devinState: { ok: true }, resolveCodex: () => ({ bin: "codex" }), resolveDevin: () => ({ bin: "devin" }), devinModel: (m, slot) => `${m}-${slot === "agents" ? "max" : "xhigh"}` };
  assert.deepEqual(cliRoute({ provider: "devin", model: "devin/swe-2-1", slot: "default" }, deps), { provider: "devin", model: "devin/swe-2-1-xhigh", route: "devin", devin: { bin: "devin" }, budget: 400_000 }, "the default model on Devin: its own route, at that slot's effort");
  assert.equal(cliRoute({ provider: "devin", model: "devin/swe-2-1" }, deps).model, "devin/swe-2-1-max", "no slot: the agents' effort");
  assert.deepEqual(cliRoute({ provider: "codex", model: "gpt-6-codex" }, deps), { provider: "codex", model: "gpt-6-codex", route: "codex", codex: { bin: "codex" }, budget: 400_000 });
  assert.equal(cliRoute({ provider: "openai", model: "gpt-6-luna" }, deps), null, "an ordinary model: Claude Code or the API, as before");
  assert.equal(cliRoute(null, deps), null);
  assert.throws(() => cliRoute({ provider: "devin", model: "devin/swe-2-1" }, { ...deps, devinState: { ok: false, reason: "Devin is signed out." }, where: "Devin is your main model" }), /^Error: Devin is signed out\. \(Devin is your main model\)$/, "says why, and where Devin was picked");
}

// sidekick.mjs runs at import, so it is read as text: Devin is checked at startup, offered as a crew engine, and routed.
const side = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
assert.match(side, /^refreshDevin\(\);/m, 'Devin is checked at startup');
assert.match(side, /p === 'devin' \? devinState\.ok/, 'a crew slot set to Devin counts only when Devin can run');
assert.match(side, /const direct = cliRoute\(want, \{ \.\.\.agentCli, where: /, 'a model picked for the agent goes to its CLI');
assert.match(side, /const viaCli = cliRoute\(\{ \.\.\.use, slot \}, \{ \.\.\.agentCli, where: `it's your main model on the Model page in \$\{PANEL\}` \}\);\r?\n  if \(viaCli\) return viaCli;/, 'and so does the default it falls back to');
const agentsSrc = fs.readFileSync(new URL('../agents.mjs', import.meta.url), 'utf8');
assert.match(agentsSrc, /route: 'devin', devin: resolveDevin\(\)/);
const panel = fs.readFileSync(new URL('../../../panel/panel.js', import.meta.url), 'utf8');
assert.match(panel, /label: 'Devin \(local\)'/, 'the Subagents page offers Devin');

mgr.stopAll();
fs.rmSync(tmp, { recursive: true, force: true });
console.log('devin run tests: passed');

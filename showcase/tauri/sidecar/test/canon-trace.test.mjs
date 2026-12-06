// AC6 Per-Turn Recall & Usage Trace Tests (T-TRC1..3, F7):
// - T-TRC1: Real spawned sidekick.mjs turn writes both recall_trace (:1386) and recall_usage (:2432)
//           to Data/logs/recall-trace-YYYY-MM-DD.jsonl with zero 'unused' labels.
// - T-TRC2: ctx_source('trace:1') reads back the exact JSON recall_trace + recall_usage for turn 1.
// - T-TRC3 (F7): computeRecallUsage measures "used" strictly by tool-argument provenance + use_skill,
//                keeps reply-text regex hits as secondary replyMentions, marks the rest 'unmeasured' (never 'unused').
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
const FAKE_DEVIN = path.join(__dirname, 'fakedevin.mjs');

const rolling = await import(modUrl('rolling.mjs'));

// T-TRC3 (F7): Tool-argument provenance marks used; rest marked 'unmeasured', NEVER 'unused'.
function testTTRC3ToolArgProvenanceAndUnmeasuredNeverUnused() {
  assert.equal(typeof rolling.computeRecallUsage, 'function', 'T-TRC3: rolling exports computeRecallUsage');
  const usage = rolling.computeRecallUsage({
    injected: {
      core: { identityIds: ['f_id1'], ruleIds: ['f_rule1'], commitmentIds: [] },
      canonIds: [{ id: 'agentops-v4-delegation-policy', paths: ['C:\\Users\\ochak\\agentops\\briefs\\check-brief-v4.ps1'] }],
      baseFactIds: ['f_base1'],
      triangle: [
        { id: 'f_tri1', kind: 'fact' },
        { id: 'design-brief-for-agent', kind: 'skill' },
        { id: 'powershell-clipboard-copy', kind: 'skill' },
      ],
    },
    toolCalls: [
      { name: 'run_command', args: { command: 'powershell -File "C:\\Users\\ochak\\agentops\\briefs\\check-brief-v4.ps1" brief.md' }, ok: true },
      { name: 'remember_fact', args: { note: 'referencing f_tri1' }, ok: true },
    ],
    skillsInlined: ['design-brief-for-agent'],
    skillsCalledViaTool: ['powershell-clipboard-copy'],
    gateResults: [{ gate: 'brief_canon', ok: true }],
    replyText: 'I followed f_rule1 and checked the brief.',
  });

  assert.ok(usage.usedIds.includes('canon:agentops-v4-delegation-policy'), 'T-TRC3: canon path in tool args -> used');
  assert.ok(usage.usedIds.includes('fact:f_tri1'), 'T-TRC3: fact id in tool args -> used');
  assert.ok(usage.usedIds.includes('skill:powershell-clipboard-copy'), 'T-TRC3: use_skill call -> used');
  assert.ok(usage.replyMentions.includes('f_rule1'), 'T-TRC3: reply-text mention tracked as secondary signal');
  assert.ok(usage.unmeasuredIds.includes('fact:f_base1'), 'T-TRC3: unreferenced injected item marked unmeasured');
  assert.ok(usage.items.every((it) => it.status === 'used' || it.status === 'unmeasured'), 'T-TRC3(F7): every item is used or unmeasured');
  assert.equal(JSON.stringify(usage).includes('"unused"'), false, 'T-TRC3(F7): NEVER emits "unused"');
  console.log('T-TRC3 pass: tool-arg provenance + use_skill mark used; rest unmeasured (never unused)');
}

// T-TRC1 & T-TRC2: Real spawned sidekick.mjs turn writes recall_trace + recall_usage to Data/logs/recall-trace-YYYY-MM-DD.jsonl
// and ctxSource({ ref: 'trace:1', logDir }) reads it back deterministically.
async function testTTRC1And2LiveSidekickTraceAndCtxSource() {
  const skHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-canon-trc-')));
  try {
    const skDataRoot = path.join(skHome, 'data');
    const skDataDir = path.join(skDataRoot, 'Jarvis', 'Data');
    const fakeLog = path.join(skHome, 'fake-devin.ndjson');
    fs.mkdirSync(skDataDir, { recursive: true });
    fs.writeFileSync(path.join(skDataDir, 'settings.json'), JSON.stringify({
      onboarded: true,
      setupVersion: 2,
      introDone: true,
      allowActions: true,
      provider: 'devin',
      model: 'devin/swe-2-1',
      replies: 'text',
      ctxLayers: 'on',
    }), 'utf8');
    fs.writeFileSync(path.join(skDataDir, 'memory.json'), JSON.stringify({
      version: 1,
      commitments: [],
      facts: [
        { id: 'f_trc01', text: 'Always run check-brief-v4 before shipping a brief.', rule: true, createdAt: Date.now() - 10_000 },
        { id: 'f_trc02', text: 'Operator prefers to be called Xel.', identity: true, createdAt: Date.now() - 10_000 },
      ],
    }, null, 2), 'utf8');

    const env = {
      ...process.env,
      HOME: skHome,
      USERPROFILE: skHome,
      JARVIS_DATA_DIR: skDataRoot,
      JARVIS_NO_UPDATE_CHECK: '1',
      JARVIS_DEVIN: FAKE_DEVIN,
      FAKE_DEVIN_LOG: fakeLog,
      JARVIS_CLIPBOARD_MOCK: '',
    };
    for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$|^AGENTOPS_/.test(k)) delete env[k];
    const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let buf = '', stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
        try { out.push(JSON.parse(buf.slice(0, i))); } catch {}
      }
    });
    const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
    const until = async (pred, label, ms = 12_000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.fail(`T-TRC1: timed out waiting for ${label}\nstderr=${stderr.slice(-1000)}`);
    };

    try {
      send({ type: 'ui_ready' });
      await until(() => out.some((o) => o.type === 'menu' && o.items?.some((i) => String(i.label).includes('SWE-2.1'))), 'fake Devin model registration');
      const asksBefore = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length;
      send({ type: 'write_tap' });
      await until(() => out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length > asksBefore, 'ask bar');
      const ask = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').at(-1).msg;
      send({ type: 'answer', id: ask.id, text: 'Give me a prompt for cloud code to verify memory.' });
      await until(() => out.some((o) => o.type === 'ui' && o.msg?.kind === 'agent' && o.msg?.e?.type === 'done'), 'turn done');
      await new Promise((r) => setTimeout(r, 150));

      const logDir = path.join(skDataDir, 'logs');
      const traceFiles = fs.existsSync(logDir) ? fs.readdirSync(logDir).filter((n) => /^recall-trace-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)) : [];
      assert.ok(traceFiles.length >= 1, `T-TRC1: Data/logs/recall-trace-YYYY-MM-DD.jsonl must be written (files=${JSON.stringify(fs.existsSync(logDir) ? fs.readdirSync(logDir) : [])})`);

      const lines = fs.readFileSync(path.join(logDir, traceFiles[0]), 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
      const rt = lines.find((x) => x.kind === 'recall_trace');
      const ru = lines.find((x) => x.kind === 'recall_usage');
      assert.ok(rt, 'T-TRC1: recall_trace record written to recall-trace-YYYY-MM-DD.jsonl');
      assert.ok(ru, 'T-TRC1: recall_usage record written to recall-trace-YYYY-MM-DD.jsonl');
      assert.ok(rt.core?.ruleIds?.includes('f_trc01'), `T-TRC1: recall_trace records core.ruleIds (got ${JSON.stringify(rt.core)})`);
      assert.ok(rt.intents?.includes('delegation_prompt'), `T-TRC1: recall_trace records active delegation_prompt intent (got ${JSON.stringify(rt.intents)})`);
      assert.ok(rt.canonIds?.some((c) => c.id === 'agentops-v4-delegation-policy'), `T-TRC1: recall_trace records canonIds (got ${JSON.stringify(rt.canonIds)})`);
      assert.equal(JSON.stringify(ru).includes('"unused"'), false, 'T-TRC1(F7): recall_usage never labels items "unused"');
      assert.ok(Array.isArray(ru.unmeasuredIds), 'T-TRC1(F7): recall_usage tracks unmeasuredIds');

      // T-TRC2: ctx_source('trace:<turn>') reads back the exact trace for that turn!
      const turnNum = rt.turn;
      const fetched = await rolling.ctxSource({ ref: `trace:${turnNum}`, logDir });
      assert.equal(fetched.ok, true, `T-TRC2: ctx_source("trace:${turnNum}") must succeed (got ${JSON.stringify(fetched)})`);
      assert.ok(fetched.text.includes('recall_trace') && fetched.text.includes('recall_usage'), 'T-TRC2: returns both recall_trace and recall_usage');
      assert.ok(fetched.text.includes('delegation_prompt') && fetched.text.includes('f_trc01'), 'T-TRC2: contains exact turn trace fields');
      console.log(`T-TRC1 & T-TRC2 pass: live sidekick wrote recall_trace + recall_usage for turn ${turnNum}; ctx_source("trace:${turnNum}") read it back`);
    } finally {
      child.stdin.end();
      child.kill();
      await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    }
  } finally {
    fs.rmSync(skHome, { recursive: true, force: true, maxRetries: 5 });
  }
}

testTTRC3ToolArgProvenanceAndUnmeasuredNeverUnused();
await testTTRC1And2LiveSidekickTraceAndCtxSource();
console.log('canon-trace AC6 tests (T-TRC1..3): passed');

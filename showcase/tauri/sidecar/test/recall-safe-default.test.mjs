// O9 (T5-5): Safe default on selection error (core + explicit hits only, never 40-fact block, selectionError logged)
// + recall_trace gains explicitKeywords, gatedOutKeywords, ambientIds, ruleBlockTokens.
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

const knowledge = await import(modUrl('knowledge.mjs'));

function testT55SelectionErrorSafeDefaultNeverFallsBackTo40() {
  const facts = [];
  const entries = {};
  const registry = { youtube: { aliases: ['youtube'] } };
  // 5 explicit youtube facts
  for (let i = 0; i < 5; i++) {
    const id = `yt${i}`;
    facts.push({ id, text: `YouTube upload invariant ${i} stays private first.` });
    entries[`fact:${id}`] = { kind: 'fact', id, keywords: ['youtube'], context: `YouTube ${i}` };
  }
  // 115 unrelated facts (total 120 entries -> 5% ceil = 6 >= 5 so youtube passes strict gate)
  for (let i = 0; i < 115; i++) {
    const id = `unrel${i}`;
    const kw = `filler${i}`;
    registry[kw] = { aliases: [kw] };
    facts.push({ id, text: `Completely unrelated memory number ${i} about gardening.` });
    entries[`fact:${id}`] = { kind: 'fact', id, keywords: [kw], context: `Filler ${i}` };
  }

  const res = knowledge.assembleKnowledge({
    text: 'Check youtube upload status',
    registry,
    entries,
    facts,
    skills: [],
    jobs: [],
    uncapped: true,
    selectAmbient: () => { throw new Error('simulated ambient selector failure'); },
  });

  assert.ok(typeof res.selectionError === 'string' && res.selectionError.includes('simulated ambient selector failure'),
    `T5-5: selectionError must be recorded when selectRelevantFacts throws (got ${JSON.stringify(res.selectionError)})`);
  assert.ok(res.explicitKeywords.includes('youtube'), 'T5-5: explicit keyword hits survive selection error');
  for (let i = 0; i < 5; i++) {
    assert.ok(res.text.includes(`yt${i}`), `T5-5: explicit fact yt${i} MUST still be present on selection error`);
  }
  const unrelatedLoaded = res.factIds.filter((id) => id.startsWith('unrel'));
  assert.equal(unrelatedLoaded.length, 0, `T5-5: selection error must NEVER fall back to 40-fact block (got ${unrelatedLoaded.length} unrelated ids)`);
  assert.deepEqual(res.ambientFactIds, [], 'T5-5: ambientFactIds is empty on selection error');
  console.log('T5-5a pass: selection throw keeps explicit hits, logs selectionError, never falls back to 40 facts');
}

async function testT55LiveRecallTraceHasFourNewFields() {
  const skHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-t55-trc-')));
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
    const facts = [
      { id: 'f_rule01', text: 'Always verify every release artifact with checksums before shipping.', rule: true, createdAt: Date.now() - 10_000 },
      { id: 'f_id01', text: 'Operator prefers to be called Xel.', identity: true, createdAt: Date.now() - 10_000 },
      { id: 'f_amb01', text: 'Calibration notes for zephyr telemetry sensors in the workshop.', createdAt: Date.now() - 9_000 },
    ];
    for (let i = 0; i < 35; i++) {
      facts.push({ id: `f_pad${i}`, text: `The ordinary background archive note ${i} about daily work.`, createdAt: Date.now() - 8_000 + i });
    }
    fs.writeFileSync(path.join(skDataDir, 'memory.json'), JSON.stringify({ version: 1, commitments: [], facts }, null, 2), 'utf8');
    const entries = {};
    const subjects = { work: { aliases: ['work'] } };
    entries['fact:f_pad0'] = { kind: 'fact', id: 'f_pad0', keywords: ['work'], context: 'Daily work' };
    for (let i = 1; i < 35; i++) {
      const kw = `t55kw${i}`;
      subjects[kw] = { aliases: [kw] };
      entries[`fact:f_pad${i}`] = { kind: 'fact', id: `f_pad${i}`, keywords: [kw], context: `Pad ${i}` };
    }
    fs.writeFileSync(path.join(skDataDir, 'knowledge-index.json'), JSON.stringify({ version: 1, subjects, entries }, null, 2), 'utf8');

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
    const until = async (pred, label, ms = 15_000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.fail(`T5-5b: timed out waiting for ${label}\nstderr=${stderr.slice(-800)}`);
    };
    try {
      send({ type: 'ui_ready' });
      await until(() => out.some((o) => o.type === 'menu' && o.items?.some((i) => String(i.label).includes('SWE-2.1'))), 'model registration');
      const asksBefore = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length;
      send({ type: 'write_tap' });
      await until(() => out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length > asksBefore, 'ask bar');
      const ask = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').at(-1).msg;
      send({ type: 'answer', id: ask.id, text: 'Check zephyr telemetry work status' });
      await until(() => out.some((o) => o.type === 'ui' && o.msg?.kind === 'agent' && o.msg?.e?.type === 'done'), 'turn done');
      await new Promise((r) => setTimeout(r, 150));

      const logDir = path.join(skDataDir, 'logs');
      const traceFiles = fs.readdirSync(logDir).filter((n) => /^recall-trace-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n));
      assert.ok(traceFiles.length >= 1, 'T5-5b: recall-trace jsonl must exist');
      const lines = fs.readFileSync(path.join(logDir, traceFiles[0]), 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
      const rt = lines.find((x) => x.kind === 'recall_trace');
      assert.ok(rt, 'T5-5b: recall_trace record must exist');
      assert.ok(Array.isArray(rt.explicitKeywords), `T5-5b: recall_trace.explicitKeywords must be array (got ${JSON.stringify(rt.explicitKeywords)})`);
      assert.ok(Array.isArray(rt.gatedOutKeywords) && rt.gatedOutKeywords.includes('work'), `T5-5b: recall_trace.gatedOutKeywords must include "work" (got ${JSON.stringify(rt.gatedOutKeywords)})`);
      assert.ok(Array.isArray(rt.ambientIds) && rt.ambientIds.includes('f_amb01'), `T5-5b: recall_trace.ambientIds must include f_amb01 (got ${JSON.stringify(rt.ambientIds)})`);
      assert.ok(typeof rt.ruleBlockTokens === 'number' && rt.ruleBlockTokens > 0, `T5-5b: recall_trace.ruleBlockTokens must be positive number (got ${JSON.stringify(rt.ruleBlockTokens)})`);
      console.log(`T5-5b pass: live recall_trace has explicitKeywords, gatedOutKeywords=${JSON.stringify(rt.gatedOutKeywords)}, ambientIds=${JSON.stringify(rt.ambientIds)}, ruleBlockTokens=${rt.ruleBlockTokens}`);
    } finally {
      child.stdin.end();
      child.kill();
      await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    }
  } finally {
    fs.rmSync(skHome, { recursive: true, force: true, maxRetries: 5 });
  }
}

testT55SelectionErrorSafeDefaultNeverFallsBackTo40();
await testT55LiveRecallTraceHasFourNewFields();
console.log('recall-safe-default tests (T5-5): passed');

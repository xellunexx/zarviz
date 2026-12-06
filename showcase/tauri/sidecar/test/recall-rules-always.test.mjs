// Pinned rules (rule: true) and core identity reach the prompt on every turn, verbatim and never trimmed, whatever
// config.ctxLayers is and whatever ambient selection does (design O9 section 7 "Standing rules", wish (c) and (d),
// risk R7). recall_trace.ruleBlockTokens counts only the rule rows that are really in the sent prompt.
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

const K = await import(modUrl('knowledge.mjs'));
const CL = await import(modUrl('ctxlayers.mjs'));
const ST = await import(modUrl('store.mjs'));

const count = (hay, needle) => String(hay).split(needle).length - 1;
const ruleRows = (text, ids) => String(text).split('\n').filter((l) => ids.some((id) => l.startsWith(`- ${id}: `)));

const RULE = 'Always verify every release artifact with checksums before shipping.';
const LONG_RULE = `pinned rule exact ${'r'.repeat(320)} with tail`;
const IDENT = 'Operator prefers to be called Xel.';
const EXPIRED_RULE = 'Until the launch week ends, double check every caption before posting.';
const ordinary = (n, word = 'daily life') => Array.from({ length: n }, (_, i) => ({ id: `f${i}`, text: `Ordinary memory number ${i} about ${word}.`, createdAt: 10 + i, updatedAt: 10 + i }));

// 1. ctxLayers off (raw facts reach assembleKnowledge): every pinned rule, every turn, verbatim, in the standing block.
{
  const facts = [
    { id: 'rule1', text: 'Ochak is called Xel, never sir, in every reply.', rule: true, createdAt: 1, updatedAt: 1 },
    { id: 'rule2', text: RULE, rule: true, createdAt: 2, updatedAt: 2 },
    { id: 'longrule', text: LONG_RULE, rule: true, createdAt: 3, updatedAt: 3 },
    { id: 'ident1', text: IDENT, createdAt: 4, updatedAt: 4 },
    ...ordinary(50),
  ];
  for (const text of ['hello', 'what should I do next', 'reply to my email']) {
    const out = K.assembleKnowledge({ text, registry: {}, entries: {}, facts, skills: [], jobs: [], now: 1_800_000_000_000 });
    for (const id of ['rule1', 'rule2', 'longrule']) {
      assert.ok(out.text.includes(`- ${id}: `), `F1: pinned rule ${id} reaches the prompt on ${JSON.stringify(text)}`);
      assert.ok(out.factIds.includes(id), `F1: factIds carries pinned rule ${id} on ${JSON.stringify(text)}`);
    }
    assert.ok(out.text.includes('Standing rules (always current; verbatim):'), `F1: standing rules block present on ${JSON.stringify(text)}`);
    assert.equal(count(out.text, RULE), 1, `F1: rule text appears exactly once on ${JSON.stringify(text)}`);
    assert.ok(out.text.includes(LONG_RULE), `F1: 320+ char rule appears at full text on ${JSON.stringify(text)}`);
    assert.ok(!/^- longrule: .{150,180}…$/m.test(out.text), 'F1: rule rows are never clipped like keyword cards');
    assert.ok(out.text.includes(`- ident1: ${IDENT}`), `F1 (identity, same hole): identity fact reaches the prompt on ${JSON.stringify(text)}`);
    assert.equal(out.ruleBlockTokens, CL.estTokens(ruleRows(out.text, ['rule1', 'rule2', 'longrule']).join('\n')), 'F1c: ruleBlockTokens equals the rule rows in the text');
  }
  console.log('F1 off pass: pinned rules + identity present on 3 turns, verbatim, once, unclipped');
}

// 2. Selection throws: the standing block is not part of selection, so rules stay.
{
  const facts = [{ id: 'rule2', text: RULE, rule: true }, ...ordinary(30, 'gardening')];
  const out = K.assembleKnowledge({ text: 'check the release', registry: {}, entries: {}, facts, skills: [], jobs: [], selectAmbient: () => { throw new Error('simulated selector failure'); } });
  assert.ok(typeof out.selectionError === 'string' && out.selectionError.includes('simulated selector failure'), 'F1: selectionError recorded');
  assert.equal(count(out.text, RULE), 1, 'F1: pinned rule still present (once) when selection throws');
  assert.deepEqual(out.ambientFactIds, [], 'F1: no ambient fallback on selection error');
  console.log('F1 throw pass: rule survives a selection error');
}

// 3. A keyword-linked rule is listed once (standing block), not again as a keyword hit; a rule typed only in the
//    index (memoryType rule, the migration's shape) is a standing rule too, exactly as the core layer hydrates it.
{
  const registry = { youtube: { aliases: ['youtube'] } };
  const entries = {};
  const facts = [];
  for (let i = 0; i < 5; i++) {
    facts.push({ id: `yt${i}`, text: `YouTube upload invariant ${i} stays private first.`, ...(i === 0 ? { rule: true } : {}) });
    entries[`fact:yt${i}`] = { kind: 'fact', id: `yt${i}`, keywords: ['youtube'], context: `YouTube ${i}` };
  }
  facts.push({ id: 'typed1', text: 'Never publish a video before the private review is done.' });
  entries['fact:typed1'] = { kind: 'fact', id: 'typed1', keywords: ['review'], memoryType: 'rule', context: 'Publishing rule' };
  for (let i = 0; i < 115; i++) {
    registry[`filler${i}`] = { aliases: [`filler${i}`] };
    facts.push({ id: `unrel${i}`, text: `Completely unrelated memory number ${i} about gardening.` });
    entries[`fact:unrel${i}`] = { kind: 'fact', id: `unrel${i}`, keywords: [`filler${i}`], context: `Filler ${i}` };
  }
  const out = K.assembleKnowledge({ text: 'Check youtube upload status', registry, entries, facts, skills: [], jobs: [], uncapped: true });
  assert.ok(out.explicitKeywords.includes('youtube'), 'fixture: youtube passes the explicit gate');
  assert.equal(count(out.text, 'YouTube upload invariant 0 stays private first.'), 1, 'F1: keyword-linked rule appears exactly once');
  assert.ok(out.text.includes('- yt1: '), 'fixture: ordinary keyword facts still load');
  assert.equal(count(out.text, 'Never publish a video before the private review is done.'), 1, 'F1: index-typed rule is a standing rule');
  const idle = K.assembleKnowledge({ text: 'hello', registry, entries, facts, skills: [], jobs: [] });
  assert.ok(idle.text.includes('- yt0: ') && idle.text.includes('- typed1: '), 'F1: both rules load with no keyword at all');
  console.log('F1 keyword pass: linked rule once, index-typed rule standing');
}

// 4. ctxLayers on (the composer filters identity/rules out exactly like sidekick does): rules sit in core only.
{
  const facts = [{ id: 'rule2', text: RULE, rule: true }, { id: 'ident1', text: IDENT }, ...ordinary(40)];
  const layered = CL.markIdentityFacts(ST.hydrateFactsFromKnowledge(facts, {}));
  const knowledgeFacts = layered.filter((f) => f.identity !== true && f.rule !== true);
  const core = CL.assembleCore({ facts: layered, commitments: [] });
  const out = K.assembleKnowledge({ text: 'release checksums', registry: {}, entries: {}, facts: knowledgeFacts, skills: [], jobs: [] });
  assert.equal(count(`${core.text}\n${out.text}`, RULE), 1, 'F1 on: rule text exactly once (core), no duplicate in Knowledge');
  assert.equal(count(`${core.text}\n${out.text}`, IDENT), 1, 'F1 on: identity exactly once (core)');
  assert.equal(out.ruleBlockTokens, 0, 'F1c on: knowledge carries no rule rows, so its rule tokens are 0');
  console.log('F1 on pass: rule and identity once, in core');
}

// 5. The product composer (sidekick livePrompt -> composeMemorySections -> the prompt the model receives).
async function composerTurn(ctxLayers) {
  const skHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `jarvis-f1-${ctxLayers}-`)));
  try {
    const dataRoot = path.join(skHome, 'data');
    const dataDir = path.join(dataRoot, 'Jarvis', 'Data');
    const fakeLog = path.join(skHome, 'fake-devin.ndjson');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({
      onboarded: true, setupVersion: 2, introDone: true, allowActions: true, provider: 'devin', model: 'devin/swe-2-1', replies: 'text', ctxLayers,
    }), 'utf8');
    const facts = [
      { id: 'f_rule01', text: RULE, rule: true, createdAt: Date.now() - 10_000 },
      { id: 'f_rule02', text: LONG_RULE, rule: true, createdAt: Date.now() - 10_000 },
      { id: 'f_rule03', text: EXPIRED_RULE, rule: true, createdAt: Date.now() - 10_000, expiresAt: Date.now() - 5_000 },
      { id: 'f_amb01', text: 'Calibration notes for zephyr telemetry sensors in the workshop.', createdAt: Date.now() - 9_000 },
      ...Array.from({ length: 35 }, (_, i) => ({ id: `f_pad${i}`, text: `The ordinary background archive note ${i} about daily work.`, createdAt: Date.now() - 8_000 + i })),
    ];
    fs.writeFileSync(path.join(dataDir, 'memory.json'), JSON.stringify({ version: 1, commitments: [], facts }, null, 2), 'utf8');
    const env = { ...process.env, HOME: skHome, USERPROFILE: skHome, JARVIS_DATA_DIR: dataRoot, JARVIS_NO_UPDATE_CHECK: '1', JARVIS_DEVIN: FAKE_DEVIN, FAKE_DEVIN_LOG: fakeLog, JARVIS_CLIPBOARD_MOCK: '' };
    for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$|^AGENTOPS_/.test(k)) delete env[k];
    const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let buf = '', stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) { try { out.push(JSON.parse(buf.slice(0, i))); } catch {} }
    });
    const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
    const until = async (pred, label, ms = 15_000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) { if (pred()) return; await new Promise((r) => setTimeout(r, 30)); }
      assert.fail(`F1 composer (${ctxLayers}): timed out waiting for ${label}\nstderr=${stderr.slice(-800)}`);
    };
    try {
      send({ type: 'ui_ready' });
      await until(() => out.some((o) => o.type === 'menu' && o.items?.some((i) => String(i.label).includes('SWE-2.1'))), 'model registration');
      const asksBefore = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length;
      send({ type: 'write_tap' });
      await until(() => out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length > asksBefore, 'ask bar');
      const ask = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').at(-1).msg;
      send({ type: 'answer', id: ask.id, text: 'What should I do next?' });
      await until(() => out.some((o) => o.type === 'ui' && o.msg?.kind === 'agent' && o.msg?.e?.type === 'done'), 'turn done');
      await new Promise((r) => setTimeout(r, 150));
      const prompts = fs.readFileSync(fakeLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l)).filter((x) => typeof x.prompt === 'string');
      assert.ok(prompts.length >= 1, `F1 composer (${ctxLayers}): the model received a prompt`);
      const logDir = path.join(dataDir, 'logs');
      const traceFile = fs.readdirSync(logDir).find((n) => /^recall-trace-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n));
      const trace = fs.readFileSync(path.join(logDir, traceFile), 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l)).find((x) => x.kind === 'recall_trace');
      return { prompt: prompts[0].prompt, trace };
    } finally {
      child.kill();
      await new Promise((r) => setTimeout(r, 100));
    }
  } finally {
    try { fs.rmSync(skHome, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  }
}

for (const mode of ['off', 'on']) {
  const { prompt, trace } = await composerTurn(mode);
  assert.equal(count(prompt, RULE), 1, `F1 composer (${mode}): pinned rule reaches the sent prompt exactly once`);
  assert.equal(count(prompt, LONG_RULE), 1, `F1 composer (${mode}): 320+ char rule reaches the sent prompt verbatim, once`);
  assert.equal(count(prompt, EXPIRED_RULE), 0, `F1 composer (${mode}): an expired rule is not sent`);
  const rows = ruleRows(prompt, ['f_rule01', 'f_rule02', 'f_rule03']);
  assert.equal(rows.length, 2, `F1 composer (${mode}): both active rule rows present, the expired one absent`);
  assert.equal(trace.ruleBlockTokens, CL.estTokens(rows.join('\n')), `F1c composer (${mode}): recall_trace.ruleBlockTokens equals the rule rows in the sent prompt (got ${trace.ruleBlockTokens})`);
  console.log(`F1 composer ${mode} pass: rules once in the sent prompt, ruleBlockTokens=${trace.ruleBlockTokens}`);
}

// 6. Unpin sticks (review F1-R1, QUESTIONS Q7=A). Rule-ness has one source: the fact. Unpinning a rule must take
//    it out of the prompt in both modes, also when the fact carries memoryType 'rule' (the migration's shape), and
//    the knowledge index must not keep a stale 'rule' type that hydration turns back into a rule. Runs the real
//    store pin/unpin (memory.json + knowledge index on disk) in a child process with its own temp HOME.
{
  const MU = await import(modUrl('memunify.mjs'));
  assert.equal(MU.buildFactIndexEntry({ id: 'u1', text: 'Plain fact after unpin' }, { memoryType: 'rule', rule: true }).memoryType !== 'rule', true, 'F1-R1: a non-rule fact never inherits a stale rule type from the old index entry');
  assert.equal(MU.buildFactIndexEntry({ id: 'u2', text: 'Likes tea' }, { memoryType: 'preference' }).memoryType, 'preference', 'F1-R1: a non-rule type still carries over from the old index entry');
  assert.equal(MU.buildFactIndexEntry({ id: 'u3', text: 'Pinned' , rule: true }, { memoryType: 'history' }).memoryType, 'rule', 'F1-R1: a pinned fact is indexed as a rule');
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-f1-unpin-')));
  try {
    const script = `
      import fs from 'node:fs'; import path from 'node:path';
      const st = await import(${JSON.stringify(modUrl('store.mjs'))});
      const kn = await import(${JSON.stringify(modUrl('knowledge.mjs'))});
      const cl = await import(${JSON.stringify(modUrl('ctxlayers.mjs'))});
      fs.mkdirSync(st.DIR, { recursive: true });
      const A = 'Never deploy the payments service on a Friday afternoon.';
      const B = 'Always run the migration dry run before the real batch.';
      fs.writeFileSync(path.join(st.DIR, 'memory.json'), JSON.stringify({ version: 1, commitments: [], facts: [
        { id: 'pa1', text: A, createdAt: 1, updatedAt: 1 },
        { id: 'pb1', text: B, rule: true, memoryType: 'rule', createdAt: 2, updatedAt: 2 },
        { id: 'pc1', text: 'Ochak drinks green tea in the morning.', createdAt: 3, updatedAt: 3 },
      ] }));
      st.reloadMemory?.();
      const idx = () => { const f = path.join(st.DIR, 'knowledge-index.json'); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')).entries ?? {} : {}; };
      const look = () => {
        const facts = st.listFacts(), entries = idx();
        const off = kn.assembleKnowledge({ text: 'hello', registry: {}, entries, facts, skills: [], jobs: [], now: Date.now() });
        const core = cl.assembleCore({ facts: cl.markIdentityFacts(st.hydrateFactsFromKnowledge(facts, entries)), commitments: [], now: Date.now() });
        return { offA: off.text.includes(A), offB: off.text.includes(B), onA: core.text.includes(A), onB: core.text.includes(B), rules: st.listRules().map((f) => f.id).sort(), typeA: entries['fact:pa1']?.memoryType ?? null, typeB: entries['fact:pb1']?.memoryType ?? null };
      };
      const out = {};
      await st.pinRule('pa1'); out.pinned = look();
      await st.unpinRule('pa1'); await st.unpinRule('pb1'); out.unpinned = look();
      await st.pinRule('pa1'); out.repinned = look();
      console.log('UNPIN ' + JSON.stringify(out));
    `;
    const env = { ...process.env, HOME: home, USERPROFILE: home, JARVIS_DATA_DIR: path.join(home, 'data') };
    const r = await new Promise((resolve) => {
      const c = spawn(process.execPath, ['--input-type=module', '-e', script], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let so = '', se = '';
      c.stdout.on('data', (d) => { so += d; }); c.stderr.on('data', (d) => { se += d; });
      c.on('close', (code) => resolve({ code, so, se }));
    });
    const line = r.so.split(/\r?\n/).find((l) => l.startsWith('UNPIN '));
    assert.ok(line, `F1-R1: unpin child ran (code=${r.code}) stderr=${r.se.slice(-600)}`);
    const { pinned, unpinned, repinned } = JSON.parse(line.slice(6));
    assert.deepEqual([pinned.offA, pinned.onA, pinned.offB, pinned.onB], [true, true, true, true], 'F1-R1 fixture: both pinned rules are sent in both modes');
    assert.deepEqual(unpinned.rules, [], 'F1-R1: listRules is empty after both unpins');
    assert.equal(unpinned.offA, false, 'F1-R1: an unpinned rule is not sent with ctxLayers off');
    assert.equal(unpinned.onA, false, 'F1-R1: an unpinned rule is not in core with ctxLayers on');
    assert.equal(unpinned.offB, false, 'F1-R1: an unpinned memoryType-rule fact is not sent with ctxLayers off');
    assert.equal(unpinned.onB, false, 'F1-R1: an unpinned memoryType-rule fact is not in core with ctxLayers on');
    assert.ok(unpinned.typeA !== 'rule' && unpinned.typeB !== 'rule', `F1-R1: the index keeps no stale rule type after unpin (got ${unpinned.typeA}, ${unpinned.typeB})`);
    assert.deepEqual([repinned.offA, repinned.onA, repinned.rules.includes('pa1')], [true, true, true], 'F1-R1: pinning again brings the rule back in both modes');
    console.log('F1-R1 unpin pass: unpinned rules leave the prompt in both modes; index keeps no stale rule type; re-pin works');
  } finally {
    try { fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  }
}

// 7. F1c counts every rendered rule row whatever its id looks like (review F1c-R1): synced or merged data can carry
//    ids with a colon or a space, and those rows are sent like any other.
{
  const facts = [
    { id: 'sync:ab12', text: 'Rule with a colon in its id stays counted.', rule: true },
    { id: 'old rule 7', text: 'Rule with spaces in its id stays counted.', rule: true },
    { id: 'plain1', text: 'Plain rule id.', rule: true },
  ];
  const out = K.assembleKnowledge({ text: 'hello', registry: {}, entries: {}, facts, skills: [], jobs: [] });
  const ids = facts.map((f) => f.id);
  const rows = ruleRows(out.text, ids);
  assert.equal(rows.length, 3, 'fixture: all three rule rows rendered');
  assert.equal(out.ruleBlockTokens, CL.estTokens(rows.join('\n')), `F1c-R1: ruleBlockTokens counts rows whose id has a colon or space (got ${out.ruleBlockTokens})`);
  assert.equal(K.ruleRowTokens('- a: x\n- b: y', ['a']), CL.estTokens('- a: x'), 'F1c-R1: only listed ids count');
  console.log('F1c ids pass: rows with colon/space ids are counted');
}

console.log('recall-rules-always tests: passed');

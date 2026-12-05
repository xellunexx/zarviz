// Builds a fully synthetic Jarvis Data tree plus a Claude transcript whose usage is internally consistent.
import fs from 'node:fs';
import path from 'node:path';
import { estTokens, parseArgs, writeJson } from './lib.mjs';

const args = parseArgs();
const data = args.data;
if (!data) throw new Error('mksynth.mjs needs --data <Jarvis Data dir>');
const FIXED = 1600, OH = 4;

const memory = {
  version: 1,
  commitments: [
    { id: 'c1', text: 'Send the ERP invoice', due: 1700000000000, createdAt: 1700000000000, status: 'open' },
    { id: 'c2', text: 'Gym', due: null, createdAt: 1700000001000, status: 'open', repeat: 'daily' },
    { id: 'c3', text: 'Call the accountant', due: null, createdAt: 1700000002000, status: 'open' },
  ],
  facts: [
    { id: 'f98a93d', text: 'Ochak wants to be called Xel, never sir.', memoryType: 'preference', createdAt: 1 },
    { id: 'fid2', text: 'Xel speaks English and Bulgarian; answer in the language he used.', memoryType: 'preference', createdAt: 2 },
    { id: 'fid3', text: 'Xel wants short, plain answers without filler.', memoryType: 'preference', createdAt: 3 },
    { id: 'rule1', text: 'Never queue a fact or skill from speech unless Xel explicitly asks.', memoryType: 'rule', rule: true, createdAt: 4 },
    { id: 'rule2', text: "Every save goes through Xel's confirm card.", memoryType: 'rule', rule: true, createdAt: 5 },
    { id: 'rule3', text: 'Coding lanes use the Devin CLI only.', memoryType: 'rule', rule: true, createdAt: 6 },
    ...Array.from({ length: 130 }, (_, i) => ({ id: `fsyn${i}`, text: i === 12 ? 'Synthetic note with sk-test-secret-123456789 inside' : `synthetic memory fact ${i}`, memoryType: 'history', createdAt: 10 + i })),
  ],
};
const knowledge = { version: 1, subjects: { youtube: { label: 'YouTube', aliases: ['youtube', 'price tag'] }, jarvis: { label: 'Jarvis', aliases: ['jarvis repo', 'sidecar'] } }, entries: {
  'fact:fsyn1': { kind: 'fact', id: 'fsyn1', keywords: ['youtube'], context: 'Price Tag upload status', memoryType: 'history' },
  'skill:demo': { kind: 'skill', id: 'demo', keywords: ['jarvis'], context: 'demo skill', paths: ['C:/lab/jbuz/jarvis/showcase/tauri/sidecar'], project: 'jarvis', howToSummary: 'demo only' },
} };
writeJson(path.join(data, 'memory.json'), memory);
writeJson(path.join(data, 'knowledge-index.json'), knowledge);
writeJson(path.join(data, 'jobs.json'), { version: 1, jobs: [{ id: 'j1', title: 'Price Tag short', brief: 'Upload the short', type: 'researcher', due: null, repeat: 'daily', createdAt: 1, runs: 0 }] });
writeJson(path.join(data, 'inflight.json'), { items: [] });
fs.writeFileSync(path.join(data, 'usage.jsonl'), `${JSON.stringify({ t: 1760000000000, model: 'synthetic', calls: 2, tools: 1, in: 10, cacheRead: 0, cacheWrite: 3000, out: 100, ms: 1000 })}\n`);
fs.mkdirSync(path.join(data, 'ledger'), { recursive: true });
fs.writeFileSync(path.join(data, 'ledger', 'journal-2026-12.jsonl'), '');
const skills = path.join(path.dirname(data), 'Skills', 'demo');
fs.mkdirSync(skills, { recursive: true });
fs.writeFileSync(path.join(skills, 'SKILL.md'), '---\nname: Demo\ndescription: Synthetic skill\n---\n\n1. Demonstrate the harness.\n');

const stamp = '[Fri 5 Dec 2026, 7:00:00 PM Europe/Sofia] ';
const sessionMessages = [
  { role: 'user', content: `${stamp}hello Jarvis, what is the Price Tag status? sk-test-secret-123456789` },
  { role: 'assistant', content: [{ type: 'text', text: 'Checking the upload status, Xel.' }, { type: 'tool_call', id: 'toolu_syn1', name: 'run_command', args: { command: 'synthetic status' } }] },
  { role: 'tool', content: [{ type: 'tool_result', toolCallId: 'toolu_syn1', content: 'Price Tag render is 80 percent complete.', isError: false }] },
  { role: 'assistant', content: [{ type: 'text', text: 'The Price Tag render is nearly done.' }] },
  { role: 'user', content: '[Fri 5 Dec 2026, 7:05:00 PM Europe/Sofia] thanks Jarvis' },
  { role: 'assistant', content: [{ type: 'text', text: 'Anytime, Xel.' }] },
];
writeJson(path.join(data, 'sessions', '20261205-190000-abc123.json'), { version: 1, id: '20261205-190000-abc123', startedAt: 1760000000000, lastActiveAt: 1760000000500, provider: 'anthropic', model: 'synthetic', messages: sessionMessages, provenance: {} });
fs.writeFileSync(path.join(data, 'sessions', '20261205-190000-abc123.folded.jsonl'), `${JSON.stringify({ at: 1759990000000, role: 'user', content: '[earlier] old synthetic turn' })}\n`);

// Three API calls: request 1, tool continuation, request 2. Every assistant usage is the exact visible prefix
// plus a constant invisible fixed cost. breakdown.mjs must infer that fixed remainder rather than hard-code it.
const rows = [], prefix = [];
const visibleText = (content) => content.map((p) => {
  if (p.type === 'text') return p.text;
  if (p.type === 'tool_use') return `tool_use ${p.name} ${JSON.stringify(p.input)}`;
  if (p.type === 'tool_result') return typeof p.content === 'string' ? p.content : (p.content ?? []).map((x) => x.text ?? '').join('\n');
  return '';
}).filter(Boolean).join('\n');
const pushUser = (content, at) => {
  rows.push({ type: 'user', message: { role: 'user', content }, uuid: `u${rows.length}`, timestamp: new Date(at).toISOString(), sessionId: 'synthetic-claude' });
  prefix.push(visibleText(content));
};
const pushAssistant = (content, at, requestId, outputTokens) => {
  const input = FIXED + prefix.reduce((n, text) => n + estTokens(text) + OH, 0);
  rows.push({ type: 'assistant', message: { role: 'assistant', id: `msg-${requestId}`, content, usage: { input_tokens: input, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: outputTokens } }, uuid: `u${rows.length}`, timestamp: new Date(at).toISOString(), sessionId: 'synthetic-claude', requestId });
  prefix.push(visibleText(content));
};
const t0 = 1760000000000;
pushUser([{ type: 'text', text: `<live-state>Live state current\nMemory #abc synthetic memory block</live-state>\n\n${sessionMessages[0].content}` }], t0);
pushAssistant([{ type: 'text', text: 'Checking the upload status, Xel.' }, { type: 'tool_use', id: 'toolu_syn1', name: 'run_command', input: { command: 'synthetic status' } }], t0 + 1000, 'req1', 20);
pushUser([{ type: 'tool_result', tool_use_id: 'toolu_syn1', content: 'Price Tag render is 80 percent complete.' }], t0 + 2000);
pushAssistant([{ type: 'text', text: 'The Price Tag render is nearly done.' }], t0 + 3000, 'req2', 15);
pushUser([{ type: 'text', text: '<live-state>Live state current\nMemory #abc synthetic memory block</live-state>\n\n[Fri 5 Dec 2026, 7:05:00 PM Europe/Sofia] thanks Jarvis' }], t0 + 4000);
pushAssistant([{ type: 'text', text: 'Anytime, Xel.' }], t0 + 5000, 'req3', 8);
const cdir = path.join(data, 'signin', 'claude-code', 'config', 'projects', 'C--synthetic');
fs.mkdirSync(cdir, { recursive: true });
fs.writeFileSync(path.join(cdir, 'synthetic-claude.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
console.log(`synthetic Data written: ${data} facts=${memory.facts.length} calls=3`);

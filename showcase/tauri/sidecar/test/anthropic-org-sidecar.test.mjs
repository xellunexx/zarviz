// The real sidekick.mjs on an Anthropic organization account, against a fake Anthropic API that behaves like the real
// one does for organization keys (measured live on 2026-12-13): no anthropic-workspace-id header → 400 "not scoped to a
// workspace", a workspace of another organization → 404, the right one → 200.
//   1. Before: an organization key with no workspace fails, and says to fix the workspace on the Model page.
//   2. The Model page saves the workspace after one free check (GET /v1/models), and the next request carries it.
//   3. A backup account with its own workspace; the primary runs out of credit → the same request goes to the backup.
// No network, no real key. Run: node test\anthropic-org-sidecar.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SIDEKICK = fileURLToPath(new URL('../sidekick.mjs', import.meta.url));
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-orgsidecar-')));
const data = path.join(home, 'data');
const dataDir = path.join(data, 'Jarvis', 'Data');
const logs = path.join(dataDir, 'logs');
process.env.HOME = process.env.USERPROFILE = home;
process.env.JARVIS_DATA_DIR = data;
for (const k of Object.keys(process.env)) if (/^ANTHROPIC_/.test(k)) delete process.env[k];
const { openAuth } = await import('../providers.mjs');

const KEY1 = 'sk-ant-FAKE-org-primary', KEY2 = 'sk-ant-FAKE-org-backup';
const WS1 = 'wrkspc_01FakePrimaryWorkspace', WS2 = 'wrkspc_01FakeBackupWorkspace0';
const ORG = { [KEY1]: WS1, [KEY2]: WS2 }; // each key's organization has one workspace here
let primaryBroke = false; // the primary account out of credit
const hits = [];
const sse = (text) => [
  ['message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } } }],
  ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }],
  ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } }],
  ['message_stop', { type: 'message_stop' }],
].map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join('');
const api = http.createServer((req, res) => {
  // The SDK gg-ai uses (1.8.0) sends the key as a bearer token; the free check sends x-api-key. Anthropic takes both.
  const key = req.headers['x-api-key'] ?? String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const ws = req.headers['anthropic-workspace-id'] ?? null;
  hits.push({ method: req.method, url: req.url, key, ws });
  req.resume();
  const fail = (status, type, message) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ type: 'error', error: { type, message } })); };
  if (!ORG[key]) return fail(401, 'authentication_error', 'invalid x-api-key');
  if (!ws) return fail(400, 'invalid_request_error', 'This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header.');
  if (ws !== ORG[key]) return fail(404, 'not_found_error', 'Workspace not found');
  if (req.url.startsWith('/v1/models')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'claude-sonnet-5-5' }], has_more: false })); }
  if (key === KEY1 && primaryBroke) return fail(400, 'invalid_request_error', 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.');
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(sse(key === KEY2 ? 'Answered on the backup.' : 'Answered on the primary.'));
});
await new Promise((r) => api.listen(0, '127.0.0.1', r));
const apiBase = `http://127.0.0.1:${api.address().port}`;

function start() {
  const env = { ...process.env, HOME: home, USERPROFILE: home, JARVIS_DATA_DIR: data, JARVIS_DEVIN: path.join(home, 'no-devin.cmd') };
  for (const k of Object.keys(env)) if (/_API_KEY$|^ANTHROPIC_|^JARVIS_HANDS$|^JARVIS_AGENT$/.test(k)) delete env[k];
  const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '', buf = '';
  const out = [];
  child.stderr.on('data', (d) => { err += d; });
  child.stdout.on('data', (d) => { buf += d; for (let k; (k = buf.indexOf('\n')) >= 0; buf = buf.slice(k + 1)) { try { out.push(JSON.parse(buf.slice(0, k))); } catch { /* not a message */ } } });
  return {
    err: () => err, out,
    send: (m) => child.stdin.write(JSON.stringify(m) + '\n'),
    states: () => out.filter((o) => o.type === 'panel' && o.msg?.kind === 'state').map((o) => o.msg.state),
    notes: () => out.filter((o) => o.type === 'panel' && o.msg?.kind === 'note').map((o) => o.msg),
    asks: () => out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').map((o) => o.msg),
    agentEvents: () => out.filter((o) => o.type === 'ui' && o.msg?.kind === 'agent').map((o) => o.msg.e),
    async stop() { child.stdin.end(); child.kill(); await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r))); },
  };
}
const settle = (ms) => new Promise((r) => setTimeout(r, ms));
const logText = () => (fs.existsSync(logs) ? fs.readdirSync(logs).filter((f) => f.endsWith('.log')).map((f) => fs.readFileSync(path.join(logs, f), 'utf8')).join('') : '');
async function until(pred, what, s, tries = 400) {
  for (let i = 0; i < tries; i++) { if (pred()) return; await settle(50); }
  assert.fail(`timed out waiting for ${what}\nhits: ${JSON.stringify(hits.map((h) => [h.method, h.url, h.key.slice(-7), h.ws]))}\nlog:\n${logText().slice(-2500)}\nstderr:\n${s.err().slice(-2500)}`);
}
async function typeText(s, text) {
  const before = s.asks().length;
  s.send({ type: 'write_tap' });
  await until(() => s.asks().length > before, 'the type-to-ask field', s);
  s.send({ type: 'answer', id: s.asks().at(-1).id, text });
}
const messagesHits = () => hits.filter((h) => h.method === 'POST' && h.url.includes('/messages'));
const anthropicRow = (s) => s.states().at(-1)?.providers.find((p) => p.id === 'anthropic');

let s = null;
try {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ onboarded: true, setupVersion: 2, introDone: true, provider: 'anthropic', model: 'claude-sonnet-5-5', replies: 'text' }));
  const auth = openAuth();
  const forever = Date.now() + 3600_000;
  await auth.setCredentials('anthropic', { accessToken: KEY1, refreshToken: '', expiresAt: forever, baseUrl: apiBase });
  s = start();
  s.send({ type: 'ui_ready' });
  s.send({ type: 'panel_open' });
  await until(() => anthropicRow(s)?.org, 'the Anthropic row with its organization part', s);
  assert.equal(anthropicRow(s).org.workspaceId, null, 'no workspace yet');
  assert.equal(anthropicRow(s).org.backup.keySaved, false, 'no backup yet');

  // 1. Before: the organization key alone.
  await typeText(s, 'answer briefly');
  await until(() => s.agentEvents().some((e) => e.type === 'error'), 'the failed request', s);
  assert.equal(messagesHits().length >= 1 && messagesHits().every((h) => h.ws === null), true, 'it went out without a workspace');
  assert.match(s.agentEvents().filter((e) => e.type === 'error').at(-1).message, /workspace ID/i, 'and says to fix the workspace, not to sign in again');

  // 2. The Model page: a workspace of another organization is refused and nothing is saved...
  s.send({ type: 'panel_orgkey', slot: 'primary', key: '', workspaceId: WS2 });
  await until(() => s.notes().some((n) => /Nothing was saved/.test(n.text)), 'the refused workspace', s);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8')).anthropicWorkspaceId ?? '', '', 'the wrong workspace was not saved');
  // ...the right one is checked, saved, and the next request carries it.
  s.send({ type: 'panel_orgkey', slot: 'primary', key: '', workspaceId: WS1 });
  await until(() => s.notes().some((n) => /Anthropic is connected \(workspace /.test(n.text)), 'the saved workspace', s);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8')).anthropicWorkspaceId, WS1);
  assert.equal(hits.some((h) => h.url.startsWith('/v1/models') && h.ws === WS1), true, 'the check was a free models request with the workspace');
  await until(() => anthropicRow(s)?.org?.workspaceId === WS1 && anthropicRow(s).org.check?.ok === true, 'the row showing the checked workspace', s);
  const before2 = messagesHits().length;
  await settle(2100); // refreshAuth's request-time cache is two seconds
  await typeText(s, 'answer briefly again');
  await until(() => s.agentEvents().some((e) => e.type === 'done') && messagesHits().slice(before2).some((h) => h.key === KEY1 && h.ws === WS1), 'a request with the workspace', s);
  assert.ok(messagesHits().slice(before2).filter((h) => h.key === KEY1).every((h) => h.ws === WS1), 'every request on the primary named its workspace');

  // 3. A backup account (its key already saved elsewhere, for this local API) gets its own workspace on the Model page.
  await auth.setCredentials('anthropic-backup', { accessToken: KEY2, refreshToken: '', expiresAt: forever, baseUrl: apiBase });
  s.send({ type: 'panel_orgkey', slot: 'backup', key: '', workspaceId: WS2 });
  await until(() => s.notes().some((n) => /backup is connected/.test(n.text)), 'the saved backup', s);
  await until(() => anthropicRow(s)?.org?.backup?.keySaved === true && anthropicRow(s).org.backup.workspaceId === WS2, 'the backup row', s);
  // The primary runs out of credit: the request runs again on the backup, quietly, with the backup's workspace.
  primaryBroke = true;
  const before3 = messagesHits().length, errorsBefore = s.agentEvents().filter((e) => e.type === 'error').length;
  await settle(2100);
  await typeText(s, 'one more, please');
  await until(() => messagesHits().slice(before3).some((h) => h.key === KEY2), 'the request on the backup', s);
  await until(() => /account_switch/.test(logText()), 'the switch on record', s);
  assert.ok(messagesHits().slice(before3).filter((h) => h.key === KEY2).every((h) => h.ws === WS2), 'the backup named its own workspace');
  assert.match(logText(), /account_cool.*"slot":"primary".*"kind":"credit"/, 'the primary rests, out of credit');
  assert.match(logText(), /account_switch.*"from":"primary".*"to":"backup"/, 'and the backup took over');
  await settle(800);
  assert.equal(s.agentEvents().filter((e) => e.type === 'error').length, errorsBefore, 'no error was shown: the backup answered');
  s.send({ type: 'panel_open' });
  await until(() => Number.isFinite(anthropicRow(s)?.org?.cooled?.primary), 'the row showing the primary resting', s);

  // Nothing secret anywhere: not in the log, the settings or what the panel was sent.
  assert.doesNotMatch(logText(), /FAKE/, 'no key in the log');
  assert.doesNotMatch(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'), /FAKE/, 'no key in the settings');
  assert.doesNotMatch(JSON.stringify(s.states()), /FAKE/, 'no key in the panel state');
  console.log('anthropic org sidecar test: passed');
} finally {
  if (s) await s.stop().catch(() => {});
  api.close();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}

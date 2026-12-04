// The real sidekick.mjs with GG Coder's shared Claude marker set but no Jarvis-owned Claude credential:
// the Claude card stays signed out, and startup does not start the Claude Code installer for another app's marker.
// No network, no real credential. Run: node test\claudemarker-sidecar.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SIDEKICK = fileURLToPath(new URL('../sidekick.mjs', import.meta.url));
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-claudemarker-')));
const data = path.join(home, 'data');
const dataDir = path.join(data, 'Jarvis', 'Data');
const logs = path.join(dataDir, 'logs');
const claudeHome = path.join(dataDir, 'signin', 'claude-code');
process.env.HOME = process.env.USERPROFILE = home;
process.env.JARVIS_DATA_DIR = data;
const { openAuth } = await import('../providers.mjs');
const { CLAUDE_CODE_HOME } = await import('../claudeauth.mjs');
const { claudeCodeBinaryPath } = await import('@kenkaiiii/gg-core');

const apiHits = [];
const api = http.createServer((req, res) => {
  apiHits.push(`${req.method} ${req.url}`);
  req.resume();
  res.writeHead(401, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'fake Anthropic key rejected' } }));
});
await new Promise((r) => api.listen(0, '127.0.0.1', r));
const apiBase = `http://127.0.0.1:${api.address().port}`;

function start() {
  const env = { ...process.env, HOME: home, USERPROFILE: home, JARVIS_DATA_DIR: data, JARVIS_DEVIN: path.join(home, 'no-devin.cmd') };
  for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$/.test(k)) delete env[k];
  const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '', buf = '';
  const out = [];
  child.stderr.on('data', (d) => { err += d; });
  child.stdout.on('data', (d) => { buf += d; for (let k; (k = buf.indexOf('\n')) >= 0; buf = buf.slice(k + 1)) { try { out.push(JSON.parse(buf.slice(0, k))); } catch { /* not a message */ } } });
  return {
    err: () => err, out,
    send: (m) => child.stdin.write(JSON.stringify(m) + '\n'),
    states: () => out.filter((o) => o.type === 'panel' && o.msg?.kind === 'state').map((o) => o.msg.state),
    asks: () => out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').map((o) => o.msg),
    async stop() { child.stdin.end(); child.kill(); await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r))); },
  };
}
const settle = (ms) => new Promise((r) => setTimeout(r, ms));
const logText = () => (fs.existsSync(logs) ? fs.readdirSync(logs).filter((f) => f.endsWith('.log')).map((f) => fs.readFileSync(path.join(logs, f), 'utf8')).join('') : '');
async function until(pred, what, s) {
  for (let i = 0; i < 240; i++) { if (pred()) return; await settle(50); }
  assert.fail(`timed out waiting for ${what}\nlog:\n${logText().slice(-2000)}\nstderr:\n${s.err().slice(-2000)}`);
}
async function typeText(s, text) {
  const before = s.asks().length;
  s.send({ type: 'write_tap' });
  await until(() => s.asks().length > before, 'the type-to-ask field', s);
  s.send({ type: 'answer', id: s.asks().at(-1).id, text });
}

let s = null;
try {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ onboarded: true, setupVersion: 2, introDone: true, provider: 'anthropic', model: 'claude-sonnet-5-5', replies: 'text' }));
  const auth = openAuth();
  await auth.setClaudeCodeLogin(); // the shared, non-secret marker another gg app owns
  assert.equal(await auth.hasClaudeCodeLogin(), true, 'test setup really set the shared marker');
  assert.equal(fs.existsSync(claudeHome), false, 'test setup has no Jarvis-owned Claude home');
  s = start();
  s.send({ type: 'ui_ready' });
  s.send({ type: 'panel_open' });
  await until(() => s.states().length > 0, 'the panel state', s);
  const row = s.states().at(-1).providers.find((p) => p.id === 'anthropic');
  assert.equal(row.signedIn, false, 'the Claude sign-in card ignores the foreign shared marker');
  await settle(500);
  assert.equal(fs.existsSync(claudeHome), false, 'claudeCode.start() was not called for the foreign marker');
  assert.doesNotMatch(logText(), /claude_code_install/, 'no Claude Code install was started');

  const binary = claudeCodeBinaryPath({ home: CLAUDE_CODE_HOME });
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  try { fs.linkSync(process.execPath, binary); } catch { fs.copyFileSync(process.execPath, binary); }
  await auth.setCredentials('anthropic', { accessToken: 'fake-key', refreshToken: '', expiresAt: Date.now() + 3600_000, baseUrl: apiBase });
  await settle(2100); // refreshAuth's request-time cache is two seconds
  await typeText(s, 'answer briefly');
  await until(() => apiHits.length > 0, 'the request to use the Anthropic API fallback instead of Claude Code', s);
  assert.equal(apiHits.some((h) => h.includes('/messages')), true, `the Anthropic API endpoint was used: ${apiHits.join(', ')}`);
  console.log('claude marker sidecar test: passed');
} finally {
  if (s) await s.stop().catch(() => {});
  api.close();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}

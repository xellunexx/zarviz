// The Anthropic organization accounts wired through the agents and side calls: the launcher guardrail lets the metered
// API run only through an organization account, a background agent's credentials carry their workspace (data only), and
// a side call (brain.mjs) really sends the workspace header on the wire through gg-agent and gg-ai.
// No network, no real key. Run: node test\anthropic-org-wiring.test.mjs
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-orgwiring-')));
process.env.HOME = process.env.USERPROFILE = home;
for (const k of Object.keys(process.env)) if (/^ANTHROPIC_/.test(k)) delete process.env[k];

const { assertLauncherRoute, createAgents, orgAccountOf } = await import('../agents.mjs');
const { oneShot } = await import('../brain.mjs');
const { checkLink, checkOpen, checkRead, checkWrite } = await import('../safety.mjs');

const WS = 'wrkspc_01FakeWorkspaceAAAA', KEY = 'sk-ant-FAKE-org-key-1';

// ---------- the launcher guardrail ----------
{
  const md = (extra) => ({ provider: 'anthropic', model: 'claude-opus-5-5', route: 'api', ...extra });
  assert.throws(() => assertLauncherRoute(md()), /forbidden/i, 'a bare metered key is still refused');
  assert.doesNotThrow(() => assertLauncherRoute(md({ org: { slot: 'primary', workspaceId: WS } })), 'an organization account may run it');
  assert.doesNotThrow(() => assertLauncherRoute(md({ org: { slot: 'backup', workspaceId: WS } })));
  assert.throws(() => assertLauncherRoute(md({ org: { slot: 'primary', workspaceId: 'not-a-workspace' } })), /forbidden/i, 'a made-up workspace is not an organization account');
  assert.throws(() => assertLauncherRoute(md({ org: { slot: 'other', workspaceId: WS } })), /forbidden/i, 'only the two accounts');
  assert.throws(() => assertLauncherRoute(md({ org: { slot: 'primary' } })), /forbidden/i, 'a slot without its workspace');
  assert.throws(() => assertLauncherRoute({ provider: 'anthropic', model: 'x', org: { slot: 'primary', workspaceId: '' } }), /forbidden/i);
  assert.deepEqual(orgAccountOf(md({ org: { slot: 'backup', workspaceId: ` ${WS} ` } })), { slot: 'backup', workspaceId: WS }, 'names only, trimmed');
  assert.equal(orgAccountOf(md({ org: { slot: 'primary', workspaceId: WS, key: KEY } })).key, undefined, 'a key in md never comes through');
  assert.equal(orgAccountOf(null), null);
}

// ---------- a background agent on an organization account: its credentials carry the workspace ----------
{
  const root = path.join(home, 'Jarvis');
  const children = [];
  const fork = (runner, args, opts) => {
    const c = new EventEmitter();
    Object.assign(c, { runner, opts, sent: [], connected: true, signals: [], send(m) { c.sent.push(m); }, kill(sig) { c.signals.push(sig); setImmediate(() => c.emit('close', null, sig)); } });
    children.push(c);
    return c;
  };
  const asked = [];
  let workspace = WS;
  const config = {
    model: async () => ({ provider: 'anthropic', model: 'claude-opus-5-5', route: 'api', org: { slot: 'backup', workspaceId: WS } }),
    creds: async (m) => { asked.push(m); return { accessToken: KEY, accountId: undefined, workspaceId: workspace }; },
    allowActions: () => true, image: () => null, open: async () => {}, reveal: async () => {},
  };
  const mgr = createAgents({ fork, ui: () => {}, config, root, userName: 'Ken', runner: '/x/agentrun.mjs', safety: { checkRead, checkWrite, checkOpen, checkLink }, home, now: () => Date.now() });
  const a = await mgr.start({ type: 'researcher', title: 'Org run', brief: 'Look something up.' });
  const c = children[0];
  assert.deepEqual(c.sent[0].model.org, { slot: 'backup', workspaceId: WS }, 'the worker is told which organization account pays');
  const saved = fs.readFileSync(path.join(a.dir, '.agent.json'), 'utf8');
  assert.match(saved, new RegExp(WS), 'the saved run names its workspace');
  assert.doesNotMatch(saved, /FAKE/, 'and never its key');
  const tick = () => new Promise((r) => setTimeout(r, 300));
  c.emit('message', { t: 'creds', id: 1 }); await tick();
  assert.deepEqual(c.sent.at(-1), { t: 'reply', id: 1, value: { apiKey: KEY, accountId: undefined, workspaceId: WS } }, 'the key and its workspace, as data');
  assert.deepEqual(asked.at(-1).org, { slot: 'backup', workspaceId: WS }, 'the sidecar is asked for that organization account');
  workspace = null;
  c.emit('message', { t: 'creds', id: 2 }); await tick();
  assert.deepEqual(c.sent.at(-1), { t: 'reply', id: 2, value: { apiKey: KEY, accountId: undefined } }, 'no workspace: the reply is as before');
  await mgr.stop?.(a.id).catch?.(() => {});
}

// ---------- a side call sends the workspace on the wire (brain.mjs → gg-agent → gg-ai → the fetch) ----------
const sse = (text) => [
  ['message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } } }],
  ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }],
  ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } }],
  ['message_stop', { type: 'message_stop' }],
].map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join('');
const realFetch = globalThis.fetch;
const wire = [];
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input.url;
  const h = new Headers(init?.headers ?? input?.headers);
  // The SDK gg-ai uses (1.8.0) sends the key as a bearer token.
  wire.push({ url, workspace: h.get('anthropic-workspace-id'), key: h.get('x-api-key') ?? String(h.get('authorization') ?? '').replace(/^Bearer\s+/i, '') });
  return new Response(sse('All good.'), { status: 200, headers: { 'content-type': 'text/event-stream' } });
};
try {
  // Organization account: every request names the workspace of the key it was sent with.
  const org = await oneShot({ system: 'Be brief.', text: 'Say hi.', provider: 'anthropic', model: 'claude-sonnet-5-5', cc: null, cwd: home,
    credsFor: async () => ({ accessToken: KEY, workspaceId: WS, slot: 'primary', org: true }) });
  assert.equal(org.text, 'All good.');
  assert.ok(wire.length >= 1 && wire.every((w) => w.url.startsWith('https://api.anthropic.com/')), `the requests went to Anthropic: ${wire.map((w) => w.url).join(', ')}`);
  assert.ok(wire.every((w) => w.workspace === WS), 'each one carried the workspace header');
  assert.ok(wire.every((w) => w.key === KEY), 'and the key it belongs to');
  // A key scoped to one workspace: no header, as before.
  wire.length = 0;
  await oneShot({ system: 'Be brief.', text: 'Say hi.', provider: 'anthropic', model: 'claude-sonnet-5-5', cc: null, cwd: home,
    credsFor: async () => ({ accessToken: 'sk-ant-FAKE-plain', workspaceId: null, slot: 'primary', org: false }) });
  assert.ok(wire.length >= 1 && wire.every((w) => w.workspace === null), 'no organization account: no workspace header');
  // An organization account among the accounts, but this request's key has none (the other account): no header for it.
  wire.length = 0;
  await oneShot({ system: 'Be brief.', text: 'Say hi.', provider: 'anthropic', model: 'claude-sonnet-5-5', cc: null, cwd: home,
    credsFor: async () => ({ accessToken: 'sk-ant-FAKE-plain', workspaceId: null, slot: 'backup', org: true }) });
  assert.ok(wire.length >= 1 && wire.every((w) => w.workspace === null), 'the header follows the key, not the account list');
} finally {
  globalThis.fetch = realFetch;
}

// ---------- the sidecar's glue (sidekick.mjs runs at import, so its lines are read as text) ----------
{
  const src = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  assert.match(src, /extraSlots: \[BACKUP_KEY_SLOT\], extraNames: Object\.values\(WORKSPACE_ENV\)/, 'the .env puts the backup key back and offers the workspace names');
  assert.match(src, /\.\.\.\(config\.provider === 'anthropic' && credsOrg \? \{ fetch: accountFetch\(\(\) => chatAccount\) \} : \{\}\)/, 'the chat sends the workspace of its account');
  assert.match(src, /creds: \(m\) => credsFor\(m\.provider, m\.model, \{ needWorkspace: !!m\?\.org \}\)/, 'a background agent is given its organization account');
  assert.match(src, /if \(accountLimits\.isLimited\('signin'\)\) \{/, 'Claude Code moves off a used-up sign-in');
  assert.match(src, /const acctOut = !out && !retryNext && !controller\.signal\.aborted && !stalled && config\.provider === 'anthropic'/, 'a used-up account hands the request on, backups on or not');
  assert.match(src, /const lim = out \|\| acctOut \|\|/, 'the platform is not marked while another account takes the request');
  const ar = fs.readFileSync(new URL('../agentrun.mjs', import.meta.url), 'utf8');
  assert.match(ar, /md\.provider === 'anthropic' && md\.org \? \{ fetch: boundWorkspaceFetch\(\(\) => account\) \}/, 'the worker builds the workspace fetch itself');
  assert.match(ar, /assertLauncherRoute\(\{ provider: md\.provider, model: md\.model, route, \.\.\.\(md\.org \? \{ org: md\.org \} : \{\}\) \}\)/, 'and checks the guardrail with the same names');
}

fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
console.log('anthropic org wiring tests passed');
process.exit(0);

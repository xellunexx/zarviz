import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';
import { accountSwitch } from '../limits.mjs';
import { boundWorkspaceFetch, checkAccount } from '../anthropicorg.mjs';
import { jarvisClaudeEnv, jarvisClaudeAccountEnv } from '../claudeauth.mjs';
import { ClaudeCodeAgent, ownSdkOptions } from '../claudecode.mjs';
import { agentEvents } from '../agentstream.mjs';

const now = new Date(2026, 10, 16, 12, 0, 0).getTime();
const err = (message, extra = {}) => Object.assign(new Error(message), extra);
const side = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
const agentsSrc = fs.readFileSync(new URL('../agents.mjs', import.meta.url), 'utf8');
const agentrunSrc = fs.readFileSync(new URL('../agentrun.mjs', import.meta.url), 'utf8');

const results = [];
async function test(id, fn) {
  try {
    await fn();
    results.push({ id, ok: true });
    console.log(`PASS ${id}`);
  } catch (e) {
    results.push({ id, ok: false, message: String(e?.message ?? e) });
    console.error(`FAIL ${id}: ${e?.message ?? e}`);
  }
}

// Helper: load real panel.js in linkedom (with optional unreduced motion to reproduce closing animation races)
async function loadPanel({ reducedMotion = true } = {}) {
  const ROOT = new URL('../../../panel/', import.meta.url);
  const html = fs.readFileSync(new URL('index.html', ROOT), 'utf8').replace(/<script[\s\S]*?<\/script>/g, '');
  const w = parseHTML(html);
  const noop = new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => 0 : k === 'then' ? undefined : noop), apply: () => noop, construct: () => noop });
  const sent = [];
  const capture = (...a) => { const s = a.map(String).join(' '); const m = s.match(/^\[preview\] would send (.*)$/); if (m) sent.push(JSON.parse(m[1])); };
  const page = {
    matchMedia: () => ({ matches: reducedMotion, addEventListener() {} }), innerWidth: 800, innerHeight: 600, devicePixelRatio: 1, Jarvis: noop,
    requestAnimationFrame: () => 0, cancelAnimationFrame() {}, performance, Date, Math, JSON, Promise, Map, Set, setTimeout, clearTimeout, setInterval, clearInterval, URLSearchParams,
    location: { search: '?tab=model' }, navigator: { platform: 'MacIntel', userAgent: 'Macintosh' },
    console: { log: capture, info() {}, warn() {}, error() {}, debug() {} },
    fetch: () => Promise.resolve({ json: () => ({ updates: [] }) }), CSS: { escape: (s) => String(s).replace(/["\\]/g, '\\$&') },
    getComputedStyle: () => ({ rowGap: '0', getPropertyValue: () => '' }),
    document: w.document,
  };
  for (const k of ['Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'Node', 'HTMLElement']) if (k in w.window) page[k] = w.window[k];
  page.window = page; page.self = page;
  page.addEventListener = () => {}; page.removeEventListener = () => {};
  w.window.HTMLCanvasElement.prototype.getContext = () => noop;
  w.window.HTMLElement.prototype.focus = function () {};
  w.window.HTMLElement.prototype.getClientRects = () => (reducedMotion ? [] : [{ left: 0, top: 0, width: 10, height: 10 }]);
  w.window.HTMLElement.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, width: 10, height: 10, right: 10, bottom: 10 });
  w.window.HTMLElement.prototype.animate = () => {
    const finished = reducedMotion ? Promise.resolve() : new Promise((r) => setTimeout(r, 160));
    return { finished, cancel() {} };
  };
  vm.runInContext(fs.readFileSync(new URL('panel.js', ROOT), 'utf8'), vm.createContext(page));
  const real = page.__panel;
  let sample = null;
  page.__panel = (m) => { if (m.kind === 'state') sample = m.state; return real(m); };
  await new Promise((r) => setTimeout(r, 20));
  return { w, page, sent, getSample: () => sample, sendState: (st) => real({ kind: 'state', state: st }) };
}

// 1. failover-1 (blocker)
await test('failover-1', async () => {
  const realMessages = [
    "You've hit your 5-hour limit · resets 4pm",
    "You've hit your weekly limit · resets Fri 12pm",
    "You've hit your Opus limit · resets 6pm",
    "You've hit your Sonnet limit · resets 6pm",
    'Claude AI usage limit reached',
  ];
  for (const msg of realMessages) {
    const sw = accountSwitch({ source: 'signin', err: err(msg), now });
    assert.ok(sw && sw.source === 'signin' && sw.kind === 'limit', `expected signin switch for "${msg}", got ${JSON.stringify(sw)}`);
  }
  assert.equal(accountSwitch({ source: 'signin', err: err('429 Too Many Requests', { statusCode: 429 }), now }), null, 'plain 429 must not switch signin');
  assert.match(side, /onRateLimit\s*:/, 'sidekick.mjs must pass onRateLimit to ClaudeCodeAgent');
  assert.match(side, /accountSwitch\(\{\s*source:\s*slot,\s*err,\s*rateLimit\b/, 'coolAccount must forward rateLimit to accountSwitch');
});

// 2. D1 proof: Jarvis's own Claude Code route has no user settings, no hooks, no user MCP servers, no shell tool
await test('d1-jarvis-route-isolation', async () => {
  for (const ultracode of [false, true]) {
    let seen = null;
    const query = ({ options }) => {
      seen = options;
      const it = (async function* () { yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's1' }; })();
      return Object.assign(it, { interrupt: async () => {}, close: () => {} });
    };
    const a = new ClaudeCodeAgent({ model: 'claude-sonnet-5-5', system: 'You are Jarvis.', tools: [], executable: '/bin/claude', cwd: '/tmp', env: { ANTHROPIC_API_KEY: 'test-key-primary' }, query, ultracode, onRateLimit: () => {} });
    for await (const _ of agentEvents(a.prompt('hi'))) { /* drain */ }
    assert.deepEqual(seen.settingSources, [], `ultracode=${ultracode}: no user/project/local settings`);
    assert.equal(seen.hooks, undefined, `ultracode=${ultracode}: no hooks`);
    assert.equal(seen.strictMcpConfig, true, `ultracode=${ultracode}: strictMcpConfig`);
    assert.deepEqual(Object.keys(seen.mcpServers), ['gg'], `ultracode=${ultracode}: only Jarvis's in-process bridge MCP`);
    if (!ultracode) {
      assert.deepEqual(seen.tools, [], 'no built-in Claude Code tools');
      assert.equal((await seen.canUseTool('Bash', {})).behavior, 'deny');
    } else {
      assert.ok(seen.disallowedTools.includes('Bash') && seen.disallowedTools.includes('PowerShell'), 'ultracode denies shell tools');
      assert.equal((await seen.canUseTool('Bash', {})).behavior, 'deny');
    }
  }
});

// 3. D1: own Claude Code route never carries org key or workspace, never asks "billed to"
await test('d1-own-no-org-billing', async () => {
  const saved = { ...process.env };
  Object.assign(process.env, { ANTHROPIC_API_KEY: 'test-key-primary', ANTHROPIC_AUTH_TOKEN: 'test-tok', ANTHROPIC_CUSTOM_HEADERS: 'anthropic-workspace-id: wrkspc_TestAAAA01' });
  try {
    const o = ownSdkOptions({ access: 'edit', cwd: '/tmp', bridge: { config: {}, allowedTools: () => [] }, executable: '/bin/claude', authEnv: { ANTHROPIC_API_KEY: 'test-key-backup', ANTHROPIC_CUSTOM_HEADERS: 'anthropic-workspace-id: wrkspc_TestBBBB02' } });
    assert.equal('ANTHROPIC_API_KEY' in o.env, false, 'own route must never carry ANTHROPIC_API_KEY even if authEnv passed');
    assert.equal('ANTHROPIC_AUTH_TOKEN' in o.env, false, 'own route must never carry ANTHROPIC_AUTH_TOKEN');
    assert.ok(!String(o.env.ANTHROPIC_CUSTOM_HEADERS ?? '').includes('wrkspc_Test'), 'own route must never carry org workspace header');
  } finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); }
  assert.doesNotMatch(agentsSrc, /billed to the Anthropic organization account/, 'agents.mjs must not offer org billing for own Claude Code');
  assert.doesNotMatch(side, /function claudeOrgFor/, 'sidekick.mjs must remove claudeOrgFor');
});

// 4. failover-2: account hops must not starve model-backup retry and must cool the last account
await test('failover-2', async () => {
  assert.match(side, /accountRetryCount|accountHops/, 'sidekick.mjs must track account hops separately from model-backup retryCount');
  assert.doesNotMatch(side, /retryCount < ACCOUNT_SLOTS\.length \? await accountOut\(err\) : null/, 'accountOut must not share retryCount with model backups');
});

// 5. failover-3: acctOut must not null agent before finally syncSession()
await test('failover-3', async () => {
  const m = side.match(/if \(acctOut\) \{([\s\S]*?)\n    \}/);
  assert.ok(m, 'acctOut block found');
  assert.doesNotMatch(m[1], /\bagent\s*=\s*null\b/, 'acctOut catch block must keep agent until finally syncSession() runs');
});

// 6. failover-4 / panel-flow-4 / regressions-2: signin cool-down cleared on signOut, oauthLogin, and fingerprint change
await test('failover-4', async () => {
  assert.match(side, /accountLimits\.clear\('signin'\)/, 'sidekick.mjs must clear signin cool-down');
  const signOutFn = side.slice(side.indexOf('async function signOut('), side.indexOf('function orgPanelState('));
  assert.match(signOutFn, /accountLimits\.clear\('signin'\)/, 'signOut must clear signin cool-down');
  const oauthFn = side.slice(side.indexOf('async function oauthLogin('), side.indexOf('async function apiKeyLogin('));
  assert.match(oauthFn, /accountLimits\.clear\('signin'\)/, 'oauthLogin must clear signin cool-down');
});
await test('panel-flow-4', async () => {
  const signOutFn = side.slice(side.indexOf('async function signOut('), side.indexOf('function orgPanelState('));
  assert.match(signOutFn, /accountLimits\.clear\('signin'\)/, 'signOut must clear signin');
});
await test('regressions-2', async () => {
  const oauthFn = side.slice(side.indexOf('async function oauthLogin('), side.indexOf('async function apiKeyLogin('));
  assert.match(oauthFn, /accountLimits\.clear\('signin'\)/, 'oauthLogin must clear signin');
});

// 7. panel-flow-3: apiKeyLogin and envKeys clear accountLimits and accountChecks on key change
await test('panel-flow-3', async () => {
  const apiKeyFn = side.slice(side.indexOf('async function apiKeyLogin('), side.indexOf('async function useDevin('));
  assert.match(apiKeyFn, /accountLimits\.clear\('primary'\)/, 'apiKeyLogin must clear primary cool-down');
  assert.match(apiKeyFn, /accountChecks\.primary\s*=\s*null/, 'apiKeyLogin must clear primary check');
  const envKeysFn = side.slice(side.indexOf('async function envKeys('), side.indexOf('const envMs ='));
  assert.match(envKeysFn, /accountLimits\.clear\(/, 'envKeys must clear cool-down when .env changes an Anthropic key');
});

// 8. failover-7: background agents and brain cool org accounts on 429 / quota errors
await test('failover-7', async () => {
  assert.match(agentrunSrc, /t:\s*'cool'/, 'agentrun.mjs must report quota/429 cooling over IPC');
  assert.match(agentsSrc, /m\.t === 'cool'/, 'agents.mjs must handle cool IPC from worker');
  const brainSrc = fs.readFileSync(new URL('../brain.mjs', import.meta.url), 'utf8');
  assert.match(brainSrc, /onCool/, 'brain.mjs must accept and invoke onCool on 429 / quota failure');
});

// 9. secrets-3: boundWorkspaceFetch rewrites origin to current account's baseUrl (or api.anthropic.com) so backup key never hits primary gateway
await test('secrets-3', async () => {
  let acc = { slot: 'primary', workspaceId: 'wrkspc_TestAAAA01', baseUrl: 'https://gw-primary.example' };
  const calls = [];
  const f = boundWorkspaceFetch(() => acc, {
    base: async (url, init) => {
      calls.push({ url: String(url), ws: new Headers(init?.headers).get('anthropic-workspace-id') });
      return new Response('{}', { status: 200 });
    },
  });
  await f('https://gw-primary.example/v1/messages', { method: 'POST', headers: {} });
  // Switch to backup with its own gateway while gg-agent still passes primary's fixed baseUrl
  acc = { slot: 'backup', workspaceId: 'wrkspc_TestBBBB02', baseUrl: 'https://gw-backup.example' };
  await f('https://gw-primary.example/v1/messages', { method: 'POST', headers: {} });
  // Switch to backup with NO baseUrl -> must go to api.anthropic.com, not gw-primary.example
  acc = { slot: 'backup', workspaceId: 'wrkspc_TestCCCC03' };
  await f('https://gw-primary.example/v1/messages', { method: 'POST', headers: {} });
  assert.deepEqual(calls, [
    { url: 'https://gw-primary.example/v1/messages', ws: 'wrkspc_TestAAAA01' },
    { url: 'https://gw-backup.example/v1/messages', ws: 'wrkspc_TestBBBB02' },
    { url: 'https://api.anthropic.com/v1/messages', ws: 'wrkspc_TestCCCC03' },
  ]);
  assert.match(agentsSrc, /baseUrl:\s*c\.baseUrl/, 'agents.mjs creds IPC must include baseUrl');
});

// 10. regressions-1: checkAccount and boundWorkspaceFetch honour process.env.ANTHROPIC_BASE_URL when baseUrl is unset
await test('regressions-1', async () => {
  const prev = process.env.ANTHROPIC_BASE_URL;
  process.env.ANTHROPIC_BASE_URL = 'https://gateway.corp.example';
  try {
    const seen = [];
    const r = await checkAccount({ key: 'test-key-primary', workspaceId: 'wrkspc_TestAAAA01' }, {
      fetch: async (url, init) => { seen.push({ url: String(url), ws: new Headers(init?.headers).get('anthropic-workspace-id') }); return new Response('{}', { status: 200 }); },
    });
    assert.equal(r.ok, true);
    assert.equal(seen[0].url, 'https://gateway.corp.example/v1/models?limit=1', 'checkAccount must honour ANTHROPIC_BASE_URL');

    const wfSeen = [];
    const f = boundWorkspaceFetch(() => ({ workspaceId: 'wrkspc_TestAAAA01' }), {
      base: async (url, init) => { wfSeen.push({ url: String(url), ws: new Headers(init?.headers).get('anthropic-workspace-id') }); return new Response('{}', { status: 200 }); },
    });
    await f('https://gateway.corp.example/v1/messages', { method: 'POST', headers: {} });
    assert.equal(wfSeen[0].ws, 'wrkspc_TestAAAA01', 'boundWorkspaceFetch must add workspace header for ANTHROPIC_BASE_URL');
  } finally {
    if (prev === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = prev;
  }
});

// 11. panel-flow-1: double-click Save during closing animation sends only one panel_orgkey; sidekick guards concurrent saves
await test('panel-flow-1', async () => {
  const { w, page, sent, getSample, sendState } = await loadPanel({ reducedMotion: false });
  const st = structuredClone(getSample());
  const a = st.providers.find((p) => p.id === 'anthropic');
  a.keySaved = true;
  a.org = { workspaceId: 'wrkspc_TestAAAA01', savedWorkspaceId: 'wrkspc_TestAAAA01', source: 'panel', check: null, active: null, cooled: {}, backup: { keySaved: false, workspaceId: null, savedWorkspaceId: null, source: null, check: null } };
  sendState(st);
  const $ = (q) => w.document.querySelector(q);
  $('[data-k="tab-accounts"]')?.dispatchEvent(new page.Event('click'));
  $('[data-k="addkey:anthropic"]').dispatchEvent(new page.Event('click'));
  $('#key-anthropic').value = 'test-key-primary';
  $('#key-anthropic-extra').value = 'wrkspc_TestBBBB02';
  sent.length = 0;
  $('[data-k="save:anthropic"]').dispatchEvent(new page.Event('click'));
  await new Promise((r) => setTimeout(r, 40));
  $('[data-k="save:anthropic"]')?.dispatchEvent(new page.Event('click'));
  await new Promise((r) => setTimeout(r, 180));
  const orgSends = sent.filter((m) => m.type === 'panel_orgkey');
  assert.equal(orgSends.length, 1, `expected 1 panel_orgkey on double click, got ${orgSends.length}: ${JSON.stringify(orgSends)}`);
  const saveFn = side.slice(side.indexOf('async function saveOrgAccount('), side.indexOf('async function removeBackupAccount('));
  assert.match(saveFn, /savingOrg|orgSaveInFlight/, 'saveOrgAccount must guard concurrent in-flight saves');
});

// 12. panel-flow-2: saveOrgAccount detects .env key override, checks effective pair, and warns user
await test('panel-flow-2', async () => {
  const saveFn = side.slice(side.indexOf('async function saveOrgAccount('), side.indexOf('async function removeBackupAccount('));
  assert.match(saveFn, /envKey|ANTHROPIC_API_KEY|BACKUP_KEY_SLOT/, 'saveOrgAccount must account for .env key override');
});

// 13. panel-flow-5: workspace form starts with savedWorkspaceId, not .env workspace
await test('panel-flow-5', async () => {
  const { w, page, getSample, sendState } = await loadPanel({ reducedMotion: true });
  const st = structuredClone(getSample());
  const a = st.providers.find((p) => p.id === 'anthropic');
  a.keySaved = true;
  a.org = { workspaceId: 'wrkspc_TestEnv001', savedWorkspaceId: null, source: 'env', check: null, active: null, cooled: {}, backup: { keySaved: false, workspaceId: null, savedWorkspaceId: null, source: null, check: null } };
  sendState(st);
  const $ = (q) => w.document.querySelector(q);
  $('[data-k="tab-accounts"]')?.dispatchEvent(new page.Event('click'));
  $('[data-k="addkey:anthropic"]').dispatchEvent(new page.Event('click'));
  assert.equal($('#key-anthropic-extra').value, '', 'workspace input must start empty when only .env sets workspace');
  const stateFn = side.slice(side.indexOf('function orgPanelState('), side.indexOf('async function saveOrgAccount('));
  assert.match(stateFn, /savedWorkspaceId/, 'orgPanelState must expose savedWorkspaceId');
});

// 14. panel-flow-6: Anthropic row says 'Remove' (not 'Sign out') when backup key is saved
await test('panel-flow-6', async () => {
  const { w, page, getSample, sendState } = await loadPanel({ reducedMotion: true });
  const st = structuredClone(getSample());
  const a = st.providers.find((p) => p.id === 'anthropic');
  a.on = true; a.signedIn = true; a.keySaved = false;
  a.org = { workspaceId: null, savedWorkspaceId: null, source: null, check: null, active: null, cooled: {}, backup: { keySaved: true, workspaceId: 'wrkspc_TestBBBB02', savedWorkspaceId: 'wrkspc_TestBBBB02', source: 'panel', check: null } };
  sendState(st);
  const $ = (q) => w.document.querySelector(q);
  $('[data-k="tab-accounts"]')?.dispatchEvent(new page.Event('click'));
  const btn = $('[data-k="signout:anthropic"]');
  assert.ok(btn, 'signout:anthropic button exists');
  assert.ok(btn.textContent.startsWith('Remove'), `button must read Remove when backup account is saved (got ${btn.textContent})`);
});

// 15. panel-flow-7: removeBackupAccount and signOut reset chatAccount / chatAuth
await test('panel-flow-7', async () => {
  const rmFn = side.slice(side.indexOf('async function removeBackupAccount('), side.indexOf('function openUrl('));
  assert.match(rmFn, /chatAccount/, 'removeBackupAccount must reset chatAccount');
  const signOutFn = side.slice(side.indexOf('async function signOut('), side.indexOf('function orgPanelState('));
  assert.match(signOutFn, /chatAccount\s*=\s*null/, 'signOut must reset chatAccount');
  assert.match(signOutFn, /chatAuth\s*=\s*null/, 'signOut must reset chatAuth');
});

// 16. panel-flow-8: checkAccount rejects non-ByteString / invisible-char keys with 400 (no fetch, no network blame)
await test('panel-flow-8', async () => {
  let called = false;
  const r = await checkAccount({ key: 'test-key-\u200Bbad', workspaceId: 'wrkspc_TestAAAA01' }, {
    fetch: async () => { called = true; return new Response('{}', { status: 200 }); },
  });
  assert.equal(called, false, 'must not call fetch on malformed header key');
  assert.equal(r.ok, false);
  assert.equal(r.status, 400, 'status must be 400 so saveOrgAccount refuses to save it');
  assert.doesNotMatch(r.message, /Couldn't reach Anthropic/i, 'must not blame the network');
});

// 17. regressions-4: strip only anthropic-workspace-id from inherited ANTHROPIC_CUSTOM_HEADERS on sign-in and own routes
await test('regressions-4', async () => {
  const baseEnv = { ANTHROPIC_CUSTOM_HEADERS: 'anthropic-beta: test-beta-1\nanthropic-workspace-id: wrkspc_TestStray1\nX-Custom: keep-me' };
  const je = jarvisClaudeEnv(baseEnv);
  assert.equal(je.ANTHROPIC_CUSTOM_HEADERS, 'anthropic-beta: test-beta-1\nX-Custom: keep-me', 'jarvisClaudeEnv must keep non-workspace custom headers');
  const saved = { ...process.env };
  process.env.ANTHROPIC_CUSTOM_HEADERS = baseEnv.ANTHROPIC_CUSTOM_HEADERS;
  try {
    const oe = ownSdkOptions({ access: 'edit', cwd: '/tmp', bridge: { config: {}, allowedTools: () => [] }, executable: '/bin/claude' }).env;
    assert.equal(oe.ANTHROPIC_CUSTOM_HEADERS, 'anthropic-beta: test-beta-1\nX-Custom: keep-me', 'ownSdkOptions must keep non-workspace custom headers');
  } finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); }
});

const failed = results.filter((r) => !r.ok);
console.log(`\nREVIEW SUITE: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) {
  console.error('FAILED:', failed.map((r) => r.id).join(', '));
  process.exit(1);
}
process.exit(0);

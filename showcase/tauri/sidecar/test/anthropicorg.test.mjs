// Anthropic accounts on API keys (anthropicorg.mjs): an organization key needs the anthropic-workspace-id header on every
// request; the header goes on only for the Anthropic API, a backup account takes over while the primary is out of credit
// or at its limit, Claude Code gets the key and header only for a run on an account, and nothing returns a key.
// Run: npm test
import assert from 'node:assert/strict';
import {
  ACCOUNT_FAILOVER_KINDS, ANTHROPIC_API_ORIGIN, BACKUP_KEY_SLOT, STORAGE_KEYS, WORKSPACE_ENV, WORKSPACE_HEADER,
  ACCOUNT_RUN_DROP, accountTransport, boundWorkspaceFetch, checkAccount, claudeCodeAccountEnv, describeAccounts, envWorkspaces,
  hasOrgAccount, normWorkspaceId, pickAccount, readAccounts, transportFetch, usesEnvProxy, workspaceFetch,
} from '../anthropicorg.mjs';
import { envName, parseEnv } from '../envkeys.mjs';
import { createLimits } from '../limits.mjs';

const WS = 'wrkspc_01Ccy6Yt9qut1QicLD73fNKk', WS2 = 'wrkspc_01L5mFQUY3aD3JqSM59aEGCS';
const KEY = 'sk-ant-usr-FAKE-primary-key-0000', KEY2 = 'sk-ant-usr-FAKE-backup-key-1111';

// Workspace IDs as Anthropic writes them; anything else is not one.
assert.equal(normWorkspaceId(`  ${WS} `), WS);
for (const bad of ['', null, undefined, 'wrkspc_', 'wrkspc_01 bad', 'workspace_01Ccy6Yt9qut', 'wrkspc_01Ccy6Yt9qut1QicLD73fNKk;x']) assert.equal(normWorkspaceId(bad), null, String(bad));

// The names: the backup key's .env name is what envkeys.mjs derives from its storage key, so both agree.
assert.equal(envName(STORAGE_KEYS.primary), 'ANTHROPIC_API_KEY');
assert.equal(envName(STORAGE_KEYS.backup), BACKUP_KEY_SLOT.name);
assert.equal(BACKUP_KEY_SLOT.name, 'ANTHROPIC_BACKUP_API_KEY');
assert.deepEqual(WORKSPACE_ENV, { primary: 'ANTHROPIC_WORKSPACE_ID', backup: 'ANTHROPIC_BACKUP_WORKSPACE_ID' });

// ---------- workspaceFetch ----------
function fakeFetch() {
  const calls = [];
  const f = async (input, init) => { calls.push({ input, init, headers: new Headers(init?.headers) }); return new Response('{}', { status: 200 }); };
  return { f, calls };
}
assert.equal(workspaceFetch(null), null, 'no workspace: no fetch, so gg-ai keeps its own transport');
assert.equal(workspaceFetch('not-a-workspace'), null);
{
  const { f, calls } = fakeFetch();
  const wf = workspaceFetch(WS, { base: f });
  assert.equal(wf.workspaceId, WS);
  assert.equal(typeof wf.Response, 'function', 'the SDK reads fetch.Response');
  // The Anthropic SDK's shape: a URL string and a plain headers object.
  await wf(`${ANTHROPIC_API_ORIGIN}/v1/messages`, { method: 'POST', headers: { 'x-api-key': KEY, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(calls[0].headers.get(WORKSPACE_HEADER), WS);
  assert.equal(calls[0].headers.get('x-api-key'), KEY, 'the other headers stay');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.body, '{}');
  // A Headers object and a URL object work too.
  await wf(new URL(`${ANTHROPIC_API_ORIGIN}/v1/models`), { headers: new Headers({ 'anthropic-version': '2023-06-01' }) });
  assert.equal(calls[1].headers.get(WORKSPACE_HEADER), WS);
  assert.equal(calls[1].headers.get('anthropic-version'), '2023-06-01');
  // A request that already names a workspace keeps it (any letter case).
  await wf(`${ANTHROPIC_API_ORIGIN}/v1/messages`, { headers: { 'Anthropic-Workspace-Id': WS2 } });
  assert.equal(calls[2].headers.get(WORKSPACE_HEADER), WS2);
  // Anything that isn't the Anthropic API goes out exactly as it came: the workspace never leaks to another host.
  const other = { headers: { a: 'b' } };
  await wf('https://api.anthropic.com.evil.example/v1/messages', other);
  await wf('https://example.com/x', other);
  await wf('not a url', other);
  for (const c of calls.slice(3)) { assert.equal(c.headers.get(WORKSPACE_HEADER), null); assert.equal(c.init, other); }
  // No init at all.
  await wf(`${ANTHROPIC_API_ORIGIN}/v1/models`);
  assert.equal(calls.at(-1).headers.get(WORKSPACE_HEADER), WS);
}
{
  // An account with its own address (a proxy in front of Anthropic) gets the header there too.
  const { f, calls } = fakeFetch();
  const wf = workspaceFetch(WS, { base: f, baseUrl: 'https://proxy.internal:8443/anthropic' });
  await wf('https://proxy.internal:8443/anthropic/v1/messages', {});
  await wf(`${ANTHROPIC_API_ORIGIN}/v1/messages`, {});
  await wf('https://proxy.internal:9999/v1/messages', {});
  assert.deepEqual(calls.map((c) => c.headers.get(WORKSPACE_HEADER)), [WS, WS, null]);
}

// accountTransport: a fetch for an organization key only.
assert.deepEqual(accountTransport(null), {});
assert.deepEqual(accountTransport({ key: KEY, workspaceId: null }), {}, 'a key scoped to one workspace needs nothing');
assert.equal(accountTransport({ key: KEY, workspaceId: WS }).fetch.workspaceId, WS);

// The transport is gg-ai's: undici with long timeouts, Node's proxy variables only where Node honours them.
assert.equal(typeof transportFetch, 'function');
assert.equal(transportFetch.Response, globalThis.Response);
assert.equal(usesEnvProxy({ env: {}, execArgv: [], nodeVersion: '24.1.0' }), false);
assert.equal(usesEnvProxy({ env: {}, execArgv: ['--use-env-proxy'], nodeVersion: '22.0.0' }), true);
assert.equal(usesEnvProxy({ env: { NODE_OPTIONS: '--max-old-space-size=4096 --use-env-proxy' }, execArgv: [], nodeVersion: '22.0.0' }), true);
assert.equal(usesEnvProxy({ env: { NODE_USE_ENV_PROXY: '1' }, execArgv: [], nodeVersion: '22.20.0' }), false);
assert.equal(usesEnvProxy({ env: { NODE_USE_ENV_PROXY: '1' }, execArgv: [], nodeVersion: '22.21.0' }), true);
assert.equal(usesEnvProxy({ env: { NODE_USE_ENV_PROXY: '1' }, execArgv: [], nodeVersion: '24.0.0' }), true);

// ---------- accounts ----------
function store(data) { return { getCredentials: async (k) => { if (k === 'boom') throw new Error('x'); return data[k]; } }; }
{
  const auth = store({ anthropic: { accessToken: KEY }, 'anthropic-backup': { accessToken: KEY2, baseUrl: 'https://proxy.internal' } });
  const a = await readAccounts({ auth, workspaces: { primary: WS, backup: 'nonsense' } });
  assert.deepEqual(a.primary, { slot: 'primary', key: KEY, workspaceId: WS });
  assert.deepEqual(a.backup, { slot: 'backup', key: KEY2, workspaceId: null, baseUrl: 'https://proxy.internal' }, 'an invalid workspace is no workspace');
  assert.deepEqual(describeAccounts(a), { primary: { saved: true, workspaceId: WS }, backup: { saved: true, workspaceId: null } });
  assert.ok(!JSON.stringify(describeAccounts(a)).includes('FAKE'), 'what the panel and the logs get has no key');
}
assert.deepEqual(await readAccounts({ auth: store({}) }), { primary: null, backup: null });
assert.deepEqual(await readAccounts({ auth: store({ anthropic: { accessToken: '' } }) }), { primary: null, backup: null }, 'an empty key is no key');
assert.deepEqual(await readAccounts({ auth: { getCredentials: () => { throw new Error('locked'); } } }), { primary: null, backup: null }, 'a store that throws: no accounts, no crash');

// ---------- which account a request uses ----------
{
  let t = 1_000;
  const limits = createLimits({ now: () => t });
  const both = { primary: { slot: 'primary', key: KEY, workspaceId: WS }, backup: { slot: 'backup', key: KEY2, workspaceId: WS2 } };
  const slotOf = (a) => a?.slot ?? null;
  assert.equal(slotOf(pickAccount(both, limits)), 'primary');
  assert.equal(slotOf(pickAccount({ primary: null, backup: both.backup }, limits)), 'backup', 'only a backup: it is used');
  assert.equal(pickAccount({ primary: null, backup: null }, limits), null);
  limits.mark('primary', t + 60_000, 'credit');
  assert.equal(slotOf(pickAccount(both, limits)), 'backup', 'the primary out of credit: the backup takes requests');
  assert.equal(pickAccount({ primary: both.primary, backup: null }, limits), null, 'no backup: nothing, and the model backups take over');
  limits.mark('backup', t + 30_000, 'limit');
  assert.equal(pickAccount(both, limits), null, 'both cooling down: nothing');
  t += 30_001;
  assert.equal(slotOf(pickAccount(both, limits)), 'backup', 'the backup is back first');
  t += 30_000;
  assert.equal(slotOf(pickAccount(both, limits)), 'primary', 'and the primary when its time is up');
  // Claude Code runs and background agents: organization accounts only, never a bare key.
  const bare = { primary: { slot: 'primary', key: KEY, workspaceId: null }, backup: both.backup };
  assert.equal(slotOf(pickAccount(bare, limits)), 'primary', 'the API route takes a bare key');
  assert.equal(slotOf(pickAccount(bare, limits, { needWorkspace: true })), 'backup', 'Claude Code skips it');
  assert.equal(pickAccount({ primary: bare.primary, backup: null }, limits, { needWorkspace: true }), null);
  assert.equal(pickAccount(both, null)?.slot, 'primary', 'no tracker: nothing is cooling down');
  assert.equal(hasOrgAccount(both), true);
  assert.equal(hasOrgAccount({ primary: bare.primary, backup: null }), false, 'a bare key is not an organization account');
  assert.equal(hasOrgAccount({ primary: null, backup: both.backup }), true);
  assert.equal(hasOrgAccount(null), false);
}

// ---------- the workspace bound to each attempt ----------
{
  const { f, calls } = fakeFetch();
  let cur = { workspaceId: WS };
  const bf = boundWorkspaceFetch(() => cur, { base: f });
  await bf(`${ANTHROPIC_API_ORIGIN}/v1/messages`, {});
  cur = { workspaceId: WS2 }; // gg-agent asked resolveCredentials again: the backup now
  await bf(`${ANTHROPIC_API_ORIGIN}/v1/messages`, {});
  cur = { workspaceId: null }; // a bare key
  await bf(`${ANTHROPIC_API_ORIGIN}/v1/messages`, {});
  cur = null;
  await bf(`${ANTHROPIC_API_ORIGIN}/v1/messages`, {});
  cur = { workspaceId: WS, baseUrl: 'https://proxy.internal' };
  await bf('https://proxy.internal/v1/messages', {});
  await bf('https://example.com/v1/messages', {});
  assert.deepEqual(calls.map((c) => c.headers.get(WORKSPACE_HEADER)), [WS, WS2, null, null, WS, null], 'each attempt carries its own account\'s workspace, and only to Anthropic');
}
assert.deepEqual([...ACCOUNT_FAILOVER_KINDS].sort(), ['credit', 'limit'], 'only money or rate used up moves to the other account');

// ---------- Claude Code ----------
{
  const base = { PATH: '/bin', CLAUDE_CONFIG_DIR: '/cfg', ANTHROPIC_CUSTOM_HEADERS: `X-Team: a\n${WORKSPACE_HEADER}: wrkspc_OLDOLDOLDOLD`, CLAUDE_CODE_OAUTH_TOKEN: 'oat', ANTHROPIC_AUTH_TOKEN: 'tok', ANTHROPIC_BASE_URL: 'https://elsewhere' };
  const env = claudeCodeAccountEnv(base, { key: KEY, workspaceId: WS });
  assert.equal(env.ANTHROPIC_API_KEY, KEY);
  assert.equal(env.ANTHROPIC_CUSTOM_HEADERS, `X-Team: a\n${WORKSPACE_HEADER}: ${WS}`, "the account's workspace replaces any other, other headers stay");
  for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL']) assert.equal(env[k], undefined, `${k}: only the account authenticates`);
  assert.equal(env.PATH, '/bin'); assert.equal(env.CLAUDE_CONFIG_DIR, '/cfg');
  assert.equal(base.ANTHROPIC_API_KEY, undefined, 'the base environment is not changed');
  const scoped = claudeCodeAccountEnv({ PATH: '/bin' }, { key: KEY, workspaceId: null });
  assert.equal(scoped.ANTHROPIC_CUSTOM_HEADERS, undefined, 'a key scoped to one workspace: no header');
  assert.equal(claudeCodeAccountEnv({}, { key: KEY, workspaceId: WS, baseUrl: 'https://proxy.internal' }).ANTHROPIC_BASE_URL, 'https://proxy.internal');
  // Where the run goes and what it is counted as come from the account and the Agent SDK, never from the environment
  // Jarvis was started in: measured 13 Dec 2026, an inherited CLAUDE_CODE_ENTRYPOINT=claude-desktop made Anthropic
  // count the run as Claude Code (400 "credit balance is too low" on an organization whose credit covers the Agent SDK).
  const inherited = { PATH: '/bin', CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_AGENT_SDK_VERSION: '0.3.345', CLAUDE_CODE_USE_POWERSHELL_TOOL: '1' };
  for (const p of ['ANTHROPIC_AWS', 'ANTHROPIC_GOOGLE_CLOUD', 'BEDROCK', 'FOUNDRY', 'GATEWAY', 'MANTLE', 'VERTEX']) inherited[`CLAUDE_CODE_USE_${p}`] = '1';
  const clean = claudeCodeAccountEnv(inherited, { key: KEY, workspaceId: WS });
  for (const k of ACCOUNT_RUN_DROP) assert.equal(k in clean, false, `${k}: not taken from the environment on an account run`);
  assert.equal(ACCOUNT_RUN_DROP.length, 9, 'the label, the SDK version and all seven provider switches');
  assert.equal(clean.CLAUDE_CODE_USE_POWERSHELL_TOOL, '1', 'a feature switch is not a route: it stays');
  assert.equal(clean.PATH, '/bin');
  assert.equal(inherited.CLAUDE_CODE_ENTRYPOINT, 'claude-desktop', 'the environment passed in is not changed');
  assert.throws(() => claudeCodeAccountEnv({}, null), /No Anthropic account/);
  assert.throws(() => claudeCodeAccountEnv({}, { key: '' }), /No Anthropic account/);
}

// ---------- checking a key and workspace ----------
{
  const seen = [];
  const answer = (status, body) => async (url, init) => { seen.push({ url, headers: init.headers }); return new Response(JSON.stringify(body), { status }); };
  let r = await checkAccount({ key: KEY, workspaceId: WS }, { fetch: answer(200, { data: [] }) });
  assert.deepEqual(r, { ok: true, status: 200, message: 'Works.' });
  assert.equal(seen[0].url, `${ANTHROPIC_API_ORIGIN}/v1/models?limit=1`, 'a free request');
  assert.equal(seen[0].headers[WORKSPACE_HEADER], WS);
  assert.equal(seen[0].headers['x-api-key'], KEY);
  r = await checkAccount({ key: KEY }, { fetch: answer(400, { error: { type: 'invalid_request_error', message: 'This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header' } }) });
  assert.equal(r.ok, false); assert.match(r.message, /organization key: add the ID of the workspace/);
  assert.equal(seen[1].headers[WORKSPACE_HEADER], undefined);
  r = await checkAccount({ key: KEY, workspaceId: WS2 }, { fetch: answer(404, { error: { message: 'Workspace `9a87e0ee` not found.' } }) });
  assert.match(r.message, /isn't in this key's organization/);
  r = await checkAccount({ key: KEY }, { fetch: answer(401, { error: { message: 'invalid x-api-key' } }) });
  assert.match(r.message, /doesn't accept this key/);
  r = await checkAccount({ key: KEY }, { fetch: answer(500, { error: { message: `echo ${KEY} back` } }) });
  assert.equal(r.status, 500); assert.ok(!r.message.includes(KEY), 'a key echoed in an error never comes back'); assert.match(r.message, /\[key\]/);
  r = await checkAccount({ key: KEY }, { fetch: async () => { throw new Error(`connect failed for ${KEY}`); } });
  assert.equal(r.ok, false); assert.equal(r.status, 0); assert.ok(!r.message.includes(KEY)); assert.match(r.message, /Couldn't reach Anthropic/);
  r = await checkAccount({ key: KEY, workspaceId: 'bad id' }, { fetch: answer(200, {}) });
  assert.deepEqual(r, { ok: false, status: 0, message: 'A workspace ID starts with wrkspc_.' }, 'a malformed workspace is not sent');
  assert.deepEqual(await checkAccount({ key: '' }), { ok: false, status: 0, message: 'No key.' });
  await checkAccount({ key: KEY, baseUrl: 'https://proxy.internal/' }, { fetch: answer(200, {}) });
  assert.equal(seen.at(-1).url, 'https://proxy.internal/v1/models?limit=1');
}

// ---------- the .env ----------
assert.deepEqual(envWorkspaces(parseEnv(`ANTHROPIC_WORKSPACE_ID=${WS}\nANTHROPIC_BACKUP_WORKSPACE_ID="${WS2}"\n`)), { workspaces: { primary: WS, backup: WS2 }, invalid: [] });
assert.deepEqual(envWorkspaces(parseEnv('ANTHROPIC_WORKSPACE_ID=oops\nANTHROPIC_BACKUP_WORKSPACE_ID=\n')), { workspaces: {}, invalid: ['ANTHROPIC_WORKSPACE_ID'] }, 'a wrong value is named, never echoed');
assert.deepEqual(envWorkspaces(new Map()), { workspaces: {}, invalid: [] });

console.log('anthropic org account tests passed');

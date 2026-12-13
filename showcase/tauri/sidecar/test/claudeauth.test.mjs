// Jarvis-owned Claude sign-in: the credential lives in Jarvis's data folder, the shared auth marker only follows it,
// and Claude Code children never inherit stray provider credentials or endpoints. Uses the fake Claude CLI; no network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-claudeauth-')));
process.env.HOME = process.env.USERPROFILE = tmp;
process.env.JARVIS_DATA_DIR = path.join(tmp, 'data');
process.env.FAKE_CLAUDE_STATE = path.join(tmp, 'claude-state');
const fakeClaude = fileURLToPath(new URL('./cp13-fakeclaude.mjs', import.meta.url));

const {
  CLAUDE_CODE_HOME, CLAUDE_CONFIG_DIR, CLAUDE_CREDENTIALS_FILE, CLAUDE_SOURCE, SIGNIN_STATE_FILE,
  inspectClaudeSignin, jarvisAnthropicAuth, jarvisClaudeAccountEnv, jarvisClaudeEnv, lastWorkingSignin, markSigninWorked, repairClaudeMarker, signInJarvisClaude, signOutJarvisClaude,
} = await import('../claudeauth.mjs');
const { openAuth } = await import('../providers.mjs');
const { ownSdkOptions } = await import('../claudecode.mjs');

const signinDir = path.join(process.env.JARVIS_DATA_DIR, 'Jarvis', 'Data', 'signin');
assert.equal(CLAUDE_CODE_HOME, path.join(signinDir, 'claude-code'), 'the one persistent home is inside Jarvis data');
assert.equal(CLAUDE_CONFIG_DIR, path.join(CLAUDE_CODE_HOME, 'config'));

// Jarvis's chat child environment: inherited provider credentials/endpoints are stripped before Jarvis sets its config.
{
  const env = jarvisClaudeEnv({
    ANTHROPIC_API_KEY: 'stray-key', ANTHROPIC_AUTH_TOKEN: 'stray-token', ANTHROPIC_BASE_URL: 'https://stray.example',
    CLAUDE_CODE_OAUTH_TOKEN: 'stray-oauth', CLAUDE_CODE_OAUTH_REFRESH_TOKEN: 'stray-refresh', CLAUDE_CONFIG_DIR: 'stray-dir',
    ANTHROPIC_CUSTOM_HEADERS: 'anthropic-workspace-id: wrkspc_stray0000',
    PATH: 'x',
  });
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS']) assert.equal(env[k], undefined, k);
  assert.equal(env.CLAUDE_CONFIG_DIR, CLAUDE_CONFIG_DIR, 'Jarvis alone chooses the config directory');
  assert.equal(env.PATH, 'x', 'ordinary environment is kept');
  assert.ok(!JSON.stringify(env).includes('stray'), 'no inherited secret or endpoint survives');
}

// The separate claude_code agent path gets the same protection.
{
  const keys = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_CUSTOM_HEADERS'];
  const old = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) process.env[k] = 'stray';
  try {
    const opts = ownSdkOptions({ access: 'edit', cwd: tmp, bridge: { allowedTools: () => [], config: {} } });
    for (const k of keys) assert.equal(opts.env[k], undefined, k);
  } finally {
    for (const k of keys) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; }
  }
}

// Extra headers set in the OS environment (base left out: process.env) never reach a sign-in run, and reading the
// environment never changes it.
{
  const saved = { ...process.env };
  process.env.ANTHROPIC_CUSTOM_HEADERS = 'anthropic-workspace-id: wrkspc_stray0000';
  try {
    const env = jarvisClaudeEnv();
    assert.equal('ANTHROPIC_CUSTOM_HEADERS' in env, false, 'a header from the OS environment is not passed on');
    assert.equal(process.env.ANTHROPIC_CUSTOM_HEADERS, 'anthropic-workspace-id: wrkspc_stray0000', 'process.env is untouched');
  } finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); }
}

// A run billed to an Anthropic account: its key and workspace header, on Jarvis's own config folder, and nothing of
// the sign-in's or the environment's credentials.
{
  const stray = {
    ANTHROPIC_API_KEY: 'stray-key', ANTHROPIC_AUTH_TOKEN: 'stray-token', ANTHROPIC_BASE_URL: 'https://stray.example',
    CLAUDE_CODE_OAUTH_TOKEN: 'stray-oauth', CLAUDE_CODE_OAUTH_REFRESH_TOKEN: 'stray-refresh', CLAUDE_CONFIG_DIR: 'stray-dir',
    ANTHROPIC_CUSTOM_HEADERS: 'anthropic-workspace-id: wrkspc_stray0000\nX-Stray: 1', PATH: 'x',
  };
  const org = { slot: 'primary', key: 'sk-ant-FAKE-primary', workspaceId: 'wrkspc_01AbCdEfGh23' };
  const env = jarvisClaudeAccountEnv(org, stray);
  assert.equal(env.ANTHROPIC_API_KEY, 'sk-ant-FAKE-primary', "the account's key");
  assert.equal(env.ANTHROPIC_CUSTOM_HEADERS, 'anthropic-workspace-id: wrkspc_01AbCdEfGh23', 'its workspace header, and only it');
  assert.equal(env.CLAUDE_CONFIG_DIR, CLAUDE_CONFIG_DIR, "still Jarvis's config folder");
  for (const k of ['ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) assert.equal(k in env, false, k);
  assert.equal(env.PATH, 'x', 'ordinary environment is kept');
  assert.ok(!JSON.stringify(env).includes('stray'), 'no inherited secret, header or endpoint survives');

  // A key scoped to one workspace needs no header: none is sent, not even the environment's.
  const scoped = jarvisClaudeAccountEnv({ slot: 'backup', key: 'sk-ant-FAKE-backup', workspaceId: null }, stray);
  assert.equal(scoped.ANTHROPIC_API_KEY, 'sk-ant-FAKE-backup');
  assert.equal('ANTHROPIC_CUSTOM_HEADERS' in scoped, false);

  // No key: refused, never a run on the sign-in by accident.
  for (const bad of [null, { slot: 'primary', key: null, workspaceId: 'wrkspc_01AbCdEfGh23' }, { slot: 'primary', key: '', workspaceId: null }]) {
    assert.throws(() => jarvisClaudeAccountEnv(bad, stray), /No Anthropic account/);
  }

  // From the OS environment (base left out): process.env is read, never written.
  const saved = { ...process.env };
  Object.assign(process.env, { ANTHROPIC_API_KEY: 'stray-key', CLAUDE_CODE_OAUTH_TOKEN: 'stray-oauth', ANTHROPIC_CUSTOM_HEADERS: 'X-Stray: 1' });
  try {
    const before = { ...process.env };
    const fromOs = jarvisClaudeAccountEnv(org);
    assert.deepEqual({ ...process.env }, before, 'process.env is untouched');
    assert.equal(fromOs.ANTHROPIC_API_KEY, 'sk-ant-FAKE-primary');
    assert.equal(fromOs.ANTHROPIC_CUSTOM_HEADERS, 'anthropic-workspace-id: wrkspc_01AbCdEfGh23');
    assert.equal(fromOs.CLAUDE_CONFIG_DIR, CLAUDE_CONFIG_DIR);
    assert.equal('CLAUDE_CODE_OAUTH_TOKEN' in fromOs, false);
  } finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); }
}

const auth = openAuth(path.join(tmp, 'gg', 'auth.json'));
const callbacks = {
  onOpenUrl: () => {},
  onStatus: () => {},
  onPromptCode: async () => '',
};
try {
  assert.deepEqual(inspectClaudeSignin(), { signedIn: false, source: 'none', fingerprint: null });
  assert.equal(lastWorkingSignin('anthropic'), null);
  markSigninWorked('anthropic', { source: CLAUDE_SOURCE, fingerprint: '0123456789abcdef' }, 1234);
  assert.deepEqual(lastWorkingSignin('anthropic'), { source: CLAUDE_SOURCE, fingerprint: '0123456789abcdef', workedAt: 1234 });
  assert.ok(!fs.readFileSync(SIGNIN_STATE_FILE, 'utf8').includes('fake-access'), 'the sign-in state never carries a credential');

  await signInJarvisClaude(auth, callbacks, {
    signal: new AbortController().signal,
    binary: process.execPath,
    binaryArgs: [fakeClaude],
    browserWaitMs: 2_000,
  });
  const state = inspectClaudeSignin();
  assert.equal(state.signedIn, true);
  assert.equal(state.source, CLAUDE_SOURCE);
  assert.match(state.fingerprint, /^[0-9a-f]{16}$/);
  assert.equal(await auth.hasClaudeCodeLogin(), true, 'gg-core compatibility marker is set');
  assert.ok(fs.existsSync(CLAUDE_CREDENTIALS_FILE), 'the credential landed in Jarvis-owned config');
  assert.ok(!fs.existsSync(path.join(tmp, '.gg', 'claude-code', 'config', '.credentials.json')), 'nothing was written to the shared GG Claude config');
  const shown = JSON.stringify(state);
  for (const secret of ['fake-access', 'fake-refresh', 'ken@example.com']) assert.ok(!shown.includes(secret), `state does not expose ${secret}`);

  // An outside gg app can edit only the shared marker. The next check repairs that non-secret cache from Jarvis's source.
  await auth.clearClaudeCodeLogin();
  assert.equal(await auth.hasClaudeCodeLogin(), false);
  assert.deepEqual(await repairClaudeMarker(auth), { changed: true, signedIn: true });
  assert.equal(await auth.hasClaudeCodeLogin(), true, 'an external marker clear did not sign Jarvis out');

  await signOutJarvisClaude(auth, { binary: process.execPath, binaryArgs: [fakeClaude] });
  assert.equal((inspectClaudeSignin()).signedIn, false);
  assert.equal(await auth.hasClaudeCodeLogin(), false);

  // If an outside app writes the shared marker without a Jarvis credential, refresh leaves that app's marker alone
  // but Jarvis still does not treat it as its own sign-in.
  await auth.setClaudeCodeLogin();
  assert.deepEqual(await repairClaudeMarker(auth), { changed: false, signedIn: false });
  assert.equal(await auth.hasClaudeCodeLogin(), true, 'the foreign shared marker is not cleared behind another app');
  assert.equal(await jarvisAnthropicAuth(auth), false, 'a foreign marker alone is not enough to sign Jarvis in');

  // An already-aborted AbortSignal on signInJarvisClaude normalizes raw Node AbortError to a /cancelled/i error.
  {
    const ctl = new AbortController();
    ctl.abort();
    await assert.rejects(
      () => signInJarvisClaude(auth, { onStatus() {} }, { binary: process.execPath, binaryArgs: [fakeClaude], signal: ctl.signal }),
      /cancelled/i,
      'early-aborted sign-in must reject with a cancelled error, not raw AbortError',
    );
  }

  console.log('claudeauth tests: passed');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}

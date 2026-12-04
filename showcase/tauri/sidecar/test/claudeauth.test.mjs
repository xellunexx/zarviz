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
  inspectClaudeSignin, jarvisAnthropicAuth, jarvisClaudeEnv, lastWorkingSignin, markSigninWorked, repairClaudeMarker, signInJarvisClaude, signOutJarvisClaude,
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
    PATH: 'x',
  });
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN']) assert.equal(env[k], undefined, k);
  assert.equal(env.CLAUDE_CONFIG_DIR, CLAUDE_CONFIG_DIR, 'Jarvis alone chooses the config directory');
  assert.equal(env.PATH, 'x', 'ordinary environment is kept');
  assert.ok(!JSON.stringify(env).includes('stray'), 'no inherited secret or endpoint survives');
}

// The separate claude_code agent path gets the same protection.
{
  const keys = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CONFIG_DIR'];
  const old = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) process.env[k] = 'stray';
  try {
    const opts = ownSdkOptions({ access: 'edit', cwd: tmp, bridge: { allowedTools: () => [], config: {} } });
    for (const k of keys) assert.equal(opts.env[k], undefined, k);
  } finally {
    for (const k of keys) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; }
  }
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

  console.log('claudeauth tests: passed');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}

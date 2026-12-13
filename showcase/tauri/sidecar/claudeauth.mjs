// Jarvis-owned Claude sign-in. GG Coder's auth.json still holds the non-secret marker gg-core expects, but the
// credential and Claude Code config live under Jarvis's own data folder so another gg app cannot swap the account
// Jarvis uses. Nothing here returns or logs a credential value.
import { claudeCodeBinaryPath, claudeCodeEnv, ensureClaudeCodeBinary, resolveClaudeCodeBinary, signInWithClaudeCode, signOutOfClaudeCode } from '@kenkaiiii/gg-core';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, linkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { claudeCodeAccountEnv, stripWorkspaceHeader } from './anthropicorg.mjs';
import { DATA_DIR } from './datadir.mjs';

export const SIGNIN_DIR = path.join(DATA_DIR, 'signin');
export const CLAUDE_CODE_HOME = path.join(SIGNIN_DIR, 'claude-code');
export const CLAUDE_CONFIG_DIR = path.join(CLAUDE_CODE_HOME, 'config');
export const CLAUDE_CREDENTIALS_FILE = path.join(CLAUDE_CONFIG_DIR, '.credentials.json');
export const CLAUDE_SOURCE = 'jarvis-claude-code-config';
export const SIGNIN_STATE_FILE = path.join(SIGNIN_DIR, 'state.json');

const sha = (value) => createHash('sha256').update(String(value)).digest('hex');
const readJson = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };

function fingerprintFor(oauth, account) {
  const stable = [account?.accountUuid, account?.organizationUuid, account?.emailAddress].filter((x) => typeof x === 'string' && x);
  if (stable.length) return sha(JSON.stringify(['account', ...stable])).slice(0, 16);
  return sha(JSON.stringify(['credential', oauth?.refreshToken ?? '', oauth?.accessToken ?? ''])).slice(0, 16);
}

/** Shape of the Jarvis-owned Claude sign-in, never the credential itself. */
export function inspectClaudeSignin(configDir = CLAUDE_CONFIG_DIR) {
  const credentials = readJson(path.join(configDir, '.credentials.json'));
  const oauth = credentials?.claudeAiOauth && typeof credentials.claudeAiOauth === 'object' ? credentials.claudeAiOauth : null;
  const hasAccess = typeof oauth?.accessToken === 'string' && oauth.accessToken.length > 0;
  const hasRefresh = typeof oauth?.refreshToken === 'string' && oauth.refreshToken.length > 0;
  if (!hasAccess && !hasRefresh) return { signedIn: false, source: 'none', fingerprint: null };
  const profile = readJson(path.join(configDir, '.claude.json'));
  const account = profile?.oauthAccount && typeof profile.oauthAccount === 'object' ? profile.oauthAccount : null;
  return {
    signedIn: true,
    source: CLAUDE_SOURCE,
    fingerprint: fingerprintFor(oauth, account),
    ...(typeof oauth.expiresAt === 'number' ? { accessTokenExpiresAt: oauth.expiresAt } : {}),
    ...(typeof oauth.refreshTokenExpiresAt === 'number' ? { refreshTokenExpiresAt: oauth.refreshTokenExpiresAt } : {}),
  };
}

const readState = () => readJson(SIGNIN_STATE_FILE) ?? {};

/** The non-secret fingerprint of the provider sign-in that last completed a request. */
export function lastWorkingSignin(provider) {
  const row = readState()?.providers?.[provider];
  return row?.fingerprint ? { ...row } : null;
}

/** Records only source, fingerprint and time after a real request succeeds; never a credential. */
export function markSigninWorked(provider, { source, fingerprint }, now = Date.now()) {
  if (!fingerprint) return null;
  const state = readState();
  const next = { ...state, providers: { ...(state.providers ?? {}), [provider]: { source, fingerprint, workedAt: now } } };
  try {
    mkdirSync(SIGNIN_DIR, { recursive: true, mode: 0o700 });
    const tmp = `${SIGNIN_STATE_FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    renameSync(tmp, SIGNIN_STATE_FILE);
    return next.providers[provider];
  } catch {
    return null;
  }
}

/** Sets gg-core's shared, non-secret compatibility marker when Jarvis has its own credential. Never clears it here:
 * another GG app may own that shared marker, while Jarvis's own route is the Jarvis credential or API key. */
export async function repairClaudeMarker(auth, state = inspectClaudeSignin()) {
  const marker = await auth.hasClaudeCodeLogin().catch(() => false);
  if (!state.signedIn || marker) return { changed: false, signedIn: state.signedIn };
  try {
    await auth.setClaudeCodeLogin();
    return { changed: true, signedIn: true };
  } catch {
    return { changed: false, signedIn: marker, error: true };
  }
}

/** Anthropic auth Jarvis may actually use: its own Claude Code credential, or an Anthropic API key — never another app's shared marker alone. */
export async function jarvisAnthropicAuth(auth) {
  return inspectClaudeSignin().signedIn || await auth.hasApiKey('anthropic').catch(() => false);
}

/** Options for gg-core's Claude commands: Jarvis's config home, with test-injected binary options preserved. */
export function jarvisClaudeOpts(opts = {}) {
  return { ...opts, home: CLAUDE_CODE_HOME };
}

/** The environment for Jarvis's Claude Code child: gg-core strips provider overrides, then points at Jarvis's config. */
export function jarvisClaudeEnv(base) {
  const env = claudeCodeEnv({ home: CLAUDE_CODE_HOME }, base);
  // Strip only a stray anthropic-workspace-id line from inherited ANTHROPIC_CUSTOM_HEADERS, keeping other headers intact.
  const kept = stripWorkspaceHeader(env.ANTHROPIC_CUSTOM_HEADERS);
  if (kept) env.ANTHROPIC_CUSTOM_HEADERS = kept; else delete env.ANTHROPIC_CUSTOM_HEADERS;
  return env;
}

/** The same environment for a run billed to one of Jarvis's Anthropic accounts ({ key, workspaceId, baseUrl? }): the
 *  account's key and, for an organization key, its workspace header (claudeCodeAccountEnv), still on Jarvis's config
 *  folder. Only for a run that is meant to be paid for by that account; the sign-in route uses jarvisClaudeEnv. Throws
 *  when the account has no key. */
export function jarvisClaudeAccountEnv(account, base) {
  const env = jarvisClaudeEnv(base);
  delete env.ANTHROPIC_CUSTOM_HEADERS;
  return claudeCodeAccountEnv(env, account);
}

export function resolveJarvisClaudeBinary() {
  return resolveClaudeCodeBinary({ home: CLAUDE_CODE_HOME });
}

// Claude's binary is not a credential. Reuse the already-downloaded gg-core copy once when it is the same pinned
// version, so moving the sign-in does not cost another large download; after that both Jarvis builds use this copy.
function reuseSharedClaudeBinary(target) {
  if (existsSync(target)) return true;
  const shared = resolveClaudeCodeBinary();
  if (!shared) return false;
  const sourceVersion = path.basename(path.dirname(shared)), targetVersion = path.basename(path.dirname(target));
  if (sourceVersion !== targetVersion || path.basename(shared) !== path.basename(target)) return false;
  try {
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    try {
      linkSync(shared, target);
      return true;
    } catch {
      const tmp = `${target}.copy-${process.pid}`;
      try {
        copyFileSync(shared, tmp);
        renameSync(tmp, target);
        return true;
      } catch {
        rmSync(tmp, { force: true });
      }
    }
  } catch {}
  return false;
}

export async function ensureJarvisClaudeBinary(opts = {}) {
  reuseSharedClaudeBinary(claudeCodeBinaryPath({ home: CLAUDE_CODE_HOME }));
  return ensureClaudeCodeBinary({ ...opts, home: CLAUDE_CODE_HOME });
}

export async function signInJarvisClaude(auth, callbacks, opts = {}) {
  reuseSharedClaudeBinary(claudeCodeBinaryPath({ home: CLAUDE_CODE_HOME }));
  const binary = resolveJarvisClaudeBinary();
  try {
    return await signInWithClaudeCode(auth, callbacks, jarvisClaudeOpts({ ...(binary ? { binary } : {}), ...opts }));
  } catch (err) {
    if (opts.signal?.aborted || err?.code === 'ABORT_ERR' || err?.name === 'AbortError') {
      throw new Error('Sign-in cancelled.', { cause: err });
    }
    throw err;
  }
}

export async function signOutJarvisClaude(auth, opts = {}) {
  reuseSharedClaudeBinary(claudeCodeBinaryPath({ home: CLAUDE_CODE_HOME }));
  const binary = resolveJarvisClaudeBinary();
  return signOutOfClaudeCode(auth, jarvisClaudeOpts({ ...(binary ? { binary } : {}), ...opts }));
}

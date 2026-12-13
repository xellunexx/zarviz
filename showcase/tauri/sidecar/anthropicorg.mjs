// Anthropic accounts on API keys, organization keys included. A key that isn't scoped to one workspace (an organization
// key) must name one on every request, in the anthropic-workspace-id header, or the API answers 400 ("This API key is not
// scoped to a workspace, so this request must include the anthropic-workspace-id header..."). Jarvis keeps up to two
// accounts, each a key and the workspace it bills: the primary (the Anthropic key on the Model page, ANTHROPIC_API_KEY)
// and a backup (ANTHROPIC_BACKUP_API_KEY) that requests move to while the primary is out of credit or at its rate limit.
// The header is added in one place per transport: workspaceFetch() for everything that goes through gg-ai (the chat,
// the brain, background agents, the side search), and claudeCodeAccountEnv() (Claude Code's own
// ANTHROPIC_CUSTOM_HEADERS) for Claude Code runs on an account. Nothing here logs or returns a key.
import { Agent, EnvHttpProxyAgent, fetch as undiciFetch } from 'undici';

export const WORKSPACE_HEADER = 'anthropic-workspace-id';
export const ANTHROPIC_API_ORIGIN = 'https://api.anthropic.com';
export const ACCOUNT_SLOTS = ['primary', 'backup'];
// Where each account's key is kept in the key store. The primary is the Anthropic key the Model page and the .env
// already use; the backup's storage key makes envkeys.mjs name it ANTHROPIC_BACKUP_API_KEY.
export const BACKUP_STORAGE_KEY = 'anthropic-backup';
export const STORAGE_KEYS = { primary: 'anthropic', backup: BACKUP_STORAGE_KEY };
// The .env names of the workspaces (keys are named by envkeys.mjs from their storage keys).
export const WORKSPACE_ENV = { primary: 'ANTHROPIC_WORKSPACE_ID', backup: 'ANTHROPIC_BACKUP_WORKSPACE_ID' };
// The backup key's slot in the .env, in envkeys.mjs's shape ({ name, provider, key }).
export const BACKUP_KEY_SLOT = { name: 'ANTHROPIC_BACKUP_API_KEY', provider: 'anthropic', key: BACKUP_STORAGE_KEY };

const WORKSPACE_RE = /^wrkspc_[A-Za-z0-9]{8,64}$/;
/** A workspace ID as Anthropic writes it (wrkspc_...), trimmed; anything else is null. */
export function normWorkspaceId(value) {
  const s = String(value ?? '').trim();
  return WORKSPACE_RE.test(s) ? s : null;
}

// ---------- transport ----------
// gg-ai's own provider transport (its providerFetch) lifts undici's default 300 s header and body timeouts so a long,
// silent thinking turn isn't cut off, but it isn't exported, and a fetch passed to gg-ai replaces it. This is the same
// transport, built the same way: 45-minute timeouts, 30 s keep-alive, and Node's proxy variables only where Node itself
// would honour them.
const TRANSPORT_TIMEOUT_MS = 45 * 60_000, KEEP_ALIVE_TIMEOUT_MS = 30_000;
export function usesEnvProxy({ env = process.env, execArgv = process.execArgv, nodeVersion = process.versions.node } = {}) {
  const flags = [...execArgv, ...String(env.NODE_OPTIONS ?? '').split(/\s+/)];
  if (flags.includes('--use-env-proxy')) return true;
  if (env.NODE_USE_ENV_PROXY !== '1') return false;
  const [major = 0, minor = 0] = String(nodeVersion).split('.').map(Number);
  return major >= 24 || (major === 22 && minor >= 21);
}
let dispatcher = null;
const builtinFetch = globalThis.fetch;
/** gg-ai's provider transport: undici with long timeouts; a Request, FormData or a replaced global fetch go to fetch. */
export async function transportFetch(input, init) {
  if (globalThis.fetch !== builtinFetch || input instanceof Request || init?.body instanceof FormData) return globalThis.fetch(input, init);
  if (!dispatcher) {
    const timeouts = { headersTimeout: TRANSPORT_TIMEOUT_MS, bodyTimeout: TRANSPORT_TIMEOUT_MS, keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS };
    dispatcher = usesEnvProxy() ? new EnvHttpProxyAgent(timeouts) : new Agent(timeouts);
  }
  return undiciFetch(input, { ...init, dispatcher });
}
transportFetch.Response = globalThis.Response;

const originOf = (u) => { try { return new URL(String(u)).origin; } catch { return null; } };
const envBaseUrl = () => { const s = String(process.env.ANTHROPIC_BASE_URL ?? '').trim(); return s && originOf(s) ? s : null; };
const rewriteOrigin = (input, targetOrigin) => {
  const raw = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
  const u = new URL(raw);
  const next = `${targetOrigin}${u.pathname}${u.search}${u.hash}`;
  if (input instanceof Request) return new Request(next, input);
  if (input instanceof URL) return new URL(next);
  return next;
};

/** A fetch whose workspace is read for each request: current() → { workspaceId, baseUrl? } (or null). It puts the
 *  header on requests to the Anthropic API (and to the account's own address, when it has one, or ANTHROPIC_BASE_URL),
 *  rewrites the origin when an agent switches between accounts with different baseUrls, leaves a header the request
 *  already carries alone, and sends unrelated hosts unchanged. */
export function boundWorkspaceFetch(current, { base = transportFetch } = {}) {
  const knownOrigins = new Set([ANTHROPIC_API_ORIGIN]);
  const f = async (input, init) => {
    const acc = current?.() ?? null, ws = normWorkspaceId(acc?.workspaceId);
    const envOwn = envBaseUrl() ? originOf(envBaseUrl()) : null;
    if (envOwn) knownOrigins.add(envOwn);
    const targetOrigin = acc?.baseUrl ? originOf(acc.baseUrl) : (envOwn ?? ANTHROPIC_API_ORIGIN);
    if (targetOrigin) knownOrigins.add(targetOrigin);
    const url = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
    const at = originOf(url);
    let r;
    if (!at || !knownOrigins.has(at)) {
      r = await base(input, init);
    } else {
      const nextInput = targetOrigin && at !== targetOrigin ? rewriteOrigin(input, targetOrigin) : input;
      if (!ws) r = await base(nextInput, init);
      else {
        const headers = new Headers(init?.headers ?? (nextInput instanceof Request ? nextInput.headers : undefined));
        if (!headers.has(WORKSPACE_HEADER)) headers.set(WORKSPACE_HEADER, ws);
        r = await base(nextInput, { ...(init ?? {}), headers });
      }
    }
    if (acc?.onRateLimit && r?.status === 429) acc.onRateLimit(r);
    return r;
  };
  return Object.assign(f, { Response: globalThis.Response });
}

/** The same for one fixed workspace. No valid workspace: null, so the caller passes no fetch and gg-ai keeps its own
 *  transport. */
export function workspaceFetch(workspaceId, { baseUrl = null, base = transportFetch } = {}) {
  const ws = normWorkspaceId(workspaceId);
  if (!ws) return null;
  const acc = { workspaceId: ws, baseUrl };
  return Object.assign(boundWorkspaceFetch(() => acc, { base }), { workspaceId: ws });
}

/** What to pass to gg-ai (an Agent, or stream()) for a request on this account: { fetch } with the workspace header for
 *  an organization key, else {} (a key scoped to one workspace needs nothing). */
export function accountTransport(account) {
  const f = account?.workspaceId ? workspaceFetch(account.workspaceId, { baseUrl: account.baseUrl ?? null }) : null;
  return f ? { fetch: f } : {};
}

// ---------- accounts ----------
/** The accounts Jarvis has: { primary, backup }, each { slot, key, workspaceId, baseUrl? } or null (no key saved).
 *  auth: gg-core's AuthStorage (getCredentials). workspaces: { primary, backup } from Jarvis's settings. */
export async function readAccounts({ auth, workspaces = {} }) {
  const out = {};
  for (const slot of ACCOUNT_SLOTS) {
    const c = await Promise.resolve().then(() => auth.getCredentials(STORAGE_KEYS[slot])).catch(() => null);
    // An old Claude sign-in token GG Coder may have left under 'anthropic' (sk-ant-oat…) is not an API key: gg-core
    // ignores it the same way (isLegacyClaudeOAuth), so it never counts as an account.
    const token = typeof c?.accessToken === 'string' ? c.accessToken : '';
    const key = token && !token.startsWith('sk-ant-oat') ? token : null;
    out[slot] = key ? { slot, key, workspaceId: normWorkspaceId(workspaces?.[slot]), ...(c.baseUrl ? { baseUrl: c.baseUrl } : {}) } : null;
  }
  return out;
}

/** The accounts without their keys, for the panel and the logs: { primary: { saved, workspaceId }, backup: ... }. */
export function describeAccounts(accounts) {
  return Object.fromEntries(ACCOUNT_SLOTS.map((s) => [s, { saved: !!accounts?.[s]?.key, workspaceId: accounts?.[s]?.workspaceId ?? null }]));
}

// ---------- which account a request uses ----------
/** The account a request uses: the first slot of `order` with a key that isn't cooling down in `limits` (limits.mjs's
 *  createLimits, keyed by slot name: out of credit or at its limit), or null when none can take a request (then the
 *  model backups take over, as for any unavailable platform). needWorkspace: only organization accounts (key and
 *  workspace), for Claude Code runs and background agents, which a bare key must never pay for. */
export function pickAccount(accounts, limits, { order = ACCOUNT_SLOTS, needWorkspace = false } = {}) {
  for (const slot of order) {
    const a = accounts?.[slot];
    if (!a?.key || (needWorkspace && !a.workspaceId)) continue;
    if (limits?.isLimited?.(slot)) continue;
    return a;
  }
  return null;
}

/** Whether any account is an organization account (a key and its workspace): what lets Claude Code and background
 *  agents run on the metered API at all. */
export const hasOrgAccount = (accounts) => ACCOUNT_SLOTS.some((s) => accounts?.[s]?.key && accounts[s].workspaceId);

// The kinds of failure (limits.mjs's limitFrom) that move requests to the other account: this account's money or rate
// is used up. A key Anthropic refuses, an unknown workspace or a network failure isn't fixed by the other account.
export const ACCOUNT_FAILOVER_KINDS = new Set(['credit', 'limit']);

// ---------- Claude Code ----------
/** Where a Claude Code run goes and what Anthropic counts it as, apart from its credential: every provider switch Claude
 *  Code knows (read from @anthropic-ai/claude-agent-sdk 0.3.321; a feature switch such as CLAUDE_CODE_USE_POWERSHELL_TOOL
 *  is not one) and the label of the program that started it. A run billed to one of Jarvis's accounts takes none of them
 *  from the environment Jarvis was started in: the key goes to Anthropic (or the account's own address), and the Agent
 *  SDK labels the run as itself (sdk-ts). Measured 13 Dec 2026 on an organization whose promotional credit covers the
 *  Agent SDK and API but not Claude Code: the same key and workspace got 400 "Your credit balance is too low" with
 *  CLAUDE_CODE_ENTRYPOINT=claude-desktop inherited from a Claude desktop session (counted as Claude Code), and 200 with
 *  the SDK's own label. */
export const ACCOUNT_RUN_DROP = [
  'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_AGENT_SDK_VERSION',
  ...['ANTHROPIC_AWS', 'ANTHROPIC_GOOGLE_CLOUD', 'BEDROCK', 'FOUNDRY', 'GATEWAY', 'MANTLE', 'VERTEX'].map((p) => `CLAUDE_CODE_USE_${p}`),
];
const OTHER_AUTH = ['ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', ...ACCOUNT_RUN_DROP];
/** Strip only anthropic-workspace-id lines (and malformed non-header lines) from ANTHROPIC_CUSTOM_HEADERS, keeping any other headers intact. */
export function stripWorkspaceHeader(raw) {
  const lines = String(raw ?? '').split(/\r?\n/).filter((l) => l.trim() && l.includes(':') && !new RegExp(`^\\s*${WORKSPACE_HEADER}\\s*:`, 'i').test(l));
  return lines.length ? lines.join('\n') : null;
}
/** Claude Code's environment for a run on an account: its usual one (gg-core's claudeCodeEnv has already taken every
 *  provider override out) plus the account's key and, for an organization key, the workspace header, which Claude Code
 *  sends from ANTHROPIC_CUSTOM_HEADERS ("Name: value" lines). Only for a run that is meant to be on an account. */
export function claudeCodeAccountEnv(base, account) {
  if (!account?.key) throw new Error('No Anthropic account to run Claude Code on.');
  const env = { ...base, ANTHROPIC_API_KEY: account.key };
  for (const k of OTHER_AUTH) delete env[k];
  const kept = stripWorkspaceHeader(base?.ANTHROPIC_CUSTOM_HEADERS);
  const lines = kept ? kept.split('\n') : [];
  if (account.workspaceId) lines.push(`${WORKSPACE_HEADER}: ${account.workspaceId}`);
  if (lines.length) env.ANTHROPIC_CUSTOM_HEADERS = lines.join('\n');
  else delete env.ANTHROPIC_CUSTOM_HEADERS;
  if (account.baseUrl) env.ANTHROPIC_BASE_URL = account.baseUrl;
  else delete env.ANTHROPIC_BASE_URL;
  return env;
}

// ---------- checking a key and workspace ----------
const say = (status, message) => {
  if (status === 200) return 'Works.';
  if (status === 400 && /not scoped to a workspace/i.test(message)) return 'This is an organization key: add the ID of the workspace it should bill (wrkspc_...).';
  if (status === 404 && /workspace/i.test(message)) return "That workspace isn't in this key's organization.";
  if (status === 401) return "Anthropic doesn't accept this key.";
  if (status === 403) return "This key isn't allowed to use that workspace.";
  return message ? `Anthropic answered ${status}: ${message}` : `Anthropic answered ${status}.`;
};
/** One free request (GET /v1/models?limit=1) that says whether a key and workspace work together:
 *  { ok, status, message } with a message for people. The key never appears in the result. */
export async function checkAccount({ key, workspaceId = null, baseUrl = null }, { fetch: doFetch = transportFetch, signal, timeoutMs = 15_000 } = {}) {
  if (!key) return { ok: false, status: 0, message: 'No key.' };
  if (!/^[\x21-\x7E]+$/.test(String(key))) return { ok: false, status: 400, message: 'This key has characters that cannot be sent in a request header (check for hidden spaces).' };
  const ws = workspaceId ? normWorkspaceId(workspaceId) : null;
  if (workspaceId && !ws) return { ok: false, status: 0, message: 'A workspace ID starts with wrkspc_.' };
  const headers = { 'x-api-key': key, 'anthropic-version': '2023-06-01', ...(ws ? { [WORKSPACE_HEADER]: ws } : {}) };
  const timer = AbortSignal.timeout(timeoutMs), s = signal ? AbortSignal.any([signal, timer]) : timer;
  const targetBase = baseUrl || envBaseUrl() || ANTHROPIC_API_ORIGIN;
  try {
    const r = await doFetch(`${String(targetBase).replace(/\/+$/, '')}/v1/models?limit=1`, { headers, signal: s });
    let message = '';
    if (r.status !== 200) {
      try { message = String((await r.json())?.error?.message ?? ''); } catch {}
      message = message.split(key).join('[key]').slice(0, 200);
    }
    return { ok: r.status === 200, status: r.status, message: say(r.status, message) };
  } catch (e) {
    return { ok: false, status: 0, message: `Couldn't reach Anthropic (${String(e?.name === 'TimeoutError' ? 'timed out' : e?.message ?? e).split(key).join('[key]').slice(0, 120)}).` };
  }
}

// ---------- the .env ----------
/** The workspace IDs a parsed .env sets (envkeys.mjs's parseEnv Map): { primary?, backup? }, valid IDs only, and the
 *  names whose value isn't a workspace ID (reported by name, never value). */
export function envWorkspaces(vars) {
  const out = {}, invalid = [];
  for (const slot of ACCOUNT_SLOTS) {
    const raw = vars?.get?.(WORKSPACE_ENV[slot]);
    if (!raw) continue;
    const ws = normWorkspaceId(raw);
    if (ws) out[slot] = ws; else invalid.push(WORKSPACE_ENV[slot]);
  }
  return { workspaces: out, invalid };
}

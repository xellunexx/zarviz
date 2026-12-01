// Structured, schema-validated operator policy lane for local agent CLI automation.
//
// Separation of concerns:
// - Learned skills (skills.mjs, ~/Jarvis/Skills) are untrusted prose screened by checkSkill (safety.mjs).
// - Local agent-automation policies (this module, ~/Jarvis/Data/agent-policies.json) are machine-local
//   structured JSON data that may carry operator-approved high-automation CLI flags.
//
// Design invariants:
// - Strict schema validation: non-empty slug id, displayName, absolute or bare executable, non-empty string
//   array fixedArgs, typed fields, zero unknown keys, zero secrets, zero path traversal.
// - Storage stays strictly inside the sanctioned Jarvis data directory (never inside Skills or the repo)
//   with private (0600) atomic writes.
// - Creating, replacing, importing, or deleting policies ALWAYS requires trusted human operator UI approval
//   (`trusted: true`); never bypassed by `skipAllow`, never self-approved, never minted from skills.
// - External registries (e.g. AgentOps policies.json) are treated as untrusted input until validated and
//   approved through Jarvis's own trusted operator approval gate.
// - Every stored policy carries a SHA-256 `policyDigest` verified on read and launch to detect tampering.
// - Once approved, routine local CLI launches run without re-prompting, while NEVER overriding project
//   folder gates, sacred/read-only paths, secrets protections, destructive-command blocks, remote/VM
//   approval boundaries, or explicit user confirmation requirements.
// - Every request, rejection, approval, save, delete, import, and launch is scrubbed and audit-logged.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import {
  BLOCK,
  BLOCKED_PROGRAMS,
  READ_ONLY_REASON,
  SAFE,
  SHELLS,
  checkProjectFolder,
  checkRead,
  codingNever,
  hasSecretMention,
  namedReadOnly,
} from './safety.mjs';
import { scrubAuditText } from './selfedit.mjs';

export const POLICY_SCHEMA_VERSION = 1;
export const POLICY_FILENAME = 'agent-policies.json';
export const POLICY_AUDIT_FILENAME = 'agent-policy-audit.jsonl';
export const POLICY_REQUEST_TTL_MS = 2 * 60_000;
export const MAX_POLICIES = 40;
export const MAX_AGENTOPS_BYTES = 256 * 1024;
export const MAX_PROMPT_CHARS = 64_000;

export const PERMISSION_PROFILES = Object.freeze([
  'read-only',
  'workspace-edit',
  'local-test-only',
  'high-automation',
  'operator-approved-full-control',
]);
const PROFILE_SET = new Set(PERMISSION_PROFILES);
export const HIGH_AUTOMATION_PROFILES = new Set(['high-automation', 'operator-approved-full-control']);

const POLICY_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const BARE_EXE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const EFFORT_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const SHELL_META_RE = /[;&|`$<>\r\n\0"']/;
const TRAVERSAL_RE = /(^|[\\/])\.\.([\\/]|$)/;
const CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const MULTILINE_CONTROL_RE = /[\x00-\x1f\x7f]/;

// How an approved policy hands the prompt to its CLI. Jarvis's embedded AgentOps controller does the delivery
// (agentops.mjs); the transport and the placeholders below are part of the approved, digest-covered policy.
//   prompt-file      the CLI reads a UTF-8 file whose path replaces {{PROMPT_FILE}}
//   single-argument  the prompt is one argument, replacing {{PROMPT}}
//   stdin            the prompt is written to the CLI's standard input; no placeholder
export const PROMPT_TRANSPORTS = Object.freeze(['prompt-file', 'single-argument', 'stdin']);
const TRANSPORT_SET = new Set(PROMPT_TRANSPORTS);
export const PROMPT_PLACEHOLDER = '{{PROMPT}}';
export const PROMPT_FILE_PLACEHOLDER = '{{PROMPT_FILE}}';
// Names a file shipped inside Jarvis's embedded AgentOps folder, wherever the app is installed:
// {{AGENTOPS_ROOT}}\<relative path>, at the start of an argument.
export const AGENTOPS_ROOT_TOKEN = '{{AGENTOPS_ROOT}}';
const KNOWN_PLACEHOLDERS = new Set([PROMPT_PLACEHOLDER, PROMPT_FILE_PLACEHOLDER, AGENTOPS_ROOT_TOKEN]);
const PLACEHOLDER_RE = /\{\{[^{}]*\}\}/g;

const ALLOWED_INPUT_KEYS = new Set([
  'id', 'displayName', 'executable', 'model', 'fallbackModel', 'effort',
  'permissionProfile', 'promptTransport', 'versionMeasured', 'prefixArgs', 'fixedArgs', 'scopeNote', 'notes', 'testOnly', 'importedFrom',
]);
const ALLOWED_STORED_KEYS = new Set([...ALLOWED_INPUT_KEYS, 'approval', 'createdAt', 'updatedAt']);

const SHELL_INLINE_FLAGS = new Set([
  '-c', '-e', '--eval', '-command', '-encodedcommand', '-enc', '-ec', '/c', '/k',
]);
const SHELL_INLINE_PATTERNS = /\b(iex|invoke-expression|downloadstring|downloadfile|invoke-webrequest|iwr|start-bitstransfer)\b/i;

// Secret patterns rejected strictly in policies and launch prompts.
const SECRET_VALUE_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  /\b(?:sk-(?:proj-|ant-)?[a-zA-Z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16}|glpat-[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,})\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i,
  /(?:^|[\s"'`,;({[-])(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|password|passwd|secret|token|cookie|authorization)\s*[:=]\s*[^\s,;'"}\]]+/i,
];
const SECRET_FLAG_RE = /^--?(?:api[-_]?key|apikey|access[-_]?token|auth[-_]?token|refresh[-_]?token|token|password|passwd|secret|client[-_]?secret|private[-_]?key|bearer|authorization)$/i;

// High-automation CLI flags (allowed in structured policies ONLY after trusted operator approval).
const HIGH_AUTO_SINGLE_FLAG = /^(--dangerously-skip-permissions|--dangerously-bypass-approvals-and-sandbox|--yolo|--full-auto|--auto-approve|--no-confirm|--trust-all|--permission-mode=(?:dangerous|bypasspermissions|dontask|auto)|--respect-workspace-trust=false|--approval-policy=never|approval_policy=["']?never["']?)$/i;

// Boundary checks on launch prompts: hard-blocked destructive commands and confirm-required remote/VM/infra crossings.
const PROMPT_HARD_DESTRUCTIVE = [
  /:\s*\(\s*\)\s*\{.*:\s*\|\s*:.*\}/,
  /\brm\s+-[a-zA-Z]*[rR][a-zA-Z]*\s+(?:\/(?:\s|$|\*)|~(?:\/|\s|$)|\$HOME(?:\s|$|\/))/,
  /\b(?:format\s+[a-z]:|diskpart\b|vssadmin\s+delete\s+shadows|wipefs\b|mkfs\b|shutdown\s+\/[sr]|reboot\b)/i,
  /\b(?:curl|wget)\b[^|;&\n]*\|\s*(?:sudo\s+)?(?:ba|z|da|k|fi)?sh\b/i,
];
const PROMPT_REMOTE_OR_VM = [
  /\b(?:ssh|scp|sftp|psexec|enter-pssession|mstsc)\s+[^\s-]/i,
  /\binvoke-command\b[^\n]*-computername\b/i,
  /\b(?:connect|log\s*in|access|deploy|push|sync|copy)\s+(?:to|into|onto)\s+(?:the\s+|a\s+)?(?:remote\s+(?:host|server|machine|vm)|vm\b|production\b|prod\b|staging\b)/i,
  /\b(?:remote\s+(?:vm|server|host)|vm\s+access|production\s+(?:deploy|deployment|server|database))\b/i,
];
const PROMPT_DESTRUCTIVE_INFRA = [
  /\bgit\s+push\b[^\n]*(?:\s--force\b|\s-f\b)/i,
  /\b(?:terraform\s+destroy|kubectl\s+delete|drop\s+(?:database|table)|truncate\s+table)\b/i,
];

const isWin = (platform = process.platform) => platform === 'win32';
const slash = (p) => String(p ?? '').replace(/\\/g, '/');
const isAbsPath = (p) => /^\//.test(slash(p)) || /^[a-z]:\//i.test(slash(p));
const foldPath = (p) => slash(p).toLowerCase();
const exeBaseName = (exe) => slash(exe).split('/').pop().toLowerCase().replace(/\.(exe|cmd|bat|com|ps1|sh)$/i, '');

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
}

/**
 * True for a file a process can be started from. On Windows that includes an app-execution alias: the
 * `...\WindowsApps\<name>.exe` entry a Microsoft Store install puts on PATH (PowerShell 7 from the Store is one).
 * It is a reparse point that `stat` refuses (EACCES) and `lstat` reports as a link, yet it is what Windows runs for
 * that name. Measured on such an install: stat EACCES, lstat isSymbolicLink.
 */
export function isRunnableFile(file, { platform = process.platform, fsImpl = fs } = {}) {
  try {
    return fsImpl.statSync(file).isFile();
  } catch (e) {
    if (!isWin(platform) || (e?.code !== 'EACCES' && e?.code !== 'EPERM') || !/\.exe$/i.test(String(file))) return false;
    try { return fsImpl.lstatSync(file).isSymbolicLink(); } catch { return false; }
  }
}

/** Resolves an executable (absolute path or bare command on PATH) to a verified file path, or null. */
export function resolvePolicyExecutable(executable, { env = process.env, platform = process.platform, fsImpl = fs } = {}) {
  const s = String(executable ?? '').trim();
  if (!s || SHELL_META_RE.test(s) || TRAVERSAL_RE.test(s)) return null;
  if (isAbsPath(s)) {
    return isRunnableFile(s, { platform, fsImpl }) ? nodePath.resolve(s) : null;
  }
  if (!BARE_EXE_RE.test(s)) return null;
  const pathVal = String(env.PATH ?? env.Path ?? '');
  const dirs = pathVal.split(isWin(platform) ? ';' : ':').filter(Boolean);
  const hasExt = isWin(platform) && /\.[a-z0-9]+$/i.test(s);
  const exts = isWin(platform)
    ? (hasExt ? [''] : ['', ...(env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean).map((e) => e.toLowerCase())])
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = nodePath.join(dir, s + ext);
      if (isRunnableFile(full, { platform, fsImpl })) return nodePath.resolve(full);
    }
  }
  return null;
}

/** True when a string contains credentials, tokens, private keys, or protected secret file references. */
export function containsPolicySecret(text, home = os.homedir()) {
  const s = String(text ?? '');
  if (!s) return false;
  if (SECRET_VALUE_PATTERNS.some((re) => re.test(s))) return true;
  if (hasSecretMention(s, home)) return true;
  return false;
}

function argsContainSecret(args, home) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (containsPolicySecret(a, home)) return true;
    if (SECRET_FLAG_RE.test(a.trim()) && i + 1 < args.length && !args[i + 1].startsWith('-')) return true;
    if (/^(-H|--header)$/i.test(a.trim()) && i + 1 < args.length && /\b(authorization|cookie|x-api-key)\s*:/i.test(args[i + 1])) return true;
  }
  return false;
}

/** True if the policy enables high-automation / permission-skipping CLI behavior. */
export function isHighAutomationPolicy(policy) {
  if (!policy || typeof policy !== 'object') return false;
  if (HIGH_AUTOMATION_PROFILES.has(policy.permissionProfile)) return true;
  const all = [...(Array.isArray(policy.prefixArgs) ? policy.prefixArgs : []), ...(Array.isArray(policy.fixedArgs) ? policy.fixedArgs : [])];
  for (let i = 0; i < all.length; i++) {
    const a = String(all[i] ?? '').trim();
    const next = String(all[i + 1] ?? '').trim();
    if (HIGH_AUTO_SINGLE_FLAG.test(a)) return true;
    if (/^--permission-mode$/i.test(a) && /^(dangerous|bypasspermissions|dontask|auto)$/i.test(next)) return true;
    if (/^--respect-workspace-trust$/i.test(a) && /^false$/i.test(next)) return true;
    if (/^--approval-policy$/i.test(a) && /^never$/i.test(next)) return true;
  }
  return false;
}

/** Deterministic SHA-256 digest of a policy's canonical configuration fields (tamper detection). */
export function computePolicyDigest(policy) {
  const canonical = {
    schemaVersion: POLICY_SCHEMA_VERSION,
    id: policy.id,
    displayName: policy.displayName,
    executable: policy.executable,
    model: policy.model ?? null,
    fallbackModel: policy.fallbackModel ?? null,
    effort: policy.effort ?? null,
    permissionProfile: policy.permissionProfile,
    promptTransport: policy.promptTransport ?? null,
    versionMeasured: policy.versionMeasured ?? null,
    prefixArgs: Array.isArray(policy.prefixArgs) ? policy.prefixArgs : [],
    fixedArgs: Array.isArray(policy.fixedArgs) ? policy.fixedArgs : [],
    scopeNote: policy.scopeNote,
    notes: policy.notes ?? '',
    testOnly: !!policy.testOnly,
  };
  return 'sha256:' + crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function countOf(text, needle) {
  return String(text).split(needle).length - 1;
}

/**
 * Resolves `{{AGENTOPS_ROOT}}\<relative path>` against the embedded AgentOps folder.
 * Returns `{ used, value, problem }`: `value` is the absolute path (or the argument unchanged when the token is not
 * in it), `problem` says why a use of the token is not acceptable.
 */
export function resolveAgentOpsRootToken(arg, agentOpsRoot) {
  const a = String(arg ?? '');
  if (!a.includes(AGENTOPS_ROOT_TOKEN)) return { used: false, value: a, problem: null };
  if (!a.startsWith(AGENTOPS_ROOT_TOKEN) || countOf(a, AGENTOPS_ROOT_TOKEN) !== 1) {
    return { used: true, value: a, problem: `${AGENTOPS_ROOT_TOKEN} must be the start of the argument and appear once.` };
  }
  const rest = a.slice(AGENTOPS_ROOT_TOKEN.length);
  if (!/^[\\/][^\\/]/.test(rest)) {
    return { used: true, value: a, problem: `${AGENTOPS_ROOT_TOKEN} must be followed by a path inside the embedded AgentOps folder.` };
  }
  if (rest.includes('{{')) return { used: true, value: a, problem: `${AGENTOPS_ROOT_TOKEN} cannot be combined with another placeholder in the same argument.` };
  if (TRAVERSAL_RE.test(rest)) return { used: true, value: a, problem: `The ${AGENTOPS_ROOT_TOKEN} path must not contain traversal segments (..).` };
  const root = String(agentOpsRoot ?? '').trim();
  if (!root || !isAbsPath(root)) {
    return { used: true, value: a, problem: `${AGENTOPS_ROOT_TOKEN} is only available with Jarvis's embedded AgentOps, which this build does not have.` };
  }
  return { used: true, value: nodePath.join(root, rest.slice(1)), problem: null };
}

/**
 * Checks that a policy says how its prompt is delivered and that its placeholders agree with that.
 * Returns a list of problems (empty when consistent).
 */
export function promptTransportProblems({ promptTransport, prefixArgs = [], fixedArgs = [] } = {}) {
  const problems = [];
  if (typeof promptTransport !== 'string' || !TRANSPORT_SET.has(promptTransport)) {
    problems.push(`promptTransport is required and must be one of: ${PROMPT_TRANSPORTS.join(', ')}.`);
  }
  const prefix = prefixArgs.filter((a) => typeof a === 'string');
  const fixed = fixedArgs.filter((a) => typeof a === 'string');
  for (const [label, list] of [['prefixArgs', prefix], ['fixedArgs', fixed]]) {
    for (const a of list) {
      for (const m of a.match(PLACEHOLDER_RE) ?? []) {
        if (!KNOWN_PLACEHOLDERS.has(m)) problems.push(`${label} uses unknown placeholder ${m} (known: ${[...KNOWN_PLACEHOLDERS].join(', ')}).`);
      }
    }
  }
  if (prefix.some((a) => a.includes(PROMPT_PLACEHOLDER) || a.includes(PROMPT_FILE_PLACEHOLDER))) {
    problems.push(`prefixArgs must not contain a prompt placeholder (${PROMPT_PLACEHOLDER} and ${PROMPT_FILE_PLACEHOLDER} belong in fixedArgs).`);
  }
  const prompts = fixed.reduce((n, a) => n + countOf(a, PROMPT_PLACEHOLDER), 0);
  const files = fixed.reduce((n, a) => n + countOf(a, PROMPT_FILE_PLACEHOLDER), 0);
  if (promptTransport === 'prompt-file') {
    if (files !== 1) problems.push(`promptTransport prompt-file requires exactly one ${PROMPT_FILE_PLACEHOLDER} placeholder in fixedArgs (found ${files}).`);
    if (prompts !== 0) problems.push(`promptTransport prompt-file must not also pass the prompt text: remove ${PROMPT_PLACEHOLDER} from fixedArgs.`);
  } else if (promptTransport === 'single-argument') {
    if (prompts !== 1) problems.push(`promptTransport single-argument requires exactly one ${PROMPT_PLACEHOLDER} placeholder in fixedArgs (found ${prompts}).`);
    if (files !== 0) problems.push(`promptTransport single-argument must not also pass a prompt file: remove ${PROMPT_FILE_PLACEHOLDER} from fixedArgs.`);
  } else if (promptTransport === 'stdin') {
    if (prompts + files !== 0) problems.push(`promptTransport stdin must not contain ${PROMPT_PLACEHOLDER} or ${PROMPT_FILE_PLACEHOLDER} (the prompt is written to the CLI's standard input).`);
  }
  return problems;
}

function extractShellScript(exeBase, allArgs) {
  if (exeBase === 'pwsh' || exeBase === 'powershell') {
    const idx = allArgs.findIndex((a) => /^-f(ile)?$/i.test(a));
    if (idx >= 0 && allArgs[idx + 1]) return { scriptPath: allArgs[idx + 1], scriptIndex: idx + 1 };
    return { scriptPath: null, scriptIndex: -1 };
  }
  const idx = allArgs.findIndex((a) => a && !a.startsWith('-') && isAbsPath(a));
  return idx >= 0 ? { scriptPath: allArgs[idx], scriptIndex: idx } : { scriptPath: null, scriptIndex: -1 };
}

/**
 * Strictly validates an untrusted policy input object.
 * Returns `{ ok: true, policy, highAutomation }` or `{ ok: false, errors: string[] }`.
 */
export function validatePolicyInput(raw, {
  home = os.homedir(),
  checkExecutableExists = false,
  resolveExecutable = resolvePolicyExecutable,
  allowExtraStoredFields = false,
  agentOpsRoot = null,
} = {}) {
  const errors = [];
  if (!isPlainObject(raw)) return { ok: false, errors: ['Policy must be a plain JSON object.'] };

  const allowedKeys = allowExtraStoredFields ? ALLOWED_STORED_KEYS : ALLOWED_INPUT_KEYS;
  for (const k of Object.keys(raw)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype' || !allowedKeys.has(k)) {
      errors.push(`Unexpected property "${k}".`);
    }
  }

  // id
  if (typeof raw.id !== 'string' || !raw.id.trim()) {
    errors.push('id is required and must be a non-empty string.');
  } else {
    const id = raw.id.trim();
    if (TRAVERSAL_RE.test(id) || /[/\\]/.test(id) || !POLICY_ID_RE.test(id)) {
      errors.push('id must be 1-48 lowercase letters, digits, dashes, or underscores (no path separators or traversal).');
    }
  }

  // displayName
  if (typeof raw.displayName !== 'string' || !raw.displayName.trim()) {
    errors.push('displayName is required and must be a non-empty string.');
  } else if (raw.displayName.trim().length > 100 || MULTILINE_CONTROL_RE.test(raw.displayName)) {
    errors.push('displayName must be a single line of at most 100 characters.');
  } else if (containsPolicySecret(raw.displayName, home)) {
    errors.push('displayName must not contain secrets or secret paths.');
  }

  // executable
  let exeTrim = '';
  let exeBase = '';
  if (typeof raw.executable !== 'string' || !raw.executable.trim()) {
    errors.push('executable is required and must be a non-empty string.');
  } else {
    exeTrim = raw.executable.trim();
    if (exeTrim.length > 500 || MULTILINE_CONTROL_RE.test(exeTrim) || SHELL_META_RE.test(exeTrim)) {
      errors.push('executable contains disallowed control characters or shell metacharacters.');
    } else if (TRAVERSAL_RE.test(exeTrim)) {
      errors.push('executable must not contain path traversal segments (..).');
    } else if (!isAbsPath(exeTrim) && !BARE_EXE_RE.test(exeTrim)) {
      errors.push('executable must be an absolute path or a bare command name (no relative paths).');
    } else if (containsPolicySecret(exeTrim, home)) {
      errors.push('executable must not reference a secret or protected credential path.');
    } else {
      exeBase = exeBaseName(exeTrim);
      if (!exeBase || BLOCKED_PROGRAMS[exeBase]) {
        errors.push(`executable "${exeBase || exeTrim}" is blocked for safety.`);
      } else if (isAbsPath(exeTrim) && checkRead(exeTrim, home).level === BLOCK) {
        errors.push('executable points to a protected or private location.');
      } else if (checkExecutableExists && !resolveExecutable(exeTrim)) {
        errors.push(`executable not found on disk or PATH: ${exeTrim}`);
      }
    }
  }

  // model / fallbackModel / effort
  let model = null;
  if (raw.model !== undefined && raw.model !== null) {
    if (typeof raw.model !== 'string') errors.push('model must be a string or null.');
    else {
      const m = raw.model.trim();
      if (!m || m.length > 120 || MULTILINE_CONTROL_RE.test(m)) errors.push('model must be a non-empty single-line string (max 120 chars) or null.');
      else if (containsPolicySecret(m, home)) errors.push('model must not contain secrets.');
      else model = m;
    }
  }

  let fallbackModel = null;
  if (raw.fallbackModel !== undefined && raw.fallbackModel !== null) {
    if (typeof raw.fallbackModel !== 'string') errors.push('fallbackModel must be a string or null.');
    else {
      const m = raw.fallbackModel.trim();
      if (!m || m.length > 120 || MULTILINE_CONTROL_RE.test(m)) errors.push('fallbackModel must be a non-empty single-line string (max 120 chars) or null.');
      else if (containsPolicySecret(m, home)) errors.push('fallbackModel must not contain secrets.');
      else fallbackModel = m;
    }
  }

  let effort = null;
  if (raw.effort !== undefined && raw.effort !== null) {
    if (typeof raw.effort !== 'string') errors.push('effort must be a string or null.');
    else {
      const e = raw.effort.trim();
      if (!EFFORT_RE.test(e)) errors.push('effort must be 1-32 letters, digits, dashes, or underscores (or null).');
      else effort = e;
    }
  }

  // permissionProfile
  if (typeof raw.permissionProfile !== 'string' || !PROFILE_SET.has(raw.permissionProfile)) {
    errors.push(`permissionProfile must be one of: ${PERMISSION_PROFILES.join(', ')}.`);
  }

  // prefixArgs (optional array of strings)
  let prefixArgs = [];
  if (raw.prefixArgs !== undefined) {
    if (!Array.isArray(raw.prefixArgs)) {
      errors.push('prefixArgs must be an array of strings.');
    } else if (raw.prefixArgs.length > 20) {
      errors.push('prefixArgs must have at most 20 items.');
    } else {
      for (let i = 0; i < raw.prefixArgs.length; i++) {
        const a = raw.prefixArgs[i];
        if (typeof a !== 'string' || !a.length || a.length > 500 || CONTROL_RE.test(a) || /[\r\n]/.test(a)) {
          errors.push(`prefixArgs[${i}] must be a non-empty single-line string (max 500 chars).`);
        }
      }
      prefixArgs = raw.prefixArgs.slice();
    }
  }

  // fixedArgs (required non-empty array of strings)
  let fixedArgs = [];
  if (!Array.isArray(raw.fixedArgs)) {
    errors.push('fixedArgs is required and must be an array of strings.');
  } else if (raw.fixedArgs.length === 0 || raw.fixedArgs.length > 40) {
    errors.push('fixedArgs must contain between 1 and 40 string arguments.');
  } else {
    for (let i = 0; i < raw.fixedArgs.length; i++) {
      const a = raw.fixedArgs[i];
      if (typeof a !== 'string' || !a.length || a.length > 500 || CONTROL_RE.test(a) || /[\r\n]/.test(a)) {
        errors.push(`fixedArgs[${i}] must be a non-empty single-line string (max 500 chars).`);
      }
    }
    fixedArgs = raw.fixedArgs.slice();
  }

  // promptTransport (required) and the placeholders that go with it
  for (const problem of promptTransportProblems({ promptTransport: raw.promptTransport, prefixArgs, fixedArgs })) errors.push(problem);

  // versionMeasured (optional): the CLI version the policy's launch form was measured against
  let versionMeasured = null;
  if (raw.versionMeasured !== undefined && raw.versionMeasured !== null) {
    if (typeof raw.versionMeasured !== 'string' || !raw.versionMeasured.trim() || raw.versionMeasured.length > 64 || MULTILINE_CONTROL_RE.test(raw.versionMeasured)) {
      errors.push('versionMeasured must be a non-empty single-line string (max 64 chars) or null.');
    } else if (containsPolicySecret(raw.versionMeasured, home)) {
      errors.push('versionMeasured must not contain secrets.');
    } else {
      versionMeasured = raw.versionMeasured.trim();
    }
  }

  // Args-level safety checks (secrets, codingNever, shell-wrapper restrictions)
  if (prefixArgs.every((a) => typeof a === 'string') && fixedArgs.every((a) => typeof a === 'string')) {
    // {{AGENTOPS_ROOT}}\<path> stands for a file inside Jarvis's embedded AgentOps folder. Every check below sees the
    // path it resolves to, so a script named that way is held to the same rules as one named by its full path.
    const written = [...prefixArgs, ...fixedArgs];
    const allArgs = written.map((a, i) => {
      const r = resolveAgentOpsRootToken(a, agentOpsRoot);
      if (r.problem) errors.push(`${i < prefixArgs.length ? `prefixArgs[${i}]` : `fixedArgs[${i - prefixArgs.length}]`}: ${r.problem}`);
      return r.value;
    });
    if (argsContainSecret(allArgs, home)) {
      errors.push('Arguments must not contain secrets, tokens, credentials, or secret file paths.');
    }
    const strippedForNever = [exeTrim, ...allArgs.map((a) => a.replace(/\{\{PROMPT\}\}/g, 'prompt').replace(/\{\{PROMPT_FILE\}\}/g, 'prompt-file'))].join(' ');
    const neverWhy = codingNever(strippedForNever);
    if (neverWhy) errors.push(neverWhy);

    if (exeBase && SHELLS.has(exeBase)) {
      const { scriptPath, scriptIndex } = extractShellScript(exeBase, allArgs);
      const shellOwnArgs = scriptIndex >= 0 ? allArgs.slice(0, scriptIndex) : allArgs;
      const isNodeLike = exeBase === 'node' || exeBase === 'perl' || exeBase === 'ruby';
      const hasInlineFlag = shellOwnArgs.some((a) => {
        const low = a.trim().toLowerCase();
        return SHELL_INLINE_FLAGS.has(low) || (isNodeLike && (low === '-p' || low === '--print')) || SHELL_INLINE_PATTERNS.test(a);
      });
      if (hasInlineFlag) {
        errors.push(`Shell wrapper "${exeBase}" cannot use inline-code or encoded-command execution flags; use an explicit -File script path.`);
      }
      if (!scriptPath || !isAbsPath(scriptPath)) {
        errors.push(`Shell wrapper "${exeBase}" requires an explicit absolute script path (e.g. -File <abs-path>).`);
      } else if (TRAVERSAL_RE.test(scriptPath)) {
        errors.push('Shell wrapper script path must not contain path traversal (..).');
      } else if (containsPolicySecret(scriptPath, home) || checkRead(scriptPath, home).level === BLOCK) {
        errors.push('Shell wrapper script path points to a protected or secret location.');
      } else if (/(^|\/)Jarvis\/(Skills|Data)(\/|$)/i.test(slash(scriptPath))) {
        errors.push('Shell wrapper script path cannot live inside Jarvis Data or Skills.');
      }
    }
  }

  // scopeNote
  if (typeof raw.scopeNote !== 'string' || raw.scopeNote.trim().length < 10 || raw.scopeNote.trim().length > 400) {
    errors.push('scopeNote is required and must be 10-400 characters describing the policy boundaries.');
  } else if (CONTROL_RE.test(raw.scopeNote)) {
    errors.push('scopeNote contains disallowed control characters.');
  } else if (containsPolicySecret(raw.scopeNote, home)) {
    errors.push('scopeNote must not contain secrets or secret paths.');
  }

  // notes (optional)
  let notes = '';
  if (raw.notes !== undefined) {
    if (typeof raw.notes !== 'string' || raw.notes.length > 400 || CONTROL_RE.test(raw.notes)) {
      errors.push('notes must be a string of at most 400 characters.');
    } else if (containsPolicySecret(raw.notes, home)) {
      errors.push('notes must not contain secrets.');
    } else {
      notes = raw.notes.trim();
    }
  }

  // testOnly (optional boolean)
  let testOnly = false;
  if (raw.testOnly !== undefined) {
    if (typeof raw.testOnly !== 'boolean') errors.push('testOnly must be a boolean.');
    else testOnly = raw.testOnly;
  }

  // importedFrom (optional string or null)
  let importedFrom = null;
  if (raw.importedFrom !== undefined && raw.importedFrom !== null) {
    if (typeof raw.importedFrom !== 'string' || raw.importedFrom.length > 500 || MULTILINE_CONTROL_RE.test(raw.importedFrom)) {
      errors.push('importedFrom must be a single-line string path or null.');
    } else if (TRAVERSAL_RE.test(raw.importedFrom)) {
      errors.push('importedFrom must not contain path traversal.');
    } else if (containsPolicySecret(raw.importedFrom, home)) {
      errors.push('importedFrom must not reference secrets.');
    } else {
      importedFrom = raw.importedFrom.trim() || null;
    }
  }

  if (errors.length) return { ok: false, errors };

  const policy = {
    id: raw.id.trim(),
    displayName: raw.displayName.trim(),
    executable: exeTrim,
    model,
    fallbackModel,
    effort,
    permissionProfile: raw.permissionProfile,
    promptTransport: raw.promptTransport,
    versionMeasured,
    prefixArgs,
    fixedArgs,
    scopeNote: raw.scopeNote.trim().replace(/\s+/g, ' '),
    notes,
    testOnly,
    importedFrom,
  };
  return { ok: true, policy, highAutomation: isHighAutomationPolicy(policy) };
}

/**
 * Validates a persisted policy entry from disk, including approval metadata, timestamps, and tamper-evident digest.
 */
export function validateStoredPolicy(raw, { home = os.homedir(), agentOpsRoot = null } = {}) {
  const base = validatePolicyInput(raw, { home, checkExecutableExists: false, allowExtraStoredFields: true, agentOpsRoot });
  if (!base.ok) return base;
  const errors = [];

  if (typeof raw.createdAt !== 'string' || Number.isNaN(Date.parse(raw.createdAt))) {
    errors.push('createdAt must be a valid ISO timestamp.');
  }
  if (typeof raw.updatedAt !== 'string' || Number.isNaN(Date.parse(raw.updatedAt))) {
    errors.push('updatedAt must be a valid ISO timestamp.');
  }
  const ap = raw.approval;
  if (!isPlainObject(ap)) {
    errors.push('approval metadata is required on stored policies.');
  } else {
    if (ap.method !== 'trusted_operator_ui') errors.push('approval.method must be "trusted_operator_ui".');
    if (typeof ap.approvedBy !== 'string' || !ap.approvedBy.trim()) errors.push('approval.approvedBy is required.');
    if (typeof ap.approvedAt !== 'string' || Number.isNaN(Date.parse(ap.approvedAt))) errors.push('approval.approvedAt must be a valid ISO timestamp.');
    if (typeof ap.requestId !== 'string' || !/^ap_[a-f0-9]{12}$/.test(ap.requestId)) errors.push('approval.requestId is invalid.');
    if (typeof ap.highAutomation !== 'boolean') errors.push('approval.highAutomation must be a boolean.');
    const expectedDigest = computePolicyDigest(base.policy);
    if (ap.policyDigest !== expectedDigest) {
      errors.push('approval.policyDigest does not match policy configuration (possible tampering; re-approval required).');
    }
  }

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    highAutomation: base.highAutomation,
    policy: {
      ...base.policy,
      approval: {
        approvedBy: raw.approval.approvedBy.trim(),
        approvedAt: raw.approval.approvedAt,
        method: 'trusted_operator_ui',
        requestId: raw.approval.requestId,
        policyDigest: raw.approval.policyDigest,
        highAutomation: base.highAutomation,
        source: typeof raw.approval.source === 'string' ? raw.approval.source : 'agent_policy_tool',
      },
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
    },
  };
}

/**
 * Parses an external AgentOps registry JSON object (e.g. ~/agentops/policies.json).
 * NEVER treats the external file's approval block as Jarvis operator approval: every candidate still
 * requires Jarvis's own strict validation and trusted operator approval before being persisted.
 */
export function parseAgentOpsRegistry(raw, { sourcePath = null, home = os.homedir(), agentOpsRoot = null } = {}) {
  if (!isPlainObject(raw)) return { ok: false, error: 'AgentOps registry must be a JSON object.' };
  if (raw.schemaVersion !== 1) return { ok: false, error: `Unsupported AgentOps schemaVersion: ${String(raw.schemaVersion)}.` };
  if (!isPlainObject(raw.agents)) return { ok: false, error: 'AgentOps registry is missing an "agents" object.' };
  const registryScope = typeof raw.approval?.scope === 'string' && raw.approval.scope.trim().length >= 10
    ? raw.approval.scope.trim()
    : '';
  if (!registryScope) return { ok: false, error: 'AgentOps registry is missing approval.scope (scopeNote).' };

  const candidates = [];
  const invalid = [];
  for (const [id, spec] of Object.entries(raw.agents)) {
    if (!isPlainObject(spec)) {
      invalid.push({ id, errors: ['Agent entry must be a JSON object.'] });
      continue;
    }
    const candidateInput = {
      id,
      displayName: spec.displayName,
      executable: spec.executable,
      model: spec.model ?? null,
      fallbackModel: spec.fallbackModel ?? null,
      effort: spec.effort ?? null,
      permissionProfile: spec.permissionProfile,
      // How the prompt reaches the CLI is part of the entry, never guessed: an entry without it is invalid.
      promptTransport: spec.promptTransport,
      versionMeasured: spec.versionMeasured ?? null,
      prefixArgs: spec.prefixArgs ?? [],
      fixedArgs: spec.fixedArgs,
      scopeNote: typeof spec.scopeNote === 'string' && spec.scopeNote.trim() ? spec.scopeNote : registryScope,
      notes: typeof spec.notes === 'string' ? spec.notes : '',
      testOnly: spec.testOnly ?? false,
      importedFrom: sourcePath ? String(sourcePath) : null,
    };
    const v = validatePolicyInput(candidateInput, { home, checkExecutableExists: false, agentOpsRoot });
    if (v.ok) candidates.push({ ...v.policy, highAutomation: v.highAutomation });
    else invalid.push({ id, errors: v.errors });
  }
  return { ok: true, registryScope, candidates, invalid };
}

/**
 * The argument array a policy launch amounts to, for previews and tests (never shell-concatenated). The launch
 * itself is built by the embedded AgentOps controller from the same policy data (agentops.mjs).
 * Placeholders are replaced according to the policy's promptTransport and nothing is ever appended: a policy that
 * names no place for the prompt (stdin) gets none in its arguments.
 */
export function buildPolicyArgv(policy, prompt, { promptFile = '<prompt file>', agentOpsRoot = null } = {}) {
  const p = String(prompt ?? '');
  const prefix = Array.isArray(policy.prefixArgs) ? policy.prefixArgs.map(String) : [];
  const fixed = Array.isArray(policy.fixedArgs) ? policy.fixedArgs.map(String) : [];
  const transport = TRANSPORT_SET.has(policy.promptTransport)
    ? policy.promptTransport
    : fixed.some((a) => a.includes(PROMPT_FILE_PLACEHOLDER)) ? 'prompt-file'
      : fixed.some((a) => a.includes(PROMPT_PLACEHOLDER)) ? 'single-argument' : 'stdin';
  const root = (arg) => resolveAgentOpsRootToken(arg, agentOpsRoot).value;
  const expanded = fixed.map((arg) => {
    if (transport === 'single-argument' && arg.includes(PROMPT_PLACEHOLDER)) return arg.split(PROMPT_PLACEHOLDER).join(p);
    if (transport === 'prompt-file' && arg.includes(PROMPT_FILE_PLACEHOLDER)) return arg.split(PROMPT_FILE_PLACEHOLDER).join(String(promptFile));
    return root(arg);
  });
  return [...prefix.map(root), ...expanded];
}

/**
 * Evaluates all non-overridable safety boundaries before executing an approved policy launch.
 * Returns `{ level: 'safe' | 'confirm_required' | 'block', reason, resolvedCwd?, resolvedExecutable?, argv? }`.
 */
export function checkPolicyLaunch({
  policy,
  cwd,
  prompt,
  home = os.homedir(),
  readOnly = [],
  resolveExecutable = resolvePolicyExecutable,
  requireConfirm = false,
  agentOpsRoot = null,
} = {}) {
  const stored = validateStoredPolicy(policy, { home, agentOpsRoot });
  if (!stored.ok) {
    return { level: BLOCK, reason: `Policy failed validation or integrity check: ${stored.errors.join(' ')}` };
  }
  const pol = stored.policy;

  if (typeof cwd !== 'string' || !cwd.trim()) {
    return { level: BLOCK, reason: 'A local project folder (cwd) is required for a policy launch.' };
  }
  const folder = checkProjectFolder(cwd, home, { readOnly, selfEdit: false });
  if (folder.level === BLOCK) {
    return { level: BLOCK, reason: folder.reason };
  }

  if (typeof prompt !== 'string' || !prompt.trim()) {
    return { level: BLOCK, reason: 'A non-empty prompt is required for a policy launch.' };
  }
  if (prompt.length > MAX_PROMPT_CHARS) {
    return { level: BLOCK, reason: `Prompt is too long (${prompt.length} chars; max ${MAX_PROMPT_CHARS}).` };
  }
  if (prompt.includes('\0')) {
    return { level: BLOCK, reason: 'Prompt contains invalid NUL bytes.' };
  }

  const roHit = namedReadOnly(prompt, home, readOnly);
  if (roHit) {
    return { level: BLOCK, reason: `The prompt names a protected read-only folder. ${roHit.why ?? READ_ONLY_REASON}` };
  }
  if (containsPolicySecret(prompt, home)) {
    return { level: BLOCK, reason: 'The prompt references passwords, keys, or protected secret files, which local automation policy never overrides.' };
  }
  const never = codingNever(prompt);
  if (never) {
    return { level: BLOCK, reason: never };
  }
  if (PROMPT_HARD_DESTRUCTIVE.some((re) => re.test(prompt))) {
    return { level: BLOCK, reason: 'The prompt requests a hard-blocked destructive system command, which local automation policy never overrides.' };
  }

  const resolvedExe = resolveExecutable(pol.executable);
  if (!resolvedExe) {
    return { level: BLOCK, reason: `Policy executable not found: ${pol.executable}` };
  }
  const exeBase = exeBaseName(pol.executable);
  if (SHELLS.has(exeBase)) {
    const { scriptPath } = extractShellScript(exeBase, [...pol.prefixArgs, ...pol.fixedArgs].map((a) => resolveAgentOpsRootToken(a, agentOpsRoot).value));
    if (!scriptPath) return { level: BLOCK, reason: `Shell wrapper policy "${pol.id}" is missing its script path.` };
    try {
      if (!fs.statSync(scriptPath).isFile()) return { level: BLOCK, reason: `Policy wrapper script not found: ${scriptPath}` };
    } catch {
      return { level: BLOCK, reason: `Policy wrapper script not found: ${scriptPath}` };
    }
  }

  const argv = buildPolicyArgv(pol, prompt, { agentOpsRoot });

  if (requireConfirm) {
    return { level: 'confirm_required', reason: 'Explicit confirmation was requested for this launch.', resolvedCwd: folder.path, resolvedExecutable: resolvedExe, argv };
  }
  if (PROMPT_REMOTE_OR_VM.some((re) => re.test(prompt))) {
    return {
      level: 'confirm_required',
      reason: 'This launch mentions remote host, VM, or production deployment access. Local CLI automation policy does not cover remote/VM operations.',
      resolvedCwd: folder.path,
      resolvedExecutable: resolvedExe,
      argv,
    };
  }
  if (PROMPT_DESTRUCTIVE_INFRA.some((re) => re.test(prompt))) {
    return {
      level: 'confirm_required',
      reason: 'This launch mentions a destructive git/infrastructure/database operation (force-push, destroy, delete, drop). Local CLI automation policy does not override destructive protections.',
      resolvedCwd: folder.path,
      resolvedExecutable: resolvedExe,
      argv,
    };
  }

  return { level: SAFE, reason: '', resolvedCwd: folder.path, resolvedExecutable: resolvedExe, argv };
}

/** Human-readable approval prompt shown to the operator via trusted UI (`trustedOnly: true`). */
export function formatPolicyApprovalPrompt(req) {
  if (req.kind === 'delete') {
    return [
      'DELETE AGENT AUTOMATION POLICY',
      `Policy ID: ${req.policyId} (${req.displayName})`,
      `Executable: ${req.executable}`,
      `Reason: ${req.reason}`,
    ].join('\n');
  }
  const p = req.policy;
  const head = req.highAutomation
    ? 'HIGH-AUTOMATION AGENT POLICY APPROVAL'
    : 'AGENT AUTOMATION POLICY APPROVAL';
  const op = req.source === 'agentops_import'
    ? `Import & ${req.replacing ? 'replace' : 'create'} from ${req.importedFrom || 'external registry'}`
    : (req.replacing ? 'Replace existing policy' : 'Create new policy');
  const argsPreview = [...p.prefixArgs, ...p.fixedArgs].join(' ');
  const clippedArgs = argsPreview.length > 220 ? `${argsPreview.slice(0, 219)}…` : argsPreview;
  return [
    head,
    `Action: ${op}`,
    `Policy: ${p.id} — ${p.displayName}`,
    `Executable: ${p.executable}`,
    `Model/Effort: ${p.model ?? '(default)'}${p.fallbackModel ? ` (fallback: ${p.fallbackModel})` : ''} / ${p.effort ?? '(default)'}`,
    `Profile: ${p.permissionProfile}${req.highAutomation ? ' [HIGH-AUTOMATION]' : ''}`,
    `Prompt delivery: ${p.promptTransport}`,
    `Args: ${clippedArgs}`,
    `Scope: ${p.scopeNote}`,
    `Reason: ${req.reason}`,
    'Boundaries: Never overrides project gates, sacred paths, remote/VM approval, destructive-command or secrets protections.',
  ].join('\n');
}

/** UI choices + trusted value mapping for policy approval prompts. */
export function policyApprovalChoices(req) {
  if (req.kind === 'delete') {
    return { choices: ['Delete policy', 'Cancel'], choiceValues: ['approve', 'deny'] };
  }
  return {
    choices: [req.highAutomation ? 'Approve high-automation policy' : 'Approve policy', 'Deny'],
    choiceValues: ['approve', 'deny'],
  };
}

function canonicalRealPath(absPath, depth = 0) {
  if (depth > 8) return nodePath.resolve(absPath);
  let cur = nodePath.resolve(absPath);
  const tail = [];
  for (let i = 0; i < 64; i++) {
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        const target = fs.readlinkSync(cur);
        const next = isAbsPath(target) ? target : nodePath.join(nodePath.dirname(cur), target);
        return canonicalRealPath(tail.length ? nodePath.join(next, ...tail) : next, depth + 1);
      }
      const real = fs.realpathSync.native(cur);
      return tail.length ? nodePath.join(real, ...tail) : real;
    } catch {
      const up = nodePath.dirname(cur);
      if (up === cur) return nodePath.resolve(absPath);
      tail.unshift(nodePath.basename(cur));
      cur = up;
    }
  }
  return nodePath.resolve(absPath);
}

/** Asserts that `filePath` stays strictly inside `rootDir` (blocks traversal, symlink escape, and Skills writes). */
export function assertSanctionedDataPath(filePath, rootDir, label = 'policy store') {
  const rawFile = String(filePath ?? '').trim();
  const rawRoot = String(rootDir ?? '').trim();
  if (!rawFile || !rawRoot) throw new Error(`${label} requires a sanctioned data directory.`);
  if (rawFile.includes('\0') || rawRoot.includes('\0')) throw new Error(`${label} path contains NUL bytes.`);
  if (TRAVERSAL_RE.test(rawFile)) throw new Error(`${label} path must not contain traversal segments (..).`);

  const absRoot = nodePath.resolve(rawRoot);
  const absFile = nodePath.resolve(rawFile);
  if (/(^|\/)Jarvis\/Skills(\/|$)/i.test(slash(absFile))) {
    throw new Error(`${label} must never be stored in Jarvis/Skills.`);
  }
  const fRoot = foldPath(absRoot);
  const fFile = foldPath(absFile);
  if (fFile === fRoot || !fFile.startsWith(fRoot + '/')) {
    throw new Error(`${label} path (${absFile}) must stay inside the sanctioned data directory (${absRoot}).`);
  }

  // Symlink check: resolve realpath of nearest existing ancestor for BOTH root and target (handles macOS /var -> /private/var).
  const fRealRoot = foldPath(canonicalRealPath(absRoot));
  const fRealFile = foldPath(canonicalRealPath(absFile));
  if (fRealFile === fRealRoot || !fRealFile.startsWith(fRealRoot + '/')) {
    throw new Error(`${label} realpath escapes the sanctioned data directory.`);
  }
  return absFile;
}

/** Creates the machine-local structured agent-automation policy store, trusted approval gate, and audit logger. */
export function createAgentPolicyStore({
  dataDir,
  storeFile = null,
  auditFile = null,
  home = os.homedir(),
  operatorName = os.userInfo().username || 'operator',
  now = () => Date.now(),
  requestTtlMs = POLICY_REQUEST_TTL_MS,
  resolveExecutable = resolvePolicyExecutable,
  onChange = () => {},
  agentOpsRoot = null,
} = {}) {
  if (!dataDir || typeof dataDir !== 'string') {
    throw new Error('createAgentPolicyStore requires a sanctioned dataDir.');
  }
  const sanctionedRoot = nodePath.resolve(dataDir);
  const resolvedStore = assertSanctionedDataPath(storeFile ?? nodePath.join(sanctionedRoot, POLICY_FILENAME), sanctionedRoot, 'policy store');
  const resolvedAudit = assertSanctionedDataPath(auditFile ?? nodePath.join(sanctionedRoot, 'logs', POLICY_AUDIT_FILENAME), sanctionedRoot, 'policy audit log');

  const pending = new Map(); // requestId -> pending save/delete request

  function writeAudit(event, data = {}) {
    assertSanctionedDataPath(resolvedAudit, sanctionedRoot, 'policy audit log');
    const cleanData = {};
    for (const [k, v] of Object.entries(data)) {
      if (typeof v === 'string') cleanData[k] = scrubAuditText(v, 300);
      else if (Array.isArray(v)) cleanData[k] = v.map((x) => (typeof x === 'string' ? scrubAuditText(x, 200) : x));
      else cleanData[k] = v;
    }
    const rec = {
      ts: new Date(now()).toISOString(),
      event,
      ...cleanData,
    };
    try {
      fs.mkdirSync(nodePath.dirname(resolvedAudit), { recursive: true, mode: 0o700 });
      fs.appendFileSync(resolvedAudit, JSON.stringify(rec) + '\n', { mode: 0o600 });
    } catch { /* audit failure never crashes sidecar */ }
  }

  function readStoreRaw() {
    assertSanctionedDataPath(resolvedStore, sanctionedRoot, 'policy store');
    if (!fs.existsSync(resolvedStore)) {
      return { schemaVersion: POLICY_SCHEMA_VERSION, updatedAt: null, policies: {} };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(resolvedStore, 'utf8'));
      if (isPlainObject(parsed) && parsed.schemaVersion === POLICY_SCHEMA_VERSION && isPlainObject(parsed.policies)) {
        return parsed;
      }
      writeAudit('store_corrupt', { reason: 'Unexpected store shape or schemaVersion.' });
      return { schemaVersion: POLICY_SCHEMA_VERSION, updatedAt: null, policies: {} };
    } catch (e) {
      writeAudit('store_corrupt', { reason: String(e?.message ?? e) });
      return { schemaVersion: POLICY_SCHEMA_VERSION, updatedAt: null, policies: {} };
    }
  }

  function writeStoreAtomic(doc) {
    assertSanctionedDataPath(resolvedStore, sanctionedRoot, 'policy store');
    fs.mkdirSync(nodePath.dirname(resolvedStore), { recursive: true, mode: 0o700 });
    const tmp = `${resolvedStore}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    const payload = JSON.stringify(doc, null, 2) + '\n';
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, payload, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (fs.existsSync(resolvedStore)) {
      try { fs.copyFileSync(resolvedStore, `${resolvedStore}.bak`); } catch {}
    }
    fs.renameSync(tmp, resolvedStore);
  }

  function pruneExpired() {
    const t = now();
    let changed = false;
    for (const [id, req] of pending) {
      if (t > req.expiresAt) {
        pending.delete(id);
        writeAudit('approval_expired', { requestId: id, kind: req.kind, policyId: req.policyId });
        changed = true;
      }
    }
    if (changed) onChange();
  }

  /** Lists validated policies in the machine-local store (invalid/tampered entries are quarantined and never returned by default). */
  function listPolicies({ includeInvalid = false } = {}) {
    const raw = readStoreRaw();
    const valid = [];
    const invalid = [];
    for (const [id, entry] of Object.entries(raw.policies)) {
      const v = validateStoredPolicy(entry, { home, agentOpsRoot });
      if (v.ok && v.policy.id === id) {
        valid.push(v.policy);
      } else {
        const errs = v.ok ? [`Key "${id}" does not match policy.id "${v.policy.id}".`] : v.errors;
        invalid.push({ id, errors: errs });
        writeAudit('policy_integrity_failed', { policyId: id, errors: errs });
      }
    }
    valid.sort((a, b) => a.id.localeCompare(b.id));
    return includeInvalid ? { policies: valid, invalid } : valid;
  }

  /** Reads one validated, digest-verified policy by id, or null if absent or invalid. */
  function getPolicy(id) {
    const key = String(id ?? '').trim();
    if (!POLICY_ID_RE.test(key)) return null;
    const raw = readStoreRaw();
    const entry = raw.policies[key];
    if (!entry) return null;
    const v = validateStoredPolicy(entry, { home, agentOpsRoot });
    if (!v.ok || v.policy.id !== key) {
      const errs = v.ok ? [`Key "${key}" does not match policy.id "${v.policy.id}".`] : v.errors;
      writeAudit('policy_integrity_failed', { policyId: key, errors: errs });
      return null;
    }
    return v.policy;
  }

  /** Prepares a strictly validated save/replace request for trusted operator approval. Does NOT write anything yet. */
  function prepareSave({ policy, reason = '', source = 'agent_policy_tool', importedFrom = null, checkExecutableExists = false } = {}) {
    pruneExpired();
    const candidate = isPlainObject(policy) && importedFrom && !policy.importedFrom
      ? { ...policy, importedFrom }
      : policy;
    const v = validatePolicyInput(candidate, { home, checkExecutableExists, resolveExecutable, agentOpsRoot });
    if (!v.ok) {
      writeAudit('policy_validation_failed', {
        policyId: typeof policy?.id === 'string' ? policy.id : '(invalid)',
        source,
        errors: v.errors,
      });
      return { ok: false, errors: v.errors, error: v.errors.join(' ') };
    }

    const existingStore = readStoreRaw();
    const replacing = Object.prototype.hasOwnProperty.call(existingStore.policies, v.policy.id);
    if (!replacing && Object.keys(existingStore.policies).length >= MAX_POLICIES) {
      const msg = `There are already ${MAX_POLICIES} agent policies (maximum). Delete one first.`;
      return { ok: false, errors: [msg], error: msg };
    }

    const digest = computePolicyDigest(v.policy);
    const t = now();
    const id = `ap_${crypto.randomBytes(6).toString('hex')}`;
    const cleanReason = scrubAuditText(reason || (replacing ? `Update policy "${v.policy.id}"` : `Create policy "${v.policy.id}"`), 240);
    const req = {
      id,
      kind: 'save',
      policyId: v.policy.id,
      policy: v.policy,
      policyDigest: digest,
      highAutomation: v.highAutomation,
      replacing,
      reason: cleanReason,
      source: String(source || 'agent_policy_tool'),
      importedFrom: v.policy.importedFrom,
      createdAt: t,
      expiresAt: t + requestTtlMs,
    };
    pending.set(id, req);
    writeAudit(source === 'agentops_import' ? 'import_requested' : 'save_requested', {
      requestId: id,
      policyId: v.policy.id,
      displayName: v.policy.displayName,
      executable: v.policy.executable,
      permissionProfile: v.policy.permissionProfile,
      highAutomation: v.highAutomation,
      replacing,
      policyDigest: digest,
      source: req.source,
      importedFrom: req.importedFrom,
      reason: cleanReason,
    });
    onChange();
    return { ok: true, request: req };
  }

  /** Prepares a delete request for trusted operator approval. Does NOT delete anything yet. */
  function prepareDelete({ id, reason = '', source = 'agent_policy_tool' } = {}) {
    pruneExpired();
    const key = String(id ?? '').trim();
    if (!POLICY_ID_RE.test(key)) return { ok: false, error: 'Invalid policy id.' };
    const raw = readStoreRaw();
    const entry = raw.policies[key];
    if (!entry) return { ok: false, error: `No agent policy found with id "${key}".` };

    const t = now();
    const reqId = `ap_${crypto.randomBytes(6).toString('hex')}`;
    const cleanReason = scrubAuditText(reason || `Delete policy "${key}"`, 240);
    const req = {
      id: reqId,
      kind: 'delete',
      policyId: key,
      displayName: typeof entry.displayName === 'string' ? entry.displayName : key,
      executable: typeof entry.executable === 'string' ? entry.executable : '(unknown)',
      highAutomation: isHighAutomationPolicy(entry),
      reason: cleanReason,
      source: String(source || 'agent_policy_tool'),
      createdAt: t,
      expiresAt: t + requestTtlMs,
    };
    pending.set(reqId, req);
    writeAudit('delete_requested', {
      requestId: reqId,
      policyId: key,
      source: req.source,
      reason: cleanReason,
    });
    onChange();
    return { ok: true, request: req };
  }

  /** Reads and parses an external AgentOps registry JSON safely without trusting or persisting any entry. */
  function inspectAgentOpsRegistry(filePath) {
    const p = String(filePath ?? '').trim();
    if (!p) return { ok: false, error: 'source_path is required.' };
    if (TRAVERSAL_RE.test(p)) return { ok: false, error: 'source_path must not contain path traversal (..).' };
    const readVerdict = checkRead(p, home);
    if (readVerdict.level === BLOCK) return { ok: false, error: readVerdict.reason };
    let st;
    try { st = fs.statSync(readVerdict.path); } catch { return { ok: false, error: `Registry file not found: ${p}` }; }
    if (!st.isFile()) return { ok: false, error: `Registry path is not a file: ${p}` };
    if (st.size > MAX_AGENTOPS_BYTES) return { ok: false, error: `Registry file exceeds ${MAX_AGENTOPS_BYTES} bytes.` };
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(readVerdict.path, 'utf8')); } catch (e) {
      return { ok: false, error: `Failed to parse registry JSON: ${e.message}` };
    }
    const res = parseAgentOpsRegistry(parsed, { sourcePath: readVerdict.path, home, agentOpsRoot });
    if (!res.ok) return res;
    return { ok: true, sourcePath: readVerdict.path, ...res };
  }

  /**
   * Loads one candidate from an external AgentOps registry, validates it strictly, and stages it for
   * Jarvis's trusted operator approval gate (external file approval metadata is NEVER treated as trusted).
   */
  function prepareImportFromAgentOps({ filePath, agentId, reason = '', checkExecutableExists = false } = {}) {
    const inspected = inspectAgentOpsRegistry(filePath);
    if (!inspected.ok) {
      writeAudit('import_rejected', { filePath: String(filePath ?? ''), agentId: String(agentId ?? ''), error: inspected.error });
      return { ok: false, error: inspected.error };
    }
    const key = String(agentId ?? '').trim();
    const bad = inspected.invalid.find((x) => x.id === key);
    if (bad) {
      const msg = `AgentOps entry "${key}" failed validation: ${bad.errors.join(' ')}`;
      writeAudit('import_rejected', { filePath: inspected.sourcePath, agentId: key, errors: bad.errors });
      return { ok: false, error: msg, errors: bad.errors };
    }
    const cand = inspected.candidates.find((x) => x.id === key);
    if (!cand) {
      const available = inspected.candidates.map((c) => c.id).join(', ') || '(none)';
      return { ok: false, error: `No valid agent "${key}" in ${inspected.sourcePath}. Available: ${available}.` };
    }
    const { highAutomation: _ignored, ...policyInput } = cand;
    return prepareSave({
      policy: policyInput,
      reason: reason || `Import "${key}" from ${nodePath.basename(inspected.sourcePath)}`,
      source: 'agentops_import',
      importedFrom: inspected.sourcePath,
      checkExecutableExists,
    });
  }

  /**
   * Resolves a pending save/delete/import request. MUST carry `trusted: true` from trusted operator UI input.
   * Untrusted/synthetic decisions are always rejected and audit-logged.
   */
  function resolveApproval({ id, decision, trusted = false } = {}) {
    pruneExpired();
    const req = pending.get(id);
    if (!req) {
      writeAudit('approval_missing_or_expired', { requestId: String(id ?? ''), decision: String(decision ?? ''), trusted: !!trusted });
      return { ok: false, error: 'Policy approval request not found or expired.' };
    }
    if (trusted !== true) {
      writeAudit('approval_rejected_untrusted', { requestId: id, kind: req.kind, policyId: req.policyId, decision: String(decision ?? ''), trusted: false });
      return { ok: false, error: 'Policy approval rejected: requires trusted human operator input.' };
    }
    const t = now();
    if (t > req.expiresAt) {
      pending.delete(id);
      writeAudit('approval_expired', { requestId: id, kind: req.kind, policyId: req.policyId });
      onChange();
      return { ok: false, error: 'Policy approval request expired before decision.' };
    }

    pending.delete(id);
    const d = String(decision ?? '').trim().toLowerCase();
    if (d !== 'approve') {
      writeAudit('approval_denied', { requestId: id, kind: req.kind, policyId: req.policyId, trusted: true });
      onChange();
      return { ok: true, approved: false, decision: 'deny' };
    }

    const isoNow = new Date(t).toISOString();
    const doc = readStoreRaw();

    if (req.kind === 'delete') {
      const removed = doc.policies[req.policyId] ?? null;
      delete doc.policies[req.policyId];
      doc.updatedAt = isoNow;
      writeStoreAtomic(doc);
      writeAudit('policy_deleted', {
        requestId: id,
        policyId: req.policyId,
        approvedBy: operatorName,
        source: req.source,
        reason: req.reason,
        trusted: true,
      });
      onChange();
      return { ok: true, approved: true, decision: 'approve', deleted: removed ? req.policyId : null };
    }

    const prev = doc.policies[req.policyId];
    const createdAt = typeof prev?.createdAt === 'string' && !Number.isNaN(Date.parse(prev.createdAt)) ? prev.createdAt : isoNow;
    const saved = {
      ...req.policy,
      approval: {
        approvedBy: operatorName,
        approvedAt: isoNow,
        method: 'trusted_operator_ui',
        requestId: id,
        policyDigest: req.policyDigest,
        highAutomation: req.highAutomation,
        source: req.source,
      },
      createdAt,
      updatedAt: isoNow,
    };
    doc.schemaVersion = POLICY_SCHEMA_VERSION;
    doc.updatedAt = isoNow;
    doc.policies[saved.id] = saved;
    writeStoreAtomic(doc);

    writeAudit(req.replacing ? 'policy_updated' : 'policy_created', {
      requestId: id,
      policyId: saved.id,
      displayName: saved.displayName,
      executable: saved.executable,
      model: saved.model,
      effort: saved.effort,
      permissionProfile: saved.permissionProfile,
      highAutomation: req.highAutomation,
      policyDigest: req.policyDigest,
      approvedBy: operatorName,
      source: req.source,
      importedFrom: saved.importedFrom,
      reason: req.reason,
      trusted: true,
    });
    onChange();
    return { ok: true, approved: true, decision: 'approve', policy: saved, created: !req.replacing };
  }

  function cancelApproval(id, why = 'cancelled') {
    const req = pending.get(id);
    if (!req) return false;
    pending.delete(id);
    writeAudit('approval_cancelled', { requestId: id, kind: req.kind, policyId: req.policyId, why });
    onChange();
    return true;
  }

  /**
   * Authorizes a launch using an already-approved policy and emits audit records.
   * Routine local launches authorize without re-prompting; boundary crossings require fresh trusted confirmation.
   */
  function authorizeLaunch({
    id,
    cwd,
    prompt,
    readOnly = [],
    actor = 'chat',
    dryRun = false,
    requireConfirm = false,
    confirmed = false,
    confirmedTrusted = false,
  } = {}) {
    const key = String(id ?? '').trim();
    const promptHash = crypto.createHash('sha256').update(String(prompt ?? '')).digest('hex').slice(0, 12);
    const promptLen = String(prompt ?? '').length;

    const raw = readStoreRaw();
    const entry = raw.policies[key];
    if (!entry) {
      const reason = `No approved agent policy found with id "${key}".`;
      writeAudit('use_blocked', { policyId: key, actor, cwd: String(cwd ?? ''), dryRun: !!dryRun, promptLength: promptLen, promptSha256: promptHash, reason });
      return { ok: false, blocked: true, reason };
    }

    const v = checkPolicyLaunch({ policy: entry, cwd, prompt, home, readOnly, resolveExecutable, requireConfirm, agentOpsRoot });
    if (v.level === BLOCK) {
      writeAudit('use_blocked', {
        policyId: key,
        actor,
        cwd: String(cwd ?? ''),
        dryRun: !!dryRun,
        promptLength: promptLen,
        promptSha256: promptHash,
        reason: v.reason,
      });
      return { ok: false, blocked: true, reason: v.reason };
    }

    if (v.level === 'confirm_required') {
      if (confirmed === false && confirmedTrusted === 'denied') {
        writeAudit('use_confirm_denied', {
          policyId: key,
          actor,
          cwd: v.resolvedCwd,
          dryRun: !!dryRun,
          promptLength: promptLen,
          promptSha256: promptHash,
          reason: v.reason,
        });
        return { ok: false, denied: true, reason: 'Operator denied boundary-crossing policy launch.' };
      }
      if (!confirmed || confirmedTrusted !== true) {
        writeAudit(confirmed && !confirmedTrusted ? 'use_confirm_untrusted' : 'use_confirm_required', {
          policyId: key,
          actor,
          cwd: v.resolvedCwd,
          dryRun: !!dryRun,
          promptLength: promptLen,
          promptSha256: promptHash,
          reason: v.reason,
        });
        return {
          ok: false,
          confirmRequired: true,
          reason: confirmed && !confirmedTrusted
            ? 'Launch confirmation rejected: requires trusted human operator input.'
            : v.reason,
          resolvedCwd: v.resolvedCwd,
          resolvedExecutable: v.resolvedExecutable,
        };
      }
      writeAudit('use_confirm_approved', {
        policyId: key,
        actor,
        cwd: v.resolvedCwd,
        dryRun: !!dryRun,
        promptLength: promptLen,
        promptSha256: promptHash,
        reason: v.reason,
        trusted: true,
      });
    }

    const validated = validateStoredPolicy(entry, { home, agentOpsRoot }).policy;
    const launchId = `pl_${crypto.randomBytes(6).toString('hex')}`;
    writeAudit('use_authorized', {
      launchId,
      policyId: validated.id,
      policyDigest: validated.approval.policyDigest,
      approvalRequestId: validated.approval.requestId,
      executable: validated.executable,
      resolvedExecutable: v.resolvedExecutable,
      permissionProfile: validated.permissionProfile,
      highAutomation: validated.approval.highAutomation,
      cwd: v.resolvedCwd,
      actor,
      dryRun: !!dryRun,
      promptLength: promptLen,
      promptSha256: promptHash,
    });
    return {
      ok: true,
      launchId,
      policy: validated,
      resolvedCwd: v.resolvedCwd,
      resolvedExecutable: v.resolvedExecutable,
      argv: v.argv,
      promptTransport: validated.promptTransport,
    };
  }

  /** Records completion/failure telemetry for a previously authorized policy launch. */
  function recordLaunchResult({ launchId, id, actor = 'chat', ok = false, exitCode = null, signal = null, durationMs = 0, dryRun = false, error = null } = {}) {
    writeAudit(ok ? 'use_completed' : 'use_failed', {
      launchId: String(launchId ?? ''),
      policyId: String(id ?? ''),
      actor,
      dryRun: !!dryRun,
      ok: !!ok,
      exitCode,
      signal,
      durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
      ...(error ? { error: String(error) } : {}),
    });
  }

  /** Records that an authorized launch was handed to the embedded AgentOps controller and which run it became. */
  function recordLaunchStarted({ launchId, id, actor = 'chat', runId = '', runDir = '', promptTransport = null } = {}) {
    writeAudit('use_launched', {
      launchId: String(launchId ?? ''),
      policyId: String(id ?? ''),
      actor,
      runId: String(runId ?? ''),
      runDir: String(runDir ?? ''),
      promptTransport,
    });
  }

  /** Records an action taken on an AgentOps run through Jarvis (stop requests and their outcome). */
  function recordRunAction({ action, runId, actor = 'chat', ok = false, detail = null } = {}) {
    writeAudit(`run_${String(action ?? 'action').replace(/[^a-z_]/gi, '').slice(0, 24)}`, {
      runId: String(runId ?? ''),
      actor,
      ok: !!ok,
      ...(detail ? { detail: String(detail) } : {}),
    });
  }

  /** Compact non-secret summary for live prompt context. */
  function promptSummary() {
    const list = listPolicies();
    if (!list.length) return '';
    return list.map((p) => `- ${p.id} (${p.displayName}, profile=${p.permissionProfile}${p.model ? `, model=${p.model}` : ''}${p.effort ? `, effort=${p.effort}` : ''})`).join('\n');
  }

  return {
    dataDir: sanctionedRoot,
    agentOpsRoot,
    storeFile: resolvedStore,
    auditFile: resolvedAudit,
    listPolicies,
    getPolicy,
    prepareSave,
    prepareDelete,
    inspectAgentOpsRegistry,
    prepareImportFromAgentOps,
    resolveApproval,
    cancelApproval,
    authorizeLaunch,
    recordLaunchResult,
    recordLaunchStarted,
    recordRunAction,
    promptSummary,
    hasPending: () => { pruneExpired(); return pending.size > 0; },
    pendingCount: () => { pruneExpired(); return pending.size; },
  };
}

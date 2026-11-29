// Jarvis's hard blocks inside a Claude Code run (the claude_code agent type). Claude Code's own permission rules decide
// what it may do, and the user said yes to the run; these few stay refused at every access level: reading secrets,
// writing into Jarvis's own folders (and the second brain's evidence), and what classifyCommand never runs (the
// coding tools' sign-in, purge and remote-access commands, code naming a locked folder). A PreToolUse hook runs in
// every permission mode, bypassPermissions included.
import fs from 'node:fs';
import path from 'node:path';
import { BLOCK, checkRead, checkWrite, classifyCommand } from './safety.mjs';

const WRITES = { Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' };
const READS = { Read: 'file_path', Grep: 'path', Glob: 'path', LS: 'path', NotebookRead: 'notebook_path' };
const SHELLS = new Set(['Bash', 'PowerShell']);

/** Why this tool call is refused (a short reason for the model), or null to leave it to Claude Code. */
export function guardClaudeTool(name, input, { home, cwd, readOnly = [] }) {
  const at = (p) => (typeof p === 'string' && p ? path.resolve(cwd, p) : null);
  if (WRITES[name]) {
    const p = at(input?.[WRITES[name]]);
    if (!p) return null;
    const v = checkWrite(p, home, { readOnly });
    // checkWrite also refuses whatever is outside the home folder; inside a run only its hard rules apply.
    if (v.level === BLOCK && !/only write files inside your home folder/.test(v.reason)) return v.reason;
    return null;
  }
  if (READS[name]) {
    const p = at(input?.[READS[name]]);
    if (!p) return null;
    const v = checkRead(p, home);
    return v.level === BLOCK && /passwords or keys/.test(v.reason) ? v.reason : null;
  }
  if (SHELLS.has(name)) {
    const cmd = String(input?.command ?? '');
    if (!cmd.trim()) return null;
    const v = classifyCommand(cmd, home, { cwd, readOnly, exists: fs.existsSync });
    return v.level === BLOCK ? v.reason : null;
  }
  return null;
}

/** The SDK's PreToolUse matcher for a run: deny with the reason, else nothing. A guard that throws blocks the call. */
export function preToolUseHook(opts) {
  return [{
    onFailure: 'block',
    hooks: [async (input) => {
      const reason = guardClaudeTool(input?.tool_name, input?.tool_input, opts);
      return reason ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } } : {};
    }],
  }];
}

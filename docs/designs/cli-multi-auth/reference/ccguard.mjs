// Jarvis's hard blocks inside a Claude Code run (the claude_code agent type). Claude Code's own permission rules decide
// what it may do, and the user said yes to the run; these stay refused at every access level: reading secrets, writing
// into Jarvis's own folders (and the second brain's evidence) or Claude Code's own settings, what classifyCommand never
// runs (the coding tools' sign-in, purge and remote-access commands, code naming a locked folder), a Claude Code session
// that would outlive the run, and scheduling work for after it. With Edit files: no commands at all, and writes only
// inside the project folder. A PreToolUse hook runs in every permission mode, bypassPermissions included.
// Review fixes (29 Nov): any tool with a command is checked (Monitor runs one too), not a list of names; \\?\ paths,
// ~ and the hook's own cwd are read right; searches can't sweep the home folder or aim into a secrets folder.
import fs from 'node:fs';
import path from 'node:path';
import { BLOCK, checkRead, checkWrite, classifyCommand } from './safety.mjs';

const WRITES = { Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' };
const READS = { Read: 'file_path', NotebookRead: 'notebook_path' };
const SEARCHES = new Set(['Grep', 'Glob', 'LS']);
// Tools that set work going after this run, beyond the yes the user gave it.
export const LATER_TOOLS = ['CronCreate', 'CronDelete', 'RemoteTrigger', 'ScheduleWakeup'];
const OUTLIVES = /(^|[\s"'`;&|(\\/])claude(\.exe)?["']?(\s+[^;&|\n]*?)?\s+--?(bg|background|cloud|remote-control|teleport)\b/i;

const fold = (p) => (process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p);
const within = (p, dir) => { const a = fold(path.resolve(p)), d = fold(path.resolve(dir)); return a === d || a.startsWith(d.endsWith(path.sep) ? d : d + path.sep); };

/** Why this tool call is refused (a short reason for the model), or null to leave it to Claude Code. */
export function guardClaudeTool(name, input, { home, cwd, readOnly = [], project = cwd, access = 'full' }) {
  const at = (p) => {
    if (typeof p !== 'string' || !p) return null;
    let s = p.replace(/^\\\\[?.]\\/, '').replace(/^\/\/[?.]\//, '');
    if (s === '~' || /^~[\\/]/.test(s)) s = path.join(home, s.slice(1));
    return path.resolve(cwd, s);
  };
  if (LATER_TOOLS.includes(name)) return 'That would set work going after this run, beyond the yes it was started with. Do it now, or say in finish what should happen later.';
  const cmd = typeof input?.command === 'string' ? input.command : null;
  if (cmd !== null) {
    if (access !== 'full') return 'Commands are off for this run (Edit files only). Say so in finish if the task needs them.';
    if (!cmd.trim()) return null;
    if (OUTLIVES.test(cmd)) return 'That starts a Claude Code session that outlives this run, beyond the yes it was started with.';
    const v = classifyCommand(cmd, home, { cwd, readOnly, exists: fs.existsSync });
    return v.level === BLOCK ? v.reason : null;
  }
  if (WRITES[name]) {
    const p = at(input?.[WRITES[name]]);
    if (!p) return null;
    const claudeCfg = path.join(home, '.claude');
    if (within(p, claudeCfg) || fold(p) === fold(path.join(home, '.claude.json'))) return "That's Claude Code's own settings, so a run doesn't change it (hooks there would run commands later).";
    const v = checkWrite(p, home, { readOnly });
    // checkWrite also refuses whatever is outside the home folder; inside a run only its hard rules apply.
    if (v.level === BLOCK && !/only write files inside your home folder/.test(v.reason)) return v.reason;
    if (access !== 'full' && project && !within(p, project)) return `With Edit files, it writes only inside the project folder (${project}).`;
    return null;
  }
  if (READS[name]) {
    const p = at(input?.[READS[name]]);
    if (!p) return null;
    const v = checkRead(p, home);
    return v.level === BLOCK && /passwords or keys/.test(v.reason) ? v.reason : null;
  }
  if (SEARCHES.has(name)) {
    const p = at(input?.path ?? cwd);
    if (!p) return null;
    const whole = checkRead(p, home, { recursive: true });
    if (whole.level === BLOCK) return whole.reason;
    // A pattern aimed into a secrets folder (Glob's pattern, Grep's glob).
    const aim = name === 'Glob' ? input?.pattern : input?.glob;
    if (typeof aim === 'string' && aim) {
      const v = checkRead(path.resolve(p, aim.replace(/[*?[{].*$/, '') || '.'), home);
      if (v.level === BLOCK && /passwords or keys/.test(v.reason)) return v.reason;
      if (/(^|[\\/])\.(ssh|gnupg|aws|azure|gg)([\\/]|$)/i.test(aim)) return `${aim} reaches into a folder with passwords or keys, so it isn't searched.`;
    }
    return null;
  }
  return null;
}

/** The SDK's PreToolUse matcher for a run: deny with the reason, else nothing. A guard that throws blocks the call.
 *  The folder a call runs in comes from the hook's own input when it says one. */
export function preToolUseHook(opts) {
  return [{
    onFailure: 'block',
    hooks: [async (input) => {
      const reason = guardClaudeTool(input?.tool_name, input?.tool_input, { ...opts, cwd: typeof input?.cwd === 'string' && input.cwd ? input.cwd : opts.cwd });
      return reason ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } } : {};
    }],
  }];
}

// Whether a process that is there now is the one on record: its number and when it started.
// The lane registry (lanes.mjs) used to ask only whether a process with a recorded number existed. The system hands
// a dead process's number to a new one, so a lane that had ended was read as alive for as long as anything at all
// carried its old number. A number together with a start time names one process and no other.
//   - It only looks: one fixed command per system (PROCESS_START_COMMAND), run without a shell, with whole numbers
//     as its only changing part; on Linux no command at all (two files under /proc are read).
//   - It never decides by guessing. The same start: the same process. Another start: another process. A process
//     that started after the record naming it was last written: not the one the record names. Anything else,
//     and whenever the system would not say: "unverified", which the registry passes on as it is.
// Measured on Windows only (1 Dec): Claude Code's procStart and this module's answer for the same process were the
// same number, and one question costs about 0.4 s. The Linux and macOS readings are checked against kept samples of
// what those systems print (test/procident.test.mjs), not on such a machine.
import { execFile } from 'node:child_process';
import fs from 'node:fs';

// Two readings of one process's start may differ by this much (a whole second on macOS and Linux).
export const START_SLACK_MS = 2000;
// A process that started more than this after the record naming it was last written is another process. Generous on
// purpose: saying "another process" ends a lane for good, while "unverified" only says what is not known.
export const RECORD_SLACK_MS = 60_000;

const FILETIME_TO_1970_MS = 11_644_473_600_000n;
/** A Windows file time (100 ns since 1601, as Claude Code writes procStart) → ms since 1970, or null when it is not one. */
export function filetimeToMs(ft) {
  if (typeof ft !== 'string' && typeof ft !== 'bigint') return null;
  const s = String(ft).trim();
  if (!/^\d{17,19}$/.test(s)) return null;
  const ms = Number(BigInt(s) / 10_000n - FILETIME_TO_1970_MS);
  return ms > 0 ? ms : null;
}

/**
 * Is the process that has this number now the one on record? osStart: when the process that has it now started, as
 * the system says (ms), or null when it would not say. startedAt: when the recorded process started (ms), when that
 * is on record. notAfter: when the record naming the process was last written (ms), used only with no startedAt.
 * → 'verified' | 'mismatch' | 'unverified'.
 */
export function identityOf(osStart, { startedAt = null, notAfter = null } = {}) {
  if (!Number.isFinite(osStart)) return 'unverified';
  if (Number.isFinite(startedAt)) return Math.abs(osStart - startedAt) <= START_SLACK_MS ? 'verified' : 'mismatch';
  // A number is written down after its process has started, so one that started later is a different process.
  if (Number.isFinite(notAfter) && osStart > notAfter + RECORD_SLACK_MS) return 'mismatch';
  return 'unverified';
}

// What is run, word for word. Windows: PowerShell's own list of processes, each with its start as a file time (null
// for one it may not look into). macOS: ps. Linux: nothing is run.
export const PROCESS_START_COMMAND = {
  win32: (pids) => ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', `Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | Select-Object Id, @{n='s';e={$_.StartTime.ToFileTimeUtc()}} | ConvertTo-Json -Compress`],
  // Each column in its own -o: after a name's '=' the rest of that argument is its heading, so 'pid=,lstart=' would ask for one column.
  darwin: (pids) => ['ps', '-o', 'pid=', '-o', 'lstart=', '-p', pids.join(',')],
};

/** What the Windows command printed → Map(pid → ms). Read as text, so a 18-digit file time loses nothing. */
export function parseWindowsStarts(text) {
  const out = new Map();
  for (const m of String(text ?? '').matchAll(/"Id":\s*(\d+)\s*,\s*"s":\s*(\d{17,19})\b/g)) {
    const ms = filetimeToMs(m[2]);
    if (ms != null) out.set(Number(m[1]), ms);
  }
  return out;
}
/** /proc/<pid>/stat and /proc/stat → ms, or null. The start is the 22nd field of stat, counted after the program's
 *  name (which may itself hold spaces and brackets), in ticks since the system started. */
export function parseLinuxStat(stat, procStat, hz = 100) {
  const s = String(stat ?? ''), close = s.lastIndexOf(')');
  const ticks = close < 0 ? NaN : Number(s.slice(close + 1).trim().split(/\s+/)[19]);
  const boot = /^btime\s+(\d+)\s*$/m.exec(String(procStat ?? ''));
  if (!Number.isFinite(ticks) || ticks < 0 || !boot) return null;
  return Number(boot[1]) * 1000 + Math.round((ticks * 1000) / hz);
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** `ps -o pid= -o lstart=` in the C locale ("  501 Tue Dec  1 13:52:10 2026", this machine's own time) → Map(pid → ms). */
export function parsePsStarts(text) {
  const out = new Map();
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})\s*$/.exec(line);
    const month = m ? MONTHS.indexOf(m[2]) : -1;
    if (month < 0) continue;
    const ms = new Date(Number(m[7]), month, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])).getTime();
    if (Number.isFinite(ms)) out.set(Number(m[1]), ms);
  }
  return out;
}

// Runs one command without a shell. → what it printed, also when it ended with an error (asked about a process that
// is gone, both systems print the others and say so with their exit code); '' when it could not be run at all.
const defaultRun = (file, args, { timeoutMs = 5000 } = {}) => new Promise((resolve) => {
  try { execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1 << 20, env: { ...process.env, LC_ALL: 'C' } }, (_err, stdout) => resolve(String(stdout ?? ''))); }
  catch { resolve(''); }
});

/**
 * When each of these processes started. pids: process numbers (anything that is not a whole number above zero is
 * left out, so nothing else can reach a command). → Map(pid → ms since 1970, or null when the system did not say:
 * no such process, one it may not look into, a system this does not know, or the question failed). One question
 * for all of them. Never throws. platform, run(file, args) → text and readFile(path) → text are for tests.
 */
export async function processStarts(pids, { platform = process.platform, run = defaultRun, readFile = (f) => fs.readFileSync(f, 'utf8'), timeoutMs = 5000 } = {}) {
  const want = [...new Set((Array.isArray(pids) ? pids : []).filter((p) => Number.isInteger(p) && p > 0))].slice(0, 200);
  const out = new Map(want.map((p) => [p, null]));
  if (!want.length) return out;
  try {
    let got = new Map();
    if (platform === 'linux') {
      const procStat = readFile('/proc/stat');
      for (const p of want) { try { const ms = parseLinuxStat(readFile(`/proc/${p}/stat`), procStat); if (ms != null) got.set(p, ms); } catch { /* gone, or not ours to read */ } }
    } else if (PROCESS_START_COMMAND[platform]) {
      const [file, ...args] = PROCESS_START_COMMAND[platform](want);
      const text = await run(file, args, { timeoutMs });
      got = platform === 'win32' ? parseWindowsStarts(text) : parsePsStarts(text);
    }
    for (const p of want) if (Number.isFinite(got.get(p))) out.set(p, got.get(p));
  } catch { /* not measured: every one stays null */ }
  return out;
}

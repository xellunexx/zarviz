// Evidence about a run's work from outside its own pipes, shared by the agent monitor (agentmonitor.mjs) and the lane
// registry (lanes.mjs), so a card and a lane are judged on the same evidence.
// Why: a CLI in print mode writes nothing to stdout until it ends. On 3 Dec four Devin CLI lanes worked for 20 minutes
// with 0-byte stdout while their vendor's own logs grew by hundreds of lines a minute, and the monitor called them
// stale. A vendor's log is a measured work signal; an empty pipe is not a measured lack of work.
//   - The hub is general: adapters say which runs they apply to and what they measured ({ channel, at, ... }).
//     Adapters may be vendor-specific (where the vendor keeps its logs, how it names them); nothing else is.
//   - Strictly read-only: it lists and reads the vendor's files and never writes, moves or deletes one.
//   - Attribution is from the vendor's own files and the run's own record; when two candidates fit, nothing is
//     attributed (said as ambiguous) rather than guessed.
//   - Reading a time "as of" a moment (asOf) works for a replay of a past moment too: a file written after it is read
//     for its last timestamp at or before it.
// Tested in test/evidencehub.test.mjs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { filetimeToMs } from './procident.mjs';

const LINE_TS_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\b/;
const pad = (n, w = 2) => String(n).padStart(w, '0');
/** A local time as a vendor log stamp: YYYYMMDD-HHMMSS. */
export const stampOf = (ms) => { const d = new Date(ms); return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`; };

/** The time of the last timestamped line at or before asOf (a file read whole; vendor logs here are at most a few MB). */
export function lastTimestampAtOrBefore(file, asOf, { fsApi = fs } = {}) {
  let text;
  try { text = fsApi.readFileSync(file, 'utf8'); } catch { return null; }
  let best = null;
  for (const line of text.split('\n')) {
    const m = LINE_TS_RE.exec(line);
    if (!m) continue;
    const t = Date.parse(m[1]);
    if (Number.isFinite(t) && t <= asOf && (best == null || t > best)) best = t;
  }
  return best;
}
/** When a file last advanced as of asOf: its modification time, or for a file written after asOf (a replay), its last line at or before it. */
export function advancedAt(file, asOf, { fsApi = fs } = {}) {
  let st;
  try { st = fsApi.statSync(file); } catch { return null; }
  const m = Math.trunc(st.mtimeMs);
  return m <= asOf ? m : lastTimestampAtOrBefore(file, asOf, { fsApi });
}
function headLines(file, { fsApi = fs, bytes = 16 * 1024 } = {}) {
  let fd;
  try {
    fd = fsApi.openSync(file, 'r');
    const buf = Buffer.alloc(bytes);
    const n = fsApi.readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString('utf8').split('\n');
  } catch { return []; } finally { if (fd !== undefined) try { fsApi.closeSync(fd); } catch {} }
}
const tsOf = (line) => { const m = LINE_TS_RE.exec(line ?? ''); return m ? Date.parse(m[1]) : null; };

/**
 * Devin CLI's own logs (%APPDATA%\devin\cli\logs\devin_<local start stamp>_<pid>.log, measured 3 Dec). A print-mode
 * run's recorded process is a launcher that spawns the agent as a child process; the child's log is where the work
 * shows. Attribution, from the vendor's files: the recorded process's log (named for its pid and start second) says
 * when it "spawned ACP agent child"; the child's log starts within spawnWindowMs after that and names itself as an
 * "ACP server PID". Exactly one such child: attributed. None yet: retried at the next look. More than one: ambiguous,
 * not attributed.
 */
export function devinCliLogAdapter({ logDir = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'devin', 'cli', 'logs'), spawnWindowMs = 2000, fsApi = fs } = {}) {
  const NAME_RE = /^devin_(\d{8}-\d{6})_(\d+)\.log$/;
  let listing = { mtime: -1, names: [] };
  const list = () => {
    let st;
    try { st = fsApi.statSync(logDir); } catch { return []; }
    if (Math.trunc(st.mtimeMs) !== listing.mtime) {
      try { listing = { mtime: Math.trunc(st.mtimeMs), names: fsApi.readdirSync(logDir).filter((n) => NAME_RE.test(n)) }; } catch { return []; }
    }
    return listing.names;
  };
  const attributed = new Map(); // runId → { parent, child, ambiguous }
  return {
    id: 'devin-cli-log',
    applies: (meta) => String(meta?.provider ?? '').toLowerCase() === 'devin' || /^devin\b/i.test(String(meta?.agent ?? '')),
    readings(meta, { asOf }) {
      const runId = String(meta.runId ?? '');
      const pid = Number(meta.processId);
      if (!runId || !Number.isInteger(pid) || pid <= 0) return [];
      let a = attributed.get(runId);
      if (!a || (!a.child && !a.ambiguous)) {
        // The recorded process's log: named for its pid and the second it started (a second either side for rounding).
        const start = filetimeToMs(meta.processStartTicks) ?? Date.parse(meta.startedAt ?? '');
        if (!Number.isFinite(start)) return [];
        let parent = null;
        for (const d of [0, 1000, -1000, 2000]) {
          const f = path.join(logDir, `devin_${stampOf(start + d)}_${pid}.log`);
          try { if (fsApi.statSync(f).isFile()) { parent = f; break; } } catch {}
        }
        if (!parent) return [];
        const spawnAt = headLines(parent, { fsApi }).map((l) => (/spawned ACP agent child/.test(l) ? tsOf(l) : null)).find(Number.isFinite) ?? null;
        let child = null, ambiguous = false;
        if (spawnAt != null) {
          const lo = stampOf(spawnAt - 1000), hi = stampOf(spawnAt + spawnWindowMs + 1000);
          const found = [];
          for (const name of list()) {
            const m = NAME_RE.exec(name);
            if (!m || m[1] < lo || m[1] > hi || Number(m[2]) === pid) continue;
            const f = path.join(logDir, name), head = headLines(f, { fsApi, bytes: 8 * 1024 });
            const first = tsOf(head.find((l) => LINE_TS_RE.test(l)));
            if (first == null || first < spawnAt || first > spawnAt + spawnWindowMs) continue;
            if (!head.some((l) => new RegExp(`ACP server PID: ${m[2]}\\b`).test(l))) continue;
            if (head.some((l) => /spawned ACP agent child/.test(l))) continue; // another launcher, not a child
            found.push(f);
          }
          if (found.length === 1) child = found[0];
          else if (found.length > 1) ambiguous = true;
        }
        a = { parent, child, ambiguous, spawnAt };
        attributed.set(runId, a);
      }
      const files = [a.parent, a.child].filter(Boolean);
      let at = null;
      for (const f of files) { const t = advancedAt(f, asOf, { fsApi }); if (t != null && (at == null || t > at)) at = t; }
      if (at == null) return [];
      return [{ channel: 'vendor-log', at, adapter: 'devin-cli-log', files: files.map((f) => path.basename(f)), attribution: a.child ? 'spawn-correlation' : a.ambiguous ? 'ambiguous-child' : 'launcher-only' }];
    },
  };
}

/**
 * The hub: externalChannels(runDir, meta, { now, asOf }) → every applicable adapter's readings for that run. An
 * adapter that throws gives nothing for that look (and is said in the log), never a guess.
 */
export function createEvidenceHub({ adapters = [devinCliLogAdapter()], log = () => {} } = {}) {
  return {
    externalChannels(runDir, meta, { now = Date.now(), asOf = now } = {}) {
      const out = [];
      for (const ad of adapters) {
        try {
          if (!ad.applies(meta)) continue;
          for (const r of ad.readings(meta, { asOf, runDir }) ?? []) if (r && Number.isFinite(r.at)) out.push(r);
        } catch (e) { try { log('evidence_adapter_error', { adapter: ad.id, error: String(e?.message ?? e).slice(0, 120) }); } catch {} }
      }
      return out;
    },
  };
}

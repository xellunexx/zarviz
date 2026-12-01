// The project ledger's record: one append-only journal of events under ~/Jarvis/Data/ledger, and the state worked
// out from it. Until now nothing recorded which projects exist or what state they were last seen in: that lived in
// the conversation, in prose skills ("keep the ledger yourself") and in one-off agents that polled.
//   - The journal is the only source of truth: one JSON event per line, appended, never rewritten. File order is the
//     order of record. Appending needs no lock (measured on Windows: 4 processes, 1,200 appends, none lost or torn).
//   - Every fact says how it is known (measured, inferred, operator, unverified) and when. "Stale" is never written:
//     it is worked out from a fact's age when it is read (freshness).
//   - An observation only replaces an older one of the same source, so a late or stale writer changes nothing.
//   - A project's name, other names and goals are the operator's: only their own statement changes them.
//   - A damaged line is skipped and counted, what a newer version wrote is kept and counted, and neither stops the
//     rest from being read.
//   - snapshot.json is a cache of the state, for a fast start. It is believed only while it still describes the
//     journal (every file it read is there and hashes the same) and has not been edited; otherwise the journal is
//     read from the start. Losing it loses nothing.
// Machine-local, private files, never synced. Tested in test/ledger-*.test.mjs.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const LEDGER_VERSION = 1;
// One event is one append of at most this many bytes, newline included.
export const MAX_LINE_BYTES = 8192;
// How a fact is known. Stale is not one of them: see freshness().
export const CLASSES = ['measured', 'inferred', 'operator', 'unverified'];
export const ACTORS = ['jarvis', 'operator', 'probe', 'agent', 'migration'];
export const TYPES = ['project.declared', 'project.updated', 'project.archived', 'project.observed', 'project.probe_failed'];
// How long a look stays current, by where it came from. Git: 15 minutes for work that is going on.
export const TTL_MS = { git: 15 * 60_000 };
const DEFAULT_TTL_MS = 15 * 60_000;

const B32 = '0123456789abcdefghjkmnpqrstvwxyz';
/** A sortable id nobody has to hand out: the time first (so ids sort by it), then 80 random bits. */
export function newId(now = Date.now()) {
  let t = Math.max(0, Math.floor(now)), head = '';
  for (let i = 0; i < 10; i++) { head = B32[t % 32] + head; t = Math.floor(t / 32); }
  return head + randomBytes(10).toString('hex');
}
/** A project's id: minted once, never worked out from a path or a name (both change). */
export const newProjectId = () => `p_${[...randomBytes(8)].map((b) => B32[b % 32]).join('')}`;

// ---------- what may be written ----------
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const isStr = (x, max) => typeof x === 'string' && x.trim().length > 0 && x.length <= max;
const isCount = (x) => Number.isInteger(x) && x >= 0;
const isAbs = (p) => /^([a-z]:[\\/]|[\\/])/i.test(p);
const extra = (o, keys) => Object.keys(o).find((k) => !keys.includes(k)) ?? null;
const strings = (a, n, max) => Array.isArray(a) && a.length <= n && a.every((x) => isStr(x, max));

function remotesWhy(r) {
  if (!Array.isArray(r) || r.length > 6) return 'remotes must be a list of at most 6';
  for (const x of r) if (!isObj(x) || extra(x, ['name', 'url']) || !isStr(x.name, 40) || !isStr(x.url, 300)) return 'each remote needs a name and a url';
  return null;
}
// What the git probe saw (gitprobe.mjs): counts, never file names.
const WT_KEYS = ['path', 'head', 'branch', 'detached', 'prunable', 'upstream', 'ahead', 'behind', 'modified', 'untracked', 'conflicted', 'error'];
function gitWhy(d) {
  const x = extra(d, ['root', 'commonDir', 'remotes', 'worktrees', 'more']);
  if (x) return `an observation has no "${x}"`;
  if (!isStr(d.root, 400) || !isAbs(d.root)) return 'root must be a full path';
  if (!isStr(d.commonDir, 400)) return 'commonDir is missing';
  const r = remotesWhy(d.remotes);
  if (r) return r;
  if (!Array.isArray(d.worktrees) || d.worktrees.length > 16) return 'worktrees must be a list of at most 16';
  for (const w of d.worktrees) {
    if (!isObj(w)) return 'each worktree is an object';
    const k = extra(w, WT_KEYS);
    if (k) return `a worktree has no "${k}"`;
    if (!isStr(w.path, 400)) return 'each worktree needs its path';
    if (w.head != null && !/^[0-9a-f]{7,64}$/.test(w.head)) return 'head must be a commit id';
    for (const f of ['branch', 'upstream']) if (w[f] != null && !isStr(w[f], 200)) return `${f} must be a name`;
    for (const f of ['ahead', 'behind']) if (w[f] != null && !isCount(w[f])) return `${f} must be a count`;
    for (const f of ['modified', 'untracked', 'conflicted']) if (w[f] !== undefined && !isCount(w[f])) return `${f} must be a count`;
    for (const f of ['detached', 'prunable']) if (w[f] !== undefined && typeof w[f] !== 'boolean') return `${f} must be true or false`;
    if (w.error !== undefined && !isStr(w.error, 200)) return 'error must be a short text';
  }
  if (!isCount(d.more)) return 'more must be a count';
  return null;
}
function dataWhy(type, data, ev) {
  if (type === 'project.declared') {
    const x = extra(data, ['name', 'root', 'aliases', 'commonDir', 'remotes', 'goals']);
    if (x) return `a declaration has no "${x}"`;
    if (!isStr(data.name, 80)) return 'name is missing or over 80 characters';
    if (!isStr(data.root, 400) || !isAbs(data.root)) return 'root must be a full path';
    if (data.aliases !== undefined && !strings(data.aliases, 10, 80)) return 'aliases must be at most 10 names';
    if (data.commonDir !== undefined && !isStr(data.commonDir, 400)) return 'commonDir must be a path';
    if (data.remotes !== undefined) { const r = remotesWhy(data.remotes); if (r) return r; }
    if (data.goals !== undefined && !strings(data.goals, 10, 300)) return 'goals must be at most 10, each at most 300 characters';
    return null;
  }
  if (type === 'project.updated') {
    const x = extra(data, ['name', 'aliases', 'goals']);
    if (x) return `an update has no "${x}"`;
    if (!Object.keys(data).length) return 'an update needs name, aliases or goals';
    if (data.name !== undefined && !isStr(data.name, 80)) return 'name is empty or over 80 characters';
    if (data.aliases !== undefined && !strings(data.aliases, 10, 80)) return 'aliases must be at most 10 names';
    if (data.goals !== undefined && !strings(data.goals, 10, 300)) return 'goals must be at most 10, each at most 300 characters';
    return null;
  }
  if (type === 'project.archived') return extra(data, ['archived']) || typeof data.archived !== 'boolean' ? 'archived must be true or false' : null;
  if (type === 'project.probe_failed') return extra(data, ['error']) || !isStr(data.error, 300) ? 'error must be a short text' : null;
  // project.observed: "the same as last time", or what was seen.
  if (data.same !== undefined) return data.same === true && Object.keys(data).length === 1 ? null : 'same stands alone and is true';
  return ev.source === 'git' ? gitWhy(data) : null;
}

/** → { ok: true, event } or { ok: false, error }. Strict: a field this version does not know is refused, so a typo
 *  never lands in the record as if it meant something. */
export function validateEvent(e) {
  const no = (error) => ({ ok: false, error });
  if (!isObj(e)) return no('an event is an object');
  const x = extra(e, ['v', 'id', 'at', 'actor', 'type', 'project', 'ev', 'data']);
  if (x) return no(`an event has no "${x}"`);
  if (e.v !== LEDGER_VERSION) return no(`version ${e.v} is not the version this writes (${LEDGER_VERSION})`);
  if (typeof e.id !== 'string' || !/^[0-9a-z]{8,64}$/.test(e.id)) return no('id is missing');
  if (!Number.isFinite(e.at) || e.at < 0) return no('at must be a time');
  if (!isObj(e.actor) || extra(e.actor, ['kind', 'id']) || !ACTORS.includes(e.actor.kind) || !isStr(e.actor.id, 60)) return no(`actor needs a kind (${ACTORS.join(', ')}) and an id`);
  if (!TYPES.includes(e.type)) return no(`type "${e.type}" is not one this version writes`);
  if (typeof e.project !== 'string' || !/^p_[0-9a-z]{8}$/.test(e.project)) return no('project must be a minted project id');
  if (!isObj(e.ev)) return no('ev (how it is known) is missing');
  const y = extra(e.ev, ['class', 'source', 'at', 'ref']);
  if (y) return no(`ev has no "${y}"`);
  if (!CLASSES.includes(e.ev.class)) return no(`class must be one of ${CLASSES.join(', ')} (stale is worked out when read, never written)`);
  if (!isStr(e.ev.source, 40)) return no('ev.source (where it was seen) is missing');
  if (!Number.isFinite(e.ev.at)) return no('ev.at (when it was seen) is missing');
  if (e.ev.ref !== undefined && !isStr(e.ev.ref, 300)) return no('ev.ref must be a short pointer');
  if (!isObj(e.data)) return no('data is missing');
  const why = dataWhy(e.type, e.data, e.ev);
  if (why) return no(why);
  if (Buffer.byteLength(JSON.stringify(e)) + 1 > MAX_LINE_BYTES) return no(`an event is at most ${MAX_LINE_BYTES} bytes`);
  return { ok: true, event: e };
}

// ---------- the state, worked out from the events in order ----------
export const emptyState = () => ({ projects: {}, counts: { events: 0, unknown: 0, late: 0, rejected: 0 }, rejected: [] });

function reject(state, e, why) {
  state.counts.rejected++;
  state.rejected.push({ id: e.id, type: e.type, project: e.project, why });
  if (state.rejected.length > 20) state.rejected.shift();
}
const OPERATOR_ONLY = "only the operator's own statement changes a project's name, other names, goals or whether it is tracked";

/** One step: the state after this (already validated) event. Changes `state` and returns it. */
export function applyEvent(state, e) {
  state.counts.events++;
  const p = state.projects[e.project];
  if (e.type === 'project.declared') {
    if (p) { reject(state, e, 'that project id is already declared'); return state; }
    state.projects[e.project] = {
      id: e.project, name: e.data.name, aliases: [...(e.data.aliases ?? [])], roots: [{ path: e.data.root, role: 'main' }],
      commonDir: e.data.commonDir ?? null, remotes: e.data.remotes ?? [], goals: [...(e.data.goals ?? [])],
      declaredAt: e.at, declared: { class: e.ev.class, source: e.ev.source }, archived: false, observed: {}, probeError: {},
    };
    return state;
  }
  if (!p) { reject(state, e, 'no such project on record'); return state; }
  if (e.type === 'project.updated' || e.type === 'project.archived') {
    if (e.ev.class !== 'operator') { reject(state, e, OPERATOR_ONLY); return state; }
    if (e.type === 'project.archived') p.archived = e.data.archived;
    else for (const k of ['name', 'aliases', 'goals']) if (e.data[k] !== undefined) p[k] = Array.isArray(e.data[k]) ? [...e.data[k]] : e.data[k];
    return state;
  }
  const src = e.ev.source, cur = p.observed[src];
  if (e.type === 'project.probe_failed') {
    // A failed look says nothing about the project: what was last seen stays, and ages.
    if ((cur && e.ev.at < cur.at) || (p.probeError[src] && e.ev.at < p.probeError[src].at)) { state.counts.late++; return state; }
    p.probeError[src] = { at: e.ev.at, error: e.data.error };
    return state;
  }
  // project.observed. An older look that arrives late changes nothing: the newer one stays.
  if (cur && e.ev.at < cur.at) { state.counts.late++; return state; }
  if (e.data.same === true) {
    if (!cur) { reject(state, e, 'nothing on record to confirm'); return state; }
    p.observed[src] = { ...cur, at: e.ev.at, class: e.ev.class };
  } else p.observed[src] = { at: e.ev.at, class: e.ev.class, data: e.data, eventId: e.id, changedAt: e.ev.at };
  if (!p.probeError[src] || e.ev.at >= p.probeError[src].at) delete p.probeError[src];
  return state;
}

/** How old a look is, and whether it is past its source's time-to-live. A clock that went backwards is age 0. */
export function freshness(source, at, now = Date.now()) {
  const ageMs = Math.max(0, now - at);
  return { ageMs, stale: ageMs > (TTL_MS[source] ?? DEFAULT_TTL_MS) };
}

// Every text in an event goes through the scrubber, each on its own. What comes back is kept only where a secret
// was really taken out: the scrubber also squeezes spacing, and a folder's name must stay exactly as it is.
const squeezed = (s) => s.replace(/\s+/g, ' ').trim();
function scrubbed(x, scrub) {
  if (typeof x === 'string') { const c = String(scrub(x)); return squeezed(c) === squeezed(x) ? x : c; }
  if (Array.isArray(x)) return x.map((v) => scrubbed(v, scrub));
  if (isObj(x)) return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, scrubbed(v, scrub)]));
  return x;
}

// ---------- on disk ----------
const JOURNAL = /^journal-\d{4}-\d{2}\.jsonl$/;
// Writing the snapshot takes milliseconds, so a lock this old is one its holder never came back for.
const LOCK_STALE_MS = 30_000;
const sha = (x) => createHash('sha256').update(x).digest('hex');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const journalName = (at) => { const d = new Date(at); return `journal-${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}.jsonl`; };

/**
 * dir: the ledger's own folder. now(): ms. log(kind, data). scrub(text) → text: takes secrets out of each text of an
 * event before it is written (selfedit.mjs's scrubber in the app). Nothing is read or written until the first use,
 * so making one never logs and never touches the disk.
 */
export function createLedger({ dir, now = () => Date.now(), log = () => {}, scrub = (s) => s } = {}) {
  let state = null, offsets = {}, bad = [], badCount = 0, snapshot = 'none';
  const snapFile = path.join(dir, 'snapshot.json'), lockFile = path.join(dir, 'ledger.lock');
  const say = (kind, data) => { try { log(kind, data); } catch { /* the log never breaks the record */ } };
  const files = () => { try { return fs.readdirSync(dir).filter((f) => JOURNAL.test(f)).sort(); } catch { return []; } };

  function badLine(name, offset, why) {
    badCount++;
    if (bad.length < 20) bad.push({ file: name, offset, why });
    say('ledger_bad_line', { file: name, offset, why });
  }
  function takeLine(raw, name, offset) {
    let e;
    try { e = JSON.parse(raw); } catch { return badLine(name, offset, 'not JSON'); }
    if (!isObj(e)) return badLine(name, offset, 'not an event');
    // Written by a newer version (another kind of event, or a later format): kept in the file, counted, not applied.
    if ((Number.isInteger(e.v) && e.v > LEDGER_VERSION) || (e.v === LEDGER_VERSION && typeof e.type === 'string' && !TYPES.includes(e.type))) { state.counts.unknown++; return; }
    const v = validateEvent(e);
    if (!v.ok) return badLine(name, offset, v.error);
    applyEvent(state, e);
  }
  // The whole lines added to one file since it was last read. Only whole lines are taken: a writer may be in the
  // middle of its append, and a line a crash cut short is finished by the next append's newline (append below).
  function consume(name) {
    const file = path.join(dir, name), from = offsets[name] ?? 0;
    let size;
    try { size = fs.statSync(file).size; } catch { return 'gone'; }
    if (size < from) return 'shorter';
    if (size === from) return 0;
    const buf = Buffer.alloc(size - from);
    const fd = fs.openSync(file, 'r');
    let got;
    try { got = fs.readSync(fd, buf, 0, buf.length, from); } finally { fs.closeSync(fd); }
    let start = 0, n = 0;
    for (let nl; (nl = buf.indexOf(10, start)) >= 0 && nl < got; start = nl + 1) {
      const raw = buf.toString('utf8', start, nl).trim();
      if (raw) { takeLine(raw, name, from + start); n++; }
    }
    offsets[name] = from + start;
    return n;
  }
  function refold(why) {
    say('ledger_refold', { why });
    state = emptyState(); offsets = {}; bad = []; badCount = 0;
    if (snapshot === 'used') snapshot = 'ignored';
    let n = 0;
    for (const name of files()) { const r = consume(name); if (typeof r === 'number') n += r; }
    return n;
  }
  /** Reads what was added since the last look (by this process or any other). → how many lines it took. */
  function refresh() {
    if (!state) {
      state = emptyState();
      const s = readSnapshot();
      if (s) ({ state, offsets, bad, badCount } = s);
    }
    let n = 0;
    for (const name of files()) {
      const r = consume(name);
      if (r === 'shorter') return refold('a journal file got shorter');
      if (typeof r === 'number') n += r;
    }
    if (Object.keys(offsets).some((name) => !fs.existsSync(path.join(dir, name)))) return refold('a journal file is gone');
    return n;
  }
  // ---- the snapshot ----
  // The hash of a journal file's first `bytes` bytes, or null when it is shorter than that or can't be read.
  function prefixSha(name, bytes) {
    let fd;
    try {
      fd = fs.openSync(path.join(dir, name), 'r');
      const b = Buffer.alloc(bytes);
      return fs.readSync(fd, b, 0, bytes, 0) === bytes ? sha(b) : null;
    } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  // The saved state, when it can be believed: unedited (its own checksum), and every journal file it was worked out
  // from is still there with the same first bytes. Anything else → null, and the journal is read from the start.
  function readSnapshot() {
    let text;
    try { text = fs.readFileSync(snapFile, 'utf8'); } catch { return null; }
    snapshot = 'ignored';
    try {
      const s = JSON.parse(text);
      if (s?.v !== LEDGER_VERSION || !Array.isArray(s.files) || !isObj(s.state?.projects) || !isObj(s.state?.counts) || !Array.isArray(s.state?.rejected) || !Array.isArray(s.bad) || !isCount(s.badCount)) return null;
      if (s.sum !== sha(JSON.stringify({ files: s.files, state: s.state, bad: s.bad, badCount: s.badCount }))) return null;
      const at = {};
      for (const f of s.files) {
        if (!isObj(f) || !JOURNAL.test(f.name) || !isCount(f.bytes) || prefixSha(f.name, f.bytes) !== f.sha256) return null;
        at[f.name] = f.bytes;
      }
      snapshot = 'used';
      return { state: s.state, offsets: at, bad: s.bad, badCount: s.badCount };
    } catch { return null; }
  }
  // One writer of the snapshot at a time. A lock whose holder is gone, that is older than a write can take, or that
  // can't be read, is taken over. (Two writers at once would each leave a valid snapshot anyway: it is checked
  // against the journal whenever it is read.)
  function takeLock() {
    for (let i = 0; i < 2; i++) {
      try { fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx', mode: 0o600 }); return true; }
      catch (e) {
        if (e.code !== 'EEXIST') throw e;
        let held = null;
        try { held = JSON.parse(fs.readFileSync(lockFile, 'utf8')); } catch { /* unreadable: nobody's */ }
        if (isObj(held) && Number.isInteger(held.pid) && alive(held.pid) && Date.now() - held.at <= LOCK_STALE_MS) return false;
        try { fs.unlinkSync(lockFile); } catch { /* someone else took it over first */ }
      }
    }
    return false;
  }
  // Whole or not at all: a temporary file, on disk before it is renamed into place. On Windows a rename over a file
  // someone has open fails for a moment (measured: 204 of 1,200 first tries), so it is tried again.
  async function writeWhole(file, text) {
    const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
    try {
      const fh = await fs.promises.open(tmp, 'w', 0o600);
      try { await fh.writeFile(text); await fh.sync(); } finally { await fh.close(); }
      for (let i = 0; ; i++) {
        try { await fs.promises.rename(tmp, file); return; }
        catch (e) { if (i >= 9 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e; await new Promise((r) => setTimeout(r, 20 * (i + 1))); }
      }
    } catch (e) { await fs.promises.rm(tmp, { force: true }).catch(() => {}); throw e; }
  }
  /** Saves the state as of now, for the next start. → true when it was written. Never throws: it is only a cache. */
  async function saveSnapshot() {
    let locked = false;
    try {
      refresh();
      const listed = Object.entries(offsets).map(([name, bytes]) => ({ name, bytes, sha256: prefixSha(name, bytes) }));
      if (!listed.length || listed.some((f) => !f.sha256)) return false;
      // Taken as text here, in one go, so the state and the offsets it was read up to belong together.
      const body = { files: listed, state, bad, badCount };
      const text = JSON.stringify({ v: LEDGER_VERSION, at: now(), sum: sha(JSON.stringify(body)), ...body });
      if (!(locked = takeLock())) return false;
      await writeWhole(snapFile, text);
      return true;
    } catch (e) { say('ledger_snapshot', { error: String(e?.message ?? e).slice(0, 160) }); return false; }
    finally { if (locked) { try { fs.unlinkSync(lockFile); } catch { /* already gone */ } } }
  }

  // True when the file is empty, missing, or ends in a newline.
  function endsClean(file) {
    let fd;
    try {
      const size = fs.statSync(file).size;
      if (!size) return true;
      fd = fs.openSync(file, 'r');
      const b = Buffer.alloc(1);
      fs.readSync(fd, b, 0, 1, size - 1);
      return b[0] === 10;
    } catch { return true; } finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  /** Records one event. v, id, at and ev.at are filled in when left out. → the event as written. Throws, having
   *  written nothing, when it is not a valid event. */
  function append(input) {
    refresh();
    const at = Number.isFinite(input?.at) ? input.at : now();
    let e = { v: LEDGER_VERSION, id: input?.id ?? newId(at), at, actor: input?.actor, type: input?.type, project: input?.project, ev: isObj(input?.ev) ? { ...input.ev, at: Number.isFinite(input.ev.at) ? input.ev.at : at } : input?.ev, data: input?.data };
    // Nothing secret reaches the file: every text in it goes through the scrubber, and it must still be an event after.
    try { e = scrubbed(e, scrub); } catch { throw new Error('Not recorded: the event did not survive scrubbing.'); }
    const v = validateEvent(e);
    if (!v.ok) throw new Error(`Not recorded: ${v.error}.`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Always the newest file: this month's, or a later one that is already there. A clock that jumped back, or an
    // event dated in the past, never writes into an older file, so the order of the lines stays the order of record.
    const file = path.join(dir, [journalName(now()), files().at(-1) ?? ''].sort().at(-1));
    // One write, one line. A file a crash left without its last newline gets one first, so this event starts clean.
    fs.appendFileSync(file, `${endsClean(file) ? '' : '\n'}${JSON.stringify(e)}\n`, { mode: 0o600 });
    refresh();
    return e;
  }

  return {
    dir, append, refresh, saveSnapshot,
    /** The state as of now. Not to be changed by the caller: projects() hands out copies. */
    state() { refresh(); return state; },
    /** The projects on record, as copies. archived: also the ones no longer tracked. */
    projects({ archived = false } = {}) { refresh(); return Object.values(state.projects).filter((p) => archived || !p.archived).map((p) => structuredClone(p)); },
    /** How the record itself is doing: what was read, skipped or refused. */
    health() {
      refresh();
      return { events: state.counts.events, unknown: state.counts.unknown, late: state.counts.late, rejected: state.counts.rejected, rejectedLast: state.rejected.map((r) => ({ ...r })), badLines: badCount, bad: bad.map((b) => ({ ...b })), snapshot, journalBytes: Object.values(offsets).reduce((a, b) => a + b, 0) };
    },
  };
}

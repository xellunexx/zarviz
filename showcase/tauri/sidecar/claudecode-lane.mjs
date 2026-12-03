// The Claude Code lane: ONE Claude Code process and ONE session from Jarvis starting to Jarvis closing. It is a
// service, not something started per job: every piece of work handed to Claude Code (a job, a follow-up, a nudge, a
// new brief) is the next user turn of the same conversation, one turn at a time, in the order asked.
//
// The rules, each held in code here and by a test in test/claudecode-lane.test.mjs:
// - One registry, keyed 'claude-code' (getClaudeLane). Nothing else in Jarvis's delegation paths starts a Claude Code
//   process, and a start asked for while one is alive, or while one is starting, starts nothing.
// - A new process only when the old one is confirmed dead: by its number and its start time (procident.mjs), never
//   by its number alone. A process of ours that a dead sidecar left behind is ended and waited for first.
// - The old lane is retired (subscribers hear it, and through them the ledger: lanes.mjs) before the new process
//   starts, so two are never on record at once.
// - The session id is on disk (stateFile, written whole and renamed into place) before the process exists. The same
//   Jarvis (the same parent process) coming back over an open state file resumes that session. A clean close ends it,
//   and so does any other Jarvis finding the file open: a new Jarvis start is a new session.
// - The session is Claude Code as the user has it (its own tools, their skills, plugins, MCP servers and CLAUDE.md),
//   with Jarvis's tools beside them. What a turn may use is the turn's own: a Claude Code run is given Claude Code's
//   own tools at its access level, behind its guard; every other turn, and any moment between turns, gets Jarvis's
//   tools only (laneGate, claudecode.mjs). Each turn runs Jarvis's tools as the item whose turn it is was given them.
// - A turn that fails at the provider leaves the lane up. A crash in the middle of a turn runs that item once more,
//   with a note, and a second crash fails it. Stop interrupts the turn and keeps the session.
// - It runs on the local CLI's own sign-in, and never on an API key: that is billed per use, which Jarvis's launch
//   paths refuse (agents.mjs assertLauncherRoute).
import { spawn as nodeSpawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { AgentStream } from '@kenkaiiii/gg-agent';
import { Channel, SdkMessageMapper, createToolBridge, fingerprint, laneGate, laneMode, laneSdkOptions, renderTranscript, toSdkUserContent, toSdkUserMessage } from './claudecode.mjs';
import { guardClaudeTool } from './ccguard.mjs';
import { identityOf, processStarts } from './procident.mjs';

export const LANE_KEY = 'claude-code';
export const NOT_FOUND = 'Claude Code CLI not found. Install Claude Code (it puts claude on your PATH).';
export const SIGNED_OUT = 'Claude Code is signed out. Run claude auth login in a terminal.';
export const METERED = 'Claude Code is signed in with an API key, which is billed per use. The lane runs only on a Claude subscription sign-in: run claude auth login.';
const CRASH_NOTE = '(Note from Jarvis, the app running you: your process stopped while you were working on this, and was started again. Check what is already done, then carry on.)';
const TWICE = 'Claude Code stopped twice while working on this, so it was not tried a third time.';
const CUT_NOTE = 'Interrupted before this tool call finished.';
// A turn's words: text, or parts (words and pictures). The crash note goes in front of either.
const withNote = (p) => (typeof p === 'string' ? `${CRASH_NOTE}\n\n${p}` : [{ type: 'text', text: CRASH_NOTE }, ...p]);
const MAX_FOLLOW_UPS = 20;
const STDERR_TAIL_CHARS = 4_000;
const START_TIMEOUT_MS = 60_000;
// The sign-ins that are not an API key (the SDK's ApiKeySource): none at all, or the CLI's own claude.ai login.
const NOT_A_KEY = new Set(['none', 'oauth']);

const zero = () => ({ turns: 0, inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 });
const count = (u) => ({ ...zero(), ...Object.fromEntries(Object.entries(u ?? {}).filter(([k, v]) => k in zero() && Number.isFinite(v))) });
const money = (n) => Math.round(n * 1e6) / 1e6;
const said = (e) => String(e?.message ?? e);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const defaultSpawn = (o) => nodeSpawn(o.command, o.args, { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, signal: o.signal });
const defaultIsPidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };
const defaultProcessStart = async (pid) => (await processStarts([pid])).get(pid) ?? null;
const defaultKillPid = (pid) => { try { process.kill(pid, 'SIGKILL'); } catch { /* gone already */ } };
// Which Jarvis this is: the process that started the sidecar (the app's shell). The sidecar started again by the
// same shell is the same Jarvis; any other parent is another one.
const defaultLifetime = async () => ({ pid: process.ppid, startedAt: await defaultProcessStart(process.ppid).catch(() => null) });
const sameLife = (a, b) => !!a && !!b && a.pid === b.pid && identityOf(b.startedAt, { startedAt: a.startedAt }) === 'verified';

// The one gate. A lane leaves it only when it is retired.
const registry = new Map();
/** The lane, made if there is none. Whatever is passed when one exists is not used: there is one lane. */
export function getClaudeLane(deps = {}) {
  const have = registry.get(LANE_KEY);
  if (have) return have;
  const lane = createLane(deps, () => { if (registry.get(LANE_KEY) === lane) registry.delete(LANE_KEY); });
  registry.set(LANE_KEY, lane);
  return lane;
}
/** The lane if there is one, for whoever only looks (the observer, the card): looking never makes one. */
export const currentClaudeLane = () => registry.get(LANE_KEY) ?? null;

/**
 * deps: stateFile (the lane's record on disk), resolve() → { executable, loggedIn } or null (the local CLI), cwd,
 * system (the session's system prompt), catalog() → every tool the session is told about at its start (names and
 * schemas; each turn's own tools do the work; it may be a promise), model. Seams for tests: query, spawn, isPidAlive, processStart,
 * killPid, lifetime, now, deadWaitMs, interruptGraceMs. log(kind, data).
 */
function createLane(deps, unregister) {
  const d = { resolve: async () => null, cwd: process.cwd(), system: '', catalog: () => [], model: null, query: sdkQuery, spawn: defaultSpawn, isPidAlive: defaultIsPidAlive,
    processStart: defaultProcessStart, killPid: defaultKillPid, lifetime: defaultLifetime, now: () => Date.now(), log: () => {}, deadWaitMs: 5_000, interruptGraceMs: 5_000, ...deps };
  const log = (kind, data) => { try { d.log(kind, data); } catch { /* the log never breaks the lane */ } };

  let state = 'cold'; // cold | starting | idle | busy | dead | retired
  let session = null; // { sessionId, incarnation, openedAt, lifetime, started }: started once a process has run it
  let proc = null; // the live process: { q, input, bridge, child, pid, startedAt, model, stderr }
  let last = null; // the newest process of this lane that is on record: { pid, startedAt }
  let owed = null; // a lane on record that has not been retired yet: { lane, why }
  let starting = null, pumping = false, loaded = false;
  let active = null; // the turn on the wire
  // The items in progress, the one whose turn it is last: the operator's own message runs between a job's own turns,
  // so a job that stepped aside for it is still in progress underneath.
  const stack = [];
  const current = () => stack.at(-1) ?? null;
  const queue = [];
  let usage = zero(), rateLimit = null, lastError = null, closed = null;
  const listeners = new Set();
  const emit = (e) => { for (const fn of listeners) { try { fn(e); } catch (err) { log('claude_lane_error', { what: 'listener', error: said(err).slice(0, 160) }); } } };

  // ---------- on disk ----------
  const pending = () => [...stack, ...queue].filter((i) => i && i.persist !== false).map(({ id, text, requestedBy, enqueuedAt }) => ({ id, text, requestedBy, enqueuedAt }));
  function save() {
    if (!d.stateFile || !session) return;
    const record = { v: 1, key: LANE_KEY, lifetime: session.lifetime, openedAt: session.openedAt, sessionId: session.sessionId, incarnation: session.incarnation,
      process: proc?.pid ? { pid: proc.pid, startedAt: proc.startedAt ?? null } : last, closed, usage, rateLimit, pending: closed ? [] : pending() };
    try {
      fs.mkdirSync(path.dirname(d.stateFile), { recursive: true });
      const tmp = `${d.stateFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(record, null, 1), { mode: 0o600 });
      fs.renameSync(tmp, d.stateFile);
    } catch (e) { log('claude_lane_error', { what: 'state file', error: said(e).slice(0, 160) }); }
  }
  function readRecord() {
    try { const j = JSON.parse(fs.readFileSync(d.stateFile, 'utf8')); return j?.v === 1 && j.key === LANE_KEY && typeof j.sessionId === 'string' && j.sessionId ? j : null; } catch { return null; }
  }
  const laneOf = (s = session, p = proc ?? last) => (s ? { sessionId: s.sessionId, incarnation: s.incarnation, pid: p?.pid ?? null, startedAt: p?.startedAt ?? null, openedAt: s.openedAt, cwd: d.cwd } : null);
  const retireOwed = () => { if (!owed) return; const o = owed; owed = null; log('claude_lane', { event: 'retired', why: o.why, session: o.lane.sessionId.slice(0, 8), incarnation: o.lane.incarnation, pid: o.lane.pid }); emit({ type: 'retired', lane: o.lane, why: o.why }); };

  // What a sidecar before this one left: read once, when the lane first starts.
  function adopt(life) {
    loaded = true;
    const r = readRecord();
    if (!r || r.closed) return;
    const proc0 = Number.isInteger(r.process?.pid) ? { pid: r.process.pid, startedAt: Number.isFinite(r.process.startedAt) ? r.process.startedAt : null } : null;
    last = proc0;
    const old = { sessionId: r.sessionId, incarnation: r.incarnation ?? 1, pid: proc0?.pid ?? null, startedAt: proc0?.startedAt ?? null, openedAt: r.openedAt ?? null, cwd: d.cwd };
    if (sameLife(r.lifetime, life)) {
      // The same Jarvis: the session goes on, in a new process. What it was still to do comes back as text.
      session = { sessionId: r.sessionId, incarnation: r.incarnation ?? 1, openedAt: r.openedAt ?? d.now(), lifetime: life, started: true };
      usage = count(r.usage); rateLimit = r.rateLimit ?? null;
      owed = { lane: old, why: 'sidecar-restarted' };
      const back = (Array.isArray(r.pending) ? r.pending : []).filter((x) => x && typeof x.text === 'string' && x.text.trim())
        .map((x) => makeItem({ id: String(x.id ?? ''), text: x.text, requestedBy: String(x.requestedBy ?? 'unknown') }, Number.isFinite(x.enqueuedAt) ? x.enqueuedAt : d.now()).item);
      queue.unshift(...back);
    } else {
      // Another Jarvis left it open (it did not close cleanly): that session is over.
      owed = { lane: old, why: 'jarvis-ended-unclean' };
    }
  }

  // The process on record must be gone before another starts. Its number alone proves nothing: a dead process's
  // number is handed to a new one, so the start time decides whose it is.
  async function confirmDead() {
    const old = last;
    if (!old?.pid || !d.isPidAlive(old.pid)) return;
    const who = identityOf(await Promise.resolve(d.processStart(old.pid)).catch(() => null), { startedAt: old.startedAt });
    if (who === 'mismatch') return; // another program has the number now: ours is gone, and theirs is never touched
    if (who === 'verified') d.killPid(old.pid); // ours, left behind by a sidecar that died: ended, then waited for
    const t0 = Date.now();
    while (d.isPidAlive(old.pid)) {
      if (Date.now() - t0 > d.deadWaitMs) throw new Error(`The Claude Code process from before (pid ${old.pid}) is still running, so no second one is started. Reset the lane once it is gone.`);
      await sleep(20);
    }
  }

  // ---------- the process ----------
  function ensureProcess() {
    if (state === 'retired') return Promise.reject(new Error(`The Claude Code lane is closed (${closed?.why ?? 'retired'}).`));
    if (proc) return Promise.resolve();
    return (starting ??= startProcess().finally(() => { starting = null; }));
  }
  async function startProcess() {
    state = 'starting';
    try {
      const found = await d.resolve();
      if (!found?.executable) throw new Error(NOT_FOUND);
      if (!found.loggedIn) throw new Error(SIGNED_OUT);
      const life = await d.lifetime();
      if (!loaded) adopt(life);
      await confirmDead();
      if (state === 'retired') throw new Error('The Claude Code lane was closed while it was starting.');
      retireOwed(); // the old lane is off the record before the new process exists
      let resume = null;
      if (session?.started) { session.incarnation++; resume = session.sessionId; } else {
        session = { sessionId: crypto.randomUUID(), incarnation: 1, openedAt: d.now(), lifetime: life, started: false };
        usage = zero(); rateLimit = null;
      }
      closed = null; last = null;
      save(); // the session id is on disk before the process exists
      const catalog = (await d.catalog()) ?? [];

      const p = { input: new Channel(), pid: null, startedAt: null, child: null, model: d.model ?? null, mode: 'default', stderr: '', exited: false, cost: 0 };
      p.bridge = createToolBridge({ tools: proxies(catalog), signal: () => active?.abort.signal, onEvent: (e) => { if (active?.p === p) deliver(active, e); } });
      const options = laneSdkOptions({
        cwd: d.cwd, model: d.model, system: d.system, bridge: p.bridge, executable: found.executable, gate: laneGate(() => (active?.p === p ? active.item.own ?? null : null)), stderr: (x) => { p.stderr = (p.stderr + x).slice(-STDERR_TAIL_CHARS); },
        ...(resume ? { resume } : { sessionId: session.sessionId }),
        spawn: (o) => {
          const child = d.spawn(o);
          p.child = child; p.pid = child.pid ?? null;
          child.stderr?.on?.('data', (x) => { p.stderr = (p.stderr + x).slice(-STDERR_TAIL_CHARS); });
          child.once?.('exit', () => { p.exited = true; });
          return child;
        },
      });
      p.q = d.query({ prompt: p.input, options });
      proc = p; session.started = true;
      void read(p);
      const t0 = Date.now();
      while (p.pid == null && !p.exited && proc === p) { if (Date.now() - t0 > START_TIMEOUT_MS) throw new Error('Claude Code did not start in a minute.'); await sleep(5); }
      if (proc !== p) throw new Error(lastError || 'Claude Code stopped as it started.');
      // Its sign-in, asked before anything is sent to it.
      const account = await Promise.resolve(p.q.initializationResult?.()).then((r) => r?.account ?? null, () => null);
      if (account?.apiKeySource && !NOT_A_KEY.has(account.apiKeySource)) { refuse('metered-sign-in'); throw new Error(METERED); }
      p.startedAt = await Promise.resolve(d.processStart(p.pid)).catch(() => null);
      if (proc !== p) throw new Error(lastError || 'Claude Code stopped as it started.');
      last = { pid: p.pid, startedAt: p.startedAt };
      owed = { lane: laneOf(), why: 'process-gone' }; // whenever this one goes, it is retired before the next
      save();
      state = active ? 'busy' : 'idle';
      log('claude_lane', { event: resume ? 'resumed' : 'started', session: session.sessionId.slice(0, 8), incarnation: session.incarnation, pid: p.pid });
      emit({ type: 'registered', lane: laneOf() });
      emit({ type: 'state' });
    } catch (e) {
      if (state !== 'retired') { state = proc ? state : 'dead'; lastError = said(e); }
      throw e;
    }
  }
  // Every tool the session knows, each one running the tool of that name the turn in progress was given.
  const proxies = (catalog) => catalog.map((c) => ({
    ...c,
    execute: async (args, ctx) => {
      const own = active?.item.tools?.find((t) => t.name === c.name);
      if (!own) throw new Error(`${c.name} is not available for this turn.`);
      return own.execute(args, ctx);
    },
  }));

  async function read(p) {
    let error = null;
    try { for await (const m of p.q) onMessage(p, m); } catch (e) { error = e; }
    onGone(p, error);
  }
  function onMessage(p, m) {
    if (m?.type === 'system' && m.subtype === 'init') {
      if (m.apiKeySource && !NOT_A_KEY.has(m.apiKeySource)) return refuse('metered-sign-in');
      // Our own id is what it was started on; what it reports is what is true.
      if (session && typeof m.session_id === 'string' && m.session_id && m.session_id !== session.sessionId) {
        log('claude_lane', { event: 'session-id-changed', was: session.sessionId.slice(0, 8), now: m.session_id.slice(0, 8) });
        session.sessionId = m.session_id; owed = owed && { ...owed, lane: laneOf() }; save();
      }
      return;
    }
    if (m?.type === 'rate_limit_event') { rateLimit = { ...(m.rate_limit_info ?? {}), at: d.now() }; save(); emit({ type: 'state' }); return; }
    const t = active;
    if (!t || t.p !== p) return; // a turn nobody asked for (housekeeping of its own): never shown, never told
    if (m?.type === 'result') return endTurn(t, m);
    for (const e of t.mapper.handle(m)) deliver(t, e);
  }
  function deliver(t, e) {
    if (e.type === 'text_delta') t.said += e.text;
    else if (e.type === 'turn_end') {
      const u = e.usage ?? {};
      for (const total of [usage, t.item.usage, t.used]) {
        total.turns++; total.inputTokens += u.inputTokens ?? 0; total.outputTokens += u.outputTokens ?? 0; total.cacheRead += u.cacheRead ?? 0; total.cacheWrite += u.cacheWrite ?? 0;
      }
    }
    try { t.item.onEvent?.(e); } catch (err) { log('claude_lane_error', { what: 'item listener', error: said(err).slice(0, 160) }); }
  }
  function endTurn(t, m) {
    active = null;
    clearTimeout(t.grace);
    // The cost it reports is the process's running total (measured live, 3 Dec 2026), so a turn's own cost is what
    // that total grew by. A turn cut off by a crash never reports: its cost is not measured.
    if (typeof m.total_cost_usd === 'number') {
      const grew = Math.max(0, m.total_cost_usd - t.p.cost);
      t.p.cost = m.total_cost_usd;
      for (const total of [usage, t.item.usage, t.used]) total.costUsd = money(total.costUsd + grew);
    }
    save();
    // Which process of the lane the turn ran on goes with it, so the record lands on the right lane.
    emit({ type: 'usage', id: t.item.id, requestedBy: t.item.requestedBy, usage: { ...t.used }, total: { ...usage }, rateLimit, lane: laneOf(session, { pid: t.p.pid, startedAt: t.p.startedAt }), measuredCost: typeof m.total_cost_usd === 'number' });
    if (t.interrupted) { cut(t); return t.resolve({ aborted: true }); }
    const failed = m.subtype !== 'success' ? ((m.errors ?? []).join('\n') || t.mapper.syntheticError || `Claude Code stopped: ${m.subtype}`) : m.is_error ? (m.result || t.mapper.syntheticError || 'Claude Code request failed.') : null;
    if (failed) { lastError = String(failed).slice(0, 300); return t.resolve({ error: lastError }); }
    t.resolve({ text: typeof m.result === 'string' && m.result ? m.result : t.said });
  }
  // The process is gone: it exited, or its stream broke.
  function onGone(p, error) {
    if (proc !== p) return; // one already let go (a reset, a close)
    proc = null;
    last = { pid: p.pid, startedAt: p.startedAt };
    const why = said(error ?? p.stderr.trim().split(/\r?\n/).at(-1) ?? 'it exited').slice(0, 300);
    if (state !== 'retired') { state = 'dead'; lastError = `Claude Code stopped: ${why}`; }
    log('claude_lane', { event: 'process-gone', pid: p.pid, error: why.slice(0, 160) });
    try { p.input.end(); } catch { /* closed already */ }
    save();
    // Dead, and seen to be: its lane is retired now, not when the next one happens to start.
    if (!d.isPidAlive(p.pid)) retireOwed();
    emit({ type: 'state' });
    const t = active;
    if (t?.p === p) { active = null; clearTimeout(t.grace); cut(t); t.resolve(t.interrupted ? { aborted: true } : { crashed: true, error: lastError }); }
  }
  // A turn that ended before its tool calls did: each is closed in what the asker is handed, so calls and results
  // stay paired there.
  const cut = (t) => { try { t.mapper.pairDanglingToolCalls(CUT_NOTE); } catch { /* nothing to close */ } };
  // It may not run at all (a metered sign-in): closed for good, and said.
  function refuse(why) { lastError = METERED; retire(why); }

  // ---------- the queue ----------
  function makeItem({ id, text, content = null, attachments = null, requestedBy = 'unknown', tools = [], own = null, onEvent = null, onStart = null, followUp = null, model = null, persist = true, priority = false, messages = null } = {}, at = d.now()) {
    let settle;
    const done = new Promise((r) => { settle = r; });
    const item = { id: id || `q${crypto.randomBytes(4).toString('hex')}`, text: String(text ?? ''), content: Array.isArray(content) && content.length ? content : null, attachments, requestedBy: String(requestedBy), enqueuedAt: at, startedAt: null,
      tools, own, onEvent, onStart, followUp, model, persist, priority: !!priority, messages: Array.isArray(messages) ? messages : null, begun: false, crashes: 0, cancelled: false, usage: zero(), settle };
    return { item, done };
  }
  /** Work for the lane: the next turn of the one conversation, after what is already waiting. → { id, done } where
   *  done resolves (never rejects) { ok, text, usage } or { ok: false, error, aborted? }. text: its words; or content:
   *  its words and pictures as parts. tools: which of Jarvis's
   *  tools this turn may use. own: { access: 'edit' | 'full', guard(name, input, hookInput) → a reason to refuse, or
   *  null } gives the turn Claude Code's own tools at that access; left out, it has Jarvis's tools only. onStart(): its turn has come (once). onEvent(e): its own turn as it runs. followUp({ text }) → more text for another turn of this same item
   *  before anyone else's, or null. persist: false keeps it off disk (its owner has its own way back after a restart).
   *  priority: the operator's own message. It goes ahead of what is waiting and before a job's own next turn, and
   *  never into a turn in progress. messages: an array the turn's own messages (what was said, each tool call and
   *  its result) are added to. */
  function enqueue(o) {
    const { item, done } = makeItem(o);
    if (state === 'retired') { item.settle({ ok: false, error: `The Claude Code lane is closed (${closed?.why ?? 'retired'}).` }); return { id: item.id, done }; }
    if (item.priority) { let i = 0; while (i < queue.length && queue[i].priority) i++; queue.splice(i, 0, item); } else queue.push(item);
    save();
    emit({ type: 'state' });
    void pump();
    return { id: item.id, done };
  }
  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (queue.length && state !== 'retired') await runOne(queue.shift());
    } finally {
      pumping = false;
      if (state === 'busy') state = 'idle';
      emit({ type: 'state' });
    }
  }
  // One item from its first turn to its last, told how it ended.
  async function runOne(item) {
    stack.push(item); item.startedAt = d.now();
    let r;
    try { await ensureProcess(); r = item.cancelled ? { ok: false, aborted: true, error: 'Stopped.' } : await runItem(item); } catch (e) { r = { ok: false, error: said(e) }; }
    const i = stack.lastIndexOf(item);
    if (i >= 0) stack.splice(i, 1);
    // Whoever asked is told now, so the lane says what is true now: with nothing left to do it is idle.
    if (!stack.length && !queue.length && state === 'busy') state = 'idle';
    if (!r.ok && !r.aborted) lastError = r.error;
    item.settle({ ...r, usage: { ...item.usage } });
    save();
  }
  // One item: its turn, a second try after a crash, and any follow-up turns it asks for, before the next item. What
  // the operator said meanwhile goes before each of its follow-up turns.
  async function runItem(item) {
    let words = item.content ?? (item.attachments?.length ? [{ type: 'text', text: item.text }, ...item.attachments] : item.text), note = false;
    for (let follows = 0; ;) {
      const r = await turn(item, note ? withNote(words) : words);
      if (r.crashed) {
        if (++item.crashes >= 2) return { ok: false, error: TWICE };
        await ensureProcess();
        note = true;
        continue;
      }
      note = false;
      if (r.aborted) return { ok: false, aborted: true, error: 'Stopped.' };
      if (r.error) return { ok: false, error: r.error };
      let more = null;
      if (item.followUp && follows < MAX_FOLLOW_UPS) { try { more = await item.followUp({ text: r.text }); } catch (e) { log('claude_lane_error', { what: 'follow-up', error: said(e).slice(0, 160) }); } }
      if (typeof more !== 'string' || !more.trim() || item.cancelled) return { ok: true, text: r.text };
      while (!item.priority && queue[0]?.priority && state !== 'retired') await runOne(queue.shift());
      if (item.cancelled) return { ok: false, aborted: true, error: 'Stopped.' }; // stopped while it stood aside
      words = more; follows++;
    }
  }
  function turn(item, words) {
    return new Promise((resolve) => {
      const p = proc;
      if (!p) return resolve({ crashed: true, error: lastError || 'Claude Code is not running.' });
      const t = { item, p, resolve, said: '', used: zero(), interrupted: false, grace: null, abort: new AbortController() };
      t.mapper = new SdkMessageMapper({ messages: item.messages ?? [], takeResult: (id) => p.bridge.takeResult(id) });
      active = t;
      state = 'busy';
      emit({ type: 'state' });
      const send = () => {
        if (active !== t) return;
        if (!item.begun) { item.begun = true; try { item.onStart?.(); } catch (err) { log('claude_lane_error', { what: 'item start', error: said(err).slice(0, 160) }); } }
        p.input.push(toSdkUserMessage(toSdkUserContent(words)));
      };
      // The model this item asked for and the permission its turn runs with are set on the live session: never a
      // reason for another process. The mode is the turn's own (laneMode), so one run's access is gone with its turn.
      const mode = laneMode(item.own);
      const setUp = async () => {
        if (item.model && item.model !== p.model && p.q.setModel) { await p.q.setModel(item.model); p.model = item.model; }
        if (mode !== p.mode && p.q.setPermissionMode) { await p.q.setPermissionMode(mode); p.mode = mode; }
      };
      // A mode that could not be set is never guessed at: the turn is not sent with more than it was given.
      setUp().then(send, (e) => { if (active === t) { active = null; resolve({ error: `Claude Code would not take this turn's settings: ${said(e).slice(0, 200)}` }); } });
    });
  }
  /** Stops an item: the turn in progress is interrupted (the session stays), one still waiting leaves the queue.
   *  With no id: the turn in progress. → whether there was something to stop. */
  function interrupt(id) {
    const t = active;
    if (t && (id == null || t.item.id === id)) {
      if (t.interrupted) return true;
      t.interrupted = true; t.item.cancelled = true;
      t.abort.abort();
      Promise.resolve(t.p.q.interrupt?.()).catch(() => {});
      // It never answered the interrupt: it hangs. Its process is ended, and replaced when there is work again.
      t.grace = setTimeout(() => { try { t.p.child?.kill('SIGKILL'); } catch { /* gone */ } }, d.interruptGraceMs);
      t.grace.unref?.();
      return true;
    }
    if (id == null) return false;
    // In progress with no turn of its own on the wire: its process is still starting, or it stood aside for the
    // operator's message. It takes no further turn.
    const held = stack.find((x) => x.id === id);
    if (held) { held.cancelled = true; return true; }
    const i = queue.findIndex((x) => x.id === id);
    if (i < 0) return false;
    const [x] = queue.splice(i, 1);
    x.settle({ ok: false, aborted: true, error: 'Stopped before it started.' });
    save();
    emit({ type: 'state' });
    return true;
  }

  // ---------- the lane's own end ----------
  function letGo(p) {
    if (!p) return;
    try { p.input.end(); } catch { /* closed already */ }
    try { p.q.close?.(); } catch { /* closed already */ }
    try { p.child?.kill(); } catch { /* gone */ }
  }
  /** Jarvis is closing (or the lane may not run): the state file is closed, the lane is retired, its process ends.
   *  What must be on record is done before this returns, so it is safe in a quit handler. A retired lane is over:
   *  the next getClaudeLane makes a new one, with a new session. */
  function retire(why = 'jarvis-closed') {
    if (state === 'retired') return Promise.resolve();
    const p = proc, t = active;
    state = 'retired';
    closed = { at: d.now(), why: String(why) };
    save();
    if (owed) { owed = { ...owed, why: String(why) }; retireOwed(); }
    unregister();
    proc = null; active = null;
    if (p) last = { pid: p.pid, startedAt: p.startedAt };
    for (const x of queue.splice(0)) x.settle({ ok: false, error: `The Claude Code lane closed (${why}).` });
    if (t) { clearTimeout(t.grace); cut(t); t.resolve({ aborted: true }); }
    letGo(p);
    log('claude_lane', { event: 'closed', why: String(why) });
    emit({ type: 'state' });
    return Promise.resolve();
  }
  /** The operator's reset: the session on record is retired, its process is ended and confirmed dead, and a new
   *  session starts. What is waiting in the queue runs in the new one; the turn in progress is stopped. */
  async function reset({ by = 'operator' } = {}) {
    if (state === 'retired') throw new Error('The Claude Code lane is closed.');
    await starting?.catch(() => {});
    const p = proc, t = active, why = `${by}-reset`;
    if (owed) owed = { ...owed, why }; else if (session) owed = { lane: laneOf(), why };
    retireOwed();
    proc = null; active = null;
    if (p) last = { pid: p.pid, startedAt: p.startedAt };
    if (session) { closed = { at: d.now(), why }; save(); }
    session = null; usage = zero(); rateLimit = null; lastError = null; state = 'dead';
    if (t) { clearTimeout(t.grace); t.interrupted = true; cut(t); t.resolve({ aborted: true }); }
    letGo(p);
    await ensureProcess();
    if (!pumping && !active) state = 'idle';
    void pump();
  }

  const view = () => ({
    key: LANE_KEY, state, sessionId: session?.sessionId ?? null, incarnation: session?.incarnation ?? 0, pid: proc?.pid ?? null, processStartedAt: proc?.startedAt ?? null,
    openedAt: session?.openedAt ?? null, uptimeMs: session ? Math.max(0, d.now() - session.openedAt) : 0,
    current: current() ? { id: current().id, requestedBy: current().requestedBy, enqueuedAt: current().enqueuedAt, startedAt: current().startedAt } : null,
    queue: queue.map(({ id, requestedBy, enqueuedAt }) => ({ id, requestedBy, enqueuedAt })),
    usage: { ...usage }, rateLimit: rateLimit ? { ...rateLimit } : null, lastError, closed: closed ? { ...closed } : null,
  });

  return {
    key: LANE_KEY, enqueue, interrupt, retire, reset, view,
    /** Starts the process if there is none (and runs what a sidecar before this one left waiting). */
    start: async () => { await ensureProcess(); void pump(); },
    /** The process and session this lane owns now, for the observer (lanes.mjs): null with none on record. */
    owned: () => (state === 'retired' || !session || !(proc ?? last) ? null : { ...laneOf(), alive: !!proc, state }),
    /** fn({ type: 'registered' | 'retired' | 'state' | 'usage', ... }) → a function that stops it. */
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
  };
}

// ---------- the chat on the lane ----------
// The operator talks with the same session that does the jobs: their message is a turn of it, ahead of what waits
// (enqueue's priority). The session holds the conversation, so only the new message is sent, the way the Devin chat
// does it (devin.mjs DevinChatAgent). A session that does not hold this conversation yet (a new Jarvis run, or another
// chat picked in Jarvis) is told how to be Jarvis and what was said before, once.
const MAX_SEED_CHARS = 400_000;
const CHAT_WAIT_BEAT_MS = 20_000;
// What the lane's session holds of the chat: { lane: its session id, key: the conversation, count, anchor }. Kept
// across rebuilds of the agent (a changed setting rebuilds it), as the Devin chat keeps its link.
let chatSeen = null;
/** Forgets what the session was told of the chat (tests). */
export function forgetLaneChat() { chatSeen = null; }
/** The model a turn asks the lane for. Fast mode is not asked of a subscription: there it is billed as extra usage
 *  credits, never as plan usage (gg-core's model notes), so a "-fast" pick runs as the model it is a mode of. */
export const laneModel = (m) => (typeof m === 'string' && m ? m.replace(/-fast$/, '') : null);
const CHAT_TOOLS = {
  full: 'the "gg" tools and your own tools (files and commands)',
  edit: 'the "gg" tools and your own file tools (commands are off)',
  none: 'only the "gg" tools: your own built-in tools are refused here',
};
/** The line every chat message starts with. It says which tools the message has, each time: what a session is told
 *  once is not believed later (live, 4 Dec 2026: told once that its tools were off, it never used them again). */
export const laneChatMark = (who, access) => `(${who} is talking to you in the Jarvis chat. This is not a job. For this message you have ${CHAT_TOOLS[access] ?? CHAT_TOOLS.none}.)`;
/** What the operator's own message may use of Claude Code's own tools: { access, guard } for laneGate, or null for
 *  Jarvis's tools only. setting: "full" (also when it is not set: the operator's rule), "edit" (files, no commands)
 *  or "none"; anything else is not understood and gives the least. The guard is Jarvis's hard blocks (ccguard.mjs),
 *  asked about every call, with the folder the call runs in. readOnly() → the locked folders, as they are now. */
export function laneChatOwn({ setting, home, cwd, readOnly = () => [] }) {
  const s = setting === undefined || setting === null ? 'full' : String(setting).trim().toLowerCase();
  const access = s === 'full' || s === 'edit' ? s : null;
  if (!access) return null;
  return { access, guard: (name, input, hookInput) => guardClaudeTool(name, input, { home, cwd: typeof hookInput?.cwd === 'string' && hookInput.cwd ? hookInput.cwd : cwd, project: cwd, access, readOnly: readOnly() ?? [] }) };
}
const chatIntro = (who, another) => `Note from Jarvis, the app running you: ${another ? `a new conversation with ${who} starts here in Jarvis's chat (the one before it is closed)` : `${who} talks with you here in Jarvis's chat`}, in this same session. Each of their messages starts with a line that says so. In those messages you are Jarvis: follow the instructions below. The jobs Jarvis hands you in between stay separate jobs, with their own rules.`;
const waitingFor = (by) => (String(by ?? '').startsWith('agent:') ? 'a job' : 'another turn');

/** Which road a chat takes: 'devin', 'claude-lane' (a turn of the lane's one session), 'claude-code' (a Claude Code
 *  process of the chat's own, after Sign in with Claude) or 'api'. laneChat: the lane is on and the chat may use it.
 *  local: Claude Code on this computer ({ executable, loggedIn } or null). cc: the chat's own Claude Code route. */
export function chatRoute({ provider, devin = false, laneChat = false, local = null, cc = null }) {
  if (devin) return 'devin';
  if (provider === 'anthropic' && laneChat && local?.executable && local.loggedIn) return 'claude-lane';
  return cc ? 'claude-code' : 'api';
}
/** What counts as signed in with Claude for a side call or a background agent: Jarvis's own Sign in with Claude
 *  (marker, with the Claude Code Jarvis keeps: bundled); else, with the lane on, Claude Code signed in on this
 *  computer. → { executable, local? } or null (never a key). */
export function claudeSignIn({ provider, marker = false, bundled = null, laneOn = false, local = null }) {
  if (provider !== 'anthropic') return null;
  if (marker) return { executable: bundled };
  return laneOn && local?.executable && local.loggedIn ? { executable: local.executable, local: true } : null;
}

/**
 * The chat's agent on the lane: prompt(content) → AgentStream, getMessages(), setSignal(), warm(). Options: lane() →
 * the lane, model, system, priorMessages, tools (the chat's own, run for its turn), own ({ access, guard } gives its
 * turn Claude Code's own tools, or null), signal, transformContext, sessionKey (the conversation), userName.
 * Stop takes a waiting message out of the queue, or interrupts its turn; the session stays either way.
 */
export class ClaudeLaneChatAgent {
  #running = false;
  constructor(options) {
    this.options = options;
    this.messages = [...(options.system ? [{ role: 'system', content: options.system }] : []), ...(options.priorMessages ?? [])];
  }
  get running() { return this.#running; }
  /** The session holds the conversation and is sent only the new message: the tokens it reports are its own prompt
   *  and history, so the chat measures how full its own copy is itself (sidekick's compaction meter). */
  get ownsContext() { return true; }
  getMessages() { return [...this.messages]; }
  setSignal(signal) { this.options = { ...this.options, signal }; }
  steer() {}
  /** Starts the lane's process now, so the first message does not wait for it (they started talking or typing). */
  warm() { if (!this.#running) Promise.resolve().then(() => this.options.lane().start()).catch(() => {}); }
  prompt(content) {
    if (this.#running) throw new Error('Agent is already running');
    this.#running = true;
    this.messages.push({ role: 'user', content });
    return new AgentStream(this.#run(), () => { this.#running = false; });
  }
  async *#run() {
    const o = this.options, lane = o.lane(), who = o.userName ?? 'The user', key = o.sessionKey ?? null;
    const access = o.own?.access === 'full' || o.own?.access === 'edit' ? o.own.access : 'none';
    const history = this.messages.filter((m) => m.role !== 'system');
    let tail = history.length;
    while (tail > 0 && history[tail - 1].role === 'user') tail--; // from here on: what they said and nobody answered
    const laneSession = lane.view().sessionId;
    // Does the lane's session hold this conversation, and exactly up to where?
    const held = chatSeen && laneSession && chatSeen.lane === laneSession && chatSeen.key === key ? chatSeen : null;
    const inStep = !!held && held.count > 0 && held.count < history.length && fingerprint(history[held.count - 1]) === held.anchor;
    const from = inStep ? Math.max(tail, held.count) : tail; // their words it has not been sent yet
    const lead = [];
    if (!held) {
      const before = history.slice(0, tail);
      lead.push(chatIntro(who, !!chatSeen && chatSeen.lane === laneSession), o.system ?? '', before.length ? renderTranscript(before, MAX_SEED_CHARS) : '');
    } else if (inStep && held.count < from) {
      // Turns it never saw (another model answered them meanwhile): told once, before the new message.
      lead.push(`(Said in this conversation since your last turn in it, and answered by another model:)\n${renderTranscript(history.slice(held.count, from), MAX_SEED_CHARS)}`);
    }
    // Held, but our copy no longer lines up with it (old turns were folded into a summary, or trimmed): the session
    // has the conversation itself, so nothing is told again.
    lead.push(laneChatMark(who, access));
    // The live block and trimming apply to what's sent, not to the saved history.
    const sent = o.transformContext ? await o.transformContext(this.messages, {}) : this.messages;
    const n = Math.max(1, history.length - from);
    const words = sent.slice(-n).filter((m) => m.role === 'user').flatMap((m) => (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content));
    const content = [{ type: 'text', text: `${lead.filter(Boolean).join('\n\n')}\n` }, ...words];

    const events = new Channel(), said = [];
    let started = false, result = null;
    const job = lane.enqueue({
      content, requestedBy: 'chat', priority: true, persist: false, tools: o.tools ?? [], own: o.own ?? null, model: laneModel(o.model), messages: said,
      onStart: () => { started = true; },
      onEvent: (e) => events.push({ e }),
    });
    const stop = () => { try { lane.interrupt(job.id); } catch { /* the lane is gone: its end settles the item */ } };
    void job.done.then((r) => { result = r; events.push({ end: true }); });
    const signal = o.signal;
    if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
    // Another turn has the session: said, so the wait is not taken for silence, and kept alive (sidekick's stall watch).
    const ahead = lane.view().current;
    if (ahead && ahead.id !== job.id && !signal?.aborted) yield { type: 'thinking_delta', text: `Claude Code is busy with ${waitingFor(ahead.requestedBy)}; your message is next.\n` };
    const beat = setInterval(() => { if (!started) events.push({ e: { type: 'lane_wait' } }); }, o.waitBeatMs ?? CHAT_WAIT_BEAT_MS);
    beat.unref?.();
    try {
      for await (const x of events) {
        if (x.end) break;
        if (!signal?.aborted) yield x.e;
      }
    } finally {
      clearInterval(beat);
      signal?.removeEventListener('abort', stop);
      if (!result) stop(); // whoever was reading left: the turn is not left running for nobody
      events.end();
      this.messages.push(...said);
      if (started) {
        const now = this.messages.filter((m) => m.role !== 'system');
        chatSeen = { lane: lane.view().sessionId ?? laneSession, key, count: now.length, anchor: fingerprint(now.at(-1)) };
      }
    }
    if (!result.ok && !result.aborted) throw new Error(result.error || 'Claude Code request failed.');
    const u = result.usage ?? {};
    const totalUsage = { inputTokens: u.inputTokens ?? 0, outputTokens: u.outputTokens ?? 0, ...(u.cacheRead ? { cacheRead: u.cacheRead } : {}), ...(u.cacheWrite ? { cacheWrite: u.cacheWrite } : {}) };
    yield { type: 'agent_done', totalTurns: u.turns ?? 0, totalUsage, ...(u.costUsd ? { costUsd: u.costUsd } : {}) };
    return { message: said.findLast((m) => m.role === 'assistant') ?? { role: 'assistant', content: [] }, totalTurns: u.turns ?? 0, totalUsage };
  }
}

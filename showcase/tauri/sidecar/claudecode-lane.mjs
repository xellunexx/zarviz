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
import { Channel, SdkMessageMapper, createToolBridge, laneGate, laneMode, laneSdkOptions, toSdkUserContent, toSdkUserMessage } from './claudecode.mjs';
import { identityOf, processStarts } from './procident.mjs';

export const LANE_KEY = 'claude-code';
export const NOT_FOUND = 'Claude Code CLI not found. Install Claude Code (it puts claude on your PATH).';
export const SIGNED_OUT = 'Claude Code is signed out. Run claude auth login in a terminal.';
export const METERED = 'Claude Code is signed in with an API key, which is billed per use. The lane runs only on a Claude subscription sign-in: run claude auth login.';
const CRASH_NOTE = '(Note from Jarvis, the app running you: your process stopped while you were working on this, and was started again. Check what is already done, then carry on.)';
const TWICE = 'Claude Code stopped twice while working on this, so it was not tried a third time.';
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
  let current = null, active = null; // the item whose turn it is; its turn on the wire
  const queue = [];
  let usage = zero(), rateLimit = null, lastError = null, closed = null;
  const listeners = new Set();
  const emit = (e) => { for (const fn of listeners) { try { fn(e); } catch (err) { log('claude_lane_error', { what: 'listener', error: said(err).slice(0, 160) }); } } };

  // ---------- on disk ----------
  const pending = () => [current, ...queue].filter((i) => i && i.persist !== false).map(({ id, text, requestedBy, enqueuedAt }) => ({ id, text, requestedBy, enqueuedAt }));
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
    if (t.interrupted) return t.resolve({ aborted: true });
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
    if (t?.p === p) { active = null; clearTimeout(t.grace); t.resolve(t.interrupted ? { aborted: true } : { crashed: true, error: lastError }); }
  }
  // It may not run at all (a metered sign-in): closed for good, and said.
  function refuse(why) { lastError = METERED; retire(why); }

  // ---------- the queue ----------
  function makeItem({ id, text, attachments = null, requestedBy = 'unknown', tools = [], own = null, onEvent = null, onStart = null, followUp = null, model = null, persist = true } = {}, at = d.now()) {
    let settle;
    const done = new Promise((r) => { settle = r; });
    const item = { id: id || `q${crypto.randomBytes(4).toString('hex')}`, text: String(text ?? ''), attachments, requestedBy: String(requestedBy), enqueuedAt: at, startedAt: null,
      tools, own, onEvent, onStart, followUp, model, persist, begun: false, crashes: 0, cancelled: false, usage: zero(), settle };
    return { item, done };
  }
  /** Work for the lane: the next turn of the one conversation, after what is already waiting. → { id, done } where
   *  done resolves (never rejects) { ok, text, usage } or { ok: false, error, aborted? }. tools: which of Jarvis's
   *  tools this turn may use. own: { access: 'edit' | 'full', guard(name, input, hookInput) → a reason to refuse, or
   *  null } gives the turn Claude Code's own tools at that access; left out, it has Jarvis's tools only. onStart(): its turn has come (once). onEvent(e): its own turn as it runs. followUp({ text }) → more text for another turn of this same item
   *  before anyone else's, or null. persist: false keeps it off disk (its owner has its own way back after a restart). */
  function enqueue(o) {
    const { item, done } = makeItem(o);
    if (state === 'retired') { item.settle({ ok: false, error: `The Claude Code lane is closed (${closed?.why ?? 'retired'}).` }); return { id: item.id, done }; }
    queue.push(item);
    save();
    emit({ type: 'state' });
    void pump();
    return { id: item.id, done };
  }
  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (queue.length && state !== 'retired') {
        const item = queue.shift();
        current = item; item.startedAt = d.now();
        let r;
        try { await ensureProcess(); r = item.cancelled ? { ok: false, aborted: true, error: 'Stopped.' } : await runItem(item); } catch (e) { r = { ok: false, error: said(e) }; }
        current = null;
        if (!r.ok && !r.aborted) lastError = r.error;
        item.settle({ ...r, usage: { ...item.usage } });
        save();
      }
    } finally {
      pumping = false; current = null;
      if (state === 'busy') state = 'idle';
      emit({ type: 'state' });
    }
  }
  // One item: its turn, a second try after a crash, and any follow-up turns it asks for, before the next item.
  async function runItem(item) {
    let text = item.text, attachments = item.attachments, note = false;
    for (let follows = 0; ;) {
      const r = await turn(item, note ? `${CRASH_NOTE}\n\n${text}` : text, attachments);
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
      text = more; attachments = null; follows++;
    }
  }
  function turn(item, text, attachments) {
    return new Promise((resolve) => {
      const p = proc;
      if (!p) return resolve({ crashed: true, error: lastError || 'Claude Code is not running.' });
      const t = { item, p, resolve, said: '', used: zero(), interrupted: false, grace: null, abort: new AbortController() };
      t.mapper = new SdkMessageMapper({ messages: [], takeResult: (id) => p.bridge.takeResult(id) });
      active = t;
      state = 'busy';
      emit({ type: 'state' });
      const send = () => {
        if (active !== t) return;
        if (!item.begun) { item.begun = true; try { item.onStart?.(); } catch (err) { log('claude_lane_error', { what: 'item start', error: said(err).slice(0, 160) }); } }
        p.input.push(toSdkUserMessage(toSdkUserContent(attachments?.length ? [{ type: 'text', text }, ...attachments] : text)));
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
    if (current?.id === id) { current.cancelled = true; return true; } // its process is still starting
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
    if (t) { clearTimeout(t.grace); t.resolve({ aborted: true }); }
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
    if (t) { clearTimeout(t.grace); t.interrupted = true; t.resolve({ aborted: true }); }
    letGo(p);
    await ensureProcess();
    if (!pumping && !active) state = 'idle';
    void pump();
  }

  const view = () => ({
    key: LANE_KEY, state, sessionId: session?.sessionId ?? null, incarnation: session?.incarnation ?? 0, pid: proc?.pid ?? null, processStartedAt: proc?.startedAt ?? null,
    openedAt: session?.openedAt ?? null, uptimeMs: session ? Math.max(0, d.now() - session.openedAt) : 0,
    current: current ? { id: current.id, requestedBy: current.requestedBy, enqueuedAt: current.enqueuedAt, startedAt: current.startedAt } : null,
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

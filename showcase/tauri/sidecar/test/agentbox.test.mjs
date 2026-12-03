// Running-agents box UI (showcase/jarvis/agent-box.js) + attachment to the active-screen thought/status bar
// (showcase/jarvis/notch.js): zero clutter at 0 active agents, collapsed vs expanded states, selectable rows,
// movable within sensible screen bounds with persisted position, blinking attention indicator until acknowledged,
// surface policy registration, and sidecar control messages. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const SURFACE_SRC = fs.readFileSync(new URL('../../../jarvis/surface.js', import.meta.url), 'utf8');
const NOTCH_SRC = fs.readFileSync(new URL('../../../jarvis/notch.js', import.meta.url), 'utf8');
const BOX_SRC = fs.readFileSync(new URL('../../../jarvis/agent-box.js', import.meta.url), 'utf8');
// The process card both agent cards draw (process-card.js), and the agents' corner (agent-home.js), which is loaded
// on the stand-in page only where a test asks for it (home: true).
const CARD_SRC = fs.readFileSync(new URL('../../../jarvis/process-card.js', import.meta.url), 'utf8');
const HOME_SRC = fs.readFileSync(new URL('../../../jarvis/agent-home.js', import.meta.url), 'utf8');

const noop = () => {};
// Values made inside a vm context have that context's prototypes: compared as plain data.
const plain = (v) => JSON.parse(JSON.stringify(v));

function createDomPage({ storage = new Map(), width = 1440, height = 900, safe = { top: 30, right: 0, bottom: 48, left: 0 }, home = false } = {}) {
  const allNodes = [], timers = [], rafs = [];
  function makeNode(tag) {
    const attrs = {}, kids = [], listeners = {};
    const node = {
      tagName: tag.toUpperCase(),
      attrs,
      dataset: {},
      style: { set: [], setProperty(k, v) { this.set.push([k, v]); } },
      _style: { position: 'fixed', display: 'block', visibility: 'visible', opacity: '1' },
      textContent: '',
      hidden: false,
      disabled: false,
      tabIndex: -1,
      isConnected: true,
      width: 0,
      height: 0,
      offsetWidth: 420,
      offsetHeight: 280,
      scrollWidth: 0,
      scrollHeight: 0,
      scrollTop: 0,
      clientHeight: 0,
      rect: { left: 500, top: 44, width: 420, height: 280 },
      get className() { return [...this.classList.set].join(' '); },
      set className(v) { this.classList.set = new Set(String(v).split(/\s+/).filter(Boolean)); },
      classList: {
        set: new Set(),
        add(...c) { c.forEach((x) => this.set.add(x)); },
        remove(...c) { c.forEach((x) => this.set.delete(x)); },
        contains(c) { return this.set.has(c); },
        toggle(c, on) { if (on ?? !this.set.has(c)) this.set.add(c); else this.set.delete(c); return this.set.has(c); },
      },
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return attrs[k] ?? null; },
      getBoundingClientRect() { const r = this.rect; return { ...r, right: r.left + r.width, bottom: r.top + r.height }; },
      appendChild(c) { kids.push(c); c.parentElement = node; return c; },
      append(...c) { for (const x of c) { if (typeof x === 'object' && x) { kids.push(x); x.parentElement = node; } } },
      prepend(...c) { for (const x of c.reverse()) { if (typeof x === 'object' && x) { kids.unshift(x); x.parentElement = node; } } },
      replaceChildren(...c) { kids.length = 0; for (const x of c) { if (typeof x === 'object' && x) { kids.push(x); x.parentElement = node; } } },
      get children() { return kids; },
      querySelector(sel) {
        const cls = sel.startsWith('.') ? sel.slice(1) : null;
        const found = [];
        const walk = (n) => {
          for (const ch of n.children) {
            if (cls && ch.classList?.contains(cls)) found.push(ch);
            walk(ch);
          }
        };
        walk(node);
        if (found[0]) return found[0];
        // For notch.js template strings that assign innerHTML (not parsed in stub), return a cached child node by selector.
        node._stub ??= {};
        if (!node._stub[sel]) {
          const s = makeNode('div');
          if (cls) s.classList.add(cls);
          node._stub[sel] = s;
        }
        return node._stub[sel];
      },
      querySelectorAll(sel) {
        const out = [];
        const attrMatch = /^\[data-([a-z-]+)\]$/.exec(sel);
        const cls = sel.startsWith('.') ? sel.slice(1) : null;
        const walk = (n) => {
          for (const ch of n.children) {
            if (cls && ch.classList?.contains(cls)) out.push(ch);
            if (attrMatch) {
              const camel = attrMatch[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
              if (camel in ch.dataset) out.push(ch);
            }
            walk(ch);
          }
        };
        walk(node);
        return out;
      },
      contains(other) { return other === node || kids.some((k) => k.contains?.(other)); },
      closest: () => null,
      addEventListener(t, f) { (listeners[t] ??= []).push(f); },
      fire(t, ev = {}) { (listeners[t] ?? []).forEach((f) => f({ button: 0, pointerId: 1, stopPropagation: noop, preventDefault: noop, target: node, currentTarget: node, ...ev })); },
      animate: () => ({ cancel: noop }),
      getAnimations: () => [],
      getContext: () => new Proxy({}, { get: () => noop }),
      setPointerCapture: noop,
      remove: noop,
    };
    allNodes.push(node);
    return node;
  }

  const head = makeNode('head');
  const body = makeNode('body');
  const document = { head, body, documentElement: makeNode('html'), createElement: makeNode, addEventListener: noop, fonts: null };
  const localStorage = storage && {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)); },
    removeItem: (k) => { storage.delete(k); },
  };
  const sent = [], copied = [];
  const window = {
    Jarvis: {
      opacity: 1,
      safe: { ...safe },
      wake: noop,
      send: (m) => sent.push(JSON.parse(JSON.stringify(m))),
      copyText: (t) => copied.push(String(t)),
    },
  };
  const ctx = {
    window, document, Math, Map, Set, Array, Object, String, Number, Error, JSON, Date, performance,
    innerWidth: width, innerHeight: height, devicePixelRatio: 2, localStorage,
    matchMedia: () => ({ matches: true, addEventListener: noop }),
    addEventListener: noop,
    requestAnimationFrame: (f) => { rafs.push(f); return rafs.length; },
    cancelAnimationFrame: noop,
    setTimeout: (f) => { timers.push(f); return 0; },
    clearTimeout: noop,
    setInterval: () => ({ unref: noop }),
    clearInterval: noop,
    getComputedStyle: (e) => ({ ...e._style, getPropertyValue: () => '' }),
  };
  // The order desktop.html loads them in.
  vm.runInNewContext(SURFACE_SRC, ctx);
  vm.runInNewContext(CARD_SRC, ctx);
  if (home) vm.runInNewContext(HOME_SRC, ctx);
  vm.runInNewContext(NOTCH_SRC, ctx);
  vm.runInNewContext(BOX_SRC, ctx);
  const R = ctx.window.Jarvis;
  if (home) R.agentHome.send = R.send;
  const capsule = allNodes.find((n) => n.classList.contains('nc'));
  const boxEl = allNodes.find((n) => n.classList.contains('agb'));
  const frames = (n = 3) => { for (let i = 0; i < n; i++) rafs.splice(0).forEach((f) => f(0)); };
  // Every node made so far that carries a class, oldest first.
  const byClass = (cls) => allNodes.filter((n) => n.classList.contains(cls));
  return { R, capsule, boxEl, sent, copied, storage, frames, timers, byClass };
}

function makeSnapshot({ agents = [], notifications = [], dashboard = { available: true, mode: 'live', liveRunning: true, dataUpdatedAt: 1000 } } = {}) {
  const unread = notifications.filter((n) => !n.acknowledged);
  const activeCount = agents.filter((a) => a.active).length;
  const attentionCount = agents.filter((a) => a.needsAttention || (a.unreadEventIds?.length ?? 0) > 0).length;
  return {
    kind: 'agent_monitor',
    now: 1_700_000_000_000,
    summary: {
      activeCount,
      attentionCount,
      unreadCount: unread.length,
      totalCount: agents.length,
      highestSeverity: unread.some((n) => n.severity === 'error') ? 'error' : unread.some((n) => n.severity === 'warn') ? 'warn' : unread.length ? 'info' : null,
      compactText: activeCount > 0 && unread.length > 0 ? `${activeCount} active · ${unread.length} alert${unread.length === 1 ? '' : 's'}` : activeCount > 0 ? `${activeCount} active` : unread.length > 0 ? `${unread.length} alert` : 'No active agents',
    },
    dashboard,
    agents,
    notifications,
  };
}

// ---------- 1. Pure UI state mapping & zero-clutter checks ----------
{
  const window = { Jarvis: {} };
  const bare = { window, Math, Number, String, Array, Object };
  vm.runInNewContext(CARD_SRC, bare);
  vm.runInNewContext(BOX_SRC, bare);
  const derive = window.Jarvis.agentBoxDeriveView;
  const place = window.Jarvis.agentBoxPlace;

  // Zero active agents, zero alerts -> completely hidden (zero clutter)
  const emptyView = derive(makeSnapshot(), { expanded: false, notchEnabled: true, notchOpen: true });
  assert.equal(emptyView.visible, false);
  assert.equal(emptyView.mode, 'hidden');
  assert.equal(emptyView.blinking, false);
  assert.equal(emptyView.badgeText, '');

  const emptyClassic = derive(makeSnapshot(), { expanded: false, notchEnabled: false, notchOpen: false });
  assert.equal(emptyClassic.visible, false);
  assert.equal(emptyClassic.mode, 'hidden');

  // Active + unread alert in capsule mode -> capsule hosts collapsed affordance (no duplicate collapsed bar)
  const activeSnap = makeSnapshot({
    agents: [
      { id: 'r1', source: 'external', name: 'Antigravity CLI', lane: 'external · agy', state: 'running', active: true, needsAttention: false, elapsedMs: 42_000, latestActivity: 'Running tests', unreadEventIds: [] },
      { id: 'r2', source: 'external', name: 'Devin CLI', lane: 'external · devin', state: 'blocked', active: true, needsAttention: true, attentionKind: 'blocked', attentionSeverity: 'warn', elapsedMs: 130_000, latestActivity: 'Waiting for key', unreadEventIds: ['e1'] },
    ],
    notifications: [
      { id: 'e1', agentId: 'r2', agentName: 'Devin CLI', kind: 'blocked', severity: 'warn', summary: 'Devin blocked', evidence: 'Waiting for key', acknowledged: false },
    ],
  });
  const capCollapsed = derive(activeSnap, { expanded: false, notchEnabled: true, notchOpen: true });
  assert.equal(capCollapsed.mode, 'hidden', 'capsule pill carries collapsed button when open');
  assert.equal(capCollapsed.blinking, true);
  assert.equal(capCollapsed.badgeText, 'Agents 2 · !1');
  assert.equal(capCollapsed.selectedId, 'r2', 'auto-selects highest-priority alerted agent');

  // Same snapshot in Classic mode -> shows compact collapsed bar
  const classicCollapsed = derive(activeSnap, { expanded: false, notchEnabled: false, notchOpen: false });
  assert.equal(classicCollapsed.visible, true);
  assert.equal(classicCollapsed.mode, 'collapsed');
  assert.equal(classicCollapsed.blinking, true);

  // Expanded -> shows full box, respects explicit user selection
  const expandedView = derive(activeSnap, { expanded: true, selectedId: 'r1', notchEnabled: true, notchOpen: true });
  assert.equal(expandedView.visible, true);
  assert.equal(expandedView.mode, 'expanded');
  assert.equal(expandedView.selectedId, 'r1');

  // Placement clamping within sensible screen bounds
  const clampedHigh = place({ size: [420, 320], userPos: [5000, 5000], safe: { top: 30, right: 0, bottom: 48, left: 0 }, view: [1440, 900] });
  assert.deepEqual(Array.from(clampedHigh), [1440 - 420 - 8, 900 - 48 - 320 - 8], 'clamped inside right/bottom safe edges');
  const clampedLow = place({ size: [420, 320], userPos: [-500, -500], safe: { top: 30, right: 0, bottom: 48, left: 10 }, view: [1440, 900] });
  assert.deepEqual(Array.from(clampedLow), [18, 38], 'clamped inside left/top safe edges');
  const anchoredBelow = place({ size: [420, 300], anchor: { left: 500, top: 40, right: 940, bottom: 80, width: 440, height: 40, docked: null }, safe: { top: 0, right: 0, bottom: 0, left: 0 }, view: [1440, 900] });
  assert.deepEqual(Array.from(anchoredBelow), [510, 90], 'anchored centered right beneath top capsule status bar');
  const anchoredRight = place({ size: [420, 300], anchor: { left: 1394, top: 200, right: 1434, bottom: 520, width: 40, height: 320, docked: 'right' }, safe: { top: 0, right: 0, bottom: 0, left: 0 }, view: [1440, 900] });
  assert.deepEqual(Array.from(anchoredRight), [1394 - 420 - 10, 200], 'anchored beside right-docked upright capsule');
}

// ---------- 2. DOM integration with notch.js (thought/status bar), surface policy, selection, drag, ack ----------
{
  const store = new Map();
  const p = createDomPage({ storage: store });
  const { R, capsule, boxEl, sent, copied } = p;

  // Registered under surface.js policy
  assert.ok(R.surface.get('agent-box'), 'agent-box registered with surface.js');
  assert.equal(R.surface.get('agent-box').opacity, 'css');
  assert.equal(R.surface.get('agent-box').move, true);

  // Capsule mode enabled
  R.notch.enabled = true;
  const zeroSnap = makeSnapshot();
  R.notch.setAgentMonitor(zeroSnap);
  R.agentBox.setSnapshot(zeroSnap);
  p.frames();
  assert.equal(capsule.querySelector('.nc-rbtn-agents').hidden, true, 'zero agents: thought/status bar button stays hidden');
  assert.equal(boxEl.classList.contains('on'), false, 'zero agents: box stays hidden');
  assert.equal(R.agentBoxHit(600, 100), false, 'hidden box does not capture clicks');
  assert.equal(R.agentBoxRect(), null);

  // Incoming active + quota alert snapshot -> capsule opens with blinking attention button!
  const snap1 = makeSnapshot({
    agents: [
      { id: 'run-ok', source: 'external', name: 'Antigravity CLI', lane: 'external · agy', state: 'running', active: true, needsAttention: false, elapsedMs: 65_000, latestActivity: 'Running test suite', stdoutTail: ['Running test suite'], stderrTail: [], canOpenFolder: true, unreadEventIds: [] },
      { id: 'run-quota', source: 'external', name: 'Codex CLI', lane: 'external · codex', state: 'quota', active: true, needsAttention: true, attentionKind: 'quota', attentionSeverity: 'warn', elapsedMs: 140_000, latestActivity: 'HTTP 429 rate limit exceeded', evidence: 'HTTP 429 rate limit exceeded', stderrTail: ['HTTP 429 rate limit exceeded'], stdoutTail: [], canOpenFolder: true, unreadEventIds: ['evt-q1'] },
    ],
    notifications: [
      { id: 'evt-q1', agentId: 'run-quota', agentName: 'Codex CLI', kind: 'quota', severity: 'warn', summary: 'Codex CLI hit quota/rate limit', evidence: 'HTTP 429 rate limit exceeded', acknowledged: false },
    ],
  });
  R.notch.setAgentMonitor(snap1);
  R.agentBox.setSnapshot(snap1);
  p.frames();

  assert.equal(R.notch.active, true, 'active/alerted agents wake the capsule thought/status bar');
  assert.equal(capsule.classList.contains('has-alert'), true, 'capsule blinks/highlights on unread alert');
  const rbtnAgents = capsule.querySelector('.nc-rbtn-agents');
  assert.equal(rbtnAgents.hidden, false);
  assert.equal(rbtnAgents.textContent, 'Agents 2 · !1');
  assert.equal(rbtnAgents.classList.contains('has-alert'), true, 'Agents button on status bar blinks');
  assert.equal(boxEl.classList.contains('on'), false, 'collapsed in capsule mode until clicked');

  // Clicking the attached Agents button on the thought/status bar opens the Running Agents Box!
  rbtnAgents.fire('click');
  assert.equal(R.agentBox.isExpanded, true);
  assert.equal(boxEl.classList.contains('on'), true);
  assert.equal(boxEl.classList.contains('expanded'), true);
  assert.equal(boxEl.classList.contains('has-alert'), true);
  assert.equal(R.agentBox.selectedId, 'run-quota', 'auto-selects alerted agent');
  assert.equal(R.agentBoxHit(550, 100), true, 'visible box takes clicks inside its bounds');
  assert.equal(R.agentBoxHit(10, 10), false, 'clicks outside pass through');

  // Selectable rows: clicking run-ok selects it and updates inspector
  const rows = boxEl.querySelectorAll('.agb-row');
  assert.equal(rows.length, 2);
  const okRow = rows.find((r) => r.dataset.id === 'run-ok');
  okRow.fire('click');
  assert.equal(R.agentBox.selectedId, 'run-ok');
  assert.equal(boxEl.querySelectorAll('.agb-row').find((r) => r.dataset.id === 'run-ok').getAttribute('aria-selected'), 'true');

  // Copy button copies selected agent summary via Jarvis.copyText
  boxEl.querySelector('.agb-copy').fire('click');
  assert.equal(copied.length, 1);
  assert.match(copied[0], /Antigravity CLI/);

  // Dashboard button requests sidecar to open refreshing HTML dashboard
  boxEl.querySelector('.agb-dash').fire('click');
  assert.deepEqual(sent.at(-1), { type: 'agent_monitor_open', kind: 'dashboard' });

  // Ack all button sends agent_monitor_ack
  boxEl.querySelector('.agb-ack-all').fire('click');
  assert.deepEqual(sent.at(-1), { type: 'agent_monitor_ack', all: true });

  // After sidecar pushes acknowledged snapshot -> blinking stops everywhere!
  const snapAcked = makeSnapshot({
    agents: [
      { ...snap1.agents[0] },
      { ...snap1.agents[1], unreadEventIds: [] },
    ],
    notifications: [{ ...snap1.notifications[0], acknowledged: true }],
  });
  R.notch.setAgentMonitor(snapAcked);
  R.agentBox.setSnapshot(snapAcked);
  p.frames();
  assert.equal(capsule.classList.contains('has-alert'), false, 'capsule stops blinking after ack');
  assert.equal(rbtnAgents.classList.contains('has-alert'), false, 'status bar button stops blinking after ack');
  assert.equal(rbtnAgents.textContent, 'Agents 2');
  assert.equal(boxEl.classList.contains('has-alert'), false, 'box stops blinking after ack');

  // Dragging moves box and saves position in localStorage; double-click resets it
  const head = boxEl.querySelector('.agb-head');
  head.fire('pointerdown', { pointerId: 3, clientX: 520, clientY: 60 });
  head.fire('pointermove', { pointerId: 3, clientX: 720, clientY: 220 });
  head.fire('pointerup', { pointerId: 3, clientX: 720, clientY: 220 });
  assert.ok(store.has('jarvis.agentBox.pos'), 'dragged position saved');
  const savedPos = JSON.parse(store.get('jarvis.agentBox.pos'));
  assert.ok(Array.isArray(savedPos) && savedPos.length === 2);
  head.fire('dblclick', {});
  assert.equal(store.has('jarvis.agentBox.pos'), false, 'double-click resets saved position');

  // Collapse button folds box cleanly; switching to Classic mode shows compact collapsed bar while agents run
  boxEl.querySelector('.agb-min').fire('click');
  assert.equal(R.agentBox.isExpanded, false);
  assert.equal(boxEl.classList.contains('on'), false, 'hidden in capsule mode while collapsed');
  R.notch.enabled = false;
  R.notch.close();
  R.agentBox.sync();
  assert.equal(boxEl.classList.contains('on'), true, 'Classic mode shows compact collapsed bar while agents run');
  assert.equal(boxEl.classList.contains('collapsed'), true);

  // Zero active + zero alerts again -> disappears cleanly in Classic mode too!
  R.notch.setAgentMonitor(zeroSnap);
  R.agentBox.setSnapshot(zeroSnap);
  assert.equal(boxEl.classList.contains('on'), false, 'zero clutter when all agents finish and alerts are acknowledged');

  console.log('agentbox tests: passed');
}

// ---------- 3. The process card: its rules and its content, without a page ----------
{
  const window = { Jarvis: {} };
  vm.runInNewContext(CARD_SRC, { window });
  const C = window.Jarvis.processCard;

  // What counts as failed: ended, and painted red (failed or timed out). Nothing still alive, nothing merely waiting.
  const ended = { id: 'x', name: 'X', lane: 'internal · Scout', active: false };
  assert.equal(C.isFailed({ ...ended, state: 'failed' }), true);
  assert.equal(C.isFailed({ ...ended, state: 'failed', attentionKind: 'timeout' }), true, 'timed out');
  assert.equal(C.isFailed({ ...ended, state: 'stale', attentionKind: 'timeout' }), true, 'timed out, whatever its state reads');
  assert.equal(C.isFailed({ ...ended, state: 'running', attentionKind: 'timeout', active: true }), false, 'still running: never failed');
  assert.equal(C.isRed({ ...ended, state: 'running', attentionKind: 'timeout', active: true }), true, 'though it is painted red');
  for (const state of ['running', 'waiting', 'blocked', 'stale', 'quota', 'finished', 'stopped']) assert.equal(C.isFailed({ ...ended, state }), false, state);
  assert.equal(C.isFailed(null), false);

  // How a state and a time read (the box's own words, kept).
  assert.equal(C.stateLabel({ state: 'waiting' }), 'Needs OK');
  assert.equal(C.stateLabel({ state: 'failed', attentionKind: 'timeout' }), 'Timed out');
  assert.equal(C.formatElapsed(65_000), '1m 05s');
  assert.equal(C.formatElapsed(3_900_000), '1h 05m');
  assert.equal(C.liveElapsed({ active: true, elapsedMs: 10_000 }, 1000, 4000), 13_000, 'a live one counts on from the picture');
  assert.equal(C.liveElapsed({ active: false, elapsedMs: 10_000 }, 1000, 4000), 10_000, 'an ended one stands still');

  // One content for both cards; the corner leaves out only the buttons its row already has.
  const full = {
    id: 'a57m', source: 'internal', name: 'Verify hardening', lane: 'internal · Builder', state: 'waiting', active: true, model: 'swe', effort: 'max',
    projectDir: 'C:\\work\\x', askQuestion: 'Run the tests?', latestActivity: 'Waiting', stderrTail: ['e1'], stdoutTail: ['o1', 'o2'],
    canAnswer: true, canStop: true, canOpenFolder: true, unreadEventIds: ['e9'],
  };
  const inBox = C.model(full, { host: 'box', elapsedMs: 65_000 }), inHome = C.model(full, { host: 'home', elapsedMs: 65_000 });
  assert.deepEqual(plain(inBox.actions), ['ack', 'allow', 'deny', 'stop', 'folder', 'copy']);
  assert.deepEqual(plain(inHome.actions), ['ack', 'folder', 'copy'], 'the row already has Stop and the two answers');
  for (const k of ['id', 'title', 'elapsed', 'evidence']) assert.equal(inHome[k], inBox[k], `${k} is the same in both cards`);
  assert.deepEqual(plain(inHome.chips), plain(inBox.chips), 'the same chips');
  assert.equal(inBox.title, 'Verify hardening · Needs OK');
  assert.equal(inBox.elapsed, '1m 05s');
  assert.deepEqual(plain(inBox.chips).map((c) => c.text), ['internal · Builder', 'id: a57m', 'model: swe max', 'C:\\work\\x']);
  assert.equal(inBox.evidence, 'Question: Run the tests?\nLatest: Waiting\n--- stderr ---\ne1\n--- stdout ---\no1\no2');
  // An outside run offers the dashboard where there is one; a process with nothing to say says so.
  const outside = { id: 'run-1', source: 'external', name: 'Devin CLI', lane: 'external · devin', state: 'failed', active: false, exitCode: 3, evidence: 'exit 3', latestActivity: 'exit 3', canOpenFolder: true };
  assert.deepEqual(plain(C.model(outside, { host: 'box', dashboard: true }).actions), ['folder', 'dashboard', 'copy']);
  assert.deepEqual(plain(C.model(outside, { host: 'box', dashboard: false }).actions), ['folder', 'copy']);
  assert.ok(plain(C.model(outside, { host: 'box' }).chips).some((c) => c.text === 'exit: 3'));
  const quiet = C.model({ id: 'q', name: 'Quiet', lane: 'internal · Scout', state: 'running', active: true }, { host: 'home' });
  assert.equal(quiet.evidence, 'Waiting for activity…');
  assert.equal(quiet.elapsed, '', 'no time known: none shown');
  assert.deepEqual(plain(quiet.actions), ['copy']);
  assert.equal(C.model(null), null);
  // A run that ended on a limit that passes by itself (3 Dec): failed and retryable, with a Retry that is the
  // operator's own press — "Retry at HH:MM" (off) until the limit resets, then "Retry now". Never offered twice.
  const resetAt = new Date(2026, 11, 3, 9, 36, 0).getTime();
  const burst = { ...outside, id: 'devin-x', attentionKind: 'throttled', retryable: true, canRetry: true, retryAt: resetAt, retryReady: false };
  assert.equal(C.stateLabel(burst), 'Failed · retryable');
  const early = C.model(burst, { host: 'home' });
  assert.ok(plain(early.actions).includes('retry'), 'the home card keeps Retry');
  assert.equal(early.retryLabel, 'Retry at 09:36');
  assert.equal(early.retryReady, false);
  assert.equal(C.model({ ...burst, retryReady: true }, { host: 'box' }).retryLabel, 'Retry now');
  const done = C.model({ ...burst, canRetry: false, retriedAs: 'devin-20261203-093700-abcde' }, { host: 'box' });
  assert.ok(!plain(done.actions).includes('retry'));
  assert.match(done.evidence, /Retried as devin-20261203-093700-abcde/);
  assert.match(C.model({ ...burst, canRetry: false, retryReady: false, retryNote: 'Already retried as y.' }).evidence, /Retry: Already retried as y\./);
  assert.match(C.model({ ...burst, source: 'internal', canRetry: false }).evidence, /Retryable after 09:36: ask Jarvis to run it again/);
  assert.equal(C.stateLabel({ state: 'throttled' }), 'Throttled (passes by itself)');
  // Usage as measured, or plainly not measured.
  assert.ok(plain(C.model({ ...quiet, id: 'u', usage: { turns: 1, in: 109327, out: 114, unmeasuredTurns: 0, completeness: 'complete' } }).chips).some((c) => c.text === 'turns 1 · in 109k · out 114'));
  assert.ok(plain(C.model({ ...quiet, id: 'u2', usage: { turns: 1, in: 900, out: 10, unmeasuredTurns: 1, completeness: 'partial' } }).chips).some((c) => c.text === 'turns 1 · in 900 · out 10 · 1 turn unmeasured'));
  assert.ok(plain(C.model({ ...quiet, id: 'u3', usage: { turns: 0, in: 0, out: 0, unmeasuredTurns: 1, completeness: 'unmeasured' } }).chips).some((c) => c.text === 'usage: not measured'));
  // Copy details: what the card says, as text.
  assert.equal(C.copyText(outside, 5000), 'Devin CLI (external · devin) — Failed · 5s\nEvidence: exit 3');

  console.log('agentbox tests (process card): passed');
}

// ---------- 4. Hide failed, and the folded corner, in the box's view (no page) ----------
{
  const window = { Jarvis: {} };
  const bare = { window };
  vm.runInNewContext(CARD_SRC, bare);
  vm.runInNewContext(BOX_SRC, bare);
  const derive = window.Jarvis.agentBoxDeriveView, C = window.Jarvis.processCard;
  const ids = (rows) => Array.from(rows, (a) => a.id);
  const run = (id, more = {}) => ({ id, source: 'internal', name: id, lane: 'internal · Scout', state: 'running', active: true, needsAttention: false, elapsedMs: 1000, unreadEventIds: [], ...more });
  const dead = (id, more = {}) => run(id, { state: 'failed', active: false, needsAttention: true, attentionKind: 'failed', attentionSeverity: 'error', ...more });
  const agents = [
    run('r1'), run('r2'), dead('f1'), dead('f2', { attentionKind: 'timeout' }),
    run('s1', { state: 'stopped', active: false }), run('b1', { state: 'blocked', needsAttention: true, attentionKind: 'blocked' }),
    run('t1', { attentionKind: 'timeout', needsAttention: true }),
  ];
  const snap = makeSnapshot({ agents });

  // Off: everything is listed, and the switch is offered because something failed.
  const shown = derive(snap, { expanded: true });
  assert.deepEqual(ids(shown.rows), ['r1', 'r2', 'f1', 'f2', 's1', 'b1', 't1']);
  assert.deepEqual([shown.hideFailed, shown.hiddenFailedCount, shown.canHideFailed, shown.totalCount, shown.attentionCount], [false, 0, true, 7, 4]);
  assert.equal(shown.switchText, 'Hide failed');
  assert.equal(shown.hiddenNote, '');

  // On: the failed and the timed out leave the list in every tab, the tabs count what is listed, a line says how many.
  const hid = derive(snap, { expanded: true, hideFailed: true });
  assert.deepEqual(ids(hid.rows), ['r1', 'r2', 's1', 'b1', 't1'], 'stopped, blocked and a running one that looks timed out all stay');
  assert.deepEqual([hid.hideFailed, hid.hiddenFailedCount, hid.totalCount, hid.activeCount, hid.attentionCount], [true, 2, 5, 4, 2]);
  assert.equal(hid.switchText, 'Show failed (2)');
  assert.equal(hid.hiddenNote, '2 failed processes hidden. Nothing was removed.');
  for (const a of agents.filter((a) => !ids(hid.rows).includes(a.id))) assert.ok(C.isRed(a) && !a.active, `${a.id}: every hidden one has ended and is one the box paints red`);
  assert.deepEqual(ids(derive(snap, { expanded: true, hideFailed: true, filter: 'attention' }).rows), ['b1', 't1']);
  assert.deepEqual(ids(derive(snap, { expanded: true, hideFailed: true, filter: 'active' }).rows), ['r1', 'r2', 'b1', 't1']);
  assert.equal(snap.agents.length, 7, 'nothing is taken out of the picture itself');

  // The selection moves off a hidden one; only an alert's click shows a hidden process's card, and its row stays out.
  assert.notEqual(derive(snap, { expanded: true, hideFailed: true, selectedId: 'f1' }).selectedId, 'f1');
  const asked = derive(snap, { expanded: true, hideFailed: true, selectedId: 'r1', shownHiddenId: 'f1' });
  assert.equal(asked.selectedId, 'f1');
  assert.equal(asked.selectedAgent.id, 'f1');
  assert.ok(!ids(asked.rows).includes('f1'));
  assert.equal(derive(snap, { expanded: true, hideFailed: false, selectedId: 'r1', shownHiddenId: 'f1' }).selectedId, 'r1', 'with the switch off there is nothing hidden to show');

  // A list that is empty only because of the switch says so.
  const onlyFailed = derive(makeSnapshot({ agents: [dead('f1'), dead('f2')] }), { expanded: true, hideFailed: true });
  assert.equal(onlyFailed.rows.length, 0);
  assert.equal(onlyFailed.emptyText, 'Only failed processes here, and they are hidden.');
  assert.equal(derive(makeSnapshot({ agents: [dead('f1')] }), { expanded: true, hideFailed: true }).hiddenNote, '1 failed process hidden. Nothing was removed.');
  assert.equal(derive(makeSnapshot({ agents: [run('r1'), run('r2')] }), { expanded: true, filter: 'attention' }).emptyText, 'No agents in this filter.');
  assert.equal(derive(makeSnapshot(), { expanded: true }).emptyText, 'No active agents.');

  // The switch can always be reached: offered with one failed process, and kept while it is on with nothing failed.
  const oneFailed = derive(makeSnapshot({ agents: [dead('f1')] }), { expanded: true });
  assert.deepEqual([oneFailed.canHideFailed, oneFailed.showTabs], [true, true]);
  const onButNone = derive(makeSnapshot({ agents: [run('r1')] }), { expanded: true, hideFailed: true });
  assert.deepEqual([onButNone.canHideFailed, onButNone.showTabs, onButNone.hiddenFailedCount, onButNone.switchText], [true, true, 0, 'Show failed (0)']);
  const plainOne = derive(makeSnapshot({ agents: [run('r1')] }), { expanded: true });
  assert.deepEqual([plainOne.canHideFailed, plainOne.showTabs], [false, false], 'one healthy agent: no tab row, as before');
  assert.equal(derive(makeSnapshot({ agents: [run('r1'), run('r2')] }), { expanded: true }).showTabs, true, 'two rows: the tabs, as before');

  // The folded corner: with the bar off and nothing active, the box's folded bar stays as the way back.
  const idle = makeSnapshot();
  const foldedClassic = derive(idle, { expanded: false, notchEnabled: false, notchOpen: false, homeFolded: true });
  assert.deepEqual([foldedClassic.visible, foldedClassic.mode, foldedClassic.compactText], [true, 'collapsed', 'Agents card folded away']);
  assert.equal(derive(idle, { expanded: false, notchEnabled: false, notchOpen: false, homeFolded: false }).mode, 'hidden', 'not folded: nothing, as before');
  assert.equal(derive(idle, { expanded: false, notchEnabled: true, notchOpen: true, homeFolded: true }).mode, 'hidden', 'bar open: its button is the way back');
  assert.equal(derive(snap, { expanded: false, notchEnabled: false, notchOpen: false, homeFolded: true }).compactText, snap.summary.compactText, 'with agents active the bar says what it says today');

  console.log('agentbox tests (hide failed, folded corner): passed');
}

const runAgent = (id, more = {}) => ({ id, source: 'internal', name: id, lane: 'internal · Scout', state: 'running', active: true, needsAttention: false, elapsedMs: 1000, unreadEventIds: [], ...more });
const deadAgent = (id, more = {}) => runAgent(id, { state: 'failed', active: false, needsAttention: true, attentionKind: 'failed', attentionSeverity: 'error', ...more });
const texts = (root, sel) => root.querySelectorAll(sel).map((n) => n.textContent);

// ---------- 5. The box on the page: the process card in its detail pane, and the Hide failed switch ----------
{
  const store = new Map();
  const p = createDomPage({ storage: store });
  const { R, boxEl, sent, copied } = p;
  R.notch.enabled = true;
  const feed = (s) => { R.notch.setAgentMonitor(s); R.agentBox.setSnapshot(s); p.frames(); };
  const rowIds = () => boxEl.querySelectorAll('.agb-row').map((r) => r.dataset.id);
  const rowOf = (id) => boxEl.querySelectorAll('.agb-row').find((r) => r.dataset.id === id);
  const snap = makeSnapshot({
    agents: [
      runAgent('r1', { name: 'Reviewer', canStop: true, canOpenFolder: true, latestActivity: 'Probing' }),
      deadAgent('f1', { name: 'Builder', attentionKind: 'timeout', evidence: 'Took longer than 30 minutes', latestActivity: 'Took longer than 30 minutes', unreadEventIds: ['e1'], canOpenFolder: true }),
      deadAgent('f2', { name: 'Scout' }),
    ],
    notifications: [{ id: 'e1', agentId: 'f1', agentName: 'Builder', kind: 'timeout', severity: 'error', summary: 'Builder timed out', evidence: 'Took longer than 30 minutes', acknowledged: false }],
  });
  feed(snap);
  R.agentBox.open();
  assert.ok(boxEl.classList.contains('pcard-vars'), 'the box takes the palette it shares with the corner');
  assert.deepEqual(rowIds(), ['r1', 'f1', 'f2']);

  // The detail pane is the process card.
  const detail = boxEl.querySelector('.agb-detail');
  assert.equal(R.agentBox.selectedId, 'f1', 'the alerted one is selected');
  assert.ok(detail.classList.contains('pcard'), 'the detail pane holds the process card');
  assert.equal(detail.querySelector('.pcard-title').textContent, 'Builder · Timed out');
  assert.deepEqual(texts(detail, '.pcard-chip'), ['internal · Scout', 'id: f1']);
  assert.equal(detail.querySelector('.pcard-evidence').textContent, 'Latest: Took longer than 30 minutes');
  assert.deepEqual(texts(detail, '.pcard-btn'), ['Acknowledge', 'Open folder', 'Copy details']);
  detail.querySelector('.pcard-ack').fire('click');
  assert.deepEqual(sent.at(-1), { type: 'agent_monitor_ack', agentId: 'f1' });

  // A picture that says the same leaves the card alone (what is selected in it stays selected); a new line redraws it.
  rowOf('r1').fire('click');
  assert.deepEqual(texts(detail, '.pcard-btn'), ['Stop', 'Open folder', 'Copy details']);
  const lines = detail.querySelector('.pcard-evidence');
  feed(snap);
  assert.equal(detail.querySelector('.pcard-evidence'), lines, 'same words: the same node');
  feed(makeSnapshot({ agents: [{ ...snap.agents[0], latestActivity: 'Probing more' }, snap.agents[1], snap.agents[2]], notifications: snap.notifications }));
  assert.notEqual(detail.querySelector('.pcard-evidence'), lines);
  assert.equal(detail.querySelector('.pcard-evidence').textContent, 'Latest: Probing more');
  // The lines box opens on a click (or a key), to be read in full; it has no scrollbar of its own. It stays open
  // through new pictures of the same process, and is folded again for another process.
  const linesBox = () => detail.querySelector('.pcard-evidence');
  assert.deepEqual([linesBox().getAttribute('role'), linesBox().tabIndex, linesBox().getAttribute('aria-expanded'), linesBox().classList.contains('open')], ['button', 0, 'false', false]);
  linesBox().fire('click');
  assert.deepEqual([linesBox().getAttribute('aria-expanded'), linesBox().classList.contains('open')], ['true', true]);
  feed(makeSnapshot({ agents: [{ ...snap.agents[0], latestActivity: 'Probing still more' }, snap.agents[1], snap.agents[2]], notifications: snap.notifications }));
  assert.deepEqual([linesBox().textContent, linesBox().classList.contains('open')], ['Latest: Probing still more', true], 'redrawn with new words, still open');
  linesBox().fire('keydown', { key: 'Enter' });
  assert.equal(linesBox().getAttribute('aria-expanded'), 'false');
  linesBox().fire('keydown', { key: ' ' });
  assert.equal(linesBox().getAttribute('aria-expanded'), 'true');
  rowOf('f2').fire('click');
  assert.equal(linesBox().getAttribute('aria-expanded'), 'false', 'another process: folded again');
  rowOf('r1').fire('click');
  assert.equal(linesBox().getAttribute('aria-expanded'), 'false');
  // Nothing in the card is squeezed when its place is short: the parts keep their height and the card scrolls whole.
  assert.match(CARD_SRC, /\.pcard > \* \{ flex: none; \}/, 'the parts of the card do not shrink');
  assert.match(CARD_SRC, /\.pcard-evidence \{[^}]*overflow: hidden;/, 'the lines box has no scrollbar of its own');
  assert.match(CARD_SRC, /\.pcard-evidence\.open \{ max-height: none; \}/, 'open, it shows every line');
  // Stop asks first, as it did.
  detail.querySelector('.pcard-stop').fire('click');
  assert.equal(detail.querySelector('.pcard-stop').textContent, 'Confirm stop');
  assert.ok(!sent.some((m) => m.type === 'agent_stop'), 'one press stops nothing');
  detail.querySelector('.pcard-stop').fire('click');
  assert.deepEqual(sent.at(-1), { type: 'agent_stop', id: 'r1' });
  detail.querySelector('.pcard-copy').fire('click');
  assert.match(copied.at(-1), /^Reviewer \(internal · Scout\) — Running · /);
  feed(snap);

  // The switch: offered because something failed; one press and the failed leave the list, counted and remembered.
  const sw = boxEl.querySelector('.agb-hide'), tabs = boxEl.querySelector('.agb-tabs'), note = boxEl.querySelector('.agb-hidden-note');
  assert.deepEqual([sw.hidden, sw.textContent, tabs.hidden, note.hidden], [false, 'Hide failed', false, true]);
  sw.fire('click');
  assert.deepEqual(rowIds(), ['r1']);
  assert.deepEqual([sw.textContent, sw.getAttribute('aria-pressed'), store.get('jarvis.agentBox.hideFailed')], ['Show failed (2)', 'true', '1']);
  assert.deepEqual([note.hidden, note.textContent], [false, '2 failed processes hidden. Nothing was removed.']);
  assert.deepEqual(texts(boxEl, '.agb-tab'), ['All (1)', 'Active (1)', 'Attention (0)']);

  // A failure is still announced while failed ones are hidden, and its alert opens its card; its row stays out.
  assert.equal(boxEl.classList.contains('has-alert'), true, 'the box still flashes for the unread failure');
  const alerts = boxEl.querySelectorAll('.agb-alert-item');
  assert.equal(alerts.length, 1);
  alerts[0].fire('click');
  assert.equal(R.agentBox.selectedId, 'f1');
  assert.equal(detail.querySelector('.pcard-title').textContent, 'Builder · Timed out');
  assert.deepEqual(rowIds(), ['r1']);
  rowOf('r1').fire('click');
  assert.equal(R.agentBox.selectedId, 'r1', 'a click on a row goes back to the list');

  // Nothing listed because of the switch: the list says why, the switch is still there, Copy says what is hidden.
  feed(makeSnapshot({ agents: [snap.agents[1], snap.agents[2]], notifications: [{ ...snap.notifications[0], acknowledged: true }] }));
  assert.deepEqual(rowIds(), []);
  assert.equal(boxEl.querySelector('.agb-empty').textContent, 'Only failed processes here, and they are hidden.');
  assert.deepEqual([sw.hidden, tabs.hidden], [false, false]);
  boxEl.querySelector('.agb-copy').fire('click');
  assert.equal(copied.at(-1), '(2 failed processes hidden)');

  // Remembered: the next launch starts with the switch on. Switched off, they are all back and nothing is kept.
  const p2 = createDomPage({ storage: store });
  p2.R.notch.enabled = true;
  p2.R.notch.setAgentMonitor(snap); p2.R.agentBox.setSnapshot(snap); p2.frames();
  p2.R.agentBox.open();
  const rows2 = () => p2.boxEl.querySelectorAll('.agb-row').map((r) => r.dataset.id);
  assert.deepEqual(rows2(), ['r1'], 'on at launch');
  p2.boxEl.querySelector('.agb-hide').fire('click');
  assert.deepEqual(rows2(), ['r1', 'f1', 'f2']);
  assert.equal(store.has('jarvis.agentBox.hideFailed'), false);
  assert.equal(p2.boxEl.querySelector('.agb-hidden-note').hidden, true);

  // Nothing failed and the switch off: no switch on screen.
  feed(makeSnapshot({ agents: [runAgent('r1'), runAgent('r2')] }));
  sw.fire('click');
  assert.deepEqual([sw.hidden, sw.textContent, tabs.hidden], [true, 'Hide failed', false]);

  console.log('agentbox tests (box on the page): passed');
}

// ---------- 6. The agents' corner on the page: a row opens the process card; it folds into the Jarvis bar and back ----------
{
  const store = new Map();
  const p = createDomPage({ storage: store, home: true });
  const { R, capsule, boxEl, sent } = p;
  R.notch.enabled = true;
  const feed = (s) => { R.notch.setAgentMonitor(s); R.agentBox.setSnapshot(s); R.agentHome.setMonitor(s); p.frames(); };
  const snap = makeSnapshot({
    agents: [
      runAgent('a1', { name: 'Re-review', lane: 'internal · Reviewer', model: 'swe', latestActivity: 'Probing the shared lane', canStop: true, canOpenFolder: true }),
      runAgent('a2', { name: 'Inventory', state: 'waiting', needsAttention: true, attentionKind: 'blocked', askQuestion: 'Run it?', canAnswer: true, canStop: true }),
    ],
  });
  feed(snap);
  R.agentHome.event({ type: 'update', agent: { id: 'a1', title: 'Re-review', state: 'working', step: 'Probing' } });
  R.agentHome.event({ type: 'ask', agent: { id: 'a2', title: 'Inventory', state: 'waiting', ask: { question: 'Run it?' } } });
  p.frames();
  const col = p.byClass('ah-col')[0], rbtn = capsule.querySelector('.nc-rbtn-agents');
  const line = (id) => p.byClass('ah-line').find((l) => l.dataset.id === id);
  const card = (id) => p.byClass('ah-card').find((c) => c.dataset.id === id);
  assert.deepEqual([R.agentHome.folded, R.agentHome.hasContent, R.agentHome.openId], [false, true, null]);
  assert.equal(R.homeHit(550, 100), true, 'the corner takes clicks where it is drawn');
  assert.equal(R.homeRects().length, 1);
  assert.equal(rbtn.textContent, 'Agents 2');

  // A click on a row opens its process card under it; the row's own buttons are left out of the card.
  // What a keyboard or a screen reader opens it by is the row's text, not the whole line: the line also holds the
  // row's Stop button, and a button inside something marked as a button is lost to a screen reader.
  const opener = (id) => p.byClass('ah-text').find((t) => t.dataset.id === id);
  assert.deepEqual([opener('a1').getAttribute('role'), opener('a1').tabIndex, line('a1').getAttribute('role')], ['button', 0, null]);
  assert.deepEqual([opener('a1').getAttribute('aria-expanded'), card('a1').hidden], ['false', true]);
  line('a1').fire('click');
  assert.deepEqual([R.agentHome.openId, opener('a1').getAttribute('aria-expanded'), card('a1').hidden], ['a1', 'true', false]);
  assert.ok(card('a1').classList.contains('pcard'), 'the same process card as the box');
  assert.equal(card('a1').querySelector('.pcard-title').textContent, 'Re-review · Running');
  assert.deepEqual(texts(card('a1'), '.pcard-chip'), ['internal · Reviewer', 'id: a1', 'model: swe']);
  assert.equal(card('a1').querySelector('.pcard-evidence').textContent, 'Latest: Probing the shared lane');
  assert.deepEqual(texts(card('a1'), '.pcard-btn'), ['Open folder', 'Copy details'], 'no second Stop: the row has one');
  card('a1').querySelector('.pcard-folder').fire('click');
  assert.deepEqual(sent.at(-1), { type: 'agent_folder', id: 'a1' });
  // A new picture updates the open card in place; one that says the same leaves it alone.
  const lines = card('a1').querySelector('.pcard-evidence');
  feed(snap);
  assert.equal(card('a1').querySelector('.pcard-evidence'), lines);
  feed(makeSnapshot({ agents: [{ ...snap.agents[0], latestActivity: 'Reading the fold' }, snap.agents[1]] }));
  assert.equal(card('a1').querySelector('.pcard-evidence').textContent, 'Latest: Reading the fold');
  assert.equal(R.agentHome.openId, 'a1', 'still open');
  // Its lines box opens on a click here too, and a click on it does not close the row's card.
  card('a1').querySelector('.pcard-evidence').fire('click');
  assert.deepEqual([card('a1').querySelector('.pcard-evidence').getAttribute('aria-expanded'), R.agentHome.openId], ['true', 'a1']);
  // One at a time; a second click closes; a key does what a click does.
  line('a2').fire('click');
  assert.deepEqual([R.agentHome.openId, card('a1').hidden, card('a2').hidden, opener('a1').getAttribute('aria-expanded')], ['a2', true, false, 'false']);
  assert.deepEqual(texts(card('a2'), '.pcard-btn'), ['Copy details'], 'the question and its two answers stay on the row');
  line('a2').fire('click');
  assert.deepEqual([R.agentHome.openId, card('a2').hidden], [null, true]);
  opener('a2').fire('keydown', { key: 'Enter' });
  assert.equal(R.agentHome.openId, 'a2');
  opener('a2').fire('keydown', { key: ' ' });
  assert.equal(R.agentHome.openId, null);
  // A process the picture does not have yet: the card says what the row knows.
  R.agentHome.event({ type: 'update', agent: { id: 'a9', title: 'Newcomer', state: 'working', step: 'Starting up' } });
  line('a9').fire('click');
  assert.equal(card('a9').querySelector('.pcard-title').textContent, 'Newcomer · Running');
  assert.equal(card('a9').querySelector('.pcard-evidence').textContent, 'Latest: Starting up');
  // "All" opens the box, on the process whose card is open.
  line('a1').fire('click');
  p.byClass('ah-all')[0].fire('click');
  assert.deepEqual([R.agentBox.isExpanded, R.agentBox.selectedId], [true, 'a1']);
  R.agentBox.collapse();

  // A made box, to see that folding keeps it.
  R.agentHome.event({ type: 'done', agent: { id: 'z1', title: 'Earlier job', state: 'done', result: { outcome: 'Wrote the notes.', files: [] } } });
  assert.equal(R.agentHome.boxCount, 1);
  assert.equal(R.homeRects().length, 2, 'the rows and the made box');

  // Fold: nothing is drawn, nothing takes a click, and it is remembered. The Agents button says it holds the corner.
  p.byClass('ah-min')[0].fire('click');
  assert.deepEqual([R.agentHome.folded, R.agentHome.foldedWithContent, col.classList.contains('folded')], [true, true, true]);
  assert.equal(R.homeHit(550, 100), false, 'a folded corner takes no clicks');
  assert.equal(R.homeRects().length, 0);
  assert.equal(store.get('jarvis.agentHome.folded'), '1');
  assert.deepEqual([rbtn.hidden, rbtn.textContent, rbtn.dataset.folded], [false, 'Agents 2 · folded', 'true']);
  // It keeps up to date while folded, and a new agent draws no flight towards a corner that is not there.
  const flights = p.byClass('ah-fly').length;
  R.agentHome.event({ type: 'launch', agent: { id: 'a3', title: 'Late one', state: 'working', step: 'Starting' } }, { from: [10, 10] });
  assert.equal(p.byClass('ah-fly').length, flights, 'no flight while folded');
  assert.ok(line('a3'), 'its row is there for when the corner comes back');
  assert.equal(R.agentHome.folded, true, 'and it does not come back by itself');

  // The rule: folded with something in it, a press on the Agents button brings the corner back, and only that.
  rbtn.fire('click');
  assert.deepEqual([R.agentHome.folded, R.agentBox.isExpanded, col.classList.contains('folded')], [false, false, false]);
  assert.equal(R.homeHit(550, 100), true);
  assert.equal(R.agentHome.boxCount, 1, 'the made box is still there');
  assert.equal(R.homeRects().length, 2);
  assert.equal(store.has('jarvis.agentHome.folded'), false);
  assert.deepEqual([rbtn.textContent, rbtn.dataset.folded], ['Agents 2', 'false']);
  // Not folded: the button opens and closes the box, as it always did.
  rbtn.fire('click');
  assert.equal(R.agentBox.isExpanded, true);
  rbtn.fire('click');
  assert.equal(R.agentBox.isExpanded, false);
  // Not folded, a launch flies as before (the premise of the check above).
  R.agentHome.event({ type: 'launch', agent: { id: 'a4', title: 'Flyer', state: 'working', step: 'Starting' } }, { from: [10, 10] });
  assert.equal(p.byClass('ah-fly').length, flights + 1);

  // Folded with nothing active and no alert: the button is still there, because it is the way back.
  p.byClass('ah-min')[0].fire('click');
  feed(makeSnapshot());
  assert.deepEqual([rbtn.hidden, rbtn.textContent], [false, 'Agents · folded']);
  // With the Jarvis bar off, the box's folded bar is the way back, by the same rule.
  R.notch.enabled = false;
  R.notch.close();
  R.agentBox.sync();
  assert.deepEqual([boxEl.classList.contains('on'), boxEl.classList.contains('collapsed')], [true, true]);
  assert.equal(boxEl.querySelector('.agb-bar-text').textContent, 'Agents card folded away');
  boxEl.querySelector('.agb-bar-open').fire('click');
  assert.deepEqual([R.agentHome.folded, R.agentBox.isExpanded], [false, false], 'the corner came back; the box did not open');
  assert.equal(boxEl.classList.contains('on'), false, 'and with nothing active the folded bar has gone again');

  // Remembered across a restart.
  p.byClass('ah-min')[0].fire('click');
  const p2 = createDomPage({ storage: store, home: true });
  assert.equal(p2.R.agentHome.folded, true, 'starts folded');
  assert.equal(p2.R.agentHome.foldedWithContent, false, 'with nothing in it yet');
  p2.R.agentHome.event({ type: 'update', agent: { id: 'b1', title: 'After restart', state: 'working', step: 'Working' } });
  assert.equal(p2.R.agentHome.foldedWithContent, true);
  assert.equal(p2.R.homeRects().length, 0);

  console.log('agentbox tests (corner on the page): passed');
}

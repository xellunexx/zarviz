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

const noop = () => {};

function createDomPage({ storage = new Map(), width = 1440, height = 900, safe = { top: 30, right: 0, bottom: 48, left: 0 } } = {}) {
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
  vm.runInNewContext(SURFACE_SRC, ctx);
  vm.runInNewContext(NOTCH_SRC, ctx);
  vm.runInNewContext(BOX_SRC, ctx);
  const R = ctx.window.Jarvis;
  const capsule = allNodes.find((n) => n.classList.contains('nc'));
  const boxEl = allNodes.find((n) => n.classList.contains('agb'));
  const frames = (n = 3) => { for (let i = 0; i < n; i++) rafs.splice(0).forEach((f) => f(0)); };
  return { R, capsule, boxEl, sent, copied, storage, frames, timers };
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
  vm.runInNewContext(BOX_SRC, { window, Math, Number, String, Array, Object });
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

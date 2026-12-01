// Running-agents control box and operator attention notification surface.
// Attached to and launched from the active-screen thought/status bar (notch.js: capsule .nc pill / .jt-box),
// selectable, movable within sensible screen bounds, collapsible/expandable, visually distinct on attention
// states (finished, blocked/needs-input, failed, timeout/stale, quota/rate-limit), and clutter-free when
// zero agents are active and no unacknowledged alerts remain.
// Follows the overlay surface policy (surface.js): closable, movable, copyable, and obeys --jarvis-opacity.
// Pure helpers work without a DOM (tested in test/agentbox.test.mjs).
(() => {
  'use strict';
  const R = window.Jarvis;
  if (!R) return;

  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const POS_KEY = 'jarvis.agentBox.pos';
  const BOX_W = 420;
  const BAR_W = 310;

  /** Formats milliseconds into compact elapsed time ("12s", "4m 18s", "1h 05m"). */
  function formatElapsed(ms) {
    const sec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
    if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
    return `${s}s`;
  }

  const STATE_LABELS = {
    running: 'Running',
    waiting: 'Needs OK',
    blocked: 'Blocked',
    stale: 'Stale',
    quota: 'Quota / Limit',
    finished: 'Finished',
    failed: 'Failed',
    stopped: 'Stopped',
  };

  const EVENT_LABELS = {
    finished: 'FINISHED',
    blocked: 'BLOCKED',
    failed: 'FAILED',
    stale: 'STALE',
    timeout: 'TIMEOUT',
    quota: 'QUOTA',
  };

  const SEVERITY_RANK = { error: 3, warn: 2, info: 1 };

  function stateLabel(agent) {
    if (!agent) return 'Unknown';
    if (agent.attentionKind === 'timeout') return 'Timed out';
    return STATE_LABELS[agent.state] || String(agent.state || 'Unknown');
  }

  function eventLabel(kind) {
    return EVENT_LABELS[kind] || String(kind || 'ALERT').toUpperCase();
  }

  /**
   * Pure deterministic UI view-model mapper (unit-tested in Node without DOM).
   * Guarantees zero clutter when 0 active agents and 0 unacknowledged alerts exist.
   */
  function deriveView(snapshot, uiState = {}) {
    const snap = snapshot && typeof snapshot === 'object' ? snapshot : null;
    const agents = Array.isArray(snap?.agents) ? snap.agents : [];
    const notifications = Array.isArray(snap?.notifications) ? snap.notifications : [];
    const unreadNotifications = notifications.filter((n) => n && !n.acknowledged);
    const activeCount = agents.filter((a) => a.active).length;
    const unreadCount = unreadNotifications.length;
    const attentionCount = agents.filter((a) => a.needsAttention || (Array.isArray(a.unreadEventIds) && a.unreadEventIds.length > 0)).length;
    const totalCount = agents.length;
    const expanded = uiState.expanded === true;
    const notchEnabled = uiState.notchEnabled === true;
    const notchOpen = uiState.notchOpen === true;
    const filter = ['all', 'active', 'attention'].includes(uiState.filter) ? uiState.filter : 'all';

    let highestSeverity = snap?.summary?.highestSeverity ?? null;
    if (!highestSeverity && unreadCount > 0) {
      for (const n of unreadNotifications) {
        if (!highestSeverity || (SEVERITY_RANK[n.severity] ?? 0) > (SEVERITY_RANK[highestSeverity] ?? 0)) {
          highestSeverity = n.severity || 'warn';
        }
      }
    }

    const hasWorkOrAlert = activeCount > 0 || unreadCount > 0;
    let mode = 'hidden';
    if (expanded) {
      mode = 'expanded';
    } else if (hasWorkOrAlert) {
      // When the capsule thought/status bar is open, its attached Agents pill button IS the collapsed affordance.
      // When Classic mode is active (or capsule is closed), show our compact collapsed bar so agents/alerts are never hidden.
      mode = (notchEnabled && notchOpen) ? 'hidden' : 'collapsed';
    }

    const badgeText = activeCount > 0 && unreadCount > 0
      ? `Agents ${activeCount} · !${unreadCount}`
      : activeCount > 0
        ? `Agents ${activeCount}`
        : unreadCount > 0
          ? `Alert !${unreadCount}`
          : expanded
            ? 'Agents'
            : '';

    const compactText = snap?.summary?.compactText
      || (unreadCount > 0 && activeCount > 0 ? `${activeCount} active · ${unreadCount} alert${unreadCount === 1 ? '' : 's'}`
        : unreadCount > 0 ? `${unreadCount} agent alert${unreadCount === 1 ? '' : 's'}`
          : activeCount > 0 ? `${activeCount} agent${activeCount === 1 ? '' : 's'} active`
            : 'No active agents');

    let rows = agents;
    if (filter === 'active') rows = agents.filter((a) => a.active);
    else if (filter === 'attention') rows = agents.filter((a) => a.needsAttention || (a.unreadEventIds?.length ?? 0) > 0);

    const hasSelected = uiState.selectedId && rows.some((a) => a.id === uiState.selectedId);
    let selectedAgent = hasSelected ? rows.find((a) => a.id === uiState.selectedId) : null;
    if (!selectedAgent && rows.length) {
      selectedAgent = rows.find((a) => (a.unreadEventIds?.length ?? 0) > 0)
        || rows.find((a) => a.needsAttention)
        || rows.find((a) => a.active)
        || rows[0];
    }

    return {
      visible: mode !== 'hidden',
      mode,
      blinking: unreadCount > 0,
      highestSeverity,
      activeCount,
      unreadCount,
      attentionCount,
      totalCount,
      badgeText,
      compactText,
      unreadNotifications,
      rows,
      selectedId: selectedAgent?.id ?? null,
      selectedAgent,
      filter,
      dashboard: {
        available: !!snap?.dashboard?.available,
        mode: snap?.dashboard?.mode ?? null,
        liveRunning: !!snap?.dashboard?.liveRunning,
        dataUpdatedAt: snap?.dashboard?.dataUpdatedAt ?? null,
      },
    };
  }

  /** Computes sensible clamped [x, y] position for the box relative to an anchor rect or userPos. */
  function placeBox({ size, anchor = null, userPos = null, safe = null, view = [1440, 900] } = {}) {
    const S = safe ?? { top: 0, right: 0, bottom: 0, left: 0 };
    const [vw, vh] = view;
    const [w, h] = size;
    const minX = (S.left ?? 0) + 8;
    const maxX = Math.max(minX, vw - (S.right ?? 0) - w - 8);
    const minY = (S.top ?? 0) + 8;
    const maxY = Math.max(minY, vh - (S.bottom ?? 0) - Math.min(h, vh - minY - 8) - 8);

    if (userPos && Number.isFinite(userPos[0]) && Number.isFinite(userPos[1])) {
      return [Math.round(clamp(userPos[0], minX, maxX)), Math.round(clamp(userPos[1], minY, maxY))];
    }
    if (anchor) {
      if (anchor.docked === 'left') {
        const x = clamp(anchor.right + 10, minX, maxX);
        const y = clamp(anchor.top, minY, maxY);
        return [Math.round(x), Math.round(y)];
      }
      if (anchor.docked === 'right') {
        const x = clamp(anchor.left - w - 10, minX, maxX);
        const y = clamp(anchor.top, minY, maxY);
        return [Math.round(x), Math.round(y)];
      }
      if (anchor.kind === 'thoughts') {
        const preferRight = anchor.right + 10 + w <= vw - (S.right ?? 0) - 8;
        const x = preferRight ? anchor.right + 10 : clamp(anchor.left, minX, maxX);
        const y = preferRight ? clamp(anchor.top, minY, maxY) : clamp(anchor.top - h - 10, minY, maxY);
        return [Math.round(clamp(x, minX, maxX)), Math.round(clamp(y, minY, maxY))];
      }
      // Attached below the top capsule thought/status bar (or above if capsule sits low on screen).
      const cx = anchor.left + anchor.width / 2;
      const belowY = (anchor.bodyRect ? Math.max(anchor.bottom, anchor.bodyRect.bottom) : anchor.bottom) + 10;
      const fitsBelow = belowY + h <= vh - (S.bottom ?? 0) - 8;
      const y = fitsBelow ? belowY : Math.max(minY, anchor.top - h - 10);
      return [Math.round(clamp(cx - w / 2, minX, maxX)), Math.round(clamp(y, minY, maxY))];
    }
    // Default Classic status-bar home: centered just under the top safe edge.
    return [Math.round(clamp((vw - w) / 2, minX, maxX)), Math.round(clamp(minY + 4, minY, maxY))];
  }

  R.agentBoxFormatElapsed = formatElapsed;
  R.agentBoxStateLabel = stateLabel;
  R.agentBoxEventLabel = eventLabel;
  R.agentBoxDeriveView = deriveView;
  R.agentBoxPlace = placeBox;

  if (typeof document === 'undefined') return;

  // ---------- styles ----------
  const css = `
.agb {
  --bg: rgba(5, 18, 20, .97); --bg-2: rgba(11, 32, 35, .92); --bg-3: rgba(16, 44, 48, .85);
  --ink: #e8fffa; --ink-2: #b4d8d1; --ink-3: #82aca4; --accent: #78ffe2;
  --line: rgba(120, 255, 226, .26); --line-hi: rgba(120, 255, 226, .52);
  --warn: #ffcf86; --warn-bg: rgba(255, 184, 77, .14); --warn-line: rgba(255, 207, 134, .58);
  --err: #ff8a78; --err-bg: rgba(255, 106, 67, .16); --err-line: rgba(255, 138, 120, .66);
  --ok: #5ef2a8;
  position: fixed; left: 0; top: 0; z-index: 10; box-sizing: border-box;
  display: none; flex-direction: column; overflow: hidden;
  background: var(--bg); color: var(--ink); border: 1px solid var(--line); border-radius: 14px;
  box-shadow: 0 16px 40px rgba(0, 0, 0, .52), 0 0 14px rgba(120, 255, 226, .14);
  font: 430 11.5px/1.42 "Martian Mono", "Jarvis Arabic", ui-monospace, Menlo, Consolas, monospace;
  opacity: var(--jarvis-opacity, 1); pointer-events: auto; user-select: none; will-change: transform;
  max-width: calc(100vw - 16px); max-height: calc(100vh - 24px);
}
.agb.on { display: flex; }
.agb.collapsed { width: ${BAR_W}px; border-radius: 999px; }
.agb.expanded { width: ${BOX_W}px; }
.agb.has-alert { border-color: var(--warn-line); box-shadow: 0 16px 40px rgba(0, 0, 0, .52), 0 0 0 1px var(--warn-line), 0 0 18px rgba(255, 184, 77, .28); animation: agb-alert-ring 1.15s ease-in-out infinite; }
.agb.has-alert[data-severity="error"] { border-color: var(--err-line); box-shadow: 0 16px 40px rgba(0, 0, 0, .52), 0 0 0 1px var(--err-line), 0 0 20px rgba(255, 106, 67, .34); }
@keyframes agb-alert-ring {
  0%, 100% { box-shadow: 0 16px 40px rgba(0, 0, 0, .52), 0 0 0 1px var(--warn-line), 0 0 12px rgba(255, 184, 77, .22); }
  50% { box-shadow: 0 16px 40px rgba(0, 0, 0, .52), 0 0 0 2px var(--warn), 0 0 26px rgba(255, 184, 77, .55); }
}
@keyframes agb-dot-blink {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: .28; transform: scale(.78); }
}
@keyframes agb-dot-live {
  0%, 100% { opacity: 1; }
  50% { opacity: .5; }
}
.agb [hidden] { display: none !important; }
.agb-bar { display: flex; align-items: center; gap: 7px; padding: 6px 8px 6px 12px; cursor: grab; touch-action: none; }
.agb-bar:active { cursor: grabbing; }
.agb.expanded .agb-bar { display: none; }
.agb.collapsed .agb-full { display: none; }
.agb-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: var(--accent); box-shadow: 0 0 8px var(--accent); animation: agb-dot-live 1.8s ease-in-out infinite; }
.agb-dot.warn { background: var(--warn); box-shadow: 0 0 9px var(--warn); animation: agb-dot-blink .85s ease-in-out infinite; }
.agb-dot.err { background: var(--err); box-shadow: 0 0 10px var(--err); animation: agb-dot-blink .75s ease-in-out infinite; }
.agb-dot.ok { background: var(--ok); box-shadow: 0 0 8px var(--ok); animation: none; }
.agb-dot.ok.blink { animation: agb-dot-blink 1s ease-in-out infinite; }
.agb-dot.idle { background: var(--ink-3); box-shadow: none; animation: none; }
.agb-bar-text { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--ink); font-size: 11px; }
.agb-btn {
  all: unset; box-sizing: border-box; height: 22px; padding: 0 8px; border-radius: 6px;
  font: 600 10.5px/1 "Martian Mono", ui-monospace, monospace; color: var(--ink-2);
  background: rgba(120, 255, 226, .08); border: 1px solid rgba(120, 255, 226, .22);
  cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 4px; white-space: nowrap; flex: none;
  transition: background .12s ease, color .12s ease, border-color .12s ease;
}
.agb-btn:hover { background: rgba(120, 255, 226, .18); color: #fff; border-color: var(--line-hi); }
.agb-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.agb-btn.primary { background: var(--accent); color: #032722; border-color: var(--accent); }
.agb-btn.primary:hover { background: #a8ffed; color: #032722; }
.agb-btn.warn { color: var(--warn); border-color: var(--warn-line); background: var(--warn-bg); }
.agb-btn.warn:hover { background: rgba(255, 184, 77, .28); color: #fff; }
.agb-btn.danger { color: #ffb4a8; border-color: var(--err-line); background: var(--err-bg); }
.agb-btn.danger:hover { background: rgba(255, 106, 67, .3); color: #fff; }
.agb-btn[data-active="true"] { background: rgba(120, 255, 226, .24); color: var(--accent); border-color: var(--accent); }
.agb-btn[data-copied="true"] { background: var(--accent); color: #032722; border-color: var(--accent); }
.agb-btn:disabled { opacity: .45; cursor: default; }
.agb-full { display: flex; flex-direction: column; min-height: 0; max-height: calc(100vh - 28px); }
.agb-head {
  display: flex; align-items: center; gap: 6px; padding: 8px 10px 8px 12px;
  border-bottom: 1px solid rgba(120, 255, 226, .16); background: rgba(120, 255, 226, .04);
  cursor: grab; touch-action: none;
}
.agb-head:active { cursor: grabbing; }
.agb-title-wrap { flex: 1; min-width: 0; display: flex; align-items: center; gap: 7px; }
.agb-title { font-size: 10.5px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: var(--accent); white-space: nowrap; }
.agb-sub { font-size: 10.5px; color: var(--ink-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.agb-alerts {
  display: flex; flex-direction: column; gap: 5px; padding: 7px 10px;
  background: rgba(44, 24, 10, .72); border-bottom: 1px solid var(--warn-line);
  max-height: 118px; overflow-y: auto; scrollbar-width: thin;
}
.agb-alert-item {
  display: flex; align-items: center; gap: 7px; padding: 5px 7px; border-radius: 8px;
  background: rgba(255, 184, 77, .1); border: 1px solid rgba(255, 207, 134, .32); cursor: pointer;
}
.agb-alert-item[data-severity="error"] { background: rgba(255, 106, 67, .14); border-color: rgba(255, 138, 120, .42); }
.agb-alert-item[data-severity="info"] { background: rgba(94, 242, 168, .1); border-color: rgba(94, 242, 168, .35); }
.agb-alert-item:hover { background: rgba(255, 184, 77, .18); }
.agb-alert-tag {
  font-size: 9.5px; font-weight: 700; letter-spacing: .04em; padding: 2px 5px; border-radius: 4px; flex: none;
  background: rgba(255, 207, 134, .2); color: var(--warn);
}
.agb-alert-item[data-severity="error"] .agb-alert-tag { background: rgba(255, 138, 120, .24); color: var(--err); }
.agb-alert-item[data-severity="info"] .agb-alert-tag { background: rgba(94, 242, 168, .2); color: var(--ok); }
.agb-alert-msg { flex: 1; min-width: 0; font-size: 10.5px; color: var(--ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.agb-tabs { display: flex; align-items: center; gap: 5px; padding: 6px 10px 4px; border-bottom: 1px solid rgba(120, 255, 226, .1); }
.agb-list {
  display: flex; flex-direction: column; gap: 4px; padding: 7px 8px;
  max-height: 220px; overflow-y: auto; scrollbar-width: thin; scrollbar-color: rgba(120, 255, 226, .35) transparent;
}
.agb-row {
  display: flex; flex-direction: column; gap: 3px; padding: 7px 9px; border-radius: 9px;
  background: var(--bg-2); border: 1px solid rgba(120, 255, 226, .14); border-left: 3px solid var(--accent);
  cursor: pointer; transition: background .12s ease, border-color .12s ease;
}
.agb-row:hover { background: var(--bg-3); border-color: rgba(120, 255, 226, .34); }
.agb-row.selected { background: rgba(20, 62, 66, .95); border-color: var(--accent); box-shadow: inset 0 0 0 1px rgba(120, 255, 226, .28); }
.agb-row[data-attention="true"] { border-left-color: var(--warn); background: rgba(42, 30, 14, .65); }
.agb-row[data-attention="true"].selected { border-color: var(--warn); background: rgba(54, 38, 16, .82); }
.agb-row[data-state="failed"] { border-left-color: var(--err); }
.agb-row[data-state="finished"] { border-left-color: var(--ok); }
.agb-row[data-state="stopped"] { border-left-color: var(--ink-3); opacity: .78; }
.agb-row-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
.agb-name { font-weight: 600; color: var(--ink); font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 1; min-width: 0; }
.agb-lane { font-size: 9.5px; color: var(--ink-3); background: rgba(120, 255, 226, .08); border: 1px solid rgba(120, 255, 226, .15); border-radius: 4px; padding: 1px 5px; white-space: nowrap; flex: none; max-width: 145px; overflow: hidden; text-overflow: ellipsis; }
.agb-pill { font-size: 9.5px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; padding: 1px 6px; border-radius: 999px; flex: none; border: 1px solid rgba(120, 255, 226, .3); color: var(--accent); }
.agb-pill.warn { color: var(--warn); border-color: var(--warn-line); background: var(--warn-bg); }
.agb-pill.err { color: var(--err); border-color: var(--err-line); background: var(--err-bg); }
.agb-pill.ok { color: var(--ok); border-color: rgba(94, 242, 168, .42); }
.agb-pill.idle { color: var(--ink-3); border-color: rgba(130, 172, 164, .3); }
.agb-elapsed { font-size: 10px; color: var(--ink-3); flex: none; font-variant-numeric: tabular-nums; }
.agb-row-bot { display: flex; align-items: center; gap: 6px; min-width: 0; }
.agb-activity { flex: 1; min-width: 0; font-size: 10.5px; color: var(--ink-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.agb-empty { padding: 16px 12px; text-align: center; color: var(--ink-3); font-size: 11px; }
.agb-detail {
  border-top: 1px solid rgba(120, 255, 226, .18); padding: 9px 11px 10px;
  background: rgba(4, 13, 15, .92); display: flex; flex-direction: column; gap: 7px;
}
.agb-detail-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.agb-detail-title { font-size: 11.5px; font-weight: 700; color: var(--ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agb-meta-grid { display: flex; flex-wrap: wrap; gap: 5px; }
.agb-chip { font-size: 10px; color: var(--ink-2); background: rgba(120, 255, 226, .06); border: 1px solid rgba(120, 255, 226, .16); border-radius: 5px; padding: 2px 6px; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agb-evidence {
  margin: 0; padding: 7px 9px; border-radius: 8px; background: #030b0c; border: 1px solid rgba(120, 255, 226, .16);
  color: var(--ink-2); font: 400 10.5px/1.42 "Martian Mono", ui-monospace, Menlo, Consolas, monospace;
  max-height: 120px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere;
  user-select: text; -webkit-user-select: text; scrollbar-width: thin;
}
.agb-acts { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
@media (prefers-reduced-motion: reduce) {
  .agb.has-alert, .agb-dot, .agb-dot.warn, .agb-dot.err, .agb-dot.ok.blink { animation: none; }
}
@media (forced-colors: active) {
  .agb { border: 2px solid CanvasText; }
}
`;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  // ---------- storage for dragged position ----------
  const store = (() => { try { return typeof localStorage !== 'undefined' && localStorage ? localStorage : null; } catch { return null; } })();
  const readPos = () => {
    try {
      const p = JSON.parse(store?.getItem(POS_KEY) ?? 'null');
      return Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]) ? [p[0], p[1]] : null;
    } catch { return null; }
  };
  const savePos = (p) => {
    try {
      if (!p) store?.removeItem(POS_KEY);
      else store?.setItem(POS_KEY, JSON.stringify([Math.round(p[0]), Math.round(p[1])]));
    } catch {}
  };

  // ---------- DOM ----------
  const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const btn = (cls, text, title) => { const b = mk('button', `agb-btn ${cls}`.trim(), text); b.type = 'button'; if (title) { b.title = title; b.setAttribute('aria-label', title); } return b; };

  const el = mk('section', 'agb');
  el.setAttribute('role', 'region');
  el.setAttribute('aria-label', 'Running agents');

  // Collapsed bar (shown in Classic mode or when capsule is closed while agents/alerts exist).
  const barEl = mk('div', 'agb-bar');
  barEl.title = 'Drag to move · Click Expand to inspect agents';
  const barDot = mk('span', 'agb-dot');
  barDot.setAttribute('aria-hidden', 'true');
  const barText = mk('span', 'agb-bar-text', 'No active agents');
  const barAckBtn = btn('warn agb-bar-ack', 'Ack', 'Acknowledge all notifications');
  barAckBtn.hidden = true;
  const barDashBtn = btn('agb-bar-dash', 'HTML', 'Open refreshing AgentOps HTML dashboard');
  barDashBtn.hidden = true;
  const barOpenBtn = btn('primary agb-bar-open', 'Open', 'Expand running agents box');
  barEl.append(barDot, barText, barAckBtn, barDashBtn, barOpenBtn);

  // Expanded control box.
  const fullEl = mk('div', 'agb-full');
  const headEl = mk('header', 'agb-head');
  headEl.title = 'Drag to move · Double-click to re-attach to status bar';
  const headDot = mk('span', 'agb-dot');
  headDot.setAttribute('aria-hidden', 'true');
  const titleWrap = mk('div', 'agb-title-wrap');
  const titleEl = mk('span', 'agb-title', '⋮⋮ Agents');
  const subEl = mk('span', 'agb-sub', '');
  titleWrap.append(headDot, titleEl, subEl);
  const ackAllBtn = btn('warn agb-ack-all', 'Ack all', 'Acknowledge all notifications');
  ackAllBtn.hidden = true;
  const dashBtn = btn('agb-dash', 'Dashboard', 'Open refreshing AgentOps HTML dashboard');
  dashBtn.hidden = true;
  const copyBtn = btn('agb-copy', 'Copy', 'Copy running agents summary');
  const minBtn = btn('agb-min', '−', 'Collapse running agents box');
  const closeBtn = btn('agb-close', '×', 'Close running agents box');
  headEl.append(titleWrap, ackAllBtn, dashBtn, copyBtn, minBtn, closeBtn);

  const alertsEl = mk('div', 'agb-alerts');
  alertsEl.hidden = true;

  const tabsEl = mk('div', 'agb-tabs');
  tabsEl.hidden = true;
  const tabAll = btn('agb-tab', 'All', 'Show all tracked agents');
  const tabActive = btn('agb-tab', 'Active', 'Show active agents only');
  const tabAttn = btn('agb-tab', 'Attention', 'Show agents needing attention');
  tabsEl.append(tabAll, tabActive, tabAttn);

  const listEl = mk('div', 'agb-list');
  listEl.setAttribute('role', 'listbox');
  listEl.setAttribute('aria-label', 'Active and recent agents');

  const detailEl = mk('div', 'agb-detail');
  detailEl.hidden = true;

  fullEl.append(headEl, alertsEl, tabsEl, listEl, detailEl);
  el.append(barEl, fullEl);

  const mount = () => { if (!el.isConnected && document.body) document.body.appendChild(el); };
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);

  // ---------- state ----------
  const ui = {
    expanded: false,
    selectedId: null,
    filter: 'all',
  };
  let snapshot = null;
  let lastView = deriveView(null, ui);
  let userPos = readPos();
  let placedAt = [0, 0];
  let dragging = false;
  let armedStopId = null;
  let armedTimer = 0;

  const send = (msg) => (api.send || R.send)?.(msg);

  function dotClassFor(agent, unreadCount = 0) {
    if (!agent) return unreadCount > 0 ? 'agb-dot warn' : 'agb-dot idle';
    if (agent.state === 'failed' || agent.attentionKind === 'timeout') return 'agb-dot err';
    if (agent.state === 'blocked' || agent.state === 'waiting' || agent.state === 'stale' || agent.state === 'quota') return 'agb-dot warn';
    if (agent.state === 'finished') return (agent.unreadEventIds?.length ?? 0) > 0 ? 'agb-dot ok blink' : 'agb-dot ok';
    if (agent.active) return 'agb-dot';
    return 'agb-dot idle';
  }

  function pillClassFor(agent) {
    if (!agent) return 'agb-pill idle';
    if (agent.state === 'failed' || agent.attentionKind === 'timeout') return 'agb-pill err';
    if (agent.state === 'blocked' || agent.state === 'waiting' || agent.state === 'stale' || agent.state === 'quota') return 'agb-pill warn';
    if (agent.state === 'finished') return 'agb-pill ok';
    if (agent.active) return 'agb-pill';
    return 'agb-pill idle';
  }

  function liveElapsedFor(agent) {
    if (!agent) return 0;
    if (!agent.active) return Number(agent.elapsedMs) || 0;
    const baseMs = Number(agent.elapsedMs) || 0;
    const snapNow = Number(snapshot?.now) || Date.now();
    return baseMs + Math.max(0, Date.now() - snapNow);
  }

  function formatCopySummary(targetAgent = null) {
    const a = targetAgent || lastView.selectedAgent;
    if (a) {
      const lines = [
        `${a.name} (${a.lane}) — ${stateLabel(a)} · ${formatElapsed(liveElapsedFor(a))}`,
        a.model ? `Model: ${a.model}${a.effort ? ` (${a.effort})` : ''}` : '',
        a.projectDir ? `Project: ${a.projectDir}` : '',
        a.evidence ? `Evidence: ${a.evidence}` : a.latestActivity ? `Activity: ${a.latestActivity}` : '',
      ].filter(Boolean);
      const tail = [...(a.stderrTail || []), ...(a.stdoutTail || [])].slice(-6);
      if (tail.length) lines.push('', ...tail);
      return lines.join('\n');
    }
    return lastView.rows.map((r) => `${r.name} [${r.lane}] ${stateLabel(r)} (${formatElapsed(liveElapsedFor(r))}): ${r.latestActivity || r.evidence || ''}`).join('\n');
  }

  function place() {
    if (!lastView.visible) return;
    const w = el.offsetWidth || (lastView.mode === 'expanded' ? BOX_W : BAR_W);
    const h = el.offsetHeight || (lastView.mode === 'expanded' ? 320 : 38);
    const anchor = R.notch?.anchorRect?.() ?? null;
    const [x, y] = placeBox({
      size: [w, h],
      anchor,
      userPos,
      safe: R.safe,
      view: [innerWidth, innerHeight],
    });
    placedAt = [x, y];
    el.style.transform = `translate(${x}px, ${y}px)`;
  }

  function renderDetail(view) {
    const a = view.selectedAgent;
    if (!a) {
      detailEl.hidden = true;
      detailEl.replaceChildren();
      return;
    }
    detailEl.hidden = false;
    const dHead = mk('div', 'agb-detail-head');
    const dTitle = mk('span', 'agb-detail-title', `${a.name} · ${stateLabel(a)}`);
    dTitle.title = `${a.name} (${a.id})`;
    const dElap = mk('span', 'agb-elapsed', formatElapsed(liveElapsedFor(a)));
    dElap.dataset.elapsedId = a.id;
    dHead.append(dTitle, dElap);

    const meta = mk('div', 'agb-meta-grid');
    meta.append(mk('span', 'agb-chip', a.lane));
    meta.append(mk('span', 'agb-chip', `id: ${a.id}`));
    if (a.model) meta.append(mk('span', 'agb-chip', `model: ${a.model}${a.effort ? ` ${a.effort}` : ''}`));
    if (a.exitCode != null) meta.append(mk('span', 'agb-chip', `exit: ${a.exitCode}`));
    if (a.projectDir) {
      const pChip = mk('span', 'agb-chip', a.projectDir);
      pChip.title = a.projectDir;
      meta.append(pChip);
    }

    const evLines = [];
    if (a.askQuestion) evLines.push(`Question: ${a.askQuestion}`);
    else if (a.evidence && a.evidence !== a.latestActivity) evLines.push(`Evidence: ${a.evidence}`);
    if (a.latestActivity) evLines.push(`Latest: ${a.latestActivity}`);
    const stderrTail = (a.stderrTail || []).slice(-4);
    const stdoutTail = (a.stdoutTail || []).slice(-5);
    if (stderrTail.length) evLines.push('--- stderr ---', ...stderrTail);
    if (stdoutTail.length) evLines.push('--- stdout ---', ...stdoutTail);
    const pre = mk('pre', 'agb-evidence', evLines.join('\n') || 'Waiting for activity…');

    const acts = mk('div', 'agb-acts');
    if ((a.unreadEventIds?.length ?? 0) > 0) {
      const ackB = btn('warn', 'Acknowledge', `Acknowledge alerts for ${a.name}`);
      ackB.addEventListener('click', (e) => {
        e.stopPropagation();
        send({ type: 'agent_monitor_ack', agentId: a.id });
      });
      acts.append(ackB);
    }
    if (a.canAnswer) {
      const allowB = btn('primary', 'Allow', `Allow ${a.name}`);
      const denyB = btn('', "Don't allow", `Decline ${a.name}`);
      allowB.addEventListener('click', (e) => { e.stopPropagation(); allowB.disabled = denyB.disabled = true; send({ type: 'agent_answer', id: a.id, allow: true }); });
      denyB.addEventListener('click', (e) => { e.stopPropagation(); allowB.disabled = denyB.disabled = true; send({ type: 'agent_answer', id: a.id, allow: false }); });
      acts.append(allowB, denyB);
    }
    if (a.canStop) {
      const armed = armedStopId === a.id;
      const stopB = btn('danger', armed ? 'Confirm stop' : 'Stop', armed ? `Confirm stopping ${a.name}` : `Stop ${a.name}`);
      stopB.addEventListener('click', (e) => {
        e.stopPropagation();
        if (armedStopId !== a.id) {
          armedStopId = a.id;
          clearTimeout(armedTimer);
          armedTimer = setTimeout(() => { armedStopId = null; render(); }, 4000);
          render();
          return;
        }
        armedStopId = null;
        clearTimeout(armedTimer);
        stopB.disabled = true;
        stopB.textContent = 'Stopping…';
        send({ type: 'agent_stop', id: a.id });
      });
      acts.append(stopB);
    }
    if (a.canOpenFolder) {
      const openB = btn('', a.source === 'external' ? 'Run folder' : 'Open folder', `Open folder for ${a.name}`);
      openB.addEventListener('click', (e) => {
        e.stopPropagation();
        if (a.source === 'external') send({ type: 'agent_monitor_open', kind: 'run_dir', id: a.id });
        else send({ type: 'agent_folder', id: a.id });
      });
      acts.append(openB);
    }
    if (a.source === 'external' && view.dashboard.available) {
      const db = btn('', 'HTML Dashboard', 'Open refreshing AgentOps HTML dashboard');
      db.addEventListener('click', (e) => { e.stopPropagation(); send({ type: 'agent_monitor_open', kind: 'dashboard' }); });
      acts.append(db);
    }
    const cp = btn('', 'Copy details', `Copy status and evidence for ${a.name}`);
    cp.addEventListener('click', (e) => { e.stopPropagation(); R.copyText?.(formatCopySummary(a), cp); });
    acts.append(cp);

    detailEl.replaceChildren(dHead, meta, pre, acts);
  }

  function render() {
    mount();
    const view = deriveView(snapshot, {
      ...ui,
      notchEnabled: !!R.notch?.enabled,
      notchOpen: !!R.notch?.active,
    });
    lastView = view;
    ui.selectedId = view.selectedId;

    el.classList.toggle('on', view.visible);
    el.classList.toggle('collapsed', view.mode === 'collapsed');
    el.classList.toggle('expanded', view.mode === 'expanded');
    el.classList.toggle('has-alert', view.blinking);
    el.dataset.severity = view.highestSeverity || '';
    el.dataset.mode = view.mode;

    // Update collapsed bar.
    barDot.className = view.blinking
      ? (view.highestSeverity === 'error' ? 'agb-dot err' : view.highestSeverity === 'info' ? 'agb-dot ok blink' : 'agb-dot warn')
      : (view.activeCount > 0 ? 'agb-dot' : 'agb-dot idle');
    barText.textContent = view.compactText;
    barText.title = view.compactText;
    barAckBtn.hidden = !view.blinking;
    barDashBtn.hidden = !view.dashboard.available;

    // Update expanded header.
    headDot.className = barDot.className;
    subEl.textContent = view.compactText;
    ackAllBtn.hidden = !view.blinking;
    ackAllBtn.textContent = view.unreadCount > 1 ? `Ack all (${view.unreadCount})` : 'Ack';
    dashBtn.hidden = !view.dashboard.available;
    dashBtn.title = view.dashboard.liveRunning ? 'Open live refreshing AgentOps HTML dashboard' : 'Open AgentOps HTML dashboard';

    // Attention alerts strip.
    if (view.unreadNotifications.length > 0) {
      alertsEl.hidden = false;
      alertsEl.replaceChildren(...view.unreadNotifications.slice(0, 6).map((n) => {
        const item = mk('div', 'agb-alert-item');
        item.dataset.severity = n.severity || 'warn';
        item.dataset.eventId = n.id;
        const tag = mk('span', 'agb-alert-tag', eventLabel(n.kind));
        const msg = mk('span', 'agb-alert-msg', n.summary || n.evidence || n.agentName);
        msg.title = n.evidence || n.summary || '';
        const ack = btn(n.severity === 'error' ? 'danger' : 'warn', 'Ack', 'Acknowledge notification');
        ack.addEventListener('click', (e) => {
          e.stopPropagation();
          send({ type: 'agent_monitor_ack', id: n.id });
        });
        item.addEventListener('click', () => {
          ui.selectedId = n.agentId;
          ui.filter = 'all';
          render();
        });
        item.append(tag, msg, ack);
        return item;
      }));
    } else {
      alertsEl.hidden = true;
      alertsEl.replaceChildren();
    }

    // Filter tabs (shown only when there are multiple tracked rows).
    tabsEl.hidden = view.totalCount <= 1;
    tabAll.textContent = `All (${view.totalCount})`;
    tabActive.textContent = `Active (${view.activeCount})`;
    tabAttn.textContent = `Attention (${view.attentionCount})`;
    tabAll.dataset.active = String(view.filter === 'all');
    tabActive.dataset.active = String(view.filter === 'active');
    tabAttn.dataset.active = String(view.filter === 'attention');

    // Selectable agent rows.
    if (view.rows.length > 0) {
      listEl.replaceChildren(...view.rows.map((a) => {
        const selected = a.id === view.selectedId;
        const hasAttn = a.needsAttention || (a.unreadEventIds?.length ?? 0) > 0;
        const row = mk('div', `agb-row${selected ? ' selected' : ''}`);
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', String(selected));
        row.tabIndex = 0;
        row.dataset.id = a.id;
        row.dataset.state = a.state;
        row.dataset.attention = String(hasAttn);

        const top = mk('div', 'agb-row-top');
        const dot = mk('span', dotClassFor(a));
        dot.setAttribute('aria-hidden', 'true');
        const name = mk('span', 'agb-name', a.name);
        name.title = `${a.name} (${a.id})`;
        const lane = mk('span', 'agb-lane', a.lane);
        lane.title = a.lane;
        const pill = mk('span', pillClassFor(a), stateLabel(a));
        const elap = mk('span', 'agb-elapsed', formatElapsed(liveElapsedFor(a)));
        elap.dataset.elapsedId = a.id;
        top.append(dot, name, lane, pill, elap);

        const bot = mk('div', 'agb-row-bot');
        const act = mk('span', 'agb-activity', a.latestActivity || a.evidence || stateLabel(a));
        act.title = a.evidence || a.latestActivity || '';
        bot.append(act);
        if ((a.unreadEventIds?.length ?? 0) > 0) {
          const badge = mk('span', a.attentionSeverity === 'error' ? 'agb-pill err' : 'agb-pill warn', eventLabel(a.attentionKind));
          bot.append(badge);
        }

        row.append(top, bot);
        const selectMe = () => {
          ui.selectedId = a.id;
          render();
        };
        row.addEventListener('click', selectMe);
        row.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectMe(); }
          else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const idx = view.rows.findIndex((r) => r.id === a.id);
            const next = view.rows[(idx + (e.key === 'ArrowDown' ? 1 : view.rows.length - 1)) % view.rows.length];
            if (next) { ui.selectedId = next.id; render(); }
          }
        });
        return row;
      }));
    } else {
      listEl.replaceChildren(mk('div', 'agb-empty', view.totalCount ? 'No agents in this filter.' : 'No active agents.'));
    }

    renderDetail(view);
    if (view.visible) {
      place();
      R.wake?.();
    }
    R.notch?.syncMonitorButtons?.();
  }

  // ---------- controls & dragging ----------
  barOpenBtn.addEventListener('click', (e) => { e.stopPropagation(); api.open(); });
  barAckBtn.addEventListener('click', (e) => { e.stopPropagation(); send({ type: 'agent_monitor_ack', all: true }); });
  barDashBtn.addEventListener('click', (e) => { e.stopPropagation(); send({ type: 'agent_monitor_open', kind: 'dashboard' }); });
  barEl.addEventListener('click', (e) => { if (!dragging && !e.target.closest?.('button')) api.open(); });

  ackAllBtn.addEventListener('click', (e) => { e.stopPropagation(); send({ type: 'agent_monitor_ack', all: true }); });
  dashBtn.addEventListener('click', (e) => { e.stopPropagation(); send({ type: 'agent_monitor_open', kind: 'dashboard' }); });
  copyBtn.addEventListener('click', (e) => { e.stopPropagation(); R.copyText?.(formatCopySummary(), copyBtn); });
  minBtn.addEventListener('click', (e) => { e.stopPropagation(); api.collapse(); });
  closeBtn.addEventListener('click', (e) => { e.stopPropagation(); api.close(); });

  tabAll.addEventListener('click', (e) => { e.stopPropagation(); ui.filter = 'all'; render(); });
  tabActive.addEventListener('click', (e) => { e.stopPropagation(); ui.filter = 'active'; render(); });
  tabAttn.addEventListener('click', (e) => { e.stopPropagation(); ui.filter = 'attention'; render(); });

  const attachDrag = (handle) => {
    if (R.surface?.dragger) {
      R.surface.dragger(handle, {
        size: () => [el.offsetWidth || (lastView.mode === 'expanded' ? BOX_W : BAR_W), Math.min(el.offsetHeight || 48, 80)],
        start: () => placedAt,
        move: (p) => { dragging = true; userPos = p; place(); },
        end: () => { if (dragging) { savePos(userPos); setTimeout(() => { dragging = false; }, 0); } },
      });
    } else {
      // Fallback drag when loaded standalone in tests without surface.js.
      let d = null;
      handle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || e.target?.closest?.('button')) return;
        d = { id: e.pointerId, dx: e.clientX - placedAt[0], dy: e.clientY - placedAt[1] };
        handle.setPointerCapture?.(e.pointerId);
        e.preventDefault();
      });
      handle.addEventListener('pointermove', (e) => {
        if (!d || e.pointerId !== d.id) return;
        dragging = true;
        userPos = [e.clientX - d.dx, e.clientY - d.dy];
        place();
      });
      const stop = (e) => { if (!d || (e.pointerId != null && e.pointerId !== d.id)) return; d = null; if (dragging) { savePos(userPos); dragging = false; } };
      handle.addEventListener('pointerup', stop);
      handle.addEventListener('pointercancel', stop);
    }
    handle.addEventListener('dblclick', (e) => {
      if (e.target?.closest?.('button')) return;
      userPos = null;
      savePos(null);
      place();
    });
  };
  attachDrag(headEl);
  attachDrag(barEl);

  addEventListener('resize', place);

  // Tick elapsed timers in place without rebuilding DOM or interrupting clicks/text selection.
  const tickTimer = setInterval(() => {
    if (!lastView.visible || lastView.activeCount === 0) return;
    for (const node of el.querySelectorAll?.('[data-elapsed-id]') ?? []) {
      const a = snapshot?.agents?.find((x) => x.id === node.dataset.elapsedId);
      if (a && a.active) node.textContent = formatElapsed(liveElapsedFor(a));
    }
  }, 1000);
  if (typeof tickTimer?.unref === 'function') tickTimer.unref();

  // ---------- public API ----------
  const api = {
    send: null,
    get isOpen() { return lastView.visible; },
    get isExpanded() { return ui.expanded; },
    get blinking() { return lastView.blinking; },
    get selectedId() { return ui.selectedId; },
    get view() { return lastView; },
    setSnapshot(next) {
      snapshot = next && typeof next === 'object' ? next : null;
      render();
      return api;
    },
    open({ selectId = null } = {}) {
      ui.expanded = true;
      if (selectId) ui.selectedId = String(selectId);
      render();
      return api;
    },
    collapse() {
      ui.expanded = false;
      render();
      return api;
    },
    toggle() {
      ui.expanded = !ui.expanded;
      render();
      return api;
    },
    select(id) {
      ui.selectedId = id ? String(id) : null;
      render();
      return api;
    },
    resetPosition() {
      userPos = null;
      savePos(null);
      place();
      return api;
    },
    close() {
      ui.expanded = false;
      render();
      return api;
    },
    sync() {
      render();
      return api;
    },
  };
  R.agentBox = api;

  // Click-through hit testing (core.js ptr/hitTest, agent.js, host.js Linux set_hit_rects).
  const rect = () => {
    if (!lastView.visible || !el.classList.contains('on')) return null;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? [r.left, r.top, r.width, r.height] : null;
  };
  R.agentBoxHit = (x, y) => {
    if (dragging) return true;
    const r = rect();
    return !!r && x >= r[0] && x <= r[0] + r[2] && y >= r[1] && y <= r[1] + r[3];
  };
  R.agentBoxRect = rect;

  // Register under the shared overlay surface policy (surface.js).
  R.surface?.add({
    id: 'agent-box',
    title: 'Running agents',
    el,
    move: true,
    opacity: 'css',
    close: () => api.close(),
    copy: () => formatCopySummary(),
  });
})();

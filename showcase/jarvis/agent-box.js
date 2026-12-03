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
  // The process card (process-card.js, loaded first) has what this box shares with the agents' corner: how a state
  // and a time read, what counts as failed, the palette, the button, and the card itself.
  const C = R?.processCard;
  if (!R || !C) return;
  const { formatElapsed, stateLabel, isRed, isFailed } = C;

  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const POS_KEY = 'jarvis.agentBox.pos';
  const HIDE_KEY = 'jarvis.agentBox.hideFailed';
  const BOX_W = 420;
  const BAR_W = 310;

  const EVENT_LABELS = {
    finished: 'FINISHED',
    blocked: 'BLOCKED',
    failed: 'FAILED',
    stale: 'STALE',
    timeout: 'TIMEOUT',
    quota: 'QUOTA',
    throttled: 'THROTTLED',
  };

  const SEVERITY_RANK = { error: 3, warn: 2, info: 1 };

  function eventLabel(kind) {
    return EVENT_LABELS[kind] || String(kind || 'ALERT').toUpperCase();
  }

  /**
   * Pure deterministic UI view-model mapper (unit-tested in Node without DOM).
   * Guarantees zero clutter when 0 active agents and 0 unacknowledged alerts exist.
   *
   * uiState.hideFailed: failed processes (ended and painted red: processCard.isFailed) are left out of the list.
   * Only the list changes: the picture, the alerts and the counts of what is active are untouched.
   * uiState.shownHiddenId: a hidden failed process whose card was asked for (a click on its alert).
   * uiState.homeFolded: the agents' corner is folded away with something in it, so a way back must stay on screen.
   */
  function deriveView(snapshot, uiState = {}) {
    const snap = snapshot && typeof snapshot === 'object' ? snapshot : null;
    const agents = Array.isArray(snap?.agents) ? snap.agents : [];
    const notifications = Array.isArray(snap?.notifications) ? snap.notifications : [];
    const unreadNotifications = notifications.filter((n) => n && !n.acknowledged);
    const wantsAttention = (a) => a.needsAttention || (Array.isArray(a.unreadEventIds) && a.unreadEventIds.length > 0);
    const hideFailed = uiState.hideFailed === true;
    const failedCount = agents.filter(isFailed).length;
    const hiddenFailedCount = hideFailed ? failedCount : 0;
    // What the list and its tabs are made from.
    const listed = hideFailed ? agents.filter((a) => !isFailed(a)) : agents;
    const activeCount = agents.filter((a) => a.active).length;
    const unreadCount = unreadNotifications.length;
    const attentionCount = listed.filter(wantsAttention).length;
    const totalCount = listed.length;
    const expanded = uiState.expanded === true;
    const homeFolded = uiState.homeFolded === true;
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

    const hasWorkOrAlert = activeCount > 0 || unreadCount > 0 || homeFolded;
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

    // Shown only because the corner is folded: the bar says so, since "No active agents" would explain nothing.
    const compactText = homeFolded && activeCount === 0 && unreadCount === 0
      ? 'Agents card folded away'
      : snap?.summary?.compactText
        || (unreadCount > 0 && activeCount > 0 ? `${activeCount} active · ${unreadCount} alert${unreadCount === 1 ? '' : 's'}`
          : unreadCount > 0 ? `${unreadCount} agent alert${unreadCount === 1 ? '' : 's'}`
            : activeCount > 0 ? `${activeCount} agent${activeCount === 1 ? '' : 's'} active`
              : 'No active agents');

    const inTab = (list) => (filter === 'active' ? list.filter((a) => a.active) : filter === 'attention' ? list.filter(wantsAttention) : list);
    const rows = inTab(listed);

    // A hidden failed process whose card was asked for (its alert was clicked): the card shows, its row stays out.
    const asked = hideFailed && uiState.shownHiddenId ? agents.find((a) => a.id === uiState.shownHiddenId && isFailed(a)) : null;
    const hasSelected = !asked && uiState.selectedId && rows.some((a) => a.id === uiState.selectedId);
    let selectedAgent = asked || (hasSelected ? rows.find((a) => a.id === uiState.selectedId) : null);
    if (!selectedAgent && rows.length) {
      selectedAgent = rows.find((a) => (a.unreadEventIds?.length ?? 0) > 0)
        || rows.find((a) => a.needsAttention)
        || rows.find((a) => a.active)
        || rows[0];
    }

    // The switch is offered when something failed, and stays while it is on, so it can always be turned off; the tab
    // row it sits in therefore stays too (without it the row shows only with more than one process, as before).
    const canHideFailed = hideFailed || failedCount > 0;
    const showTabs = agents.length > 1 || canHideFailed;
    const emptyText = rows.length ? ''
      : !agents.length ? 'No active agents.'
        : hiddenFailedCount > 0 && inTab(agents).length > 0 ? 'Only failed processes here, and they are hidden.'
          : 'No agents in this filter.';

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
      hideFailed,
      hiddenFailedCount,
      canHideFailed,
      showTabs,
      switchText: hideFailed ? `Show failed (${hiddenFailedCount})` : 'Hide failed',
      hiddenNote: hiddenFailedCount > 0 ? `${hiddenFailedCount} failed process${hiddenFailedCount === 1 ? '' : 'es'} hidden. Nothing was removed.` : '',
      emptyText,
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
/* Its colours and its buttons come from the process card (.pcard-vars, .pcard-btn in process-card.js). */
.agb {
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
/* Hide failed sits at the end of the tab row; the line under the list says how many it keeps out of sight. */
.agb-hide { margin-left: auto; }
.agb-hidden-note { padding: 0 12px 8px; font-size: 10.5px; color: var(--ink-3); }
/* The detail pane holds the process card (process-card.js draws what is inside). Where the box meets the screen's
   height it is this pane that scrolls, as a whole; nothing in the card is squeezed. */
.agb-detail {
  border-top: 1px solid rgba(120, 255, 226, .18); padding: 9px 11px 10px; background: rgba(4, 13, 15, .92);
  min-height: 64px; overflow-y: auto; scrollbar-width: thin; scrollbar-color: rgba(120, 255, 226, .35) transparent;
}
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
  const btn = C.button;

  const el = mk('section', 'agb pcard-vars');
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
  // Hide failed: failed and timed-out processes leave the list (not the record) until it is switched back.
  const hideBtn = btn('agb-hide', 'Hide failed', 'Hide failed processes from this list (nothing is removed)');
  hideBtn.hidden = true;
  tabsEl.append(tabAll, tabActive, tabAttn, hideBtn);

  const listEl = mk('div', 'agb-list');
  listEl.setAttribute('role', 'listbox');
  listEl.setAttribute('aria-label', 'Active and recent agents');

  const hiddenNoteEl = mk('div', 'agb-hidden-note');
  hiddenNoteEl.hidden = true;

  const detailEl = mk('div', 'agb-detail');
  detailEl.hidden = true;

  fullEl.append(headEl, alertsEl, tabsEl, listEl, hiddenNoteEl, detailEl);
  el.append(barEl, fullEl);

  const mount = () => { if (!el.isConnected && document.body) document.body.appendChild(el); };
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);

  // ---------- state ----------
  const ui = {
    expanded: false,
    selectedId: null,
    filter: 'all',
    // Hide failed: kept across restarts, like the position.
    hideFailed: (() => { try { return store?.getItem(HIDE_KEY) === '1'; } catch { return false; } })(),
    // A hidden failed process whose card was asked for; any pick from the list, a tab or the switch lets it go.
    shownHiddenId: null,
  };
  const saveHide = (on) => { try { if (on) store?.setItem(HIDE_KEY, '1'); else store?.removeItem(HIDE_KEY); } catch {} };
  let snapshot = null;
  let lastView = deriveView(null, ui);
  let userPos = readPos();
  let placedAt = [0, 0];
  let dragging = false;

  const send = (msg) => (api.send || R.send)?.(msg);

  function dotClassFor(agent, unreadCount = 0) {
    if (!agent) return unreadCount > 0 ? 'agb-dot warn' : 'agb-dot idle';
    if (isRed(agent)) return 'agb-dot err';
    if (agent.state === 'blocked' || agent.state === 'waiting' || agent.state === 'stale' || agent.state === 'quota' || agent.state === 'throttled') return 'agb-dot warn';
    if (agent.state === 'finished') return (agent.unreadEventIds?.length ?? 0) > 0 ? 'agb-dot ok blink' : 'agb-dot ok';
    if (agent.active) return 'agb-dot';
    return 'agb-dot idle';
  }

  function pillClassFor(agent) {
    if (!agent) return 'agb-pill idle';
    if (isRed(agent)) return 'agb-pill err';
    if (agent.state === 'blocked' || agent.state === 'waiting' || agent.state === 'stale' || agent.state === 'quota' || agent.state === 'throttled') return 'agb-pill warn';
    if (agent.state === 'finished') return 'agb-pill ok';
    if (agent.active) return 'agb-pill';
    return 'agb-pill idle';
  }

  const liveElapsedFor = (agent) => (agent ? C.liveElapsed(agent, snapshot?.now, Date.now()) : 0);

  // Copy on the header: the selected process's details; with none selected, the listed rows (and how many the
  // Hide failed switch keeps out of them, so a copy never reads as "that is all").
  function formatCopySummary() {
    const a = lastView.selectedAgent;
    if (a) return C.copyText(a, liveElapsedFor(a));
    const lines = lastView.rows.map((r) => `${r.name} [${r.lane}] ${stateLabel(r)} (${formatElapsed(liveElapsedFor(r))}): ${r.latestActivity || r.evidence || ''}`);
    const n = lastView.hiddenFailedCount;
    if (n > 0) lines.push(`(${n} failed process${n === 1 ? '' : 'es'} hidden)`);
    return lines.join('\n');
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

  // The detail pane: the process card of the selected process (process-card.js draws it, here and in the corner).
  function renderDetail(view) {
    const a = view.selectedAgent;
    detailEl.hidden = !a;
    // resized: its lines box was opened or folded, so the box is kept on screen again.
    C.render(detailEl, a, { host: 'box', dashboard: view.dashboard.available, send, elapsedMs: liveElapsedFor, resized: place });
  }

  function render() {
    mount();
    const view = deriveView(snapshot, {
      ...ui,
      notchEnabled: !!R.notch?.enabled,
      notchOpen: !!R.notch?.active,
      // The agents' corner, folded away with something in it (agent-home.js): a way back stays on screen.
      homeFolded: !!R.agentHome?.foldedWithContent,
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
          // If Hide failed keeps this one out of the list, its card is shown all the same: it was asked for.
          ui.shownHiddenId = n.agentId;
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
    tabsEl.hidden = !view.showTabs;
    tabAll.textContent = `All (${view.totalCount})`;
    tabActive.textContent = `Active (${view.activeCount})`;
    tabAttn.textContent = `Attention (${view.attentionCount})`;
    tabAll.dataset.active = String(view.filter === 'all');
    tabActive.dataset.active = String(view.filter === 'active');
    tabAttn.dataset.active = String(view.filter === 'attention');
    // Hide failed: there when something failed, and for as long as it is on.
    hideBtn.hidden = !view.canHideFailed;
    hideBtn.textContent = view.switchText;
    hideBtn.dataset.active = String(view.hideFailed);
    hideBtn.setAttribute('aria-pressed', String(view.hideFailed));
    hideBtn.title = view.hideFailed ? 'List failed processes again' : 'Hide failed processes from this list (nothing is removed)';
    hideBtn.setAttribute('aria-label', hideBtn.title);
    hiddenNoteEl.hidden = !view.hiddenNote;
    hiddenNoteEl.textContent = view.hiddenNote;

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
        const routeHint = [a.provider, a.model, a.route].filter(Boolean).join(' · ');
        lane.title = routeHint ? `${a.lane} — ${routeHint}` : a.lane;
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
          ui.shownHiddenId = null;
          render();
        };
        row.addEventListener('click', selectMe);
        row.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectMe(); }
          else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const idx = view.rows.findIndex((r) => r.id === a.id);
            const next = view.rows[(idx + (e.key === 'ArrowDown' ? 1 : view.rows.length - 1)) % view.rows.length];
            if (next) { ui.selectedId = next.id; ui.shownHiddenId = null; render(); }
          }
        });
        return row;
      }));
    } else {
      listEl.replaceChildren(mk('div', 'agb-empty', view.emptyText));
    }

    renderDetail(view);
    if (view.visible) {
      place();
      R.wake?.();
    }
    R.notch?.syncMonitorButtons?.();
  }

  // ---------- controls & dragging ----------
  // The folded bar stands in for the Agents button when the Jarvis bar is off or closed, so it follows the same rule
  // (agent-home.js, agentHomeButtonAction): a folded corner with something in it comes back first; else the box opens.
  const openOrRestore = () => {
    const home = R.agentHome;
    if (home && R.agentHomeButtonAction?.({ folded: home.folded, hasContent: home.hasContent }) === 'restore') home.unfold();
    else api.open();
  };
  barOpenBtn.addEventListener('click', (e) => { e.stopPropagation(); openOrRestore(); });
  barAckBtn.addEventListener('click', (e) => { e.stopPropagation(); send({ type: 'agent_monitor_ack', all: true }); });
  barDashBtn.addEventListener('click', (e) => { e.stopPropagation(); send({ type: 'agent_monitor_open', kind: 'dashboard' }); });
  barEl.addEventListener('click', (e) => { if (!dragging && !e.target.closest?.('button')) openOrRestore(); });

  ackAllBtn.addEventListener('click', (e) => { e.stopPropagation(); send({ type: 'agent_monitor_ack', all: true }); });
  dashBtn.addEventListener('click', (e) => { e.stopPropagation(); send({ type: 'agent_monitor_open', kind: 'dashboard' }); });
  copyBtn.addEventListener('click', (e) => { e.stopPropagation(); R.copyText?.(formatCopySummary(), copyBtn); });
  minBtn.addEventListener('click', (e) => { e.stopPropagation(); api.collapse(); });
  closeBtn.addEventListener('click', (e) => { e.stopPropagation(); api.close(); });

  const pickTab = (filter) => (e) => { e.stopPropagation(); ui.filter = filter; ui.shownHiddenId = null; render(); };
  tabAll.addEventListener('click', pickTab('all'));
  tabActive.addEventListener('click', pickTab('active'));
  tabAttn.addEventListener('click', pickTab('attention'));
  hideBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    ui.hideFailed = !ui.hideFailed;
    ui.shownHiddenId = null;
    saveHide(ui.hideFailed);
    render();
  });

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
      // A process asked for by name is shown even if Hide failed keeps its row out of the list.
      if (selectId) ui.selectedId = ui.shownHiddenId = String(selectId);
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
      ui.selectedId = ui.shownHiddenId = id ? String(id) : null;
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

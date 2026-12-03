// The process card: what one agent or outside run is, what it last said, and what can be done with it. One piece of
// code draws it for both agent cards: the running-agents box (agent-box.js) mounts it in its detail pane, the agents'
// corner (agent-home.js) mounts it under a row. It also holds what the two share, so they cannot drift apart: the
// palette and the button (.pcard-vars, .pcard-btn), how a state and a time read, and what counts as failed.
// Pure helpers work without a DOM (tested in test/agentbox.test.mjs).
// API: Jarvis.processCard .isRed(a) .isFailed(a) .stateLabel(a) .formatElapsed(ms) .liveElapsed(a, pictureAt, now)
//      .model(a, { host, dashboard, elapsedMs, armed }) .copyText(a, elapsedMs) .button(cls, text, title)
//      .render(container, a, { host, dashboard, send, elapsedMs }) .clear(container)
(() => {
  'use strict';
  const R = window.Jarvis;
  if (!R) return;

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
    throttled: 'Throttled (passes by itself)',
    finished: 'Finished',
    failed: 'Failed',
    stopped: 'Stopped',
  };

  function stateLabel(agent) {
    if (!agent) return 'Unknown';
    if (agent.attentionKind === 'timeout') return 'Timed out';
    if (agent.state === 'failed' && agent.retryable) return 'Failed · retryable';
    return STATE_LABELS[agent.state] || String(agent.state || 'Unknown');
  }

  /** A local clock time, HH:MM, for when a limit resets. */
  const clock = (ms) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  /** Usage in a few words: turns and tokens, and whether every turn's usage was reported. */
  function usageText(u) {
    if (!u || u.completeness === 'none-yet') return '';
    if (u.completeness === 'unmeasured') return 'usage: not measured';
    const k = (n) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : String(n));
    return `turns ${u.turns} · in ${k(u.in)} · out ${k(u.out)}${u.completeness === 'partial' ? ` · ${u.unmeasuredTurns} turn${u.unmeasuredTurns === 1 ? '' : 's'} unmeasured` : ''}`;
  }

  /** Painted red: it failed, or it timed out. */
  const isRed = (a) => !!a && (a.state === 'failed' || a.attentionKind === 'timeout');
  /** Failed: painted red and over. One that is still running is never failed, whatever its output says. */
  const isFailed = (a) => isRed(a) && !a.active;

  /** How long it has worked by now: the picture's figure, counted on for one that is still active. */
  function liveElapsed(a, pictureAt, nowMs) {
    const base = Number(a?.elapsedMs) || 0;
    if (!a?.active) return base;
    const t = Number(nowMs) || 0;
    return base + Math.max(0, t - (Number(pictureAt) || t));
  }

  // The buttons a card leaves out because the place it is mounted in already has them (the corner's row has its own
  // Stop, and Allow / Don't allow under a question).
  const HOST_LEAVES_OUT = { box: [], home: ['allow', 'deny', 'stop'] };

  /** What the card shows, as plain data: the same for both cards except `actions`. null for no process. */
  function model(a, { host = 'box', dashboard = false, elapsedMs = null, armed = false } = {}) {
    if (!a) return null;
    const chips = [];
    if (a.lane) chips.push({ text: String(a.lane) });
    chips.push({ text: `id: ${a.id}` });
    if (a.provider || a.route) {
      const routeText = a.provider && a.route ? `${a.provider} via ${a.route}` : String(a.provider || a.route);
      const misroute = String(a.provider || '').toLowerCase() === 'anthropic' && String(a.route || '').toLowerCase() === 'api';
      chips.push({ text: `route: ${routeText}`, ...(misroute ? { warn: true, title: 'Forbidden metered Anthropic API route' } : {}) });
    }
    if (a.model) chips.push({ text: `model: ${a.model}${a.effort ? ` ${a.effort}` : ''}` });
    if (a.exitCode != null) chips.push({ text: `exit: ${a.exitCode}` });
    // Turns and tokens as measured (agents.mjs), or plainly that they were not.
    const used = usageText(a.usage);
    if (used) chips.push({ text: used, ...(a.usage.completeness === 'partial' ? { title: 'A turn ended without the provider reporting its usage' } : {}) });
    if (a.projectDir) chips.push({ text: String(a.projectDir), title: String(a.projectDir) });

    const lines = [];
    if (a.askQuestion) lines.push(`Question: ${a.askQuestion}`);
    else if (a.evidence && a.evidence !== a.latestActivity) lines.push(`Evidence: ${a.evidence}`);
    if (a.latestActivity) lines.push(`Latest: ${a.latestActivity}`);
    if (a.retriedAs) lines.push(`Retried as ${a.retriedAs}`);
    else if (a.retryNote) lines.push(`Retry: ${a.retryNote}`);
    else if (a.retryable && !a.canRetry) lines.push(`Retryable${a.retryAt ? ` after ${clock(a.retryAt)}` : ''}: ask Jarvis to run it again`);
    const stderrTail = (a.stderrTail || []).slice(-4);
    const stdoutTail = (a.stdoutTail || []).slice(-5);
    if (stderrTail.length) lines.push('--- stderr ---', ...stderrTail);
    if (stdoutTail.length) lines.push('--- stdout ---', ...stdoutTail);

    const all = [];
    if ((a.unreadEventIds?.length ?? 0) > 0) all.push('ack');
    if (a.canAnswer) all.push('allow', 'deny');
    if (a.canStop) all.push('stop');
    // Only the operator's own press relaunches it, never by itself (it would spend the same limited pool).
    if (a.canRetry) all.push('retry');
    if (a.canOpenFolder) all.push('folder');
    if (a.source === 'external' && dashboard) all.push('dashboard');
    all.push('copy');
    const out = HOST_LEAVES_OUT[host] ?? [];

    return {
      id: String(a.id),
      name: String(a.name ?? 'Agent'),
      title: `${a.name ?? 'Agent'} · ${stateLabel(a)}`,
      hint: `${a.name ?? 'Agent'} (${a.id})`,
      elapsed: elapsedMs == null ? '' : formatElapsed(elapsedMs),
      chips,
      evidence: lines.join('\n') || 'Waiting for activity…',
      actions: all.filter((k) => !out.includes(k)),
      external: a.source === 'external',
      stopLabel: armed ? 'Confirm stop' : 'Stop',
      retryLabel: a.retryReady || !a.retryAt ? 'Retry now' : `Retry at ${clock(a.retryAt)}`,
      retryReady: !!a.retryReady,
    };
  }

  /** Copy details: the process's state and evidence, as text. */
  function copyText(a, elapsedMs) {
    if (!a) return '';
    const lines = [
      `${a.name} (${a.lane}) — ${stateLabel(a)} · ${formatElapsed(elapsedMs)}`,
      a.provider || a.route ? `Route: ${[a.provider, a.route].filter(Boolean).join(' via ')}` : '',
      a.model ? `Model: ${a.model}${a.effort ? ` (${a.effort})` : ''}` : '',
      a.projectDir ? `Project: ${a.projectDir}` : '',
      a.evidence ? `Evidence: ${a.evidence}` : a.latestActivity ? `Activity: ${a.latestActivity}` : '',
    ].filter(Boolean);
    const tail = [...(a.stderrTail || []), ...(a.stdoutTail || [])].slice(-6);
    if (tail.length) lines.push('', ...tail);
    return lines.join('\n');
  }

  R.processCard = { formatElapsed, stateLabel, isRed, isFailed, liveElapsed, model, copyText };

  if (typeof document === 'undefined') return;

  // ---------- styles: the palette, the button, the card ----------
  const css = `
.pcard-vars {
  --bg: rgba(5, 18, 20, .97); --bg-2: rgba(11, 32, 35, .92); --bg-3: rgba(16, 44, 48, .85);
  --ink: #e8fffa; --ink-2: #b4d8d1; --ink-3: #82aca4; --accent: #78ffe2;
  --line: rgba(120, 255, 226, .26); --line-hi: rgba(120, 255, 226, .52);
  --warn: #ffcf86; --warn-bg: rgba(255, 184, 77, .14); --warn-line: rgba(255, 207, 134, .58);
  --err: #ff8a78; --err-bg: rgba(255, 106, 67, .16); --err-line: rgba(255, 138, 120, .66);
  --ok: #5ef2a8;
}
.pcard-btn {
  all: unset; box-sizing: border-box; height: 22px; padding: 0 8px; border-radius: 6px;
  font: 600 10.5px/1 "Martian Mono", ui-monospace, monospace; color: var(--ink-2);
  background: rgba(120, 255, 226, .08); border: 1px solid rgba(120, 255, 226, .22);
  cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 4px; white-space: nowrap; flex: none;
  transition: background .12s ease, color .12s ease, border-color .12s ease;
}
.pcard-btn:hover { background: rgba(120, 255, 226, .18); color: #fff; border-color: var(--line-hi); }
.pcard-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.pcard-btn.primary { background: var(--accent); color: #032722; border-color: var(--accent); }
.pcard-btn.primary:hover { background: #a8ffed; color: #032722; }
.pcard-btn.warn { color: var(--warn); border-color: var(--warn-line); background: var(--warn-bg); }
.pcard-btn.warn:hover { background: rgba(255, 184, 77, .28); color: #fff; }
.pcard-btn.danger { color: #ffb4a8; border-color: var(--err-line); background: var(--err-bg); }
.pcard-btn.danger:hover { background: rgba(255, 106, 67, .3); color: #fff; }
.pcard-btn[data-active="true"] { background: rgba(120, 255, 226, .24); color: var(--accent); border-color: var(--accent); }
.pcard-btn[data-copied="true"] { background: var(--accent); color: #032722; border-color: var(--accent); }
.pcard-btn:disabled { opacity: .45; cursor: default; }
.pcard {
  display: flex; flex-direction: column; gap: 7px; color: var(--ink); text-transform: none; user-select: none;
  font: 430 11.5px/1.42 "Martian Mono", "Jarvis Arabic", ui-monospace, Menlo, Consolas, monospace;
}
.pcard[hidden], .pcard [hidden] { display: none !important; }
/* Where the card's place is short, the card scrolls as a whole: no part of it gives up its height (left to shrink,
   the lines box alone took the whole squeeze and was down to one line behind a scrollbar of its own). */
.pcard > * { flex: none; }
.pcard-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.pcard-title { font-size: 11.5px; font-weight: 700; color: var(--ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pcard-elapsed { font-size: 10px; color: var(--ink-3); flex: none; font-variant-numeric: tabular-nums; }
.pcard-meta { display: flex; flex-wrap: wrap; gap: 5px; }
.pcard-chip { font-size: 10px; color: var(--ink-2); background: rgba(120, 255, 226, .06); border: 1px solid rgba(120, 255, 226, .16); border-radius: 5px; padding: 2px 6px; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pcard-chip.warn { color: var(--err); background: var(--err-bg); border-color: var(--err-line); font-weight: 700; }
/* The lines box: the first eight lines, and no scrollbar of its own. A click (or Enter / Space) opens it to every
   line and folds it again; a mark in its corner says there is more, or that it can be folded. */
.pcard-evidence {
  position: relative; margin: 0; padding: 7px 9px; border-radius: 8px; background: #030b0c; border: 1px solid rgba(120, 255, 226, .16);
  color: var(--ink-2); font: 400 10.5px/1.42 "Martian Mono", ui-monospace, Menlo, Consolas, monospace;
  max-height: 119px; overflow: hidden; white-space: pre-wrap; overflow-wrap: anywhere; cursor: pointer;
  user-select: text; -webkit-user-select: text;
}
.pcard-evidence.open { max-height: none; }
.pcard-evidence:hover { border-color: var(--line-hi); }
.pcard-evidence:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
/* Folded with more below: the strip under the last whole line is covered, so no half line peeks out of it. */
.pcard-evidence[data-more="true"]::before { content: ""; position: absolute; left: 0; right: 0; bottom: 0; height: 7px; background: #030b0c; }
.pcard-evidence[data-more="true"]::after {
  content: "▾ more"; position: absolute; right: 1px; bottom: 1px; padding: 2px 8px 3px 14px; border-radius: 0 0 7px 0;
  background: linear-gradient(90deg, transparent, #030b0c 12px); color: var(--accent); font-weight: 600;
}
.pcard-evidence.open::after { content: "▴ less"; position: static; display: block; padding: 4px 0 0; background: none; text-align: right; color: var(--accent); font-weight: 600; }
.pcard-acts { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
`;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  /** The one button both cards use. */
  const button = (cls, text, title) => {
    const b = mk('button', `pcard-btn ${cls}`.trim(), text);
    b.type = 'button';
    if (title) { b.title = title; b.setAttribute('aria-label', title); }
    return b;
  };

  // What each container shows now. A card is rebuilt only when what it says changes: a new picture that says the
  // same leaves the page alone, so a click lands on the button it aimed at and selected text stays selected.
  const cards = new WeakMap();

  function clear(container) {
    const st = cards.get(container);
    if (st) { clearTimeout(st.armTimer); cards.delete(container); }
    container.replaceChildren();
  }

  /**
   * Draws the process card for `agent` into `container` (again: only if it now says something else).
   * ctx: host ('box' | 'home'), dashboard (is there one to open), send (to the sidecar), elapsedMs (agent → ms).
   */
  function render(container, agent, ctx = {}) {
    if (!agent) { clear(container); return; }
    let st = cards.get(container);
    if (!st) {
      st = { sig: '', id: null, armed: false, armTimer: 0, pressed: false, wide: false, elapsedEl: null };
      cards.set(container, st);
      container.classList.add('pcard', 'pcard-vars');
    }
    // Another process: Stop is not armed for it, and its lines box starts folded.
    if (st.id !== String(agent.id)) { st.armed = false; st.wide = false; clearTimeout(st.armTimer); }
    st.id = String(agent.id);
    st.agent = agent;
    st.ctx = ctx;
    const a = agent;
    const send = (msg) => ctx.send?.(msg);
    const elapsedNow = () => (ctx.elapsedMs ? ctx.elapsedMs(a) : null);
    const m = model(a, { host: ctx.host, dashboard: !!ctx.dashboard, elapsedMs: elapsedNow(), armed: st.armed });
    // A button that was pressed is drawn again with the next picture, as it always was: it does not stay switched off.
    const sig = JSON.stringify([m.id, m.title, m.chips, m.evidence, m.actions, m.stopLabel, m.retryLabel, m.retryReady, ctx.host ?? 'box']);
    if (sig === st.sig && !st.pressed) {
      if (st.elapsedEl) st.elapsedEl.textContent = m.elapsed;
      return;
    }
    st.sig = sig;
    st.pressed = false;
    const again = () => { if (cards.get(container) === st) render(container, st.agent, st.ctx); };

    const head = mk('div', 'pcard-head');
    const title = mk('span', 'pcard-title', m.title);
    title.title = m.hint;
    const elapsed = mk('span', 'pcard-elapsed', m.elapsed);
    elapsed.dataset.elapsedId = m.id;
    st.elapsedEl = elapsed;
    head.append(title, elapsed);

    const meta = mk('div', 'pcard-meta');
    for (const c of m.chips) {
      const chip = mk('span', c.warn ? 'pcard-chip warn' : 'pcard-chip', c.text);
      if (c.title) chip.title = c.title;
      meta.append(chip);
    }

    // The lines box: folded to its first lines, opened to all of them by a click or a key (not by the click that
    // ends a selection of its text). Open or folded is the card's own state, kept while it shows the same process.
    const pre = mk('pre', 'pcard-evidence', m.evidence);
    pre.tabIndex = 0;
    pre.setAttribute('role', 'button');
    const showWide = () => {
      pre.classList.toggle('open', st.wide);
      pre.setAttribute('aria-expanded', String(st.wide));
      pre.title = st.wide ? 'Click to fold these lines' : 'Click to read all of it';
      // Is there more than the folded box shows? Measured on the page; a page that cannot measure says no.
      pre.dataset.more = String(!st.wide && pre.scrollHeight > pre.clientHeight + 1);
    };
    const toggleWide = () => { st.wide = !st.wide; showWide(); st.ctx?.resized?.(); };
    pre.addEventListener('click', (e) => {
      e.stopPropagation();
      const sel = typeof getSelection === 'function' ? getSelection() : null;
      if (sel && !sel.isCollapsed && pre.contains(sel.anchorNode)) return;
      toggleWide();
    });
    pre.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleWide(); } });

    const acts = mk('div', 'pcard-acts');
    const has = (k) => m.actions.includes(k);
    if (has('ack')) {
      const b = button('warn pcard-ack', 'Acknowledge', `Acknowledge alerts for ${m.name}`);
      b.addEventListener('click', (e) => { e.stopPropagation(); send({ type: 'agent_monitor_ack', agentId: a.id }); });
      acts.append(b);
    }
    if (has('allow')) {
      const allowB = button('primary pcard-allow', 'Allow', `Allow ${m.name}`);
      const denyB = button('pcard-deny', "Don't allow", `Decline ${m.name}`);
      const answer = (allow) => (e) => { e.stopPropagation(); allowB.disabled = denyB.disabled = true; st.pressed = true; send({ type: 'agent_answer', id: a.id, allow }); };
      allowB.addEventListener('click', answer(true));
      denyB.addEventListener('click', answer(false));
      acts.append(allowB, denyB);
    }
    if (has('retry')) {
      const retryB = button('primary pcard-retry', m.retryLabel, m.retryReady ? `Launch ${m.name} again` : `${m.name} can be retried once its limit resets`);
      retryB.disabled = !m.retryReady;
      retryB.addEventListener('click', (e) => { e.stopPropagation(); retryB.disabled = true; st.pressed = true; send({ type: 'agent_monitor_retry', id: a.id }); });
      acts.append(retryB);
    }
    if (has('stop')) {
      // Stop asks first: the first press arms it (Confirm stop), the second stops; 4 s puts it back.
      const stopB = button('danger pcard-stop', m.stopLabel, st.armed ? `Confirm stopping ${m.name}` : `Stop ${m.name}`);
      stopB.addEventListener('click', (e) => {
        e.stopPropagation();
        clearTimeout(st.armTimer);
        if (!st.armed) {
          st.armed = true;
          st.armTimer = setTimeout(() => { st.armed = false; again(); }, 4000);
          again();
          return;
        }
        st.armed = false;
        st.pressed = true;
        stopB.disabled = true;
        stopB.textContent = 'Stopping…';
        send({ type: 'agent_stop', id: a.id });
      });
      acts.append(stopB);
    }
    if (has('folder')) {
      const b = button('pcard-folder', m.external ? 'Run folder' : 'Open folder', `Open folder for ${m.name}`);
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        if (m.external) send({ type: 'agent_monitor_open', kind: 'run_dir', id: a.id });
        else send({ type: 'agent_folder', id: a.id });
      });
      acts.append(b);
    }
    if (has('dashboard')) {
      const b = button('pcard-dash', 'HTML Dashboard', 'Open refreshing AgentOps HTML dashboard');
      b.addEventListener('click', (e) => { e.stopPropagation(); send({ type: 'agent_monitor_open', kind: 'dashboard' }); });
      acts.append(b);
    }
    if (has('copy')) {
      const b = button('pcard-copy', 'Copy details', `Copy status and evidence for ${m.name}`);
      b.addEventListener('click', (e) => { e.stopPropagation(); R.copyText?.(copyText(a, elapsedNow() ?? 0), b); });
      acts.append(b);
    }

    container.replaceChildren(head, meta, pre, acts);
    showWide();
  }

  Object.assign(R.processCard, { button, render, clear });
})();

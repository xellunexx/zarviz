// Tauri host bridge. The shell calls __jarvisPtr(x, y) with the real cursor each frame and
// __jarvisHost(msg) with messages from the sidekick's brain (the gg-agent sidecar).
// The page answers through set_hot (click-through; set_hit_rects on Linux), set_typing (keyboard focus) and sidecar_send.
// A no-op outside Tauri.
(() => {
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) return;
  const send = (msg) => invoke('sidecar_send', { msg }).catch(() => {});
  const typing = (on) => invoke('set_typing', { on }).catch(() => {});
  Jarvis.send = send;
  // Drawings (ink.js) talk to the sidecar (started, waits done, buttons, closed cards) and arm the shell's click watch.
  if (Jarvis.ink) { Jarvis.ink.send = send; Jarvis.ink.invoke = (cmd, args) => invoke(cmd, args).catch(() => {}); }
  // The agents' corner (agent-home.js) and running-agents box (agent-box.js): controls talk to the sidecar.
  if (Jarvis.agentHome) Jarvis.agentHome.send = send;
  if (Jarvis.agentBox) Jarvis.agentBox.send = send;
  // The holographic 3D stage (holo-stage.js): lifecycle, snapshots, node clicks and render errors go to the sidecar.
  if (Jarvis.holoStage) Jarvis.holoStage.onEvent = (ev) => send(ev);
  window.__jarvisClick = (x, y) => Jarvis.ink?.click(x, y);

  window.__jarvisSafe = (s) => Jarvis.setSafe?.(s);
  // macOS: the voice helper can draw the cursor-form sidekick while it just follows the cursor (agent.js nativeStep,
  // voice/buddy.swift). Not available (Windows, helper not running): the page keeps drawing it.
  let buddyOff = /Mac/.test(navigator.platform) ? 0 : Infinity;
  const buddyGone = (ms) => { buddyOff = performance.now() + ms; Jarvis.buddy.onEvent?.({ state: 'gone' }); };
  Jarvis.buddy = {
    onEvent: null,
    available: () => performance.now() > buddyOff,
    show: (msg) => invoke('buddy', { msg: { ...msg, on: true } }).then((ok) => { if (!ok) buddyGone(10000); }, () => buddyGone(60000)),
    hide: () => invoke('buddy', { msg: { on: false } }).catch(() => {}),
  };
  window.__jarvisBuddy = (m) => { Jarvis.wake?.(); Jarvis.buddy.onEvent?.(m); };
  // handsBusy(): Jarvis is acting in another app (it may take the real cursor), so clicks always go through.
  // It is a lease, not a switch. Only the matching "done" used to turn it off, so when the helper, an operator agent
  // or the sidecar itself was killed mid-action (a timeout, a crash) the "done" never came and every control on the
  // overlay stayed dead: Open folder, Stop, Allow, the capsule. Each sign of life (on, a step, taking the cursor)
  // starts it again; with none, it runs out a little after the longest one action may take (120 s, tools.mjs hands).
  const HANDS_LEASE_MS = 125_000;
  let hot = null, cursor = null, handsUntil = 0;
  const handsBusy = () => {
    if (!handsUntil) return false;
    if (performance.now() < handsUntil) return true;
    handsUntil = 0;
    getAgent()?.hand?.end(); // the Sidekick takes its own cursor form back, as on a normal "done"
    return false;
  };
  // Linux ("x11" or "wayland", set by the shell): clicks are let through by region instead (below).
  const LINUX = !!window.JARVIS_LINUX;
  const setHot = (h) => { if (!LINUX && h !== hot) { hot = h; invoke('set_hot', { hot: h }).catch(() => { hot = null; }); } };
  window.__jarvisPtr = (x, y, t) => {
    if (!window.Jarvis?.ptr) return;
    cursor = [x, y];
    Jarvis.ink?.ptr(x, y);
    Jarvis.askBar?.ptr(x, y);
    Jarvis.holoStage?.ptr(x, y);
    const h = Jarvis.ptr(x, y, t);
    setHot(h && !handsBusy() && !Jarvis.game);
  };
  // The shell only sends the cursor when it moves, but what's under a resting cursor can change (an Allow button
  // grows into place there while a reply is spoken): look again a few times a second, or a click on it goes to the
  // app below until the mouse moves. Linux sends its click areas on a timer of its own (below).
  if (!LINUX) setInterval(() => { if (cursor && window.Jarvis?.ptr) setHot(Jarvis.ptr(cursor[0], cursor[1]) && !handsBusy() && !Jarvis.game); }, 120);
  // macOS: a fullscreen game is in front (fullscreen.rs). It holds the cursor, so every click is its own and the
  // Sidekick stops following the cursor (agent.js).
  window.__jarvisGame = (on) => { if (!window.Jarvis) return; Jarvis.game = !!on; if (on) setHot(false); };

  // Linux: click-through by region. On Wayland the cursor can't be followed over other apps, so instead of flipping
  // the whole window as the cursor comes and goes, the page says which rectangles take clicks (Jarvis, its
  // bubbles, cards and buttons) and the shell makes them the window's input shape. X11 sessions work the same way.
  if (LINUX) {
    let sent = '', sentAt = 0;
    setInterval(() => {
      if (!window.Jarvis?.hitTest) return;
      const rects = [];
      // A box with no size (hidden: display:none reports 0x0 at the corner) takes no clicks.
      const grown = (r) => { if (r[2] > 0 && r[3] > 0) rects.push(Math.floor(r[0]) - 8, Math.floor(r[1]) - 8, Math.ceil(r[2]) + 16, Math.ceil(r[3]) + 16); };
      // Desktop pop-ups off: the outside boxes are hidden, so they take no clicks either.
      const outside = desktopPopups;
      if (outside) for (const r of Jarvis.inkRects?.() ?? []) grown(r);
      const card = outside ? Jarvis.panelRect?.() : null;
      if (card) grown(card);
      const bar = Jarvis.askBarRect?.();
      if (bar) grown(bar);
      if (outside) for (const r of Jarvis.homeRects?.() ?? []) grown(r);
      if (outside) for (const r of Jarvis.holoRects?.() ?? []) grown(r);
      const pins = outside ? Jarvis.pinsRect?.() : null;
      if (pins) grown(pins);
      const capsule = Jarvis.notchTakes?.() ? Jarvis.notchRect?.() : null;
      if (capsule) grown(capsule);
      const agentBox = outside ? Jarvis.agentBoxRect?.() : null;
      if (agentBox) grown(agentBox);
      // Sampled a little past the canvas: hit areas can reach beyond what's drawn.
      const box = Jarvis.hitBox();
      if (box) rects.push(...Jarvis.hitRects(Jarvis.hitTest, [box[0] - 48, box[1] - 48, box[2] + 96, box[3] + 96]));
      const key = rects.join(','), now = performance.now();
      // Sent when it changes, and again every couple of seconds in case the window's shape was reset under it.
      if (key === sent && now - sentAt < 2000) return;
      sent = key; sentAt = now;
      invoke('set_hit_rects', { rects }).catch(() => { sent = ''; });
    }, 120);
  }

  let agent = null;
  const getAgent = () => (agent ??= Jarvis.tiles?.find((t) => t.creature?.agent)?.creature.agent ?? null);
  // Background agents still working or waiting for a yes, by id, as the sidecar last described each one.
  const liveAgents = new Map();

  // ---------- typing: an input bubble, or the field beside the cursor ----------
  // The bubble (API keys, Allow/Decline, the area follow-up): a real (invisible) input collects keys, so paste, IME
  // and key repeat all just work. Type to ask (m.bar) shows its own field beside the cursor instead (ask-bar.js).
  const field = document.createElement('input');
  Object.assign(field.style, { position: 'fixed', left: '0', top: '0', width: '1px', height: '1px', opacity: '0', pointerEvents: 'none' });
  // Its name is its look's (the sidecar's LOOKS).
  const NAMES = { jarvis: 'JARVIS', glayos: 'GlayOS', ultren: 'Ultren', sarah: 'Sarah', adrian: 'Adrian', rita: 'Rita X' };
  field.setAttribute('aria-label', 'Message for Jarvis');
  field.autocomplete = 'off'; field.spellcheck = false;
  document.addEventListener('DOMContentLoaded', () => document.body.appendChild(field));
  if (document.body) document.body.appendChild(field);

  let ask = null;
  const bar = Jarvis.askBar;
  const focusField = () => { typing(true); setTimeout(() => (ask?.bar ? bar.focus() : field.focus()), 30); ask?.h.focus(true); };
  // Enter sends and Esc closes, in the bubble's hidden input and in the field (where Shift+Enter adds a line).
  const askKey = (e, text, lines = false) => {
    if (e.key === 'Enter' && !e.isComposing && !(lines && e.shiftKey)) { e.preventDefault(); finishAsk(text); }
    else if (e.key === 'Escape') { e.preventDefault(); finishAsk(null); }
  };
  const finishAsk = (text, trusted = false, outcome = null) => {
    if (!ask) return;
    const { id, h, label } = ask;
    const ask0 = ask;
    ask = null;
    if (label != null) field.setAttribute('aria-label', label);
    field.blur(); field.value = '';
    typing(false);
    // Which choice was picked, in its visible words: the capsule flashes it so the answer visibly lands.
    const ci = ask0.choices ? (ask0.choiceValues ? ask0.choiceValues.indexOf(text) : (text === 'yes' ? 0 : -1)) : -1;
    h.close(ci >= 0 ? ask0.choices[ci] : null);
    if (id) send({ type: 'answer', id, text, ...(trusted ? { trusted: true } : {}), ...(outcome ? { outcome } : {}) });
    // A typed request: the capsule comes out now, not when the brain gets round to starting the turn.
    if (id && text && ask0?.bar && notchOn()) N().begin();
  };
  const openAsk = (m) => {
    const a = getAgent();
    if (!a) return;
    if (ask) finishAsk(null, false, 'unanswered');
    if (m.bar && bar && !m.mask && !m.choices) {
      // What it's saying stays up while you type: only what's sent interrupts it.
      ask = { id: m.id, bar: true, h: { close: () => bar.close(), focus() {} }, choices: null, choiceValues: null, trustedOnly: false, sel: -1, label: null };
      bar.open({
        placeholder: m.prompt || m.placeholder || '', value: m.value || '', label: field.getAttribute('aria-label'), cursor,
        onKey: (e) => askKey(e, bar.value, true), onPress: focusField, onBlur: () => typing(false), onLeft: () => finishAsk(null, false, 'unanswered'),
      });
      focusField();
      return;
    }
    endTalk();
    field.value = '';
    field.type = m.mask ? 'password' : 'text';
    // The question goes in the placeholder, so the bubble reads "Paste your API key…" until you type.
    const question = m.prompt || m.placeholder || '';
    // A yes/no (or structured choice list for trusted self-edit approvals).
    const choices = Array.isArray(m.choices) && m.choices.length ? m.choices.map(String) : null;
    const choiceValues = Array.isArray(m.choiceValues) && choices && m.choiceValues.length === choices.length ? m.choiceValues : null;
    const trustedOnly = !!m.trustedOnly;
    const pickChoice = (i, trusted = false) => {
      if (trustedOnly && !trusted) return;
      const val = choiceValues ? (choiceValues[i] ?? null) : (i === 0 ? 'yes' : null);
      const outcome = val === null || val === 'deny' ? 'no' : 'yes';
      finishAsk(val, trusted, outcome);
    };
    const h = capR() && choices && !m.mask
      ? N().prompt(question, choices, pickChoice)
      : a.prompt({ placeholder: question, mask: m.mask, onPress: focusField, choices, onChoose: pickChoice });
    ask = { id: m.id, h, choices, choiceValues, trustedOnly, sel: -1, label: null };
    if (choices) {
      ask.label = field.getAttribute('aria-label');
      const keyHint = choiceValues?.includes('session')
        ? 'Press Y to approve once, S for session approval, or N to decline.'
        : 'Press Y to allow or N to decline.';
      field.setAttribute('aria-label', `${question} ${keyHint}`);
    }
    focusField();
  };
  // The bubble draws the caret where the field has it, so moving back to fix a word shows where typing goes.
  const syncField = () => ask && !ask.bar && !ask.choices && ask.h.set(field.value, field.selectionDirection === 'backward' ? field.selectionStart : field.selectionEnd);
  field.addEventListener('input', syncField);
  field.addEventListener('select', syncField);
  field.addEventListener('keyup', syncField);
  field.addEventListener('keydown', (e) => {
    if (!ask || ask.bar) return;
    if (ask.choices) {
      if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
      e.preventDefault();
      const trusted = e.isTrusted === true;
      if (ask.trustedOnly && !trusted) return;
      const n = ask.choices.length, key = e.key.toLowerCase();
      const vals = ask.choiceValues;
      if (key === 'y') finishAsk(vals ? (vals.includes('once') ? 'once' : vals[0]) : 'yes', trusted, 'yes');
      else if (key === 's' && vals?.includes('session')) finishAsk('session', trusted, 'yes');
      else if (key === 'n' || key === 'escape') finishAsk(vals?.includes('deny') ? 'deny' : null, trusted, 'no');
      else if (key === 'tab' || key === 'arrowright' || key === 'arrowleft') {
        const back = key === 'arrowleft' || (key === 'tab' && e.shiftKey);
        ask.sel = ask.sel < 0 ? (back ? n - 1 : 0) : (ask.sel + (back ? n - 1 : 1)) % n;
        ask.h.select(ask.sel);
      } else if ((key === 'enter' || key === ' ') && ask.sel >= 0) {
        const val = vals ? (vals[ask.sel] ?? null) : (ask.sel === 0 ? 'yes' : null);
        finishAsk(val, trusted, val === null || val === 'deny' ? 'no' : 'yes');
      }
      return;
    }
    setTimeout(syncField, 0); // arrows, Home and End move the caret without an input event
    askKey(e, field.value);
  });
  field.addEventListener('blur', () => ask?.h.focus(false));

  // ---------- agent events -> body language ----------
  let speech = null, thought = null, nextMood = null, listen = null, heard = null, responding = false;
  // waveTurn: a spoken question whose "thinking" shows as dots beside the cursor (macOS), so the Sidekick
  // shows no thought cloud of its own. research: this turn's answer broke down into points, so it goes on the card.
  let hearing = false; // a voice take is open (the mic is on), so Esc can cancel it
  let waveTurn = false, research = false, heardText = false, spoken = '', fromWeb = false, listenTake = 0;
  // agentish: they asked for an agent, so the agents' corner hatches one instead of the thought cloud.
  let agentish = false;
  // An answer that turns into points (or cites sources) reads better on the card than in a bubble.
  const LISTY = /\n\s*(?:[-*•]|\d+[.)])\s+\S|\n\s*sources?\s*:/i;
  const panel = () => {
    const p = Jarvis.panel;
    if (p && !p.onLink) p.onLink = (url) => send({ type: 'open_link', url });
    return p;
  };
  // The card opens just past the cursor and the Sidekick beside it.
  const near = () => (cursor ? { cursor, buddy: getAgent()?.pos } : null);
  const webStatus = (anim) => (anim.variant === 'fetch' && anim.detail ? `Reading ${anim.detail}` : 'Searching the web');
  const jobs = [];
  let current = null;
  const MOODS = { hype: 'happy', wave: 'happy', upset: 'annoyed', remind: 'concerned', motivate: 'determined' };
  // Notch mode (notch.js): the turn plays in the capsule at the notch instead of beside the cursor.
  const notchOn = () => !!Jarvis.notch?.enabled;
  // One place per setting: in notch mode everything (state and replies) is in the capsule.
  const capR = notchOn;
  const N = () => Jarvis.notch;
  let showThoughts = false, showActivity = true;
  // Desktop pop-ups (the sidecar's uiwire.mjs owns the table and sends it as popup_policy): OFF hides agent cards,
  // thoughts, outputs, text briefs and event pop-ups outside the Jarvis window, never Jarvis's own creature, speech
  // bubble, capsule or ask field. A message is dropped only when the table says 'suppress'; 'keep' ones update their
  // hidden boxes; everything else plays as usual. With no table yet nothing is dropped (ON is today's behaviour).
  let desktopPopups = true, popupPolicy = null, lastMonitor = null;
  const verdictOf = (m) => {
    if (desktopPopups) return 'show';
    const rules = popupPolicy?.rules ?? {}, sub = m.e?.type ?? m.op;
    return (sub != null && rules[`${m.kind}:${sub}`]) || rules[m.kind] || 'show';
  };
  // Hidden, not cleared (saved pins and agent rows come back on ON). A box made later (the answer card registers on
  // first use) is tagged on the next message.
  const popupStyle = document.createElement('style');
  popupStyle.textContent = '.jv-popup-off{display:none!important}';
  document.head?.appendChild?.(popupStyle);
  // Hidden boxes take no clicks either. Some hit tests read stored geometry, not the page (a pinned drawn card, the
  // hologram's rect, the agent box), so display:none alone would leave an invisible box catching clicks: while OFF
  // each outside surface's hit test answers no. One entry per outside surface that has its own hit test.
  const POPUP_HITS = { card: 'panelHit', ink: 'inkHit', pins: 'pinsHit', agents: 'homeHit', 'agent-box': 'agentBoxHit', holo: 'holoHit' };
  const gatePopupHits = (outside) => {
    for (const [id, fn] of Object.entries(POPUP_HITS)) {
      const f = Jarvis[fn];
      if (!outside.has(id) || typeof f !== 'function' || f.popupGated) continue;
      const g = (...a) => (desktopPopups ? f(...a) : false);
      g.popupGated = true;
      Jarvis[fn] = g;
    }
  };
  const syncPopupSurfaces = () => {
    const outside = new Set(popupPolicy?.outside ?? []);
    gatePopupHits(outside);
    for (const s of Jarvis.surface?.list?.() ?? []) {
      if (!outside.has(s.id)) continue;
      for (const e of s.els ?? (s.el ? [s.el] : [])) e.classList?.toggle('jv-popup-off', !desktopPopups);
    }
  };
  const thoughtsOn = () => desktopPopups && (Jarvis.notch ? !!Jarvis.notch.thoughtsShown : showThoughts);
  if (Jarvis.notch) {
    Jarvis.notch._busy = () => responding;
    Jarvis.notch.onThoughtsOff = () => { if (thought) { thought.end(); thought = null; } };
  }
  const toolWords = (anim) => {
    if (anim.tool === 'web') return webStatus(anim);
    const w = [anim.label, anim.detail].filter(Boolean).join(' ');
    return w ? w[0].toUpperCase() + w.slice(1) : 'Working';
  };
  const endTalk = () => { speech?.end(); thought?.end(); speech = thought = null; };
  // Auto-listen: a spoken question answered with a question. Once the bubble has typed it out and the voice has said
  // it, and a short pause, the mic opens hands-free. Anything the user does first drops it.
  let autoListen = null;
  const dropAutoListen = () => { if (autoListen) { clearInterval(autoListen.t); autoListen = null; } };
  function waitThenListen(l) {
    dropAutoListen();
    const t0 = Date.now(), me = { quietAt: 0 };
    me.t = setInterval(() => {
      if (autoListen !== me) return;
      if (Date.now() - t0 > 90_000 || ask) return dropAutoListen();
      const done = !getAgent()?.typing() && (Jarvis.voiceOut ? Jarvis.voiceOut.finished(l.speech) : true);
      if (!done) { me.quietAt = 0; return; }
      me.quietAt ||= Date.now();
      if (Date.now() - me.quietAt < 400) return;
      dropAutoListen();
      send({ type: 'auto_listen', turn: l.turn });
    }, 100);
    autoListen = me;
  }

  // Wake word: once a reply has been typed out and said, the sidecar may listen for "Hey Jarvis" again.
  let saidWatch = null;
  function reportSaid(rid) {
    clearInterval(saidWatch);
    const t0 = Date.now();
    saidWatch = setInterval(() => {
      const done = !getAgent()?.typing() && (Jarvis.voiceOut ? Jarvis.voiceOut.finished(rid) : true);
      if (!done && Date.now() - t0 < 90_000) return;
      clearInterval(saidWatch); saidWatch = null;
      send({ type: 'reply_said' });
    }, 200);
  }

  async function playTools() {
    if (current) return;
    while (jobs.length) {
      // Falling behind (lots of quick parallel calls): skip ones that already finished.
      while (jobs.length > 2 && jobs[0].result !== undefined) jobs.shift();
      const job = jobs.shift(), a = getAgent();
      if (!a) break;
      current = job;
      job.h = a.tool(job.anim.tool, { variant: job.anim.variant, label: job.anim.label, detail: job.anim.detail, live: true, rect: job.target, rectName: job.targetName });
      if (job.image) job.h.state.image = job.image;
      if (job.result !== undefined) job.h.done(!job.result);
      await job.h.closed;
      current = null;
    }
    // Every queued tool has finished but the turn is still going: keep a quiet thinking tag up only if thoughts are enabled.
    if (responding && !notchOn() && thoughtsOn() && !speech && !thought && !listen?.open && !research && !agentish && !Jarvis.ink?.playing) {
      thought = getAgent()?.think('', { stream: true, quiet: true }) ?? null;
    }
  }
  const settle = (id, isError) => {
    const job = current?.id === id ? current : jobs.find((j) => j.id === id);
    if (!job) return;
    job.result = isError;
    job.h?.done(!isError);
  };

  // While a drawing plays, the rest of the answer (its last line, the end of the turn) waits for it, so the reply's
  // bubble doesn't ride along on the drawing cursor. Drawings themselves, and a new request or an error, never wait.
  let deferred = null;
  const PASS = new Set(['draw', 'ink_clear', 'ink_stale', 'start', 'error', 'tool_target', 'tool_image', 'list_items']);
  function onAgent(e) {
    if (e.type === 'start' || e.type === 'error') flushDeferred();
    // Notch mode: the words and the end of the turn go to the capsule, never held behind a drawing.
    if (capR() && (e.type === 'text' || e.type === 'done') && !deferred) { agentEvent(e); return; }
    if (deferred && !PASS.has(e.type)) { deferred.push(e); return; }
    if (!PASS.has(e.type) && ['text', 'done', 'emote', 'trail'].includes(e.type) && Jarvis.ink?.playing) {
      deferred = [e];
      // Never held for good, even if a drawing gets stuck.
      Promise.race([Jarvis.ink.whenIdle(), new Promise((r) => setTimeout(r, 150_000))]).then(flushDeferred);
      return;
    }
    agentEvent(e);
  }
  function flushDeferred() { const q = deferred; deferred = null; for (const e of q ?? []) agentEvent(e); }
  function agentEvent(e) {
    const a = getAgent();
    if (!a) return;
    switch (e.type) {
      case 'start':
        dropAutoListen();
        // A new request: no tool of an earlier one is still running, whatever was missed (a cut-off call). Its tag
        // ends instead of staying up, with this request's tags queued behind it.
        for (const j of [current, ...jobs]) if (j && j.result === undefined) { j.result = false; j.h?.done(true); }
        // Nor is it still working in another app, even if that work's end was missed.
        a.hand?.end();
        responding = true;
        if (!notchOn()) a.working?.(true);
        else if (!a.pen?.held && a.visible) a.hide();
        Jarvis.voiceOut?.warm?.();
        heard = null;
        research = false; fromWeb = false; spoken = '';
        agentish = !!e.agentish;
        // The agents' corner hatch is a pop-up: with Desktop pop-ups off the turn starts as any other.
        if (agentish && desktopPopups) {
          const p = a.visible ? [a.pos.x, a.pos.y - a.pos.r - 28] : cursor ? [cursor[0] + 30, cursor[1] + 26] : [innerWidth / 2, innerHeight / 3];
          Jarvis.agentHome?.hatch(p);
        } else if (notchOn()) N().begin();
        else {
          N()?.clearThoughts?.();
          if (thoughtsOn() && !listen?.open && !waveTurn) thought = a.think('', { stream: true });
        }
        break;
      case 'thinking':
        if (!thoughtsOn()) break;
        if (notchOn()) { if (!research && !agentish) N().think(e.text); break; }
        N()?.recordThought?.(e.text);
        if (speech || listen?.open || research || agentish || (waveTurn && !a.visible)) break;
        if (!thought) thought = a.think('', { stream: true, quiet: true });
        thought.append(e.text);
        break;
      case 'text': {
        if (listen?.open) break;
        if (research) {
          if (research === 'looking') { research = 'writing'; panel()?.status('Writing it up'); }
          panel()?.append(e.text);
          break;
        }
        if (capR()) {
          // An answer that turns into points moves to the card, as it does from the bubble (not with Desktop pop-ups
          // off: the card is outside the Jarvis window, and the reply is Jarvis's own speech).
          if (desktopPopups && LISTY.test(spoken + e.text)) {
            const so = (spoken + e.text).replace(/^\s+/, '');
            spoken = ''; research = 'writing';
            N().reset(); N().tool('Writing it up');
            panel()?.open({ status: 'Writing it up', near: near() }).append(so);
            break;
          }
          nextMood = null;
          spoken += e.text;
          N().text(e.text);
          break;
        }
        if (desktopPopups && speech && LISTY.test(spoken + e.text)) {
          // Move what's been said so far onto the card and carry on there.
          const so = (spoken + e.text).replace(/^\s+/, '');
          speech.end(); a.hush(); speech = null; spoken = '';
          research = 'writing';
          panel()?.open({ status: 'Writing it up', near: near() }).append(so);
          break;
        }
        let text = e.text;
        if (!speech) {
          // A fresh bubble never starts with the space that joins a follow-up turn.
          text = text.replace(/^\s+/, '');
          if (!text) break;
          // say() morphs an open thought cloud into the speech bubble, so drop the thought handle.
          thought = null;
          speech = a.say('', { stream: true, mood: nextMood });
          nextMood = null;
        }
        speech.append(text);
        spoken += text;
        break;
      }
      case 'tool':
        if (listen?.open) break;
        // Tools with nothing to show (listing commitments) don't interrupt the bubble.
        if (!e.anim) break;
        if (notchOn()) {
          if (e.anim.tool === 'web') { fromWeb = true; if (research) { research = 'looking'; panel()?.status(webStatus(e.anim)); break; } }
          N().tool(toolWords(e.anim));
          break;
        }
        N()?.recordTool?.(toolWords(e.anim));
        endTalk();
        // The web: just the task tag ("searching the web"), and the answer is said in the bubble. The card is for an
        // answer that breaks down into points (LISTY), not every lookup; one already open this turn says what it checks.
        if (e.anim.tool === 'web') {
          fromWeb = true;
          if (research) { research = 'looking'; panel()?.status(webStatus(e.anim)); break; }
        }
        jobs.push({ id: e.id, anim: e.anim }); playTools();
        break;
      case 'tool_end':
        settle(e.id, e.isError);
        break;
      // A drawing's next segment (beats with their places already on screen), or clearing what's drawn.
      case 'draw':
        endTalk();
        if (notchOn()) N().yieldTo('Showing you');
        Jarvis.ink?.play(e);
        break;
      case 'ink_clear': Jarvis.ink?.clear(e); break;
      case 'ink_stale': Jarvis.ink?.stale(); break;
      // A drawn list's items after the user added or edited one on the card.
      case 'list_items': Jarvis.ink?.listItems?.(e.part, e.items); break;
      case 'tool_target': {
        // The real window being captured, in global screen points → this overlay's coordinates.
        const job = current?.id === e.id ? current : jobs.find((j) => j.id === e.id);
        if (!job || !e.window?.bounds) break;
        const [x, y, w, h] = e.window.bounds, o = Jarvis.origin ?? { x: 0, y: 0 };
        const rect = [x - o.x, y - o.y, x - o.x + w, y - o.y + h];
        job.target = rect; job.targetName = e.window.app;
        job.h?.target(rect, e.window.app);
        break;
      }
      case 'tool_image': {
        // The shot it actually took: the screenshot prints it into its frame and onto the photo it carries back.
        const job = current?.id === e.id ? current : jobs.find((j) => j.id === e.id);
        if (!job || !e.src) break;
        const img = new Image();
        img.onload = () => { job.image = img; if (job.h?.state) job.h.state.image = img; };
        img.src = e.src;
        break;
      }
      // The parts of a "do this, then that" request, ticking off.
      case 'trail': if (notchOn()) N().setPlan?.(e); a.cards?.trail(e); break;
      case 'emote':
        nextMood = MOODS[e.action] ?? null;
        if (!capR()) a.act(e.action);
        break;
      case 'done':
        responding = false;
        a.working?.(false);
        if (agentish) { agentish = false; Jarvis.agentHome?.hatchOff(); }
        if (research) panel()?.end(fromWeb ? 'From the web' : 'Answer');
        research = waveTurn = false;
        endTalk();
        if (notchOn()) N().done({ speech: e.speech });
        if (e.listen) waitThenListen(e.listen);
        reportSaid(e.speech);
        break;
      case 'error':
        dropAutoListen();
        responding = false;
        a.working?.(false);
        if (agentish) { agentish = false; Jarvis.agentHome?.hatchOff(); }
        if (research) panel()?.fail(e.message);
        research = waveTurn = false;
        endTalk();
        reportSaid(e.speech);
        for (const j of [current, ...jobs]) if (j && j.result === undefined) settle(j.id, true);
        if (capR()) N().fail(e.message);
        else if (notchOn()) N().close();
        else a.say(e.message, { mood: 'concerned' });
        break;
    }
  }

  // ---------- voice (⌃⌥) ----------
  function onVoice(m) {
    // Windows: the pen trail while the talk keys are held (pen.js).
    if (m.type === 'ink') { Jarvis.pen?.(m); return; }
    const a = getAgent();
    if (!a) return;
    if ((m.type === 'state' && m.state !== 'listening') || m.type === 'final') hearing = false;
    if (m.type === 'state' && m.state === 'listening') {
      hearing = true;
      dropAutoListen();
      // Voice is a parallel conversation layer: never tear down copyable output cards (panel()), ask-bar, or an active turn.
      // An Allow question open with no job running goes away as a no (it was that answer's own question). While a job
      // runs it belongs to the job: talking must not answer it, or the job's step would be refused by a key press.
      if (ask && !ask.bar && !ask.trustedOnly && !responding) finishAsk(null, false, 'unanswered');
      if (!responding) endTalk();
      heard = null;
      listenTake++;
      // Notch mode: the capsule listens while keeping any pinned output card intact.
      if (notchOn()) {
        waveTurn = false;
        if (!responding) { thought?.end(); thought = null; }
        if (a.visible) a.hide();
        N().listen();
        Jarvis.sfx?.play('listen');
        return;
      }
      // macOS: the listening shows as voice bars beside the cursor, so the sidekick steps away until it answers.
      if (m.wave) {
        waveTurn = true;
        thought?.end(); thought = null;
        if (a.visible) a.hide();
        Jarvis.sfx?.play('listen');
        return;
      }
      listen = a.listen({ placeholder: m.mode === 'handsfree' ? 'Listening… tap again to send' : 'Listening…' });
    } else if (m.type === 'partial') { listen?.set(m.text); if (notchOn()) N().heard(m.text); }
    else if (m.type === 'level') { listen?.level(m.v); if (notchOn()) N().level(m.v); }
    else if (m.type === 'state' && m.state === 'processing') {
      listen?.processing();
      if (notchOn()) N().listenEnd?.(responding ? {} : { mode: 'think', words: 'Processing' });
    }
    else if (m.type === 'final') {
      heardText = true;
      if (notchOn()) { N().heard(m.text); N().listenEnd?.(responding ? {} : { mode: 'think', words: 'Thinking' }); }
      // Keep what was heard on screen until the agent starts thinking.
      if (listen) { listen.set(m.text).processing(); heard = listen; listen = null; }
      Jarvis.sfx?.play('heard');
    } else if (m.type === 'state' && m.state === 'idle') {
      if (notchOn()) N().listenEnd?.();
      // Nothing was heard (or it was cancelled): no answer is coming for that talk (unless hands-free "listen now" is locked).
      if (m.cancelled || !heardText) { waveTurn = false; if (notchOn() && !responding && !N().listenLocked) N().close(); }
      // Heard, but no turn ever started (or it never ended): don't leave 'Thinking' up for good.
      // Only for this take: a newer one (talking again within the 20 s) keeps its capsule.
      else if (notchOn()) { const take = listenTake; setTimeout(() => { if (take === listenTake && !responding && !N().listenLocked && Jarvis.notch?.active) N().close(); }, 20000); }
      heardText = false;
      listen?.close(); listen = null;
      if (heard) { const h = heard; setTimeout(() => { if (heard === h) { h.close(); heard = null; } }, 4000); }
    }
  }

  // ---------- Live mode (a Gemini Live call) ----------
  // The call has its own listening bubble, never the voice helper's listening state, so an Allow that's open stays
  // open (in Classic, starting to talk closes it as a no). Her words come through the agent stream, as in Classic.
  // The bubble opens when the call does and again when they speak; between turns her reply stays up.
  // liveOn: a call is open or being made (Esc hangs it up, so Esc is held meanwhile).
  let liveHint = 'Live · Listening…', liveFresh = false, liveOn = false; // fresh: the bubble still says Connecting
  function onLive(m) {
    const a = getAgent();
    if (m.state) liveOn = m.state !== 'closed';
    if (m.turn) { liveFresh = false; if (!notchOn()) { listen?.close(); listen = null; } return; }
    if (m.state === 'closed') { liveFresh = false; listen?.close(); listen = null; if (notchOn() && !responding) N().close(); return; }
    if (m.hint) liveHint = m.hint;
    const open = () => { if (!listen && !ask) { endTalk(); listen = a.listen({ placeholder: liveHint }); } };
    if (m.heard != null) { liveFresh = false; if (notchOn()) N().heard(m.heard); else { open(); listen?.set(m.heard); } return; }
    if (m.state === 'connecting' || (m.state === 'listening' && liveFresh)) {
      liveFresh = m.state === 'connecting';
      if (notchOn()) { N().listen(); return; }
      listen?.close(); listen = null; open();
    } else if (m.state === 'thinking') { if (notchOn()) N().think(); else listen?.processing(); }
  }

  // Moved to the screen the cursor is on: drop the sidekick from its old spot and hold messages until
  // the page has its new size and the cursor's new position, so it appears right beside the cursor.
  let held = null;
  const flush = () => {
    if (!held) return;
    const q = held.q; clearTimeout(held.t); held = null;
    dispatchEvent(new Event('resize')); // the screen's scale may differ even when its size doesn't
    for (const m of q) window.__jarvisHost(m);
  };
  window.__jarvisMoved = () => {
    dropAutoListen();
    const a = getAgent();
    if (ask) finishAsk(null, false, 'unanswered');
    endTalk(); listen?.close(); listen = null;
    if (a?.visible) a.hide({ instant: true });
    Jarvis.notch?.close();
    if (held) return;
    held = { q: [], t: setTimeout(flush, 150) };
    addEventListener('resize', () => requestAnimationFrame(() => requestAnimationFrame(flush)), { once: true });
  };

  window.__jarvisHost = (m) => {
    Jarvis.wake?.(); // the frame loop naps while the sidekick is hidden
    if (m.kind === 'speech') { Jarvis.voiceOut?.handle(m); return; } // plays on, even while it changes screens
    if (held) { held.q.push(m); return; }
    if (m.kind === 'notch') {
      if (Jarvis.notch) {
        Jarvis.notch.enabled = !!m.on;
        if (m.style) Jarvis.notch.style = m.style;
        if (m.on) { const a = getAgent(); if (a?.visible && !a.pen?.held) a.hide({ instant: true }); }
        else Jarvis.notch.close();
        Jarvis.agentBox?.sync?.();
      }
      return;
    }
    if (m.kind === 'popup_policy') { if (m.policy?.rules) { popupPolicy = m.policy; syncPopupSurfaces(); } return; }
    if (m.kind === 'desktop_popups') {
      const was = desktopPopups;
      desktopPopups = m.on !== false;
      syncPopupSurfaces();
      Jarvis.notch?.setActivity?.(showActivity && desktopPopups);
      if (!desktopPopups) {
        // Transient pop-ups end; boxes that hold something (pins, the answer card, agent rows) are only hidden.
        if (thought) { thought.end(); thought = null; }
        if (research) { panel()?.end(fromWeb ? 'From the web' : 'Answer'); research = false; } // the rest of the reply goes to the bubble
        Jarvis.agentBox?.collapse?.();
        Jarvis.agentHome?.hatchOff?.(); // the launch hatch lives on the page itself, outside the hidden corner
        // The capsule's agent rows and alert pill are pop-ups (Q3): emptied, so they neither freeze nor hold the
        // capsule open; ON replays the live list and the last snapshot.
        Jarvis.notch?.setAgents?.([]);
        Jarvis.notch?.setAgentMonitor?.({ summary: {} });
        Jarvis.ink?.clear?.({ all: true });
        send({ type: 'ink_cleared' }); // the sidecar forgets the drawn parts too, as on Esc
        Jarvis.holoStage?.close?.('popups_off');
      } else if (!was) {
        // Back on: the capsule gets the agents and monitor it was not shown meanwhile (the hidden boxes kept up).
        Jarvis.notch?.setAgents?.([...liveAgents.values()]);
        if (lastMonitor) Jarvis.notch?.setAgentMonitor?.(lastMonitor);
      }
      return;
    }
    if (!desktopPopups) syncPopupSurfaces();
    if (verdictOf(m) === 'suppress') return;
    if (m.kind === 'ui_prefs') {
      if (m.opacity != null) Jarvis.setOpacity?.(m.opacity);
      if (m.showThoughts != null) {
        showThoughts = m.showThoughts === true;
        Jarvis.notch?.setThoughts?.(showThoughts);
        if (!showThoughts && thought) { thought.end(); thought = null; }
      }
      if (m.showActivity != null) { showActivity = m.showActivity !== false; Jarvis.notch?.setActivity?.(showActivity && desktopPopups); }
      return;
    }
    if (m.kind === 'sound') { if (Jarvis.sfx) Jarvis.sfx.enabled = m.on; return; }
    if (m.kind === 'voice_fx') { Jarvis.voiceOut?.setFx?.(m.fx); return; }
    if (m.kind === 'size') { for (const t of Jarvis.tiles ?? []) t.creature.setForm?.(m.size); return; }
    if (m.kind === 'look') {
      for (const t of Jarvis.tiles ?? []) t.creature.setLook?.(m.look);
      field.setAttribute('aria-label', `Message for ${NAMES[m.look] ?? NAMES.jarvis}`);
      if (Jarvis.notch) { Jarvis.notch.name = NAMES[m.look] ?? NAMES.jarvis; Jarvis.notch.look = m.look; }
      return;
    }
    // The sidecar's answer to Copy on an output box (core.js copyText): the button that asked says how it went.
    if (m.kind === 'copied') { Jarvis.copied?.(m); return; }
    // Something said while a job runs, and its answer (the sidecar's side lane): shown with the pinned outputs, beside
    // the job, so the job's own box and state are not touched.
    if (m.kind === 'aside') { Jarvis.pins?.aside?.(m.heard, m.text, m.key); return; }
    // Unified running-agents monitor & notifications lane (internal + external AgentOps runs).
    // With Desktop pop-ups off these keep their (hidden) boxes current and stay out of the capsule; ON replays them.
    if (m.kind === 'agent_monitor') {
      lastMonitor = m;
      if (desktopPopups) Jarvis.notch?.setAgentMonitor?.(m);
      Jarvis.agentBox?.setSnapshot?.(m);
      // The agents' corner reads the same picture: what a row's open process card says.
      Jarvis.agentHome?.setMonitor?.(m);
      return;
    }
    // Background agents, whether or not a sidekick creature is on screen (their corner and the capsule need none).
    if (m.kind === 'agents') {
      // A launch flies out of the visible Jarvis (or from the cursor); the hatch, when there is one, wins. Pop-ups
      // off: no flight (and no sound), the row just opens in the hidden corner.
      const a = getAgent();
      Jarvis.agentHome?.event(m.e, { from: !desktopPopups ? null : a?.visible ? [a.pos.x, a.pos.y] : cursor });
      // The same agents in the main capsule (notch.js): what each one is doing now, with its own Cancel.
      const ag = m.e?.agent;
      if (ag?.id) {
        if (ag.state === 'working' || ag.state === 'waiting' || ag.state === 'stop_failed') liveAgents.set(ag.id, ag); else liveAgents.delete(ag.id);
        if (desktopPopups) Jarvis.notch?.setAgents?.([...liveAgents.values()]);
      }
      return;
    }
    if (m.kind === 'agent_stop_failed') {
      Jarvis.agentHome?.onStopFailed?.(m);
      if (desktopPopups) Jarvis.notch?.onStopFailed?.(m);
      Jarvis.processCard?.onStopFailed?.(m);
      return;
    }
    if (m.kind === 'activity') { Jarvis.notch?.activity?.(m.e); return; }
    if (m.kind === 'activity_tick') { Jarvis.notch?.activityTick?.(m); return; }
    if (!getAgent()) return;
    if (m.kind === 'hands') {
      // on/off: it is acting in another app. In between: where each step lands (global screen points) and when a
      // step takes the real cursor; the Sidekick hops there in its cursor form instead of chasing the cursor.
      const hand = getAgent().hand;
      // A step or taking the cursor is a sign of life: the lease (handsBusy above) starts again.
      if ((m.step || m.borrow) && handsUntil) handsUntil = performance.now() + HANDS_LEASE_MS;
      if (m.step) {
        const [x, y, w, h] = m.step.bounds, o = Jarvis.origin ?? { x: 0, y: 0 }, px = x + w / 2 - o.x, py = y + h / 2 - o.y;
        // A spot on another display isn't this overlay's to show.
        if (px >= 0 && py >= 0 && px <= innerWidth && py <= innerHeight) { hand?.begin(); hand?.at(px, py); }
      } else if (m.borrow) hand?.begin();
      else if (m.on) { handsUntil = performance.now() + HANDS_LEASE_MS; setHot(false); }
      else { handsUntil = 0; hand?.end(); }
      return;
    }
    if (m.kind === 'greet') { if (!notchOn()) getAgent().act('wave'); return; }
    if (m.kind === 'intro') { if (capR()) N().say(m.text); else getAgent().intro(m.x, m.text); return; }
    if (m.kind === 'esc') { onEsc(); return; }
    if (m.kind === 'summon') {
      // ⌃⌥S toggles; the menu's Show Sidekick only ever shows.
      const a = getAgent();
      if (m.show || !a.visible) { if (a.show({ summoned: true })) a.act('wave'); }
      else {
        // Sent away mid-answer: it stops talking too, like Esc (#108).
        if (responding || Jarvis.voiceOut?.playing()) { send({ type: 'menu', id: 'stop', via: 'hide' }); Jarvis.voiceOut?.stop(); }
        a.hide();
      }
      return;
    }
    if (m.kind === 'say') { if (!ask || ask.bar) { if (capR()) N().say(m.text); else getAgent().say(m.text, { mood: m.mood ?? null }); } } // the field leaves the bubble free
    else if (m.kind === 'ask') openAsk(m);
    else if (m.kind === 'cancel_ask') { if (ask?.id === m.id) { ask.id = null; finishAsk(null); } }
    else if (m.kind === 'agent') onAgent(m.e);
    else if (m.kind === 'voice') onVoice(m);
    else if (m.kind === 'listen_now') { Jarvis.notch?.setListenLock?.(!!m.on, m.text); }
    else if (m.kind === 'live') onLive(m);
    else if (m.kind === 'list') Jarvis.ink?.reminders(m);
    else if (m.kind === 'front_window') Jarvis.sidebar?.front(m);
    else if (m.kind === 'holo') {
      if (m.op === 'spawn') Jarvis.holoStage?.spawn(m);
      else if (m.op === 'update') Jarvis.holoStage?.update(m);
      else if (m.op === 'close') Jarvis.holoStage?.close('sidecar');
      else if (m.op === 'snapshot') Jarvis.holoStage?.snapshot(m.reqId);
    }
  };

  // ---------- Esc ----------
  // While it's on screen, Esc stops an answer (and the voice), or sends it away when it's idle. The shell holds a
  // global Esc only meanwhile (other apps don't get Esc while it does), so this overlay says when it's up.
  // A drawing counts while it plays and while its marks are still on the screen (frames, loops: Esc is their only
  // way out once Jarvis has gone). Cards left on screen have their own close button and don't hold Esc. The
  // reminders card does while it shows (it goes by itself in a few seconds).
  // A voice turn counts too: on macOS the sidekick steps away while the mic is on and until the answer shows.
  // So does a Live call, open or being made: Esc hangs it up, the same hang-up as a tap of the talk chord.
  // With Desktop pop-ups off the outside boxes are hidden: they neither hold Esc nor take a press before Stop.
  const shownBox = (on) => desktopPopups && !!on;
  const up = () => !!(liveOn || getAgent()?.visible || Jarvis.notch?.active || Jarvis.notch?.listenLocked || shownBox(Jarvis.agentBox?.isExpanded) || ask || shownBox(Jarvis.panel?.isOpen) || shownBox(Jarvis.ink?.playing) || shownBox(Jarvis.ink?.loose) || shownBox(Jarvis.ink?.reminding) || shownBox(Jarvis.holoStage?.busy) || hearing || waveTurn || Jarvis.voiceOut?.playing());
  function onEsc() {
    dropAutoListen();
    const a = getAgent();
    if (!a || !up()) return;
    if (ask) { finishAsk(null); return; }
    if (shownBox(Jarvis.agentBox?.isExpanded)) { Jarvis.agentBox.collapse(); return; }
    if (liveOn) { send({ type: 'live_hangup', via: 'esc' }); return; }
    if (hearing || Jarvis.notch?.listenLocked) { hearing = false; Jarvis.notch?.setListenLock?.(false); send({ type: 'listen_cancel' }); return; }
    if (responding || Jarvis.voiceOut?.playing()) { send({ type: 'menu', id: 'stop', via: 'esc' }); Jarvis.voiceOut?.stop(); return; }
    // A holographic stage on screen: Esc closes it cleanly.
    if (shownBox(Jarvis.holoStage?.busy)) { Jarvis.holoStage.close('esc'); return; }
    // A drawing on screen: Esc takes it all away (and the sidecar forgets its parts).
    if (shownBox(Jarvis.ink?.busy)) { Jarvis.ink.clear({ all: true }); send({ type: 'ink_cleared' }); return; }
    if (shownBox(Jarvis.panel?.isOpen)) Jarvis.panel.close();
    endTalk(); listen?.close(); listen = null;
    Jarvis.notch?.close();
    if (a.visible) a.hide();
  }
  let escUp = null;
  setInterval(() => {
    const on = up();
    if (on !== escUp) { escUp = on; invoke('esc_watch', { on }).catch(() => { escUp = null; }); }
  }, 150);

  // Start hidden in auto mode and tell the brain we're listening. It replies with the sound setting,
  // and a greeting wave unless the setup guide is about to open.
  const ready = () => {
    const a = getAgent();
    if (!a) return setTimeout(ready, 150);
    a.setAuto(true);
    a.hide({ instant: true });
    send({ type: 'ui_ready' });
  };
  ready();
})();

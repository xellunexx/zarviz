// The overlay's own controls, answered here: Cancel on an output box, Copy, and the two settings every output surface
// obeys (how see-through Jarvis is, and whether the thought-process box shows). The overlay only ever asks; what
// happens is decided in one place, so a button on one surface can't quietly do less than the same button on another.
// Tested in test/uiwire.test.mjs; wired in sidekick.mjs.

// Never so faint that Jarvis can't be found again to turn it back up.
export const OPACITY_MIN = 0.25;
/** A stored or sent opacity → a number from OPACITY_MIN to 1. A percentage (25 to 100) is taken as one; anything
 *  else, zero included, is "not set": solid. */
export function cleanOpacity(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 1;
  const f = n > 1 ? n / 100 : n;
  if (f > 1) return 1;
  return Math.round(Math.max(OPACITY_MIN, f) * 100) / 100;
}
/** What the overlay is told about itself: sent when it loads, and again whenever either setting changes. */
export const uiPrefs = (config) => ({ kind: 'ui_prefs', opacity: cleanOpacity(config?.opacity), showThoughts: config?.showThoughts === true, showActivity: config?.showActivity !== false });

// ---------- UI-1 "Desktop pop-ups" (F5) ----------
// The switch decides per event, never per message kind: one kind ('agent') carries Jarvis's own reply, the turn's
// handshakes (auto_listen, reply_said), the overlay's control flags and real pop-ups all at once, so a whole-kind gate
// silenced Jarvis with the pop-ups. Every overlay message is looked up here by 'kind:sub' (sub: the agent event's type
// or the holo op), then by 'kind'. Verdicts while the switch is OFF (ON is always 'show', today's behaviour):
//   show     → sent and drawn: Jarvis's own creature, speech bubble, ask field, voice, control and every handshake
//   suppress → not sent; mirrored to the panel and the log; the overlay drops it too (second guard)
//   keep     → sent and mirrored; the overlay keeps its state current in hidden surfaces and replays it on ON
// mirror: how the panel feed and the log keep it ('row' one each, 'merge' a turn's deltas into one, 'snapshot' the
// latest replaces its own row, per agent when it names one, 'none' for a heartbeat or a control with nothing in it).
// Tested in test/ui-popups-f5.test.mjs,
// which also fails when an emitter's kind or agent event has no row here.
// logged: the item already has its own line in the day log (activity rows, sidekick.mjs logLine('activity')), so the
// mirror puts it in the panel feed only and does not write it twice.
const P = (verdict, mirror, surface, why, { logged = false } = {}) => Object.freeze({ verdict, mirror, surface, why, logged });
const SHOWN = (why) => P('show', 'none', null, why);
export const POPUP_POLICY = Object.freeze({
  'agent:start': SHOWN('sets responding (Esc stop, hide-to-stop, voice); only the hatch and the thought cloud in it are pop-ups, gated where they draw'),
  'agent:text': SHOWN("Jarvis's reply in the speech bubble or capsule; while OFF the list-shaped move to the answer card is off"),
  'agent:emote': SHOWN("the creature's own body and the next bubble's mood"),
  'agent:tool': SHOWN('the task tag under the creature is part of the creature (agent-tools.js)'),
  'agent:tool_end': SHOWN("settles the overlay's tool queue"),
  'agent:tool_target': SHOWN("frames the task tag's window; part of the creature's tag"),
  'agent:tool_image': SHOWN("the task tag's photo; part of the creature's tag"),
  'agent:done': SHOWN('handshake: the overlay answers with auto_listen and reply_said'),
  'agent:error': SHOWN('handshake, and the error line is said in the speech bubble'),
  'agent:ink_clear': SHOWN('teardown only: keeps the overlay in step with what the sidecar thinks is drawn'),
  'agent:ink_stale': SHOWN('teardown only: fades what is drawn'),
  'agent:thinking': P('suppress', 'merge', 'thoughts', 'a thought: the thought cloud and the thought-process box'),
  'agent:trail': P('suppress', 'row', 'trail', 'a text brief: the step-trail card and the capsule plan'),
  'agent:draw': P('suppress', 'row', 'ink', 'an output drawn on the desktop'),
  'agent:list_items': P('suppress', 'row', 'ink', 'an edit to a drawn list card, which cannot exist while OFF'),
  say: SHOWN("Jarvis's own short lines in the speech bubble or capsule"),
  greet: SHOWN("the creature's wave: Jarvis's own presence"),
  intro: SHOWN("Jarvis's first line (sent straight from the shell)"),
  summon: SHOWN('the user shows or hides Jarvis itself (menu, hotkey, second launch)'),
  live: SHOWN("the Live call's listening bubble; the only setter of liveOn, which the Esc hang-up needs"),
  ask: SHOWN('the ask field and Allow choices'),
  cancel_ask: SHOWN('closes an ask field'),
  voice: SHOWN('listening state from the voice helper'),
  listen_now: SHOWN('the hands-free listen lock'),
  speech: SHOWN('voice audio'),
  hands: SHOWN('click-through lease and the creature hand while acting in another app'),
  esc: SHOWN('the global Esc'),
  notch: SHOWN('setting: where Jarvis appears'),
  desktop_popups: SHOWN('setting: this switch'),
  popup_policy: SHOWN('setting: this table, for the overlay'),
  ui_prefs: SHOWN('settings: opacity, thoughts, activity'),
  sound: SHOWN('setting: sound effects on or off'),
  voice_fx: SHOWN("setting: the voice's effect"),
  size: SHOWN("setting: the creature's size"),
  look: SHOWN("setting: the creature's look and name"),
  copied: SHOWN("answer to an output box's Copy button"),
  front_window: SHOWN("the fullscreen sidebar's backdrop, not an output box"),
  aside: P('suppress', 'row', 'pins', 'goes to the pinned outputs; its voice still plays on its own channel'),
  list: P('suppress', 'row', 'ink', 'the reminders card, an event pop-up (the user\'s own Show list opens the panel instead)'),
  'holo:spawn': P('suppress', 'row', 'holo', 'the 3D hologram stage, an output'),
  'holo:update': P('suppress', 'row', 'holo', 'changes to the 3D hologram stage'),
  'holo:close': SHOWN('teardown of the hologram stage'),
  'holo:snapshot': SHOWN('request/response; with spawn refused it answers "no hologram open" itself'),
  agents: P('keep', 'row', 'agents', "agent cards: the hidden agents' corner and the overlay's live-agent map stay current, replayed on ON"),
  'agents:update': P('keep', 'snapshot', 'agents', "an agent's progress (every tool call and step): its latest replaces that agent's own row"),
  'agents:hatch_off': P('keep', 'none', 'agents', 'control: ends the launch hatch, which is never drawn while OFF; nothing to show'),
  agent_monitor: P('keep', 'snapshot', 'agent-box', 'the running-agents snapshot: applied to the hidden boxes, replayed into the capsule on ON'),
  agent_stop_failed: P('keep', 'row', 'agents', "keeps the hidden Stop state right; the panel row tells the user the Stop failed"),
  activity: P('keep', 'snapshot', 'capsule', 'the capsule activity strip: recorded (so the capsule still folds away) but not shown; its latest status is one row', { logged: true }),
  activity_tick: P('keep', 'none', 'capsule', 'a heartbeat with no content: keeps the strip clock fresh'),
});
/** The surfaces (surface.js ids) that are pop-ups outside the Jarvis window: hidden, never cleared, while OFF. */
export const POPUP_OUTSIDE = Object.freeze(['card', 'ink', 'pins', 'agents', 'agent-box', 'holo', 'thoughts']);
export const popupSub = (msg) => msg?.e?.type ?? msg?.op ?? null;
/** msg → its row, or null when it has none (a new emitter: shown, and the completeness test fails). */
export function popupRule(msg) {
  if (!msg) return null;
  const sub = popupSub(msg);
  return (sub != null && POPUP_POLICY[`${msg.kind}:${sub}`]) || POPUP_POLICY[msg.kind] || null;
}
/** 'show' | 'suppress' | 'keep'. ON (anything but an explicit false) is always 'show'. */
export function popupVerdict(msg, config) {
  if (config?.desktopPopups !== false || !msg) return 'show';
  return popupRule(msg)?.verdict ?? 'show';
}
export function shouldSuppressDesktopPopup(msg, config) {
  return popupVerdict(msg, config) === 'suppress';
}
/** The table as the overlay needs it: key → verdict, plus the outside surfaces. */
export const policyWire = () => ({ rules: Object.fromEntries(Object.entries(POPUP_POLICY).map(([k, r]) => [k, r.verdict])), outside: [...POPUP_OUTSIDE] });
export const popupPolicyMsg = () => ({ kind: 'popup_policy', policy: policyWire() });

// What a held item says, for the panel feed. Plain text only, clipped; payload shapes the sidecar does not control
// fall back to ''.
const TEXT_MAX = 400;
const str = (v) => (typeof v === 'string' ? v : '');
function popupText(msg) {
  const e = msg?.e ?? {};
  switch (msg?.kind) {
    case 'agent':
      if (e.type === 'thinking') return str(e.text);
      if (e.type === 'trail') return (Array.isArray(e.steps) ? e.steps : []).map((s) => str(s?.text)).filter(Boolean).join(' · ');
      if (e.type === 'draw') return (Array.isArray(e.beats) ? e.beats : []).map((b) => str(b?.caption) || str(b?.say)).filter(Boolean).join(' ');
      if (e.type === 'list_items') return (Array.isArray(e.items) ? e.items : []).map((i) => str(i?.text) || str(i)).filter(Boolean).join(', ');
      return '';
    case 'aside': return [str(msg.heard), str(msg.text)].filter(Boolean).join(' → ');
    case 'list': return [...(Array.isArray(msg.today) ? msg.today : []), ...(Array.isArray(msg.later) ? msg.later : [])].map((i) => str(i?.text)).filter(Boolean).join(', ') || str(msg.note);
    case 'holo': return str(msg.title) || str(msg.say);
    case 'agents': { const a = e.agent ?? {}; return [str(a.mini) || str(a.name) || str(a.title), str(a.step) || str(a.text), str(e.type)].filter(Boolean).join(' · '); }
    case 'agent_monitor': {
      // The snapshot lists finished agents too; its summary counts the ones still running.
      const s = msg.summary && typeof msg.summary === 'object' ? msg.summary : null;
      const n = Number.isFinite(Number(s?.activeCount)) && s?.activeCount != null ? Number(s.activeCount)
        : Array.isArray(msg.agents) ? msg.agents.filter((a) => a?.active).length : null;
      return n == null ? '' : `${n} running`;
    }
    case 'agent_stop_failed': return str(msg.error) || str(msg.message) || 'A Stop left something running.';
    case 'activity': return str(e.text);
    case 'tool': return str(msg.text);
    default: return '';
  }
}

/**
 * The panel feed and log lines for what the switch holds back. log(kind, data): the day log (lengths only, as that
 * log reduces typed text to its length). refresh(): the panel shows new state. → { add(msg, verdict), close(), list() }.
 */
export function createPopupMirror({ max = 50, keepMax = 10, log = () => {}, refresh = () => {}, now = () => Date.now() } = {}) {
  const rows = [];
  const snapped = new Set(); // snapshot entries already in the day log this OFF period (one line per entry)
  let open = null; // the merge row still growing (a turn's thoughts)
  const write = (r) => { if (r.logged) return; try { log('popup_held', { kind: r.kind, sub: r.sub, verdict: r.verdict, surface: r.surface, n: r.n, chars: r.chars }); } catch {} };
  const close = () => { if (open) { const r = open; open = null; write(r); } };
  // Status rows ('keep') have a budget of their own (the newest keepMax), so they can never push out what the switch
  // really held back ('suppress') nor be crowded out by it: past max the oldest held item goes (any row only if
  // none is left). Streams are snapshots (one row each), so a one-off notice competes only with other status rows.
  // The day log keeps everything.
  const trim = () => {
    const keeps = rows.filter((x) => x.verdict !== 'suppress' && x !== open);
    for (let k = 0; k < keeps.length - keepMax; k++) rows.splice(rows.indexOf(keeps[k]), 1);
    while (rows.length > max) {
      let i = rows.findIndex((x) => x.verdict === 'suppress' && x !== open);
      if (i < 0) i = rows.findIndex((x) => x !== open);
      rows.splice(i >= 0 ? i : 0, 1);
    }
  };
  function add(msg, verdict, { mirror: mode = popupRule(msg)?.mirror ?? 'row', surface = popupRule(msg)?.surface ?? null } = {}) {
    if (!msg || mode === 'none') return null;
    const sub = popupSub(msg), base = sub != null ? `${msg.kind}:${sub}` : msg.kind, text = popupText(msg), at = now();
    // A snapshot is one entry per subject (each agent its own), updated in place.
    const who = mode === 'snapshot' && msg.e?.agent?.id != null ? String(msg.e.agent.id) : '';
    const key = who ? `${base}#${who}` : base;
    if (mode === 'merge') {
      if (open?.key === key) {
        open.text = (open.text + text).slice(0, TEXT_MAX); open.chars += text.length; open.n++; open.at = at;
        refresh();
        return open;
      }
      close(); // only another stream ends the one growing: status rows arriving meanwhile do not split a turn's thoughts
    }
    const r = { key, kind: msg.kind, sub, verdict, surface, text: text.slice(0, TEXT_MAX), chars: text.length, n: 1, at, logged: popupRule(msg)?.logged === true };
    let again = false;
    if (mode === 'snapshot') {
      const i = rows.findIndex((x) => x.key === key);
      if (i >= 0) { r.n = rows[i].n + 1; rows.splice(i, 1); }
      // The same entry, even when its row left the feed: an updated snapshot writes no new line.
      again = snapped.has(key);
      snapped.add(key);
    }
    rows.push(r);
    trim();
    if (mode === 'merge') open = r;
    else if (!again) write(r);
    refresh();
    return r;
  }
  /** The switch changed: a turn's open row is written and the next OFF period logs its snapshot entries afresh. */
  const reset = () => { close(); snapped.clear(); };
  return { add, close, reset, list: () => rows.map(({ key, logged, ...r }) => ({ ...r })) };
}

// config: the settings object, or a function returning the current one (the sidecar replaces its object on load).
const cfgOf = (config) => (typeof config === 'function' ? config() : config);

/** The ui() seam: send(msg) writes to the overlay. → (msg) => true when sent, false when held back. */
export function createPopupGate({ config, send, mirror }) {
  return (msg) => {
    const v = popupVerdict(msg, cfgOf(config));
    if (v !== 'show') mirror.add(msg, v);
    // A turn's held thoughts are one row and one log line.
    if (msg?.kind === 'agent' && (msg.e?.type === 'done' || msg.e?.type === 'error')) mirror.close();
    if (v === 'suppress') return false;
    send(msg);
    return true;
  };
}

// Tools whose only job is a pop-up. While OFF they answer at once instead of running: a drawing nobody sees would
// fail after the overlay's 15 s wait, a hologram would claim it rendered (and spend on media), a list would say "on
// screen". What they would have shown goes to the panel feed.
export const POPUP_TOOLS = Object.freeze({ draw: 'draw', holo_spawn: 'spawn', holo_update: 'update', holo_inspect: 'snapshot', show_list: 'list' });
export const POPUP_OFF_RESULT = 'Not shown: Desktop pop-ups are off, so nothing can appear on the desktop. Say it in words instead; it is listed in the Jarvis panel.';
const toolMsg = (name, args) => {
  const a = args ?? {};
  if (name === 'draw') return { kind: 'agent', e: { type: 'draw', beats: Array.isArray(a.beats) ? a.beats : [] } };
  // The tool carries no items (the card would read them itself): the row says where the list is.
  if (name === 'show_list') return { kind: 'list', today: [], later: [], note: 'Your reminders and commitments: Memory → Commitments' };
  return { kind: 'holo', op: POPUP_TOOLS[name], title: str(a.title), say: str(a.say) };
};
/** Wraps each pop-up tool's execute in place (once) and returns the same array. */
export function gatePopupTools(tools, { config, mirror }) {
  for (const t of tools) {
    if (!(t?.name in POPUP_TOOLS) || typeof t.execute !== 'function' || t.execute.popupGated) continue;
    const run = t.execute;
    const execute = async function execute(args, ctx) {
      if (cfgOf(config)?.desktopPopups !== false) return run.call(this, args, ctx);
      mirror.add(toolMsg(t.name, args), 'suppress', { mirror: 'row', surface: t.name === 'draw' || t.name === 'show_list' ? 'ink' : 'holo' });
      return POPUP_OFF_RESULT;
    };
    execute.popupGated = true;
    t.execute = execute;
  }
  return tools;
}
/** The app's own drawings (the setup guide's showcase, the welcome tour) call ink.show, not the draw tool: the same
 *  gate, wrapped once in place. While OFF it answers POPUP_OFF_RESULT at once: no line said over an empty screen, no
 *  15 s wait for a drawing that cannot appear. → the same ink. */
export function gatePopupInk(ink, { config, mirror }) {
  if (!ink || typeof ink.show !== 'function' || ink.show.popupGated) return ink;
  const show = ink.show;
  const gated = function show_(beats, id, opts) {
    if (cfgOf(config)?.desktopPopups !== false) return show.call(this, beats, id, opts);
    mirror.add(toolMsg('draw', { beats }), 'suppress', { mirror: 'row', surface: 'ink' });
    return Promise.resolve(POPUP_OFF_RESULT);
  };
  gated.popupGated = true;
  ink.show = gated;
  return ink;
}

// A trace's details: a few short plain values, so a page can't push text or structures into the log through it.
function traceData(d) {
  const out = {};
  if (!d || typeof d !== 'object') return out;
  for (const [k, v] of Object.entries(d).slice(0, 8)) {
    const key = String(k).replace(/[^a-z_]/gi, '').slice(0, 20);
    if (!key || key === 'ev') continue;
    if (typeof v === 'number' && Number.isFinite(v)) out[key] = Math.round(v * 10) / 10;
    else if (typeof v === 'boolean') out[key] = v;
    else if (typeof v === 'string') out[key] = v.replace(/[^\w .:-]/g, '').slice(0, 24);
  }
  return out;
}

// A copy is text the operator asked for; a megabyte is far more than any reply, and keeps a runaway page from
// pushing something huge through the clipboard helper.
const COPY_MAX = 1 << 20;

/**
 * config: the live settings object. save(): write it. ui(msg): to the overlay. refresh(): the panel shows new state.
 * copy(text) → true when it reached the clipboard. stop(via): the one Stop path (the menu's). log(event, data).
 */
export function createUiWire({ config, save, ui, refresh = () => {}, copy, stop, log = () => {}, onPopupsChange = () => {} }) {
  const tell = () => ui(uiPrefs(config));
  return {
    /** The overlay (re)loaded: it has none of the settings yet. */
    hello: tell,
    /** One message from the overlay or the panel. → true when it was one of ours. */
    async handle(m) {
      switch (m?.type) {
        case 'cancel_turn':
          stop('button');
          return true;
        case 'copy_artifact': {
          const text = String(m.text ?? '').slice(0, COPY_MAX);
          let ok = false;
          if (text) { try { ok = (await copy(text)) === true; } catch { ok = false; } }
          // The button says Copied only on this answer: a copy that failed must never look like one that worked.
          ui({ kind: 'copied', id: m.id ?? null, ok });
          log('ui_copy', { ok, chars: text.length });
          return true;
        }
        case 'set_thoughts':
          config.showThoughts = m.on === true;
          save(); tell(); refresh();
          return true;
        case 'set_opacity':
          config.opacity = cleanOpacity(m.value);
          save(); tell(); refresh();
          return true;
        case 'set_activity':
          config.showActivity = m.on !== false;
          save(); tell(); refresh();
          return true;
        case 'set_desktop_popups': {
          // A set, not a toggle (the menu item toggles by sending the opposite of the saved value).
          const was = config.desktopPopups !== false;
          config.desktopPopups = m.on !== false;
          save();
          log('desktop_popups', { on: config.desktopPopups, was });
          // The table first, so the overlay never applies OFF with a stale one.
          ui(popupPolicyMsg());
          ui({ kind: 'desktop_popups', on: config.desktopPopups });
          try { onPopupsChange(config.desktopPopups, was); } catch {}
          refresh();
          return true;
        }
        case 'ui_trace': {
          // What the overlay did by itself and why (a box folded, opened, moved or was dropped): the record for an
          // "it did that on its own" report. Causes and numbers only, never what a box says.
          const ev = String(m.ev ?? '').replace(/[^a-z_]/gi, '').slice(0, 40);
          if (ev) log('ui_trace', { ev, ...traceData(m.data) });
          return true;
        }
        default:
          return false;
      }
    },
  };
}

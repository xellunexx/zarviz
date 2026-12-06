// F5 (UI-1 fix): the Desktop pop-ups switch decides per event, not per message kind. Spec (Xel): default ON is
// today's behaviour; OFF stops agent cards, thoughts, outputs, text briefs and event pop-ups outside the Jarvis window;
// Jarvis's own speech bubble and the ask field are NOT suppressed; the panel and the logs still receive every
// suppressed item; it survives restart. Covers: the table (T1), every emitter classified (T2), the ui() seam and its
// mirror (T3), the set/toggle wire (T4), the overlay in a vm (T5), a live sidekick (T6), pop-up tools refused before
// they run (T7), the panel's held-back list (T8). Run: npm test
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');
const showcaseDir = path.resolve(sidecarDir, '..', '..');
const uiwire = await import(pathToFileURL(path.join(sidecarDir, 'uiwire.mjs')).href);
const OFF = { desktopPopups: false };
const A = (type, extra = {}) => ({ kind: 'agent', e: { type, ...extra } });

for (const name of ['popupVerdict', 'popupRule', 'createPopupGate', 'createPopupMirror', 'gatePopupTools', 'policyWire', 'popupPolicyMsg']) {
  assert.equal(typeof uiwire[name], 'function', `F5: uiwire.mjs exports ${name}`);
}

// ---------- T1: the table ----------
const SHOW = [
  A('start'), A('text', { text: 'hi' }), A('emote', { action: 'wave' }), A('tool', { id: 't', anim: {} }), A('tool_end', { id: 't' }),
  A('tool_target', { id: 't' }), A('tool_image', { id: 't' }), A('done'), A('error', { message: 'x' }), A('ink_clear'), A('ink_stale'),
  { kind: 'say', text: 'hi' }, { kind: 'greet' }, { kind: 'intro', text: 'hi' }, { kind: 'summon', show: true }, { kind: 'live', state: 'listening' },
  { kind: 'ask', id: 'k' }, { kind: 'cancel_ask', id: 'k' }, { kind: 'voice', type: 'state' }, { kind: 'listen_now', on: true }, { kind: 'speech', id: 's' },
  { kind: 'hands', on: true }, { kind: 'esc' }, { kind: 'notch', on: false }, { kind: 'desktop_popups', on: false }, { kind: 'popup_policy', policy: {} },
  { kind: 'ui_prefs' }, { kind: 'sound', on: true }, { kind: 'voice_fx' }, { kind: 'size' }, { kind: 'look' }, { kind: 'copied' }, { kind: 'front_window' },
  { kind: 'holo', op: 'close' }, { kind: 'holo', op: 'snapshot', reqId: 'r' },
];
const SUPPRESS = [
  A('thinking', { text: 't' }), A('trail', { steps: [] }), A('draw', { beats: [] }), A('list_items', { items: [] }),
  { kind: 'aside', heard: 'h', text: 't' }, { kind: 'list', today: [], later: [] }, { kind: 'holo', op: 'spawn' }, { kind: 'holo', op: 'update' },
];
const KEEP = [
  { kind: 'agents', e: { type: 'launch', agent: { id: 'a' } } }, { kind: 'agent_monitor' }, { kind: 'agent_stop_failed', id: 'a' },
  { kind: 'activity', e: { seq: 1, phase: 'heard' } }, { kind: 'activity_tick' },
];
const label = (m) => `${m.kind}${m.e?.type ? `:${m.e.type}` : m.op ? `:${m.op}` : ''}`;
for (const [want, list] of [['show', SHOW], ['suppress', SUPPRESS], ['keep', KEEP]]) {
  for (const m of list) {
    assert.equal(uiwire.popupVerdict(m, OFF), want, `F5 T1: OFF ${label(m)} → ${want}`);
    assert.equal(uiwire.popupVerdict(m, {}), 'show', `F5 T1: default ON ${label(m)} → show`);
    assert.equal(uiwire.popupVerdict(m, { desktopPopups: true }), 'show', `F5 T1: ON ${label(m)} → show`);
    assert.equal(uiwire.shouldSuppressDesktopPopup(m, OFF), want === 'suppress', `F5 T1: shouldSuppressDesktopPopup agrees for ${label(m)}`);
  }
}
console.log('F5 T1 pass: per-event verdicts (show / suppress / keep), ON is always show');

// ---------- T2: every emitted kind and agent event has a row ----------
{
  const P = uiwire.POPUP_POLICY;
  const kinds = new Set(['ask', 'intro', 'esc', 'voice', 'summon', 'speech', 'popup_policy']); // sent through helpers or straight from Rust
  const subs = new Set();
  for (const f of fs.readdirSync(sidecarDir).filter((n) => n.endsWith('.mjs'))) {
    const src = fs.readFileSync(path.join(sidecarDir, f), 'utf8');
    for (const m of src.matchAll(/ui\(\{\s*kind:\s*'([a-z_]+)'/g)) kinds.add(m[1]);
    for (const m of src.matchAll(/kind:\s*'agent',\s*e:\s*\{\s*type:\s*'([a-z_]+)'/g)) subs.add(m[1]);
  }
  for (const f of ['main.rs', 'voice.rs']) {
    const src = fs.readFileSync(path.join(showcaseDir, 'tauri', 'src-tauri', 'src', f), 'utf8');
    for (const m of src.matchAll(/"kind":\s*"([a-z_]+)"/g)) if (m[1] !== 'mode') kinds.add(m[1]); // 'mode' goes to the setup guide, not the overlay
  }
  assert.ok(kinds.size >= 25 && subs.size >= 12, `F5 T2: the scan found the emitters (kinds=${kinds.size}, agent events=${subs.size})`);
  for (const k of kinds) if (k !== 'agent') assert.ok(P[k] || Object.keys(P).some((key) => key.startsWith(`${k}:`)), `F5 T2: kind '${k}' has a row in POPUP_POLICY`);
  for (const s of ['start', 'thinking', 'text', 'emote', 'tool', 'tool_end', 'tool_target', 'tool_image', 'trail', 'draw', 'ink_clear', 'ink_stale', 'list_items', 'done', 'error', ...subs]) {
    assert.ok(P[`agent:${s}`], `F5 T2: agent event '${s}' has a row in POPUP_POLICY`);
  }
  const VERDICTS = new Set(['show', 'suppress', 'keep']), MIRRORS = new Set(['row', 'merge', 'snapshot', 'none']);
  for (const [key, r] of Object.entries(P)) {
    assert.ok(VERDICTS.has(r.verdict) && MIRRORS.has(r.mirror) && String(r.why ?? '').length > 8, `F5 T2: row ${key} has a verdict, a mirror mode and a reason`);
    // Only content-free rows may skip the mirror: the strip's heartbeat and the end of a hatch that is never drawn.
    if (r.verdict !== 'show' && r.mirror === 'none') assert.ok(['activity_tick', 'agents:hatch_off'].includes(key), `F5 T2: only a content-free heartbeat or control may skip the mirror, not ${key}`);
  }
  console.log(`F5 T2 pass: ${kinds.size} kinds and ${subs.size} agent events found by scan, all classified`);
}

// ---------- T3: the seam and its mirror ----------
{
  const config = { desktopPopups: false }, sent = [], logs = [];
  let refreshes = 0;
  const mirror = uiwire.createPopupMirror({ max: 50, log: (k, d) => logs.push({ k, ...d }), refresh: () => { refreshes++; }, now: () => 1000 });
  const gate = uiwire.createPopupGate({ config, send: (m) => sent.push(m), mirror });
  assert.equal(gate(A('thinking', { text: 'one ' })), false, 'F5 T3: a suppressed item is not sent');
  gate(A('thinking', { text: 'two ' }));
  gate(A('thinking', { text: 'three' }));
  assert.equal(sent.length, 0, 'F5 T3: no thinking reaches the overlay while OFF');
  assert.equal(mirror.list().length, 1, 'F5 T3: one turn of thoughts is one panel row');
  assert.equal(mirror.list()[0].n, 3);
  assert.equal(mirror.list()[0].text, 'one two three');
  assert.equal(logs.length, 0, 'F5 T3: the merged row is written when the turn ends, not per delta');
  assert.equal(gate(A('done')), true, 'F5 T3: done is sent');
  assert.deepEqual(logs.map((l) => [l.k, l.kind, l.sub, l.n, l.chars]), [['popup_held', 'agent', 'thinking', 3, 13]], 'F5 T3: one popup_held line per turn of thoughts');
  assert.ok(!('text' in logs[0]), 'F5 T3 (Q1): the log line carries lengths only, never the held text');
  gate({ kind: 'say', text: 'hello' });
  assert.deepEqual(sent.at(-1), { kind: 'say', text: 'hello' }, 'F5 T3: say passes untouched');
  const rows = mirror.list().length;
  assert.equal(rows, 1, 'F5 T3: a shown item is not mirrored');
  assert.equal(gate({ kind: 'agents', e: { type: 'launch', agent: { id: 'a1', mini: 'Researcher' } } }), true, 'F5 T3: a keep item is sent');
  assert.equal(mirror.list().length, 2, 'F5 T3: a keep item is mirrored too');
  gate({ kind: 'aside', heard: 'what time', text: 'Ten past four.' });
  assert.equal(mirror.list().at(-1).text.includes('Ten past four.'), true, 'F5 T3: the panel row carries the held text');
  gate({ kind: 'activity_tick' });
  assert.equal(mirror.list().length, 3, 'F5 T3: the heartbeat is not mirrored');
  const logged = logs.length;
  gate({ kind: 'activity', e: { seq: 4, phase: 'tool', text: 'Saving note.md' } });
  assert.equal(mirror.list().at(-1).text, 'Saving note.md', 'F5 T3: an activity row reaches the panel feed');
  assert.equal(logs.length, logged, 'F5 T3: an activity row is not logged twice (it has its own day-log line)');
  gate({ kind: 'agent_monitor', agents: [] }); gate({ kind: 'agent_monitor', agents: [] });
  assert.equal(mirror.list().filter((r) => r.kind === 'agent_monitor').length, 1, 'F5 T3: a snapshot replaces its own row');
  assert.equal(mirror.list().find((r) => r.kind === 'agent_monitor').n, 2, 'F5 T3: the snapshot row counts its replacements');
  for (let i = 0; i < 80; i++) gate({ kind: 'list', today: [{ text: `item ${i}` }], later: [] });
  assert.equal(mirror.list().length, 50, 'F5 T3: the panel feed is a bounded ring');
  assert.ok(refreshes > 0, 'F5 T3: the panel is refreshed when the feed changes');
  config.desktopPopups = true;
  const before = mirror.list().length, logsBefore = logs.length;
  gate(A('thinking', { text: 'x' })); gate({ kind: 'list', today: [], later: [] });
  assert.equal(sent.filter((m) => m.kind === 'list' || m.e?.type === 'thinking').length, 2, 'F5 T3: ON sends everything');
  assert.equal(mirror.list().length, before, 'F5 T3: ON mirrors nothing');
  assert.equal(logs.length, logsBefore);
  console.log('F5 T3 pass: seam suppresses, sends and mirrors per verdict; log is lengths only');
}

// ---------- T3b: a busy OFF period (review: status rows must not split, flood or evict what was held back) ----------
{
  const config = { desktopPopups: false }, logs = [];
  const mirror = uiwire.createPopupMirror({ max: 50, log: (k, d) => logs.push({ k, ...d }), refresh: () => {} });
  const gate = uiwire.createPopupGate({ config, send: () => {}, mirror });
  const held = () => logs.filter((l) => l.k === 'popup_held');
  // A turn's thoughts stay one row and one line while the monitor and an agent's progress arrive mid-stream.
  gate(A('thinking', { text: 'a ' }));
  gate({ kind: 'agent_monitor', summary: { activeCount: 1 }, agents: [{ active: true }, {}, {}, {}, {}] });
  gate({ kind: 'agents', e: { type: 'update', agent: { id: 'x1', step: 'step 1' } } });
  gate(A('thinking', { text: 'b' }));
  gate(A('done'));
  const th = mirror.list().filter((r) => r.sub === 'thinking');
  assert.equal(th.length, 1, 'F5 T3b: status rows arriving mid-stream do not split a turn\'s thoughts');
  assert.equal(th[0].text, 'a b');
  assert.equal(held().filter((l) => l.sub === 'thinking').length, 1, 'F5 T3b: still one popup_held line for the turn\'s thoughts');
  assert.equal(mirror.list().find((r) => r.kind === 'agent_monitor').text, '1 running', 'F5 T3b: the monitor row counts the running agents, not every agent in the snapshot');
  // Progress: one row per agent, updated in place; one log line per entry, not per update.
  const l0 = held().length;
  for (let i = 0; i < 30; i++) {
    gate({ kind: 'agents', e: { type: 'update', agent: { id: 'x1', step: `s${i}` } } });
    gate({ kind: 'agents', e: { type: 'update', agent: { id: 'x2', step: `t${i}` } } });
    gate({ kind: 'agent_monitor', summary: { activeCount: 2 } });
  }
  const up = mirror.list().filter((r) => r.sub === 'update');
  assert.equal(up.length, 2, 'F5 T3b: an agent\'s progress is one row per agent');
  assert.ok(up.some((r) => r.text.includes('s29')) && up.some((r) => r.text.includes('t29')), 'F5 T3b: each agent\'s row shows its latest step');
  assert.equal(held().length - l0, 1, 'F5 T3b: 90 status updates write one line (the new agent\'s entry), not one per update');
  // The end of a hatch that was never drawn is not news.
  const n0 = mirror.list().length, l1 = held().length;
  assert.equal(gate({ kind: 'agents', e: { type: 'hatch_off' } }), true, 'F5 T3b: hatch_off still reaches the overlay');
  assert.equal(mirror.list().length, n0, 'F5 T3b: hatch_off adds no panel row');
  assert.equal(held().length, l1, 'F5 T3b: hatch_off adds no log line');
  // A full feed drops its oldest status rows first: what the switch held back stays.
  gate({ kind: 'aside', heard: 'q', text: 'the held answer' });
  for (let i = 0; i < 80; i++) gate({ kind: 'agents', e: { type: 'launch', agent: { id: `L${i}`, title: `L${i}` } } });
  assert.ok(mirror.list().length <= 50, 'F5 T3b: never more than 50 rows');
  assert.equal(mirror.list().filter((r) => r.verdict === 'keep').length, 10, 'F5 T3b: status rows keep only their newest 10');
  assert.ok(mirror.list().some((r) => r.sub === 'launch' && r.text.includes('L79')), 'F5 T3b: the newest status row is there');
  assert.ok(mirror.list().some((r) => r.kind === 'aside' && r.text.includes('the held answer')), 'F5 T3b: a held aside outlives 80 status rows');
  assert.ok(mirror.list().some((r) => r.sub === 'thinking'), 'F5 T3b: held thoughts outlive 80 status rows');
  // A feed full of held items: status still gets in (and stays), and a snapshot still writes one line per entry
  // (review: the new keep row evicted itself and wrote a line on every update).
  for (let i = 0; i < 60; i++) gate({ kind: 'list', today: [{ text: `held ${i}` }], later: [] });
  const l2 = held().length;
  for (let i = 0; i < 30; i++) { gate({ kind: 'agents', e: { type: 'update', agent: { id: 'x9', step: `u${i}` } } }); gate({ kind: 'agent_monitor', summary: { activeCount: 3 } }); }
  assert.equal(held().length - l2, 1, 'F5 T3b: 60 updates into a full feed write one line (the new agent entry)');
  assert.ok(mirror.list().length <= 50, 'F5 T3b: still at most 50 rows');
  assert.ok(mirror.list().some((r) => r.sub === 'update' && r.text.includes('u29')), 'F5 T3b: the agent\'s latest progress is in a feed full of held items');
  assert.ok(mirror.list().filter((r) => r.verdict === 'suppress').length >= 40, 'F5 T3b: held items keep at least 40 rows');
  // A new OFF period logs its status entries afresh.
  mirror.reset();
  const l3 = held().length;
  gate({ kind: 'agent_monitor', summary: { activeCount: 3 } });
  assert.equal(held().length - l3, 1, 'F5 T3b: after the switch moves, the next OFF period logs the monitor entry again');
  console.log('F5 T3b pass: status rows neither split held thoughts, flood the log, nor push held items out of the feed');
}

// ---------- T3c: a one-off notice outlives a busy OFF period (review round 3: the activity stream and bursts of
// held items pushed a failed Stop out of the feed within about two turns) ----------
{
  const config = { desktopPopups: false };
  const mirror = uiwire.createPopupMirror({ max: 50, log: () => {}, refresh: () => {} });
  const gate = uiwire.createPopupGate({ config, send: () => {}, mirror });
  const stopFailed = () => mirror.list().some((r) => r.kind === 'agent_stop_failed');
  const launched = () => mirror.list().some((r) => r.kind === 'agents' && r.sub === 'launch' && r.text.includes('Researcher'));
  gate({ kind: 'agents', e: { type: 'launch', agent: { id: 'r1', title: 'Researcher' } } });
  gate({ kind: 'agent_stop_failed', error: 'The Stop left Researcher running.' });
  // Ten ordinary turns of activity: heard, thinking, a tool, answering, done.
  const phases = [['heard', 'Heard you'], ['thinking', 'Thinking'], ['tool', 'Saving note.md'], ['tool', 'Saving note.md'], ['answering', 'Answering'], ['done', 'Done in 2s']];
  let seq = 0;
  for (let t = 0; t < 10; t++) for (const [phase, text] of phases) gate({ kind: 'activity', e: { seq: ++seq, phase, text: `${text} ${t}` } });
  assert.ok(stopFailed(), 'F5 T3c: a failed Stop is still in the feed after ten turns of activity');
  assert.ok(launched(), 'F5 T3c: an agent launch is still in the feed after ten turns of activity');
  const act = mirror.list().filter((r) => r.kind === 'activity');
  assert.equal(act.length, 1, 'F5 T3c: the activity strip is one row, its latest status');
  assert.equal(act[0].text, 'Done in 2s 9', 'F5 T3c: the activity row shows the newest status');
  // A burst of held items fills the feed: status rows are within their own budget, so held items make room among
  // themselves.
  for (let i = 0; i < 120; i++) gate({ kind: 'list', today: [{ text: `held ${i}` }], later: [] });
  assert.ok(mirror.list().length <= 50, 'F5 T3c: still at most 50 rows');
  assert.ok(stopFailed(), 'F5 T3c: a failed Stop outlives a burst of 120 held items');
  assert.ok(launched(), 'F5 T3c: an agent launch outlives a burst of 120 held items');
  assert.ok(mirror.list().some((r) => r.kind === 'list' && r.text === 'held 119'), 'F5 T3c: the newest held item is there');
  console.log('F5 T3c pass: one-off status notices survive the activity stream and bursts of held items');
}

// ---------- T4: the wire ----------
{
  const config = {}, sent = [], logs = [], changes = [];
  const w = uiwire.createUiWire({ config, save: () => {}, ui: (m) => sent.push(m), refresh: () => {}, copy: async () => true, stop: () => {}, log: (k, d) => logs.push([k, d]), onPopupsChange: (on, was) => changes.push([on, was]) });
  await w.handle({ type: 'set_desktop_popups', on: false });
  await w.handle({ type: 'set_desktop_popups', on: false });
  assert.equal(config.desktopPopups, false, 'F5 T4: set is a set (twice OFF stays OFF)');
  await w.handle({ type: 'set_desktop_popups', on: true });
  assert.deepEqual(changes, [[false, true], [false, false], [true, false]], 'F5 T4: onPopupsChange(on, was) on every set');
  assert.deepEqual(logs.filter(([k]) => k === 'desktop_popups').map(([, d]) => d), [{ on: false, was: true }, { on: false, was: false }, { on: true, was: false }], 'F5 T4: the toggle itself is logged');
  const i = sent.findIndex((m) => m.kind === 'popup_policy');
  assert.ok(i >= 0 && sent[i + 1]?.kind === 'desktop_popups', 'F5 T4: the overlay gets the table right before the switch state');
  assert.deepEqual(JSON.parse(JSON.stringify(sent[i].policy)), JSON.parse(JSON.stringify(uiwire.policyWire())), 'F5 T4: the table sent is the sidecar\'s own');
  console.log('F5 T4 pass: set semantics, change hook, toggle logged, policy sent with the switch');
}

// ---------- T5: the overlay (host.js) in a vm ----------
{
  const noop = () => {};
  const log = [], calls = [], ticks = [];
  let clock = 1_000_000;
  const L = (...a) => log.push(a);
  const has = (name, from = 0) => log.slice(from).some((a) => a[0] === name);
  const sent = () => calls.filter(([c]) => c === 'sidecar_send').map(([, a]) => JSON.parse(JSON.stringify(a.msg)));
  const run = (n = 1) => { for (let k = 0; k < n; k++) { clock += 500; for (const f of [...ticks]) f(); } };
  const bubble = (kind) => { const h = { kind, text: '', closed: false, append(t) { h.text += t; L('bubble.append', kind, t); return h; }, set(t) { h.text = t; return h; }, end() { h.closed = true; }, close() { h.closed = true; }, processing() { return h; }, focus() {}, level() {}, get open() { return !h.closed; } }; return h; };
  const mkEl = (id) => { const set = new Set(); return { id, classList: { add: (c) => set.add(c), remove: (c) => set.delete(c), toggle: (c, f) => (f ? set.add(c) : set.delete(c)), contains: (c) => set.has(c) } }; };
  const agent = {
    visible: true, pos: { x: 100, y: 100, r: 10 }, pen: null, setAuto: noop,
    hide() { L('a.hide'); agent.visible = false; }, show() { L('a.show'); agent.visible = true; return true; }, act: (x) => L('a.act', x), working: noop, hush: noop, typing: () => false,
    say: (t, o) => { L('a.say', t); return bubble('say'); }, think: () => { L('a.think'); return bubble('think'); }, listen: () => bubble('listen'), prompt: () => bubble('prompt'),
    intro: (x, t) => L('a.intro', t), tool: () => ({ done: noop, closed: Promise.resolve(), state: {}, target: noop }), cards: { trail: () => L('a.cards.trail') }, hand: { end: noop, begin: noop, at: noop },
  };
  const outside = ['card', 'ink', 'pins', 'agents', 'agent-box', 'holo', 'thoughts'];
  const surfaces = [...outside, 'capsule', 'askbar'].map((id) => ({ id, el: mkEl(id), els: null }));
  // Every outside box's hit test says "mine" here, so a hidden one that still answers is caught (review: pinned ink).
  const HITS = ['panelHit', 'inkHit', 'pinsHit', 'homeHit', 'agentBoxHit', 'holoHit'];
  const Jarvis = {
    ptr: () => false, tiles: [{ creature: { agent } }],
    ...Object.fromEntries(HITS.map((h) => [h, () => true])),
    surface: { list: () => surfaces, get: (id) => surfaces.find((s) => s.id === id) ?? null },
    pins: { clear: () => L('pins.clear'), aside: () => L('pins.aside') },
    notch: {
      enabled: false, thoughtsShown: true, active: false, listenLocked: false,
      close: () => L('notch.close'), setAgents: (l) => L('notch.setAgents', l.length), setAgentMonitor: (s) => L('notch.setAgentMonitor', s?.summary?.activeCount ?? null), onStopFailed: () => L('notch.onStopFailed'),
      setActivity: (on) => L('notch.setActivity', on), activity: () => L('notch.activity'), activityTick: noop, setThoughts: noop, clearThoughts: noop, recordThought: noop, recordTool: noop,
      // capsule mode (the turn plays in the capsule)
      begin: () => L('notch.begin'), think: noop, reset: () => L('notch.reset'), tool: () => L('notch.tool'), text: (t) => L('notch.text', t), done: () => L('notch.done'), fail: noop, yieldTo: noop, setPlan: noop, say: noop,
    },
    agentBox: { isExpanded: false, collapse: () => L('agentBox.collapse'), setSnapshot: () => L('agentBox.setSnapshot'), sync: noop },
    agentHome: { event: (e, o) => L('agentHome.event', o?.from ?? null), setMonitor: () => L('agentHome.setMonitor'), hatch: () => L('agentHome.hatch'), hatchOff: () => L('agentHome.hatchOff'), onStopFailed: () => L('agentHome.onStopFailed') },
    panel: { isOpen: false, open() { L('panel.open'); return this; }, append() { L('panel.append'); return this; }, status() { return this; }, end: () => L('panel.end'), fail: noop, close: () => L('panel.close') },
    ink: { busy: false, playing: false, loose: false, reminding: false, clear: () => L('ink.clear'), play: () => L('ink.play'), reminders: () => L('ink.reminders'), stale: noop, listItems: noop, whenIdle: () => Promise.resolve() },
    holoStage: { busy: false, close: (w) => L('holo.close', w), spawn: () => L('holo.spawn'), update: noop, snapshot: noop },
    voiceOut: { finished: () => true, playing: () => false, handle: noop, stop: noop, warm: noop },
  };
  const window = { __TAURI__: { core: { invoke: (cmd, args) => { calls.push([cmd, args]); return Promise.resolve(true); } } }, Jarvis };
  const el = () => new Proxy({ style: {}, setAttribute: noop, getAttribute: () => null, addEventListener: noop, focus: noop, blur: noop }, { get: (t, k) => (k in t ? t[k] : noop) });
  const head = { children: [], appendChild: (n) => { head.children.push(n); return n; } };
  const ctx = {
    window, Jarvis, navigator: { platform: 'MacIntel' }, performance, Math, JSON, Promise, Set, Map, Array, Object, String, Number, RegExp, Image: class {},
    Date: { now: () => clock }, document: { createElement: el, addEventListener: noop, body: el(), head, hidden: false },
    addEventListener: noop, dispatchEvent: noop, setTimeout: noop, clearTimeout: noop, clearInterval: (t) => { const i = ticks.indexOf(t); if (i >= 0) ticks.splice(i, 1); },
    setInterval: (fn) => { ticks.push(fn); return fn; }, matchMedia: () => ({ matches: false, addEventListener: noop }), requestAnimationFrame: noop, innerWidth: 1512, innerHeight: 982,
  };
  vm.runInNewContext(fs.readFileSync(path.join(showcaseDir, 'jarvis', 'host.js'), 'utf8'), ctx);
  const host = window.__jarvisHost;
  const policy = uiwire.policyWire();
  const off = () => { host({ kind: 'popup_policy', policy }); host({ kind: 'desktop_popups', on: false }); };
  const hidden = (id) => surfaces.find((s) => s.id === id).el.classList.contains('jv-popup-off');

  // ON first: today's behaviour (the thought cloud, the LISTY card and the trail all show).
  host({ kind: 'popup_policy', policy }); host({ kind: 'desktop_popups', on: true });
  let mark = log.length;
  host(A('start')); host(A('thinking', { text: 'hmm' }));
  assert.ok(has('a.think', mark), 'F5 T5: ON, the thought cloud shows (today\'s behaviour)');
  host(A('trail', { steps: [] }));
  assert.ok(has('a.cards.trail', mark), 'F5 T5: ON, the trail card shows');
  host(A('done', { speech: 'r0' }));
  for (const h of HITS) assert.equal(Jarvis[h](1, 1), true, `F5 T5: ON, ${h} answers as today`);
  // A launch hatch started while ON, then the switch goes OFF before the agent launches.
  host(A('start', { agentish: true }));
  assert.ok(has('agentHome.hatch', mark), 'F5 T5: ON, an agent request hatches (today\'s behaviour)');

  // OFF.
  mark = log.length;
  off();
  assert.ok(has('agentHome.hatchOff', mark), 'F5 T5 (review): OFF ends a launch hatch already on the page');
  host(A('done', { speech: 'r0b' }));
  for (const h of HITS) assert.equal(Jarvis[h](1, 1), false, `F5 T5 (review): OFF, the hidden box behind ${h} takes no clicks`);
  assert.ok(log.slice(mark).some((a) => a[0] === 'notch.setAgents' && a[1] === 0), 'F5 T5 (review, Q3): OFF empties the capsule\'s agent rows');
  assert.ok(log.slice(mark).some((a) => a[0] === 'notch.setAgentMonitor' && a[1] === null), 'F5 T5 (review, Q3): OFF empties the capsule\'s alert pill');
  const offMark = log.length;
  host({ kind: 'ui_prefs', showActivity: true });
  assert.ok(log.slice(offMark).some((a) => a[0] === 'notch.setActivity' && a[1] === false), 'F5 T5: a settings message while OFF (as on every restart) keeps the activity strip off');
  assert.ok(!has('a.hide', mark), 'F5 T5 (D2): OFF never hides the creature');
  assert.ok(!has('notch.close', mark), 'F5 T5 (D2): OFF never closes the capsule');
  assert.ok(!has('pins.clear', mark), 'F5 T5 (D8): OFF never deletes saved pins');
  for (const id of outside) assert.ok(hidden(id), `F5 T5: OFF hides the outside surface '${id}'`);
  for (const id of ['capsule', 'askbar']) assert.ok(!hidden(id), `F5 T5: OFF leaves Jarvis's own '${id}' alone`);
  assert.ok(sent().some((m) => m.type === 'ink_cleared'), 'F5 T5 (D10): clearing the ink on OFF tells the sidecar');
  assert.ok(log.slice(mark).some((a) => a[0] === 'notch.setActivity' && a[1] === false), 'F5 T5: the capsule activity strip is off while pop-ups are off');

  mark = log.length;
  host({ kind: 'say', text: 'Fresh start.' });
  assert.ok(log.slice(mark).some((a) => a[0] === 'a.say' && a[1] === 'Fresh start.'), 'F5 T5 (D2): say shows in the bubble while OFF');
  host({ kind: 'greet' });
  assert.ok(log.slice(mark).some((a) => a[0] === 'a.act' && a[1] === 'wave'), 'F5 T5 (D2): greet waves while OFF');
  agent.visible = false;
  host({ kind: 'summon', show: true });
  assert.ok(has('a.show', mark) && agent.visible, 'F5 T5 (D3): summon shows the creature while OFF');

  mark = log.length;
  host(A('start', { agentish: true }));
  host(A('thinking', { text: 'secret thought' }));
  assert.ok(!has('a.think', mark), 'F5 T5: no thought cloud while OFF');
  assert.ok(!has('agentHome.hatch', mark), 'F5 T5: no agent hatch pop-up while OFF');
  host(A('done', { speech: 'r1' }));
  host(A('start'));
  host(A('text', { text: 'Here are the points:' }));
  host(A('text', { text: '\n- one\n- two' }));
  assert.ok(!has('panel.open', mark), 'F5 T5 (D1): a list-shaped reply stays in the bubble, not the card, while OFF');
  const said = log.slice(mark).filter((a) => a[0] === 'bubble.append' && a[1] === 'say').map((a) => a[2]).join('');
  assert.equal(said, 'Here are the points:\n- one\n- two', 'F5 T5 (D1): the whole reply reaches the speech bubble while OFF');
  host(A('done', { speech: 'r1b' }));
  // The same in capsule mode: a list-shaped reply stays in the capsule, not the hidden card.
  Jarvis.notch.enabled = true;
  const capMark = log.length;
  host(A('start'));
  host(A('text', { text: 'Here are the points:' }));
  host(A('text', { text: '\n- one\n- two' }));
  assert.ok(!has('panel.open', capMark), 'F5 T5 (D1, capsule): a list-shaped reply stays in the capsule, not the card, while OFF');
  assert.equal(log.slice(capMark).filter((a) => a[0] === 'notch.text').map((a) => a[1]).join(''), 'Here are the points:\n- one\n- two', 'F5 T5 (D1, capsule): the whole reply reaches the capsule while OFF');
  host(A('done', { speech: 'r1c' }));
  Jarvis.notch.enabled = false; agent.visible = true; // back to the cursor creature (capsule mode hid it for the turn)
  host(A('start'));
  host(A('trail', { steps: [] })); host(A('draw', { beats: [] })); host({ kind: 'list', today: [], later: [] }); host({ kind: 'aside', heard: 'h', text: 't' }); host({ kind: 'holo', op: 'spawn' });
  assert.ok(!has('a.cards.trail', mark) && !has('ink.play', mark) && !has('ink.reminders', mark) && !has('pins.aside', mark) && !has('holo.spawn', mark), 'F5 T5: trail, drawings, the list card, asides and holograms stay off the desktop');

  // Handshakes: done still releases auto-listen and the wake word.
  const before = sent().length;
  host(A('done', { speech: 'r2', listen: { turn: 7, speech: 'r2' } }));
  run(4);
  const after = sent().slice(before);
  assert.ok(after.some((m) => m.type === 'reply_said'), 'F5 T5 (D4): done sends reply_said while OFF');
  assert.ok(after.some((m) => m.type === 'auto_listen' && m.turn === 7), 'F5 T5 (D4): done sends auto_listen while OFF');

  // Keep items update their (hidden) surfaces and caches, never the capsule, and with no launch flight.
  mark = log.length;
  host({ kind: 'agents', e: { type: 'launch', agent: { id: 'ag1', state: 'working' } } });
  assert.ok(log.slice(mark).some((a) => a[0] === 'agentHome.event' && a[1] === null), 'F5 T5: agent rows update with no launch flight or sound while OFF');
  host({ kind: 'agent_monitor', agents: [] });
  assert.ok(has('agentBox.setSnapshot', mark) && has('agentHome.setMonitor', mark), 'F5 T5: the monitor snapshot reaches the hidden boxes');
  host({ kind: 'agent_stop_failed', id: 'ag1' });
  assert.ok(has('agentHome.onStopFailed', mark), 'F5 T5: a failed Stop reaches the hidden agents corner');
  assert.ok(!has('notch.setAgents', mark) && !has('notch.setAgentMonitor', mark) && !has('notch.onStopFailed', mark), 'F5 T5: nothing pops out in the capsule while OFF');

  // Esc: a hidden expanded box never takes the press before Stop (D5).
  Jarvis.agentBox.isExpanded = true; Jarvis.panel.isOpen = true;
  host(A('start'));
  host({ kind: 'esc' });
  assert.deepEqual(sent().at(-1), { type: 'menu', id: 'stop', via: 'esc' }, 'F5 T5 (D5): Esc stops the turn while OFF, past a hidden expanded box');
  host(A('done', { speech: 'r3' }));
  agent.visible = false; Jarvis.ink.loose = true; Jarvis.holoStage.busy = true;
  run(1);
  assert.equal(calls.filter(([c]) => c === 'esc_watch').at(-1)?.[1].on, false, 'F5 T5: hidden boxes do not hold the global Esc');
  Jarvis.agentBox.isExpanded = false; Jarvis.panel.isOpen = false; Jarvis.ink.loose = false; Jarvis.holoStage.busy = false; agent.visible = true;

  // The host obeys the table it is sent (no private list that could drift from the sidecar's).
  mark = log.length;
  host({ kind: 'popup_policy', policy: { rules: { ...policy.rules, say: 'suppress' }, outside: policy.outside } });
  host({ kind: 'say', text: 'dropped by the sent table' });
  assert.ok(!has('a.say', mark), 'F5 T5: the host follows the table the sidecar sends');
  host({ kind: 'popup_policy', policy });

  // OFF → ON: surfaces come back with current state; the capsule gets the cached agents and monitor.
  mark = log.length;
  host({ kind: 'desktop_popups', on: true });
  for (const id of outside) assert.ok(!hidden(id), `F5 T5: ON shows '${id}' again`);
  for (const h of HITS) assert.equal(Jarvis[h](1, 1), true, `F5 T5: ON, ${h} takes clicks again`);
  assert.ok(log.slice(mark).some((a) => a[0] === 'notch.setAgents' && a[1] === 1), 'F5 T5 (D6): ON replays the live agents into the capsule');
  assert.ok(has('notch.setAgentMonitor', mark), 'F5 T5 (D6): ON replays the last monitor snapshot');
  assert.ok(log.slice(mark).some((a) => a[0] === 'notch.setActivity' && a[1] === true), 'F5 T5: ON restores the activity strip');
  mark = log.length;
  host(A('start')); host(A('thinking', { text: 'back' }));
  assert.ok(has('a.think', mark), 'F5 T5: ON again is today\'s behaviour');
  host(A('done', { speech: 'r4' }));
  console.log('F5 T5 pass: overlay keeps Jarvis\'s own surfaces, hides outside ones, handshakes and Esc work, ON resyncs');
}

// ---------- T5b: Linux click areas (the window's input shape) leave the hidden boxes out ----------
{
  const noop = () => {};
  const calls = [], ticks = [];
  const agent = { visible: true, pos: { x: 100, y: 100, r: 10 }, pen: null, setAuto: noop, hide: noop, show: () => true, act: noop, working: noop, hush: noop, typing: () => false, hand: { end: noop } };
  const surfaces = ['card', 'ink', 'pins', 'agents', 'agent-box', 'holo', 'thoughts', 'capsule', 'askbar'].map((id) => ({ id, el: { classList: { toggle: noop } }, els: null }));
  const Jarvis = {
    ptr: () => false, tiles: [{ creature: { agent } }], surface: { list: () => surfaces },
    hitTest: () => false, hitBox: () => null, hitRects: () => [],
    inkRects: () => [[10, 10, 50, 50]], panelRect: () => [100, 100, 50, 50], askBarRect: () => [200, 200, 50, 20], homeRects: () => [[300, 10, 40, 40]],
    holoRects: () => [[400, 400, 60, 60]], pinsRect: () => [500, 500, 30, 30], agentBoxRect: () => [600, 600, 30, 30],
    // The thought box hidden by display:none reports 0x0 at the corner (review: a phantom 16 px click patch at 0,0).
    notchTakes: () => true, notchRect: () => [0, 0, 0, 0],
    notch: { enabled: false, setActivity: noop, setAgents: noop, setAgentMonitor: noop, close: noop },
    agentBox: { collapse: noop }, agentHome: { hatchOff: noop }, ink: { clear: noop }, holoStage: { close: noop },
  };
  const window = { JARVIS_LINUX: 'x11', __TAURI__: { core: { invoke: (cmd, args) => { calls.push([cmd, args]); return Promise.resolve(true); } } }, Jarvis };
  const el = () => new Proxy({ style: {}, setAttribute: noop, getAttribute: () => null, addEventListener: noop, focus: noop, blur: noop }, { get: (t, k) => (k in t ? t[k] : noop) });
  const ctx = {
    window, Jarvis, navigator: { platform: 'Linux' }, performance, Math, JSON, Promise, Set, Map, Array, Object, String, Number, RegExp, Image: class {}, Date,
    document: { createElement: el, addEventListener: noop, body: el(), head: { appendChild: noop }, hidden: false },
    addEventListener: noop, dispatchEvent: noop, setTimeout: noop, clearTimeout: noop, clearInterval: noop,
    setInterval: (fn) => { ticks.push(fn); return fn; }, matchMedia: () => ({ matches: false, addEventListener: noop }), requestAnimationFrame: noop, innerWidth: 1512, innerHeight: 982,
  };
  vm.runInNewContext(fs.readFileSync(path.join(showcaseDir, 'jarvis', 'host.js'), 'utf8'), ctx);
  const host = window.__jarvisHost;
  const shape = () => { const before = calls.length; for (const f of [...ticks]) f(); const s = calls.slice(before).filter(([c]) => c === 'set_hit_rects').at(-1); return s ? [...s[1].rects] : null; };
  const boxes = (r) => { const out = []; for (let i = 0; i < r.length; i += 4) out.push(r.slice(i, i + 4).join(',')); return out; };
  const policy = uiwire.policyWire();
  host({ kind: 'popup_policy', policy }); host({ kind: 'desktop_popups', on: true });
  const on = boxes(shape());
  assert.equal(on.length, 7, `F5 T5b: ON, every box with a size is a click area (got ${on.length})`);
  assert.ok(!on.includes('-8,-8,16,16'), 'F5 T5b (review): a box with no size adds no click area at the corner');
  host({ kind: 'desktop_popups', on: false });
  assert.deepEqual(boxes(shape()), ['192,192,66,36'], 'F5 T5b: OFF, only the ask bar (Jarvis\'s own) stays a click area on Linux');
  host({ kind: 'desktop_popups', on: true });
  assert.equal(boxes(shape()).length, 7, 'F5 T5b: ON, the boxes take clicks again');
  console.log('F5 T5b pass: Linux click areas follow the switch and skip boxes with no size');
}

// ---------- T9: the capsule (real notch.js): turning the activity strip off keeps the capsule's own status ----------
{
  const noop = () => {};
  const make = () => {
    const els = [];
    const node = (tag) => {
      const attrs = {}, kids = [], found = {};
      const base = {
        tag, attrs, style: { setProperty: noop }, dataset: {}, textContent: '', hidden: false, isConnected: true, width: 0, height: 0,
        classList: { set: new Set(), add(...c) { c.forEach((x) => this.set.add(x)); }, remove(...c) { c.forEach((x) => this.set.delete(x)); }, contains(c) { return this.set.has(c); }, toggle(c, on) { if (on ?? !this.set.has(c)) this.set.add(c); else this.set.delete(c); return this.set.has(c); } },
        setAttribute(k, v) { attrs[k] = String(v); }, getAttribute: (k) => attrs[k] ?? null,
        getBoundingClientRect: () => ({ left: 0, top: 0, right: 500, bottom: 60, width: 500, height: 60 }),
        querySelector: (q) => (found[q] ??= node('div')), querySelectorAll: () => [], appendChild: (c) => kids.push(c), append: (...c) => kids.push(...c),
        replaceChildren(...c) { kids.length = 0; kids.push(...c); }, get children() { return kids; },
        addEventListener: noop, animate: () => ({ cancel: noop }), getAnimations: () => [], getContext: () => new Proxy({}, { get: () => noop }),
        closest: () => null, setPointerCapture: noop, remove: noop, scrollHeight: 0, offsetHeight: 0, offsetWidth: 0, scrollTop: 0, clientHeight: 0,
      };
      els.push(base);
      return base;
    };
    const document = { head: node('head'), body: node('body'), createElement: node, addEventListener: noop, fonts: null };
    const clock = { t: 1000 }, rafs = [];
    const ctx = {
      window: {}, document, Math, performance: { now: () => clock.t }, innerWidth: 1512, innerHeight: 982, devicePixelRatio: 2,
      matchMedia: () => ({ matches: true, addEventListener: noop }), addEventListener: noop,
      requestAnimationFrame: (f) => { rafs.push(f); return rafs.length; }, cancelAnimationFrame: noop, setTimeout: () => 0, clearTimeout: noop, getComputedStyle: () => ({ getPropertyValue: () => '' }),
    };
    ctx.window.Jarvis = { safe: { top: 38, notch: { x: 666, w: 180, h: 38 } }, wake: noop };
    vm.runInNewContext(fs.readFileSync(path.join(showcaseDir, 'jarvis', 'notch.js'), 'utf8'), ctx);
    const R = ctx.window.Jarvis;
    R.notch.enabled = true;
    // Let time pass: ms in steps, running the capsule's frames (its timers live there).
    const pass = (ms) => { for (let s = 0; s < ms; s += 250) { clock.t += 250; rafs.splice(0).forEach((f) => f(clock.t)); } };
    return { R, pass, capsule: els.find((e) => e.className?.startsWith?.('nc ')) };
  };
  { const { R, capsule } = make(); R.notch.listen(); R.notch.setActivity(false);
    assert.equal(capsule.dataset.mode, 'listen', 'F5 T9 (review): switching pop-ups OFF while listening keeps the capsule listening'); }
  { const { R, capsule } = make(); R.notch.prompt('Delete it?', ['Allow', 'Don\'t allow'], noop); R.notch.setActivity(false);
    assert.equal(capsule.dataset.mode, 'ask', 'F5 T9 (review): switching pop-ups OFF keeps an Allow prompt\'s status'); }
  { const { R, capsule } = make(); R.notch._busy = () => true; R.notch.setActivity(true); R.notch.think();
    R.notch.activity({ seq: 1, phase: 'tool', state: 'running', text: 'Reading file' });
    assert.equal(capsule.dataset.mode, 'tool', 'F5 T9: the activity strip set the status');
    R.notch.setActivity(false);
    assert.equal(capsule.dataset.mode, '', 'F5 T9: turning the strip off still clears a status the strip put there'); }
  // The capsule's own turn statuses share names with the strip's (think, reply, error): they stay (re-review).
  { const { R, capsule } = make(); R.notch._busy = () => true; R.notch.think();
    R.notch.setActivity(false);
    assert.equal(capsule.dataset.mode, 'think', 'F5 T9 (re-review): the capsule\'s own Thinking stays when the strip goes off'); }
  { const { R, capsule } = make(); R.notch._busy = () => false; R.notch.fail('That did not work.');
    R.notch.setActivity(false);
    assert.equal(capsule.dataset.mode, 'error', 'F5 T9 (re-review): Couldn\'t finish stays when the strip goes off'); }
  // Listening holds the capsule open: emptying its agent rows (as OFF does) never closes it under an open mic.
  { const { R, pass } = make(); R.notch._busy = () => false;
    R.notch.setAgents([{ id: 'a1', state: 'working', title: 'Research' }]); pass(500);
    R.notch.listen(); pass(500);
    assert.equal(R.notch.active, true, 'F5 T9: the capsule is open and listening');
    R.notch.activity({ seq: 1, phase: 'done', state: 'done', text: 'Done' }); // a finished activity row starts its own fold-away clock
    R.notch.setAgents([]); R.notch.setAgentMonitor({ summary: {} });
    pass(20_000);
    assert.equal(R.notch.active, true, 'F5 T9 (re-review): 20 s after its agent rows empty, a listening capsule is still open');
    R.notch.listenEnd(); pass(20_000);
    assert.equal(R.notch.active, false, 'F5 T9: once listening ends, the empty capsule folds away as before'); }
  console.log('F5 T9 pass: the activity strip off clears only its own status; listening holds the capsule open');
}

// ---------- T7: pop-up tools are refused before they run ----------
{
  const config = { desktopPopups: false }, ran = [];
  const mirror = uiwire.createPopupMirror({ log: () => {}, refresh: () => {} });
  const tools = ['draw', 'holo_spawn', 'holo_update', 'holo_inspect', 'show_list', 'read_window'].map((name) => ({ name, execute: async () => { ran.push(name); return `${name} ran`; } }));
  uiwire.gatePopupTools(tools, { config, mirror });
  uiwire.gatePopupTools(tools, { config, mirror }); // wrapping twice is harmless
  const t0 = Date.now();
  for (const t of tools.slice(0, 5)) assert.match(String(await t.execute({ beats: [{ say: 'Look here' }], title: 'Heart' }, {})), /Desktop pop-ups are off/, `F5 T7 (D9): ${t.name} answers at once while OFF`);
  assert.ok(Date.now() - t0 < 1000, 'F5 T7 (D9): no 15 s wait for a drawing nobody will see');
  assert.deepEqual(ran, [], 'F5 T7: the pop-up tools never ran while OFF');
  assert.equal(await tools[5].execute({}, {}), 'read_window ran', 'F5 T7: other tools are untouched');
  assert.equal(mirror.list().length, 5, 'F5 T7: each refused pop-up is in the panel feed');
  assert.ok(mirror.list()[0].text.includes('Look here'), 'F5 T7: the refused drawing\'s caption is kept for the panel');
  assert.ok(mirror.list()[4].text.includes('Memory → Commitments'), 'F5 T7 (review): the refused list\'s row says where the list is, not an empty row');
  config.desktopPopups = true;
  assert.equal(await tools[0].execute({}, {}), 'draw ran', 'F5 T7: ON runs the tool as today');
  const sk = fs.readFileSync(path.join(sidecarDir, 'sidekick.mjs'), 'utf8');
  const g = sk.indexOf('gatePopupTools(tools'), lg = sk.indexOf('guardTools(tools,'), lh = sk.indexOf('holdAfterLaunch(tools,'), gi = sk.indexOf('gatePopupInk(ink');
  assert.ok(g > 0 && g < lg, 'F5 T7: sidekick gates the shared Classic+Live tool list before the loop guard wraps it');
  assert.ok(g < lh && gi > 0 && gi < lh, 'F5 T7 (review): the pop-up gates are innermost, inside the hold after send_agent');
  const pc = sk.slice(sk.indexOf('onPopupsChange: (on, was) => {'), sk.indexOf('onPopupsChange: (on, was) => {') + 200);
  assert.match(pc, /popups\(\)\.reset\(\)/, 'F5 T7 (re-review): the switch moving resets the mirror, so a new OFF period logs its status entries afresh');
  console.log('F5 T7 pass: draw/holo/show_list refused instantly while OFF, mirrored, untouched while ON');
}

// ---------- T7b: the hold after send_agent still wins while OFF; the app's own drawings pass the same gate ----------
{
  const { holdAfterLaunch } = await import(pathToFileURL(path.join(sidecarDir, 'agents.mjs')).href);
  const config = { desktopPopups: false };
  const mirror = uiwire.createPopupMirror({ log: () => {}, refresh: () => {} });
  let req = 1;
  const tools = [{ name: 'send_agent', execute: async () => 'launched' }, { name: 'draw', execute: async () => 'drew' }];
  uiwire.gatePopupTools(tools, { config, mirror });
  holdAfterLaunch(tools, () => req); // the order sidekick.mjs uses: the gate inside, the hold around it
  assert.equal(await tools[0].execute({}, {}), 'launched');
  assert.match(await tools[1].execute({ beats: [] }, {}), /^Not done: an agent just launched/, 'F5 T7b (review): after a launch the hold answers first while OFF, as it does while ON');
  req = 2;
  assert.equal(await tools[1].execute({ beats: [] }, {}), uiwire.POPUP_OFF_RESULT, 'F5 T7b: a later request gets the pop-ups-off answer');
  // ink.show (the setup guide's showcase, the welcome tour) is gated like the draw tool.
  assert.equal(typeof uiwire.gatePopupInk, 'function', 'F5 T7b: uiwire.mjs exports gatePopupInk');
  const shown = [];
  const ink = { show: async (beats, id) => { shown.push(id); return 'drawn'; }, clear: () => {} };
  uiwire.gatePopupInk(ink, { config, mirror }); uiwire.gatePopupInk(ink, { config, mirror });
  const t0 = Date.now();
  assert.equal(await ink.show([{ say: 'This is what I can do.' }], 'showcase-1', { fade: 2.5 }), uiwire.POPUP_OFF_RESULT, 'F5 T7b (review): the showcase answers at once while OFF');
  assert.ok(Date.now() - t0 < 1000 && shown.length === 0, 'F5 T7b (review): nothing is drawn or said, and no 15 s wait');
  assert.ok(mirror.list().at(-1).text.includes('This is what I can do.'), 'F5 T7b: the held showcase is in the panel feed');
  config.desktopPopups = true;
  assert.equal(await ink.show([], 'showcase-2'), 'drawn', 'F5 T7b: ON draws as today');
  assert.deepEqual(shown, ['showcase-2']);
  console.log('F5 T7b pass: hold-after-launch still answers first while OFF; ink.show is gated like the draw tool');
}

// ---------- T8: the panel's held-back list ----------
{
  const panelSrc = fs.readFileSync(path.join(showcaseDir, 'panel', 'panel.js'), 'utf8');
  const texts = [];
  class FakeEl {
    constructor(tag) { this.tagName = String(tag).toUpperCase(); this.attrs = {}; this.listeners = {}; this.children = []; this.style = { setProperty() {}, removeProperty() {} }; this.dataset = {}; this.className = ''; this.hidden = false; this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false }; this._t = ''; }
    get textContent() { return this._t; } set textContent(v) { this._t = String(v); texts.push(this._t); }
    get id() { return this.attrs.id ?? ''; } set id(v) { this.attrs.id = String(v); }
    setAttribute(k, v) { this.attrs[k] = String(v); } removeAttribute(k) { delete this.attrs[k]; } getAttribute(k) { return this.attrs[k] ?? null; }
    addEventListener(ev, fn) { this.listeners[ev] = fn; } append(...k) { for (const x of k) if (x != null && x !== false) this.children.push(x); } replaceChildren(...k) { this.children = []; this.append(...k); }
    replaceWith() {} remove() {} focus() {} getClientRects() { return [{ width: 100, height: 20 }]; } getBoundingClientRect() { return { top: 0, left: 0, width: 600, height: 400 }; }
    querySelectorAll() { return []; } querySelector() { return null; } closest() { return { scrollTop: 0 }; } get scrollTop() { return 0; } set scrollTop(_) {} get offsetHeight() { return 20; } get clientHeight() { return 400; } get scrollHeight() { return 200; }
  }
  const byId = new Map();
  const doc = { body: new FakeEl('body'), documentElement: new FakeEl('html'), activeElement: null, createElement: (t) => new FakeEl(t), getElementById: (id) => { if (!byId.has(id)) byId.set(id, new FakeEl('div')); return byId.get(id); }, querySelector: () => new FakeEl('div'), querySelectorAll: () => [], addEventListener: () => {} };
  const win = { document: doc, location: { search: '' }, __TAURI__: { core: { invoke: async () => null } }, addEventListener: () => {}, requestAnimationFrame: () => 0, cancelAnimationFrame: () => {}, matchMedia: () => ({ matches: true, addEventListener: () => {} }), getComputedStyle: () => ({ rowGap: '0px', getPropertyValue: () => '' }), navigator: { clipboard: { writeText: async () => {} } }, fetch: async () => ({ json: async () => ({ updates: [] }) }), CSS: { escape: (s) => String(s) }, URLSearchParams, setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {}, console, Date, Math, JSON, Object, Array, Set, Map, RegExp, Number, String, Boolean, Promise, Error };
  win.window = win; win.globalThis = win;
  vm.runInContext(panelSrc, vm.createContext(win), { filename: 'panel.js' });
  win.__panel({ kind: 'state', state: {
    version: '0.2.12', status: { state: 'ready', line: 'Ready' }, update: { available: null, checking: false, result: null }, name: 'JARVIS', look: 'jarvis', looks: [['jarvis', 'JARVIS']], size: 'default', sizes: [['default', 'Default']],
    sound: true, actions: false, skipAllow: false, selfEdit: false, thoughts: true, activity: true, desktopPopups: false, opacity: 1, providers: [], localServers: [], facts: [], rules: [],
    ruleStatus: { count: 0, cap: 30, tokens: 0, tokenCap: 2500, over: false }, reviewQueue: [], jobs: [], connections: [], memorySinks: [], skills: [], commitments: [], recent: [],
    popupFeed: [{ kind: 'agent', sub: 'thinking', surface: 'thoughts', text: 'held thought text', n: 3, at: Date.now() }],
    learnSkills: false, learnFacts: true, ctxLayers: true, keywordSplitHint: null, tab: 'home',
  } });
  assert.ok(texts.includes('Held back from the desktop'), 'F5 T8 (D7): Home shows the held-back list while pop-ups are off');
  assert.ok(texts.some((t) => t.includes('held thought text')), 'F5 T8 (D7): a held item\'s text is readable in the panel');
  console.log('F5 T8 pass: panel Home renders the held-back feed');
}

// ---------- T6: a live sidekick (fake model), OFF from the start ----------
{
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-f5-')));
  const dataRoot = path.join(home, 'data'), dataDir = path.join(dataRoot, 'Jarvis', 'Data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ onboarded: true, setupVersion: 2, introDone: true, allowActions: true, provider: 'devin', model: 'devin/swe-2-1', replies: 'text', showThoughts: true, desktopPopups: false }), 'utf8');
  const env = { ...process.env, HOME: home, USERPROFILE: home, JARVIS_DATA_DIR: dataRoot, JARVIS_NO_UPDATE_CHECK: '1', JARVIS_DEVIN: path.join(__dirname, 'fakedevin.mjs'), FAKE_DEVIN_LOG: path.join(home, 'fake.ndjson'), JARVIS_CLIPBOARD_MOCK: '' };
  for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$|^AGENTOPS_/.test(k)) delete env[k];
  const child = spawn(process.execPath, [path.join(sidecarDir, 'sidekick.mjs')], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const out = []; let buf = '', stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  child.stdout.on('data', (d) => { buf += d; for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) { try { out.push(JSON.parse(buf.slice(0, i))); } catch {} } });
  const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
  const until = async (pred, what, ms = 20_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (pred()) return; await new Promise((r) => setTimeout(r, 30)); } assert.fail(`F5 T6: timed out waiting for ${what}\n${stderr.slice(-800)}`); };
  const dayLog = () => { const d = path.join(dataDir, 'logs'); if (!fs.existsSync(d)) return ''; const f = fs.readdirSync(d).find((n) => /^\d{4}-\d{2}-\d{2}\.log$/.test(n)); return f ? fs.readFileSync(path.join(d, f), 'utf8') : ''; };
  const uiOut = (from = 0) => out.slice(from).filter((o) => o.type === 'ui').map((o) => o.msg);
  try {
    send({ type: 'ui_ready' });
    await until(() => out.some((o) => o.type === 'menu' && o.items?.some((i) => String(i.label).includes('SWE-2.1'))), 'model registration');
    const boot = uiOut();
    const pi = boot.findIndex((m) => m.kind === 'popup_policy');
    assert.ok(pi >= 0 && boot.slice(pi + 1).some((m) => m.kind === 'desktop_popups' && m.on === false), 'F5 T6: on load the overlay gets the table, then the saved OFF state (survives restart)');
    send({ type: 'panel_open' });
    await until(() => out.some((o) => o.type === 'panel' && o.msg?.kind === 'state'), 'panel state');
    const mark = out.length;
    const asks = () => out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length, a0 = asks();
    send({ type: 'write_tap' });
    await until(() => asks() > a0, 'the ask field (never suppressed)');
    const ask = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').at(-1).msg;
    send({ type: 'answer', id: ask.id, text: 'hello with pop-ups off' });
    await until(() => dayLog().includes('request_done'), 'request_done in the day log');
    await until(() => uiOut(mark).some((m) => m.kind === 'agent' && m.e?.type === 'done'), 'agent done on the overlay');
    const turn = uiOut(mark).filter((m) => m.kind === 'agent').map((m) => m.e?.type);
    assert.ok(turn.includes('start') && turn.includes('text') && turn.includes('done'), `F5 T6 (D1, D4): the reply and its handshakes reach the overlay while OFF (got ${JSON.stringify(turn)})`);
    assert.ok(!turn.includes('thinking'), 'F5 T6: no thoughts reach the overlay while OFF');
    await until(() => dayLog().includes('popup_held'), 'popup_held in the day log');
    const held = dayLog().split('\n').filter((l) => l.includes(' popup_held '));
    assert.ok(held.some((l) => l.includes('"sub":"thinking"')), 'F5 T6 (D7): the held thoughts are in the day log');
    assert.ok(held.every((l) => !l.includes('"text"')), 'F5 T6 (Q1): held lines carry lengths only');
    await until(() => (out.filter((o) => o.type === 'panel' && o.msg?.kind === 'state').at(-1)?.msg.state.popupFeed ?? []).some((r) => r.sub === 'thinking'), 'popupFeed with the thoughts');
    // The user's own Show list while OFF opens the panel on Commitments instead of a desktop card (Q2).
    const m2 = out.length;
    send({ type: 'menu', id: 'list' });
    await until(() => out.slice(m2).some((o) => o.type === 'panel_show'), 'the panel opens for Show list');
    assert.ok(!uiOut(m2).some((m) => m.kind === 'list'), 'F5 T6 (Q2): no list card on the desktop while OFF');
    await until(() => out.slice(m2).some((o) => o.type === 'panel' && o.msg?.kind === 'state' && o.msg.state.tab === 'memory' && o.msg.state.mtab === 'commits'), 'the panel on Memory → Commitments');
    const feed = out.filter((o) => o.type === 'panel' && o.msg?.kind === 'state').at(-1).msg.state.popupFeed;
    assert.ok(feed.some((r) => r.kind === 'list' && r.verdict === 'suppress'), 'F5 T6 (Q2): the held list is in the panel feed');
    // The setup guide's showcase while OFF: nothing drawn or said, and the guide hears at once that it could not draw
    // ('failed', the answer it takes at any moment; a quick 'gone' would be dropped before it steps aside).
    const m2b = out.length, t0 = Date.now();
    send({ type: 'ob_showcase' });
    await until(() => out.slice(m2b).some((o) => o.type === 'onboard' && o.msg?.kind === 'showcase'), 'the showcase to end', 5000);
    const sc = out.slice(m2b).filter((o) => o.type === 'onboard' && o.msg?.kind === 'showcase').map((o) => o.msg.phase);
    assert.deepEqual(sc, ['failed'], `F5 T6 (review): the showcase answers 'failed' at once while OFF (got ${JSON.stringify(sc)})`);
    const ob = fs.readFileSync(path.join(showcaseDir, 'onboarding', 'onboarding.js'), 'utf8');
    assert.match(ob, /msg\.phase === 'failed'\) \{/, 'F5 T6: the guide takes failed whether or not it has stepped aside');
    assert.match(ob, /msg\.phase === 'gone' && demo\.aside/, 'F5 T6: the guide still ignores gone before it steps aside (why the sidecar answers failed)');
    assert.ok(Date.now() - t0 < 5000, 'F5 T6 (review): no 15 s wait for a showcase nobody can see');
    assert.ok(!uiOut(m2b).some((m) => m.kind === 'agent' && m.e?.type === 'draw'), 'F5 T6: no drawing reaches the overlay while OFF');
    // OFF → ON resyncs the agents' state (D6).
    const m3 = out.length;
    send({ type: 'set_desktop_popups', on: true });
    await until(() => uiOut(m3).some((m) => m.kind === 'agent_monitor'), 'a forced monitor snapshot on ON');
    await until(() => dayLog().includes('desktop_popups {"on":true,"was":false}'), 'the toggle in the day log');
  } finally {
    child.stdin.end(); child.kill();
    await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
  console.log('F5 T6 pass: live sidekick OFF shows the reply and handshakes, holds thoughts, mirrors to panel and log, resyncs on ON');
}
console.log('ui-popups-f5 tests: passed');

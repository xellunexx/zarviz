// The overlay's own controls answered by the sidecar (uiwire.mjs): Cancel on an output box stops the running turn,
// Copy writes the clipboard here and says how it went (the overlay window is never the focused one, so the page's
// own clipboard call is refused there), and opacity and the thought-process box are settings that are saved and sent
// again when the overlay loads. Run: npm test
import assert from 'node:assert/strict';
import { cleanOpacity, createUiWire, uiPrefs, OPACITY_MIN } from '../uiwire.mjs';

// ---- opacity: one number between OPACITY_MIN and 1, whatever was stored or sent ----
assert.equal(cleanOpacity(undefined), 1, 'never set: solid');
assert.equal(cleanOpacity(0.6), 0.6);
assert.equal(cleanOpacity(60), 0.6, 'a percentage is taken as one');
assert.equal(cleanOpacity(0.01), OPACITY_MIN, 'never so faint it can no longer be found');
assert.equal(cleanOpacity(0), 1, 'zero is "not set", never an invisible Jarvis');
assert.equal(cleanOpacity('nonsense'), 1);
assert.equal(cleanOpacity(500), 1, 'out of range: solid');
assert.deepEqual(uiPrefs({}), { kind: 'ui_prefs', opacity: 1, showThoughts: false, showActivity: true }, 'defaults: solid, thoughts hidden, activity shown');
assert.deepEqual(uiPrefs({ opacity: 0.5, showThoughts: true, showActivity: false }), { kind: 'ui_prefs', opacity: 0.5, showThoughts: true, showActivity: false });

function wire({ copy = async () => true } = {}) {
  const config = {}, sent = [], log = [];
  let saves = 0, stops = 0, refreshes = 0;
  const w = createUiWire({
    config, save: () => { saves++; }, ui: (m) => sent.push(m), refresh: () => { refreshes++; }, copy,
    stop: (via) => { stops++; log.push(['stop', via]); }, log: (ev, d) => log.push([ev, d]),
  });
  return { w, config, sent, log, get saves() { return saves; }, get stops() { return stops; }, get refreshes() { return refreshes; } };
}

// ---- the overlay loaded: it is told both settings, so they survive a restart ----
{
  const t = wire();
  t.config.opacity = 0.7; t.config.showThoughts = true;
  t.w.hello();
  assert.deepEqual(t.sent, [{ kind: 'ui_prefs', opacity: 0.7, showThoughts: true, showActivity: true }]);
}

// ---- Cancel on an output box: the running turn is stopped through the one Stop path ----
{
  const t = wire();
  assert.equal(await t.w.handle({ type: 'cancel_turn' }), true, 'handled');
  assert.equal(t.stops, 1, 'Stop ran once');
  assert.deepEqual(t.log[0], ['stop', 'button']);
}

// ---- Copy: written here, and the overlay hears whether it really got there ----
{
  const got = [];
  const t = wire({ copy: async (text) => { got.push(text); return true; } });
  assert.equal(await t.w.handle({ type: 'copy_artifact', id: 'c7', text: 'const a = 1;' }), true);
  assert.deepEqual(got, ['const a = 1;'], 'the artifact itself, as sent');
  assert.deepEqual(t.sent, [{ kind: 'copied', id: 'c7', ok: true }]);
  assert.deepEqual(t.log.at(-1), ['ui_copy', { ok: true, chars: 12 }], 'logged by size, never by content');
}
{
  const t = wire({ copy: async () => false });
  await t.w.handle({ type: 'copy_artifact', id: 'c8', text: 'x' });
  assert.deepEqual(t.sent, [{ kind: 'copied', id: 'c8', ok: false }], 'a copy that failed says so');
}
{
  const t = wire({ copy: async () => { throw new Error('no clipboard'); } });
  await t.w.handle({ type: 'copy_artifact', id: 'c9', text: 'x' });
  assert.deepEqual(t.sent, [{ kind: 'copied', id: 'c9', ok: false }], 'a copy that threw says so too');
}
{
  let called = 0;
  const t = wire({ copy: async () => { called++; return true; } });
  await t.w.handle({ type: 'copy_artifact', id: 'c10', text: '' });
  assert.equal(called, 0, 'nothing to copy: the clipboard is left alone');
  assert.deepEqual(t.sent, [{ kind: 'copied', id: 'c10', ok: false }]);
}

// ---- the thought-process box and opacity: saved, sent to the overlay, and the panel is refreshed ----
{
  const t = wire();
  assert.equal(await t.w.handle({ type: 'set_thoughts', on: true }), true);
  assert.equal(t.config.showThoughts, true);
  assert.equal(t.saves, 1, 'saved');
  assert.equal(t.refreshes, 1, 'the panel shows the new state');
  assert.deepEqual(t.sent.at(-1), { kind: 'ui_prefs', opacity: 1, showThoughts: true, showActivity: true });
  await t.w.handle({ type: 'set_thoughts', on: 'yes' });
  assert.equal(t.config.showThoughts, false, 'only a real true turns it on');
  await t.w.handle({ type: 'set_opacity', value: 45 });
  assert.equal(t.config.opacity, 0.45);
  assert.deepEqual(t.sent.at(-1), { kind: 'ui_prefs', opacity: 0.45, showThoughts: false, showActivity: true });
  await t.w.handle({ type: 'set_activity', on: false });
  assert.equal(t.config.showActivity, false);
  assert.deepEqual(t.sent.at(-1), { kind: 'ui_prefs', opacity: 0.45, showThoughts: false, showActivity: false });
  await t.w.handle({ type: 'set_activity', on: true });
  assert.equal(t.config.showActivity, true);
  assert.equal(t.saves, 5);
}

// ---- the overlay's trace of what it did by itself: logged as causes and numbers, never as text ----
{
  const t = wire();
  assert.equal(await t.w.handle({ type: 'ui_trace', ev: 'capsule_fold', data: { folded: true, by: 'pill' } }), true);
  assert.deepEqual(t.log.at(-1), ['ui_trace', { ev: 'capsule_fold', folded: true, by: 'pill' }]);
  await t.w.handle({ type: 'ui_trace', ev: 'boxes_moved', data: { from: 12, to: 251.26, top: 239 } });
  assert.deepEqual(t.log.at(-1), ['ui_trace', { ev: 'boxes_moved', from: 12, to: 251.3, top: 239 }]);
  // A page can't push text or structures into the log through it.
  await t.w.handle({ type: 'ui_trace', ev: 'box_add', data: { id: 'a1', note: 'x'.repeat(500), nested: { secret: 1 }, list: [1, 2], ev: 'spoofed', 'bad key!': 1 } });
  const [, d] = t.log.at(-1);
  assert.equal(d.ev, 'box_add', 'the event name is the message\'s own');
  assert.equal(d.id, 'a1');
  assert.equal(d.note.length, 24, 'a long string is cut short');
  assert.ok(!('nested' in d) && !('list' in d), 'no structures');
  assert.equal(d.badkey, 1, 'keys are plain letters');
  const n = t.log.length;
  await t.w.handle({ type: 'ui_trace', ev: '', data: {} });
  assert.equal(t.log.length, n, 'no name: nothing logged');
  assert.deepEqual(t.sent, [], 'a trace sends nothing back');
}

// ---- anything else is someone else's message ----
{
  const t = wire();
  assert.equal(await t.w.handle({ type: 'agent_stop', id: 'a1' }), false);
  assert.equal(await t.w.handle(null), false);
  assert.deepEqual(t.sent, []);
}

console.log('uiwire tests: passed');

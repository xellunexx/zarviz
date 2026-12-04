// The real sidekick.mjs, spawned with a temp HOME and data dir: the overlay's settings (the thought-process box and
// opacity) are told to it when it loads, saved when it changes them, and still there after a restart; Cancel from an
// output box is taken without a turn running. Before this, the overlay sent set_thoughts and cancel_turn and the
// sidecar dropped both, so the toggle reset on every launch and Cancel did nothing.
// The clipboard is never touched here (Copy is covered with a stand-in in uiwire.test.mjs). Run: npm test
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SIDEKICK = fileURLToPath(new URL('../sidekick.mjs', import.meta.url));
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-uiwire-')));
const data = path.join(home, 'data');
const settings = path.join(data, 'Jarvis', 'Data', 'settings.json');

function start() {
  const env = { ...process.env, HOME: home, USERPROFILE: home, JARVIS_DATA_DIR: data, JARVIS_DEVIN: path.join(home, 'no-devin.cmd') };
  for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$/.test(k)) delete env[k];
  const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '', buf = '';
  const out = [];
  child.stderr.on('data', (d) => { err += d; });
  child.stdout.on('data', (d) => {
    buf += d;
    for (let k; (k = buf.indexOf('\n')) >= 0; buf = buf.slice(k + 1)) { try { out.push(JSON.parse(buf.slice(0, k))); } catch { /* not a message */ } }
  });
  return {
    err: () => err, out,
    send: (m) => child.stdin.write(JSON.stringify(m) + '\n'),
    prefs: () => out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ui_prefs').map((o) => o.msg),
    alive: () => child.exitCode == null,
    async stop() { child.stdin.end(); child.kill(); await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r))); },
  };
}
const settle = (ms) => new Promise((r) => setTimeout(r, ms));
const config = () => { try { return JSON.parse(fs.readFileSync(settings, 'utf8')); } catch { return {}; } };
async function until(pred, what, s) {
  for (let i = 0; i < 400; i++) { if (pred()) return; await settle(50); }
  assert.fail(`timed out waiting for ${what}\nstderr:\n${s.err().slice(-1500)}`);
}

try {
  // 1. A first launch: the overlay loads and is told both settings (solid, thoughts hidden).
  {
    const s = start();
    s.send({ type: 'ui_ready' });
    await until(() => s.prefs().length >= 1, 'the settings on load', s);
    assert.deepEqual(s.prefs()[0], { kind: 'ui_prefs', opacity: 1, showThoughts: false, showActivity: true });

    // The thought-process toggle in the overlay: told back at once, and saved.
    s.send({ type: 'set_thoughts', on: true });
    await until(() => s.prefs().some((p) => p.showThoughts === true), 'thoughts switched on', s);
    s.send({ type: 'set_opacity', value: 60 });
    await until(() => s.prefs().at(-1).opacity === 0.6, 'opacity set', s);
    await until(() => config().showThoughts === true && config().opacity === 0.6, 'both saved to settings.json', s);

    // Cancel with nothing running: taken, and nothing breaks.
    s.send({ type: 'cancel_turn' });
    await settle(400);
    assert.ok(s.alive(), `still running after Cancel\n${s.err().slice(-800)}`);
    await s.stop();
  }

  // 2. A restart: the overlay hears the saved settings again (before, the toggle was off on every launch).
  {
    const s = start();
    s.send({ type: 'ui_ready' });
    await until(() => s.prefs().length >= 1, 'the settings after a restart', s);
    assert.deepEqual(s.prefs()[0], { kind: 'ui_prefs', opacity: 0.6, showThoughts: true, showActivity: true }, 'both survive a restart');

    // The panel's toggle (General page) flips the same setting through the same path.
    s.send({ type: 'menu', id: 'thoughts' });
    await until(() => s.prefs().at(-1).showThoughts === false, 'the panel toggle', s);
    await until(() => config().showThoughts === false, 'saved', s);
    await s.stop();
  }
  console.log('uiwire sidecar tests: passed');
} finally {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}

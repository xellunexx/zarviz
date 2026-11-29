// Devin picked as the brain survives a restart: the real sidekick.mjs spawned with a temp HOME and data dir, another
// provider signed in (a fake Anthropic key in the temp key store) and the fake Devin CLI (JARVIS_DEVIN). Before the
// fix, startup checked the saved model before Devin's check had run, found the Devin model not runnable, and saved
// the other provider's model over it. Also: Devin's models are named "· via Devin" (", free" when free) in the
// state the Model page gets. No network, no real keys. Run: npm test
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SIDEKICK = fileURLToPath(new URL('../sidekick.mjs', import.meta.url));
const FAKE_DEVIN = fileURLToPath(new URL('./fakedevin.mjs', import.meta.url));
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-devinstart-')));
const data = path.join(home, 'data');
const settings = path.join(data, 'Jarvis', 'Data', 'settings.json');

function start(extra = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, JARVIS_DATA_DIR: data, ...extra };
  for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$/.test(k)) delete env[k];
  if (!extra.JARVIS_DEVIN) delete env.JARVIS_DEVIN;
  const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const out = [], waiters = [];
  let buf = '', err = '';
  child.stderr.on('data', (d) => { err += d; });
  child.stdout.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let m; try { m = JSON.parse(line); } catch { continue; }
      out.push(m);
      for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.res(m); }
    }
  });
  return {
    out, send: (m) => child.stdin.write(`${JSON.stringify(m)}\n`),
    next(pred, what, from = out.length, ms = 20000) {
      const seen = out.slice(from).find(pred);
      if (seen) return Promise.resolve(seen);
      return new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error(`timed out waiting for ${what}\nstderr:\n${err.slice(-2000)}`)), ms);
        waiters.push({ pred, res: (m) => { clearTimeout(t); res(m); } });
      });
    },
    async stop() { child.stdin.end(); child.kill(); await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r))); },
  };
}
const isState = (m) => m.type === 'onboard' && m.msg?.kind === 'state';
const config = () => JSON.parse(fs.readFileSync(settings, 'utf8'));
// settings.json is saved a moment after a change (debounced): {} until it exists.
const current = () => { try { return config(); } catch { return {}; } };
const settle = (ms) => new Promise((r) => setTimeout(r, ms));
async function hello(s) { const from = s.out.length; s.send({ type: 'ob_hello' }); return (await s.next(isState, 'ob_hello state', from)).msg; }
// Startup is through once the sidecar logs "start" (right after it checks the saved model): its messages are answered
// before that, so a reply alone doesn't say startup ran. Counts the start lines in its logs.
const LOGS = path.join(data, 'Jarvis', 'Data', 'logs');
const starts = () => (fs.existsSync(LOGS) ? fs.readdirSync(LOGS).filter((f) => f.endsWith('.log')).reduce((n, f) => n + (fs.readFileSync(path.join(LOGS, f), 'utf8').match(/Z start \{/g) ?? []).length, 0) : 0);
async function startedUp(before) {
  for (let i = 0; i < 400; i++) { if (starts() > before) return; await settle(50); }
  assert.fail('the sidecar never logged its start');
}

try {
  // 1. Another provider signed in: a fake Anthropic key, saved the way the setup guide saves one.
  {
    const s = start();
    await hello(s);
    const from = s.out.length;
    s.send({ type: 'ob_apikey', provider: 'anthropic', key: 'sk-devinstart-FAKE-0123456789abcdef' });
    const done = await s.next((m) => m.type === 'onboard' && m.msg?.kind === 'login', 'key saved', from);
    assert.equal(done.msg.phase, 'done', done.msg.error ?? '');
    for (let i = 0; i < 100 && current().provider !== 'anthropic'; i++) await settle(50);
    assert.equal(config().provider, 'anthropic', 'the signed-in provider is the brain for now');
    await s.stop();
  }

  // 2. Devin picked (as the Model page saves a pick), then a restart with Devin on this computer.
  fs.writeFileSync(settings, JSON.stringify({ ...config(), provider: 'devin', model: 'devin/swe-2-1-medium', lastModels: { devin: 'devin/swe-2-1-medium' } }));
  {
    const before = starts();
    const s = start({ JARVIS_DEVIN: FAKE_DEVIN, FAKE_DEVIN_LOG: path.join(home, 'devin.log') });
    await startedUp(before);
    await settle(300); // a save at startup lands
    const st = await hello(s);
    const c = config();
    assert.equal(c.provider, 'devin', `the Devin pick survives the restart (startup saved ${c.provider}:${c.model})`);
    assert.equal(c.model, 'devin/swe-2-1', 'a pick saved as the id of one level is moved to its model (which runs at its Effort level)');
    assert.equal(c.lastModels.devin, 'devin/swe-2-1');
    assert.deepEqual(st.connected, { provider: 'Devin', model: 'SWE-2.1 · via Devin, free' }, 'connected to Devin, named as going through Devin');
    // The Model page's state: Devin's models carry "· via Devin", so a GPT through Devin can't pass for OpenAI's.
    const from = s.out.length;
    s.send({ type: 'panel_open' });
    const panel = await s.next((m) => m.type === 'panel' && m.msg?.kind === 'state', 'panel state', from);
    const dv = panel.msg.state.providers.find((p) => p.id === 'devin');
    assert.ok(dv?.on, 'Devin is signed in on the Model page');
    assert.equal(dv.method, 'devin', 'its row has no sign-in or key: Devin signs in on its own');
    assert.deepEqual(dv.models.map((m) => m.name), ['Adaptive · via Devin', 'SWE-2.1 · via Devin, free', 'Claude Opus 5.5 High · via Devin']);
    // Its effort levels (Devin's own, lowest first) reach the Model page's Effort setting; a model without levels has none.
    assert.deepEqual(dv.models.map((m) => m.levels), [[], ['medium', 'high'], []]);
    await s.stop();
  }

  // 3. Devin gone (signed out) at the next start: the provider that is signed in stands in for this run, and the Devin
  //    pick stays saved for when it's back (mainmodel.mjs). It used to be saved over the pick.
  {
    const before = starts();
    const s = start({ JARVIS_DEVIN: FAKE_DEVIN, FAKE_DEVIN_SIGNED_OUT: '1' });
    await startedUp(before);
    const changes = () => fs.readdirSync(LOGS).filter((f) => f.endsWith('.log')).flatMap((f) => fs.readFileSync(path.join(LOGS, f), 'utf8').split('\n')).filter((l) => l.includes(' model_change ')).map((l) => JSON.parse(l.slice(l.indexOf('{'))));
    for (let i = 0; i < 100 && !changes().some((c) => c.why === 'stand-in'); i++) await settle(50);
    const c = changes().find((x) => x.why === 'stand-in');
    assert.match(c?.to ?? '', /^anthropic:/, 'Devin signed out: the chat runs on the provider that is signed in');
    assert.equal(c.kept, 'devin:devin/swe-2-1', 'standing in for the Devin pick');
    await settle(1500);
    assert.equal(config().provider, 'devin', 'and the Devin pick stays saved for when it is back');
    assert.equal(config().lastModels.devin, 'devin/swe-2-1');
    await s.stop();
  }
} finally {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
console.log('devin startup tests: passed');

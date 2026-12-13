// The Model page's Anthropic accounts on API keys: the real panel/index.html + panel.js run in a linkedom DOM inside
// node:vm, in its browser preview (sample data). An organization key (one not scoped to a workspace) must name the
// workspace it bills on every request, so when the sidecar sends org on the Anthropic entry, its key form takes a
// Workspace ID too and saves both as panel_orgkey, the status under its name says which workspace, whether it's in use
// or paused, and how the last check went, and a backup account gets its own row (its key and workspace, and an armed
// Remove). With a key saved, the key may stay empty to change only the workspace; anywhere else an empty key is still
// refused. A sidecar without org keeps the old form (panel_key), other providers keep theirs, and Microsoft's region
// field still works as before. No browser, no app, fake keys only. Run: node test/anthropic-org-panel.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';

const ROOT = new URL('../../../panel/', import.meta.url);
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const ECHO = 150; // the preview answers a save as the sidecar would, 120 ms later

const html = fs.readFileSync(new URL('index.html', ROOT), 'utf8').replace(/<script[\s\S]*?<\/script>/g, '');
const w = parseHTML(html);
const noop = new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => 0 : k === 'then' ? undefined : noop), apply: () => noop, construct: () => noop });
const sent = [];
const capture = (...a) => { const s = a.map(String).join(' '); const m = s.match(/^\[preview\] would send (.*)$/); if (m) sent.push(JSON.parse(m[1])); };
const page = {
  matchMedia: () => ({ matches: true, addEventListener() {} }), innerWidth: 800, innerHeight: 600, devicePixelRatio: 1, Jarvis: noop,
  requestAnimationFrame: () => 0, cancelAnimationFrame() {}, performance, Date, Math, JSON, Promise, Map, Set, setTimeout, clearTimeout, setInterval, clearInterval, URLSearchParams,
  location: { search: '?tab=model' }, navigator: { platform: 'MacIntel', userAgent: 'Macintosh' },
  console: { log: capture, info() {}, warn() {}, error() {}, debug() {} },
  fetch: () => Promise.resolve({ json: () => ({ updates: [] }) }), CSS: { escape: (s) => String(s).replace(/["\\]/g, '\\$&') },
  getComputedStyle: () => ({ rowGap: '0', getPropertyValue: () => '' }),
  document: w.document,
};
for (const k of ['Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'Node', 'HTMLElement']) if (k in w.window) page[k] = w.window[k];
page.window = page; page.self = page;
page.addEventListener = () => {}; page.removeEventListener = () => {};
w.window.HTMLCanvasElement.prototype.getContext = () => noop;
w.window.HTMLElement.prototype.focus = function () {};
w.window.HTMLElement.prototype.getClientRects = () => [];
w.window.HTMLElement.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, width: 10, height: 10, right: 10, bottom: 10 });
w.window.HTMLElement.prototype.animate = () => ({ finished: Promise.resolve(), cancel() {} });
vm.runInContext(fs.readFileSync(new URL('panel.js', ROOT), 'utf8'), vm.createContext(page));
// What the preview sends the page (its sample state, as it changes, and its notes) is watched on the way in.
const real = page.__panel;
let sample = null;
const notes = [];
page.__panel = (m) => { if (m.kind === 'state') sample = m.state; if (m.kind === 'note') notes.push(m.text); return real(m); };
await tick(20);

const $ = (q) => w.document.querySelector(q);
const click = (q) => { const n = typeof q === 'string' ? $(q) : q; assert.ok(n, `${q} is on the page`); n.dispatchEvent(new page.Event('click')); };
const rowOf = (k) => $(`[data-k="${k}"]`)?.closest('li');
// Something that must not be on the page. Asserted as a yes/no: a failing assert.equal(element, null) has Node print the
// element, and printing a linkedom node ran away with 49 GB of memory instead of failing.
const none = (q, msg) => assert.ok(!$(q), msg);
const smalls = (li) => [...li.querySelectorAll('small')];
const anth = (st) => st.providers.find((p) => p.id === 'anthropic');
assert.ok(sample, 'the preview sent its sample state');
const base = structuredClone(sample);
// A state like the sidecar's: the preview's first one with changes, sent straight to the page.
const put = async (change = () => {}) => { const st = structuredClone(base); change(st); real({ kind: 'state', state: st }); await tick(5); };
// A key form: open it, type into it, press Save; what the panel sent (null: nothing).
async function fill(id, { key = '', extra = null } = {}) {
  click(`[data-k="addkey:${id}"]`); await tick(5);
  $(`#key-${id}`).value = key;
  if (extra != null) $(`#key-${id}-extra`).value = extra;
  const n = sent.length;
  click(`[data-k="save:${id}"]`); await tick(5);
  return sent.length > n ? sent.at(-1) : null;
}
// A refused save leaves the form open: Cancel closes it again.
const cancel = async (id) => { assert.equal($(`[data-k="addkey:${id}"]`).textContent, 'Cancel', `${id}'s form is still open`); click(`[data-k="addkey:${id}"]`); await tick(5); };

click('[data-k="tab-accounts"]'); await tick(5);
assert.ok($('[data-k="addkey:anthropic"]'), 'the Accounts tab of the Model page is open, with the Anthropic row');

// The preview's sample: the Anthropic key is in use on its workspace and works; no backup yet.
{
  const prim = rowOf('addkey:anthropic');
  assert.match(prim.textContent, /In use · Workspace wrkspc_01Example/, 'the workspace in use shows under the Anthropic name');
  assert.ok(smalls(prim).some((n) => n.textContent === 'Works.' && !n.classList.contains('late')), 'with its last check, not in red');
  assert.ok(smalls(prim).length >= 2 && smalls(prim).every((n) => n.title === n.textContent), 'each status line shows in full on hover: a narrow panel cuts it with an ellipsis');
  const back = rowOf('addkey:anthropic-backup');
  assert.ok(back, 'the backup account has a row');
  assert.ok(back !== prim, 'its own row, under the Anthropic one');
  assert.equal(back.querySelector('.acct-name').textContent, 'Anthropic backup');
  assert.equal($('[data-k="addkey:anthropic-backup"]').textContent, 'Add backup key');
  none('[data-k="anthropic-backup-remove"]', 'nothing to remove yet');
  assert.doesNotMatch(back.textContent, /In use/);
}

// The Anthropic row's key form: the key and the workspace (prefilled with the saved one), sent together.
{
  click('[data-k="addkey:anthropic"]'); await tick(5);
  const ws = $('#key-anthropic-extra');
  assert.ok(ws, 'the key form has a Workspace ID field');
  assert.equal(ws.getAttribute('aria-label'), 'Anthropic workspace ID');
  assert.equal(ws.placeholder, 'Workspace ID (wrkspc_…), for an organization key');
  assert.equal(ws.value, 'wrkspc_01Example', 'it starts with the saved workspace');
  click('[data-k="addkey:anthropic"]'); await tick(5); // closed again
  const m = await fill('anthropic', { key: 'sk-ant-FAKE-primary-1', extra: 'wrkspc_01PrimaryWs' });
  assert.deepEqual(m, { type: 'panel_orgkey', slot: 'primary', key: 'sk-ant-FAKE-primary-1', workspaceId: 'wrkspc_01PrimaryWs' });
  assert.ok(!w.document.body.innerHTML.includes('FAKE'), 'the key is not left in the page');
  await tick(ECHO);
  assert.equal(anth(sample).org.workspaceId, 'wrkspc_01PrimaryWs', 'the preview keeps it, as the sidecar would');
  assert.equal(notes.at(-1), 'Saved the Anthropic account.', 'and says so');
  assert.match(rowOf('addkey:anthropic').textContent, /Workspace wrkspc_01PrimaryWs/, 'the row shows the new workspace');
}

// A key saved already: only the workspace changes, sent with an empty key (the sidecar keeps the saved one).
{
  await put((st) => { anth(st).keySaved = true; });
  assert.deepEqual(await fill('anthropic', { extra: 'wrkspc_01ChangedWs' }), { type: 'panel_orgkey', slot: 'primary', key: '', workspaceId: 'wrkspc_01ChangedWs' });
  await tick(ECHO);
  // Clearing the workspace (a key scoped to one workspace needs none) is a change too.
  await put((st) => { anth(st).keySaved = true; });
  assert.deepEqual(await fill('anthropic', { extra: '' }), { type: 'panel_orgkey', slot: 'primary', key: '', workspaceId: '' });
  await tick(ECHO);
  // Nothing typed and the workspace as it was: nothing to save.
  await put((st) => { anth(st).keySaved = true; });
  assert.equal(await fill('anthropic'), null, 'no key and no change: nothing is sent');
  await cancel('anthropic');
  // No key saved: the key is needed, whatever the workspace.
  await put((st) => { anth(st).keySaved = false; });
  assert.equal(await fill('anthropic', { extra: 'wrkspc_01OtherWs' }), null, 'an empty key is refused while no key is saved');
  await cancel('anthropic');
}

// The backup row: its own form (slot backup), a workspace-only change once its key is saved, and an armed Remove.
{
  await put();
  click('[data-k="addkey:anthropic-backup"]'); await tick(5);
  const bws = $('#key-anthropic-backup-extra');
  assert.ok(bws, 'the backup form has its workspace field');
  assert.equal(bws.getAttribute('aria-label'), 'Anthropic backup workspace ID');
  assert.equal(bws.placeholder, 'Backup workspace ID (wrkspc_…)');
  assert.equal(bws.value, '', 'no backup workspace saved yet');
  click('[data-k="addkey:anthropic-backup"]'); await tick(5);
  assert.equal(await fill('anthropic-backup', { extra: 'wrkspc_01BackupWs' }), null, 'no backup key saved: an empty key is refused');
  await cancel('anthropic-backup');
  assert.deepEqual(await fill('anthropic-backup', { key: 'sk-ant-FAKE-backup-1', extra: 'wrkspc_01BackupWs' }),
    { type: 'panel_orgkey', slot: 'backup', key: 'sk-ant-FAKE-backup-1', workspaceId: 'wrkspc_01BackupWs' });
  await tick(ECHO);
  assert.equal(notes.at(-1), 'Saved the backup Anthropic account.');
  assert.equal($('[data-k="addkey:anthropic-backup"]').textContent, 'Change backup key', 'its key is saved now');
  assert.match(rowOf('addkey:anthropic-backup').textContent, /Workspace wrkspc_01BackupWs/);
  assert.deepEqual(await fill('anthropic-backup', { extra: 'wrkspc_01BackupWs2' }), { type: 'panel_orgkey', slot: 'backup', key: '', workspaceId: 'wrkspc_01BackupWs2' });
  await tick(ECHO);

  // Remove asks first, in place; the second press sends the menu action and dissolves only the backup row.
  const rm = $('[data-k="anthropic-backup-remove"]');
  assert.ok(rm, 'a saved backup key can be removed');
  assert.match(rm.textContent, /Remove/);
  const n = sent.length;
  click(rm); await tick(5);
  assert.equal(sent.length, n, 'the first press only asks');
  assert.equal($('[data-k="anthropic-backup-remove"]').getAttribute('aria-pressed'), 'true', 'Confirm');
  click('[data-k="anthropic-backup-remove"]'); await tick(5);
  assert.deepEqual(sent.at(-1), { type: 'menu', id: 'anthropic_backup_remove' });
  assert.ok(rowOf('anthropic-backup-remove').classList.contains('gone'), 'the backup row steps out');
  const prim = rowOf('addkey:anthropic');
  assert.ok(prim && !prim.classList.contains('gone') && !prim.classList.contains('leaving'), 'the Anthropic row stays');
  await tick(ECHO);
  assert.equal($('[data-k="addkey:anthropic-backup"]').textContent, 'Add backup key', 'the preview removed it; the row is back, empty');
  assert.ok(!rowOf('addkey:anthropic-backup').classList.contains('gone'));
}

// The status lines: a failed check in red, the workspace's source, which account is in use, and a pause.
{
  await put((st) => { anth(st).org.check = { ok: false, text: 'X' }; });
  const x = smalls(rowOf('addkey:anthropic')).find((s) => s.textContent === 'X');
  assert.ok(x, "the last check's words show under the Anthropic name");
  assert.ok(x.classList.contains('late'), 'in red when it failed');

  const backup = { keySaved: true, workspaceId: 'wrkspc_01BackupWs', source: 'panel', check: { ok: false, text: 'Y' } };
  await put((st) => Object.assign(anth(st).org, { source: 'env', active: 'backup', cooled: { primary: Date.now() + 3600e3, backup: null }, backup }));
  let prim = rowOf('addkey:anthropic').textContent, back = rowOf('addkey:anthropic-backup');
  assert.match(prim, /Workspace wrkspc_01Example \(from \.env\)/, 'a workspace the .env sets says so');
  assert.match(prim, /Paused until \S/, 'a paused account says until when'); // the time is in the system's format
  assert.doesNotMatch(prim, /In use/);
  assert.match(back.textContent, /In use · Workspace wrkspc_01BackupWs/, 'the backup is the one in use');
  assert.doesNotMatch(back.textContent, /from \.env|Paused/);
  assert.ok(smalls(back).find((s) => s.textContent === 'Y').classList.contains('late'), "the backup's failed check is red too");

  await put((st) => Object.assign(anth(st).org, { active: 'primary', cooled: { primary: Date.now() - 1000, backup: Date.now() + 60e3 }, backup }));
  prim = rowOf('addkey:anthropic').textContent; back = rowOf('addkey:anthropic-backup').textContent;
  assert.match(prim, /In use/);
  assert.doesNotMatch(prim, /Paused/, 'a pause that is over is not shown');
  assert.match(back, /Paused until \S/);
  assert.doesNotMatch(back, /In use/);
  assert.doesNotMatch(back, /from \.env/);

  // Signed in (no key in use): neither row says In use.
  await put((st) => { anth(st).org.active = 'signin'; });
  assert.doesNotMatch(rowOf('addkey:anthropic').textContent + rowOf('addkey:anthropic-backup').textContent, /In use/);
}

// Other providers keep their own form and message, even if an entry other than Anthropic's carried org.
{
  await put((st) => { st.providers.find((p) => p.id === 'gemini').org = structuredClone(anth(base).org); });
  click('[data-k="addkey:gemini"]'); await tick(5);
  none('#key-gemini-extra', 'no workspace field for Gemini');
  click('[data-k="addkey:gemini"]'); await tick(5);
  assert.deepEqual(await fill('gemini', { key: 'FAKE-gemini-key-1' }), { type: 'panel_key', provider: 'gemini', key: 'FAKE-gemini-key-1' });
  assert.equal(await fill('xai'), null, 'an empty key on a provider without a saved key is refused');
  await cancel('xai');
  assert.equal(await fill('gemini'), null, 'and on one with a saved key too, when there is nothing else to change');
  await cancel('gemini');
}

// A sidecar that sends no org: the Anthropic row is as before (one field, panel_key) and there is no backup row.
{
  await put((st) => { delete anth(st).org; });
  none('[data-k="addkey:anthropic-backup"]', 'no backup row');
  assert.ok(!rowOf('addkey:anthropic').querySelector('small'), 'no status lines');
  click('[data-k="addkey:anthropic"]'); await tick(5);
  none('#key-anthropic-extra', 'no workspace field');
  click('[data-k="addkey:anthropic"]'); await tick(5);
  assert.deepEqual(await fill('anthropic', { key: 'sk-ant-FAKE-old-1' }), { type: 'panel_key', provider: 'anthropic', key: 'sk-ant-FAKE-old-1' });
}

// Microsoft's region field is unchanged: required, and it starts empty.
{
  await put((st) => { st.tts = 'microsoft'; st.microsoftKey = false; });
  click('#nav-speaking'); await tick(5);
  click('[data-k="addkey:microsoft"]'); await tick(5);
  const region = $('#key-microsoft-extra');
  assert.ok(region, 'the Microsoft form has its region field');
  assert.equal(region.value, '', 'with nothing in it');
  assert.equal(region.placeholder, 'Region, e.g. westeurope');
  click('[data-k="addkey:microsoft"]'); await tick(5);
  assert.equal(await fill('microsoft', { key: 'FAKE-ms-key-1' }), null, 'the region is still required');
  $('#key-microsoft-extra').value = 'westeurope';
  click('[data-k="save:microsoft"]'); await tick(5);
  assert.deepEqual(sent.at(-1), { type: 'panel_microsoftkey', key: 'FAKE-ms-key-1', region: 'westeurope' });
  assert.equal(await fill('microsoft', { extra: 'westeurope' }), null, 'and an empty key is refused');
  await cancel('microsoft');
}

assert.ok(!w.document.body.innerHTML.includes('FAKE'), 'no key is left anywhere on the page');
assert.ok(!JSON.stringify(notes).includes('FAKE'), "the preview's notes never repeat a key");
console.log('anthropic-org-panel tests passed');
process.exit(0); // the page's own timers (the Home page's clock) would keep it running

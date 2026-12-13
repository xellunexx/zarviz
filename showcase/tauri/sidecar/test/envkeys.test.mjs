// API keys from ~/Jarvis/.env (envkeys.mjs): put back into the key store whenever they're missing or different, so a
// key cleared from the shared sign-in file (GG Coder deletes one a provider rejects) comes back. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AUTH_PROVIDERS } from '@kenkaiiii/gg-core';
import { applyEnvKeys, envName, envNamesWithValue, envTemplate, envValues, keySlots, parseEnv } from '../envkeys.mjs';
import { BACKUP_KEY_SLOT, BACKUP_STORAGE_KEY, WORKSPACE_ENV, envWorkspaces } from '../anthropicorg.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-envkeys-test-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));

// Names come from the providers' own storage keys: nothing to add for a new provider.
assert.equal(envName('anthropic'), 'ANTHROPIC_API_KEY');
assert.equal(envName('kimi-code'), 'KIMI_CODE_API_KEY');
assert.equal(envName('gemini-api'), 'GEMINI_API_KEY', 'not GEMINI_API_API_KEY');
const slots = keySlots(AUTH_PROVIDERS), names = slots.map((s) => s.name);
for (const n of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'KIMI_CODE_API_KEY', 'MOONSHOT_API_KEY']) assert.ok(names.includes(n), n);
assert.equal(new Set(names).size, names.length, 'one slot per name');
assert.equal(slots.find((s) => s.name === 'OPENAI_API_KEY').key, 'openai', 'the OpenAI API key, never the ChatGPT plan sign-in');

// The file's syntax.
const env = parseEnv('# comment\r\n\r\nexport ANTHROPIC_API_KEY="sk-ant-a b"\r\nOPENAI_API_KEY=sk-proj-1 # mine\r\nGEMINI_API_KEY=\'g-2\'\r\n  # OPENROUTER_API_KEY=off\r\nbad line\r\nEMPTY_API_KEY=\r\n');
assert.deepEqual([...env], [['ANTHROPIC_API_KEY', 'sk-ant-a b'], ['OPENAI_API_KEY', 'sk-proj-1'], ['GEMINI_API_KEY', 'g-2'], ['EMPTY_API_KEY', '']]);

// A fake key store with gg-core's two calls; counts writes.
function store(init = {}) {
  const data = { ...init }, writes = [];
  return { data, writes, getCredentials: async (k) => data[k], setCredentials: async (k, c) => { writes.push(k); data[k] = c; } };
}
const file = path.join(TMP, '.env');

// No file yet: a template with every name, commented out, readable only by them; nothing applied.
let auth = store();
assert.deepEqual(await applyEnvKeys({ file, auth, providers: AUTH_PROVIDERS }), { applied: [], unknown: [], created: true });
const tpl = fs.readFileSync(file, 'utf8');
assert.equal(tpl, envTemplate(slots));
assert.match(tpl, /^# ANTHROPIC_API_KEY=$/m);
assert.deepEqual([...parseEnv(tpl)], [], 'the template sets nothing');
assert.deepEqual(auth.writes, []);

// Keys filled in: stored the way the Model page stores a pasted key; an unknown *_API_KEY is reported by name.
fs.writeFileSync(file, 'ANTHROPIC_API_KEY=sk-ant-FAKE-1\nOPENAI_API_KEY=sk-proj-FAKE-2\nNOPE_API_KEY=x\nOTHER=y\n');
const r = await applyEnvKeys({ file, auth, providers: AUTH_PROVIDERS });
assert.deepEqual(r, { applied: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'], unknown: ['NOPE_API_KEY'], created: false });
assert.equal(auth.data.anthropic.accessToken, 'sk-ant-FAKE-1');
assert.equal(auth.data.openai.refreshToken, '');
assert.ok(auth.data.openai.expiresAt > Date.now() + 50 * 365 * 864e5, 'a key never expires');
assert.ok(!JSON.stringify(r).includes('FAKE'), 'the result (what gets logged) has names only');

// Unchanged: nothing written (the shared file isn't rewritten on every check).
auth.writes.length = 0;
assert.deepEqual((await applyEnvKeys({ file, auth, providers: AUTH_PROVIDERS })).applied, []);
assert.deepEqual(auth.writes, []);

// Something deleted a key from the store (GG Coder after a 401): it comes back. One changed in the .env: the .env wins.
delete auth.data.anthropic;
auth.data.openai = { accessToken: 'sk-proj-OLD' };
assert.deepEqual((await applyEnvKeys({ file, auth, providers: AUTH_PROVIDERS })).applied, ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']);
assert.equal(auth.data.openai.accessToken, 'sk-proj-FAKE-2');

// A kind of key with its own address keeps it (Kimi Code), like a key pasted on the Model page.
const kimi = slots.find((s) => s.name === 'KIMI_CODE_API_KEY');
fs.writeFileSync(file, 'KIMI_CODE_API_KEY=kc-1\n');
auth = store();
await applyEnvKeys({ file, auth, providers: AUTH_PROVIDERS });
assert.deepEqual(auth.data['kimi-code'], { accessToken: 'kc-1', refreshToken: '', expiresAt: auth.data['kimi-code'].expiresAt, ...(kimi.baseUrl ? { baseUrl: kimi.baseUrl } : {}) });

assert.deepEqual(envNamesWithValue(file), ['KIMI_CODE_API_KEY']);
assert.deepEqual(envNamesWithValue(path.join(TMP, 'none.env')), []);

// The backup Anthropic account's key isn't a provider's: it comes in as an extra slot, goes to its own storage key,
// and isn't reported as unknown. Same rules as a provider's key: unchanged, nothing written; changed, the .env wins.
const extraSlots = [BACKUP_KEY_SLOT], workspaceNames = [WORKSPACE_ENV.primary, WORKSPACE_ENV.backup];
fs.writeFileSync(file, 'ANTHROPIC_API_KEY=sk-ant-FAKE-1\nANTHROPIC_BACKUP_API_KEY=sk-ant-FAKE-backup\nANTHROPIC_WORKSPACE_ID=wrkspc_FAKEprimary01\n');
auth = store();
const rb = await applyEnvKeys({ file, auth, providers: AUTH_PROVIDERS, extraSlots });
assert.deepEqual(rb, { applied: ['ANTHROPIC_API_KEY', 'ANTHROPIC_BACKUP_API_KEY'], unknown: [], created: false });
assert.equal(auth.data[BACKUP_STORAGE_KEY].accessToken, 'sk-ant-FAKE-backup');
assert.equal(auth.data[BACKUP_STORAGE_KEY].refreshToken, '');
assert.ok(!('baseUrl' in auth.data[BACKUP_STORAGE_KEY]), 'the backup slot has no address of its own');
assert.equal(auth.data.anthropic.accessToken, 'sk-ant-FAKE-1', 'the primary key is untouched by the backup');
assert.ok(!JSON.stringify(rb).includes('FAKE'), 'names only, the backup key included');
auth.writes.length = 0;
assert.deepEqual((await applyEnvKeys({ file, auth, providers: AUTH_PROVIDERS, extraSlots })).applied, []);
assert.deepEqual(auth.writes, [], 'an unchanged backup key is not rewritten');
auth.data[BACKUP_STORAGE_KEY] = { accessToken: 'sk-ant-OLD' };
assert.deepEqual((await applyEnvKeys({ file, auth, providers: AUTH_PROVIDERS, extraSlots })).applied, ['ANTHROPIC_BACKUP_API_KEY']);
assert.equal(auth.data[BACKUP_STORAGE_KEY].accessToken, 'sk-ant-FAKE-backup', 'the .env wins for the backup too');

// Without the extra slot (a caller that doesn't know the backup): reported as unknown, never stored, as before.
auth = store();
const ru = await applyEnvKeys({ file, auth, providers: AUTH_PROVIDERS });
assert.deepEqual(ru, { applied: ['ANTHROPIC_API_KEY'], unknown: ['ANTHROPIC_BACKUP_API_KEY'], created: false });
assert.equal(auth.data[BACKUP_STORAGE_KEY], undefined);
assert.ok(!JSON.stringify(ru).includes('FAKE'));

// An extra slot that names a provider's own key doesn't take it over: the provider's storage key keeps the name.
auth = store();
await applyEnvKeys({ file, auth, providers: AUTH_PROVIDERS, extraSlots: [{ name: 'ANTHROPIC_API_KEY', provider: 'anthropic', key: 'elsewhere' }, null, { name: 'NO_KEY_API_KEY' }] });
assert.equal(auth.data.anthropic.accessToken, 'sk-ant-FAKE-1');
assert.equal(auth.data.elsewhere, undefined);

// The template: with no extras exactly what it always was; with them, the backup key's line, then the workspace IDs'
// lines, still commented out (the template sets nothing), and a header line saying the file can hold them.
assert.equal(envTemplate(slots, []), envTemplate(slots), 'existing callers get the same bytes');
assert.doesNotMatch(envTemplate(slots), /workspace/i);
const file2 = path.join(TMP, 'extras.env');
auth = store();
assert.deepEqual(await applyEnvKeys({ file: file2, auth, providers: AUTH_PROVIDERS, extraSlots, extraNames: workspaceNames }), { applied: [], unknown: [], created: true });
const tpl2 = fs.readFileSync(file2, 'utf8');
assert.equal(tpl2, envTemplate([...slots, BACKUP_KEY_SLOT], workspaceNames));
assert.match(tpl2, /^# ANTHROPIC_BACKUP_API_KEY=$/m);
assert.match(tpl2, /^# ANTHROPIC_WORKSPACE_ID=$/m);
assert.match(tpl2, /^# ANTHROPIC_BACKUP_WORKSPACE_ID=$/m);
assert.match(tpl2.split('\n\n')[0], /workspace IDs/, 'the header says the file can hold the workspace IDs');
assert.ok(tpl2.indexOf('# ANTHROPIC_BACKUP_API_KEY=') < tpl2.indexOf('# ANTHROPIC_WORKSPACE_ID='), 'settings after the keys');
assert.deepEqual([...parseEnv(tpl2)], [], 'the template with extras sets nothing either');
assert.deepEqual(auth.writes, []);

// envValues: only the names asked for, only those with a value; a key in the same file isn't returned unless asked.
fs.writeFileSync(file2, 'ANTHROPIC_API_KEY=sk-ant-FAKE-1\nANTHROPIC_WORKSPACE_ID=wrkspc_abcdef12\nANTHROPIC_BACKUP_WORKSPACE_ID=\nOTHER=y\n');
const vals = envValues(file2, workspaceNames);
assert.deepEqual([...vals], [['ANTHROPIC_WORKSPACE_ID', 'wrkspc_abcdef12']]);
assert.ok(!JSON.stringify([...vals]).includes('FAKE'), 'no key comes back when only settings are asked for');
assert.deepEqual(envWorkspaces(vals), { workspaces: { primary: 'wrkspc_abcdef12' }, invalid: [] }, 'what anthropicorg.mjs reads it with');
assert.deepEqual([...envValues(file2, [])], []);
assert.deepEqual([...envValues(path.join(TMP, 'none.env'), workspaceNames)], [], 'no file: nothing');
assert.deepEqual([...envValues(TMP, workspaceNames)], [], "a path that can't be read as a file: nothing");

// Jarvis's own tools can't read the file: .env is a secret to safety.mjs.
const { checkRead } = await import('../safety.mjs');
assert.notEqual(checkRead(path.join(os.homedir(), 'Jarvis', '.env')).level, 'safe', 'reading ~/Jarvis/.env is not allowed');

console.log('env keys tests passed');

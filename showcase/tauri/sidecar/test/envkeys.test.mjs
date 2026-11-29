// API keys from ~/Jarvis/.env (envkeys.mjs): put back into the key store whenever they're missing or different, so a
// key cleared from the shared sign-in file (GG Coder deletes one a provider rejects) comes back. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AUTH_PROVIDERS } from '@kenkaiiii/gg-core';
import { applyEnvKeys, envName, envNamesWithValue, envTemplate, keySlots, parseEnv } from '../envkeys.mjs';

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

// Jarvis's own tools can't read the file: .env is a secret to safety.mjs.
const { checkRead } = await import('../safety.mjs');
assert.notEqual(checkRead(path.join(os.homedir(), 'Jarvis', '.env')).level, 'safe', 'reading ~/Jarvis/.env is not allowed');

console.log('env keys tests passed');

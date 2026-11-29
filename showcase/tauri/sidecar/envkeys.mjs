// API keys from a .env file (~/Jarvis/.env): one place to keep them, outside any repository, that survives anything
// clearing the sign-in file. ~/.gg/auth.json is shared with GG Coder, which deletes a key a provider rejects with a
// 401, so a key saved once on the Model page could be gone after the next run of either app. At launch and whenever
// sign-ins are checked, a key in the .env that's missing from the store, or different, is written back; the .env wins.
// The names come from the providers themselves (<storage key>_API_KEY: ANTHROPIC_API_KEY, OPENAI_API_KEY,
// KIMI_CODE_API_KEY...), so a new provider needs no change here. Values are never logged, and Jarvis's own tools can't
// read the file (safety.mjs keeps .env files as secrets).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

// A storage key that already ends in "api" (gemini-api) doesn't say it twice: GEMINI_API_KEY.
export const envName = (storageKey) => `${String(storageKey).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/_API$/, '')}_API_KEY`;

/** Where each API key can go: [{ name, provider, key, baseUrl? }], one per kind of key a provider takes. */
export function keySlots(providers) {
  return providers.filter((p) => p.methods?.includes('apikey')).flatMap((p) => {
    const kinds = p.apiKeyVariants?.length ? p.apiKeyVariants : [{ key: p.value }];
    return kinds.map((v) => ({ name: envName(v.key), provider: p.value, key: v.key, ...((v.baseUrl ?? p.apiKeyBaseUrl) ? { baseUrl: v.baseUrl ?? p.apiKeyBaseUrl } : {}) }));
  });
}

/** NAME=value lines: `export ` allowed, # comments, blank lines, values in quotes or not (an unquoted value ends at " #"). */
export function parseEnv(text) {
  const out = new Map();
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(raw);
    if (!m) continue;
    let v = m[2];
    const q = /^(["'])(.*)\1$/.exec(v);
    v = q ? q[2] : v.replace(/\s+#.*$/, '');
    out.set(m[1], v.trim());
  }
  return out;
}

export function envTemplate(slots) {
  return [
    '# Jarvis API keys. Put a key after its = and remove the # in front of the line.',
    '# Jarvis reads this file when it starts and whenever it checks its sign-ins, and puts back any key that went',
    '# missing. A key here wins over one saved on the Model page. Keep this file to yourself: never commit or share it.',
    '',
    ...slots.map((s) => `# ${s.name}=`),
    '',
  ].join('\n');
}

/** Applies the .env to the key store: { applied: [names], unknown: [names], created } (names only, never values).
 *  auth: gg-core's AuthStorage (getCredentials, setCredentials). With no file there, a template is written. */
export async function applyEnvKeys({ file, auth, providers, template = true }) {
  const slots = keySlots(providers);
  if (!existsSync(file)) {
    if (template) { try { writeFileSync(file, envTemplate(slots), { flag: 'wx', mode: 0o600 }); return { applied: [], unknown: [], created: true }; } catch {} }
    return { applied: [], unknown: [], created: false };
  }
  const vars = parseEnv(readFileSync(file, 'utf8')), byName = new Map(slots.map((s) => [s.name, s]));
  const applied = [], unknown = [];
  for (const [name, value] of vars) {
    const slot = byName.get(name);
    if (!slot) { if (/_API_KEY$/.test(name)) unknown.push(name); continue; }
    if (!value) continue;
    const cur = await auth.getCredentials(slot.key);
    if (cur?.accessToken === value) continue;
    await auth.setCredentials(slot.key, { accessToken: value, refreshToken: '', expiresAt: Date.now() + 100 * 365 * 864e5, ...(slot.baseUrl ? { baseUrl: slot.baseUrl } : {}) });
    applied.push(name);
  }
  return { applied, unknown, created: false };
}

/** The .env's names that hold a value, for telling them where else a key lives (a key removed on the Model page but
 *  kept in the .env comes back). */
export function envNamesWithValue(file) {
  try { return [...parseEnv(readFileSync(file, 'utf8'))].filter(([, v]) => v).map(([k]) => k); } catch { return []; }
}

import fs from 'node:fs';
import path from 'node:path';
import { environmentSecrets, redactText as ggRedactText, REDACTION_MARKER } from '@kenkaiiii/gg-ai';
import { estTokens } from '../../ctxlayers.mjs';

export { estTokens };
export const FIXED_SYSTEM_SHARE = 0.35;
export const MESSAGE_OVERHEAD_TOKENS = 4;

export function parseArgs(argv = process.argv.slice(2)) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const k = a.slice(2);
    if (!argv[i + 1] || argv[i + 1].startsWith('--')) out[k] = true; else out[k] = argv[++i];
  }
  return out;
}
export const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
export const writeJson = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 }); };
export const appendJsonl = (file, row) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 }); };
export const readJsonl = (file) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
export function writeJsonl(file, rows) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), { mode: 0o600 }); }

const secrets = environmentSecrets(process.env);
const EXTRA_SECRET = /\b(?:sk-[A-Za-z0-9_-]{8,}|(?:password|passcode|passphrase|api key|secret key|access token)\s*[:=]\s*\S+)/gi;
export function redactText(value) {
  let out = ggRedactText(String(value ?? ''), { secrets });
  out = out.replace(EXTRA_SECRET, REDACTION_MARKER ?? '[redacted]');
  return out;
}
export function redactDeep(value) {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)]));
  return value;
}

export function contentParts(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content : [];
}
export function textOfContent(content) {
  return contentParts(content).map((p) => {
    if (p?.type === 'text') return p.text ?? '';
    if (p?.type === 'image') return '[image]';
    if (p?.type === 'tool_use') return `tool_use ${p.name ?? ''} ${JSON.stringify(p.input ?? {})}`;
    if (p?.type === 'tool_result') return textOfContent(p.content);
    return p?.text ? String(p.text) : '';
  }).filter(Boolean).join('\n');
}
export function splitLiveText(text) {
  const s = String(text ?? '');
  const m = s.match(/<live-state>([\s\S]*?)<\/live-state>\s*/i);
  if (!m) return { live: '', rest: s };
  return { live: m[1], rest: s.replace(m[0], '') };
}
export function walkFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(p)); else if (ent.isFile()) out.push(p);
  }
  return out;
}

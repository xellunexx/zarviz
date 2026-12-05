// Read-only harvest of Jarvis session state and Claude Code transcripts into a replay folder.
// It never reads settings.json, secrets.json, credential files, or any signin file outside config/projects/**/*.jsonl.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, readJsonl, redactDeep, redactText, textOfContent, walkFiles, writeJsonl } from './lib.mjs';

const args = parseArgs();
const data = args.data;
const out = args.out;
const days = Number(args.days ?? 14);
if (!data || !out) throw new Error('harvest.mjs needs --data <Jarvis Data> --out <replay dir>');
if (!fs.existsSync(data)) throw new Error(`Data folder not found: ${data}`);
const stripExtendedPrefix = (p) => {
  const lower = p.toLowerCase();
  if (lower.startsWith('\\\\?\\unc\\')) return `\\\\${p.slice(8)}`;
  if (lower.startsWith('\\\\?\\')) return p.slice(4);
  return p;
};
const localUncToDrive = (p) => {
  if (process.platform !== 'win32') return p;
  const localUnc = /^\\\\(localhost|127\.0\.0\.1)\\([A-Za-z])\$(?:\\(.*))?$/i.exec(p);
  return localUnc ? `${localUnc[2].toUpperCase()}:\\${localUnc[3] ?? ''}` : p;
};
const cleanPath = (p) => {
  let clean = localUncToDrive(stripExtendedPrefix(path.resolve(p)));
  const root = path.parse(clean).root;
  while (clean.length > root.length && /[\\/]$/.test(clean)) clean = clean.slice(0, -1);
  return clean;
};
const realOutPath = (p) => {
  const missing = [];
  let base = cleanPath(p);
  while (!fs.existsSync(base)) {
    missing.unshift(path.basename(base));
    const parent = path.dirname(base);
    if (parent === base) break;
    base = parent;
  }
  const realBase = fs.existsSync(base) ? fs.realpathSync(base) : base;
  return cleanPath(path.join(realBase, ...missing));
};
const dataPath = fs.realpathSync(cleanPath(data)), outPath = realOutPath(out);
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
if (samePath(outPath, dataPath) || samePath(outPath.slice(0, dataPath.length + 1), `${dataPath}${path.sep}`)) throw new Error('harvest.mjs refuses --out inside --data');
fs.mkdirSync(out, { recursive: true });

const readJsonSafe = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const copyJson = (name) => {
  const file = path.join(data, name);
  if (!fs.existsSync(file)) return false;
  fs.mkdirSync(path.join(out, 'store'), { recursive: true });
  fs.writeFileSync(path.join(out, 'store', name), `${JSON.stringify(redactDeep(readJsonSafe(file)), null, 2)}\n`, { mode: 0o600 });
  return true;
};
for (const name of ['memory.json', 'knowledge-index.json', 'jobs.json', 'inflight.json']) copyJson(name);
if (fs.existsSync(path.join(data, 'usage.jsonl'))) {
  const rows = [];
  for (const line of fs.readFileSync(path.join(data, 'usage.jsonl'), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.stringify(redactDeep(JSON.parse(line)))); } catch { rows.push(redactText(line)); }
  }
  fs.writeFileSync(path.join(out, 'store', 'usage.jsonl'), rows.join('\n') + '\n', { mode: 0o600 });
}
const ledgerDir = path.join(data, 'ledger');
if (fs.existsSync(ledgerDir)) {
  for (const file of walkFiles(ledgerDir)) {
    if (!/journal-\d{4}-\d{2}\.jsonl$|snapshot\.json$/.test(path.basename(file))) continue;
    const rel = path.join('ledger', path.basename(file));
    const target = path.join(out, 'store', rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, redactText(fs.readFileSync(file, 'utf8')), { mode: 0o600 });
  }
}
const skillsDir = path.join(path.dirname(data), 'Skills');
if (fs.existsSync(skillsDir)) {
  for (const file of walkFiles(skillsDir)) {
    const rel = path.relative(skillsDir, file);
    const target = path.join(out, 'store', 'Skills', rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (fs.statSync(file).size < 1024 * 1024) fs.writeFileSync(target, redactText(fs.readFileSync(file, 'utf8')), { mode: 0o600 });
  }
}

// Sessions: one output row per user turn. Image bytes were already removed by Jarvis before disk writes.
const provenanceText = (content) => typeof content === 'string'
  ? content
  : Array.isArray(content) ? content.filter((p) => p?.type === 'text').map((p) => p.text ?? '').join('\n') : '';
const provenanceKey = (content) => createHash('sha256').update(provenanceText(content)).digest('hex').slice(0, 24);
const cutoff = Date.now() - days * 24 * 3600 * 1000;
const sessionsDir = path.join(data, 'sessions');
const turns = [];
if (fs.existsSync(sessionsDir)) {
  for (const name of fs.readdirSync(sessionsDir).filter((n) => /^\d{8}-\d{6}-[a-z0-9]{6}\.json$/.test(n)).sort()) {
    const file = path.join(sessionsDir, name), stat = fs.statSync(file);
    if (stat.mtimeMs < cutoff) continue;
    const s = readJsonSafe(file);
    if (!s?.messages) continue;
    const foldedFile = path.join(sessionsDir, `${s.id}.folded.jsonl`);
    const folded = fs.existsSync(foldedFile) ? readJsonl(foldedFile).length : 0;
    let idx = 0;
    for (const m of s.messages) {
      if (m?.role !== 'user') continue;
      const stamped = textOfContent(m.content);
      const said = redactText(stamped.replace(/^\[[^\]\n]+\]\s*/, ''));
      turns.push({
        session: s.id,
        idx: idx++,
        at: s.lastActiveAt ?? s.startedAt ?? stat.mtimeMs,
        byVoice: s.provenance?.[provenanceKey(m.content)]?.byVoice ?? null,
        said,
        window: null,
        openCommitments: (readJsonSafe(path.join(data, 'memory.json'))?.commitments ?? []).filter((c) => c.status === 'open').map((c) => c.id),
        liveLanes: [],
        foldedBefore: folded,
        callUsage: [],
      });
    }
  }
}
writeJsonl(path.join(out, 'turns.jsonl'), turns);

// Claude Code transcript normalisation. Only the projects subtree is opened, never credentials or sign-in state.
const projects = path.join(data, 'signin', 'claude-code', 'config', 'projects');
const events = [];
const assistantByKey = new Map();
const usageTotal = (u = {}) => (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
const normalizeContent = (content) => {
  const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
  const texts = [];
  let hasImage = false, toolResult = false, toolNames = [], toolUseIds = [];
  const visit = (p) => {
    if (!p || typeof p !== 'object') return;
    if (p.type === 'text') texts.push(p.text ?? '');
    else if (p.type === 'image') { hasImage = true; texts.push('[image]'); }
    else if (p.type === 'tool_use') { toolNames.push(p.name ?? 'unknown'); if (p.id) toolUseIds.push(p.id); texts.push(`tool_use ${p.name ?? ''} ${JSON.stringify(p.input ?? {})}`); }
    else if (p.type === 'tool_result') { toolResult = true; if (p.tool_use_id) toolUseIds.push(p.tool_use_id); if (typeof p.content === 'string') texts.push(p.content); else (Array.isArray(p.content) ? p.content : []).forEach(visit); }
    else if (p.text) texts.push(String(p.text));
  };
  parts.forEach(visit);
  return { text: redactText(texts.join('\n')), hasImage, toolResult, toolNames, toolUseIds };
};
if (fs.existsSync(projects)) {
  for (const file of walkFiles(projects).filter((f) => f.endsWith('.jsonl'))) {
    for (const [lineNo, line] of fs.readFileSync(file, 'utf8').split('\n').entries()) {
      if (!line.trim()) continue;
      let row; try { row = JSON.parse(line); } catch { continue; }
      if (!['user', 'assistant'].includes(row.type)) continue;
      const norm = normalizeContent(row.message?.content);
      const u = row.message?.usage;
      const ev = {
        transcript: path.relative(projects, file),
        line: lineNo + 1,
        sessionId: row.sessionId ?? null,
        uuid: row.uuid ?? null,
        at: row.timestamp ?? null,
        role: row.type,
        kind: norm.toolResult ? 'tool_result' : row.type === 'assistant' ? 'reply' : 'user',
        text: norm.text,
        hasImage: norm.hasImage,
        toolNames: norm.toolNames,
        toolUseIds: norm.toolUseIds,
        requestId: row.requestId ?? row.requestRef ?? null,
        messageId: row.message?.id ?? null,
        usage: u ? { input: u.input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, total: usageTotal(u), output: u.output_tokens ?? 0 } : null,
      };
      if (ev.role === 'assistant') {
        const key = `${ev.sessionId}:${ev.requestId ?? ''}:${ev.messageId ?? ev.uuid ?? assistantByKey.size}`;
        assistantByKey.set(key, ev); // streamed frames repeat cumulative usage; the last one wins
      } else events.push(ev);
    }
  }
}
events.push(...assistantByKey.values());
events.sort((a, b) => String(a.at).localeCompare(String(b.at)) || String(a.transcript).localeCompare(String(b.transcript)) || a.line - b.line);
writeJsonl(path.join(out, 'claude-events.jsonl'), events);
console.log(`harvest ok turns=${turns.length} claudeEvents=${events.length} out=${out}`);

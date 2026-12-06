// Jarvis codemap generator (CM1): a commit-keyed, line-anchored map of this repository.
// No dependencies beyond Node and Jarvis's own audit scrubber; the parser is a line scan plus a small brace tokenizer.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { scrubAuditText } from './selfedit.mjs';

export const CODEMAP_VERSION = 1;
export const GENERATOR = 'codemap.mjs@1';
export const INDEX_BUDGET = 4096;
export const CARD_BUDGET = 8192;
// Expanded from 400 KiB to 512 KiB after S04-S12 added canonical context-layer modules (workingset, reconcile, rolling, ctxtrigger, migrate-unify, handoff).
export const JSON_BUDGET = 512 * 1024;
export const defaultOutDir = () => process.env.JARVIS_CODEMAP_DIR || path.join(os.homedir(), 'agentops', 'maps', 'jarvis', 'codemap');

const SCAN_EXTS = new Set(['.mjs', '.js', '.rs', '.swift']);
const BIG_FILES = new Set(['showcase/tauri/sidecar/sidekick.mjs', 'showcase/tauri/sidecar/tools.mjs', 'showcase/panel/panel.js', 'showcase/tauri/src-tauri/src/main.rs']);
const FALLBACK_IGNORES = [
  'node_modules/', 'target/', 'dist/', 'build/', 'out/', 'release/', 'coverage/', '.turbo/', '.next/', '.cache/', '.pytest_cache/', '__pycache__/',
  '.venv/', 'venv/', '.env', '.env.*', '*.log', 'logs/', '*.db', '*.sqlite', '*.sqlite3', '*.png', '*.jpg', '*.jpeg', '*.gif', '*.webp', '*.ico',
  '*.pdf', '*.docx', '*.xlsx', '*.zip', '*.tar', '*.gz', '*.exe', '*.dll', '*.dylib', '*.so', '*.bin', '*.key', '*.pem', 'credentials*.json', '.git/', '.devin/', '.claude/', '.agents/',
  'showcase/tauri/sidecar/node_modules/', 'showcase/tauri/sidecar/dist/', 'showcase/tauri/dist/', 'showcase/tauri/src-tauri/target/', 'showcase/tauri/src-tauri/gen/',
  'showcase/tauri/src-tauri/hands-win/target/', 'showcase/tauri/src-tauri/voice-win/target/', 'release/', 'slides/', 'Start Jarvis.cmd', 'start-jarvis.ps1', 'SLICE2-REPORT.txt',
];

const posix = (p) => String(p).replace(/\\/g, '/');
const relPosix = (repo, file) => posix(path.relative(repo, file));
const sha12 = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 12);
const bytes = (s) => Buffer.byteLength(s, 'utf8');
const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const baseName = (rel) => rel.split('/').pop();

function runGit(repo, args) {
  return execFileSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    maxBuffer: 32 << 20,
  }).trim();
}

/** Parses the markdown ignore tables and their ready-made rg lines into path patterns. */
export function parseIgnoreList(text) {
  const out = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const row = /^\|\s*`([^`]+)`\s*\|/.exec(line);
    if (row) { out.push(row[1]); continue; }
    for (const m of line.matchAll(/--glob\s+'!([^']+)'/g)) out.push(m[1]);
  }
  return [...new Set(out)];
}

function globRe(pattern) {
  const nul = '\0';
  const esc = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, nul).replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').split(nul).join('.*');
  return new RegExp(`^${esc}$`);
}

export function matchesIgnore(rel, pattern) {
  const p = posix(rel).replace(/^\.\//, '');
  let pat = posix(pattern).replace(/^\.\//, '').replace(/\/+$|\/\*\*$/g, (m) => (m.includes('*') ? '/**' : '/'));
  if (!pat) return false;
  if (pat.endsWith('/**')) {
    const pre = pat.slice(0, -3).replace(/\/$/, '');
    return p === pre || p.startsWith(`${pre}/`) || p.includes(`/${pre}/`);
  }
  if (pat.endsWith('/')) {
    const pre = pat.slice(0, -1);
    return p === pre || p.startsWith(`${pre}/`) || p.includes(`/${pre}/`);
  }
  if (!pat.includes('/')) {
    const parts = p.split('/');
    const re = globRe(pat);
    return parts.some((part) => re.test(part));
  }
  return globRe(pat).test(p);
}

export function makeIgnoreMatcher(extraTexts = []) {
  const parsed = extraTexts.flatMap((t) => parseIgnoreList(t));
  const patterns = [...new Set([...FALLBACK_IGNORES, ...parsed])];
  return (rel) => patterns.some((pat) => matchesIgnore(rel, pat));
}

function readIgnoreFiles() {
  const files = [
    path.join(os.homedir(), 'agentops', 'maps', 'SHARED-IGNORE.md'),
    path.join(os.homedir(), 'agentops', 'maps', 'jarvis', 'IGNORE.md'),
  ];
  const texts = [];
  for (const f of files) {
    try { texts.push(fs.readFileSync(f, 'utf8')); } catch { /* generic repos still get the built-in list */ }
  }
  return texts;
}

/** The only repository file list the generator reads: git ls-files minus parsed ignores and huge vendored files. */
export function listRepoFiles(repo, { ignoreTexts = readIgnoreFiles() } = {}) {
  const ignored = makeIgnoreMatcher(ignoreTexts);
  const all = runGit(repo, ['ls-files']).split(/\r?\n/).filter(Boolean).map(posix);
  const out = [];
  const skipped = [];
  for (const rel of all) {
    if (ignored(rel) || /(^|\/)three-kit\.js$/.test(rel)) { skipped.push(rel); continue; }
    const full = path.join(repo, ...rel.split('/'));
    let st;
    try { st = fs.statSync(full); } catch { skipped.push(rel); continue; }
    if (!st.isFile()) { skipped.push(rel); continue; }
    const vendored = /(^|\/)(vendor|third_party|third-party)(\/|$)/i.test(rel) || /\.min\.[^.]+$/i.test(rel);
    if (vendored && st.size > 300 * 1024) { skipped.push(rel); continue; }
    out.push({ rel, full, size: st.size, ext: path.posix.extname(rel) });
  }
  return { files: out, skipped, all };
}

export function areaOf(rel) {
  if (rel.includes('/test/') || /(^|\/)test\/|^test\//.test(rel)) return 'tests';
  if (rel.includes('src-tauri/src/')) return 'shell';
  if (rel.includes('hands-win/') || rel.includes('voice-win/') || rel.includes('src-tauri/hands/')) return 'voice';
  if (rel.startsWith('showcase/panel/') || rel.startsWith('showcase/jarvis/') || rel.startsWith('showcase/onboarding/') || rel.startsWith('showcase/holo/')) return 'ui';
  const b = baseName(rel);
  if (['safety.mjs', 'selfedit.mjs', 'agentpolicy.mjs', 'ccguard.mjs'].includes(b) || rel.endsWith('.githooks/commit-msg')) return 'safety';
  if (['sidekick.mjs'].includes(b)) return 'core';
  if (['tools.mjs', 'codetools.mjs', 'mcp.mjs', 'projects.mjs'].includes(b)) return 'tools';
  if (['store.mjs', 'reviewqueue.mjs', 'knowledge.mjs', 'memsink.mjs', 'sync.mjs'].includes(b)) return 'memory';
  if (['agents.mjs', 'agentrun.mjs', 'agentmonitor.mjs', 'agentstream.mjs', 'lanes.mjs', 'ledger.mjs', 'agentops.mjs', 'brief.mjs', 'sidelane.mjs'].includes(b)) return 'lanes';
  if (['providers.mjs', 'route.mjs', 'mainmodel.mjs', 'local.mjs', 'brain.mjs', 'livebrain.mjs', 'livecall.mjs', 'claudecode.mjs', 'codex.mjs', 'devin.mjs', 'gemini.mjs'].includes(b)) return 'models';
  if (['speaker.mjs', 'speech.mjs', 'elevenlabs.mjs', 'fish.mjs', 'microsoft.mjs', 'voicemodel.mjs'].includes(b)) return 'voice';
  if (['pointing.mjs', 'draw.mjs', 'holo.mjs', 'focus.mjs', 'cardimage.mjs'].includes(b)) return 'screen';
  return 'infra';
}

function firstComment(text) {
  const lines = String(text).split(/\r?\n/).slice(0, 8);
  const parts = [];
  for (const raw of lines) {
    const t = raw.trim();
    if (!t) { if (parts.length) break; else continue; }
    if (t.startsWith('//')) parts.push(t.replace(/^\/\/\s?/, ''));
    else if (t.startsWith('/*') || t.startsWith('*')) parts.push(t.replace(/^\/\*+\s?|^\*+\s?|\*+\/$/g, ''));
    else if (!/^import\s|^use\s|^#/.test(t)) break;
  }
  return clip(parts.join(' '), 90);
}

function canonicalModule(rel) {
  if (rel === 'showcase/tauri/src-tauri/build.rs') return true;
  if (/^showcase\/tauri\/src-tauri\/(?:hands-win|voice-win)\/tests\/[^/]+\.rs$/.test(rel)) return true;
  if (/\.test\.mjs$/.test(rel) || rel.includes('/test/')) return false;
  if (/^showcase\/tauri\/sidecar\/[^/]+\.mjs$/.test(rel)) return true;
  if (rel === 'showcase/tauri/sidecar/beats/make.mjs') return true;
  if (/^showcase\/panel\/panel\.js$/.test(rel)) return true;
  if (/^showcase\/jarvis\/[^/]+\.js$/.test(rel) && !rel.endsWith('three-kit.js')) return true;
  if (/^showcase\/holo\/[^/]+\.(?:js|mjs)$/.test(rel) && !rel.endsWith('three-kit.js')) return true;
  if (/^showcase\/onboarding\/[^/]+\.js$/.test(rel)) return true;
  if (/^showcase\/tauri\/src-tauri\/src\/[^/]+\.rs$/.test(rel)) return true;
  if (/^showcase\/tauri\/src-tauri\/(?:hands-win|voice-win)\/src\/[^/]+\.rs$/.test(rel)) return true;
  if (/^showcase\/tauri\/src-tauri\/(?:hands|voice|shared)\/[^/]+\.swift$/.test(rel)) return true;
  return !rel.startsWith('showcase/') && SCAN_EXTS.has(path.posix.extname(rel));
}

function scanModuleFiles(entries) {
  const files = {};
  const contents = new Map();
  for (const ent of entries) {
    if (!SCAN_EXTS.has(ent.ext)) continue;
    const buf = fs.readFileSync(ent.full);
    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/);
    if (canonicalModule(ent.rel)) files[ent.rel] = { sha: sha12(buf), lines: lines.length, area: areaOf(ent.rel), head: firstComment(text), tests: [] };
    contents.set(ent.rel, { text, lines, entry: ent, canonical: canonicalModule(ent.rel) });
  }
  return { files, contents };
}

function emptyScan() {
  return {
    symbols: [], tools: [], stores: [], boundary: { tauriCommands: [], stdin: [], menu: [], panel: [], toUi: [], invokes: [] },
    config: {}, edges: [], safetyCore: [], commands: {}, internals: [], imports: new Map(), functions: [], storeConsts: [],
  };
}

// ---- AST-lite: enough structure for spans, without a parser dependency ----

function lineIndex(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return (at) => {
    let lo = 0, hi = starts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (starts[mid] <= at) lo = mid + 1; else hi = mid - 1;
    }
    return hi + 1;
  };
}

/** Matching brace, skipping quoted strings, template text, comments and regex literals. */
export function findMatchingBrace(text, openAt) {
  if (text[openAt] !== '{') return -1;
  let depth = 0, state = 'code', quote = '', esc = false, cls = false;
  const interpolations = [];
  const regexOpen = (before) => /(?:^|[=(:,!&|?;{}>])\s*(?:return\s+|throw\s+|case\s+|yield\s+)?$/.test(before.slice(-30));
  for (let i = openAt; i < text.length; i++) {
    const c = text[i], n = text[i + 1];
    if (state === 'line') { if (c === '\n') state = 'code'; continue; }
    if (state === 'block') { if (c === '*' && n === '/') { state = 'code'; i++; } continue; }
    if (state === 'string') {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === quote) state = 'code';
      continue;
    }
    if (state === 'regex') {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '[') cls = true;
      else if (c === ']') cls = false;
      else if (c === '/' && !cls) state = 'code';
      continue;
    }
    if (state === 'template') {
      if (esc) { esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === '`') { state = 'code'; continue; }
      if (c === '$' && n === '{') {
        depth++;
        interpolations.push(depth);
        state = 'code';
        i++;
      }
      continue;
    }
    if (c === '/' && n === '/') { state = 'line'; i++; continue; }
    if (c === '/' && n === '*') { state = 'block'; i++; continue; }
    if (c === "'" || c === '"') { state = 'string'; quote = c; esc = false; continue; }
    if (c === '`') { state = 'template'; esc = false; continue; }
    if (c === '/' && n !== '/' && n !== '*' && regexOpen(text.slice(Math.max(0, i - 30), i))) { state = 'regex'; esc = false; cls = false; continue; }
    if (c === '{') depth++;
    else if (c === '}') {
      if (interpolations.length && depth === interpolations[interpolations.length - 1]) {
        depth--;
        interpolations.pop();
        state = 'template';
        esc = false;
        continue;
      }
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function resolveModule(fromRel, spec) {
  if (!spec?.startsWith('.')) return null;
  let r = posix(path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec)));
  if (!/\.[a-z0-9]+$/i.test(r)) r += '.mjs';
  return r;
}

function parseImportClause(clause) {
  const out = new Map();
  const c = String(clause).trim();
  const named = /\{([\s\S]*)\}/.exec(c);
  if (named) {
    for (const part of named[1].split(',')) {
      const m = /^\s*([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/.exec(part);
      if (m) out.set(m[2] ?? m[1], m[1]);
    }
  }
  const ns = /\*\s+as\s+([\w$]+)/.exec(c);
  if (ns) out.set(ns[1], '*');
  const before = c.split('{')[0].replace(/\*\s+as\s+[\w$]+/, '').replace(/,$/, '').trim();
  if (before && !before.startsWith('{') && /^[\w$]+$/.test(before)) out.set(before, 'default');
  return out;
}

function scanImports(rel, text) {
  const out = new Map();
  for (const m of text.matchAll(/^import\s+([^;]*?)\s+from\s+['"]([^'"]+)['"]/gm)) {
    const target = resolveModule(rel, m[2]);
    if (!target) continue;
    for (const [local, imported] of parseImportClause(m[1])) out.set(local, { module: target, imported });
  }
  return out;
}

function scanDynamicImports(rel, text) {
  const out = [];
  for (const m of text.matchAll(/import\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    const target = resolveModule(rel, m[1]);
    if (target) out.push(target);
  }
  return out;
}

function scanParensEnd(text, openAt) {
  if (text[openAt] !== '(') return -1;
  let depth = 0, quote = '', esc = false, line = false, block = false;
  for (let i = openAt; i < text.length; i++) {
    const c = text[i], n = text[i + 1];
    if (line) { if (c === '\n') line = false; continue; }
    if (block) { if (c === '*' && n === '/') { block = false; i++; } continue; }
    if (quote) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === '/' && n === '/') { line = true; i++; continue; }
    if (c === '/' && n === '*') { block = true; i++; continue; }
    if (c === "'" || c === '"' || c === '`') { quote = c; continue; }
    if (c === '(') depth++;
    else if (c === ')') { depth--; if (!depth) return i; }
  }
  return -1;
}

function scanFunctions(rel, text, lines) {
  const atLine = lineIndex(text);
  const fns = [];
  const addBody = (m, name, exported, indent, params, arrow) => {
    const start = m.index + m[0].length;
    let end = start, body = text.slice(start, Math.min(text.length, start + 500));
    const first = /\S/.exec(text.slice(start, start + 80));
    const firstAt = first ? start + first.index : -1;
    if (firstAt >= 0 && text[firstAt] === '{') {
      const close = findMatchingBrace(text, firstAt);
      if (close > firstAt) { end = close + 1; body = text.slice(firstAt, end); }
    } else {
      const semi = text.indexOf(';', start);
      const nl = text.indexOf('\n', start);
      end = semi >= 0 && (nl < 0 || semi < nl + 300) ? semi + 1 : (nl < 0 ? text.length : nl);
      body = text.slice(start, end);
    }
    const bodyStart = firstAt >= 0 && text[firstAt] === '{' ? firstAt : start;
    fns.push({ file: rel, name, line: atLine(m.index + (m[1] ? 1 : 0)), endLine: atLine(end), indent, exported, params: clip(params ?? '', 80), body, bodyStart, bodyEnd: end, arrow });
  };
  for (const m of text.matchAll(/(^|\n)([ \t]*)(export\s+)?(async\s+)?function\s*([A-Za-z_$][\w$]*)\s*\(/g)) {
    const openAt = m.index + m[0].length - 1;
    const closeAt = scanParensEnd(text, openAt);
    if (closeAt < 0) continue;
    const params = text.slice(openAt + 1, closeAt);
    addBody({ index: m.index, 0: text.slice(m.index, closeAt + 1), 1: m[1] }, m[5], !!m[3], m[2].length, params, false);
  }
  for (const m of text.matchAll(/(^|\n)([ \t]*)(export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?/g)) {
    const pos = m.index + m[0].length;
    let params = '', endPos = pos;
    if (text[pos] === '(') {
      const closeAt = scanParensEnd(text, pos);
      if (closeAt < 0) continue;
      params = text.slice(pos + 1, closeAt);
      endPos = closeAt + 1;
    } else {
      const im = /^[A-Za-z_$][\w$]*/.exec(text.slice(pos));
      if (!im) continue;
      params = im[0];
      endPos = pos + im[0].length;
    }
    const arrowM = /^\s*=>/.exec(text.slice(endPos));
    if (!arrowM) continue;
    const arrowEnd = endPos + arrowM[0].length;
    addBody({ index: m.index, 0: text.slice(m.index, arrowEnd), 1: m[1] }, m[4], !!m[3], m[2].length, params, true);
  }
  for (const parent of fns) {
    const nested = [];
    for (const child of fns) {
      if (child !== parent && child.bodyStart > parent.bodyStart && child.bodyEnd <= parent.bodyEnd) nested.push(child);
    }
    nested.sort((a, b) => a.bodyStart - b.bodyStart || b.bodyEnd - a.bodyEnd);
    if (!nested.length) { parent.ownBody = parent.body; continue; }
    let own = '', cursor = parent.bodyStart, coveredEnd = 0;
    for (const child of nested) {
      if (child.bodyEnd <= coveredEnd) continue;
      const from = child.bodyStart - parent.bodyStart;
      const to = child.bodyEnd - parent.bodyStart;
      own += parent.body.slice(cursor - parent.bodyStart, from);
      own += parent.body.slice(from, to).replace(/[^\r\n]/g, ' ');
      cursor = child.bodyEnd;
      coveredEnd = child.bodyEnd;
    }
    own += parent.body.slice(cursor - parent.bodyStart);
    parent.ownBody = own;
  }
  return fns;
}

function scanJsExports(rel, lines) {
  const out = [];
  const push = (name, line, kind, sig, raw) => {
    if (name && !out.some((x) => x.name === name && x.line === line)) out.push({ id: `${baseName(rel)}#${name}`, file: rel, line, kind, name, sig: clip(sig ?? raw.trim(), 80) });
  };
  lines.forEach((raw, i) => {
    const line = i + 1;
    let m = /^export\s+(async\s+)?function\s*([A-Za-z_$][\w$]*)\s*(\([^)]*\))?/.exec(raw);
    if (m) return push(m[2], line, 'export-fn', `${m[2]}${m[3] ?? '()'}`, raw);
    m = /^export\s+(?:async\s+)?(const|let|class)\s+([A-Za-z_$][\w$]*)\s*(=?[^;,]*)/.exec(raw);
    if (m) return push(m[2], line, `export-${m[1]}`, `${m[2]}`, raw);
    m = /^export\s*\{([^}]+)\}/.exec(raw);
    if (m) {
      for (const part of m[1].split(',')) {
        const x = /^\s*([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/.exec(part);
        if (x) push(x[2] ?? x[1], line, 'export-list', x[2] ?? x[1], raw);
      }
    }
  });
  return out;
}

function scanRust(rel, lines) {
  const symbols = [], tauriCommands = [];
  let attr = 0;
  lines.forEach((raw, i) => {
    const line = i + 1;
    if (raw.includes('#[tauri::command]')) { attr = line; return; }
    const m = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]*)\s*\(/.exec(raw);
    if (m) {
      symbols.push({ file: rel, line, kind: 'rust-fn', name: m[1] });
      if (attr && line - attr < 8) { tauriCommands.push({ name: m[1], file: rel, line, attribute: attr }); attr = 0; }
    } else if (raw.trim() && attr && line - attr > 7) attr = 0;
  });
  return { symbols, tauriCommands };
}

function scanSwift(rel, lines) {
  const symbols = [];
  lines.forEach((raw, i) => {
    const m = /^\s*(?:public\s+|private\s+|internal\s+)?func\s+([A-Za-z_][\w]*)\s*\(/.exec(raw);
    if (m) symbols.push({ file: rel, line: i + 1, kind: 'swift-fn', name: m[1] });
  });
  return symbols;
}

const CALL_STOP = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'new', 'throw', 'typeof', 'String', 'Number', 'Boolean', 'Date', 'JSON', 'Object', 'Array', 'Promise', 'Map', 'Set', 'Error', 'TypeError', 'RegExp', 'Math', 'console', 'z.object', 'z.string', 'z.number', 'z.boolean', 'z.enum', 'z.array', 'fs.writeFile', 'fs.readFile']);
function extractCalls(text) {
  const out = [];
  for (const m of text.matchAll(/\b([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\s*\(/g)) {
    const name = m[1];
    if (!CALL_STOP.has(name) && !CALL_STOP.has(name.split('.')[0])) out.push(name);
  }
  return [...new Set(out)];
}

function storeSubGate(name, text, constName) {
  if (name.includes('/') || name.includes('.') || !constName) return null;
  const m = /([A-Za-z_$][\w$]*)\s*===\s*['"]([^'"]+)['"]\s*\?\s*['"]([^'"]+)['"]\s*:\s*['"]([^'"]+)['"]/.exec(text);
  if (!m) return null;
  const roots = [constName];
  for (const am of text.matchAll(new RegExp(`\\b([A-Za-z_$][\\w$]*)\\s*=\\s*${escapeRegExp(constName)}\\b`, 'g'))) roots.push(am[1]);
  const joined = roots.some((root) => new RegExp(`path\\.join\\(\\s*${escapeRegExp(root)}\\s*,\\s*[^)]*\\?\\s*['"]${escapeRegExp(m[3])}['"]\\s*:\\s*['"]${escapeRegExp(m[4])}['"]`).test(text));
  return joined ? { param: m[1], trueValue: m[2], trueTail: m[3], falseTail: m[4], trueName: `${name}/${m[3]}`, falseName: `${name}/${m[4]}` } : null;
}

function scanStoreConsts(rel, lines) {
  const out = [];
  const text = lines.join('\n');
  lines.forEach((raw, line) => {
    const join = /path\.join\(\s*(?:DATA_DIR|DIR|dataDir)\s*((?:\s*,\s*['"][^'"]+['"])+)/.exec(raw);
    if (!join) return;
    const parts = [...join[1].matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1]);
    if (!parts.length) return;
    const assign = /(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=/.exec(raw);
    const constName = /^\S/.test(raw) ? assign?.[1] ?? null : null;
    const name = parts.join('/');
    out.push({ file: rel, line: line + 1, constName, name, raw: raw.trim(), gate: storeSubGate(name, text, constName) });
  });
  return out;
}

function skipWsAndComments(text, i) {
  while (i < text.length) {
    const c = text[i], n = text[i + 1];
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') { i++; continue; }
    if (c === '/' && n === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && n === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end >= 0 ? end + 2 : text.length;
      continue;
    }
    break;
  }
  return i;
}

function scanExprEnd(text, start) {
  let depth = 0, state = 'code', quote = '', esc = false, cls = false;
  const interpolations = [];
  for (let i = start; i < text.length; i++) {
    const c = text[i], n = text[i + 1];
    if (state === 'line') { if (c === '\n') state = 'code'; continue; }
    if (state === 'block') { if (c === '*' && n === '/') { state = 'code'; i++; } continue; }
    if (state === 'string') {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === quote) state = 'code';
      continue;
    }
    if (state === 'regex') {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '[') cls = true;
      else if (c === ']') cls = false;
      else if (c === '/' && !cls) state = 'code';
      continue;
    }
    if (state === 'template') {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '`') state = 'code';
      else if (c === '$' && n === '{') {
        depth++;
        interpolations.push(depth);
        state = 'code';
        i++;
      }
      continue;
    }
    if (c === '/' && n === '/') { state = 'line'; i++; continue; }
    if (c === '/' && n === '*') { state = 'block'; i++; continue; }
    if (c === "'" || c === '"') { state = 'string'; quote = c; esc = false; continue; }
    if (c === '`') { state = 'template'; esc = false; continue; }
    if (c === '/' && n !== '/' && n !== '*' && regexOpen(text.slice(Math.max(0, i - 30), i))) { state = 'regex'; esc = false; cls = false; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === '}' && interpolations.length && depth === interpolations[interpolations.length - 1]) {
      depth--;
      interpolations.pop();
      state = 'template';
      esc = false;
    } else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0 && c === '}') return i;
      if (depth > 0) depth--;
    } else if (c === ',' && depth === 0) return i;
  }
  return text.length;
}

function extractToolExecuteBody(text, afterAt) {
  const pos = skipWsAndComments(text, afterAt);
  let p = pos;
  const asyncMatch = /^async\b/.exec(text.slice(p, p + 10));
  if (asyncMatch) {
    const afterAsync = skipWsAndComments(text, p + asyncMatch[0].length);
    if (text[afterAsync] === '(' || /^[A-Za-z_$]/.test(text[afterAsync] ?? '')) p = afterAsync;
  }
  const fnMatch = /^function\b/.exec(text.slice(p, p + 12));
  if (fnMatch) {
    p = skipWsAndComments(text, p + fnMatch[0].length);
    if (text[p] === '*') p = skipWsAndComments(text, p + 1);
    const idMatch = /^[A-Za-z_$][\w$]*/.exec(text.slice(p, p + 120));
    if (idMatch) p = skipWsAndComments(text, p + idMatch[0].length);
    if (text[p] === '(') {
      const closeParen = scanParensEnd(text, p);
      if (closeParen > p) p = skipWsAndComments(text, closeParen + 1);
    }
    if (text[p] === '{') {
      const close = findMatchingBrace(text, p);
      return close > p ? text.slice(p, close + 1) : text.slice(p, Math.min(text.length, p + 5000));
    }
  }
  let arrowCheck = -1;
  if (text[p] === '(') {
    const closeParen = scanParensEnd(text, p);
    if (closeParen > p) arrowCheck = skipWsAndComments(text, closeParen + 1);
  } else {
    const paramMatch = /^[A-Za-z_$][\w$]*/.exec(text.slice(p, p + 120));
    if (paramMatch) arrowCheck = skipWsAndComments(text, p + paramMatch[0].length);
  }
  if (arrowCheck >= 0 && text.slice(arrowCheck, arrowCheck + 2) === '=>') {
    const bodyStart = skipWsAndComments(text, arrowCheck + 2);
    if (text[bodyStart] === '{') {
      const close = findMatchingBrace(text, bodyStart);
      return close > bodyStart ? text.slice(bodyStart, close + 1) : text.slice(bodyStart, Math.min(text.length, bodyStart + 5000));
    }
    const end = scanExprEnd(text, bodyStart);
    return text.slice(bodyStart, end).trim();
  }
  const direct = /^([A-Za-z_$][\w$]*)\s*(?:,|\})/.exec(text.slice(pos, pos + 200));
  if (direct && !/^(async|function)$/.test(direct[1])) return `${direct[1]}()`;
  const end = scanExprEnd(text, pos);
  return text.slice(pos, end).trim();
}

function scanTools(rel, text, lines) {
  const offsets = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) offsets.push(i + 1);
  const tools = [];
  lines.forEach((raw, i) => {
    const nm = /\bname\s*:\s*['"]([a-z][a-z0-9_-]+)['"]/.exec(raw);
    if (!nm) return;
    const nameLine = i + 1;
    let parameters = 0, exec = 0;
    for (let j = i; j < Math.min(lines.length, i + 80); j++) {
      if (!parameters && /\bparameters\s*:/.test(lines[j])) parameters = j + 1;
      if (parameters && /\bexecute\s*:/.test(lines[j])) { exec = j + 1; break; }
    }
    if (!parameters || !exec) return;
    const at = offsets[exec - 1] + lines[exec - 1].indexOf('execute');
    const afterAt = text.indexOf(':', at) + 1;
    const body = extractToolExecuteBody(text, afterAt);
    tools.push({ name: nm[1], file: rel, line: nameLine, parameters, exec, body, callsRaw: extractCalls(body) });
  });
  return tools;
}

function resolveCall(call, rel, imports, aliases, localNames) {
  const parts = call.split('.');
  if (parts.length === 2) {
    const im = imports.get(parts[0]);
    if (im) return `${baseName(im.module)}#${parts[1]}@${im.module}`;
    return call;
  }
  const im = imports.get(call);
  if (im) return `${baseName(im.module)}#${im.imported === 'default' ? call : im.imported}@${im.module}`;
  const alias = aliases.get(call);
  if (alias && alias !== call) return resolveCall(alias, rel, imports, new Map(), localNames);
  if (localNames.has(call)) return `${baseName(rel)}#${call}@${rel}`;
  return null;
}

function scanConfig(lines) {
  const out = [];
  lines.forEach((raw, i) => {
    for (const m of raw.matchAll(/\bconfig\.([A-Za-z_$][\w$]*)/g)) {
      const after = raw.slice(m.index + m[0].length);
      out.push({ key: m[1], line: i + 1, write: /^\s*(?:\?\?=|\+=|-=|=(?!=|>))/.test(after) });
    }
  });
  return out;
}

function objectKeys(text, variable) {
  const at = text.indexOf(`const ${variable} = {`);
  if (at < 0) return [];
  const open = text.indexOf('{', at);
  const close = findMatchingBrace(text, open);
  const body = close > open ? text.slice(open + 1, close) : text.slice(open + 1, open + 800);
  return [...new Set([...body.matchAll(/(?:^|[,{\s])([A-Za-z_$][\w$]*)\s*:/g)].map((m) => m[1]).filter((k) => !['if', 'for', 'while'].includes(k)))];
}

function mergeStoreSubs(name, text, sc = null) {
  if (sc?.gate) return [name, sc.gate.trueName, sc.gate.falseName];
  if (name.includes('/') || name.includes('.') || !sc?.constName) return [name];
  const m = /kind\s*===\s*['"]skill['"]\s*\?\s*['"]([^'"]+)['"]\s*:\s*['"]([^'"]+)['"]/.exec(text);
  if (!m) return [name];
  const roots = [sc.constName];
  for (const am of text.matchAll(new RegExp(`\\b([A-Za-z_$][\\w$]*)\\s*=\\s*${escapeRegExp(sc.constName)}\\b`, 'g'))) roots.push(am[1]);
  const joined = roots.some((root) => new RegExp(`path\\.join\\(\\s*${escapeRegExp(root)}\\s*,\\s*[^)]*\\?\\s*['"]${escapeRegExp(m[1])}['"]\\s*:\\s*['"]${escapeRegExp(m[2])}['"]`).test(text));
  return joined ? [name, `${name}/${m[1]}`, `${name}/${m[2]}`] : [name];
}

function substoreDefinitionLine(lines, name) {
  const tail = name.split('/').pop();
  if (!tail) return null;
  const literal = new RegExp(`['"]${escapeRegExp(tail)}['"]`);
  for (let i = 0; i < lines.length; i++) {
    if (/path\.join\s*\(/.test(lines[i]) && literal.test(lines[i])) return i + 1;
  }
  return null;
}

function firstCallArg(text, at) {
  let depth = 1, quote = '', esc = false, line = false, block = false;
  for (let i = at; i < text.length; i++) {
    const c = text[i], n = text[i + 1];
    if (line) { if (c === '\n') line = false; continue; }
    if (block) { if (c === '*' && n === '/') { block = false; i++; } continue; }
    if (quote) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === '/' && n === '/') { line = true; i++; continue; }
    if (c === '/' && n === '*') { block = true; i++; continue; }
    if (c === "'" || c === '"' || c === '`') { quote = c; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (!depth) return text.slice(at, i).trim();
    } else if (c === ',' && depth === 1) return text.slice(at, i).trim();
  }
  return '';
}

function splitCallArgs(text) {
  const out = [];
  let start = 0, depth = 0, quote = '', esc = false, line = false, block = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i], n = text[i + 1];
    if (line) { if (c === '\n') line = false; continue; }
    if (block) { if (c === '*' && n === '/') { block = false; i++; } continue; }
    if (quote) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === '/' && n === '/') { line = true; i++; continue; }
    if (c === '/' && n === '*') { block = true; i++; continue; }
    if (c === "'" || c === '"' || c === '`') { quote = c; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(text.slice(start).trim());
  return out.filter(Boolean);
}

function extractCallDetails(text) {
  const out = [];
  const seen = new Set();
  for (const m of text.matchAll(/\b([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\s*\(/g)) {
    const name = m[1];
    if (CALL_STOP.has(name) || CALL_STOP.has(name.split('.')[0])) continue;
    const openAt = m.index + m[0].length - 1;
    const closeAt = scanParensEnd(text, openAt);
    const args = closeAt > openAt ? splitCallArgs(text.slice(openAt + 1, closeAt)) : [];
    const key = `${name}(${args.join(',')})`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ name, args });
    }
  }
  return out;
}

function stringLiteral(expr) {
  const m = /^\s*['"]([^'"]+)['"]\s*$/.exec(String(expr ?? ''));
  return m?.[1] ?? null;
}

function paramIndex(params, name) {
  const parts = splitCallArgs(String(params ?? ''));
  for (let i = 0; i < parts.length; i++) {
    if (new RegExp(`^${escapeRegExp(name)}\\s*(?:=|$)`).test(parts[i].trim())) return i;
  }
  return -1;
}

function conditionalStoreAccess(expr, sc, scope) {
  const gate = sc.gate;
  if (!gate || !traceStoreExpr(expr, sc, scope)) return null;
  const directTail = new RegExp(`['"](?:${escapeRegExp(gate.trueTail)}|${escapeRegExp(gate.falseTail)})['"]`);
  if (directTail.test(expr)) return null;
  const usesParam = new RegExp(`\\b${escapeRegExp(gate.param)}\\b`);
  return traceExpr(expr, scope, (x) => usesParam.test(x)) ? gate : null;
}

function concreteConditionalNames(call, callee, entries) {
  if (!call?.args || !callee || !entries?.length) return [];
  const out = [];
  for (const gate of entries) {
    const index = paramIndex(callee.params, gate.param);
    const literal = index >= 0 ? stringLiteral(call.args[index]) : null;
    if (!literal) {
      out.push('unproven');
      continue;
    }
    out.push(literal === gate.trueValue ? gate.trueName : gate.falseName);
  }
  return out;
}

function ioTargets(body, write) {
  const re = write
    ? /\b(?:[A-Za-z_$][\w$]*\.)?(?:(?:write|append)\w*(?:File|Json)\w*|createWriteStream)\s*\(/g
    : /\b(?:[A-Za-z_$][\w$]*\.)?(?:read\w*(?:File|Json)\w*|readdirSync|readdir)\s*\(/g;
  const out = [];
  for (const m of body.matchAll(re)) {
    const arg = firstCallArg(body, m.index + m[0].length);
    if (arg) out.push(arg);
  }
  return out;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function definitionsOf(id, scopeText, paramText) {
  const esc = escapeRegExp(id);
  const out = [];
  const param = new RegExp(`(?:^|[,{\\s])${esc}\\s*=\\s*([^,}\\n]+)`).exec(paramText);
  if (param) out.push(param[1]);
  for (const m of scopeText.matchAll(new RegExp(`(?:const|let|var)\\s+${esc}\\s*=\\s*([^;\\n]+)`, 'g'))) out.push(m[1]);
  for (const m of scopeText.matchAll(new RegExp(`^\\s*${esc}\\s*=\\s*([^;\\n]+)`, 'gm'))) out.push(m[1]);
  const fn = new RegExp(`function\\s+${esc}\\s*\\([^)]*\\)\\s*\\{([\\s\\S]{0,1600}?)\\n\\s*\\}`).exec(scopeText);
  const ret = fn ? /return\s+([^;\n]+)/.exec(fn[1]) : null;
  if (ret) out.push(ret[1]);
  return out;
}

function identifierScanText(text) {
  const src = String(text ?? '');
  const out = src.split('');
  let depth = 0, state = 'code', quote = '', esc = false, cls = false;
  const interpolations = [];
  const blank = (i) => { out[i] = ' '; };
  const regexOpen = (before) => /(?:^|[=(:,!&|?;{}>])\s*(?:return\s+|throw\s+|case\s+|yield\s+)?$/.test(before.slice(-30));
  for (let i = 0; i < src.length; i++) {
    const c = src[i], n = src[i + 1];
    if (state === 'line') { blank(i); if (c === '\n') state = 'code'; continue; }
    if (state === 'block') {
      blank(i);
      if (c === '*' && n === '/') { blank(i + 1); state = 'code'; i++; }
      continue;
    }
    if (state === 'string') {
      blank(i);
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === quote) state = 'code';
      continue;
    }
    if (state === 'regex') {
      blank(i);
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '[') cls = true;
      else if (c === ']') cls = false;
      else if (c === '/' && !cls) state = 'code';
      continue;
    }
    if (state === 'template') {
      blank(i);
      if (esc) { esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === '`') { state = 'code'; continue; }
      if (c === '$' && n === '{') {
        blank(i + 1);
        depth++;
        interpolations.push(depth);
        state = 'code';
        i++;
      }
      continue;
    }
    if (c === '/' && n === '/') { blank(i); blank(i + 1); state = 'line'; i++; continue; }
    if (c === '/' && n === '*') { blank(i); blank(i + 1); state = 'block'; i++; continue; }
    if (c === "'" || c === '"') { blank(i); state = 'string'; quote = c; esc = false; continue; }
    if (c === '`') { blank(i); state = 'template'; esc = false; continue; }
    if (c === '/' && n !== '/' && n !== '*' && regexOpen(src.slice(Math.max(0, i - 30), i))) { blank(i); state = 'regex'; esc = false; cls = false; continue; }
    if (c === '{') depth++;
    else if (c === '}') {
      if (interpolations.length && depth === interpolations[interpolations.length - 1]) {
        blank(i);
        depth--;
        interpolations.pop();
        state = 'template';
        esc = false;
        continue;
      }
      depth--;
    }
  }
  return out.join('');
}

function traceExpr(expr, scope, matches, depth = 0, seen = new Set()) {
  if (!expr || depth > 7) return false;
  if (matches(expr)) return true;
  const skip = new Set(['path', 'join', 'const', 'let', 'return', 'await', 'async', 'new', 'true', 'false', 'null', 'undefined', 'kind', 'id', 'data', 'item', 'file', 'fs', 'JSON']);
  for (const m of identifierScanText(expr).matchAll(/\b[A-Za-z_$][\w$]*\b/g)) {
    const id = m[0];
    if (skip.has(id) || seen.has(id)) continue;
    for (const def of definitionsOf(id, scope.text, scope.params)) {
      if (def == null || def === 'null') continue;
      const next = new Set(seen).add(id);
      if (traceExpr(def, scope, matches, depth + 1, next)) return true;
    }
  }
  return false;
}

function storeRootMatch(expr, sc) {
  if (sc.constName && new RegExp(`\\b${escapeRegExp(sc.constName)}\\b`).test(expr)) return true;
  const last = sc.name.split('/').pop();
  for (const lit of expr.matchAll(/['"]([^'"]+)['"]/g)) {
    if (lit[1] === sc.name || (!sc.name.includes('/') && lit[1] === last)) return true;
  }
  return false;
}

function traceStoreExpr(expr, sc, scope) {
  return traceExpr(expr, scope, (x) => storeRootMatch(x, sc));
}

function traceStoreNames(expr, sc, scope, names) {
  if (!traceStoreExpr(expr, sc, scope)) return [];
  return names.filter((name) => {
    if (name === sc.name) return true;
    const tail = name.split('/').pop();
    const literal = new RegExp(`['"]${escapeRegExp(tail)}['"]`);
    return traceExpr(expr, scope, (x) => literal.test(x));
  });
}

function lexicalScope(f, functions) {
  let outer = null;
  for (const g of functions) {
    if (g.file === f.file && g.line < f.line && g.indent < f.indent && (!outer || g.line > outer.line)) outer = g;
  }
  return { text: `${outer?.body ?? ''}\n${f.body}`, params: `${outer?.params ?? ''}\n${f.params ?? ''}` };
}

export function scanRepository(repo, listed) {
  const { files, contents } = scanModuleFiles(listed.files);
  const scan = emptyScan();
  const fnByKey = new Map();
  const moduleFns = new Map();
  for (const [rel, c] of contents) {
    let fns = [];
    if (rel.endsWith('.rs')) {
      const r = scanRust(rel, c.lines);
      scan.symbols.push(...r.symbols);
      scan.boundary.tauriCommands.push(...r.tauriCommands);
    } else if (rel.endsWith('.swift')) {
      scan.symbols.push(...scanSwift(rel, c.lines));
    } else if (/\.(mjs|js)$/.test(rel)) {
      const isTest = /(^|\/)test\//.test(rel) && rel.endsWith('.test.mjs');
      const imports = scanImports(rel, c.text);
      scan.imports.set(rel, imports);
      if (c.canonical) {
        fns = scanFunctions(rel, c.text, c.lines);
        scan.functions.push(...fns);
        const ex = scanJsExports(rel, c.lines);
        scan.symbols.push(...ex);
        if (BIG_FILES.has(rel)) {
          const exported = new Set(ex.map((x) => x.name));
          scan.internals.push(...fns.filter((f) => f.indent === 0 && !exported.has(f.name)).map((f) => ({ file: rel, line: f.line, kind: 'internal-fn', name: f.name })));
        }
        scan.tools.push(...scanTools(rel, c.text, c.lines));
        scan.storeConsts.push(...scanStoreConsts(rel, c.lines));
        if (rel.endsWith('sidecar/sidekick.mjs') || (!rel.startsWith('showcase/') && rel.endsWith('.mjs'))) {
          scanConfig(c.lines).forEach((x) => {
            if (!scan.config[x.key]) scan.config[x.key] = { reads: [], writes: [] };
            scan.config[x.key][x.write ? 'writes' : 'reads'].push(x.line);
          });
        }
      }
      const dyn = scanDynamicImports(rel, c.text);
      if (isTest) {
        for (const target of dyn) if (files[target]) scan.edges.push(['test', rel, target]);
        for (const spec of [...c.text.matchAll(/^import\s+[^;]*?\s+from\s+['"]([^'"]+)['"]/gm)]) {
          const target = resolveModule(rel, spec[1]);
          if (target && files[target]) scan.edges.push(['test', rel, target]);
        }
        const named = /([\w-]+)\.test\.mjs$/.exec(rel);
        if (named) {
          const target = posix(path.posix.normalize(path.posix.join(path.posix.dirname(rel), '..', `${named[1]}.mjs`)));
          if (files[target]) scan.edges.push(['test', rel, target]);
        }
      } else if (c.canonical) {
        for (const [, im] of imports) if (files[im.module]) scan.edges.push(['import', rel, im.module]);
      }
    }
    for (const f of fns) {
      const key = `${rel}#${f.name}`;
      if (!fnByKey.has(key)) fnByKey.set(key, f);
      if (!moduleFns.has(rel)) moduleFns.set(rel, new Set());
      moduleFns.get(rel).add(f.name);
    }
  }

  // Resolve imported/local calls in tools and function bodies.
  const aliasesByFile = new Map();
  for (const [rel, c] of contents) {
    const aliases = new Map();
    for (const m of c.text.matchAll(/\b([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\b/g)) aliases.set(m[1], m[2]);
    aliasesByFile.set(rel, aliases);
  }
  const resolveIn = (call, rel) => resolveCall(call, rel, scan.imports.get(rel) ?? new Map(), aliasesByFile.get(rel) ?? new Map(), moduleFns.get(rel) ?? new Set());
  const splitResolved = (r) => {
    if (!r || !r.includes('@')) return null;
    const [sym, file] = r.split('@');
    const name = sym.split('#')[1];
    return { file, name, id: `${baseName(file)}#${name}` };
  };
  for (const f of scan.functions) {
    f.callDetails = extractCallDetails(f.ownBody ?? f.body);
    f.callsRaw = [...new Set(f.callDetails.map((x) => x.name))];
    f.calls = f.callDetails.map((x) => {
      const hit = splitResolved(resolveIn(x.name, f.file));
      if (hit) hit.args = x.args;
      return hit;
    }).filter(Boolean);
  }
  for (const t of scan.tools) {
    const seen = new Set();
    const details = extractCallDetails(t.body);
    t.callsRaw = [...new Set(details.map((x) => x.name))];
    t.calls = details.map((raw) => {
      const resolved = resolveIn(raw.name, t.file);
      const hit = splitResolved(resolved) ?? (!resolved && raw.name.includes('.') ? { file: null, name: raw.name, id: raw.name } : null);
      if (!hit) return null;
      hit.args = raw.args;
      const key = `${hit.id}(${raw.args.join(',')})`;
      if (seen.has(key)) return null;
      seen.add(key);
      return hit;
    }).filter(Boolean);
  }

  // Store ownership and writer/reader propagation. Direct access sees path constants; one-store modules treat fileOf-style
  // indirection as access to that store; write-artifact literals (*.json) are carried as writes too.
  const access = new Map();
  const keyOf = (f) => `${f.file}#${f.name}`;
  const writeRe = /(?:writeJson|writeFileSync|writeFile|appendFile|createWriteStream)\s*\(/;
  const readRe = /(?:readJson|readFileSync|readFile|readdirSync|readdir)\s*\(/;
  const storeConstsByFile = new Map();
  for (const sc of scan.storeConsts) {
    if (!storeConstsByFile.has(sc.file)) storeConstsByFile.set(sc.file, []);
    storeConstsByFile.get(sc.file).push(sc);
  }
  const ensureAccess = (f) => {
    const key = keyOf(f);
    if (!access.has(key)) access.set(key, { writes: new Set(), reads: new Set(), refs: new Set(), conditionalWrites: [], conditionalReads: [] });
    return access.get(key);
  };
  const addConditional = (list, gate) => {
    if (!list.some((x) => x.trueName === gate.trueName && x.falseName === gate.falseName && x.param === gate.param)) list.push(gate);
  };
  for (const f of scan.functions) {
    const mine = ensureAccess(f);
    const consts = storeConstsByFile.get(f.file) ?? [];
    const scope = lexicalScope(f, scan.functions);
    const ownBody = f.ownBody ?? f.body;
    const writeTargets = ioTargets(ownBody, true);
    const readTargets = ioTargets(ownBody, false);
    for (const sc of consts) {
      const names = mergeStoreSubs(sc.name, contents.get(f.file)?.text ?? '', sc);
      const collect = (expr, writes) => {
        const traced = traceStoreNames(expr, sc, scope, names);
        const conditional = conditionalStoreAccess(expr, sc, scope);
        if (conditional) {
          addConditional(writes ? mine.conditionalWrites : mine.conditionalReads, conditional);
          return [];
        }
        return traced;
      };
      const writeNames = new Set(writeTargets.flatMap((expr) => collect(expr, true)));
      const readNames = new Set(readTargets.flatMap((expr) => collect(expr, false)));
      for (const n of [...writeNames, ...readNames]) mine.refs.add(n);
      for (const n of writeNames) mine.writes.add(n);
      for (const n of readNames) mine.reads.add(n);
    }
    for (const expr of writeTargets) {
      for (const m of expr.matchAll(/(?:nodePath|path)\.join\([^)]*['"]([^'"]+\.json)['"]/g)) mine.writes.add(baseName(m[1]));
      for (const im of expr.matchAll(/\b[A-Za-z_$][\w$]*\b/g)) {
        for (const def of definitionsOf(im[0], scope.text, scope.params)) {
          for (const m of String(def).matchAll(/(?:nodePath|path)\.join\([^)]*['"]([^'"]+\.json)['"]/g)) mine.writes.add(baseName(m[1]));
        }
      }
    }
  }
  for (let round = 0; round < 5; round++) {
    let changed = false;
    for (const f of scan.functions) {
      const mine = ensureAccess(f);
      for (const call of f.calls ?? []) {
        const other = access.get(`${call.file}#${call.name}`);
        if (!other) continue;
        const callee = fnByKey.get(`${call.file}#${call.name}`);
        for (const x of concreteConditionalNames(call, callee, other.conditionalWrites)) if (!mine.writes.has(x)) { mine.writes.add(x); mine.refs.add(x); changed = true; }
        for (const x of concreteConditionalNames(call, callee, other.conditionalReads)) if (!mine.reads.has(x)) { mine.reads.add(x); mine.refs.add(x); changed = true; }
        if (call.file !== f.file) continue;
        const zeroArg = new RegExp(`\\b${escapeRegExp(call.name)}\\s*\\(\\s*\\)`).test(f.ownBody ?? f.body);
        if (!zeroArg) continue;
        for (const x of other.writes) if (!mine.writes.has(x)) { mine.writes.add(x); changed = true; }
        for (const x of other.reads) if (!mine.reads.has(x)) { mine.reads.add(x); changed = true; }
        for (const x of other.refs) if (!mine.refs.has(x)) { mine.refs.add(x); changed = true; }
      }
    }
    for (const f of scan.functions) {
      const ownBody = f.ownBody ?? f.body;
      if (!writeRe.test(ownBody)) continue;
      const mine = ensureAccess(f);
      for (const wm of ownBody.matchAll(/\b(?:writeJson|writeFileSync|writeFile|appendFile)\s*\(\s*([A-Za-z_$][\w$]*)\s*\(/g)) {
        const target = splitResolved(resolveIn(wm[1], f.file));
        const other = target ? access.get(`${target.file}#${target.name}`) : null;
        for (const n of other?.refs ?? []) {
          if (!mine.writes.has(n)) { mine.writes.add(n); changed = true; }
        }
      }
    }
    if (!changed) break;
  }

  const grouped = new Map();
  for (const sc of scan.storeConsts) {
    const names = mergeStoreSubs(sc.name, contents.get(sc.file)?.text ?? '', sc);
    for (const name of names) {
      if (!grouped.has(name)) grouped.set(name, { name, occurrences: [], ownerFile: null, ownerLine: null, writers: new Set(), readers: new Set(), schema: {}, schemaSrc: [] });
      const occurrence = { file: sc.file, line: sc.line };
      if (name !== sc.name) {
        const subLine = substoreDefinitionLine(contents.get(sc.file)?.lines ?? [], name);
        if (subLine) occurrence.line = subLine;
      }
      grouped.get(name).occurrences.push(occurrence);
    }
  }
  for (const f of scan.functions) {
    const a = access.get(keyOf(f));
    if (!a) continue;
    const possibleWrites = new Set(a.writes);
    const possibleReads = new Set(a.reads);
    for (const gate of a.conditionalWrites) {
      possibleWrites.add(gate.trueName);
      possibleWrites.add(gate.falseName);
    }
    for (const gate of a.conditionalReads) {
      possibleReads.add(gate.trueName);
      possibleReads.add(gate.falseName);
    }
    for (const n of [...possibleWrites, ...possibleReads]) {
      if (n === 'unproven') continue;
      if (!grouped.has(n)) grouped.set(n, { name: n, occurrences: [], ownerFile: null, ownerLine: null, writers: new Set(), readers: new Set(), schema: {}, schemaSrc: [] });
      const g = grouped.get(n);
      if (possibleWrites.has(n)) g.writers.add(`${baseName(f.file)}#${f.name}`);
      if (possibleReads.has(n)) g.readers.add(`${baseName(f.file)}#${f.name}`);
    }
  }
  for (const g of grouped.values()) {
    let best = null, bestScore = 0;
    for (const occ of g.occurrences) {
      let score = 0;
      for (const f of scan.functions) {
        if (f.file !== occ.file) continue;
        const a = access.get(keyOf(f));
        if (a?.writes.has(g.name)) score += 2;
        if (a?.reads.has(g.name)) score += 1;
      }
      if (score > bestScore) { best = occ; bestScore = score; }
    }
    const chosen = best ?? g.occurrences[0] ?? null;
    if (chosen) { g.ownerFile = chosen.file; g.ownerLine = chosen.line; }
  }
  scan.stores = [...grouped.values()].map((g) => ({
    name: g.name,
    owner: g.ownerFile ? `${g.ownerFile}:${g.ownerLine}` : 'unproven',
    ownerFile: g.ownerFile,
    writers: [...g.writers].sort(),
    readers: [...g.readers].sort(),
    schema: g.schema,
    schemaSrc: g.schemaSrc,
    validator: null,
  })).sort((a, b) => a.name.localeCompare(b.name));

  // Creation-site object keys, where a writer pushes a created object into a named collection.
  for (const st of scan.stores) {
    if (!st.name.endsWith('.json')) continue;
    for (const writer of st.writers) {
      const [bn, fnName] = writer.split('#');
      const f = scan.functions.find((x) => x.file.endsWith(bn) && x.name === fnName);
      if (!f) continue;
      const vm = /const\s+([A-Za-z_$][\w$]*)\s*=\s*\{/.exec(f.body);
      const push = new RegExp(`\\.(\\w+)\\.push\\(\\s*${vm?.[1] ?? '\u0000'}\\s*\\)`).exec(f.body);
      if (vm && push) {
        st.schema[push[1]] = objectKeys(contents.get(f.file).text, vm[1]);
        st.schemaSrc.push(`${f.file}:${f.line}`);
      }
    }
  }

  // Tool store writes come through resolved callees.
  for (const t of scan.tools) {
    const writes = new Set();
    for (const call of t.calls) {
      if (!call.file) continue;
      const a = access.get(`${call.file}#${call.name}`);
      for (const x of a?.writes ?? []) writes.add(x);
      const callee = fnByKey.get(`${call.file}#${call.name}`);
      for (const x of concreteConditionalNames(call, callee, a?.conditionalWrites)) writes.add(x);
    }
    delete t.body;
    t.calls = t.calls.map((c) => c.id);
    t.writes = [...writes].sort();
  }
  // Boundary evidence is line-first: the webview act/invoke line, the Rust command line,
  // and the sidecar stdin/menu line are all kept separately so verify can re-read each end.
  const sidekickRel = 'showcase/tauri/sidecar/sidekick.mjs';
  const sk = contents.get(sidekickRel);
  if (sk) {
    const fns = scan.functions.filter((f) => f.file === sidekickRel).sort((a, b) => a.line - b.line);
    const owner = (line) => {
      let hit = null;
      for (const f of fns) { if (f.line <= line) hit = f; else break; }
      return hit ? hit.name : null;
    };
    const menuScopes = [];
    const menuQueue = fns.filter((f) => f.name === 'onMenu');
    while (menuQueue.length) {
      const f = menuQueue.shift();
      if (menuScopes.includes(f)) continue;
      menuScopes.push(f);
      for (const candidate of fns) {
        if (candidate === f || menuScopes.includes(candidate)) continue;
        if (new RegExp(`\\b${escapeRegExp(candidate.name)}\\s*\\(\\s*id\\s*[,)]`).test(f.body)) menuQueue.push(candidate);
      }
    }
    const inMenuScope = (line) => menuScopes.some((f) => f.line <= line && line <= f.endLine);
    sk.lines.forEach((raw, i) => {
      const line = i + 1;
      const inTypeof = (at) => /typeof\s+(?:[\w$.()\[\]]+\s*)?$/.test(raw.slice(Math.max(0, at - 30), at));
      const isPropAccess = (at) => /\.\s*$/.test(raw.slice(0, at));
      for (const m of raw.matchAll(/\bm\.type\s*={2,3}\s*['"]([^'"]+)['"]/g)) if (!inTypeof(m.index)) scan.boundary.stdin.push({ type: m[1], line, handler: owner(line) });
      for (const m of raw.matchAll(/(?<!\.)\bid\s*={2,3}\s*['"]([^'"]+)['"]/g)) {
        if (!inMenuScope(line) || inTypeof(m.index) || isPropAccess(m.index)) continue;
        const near = sk.lines.slice(i, Math.min(sk.lines.length, i + 6)).join('\n');
        scan.boundary.menu.push({ id: m[1], line, handler: owner(line), config: [...new Set([...near.matchAll(/\bconfig\.([A-Za-z_$][\w$]*)/g)].map((x) => x[1]))] });
      }
      for (const m of raw.matchAll(/(?<!\.)\bid\.startsWith\(\s*['"]([^'"]+)['"]/g)) if (inMenuScope(line) && !isPropAccess(m.index)) scan.boundary.menu.push({ id: `${m[1]}*`, line, handler: owner(line), config: [] });
      for (const m of raw.matchAll(/\bsend\(\s*\{\s*type\s*:\s*['"]([^'"]+)['"]/g)) scan.boundary.toUi.push({ type: m[1], line, via: 'send' });
      for (const m of raw.matchAll(/\bui\(\s*\{\s*kind\s*:\s*['"]([^'"]+)['"]/g)) scan.boundary.toUi.push({ type: m[1], line, via: 'ui' });
    });
  }
  const panelRel = 'showcase/panel/panel.js';
  const panel = contents.get(panelRel);
  if (panel) {
    panel.lines.forEach((raw, i) => {
      for (const m of raw.matchAll(/\bact\(\s*['"]([^'"]+)['"]/g)) scan.boundary.panel.push({ act: m[1], file: panelRel, line: i + 1 });
      for (const m of raw.matchAll(/\binvoke\(\s*['"]([^'"]+)['"]/g)) scan.boundary.invokes.push({ command: m[1], file: panelRel, line: i + 1 });
    });
  }

  // Safety-core paths and project commands are read textually: the map must not execute the
  // safety-core module it is auditing. Prefix constants are resolved, never hard-coded per key.
  const pm = contents.get('showcase/tauri/sidecar/projectmap.mjs');
  if (pm) {
    const prefixes = { sidecarDir: 'showcase/tauri/sidecar', handsWinDir: 'showcase/tauri/src-tauri/hands-win', voiceWinDir: 'showcase/tauri/src-tauri/voice-win', macHandsDir: 'showcase/tauri/src-tauri/hands', repoRoot: '', tauriRoot: 'showcase/tauri' };
    const joinToRel = (inside) => {
      const parts = inside.split(',').map((x) => x.trim()).filter(Boolean);
      if (!parts.length) return null;
      const first = parts[0].replace(/\(\)$/, '');
      const root = prefixes[first];
      if (root == null) return null;
      const rest = parts.slice(1).map((x) => /^['"]([^'"]+)['"]$/.exec(x)?.[1]).filter(Boolean);
      return posix(path.posix.join(root, ...rest));
    };
    let inSafety = false;
    pm.lines.forEach((raw, i) => {
      if (/const\s+SAFETY_FILES\s*=/.test(raw)) inSafety = true;
      const sf = inSafety ? /^\s*\['([^']+)',\s*path\.join\((.*)\)\],?\s*$/.exec(raw) : null;
      if (sf) {
        const rel = joinToRel(sf[2]);
        if (rel) scan.safetyCore.push({ key: sf[1], path: rel, line: i + 1 });
      }
      if (inSafety && /\]\s*:\s*\[\]/.test(raw)) inSafety = false;
      const cmd = /^\s*(\w+):\s*\{\s*cmd:\s*'([^']+)',\s*cwd:\s*(\w+)\s*\}/.exec(raw);
      if (cmd) scan.commands[cmd[1]] = { cmd: cmd[2], cwd: prefixes[cmd[3]] ?? cmd[3], line: i + 1 };
    });
  }
  for (const c of Object.values(scan.config)) {
    c.reads = [...new Set(c.reads)].sort((a, b) => a - b);
    c.writes = [...new Set(c.writes)].sort((a, b) => a - b);
  }
  scan.edges = [...new Map(scan.edges.map((e) => [e.join('|'), e])).values()];
  for (const f of scan.functions) {
    delete f.body;
    delete f.ownBody;
  }
  return { files, contents, scan };
}

function normalizeMapForJson(map) {
  return JSON.parse(JSON.stringify(map, (k, v) => (v instanceof Map ? undefined : v)));
}

function scrubJson(value) {
  const scrubbed = JSON.stringify(value, (k, v) => (typeof v === 'string' ? scrubAuditText(v, 2_000) : v));
  return `${scrubbed}\n`;
}

function scrubMarkdown(text) {
  return String(text).split(/\r?\n/).map((line) => scrubAuditText(line, 20_000)).join('\n');
}

function freshnessLine(area, sha7, state = 'fresh', matched = 0, total = 0, note = '') {
  const counts = total ? ` (${matched}/${total} files match)` : '';
  return `## card: ${area}${area.endsWith(' part 2') ? '' : ''}   @${sha7} ${state}${counts}${note ? ` ${note}` : ''}`;
}

function chunkCard(area, sha7, blocks, state = 'fresh', matched = 0, total = 0) {
  const parts = [];
  let cur = [];
  const header = () => `${freshnessLine(area, sha7, state, matched, total)}\n`;
  const sizeOf = (lines) => bytes(header() + lines.join('\n') + '\n');
  for (const block of blocks) {
    if (cur.length && sizeOf([...cur, block]) > CARD_BUDGET) { parts.push(cur); cur = []; }
    if (sizeOf([block]) > CARD_BUDGET) {
      const lines = block.split('\n');
      let piece = [];
      for (const line of lines) {
        if (piece.length && sizeOf([...piece, line]) > CARD_BUDGET) { parts.push([piece.join('\n')]); piece = []; }
        piece.push(line);
      }
      if (piece.length) cur.push(piece.join('\n'));
    } else {
      cur.push(block);
    }
  }
  if (cur.length || !parts.length) parts.push(cur);
  return parts.map((lines, i) => ({
    name: i === 0 ? `${area}.md` : `${area}-${i + 1}.md`,
    text: `${freshnessLine(i === 0 ? area : `${area} part ${i + 1}`, sha7, state, matched, total)}\n${lines.join('\n')}\n`,
  }));
}

export function renderIndex(map) {
  const sha7 = map.commit.slice(0, 7);
  const areas = [...new Set(Object.values(map.files).map((f) => f.area))].sort();
  const toolCount = map.tools.length;
  const allSymbols = [...map.symbols, ...(map.internals ?? [])];
  const find = (id) => allSymbols.find((s) => s.id === id || s.id?.endsWith(`#${id}`) || s.name === id);
  const where = [];
  const add = (label, sym) => { if (sym) where.push(`${label}=${sym.id ?? `${baseName(sym.file)}#${sym.name}`}:${sym.line}`); };
  add('fold', find('maybeCompact'));
  add('facts', find('addFact'));
  add('review', find('createReviewQueue'));
  add('keywords', find('assembleKnowledge'));
  const stdin = map.boundary.stdin.find((x) => x.type === 'menu');
  const menu = allSymbols.find((s) => s.id?.endsWith('#onMenu') || s.name === 'onMenu');
  const sidecarSend = map.boundary.tauriCommands.find((x) => x.name === 'sidecar_send');
  const lines = [
    `# Jarvis codemap @${sha7} (${map.dirty ? 'dirty' : 'fresh'})   repo ${map.repo}   built ${new Date(map.builtAt).toISOString().slice(0, 10)}`,
    'Tauri 2 app: Rust shell (src-tauri) · Node sidecar (showcase/tauri/sidecar, entry sidekick.mjs) · webviews (showcase/panel, showcase/jarvis)',
    `areas → card: ${areas.join(' ')}`,
    `counts: ${Object.keys(map.files).length} files · ${map.symbols.length} symbols · ${toolCount} tools · ${map.stores.length} stores · ${map.boundary.tauriCommands.length} tauri commands`,
    `where: ${where.join(' · ')}`,
    `      stdin dispatch=sidekick.mjs:${stdin?.line ?? '?'} · menu=${menu ? `${menu.id}:${menu.line}` : '#onMenu:?'} · tauri sidecar_send=main.rs:${sidecarSend?.line ?? '?'}`,
    `cmds: ${Object.values(map.commands).map((c) => c.cmd).slice(0, 4).join(' | ')}   (cwd showcase/tauri/sidecar) · no linter`,
    `safety-core: ${map.safetyCore.map((x) => baseName(x.path)).join(' ')}`,
    'more: node showcase/tauri/sidecar/codemap.mjs card <area|words> --repo .',
  ];
  let text = `${lines.filter(Boolean).join('\n')}\n`;
  while (bytes(text) > INDEX_BUDGET && lines.length > 4) {
    lines.splice(lines.length - 3, 1);
    text = `${lines.filter(Boolean).join('\n')}\n`;
  }
  return text;
}

function fileBlock(rel, info, map) {
  const syms = map.symbols.filter((s) => s.file === rel);
  const tools = map.tools.filter((t) => t.file === rel);
  const stores = map.stores.filter((s) => s.ownerFile === rel);
  const lines = [`${baseName(rel)} (${info.lines}L) ${info.head || ''}`.trimEnd()];
  if (syms.length) {
    const row = syms.slice(0, 80).map((s) => `${s.name}:${s.line}`).join(' ');
    lines.push(`  exp: ${row}`);
  }
  if (map.internals?.length) {
    const ints = map.internals.filter((s) => s.file === rel);
    if (ints.length) lines.push(`  fns: ${ints.slice(0, 100).map((s) => `${s.name}:${s.line}`).join(' ')}`);
  }
  if (tools.length) lines.push(`  tools: ${tools.map((t) => `${t.name}:${t.line}→exec:${t.exec}${t.writes?.length ? ` writes:${t.writes.join(',')}` : ''}`).join(' ')}`);
  if (stores.length) lines.push(`  stores: ${stores.map((s) => `${s.name}(readers:${s.readers.join('|') || 'unproven'} writers:${s.writers.join('|') || 'unproven'})`).join(' ')}`);
  if (info.tests?.length) lines.push(`  tests: ${info.tests.map(baseName).join(' ')} → node test/${info.tests.map(baseName)[0]}`);
  return lines.join('\n');
}

export function renderCards(map) {
  const sha7 = map.commit.slice(0, 7);
  const byArea = new Map();
  for (const [rel, info] of Object.entries(map.files)) {
    if (!byArea.has(info.area)) byArea.set(info.area, []);
    byArea.get(info.area).push([rel, info]);
  }
  const cards = {};
  for (const [area, rows] of [...byArea.entries()].sort()) {
    rows.sort(([a], [b]) => a.localeCompare(b));
    const blocks = rows.map(([rel, info]) => fileBlock(rel, info, map));
    for (const part of chunkCard(area, sha7, blocks, 'fresh', rows.length, rows.length)) cards[part.name] = part.text;
  }
  const boundaryBlocks = [];
  const b = map.boundary;
  if (b.tauriCommands.length) boundaryBlocks.push(`tauri commands:\n${b.tauriCommands.map((x) => `  ${x.name}:${x.line}`).join('\n')}`);
  if (b.stdin.length) boundaryBlocks.push(`stdin types:\n${b.stdin.slice(0, 160).map((x) => `  ${x.type}:${x.line}${x.handler ? ` → ${x.handler}` : ''}`).join('\n')}`);
  if (b.menu.length) boundaryBlocks.push(`menu ids:\n${b.menu.slice(0, 180).map((x) => `  ${x.id}:${x.line}${x.config?.length ? ` config:${x.config.join(',')}` : ''}`).join('\n')}`);
  if (b.panel.length) boundaryBlocks.push(`panel acts:\n${b.panel.slice(0, 180).map((x) => `  ${x.act}:${x.line}`).join('\n')}`);
  if (b.toUi.length) boundaryBlocks.push(`sidecar→ui:\n${b.toUi.slice(0, 180).map((x) => `  ${x.type}:${x.line}`).join('\n')}`);
  if (boundaryBlocks.length) {
    for (const part of chunkCard('boundary', sha7, boundaryBlocks, 'fresh', 1, 1)) cards[part.name] = part.text;
  }
  if (map.safetyCore?.length) {
    const safetyBlocks = [`safety-core files (gate: every file-touching tool flows through these):\n${map.safetyCore.map((x) => `  ${x.key} → ${x.path} (cited at projectmap.mjs:${x.line})`).join('\n')}`];
    for (const part of chunkCard('safety-core', sha7, safetyBlocks, 'fresh', 1, 1)) cards[part.name] = part.text;
  }
  return cards;
}

let tempSeq = 0;
const tempTag = () => `${process.pid}-${Date.now()}-${++tempSeq}`;

function writeFileAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${tempTag()}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function writeDirAtomic(outDir, sha7, outputs) {
  const target = path.join(outDir, sha7);
  const tmp = `${target}.tmp-${tempTag()}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(path.join(tmp, 'cards'), { recursive: true });
  for (const [rel, text] of Object.entries(outputs)) {
    const file = path.join(tmp, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  const backup = `${target}.old-${tempTag()}`;
  fs.rmSync(backup, { recursive: true, force: true });
  let had = fs.existsSync(target);
  if (had) fs.renameSync(target, backup);
  try {
    fs.renameSync(tmp, target);
    if (had) fs.rmSync(backup, { recursive: true, force: true });
  } catch (e) {
    if (!had && fs.existsSync(target)) {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
      return;
    }
    try { fs.rmSync(target, { recursive: true, force: true }); } catch {}
    if (had && fs.existsSync(backup)) fs.renameSync(backup, target);
    throw e;
  }
}

function packageCommands(repo) {
  const file = path.join(repo, 'showcase', 'tauri', 'sidecar', 'package.json');
  try {
    const scripts = JSON.parse(fs.readFileSync(file, 'utf8')).scripts ?? {};
    const out = {};
    for (const [k, cmd] of Object.entries(scripts)) out[k] = { cmd, cwd: 'showcase/tauri/sidecar' };
    return out;
  } catch { return {}; }
}

export async function buildCodemap({ repo, outDir = defaultOutDir(), builtAt = Date.now(), write = true } = {}) {
  if (!repo) throw new Error('build needs --repo');
  const root = fs.realpathSync.native(path.resolve(repo));
  const started = performance.now();
  const commit = runGit(root, ['rev-parse', 'HEAD']);
  const dirty = runGit(root, ['status', '--porcelain']).length > 0;
  const listed = listRepoFiles(root);
  const { files, contents, scan } = scanRepository(root, listed);
  const map = {
    version: CODEMAP_VERSION,
    generator: GENERATOR,
    repo: root,
    commit,
    dirty,
    builtAt,
    files,
    symbols: scan.symbols,
    tools: scan.tools,
    stores: scan.stores,
    boundary: scan.boundary,
    config: scan.config,
    edges: scan.edges.map((e) => [e[0], baseName(e[1]), baseName(e[2])]),
    safetyCore: scan.safetyCore,
    commands: { ...packageCommands(root), ...scan.commands },
    internals: scan.internals,
  };
  linkTests(map, scan);
  map.mismatchCount = verifyAgainstContents(map, contents).length;
  const sha7 = commit.slice(0, 7);
  const cards = renderCards(map);
  const outputs = {
    'codemap.json': scrubJson(normalizeMapForJson(map)),
    'index.md': scrubMarkdown(renderIndex(map)),
  };
  if (bytes(outputs['codemap.json']) > JSON_BUDGET) throw new Error(`codemap.json over ${JSON_BUDGET} bytes (${bytes(outputs['codemap.json'])})`);
  if (bytes(outputs['index.md']) > INDEX_BUDGET) throw new Error(`index.md over ${INDEX_BUDGET} bytes`);
  for (const [name, text] of Object.entries(cards)) {
    const clean = scrubMarkdown(text);
    if (bytes(clean) > CARD_BUDGET) throw new Error(`${name} over ${CARD_BUDGET} bytes`);
    outputs[`cards/${name}`] = clean;
  }
  if (write) {
    fs.mkdirSync(outDir, { recursive: true });
    writeDirAtomic(outDir, sha7, outputs);
    writeFileAtomic(path.join(outDir, 'latest.json'), scrubJson({ commit, dir: sha7, builtAt }));
  }
  const ms = performance.now() - started;
  return { map, sha7, outDir, outputs, ms, mismatches: verifyAgainstContents(map, contents), listed };
}

function linkTests(map, scan) {
  const testEdges = scan.edges.filter((e) => e[0] === 'test');
  for (const [, testFile, moduleFile] of testEdges) {
    if (map.files[moduleFile] && !map.files[moduleFile].tests.includes(baseName(testFile))) map.files[moduleFile].tests.push(baseName(testFile));
  }
  for (const info of Object.values(map.files)) info.tests.sort();
}

function lineOf(contents, file, line) {
  return contents.get(file)?.lines[line - 1] ?? null;
}

export function collectVerification(map) {
  const out = [];
  for (const s of map.symbols) out.push({ kind: 'symbol', file: s.file, line: s.line, token: s.name, id: s.id });
  for (const s of map.internals ?? []) out.push({ kind: 'internal', file: s.file, line: s.line, token: s.name, id: s.id });
  for (const t of map.tools) {
    out.push({ kind: 'tool', file: t.file, line: t.line, token: t.name, id: `tool:${t.name}` });
    out.push({ kind: 'tool-exec', file: t.file, line: t.exec, token: 'execute', id: `tool-exec:${t.name}` });
  }
  for (const c of map.boundary.tauriCommands) out.push({ kind: 'tauri', file: c.file, line: c.line, token: c.name, id: `tauri:${c.name}` });
  const sidekick = 'showcase/tauri/sidecar/sidekick.mjs';
  for (const x of map.boundary.stdin) out.push({ kind: 'stdin', file: x.file ?? sidekick, line: x.line, token: x.type, id: `stdin:${x.type}:${x.line}` });
  for (const x of map.boundary.menu) out.push({ kind: 'menu', file: x.file ?? sidekick, line: x.line, token: x.id.replace(/\*$/, ''), id: `menu:${x.id}:${x.line}` });
  for (const x of map.boundary.panel) out.push({ kind: 'panel', file: x.file, line: x.line, token: x.act, id: `panel:${x.act}:${x.line}` });
  for (const x of map.boundary.toUi) out.push({ kind: 'toUi', file: x.file ?? sidekick, line: x.line, token: x.type, id: `toUi:${x.type}:${x.line}` });
  const resolveFn = (ref) => {
    const sym = [...(map.symbols ?? []), ...(map.internals ?? [])].find((s) => s.id === ref);
    if (sym) return { file: sym.file, line: sym.line };
    const bn = String(ref).split('#')[0];
    const file = Object.keys(map.files ?? {}).find((f) => f.endsWith(`/${bn}`) || f === bn) ?? null;
    return { file, line: null };
  };
  for (const st of map.stores ?? []) {
    if (st.ownerFile && st.owner !== 'unproven') {
      out.push({ kind: 'store-owner', file: st.ownerFile, line: Number(String(st.owner).split(':').pop()), token: st.name.split('/').pop(), id: `store-owner:${st.name}` });
    }
    for (const w of st.writers ?? []) {
      const r = resolveFn(w);
      if (r.file) out.push({ kind: 'store-writer', file: r.file, line: r.line, token: String(w).split('#')[1] ?? w, id: `store-writer:${st.name}:${w}` });
    }
    for (const rd of st.readers ?? []) {
      const r = resolveFn(rd);
      if (r.file) out.push({ kind: 'store-reader', file: r.file, line: r.line, token: String(rd).split('#')[1] ?? rd, id: `store-reader:${st.name}:${rd}` });
    }
  }
  for (const [key, c] of Object.entries(map.config ?? {})) {
    const line = [...(c.reads ?? []), ...(c.writes ?? [])].sort((a, b) => a - b)[0];
    if (line) out.push({ kind: 'config-key', file: sidekick, line, token: key, id: `config:${key}` });
  }
  for (const e of map.edges ?? []) {
    const [kind, src, tgt] = e;
    const tgtFile = Object.keys(map.files ?? {}).find((f) => f.endsWith(`/${tgt}`) || baseName(f) === tgt) ?? null;
    if (tgtFile) out.push({ kind: 'edge', file: tgtFile, line: null, token: null, id: `edge:${kind}:${src}:${tgt}` });
    if (kind === 'test' && tgtFile) {
      const srcFile = `${path.posix.dirname(tgtFile)}/test/${src}`;
      out.push({ kind: 'test-per-module', file: srcFile, line: null, token: null, id: `test-per-module:${src}` });
    }
  }
  for (const [name, c] of Object.entries(map.commands ?? {})) {
    if (c?.line) out.push({ kind: 'command', file: 'showcase/tauri/sidecar/projectmap.mjs', line: c.line, token: c.cmd, id: `command:${name}` });
  }
  for (const x of map.safetyCore ?? []) {
    out.push({ kind: 'safety-core', file: 'showcase/tauri/sidecar/projectmap.mjs', line: x.line, token: x.key, id: `safety-core:${x.key}` });
  }
  return out;
}

function verifyAgainstContents(map, contents) {
  const misses = [];
  for (const v of map.verification ?? collectVerification(map)) {
    const entry = contents.get(v.file);
    let line;
    if (!entry) line = null;
    else if (v.token == null) line = '';
    else if (v.line == null) line = entry.text ?? '';
    else line = lineOf(contents, v.file, v.line);
    if (line == null || (v.token != null && !line.includes(v.token))) misses.push({ ...v, lineText: typeof line === 'string' ? line.slice(0, 200) : line });
  }
  return misses;
}

function loadLatest(outDir) {
  const latest = JSON.parse(fs.readFileSync(path.join(outDir, 'latest.json'), 'utf8'));
  const dir = path.join(outDir, latest.dir);
  const map = JSON.parse(fs.readFileSync(path.join(dir, 'codemap.json'), 'utf8'));
  return { latest, dir, map };
}

function hashCurrent(repo, rel) {
  try { return sha12(fs.readFileSync(path.join(repo, ...rel.split('/')))); } catch { return null; }
}

function freshness(map, repo, rels) {
  const rows = rels.map((rel) => ({ rel, before: map.files[rel]?.sha ?? null, now: hashCurrent(repo, rel) }));
  const changed = rows.filter((r) => !r.before || r.before !== r.now).map((r) => r.rel);
  return { matched: rows.length - changed.length, total: rows.length, changed };
}

function replaceFreshness(text, area, map, repo, memo = null) {
  const key = area.replace(/-\d+$/, '');
  let cached = memo?.areas.get(key);
  if (!cached) {
    const rels = Object.entries(map.files).filter(([, f]) => f.area === area).map(([rel]) => rel);
    cached = { f: freshness(map, repo, rels) };
    memo?.areas.set(key, cached);
  }
  const f = cached.f;
  const sha7 = map.commit.slice(0, 7);
  let head = memo?.head;
  if (!head) {
    head = runGit(repo, ['rev-parse', 'HEAD']);
    if (memo) memo.head = head;
  }
  const moved = head !== map.commit ? ` (repo moved to ${head.slice(0, 7)}; these files ${f.changed.length ? 'changed' : 'unchanged'})` : '';
  const state = f.changed.length ? `STALE: ${f.changed.map(baseName).join(', ')} changed since @${sha7}; read cited lines directly` : `fresh${moved}`;
  const first = `${freshnessLine(area.replace(/-\d+$/, ''), sha7, state, f.matched, f.total)}\n`;
  return first + String(text).split(/\r?\n/).slice(1).join('\n');
}

export function cardText({ repo, outDir = defaultOutDir(), query }) {
  if (!query) throw new Error('card needs an area or words');
  const { dir, map } = loadLatest(outDir);
  const cards = fs.readdirSync(path.join(dir, 'cards')).filter((f) => f.endsWith('.md')).sort();
  const q = String(query).toLowerCase();
  const scored = [];
  for (const name of cards) {
    const text = fs.readFileSync(path.join(dir, 'cards', name), 'utf8');
    const area = name.replace(/(?:-\d+)?\.md$/, '');
    let score = area.toLowerCase() === q ? 100 : area.toLowerCase().includes(q) ? 60 : 0;
    if (!score && text.toLowerCase().includes(q)) score = 20;
    if (score) {
      const hits = text.toLowerCase().split(q).length - 1;
      score += Math.min(15, hits);
      scored.push({ name, area, text, score });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const areas = [];
  for (const x of scored) {
    if (!areas.includes(x.area)) areas.push(x.area);
    if (areas.length >= 2) break;
  }
  if (!areas.length) throw new Error(`no codemap card matches ${query}`);
  const picked = areas.map((area) => scored.filter((x) => x.area === area).sort((a, b) => a.name.localeCompare(b.name)));
  const memo = { areas: new Map(), head: null };
  return picked.flat().map((x) => replaceFreshness(x.text.trimEnd(), x.area, map, repo, memo)).join('\n');
}

export function statusText({ repo, outDir = defaultOutDir() }) {
  const { map } = loadLatest(outDir);
  const rels = Object.keys(map.files);
  const f = freshness(map, repo, rels);
  const head = runGit(repo, ['rev-parse', 'HEAD']);
  const lines = [`codemap @${map.commit.slice(0, 7)}: ${f.changed.length ? 'stale' : 'fresh'} (${f.matched}/${f.total} files match)`];
  if (head !== map.commit) lines.push(`repo moved to ${head.slice(0, 7)}`);
  for (const rel of f.changed.slice(0, 40)) lines.push(`changed: ${rel}`);
  return `${lines.join('\n')}\n`;
}

export function verifyCodemap({ repo, outDir = defaultOutDir() }) {
  const { map } = loadLatest(outDir);
  const rows = [];
  for (const v of collectVerification(map)) {
    let line = null;
    try {
      const text = fs.readFileSync(path.join(repo, ...v.file.split('/')), 'utf8');
      if (v.token == null) line = '';
      else if (v.line == null) line = text;
      else line = text.split(/\r?\n/)[v.line - 1] ?? null;
    } catch {}
    rows.push({ ...v, ok: line != null && (v.token == null || line.includes(v.token)), lineText: typeof line === 'string' ? line.slice(0, 200) : line });
  }
  const misses = rows.filter((r) => !r.ok);
  return { ok: misses.length === 0, total: rows.length, misses };
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = { command, positional: [], repo: process.cwd(), out: defaultOutDir() };
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--repo') opts.repo = rest[++i];
    else if (rest[i] === '--out') opts.out = rest[++i];
    else opts.positional.push(rest[i]);
  }
  return opts;
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (!opts.command || !['build', 'card', 'status', 'verify'].includes(opts.command)) {
    throw new Error('usage: node codemap.mjs build|card|status|verify --repo <root> [--out <dir>]');
  }
  if (opts.command === 'build') {
    const r = await buildCodemap({ repo: opts.repo, outDir: opts.out });
    console.log(`codemap @${r.sha7}: ${Object.keys(r.map.files).length} files, ${r.map.symbols.length} symbols, ${r.map.tools.length} tools, ${Math.round(r.ms)} ms`);
    return 0;
  }
  if (opts.command === 'card') {
    process.stdout.write(cardText({ repo: opts.repo, outDir: opts.out, query: opts.positional.join(' ') }) + '\n');
    return 0;
  }
  if (opts.command === 'status') {
    process.stdout.write(statusText({ repo: opts.repo, outDir: opts.out }));
    return 0;
  }
  const v = verifyCodemap({ repo: opts.repo, outDir: opts.out });
  if (!v.ok) {
    console.error(`codemap verify: ${v.misses.length}/${v.total} mismatches`);
    for (const m of v.misses.slice(0, 20)) console.error(`${m.file}:${m.line} ${m.id} missing ${m.token}`);
    return 1;
  }
  console.log(`codemap verify: ok (${v.total} entries)`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code; }, (e) => { console.error(e.message); process.exitCode = 1; });
}

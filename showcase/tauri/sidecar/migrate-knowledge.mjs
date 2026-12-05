// Copy-only migration for the keyword memory/routine triangle. Reads a copied Data tree (and optionally a copied
// Skills tree), writes a reviewable knowledge-index.json plus report into the lane migration folder. It never writes
// back into the input copy and never touches the live ~/Jarvis/Data tree.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : null; };
const dataDir = opt('data'), outDir = opt('out');
if (!dataDir || !outDir) throw new Error('Use: node migrate-knowledge.mjs --data <copied-Data> --out <lane-migration-dir> [--skills <copied-Skills>]');
const input = path.resolve(dataDir), output = path.resolve(outDir);
if (output === input || output.startsWith(input + path.sep)) throw new Error('The migration output folder must be outside the copied Data tree.');
const readJson = (f, fallback) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; } };
const norm = (s) => String(s ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
const STOP = new Set('the a an and or but to of in on at for with is are was were be it this that my me i you your his her its our their what how when where why can do does just like about from have has had will would should could not no yes so if then than called named use using make every time jarvis ochak ken wants want expects expect nothing anything something someone everyone really very still also into onto over under again once twice done keep keeps keeping said says say tell told make makes made get gets got go goes went'.split(' '));

// Measured one-off migration inventory from DESIGN-cli.md §3. This is data lineage, not runtime classification:
// the copied memory IDs are stable references, and each copied fact receives its reviewed primary subject.
const FACT_GROUPS = {
  outreach: 'f8569ad fddc424 f6ab1ee ff626bc fde5267 fd29744 f96d270 f4544f6 fcfc6f4 f14c3f6 ff8989f ff49f1f f497aba f3e45ce'.split(' '),
  apex: 'f5f48b8 fe9e549 fe955de f43abdf f614846 f64735f fc88ae1 fadf083 f914061 ff20ed9 f505860 f4deaeb ff30237 f49c4c3 f1494e6 fe2db4b'.split(' '),
  youtube: 'f65b15f f54a44c f2ce237 fd5dfc5 f530d22 f7b4a06 fc1538f f4008fd fe797aa f9e630b f229563'.split(' '),
  erp: 'feb6c22 f12a611 fd25ca4'.split(' '),
  docautomate: 'fbe3668 fe9ca66 ff5f445 fa04f02 f74a6ce f31e7b9 f691bf6 fc3d55a fe46420 fbcd247 f21c748 faf04b1'.split(' '),
  bounty: 'f377ff5 f3889ee f3cd0c6 f072f9e f0d7bd6 f8eb04c'.split(' '),
  agents: 'f9d04a1 f99e7d3 f581b6b f1a089e fc94ea8 f395b45 f898192 f180079 f3b2fd0 f176b24 fb6fe1a fe4bb9c f32c978 f4ed76b f3212eb fcaa62a fb786ac f02041b f77400a f6a67c9 fbe9467 fadac28 f7f220f fcc659e f1c96f9 fe27673 f88b11b f734cfb fd67c52 f5f67b8 feb286c'.split(' '),
  jarvis: 'f2c3dee fc6c70c f207eaf f605c8c faf1e5c f2fcd4e f2aebc2 fcc353d fcf9208 f3101a7 fb1ab7a f07f112 f90623f f5059dc f075cc0 f8d36f4 f98a93d fdba17b ffd3caf f21888c fae4b82 f0469fe f6b5c09 f969c1e fcf67f7 f638261 fc41047 f125e1b f18dfb4 f0cb1be ffae3bb f94fe20 fa99441 f0c6f22 fb01635 f15ae0f f095221 f071a48 f48b0a8 f700b6a f3d0814'.split(' '),
  devin: 'f9fd33e f683fd0'.split(' '),
};
const FACT_PRIMARY = new Map();
for (const [subject, ids] of Object.entries(FACT_GROUPS)) for (const id of ids) FACT_PRIMARY.set(id, subject);
const SKILL_KEYWORDS = {
  'agent-cli-control': ['agents', 'cli', 'jarvis'],
  'approval-gate-review': ['agents', 'review', 'jarvis'],
  'clipboard-notepad-entry': ['windows', 'clipboard', 'jarvis'],
  'continuous-orchestration': ['agents', 'orchestration', 'jarvis'],
  'curate-saved-facts-split': ['memory', 'jarvis'],
  'design-brief-for-agent': ['design', 'agents', 'prompts'],
  'erp-lifecycle': ['erp'],
  'file-agent-prompts-archive': ['agents', 'prompts'],
  'idle-closeout-job': ['jarvis', 'closeout', 'jobs'],
  'powershell-clipboard-copy': ['windows', 'powershell', 'clipboard'],
  'prefer-git-bash-on-path': ['windows', 'shell'],
  'shell-quote-discipline': ['windows', 'shell', 'powershell'],
  'summarize-devin-map-handoff': ['agents', 'devin', 'projectmap'],
  'tenderops-server-gate': ['docautomate', 'server', 'erp'],
  'verify-project-head': ['git', 'agents'],
  'youtube-studio-per-channel': ['youtube', 'chrome'],
};
const JOB_KEYWORDS = {
  j0263d3: ['youtube', 'claude-code', 'status'],
  j368d4a: ['youtube', 'ghostfaceos', 'shorts'],
  jb32975: ['youtube', 'xelz', 'price-tag', 'shorts'],
  j484c75: ['jarvis', 'closeout'],
};
const SUBJECTS = {
  outreach: ['outreach', 'gmail'], apex: ['apex'], youtube: ['youtube', 'you tube', 'yt', 'shorts', 'price tag'],
  xelz: ['xelz', 'xel'], ghostfaceos: ['ghostfaceos', 'ghostface os'], erp: ['erp'], docautomate: ['docautomate', 'doc automate'],
  bounty: ['bounty'], agents: ['agents', 'agent'], jarvis: ['jarvis'], devin: ['devin'], server: ['server'], windows: ['windows'],
  chrome: ['chrome'], shell: ['shell'], powershell: ['powershell'], clipboard: ['clipboard'], memory: ['memory'], review: ['review'],
  closeout: ['closeout'], jobs: ['jobs', 'job'], prompts: ['prompts', 'prompt'], projectmap: ['projectmap', 'project map'], cli: ['cli'],
  orchestration: ['orchestration'], design: ['design'], git: ['git'], status: ['status'], shorts: ['shorts'], 'price-tag': ['price tag'],
  'claude-code': ['claude code', 'claude-code'],
};
const canonicalHits = (text) => {
  const n = ` ${norm(text)} `;
  const hits = [];
  for (const [subject, aliases] of Object.entries(SUBJECTS)) if (aliases.some((a) => n.includes(` ${norm(a)} `))) hits.push(subject);
  return hits;
};
function fallbackKeywords(text, fallback) {
  const ws = norm(text).split(' ').filter((w) => w.length > 2 && !STOP.has(w));
  const score = new Map();
  for (const w of ws) score.set(w, (score.get(w) ?? 0) + w.length / 10);
  const out = [...score.entries()].sort((a, b) => b[1] - a[1]).map(([w]) => w).filter((w) => !/^\d+$/.test(w)).slice(0, 2);
  if (!out.length && fallback) out.push(norm(fallback).split(' ')[0]);
  return out.filter(Boolean);
}
function keywordsFrom(text, fallback, curated = []) {
  return [...new Set([...curated, ...canonicalHits(text)])].slice(0, 5).length
    ? [...new Set([...curated, ...canonicalHits(text)])].slice(0, 5)
    : fallbackKeywords(text, fallback).slice(0, 3);
}
function parseSkill(file, slug) {
  const text = fs.readFileSync(file, 'utf8');
  const m = /^---\r?\n([^]*?)\r?\n---\r?\n?([^]*)$/.exec(text);
  const head = {};
  for (const line of (m?.[1] ?? '').split(/\r?\n/)) {
    const kv = /^([a-z_-]+):\s*(.*)$/i.exec(line);
    if (kv) head[kv[1].toLowerCase()] = kv[2].trim().replace(/^['"]|['"]$/g, '');
  }
  return { slug, name: head.name || slug, description: head.description || '', steps: (m ? m[2] : text).trim() };
}
const index = { version: 1, subjects: {}, entries: {} };
const report = { input, output, at: new Date().toISOString(), migrated: { facts: 0, skills: 0, jobs: 0 }, needsReview: [], notes: ['Legacy entries had no typed/voice provenance; migration infers keywords deterministically from their own text and marks every entry legacyMigrated for operator review.'] };
function put(kind, id, entry, keywords) {
  index.entries[`${kind}:${id}`] = { kind, id, legacyMigrated: true, ...entry, keywords };
  for (const k of keywords) index.subjects[k] ??= { label: k, aliases: SUBJECTS[k] ?? [k] };
  report.migrated[`${kind}s`] = (report.migrated[`${kind}s`] ?? 0) + 1;
  report.needsReview.push(`${kind}:${id}`);
}
const memory = readJson(path.join(input, 'memory.json'), { facts: [] });
for (const f of memory.facts ?? []) {
  const keywords = keywordsFrom(f.text, 'memory', FACT_PRIMARY.has(f.id) ? [FACT_PRIMARY.get(f.id)] : []);
  put('fact', f.id, {
    memoryType: f.rule === true ? 'rule' : 'history',
    context: String(f.text ?? '').slice(0, 400),
  }, keywords);
}
const skillsDir = path.resolve(opt('skills') ?? path.join(path.dirname(input), 'Skills'));
if (fs.existsSync(skillsDir)) for (const slug of fs.readdirSync(skillsDir)) {
  const file = path.join(skillsDir, slug, 'SKILL.md');
  if (!fs.existsSync(file)) continue;
  const s = parseSkill(file, slug);
  const keywords = keywordsFrom(`${s.name} ${s.description}`, slug, SKILL_KEYWORDS[slug] ?? []);
  put('skill', slug, {
    name: s.name,
    project: keywords[0] ?? slug,
    paths: [file],
    howToSummary: s.description || `Follow the ${s.name} steps.`,
    context: String(s.description || s.name).slice(0, 400),
  }, keywords);
}
const jobs = readJson(path.join(input, 'jobs.json'), { jobs: [] });
for (const j of jobs.jobs ?? []) {
  const keywords = keywordsFrom(`${j.title} ${j.brief}`, 'routine', JOB_KEYWORDS[j.id] ?? []);
  put('job', j.id, {
    why: String(j.brief ?? j.title ?? '').split(/[.!?]\s/)[0].slice(0, 240) || j.title,
    when: j.due ? new Date(j.due).toISOString() : 'not currently scheduled',
    frequency: j.repeat ?? 'once',
    service: j.type ?? 'agent',
    accounts: [j.subagent ?? 'local Jarvis'],
    access: 'runs as a background Jarvis agent with its saved brief; legacy migration recorded no extra account access',
    context: `${j.title}: ${String(j.brief ?? '').slice(0, 320)}`,
  }, keywords);
}
fs.mkdirSync(output, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(output, 'knowledge-index.json'), JSON.stringify(index, null, 2), { mode: 0o600 });
fs.writeFileSync(path.join(output, 'migration-report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
console.log(JSON.stringify({ output, entries: Object.keys(index.entries).length, subjects: Object.keys(index.subjects).length, needsReview: report.needsReview.length }));

// The project registry over the ledger (ledger.mjs): which projects are tracked, a look at each one's git state
// (gitprobe.mjs) at launch and every 15 minutes, and the status view the chat is given. Until now Jarvis had no
// record of any project: "where does X stand" was answered from the conversation, or by running git afresh, and
// agents were sent out only to poll.
//   - A project is tracked only on the operator's own press (a trusted question): never on the model's say, never by
//     Skip Allow prompts, never by an untrusted answer.
//   - A project is its repository (git's common directory), not a path: the same repository is one project however
//     its folder is spelled and whichever of its worktrees it is found from.
//   - A look that fails changes nothing: what was last seen stays and ages, and the view says both.
//   - The view never fills in what was not measured: who is working there, and the remote itself (no fetch is made).
//   - A ledger that can not be written never blocks an answer: the view is given from what is on record.
// Until lanes and work items exist, every tracked project counts as active (looked at every 15 minutes).
// Tested in test/projects.test.mjs; wired in sidekick.mjs.
import { z } from 'zod';
import { freshness, newProjectId } from './ledger.mjs';

export const ACTIVE_EVERY_MS = 15 * 60_000;
// One cycle starts no new look after this long; the projects not reached wait for the next one.
export const CYCLE_BUDGET_MS = 30_000;
// A status asked for within this long of the last look is answered from it.
const REMEASURE_AFTER_MS = 60_000;
const OFF = 'The project ledger is switched off ("ledger": false in the settings), so nothing is tracked or looked at.';
const PROBE = { kind: 'probe', id: 'git' }, OPERATOR = { kind: 'operator', id: 'press' };
const PRESS = { class: 'operator', source: 'trusted-press' };

const one = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const fold = (p) => { const s = String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, ''); return process.platform === 'win32' ? s.toLowerCase() : s; };
const sameDir = (a, b) => fold(a) === fold(b);
const inside = (child, dir) => { const c = fold(child), d = fold(dir); return !!d && (c === d || c.startsWith(`${d}/`)); };
const ago = (ms) => {
  if (ms < 45_000) return 'just now';
  const m = Math.round(ms / 60_000);
  if (m < 90) return `${m} min ago`;
  const h = Math.round(ms / 3600_000);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
};
const span = (ms) => (ms < 45_000 ? 'under a minute' : ago(ms).replace(/ ago$/, ''));
const dirty = (w) => [w.modified ? `${w.modified} modified` : '', w.untracked ? `${w.untracked} untracked` : '', w.conflicted ? `${w.conflicted} in conflict` : ''].filter(Boolean).join(', ') || 'clean';
const at = (w) => `${w.branch ?? 'detached HEAD'} @ ${w.head ? w.head.slice(0, 7) : 'no commit yet'}`;

function worktreeLine(w) {
  if (w.prunable) return `- ${w.path}: ${at(w)}; its folder is gone`;
  if (w.error) return `- ${w.path}: ${at(w)}; not looked at: ${w.error}`;
  const up = !w.upstream ? 'no upstream' : w.ahead == null ? `its upstream ${w.upstream} is gone` : `${w.ahead} ahead of and ${w.behind} behind ${w.upstream} as of the last fetch`;
  return `- ${w.path}: ${at(w)}, ${dirty(w)}, ${up}`;
}

/** One project as the chat is told it: what was measured, how old that is, and what is not known. No blank lines. */
export function statusText(p, { now = Date.now() } = {}) {
  const L = [`PROJECT ${p.name}${p.aliases.length ? ` (also: ${p.aliases.join(', ')})` : ''}${p.archived ? ' [no longer tracked]' : ''}`, `Root: ${p.roots[0].path}`];
  if (p.goals.length) L.push(`Goals (as the operator stated them): ${p.goals.join('; ')}`);
  const o = p.observed.git, err = p.probeError.git;
  const failing = err ? `could not be looked at ${now - err.at < 45_000 ? 'just now' : `since ${ago(now - err.at)}`}: ${err.error}` : '';
  if (!o) L.push(`Git: not measured${failing ? `; ${failing}` : ' yet'}`);
  else {
    const f = freshness('git', o.at, now);
    L.push(`Git: ${f.stale ? `STALE, last measured ${ago(f.ageMs)}` : `measured ${ago(f.ageMs)}`}${failing ? `; ${failing}` : ''}${o.changedAt != null && o.at - o.changedAt >= 60_000 ? `; unchanged for ${span(now - o.changedAt)}` : ''}`);
    if (o.data.remotes?.length) L.push(`Remotes: ${o.data.remotes.map((r) => `${r.name} ${r.url}`).join('; ')}`);
    for (const w of o.data.worktrees ?? []) L.push(worktreeLine(w));
    if (o.data.more) L.push(`- and ${o.data.more} more worktree${o.data.more === 1 ? '' : 's'} not looked at`);
  }
  L.push('Not measured: who is working here (no lanes are on record yet); the remote itself (no fetch is ever made).');
  return L.join('\n');
}

/**
 * ledger: createLedger's. probe: createGitProbe's. checkRoot(path) → { level, reason, path } (safety.mjs
 * checkLedgerRoot): asked about every folder that is looked at, each time. ask(opts) → the overlay's question; with
 * trustedOnly it answers { text, trusted }.
 * enabled(): the "ledger" setting. now(): ms. log(kind, data). cycleBudgetMs: for tests.
 */
export function createProjects({ ledger, probe, checkRoot = (p) => ({ level: 'safe', path: p }), ask, userName = 'the user', enabled = () => true, now = () => Date.now(), log = () => {}, cycleBudgetMs = CYCLE_BUDGET_MS }) {
  const tracked = () => ledger.projects();
  const byId = (id) => ledger.projects({ archived: true }).find((p) => p.id === id) ?? null;
  const called = (p, lc) => [p.name, ...p.aliases].some((n) => n.toLowerCase() === lc);
  const placesOf = (p) => [...p.roots.map((r) => r.path), ...(p.observed.git?.data.worktrees ?? []).map((w) => w.path)];

  /** A tracked project by its id, its name or another name for it, or a folder in any of its worktrees. */
  function find(q) {
    const s = String(q ?? '').trim();
    if (!s) return null;
    const list = tracked(), lc = s.toLowerCase();
    return list.find((p) => p.id === s) ?? list.find((p) => called(p, lc)) ?? (/[\\/]/.test(s) ? list.find((p) => placesOf(p).some((d) => inside(s, d))) : null) ?? null;
  }

  // What a look found goes on record: the facts when they changed, "the same" when they did not, a failure once
  // (the same failure again adds nothing). → true when it was recorded. Never throws.
  function record(p, r) {
    try {
      const cur = byId(p.id) ?? p;
      if (r.ok) {
        const held = cur.observed.git;
        const same = !!held && JSON.stringify(held.data) === JSON.stringify(r.data);
        ledger.append({ actor: PROBE, type: 'project.observed', project: p.id, ev: { class: 'measured', source: 'git', at: r.at }, data: same ? { same: true } : r.data });
      } else if (cur.probeError.git?.error !== r.error) {
        ledger.append({ actor: PROBE, type: 'project.probe_failed', project: p.id, ev: { class: 'measured', source: 'git', at: r.at }, data: { error: r.error } });
      }
      return true;
    } catch (e) { log('ledger_error', { project: p.id, error: one(e?.message ?? e, 160) }); return false; }
  }
  // The folder rule is asked about every folder git is run in, at every look: the one named, the main checkout and
  // each worktree (the probe asks before it runs git there). Not only once, about the folder named when tracking began.
  const mayLook = (dir) => { const v = checkRoot(dir); return v.level === 'block' ? v.reason : null; };
  const look = (dir) => probe.look(dir, { mayLook });
  const identify = (dir) => probe.identify(dir, { mayLook });
  const lookAt = async (p) => { const r = await look(p.roots[0].path); return { r, recorded: record(p, r) }; };

  // Only a real press on the first choice counts. Anything else (no answer, an untrusted one, the second choice)
  // records nothing. signal: the request it is asked in, so a Stop closes the question (which then counts as no answer).
  async function confirm(question, choices, signal) {
    const a = await ask({ placeholder: question, choices, choiceValues: ['yes', 'no'], trustedOnly: true }, signal);
    if (!(a && typeof a === 'object' && a.trusted === true && a.text === 'yes')) throw new Error(`Not recorded: ${userName} didn't confirm it with their own press.`);
  }

  /** Starts tracking a repository, after the operator's press. → { project, created, again, alias }. */
  async function register({ name, root } = {}, signal) {
    if (!enabled()) throw new Error(OFF);
    const label = one(name, 80);
    if (!label) throw new Error(`A project needs a name: what ${userName} calls it.`);
    if (!String(root ?? '').trim()) throw new Error("It needs the project's folder (a git repository).");
    const v = checkRoot(String(root).trim());
    if (v.level === 'block') throw new Error(`Can't track ${root}: ${v.reason}`);
    // Identity is deliberately limited to metadata: which repository this is and where its main checkout is.
    // Remotes and working-tree state are measurement, and those wait for the operator's press (or an earlier one).
    const identity = await identify(v.path);
    if (!identity.ok) throw new Error(`${root} can't be tracked: ${identity.error}. Only git repositories can be tracked for now.`);
    const all = ledger.projects({ archived: true }), lc = label.toLowerCase();
    // The same repository is the same project, wherever it was found from.
    const existing = all.find((p) => p.commonDir && sameDir(p.commonDir, identity.data.commonDir)) ?? null;
    const clash = all.find((p) => p !== existing && !p.archived && called(p, lc));
    if (clash) throw new Error(`"${label}" is already the name of another tracked project (${clash.roots[0].path}). Pick another name.`);
    const known = !!existing && called(existing, lc);
    // The main checkout is its root (git lists it first), whichever worktree it was found from.
    const main = identity.data.worktrees[0]?.path ?? identity.data.root;
    // The folder that goes on record must pass the rule itself: naming a worktree does not open its main checkout.
    const m = sameDir(main, v.path) ? v : checkRoot(main);
    if (m.level === 'block') throw new Error(`Can't track ${root}: its main checkout is ${main}. ${m.reason}`);
    let id = existing?.id;
    const alreadyChosen = existing && !existing.archived && known;
    if (!alreadyChosen) {
      await confirm(
        !existing ? `Track "${label}" (${main}) in the project ledger? Jarvis will look at its git state, read-only, at launch and every 15 minutes.`
          : existing.archived ? `Track "${existing.name}" again${known ? '' : `, also as "${label}"`}?`
            : `"${existing.name}" is already tracked for this repository. Also call it "${label}"?`,
        ['Track it', "Don't"], signal);
    }
    // Only now measure. A new project is still declared even when this first measurement fails: the press chose it.
    const measured = await look(main);
    if (!alreadyChosen) {
      if (!existing) {
        id = newProjectId();
        ledger.append({ actor: OPERATOR, type: 'project.declared', project: id, ev: PRESS, data: { name: label, root: main, commonDir: identity.data.commonDir, remotes: measured.ok ? measured.data.remotes : [] } });
      } else {
        if (existing.archived) ledger.append({ actor: OPERATOR, type: 'project.archived', project: id, ev: PRESS, data: { archived: false } });
        if (!known) ledger.append({ actor: OPERATOR, type: 'project.updated', project: id, ev: PRESS, data: { aliases: [...existing.aliases, label].slice(-10) } });
      }
    }
    const p = byId(id);
    // On record goes a look from its root, so every look of this project is comparable with the last one.
    record(p, measured);
    return { project: byId(id), created: !existing, again: !!existing?.archived, alias: !!existing && !known };
  }

  /** Stops tracking a project, after the operator's press. Its record stays. → the project as it was. */
  async function remove(q, signal) {
    if (!enabled()) throw new Error(OFF);
    const p = find(q);
    if (!p) throw new Error(`No tracked project matches "${one(q, 80)}". Tracked: ${tracked().map((x) => x.name).join(', ') || 'none'}.`);
    await confirm(`Stop tracking "${p.name}"? Its record is kept, and nothing in its folder is touched.`, ['Stop tracking', 'Keep it'], signal);
    ledger.append({ actor: OPERATOR, type: 'project.archived', project: p.id, ev: PRESS, data: { archived: true } });
    return p;
  }

  let running = null;
  async function cycle() {
    const t0 = Date.now(), list = tracked();
    let ok = 0, failed = 0, skipped = 0;
    for (const p of list) {
      if (Date.now() - t0 > cycleBudgetMs) { skipped++; continue; }
      const { r, recorded } = await lookAt(p);
      if (r.ok && recorded) ok++; else failed++;
    }
    const out = { projects: list.length, ok, failed, skipped, ms: Date.now() - t0 };
    if (list.length) { await ledger.saveSnapshot(); log('ledger_reconcile', out); }
    return out;
  }
  /** Looks at every tracked project again. One cycle at a time: a call during one gets that one's result. */
  function reconcile() {
    if (!enabled()) return Promise.resolve({ projects: 0, ok: 0, failed: 0, skipped: 0, ms: 0, off: true });
    return (running ??= cycle().finally(() => { running = null; }));
  }

  /** The view of one project (by name, another name, or a folder in it) or of all of them. It looks again first when
   *  the last look is older than a minute; refresh: true always looks, false never does. */
  async function status(q, { refresh } = {}) {
    if (!enabled()) return OFF;
    const names = () => tracked().map((p) => p.name).join(', ');
    let list = String(q ?? '').trim() ? [find(q)].filter(Boolean) : tracked();
    if (String(q ?? '').trim() && !list.length) return `No tracked project matches "${one(q, 80)}". Tracked: ${names() || 'none'}.`;
    if (!list.length) return `No project is tracked yet. When ${userName} asks to track one, use project_register with its name and folder.`;
    if (refresh !== false) {
      for (const p of list) {
        const o = p.observed.git;
        if (refresh === true || !o || now() - o.at > REMEASURE_AFTER_MS) await lookAt(p);
      }
      list = list.map((p) => byId(p.id) ?? p);
    }
    const h = ledger.health();
    return `${list.map((p) => statusText(p, { now: now() })).join('\n\n')}${h.badLines ? `\n\nThe record has ${h.badLines} line${h.badLines === 1 ? '' : 's'} that could not be read (skipped; everything else is intact).` : ''}`;
  }

  /** One line for the live state: each tracked project's main checkout and how old that knowledge is. '' with none. */
  function liveLine() {
    if (!enabled()) return '';
    const list = tracked();
    if (!list.length) return '';
    const t = now();
    const part = (p) => {
      const o = p.observed.git;
      if (!o) return `${p.name}: not measured yet`;
      const w = o.data.worktrees?.[0], more = (o.data.worktrees?.length ?? 1) - 1 + (o.data.more ?? 0), f = freshness('git', o.at, t);
      return `${p.name}: ${w ? `${at(w)}, ${w.prunable || w.error ? 'not looked at' : dirty(w)}` : 'no worktree'}${more > 0 ? `, +${more} worktree${more === 1 ? '' : 's'}` : ''} (${f.stale ? 'STALE, ' : ''}measured ${ago(f.ageMs)})`;
    };
    return `- Projects on record (the ledger; project_status re-measures and gives the full view): ${list.slice(0, 6).map(part).join('; ')}${list.length > 6 ? `; and ${list.length - 6} more` : ''}.`;
  }

  const tools = [
    {
      name: 'project_status',
      description: `What the project ledger has on record for a tracked project, or for all of them: where it is, the branch and commit of each of its worktrees, how many files are changed, and how old that knowledge is. It looks again first (read-only git, never a fetch) unless it looked in the last minute. Use it when ${userName} asks where a project stands, and before starting or handing off work on one, instead of running git yourself for these facts. Where it says "not measured" or "STALE", say so too: never fill it in. project: its name, another name for it, or a folder in it; leave out for all of them. refresh: true to look again whatever the age, false to answer from the record alone.`,
      parameters: z.object({ project: z.string().max(400).optional(), refresh: z.boolean().optional() }),
      execute: async ({ project, refresh } = {}) => status(project, { refresh }),
    },
    {
      name: 'project_register',
      description: `Start tracking a project in the ledger, or stop: only when ${userName} asks for exactly that. It asks them first, and only their own press on the question counts, so say one short line that it is waiting for them. name: what they call the project. root: its folder, a git repository (any of its worktrees). remove: true to stop tracking it (its record is kept, nothing in its folder is touched).`,
      parameters: z.object({ name: z.string().min(1).max(80), root: z.string().max(400).optional(), remove: z.boolean().optional() }),
      execute: async ({ name, root, remove: stop } = {}, ctx) => {
        if (!enabled()) return OFF;
        if (stop) { const p = await remove(name, ctx?.signal); return `No longer tracking "${p.name}". Its record is kept.`; }
        const { project, created, again, alias } = await register({ name, root }, ctx?.signal);
        const head = again ? `Tracking "${project.name}" again.` : created ? `Tracking "${project.name}".` : alias ? `Already tracked as "${project.name}"; "${one(name, 80)}" is now another name for it.` : `Already tracked as "${project.name}".`;
        return `${head}\n${statusText(project, { now: now() })}`;
      },
    },
  ];

  return { register, remove, reconcile, status, liveLine, find, tools };
}

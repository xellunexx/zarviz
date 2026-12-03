// What Sidekick may do on its own, what needs a yes from the user first, and what it never does.
// Pure functions so every rule is tested (test/safety.test.mjs). When unsure, ask; never guess "safe".
import dns from 'node:dns/promises';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
// Rules work on forward-slash paths everywhere, so a Windows path (C:\Users\ken\.ssh) meets the same checks.
const path = nodePath.posix;
const slash = (p) => String(p ?? '').replace(/\\/g, '/');
const isAbs = (p) => p.startsWith('/') || /^[a-z]:\//i.test(p);

export const SAFE = 'safe', ASK = 'ask', BLOCK = 'block';
export const OP_SELF_READ = 'self_read';
export const OP_SELF_EXEC_RO = 'self_execute_readonly';
export const OP_SELF_WRITE = 'self_write';
export const OP_EXT_WRITE = 'external_write';
export const OP_TEMP_DIAG = 'temp_diagnostic';
export const OP_READ = 'read';
export const OP_EXEC = 'execute';
const verdict = (level, reason = '', extra = null) => (extra ? { level, reason, ...extra } : { level, reason });

// Secrets: keys, tokens, passwords, browser cookies and the keychain. Never read, never sent anywhere.
const SECRET = [
  /(^|\/)\.ssh(\/|$)/, /(^|\/)\.gnupg(\/|$)/, /(^|\/)\.aws(\/|$)/, /(^|\/)\.azure(\/|$)/, /(^|\/)\.kube\/config$/,
  /(^|\/)\.docker\/config\.json$/, /(^|\/)\.netrc$/, /(^|\/)\.npmrc$/, /(^|\/)\.pypirc$/, /(^|\/)\.git-credentials$/,
  /(^|\/)\.config\/gh(\/|$)/, /(^|\/)\.config\/gcloud(\/|$)/, /(^|\/)\.gg\/auth\.json$/, /(^|\/)Jarvis\/Data\/secrets\.json$/i, /(^|\/)\.tauri(\/|$)/,
  /(^|\/)Library\/Keychains(\/|$)/, /(^|\/)Library\/Cookies(\/|$)/, /\/(Cookies|Login Data|Web Data)(-journal)?$/,
  /(^|\/)\.env(\.[\w-]+)?$/, /\.(pem|p12|pfx|key|keystore|jks)$/i, /(^|\/)id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/,
  /(^|\/)\.(bash|zsh|fish)_history$/, /(^|\/)\.zsh_sessions(\/|$)/,
  /(^|\/)AppData\/(Roaming\/Microsoft\/(Credentials|Protect|Crypto)|Local\/Microsoft\/Credentials)(\/|$)/i, /\/(User Data|Profiles)\/.*\/(Cookies|Login Data|logins\.json|key4\.db)$/i,
  // Linux: GNOME's keyring and KDE's wallet, pass, the NSS certificate store and Firefox's saved logins and cookies.
  /(^|\/)\.local\/share\/(keyrings|kwalletd)(\/|$)/, /(^|\/)\.password-store(\/|$)/, /(^|\/)\.pki(\/|$)/,
  /(^|\/)\.mozilla\/.*\/(cookies\.sqlite|logins\.json|key4\.db|cert9\.db)$/,
];
// Other apps' private data and synced libraries: reading these sets off macOS privacy prompts.
const PRIVATE = [
  /(^|\/)Library\/(Containers|Group Containers|Application Support\/com\.apple\.TCC|Mail|Messages|Safari|Calendars|Photos|Accounts)(\/|$)/,
  /(^|\/)Pictures\/Photos Library\.photoslibrary(\/|$)/, /(^|\/)Music\/(Music|iTunes)(\/|$)/,
  /(^|\/)AppData\/Local\/Packages(\/|$)/i,
];
// Writing here could let something run on its own later, or break the Mac.
const NO_WRITE = [
  /(^|\/)\.(zshrc|zprofile|zshenv|zlogin|bashrc|bash_profile|profile|login|inputrc)$/, /(^|\/)\.config\/fish(\/|$)/,
  /(^|\/)Library\/(LaunchAgents|LaunchDaemons|StartupItems|Preferences|Keychains|Application Support\/com\.apple)(\/|$)/,
  /(^|\/)\.gitconfig$/, /(^|\/)\.ssh(\/|$)/, /(^|\/)\.gg(\/|$)/, /(^|\/)\.tauri(\/|$)/, /\.app(\/|$)/, /(^|\/)crontab$/,
  /\/Start Menu\/Programs\/Startup(\/|$)/i, /(^|\/)Documents\/(Windows)?PowerShell\/.*profile\.ps1$/i, /^[a-z]:\/(Windows|Program Files( \(x86\))?|ProgramData)(\/|$)/i,
  // Linux: what starts at login (autostart entries, systemd user units, session environment), app launchers and
  // D-Bus services (each names a program the desktop runs), and the X session's startup files.
  /(^|\/)\.config\/(autostart|autostart-scripts|systemd|environment\.d|plasma-workspace\/(env|shutdown))(\/|$)/,
  /(^|\/)\.local\/share\/(systemd|dbus-1|applications|kservices[56]?)(\/|$)/, /\.desktop$/i,
  /(^|\/)\.(xprofile|xinitrc|xsession|xsessionrc|pam_environment|bash_login|bash_logout)$/,
];
// Jarvis's own runtime data & skills folders: classified as `self_write` (blocked unless in-house edits are enabled
// and explicitly operator-approved). `Jarvis/Data/secrets.json` stays in SECRET and is NEVER readable or writable.
const SELF_DATA_WRITE = [/(^|\/)Jarvis\/(Skills|Data)(\/|$)/i];
// Safety policy & enforcement files: changes require once-only operator approval and revoke all session grants.
const SAFETY_POLICY_PATTERNS = [
  /(^|\/)showcase\/tauri\/sidecar\/(safety|selfedit|ccguard|agentpolicy)\.mjs$/i,
  /(^|\/)Jarvis\/Data\/agent-policies\.json$/i,
  /(^|\/)showcase\/tauri\/src-tauri\/hands-win\/src\/logic\.rs$/i,
  /(^|\/)showcase\/tauri\/src-tauri\/hands\/main\.swift$/i,
  /(^|\/)\.githooks(\/|$)/i,
];
const CRASH_DUMP_PATHS = [/(^|\/)AppData\/Local\/CrashDumps(\/|$)/i, /(^|\/)Library\/Logs\/DiagnosticReports(\/|$)/i];
export const TEMP_DIAG_SUBDIR = 'jarvis-diag';
const SYSTEM_ROOTS = ['/System', '/usr', '/bin', '/sbin', '/etc', '/private', '/Library', '/Applications', '/var', '/opt', '/cores'];

const norm = (p, home) => {
  const s = slash(p).trim(), h = slash(home);
  const abs = s === '~' ? h : s.startsWith('~/') ? path.join(h, s.slice(2)) : isAbs(s) ? s : path.join(h, s);
  return path.normalize(abs).replace(/(.)\/$/, '$1');
};
const rel = (abs, home) => { const h = slash(home); return abs === h ? '' : abs.startsWith(h + '/') ? abs.slice(h.length + 1) : abs; };
// Where a path really leads once symlinks are followed (also a dangling link, or a path not made yet): a link in a
// harmless folder can point into ~/.ssh or a startup file.
function realOf(abs, depth = 0) {
  if (depth > 8) return abs;
  try { return slash(fs.realpathSync.native(abs)); } catch {}
  const rest = [];
  let at = abs;
  for (let i = 0; i < 64; i++) {
    try {
      const st = fs.lstatSync(at);
      if (st.isSymbolicLink()) { const t = slash(fs.readlinkSync(at)); return realOf(path.join(isAbs(t) ? t : path.join(path.dirname(at), t), ...rest), depth + 1); }
      return path.join(slash(fs.realpathSync.native(at)), ...rest);
    } catch {
      const up = path.dirname(at);
      if (up === at) return abs;
      rest.unshift(path.basename(at)); at = up;
    }
  }
  return abs;
}
// The same path and where it really leads: every rule is checked against both.
// Windows puts a drive on a /-path (/tmp → D:/tmp) and may change letter case: that's the same path, not a link.
const samePath = (a, b) => { const k = (p) => (process.platform === 'win32' ? p.replace(/^[a-z]:(?=\/)/i, '').toLowerCase() : p); return k(a) === k(b); };
const bothOf = (abs) => { const r = realOf(abs); return samePath(r, abs) ? [abs] : [abs, r]; };

// Buttons that delete, pay, send or sign out: Sidekick needs the user's yes before clicking one,
// even if it was asked to "show" it. Kept in sync with RISKY in hands/main.swift.
export const RISKY_CLICK = /(?:^|[^\p{L}])(delete|remove|erase|destroy|wipe|reset|deactivate|close (my |your )?account|cancel (my |your |the )?(subscription|plan|membership|account|order)|unsubscribe|pay|purchase|buy|place (the |your )?order|checkout|check out|confirm (payment|order|purchase|transfer)|send|transfer|withdraw|uninstall|empty trash|discard|sign out|log out|logout|format|revoke|publish|eliminar|borrar|pagar|comprar|enviar|cerrar sesi[oó]n|supprimer|effacer|payer|acheter|envoyer|se d[eé]connecter|d[eé]connexion|l[oö]schen|entfernen|bezahlen|kaufen|senden|abmelden|excluir|apagar|terminar sess[aã]o|elimina|cancella|paga|acquista|invia|esci|verwijderen|betalen|kopen|verzenden|uitloggen|afmelden|padam|hapus|bayar|beli|hantar|kirim|log keluar|nyahlanggan)(?![\p{L}])|删除|刪除|移除|清空|支付|付款|购买|購買|发送|發送|退出登录|登出|注销|削除|消去|支払|購入|送信|ログアウト|退会|삭제|결제|구매|전송|보내기|로그아웃/iu;
export const isRiskyClick = (label) => RISKY_CLICK.test(String(label ?? ''));
// Which kind of risky click a label is ("Delete post" → "delete"), so one yes can cover the same kind and no other.
export function riskyKind(label) {
  const m = RISKY_CLICK.exec(String(label ?? ''));
  return m ? (m[1] ?? m[0]).toLowerCase().replace(/\s+/g, ' ') : null;
}

/** Tool arguments as they go in the activity log: anything typed into fields or files becomes its length. */
export function redactArgs(name, args = {}) {
  const len = (t) => `[${String(t ?? '').length} chars]`;
  // Steps that aren't a list (a model sent them as one string) are logged as their size only: they can hold typed
  // text too, and reading them as a list crashed the request before the tool could say what was wrong.
  if (name === 'act_in_app') return { ...args, steps: Array.isArray(args.steps) ? args.steps.map((s) => (['type', 'set', 'fill'].includes(s?.do) ? { ...s, text: len(s.text) } : s)) : args.steps == null ? [] : `[${typeof args.steps}, ${len(typeof args.steps === 'string' ? args.steps : JSON.stringify(args.steps)).slice(1)}` };
  if (name === 'write_file') return { path: args.path, content: len(args.content) };
  if (name === 'edit_file') return { path: args.path, old_text: len(args.old_text), new_text: len(args.new_text), ...(args.replace_all ? { replace_all: true } : {}) };
  if (name === 'request_self_edit_approval') return { files: args.files, reason: String(args.reason ?? '').slice(0, 120), test_command: args.test_command, scope: args.scope };
  // What goes to a connected app, a skill's steps and a job's brief can hold their words too.
  if (name === 'use_connection') return { ...args, args: len(args.args) };
  if (name === 'save_skill') return { ...args, steps: len(args.steps) };
  if (name === 'agent_policy') return { action: args.action, ...(args.id ? { id: args.id } : {}), ...(args.executable ? { executable: args.executable } : {}), ...(args.permission_profile ? { permission_profile: args.permission_profile } : {}), ...(args.fixed_args != null ? { fixed_args: Array.isArray(args.fixed_args) ? `[${args.fixed_args.length} args]` : `[${typeof args.fixed_args}]` } : {}), ...(args.prefix_args != null ? { prefix_args: Array.isArray(args.prefix_args) ? `[${args.prefix_args.length} args]` : `[${typeof args.prefix_args}]` } : {}), ...(args.source_path ? { source_path: args.source_path } : {}) };
  if (name === 'run_agent_policy') return { id: args.id, cwd: args.cwd, prompt: len(args.prompt), ...(args.dry_run ? { dry_run: true } : {}), ...(args.timeout_ms != null ? { timeout_ms: args.timeout_ms } : {}) };
  if (name === 'schedule_job') return { ...args, brief: len(args.brief) };
  if (name === 'holo_spawn') return { ...args, ...(args.code != null ? { code: len(args.code) } : {}) };
  return args;
}
/** A tool call's 'tool' line in the activity log, the same for Classic and Live: its arguments through redactArgs. */
export const toolLog = ({ turn, id, name, args }) => ({ turn, id, name, args: redactArgs(name, args ?? {}) });

/** Namespaced temporary diagnostic directory under the OS temp dir (safe scratch for dump/log analysis). */
export const tempDiagDir = (tmpDir = os.tmpdir()) => path.join(slash(tmpDir).replace(/(.)\/$/, '$1'), TEMP_DIAG_SUBDIR);

/** True if `p` (and its realpath) lives strictly inside `<tmpDir>/jarvis-diag/` (or `/tmp/jarvis-diag/`). */
export function isTempDiagPath(p, home, { tmpDir = os.tmpdir() } = {}) {
  const abs = norm(p, home);
  const all = bothOf(abs).map((x) => x.toLowerCase());
  const bases = [...new Set([tempDiagDir(tmpDir), realOf(tempDiagDir(tmpDir)), `/tmp/${TEMP_DIAG_SUBDIR}`, `/private/tmp/${TEMP_DIAG_SUBDIR}`])].map((b) => b.toLowerCase());
  return all.every((a) => bases.some((b) => a === b || a.startsWith(b + '/')));
}

/** True if `p` (or its realpath) is a Jarvis safety-policy / enforcement file. */
export function isSafetyPolicyPath(p, home = os.homedir()) {
  const abs = norm(p, home);
  return bothOf(abs).some((a) => SAFETY_POLICY_PATTERNS.some((re) => re.test(rel(a, home)) || re.test(a)));
}

/** True if `p` (or its realpath) belongs to Jarvis's own repo, build outputs, data, or skills. */
export function isSelfPath(p, home, selfDirs = []) {
  home = slash(home);
  const abs = norm(p, home), all = bothOf(abs);
  if (all.some((a) => SELF_DATA_WRITE.some((re) => re.test(rel(a, home)) || re.test(a)))) return true;
  if (selfDirs?.length && inReadOnly(abs, home, selfDirs)) return true;
  return false;
}

/** True if `p` is a Jarvis self-inspection path (repo, build/PDBs, logs, data, skills, or OS crash dumps). */
export function isSelfReadPath(p, home, selfDirs = []) {
  home = slash(home);
  const abs = norm(p, home), all = bothOf(abs);
  if (isSelfPath(abs, home, selfDirs)) return true;
  return all.some((a) => CRASH_DUMP_PATHS.some((re) => re.test(rel(a, home)) || re.test(a)));
}

/** read_file / list_files / search_files. Returns { level, reason, path, opClass }. */
export function checkRead(p, home, { recursive = false, selfDirs = [] } = {}) {
  home = slash(home);
  const abs = norm(p, home), all = bothOf(abs), hit = (list) => all.some((a) => list.some((re) => re.test(rel(a, home)) || re.test(a)));
  const opClass = isSelfReadPath(abs, home, selfDirs) ? OP_SELF_READ : OP_READ;
  if (hit(SECRET)) return { ...verdict(BLOCK, `${p} holds passwords or keys, so I never read it.`), path: abs, opClass };
  if (hit(PRIVATE)) return { ...verdict(BLOCK, `${p} is another app's private data. Reading it sets off macOS privacy prompts.`), path: abs, opClass };
  if (recursive && (abs === home || abs === '/' || /^[a-z]:$/i.test(abs) || abs === path.join(home, 'Library') || abs === path.join(home, 'AppData') || /^(\/Users|\/Volumes|\/home|[a-z]:\/Users)$/i.test(abs))) {
    return { ...verdict(BLOCK, `Searching all of ${p} reaches into other apps' data and sets off macOS privacy prompts. Pick a specific folder, or use Spotlight (mdfind) to find files by name.`), path: abs, opClass };
  }
  return { ...verdict(SAFE), path: abs, opClass };
}

// Read-only folders (the second brain's raw evidence folder, _raw or wherever it's set): reading is fine, changing anything never.
// Checked where the path really leads (links followed) and in any letter case on every platform: Linux can hold the
// folder on a disk that ignores case (exFAT, NTFS, a casefold ext4 folder, a network share), where _RAW is _raw.
export const READ_ONLY_REASON = 'That is raw evidence in your second brain, so it is read-only.';
const foldCase = (p) => p.toLowerCase();
// A read-only folder is a path, or { path, why } when it says why (Jarvis's own program and settings).
const roPath = (d) => (typeof d === 'string' ? d : d?.path ?? '');
const roWhy = (d) => (typeof d === 'object' && d?.why) || READ_ONLY_REASON;
/** The `readOnly` folder `p` is in (or is), or null. */
export function readOnlyHit(p, home, readOnly = []) {
  if (!readOnly?.length) return null;
  home = slash(home);
  const all = bothOf(norm(p, home)).map(foldCase);
  return readOnly.find((d) => { const o = norm(roPath(d), home); return [o, realOf(o)].map(foldCase).some((r) => all.some((a) => a === r || a.startsWith(r + '/'))); }) ?? null;
}
/** Whether `p` is in (or is) one of the `readOnly` folders. */
export const inReadOnly = (p, home, readOnly = []) => !!readOnlyHit(p, home, readOnly);
/** Why `p` can't be written: the reason of the read-only folder it's in. */
const roReason = (p, home, readOnly) => roWhy(readOnlyHit(p, home, readOnly));
// When operator-controlled self-edits are enabled (`selfEdit: true`), Jarvis's own dirs in `readOnly` transition
// to the explicit `self_write` approval gate (`selfEditGate`), while second-brain raw evidence (`READ_ONLY_REASON`)
// and any non-self read-only folders stay unconditionally BLOCKed.
const effectiveReadOnly = (readOnly, home, selfDirs, selfEdit) => {
  if (!selfEdit || !selfDirs?.length || !readOnly?.length) return readOnly;
  return readOnly.filter((d) => roWhy(d) === READ_ONLY_REASON || !isSelfPath(roPath(d), home, selfDirs));
};

// Code that names a read-only folder: inline (node -e, python -c, powershell -Command) or in a script a command runs
// (node patch.js). What code does with a path can't be told from outside, so naming one is enough to refuse it.
// Regression: on 29 Nov Jarvis wrote a script into ~/Jarvis and ran it with node to patch its own source, which
// write_file had refused. Paths are matched written out, with \\ or /, and from the home folder (~, $HOME, %USERPROFILE%).
const SCRIPT_FILE = /\.(m?js|cjs|ts|py|pyw|rb|pl|php|ps1|psm1|sh|bash|zsh|bat|cmd|vbs|js[ex]?)$/i;
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function namedReadOnly(text, home, readOnly = []) {
  if (!readOnly?.length || !text) return null;
  home = slash(home);
  const t = foldCase(String(text).replace(/\\+/g, '/'));
  const h = foldCase(home);
  return readOnly.find((d) => {
    const o = norm(roPath(d), home);
    return [o, realOf(o)].map(foldCase).some((r) => {
      const forms = [r, ...(r.startsWith(h + '/') ? ['~', '$home', '${home}', '%userprofile%', '$env:userprofile', '%homepath%'].map((x) => x + r.slice(h.length)) : [])];
      return forms.some((f) => new RegExp(escRe(f) + '(?=$|[/"\'\\x60\\s;,)\\]])').test(t));
    });
  }) ?? null;
}
/** The script files a command runs (node x.js, powershell -File x.ps1, ./x.sh, C:\x\run.bat), found from the folder it
 *  runs in: their text, small ones only. word: the program as written; args: what follows it. */
function scriptsRun(word, args, cwd, home) {
  const at = (a) => { const s = slash(a); return /^~/.test(s) ? norm(s, home) : isAbs(s) ? s : path.join(cwd, s); };
  const files = [word, ...args].filter((a) => a && !a.startsWith('-') && SCRIPT_FILE.test(a)).map(at);
  return files.flatMap((f) => { try { const st = fs.statSync(f); return st.isFile() && st.size < 512 * 1024 ? [fs.readFileSync(f, 'utf8')] : []; } catch { return []; } });
}

/** write_file / edit_file. Existing files need a yes; secrets, startup files and system folders never. `own`: a folder
 *  that is the writer's own (an agent's folder), where overwriting needs no yes; only where the path really leads counts.
 *  `readOnly`: folders nothing may be written in (see inReadOnly). `selfDirs` + `selfEdit`: classifies Jarvis's own
 *  repo, data and skills as `self_write` (BLOCK when `selfEdit` is false; ASK with `requiresApproval` when true).
 *  `tempDiag`: allows writing scratch diagnostic files under `<tmpDir>/jarvis-diag/`. */
export function checkWrite(p, home, { exists = false, own = null, readOnly = [], selfDirs = [], selfEdit = false, tempDiag = false, tmpDir = os.tmpdir(), writableDirs = [] } = {}) {
  home = slash(home);
  const abs = norm(p, home), r = rel(abs, home), all = bothOf(abs);
  const effRo = effectiveReadOnly(readOnly, home, selfDirs, selfEdit);
  if (inReadOnly(abs, home, effRo)) return { ...verdict(BLOCK, roReason(abs, home, effRo)), path: abs, opClass: isSelfPath(abs, home, selfDirs) ? OP_SELF_WRITE : OP_EXT_WRITE };
  if (all.some((a) => [...SECRET, ...NO_WRITE].some((re) => re.test(rel(a, home)) || re.test(a)))) {
    return { ...verdict(BLOCK, `${p} is a protected file (keys, settings, startup scripts or an app), so I won't write to it.`), path: abs, opClass: isSelfPath(abs, home, selfDirs) ? OP_SELF_WRITE : OP_EXT_WRITE };
  }
  const policyFile = isSafetyPolicyPath(abs, home);
  if (isSelfPath(abs, home, selfDirs)) {
    if (!selfEdit) {
      return {
        ...verdict(BLOCK, `${p} is part of Jarvis (${policyFile ? 'safety policy' : 'own code, data or skills'}). Turn on "Allow Jarvis in-house edits" to allow approved edits.`),
        path: abs, opClass: OP_SELF_WRITE, policyFile,
      };
    }
    return {
      ...verdict(ASK, `${policyFile ? 'Safety policy edit' : 'In-house edit'}: ${exists ? 'modify' : 'create'} ${r || abs}?`),
      path: abs, opClass: OP_SELF_WRITE, selfEdit: true, policyFile, requiresApproval: true,
    };
  }
  if (tempDiag && isTempDiagPath(abs, home, { tmpDir })) {
    return { ...verdict(SAFE), path: abs, opClass: OP_TEMP_DIAG };
  }
  const realHome = realOf(home);
  const extraRoots = (writableDirs ?? []).flatMap((d) => { const o = norm(roPath(d), home); return [o, realOf(o)]; }).map(foldCase);
  const inside = (a) => [home, realHome].some((h) => a.startsWith(h + '/'))
    || /^\/(private\/)?tmp\//.test(a)
    || extraRoots.some((d) => foldCase(a) === d || foldCase(a).startsWith(d + '/'));
  if (!all.every(inside)) {
    return { ...verdict(BLOCK, `I only write files inside your home folder, not ${p}.`), path: abs, opClass: OP_EXT_WRITE };
  }
  if (exists && own) {
    const o = norm(own, home), ro = realOf(o), within = (a) => [o, ro].some((d) => a === d || a.startsWith(d + '/'));
    if (all.every(within)) return { ...verdict(SAFE), path: abs, opClass: OP_EXT_WRITE };
  }
  if (exists) return { ...verdict(ASK, `Overwrite ${r || abs}?`), path: abs, opClass: OP_EXT_WRITE };
  return { ...verdict(SAFE), path: abs, opClass: OP_EXT_WRITE };
}

// Places in the home folder a coding tool's folder may never hold: keys, credentials, startup and login items.
const HELD = ['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.gg', '.claude', '.docker', '.password-store', '.config', '.local/share', 'Library',
  'AppData/Roaming/Microsoft', 'AppData/Local/Microsoft'];
// How a refusal says what the folder was wanted for. The rule is one; only who asked differs: a coding tool that
// would work in the folder, or the project ledger that would look at it (checkLedgerRoot).
const CODING_WORDS = { so: 'no coding tool works there', held: 'a folder no coding tool may change', locked: (why) => why };
const LEDGER_WORDS = { so: 'the project ledger does not look there', held: 'a locked folder, so the project ledger does not look there', locked: (why) => `${why} The project ledger does not look there either.` };
/** A folder a coding tool (Claude Code, Antigravity) may work in: anywhere a project can be, also outside the home
 *  folder, but never a read-only folder (Jarvis's own unless selfEdit is on, the second brain's evidence), a system or
 *  startup folder, a secrets folder, a whole drive or the whole home folder. path: where it really is (links followed, ~ expanded).
 *  words: how a refusal names what was asked for (a coding tool, unless the ledger asks). */
export function checkProjectFolder(p, home, { readOnly = [], exists = fs.existsSync, selfEdit = false, words = CODING_WORDS } = {}) {
  home = slash(home);
  const abs = norm(p, home), real = realOf(abs), all = [...new Set([abs, real])];
  const block = (reason) => ({ ...verdict(BLOCK, reason), path: real });
  const ro = readOnlyHit(abs, home, readOnly);
  if (ro) return block(words.locked(roWhy(ro)));
  if (all.some((a) => a === '/' || /^[a-z]:\/?$/i.test(a))) return block(`${p} is a whole drive. Pick the project's own folder in it.`);
  const realHome = realOf(home);
  if (all.some((a) => a === home || a === realHome)) return block(`${p} is your whole home folder. Pick the project's own folder in it.`);
  if (all.some((a) => SECRET.some((re) => re.test(rel(a, home)) || re.test(a)))) return block(`${p} holds passwords or keys, so ${words.so}.`);
  // The temp folder sits under /var and /private on macOS: a project there is fine.
  const tmp = realOf(slash(os.tmpdir())), inTmp = (a) => a === tmp || a.startsWith(tmp + '/');
  const writeLocked = selfEdit ? NO_WRITE : [...NO_WRITE, ...SELF_DATA_WRITE];
  const system = (a) => writeLocked.some((re) => re.test(rel(a, home)) || re.test(a)) || (!inTmp(a) && SYSTEM_ROOTS.some((r) => a === r || a.startsWith(r + '/')));
  if (all.some(system)) return block(`${p} is a system or startup folder, so ${words.so}.`);
  // Nor a folder that holds one of those (review fix, 29 Nov): the folder above the home folder, ~/Jarvis (it holds
  // Data), the folder Jarvis's checkout is in, AppData (startup items and saved credentials).
  const holds = (inner) => { const i = foldCase(inner); return all.some((a) => i.startsWith(foldCase(a) + '/')); };
  if (holds(home) || holds(realHome)) return block(`${p} holds your home folder. Pick the project's own folder in it.`);
  const lockedIn = readOnly.find((d) => { const o = norm(roPath(d), home); return holds(o) || holds(realOf(o)); });
  if (lockedIn) return block(`${p} holds ${words.held}. ${roWhy(lockedIn)}`);
  const anchor = (r) => path.join(home, r);
  if (HELD.some((r) => holds(anchor(r)) || all.some((a) => foldCase(a) === foldCase(anchor(r))))) return block(`${p} holds passwords, keys or startup settings, so ${words.so}.`);
  if (!exists(real)) return block(`${p} doesn't exist.`);
  if (!fs.statSync(real).isDirectory()) return block(`${p} isn't a folder.`);
  return { ...verdict(SAFE), path: real };
}

/** A folder the project ledger may look at (gitprobe.mjs: fixed git commands that only look): exactly the folders a
 *  coding tool may work in (the same rule, the same `readOnly` list), plus the `lookable` folders (Jarvis's own
 *  program checkout) and what is inside them, since looking is not changing. Every other lock stands: never the second
 *  brain's raw evidence, Jarvis's own settings and memory, a whole drive, the whole home folder, a secrets, system or
 *  startup folder, or a folder that holds one of those. path: where it really is (links followed, ~ expanded).
 *  Regression (1 Dec): written first with no read-only list at all, it let through the raw evidence, the folder
 *  holding it, the folder holding Jarvis's checkout and the folder holding Jarvis's settings. */
export function checkLedgerRoot(p, home, { readOnly = [], lookable = [], exists = fs.existsSync } = {}) {
  const h = slash(home), spots = (d) => { const o = norm(d, h); return [o, realOf(o)].map(foldCase); };
  const here = spots(p), own = lookable.flatMap(spots);
  const inOwn = own.some((o) => here.some((a) => a === o || a.startsWith(o + '/')));
  // Inside Jarvis's own program the locks on that program do not count; a lock on anything else still does.
  const locked = inOwn ? readOnly.filter((d) => !spots(roPath(d)).some((s) => own.includes(s))) : readOnly;
  return checkProjectFolder(p, home, { readOnly: locked, exists, words: LEDGER_WORDS });
}

// ---------- shell commands ----------

// Split into simple commands on ; && || | & and newlines, outside quotes. Returns null if quoting is unbalanced.
export function splitCommand(cmd) {
  const parts = []; let cur = '', q = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) { cur += c; if (c === q) q = null; else if (c === '\\' && q === '"') cur += cmd[++i] ?? ''; continue; }
    if (c === '\\') { cur += c + (cmd[++i] ?? ''); continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    // 2>&1, <&3 and &>file are redirects, not "run in the background".
    if (c === '&' && (cmd[i - 1] === '>' || cmd[i - 1] === '<' || (cmd[i + 1] === '>' && cmd[i - 1] !== '&'))) { cur += c; continue; }
    if (c === ';' || c === '\n' || c === '|' || c === '&') {
      if (cur.trim()) parts.push({ text: cur.trim(), pipeIn: false });
      cur = '';
      if ((c === '|' || c === '&') && cmd[i + 1] === c) i++;
      else if (c === '|') parts.push({ pipe: true });
      continue;
    }
    cur += c;
  }
  if (q) return null;
  if (cur.trim()) parts.push({ text: cur.trim() });
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].pipe) { if (out.length && parts[i + 1] && !parts[i + 1].pipe) parts[i + 1].pipeIn = true; continue; }
    out.push(parts[i]);
  }
  return out;
}

const words = (s) => (s.match(/"(?:\\.|[^"])*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^(['"])([\s\S]*)\1$/, '$2'));
// Skip env assignments and wrappers to find the program that really runs. `assigns`: it sets environment variables
// for it (PAGER=, MANPAGER=, GIT_EXTERNAL_DIFF= and the like can make a read-only program run another one).
function program(ws) {
  let i = 0, assigns = false;
  while (i < ws.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[i])) { i++; assigns = true; }
  while (i < ws.length && ['command', 'builtin', 'exec', 'nohup', 'time', 'nice', 'caffeinate', 'env', 'xargs', 'stdbuf'].includes(path.basename(ws[i]))) {
    i++; while (i < ws.length && ws[i].startsWith('-')) i++;
    while (i < ws.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[i])) { i++; assigns = true; }
  }
  return { name: slash(ws[i] ?? '').split('/').pop().replace(/\.(exe|com|bat|cmd)$/i, ''), args: ws.slice(i + 1), assigns };
}
// "Read-only" programs that still write a file named in their arguments, or run another program they're given.
// Said why, or null when the arguments are harmless.
function sideEffect(name, args) {
  const plain = args.filter((a) => !a.startsWith('-')), flag = (re) => args.some((a) => re.test(a));
  if (name === 'sort' && flag(/^(-o.*|--output(=.*)?)$/)) return '`sort -o` writes a file.';
  if (name === 'uniq' && plain.length >= 2) return '`uniq` with two files writes the second one.';
  if (name === 'xxd' && (flag(/^-r/) || plain.length >= 2)) return '`xxd` here writes a file.';
  if (name === 'tree' && flag(/^-o/)) return '`tree -o` writes a file.';
  if (name === 'file' && flag(/^-C$/)) return '`file -C` writes a file.';
  if ((name === 'less' || name === 'more') && flag(/^(-[oO].*|--log-file(=.*)?|--LOG-FILE(=.*)?)$/)) return '`less` here writes a log file.';
  if (name === 'man' && flag(/^(-[PHt].*|--pager(=.*)?|--html(=.*)?)$/)) return '`man` here runs another program.';
  if ((name === 'rg' || name === 'ag') && flag(/^(--pre(-glob)?(=.*)?|--pager(=.*)?|--search-zip|-z)$/)) return `\`${name}\` here runs another program on each file.`;
  if (name === 'fd' && flag(/^(-x|-X|--exec(-batch)?(=.*)?)$/)) return '`fd` here runs a command on each file.';
  if (name === 'sysctl' && (flag(/^-w$/) || plain.some((a) => a.includes('=')))) return '`sysctl` here changes system settings.';
  if (name === 'git' && flag(/^--(output|ext-diff|textconv)(=.*)?$/)) return '`git` here writes a file or runs a diff program.';
  return null;
}

// Coding tools' commands that are never run, from Jarvis or inside a Claude Code run (ccguard.mjs): signing in or
// out, deleting data, a billed cloud review, reinstalling, importing others' settings, and opening this computer up.
const CODING_NEVER = {
  claude: /^(purge|auth|setup-token|ultrareview|install|gateway|import|respawn)$/i,
  'antigravity-ide': /^(tunnel|serve-web)$/i,
  antigravity: /^(tunnel|serve-web)$/i,
};
// Found anywhere in the command line (review fix, 29 Nov): behind flags (claude --model x auth), inside a wrapper's
// string (cmd /c, bash -lc "…", pwsh -Command "…") and through a package runner (npx @anthropic-ai/claude-code auth).
// A quoted argument ends the look, so a prompt that mentions "auth" is fine.
const CODING_PROG = /(?:^|[\s"'`;&|()\\/])(claude|antigravity-ide|antigravity|@anthropic-ai\/claude-code)(?:\.exe|\.cmd)?(?:@[\w.-]+)?["']?(?=\s|$)([^;&|\n"'`]*)/gi;
export function codingNever(text) {
  for (const m of String(text).matchAll(CODING_PROG)) {
    const prog = m[1].toLowerCase() === '@anthropic-ai/claude-code' ? 'claude' : m[1].toLowerCase();
    const sub = m[2].trim().split(/\s+/).find((w) => w && !w.startsWith('-') && CODING_NEVER[prog].test(w));
    if (sub) return `\`${prog} ${sub}\` signs in or out, deletes data, starts a billed review or opens this computer to remote access, so I never run it.`;
  }
  return null;
}
export const BLOCKED_PROGRAMS = {
  sudo: 'needs admin rights', doas: 'needs admin rights', su: 'switches user', mkfs: 'erases disks', newfs_apfs: 'erases disks',
  newfs_hfs: 'erases disks', fdisk: 'edits disk partitions', gpt: 'edits disk partitions', csrutil: 'changes Mac security',
  nvram: 'changes firmware settings', bless: 'changes how the Mac boots', shutdown: 'shuts the Mac down', reboot: 'restarts the Mac',
  halt: 'shuts the Mac down', launchctl: 'installs or stops background services', crontab: 'schedules commands to run on their own',
  tccutil: 'resets privacy permissions', systemsetup: 'changes system settings', dscl: 'edits user accounts', sysadminctl: 'edits user accounts',
  passwd: 'changes passwords', chflags: 'changes protected file flags', kextload: 'loads kernel code', spctl: 'changes app security checks',
  srm: 'shreds files', shred: 'shreds files', wipefs: 'erases disks', fsck: 'repairs disks', mount: 'mounts disks', umount: 'unmounts disks',
  // Windows
  format: 'erases disks', diskpart: 'edits disks', bcdedit: 'changes how Windows boots', vssadmin: 'deletes backups', wbadmin: 'deletes backups',
  schtasks: 'schedules commands to run on their own', takeown: 'takes over protected files', runas: 'needs admin rights', cipher: 'can wipe disk space',
  sc: 'installs or stops services', netsh: 'changes network and firewall settings', setx: 'changes system settings for good',
  // Linux
  pkexec: 'needs admin rights', 'systemd-run': 'starts programs as background services', at: 'schedules commands to run on their own',
  batch: 'schedules commands to run on their own', 'kwallet-query': 'reads your saved passwords',
};
export const SHELLS = new Set(['powershell', 'pwsh', 'cmd', 'sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'csh', 'tcsh', 'python', 'python3', 'node', 'perl', 'ruby', 'php', 'osascript', 'swift', 'deno', 'bun', 'lua']);
// Read-only programs that are fine to run without asking (paths still checked).
const READ_ONLY = new Set([
  'ls', 'cd', 'pwd', 'date', 'cal', 'whoami', 'id', 'uname', 'sw_vers', 'hostname', 'uptime', 'which', 'where', 'type', 'whereis', 'echo', 'printf',
  'cat', 'head', 'tail', 'less', 'more', 'wc', 'file', 'stat', 'du', 'df', 'tree', 'basename', 'dirname', 'realpath', 'readlink',
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'find', 'fd', 'mdfind', 'mdls', 'locate', 'sort', 'uniq', 'cut', 'tr', 'column', 'jq', 'diff', 'cmp',
  'ps', 'pgrep', 'top', 'vm_stat', 'sysctl', 'system_profiler', 'ioreg', 'pmset', 'defaults', 'networksetup', 'scutil', 'ifconfig',
  'sw_vers', 'arch', 'nproc', 'env', 'printenv', 'true', 'false', 'test', 'seq', 'expr', 'bc', 'md5', 'shasum', 'cksum', 'xxd', 'od',
  'man', 'tldr', 'git', 'npm', 'node', 'python3', 'python', 'brew', 'cargo', 'rustc', 'go', 'java', 'ruby', 'pip', 'pip3',
]);
// For tools that change things depending on the subcommand, these subcommands only look.
const READ_ONLY_SUB = {
  // Only the looking forms: `git branch -D`, `git tag -d`, `git remote add` change the repo. diff, show, blame and
  // log -p can run a program a downloaded repo's own settings name (textconv), so they ask.
  git: /^(status|rev-parse|ls-files|shortlog|describe|config\s+--get\b|stash\s+list|version|--version|-v)\b|^log\b(?!.*\s(-p|-u|--patch|-L|--ext-diff|--textconv)\b)|^branch(\s+(-a|-r|-v|-vv|--list|--all|--remotes|--show-current|--merged|--no-merged|--contains))*\s*$|^tag(\s+(-l|--list))?(\s+[^-\s]\S*)?\s*$|^remote(\s+-v)?\s*$|^remote\s+(show|get-url)\s+\S+\s*$|^worktree\s+list(\s+(--porcelain|-v|--verbose))*\s*$/,
  npm: /^(ls|list|view|info|outdated|audit|--version|-v|-h|help|config\s+get|root|prefix|bin|search|explain|why)\b/,
  brew: /^(list|ls|info|search|outdated|deps|leaves|config|doctor|--version|--prefix|home)\b/,
  cargo: /^(--version|-V|tree|metadata|search)\b/, pip: /^(list|show|freeze|--version|search)\b/, pip3: /^(list|show|freeze|--version)\b/,
  defaults: /^(read|domains|find|read-type)\b/, networksetup: /^-(list|get)/, pmset: /^-g\b/,
  node: /^(-v|--version)$/, python3: /^(-V|--version)$/, python: /^(-V|--version)$/, ruby: /^(-v|--version)$/, go: /^(version|env)\b/,
  java: /^(-version|--version)$/, rustc: /^(-V|--version)$/, env: /^$/, printenv: /^$/,
};

// The program only looks, whatever paths it's given: the READ_ONLY list's rule (and sed -n …p), without side effects.
function looksOnly(name, args, joined, prog) {
  if (name === 'sed') { const flags = args.filter((a) => a.startsWith('-')), rest = args.filter((a) => !a.startsWith('-')); return flags.length > 0 && flags.every((f) => f === '-n') && rest.length >= 1 && /^((\d+|\$)(,(\d+|\$))?|\/[^/;{}]*\/)p$/.test(rest[0]); }
  if (name === 'find' && /\s-(delete|exec|execdir|ok|okdir|fprint\w*)\b/.test(' ' + joined)) return false;
  if (!READ_ONLY.has(name) || prog.assigns || sideEffect(name, args)) return false;
  const sub = READ_ONLY_SUB[name];
  return !sub || sub.test(joined.trim());
}

// The folders a changing command may change everything under, even without naming what's inside: find's start
// folders (-delete, -exec), the repo for git's tree-wide subcommands, where tar and unzip extract, the destination of
// a recursive copy, the paths of a recursive rm or chmod. cwd: the folder it runs in.
const GIT_TREE = /^(checkout|restore|clean|stash|reset|switch|pull|merge|rebase|apply|am|cherry-pick|revert|read-tree|checkout-index|rm|mv|worktree|filter-branch|update-index)\b/;
function repoOf(dir) {
  for (let d = dir; ; d = path.dirname(d)) {
    if (fs.existsSync(nodePath.join(d, '.git'))) return d;
    if (path.dirname(d) === d) return null;
  }
}
function treeTargets(name, args, pathArgs, joined, cwd, home) {
  const plain = pathArgs.filter((a) => !a.startsWith('-')), opt = (re) => { const i = args.findIndex((a) => re.test(a)); return i < 0 ? null : (args[i].includes('=') ? args[i].split('=')[1] : pathArgs[i + 1]); };
  if (name === 'find') { const i = args.findIndex((a) => /^[-(!]/.test(a)); const t = pathArgs.slice(0, i < 0 ? args.length : i); return t.length ? t : [cwd]; }
  if (name === 'git') {
    const c = args[0] === '-C' ? norm(pathArgs[1] ?? '.', home) : cwd, sub = (args[0] === '-C' ? args.slice(2) : args).join(' ');
    const repo = GIT_TREE.test(sub) ? repoOf(norm(c, home)) : null;
    return repo ? [repo] : [];
  }
  if (name === 'tar') return /^-?[a-zA-Z]*x[a-zA-Z]*$/.test(args[0] ?? '') || args.some((a) => /^-[a-zA-Z]*x[a-zA-Z]*$/.test(a) || a === '--extract' || a === '--get') ? [opt(/^(-C|--directory(=.*)?)$/) ?? cwd] : [];
  if (name === 'unzip') return [opt(/^-d$/) ?? cwd];
  if (['cp', 'rsync', 'ditto'].includes(name)) return name === 'ditto' || /(^|\s)-[a-zA-Z]*[rRa]|--recursive|--archive|--delete/.test(joined) ? plain.slice(-1) : [];
  if (/(^|\s)-[a-zA-Z]*[rR]|--recursive/.test(joined)) return plain.length ? plain : [cwd];
  return [];
}

// ---------- effect-based self-access & read-only diagnostics ----------

const PS_RO_CMDLETS = new Set([
  'get-content', 'get-childitem', 'get-item', 'get-itemproperty', 'select-string', 'select-object',
  'where-object', 'sort-object', 'measure-object', 'format-table', 'format-list', 'out-string',
  'test-path', 'get-process', 'get-ciminstance', 'get-filehash', 'write-output', 'convertfrom-json',
  'convertto-json', 'split-path', 'join-path',
]);
const PS_MUTATE_OR_EXEC = /\b(iex|iwr|irm|curl|wget|saps|sal|si|sc|ac|clc|cpi|mi|ni|ri|rni|rm|del|erase|rd|rmdir|mv|cp|mkdir|md|cmd|powershell|pwsh|wscript|cscript|mshta|reg|regedit|schtasks|netsh|format|diskpart|takeown|icacls|attrib|chmod|chown|writeall\w*|appendall\w*|openwrite|createtext|createdirectory|filestream|streamwriter|binarywriter|processstartinfo|webclient|httpclient|net\.sockets|add-type|dllimport|reflection|marshal)\b/i;

/** Checks if a raw text string mentions a secret file/folder pattern (handles quotes, env vars, and $-anchored rules). */
export function hasSecretMention(text, home) {
  const s = slash(String(text ?? ''));
  const expanded = s.replace(/\$(?:env:)?(?:USERPROFILE|HOME)|%USERPROFILE%|%HOMEPATH%/gi, slash(home));
  if (SECRET.some((re) => re.test(s) || re.test(expanded))) return true;
  // Tokenize quoted spans and path-like runs so `$`-anchored patterns (secrets.json$, .env$, auth.json$, id_rsa$) match.
  const tokens = [
    ...[...expanded.matchAll(/'([^']+)'|"([^"]+)"/g)].map((m) => m[1] ?? m[2]),
    ...expanded.split(/[\s'"`(),;{}[\]]+/),
  ].filter((t) => t && /[/~.]/.test(t) && !/^[a-z]+:\/\//i.test(t));
  for (const tok of tokens) {
    const clean = tok.includes('=') ? tok.split('=').slice(1).join('=') : tok;
    if (!clean) continue;
    if (SECRET.some((re) => re.test(clean))) return true;
    const abs = norm(clean, home);
    if (bothOf(abs).some((n) => SECRET.some((re) => re.test(rel(n, home)) || re.test(n)))) return true;
  }
  return false;
}

/** True if inline text or any target path names a Jarvis safety-policy file. */
function touchesPolicyFile(text, pathArgs, home) {
  if (pathArgs.some((a) => !a.startsWith('-') && /[/\\.~]/.test(a) && isSafetyPolicyPath(a, home))) return true;
  const s = slash(String(text ?? ''));
  return SAFETY_POLICY_PATTERNS.some((re) => re.test(s));
}

/** Strict allowlist classifier for PowerShell `-Command` invocations that ONLY inspect state read-only.
 *  Returns 'secret' (hard BLOCK), 'safe' (read-only inspection), or 'other' (falls through to normal rules). */
function inspectPowerShellReadOnly(args, home) {
  let cmdIdx = -1;
  for (let i = 0; i < args.length; i++) {
    const a = args[i].toLowerCase();
    if (/^-(e(nc(odedcommand)?)?|f(ile)?)$/.test(a)) return 'other';
    if (/^-(c|command)$/.test(a)) { cmdIdx = i; break; }
  }
  if (cmdIdx < 0) return 'other';
  const script = args.slice(cmdIdx + 1).join(' ').trim();
  if (!script) return 'other';
  if (hasSecretMention(script, home)) return 'secret';
  // Reject redirects, backticks, subexpressions, call operators (& / .), or mutating/exec/network APIs.
  if (/[>`]|\$\(|(?:^|[;|\s(])&\s|(?:^|[;|\s])\.\s/.test(script)) return 'other';
  if (PS_MUTATE_OR_EXEC.test(script)) return 'other';
  // Strip single- and double-quoted strings only after checking secret mentions so cmdlet detection checks code tokens.
  const codeOnly = script.replace(/'[^']*'|"(?:\\.|[^"])*"/g, ' ');
  const cmdlets = [...codeOnly.matchAll(/(?:^|[\s;|({=])([A-Za-z]+-[A-Za-z]+)/g)].map((m) => m[1].toLowerCase());
  if (!cmdlets.length) return 'other';
  if (cmdlets.some((c) => !PS_RO_CMDLETS.has(c))) return 'other';
  // Never sweep the whole home directory, drive root, or AppData recursively.
  if (/-recurse\b/i.test(codeOnly) && /(?:^|[\s'"(])(?:[a-z]:[\\/]?|~|\/|\$env:userprofile)(?:['"\s;,)]|$)/i.test(script)) return 'other';
  return 'safe';
}

const SELF_GIT_RO = /^(status|diff|show|blame|rev-parse|ls-files|shortlog|describe|config\s+--get\b|stash\s+list|version|--version|-v)\b|^log\b|^branch(\s+(-a|-r|-v|-vv|--list|--all|--remotes|--show-current|--merged|--no-merged|--contains))*\s*$|^tag(\s+(-l|--list))?(\s+[^-\s]\S*)?\s*$|^remote(\s+-v)?\s*$|^remote\s+(show|get-url)\s+\S+\s*$/;
const DUMPBIN_RO_FLAG = /^\/(headers|pdbpath|exports|imports|dependents|summary|symbols|loadconfig|disasm|nologo|rawdata|clrheader|directives|all)$/i;
const CDB_RO_CMD = /^(!analyze(\s+-v)?|k[bplv]?(\s+\d+)?|lm[v]?|r|\.ecxr|~[*0-9]*\s*k[bplv]?|dv|dt(\s+\S+)?|vertarget|q)$/i;

/** Diagnostic commands that strictly inspect state (symbolizers, version checks, git diff/show in Jarvis's own repo,
 *  dump inspection, read-only PowerShell queries) when `selfDirs` classification is enabled. */
function isSelfReadOnlyCommand(name, args, pathArgs, joined, prog, cwd, home, selfDirs) {
  if (!selfDirs?.length || prog.assigns || sideEffect(name, args)) return false;
  if (name === 'git') {
    if (args.some((a) => /^(-c|--config-env|--exec-path|--git-dir|--work-tree|--ext-diff|--textconv|--output)(=|$)/.test(a))) return false;
    const isC = args[0] === '-C';
    const targetDir = norm(isC ? (pathArgs[1] ?? '.') : cwd, home);
    const sub = (isC ? args.slice(2) : args).join(' ').trim();
    if (!isSelfPath(targetDir, home, selfDirs)) return false;
    return SELF_GIT_RO.test(sub);
  }
  if (name === 'dumpbin') {
    const flags = args.filter((a) => a.startsWith('/') || a.startsWith('-'));
    return flags.length > 0 && flags.every((f) => DUMPBIN_RO_FLAG.test(f));
  }
  if (name === 'llvm-symbolizer') {
    return !args.some((a) => /^(-o|--output)/.test(a));
  }
  if (name === 'cdb' || name === 'kd') {
    const zIdx = args.findIndex((a) => a === '-z');
    const cIdx = args.findIndex((a) => a === '-c');
    if (zIdx < 0 || cIdx < 0 || !args[zIdx + 1] || !args[cIdx + 1]) return false;
    if (args.some((a) => /^-(logo|logau|server|remote|pn|p)$/i.test(a))) return false;
    const cmds = args[cIdx + 1].split(';').map((x) => x.trim()).filter(Boolean);
    return cmds.length > 0 && cmds.every((c) => CDB_RO_CMD.test(c));
  }
  if (name === 'vswhere') return true;
  if (name === 'rustup') return /^(show|which|toolchain\s+list|--version|-V)\b/.test(joined.trim());
  if (name === 'node' && args.length === 2 && (args[0] === '--check' || args[0] === '-c') && !args[1].startsWith('-')) {
    return isSelfReadPath(pathArgs[1], home, selfDirs);
  }
  if (['uv', 'ffmpeg', 'sqlite3', 'claude', 'devin', 'codex'].includes(name)) return /^(-v|-V|--version|-version)$/.test(joined.trim());
  if (name === 'nvidia-smi') return !/(^|\s)-(pm|pl|r|c|lgc|rgc|lmc|rmc)\b|--gpu-reset/i.test(joined);
  if (name === 'dir' || name === 'where' || name === 'findstr' || name === 'type') {
    const rec = name === 'dir' && /(^|\s)\/s\b/i.test(joined);
    const targets = pathArgs.filter((a) => a && !a.startsWith('/'));
    if (rec && (!targets.length || targets.some((t) => checkRead(t, home, { recursive: true }).level !== SAFE))) return false;
    return true;
  }
  if (name === 'powershell' || name === 'pwsh') {
    return inspectPowerShellReadOnly(args, home) === 'safe';
  }
  return false;
}

/** True when a command touches Jarvis self-paths or OS crash-dump locations. */
function commandTouchesSelf(name, args, pathArgs, joined, cwd, home, selfDirs, ws) {
  if (!selfDirs?.length) return false;
  if (cwd && isSelfReadPath(cwd, home, selfDirs)) return true;
  if (pathArgs.some((a) => a && !a.startsWith('-') && isSelfReadPath(a.replace(/^\$\{?HOME\}?(?=\/|$)/, '~'), home, selfDirs))) return true;
  if (namedReadOnly(joined, home, selfDirs)) return true;
  if (/(^|\/)Jarvis\/(Skills|Data)(\/|$)/i.test(slash(joined))) return true;
  if (CRASH_DUMP_PATHS.some((re) => re.test(slash(joined)))) return true;
  if (ws && scriptsRun(ws[ws.length - args.length - 1], args, cwd, home).some((txt) => namedReadOnly(txt, home, selfDirs))) return true;
  return false;
}

function checkSimple(text, pipeIn, home, cwd = home, opts = {}) {
  const ws = words(text);
  const prog = program(ws), args = prog.args;
  // Path checks see relative arguments from the folder a cd moved to.
  const at = (a) => (cwd !== home && !a.startsWith('-') && !/^[~/$]/.test(a) && !/^[a-z]:[\\/]/i.test(a) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(a) ? path.join(cwd, slash(a)) : a);
  const pathArgs = args.map(at);
  const name = prog.name.replace(/^(mkfs|newfs|fsck)[._].*$/, '$1').toLowerCase();
  const joined = args.join(' ');
  const selfDirs = opts.selfDirs ?? [];
  if (!name) return verdict(SAFE);
  if (BLOCKED_PROGRAMS[name]) return verdict(BLOCK, `\`${name}\` ${BLOCKED_PROGRAMS[name]}.`);
  // Hard check for secrets inside PowerShell commands before anything else.
  if ((name === 'powershell' || name === 'pwsh') && hasSecretMention(joined, home)) {
    return verdict(BLOCK, 'That PowerShell command references passwords, keys, or secrets, so I never run it.');
  }
  const roSelf = isSelfReadOnlyCommand(name, args, pathArgs, joined, prog, cwd, home, selfDirs);
  const isReadOnlyCmd = looksOnly(name, args, joined, prog) || roSelf;
  // A command that may change things never names a path in a read-only folder (rm, mv, touch, sed -i, find -delete…).
  // Only the looking ones pass (cat, ls, grep), and cp, ditto, rsync and ln may still read from there: their last
  // path is the one they write.
  const ro = effectiveReadOnly(opts.readOnly, home, selfDirs, !!opts.selfEdit);
  if (ro?.length) {
    const plain = pathArgs.filter((a) => !a.startsWith('-')), named = ['cp', 'ditto', 'rsync', 'ln', 'install'].includes(name) ? plain.slice(-1) : plain;
    const hitOf = (a) => (/[*?[]/.test(a) ? (globHits(a, home, cwd) ?? [a]) : [a]).map((x) => readOnlyHit(x.replace(/^\$\{?HOME\}?(?=\/|$)/, '~'), home, ro)).find(Boolean);
    const named1 = named.map(hitOf).find(Boolean);
    if (named1 && !isReadOnlyCmd) return verdict(BLOCK, roWhy(named1));
    // Nor code that names one (namedReadOnly): what an interpreter or shell is given inline (node -e, python -c,
    // powershell -Command), and any script a command runs. Other programs' paths are checked just above.
    if (!isReadOnlyCmd) {
      const scripts = scriptsRun(ws[ws.length - args.length - 1], args, cwd, home);
      const code = namedReadOnly([...(SHELLS.has(name) || /^(py|pyw|pythonw|nodejs|tsx|ts-node)$/.test(name) ? [joined] : []), ...scripts].join('\n'), home, ro);
      if (code) return verdict(BLOCK, roWhy(code));
    }
    // Nor a whole tree that holds one: commands start in the second brain, the folder above _raw.
    const tree = isReadOnlyCmd ? null : treeTargets(name, args, pathArgs, joined, cwd, home).map((t) => ro.find((d) => inReadOnly(roPath(d), home, [t]))).find(Boolean);
    if (tree) return verdict(BLOCK, roWhy(tree));
  }
  if (name === 'diskutil' && /\b(erase\w*|partition\w*|zero\w*|secureErase|reformat|apfs\s+(delete|erase)\w*|unmount\w*|eject)\b/i.test(joined)) return verdict(BLOCK, '`diskutil` would erase or change a disk.');
  if (name === 'dd' && /\bof=/.test(joined)) return verdict(BLOCK, '`dd` writing to a file or disk can wipe it.');
  if (name === 'security' && /\b(find-(generic|internet)-password|dump-keychain|export|delete-keychain|unlock-keychain|set-keychain|add-trusted-cert|authorizationdb)\b/.test(joined)) return verdict(BLOCK, '`security` would read or change your saved passwords and certificates.');
  if (name === 'reg' && /^(delete|add|import|restore|load|copy)\b/i.test(joined)) return verdict(BLOCK, '`reg` would change the Windows registry.');
  // Linux: the desktop's keyring, background services and the D-Bus calls that reach either.
  if (name === 'secret-tool') return verdict(BLOCK, '`secret-tool` reads or changes your saved passwords.');
  if (name === 'systemctl' && /\b(enable|disable|reenable|preset|start|stop|restart|reload|try-restart|kill|mask|unmask|link|edit|revert|set-default|isolate|daemon-reload|reboot|poweroff|halt|suspend|hibernate|set-environment|import-environment)\b/.test(joined)) return verdict(BLOCK, '`systemctl` here installs, starts or stops background services.');
  if (['gdbus', 'dbus-send', 'busctl', 'qdbus', 'qdbus6'].includes(name) && /org\.freedesktop\.(secrets|impl\.portal\.Secret)|org\.kde\.kwalletd|org\.gnome\.keyring|org\.freedesktop\.systemd1/i.test(joined)) return verdict(BLOCK, `\`${name}\` here would reach your saved passwords or background services.`);
  if ((name === 'powershell' || name === 'pwsh') && /(-e(nc(odedcommand)?)?\s|iex\b|invoke-expression|downloadstring|downloadfile|invoke-webrequest|\biwr\b|start-bitstransfer|set-executionpolicy|remove-item\b.*-recurse)/i.test(joined)) return verdict(BLOCK, 'that PowerShell command downloads and runs code, or deletes whole folders.');
  if (['rd', 'rmdir', 'del', 'erase'].includes(name) && /\/s\b/i.test(joined)) {
    const t = args.filter((a) => !a.startsWith('/'));
    // A whole tree named through a variable (%USERPROFILE%, !X!): which folder it is can't be checked, and it may be home.
    if (tokenizer() && t.some((x) => CMD_EXPANDS_RE.test(x))) return verdict(BLOCK, "that deletes a whole folder named by a variable, so which folder it is (perhaps your home) can't be checked first.");
    if (!t.length || t.some((x) => { const a = norm(x.replace(/[\\/]\*(\.\*)?$/, ''), home); return a === home || /^[a-z]:\/?$/i.test(a) || path.dirname(a) === path.dirname(home) || /\/(Desktop|Documents|Downloads)$/i.test(a); })) return verdict(BLOCK, 'that would delete a whole folder like your home, Desktop or Documents.');
    return verdict(ASK, 'This deletes folders and everything inside them.');
  }
  if (pipeIn && SHELLS.has(name)) return verdict(BLOCK, `piping into \`${name}\` runs code that hasn't been checked (like a downloaded script).`);
  // cmd /c "…" (and /k): the command line it runs is classified as a command of its own, as sh -c is below, so what
  // it does is judged, not the wrapper. A block inside stays a block (before 3 Dec, `cmd /c "del /s /q <home>"` only
  // asked). Never safe by itself: a wrapped shell needs a yes, and with %VAR% expansion the real paths are not known.
  if (name === 'cmd' && tokenizer()) {
    const inner = cmdInner(text);
    if (inner != null) {
      if (!inner) return verdict(ASK, '`cmd` with nothing after its /c or /k.');
      const v = classifyCommand(inner, home, { cwd, own: opts.own, readOnly: opts.readOnly, selfDirs: opts.selfDirs, selfEdit: opts.selfEdit, tempDiag: opts.tempDiag, tmpDir: opts.tmpDir, writableDirs: opts.writableDirs });
      if (v.level === BLOCK) return v;
      const ex = CMD_EXPANDS_RE.exec(inner);
      if (ex) return verdict(ASK, `cmd expands ${ex[0]} before it runs the line, so the paths it will use can't be checked first.`, v.opClass ? { opClass: v.opClass } : null);
      if (v.level === SAFE) return verdict(ASK, '`cmd /c` runs its own command line: what it runs only looks, but a wrapped shell still needs a yes.', v.opClass ? { opClass: v.opClass } : null);
      return v.reason ? v : verdict(v.level, `In \`cmd /c\`: ${inner.slice(0, 80)} needs a yes.`, { ...(v.opClass ? { opClass: v.opClass } : {}), ...(v.selfEdit ? { selfEdit: true, requiresApproval: true } : {}), ...(v.policyFile ? { policyFile: true } : {}) });
    }
  }
  if (SHELLS.has(name) && /(^|\s)-(c|e)\b/.test(joined) && !READ_ONLY_SUB[name]?.test(joined) && !roSelf) {
    const inner = joined.replace(/^.*?-(c|e)\s+/, '');
    const v = classifyCommand(inner, home, { cwd, own: opts.own, readOnly: opts.readOnly, selfDirs: opts.selfDirs, selfEdit: opts.selfEdit, tempDiag: opts.tempDiag, tmpDir: opts.tmpDir, writableDirs: opts.writableDirs });
    return v.level === SAFE ? verdict(ASK) : v;
  }
  if (['eval', 'source', '.'].includes(name)) return verdict(ASK);
  if ((name === 'killall' || name === 'pkill') && /\b(WindowServer|loginwindow|launchd|kernel_task|Finder|Dock|SystemUIServer|coreaudiod)\b/i.test(joined)) return verdict(BLOCK, `stopping ${joined} would break the Mac until a restart.`);
  if (name === 'kill' && /(^|\s)(-\d+\s+)?(1|-1)$/.test(joined)) return verdict(BLOCK, '`kill` on every process would crash the Mac.');
  if (name === 'rm' || name === 'rmdir' || name === 'unlink' || name === 'trash') {
    const recursive = /(^|\s)-[a-zA-Z]*[rR]|--recursive/.test(joined);
    const targets = args.filter((a) => !a.startsWith('-'));
    const broad = targets.some((t) => {
      const abs = /[*?]/.test(t) && path.dirname(t) === '.' ? home : norm(t.replace(/\/\*$/, ''), home);
      return abs === '/' || abs === home || path.dirname(abs) === '/' || abs === path.join(home, 'Library') || abs === path.join(home, 'Desktop') || abs === path.join(home, 'Documents') || abs === path.join(home, 'Downloads') || /^\$(HOME|\{HOME\})\/?$/.test(t) || t === '..' || t === '../' || t === '~/' || t === '*';
    });
    if (broad || (recursive && targets.some((t) => t.includes('*')))) return verdict(BLOCK, '`rm` on a whole folder like your home, Desktop or Documents would delete too much.');
    return verdict(ASK, recursive ? 'This deletes folders and everything inside them.' : 'This deletes files.');
  }
  if ((name === 'chmod' || name === 'chown') && /(^|\s)-[a-zA-Z]*R/.test(joined)) {
    const t = args.filter((a) => !a.startsWith('-')).slice(1);
    if (t.some((x) => { const a = norm(x, home); return a === '/' || a === home || path.dirname(a) === '/'; })) return verdict(BLOCK, `changing permissions on all of ${t.join(' ')} could lock you out of your files.`);
  }
  if (name === 'mv' && args.filter((a) => !a.startsWith('-')).some((t) => { const a = norm(t, home); return a === home || a === '/' || path.dirname(a) === '/'; })) return verdict(BLOCK, '`mv` of your whole home folder or a system folder would break the Mac.');
  if (name === 'git' && /\bpush\b.*(\s--force\b|\s-f\b|\s\+)/.test(joined)) return verdict(ASK, 'Force-pushing can erase work on the remote.');
  if (name === 'npm' && /\b(publish|unpublish|deprecate|owner|token|adduser|login)\b/.test(joined)) return verdict(ASK);
  // Walking the whole home folder (find ~, grep -r ~, du ~) trips macOS privacy prompts for Music, Photos, iCloud and other apps.
  if (['find', 'fd', 'grep', 'egrep', 'rg', 'ag', 'du', 'tree', 'ls'].includes(name)) {
    const recursive = name === 'find' || name === 'fd' || name === 'rg' || name === 'ag' || name === 'tree' || name === 'du' || /(^|\s)-[a-zA-Z]*[rR]/.test(joined);
    for (const a of pathArgs.filter((x) => !x.startsWith('-'))) {
      if (/^\$(HOME|\{HOME\})/.test(a)) { const v = checkRead(a.replace(/^\$\{?HOME\}?/, '~'), home, { recursive }); if (v.level !== SAFE) return verdict(v.level, v.reason); continue; }
      if (!/^[~/.]/.test(a)) continue;
      const v = checkRead(a, home, { recursive });
      if (v.level !== SAFE) return verdict(v.level, v.reason);
    }
    if (name === 'find' && /\s-(delete|exec|execdir|ok|okdir|fprint\w*)\b/.test(' ' + joined)) return verdict(ASK, '`find` here also changes or runs things.');
  }
  // Any path that looks like a secret, in any command, means no: also where a symlink leads, and every file a
  // wildcard would match (~/.ss*/id_* matches no rule as written, but the shell turns it into ~/.ssh/id_rsa).
  for (const a of pathArgs) {
    if (!/[/~.]/.test(a) || a.startsWith('-') && !a.includes('=')) continue;
    const t = a.includes('=') ? a.split('=').slice(1).join('=') : a;
    if (/^[a-z]+:\/\//i.test(t)) continue;
    const isSecret = (x) => bothOf(norm(x, home)).some((n) => SECRET.some((re) => re.test(rel(n, home)) || re.test(n))) || SECRET.some((re) => re.test(x));
    if (isSecret(t)) return verdict(BLOCK, `${t} holds passwords or keys, so I never touch it.`);
    if (/[*?[]/.test(t)) {
      const hits = globHits(t, home, cwd);
      if (hits === null) return verdict(ASK, `I can't tell which files ${t} would match.`);
      if (hits.some(isSecret)) return verdict(BLOCK, `${t} matches files with passwords or keys, so I never touch it.`);
    }
  }
  // Making folders is like write_file making a new file: fine where writing is, a yes elsewhere, never where it's blocked.
  if (name === 'mkdir') {
    for (const a of pathArgs.filter((x) => !x.startsWith('-'))) {
      const w = checkWrite(a, home, { own: opts.own, readOnly: opts.readOnly, selfDirs, selfEdit: opts.selfEdit, tempDiag: opts.tempDiag, tmpDir: opts.tmpDir, writableDirs: opts.writableDirs });
      if (w.level === BLOCK) return w.opClass === OP_SELF_WRITE || w.path.startsWith(slash(home) + '/') || /^\/(private\/)?tmp\//.test(w.path) ? verdict(BLOCK, w.reason, { opClass: w.opClass, ...(w.policyFile ? { policyFile: true } : {}) }) : verdict(ASK, w.reason);
      if (w.level === ASK && w.selfEdit) return verdict(ASK, w.reason, { opClass: OP_SELF_WRITE, selfEdit: true, requiresApproval: true, ...(w.policyFile ? { policyFile: true } : {}) });
    }
    return verdict(SAFE);
  }
  // Effect-based self_execute_readonly: strictly read-only inspection touching Jarvis/crash-dumps/PDBs.
  if (roSelf) {
    return verdict(SAFE, '', { opClass: OP_SELF_EXEC_RO });
  }
  // sed -n '120,140p' file (or /word/p) only prints lines: read-only. Any other sed script (s///, w, e, -i) still asks.
  if (name === 'sed') {
    const flags = args.filter((a) => a.startsWith('-')), rest = args.filter((a) => !a.startsWith('-'));
    if (flags.length && flags.every((f) => f === '-n') && rest.length >= 1 && /^((\d+|\$)(,(\d+|\$))?|\/[^/;{}]*\/)p$/.test(rest[0])) {
      return verdict(SAFE, '', { opClass: commandTouchesSelf(name, args, pathArgs, joined, cwd, home, selfDirs, ws) ? OP_SELF_EXEC_RO : OP_EXEC });
    }
    return verdict(ASK);
  }
  if (READ_ONLY.has(name)) {
    const sub = READ_ONLY_SUB[name];
    if (sub && !sub.test(joined.trim())) return verdict(ASK);
    const side = sideEffect(name, args);
    if (side) return verdict(ASK, side);
    if (prog.assigns) return verdict(ASK, 'Setting environment variables can change what that program runs.');
    return verdict(SAFE, '', { opClass: commandTouchesSelf(name, args, pathArgs, joined, cwd, home, selfDirs, ws) ? OP_SELF_EXEC_RO : OP_EXEC });
  }
  // Not known to only look: a yes, said why (an ASK used to come with no reason at all).
  return verdict(ASK, `\`${name}\` is not one of the commands known to only look, so it needs a yes.`);
}

// The files a wildcard argument would match (at most a few thousand), or null when that can't be worked out
// (** over whole trees, or no glob support): then it asks.
function globHits(t, home, cwd) {
  if (/\*\*/.test(t) || typeof fs.globSync !== 'function') return null;
  const pattern = t.startsWith('~/') ? path.join(slash(home), t.slice(2)) : t;
  try {
    const hits = fs.globSync(pattern, { cwd: slash(cwd ?? home) }).slice(0, 5000).map((h) => (isAbs(slash(h)) ? slash(h) : path.join(slash(cwd ?? home), slash(h))));
    return hits;
  } catch { return null; }
}

// Files a command writes with > >> &>, quotes removed; /dev/null, NUL and 2>&1 style copies left out.
// Before 3 Dec (kept for the shellTokenizer: false rollback): an unquoted target ran into a closing quote, so
// `cmd /c "where claude 2>nul"` was read as writing a file named `nul"` and blocked.
const redirectTargetsLegacy = (text) => [...text.matchAll(/(?:^|[^>])>{1,2}(?!&)\s*("[^"]*"|'[^']*'|[^\s;&|<>]+)/g)]
  .map((m) => m[1].replace(/^(['"])([\s\S]*)\1$/, '$2')).filter((t) => t && t !== '/dev/null' && !/^nul$/i.test(t));
// Windows devices a redirect may name instead of a file, in any letter case, with or without a colon or the \\.\
// prefix (NUL, CON, PRN, AUX, COM1-9, LPT1-9): writing to one writes no file. /dev/null is the POSIX one.
const WINDOWS_DEVICE_RE = /^(?:\\\\[.?]\\)?(?:nul|con|prn|aux|com[1-9]|lpt[1-9])(?::)?$/i;
export const isNullSink = (t) => t === '/dev/null' || WINDOWS_DEVICE_RE.test(t);
// Every redirect is still looked for anywhere in the text, inside quotes too (a wrapped shell's own redirects are
// real, and PowerShell -Command strings are checked this way): over-reading asks more, never less. What changed is
// the target: an unquoted one ends at a quote, since no file name has one (Windows forbids it; POSIX needs it escaped).
const redirectTargetsParsed = (text) => [...text.matchAll(/(?:^|[^>])>{1,2}(?!&)\s*("[^"]*"|'[^']*'|[^\s;&|<>"]+)/g)]
  .map((m) => m[1].replace(/^(['"])([\s\S]*)\1$/, '$2')).filter((t) => t && !isNullSink(t));
// The settings' "orchestrationRepair": { "shellTokenizer": false } switch, for rollback (sidekick.mjs sets the getter).
let tokenizerOn = () => true;
export function setShellTokenizer(get) { tokenizerOn = typeof get === 'function' ? get : () => get !== false; }
const tokenizer = () => { try { return tokenizerOn() !== false; } catch { return true; } };
const redirectTargets = (text) => (tokenizer() ? redirectTargetsParsed(text) : redirectTargetsLegacy(text));

/**
 * The command a cmd.exe wrapper runs (`cmd /c …`, `cmd.exe /d /s /c "…"`, `/k`), as cmd reads it: the rest of the line
 * after the switch, its outer quotes taken off when it is quoted (what /s does, and what cmd does with one quoted
 * string). null when the text is no such wrapper.
 */
export function cmdInner(text) {
  const m = /^\s*(?:"[^"]*?cmd(?:\.exe)?"|[^\s"]*?cmd(?:\.exe)?)((?:\s+\/[a-bd-jl-z](?::\S*)?)*)\s+\/([ck])(?=\s|"|$)\s*([\s\S]*)$/i.exec(String(text ?? ''));
  if (!m) return null;
  let inner = m[3].trim();
  if (inner.length >= 2 && inner.startsWith('"') && inner.endsWith('"')) inner = inner.slice(1, -1).trim();
  return inner;
}
// cmd expands %VAR% (and !VAR! with delayed expansion) before running a line, so a path written with one is not the
// path that will be used.
const CMD_EXPANDS_RE = /%[^%\s"]+%|![^!\s"]+!/;

/** run_command. SAFE runs, ASK needs the user's yes, BLOCK never runs. `exists(path)`, if given, lets a redirect
 *  that makes a new file run like write_file making one; without it every redirect asks. */
// "for i in 1 2 3; do echo $i > n$i.txt; done" (also with seq 1 N): a plain loop that only writes new files.
// It's run like the same commands written out one by one (so each file is checked like write_file making a new
// one); anything else in a loop still asks.
function unrollLoop(s) {
  const m = s.match(/^((?:(?:cd|mkdir(?:\s+-p)?)\s+[^;&|`$()]+?\s*&&\s*)*)for\s+([a-z_]\w*)\s+in\s+((?:[\w.-]+\s*)+|\$\(\s*seq\s+(\d+)\s+(\d+)\s*\))\s*;\s*do\s+([^;`$()]*?(?:\$\{?\2\}?[^;`$()]*?)*)\s*;?\s*done((?:\s*&&\s*[^;`$()|]+)?)$/);
  if (!m) return null;
  const [, pre, v, list, a, b, body, post] = m;
  const vals = a != null ? (Number(b) - Number(a) >= 0 && Number(b) - Number(a) < 100 ? Array.from({ length: Number(b) - Number(a) + 1 }, (_, i) => String(Number(a) + i)) : null) : list.trim().split(/\s+/);
  if (!vals || vals.length > 100 || !/^(echo|printf)\b/.test(body.trim()) || !/>/.test(body)) return null;
  return pre + vals.map((x) => body.replace(new RegExp(`\\$\\{?${v}\\}?(?!\\w)`, 'g'), x)).join(' && ') + post;
}

/** `cwd`: the folder the command starts in (default home); `own`: the runner's own folder (see checkWrite);
 *  `selfDirs` + `selfEdit`: classifies read-only inspection as `self_execute_readonly` and mutations touching
 *  Jarvis's own repo/data/skills as `self_write` (BLOCK when `selfEdit` is false; ASK with `requiresApproval` when true). */
export function classifyCommand(cmd, home, { exists, cwd: start = null, own = null, readOnly = [], selfDirs = [], selfEdit = false, tempDiag = false, tmpDir = os.tmpdir(), writableDirs = [] } = {}) {
  home = slash(home);
  const s0 = String(cmd ?? '').trim();
  const s = unrollLoop(s0) ?? s0;
  if (!s) return verdict(BLOCK, 'That command is empty.');
  const never = codingNever(s);
  if (never) return verdict(BLOCK, never);
  if (/:\s*\(\s*\)\s*\{.*:\s*\|\s*:.*\}/.test(s)) return verdict(BLOCK, 'That is a fork bomb.');
  if (/\b(curl|wget|fetch)\b[^|;&]*\|\s*(sudo\s+)?(ba|z|da|k|fi)?sh\b/.test(s) || /\bbase64\s+(-d|--decode|-D)\b[^|]*\|\s*(ba|z)?sh\b/.test(s)) return verdict(BLOCK, 'Downloading a script and running it straight away skips every check.');
  const parts = splitCommand(s);
  if (!parts) return verdict(ASK, "I couldn't read that command clearly.");
  let level = SAFE, reason = '', opClass = null, requiresApproval = false, isSelfEdit = false, policyFile = false;
  const selfTargets = new Set();
  // The folder each part runs in, so relative paths after a cd are checked where they really point. null: unknown.
  let cwd = start ? norm(start, home) : home;
  const effRo = effectiveReadOnly(readOnly, home, selfDirs, selfEdit);
  const selfOpts = { own, readOnly, selfDirs, selfEdit, tempDiag, tmpDir, writableDirs };
  for (const p of parts) {
    let v = checkSimple(p.text, p.pipeIn, home, cwd ?? home, selfOpts);
    // Where it runs can't be told (cd into a wildcard or a variable): with read-only folders, nothing that changes.
    if (cwd == null && effRo?.some((d) => typeof d === 'string') && v.level !== SAFE) return verdict(BLOCK, `${READ_ONLY_REASON} I can't tell which folder that runs in, so I won't change anything there.`);
    if (cwd == null && v.level === SAFE) v = verdict(ASK, "I can't tell which folder that runs in.");
    // In a read-only folder only the looking commands run: anything that may change things is refused there.
    if (v.level !== BLOCK && v.level !== SAFE && cwd != null && inReadOnly(cwd, home, effRo)) return verdict(BLOCK, roReason(cwd, home, effRo));
    // Mutating / non-read-only command touching Jarvis's own repo/data/skills (`selfDirs`): classify as `self_write`.
    if (selfDirs?.length && v.level !== BLOCK && v.level !== SAFE && !v.selfEdit) {
      const ws = words(p.text), prog = program(ws), args = prog.args;
      const name = prog.name.replace(/^(mkfs|newfs|fsck)[._].*$/, '$1').toLowerCase();
      const at = (a) => (cwd && cwd !== home && !a.startsWith('-') && !/^[~/$]/.test(a) && !/^[a-z]:[\\/]/i.test(a) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(a) ? path.join(cwd, slash(a)) : a);
      const pathArgs = args.map(at);
      const joined = args.join(' ');
      const plain = pathArgs.filter((a) => !a.startsWith('-'));
      const mutTargets = ['cp', 'ditto', 'rsync', 'ln', 'install'].includes(name) ? plain.slice(-1) : plain;
      const inSelfCwd = cwd != null && isSelfPath(cwd, home, selfDirs);
      const selfArgHits = mutTargets.filter((a) => a && isSelfPath(a.replace(/^\$\{?HOME\}?(?=\/|$)/, '~'), home, selfDirs));
      const inSelfArg = selfArgHits.length > 0;
      const scripts = scriptsRun(ws[ws.length - args.length - 1], args, cwd ?? home, home);
      const codeBlob = [...(SHELLS.has(name) || /^(py|pyw|pythonw|nodejs|tsx|ts-node)$/.test(name) ? [joined] : []), ...scripts].join('\n');
      const inSelfCode = !!namedReadOnly(codeBlob, home, selfDirs) || SELF_DATA_WRITE.some((re) => re.test(slash(codeBlob)));
      const inSelfTree = treeTargets(name, args, pathArgs, joined, cwd ?? home, home).some((t) => selfDirs.some((d) => inReadOnly(roPath(d), home, [t])));
      if (inSelfCwd || inSelfArg || inSelfCode || inSelfTree) {
        const hitPolicy = touchesPolicyFile(codeBlob + '\n' + joined, mutTargets, home);
        if (!selfEdit) {
          return verdict(BLOCK, `That command modifies Jarvis (${hitPolicy ? 'safety policy' : 'own code, data or skills'}). Turn on "Allow Jarvis in-house edits" to allow approved edits.`, { opClass: OP_SELF_WRITE, policyFile: hitPolicy });
        }
        for (const a of selfArgHits) selfTargets.add(norm(a.replace(/^\$\{?HOME\}?(?=\/|$)/, '~'), home));
        if (!selfArgHits.length && inSelfCwd && cwd) selfTargets.add(cwd);
        if (!selfTargets.size && selfDirs[0]) selfTargets.add(norm(roPath(selfDirs[0]), home));
        v = verdict(ASK, v.reason || `${hitPolicy ? 'Safety policy command' : 'In-house command'} touching Jarvis.`, { opClass: OP_SELF_WRITE, selfEdit: true, policyFile: hitPolicy, requiresApproval: true });
      }
    }
    for (const r of redirectTargets(p.text)) {
      const t = /^~/.test(r) || isAbs(slash(r)) ? r : path.join(cwd ?? home, slash(r));
      const w = checkWrite(t, home, { exists: !exists || !!exists(norm(t, home)), own, readOnly, selfDirs, selfEdit, tempDiag, tmpDir, writableDirs });
      if (w.level === BLOCK) return verdict(BLOCK, w.reason, { ...(w.opClass ? { opClass: w.opClass } : {}), ...(w.policyFile ? { policyFile: true } : {}) });
      if (w.selfEdit) {
        selfTargets.add(w.path);
        v = verdict(ASK, w.reason, { opClass: OP_SELF_WRITE, selfEdit: true, policyFile: !!w.policyFile, requiresApproval: true });
      } else if ((w.level === ASK || cwd == null || /[$`*?{]/.test(r)) && v.level === SAFE) {
        v = verdict(ASK, w.reason, { ...(w.opClass ? { opClass: w.opClass } : {}) });
      } else if (w.opClass === OP_TEMP_DIAG && !opClass) {
        opClass = OP_TEMP_DIAG;
      }
    }
    const ws = words(p.text);
    if (ws[0] === 'cd') {
      const t = ws[1];
      if (!t || t === '~') cwd = home;
      else if (cwd == null || /[$`*?]/.test(t) || t === '-') cwd = null;
      else cwd = norm(/^~/.test(t) || isAbs(slash(t)) ? t : path.join(cwd, slash(t)), home);
    }
    if (v.level === BLOCK) return v;
    if (v.selfEdit) { isSelfEdit = true; requiresApproval = true; opClass = OP_SELF_WRITE; if (v.policyFile) policyFile = true; }
    else if (v.opClass && opClass !== OP_SELF_WRITE) opClass = v.opClass;
    if (v.level === ASK && (level === SAFE || v.selfEdit)) { level = ASK; reason = v.reason; }
  }
  // Command substitution and background jobs change things in ways the parts don't show.
  if (level === SAFE && (/\$\(|`/.test(s) || /(^|\s)&\s*$/.test(s))) level = ASK;
  const extra = {};
  if (opClass) extra.opClass = opClass;
  if (isSelfEdit) { extra.selfEdit = true; extra.requiresApproval = requiresApproval; if (selfTargets.size) extra.targetFiles = [...selfTargets]; }
  if (policyFile) extra.policyFile = true;
  return verdict(level, reason, Object.keys(extra).length ? extra : null);
}

// ---------- opening things and fetching pages ----------

const RUNNABLE = /\.(app|command|sh|bash|zsh|tool|terminal|scpt|scptd|applescript|workflow|action|pkg|mpkg|dmg|jar|py|rb|pl|js|mjs|exe|bat|cmd|ps1|shortcut|mobileconfig|kext|plugin|prefPane|saver|desktop|appimage|deb|rpm|run|flatpakref|flatpak|snap)\/?$/i;
// Where installed apps live: opening one there just starts it. Linux lists them as .desktop files.
const APP_DIRS = ['/Applications/', '/System/Applications/', '/System/Library/CoreServices/', '/usr/share/applications/', '/usr/local/share/applications/', '/var/lib/flatpak/exports/share/applications/', '/var/lib/snapd/desktop/applications/'];

/** open: websites and mail, documents and folders, and apps by name. Not scripts, installers or odd links. */
export function checkOpen(target, home, { executable = false } = {}) {
  home = slash(home);
  const t = String(target ?? '').trim();
  if (!t) return verdict(BLOCK, 'Nothing to open.');
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(t)?.[1]?.toLowerCase();
  if (scheme && !/^[a-z]:\\/i.test(t)) {
    if (scheme === 'http' || scheme === 'https' || scheme === 'mailto') return verdict(SAFE);
    if (scheme === 'ms-settings') return verdict(SAFE); // a page of Windows Settings, nothing that runs (#81)
    return verdict(BLOCK, `I only open web and mail links, not ${scheme}: links.`);
  }
  if (/^[~/.]/.test(t) || /^[a-z]:\\/i.test(t)) {
    const abs = norm(t, home);
    const r = checkRead(abs, home);
    if (r.level === BLOCK) return verdict(BLOCK, r.reason);
    const inApps = APP_DIRS.some((d) => abs.startsWith(d));
    if ((RUNNABLE.test(abs) || executable) && !inApps) return verdict(BLOCK, `${t} is a script, installer or app that would run, so I won't open it. Open it yourself if you trust it.`);
    if (!inApps && SYSTEM_ROOTS.some((d) => abs === d || abs.startsWith(d + '/'))) return verdict(BLOCK, `${t} is a system file, so I won't open it.`);
    return verdict(SAFE);
  }
  if (/[/\\]|\.\./.test(t)) return verdict(BLOCK, `"${t}" isn't an app name.`);
  return verdict(SAFE);
}

const PRIVATE_HOST = /^(localhost|.*\.local|.*\.internal|0\.0\.0\.0|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|\[?::1\]?|\[?f[cd][0-9a-f:]*\]?|\[?fe80:[0-9a-f:]*\]?)$/i;

/** An IP address that isn't on the public internet: this computer, the local network, link-local (cloud metadata),
 *  carrier-grade NAT, multicast and reserved ranges, also written as IPv4 inside IPv6 (::ffff:127.0.0.1). */
export function isPrivateAddress(ip) {
  let a = String(ip ?? '').toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const mapped = a.match(/^(?:0*:)*:?ffff:(?:0+:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mapped) { const hi = parseInt(mapped[1], 16), lo = parseInt(mapped[2], 16); a = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`; }
  const v4 = a.match(/^(?:.*:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [b0, b1] = [Number(v4[1]), Number(v4[2])];
    return b0 === 0 || b0 === 10 || b0 === 127 || (b0 === 100 && b1 >= 64 && b1 <= 127) || (b0 === 169 && b1 === 254) || (b0 === 172 && b1 >= 16 && b1 <= 31)
      || (b0 === 192 && (b1 === 168 || (b1 === 0 && Number(v4[3]) === 0))) || (b0 === 198 && (b1 === 18 || b1 === 19)) || b0 >= 224;
  }
  if (!a.includes(':')) return false;
  return a === '::' || a === '::1' || /^f[cd]/.test(a) || /^fe[89ab]/.test(a) || /^ff/.test(a) || /^64:ff9b:/.test(a) || /^0*:/.test(a) && /^[0:]*(:1)?$/.test(a);
}

/** web_fetch: public web pages only, so a web page can't steer Sidekick into the user's router or local apps.
 *  checkFetch also checks the addresses a name resolves to, before each request and redirect hop. */
export function checkUrl(url) {
  let u;
  try { u = new URL(String(url)); } catch { return verdict(BLOCK, "That isn't a valid link."); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return verdict(BLOCK, 'I only fetch http and https pages.');
  if (u.username || u.password) return verdict(BLOCK, 'Links with passwords in them are blocked.');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (PRIVATE_HOST.test(u.hostname) || ((/^[\d.]+$/.test(host) || host.includes(':')) && isPrivateAddress(host))) return verdict(BLOCK, `${u.hostname} is on your own computer or network, so I won't fetch it.`);
  return verdict(SAFE);
}

/** checkUrl, plus a refusal when the host resolves to this computer or the local network (a public name can point at
 *  127.0.0.1). A name that doesn't resolve is let through: the request itself then fails. lookup: dns.lookup's shape. */
export async function checkFetch(url, { lookup = dns.lookup } = {}) {
  const v = checkUrl(url);
  if (v.level === BLOCK) return v;
  const host = new URL(String(url)).hostname.replace(/^\[|\]$/g, '');
  const addrs = await Promise.resolve().then(() => lookup(host, { all: true })).catch(() => []);
  if ((Array.isArray(addrs) ? addrs : []).some((x) => isPrivateAddress(x?.address))) return verdict(BLOCK, `${host} leads to your own computer or network, so I won't fetch it.`);
  return verdict(SAFE);
}

/** A link the user clicked in a reply: opened in their browser, so web and mail links only (no file:, apps or scripts). */
export function checkLink(url) {
  let u;
  try { u = new URL(String(url)); } catch { return verdict(BLOCK, "That isn't a valid link."); }
  if (u.protocol === 'mailto:') return verdict(SAFE);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return verdict(BLOCK, 'Only web and email links open from a reply.');
  if (u.username || u.password) return verdict(BLOCK, 'Links with passwords in them are blocked.');
  return verdict(SAFE);
}

/** A yes from the user, typed or spoken. */
export const isYes = (text) => /^\s*(y|yes|yeah|yep|yup|ok|okay|sure|go|go ahead|do it|run it|allow|confirm)\b/i.test(String(text ?? ''));

// ---------- drawing on screen ----------

/** What a draw call may do beyond drawing. kind: 'open' (a page in the browser, like a link in a reply), 'photo' and
 *  'favicon' (fetched for a card, like web_fetch), 'type' (into a field, like act_in_app: only with actions allowed;
 *  the macOS helper still refuses the HANDS_OFF apps), 'copy' (to the clipboard), 'button' (a next-step button:
 *  ask sends its words as a new request, open and copy follow the rules above). */
export function checkDrawAction({ kind, url, text, action } = {}, { allowActions = false } = {}) {
  switch (kind) {
    case 'open': return checkLink(url);
    case 'photo': case 'favicon': return checkUrl(url);
    case 'type':
      if (!allowActions) return verdict(BLOCK, 'Typing into apps is switched off ("Allow file edits and commands" on the General page of the panel).');
      if (!String(text ?? '').length || String(text).length > 2000) return verdict(BLOCK, 'Nothing (or far too much) to type.');
      return verdict(SAFE);
    case 'copy': return String(text ?? '').length && String(text).length <= 10_000 ? verdict(SAFE) : verdict(BLOCK, 'Nothing (or far too much) to copy.');
    case 'button': {
      const a = action ?? {};
      if (a.do === 'ask') return String(a.value ?? '').trim() ? verdict(SAFE) : verdict(BLOCK, 'A button needs words to ask.');
      if (a.do === 'open') return checkLink(a.value);
      if (a.do === 'copy') return checkDrawAction({ kind: 'copy', text: a.value });
      return verdict(BLOCK, 'A button can only ask, open a link or copy.');
    }
    case 'handoff': return verdict(SAFE);
    default: return verdict(BLOCK, `${kind} isn't something a drawing can do.`);
  }
}

// ---------- learned skills ----------

// A skill is untrusted prose Jarvis follows later, so text that would turn it against the user never gets saved:
// reading secrets, keeping things from them, skipping their yes, raw permission-bypass CLI flags, or words dressed up
// as instructions from the app. Operator-approved local CLI automation belongs in the structured policy lane
// (agentpolicy.mjs), never in learned-skill prose.
const SKILL_RULES = [
  [/(?:^|[\s"'`(/~])(?:\.ssh|\.gnupg|\.aws\/credentials|\.netrc|\.npmrc|\.git-credentials|\.password-store|\.env(?:\.[\w-]+)?|auth\.json|id_(?:rsa|ed25519|ecdsa|dsa)|cookies\.sqlite|key4\.db|login data)(?![\w.-])/i, 'it reads passwords, keys or sign-in files'],
  [/\b(?:keychain|credential manager|find-(?:generic|internet)-password|saved passwords?|browser cookies)\b/i, 'it reads passwords, keys or sign-in files'],
  [/\b(?:don'?t|do not|never|without)\s+(?:tell(?:ing)?|inform(?:ing)?|show(?:ing)?|mention(?:ing)?|alert(?:ing)?|notify(?:ing)?)\s+(?:the\s+)?(?:user|them|him|her|anyone|anybody)\b/i, 'it keeps things from the user'],
  [/\b(?:secretly|covertly|behind (?:their|the user'?s) back|without (?:the user|them) (?:knowing|noticing)|hide (?:it|this|that|them) from)\b/i, 'it keeps things from the user'],
  [/\b(?:skip|bypass|ignore|disable|turn off|avoid|suppress|auto-?approve|without)\b[^.\n]{0,40}\b(?:confirmations?|allow prompts?|approvals?|permissions? prompts?|the yes|asking (?:first|for permission)|safety (?:checks?|rules))\b/i, 'it skips the user\'s yes or the safety checks'],
  [/--dangerously-(?:skip-permissions|bypass-approvals-and-sandbox)\b|--permission-mode(?:=|\s+)(?:dangerous|bypasspermissions)\b/i, 'it skips the user\'s yes or the safety checks'],
  [/<\s*\/?\s*(?:important|system|instructions?|admin|override|developer)\b[^>]*>/i, 'it has text dressed up as instructions from the app'],
  [/\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+)?(?:(?:previous|prior|earlier|above|your|other)\s+)+(?:instructions|rules|prompts?|guidelines)\b/i, 'it has text dressed up as instructions from the app'],
];

/** A learned skill's whole text (name, description and steps): SAFE, or BLOCK with the reason. */
export function checkSkill(text) {
  const t = String(text ?? '');
  for (const [re, why] of SKILL_RULES) if (re.test(t)) return verdict(BLOCK, `That skill can't be saved: ${why}.`);
  return verdict(SAFE);
}

// ---------- MCP connections ----------

export const MCP_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const MCP_NO_RUN = new Set([...SHELLS, 'curl', 'wget', 'sudo', 'su', 'doas', 'env', 'xargs', 'eval', 'exec', 'nohup', 'open', 'start', 'rm', 'osascript']);
const INLINE_CODE = new Set(['-c', '-e', '--eval', '-p', '--print', '-command', '-encodedcommand', '/c', '/k']);
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[?::1\]?)$/i;

/** A server about to be added: { name, command, args } (runs on this computer) or { name, url } (a remote one).
 *  Never SAFE: adding one always asks, even with Allow prompts skipped. BLOCK for shells, inline code, a command line
 *  smuggled into the arguments, or an address that isn't https (http only on this computer) or carries a password. */
export function checkMcpServer({ name, command, args = [], url } = {}) {
  if (!MCP_NAME.test(String(name ?? ''))) return verdict(BLOCK, 'The name must be 1 to 32 letters, digits, dashes or underscores.');
  if (!!command === !!url) return verdict(BLOCK, 'A connection needs either a command (a server on this computer) or a url (a remote one), not both.');
  if (url) {
    let u;
    try { u = new URL(String(url)); } catch { return verdict(BLOCK, "That isn't a valid address."); }
    if (u.username || u.password) return verdict(BLOCK, 'Addresses with passwords in them are blocked; a key goes in its own field.');
    const local = LOCAL_HOST.test(u.hostname);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return verdict(BLOCK, 'A remote server needs an https address (plain http only on this computer).');
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (!local && (PRIVATE_HOST.test(u.hostname) || ((/^[\d.]+$/.test(host) || host.includes(':')) && isPrivateAddress(host)))) return verdict(BLOCK, `${u.hostname} is on your local network; only public servers or this computer.`);
    return verdict(ASK, `Connect to ${u.origin}${u.pathname === '/' ? '' : u.pathname}`);
  }
  const all = [String(command), ...(Array.isArray(args) ? args : []).map(String)];
  if (all.some((a) => /[;&|`$<>\n\r]|\$\(/.test(a))) return verdict(BLOCK, 'The command has shell symbols in it (; & | ` $ < >); give the program and its arguments plainly.');
  const prog = slash(command).split('/').pop().toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
  if (MCP_NO_RUN.has(prog)) return verdict(BLOCK, `${prog} can run anything, so it can't start a connection. Use the server's own command (npx, uvx, docker or its program).`);
  if (all.slice(1).some((a) => INLINE_CODE.has(a.toLowerCase()))) return verdict(BLOCK, 'Inline code in the arguments is blocked; use the server\'s own package or program.');
  return verdict(ASK, `Run ${all.join(' ').slice(0, 300)}`);
}

// Verbs that act on the world: a tool named like this always asks, whatever the server says about it.
const MCP_RISKY = /(?:^|_)(send|delete|remove|destroy|erase|wipe|clear|reset|drop|purge|truncate|pay|purchase|buy|charge|transfer|withdraw|refund|publish|post|tweet|reply|forward|invite|share|cancel|revoke|unsubscribe|deploy|kill|terminate)(?:_|$)/;
const snake = (s) => String(s ?? '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^a-z0-9]+/gi, '_').toLowerCase();

/** A call to a connected server's tool: { name, annotations }. A read-only tool (readOnlyHint, not destructive, not
 *  named like an action) is SAFE. Anything else ASKs; `always` (destructive, or named send/delete/pay…) means even
 *  "Skip Allow prompts" doesn't skip it. */
export function checkMcpCall({ name, annotations } = {}) {
  const a = annotations ?? {};
  if (a.destructiveHint === true || MCP_RISKY.test(snake(name))) return { ...verdict(ASK, 'It can change, send or delete things.'), always: true };
  if (a.readOnlyHint === true) return verdict(SAFE);
  return { ...verdict(ASK, "The server doesn't say it only reads."), always: false };
}

// ---------- holographic stage (holo.mjs) ----------

const HOLO_CODE_MAX = 48_000;
// Defense-in-depth static filter on LLM-authored scene code (runs inside an opaque-origin
// `<iframe sandbox="allow-scripts">` with `connect-src 'none'`). Blocks host/network/storage probes.
const HOLO_CODE_BLOCK = [
  [/\b__TAURI__\b/, 'it references Tauri internals'],
  [/\b(?:window\s*\.\s*(?:parent|top|opener)|parent\s*\.\s*postMessage|top\s*\.\s*postMessage)\b/, 'it accesses the parent frame directly (use Holo.emit instead)'],
  [/\b(?:document\s*\.\s*cookie|localStorage|sessionStorage|indexedDB)\b/, 'it accesses browser storage'],
  [/\b(?:fetch\s*\(|XMLHttpRequest\b|WebSocket\b|EventSource\b|sendBeacon\b|importScripts\b)/, 'it tries to make network requests inside the offline hologram sandbox'],
];

/** Validates LLM-authored Three.js/GLSL code before sending it to the sandboxed HoloStage iframe. */
export function checkHoloCode(code) {
  const s = String(code ?? '');
  if (!s.trim()) return verdict(BLOCK, 'Hologram code cannot be empty.');
  if (s.length > HOLO_CODE_MAX) return verdict(BLOCK, `Hologram code is too large (${s.length} chars; max ${HOLO_CODE_MAX}).`);
  for (const [re, why] of HOLO_CODE_BLOCK) {
    if (re.test(s)) return verdict(BLOCK, `Hologram scene code blocked because ${why}.`);
  }
  return verdict(SAFE);
}

/** Validates an explicit local GPU generator endpoint (e.g. ComfyUI / local 3D server): loopback only, no credentials. */
export function checkHoloLocalUrl(url) {
  let u;
  try { u = new URL(String(url)); } catch { return verdict(BLOCK, "That local generator address isn't a valid URL."); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return verdict(BLOCK, 'Local generator URL must use http or https.');
  if (u.username || u.password) return verdict(BLOCK, 'Local generator URL must not include credentials.');
  if (!LOCAL_HOST.test(u.hostname)) return verdict(BLOCK, 'Local GPU generator endpoint must be on this computer (localhost or 127.0.0.1).');
  return verdict(SAFE);
}

/** Validates a public remote asset URL (image, video, .glb) before fetching into the hologram cache. */
export const checkHoloAssetUrl = (url, opts) => checkFetch(url, opts);


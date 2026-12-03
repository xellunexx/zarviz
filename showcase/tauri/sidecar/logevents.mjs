// Provider-error events, rebuilt from a pipe's retained tail (DESIGN-ROUND3.md §3–§5).
// The monitor used to judge a lane from the last six (or fourteen) trimmed lines of each pipe alone, with one word test
// per line. The round-3 review broke that five ways with one root: the truth does not live in lines. A provider's error
// report is one EVENT, printed on several lines, sometimes on both pipes, and the lane's later work is another thing
// written after it. Here a tail is read with its structure intact (blank lines, indentation, brackets, stamps):
//   - each physical line gets one SHAPE, decided by its form in a fixed order (shapeOfText);
//   - a header line opens an event, which takes the lines after it as its body while they are one of five structural
//     units (U1 indented, U2 payload, U3 exception frames, U4 fields, U5 the provider's own contiguous prose), and
//     ends for good at the first line that is none of them: no later line can rejoin it (a blank line ends it too,
//     except as a paragraph break before more of the provider's own prose);
//   - what is left is WORK (a record of the lane's own output), NOISE (terminal control, a bare prompt, liveness lines,
//     spinner frames: neither error nor work) or an ORPHAN (body-shaped lines with no header above them: never work);
//   - an orphan is attributed to an error event on the other pipe only when exactly one fits (runView).
// Pure: no I/O, no clocks, no provider's wording. What an error's header looks like, what a line's stamp is and what
// the provider's own speech sounds like come in as `vocab` ({ stamp, isHeader, providerProse }) from
// providercondition.mjs, which judges the events (runCondition). Tested in test/logevents.test.mjs.

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
// A rule, a box edge or punctuation only (agentmonitor.mjs's NOISE_LINE_RE, kept).
const RULE_RE = /^[\s─━═\-=_*·•.|/\\]+$/;
const DEFAULT_SLACK_MS = 2000;
/** Periodic liveness: the same template at least this many times in one pipe's window (DESIGN §12 E). */
export const PERIODIC_MIN = 3;

// ---------- shapes ----------
const FRAME_RE = /^(?:at\s+(?:async\s+)?(?:new\s+)?[\w$.<>[\]]+\s*\(|at\s+\S+:\d+:\d+|File\s+"[^"]*",\s+line\s+\d+|\.{3}\s*\d+\s+more\b|caused\s+by\s*:|During handling of the above exception\b|The above exception was the direct cause\b)/i;
// A field: one name, a separator, a token-like value. An unquoted name before ":" needs a space after it (a URL or a
// Windows path is not a field); "=" needs none.
const FIELD_RE = /^(?:("[^"\n]{1,80}"|'[^'\n]{1,80}')\s*[:=]\s*|([A-Za-z_][\w.-]{0,60})(?::\s+|\s*=\s*))(\S.*?)[,;]?$/;
const V_NUMBER_RE = /^-?\d+(?:[.,]\d+)?\s*(?:%|[A-Za-zµ]{1,12})?$/;
const V_QUOTED_RE = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')$/;
const V_STATUS_RE = /^[1-5]\d\d(?:\s+[A-Z][A-Za-z'-]*){1,5}$/;
const V_TIME_RE = /^(?:\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:\s?(?:Z|UTC|GMT|[+-]\d{2}:?\d{2}))?)?|\d{1,2}:\d{2}(?::\d{2})?(?:\s?(?:am|pm|UTC|GMT|Z))?|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT)$/i;
const V_TOKEN_RE = /^[^\s{}[\]]+$/;
const tokenLike = (v) => V_NUMBER_RE.test(v) || V_QUOTED_RE.test(v) || V_STATUS_RE.test(v) || V_TIME_RE.test(v) || V_TOKEN_RE.test(v);
// A bare shell or REPL prompt and nothing after it: an optional environment, "PS ", user@host, a path, a terminator.
const PROMPT_RE = /^(?:\([\w.-]+\)\s*)?(?:PS\s+)?(?:[\w.-]+@[\w.-]+(?::|\s+))?(?:(?:[A-Za-z]:)?[\\/~][^>$#%❯➜]*)?\s*(?:>>>|❯|➜|[>$#%])\s*$/;
const LIVE_TERM_RE = /\b(?:heart-?beats?|keep-?alives?|ping(?:s|ing)?|pongs?|alive|healthy|health[- ]?check|liveness|still\s+(?:running|working|alive|waiting|here|going|active)|idle|idling|ticks?|uptime)\b/i;
// What may stand beside a liveness statement and still leave it one: state and subject words, never a result.
const LIVE_FILLER = new Set(['ok', 'okay', 'up', 'yes', 'true', 'still', 'is', 'are', 'am', 'the', 'a', 'an', 'lane', 'agent', 'worker', 'process', 'server', 'service', 'session', 'connection', 'daemon', 'job', 'task', 'status', 'state', 'check', 'at', 'on', 'for', 'now', 'and', 'i', 'it', 'we', 'here', 'running', 'working', 'waiting', 'active', 'ready', 'live', 'online', 'connected', 'received', 'sent', 'pid', 'port', 'http', 's', 'ms', 'sec', 'secs', 'seconds', 'min', 'mins', 'minutes']);
const LIVE_WORD_RE = /^(?:heart-?beats?|keep-?alives?|keep|ping(?:s|ing)?|pongs?|alive|healthy|health|liveness|idle|idling|ticks?|uptime)$/i;
const URL_G = /https?:\/\/\S+/gi;
const CALL_RE = /\b[\w$.]+\(/;
const SPIN_GLYPH_RE = /^[⠀-⣿◐◓◑◒◴◷◶◵◜◠◝◞◡◟]/u;
const BAR_RE = /^(?:\[[#=\->.\s█▓▒░■□▪▫]*\]|[█▓▒░■□▏▎▍▌▋▊▉]+)?\s*(?:\d{1,3}(?:\.\d+)?\s*%)?\s*(?:\(?\d+\s*\/\s*\d+\)?)?$/;

/** Does a line name a file by its path (two segments or more, the last with an extension)? A URL or a host is not one. */
export function namesFile(text) {
  for (const raw of String(text ?? '').replace(URL_G, ' ').split(/\s+/)) {
    const tok = raw.replace(/^["'`(<[]+|["'`)>\],.;:!?]+$/g, '');
    if (!/[\\/]/.test(tok)) continue;
    const segs = tok.split(/[\\/]+/).filter(Boolean);
    if (segs.length < 2 || !/^[\w.@~-]+\.[A-Za-z][A-Za-z0-9]{0,5}$/.test(segs.at(-1))) continue;
    if (/^[\w-]+(?:\.[\w-]+)+$/.test(segs[0]) && !/^[A-Za-z]:$/.test(segs[0])) continue; // host/path: a link, not a file
    return true;
  }
  return false;
}

/**
 * Does a line read as a structured literal's line (JSON, Node's util.inspect, a Python repr): strings, numbers,
 * true/false/null/None/undefined, keys followed by ":", punctuation and nested openers? Prose (two bare words in a
 * row) does not. → { ok, delta (openers minus closers), keyed (it starts with a key) }.
 */
export function lexPayload(text) {
  const s = String(text ?? '');
  const TOKENS = [
    ['ws', /\s+/y],
    ['str', /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/y],
    ['time', /\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?/y],
    ['num', /[-+]?(?:0x[0-9a-f]+|\d+(?:\.\d+)?(?:e[-+]?\d+)?)n?(?![\w])/iy],
    ['word', /(?:true|false|null|undefined|None|True|False|NaN|-?Infinity)(?![\w$])/y],
    ['tag', /\[(?:Object|Array|Function|Getter|Setter|Circular|class|Symbol|Promise|Buffer|[A-Z]\w*Error)(?:[:/ ][^\]\n]*)?\]/y],
    ['more', /\.{3}\s*\d+\s+more\s+\w+|\.{3}/y],
    ['ref', /<[^<>\n]{1,60}>/y],
    ['ident', /[A-Za-z_$][\w$.\-/]*/y],
    ['punct', /=>|[{}[\](),:=+]/y],
  ];
  let i = 0, delta = 0, n = 0, keyed = false;
  while (i < s.length) {
    let hit = null;
    for (const [kind, re] of TOKENS) { re.lastIndex = i; const m = re.exec(s); if (m && m[0]) { hit = [kind, m[0]]; break; } }
    if (!hit) return { ok: false, delta: 0, keyed: false };
    const [kind, tok] = hit;
    const rest = s.slice(i + tok.length);
    // A bare word is a key (":" or "=" after it) or a class tag (an opener after it); anything else is prose.
    if (kind === 'ident' && !/^\s*(?::|=|[{([])/.test(rest)) return { ok: false, delta: 0, keyed: false };
    if (kind !== 'ws') { if (n === 0 && (kind === 'ident' || kind === 'str') && /^\s*:/.test(rest)) keyed = true; n++; }
    if (kind === 'punct') { if ('{[('.includes(tok)) delta++; else if ('}])'.includes(tok)) delta--; }
    i += tok.length;
  }
  return { ok: n > 0, delta, keyed };
}
// A line that only makes sense inside a larger literal: a lone bracket, a key and its opener, an element with a comma.
// A complete object or array on its own line is not one: it is a record (a JSON-lines agent's output).
function payloadFragment(text) {
  const lex = lexPayload(text);
  if (!lex.ok) return false;
  if (/^[\]})]/.test(text) || lex.delta !== 0) return true;
  if (/^[{[]/.test(text)) return false;
  return /,$/.test(text) || lex.keyed;
}
// Brackets a line of prose leaves open: braces and square brackets by count, a round one only at the line's end.
const openDepth = (t) => Math.max(0, (t.match(/[{[]/g) ?? []).length - (t.match(/[}\]]/g) ?? []).length) + (/\(\s*$/.test(t) ? 1 : 0);

function livenessWording(text) {
  if (!LIVE_TERM_RE.test(text) || /https?:\/\//i.test(text) || namesFile(text) || CALL_RE.test(text)) return false;
  const words = text.replace(/[\w.-]+=\S+/g, ' ').toLowerCase().match(/[a-z][a-z-]*/g) ?? [];
  return words.length <= 8 && words.every((w) => LIVE_WORD_RE.test(w) || LIVE_FILLER.has(w));
}

/** One line's shape from its text alone (after its stamp), in the design's order. Periodic liveness is decided per window. */
export function shapeOfText(text, { vocab, emptied = false, rewritten = false } = {}) {
  const t = String(text ?? '').trim();
  if (!t) return emptied ? 'control' : 'blank';
  if (RULE_RE.test(t)) return 'control';
  if (vocab.isHeader(t)) return 'header';
  if (FRAME_RE.test(t)) return 'frame';
  const f = FIELD_RE.exec(t);
  if (f && tokenLike(f[3].trim())) return 'field';
  if (payloadFragment(t)) return 'payload';
  if (PROMPT_RE.test(t)) return 'prompt';
  if (livenessWording(t)) return 'liveness';
  if (SPIN_GLYPH_RE.test(t) || (rewritten && /^[|/\\-]\s/.test(t)) || (BAR_RE.test(t) && /[[█▓▒░■□%]/.test(t))) return 'spinner';
  return 'prose';
}

// A line with what varies from one beat to the next taken out: numbers, durations, hex ids, UUIDs.
const template = (t) => t.toLowerCase().replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '#').replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{8,}\b/g, '#').replace(/\d+(?:[.,:]\d+)*/g, '#').replace(/\s+/g, ' ').trim();
const indentOf = (s) => { let n = 0; for (const ch of s) { if (ch === ' ') n++; else if (ch === '\t') n += 4; else break; } return n; };

/** A tail's physical lines: blank lines and indentation kept, ANSI stripped, only the last frame of a CR-rewritten line kept. */
export function physicalLines(raw, { channel = 'log', vocab, partialStart = false } = {}) {
  const parts = String(raw ?? '').replace(/\r\n/g, '\n').split('\n');
  if (parts.length && parts.at(-1) === '') parts.pop(); // the file's closing newline is not a line
  if (partialStart && parts.length) parts.shift();      // the window began inside this line
  return parts.map((p, index) => {
    const body = p.replace(/\r+$/, '');
    const rewritten = body.includes('\r');
    const frame = rewritten ? body.slice(body.lastIndexOf('\r') + 1) : body;
    const clean = frame.replace(ANSI_RE, '').replace(CTRL_RE, '');
    const st = vocab.stamp(clean.trim());
    const text = String(st.text ?? '').trim();
    return { channel, index, text, indent: st.at != null ? 0 : indentOf(clean), stamp: st.at ?? null, shape: shapeOfText(text, { vocab, emptied: !clean.trim() && clean.length !== frame.length, rewritten }) };
  });
}

const isNoise = (l) => l.shape === 'control' || l.shape === 'liveness' || l.shape === 'spinner';

/** Does a window that does not start at byte 0 begin inside a report (its first whole line is body-shaped)? */
export function startsInsideReport(raw, { vocab } = {}) {
  const first = physicalLines(raw, { vocab, partialStart: true }).find((l) => l.shape !== 'blank');
  if (!first || first.stamp != null) return false;
  return first.shape === 'frame' || first.shape === 'field' || first.shape === 'payload' || first.indent > 0;
}

/**
 * One pipe's tail as events, work, noise and orphans, in append order.
 * → { channel, lines, items, events, work, noise, orphans }. An event: { kind: 'event', header, body, summary, joined,
 * joinedFrom, end, stamp, first, last }; end is 'closed' (it ran to the end of what was written), 'payload-closed',
 * 'boundary' (a blank line, a prompt, a new header, a later stamp, or a line that is none of its units ended it),
 * 'truncated-payload' or 'open-at-end'. The others: { kind, lines, stamp, first, last } (an orphan at a cut window's
 * start also has cut: true).
 */
export function channelView(raw, { channel = 'log', vocab, partialStart = false, slackMs = DEFAULT_SLACK_MS } = {}) {
  const lines = physicalLines(raw, { channel, vocab, partialStart });
  // Periodic liveness: decided after the shapes that come before it in the order.
  const seen = new Map();
  for (const l of lines) { if (l.shape === 'prose' || l.shape === 'liveness' || l.shape === 'spinner') { const k = template(l.text); if (/[a-z]/.test(k)) seen.set(k, (seen.get(k) ?? 0) + 1); } }
  for (const l of lines) if (l.shape === 'prose' && (seen.get(template(l.text)) ?? 0) >= PERIODIC_MIN) l.shape = 'liveness';
  const margin = lines.reduce((m, l) => (l.shape === 'blank' || l.stamp != null ? m : Math.min(m, l.indent)), Infinity);

  const items = [];
  let ev = null, run = null;
  const take = (L, unit) => { ev.body.push(L); ev.last = L.index; ev.unit = unit; if (L.stamp != null) ev.lastStamp = L.stamp; };
  const finish = (atEnd) => {
    ev.end = ev.depth > 0 ? (atEnd ? 'open-at-end' : 'truncated-payload') : ev.payload === 'truncated' ? 'truncated-payload' : ev.payload === 'closed' ? 'payload-closed' : atEnd ? 'closed' : 'boundary';
    for (const k of ['depth', 'payload', 'unit', 'lastStamp', 'frames', 'python', 'gap']) delete ev[k];
    ev = null;
  };
  // 'body': the line is the event's; 'skip': it neither ends nor extends it; 'end': the event is over.
  const continues = (L) => {
    const noise = isNoise(L);
    const free = L.stamp == null || (ev.lastStamp != null && Math.abs(L.stamp - ev.lastStamp) <= slackMs); // same burst
    if (ev.depth > 0) {
      if (L.shape === 'blank') return 'skip';
      const lex = free ? lexPayload(L.text) : { ok: false };
      if (lex.ok) { take(L, 'U2'); ev.depth += lex.delta; if (ev.depth <= 0) { ev.depth = 0; ev.payload = 'closed'; } return 'body'; }
      if (noise) return 'skip';
      ev.depth = 0; ev.payload = 'truncated'; // the line is judged on its own
    }
    if (noise) return 'skip';
    const contiguous = ev.unit === 'header' || ev.unit === 'U4' || ev.unit === 'U5';
    const speech = contiguous && !ev.payload && L.stamp == null && L.shape === 'prose' && L.indent <= ev.header.indent && vocab.providerProse(L.text) && !namesFile(L.text);
    // A blank line ends the event, except as a paragraph break inside the provider's own prose: the event stays open
    // across it only for a line that is the provider's speech (operator decision, 3 Dec: the other way a provider's
    // advice after a blank line hid a real quota). Anything else after the blank line finds the event ended.
    if (L.shape === 'blank') { if (contiguous && !ev.payload) { ev.gap = true; return 'skip'; } return 'end'; }
    if (ev.gap) { if (!speech) return 'end'; ev.gap = false; }
    if (L.shape === 'prompt' || !free) return 'end';
    if (L.stamp == null && L.indent > ev.header.indent) { take(L, 'U1'); if (L.shape === 'frame') ev.frames++; const lex = lexPayload(L.text); ev.depth = Math.max(0, lex.ok ? lex.delta : openDepth(L.text)); return 'body'; }
    if (L.shape === 'frame') { take(L, 'U3'); ev.frames++; ev.depth = openDepth(L.text); return 'body'; }
    if (L.shape === 'header') {
      // Python's order: Traceback, frames, then the summary line of the same event.
      if (ev.python && ev.frames > 0 && !ev.summary) { ev.summary = L; take(L, 'header'); return 'body'; }
      return 'end';
    }
    if (ev.payload) return 'end'; // the report's payload is over: only indented lines and frames may follow
    const lex = lexPayload(L.text);
    if (lex.ok && (lex.delta > 0 || /^[{[]/.test(L.text))) { take(L, 'U2'); ev.depth = Math.max(0, lex.delta); if (!ev.depth) ev.payload = 'closed'; return 'body'; }
    if (contiguous && L.shape === 'field') { take(L, 'U4'); return 'body'; }
    if (speech || (contiguous && L.shape === 'prose' && L.indent <= ev.header.indent && vocab.providerProse(L.text) && !namesFile(L.text))) { take(L, 'U5'); return 'body'; }
    return 'end';
  };
  const orphan = (L) => {
    if (run?.kind === 'orphan' && run.last === L.index - 1) { run.lines.push(L); run.last = L.index; return; }
    run = { kind: 'orphan', channel, lines: [L], stamp: L.stamp, first: L.index, last: L.index };
    if (partialStart && !items.length) run.cut = true;
    items.push(run);
  };
  for (const L of lines) {
    if (ev) {
      const r = continues(L);
      if (r === 'body') continue;
      if (r === 'skip') { if (L.shape !== 'blank') items.push({ kind: 'noise', channel, lines: [L], stamp: L.stamp, first: L.index, last: L.index }); continue; }
      finish(false);
    }
    if (L.shape === 'blank') { run = null; continue; }
    if (isNoise(L) || L.shape === 'prompt') { items.push({ kind: 'noise', channel, lines: [L], stamp: L.stamp, first: L.index, last: L.index }); if (L.shape === 'prompt') run = null; continue; }
    if (L.shape === 'header') {
      const complete = /^[{[]/.test(L.text) && (() => { const lex = lexPayload(L.text); return lex.ok && lex.delta === 0; })();
      ev = { kind: 'event', channel, header: L, body: [], summary: null, joined: [], joinedFrom: null, end: null, stamp: L.stamp, first: L.index, last: L.index,
        depth: complete ? 0 : openDepth(L.text), payload: complete ? 'closed' : null, unit: 'header', lastStamp: L.stamp, frames: 0, python: /^traceback\b/i.test(L.text) };
      items.push(ev); run = null; continue;
    }
    if (L.shape === 'frame' || L.shape === 'field' || L.shape === 'payload') { orphan(L); continue; }
    if (L.stamp == null && L.indent > margin) {
      if (run?.kind === 'work' && run.last === L.index - 1) { run.lines.push(L); run.last = L.index; } else orphan(L);
      continue;
    }
    run = { kind: 'work', channel, lines: [L], stamp: L.stamp, first: L.index, last: L.index };
    items.push(run);
  }
  if (ev) finish(true);
  const of = (kind) => items.filter((x) => x.kind === kind);
  return { channel, lines, items, events: of('event'), work: of('work'), noise: of('noise'), orphans: of('orphan') };
}

/**
 * Both pipes as one view. An orphan is attributed to an error event on the other pipe only when exactly one fits:
 * both stamped and within the clock tolerance; or neither stamped, that pipe holds one unstamped event, it is followed
 * there only by noise, and the orphan is followed on its own pipe only by noise or other orphans. Its lines are then
 * the event's (`joined`, `joinedFrom`). With no candidate or several, nothing is attributed.
 * → { channels: { stdout, stderr }, events, work, noise, orphans }.
 */
export function runView(pipes = {}, { vocab, slackMs = DEFAULT_SLACK_MS } = {}) {
  const channels = {};
  for (const name of ['stdout', 'stderr']) {
    const p = pipes[name];
    channels[name] = channelView(p?.raw ?? '', { channel: name, vocab, partialStart: !!p?.partialStart, slackMs });
  }
  const after = (ch, item, ok) => ch.items.filter((x) => x.first > item.last).every(ok);
  for (const [own, other] of [['stdout', 'stderr'], ['stderr', 'stdout']]) {
    const P = channels[own], Q = channels[other];
    for (const o of P.orphans) {
      let target = null;
      if (o.stamp != null) {
        const fits = Q.events.filter((e) => e.stamp != null && Math.abs(e.stamp - o.stamp) <= slackMs);
        if (fits.length === 1) target = fits[0];
      } else {
        const bare = Q.events.filter((e) => e.stamp == null);
        const cand = Q.events.at(-1);
        if (bare.length === 1 && cand === bare[0] && after(Q, cand, (x) => x.kind === 'noise') && after(P, o, (x) => x.kind === 'noise' || x.kind === 'orphan')) target = cand;
      }
      if (target) { target.joined.push(...o.lines); target.joinedFrom = own; o.attributedTo = other; }
    }
  }
  const all = (k) => [...channels.stderr[k], ...channels.stdout[k]];
  return { channels, events: all('events'), work: all('work'), noise: all('noise'), orphans: all('orphans') };
}

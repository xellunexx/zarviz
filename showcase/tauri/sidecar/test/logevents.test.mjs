// Provider-error events (logevents.mjs, DESIGN-ROUND3.md §3–§5): a pipe's retained tail read as lines with a shape,
// grouped into error events (a header and its body, by structure), work, noise and orphans, and both pipes put in
// order. The judgement on top of it (runCondition, providercondition.mjs) is the one a live run and an ended run share.
// Run: npm test
import assert from 'node:assert/strict';
import { channelView, lexPayload, runView, startsInsideReport } from '../logevents.mjs';
import { LOG_VOCABULARY as vocab, runCondition } from '../providercondition.mjs';

const S = 1000, MIN = 60_000;
const T0 = Date.parse('2026-12-03T07:00:00Z');
const iso = (ms) => new Date(ms).toISOString().replace(/\.000Z$/, 'Z');
const text = (lines) => (Array.isArray(lines) ? `${lines.join('\n')}\n` : lines);
const view = (lines, o = {}) => channelView(text(lines), { channel: 'stdout', vocab, ...o });
const shape = (line) => view([line]).lines[0].shape;
const E429 = 'Error: 429 Too Many Requests';
const QUOTA = 'Error: You have exceeded your current quota.';
const WORK = 'wrote output file and continued tests';

// 1. A line's shape is decided by its form, in a fixed order (§3.2). An error's marks are tested before noise, so a
// repeated error is never "periodic noise"; a field's value is token-like, so "Status: <prose>" is not a field.
for (const [line, want] of [
  ['', 'blank'], ['   ', 'blank'],
  ['\x1b[2K\x1b[1G', 'control'], ['────────────', 'control'], ['-----', 'control'],
  [E429, 'header'], ['TypeError: x is not a function', 'header'], ['Traceback (most recent call last):', 'header'], ['HTTP 503 Service Unavailable', 'header'],
  ['✓ quota tests: passed', 'prose'],
  ['at fetchModel (client.js:10:5)', 'frame'], ['at async run (agent.js:4:2)', 'frame'], ['at C:\\x\\y.js:3:1', 'frame'], ['File "agent.py", line 12, in <module>', 'frame'], ['... 12 more', 'frame'], ['Caused by: the upstream closed the stream', 'frame'],
  ['Retry-After: 45', 'field'], ['request_id: abc', 'field'], ['"errorKind": "rate_limit",', 'field'], ['uptime=30s', 'field'], ['Documentation: https://example.com/docs/quotas', 'field'], ['Date: Wed, 21 Oct 2026 07:28:00 GMT', 'field'],
  [`Status: ${WORK}`, 'prose'],
  ['{', 'payload'], ['}', 'payload'], ['},', 'payload'], ['"details": {', 'payload'], ["headers: { 'retry-after': '45' },", 'payload'],
  ['{"type":"assistant","text":"working"}', 'prose'],
  ['PS C:\\lab\\jbuz>', 'prompt'], ['C:\\Users\\x>', 'prompt'], ['user@host:~/work$', 'prompt'], ['>>>', 'prompt'], ['$', 'prompt'],
  ['PS C:\\lab\\jbuz> npm test', 'prose'],
  ['heartbeat: lane still alive', 'liveness'], ['still working...', 'liveness'], ['ping', 'liveness'], ['keep-alive ok', 'liveness'],
  ['Waiting for tests in src/app.test.js', 'prose'], ['still running tests for module auth', 'prose'],
  ['⠋ thinking', 'spinner'], ['[=====>      ] 45%', 'spinner'], ['45%', 'spinner'],
  ['- wrote src/app.js', 'prose'],
  [WORK, 'prose'],
]) assert.equal(shape(line), want, `shape of ${JSON.stringify(line)}`);
// A stamp is a flag beside the shape: the shape is decided on the text after it.
{
  const l = view([`[${iso(T0)}] ${E429}`]).lines[0];
  assert.deepEqual([l.stamp, l.shape, l.text], [T0, 'header', E429]);
}
// Periodic liveness: the same template (numbers, stamps and ids normalized) at least 3 times in the window.
{
  const beat = (n) => `[${iso(T0 + n * 30 * S)}] HEARTBEAT OK: http=200 pid=51788 uptime=${n * 30}s port=8765`;
  assert.deepEqual(view([beat(1), beat(2), beat(3)]).lines.map((l) => l.shape), ['liveness', 'liveness', 'liveness']);
  const tick = (n) => `Shorts tick: batch ${n} of 40 rendered`;
  assert.deepEqual(view([tick(1), tick(2), tick(3)]).lines.map((l) => l.shape), ['liveness', 'liveness', 'liveness']);
  assert.deepEqual(view([tick(1), tick(2), WORK]).lines.map((l) => l.shape), ['prose', 'prose', 'prose'], 'twice is not periodic');
  assert.deepEqual(view([E429, E429, E429, E429]).lines.map((l) => l.shape), ['header', 'header', 'header', 'header'], 'an error repeated is a series of events');
}
// A carriage-return rewrite keeps its last frame; only there is a lone | / - \ a spinner frame.
{
  const l = view('| building\r/ building\r- building\n').lines[0];
  assert.deepEqual([l.text, l.shape], ['- building', 'spinner']);
}

// 2. The payload lexer accepts a structured literal's lines (JSON, util.inspect, a Python repr) and rejects prose.
for (const ok of ['{', '}', '"k": "v",', 'status: 429,', "headers: { 'retry-after': '45' },", '[1, 2, 3]', "{'error': {'code': 429, 'retryable': True}}", 'Map(2) {', 'error: [Object],', '... 3 more items', 'at: 2026-12-03T07:00:00.000Z,']) assert.ok(lexPayload(ok).ok, `accepts ${ok}`);
for (const no of [WORK, `Status: ${WORK}`, 'Please check your plan', '- item']) assert.ok(!lexPayload(no).ok, `rejects ${no}`);
assert.deepEqual([lexPayload('{').delta, lexPayload('}').delta, lexPayload('"a": { "b": [').delta, lexPayload('{"a": 1}').delta], [1, -1, 2, 0]);

// 3. Events: a header opens one; its body is taken by structure; it ends for good at the first line that is not.
const one = (lines) => { const e = view(lines).events; return [e.length, e[0]?.body.length, e[0]?.end]; };
assert.deepEqual(one([E429]), [1, 0, 'closed']);
assert.deepEqual(one([E429, 'Retry-After: 45', 'request_id: abc']), [1, 2, 'closed'], 'fields contiguous with the header');
assert.deepEqual(one([QUOTA, 'Please check your plan and billing details.', 'Visit https://example.com/billing for help.']), [1, 2, 'closed'], "the provider's own prose, contiguous");
assert.deepEqual(one([E429, '{', '"retryable": true', '}']), [1, 3, 'payload-closed']);
assert.deepEqual(one([E429, '{', '', '"retryable": true', '', '}']), [1, 3, 'payload-closed'], 'blank lines inside a payload stay inside');
assert.deepEqual(one([E429, '{', '"retryable": true']), [1, 2, 'open-at-end']);
assert.deepEqual(one([E429, '{', '"retryable": true', WORK]), [1, 2, 'truncated-payload'], 'open depth never holds a line the lexer rejects');
assert.deepEqual(one([E429, WORK]), [1, 0, 'boundary']);
assert.deepEqual(one([E429, '', WORK]), [1, 0, 'boundary'], 'a blank line ends it');
{
  // …except as a paragraph break inside the provider's own prose (operator decision, 3 Dec): advice after a blank line
  // is still the error's; anything else after it is not, and after a closed payload a blank line always ends it.
  const para = view([QUOTA, '', 'Please check your plan and billing details.', '', 'Visit https://example.com/billing for help.']);
  assert.deepEqual([para.events[0].body.length, para.work.length], [2, 0]);
  const then = view([QUOTA, '', 'Please check your plan and billing details.', '', WORK, 'Contact support if this continues.']);
  assert.deepEqual([then.events[0].body.length, then.events[0].end, then.work.length], [1, 'boundary', 2]);
  const field = view([E429, '', 'Retry-After: 45']);
  assert.deepEqual([field.events[0].body.length, field.orphans.length, field.work.length], [0, 1, 0], 'only prose crosses the blank line: a field after it is an orphan, never work');
  const closed = view([E429, '{', '"retryable": true', '}', '', 'Please check your plan and billing details.']);
  assert.deepEqual([closed.events[0].end, closed.work.length], ['payload-closed', 1]);
}
assert.deepEqual(one([E429, 'PS C:\\lab\\jbuz>']), [1, 0, 'boundary'], 'a prompt ends it: the process went back to its shell');
assert.deepEqual(one(['Error: Agent error: Reached free model rate limit.: {', '  "cognition.ai/errorKind": "unavailable",', '  "cognition.ai/retryable": true', '}']), [1, 3, 'payload-closed'], 'the real Devin shape: an indented JSON body');
assert.deepEqual(one(['Error: request failed: {', '  "type": "rate_limit_error",', '  "status": 429', '}']), [1, 3, 'payload-closed'], 'a body line with an error\'s marks is still body');
assert.deepEqual(one(['RateLimitError: 429 Too Many Requests', '    at fetchModel (client.js:10:5)', '    at async run (agent.js:4:2) {', '  status: 429,', "  headers: { 'retry-after': '45' }", '}']), [1, 5, 'payload-closed'], 'Node: the stack, then the inspected object');
{
  // Python's order: Traceback, frames, then the summary line of the same event.
  const v = view(['Traceback (most recent call last):', '  File "agent.py", line 12, in <module>', '    run()', 'openai.RateLimitError: Error code: 429', WORK]);
  assert.deepEqual([v.events.length, v.events[0].body.length, v.events[0].summary?.text, v.work.length], [1, 3, 'openai.RateLimitError: Error code: 429', 1]);
}
{
  // A new header is a new event; a closed payload ends the report (only indented lines and frames may follow).
  const two = view([E429, 'Error: 503 Service Unavailable']);
  assert.deepEqual([two.events.length, two.events[0].end, two.events[1].end], [2, 'boundary', 'closed']);
  const closed = view([E429, '{', '"retryable": true', '}', 'Please review the generated report while I continue']);
  assert.deepEqual([closed.events[0].end, closed.events[0].body.length, closed.work.length], ['payload-closed', 3, 1], 'advice words do not reach past a closed payload');
  // A complete JSON object on the error's own line is a closed payload too: the next JSON line is a record (work).
  const lines = view(['{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}', '{"type":"assistant","text":"Please review the report"}']);
  assert.deepEqual([lines.events.length, lines.events[0].end, lines.work.length], [1, 'payload-closed', 1]);
}
{
  // No later line can rejoin an ended event: advice wording after real work is work.
  const v = view([QUOTA, WORK, 'Please check your plan and billing details.']);
  assert.deepEqual([v.events[0].body.length, v.work.length], [0, 2]);
  // Noise inside an event neither ends nor extends it.
  const n = view([E429, 'heartbeat: lane still alive', 'Retry-After: 45']);
  assert.deepEqual([n.events[0].body.map((l) => l.text), n.noise.length, n.work.length], [['Retry-After: 45'], 1, 0]);
  // Advice wording counts only while it names no file: a line that does is work.
  const f = view([QUOTA, 'Updated documentation in docs/provider-errors.md and continued']);
  assert.deepEqual([f.events[0].body.length, f.work.length], [0, 1]);
}
{
  // Stamps: a line stamped at another moment starts a new record; lines of the same burst may still continue the event.
  const s0 = `[${iso(T0)}]`, s10 = `[${iso(T0 + 10 * S)}]`;
  const v = view([`${s0} ${E429}`, `${s0} Retry-After: 45`, `${s10} Retry-After: 45`, `${s10} ${WORK}`]);
  assert.deepEqual([v.events[0].body.length, v.events[0].end, v.orphans.length, v.work.length, v.work[0].stamp], [1, 'boundary', 1, 1, T0 + 10 * S]);
}

// 4. Orphans: body-shaped lines with no open event above them. Never work.
{
  const o1 = view(['Retry-After: 45']);
  assert.deepEqual([o1.events.length, o1.work.length, o1.orphans.length], [0, 0, 1]);
  const o2 = view(['{', '"errorKind": "rate_limit",', '"retryable": true', '}']);
  assert.deepEqual([o2.work.length, o2.orphans.length, o2.orphans[0].lines.length], [0, 1, 4]);
  // Indented lines under a work line are that record's own; the same lines with nothing above them are an orphan.
  const under = view(['Summary of the run:', '  - wrote src/app.js', '  - ran the tests']);
  assert.deepEqual([under.work.length, under.work[0].lines.length, under.orphans.length], [1, 3, 0]);
  // A window that begins inside a report: its first partial line is dropped, the headless body is an orphan marked cut.
  const cut = view('artial tail of a line\n    at a (x.js:1:1)\n    at b (y.js:2:2)\nwrote output\n', { partialStart: true });
  assert.deepEqual([cut.orphans.length, cut.orphans[0].cut, cut.orphans[0].lines.length, cut.work.length], [1, true, 2, 1]);
  assert.equal(startsInsideReport('ine\n    at a (x.js:1:1)\n', { vocab }), true);
  assert.equal(startsInsideReport('ine\n"retryable": true\n}\n', { vocab }), true);
  assert.equal(startsInsideReport('ine\nwrote output\n', { vocab }), false);
  assert.equal(startsInsideReport(`ine\n[${iso(T0)}] HEARTBEAT OK: http=200\n`, { vocab }), false, 'a stamp starts a record');
}

// 5. Across pipes (§3.6): an orphan is attributed to an error event on the other pipe only when exactly one fits.
{
  const rv = (stdout, stderr) => runView({ stdout: { raw: text(stdout) }, stderr: { raw: text(stderr) } }, { vocab });
  const joined = (v) => v.channels.stderr.events.map((e) => e.joined.map((l) => l.text));
  assert.deepEqual(joined(rv(['Retry-After: 45'], [E429])), [['Retry-After: 45']], 'one candidate: joined');
  assert.deepEqual(joined(rv(['Retry-After: 45'], [E429, '', 'Error: 503 Service Unavailable'])), [[], []], 'two candidates: nothing is attributed');
  assert.deepEqual(joined(rv(['Retry-After: 45', WORK], [E429])), [[]], 'work came after the orphan on its own pipe: its place is not known');
  assert.deepEqual(joined(rv(['Retry-After: 45'], [E429, WORK])), [[]], 'work came after the event on its pipe');
  assert.deepEqual(joined(rv(['Retry-After: 45', 'PS C:\\lab\\jbuz>'], [E429, 'heartbeat: lane still alive'])), [['Retry-After: 45']], 'noise after either does not matter');
  assert.deepEqual(joined(rv([`[${iso(T0 + S)}] Retry-After: 45`], [`[${iso(T0)}] ${E429}`])), [['Retry-After: 45']], 'both stamped, within the clock tolerance');
  assert.deepEqual(joined(rv([`[${iso(T0 + 10 * S)}] Retry-After: 45`], [`[${iso(T0)}] ${E429}`])), [[]], 'both stamped, 10 s apart: another moment');
  // The provider's prose is not attributed across pipes (there is no contiguity between two files): it reads as work.
  const prose = rv(['Please check your plan and billing details.'], [QUOTA]);
  assert.deepEqual([joined(prose), prose.channels.stdout.work.length], [[[]], 1]);
}

// 6. One judgement (runCondition): what supersedes an event, and when it was observed.
{
  const run = (o) => runCondition({ now: T0 + 10 * S, ...o });
  const pipe = (lines, mtimeMs) => ({ raw: text(lines), mtimeMs });
  // The other pipe's file time orders its LAST record after the event only when that record is work.
  assert.equal(run({ stderr: pipe([QUOTA], T0), stdout: pipe([WORK], T0 + 3 * S) }).status, 'superseded');
  assert.equal(run({ stderr: pipe([QUOTA], T0), stdout: pipe([WORK, 'heartbeat: lane still alive'], T0 + 3 * S) }).status, 'current-reset-unmeasured', 'the last record is noise');
  assert.equal(run({ stderr: pipe([QUOTA], T0), stdout: pipe(['PS C:\\lab\\jbuz>'], T0 + 3 * S) }).status, 'current-reset-unmeasured');
  assert.equal(run({ stderr: pipe([QUOTA], T0), stdout: pipe([WORK], T0 + S) }).status, 'current-reset-unmeasured', 'within the clock tolerance is not newer');
  // An orphan on the other pipe is joined: its reset is anchored at the event header's time, not at its own flush.
  const split = run({ stderr: pipe([E429], T0), stdout: pipe(['Retry-After: 45'], T0 + 4 * S) });
  assert.deepEqual([split.status, split.condition.resetAt, split.condition.resetBasis, split.condition.joined, split.condition.observedAt], ['current', T0 + 45 * S, 'relative', 'stdout', T0]);
  // Both stamped: the records' own stamps order them, never the files' times.
  assert.equal(run({ stderr: pipe([`${iso(T0)} ${E429}`], T0), stdout: pipe([`${iso(T0 + 5 * S)} ${WORK}`], T0) }).status, 'superseded');
  assert.equal(run({ stderr: pipe([`${iso(T0)} ${E429}`], T0), stdout: pipe([`${iso(T0 - 5 * S)} ${WORK}`], T0 + 9 * S) }).status, 'current-reset-unmeasured');
  // A vendor-log reading later than the event supersedes it (unchanged).
  assert.equal(run({ stderr: pipe([QUOTA], T0), channels: [{ channel: 'vendor-log', at: T0 + 5 * S }] }).status, 'superseded');
  // When an event was written: its own stamp; else the file's time, only if nothing at all came after it; else not measured.
  assert.deepEqual([run({ stdout: pipe([QUOTA], T0) }).condition.observedAt, run({ stdout: pipe([QUOTA], T0) }).condition.observedBasis], [T0, 'last-write']);
  assert.deepEqual([run({ stdout: pipe([QUOTA, 'heartbeat: lane still alive'], T0) }).condition.observedAt, run({ stdout: pipe([QUOTA, 'heartbeat: lane still alive'], T0) }).condition.observedBasis], [null, null], 'noise after it: the file\'s time is the noise\'s');
  assert.equal(run({ stdout: pipe([`${iso(T0 - MIN)} ${QUOTA}`, 'heartbeat: lane still alive'], T0) }).condition.observedAt, T0 - MIN);
  // The pick: a current condition before one that is not, then the newest; no event with a class: no condition.
  const both = run({ stderr: pipe([`${iso(T0 - MIN)} ${QUOTA}`], T0), stdout: pipe([`${iso(T0 - 30 * S)} ${E429}, try again in 5 seconds`], T0) });
  assert.deepEqual([both.condition.class, both.status, both.judged.length], ['hard_quota', 'current-reset-unmeasured', 2]);
  assert.deepEqual([run({ stdout: pipe([WORK], T0) }).condition, run({ stdout: pipe(['TypeError: x is not a function'], T0) }).condition, run({}).condition], [null, null, null]);
  // An event's class: its structured kind first, else the first line with an error's marks whose wording says one.
  assert.equal(run({ stdout: pipe(['Error: request failed: {', '  "error_type": "insufficient_quota"', '}'], T0) }).condition.class, 'hard_quota');
  assert.equal(run({ stdout: pipe(['Error: request failed: {', '  status: 429', '}'], T0) }).condition.class, 'burst_rate_limit');
}

console.log('logevents tests: passed');

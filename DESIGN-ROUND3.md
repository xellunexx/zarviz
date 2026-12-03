# Round 3 design: provider-error events instead of flat line slices

Status: **design for review. No implementation code has been written for this round.** Base: `d06b027` on
`claude/jarvis-orchestration-repair-7949ba`. Verdict being answered: `C:\lab\jbuz\round3-verdict.md` (NO-GO, five
measured breaks with one shared root).

In one paragraph: today the monitor decides whether a lane is quota-limited, throttled or working again by looking at
the last six (or fourteen) trimmed lines of each pipe separately, and by asking one word-test per line ("is this line
part of an error?", "is this time a reset?"). The truth does not live in lines. It lives in **events**: a provider's
error report is one thing, printed on several lines, sometimes on both pipes, at one moment, and the lane's later work
is a different thing written after it. This design rebuilds that: it reads the whole retained tail with its structure
intact (blank lines, indentation, brackets, stamps), groups lines into error events, noise and work by **shape**, orders
them with explicit rules for one pipe and across pipes, and only then judges the condition. Reset times come only from
clauses that say something will become available, never from clauses that narrate what happened.

---

## 1. What was measured for this design

All runs on Jarvis's own runtime, `C:\Users\ochak\AppData\Local\Jarvis\jarvis-node.exe` **v24.22.2**, against the
`d06b027` worktree, read-only.

**1.1 The five breaks reproduce.** I copied the reviewer's five probe scripts (`probe-adversarial-round3*.mjs`,
`probe-longblock-retry.mjs`) unchanged into the scratchpad and reran them. Four outputs are byte-identical to the
reviewer's. The fifth differs only in two `observedAt` values, from cases that don't pin the file time, so they take
the moment the file was written. Every verdict field is identical. Key rows:

| break | input (shortened) | today's verdict |
|---|---|---|
| 1 | quota header + 7 advice lines, no work | `running`, no condition at all |
| 1 | quota header + 13 advice lines, no work | `running`, no condition at all |
| 1 | `Error: 429` + 6-line JSON, no work | `running`, no condition, evidence `}` |
| 2 | stderr `Error: 429`, stdout `Retry-After: 45` written 3 s later | `running`, burst `superseded` |
| 2 | stderr `Error: 429`, stdout JSON written 4 min later | `running`, burst `superseded` |
| 2 | same, stdout written the same second | `throttled`, but `resetBasis: null` (the 45 s is never joined) |
| 3 | quota, then `PS C:\lab\jbuz>` | `running`, quota `superseded` |
| 3 | quota, then `heartbeat: lane still alive` | `running`, quota `superseded` |
| 4 | `…The retry attempt at 06:30 UTC failed…` | `running`, quota `reset-passed`, reset 06:30 `absolute-utc` |
| 4 | `…We retried until 06:30 UTC and then gave up.` | same |
| 4 | `…Reset check at 06:30 UTC found quota still exhausted.` | same |
| 5 | complete JSON block, then stamped `Status: wrote output file…` | `laterWork 0`, current |
| 5 | same with `Updated documentation…` / `Please review the generated report…` | `laterWork 0`, current |
| 5 | partial JSON block, then stamped `wrote output file…` | `laterWork 0`, current |

**1.2 What real run logs look like.** I surveyed every non-empty `stdout.log`/`stderr.log` tail on this machine
(`~\Jarvis\Data\agentops\runs` and `~\agentops\runs`, last 32 KiB each, the same budget the monitor reads):

- **126 non-empty tails** from 124 runs (apex 103, devin 8, agy 8, agentops 4, claude 1). 103 tails carry line
  stamps; 1,666 of 2,290 lines are stamped. No ANSI codes, no carriage-return frames, no shell-prompt lines anywhere.
- 205 blank lines in 9 tails; 64 indented lines in 11 tails.
- **The only real provider error on disk** is Devin's (5 lanes, 3 Dec). It is an error line ending in `: {`, then a
  JSON body **indented by two spaces**, then `}`. The current reader trims that indentation away before classifying
  (`meaningfulLines`, `agentmonitor.mjs:72-81`).
- The long-running apex lanes print a stamped `HEARTBEAT OK: http=200 pid=… uptime=…s port=…` line **every 30 s** and a
  stamped `Shorts tick: {…}` line every ~90 s, for hours. **11 of the 103 apex stdout tails end in heartbeat lines**,
  and 10 of them are nothing but periodic lines in their last 14. The other 92 end in a `COMPLETED: …` work line. So
  liveness noise is real output here, not a hypothetical.
- Checking the periodic-liveness rule of §4 on those 103 tails: the last line is periodic (its template, with numbers
  normalized, appears ≥ 3 times in the last 14 lines) in **exactly the 11 heartbeat tails and in none of the 92 that
  end in a `COMPLETED: …` line**.
- In the 97 tails that mix stamped and unstamped lines, the **only** unstamped line that follows a stamped one is the
  file's trailing blank line (97 of 97). In real data, a stamp starts a record and nothing unstamped continues it.

**1.3 What today's classifier says about all 126 real tails** (baseline for the replay in §11): a condition is found in
exactly **5 tails**, the five Devin burst-limit lanes, on both the live and end paths. All are
`burst_rate_limit`, `current`, reset basis `relative`. The other 121 tails have no condition. Saved at
`C:\Users\ochak\AppData\Local\Temp\claude\s\646491260274\scratchpad\r3\realbaseline-d06b027.json`.

**1.4 Binding controls from earlier rounds** (the new design must keep every one):
- Round 1 (`jarvis-orchestration-repair-review.md` §1): an error followed by **two unstamped normal work lines** in the
  same stdout file must read `superseded`. This control matters for §5: a purely structural rule would break it.
- Round 1: a line's own stamp is never a reset time; a lone quota is never `reset-passed` by its own stamp.
- Round 2 (`rereview-verdict.md`): `Retry-After: 45` on the next line, a brace on its own line, and the provider's own
  billing advice are part of the error, not recovery; `happened at`/`error at` clock times are never resets.
- Round 3 controls named by the reviewer: a short multi-line quota still surfaces as quota; real stamped work after a
  complete block still supersedes; stderr quota + newer real stdout work still supersedes; punctuation-only noise
  does not supersede; `resets at 15:00 UTC`, `rate limited until 07:50 UTC`, `retry after 13:42 UTC` still parse.
- All of round 1–2's other tests (`providercondition.test.mjs`, `agentmonitor.test.mjs`, the v9rpb fixtures, the
  first reviewer's probe, the replay of the 3 Dec lanes).

---

## 2. The illness, traced

One root: **the unit of truth is a line in a fixed, per-channel slice, and every decision is a word test on one
line.** The five breaks are where that root surfaces:

| break | where the line-slice model leaks | code |
|---|---|---|
| 1 | Structure is destroyed before classification: blank lines dropped, indentation trimmed, only the last 14 lines kept. Then the live path keeps only the last **6**, so a header 7+ lines up is gone and its body has no class. | `agentmonitor.mjs:72-81, 306-307, 553-554` |
| 2 | Each pipe is classified alone. The other pipe's **file time** counts as progress whatever it contains, so a continuation flushed later on the other pipe looks like recovery. Nothing joins a reset field on one pipe to the header on the other. | `agentmonitor.mjs:555-558` |
| 3 | "Work" is defined as "not part of an error report" (`isWorkLine = !ofErrorReport`). There is no third class, so a prompt or a heartbeat is work. | `providercondition.mjs:127-129` |
| 4 | The clock gate looks only left of the time, and treats `until` as reset intent whatever its subject. "attempt at 06:30 UTC **failed**", "**we retried** until 06:30" pass. | `providercondition.mjs:143-156` |
| 5 | The words that mark an error's continuation (`please`, `documentation`, `status:`) are applied to **every line after the block too** (`work = after.filter(isWorkLine)`), and an unclosed bracket's depth is never checked for plausibility, so later real work is swallowed. | `providercondition.mjs:119-129, 261-280` |

Round 2 fixed a symptom of the same root in each direction: making the error report wider (by words) swallowed work,
and making it narrower let it vanish. Words cannot decide where a report ends. Structure and time can, with words left
for one bounded tie-break (§3.3, U5).

---

## 3. The model: from bytes to events

```
raw tail bytes, per channel (stdout, stderr; 32 KiB each, read back further if a report is cut — §3.4)
  └─ physical lines: keep blank lines and indentation; strip ANSI; keep only the last frame of a CR-rewritten line
       └─ each line gets one SHAPE (§3.2)
            └─ per channel, in append order: EVENTS (header + body units), WORK records, NOISE, ORPHANS (§3.3)
                 └─ run view: both channels + vendor-log readings, ordered by the rules in §3.5; orphans attributed (§3.6)
                      └─ condition + status, from ONE function used by the live path AND the end path (§3.7)
```

### 3.1 Data shapes (pure values, no I/O)

- `Line { channel, index, text, indent, stamp: ms|null, shape }`, where `index` is append order within the channel.
- `Event { channel, header: Line, body: Line[], end: 'closed'|'payload-closed'|'boundary'|'truncated-payload'|'open-at-end'|'cut',
  stamp, observedAt, observedBasis, joined: Line[] (from the other channel), class, kind, retryable, reset }`.
- `Record { channel, lines, stamp, kind: 'work'|'noise'|'orphan' }`.
- `RunView { events, work, noise, orphans, channels: { stdout, stderr, …vendor } }`.

### 3.2 Line shapes, decided by form, in this order

| shape | test (form, not instance) |
|---|---|
| `blank` | empty after trimming |
| `control` | nothing left after removing ANSI/control sequences; or a rule/box/punctuation-only line (today's `NOISE_LINE_RE`, kept) |
| `header` | carries an error's own marks: today's `looksLikeError` (prefix `Error:`/`fatal`/`exception`/`traceback`/…, an exception name, an HTTP 4xx/5xx), and is not a test-pass line. Unchanged vocabulary. |
| `frame` | exception structure: `at fn (file:l:c)`, `at file:l:c`, `File "…", line n`, `Caused by:`, `… N more`, "During handling of the above exception" |
| `field` | `Name: value`, `name=value` or `"name": value`, where the name is one token and the **value is token-like**: a number (with unit), a single token, a quoted string, a URL, a date/time, `true/false/null`, or an HTTP status with its reason phrase. `Retry-After: 45` is a field; `Status: wrote output file and continued tests` is **not** (unquoted multi-word prose value). |
| `prompt` | the whole line is a bare shell or REPL prompt: an optional `PS `, a path or `user@host:path`, and a prompt terminator (`>`, `$`, `#`, `%`, `❯`, `>>>`), with nothing after it |
| `liveness` | (a) **periodic**: the line's template recurs at least 3 times in this channel's window. The template is the line with stamps, numbers, durations, hex ids and UUIDs normalized away, the same normalization `evidenceFingerprint` already uses. Or (b) **liveness wording**: a short line (≤ 8 words) whose content is a liveness statement (heartbeat, keep-alive, ping/pong, alive, healthy, still running/working, idle, tick) plus only status tokens and `key=value` metrics, with no work-shaped token (a path, a file name with an extension, a URL, a call) |
| `spinner` | a frame led by a spinner or progress glyph (braille block, `◐◓◑◒`, a lone `| / - \` before text), or a bare progress bar or percentage |
| `prose` | everything else |

`stamp` is a separate flag (today's `lineStamp`, unchanged). A stamped line's shape is decided on the text after its
stamp. `indent` is the leading whitespace width, compared only relative to the event's header.

### 3.3 Event reconstruction (one channel, append order)

A `header` line opens an event. The event then takes the following lines as its **body** while each one is one of these
units:

- **U1, indented:** indented deeper than the header (the real Devin JSON body).
- **U2, payload:** once a bracket `{ [ (` opens anywhere in the event and is not yet closed, lines belong while a
  **payload lexer** accepts them as a structured literal. That covers JSON, Node's `util.inspect` (`{ status: 429,
  headers: {…} }`) and Python reprs (`{'error': {…}}`): strings, numbers, `true/false/null/None/undefined`, keys
  followed by `:`, punctuation and nested openers. Blank lines inside are allowed (today's measured-correct behaviour).
  The payload ends when it balances, at the first line the lexer rejects (`truncated-payload`; that line is then
  judged on its own), at a stamped line, or at the window's end (`open-at-end`).
  **Open depth never swallows a line the lexer rejects.**
- **U3, exception structure:** `frame` lines. In Python's order (`Traceback`, indented frames, then the summary line),
  the first unindented `header` after the frames is the summary of the same event.
- **U4, fields:** `field` lines contiguous with the header or with other U4/U5 lines, before any payload has closed.
- **U5, provider prose:** an unindented, unstamped `prose` line directly after the header or after another U4/U5 line,
  whose wording is the provider's own speech about the condition: a condition class (`proseClass`), a retry or wait
  notice (today's `WAIT_RE`), or advice addressed to the user (today's `ADVICE_RE`). **This is the only place where
  wording decides extent** (§12 decision A says why it cannot be removed).
- **Noise inside an event is transparent:** `control`, `liveness` and `spinner` lines neither end nor extend it.
- **Same-burst stamps:** a stamped line starts a new record, unless it carries the same stamp as the event's last line
  (within `SUPERSEDE_SLACK_MS`). A logger that stamps every line of one multi-line report writes them all in the same
  instant, so such a line may still continue the event through U4/U5. Different stamps mean a different moment, which
  means a new record.

The event **ends**, for good, at the first line that is none of the above. Specifically:
- a `blank` outside a payload;
- a `prompt` (the process returned to its shell; the prompt itself is noise);
- a new `header` (a new event);
- a line with a later stamp;
- a payload closing (the report is complete: after it only U1 and U3 may follow, as in Node's `util.inspect`, where
  the stack comes before the object);
- or any line that fails U1–U5.

**No later line can rejoin an ended event.** This is the mechanism that kills break 5. Advice words no longer reach
past the event's end. They act only inside a run of lines that is contiguous with the header and still open by
structure.

An event's **class** comes from its structured kind first (today's `KIND_RE`/`TYPE_RE` over header + body + joined
lines). Failing that, it comes from the class of the first error-marked line in the event that has one: the header,
then a Python summary line. Its `retryable` flag and reset fields come from the whole event (header, body and joined
lines). There is no line cap: the extent is structural (today's 12- and 40-line caps go away for the log channel).

### 3.4 A report cut by the read window

The monitor reads the last 32 KiB of each pipe (`MAX_TAIL_BYTES`, unchanged). Today it then keeps 14 lines and
classifies 6. In the new design, classification works on the whole 32 KiB with structure intact (break 1's 8-, 14-
and 7-line reports are a few hundred bytes).

The window can still begin inside a report. When it does not start at byte 0, its first partial line is dropped. If
the first whole line is body-shaped (`frame`, `field`, indented, or a line the payload lexer accepts as a continuation,
like `"key": value,` or a lone `}`), the reader reads the previous 32 KiB too. It keeps reading back until it finds the
header or a line that is not body-shaped, or until it reaches `EVENT_BACKREAD_MAX_BYTES` (proposed 256 KiB; §12 C). At
that cap, the body is an **orphan** with `end: 'cut'`: neither error nor work, and said so. The cap limits disk
reading; it no longer decides correctness. A report cut by the window is never silently dropped and never counted as
work.

### 3.5 Ordering and timing semantics (explicit)

| question | answer and its basis | not used |
|---|---|---|
| Order within one pipe | **append order** (byte position). Exact. | clocks |
| When an event was written (`observedAt`) | its header's own stamp (`line-stamp`). Else the pipe's file time, but only if **nothing at all** (not even noise) was written after the event (`last-write`). Else `null`: not measured. Unchanged from round 1, except that the end is now the event's structural end, not "the first line that isn't an error word". | the time of the look |
| Order across pipes, both stamped | the records' own stamps, compared with `SUPERSEDE_SLACK_MS` | file times |
| Order across pipes, not stamped | the other pipe's file time tells when its **last** record was written. It orders that record after the event only if that last record is **work** (not noise, not an orphan) and its file time is later than the event's `observedAt` + slack. | the other pipe's file time when its last record is noise or an orphan; any earlier record of that pipe |
| Vendor-log readings (evidence hub) | unchanged: the reading's `at` (the vendor log advanced) | — |
| Reset anchor | the **event header's** `observedAt`, also for fields joined from the other pipe (§3.6) | the time the continuation was flushed |

A rule that falls out of this: the classifier never compares a line's content with a clock it did not come with.
Stdout is block-buffered when redirected to a file, so its file time can trail its content by seconds, or until the
process exits. That is why a non-work last record on the other pipe says nothing about order (§10, residual 2).

### 3.6 Across pipes: orphans and attribution

An **orphan** is a run of body-shaped lines (U1–U4 shapes, or payload continuations) on a pipe that has no open event
above it on that pipe. Example: stdout's `Retry-After: 45` while the `Error: 429` is on stderr.

- An orphan is **never work**, on any pipe. This alone kills break 2's false recovery, whatever the time gap.
- An orphan is **attributed** to an error event on another pipe only when exactly one candidate fits:
  - both are stamped and within slack of each other;
  - or neither is stamped, the candidate is the newest event on its pipe and is followed there only by noise, and the
    orphan is followed on its own pipe only by noise or other orphans.
  - With one candidate, the orphan's lines are `joined` into that event for kind, `retryable` and reset extraction,
    with the reset anchored at the event's `observedAt`. So break 2's same-second case gets
    `resetBasis: 'relative'`, reset = header time + 45 s.
  - With zero or several candidates, nothing is attributed. The orphan stays "continuation of an error not found in
    this tail", following the evidence hub's rule: when two candidates fit, nothing is attributed.
- U5 prose is **not** attributed across pipes, because contiguity does not exist between two files (§10, residual 3).

### 3.7 One judgement for live and ended runs

Today the live path (`slice(-6)`, cross-pipe file time) and the end path (`endCondition`, 14 lines, `laterWork`
filter) are two different readings of the same files. In the new design both call one function:

`runCondition({ stdout: { raw, mtimeMs }, stderr: { raw, mtimeMs }, channels, now }) → { condition, status, view }`

It builds the run view, takes the newest event per pipe, and judges each event (§5). It picks as today: current
before not current, then newest. It returns the same `condition` object both paths already project into the card,
the lane and `lane_status`. One reading, one truth: there is no second classifier.

---

## 4. The noise class

Noise is **neither error nor work.** It never extends or ends an event, it never supersedes one, and it never makes an
event's file time stale (§3.5). The classes, all of them shapes or classes of wording, never literals:

| class | shape | why it is not work |
|---|---|---|
| terminal control | empty after removing ANSI or control codes; earlier CR frames (only the final frame of a rewritten line is kept); rule, box and punctuation-only lines | it carries no content |
| prompt echo | a bare shell or REPL prompt, nothing after it | the process returned to its shell. That is evidence it stopped, not that it resumed. |
| periodic liveness | the line's template (numbers, stamps, ids normalized) recurs ≥ 3 times in the window | measured: apex's `HEARTBEAT OK …` every 30 s and `Shorts tick: {…}` every ~90 s, for hours. It flags exactly the 11 heartbeat tails and none of 92 `COMPLETED: …` tails (§1.2). Repetition is not progress. |
| liveness wording | short line, a liveness statement plus status tokens or metrics only, no work-shaped token | the project's own principle: "a heartbeat alone is not progress" (`agents.test.mjs:379`) |
| spinner / progress frame | glyph-led frame, bare progress bar or percentage | it is a frame of activity, not a result |

The order of tests protects errors. `header` is decided **before** noise, so a CLI that keeps printing the same error
while it retries is a series of events, not periodic noise. A command echo after a prompt (`PS C:\x> npm test`) is not
a bare prompt, so it stays `prose`.

---

## 5. Recovery detection: what supersedes an event

An event is **superseded** only by a **work record ordered after the event's end**:

1. **Same pipe:** a work record after the event's structural end, by append order (round 1's rule, kept). Work here
   means a record that is not noise, not an orphan, not a header and not in any event's body. Its stamps feed
   `laterWorkAt`.
2. **Other pipe:** a work record ordered after the event by stamps, or by the file-time rule in §3.5.
3. **Vendor log:** a reading whose `at` is later than the event's `observedAt` + slack. This is unchanged (§9, §10
   residual 4).

What makes a line independent work is **structure and order**, not its vocabulary:
- it comes after the event's end, which is decided by a blank line, a payload closing, a later stamp, a prompt, a new
  header, or the first line that fails U1–U5;
- it is not noise;
- it is not body-shaped without a header (an orphan).

After the end, **every** non-noise record counts, whatever words it uses: `Status: wrote output file…`, `Updated
documentation…`, `Please review the generated report…`. Lines that are JSON objects (stream-json agents that keep
emitting events after an error object) are work too. The error object balanced on its own line, so the event ended
there.

---

## 6. Reset extraction: what may and may not create a reset time

**May create a reset**, in this order (the first that applies wins; a relative time beats a stated clock, as today):
1. A `Retry-After` / `X-RateLimit-Reset*` **header** passed in by the caller (unchanged).
2. A **structured field** in the event (header, body or joined lines) whose key names a reset or retry (`retry_after`,
   `retry-after`, `retryAfter`, `reset_at`, `resets_at`, `x-ratelimit-reset-*`). Its value can be seconds, epoch
   seconds or ms (told apart by magnitude), an ISO time or an HTTP date. This covers the reviewer's JSON
   `"retry-after": 45`, which is not parsed today.
3. A **relative duration** in an availability clause, including compact compound forms (`21h32m`, `1m30s`; the
   reviewer's Gemini case is not parsed today).
4. An **absolute time** (UTC clock, ISO, local clock with am/pm) in an availability clause that passes all three gates
   below.

**The clause gates**, applied to the clause the time stands in. A clause is split at `. ; ! ?`, newlines, and the
joins `, and`, `and then` and `but`.

- **(a) Predicate, both directions.** The time is a reset only if the predicate governing it is an **availability**
  predicate: present or future (`resets`, `will reset`, `lifts`, `renews`, `refreshes`, `is/becomes available`), modal
  (`can/may retry/try again/resume`), or imperative (`retry`, `try again`, `wait`). Narration rejects the time on
  **either side** of it:
  - a finite past-tense verb (`failed`, `found`, `retried`, `happened`, `occurred`, `was/were`, `gave up`, any `-ed`
    finite verb with a subject);
  - perfect aspect (`has been`, `had`);
  - a head noun of an action or event right before the time's preposition (`attempt at`, `check at`, `request at`,
    `error at`, `failure at`, `run at`).
- **(b) Subject of `until`.** `until <time>` is a reset only when what is constrained is the **condition's state**: a
  state predicate in the present (`rate limited until`, `you are limited until`, `unavailable until`, `blocked until`,
  `paused until`). An **action** by an agent (`we retried until`, `it waited until`) is narration. So is a past state
  (`requests were throttled until`).
- **(c) Time sanity.** When the event's `observedAt` is known, a stated absolute reset earlier than
  `observedAt − CLOCK_SKEW_MS` is narration. A provider never says "you can retry" at a time that has already passed
  when it says it. `CLOCK_SKEW_MS` is proposed at 60 s, because clock statements like "at 07:37 UTC" are truncated to
  the minute (§12 D). This gate kills all three of break 4's end-to-end cases on its own: 06:30 is before the 07:00
  line. Gates (a) and (b) kill them on wording alone, and also kill the reviewer's future-time variants ("attempt at
  15:00 UTC failed" read at 07:00).

**Never a reset:** a line's own stamp (round 1); any time in a narration clause; a time attached to an action or event
noun; a time in the past relative to the line that states it; a time on a pipe that isn't attributed to the event.

Measured phrasings, before and after:

| phrase | today | design |
|---|---|---|
| `The retry attempt at 06:30 UTC failed; contact support.` | reset 06:30 | none (a: `attempt at`, `failed`; c: before the line) |
| `We retried until 06:30 UTC and then gave up.` | reset 06:30 | none (a: `retried`; b: action subject; c) |
| `Reset check at 06:30 UTC found quota still exhausted.` | reset 06:30 | none (a: `check at`, `found`; c) |
| `Error: quota exceeded at 15:00 UTC, retry then` | none | none (`exceeded at`: time of the event) |
| `It resets at 15:00 UTC.` | 15:00 | 15:00 |
| `Error: quota exceeded at 06:59 UTC. It resets at 15:00 UTC` | 15:00 | 15:00 (the second clause) |
| `Rate limited until 07:50 UTC.` | 07:50 | 07:50 |
| `retry after 13:42 UTC` | 13:42 | 13:42 |
| `Your limit will reset in 21 seconds (at 07:37 UTC)` (v9rpb) | +21 s, stated 07:37 | same |
| `Error: quota exceeded; try again at 5pm` | none | 17:00 local (imperative availability) |
| `Please retry in 21h32m.` | none | +21 h 32 m |
| `{ "retry-after": 45 }` after a 429 | none | +45 s (field) |
| `The failure happened at 07:37 UTC` / `Error at 07:37 UTC` | none | none |

`parseResetAt(text, { observedAt, headers, retryAfter })` keeps its signature, so `limits.mjs` (the chat's failover)
gets the same gates without a code change.

---

## 7. How each break is killed, and the permanent tests that prove it

Every test runs **both directions**: the case that broke, and the control that must not move. They go in
`test/providercondition.test.mjs` (direct), `test/logevents.test.mjs` (new: shapes, events, orphans) and
`test/agentmonitor.test.mjs` (end to end through `inspectExternalRun`, live and ended runs). The reviewer's five probe
scripts are rerun unchanged as an outside check.

### Break 1: long reports vanish
Killed by §3.3 and §3.4: the whole retained tail is read with structure, the extent is structural with no line cap,
and a report cut by the window triggers a back-read.

| test | expect |
|---|---|
| quota header + 7 advice lines, no work (reviewer's `long8`) | `quota`, `current-reset-unmeasured` |
| quota header + 13 advice lines (`long14`) | `quota` |
| `Error: 429` + 6-line JSON, no work (`json7`) | `throttled` |
| same + `wrote output file and continued tests` | `running`, `superseded` (control) |
| `Error: 429` + 45 detail fields + `Retry-After: 45` | reset +45 s (today `null`) |
| a 40 KiB stack and object dump with the header before the 32 KiB window | header found by back-read, condition current |
| body-only window with no header within the back-read cap | orphan `cut`: no condition, and **not work** |
| the real v9rpb `stderr.log` bytes (indented JSON) | unchanged: burst, vendor `retryable`, +21 s, stated 07:37 |
| short 3-line quota (reviewer's control) | `quota` (control) |

### Break 2: cross-pipe continuation read as recovery
Killed by §3.5 and §3.6: orphans are never work, the other pipe's file time counts only when its last record is work,
and a single candidate event gets the orphan's fields joined.

| test | expect |
|---|---|
| stderr `Error: 429`, stdout `Retry-After: 45`, +0 s / +1 s / +3 s / +4 min | `throttled`, `resetBasis: 'relative'`, reset = header time + 45 s, for all four |
| stderr `Error: 429`, stdout JSON with `"retryable": true`, +4 min | `throttled`, retryable from the vendor |
| stderr quota, stdout bare prompt, +3 s | `quota` |
| stderr quota, stdout `wrote output file and continued tests`, +3 s | `running`, `superseded` (reviewer's control) |
| stderr quota, stdout work **then** a heartbeat, unstamped | `quota` (the work's order is not measured; §10, residual 2) |
| both pipes stamped: stdout work stamped 10 s after the stderr error | `superseded` |
| two error events on stderr and an orphan field on stdout | orphan unattributed, not work |

### Break 3: noise counts as recovery
Killed by §4: a third class, decided by shape, that is neither error nor work.

| test | expect |
|---|---|
| quota, then `PS C:\lab\jbuz>` | `quota` |
| quota, then `heartbeat: lane still alive` | `quota` |
| stamped quota, then three stamped `HEARTBEAT OK: http=200 pid=… uptime=…s port=…` (apex shape, numbers varying) | `quota` |
| quota, then spinner frames / a progress bar / ANSI-only lines | `quota` |
| quota, then a punctuation rule | `quota` (control, today's behaviour) |
| quota, heartbeat, then `wrote output file and continued tests` | `superseded` (noise doesn't block real work) |
| quota, then `Waiting for tests in src/app.test.js` (liveness word and a path) | `superseded` (work-shaped token) |
| a retrying CLI printing the same `Error: 429 … retrying in 20s` five times | the newest event wins, not periodic noise |

### Break 4: event times become fake resets
Killed by §6: availability predicates only, narration rejected on either side of the time, `until` gated by its
subject, and a stated reset in the past is narration.

| test | expect |
|---|---|
| the three phrasings, end to end as stdout of a live run (reviewer's part 2) | `quota`, `current-reset-unmeasured`, `resetAt: null` |
| the same three with 15:00 UTC read at 07:00 (future narration) | no reset (gates a and b alone) |
| `happened at`, `error at`, `Error at <ISO>: … retry after a while` | no reset (round-2 controls) |
| `It resets at 15:00 UTC`, `Rate limited until 07:50 UTC`, `retry after 13:42 UTC`, `…at 06:59 UTC. It resets at 15:00 UTC` | parsed as today (controls) |
| `try again at 5pm`, `retry in 21h32m`, JSON `"retry-after": 45`, `"reset_at": "<ISO>"` | parsed (new positives) |
| v9rpb relative + stated; OpenAI `try again in 120ms`; Anthropic JSON `try again in 30 seconds`; OpenAI insufficient quota with no reset | as today (vendor-shaped controls) |
| `limits.test.mjs` | unchanged, passes |

### Break 5: real work swallowed as continuation
Killed by §3.3 and §5: the event's end is structural and final, words never reach past it, and payload depth only
holds lines that the payload lexer accepts.

| test | expect |
|---|---|
| complete JSON block, then stamped `Status: wrote output file…` / `Updated documentation in docs/…` / `Please review the generated report…` | `superseded`, `laterWork 1` |
| the same three lines **unstamped**, after the closed payload | `superseded` (a closed payload ends the event) |
| partial JSON block, then stamped `wrote output file…` | `superseded` (the stamp ends the payload, `truncated-payload`) |
| partial JSON block, then unstamped `wrote output file…` | `superseded` (the lexer rejects prose) |
| `Error: 429`, then unstamped `Status: wrote output file and continued tests` | `superseded` (not a field: prose value) |
| `Error: 429`, then `Retry-After: 45` / `status: 429` / `request_id: abc` | current (fields, round-2 controls) |
| quota header, then `Please check your plan and billing details.` (contiguous) | current (U5, round-2 control) |
| quota header, then unstamped `Please review the generated report while I continue`, then `wrote output file` | current through the first line, `superseded` from the second (the documented bound of U5) |
| round 1's control: error + two unstamped normal work lines | `superseded` |

---

## 8. Controls that must keep passing, unchanged

- Every existing assertion in `providercondition.test.mjs`, `agentmonitor.test.mjs`, `limits.test.mjs`,
  `lanes*.test.mjs`, `agents.test.mjs` and the rest of the sidecar suite.
- The round-2 re-review probe (`probe-rereview.mjs`): the 9 problem rows keep their round-2 values, and the controls
  don't drift.
- The first reviewer's probe, the round-1 probe, and the replay of the 3 Dec lanes (v9rpb, aqpk, aorj, Vercel lanes).
- Real data: the 126 real tails (§1.3). The same 5 Devin conditions, same class, status and reset basis. The other
  121 still have no condition. Any difference is a finding to explain before going on, not to accept.

---

## 9. What I will NOT change (blast radius)

- **The `reason` channel** (a runner's or provider's failure reason: internal agents, `lanes.mjs` end reasons): same
  extent rule, same classes. It gains only the new reset gates, through `parseResetAt`.
- **The condition vocabulary**: `CONDITION_CLASSES`, `proseClass`, `looksLikeError`, `classOfKind`, `KIND_RE`,
  `RETRYABLE_RE`. The class of an error is decided the same way; what changes is which lines form the error, what
  counts as later work, and which times are resets.
- **`limits.mjs`**: no code change. It inherits `parseResetAt`'s gates, and its tests must pass unchanged.
- **Stale detection** (`measuredStale`, `progressAt`, `staleIdleMs`): unchanged this round. Noise still counts as
  progress for staleness (§12 B).
- **The evidence hub and its Devin adapter**: unchanged. Vendor-log readings still supersede by time (§10,
  residual 4).
- **What the card shows**: `stdoutTail`/`stderrTail` (14 meaningful lines), `latestActivity`, the blocked and timeout
  classifiers and their 6/12-line slices are unchanged. The only addition is extra fields on the `condition` view: the
  event's `end` and its `joined` channel.
- **Everything outside provider conditions**: the post-launch gate, launch commits, purposes and the infrastructure
  registry, the ledger schema, the lane registry, notifications, process cards and the operator Retry control.
- **No new persisted state, no files written, no new background work, nothing installed.** An arrival journal (the
  monitor recording which bytes it saw at which look, to order unstamped pipes) was considered and **left out**. It
  would add state for a case that, as far as measured, only block-buffered stdout produces (§10, residual 2).

---

## 10. What the design still cannot see (said, not hidden)

1. **Unstamped agent prose that reads like provider advice**, printed directly after an error with no blank line, is
   taken as the provider's (U5). It lasts only until the first line that isn't, it never crosses a structural
   boundary, and it never reaches past the event's end.
2. **Block-buffered stdout:** work produced before the error but flushed after it, as the last record on its pipe,
   reads as newer by file time. This is the same hazard as today, now limited to real work records (noise and orphans
   can no longer cause it).
3. **Provider advice split across pipes** (header on stderr, advice prose on stdout) reads as work, because U5 needs
   contiguity and there is none across files. Structured continuations (fields, JSON, frames) are covered.
4. **Vendor-log readings** supersede by time, whatever the vendor log contains. A vendor log that only wrote
   keep-alive lines would count. This is unchanged and out of this round.
5. **Liveness wording** is one class of wording, limited by line length and by having no work-shaped token. A short
   liveness-worded line that really reports work would be taken as noise.
6. **The clause gates approximate grammar** (tense, attachment, subject by word classes); they are not a parser. An
   unknown phrasing falls to "no reset", which keeps a quota current rather than inventing a reset.
7. **Evidence base:** the only real provider error on disk is Devin's. Prompt, spinner, split-pipe and vendor-shaped
   inputs are fixtures built from known formats, not captured traffic. No live vendor traffic was used.

---

## 11. How the implementation will be measured (after this design is approved)

Order of work, test first:
1. New tests from §7, shown **failing on `d06b027`**.
2. `logevents.mjs` (pure: shapes, events, orphans, run view).
3. The reset clause gates in `providercondition.mjs`.
4. `agentmonitor.mjs` wiring: `runCondition`, used by both the live and end paths; read the raw tail with
   back-read; `slice(-6)` leaves the condition path.
5. Flags.
6. `CHANGELOG.md`.

**Flags and rollback:** `orchestrationRepair.eventReconstruction` (default on; off returns to `d06b027`'s per-line
path, which is kept as it is) and `orchestrationRepair.resetClauses` (default on; off returns to `d06b027`'s clock
gate). They are separate because `limits.mjs` uses only the second.

**Evidence to bring back:**
- The reviewer's five probe scripts unchanged, before and after.
- The round-2 re-review probe, the first reviewer's probe, the round-1 probe and the 3 Dec lanes replay: identical
  outside the intended rows.
- The 126-tail real-data replay against §1.3's baseline.
- The whole sidecar suite, file by file with a temp home, on jarvis-node v24.22.2 and on node v22.23.3, with exact
  counts and runtime.
- The **cost** of classifying 2 × 32 KiB per run per look, measured. Not measured yet.

Nothing installed, nothing pushed.

---

## 12. Decisions for the reviewer and operator

- **A. U5 (bounded wording for contiguous provider prose): recommended.** The alternative, extent by structure only,
  was rejected on measured evidence. The first review's control (an error followed by two unstamped work lines must
  supersede) and round 2's billing-prose control (the provider's advice right after the error must not supersede)
  differ in nothing structural: same pipe, unstamped, unindented, contiguous. Only who is speaking differs, and in
  that one case only wording can tell. U5 confines wording to exactly that case.
- **B. Should noise also stop counting as progress for staleness?** That would be one definition of "work" across the
  monitor. Recommended, but as its own change, because it changes stale verdicts. The 10 apex tails that end in
  nothing but heartbeats and ticks would turn stale. What a long-running daemon lane should be called is an operator
  decision.
- **C. `EVENT_BACKREAD_MAX_BYTES` = 256 KiB.** It limits disk reading per look, not correctness.
- **D. `CLOCK_SKEW_MS` = 60 s**, because stated clock times are truncated to the minute. Smaller makes more
  past-looking resets count as narration, which keeps the condition current: the safe direction.
- **E. Periodic-liveness threshold = 3** occurrences of the same template in the window.

---

**In plain words:** the monitor kept misjudging lanes because it read a handful of loose lines and guessed from
words. This design makes it read what really happened: an error is one block (however many lines, on one pipe or
both), a heartbeat or a prompt is neither an error nor work, and only real output written after the error's end
counts as the lane working again. A time counts as "the limit resets then" only when the sentence says something will
become available then, never when it describes something that already happened. Proof so far: the five breaks were
reproduced on Jarvis's own Node with the reviewer's exact probes (identical verdicts), and real run logs on this
machine were surveyed to set the rules and a baseline. The fix itself is **not measured**, because there is no code
yet. That comes after review.

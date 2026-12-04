# Activity stream design

The operator's requirement: the capsule shows what Jarvis is doing, thinking, running and saying, in execution order, as proof that it is active. This is a truthful stream of real sidecar events, never a decorative spinner.

## Event model

One ordered stream is owned by the sidecar. Every surface reads the same events; the overlay renders strictly by `seq`, never by arrival-order guesses.

```js
{ seq, at, turn, phase, state, text, ms }
```

- `seq`: integer assigned by the sidecar at emit time, monotonically increasing for the process lifetime.
- `at`: `Date.now()`.
- `turn`: the request turn id, or `null` for background/sign-in events outside a request.
- `phase`: `heard`, `sign_in`, `thinking`, `answering`, `tool`, `speaking`, `agent`, `background`, `done`, `refused`, `stalled`, `stopped`.
- `state`: `running`, `done`, `failed`, `waiting`.
- `text`: privacy-safe display text from the wording table below.
- `ms`: elapsed milliseconds for completed/waiting rows; omitted until known.

Parallel tools are separate events in tool-start order. Each row completes in place; completion never reorders the stream. Every stream event is also written to the day log as `activity {seq, phase, state, text, ms}` so the on-screen story can be rebuilt.

## Emission points and wording

| Moment | Phase/state | Text |
| --- | --- | --- |
| Request received | `heard/running` | `Heard you — <short ask>` |
| Sign-in state noticed | `sign_in/done` or `sign_in/failed` | `Checking sign-in` / source-specific refusal sentence |
| Model call starts | `thinking/running` | `Thinking, <model>`; thought text only when “Show thought process” is on |
| First model output | `answering/running` | `Answering` |
| Tool start with `describe()` | `tool/running` | `Reading notes.md` style, reusing `describe()` |
| Tool end with `describe()` | `tool/done` or `tool/failed` | `Read notes.md` style plus elapsed time |
| Tool without `describe()` | `tool/running` then done/failed | `Using <tool>` then `Used <tool>`; no invisible calls |
| Speech starts / first audio | `speaking/running` then `speaking/done` | `Speaking` |
| Agent start / end | `agent/running` then `agent/done` or `failed` | `Starting <agent>` / `<agent> finished` |
| Memory folding/saving | `background/running` then `done` | `Tidying memory` (low priority) |
| Request completes | `done/done` | `Done in <n>s · <calls> model calls` |
| Provider refusal | `refused/failed` | one line worded by `errors.mjs` |
| Stall watchdog state | `stalled/waiting` then `failed` | threshold wording below |
| Explicit stop | `stopped/failed` | `Stopped` |

Privacy rules are unchanged: a line may name a file, app or site, never a path; never what was typed; command lines show only the program name (`Running git`), never arguments; no stream row may contain a credential, token, key, path or command argument. Thought text appears only when the existing “Show thought process” setting is on; otherwise the row remains `Thinking` plus elapsed seconds.

## Truthful liveness and watchdog

Named constants:

```js
ACTIVITY_TICK_MS = 2_000
ACTIVITY_TICK_DEAD_MS = 6_000
MODEL_WAIT_AMBER_MS = 20_000
MODEL_WAIT_SPEAK_MS = 60_000
MODEL_ABORT_MS = 180_000
```

While a request is open the sidecar sends an activity tick every 2 seconds. If the overlay receives no tick for 6 seconds it displays `Jarvis isn't responding` on its own.

While a request is open and no tool or agent is running:

- 20 s without a model event: current row turns amber, `Still waiting for <model> (20 s)`.
- 60 s: Jarvis says once, visually and aloud, `No answer from <model> for a minute`.
- 180 s: Jarvis aborts that model call, says so, and retries once. If the retry is silent too, it stops and says so.
- A running tool or agent is never aborted by this watchdog; a silent model while a tool runs is normal.

The abort/retry behavior is committed separately from the stream rendering work.

## Capsule UI states

The stream lives only in the capsule (`notch.js`). Nothing follows the mouse.

- Folded capsule: one current line, with state mark and elapsed seconds.
- Open capsule: the last six steps in execution order, newest at the bottom; older rows scroll up and dim.
- Marks: pulse for `running`, tick for `done`, cross for `failed`, amber dot for `waiting`.
- Idle: after the request finishes, the last line stays dimmed for 5 seconds, then the strip collapses with the capsule's normal fold behavior.
- The strip respects See-through and the capsule fold state.
- General settings gets `Show activity`, default on, wired through `uiwire.mjs` like the existing preferences.
- The `plan_steps` checklist is a pinned header of the same strip, never cursor-following, with a close button that dismisses it.

## Verification

Tests cover ordering under parallel tools, wording/privacy, generic tool lines, watchdog thresholds with a fake clock, refusal lines, `uiwire` handling, and absence of paths, command arguments and secrets. If the overlay can run standalone, the strip is driven with fake events and three screenshots are saved under `docs/`; otherwise the report says `not measured`.

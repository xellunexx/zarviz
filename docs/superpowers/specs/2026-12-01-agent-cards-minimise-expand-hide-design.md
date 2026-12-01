# Agent cards: minimise the small one, open a process in it, hide failed ones in the big one

Date: 1 December 2026. Status: **design approved by the operator on 1 December 2026 (approach A, as written), then
built the same day on the operator's word. Not run in the app when this was written.** What the build did differently from
this text is listed at the end ("As built").
Written against the code at `bcd8a29`. Every statement about how the cards work today comes from reading that
code, not from running the app.

## What was asked

1. The small card on the right should be usable, not only a display: it can be minimised (it goes into the Jarvis
   interface and can be called back), and each process in it can be clicked and opens into the full card of that
   process, as the big card shows it.
2. In the big card, failed processes can be hidden: not removed, only not shown. Probably a button.

Why (my reading, not confirmed by the operator): the small card takes room and cannot be put away; to read a
process's details one has to go to the other card; and ended failures stay listed for 24 hours, so they pile up
(eight under Attention in the operator's photo).

## Names used here

| Name | What it is | File |
| --- | --- | --- |
| the corner | the small card, top right: one row per Jarvis agent that is working, waiting or failed, and a "made" box under it for each one that finished | `showcase/jarvis/agent-home.js` |
| the box | the big card: tabs, a list of rows, and a detail pane for the selected process | `showcase/jarvis/agent-box.js` |
| the Agents button | "Agents 2" in the Jarvis bar and in the thoughts box; with the bar switched off, the box's own folded bar and its "Open" | `showcase/jarvis/notch.js`, `agent-box.js` |
| the process card | what the box's detail pane draws for one process: name and state, time, chips (lane, id, model, exit code, folder), the evidence lines, the buttons | today `renderDetail` in `agent-box.js` |

## How it is today

- The corner's rows are not clickable. A row has the mini, the title, the current step and one button: Stop (asks
  once more) or, on a failed row, Dismiss. A waiting agent shows its question with Allow and Don't allow.
- The corner cannot be minimised. Its header is a dot and the counts.
- The box lists Jarvis agents and outside AgentOps runs from the sidecar's monitor (`agentmonitor.mjs`), which
  sends a new picture when something changes and looks every 3 seconds. Ended processes stay for 24 hours.
- The Agents button opens and closes the box. It is shown while something is active, an alert is unread, or the
  box is open.
- The two cards are fed separately: the corner by agent events, the box by the monitor's picture. A Jarvis agent
  has the same id in both.

## Goals

- The corner can be put away with one press and called back with one press, from the Jarvis bar.
- Any row of the corner opens into the same process card the box shows, in place.
- The box can stop listing failed processes, and list them again, with one switch.

## Not goals

- Hiding single processes one by one.
- Hiding failed rows in the corner (a failed row there keeps its own Dismiss, unchanged).
- Changing how long the monitor keeps ended processes, or anything else in the sidecar.
- Merging the two cards into one (see Approaches).

## What would make this a failure

- A hidden or minimised thing that is lost: a process that can no longer be found, or a result box that is gone
  when the corner comes back.
- A failure that happens while failed ones are hidden and is never announced.
- A corner that comes back by itself and lands under the pointer while the operator is working.
- Two versions of the process card that drift apart.

## Approaches

| | What | Cost | |
| --- | --- | --- | --- |
| A | The corner folds into the Jarvis bar; the Agents button brings it back; the box opens from an "All" button on the corner | changes what the Agents button does while the corner is folded | **picked by the operator** |
| B | The corner folds to a small tab at the screen edge; the Agents button is unchanged | one more thing on screen | not picked |
| C | One card with three sizes (button, compact, full) instead of two cards | removes the doubling for good, but rewrites both cards | not now |

## The design

### 1. Minimising the corner

- **The buttons.** The corner's header gets two buttons at its right end: "All", which opens the box, and a minus,
  "Minimise agents". If a row's card is open in the corner, "All" opens the box on that process
  (`Jarvis.agentBox.open({ selectId })` exists for this). If the box is open already, "All" changes nothing else.
- **What minimising does.** The whole corner stops being drawn: the rows and the made boxes under them. It takes
  no clicks (`Jarvis.homeHit` answers no, `Jarvis.homeRects` is empty). The agents are not touched. Rows and made
  boxes keep being updated while folded, so what comes back is current.
- **The way back.** The Agents button, by one rule: *if the corner is folded and has something to show (a row or a
  made box), a press brings the corner back; in every other case a press opens or closes the box, as today.* So
  nothing changes for someone who never folds the corner.
- **The button is there when needed.** Today it shows while something is active, an alert is unread, or the box is
  open. Added: it also shows while the corner is folded with something in it. While it holds the folded corner it
  carries a mark that says so, in words or a shape, not by colour alone.
- **With the Jarvis bar switched off.** The box's own folded bar is the stand-in: it shows in the same added case,
  and its "Open" follows the same rule.
- **It never comes back by itself.** A question, a failure or a finish while folded makes the Agents button flash
  and count, as it does today for alerts. What is spoken to a screen reader (`say`) keeps working.
- **No drawing towards a folded corner.** A new agent's flight into its row is skipped while folded.
- **Remembered.** Folded or not is kept across restarts (`localStorage`, next to the box's saved position).

### 2. A row opens into the process card

- **Opening.** A click on a row's line (not on its Stop or Dismiss, Allow, Don't allow) opens the process card
  under that line, inside the row. A second click closes it. One is open at a time: opening another closes the
  first. The line can be focused; Enter and Space do the same; it says whether it is open (`aria-expanded`).
- **What it shows.** The process card, as in the box: name and state, time, the chips, the evidence lines (the
  question, or the evidence, the latest activity, the ends of the error and output streams), the buttons.
- **One piece of code draws it for both cards.** `renderDetail` and its styles move out of `agent-box.js` into a
  module of their own (`showcase/jarvis/agent-card.js`, loaded before `agent-home.js` in `desktop.html`). The box
  mounts it in its detail pane, the corner mounts it in the row. It also offers its content as plain data, so the
  tests can check it without a page.
- **Buttons, per card.** In the corner the process card leaves out Stop and Allow / Don't allow, because the row
  already has them. Acknowledge, Open folder and Copy details are the same in both.
- **Where the content comes from.** The monitor's picture, by the agent's id. The corner reads the same picture the
  box is given (`host.js` hands it over today). If the picture has no record of that id yet, the card shows the
  row's own title, step and time, and "Waiting for activity…".
- **Staying current.** A new picture updates the open card in place. It does not close, and text the operator has
  selected in the evidence lines stays selected when those lines did not change. The time counts every second.
- **Size.** The corner stays 300 px wide. The evidence lines keep their cap (120 px) and scroll inside it. Opening
  a card never makes the corner drop a made box (today it drops the oldest when the column is taller than the
  screen): the open card is held to the room there is.
- **Endings.** A row that ends while open leaves as today and its card goes with it. A failed row opens like any
  other; that is where its reason can be read.

### 3. Hiding failed processes in the box

- **The switch.** In the tab row, at its right end: "Hide failed". While on it reads "Show failed (N)".
- **What counts as failed.** A process that has ended and that the box paints red: failed or timed out. Stopped,
  stale, blocked, quota and "needs OK" are not hidden: they are waiting for the operator or still alive.
- **While on.** Failed rows are out of the list in every tab. The tabs count what is listed ("All (2)",
  "Attention (0)"). One quiet line under the list says "N failed processes hidden. Nothing was removed." If the
  list is empty only because of the switch, it says so instead of "No agents in this filter."
- **Always reachable.** The switch is shown whenever a failed process is tracked or the switch is on, so it can
  always be turned off. (Today the whole tab row disappears with one row or none; it stays while the switch is on.)
- **What it does not touch.** The monitor, its 24 hours, the agents' folders, the ledger, the alerts and the news.
  It changes only what the box lists.
- **A new failure is still announced.** Its alert shows in the strip and flashes, and the Agents button counts it,
  until it is acknowledged. A click on that alert shows the process card in the detail pane; its row stays hidden.
- **Copy.** The header's Copy copies the listed rows and adds "(N failed processes hidden)" when N is not 0.
- **Remembered.** The switch is kept across restarts (`localStorage`).

## Limits the build must keep

- Overlay files only (`showcase/jarvis/*.js`, `showcase/desktop.html`). No sidecar change and no new message: the
  process card's buttons send the messages they send today. So no rule in `safety.mjs` changes.
- The overlay's surface rules stay: movable, closable, copyable, follows the opacity setting.
- Clicks pass through the overlay everywhere a card is not drawn, in every state, on Linux too (`homeRects`).
- Reduced motion is respected. Nothing is said by colour alone.
- Tests first. A changelog entry in the same session. No commit without the operator's word.

## What proves it (tests to write first)

Two test files exist for these cards. `showcase/tauri/sidecar/test/agentbox.test.mjs` loads `surface.js`,
`notch.js` and `agent-box.js` on a stand-in page, so the box and the Agents button can be tested as they run.
`test/agenthome.test.mjs` loads `agent-home.js` with no page at all, so today only the corner's page-free helpers
are tested. The corner's new rules (folded or not, which row is open, what takes clicks) are therefore written as
page-free helpers that its page code calls, or the stand-in page is shared between the two files: the builder's
choice, but tests 1, 2 and 7 must run without a browser either way.

1. The Agents button's rule: folded with content → bring the corner back; every other case → the box, as today.
2. The button and the folded bar are shown when the corner is folded with content and nothing is active.
3. Hide failed: the listed rows, each tab's count, the hidden count, and that every hidden row is one the box
   paints red and has ended; a running process is never hidden.
4. The switch is shown with one failed process tracked, and stays shown while on with nothing failed.
5. A hidden failure's alert still selects its process card.
6. The process card's content is the same data for both cards, except the buttons the corner leaves out.
7. Folded: `homeHit` answers no everywhere and `homeRects` is empty; brought back: the made boxes are still there.

By hand in the running app, because no test here draws pixels: the look of the folded mark, the open card at
300 px, and that the corner does not jump when a card opens.

## Left to the builder

- The look of the "All" and minus buttons, of the folded mark, and the opening motion.
- Where the shared picture of the monitor lives so both cards read it.
- How the open card is updated without rebuilding it.

## Calls made here that the operator may change

1. Failed means ended and red (failed, timed out); nothing else is hidden.
2. A new failure is announced even while failed ones are hidden.
3. Minimising folds the made boxes away with the rows.
4. The folded state and the switch are remembered across restarts.
5. In the corner the process card leaves out the buttons the row already has.
6. The corner stays 300 px wide when a card is open.

## Still open

- Which branch the build goes on. Not the ledger branch (`jarvis/ledger-integration`); a branch of its own from
  the same base is the suggestion.

## Not measured (when this was written)

- Nothing here was built or run.
- Whether the monitor ever marks a process as timed out while it is still active was not checked; the design hides
  only ended ones either way.

## As built (1 December 2026)

Where the build differs from the text above, and why:

1. **The shared module is `showcase/jarvis/process-card.js`** (`Jarvis.processCard`), not `agent-card.js`: the overlay
   already has an `agent-cards.js` (the sidekick's cards), and two names one letter apart would be mistaken for
   each other.
2. **The header's Copy.** This text said it "copies the listed rows". In the code it copies the selected process's
   details whenever one is selected, and the rows only when none is. That is kept as it was. The line
   "(N failed processes hidden)" is added to the rows copy, which is what is copied when the switch has emptied
   the list.
3. **"All" on a process that Hide failed keeps out of the list** shows that process's card in the box all the same
   (as a click on its alert does): it was asked for by name.
4. **The shared module also holds the palette and the button** both cards use, not only the card: with two copies of
   either, the two cards would drift in looks.
5. **With only result boxes on screen there is no fold button.** The minus sits in the corner's header, and the
   header is there only while a row is. Each result box has its own close, as before.
6. **Bringing the corner back replays its entrance** (the short unfold of the rows and the boxes). Not asked for;
   it comes with drawing them again.
7. **The open card is not held to "the room there is".** Built that way first, it squeezed the card to keep the
   result box under it on screen, and on a short screen the lines were down to one (the operator's report, the
   same day). Now only the screen's own edge holds an open card shorter, and what is under it is pushed down while
   it is open. It still never costs a result box.
8. **The lines box opens on a click** (asked for by the operator on seeing it): its first eight lines and a "more"
   mark, every line after a click or Enter / Space, no scrollbar of its own. In both cards, since it is one card.
9. **The row's text, not its whole line, is what a keyboard or a screen reader opens the card by.** The line also
   holds the row's Stop button, and a button inside something marked as a button is lost to a screen reader. A
   mouse click anywhere on the line (but on Stop) still opens it.

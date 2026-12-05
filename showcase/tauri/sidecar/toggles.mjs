// The switches on the panel's General page: what each is called, where it is, what it covers and what overrides it,
// in one place. The panel's wording and every message the model is given about a switch come from here (or are
// checked against here: test/toggles.test.mjs), so what a switch says and what it does can't drift apart again.
//   - The file-edits switch was named three ways and the model was told to look for it in a tray menu that has no
//     such item.
//   - "Skip Allow prompts" said only "blocked steps stay blocked", while six kinds of step are still asked every time.
//   - Turning the file-edits switch off hid "Skip Allow prompts" but kept it on, so it came back by itself.

export const ACTIONS_LABEL = 'Allow file edits and commands';
export const SKIP_LABEL = 'Skip Allow prompts';
/** Where the file-edits switch is, as said to the model when something needs it. */
export const ACTIONS_WHERE = `"${ACTIONS_LABEL}" on the General page of the panel`;
export const actionsOffLine = (who = 'the user') => `File edits and commands are switched off. Tell ${who} to turn on ${ACTIONS_WHERE} if they want this.`;

/** What the file-edits switch gates, and what it deliberately leaves alone (said under the switch). */
export const ACTIONS_COVERS = ['change files', 'run commands', 'type and click in other apps', 'send background agents'];
export const ACTIONS_NOT_COVERED = ['opening links and apps', 'connected apps', 'reminders and schedules'];
/** What "Skip Allow prompts" never skips: each of these is still asked every time (said under the switch). */
export const SKIP_STILL_ASKS = ['changes to Jarvis itself', 'destructive in-house commands', 'safety-core files', "a Claude Code run's start", 'coding-tool changes', 'installing a skill', 'adding a connection', 'connected-app actions that send, pay or delete'];

/** Sets the file-edits switch. Off also turns "Skip Allow prompts" off: it only means anything while edits are on,
 *  and left on (hidden) it came back by itself the next time edits were allowed. → { on, skipCleared } */
export function setActions(config, on) {
  config.allowActions = !!on;
  const skipCleared = !config.allowActions && !!config.skipAllow;
  if (skipCleared) config.skipAllow = false;
  return { on: config.allowActions, skipCleared };
}

/** Game mode as it is right now: null (not on this computer), 'off', 'waiting' (on, nothing fullscreen in front) or
 *  'active' (the sidebar is showing). The switch alone never said which. */
export const gameModeNow = ({ supported, enabled, active }) => (!supported ? null : !enabled ? 'off' : active ? 'active' : 'waiting');

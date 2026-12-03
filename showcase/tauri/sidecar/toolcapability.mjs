// What kind of thing each chat tool does, for the gate after a launch (agents.mjs holdAfterLaunch), and the typed
// refusal every gate throws (loopguard.mjs logs it as refused: never ok, never aborted).
// Why: once an agent was launched, every other tool of that request used to be refused with a plain text that the
// outcome log counted as ok, including lane_status and agent_report (3 Dec: supervision of the lanes just launched
// was impossible, and seven refused calls were logged ok:true). The rule now (operator decision, 3 Dec): after a launch,
// watching and further launches stay allowed; the screen, the hands and work-doing tools are refused, typed and logged.
//   - observe: reads the state of lanes, agents, files, projects or the record. Never changes anything.
//   - launch:  starts or prepares another lane (an agent, a CLI policy run, a Claude Code or Antigravity run).
//   - control: steers or bookkeeps lanes and plans (tell/stop/answer an agent, plan steps, jobs, commitments).
//   - screen:  looks at or acts on the screen, the hands, the overlay.
//   - work:    does work itself (commands, file writes, skills, memory, connections that may change things).
// A tool not listed is "unclassified" and treated as work: a new tool is refused after a launch until it is classified.
export const CAPABILITY = {
  observe: ['lane_status', 'agent_report', 'agent_monitor', 'project_status', 'list_jobs', 'list_commitments', 'read_file', 'list_files', 'find_files', 'search_files', 'about_jarvis', 'local_lookup', 'connection_tools'],
  launch: ['send_agent', 'run_agent_policy', 'use_claude_code', 'use_antigravity'],
  control: ['tell_agent', 'stop_agent', 'answer_agent', 'plan_steps', 'schedule_job', 'update_job', 'remember_commitment', 'update_commitment', 'snooze_reminder', 'project_register'],
  screen: ['take_screenshot', 'read_window', 'act_in_app', 'list_windows', 'see_photo', 'draw', 'holo_spawn', 'holo_update', 'holo_inspect', 'show_list', 'open', 'start_focus', 'stop_focus'],
  work: ['run_command', 'write_file', 'edit_file', 'use_skill', 'save_skill', 'install_skill', 'forget_skill', 'remember_fact', 'forget_fact', 'add_connection', 'remove_connection', 'request_self_edit_approval', 'coding_tool'],
};
const BY_NAME = new Map(Object.entries(CAPABILITY).flatMap(([cap, names]) => names.map((n) => [n, cap])));
// agent_policy's reads (list, get) are observing; save, delete and import change approved policies.
const POLICY_READS = new Set(['list', 'get']);

/**
 * The capability of one call. use_connection is observing only when the connection marks that tool read-only
 * (MCP readOnlyHint, through mcpReadOnly(server, tool) → true | false | null); otherwise it is work.
 */
export function capabilityOf(name, args = {}, { mcpReadOnly = null } = {}) {
  if (name === 'use_connection') {
    let ro = null;
    try { ro = mcpReadOnly ? mcpReadOnly(String(args?.server ?? ''), String(args?.tool ?? '')) : null; } catch { ro = null; }
    return ro === true ? 'observe' : 'work';
  }
  if (name === 'agent_policy') return POLICY_READS.has(String(args?.action ?? '')) ? 'observe' : 'work';
  return BY_NAME.get(name) ?? 'unclassified';
}
/** What stays allowed in a request after a launch in it. */
export const ALLOWED_AFTER_LAUNCH = new Set(['observe', 'launch', 'control']);

/** A refusal by a gate: thrown, so the model reads it as a tool error, and loopguard logs it as refused with its gate. */
export class ToolRefused extends Error {
  constructor(gate, message) {
    super(message);
    this.name = 'ToolRefused';
    this.gate = String(gate);
    this.refused = true;
  }
}

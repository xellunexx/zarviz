// Other names the model keeps sending for a tool's field. A call with one of them used to be refused ("Unknown field
// `fact` is not a parameter of this tool"), which costs a whole extra model round (about 10 s in the middle case).
//
// Where the list comes from: the 106 invalid-argument failures in Jarvis's activity logs of 29 Nov to 2 Dec 2026. A
// name is listed when, in at least two refused calls of that tool, the argument check itself named it as an unknown
// field while the field it stands for was missing (the number of such calls is beside each line). Replayed against
// those logs, the list lets 33 of the 106 through. Add a name the same way: when the logs show it, with its count.
// Not here: names seen in one call only; calls where nothing usable was sent at all (29 of the 106); a text over a
// field's length limit (10; cutting a fact or a brief short would lose what was meant); a value that is not one of
// the allowed choices (12).
export const TOOL_ALIASES = Object.freeze({
  remember_fact: { text: ['fact'] }, // 9
  use_skill: { name: ['skill'] }, // 6
  list_files: { dir: ['path'] }, // 4
  search_files: { dir: ['path'] }, // 2
  edit_file: { old_text: ['old_string', 'old'], new_text: ['new_string', 'new'] }, // 2: one call with each spelling
  tell_agent: { id: ['agent'] }, // 4
  send_agent: { brief: ['prompt', 'task'] }, // 6 and 3
  use_connection: { server: ['connection'] }, // 2
});

const has = (o, k) => o[k] !== undefined && o[k] !== null;
/**
 * The arguments with a listed other name moved to the field it stands for. Only when that field was left out, and
 * only when exactly one of its listed names was sent: two candidates are never chosen between. The value is not
 * looked at here; it goes through the tool's own check and safety rules like any other. Returns the same object when
 * nothing applies, and never changes the one it was given (the activity log shows what was really sent).
 */
export function applyAliases(tool, args) {
  const fields = TOOL_ALIASES[tool];
  if (!fields || !args || typeof args !== 'object' || Array.isArray(args)) return args;
  let out = args;
  for (const [field, names] of Object.entries(fields)) {
    if (has(args, field)) continue;
    const sent = names.filter((n) => has(args, n));
    if (sent.length !== 1) continue;
    if (out === args) out = { ...args };
    out[field] = args[sent[0]];
    delete out[sent[0]];
  }
  return out;
}

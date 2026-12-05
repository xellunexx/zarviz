// Shared audit-text scrubber. The old self-edit approval gate was removed: in-house edits are approved
// only by the operator's direct typed/spoken instruction in the current turn, enforced in tools.mjs.

// Scrub any accidental token, API key, cookie, or private key before anything hits an audit log or prompt.
const AUDIT_SCRUB = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted-key]'],
  [/\b(sk-[a-zA-Z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16})\b/g, '[redacted-token]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]'],
  [/\b(api[_-]?key|token|password|passwd|secret|cookie|authorization)\s*[:=]\s*[^\s,;'"}\]]+/gi, '$1=[redacted]'],
];
export function scrubAuditText(text, max = 300) {
  let s = String(text ?? '').replace(/\s+/g, ' ').trim();
  for (const [re, rep] of AUDIT_SCRUB) s = s.replace(re, rep);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

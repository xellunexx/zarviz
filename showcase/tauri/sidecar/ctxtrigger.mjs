// S08 Generic Unicode Subject Trigger (Fixed Decision 10 / D2):
// Zero language-specific code, zero hardcoded non-Latin literals.
// Uses Unicode NFKC + combining-mark stripping + Unicode token extraction + script-agnostic prefix matching (>=5 chars)
// + data-driven manual aliases[] from knowledge-index.json subjects.
const COMBINING_RE = /[\u0300-\u036f]/g;
const NON_WORD_RE = /[^\p{L}\p{N}]+/gu;
const TOKEN_RE = /[\p{L}\p{N}]+/gu;
const PREFIX_MIN = 5;

export function normalizeTriggerText(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .normalize('NFKD')
    .replace(COMBINING_RE, '')
    .toLowerCase()
    .replace(NON_WORD_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function unicodeTokens(text) {
  const norm = normalizeTriggerText(text);
  return norm ? (norm.match(TOKEN_RE) ?? []) : [];
}

/**
 * Strips assistant wake/address names using Unicode-safe word boundaries (fixes B4/B5 where ASCII \b failed
 * on non-Latin scripts).
 */
export function stripAddressNames(text, assistantNames = ['jarvis']) {
  const names = new Set(
    (Array.isArray(assistantNames) ? assistantNames : [])
      .map((n) => normalizeTriggerText(n))
      .filter(Boolean),
  );
  if (!names.size) return normalizeTriggerText(text);
  const tokens = unicodeTokens(text).filter((tok) => !names.has(tok));
  return tokens.join(' ');
}

function aliasMatches(aliasNorm, hayPadded, hayTokens) {
  if (!aliasNorm) return false;
  // 1. Exact phrase or whole-token match in any Unicode script.
  if (hayPadded.includes(` ${aliasNorm} `)) return true;
  // 2. Script-agnostic prefix match for single-word aliases >= PREFIX_MIN chars (handles inflected suffixes
  //    uniformly across any alphabetic script without any language-specific stemmer).
  if (!aliasNorm.includes(' ') && aliasNorm.length >= PREFIX_MIN) {
    for (const tok of hayTokens) {
      if (tok.length >= PREFIX_MIN && (tok.startsWith(aliasNorm) || aliasNorm.startsWith(tok))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Generic Unicode subject detector: matches registry subject keys and operator-supplied aliases[]
 * via NFKC normalization, whole-phrase match, and script-agnostic prefix match.
 */
export function detectSubjectsUnicode(text, registry = {}, { assistantNames = ['jarvis'] } = {}) {
  const cleaned = stripAddressNames(text, assistantNames);
  if (!cleaned) return [];
  const hayPadded = ` ${cleaned} `;
  const hayTokens = cleaned.split(' ');
  const hits = [];

  for (const [key, subject] of Object.entries(registry ?? {})) {
    const rawAliases = [key, ...(Array.isArray(subject?.aliases) ? subject.aliases : [])];
    const aliases = [...new Set(rawAliases.map(normalizeTriggerText).filter(Boolean))]
      .sort((a, b) => b.length - a.length);
    if (aliases.some((a) => aliasMatches(a, hayPadded, hayTokens))) {
      hits.push(key);
    }
  }
  return hits;
}

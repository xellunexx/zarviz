// Unicode-aware text normalisation shared by memory dedupe, review tombstones and relevance scoring.
// ASCII-only normalisation made Bulgarian-only facts collapse to the same empty key; these helpers keep every
// Unicode letter, mark and number while still removing punctuation and case differences.
export function normalizeWordsText(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function canonicalTextKey(text) {
  // Keep the legacy key shape (letters/numbers/spaces only, spaces preserved) while extending it beyond ASCII.
  // If normalization removes every letter/number, fall back to exact folded raw text so unrelated symbol-only
  // facts never share the same empty identity.
  const key = String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N} ]/gu, '');
  if (key.trim()) return key;
  const raw = String(text ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  return raw ? `raw:${raw}` : '';
}

export function unicodeWords(text, { min = 3, stop = null } = {}) {
  const out = new Set();
  for (const w of normalizeWordsText(text).split(' ')) {
    if (w.length >= min && !stop?.has(w)) out.add(w);
  }
  return out;
}

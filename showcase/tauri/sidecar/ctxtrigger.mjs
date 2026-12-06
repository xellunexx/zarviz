// S08 Generic Unicode Subject Trigger (Fixed Decision 10 / D2):
// Zero language-specific code, zero hardcoded non-Latin literals.
// Uses Unicode NFKC + combining-mark stripping + Unicode token extraction + exact whole-phrase/whole-token match
// + data-driven manual aliases[] from knowledge-index.json subjects.
const COMBINING_RE = /[\u0300-\u036f]/g;
const NON_WORD_RE = /[^\p{L}\p{N}]+/gu;
const TOKEN_RE = /[\p{L}\p{N}]+/gu;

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

/** Curated data-driven voice & domain alias table (AC2 / S1:149-156; zero language-specific code). */
export const DEFAULT_SUBJECT_ALIASES = {
  'claude-code': { label: 'claude-code', aliases: ['claude-code', 'claude code', 'cloud code', 'claude', 'opus', 'cc'] },
  gemini: { label: 'gemini', aliases: ['gemini', 'jimmy', 'jimmy knee', 'antigravity', 'agy', 'neon'] },
  devin: { label: 'devin', aliases: ['devin', 'devon', 'swe-2.1', 'swe 2.1', 'swe21'] },
  codex: { label: 'codex', aliases: ['codex'] },
  delegation: { label: 'delegation', aliases: ['delegation', 'delegate', 'delegation brief', 'lane brief', 'agent prompt'] },
  prompts: { label: 'prompts', aliases: ['prompts', 'prompt', 'brief', 'briefs'] },
  youtube: { label: 'youtube', aliases: ['youtube', 'you tube', 'yt', 'shorts', 'price tag', 'ghostfaceos', 'xelz'] },
  erp: { label: 'erp', aliases: ['erp', 'tenderops', 'erp-forge', 'openconstructionerp'] },
  docautomate: { label: 'docautomate', aliases: ['docautomate', 'doc automate', 'staff consulting', 'staff management', 'leasing'] },
};

/** High-frequency filler keys that must never fire as subject triggers even on unmigrated legacy indexes. */
const LEGACY_FILLER_SUBJECTS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'to', 'of', 'in', 'on', 'at', 'for', 'with',
  'is', 'are', 'was', 'were', 'be', 'it', 'this', 'that', 'my', 'me', 'i', 'you', 'your',
  'ochak', 'jarvis', 'wants', 'want', 'says', 'say', 'make', 'made', 'all', 'give',
  'under', 'entirely', 'creates', 'create', 'something', 'actually', 'now', 'one', 'only',
  'also', 'asked', 'put', 'exact', 'new', 'must', 'before', 'after', 'first', 'every',
  'real', 'old', 'empty', 'three', 'seen', 'own',
]);

/** Data-driven intent rules (AC2 / S1:122-146). */
export const DEFAULT_INTENTS = {
  delegation_prompt: {
    requireGroups: [
      ['prompt', 'prompts', 'brief', 'briefs', 'delegation', 'delegate', 'handoff'],
      ['claude-code', 'gemini', 'devin', 'codex', 'agent', 'lane'],
    ],
    continuationCues: ['make it for', 'switch to', 'instead for', 'clone for', 'now for'],
    continuationEntities: ['claude-code', 'gemini', 'devin', 'codex'],
    attachCanon: ['agentops-v4-delegation-policy'],
    attachSkills: [
      'design-brief-for-agent',
      'powershell-clipboard-copy',
      'file-agent-prompts-archive',
      'stall-resilient-delegation',
      'agent-cli-control',
    ],
    attachFactTags: ['delegation-common', 'delegation', 'delegated', 'brief', 'lanes', 'verify', 'review', 'closeout'],
    entityFactTags: {
      gemini: ['gemini-lane', 'gemini', 'antigravity', 'agy'],
      'claude-code': ['claude-code-lane', 'claude-code', 'claude', 'opus'],
      devin: ['devin-lane', 'devin'],
      codex: ['codex-lane', 'codex'],
    },
    forceCoreResend: true,
  },
};

function aliasMatches(aliasNorm, hayPadded) {
  if (!aliasNorm) return false;
  // Exact phrase or whole-token match in any Unicode script (zero forward or reverse prefix matching).
  return hayPadded.includes(` ${aliasNorm} `);
}

function aliasListFor(key, subject) {
  const extra = Array.isArray(subject)
    ? subject
    : (Array.isArray(subject?.aliases) ? subject.aliases : []);
  return [...new Set([key, ...extra].map(normalizeTriggerText).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
}

/**
 * Structured subject detector: returns [{ subject, matchedBy: 'key'|'alias', token }]
 * via NFKC normalization and exact whole-phrase / whole-token matching.
 */
export function detectSubjectHitsUnicode(text, registry = {}, { assistantNames = ['jarvis'] } = {}) {
  const cleaned = stripAddressNames(text, assistantNames);
  if (!cleaned) return [];
  const hayPadded = ` ${cleaned} `;
  const hits = [];

  for (const [key, subject] of Object.entries(registry ?? {})) {
    const keyNorm = normalizeTriggerText(key);
    if (!keyNorm || LEGACY_FILLER_SUBJECTS.has(keyNorm)) continue;
    const aliases = aliasListFor(key, subject);
    const matched = aliases.find((a) => aliasMatches(a, hayPadded));
    if (matched) {
      hits.push({
        subject: key,
        matchedBy: matched === keyNorm ? 'key' : 'alias',
        token: matched,
      });
    }
  }
  return hits;
}

/**
 * Generic Unicode subject detector: matches registry subject keys and operator-supplied aliases[]
 * via NFKC normalization and exact whole-phrase / whole-token matching.
 */
export function detectSubjectsUnicode(text, registry = {}, { assistantNames = ['jarvis'] } = {}) {
  return detectSubjectHitsUnicode(text, registry, { assistantNames }).map((h) => h.subject);
}

/**
 * Data-driven intent detector (AC2 / S1:118-148):
 * Evaluates requireGroups + continuationCues/continuationEntities against exact subject hits and normalized text.
 */
export function detectIntents(text, { subjects = {}, intents = DEFAULT_INTENTS, activeIntents = [], assistantNames = ['jarvis'] } = {}) {
  const cleaned = stripAddressNames(text, assistantNames);
  const hayPadded = cleaned ? ` ${cleaned} ` : '';
  const tokenCount = cleaned ? cleaned.split(' ').length : 0;

  // Merge caller subjects with default aliases for intent-referenced entities so speech aliases
  // ("cloud code", "Jimmy", "Devon") always resolve even on unmigrated indexes.
  const mergedSubjects = { ...(subjects ?? {}) };
  const intentEntries = Object.entries(intents && typeof intents === 'object' ? intents : {});
  for (const [, rule] of intentEntries) {
    const neededKeys = new Set([
      ...(Array.isArray(rule?.continuationEntities) ? rule.continuationEntities : []),
      ...(Array.isArray(rule?.requireGroups) ? rule.requireGroups.flat() : []),
    ]);
    for (const k of neededKeys) {
      if (DEFAULT_SUBJECT_ALIASES[k]) {
        const cur = mergedSubjects[k];
        if (!cur) {
          mergedSubjects[k] = DEFAULT_SUBJECT_ALIASES[k];
        } else {
          const curAliases = Array.isArray(cur) ? cur : (Array.isArray(cur.aliases) ? cur.aliases : [k]);
          mergedSubjects[k] = {
            label: cur.label || k,
            aliases: [...new Set([...curAliases, ...DEFAULT_SUBJECT_ALIASES[k].aliases])],
          };
        }
      }
    }
  }

  const detectedHits = detectSubjectHitsUnicode(text, mergedSubjects, { assistantNames });
  const detectedSet = new Set(detectedHits.map((h) => h.subject));
  const priorIntentSet = new Set(Array.isArray(activeIntents) ? activeIntents : []);

  const nextActiveIntents = [];
  const continuedIntents = [];
  const targetEntities = [];
  const matchedRules = {};
  let forceCoreResend = false;

  const groupMatches = (group) => (Array.isArray(group) ? group : []).some((sig) => {
    if (detectedSet.has(sig)) return true;
    const norm = normalizeTriggerText(sig);
    return Boolean(norm && hayPadded && aliasMatches(norm, hayPadded));
  });

  for (const [intentName, rule] of intentEntries) {
    if (!rule || typeof rule !== 'object') continue;
    const groups = Array.isArray(rule.requireGroups) ? rule.requireGroups : [];
    const freshHit = groups.length > 0 && groups.every(groupMatches);

    const entities = Array.isArray(rule.continuationEntities) ? rule.continuationEntities : [];
    const hitEntities = entities.filter((e) => detectedSet.has(e));
    const cues = Array.isArray(rule.continuationCues) ? rule.continuationCues : [];
    const cueHit = cues.some((c) => {
      const nc = normalizeTriggerText(c);
      return Boolean(nc && hayPadded && aliasMatches(nc, hayPadded));
    });
    const continuedHit = !freshHit
      && priorIntentSet.has(intentName)
      && hitEntities.length > 0
      && (cueHit || tokenCount <= 12);

    if (freshHit || continuedHit) {
      nextActiveIntents.push(intentName);
      if (continuedHit) continuedIntents.push(intentName);
      for (const e of hitEntities) if (!targetEntities.includes(e)) targetEntities.push(e);
      matchedRules[intentName] = rule;
      if (rule.forceCoreResend === true) forceCoreResend = true;
    }
  }

  return {
    detectedHits,
    detectedSubjects: [...detectedSet],
    activeIntents: nextActiveIntents,
    continuedIntents,
    targetEntities,
    forceCoreResend,
    matchedRules,
  };
}

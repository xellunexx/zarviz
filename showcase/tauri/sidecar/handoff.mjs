// S12 Cross-Model Handoff Packet, Stale-Brief Alert & Canon-05 Telemetry (P8 + P7):
// Reads directly from Jarvis's canonical stores & knowledge-index.json (CANON #4) so model switches
// (Claude <-> Devin <-> Gemini <-> Local) and background lane briefs carry identical rules, commitments,
// working-set open items, active lanes, rolling receipts, and codemap freshness state in plain Markdown.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { assembleCore, assembleWorking, estTokens } from './ctxlayers.mjs';
import { renderRollingState } from './rolling.mjs';

const BUDGET_CAP = 100_000;
const UNKNOWN_WINDOW = 32_000;

/** Returns model-independent sizing profile for Claude / Devin / Gemini / Local / Unknown (MI01). */
export function profileFor({ provider = '', model = '', contextWindow = null } = {}) {
  const p = String(provider ?? '').toLowerCase();
  const m = String(model ?? '').toLowerCase();
  let family = 'other';
  if (p.includes('anthropic') || m.includes('claude')) family = 'claude';
  else if (p.includes('devin') || m.includes('swe-')) family = 'devin';
  else if (p.includes('gemini') || p.includes('agy') || m.includes('gemini')) family = 'gemini';
  else if (p.includes('local') || p.includes('ollama')) family = 'local';

  const hasKnownWindow = Number.isFinite(Number(contextWindow)) && Number(contextWindow) > 0;
  const win = hasKnownWindow ? Number(contextWindow) : UNKNOWN_WINDOW;
  return {
    id: `${p || 'unknown'}:${m || 'default'}`,
    family,
    contextWindow: win,
    callBudget: Math.min(Math.floor(0.5 * win), BUDGET_CAP),
    reseedAt: Math.min(60_000, Math.floor(0.35 * win)),
    packetMax: Math.min(12_000, Math.floor(0.08 * win)),
    signedThinking: family === 'claude',
    known: hasKnownWindow,
  };
}

/**
 * Builds a plain-Markdown, model-independent handoff packet reading from Jarvis's canonical state (T17/MI02).
 * Order:
 *  1. Identity & standing rules (never dropped)
 *  2. Open commitments & working-set open items / promises / active lanes (ids never dropped)
 *  3. Rolling state receipts (trimmed first when over packetMax)
 *  4. Codemap index / staleness status (trimmed if needed, staleness warning preserved)
 */
export function buildPacket({
  profile = profileFor({}),
  canonIndex = null,
  facts = [],
  commitments = [],
  workingItems = [],
  activeLanes = [],
  rolling = null,
  codemap = null,
  now = Date.now(),
} = {}) {
  const packetMax = Math.max(400, Number(profile?.packetMax) || 2_560);

  // If facts/commitments/workingItems weren't passed directly, recover them from canonIndex (CANON #4).
  const canonValues = Object.values(canonIndex?.entries ?? {});
  const effectiveFacts = facts.length
    ? facts
    : canonValues.filter((e) => e?.kind === 'fact' && e.confidence !== 'replaced').map((e) => ({
      id: e.id, text: e.text, rule: e.rule === true, memoryType: e.memoryType, confidence: e.confidence,
    }));
  const effectiveCommitments = commitments.length
    ? commitments
    : canonValues.filter((e) => e?.kind === 'commitment' && e.status === 'open').map((e) => ({
      id: e.id, text: e.text, status: e.status,
    }));
  const effectiveWorking = workingItems.length
    ? workingItems
    : canonValues.filter((e) => e?.kind === 'working' && e.status === 'open').map((e) => ({
      id: e.id, kind: e.workingKind || 'open', text: e.text, ref: e.ref, status: e.status,
    }));

  const core = assembleCore({
    facts: effectiveFacts,
    commitments: effectiveCommitments,
    budgetTokens: Math.min(2_400, Math.floor(packetMax * 0.5)),
    now,
  });
  const working = assembleWorking({
    workingItems: effectiveWorking,
    activeLanes,
    budgetTokens: Math.min(1_200, Math.floor(packetMax * 0.3)),
  });

  const sections = ['# Jarvis Handoff Packet'];
  if (core.text) sections.push(`## 1. Core Identity, Rules & Commitments\n${core.text}`);
  if (working.text) sections.push(`## 2. Open Work, Promises & Active Lanes\n${working.text}`);

  const baseText = sections.join('\n\n');
  let rollingText = rolling ? renderRollingState(rolling) : '';
  let codemapText = '';
  if (codemap) {
    codemapText = codemap.stale
      ? `Codemap status: ${codemap.label || 'STALE'} — refresh before relying on line numbers.`
      : `Codemap status: FRESH (@${codemap.commit || 'unknown'}).`;
  }

  // Fit optional sections within packetMax without ever cutting Core or Working open IDs.
  let out = baseText;
  if (codemapText && estTokens(`${out}\n\n## 4. Codemap\n${codemapText}`) <= packetMax) {
    out = `${out}\n\n## 4. Codemap\n${codemapText}`;
  }
  if (rollingText) {
    const candidate = `${out}\n\n## 3. Recent Receipts\n${rollingText}`;
    if (estTokens(candidate) <= packetMax) {
      out = candidate;
    } else {
      // Trim oldest receipts until under packetMax.
      const lines = rollingText.split('\n');
      while (lines.length > 2 && estTokens(`${out}\n\n## 3. Recent Receipts\n${lines.join('\n')}`) > packetMax) {
        lines.splice(1, 1);
      }
      if (estTokens(`${out}\n\n## 3. Recent Receipts\n${lines.join('\n')}`) <= packetMax) {
        out = `${out}\n\n## 3. Recent Receipts\n${lines.join('\n')}`;
      }
    }
  }

  return {
    profile,
    text: out,
    tokens: estTokens(out),
    chars: out.length,
    openIds: [...core.commitmentIds, ...working.workingIds, ...working.laneIds],
    ruleIds: core.ruleIds,
  };
}

/** Computes a lightweight SHA-256 hash of a brief dependency file for stale-brief detection. */
export function hashDepFile(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex').slice(0, 16);
  } catch {
    return null;
  }
}

/**
 * Stale-brief alert (P8): checks ONLY active/working lanes whose recorded brief dependency files
 * or git commit actually changed. Quiet/finished/idle lanes are NEVER flagged.
 */
export function detectStaleBriefs(lanes = []) {
  const alerts = [];
  for (const lane of Array.isArray(lanes) ? lanes : []) {
    if (!lane || !['working', 'running', 'waiting'].includes(String(lane.state || ''))) continue;
    const changed = [];
    for (const dep of Array.isArray(lane.briefDeps) ? lane.briefDeps : []) {
      if (!dep?.path || !dep?.hash) continue;
      const nowHash = hashDepFile(dep.path);
      if (nowHash !== dep.hash) changed.push(dep.path);
    }
    if (lane.briefHead && lane.currentHead && lane.briefHead !== lane.currentHead) {
      changed.push(`HEAD ${lane.briefHead} -> ${lane.currentHead}`);
    }
    if (changed.length) {
      alerts.push({
        laneId: lane.id,
        name: lane.name || lane.id,
        changed,
        reason: `Brief dependency changed while lane is active: ${changed.join(', ')}`,
      });
    }
  }
  return alerts;
}

/** Canon-05 compact telemetry snapshot over canonical index, open working set, and active lanes. */
export function buildCanon05Telemetry({ canonIndex = null, workingItems = [], activeLanes = [] } = {}) {
  const entries = Object.values(canonIndex?.entries ?? {});
  const byKind = {};
  let disputed = 0;
  for (const e of entries) {
    if (!e?.kind) continue;
    byKind[e.kind] = (byKind[e.kind] ?? 0) + 1;
    if (e.confidence === 'disputed') disputed++;
  }
  return {
    canonEntries: entries.length,
    byKind,
    disputed,
    openWorking: (Array.isArray(workingItems) ? workingItems : []).filter((w) => !w.status || w.status === 'open').length,
    activeLanes: (Array.isArray(activeLanes) ? activeLanes : []).filter((l) => ['working', 'running', 'waiting'].includes(String(l?.state || ''))).length,
  };
}

/**
 * S12-B production makeAgent handoff bridge (sidekick.mjs makeAgent):
 * builds the canonical model-independent handoff packet, injects it into the new model's system prompt
 * on provider/model switch, and emits canon_05_handoff telemetry.
 */
export function prepareAgentHandoff({
  enabled = true,
  prevProvider = null,
  prevModel = null,
  nextProvider = null,
  nextModel = null,
  baseSystem = '',
  canonIndex = null,
  facts = null,
  commitments = null,
  workingItems = null,
  activeLanes = [],
  logLine = null,
} = {}) {
  const switched = Boolean((prevProvider && nextProvider && prevProvider !== nextProvider) || (prevModel && nextModel && prevModel !== nextModel));
  if (!enabled) return { switched, packet: null, system: baseSystem };
  const packet = buildPacket({
    profile: profileFor({ provider: nextProvider, model: nextModel }),
    canonIndex,
    facts,
    commitments,
    workingItems,
    activeLanes,
  });
  if (packet?.text) {
    logLine?.('canon_05_handoff', {
      model: nextModel,
      switched,
      tokens: packet.tokens,
      ...buildCanon05Telemetry({ canonIndex, workingItems, activeLanes }),
    });
  }
  const system = switched && packet?.text ? `${baseSystem}\n\n${packet.text}` : baseSystem;
  return { switched, packet, system };
}

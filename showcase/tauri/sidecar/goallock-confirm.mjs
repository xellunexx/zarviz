// Shared confirmation outcome classifier (T2 / F4 / R-HONEST #2):
// Maps every confirmation prompt result into a closed 5-value outcome set
// ('yes' | 'no' | 'unanswered' | 'blocked' | 'aborted') so only an explicit
// operator refusal produces "<user> said no".
import { isYes } from './safety.mjs';

export const CONFIRM_OUTCOMES = Object.freeze([
  'yes',
  'no',
  'unanswered',
  'blocked',
  'aborted',
]);

const OUTCOME_SET = new Set(CONFIRM_OUTCOMES);

export function classifyConfirmOutcome(
  raw,
  { trustedOnly = false, aborted = false, legacyNullAsNo = false, isYesFn = isYes } = {},
) {
  if (aborted === true && raw == null) return 'aborted';
  if (raw === null || raw === undefined) {
    if (legacyNullAsNo) return 'no';
    return 'unanswered';
  }
  if (typeof raw === 'boolean') {
    if (trustedOnly && raw === true) return 'blocked';
    return raw ? 'yes' : 'no';
  }
  if (typeof raw === 'object') {
    if (typeof raw.outcome === 'string' && OUTCOME_SET.has(raw.outcome)) {
      if (trustedOnly && raw.outcome === 'yes' && raw.trusted !== true) return 'blocked';
      return raw.outcome;
    }
    if (trustedOnly && raw.trusted !== true) {
      if (raw.text == null && legacyNullAsNo) return 'no';
      return 'blocked';
    }
    if (raw.text == null) {
      if (legacyNullAsNo) return 'no';
      return 'unanswered';
    }
    return isYesFn(raw.text) ? 'yes' : 'no';
  }
  if (typeof raw === 'string') {
    if (trustedOnly) return 'blocked';
    return isYesFn(raw) ? 'yes' : 'no';
  }
  return 'unanswered';
}

export function confirmOutcomeError(outcome, { userName = 'the user', noMessage, actionDesc = 'nothing ran.' } = {}) {
  if (outcome === 'no') {
    return noMessage || `${userName} said no, so ${actionDesc}`;
  }
  if (outcome === 'aborted') {
    return `Confirmation was aborted before ${userName} answered, so ${actionDesc}`;
  }
  if (outcome === 'blocked') {
    return `Blocked for safety: confirmation was not a trusted operator click, so ${actionDesc}`;
  }
  return `Confirmation went unanswered (closed or dismissed without a pick), so ${actionDesc}`;
}

export function resolveConfirm(
  raw,
  {
    trustedOnly = false,
    aborted = false,
    legacyNullAsNo = false,
    isYesFn = isYes,
    userName = 'the user',
    noMessage = '',
    actionDesc = 'nothing ran.',
  } = {},
) {
  const outcome = classifyConfirmOutcome(raw, { trustedOnly, aborted, legacyNullAsNo, isYesFn });
  if (outcome === 'yes') return { ok: true, outcome: 'yes', message: null };
  return {
    ok: false,
    outcome,
    message: confirmOutcomeError(outcome, { userName, noMessage, actionDesc }),
  };
}

export function cancelPendingAsks(pendingMap, emitUi) {
  let count = 0;
  for (const [id, entry] of [...pendingMap.entries()]) {
    pendingMap.delete(id);
    if (typeof emitUi === 'function') emitUi({ kind: 'cancel_ask', id });
    const fn = typeof entry === 'function' ? entry : entry?.resolve;
    if (typeof fn === 'function') fn({ outcome: 'unanswered', text: null, trusted: false });
    count++;
  }
  return count;
}

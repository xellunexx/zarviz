// CTX P0 safety/bug regression S7 plus the B9 lane-copy path check.
// Self-isolates before importing store modules, so direct execution can never touch the operator's real Data.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-safety-home-'));
process.env.HOME = TMP;
process.env.USERPROFILE = TMP;
delete process.env.JARVIS_DATA_DIR;
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 3 }));

const { selectFacts, addFact, listFacts } = await import('../store.mjs');
const { createReviewQueue } = await import('../reviewqueue.mjs');
const { canonicalTextKey } = await import('../textnorm.mjs');
const { findLaneCopySkillPaths } = await import('./ctx/ctxutil.mjs');

// B1: relevance words are Unicode, so a Bulgarian fact competes in the ordinary relevance gate.
{
  const target = { id: 'bg-target', text: 'решението за асфалтиране остава в понеделник', createdAt: 1, updatedAt: 1 };
  const fillers = Array.from({ length: 30 }, (_, i) => ({ id: `fill${i}`, text: `latin filler fact ${i} about groceries`, createdAt: 100 + i, updatedAt: 100 + i }));
  const picked = selectFacts([target, ...fillers], 'какво е решението за асфалтиране', 10);
  assert.ok(picked.some((f) => f.id === 'bg-target'), 'B1: Bulgarian words score in selectFacts');
}

// B2: two different Bulgarian-only facts are not the same empty ASCII dedupe key.
{
  const a = await addFact('кол центърът е затворен');
  const b = await addFact('градският транспорт спира рано');
  assert.notEqual(a.id, b.id, 'B2: different Bulgarian facts both save');
  assert.ok(listFacts().some((f) => f.id === a.id));
  assert.ok(listFacts().some((f) => f.id === b.id));
}

// Dedupe consequence sweep: Unicode repair must not collapse ASCII spellings the legacy key kept apart,
// and symbol-only facts must not share an empty normalized identity.
{
  const spaced = await addFact('alpha beta consequence check');
  const joined = await addFact('alphabeta consequence check');
  assert.notEqual(spaced.id, joined.id, 'spaces remain significant in the canonical dedupe key');
  const em1 = await addFact('🙂🙂🙂');
  const em2 = await addFact('🚀🚀🚀');
  assert.notEqual(em1.id, em2.id, 'symbol-only facts do not collapse into an empty dedupe key');
}

// B3: denying one Bulgarian candidate must not tombstone every other Bulgarian-only candidate.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-review-'));
  try {
    const q = createReviewQueue({ dir, existingFacts: () => [], existingSkills: () => [], readExistingSkill: () => null, confirmFact: async (text) => ({ id: 'x', text }), confirmSkill: async (x) => x, removeFact: async () => null, log: () => {} });
    const cand = (text) => ({ text, keywords: ['български'], context: 'кontext', memoryType: 'history' });
    const one = await q.queue('fact', cand('първата бележка е важна'), { allowIncomplete: false });
    assert.equal(one.status, 'queued');
    assert.equal((await q.deny(one.item.id)).ok, true);
    const two = await q.queue('fact', cand('втората бележка е различна'), { allowIncomplete: false });
    assert.equal(two.status, 'queued', 'B3: a different Bulgarian candidate is not denied by the first tombstone');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// X1: tombstones written by the 5c761a9 ASCII key still deny eligible Latin candidates, while only new keys are written.
// superseded by BL1 decision 2026-12-05 21:16, see ctx-fix3 ANSWERS Q2
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-review-x1-'));
  try {
    const clamp = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
    const legacyNorm = (s) => clamp(s, 2000).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
    const legacyTomb = (kind, text) => createHash('sha256').update(`${kind}:${legacyNorm(text)}`).digest('hex').slice(0, 24);
    const texts = ['кол центърът е затворен', 'Xel обича зелен чай at 9', 'Café meeting in Zürich at noon'];
    fs.writeFileSync(path.join(dir, 'denied.json'), JSON.stringify({ version: 1, keys: texts.map((t) => legacyTomb('fact', t)) }));
    const logs = [];
    const q = createReviewQueue({ dir, existingFacts: () => [], existingSkills: () => [], readExistingSkill: () => null, confirmFact: async (text) => ({ id: 'x', text }), confirmSkill: async (x) => x, removeFact: async () => null, log: (kind, data) => logs.push({ kind, data }) });
    const cand = (text) => ({ text, keywords: ['x1'], context: 'legacy denial', memoryType: 'history' });
    const expected = new Map([
      ['кол центърът е затворен', 'queued'],
      ['Xel обича зелен чай at 9', 'queued'],
      ['Café meeting in Zürich at noon', 'denied'],
    ]);
    for (const text of texts) {
      const r = await q.queue('fact', cand(text), { allowIncomplete: false });
      assert.equal(r.status, expected.get(text), `X1: legacy denial handles ${text}`);
      if (text === 'Café meeting in Zürich at noon') {
        assert.equal(logs.find((x) => x.kind === 'review_denied_repeat')?.data?.via, 'legacy', 'X1: eligible Latin legacy denial is logged via legacy');
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// BL1: legacy tombstone lookup is compatibility, not identity. It is consulted only for eligible mostly-Latin text;
// non-Latin and mixed legacy-only denials must not block unrelated or same-text candidates.
{
  const clamp = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  const legacyNorm = (s) => clamp(s, 2000).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  const legacyTomb = (kind, text) => createHash('sha256').update(`${kind}:${legacyNorm(text)}`).digest('hex').slice(0, 24);
  const cand = (text) => ({ text, keywords: ['bl1'], context: 'legacy compatibility', memoryType: 'history' });
  const legacyCase = async (deniedText, candidateText) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-review-bl1-'));
    const logs = [];
    try {
      fs.writeFileSync(path.join(dir, 'denied.json'), JSON.stringify({ version: 1, keys: [legacyTomb('fact', deniedText)] }));
      const q = createReviewQueue({ dir, existingFacts: () => [], existingSkills: () => [], readExistingSkill: () => null, confirmFact: async (text) => ({ id: 'x', text }), confirmSkill: async (x) => x, removeFact: async () => null, log: (kind, data) => logs.push({ kind, data }) });
      const r = await q.queue('fact', cand(candidateText), { allowIncomplete: false });
      return { r, logs };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  for (const [name, deniedText, candidateText, expected, via] of [
    ['T1', 'Не обичам кафе', 'Живея в София', 'queued'],
    ['T2', 'Xel обича кафе', 'Xel мрази кафе', 'queued'],
    ['T3', 'Xel обича кафе', 'Xel обича кафе', 'queued'],
    ['T4', 'I like café au lait', 'I like café au lait', 'denied', 'legacy'],
    ['T5', 'I like café au lait', 'I like cafe au lait', 'queued'],
    ['T6', 'Xel prefers short replies', 'Xel prefers short replies', 'denied', 'legacy'],
  ]) {
    const { r, logs } = await legacyCase(deniedText, candidateText);
    assert.equal(r.status, expected, `${name}: legacy-only denial of ${deniedText} -> ${candidateText}`);
    if (via) assert.equal(logs.find((x) => x.kind === 'review_denied_repeat')?.data?.via, via, `${name}: denial is logged via ${via}`);
  }
  for (const [deniedText, candidateText] of [
    ['Не обичам кафе', 'Живея в София'],
    ['Сестра ми се казва Мария', 'Колата ми е синя'],
    ['Не ми напомняй за срещи', 'Обичам зелен чай'],
    ['Това е мой проект', 'Утре летя за Варна'],
    ['Ставам в 7 сутринта', 'Имам 7 котки'],
    ['Xel обича кафе', 'Xel мрази кафе'],
    ['Работя по Jarvis всеки ден', 'Jarvis не работи днес'],
    ['Срещата с Ivan е в 10', 'Обаждането с Ivan е в 10'],
    ['Използвам VS Code', 'Не използвам VS Code'],
    ['Паролата за wifi е в чекмеджето', 'Не пипай wifi рутера'],
  ]) {
    const { r } = await legacyCase(deniedText, candidateText);
    assert.equal(r.status, 'queued', `T8: wrong-block pair is queued after legacy denial of ${deniedText}`);
  }
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-review-bl1-new-'));
    const logs = [];
    try {
      const q = createReviewQueue({ dir, existingFacts: () => [], existingSkills: () => [], readExistingSkill: () => null, confirmFact: async (text) => ({ id: 'x', text }), confirmSkill: async (x) => x, removeFact: async () => null, log: (kind, data) => logs.push({ kind, data }) });
      const first = await q.queue('fact', cand('Не обичам кафе'), { allowIncomplete: false });
      assert.equal(first.status, 'queued');
      assert.equal((await q.deny(first.item.id)).ok, true);
      const repeat = await q.queue('fact', cand('Не обичам кафе'), { allowIncomplete: false });
      assert.equal(repeat.status, 'denied', 'T7: new-key denial still denies the same Bulgarian fact');
      assert.equal(logs.find((x) => x.kind === 'review_denied_repeat')?.data?.via, 'new', 'T7: new-key denial is logged via new');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

// X2: Bulgarian й and и are different letters. The key gate, fact dedupe and denial tombstones must keep them apart.
{
  const moi = 'Това е мой проект';
  const mii = 'Това е мои проект';
  assert.notEqual(canonicalTextKey(moi), canonicalTextKey(mii), 'X2: мой and мои get different canonical keys');
  const f1 = await addFact(moi);
  const f2 = await addFact(mii);
  assert.notEqual(f1.id, f2.id, 'X2: мой and мои get different fact ids');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-review-x2-'));
  try {
    const q = createReviewQueue({ dir, existingFacts: () => [], existingSkills: () => [], readExistingSkill: () => null, confirmFact: async (text) => ({ id: 'x', text }), confirmSkill: async (x) => x, removeFact: async () => null, log: () => {} });
    const cand = (text) => ({ text, keywords: ['проект'], context: 'x2', memoryType: 'history' });
    const one = await q.queue('fact', cand(`${moi} review`), { allowIncomplete: false });
    assert.equal(one.status, 'queued');
    assert.equal((await q.deny(one.item.id)).ok, true);
    const two = await q.queue('fact', cand(`${mii} review`), { allowIncomplete: false });
    assert.equal(two.status, 'queued', 'X2: denying мой does not deny мои');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// R-e: raw words are privacy-sensitive provenance. They are captured only when ctxLayers is exactly on.
{
  const side = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  const match = side.match(/turnProvenance\.set\(provenanceKey\(content\), (config\.ctxLayers === 'on' \? \{ byVoice, rawText: text \} : \{ byVoice \})\)/);
  assert.ok(match, 'R-e: turn provenance capture is gated by ctxLayers');
  const provenanceValue = new Function('config', 'byVoice', 'text', `return ${match[1]}`);
  const raw = 'кажи ми колко е часът';
  for (const ctxLayers of [undefined, 'off', 'On', true]) {
    assert.deepEqual(provenanceValue({ ctxLayers }, true, raw), { byVoice: true }, `T10: ctxLayers ${String(ctxLayers)} keeps only byVoice`);
  }
  assert.deepEqual(provenanceValue({ ctxLayers: 'on' }, true, raw), { byVoice: true, rawText: raw }, 'T11: ctxLayers on keeps rawText');
}

// B9 check: migrated skill knowledge entries must not point back into a lane copy.
{
  const bad = { entries: { 'skill:bad': { kind: 'skill', id: 'bad', paths: ['C:/Users/ochak/agentops/lanes/kmr/migration-cli/input-copy/Skills/demo'] } } };
  const good = { entries: { 'skill:good': { kind: 'skill', id: 'good', paths: ['C:/lab/jbuz/jarvis/showcase/tauri/sidecar'] } } };
  assert.deepEqual(findLaneCopySkillPaths(bad).map((x) => x.id), ['bad']);
  assert.deepEqual(findLaneCopySkillPaths(good), []);
}

console.log('S7 pass: B1 Unicode relevance, B2 Unicode fact dedupe, B3 Unicode tombstones, B9 lane-copy check');

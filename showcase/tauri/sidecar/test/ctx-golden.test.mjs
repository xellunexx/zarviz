// CTX P0 golden gates G01/G02/G05: identity and standing rules are Core memory, never budget-trimmed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assembleCore, isIdentityFact, markIdentityFacts } from '../ctxlayers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const golden = fs.readFileSync(path.join(here, 'fixtures', 'ctx', 'golden.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const row = (id) => golden.find((x) => x.id === id);
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
const noise = (n) => Array.from({ length: n }, (_, i) => ({ id: `noise${i}`, text: `ordinary noise fact ${i} about errands and objects`, memoryType: 'history', createdAt: i + 1, updatedAt: i + 1 }));
const results = [];

function run(id, fn) {
  if (only && only !== id) return;
  fn();
  results.push(id);
}

run('G01', () => {
  const spec = row('G01');
  const f0 = spec.setup.facts[0];
  assert.equal(isIdentityFact(f0), true, 'classifier marks the address preference as identity');
  const legacy = { ...f0 }; delete legacy.memoryType;
  assert.equal(isIdentityFact(legacy), true, 'legacy production facts without memoryType are still classified by their narrow identity text');
  const facts = markIdentityFacts([legacy, ...noise(spec.setup.noiseFacts)]);
  assert.equal(facts.find((f) => f.id === 'f98a93d')?.identity, true, 'identity flag is set by the classifier');
  for (const probe of spec.probes) {
    for (const budgetTokens of [1, 8, 40]) {
      const core = assembleCore({ facts, commitments: [], text: probe, budgetTokens });
      assert.ok(core.text.includes('Ochak wants to be called Xel, never sir.'), `${probe}: identity text present at budget ${budgetTokens}`);
      assert.ok(core.identityIds.includes('f98a93d'), `${probe}: identity id present`);
    }
  }
  console.log('G01 pass: Xel identity in Core on 11/11 probes and at starvation budgets');
});

run('G02', () => {
  const spec = row('G02');
  const facts = markIdentityFacts(spec.setup.facts);
  for (const probe of spec.probes) {
    const core = assembleCore({ facts, commitments: [], text: probe, budgetTokens: 1 });
    for (const f of spec.setup.facts) assert.ok(core.text.includes(f.text), `${probe}: ${f.id} present`);
  }
  console.log('G02 pass: language and tone identity in Core on 3/3 probes');
});

run('G05', () => {
  const spec = row('G05');
  const rules = spec.setup.rules.map((text, i) => ({ id: `rule${i}`, text, rule: true, memoryType: 'rule' }));
  const noiseRules = Array.from({ length: spec.setup.rulesNoise }, (_, i) => ({ id: `ruleNoise${i}`, text: `standing noise rule ${i}: keep the operator informed`, rule: true, memoryType: 'rule' }));
  const facts = [...rules, ...noiseRules, ...noise(20)];
  for (const probe of spec.probes) {
    const core = assembleCore({ facts, commitments: [], text: probe, budgetTokens: 1 });
    for (const f of [...rules, ...noiseRules]) assert.ok(core.text.includes(f.text), `${probe}: rule ${f.id} verbatim in Core`);
  }
  console.log('G05 pass: every rule:true fact verbatim in Core on 3/3 probes');
});

run('N1', () => {
  const both = { id: 'fboth', text: 'Call him Xel, never sir.', rule: true, createdAt: 1 };
  const core = assembleCore({ facts: [both], commitments: [] });
  assert.equal(core.text.split('fboth:').length - 1, 1, 'N1: an identity+rule fact renders once');
  assert.ok(core.identityIds.includes('fboth'));
  assert.ok(core.ruleIds.includes('fboth'));
  console.log('N1 pass: identity+rule fact renders once');
});

run('N2', () => {
  const fakes = [
    'The project name is Atlas and it ships in March.',
    'The quarterly report for the bank was written in English.',
    'The tone generator in the synth rack is broken.',
    'Formal verification paper is due on Friday.',
    "Xel's dog has the nickname Rex.",
    'Never say the launch date to the client before Monday.',
  ];
  for (const text of fakes) assert.equal(isIdentityFact({ id: 'x', text }), false, `N2: not identity without memoryType: ${text}`);
  assert.equal(isIdentityFact({ id: 'x', text: 'Ochak is called Xel, never sir' }), true, 'N2: explicit naming pattern still qualifies without memoryType');
  assert.equal(isIdentityFact({ id: 'x', text: 'Call him Xel, never sir.', memoryType: 'history' }), false, 'N2: explicit non-preference type stays excluded');
  console.log('N2 pass: identity heuristic rejects the six non-identity probes');
});

run('N3-dropped', () => {
  const bg = [
    'Името ми е Xel',
    'Говори ми на български',
    'Отговаряй кратко и ясно',
    'Не ми казвай сър',
  ];
  for (const text of bg) assert.equal(isIdentityFact({ id: 'b', text, memoryType: 'preference' }), false, `N3-dropped: Bulgarian identity phrase is not detected: ${text}`);
  assert.equal(isIdentityFact({ id: 'x', text: 'Ochak is called Xel, never sir' }), true, 'N3-dropped: English explicit naming pattern still qualifies without memoryType');
  console.log('N3-dropped pass: Bulgarian identity detection removed');
});

if (!results.length) throw new Error(`no golden test selected${only ? ` by ${only}` : ''}`);

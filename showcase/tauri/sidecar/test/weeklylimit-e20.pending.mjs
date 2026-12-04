// Pending until the E20/errors lane merges: the weekly-limit refusal is classified today as unknown E20,
// so sidekick.mjs does not emit a visible/spoken refused activity row for it. Rename this file to
// weeklylimit-e20.test.mjs once that lane classifies the literal provider text as the usage-limit error.
import assert from 'node:assert/strict';
import { explain } from '../errors.mjs';

const p = explain('reply', new Error("You've hit your weekly limit"), { who: 'Claude' });
assert.equal(p.code, 'E24', 'the weekly limit is a usage-limit refusal, not unknown E20');
assert.match(p.text, /usage limit/i);
console.log('weekly-limit refusal classification: passed');

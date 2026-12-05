// T7 P0 half: calibrate the old-policy simulator against measured usage. The new rolling/reseed policy is P1
// and is reported as pending here — never as a pass.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, writeJson } from './lib.mjs';

const args = parseArgs();
if (!args.tokens) throw new Error('P0 implements only: replay.mjs --tokens --replay <harvest dir>');
const replay = args.replay;
if (!replay) throw new Error('replay.mjs needs --replay <harvest dir>');
const breakdownFile = path.join(replay, 'breakdown.json');
if (!fs.existsSync(breakdownFile)) throw new Error(`run breakdown.mjs first: missing ${breakdownFile}`);
const h0 = JSON.parse(fs.readFileSync(breakdownFile, 'utf8'));
const measured = h0.callsDetail.map((c) => c.measured);
const oldPolicy = h0.callsDetail.map((c) => c.visibleEstimated + c.fixedInferred);
const avg = (xs) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
const measuredAverage = avg(measured), simulatedOldAverage = avg(oldPolicy);
const relativeError = measuredAverage ? Math.abs(simulatedOldAverage - measuredAverage) / measuredAverage : 1;
const pass = h0.pass && relativeError <= 0.10;
const report = {
  calibration: {
    pass,
    measuredAverage: Math.round(measuredAverage),
    simulatedOldAverage: Math.round(simulatedOldAverage),
    relativeError,
    tolerance: 0.10,
    calls: measured.length,
  },
  newPolicy: {
    status: 'pending',
    reason: 'rolling state, receipts and deliberate Claude Code re-seed are P1; no new-policy token average is claimed in P0',
  },
};
writeJson(path.join(replay, 'replay-tokens.json'), report);
console.log(`${pass ? 'T7 calibration pass' : 'T7 calibration FAIL'} measuredAvg=${report.calibration.measuredAverage} simulatedOldAvg=${report.calibration.simulatedOldAverage} err=${(relativeError * 100).toFixed(2)}%; newPolicy=pending`);
if (!pass) process.exit(1);

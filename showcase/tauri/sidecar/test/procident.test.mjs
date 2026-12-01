// Whether a process that is there now is the one on record (procident.mjs): its number and when it started.
// Before this the lane registry asked only whether a process with that number existed. The system hands a dead
// process's number to a new one, so a lane that had ended could be read as alive for as long as anything at all
// carried its old number (independent review, 1 Dec).
//   1. A Windows file time (what Claude Code writes as procStart) as a time.
//   2. The rule: the same start is the same process, another start is another process, and a process that started
//      after the record naming it was last written is not the one the record names.
//   3. What each system prints, read from kept samples (no Linux or macOS machine is needed to check the reading).
//   4. The real question to this machine's system, about this very process.
// Run: npm test
import assert from 'node:assert/strict';
import {
  PROCESS_START_COMMAND, RECORD_SLACK_MS, START_SLACK_MS, filetimeToMs, identityOf, parseLinuxStat, parsePsStarts, parseWindowsStarts, processStarts,
} from '../procident.mjs';

const T = 1_796_000_000_000;

// ---------- 1. a Windows file time ----------
{
  // Measured on this machine (1 Dec): a real session file's procStart and the system's own answer for that process
  // were the same number, 134406067302369131.
  assert.equal(filetimeToMs('134406067302369131'), 1_796_133_130_236);
  assert.equal(filetimeToMs(134406067302369131n), 1_796_133_130_236);
  for (const bad of [null, undefined, '', 'Tue Dec 1 13:52:10 2026', '12345', '-134406067302369131', '1344060673023691310000', {}, 1796133130236]) assert.equal(filetimeToMs(bad), null, `${String(bad)} is not a file time`);
  console.log('procident: file time passed');
}

// ---------- 2. the rule ----------
{
  assert.equal(identityOf(T, { startedAt: T }), 'verified');
  assert.equal(identityOf(T + START_SLACK_MS, { startedAt: T }), 'verified', 'two readings of one start may differ by rounding');
  assert.equal(identityOf(T + START_SLACK_MS + 1, { startedAt: T }), 'mismatch', 'another start: another process has the number now');
  assert.equal(identityOf(T - 60_000, { startedAt: T }), 'mismatch');
  // Nothing on record to compare with: it can not be confirmed, but a process that started after the record naming
  // it was last written is certainly not the one the record names (a number is recorded after its process starts).
  assert.equal(identityOf(T, {}), 'unverified');
  assert.equal(identityOf(T, { notAfter: T + 5000 }), 'unverified', 'in time, but that alone confirms nothing');
  assert.equal(identityOf(T + RECORD_SLACK_MS, { notAfter: T }), 'unverified');
  assert.equal(identityOf(T + RECORD_SLACK_MS + 1, { notAfter: T }), 'mismatch');
  assert.equal(identityOf(T + RECORD_SLACK_MS + 1, { startedAt: T + RECORD_SLACK_MS + 1, notAfter: T }), 'verified', 'a recorded start decides, whenever the record was written');
  // The system could not say when it started: not measured, and said so. Never taken for the same process.
  for (const none of [null, undefined, NaN]) assert.equal(identityOf(none, { startedAt: T, notAfter: T }), 'unverified');
  console.log('procident: rule passed');
}

// ---------- 3. what each system prints ----------
{
  // Windows: one line of JSON, an object for one process and a list for more; a process it may not look into has no time.
  assert.deepEqual([...parseWindowsStarts('[{"Id":41172,"s":134406147773076806},{"Id":4,"s":null}]')], [[41172, 1_796_141_177_307]]);
  assert.deepEqual([...parseWindowsStarts('{"Id":23192,"s":134406067302369131}\r\n')], [[23192, 1_796_133_130_236]]);
  assert.deepEqual([...parseWindowsStarts('')], []);
  assert.deepEqual([...parseWindowsStarts('Get-Process : Cannot find a process with the process identifier 999999.')], []);
  // Linux: /proc/<pid>/stat, where the program's name may hold spaces and brackets, and the start is the 22nd field,
  // in ticks since the system started (btime in /proc/stat, in seconds).
  const stat = '4242 (node (worker) x) S 1 4242 4242 0 -1 4194304 1234 0 0 0 50 10 0 0 20 0 11 0 8640000 123456789 2345 18446744073709551615 1 1 0 0 0 0 0 4096 134234626 0 0 0 17 3 0 0 0 0 0';
  assert.equal(parseLinuxStat(stat, 'cpu  1 2 3\nbtime 1796000000\nprocesses 5\n'), 1_796_000_000_000 + 86_400_000);
  assert.equal(parseLinuxStat(stat, 'cpu 1 2 3\n'), null, 'no start of the system: no answer');
  assert.equal(parseLinuxStat('garbage', 'btime 1796000000\n'), null);
  // macOS: ps -o pid= -o lstart= in the C locale, in this machine's own time.
  const got = parsePsStarts('  501 Tue Dec  1 13:52:10 2026\n 7777 Sat Nov 28 09:05:03 2026\nnot a line\n');
  assert.deepEqual([...got], [[501, new Date(2026, 11, 1, 13, 52, 10).getTime()], [7777, new Date(2026, 10, 28, 9, 5, 3).getTime()]]);
  assert.deepEqual([...parsePsStarts('')], []);
  console.log('procident: reading passed');
}

// ---------- 4. the question itself ----------
{
  // What is run on Windows is one fixed line: only the numbers change, and only whole numbers get in.
  const cmd = PROCESS_START_COMMAND.win32([41172, 4]);
  assert.deepEqual(cmd.slice(0, 4), ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command']);
  assert.match(cmd[4], /^Get-Process -Id 41172,4 -ErrorAction SilentlyContinue \| Select-Object Id, @\{n='s';e=\{\$_\.StartTime\.ToFileTimeUtc\(\)\}\} \| ConvertTo-Json -Compress$/);
  assert.deepEqual(PROCESS_START_COMMAND.darwin([501, 7777]), ['ps', '-o', 'pid=', '-o', 'lstart=', '-p', '501,7777'], 'each column in its own -o');

  // With stand-ins: one call for all the numbers, what is not a whole number above zero is never asked about, and a
  // system that fails or says nothing gives "not known" for each, never an error.
  const asked = [];
  const run = async (file, args) => { asked.push([file, ...args]); return '[{"Id":10,"s":134406067302369131},{"Id":11,"s":null}]'; };
  let m = await processStarts([10, 11, 12, 10, 0, -5, 1.5, 'x; Remove-Item', null], { platform: 'win32', run });
  assert.deepEqual([...m].sort((a, b) => a[0] - b[0]), [[10, 1_796_133_130_236], [11, null], [12, null]]);
  assert.equal(asked.length, 1);
  assert.match(asked[0].at(-1), /^Get-Process -Id 10,11,12 /, 'only whole numbers above zero reach the command');
  m = await processStarts([10], { platform: 'win32', run: async () => { throw new Error('no powershell'); } });
  assert.deepEqual([...m], [[10, null]]);
  m = await processStarts([], { platform: 'win32', run: async () => { throw new Error('never called'); } });
  assert.deepEqual([...m], []);
  m = await processStarts([501], { platform: 'darwin', run: async () => '  501 Tue Dec  1 13:52:10 2026\n' });
  assert.deepEqual([...m], [[501, new Date(2026, 11, 1, 13, 52, 10).getTime()]]);
  const files = { '/proc/stat': 'btime 1796000000\n', '/proc/4242/stat': '4242 (node) S 1 4242 4242 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 500 1 1 1 1 1 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0' };
  m = await processStarts([4242, 4243], { platform: 'linux', readFile: (f) => { if (!(f in files)) throw new Error('ENOENT'); return files[f]; } });
  assert.deepEqual([...m], [[4242, 1_796_000_005_000], [4243, null]]);
  m = await processStarts([1], { platform: 'sunos' });
  assert.deepEqual([...m], [[1, null]], 'a system this does not know: not measured');

  // For real, on this machine: when this very process started, as the system tells it, against Node's own count.
  const own = Date.now() - process.uptime() * 1000;
  // A number no process can have: above the highest one Linux hands out, and not a multiple of four (Windows' are).
  const NOBODY = 2_147_483_646;
  const real = await processStarts([process.pid, NOBODY]);
  const mine = real.get(process.pid);
  if (process.platform === 'win32') {
    assert.ok(Number.isFinite(mine), 'Windows says when this process started');
    assert.ok(Math.abs(mine - own) < 5000, `and it is when it did start (off by ${Math.round(mine - own)} ms)`);
    assert.equal(identityOf(mine, { startedAt: (await processStarts([process.pid])).get(process.pid) }), 'verified', 'asked twice, the same answer');
  } else {
    // Not measured by whoever wrote this (a Windows machine): printed, so a run on such a machine shows it. A wrong
    // time would fail here; no time is "not measured" and the registry then says "unverified".
    if (Number.isFinite(mine)) assert.ok(Math.abs(mine - own) < 60_000, `the system's start time for this process is off by ${Math.round(mine - own)} ms`);
    console.log(`procident: on ${process.platform} the system said ${Number.isFinite(mine) ? `${Math.round(mine - own)} ms from Node's own count` : 'nothing (not measured)'}`);
  }
  assert.equal(real.get(NOBODY) ?? null, null, 'a process that is not there has no start');
  console.log('procident: asking passed');
}

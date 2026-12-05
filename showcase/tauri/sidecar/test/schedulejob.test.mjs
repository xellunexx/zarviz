// schedule_job carries keyword/context metadata into the knowledge triangle.
// Import after JARVIS_DATA_DIR is set: store/jobs capture their data directory at module load.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-schedulejob-')));
process.env.JARVIS_DATA_DIR = T;
process.on('exit', () => fs.rmSync(T, { recursive: true, force: true }));
const { createTools } = await import('../tools.mjs');
const { loadKnowledgeIndex } = await import('../knowledge.mjs');
const noop = async () => {};
const made = createTools({
  allowActions: () => true, skipAllow: () => false, allowSelfEdit: () => false, operatorDirect: () => null,
  selfDirs: () => [], readOnly: () => [], workdir: T, ui: () => {}, openUrl: noop, onCommitments: noop,
  showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'ochak', ask: async () => null,
  jobs: { changed: () => {}, run: async () => ({ id: 'a1' }) }, skills: null,
});
const schedule = made.tools.find((t) => t.name === 'schedule_job');
const liveIndex = path.join(os.homedir(), 'Jarvis', 'Data', 'knowledge-index.json');
const liveBefore = fs.existsSync(liveIndex) ? fs.readFileSync(liveIndex, 'utf8') : null;
await assert.rejects(() => schedule.execute({ title: 'YouTube check', brief: 'Check the channel.', due: 'in 10m' }), /keyword|context/, 'a job without triangle metadata is rejected before it is saved');
const out = await schedule.execute({ title: 'YouTube check', brief: 'Check the channel.', due: 'in 10m', keywords: ['youtube'], context: 'YouTube channel routine.' });
assert.match(out, /Scheduled/);
const index = loadKnowledgeIndex(path.join(T, 'Jarvis', 'Data', 'knowledge-index.json'));
const row = Object.values(index.entries).find((e) => e.kind === 'job' && e.keywords?.includes('youtube'));
assert.ok(row, 'the scheduled job lands in the knowledge index');
assert.equal(row.context, 'YouTube channel routine.');
const liveAfter = fs.existsSync(liveIndex) ? fs.readFileSync(liveIndex, 'utf8') : null;
assert.equal(liveAfter, liveBefore, 'the test never writes the operator live knowledge index');
console.log('schedule_job knowledge metadata tests: passed');

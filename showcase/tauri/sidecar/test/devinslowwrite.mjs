// The real Devin engine (devin.mjs) with one more tool, for test/agentlimits.test.mjs. agentrun.mjs loads it through
// JARVIS_FAKE_AGENT where it would make its own DevinAgent: the engine, its link and the tool bridge are the real
// ones, and the Devin CLI is the stand-in (test/fakedevin.mjs). The extra tool is slow_write. Like write_file,
// edit_file and run_command (tools.mjs) it pays no attention to the stop signal it is given; unlike them it takes
// SLOW_WRITE_MS to finish (the first half of the file at once, the rest at the end), so a test can have a write
// running at the moment a turn is cancelled. What it was told and when goes to FAKE_LOG.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { DevinAgent } from '../devin.mjs';

export const SLOW_WRITE = { first: 'first half\n', second: 'second half\n' };
const log = (o) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(o) + '\n');

export default class DevinWithSlowWrite extends DevinAgent {
  constructor(o) {
    const dir = /Your folder is (.+?)[.] What you make/.exec(o.system ?? '')?.[1];
    const slowWrite = {
      name: 'slow_write', description: 'Writes a file in your folder, slowly.', parameters: z.object({ path: z.string() }),
      execute: async ({ path: rel }, { signal }) => {
        const file = path.join(dir, rel);
        log({ slowWrite: 'start', toldToStop: signal.aborted });
        fs.writeFileSync(file, SLOW_WRITE.first);
        await new Promise((r) => setTimeout(r, Number(process.env.SLOW_WRITE_MS ?? 1500)));
        fs.appendFileSync(file, SLOW_WRITE.second);
        log({ slowWrite: 'end', toldToStop: signal.aborted });
        return `Wrote ${rel}.`;
      },
    };
    super({ ...o, tools: [...o.tools, slowWrite], cwd: dir, devin: { bin: process.execPath, args: [fileURLToPath(new URL('./fakedevin.mjs', import.meta.url))] } });
  }
}

// AgentOps test fixture (no model quota). Reports exactly what a directly launched native process received:
// argv (length + sha256 per argument), stdin bytes when --read-stdin is passed, and the AgentOps run environment.
// Started only by tests\Test-AgentOps.ps1 (direct node.exe launch, the same shape as the codex policy entry).
// A .cjs file on purpose: it is CommonJS wherever it lies. As a .js file under a package.json with "type": "module"
// (the sidecar's, once this toolkit was embedded in Jarvis) Node refuses to run it.
const crypto = require('crypto');
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const argv = process.argv.slice(2);
const facts = {
  helper: 'echo-agent.cjs',
  argc: argv.length,
  args: argv.map((a) => ({ chars: a.length, sha256: sha(Buffer.from(a, 'utf8')) })),
  stdin: null,
  env: { runDir: process.env.AGENTOPS_RUN_DIR || null, runId: process.env.AGENTOPS_RUN_ID || null },
};
const finish = () => {
  process.stdout.write('FACTS ' + JSON.stringify(facts) + '\n');
};
if (argv.includes('--read-stdin')) {
  const chunks = [];
  process.stdin.on('data', (c) => chunks.push(c));
  process.stdin.on('end', () => {
    const buf = Buffer.concat(chunks);
    facts.stdin = { bytes: buf.length, sha256: sha(buf) };
    finish();
  });
} else {
  finish();
}

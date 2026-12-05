// Small pure helpers shared by the context harness tests.
export function findLaneCopySkillPaths(index = {}) {
  const out = [];
  for (const entry of Object.values(index.entries ?? {})) {
    if (entry?.kind !== 'skill') continue;
    const bad = (entry.paths ?? []).filter((p) => /agentops[\/]lanes[\/][^\/]+[\/]migration-cli[\/]input-copy/i.test(String(p)));
    if (bad.length) out.push({ id: entry.id, paths: bad });
  }
  return out;
}

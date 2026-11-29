// Bundles the hologram renderer for the overlay page: node bundle.mjs <outdir> [build stamp]
// One ES module (holo.js) plus chunks for what loads on demand (physics, globe, KaTeX), the Draco decoder shipped
// beside it (never fetched from the web), and stamp.json naming the build, which the sidecar checks.
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const [out, stamp = 'dev'] = process.argv.slice(2);
if (!out) { console.error('usage: node bundle.mjs <outdir> [build stamp]'); process.exit(2); }
fs.rmSync(out, { recursive: true, force: true });
await build({
  entryPoints: [path.join(here, 'src', 'index.ts')],
  outdir: out, entryNames: 'holo', chunkNames: 'chunks/[name]-[hash]',
  bundle: true, format: 'esm', splitting: true, target: 'chrome120',
  define: { HOLO_BUILD: JSON.stringify(stamp) },
  legalComments: 'none', logLevel: 'warning',
});
const draco = path.join(here, 'node_modules', 'three', 'examples', 'jsm', 'libs', 'draco', 'gltf');
fs.mkdirSync(path.join(out, 'decoders'), { recursive: true });
for (const f of fs.readdirSync(draco)) fs.copyFileSync(path.join(draco, f), path.join(out, 'decoders', f));
fs.writeFileSync(path.join(out, 'stamp.json'), JSON.stringify({ build: stamp, at: new Date().toISOString() }));

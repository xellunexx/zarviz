// Bundles showcase/holo/three-entry.mjs → showcase/holo/three-kit.js using sidecar's esbuild + three.
// Offline, zero-CDN, ready to inject into the sandboxed holographic runtime iframe.
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(here, '../tauri/sidecar');
const require = createRequire(path.join(sidecarDir, 'package.json'));
const esbuild = require('esbuild');

const entry = path.join(here, 'three-entry.mjs');
const outfile = path.join(here, 'three-kit.js');

const res = await esbuild.build({
  entryPoints: [entry],
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2022', 'chrome114', 'safari16'],
  outfile,
  nodePaths: [path.join(sidecarDir, 'node_modules')],
  logLevel: 'warning',
  metafile: true,
});

const outBytes = Object.values(res.metafile.outputs)[0]?.bytes ?? 0;
console.error(`[holo] built three-kit.js (${(outBytes / 1024).toFixed(1)} KB)`);

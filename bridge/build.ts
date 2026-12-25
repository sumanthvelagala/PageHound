/**
 * Bun build script for the daemon standalone binary.
 * Swaps in a no-op sharp stub so the native image-processing library
 * (unused for text-only feature extraction) doesn't break the binary.
 */
import { resolve } from 'node:path';

const stubPath = resolve(import.meta.dir, 'src/stubs/sharp/index.js');

const result = await Bun.build({
  entrypoints: ['src/daemon.mjs'],
  outdir: '../desktop/src-tauri/bin/',
  naming: '[name]',  // daemon.mjs → daemon; rename below
  target: 'bun',
  compile: true,
  plugins: [{
    name: 'sharp-stub',
    setup(build) {
      build.onResolve({ filter: /^sharp$/ }, () => ({ path: stubPath }));
    },
  }],
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

// Rename daemon[.exe] → pagehound-daemon[.exe]
const { renameSync } = await import('node:fs');
const out = result.outputs[0]?.path ?? '';
if (out && !out.match(/pagehound-daemon(\.exe)?$/)) {
  const target = out.replace(/([\\/])daemon(\.exe)?$/, (_, sep, ext) => `${sep}pagehound-daemon${ext ?? ''}`);
  renameSync(out, target);
  console.log('Built:', target);
} else {
  console.log('Built:', out);
}

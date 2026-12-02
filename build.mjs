#!/usr/bin/env node
// Build orchestrator for the DeepSeek Harness Ubuntu arm64 desktop app.
//
//   node build.mjs                     # full pipeline
//   node build.mjs fetch stage         # selected steps, in order
//   node build.mjs pack --no-appimage  # extra args go to the last step
//
// Target release defaults to 24.04; override with DSH_UBUNTU_VERSION.
//
// Steps:
//   extract   official Windows build  -> work/payload      (needs --app-dir / --installer)
//   fetch     upstream artifacts      -> work/cache        (electron, node, cpython, npm)
//   stage     payload + cache         -> dist/stage        (platform swap, shims)
//   finalize  patch + manifests       -> dist/stage        (linux gate, descriptors)
//   python    cpython + wheels        -> dist/stage        (Office skills runtime)
//   pack      dist/stage              -> dist/*.deb, *.AppImage
import process from 'node:process';
import { UBUNTU_LABEL } from './scripts/lib/target.mjs';

const DEFAULT_STEPS = ['fetch', 'stage', 'finalize', 'python', 'pack'];
const STEPS = ['extract', ...DEFAULT_STEPS];

async function main() {
  const argv = process.argv.slice(2);
  const only = argv.filter((a) => !a.startsWith('--'));
  const passthrough = argv.filter((a) => a.startsWith('--'));
  const selected = only.length ? STEPS.filter((s) => only.includes(s)) : DEFAULT_STEPS;
  if (!selected.length) {
    console.error(`unknown steps. available: ${STEPS.join(', ')}`);
    process.exit(2);
  }
  if (only.some((s) => !STEPS.includes(s))) {
    console.error(`unknown step(s): ${only.filter((s) => !STEPS.includes(s)).join(', ')}`);
    process.exit(2);
  }

  console.log(`target: ${UBUNTU_LABEL} arm64`);

  for (const step of selected) {
    const started = Date.now();
    console.log(`\n=== ${step} ===`);
    const mod = await import(`./build/steps/${step === 'pack' ? 'pack' : step}.mjs`);
    if (step === 'pack' && passthrough.includes('--no-appimage')) {
      await mod.run({ skipAppImage: true });
    } else if (step === 'python') {
      mod.run();
    } else if (step === 'extract') {
      // extract.mjs is a CLI that parses its own flags.
      const { spawnSync } = await import('node:child_process');
      const { fileURLToPath } = await import('node:url');
      const script = fileURLToPath(new URL('./build/steps/extract.mjs', import.meta.url));
      const r = spawnSync(process.execPath, [script, ...passthrough], { stdio: 'inherit' });
      if (r.status !== 0) process.exit(r.status ?? 1);
    } else if (typeof mod.run === 'function') {
      await mod.run();
    }
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    console.log(`=== ${step} done (${secs}s) ===`);
  }
  console.log('\nbuild complete');
}

main().catch((err) => {
  console.error(`\nbuild failed: ${err.message}`);
  process.exit(1);
});

#!/usr/bin/env node
// Post-assembly fixes for the Linux-arm64 tree:
//   1. allow `linux` in the shell's mandatory-update platform allowlist
//   2. give the app a real identity (productName) so ~/.config is sane
//   3. rewrite primary-runtime/runtime.json for linux/arm64 + digest
//   4. regenerate dsh/desktop-runtime.json (platform, arch, file hashes)
//   5. mark POSIX shims executable
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ROOT } from './fetch.mjs';

const STAGE = path.join(ROOT, 'dist', 'stage');
const RES = path.join(STAGE, 'resources');
const APP = path.join(RES, 'app');
const DSHDIR = path.join(APP, 'dsh');
const PRIMARY = path.join(RES, 'runtime', 'primary-runtime');

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function walkFiles(root, { skip = new Set() } = {}) {
  const out = [];
  (function walk(dir, rel) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      if (skip.has(childRel)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, childRel);
      else if (ent.isFile()) out.push({ full, rel: childRel });
    }
  })(root, '');
  return out;
}

function isExecutable(file) {
  try { return (fs.statSync(file).mode & 0o111) !== 0; } catch { return false; }
}

// ---------------------------------------------------------------- 1. platform allowlist
function patchShellPlatformGate() {
  const file = path.join(APP, 'lib', 'main.js');
  let src = fs.readFileSync(file, 'utf8');
  // Tolerate whitespace differences between upstream bundles.
  const patched = /!\["win32",\s*"darwin",\s*"linux"\]\.includes\(process\.platform\)/;
  const gate = /!\["win32",\s*"darwin"\]\.includes\(process\.platform\)/;
  if (patched.test(src)) {
    console.log('  main.js: platform gate already patched');
    return;
  }
  if (!gate.test(src)) {
    throw new Error('main.js: platform gate not found — upstream bundle changed');
  }
  src = src.replace(gate, '!["win32", "darwin", "linux"].includes(process.platform)');
  fs.writeFileSync(file, src);
  console.log('  main.js: platform allowlist now accepts linux');
}

// ---------------------------------------------------------------- 2. app identity
function patchAppIdentity() {
  const file = path.join(APP, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
  pkg.productName = 'DeepSeek Harness';
  // The mandatory-update policy is a remote kill-switch pinned to win32/darwin feeds
  // that do not exist for this build; keep the JSON shape but neutralise the policy.
  if ('dshMandatoryUpdatePolicy' in pkg) {
    delete pkg.dshMandatoryUpdatePolicy;
    console.log('  package.json: removed dshMandatoryUpdatePolicy (no linux feed)');
  }
  fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n');
  console.log(`  package.json: productName="${pkg.productName}"`);
}

// ---------------------------------------------------------------- 3. primary runtime manifest
function patchPrimaryRuntime() {
  const file = path.join(PRIMARY, 'runtime.json');
  if (!fs.existsSync(file)) throw new Error(`missing ${file}`);
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  manifest.platform = 'linux';
  manifest.arch = 'arm64';
  // The digest is format-checked only by the host; define it as sha256 over the
  // sorted "<path>:<bytes>:<sha256>" listing so it is reproducible.
  const files = walkFiles(PRIMARY).filter((f) => !f.rel.endsWith('runtime.json'));
  const listing = files
    .map((f) => ({ rel: f.rel, bytes: fs.statSync(f.full).size, digest: sha256(fs.readFileSync(f.full)) }))
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
    .map((f) => `${f.rel}:${f.bytes}:${f.digest}`)
    .join('\n');
  manifest.payloadDigest = sha256(Buffer.from(listing));
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n');
  console.log(`  primary-runtime/runtime.json: linux/arm64, digest over ${files.length} files`);

  // The host requires this directory to exist.
  const nodeModules = path.join(PRIMARY, 'dependencies', 'node', 'node_modules');
  fs.mkdirSync(nodeModules, { recursive: true });

  const nodeBin = path.join(PRIMARY, 'dependencies', 'node', 'bin', 'node');
  if (!fs.existsSync(nodeBin)) throw new Error('primary-runtime node binary missing (run stage)');
  fs.chmodSync(nodeBin, 0o755);
  console.log(`  primary-runtime node: ${(fs.statSync(nodeBin).size / 1048576).toFixed(1)} MiB`);
}

// ---------------------------------------------------------------- 4. desktop runtime descriptor
function regenerateDescriptor() {
  const file = path.join(DSHDIR, 'desktop-runtime.json');
  const previous = JSON.parse(fs.readFileSync(file, 'utf8'));

  const files = walkFiles(DSHDIR, { skip: new Set(['desktop-runtime.json']) })
    .map((f) => ({ path: f.rel, bytes: fs.statSync(f.full).size, sha256: sha256(fs.readFileSync(f.full)), executable: isExecutable(f.full) }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const sharedPackages = previous.sharedPackages.filter((entry) => fs.existsSync(path.join(DSHDIR, entry.path)));

  const descriptor = {
    schemaVersion: previous.schemaVersion ?? 1,
    release: {
      schemaVersion: previous.release?.schemaVersion ?? 1,
      version: previous.release.version,
      hostProtocolVersion: previous.release.hostProtocolVersion,
      nodeVersion: previous.release.nodeVersion,
      pnpmVersion: previous.release.pnpmVersion,
    },
    platform: 'linux',
    arch: 'arm64',
    sharedPackages,
    files,
  };
  fs.writeFileSync(file, JSON.stringify(descriptor) + '\n');
  console.log(`  desktop-runtime.json: linux/arm64, ${files.length} files, ${sharedPackages.length} shared packages`);
}

// ---------------------------------------------------------------- 5. exec bits
function fixExecBits() {
  const targets = [
    path.join(RES, 'runtime', 'bin', 'node'),
    path.join(RES, 'runtime', 'cli', 'bin', 'dsh'),
    path.join(STAGE, 'deepseek-harness'),
    path.join(STAGE, 'chrome-sandbox'),
    path.join(STAGE, 'chrome_crashpad_handler'),
  ];
  for (const t of targets) {
    if (fs.existsSync(t)) { fs.chmodSync(t, 0o755); }
  }
  // Any executable inside the runtime tree that lost its bit.
  for (const f of walkFiles(path.join(RES, 'runtime'))) {
    const base = path.basename(f.rel);
    if (base === 'node' || base === 'dsh' || f.rel.startsWith('office-skills/scripts/') && base.endsWith('.py')) {
      fs.chmodSync(f.full, 0o755);
    }
  }
  console.log('  exec bits set on launchers');
}

export function run() {
  if (!fs.existsSync(STAGE)) throw new Error('dist/stage missing — run stage first');
  console.log('>> finalize');
  patchShellPlatformGate();
  patchAppIdentity();
  patchPrimaryRuntime();
  regenerateDescriptor();
  fixExecBits();
  console.log('finalize done');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { run(); } catch (err) { console.error(`finalize failed: ${err.message}`); process.exit(1); }
}

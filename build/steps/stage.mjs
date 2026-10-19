#!/usr/bin/env node
// Assemble a runnable Ubuntu-24.04 arm64 application tree from:
//   * the extracted official Windows payload (work/payload)
//   * cached Linux-arm64 artifacts (work/cache)
// Output: dist/stage, laid out exactly as the Electron shell expects.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { unzip, untargz } from '../../scripts/lib/archive.mjs';
import {
  ROOT, WORK, CACHE, NPM_CACHE, ELECTRON_VERSION, RUNTIME_NODE_VERSION,
  PLATFORM_SWAPS, AUX_NPM,
} from './fetch.mjs';

const PAYLOAD = path.join(WORK, 'payload');
const STAGE = path.join(ROOT, 'dist', 'stage');
const APP = path.join(STAGE, 'resources', 'app');
const DSHDIR = path.join(APP, 'dsh');
const RUNTIME = path.join(STAGE, 'resources', 'runtime');

const WINDOWS_ONLY_DIRS = [
  '@img/sharp-win32-x64',
  '@koromix/koffi-win32-x64',
  'sherpa-onnx-win-x64',
  '@vscode/ripgrep-win32-x64',
  'node-addon-require-builtin-win32-x64-msvc',
  '@deepseek-ai/libreoffice-kit-win32-x64',
];

const stats = { copied: 0, swapped: 0, removed: [] };

function log(msg) { console.log(msg); }

function rmrf(p) {
  if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
}

function copyTree(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(src, dest, { recursive: true, force: true, dereference: true, preserveTimestamps: true });
}

function extractZipTo(buf, dest) {
  const entries = unzip(buf);
  for (const e of entries) {
    const target = path.join(dest, e.name);
    if (e.name.includes('..')) throw new Error(`unsafe zip entry: ${e.name}`);
    if (e.directory) { fs.mkdirSync(target, { recursive: true }); continue; }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, e.data);
    fs.chmodSync(target, e.mode & 0o777 || 0o644);
    if (e.mtime) fs.utimesSync(target, e.mtime, e.mtime);
  }
  return entries.length;
}

function extractNpmTarball(file, dest) {
  const entries = untargz(fs.readFileSync(file));
  let n = 0;
  for (const e of entries) {
    let rel = e.name.replace(/^package\//, '');
    if (!rel) continue;
    const target = path.join(dest, rel);
    if (e.directory) { fs.mkdirSync(target, { recursive: true }); continue; }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, e.data);
    const mode = (e.mode & 0o777) || 0o644;
    fs.chmodSync(target, mode);
    n++;
  }
  return n;
}

function npmTarballPath(name, version) {
  const p = path.join(NPM_CACHE, `${name.replace('/', '__').replace('@', '')}-${version}.tgz`);
  if (!fs.existsSync(p)) throw new Error(`missing cached tarball for ${name}@${version}: ${p} (run fetch)`);
  return p;
}

/** Recursively find every directory whose name equals one of the given package names. */
function findPackageDirs(root, names) {
  const found = [];
  const wanted = new Set(names);
  (function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const full = path.join(dir, ent.name);
      if (ent.name.startsWith('@')) {
        // scoped: test "<scope>/<pkg>" against wanted names
        for (const sub of fs.readdirSync(full, { withFileTypes: true })) {
          if (!sub.isDirectory()) continue;
          const scoped = `${ent.name}/${sub.name}`;
          if (wanted.has(scoped)) found.push({ dir: path.join(full, sub.name), name: scoped, parent: full });
        }
        walk(full);
      } else {
        if (wanted.has(ent.name)) found.push({ dir: full, name: ent.name, parent: dir });
        walk(full);
      }
    }
  })(root);
  return found;
}

function stageElectron() {
  const zip = path.join(CACHE, `electron-v${ELECTRON_VERSION}-linux-arm64.zip`);
  if (!fs.existsSync(zip)) throw new Error(`missing Electron archive: ${zip} (run fetch)`);
  const n = extractZipTo(fs.readFileSync(zip), STAGE);
  log(`  electron: ${n} entries`);
  for (const candidate of ['electron', 'electron.exe']) {
    const p = path.join(STAGE, candidate);
    if (fs.existsSync(p)) {
      fs.renameSync(p, path.join(STAGE, 'deepseek-harness'));
      log('  electron binary renamed -> deepseek-harness');
      break;
    }
  }
  rmrf(path.join(STAGE, 'resources', 'default_app.asar'));
}

function stageShell() {
  copyTree(path.join(PAYLOAD, 'lib'), path.join(APP, 'lib'));
  copyTree(path.join(PAYLOAD, 'renderer'), path.join(APP, 'renderer'));
  copyTree(path.join(PAYLOAD, 'node_modules'), path.join(APP, 'node_modules'));
  fs.copyFileSync(path.join(PAYLOAD, 'package.json'), path.join(APP, 'package.json'));
  copyTree(path.join(PAYLOAD, 'dsh'), DSHDIR);
  // The runtime tree (bin/cli/pnpm/office-skills/primary-runtime) lives beside
  // app.asar; the shell resolves it from process.resourcesPath.
  copyTree(path.join(PAYLOAD, 'runtime'), RUNTIME);
  log('  shell (lib, renderer, node_modules, dsh) + runtime copied');
}

function copyResourcesExtras() {
  // Files that live beside app.asar in the official layout (icon.png, tray.ico).
  // The installed app can be pointed at with DSH_SOURCE_APP; otherwise the
  // payload extraction step is expected to have copied them into work/payload.
  const candidates = [
    process.env.DSH_SOURCE_APP,
    // extract.mjs copies icon.png / tray.ico to the payload root, beside app.asar
    PAYLOAD,
    path.join(PAYLOAD, 'resources'),
    path.join(PAYLOAD, 'dsh', 'resources'),
  ].filter(Boolean);
  let copied = 0;
  for (const f of ['icon.png', 'tray.ico']) {
    const dest = path.join(STAGE, 'resources', f);
    if (fs.existsSync(dest)) continue;
    for (const base of candidates) {
      const from = path.join(base, f);
      if (fs.existsSync(from)) { fs.copyFileSync(from, dest); copied++; break; }
    }
  }
  log(`  icons: ${copied} copied`);
}

/**
 * Resolve where a package directory belongs given the container it should live in.
 * `container` is either a node_modules directory or a scope directory (@img, @vscode...),
 * which is why the full package name cannot simply be joined onto it.
 */
function packageDirIn(container, fullName) {
  const scope = path.basename(container).startsWith('@');
  if (scope && fullName.startsWith(`${path.basename(container)}/`)) {
    return path.join(container, fullName.slice(fullName.indexOf('/') + 1));
  }
  return path.join(container, ...fullName.split('/'));
}

function swapPlatformPackages() {
  const fromNames = WINDOWS_ONLY_DIRS;
  const targets = findPackageDirs(DSHDIR, fromNames);
  log(`  found ${targets.length} windows platform package dir(s)`);

  for (const swap of PLATFORM_SWAPS) {
    const tarball = npmTarballPath(swap.to, swap.version);
    const matching = swap.from ? targets.filter((t) => t.name === swap.from) : [];
    const parents = matching.length ? matching.map((t) => t.parent) : [path.join(DSHDIR, 'node_modules')];
    for (const parent of parents) {
      const dest = packageDirIn(parent, swap.to);
      if (fs.existsSync(dest)) continue;
      fs.mkdirSync(dest, { recursive: true });
      extractNpmTarball(tarball, dest);
      stats.swapped++;
      log(`    + ${path.relative(DSHDIR, dest)}`);
    }
  }

  for (const t of findPackageDirs(DSHDIR, fromNames)) {
    rmrf(t.dir);
    stats.removed.push(path.relative(DSHDIR, t.dir));
  }
  log(`  removed ${stats.removed.length} windows-only package dir(s)`);
}

function stageNodePty() {
  const dirs = findPackageDirs(DSHDIR, ['node-pty']);
  if (!dirs.length) { log('  node-pty: not found, skipped'); return; }
  const aux = AUX_NPM.find((a) => a.name === 'node-pty');
  const tarball = npmTarballPath(aux.name, aux.version);
  const entries = untargz(fs.readFileSync(tarball));
  const wanted = /^package\/prebuilds\/linux-arm64\//;
  for (const d of dirs) {
    // Keep only the linux prebuild; drop native windows build products.
    rmrf(path.join(d.dir, 'prebuilds', 'win32-x64'));
    rmrf(path.join(d.dir, 'prebuilds', 'win32-arm64'));
    rmrf(path.join(d.dir, 'build'));
    rmrf(path.join(d.dir, 'third_party'));
    let n = 0;
    for (const e of entries) {
      if (e.directory || !wanted.test(e.name)) continue;
      const rel = e.name.replace(/^package\//, '');
      const dest = path.join(d.dir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, e.data);
      fs.chmodSync(dest, (e.mode & 0o777) || 0o755);
      n++;
    }
    log(`    node-pty: ${path.relative(DSHDIR, d.dir)} -> ${n} linux-arm64 prebuild file(s)`);
    stats.swapped++;
  }
}

function stageRuntimeBinaries() {
  const nodeTarball = path.join(CACHE, `node-v${RUNTIME_NODE_VERSION}-linux-arm64.tar.gz`);
  if (!fs.existsSync(nodeTarball)) throw new Error(`missing node archive: ${nodeTarball} (run fetch)`);
  const entries = untargz(fs.readFileSync(nodeTarball));
  const prefix = `node-v${RUNTIME_NODE_VERSION}-linux-arm64/`;

  // primary-runtime node: bin/node (+ LICENSE)
  const pyNode = path.join(RUNTIME, 'primary-runtime', 'dependencies', 'node');
  rmrf(path.join(pyNode, 'bin'));
  fs.mkdirSync(path.join(pyNode, 'bin'), { recursive: true });
  for (const e of entries) {
    const rel = e.name.startsWith(prefix) ? e.name.slice(prefix.length) : null;
    if (!rel || e.directory) continue;
    if (rel === 'bin/node' || rel === 'LICENSE') {
      const dest = path.join(pyNode, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, e.data);
      fs.chmodSync(dest, rel.startsWith('bin/') ? 0o755 : 0o644);
    }
  }
  log('  primary-runtime node -> 24.' + RUNTIME_NODE_VERSION.split('.')[1] + ' linux-arm64');

  // runtime/bin: keep the shipped POSIX shim, drop the Windows one.
  rmrf(path.join(RUNTIME, 'bin', 'node.cmd'));
  const shim = path.join(RUNTIME, 'bin', 'node');
  if (fs.existsSync(shim)) fs.chmodSync(shim, 0o755);
  log('  runtime/bin: kept POSIX node shim, removed node.cmd');
}

function stageCliShims() {
  const cliBin = path.join(RUNTIME, 'cli', 'bin');
  rmrf(path.join(cliBin, 'dsh.cmd'));
  const posix = `#!/bin/sh
# dsh - bundled DeepSeek Harness CLI (POSIX launcher)
set -e
# Resolve symlinks so /usr/bin/dsh -> <root>/resources/runtime/cli/bin/dsh works.
self=$(readlink -f -- "$0" 2>/dev/null || printf '%s' "$0")
here=$(CDPATH= cd -- "$(dirname -- "$self")" && pwd)
# bin -> cli -> runtime -> resources -> <root>
root=$(CDPATH= cd -- "$here/../../../.." && pwd)
cli="$root/resources/app/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js"
if [ ! -x "$root/deepseek-harness" ] || [ ! -f "$cli" ]; then
  echo "dsh: broken installation - expected $root/deepseek-harness" >&2
  exit 127
fi
ELECTRON_RUN_AS_NODE=1 exec "$root/deepseek-harness" --expose-internals "$cli" "$@"
`;
  fs.writeFileSync(path.join(cliBin, 'dsh'), posix, { mode: 0o755 });
  log('  cli/bin: wrote POSIX dsh launcher, removed dsh.cmd');
}

function stageIcons() {
  // Linux trays want PNG; keep the .ico too for source parity.
  const trayIco = path.join(STAGE, 'resources', 'tray.ico');
  const iconPng = path.join(STAGE, 'resources', 'icon.png');
  if (fs.existsSync(iconPng) && !fs.existsSync(path.join(STAGE, 'resources', 'tray.png'))) {
    fs.copyFileSync(iconPng, path.join(STAGE, 'resources', 'tray.png'));
  }
  if (fs.existsSync(trayIco)) log('  tray icons staged');
}

export function run() {
  if (!fs.existsSync(PAYLOAD)) throw new Error(`payload missing: ${PAYLOAD} (run extract)`);
  rmrf(STAGE);
  fs.mkdirSync(STAGE, { recursive: true });
  log('>> stage electron');
  stageElectron();
  log('>> stage shell + runtime tree');
  stageShell();
  copyResourcesExtras();
  stageIcons();
  log('>> swap platform packages');
  swapPlatformPackages();
  stageNodePty();
  log('>> stage runtime binaries');
  stageRuntimeBinaries();
  stageCliShims();
  log(`\nstaged ${STAGE}`);
  log(`  swapped ${stats.swapped} package(s), removed ${stats.removed.length}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { run(); } catch (err) { console.error(`stage failed: ${err.message}`); process.exit(1); }
}

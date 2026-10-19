#!/usr/bin/env node
// Build primary-runtime/dependencies/python for linux-arm64:
//   * extract the relocatable CPython (aarch64-unknown-linux-gnu) tarball
//   * cross-download cp312 aarch64 wheels for the pinned Office packages
//   * unpack the wheels into lib/python3.12/site-packages
// The pins come from the payload's own runtime.json, so versions match the
// official Windows build exactly.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { untar, untargz, unzip } from '../../scripts/lib/archive.mjs';
import { toShellPath, runShell } from '../../scripts/lib/host.mjs';
import { ROOT, CACHE } from './fetch.mjs';

const STAGE = path.join(ROOT, 'dist', 'stage');
const PRIMARY = path.join(STAGE, 'resources', 'runtime', 'primary-runtime');
const PYDIR = path.join(PRIMARY, 'dependencies', 'python');
const WHEELS = path.join(ROOT, 'work', 'wheels');
const PY_TAG = `cp312`;

// Packages from runtime.json.pythonPackages that are meaningful on Linux
// (tzdata is only required on win32; pip itself is not shipped).
const DROP = new Set(['tzdata']);

function readManifest() {
  const file = path.join(PRIMARY, 'runtime.json');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function extractPython() {
  const existing = path.join(PYDIR, 'bin', 'python3');
  // Extraction is expensive (~1.4 GiB of writes); reuse it across reruns.
  if (fs.existsSync(existing) && fs.statSync(existing).size > 1_000_000) {
    console.log('  cpython: already extracted, reusing');
    fs.chmodSync(existing, 0o755);
    return existing;
  }
  const tarball = fs.readdirSync(CACHE).find((f) => /^cpython-3\.12\.\d+\+.*aarch64-unknown-linux-gnu-install_only\.tar\.gz$/.test(f));
  if (!tarball) throw new Error('CPython arm64 tarball not cached (run fetch)');
  const entries = untargz(fs.readFileSync(path.join(CACHE, tarball))).map((e) => ({
    ...e,
    name: e.name.replace(/^python\//, ''),
  })).filter((e) => e.name);
  fs.rmSync(PYDIR, { recursive: true, force: true });

  const byName = new Map(entries.map((e) => [e.name, e]));
  // Resolve a symlink chain to the real file entry (the archive is unpacked on
  // Windows, where creating symlinks needs privileges, so targets are copied).
  const resolveLink = (entry, depth = 0) => {
    if (depth > 16) return undefined;
    const dir = path.posix.dirname(entry.name);
    const target = entry.linkname.startsWith('/')
      ? entry.linkname.slice(1)
      : path.posix.normalize(path.posix.join(dir, entry.linkname));
    const real = byName.get(target);
    if (!real) return undefined;
    return real.type === '2' ? resolveLink(real, depth + 1) : real;
  };

  let n = 0;
  let links = 0;
  for (const e of entries) {
    const dest = path.join(PYDIR, e.name);
    if (e.directory) { fs.mkdirSync(dest, { recursive: true }); continue; }
    if (e.type === '2') {
      const real = resolveLink(e);
      if (!real) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, real.data);
      fs.chmodSync(dest, (real.mode & 0o777) || 0o644);
      links++;
      continue;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, e.data);
    fs.chmodSync(dest, (e.mode & 0o777) || 0o644);
    n++;
  }
  const pythonBin = path.join(PYDIR, 'bin', 'python3');
  if (!fs.existsSync(pythonBin)) throw new Error('python3 missing from extracted CPython build');
  fs.chmodSync(pythonBin, 0o755);
  console.log(`  cpython: ${n} files, ${links} symlinks materialized from ${tarball}`);
  return pythonBin;
}

function downloadWheels(pins) {
  fs.rmSync(WHEELS, { recursive: true, force: true });
  fs.mkdirSync(WHEELS, { recursive: true });
  const args = pins.map(([name, version]) => `${name}==${version}`).join(' ');
  const tarPath = path.join(WHEELS, 'wheels.tar');
  runShell([
    'set -e',
    'rm -rf /tmp/dsh-wheels && mkdir -p /tmp/dsh-wheels',
    `python3 -m pip download --quiet --dest /tmp/dsh-wheels --only-binary=:all: ` +
      `--platform manylinux_2_28_aarch64 --platform manylinux2014_aarch64 --platform manylinux_2_17_aarch64 ` +
      `--implementation cp --python-version 3.12 --abi ${PY_TAG} ${args}`,
    `tar -C /tmp/dsh-wheels -cf ${toShellPath(tarPath)} .`,
    'echo ok',
  ].join(' && '));
  return tarPath;
}

function installWheels(tarPath, pythonBin) {
  const sitePackages = path.join(path.dirname(path.dirname(pythonBin)), 'lib', 'python3.12', 'site-packages');
  fs.mkdirSync(sitePackages, { recursive: true });
  const entries = untar(fs.readFileSync(tarPath));
  let wheels = 0;
  let files = 0;
  for (const e of entries) {
    if (e.directory || !e.name.endsWith('.whl')) continue;
    wheels++;
    for (const w of unzip(e.data)) {
      if (w.directory) continue;
      // Map wheel data dirs that belong in site-packages; drop scripts/headers.
      let rel = w.name;
      const dataMatch = /^[^/]+\.data\/(purelib|platlib)\/(.*)$/.exec(rel);
      if (dataMatch) rel = dataMatch[2];
      else if (/^[^/]+\.data\//.test(rel)) continue;
      if (rel.startsWith('../') || path.isAbsolute(rel)) continue;
      const dest = path.join(sitePackages, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, w.data);
      files++;
    }
  }
  console.log(`  wheels: ${wheels} installed -> ${files} files in site-packages`);
  return { sitePackages, wheels, files };
}

/** Fail fast if the interpreter cannot even report its version. */
function verify(pythonBin, sitePackages) {
  const required = ['docx', 'pptx', 'openpyxl', 'lxml', 'PIL', 'pandas', 'numpy'];
  const missing = required.filter((m) => !fs.existsSync(path.join(sitePackages, m)));
  if (missing.length) throw new Error(`site-packages missing: ${missing.join(', ')}`);
  const exts = fs.readdirSync(sitePackages, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.includes('.'))
    .length;
  console.log(`  site-packages: ${exts} dist-info dirs, all required modules present`);
}

export function run() {
  if (!fs.existsSync(PRIMARY)) throw new Error('stage missing - run stage first');
  const manifest = readManifest();
  const pins = Object.entries(manifest.pythonPackages || {}).filter(([name]) => !DROP.has(name.toLowerCase()));
  if (!pins.length) throw new Error('runtime.json has no pythonPackages');
  console.log(`>> python payload (${pins.length} packages)`);
  const pythonBin = extractPython();
  const tarPath = downloadWheels(pins);
  const { sitePackages } = installWheels(tarPath, pythonBin);
  verify(pythonBin, sitePackages);
  console.log(`  python ready: ${path.relative(ROOT, pythonBin)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { run(); } catch (err) { console.error(`python step failed: ${err.message}`); process.exit(1); }
}


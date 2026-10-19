#!/usr/bin/env node
// Download every external artifact the Ubuntu-arm64 build needs, into work/cache,
// and record URLs + hashes in work/deps.lock.json so rebuilds are reproducible.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const WORK = path.join(ROOT, 'work');
export const CACHE = path.join(WORK, 'cache');
export const NPM_CACHE = path.join(CACHE, 'npm');
export const LOCK = path.join(WORK, 'deps.lock.json');

export const PAYLOAD = path.join(WORK, 'payload');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; }
}
function readTrimmed(file) {
  try { return fs.readFileSync(file, 'utf8').trim(); } catch { return undefined; }
}

const DSH_NM = path.join(PAYLOAD, 'dsh', 'node_modules');
const dshPkg = (name) => readJson(path.join(DSH_NM, name, 'package.json'));
const runtimeJson = () => readJson(path.join(PAYLOAD, 'runtime', 'primary-runtime', 'runtime.json')) ?? {};

// Every version is derived from the extracted payload, so a new official build
// with newer Electron / platform packages needs no code change here. The
// fallbacks only apply before `extract` has run.
export const ELECTRON_VERSION = readTrimmed(path.join(PAYLOAD, 'version')) || '44.0.0';
export const RUNTIME_NODE_VERSION = runtimeJson().node || '24.21.0'; // primary-runtime node
export const PYTHON_VERSION = runtimeJson().python || '3.12.14';

/**
 * Pick the Linux package version, preferring the host package's own pin (which
 * lists every platform) and falling back to the Windows package's version.
 */
function pickVersion({ linuxPkg, hostPkg, winPkg, fallback }) {
  const pinned = hostPkg ? dshPkg(hostPkg)?.optionalDependencies?.[linuxPkg] : undefined;
  if (pinned) return pinned;
  const mirrored = winPkg ? dshPkg(winPkg)?.version : undefined;
  if (mirrored) return mirrored;
  return fallback;
}

// Platform packages that replace their Windows counterparts inside dsh/node_modules.
// `from` is the Windows package shipped by the official build; `to` is the Linux-arm64 one.
const BASE_PLATFORM_SWAPS = [
  {
    from: '@img/sharp-win32-x64',
    to: '@img/sharp-linux-arm64',
    version: pickVersion({ linuxPkg: '@img/sharp-linux-arm64', hostPkg: 'sharp', winPkg: '@img/sharp-win32-x64', fallback: '0.35.5' }),
  },
  {
    // The Windows sharp package bundles libvips, so only sharp itself pins it.
    from: '@img/sharp-win32-x64',
    to: '@img/sharp-libvips-linux-arm64',
    version: pickVersion({ linuxPkg: '@img/sharp-libvips-linux-arm64', hostPkg: 'sharp', fallback: '1.3.4' }),
  },
  {
    from: '@koromix/koffi-win32-x64',
    to: '@koromix/koffi-linux-arm64',
    version: pickVersion({ linuxPkg: '@koromix/koffi-linux-arm64', hostPkg: 'koffi', winPkg: '@koromix/koffi-win32-x64', fallback: '3.1.1' }),
  },
  {
    from: 'sherpa-onnx-win-x64',
    to: 'sherpa-onnx-linux-arm64',
    version: pickVersion({ linuxPkg: 'sherpa-onnx-linux-arm64', winPkg: 'sherpa-onnx-win-x64', fallback: '1.13.8' }),
  },
  {
    from: '@vscode/ripgrep-win32-x64',
    to: '@vscode/ripgrep-linux-arm64',
    version: pickVersion({ linuxPkg: '@vscode/ripgrep-linux-arm64', hostPkg: '@vscode/ripgrep', winPkg: '@vscode/ripgrep-win32-x64', fallback: '1.18.0' }),
  },
  {
    from: 'node-addon-require-builtin-win32-x64-msvc',
    to: 'node-addon-require-builtin-linux-arm64-gnu',
    version: pickVersion({ linuxPkg: 'node-addon-require-builtin-linux-arm64-gnu', hostPkg: 'node-addon-require-builtin', winPkg: 'node-addon-require-builtin-win32-x64-msvc', fallback: '0.1.6' }),
  },
  {
    // Extra engine: the Windows build ships LibreOffice natively; Linux resolves WASM.
    from: null,
    to: '@deepseek-ai/libreoffice-kit-wasm',
    version: pickVersion({ linuxPkg: '@deepseek-ai/libreoffice-kit-wasm', hostPkg: '@deepseek-ai/libreoffice-kit', fallback: '0.1.1' }),
  },
];

/**
 * Find Linux-arm64 platform packages the Windows build never installed.
 *
 * Packages that ship native code declare every platform build under
 * optionalDependencies; npm silently skips the ones that do not match the
 * installer's platform, so a package like @deepseek-ai/node-addon-system
 * (Landlock + POSIX flock) ships on Windows with *no* platform package at all.
 * The repack has to fetch those explicitly or the runtime dies at require().
 */
function discoverLinuxPlatformPackages(known) {
  if (!fs.existsSync(PAYLOAD)) return [];

  const wanted = new Map(); // package name -> pinned version (may be undefined)
  const installed = new Set();

  const visit = (dir, depth) => {
    if (depth > 8) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.name.startsWith('@')) { visit(full, depth + 1); continue; } // scope dir
      const manifest = path.join(full, 'package.json');
      let pkg;
      if (fs.existsSync(manifest)) {
        pkg = readJson(manifest);
        if (pkg?.name) {
          installed.add(pkg.name);
          for (const [dep, range] of Object.entries(pkg.optionalDependencies ?? {})) {
            if (!/linux-arm64/.test(dep)) continue;
            if (!wanted.has(dep)) wanted.set(dep, exactVersion(range));
          }
        }
      }
      // only nested dependency trees matter, not lib/ or assets/
      if (pkg) visit(path.join(full, 'node_modules'), depth + 1);
    }
  };

  // only walk the dependency trees, not the 1.2 GiB of assets
  visit(path.join(PAYLOAD, 'dsh', 'node_modules'), 0);
  visit(path.join(PAYLOAD, 'node_modules'), 0);

  const extra = [];
  for (const [name, version] of wanted) {
    if (installed.has(name)) continue; // already shipped by the official build
    if (known.some((s) => s.to === name)) continue; // handled by an explicit swap
    extra.push({ from: null, to: name, version });
  }
  return extra;
}

/** `~0.1.2` -> `0.1.2`; returns undefined for ranges we cannot pin. */
function exactVersion(range) {
  const stripped = String(range ?? '').trim().replace(/^[\^~>=<\s]+/, '');
  return /^\d+\.\d+\.\d+/.test(stripped) ? stripped : undefined;
}

export const PLATFORM_SWAPS = [...BASE_PLATFORM_SWAPS, ...discoverLinuxPlatformPackages(BASE_PLATFORM_SWAPS)];

// Packages already in the payload that need their other-platform prebuilds too.
export const AUX_NPM = [
  { name: 'node-pty', version: dshPkg('node-pty')?.version ?? '1.2.0-beta.15' },
];

const REGISTRY = 'https://registry.npmjs.org';

export function npmSpec(name, version) {
  return { name, version };
}

function encodeName(name) {
  return name.startsWith('@') ? name.replace('/', '%2f') : name;
}

async function download(url, dest, { retries = 3 } = {}) {
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return { cached: true, sha256: sha256File(dest) };
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  try { fs.rmSync(tmp, { force: true }); } catch {}

  // Node's fetch stalls against GitHub's release CDN on some networks; curl does not.
  // Prefer curl when present (every target platform has it), fall back to fetch.
  const useCurl = process.env.DSH_FETCH_NO_CURL !== '1' && hasCommand('curl');
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      if (useCurl) {
        const res = spawnSync('curl', ['-L', '--fail', '--silent', '--show-error', '--retry', '2', '-o', tmp, url], { stdio: 'pipe' });
        if (res.status !== 0) throw new Error(`curl exit ${res.status}: ${String(res.stderr || '').trim().slice(0, 200)}`);
      } else {
        await fetchToFile(url, tmp);
      }
      const bytes = fs.statSync(tmp).size;
      if (bytes === 0) throw new Error('empty response body');
      const sha256 = sha256File(tmp);
      fs.renameSync(tmp, dest);
      return { cached: false, bytes, sha256 };
    } catch (err) {
      lastErr = err;
      try { fs.rmSync(tmp, { force: true }); } catch {}
      console.warn(`  retry ${attempt}/${retries}: ${url} (${err.message})`);
      await new Promise((r) => setTimeout(r, 800 * attempt));
    }
  }
  throw lastErr;
}

function hasCommand(cmd) {
  const probe = spawnSync(cmd, ['--version'], { stdio: 'ignore' });
  return probe.status === 0;
}

async function fetchToFile(url, dest) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const out = fs.openSync(dest, 'w');
  try {
    for await (const chunk of res.body) fs.writeSync(out, Buffer.from(chunk));
  } finally {
    fs.closeSync(out);
  }
}

export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

async function npmMeta(name, version) {
  const r = await fetch(`${REGISTRY}/${encodeName(name)}/${version}`);
  if (!r.ok) throw new Error(`${name}@${version}: HTTP ${r.status}`);
  return r.json();
}

function tarName(name, version) {
  return path.join(NPM_CACHE, `${name.replace('/', '__').replace('@', '')}-${version}.tgz`);
}

async function findPythonAsset() {
  const r = await fetch('https://api.github.com/repos/astral-sh/python-build-standalone/releases?per_page=15', {
    headers: { 'user-agent': 'dsh-ubuntu-arm64-build' },
  });
  if (!r.ok) throw new Error(`python-build-standalone API: HTTP ${r.status}`);
  const releases = await r.json();
  const re = new RegExp(`^cpython-${PYTHON_VERSION.replace(/\./g, '\\.')}\\+.*aarch64-unknown-linux-gnu-install_only\\.tar\\.gz$`);
  for (const rel of releases) {
    for (const asset of rel.assets || []) {
      if (re.test(asset.name)) {
        return { name: asset.name, url: asset.browser_download_url, size: asset.size, tag: rel.tag_name };
      }
    }
  }
  throw new Error(`no python-build-standalone asset for ${PYTHON_VERSION} aarch64-unknown-linux-gnu`);
}

async function main() {
  fs.mkdirSync(NPM_CACHE, { recursive: true });
  // Guard against two builders racing over the same .part files.
  const lockFile = path.join(WORK, '.fetch.lock');
  fs.mkdirSync(WORK, { recursive: true });
  if (fs.existsSync(lockFile)) {
    const pid = Number(fs.readFileSync(lockFile, 'utf8').trim());
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch {}
    if (alive) throw new Error(`another fetch is running (pid ${pid}); remove ${lockFile} if that is stale`);
  }
  fs.writeFileSync(lockFile, String(process.pid));
  try {
    await runFetch();
  } finally {
    fs.rmSync(lockFile, { force: true });
  }
}

async function runFetch() {
  const lock = fs.existsSync(LOCK) ? JSON.parse(fs.readFileSync(LOCK, 'utf8')) : { artifacts: {}, npm: {} };

  console.log(`>> Electron ${ELECTRON_VERSION} (linux-arm64)`);
  const electronUrl = `https://github.com/electron/electron/releases/download/v${ELECTRON_VERSION}/electron-v${ELECTRON_VERSION}-linux-arm64.zip`;
  const electronDest = path.join(CACHE, `electron-v${ELECTRON_VERSION}-linux-arm64.zip`);
  let info = await download(electronUrl, electronDest);
  lock.artifacts.electron = { url: electronUrl, file: path.relative(ROOT, electronDest), sha256: info.sha256 };
  console.log(`   ${info.cached ? 'cached' : 'downloaded'} ${info.sha256.slice(0, 16)}…`);

  console.log(`>> Node ${RUNTIME_NODE_VERSION} (linux-arm64)`);
  const nodeUrl = `https://nodejs.org/dist/v${RUNTIME_NODE_VERSION}/node-v${RUNTIME_NODE_VERSION}-linux-arm64.tar.gz`;
  const nodeDest = path.join(CACHE, `node-v${RUNTIME_NODE_VERSION}-linux-arm64.tar.gz`);
  info = await download(nodeUrl, nodeDest);
  lock.artifacts.node = { url: nodeUrl, file: path.relative(ROOT, nodeDest), sha256: info.sha256 };
  console.log(`   ${info.cached ? 'cached' : 'downloaded'} ${info.sha256.slice(0, 16)}…`);

  if (process.env.DSH_SKIP_PYTHON === '1') {
    console.log(`>> CPython ${PYTHON_VERSION} skipped (DSH_SKIP_PYTHON=1)`);
  } else {
    console.log(`>> CPython ${PYTHON_VERSION} (aarch64-unknown-linux-gnu, standalone)`);
    const py = await findPythonAsset();
    const pyDest = path.join(CACHE, py.name);
    info = await download(py.url, pyDest);
    lock.artifacts.python = { url: py.url, file: path.relative(ROOT, pyDest), sha256: info.sha256, tag: py.tag };
    console.log(`   ${info.cached ? 'cached' : 'downloaded'} ${py.name} ${info.sha256.slice(0, 16)}…`);
  }

  console.log('>> npm platform packages');
  for (const swap of [...PLATFORM_SWAPS, ...AUX_NPM]) {
    const pkgName = swap.to ?? swap.name;
    const meta = await npmMeta(pkgName, swap.version);
    const dest = tarName(pkgName, swap.version);
    const r = await fetch(meta.dist.tarball, { redirect: 'follow' });
    if (!r.ok) throw new Error(`${pkgName}: tarball HTTP ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
    const digest = crypto.createHash('sha512').update(buf).digest('base64');
    if (meta.dist.integrity && meta.dist.integrity !== `sha512-${digest}`) {
      throw new Error(`${pkgName}: integrity mismatch (registry ${meta.dist.integrity})`);
    }
    lock.npm[`${pkgName}@${swap.version}`] = { tarball: meta.dist.tarball, integrity: meta.dist.integrity, file: path.relative(ROOT, dest) };
    console.log(`   ${pkgName}@${swap.version} ok (${(buf.length / 1024).toFixed(0)} KiB)`);
  }

  console.log('>> AppImage tooling');
  const tools = [
    {
      key: 'appimagetool',
      url: 'https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage',
      file: path.join(CACHE, 'tools', 'appimagetool-x86_64.AppImage'),
    },
    {
      key: 'appimageRuntime',
      url: 'https://github.com/AppImage/type2-runtime/releases/download/continuous/runtime-aarch64',
      file: path.join(CACHE, 'tools', 'runtime-aarch64'),
    },
  ];
  for (const t of tools) {
    try {
      const r = await download(t.url, t.file);
      lock.artifacts[t.key] = { url: t.url, file: path.relative(ROOT, t.file), sha256: r.sha256 };
      console.log(`   ${path.basename(t.file)} ok ${r.sha256.slice(0, 16)}…`);
    } catch (err) {
      // AppImage tooling is optional; the deb still builds.
      console.warn(`   ${t.key} unavailable (${err.message}) — AppImage will be skipped`);
    }
  }

  lock.generated = new Date().toISOString();
  fs.writeFileSync(LOCK, JSON.stringify(lock, null, 2) + '\n');
  console.log(`\nlock written: ${path.relative(ROOT, LOCK)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`fetch failed: ${err.message}`);
    process.exit(1);
  });
}

#!/usr/bin/env node
// Extract the official Windows build into work/payload.
//
// The desktop shell is MIT-licensed but its source is not published; the only
// distributable carrier of the app's JavaScript is an installed copy or the
// NSIS installer. Point this step at one of them:
//
//   node build/steps/extract.mjs --app-dir "C:\...\Programs\DeepSeek Harness"
//   node build/steps/extract.mjs --installer ..\DeepSeek-Harness-Setup.exe
//
// An installer is unpacked with 7-Zip when available; otherwise install it and
// use --app-dir.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ROOT, WORK } from './fetch.mjs';

const PAYLOAD = path.join(WORK, 'payload');
const INSTALLER_TOPICS = /\.(asar|exe|dll|so|dylib|node|sh|cmd|ps1|py|json|js|cjs|mjs|md)$/i;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) out[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return out;
}

function resolveAppDir(args) {
  if (args['app-dir']) {
    const dir = path.resolve(args['app-dir']);
    if (!fs.existsSync(path.join(dir, 'resources', 'app.asar'))) {
      throw new Error(`${dir} does not look like an installed DeepSeek Harness (no resources/app.asar)`);
    }
    return dir;
  }
  if (args.url || args.installer) {
    const installers = args.url ? [downloadInstaller(args.url)] : [path.resolve(args.installer)];
    validateInstallers(installers);
    const target = path.join(WORK, 'installer-unpacked');
    fs.rmSync(target, { recursive: true, force: true });
    unpackInstaller(installers, target);
    return target;
  }
  throw new Error('pass --app-dir <installed app>, --installer <setup.exe>, or --url <installer url>');
}

/** Fetch the official Windows installer (curl is available on Windows and Linux). */
function downloadInstaller(url) {
  const name = path.basename(new URL(url).pathname) || 'deepseek-harness-setup.exe';
  const dest = path.join(WORK, 'installer', name);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 1_000_000) {
    console.log(`installer: using cached ${name} (${(fs.statSync(dest).size / 1048576).toFixed(0)} MiB)`);
    return dest;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  console.log(`installer: downloading ${url}`);
  const r = spawnSync('curl', ['-L', '--fail', '--show-error', '--retry', '3', '--retry-delay', '3', '-o', dest, url], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`installer download failed (curl exit ${r.status})`);
  return dest;
}

function validateInstallers(list) {
  for (const file of list) {
    if (!fs.existsSync(file)) throw new Error(`installer not found: ${file}`);
  }
}

/** Unpack an NSIS installer with 7-Zip (on PATH, or the Windows install location). */
function unpackInstaller(installers, target) {
  // Newer 7-Zip first: p7zip 16.02 cannot read the NSIS-3 Unicode packages
  // electron-builder produces (`Data Error` on the uninstaller stub).
  const candidates = [
    '7zz',
    '7z',
    '7za',
    'C:\\Program Files\\7-Zip\\7z.exe',
    'C:\\Program Files (x86)\\7-Zip\\7z.exe',
  ];
  const sevenZip = candidates.find((c) => {
    const r = spawnSync(c, ['i'], { stdio: 'ignore' });
    return r.status === 0;
  });
  if (!sevenZip) throw new Error('7-Zip not found (apt install 7zip / p7zip-full); or use --app-dir');
  for (const file of installers) {
    const r = spawnSync(sevenZip, ['x', '-y', `-o${target}`, file], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`7z failed on ${file}: ${r.stdout}${r.stderr}`);

    // electron-builder wraps the installed tree in $PLUGINSDIR/app-64.7z.
    const plugins = path.join(target, '$PLUGINSDIR');
    if (fs.existsSync(plugins)) {
      const inner = fs.readdirSync(plugins).find((n) => /^app-.*\.7z$/i.test(n));
      if (inner) {
        console.log(`  inner archive: ${inner}`);
        const r2 = spawnSync(sevenZip, ['x', '-y', `-o${target}`, path.join(plugins, inner)], { encoding: 'utf8' });
        if (r2.status !== 0) throw new Error(`7z failed on ${inner}: ${r2.stdout}${r2.stderr}`);
      }
      fs.rmSync(plugins, { recursive: true, force: true });
    }
  }
  return target;
}

function run(cmd, args) {
  const r = spawnSync(cmd, args, { stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`${cmd} failed with ${r.status}`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const appDir = resolveAppDir(args);
  const resources = path.join(appDir, 'resources');
  if (!fs.existsSync(path.join(resources, 'app.asar'))) {
    throw new Error(`no app.asar under ${resources}`);
  }
  fs.rmSync(PAYLOAD, { recursive: true, force: true });
  fs.mkdirSync(PAYLOAD, { recursive: true });

  // 1. asar contents (the shell plus the dsh runtime tree)
  run(process.execPath, [path.join(ROOT, 'scripts', 'extract-asar.mjs'), path.join(resources, 'app.asar'), PAYLOAD]);

  // 2. asar.unpacked overlay (native modules, LibreOffice, conpty, ...)
  const unpacked = path.join(resources, 'app.asar.unpacked');
  if (fs.existsSync(unpacked)) {
    fs.cpSync(unpacked, PAYLOAD, { recursive: true, force: true });
    console.log('payload: merged app.asar.unpacked');
  }

  // 3. runtime/ (node shim, cli, pnpm, office-skills, primary-runtime)
  const runtime = path.join(resources, 'runtime');
  if (!fs.existsSync(runtime)) throw new Error(`missing ${runtime}`);
  fs.cpSync(runtime, path.join(PAYLOAD, 'runtime'), { recursive: true, force: true });
  console.log('payload: copied resources/runtime');

  // 4. resources-side files the shell reads (icons, updater config)
  for (const name of ['icon.png', 'tray.ico', 'app-update.yml']) {
    const from = path.join(resources, name);
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(PAYLOAD, name));
  }

  // 5. Electron version marker, kept at the install root of the official build.
  //    fetch.mjs reads it to pick the matching linux-arm64 Electron release.
  const versionFile = path.join(appDir, 'version');
  if (fs.existsSync(versionFile)) fs.copyFileSync(versionFile, path.join(PAYLOAD, 'version'));

  const version = JSON.parse(fs.readFileSync(path.join(PAYLOAD, 'package.json'), 'utf8')).version;
  console.log(`payload ready: ${path.relative(ROOT, PAYLOAD)} (app ${version})`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (err) { console.error(`extract failed: ${err.message}`); process.exit(1); }
}

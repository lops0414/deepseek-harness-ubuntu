#!/usr/bin/env node
// Package dist/stage into Ubuntu-arm64 artifacts:
//   dist/deepseek-harness_<ver>_arm64.deb
//   dist/DeepSeek-Harness-<ver>-arm64.AppImage
//
// File modes and symlinks travel in a tar because the shared Windows volume
// (DrvFs) cannot express Unix permissions; the Linux side unpacks it first.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeTar } from '../../scripts/lib/archive.mjs';
import { toShellPath, runShell, requirePackagingTools } from '../../scripts/lib/host.mjs';
import { UBUNTU_VERSION } from '../../scripts/lib/target.mjs';
import { ROOT } from './fetch.mjs';

const STAGE = path.join(ROOT, 'dist', 'stage');
const PKG = path.join(ROOT, 'dist', 'pkg');
const INSTALL_DIR = '/opt/deepseek-harness';
const APP_ID = 'deepseek-harness';
const APP_NAME = 'DeepSeek Harness';

const DEB_DEPENDS = [
  'libgtk-3-0 | libgtk-3-0t64',
  'libnotify4',
  'libnss3',
  'libxss1',
  'libxtst6',
  'xdg-utils',
  'libatspi2.0-0 | libatspi2.0-0t64',
  'libuuid1',
  'libsecret-1-0',
  'libgbm1',
  'libasound2 | libasound2t64',
  // Direct DT_NEEDED entries the GTK stack does not pull in, but without which
  // the dynamic loader refuses to start the binary.
  'libcups2 | libcups2t64',
  'libudev1',
  'libxkbcommon0',
].join(', ');

const DESKTOP_ENTRY = `[Desktop Entry]
Type=Application
Name=${APP_NAME}
GenericName=AI Coding Agent
Comment=DeepSeek Harness desktop client
Exec=${INSTALL_DIR}/deepseek-harness %U
Icon=${APP_ID}
Terminal=false
Categories=Development;IDE;
Keywords=AI;Agent;Coding;
MimeType=x-scheme-handler/dsh;
StartupNotify=true
StartupWMClass=${APP_ID}
`;

/** AppImage entry point: Exec resolves through AppRun, so it must not be an /opt path. */
const APPIMAGE_DESKTOP = DESKTOP_ENTRY
  .split('\n')
  .map((line) => (line.startsWith('Exec=') ? `Exec=${APP_ID}` : line))
  .join('\n');

const APPARMOR_PROFILE = `# Let the bundled Chromium sandbox create user namespaces on Ubuntu 23.10+
# (kernel.apparmor_restrict_unprivileged_userns=1).
abi <abi/4.0>,
include <tunables/global>

profile ${APP_ID} ${INSTALL_DIR}/deepseek-harness flags=(unconfined) {
  userns,
  include if exists <local/${APP_ID}>
}
`;

const POSTINST = `#!/bin/sh
set -e
# Chromium's SUID sandbox helper must be root-owned and 4755, otherwise the app
# refuses to start on kernels that restrict unprivileged user namespaces.
if [ -f ${INSTALL_DIR}/chrome-sandbox ]; then
  chown root:root ${INSTALL_DIR}/chrome-sandbox || true
  chmod 4755 ${INSTALL_DIR}/chrome-sandbox || true
fi
if [ -d /usr/share/icons/hicolor ] && command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
fi
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database -q /usr/share/applications || true
fi
if command -v apparmor_parser >/dev/null 2>&1 && [ -f /etc/apparmor.d/${APP_ID} ]; then
  apparmor_parser -r -W /etc/apparmor.d/${APP_ID} || true
fi
exit 0
`;

const POSTRM = `#!/bin/sh
set -e
if [ -d /usr/share/icons/hicolor ] && command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
fi
exit 0
`;

const APPRUN = `#!/bin/sh
# AppImage launcher for DeepSeek Harness (Ubuntu arm64).
HERE=$(dirname "$(readlink -f "$0")")
export DSH_APPIMAGE=1
ROOT="$HERE/usr/lib/${APP_ID}"
SANDBOX_ARGS=""
# Inside an AppImage the SUID helper cannot be setuid, so rely on the user
# namespace sandbox; only disable it when the kernel forbids that.
if [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = "1" ] \\
   && [ ! -f "/etc/apparmor.d/${APP_ID}" ]; then
  SANDBOX_ARGS="--no-sandbox"
  echo "deepseek-harness: unprivileged user namespaces are restricted; starting with --no-sandbox." >&2
  echo "deepseek-harness: install the .deb package for a sandboxed desktop app." >&2
fi
exec "$ROOT/${APP_ID}" $SANDBOX_ARGS "$@"
`;

function readVersion() {
  const pkg = JSON.parse(fs.readFileSync(path.join(STAGE, 'resources', 'app', 'package.json'), 'utf8'));
  return pkg.version;
}

/** Debian version: pre-release segments use '~' so rc sorts before final. */
function debVersion(v) {
  return v.replace(/-/g, '~');
}

/** Paths that must be executable on Linux (Windows volumes always report 0644). */
const EXECUTABLE = [
  /^deepseek-harness$/,
  /^chrome-sandbox$/,
  /^chrome_crashpad_handler$/,
  /^vk_swiftshader_icd\.json$/,
  /^resources\/runtime\/cli\/bin\/dsh$/,
  /^resources\/runtime\/bin\/node$/,
  /^resources\/runtime\/primary-runtime\/dependencies\/node\/bin\/node$/,
  /^resources\/runtime\/primary-runtime\/dependencies\/python\/bin\/[^/]+$/,
  /^resources\/app\/dsh\/node_modules\/\.bin\/[^/]+$/,
  /\/node_modules\/\.bin\/[^/]+$/,
  // Any extension-less file directly under a `bin/` directory is a program:
  // ripgrep's `bin/rg`, the Landlock launcher `bin/landlock-run`, node, python3.
  // Shared libraries in the same tree always carry an extension (.node/.so).
  /(?:^|\/)bin\/[^./]+$/,
];
const SHARED_LIBRARY = /\.so(\.[0-9.]+)?$/;

function payloadMode(rel, fallback) {
  if (EXECUTABLE.some((re) => re.test(rel))) return 0o755;
  if (SHARED_LIBRARY.test(rel)) return 0o755;
  return fallback;
}

function collect(root, tarBase, modeFor) {
  const entries = [];
  (function walk(dir, rel) {
    const names = fs.readdirSync(dir, { withFileTypes: true }).map((e) => e.name).sort();
    for (const name of names) {
      const full = path.join(dir, name);
      const childRel = rel ? `${rel}/${name}` : name;
      const tarName = path.posix.join(tarBase, childRel);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        entries.push({ name: tarName, type: '2', linkname: fs.readlinkSync(full), mode: 0o777 });
      } else if (stat.isDirectory()) {
        entries.push({ name: `${tarName}/`, directory: true, mode: 0o755 });
        walk(full, childRel);
      } else if (stat.isFile()) {
        const disk = (stat.mode & 0o777) || 0o644;
        entries.push({
          name: tarName,
          mode: modeFor ? modeFor(childRel, disk) : disk,
          // Lazy read keeps a multi-hundred-megabyte payload out of memory.
          read: () => fs.readFileSync(full),
        });
      }
    }
  })(root, '');
  return entries;
}

function installSizeKb(dir) {
  let total = 0;
  (function walk(d) {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile()) total += fs.lstatSync(p).size;
    }
  })(dir);
  return Math.ceil(total / 1024);
}

function buildDebRoot(version) {
  const root = path.join(PKG, 'deb-root');
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(path.join(root, 'DEBIAN'), { recursive: true });

  const binDir = path.join(root, 'usr', 'bin');
  const appsDir = path.join(root, 'usr', 'share', 'applications');
  const iconDir = path.join(root, 'usr', 'share', 'icons', 'hicolor', '256x256', 'apps');
  const apparmorDir = path.join(root, 'etc', 'apparmor.d');
  for (const d of [binDir, appsDir, iconDir, apparmorDir]) fs.mkdirSync(d, { recursive: true });

  fs.writeFileSync(path.join(appsDir, `${APP_ID}.desktop`), DESKTOP_ENTRY);
  fs.writeFileSync(path.join(apparmorDir, APP_ID), APPARMOR_PROFILE);

  const icon = path.join(STAGE, 'resources', 'icon.png');
  if (!fs.existsSync(icon)) throw new Error('missing stage icon (icon.png)');
  fs.copyFileSync(icon, path.join(iconDir, `${APP_ID}.png`));

  // Windows cannot create symlinks without privileges, so the /usr/bin entries
  // are emitted straight into the archive instead of onto disk.
  const binLinks = [
    { name: 'usr/bin/deepseek-harness', type: '2', linkname: `${INSTALL_DIR}/deepseek-harness`, mode: 0o777 },
    { name: 'usr/bin/dsh', type: '2', linkname: `${INSTALL_DIR}/resources/runtime/cli/bin/dsh`, mode: 0o777 },
  ];

  const control = [
    `Package: ${APP_ID}`,
    `Version: ${debVersion(version)}`,
    'Section: devel',
    'Priority: optional',
    'Architecture: arm64',
    'Maintainer: DeepSeek Harness Ubuntu community build <noreply@localhost>',
    `Installed-Size: ${installSizeKb(STAGE)}`,
    `Depends: ${DEB_DEPENDS}`,
    'Recommends: fonts-liberation, fonts-dejavu-core, fonts-crosextra-carlito, fonts-crosextra-caladea',
    'Description: DeepSeek Harness desktop client',
    ' AI coding agent desktop client for DeepSeek Harness, packaged for',
    ` Ubuntu ${UBUNTU_VERSION} on arm64. Ships the Electron shell, the bundled dsh`,
    ' runtime, a standalone Node.js and Python for the Office skills.',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(root, 'DEBIAN', 'control'), control);
  fs.writeFileSync(path.join(root, 'DEBIAN', 'postinst'), POSTINST, { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'DEBIAN', 'prerm'), '#!/bin/sh\nset -e\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'DEBIAN', 'postrm'), POSTRM, { mode: 0o755 });

  const payloadEntries = collect(STAGE, path.posix.join('opt', APP_ID), payloadMode);
  // Windows volumes report 0666/0644 for everything, but dpkg requires the
  // maintainer scripts to be executable.
  const metaEntries = collect(root, '').map((e) => (e.name.startsWith('DEBIAN/') ? { ...e, mode: 0o755 } : e));
  return [...metaEntries, ...binLinks, ...payloadEntries];
}

function buildAppImageEntries() {
  const entries = [];
  entries.push({ name: 'AppRun', mode: 0o755, data: Buffer.from(APPRUN) });
  entries.push({ name: `${APP_ID}.desktop`, mode: 0o644, data: Buffer.from(APPIMAGE_DESKTOP) });
  entries.push({ name: `${APP_ID}.png`, mode: 0o644, data: fs.readFileSync(path.join(STAGE, 'resources', 'icon.png')) });
  return [...entries, ...collect(STAGE, path.posix.join('usr', 'lib', APP_ID), payloadMode)];
}

async function buildDeb(version, entries) {
  const tarPath = path.join(PKG, 'deb-root.tar');
  await writeTar(tarPath, entries);
  const out = path.join(ROOT, 'dist', `${APP_ID}_${debVersion(version)}_arm64.deb`);
  const tmp = path.join(ROOT, 'dist', `_build_${APP_ID}.deb`);
  fs.rmSync(out, { force: true });
  runShell([
    'set -e',
    'rm -rf /tmp/dsh-debroot && mkdir -p /tmp/dsh-debroot',
    `tar -xf ${toShellPath(tarPath)} -C /tmp/dsh-debroot`,
    `XZ_OPT=-T0 dpkg-deb --build --root-owner-group /tmp/dsh-debroot ${toShellPath(tmp)}`,
    `mv ${toShellPath(tmp)} ${toShellPath(out)}`,
    'echo built',
  ].join(' && '));
  return out;
}

async function buildAppImage(version, entries) {
  const toolDir = path.join(ROOT, 'work', 'cache', 'tools');
  const tool = path.join(toolDir, 'appimagetool-x86_64.AppImage');
  const runtime = path.join(toolDir, 'runtime-aarch64');
  if (!fs.existsSync(tool) || !fs.existsSync(runtime)) {
    console.log('  appimagetool/runtime-aarch64 not cached -> AppImage skipped');
    return undefined;
  }
  const tarPath = path.join(PKG, 'appdir.tar');
  await writeTar(tarPath, entries);
  const out = path.join(ROOT, 'dist', `${APP_NAME.replace(/ /g, '-')}-${version}-arm64.AppImage`);
  fs.rmSync(out, { force: true });
  runShell([
    'set -e',
    'rm -rf /tmp/dsh-appdir && mkdir -p /tmp/dsh-appdir',
    `tar -xf ${toShellPath(tarPath)} -C /tmp/dsh-appdir`,
    `chmod +x ${toShellPath(tool)}`,
    `ARCH=arm64 ${toShellPath(tool)} --appimage-extract-and-run --runtime-file ${toShellPath(runtime)} /tmp/dsh-appdir ${toShellPath(out)}`,
    `chmod +x ${toShellPath(out)}`,
    'echo built',
  ].join(' && '));
  return out;
}

export async function run({ skipAppImage = false, skipDeb = false } = {}) {
  if (!fs.existsSync(STAGE)) throw new Error('dist/stage missing - run stage first');
  fs.mkdirSync(PKG, { recursive: true });
  const version = readVersion();
  console.log(`>> packaging ${APP_NAME} ${version} for arm64`);
  requirePackagingTools();

  const deb = skipDeb ? undefined : await buildDeb(version, buildDebRoot(version));
  if (deb) console.log(`  deb: ${path.relative(ROOT, deb)} (${(fs.statSync(deb).size / 1048576).toFixed(1)} MiB)`);

  if (!skipAppImage) {
    const appimage = await buildAppImage(version, buildAppImageEntries());
    if (appimage) console.log(`  AppImage: ${path.relative(ROOT, appimage)} (${(fs.statSync(appimage).size / 1048576).toFixed(1)} MiB)`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run({ skipAppImage: process.argv.includes('--no-appimage'), skipDeb: process.argv.includes('--appimage-only') })
    .catch((err) => { console.error(`package failed: ${err.message}`); process.exit(1); });
}


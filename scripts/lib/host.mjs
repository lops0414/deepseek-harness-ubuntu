// Cross-platform host helpers.
//
// The build runs natively on Linux (GitHub Actions, ubuntu-<release>) and through
// WSL on Windows (local development). Every POSIX command and every path handed
// to it goes through this module so the two environments stay interchangeable.
import { spawnSync } from 'node:child_process';
import path from 'node:path';

export const IS_LINUX = process.platform === 'linux';
const WSL_DISTRO = process.env.DSH_WSL_DISTRO || 'Ubuntu-22.04';

/** Convert a host path to one the POSIX shell can open. */
export function toShellPath(hostPath) {
  const abs = path.resolve(hostPath);
  if (IS_LINUX) return abs;
  // C:\a\b -> /mnt/c/a/b
  return `/mnt/${abs[0].toLowerCase()}${abs.slice(2).replace(/\\/g, '/')}`;
}

/** Run a shell script with bash, natively or inside WSL. */
export function runShell(script, { timeout = 30 * 60 * 1000 } = {}) {
  const result = IS_LINUX
    ? spawnSync('bash', ['-lc', script], { encoding: 'utf8', timeout })
    : spawnSync('wsl', ['-d', WSL_DISTRO, '-e', 'bash', '-lc', script], { encoding: 'utf8', timeout });
  if (result.status !== 0) {
    throw new Error(`shell command failed (exit ${result.status}):\n${script}\n${result.stdout || ''}${result.stderr || ''}`);
  }
  return result.stdout;
}

/** Fail early with a clear message when the Linux packaging tools are absent. */
export function requirePackagingTools() {
  let out;
  try {
    out = runShell('command -v dpkg-deb; command -v tar');
  } catch (err) {
    throw new Error(`no usable shell for packaging: ${err.message}`);
  }
  if (!out.includes('dpkg-deb')) {
    throw new Error('dpkg-deb not found - install dpkg (Linux) or a WSL distro with dpkg');
  }
  return out;
}

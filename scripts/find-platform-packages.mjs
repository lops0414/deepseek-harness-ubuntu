// Find every platform-specific npm package in the extracted payload that ships
// Windows or macOS binaries. Each one needs a linux-arm64 counterpart, or the
// runtime will fail at require() time (e.g. @deepseek-ai/node-addon-system).
import fs from 'node:fs';
import path from 'node:path';

const root = process.argv[2] || path.join(process.cwd(), 'work', 'payload');
// Windows/macOS builds are matched anywhere in the name: `-win32-x64-msvc` has a
// suffix, so anchoring at the end silently misses packages.
const PLATFORM = /(win32|win-x64|win64|win-arm64|darwin|macos|osx)/i;

const found = new Map();

function walk(dir, depth) {
  if (depth > 12) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    const pj = path.join(full, 'package.json');
    if (fs.existsSync(pj)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pj, 'utf8'));
        if (pkg.name && PLATFORM.test(pkg.name)) {
          found.set(pkg.name, { version: pkg.version, dir: path.relative(root, full) });
        }
      } catch {}
    }
    if (entry.name === 'node_modules' || entry.name.startsWith('@') || !entry.name.startsWith('.')) {
      walk(full, depth + 1);
    }
  }
}

walk(root, 0);

const rows = [...found.entries()].sort((a, b) => a[0].localeCompare(b[0]));
console.log(`found ${rows.length} platform packages:\n`);
for (const [name, info] of rows) {
  console.log(`${name}@${info.version}`);
  console.log(`    ${info.dir}`);
}

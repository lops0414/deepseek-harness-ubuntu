#!/usr/bin/env node
// Extract an Electron .asar archive to a directory.
// Usage: node extract-asar.mjs <input.asar> <output-dir>
import fs from 'node:fs';
import path from 'node:path';

function readHeader(file) {
  const fd = fs.openSync(file, 'r');
  const pre = Buffer.alloc(8);
  fs.readSync(fd, pre, 0, 8, 0);
  const headerPickleSize = pre.readUInt32LE(4);
  const body = Buffer.alloc(headerPickleSize);
  fs.readSync(fd, body, 0, headerPickleSize, 8);
  fs.closeSync(fd);
  const headerBuf = Buffer.concat([pre, body]);
  const jsonLen = headerBuf.readUInt32LE(12);
  const header = JSON.parse(headerBuf.toString('utf8', 16, 16 + jsonLen));
  return { header, dataStart: 8 + headerPickleSize };
}

function walk(node, rel, cb) {
  for (const [name, child] of Object.entries(node.files || {})) {
    const childRel = rel ? `${rel}/${name}` : name;
    if (child.files) walk(child, childRel, cb);
    else cb(childRel, child);
  }
}

const [, , input, outDir] = process.argv;
if (!input || !outDir) {
  console.error('usage: node extract-asar.mjs <input.asar> <output-dir>');
  process.exit(2);
}

const { header, dataStart } = readHeader(input);
const fd = fs.openSync(input, 'r');
let count = 0;
let bytes = 0;
const skipped = [];
walk(header, '', (rel, entry) => {
  if (entry.unpacked) {
    skipped.push(rel);
    return;
  }
  const dest = path.join(outDir, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (entry.link) {
    fs.symlinkSync(entry.link, dest);
    count++;
    return;
  }
  const size = Number(entry.size);
  const base = dataStart + Number(entry.offset);
  const buf = Buffer.alloc(size);
  if (size > 0) {
    let off = 0;
    while (off < size) {
      const n = fs.readSync(fd, buf, off, size - off, base + off);
      if (n <= 0) throw new Error(`short read at ${rel}`);
      off += n;
    }
  }
  fs.writeFileSync(dest, buf);
  if (entry.executable) fs.chmodSync(dest, 0o755);
  count++;
  bytes += size;
});
fs.closeSync(fd);
console.log(`extracted ${count} files (${(bytes / 1048576).toFixed(1)} MiB) to ${outDir}`);
if (skipped.length) {
  fs.writeFileSync(path.join(outDir, '.unpacked-list.txt'), skipped.join('\n') + '\n');
  console.log(`skipped ${skipped.length} unpacked entr(ies) -> .unpacked-list.txt`);
}

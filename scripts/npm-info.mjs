#!/usr/bin/env node
// npm inspection helper for the ubuntu-arm64 port.
//   node npm-info.mjs versions <pkg>
//   node npm-info.mjs meta <pkg>[@<ver>]
//   node npm-info.mjs files <pkg>[@<ver>] [regex]
//   node npm-info.mjs get <pkg>[@<ver>] <path-in-tarball> [outFile]
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const REG = 'https://registry.npmjs.org';

function enc(name) {
  return name.startsWith('@') ? name.replace('/', '%2f') : name;
}

function split(spec) {
  const at = spec.lastIndexOf('@');
  if (spec.startsWith('@') && at <= 0) return [spec, 'latest'];
  return at > 0 ? [spec.slice(0, at), spec.slice(at + 1)] : [spec, 'latest'];
}

async function meta(pkg, ver = 'latest') {
  const r = await fetch(`${REG}/${enc(pkg)}`);
  if (!r.ok) throw new Error(`${pkg}: HTTP ${r.status}`);
  const j = await r.json();
  if (ver === 'latest') ver = j['dist-tags'].latest;
  const v = j.versions[ver];
  if (!v) throw new Error(`${pkg}@${ver} not found`);
  return { manifest: v, dist: v.dist };
}

// Minimal tar reader (ustar + pax + GNU longname).
function untar(buf) {
  const out = [];
  let off = 0;
  let longName = null;
  let paxPath = null;
  while (off + 512 <= buf.length) {
    const block = buf.subarray(off, off + 512);
    if (block.every((b) => b === 0)) break;
    const name = block.toString('utf8', 0, 100).replace(/\0.*$/, '');
    const sizeField = block.toString('utf8', 124, 136).replace(/\0.*$/, '').trim();
    const size = parseInt(sizeField, 8) || 0;
    const type = String.fromCharCode(block[156] || 48);
    const prefix = block.toString('utf8', 345, 500).replace(/\0.*$/, '');
    let full = prefix ? `${prefix}/${name}` : name;
    const dataStart = off + 512;
    const data = buf.subarray(dataStart, dataStart + size);
    off = dataStart + Math.ceil(size / 512) * 512;

    if (type === 'L') { longName = data.toString('utf8').replace(/\0.*$/, ''); continue; }
    if (type === 'x') {
      const s = data.toString('utf8');
      const m = /(\d+) path=([^\n]*)\n/.exec(s);
      if (m) paxPath = m[2];
      continue;
    }
    if (type === 'g') continue;
    if (longName) { full = longName; longName = null; }
    if (paxPath) { full = paxPath; paxPath = null; }
    if (type === '0' || type === '7' || type === '5') out.push({ name: full, data, type });
  }
  return out;
}

async function tarball(dist) {
  const r = await fetch(dist.tarball);
  if (!r.ok) throw new Error(`tarball HTTP ${r.status}`);
  const gz = Buffer.from(await r.arrayBuffer());
  return untar(zlib.gunzipSync(gz));
}

const [, , cmd, spec, arg3, arg4] = process.argv;

if (cmd === 'versions') {
  const r = await fetch(`${REG}/${enc(spec)}`);
  if (!r.ok) { console.log(`MISS ${spec}`); process.exit(0); }
  const j = await r.json();
  const vs = Object.keys(j.versions);
  console.log(`${spec}: latest=${j['dist-tags'].latest} count=${vs.length}`);
  console.log(vs.slice(-15).join(' '));
} else if (cmd === 'meta') {
  const [pkg, ver] = split(spec);
  const { manifest } = await meta(pkg, ver);
  const rel = (o) => o ? Object.entries(o).map(([k, v]) => `${k}@${v}`).join(' ') : '-';
  console.log(`name: ${manifest.name}@${manifest.version}`);
  console.log(`os: ${JSON.stringify(manifest.os || null)} cpu: ${JSON.stringify(manifest.cpu || null)} libc: ${JSON.stringify(manifest.libc || null)}`);
  console.log(`deps: ${rel(manifest.dependencies)}`);
  console.log(`optionalDeps: ${rel(manifest.optionalDependencies)}`);
  console.log(`scripts: ${JSON.stringify(manifest.scripts || {})}`);
  console.log(`bin: ${JSON.stringify(manifest.bin || null)}`);
} else if (cmd === 'files') {
  const [pkg, ver] = split(spec);
  const { dist } = await meta(pkg, ver);
  const entries = await tarball(dist);
  const re = arg3 ? new RegExp(arg3) : null;
  const list = entries.filter((e) => e.type !== '5' && (!re || re.test(e.name)));
  console.log(`${list.length} files`);
  for (const e of list.slice(0, 400)) console.log(`${e.name}  [${e.data.length}]`);
} else if (cmd === 'get') {
  const [pkg, ver] = split(spec);
  const { dist } = await meta(pkg, ver);
  const entries = await tarball(dist);
  const want = arg3.replace(/^package\//, '');
  const e = entries.find((x) => x.name === `package/${want}`);
  if (!e) { console.error(`not found: ${want}`); process.exit(1); }
  if (arg4) {
    fs.mkdirSync(path.dirname(arg4), { recursive: true });
    fs.writeFileSync(arg4, e.data);
    console.log(`wrote ${arg4} (${e.data.length} bytes)`);
  } else {
    process.stdout.write(e.data);
  }
} else {
  console.error('usage: npm-info.mjs <versions|meta|files|get> <pkg[@ver]> [arg] [out]');
  process.exit(2);
}

// Dependency-free archive readers: tar (gz) and zip (deflate/stored).
// Used so the build kit works identically on Windows, Linux and macOS.
import zlib from 'node:zlib';

/** Parse a POSIX/ustar tar buffer (pax + GNU long names supported). */
export function untar(buf) {
  const out = [];
  let off = 0;
  let longName = null;
  let paxPath = null;
  while (off + 512 <= buf.length) {
    const block = buf.subarray(off, off + 512);
    if (block.every((b) => b === 0)) break;
    const name = cstr(block, 0, 100);
    const size = parseInt(cstr(block, 124, 136).trim(), 8) || 0;
    const type = String.fromCharCode(block[156] || 48);
    const prefix = cstr(block, 345, 500);
    const mode = parseInt(cstr(block, 100, 108).trim(), 8) || 0;
    let full = prefix ? `${prefix}/${name}` : name;
    const dataStart = off + 512;
    const data = buf.subarray(dataStart, dataStart + size);
    off = dataStart + Math.ceil(size / 512) * 512;

    if (type === 'L') { longName = cstr(data, 0, data.length); continue; }
    if (type === 'x') {
      const m = /(\d+) path=([^\n]*)\n/.exec(data.toString('utf8'));
      if (m) paxPath = m[2];
      continue;
    }
    if (type === 'g' || type === 'x' || type === 'K') continue;
    if (longName) { full = longName; longName = null; }
    if (paxPath) { full = paxPath; paxPath = null; }
    if (type === '0' || type === '7' || type === '5') {
      // npm tarballs prefix every path with "package/".
      out.push({ name: full, data, mode, directory: type === '5' });
    } else if (type === '2') {
      out.push({ name: full, type: '2', linkname: cstr(block, 157, 257), mode, directory: false });
    }
  }
  return out;
}

/** Decompress a .tar.gz buffer and return tar entries. */
export function untargz(buf) {
  return untar(zlib.gunzipSync(buf));
}

/** Parse a zip buffer (stored + deflate entries). */
export function unzip(buf) {
  const EOCD = 0x06054b50;
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('zip: end of central directory not found');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('zip: bad central header');
    const madeBy = buf.readUInt16LE(p + 4) >> 8;
    const method = buf.readUInt16LE(p + 10);
    const dosTime = buf.readUInt16LE(p + 12);
    const dosDate = buf.readUInt16LE(p + 14);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const externalAttr = buf.readUInt32LE(p + 38);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;

    const lnameLen = buf.readUInt16LE(localOff + 26);
    const lextraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lnameLen + lextraLen;
    const raw = buf.subarray(dataStart, dataStart + csize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = zlib.inflateRawSync(raw);
    else throw new Error(`zip: unsupported method ${method} for ${name}`);

    // Unix mode lives in the high 16 bits of the external attributes.
    const unixMode = madeBy === 3 ? externalAttr >>> 16 : 0;
    const isDir = name.endsWith('/');
    out.push({
      name,
      data,
      directory: isDir,
      mode: unixMode || (isDir ? 0o755 : 0o644),
      mtime: dosToDate(dosDate, dosTime),
      usize,
    });
  }
  return out;
}

function dosToDate(date, time) {
  const d = new Date(
    ((date >> 9) & 0x7f) + 1980,
    ((date >> 5) & 0x0f) - 1,
    date & 0x1f,
    (time >> 11) & 0x1f,
    (time >> 5) & 0x3f,
    (time & 0x1f) * 2,
  );
  return Number.isNaN(d.getTime()) ? new Date(0) : d;
}

function cstr(buf, start, end) {
  let s = end;
  for (let i = start; i < Math.min(end, buf.length); i++) {
    if (buf[i] === 0) { s = i; break; }
  }
  return buf.toString('utf8', start, s);
}

/**
 * Build an uncompressed ustar archive.
 * Entries: { name, data?, directory?, mode?, mtime?, type? ('0'|'5'|'2'), linkname? }
 * Writing a tar (rather than relying on a shared filesystem) is what preserves
 * Unix permission bits when the tree is handed to a Linux builder.
 */
export function createTar(entries) {
  const chunks = [];
  for (const e of entries) {
    const data = e.directory || e.type === '5' || e.type === '2' ? Buffer.alloc(0) : Buffer.from(e.data ?? []);
    chunks.push(tarHeader(e, data.length), data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

function tarHeader(e, dataLength) {
  const isDir = e.directory || e.type === '5';
  const isLink = e.type === '2';
  const mode = e.mode ?? (isDir ? 0o755 : 0o644);
  const mtime = Math.floor((e.mtime instanceof Date ? e.mtime.getTime() : e.mtime ?? Date.now()) / 1000);
  const name = isDir && !e.name.endsWith('/') ? `${e.name}/` : e.name;
  const header = Buffer.alloc(512);

  const write = (offset, str, len) => header.write(String(str).slice(0, len), offset, 'utf8');
  write(0, name, 100);
  write(100, mode.toString(8).padStart(7, '0'), 8);
  write(108, '0000000', 8);
  write(116, '0000000', 8);
  write(124, dataLength.toString(8).padStart(11, '0'), 12);
  write(136, mtime.toString(8).padStart(11, '0'), 12);
  header.write('        ', 148, 8);
  write(156, isLink ? '2' : isDir ? '5' : '0', 1);
  write(157, isLink ? e.linkname ?? '' : '', 100);
  write(257, 'ustar\0', 6);
  write(263, '00', 2);
  write(265, 'root', 32);
  write(297, 'root', 32);
  write(329, '0000000', 8);
  write(337, '0000000', 8);

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  write(148, sum.toString(8).padStart(6, '0') + '\0 ', 8);
  return header;
}

/**
 * ustar only reserves 100 bytes for the path. Anything longer needs a GNU
 * "long name" entry ('L') that carries the real path; without it long paths
 * (e.g. python site-packages) get truncated and silently overwrite each other.
 */
function longNameHeader(size) {
  const header = tarHeader({ name: '././@LongLink', mode: 0o644, mtime: 0 }, size);
  header.write('L', 156, 1);
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'utf8');
  return header;
}

/** Write one archive member, emitting a long-name entry first when needed. */
async function writeEntry(write, e, isData, data, name) {
  if (Buffer.byteLength(name) > 100) {
    const marker = Buffer.from(`${name}\0`, 'utf8');
    await write(longNameHeader(marker.length));
    await write(marker);
    const pad = (512 - (marker.length % 512)) % 512;
    if (pad) await write(Buffer.alloc(pad));
  }
  await write(tarHeader({ ...e, name }, data.length));
  if (isData && data.length) {
    await write(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) await write(Buffer.alloc(pad));
  }
}

/**
 * Stream a tar to disk. Entries may yield data lazily via `read()` to avoid
 * holding an entire multi-hundred-megabyte tree in memory.
 */
export async function writeTar(file, entries) {
  const { createWriteStream } = await import('node:fs');
  const out = createWriteStream(file);
  let streamErr;
  out.on('error', (err) => { streamErr = err; });
  const write = (buf) => new Promise((res, rej) => {
    if (streamErr) { rej(streamErr); return; }
    if (out.write(buf)) { res(); return; }
    out.once('drain', () => (streamErr ? rej(streamErr) : res()));
  });
  for (const e of entries) {
    const isData = !(e.directory || e.type === '5' || e.type === '2');
    const data = isData ? Buffer.from(e.read ? e.read() : e.data ?? []) : Buffer.alloc(0);
    await writeEntry(write, e, isData, data, e.name);
  }
  await write(Buffer.alloc(1024));
  await new Promise((res, rej) => out.end((err) => (err ? rej(err) : res())));
}

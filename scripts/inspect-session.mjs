#!/usr/bin/env node
// Extract model-request failures from dsh session logs.
//
// Sessions are stored as zstd-compressed JSONL:
//   ~/.dsh/sessions/<workspace-slug>/session-<uuid>/session.v4.jsonl.zstd
//
//   node scripts/inspect-session.mjs                 # newest session
//   node scripts/inspect-session.mjs --all           # every session
//   node scripts/inspect-session.mjs --grep error    # any event matching text
//   node scripts/inspect-session.mjs --dir /path     # explicit sessions dir
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const value = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const sessionsDir = value('dir', path.join(os.homedir(), '.dsh', 'sessions'));
const needle = value('grep', null);
const all = flag('all');

if (!fs.existsSync(sessionsDir)) {
  console.error(`no sessions directory: ${sessionsDir}`);
  process.exit(1);
}

/** Walk every session log, newest first. */
function findLogs() {
  const logs = [];
  for (const workspace of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!workspace.isDirectory()) continue;
    const wsDir = path.join(sessionsDir, workspace.name);
    for (const session of fs.readdirSync(wsDir, { withFileTypes: true })) {
      if (!session.isDirectory()) continue;
      const dir = path.join(wsDir, session.name);
      for (const file of fs.readdirSync(dir)) {
        if (!/\.jsonl(\.zstd)?$/.test(file)) continue;
        const full = path.join(dir, file);
        logs.push({ workspace: workspace.name, session: session.name, file: full, mtime: fs.statSync(full).mtimeMs });
      }
    }
  }
  return logs.sort((a, b) => b.mtime - a.mtime);
}

function readLines(file) {
  const raw = fs.readFileSync(file);
  if (!file.endsWith('.zstd')) return raw.toString('utf8').split('\n').filter(Boolean);
  // Session logs are appended one zstd frame at a time. Node's zlib decodes only
  // the first frame (a 2.6 MB log yields a single event), so prefer the real
  // zstd binary and fall back to zlib with a warning.
  try {
    const out = execFileSync('zstd', ['-dc', file], { maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore'] });
    return out.toString('utf8').split('\n').filter(Boolean);
  } catch {
    console.error(`warning: no zstd binary; ${path.basename(file)} decoded with node zlib (first frame only)`);
    return zlib.zstdDecompressSync(raw).toString('utf8').split('\n').filter(Boolean);
  }
}

function parse(line) {
  try { return JSON.parse(line); } catch { return undefined; }
}

const logs = findLogs();
if (!logs.length) {
  console.error(`no session logs under ${sessionsDir}`);
  process.exit(1);
}

const targets = all ? logs : logs.slice(0, 1);
let total = 0;
let failures = 0;

for (const log of targets) {
  const lines = readLines(log.file);
  total += lines.length;
  console.log(`\n### ${log.workspace} / ${log.session}`);
  console.log(`    ${log.file}`);
  console.log(`    ${lines.length} events, ${new Date(log.mtime).toISOString()}`);

  const rows = [];
  for (const line of lines) {
    if (needle) {
      if (!line.toLowerCase().includes(needle.toLowerCase())) continue;
      rows.push({ kind: 'match', data: parse(line) ?? line });
      continue;
    }
    const event = parse(line);
    if (!event) continue;
    if (event.type === 'llm/retry') rows.push({ kind: 'retry', data: event });
    else if (event.type === 'llm/error' || event.type === 'error' || event.type === 'turn/error') {
      rows.push({ kind: 'error', data: event });
    }
  }

  if (!rows.length) {
    console.log('    (no matching events)');
    continue;
  }

  for (const row of rows) {
    failures++;
    const e = row.data;
    if (row.kind === 'match') {
      console.log(`  ${JSON.stringify(e).slice(0, 400)}`);
      continue;
    }
    const d = e.data ?? e;
    const ts = e.at ?? d.at ?? '';
    const meta = [
      d.provider && `provider=${d.provider}`,
      d.retry !== undefined && `retry=${d.retry}`,
      d.delayMs !== undefined && `delay=${Math.round(d.delayMs)}ms`,
    ].filter(Boolean).join(' ');
    console.log(`  [${row.kind}] ${ts} ${meta}`);
    const failure = d.failure ?? d.error;
    if (failure) {
      console.log(`      message: ${failure.message ?? '(none)'}`);
      if (failure.code) console.log(`      code   : ${failure.code}`);
      if (failure.status) console.log(`      status : ${failure.status}`);
      if (failure.requestId) console.log(`      reqId  : ${failure.requestId}`);
      if (failure.cause) console.log(`      cause  : ${String(failure.cause).slice(0, 300)}`);
    }
  }
}

console.log(`\n--- ${failures} matching event(s) across ${targets.length} session(s), ${total} events scanned ---`);
if (!failures) {
  console.log('No retry/error records in these sessions. Reproduce the failure, then');
  console.log('re-run with --all (or --grep <text>) to scan every session.');
}

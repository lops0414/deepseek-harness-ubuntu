#!/usr/bin/env node
// Resolve which official Windows build to repackage.
//
// Prints key=value lines so a workflow can do:
//   node scripts/resolve-feed.mjs >> "$GITHUB_OUTPUT"
//
// Inputs (env):
//   INPUT_VERSION  pin a version; empty = whatever the nightly feed points at
//   INPUT_URL      use an explicit installer URL instead of the feed
//   DSH_FEED_URL   override the feed location
const FEED = process.env.DSH_FEED_URL || 'https://download.deepseek.com/dsh-desk/feeds/win-x64/nightly.yml';
const BIN_DIR = 'https://download.deepseek.com/dsh-desk/bin/win-x64';

const wanted = (process.env.INPUT_VERSION || '').trim();
const explicitUrl = (process.env.INPUT_URL || '').trim();

function installerFor(version) {
  return `${BIN_DIR}/deepseek-harness-${version}-win-x64.exe`;
}

function versionFromUrl(url) {
  const m = /deepseek-harness-(\d[^/]*)-win-x64\.exe$/.exec(url);
  if (!m) throw new Error(`cannot infer version from ${url}`);
  return m[1];
}

function emit(fields) {
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === '') continue;
    console.log(`${key}=${value}`);
  }
}

async function main() {
  if (explicitUrl) {
    const version = wanted || versionFromUrl(explicitUrl);
    emit({ url: explicitUrl, version });
    return;
  }

  const res = await fetch(FEED, { headers: { 'user-agent': 'dsh-ubuntu-arm64-build' } });
  if (!res.ok) throw new Error(`feed ${FEED}: HTTP ${res.status}`);
  const yml = await res.text();

  const latest = /^version:\s*(\S+)/m.exec(yml)?.[1];
  // The download URL appears in both `files[].url` and `path`, as a folded block.
  const urls = [...yml.matchAll(/https:\/\/\S+\.exe/g)].map((m) => m[0]);
  const sha512 = /^sha512:\s*>-\s*\n\s*(\S+)/m.exec(yml)?.[1];
  const size = /^size:\s*(\d+)/m.exec(yml)?.[1];

  if (process.env.DSH_FEED_DEBUG === '1') {
    console.error(`latest=${latest} urls=${urls.length} sha512=${sha512 ? 'yes' : 'no'}`);
  }

  if (!wanted) {
    const url = urls[0] ?? (latest ? installerFor(latest) : undefined);
    if (!url) throw new Error('feed did not contain an installer URL');
    emit({ url, version: latest || versionFromUrl(url), sha512, size });
    return;
  }

  // Pinned version: reuse the feed URL when it matches, else derive the CDN path.
  const url = urls.find((u) => u.includes(`-${wanted}-`)) ?? installerFor(wanted);
  const matchesFeed = url === urls[0];
  emit({ url, version: wanted, sha512: matchesFeed ? sha512 : undefined, size: matchesFeed ? size : undefined });
}

main().catch((err) => {
  console.error(`resolve-feed failed: ${err.message}`);
  process.exit(1);
});

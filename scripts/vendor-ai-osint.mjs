#!/usr/bin/env node
/**
 * Vendors a pinned snapshot of 7WaySecurity/ai_osint into public/osint/rules/.
 * Run ONCE with a pinned SHA, keep the generated artifacts committed (post-deploy,
 * never at runtime). Requires network to GitHub at generation time.
 *   node scripts/vendor-ai-osint.mjs <pinned-sha>
 */
import { execSync } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile, rm, stat, rename } from 'node:fs/promises';
import { join } from 'node:path';

const SHA = process.argv[2];
if (!SHA || !/^[0-9a-f]{40}$/.test(SHA)) {
  console.error('usage: node scripts/vendor-ai-osint.mjs <40-char-sha>');
  process.exit(1);
}
const TARBALL = `https://github.com/7WaySecurity/ai_osint/archive/${SHA}.tar.gz`;
const TMP = join('.', '.wrangler', 'ai_osint_tmp');
const DEST = join('public', 'osint', 'rules');

await rm(TMP, { recursive: true, force: true });
await mkdir(TMP, { recursive: true });
execSync(`curl -fsSL "${TARBALL}" -o "${join(TMP, 'snapshot.tar.gz')}"`, { stdio: 'inherit' });
execSync(`tar -xzf "${join(TMP, 'snapshot.tar.gz')}" -C "${TMP}"`, { stdio: 'inherit' });

const rootDir = (await readdir(TMP)).find((d) => !d.endsWith('.tar.gz'));
if (!rootDir) throw new Error('no extracted dir');
const src = join(TMP, rootDir);

async function walk(dir, base = []) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = [...base, entry.name];
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full, rel)));
    else if (/\.(md|txt|json|yaml|yml)$/i.test(entry.name) && entry.name.toLowerCase() !== 'readme.md') {
      out.push(rel.join('/'));
    }
  }
  return out;
}

const files = await walk(src);
await mkdir(DEST, { recursive: true });
for (const rel of files) {
  const full = join(src, rel);
  const to = join(DEST, rel);
  await mkdir(join(DEST, rel.split('/').slice(0, -1).join('/')), { recursive: true });
  await rename(full, to);
}

for (const lic of ['LICENSE', 'LICENSE.md', 'COPYING', 'COPYING.txt']) {
  const full = join(src, lic);
  try {
    await rename(full, join(DEST, lic));
  } catch { /* absent */ }
}

const topLevels = [...new Set(files.map((f) => f.split('/')[0]))].sort().filter((t) => t.includes('/') || files.filter((f) => f.split('/')[0] === t && f.includes('/')).length);
const index = {
  generated_at: new Date().toISOString(),
  source: '7WaySecurity/ai_osint',
  pinsha: SHA,
  license: files.length ? 'MIT (code) / CC BY-SA 4.0 (docs) — see LICENSE/NOTICE' : '',
  top: topLevels,
  files: files.map((f) => ({ path: f, title: f.split('/').slice(-1)[0] })),
};
await writeFile(join(DEST, 'index.json'), JSON.stringify(index, null, 2) + '\n', 'utf8');
await writeFile(join(DEST, 'NOTICE'), [
  'ai_osint vendored for htp.sh/osint (GLOBE DIRECTORY rail).',
  'Source: https://github.com/7WaySecurity/ai_osint',
  'Pinned snapshot: ' + SHA,
  'License: MIT (code) / CC BY-SA 4.0 (docs). See LICENSE and https://creativecommons.org/licenses/by-sa/4.0/',
  'Retrieved wholesale for offline browsing; content unmodified.',
  '',
].join('\n'), 'utf8');

console.error(`✓ vendored ${files.length} files into ${DEST}`);
console.error('top-level:'); topLevels.forEach((t) => console.error('  - ' + t));
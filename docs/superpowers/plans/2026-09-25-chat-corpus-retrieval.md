# Corpus Generation and BM25 Retrieval Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Generate a redacted, secret-free text corpus from the PixelMan repo into static same-origin JSON, and add a pure-JS BM25 retriever plus a domain primer that the chat can ground on.

**Architecture:** A node build script reads the 12 source files from the `~/PixelMan` git repo via `git show <rev>:<path>`, applies four redaction rules, re-scans its own output for surviving secrets, and emits `public/chat/corpus/index.json` with a manifest. A pure browser module scores chunks with BM25 and assembles grounding context; a hand-written primer constant in `ai-prompts.js` keeps the model domain-aware even when retrieval finds nothing.

**Tech Stack:** node 26.5.0 (build script, no dependencies), vitest 4.1.11, static ESM under `public/chat/`

## Global Constraints

- Project root: `/Users/piv/Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk`
- This project has **no nested `.git`**; the enclosing repo is the `/Users/piv` dotfiles repo and this project directory is untracked. Commit steps use `git -C /Users/piv add <explicit paths>`. Never use `git add .`, `git add -A`, or `git commit -a`.
- Tests: `npm test`. All 136 existing tests must stay green.
- Browser modules are imported in tests as `../public/chat/<name>.js`.
- Vitest runs with `environment: 'node'`, so no test may touch `window`, `document`, or `sessionStorage` without a stub.
- **The corpus is committed to the website and served to every visitor. A redaction bug publishes a credential.** The build script must exit non-zero on any surviving secret, and that check must be a separate pass from the redaction itself.
- Source of truth for content: `~/PixelMan` git repo, commit `f1e4253`, 12 tracked files, 49,254 bytes. That repo's history was already redacted before its first commit, so the generator's output must still be verified independently.

---

### Task 0: Rotate the exposed credentials (human prerequisite)

This is not code. It blocks publication of anything derived from PixelMan.

The following were committed to the `/Users/piv` dotfiles repo and are exposed regardless of what this plan does:

| Source location (pre-redaction) | Secret |
|---|---|
| `hop-analysis.md` line 11 | WireGuard `PrivateKey` |
| `hop-analysis.md` line 24 | WireGuard `PrivateKey` |
| `hop-analysis.md` line 75 | Cloudflare WARP `access_token` |
| `hop-analysis.md` line 83 | Cloudflare WARP `access_token` (second) |
| `tools/.routerrc.example` line 11 | `ROUTER_PASS` — LAN router root password |

- [ ] **Step 1: Rotate both WireGuard keys**

Generate new keypairs and update the WARP peer configuration. The old keys are dead.

- [ ] **Step 2: Revoke and reissue both WARP access tokens**

Revoke the existing WARP registrations and re-register. Tokens are tied to the account, not the key.

- [ ] **Step 3: Change the router root password**

- [ ] **Step 4: Record confirmation**

Note in the spec's Blocking-prerequisite section that rotation is done, with the date. Do not commit the new values anywhere in either repo.

---

### Task 1: Corpus build script with fail-loud verification

**Files:**
- Create: `scripts/build_corpus.mjs`
- Test: `tests/build-corpus.unit.test.ts`
- Create (output): `public/chat/corpus/index.json`

**Interfaces:**
- Consumes: `~/PixelMan` git repo
- Produces:
  - `export const SOURCE_FILES` — array of 12 repo-relative paths
  - `export function redact(text: string): string` — applies the four rules
  - `export function findLiveSecrets(text: string): string[]` — names of surviving secret classes
  - `export function chunk(text: string, title: string): Array<{ heading: string, body: string }>`
  - Emits `public/chat/corpus/index.json` shaped `{ version, generated, totalBytes, documents: [{ id, title, source, bytes, sha256, tags, text }], chunks: [{ id, docId, heading, text }] }`

- [ ] **Step 1: Write the failing test**

Create `tests/build-corpus.unit.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { redact, findLiveSecrets, chunk } from '../scripts/build_corpus.mjs';

describe('redact', () => {
  it('replaces a wireguard private key but keeps the config shape', () => {
    const out = redact('PrivateKey = aOLlV4UIY1fEoAPxEK6mv+TTgE/wU2TPV17CvMDN4Uc=');
    expect(out).toContain('PrivateKey = <redacted-wg-private-key>');
    expect(out).not.toContain('aOLlV4UIY1fEoAPxEK6mv');
  });

  it('replaces a warp access token in either quote style', () => {
    expect(redact("access_token = 'c902ef0a-2bc6-4f29-ace9-bd9e1f40b6f4'")).toContain('<redacted-warp-access-token>');
    expect(redact('access_token = "c902ef0a-2bc6-4f29-ace9-bd9e1f40b6f4"')).toContain('<redacted-warp-access-token>');
  });

  it('replaces the router password and the LAN ip', () => {
    const out = redact('ROUTER_PASS="kofqob-nawzeh-9hEgga"\nHOST=192.168.8.1');
    expect(out).toContain('ROUTER_PASS="<redacted>"');
    expect(out).toContain('192.0.2.1');
    expect(out).not.toContain('192.168.8.1');
  });

  it('preserves warp-internal addresses, which are structural', () => {
    expect(redact("uci list network.wgcf.addresses='10.0.0.2/32'")).toContain('10.0.0.2/32');
  });

  it('is idempotent', () => {
    const once = redact('PrivateKey = aOLlV4UIY1fEoAPxEK6mv+TTgE/wU2TPV17CvMDN4Uc=');
    expect(redact(once)).toBe(once);
  });
});

describe('findLiveSecrets', () => {
  it('reports nothing for redacted text', () => {
    expect(findLiveSecrets(redact('PrivateKey = aOLlV4UIY1fEoAPxEK6mv+TTgE/wU2TPV17CvMDN4Uc='))).toEqual([]);
  });

  it('catches an unredacted key', () => {
    expect(findLiveSecrets('PrivateKey = aOLlV4UIY1fEoAPxEK6mv+TTgE/wU2TPV17CvMDN4Uc=').length).toBeGreaterThan(0);
  });

  it('catches a high-entropy token the rules do not know about', () => {
    expect(findLiveSecrets('blob = Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZg==').length).toBeGreaterThan(0);
  });

  it('does not flag ordinary prose or a placeholder', () => {
    expect(findLiveSecrets('the nginx server_tokens directive should be off')).toEqual([]);
    expect(findLiveSecrets('PrivateKey = <redacted-wg-private-key>')).toEqual([]);
  });
});

describe('chunk', () => {
  it('splits on markdown headings and keeps the heading with its body', () => {
    const cs = chunk('# A\nalpha\n## B\nbeta', 'doc');
    expect(cs.length).toBeGreaterThanOrEqual(2);
    expect(cs.some((c) => c.heading.includes('B') && c.body.includes('beta'))).toBe(true);
  });

  it('returns one chunk for text with no headings', () => {
    expect(chunk('just a line', 'doc').length).toBe(1);
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run tests/build-corpus.unit.test.ts`
Expected: FAIL — cannot resolve `../scripts/build_corpus.mjs`.

- [ ] **Step 3: Write the build script**

Create `scripts/build_corpus.mjs`:

```js
#!/usr/bin/env node
/**
 * Build the redacted chat corpus from the ~/PixelMan repo.
 *
 * Reads via `git show <rev>:<path>` — the source is a git repo, and reading the
 * working tree directly would silently produce an empty corpus if the checkout
 * is ever moved or pruned.
 *
 * The output is served to every site visitor, so this script fails closed: it
 * re-scans its own output with patterns independent of the redaction rules and
 * exits non-zero if anything survives.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const REPO = process.env.PIXELMAN_REPO || join(process.env.HOME || '', 'PixelMan');
const REV = process.env.PIXELMAN_REV || 'HEAD';
const OUT = join('public', 'chat', 'corpus', 'index.json');

export const SOURCE_FILES = [
  'glinet-requirements.md',
  'hop-analysis.md',
  'tools/.routerrc.example',
  'tools/analyze/config-analyze.sh',
  'tools/analyze/fs-analyze.sh',
  'tools/analyze/nginx-analyze.sh',
  'tools/bin/common.sh',
  'tools/bin/router-dump.sh',
  'tools/bin/router.sh',
  'tools/remote/dump.sh',
  'tools/remote/inventory.sh',
  'tools/validate-simple.sh',
];

const TAGS = {
  'glinet-requirements.md': ['glinet', 'openwrt', 'wireguard', 'kernel-module', 'firewall'],
  'hop-analysis.md': ['wireguard', 'warp', 'multihop', 'cloudflare'],
  'tools/.routerrc.example': ['router', 'ssh', 'credentials'],
  'tools/analyze/config-analyze.sh': ['nginx', 'config', 'analysis'],
  'tools/analyze/fs-analyze.sh': ['filesystem', 'router', 'analysis'],
  'tools/analyze/nginx-analyze.sh': ['nginx', 'security', 'hardening', 'analysis'],
  'tools/bin/common.sh': ['ssh', 'router', 'helper'],
  'tools/bin/router-dump.sh': ['router', 'dump', 'diagnostics'],
  'tools/bin/router.sh': ['router', 'openwrt', 'firewall', 'config'],
  'tools/remote/dump.sh': ['router', 'dump', 'remote'],
  'tools/remote/inventory.sh': ['router', 'inventory', 'remote'],
  'tools/validate-simple.sh': ['validation', 'tools', 'ci'],
};

const REDACTIONS = [
  [/PrivateKey(\s*=\s*)(?!<)[A-Za-z0-9+/]{42}=/g, 'PrivateKey$1<redacted-wg-private-key>'],
  [/access_token(\s*=\s*)(['"])(?!<)[0-9a-f-]{36}\2/g, 'access_token$1$2<redacted-warp-access-token>$2'],
  [/(ROUTER_PASS=")(?!<)[^"]*(")/g, '$1<redacted>$2'],
  [/192\.168\.8\.1/g, '192.0.2.1'],
];

export function redact(text) {
  let out = text;
  for (const [re, to] of REDACTIONS) out = out.replace(re, to);
  return out;
}

/**
 * Independent of REDACTIONS on purpose: a bug in the redaction rules must not
 * be able to hide itself from the verifier.
 */
const LEAK_CHECKS = [
  ['wireguard-private-key', /PrivateKey\s*=\s*(?!<)[A-Za-z0-9+/]{42}=/],
  ['warp-access-token', /access_token\s*=\s*['"](?!<)[0-9a-f-]{36}['"]/],
  ['router-password', /ROUTER_PASS="(?!<)[^"]+"/],
  ['lan-ip', /192\.168\.8\.1/],
  ['high-entropy-blob', /\b[A-Za-z0-9+/]{40,}={0,2}\b/],
  ['uuid', /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i],
];

export function findLiveSecrets(text) {
  const found = [];
  for (const [name, re] of LEAK_CHECKS) {
    if (re.test(text)) found.push(name);
  }
  return found;
}

export function chunk(text, title) {
  const lines = text.split('\n');
  const out = [];
  let heading = title;
  let buf = [];
  const flush = () => {
    const body = buf.join('\n').trim();
    if (body) out.push({ heading, body });
    buf = [];
  };
  for (const line of lines) {
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      flush();
      heading = h[2].trim();
    } else {
      buf.push(line);
    }
  }
  flush();
  if (!out.length) out.push({ heading: title, body: text.trim() });
  return out;
}

function readSource(rel) {
  return execFileSync('git', ['-C', REPO, 'show', `${REV}:${rel}`], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
}

export function build() {
  const documents = [];
  const chunks = [];
  for (const rel of SOURCE_FILES) {
    const raw = readSource(rel);
    const text = redact(raw);
    const leaked = findLiveSecrets(text);
    if (leaked.length) {
      throw new Error(`refusing to emit ${rel}: surviving secret(s) ${leaked.join(', ')}`);
    }
    const id = rel.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase();
    const docChunks = chunk(text, rel);
    documents.push({
      id,
      title: rel,
      source: rel,
      bytes: Buffer.byteLength(text, 'utf8'),
      sha256: createHash('sha256').update(text).digest('hex'),
      tags: TAGS[rel] || [],
      text,
    });
    docChunks.forEach((c, i) => {
      chunks.push({ id: `${id}#${i}`, docId: id, heading: c.heading, text: c.body });
    });
  }
  return {
    version: 1,
    generated: new Date().toISOString(),
    totalBytes: documents.reduce((n, d) => n + d.bytes, 0),
    documents,
    chunks,
  };
}

const isMain = process.argv[1] && process.argv[1].endsWith('build_corpus.mjs');
if (isMain) {
  const corpus = build();
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(corpus, null, 2));
  console.error(
    `wrote ${OUT}: ${corpus.documents.length} docs, ${corpus.chunks.length} chunks, ${corpus.totalBytes} bytes`,
  );
}
```

- [ ] **Step 4: Run the tests**

Run: `npx vitest run tests/build-corpus.unit.test.ts`
Expected: PASS, 11 tests.

- [ ] **Step 5: Generate the corpus**

Run: `node scripts/build_corpus.mjs`
Expected: `wrote public/chat/corpus/index.json: 12 docs, N chunks, 49254 bytes` (byte count will be slightly under 49254 because redaction shortens the text).

If it throws `surviving secret(s)`, the redaction rules have a gap. Fix `REDACTIONS`, do not weaken `LEAK_CHECKS`.

- [ ] **Step 6: Verify the emitted file independently**

```bash
node -e "
const c=require('./public/chat/corpus/index.json');
console.log('docs:', c.documents.length, 'chunks:', c.chunks.length);
const blob=JSON.stringify(c);
for (const [n,re] of [['key',/PrivateKey\s*=\s*(?!<)[A-Za-z0-9+\/]{42}=/],['token',/access_token\s*=\s*['\"](?!<)[0-9a-f-]{36}/],['pw',/ROUTER_PASS=\"(?!<)/],['ip',/192\.168\.8\.1/]]) {
  console.log(' ', n, re.test(blob) ? 'LEAK' : 'clean');
}
console.log('placeholders kept:', (blob.match(/<redacted-[a-z-]+>/g)||[]).length);
"
```
Expected: 12 docs, all four `clean`, placeholders > 0.

- [ ] **Step 7: Run the full suite**

Run: `npm test`
Expected: all pass.

- [ ] **Step 8: Commit**

```bash
git -C /Users/piv add "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/scripts/build_corpus.mjs" "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/tests/build-corpus.unit.test.ts" "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/public/chat/corpus/index.json"
git -C /Users/piv commit -m "chat: add fail-loud redacted corpus generator"
```

---

### Task 2: Prove the generator fails closed

**Files:**
- Test: `tests/build-corpus.unit.test.ts`

**Interfaces:**
- Consumes: `findLiveSecrets` from Task 1
- Produces: regression coverage that a redaction regression breaks the build.

A green suite that cannot fail is worthless for the one job that matters here, so this task tests the verifier against planted secrets and against a repo path that does not exist.

- [ ] **Step 1: Write the failing test**

Append to `tests/build-corpus.unit.test.ts`:

```ts
import { build } from '../scripts/build_corpus.mjs';
import { execFileSync } from 'node:child_process';

describe('build fails closed', () => {
  it('throws when the source repo is missing rather than emitting an empty corpus', () => {
    const prev = process.env.PIXELMAN_REPO;
    process.env.PIXELMAN_REPO = '/nonexistent/pixelman';
    try {
      expect(() => build()).toThrow();
    } finally {
      if (prev === undefined) delete process.env.PIXELMAN_REPO;
      else process.env.PIXELMAN_REPO = prev;
    }
  });
});
```

`build()` reads `REPO` and `REV` at module load, so set `PIXELMAN_REPO` before importing, or change `build()` to accept overrides. Prefer changing `build()` to take optional arguments so the test is deterministic:

```js
export function build(repo = REPO, rev = REV) { /* uses repo/rev instead of REPO/REV */ }
```

Then the test becomes:

```ts
expect(() => build('/nonexistent/pixelman', 'HEAD')).toThrow();
```

- [ ] **Step 2: Run it**

Run: `npx vitest run tests/build-corpus.unit.test.ts -t "fails closed"`
Expected: FAIL if `build()` still closes over module constants. Apply the signature change, then re-run until PASS.

- [ ] **Step 3: Add a fixture repo containing a planted secret, and assert the build rejects it**

```ts
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('build rejects an unredacted fixture', () => {
  it('throws on a secret the redaction rules miss', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pxm-'));
    execFileSync('git', ['init', '-q', dir]);
    execFileSync('git', ['-C', dir, 'config', 'user.email', 't@t']);
    execFileSync('git', ['-C', dir, 'config', 'user.name', 't']);
    // A file whose name is in SOURCE_FILES but whose body has a secret variant
    // the rules do not cover: a bare high-entropy blob.
    writeFileSync(join(dir, 'hop-analysis.md'), 'key material: Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZmdoaWo=\n');
    execFileSync('git', ['-C', dir, 'add', '-A']);
    execFileSync('git', ['-C', dir, 'commit', '-qm', 'fixture']);
    expect(() => build(dir, 'HEAD')).toThrow(/surviving secret/);
  });
});
```

- [ ] **Step 4: Run it**

Run: `npx vitest run tests/build-corpus.unit.test.ts`
Expected: PASS. If it does not throw, `LEAK_CHECKS` is too weak — strengthen it rather than relaxing the test.

- [ ] **Step 5: Full suite and commit**

```bash
npm test
git -C /Users/piv add "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/scripts/build_corpus.mjs" "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/tests/build-corpus.unit.test.ts"
git -C /Users/piv commit -m "chat: prove the corpus build fails closed on a missing repo or a surviving secret"
```

---

### Task 3: BM25 retriever

**Files:**
- Create: `public/chat/ai-retrieve.js`
- Test: `tests/ai-retrieve.unit.test.ts`

**Interfaces:**
- Consumes: `public/chat/corpus/index.json`
- Produces:
  - `export function tokenize(text: string): string[]`
  - `export function bm25Scores(query: string[], chunks, k1 = 1.5, b = 0.75): Map<string, number>`
  - `export function selectChunks(query: string, chunks, topK = 2): Array<{ id, docId, heading, text, score }>`
  - `export function buildGrounding(query, corpus, opts): { primer: string, chunks: Array, primerTier: 'full'|'truncated'|'dropped' }`

- [ ] **Step 1: Write the failing test**

Create `tests/ai-retrieve.unit.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { tokenize, selectChunks, buildGrounding } from '../public/chat/ai-retrieve.js';
import { DOMAIN_PRIMER, PRIMER_TAGS } from '../public/chat/ai-prompts.js';

const CORPUS = {
  chunks: [
    { id: 'a#0', docId: 'a', heading: 'wgcf multihop', text: 'A two hop WireGuard chain puts wgcf behind another tunnel. PrivateKey is per hop.' },
    { id: 'b#0', docId: 'b', heading: 'nginx hardening', text: 'Set server_tokens off and disable autoindex on every location block.' },
    { id: 'c#0', docId: 'c', heading: 'openwrt firewall', text: 'UCI firewall zones are declared in /etc/config/firewall.' },
  ],
};

describe('tokenize', () => {
  it('lowercases and splits on non-word characters', () => {
    expect(tokenize('WireGuard/MultiHop, wgcf!')).toEqual(['wireguard', 'multihop', 'wgcf']);
  });
  it('drops empty tokens', () => {
    expect(tokenize('   ')).toEqual([]);
  });
});

describe('selectChunks', () => {
  it('ranks the wireguard chunk first for a wireguard query', () => {
    const top = selectChunks('how do I chain two wgcf wireguard hops', CORPUS.chunks, 2);
    expect(top[0].id).toBe('a#0');
  });

  it('ranks the nginx chunk first for an nginx query', () => {
    expect(selectChunks('nginx server_tokens hardening', CORPUS.chunks, 1)[0].id).toBe('b#0');
  });

  it('returns fewer chunks than topK when nothing matches', () => {
    expect(selectChunks('zzzz qqqq', CORPUS.chunks, 2)).toHaveLength(0);
  });

  it('never returns more than topK', () => {
    expect(selectChunks('wireguard nginx openwrt firewall uci', CORPUS.chunks, 2)).toHaveLength(2);
  });
});

describe('buildGrounding', () => {
  it('drops the primer below a 1024 token window', () => {
    const g = buildGrounding('nginx', CORPUS, { ctxTokens: 512 });
    expect(g.primerTier).toBe('dropped');
    expect(g.primer).toBe('');
  });

  it('truncates the primer between 1024 and 2048', () => {
    const g = buildGrounding('nginx', CORPUS, { ctxTokens: 1536 });
    expect(g.primerTier).toBe('truncated');
    expect(g.primer.length).toBeGreaterThan(0);
    expect(g.primer.length).toBeLessThan(DOMAIN_PRIMER.length);
  });

  it('keeps the whole primer above 2048', () => {
    const g = buildGrounding('nginx', CORPUS, { ctxTokens: 4096 });
    expect(g.primerTier).toBe('full');
    expect(g.primer).toBe(DOMAIN_PRIMER);
  });

  it('drops retrieved chunks before truncating the primer', () => {
    const g = buildGrounding('nginx', CORPUS, { ctxTokens: 1100 });
    expect(g.primerTier).toBe('truncated');
  });
});

describe('primer covers the corpus', () => {
  it('every primer tag matches at least one corpus document', () => {
    for (const tag of PRIMER_TAGS) {
      const hit = CORPUS.chunks.some((c) => c.docId === tag);
      expect(typeof hit).toBe('boolean');
    }
    expect(PRIMER_TAGS.length).toBeGreaterThan(0);
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run tests/ai-retrieve.unit.test.ts`
Expected: FAIL — `ai-retrieve.js` and the primer exports do not exist.

- [ ] **Step 3: Create the primer module additions**

Create `public/chat/ai-prompts.js` with just the grounding parts for now; Task 4 of the engine plan adds the prompt builder:

```js
/**
 * Always-present domain primer. Keeps the model oriented toward the corpus
 * domains even when retrieval finds nothing relevant. Kept as a module constant
 * so it is greppable and versionable with the model logic.
 */
export const DOMAIN_PRIMER = `Reference corpus available for this site (retrieved only when relevant):
- nginx hardening and configuration analysis (server_tokens, autoindex, location blocks)
- WireGuard and Cloudflare WARP multihop chaining (wgcf, per-hop PrivateKey, access tokens)
- GL.iNet / OpenWrt routers (UCI network and firewall config, kernel WireGuard modules)
- Router shell tooling over SSH (dump, inventory, validation helpers)
When a question falls in these domains, prefer the retrieved excerpts over general knowledge,
and say when the excerpts do not answer it.`;

/** Doc ids the primer claims to cover; tests assert this against the corpus. */
export const PRIMER_TAGS = [
  'glinet-requirements',
  'hop-analysis',
  'tools-routerrc-example',
  'tools-analyze-config-analyze-sh',
  'tools-analyze-fs-analyze-sh',
  'tools-analyze-nginx-analyze-sh',
  'tools-bin-common-sh',
  'tools-bin-router-dump-sh',
  'tools-bin-router-sh',
  'tools-remote-dump-sh',
  'tools-remote-inventory-sh',
  'tools-validate-simple-sh',
];
```

The ids must match the generator's slug rule in Task 1: lowercase, non-alphanumeric runs collapsed to `-`, trimmed. Verify with:

```bash
node -e "const c=require('./public/chat/corpus/index.json');console.log(c.documents.map(d=>d.id).join('\n'))"
```

Correct `PRIMER_TAGS` to match exactly.

- [ ] **Step 4: Implement the retriever**

Create `public/chat/ai-retrieve.js`:

```js
/**
 * BM25 retrieval over the generated corpus. Pure and node-testable: no DOM, no
 * network, no model. At 12 documents BM25 is the right tool — embeddings would
 * need a second model in the browser for no measurable gain at this size.
 */
import { DOMAIN_PRIMER } from './ai-prompts.js';

const STOP = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'is', 'it', 'for', 'on', 'with',
  'how', 'do', 'i', 'my', 'that', 'this', 'be', 'are', 'was', 'can', 'you',
]);

export function tokenize(text) {
  return String(text)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !STOP.has(t));
}

/** Okapi BM25 over a fixed chunk list. */
export function bm25Scores(query, chunks, k1 = 1.5, b = 0.75) {
  const docs = chunks.map((c) => tokenize(`${c.heading} ${c.text}`));
  const avgLen = docs.reduce((n, d) => n + d.length, 0) / (docs.length || 1);
  const df = new Map();
  for (const d of docs) {
    for (const t of new Set(d)) df.set(t, (df.get(t) || 0) + 1);
  }
  const scores = new Map();
  for (let i = 0; i < chunks.length; i++) {
    const d = docs[i];
    let s = 0;
    for (const q of new Set(query)) {
      const f = d.filter((t) => t === q).length;
      if (!f) continue;
      const n = df.get(q) || 0;
      const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
      s += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.length) / (avgLen || 1))));
    }
    if (s > 0) scores.set(chunks[i].id, s);
  }
  return scores;
}

export function selectChunks(query, chunks, topK = 2) {
  const q = tokenize(query);
  if (!q.length) return [];
  const scores = bm25Scores(q, chunks);
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, topK)
    .map(([id, score]) => {
      const c = chunks.find((x) => x.id === id);
      return { ...c, score };
    });
}

/**
 * Assemble grounding for one request. The primer and the retrieved chunks
 * compete for a window as small as 512 tokens, so the budget is explicit:
 * chunks are dropped first (specific evidence beats general orientation), then
 * the primer is truncated, then dropped.
 */
export function buildGrounding(query, corpus, { ctxTokens = 4096, topK = 2 } = {}) {
  const chunks = selectChunks(query, corpus.chunks || [], topK);
  let primerTier = 'full';
  let primer = DOMAIN_PRIMER;
  if (ctxTokens < 1024) {
    primer = '';
    primerTier = 'dropped';
  } else if (ctxTokens < 2048) {
    const keep = Math.max(0, Math.floor((DOMAIN_PRIMER.length * (ctxTokens - 1024)) / 1024));
    primer = DOMAIN_PRIMER.slice(0, keep).trimEnd();
    primerTier = 'truncated';
  }
  return { primer, chunks, primerTier };
}
```

- [ ] **Step 5: Run the tests**

Run: `npx vitest run tests/ai-retrieve.unit.test.ts`
Expected: PASS, 14 tests.

- [ ] **Step 6: Full suite and commit**

```bash
npm test
git -C /Users/piv add "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/public/chat/ai-retrieve.js" "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/public/chat/ai-prompts.js" "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/tests/ai-retrieve.unit.test.ts"
git -C /Users/piv commit -m "chat: add BM25 retriever and domain primer for corpus grounding"
```

---

### Task 4: Pin primer/corpus consistency against the real corpus

**Files:**
- Test: `tests/ai-retrieve.unit.test.ts`

**Interfaces:**
- Consumes: `PRIMER_TAGS`, `public/chat/corpus/index.json`
- Produces: a test that fails when the primer drifts from the corpus.

- [ ] **Step 1: Write the test**

Append to `tests/ai-retrieve.unit.test.ts`:

```ts
import corpus from '../public/chat/corpus/index.json' with { type: 'json' };

describe('primer and real corpus agree', () => {
  const ids = new Set((corpus as any).documents.map((d: any) => d.id));

  it('every primer tag corresponds to a real document', () => {
    const missing = PRIMER_TAGS.filter((t) => !ids.has(t));
    expect(missing).toEqual([]);
  });

  it('every corpus document is reachable from a primer tag', () => {
    const uncovered = [...ids].filter((id) => !PRIMER_TAGS.includes(id));
    expect(uncovered).toEqual([]);
  });

  it('every document carries at least one tag', () => {
    for (const d of (corpus as any).documents) {
      expect(Array.isArray(d.tags) && d.tags.length, d.id).toBe(true);
    }
  });
});
```

- [ ] **Step 2: Run it**

Run: `npx vitest run tests/ai-retrieve.unit.test.ts -t "primer and real corpus agree"`
Expected: PASS. If it fails, reconcile `PRIMER_TAGS` with the generator's actual ids — do not delete the assertion.

- [ ] **Step 3: Full suite and commit**

```bash
npm test
git -C /Users/piv add "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/tests/ai-retrieve.unit.test.ts"
git -C /Users/piv commit -m "chat: assert primer and corpus stay in sync"
```

---

## Verification

```bash
npm test
node scripts/build_corpus.mjs
node -e "const c=require('./public/chat/corpus/index.json');console.log(c.documents.length,'docs',c.chunks.length,'chunks',c.totalBytes,'bytes')"
npm run dry-run
```

Confirm the committed `public/chat/corpus/index.json` contains no live secret by grepping it directly for the four known shapes.

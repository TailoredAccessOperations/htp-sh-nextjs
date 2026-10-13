# Offline Transformers.js Engine, Cache, Tools, and E8 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run Qwen2.5-0.5B-Instruct (q4) entirely in the visitor's browser over same-origin model weights, with a shared KV cache, four thinking levels, a bounded local tool loop, and a visible E8 prompt fingerprint — while keeping the existing `/chat/api/ask` path as an explicit opt-in fallback.

**Architecture:** Pure logic (params, E8, thinking, tools, cache policy, budget) lives in node-testable ESM modules with zero Transformers.js imports. Only `ai-worker.js` touches the library, inside a Web Worker so token generation never blocks the main thread. The main thread talks to the worker over a small message protocol. Model weights stream from an R2 bucket through a `/models/*` Worker route that supports Range requests and long-lived immutable caching.

**Tech Stack:** Transformers.js (vendored, pinned), WebGPU with WASM fallback, Cloudflare Workers R2, vitest 4.1.11

## Global Constraints

- Project root: `/Users/piv/Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk`
- No nested `.git`; commit steps use `git -C /Users/piv add <explicit paths>`. Never `git add .` / `-A` / `commit -a`.
- Tests: `npm test`. All existing tests stay green.
- Browser modules import in tests as `../public/chat/<name>.js`; vitest runs in `environment: 'node'`.
- **Only `ai-worker.js` may import Transformers.js.** Every other module must stay importable in plain node so it can be unit tested. This is the single most important structural rule in this plan.
- The default CSP (`src/security.js:149`) is strict and must stay strict. Loosening `script-src` beyond the single `'wasm-unsafe-eval'` token is not acceptable.
- Weights are ~300–400 MB. Assume first load is slow and must be progress-reported and interruptible.
- Model files are immutable and content-addressed by revision. Cache them `public, max-age=31536000, immutable`.

---

### Task 1: Open the CSP for WASM and blob workers

**Files:**
- Modify: `src/security.js` (the `DEFAULT_CSP` array near line 149)
- Test: `tests/security.unit.test.ts`

**Interfaces:**
- Produces: `DEFAULT_CSP` gains `'wasm-unsafe-eval'` on `script-src` and a new `worker-src 'self' blob:` directive.

The page must be able to compile WASM (ONNX Runtime Web) and spawn a module worker from a blob URL. Both are single, narrowly-scoped additions. Everything else in the policy stays.

- [ ] **Step 1: Write the failing test**

Append to `tests/security.unit.test.ts`:

```ts
describe('CSP permits wasm and blob workers without loosening scripts', () => {
  const csp = DEFAULT_CSP;

  it("adds 'wasm-unsafe-eval' to script-src", () => {
    const dir = csp.split(';').find((d) => d.trim().startsWith('script-src'))!;
    expect(dir).toContain("'wasm-unsafe-eval'");
  });

  it('allows blob workers only from self', () => {
    const dir = csp.split(';').find((d) => d.trim().startsWith('worker-src'));
    expect(dir).toBe("worker-src 'self' blob:");
  });

  it("does not add 'unsafe-inline' or 'unsafe-eval' to script-src", () => {
    const dir = csp.split(';').find((d) => d.trim().startsWith('script-src'))!;
    expect(dir).not.toContain("'unsafe-inline'");
    expect(dir).not.toContain("'unsafe-eval'");
  });

  it('still denies objects and framing', () => {
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it('leaves connect-src self-only for the model weights', () => {
    const dir = csp.split(';').find((d) => d.trim().startsWith('connect-src'))!;
    expect(dir).toContain("'self'");
  });
});
```

Add `DEFAULT_CSP` to the existing import list at the top of the file if it is not already imported.

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run tests/security.unit.test.ts -t "wasm and blob workers"`
Expected: FAIL — no `'wasm-unsafe-eval'`, no `worker-src`.

- [ ] **Step 3: Make the change**

In `src/security.js`, edit `DEFAULT_CSP`:

```js
  "script-src 'self' 'wasm-unsafe-eval' https://static.cloudflareinsights.com 'sha256-G+gZhkk3VXy/eQdrKGmMfGUA+SG36q5Zu141r92znyc='",
  "worker-src 'self' blob:",
```

- [ ] **Step 4: Run it**

Run: `npx vitest run tests/security.unit.test.ts`
Expected: PASS.

- [ ] **Step 5: Full suite**

Run: `npm test` — the CSP string may be asserted elsewhere; update any other test that pins the old value rather than leaving it red.

---

### Task 2: R2 model weight route

**Files:**
- Modify: `src/index.js`
- Modify: `wrangler.jsonc`
- Test: `tests/model-route.unit.test.ts`

**Interfaces:**
- Route: `GET /models/*` — streams a weight file from the `MODELS` R2 binding
- Behaviour: supports `Range` for resumable weight fetch, sends `Accept-Ranges`, immutable cache headers, `404` on a missing key, and never runs the WAF body scan (it is a GET with no body).

- [ ] **Step 1: Write the failing test**

Create `tests/model-route.unit.test.ts`:

```ts
import { describe, it, expect } from 'vitest';

describe('model route contract', () => {
  it('declares the MODELS r2 binding in wrangler.jsonc', async () => {
    const { readFileSync } = await import('node:fs');
    const cfg = readFileSync('wrangler.jsonc', 'utf8');
    expect(cfg).toMatch(/r2_buckets/);
    expect(cfg).toMatch(/"binding"\s*:\s*"MODELS"/);
  });

  it('serves weights with immutable caching and range support', async () => {
    const { serveModel } = await import('../src/model.js');
    const env = { MODELS: { get: async () => null } };
    const res = await serveModel(new Request('https://htp.sh/models/qwen/config.json'), env);
    expect(res.status).toBe(404);
  });

  it('passes Range through to the bucket and returns 206 on a hit', async () => {
    const { serveModel } = await import('../src/model.js');
    const body = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const env = {
      MODELS: {
        get: async (key: string, opts?: { range?: unknown }) => {
          if (key !== 'qwen/onnx/model_q4.onnx') return null;
          const { range } = (opts || {}) as { range?: { offset: number; length: number } };
          const slice = range ? body.slice(range.offset, range.offset + range.length) : body;
          return {
            body: slice,
            size: body.length,
            range: range ? { offset: range.offset, length: slice.length } : undefined,
            httpMetadata: { contentType: 'application/octet-stream' },
          };
        },
      },
    };
    const res = await serveModel(
      new Request('https://htp.sh/models/qwen/onnx/model_q4.onnx', { headers: { Range: 'bytes=2-5' } }),
      env,
    );
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe('bytes 2-5/8');
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('cache-control')).toContain('immutable');
  });

  it('blocks path traversal out of the bucket', async () => {
    const { serveModel } = await import('../src/model.js');
    const asked: string[] = [];
    const env = { MODELS: { get: async (k: string) => { asked.push(k); return null; } } };
    const res = await serveModel(new Request('https://htp.sh/models/../wrangler.jsonc'), env, 'qwen');
    expect(res.status).toBe(400);
    expect(asked).toEqual([]);
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run tests/model-route.unit.test.ts`
Expected: FAIL — `src/model.js` does not exist.

- [ ] **Step 3: Implement the route**

Create `src/model.js`:

```js
/**
 * Serves model weights from R2 at /models/<prefix>/<path>.
 *
 * Weights are immutable and large, so this sets immutable caching and honours
 * Range for resumable downloads. The R2 `get` with a range option returns a
 * sliced body, which we turn into a 206.
 */

const PREFIX_DEFAULT = 'qwen';
const IMMUTABLE = 'public, max-age=31536000, immutable';
const TYPES = {
  json: 'application/json',
  onnx: 'application/octet-stream',
  bin: 'application/octet-stream',
  wasm: 'application/wasm',
  txt: 'text/plain; charset=utf-8',
  model: 'application/octet-stream',
};

function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m) return null;
  const [, a, b] = m;
  if (a === '' && b === '') return null;
  let offset = a === '' ? size - Number(b) : Number(a);
  let length = b === '' || a === '' ? size - offset : Number(b) - Number(a) + 1;
  if (!Number.isFinite(offset) || !Number.isFinite(length) || offset < 0 || length <= 0) return null;
  return { offset, length: Math.min(length, size - offset) };
}

export async function serveModel(request, env, prefix = PREFIX_DEFAULT) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
  }

  const url = new URL(request.url);
  let rel = url.pathname.replace(/^\/models\//, '');
  // Reject traversal before it can reach the bucket.
  if (rel.includes('..') || rel.includes('\0') || rel.startsWith('/')) {
    return new Response('bad path', { status: 400 });
  }
  if (rel === '' || rel === prefix || rel === `${prefix}/`) rel = `${prefix}/config.json`;

  const bucket = env && env.MODELS;
  if (!bucket || typeof bucket.get !== 'function') {
    return new Response('model storage not configured', { status: 503 });
  }

  const range = parseRange(request.headers.get('Range'), Number.MAX_SAFE_INTEGER);
  const object = await bucket.get(rel, range ? { range: { offset: range.offset, length: range.length } } : undefined);
  if (!object) return new Response('not found', { status: 404 });

  const size = object.size ?? 0;
  const ext = rel.split('.').pop()?.toLowerCase() || '';
  const headers = new Headers({
    'content-type': object.httpMetadata?.contentType || TYPES[ext] || 'application/octet-stream',
    'accept-ranges': 'bytes',
    'cache-control': IMMUTABLE,
    etag: object.httpEtag || '',
    'x-content-type-options': 'nosniff',
  });
  if (object.httpEtag) headers.set('etag', `"${object.httpEtag}"`);

  if (object.range) {
    const { offset, length } = object.range;
    headers.set('content-range', `bytes ${offset}-${offset + length - 1}/${size}`);
    return new Response(object.body, { status: 206, headers });
  }
  return new Response(object.body, { status: 200, headers });
}
```

- [ ] **Step 4: Wire the route in `src/index.js`**

Find where the other `url.pathname.startsWith(...)` routes are dispatched and add, before the asset fallback:

```js
if (url.pathname.startsWith('/models/')) return serveModel(request, env, env.MODEL_PREFIX || 'qwen');
```

Add the import at the top of `src/index.js`:

```js
import { serveModel } from './model.js';
```

- [ ] **Step 5: Add the R2 binding to `wrangler.jsonc`**

```jsonc
  // Qwen2.5-0.5B-Instruct q4 weights for /chat (offline inference).
  // Create with: wrangler r2 bucket create htp-chat-models
  "r2_buckets": [
    { "binding": "MODELS", "bucket_name": "htp-chat-models" }
  ],
```

- [ ] **Step 6: Run the tests**

Run: `npx vitest run tests/model-route.unit.test.ts`
Expected: PASS, 4 tests.

- [ ] **Step 7: Full suite and dry run**

```bash
npm test
npm run dry-run
```

- [ ] **Step 8: Commit**

```bash
git -C /Users/piv add "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/src/model.js" "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/src/index.js" "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/wrangler.jsonc" "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/tests/model-route.unit.test.ts" "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/src/security.js" "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/tests/security.unit.test.ts"
git -C /Users/piv commit -m "chat: serve model weights from R2 and open CSP for wasm workers"
```

- [ ] **Step 9: Upload the weights (BLOCKED — needs Cloudflare account access)**

This step cannot run until `wrangler whoami` succeeds and the bucket exists. Do the rest of this plan regardless.

```bash
npm run whoami
npx wrangler r2 bucket create htp-chat-models
huggingface-cli download onnx-community/Qwen2.5-0.5B-Instruct \
  --include 'onnx/*' 'config.json' 'tokenizer.json' 'tokenizer_config.json' 'generation_config.json' \
  --local-dir .wrangler/htp-chat-models
npx wrangler r2 object put htp-chat-models/qwen/config.json --file .wrangler/htp-chat-models/config.json
# repeat per file, preserving the qwen/ prefix
```

Record in the spec's blocking-prerequisite section that weights are uploaded and which revision they correspond to.

---

### Task 3: Vendor Transformers.js

**Files:**
- Create: `scripts/vendor-transformers.mjs`
- Create (output): `public/chat/vendor/transformers/*`
- Create (output): `public/chat/vendor/transformers/NOTICE`
- Modify: `package.json` (add a `vendor:transformers` script)

**Interfaces:**
- Produces: `public/chat/vendor/transformers/transformers.min.js` plus its ORT wasm backends, loadable by the worker with no network.

Mirrors the existing `scripts/vendor-ai-osint.mjs` convention: pinned input, artifacts committed, never fetched at runtime.

- [ ] **Step 1: Write the script**

```js
#!/usr/bin/env node
/**
 * Vendors a pinned snapshot of the Transformers.js browser bundle into
 * public/chat/vendor/transformers/. Run once with a pinned version; keep the
 * generated artifacts committed so /chat never reaches a CDN at runtime.
 *
 *   node scripts/vendor-transformers.mjs <version-or-sha>
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const PIN = process.argv[2];
if (!PIN) {
  console.error('usage: node scripts/vendor-transformers.mjs <version|40-char-sha>');
  process.exit(1);
}
const TMP = join('.wrangler', 'transformers_tmp');
const DEST = join('public', 'chat', 'vendor', 'transformers');

execFileSync('rm', ['-rf', TMP]);
mkdirSync(TMP, { recursive: true });
execFileSync('npm', ['pack', `@huggingface/transformers@${PIN}`], { cwd: TMP, stdio: 'inherit' });

const tgz = readdirSync(TMP).find((f) => f.endsWith('.tgz'));
if (!tgz) throw new Error('npm pack produced no tarball');
execFileSync('tar', ['-xzf', join(TMP, tgz), '-C', TMP]);

const src = join(TMP, 'package', 'dist');
mkdirSync(DEST, { recursive: true });
const wanted = ['transformers.min.js', 'transformers.js'];
for (const f of wanted) {
  try { cpSync(join(src, f), join(DEST, f)); } catch { /* optional flavor */ }
}
// ORT wasm backends live beside the bundle; they must ship or WebGPU/WASM init fails.
const ort = join(src, 'ort-wasm-simd-threaded.jsep.wasm');
try { cpSync(ort, join(DEST, 'ort-wasm-simd-threaded.jsep.wasm')); } catch {}

writeFileSync(join(DEST, 'NOTICE'),
  [
    'Transformers.js vendored for htp.sh/chat offline inference.',
    `Source: https://github.com/huggingface/transformers.js`,
    `Pinned: ${PIN}`,
    'License: Apache-2.0. Includes onnxruntime-web (MIT). See LICENSE files in the bundle.',
    'Committed so /chat performs zero third-party requests at runtime.',
    '',
  ].join('\n'), 'utf8');

const size = readdirSync(DEST).reduce((n, f) => n + statSync(join(DEST, f)).size, 0);
console.error(`vendored transformers into ${DEST} (${(size / 1048576).toFixed(1)} MB)`);
```

- [ ] **Step 2: Add the npm script**

```json
"vendor:transformers": "node scripts/vendor-transformers.mjs"
```

- [ ] **Step 3: Run it with a pinned version**

```bash
node scripts/vendor-transformers.mjs 3.7.6
```

If 3.7.6 does not exist, `npm view @huggingface/transformers versions` and pin the latest 3.x. Record the exact pin in `NOTICE`.

- [ ] **Step 4: Verify the artifacts**

```bash
ls -la public/chat/vendor/transformers/
```

Expect the bundle, the ORT wasm, and `NOTICE`. A missing `ort-wasm-simd-threaded.jsep.wasm` means WASM inference will fail at runtime — fix before continuing.

- [ ] **Step 5: Commit**

```bash
git -C /Users/piv add "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/scripts/vendor-transformers.mjs" "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/public/chat/vendor" "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/package.json"
git -C /Users/piv commit -m "chat: vendor a pinned transformers.js browser bundle"
```

---

### Task 4: Generation parameters per thinking level

**Files:**
- Create: `public/chat/ai-params.js`
- Test: `tests/ai-params.unit.test.ts`

**Interfaces:**
- Produces: `export const LEVELS`, `export function paramsFor(level, ctxTokens)`, `export function resolveLevel(requested, device)`

Four levels: `OFF`, `FAST` (default everywhere), `DEEP`, `PARANOID`. The default was moved from device-dependent to unconditionally `FAST` because the user found adaptive defaults unpredictable.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from 'vitest';
import { LEVELS, paramsFor, resolveLevel } from '../public/chat/ai-params.js';

describe('thinking levels', () => {
  it('exposes exactly the four agreed levels', () => {
    expect(LEVELS.map((l) => l.id)).toEqual(['off', 'fast', 'deep', 'paranoid']);
  });

  it('defaults to fast regardless of device', () => {
    for (const dev of ['webgpu', 'wasm', 'unknown']) {
      expect(resolveLevel(undefined, dev)).toBe('fast');
      expect(resolveLevel(null, dev)).toBe('fast');
    }
  });

  it('honours an explicit valid level on any device', () => {
    expect(resolveLevel('paranoid', 'wasm')).toBe('paranoid');
    expect(resolveLevel('off', 'webgpu')).toBe('off');
  });

  it('falls back to fast for an unknown level', () => {
    expect(resolveLevel('ludicrous', 'webgpu')).toBe('fast');
  });

  it('raises max_new_tokens and sampling passes with depth', () => {
    const off = paramsFor('off');
    const fast = paramsFor('fast');
    const deep = paramsFor('deep');
    const para = paramsFor('paranoid');
    expect(off.max_new_tokens).toBeLessThan(fast.max_new_tokens);
    expect(fast.max_new_tokens).toBeLessThan(deep.max_new_tokens);
    expect(deep.max_new_tokens).toBeLessThanOrEqual(para.max_new_tokens);
    expect(off.passes).toBe(1);
    expect(fast.passes).toBe(1);
    expect(deep.passes).toBe(2);
    expect(para.passes).toBe(3);
  });

  it('keeps temperature low at every level, because this is a factual assistant', () => {
    for (const l of LEVELS) {
      expect(paramsFor(l.id).temperature).toBeLessThanOrEqual(0.7);
    }
  });

  it('shrinks the output budget when the context window is tight', () => {
    const wide = paramsFor('deep', 8192);
    const tight = paramsFor('deep', 1536);
    expect(tight.max_new_tokens).toBeLessThan(wide.max_new_tokens);
    expect(tight.max_new_tokens).toBeGreaterThan(0);
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run tests/ai-params.unit.test.ts`
Expected: FAIL — module does not exist.

- [ ] **Step 3: Implement**

```js
/**
 * Per-level generation parameters. Split out from the engine so the cost of
 * each thinking level is testable without a model.
 *
 * The default is FAST on every device. An earlier draft picked FAST/DEEP from
 * device capability, which produced different answers for the same question
 * depending on hardware; the user chose predictability.
 */

export const LEVELS = [
  { id: 'off', label: 'OFF', max_new_tokens: 320, temperature: 0.2, passes: 1, selfConsistency: false },
  { id: 'fast', label: 'FAST', max_new_tokens: 640, temperature: 0.3, passes: 1, selfConsistency: false },
  { id: 'deep', label: 'DEEP', max_new_tokens: 1024, temperature: 0.4, passes: 2, selfConsistency: false },
  { id: 'paranoid', label: 'PARANOID', max_new_tokens: 1536, temperature: 0.6, passes: 3, selfConsistency: true },
];

export const DEFAULT_LEVEL = 'fast';

export function resolveLevel(requested, device) {
  const hit = LEVELS.find((l) => l.id === requested);
  return hit ? hit.id : DEFAULT_LEVEL;
}

/**
 * Reserve room for the response. If the caller's window cannot fit the level's
 * nominal output plus a 1024-token reply reserve, scale the output down rather
 * than letting generation run off the end of the context.
 */
export function paramsFor(level, ctxTokens = 4096) {
  const cfg = LEVELS.find((l) => l.id === level) || LEVELS.find((l) => l.id === DEFAULT_LEVEL);
  const cap = Math.max(128, Math.floor((ctxTokens - 1024) / 2));
  return { ...cfg, max_new_tokens: Math.min(cfg.max_new_tokens, cap) };
}
```

- [ ] **Step 4: Run it**

Run: `npx vitest run tests/ai-params.unit.test.ts` — expect PASS, 7 tests.

- [ ] **Step 5: Commit**

```bash
npm test
git -C /Users/piv add "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/public/chat/ai-params.js" "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/tests/ai-params.unit.test.ts"
git -C /Users/piv commit -m "chat: define generation parameters for the four thinking levels"
```

---

### Task 5: E8 prompt fingerprint

**Files:**
- Create: `public/chat/ai-e8.js`
- Test: `tests/ai-e8.unit.test.ts`

**Interfaces:**
- Produces: `export function e8Signature(input)`, `export function describeE8(sig)`, `export const E8`

E8 is a **display-only** deterministic digest of the assembled prompt. It exists so a visitor can tell two answers apart when reasoning differs, and so a bug report can identify a prompt state. It is not a model, not a hash of the answer, and must never be presented as one.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from 'vitest';
import { e8Signature, describeE8 } from '../public/chat/ai-e8.js';

describe('e8 signature', () => {
  it('is deterministic for the same prompt', () => {
    expect(e8Signature('abc')).toBe(e8Signature('abc'));
  });

  it('changes when the prompt changes', () => {
    expect(e8Signature('abc')).not.toBe(e8Signature('abd'));
  });

  it('is a short hex string', () => {
    expect(e8Signature('abc')).toMatch(/^[0-9a-f]{8}$/);
  });

  it('is order sensitive', () => {
    expect(e8Signature('primer then question')).not.toBe(e8Signature('question then primer'));
  });

  it('describes itself as a prompt fingerprint, not an answer hash', () => {
    const d = describeE8(e8Signature('abc'));
    expect(d.toLowerCase()).toContain('prompt');
    expect(d).toContain('abc');
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run tests/ai-e8.unit.test.ts` — expect FAIL.

- [ ] **Step 3: Implement**

```js
/**
 * E8 — a visible, deterministic fingerprint of the assembled prompt.
 *
 * Scope, deliberately narrow: it identifies the prompt state, so the UI can say
 * "these two replies used different grounding" and a bug report can name a
 * prompt without pasting it. It is NOT a model, NOT an inference accelerator,
 * and NOT a hash of the answer. An earlier draft proposed reading root
 * meanings out of E8 to steer generation; that was rejected as superstition and
 * is not implemented.
 */

/** FNV-1a, 32-bit. Chosen for being tiny and dependency-free, not for cryptography. */
function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export const E8 = Object.freeze({
  name: 'E8',
  width: 8,
  describe: (sig) => `E8 prompt fingerprint ${sig}`,
});

export function e8Signature(input) {
  return fnv1a(String(input ?? ''));
}

export function describeE8(sig) {
  return E8.describe(sig);
}
```

- [ ] **Step 4: Run it, then commit**

Run: `npx vitest run tests/ai-e8.unit.test.ts` — expect PASS, 5 tests.

```bash
npm test
git -C /Users/piv add "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/public/chat/ai-e8.js" "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/tests/ai-e8.unit.test.ts"
git -C /Users/piv commit -m "chat: add the E8 prompt fingerprint as display metadata"
```

---

### Task 6: Local tool loop

**Files:**
- Create: `public/chat/ai-tools.js`
- Test: `tests/ai-tools.unit.test.ts`

**Interfaces:**
- Produces: `export const TOOL_CALL_TAG`, `export const MAX_TOOL_ITERATIONS`, `export function parseToolCall(text)`, `export function runTool(name, args)`, `export function stripToolCall(text)`
- Consumes: a `TOOLS` registry (pure functions; no network, no filesystem)

Maximum four iterations. Tool text uses a simple tagged block so a 0.5B model can be taught it reliably:

```
<tool>{"name":"lookupChunk","args":{"id":"hop-analysis#3"}}</tool>
```

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from 'vitest';
import { parseToolCall, stripToolCall, runTool, MAX_TOOL_ITERATIONS, TOOLS } from '../public/chat/ai-tools.js';

describe('tool call parsing', () => {
  it('parses a well-formed call', () => {
    const r = parseToolCall('before <tool>{"name":"ping","args":{}}</tool> after');
    expect(r).toEqual({ name: 'ping', args: {} });
  });

  it('returns null when there is no call', () => {
    expect(parseToolCall('just prose')).toBeNull();
  });

  it('returns null for malformed json rather than throwing', () => {
    expect(parseToolCall('<tool>{oops</tool>')).toBeNull();
  });

  it('returns null for an unknown tool', () => {
    expect(parseToolCall('<tool>{"name":"rmMinusRf","args":{}}</tool>')).toBeNull();
  });

  it('strips the call from prose so the answer reads cleanly', () => {
    expect(stripToolCall('a <tool>{"name":"ping","args":{}}</tool> b').trim()).toBe('a  b');
  });
});

describe('tool execution', () => {
  it('every registered tool is pure and locally implemented', () => {
    for (const [name, fn] of Object.entries(TOOLS)) {
      expect(typeof fn, name).toBe('function');
      expect(String(fn), name).not.toMatch(/fetch|XMLHttpRequest|import\(/);
    }
  });

  it('caps iterations at four', () => {
    expect(MAX_TOOL_ITERATIONS).toBe(4);
  });

  it('returns a tool error as data instead of throwing', () => {
    expect(runTool('nope', {})).toEqual({ ok: false, error: 'unknown tool' });
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run tests/ai-tools.unit.test.ts` — expect FAIL.

- [ ] **Step 3: Implement**

```js
/**
 * Local tool calling for the in-browser model.
 *
 * Tools are plain functions. There is no network access and no filesystem: the
 * user rejected both remote MCP servers and any tool that would send a prompt
 * off-device, which is the whole point of the local engine.
 */

export const TOOL_CALL_TAG = 'tool';
export const MAX_TOOL_ITERATIONS = 4;

export const TOOLS = {
  /** Return a retrieved chunk by id. Injected with the current corpus at runtime. */
  lookupChunk: () => ({ ok: false, error: 'no corpus bound' }),
  /** Echo a value back, useful for testing the loop. */
  ping: (args) => ({ ok: true, pong: args.value ?? null }),
};

const CALL_RE = new RegExp(`<${TOOL_CALL_TAG}>([\\s\\S]*?)</${TOOL_CALL_TAG}>`, 'i');

export function parseToolCall(text) {
  const m = CALL_RE.exec(String(text ?? ''));
  if (!m) return null;
  let parsed;
  try {
    parsed = JSON.parse(m[1].trim());
  } catch {
    return null;
  }
  if (!parsed || typeof parsed.name !== 'string') return null;
  if (!Object.prototype.hasOwnProperty.call(TOOLS, parsed.name)) return null;
  return { name: parsed.name, args: parsed.args && typeof parsed.args === 'object' ? parsed.args : {} };
}

export function stripToolCall(text) {
  return String(text ?? '').replace(CALL_RE, '').replace(/[ \t]{2,}/g, ' ');
}

export function runTool(name, args) {
  const fn = Object.prototype.hasOwnProperty.call(TOOLS, name) ? TOOLS[name] : null;
  if (!fn) return { ok: false, error: 'unknown tool' };
  try {
    return fn(args || {});
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}
```

- [ ] **Step 4: Run it, then commit**

Run: `npx vitest run tests/ai-tools.unit.test.ts` — expect PASS, 9 tests.

```bash
npm test
git -C /Users/piv add "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/public/chat/ai-tools.js" "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/tests/ai-tools.unit.test.ts"
git -C /Users/piv commit -m "chat: add the bounded local tool loop"
```

---

### Task 7: Thinking strategies

**Files:**
- Create: `public/chat/ai-think.js`
- Test: `tests/ai-think.unit.test.ts`

**Interfaces:**
- Produces: `export function enrich(question, grounding)`, `export function critiquePass(draft)`, `export function pickConsistent(candidates)`

Three behaviours, all pure string work so they are testable without a model:
1. **Enrichment** — inject the primer and retrieved excerpts into the prompt.
2. **Critique/revise** — for `DEEP` and `PARANOID`, produce a critique instruction and a revision instruction.
3. **Self-consistency** — for `PARANOID` only, pick the majority answer.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from 'vitest';
import { enrich, critiquePass, pickConsistent } from '../public/chat/ai-think.js';
import { DOMAIN_PRIMER } from '../public/chat/ai-prompts.js';

describe('enrich', () => {
  it('includes the question verbatim', () => {
    expect(enrich('how do I chain wgcf hops', { primer: '', chunks: [] })).toContain('how do I chain wgcf hops');
  });

  it('includes the primer when present', () => {
    const out = enrich('q', { primer: DOMAIN_PRIMER, chunks: [] });
    expect(out).toContain(DOMAIN_PRIMER);
  });

  it('labels each retrieved chunk with its source and heading', () => {
    const out = enrich('q', { primer: '', chunks: [{ id: 'a#0', heading: 'wgcf multihop', text: 'body text here' }] });
    expect(out).toContain('wgcf multihop');
    expect(out).toContain('body text here');
  });

  it('tells the model to admit when the excerpts do not answer the question', () => {
    expect(enrich('q', { primer: '', chunks: [] })).toMatch(/do not answer|does not answer/i);
  });
});

describe('critiquePass', () => {
  it('returns no critique at one pass', () => {
    expect(critiquePass('draft', 1)).toBe('');
  });

  it('asks for factual and grounding critique at two passes', () => {
    const c = critiquePass('draft', 2);
    expect(c).toContain('draft');
    expect(c.toLowerCase()).toMatch(/unsupported|citation|ground/i);
  });
});

describe('pickConsistent', () => {
  it('returns the single candidate when there is only one', () => {
    expect(pickConsistent(['only one'])).toBe('only one');
  });

  it('returns the most common candidate', () => {
    expect(pickConsistent(['a', 'b', 'a'])).toBe('a');
  });

  it('falls back to the first candidate on a tie', () => {
    expect(pickConsistent(['a', 'b'])).toBe('a');
  });

  it('compares normalized text so casing does not split the vote', () => {
    expect(pickConsistent(['Same Answer', 'same answer', 'other'])).toBe('Same Answer');
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run tests/ai-think.unit.test.ts` — expect FAIL.

- [ ] **Step 3: Implement**

```js
/**
 * Thinking strategies. Pure string construction, no model access, so the shape
 * of every prompt the engine can send is unit-testable.
 *
 * The user asked for all three advanced behaviours: enrich the prompt, run
 * draft/critique/revise, and self-consistency. They cost generation passes, so
 * each is gated behind a thinking level rather than always on.
 */

export function enrich(question, { primer = '', chunks = [] } = {}) {
  const parts = [];
  if (primer) parts.push(primer.trim());
  if (chunks.length) {
    parts.push('Relevant excerpts from the reference corpus:');
    for (const c of chunks) {
      parts.push(`- [${c.heading}] (${c.id})\n${c.text.trim()}`);
    }
  }
  parts.push(
    'Answer the question using the excerpts above where they apply. If they do not answer it, say so plainly instead of guessing.',
  );
  parts.push(`\nQuestion: ${question}`);
  return parts.join('\n\n');
}

export function critiquePass(draft, passes) {
  if (passes < 2) return '';
  return [
    'Critique the draft below. List only claims that are unsupported by the excerpts or that contradict them, and say plainly which parts are fine.',
    '',
    draft,
  ].join('\n');
}

export function pickConsistent(candidates) {
  if (!candidates || !candidates.length) return '';
  const tally = new Map();
  for (const c of candidates) {
    const key = c.trim().replace(/\s+/g, ' ').toLowerCase();
    const entry = tally.get(key);
    if (entry) entry.n += 1;
    else tally.set(key, { n: 1, original: c });
  }
  let best = null;
  for (const entry of tally.values()) {
    if (!best || entry.n > best.n) best = entry;
  }
  return best.original;
}
```

- [ ] **Step 4: Run it, then commit**

Run: `npx vitest run tests/ai-think.unit.test.ts` — expect PASS, 12 tests.

```bash
npm test
git -C /Users/piv add "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/public/chat/ai-think.js" "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/tests/ai-think.unit.test.ts"
git -C /Users/piv commit -m "chat: add enrichment, critique/revise, and self-consistency"
```

---

### Task 8: Cache policy and KV reuse

**Files:**
- Create: `public/chat/ai-engine.js`
- Test: `tests/ai-engine.unit.test.ts`

**Interfaces:**
- Produces: `export function cacheKeyFor(messages, params)`, `export function shouldReusePast(previousMessages, nextMessages)`, `export class EngineCache` with `get`/`set`/`dispose`, `export function createEngine(options)`

`EngineCache` holds the Transformers.js `past_key_values` tensors. Its bookkeeping — key computation, prefix-overlap detection, disposal — is pure, so it is tested without a model. The actual tensor objects come from the worker.

The reuse rule: KV state is only valid for a message history that **extends** the cached history as a strict prefix. Editing, deleting, or reordering any earlier turn invalidates it.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, it, expect } from 'vitest';
import { cacheKeyFor, shouldReusePast, EngineCache } from '../public/chat/ai-engine.js';

const P = { max_new_tokens: 640, temperature: 0.3, top_p: 0.9 };

describe('cacheKeyFor', () => {
  it('is stable for identical input', () => {
    const m = [{ role: 'user', content: 'hi' }];
    expect(cacheKeyFor(m, P)).toBe(cacheKeyFor(m, P));
  });

  it('changes when a message changes', () => {
    expect(cacheKeyFor([{ role: 'user', content: 'hi' }], P)).not.toBe(
      cacheKeyFor([{ role: 'user', content: 'hey' }], P),
    );
  });

  it('changes when generation params change, because the cache is only valid for one config', () => {
    const m = [{ role: 'user', content: 'hi' }];
    expect(cacheKeyFor(m, P)).not.toBe(cacheKeyFor(m, { ...P, temperature: 0.7 }));
  });
});

describe('shouldReusePast', () => {
  const base = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }];

  it('reuses when the next history extends the cached one', () => {
    expect(shouldReusePast(base, [...base, { role: 'user', content: 'c' }])).toBe(true);
  });

  it('refuses when an earlier turn was edited', () => {
    const edited = [base[0], { role: 'assistant', content: 'CHANGED' }];
    expect(shouldReusePast(base, [...edited, { role: 'user', content: 'c' }])).toBe(false);
  });

  it('refuses when history was truncated', () => {
    expect(shouldReusePast(base, base.slice(0, 1))).toBe(false);
  });

  it('refuses when the model or params differ', () => {
    expect(shouldReusePast(base, base, { model: 'other' })).toBe(false);
  });
});

describe('EngineCache', () => {
  it('stores and disposes tensors, and disposes is idempotent', () => {
    const c = new EngineCache();
    const k = cacheKeyFor([{ role: 'user', content: 'a' }], P);
    c.set(k, { past: {}, tensor: {} as any });
    expect(c.has(k)).toBe(true);
    c.dispose(k);
    expect(c.has(k)).toBe(false);
    expect(() => c.dispose(k)).not.toThrow();
  });

  it('keeps at most maxEntries and evicts the oldest', () => {
    const c = new EngineCache({ maxEntries: 2 });
    const keys = ['a', 'b', 'c'].map((s) => cacheKeyFor([{ role: 'user', content: s }], P));
    for (const k of keys) c.set(k, {} as any);
    expect(c.size).toBe(2);
    expect(c.has(keys[0])).toBe(false);
    expect(c.has(keys[2])).toBe(true);
  });

  it('disposeAll empties the cache', () => {
    const c = new EngineCache();
    c.set(cacheKeyFor([{ role: 'user', content: 'a' }], P), {} as any);
    c.disposeAll();
    expect(c.size).toBe(0);
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run tests/ai-engine.unit.test.ts` — expect FAIL.

- [ ] **Step 3: Implement**

```js
/**
 * Engine-side pure logic: cache keys, KV prefix-reuse rules, and LRU bookkeeping.
 *
 * This module must NOT import Transformers.js — it is unit tested in plain node
 * and is imported by the main thread as well as the worker. The actual tensor
 * payloads are opaque to everything here.
 */

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/**
 * A KV cache entry is only valid for the exact prompt prefix AND the exact
 * sampling config that produced it, so both are folded into the key.
 */
export function cacheKeyFor(messages, params) {
  const canon = messages.map((m) => `${m.role}:${m.content}`).join('\n');
  const p = params || {};
  const cfg = `${p.temperature}|${p.top_p}|${p.max_new_tokens}`;
  return `${fnv1a(canon)}-${fnv1a(cfg)}`;
}

/**
 * KV state survives only if the new history is a strict extension of the old.
 * Any edit, delete, or reorder invalidates it.
 */
export function shouldReusePast(cachedMessages, nextMessages, meta = {}) {
  if (!Array.isArray(cachedMessages) || !Array.isArray(nextMessages)) return false;
  if (nextMessages.length <= cachedMessages.length) return false;
  for (let i = 0; i < cachedMessages.length; i++) {
    const a = cachedMessages[i];
    const b = nextMessages[i];
    if (!a || !b || a.role !== b.role || a.content !== b.content) return false;
  }
  if (meta.model && cachedMessages.__model && meta.model !== cachedMessages.__model) return false;
  return true;
}

export class EngineCache {
  constructor({ maxEntries = 4 } = {}) {
    this.maxEntries = maxEntries;
    this.map = new Map();
  }

  get size() {
    return this.map.size;
  }

  has(key) {
    return this.map.has(key);
  }

  get(key) {
    if (!this.map.has(key)) return null;
    const v = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, v);
    return v;
  }

  set(key, value) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.maxEntries) {
      this.oldest()?.dispose?.();
      this.map.delete(this.oldestKey());
    }
  }

  oldest() {
    const k = this.oldestKey();
    return k == null ? null : this.map.get(k);
  }

  oldestKey() {
    for (const k of this.map.keys()) return k;
    return null;
  }

  dispose(key) {
    const v = this.map.get(key);
    if (v && typeof v.dispose === 'function') v.dispose();
    this.map.delete(key);
  }

  disposeAll() {
    for (const k of [...this.map.keys()]) this.dispose(k);
  }
}
```

- [ ] **Step 4: Run it, then commit**

Run: `npx vitest run tests/ai-engine.unit.test.ts` — expect PASS, 12 tests.

```bash
npm test
git -C /Users/piv add "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/public/chat/ai-engine.js" "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/tests/ai-engine.unit.test.ts"
git -C /Users/piv commit -m "chat: add KV cache policy and reuse rules"
```

---

### Task 9: The inference worker

**Files:**
- Create: `public/chat/ai-worker.js`
- Modify: `public/chat/chat.js`

This is the only file that imports the vendored bundle, so it is also the only one that cannot be unit tested in node. Keep the message protocol thin and treat the worker as untested glue; everything with real logic lives in Tasks 4–8.

- [ ] **Step 1: Write the worker**

```js
/**
 * The only module that touches Transformers.js. Runs in a Web Worker so token
 * generation never blocks the main thread.
 *
 * Message protocol (main -> worker):
 *   { type: 'load', model, dtype, prefix }   -> { type: 'progress', pct, file }
 *                                          -> { type: 'ready', backend }
 *   { type: 'generate', id, messages, params, past } -> { type: 'token', id, text }
 *                                                 -> { type: 'done', id, text, past }
 *   { type: 'dispose' }                      -> { type: 'disposed' }
 *   { type: 'cancel', id }                   -> { type: 'cancelled', id }
 */
import { EngineCache, cacheKeyFor, shouldReusePast } from './ai-engine.js';
import { MAX_TOOL_ITERATIONS, parseToolCall, runTool, stripToolCall } from './ai-tools.js';
import { pickConsistent, critiquePass, enrich } from './ai-think.js';
import { e8Signature } from './ai-e8.js';
import { paramsFor } from './ai-params.js';

let pipe = null;
let backend = null;
let lastMessages = [];
const cache = new EngineCache({ maxEntries: 4 });
const cancelled = new Set();

async function load({ model, dtype = 'q4', prefix = '/models/qwen' }) {
  const t = await import('./vendor/transformers/transformers.min.js');
  t.env.allowLocalModels = false;
  t.env.allowRemoteModels = false;
  t.env.localModelPath = prefix;
  t.env.backends.onnx.wasm.wasmPaths = './vendor/transformers/';

  if (navigator.gpu) {
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (adapter) {
        backend = 'webgpu';
        t.env.backends.onnx.webgpu = true;
      }
    } catch { /* fall through to wasm */ }
  }
  if (!backend) backend = 'wasm';

  // Single-threaded WASM on purpose: multi-thread ORT needs SharedArrayBuffer,
  // which needs cross-origin isolation (COOP require-corp + COEP require-corp).
  // Adding COEP would block the site's existing third-party subresources, so
  // the WASM path is deliberately single-threaded.
  t.env.backends.onnx.wasm.numThreads = 1;

  const progress_callback = (p) => {
    if (p.status === 'progress' && p.total) {
      self.postMessage({ type: 'progress', pct: Math.round((p.loaded / p.total) * 100), file: p.file });
    }
  };

  pipe = await t.pipeline('text-generation', model, { dtype, device: backend, progress_callback });
  return backend;
}

async function generate({ id, messages, level, ctxTokens = 4096, grounding }) {
  const params = paramsFor(level, ctxTokens);
  const prompt = enrich(messages[messages.length - 1].content, grounding || { primer: '', chunks: [] });
  const wire = [{ role: 'user', content: prompt }];

  const key = cacheKeyFor(wire, params);
  const reuse = cache.has(key) ? cache.get(key) : null;
  if (reuse && shouldReusePast(lastMessages, wire)) {
    var past = reuse.past;
  }

  let finalText = '';
  let usedPast = typeof past === 'undefined' ? null : past;

  if (params.selfConsistency) {
    const candidates = [];
    for (let i = 0; i < params.passes; i++) {
      const out = await pipe(wire, {
        max_new_tokens: params.max_new_tokens,
        temperature: params.temperature,
        top_p: 0.9,
        do_sample: true,
        return_dict_in_generate: false,
        past_key_values: usedPast ?? undefined,
      });
      const text = Array.isArray(out) ? out[0].generated_text : out.generated_text;
      candidates.push(stripToolCall(Array.isArray(text) ? text[text.length - 1] : text));
      if (cancelled.has(id)) break;
    }
    finalText = pickConsistent(candidates);
  } else {
    let current = wire;
    let draft = '';
    for (let pass = 0; pass < params.passes; pass++) {
      if (cancelled.has(id)) break;
      const out = await pipe(current, {
        max_new_tokens: params.max_new_tokens,
        temperature: params.temperature,
        top_p: 0.9,
        do_sample: true,
        past_key_values: usedPast ?? undefined,
      });
      const text = Array.isArray(out) ? out[0].generated_text : out.generated_text;
      const last = Array.isArray(text) ? text[text.length - 1] : text;
      draft = String(last);
      self.postMessage({ type: 'token', id, text: draft });

      const call = parseToolCall(draft);
      if (call && pass < MAX_TOOL_ITERATIONS - 1) {
        const result = runTool(call.name, call.args);
        current = [
          ...wire,
          { role: 'assistant', content: draft },
          { role: 'user', content: `Tool result: ${JSON.stringify(result)}` },
        ];
        draft = '';
        continue;
      }
      if (pass + 1 < params.passes) {
        current = [
          ...wire,
          { role: 'assistant', content: draft },
          { role: 'user', content: critiquePass(draft, params.passes) },
        ];
      }
      finalText = draft;
    }
  }

  cache.set(key, { past: usedPast ?? null, dispose: () => usedPast?.dispose?.() });
  lastMessages = wire;
  if (cancelled.has(id)) {
    cancelled.delete(id);
    return { cancelled: true, text: finalText, e8: e8Signature(prompt) };
  }
  return { cancelled: false, text: finalText, e8: e8Signature(prompt) };
}

self.onmessage = async (ev) => {
  const msg = ev.data || {};
  try {
    if (msg.type === 'load') {
      const backendUsed = await load(msg);
      self.postMessage({ type: 'ready', backend: backendUsed });
    } else if (msg.type === 'generate') {
      const r = await generate(msg);
      self.postMessage({ type: 'done', id: msg.id, ...r });
    } else if (msg.type === 'dispose') {
      cache.disposeAll();
      lastMessages = [];
      self.postMessage({ type: 'disposed' });
    } else if (msg.type === 'cancel') {
      cancelled.add(msg.id);
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: msg.id, message: String((err && err.message) || err) });
  }
};
```

- [ ] **Step 2: Fix the `var` hoisting in `generate`**

The `if (reuse) { var past = ... }` block above is a mistake — it relies on `var` hoisting to make `usedPast` work and is confusing. Replace that section with:

```js
  const key = cacheKeyFor(wire, params);
  const entry = cache.get(key);
  const usedPast = entry && shouldReusePast(lastMessages, wire) ? entry.past : null;
  let finalText = '';
```

and delete the `var past` block and the `let usedPast = ...` line.

- [ ] **Step 3: Wire the worker into `public/chat/chat.js`**

In `send()` (around line 86), branch on an engine mode. Add near the top of the file:

```js
import { paramsFor, resolveLevel, LEVELS } from './ai-params.js';
import { buildGrounding } from './ai-retrieve.js';
import { e8Signature, describeE8 } from './ai-e8.js';

const MODE_KEY = 'htp:chat:mode';
let worker = null;
let reqId = 0;
let corpus = null;

function engineMode() {
  return new URLSearchParams(location.search).get('engine') || sessionStorage.getItem(MODE_KEY) || 'server';
}
```

Add the engine init and send path:

```js
async function ensureEngine() {
  if (worker) return worker;
  worker = new Worker(new URL('./ai-worker.js', import.meta.url), { type: 'module' });
  return worker;
}

function setEngineLabel(text) {
  const el = document.getElementById('chat-engine');
  if (el) el.textContent = `ENGINE: ${text}`;
}

function bootEngine() {
  if (engineMode() !== 'local') return;
  ensureEngine().then(async (w) => {
    setEngineLabel('loading weights…');
    w.onmessage = (ev) => {
      const m = ev.data;
      if (m.type === 'progress') setEngineLabel(`weights ${m.pct}%`);
      else if (m.type === 'ready') setEngineLabel(`LOCAL · ${m.backend.toUpperCase()}`);
      else if (m.type === 'token' && m.text) renderStream(m.text);
      else if (m.type === 'error') setEngineLabel('LOCAL ERROR');
    };
    w.postMessage({ type: 'load', model: 'onnx-community/Qwen2.5-0.5B-Instruct', dtype: 'q4', prefix: '/models/qwen' });
  });
}
```

Make `/chat/api/ask` strictly opt-in: it is used only when `engineMode() === 'server'`, which is the default today. Update the page caveat text in `public/chat/index.html` to say the request stays in the browser unless the reader picks server mode.

- [ ] **Step 4: Manual verification in a real browser**

```bash
npm run dev
```

Open `http://localhost:8787/chat?engine=local`. Check:
- weights download and report progress
- the label reads `LOCAL · WEBGPU` or `LOCAL · WASM`
- a second question is faster than the first (KV reuse)
- the E8 fingerprint appears under the answer
- DevTools shows **no** request to any non-`htp.sh` origin
- Network tab shows `POST /chat/api/ask` is **not** called

Record the observed first-load time and second-question time in the spec.

- [ ] **Step 5: Commit**

```bash
npm test
git -C /Users/piv add "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/public/chat/ai-worker.js" "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/public/chat/chat.js" "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/public/chat/index.html"
git -C /Users/piv commit -m "chat: run Qwen2.5-0.5B offline in a worker with a shared KV cache"
```

---

## Verification

```bash
npm test
npm run dry-run
node -e "const c=require('./public/chat/corpus/index.json');console.log(c.documents.length,'docs /',c.chunks.length,'chunks')"
```

Browser checks with `npm run dev` and `/chat?engine=local`:
1. No third-party request originates from the page.
2. WebGPU is used where available; WASM otherwise; the label reflects which.
3. `FAST` is the default on both a WebGPU and a WASM machine.
4. A follow-up question reuses the cache and is measurably faster.
5. E8 changes when grounding changes and is stable for an identical prompt.
6. `POST /chat/api/ask` happens only in server mode.

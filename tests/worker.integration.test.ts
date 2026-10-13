import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawn, execFileSync } from 'child_process';
import { createServer } from 'net';
import { mkdtempSync, rmSync, symlinkSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { resolve, join } from 'path';

let wranglerProc: ReturnType<typeof spawn> | null = null;
let WRANGLER_PORT = 0;
let BASE_URL = '';
let SCRATCH = '';

/**
 * Run the Worker from a local-disk copy instead of the iCloud checkout.
 *
 * esbuild's recursive watcher wedges inside ScanBundle when it watches this
 * repo under ~/Library/Mobile Documents, killing workerd with
 * "fatal error: all goroutines are asleep - deadlock!". That crash is
 * indistinguishable from "server never started" when you are only waiting on
 * readiness, and it reproduces on unmodified code — so it is never a valid
 * excuse for a red suite. Same workaround as scripts/dev-stable.mjs.
 */
const syncScratch = (dest: string): void => {
  execFileSync('rsync', [
    '-a', '--delete',
    '--exclude', 'node_modules',
    '--exclude', '.git',
    '--exclude', '.venv-verify',
    '--exclude', '.wrangler',
    '--exclude', '__pycache__',
    '--exclude', 'scratch-test',
    `${process.cwd()}/`, `${dest}/`,
  ], { stdio: 'ignore' });
  const link = resolve(dest, 'node_modules');
  if (!existsSync(link)) symlinkSync(resolve(process.cwd(), 'node_modules'), link);
};

// Cold-start budget. This repo lives under ~/Library/Mobile Documents, so
// esbuild's recursive watcher crawls iCloud's directory on boot; a first run
// routinely needs well over the old 20s before workerd answers.
const READY_TIMEOUT_MS = 120000;

/**
 * Ask the OS for a free port instead of hardcoding one.
 *
 * 8787 is a common `wrangler dev` default and is frequently already held by an
 * unrelated project on this machine. The previous version resolved that by
 * `kill -9`-ing whatever owned the port — which tore down someone else's dev
 * server, and then still timed out, because the replacement workerd was not
 * ready in 20s. Binding an ephemeral port sidesteps both problems.
 */
const freePort = (): Promise<number> =>
  new Promise((res, rej) => {
    const srv = createServer();
    srv.once('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => res(port));
    });
  });

// Helper to wait for the dev server to be ready by polling
const waitForServer = async (timeoutMs = READY_TIMEOUT_MS) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      // Per-attempt timeout: a socket that accepts but never answers (workerd
      // still initializing) must not stall the readiness poll indefinitely.
      const resp = await fetch(`${BASE_URL}/`, { method: 'HEAD', signal: AbortSignal.timeout(2000) });
      // Own the port: only accept responses marked by THIS worker (a stray
      // `wrangler dev` for another project can answer without our marker).
      if (resp && resp.headers.get('x-htp-cache-v') !== null) {
        return true;
      }
    } catch (err) {
      // Connection refused, aborted timeouts, etc. - server not ready yet
    }
    await new Promise(res => setTimeout(res, 200));
  }
  return false;
};

/**
 * Start `wrangler dev` before the test suite runs, on a port we own.
 */
beforeAll(async () => {
  WRANGLER_PORT = await freePort();
  BASE_URL = `http://127.0.0.1:${WRANGLER_PORT}`;

  SCRATCH = mkdtempSync(join(tmpdir(), 'htp-itest-'));
  syncScratch(SCRATCH);

  wranglerProc = spawn('wrangler', ['dev', '--port', String(WRANGLER_PORT), '--ip', '127.0.0.1'], {
    cwd: SCRATCH,
    stdio: ['ignore', 'pipe', 'pipe'],
    // We don't want to use shell because of the deprecation warning
    shell: false,
  });

  // Wait for the server to be ready
  const ready = await waitForServer(READY_TIMEOUT_MS);
  if (!ready) {
    // If not ready, kill the process and throw an error
    if (wranglerProc) {
      wranglerProc.kill();
      wranglerProc = null;
    }
    throw new Error(`Wrangler dev server did not become ready on port ${WRANGLER_PORT} within ${READY_TIMEOUT_MS / 1000}s`);
  }
});

/**
 * Stop the dev server after the suite finishes — including the orphaned
 * workerd child that keeps the port bound.
 *
 * Safe to target the port by number now: it is an ephemeral port we allocated
 * ourselves, so nothing but our own workerd can be listening on it.
 */
afterAll(async () => {
  if (wranglerProc) {
    wranglerProc.kill();
    wranglerProc = null;
  }
  // Give wrangler a moment to reap its child before forcing the port shut.
  await new Promise(res => setTimeout(res, 800));
  if (SCRATCH) {
    // workerd can hold handles briefly; retry rather than leaving temp trees
    // behind in /tmp on every run.
    try {
      rmSync(SCRATCH, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* best effort */
    }
    SCRATCH = '';
  }
  if (!WRANGLER_PORT) return;
  try {
    // execFileSync, not execSync: no shell, so the port number cannot be
    // reinterpreted as anything but an argument.
    const pids = execFileSync('lsof', ['-t', `-iTCP:${WRANGLER_PORT}`, '-sTCP:LISTEN'], {
      encoding: 'utf8',
    }).trim();
    if (pids) {
      for (const pid of pids.split(/\s+/).filter(Boolean)) {
        try { process.kill(Number(pid), 'SIGKILL'); } catch { /* already gone */ }
      }
    }
  } catch {
    // Nothing listening — nothing to clean up.
  }
});

/**
 * Simple helper to fetch from the running worker.
 */
async function fetchWorker(path: string, init?: RequestInit) {
  const resp = await fetch(`${BASE_URL}${path}`, init);
  const text = await resp.text();
  return { status: resp.status, headers: resp.headers, body: text };
}

/**
 * --------------- YOUR TEST CASES ---------------
 */
describe('Cloudflare Worker integration (local)', () => {
  it('returns the homepage with correct headers', async () => {
    const res = await fetchWorker('/');
    expect(res.status).toBe(200);
    expect(res.body).toContain('<html'); // basic check for HTML
    // Check for some security headers
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('strict-transport-security')).toContain('max-age=63072000');
  });

  it('returns money.html for /money and /money/', async () => {
    // Test /money (clean URL)
    let res = await fetchWorker('/money');
    expect(res.status).toBe(200);
    // Check for a known string in money.html
    expect(res.body).toContain('HTP | MONEY'); // from the title tag

    // Test /money/
    res = await fetchWorker('/money/');
    expect(res.status).toBe(200);
    expect(res.body).toContain('HTP | MONEY');
  });

  it('returns 404 for a non-existent asset', async () => {
    const res = await fetchWorker('/nonexistent123');
    expect(res.status).toBe(404);
    // The worker returns plain text 404 for non-document requests
    expect(res.headers.get('content-type')).toMatch(/text\/plain/);
    expect(res.body).toBe('Not Found\n');
  });

  it('adds security headers to all responses', async () => {
    const res = await fetchWorker('/favicon.ico');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(res.headers.get('permissions-policy')).toContain('camera=()');
  });

  it('serves /osint (clean URL) with the visual GEOINT tool', async () => {
    for (const path of ['/osint', '/osint/']) {
      const res = await fetchWorker(path);
      expect(res.status).toBe(200);
      expect(res.body).toContain('HTP | OSINT');
    }
  });

  it('serves osint assets (page css/js + vendored leaflet)', async () => {
    const css = await fetchWorker('/osint/osint.css');
    expect(css.status).toBe(200);
    expect(css.headers.get('content-type')).toMatch(/text\/css/);
    const js = await fetchWorker('/osint/osint.js');
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toMatch(/text\/javascript/);
    for (const asset of ['/osint/vendor/leaflet/leaflet.js', '/osint/vendor/leaflet/leaflet.css']) {
      const res = await fetchWorker(asset);
      expect(res.status).toBe(200);
    }
  });

  it('serves globe mode assets (lazy module, css, generated data, vendored rules)', async () => {
    for (const [path, ctype] of [
      ['/osint/globe.js', /javascript/],
      ['/osint/globe.css', /text\/css/],
      ['/osint/vendor/globe/globe.gl.js', /javascript/],
      ['/osint/data/directory.json', /json/],
      ['/osint/data/planes.json', /json/],
      ['/osint/rules/index.json', /json/],
      ['/osint/rules/LICENSE', ''],
    ]) {
      const res = await fetchWorker(path);
      expect(res.status).toBe(200);
      if (ctype) expect(res.headers.get('content-type') || '').toMatch(ctype);
    }
  });

  it('rejects malformed osint api requests without hitting the network', async () => {
    const noBody = await fetch(BASE_URL + '/osint/api/analyze', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(noBody.status).toBe(400);
    expect((await noBody.json()).error).toMatch(/multipart|image/);

    const notImage = await fetch(BASE_URL + '/osint/api/analyze', {
      method: 'POST',
      headers: { 'content-type': 'image/jpeg' },
      body: new Uint8Array([1, 2, 3, 4]).buffer,
    });
    expect(notImage.status).toBe(400);
    expect((await notImage.json()).error).toMatch(/unsupported|empty/i);

    const badReverse = await fetchWorker('/osint/api/reverse?lat=999&lon=abc');
    expect(badReverse.status).toBe(400);

    const unknown = await fetchWorker('/osint/api/nope');
    expect(unknown.status).toBe(404);
  });

  it('validates /osint/api/iplookup without network', async () => {
    const missing = await fetchWorker('/osint/api/iplookup');
    expect(missing.status).toBe(400);
    const wild = await fetchWorker('/osint/api/iplookup?ip=not-an-ip');
    expect(wild.status).toBe(400);
  });

  it('validates /chat/api/ask without hitting the model', async () => {
    const get = await fetchWorker('/chat/api/ask');
    expect(get.status).toBe(405);
    const noMessages = await fetchWorker('/chat/api/ask', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    expect(noMessages.status).toBe(400);
    const badRole = await fetchWorker('/chat/api/ask', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'sys', content: 'x' }] }),
    });
    expect(badRole.status).toBe(400);
    const empty = await fetchWorker('/chat/api/ask', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
    });
    expect(empty.status).toBe(400);
  });

  it('rejects an oversized /chat/api/ask body', async () => {
    const big = 'x'.repeat(20000);
    const res = await fetchWorker('/chat/api/ask', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: big }] }),
    });
    expect(res.status).toBe(400);
  });

  it('rejects non-POST on /osint/api/intel/fetch and tolerates dev degradation', async () => {
    const res = await fetchWorker('/osint/api/intel/fetch');
    expect(res.status).toBe(405);
    // Opt-in test header stubs the feed/AI path (no real feeds, no model run).
    const post = await fetchWorker('/osint/api/intel/fetch', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-htp-intel-test': '1' },
      body: '{}',
    });
    expect(post.status).toBe(200);
    expect(Array.isArray(JSON.parse(post.body).stories)).toBe(true);
  });

  it('serves the /chat page and its assets', async () => {
    const page = await fetchWorker('/chat');
    expect(page.status).toBe(200);
    expect(page.body).toContain('zero:<b>/chat</b>');
    for (const asset of ['/chat/chat.css', '/chat/chat.js', '/chat/chat-parser.js']) {
      const res = await fetchWorker(asset);
      expect(res.status).toBe(200);
    }
  });

  it('serves /waf and /waf/ (hidden watchdog)', async () => {
    for (const path of ['/waf', '/waf/']) {
      const res = await fetchWorker(path);
      expect(res.status).toBe(200);
      expect(res.body).toContain('watchdog');
    }
  });

  it('returns /api/waf/status with engine + rule counts', async () => {
    const res = await fetchWorker('/api/waf/status');
    expect(res.status).toBe(200);
    const s = JSON.parse(res.body);
    expect(s.ok).toBe(true);
    expect(s.engine).toMatch(/^ngx_waf-/);
    expect(s.rules['user-agent']).toBe(46);
    expect(s.rules.url).toBe(18);
    expect(s.rules.args).toBe(31);
    expect(s.rules.method).toBe(8);
    expect(s.rules.header).toBe(6);
    expect(typeof s.counters.blocked).toBe('number');
    expect(typeof s.counters.passed).toBe('number');
    // Operator visibility into the challenge-secret state (dev fallback=false).
    expect(typeof s.config.challenge.secretSet).toBe('boolean');
  });

  it('keeps the WAF control plane read-only (non-GET → 405)', async () => {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await fetchWorker('/api/waf/status', { method, body: '{}' });
      expect(res.status, method).toBe(405);
    }
    const st = await fetchWorker('/api/waf/self-test', { method: 'POST', body: '{}' });
    expect(st.status).toBe(405);
  });

  it('/upload accepts multipart and rejects non-multipart with 400 (never 500)', async () => {
    const form = new FormData();
    form.append('file', new Blob(['hello upload'], { type: 'text/plain' }), 'a.txt');
    const ok = await fetchWorker('/upload', { method: 'POST', body: form });
    expect(ok.status).toBe(200);
    expect(ok.body).toContain('a.txt');

    for (const body of ['{}', 'raw text', new URLSearchParams({ a: 'b' }).toString()]) {
      const res = await fetchWorker('/upload', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      expect(res.status).toBe(400);
    }
  });

  it('strictly blocks attack tooling with a 403 + rule header', async () => {
    const res = await fetchWorker('/', { headers: { 'user-agent': 'sqlmap/1.0' } });
    expect(res.status).toBe(403);
    expect(res.headers.get('x-htp-waf-rule')).toContain('user-agent');
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('rejects disallowed methods with a 405 + method rule header', async () => {
    for (const method of ['PROPFIND', 'PUT', 'DELETE']) {
      const res = await fetchWorker('/', { method });
      expect(res.status, method).toBe(405);
      expect(res.headers.get('x-htp-waf-rule'), method).toContain('method');
    }
  });

  it('rejects oversized URI and multi-range floods with WAF limit statuses', async () => {
    const long = await fetchWorker('/' + 'a'.repeat(2100));
    expect(long.status).toBe(414);
    expect(long.headers.get('x-htp-waf-rule')).toBe('limit:uri');

    const range =
      'bytes=' + Array.from({ length: 101 }, (_, i) => `${i * 10}-${i * 10 + 9}`).join(',');
    const rng = await fetchWorker('/', { headers: { Range: range } });
    expect(rng.status).toBe(416);
    expect(rng.headers.get('x-htp-waf-rule')).toBe('range:segments');
  });

  it('blocks SQLi in query args on a protected page', async () => {
    const res = await fetchWorker('/osint/?q=union%20select');
    expect(res.status).toBe(403);
    expect(res.headers.get('x-htp-waf-rule')).toContain('args');
  });

  it('passes normal traffic without WAF headers', async () => {
    const res = await fetchWorker('/money/');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-htp-waf-rule')).toBeNull();
    expect(res.headers.get('x-htp-waf-monitor')).toBeNull();
  });

  it('serves /waf and /waf/ (hidden watchdog)', async () => {
    for (const path of ['/waf', '/waf/']) {
      const res = await fetchWorker(path);
      expect(res.status).toBe(200);
      expect(res.body).toContain('watchdog');
    }
  });

  it('serves the watchdog client asset and reports self-test blocked', async () => {
    const js = await fetchWorker('/js/waf-watchdog.js');
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toMatch(/javascript/);
    const st = await fetchWorker('/api/waf/self-test');
    expect(st.status).toBe(200);
    const body = JSON.parse(st.body);
    expect(body.ok).toBe(true);
    expect(body.blocked).toBe(true);
    expect(body.rule).toContain('user-agent');
  });

  it('serves /money/pixelman (Port of PixelMan under /money)', async () => {
    for (const path of ['/money/pixelman', '/money/pixelman/', '/money/pixelman/web/', '/money/pixelman/web/index.html']) {
      const res = await fetchWorker(path);
      expect(res.status).toBe(200);
      expect(res.body).toContain('E8 ROOT LATTICE');
    }
    const core = await fetchWorker('/money/pixelman/web/assets/e8-core.js');
    expect(core.status).toBe(200);
    expect(core.headers.get('content-type')).toMatch(/javascript/);
    expect(core.body).toContain('PixelManE8');
    const secure = await fetchWorker('/money/pixelman/web/assets/secure.js');
    expect(secure.status).toBe(200);
    expect(secure.headers.get('content-type')).toMatch(/javascript/);
  });

  it('serves the E8 panel assets referenced by /money', async () => {
    for (const [path, marker] of [
      ['/js/money-e8.mjs', 'startE8Panel'],
      ['/money/pixelman/web/assets/e8-core.js', 'PixelManE8'],
    ]) {
      const res = await fetchWorker(path);
      expect(res.status).toBe(200);
      expect(res.body).toContain(marker);
    }
  });

  it('does not WAF-flag its own control plane', async () => {
    for (const path of ['/api/waf/status', '/js/waf-watchdog.js', '/waf/']) {
      const res = await fetchWorker(path);
      expect(res.status).toBe(200);
      expect(res.headers.get('x-htp-waf-rule')).toBeNull();
    }
  });
});

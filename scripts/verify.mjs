#!/usr/bin/env node
/**
 * One-command asset + layout verification for htp.sh.
 *
 *   pnpm verify            # all pages, fresh dev server
 *   pnpm verify -- --keep  # leave the dev server running afterwards
 *   pnpm verify -- --base https://htp.sh   # verify production instead
 *
 * Why this wrapper exists, rather than just calling the Python scripts:
 *
 *  1. Port collision. Port 8787 is not reliably free on this machine; another
 *     wrangler dev may already own it, and a second bind silently produces a
 *     server that never answers. We probe for a free port instead of assuming.
 *
 *  2. The watcher crash. This repo lives under ~/Library/Mobile Documents, so
 *     esbuild's recursive watcher sees iCloud's churn and wedges; wrangler dies
 *     with a goroutine dump mid-run and every subsequent request is
 *     ERR_CONNECTION_REFUSED. The reliable workaround is to run the Worker from
 *     a scratch copy on local disk. We rsync, run there, and throw it away.
 *
 *  3. Chrome bootstrap. Selenium Manager fetches a matching chromedriver on
 *     first use, which is slow and must not happen inside a failing test run.
 *
 * Every stage is a gate: the Python verifiers only run against a server that
 * actually answered, so a dead server can never be reported as "0 broken
 * assets" -- which is exactly the false negative that cost an hour once.
 */

import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PY = resolve(ROOT, ".venv-verify/bin/python");
const argv = process.argv.slice(2);
const keep = argv.includes("--keep");
const baseArg = argv.includes("--base") ? argv[argv.indexOf("--base") + 1] : "";

/** Ports tried in order; 8787 is deliberately last (known to be contested). */
const PORT_PREFERENCE = [8788, 8789, 8790, 8791, 8899];

function freePort(preferred) {
  return new Promise((resolvePort) => {
    const srv = createServer();
    srv.once("error", () => {
      if (preferred && preferred !== PORT_PREFERENCE[0]) {
        resolvePort(freePort(null));
        return;
      }
      // Fall through to the preference list.
      for (const p of PORT_PREFERENCE) {
        if (p === PORT_PREFERENCE[0]) continue;
        resolvePort(freePort(p));
        return;
      }
      resolvePort(0);
    });
    srv.listen(preferred || 0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolvePort(port));
    });
  });
}

function sh(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { stdio: "inherit", cwd: ROOT, ...opts });
}

/** Poll until the dev server answers, or give up. */
async function waitForServer(base, ms = 120000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(base + "/", { signal: AbortSignal.timeout(8000) });
      if (r.status > 0) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return false;
}

function ensurePython() {
  if (existsSync(PY)) return true;
  console.error("\n  Missing .venv-verify. Create it once with:\n");
  console.error("    python3 -m venv .venv-verify");
  console.error("    .venv-verify/bin/pip install selenium\n");
  return false;
}

function syncScratch(dest) {
  mkdirSync(dest, { recursive: true });
  const r = sh("rsync", [
    "-a", "--delete",
    "--exclude", "node_modules",
    "--exclude", ".git",
    "--exclude", ".venv-verify",
    "--exclude", ".wrangler",
    "--exclude", "__pycache__",
    ROOT + "/", dest + "/",
  ]);
  if (r.status !== 0) throw new Error("rsync into scratch failed");
  const link = resolve(dest, "node_modules");
  if (!existsSync(link)) {
    try {
      symlinkSync(resolve(ROOT, "node_modules"), link);
    } catch (e) {
      console.error("  could not symlink node_modules into scratch:", e.message);
    }
  }
}

async function main() {
  if (!ensurePython()) process.exit(2);

  // --- Remote mode: verify a deployed Worker, start nothing. ---
  if (baseArg) {
    console.log(`\n  Verifying remote: ${baseArg}\n`);
    const r = sh(PY, [resolve(ROOT, "scripts/verify_assets.py"), "--base", baseArg]);
    process.exit(r.status ?? 1);
  }

  // --- Local mode: scratch copy + private port. ---
  const port = await freePort(PORT_PREFERENCE[0]);
  const scratch = resolve(tmpdir(), `htp-verify-${process.pid}`);
  const base = `http://127.0.0.1:${port}`;

  console.log(`\n  scratch : ${scratch}`);
  console.log(`  port    : ${port}`);
  syncScratch(scratch);

  const wrangler = resolve(ROOT, "node_modules/wrangler/bin/wrangler.js");
  // --persist-to is explicit, not inherited. workerd keeps its Sentry database
  // (and miniflare cache) under the persist dir, and SQLite allows a single
  // writer: two workerd instances sharing one state dir make the second abort
  // with `SQLITE_BUSY (SQLITE_BUSY_RECOVERY)`. Defaulting to `.wrangler/state`
  // in the scratch cwd is only isolated by accident, so state it outright —
  // that way `pnpm verify` can never contend with a `pnpm run dev` you have
  // running in the real project directory.
  const dev = spawn("node", [wrangler, "dev", "--port", String(port), "--ip", "127.0.0.1",
                             "--persist-to", resolve(scratch, ".wrangler/state")], {
    cwd: scratch,
    stdio: ["ignore", "pipe", "pipe"],
    // Own process group, so cleanup can signal wrangler AND the workerd +
    // inner-CLI processes it forks. Without this, dev.kill() only reaps the
    // `node` wrapper and leaves orphaned workerd listeners holding the port —
    // which is how a later run finds 8788 "free" on paper while a half-dead
    // server is still around, then loses the origin mid-probe.
    detached: true,
  });
  let log = "";
  dev.stdout.on("data", (d) => (log += d));
  dev.stderr.on("data", (d) => (log += d));

  let cleaned = false;
  const sleepSync = (ms) => {
    // process.exit() below runs before any pending timer, so teardown has to be
    // synchronous or it never happens.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  };
  const groupAlive = (pid) => {
    try { process.kill(-pid, 0); return true; } catch { return false; }
  };
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (keep) return;
    try { process.kill(-dev.pid, "SIGTERM"); } catch { /* already gone */ }
    for (let i = 0; i < 15 && groupAlive(dev.pid); i++) sleepSync(100);
    if (groupAlive(dev.pid)) {
      try { process.kill(-dev.pid, "SIGKILL"); } catch { /* already gone */ }
      for (let i = 0; i < 10 && groupAlive(dev.pid); i++) sleepSync(100);
    }
    try { rmSync(scratch, { recursive: true, force: true }); } catch { /* best effort */ }
  };
  process.on("exit", cleanup);
  process.on("SIGINT", () => { cleanup(); process.exit(130); });
  process.on("SIGTERM", () => { cleanup(); process.exit(143); });

  // A crashed dev server invalidates every gate that follows, so surface it
  // loudly instead of letting the Python probes report 48 phantom 404s.
  let exited = null;
  dev.on("exit", (code, signal) => { exited = { code, signal }; });
  const assertAlive = (gate) => {
    if (!exited) return;
    console.error(
      `\n  Dev server exited during "${gate}" (code=${exited.code} signal=${exited.signal}).\n` +
      `  Results are unreliable. Last output:\n\n${log.split("\n").slice(-30).join("\n")}\n`
    );
    cleanup();
    process.exit(2);
  };

  if (!(await waitForServer(base))) {
    console.error("\n  Dev server never became ready. Last output:\n");
    console.error(log.split("\n").slice(-30).join("\n"));
    cleanup();
    process.exit(2);
  }
  console.log(`  ready   : ${base}\n`);

  // --- Gates. Each must run against a server that is still alive. ---
  const steps = [
    ["assets + layout", "scripts/verify_assets.py", ["--base", base, "--settle", "6"]],
    ["media gate", "scripts/verify_media_gate.py", ["--base", base]],
    ["partial nav", "scripts/verify_nav.py", ["--base", base]],
    ["CLS attribution", "scripts/diagnose_cls.py", ["--base", base, "--path", "/"]],
    ["critical CSS", "scripts/critical_css_audit.py", ["--base", base, "--path", "/"]],
  ];

  let failed = 0;
  for (const [label, script, extra] of steps) {
    console.log(`\n${"-".repeat(78)}\n  ${label}\n${"-".repeat(78)}`);
    if (!(await waitForServer(base, 15000))) {
      console.error(`  dev server died before "${label}" -- aborting rather than reporting a false pass`);
      failed = 2;
      break;
    }
    const r = sh(PY, [resolve(ROOT, script), ...extra]);
    assertAlive(label);
    if (r.status !== 0) failed = r.status ?? 1;
  }

  if (keep) {
    console.log(`\n  --keep: dev server left running at ${base}`);
    console.log(`  scratch copy: ${scratch}\n`);
  } else {
    cleanup();
  }
  process.exit(failed);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});

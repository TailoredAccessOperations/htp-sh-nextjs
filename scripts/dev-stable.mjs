#!/usr/bin/env node
/**
 * Dev server that survives this repo living in iCloud Drive.
 *
 *   pnpm dev:stable
 *   pnpm dev:stable -- --port 8791
 *
 * Problem: `wrangler dev` bundles the Worker with esbuild and watches it. This
 * repo is under ~/Library/Mobile Documents, so esbuild's recursive watcher picks
 * up iCloud's atomic-rename churn, wedges inside ScanBundle, and kills the whole
 * process with:
 *
 *   fatal error: all goroutines are asleep - deadlock!
 *   ... internal/bundler.ScanBundle ... api.(*internalContext).Watch ...
 *
 * The first request usually still succeeds (200 in ~12s), so it looks like the
 * server is fine right up until it dies. Baseline and patched code both crash,
 * which is how you can tell it is the watcher and not your change.
 *
 * Fix: never let esbuild watch the iCloud copy. Rsync the tree to local scratch,
 * run wrangler from there, and watch the real tree ourselves, re-syncing on
 * change. Hot reload still works; the watcher that used to crash watches /tmp.
 *
 * Rejected alternatives:
 *   - `wrangler dev --no-bundle` skips esbuild entirely, but workerd then cannot
 *     resolve sibling ESM imports ("No such module \"security.js\"") without
 *     adding module rules to wrangler.jsonc. Not worth the config surface.
 *   - Telling esbuild to ignore the dir does not help; the deadlock is in the
 *     rebuild triggered by the rename, not in scanning a large tree.
 */

import { spawn, spawnSync } from "node:child_process";
import { watch } from "node:fs";
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);

function portFlag() {
  const i = argv.indexOf("--port");
  if (i !== -1 && argv[i + 1]) return argv[i + 1];
  return null;
}

const PORT = portFlag() || process.env.HTP_DEV_PORT || "8791";
const SCRATCH = resolve(tmpdir(), `htp-dev-${process.pid}`);

const EXCLUDES = [
  "node_modules",
  ".git",
  ".venv-verify",
  ".wrangler",
  "__pycache__",
  "scratch-test",
];

function sh(cmd, args) {
  return spawnSync(cmd, args, { encoding: "utf8" });
}

function syncScratch() {
  mkdirSync(SCRATCH, { recursive: true });
  const args = ["-a", "--delete"];
  for (const e of EXCLUDES) args.push("--exclude", e);
  const r = sh("rsync", [...args, ROOT + "/", SCRATCH + "/"]);
  if (r.status !== 0) {
    console.error("  rsync into scratch failed:", r.stderr || r.stdout);
    return false;
  }
  const link = resolve(SCRATCH, "node_modules");
  if (!existsSync(link)) {
    try {
      symlinkSync(resolve(ROOT, "node_modules"), link);
    } catch (e) {
      console.error("  could not symlink node_modules into scratch:", e.message);
    }
  }
  return true;
}

function main() {
  console.log(`\n  htp dev (iCloud-safe)`);
  console.log(`  root    : ${ROOT}`);
  console.log(`  scratch : ${SCRATCH}`);
  console.log(`  port    : ${PORT}\n`);

  if (!syncScratch()) process.exit(1);

  // Re-sync on real-tree edits, debounced so a burst of saves is one rsync.
  let timer = null;
  let resyncing = false;
  const bump = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (resyncing) return;
      resyncing = true;
      if (syncScratch()) {
        console.log("  [dev:stable] synced");
      }
      resyncing = false;
    }, 150);
  };

  const watchers = [];
  for (const dir of ["src", "public", "data"]) {
    const p = resolve(ROOT, dir);
    if (existsSync(p)) {
      try {
        watchers.push(watch(p, { recursive: true }, bump));
      } catch {
        // recursive watch is supported on darwin/win32; degrade to flat.
        try {
          watchers.push(watch(p, bump));
        } catch (e) {
          console.error(`  could not watch ${dir}:`, e.message);
        }
      }
    }
  }

  const wrangler = resolve(ROOT, "node_modules/wrangler/bin/wrangler.js");
  const child = spawn(
    process.execPath,
    [wrangler, "dev", "--port", PORT, "--persist-to", resolve(SCRATCH, ".wrangler/state")],
    { cwd: SCRATCH, stdio: "inherit" }
  );

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearTimeout(timer);
    for (const w of watchers) {
      try {
        w.close();
      } catch {
        /* best effort */
      }
    }
    try {
      // workerd can still hold handles for a moment after SIGTERM.
      rmSync(SCRATCH, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      console.error(`  could not remove ${SCRATCH}; safe to delete manually.`);
    }
  };

  process.on("SIGINT", () => {
    child.kill("SIGINT");
    cleanup();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    child.kill("SIGTERM");
    cleanup();
    process.exit(0);
  });

  child.on("exit", (code) => {
    cleanup();
    process.exit(code ?? 0);
  });
}

main();

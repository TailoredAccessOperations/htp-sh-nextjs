#!/usr/bin/env node
/**
 * Generate data/waf/*.json from ngx_waf's assets/rules files (ADD-SP, BSD-3).
 * Rule strings are copied byte-identical from upstream; the generator is the
 * only writer of these files so fidelity is guaranteed by construction.
 *
 *   node scripts/build-waf-rules.mjs [--src <upstream-assets/rules>] [-o <outDir>] [--check]
 *
 * --check   verifies committed JSON still matches upstream (parity guard).
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const DEFAULT_SRC = '/var/folders/nc/7tkqb1t13nz8z5mflvg04_wh0000gn/T/opencode/ngx_waf/assets/rules';
const DEFAULT_OUT = resolve('data/waf');
const RULE_FILES = ['url', 'args', 'post', 'cookie', 'referer', 'user-agent'];
const EXCEPTION_FILES = ['white-url', 'white-referer', 'ip-black', 'ip-white'];
const CC_DEFAULTS = { ratePerMinute: 100, blockMs: 30000, windowMs: 60000 };

function loadLines(file) {
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim() !== '');
}

function build(srcDir) {
  const out = {};
  for (const name of RULE_FILES) {
    out[name] = loadLines(join(srcDir, name)).map((rule, i) => ({
      rule,
      note: `${name}#${i + 1}`,
      level: 'high',
    }));
  }
  for (const name of EXCEPTION_FILES) out[name] = [];
  out.cc = CC_DEFAULTS;
  return out;
}

function writeAll(outDir, data) {
  mkdirSync(outDir, { recursive: true });
  for (const [name, value] of Object.entries(data)) {
    writeFileSync(join(outDir, `${name}.json`), `${JSON.stringify(value, null, 2)}\n`);
  }
}

function check(srcDir, outDir) {
  const data = build(srcDir);
  let bad = 0;
  for (const [name, value] of Object.entries(data)) {
    const committed = JSON.parse(readFileSync(join(outDir, `${name}.json`), 'utf8'));
    if (JSON.stringify(committed) !== JSON.stringify(value)) {
      console.error(`MISMATCH: ${name}.json`);
      bad += 1;
    } else {
      console.log(`OK: ${name}.json (${Array.isArray(value) ? value.length : 'config'})`);
    }
  }
  if (bad > 0) process.exit(1);
}

const args = process.argv.slice(2);
const srcDir = args.includes('--src') ? args[args.indexOf('--src') + 1] : DEFAULT_SRC;
const outDir = args.includes('-o') ? resolve(args[args.indexOf('-o') + 1]) : DEFAULT_OUT;
if (args.includes('--check')) check(srcDir, outDir);
else writeAll(outDir, build(srcDir));
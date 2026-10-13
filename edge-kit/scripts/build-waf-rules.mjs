#!/usr/bin/env node
/**
 * build-waf-rules.mjs — the ONLY writer of data/waf/*.json.
 *
 * Rule strings are copied byte-identical from ngx_waf's assets/rules files
 * (ADD-SP, BSD-3-Clause). Because this generator is the only writer, fidelity
 * to upstream is guaranteed by construction: you can always reproduce the
 * committed JSON from upstream and diff it.
 *
 * Usage:
 *   node scripts/build-waf-rules.mjs [--src <upstream-assets/rules>] [-o <outDir>]
 *   node scripts/build-waf-rules.mjs --check [--src <dir>] [-o <outDir>]
 *
 *   --src   upstream rules directory (default: ./vendor/ngx_waf/assets/rules)
 *   -o      output directory      (default: ./data/waf)
 *   --check verify the committed JSON still matches upstream (parity guard);
 *           exits non-zero on any drift. Wire this into CI.
 *
 * Fetch upstream with:
 *   git clone --depth 1 https://github.com/ADD-SP/ngx_waf vendor/ngx_waf
 *
 * Weight assignment (`applyWeights`) is the one piece of local policy, not
 * upstream data: see WEIGHTS below and docs/ARCHITECTURE.md § "Rule weights".
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** Rule files copied verbatim from upstream (one regex per line). */
const RULE_FILES = ['url', 'args', 'post', 'cookie', 'referer', 'user-agent'];

/** Exception lists — shipped EMPTY, wired for operator use. */
const EXCEPTION_FILES = ['white-url', 'white-referer', 'ip-black', 'ip-white'];

/** Rate-limit defaults. Overridable at runtime via SITE_WAF_CC_* vars. */
const CC_DEFAULTS = {
  ratePerMinute: 100,
  blockMs: 30000,
  windowMs: 60000,
  // Gate 13 asset class: large budget, short block (see ccClass in src/waf.js).
  assetRatePerMinute: 1200,
  assetBlockMs: 5000,
};

/**
 * Bare-word rules — patterns that are ordinary TOPIC vocabulary on a
 * security-focused site, not attack syntax. Weight 1 instead of the default 3
 * so prompt-route scoring can tell "user asked about eval()" from "user sent
 * an actual RCE payload".
 *
 * Keyed by `${file}#${1-based line}` so a rule stays identifiable when the
 * upstream file changes. Add an entry here and re-run; never edit the weight
 * in the generated JSON.
 */
const WEIGHTS = {
  'post#13': 1, // system(
  'post#16': 1, // java.lang
};

/**
 * Weight applied to every post rule that WEIGHTS does not mention.
 * scoreBody() reads `weight` off each compiled post rule, so it must ALWAYS be
 * present in the generated post JSON — a rule with no weight would score
 * `undefined` and quietly fail to trip the threshold.
 *
 * Weights exist only for `post`, because `post` is the only file that is
 * scored rather than matched for presence: every other file hard-blocks on the
 * first hit and has no notion of a threshold.
 */
const DEFAULT_POST_WEIGHT = 3;

/**
 * Number of upstream lines each rule file had at the pinned commit, used to guard
 * the overlay below against silent breakage. If upstream ever edits a file this
 * build throws instead of silently renumbering the local rules underneath the
 * note-based WEIGHTS map.
 */
const UPSTREAM_LINES = {
  url: 6,
  args: 22,
  post: 19,
  cookie: 20,
  referer: 6,
  'user-agent': 28,
};

/**
 * Locally authored rules, appended after the upstream lines of their file.
 *
 * Upstream is SQLi/RCE-flavoured and thin on several things this kit is actually
 * deployed behind: VCS and secret-file paths, server-status endpoints, WordPress,
 * traversal, shell/RCE primitives, SSRF to cloud metadata, and a scanner
 * user-agent denylist. All of that is load-bearing here.
 *
 * This overlay is why the generator must NOT simply overwrite the committed JSON.
 * Without it a regeneration silently deleted 59 live rules, which is exactly the
 * quiet security regression the --check guard exists to prevent.
 *
 * Order is stable: upstream lines first, then these, in the order below. The note
 * of a local rule is therefore upstreamCount + index — see UPSTREAM_LINES.
 */
const LOCAL_RULES = {
  // url: 6 upstream + 12 local
  url: [
    '(?i)(?:\\.git/(?:config|HEAD|index|packed-refs|refs|logs))', // VCS metadata: .git/config, HEAD, packed-refs
    '(?i)(?:\\.env(?:\\.[-\\w]+)?$)', // Dumped environment / secret files
    '(?i)\\.(?:swp|swo|tmp|orig|rej|sqlite|sqlite3|dump|dmp|db)$', // Editor, patch and database leftovers
    '(?i)(?:/[^/]+\\.(?:php|jsp|jspx|asp|aspx|do|action))$', // Server-side script files (LFI / RCE probes)
    '(?i)(?:/(?:server-status|server-info|nginx_status)(?:/|$))', // Server status and internal metrics endpoints
    '(?i)(?:\\.(?:htpasswd|htgroup|bashrc|sh_history|zsh_history|hgrc|gitconfig)$)', // Credential files and shell history
    '(?i)(?:/(?:phpinfo|test|setup|install|info)\\.php)', // phpinfo() and installer/setup scripts
    '(?i)(?:/(?:wp-admin|wp-login\\.php|wp-includes|wp-content/plugins?)(?:/|$))', // WordPress admin, login and plugin paths
    '(?i)(?:/(?:cgi-bin|fcgi|fastcgi)(?:/|$))|\\.(?:pl|py|pyc|sh|bash)$', // CGI gateways and interpreted scripts
    '(?i)(?:\\.\\./|%2e%2e)', // Directory traversal, encoded and raw
    '(?i)\\.(?:DS_Store|localized)$', // macOS directory metadata
    '(?i)(?:/(?:shell|c99|r57|webshell|backdoor|hack)(?:\\.(?:php|asp|aspx|jsp|pl|py))?(?:/|$))', // Web shells and backdoor names
  ],
  // args: 22 upstream + 9 local
  args: [
    '(?i)(?:0x[0-9a-fA-F]{8,})', // Long hex literals: shellcode and binary payloads
    '(?i)\\b(?:insert|update|delete|drop|alter|truncate|create|replace)\\b\\s+(?:into|table|from|set)\\b', // Destructive SQL: DDL
    '(?i)(?:;\\s*(?:drop|delete|insert|update|alter|create|truncate|select)\\b)', // Stacked statements and comment-hidden SQL
    '(?i)(?:/\\*|--\\s|waitfor\\s+delay\\b)', // Schema enumeration
    '(?i)\\b(?:pg_catalog|sqlite_master|mysql\\.(?:user|db|columns|tables))\\b', // SSRF: loopback, RFC1918, cloud metadata
    '(?i)(?:https?://(?:127\\.|10\\.|192\\.168\\.|172\\.(?:1[6-9]|2\\d|3[01])\\.)|169\\.254\\.169\\.254|metadata\\.google\\.internal)', // Shell command execution after a metacharacter
    '(?i)(?:[`|;&])\\s*(?:id|whoami|uname|cat|wget|curl|nc|ncat|bash|sh|cmd|powershell|type|ls|pwd)\\b', // Shell command substitution
    '(?i)\\$\\((?:whoami|id|pwd|uname|ifconfig|wget|curl)\\)', // Reflected XSS and cookie exfiltration
    '(?i)(?:<script|javascript:|vbscript:|data:text/html|document\\.cookie|alert\\s*\\()', // alert() sink, for sites that legitimately discuss XSS
  ],
  // post: 19 upstream + 7 local
  post: [
    '(?i)\\b(?:insert|update|delete|drop|alter|truncate|create|replace)\\b\\s+(?:into|table|from|set)\\b', // Destructive SQL: DDL
    '(?i)(?:;\\s*(?:drop|delete|insert|update|alter|create|truncate|select)\\b)', // Stacked statements and comment-hidden SQL
    '(?i)(?:/\\*|--\\s|waitfor\\s+delay\\b)', // Schema enumeration
    '(?i)\\b(?:pg_catalog|sqlite_master|mysql\\.(?:user|db|columns|tables))\\b', // SSRF: loopback, RFC1918, cloud metadata
    '(?i)(?:https?://(?:127\\.|10\\.|192\\.168\\.|172\\.(?:1[6-9]|2\\d|3[01])\\.)|169\\.254\\.169\\.254|metadata\\.google\\.internal)', // Shell command execution after a metacharacter
    '(?i)(?:[`|;&])\\s*(?:id|whoami|uname|cat|wget|curl|nc|ncat|bash|sh|cmd|powershell|type|ls|pwd)\\b', // Reflected XSS and cookie exfiltration
    '(?i)(?:<script|javascript:|vbscript:|data:text/html|document\\.cookie)', // alert() sink, for sites that legitimately discuss XSS
  ],
  // cookie: 20 upstream + 5 local
  cookie: [
    '(?i)(?:/proc/self/|\\.git/(?:config|HEAD|refs|logs|index)|\\.env(?:\\.[-\\w]+)?$)', // Local file disclosure and VCS/secrets in a cookie
    '(?i)\\b(?:insert|update|delete|drop|alter|truncate|create|replace)\\b\\s+(?:into|table|from|set)\\b', // Destructive SQL carried in a cookie
    '(?i)(?:;\\s*(?:drop|delete|insert|update|alter|create|truncate|select)\\b)', // Stacked statements and comment-hidden SQL
    '(?i)(?:<script|javascript:|vbscript:|data:text/html|document\\.cookie)', // Reflected XSS and cookie exfiltration
    '(?i)(?:https?://(?:127\\.|10\\.|192\\.168\\.|172\\.(?:1[6-9]|2\\d|3[01])\\.)|169\\.254\\.169\\.254)', // SSRF: loopback, RFC1918
  ],
  // referer: 6 upstream + 8 local
  referer: [
    '(?i)(?:\\.git/(?:config|HEAD|index|packed-refs|refs|logs))', // VCS metadata: .git/config, HEAD, packed-refs
    '(?i)(?:\\.env(?:\\.[-\\w]+)?$)', // Dumped environment / secret files
    '(?i)(?:https?://[^/]*/.*\\.(?:swp|swo|tmp|orig|rej|sqlite|sqlite3|dump|dmp|db)$)', // Editor, patch and database leftovers in a path
    '(?i)(?:/(?:server-status|server-info|nginx_status))', // Server status and internal metrics endpoints
    '(?i)(?:\\.(?:htpasswd|htgroup|bashrc|sh_history|zsh_history|gitconfig)$)', // Credential files and shell history
    '(?i)(?:/(?:wp-admin|wp-login\\.php|wp-includes|wp-content/plugins?)(?:/|$))', // WordPress admin, login and plugin paths
    '(?i)(?:/(?:cgi-bin|fcgi|fastcgi)(?:/|$))|\\.(?:pl|py|pyc|sh)$', // CGI gateways and interpreted scripts
    '(?i)(?:\\.\\./)', // Directory traversal
  ],
  // user-agent: 28 upstream + 18 local
  'user-agent': [
    '(?i)(?:masscan)', // masscan
    '(?i)(?:wpscan)', // wpscan
    '(?i)(?:acunetix)', // acunetix
    '(?i)(?:appscan)', // appscan
    '(?i)(?:nessus)', // nessus
    '(?i)(?:openvas)', // openvas
    '(?i)(?:nuclei)', // nuclei
    '(?i)(?:dirsearch|gobuster|feroxbuster|ffuf)', // dirsearch / gobuster / feroxbuster / ffuf
    '(?i)(?:burpsuite)', // burpsuite
    '(?i)(?:shodan|censys|zoomeye)', // shodan / censys / zoomeye
    '(?i)(?:zmap)', // zmap
    '(?i)(?:jsql|fuzzilli|radamsa|honggfuzz)', // jsfuzz / fuzzilli / radamsa / honggfuzz
    '(?i)(?:afl-fuzz)', // afl-fuzz
    '(?i)(?:GPTBot|ChatGPT-User|OAI-SearchBot)', // OpenAI crawlers: GPTBot, ChatGPT-User, OAI-SearchBot
    '(?i)(?:ClaudeBot|Claude-Web)', // Anthropic crawlers: ClaudeBot, Claude-Web
    '(?i)(?:Bytespider|CCBot)', // AI scraping/training crawlers: Bytespider, CCBot
    '(?i)(?:PerplexityBot|Google-Extended|Deepseek|AI2Bot)', // Research and indexing crawlers: PerplexityBot, Google-Extended, Deepseek, AI2Bot
    '(?i)(?:Kodi|XBMC|winhttp)', // Media-center and generic script clients: Kodi, XBMC, winhttp
  ],
};

function loadLines(file) {
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim() !== '');
}

function build(srcDir) {
  const out = {};
  for (const name of RULE_FILES) {
    const lines = loadLines(join(srcDir, name));
    if (LOCAL_RULES[name]) {
      const expected = UPSTREAM_LINES[name];
      if (lines.length !== expected) {
        throw new Error(
          `upstream ${name} has ${lines.length} rules but UPSTREAM_LINES records ${expected}. ` +
            `Upstream changed: re-pin WAF_ENGINE, re-check that the ${LOCAL_RULES[name].length} ` +
            `local ${name} rules still belong, and update the notes.`,
        );
      }
      lines.push(...LOCAL_RULES[name]);
    }
    out[name] = lines.map((rule, i) => {
      const note = `${name}#${i + 1}`;
      const entry = { rule, note, level: 'high' };
      if (name === 'post') entry.weight = WEIGHTS[note] ?? DEFAULT_POST_WEIGHT;
      return entry;
    });
  }
  for (const name of EXCEPTION_FILES) out[name] = [];
  out.cc = CC_DEFAULTS;
  return out;
}

function writeAll(outDir, data) {
  mkdirSync(outDir, { recursive: true });
  for (const [name, value] of Object.entries(data)) {
    writeFileSync(join(outDir, `${name}.json`), `${JSON.stringify(value, null, 2)}\n`);
    console.log(`wrote ${name}.json (${Array.isArray(value) ? `${value.length} rules` : 'config'})`);
  }
}

function check(srcDir, outDir) {
  const data = build(srcDir);
  let bad = 0;
  for (const [name, value] of Object.entries(data)) {
    const path = join(outDir, `${name}.json`);
    let committed;
    try {
      committed = JSON.parse(readFileSync(path, 'utf8'));
    } catch (err) {
      console.error(`MISSING/UNREADABLE: ${name}.json (${err.message})`);
      bad += 1;
      continue;
    }
    if (JSON.stringify(committed) !== JSON.stringify(value)) {
      console.error(`MISMATCH: ${name}.json — committed data differs from upstream + LOCAL_RULES.`);
      console.error(`  re-generate: node scripts/build-waf-rules.mjs --src ${srcDir} -o ${outDir}`);
      bad += 1;
    } else {
      console.log(`OK: ${name}.json (${Array.isArray(value) ? `${value.length} rules` : 'config'})`);
    }
  }
  if (bad > 0) {
    console.error(`\n${bad} file(s) out of parity with upstream.`);
    process.exit(1);
  }
  console.log('\nAll rule data matches upstream.');
}

const args = process.argv.slice(2);

/** Read `--flag value`, accepting both the short and long spelling of each. */
function opt(shortName, longName, fallback) {
  for (const name of [shortName, longName]) {
    const i = args.indexOf(name);
    if (i !== -1) {
      const value = args[i + 1];
      if (value === undefined) throw new Error(`${name} needs a value`);
      return value;
    }
  }
  return fallback;
}

const srcDir = resolve(opt('--src', '--source', 'vendor/ngx_waf/assets/rules'));
const outDir = resolve(opt('-o', '--out', 'data/waf'));

try {
  if (args.includes('--check')) check(srcDir, outDir);
  else writeAll(outDir, build(srcDir));
} catch (err) {
  console.error(`\nbuild-waf-rules: ${err.message}`);
  process.exit(1);
}

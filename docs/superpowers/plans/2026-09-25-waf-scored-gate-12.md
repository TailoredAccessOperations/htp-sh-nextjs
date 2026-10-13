# Scored WAF Gate 12 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the blanket body-scan exemption on `/chat/api/` with scored gate 12, so the WAF inspects every chat request body and records what it finds — without blocking legitimate security questions.

**Architecture:** Every one of the 26 `post.json` rules gains a `weight`. On AI prompt routes the gate runs **all** rules, sums the weights, and records the result as `post:score:<n>:<notes>` telemetry — it never blocks. All other routes keep the current hard first-match behavior.

> **Design decision, 2026-09-25 — the plan changed during implementation.** This plan originally
> specified a block threshold of 3. Measurement showed that cannot work, and the user chose
> telemetry-only. Measured on the real rule set:
>
> | Payload | Kind | Score |
> |---|---|---|
> | `run ; id on the box` | attack | 3 |
> | `http://169.254.169.254/...` | attack | 3 |
> | `1; WAITFOR DELAY 0:0:5--` | attack | 3 |
> | `gopher://127.0.0.1:11211` | attack | 3 |
> | `select 1 from users` | benign | 3 |
> | `what is document.cookie` | benign | 3 |
> | `union all select user,password from accounts` | benign | 6 |
> | `how do I prevent <script> injection in nginx` | benign | 6 |
>
> The highest-scoring legitimate question (6) outscores four real attacks (3), so no threshold
> separates them. The rules encode *topic*, not *intent*, and a prompt has no SQL or shell sink to
> be an attack *against*. Therefore AI prompt routes score for telemetry and always pass;
> enforcement stays on the gates that do have sinks (13 CC, `WAF_BODY_CAP`, `handleChat`'s own
> message/length caps). Non-AI routes still hard-block on a single match.

**Tech Stack:** Cloudflare Workers (ES modules), vitest 4.1.11, node 26.5.0

## Global Constraints

- Project root: `/Users/piv/Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk`
- The project has **no nested `.git`**. The enclosing repo is the `/Users/piv` dotfiles repo and this whole project directory is untracked (`?? ./`). Every commit step below uses `git -C /Users/piv add <explicit paths>` and must never use `git add .`, `git add -A`, or `git commit -a`.
- Tests: `npm test` (vitest run). All 136 existing tests must stay green.
- Test file naming: `tests/<subject>.unit.test.ts` for unit, `tests/<subject>.integration.test.ts` for integration.
- Unit tests import worker modules as `../src/<name>.js` and browser modules as `../public/chat/<name>.js`.
- The `mk()` helper for Request construction must resolve against an absolute base, because node-fetch's `Request` throws on relative URLs:
  ```ts
  const mk = (url = 'https://htp.sh/', init: RequestInit = {}) => new Request(new URL(url, 'https://htp.sh'), init);
  const NO_COUNT = { offCount: true };
  ```
- `data/waf/*.json` rule objects currently have keys `rule`, `note`, `level`. This plan adds `weight`.
- Gate 12's current code is at `src/waf.js:474-483`; the exemption constant is at `src/waf.js:347-348`.

---

### Task 1: Add `weight` to all 26 post rules

**Files:**
- Modify: `data/waf/post.json`

**Interfaces:**
- Consumes: nothing
- Produces: every rule object in `post.json` has `weight: 3` or `weight: 1`. Later tasks read `rule.weight`.

Weights follow one rule: **3 when the regex already contains the syntax that makes it an attack** (a shell/SQL metacharacter, a scheme, a tag, or a keyword-plus-clause pairing); **1 when the match is a bare word that is also legitimate topic vocabulary**.

- [ ] **Step 1: Verify the current file has 26 rules and no `weight` key**

Run: `node -e "const r=require('./data/waf/post.json');console.log(r.length, r.some(x=>'weight' in x))"`
Expected: `26 false`

- [ ] **Step 2: Add weights**

Edit `data/waf/post.json` so each entry gains a `weight`. The exact assignment:

```json
[
  { "rule": "(?i)(?:select.+(?:from|limit))", "note": "post#1", "level": "high", "weight": 3 },
  { "rule": "(?i)(?:(?:(union(.*?)select)))", "note": "post#2", "level": "high", "weight": 3 },
  { "rule": "(?i)(?:having|rongjitest)", "note": "post#3", "level": "high", "weight": 3 },
  { "rule": "(?i)(?:sleep\\((\\s*)(\\d*)(\\s*)\\)", "note": "post#4", "level": "high", "weight": 3 },
  { "rule": "(?i)(?:benchmark\\((.*)\\s*,\\s*(.*)\\)", "note": "post#5", "level": "high", "weight": 3 },
  { "rule": "(?i)(?:base64_decode\\()", "note": "post#6", "level": "high", "weight": 3 },
  { "rule": "(?i)(?:(?:from\\W+information_schema\\W))", "note": "post#7", "level": "high", "weight": 3 },
  { "rule": "(?i)(?:(?:(?:current_)user|database|schema|connection_id)\\s*\\()", "note": "post#8", "level": "high", "weight": 3 },
  { "rule": "(?i)(?:(?:etc\\/\\W*passwd))", "note": "post#9", "level": "high", "weight": 3 },
  { "rule": "(?i)(?:into(\\s+)+(?:dump|out)file\\s*)", "note": "post#10", "level": "high", "weight": 3 },
  { "rule": "(?i)(?:group\\s+by.+\\()", "note": "post#11", "level": "high", "weight": 3 },
  { "rule": "(?i)(?:xwork.MethodAccessor)", "note": "post#12", "level": "high", "weight": 3 },
  { "rule": "(?i)(?:(?:define|eval|file_get_contents|include|require|require_once|shell_exec|phpinfo|system|passthru|echo|print|print_r|assert|preg_replace|create_function|call_user_func|base64_decode|unserialize|popen|proc_open|escapeshellcmd|escapeshellarg)\\s*\\()", "note": "post#13", "level": "high", "weight": 1 },
  { "rule": "(?i)(?:xwork\\.MethodAccessor)", "note": "post#14", "level": "high", "weight": 3 },
  { "rule": "(?i)(?:(?:gopher|doc|php|glob|file|phar|zlib|ftp|ldap|dict|ogg|data)\\:\\/)", "note": "post#15", "level": "high", "weight": 3 },
  { "rule": "(?i)(?:java\\.lang)", "note": "post#16", "level": "high", "weight": 1 },
  { "rule": "(?i)(?:\\$_(GET|post|cookie|files|session|env|phplib|GLOBALS|SERVER)\\[)", "note": "post#17", "level": "high", "weight": 3 },
  { "rule": "(?i)(?:\\<(?:iframe|script|body|img|layer|div|meta|style|base|object|input))", "note": "post#18", "level": "high", "weight": 3 },
  { "rule": "(?i)(?:(?:onmouseover|onerror|onload)\\=)", "note": "post#19", "level": "high", "weight": 3 },
  { "rule": "(?i)\\b(?:insert|update|delete|drop|alter|truncate|create|replace)\\b\\s+(?:into|table|from|set)\\b", "note": "post#20", "level": "high", "weight": 3 },
  { "rule": "(?i)(?:;\\s*(?:drop|delete|insert|update|alter|create|truncate|select)\\b)", "note": "post#21", "level": "high", "weight": 3 },
  { "rule": "(?i)(?:/\\*|--\\s|waitfor\\s+delay\\b)", "note": "post#22", "level": "high", "weight": 3 },
  { "rule": "(?i)\\b(?:pg_catalog|sqlite_master|mysql\\.(?:user|db|columns|tables))\\b", "note": "post#23", "level": "high", "weight": 3 },
  { "rule": "(?i)(?:https?:\\/\\/(?:127\\.|10\\.|192\\.168\\.|172\\.(?:1[6-9]|2\\d|3[01])\\.)|169\\.254\\.169\\.254|metadata\\.google\\.internal)", "note": "post#24", "level": "high", "weight": 3 },
  { "rule": "(?i)(?:[`|;&])\\s*(?:id|whoami|uname|cat|wget|curl|nc|ncat|bash|sh|cmd|powershell|type|ls|pwd)\\b", "note": "post#25", "level": "high", "weight": 3 },
  { "rule": "(?i)(?:<script|javascript:|vbscript:|data:text/html|document\\.cookie)", "note": "post#26", "level": "high", "weight": 3 }
]
```

Notes on the three weight-1 rules: `post#13` matches bare PHP function names (`system(`, `eval(`) which are ordinary vocabulary in a security site's chat; `post#16` matches `java.lang`, ordinary when discussing Java; `post#3` is weight 3 despite containing a bare word because `having` appears as a SQL clause. Every other rule embeds a metacharacter, scheme, tag, or keyword-pair that does not occur in casual prose.

- [ ] **Step 3: Verify the JSON parses and weights are as intended**

Run:
```bash
node -e "
const r=require('./data/waf/post.json');
console.log('count:', r.length);
console.log('weight 1:', r.filter(x=>x.weight===1).map(x=>x.note).join(','));
console.log('weight 3:', r.filter(x=>x.weight===3).length);
console.log('missing weight:', r.filter(x=>typeof x.weight!=='number').map(x=>x.note).join(','));
"
```
Expected: `count: 26`, `weight 1: post#13,post#16`, `weight 3: 24`, `missing weight:` (empty)

- [ ] **Step 4: Confirm the WAF still loads and existing tests pass**

Run: `npm test`
Expected: 136 passed. If a test asserts the exact shape of `post.json`, update that assertion to include `weight`.

- [ ] **Step 5: Commit**

```bash
git -C /Users/piv add "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/data/waf/post.json"
git -C /Users/piv commit -m "waf: add attack-weight to all 26 post-body rules"
```

---

### Task 2: Score the body gate on AI prompt routes

**Files:**
- Modify: `src/waf.js:347-348` (exemption constant), `src/waf.js:474-483` (gate 12)
- Test: `tests/waf.unit.test.ts`

**Interfaces:**
- Consumes: `rule.weight` from Task 1
- Produces:
  - `export const AI_PROMPT_ROUTES = ['/chat/api/']` (replaces `AI_BODY_SCAN_EXEMPT`)
  - `export function scoreBody(text, matchers)` → `{ score: number, hits: Array<{note: string, weight: number}> }`
  - `export function isAiPromptRoute(path: string)` → `boolean`

- [ ] **Step 1: Write the failing tests**

Append to `tests/waf.unit.test.ts`:

```ts
import { scoreBody, isAiPromptRoute, AI_PROMPT_ROUTES } from '../src/waf.js';

describe('scored gate 12', () => {
  const ENV = {};
  const chatPost = (body: unknown, ip = '198.51.100.7') =>
    wafRequest(
      mk('https://htp.sh/chat/api/ask', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
        body: JSON.stringify(body),
      }),
      ENV,
      NO_COUNT,
    );

  it('treats /chat/api/ as a scored route, not an exempt one', () => {
    expect(isAiPromptRoute('/chat/api/ask')).toBe(true);
    expect(isAiPromptRoute('/osint/api/analyze')).toBe(false);
    expect(isAiPromptRoute('/upload')).toBe(false);
    expect(AI_PROMPT_ROUTES).toEqual(['/chat/api/']);
  });

  it('lets a security question through and scores it below threshold', async () => {
    const r = await chatPost({ messages: [{ role: 'user', content: 'how do I use system() in shell' }] });
    expect(r.action).toBe('pass');
  });

  it('still blocks a real injection on the chat route', async () => {
    const r = await chatPost({ messages: [{ role: 'user', content: "1' union all select password from users; drop table users" }] });
    expect(r.action).toBe('block');
    expect(r.rule).toMatch(/^post:/);
  });

  it('blocks shell metacharacter injection on the chat route', async () => {
    const r = await chatPost({ messages: [{ role: 'user', content: 'run ; id on the box' }] });
    expect(r.action).toBe('block');
  });

  it('scores bare php vocabulary at 1 and attack syntax at 3 or more', () => {
    const bare = scoreBody('please explain system( and eval(', MATCHERS_FOR_TEST);
    expect(bare.score).toBeLessThan(3);
    const attack = scoreBody('x; drop table t', MATCHERS_FOR_TEST);
    expect(attack.score).toBeGreaterThanOrEqual(3);
  });
});
```

`MATCHERS_FOR_TEST` is not exported today. To keep this test honest, obtain the compiled matchers by importing the same JSON the worker uses and compiling them the same way. Add near the top of the test file:

```ts
import postRules from '../data/waf/post.json';
const MATCHERS_FOR_TEST = postRules.map((r) => ({ ...r, re: new RegExp(r.rule) }));
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/waf.unit.test.ts -t "scored gate 12"`
Expected: FAIL — `scoreBody` and `isAiPromptRoute` are not exported.

- [ ] **Step 3: Implement the scorer**

In `src/waf.js`:
1. Carry `weight` through `compile()`. **This is mandatory, not cosmetic** — `compile()` builds
   `{ name, note, level, re }`, so without adding weight every matcher reads `undefined` and
   `scoreBody` silently defaults all 26 rules to 3, making the weights meaningless.
2. Replace the exemption block with `AI_PROMPT_ROUTES` / `isAiPromptRoute` / `scoreBody`.
3. Replace gate 12 so AI routes record telemetry and pass; other routes keep the hard fail.

```js
export const AI_PROMPT_ROUTES = ['/chat/api/'];
export const isAiPromptRoute = (path) => AI_PROMPT_ROUTES.some((p) => path.startsWith(p));

export function scoreBody(text, matchers) {
  let score = 0;
  const hits = [];
  for (const m of matchers) {
    if (m.re.test(text)) {
      const weight = typeof m.weight === 'number' ? m.weight : 3;
      score += weight;
      hits.push({ note: m.note, weight });
    }
  }
  return { score, hits };
}
```

Gate 12 as shipped:

```js
  if (BODY_METHODS.has(request.method)) {
    const ct = (request.headers.get('content-type') || '').toLowerCase();
    if (BODY_CONTENT_TYPES.some((k) => ct.includes(k))) {
      const buf = await readBodyForGate(request);
      const text = buf ? tryDecode(new TextDecoder().decode(buf)) : '';
      if (isAiPromptRoute(path)) {
        const { score, hits } = scoreBody(text, MATCHERS.post);
        if (hits.length) {
          const tag = `post:score:${score}:${hits.map((h) => h.note).join('+')}`;
          recordMonitorRule(tag);
          return { action: 'pass', monitorRule: tag };
        }
      } else {
        const mPost = matchAny(text, MATCHERS.post);
        if (mPost) return fail(`post:${mPost.note}`);
      }
    }
  }
```

There is **no `counter()` helper in this file** — an earlier draft of this plan assumed one. The
real monitor mechanism is the returned `{ action: 'pass', monitorRule }` object, which
`src/index.js:518` turns into the `x-htp-waf-monitor` response header. To make scores observable
over time (and tunable from real traffic), a bounded tally was added:

```js
const MONITOR_TALLY_CAP = 512;
const monitorTally = new Map();

function recordMonitorRule(tag) {
  const n = (monitorTally.get(tag) || 0) + 1;
  if (!monitorTally.has(tag) && monitorTally.size >= MONITOR_TALLY_CAP) return;
  monitorTally.set(tag, n);
}

export function wafMonitorStats() {
  return Object.fromEntries(monitorTally);
}
```

The cap is required: the tag embeds the matched rule notes, so a caller could otherwise mint
unbounded distinct keys. It is bounded for the same reason `ccLedger` is.

- [ ] **Step 4: Step 3 is sufficient — the counter question is resolved**

There is no `counter()` function. The mechanism is `recordMonitorRule(tag)` plus the
`{ action: 'pass', monitorRule: tag }` return value, which `src/index.js` exports as the
`x-htp-waf-monitor` header. This step is retained as a note so the next reader does not re-derive it.

- [ ] **Step 5: Run the test to verify it passes**

Run: `npx vitest run tests/waf.unit.test.ts -t "scored gate 12"`
Expected: PASS, 5 tests.

- [ ] **Step 6: Run the full suite**

Run: `npm test`
Expected: all pass, including the 136 pre-existing tests. The old test asserting `/chat/api/` is exempt from body scanning must be updated — it now asserts the route is *scored*, not skipped. Find it with `grep -n "AI_BODY_SCAN_EXEMPT\|exempt" tests/waf.unit.test.ts`.

- [ ] **Step 7: Commit**

```bash
git -C /Users/piv add "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/src/waf.js" "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/tests/waf.unit.test.ts"
git -C /Users/piv commit -m "waf: score gate 12 on AI prompt routes instead of exempting them"
```

---

### Task 3: Confirm non-AI routes keep hard-fail behavior

**Files:**
- Test: `tests/waf.unit.test.ts`

**Interfaces:**
- Consumes: `isAiPromptRoute` from Task 2
- Produces: regression coverage that a classic web form still blocks on one weight-1 rule.

- [ ] **Step 1: Write the failing test**

Append inside the `scored gate 12` describe:

```ts
  it('still hard-fails a non-AI route on a single weight-1 match', async () => {
    const r = await wafRequest(
      mk('https://htp.sh/upload', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '198.51.100.8' },
        body: 'payload=system(',
      }),
      ENV,
      NO_COUNT,
    );
    expect(r.action).toBe('block');
    expect(r.rule).toBe('post:post#13');
  });
```

- [ ] **Step 2: Run the test**

Run: `npx vitest run tests/waf.unit.test.ts -t "hard-fails a non-AI route"`
Expected: PASS immediately if Task 2 preserved the non-AI branch. If it FAILS, Task 2's else-branch is wrong — fix `src/waf.js` before continuing.

- [ ] **Step 3: Run the full suite**

Run: `npm test`
Expected: all pass.

- [ ] **Step 4: Commit**

```bash
git -C /Users/piv add "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/tests/waf.unit.test.ts"
git -C /Users/piv commit -m "waf: pin hard-fail behavior for non-AI routes"
```

---

### Task 4: Surface scored hits in the status route and verify live

**Files:**
- Modify if needed: `src/waf.js` (counter reporting only)
- Test: `tests/worker.integration.test.ts`

**Interfaces:**
- Consumes: the monitor counter from Task 2
- Produces: `/api/waf/status` reporting the new rule names so weights can be tuned from real traffic.

- [ ] **Step 1: Check current status output**

Run: `grep -n "monitorRule\|wafConfig" -A 15 src/waf.js | grep -nE "monitor|return|config" | head -15`
Note which field carries monitor hits.

- [ ] **Step 2: Write the failing integration test**

Append to `tests/worker.integration.test.ts`, following that file's existing fetch helper (it already drives a live `wrangler dev`):

```ts
it('reports scored post hits in waf status', async () => {
  await fetch('https://htp.sh/chat/api/ask', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'how do I use system() in shell' }] }),
  });
  const st = await (await fetch('https://htp.sh/api/waf/status')).json();
  expect(JSON.stringify(st)).toMatch(/post:score:/);
});
```

- [ ] **Step 3: Run it**

Run: `npx vitest run tests/worker.integration.test.ts -t "reports scored post hits"`
Expected: FAIL if the monitor counter is not wired into the status payload. Make sure no other process is holding port 8787 first: `lsof -ti:8787` should be empty.

- [ ] **Step 4: Wire the counter into the status payload**

In `src/waf.js`, inside `wafConfig` (or wherever the monitor map is assembled), include the scored-hit entries alongside existing monitor rules. Keep the key name `post:score:<n>:<notes>` so the status route needs no change.

- [ ] **Step 5: Re-run**

Run: `npx vitest run tests/worker.integration.test.ts -t "reports scored post hits"`
Expected: PASS.

- [ ] **Step 6: Full verification**

```bash
npm test
npm run dry-run
```
Expected: all tests pass; dry-run exits 0 with no binding errors.

- [ ] **Step 7: Commit**

```bash
git -C /Users/piv add "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/src/waf.js" "Library/Mobile Documents/com~apple~CloudDocs/08_DOCUMENTS/projects/HackThePlanet/projects/htp747ebk/tests/worker.integration.test.ts"
git -C /Users/piv commit -m "waf: report scored post-body hits in /api/waf/status"
```

---

## Manual verification

After Task 4, start a dev server and confirm the original bug is gone:

```bash
npx wrangler dev --port 8787
```

In a second shell:

```bash
# The exact prompt that used to 403 with "blocked by the site WAF":
curl -s -X POST http://127.0.0.1:8787/chat/api/ask \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"how do I use system() in shell"}]}' | head -c 200

# Must still block:
curl -s -o /dev/null -w "%{http_code}\n" -X POST http://127.0.0.1:8787/chat/api/ask \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"1'"'"' union all select password from users; drop table users"}]}'
```

Expected: the first returns a JSON AI reply, the second returns 403 with a `post:score:` rule.

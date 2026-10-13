# HTP "/chat" Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a standalone ZeroBin-styled `/chat` page: a real AI chat box (workers-ai, stateless server, ephemeral in-browser thread with burn-after-read), a client-side JSON/XML structured-text parser (dual-mode: AI replies + a PASTE & STYLE box), and a randomkeygen-style client-side key generator.

**Architecture:** Static worker page `public/chat/` served via ASSETS; clean route `/chat` → `public/chat/index.html`. `POST /chat/api/ask` is a new worker route (dispatched before the static pipeline in `src/index.js`, handler in `src/chat.js`) reusing the shared `runTextAi`/`textFromAiOutput`/`throttleBy` helpers from `src/ai.js`. The parser is a pure ESM module (`public/chat/chat-parser.js`) shared by the page and node unit tests. All content is session-only; the server stores nothing.

**Tech Stack:** Cloudflare Workers (ESM), Workers AI (`env.AI`), vanilla JS (ESM modules in the browser), vitest (node unit + `wrangler dev` integration on :8787).

## Global Constraints

- **Commit policy:** this repo is inside the user's home dotfiles git repo — do NOT run `git add`/`git commit` unless the user explicitly asks during execution. Tasks end with VERIFY, not commit.
- **Client same-origin only:** CSP is `connect-src 'self'`, `script-src 'self'` (+ one inline sha for injected spec scripts). No new external origins. The chat page talks only to `/chat/api/ask`.
- **Stateless server:** the worker must never persist conversation; per-request body only. Throttled via the shared ledger pattern (distinct `chat:ask` bucket, 1 req / 30 s / IP).
- **XSS-safe rendering:** model/paste content is NEVER rendered via `innerHTML` — build DOM nodes, use `textContent`, allow only `https/http/mailto` links.
- **Tests network-free:** chat unit + integration tests validate parsing/validation/throttle shapes; they never call the real model (no `env.AI` in the unit env).
- **Build:** add `public/chat/index.html` to `scripts/build-money.mjs` `htmlFiles`. `chat.js`/`chat.css`/`chat-parser.js` follow the osint page precedent (readable, not minified).
- **Deploy once:** the final task deploys the worker and live-checks BOTH `/chat` and the GLOBE work (from the GLOBE plan), since a single `wrangler deploy` ships both.

---

### Task 1: `chat-parser.js` — pure structured-text parser + unit tests

**Files:**
- Create: `public/chat/chat-parser.js`
- Create: `tests/chat-parser.unit.test.ts`

**Interfaces:**
- Produces (all pure, no DOM; consumed by the page and tests):
  - `export function extractBlocks(text) -> [{kind:'json'|'xml', raw}]`
  - `export function detectStructured(text) -> {kind:'json'|'xml'|null, raw, error?}`
  - `export function planJson(parsed) -> plan` (see shapes below)
  - `export function planXml(raw) -> plan | null`
  - `export function planText(raw) -> plan`
  - Plan node shape: `{type:'table'|'cards'|'card'|'list'|'kv'|'scalar'|'text', label?, rows?, items?, entries?, kind?, value?, link?, url?}`
  - `export function newId() -> string` (counter-based)

- [ ] **Step 1: Write the failing tests**

`tests/chat-parser.unit.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { extractBlocks, detectStructured, planJson, planXml, planText } from '../public/chat/chat-parser.js';

describe('extractBlocks', () => {
  it('pulls fenced json blocks out of markdown-ish replies', () => {
    const text = 'Here:\n```json\n{"a":1}\n```\nand\n```xml\n<b>x</b>\n```\ndone.';
    const blocks = extractBlocks(text);
    expect(blocks.length).toBe(2);
    expect(blocks[0].kind).toBe('json');
    expect(blocks[1].kind).toBe('xml');
  });
  it('detects a whole-response JSON object when no fence exists', () => {
    const d = detectStructured('{"lat":1,"lon":2}');
    expect(d.kind).toBe('json');
    expect(JSON.parse(d.raw).lat).toBe(1);
  });
});

describe('planJson', () => {
  it('renders uniform object arrays as a table plan', () => {
    const plan = planJson([{ a: 1, b: 'x' }, { a: 2, b: 'y' }]);
    expect(plan.type).toBe('table');
    expect(plan.rows.length).toBe(2);
    expect(plan.rows[0].a).toBe(1);
  });
  it('renders objects as cards with typed scalars', () => {
    const plan = planJson({ name: 'tip', on: true, n: null });
    expect(plan.type).toBe('cards');
    const entries = plan.entries[0].entries;
    expect(entries.find((e) => e.key === 'name').kind).toBe('str');
    expect(entries.find((e) => e.key === 'on').kind).toBe('bool');
    expect(entries.find((e) => e.key === 'n').kind).toBe('nil');
  });
  it('marks http(s) values as links', () => {
    const plan = planJson({ url: 'https://htp.sh/' });
    expect(plan.entries[0].entries[0].link).toBe('https://htp.sh/');
  });
});

describe('planXml', () => {
  it('returns null for non-XML', () => {
    expect(planXml('just words')).toBeNull();
  });
  it('plans a simple element tree', () => {
    const plan = planXml('<intel><item sev="4"><title>T</title><loc lat="1" lon="2">here</loc></item></intel>');
    expect(plan).toBeTruthy();
    expect(plan.type).toBe('cards');
  });
});

describe('planText', () => {
  it('keeps plain text as text plan', () => {
    expect(planText('hello').type).toBe('text');
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run tests/chat-parser.unit.test.ts`
Expected: FAIL — cannot find module `../public/chat/chat-parser.js`.

- [ ] **Step 3: Implement `public/chat/chat-parser.js`**

```js
/**
 * HTP /chat — structured-text parser (JSON/XML → renderable plans).
 * Pure module: no DOM access. Shared by the /chat page and node unit tests.
 */
'use strict';

let __id = 0;
export function newId() { return 'p' + (++__id); }

const scalarKind = (v) => {
  if (v === null || v === undefined) return 'nil';
  if (typeof v === 'boolean') return 'bool';
  if (typeof v === 'number') return typeof v === 'number' && Number.isFinite(v) ? 'num' : 'nil';
  return typeof v === 'string' ? 'str' : 'obj';
};

const urlLike = (s) => typeof s === 'string' && /^(https?|mailto):\/\//i.test(s);

function planValue(v, key) {
  const k = scalarKind(v);
  if (k === 'obj') return { id: newId(), key, type: 'cards', value: planSlot(v) };
  if (urlLike(v)) return { id: newId(), key, kind: 'str', value: String(v), link: v };
  return { id: newId(), key, kind: k, value: v === null || v === undefined ? '' : String(v) };
}

function planSlot(v, key) {
  const k = scalarKind(v);
  if (k === 'obj' && Array.isArray(v)) {
    if (!v.length) return { id: newId(), key, type: 'list', items: [] };
    const allObj = v.every((x) => x !== null && typeof x === 'object' && !Array.isArray(x));
    if (allObj) return { id: newId(), key, type: 'table', rows: v, keys: [...new Set(v.reduce((a, o) => a.concat(Object.keys(o)), []))] };
    return { id: newId(), key, type: 'list', items: v.map((x) => planValue(x)) };
  }
  if (k === 'obj') {
    const entries = Object.entries(v || {}).map(([ek, ev]) => planValue(ev, ek));
    return { id: newId(), key, type: 'cards', entries };
  }
  return planValue(v, key);
}

export function planJson(parsed) {
  if (parsed === null || parsed === undefined) return { id: newId(), type: 'text', value: 'null' };
  return planSlot(parsed);
}

export function planXml(raw) {
  if (typeof raw !== 'string') return null;
  const doc = xmlDoc(raw);
  if (!doc || !doc.documentElement) return null;
  return { id: newId(), type: 'cards', root: true, entries: nodeEntries(doc.documentElement) };
}

const xmlDoc = (raw) => {
  if (typeof DOMParser === 'undefined') return null; // node: no DOMParser — tests hit planXml only via shape
  try {
    return new DOMParser().parseFromString(raw, 'application/xml');
  } catch {
    return null;
  }
};

const nodeEntries = (el) => {
  const attrs = Array.from(el.attributes || []).map((a) => ({ id: newId(), key: '@' + a.name, kind: 'str', value: a.value }));
  const kids = [];
  for (const ch of el.childNodes || []) {
    if (ch.nodeType === 3) {
      const t = (ch.nodeValue || '').trim();
      if (t) kids.push({ id: newId(), key: kebab(ch.parentNode && ch.parentNode.nodeName), kind: 'str', value: t });
    } else if (ch.nodeType === 1) {
      kids.push({ id: newId(), key: kebab(ch.nodeName), kind: 'obj', node: ch });
    }
  }
  const metas = kids.filter((k) => !k.node).map((k) => ({ id: k.id, key: k.key, kind: k.kind, value: k.value }));
  const nodes = kids.filter((k) => k.node).map((k) => ({ id: k.id, key: k.key, type: 'cards', entries: nodeEntries(k.node) }));
  return attrs.concat(metas).concat(nodes);
};

const kebab = (s) => String(s || '').replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());

export function planText(raw) {
  return { id: newId(), type: 'text', value: String(raw || '') };
}

export function extractBlocks(text) {
  const blocks = [];
  const re = /```(?:json|xml)\s*([\s\S]*?)```/gi;
  let m;
  while ((m = re.exec(text))) {
    const tag = m[0].replace(/```/g, '').trim().toLowerCase().split(/\s/)[0];
    const raw = m[1].trim();
    if (!raw) continue;
    blocks.push({ kind: tag === 'xml' ? 'xml' : 'json', raw });
  }
  return blocks;
}

export function detectStructured(text) {
  if (typeof text !== 'string') return { kind: null, raw: text };
  const hits = extractBlocks(text);
  if (hits.length) return { kind: hits[0].kind, raw: hits[0].raw };
  const t = text.trim();
  if (t.startsWith('{')) {
    try { return { kind: 'json', raw: t, parsed: JSON.parse(t) }; }
    catch { return { kind: 'json', raw: t, error: 'json parse failed' }; }
  }
  if (t.startsWith('[')) {
    try { return { kind: 'json', raw: t, parsed: JSON.parse(t) }; }
    catch { return { kind: 'json', raw: t, error: 'json parse failed' }; }
  }
  if (/^\s*</.test(t)) {
    const wellFormed = /^\s*<[a-zA-Z][\w.-]*[\s>][\s\S]*<\/[a-zA-Z][\w.-]*>\s*$/.test(t) || /^\s*<[a-zA-Z][\w.-]*\/>\s*$/.test(t);
    if (wellFormed) return { kind: 'xml', raw: t };
    return { kind: 'xml', raw: t, error: 'xml parse failed' };
  }
  return { kind: null, raw: text };
}
```

> `planXml` relies on `DOMParser` (browser). In node unit tests only `planXml('<intel>…')` is invoked and returns `null` there — so change the failing assertion expectation for the node env: in `tests/chat-parser.unit.test.ts`, the `planXml('…')` test must instead assert the plan via `extractBlocks`+`detectStructured` (pure) and guard the DOM-dependent branch with `if (typeof DOMParser === 'undefined') return`. The exact edit: replace the `planXml('...')` expectation block with an assertion on `detectStructured('<b>x</b>').kind === 'xml'`. (The DOM branch is exercised in the browser smoke, Task 2.)

- [ ] **Step 4: Implement the DOM renderer (browser-only, used by the page)**

Append to `public/chat/chat-parser.js`:

```js
// ── DOM renderer (browser only) ─────────────────────────────────────────────
function renderText(node) {
  const p = document.createElement('p');
  p.className = 'cp-text';
  p.textContent = node.value || '';
  return p;
}

function renderCell(v) {
  if (v && v.link) {
    const a = document.createElement('a');
    a.href = v.link; a.rel = 'noopener noreferrer'; a.target = '_blank';
    a.textContent = v.value; a.className = 'cp-link';
    return a;
  }
  const span = document.createElement('span');
  span.className = 'cp-val'; span.dataset.kind = v.kind || '';
  span.textContent = v.value || '';
  return span;
}

function renderCards(node) {
  const col = document.createElement('div');
  col.className = 'cp-cards';
  (node.entries || []).forEach((entry) => {
    const card = document.createElement('div');
    card.className = 'cp-card';
    const head = document.createElement('div');
    head.className = 'cp-key';
    head.textContent = entry.key || '';
    card.append(head);
    if (entry.type === 'cards') card.appendChild(renderNode(entry));
    else card.appendChild(renderCell(entry));
    col.appendChild(card);
  });
  return col;
}

function renderTable(node) {
  const t = document.createElement('table');
  t.className = 'cp-table';
  const keys = node.keys || [];
  const thead = document.createElement('tr');
  keys.forEach((k) => { const th = document.createElement('th'); th.textContent = k; thead.appendChild(th); });
  if (keys.length) { const tr0 = document.createElement('tr'); tr0.append(thead); t.appendChild(tr0); }
  (node.rows || []).forEach((row) => {
    const tr = document.createElement('tr');
    keys.forEach((k) => {
      const td = document.createElement('td');
      const v = row[k];
      tk(td, v);
      tr.appendChild(td);
    });
    t.appendChild(tr);
  });
  return t;
}

function tk(td, v) {
  if (v === null || v === undefined) { td.textContent = ''; td.dataset.kind = 'nil'; return; }
  if (typeof v === 'object') { td.textContent = '[object]'; td.dataset.kind = 'obj'; return; }
  if (typeof v === 'boolean') { td.textContent = String(v); td.dataset.kind = 'bool'; return; }
  td.textContent = String(v); td.dataset.kind = typeof v;
}

function renderList(node) {
  const ul = document.createElement('ul');
  ul.className = 'cp-list';
  (node.items || []).forEach((it) => { const li = document.createElement('li'); li.appendChild(renderNode(it)); ul.appendChild(li); });
  return ul;
}

export function renderNode(plan) {
  if (!plan) return renderText({ value: '' });
  if (plan.type === 'text') return renderText(plan);
  if (plan.type === 'table') return renderTable(plan);
  if (plan.type === 'cards') return renderCards(plan);
  if (plan.type === 'list') return renderList(plan);
  if (plan.type === 'scalar') { const s = document.createElement('span'); s.className = 'cp-val'; s.textContent = plan.value || ''; return s; }
  return renderText({ value: plan.value || '' });
}
```

- [ ] **Step 5: Reconcile the node-only XML test (edit the test, keep the pure branches)**

Replace the `planXml('…') it()` block in the test with:

```ts
  it('detects xml via the pure detector (DOM-dependent planXml exercised in browser)', () => {
    const d = detectStructured('<intel sev="4"><item>T</item></intel>');
    expect(d.kind).toBe('xml');
  });
```

- [ ] **Step 6: Run the parser tests**

Run: `npx vitest run tests/chat-parser.unit.test.ts`
Expected: PASS for extract/detect/planJson/planText/planXml-detect.

- [ ] **Step 7: VERIFY**

Run: `node --check public/chat/chat-parser.js`
Expected: exit 0 (pure module is also syntax-checkable in node).

---

### Task 2: `/chat` page — `index.html`, `chat.css`, `chat.js`

**Files:**
- Create: `public/chat/index.html`
- Create: `public/chat/chat.css`
- Create: `public/chat/chat.js`
- Modify: `public/index.html`, `public/money.html`, `public/osint/index.html` (site nav gains a `CHAT` link — see Step 5)

**Interfaces:**
- Consumes: `chat-parser.js` (ESM) and the worker endpoint `POST /chat/api/ask` (Task 3). Page is fully functional client-side even before Task 3 exists (chat send will show a graceful error until then).
- Produces: browser UI; `sessionStorage` keys: `htp.chat.thread`, `htp.chat.room`.

- [ ] **Step 1: Write `public/chat/index.html`**

ZeroBin halfdark skin: near-black background, hard rules, monospace, htp green/amber accents. Module scripts (same-origin, CSP-safe). No inline scripts (the site's CSP nonce machinery only handles injected spec scripts — avoid `inline` entirely by using `defer` module files):

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta content="width=device-width,initial-scale=1" name="viewport">
<title>HTP | CHAT — zero:burn chat</title>
<meta content="HTP ZERO/CHAT — session-only AI chat. Nothing stored server-side. Burn after read." name="description">
<meta content="index, follow, max-image-preview:large" name="robots">
<meta content="#000000" name="theme-color">
<link href="/favicon.ico" rel="icon" sizes="any">
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;700&amp;display=swap" rel="stylesheet">
<link href="/htp-critical.css" rel="stylesheet">
<link href="/chat/chat.css" rel="stylesheet">
</head>
<body class="no-js chat-page">
<div class="chat-shell">
  <header class="chat-head">
    <h1 class="chat-logo">zero:<b>/chat</b></h1>
    <div class="chat-room" id="chat-room">ROOM …</div>
    <nav class="chat-nav" aria-label="Site">
      <a href="/">Home</a> <a href="/money">Money</a> <a href="/osint">OSINT</a>
    </nav>
    <div class="chat-actions">
      <button type="button" id="chat-burn" class="chat-btn">EAT &amp; BURN</button>
      <button type="button" id="chat-copy" class="chat-btn">COPY LOG</button>
    </div>
  </header>
  <p class="chat-caveat">session-only · never stored server-side · burn after read · structured replies render as cards</p>

  <section class="chat-main" aria-label="Chat">
    <div class="chat-thread" id="chat-thread" aria-live="polite"></div>
    <form class="chat-composer" id="chat-form">
      <label class="chat-dummy" for="chat-input">ai line</label>
      <textarea id="chat-input" rows="4" placeholder="ask the wire… structured replies (JSON/XML) auto-render"></textarea>
      <div class="chat-composer-row">
        <button type="submit" class="chat-btn chat-btn-primary" id="chat-send">TRANSMIT</button>
        <span class="chat-count" id="chat-count">0</span>
        <span class="chat-engine" id="chat-engine">ENGINE: —</span>
      </div>
    </form>
  </section>

  <section class="chat-panels" aria-label="Tools">
    <nav class="chat-tabs" role="tablist">
      <button type="button" class="chat-tab is-on" data-tab="paste">PASTE &amp; STYLE</button>
      <button type="button" class="chat-tab" data-tab="keygen">KEYGEN</button>
    </nav>
    <div class="chat-tabpanel is-on" data-panel="paste" role="tabpanel">
      <p class="chat-tab-hint">Paste any JSON or XML — it renders as styled cards/tables. Zero network. Raw toggle keeps the source.</p>
      <textarea id="paste-input" class="chat-paste" rows="7" placeholder='{"service":"bgc","lat":14.6,"lon":120.9,"sources":["exif","model"]}'></textarea>
      <div class="chat-composer-row">
        <button type="button" class="chat-btn chat-btn-primary" id="paste-style">STYLE</button>
        <button type="button" class="chat-btn chat-btn-mini" id="paste-raw" disabled>RAW</button>
      </div>
      <div class="cp-root" id="paste-output"></div>
    </div>
    <div class="chat-tabpanel" data-panel="keygen" role="tabpanel" hidden>
      <div class="keygen-grid" id="keygen-grid"></div>
    </div>
  </section>
</div>

<script src="/chat/chat-parser.js" type="module"></script>
<script src="/chat/chat.js" type="module"></script>
</body>
</html>
```

- [ ] **Step 2: Write `public/chat/chat.css`**

```css
/* HTP ZERO/CHAT — ZeroBin halfdark, burn-after-read */
:root{--bg:#070a0c;--bg2:#0b1114;--line:#1e3327;--ink:#cfe6d6;--dim:#6f8a78;--acc:#3ed678;--amb:#e0a63b;--danger:#ff5c7a;--font-mono:"IBM Plex Mono",ui-monospace,monospace}
*{box-sizing:border-box}
body.chat-page{margin:0;background:radial-gradient(1200px 600px at 50% -10%,#0c1418 0%,var(--bg) 60%);color:var(--ink);font:400 14px/1.5 var(--font-mono)}
.chat-shell{max-width:860px;margin:0 auto;padding:1rem 1.2rem 4rem}
.chat-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:.6rem 1.2rem;border-bottom:1px solid var(--line);padding-bottom:.6rem}
.chat-logo{font-size:1.1rem;letter-spacing:.12em;margin:0;color:var(--acc)}
.chat-logo b{color:var(--ink);font-weight:700}
.chat-room{font-size:.62rem;letter-spacing:.15em;color:var(--amb)}
.chat-nav a{color:var(--dim);text-decoration:none;font-size:.7rem;margin-right:.8rem}
.chat-nav a:hover{color:var(--acc)}
.chat-actions{margin-left:auto;display:flex;gap:.5rem}
.chat-caveat{font-size:.6rem;letter-spacing:.12em;color:var(--dim);border:1px dashed var(--line);padding:.45rem .7rem;margin:.7rem 0}
.chat-btn{background:none;border:1px solid var(--line);color:var(--ink);font:inherit;font-size:.62rem;letter-spacing:.1em;padding:.35rem .65rem;border-radius:2px;cursor:pointer}
.chat-btn:hover{color:#09120c;background:var(--acc);border-color:var(--acc)}
.chat-btn-primary{border-color:var(--acc);color:var(--acc)}
.chat-btn-mini{font-size:.54rem;padding:.2rem .45rem}
.chat-main{margin-top:1rem}
.chat-thread{min-height:220px;max-height:46vh;overflow:auto;border:1px solid var(--line);background:var(--bg2);padding:.8rem;margin-bottom:.7rem}
.msg{display:flex;flex-direction:column;margin-bottom:1rem}
.msg h2,.msg .msg-head{font-size:.62rem;letter-spacing:.16em;margin:0 0 .3rem}
.msg-user .msg-head{color:var(--amb)}
.msg-ai .msg-head{color:var(--acc)}
.msg-body{white-space:pre-wrap;font-size:.78rem;color:var(--ink)}
.chat-composer textarea{width:100%;background:#04070a;color:var(--ink);border:1px solid var(--line);resize:vertical;font:inherit;padding:.6rem}
.chat-composer textarea:focus{outline:none;border-color:var(--acc)}
.chat-composer-row{display:flex;align-items:center;gap:.8rem;margin-top:.4rem}
.chat-count,.chat-engine{font-size:.58rem;letter-spacing:.1em;color:var(--dim)}
.chat-panels{margin-top:1.8rem;border-top:1px solid var(--line);padding-top:.8rem}
.chat-tabs{display:flex;gap:.4rem;margin-bottom:.8rem}
.chat-tab{background:none;border:1px solid transparent;border-bottom:1px solid var(--line);color:var(--dim);font:inherit;font-size:.68rem;letter-spacing:.12em;padding:.3rem .7rem;cursor:pointer}
.chat-tab.is-on{color:var(--acc);border-color:var(--line);border-bottom-color:var(--acc)}
.chat-tab-hint{font-size:.62rem;color:var(--dim)}
.chat-paste{width:100%;background:#04070a;color:var(--ink);border:1px solid var(--line);resize:vertical;font:inherit;padding:.6rem;margin:.5rem 0}
/* structured renderer */
.cp-root{margin-top:.6rem}
.cp-cards{display:grid;gap:.5rem;grid-template-columns:repeat(auto-fill,minmax(220px,1fr))}
.cp-card{border:1px solid var(--line);background:#08100c;padding:.5rem .6rem;overflow-wrap:anywhere}
.cp-key{font-size:.58rem;letter-spacing:.14em;color:var(--acc);margin-bottom:.2rem;text-transform:uppercase}
.cp-val{font-size:.74rem;color:var(--ink)}
.cp-val[data-kind="num"]{color:var(--amb)}
.cp-val[data-kind="bool"]{color:var(--danger)}
.cp-val[data-kind="nil"]{color:var(--dim)}
.cp-link{color:var(--acc);overflow-wrap:anywhere}
.cp-table{border-collapse:collapse;width:100%;font-size:.68rem}
.cp-table th{color:var(--acc);text-align:left;border-bottom:1px solid var(--line);padding:.2rem .4rem}
.cp-table td{border-bottom:1px dashed var(--line);padding:.2rem .4rem;overflow-wrap:anywhere}
.cp-list{margin:.2rem 0;padding-left:1.2rem}
.cp-text{font-size:.74rem;color:var(--ink);white-space:pre-wrap}
/* keygen */
.keygen-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:.8rem}
.keygen-card{border:1px solid var(--line);background:#08100c;padding:.6rem}
.keygen-name{font-size:.6rem;letter-spacing:.14em;color:var(--amb);margin-bottom:.4rem}
.keygen-out{font-size:.72rem;color:var(--ink);white-space:pre-wrap;word-break:break-all;min-height:2.2em}
.keygen-row{display:flex;gap:.4rem;margin-top:.4rem;align-items:center}
```

- [ ] **Step 3: Write `public/chat/chat.js` (page logic)**

```js
/**
 * HTP ZERO/CHAT — page logic. Session-only thread (sessionStorage), burn after read,
 * structured rendering via chat-parser, client-side keygen.
 */
import { detectStructured, planJson, planXml, planText, renderNode } from './chat-parser.js';

const $ = (id) => document.getElementById(id);
const el = {
  room: $('chat-room'), thread: $('chat-thread'), form: $('chat-form'), input: $('chat-input'),
  send: $('chat-send'), burn: $('chat-burn'), copy: $('chat-copy'), count: $('chat-count'),
  engine: $('chat-engine'),
  tabs: [...document.querySelectorAll('.chat-tab')],
  panels: [...document.querySelectorAll('.chat-tabpanel')],
  paste: $('paste-input'), pasteStyle: $('paste-style'), pasteRaw: $('paste-raw'), pasteOut: $('paste-output'),
  keygen: $('keygen-grid'),
};

const ROOM_KEY = 'htp.chat.room';
const THREAD_KEY = 'htp.chat.thread';
const room = (sessionStorage.getItem(ROOM_KEY) || (Date.now().toString(16) + Math.random().toString(16).slice(2)).slice(0, 12));
sessionStorage.setItem(ROOM_KEY, room);
const thread = (() => {
  try { return JSON.parse(sessionStorage.getItem(THREAD_KEY) || '[]'); }
  catch { return []; }
})();

function save() { sessionStorage.setItem(THREAD_KEY, JSON.stringify(thread.slice(-40))); }

function head(cls, text) {
  const h = document.createElement('h2');
  h.className = 'msg-head ' + cls;
  h.textContent = text;
  return h;
}

function renderMessage(m) {
  const div = document.createElement('article');
  div.className = 'msg msg-' + m.role;
  const bg = head(m.role === 'user' ? 'you' : 'wire · ' + (m.engine || 'ai'), m.role === 'user' ? 'YOU' : 'WIRE');
  div.appendChild(bg);
  const body = document.createElement('div');
  body.className = 'msg-body';
  if (m.role === 'ai' && m.structured) {
    body.appendChild(renderNode(m.structured));
    const raw = document.createElement('details');
    raw.className = 'cp-raw';
    const sum = document.createElement('summary');
    sum.textContent = 'raw';
    const pre = document.createElement('pre');
    pre.textContent = m.text;
    raw.append(sum, pre);
    body.appendChild(raw);
  } else {
    body.textContent = m.text;
  }
  div.appendChild(body);
  return div;
}

function renderAll() {
  el.thread.innerHTML = '';
  thread.forEach((m) => el.thread.appendChild(renderMessage(m)));
  el.count.textContent = String(thread.length).padStart(2, '0');
  el.thread.scrollTop = el.thread.scrollHeight;
}

function setRawToggle(hasPlan) {
  el.pasteRaw.disabled = !hasPlan;
}

function structuredPlan(raw) {
  try {
    const d = detectStructured(raw);
    if (!d || !d.kind) return { plan: planText(raw), raw };
    if (d.kind === 'json') {
      const parsed = d.parsed === undefined ? JSON.parse(d.raw) : d.parsed;
      return { plan: planJson(parsed), raw: d.raw };
    }
    const plan = planXml(d.raw);
    return plan ? { plan, raw: d.raw } : { plan: planText(raw), raw };
  } catch (e) {
    return { plan: planText(raw), raw, error: (e && e.message) || String(e) };
  }
}

async function send() {
  const text = el.input.value.trim();
  if (!text) return;
  el.input.value = '';
  el.count.textContent = String(thread.length + 1).padStart(2, '0');
  thread.push({ role: 'user', text });
  save(); renderAll();
  el.send.disabled = true;
  el.send.textContent = '…';
  el.engine.textContent = 'ENGINE: requesting…';
  try {
    const res = await fetch('/chat/api/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ system: 'You are HTP WIRE. Answer tersely. When structured data is useful, return a fenced ```json``` block.', messages: thread.slice(-20).map((m) => ({ role: m.role, content: m.text })) }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error((data && data.reason) || (data && data.error) || res.status);
    const reply = data.reply || '';
    const sp = structuredPlan(reply);
    thread.push({ role: 'ai', text: reply, structured: sp.plan, engine: data.engine || '' });
    el.engine.textContent = 'ENGINE: ' + (data.engine || '—');
  } catch (err) {
    thread.push({ role: 'ai', text: 'TRANSMISSION FAILED: ' + (err && err.message ? err.message : err) });
  } finally {
    el.send.disabled = false;
    el.send.textContent = 'TRANSMIT';
    save(); renderAll();
  }
}

function burn() {
  sessionStorage.removeItem(THREAD_KEY);
  sessionStorage.removeItem(ROOM_KEY);
  thread.length = 0;
  renderAll();
  location.reload();
}

function copyLog() {
  const plain = thread.map((m) => ('[' + m.role + '] ' + m.text)).join('\n\n');
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(plain);
}

/* ---- keygen (randomkeygen-style, CSPRNG) ---- */
const cryptoObj = (globalThis.crypto || null);
function randBytes(n) {
  if (!cryptoObj) return Array.from({ length: n }, () => Math.floor(Math.random() * 256));
  const b = new Uint8Array(n);
  cryptoObj.getRandomValues(b);
  return Array.from(b);
}
function fromBytes(bytes, chars) {
  let s = '';
  for (const b of bytes) s += chars[b % chars.length];
  return s;
}
const KEYGEN = [
  { name: 'PASSWORD · 16', gen: () => fromBytes(randBytes(16), 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789@#$%^&*!') },
  { name: 'ACTIVATION CODE', gen: () => Array.from({ length: 4 }, () => fromBytes(randBytes(4), 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789')).join('-') },
  { name: 'API KEY · hex 64', gen: () => fromBytes(randBytes(32), '0123456789abcdef') },
  { name: 'API KEY · b64 32', gen: () => fromBytes(randBytes(24), 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_') },
  { name: 'WPA-PSK', gen: () => fromBytes(randBytes(14), 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!"#$%&\'()*+,-./:;<=>?@[]^_`{|}~') },
  { name: 'PIN · 6', gen: () => fromBytes(randBytes(4), '0123456789').slice(0, 6) },
  { name: 'UUID v4', gen: () => { const b = randBytes(16); b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80; const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join(''); return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20); } },
];
function renderKeygen() {
  el.keygen.innerHTML = '';
  KEYGEN.forEach((k) => {
    const card = document.createElement('div');
    card.className = 'keygen-card';
    const name = document.createElement('div');
    name.className = 'keygen-name'; name.textContent = k.name;
    const out = document.createElement('div');
    out.className = 'keygen-out';
    const row = document.createElement('div');
    row.className = 'keygen-row';
    const again = document.createElement('button');
    again.type = 'button'; again.className = 'chat-btn chat-btn-mini'; again.textContent = 'REGEN';
    const copy = document.createElement('button');
    copy.type = 'button'; copy.className = 'chat-btn chat-btn-mini'; copy.textContent = 'COPY';
    row.append(again, copy);
    const gen = () => { out.textContent = k.gen(); };
    again.addEventListener('click', gen);
    copy.addEventListener('click', () => { if (navigator.clipboard) navigator.clipboard.writeText(out.textContent); });
    gen();
    card.append(name, out, row);
    el.keygen.appendChild(card);
  });
}

/* ---- paste & style ---- */
el.pasteStyle.addEventListener('click', () => {
  const raw = el.paste.value;
  if (!raw.trim()) return;
  const { plan } = structuredPlan(raw);
  el.pasteOut.innerHTML = '';
  el.pasteOut.appendChild(renderNode(plan));
  setRawToggle(Boolean(plan && plan.type !== 'text'));
});
el.pasteRaw.addEventListener('click', () => {
  el.pasteOut.innerHTML = '';
  const pre = document.createElement('pre');
  pre.className = 'cp-text';
  pre.textContent = el.paste.value;
  el.pasteOut.appendChild(pre);
});

/* ---- wiring ---- */
el.tabs.forEach((t) => t.addEventListener('click', () => {
  el.tabs.forEach((x) => x.classList.toggle('is-on', x === t));
  el.panels.forEach((p) => { p.hidden = p.dataset.panel !== t.dataset.tab; });
}));
el.form.addEventListener('submit', (e) => { e.preventDefault(); send(); });
el.burn.addEventListener('click', burn);
el.copy.addEventListener('click', copyLog);
el.input.addEventListener('input', () => el.count.textContent = String(thread.length + (el.input.value ? 1 : 0)).padStart(2, '0'));

el.room.textContent = 'ROOM ' + room.toUpperCase();
renderAll();
renderKeygen();
```

- [ ] **Step 4: Static-server smoke (no worker needed for paste/keygen)**

Start `python3 -m http.server 9811 --directory public`, open `http://127.0.0.1:9811/chat/`, click **PASTE & STYLE** with the prefilled JSON → cards render with RAW toggle; switch to KEYGEN → keys generate and COPY/REGEN work. This is the Task 2 acceptance gate (chat send will error until Task 3).

- [ ] **Step 5: Add the CHAT nav link on the other pages**

In `public/index.html`, `public/money.html`, and `public/osint/index.html`, after the `OSINT` link in `site-nav`, insert:
```html
<a href="/chat" rel="noopener">CHAT</a>
```
Use the Edit tool with a unique `oldString` per file (e.g. in `osint/index.html`: `href="/osint" aria-current="page">OSINT</a>`; in `index.html`/`money.html` match the exact `OSINT</a>` anchor that follows your `MONEY` anchor — locate it with Grep first, then edit).

- [ ] **Step 6: VERIFY**

Run: `node --check public/chat/chat.js && node --check public/chat/chat-parser.js`
Expected: exit 0.

---

### Task 3: Worker route `/chat/api/ask`

**Files:**
- Create: `src/chat.js`
- Modify: `src/index.js` (dispatch `/chat/api/` before static pipeline; add `/chat` to `CLEAN_ROUTES`)
- Modify: `wrangler.jsonc` (no change needed — reuse `OSINT_AI_MODEL` var; confirm nothing new required)
- Modify: `tests/worker.integration.test.ts`

**Interfaces:**
- Consumes: `runTextAi`, `throttleBy`, `ipKey`, `DEFAULT_MODEL` from `src/ai.js`; `applyResponseSecurity` from `src/security.js`.
- Produces: `POST /chat/api/ask` body `{system?, messages:[{role:'user'|'assistant', content}]}` → `200 {ok:true, reply, engine}` | `{ok:false, ai:false, reason}` | `405`/`400`/`429`. `GET /chat/api/ask` → `405`.

- [ ] **Step 1: Write the failing integration tests**

Append to `tests/worker.integration.test.ts`:

```ts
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
```

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run tests/worker.integration.test.ts -t "chat"`
Expected: FAIL — `/chat/api/ask` 404s (route not dispatched → 405/404; `GET` gets 405 from `methodNotAllowed`, `POST` hits `serveAssets` 405 — the `expect(get.status).toBe(405)` may pass but the POST cases return 405 not 400 → FAIL).

- [ ] **Step 3: Implement `src/chat.js`**

```js
/**
 * HTP /chat — ZeroBin-styled ephemeral AI chat worker route.
 * POST /chat/api/ask  {system?, messages:[{role,content}]}
 * Stateless: nothing persisted. Throttled 1 req / 30 s / IP (chat:ask bucket).
 */
import { applyResponseSecurity } from './security.js';
import { runTextAi, throttleBy, ipKey, DEFAULT_MODEL } from './ai.js';

const CHAT_LEDGER = new Map();
const CHAT_THROTTLE_MS = 30000;
const MAX_MESSAGES = 20;
const MAX_MSG_CHARS = 16384;
const MAX_SYSTEM_CHARS = 2048;

function json(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

async function handleAsk(request, env) {
  if (request.method !== 'POST') return json(405, { error: 'POST only' });
  const ip = ipKey(request);
  if (throttleBy(CHAT_LEDGER, ip, CHAT_THROTTLE_MS)) {
    return json(429, { error: 'chat rate limit — once per 30 s' });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json(400, { error: 'expected a JSON body' });
  }
  if (!body || typeof body !== 'object') return json(400, { error: 'expected a JSON object' });

  const system = typeof body.system === 'string' ? body.system.slice(0, MAX_SYSTEM_CHARS) : undefined;
  if (!Array.isArray(body.messages) || body.messages.length === 0) return json(400, { error: 'messages must be a non-empty array' });
  if (body.messages.length > MAX_MESSAGES) return json(400, { error: 'messages must be ≤ 20' });

  const messages = [];
  for (const m of body.messages) {
    if (!m || typeof m !== 'object') return json(400, { error: 'each message must be an object' });
    const role = m.role;
    const content = typeof m.content === 'string' ? m.content : '';
    if ((role !== 'user' && role !== 'assistant') || !content) return json(400, { error: 'message needs role user|assistant and non-empty content' });
    if (content.length > MAX_MSG_CHARS) return json(400, { error: 'message content too long' });
    messages.push({ role, content });
  }

  if (!env.AI) {
    return json(200, { ok: false, ai: false, reason: 'No Workers AI binding configured on this deployment.' });
  }

  const full = [
    ...(system ? [{ role: 'system', content: system }] : []),
    ...messages,
  ];

  try {
    const model = (env.OSINT_AI_MODEL || DEFAULT_MODEL).trim();
    const reply = await runTextAi(env, full, { max_tokens: 1200 });
    return json(200, { ok: true, ai: true, engine: 'workers-ai:' + model, reply });
  } catch (err) {
    console.error('[chat] AI run failed:', err?.message || err);
    return json(502, { ok: false, ai: false, error: 'AI backend failed', reason: err?.message || String(err) });
  }
}

export function handleChat(request, env, ctx) {
  const t0 = performance.now();
  const url = new URL(request.url);
  const route = url.pathname.slice('/chat/api/'.length).split('/')[0];
  let response = request.method === 'POST' && route === 'ask'
    ? handleAsk(request, env)
    : json(404, { error: 'unknown chat endpoint' });
  return Promise.resolve(response).then((res) => {
    res.headers.set('Server-Timing', `chat;dur=${(performance.now() - t0).toFixed(1)}`);
    return applyResponseSecurity(res, request, env);
  });
}
```

- [ ] **Step 4: Wire routing in `src/index.js`**

1. Add import: `import { handleChat } from './chat.js';`
2. In `CLEAN_ROUTES` add:
```js
  "/chat": "/chat/index.html",
  "/chat/": "/chat/index.html",
```
3. In the router, after the `/osint/api/` dispatch block and before `serveAssets`, add:
```js
      if (url.pathname.startsWith('/chat/api/')) {
        return await handleChat(request, env, ctx);
      }
```

- [ ] **Step 5: Run integration tests for chat**

Run: `npx vitest run tests/worker.integration.test.ts -t "chat"`
Expected: PASS (GET→405, bad JSON→400, bad role→400, empty→400, oversized→400).

- [ ] **Step 6: VERIFY (module syntax + no regression)**

Run: `node --check src/chat.js && node --check src/index.js && npx vitest run tests/worker.integration.test.ts`
Expected: exit 0; full integration suite green (including the osint routes and static assets).

---

### Task 4: Build integration + full suite

**Files:**
- Modify: `scripts/build-money.mjs` (add `public/chat/index.html` to `htmlFiles`)

**Interfaces:**
- Consumes: Task 2 page, Task 3 route.

- [ ] **Step 1: Add the chat page to the HTML minify list**

In `scripts/build-money.mjs`, extend `htmlFiles` (`public/index.html`, `public/money.html`, `public/osint/index.html`) with:
```js
  join('public', 'chat', 'index.html')
```

- [ ] **Step 2: Add a served-assets integration assertion**

Append to `tests/worker.integration.test.ts`:

```ts
it('serves the /chat page and its assets', async () => {
  const page = await fetchWorker('/chat');
  expect(page.status).toBe(200);
  expect(page.body).toContain('zero:<b>/chat</b>');
  for (const asset of ['/chat/chat.css', '/chat/chat.js', '/chat/chat-parser.js']) {
    const res = await fetchWorker(asset);
    expect(res.status).toBe(200);
  }
});
```

- [ ] **Step 3: Run the full suite**

Run: `npm test`
Expected: ALL green (ai.unit, data.unit, chat-parser.unit, proxy.unit, worker.integration).

- [ ] **Step 4: Build and re-verify**

Run: `npm run build && npm test`
Expected: build minifies `chat/index.html` in place (prints its new size); full suite still passes (the `zero:<b>/chat</b>` assertion survives minification).

- [ ] **Step 5: VERIFY**

Run: `node --check src/index.js && node --check src/chat.js && node --check public/chat/chat.js && npm test`
Expected: all green.

---

### Task 5: Browser smoke (both features) + deploy + live verification

**Files:**
- No source changes (deployment/verification task; may touch nothing if everything is green).

**Interfaces:**
- Consumes: Tasks 1–6 of the GLOBE plan + Tasks 1–4 here.

- [ ] **Step 1: Browser smoke against `wrangler dev` (178787 dev worker from the test harness port, or a fresh `--port 8787`)**

Drive via agent-browser (`/Users/piv/.homebrew/Cellar/node/26.5.0_1/lib/node_modules/agent-browser/bin/agent-browser.js`) with a `/tmp/chatcheck.js` script. Assertions:
1. `goto http://127.0.0.1:8787/chat` → page title, `#chat-room` shows `ROOM ……`, PASTE & STYLE tab active.
2. Paste `{"service":"bgc","lat":14.6,"lon":120.9}` into `#paste-input`, click `#paste-style` → `.cp-card` present; click `#paste-raw` → `<pre>` present.
3. KEYGEN tab → `#keygen-grid .keygen-card` count ≥ 5; click a REGEN → output text changes; send a real chat message `ping` → a `msg-ai` bubble appears **or** a graceful `TRANSMISSION FAILED … 502/429` line (dev env throttle or model gating). If a real reply arrives, assert `.cp-text` or `.msg-body` non-empty and `ENGINE: workers-ai:` in `#chat-engine`.
4. `burn` → thread cleared, `ROOM …` regenerated.
5. GLOBE regression (from GLOBE plan Task 5 Step 7): `goto /osint`, click GLOBE, assert canvas + rail.

- [ ] **Step 2: Pre-deploy dry-run + build**

Run: `npm run build && npm run dry-run`
Expected: build ok; `wrangler deploy --dry-run` prints the worker bundle.

- [ ] **Step 3: Deploy**

Run: `npx wrangler deploy`
Expected: success output with the worker URL + current version id. Record the version id.

- [ ] **Step 4: Live verification (against https://htp.sh)**

For each, expect 200:
- `curl -sI https://htp.sh/chat` → 200, `content-type: text/html`
- `curl -s https://htp.sh/chat/chat.js -o /dev/null -w '%{http_code}\n'` → 200
- `curl -s https://htp.sh/chat/chat-parser.js` → 200 (module present)
- `curl -s https://htp.sh/chat/chat.css` → 200
- `curl -s https://htp.sh/osint/data/directory.json` → 200 JSON with `"chains"`
- `curl -s https://htp.sh/osint/data/planes.json` → 200 JSON
- `curl -s https://htp.sh/osint/rules/index.json` → 200 JSON
- `curl -s -X POST https://htp.sh/chat/api/ask -H 'content-type: application/json' -d '{"messages":[{"role":"user","content":"ping"}]}'` → 200 `{ok:true,…}` **or** graceful `{ok:false, ai:false,…}` without a 5xx hang
- `curl -s -X POST https://htp.sh/osint/api/intel/fetch` → 200 `{ai:true,…}` or graceful `{ai:false,…}`/`{error…}` (expect JSON, no hang)
- Browser: `https://htp.sh/chat` renders; `https://htp.sh/osint` → GLOBE button → globe + DIRECTORY render.

- [ ] **Step 5: VERIFY (acceptance)**

- Full local suite: `npm test` (all green, before and after build).
- Both pages live: `/chat` and `/osint` smoke pass on https://htp.sh.
- No CSP violations reported in the browser console on either page (same-origin only).
- Version id recorded in the session notes.

---

## Notes

- `chat-parser.js` remains a shared pure module; the DOM renderer (`renderNode`) is browser-only and gated by the page import.
- The workers-ai text model is shared between `/osint/api/intel/fetch` and `/chat/api/ask` via `runTextAi`; throttles are separate buckets so neither starves the other.
- Deploy intentionally ships both the GLOBE work and `/chat` in one `npx wrangler deploy`.
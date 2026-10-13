# HTP "/chat" — Offline In-Browser LLM, Grounding, and Local Tools

Date: 2026-09-25
Status: approved (2026-09-25)

## Summary

Move `/chat` inference from Workers AI into the browser so nothing leaves the device. Add a
four-level thinking pipeline, a redacted PixelMan corpus for retrieval, local tool calling, and
re-enable WAF body inspection on the chat route using scored gate 12 instead of a blanket
exemption. The server route stays as an explicit opt-in fallback.

Follow-up turns reuse a shared `DynamicCache`, making turn 2+ roughly 3–4× faster than
re-encoding the conversation (§Performance). Each reply displays the E8 signature of the prompt
that produced it, extending the site's existing header motif to the chat surface.

## Blocking prerequisite: rotate PixelMan credentials

`~/PixelMan` was found to contain live secrets, which were committed to the `/Users/piv` dotfiles
repo. These must be rotated **before** any part of the corpus pipeline runs, and independently of
this project:

| File | Line | Secret |
|---|---|---|
| `hop-analysis.md` | 11 | WireGuard `PrivateKey` (valid base64 32-byte) |
| `hop-analysis.md` | 24 | WireGuard `PrivateKey` (valid base64 32-byte) |
| `hop-analysis.md` | 75 | Cloudflare WARP `access_token` (UUID) |
| `hop-analysis.md` | 83 | Cloudflare WARP `access_token` (UUID, second) |
| `tools/.routerrc.example` | 11 | `ROUTER_PASS` — LAN router root password |

They have been committed to a repository and must be treated as exposed. The corpus generator
redacts them (§5) so they are never published, but redaction is not remediation: rotate the two
WireGuard keys, revoke **both** WARP tokens, and change the router password.

The `hop-analysis.md` line 83 token was missed by the original scan, which truncated its output per
file. An exhaustive pass during source verification found it, which is why the generator ships a
verifier independent of the redaction rules (§5).

## Context

The current chat posts to `/chat/api/ask`, which calls Workers AI (`@cf/qwen/qwen3.8-27b`) and
returns a complete JSON response. Consequences: server inference cost, a 30 s per-IP throttle,
and prompts leaving the device.

Two problems surfaced during testing:

1. **WAF false positives.** Gate 12 keyword-matched security-themed prompts and returned an HTML
   403, which the client surfaced as `TRANSMISSION FAILED`. Fixed short-term by exempting
   `/chat/api/` from body scanning — which is the thing this design replaces.
2. **CC rate limit exhaustion.** A shared 100/min ledger counted asset GETs, so loading a page
   exhausted the budget. Fixed by splitting gate 13 into `asset` and `dynamic` ledgers.

## Goals

- Inference runs in the browser; no prompt or completion crosses the network.
- Thinking quality improves measurably over a single raw generation, with cost under user control.
- The model can answer questions grounded in the PixelMan corpus, with no secret ever published.
- The model can call a small set of local tools, with every call visible to the user.
- The WAF governs every request to `/chat/api/`, including the body, without false-positiving on
  legitimate security questions.

## Non-goals

- Fine-tuning or LoRA. Grounding is retrieval-augmented prompting only; weights never change.
- Remote MCP servers. No stdio, no sockets, no third-party tool endpoints.
- OPFS weight storage (Cache API first, measure later).
- Threaded WASM. No `SharedArrayBuffer`, so no `Cross-Origin-Embedder-Policy`.
- Multi-user or cross-device state. Everything is session-scoped.

## Decisions

| Decision | Choice | Rationale | Rejected |
|---|---|---|---|
| Where inference runs | In-browser | Requirement | Workers AI; server proxy |
| Runtime | `@huggingface/transformers` (ONNX Runtime Web) | Only mature runtime serving one ONNX artifact on both `webgpu` and `wasm` | WebLLM/MLC (WebGPU-only, needs a second runtime and a second weight set) |
| Default model | `onnx-community/Qwen2.5-0.5B-Instruct`, `dtype: q4` | ~300–400 MB, Apache-2.0, adequate at 4-bit | SmolLM2-360M (weaker); Qwen2.5-1.5B (~1 GB, GPU-only in practice) |
| No WebGPU | Auto-select `device: 'wasm'` | Same model still runs | Server fallback (reintroduces a second code path, breaks offline property) |
| Reply delivery | Stream tokens into the thread | Non-streaming local inference reads as a broken page | Full-response-then-insert |
| Edit responses | Edit an AI reply in place | Correct one bad turn without restarting | Regenerate-and-compare |
| Weights hosting | Cloudflare R2 via `/models/*` | Keeps `connect-src 'self'`, immutable caching | HuggingFace CDN (needs CSP widening, third-party contact per visitor) |
| Corpus hosting | Static same-origin JSON in `public/chat/corpus/` | 47 KB; no R2 dependency, so this feature is not blocked on account access | R2; inlining into JS |
| Grounding strategy | Two-tier: always-on primer + BM25 top-2 | 47 KB ≈ 13k tokens would otherwise eat the context window and cripple WASM | Full-context stuffing; embeddings (needs a second model for no gain at 12 files) |
| Tool protocol | Text `<tool_call>` in the system prompt + strict parser | Template-based `tools` support is unreliable at 0.5B; text degrades to a normal answer instead of breaking | `apply_chat_template(…, {tools})` |
| Thinking cost control | Four-level selector, default `FAST` | The three passes multiply; a fixed pipeline is unusably slow on CPU | Always-all; per-pass toggles (express unusable combos silently) |
| Reply speed | Shared `DynamicCache` via `past_key_values` | Prefill dominates; caching the stable prefix removes it (4235→117→72 ms across three turns) | Recomputing each turn; no cache |
| Server route | Kept, opt-in `USE SERVER INSTEAD` | Escape hatch if the model won't load; route stays WAF-controlled | Deleting it (nothing left to govern, no fallback) |
| Gate 12 on chat | Scored, all rules still run | Satisfies "WAF controls all chat requests" without re-breaking security questions | Hard first-match (the original bug); structural-only (prompt injection passes) |
| Omnigent | Not integrated | Python harness for cloud coding agents; cannot run on Workers or offline | Embedding; standing it up beside the site |

### Rejected: Omnigent integration

`omnigent-ai/omnigent` (Apache-2.0, 10.2k stars) is a Python meta-harness that orchestrates Claude
Code, Codex, Cursor, and Pi as subprocesses, with an MCP server pool and gRPC routing. It cannot
run here: Cloudflare Workers has no Python runtime or subprocess support, the framework's agents
require cloud LLM CLIs (inherently networked), and MCP transport is stdio/gRPC. `sdks/` is
Python-only and `web/` is React Native + Electron — neither is embeddable. The requested
capability is delivered instead by §6.

### Rejected: E8 mathematics for model quality, and E8-to-English translation

`computeE8PiMetrics` (`src/index.js:129`) is a header signature: a path hash times the Weyl group
order (696729600), XORed against a 248-dimension constant, emitted as `X-E8-Signature-Hex`.
E8 Lie-group mathematics has no bearing on transformer inference quality.

**Root lattices cannot translate to English.** The E8 root system is 240 vectors in 8 dimensions —
112 of the form ±eᵢ±eⱼ, and 128 half-integer vectors of even parity. That is the complete content,
and none of it carries linguistic information: there is no mathematical relationship between a
root's coordinates and a word. A bijection from 240 roots to 240 words would be a lookup table we
invented, not structure the mathematics supplies. Constrained decoding over such a table produces
strictly worse answers than unconstrained generation, because it forces every token through a
240-symbol bottleneck.

**A transformer does not "calculate E8 and then reply."** The transformer is the language model.
Routing generation through a lattice-coordinate intermediate adds a lossy hop between the model and
its own output, and costs latency rather than saving it.

What E8 *is* used for here: a visible per-turn prompt signature (§E8 signature display) and the
`e8_signature` tool — both real deterministic computations, both labeled as fingerprints.

## Architecture

### Module map

Static ESM under `public/`, matching the chat page's no-build convention.

| File | Responsibility | Pure? |
|---|---|---|
| `public/chat/ai-prompts.js` | `DEFAULT_SYSTEM_PROMPT`, `TOOL_PROTOCOL`, `DOMAIN_PRIMER` + its tags, `buildMessages()`, context clamp | Yes |
| `public/chat/ai-params.js` | Parameter schema, defaults, clamping, `sessionStorage` | Yes |
| `public/chat/ai-retrieve.js` | BM25 scorer, chunking, top-k selection over the corpus | Yes |
| `public/chat/ai-think.js` | Level → pass plan, pass sequencing, consensus selection | Yes |
| `public/chat/ai-tools.js` | Tool registry, JSON Schemas, argument validation, execution | Yes |
| `public/chat/ai-e8.js` | Client-side `computeE8PiMetrics` equivalent + prompt signature | Yes |
| `public/chat/ai-engine.js` | Device probe, load orchestration, generate/abort/unload, `DynamicCache` ownership, stats | No |
| `public/chat/ai-worker.js` | Hosts transformers.js + ORT off the UI thread; owns the shared KV cache | No |
| `public/chat/chat.js` | **Modified**: drives engine, thinking, tools, streaming, edit-in-place | No |
| `public/chat/corpus/index.json` | Redacted corpus manifest (generated) | Data |
| `scripts/build_corpus.mjs` | Reads PixelMan via `git show`, redacts, emits corpus, verifies | Node |

Vendored runtime at `public/js/vendor/transformers/` with a pinned `VERSION` file. `env.allowRemoteModels`
is forced off so the runtime can only fetch `/models/*`. Vendoring is required, not stylistic:
`script-src` is `'self'`-only.

### Worker protocol

```
→ { type:'init',  modelId, dtype, device }        // device: 'auto'|'webgpu'|'wasm'
← { type:'progress', loaded, total, pct, file }   // real byte counts
← { type:'ready', device, adapterName, backend, ctxTokens }
← { type:'error', stage:'probe'|'download'|'load'|'generate', message }
→ { type:'generate', id, messages, params, cache:'reuse'|'reset' }
← { type:'token',   id, delta }
← { type:'done',    id, text, stats:{ tokens, ms, tokPerSec, cachedTokens } }
← { type:'aborted', id, text }                    // partial text preserved
→ { type:'abort',   id }
→ { type:'invalidate' }                           // cache no longer matches the prefix
→ { type:'unload' }
```

One generation at a time. A thinking level is a sequence of `generate` calls issued by the engine;
`abort` cancels the current pass and keeps any partial final-pass text. Cache semantics are in
§Performance.

### Data flow

```
send()
  → buildMessages(thread, systemPrompt, limits)      // system turn, then thread, oldest dropped
  → corpus_search via BM25 (ai-retrieve)             // top-2 chunks if lexical overlap
  → plan = levelToPasses(level)                     // ai-think
  → for each non-final pass: generate() into scratch, no UI stream
  → final pass: generate() with streaming into the live bubble
  → tool loop: parse <tool_call>, validate, execute, append result, re-generate (max 4)
  → on completion: persist text, render cards if a ``` fence closed
```

Context is re-clamped before **every** pass, not just the first — enriched and drafted messages
grow and can overflow the window mid-chain.

## Performance

Inference speed is dominated by prefill — re-encoding the system prompt, the ~2 KB primer, the tool
protocol, and every prior turn on every message. transformers.js supports `past_key_values`
through the pipeline API (PR #1638), which makes that cost disappear for the stable prefix.
Reported figures from that work: 4235 → 117 → 72 ms across three turns with a shared cache, versus
4355 → 293 → 248 ms without.

**`DynamicCache` ownership.** The worker creates one `DynamicCache` and passes it to every
`generate()` call. The engine holds it across turns; the worker owns disposal.

**Invalidation.** A cached prefix is only valid while the tokens before the new turn are unchanged.
The engine therefore sends `cache: 'reuse'` only when the prefix is byte-identical to the last
generation, and `'reset'` otherwise. Any of these forces a reset:

- system prompt or primer edited, or the context-window control changed
- `DOMAIN_PRIMER` truncated differently because the window is at a tier boundary (§Grounding)
- model, `dtype`, or device changed
- a tool-loop iteration inserted an assistant/tool turn before the new user turn
- an edit-in-place rewrote an earlier turn
- `EAT & BURN`, or a thinking level whose non-final passes reshape the prefix

Consequence: the `DEEP` and `PARANOID` levels invalidate more often, because their intermediate
passes rewrite the message list. `OFF` and `FAST` cache cleanly across turns. This is stated in the
UI as a speed tradeoff rather than hidden.

**Device selection is WebGPU-first.** `webgpu` when an adapter is available, `wasm` otherwise.
Cache correctness is identical on both; WebGPU is simply faster.

**Defaults shift for speed.** Default thinking level is `FAST` (2 generations). `DEEP` and
`PARANOID` remain opt-in.

**`cachedTokens` is reported** in `done.stats` and shown in the composer, so the speedup is
observable rather than a claim. First turn is always uncached and is labeled as such.

## E8 signature display

The composer already renders `ENGINE: …` (`public/chat/index.html`, `id="chat-engine"`). After each
reply it additionally shows the E8 signature of the prompt that produced it:

```
ENGINE: qwen2.5-0.5b/q4 · wasm · FAST · E8 0x7f3a91c4e2b8d015
```

`ai-e8.js` is a client-side port of `computeE8PiMetrics` (`src/index.js:129`): a 64-bit path/prompt
hash times the Weyl group order (696729600), XORed against a root projection involving the
248-dimension and 240-root constants. The site already emits these values as `X-E8-Signature-Hex`
on every response; this surfaces the same computation per chat turn.

**This is a fingerprint, not semantics.** The E8 root system is 240 vectors in 8 dimensions — 112 of
the form ±eᵢ±eⱼ and 128 half-integer vectors of even parity — with no linguistic content. A
deterministic signature is meaningful: identical prompts produce identical signatures, and it
extends the site's existing header motif to the chat surface. A root-to-English mapping is not,
and is explicitly not built (§Rejected).

## Thinking pipeline

| Level | Passes | Generations | Default | KV cache |
|---|---|---|---|---|
| `OFF` | answer | 1 | — | Reused across turns |
| `FAST` | enrich → answer | 2 | **Yes** | Reused across turns |
| `DEEP` | enrich → draft → critique → revise | 4 | — | Reset most turns |
| `PARANOID` | enrich → 3×(draft → critique → revise), consensus | 10 | — (opt-in only) | Reset most turns |

Default is `FAST` on every device, not device-dependent: the §Performance cache makes `FAST` cheap
enough that a second generation no longer costs what it did. `DEEP` and `PARANOID` invalidate the
cache more often (§Performance), which is part of why they are opt-in.

- **enrich** — rewrites the user's last message to restate the task and fold in retrieved chunks.
- **critique** — a separate generation asked to find real flaws in the draft.
- **revise** — consumes draft + critique.
- **consensus** — picks the candidate with the highest mean normalized-token overlap against the
  other two.

**Only the final pass streams into the visible bubble.** The composer chip shows the current pass
(`THINKING — CRITIQUE 2/3`). Cancellable at any point; partial final text is kept and marked
`TRUNCATED`.

PARANOID is never a device default: at 10 generations it is 10× the base reply, which on CPU/WASM
is minutes. It ships labeled experimental. The self-critique pass is the weakest link — a 0.5B
model often finds no real flaws and can talk itself out of a correct answer. DEEP is the honest
ceiling for small models; the picker is the real accuracy lever.

## Grounding

**Retrieval-augmented prompting, not fine-tuning.** Weights never change; retrieved text enters
the context at inference.

Two tiers, because 47 KB (~13k tokens) in every request would exhaust the context window:

- **Tier 1 — domain primer.** A hand-written ~2 KB constant, `DOMAIN_PRIMER`, in
  `ai-prompts.js`, naming the corpus domains (nginx hardening, WireGuard/WARP multihop,
  GL.iNet/OpenWrt, router shell tooling) and carrying a tag per corpus file. Always present, so
  the model is domain-aware even on unrelated questions.
- **Tier 2 — BM25 retrieval.** Heading-aware ~800-char chunks, top-2 by lexical overlap, injected
  only when relevant. Pure JS in `ai-retrieve.js`; at 12 files BM25 is correct and embeddings
  would need a second model for no measurable gain.

**Budget interaction.** The primer (~2 KB) and two chunks (~1.6 KB) total ~3.6 KB, which exceeds
the 512-token minimum context setting. `buildMessages` therefore reserves room for grounding
before filling the window: the primer is dropped entirely below a 1024-token window, truncated to
fit between 1024 and 2048, and whole above that. Retrieved chunks are dropped before the primer is
truncated — domain awareness is worth less than the specific evidence for the question at hand.
This is the one place the context-window control changes prompt *shape*, not just length.

A test enforces primer/corpus consistency both ways: every corpus file is reachable from a primer
tag, and every primer tag matches a file. A stale primer fails CI instead of degrading silently.

### Honest limitation

A 0.5B model grounded on 47 KB of nginx/WireGuard material will cite the right snippets and copy
correct config shapes reliably, but it will not reason at expert depth, and during self-critique it
may still abandon a correct answer. Grounding makes a small model *reliable* far more than it
makes it *smart*.

## Corpus generation and redaction

`scripts/build_corpus.mjs`, node, no dependencies.

**PixelMan is now a real git repository** (see "Corpus source correction" below). The generator
reads via `git show <rev>:<path>` against `~/PixelMan`, not filesystem reads, so that a moved or
pruned checkout cannot silently produce an empty corpus.

Source inventory — 49,254 bytes across 12 files (the original spec said 47 KB; the exact total is
49,254 and is what the corpus assertions pin):

```
glinet-requirements.md            7218
hop-analysis.md                   6992
tools/.routerrc.example            859
tools/analyze/config-analyze.sh   3327
tools/analyze/fs-analyze.sh       1263
tools/analyze/nginx-analyze.sh    6910
tools/bin/common.sh               3873
tools/bin/router-dump.sh          4394
tools/bin/router.sh               6630
tools/remote/dump.sh              2685
tools/remote/inventory.sh         2272
tools/validate-simple.sh          2831
```

### Corpus source correction

An earlier draft of this spec claimed PixelMan was an empty directory with content reachable
through `git show`. That was wrong in a way that would have produced an empty corpus, so it was
verified before any plan was written:

- `~/PixelMan` had **no `.git`** and no files on disk — only empty `docker/nginx/` and `web/`
  directories. Every git command run there resolved to the enclosing `/Users/piv` dotfiles repo.
- The 12 files existed only inside a git worktree at
  `/Users/piv/.claude/worktrees/agent-af71d86e76d17810f` (branch `worktree-agent-af71d86e76d17810f`,
  commit `3c6204e`), and two sibling worktrees were already `prunable`.
- `git log --all -1 -- <path>` and `git ls-tree -r` behaved inconsistently against those
  commits. The reliable pattern is to iterate `git rev-list --all` and test
  `git cat-file -e "$rev:$path"` before `git show "$rev:$path"`.

**Resolution:** the user chose to promote PixelMan to a real repository rather than depend on a
prunable worktree. `~/PixelMan` is now `git init`-ed, all 12 files were recovered, and the first
commit (`f1e4253`) was made **after** redaction, so no live credential entered its history.
`verify-no-secrets.mjs` in that repo is the reusable check.

**A fifth secret was found during this verification** that the original four-item scan had
truncated, bringing the rotation list to five:

| Source (pre-redaction) | Secret |
|---|---|
| `hop-analysis.md` line 11 | WireGuard `PrivateKey` |
| `hop-analysis.md` line 24 | WireGuard `PrivateKey` |
| `hop-analysis.md` line 75 | Cloudflare WARP `access_token` |
| `hop-analysis.md` line 83 | Cloudflare WARP `access_token` (second) |
| `tools/.routerrc.example` line 11 | `ROUTER_PASS` — LAN router root password |

The LAN IP `192.168.8.1` is also rewritten to the RFC 5737 documentation address `192.0.2.1`.

All five were committed to the `/Users/piv` dotfiles repo before any of this work, so **rotation is
unavoidable and remains a blocking prerequisite** for the corpus task. Redaction limits what gets
published; it does not un-expose anything.

Redactions, chosen to preserve the config shape being taught:

| Pattern | Becomes |
|---|---|
| `PrivateKey = <base64, 32 bytes>` | `PrivateKey = <redacted-wg-private-key>` |
| `access_token = <uuid>` | `access_token = <redacted-warp-access-token>` |
| `ROUTER_PASS="…"` | `ROUTER_PASS="<redacted>"` |
| `192.168.8.1` | `192.0.2.1` (RFC 5737) |

WARP-internal addresses such as `10.0.0.2/32` are structural and are preserved.

The generator **fails loudly, twice**: it re-scans its own output for high-entropy base64 and UUID
patterns, and greps for the four literal secret values from the source. Any hit exits non-zero. A
redaction bug must break the build, not publish a key. Output manifest carries byte size and
sha256 per document for cache-busting.

## Local tool calling

Text-based protocol in the system prompt; the model emits
`<tool_call>{"name":"…","arguments":{…}}</tool_call>` and a strict parser extracts it. If the
model emits prose instead, the parser finds nothing and the turn is a normal answer — degradation,
not breakage.

| Tool | Does |
|---|---|
| `corpus_search` | BM25 over the corpus; the same retriever the enrich pass uses |
| `site_route` | Explains what handles a given path, from the site's route table |
| `waf_rules` | Returns which gate would fire on a sample request, from `data/waf/*.json` |
| `e8_signature` | Client-side `computeE8PiMetrics` (§E8 signature display) — a deterministic fingerprint, not semantics |

**Loop:** maximum 4 tool iterations, then a final generation with tools disabled. Every call
renders as a visible chip (`⚙ corpus_search("wgcf multihop") → 3 hits`) so the user sees what the
model did — important when the model is small and prone to looping.

**Safety properties:**

- **No network.** No tool takes a URL or fetch parameter, and no tool body contains `fetch(` or
  `XMLHttpRequest` — enforced by a test that reads the registry source and fails on either.
- **Validated arguments.** Per-tool JSON Schemas checked before execution. Unknown tool or invalid
  arguments produce an error result fed back to the model, never an exception.
- **Bounded results.** Tool output truncated to 2 KB before re-entering context, so a large corpus
  hit cannot blow the context window.

No new CSP directives are needed beyond §Security.

## WAF: scored gate 12

`AI_BODY_SCAN_EXEMPT` (`src/waf.js:347`) is replaced by `AI_PROMPT_ROUTES = ['/chat/api/']`. The
exemption concept disappears: all 26 `post.json` rules run on every chat request, and only the
verdict changes.

Each rule gains a `weight`:

- **3** — self-contextual attack syntax already inside the match: `post#25` (`; id`, `| sh`),
  `post#21` (`; drop table`), `post#2` (`union … select`).
- **1** — bare topic vocabulary: `post#13` (`system`, `eval`, `shell_exec`, `file_get_contents`).

Verdict: `score >= 3` → block. `score < 3` → pass, and the hit is recorded through the existing
`monitorRule` counter so it appears in `/api/waf/status` and can be tuned from real traffic.

Worked examples:

- `how do I use system() in shell` → matches `post#13`, score 1 → passes, and is logged.
- `union all select … ; drop table users` → matches `post#2` and `post#21`, score 6 → blocks.

Non-AI routes keep the existing hard first-match `fail()`. A classic web form should still block
on a single signature, not a score.

Gates 1–11 and 13 are unchanged: `/chat/api/` is still subject to IP, method, shape/size, url,
args, cookie, referer, UA, header, range, and the split asset/dynamic CC budget. The route's own
30 s throttle and `MAX_MESSAGES` caps in `src/chat.js` also stay.

## Weights hosting

- R2 bucket bound as `MODELS` in `wrangler.jsonc`. **Requires Cloudflare account access.**
- `GET /models/*` dispatched before the static pipeline in `src/index.js`, alongside `/chat/api/`:
  streams the R2 object, `Content-Type` by extension, `Content-Length` from the object,
  `Accept-Ranges`/`206` for resumable downloads, and
  `Cache-Control: public, max-age=31536000, immutable` on a versioned path such as
  `/models/qwen2.5-0.5b-instruct-q4/v1/`.
- Objects: `config.json`, `generation_config.json`, `tokenizer.json`, `tokenizer_config.json`,
  `onnx/model_q4.onnx`.
- Missing key → JSON 404; the client distinguishes "model not published" from a network failure.

## Security changes

`DEFAULT_CSP` in `src/security.js`:

- `script-src` — add `'wasm-unsafe-eval'`. **Required**: ONNX Runtime compiles WebAssembly, and
  without it every load fails. Scoped to WASM compilation, not `eval`.
- add `worker-src 'self' blob:` for the engine worker.
- `connect-src` — unchanged (`'self' blob:`); weights are same-origin and tools make no requests.
- `Cross-Origin-Embedder-Policy` deliberately **not** set (threaded WASM is a non-goal).

Unchanged guarantees: model output and prompt text are never rendered via `innerHTML`; the server
stores nothing; no third-party script or connection is introduced.

## UI states and error handling

- Composer chip: `IDLE` / `LOADING 42%` / `READY` / `GENERATING` / `THINKING — <pass>`, with a
  real progress bar from the load callback.
- No WebGPU → `device: 'wasm'`, chip reads `CPU/WASM (SLOW)`, chat still works.
- Composer reads `ENGINE: <model>/<dtype> · <device> · <level> · E8 <hex>`; the E8 hex updates per
  turn. `cachedTokens` in `done.stats` is surfaced as `CACHED n` so the §Performance speedup is
  visible; the first turn shows `CACHED —` rather than `0`.
- Load failure (network, OOM, 404) → error line naming the stage, with retry; cheap when cached.
- Generation error or `STOP` → partial text retained, bubble marked `TRUNCATED`.
- WebGPU adapter failure at any point → fall back to `wasm` and say the engine changed.
- Tool loop exhausted → final answer generated anyway, with a visible note.
- `USE SERVER INSTEAD` toggle posts to `/chat/api/ask` and is the fallback when the model will not
  load; its 30 s throttle applies.
- `EAT & BURN` clears the thread as today, plus param and prompt overrides.

## Parameter panel

A `MODEL` tab in the existing tab strip, alongside `paste` and `keygen`.

| Control | Range | Default | Notes |
|---|---|---|---|
| Model | picker | `Qwen2.5-0.5B-Instruct (q4)` | 1.5B, Llama-3.2-1B, SmolLM2-360M, Phi-3-mini; each annotated with size and VRAM |
| Device | readout + override | auto, WebGPU-first | Shows `WEBGPU — <adapter>` or `CPU/WASM (SLOW)` |
| Thinking | `OFF`/`FAST`/`DEEP`/`PARANOID` | `FAST` | `DEEP` and `PARANOID` annotated with their generation count and cache impact |
| Tools | toggle | on | Off forces a plain answer, no tool loop |
| Temperature | 0–2, step 0.05 | 0.7 | |
| Top-k | 1–100, step 1 | 40 | |
| Top-p | 0.05–1, step 0.01 | 0.9 | |
| Repetition penalty | 1.0–2.0, step 0.01 | 1.1 | |
| Max new tokens | 16–2048, step 16 | 512 | |
| Seed | int or blank | blank | Fixed seed makes experiments reproducible |
| Context window | 512–8192 | 4096 | Oldest turns dropped; system and latest user turns always kept |
| System prompt | textarea | project default | `RESET TO PROJECT DEFAULT` |

`dtype` is derived from the model pick (`q4`; `q4f16` for larger models on `webgpu`), so a visitor
cannot request a quantization the published weights lack. Params and prompt override persist in
`sessionStorage`; every control clamps on read, so a hand-edited value cannot break generation.

## Testing

- **Unit (vitest, pure, network-free)** — `ai-params`: clamping at range edges, defaults,
  persistence round-trip with an injected storage stub, corrupt-value recovery. `ai-prompts`:
  system turn first, context clamp drops oldest but never the system or latest user turn.
  `ai-think`: level→pass mapping, pass ordering, consensus selection on a fixed candidate set.
  `ai-retrieve`: BM25 ranking on a fixed corpus, primer/corpus consistency both directions.
  `ai-tools`: schema validation rejects bad args, unknown tool returns an error result rather than
  throwing, 2 KB truncation, **and a source scan asserting no tool body contains `fetch(` or
  `XMLHttpRequest`**. Streaming reducer: delta assembly, fence-close detection, abort preserving
  partial text. `ai-e8`: signature is deterministic, stable across runs, matches the
  `computeE8PiMetrics` output for the same input when compared against the worker implementation,
  and differs for different prompts.
- **Cache (jsdom, mocked model)** — prefix unchanged → `cache: 'reuse'`; each of the seven
  invalidation conditions → `cache: 'reset'`; `invalidate` clears the cache; `unload` disposes it.
  A `dispose()`-without-`unload` leak is asserted against, since a leaked `DynamicCache` on WebGPU
  exhausts GPU memory.
- **Corpus** — `build_corpus.mjs` on a fixture containing planted secrets: asserts the output
  contains no planted value, that placeholders are present, and that a fixture that defeats
  redaction makes the script exit non-zero.
- **WAF** — scored gate 12: `system()` in prose scores 1 and passes while incrementing the
  monitor counter; `union … select` scores ≥3 and blocks with 403; non-AI routes still block on a
  single `post#13` match; all 26 rules still evaluate on the chat route.
- **Integration** — `/models/*` against a mocked R2 binding: status, content type, cache header,
  range request, 404 JSON. Header test: CSP contains `'wasm-unsafe-eval'` and `worker-src`.
- **Browser (playwright, opt-in slow tier)** — real load → tokens stream → tool call executes and
  renders a chip → `STOP` → edit saves. Runs the WASM path; gated behind an env var because it
  downloads the model.
- All 136 existing tests stay green.

## Costs and limits

- First load ~300–400 MB of weights plus ~20–30 MB of ORT WASM; cached after first use. The page
  states this before the first download.
- WASM is single-threaded: expect tens of seconds for a 512-token reply at `FAST` on the first
  turn. The UI labels this rather than hiding it.
- **KV caching makes turn 2+ dramatically cheaper** (§Performance) but only while the prefix is
  stable. `DEEP` and `PARANOID` reset it often, so the speedup is largest at `OFF`/`FAST`.
- The `DynamicCache` grows with conversation length. Past the context window the oldest turns are
  dropped and the cache is rebuilt; a `dispose()`-on-`unload` path is mandatory or WebGPU memory
  leaks across model reloads.
- DEEP is 4 generations, PARANOID 10. Both are labeled with their cost.
- Qwen2.5-0.5B is shallower than the server model; deeper questions regress until the visitor picks
  a larger one.
- `/chat` server inference cost drops to zero on the local path.
- Qwen2.5 is Apache-2.0; attribution appears in the parameter panel.

## Migration

Additive and reversible. The page swaps `fetch('/chat/api/ask')` for the engine; restoring the
fetch call rolls it back. The server route, throttle, and its tests are never removed.
`src/ai.js` is untouched. `src/waf.js` changes are confined to gate 12 scoring and the
`AI_PROMPT_ROUTES` rename.

## Sequencing

Infra precedes UI, because the panel cannot be verified without weights to load.

1. **Rotate PixelMan credentials** (blocking prerequisite, §Blocking).
2. `scripts/build_corpus.mjs` + corpus fixture tests — no browser, no R2.
3. `ai-retrieve` (BM25 + primer) with unit tests.
4. CSP relaxation — small, independent, revertible on its own.
5. `ai-params` + `ai-prompts` with unit tests — no browser needed.
6. `ai-think` + `ai-tools` with unit tests — pure, no browser needed.
7. R2 bucket + binding + `/models/*` route + weight upload. **Needs Cloudflare account access.**
8. Vendored runtime + `ai-worker`/`ai-engine` + load and progress states.
9. `DynamicCache` across turns, invalidation rules, `dispose()` on unload, `cachedTokens` in stats.
10. Streaming, `STOP`, edit-in-place, tool loop, thinking levels, parameter panel, `MODEL` tab,
    model picker.
11. `ai-e8.js` + composer signature readout.
12. Scored gate 12 on `/chat/api/` + WAF tests.
13. Browser verification on WASM, then WebGPU.

Steps 2–6 and 12 need no external access. Only step 7 does.

**Independently shippable slices.** This spec spans three separable pieces, and the sequencing
above is ordered so that the blocked step 7 does not hold the rest hostage:

- **Slice A — WAF (step 12).** Self-contained, fixes the original false-positive root cause
  properly, and needs nothing else. Shippable on its own.
- **Slice B — corpus + retrieval (steps 2–3).** Pure JS, no browser, no R2. Usable by the
  `corpus_search` tool and by any future retrieval consumer.
- **Slice C — offline engine (steps 4–11, 13).** The large slice, and the only one gated on
  Cloudflare account access at step 7.

### Implementation plans

One plan per slice, written 2026-09-25, each task-by-task with test-first steps:

| Plan | Path | Covers |
|---|---|---|
| A | `docs/superpowers/plans/2026-09-25-waf-scored-gate-12.md` | Scored gate 12, attack weights, removes the `/chat/api/` body exemption |
| B | `docs/superpowers/plans/2026-09-25-chat-corpus-retrieval.md` | Redacting generator, fail-loud verification, BM25, primer |
| C | `docs/superpowers/plans/2026-09-25-chat-offline-engine.md` | CSP, R2 weights, vendored runtime, params, E8, tools, thinking, KV cache, worker, UI |

Plan C deliberately specifies **single-threaded** WASM: threaded ORT needs `SharedArrayBuffer`,
which needs COOP `require-corp` + COEP `require-corp`, and COEP would break the site's existing
third-party subresources. Threaded WASM stays deferred.

## Deferred

- OPFS vs Cache API for weight storage.
- Final model picker list and per-model context limits.
- Remote MCP servers over Streamable HTTP — would break the offline property and needs an
  allowlist plus per-tool approval prompts.
- Threaded WASM via COOP/COEP.
- Regenerate-and-compare.

# HTP — In-Browser Alpine VM Terminal, LLM Shell Tool, and Thinking Debug Output

Date: 2026-09-25
Status: draft — §Full-screen TUI chat surface approved 2026-09-25; VM terminal sections still
awaiting review

Supersedes nothing. Extends `2026-09-25-chat-local-llm-design.md` (approved) with a third
subsystem: a real Linux machine running in the visitor's browser, wired into `/chat` as both an
embedded terminal and an opt-in tool the model can drive, plus a debug surface that exposes the
full thinking pipeline.

## Summary

Add a live Alpine Linux machine to the site using `v86` (x86 PC emulator, x86-to-WASM JIT), running
entirely client-side with no backend. It boots a real Alpine userland with GNU coreutils, binutils,
and networking tools, and is reachable from `/chat` two ways: as an interactive `TERMINAL` tab, and
as a `sh` tool the LLM may call when the user explicitly enables it for a turn.

Alongside it, a `THINK` panel exposes the entire reasoning pipeline: enriched prompt, retrieved
corpus chunks, per-pass drafts, critiques, tool calls and results, E8 signature, cache decisions,
and timings. The local Qwen2.5-0.5B engine lands in the same pass so the panel shows real thinking
rather than a stub.

## Blocking prerequisites

Carried forward, still unresolved:

- **Rotate the five PixelMan credentials.** Two WireGuard private keys, two WARP access tokens, and
  one router password remain in `/Users/piv` dotfiles history. `/Users/piv/PixelMan` is now a real
  repo with a redacted first commit (`f1e4253`), but redaction is not remediation. This blocks the
  corpus pipeline in `2026-09-25-chat-corpus-retrieval.md` and therefore blocks the retrieval half
  of the thinking panel.
- **Cloudflare account access** for the `MODELS` R2 bucket. This spec is written so it is *not*
  blocking on that (see §Model hosting), but production weight hosting waits on it.

## Context

`/chat` currently posts to `/chat/api/ask` and calls Workers AI. The approved sibling spec moves
inference into the browser. This spec adds the VM and the observability surface.

The site identity is load-bearing: static Cloudflare assets, no backend, nothing stored
server-side, "burn after read". A hosted VM would break all three, which is why the emulator is
in-browser.

The relevant prior art is `Len4m/browser-agent-v86-poc`, which does precisely this combination —
v86 Alpine plus a local Transformers.js LLM plus agent shell tools plus optional thinking
visualization — served as static files. It confirms the combination is viable, and its build
scripts are a usable starting point for the image pipeline.

## Goals

- A real Alpine Linux userland in the browser: GNU coreutils, binutils, and networking tools
  (`curl`, `wget`, `nc`, `dig`, `ip`, `ping`, `ssh`), plus `bash`, `git`, `python3`, `jq`, `file`.
- An interactive terminal usable by a human, on its own `/term` page and as a `TERMINAL` tab in
  `/chat`.
- An `sh` tool the LLM can call, gated per-turn by explicit user opt-in.
- Egress policy with two modes: private-range-blocking (default) and fully open.
- A `THINK` panel showing the complete reasoning trace for the local engine.
- Zero impact on initial page load. Nothing in this spec may be fetched before the user asks.

## Non-goals

- 64-bit guests. `v86` does not support 64-bit kernels; the toolchain is 32-bit x86. `objdump` and
  friends work; running 64-bit binaries does not.
- Running the VM and the model concurrently at full tilt. They are scheduled, never both hot.
- Threaded WASM. `SharedArrayBuffer` would force COOP/COEP and break existing third-party
  resources (Google Fonts, Cloudflare Insights). Non-goal, inherited from the sibling spec.
- Replacing Workers AI. The server route stays as an explicit opt-in fallback.
- A hosted or server-side VM of any kind.
- Making the LLM a reliable autonomous agent. See §Honest limitations.

## Decisions

| # | Decision | Rationale |
|---|----------|-----------|
| 1 | `v86` in-browser, lazy-loaded | Only mature option that is real Linux with no backend |
| 2 | Embedded terminal + per-turn opt-in autonomous `sh` | Keeps default chat safe; capability available |
| 3 | Egress: two modes, private-blocking default | Preserves real networking, removes LAN/metadata vectors |
| 4 | Local engine + panel in this pass | User decision; full trace rather than a stub |
| 5 | Weights: R2 primary, HuggingFace-CDN fallback | Engine buildable and testable before bucket exists |

### Rejected: Cloudflare Worker + Durable Object host

Running the emulator server-side (the `do86`/Stratum approach) moves CPU off the client, but
breaks the no-backend and no-server-side-storage identity, and the 128 MB Durable Object memory
limit forces demand-paging to SQLite. Substantially larger build. Rejected.

### Rejected: remote Alpine over WebSocket (`ttyd`/`gotty`)

Native speed, tiny client, 64-bit, unlimited packages. But it needs an always-on server, costs
money, and sends all terminal I/O to a third-party host. Rejected on identity and cost.

### Rejected: JavaScript mock shell

A fake shell would match the retro aesthetic at zero weight but has no coreutils, no binutils, and
no networking. It fails the actual requirement. Rejected.

### Rejected: egress allowlist-only

Only pre-approved hosts reachable. Safest, but it guts "networking protocols" and makes the
terminal feel broken for anything not pre-vetted. Rejected in favour of the two-mode policy.

## Asset budget and Cloudflare limits

Measured against `v86` upstream figures and the sibling spec's model choice.

| Component | Size | Loaded when |
|---|---|---|
| `v86.wasm` | ~2 MB | Terminal opened |
| `libv86.mjs` | ~330 KB | Terminal opened |
| `seabios.bin` + `vgabios.bin` | ~164 KB | Terminal opened |
| `alpine-fs.json` (index) | ~160 KB | Terminal opened |
| Alpine rootfs (chunks, `.zst`) | ~60–90 MB | Terminal opened, streamed |
| Network relay | ~75 KB | Networking enabled |
| Qwen2.5-0.5B ONNX q4 | ~300–400 MB | Local engine enabled |
| **New total** | **~365–495 MB** | all on-demand |

Hard Cloudflare limits that constrain this:

- **20,000 static asset files per Worker version** on Free (100,000 Paid, needs Wrangler ≥ 4.34.0).
  The project currently has 286 files. `v86` ships the rootfs as many small `.bin.zst` chunks, so
  **chunk count must be measured during vendoring**. If it does not fit, re-chunk the image into
  fewer, larger archives, each under the per-file ceiling.
- **25 MiB per individual file.** The largest existing asset is `public/music/Psychopath_Killer.mp3`
  at 21 MB, already close. New assets must be split below 25 MiB.

None of this affects initial page load: the terminal panel must not prefetch, and the engine must
not fetch weights until the user selects the local backend.

## Architecture

### Module map

| Path | Single responsibility |
|---|---|
| `scripts/vendor-vm.mjs` | Pin and vendor `v86` + build/vendored Alpine image, offline-capable |
| `scripts/verify-vm-assets.mjs` | Assert image digest, chunk count, per-file size ceilings |
| `public/chat/vm-terminal.js` | VM lifecycle, serial console, keyboard, pause/resume |
| `public/chat/vm-exec.js` | The `sh` tool contract: command in, stdout/stderr/exit out |
| `public/chat/vm-egress.js` | Egress mode state and address-range policy |
| `public/chat/ai-think.js` | Per-pass drafts, critique, self-consistency (from sibling spec) |
| `public/chat/ai-debug.js` | Renders the `THINK` panel from engine trace events |
| `public/chat/ai-engine.js` | ONNX Runtime Web backend, WebGPU-first (from sibling spec) |
| `public/term/index.html` | Standalone terminal page |
| `src/models.js` | `/models/*` R2 route with HuggingFace-CDN fallback |

`vm-terminal.js` owns the emulator. `vm-exec.js` owns command execution. They are separate so the
human-facing terminal and the LLM-facing tool cannot drift, and so `vm-exec` is unit-testable
against a fake VM.

### Serial console, not VGA

The guest boots with `console=ttyS0` and the UI attaches to `v86`'s `serial1` adapter
(`on_char` / `send_char`). Text streams as a clean character feed with working ANSI, which is what
a terminal needs.

Rendering VGA frames instead would mean OCR-free framebuffer scraping, no reliable cursor
positioning, and no clean stdout capture. Serial is also what makes `vm-exec` tractable: it is an
expect-style conversation, not pixel parsing.

### Command execution contract

`vm-exec.run(cmd, { timeoutMs })`:

1. Append a sentinel: `printf '\n%s%d\n' '<sentinel>' "$?"` so exit status is captured.
2. Write to the serial console.
3. Accumulate `on_char` output until the sentinel appears, or `timeoutMs` elapses.
4. Parse stdout, stderr, and exit code from the sentinel.
5. On timeout, return what was captured plus `timedOut: true`. Never hang the chat turn.

Sentinels are randomised per call and validated on return, so guest output cannot forge a
completion marker.

## v86 and the Alpine guest

- **`v86` version pinned by SHA** in `scripts/vendor-vm.mjs`, vendored into `public/vm/`, matching
  the existing `scripts/vendor-ai-osint.mjs` pattern: fetch once at generation time, commit the
  artifacts, never fetch at runtime.
- **Guest: Alpine Linux, 32-bit x86.** Built via the upstream `tools/docker/alpine` path or the
  `browser-agent-v86-poc` build scripts, which already solve this for a static site.
- **Packages included:** `coreutils`, `binutils`, `binutils-dev`, `curl`, `wget`, `netcat-openbsd`,
  `bind-tools`, `iproute2`, `iputils`, `openssh-client`, `git`, `python3`, `bash`, `jq`, `file`,
  `less`, `vim`, `tmux`, `procps`, `strace`.
- **Filesystem:** upstream flat + `alpine-fs.json` index, so the rootfs streams on demand.
- **9p host↔guest channel** available for file exchange (pasting files in, retrieving results out).
- **State save/restore** (~80–100 MB) is *not* shipped initially; it is deferred to keep the asset
  budget down.

## Egress policy

Two modes, selectable in the terminal panel, persisted per session:

**`restricted` (default).** Outbound TCP/UDP/DNS to the public internet is permitted. Refused:

- `10.0.0.0/8`
- `172.16.0.0/12`
- `192.168.0.0/16`
- `169.254.0.0/16` (includes `169.254.169.254` cloud metadata)
- `127.0.0.0/8` and `::1`
- `0.0.0.0/8`, multicast, and unspecified addresses

**`open`.** No filtering; the guest reaches anything the visitor's machine can reach, exactly as a
native Alpine box would.

Enforcement happens in `vm-egress.js` at the `sh` tool boundary, since packet-level enforcement
would require a filtering relay rather than the stock `v86` relay. The limitation is stated in the
UI: a determined user can bypass a tool-boundary check by driving the terminal directly, and in
`open` mode there is no filtering at all. This is defence-in-depth against a prompt-injected model,
not a sandbox boundary.

## Chat integration

### Human path

A `TERMINAL` tab in the existing `/chat` tools panel, next to `PASTE & STYLE` and `KEYGEN`, plus
a standalone `/term` page. Both drive the same `vm-terminal.js` instance factory. Boot is explicit —
clicking the tab loads the runtime; opening `/chat` does not.

### LLM path

The model emits a tool call:

```
<tool>{"name":"sh","args":{"cmd":"uname -a; nproc; cat /etc/alpine-release"}}</tool>
```

`ai-tools.js` parses it and calls `vm-exec.run()`. The result is fed back as a `<tool_result>`
block for the next pass.

**Opt-in gate.** A per-turn toggle (`LET IT RUN`, default off). When off, `sh` calls are not
dispatched; the model is told the tool is unavailable rather than being allowed to fail silently.
The toggle state is part of the engine trace and is displayed in the `THINK` panel, so a transcript
always records whether execution was permitted.

The model may not enable the toggle for itself.

## Full-screen TUI chat surface

`/chat` becomes a full-screen, keyboard-driven terminal UI — an alt-screen surface with panes,
paned like a multiplexer, rather than a scrolling page of cards. Approved 2026-09-25; this section
was added after the initial spec review.

### Rendering approach

A custom CSS-grid pane layer in vanilla ESM. The site is zero-build, and `public/chat/*` is already
plain ESM loaded directly, so a bundler or framework would be a far larger change than the feature
itself.

Rejected: **xterm.js** for the chat surface — it is an ANSI emulator for the guest's serial stream,
not a chat UI; rendering markdown through it would lose the structured cards and has no accessible
DOM. It remains a candidate for the VM pane's raw stream. **A Bubble Tea-style TUI framework** —
pulls in a runtime, fights the no-build constraint, and its text-grid widget model is the opposite
of the structured cards this chat already renders.

### Modules

| Path | Single responsibility |
|---|---|
| `public/chat/tui/panes.js` | CSS-grid pane manager, focus ring, resize |
| `public/chat/tui/keymap.js` | One `keydown` dispatcher, chord parsing, IME/paste passthrough |
| `public/chat/tui/commands.js` | Slash-command registry, each command a pure `run(state, args)` |
| `public/chat/tui/statusline.js` | Engine, level, device, VM state, tokens/s |
| `public/chat/tui/mirror.js` | Off-screen accessible transcript (see below) |

### Commands

`/help /clear /level /model /engine /think /term /exec /copy /burn /about`

Every command writes through the single preference store already used by the specced parameter
panel and level selector, so `/level DEEP` and the GUI control are one code path rather than two.
Each registry entry declares arity and completions, which makes `/help` and tab-completion
data-driven instead of hand-maintained.

### Keymap

`Ctrl+`` toggles the TUI, `Ctrl+1`–`Ctrl+4` focus panes, `Tab` cycles, `↑`/`↓` walks history,
`Ctrl+L` clears, `Esc` closes the overlay. Paste and IME are routed through a single off-screen
input so mobile and CJK input work rather than being swallowed by the key dispatcher.

### The VM as a pane

The terminal becomes a pane in the grid, fed by the v86 serial stream; `/term` boots it. This is
where "route endpoints to real commands" lands: the model emits a tool call, the `/exec` gate
checks the per-turn opt-in, and `vm-exec` runs it against the pane. The opt-in gate from
§Chat integration is unchanged and is not bypassable from inside the TUI — a keystroke cannot grant
the model shell access.

### Accessible mirror

The TUI renders on every device, with no small-screen fallback branch. To keep that from becoming
an accessibility regression, `mirror.js` maintains an off-screen `role="log" aria-live="polite"`
linear transcript of the same conversation.

The mirror is written from the **same event stream** as the visual panes, never from a second code
path. A test asserts the two stay in sync; two renderers fed independently is precisely how an
a11y mirror silently rots, and a stale mirror is worse than none.

### Honest limitations

- A keyboard-first surface is a real cost for pointer-only and screen-reader users; the mirror
  mitigates rather than eliminates this.
- Mobile gets a cramped viewport with a software keyboard fighting the pane grid for space. The
  mirror keeps the conversation readable, but this is the weakest platform for this design.
- Alt-screen takeover drops the shared nav and footer. An escape hatch out of the TUI is required,
  or visitors can get stranded.

## Model hosting

Loader targets `/models/qwen2.5-0.5b-instruct-q4/…` served by `src/models.js` from the `MODELS` R2
binding. When the R2 object is absent, the loader falls back to the same path on the HuggingFace CDN.

This is deliberate: it makes the engine buildable, testable, and demoable **before** the R2 bucket
exists, and makes production a configuration change rather than a code change. The cost of the
fallback is that `connect-src` must name `huggingface.co` and `cdn-lfs.huggingface.co`, and that the
fallback path contacts a third party. The sibling spec already weighs this and prefers R2; the
fallback is a build-enabling measure, not the intended production configuration, and the UI states
which source is in use.

## Thinking and debug output

The `THINK` panel renders a trace of events emitted by the engine. Contents:

- **Backend** — WebGPU or WASM, model revision, weights source (`r2` or `huggingface`), whether the
  server fallback was used
- **Prompt** — the enriched prompt actually submitted, including primer and retrieved chunks
- **Retrieval** — BM25 scores and the source files chosen, plus what was dropped
- **Passes** — for `DEEP`/`PARANOID`, each pass's draft, the critique of it, and the revision
- **Self-consistency** — for `PARANOID`, the three candidate answers and which won
- **Tools** — every tool call, its arguments, its result, and whether execution was permitted
- **E8** — signature of the prompt and of the response
- **Cache** — hit/miss, decode counts, tokens per second
- **Timings** — per-stage wall clock

Each level shows what is available at that level; the panel does not imply passes that did not run.
`THINK` is collapsed by default and persisted. The panel is display-only and renders from a
structured event list, so it cannot alter generation.

## CPU contention and scheduling

A WASM x86 emulator and 0.5B-model inference are both CPU-bound. The mitigation is that they are
never both hot:

- The VM lives in a dedicated Worker; inference runs on the main thread.
- `emulator.pause()` is called before inference starts, and `resume()` when a `sh` call is
  dispatched. A `sh` call pauses inference for its duration.
- Neither boots on page load. Each is opt-in.
- The panel shows current scheduler state (`vm: running|paused`, `infer: idle|busy`) so the
  behaviour is observable rather than mysterious.

This is a real constraint, not a detail. A multi-pass `PARANOID` turn with several `sh` calls will
feel slow, and that is the honest cost of running both systems in one tab.

## Security changes

`src/security.js` CSP additions:

- `script-src` — add `'wasm-unsafe-eval'`. Required by both `v86` (runtime WASM compilation) and
  ONNX Runtime Web. This was already required by the sibling spec and is still not live.
- `worker-src` — add `blob:` if the VM Worker is constructed from a blob URL. Prefer a same-origin
  worker file to avoid widening the directive at all.
- `connect-src` — add `huggingface.co` and `cdn-lfs.huggingface.co`, because the fallback path
  ships enabled. If the bucket later exists and the fallback is disabled, these are removed.
- `frame-ancestors`, `object-src` unchanged.

Deliberately **not** set: `Cross-Origin-Embedder-Policy` / `Cross-Origin-Opener-Policy`. Threaded
WASM stays a non-goal.

## Honest limitations

- **The 0.5B model is weak at autonomous multi-step shell work.** Opt-in `sh` will frequently
  produce wrong, non-convergent, or looping command sequences. The terminal is genuinely capable;
  the agent driving it is mediocre. The panel makes the failure visible rather than hiding it.
- **32-bit only.** A 32-bit toolchain; no 64-bit binaries.
- **Emulated performance.** Expect native-substring timings, not native speed.
- **Egress filtering is tool-boundary only.** Bypassable by a user driving the terminal directly.
- **Prompt injection is the dominant risk.** The corpus is security-research text, and the WAF is
  telemetry-only on `/chat/api/` by decision, so an injection payload in the corpus scores like a
  benign question. This is why `sh` is opt-in and why restricted mode is the default. The residual
  risk is a user enabling `sh` and the model being steered into probing the public internet from
  the visitor's IP.
- **Weight is large.** ~365–495 MB of new on-demand assets.

## Error handling

| Condition | Behaviour |
|---|---|
| VM asset missing or digest mismatch | Terminal panel shows a build-verification error; nothing else breaks |
| Chunk-count over Cloudflare limit | `verify-vm-assets.mjs` fails the build; re-chunk required |
| Boot timeout | Terminal shows boot diagnostics, offers retry |
| `sh` while VM paused/not booted | Tool returns a typed `vm_unavailable`; model is told, turn continues |
| `sh` timeout | Partial output returned with `timedOut: true`; turn continues |
| WebGPU unavailable | Fall back to WASM, and say so in the panel |
| Weights unreachable (R2 and HF) | Fall back to the server route, visibly |
| Model output malformed tool call | Existing `ai-tools` parser error path; no VM dispatch |

Every failure mode degrades to a still-working chat. Nothing in the VM or engine path may take the
site down.

## Testing

- **Unit** — `vm-egress` range checks against a table of addresses including boundary cases
  (`9.255.255.255`, `10.0.0.0`, `11.0.0.0`, `172.15.255.255`, `172.16.0.0`, `192.168.0.1`,
  `169.254.169.254`, `127.0.0.1`); `vm-exec` sentinel parsing, forged-sentinel rejection, timeout
  handling, against a fake serial transport.
- **Unit** — `verify-vm-assets.mjs` against fixture images: rejects wrong digest, over-limit chunk
  count, over-limit file size.
- **Integration** — boot the guest headlessly under `v86`'s Node API, assert `uname -a`,
  `coreutils` present (`md5sum`, `tsort`, `split`), `binutils` present (`as`, `ld`, `objdump`),
  and a real outbound `curl` in restricted mode succeeding against a public host while
  `curl` to `169.254.169.254` and `192.168.0.1` is refused.
- **Integration** — end-to-end `sh` tool dispatch against the booted guest, asserting stdout, exit
  code, and timeout behaviour.
- **Regression** — `tests/asset-integrity.test.ts` extended to assert no terminal asset is referenced
  or prefetched by `/chat` before the tab is opened.
- **Manual** — boot on Safari and Chrome, confirm `WASM 0x100` and a working `sh` prompt; confirm
  CPU contention behaves as §CPU contention describes.

## Costs and limits

- New assets ~365–495 MB, on-demand, immutable-cached.
- File count and per-file size must be verified by `verify-vm-assets.mjs` before any deploy.
- The VM runs in a **browser** Web Worker, so Cloudflare's 128 MB Worker memory ceiling does not
  apply. The binding constraint is the visitor's device: the guest's RAM lives inside the
  emulator's WASM heap, so a 512 MB guest costs roughly 512 MB of real device memory.
  - Guest RAM is therefore configurable: **256 MB default**, 512 MB opt-in, and refused outright
    when `navigator.deviceMemory` reports ≤ 2 GB or `navigator.hardwareConcurrency` ≤ 2.
  - The guest must also be verified to boot within 256 MB before 512 MB is offered; a guest that
    needs the larger allocation is a configuration bug, not a device problem.
- First boot on a cold cache is a large multi-file fetch; the terminal panel must show progress
  rather than appearing hung.

## Sequencing

Three units of work, in order:

1. **`2026-09-25-vm-terminal.md`** (new) — vendoring, image build, asset verification, CSP, serial
   console, human terminal on `/term` and as a `/chat` tab, egress policy, unit + boot integration
   tests.
2. **`2026-09-25-chat-offline-engine.md`** (existing, **revise in place**) — the local engine work.
   This plan is already written; it is amended rather than duplicated, so there is a single source
   of truth for engine sequencing. Only **Tasks 1–4** are pulled forward here:
   - Task 1 (CSP for WASM and blob workers) — shared with the VM requirement.
   - Task 2 (R2 model weight route) — amended to add the HuggingFace-CDN fallback.
   - Task 3 (vendor Transformers.js) — unblocked, no R2 dependency.
   - Task 4 (generation parameters per thinking level) — needed for the `THINK` panel's per-level
     display.
   Tasks 5–9 (E8, tool loop, thinking strategies, cache policy, inference worker) keep their
   existing order, except that Task 6 must gain the `sh` tool from plan 3.
3. **`2026-09-25-chat-sh-tool.md`** (new) — `sh` tool wiring, per-turn opt-in gate, scheduler and
   pause/resume, `THINK` panel rendering the complete trace.
4. **`2026-09-25-chat-tui.md`** (new) — pane layer, keymap, command registry, status line,
   accessible mirror. Depends on the existing `public/chat/chat.js` render path but not on the VM,
   so it can proceed in parallel with plan 1.

Plan 1 is independent and can proceed now. Plan 2's pulled-forward subset is unblocked by the
loader fallback. Plan 3 depends on 1 and 2. The existing `2026-09-25-chat-corpus-retrieval.md`
remains blocked on credential rotation, so the retrieval section of the `THINK` panel renders empty
until that clears.

## Deferred

- VM state save/restore across reloads (~80–100 MB).
- 64-bit guests (not supported by `v86`).
- Threaded WASM (COOP/COEP).
- Multi-VM or shared clipboard.
- Replacing the `THINK` panel with a richer trace viewer (e.g. a flame chart of pass timings).

# HTP OSINT v2 — "GLOBE" (spinning-globe ops dashboard + DIRECTORY/iptables rail + INTEL feed)

- **Date:** 2026-09-24
- **Status:** Approved (design) — pre-implementation
- **Scope owner:** htp747ebk ("still-firefly-7b67ebk" Worker)
- **Themes:** WebGL 3D globe (globe.gl), iptables-style directory navigation, curated+live OSINT data layers, vendored 7WaySecurity/ai_osint collections, Taranis-spirit news INTEL feed.

## 1. Context

The site at `htp.sh` is a static-export Cloudflare Worker (ASSETS + a few same-origin `/osint/api/*` routes in `src/osint.js`). The `/osint` page currently does 2D visual GEOINT on Leaflet (GEO/MAP/SAT modes) with EXIF parsing, Workers-AI visual geolocation, and Nominatim reverse/search proxies.

This spec adds a 3D "spinning globe" ops surface to `/osint`, an iptables/terminal-style layer DIRECTORY, curated OSINT data layers, the vendored ai_osint rule collections, and a Taranis-spirit live INTEL feed layer.

## 2. Goals / non-goals

Goals:

- A browser-side 3D globe (globe.gl / Three.js, vendored locally, lazy-loaded) as a fourth map mode in `/osint`.
- Curated, static, versioned data layers for planes / trains / CCTV / IP addresses / INTEL stories, published as JSON under `/osint/data/`.
- One reliably-live layer: the INTEL feed (server-side RSS → Workers AI summarization + geolocation) plus an ip-api-backed IP lookup proxy. All external calls server-side, throttled, same-origin to the client.
- A "DIRECTORY" left rail (shown only in GLOBE mode) styled like a filesystem tree whose folders open as iptables chains (`-N` / `-A` rule lines), each rule line toggling a globe sighting / layer, with counters and copy-to-clipboard.
- Vendored `7WaySecurity/ai_osint` markdown collections served at `/osint/rules/**` (with license + attribution), browsable from the rail.
- A "Self-host Taranis AI" card pointing at the official docker-compose deploy guide; no server infra here.

Non-goals:

- No literal embedding of Taranis, Shodan, or taranis infrastructure.
- No live global train/CCTV feeds (curated only; labeled).
- No real "geolocation accuracy" claims; all curated IP data considered synthetic demo data and labeled accordingly (site-wide convention, never "corrected" to real allocations).
- No new external client-side origins (client stays same-origin; CSP unchanged except what's needed for vendors, which are vendored same-origin).

## 3. Architecture

```
public/osint/
  index.html            # 4th mode button GLOBE + rail + globe mount (hidden until first activation)
  osint.css             # existing + globe/rail styles
  osint.js              # client controller; adds GLOBE mode wiring
  globe.js              # globe.gl init, layer renderers, DIRECTORY rail state, iptables rows (new)
  globe.css             # rail + chain + globe chrome (new)
  vendor/globe/         # three.min.js, globe.gl.min.js, OrbitControls.js, textures/ (vendored earth imagery, same-origin)
  data/                 # planes.json, trains.json, cctv.json, ips.json, intel.json + directory.json (rail index)
  rules/                # vendored ai_osint collections (marks text/*) + LICENSE + NOTICE
src/
  osint.js              # + /osint/api/iplookup, /osint/api/intel/fetch (throttled proxies)
scripts/
  vendor-ai-osint.mjs   # pins + vendors the ai_osint snapshot into public/osint/rules/
  build-osint-data.mjs  # regenerates public/osint/data/*.json
tests/
  worker.integration.test.ts   # extended (network-free routes)
```

Constraints that MUST be preserved (existing invariants):

- Static export; zero server-side rendering/data fetching from Next-style frameworks — this is plain ASSETS + worker routes.
- Same-origin client networking only. All third-party calls happen in the worker.
- Port-probe guardrails on `POST /api/probe` (if applicable) and synthetic-IP convention stay untouched.
- HTML/CSS/JS minified in place by `scripts/build-money.mjs`; the osint page is currently a single minified line — new files (`globe.js`, `globe.css`) must be added to the build pipeline's minify list or intentionally left readable plus minified on build.
- e2e depends on `state`, `map`, `pin()`, `removeKind()`, `addGapLine()` etc. existing client globals — don't rename them; the globe work must not break the existing GEOINT flow.

## 4. Globe (GLOBE mode)

- Trigger: a 4th map-mode button `GLOBE` beside GEO/MAP/SAT in `/osint`.
- On first activation, lazily inject `<script src="/osint/vendor/globe/three.min.js">`, `globe.gl.min.js`, `OrbitControls.js`, then `globe.js` data wiring. 2D users never download the 3D bundle.
- Rendering (globe.gl): dark/black earth texture (a vendored same-origin equirectangular map under `vendor/globe/textures/`, so no external image origin is needed), atmosphere glow, auto-rotate until first user drag, wheel/pinch zoom, pointer hover tooltips, click → detail panel.
  - Planes: `arcsData` sample routes + live-positioned `pointsData` with small trail animation; altitude/speed in tooltip.
  - Trains: `pointsData` with heading-aligned markers (small triangle/vector), speed in tooltip.
  - CCTV: pulsing points; status indicator (online/offline).
  - IPs: `pointsData` sized/colored by ASN/country, clusterable; tooltip = city + IP + ASN.
  - INTEL: points colored by severity; click opens story (title, source, link, time), "Open in OSM" and "Send to 2D map" actions.
- Layer toggling from the DIRECTORY rail adds/removes the corresponding data series; counts update instantly.
- "Send to 2D map": jumps the Leaflet viewport back (GEO mode) with the chosen point pinned — reuses `pin()`/`fitPins()`.
- Auto-rotate toggle, reset-view control. Day/night textures out of scope (defer).

## 5. Data layers (curated)

All files: strict JSON, array of objects, a stable top-level `{meta:{source,generated_at,curated:true,license,attribution}, items:[...]}` shape. Generated by `scripts/build-osint-data.mjs` (deterministic, seeded for reproducibility; timestamps adjusted on each run).

- `planes.json` — ~300 records: icao24, callsign, lat, lon, altitude_ft, speed_kt, heading, origin, dest, operator. Plus ~8 `routes` (origin→dest) for arcs.
- `trains.json` — ~150 records: id, line, operator, lat, lon, heading, speed_kmh, status (running/stopped/delayed).
- `cctv.json` — ~200 records: id, name, country, city, lat, lon, fps, status. Labeled public-registry sample.
- `ips.json` — ~1200 records (synthetic, labeled): ip, city, region, country, asn, org, lat, lon. Synthetic convention preserved.
- `intel.json` — ~40 stories: id, title, source, url, category, severity 1-5, lat, lon, published_at, summary. Curated; refreshable via live feed.
- `directory.json` — the DIRECTORY rail index (tree, per-chain labels/counts, rules/ thumbnails) generated by `build-osint-data.mjs` (§7).

Every page/UI surface that consumes these must display the "curated sample" caveat from their `meta` where relevant (tooltips / footer of the rail).

## 6. Live layer + proxies

Worker routes in `src/osint.js`:

- `GET /osint/api/iplookup?ip=<addr>` — proxies ip-api.com (or configured override), throttled with the existing per-IP ledger pattern (`REVERSE_THROTTLE_MS` style); returns `{…ip meta…}`; validation-only in tests (no network). Errors → 502 with `ai:false`-style graceful JSON.
- `POST /osint/api/intel/fetch` — one worker-throttled feed refresh: fetches a small configured list of RSS feeds server-side, asks Workers AI (qwen default via `env.AI`) for a JSON array `[{title, summary, lat, lon, category, severity, url}]`, returns normalized stories clients append to the INTEL layer. Throttled (e.g. 1 req / 30 s / IP), max feeds & timeout guarded, graceful `ai:false` fallback if AI unavailable.
- Optional stretch (deferred): `GET /osint/api/planes/live` proxying OpenSky anonymous API with short client cache.

## 7. DIRECTORY rail (iptables-style)

- Shown only in GLOBE mode; left panel; collapse/expand.
- Filesystem tree:
  ```
  /
  ├── planes/   …      (chain HTP_PLANES)
  ├── trains/   …
  ├── cctv/     …
  ├── ips/      …
  ├── intel/    …
  ├── tools/    …      (cards: ip lookup, search, "self-host Taranis")
  └── rules/    …      (ai_osint: dorks/google, dorks/github, dorks/shodan, dorks/censys, threat-intel, tools, detection-rules, endpoints, api-keys, vector-db, mcp)
  ```
- Opening a folder renders an iptables-style list:
  ```
  -N HTP_PLANES
  -A HTP_PLANES -j ACCEPT        # callsign · pos · alt · Cnt=1337
  -A HTP_PLANES -j DROP          # (hidden sighting, toggled off)
  ```
  Rule rows map one-to-one to globe sightings; clicking toggles ENABLE/DISABLE that item; per-row copied via clipboard button; chain header shows count toggled-on/total.
- The `rules/` subtree lists the vendored ai_osint files (reading the file shows its markdown in a viewer pane; plus a "View on GitHub" link and license note).
- Directory metadata — the rail's tree (labels, counts, per-chain summaries, thumbnails for rules/) — is built by `build-osint-data.mjs` into a single static `directory.json` (one source of truth for the rail; no runtime tree-derivation).

## 8. ai_osint vendoring

- `scripts/vendor-ai-osint.mjs` downloads the pinned repo snapshot (git archive or codeload tarball of `7WaySecurity/ai_osint` at a pinned SHA) and copies the relevant `.md`/data files into `public/osint/rules/**` with paths preserved.
- LICENSE (MIT for code + CC BY-SA 4.0 for docs) + a NOTICE/attribution block must ship next to the vendored content; the rail "rules/" folder shows the license notice.
- Vendor once (pinned); re-vendoring is a script run, not part of `npm run build`. The page never fetches GitHub at runtime.

## 9. Taranis card

- In the `tools/` folder: a card "Self-host Taranis AI" — what it is (one paragraph), feature list, and link to the official deploy guide (https://taranis.ai/docs/getting-started/01_deployment/). No runtime integration.

## 10. Worker/security details

- All new client→worker requests same-origin (`/osint/api/…`); globe textures and vendor scripts are vendored same-origin — so the existing CSP needs no new `connect-src`/`img-src` entries.
- Throttles: reuse the reverseLedger pattern extended to (route, ip) keys. Caps: IP lookup ≤ 1 req/1.5s/IP; intel/fetch ≤ 1/30s/IP; external timeouts ~8s; response JSON always via `applyResponseSecurity` + no-store (data endpoints) where appropriate.
- Postal errors: JSON shape `{ok:false, error, reason}`; tests assert validation/limiting without network.

## 11. Testing

- Extend `tests/worker.integration.test.ts` (network-free):
  - `/osint/rules/**` static files return 200 (e.g. vi a vendored sample file) and unknown rules path → 404.
  - `/osint/data/*.json` all parse and match meta shape (load from public dir in the test).
  - `GET /osint/api/iplookup` — missing/invalid ip → 400; valid param but simulated timeout path returns graceful 502 (no network call in test — validate request shape only).
  - `POST /osint/api/intel/fetch` — wrong method → 405; throttled duplicate within window → 429; no AI configured → `{ai:false}` graceful.
  - Existing GEOINT tests keep passing (no regressions).
- Browser smoke (agent-browser, dev worker on :8787):
  - GLOBE button exists; clicking it loads vendor scripts and initializes a globe (canvas present, auto-rotate toggles).
  - DIRECTORY rail renders tree; selecting `planes/` renders chain rows; toggling a row hides/shows that layer count.
  - INTEL layer renders points; a live `intel/fetch` (guarded, real network once) drops points.
  - "Send to 2D map" from a globe point switches to GEO mode and pins.
- Regression: `npm test` full pass; `node --check` on new worker/client scripts; build minifies new assets without breaking them (spot-check after `npm run build`).

## 12. Build / deployment

- `npm run build` (existing) — verify `scripts/build-money.mjs` minify lists now include `globe.js`, `globe.css` (and keep `osint/*.html` as-is behavior). Incremental: add new files to the minify lists.
- Data + rules are static assets; deployed with the Worker via existing ASSETS.
- Deploy: standard `npx wrangler deploy` after verification, with the same post-deploy live checks as before (routes 200, browser smoke on `https://htp.sh/osint`).

## 13. Open items / deferred

- Day/night textures, terrain, 3D buildings — defer.
- Planes live refresh (OpenSky) — stretch goal after core lands.
- Any heavier live feeds (train/CCTV) — out of scope by decision (curated only).
- Exact pinned SHA for the ai_osint snapshot and Three/globe.gl pinned versions — resolved and recorded inside `vendor-ai-osint.mjs` / vendoring comments during implementation (this is an artifact-records detail, not a design fork).
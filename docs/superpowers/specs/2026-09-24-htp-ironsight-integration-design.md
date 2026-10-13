# IRONSIGHT Integration into htp.sh /osint — Design

- **Date:** 2026-09-24
- **Status:** Design (pending user review)
- **Source tool:** IRONSIGHT fork of NoblerWorks-HQ/IRONSIGHT (MIT, Copyright 2026 Nobler Works) — cloned for study at `/var/folders/nc/7tkqb1t13nz8z5mflvg04_wh0000gn/T/opencode/IRONSIGHT`
- **Target:** htp.sh Cloudflare Workers app — Cloudflare Worker backend (`src/`) + static bucket (`public/`), Vanilla JS frontend, Leaflet maps, CSP `connect-src 'self'`, zero API keys.

## 1. Goal

Port **all IRONSIGHT functions** into the existing `/osint` page as a new **IRONSIGHT theater mode** (sibling to the existing GEOINT map and GLOBE 3D modes), exposing both conflict theaters (IRAN/ISRAEL, RUSSIA/UKRAINE) with a live theater map and a dashboard of OSINT panels. Improve resilience over the fork: server-side caching/single-flight, bounded subrequests (free-tier Workers ≈ 50/request), network-free tests, and graceful degradation throughout.

**Non-goals:** run the Next.js app; add client-outbound origins (CSP unchanged); real-time WebSockets; API keys; attribution-free reuse.

## 2. Feature catalog → port mapping

All React panels port to vanilla JS under `/osint/api/ironsight/*` endpoints (server) + an in-page dashboard (client).

| Function | Server endpoint | Upstream source | Notes |
|---|---|---|---|
| News feed | `/osint/api/ironsight/news?conflict=` | ~16/25 feeds (RSS+Atom), relevance filter, Hebrew auto-translate | cap feeds, cap translations |
| Conflict events | `/osint/api/ironsight/conflicts?conflict=` | Google News RSS query | typed events |
| Strikes | `/osint/api/ironsight/strikes?conflict=` | Google News RSS | category/severity/country |
| Regional alerts | `/osint/api/ironsight/regional?conflict=` | Per-country Google News RSS (3-at-a-time) | CRITICAL/ALERT/MONITORING/CLEAR |
| Telegram OSINT | `/osint/api/ironsight/telegram?conflict=` | `t.me/s/<channel>` timeline scrape (see §6 improvement) + embed fallback | cap channels/poll, rotate pool |
| Air-raid alerts | `/osint/api/ironsight/alerts?conflict=` | **Real keyless endpoints attempted** (Pikud HaOref / alerts.com.ua variant); mock fallback | flaky by nature — graceful only |
| Military flights | `/osint/api/ironsight/flights?conflict=` | adsb.lol `/v2/mil` + regional | callsign/hex/type classification |
| Drones/missiles | `/osint/api/ironsight/drones?conflict=` | neptun.in.ua/api/data (ukraine theater) | Cyrillic translate, trails |
| Naval | `/osint/api/ironsight/ships?conflict=` | static curated config | no live AIS |
| Satellite thermal | `/osint/api/ironsight/fires?conflict=` | NASA FIRMS Global 24h CSV | bbox filter, heavy → cache 10 min |
| Markets | `/osint/api/ironsight/markets` | Yahoo Finance chart API (11 symbols) | |
| Oil | `/osint/api/ironsight/oil` | Yahoo Finance futures | |
| Crypto | `/osint/api/ironsight/crypto` | CoinGecko simple/price | |
| Polymarket | `/osint/api/ironsight/polymarket?conflict=` | gamma-api.polymarket.com | keyword filter per theater |
| Theater map + widgets | (client) | Leaflet; ThreatClock/MetricsBar/timezones | config-driven |

## 3. Architecture

### 3.1 Server (`src/`)
- **`src/osint/ironsight.js`** — the worker route handler `handleIronsight(req, env, ctx)` + helper registry. Dispatched from `src/osint.js` at `/osint/api/ironsight/*` (subroute in the existing osint handler chain). 404 for unknown subroutes.
- **`src/osint/conflicts.js`** — **server** conflict config (per theater): `strikeQueries`, `conflictQueries`, `conflictLocations`, `countryQueries`, `polymarketKeywords/Exclude`, `firesBBox`, `flightsCenter/BBox`, `newsFeeds` (trimmed), `telegramChannels`, `shipRegions`, `alertProvider`, `droneProvider`. `conflict` param validated via registry; invalid → default theater (falls back to `iran-israel`) — same contract as the fork's `getConflict`.
- **`src/osint/engines.js`** — pure, unit-testable functions (no fetch): `parseRSS(text)` (regex DOM-less item/entry extraction → `{title,link,pubDate,category}`), `classifyStrike`, `classifyConflict`, `scoreSeverity`, `alertLevel`, `classifyFlight` (+ callsign/hex tables), `threatMeta` (Neptun), `fireIntensity`, `parseTmeTimeline(html)`, `parseOref/json`, `readFirmsCsv(text, bbox)`, Hebrew/Cyrillic detection, `isNoise`.
- **`src/osint/cache.js`** — shared in-memory TTL cache + single-flight: `memo(key, ttl, loader)` returns a promise shared by concurrent callers; used by every route. TTIs: news 60s, conflicts 120s, strikes 120s, regional 120s, telegram 60s, alerts 30s, flights 15s, drones 15s, fires 600s, markets 300s, oil 300s, crypto 300s, polymarket 300s, ships 300s.
- **Rate-limit guardrails** (per AGENTS.md philosophy): minimum poll spacing isn't needed client-side (server cache absorbs), but each route enforces an absolute per-global throttle ledger already present (`src/ai.js:throttleBy`, `THROTTLE_LEDGER_CAP=512`) with generous keys (`ironsight:<route>`, 30 s) so a hammered client can't drive upstream load.
- **`x-htp-ironsight-test: <route>` header** — routes short-circuit fetch and return a deterministic fixture (exercises the JSON response/classification shaping path) so integration tests stay offline.

### 3.2 Client (`public/osint/`)
- **`ironsight.js`** (module) — mode lifecycle: `enterIronsight()` builds the dashboard shell (theater toggle + map + panel grid), `leaveIronsight()` tears down timers/layers. Fetches each panel endpoint independently every 30 s (news/telegram/flights/drones/alerts 30 s; regional 60 s; strikes/conflicts 60 s; markets/oil/crypto/polymarket/fires 5 min via server cache), renders severity colors, updates map layers (cities, launch range rings, alerts arcs, strikes, flights, drones+trails, ships, fires), ThreatClock metrics.
- **`ironsight.css`** — halfdark styling consistent with `/osint`.
- **`data/conflicts.js`** — **client** config (cities/coords, launchSites, strike geocode table, alertCities, missileOrigins, flightColors, navyColors, timezones, sourceColors, navyOrder, maritimeRegions, regionBoxes, countryColors, alert branding, `hasDroneTracker`) for both theaters — mirrors the fork's `ClientConfig`.
- **`data/cities-he.json`** — 1,266 Hebrew locality translations (from fork `src/data/city-data.json`), used by AlertsPanel client translation. **Carry verbatim (MIT).**
- **Mode wiring** — new IRONSIGHT button in `/osint` directory mode list; osint.js lazy-imports `ironsight.js` on enter (same pattern as GLOBE). Theater choice in `localStorage.htp.ironsight.conflict`, default `iran-israel`.

### 3.3 Attribution
- Vendor `LICENSE` (MIT, Nobler Works) at `public/osint/vendor/ironsight/NOTICE.txt` + credit line in the mode footer: "IRONSIGHT (MIT © Nobler Works) — fork by amir000pq". Do not remove either.

## 4. Upstream endpoints held server-side (CSP-safe)
`feeds.*/rss`, `news.google.com/rss/search`, `t.me/s/*`, `translate.googleapis.com/translate_a/single` (cap ≤5/item-group), `api.adsb.lol`, `neptun.in.ua`, `firms.modaps.eosdis.nasa.gov`, `query1.finance.yahoo.com`, `api.coingecko.com`, `gamma-api.polymarket.com`, plus keyless alert endpoints (§5). All fetched with `fetchWithTimeout` equivalents (AbortController + timeout, existing `src/ai.js`/worker helpers), UA header spoofing as upstream does, `redirect:'follow'`, and HTTP-ok guards.

## 5. Air-raid alerts — real endpoints attempted, honest fallback
Deviation requested by user (upstream stub only served mocks):
- **ISRAEL theater (`alertProvider: 'tzevaadom'`)**: attempt `https://www.oref.org.il/WarningMessages/alert/alerts.json` with `X-Requested-With: XMLHttpRequest` + browser UA + `ts` param; parse alert JSON → messages (`city`, `category`, `threat`); translate city via `cities-he.json`; `status: ACTIVE|CLEAR`. Known-block quoted: non-IL egress may 403 — treat any non-200/empty as CLEAR, no crash.
- **UKRAINE theater (`alertProvider: 'alertsua'`)**: attempt a keyless public UAAlerts endpoint (endpoint pinned during Phase 1 with `curl` verification; candidates: `alerts.com.ua` API surface, community mirrors). If none is keyless/reachable, fall back to mock.
- Any provider failure → deterministic mock payload (mirrors fork fallback data) with `source`,`channel` and no error crash. Panel labels it as derived/filtered; status chip shows source.

## 6. Telegram improvement (bounded subrequests)
Fork scrapes `t.me/<ch>/<id>?embed` per post with binary-search discovery (can exceed free-tier 50 subreqs/request in one poll). Port does: per poll, rotate a capped channel pool (**≤12 of the available channels per invocation**, round-robin); per channel, fetch **`https://t.me/s/<ch>` once** and regex the timeline (`tgme_widget_message_wrap` data-post) for the newest ≤6 posts — 1 subrequest/channel, no binary search; keep an in-memory last-ID map so idle channels skip. Translate only non-Latin posts, ≤3 per channel. Total ≤ ~15 subrequests/view.

## 7. Error handling
Every route returns `status:200` JSON with `error`/empty collections on upstream failure (fork parity, keeps client panels alive). Server `try/catch` guards each fetch in `Promise.allSettled` batches. Client treats empty/error payloads as "NOMINAL" gray states. No 5xx except truly malformed requests (400) or unknown subroute (404).

## 8. Simulation-free tests (network-off)
- **Unit (`tests/ironsight.unit.test.ts`)**: `engines.js` — parseRSS on fixture RSS+Atom strings; strike/conflict/severity/alertLevel classification tables; flight classifier (callsign prefixes, hex ranges); Neptun `threatMeta`; FIRMS CSV bbox+intensity on fixture rows; `parseTmeTimeline` on fixture HTML; Hebrew/Cyrillic detection. Config integrity: both theaters referenced by registry, all referenced ships have coords in their theater bbox, regexes compile, newsFeeds ≤16 polled per invocation, telegram pool ≥1.
- **Integration (`tests/worker.integration.test.ts`, additions)**: `/osint/api/ironsight/news` with `x-htp-ironsight-test` returns deterministic fixture 200 + `no-store`/cache headers; unknown subroute → 404; `?conflict=bogus` falls back to default theater shape; served-assets: `/osint/ironsight.js`, `/osint/ironsight.css`, `/osint/data/conflicts.js`, `/osint/data/cities-he.json`, `/osint/vendor/ironsight/NOTICE.txt` all 200.
- **Build**: `scripts/build-money.mjs` htmlFiles gains `public/osint/index.html` already covered; `public/osint/ironsight.js|css` and data files are minified/kept (bucket-assets unchanged); run suite before, after build, plus `npm run build`, `npm run dry-run`.

## 9. Phases & milestones
1. **P1 — engine + server**: `src/osint/engines.js`, `cache.js`, `conflicts.js`, `ironsight.js` (all routes), dispatch in `src/osint.js`, test-header fixtures, unit + integration tests green. Milestone: `npm test` full suite green (existing 42 + new).
2. **P2 — client assets + mode**: `conflicts.js`, `cities-he.json`, `ironsight.js`, `ironsight.css`, mode wiring in osint.js/index.html, attribution vendor files. Milestone: browser smoke on `wrangler dev` — both theaters render, panels populate (allow live-but-graceful), 0 console errors.
3. **P3 — integration + deploy**: build minify pass, served-assets tests, live alerts endpoint verification via curl, `wrangler deploy`, live smoke on https://htp.sh. Milestone: deployed version + green live smokes.

## 10. Accepted risks / decisions
- Free tier: subrequests per invocation are capped route-by-route (≤ ~16 news, ≤15 telegram, ≤9 regional, ≤11 markets, 1 fires with 10-min cache) so no single panel poll exceeds ~45.
- Google News/t.me/oref.com.ua flakiness absorbed by caches + graceful empties.
- City-data/hebrew dictionary carried verbatim (MIT) — data, not code judgment.
- No changes to `wrangler.jsonc`, CSP, or existing osint surfaces (GEOINT/GLOBE/INTEL untouched).
- Dev-session policy: do not `git add`/`commit` unless the user asks.
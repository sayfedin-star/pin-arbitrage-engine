# Pin Arbitrage Engine (PAE) — Architectural & Security Invariants (SSOT)

> **Purpose:** Single canonical engineering rulebook reflecting verified runtime, schema, security, and testing reality across `pin-arbitrage-engine` (**Post-Wave 6 Clean-Slate Final Architecture**).

---

## 1. Acyclic 0-SCC Layered Module DAG (`scripts/check-module-dag.mjs`)

Every runtime module across `src/`, `scripts/`, and `workers/` MUST conform to a strict **0-SCC acyclic Directed Acyclic Graph (`0` circular dependencies, `0` dead exports in `src/`, `0` broken static imports)** verified automatically by `node scripts/check-module-dag.mjs` (part of `npm run check`):

| Layer | Canonical Modules | Responsibility |
| :--- | :--- | :--- |
| **Layer 0 — Pure Leaves** | `src/domain/normalizers.mjs`, `src/lib/math.mjs`, `src/utils.mjs` | Zero-dependency pure functions: HTML entity decoding, creation method normalization, creator handle/dead-account rules, pin qualification rules, velocity/hydration/conviction math SSOT, `Semaphore`, `escapeSqlWildcards`, `sanitizeForJsonb`. |
| **Layer 1 — Runtime Infra** | `src/db/client.mjs`, `src/lib/{secret-crypto,net-guard,ttl-cache,cache-registry,sql-guards}.mjs`, `src/ui/{shell-asset,client-assets}.mjs`, `src/http/{compression,security-and-response}.mjs` | PostgreSQL 16 client (`postgres@3.4.9`, non-replayable write tx bridge, `runInTx`, `runInSavepoint`), strict `enc:v1:` AES-256-GCM crypto, pinned-IP SSRF guard, `TtlSingleflightCache`, cache/queue invalidation registries, pure-JS extracted client asset registry, fail-closed auth & secret redaction. |
| **Layer 2–3 — Core Domain & Data Access** | `src/domain/pin-intelligence.mjs`, `src/core/pinterest/{client,pin-metrics,pin-formatter,pin-html-extractor,pin-fetchers,pins,creators,urls,index}.mjs`, `src/modules/workspaces/{context,tracking}.mjs`, `src/modules/pins/repository.mjs`, `src/modules/keywords/{folders-crossover-helpers,campaign-enrollment}.mjs` | 48-field pin parsing, Pinterest fetchers & circuit breakers, workspace CRUD/settings/encrypted-cookie context, campaign tracked pins & watchlist tracking, single-writer `ingestPinsBatch` pin repository, and campaign folder enrollment helpers. |
| **Layer 4 — Domain Services** | `src/modules/{keywords,newborn,creators,domains,pulse,pins,related-pins,search}/*` | Business logic across SERP/keywords, Newborn Discovery (Two-Zone `NewbornCookieRouter`, surfaces, scoring, promotions, cluster builder), Creator Hub, Domain Intelligence rollup & enrichment, Global 24h Pulse (`< 900 KiB` payload budget), universal pin dossier/snapshots, and multi-entity autocomplete. |
| **Layer 5 — HTTP Routes & SSR UI** | `src/routes/*`, `src/plugins/api-routes.mjs`, `src/ui/**-client-app.mjs`, `src/ui/**/index.mjs`, `public/pae-shell.js` | Native Fastify v5 sub-routers, `/api/competitors/*` -> `/api/creators/*` `onRequest` rewrite, pure-JS extracted UI client studio apps (zero `<script>` HTML wrappers), SSR Alpine.js views (`private, no-cache, no-store, must-revalidate`, `Vary: Cookie`), and `/pae-shell.js` (weak SHA-256 `ETag`: `W/"<sha256>"`). |
| **Layer 6 — Entrypoints** | `src/server.mjs`, `scripts/*.mjs`, `workers/wake-shield/src/index.mjs` | Fastify origin entrypoint (`AsyncTaskQueue`, `drainRegisteredQueues`), 20-worker CLI fleets (`scripts/lib/fleet-runner.mjs`), migrations & verifiers, and Cloudflare Zero-Trust Wake-Shield edge worker. |

> **Retired Barrels & Legacy Patterns (Permanently Deleted):** `src/modules/workspaces/service.mjs`, `src/modules/pulse/pulse-cache.mjs`, `src/modules/newborn/service.mjs`, `src/modules/newborn/surfaces.mjs`, `ECOMMERCE_AND_SOCIAL_DOMAINS`, pre-Migration-028 `42703`/`42P01` schema catch fallbacks, and `<script>` HTML wrappers inside `*-client-app.mjs` files MUST NEVER be reintroduced.

---

## 2. Two-Zone Pinterest 2026 Cookie Architecture

Pinterest's 2026 web API enforces conflicting cookie behavior across endpoints. PAE enforces strict **Two-Zone routing** (`src/modules/newborn/cookie-router.mjs` & `src/core/pinterest/*`):

1. **`ZONE_AUTH_SESSION` (`auth_session`):**
   - Applies to discovery surfaces that require or benefit from `_auth=1` session cookies to unlock clean numeric Snowflake IDs and related graphs: `RelatedModulesResource/get`, `BaseSearchResource/get` (`scope: "pins"`), `BoardFeedResource/get`, `BoardContentRecommendationResource/get`, `BestPinsFeedAltResource/get`, `SearchTabResource/get`, and `UserHomefeedResource/get`.
   - Uses ONLY the active workspace's server-side decrypted cookie from `workspace_settings.pinterest_cookie_enc`.
   - `HTTP 412` (Login required) and `HTTP 401` (Session expired) NEVER trip the IP-ban `PinterestCircuitBreaker`; instead, the router gracefully degrades to guest surfaces.
2. **`ZONE_ZERO_COOKIE` (`zero_cookie` — Strict `_auth=0`):**
   - Applies to pin metrics, hydration, and public metadata endpoints where sending `_auth=1` blinds `save_count` or strips `pin_join`: `PinResource/get`, SSR `/pin/{id}/` HTML, `widgets.pinterest.com/v3/pidgets/*`, `UserResource/get`, `BaseSearchResource/get` (`scope: "boards"`), `InterestResource/get`, and `trends.pinterest.com/*`.
   - MUST strip all caller cookies/CSRF headers (`stripAllCookiesFromHeaders`) and execute strictly with `_auth=0`.
3. **Zero Client-Supplied Cookies (`400 CLIENT_COOKIE_FORBIDDEN`):**
   - HTTP routes reject any client-supplied `body.cookie` payload with `400 CLIENT_COOKIE_FORBIDDEN`; session cookies are write-only via `/api/workspaces/cookie` and resolved exclusively server-side.

---

## 3. Strict `enc:v1:` AES-256-GCM Cookie Vault & Multi-Workspace Isolation

1. **Strict Authenticated Encryption (`src/lib/secret-crypto.mjs` & `029_enforce_encrypted_cookies.sql`):**
   - All stored workspace Pinterest cookies MUST be encrypted with AES-256-GCM (`enc:v1:<ivB64url>:<tagB64url>:<ciphertextB64url>`) bound to mandatory AAD `workspace:${workspaceId}:pinterest_cookie`.
   - Active 32-byte key comes from `COOKIE_ENCRYPTION_KEY` (64-char hex or 32-byte base64); `COOKIE_ENCRYPTION_KEY_PREV` supports zero-downtime key rotation via `scripts/encrypt-workspace-cookies.mjs`.
   - **Zero plaintext fallbacks:**
     - Writing a cookie without `COOKIE_ENCRYPTION_KEY` fails closed with HTTP `503` (`COOKIE_ENCRYPTION_KEY_MISSING`).
     - Reading any non-`enc:v1:` non-empty stored value fails closed with HTTP `500` (`UNENCRYPTED_SECRET_REJECTED`) and surfaces `{ misconfigured: true, error_code: 'UNENCRYPTED_SECRET_REJECTED' }` on `GET /api/workspaces/cookie` without leaking secrets.
     - Database `CHECK` constraint `chk_ws_settings_cookie_enc_v1` (Migration `029`) rejects any non-`enc:v1:` non-empty value at the PostgreSQL layer.
   - CRLF / control character injection in secrets is rejected (`400 INVALID_SECRET_CHARS`).
2. **Multi-Workspace Tenant Isolation (`Migrations 001..029`):**
   - Every workspace (`workspaces.id`) has isolated settings (`workspace_settings`), campaign folders (`keyword_folders`), composite `(folder_id, workspace_id)` foreign keys, tracked pins (`campaign_tracked_pins`), pin-graph seeds (`campaign_pin_graph_seeds`), standalone watchlist (`workspace_watchlist`), and Newborn discovery staging (`newborn_candidates`, `newborn_runs`, `newborn_keyword_clusters`).
   - **Workspace 2+ Credential Isolation:** Workspaces `id >= 2` NEVER inherit Workspace 1's cookie or `process.env.PINTEREST_COOKIE` fallback (`disableGlobalCookieFallback: true`).
   - **`newborn_daily_anchors` Permanently Retired:** Dropped in `scripts/migrations/028b_drop_newborn_daily_anchors.sql`. Promoted Newborn candidates enroll strictly into `campaign_tracked_pins` (folder-bound) or `workspace_watchlist` (standalone). Zero runtime references to `newborn_daily_anchors` are permitted (enforced by `scripts/check-module-dag.mjs`).
   - **Workspace Deletion Guards:** `deleteWorkspace` forbids deleting the default workspace (`id = 1` / `is_default = TRUE`) and forbids deleting the last remaining workspace.

---

## 4. PostgreSQL 16 Schema, Migration & Query Invariants (`001..029`)

1. **4-Table Pin SSOT + Multi-Workspace & Domain/Pulse Tables:**
   - `universal_master_pins` (`pin_id` PK), `pins_daily_metrics` (`(pin_id, recorded_date)` PK), `keyword_serp_positions` (`(keyword_id, pin_id)` PK), `competitor_board_pins` (`(competitor_id, board_id, pin_id)` PK).
   - Supporting SSOT tables: `workspaces`, `workspace_settings`, `tracked_keywords`, `keyword_folders`, `keyword_folder_items`, `campaign_tracked_pins`, `campaign_pin_graph_seeds`, `workspace_watchlist`, `competitor_profiles`, `competitor_boards`, `competitor_history_snapshots`, `domain_intelligence_rollup`, `candidate_graph_nodes`, `newborn_candidates`, `newborn_runs`, `newborn_keyword_clusters`, `app_settings`, and `mv_pulse_24h_summary`.
2. **HOT Update & Index Hygiene (`fillfactor = 80`):**
   - Preserve `fillfactor = 80` on the 4 Pin SSOT tables and `domain_intelligence_rollup`. Never add secondary indexes on volatile daily counters (`last_scraped_at`, `updated_at`, `save_count`, `daily_save_velocity`).
3. **20-Worker Deterministic Partitioning:**
   - Parallel crawler fleets slice pins in PostgreSQL using `ABS(hashtext(pin_id::text)::bigint) % $workerTotal = $workerIndex` (`shardModSql` in `src/lib/sql-guards.mjs`).
4. **Multi-Row Upsert Safety (`SQLSTATE 21000` & `40P01`):**
   - Deduplicate every batch payload in-memory with `Map` keyed by conflict target prior to `JSON.stringify()`, and enforce deterministic ascending sort (`ORDER BY pin_id ASC`, `(keyword_id, pin_id)`, or `competitor_id ASC`) on `jsonb_to_recordset` upserts.
5. **Migration Hygiene (`scripts/migrate.mjs`):**
   - All new migrations MUST use LF-only line endings (no CRLF), MUST NOT contain manual `BEGIN`/`COMMIT` wrappers in transactional migrations, and MUST NOT mix `CONCURRENTLY` with multi-statement transactional DDL.
   - Zero pre-Migration-028 `42703`/`42P01` runtime SQL catch fallbacks; `getAppliedMigrations` fails closed on SQL errors.
6. **Non-Idempotent Write Transaction Safety (`src/db/client.mjs`):**
   - `attachTransactionBridge` tracks `enteredCallback` inside `sql.begin`: pre-callback connection errors (`53300`) may retry, but once statements begin executing, `withDbRetry` NEVER replays a mutating transaction on mid-`COMMIT` socket resets.
   - Escape all dynamic `LIKE`/`ILIKE` inputs with `escapeSqlWildcards()` + `ESCAPE '\\'`.

---

## 5. Unified Pin Ingestion, Math SSOT & Explicit Domain Visibility Policy

1. **Single Pin Ingestion Gateway (`src/modules/pins/repository.mjs:ingestPinsBatch`):**
   - All ingestion across keywords, creators, Newborn promotions, and internal ingest flows through `ingestPinsBatch`, enforcing strict numeric Snowflake Pin IDs (`/^\d{10,30}$/` — rejecting obfuscated `e1_*` tokens), symmetric positive updates on `save_count`/`repin_count` (`COALESCE(EXCLUDED.*, 0) > 0`, preserving existing positive counts over `NULL`/`0` unhydrated stubs), monotonic `GREATEST` updates on `comment_count`/`share_count`/`reaction_count`, and deterministic batching.
2. **Independent Counters, Unhydrated `NULL` Saves & Velocity Math (`src/lib/math.mjs`):**
   - `save_count` and `repin_count` are independent metrics; NEVER copy `repin_count` or `LikeAction` into `save_count`.
   - When `has_explicit_saves === false`, preserve `save_count = NULL` and `daily_save_velocity = NULL` (`is_hydrated = FALSE`).
   - `calculateDailyVelocity` strictly requires an options object (`{ currentSaves, baselineSaves, currentDate, baselineDate }`); positional arguments throw `TypeError`.
   - Suppress first-hydration spikes via `evaluateCanonicalHydrationRules` (`daily_save_velocity = 0`), preserve Pinterest's `10,000,001` (`10M+`) ceiling via `normalizeCeilingMetric`/`sanitizeCeilingDelta`/`sanitizeStoredCeilingDelta`, and keep Global 24h Pulse payloads bounded `< 900 KiB` (`enforcePulsePayloadByteBudget`) with exact full-population KPI totals.
3. **Explicit `/domains` & `domain_intelligence_rollup` Visibility Policy (Non-Negotiable Product Rule):**
   - Keep **100% of external websites visible** across `/domains`, `domain_intelligence_rollup`, and domain dossiers — explicitly including `youtube.com`, `facebook.com`, `instagram.com`, `tiktok.com`, `amazon.com`, `etsy.com`, `amzn.to`, `bit.ly`, and all other external websites/shortlinks/platforms.
   - Exclude **ONLY Pinterest's own internal domains** (`pinterest.*`, `pinimg.com`, `pin.it`) via `isPinterestInternalDomain` and `PINTEREST_INTERNAL_DOMAIN_SQL_REGEX` (`src/modules/domains/domain-constants.mjs`).
   - NEVER filter out external social, video, affiliate, or marketplace domains.

---

## 6. Edge Security, Pure-JS Frontend Assets & Pure-Behavioral Verification

1. **Cloudflare Wake-Shield (`workers/wake-shield/src/index.mjs`) & Origin Auth (`src/http/security-and-response.mjs`):**
   - Issue expiring `<expUnixSec>.<hmacSha256Hex>` cookies (`HttpOnly; SameSite=Strict; Secure; Path=/`), rate-limit auth attempts (`429`), enforce same-origin CSRF checks before `x-api-key` injection, and never leak `machineId`.
   - Fail closed (`503`) in production when `API_SECRET_KEY` is missing; reject `?api_key=` / `?key=` query tokens (`401`); require auth on mutating and side-effecting GET routes (`?refresh=true`, `?auto_create=true`, outbound proxy GETs).
   - Keep creator snapshot deletion (`DELETE /api/creators/snapshot`) isolated from pin metric snapshot deletion (`DELETE /api/pins/:pin_id/snapshots/:target`).
2. **Pure-JS Extracted Client Bundles (`src/ui/client-assets.mjs`, `src/ui/**-client-app.mjs`, `public/pae-shell.js`):**
   - Every `*-client-app.mjs` file exports pure JavaScript source with **zero `<script>`/`</script>` HTML wrappers** (guarded at registration time in `src/ui/client-assets.mjs` and verified in `scripts/check-syntax-and-templates.mjs`), served at `/assets/js/<name>.js?v=<hash>` with `Cache-Control: public, max-age=31536000, immutable` and weak SHA-256 `ETag` (`W/"<sha256>"`) matching `/pae-shell.js`.
   - Preserve Light-Mode Bento defaults (`pa_theme`, `.dark` toggled on `document.documentElement` only), `Geist` + `JetBrains Mono` (`tabular-nums`), official Pinterest labels (`Impressions`, `Total audience`, `Creator Hub`, `10M+`), `window.apiFetch` / `window.safeApiFetch`, `window.PAE` helpers, and single-root elements inside every `<template x-if>`.
3. **Mandatory Verification Gates & Absolute Ban on Source-Regex Lock Tests:**
   - `npm run check` runs:
     1. `node scripts/check-syntax-and-templates.mjs` (Acorn syntax, pure-JS client assets, inline scripts, SSR DOM balance, single-root `<template x-if>`)
     2. `node scripts/check-module-dag.mjs` (`0` SCCs, `0` dead exports in `src/`, `0` non-literal dynamic `import(...)`, `0` `readFileSync`/`readFile` source-regex checks in `tests/`, `0` public-IPv4 URL/host dials in `tests/`, `0` runtime `newborn_daily_anchors` refs)
     3. `npx eslint src/ scripts/ workers/ public/ tests/ --max-warnings=0`
   - `DATABASE_URL="" npm test` runs the 10 consolidated pure-behavioral suites (`tests/01-*.test.mjs` .. `tests/10-*.test.mjs`) 100% offline with **ZERO** `fs.readFileSync` source-regex assertions and **ZERO** external network/DB dependencies.
   - `npm run test:pg16` (`tests/pg16/real-db-integration.mjs`) runs against ephemeral PostgreSQL 16 in CI (`PAE_REQUIRE_PG16=1`) verifying full `001..029` migration execution, `chk_ws_settings_cookie_enc_v1`, composite tenant FKs, and transactional cookie backfill.

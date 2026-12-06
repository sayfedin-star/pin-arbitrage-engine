# Pin Arbitrage Engine (PAE) — Architectural & Security Invariants (SSOT)

> **Purpose:** Single canonical engineering rulebook enforcing the **V6 Clean-Slate Target Architecture** (Dedicated Linux VPS + Single 36-Table PostgreSQL 16 Clean-Slate Baseline + Symmetric Multi-Workspace Tenant Isolation + Native Fastify v5 + Page-1 Dual-SERP + Server-Authenticated Newborn Re-Hunt + High-Speed Pidgets Hydration) across `pin-arbitrage-engine`.

---

## 1. Deployment Topology, Deprecations & Native Fastify v5 HTTP Standard

1. **Dedicated Linux VPS & Local PostgreSQL 16 Topology:**
   - The Fastify v5 origin server runs as a non-root `systemd` service bound strictly to loopback (`HOST=127.0.0.1`, `PORT=3000`).
   - PostgreSQL 16 runs locally on the VPS loopback (`127.0.0.1:5432`) with dedicated storage and `max_connections` tuned for the Fastify pool plus dynamic multi-worker fleet bursts.
   - Cloudflare is used **strictly for DNS, L7 edge protection/caching, and Tunnel routing** (`cloudflared`) — never for application authentication state, session issuance, or origin power management.
2. **Explicit Deprecation & Scheduled Removal of Legacy Edge/VM Glue:**
   - Cloudflare `Wake-Shield` and temporary `InstaBox` VM/activity-lease glue are **deprecated and scheduled for permanent removal**.
   - Zero new dependencies, preservation mandates, or behavioral locks on `Wake-Shield` or `InstaBox` are permitted in `src/**`.
3. **Native Fastify v5 Dual Auth Gate (`src/http/auth-gate.mjs`):**
   - **Browser Sessions:** Authenticated via PIN login issuing a signed `pae_session` cookie (`HttpOnly; Secure; SameSite=Strict; Path=/`) paired with strict same-origin CSRF enforcement and per-IP auth rate limiting (`429`).
   - **CI, Fleets & Machine Clients:** Authenticated via constant-time comparison against `x-api-key` or `Authorization: Bearer <token>`. Query-string credentials (`?api_key=`, `?key=`) are unconditionally rejected (`401`). Production startup/requests fail closed (`503`) if `API_SECRET_KEY` is absent.
   - **Trusted Proxy Boundaries:** Client IP extraction and rate-limit keying strictly honor explicit `TRUSTED_PROXY_CIDRS` configuration (never blindly trusting spoofable `X-Forwarded-For` headers from untrusted peers).
   - Auth is mandatory on all mutating routes and side-effecting `GET` routes (`?refresh=true`, `?auto_create=true`, outbound proxy endpoints).
4. **Native Fastify v5 Routing, JSON 404 Contract & Serialization Standard:**
   - All HTTP APIs mount as native Fastify v5 radix-tree route plugins (`src/routes/*`, `src/plugins/api-routes.mjs`) with explicit `fast-json-stringify` response schemas as the canonical serialization standard.
   - Unknown `/api/*` paths MUST ALWAYS return JSON `404` (`{ success: false, error: 'NOT_FOUND', message: '...' }`) — never fall through into SSR page catch-alls (`/:username`) returning `text/plain`.
   - Canonical API namespaces are `/api/workspaces/*`, `/api/creators/*`, `/api/keywords/*`, `/api/newborn/*`, `/api/domains/*`, `/api/pins/*`, `/api/pulse/*`, and `/api/search/*`.
   - Creator snapshot deletion (`DELETE /api/creators/snapshot`) remains strictly isolated from pin daily metric snapshot deletion (`DELETE /api/pins/:pin_id/snapshots/:target`).

---

## 2. Strict 0-SCC `< 500 LOC` Acyclic Layered Module DAG

Every runtime module across `src/` and `scripts/` MUST conform to a strict **0-SCC acyclic Directed Acyclic Graph (`0` circular dependencies, `0` dead exports in `src/` & `scripts/`, `0` broken static imports, `0` non-literal dynamic `import(...)`)** enforced automatically by `node scripts/check-module-dag.mjs` (part of `npm run check`), with a **`< 500 LOC` (target `< 485 LOC`) module size standard** and strictly `["fastify", "postgres", "undici"]` runtime dependencies:

| Layer | Canonical Modules & Packages | Responsibility |
| :--- | :--- | :--- |
| **L0 — Pure Leaves** | `src/domain/{normalizers,wire-sanitizer,ad-classifier,pin-intelligence-domain}.mjs`, `src/lib/{math,circuit-breaker}.mjs` | Zero-dependency pure functions & host-isolated breaker state: HTML entity decoding, canonical `extractImageSignature` + linkless/provenance/domain normalization, unified `isCommercialOrAdPin` classifier, key-aware XSS-safe wire sanitization preserving Pinterest `/ideas/...` taxonomy URLs, smart velocity/hydration/ceiling math SSOT, 4 isolated host circuit breakers (`www`, `pidgets`, `trends`, `api`) with strict `maxCooldownMs` clamping. |
| **L1 — Runtime Infra** | `src/utils.mjs`, `src/db/client.mjs`, `src/lib/{secret-crypto,net-guard,ttl-cache,cache-registry,sql-guards}.mjs`, `src/http/{auth-gate,compression,circuit-breaker-guard,security-and-response,github-workflow}.mjs`, `src/ui/shell-asset.mjs` | Shared cookie/concurrency/SQL-escape utilities (`Semaphore`, `escapeSqlWildcards`, `sanitizeForJsonb`), PostgreSQL 16 client (`postgres@3.4.9`, `jsonbParam`, non-replayable write tx bridge, `runInTx`, `runInSavepoint`), strict `enc:v1:` AES-256-GCM crypto, pinned-IP SSRF guard, workspace-scoped `TtlSingleflightCache`, index-friendly modulo-20 `shardModSql`, host-parameterized HTTP circuit-breaker guards, Native Fastify Dual Auth Gate (`pae_session` + `x-api-key`/`Bearer` + `TRUSTED_PROXY_CIDRS`), shell asset loader, secret redaction. |
| **L2 — Pinterest Core & Resilience** | `src/core/pinterest/*`, `src/domain/pin-intelligence.mjs` | 48-field pin parsing, `image_signature` URL fallback extraction, promoted/ad detection, HTML extractors, **4 isolated per-host circuit breakers** imported from L0, AIMD adaptive concurrency control, per-origin `undici.Pool` transport, 50-pin `Pidgets` batch client, and Pinterest Signals/Trends clients. |
| **L3 — Tenant Context, Ownership SSOT, Repos & Cookie Router** | `src/modules/workspaces/{context,ownership-sql,cookie-vault,entity-lifecycle,settings-helpers,settings-store,tracking}.mjs`, `src/modules/pins/repository.mjs`, `src/modules/keywords/{ad-filter,settings,keyword-registration,displaced-and-tombstones}.mjs`, `src/modules/newborn/cookie-router.mjs` | Symmetric multi-workspace CRUD/settings/5-state encrypted-cookie context (zero WS1 special cases), SSOT creator ownership SQL (`ownership-sql.mjs`), single-writer `ingestPinsBatch` repository, unified ad classifier + promoted record extractor, keyword/seed/expansion data access, and Two-Zone `cookie-router`. |
| **L4 (L4a / L4b / L4c) — Domain Services** | `L4a`: Pins dossier/snapshots, Creator Hub ingest/analytics (`(0, 0)` and `(1, 1)` dead creator exclusion preserving pins), Domains shared facts + workspace rollup; `L4b`: Keywords Page-1 `25`-slot Dual-SERP (`Auth` + `Guest` + `Displaced` + `Promoted` + `Unresolved` promotion) + Newborn intake/re-hunt orchestration (`Every 10d` server-authenticated PAT dispatch, `100%` daily velocity on non-dismissed pins), `keyword_expansions` (`hop_depth <= 2`), `trends_cache`, manual-only `Related Pins` & hybrid SERP Camera Lens; `L4c`: Global 24h Pulse (`< 900 KiB`), multi-entity search/autocomplete, folder crossover intelligence | Composable domain services strictly calling downward into `L0..L3` and lower `L4` sub-layers with zero lateral cycles. |
| **L5 (L5a..f) — Pure-JS UI Mixins, Asset Registry, SSR Views & Route Plugins** | `src/ui/**-client-app.mjs` & UI mixins, `src/ui/client-assets.mjs`, `src/ui/**/index.mjs`, `public/pae-shell.js`, `src/routes/*`, `src/plugins/api-routes.mjs` | Pure-JS extracted client studio bundles & mixins (zero `<script>` HTML wrappers, immutable `/assets/js/<name>.js?v=<hash>` + weak SHA-256 `ETag` via `client-assets.mjs`), SSR Alpine.js views (`private, no-cache, no-store, must-revalidate`, `Vary: Cookie`, Light-Mode Bento defaults, `Geist` + `JetBrains Mono`, single-root `<template x-if>`), and native Fastify v5 route plugins with `fast-json-stringify` response schemas. |
| **L6 (L6a / L6b) — CLI Fleets & Entrypoints** | `L6a`: `scripts/lib/fleet-runner.mjs`, `scripts/*-fleet.mjs`, `scripts/*-crawler.mjs`, `scripts/domain-enrich.mjs`, `scripts/cluster-intelligence.mjs`; `L6b`: `src/server.mjs`, `scripts/migrate.mjs`, `scripts/patch-postgres.mjs`, `scripts/check-*.mjs` | Dynamic modulo-20 CLI fleet runners with graceful `sql.end()` teardown, Fastify origin server entrypoint (`AsyncTaskQueue`, `drainRegisteredQueues`), single-baseline migration runner, `postgres` runtime patcher, and static/AST verifiers. |

> **Permanently Retired Constructs:** `ECOMMERCE_AND_SOCIAL_DOMAINS`, `isBakery` / niche-hardcoded filters, `newborn_rule_profiles`, `workspace_settings.rule_profiles`, `profile_id` on Newborn runs/pins, `tracked_keywords.{avg_daily_velocity,target_pin_count,refresh_interval_hours,crawl_pages_limit,inspection_mode,last_crawled_at,top_pin_*,is_active,tags,popular_pins,crawl_lease_*}`, `competitor_profiles.{tracking_mode,custom_label,source_folder_id,is_active,tags}`, all `Workspace 1` special-case fallbacks (`env.PINTEREST_COOKIE` / `runtimeCookie` fallback, `preserveUngroupedWs1Keyword`, `preserveUnownedWs1CreatorIfNeeded`, `allowDefaultUnowned`, `wid > 1` orphan-reap exemptions), `'ORGANIC_PIN'` upload provenance, legacy multi-file incremental migrations, materialized views, pre-clean-slate `42703`/`42P01` schema-catch fallbacks, `<script>` HTML wrappers inside `*-client-app.mjs`, and retired columns/tables (`first_saved_at`, `last_resaved_at`, `ad_provider`, `last_harvest_metadata`, `pae_decode_html_entities`, `newborn_daily_anchors`, `newborn_candidate_snapshots`) MUST NEVER be reintroduced.

---

## 3. Single Clean-Slate 36-Table PostgreSQL 16 Baseline, `jsonbParam` & Symmetric Tenant Isolation

1. **Single Clean-Slate Baseline (`scripts/migrations/001_clean_schema.sql`):**
   - The entire database schema is defined in one canonical, 100% idempotent clean-slate baseline: `scripts/migrations/001_clean_schema.sql` (**36 canonical tables**, `0` materialized views, `4` functions, `3` triggers).
   - **Strict Migration Hygiene (`scripts/migrate.mjs`):**
     - **LF-only (`\n`)** line endings (zero `\r` / `0x0d` bytes, zero UTF-8 BOM).
     - **Zero** manual `BEGIN;`/`COMMIT;` statements and **zero** `CREATE INDEX CONCURRENTLY` mixed into transactional DDL.
     - Re-running `npm run migrate` MUST report `applied === 0` on the second pass and succeed cleanly under `--force`.
   - **Shared Fact Cache vs. Workspace Overlay Separation:**
     - Shared global facts: `universal_master_pins` (with non-unique partial `idx_ump_image_signature` for 1:N signature collisions and authoritative `pae_sync_clean_domain()` unifying `clean_domain` + `is_linkless`), `pins_daily_metrics`, `tracked_keywords` (pure canonical keyword + taxonomy cache), `competitor_profiles` (pure Pinterest telemetry), `competitor_boards`, `competitor_board_pins`, `competitor_history_snapshots`, `domain_facts` (pure shared WHOIS/RDAP/`ads.txt` enrichment, PK `(domain)` only), `trends_cache`, `cluster_seeds`, `candidate_graph_nodes` (`idx_cgn_seed_extracted`), `cluster_arbitrage_metrics`.
     - Workspace-owned overlays (EVERY `workspace_id` column is `NOT NULL` with **ZERO `DEFAULT 1`** and strict `ON DELETE CASCADE` / composite `(..., workspace_id)` FKs): `workspace_settings`, `workspace_keywords`, `keyword_folders`, `keyword_folder_items`, `keyword_serp_positions` (`PK(workspace_id, keyword_id, pin_id)`), `keyword_serp_guest_unresolved` (`PK(workspace_id, keyword_id, image_signature)`), `keyword_serp_promoted_pins` (`PK(workspace_id, keyword_id, ad_identity_key)`), `keyword_ignored_pins`, `keyword_expansions`, `domain_intelligence_rollup` (`PK(workspace_id, domain)` only), `pin_visual_search_cache` (`PK(workspace_id, pin_id)`), `competitor_seed_pins`, `folder_competitor_items`, `folder_pinned_domains`, `workspace_watchlist`, `campaign_tracked_pins`, `campaign_pin_graph_seeds`, `workspace_creator_tracked_pins`, `newborn_keyword_clusters`, `newborn_runs`, `workspace_newborn_pins`, `newborn_run_candidates`.
   - **HOT Update & Index Hygiene (`fillfactor = 80`):**
     - High-churn catalog, metrics, SERP, domain, and workspace tables enforce `fillfactor = 80` (`85` on `campaign_tracked_pins` & `newborn_run_candidates`) with tuned autovacuum scale factors on hot tables.
     - NEVER add secondary indexes on volatile counters or lease columns (`save_count`, `daily_save_velocity`, `last_scraped_at`, `updated_at`, `crawl_lease_until`). `domain_facts`, `domain_intelligence_rollup`, and `cluster_seeds` remain **PK-only (`0` secondary indexes)**.
   - **Default Seeds:** Idempotently seeds ONLY Default Workspace (`id = 1`, `slug = 'default'`, `is_default = TRUE`) + `setval` sequence sync and `workspace_settings (workspace_id = 1)` (`default_serp_top_n = 25`, `auto_track_serp_creators = TRUE`, `default_newborn_cadence_days = 10`, `cookie_health = 'missing'`, `extraction_targets.related_pins.enabled = false`).
2. **Mandatory `jsonbParam(sql, val)` Binding & Postgres Patch 4 (`src/db/client.mjs`, `scripts/patch-postgres.mjs`):**
   - `postgres@3.4.9` configures `types.json` with OID `3802` (`from: [114, 3802]`, `serialize: JSON.stringify`, `parse: ...`).
   - All dynamic JSONB parameters MUST pass raw JS objects/arrays directly to `jsonbParam(sqlOrTx, value)` (NEVER `jsonbParam(sql, JSON.stringify(x))` and NEVER passing root `sql` instead of `tx` inside a transaction).
   - **Patch 4 (`bindNonMutating`):** `scripts/patch-postgres.mjs` applies 4 idempotent patches (`nextWrite`, `closed`, `rollback`, `bindNonMutating`) to `node_modules/postgres`.
   - **AST-Enforced Absolute Ban (`scripts/check-module-dag.mjs`):** Zero interpolated `${...}::jsonb` parameter casts and zero `(#>> '{}')::jsonb` double-encoded JSONB string unwrapping anywhere in `src/`, `scripts/`, or `workers/`.
   - **PostgreSQL 16 Null-Type Safety & Deterministic Ordering:** Guard optional JSONB branches with `CASE WHEN` passing typed `jsonbParam(tx, val ?? {})` / `jsonbParam(tx, val ?? [])`. Deduplicate and sort `jsonb_to_recordset` batches deterministically (`ORDER BY pin_id ASC`, `(workspace_id, keyword_id, pin_id)`, etc.) to prevent `SQLSTATE 21000` and `40P01`.
3. **100% Symmetric Multi-Workspace Tenant Isolation (`WS1 === WSN`):**
   - **Zero `WS1` Special Cases:** Workspace 1 and Workspace `N` obey identical ownership, cookie, SERP, domain rollup, watchlist, and orphan-reap rules. Deleting a workspace or unlinking keywords/creators runs identical `reapOrphanedKeywordsAfterUnlink` / `reapOrphanedCreatorsAfterUnlink` logic across ALL workspaces (preserving shared catalog rows only if still owned by at least one workspace).
   - Every workspace-owned relation enforces composite foreign keys (`(folder_id, workspace_id)`, `(cluster_id, workspace_id)`, `(first_run_id/last_run_id, workspace_id)`) rejecting cross-workspace writes at the DB layer (`SQLSTATE 23503`), with column-list **`ON DELETE SET NULL (<col>)`** on nullable parent FKs so `workspace_id NOT NULL` stays intact.
   - Workspace-scoped edge cache invalidation (`invalidateEdgeCache`) MUST scope bare prefixes to the active workspace (`ws:${wid}:`) unless an explicit global clear is intended — never cross-evicting other workspaces.
   - `deleteWorkspace` forbids deleting Default Workspace (`id = 1` / `is_default = TRUE`) or the last remaining workspace.
4. **Symmetric `enc:v1:` Cookie Vault, Honest 5-State `cookie_health` & Two-Zone Routing:**
   - **Strict `enc:v1:` AES-256-GCM Encryption (`src/lib/secret-crypto.mjs`):** Every stored workspace Pinterest cookie uses `enc:v1:<ivB64url>:<tagB64url>:<ciphertextB64url>` bound to mandatory AAD `workspace:${workspaceId}:pinterest_cookie` (`COOKIE_ENCRYPTION_KEY`, with `COOKIE_ENCRYPTION_KEY_PREV` rotation and DB constraint `chk_ws_settings_cookie_enc_v1`). Zero plaintext fallbacks, zero client-supplied cookies (`400 CLIENT_COOKIE_FORBIDDEN`).
   - **Zero `env.PINTEREST_COOKIE` / `runtimeCookie` Fallback:** `resolveActivePinterestCookie` resolves cookies **strictly** from `workspace_settings.pinterest_cookie_enc` for the requested `workspace_id` — symmetrically across Workspace 1 and Workspaces `2..N`. When a workspace has no stored cookie, it cleanly enters Guest Mode (`_auth=0`) with `cookie_health = 'missing'`. Non-crypto DB/transport errors are always rethrown cleanly.
   - **Two-Zone Pinterest Cookie Routing (`src/modules/newborn/cookie-router.mjs`):**
     - `ZONE_AUTH_SESSION`: Authenticated discovery surfaces use ONLY the active workspace's decrypted cookie. `HTTP 412`/`401` degrade gracefully to Guest Mode without tripping IP-ban host circuit breakers.
     - `ZONE_ZERO_COOKIE` (strict `_auth=0`): Hydration and public metadata endpoints strip all cookies and CSRF headers (`stripAllCookiesFromHeaders`).

---

## 4. Product Architecture Locks, High-Speed Pidgets Hydration & Smart Math

1. **Page-1 `25`-Slot Dual-SERP (`Auth` + `Guest` + `Displaced` + `Promoted` + `Unresolved`):**
   - Default SERP capture depth is `default_serp_top_n = 25` (configurable `5..100` across `workspace_settings`, `keyword_folders`, and `keyword_folder_items`, precedence: explicit > folder > workspace default > `25`).
   - `keyword_serp_positions (workspace_id, keyword_id, pin_id)` tracks both authenticated (`rank_position`, `prev_rank_position`, `last_known_rank`) and guest (`guest_rank_position`, `prev_guest_rank_position`, `last_known_guest_rank`, once-per-UTC-day `guest_seen_count`) slots with generated `serp_presence`, strict mutual-exclusion constraints for `Displaced Vault` (`is_displaced = TRUE` requires both active slots `NULL`), unresolved `e1_` guest signature holding/promotion (`keyword_serp_guest_unresolved`), and `Promoted / Sponsored` ad archival (`keyword_serp_promoted_pins`).
2. **`auto_track_serp_creators` Default = `ON` (`true`) & `(0, 0)` / `(1, 1)` Dead Creator Exclusion:**
   - `workspace_settings.auto_track_serp_creators` defaults to **`TRUE`** (`keyword_folders.auto_track_serp_creators` defaults to `NULL` to inherit workspace setting).
   - Non-zero SERP creators are auto-enrolled strictly in isolated **`metrics_only`** mode; `(0, 0)` and `(1, 1)` dead creator accounts (`(monthly_reach = 0 AND profile_views = 0) OR (monthly_reach = 1 AND profile_views = 1)`) are excluded/pruned from creator/watchlist tracking (`isDeadZeroOrOneCreator` / `pruneDeadZeroOneCreators`) while **strictly preserving their pins** in `universal_master_pins` and SERP/Newborn tables.
3. **Server-Authenticated Periodic Newborn Re-Hunt & 100% Daily Newborn Velocity:**
   - `keyword_folders.newborn_crawl_enabled` defaults to **`TRUE`** on intake.
   - Periodic Newborn re-hunts default to **`Every 10d`** (`workspace_settings.default_newborn_cadence_days = 10`, allowed `0` = Once, `7`, `10`, `14`, `30` days; nullable campaign/keyword overrides; 2-empty-cycle auto-relaxation to `30d`; manual `Hunt Newborn Now`).
   - **100% daily velocity tracking** covers all non-dismissed `workspace_newborn_pins` (`stage <> 'discarded'`).
   - Because GitHub Actions blocks downstream `workflow_dispatch` recursion from `GITHUB_TOKEN`, scheduled Newborn re-hunts are dispatched via an authenticated server endpoint using the server's GitHub PAT (never recursive `GITHUB_TOKEN` workflow triggers).
4. **Manual-Only `Related Pins` & Hybrid SERP Camera Lens:**
   - `Related Pins` is strictly manual (`extraction_targets.related_pins.enabled = false` and Newborn discovery `related_pin_snowball.enabled = false` by default, zero scheduled cron on `related-pins-crawler.yml`, zero niche-hardcoded filters).
   - Unified manual `seed_deep` feeds both Pin Dossier `Related Pins` and Campaign `Newborn Inbox`; SERP Camera Lens pairs workspace-isolated `pin_visual_search_cache (workspace_id, pin_id)` + cached `candidate_graph_nodes` (`idx_cgn_seed_extracted`) with an explicit manual `seed_deep` launch button.
5. **High-Speed 50-Pin `Pidgets`-First Batch Hydration, Modulo-20 Dynamic Sharding & Isolated Host Breakers:**
   - Zero-cookie 50-pin `Pidgets` batch hydration runs over per-origin `undici.Pool` connections with **4 isolated per-host circuit breakers** (`www`, `pidgets`, `trends`, `api` — all clamped by `maxCooldownMs`, zero cross-host tripping) and AIMD adaptive concurrency.
   - `shardModSql` (`src/lib/sql-guards.mjs`) maps ANY worker count `2 <= wTotal <= 20` onto modulo-20 bucket predicates (`= ${wIdx}` for `wTotal === 20`; `= ANY(${buckets}::bigint[])` for `2 <= wTotal < 20`), ensuring dynamic fleets ALWAYS hit PostgreSQL `% 20` expression indexes.
6. **Smart Velocity Math & Authoritative Linkless Unification (`src/lib/math.mjs`, `pae_sync_clean_domain()`):**
   - `save_count` and `repin_count` stay strictly independent; distinguish unhydrated (`NULL`/`FALSE`), hydrated organic `0` (`0`/`TRUE`), and delayed backfill spikes; enforce UTC midnight-normalized `calculateDailyVelocity({...})` and `10,000,001` (`10M+`) display ceiling.
   - `pae_sync_clean_domain()` trigger and `ingest-normalizer.mjs` authoritatively unify `clean_domain` and `is_linkless` (empty `destination_url` + empty/organic placeholder -> `clean_domain = NULL, is_linkless = TRUE`; real external `destination_url` -> real host `clean_domain, is_linkless = FALSE`, never stuck behind a one-way `OR` ratchet).
7. **Non-Negotiable `/domains` & `domain_intelligence_rollup` External Website Visibility Policy:**
   - Keep **100% of external websites visible** across `/domains`, `domain_facts`, `domain_intelligence_rollup`, `pae_sync_clean_domain()`, and domain dossiers — explicitly including `youtube.com`, `amazon.com`, `etsy.com`, `tiktok.com`, `facebook.com`, `instagram.com`, `amzn.to`, `bit.ly`, and all external sites, marketplaces, social networks, and shortlinks.
   - Exclude **ONLY Pinterest's own internal hosts** (`pinterest.*`, `pinimg.*`, `pin.it`) via `isPinterestInternalDomain` and `PINTEREST_INTERNAL_DOMAIN_SQL_REGEX`. Separate `catalog_only_pins` and exclude third-party repins (`is_repin = FALSE`) in `domain_intelligence_rollup (workspace_id, domain)`. Guard all outbound WHOIS/RDAP/`ads.txt` probes with pinned-IP SSRF protection (`src/lib/net-guard.mjs`).

---

## 5. Pure-JS Frontend Assets & Mandatory Verification Gates

1. **Pure-JS Client Assets & SSR Hygiene (`src/ui/client-assets.mjs`, `public/pae-shell.js`):**
   - Every `src/ui/**-client-app.mjs` module exports pure JavaScript with **zero `<script>`/`</script>` HTML wrappers**, served at `/assets/js/<name>.js?v=<hash>` with `Cache-Control: public, max-age=31536000, immutable` and weak SHA-256 `ETag` (`W/"<sha256>"`) matching `/pae-shell.js`.
   - Preserve Light-Mode Bento defaults (`pa_theme`, `.dark` toggled on `document.documentElement` only), `Geist` + `JetBrains Mono` (`tabular-nums`), official Pinterest labels (`Impressions`, `Total audience`, `Creator Hub`, `10M+`), `window.apiFetch` / `window.safeApiFetch`, `window.PAE` helpers, and single-root elements inside every `<template x-if>`.
2. **Mandatory Verification Gates (Zero Source-Regex Lock Tests):**
   - **`node scripts/patch-postgres.mjs`:** Applies and verifies all 4 idempotent `postgres` patches (`nextWrite`, `closed`, `rollback`, `bindNonMutating`).
   - **`npm run check`:** Runs in sequence:
     1. `node scripts/check-syntax-and-templates.mjs` (Acorn syntax, all pure-JS client assets, inline scripts, SSR DOM balance, single-root `<template x-if>`).
     2. `node scripts/check-module-dag.mjs` (`0` SCCs, `0` dead exports in `src/` & `scripts/`, `0` non-literal dynamic `import(...)`, `0` raw `${...}::jsonb` or `(#>> '{}')::jsonb` violations, `0` `readFileSync`/`readFile` source-regex locks in `tests/`, `0` public-IPv4 dials in `tests/`, `0` retired table references including `newborn_daily_anchors` and `newborn_rule_profiles`, `0` `>= 500 LOC`, `0` CRLF, `0` BOM).
     3. `npx eslint src/ scripts/ workers/ public/ tests/ --max-warnings=0`.
   - **`DATABASE_URL="" npm test`:** Runs all pure-behavioral test suites 100% offline with **ZERO** `fs.readFileSync` source-regex assertions and **ZERO** external network/DB dependencies.
   - **`PAE_REQUIRE_PG16=1 npm run test:pg16`:** Runs `tests/pg16/real-db-integration.mjs` against PostgreSQL 16 verifying `scripts/migrations/001_clean_schema.sql` 36-table single-baseline idempotency (`pass1.total === 1`, `pass2.applied === 0`), symmetric cookie vault & 5-state `cookie_health`, composite tenant FKs + `ON DELETE SET NULL (<col>)`, `jsonbParam` OID `3802`, and workspace-scoped Dual-SERP + domain rollup integrity.

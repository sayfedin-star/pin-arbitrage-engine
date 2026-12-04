# Project Charter & Engineering Directives (SSOT)
## Pin Arbitrage Engine (PAE)

> **Status:** Binding Architectural Contract (**Clean-Slate Target Architecture**).  
> **Canonical Stack:** Dedicated Linux VPS (`HOST=127.0.0.1:3000` non-root `systemd` service) + Local PostgreSQL 16 (`127.0.0.1:5432`, single clean-slate baseline `scripts/migrations/001_clean_schema.sql`) + Native Fastify v5 (Node.js 22, Dual Auth Gate, radix-tree routing, `fast-json-stringify` response schemas) + High-Speed 50-Pin `Pidgets`-First Batch Hydration + Strict `0-SCC < 500 LOC` Layered Module DAG + Multi-Workspace Tenant Isolation + Strict `enc:v1:` AES-256-GCM Cookie Vault + Pure-JS Frontend Assets (`/assets/js/*.js` + `/pae-shell.js`).  
> **Scope:** Establishes the permanent product vision, architecture, and engineering red lines for PAE so every feature, crawler, migration, and audit adheres exclusively to the Clean-Slate Target Architecture.

---

## 1. Core Vision & Operational Pillars

**Pin Arbitrage Engine (PAE)** is a multi-workspace Pinterest intelligence and arbitrage analytics platform built for publishers, niche-site operators, and e-commerce strategists across five unified pillars:

1. **Creator Hub (`/api/creators/*`):**
   - Tracks rising and declining creator accounts via true historical deltas in `competitor_history_snapshots` (`reach_delta_7d`, `views_delta_7d`, `delta_reach_24h`), filtering out dead accounts (`0/0`, `1/1`) while protecting `own` and `system` accounts.
   - Preserves official Pinterest metrics and terminology — **Total audience** (`monthly_reach`) vs **Impressions** (`profile_views`) — and respects Pinterest's `10,000,001` (`10M+`) display ceiling.
   - Enforces strict workspace scoping across `competitor_seed_pins (workspace_id, competitor_id, pin_id)`, `folder_competitor_items.qualification_rules`, and `workspace_settings.qualification_rules`, with clean separation between creator snapshot deletion (`DELETE /api/creators/snapshot`) and pin daily metric deletion (`DELETE /api/pins/:pin_id/snapshots/:target`).
2. **Keywords, Top-20 SERP Velocity & Expansion Engine (`/api/keywords/*`, `/api/pulse/*`):**
   - Captures Top-20 SERP rankings (`default_serp_top_n = 20`, configurable `5..100`) in `keyword_serp_positions` (active + displaced vault with `vacuum_opportunity_score`) while simultaneously performing **Keyword Newborn dual capture** into `workspace_newborn_pins`.
   - Expands high-intent topic graphs in `keyword_expansions` (`hop_depth <= 2`, 11 discovery `source_type` values, 4-state `routing_status`) backed by TTL-cached `trends_cache`.
   - Isolates per-workspace exclusions in `keyword_ignored_pins (workspace_id, keyword_id, pin_id)` and crawl settings in `workspace_settings.keyword_settings`.
   - Powers Global 24h Pulse (`/api/pulse/24h`) directly from live indexed tables (**0 materialized views**), bounded strictly under `< 900 KiB` while maintaining 100% exact full-population KPI totals.
3. **Campaign Folders, Tracked Pins & Pin Graph (`/api/workspaces/*`, `/api/keywords/*`):**
   - Enforces database-level tenant isolation across every workspace via composite `(..., workspace_id)` foreign keys and column-list `ON DELETE SET NULL (<col>)` rules spanning `keyword_folders`, `keyword_folder_items`, `campaign_tracked_pins`, `campaign_pin_graph_seeds`, `folder_competitor_items`, `folder_pinned_domains`, and `workspace_watchlist`.
   - Exposes domain/creator/pin overlap across campaign folders via the crossover matrix (`calculateFolderCrossover`) and expands candidate pin graphs via `scripts/cluster-intelligence.mjs`.
4. **Newborn Discovery Studio (`/discover`, `/api/newborn/*`):**
   - Harvests early-breakout pins across discovery surfaces and Keyword Newborn dual capture into the lean 31-column `workspace_newborn_pins` overlay joined to `universal_master_pins` (zero duplicated pin metadata columns), scored via `newborn_rule_profiles`, `newborn_runs`, `newborn_run_candidates`, and semantic `newborn_keyword_clusters`.
   - Promotes qualified winners strictly into `campaign_tracked_pins` (folder-bound) or `workspace_watchlist` (standalone).
5. **Domains Intelligence Studio (`/domains`, `/api/domains/*`):**
   - **Non-Negotiable External Website Visibility Policy:** Keep **100% of external websites visible** across `/domains`, `domain_intelligence_rollup`, `pae_sync_clean_domain()`, and domain dossiers — explicitly including `youtube.com`, `amazon.com`, `etsy.com`, `tiktok.com`, `facebook.com`, `instagram.com`, `amzn.to`, `bit.ly`, and every other external website, marketplace, social network, or shortlink.
   - **Only Permitted Exclusion:** Exclude **ONLY Pinterest's own internal hosts** (`pinterest.*`, `pinimg.*`, `pin.it`) via `isPinterestInternalDomain` and `PINTEREST_INTERNAL_DOMAIN_SQL_REGEX` (`src/modules/domains/domain-constants.mjs`). Reintroducing third-party domain blocklists is strictly forbidden.
   - Enriches domains with `ads.txt`, ad-network detection, and WHOIS/RDAP age probes protected by pinned-IP SSRF defense (`src/lib/net-guard.mjs`).

---

## 2. Clean-Slate Target Architecture

1. **Dedicated Linux VPS & Cloudflare Routing Boundary:**
   - **Origin Runtime:** Fastify v5 runs on a dedicated Linux VPS as a non-root `systemd` service listening on `HOST=127.0.0.1:3000`, talking directly to local PostgreSQL 16 on `127.0.0.1:5432`.
   - **Cloudflare Boundary:** Cloudflare is used strictly for DNS, L7 edge routing/protection, and Tunnel transport (`cloudflared`).
   - **Deprecated Edge/VM Glue:** Cloudflare `Wake-Shield` and temporary `InstaBox` VM/lease glue are **deprecated and scheduled for permanent removal** — never preserved or extended.
2. **Native Fastify v5 Dual Auth Gate & Serialization (`src/http/auth-gate.mjs`):**
   - **Browser Sessions:** PIN login issuing a signed `pae_session` cookie (`HttpOnly; Secure; SameSite=Strict; Path=/`) with same-origin CSRF verification and rate limiting (`429`).
   - **CI & Fleets:** Constant-time `x-api-key` or `Authorization: Bearer` authentication, rejecting query-string keys (`401`) and failing closed (`503`) in production when `API_SECRET_KEY` is unset.
   - **Proxy Trust & Schemas:** Strict `TRUSTED_PROXY_CIDRS` enforcement for client IP extraction, native Fastify v5 radix-tree routing across `/api/workspaces/*`, `/api/creators/*`, `/api/keywords/*`, `/api/newborn/*`, `/api/domains/*`, `/api/pins/*`, `/api/pulse/*`, and `/api/search/*`, and `fast-json-stringify` response schemas.
3. **Strict 0-SCC `< 500 LOC` Acyclic Layered Module DAG (`scripts/check-module-dag.mjs`):**
   - Enforces `0` circular dependencies (SCCs), `0` dead exports in `src/`, and `< 500 LOC` cohesive module hygiene across 7 strict architectural layers:
     - **`L0` Pure Leaves:** `src/domain/normalizers.mjs`, `src/lib/math.mjs`, `src/utils.mjs`.
     - **`L1` Runtime Infra:** `src/db/client.mjs`, `src/lib/{secret-crypto,net-guard,ttl-cache,cache-registry,sql-guards}.mjs`, `src/http/{auth-gate,compression,security-and-response}.mjs`, `src/ui/{shell-asset,client-assets}.mjs`.
     - **`L2` Pinterest Core & Transport:** `src/core/pinterest/*` (4 isolated host circuit breakers, AIMD adaptive concurrency, per-origin `undici.Pool`, 50-pin `Pidgets` batch client, Signals/Trends client), `src/domain/pin-intelligence.mjs`.
     - **`L3` Tenant Context, Repos & Cookie Router:** `src/modules/workspaces/{context,tracking}.mjs`, `src/modules/pins/repository.mjs` (`ingestPinsBatch`), Keyword/Seed/Expansion repos, and Two-Zone `cookie-router`.
     - **`L4a/b/c` Domain Services:** Core catalog/analytics (`L4a`), SERP/Newborn/Expansion pipelines (`L4b`), and Pulse/Search/Crossover aggregators (`L4c`).
     - **`L5a..f` Pure-JS UI Mixins, SSR Views & Route Plugins:** Extracted client studio bundles & mixins (`src/ui/**-client-app.mjs`, zero `<script>` HTML wrappers), `public/pae-shell.js`, SSR Alpine.js views, and native Fastify route plugins.
     - **`L6a/b` CLI Fleets & Entrypoints:** 20-worker CLI fleets (`scripts/lib/fleet-runner.mjs`, `scripts/*-fleet.mjs`, `scripts/*-crawler.mjs`), Fastify server entrypoint (`src/server.mjs`), `scripts/migrate.mjs`, `scripts/patch-postgres.mjs`, and static verifiers.
4. **Single Clean-Slate PostgreSQL 16 Baseline (`scripts/migrations/001_clean_schema.sql`):**
   - One LF-only, idempotent, zero-`BEGIN`/`COMMIT` baseline defining the 32 canonical tables (`fillfactor = 80`, HOT-safe indexes, **0 materialized views**), Default Workspace (`id = 1`) + `workspace_settings (1)` seeds, and strict composite `(..., workspace_id)` FKs with `ON DELETE SET NULL (<col>)`.
   - Any Phase 1–3 compatibility tables fenced inside `-- === TRANSITIONAL PHASE-4 DROP BLOCK ===` are temporary migration bridges scheduled for Phase 4 deletion and carry zero preservation mandates.
5. **High-Speed 50-Pin `Pidgets`-First Batch Hydration & 20-Worker Fleet Execution:**
   - Primary pin hydration runs zero-cookie 50-pin `Pidgets` batches over per-origin `undici.Pool` connections with 4 isolated host circuit breakers and AIMD throttling across 20 GitHub Actions runner IPs (`ABS(hashtext(pin_id::text)::bigint) % 20 = $workerIndex`), persisting through the single-writer gateway `src/modules/pins/repository.mjs:ingestPinsBatch`.

---

## 3. Non-Negotiable Engineering & Security Red Lines

1. **Mandatory `jsonbParam(sql, val)` Binding & Postgres Patch 4:**
   - Every dynamic JSONB write/read parameter MUST pass raw JS objects/arrays to `jsonbParam(sqlOrTx, val)` (OID `3802` + `sanitizeForJsonb`, backed by `scripts/patch-postgres.mjs` Patch 4 non-mutating `Bind`).
   - Interpolated `${...}::jsonb` parameter casts (including `${JSON.stringify(...)}::jsonb`) and `(#>> '{}')::jsonb` unwrapping are **banned repo-wide** and enforced by AST verification in `scripts/check-module-dag.mjs`.
   - Multi-row `jsonb_to_recordset` upserts MUST deduplicate by conflict target and sort deterministically (`ORDER BY pin_id ASC` etc.) to eliminate `SQLSTATE 21000` and `40P01`.
2. **Honest 5-State `cookie_health` Vault, Strict `enc:v1:` Crypto & Two-Zone Routing:**
   - All workspace cookies MUST be AES-256-GCM encrypted (`enc:v1:` with AAD `workspace:${workspaceId}:pinterest_cookie`, DB constraint `chk_ws_settings_cookie_enc_v1`, key rotation via `COOKIE_ENCRYPTION_KEY_PREV`, zero plaintext fallbacks, `400 CLIENT_COOKIE_FORBIDDEN` on client-supplied cookies).
   - `workspace_settings.cookie_health` enforces the 5-state contract (`missing`, `untested`, `valid`, `expired`, `decrypt_failed`) with `cookie_checked_at` and `cookie_last_error`.
   - `resolveWorkspaceRawCookie` catches ONLY the 5 explicit crypto/secret error codes (`SECRET_DECRYPT_FAILED`, `UNENCRYPTED_SECRET_REJECTED`, `COOKIE_ENCRYPTION_KEY_MISSING`, `INVALID_ENCRYPTION_KEY`, `INVALID_SECRET_CHARS`) and **RETHROWS all non-crypto PostgreSQL/transport errors**. `resolveActivePinterestCookie` enforces **zero fallback to `process.env.PINTEREST_COOKIE` or `runtimeCookie` on DB/transport errors or decryption failures (`decrypt_failed`), and zero env/WS1 fallback on Workspaces `id >= 2` even when empty**. Workspace 1 permits `runtimeCookie` / `env.PINTEREST_COOKIE` fallback **strictly when the DB query succeeds and its vault row is genuinely empty**, surfacing `cookie_health: 'untested'`.
   - Two-Zone routing (`cookie-router.mjs`) strictly isolates `ZONE_AUTH_SESSION` (`_auth=1`, graceful degradation on `412`/`401` without tripping IP-ban circuit breakers) from `ZONE_ZERO_COOKIE` (strict `_auth=0`, stripping all cookies/CSRF headers on `Pidgets`, `PinResource`, SSR `/pin/{id}/`, `UserResource`, `InterestResource`, and `trends.pinterest.com`).
3. **Smart Velocity & Hydration Math (`src/lib/math.mjs`):**
   - `save_count` and `repin_count` are strictly independent (NEVER copy `repin_count` or `LikeAction` into `save_count`).
   - Distinguish unhydrated baselines (`save_count = NULL`, `is_hydrated = FALSE` -> first hydration suppresses velocity to `0`), explicitly hydrated `0`-save baselines (`save_count = 0`, `is_hydrated = TRUE` -> `0 -> small positive delta` captures genuine organic newborn velocity), and delayed counter hydration spikes (suppressed to `0` by `evaluateCanonicalHydrationRules` / `detectHydrationJump`).
   - `calculateDailyVelocity` requires an options object normalized to UTC midnight calendar days; preserve Pinterest's `10,000,001` (`10M+`) ceiling across all metrics.
4. **Pure-JS Frontend Bundles & UI Discipline:**
   - All `src/ui/**-client-app.mjs` files export pure JavaScript (zero `<script>` HTML wrappers), served immutably at `/assets/js/<name>.js?v=<hash>` with weak SHA-256 `ETag` (`W/"<sha256>"`) matching `/pae-shell.js`.
   - Maintain Light-Mode Bento defaults (`pa_theme`, `.dark` on `document.documentElement` only), `Geist` + `JetBrains Mono`, `window.apiFetch` / `window.safeApiFetch`, and single-root elements inside every `<template x-if>`.

---

## 4. Mandatory Pre-Commit & CI Verification Gates

Every change MUST pass all four verification gates prior to merge or deployment:

1. **`node scripts/patch-postgres.mjs`:** Confirms all 4 idempotent patches (`nextWrite`, `closed`, `rollback`, `bindNonMutating`) are applied cleanly.
2. **`npm run check`:** Runs `check-syntax-and-templates.mjs`, `check-module-dag.mjs` (`0` SCCs, `0` dead exports in `src/`, `0` raw `${...}::jsonb` or `(#>> '{}')::jsonb` violations, `0` `readFileSync` source-regex locks in `tests/`, `0` public-IPv4 dials in `tests/`), and `npx eslint src/ scripts/ workers/ public/ tests/ --max-warnings=0`.
3. **`DATABASE_URL="" npm test`:** Runs all pure-behavioral test suites 100% offline with zero `fs.readFileSync` source-regex assertions and zero external network/DB dependencies.
4. **`PAE_REQUIRE_PG16=1 npm run test:pg16`:** Executes `tests/pg16/real-db-integration.mjs` against PostgreSQL 16 confirming `001_clean_schema.sql` single-baseline idempotency (`pass1.total === 1`, `pass2.applied === 0`), encrypted cookie constraints, 5-state `cookie_health`, composite tenant FKs (`ON DELETE SET NULL (<col>)`), `jsonbParam` OID `3802` preservation, and DB-error rethrow behavior.

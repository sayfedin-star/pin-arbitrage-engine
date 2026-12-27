# Project Charter & Engineering Directives (SSOT)
## Pin Arbitrage Engine (PAE)

> **Status:** Binding Architectural Contract (**V6 Clean-Slate Target Architecture**).  
> **Canonical Stack:** Dedicated Linux VPS (`HOST=127.0.0.1:3000` non-root `systemd` service) + Local PostgreSQL 16 (`127.0.0.1:5432`, canonical V6 45-table migration set `scripts/migrations/001_clean_schema.sql` through `014_schema_clean_slate_mirror.sql`) + Symmetric Multi-Workspace Tenant Isolation (`WS1 === WSN`) + Native Fastify v5 (Node.js 22, Dual Auth Gate, radix-tree routing, `fast-json-stringify` response schemas) + Page-1 `25`-Slot Dual-SERP (`Auth` + `Guest` + `Displaced` + `Promoted`) + Server-Authenticated Periodic Newborn Re-Hunt (`Every 10d`) + High-Speed 50-Pin `Pidgets`-First Batch Hydration + Strict `0-SCC <= 418 NL` Layered Module DAG & Iron Gates `G1–G6` + Symmetric `enc:v1:` AES-256-GCM Cookie Vault + Pure-JS Frontend Assets (`/assets/js/*.js` + `/pae-shell.js`).  
> **Scope:** Establishes the permanent product vision, architecture, and engineering red lines for PAE so every feature, crawler, migration, and audit adheres exclusively to the V6 Clean-Slate Target Architecture.

---

## 1. Core Vision & Operational Pillars

**Pin Arbitrage Engine (PAE)** is a symmetric multi-workspace Pinterest intelligence and arbitrage analytics platform built for publishers, niche-site operators, and e-commerce strategists across five unified pillars:

1. **Creator Hub (`/api/creators/*`):**
   - Tracks rising and declining creator accounts via true historical deltas in `competitor_history_snapshots` (`reach_delta_7d`, `views_delta_7d`, `delta_reach_24h`), while excluding/pruning dead `0/0` personal accounts (`monthly_reach = 0 AND profile_views = 0`) and `(1, 1)` accounts from creator/watchlist tracking **while strictly preserving their pins**.
   - `auto_track_serp_creators` defaults to **`ON` (`true`)** at workspace level (with nullable campaign override), auto-enrolling non-zero SERP creators strictly in isolated `metrics_only` mode.
   - Preserves official Pinterest metrics and terminology — **Total audience** (`monthly_reach`) vs **Impressions** (`profile_views`) — and respects Pinterest's `10,000,001` (`10M+`) display ceiling.
   - Separates pure shared Pinterest telemetry (`competitor_profiles`) from workspace-owned creator links (`folder_competitor_items`, `workspace_watchlist`, `workspace_creator_tracked_pins`, `competitor_seed_pins`), governed by SSOT ownership SQL (`src/modules/workspaces/ownership-sql.mjs`), with clean separation between creator snapshot deletion (`DELETE /api/creators/snapshot`) and pin daily metric deletion (`DELETE /api/pins/:pin_id/snapshots/:target`).
2. **Keywords, Page-1 `25`-Slot Dual-SERP Velocity & Expansion Engine (`/api/keywords/*`, `/api/pulse/*`):**
   - Captures Page-1 `25`-slot Dual-SERP rankings (`default_serp_top_n = 25`, configurable `[5, 50]`) per workspace in `keyword_serp_positions (workspace_id, keyword_id, pin_id)` across `Auth` (`_auth=1`) and `Guest` (`_auth=0`, once-per-UTC-day `guest_seen_count`) lenses, paired with a workspace-scoped `Displaced Vault` (`vacuum_opportunity_score`), `e1_` signature holding/promotion (`keyword_serp_guest_unresolved`), and `Promoted / Sponsored` ad archival (`keyword_serp_promoted_pins`).
   - Separates shared canonical keyword dictionary + taxonomy (`tracked_keywords`) from workspace-scoped operational/cadence state (`workspace_keywords`). Retires noisy keyword-level `avg_daily_velocity` in favor of pin-level and domain-level velocity telemetry.
   - Expands high-intent topic graphs in `keyword_expansions` (`hop_depth <= 2`, 11 discovery `source_type` values, 4-state `routing_status`) backed by TTL-cached `trends_cache`.
   - Isolates per-workspace exclusions in `keyword_ignored_pins (workspace_id, keyword_id, pin_id)`.
   - Powers Global 24h Pulse (`/api/pulse/24h`) directly from live indexed tables (**0 materialized views**), bounded strictly under `< 900 KiB` while maintaining 100% exact full-population KPI totals.
3. **Campaign Folders, Tracked Pins & Manual-Only Pin Graph (`/api/workspaces/*`, `/api/keywords/*`):**
   - Enforces symmetric database-level tenant isolation (`WS1 === WSN`, zero `DEFAULT 1` on `workspace_id`, zero WS1 special cases) via composite `(..., workspace_id)` foreign keys and column-list `ON DELETE SET NULL (<col>)` rules spanning `keyword_folders`, `keyword_folder_items`, `campaign_tracked_pins`, `campaign_pin_graph_seeds`, `folder_competitor_items`, `folder_pinned_domains`, and `workspace_watchlist`.
   - **`Related Pins` is strictly manual** (`related_pins.enabled = false` by default, zero scheduled cron, zero niche-hardcoded filters like `isBakery`). Unified manual `seed_deep` feeds both Pin Dossier `Related Pins` and Campaign `Newborn Inbox`; SERP Camera Lens pairs live visual-search matching + cached `candidate_graph_nodes` with an explicit manual `seed_deep` launch.
   - Exposes domain/creator/pin overlap across campaign folders via the crossover matrix (`calculateFolderCrossover`).
4. **Newborn Discovery Studio & Server-Authenticated Periodic Re-Hunt (`/discover`, `/api/newborn/*`):**
   - `Extract Newborn Pins` (`newborn_crawl_enabled`) defaults to **`ON` (`true`)** on intake.
   - Periodic Newborn re-hunts default to **`Every 10d`** (`default_newborn_cadence_days = 10`, allowed `0` = Once, `7`, `10`, `14`, `30` days, 2-empty-cycle auto-relaxation to `30d`, manual `Hunt Newborn Now`), dispatched via an authenticated server endpoint using the server's GitHub PAT (avoiding GHA `GITHUB_TOKEN` workflow recursion blocks).
   - Enforces **100% daily velocity tracking** across all non-dismissed `workspace_newborn_pins` (`stage <> 'discarded'`).
   - Retires `Named Rule Profiles` (`newborn_rule_profiles`, `rule_profiles`, `profile_id`); workspace defaults in `workspace_settings` and per-campaign overrides drive scoring cleanly.
   - Promotes qualified winners strictly into `campaign_tracked_pins` (folder-bound) or `workspace_watchlist` (standalone).
5. **Domains Intelligence Studio (`/domains`, `/api/domains/*`):**
   - Splits pure shared WHOIS/RDAP/`ads.txt` enrichment (`domain_facts (domain)`) from workspace-scoped rollups (`domain_intelligence_rollup (workspace_id, domain)`), separating `catalog_only_pins`, excluding third-party repins (`is_repin = FALSE`), and tracking `daily_saves_velocity`.
   - **Non-Negotiable External Website Visibility Policy:** Keep **100% of external websites visible** across `/domains`, `domain_facts`, `domain_intelligence_rollup`, `pae_sync_clean_domain()`, and domain dossiers — explicitly including `youtube.com`, `amazon.com`, `etsy.com`, `tiktok.com`, `facebook.com`, `instagram.com`, `amzn.to`, `bit.ly`, and every other external website, marketplace, social network, or shortlink.
   - **Only Permitted Exclusion:** Exclude **ONLY Pinterest's own internal hosts** (`pinterest.*`, `pinimg.*`, `pin.it`) via `isPinterestInternalDomain` and `PINTEREST_INTERNAL_DOMAIN_SQL_REGEX` (`src/modules/domains/domain-constants.mjs`).
   - Authoritatively unifies linkless (`uploaded by user`) normalization inside `pae_sync_clean_domain()` + `ingest-normalizer.mjs`, and protects outbound WHOIS/RDAP/`ads.txt` probes with pinned-IP SSRF defense (`src/lib/net-guard.mjs`).

---

## 2. V6 Clean-Slate Target Architecture

1. **Dedicated Linux VPS & Cloudflare Routing Boundary:**
   - **Origin Runtime:** Fastify v5 runs on a dedicated Linux VPS as a non-root `systemd` service listening on `HOST=127.0.0.1:3000`, talking directly to local PostgreSQL 16 on `127.0.0.1:5432`.
   - **Cloudflare Boundary:** Cloudflare is used strictly for DNS, L7 edge routing/protection, and Tunnel transport (`cloudflared`).
   - **Deprecated Edge/VM Glue:** Cloudflare `Wake-Shield` and temporary `InstaBox` VM/lease glue are **deprecated and scheduled for permanent removal** — never preserved or extended in `src/**`.
2. **Native Fastify v5 Dual Auth Gate, JSON 404 & Serialization (`src/http/auth-gate.mjs`):**
   - **Browser Sessions:** PIN login issuing a signed `pae_session` cookie (`HttpOnly; Secure; SameSite=Strict; Path=/`) with same-origin CSRF verification and rate limiting (`429`).
   - **CI & Fleets:** Constant-time `x-api-key` or `Authorization: Bearer` authentication, rejecting query-string keys (`401`) and failing closed (`503`) in production when `API_SECRET_KEY` is unset.
   - **Proxy Trust, JSON 404 & Schemas:** Strict `TRUSTED_PROXY_CIDRS` enforcement, guaranteed JSON `404` for unknown `/api/*` paths, native Fastify v5 radix-tree routing, and `fast-json-stringify` response schemas.
3. **Strict 0-SCC `<= 418 NL` Acyclic Layered Module DAG & Iron Gates `G1–G6` (`scripts/check-module-dag.mjs`):**
   - Enforces `0` circular dependencies (SCCs), `0` dead exports in `src/` & `scripts/`, `<= 418 NL` prod/scripts/charter (`<= 490 NL` tests), `0` CRLF/BOM across 7 strict architectural layers (`L0` Pure Leaves -> `L1` Runtime Infra -> `L2` Pinterest Core & Transport -> `L3` Tenant Context, Ownership SSOT, Repos & Cookie Router -> `L4a/b/c` Domain Services -> `L5` Pure-JS UI Bundles, SSR Views & Route Plugins -> `L6` Dynamic Modulo-20 CLI Fleets & Entrypoints), and Iron Gates **`G1–G6`**:
     - `G1`: `0` upward L0..L6 DAG edges & strict `["fastify", "postgres", "undici"]` runtime `dependencies` lock (`dag-layer-gate.mjs`).
     - `G2`: `0` outer-`sql` transaction leaks (`dag-db-safety-hygiene.mjs`).
     - `G3`: Fail-closed read-only `scripts/patch-postgres.mjs --check` across all 4 `postgres@3.4.9` patches.
     - `G4`: CI/CD workflow secret-redaction, `curl`/`wget` allowlist & `DISPATCH_LEASE_TOKEN` event-path masking (`workflow-hygiene-security.mjs`).
     - `G5`: Declarative Acorn AST retired-symbol guard across all 25 retired V6-001 & V6-014 tables/columns with strict SQL-context scoping for colliding columns (`dag-retired-symbols.mjs`).
     - `G6`: Zero-heuristic fail-closed SQL `.catch()` / 2-arg `.then()` / `Promise.allSettled()` guard (`dag-db-safety-hygiene.mjs`).
4. **Canonical V6 45-Table PostgreSQL 16 Migration Set (`scripts/migrations/001`–`014`):**
   - LF-only, idempotent, zero-`BEGIN`/`COMMIT` migrations (`001_clean_schema.sql` through `014_schema_clean_slate_mirror.sql`; `CANONICAL_V6_MIGRATIONS` length `14`, with read-only superseded pre-PR-08 checksum allowlist skip on `003`/`004`/`010`) defining the `45` canonical public base tables (`fillfactor = 80`, HOT-safe indexes, **0 materialized views**), Default Workspace (`id = 1`) + `workspace_settings (1)` seeds (`min_repin_count = 1500`, `default_serp_top_n = 25` bounded `[5, 50]`, typed `taxonomy_refresh_days = 7` & `taxonomy_scope_include_related = TRUE`, independent Watchlist toggles, selectable `pin_graph_rules.engine_mode = 'seo_pure'`, Discovery-scoped `guest_only_discovery = FALSE`), tightened `chk_nr_run_type` (`discovery`/`auto_cycle`/`scheduled_rehunt`), and strict composite `(..., workspace_id)` FKs with `ON DELETE SET NULL (<col>)`.
5. **High-Speed 50-Pin `Pidgets`-First Batch Hydration & Dynamic Modulo-20 Fleet Execution:**
   - Primary pin hydration runs zero-cookie 50-pin `Pidgets` batches over per-origin `undici.Pool` connections with 4 isolated host circuit breakers (`www`, `pidgets`, `trends`, `api`) and AIMD throttling across dynamic GitHub Actions runners partitioned via index-friendly modulo-20 bucket pushdown (`shardModSql`), persisting through the single-writer gateway `src/modules/pins/repository.mjs:ingestPinsBatch`.

---

## 3. Non-Negotiable Engineering & Security Red Lines

1. **Mandatory `jsonbParam(sqlOrTx, val)` Binding & Postgres Patch 4:**
   - Every dynamic JSONB write/read parameter MUST pass raw JS objects/arrays to `jsonbParam(sqlOrTx, val)` (OID `3802` + `sanitizeForJsonb`, backed by `scripts/patch-postgres.mjs` Patch 4 non-mutating `Bind`).
   - Interpolated `${...}::jsonb` parameter casts and `(#>> '{}')::jsonb` unwrapping are **banned repo-wide** and enforced by AST verification in `scripts/check-module-dag.mjs`.
   - Multi-row `jsonb_to_recordset` upserts MUST deduplicate by conflict target and sort deterministically to eliminate `SQLSTATE 21000` and `40P01`.
2. **Symmetric `enc:v1:` Cookie Vault, Honest 5-State `cookie_health` & Two-Zone Routing:**
   - All workspace cookies MUST be AES-256-GCM encrypted (`enc:v1:` with AAD `workspace:${workspaceId}:pinterest_cookie`, DB constraint `chk_ws_settings_cookie_enc_v1`, key rotation via `COOKIE_ENCRYPTION_KEY_PREV`, zero plaintext fallbacks, `400 CLIENT_COOKIE_FORBIDDEN` on client-supplied cookies).
   - **Zero `env.PINTEREST_COOKIE` / `runtimeCookie` Fallback:** `resolveActivePinterestCookie` reads ONLY the active workspace's encrypted vault row symmetrically across WS1 and WSN, rethrows all non-crypto DB/transport errors, and degrades cleanly to Guest Mode when a workspace has no stored cookie.
   - Two-Zone routing (`cookie-router.mjs`) strictly isolates `ZONE_AUTH_SESSION` (`_auth=1`, graceful degradation on `412`/`401` without tripping IP-ban circuit breakers) from `ZONE_ZERO_COOKIE` (strict `_auth=0`, stripping all cookies/CSRF headers).
3. **Smart Velocity & Hydration Math (`src/lib/math.mjs`):**
   - `save_count` and `repin_count` are strictly independent (NEVER copy `repin_count` or `LikeAction` into `save_count`).
   - Distinguish unhydrated baselines (`NULL`/`FALSE`), explicitly hydrated `0`-save baselines (`0`/`TRUE`), and delayed counter hydration spikes (suppressed to `0` by `evaluateCanonicalHydrationRules` / `detectHydrationJump`).
   - `calculateDailyVelocity` requires an options object normalized to UTC midnight calendar days; preserve Pinterest's `10,000,001` (`10M+`) ceiling across all metrics.
4. **Pure-JS Frontend Bundles & UI Discipline:**
   - All `src/ui/**-client-app.mjs` files export pure JavaScript (zero `<script>` HTML wrappers), served immutably at `/assets/js/<name>.js?v=<hash>` with weak SHA-256 `ETag` (`W/"<sha256>"`) matching `/pae-shell.js`.
   - Maintain Light-Mode Bento defaults (`pa_theme`, `.dark` on `document.documentElement` only), `Geist` + `JetBrains Mono`, `window.apiFetch` / `window.safeApiFetch`, and single-root elements inside every `<template x-if>`.

---

## 4. Mandatory Pre-Commit & CI Verification Gates

Every change MUST pass all four verification gates prior to merge or deployment:

1. **`node scripts/patch-postgres.mjs --check` & `node scripts/build-ui-css.mjs --check`:** Confirms all 4 idempotent `postgres@3.4.9` patches (`nextWrite`, `closed`, `rollback`, `bindNonMutating` — Gate `G3`) and compiled UI CSS parity cleanly.
2. **`npm run check`:** Runs `check-syntax-and-templates.mjs`, `check-module-dag.mjs` (Iron Gates `G1`, `G2`, `G5`, `G6`: `0` SCCs, `0` upward L0..L6 edges, `0` runtime dep-lock drift, `0` outer-`sql` tx leaks, `0` silent SQL `.catch()`, `0` retired symbol refs across all 25 V6-001/V6-014 symbols, `0` dead exports in `src/` & `scripts/`, `0` raw `${...}::jsonb` or `(#>> '{}')::jsonb` violations, `0` `readFileSync` source-regex locks in `tests/`, `0` public-IPv4 dials in `tests/`, `<= 418 NL` prod/scripts / `<= 490 NL` tests, `0` CRLF, `0` BOM), and `npx eslint src/ scripts/ workers/ public/ tests/ --max-warnings=0`.
3. **`DATABASE_URL="" npm test`:** Runs all pure-behavioral test suites 100% offline with zero `fs.readFileSync` source-regex assertions and zero external network/DB dependencies (including Gate `G4` workflow hygiene).
4. **`PAE_REQUIRE_PG16=1 npm run test:pg16`:** Executes `tests/pg16/real-db-integration.mjs` against PostgreSQL 16 confirming canonical V6 45-table migration idempotency (`001`–`014`, `pass1.total === 14`, `pass2.applied === 0`, `--force` `applied === 14` with `0` `workspace_settings` `attnum` churn, read-only superseded-checksum allowlist skip on `003`/`004`/`010`), partial-index planner usage (`idx_ump_image_signature`, `idx_ump_clean_domain`), symmetric encrypted cookie constraints, 5-state `cookie_health`, composite tenant FKs (`ON DELETE SET NULL (<col>)`), `jsonbParam` OID `3802` preservation, tightened `chk_nr_run_type` & `chk_ws_taxonomy_refresh_days`, and workspace-scoped Dual-SERP + domain rollup integrity.

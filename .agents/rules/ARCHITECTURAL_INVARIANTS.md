# Pin Arbitrage Engine (PAE) — Architectural & Security Invariants (SSOT)

> **Purpose:** Single canonical engineering rulebook enforcing the **Clean-Slate Target Architecture** (Dedicated Linux VPS + Single PostgreSQL 16 Baseline + Native Fastify v5 + High-Speed Pidgets Hydration) across `pin-arbitrage-engine`.

---

## 1. Deployment Topology, Deprecations & Native Fastify v5 HTTP Standard

1. **Dedicated Linux VPS & Local PostgreSQL 16 Topology:**
   - The Fastify v5 origin server runs as a non-root `systemd` service bound strictly to loopback (`HOST=127.0.0.1`, `PORT=3000`).
   - PostgreSQL 16 runs locally on the VPS loopback (`127.0.0.1:5432`) with dedicated storage and `max_connections` tuned for the Fastify pool plus 20-worker fleet bursts.
   - Cloudflare is used **strictly for DNS, L7 edge protection/caching, and Tunnel routing** (`cloudflared`) — never for application authentication state, session issuance, or origin power management.
2. **Explicit Deprecation & Scheduled Removal of Legacy Edge/VM Glue:**
   - Cloudflare `Wake-Shield` and temporary `InstaBox` VM/activity-lease glue are **deprecated and scheduled for permanent removal**.
   - Zero new dependencies, preservation mandates, or behavioral locks on `Wake-Shield` or `InstaBox` are permitted.
3. **Native Fastify v5 Dual Auth Gate (`src/http/auth-gate.mjs`):**
   - **Browser Sessions:** Authenticated via PIN login issuing a signed `pae_session` cookie (`HttpOnly; Secure; SameSite=Strict; Path=/`) paired with strict same-origin CSRF enforcement and per-IP auth rate limiting (`429`).
   - **CI, Fleets & Machine Clients:** Authenticated via constant-time comparison against `x-api-key` or `Authorization: Bearer <token>`. Query-string credentials (`?api_key=`, `?key=`) are unconditionally rejected (`401`). Production startup/requests fail closed (`503`) if `API_SECRET_KEY` is absent.
   - **Trusted Proxy Boundaries:** Client IP extraction and rate-limit keying strictly honor explicit `TRUSTED_PROXY_CIDRS` configuration (never blindly trusting spoofable `X-Forwarded-For` headers from untrusted peers).
   - Auth is mandatory on all mutating routes and side-effecting `GET` routes (`?refresh=true`, `?auto_create=true`, outbound proxy endpoints).
4. **Native Fastify v5 Routing & Serialization Standard:**
   - All HTTP APIs mount as native Fastify v5 radix-tree route plugins (`src/routes/*`, `src/plugins/api-routes.mjs`) with explicit `fast-json-stringify` response schemas as the canonical serialization standard.
   - Canonical API namespaces are `/api/workspaces/*`, `/api/creators/*`, `/api/keywords/*`, `/api/newborn/*`, `/api/domains/*`, `/api/pins/*`, `/api/pulse/*`, and `/api/search/*`. Legacy route alias rewrites carry zero preservation mandates.
   - Creator snapshot deletion (`DELETE /api/creators/snapshot`) remains strictly isolated from pin daily metric snapshot deletion (`DELETE /api/pins/:pin_id/snapshots/:target`).

---

## 2. Strict 0-SCC `< 500 LOC` Acyclic Layered Module DAG

Every runtime module across `src/` and `scripts/` MUST conform to a strict **0-SCC acyclic Directed Acyclic Graph (`0` circular dependencies, `0` dead exports in `src/`, `0` broken static imports, `0` non-literal dynamic `import(...)`)** enforced automatically by `node scripts/check-module-dag.mjs` (part of `npm run check`), with a **`< 500 LOC` module size standard** for clean cohesive decomposition:

| Layer | Canonical Modules & Packages | Responsibility |
| :--- | :--- | :--- |
| **L0 — Pure Leaves** | `src/domain/normalizers.mjs`, `src/lib/math.mjs`, `src/utils.mjs` | Zero-dependency pure functions: HTML entity decoding, creation-method & provenance normalization, creator handle/dead-account rules, pin qualification rules, smart velocity/hydration/ceiling math SSOT, `Semaphore`, `escapeSqlWildcards`, `sanitizeForJsonb`. |
| **L1 — Runtime Infra** | `src/db/client.mjs`, `src/lib/{secret-crypto,net-guard,ttl-cache,cache-registry,sql-guards}.mjs`, `src/http/{auth-gate,compression,security-and-response}.mjs`, `src/ui/{shell-asset,client-assets}.mjs` | PostgreSQL 16 client (`postgres@3.4.9`, `jsonbParam`, non-replayable write tx bridge, `runInTx`, `runInSavepoint`), strict `enc:v1:` AES-256-GCM crypto, pinned-IP SSRF guard, `TtlSingleflightCache`, cache/queue registries, Native Fastify Dual Auth Gate (`pae_session` + `x-api-key`/`Bearer` + `TRUSTED_PROXY_CIDRS`), pure-JS client asset registry, secret redaction. |
| **L2 — Pinterest Core & Resilience** | `src/core/pinterest/*`, `src/domain/pin-intelligence.mjs` | 48-field pin parsing, formatters, HTML extractors, **4 isolated per-host circuit breakers**, AIMD adaptive concurrency control, per-origin `undici.Pool` transport, 50-pin `Pidgets` batch client, and Pinterest Signals/Trends clients. |
| **L3 — Tenant Context, Repos & Cookie Router** | `src/modules/workspaces/{context,tracking}.mjs`, `src/modules/pins/repository.mjs`, Keyword / Seed / Expansion repositories (`src/modules/keywords/*`), `src/modules/newborn/cookie-router.mjs` | Multi-workspace CRUD/settings/5-state encrypted-cookie context, campaign tracked pins & watchlist tracking, single-writer `ingestPinsBatch` repository, keyword/seed/expansion data access, and Two-Zone `cookie-router`. |
| **L4 (L4a / L4b / L4c) — Domain Services** | `L4a`: Pins dossier/snapshots, Creator Hub ingest/analytics, Domains rollup/enrichment; `L4b`: Keywords Top-20 SERP + Newborn dual capture, `workspace_newborn_pins` scoring/promotions/clusters, `keyword_expansions` (`hop_depth <= 2`), `trends_cache`; `L4c`: Global 24h Pulse (`< 900 KiB`), multi-entity search/autocomplete, folder crossover intelligence | Composable domain services strictly calling downward into `L0..L3` and lower `L4` sub-layers with zero lateral cycles. |
| **L5 (L5a..f) — Pure-JS UI Mixins, SSR Views & Route Plugins** | `src/ui/**-client-app.mjs` & UI mixins, `src/ui/**/index.mjs`, `public/pae-shell.js`, `src/routes/*`, `src/plugins/api-routes.mjs` | Pure-JS extracted client studio bundles & mixins (zero `<script>` HTML wrappers, immutable `/assets/js/<name>.js?v=<hash>` + weak SHA-256 `ETag`), SSR Alpine.js views (`private, no-cache, no-store, must-revalidate`, `Vary: Cookie`, Light-Mode Bento defaults, `Geist` + `JetBrains Mono`, single-root `<template x-if>`), and native Fastify v5 route plugins with `fast-json-stringify` response schemas. |
| **L6 (L6a / L6b) — CLI Fleets & Entrypoints** | `L6a`: `scripts/lib/fleet-runner.mjs`, `scripts/*-fleet.mjs`, `scripts/*-crawler.mjs`, `scripts/domain-enrich.mjs`, `scripts/cluster-intelligence.mjs`; `L6b`: `src/server.mjs`, `scripts/migrate.mjs`, `scripts/patch-postgres.mjs`, `scripts/check-*.mjs` | 20-worker CLI fleet runners with graceful `sql.end()` teardown, Fastify origin server entrypoint (`AsyncTaskQueue`, `drainRegisteredQueues`), single-baseline migration runner, `postgres` runtime patcher, and static/AST verifiers. |

> **Permanently Retired Constructs:** `ECOMMERCE_AND_SOCIAL_DOMAINS`, legacy multi-file incremental migrations, materialized views, pre-clean-slate `42703`/`42P01` schema-catch fallbacks, retired barrel re-exports (`workspaces/service.mjs`, `pulse/pulse-cache.mjs`, `newborn/service.mjs`, `newborn/surfaces.mjs`), `<script>` HTML wrappers inside `*-client-app.mjs`, and retired columns/functions (`first_saved_at`, `last_resaved_at`, `ad_provider`, `last_harvest_metadata`, `pae_decode_html_entities`, `newborn_daily_anchors`, `newborn_candidate_snapshots`) MUST NEVER be reintroduced.

---

## 3. Single Clean-Slate PostgreSQL 16 Baseline, `jsonbParam` & Tenant Isolation

1. **Single Clean-Slate Baseline (`scripts/migrations/001_clean_schema.sql`):**
   - The entire database schema is defined in one canonical, 100% idempotent baseline: `scripts/migrations/001_clean_schema.sql`.
   - **Strict Migration Hygiene (`scripts/migrate.mjs`, strict from version `>= 001`):**
     - **LF-only (`\n`)** line endings (zero `\r` / `0x0d` bytes).
     - **Zero** manual `BEGIN;`/`COMMIT;` statements and **zero** `CREATE INDEX CONCURRENTLY` mixed into transactional DDL.
     - Re-running `npm run migrate` MUST report `applied === 0` on the second pass and succeed cleanly under `--force`.
   - **Zero Materialized Views:** `0` materialized views exist in the schema. All Global 24h Pulse and Domain Intelligence queries execute directly against live indexed tables.
   - **HOT Update & Index Hygiene (`fillfactor = 80`):**
     - High-churn catalog, metrics, SERP, domain, and workspace tables enforce `fillfactor = 80` (with tuned autovacuum scale factors on hot tables).
     - NEVER add secondary indexes on volatile counters or lease columns (`save_count`, `daily_save_velocity`, `last_scraped_at`, `updated_at`, `crawl_lease_until`). `domain_intelligence_rollup` retains `PRIMARY KEY (domain)` only (`0` secondary indexes).
   - **Default Seeds:** Idempotently seeds Default Workspace (`id = 1`, `slug = 'default'`, `is_default = TRUE`) + `setval` sequence sync, `workspace_settings (workspace_id = 1)` (`default_serp_top_n = 20`, `cookie_health = 'missing'`), and the 3 default `newborn_rule_profiles`.
   - **Transitional Phase-4 Drop Block:** Any temporary Phase 1–3 compatibility tables fenced inside `-- === TRANSITIONAL PHASE-4 DROP BLOCK ===` in `001_clean_schema.sql` are scheduled for deletion in Phase 4. New code MUST target only the 32 canonical clean-slate tables and MUST NEVER create preservation locks on transitional tables.
2. **Mandatory `jsonbParam(sql, val)` Binding & Postgres Patch 4 (`src/db/client.mjs`, `scripts/patch-postgres.mjs`):**
   - `postgres@3.4.9` configures `types.json` with OID `3802` (`from: [114, 3802]`, `serialize: JSON.stringify`, `parse: ...`).
   - All dynamic JSONB parameters MUST pass raw JS objects/arrays directly to `jsonbParam(sqlOrTx, value)` (NEVER `jsonbParam(sql, JSON.stringify(x))`). `jsonbParam` returns `null` for nullish inputs, runs `sanitizeForJsonb(value)` (stripping `\u0000` and lone surrogates), and delegates to `sql.json(clean)` so values like `"true"`, `"null"`, `"12345"`, and `"900000000000000001"` remain exact JSONB strings without type collapse.
   - **Patch 4 (`bindNonMutating`):** `scripts/patch-postgres.mjs` applies 4 idempotent patches (`nextWrite`, `closed`, `rollback`, `bindNonMutating`) to `node_modules/postgres` so `Bind` never mutates `parameters[i]` in place on retry/re-execution.
   - **AST-Enforced Absolute Ban (`scripts/check-module-dag.mjs`):**
     - Zero interpolated `${...}::jsonb` parameter casts (including `${...JSON.stringify(...)}::jsonb`) anywhere in `src/` or `scripts/`. Static SQL literals (`'{}'::jsonb`, `'[]'::jsonb`) remain valid.
     - Zero `(#>> '{}')::jsonb` double-encoded JSONB string unwrapping anywhere in `src/` or `scripts/`.
   - **PostgreSQL 16 Null-Type Safety:** Never bind untyped SQL `null` directly into `|| ${...}` or `jsonb_array_length(${...})`; wrap optional JSONB updates in `CASE WHEN` branches passing typed `jsonbParam(tx, val ?? {})` / `jsonbParam(tx, val ?? [])` so PG16 resolves OID `3802`.
   - **Upsert & Transaction Safety:** Deduplicate multi-row `jsonb_to_recordset` payloads in-memory by conflict key and sort deterministically (`ORDER BY pin_id ASC`, `(keyword_id, pin_id)`, or `competitor_id ASC`) to prevent `SQLSTATE 21000` and `40P01`. `attachTransactionBridge` prevents replaying non-idempotent write transactions once `enteredCallback` flips `true`. Escape dynamic `LIKE`/`ILIKE` inputs with `escapeSqlWildcards()` + `ESCAPE '\\'`.
3. **Strict Composite `(..., workspace_id)` Tenant Foreign Keys:**
   - Every workspace-owned relation enforces composite foreign keys (e.g., `(folder_id, workspace_id)`, `(profile_id, workspace_id)`, `(cluster_id, workspace_id)`, `(first_run_id/last_run_id, workspace_id)`) rejecting cross-workspace writes at the database layer (`SQLSTATE 23503`).
   - Nullable references use PostgreSQL column-list **`ON DELETE SET NULL (<col>)`** so deleting a folder, profile, cluster, or run nulls only the reference column while preserving `workspace_id NOT NULL`.
   - Workspace-scoped data (`workspace_settings`, `keyword_folders`, `keyword_folder_items`, `keyword_ignored_pins`, `competitor_seed_pins`, `folder_competitor_items`, `folder_pinned_domains`, `workspace_watchlist`, `campaign_tracked_pins`, `campaign_pin_graph_seeds`, `newborn_rule_profiles`, `newborn_keyword_clusters`, `newborn_runs`, `workspace_newborn_pins`, `newborn_run_candidates`, `keyword_expansions`) MUST NEVER leak across tenants or mutate global catalog metadata.
   - `deleteWorkspace` forbids deleting Default Workspace (`id = 1` / `is_default = TRUE`) or the last remaining workspace.
4. **Honest 5-State `cookie_health` Vault & Two-Zone Cookie Architecture:**
   - **Strict `enc:v1:` AES-256-GCM Encryption (`src/lib/secret-crypto.mjs`):** Every stored workspace Pinterest cookie uses `enc:v1:<ivB64url>:<tagB64url>:<ciphertextB64url>` bound to mandatory AAD `workspace:${workspaceId}:pinterest_cookie` (`COOKIE_ENCRYPTION_KEY`, with `COOKIE_ENCRYPTION_KEY_PREV` for zero-downtime key rotation and DB `CHECK` constraint `chk_ws_settings_cookie_enc_v1`). Zero plaintext fallbacks: writing without a key fails closed (`503 COOKIE_ENCRYPTION_KEY_MISSING`), reading non-`enc:v1:` fails closed (`500 UNENCRYPTED_SECRET_REJECTED`), CRLF/control chars reject (`400 INVALID_SECRET_CHARS`), and client-supplied cookies reject (`400 CLIENT_COOKIE_FORBIDDEN`).
   - **Honest 5-State `cookie_health` (`chk_ws_settings_cookie_health`):** `workspace_settings` tracks `cookie_health IN ('missing', 'untested', 'valid', 'expired', 'decrypt_failed')`, `cookie_checked_at`, and `cookie_last_error`. Saving a cookie transitions to `'untested'`; clearing transitions to `'missing'`; decryption/key failure surfaces `'decrypt_failed'`; live probes verify `'valid'` vs `'expired'`.
   - **DB-Error Rethrow & Scoped Fallback (`resolveWorkspaceRawCookie` / `resolveActivePinterestCookie`):** `resolveWorkspaceRawCookie` catches ONLY the 5 explicit crypto/secret error codes (`SECRET_DECRYPT_FAILED`, `UNENCRYPTED_SECRET_REJECTED`, `COOKIE_ENCRYPTION_KEY_MISSING`, `INVALID_ENCRYPTION_KEY`, `INVALID_SECRET_CHARS`) and **RETHROWS all non-crypto PostgreSQL/transport errors**. `resolveActivePinterestCookie` enforces **zero fallback to `process.env.PINTEREST_COOKIE` or `runtimeCookie` on DB/transport errors or decryption failures (`decrypt_failed`), and zero env/WS1 fallback on Workspaces `id >= 2` even when empty**. Workspace 1 permits `runtimeCookie` / `env.PINTEREST_COOKIE` fallback **strictly when the DB query succeeds and its vault row is genuinely empty**, surfacing `cookie_health: 'untested'`. `GET /api/workspaces/cookie` propagates DB errors cleanly and emits `Cache-Control: no-store`.
   - **Two-Zone Pinterest Cookie Routing (`src/modules/newborn/cookie-router.mjs`):**
     - `ZONE_AUTH_SESSION`: Authenticated discovery surfaces (`RelatedModulesResource`, `BaseSearchResource` pins, `BoardFeedResource`, `BoardContentRecommendationResource`, `BestPinsFeedAltResource`, `SearchTabResource`, `UserHomefeedResource`) use ONLY the active workspace's decrypted cookie. `HTTP 412`/`401` degrade gracefully and NEVER trip IP-ban host circuit breakers.
     - `ZONE_ZERO_COOKIE` (strict `_auth=0`): Hydration and public metadata endpoints (`widgets.pinterest.com/v3/pidgets/*`, `PinResource/get`, SSR `/pin/{id}/`, `UserResource/get`, `BaseSearchResource` boards, `InterestResource/get`, `trends.pinterest.com/*`) strip all cookies and CSRF headers (`stripAllCookiesFromHeaders`).

---

## 4. Unified Pin & Product Pipeline, High-Speed Pidgets Hydration & Smart Math

1. **Canonical Pin & Product Tables:**
   - `universal_master_pins` (`pin_id ~ '^[0-9]{10,30}$'`, single-writer `src/modules/pins/repository.mjs:ingestPinsBatch`, symmetric positive updates on `save_count`/`repin_count`, monotonic `GREATEST` on `comment_count`/`share_count`/`reaction_count`).
   - `pins_daily_metrics` (`(pin_id, recorded_date)` PK, `snapshot_date` generated column, explicit `is_hydrated BOOLEAN NOT NULL DEFAULT FALSE`).
   - `workspace_newborn_pins` (31-column lean workspace overlay joined to `universal_master_pins` — zero duplicated pin metadata columns).
   - `keyword_expansions` (`hop_depth BETWEEN 0 AND 2`, 11 discovery `source_type` values, 4-state `routing_status`) and `trends_cache` (`PK(cache_kind, country, filter_key)` with `expires_at` TTL).
2. **Top-20 SERP + Keyword Newborn Dual Capture:**
   - Default SERP capture depth is `default_serp_top_n = 20` (configurable `5..100` across `workspace_settings`, `keyword_folders`, and `keyword_folder_items`).
   - Every SERP harvest performs **dual capture**: updating `keyword_serp_positions` (Top-20 active rankings + displaced vault) while simultaneously routing newly spotted qualifying pins into `workspace_newborn_pins`.
3. **High-Speed 50-Pin `Pidgets`-First Batch Hydration & 20-Worker Partitioning:**
   - Zero-cookie **50-pin `Pidgets` batch hydration** (`widgets.pinterest.com/v3/pidgets/pins/info/`) is the primary high-throughput hydration path, backed by per-origin `undici.Pool` keep-alive pools, **4 isolated per-host circuit breakers**, and **AIMD adaptive concurrency control**.
   - Parallel crawler fleets across 20 GitHub Actions runner IPs partition deterministically in PostgreSQL via `ABS(hashtext(pin_id::text)::bigint) % $workerTotal = $workerIndex` (`shardModSql` in `src/lib/sql-guards.mjs`).
4. **Smart Velocity & Hydration Math (`src/lib/math.mjs`):**
   - `save_count` and `repin_count` are strictly independent metrics; NEVER copy `repin_count` or `LikeAction` into `save_count`.
   - Velocity calculations MUST distinguish three distinct baseline states:
     1. **Unhydrated Baseline (`save_count = NULL`, `is_hydrated = FALSE`):** No confirmed save count exists yet; when first hydrated, suppress initial backfill jump (`daily_save_velocity = 0`).
     2. **Explicitly Hydrated Organic Zero (`save_count = 0`, `is_hydrated = TRUE`):** Confirmed zero-save newborn pin; subsequent `0 -> small positive delta` growth represents **genuine organic newborn velocity** and MUST be computed as real daily velocity (never misclassified as an unhydrated stub via falsy checks).
     3. **Delayed Counter Hydration Spikes:** Anomalous jumps from stale or partial baselines (detected via `evaluateCanonicalHydrationRules` / `detectHydrationJump`) are suppressed to `0` so delayed platform backfills never poison velocity leaderboards.
   - `calculateDailyVelocity` strictly requires an options object (`{ currentSaves, baselineSaves, currentDate, baselineDate }`) normalized to UTC midnight calendar days; positional arguments throw `TypeError`. Preserve Pinterest's `10,000,001` (`10M+`) ceiling (`normalizeCeilingMetric`, `sanitizeCeilingDelta`, `sanitizeStoredCeilingDelta`) and keep Global 24h Pulse payloads `< 900 KiB` (`enforcePulsePayloadByteBudget`) with exact full-population KPI totals.
5. **Non-Negotiable `/domains` & `domain_intelligence_rollup` External Website Visibility Policy:**
   - Keep **100% of external websites visible** across `/domains`, `domain_intelligence_rollup`, `pae_sync_clean_domain()`, and domain dossiers — explicitly including `youtube.com`, `amazon.com`, `etsy.com`, `tiktok.com`, `facebook.com`, `instagram.com`, `amzn.to`, `bit.ly`, and all other external sites, marketplaces, social networks, and shortlinks.
   - Exclude **ONLY Pinterest's own internal hosts** (`pinterest.*`, `pinimg.*`, `pin.it`) via `isPinterestInternalDomain` and `PINTEREST_INTERNAL_DOMAIN_SQL_REGEX` (`src/modules/domains/domain-constants.mjs`).
   - NEVER filter out external social, video, affiliate, or marketplace domains. Guard all outbound WHOIS/RDAP/`ads.txt` probes with pinned-IP SSRF protection (`src/lib/net-guard.mjs`).

---

## 5. Pure-JS Frontend Assets & Mandatory Verification Gates

1. **Pure-JS Client Assets & SSR Hygiene (`src/ui/client-assets.mjs`, `public/pae-shell.js`):**
   - Every `src/ui/**-client-app.mjs` module exports pure JavaScript with **zero `<script>`/`</script>` HTML wrappers**, served at `/assets/js/<name>.js?v=<hash>` with `Cache-Control: public, max-age=31536000, immutable` and weak SHA-256 `ETag` (`W/"<sha256>"`) matching `/pae-shell.js`.
   - Preserve Light-Mode Bento defaults (`pa_theme`, `.dark` toggled on `document.documentElement` only), `Geist` + `JetBrains Mono` (`tabular-nums`), official Pinterest labels (`Impressions`, `Total audience`, `Creator Hub`, `10M+`), `window.apiFetch` / `window.safeApiFetch`, `window.PAE` helpers, and single-root elements inside every `<template x-if>`.
2. **Mandatory Verification Gates (Zero Source-Regex Lock Tests):**
   - **`node scripts/patch-postgres.mjs`:** Applies and verifies all 4 idempotent `postgres` patches (`nextWrite`, `closed`, `rollback`, `bindNonMutating`).
   - **`npm run check`:** Runs in sequence:
     1. `node scripts/check-syntax-and-templates.mjs` (Acorn syntax, pure-JS client assets, inline scripts, SSR DOM balance, single-root `<template x-if>`).
     2. `node scripts/check-module-dag.mjs` (`0` SCCs, `0` dead exports in `src/`, `0` non-literal dynamic `import(...)`, `0` raw `${...}::jsonb` or `(#>> '{}')::jsonb` violations in `src/` and `scripts/`, `0` `readFileSync`/`readFile` source-regex locks in `tests/`, `0` public-IPv4 dials in `tests/`, `0` retired table references).
     3. `npx eslint src/ scripts/ workers/ public/ tests/ --max-warnings=0`.
   - **`DATABASE_URL="" npm test`:** Runs all pure-behavioral test suites 100% offline with **ZERO** `fs.readFileSync` source-regex assertions and **ZERO** external network/DB dependencies.
   - **`PAE_REQUIRE_PG16=1 npm run test:pg16`:** Runs `tests/pg16/real-db-integration.mjs` against PostgreSQL 16 verifying `scripts/migrations/001_clean_schema.sql` single-baseline idempotency (`pass1.total === 1`, `pass2.applied === 0`), `chk_ws_settings_cookie_enc_v1`, `chk_ws_settings_cookie_health`, composite tenant FKs + `ON DELETE SET NULL (<col>)`, `jsonbParam` OID `3802` string preservation, and `resolveWorkspaceRawCookie` / `resolveActivePinterestCookie` DB-error rethrow with zero fallback on DB/decrypt failure or Workspaces `id >= 2`.

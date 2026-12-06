---
name: adversarial-forensic-audit
description: >-
  Systematic adversarial forensic audit runbook for inspecting code modifications, schema migrations, multi-workspace isolation, wire sanitization, and crawler/fleet logic in pin-arbitrage-engine.
---

# Adversarial Forensic Audit Skill (V6 Clean-Slate Architecture)

Exhaustive zero-trust checklist and verification runbook to catch tenant/ownership leaks, post-unlink orphan residue, pre-flight side-effect leaks, JSONB double-encoding, outbound wire-URL/XSS bypasses, hydration-velocity distortion, expression-index mismatches, circuit-breaker cross-contamination, and schema/workflow drift against the **V6 Clean-Slate Architecture**.

## When to Activate & Operating Modes
- **Execution Mode (Pre-Commit / Phase Gate):** Run before finishing any backend, crawler/fleet, SQL, Fastify v5 route, or UI/Alpine modification.
- **Read-Only Auditor / Verifier Mode (`/swarm` & Zero-Trust Reviews):**
  - **100% Read-Only:** Create, edit, format, stage, or delete `0` repository files and leave `0` temp files. Run runtime probes inline via stdin (`node --input-type=module -`) against loopback `127.0.0.1:0` or `app.inject()`.
  - **Hash Lock:** Capture SHA-256 of `git status --porcelain` and `git diff` before starting and re-verify byte-for-byte identity after all gates finish.

---

## 1. Mandatory Verification Gates & Byte/LOC Hygiene

Run sequentially and fail closed on any non-zero exit or warning:

```bash
node scripts/patch-postgres.mjs
npm run check
DATABASE_URL="" npm test
PAE_REQUIRE_PG16=1 npm run test:pg16
```

1. **`node scripts/patch-postgres.mjs` (run twice when auditing patches):** Confirms all 4 `postgres@3.4.9` patches (`nextWrite`, `closed`, `rollback`, `bindNonMutating`) apply idempotently (`already_patched` on pass 2).
2. **`npm run check`:**
   - `scripts/check-syntax-and-templates.mjs`: Acorn-parses 100% of `.mjs` across `src/`, `scripts/`, `workers/`, and `tests/` + `public/pae-shell.js` + `public/shell/*.js`; verifies every content-hashed client JS bundle in `src/ui/client-assets.mjs` (pure JS, `0` `<script>` wrappers, matching `/assets/js/<name>.js?v=<sha12>` refs); compiles inline `<script>` tags via `vm.Script`; verifies balanced `<main>`/`<div>` tags, Campaign Folders `Room 1` / `Room 5` / `VIEW A` / `VIEW B` hierarchy, and single-root `<template x-if>` across all rendered SSR DOM variants.
   - `scripts/check-module-dag.mjs`: Enforces `0` Tarjan SCC cycles, `0` missing relative imports, and `0` non-literal dynamic `import(...)` across `src/`, `scripts/`, and `workers/`; **`0` dead exports across BOTH `src/**/*.mjs` AND `scripts/**/*.mjs`**; `0` `readFileSync`/`readFile`/`node:fs` source-regex locks in `tests/`; `0` public-IPv4 dials in `tests/`; `0` retired table refs (`newborn_daily_anchors`, `newborn_rule_profiles`); `0` raw `${...}::jsonb` casts or `(#>> '{}')::jsonb` unwraps; `0` files `>= 500 LOC`; `0` CRLF; `0` BOM.
   - `npm run lint`: `npx eslint src/ scripts/ workers/ public/ tests/ --max-warnings=0` (`0` errors, `0` warnings).
3. **`DATABASE_URL="" npm test`:** Runs all pure-behavioral test suites 100% offline (`0` external DB/network calls).
4. **`PAE_REQUIRE_PG16=1 npm run test:pg16`:** Against live PostgreSQL 16, verifies `001_clean_schema.sql` single-baseline idempotency (`pass1.total === 1`, `pass2.applied === 0`, `--force` `applied === 1`, post-force `applied === 0`), all **36** canonical tables, absence of retired objects/columns (`newborn_rule_profiles`, `newborn_daily_anchors`, `tracked_keywords.avg_daily_velocity`, `competitor_profiles.source_folder_id`), `enc:v1:` + key rotation, composite FKs + `ON DELETE SET NULL (<col>)`, `jsonbParam` OID `3802`, DB-error rethrow, `runInTx`/`runInSavepoint`, advisory locks, Dual-SERP constraints, and workspace-scoped domain rollup. *(Offline without local PG16: run `DATABASE_URL="" NODE_ENV="" node --test tests/pg16/real-db-integration.mjs` to verify clean import/syntax load and `# SKIP` `exit 0`.)*
5. **Dual `< 500 LOC`, LF-Only & Dependency Hygiene:**
   - Every first-party `.mjs`/`.js` file in `src/**`, `scripts/**`, `public/**` (excl. `vendor`), `workers/**` (excl. `wake-shield`), and `tests/**` MUST be `< 500 LOC` (target `< 485 LOC`) under **both** `\n` byte count and `split('\n').length`.
   - Enforce **`0` `\r` (`0x0d` CRLF) bytes** and **`0` UTF-8 BOMs** across all touched files, `0` stray/scratch files, and runtime `package.json` `dependencies` strictly `["fastify", "postgres", "undici"]`.

---

## 2. The 9-Point V6 Forensic Audit Checklist

### Checklist 1: Canonical 36-Table PG16 Schema, Expression-Index Parity & HOT Hygiene
- [ ] Confirm `scripts/migrations/` contains **ONLY** `001_clean_schema.sql` — LF-only (`0` `\r` bytes), `0` manual `BEGIN;`/`COMMIT;`, `0` `CREATE INDEX CONCURRENTLY`, `0` redundant post-CREATE `ALTER TABLE` legacy patches, 4 functions (`pae_sync_clean_domain`, `pae_sync_canonical_keyword`, `trg_normalize_pinned_domain`, `pae_extract_annotation_tags`), 3 triggers, and pre-DDL retirement handled solely by `scripts/lib/migrate-cleanup.mjs`.
- [ ] Verify SQL queries target only the **36 canonical tables**:
  - *Shared Catalog, Facts & Telemetry (9):* `universal_master_pins` (`pin_id ~ '^[0-9]{10,30}$'`, non-unique partial `idx_ump_image_signature`, authoritative `pae_sync_clean_domain()` unifying `clean_domain` + `is_linkless`), `pins_daily_metrics` (`(pin_id, recorded_date)` PK, generated `snapshot_date`, `is_hydrated`), `tracked_keywords` (pure canonical keyword + taxonomy cache), `competitor_profiles` (pure Pinterest telemetry), `competitor_boards`, `competitor_board_pins`, `competitor_history_snapshots`, `domain_facts` (PK `(domain)` only — WHOIS/RDAP/`ads.txt` enrichment), and `trends_cache`.
  - *Migrations, Workspaces & Settings (3):* `schema_migrations`, `workspaces` (Default `id = 1` + `setval`), `workspace_settings` (`max_pin_age_days = 30`, `min_repin_count = 20`, `min_save_count = 0`, `default_serp_top_n = 25`, `auto_track_serp_creators = TRUE`, `default_newborn_cadence_days = 10 CHECK IN (0, 7, 10, 14, 30)`, `watchlist_sweep_interval_days IN (7, 14, 21, 30)`, `execution_mode = 'fleet'`, `pinterest_cookie_enc`, 5-state `cookie_health`, `extraction_targets` with `related_pins.enabled = false`, `pin_graph_rules`, `newborn_settings`, `expansion_rules`).
  - *Workspace Keywords, Folders, Dual-SERP & Expansion (8):* `workspace_keywords` (`PK(workspace_id, keyword_id)`), `keyword_folders` (`serp_top_n` nullable `5..100`, `serp_crawl_enabled`, `newborn_crawl_enabled` default `TRUE`, `newborn_cadence_days`, `newborn_last_hunted_at`, `newborn_next_hunt_at`, `auto_track_serp_creators` nullable override, `velocity_tracking_enabled`, `pin_graph_rules`, `metadata`), `keyword_folder_items` (includes per-keyword Newborn re-hunt cadence/empty-cycle tracking), `keyword_serp_positions` (`PK(workspace_id, keyword_id, pin_id)`, Dual-SERP `Auth` + `Guest` + `guest_seen_count` + generated `serp_presence` + `Displaced Vault` constraints), `keyword_serp_guest_unresolved` (`PK(workspace_id, keyword_id, image_signature)`), `keyword_serp_promoted_pins` (`PK(workspace_id, keyword_id, ad_identity_key)`), `keyword_ignored_pins`, `keyword_expansions` (`hop_depth BETWEEN 0 AND 2`, 11 `source_type`s, 4 `routing_status`es).
  - *Workspace Domains, Watchlist & Campaign Tracking (8):* `domain_intelligence_rollup` (`PK(workspace_id, domain)` only, `catalog_only_pins`, `daily_saves_velocity`, nullable `pins_per_url`), `competitor_seed_pins`, `folder_competitor_items`, `folder_pinned_domains`, `workspace_watchlist` (`sweep_mode IN ('metrics_only', 'full_sweep')`, `is_paused`, `last_swept_at`, `next_sweep_at`), `campaign_tracked_pins` (`source_type` strictly `('search', 'newborn', 'related')`), `campaign_pin_graph_seeds`, `workspace_creator_tracked_pins` (`(workspace_id, competitor_id, pin_id)` PK, `enrollment_source IN ('manual_filter', 'auto_serp', 'auto_newborn')`).
  - *Graph & Newborn Overlay (8):* `cluster_seeds` (PK only), `candidate_graph_nodes` (`age_days` default `NULL`, `idx_cgn_seed_extracted`), `cluster_arbitrage_metrics`, `pin_visual_search_cache` (`PK(workspace_id, pin_id)`), `newborn_keyword_clusters`, `newborn_runs` (supports `'scheduled_rehunt'`, zero `profile_id`), `workspace_newborn_pins` (zero `profile_id`, `idx_wnp_ws_discarded`), `newborn_run_candidates`.
- [ ] Confirm **`0` materialized views** and **`0` runtime references to retired objects/columns**: `newborn_rule_profiles`, `workspace_settings.rule_profiles`, `newborn_runs.profile_id`, `workspace_newborn_pins.profile_id`, `tracked_keywords.{avg_daily_velocity,target_pin_count,refresh_interval_hours,crawl_pages_limit,inspection_mode,last_crawled_at,top_pin_*,is_active,tags,popular_pins,crawl_lease_*}`, `competitor_profiles.{tracking_mode,custom_label,source_folder_id,is_active,tags,account_type,last_harvest_metadata}`, `app_settings`, `newborn_candidates`, `newborn_rookie_accounts`, `keyword_guided_capsules`, `seed_guided_search_capsules`, `newborn_daily_anchors`, `newborn_candidate_snapshots`, `pae_decode_html_entities`, `pa_topic_clusters_page`, `domain_intelligence_rollup.ad_provider`, `universal_master_pins.{first_saved_at,last_resaved_at}`.
- [ ] **HOT Hygiene & Exact Modulo-20 Index Parity:** Preserve `fillfactor = 80` (`85` on `campaign_tracked_pins` & `newborn_run_candidates`), PK-only on `domain_facts`, `domain_intelligence_rollup`, & `cluster_seeds`, and `0` secondary indexes on volatile counters/leases. Verify `shardModSql` emits `% 20 = wIdx` (when `wTotal === 20`) or `% 20 = ANY(buckets::bigint[])` (when `2 <= wTotal < 20`) matching `idx_{ump,ksp,cbp}_hashtext_mod20`, `idx_ctp_active_mod20`, `idx_wnp_active_mod20`, and `idx_wctp_active_mod20`, and run `LATERAL` subqueries **after** `LIMIT/OFFSET` pagination CTEs.

### Checklist 2: Mandatory `jsonbParam(sqlOrTx, val)` Discipline, PG16 Null-Type Safety & Batch Ordering
- [ ] Verify every dynamic JSONB bind in `src/`, `scripts/`, and `workers/` calls `jsonbParam(sqlOrTx, value)` with the **un-stringified** JS object/array — NEVER `JSON.stringify(x)` and **NEVER passing root `sql` instead of `tx` inside `runInTx(sql, async (tx) => ...)` / `sql.begin(...)`**.
- [ ] Confirm `0` interpolated `${...}::jsonb` casts and `0` `(#>> '{}')::jsonb` double-encoding unwraps exist in `src/`, `scripts/`, or `workers/`.
- [ ] Confirm `src/db/client.mjs` binds `types.json` to OID `3802` (`from: [114, 3802]`), preserves `"true"`, `"null"`, `"12345"`, `"900000000000000001"` as JSONB strings while stripping `\u0000`/lone surrogates via `sanitizeForJsonb`, and `bindNonMutating` prevents `Bind` parameter mutation across retries.
- [ ] Never bind untyped `null` directly into `|| ${...}` or `jsonb_array_length(${...})`; deduplicate every `jsonb_to_recordset` batch by conflict target, sort deterministically to prevent `SQLSTATE 21000` / `40P01`, and upsert `universal_master_pins` **before** child FK tables.

### Checklist 3: 100% Symmetric Multi-Workspace Ownership (`WS1 === WSN`), Pre-Flight Ordering & Orphan Lifecycle
- [ ] Verify **ZERO `Workspace 1` special cases** exist anywhere: zero `DEFAULT 1` on `workspace_id`, zero `preserveUngroupedWs1Keyword`, zero `preserveUnownedWs1CreatorIfNeeded`, zero `allowDefaultUnowned: wid === 1`, zero `wid > 1` bypasses in orphan reaping, zero `env.PINTEREST_COOKIE` / `runtimeCookie` fallbacks.
- [ ] Verify workspace-scoped tables enforce composite `(..., workspace_id)` FKs (`SQLSTATE 23503`) with column-list **`ON DELETE SET NULL (<col>)`** on nullable parent FKs (`added_from_folder_id`, `folder_id`, `cluster_id`, `first_run_id`, `last_run_id`).
- [ ] **Creator Ownership SSOT (`src/modules/workspaces/ownership-sql.mjs`):** All creator ownership checks use the 3 canonical workspace link tables (`folder_competitor_items`, `workspace_watchlist`, `workspace_creator_tracked_pins`) — never a global column on `competitor_profiles`.
- [ ] **Upfront Strict ID Validation & Pre-Flight Ordering:** Parse all entity IDs via `parseStrictPositiveInt` / `parseStrictPositiveIntList` (`400` on invalid), assert workspace ownership (`404` on foreign/mixed batches), validate campaign flags (`409`) and `GITHUB_TOKEN` (`503`) BEFORE side-effects or circuit-breaker checks.
- [ ] **Symmetric Atomic Orphan Reaping & Workspace-Scoped Cache Invalidation:** Unlink/delete paths across ALL workspaces (`wid >= 1`) reap unowned `tracked_keywords` / `competitor_profiles` inside `runInTx` only when zero workspaces still reference them. `invalidateEdgeCache` MUST scope bare prefixes to the active workspace (`ws:${wid}:`) without evicting sibling tenants. Reject deleting Default Workspace (`id = 1`) or the last workspace.

### Checklist 4: Execution Architecture (`Zero-VPS-Egress`), Workflow Contracts, Isolated Host Breakers & Two-Zone Transport
- [ ] **`Zero-VPS-Egress` Boundary & Server-Authenticated Periodic Re-Hunt:** Default `execution_mode = 'fleet'`. Confirm heavy crawl/harvest/sync routes dispatch GitHub Actions (`200`/`202`) or fail closed (`503 GITHUB_TOKEN_MISSING`) with `0` direct VPS-to-Pinterest HTTP calls unless internal/test `execution_mode: 'direct'`. Confirm periodic Newborn re-hunts use an authenticated server PAT endpoint rather than recursive GHA `GITHUB_TOKEN` dispatches, and `Related Pins` has zero scheduled cron (`enabled = false` by default).
- [ ] **4 Isolated Host Circuit Breakers (`src/lib/circuit-breaker.mjs` + `src/http/circuit-breaker-guard.mjs`):** Verify `www`, `pidgets`, `trends`, and `api` breakers stay strictly isolated (e.g., `trends.pinterest.com` routes check `'trends'`, never `'www'`; `CircuitBreakerOpenError` on one host never cross-trips `'www'`), and `trip(reason, cooldownMs)` strictly clamps to `maxCooldownMs`.
- [ ] **Workflow Dispatch Contracts (`src/http/github-workflow.mjs` & `.github/workflows/*.yml`):** Validate choice inputs (`400`), pass only declared workflow inputs (`<= 10` keys; zero `'profile'` input), forward `workspace_id`, and keep `newborn-hunter.yml` / `related-pins-crawler.yml` free of unauthorized cron schedules.
- [ ] **Two-Zone Pinterest Transport (`client-transport.mjs`, `cookie-router.mjs`):** Normalize headers case-insensitively before stripping cookies/CSRF on `ZONE_ZERO_COOKIE`. In `ZONE_AUTH_SESSION`, `401`/`412` degrade gracefully to guest mode without tripping IP-ban host circuit breakers.
- [ ] **Legacy `InstaBox` / `Wake-Shield` Coexistence Boundary:** Do not add any new `InstaBox` or `Wake-Shield` imports/dependencies in `src/**`.

### Checklist 5: Symmetric Vault Cryptography, DB-Error Rethrow, 5-State `cookie_health` & Native Dual Auth Gate
- [ ] Verify `resolveWorkspaceRawCookie` catches ONLY the 5 crypto/secret error codes (`SECRET_DECRYPT_FAILED`, `UNENCRYPTED_SECRET_REJECTED`, `COOKIE_ENCRYPTION_KEY_MISSING`, `INVALID_ENCRYPTION_KEY`, `INVALID_SECRET_CHARS`) and **rethrows all non-crypto PostgreSQL/transport errors**. Confirm `resolveActivePinterestCookie` has **ZERO fallback to `env.PINTEREST_COOKIE` or `runtimeCookie` on ANY workspace (WS1 or WSN)**.
- [ ] Verify strict `enc:v1:` AES-256-GCM storage (`chk_ws_settings_cookie_enc_v1`, AAD `workspace:${workspaceId}:pinterest_cookie`, `COOKIE_ENCRYPTION_KEY_PREV` rotation, `503` on missing key write, `500` on non-`enc:v1:` read, `400 CLIENT_COOKIE_FORBIDDEN`), and confirm `GET /api/workspaces/cookie` emits `Cache-Control: no-store`, propagates DB errors, and never leaks cookie values/prefixes.
- [ ] Verify Native Fastify v5 Dual Auth Gate (`src/http/auth-gate.mjs`), `TRUSTED_PROXY_CIDRS`, `redactSecrets` on error payloads, and guaranteed JSON `404` on unknown `/api/*` paths (`src/routes/pages.mjs`).

### Checklist 6: Outbound Wire Sanitization (`L0`), HTML Entities, Fastify Schemas & Zero-`x-html` UI Safety
- [ ] **Canonical `L0` Wire Sanitizer (`src/domain/wire-sanitizer.mjs`):** Pure `L0` leaf importing ONLY `./normalizers.mjs`. Confirm single-pass `decodeHtmlEntities` runs before URL validation rejecting XSS/open-redirect vectors (`javascript:`, `&#106;avascript:`, `data:`, `vbscript:`, `//evil.com`, `/\evil.com`), while cleanly promoting `//*.pinterest.*` & `//*.pinimg.*` AND preserving official Pinterest `/ideas/...` taxonomy URLs inside `seo_breadcrumbs` / `seo_breadcrumb_links` / `ideas_pivots`.
- [ ] **Key-Aware URL Policy & Type-Preserving `sanitizeWireMetadata`:** Confirm `DEST_URL_KEY_RE` and non-`ALLOW_REL_URL_KEY_RE` keys reject relative paths, `ALLOW_REL_URL_KEY_RE` Pinterest path keys allow clean `/` paths, `depth < 6`, `Date` -> `.toISOString()`, and outbound endpoints sanitize cleanly.
- [ ] **Fastify Schemas & Zero-`x-html` Frontend Hygiene:** Confirm schemas set `additionalProperties: true` and nullable union types, with **`0` `x-html` and `0` `innerHTML`** across `src/ui/**` and `public/**`.

### Checklist 7: Smart Velocity Math, Authoritative Linkless/Signature Normalization & `0/0` Creator Rules
- [ ] Confirm `save_count` and `repin_count` stay strictly independent (no monotonic `GREATEST` ratchet on `save_count`/`repin_count`), tracing all 3 baseline states (`NULL`/`FALSE`, `0`/`TRUE`, delayed hydration spike suppression) and `10,000,001` (`10M+`) ceiling.
- [ ] Verify `extractImageSignature` falls back to parsing `image_url` (`/[0-9a-f]{32}\.[a-z0-9]+$/`), `batch-writer.mjs` persists `image_signature` on `ON CONFLICT`, `pae_sync_clean_domain()` + `ingest-normalizer.mjs` unify `clean_domain` + `is_linkless` cleanly (no one-way `OR` ratchet blocking real URL updates), and `'ORGANIC_PIN'` is retired from `VALID_UPLOAD_PROVENANCE`.
- [ ] Verify `isDeadZeroOrOneCreator` / `pruneDeadZeroOneCreators` excludes/purges synced `(0, 0)` and `(1, 1)` creator accounts from creator/watchlist tracking while **strictly preserving their pins**, and `auto_track_serp_creators` defaults to `TRUE` enrolling non-zero SERP creators strictly in `metrics_only` mode.

### Checklist 8: Non-Negotiable External `/domains` Visibility Policy & Pinned-IP SSRF Defense
- [ ] Verify **100% of external websites** remain visible across `/domains`, `domain_facts`, `domain_intelligence_rollup (workspace_id, domain)`, `pae_sync_clean_domain()`, and domain dossiers — explicitly including `youtube.com`, `amazon.com`, `etsy.com`, `tiktok.com`, `facebook.com`, `instagram.com`, `amzn.to`, and `bit.ly`.
- [ ] Verify **ONLY Pinterest internal hosts** (`pinterest.*`, `pinimg.*`, `pin.it`) are excluded via `isPinterestInternalDomain` and `PINTEREST_INTERNAL_DOMAIN_SQL_REGEX`, `catalog_only_pins` are separated, third-party repins (`is_repin = TRUE`) are excluded from domain rollups, and outbound WHOIS/RDAP/`ads.txt` requests enforce pinned-IP SSRF protection (`src/lib/net-guard.mjs`).

### Checklist 9: Layered 0-SCC DAG, High-Speed Transport & Transaction/Catch Hygiene
- [ ] Confirm strict acyclic layer hierarchy (`L0 -> L1 -> L2 -> L3 -> L4 -> L5 -> L6`) with 50-pin `Pidgets`-first zero-cookie batch hydration and dynamic modulo-20 bucket sharding (`shardModSql`).
- [ ] Confirm every variable referenced in `finally` is hoisted with `let` before `try`, batch phases share one outer UTC date (`todayUtcIso`), and dynamic `LIKE`/`ILIKE` queries use `escapeSqlWildcards()` + `ESCAPE '\\'`.
- [ ] Confirm `0` `.catch(() => [])` / `.catch(() => {})` handlers silently swallow SQL syntax, missing-column, FK/CHECK constraint (`23503`/`23514`), or connection errors, and verify non-idempotent multi-step writes execute inside `runInTx` / `runInSavepoint` / `attachTransactionBridge`.

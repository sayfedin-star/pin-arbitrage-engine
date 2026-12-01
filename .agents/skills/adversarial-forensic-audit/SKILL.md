---
name: adversarial-forensic-audit
description: >-
  Systematic adversarial forensic audit runbook for inspecting code modifications, schema migrations, and crawler logic in pin-arbitrage-engine.
---

# Adversarial Forensic Audit Skill

This skill provides an exhaustive, adversarial checklist and automated verification runbook to catch second-order bugs, tenant leaks, JSONB double-encoding regressions, NaN poisoning, hydration-velocity distortion, and schema drift against the **Clean-Slate Target Architecture** (`scripts/migrations/001_clean_schema.sql`, Native Fastify v5, `jsonbParam`, and High-Speed Pidgets).

## When to Activate This Skill
- Before completing substantial code edits, phase gates, or preparing a PR/commit.
- After modifying crawlers, `PinRepository.ingestPinsBatch`, PostgreSQL queries/migrations, workspace/auth/cookie code, or Fastify v5 route plugins.
- Whenever a change touches data shapes, JSONB binding, velocity/hydration semantics (`NULL` vs hydrated `0`), or multi-workspace scoping.

---

## 1. Automated Verification Gates

Always run the full verification stack and never proceed if any gate fails:

```bash
node scripts/patch-postgres.mjs
npm run check
DATABASE_URL="" npm test
PAE_REQUIRE_PG16=1 npm run test:pg16
```

- **`node scripts/patch-postgres.mjs`** (run twice when auditing patches): confirms all 4 `node_modules/postgres` patches (`nextWrite`, `closed`, `rollback`, `bindNonMutating`) are applied and idempotent (`already_patched` on the second pass).
- **`npm run check`**: runs `check-syntax-and-templates.mjs` (Acorn syntax, pure-JS client bundles with zero `<script>` wrappers, inline scripts, DOM balance, single-root `<template x-if>`), `check-module-dag.mjs` (`0` SCCs, `0` dead exports in `src/`, `0` non-literal dynamic `import(...)`, `0` raw `${...}::jsonb` or `(#>> '{}')::jsonb` violations in `src/` and `scripts/`, `0` `readFileSync` source-regex locks in `tests/`, `0` public-IPv4 dials in `tests/`), and `eslint --max-warnings=0`.
- **`DATABASE_URL="" npm test`**: runs all pure-behavioral test suites 100% offline with zero external DB/network dependencies and zero `readFileSync` source-regex locks.
- **`PAE_REQUIRE_PG16=1 npm run test:pg16`**: verifies real PostgreSQL 16 migration idempotency (`001_clean_schema.sql`), `chk_ws_settings_cookie_enc_v1`, `chk_ws_settings_cookie_health`, composite tenant FKs (`ON DELETE SET NULL (<col>)`), `jsonbParam` OID `3802` preservation, and DB-error rethrow behavior.

---

## 2. The 8-Point Clean-Slate Forensic Audit Checklist

### Checklist 1: Single Clean-Slate Schema (`scripts/migrations/001_clean_schema.sql`) & HOT Hygiene
- [ ] Confirm `scripts/migrations/` contains ONLY `001_clean_schema.sql`, with **LF-only (`\n`)** line endings (zero `\r` bytes), zero manual `BEGIN;`/`COMMIT;`, zero `CREATE INDEX CONCURRENTLY`, and 100% idempotency (`pass1.total === 1`, `pass2.applied === 0`).
- [ ] Verify queries target the **32 canonical clean-slate tables**:
  - Core Catalog & Metrics: `universal_master_pins` (`pin_id ~ '^[0-9]{10,30}$'`), `pins_daily_metrics` (`(pin_id, recorded_date)` PK, `snapshot_date`, `is_hydrated`), `keyword_serp_positions`, `competitor_board_pins`, `domain_intelligence_rollup`.
  - Workspaces & Settings: `schema_migrations`, `workspaces` (Default Workspace `id = 1` + `setval`), `workspace_settings` (`default_serp_top_n = 20`, 5-state `cookie_health`, `enc:v1:` constraint).
  - Keywords, Folders & Expansion: `keyword_folders`, `tracked_keywords`, `keyword_folder_items`, `keyword_ignored_pins`, `keyword_expansions` (`hop_depth BETWEEN 0 AND 2`), `trends_cache`.
  - Creators & Campaigns: `competitor_profiles`, `competitor_boards`, `competitor_history_snapshots`, `competitor_seed_pins`, `folder_competitor_items`, `folder_pinned_domains`, `workspace_watchlist`, `campaign_tracked_pins`, `campaign_pin_graph_seeds`.
  - Graph & Newborn Overlay: `cluster_seeds`, `candidate_graph_nodes`, `cluster_arbitrage_metrics`, `pin_visual_search_cache`, `newborn_rule_profiles`, `newborn_keyword_clusters`, `newborn_runs`, `workspace_newborn_pins` (31-column lean overlay), `newborn_run_candidates`.
- [ ] Confirm **0 materialized views** exist (`CREATE MATERIALIZED VIEW` / `REFRESH MATERIALIZED VIEW` strictly forbidden) and zero references remain to permanently dropped objects/columns: `pae_decode_html_entities`, `newborn_daily_anchors`, `newborn_candidate_snapshots`, `domain_intelligence_rollup.ad_provider`, `competitor_profiles.last_harvest_metadata`, `universal_master_pins.first_saved_at`, `universal_master_pins.last_resaved_at`.
- [ ] Confirm new features never write to temporary tables fenced inside `-- === TRANSITIONAL PHASE-4 DROP BLOCK ===`.
- [ ] Confirm `fillfactor = 80` is preserved on high-churn tables and zero secondary indexes are added on volatile counters or lease columns (`save_count`, `daily_save_velocity`, `last_scraped_at`, `updated_at`, `crawl_lease_until`). Confirm `domain_intelligence_rollup` keeps `PRIMARY KEY (domain)` only.

### Checklist 2: Mandatory `jsonbParam(sql, val)` Discipline & PG16 Null-Type Safety
- [ ] Verify every dynamic JSONB bind in `src/` and `scripts/` calls `jsonbParam(sqlOrTx, value)` with the **un-stringified** JS object/array (NEVER `jsonbParam(sql, JSON.stringify(x))` and NEVER passing `sql` instead of `tx` inside a transaction).
- [ ] Confirm zero interpolated `${...}::jsonb` parameter casts and zero `(#>> '{}')::jsonb` double-encoded JSONB string unwrapping exist anywhere in `src/` or `scripts/`. Static SQL literals like `'{}'::jsonb` and `'[]'::jsonb` remain valid.
- [ ] Confirm `src/db/client.mjs` binds `types.json` to OID `3802` (`from: [114, 3802]`), preserves `"true"`, `"null"`, `"12345"`, `"900000000000000001"` as JSONB strings while stripping `\u0000`/lone surrogates via `sanitizeForJsonb`, and `scripts/patch-postgres.mjs` Patch 4 (`bindNonMutating`) prevents `Bind` from mutating `parameters[i]` across retries.
- [ ] Check PG16 null-type safety: never bind untyped `null` directly into `|| ${...}` or `jsonb_array_length(${...})`; wrap optional JSONB branches in `CASE WHEN` passing typed `jsonbParam(tx, val ?? {})` / `jsonbParam(tx, val ?? [])`.
- [ ] Confirm every `jsonb_to_recordset` batch upsert deduplicates in-memory by conflict key and sorts deterministically (`ORDER BY pin_id ASC`, `(keyword_id, pin_id)`, or `competitor_id ASC`) to prevent `SQLSTATE 21000` and `40P01`.

### Checklist 3: Multi-Workspace Tenant Isolation, Composite FKs & `/api/workspaces/*`
- [ ] Verify every workspace-scoped table enforces composite `(..., workspace_id)` foreign keys rejecting cross-workspace references (`SQLSTATE 23503`), using PostgreSQL column-list **`ON DELETE SET NULL (<col>)`** on nullable parent links so `workspace_id NOT NULL` stays intact.
- [ ] Verify strict tenant scoping on `workspace_settings` (`qualification_rules`, `keyword_settings`, `expansion_rules`, `creator_settings`, `newborn_settings`), `folder_competitor_items.qualification_rules` (returning `404` on foreign workspace membership checks without mutating global `competitor_profiles.metadata`), `competitor_seed_pins (workspace_id, competitor_id, pin_id)`, `keyword_ignored_pins (workspace_id, keyword_id, pin_id)`, `workspace_newborn_pins (workspace_id, pin_id)`, and `keyword_expansions`.
- [ ] Verify `/api/workspaces/*` endpoints enforce workspace ownership, reject deleting Default Workspace (`id = 1` / `is_default = TRUE`) or the last workspace, and scope deletes/unlinks strictly by `workspace_id`.

### Checklist 4: Vault Cryptography, DB-Error Rethrow, 5-State `cookie_health` & Native Auth Gate
- [ ] Verify `resolveWorkspaceRawCookie` catches ONLY the 5 explicit crypto/secret error codes (`SECRET_DECRYPT_FAILED`, `UNENCRYPTED_SECRET_REJECTED`, `COOKIE_ENCRYPTION_KEY_MISSING`, `INVALID_ENCRYPTION_KEY`, `INVALID_SECRET_CHARS`) and **RETHROWS all non-crypto PostgreSQL/transport errors**. Confirm `resolveActivePinterestCookie` enforces **zero fallback to `process.env.PINTEREST_COOKIE` or `runtimeCookie` on DB/transport errors or decryption failures (`decrypt_failed`), and zero env/WS1 fallback on Workspaces `id >= 2` even when empty**; Workspace 1 permits `runtimeCookie` / `env.PINTEREST_COOKIE` fallback **strictly when the DB query succeeds and its vault row is genuinely empty**, surfacing `cookie_health: 'untested'`.
- [ ] Verify `GET /api/workspaces/cookie` does NOT swallow DB errors with `.catch(() => ...)`, accurately reports the 5-state `cookie_health` (`missing`, `untested`, `valid`, `expired`, `decrypt_failed` — returning `'untested'` when Workspace 1 resolves via empty-vault env fallback), `cookie_checked_at`, and `cookie_last_error`, emits `Cache-Control: no-store`, and never leaks cookie values or prefixes.
- [ ] Verify strict `enc:v1:` AES-256-GCM encryption (`chk_ws_settings_cookie_enc_v1`, AAD `workspace:${workspaceId}:pinterest_cookie`, `503` when key missing on write, `500` on non-`enc:v1:` read, `400 CLIENT_COOKIE_FORBIDDEN` on client-supplied cookies).
- [ ] Verify Two-Zone routing (`cookie-router.mjs`): `ZONE_AUTH_SESSION` (`412`/`401` degrade gracefully without tripping host circuit breakers) vs `ZONE_ZERO_COOKIE` (strict `_auth=0`, stripping all cookies/CSRF headers on `Pidgets`, `PinResource`, SSR `/pin/{id}/`, `UserResource`, `InterestResource`, `trends.pinterest.com`).
- [ ] Verify Native Fastify v5 Dual Auth Gate (`src/http/auth-gate.mjs`): `pae_session` (`HttpOnly; Secure; SameSite=Strict`) + PIN login + same-origin CSRF for browsers; constant-time `x-api-key`/`Bearer` for CI/fleets (rejecting `?api_key=`/`?key=`, failing closed `503` if secret missing); explicit `TRUSTED_PROXY_CIDRS`; no new dependencies on deprecated `Wake-Shield` or `InstaBox` glue.

### Checklist 5: Smart Velocity Math — Organic `0`-Save (`is_hydrated = TRUE`) vs Unhydrated `NULL` vs Hydration Spikes
- [ ] Confirm `save_count` and `repin_count` remain strictly independent; never copy `repin_count` or `LikeAction` into `save_count`.
- [ ] Trace all three baseline states in `src/lib/math.mjs`, `PinRepository.ingestPinsBatch`, and `pins_daily_metrics`:
  1. **Unhydrated (`save_count = NULL`, `is_hydrated = FALSE`):** First subsequent hydration suppresses initial jump (`daily_save_velocity = 0`).
  2. **Explicitly Hydrated Organic `0` (`save_count = 0`, `is_hydrated = TRUE`):** Subsequent `0 -> small positive delta` computes genuine organic newborn velocity and is NEVER misclassified via falsy checks (`!prevSaves`, `prevSaves || null`) as an unhydrated stub.
  3. **Delayed Counter Hydration Spikes:** Anomalous jumps from stale/partial baselines are suppressed to `0` by `evaluateCanonicalHydrationRules` / `detectHydrationJump`.
- [ ] Verify `calculateDailyVelocity` is always called with an options object (`{ currentSaves, baselineSaves, currentDate, baselineDate }`) using UTC midnight-normalized dates, `10,000,001` (`10M+`) ceiling helpers are respected, and lookup maps (`baselineMap.get(...)`) unpack numeric fields safely without producing `NaN`.
- [ ] Verify Top-20 SERP (`default_serp_top_n = 20`) + Keyword Newborn dual capture paths preserve clean Day-1 -> Day-2 state transitions without monotonic `GREATEST` ratchets blocking legitimate velocity updates on `save_count`/`repin_count`.

### Checklist 6: Non-Negotiable External `/domains` Visibility Policy & SSRF Defense
- [ ] Verify **100% of external websites** stay visible across `/domains`, `domain_intelligence_rollup`, `pae_sync_clean_domain()`, and domain dossiers — explicitly including `youtube.com`, `amazon.com`, `etsy.com`, `tiktok.com`, `facebook.com`, `instagram.com`, `amzn.to`, and `bit.ly`.
- [ ] Verify **ONLY Pinterest internal domains** (`pinterest.*`, `pinimg.*`, `pin.it`) are excluded via `isPinterestInternalDomain` and `PINTEREST_INTERNAL_DOMAIN_SQL_REGEX` (`src/modules/domains/domain-constants.mjs`). Reject any third-party social, video, affiliate, or marketplace blocklist.
- [ ] Verify outbound WHOIS/RDAP/`ads.txt` requests enforce pinned-IP SSRF protection via `src/lib/net-guard.mjs`.

### Checklist 7: 0-SCC `< 500 LOC` Modular Hygiene & High-Speed Transport Resilience
- [ ] Confirm strict layered DAG boundaries (`L0` Pure Leaves -> `L1` Infra + `auth-gate.mjs` -> `L2` Pinterest Core/Breakers/AIMD/Signals -> `L3` Workspaces/Repos/`cookie-router` -> `L4a/b/c` Domain Services -> `L5a..f` Pure-JS UI Mixins/SSR/Native Route Plugins -> `L6a/b` CLI Fleets/Entrypoints) with `0` SCCs, `0` dead exports in `src/`, and `< 500 LOC` cohesive module hygiene on authored/refactored files.
- [ ] Confirm 50-pin `Pidgets`-first zero-cookie batch hydration, per-origin `undici.Pool`, 4 isolated host circuit breakers, AIMD concurrency control, and 20-worker deterministic partitioning (`ABS(hashtext(pin_id::text)::bigint) % 20` matching `idx_*_hashtext_mod20`).
- [ ] Confirm pure-JS client bundles (`src/ui/**-client-app.mjs`) contain zero `<script>` HTML wrappers and Fastify routes register clean `fast-json-stringify` response schemas.

### Checklist 8: Scope Hoisting, Non-Replayable Writes & Catch-Swallow Inspection
- [ ] Inspect every variable referenced inside `finally` blocks: confirm it is hoisted with `let` before `try`.
- [ ] Inspect outer-scope UTC day boundaries (`todayUtcIso`, `todayIso`) so batch upserts across phases share one consistent UTC date.
- [ ] Inspect all `.catch(...)` handlers: confirm zero `.catch(() => [])` or `.catch(() => {})` silently swallows SQL syntax, missing-column, constraint, or DB connection errors.
- [ ] Verify non-idempotent write transactions run through `runInTx` / `attachTransactionBridge` (`enteredCallback` guard prevents replaying partial writes), dynamic `LIKE`/`ILIKE` filters use `escapeSqlWildcards()` + `ESCAPE '\\'`, and `tests/` contain zero `fs.readFileSync` source-regex locks.

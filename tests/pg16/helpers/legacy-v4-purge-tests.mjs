/**
 * tests/pg16/helpers/legacy-v4-purge-tests.mjs
 *
 * Live PostgreSQL 16 integration proof for P0-1 & P1-2:
 * Seeds a realistic legacy V4 database (`schema_migrations` with `001/baseline_schema` + `029`,
 * old `universal_master_pins` lacking `root_pin_id`, `newborn_candidates`,
 * `newborn_candidate_snapshots`, `mv_pulse_24h_summary`, `pae_decode_html_entities`,
 * legacy `workspace_settings` lacking V5 cookie columns, and dummy V4 rows), then executes
 * the exact `ci.yml` Job 3 sequence:
 *   1. `encryptWorkspaceCookies` (must never crash on legacy V4 schema)
 *   2. `runMigrations` (atomic V4 clean-slate purge + pure `001_clean_schema.sql` rebuild)
 *   3. `runMigrations` (2nd pass 0ms idempotent no-op)
 *   4. `runMigrations({ force: true })` (preserves live V5 data & guarded DDL succeeds)
 */

import assert from 'node:assert/strict';

import { encryptWorkspaceCookies } from '../../../scripts/encrypt-workspace-cookies.mjs';
import { CANONICAL_V6_MIGRATIONS, getCanonicalV6Migrations } from '../../../scripts/lib/migrate-cleanup.mjs';
import { runMigrations } from '../../../scripts/migrate.mjs';
import { runTelemetryRetentionPruner } from '../../../src/modules/system/retention-pruner.mjs';
import { encryptSecret, decryptSecret, buildWorkspaceCookieAad } from '../../../src/lib/secret-crypto.mjs';
import { queryAutocompleteKeywords, queryAutocompleteDomains, queryAutocompletePins } from '../../../src/modules/search/autocomplete-queries.mjs';
import { querySinglePassBreakoutRadar } from '../../../src/modules/pulse/pulse-single-pass-sql.mjs';
import { queryFoldersListWithCounts } from '../../../src/modules/keywords/folders-read-sql.mjs';
import { listFolderCreatorsWithDiscovery } from '../../../src/modules/keywords/folders-creators-discovery.mjs';
import { listKeywordNewbornPins } from '../../../src/modules/newborn/keyword-newborn-service.mjs';
import { listCompetitors } from '../../../src/modules/creators/competitors-crud.mjs';
import { listWatchlist } from '../../../src/modules/workspaces/watchlist-service.mjs';
import { loadPinMasterAndDomainSummary } from '../../../src/modules/pins/dossier-domain-summary.mjs';
import { loadPinRelatedPinsContext } from '../../../src/modules/pins/dossier-related.mjs';
import { refreshDomainIntelligenceRollup } from '../../../src/modules/domains/rollup-leaderboard-service.mjs';
import { upsertCandidateGraphEdges } from '../../../src/modules/related-pins/graph-writer.mjs';
import { EXPECTED_V6_BASE_TABLE_COUNT } from './pg16-bench-utils.mjs';

const TEST_KEY_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

async function dropPublicUserObjects(sql) {
  await sql.unsafe(`
    DO $$
    DECLARE r RECORD;
    BEGIN
      FOR r IN SELECT matviewname FROM pg_matviews WHERE schemaname = 'public' LOOP
        EXECUTE format('DROP MATERIALIZED VIEW IF EXISTS public.%I CASCADE', r.matviewname);
      END LOOP;
      FOR r IN
        SELECT v.viewname
        FROM pg_views v
        JOIN pg_class c ON c.relname = v.viewname
        JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = v.schemaname
        WHERE v.schemaname = 'public'
          AND c.relkind = 'v'
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
            WHERE d.objid = c.oid AND d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e'
          )
      LOOP
        EXECUTE format('DROP VIEW IF EXISTS public.%I CASCADE', r.viewname);
      END LOOP;
      FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
        EXECUTE format('DROP TABLE IF EXISTS public.%I CASCADE', r.tablename);
      END LOOP;
      FOR r IN
        SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
            WHERE d.objid = p.oid AND d.classid = 'pg_proc'::regclass AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e'
          )
      LOOP
        EXECUTE format('DROP FUNCTION IF EXISTS public.%I(%s) CASCADE', r.proname, r.args);
      END LOOP;
    END $$;
  `);
}

async function seedLegacyV4Database(sql) {
  await dropPublicUserObjects(sql);

  await sql.unsafe(`
    CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

    CREATE TABLE public.schema_migrations (
      version VARCHAR(64) PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      checksum VARCHAR(64),
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    INSERT INTO public.schema_migrations (version, name, checksum) VALUES
      ('001', 'baseline_schema', 'legacy_v4_checksum_001'),
      ('029', 'legacy_v4_final', 'legacy_v4_checksum_029');

    -- Legacy V4 workspace_settings lacking pinterest_cookie_enc & updated_at
    CREATE TABLE public.workspace_settings (
      workspace_id INTEGER PRIMARY KEY,
      qualification_rules JSONB NOT NULL DEFAULT '{}'::jsonb
    );
    INSERT INTO public.workspace_settings (workspace_id, qualification_rules)
    VALUES (1, '{"legacy":true}'::jsonb);

    -- Legacy V4 universal_master_pins deliberately lacking root_pin_id
    CREATE TABLE public.universal_master_pins (
      pin_id VARCHAR(64) PRIMARY KEY,
      title TEXT,
      save_count BIGINT DEFAULT 0
    );
    INSERT INTO public.universal_master_pins (pin_id, title, save_count)
    VALUES ('1098245059167667976', 'Legacy V4 Carryover Pin', 999);

    CREATE TABLE public.newborn_candidates (
      id SERIAL PRIMARY KEY,
      pin_id VARCHAR(64) NOT NULL
    );
    INSERT INTO public.newborn_candidates (pin_id) VALUES ('1098245059167667976');

    CREATE TABLE public.newborn_candidate_snapshots (
      id SERIAL PRIMARY KEY,
      candidate_id INTEGER NOT NULL REFERENCES public.newborn_candidates(id) ON DELETE CASCADE,
      save_count BIGINT DEFAULT 10
    );
    INSERT INTO public.newborn_candidate_snapshots (candidate_id, save_count) VALUES (1, 42);

    CREATE MATERIALIZED VIEW public.mv_pulse_24h_summary AS
    SELECT pin_id, title, save_count FROM public.universal_master_pins;

    CREATE VIEW public.v_legacy_v4_compat AS
    SELECT pin_id FROM public.universal_master_pins;

    CREATE OR REPLACE FUNCTION public.pae_decode_html_entities(raw_text text)
    RETURNS text
    LANGUAGE sql
    AS $fn$ SELECT COALESCE(raw_text, '') $fn$;
  `);
}

export async function runPg16LegacyV4PurgeTests(sql) {
  // 1. Seed realistic legacy V4 state (including missing V5 columns on workspace_settings)
  await seedLegacyV4Database(sql);

  // 2. Exact ci.yml Job 3 Step A: encrypt-workspace-cookies.mjs on legacy V4 lacking workspace_cookie_pool must skip cleanly
  const cookiePrePass1 = await encryptWorkspaceCookies(sql, {
    env: { COOKIE_ENCRYPTION_KEY: TEST_KEY_HEX }
  });
  assert.equal(cookiePrePass1.total, 0);
  assert.equal(cookiePrePass1.skippedMissingTable, true, 'Missing workspace_cookie_pool table on legacy V4 must skip cleanly');

  // Also verify legacy V4 DB WITH workspace_cookie_pool + stale schema_migrations skips cleanly before wipe
  await sql.unsafe(`
    CREATE TABLE public.workspace_cookie_pool (
      id BIGSERIAL PRIMARY KEY,
      workspace_id INTEGER NOT NULL,
      cookie_enc TEXT NOT NULL,
      cookie_fingerprint CHAR(64),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    INSERT INTO public.workspace_cookie_pool (workspace_id, cookie_enc)
    VALUES (1, 'enc:v1:corrupted-legacy-v4-ciphertext');
  `);
  const cookiePrePass2 = await encryptWorkspaceCookies(sql, {
    env: { COOKIE_ENCRYPTION_KEY: TEST_KEY_HEX }
  });
  assert.equal(cookiePrePass2.total, 0);
  assert.equal(cookiePrePass2.skippedLegacySchema, true, 'Legacy V4 schema_migrations must skip cookie decryption before wipe');

  // 3. Exact ci.yml Job 3 Step B: runMigrations() atomically purges 100% of V4 & rebuilds pure 45-table V6
  assert.deepEqual(
    CANONICAL_V6_MIGRATIONS.map((m) => [m.version, m.name]),
    [
      ['001', 'clean_schema'],
      ['002', 'cookie_pool_and_work_items'],
      ['003', 'hub_stats_retention_and_storage_hygiene'],
      ['004', 'settings_ssot_and_autovacuum'],
      ['005', 'pg16_scaling_indexes_and_btree_hygiene'],
      ['006', 'domain_backoff_and_status_ssot'],
      ['007', 'system_settings'],
      ['008', 'creator_deltas_3d'],
      ['009', 'purge_ghost_metadata_and_dead_gains'],
      ['010', 'workspace_dismissed_creators'],
      ['011', 'serp_hysteresis_and_promoted_toggle'],
      ['012', 'auth_shard_cap_safe_bounds'],
      ['013', 'pg16_storage_toast_and_hot_indexes'],
      ['014', 'schema_clean_slate_mirror'],
      ['015', 'adaptive_cookie_pool_and_lease_index'],
      ['016', 'pg16_jsonb_compaction_and_safe_indexes'],
      ['017', 'phase1b_work_batches'],
      ['018', 'dead_strikes_hot_indexes_and_schema_hygiene']
    ],
    'CANONICAL_V6_MIGRATIONS must dynamically discover strictly 001..018'
  );
  assert.deepEqual(getCanonicalV6Migrations(), CANONICAL_V6_MIGRATIONS);
  const purgePass = await runMigrations({ sqlClient: sql });
  assert.equal(purgePass.applied, CANONICAL_V6_MIGRATIONS.length, 'Legacy V4 DB must apply all canonical V6 migrations');
  assert.equal(purgePass.skipped, 0);
  assert.equal(purgePass.total, CANONICAL_V6_MIGRATIONS.length);

  // 4. Assert 0 stale schema_migrations rows, 0 V4 rows, 0 retired objects, and pg_trgm intact
  const migRows = await sql`SELECT version, name, checksum FROM public.schema_migrations ORDER BY version ASC;`;
  assert.equal(migRows.length, CANONICAL_V6_MIGRATIONS.length, `schema_migrations must contain strictly ${CANONICAL_V6_MIGRATIONS.length} canonical V6 rows after V4 purge`);
  assert.deepEqual(
    migRows.map((r) => [r.version, r.name]),
    CANONICAL_V6_MIGRATIONS.map((m) => [m.version, m.name])
  );

  const [counts] = await sql`
    SELECT
      (SELECT COUNT(*)::int FROM pg_tables WHERE schemaname = 'public') AS table_count,
      (SELECT COUNT(*)::int FROM pg_matviews WHERE schemaname = 'public') AS matview_count,
      (
        SELECT COUNT(*)::int
        FROM pg_views v
        JOIN pg_class c ON c.relname = v.viewname
        JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = v.schemaname
        WHERE v.schemaname = 'public'
          AND c.relkind = 'v'
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
            WHERE d.objid = c.oid AND d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e'
          )
      ) AS view_count,
      (SELECT COUNT(*)::int FROM public.universal_master_pins) AS ump_rows,
      (SELECT COUNT(*)::int FROM pg_extension WHERE extname = 'pg_trgm') AS pg_trgm_count,
      to_regclass('public.newborn_candidates') AS retired_nb_cand,
      to_regclass('public.newborn_candidate_snapshots') AS retired_nb_snaps,
      to_regclass('public.mv_pulse_24h_summary') AS retired_mv_pulse,
      to_regclass('public.v_legacy_v4_compat') AS retired_v4_view,
      to_regprocedure('public.pae_decode_html_entities(text)') AS retired_html_fn,
      to_regclass('public.idx_ump_root_pin_id') AS dropped_idx_root_pin_id,
      to_regclass('public.idx_ww_entity_lookup') AS dropped_idx_ww_lookup,
      to_regclass('public.idx_ww_entity_type_key') AS idx_ww_entity_type_key,
      to_regclass('public.pinterest_interest_taxonomy') AS pit_tbl,
      to_regclass('public.workspace_linkless_rollup') AS wlr_tbl,
      to_regclass('public.idx_tk_lower_keyword_trgm') AS idx_tk_lower_keyword_trgm,
      to_regclass('public.idx_ump_search_trgm') AS idx_ump_search_trgm,
      to_regclass('public.idx_ump_visual_annotations_tags_gin') AS idx_ump_visual_tags_gin;
  `;
  assert.equal(Number(counts.table_count), EXPECTED_V6_BASE_TABLE_COUNT, `Expected strictly ${EXPECTED_V6_BASE_TABLE_COUNT} canonical V6 tables, got ${counts.table_count}`);
  assert.equal(Number(counts.matview_count), 0, 'Expected 0 materialized views after V4 purge');
  assert.equal(Number(counts.view_count), 0, 'Expected 0 legacy views after V4 purge');
  assert.equal(Number(counts.ump_rows), 0, 'Expected 0 V4 carryover rows in universal_master_pins');
  assert.equal(Number(counts.pg_trgm_count), 1, 'Installed pg_trgm extension must remain intact');
  assert.equal(counts.retired_nb_cand, null);
  assert.equal(counts.retired_nb_snaps, null);
  assert.equal(counts.retired_mv_pulse, null);
  assert.equal(counts.retired_v4_view, null);
  assert.equal(counts.retired_html_fn, null);
  assert.equal(counts.dropped_idx_root_pin_id, null, 'idx_ump_root_pin_id must be absent on clean V6 schema');
  assert.equal(counts.dropped_idx_ww_lookup, null, 'idx_ww_entity_lookup must be absent on clean V6 schema');
  assert.ok(counts.idx_ww_entity_type_key, 'idx_ww_entity_type_key index must exist cleanly on rebuilt V6 schema');
  assert.ok(counts.pit_tbl, 'pinterest_interest_taxonomy table must exist cleanly on rebuilt V6 schema');
  assert.ok(counts.wlr_tbl, 'workspace_linkless_rollup table must exist cleanly on rebuilt V6 schema');
  assert.ok(counts.idx_tk_lower_keyword_trgm, '005 must create idx_tk_lower_keyword_trgm');
  assert.ok(counts.idx_ump_search_trgm, '005 must create idx_ump_search_trgm');
  assert.ok(counts.idx_ump_visual_tags_gin, '005 must retain idx_ump_visual_annotations_tags_gin');

  const [rootCol] = await sql`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'universal_master_pins'
      AND column_name = 'root_pin_id';
  `;
  assert.equal(rootCol?.column_name, 'root_pin_id', 'universal_master_pins.root_pin_id column must exist');

  const [ws1] = await sql`
    SELECT w.id, w.slug, w.is_default, ws.auth_max_concurrent_shards_per_cookie, ws.retention_days
    FROM public.workspaces w
    JOIN public.workspace_settings ws ON ws.workspace_id = w.id
    WHERE w.id = 1;
  `;
  assert.equal(Number(ws1?.id), 1);
  assert.equal(ws1?.slug, 'default');
  assert.equal(ws1?.is_default, true);
  assert.strictEqual(ws1?.auth_max_concurrent_shards_per_cookie, null);
  assert.equal(Number(ws1?.retention_days), 95);

  // 5. Re-running migrate.mjs a second time must be a fast idempotent no-op
  const noopPass = await runMigrations({ sqlClient: sql });
  assert.equal(noopPass.applied, 0, '2nd runMigrations pass after V4 purge must apply 0');
  assert.equal(noopPass.skipped, CANONICAL_V6_MIGRATIONS.length, '2nd runMigrations pass after V4 purge must skip all canonical V6 migrations');

  // 6. Verify --force on healthy V6 DB preserves V6 data & guarded constraint/index DDL passes cleanly
  const [markerFolder] = await sql`
    INSERT INTO public.keyword_folders (workspace_id, name)
    VALUES (1, 'V6 Force Preservation Marker')
    RETURNING id;
  `;
  try {
    const forcePass = await runMigrations({ sqlClient: sql, force: true });
    assert.equal(forcePass.applied, CANONICAL_V6_MIGRATIONS.length, '--force on V6 must re-apply all canonical V6 migrations idempotently');
    const [survived] = await sql`SELECT id, name FROM public.keyword_folders WHERE id = ${markerFolder.id};`;
    assert.equal(survived?.name, 'V6 Force Preservation Marker', '--force on healthy V6 DB must NOT wipe data');
  } finally {
    await sql`DELETE FROM public.keyword_folders WHERE id = ${markerFolder.id};`;
  }

  // 7. Clean-slate --force replay preserves active encrypted WS1 cookie + SERP row & default columns
  const liveCookiePlain = '_pinterest_sess=liveProdVaultPreservationTest; _auth=1';
  const liveCookieEnc = encryptSecret(liveCookiePlain, {
    aad: buildWorkspaceCookieAad(1),
    env: { COOKIE_ENCRYPTION_KEY: TEST_KEY_HEX }
  });
  await sql`
    INSERT INTO public.workspace_cookie_pool (workspace_id, label, cookie_enc, cookie_health, cookie_checked_at, is_enabled)
    VALUES (1, 'WS1 Primary', ${liveCookieEnc}, 'valid', NOW(), TRUE);
  `;
  const [kwSeed] = await sql`
    INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
    VALUES ('christmas wreath ideas', 'christmas-wreath-ideas')
    RETURNING id;
  `;
  await sql`
    INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, is_repin, save_count)
    VALUES ('1098245059167667005', 'Christmas Wreath DIY', 'holidaycraft.example.com', FALSE, 450);
  `;
  await sql`
    INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, auth_last_seen_at, crawled_at)
    VALUES (1, ${kwSeed.id}, '1098245059167667005', 3, '2026-12-01T10:00:00Z'::timestamptz, '2026-12-01T10:00:00Z'::timestamptz);
  `;
  const upgradePass = await runMigrations({ sqlClient: sql, force: true });
  assert.equal(upgradePass.applied, CANONICAL_V6_MIGRATIONS.length, 'Idempotent --force replay must re-apply canonical 001+002 cleanly');
  const [upgradedWs1] = await sql`
    SELECT cookie_enc, cookie_health, auth_cooldown_until, auth_daily_requests
    FROM public.workspace_cookie_pool WHERE workspace_id = 1 ORDER BY id ASC LIMIT 1;
  `;
  assert.equal(upgradedWs1?.cookie_enc, liveCookieEnc, '--force replay must preserve WS1 ciphertext byte-for-byte');
  assert.equal(
    decryptSecret(upgradedWs1?.cookie_enc, {
      aad: buildWorkspaceCookieAad(1),
      env: { COOKIE_ENCRYPTION_KEY: TEST_KEY_HEX }
    }),
    liveCookiePlain,
    'Preserved WS1 cookie must decrypt cleanly after --force replay'
  );
  assert.equal(upgradedWs1?.cookie_health, 'valid');
  assert.equal(upgradedWs1?.auth_cooldown_until, null);
  assert.equal(Number(upgradedWs1?.auth_daily_requests), 0);

  const [backfilledSerp] = await sql`
    SELECT auth_last_seen_at, crawled_at
    FROM public.keyword_serp_positions
    WHERE workspace_id = 1 AND keyword_id = ${kwSeed.id} AND pin_id = '1098245059167667005';
  `;
  assert.ok(backfilledSerp?.auth_last_seen_at, 'keyword_serp_positions.auth_last_seen_at must persist');
  assert.equal(new Date(backfilledSerp.auth_last_seen_at).toISOString(), new Date(backfilledSerp.crawled_at).toISOString());

  // 8. PG16 Retention Pruner Default OFF (0 deletes) -> Opt-In ON Day-1 Anchor Preservation + Expired Row Pruning Proof
  await sql`
    INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count, repin_count)
    VALUES
      ('1098245059167667005', (CURRENT_DATE - 180), 100, 10),
      ('1098245059167667005', (CURRENT_DATE - 120), 250, 25),
      ('1098245059167667005', (CURRENT_DATE - 10), 420, 42);
  `;
  const offPrune = await runTelemetryRetentionPruner(sql, { batchSize: 100 });
  assert.equal(offPrune.pins_daily_metrics, 0, 'Default retention_enabled=FALSE must delete 0 historical PDM rows');
  await sql`UPDATE public.workspace_settings SET retention_enabled = TRUE, retention_days = 95 WHERE workspace_id = 1;`;
  try {
    const pruneSummary = await runTelemetryRetentionPruner(sql, { batchSize: 100 });
    assert.equal(pruneSummary.pins_daily_metrics, 1, 'Opt-in retention pruner must delete only non-anchor >95d pins_daily_metrics row');
    const survivingPdm = await sql`
      SELECT (CURRENT_DATE - recorded_date)::int AS age_days
      FROM public.pins_daily_metrics
      WHERE pin_id = '1098245059167667005'
      ORDER BY recorded_date ASC;
    `;
    assert.deepEqual(survivingPdm.map((r) => Number(r.age_days)), [180, 10], 'Day-1 MIN(recorded_date) baseline row (180d old) and recent row (10d) must both survive');
  } finally {
    await sql`UPDATE public.workspace_settings SET retention_enabled = FALSE, retention_days = 95 WHERE workspace_id = 1;`;
  }

  // 9. Real-PG16 Execution Smoke Verification for all Objective-4.1 Accelerated Queries, Rollup Lock & cgn HOT Upsert
  await sql`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (1, ${kwSeed.id}, TRUE) ON CONFLICT DO NOTHING;`;
  const [smokeFolder] = await sql`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (1, 'PG16 Phase3 Smoke', 'default') RETURNING id;`;
  const normSmoke = { raw: 'christmas', matchPattern: '%christmas%', prefixPattern: 'christmas%' };
  const [kwHits, domHits, pinHits, kpiRes, folderRes, fcRes, nbRes, compRes, wlRes, domSumRes, relRes, rollupRes] = await Promise.all([
    queryAutocompleteKeywords(sql, { wid: 1, norm: normSmoke, lim: 5 }),
    queryAutocompleteDomains(sql, { wid: 1, norm: { raw: 'holiday', matchPattern: '%holiday%', prefixPattern: 'holiday%' }, lim: 5 }),
    queryAutocompletePins(sql, { wid: 1, norm: normSmoke, lim: 5 }),
    querySinglePassBreakoutRadar(sql, { wid: 1, folderIdNum: null, windowParam: '24h' }),
    queryFoldersListWithCounts(sql, { projectId: 'default', wid: 1 }),
    listFolderCreatorsWithDiscovery(sql, smokeFolder.id, { workspaceId: 1 }),
    listKeywordNewbornPins(sql, { keywordId: kwSeed.id, workspaceId: 1, sort: 'recent' }),
    listCompetitors(sql, { workspaceId: 1 }),
    listWatchlist(sql, { workspaceId: 1 }),
    loadPinMasterAndDomainSummary(sql, '1098245059167667005', 1),
    loadPinRelatedPinsContext(sql, '1098245059167667005', { workspaceId: 1 }),
    refreshDomainIntelligenceRollup(sql, { workspaceId: 1, throwOnError: true })
  ]);
  assert.equal(kwHits.length, 1);
  assert.ok(Array.isArray(domHits) && Array.isArray(pinHits) && pinHits.length === 1);
  assert.ok(kpiRes && Array.isArray(folderRes) && Array.isArray(fcRes.creators));
  assert.ok(nbRes.success && Array.isArray(compRes) && Array.isArray(wlRes.items) && domSumRes.pin && relRes && rollupRes.success);

  // Verify candidate_graph_nodes HOT preservation: unchanged re-upsert preserves extracted_at
  const cgnEdge = [{ seed_pin_id: '1098245059167667005', candidate_pin_id: '1098245059167667099', title: 'Wreath Edge', saves: 100, repins: 20 }];
  await upsertCandidateGraphEdges(sql, cgnEdge, { mode: 'quick' });
  const [cgnBefore] = await sql`SELECT extracted_at FROM public.candidate_graph_nodes WHERE seed_pin_id = '1098245059167667005' AND candidate_pin_id = '1098245059167667099';`;
  await upsertCandidateGraphEdges(sql, cgnEdge, { mode: 'quick' });
  const [cgnAfter] = await sql`SELECT extracted_at FROM public.candidate_graph_nodes WHERE seed_pin_id = '1098245059167667005' AND candidate_pin_id = '1098245059167667099';`;
  assert.equal(new Date(cgnAfter.extracted_at).toISOString(), new Date(cgnBefore.extracted_at).toISOString(), 'Unchanged cgn upsert must preserve extracted_at (HOT hygiene)');

  // Cleanup test fixtures and restore clean WS1 state for subsequent PG16 suites
  await sql`DELETE FROM public.candidate_graph_nodes WHERE seed_pin_id = '1098245059167667005';`;
  await sql`DELETE FROM public.domain_intelligence_rollup WHERE workspace_id = 1;`;
  await sql`DELETE FROM public.keyword_folders WHERE id = ${smokeFolder.id};`;
  await sql`DELETE FROM public.pins_daily_metrics WHERE pin_id = '1098245059167667005';`;
  await sql`DELETE FROM public.keyword_serp_positions WHERE pin_id = '1098245059167667005';`;
  await sql`DELETE FROM public.workspace_keywords WHERE workspace_id = 1 AND keyword_id = ${kwSeed.id};`;
  await sql`DELETE FROM public.universal_master_pins WHERE pin_id = '1098245059167667005';`;
  await sql`DELETE FROM public.tracked_keywords WHERE id = ${kwSeed.id};`;
  await sql`DELETE FROM public.workspace_cookie_pool WHERE workspace_id = 1;`;
}

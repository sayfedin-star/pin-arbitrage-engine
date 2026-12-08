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
import { runMigrations } from '../../../scripts/migrate.mjs';
import { encryptSecret, decryptSecret, buildWorkspaceCookieAad } from '../../../src/lib/secret-crypto.mjs';

const TEST_KEY_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

async function dropPublicUserObjects(sql) {
  await sql.unsafe(`
    DO $$
    DECLARE r RECORD;
    BEGIN
      FOR r IN SELECT matviewname FROM pg_matviews WHERE schemaname = 'public' LOOP
        EXECUTE format('DROP MATERIALIZED VIEW IF EXISTS public.%I CASCADE', r.matviewname);
      END LOOP;
      FOR r IN SELECT viewname FROM pg_views WHERE schemaname = 'public' LOOP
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
            WHERE d.objid = p.oid AND d.classid = 'pg_proc'::regclass AND d.deptype = 'e'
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

  // 2. Exact ci.yml Job 3 Step A: encrypt-workspace-cookies.mjs BEFORE migrate.mjs must never crash
  const cookiePrePass1 = await encryptWorkspaceCookies(sql, {
    env: { COOKIE_ENCRYPTION_KEY: TEST_KEY_HEX }
  });
  assert.equal(cookiePrePass1.total, 0);
  assert.equal(cookiePrePass1.skippedMissingColumns, true, 'Missing V5 cookie columns on legacy V4 must skip cleanly');

  // Also verify legacy V4 DB WITH pinterest_cookie_enc + stale schema_migrations skips cleanly before wipe
  await sql.unsafe(`
    ALTER TABLE public.workspace_settings
      ADD COLUMN pinterest_cookie_enc TEXT,
      ADD COLUMN updated_at TIMESTAMPTZ DEFAULT NOW();
    UPDATE public.workspace_settings
    SET pinterest_cookie_enc = 'enc:v1:corrupted-legacy-v4-ciphertext'
    WHERE workspace_id = 1;
  `);
  const cookiePrePass2 = await encryptWorkspaceCookies(sql, {
    env: { COOKIE_ENCRYPTION_KEY: TEST_KEY_HEX }
  });
  assert.equal(cookiePrePass2.total, 0);
  assert.equal(cookiePrePass2.skippedLegacySchema, true, 'Legacy V4 schema_migrations must skip cookie decryption before wipe');

  // 3. Exact ci.yml Job 3 Step B: runMigrations() atomically purges 100% of V4 & rebuilds pure 36-table V6
  const purgePass = await runMigrations({ sqlClient: sql });
  assert.equal(purgePass.applied, 4, 'Legacy V4 DB must apply 001 + 002 + 003 + 004 canonical migrations');
  assert.equal(purgePass.skipped, 0);
  assert.equal(purgePass.total, 4);

  // 4. Assert 0 stale schema_migrations rows, 0 V4 rows, 0 retired objects, and pg_trgm intact
  const migRows = await sql`SELECT version, name, checksum FROM public.schema_migrations ORDER BY version ASC;`;
  assert.equal(migRows.length, 4, 'schema_migrations must contain strictly 4 canonical V6 rows after V4 purge');
  assert.equal(migRows[0].version, '001');
  assert.equal(migRows[0].name, 'clean_schema');
  assert.equal(migRows[1].version, '002');
  assert.equal(migRows[1].name, 'workspace_settings_watchlist_and_defaults');
  assert.equal(migRows[2].version, '003');
  assert.equal(migRows[2].name, 'related_engine_and_guest_discovery');
  assert.equal(migRows[3].version, '004');
  assert.equal(migRows[3].name, 'v6_watchlist_boards_and_studio_hygiene');

  const [counts] = await sql`
    SELECT
      (SELECT COUNT(*)::int FROM pg_tables WHERE schemaname = 'public') AS table_count,
      (SELECT COUNT(*)::int FROM pg_matviews WHERE schemaname = 'public') AS matview_count,
      (SELECT COUNT(*)::int FROM pg_views WHERE schemaname = 'public') AS view_count,
      (SELECT COUNT(*)::int FROM public.universal_master_pins) AS ump_rows,
      (SELECT COUNT(*)::int FROM pg_extension WHERE extname = 'pg_trgm') AS pg_trgm_count,
      to_regclass('public.newborn_candidates') AS retired_nb_cand,
      to_regclass('public.newborn_candidate_snapshots') AS retired_nb_snaps,
      to_regclass('public.mv_pulse_24h_summary') AS retired_mv_pulse,
      to_regclass('public.v_legacy_v4_compat') AS retired_v4_view,
      to_regprocedure('public.pae_decode_html_entities(text)') AS retired_html_fn,
      to_regclass('public.idx_ump_root_pin_id') AS dropped_idx_root_pin_id,
      to_regclass('public.idx_ww_entity_lookup') AS idx_ww_entity_lookup;
  `;
  assert.equal(Number(counts.table_count), 36, `Expected strictly 36 canonical V6 tables, got ${counts.table_count}`);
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
  assert.ok(counts.idx_ww_entity_lookup, 'idx_ww_entity_lookup index must exist cleanly on rebuilt V6 schema');

  const [rootCol] = await sql`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'universal_master_pins'
      AND column_name = 'root_pin_id';
  `;
  assert.equal(rootCol?.column_name, 'root_pin_id', 'universal_master_pins.root_pin_id column must exist');

  const [ws1] = await sql`
    SELECT w.id, w.slug, w.is_default, ws.execution_mode, ws.cookie_health
    FROM public.workspaces w
    JOIN public.workspace_settings ws ON ws.workspace_id = w.id
    WHERE w.id = 1;
  `;
  assert.equal(Number(ws1?.id), 1);
  assert.equal(ws1?.slug, 'default');
  assert.equal(ws1?.is_default, true);
  assert.equal(ws1?.execution_mode, 'fleet');
  assert.equal(ws1?.cookie_health, 'missing');

  // 5. Re-running migrate.mjs a second time must be a fast idempotent no-op
  const noopPass = await runMigrations({ sqlClient: sql });
  assert.equal(noopPass.applied, 0, '2nd runMigrations pass after V4 purge must apply 0');
  assert.equal(noopPass.skipped, 4, '2nd runMigrations pass after V4 purge must skip 001, 002, 003, and 004');

  // 6. Verify --force on healthy V6 DB preserves V6 data & guarded constraint/index DDL passes cleanly
  const [markerFolder] = await sql`
    INSERT INTO public.keyword_folders (workspace_id, name)
    VALUES (1, 'V6 Force Preservation Marker')
    RETURNING id;
  `;
  try {
    const forcePass = await runMigrations({ sqlClient: sql, force: true });
    assert.equal(forcePass.applied, 4, '--force on V6 must re-apply 001 + 002 + 003 + 004 idempotently');
    const [survived] = await sql`SELECT id, name FROM public.keyword_folders WHERE id = ${markerFolder.id};`;
    assert.equal(survived?.name, 'V6 Force Preservation Marker', '--force on healthy V6 DB must NOT wipe data');
  } finally {
    await sql`DELETE FROM public.keyword_folders WHERE id = ${markerFolder.id};`;
  }

  // 7. Live production simulation: 001..003 DB with active encrypted WS1 cookie -> forward-upgrade to 004
  await dropPublicUserObjects(sql);
  const upTo003 = await runMigrations({ sqlClient: sql, upToVersion: '003' });
  assert.equal(upTo003.applied, 3, 'upToVersion=003 must apply 001, 002, and 003');
  const liveCookiePlain = '_pinterest_sess=liveProdVaultPreservationTest; _auth=1';
  const liveCookieEnc = encryptSecret(liveCookiePlain, {
    aad: buildWorkspaceCookieAad(1),
    env: { COOKIE_ENCRYPTION_KEY: TEST_KEY_HEX }
  });
  await sql`
    UPDATE public.workspace_settings
    SET pinterest_cookie_enc = ${liveCookieEnc}, cookie_health = 'valid', cookie_checked_at = NOW()
    WHERE workspace_id = 1;
  `;
  const upgradePass = await runMigrations({ sqlClient: sql, upToVersion: '004' });
  assert.equal(upgradePass.skipped, 3, 'Live 003->004 upgrade must skip 001, 002, and 003');
  assert.equal(upgradePass.applied, 1, 'Live 003->004 upgrade must apply ONLY 004');
  const [upgradedWs1] = await sql`
    SELECT
      pinterest_cookie_enc,
      cookie_health,
      min_repin_count,
      guest_only_discovery,
      pin_graph_rules,
      watchlist_daily_metrics_enabled,
      watchlist_full_sweep_enabled,
      watchlist_pins_auto_related_enabled,
      watchlist_pins_related_limit
    FROM public.workspace_settings
    WHERE workspace_id = 1;
  `;
  assert.equal(upgradedWs1?.pinterest_cookie_enc, liveCookieEnc, '004 upgrade must preserve WS1 ciphertext byte-for-byte');
  assert.equal(
    decryptSecret(upgradedWs1?.pinterest_cookie_enc, {
      aad: buildWorkspaceCookieAad(1),
      env: { COOKIE_ENCRYPTION_KEY: TEST_KEY_HEX }
    }),
    liveCookiePlain,
    'Preserved WS1 cookie must decrypt cleanly after 004 forward migration'
  );
  assert.equal(upgradedWs1?.cookie_health, 'valid');
  assert.equal(Number(upgradedWs1?.min_repin_count), 1500);
  assert.equal(upgradedWs1?.guest_only_discovery, false);
  assert.equal(Number(upgradedWs1?.pin_graph_rules?.min_repins), 1500);
  assert.equal(upgradedWs1?.pin_graph_rules?.engine_mode, 'seo_pure');
  assert.equal(upgradedWs1?.watchlist_daily_metrics_enabled, true);
  assert.equal(upgradedWs1?.watchlist_full_sweep_enabled, true);
  assert.equal(upgradedWs1?.watchlist_pins_auto_related_enabled, false);
  assert.equal(Number(upgradedWs1?.watchlist_pins_related_limit), 30);
  // Restore clean WS1 state for subsequent PG16 suites
  await sql`
    UPDATE public.workspace_settings
    SET pinterest_cookie_enc = NULL, cookie_health = 'missing', cookie_checked_at = NULL, cookie_last_error = NULL
    WHERE workspace_id = 1;
  `;
}

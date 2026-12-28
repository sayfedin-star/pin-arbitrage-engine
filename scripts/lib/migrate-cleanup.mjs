/**
 * scripts/lib/migrate-cleanup.mjs
 *
 * Atomic V6 Clean-Slate Legacy (V4 / V5) Purge executed inside `applyMigration`'s
 * single PostgreSQL transaction when applying `001_clean_schema.sql`.
 *
 * Behavior inside the transaction:
 * - Already on V6 (`schema_migrations` contains ONLY canonical V6 migrations starting with
 *   `('001', 'clean_schema')`, all required V6 tables exist including `pinterest_interest_taxonomy`
 *   and `workspace_linkless_rollup`, and retired tables are absent) and `reset !== true` (`--force`):
 *   0 drops — preserves V6 tables and lets migrations replay idempotently.
 * - Brand-new empty database:
 *   0 drops — lets `001_clean_schema.sql` create all 41 V6 base tables cleanly.
 * - Legacy V4/V5/pre-Wave1 detected OR explicit `reset === true` (`--reset`):
 *   Drops 100% of user materialized views, views, tables (including stale `schema_migrations`),
 *   sequences, and non-extension user routines in `public` (`CASCADE`) while keeping installed
 *   extensions (e.g. `pg_trgm`) intact and remaining safe for non-superuser roles.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_MIGRATIONS_DIR = path.resolve(__dirname, '../migrations');
const MIGRATION_FILENAME_RE = /^(\d+)_([a-z0-9_]+)\.sql$/;
const SHA256_LOWER_HEX_RE = /^[0-9a-f]{64}$/;

// Verified pre-PR-08 / pre-PR-09A SHA-256 digests for historical migrations retrofitted with
// post-014 / post-015 replay guards (read-only skip in scripts/migrate.mjs; never mutates DB).
export const SUPERSEDED_MIGRATION_CHECKSUMS = Object.freeze({
  '003': Object.freeze(new Set(['d00f44ccfc7f5ae41746fed1f7f96d9cd2654f8aeec5a78d68d6cb0eefe84cf1'])),
  '004': Object.freeze(new Set(['a72b0a94de49dea54985c178265f2594ab85380c83e0656078681a51f0f48d5d'])),
  '010': Object.freeze(new Set(['508eee83ca94bb10c99f00d2803c8acb75ce0b8f47b777e0264ed68a0563d534'])),
  '012': Object.freeze(new Set(['43ff5bd8e08d38f67821f77fe34fd13f70e05c0fb658a4db2acb94f2f1c147b7']))
});

export function isSupersededMigrationChecksum(version, recordedChecksum) {
  if (typeof version !== 'string' || typeof recordedChecksum !== 'string') return false;
  if (!SHA256_LOWER_HEX_RE.test(recordedChecksum)) return false;
  if (!Object.prototype.hasOwnProperty.call(SUPERSEDED_MIGRATION_CHECKSUMS, version)) return false;
  return SUPERSEDED_MIGRATION_CHECKSUMS[version].has(recordedChecksum);
}

export const RETIRED_V5_MIGRATION_FILES = Object.freeze([
  '001_baseline_schema.sql',
  '001_clean_ssot_schema.sql',
  '001_core_registry.sql',
  '002_competitor_intelligence.sql',
  '002_wave2_hygiene_and_unification.sql',
  '002_workspace_settings_watchlist_and_defaults.sql',
  '003_keyword_velocity.sql',
  '003_newborn_discovery_engine.sql',
  '003_related_engine_and_guest_discovery.sql',
  '004_competitor_boards.sql',
  '004_newborn_scoping_and_hygiene.sql',
  '004_v6_watchlist_boards_and_studio_hygiene.sql',
  '005_pinarchive_engine.sql',
  '005_v6_phase3_scale_and_rate_guard.sql',
  '005_wave6d_repin_hunter_realignment.sql',
  '006_pin_qualification_rules.sql',
  '006_v6_campaign_kernels_and_serp_history.sql',
  '006_wave6e_cluster_and_direct_age.sql',
  '007_cluster_graph_intelligence.sql',
  '007_unify_related_pins_graph.sql',
  '007_v6_schema_hardening_and_sargability.sql',
  '008_drop_competitor_related_nodes.sql',
  '008_unified_p2_p4_master.sql',
  '009_drop_orphan_legacy_objects.sql',
  '009b_keyword_guided_capsules.sql',
  '010_pg16_hot_hygiene_and_index_cleanup.sql',
  '012_v4_workspaces_and_clean_slate.sql',
  '015_wave49_jsonb_repair_and_index_hygiene.sql',
  '027a_integrity_and_schema_hardening.sql',
  '027b_concurrent_index_hygiene.sql',
  '028b_drop_newborn_daily_anchors.sql',
  '029_enforce_encrypted_cookies.sql',
  '056_create_mv_pulse_24h_summary.sql',
  '060_clean_slate_4_table_ssot.sql'
]);

function discoverCanonicalMigrations(migrationsDir = DEFAULT_MIGRATIONS_DIR) {
  if (!migrationsDir || !fs.existsSync(migrationsDir)) {
    return Object.freeze([]);
  }
  const entries = fs.readdirSync(migrationsDir, { withFileTypes: true });
  const list = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.sql')) continue;
    const match = MIGRATION_FILENAME_RE.exec(entry.name);
    if (!match) continue;
    list.push({ version: match[1], name: match[2] });
  }
  list.sort((a, b) => a.version.localeCompare(b.version));
  return Object.freeze(list.map((m) => Object.freeze({ version: m.version, name: m.name })));
}

export const CANONICAL_V6_MIGRATIONS = discoverCanonicalMigrations();

export function getCanonicalV6Migrations(migrationsDir = DEFAULT_MIGRATIONS_DIR) {
  return discoverCanonicalMigrations(migrationsDir);
}

export function isAppliedMapCanonicalV6(appliedMap, knownFiles = null) {
  if (!(appliedMap instanceof Map) || appliedMap.size === 0) return false;
  const baseline = appliedMap.get('001');
  if (!baseline || baseline.name !== 'clean_schema') return false;
  const allowed = new Map(CANONICAL_V6_MIGRATIONS.map((m) => [m.version, m.name]));
  if (Array.isArray(knownFiles)) {
    for (const f of knownFiles) {
      if (f?.version && f?.name) allowed.set(String(f.version), String(f.name));
    }
  }
  for (const [ver, entry] of appliedMap.entries()) {
    if (!allowed.has(ver) || allowed.get(ver) !== entry?.name) return false;
  }
  return true;
}

function escapeSqlLiteral(val) {
  return String(val ?? '').replace(/'/g, "''");
}

function buildCanonicalV6MigrationMatchSql(migrations = getCanonicalV6Migrations()) {
  if (!Array.isArray(migrations) || migrations.length === 0) {
    return 'FALSE';
  }
  return migrations
    .map((m) => `(version = '${escapeSqlLiteral(m.version)}' AND name = '${escapeSqlLiteral(m.name)}')`)
    .join('\n        OR ');
}

function buildCleanSlatePurgeDoBlock({ forceReset = false } = {}) {
  const forceFlag = forceReset ? 'TRUE' : 'FALSE';
  return `DO $$
DECLARE
  v_force_reset BOOLEAN := ${forceFlag};
  v_has_v6 BOOLEAN := FALSE;
  v_has_legacy_migrations BOOLEAN := FALSE;
  v_has_legacy_objects BOOLEAN := FALSE;
  r RECORD;
BEGIN
  IF NOT v_force_reset AND to_regclass('public.schema_migrations') IS NOT NULL THEN
    SELECT (
      EXISTS (
        SELECT 1
        FROM public.schema_migrations
        WHERE version = '001' AND name = 'clean_schema'
      )
      AND to_regclass('public.workspace_keywords') IS NOT NULL
      AND to_regclass('public.domain_facts') IS NOT NULL
      AND to_regclass('public.keyword_serp_guest_unresolved') IS NOT NULL
      AND to_regclass('public.keyword_serp_promoted_pins') IS NOT NULL
      AND to_regclass('public.pinterest_interest_taxonomy') IS NOT NULL
      AND to_regclass('public.workspace_linkless_rollup') IS NOT NULL
      AND to_regclass('public.newborn_rule_profiles') IS NULL
    ) INTO v_has_v6;

    SELECT EXISTS (
      SELECT 1
      FROM public.schema_migrations
      WHERE NOT (
        ${buildCanonicalV6MigrationMatchSql()}
      )
    ) INTO v_has_legacy_migrations;
  END IF;

  IF NOT v_force_reset AND NOT v_has_v6 THEN
    SELECT (
      EXISTS (
        SELECT 1
        FROM pg_matviews m
        JOIN pg_class c ON c.relname = m.matviewname
        JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = m.schemaname
        WHERE m.schemaname = 'public'
          AND c.relkind = 'm'
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
            WHERE d.objid = c.oid
              AND d.classid = 'pg_class'::regclass
              AND d.deptype = 'e'
          )
      )
      OR EXISTS (
        SELECT 1
        FROM pg_views v
        JOIN pg_class c ON c.relname = v.viewname
        JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = v.schemaname
        WHERE v.schemaname = 'public'
          AND c.relkind = 'v'
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
            WHERE d.objid = c.oid
              AND d.classid = 'pg_class'::regclass
              AND d.deptype = 'e'
          )
      )
      OR EXISTS (
        SELECT 1
        FROM pg_tables t
        JOIN pg_class c ON c.relname = t.tablename
        JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = t.schemaname
        WHERE t.schemaname = 'public'
          AND t.tablename <> 'schema_migrations'
          AND c.relkind IN ('r', 'p')
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
            WHERE d.objid = c.oid
              AND d.classid = 'pg_class'::regclass
              AND d.deptype = 'e'
          )
      )
      OR EXISTS (
        SELECT 1
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND NOT EXISTS (
            SELECT 1 FROM pg_depend d
            WHERE d.objid = p.oid
              AND d.classid = 'pg_proc'::regclass
              AND d.deptype = 'e'
          )
      )
    ) INTO v_has_legacy_objects;
  END IF;

  IF v_force_reset OR v_has_legacy_migrations OR (NOT v_has_v6 AND v_has_legacy_objects) THEN
    FOR r IN
      SELECT m.matviewname
      FROM pg_matviews m
      JOIN pg_class c ON c.relname = m.matviewname
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = m.schemaname
      WHERE m.schemaname = 'public'
        AND c.relkind = 'm'
        AND NOT EXISTS (
          SELECT 1 FROM pg_depend d
          WHERE d.objid = c.oid
            AND d.classid = 'pg_class'::regclass
            AND d.deptype = 'e'
        )
    LOOP
      EXECUTE format('DROP MATERIALIZED VIEW IF EXISTS %I.%I CASCADE', 'public', r.matviewname);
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
          WHERE d.objid = c.oid
            AND d.classid = 'pg_class'::regclass
            AND d.deptype = 'e'
        )
    LOOP
      EXECUTE format('DROP VIEW IF EXISTS %I.%I CASCADE', 'public', r.viewname);
    END LOOP;

    FOR r IN
      SELECT t.tablename
      FROM pg_tables t
      JOIN pg_class c ON c.relname = t.tablename
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = t.schemaname
      WHERE t.schemaname = 'public'
        AND c.relkind IN ('r', 'p')
        AND NOT EXISTS (
          SELECT 1 FROM pg_depend d
          WHERE d.objid = c.oid
            AND d.classid = 'pg_class'::regclass
            AND d.deptype = 'e'
        )
    LOOP
      EXECUTE format('DROP TABLE IF EXISTS %I.%I CASCADE', 'public', r.tablename);
    END LOOP;

    FOR r IN
      SELECT c.relname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind = 'S'
        AND NOT EXISTS (
          SELECT 1 FROM pg_depend d
          WHERE d.objid = c.oid
            AND d.classid = 'pg_class'::regclass
            AND d.deptype = 'e'
        )
    LOOP
      EXECUTE format('DROP SEQUENCE IF EXISTS %I.%I CASCADE', 'public', r.relname);
    END LOOP;

    FOR r IN
      SELECT
        p.proname,
        p.prokind,
        pg_get_function_identity_arguments(p.oid) AS identity_args
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND NOT EXISTS (
          SELECT 1 FROM pg_depend d
          WHERE d.objid = p.oid
            AND d.classid = 'pg_proc'::regclass
            AND d.deptype = 'e'
        )
    LOOP
      IF r.prokind = 'p' THEN
        EXECUTE format('DROP PROCEDURE IF EXISTS %I.%I(%s) CASCADE', 'public', r.proname, r.identity_args);
      ELSIF r.prokind = 'a' THEN
        EXECUTE format('DROP AGGREGATE IF EXISTS %I.%I(%s) CASCADE', 'public', r.proname, r.identity_args);
      ELSE
        EXECUTE format('DROP FUNCTION IF EXISTS %I.%I(%s) CASCADE', 'public', r.proname, r.identity_args);
      END IF;
    END LOOP;

    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      version VARCHAR(64) PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      checksum VARCHAR(64),
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  END IF;
END $$`;
}

export function isCleanSlateBaselineMigration(migration) {
  if (!migration || typeof migration !== 'object') return false;
  const version = String(migration.version || '').trim().toLowerCase();
  const name = String(migration.name || '').trim().toLowerCase();
  const filename = String(migration.filename || '').trim().toLowerCase();
  return version === '001' && (name === 'clean_schema' || filename === '001_clean_schema.sql');
}

/**
 * Probes whether the target database already carries the V6 Clean-Slate 41-table baseline
 * (returns `true` if core V6 tables including `pinterest_interest_taxonomy` & `workspace_linkless_rollup`
 * exist and retired tables are absent, `false` if a pre-V6/pre-Wave-1 schema is detected,
 * or `null` if the SQL handle did not return a probe row).
 */
export async function isV6CleanSlateSchemaPresent(sql) {
  if (typeof sql !== 'function') return null;
  const rows = await sql`
    SELECT (
      to_regclass('public.workspace_keywords') IS NOT NULL
      AND to_regclass('public.domain_facts') IS NOT NULL
      AND to_regclass('public.keyword_serp_guest_unresolved') IS NOT NULL
      AND to_regclass('public.keyword_serp_promoted_pins') IS NOT NULL
      AND to_regclass('public.pinterest_interest_taxonomy') IS NOT NULL
      AND to_regclass('public.workspace_linkless_rollup') IS NOT NULL
      AND to_regclass('public.newborn_rule_profiles') IS NULL
    ) AS is_v6;
  `;
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row || typeof row.is_v6 !== 'boolean') return null;
  return row.is_v6;
}

export async function runCleanSlateRetirementCleanup(txOrSql, migration, { reset = false } = {}) {
  if (!isCleanSlateBaselineMigration(migration)) return 0;
  const sqlBlock = buildCleanSlatePurgeDoBlock({ forceReset: Boolean(reset) });
  if (typeof txOrSql.unsafe === 'function') {
    await txOrSql.unsafe(sqlBlock);
  } else {
    await txOrSql(sqlBlock);
  }
  return 1;
}

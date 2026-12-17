/**
 * scripts/lib/migrate-cleanup.mjs
 *
 * Atomic V6 Clean-Slate Legacy (V4 / V5) Purge executed inside `applyMigration`'s
 * single PostgreSQL transaction when applying `001_clean_schema.sql`.
 *
 * Behavior inside the transaction:
 * - Already on V6 (`schema_migrations` contains ONLY canonical V6 migrations starting with
 *   `('001', 'clean_schema')`, `workspace_keywords` and `domain_facts` exist, and the retired
 *   rule-profiles table is absent) and `reset !== true` (e.g. `--force`):
 *   0 drops — preserves V6 tables and lets migrations replay idempotently.
 * - Brand-new empty database:
 *   0 drops — lets `001_clean_schema.sql` create all 36 V6 tables cleanly.
 * - Legacy V4/V5 detected (older migration rows, or pre-V6 tables such as the retired
 *   rule-profiles table / missing V6 tables) OR explicit `reset === true` (`--reset`):
 *   Drops 100% of user materialized views, views, tables (including stale `schema_migrations`),
 *   sequences, and non-extension user routines in `public` (`CASCADE`) while keeping installed
 *   extensions (e.g. `pg_trgm`) intact and remaining safe for non-superuser roles.
 */

export const CANONICAL_V6_MIGRATIONS = Object.freeze([
  Object.freeze({ version: '001', name: 'clean_schema' }),
  Object.freeze({ version: '002', name: 'workspace_settings_watchlist_and_defaults' }),
  Object.freeze({ version: '003', name: 'related_engine_and_guest_discovery' }),
  Object.freeze({ version: '004', name: 'v6_watchlist_boards_and_studio_hygiene' }),
  Object.freeze({ version: '005', name: 'v6_phase3_scale_and_rate_guard' }),
  Object.freeze({ version: '006', name: 'v6_campaign_kernels_and_serp_history' }),
  Object.freeze({ version: '007', name: 'v6_schema_hardening_and_sargability' })
]);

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

function buildCanonicalV6MigrationMatchSql() {
  return CANONICAL_V6_MIGRATIONS
    .map((m) => `(version = '${m.version}' AND name = '${m.name}')`)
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
 * Probes whether the target database already carries the V6 Clean-Slate 36-table baseline
 * (returns `true` if V6 tables exist and the retired rule-profiles table is absent,
 * `false` if a pre-V6 schema is detected, or `null` if the SQL handle did not return a probe row).
 */
export async function isV6CleanSlateSchemaPresent(sql) {
  if (typeof sql !== 'function') return null;
  const rows = await sql`
    SELECT (
      to_regclass('public.workspace_keywords') IS NOT NULL
      AND to_regclass('public.domain_facts') IS NOT NULL
      AND to_regclass('public.keyword_serp_guest_unresolved') IS NOT NULL
      AND to_regclass('public.keyword_serp_promoted_pins') IS NOT NULL
      AND to_regclass('public.newborn_rule_profiles') IS NULL
    ) AS is_v6;
  `;
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row || typeof row.is_v6 !== 'boolean') return null;
  return row.is_v6;
}

export async function runCleanSlateRetirementCleanup(txOrSql, migration, { reset = false } = {}) {
  const version = String(migration?.version || '').trim().toLowerCase();
  if (version === '006' && reset !== true) {
    // Historical 006 reads `competitor_profiles.activity_status`, which 007 drops.
    // On `--force` replay after 007, restore a temporary default column inside 006's tx so 006 succeeds before 007 drops it again.
    const compatSql = `DO $$
BEGIN
  IF to_regclass('public.competitor_profiles') IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'competitor_profiles' AND column_name = 'activity_status'
    ) THEN
    ALTER TABLE public.competitor_profiles ADD COLUMN activity_status VARCHAR(64) DEFAULT 'active';
  END IF;
END $$`;
    if (typeof txOrSql.unsafe === 'function') {
      await txOrSql.unsafe(compatSql);
    } else {
      await txOrSql(compatSql);
    }
    return 1;
  }
  if (!isCleanSlateBaselineMigration(migration)) return 0;
  const sqlBlock = buildCleanSlatePurgeDoBlock({ forceReset: Boolean(reset) });
  if (typeof txOrSql.unsafe === 'function') {
    await txOrSql.unsafe(sqlBlock);
  } else {
    await txOrSql(sqlBlock);
  }
  return 1;
}

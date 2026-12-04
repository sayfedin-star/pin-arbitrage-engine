/**
 * scripts/lib/migrate-cleanup.mjs
 *
 * Atomic V5 Clean-Slate Legacy V4 Purge executed inside `applyMigration`'s single
 * PostgreSQL transaction when applying `001_clean_schema.sql`.
 *
 * Behavior inside the transaction:
 * - Already on V5 (`schema_migrations` has ONLY `('001', 'clean_schema')`, e.g. `--force`):
 *   0 drops — preserves V5 tables and lets `001_clean_schema.sql` replay idempotently.
 * - Brand-new empty database:
 *   0 drops — lets `001_clean_schema.sql` create all 33 V5 tables cleanly.
 * - Legacy V4 detected (`schema_migrations` contains any row other than `('001', 'clean_schema')`,
 *   OR user matviews/views/tables/routines exist in `public` without `('001', 'clean_schema')`):
 *   Drops 100% of user materialized views, views, tables (including stale `schema_migrations`),
 *   sequences, and non-extension user routines in `public` (`CASCADE`) while keeping installed
 *   extensions (e.g. `pg_trgm`) intact and remaining safe for non-superuser roles.
 */

const CLEAN_SLATE_V4_PURGE_DO_BLOCK = `DO $$
DECLARE
  v_has_v5 BOOLEAN := FALSE;
  v_has_legacy_migrations BOOLEAN := FALSE;
  v_has_legacy_objects BOOLEAN := FALSE;
  r RECORD;
BEGIN
  IF to_regclass('public.schema_migrations') IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.schema_migrations
      WHERE version = '001' AND name = 'clean_schema'
    ) INTO v_has_v5;

    SELECT EXISTS (
      SELECT 1
      FROM public.schema_migrations
      WHERE NOT (version = '001' AND name = 'clean_schema')
    ) INTO v_has_legacy_migrations;
  END IF;

  IF NOT v_has_v5 THEN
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

  IF v_has_legacy_migrations OR (NOT v_has_v5 AND v_has_legacy_objects) THEN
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

export function isCleanSlateBaselineMigration(migration) {
  if (!migration || typeof migration !== 'object') return false;
  const version = String(migration.version || '').trim().toLowerCase();
  const name = String(migration.name || '').trim().toLowerCase();
  const filename = String(migration.filename || '').trim().toLowerCase();
  return version === '001' && (name === 'clean_schema' || filename === '001_clean_schema.sql');
}

export async function runCleanSlateRetirementCleanup(txOrSql, migration) {
  if (!isCleanSlateBaselineMigration(migration)) return 0;
  if (typeof txOrSql.unsafe === 'function') {
    await txOrSql.unsafe(CLEAN_SLATE_V4_PURGE_DO_BLOCK);
  } else {
    await txOrSql(CLEAN_SLATE_V4_PURGE_DO_BLOCK);
  }
  return 1;
}

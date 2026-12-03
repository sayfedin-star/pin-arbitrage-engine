/**
 * scripts/lib/migrate-cleanup.mjs
 *
 * Idempotent Phase 4A clean-slate retirement cleanup executed inside `applyMigration`
 * when applying `001_clean_schema.sql`. Drops retired transitional tables/functions
 * and reconciles renamed/dropped columns on existing demo databases before DDL runs.
 */

const CLEAN_SLATE_RETIREMENT_STATEMENTS = Object.freeze([
  'DROP TABLE IF EXISTS public.app_settings, public.newborn_candidates, public.newborn_rookie_accounts, public.keyword_guided_capsules, public.seed_guided_search_capsules CASCADE',
  'DROP FUNCTION IF EXISTS public.pa_topic_clusters_page(integer, text, integer, integer, text) CASCADE',
  `DO $$
BEGIN
  IF to_regclass('public.competitor_profiles') IS NOT NULL THEN
    ALTER TABLE public.competitor_profiles DROP COLUMN IF EXISTS account_type;
  END IF;

  IF to_regclass('public.folder_competitor_items') IS NOT NULL THEN
    ALTER TABLE public.folder_competitor_items DROP COLUMN IF EXISTS qualification_rules;
  END IF;

  IF to_regclass('public.workspace_settings') IS NOT NULL THEN
    ALTER TABLE public.workspace_settings
      DROP COLUMN IF EXISTS qualification_rules,
      DROP COLUMN IF EXISTS creator_settings,
      DROP COLUMN IF EXISTS keyword_settings;
  END IF;

  IF to_regclass('public.workspace_watchlist') IS NOT NULL THEN
    IF EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'workspace_watchlist'
        AND column_name = 'creator_tracking_mode'
    ) THEN
      ALTER TABLE public.workspace_watchlist
        ADD COLUMN IF NOT EXISTS sweep_mode VARCHAR(32) NOT NULL DEFAULT 'metrics_only';
      UPDATE public.workspace_watchlist
      SET sweep_mode = CASE
        WHEN creator_tracking_mode = 'metrics_full_catalog' THEN 'full_sweep'
        ELSE 'metrics_only'
      END
      WHERE creator_tracking_mode IS NOT NULL;
      ALTER TABLE public.workspace_watchlist DROP CONSTRAINT IF EXISTS chk_ww_creator_mode;
      ALTER TABLE public.workspace_watchlist DROP COLUMN IF EXISTS creator_tracking_mode;
    END IF;
  END IF;

  IF to_regclass('public.campaign_tracked_pins') IS NOT NULL THEN
    DELETE FROM public.campaign_tracked_pins WHERE source_type = 'creator';
  END IF;
END $$`
]);

function isCleanSlateBaselineMigration(migration) {
  if (!migration || typeof migration !== 'object') return false;
  const version = String(migration.version || '').trim().toLowerCase();
  const name = String(migration.name || '').trim().toLowerCase();
  const filename = String(migration.filename || '').trim().toLowerCase();
  return version === '001' && (name === 'clean_schema' || filename === '001_clean_schema.sql');
}

export async function runCleanSlateRetirementCleanup(txOrSql, migration) {
  if (!isCleanSlateBaselineMigration(migration)) return 0;
  let executed = 0;
  for (const stmt of CLEAN_SLATE_RETIREMENT_STATEMENTS) {
    if (typeof txOrSql.unsafe === 'function') {
      await txOrSql.unsafe(stmt);
    } else {
      await txOrSql(stmt);
    }
    executed++;
  }
  return executed;
}

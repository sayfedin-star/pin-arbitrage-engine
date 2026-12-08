-- 002_workspace_settings_watchlist_and_defaults.sql
-- Forward migration:
-- 1. Adds dual independent Workspace Watchlist automation toggles
--    (`watchlist_daily_metrics_enabled`, `watchlist_full_sweep_enabled`, default TRUE).
-- 2. Raises canonical defaults for `min_repin_count` and `pin_graph_rules.min_repins` to 1500.
-- 3. Upgrades Workspace #1's default thresholds to 1500 cleanly without touching `pinterest_cookie_enc`.

ALTER TABLE public.workspace_settings
  ADD COLUMN IF NOT EXISTS watchlist_daily_metrics_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS watchlist_full_sweep_enabled BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE public.workspace_settings
  ALTER COLUMN min_repin_count SET DEFAULT 1500;

ALTER TABLE public.workspace_settings
  ALTER COLUMN pin_graph_rules SET DEFAULT '{"auto_trigger_enabled":false,"min_saves":100,"min_repins":1500,"max_pin_age_days":30,"match_mode":"any","linkless_only":false,"max_pages":20,"seed_dedup_days":14}'::jsonb;

UPDATE public.workspace_settings
SET
  min_repin_count = CASE
    WHEN min_repin_count = 20 THEN 1500
    ELSE min_repin_count
  END,
  pin_graph_rules = CASE
    WHEN jsonb_typeof(pin_graph_rules) = 'object'
      AND (NOT (pin_graph_rules ? 'min_repins') OR pin_graph_rules->>'min_repins' = '200')
    THEN jsonb_set(pin_graph_rules, '{min_repins}', '1500'::jsonb, true)
    ELSE pin_graph_rules
  END,
  updated_at = NOW()
WHERE workspace_id = 1
  AND (
    min_repin_count = 20
    OR (
      jsonb_typeof(pin_graph_rules) = 'object'
      AND (NOT (pin_graph_rules ? 'min_repins') OR pin_graph_rules->>'min_repins' = '200')
    )
  );

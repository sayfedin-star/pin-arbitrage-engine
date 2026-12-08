-- 003_related_engine_and_guest_discovery.sql
-- Forward migration:
-- 1. Adds `guest_only_discovery` (Pure Guest Zero-Cookie Discovery toggle, default FALSE)
--    to `public.workspace_settings`.
-- 2. Adds `engine_mode: "seo_pure"` default to `workspace_settings.pin_graph_rules`.
-- 3. Backfills `pin_graph_rules.engine_mode = "seo_pure"` idempotently on existing rows
--    (including Workspace #1) without touching `pinterest_cookie_enc` or `cookie_health`.

ALTER TABLE public.workspace_settings
  ADD COLUMN IF NOT EXISTS guest_only_discovery BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.workspace_settings
  ALTER COLUMN pin_graph_rules SET DEFAULT '{"auto_trigger_enabled":false,"min_saves":100,"min_repins":1500,"max_pin_age_days":30,"match_mode":"any","linkless_only":false,"max_pages":20,"seed_dedup_days":14,"engine_mode":"seo_pure"}'::jsonb;

UPDATE public.workspace_settings
SET
  pin_graph_rules = jsonb_set(pin_graph_rules, '{engine_mode}', '"seo_pure"'::jsonb, true),
  updated_at = NOW()
WHERE jsonb_typeof(pin_graph_rules) = 'object'
  AND NOT (pin_graph_rules ? 'engine_mode');

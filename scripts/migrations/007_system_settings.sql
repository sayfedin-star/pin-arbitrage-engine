-- ============================================================================
-- scripts/migrations/007_system_settings.sql
-- Version: 007 (system_settings)
--
-- Canonical V6 PR #41 Global System Settings Singleton:
--   - Creates `public.system_settings` global singleton (`id = 1`, `fillfactor = 80`)
--     storing global overnight pipeline stage toggles (`stage2_creator_sync`,
--     `stage3_taxonomy`, `stage4_creator_metrics`, `stage5_domain_intel`).
--   - Idempotently seeds singleton row `id = 1` with all 4 stages enabled.
--   - Leaves `public.domain_intelligence_rollup` strictly PK-only.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.system_settings (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  overnight_stages JSONB NOT NULL DEFAULT '{"stage2_creator_sync":true,"stage3_taxonomy":true,"stage4_creator_metrics":true,"stage5_domain_intel":true}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_system_settings_overnight_stages_obj CHECK (jsonb_typeof(overnight_stages) = 'object')
) WITH (fillfactor = 80);

INSERT INTO public.system_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

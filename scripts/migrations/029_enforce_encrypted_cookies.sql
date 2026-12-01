-- ============================================================================
-- scripts/migrations/029_enforce_encrypted_cookies.sql
-- Version: 029 (enforce_encrypted_cookies)
--
-- Wave 6 Strict Cookie Vault Cutover:
--   1. Normalizes whitespace-only `workspace_settings.pinterest_cookie_enc` to NULL.
--   2. Fails closed (SQLSTATE 23514) if any non-NULL row lacks the `enc:v1:`
--      AES-256-GCM envelope — operators must run
--      `node scripts/encrypt-workspace-cookies.mjs` first.
--   3. Idempotently enforces `chk_ws_settings_cookie_enc_v1` CHECK constraint
--      guaranteeing plaintext cookies can never be persisted at rest.
--
-- Strictly transactional, LF-only, zero BEGIN/COMMIT, zero CONCURRENTLY, 100% idempotent.
-- ============================================================================

UPDATE public.workspace_settings
SET pinterest_cookie_enc = NULL,
    updated_at = NOW()
WHERE pinterest_cookie_enc IS NOT NULL
  AND BTRIM(pinterest_cookie_enc) = '';

DO $$
DECLARE
  unencrypted_count INTEGER := 0;
BEGIN
  SELECT COUNT(*)::int INTO unencrypted_count
  FROM public.workspace_settings
  WHERE pinterest_cookie_enc IS NOT NULL
    AND pinterest_cookie_enc NOT LIKE 'enc:v1:%';

  IF unencrypted_count > 0 THEN
    RAISE EXCEPTION
      'Found % unencrypted pinterest_cookie_enc row(s) in public.workspace_settings. Run `node scripts/encrypt-workspace-cookies.mjs` with COOKIE_ENCRYPTION_KEY configured before applying Migration 029.',
      unencrypted_count
      USING ERRCODE = '23514';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_ws_settings_cookie_enc_v1'
      AND conrelid = 'public.workspace_settings'::regclass
  ) THEN
    ALTER TABLE public.workspace_settings
      ADD CONSTRAINT chk_ws_settings_cookie_enc_v1
      CHECK (pinterest_cookie_enc IS NULL OR pinterest_cookie_enc LIKE 'enc:v1:%');
  END IF;
END $$;

/**
 * tests/03-workspaces-auth-cookies.test.mjs
 *
 * Pure behavioral test entrypoint (< 120 LOC) orchestrating:
 * - Workspace context, strict cookie vault & cache busting
 * - Workspaces HTTP routes, dual auth gate, login lockout, CSRF & live cookie probe
 * - Transactional cookie encryption backfill script
 * - Phase 4A settings, watchlist sweep modes, campaign tracking & scoped cache invalidation
 */

import { describe, it } from 'node:test';

import {
  runCookieVaultEncryptFailClosedTests,
  runCookieVaultRejectPlaintextTests,
  runWorkspacePgErrorAndMissingKeyTests,
  runDefaultWorkspaceProtectionTests
} from './helpers/t03-workspace-cookie-vault-tests.mjs';
import {
  runWorkspacesHttpRoutesTests,
  runPublicAllowlistHealthRedactionTests,
  runSsrInvalidApiKeyRejectionTests,
  runCookieEncryptionBackfillTests
} from './helpers/t03-routes-allowlist-backfill-tests.mjs';
import { runLoginLockoutAndCsrfTests } from './helpers/t03-login-lockout-csrf-tests.mjs';
import { runWorkspaceCookieLiveProbeTests } from './helpers/t03-cookie-live-probe-tests.mjs';
import {
  runPhase4AConstantsAndNormalizationTests,
  runWorkspaceSettingsPersistenceTests
} from './helpers/t03-phase4a-settings-tests.mjs';
import { runWatchlistSweepModeAndDecodeTests } from './helpers/t03-phase4a-watchlist-tests.mjs';
import {
  runWorkspaceTxAndCacheInvalidationTests
} from './helpers/t03-phase4a-tx-invalidation-tests.mjs';
import { runWave2BWatchlistAndSettingsTests } from './helpers/t03-wave2b-watchlist-settings-tests.mjs';

describe('03. Workspace Context, Strict Cookie Vault & Cache Busting', () => {
  it('encrypts saved cookies as enc:v1: and fails closed with 503 when COOKIE_ENCRYPTION_KEY is absent', async () => {
    await runCookieVaultEncryptFailClosedTests();
  });

  it('rejects legacy plaintext rows (UNENCRYPTED_SECRET_REJECTED) and wrong-key decrypt failures without env/runtime fallback', async () => {
    await runCookieVaultRejectPlaintextTests();
  });

  it('rethrows PG/transport errors on WS1 without env/runtime fallback and enforces missing -> untested -> decrypt_failed -> missing cookie_health transitions', async () => {
    await runWorkspacePgErrorAndMissingKeyTests();
  });

  it('protects default & last-remaining workspace without touching retired tables and isolates cache keys & SSR workspace head', async () => {
    await runDefaultWorkspaceProtectionTests();
  });
});

describe('03. Workspaces HTTP Routes (/api/workspaces*, Retired /api/newborn/cookie & no-store)', () => {
  it('lists, switches (HttpOnly SameSite=Lax cookie), retires /api/newborn/cookie (404), writes encrypted cookie only to workspace_settings, and emits no-store', async () => {
    await runWorkspacesHttpRoutesTests();
  });
});

describe('03. Dual Auth Gate, Public Allowlist, Login Lockout, CSRF & Live Cookie Probe', () => {
  it('serves the exact public allowlist unauthenticated, redacts /api/health unauth vs full diagnostics auth, and redirects unauth SSR with open-redirect sanitization', async () => {
    await runPublicAllowlistHealthRedactionTests();
  });

  it('enforces PIN_NOT_CONFIGURED (503), HttpOnly SameSite=Strict session cookie, 5-failure 429 lockout ignoring spoofed X-Forwarded-For, and CSRF protection on cookie-authed mutations', async () => {
    await runLoginLockoutAndCsrfTests();
  });

  it('transitions POST /api/workspaces/cookie/test across missing, untested -> valid, valid -> expired, and decrypt_failed with zero network calls and zero cookie leaks', async () => {
    await runWorkspaceCookieLiveProbeTests();
  });

  it('rejects explicit invalid x-api-key on SSR routes even with a valid session cookie (P3-1) and returns 405 + Allow on static API sub-paths (P3-2)', async () => {
    await runSsrInvalidApiKeyRejectionTests();
  });
});

describe('03. Transactional Cookie Encryption Backfill Script', () => {
  it('skips safely on pre-012 DBs (to_regclass guard), encrypts plaintext, rotates prev-key, and flags duplicates without leaking secrets', async () => {
    await runCookieEncryptionBackfillTests();
  });
});

describe('03. Phase 4A Settings, Watchlist Sweep Modes, Campaign Tracking & Scoped Cache Invalidation', () => {
  it('enforces Phase 4A constants, sweep mode normalization, pin_graph_rules, related_pins_status, and assertFolderInWorkspace contract', async () => {
    await runPhase4AConstantsAndNormalizationTests();
  });

  it('persists watchlist_sweep_interval_days & related_pins_status on /api/workspaces/settings and migrates campaign tracking off newborn_candidates', async () => {
    await runWorkspaceSettingsPersistenceTests();
  });

  it('supports watchlist sweep_mode/is_paused/entity-delete, decodes HTML creator names, omits cross-tenant competitor_profiles updates, and scopes /api/cache/invalidate', async () => {
    await runWatchlistSweepModeAndDecodeTests();
  });

  it('wraps createWorkspace & addCampaignPinGraphSeeds in runInTx, supports legacy breakout_max_pin_age_days + fleet fallback, and dispatches GitHub workflow for full_sweep watchlisted creators', async () => {
    await runWorkspaceTxAndCacheInvalidationTests();
  });

  it('Wave 2B: enforces external FQDN Watchlist admission, workspace-scoped deletes, paused full_sweep manual Sync Now, Settings SSOT defaults, 7-day empty-annotation retry, and router POST forwarding', async () => {
    await runWave2BWatchlistAndSettingsTests();
  });
});

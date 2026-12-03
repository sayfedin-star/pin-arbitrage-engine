/**
 * tests/03-workspaces-auth-cookies.test.mjs
 *
 * Pure behavioral suite for multi-workspace CRUD, tenant switching,
 * strict `enc:v1:` cookie vault enforcement (zero plaintext fallback),
 * `UNENCRYPTED_SECRET_REJECTED` & wrong-key decrypt fail-closed handling,
 * default/last-workspace deletion guards, Phase 4A settings/watchlist/tracking contracts,
 * server-side `window.__PAE_ACTIVE_WORKSPACE_ID__` head rendering,
 * and `scripts/encrypt-workspace-cookies.mjs` transactional backfill.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  WORKSPACE_COOKIE_NAME,
  DEFAULT_WORKSPACE_SETTINGS,
  VALID_TRACKING_SOURCES,
  VALID_WATCHLIST_TYPES,
  VALID_WATCHLIST_SWEEP_MODES,
  VALID_CREATOR_TRACKING_MODES,
  VALID_WATCHLIST_SWEEP_INTERVALS,
  slugifyWorkspaceName,
  invalidateWorkspaceCache,
  normalizeWatchlistSweepMode,
  normalizePinGraphRules,
  buildRelatedPinsStatus,
  assertFolderInWorkspace,
  saveWorkspaceCookie,
  clearWorkspaceCookie,
  resolveWorkspaceRawCookie,
  getWorkspaceCookieStatus,
  resolveActivePinterestCookie,
  createWorkspace,
  deleteWorkspace
} from '../src/modules/workspaces/context.mjs';
import {
  addCampaignTrackedPins,
  listCampaignTrackedPins,
  getCampaignTrackedPinsSummary,
  syncCampaignTopNSerpPins,
  removeCampaignTrackedPin,
  addCampaignPinGraphSeeds,
  normalizeWatchlistEntityKey,
  listWatchlist,
  upsertWatchlistItem,
  updateWatchlistItem,
  removeWatchlistItemByEntity
} from '../src/modules/workspaces/tracking.mjs';
import {
  crossoverCache,
  pulseMemoryCache
} from '../src/lib/cache-registry.mjs';
import {
  tripPinterestCircuitBreaker,
  resetPinterestCircuitBreaker
} from '../src/http/security-and-response.mjs';
import { getNewbornCookieStatus } from '../src/modules/newborn/settings.mjs';
import {
  encryptSecret,
  buildWorkspaceCookieAad,
  isEncryptedSecret
} from '../src/lib/secret-crypto.mjs';
import { buildCanonicalCacheKey, requestContextStorage } from '../src/http/security-and-response.mjs';
import {
  SESSION_COOKIE_NAME,
  CSRF_HEADER_NAME,
  CSRF_META_NAME,
  _resetLoginRateLimiterForTest
} from '../src/http/auth-gate.mjs';
import { sanitizeNextRedirectPath } from '../src/lib/validators.mjs';
import { renderSharedDocumentHead } from '../src/ui/shared-head.mjs';
import { encryptWorkspaceCookies } from '../scripts/encrypt-workspace-cookies.mjs';
import {
  TEST_ENCRYPTION_KEY_HEX,
  TEST_PREV_ENCRYPTION_KEY_HEX,
  TEST_API_KEY,
  TEST_SHIELD_PIN,
  createMockSql,
  makeTestApp,
  loginTestSession,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';

describe('03. Workspace Context, Strict Cookie Vault & Cache Busting', () => {
  it('encrypts saved cookies as enc:v1: and fails closed with 503 when COOKIE_ENCRYPTION_KEY is absent', async () => {
    assert.equal(WORKSPACE_COOKIE_NAME, 'pae_workspace_id');
    assert.equal(DEFAULT_WORKSPACE_SETTINGS.default_serp_top_n, 20);
    assert.equal(slugifyWorkspaceName('  Kitchen & Garden! '), 'kitchen-garden');

    let storedCiphertext = '';
    const sql = createMockSql((query, vals) => {
      if (query.includes('INSERT INTO workspace_settings')) {
        storedCiphertext = String(vals[1] || '');
        return [{ workspace_id: vals[0], pinterest_cookie_enc: storedCiphertext }];
      }
      if (query.includes('pinterest_cookie_enc') && query.includes('FROM workspace_settings')) {
        return [{ pinterest_cookie_enc: storedCiphertext }];
      }
      return [];
    });

    const env = { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX };
    const saved = await saveWorkspaceCookie(sql, 2, '_pinterest_sess=ws2SecretToken; _auth=1', { env });
    assert.equal(saved.has_cookie, true);
    assert.equal(isEncryptedSecret(storedCiphertext), true);
    assert.ok(!storedCiphertext.includes('ws2SecretToken'));

    const resolved = await resolveWorkspaceRawCookie(sql, 2, { env });
    assert.equal(resolved.rawCookie, '_pinterest_sess=ws2SecretToken; _auth=1');
    assert.equal(resolved.decryptFailed, false);

    // Missing encryption key fails closed with 503
    await assert.rejects(
      () => saveWorkspaceCookie(sql, 2, '_pinterest_sess=blockedToken; _auth=1', {
        env: { COOKIE_ENCRYPTION_KEY: '' }
      }),
      (err) => err.status === 503 && err.code === 'COOKIE_ENCRYPTION_KEY_MISSING'
    );
  });

  it('rejects legacy plaintext rows (UNENCRYPTED_SECRET_REJECTED) and wrong-key decrypt failures without env/runtime fallback', async () => {
    // 1. Legacy plaintext row rejected
    const plaintextSql = createMockSql((query) => {
      if (query.includes('AS has_cookie') && query.includes('FROM workspace_settings')) {
        return [{ has_cookie: true, updated_at: new Date().toISOString() }];
      }
      if (query.includes('pinterest_cookie_enc') && query.includes('FROM workspace_settings')) {
        return [{ pinterest_cookie_enc: '_pinterest_sess=rawUnencryptedRow; _auth=1' }];
      }
      return [];
    });

    const env = { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX };
    const raw = await resolveWorkspaceRawCookie(plaintextSql, 1, { env });
    assert.equal(raw.rawCookie, '');
    assert.equal(raw.decryptFailed, true);
    assert.equal(raw.errorCode, 'UNENCRYPTED_SECRET_REJECTED');

    const status = await getWorkspaceCookieStatus(plaintextSql, 1);
    assert.equal(status.workspace_id, 1);
    assert.equal(status.has_cookie, true);

    const app = makeTestApp({ sql: plaintextSql, env });
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/api/workspaces/cookie',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
      });
      assert.equal(res.statusCode, 200);
      assert.match(String(res.headers['cache-control'] || ''), /no-store/i);
      const body = res.json();
      assert.equal(body.has_cookie, false);
      assert.equal(body.misconfigured, true);
      assert.equal(body.error_code, 'UNENCRYPTED_SECRET_REJECTED');
      assert.ok(!res.body.includes('rawUnencryptedRow'));
    } finally {
      await app.close();
    }

    // 2. Wrong-key AES-GCM decrypt failure NEVER falls back to runtimeCookie or env.PINTEREST_COOKIE
    const badCipher = encryptSecret('_pinterest_sess=encryptedUnderKey1; _auth=1', {
      aad: buildWorkspaceCookieAad(1),
      env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }
    });
    const wrongKeySql = createMockSql((query) => {
      if (query.includes('AS has_cookie')) return [{ has_cookie: true, updated_at: '2026-11-29T00:00:00Z' }];
      if (query.includes('pinterest_cookie_enc')) return [{ pinterest_cookie_enc: badCipher }];
      return [];
    });
    const wrongKeyEnv = {
      NODE_ENV: 'production',
      ENVIRONMENT: 'production',
      COOKIE_ENCRYPTION_KEY: TEST_PREV_ENCRYPTION_KEY_HEX,
      PINTEREST_COOKIE: '_pinterest_sess=fallbackEnvMustNotLeak; _auth=1'
    };
    const activeFail = await resolveActivePinterestCookie(wrongKeySql, {
      workspaceId: 1,
      env: wrongKeyEnv,
      runtimeCookie: '_pinterest_sess=runtimeMustNotLeak; _auth=1'
    });
    assert.equal(activeFail.decryptFailed, true);
    assert.equal(activeFail.hasCookie, false);
    assert.equal(activeFail.rawCookie, '');

    const nbStatus = await getNewbornCookieStatus(wrongKeySql, wrongKeyEnv, { workspaceId: 1 });
    assert.equal(nbStatus.has_cookie, false);
    assert.equal(nbStatus.is_configured, false);
    assert.equal(nbStatus.misconfigured, true);
    assert.equal(nbStatus.status, 'misconfigured');

    // Workspace 2+ never inherits Workspace 1 or global env cookie
    const ws2Active = await resolveActivePinterestCookie(plaintextSql, {
      workspaceId: 2,
      env: { ...env, PINTEREST_COOKIE: '_pinterest_sess=globalFallback; _auth=1' }
    });
    assert.equal(ws2Active.rawCookie, '');
    assert.equal(ws2Active.decryptFailed, true);
  });

  it('rethrows PG/transport errors on WS1 without env/runtime fallback and enforces missing -> untested -> decrypt_failed -> missing cookie_health transitions', async () => {
    const dbErr = Object.assign(new Error('PG connection refused'), { code: 'ECONNREFUSED' });
    const failingSql = createMockSql(() => {
      throw dbErr;
    });
    const envWithFallback = {
      COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX,
      PINTEREST_COOKIE: '_pinterest_sess=envFallbackMustNeverRunOnDbError; _auth=1'
    };

    await assert.rejects(
      () => resolveWorkspaceRawCookie(failingSql, 1, { env: envWithFallback }),
      (err) => err === dbErr || err?.code === 'ECONNREFUSED'
    );
    await assert.rejects(
      () => resolveActivePinterestCookie(failingSql, {
        workspaceId: 1,
        env: envWithFallback,
        runtimeCookie: '_pinterest_sess=runtimeFallbackMustNeverRunOnDbError; _auth=1'
      }),
      (err) => err === dbErr || err?.code === 'ECONNREFUSED'
    );

    // Stateful mock for cookie_health transitions: missing -> untested -> decrypt_failed -> missing
    let wsRow = {
      pinterest_cookie_enc: null,
      cookie_health: 'missing',
      cookie_checked_at: null,
      cookie_last_error: null,
      updated_at: null
    };
    const stateSql = createMockSql((query, vals) => {
      if (query.includes('INSERT INTO workspace_settings') && query.includes('pinterest_cookie_enc')) {
        wsRow = {
          pinterest_cookie_enc: String(vals[1] || ''),
          cookie_health: 'untested',
          cookie_checked_at: null,
          cookie_last_error: null,
          updated_at: '2026-12-01T00:00:00Z'
        };
        return [wsRow];
      }
      if (query.includes('UPDATE workspace_settings') && query.includes('pinterest_cookie_enc = NULL')) {
        wsRow = {
          pinterest_cookie_enc: null,
          cookie_health: 'missing',
          cookie_checked_at: null,
          cookie_last_error: null,
          updated_at: '2026-12-01T00:01:00Z'
        };
        return [wsRow];
      }
      if (query.includes('AS has_cookie') && query.includes('FROM workspace_settings')) {
        return [{
          has_cookie: Boolean(wsRow.pinterest_cookie_enc),
          cookie_health: wsRow.cookie_health,
          cookie_checked_at: wsRow.cookie_checked_at,
          cookie_last_error: wsRow.cookie_last_error,
          updated_at: wsRow.updated_at
        }];
      }
      if (query.includes('SELECT pinterest_cookie_enc') && query.includes('FROM workspace_settings')) {
        return [{ pinterest_cookie_enc: wsRow.pinterest_cookie_enc }];
      }
      return [];
    });

    // 1. missing
    const initStatus = await getWorkspaceCookieStatus(stateSql, 2);
    assert.equal(initStatus.cookie_health, 'missing');
    assert.equal(initStatus.has_cookie, false);

    // 2. save -> untested
    const saved = await saveWorkspaceCookie(stateSql, 2, '_pinterest_sess=freshWs2Cookie_12345; _auth=1', {
      env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }
    });
    assert.equal(saved.cookie_health, 'untested');
    assert.equal(saved.cookie_checked_at, null);
    assert.equal(saved.cookie_last_error, null);
    const afterSave = await getWorkspaceCookieStatus(stateSql, 2);
    assert.equal(afterSave.cookie_health, 'untested');

    // 3. decrypt_failed on wrong key via HTTP route
    const wrongKeyApp = makeTestApp({
      sql: stateSql,
      env: { COOKIE_ENCRYPTION_KEY: TEST_PREV_ENCRYPTION_KEY_HEX }
    });
    try {
      const decFailRes = await wrongKeyApp.inject({
        method: 'GET',
        url: '/api/workspaces/cookie',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
      });
      assert.equal(decFailRes.statusCode, 200);
      const decBody = decFailRes.json();
      assert.equal(decBody.cookie_health, 'decrypt_failed');
      assert.equal(decBody.misconfigured, true);
    } finally {
      await wrongKeyApp.close();
    }

    // 4. clear -> missing
    const cleared = await clearWorkspaceCookie(stateSql, 2);
    assert.equal(cleared.cookie_health, 'missing');
    assert.equal(cleared.has_cookie, false);
    const afterClear = await getWorkspaceCookieStatus(stateSql, 2);
    assert.equal(afterClear.cookie_health, 'missing');

    // 5. Empty DB vault + env.PINTEREST_COOKIE: WS1 surfaces cookie_health='untested' with has_cookie=true; WS2 stays missing
    const emptyVaultSql = createMockSql((query) => {
      if (query.includes('AS has_cookie') && query.includes('FROM workspace_settings')) {
        return [{
          has_cookie: false,
          cookie_health: 'missing',
          cookie_checked_at: null,
          cookie_last_error: null,
          updated_at: null
        }];
      }
      if (query.includes('SELECT pinterest_cookie_enc') && query.includes('FROM workspace_settings')) {
        return [{ pinterest_cookie_enc: null }];
      }
      if (query.includes('FROM workspaces')) {
        if (query.includes('WHERE id =')) {
          return [{ id: 2, name: 'WS 2', slug: 'ws-2', icon: 'briefcase', is_default: false }];
        }
        return [
          { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true },
          { id: 2, name: 'WS 2', slug: 'ws-2', icon: 'briefcase', is_default: false }
        ];
      }
      return [];
    });
    const envFallbackApp = makeTestApp({
      sql: emptyVaultSql,
      env: {
        COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX,
        PINTEREST_COOKIE: '_pinterest_sess=ws1EnvFallbackCookie_999; _auth=1'
      }
    });
    try {
      const ws1Res = await envFallbackApp.inject({
        method: 'GET',
        url: '/api/workspaces/cookie',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
      });
      assert.equal(ws1Res.statusCode, 200);
      const ws1Body = ws1Res.json();
      assert.equal(ws1Body.has_cookie, true);
      assert.equal(ws1Body.is_configured, true);
      assert.equal(ws1Body.cookie_health, 'untested');

      const ws2Res = await envFallbackApp.inject({
        method: 'GET',
        url: '/api/workspaces/cookie',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
      });
      assert.equal(ws2Res.statusCode, 200);
      const ws2Body = ws2Res.json();
      assert.equal(ws2Body.workspace_id, 2);
      assert.equal(ws2Body.has_cookie, false);
      assert.equal(ws2Body.is_configured, false);
      assert.equal(ws2Body.cookie_health, 'missing');
    } finally {
      await envFallbackApp.close();
    }
  });

  it('protects default & last-remaining workspace without touching retired tables and isolates cache keys & SSR workspace head', async () => {
    const defaultOnlySql = createMockSql((query) => {
      if (query.includes('FROM workspaces') && query.includes('WHERE id =')) {
        return [{ id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true }];
      }
      return [];
    });
    await assert.rejects(
      () => deleteWorkspace(defaultOnlySql, 1),
      (err) => err.status === 400 && /default workspace/i.test(err.message)
    );

    const singleWsSql = createMockSql((query) => {
      if (query.includes('FROM workspaces') && query.includes('WHERE id =')) {
        return [{ id: 3, name: 'Only WS', slug: 'only-ws', icon: 'briefcase', is_default: false }];
      }
      if (query.includes('FROM workspaces w')) {
        return [{ id: 3, name: 'Only WS', slug: 'only-ws', icon: 'briefcase', is_default: false }];
      }
      return [];
    });
    await assert.rejects(
      () => deleteWorkspace(singleWsSql, 3),
      (err) => err.status === 400 && /last remaining workspace/i.test(err.message)
    );

    const multiWsSql = createMockSql((query) => {
      if (query.includes('FROM workspaces') && query.includes('WHERE id =')) {
        return [{ id: 3, name: 'Test WS', slug: 'test-ws', icon: 'briefcase', is_default: false }];
      }
      if (query.includes('FROM workspaces w')) {
        return [
          { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true },
          { id: 3, name: 'Test WS', slug: 'test-ws', icon: 'briefcase', is_default: false }
        ];
      }
      if (query.includes('DELETE FROM workspaces')) {
        return [{ id: 3, name: 'Test WS', slug: 'test-ws' }];
      }
      return [];
    });

    const deleted = await deleteWorkspace(multiWsSql, 3);
    assert.equal(deleted.id, 3);
    assert.equal(deleted.slug, 'test-ws');

    // Phase 4A: deleteWorkspace must never touch retired transitional tables
    const retiredSqlCall = multiWsSql.calls.find((c) => /DELETE FROM app_settings/i.test(c.sql));
    assert.equal(retiredSqlCall, undefined, 'deleteWorkspace must not query retired settings table');
    invalidateWorkspaceCache(multiWsSql);

    // M5: Server-side window.__PAE_ACTIVE_WORKSPACE_ID__ head rendering
    const headHtml = requestContextStorage.run({ workspaceId: 2 }, () => renderSharedDocumentHead({ title: 'Test Studio' }));
    assert.ok(headHtml.includes('window.__PAE_ACTIVE_WORKSPACE_ID__=2;'));

    // Canonical cache keys strictly isolate WS1 vs WS2
    for (const ns of ['keywords:pins', 'creators:boards', 'api:overview', 'search:autocomplete']) {
      const k1 = buildCanonicalCacheKey(ns, { workspace_id: 1, q: 'soup' });
      const k2 = buildCanonicalCacheKey(ns, { workspace_id: 2, q: 'soup' });
      assert.ok(k1.startsWith(`ws:1:${ns}`));
      assert.ok(k2.startsWith(`ws:2:${ns}`));
      assert.notEqual(k1, k2);
    }
  });
});

describe('03. Workspaces HTTP Routes (/api/workspaces*, Retired /api/newborn/cookie & no-store)', () => {
  it('lists, switches (HttpOnly SameSite=Lax cookie), retires /api/newborn/cookie (404), writes encrypted cookie only to workspace_settings, and emits no-store', async () => {
    const encryptedWs1 = encryptSecret('_pinterest_sess=superSecretCookie999; _auth=1', {
      aad: buildWorkspaceCookieAad(1),
      env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }
    });
    const workspaceCookieWrites = [];

    const sql = createMockSql((query, vals) => {
      if (/INSERT INTO workspace_settings/i.test(query) && /pinterest_cookie_enc/i.test(query)) {
        workspaceCookieWrites.push({ wid: Number(vals[0]), stored: vals[1] });
        return [{ workspace_id: vals[0], pinterest_cookie_enc: vals[1] }];
      }
      if (query.includes('FROM workspaces w')) {
        return [
          { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, folders_count: 1, watchlist_count: 0 },
          { id: 2, name: 'Food Niche', slug: 'food-niche', icon: 'flame', is_default: false, folders_count: 0, watchlist_count: 0 }
        ];
      }
      if (query.includes('FROM workspaces') && query.includes('WHERE id =')) {
        return [{ id: 2, name: 'Food Niche', slug: 'food-niche', icon: 'flame', is_default: false }];
      }
      if (query.includes('AS has_cookie') && query.includes('FROM workspace_settings')) {
        return [{ has_cookie: true, updated_at: '2026-11-29T00:00:00Z' }];
      }
      if (query.includes('pinterest_cookie_enc') && query.includes('FROM workspace_settings')) {
        return [{ pinterest_cookie_enc: encryptedWs1 }];
      }
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      const listRes = await app.inject({
        method: 'GET',
        url: '/api/workspaces',
        headers: { 'x-api-key': TEST_API_KEY }
      });
      assert.equal(listRes.statusCode, 200);
      assert.equal(listRes.json().workspaces.length, 2);

      const switchRes = await app.inject({
        method: 'POST',
        url: '/api/workspaces/switch',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: { workspace_id: 2 }
      });
      assert.equal(switchRes.statusCode, 200);
      const setCookie = String(switchRes.headers['set-cookie'] || '');
      assert.match(setCookie, /pae_workspace_id=2/);
      assert.match(setCookie, /HttpOnly/i);
      assert.match(setCookie, /SameSite=Lax/i);

      // Retired /api/newborn/cookie returns 404
      const retiredNbCookie = await app.inject({
        method: 'POST',
        url: '/api/newborn/cookie',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: { cookie: '_pinterest_sess=shouldNotBeAccepted; _auth=1' }
      });
      assert.equal(retiredNbCookie.statusCode, 404);

      // Canonical POST /api/workspaces/cookie writes encrypted ciphertext ONLY to workspace_settings
      const saveCookieRes = await app.inject({
        method: 'POST',
        url: '/api/workspaces/cookie',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: { cookie: '_pinterest_sess=ws1FreshToken_123456; _auth=1' }
      });
      assert.equal(saveCookieRes.statusCode, 200);
      assert.match(String(saveCookieRes.headers['cache-control'] || ''), /no-store/i);
      assert.equal(workspaceCookieWrites.length, 1);
      assert.equal(isEncryptedSecret(workspaceCookieWrites[0].stored), true);

      const cookieRes = await app.inject({
        method: 'GET',
        url: '/api/workspaces/cookie',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
      });
      assert.equal(cookieRes.statusCode, 200);
      assert.match(String(cookieRes.headers['cache-control'] || ''), /no-store/i);
      const body = cookieRes.json();
      assert.equal(body.has_cookie, true);
      assert.equal(body.preview, '[CONFIGURED]');
      assert.ok(!cookieRes.body.includes('superSecretCookie999'));

      // Unauthenticated /api/workspaces/settings & /api/watchlist must fail closed with 401
      const unauthSettingsRes = await app.inject({ method: 'GET', url: '/api/workspaces/settings' });
      assert.equal(unauthSettingsRes.statusCode, 401);
      assert.equal(unauthSettingsRes.json().error, 'UNAUTHORIZED');

      const unauthWatchlistRes = await app.inject({ method: 'GET', url: '/api/watchlist' });
      assert.equal(unauthWatchlistRes.statusCode, 401);
      assert.equal(unauthWatchlistRes.json().error, 'UNAUTHORIZED');

      // Authenticated /api/workspaces/settings & /api/watchlist emit private no-store
      const wsSettingsRes = await app.inject({
        method: 'GET',
        url: '/api/workspaces/settings',
        headers: { 'x-api-key': TEST_API_KEY }
      });
      assert.equal(wsSettingsRes.statusCode, 200);
      assert.match(String(wsSettingsRes.headers['cache-control'] || ''), /no-store/i);

      const wlRes = await app.inject({
        method: 'GET',
        url: '/api/watchlist',
        headers: { 'x-api-key': TEST_API_KEY }
      });
      assert.equal(wlRes.statusCode, 200);
      assert.match(String(wlRes.headers['cache-control'] || ''), /no-store/i);
    } finally {
      await app.close();
    }
  });
});

describe('03. Dual Auth Gate, Public Allowlist, Login Lockout, CSRF & Live Cookie Probe', () => {
  it('serves the exact public allowlist unauthenticated, redacts /api/health unauth vs full diagnostics auth, and redirects unauth SSR with open-redirect sanitization', async () => {
    assert.equal(SESSION_COOKIE_NAME, 'pae_session');
    assert.equal(CSRF_HEADER_NAME, 'x-csrf-token');
    assert.equal(CSRF_META_NAME, 'csrf-token');

    // Direct open-redirect sanitization checks
    assert.equal(sanitizeNextRedirectPath('//evil.com'), '/');
    assert.equal(sanitizeNextRedirectPath('/\\evil.com'), '/');
    assert.equal(sanitizeNextRedirectPath('https://evil.com/phish'), '/');
    assert.equal(sanitizeNextRedirectPath('javascript:alert(1)'), '/');
    assert.equal(sanitizeNextRedirectPath('/login'), '/');
    assert.equal(sanitizeNextRedirectPath('/radar?folder_id=42'), '/radar?folder_id=42');

    const sql = createMockSql((q) => {
      if (q.includes('SELECT 1')) return [{ alive: 1 }];
      return [];
    });
    const app = makeTestApp({ sql });
    try {
      // Exact public allowlist returns 200 unauthenticated
      for (const pubPath of ['/login', '/pae-shell.js', '/assets/js/radar.js', '/favicon.ico']) {
        const res = await app.inject({ method: 'GET', url: pubPath });
        assert.equal(res.statusCode, 200, `Public route GET ${pubPath} must return 200 unauthenticated`);
      }

      // External unauthenticated GET /api/health returns minimal payload without commit/pool (even with spoofed X-Forwarded-For)
      const extSpoofHealth = await app.inject({
        method: 'GET',
        url: '/api/health',
        remoteAddress: '10.0.0.42',
        headers: { 'x-forwarded-for': '127.0.0.1' }
      });
      assert.equal(extSpoofHealth.statusCode, 200);
      const extSpoofBody = extSpoofHealth.json();
      assert.equal(extSpoofBody.ok, true);
      assert.equal(extSpoofBody.status, 'healthy');
      assert.equal(extSpoofBody.commit, undefined, 'External unauthenticated /api/health must omit commit even with spoofed XFF');
      assert.equal(extSpoofBody.pool, undefined, 'External unauthenticated /api/health must omit pool');

      // Trusted-proxy forwarded external client on /api/health also stays minimal without commit/pool
      const proxiedExtHealth = await app.inject({
        method: 'GET',
        url: '/api/health',
        remoteAddress: '127.0.0.1',
        headers: { 'x-forwarded-for': '198.51.100.25' }
      });
      assert.equal(proxiedExtHealth.statusCode, 200);
      const proxiedExtBody = proxiedExtHealth.json();
      assert.equal(proxiedExtBody.ok, true);
      assert.equal(proxiedExtBody.status, 'healthy');
      assert.equal(proxiedExtBody.commit, undefined, 'Trusted-proxy forwarded external /api/health must omit commit');
      assert.equal(proxiedExtBody.pool, undefined, 'Trusted-proxy forwarded external /api/health must omit pool');

      // Loopback unauthenticated GET /api/health includes commit for local ops probes while omitting pool & background_queue
      for (const loopbackAddr of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
        const loopbackHealth = await app.inject({
          method: 'GET',
          url: '/api/health',
          remoteAddress: loopbackAddr
        });
        assert.equal(loopbackHealth.statusCode, 200);
        const loopbackBody = loopbackHealth.json();
        assert.equal(loopbackBody.ok, true);
        assert.equal(loopbackBody.status, 'healthy');
        assert.ok(
          typeof loopbackBody.commit === 'string' && loopbackBody.commit.length > 0,
          `Loopback (${loopbackAddr}) unauthenticated /api/health must expose commit`
        );
        assert.equal(loopbackBody.pool, undefined, `Loopback (${loopbackAddr}) unauthenticated /api/health must omit pool`);
        assert.equal(loopbackBody.background_queue, undefined, `Loopback (${loopbackAddr}) unauthenticated /api/health must omit background_queue`);
      }

      // Authenticated GET /api/health returns full diagnostics with commit & pool
      const apiKeyHealth = await app.inject({
        method: 'GET',
        url: '/api/health',
        headers: { 'x-api-key': TEST_API_KEY }
      });
      assert.equal(apiKeyHealth.statusCode, 200);
      const authBody = apiKeyHealth.json();
      assert.equal(authBody.ok, true);
      assert.equal(authBody.status, 'healthy');
      assert.equal(typeof authBody.commit, 'string');
      assert.ok(authBody.pool && typeof authBody.pool === 'object');

      // Unauthenticated SSR routes redirect 302 -> /login?next=<safePath>
      const ssrRadar = await app.inject({ method: 'GET', url: '/radar?folder_id=42' });
      assert.equal(ssrRadar.statusCode, 302);
      const radarLoc = new URL(String(ssrRadar.headers.location || ''), 'http://localhost');
      assert.equal(radarLoc.pathname, '/login');
      assert.equal(radarLoc.searchParams.get('next'), '/radar?folder_id=42');

      const ssrCreators = await app.inject({ method: 'GET', url: '/creators' });
      assert.equal(ssrCreators.statusCode, 302);
      const creatorsLoc = new URL(String(ssrCreators.headers.location || ''), 'http://localhost');
      assert.equal(creatorsLoc.pathname, '/login');
      assert.equal(creatorsLoc.searchParams.get('next'), '/creators');

      // Open-redirect targets passed via login next are sanitized to '/'
      _resetLoginRateLimiterForTest();
      try {
        for (const badNext of ['//evil.com', '/\\evil.com', 'https://evil.com']) {
          const loginPageRes = await app.inject({
            method: 'GET',
            url: `/login?next=${encodeURIComponent(badNext)}`
          });
          assert.equal(loginPageRes.statusCode, 200);
          assert.equal(loginPageRes.body.includes(badNext), false, `GET /login must sanitize open redirect ${badNext}`);

          const loginPost = await loginTestSession(app, { pin: TEST_SHIELD_PIN, next: badNext });
          assert.equal(loginPost.res.statusCode, 200);
          assert.equal(loginPost.res.json().redirect_to, '/', `POST /api/auth/login must sanitize ${badNext} to '/'`);
        }

        const safeLoginPost = await loginTestSession(app, { pin: TEST_SHIELD_PIN, next: '/radar?folder_id=42' });
        assert.equal(safeLoginPost.res.statusCode, 200);
        assert.equal(safeLoginPost.res.json().redirect_to, '/radar?folder_id=42');
      } finally {
        _resetLoginRateLimiterForTest();
      }
    } finally {
      await app.close();
    }
  });

  it('enforces PIN_NOT_CONFIGURED (503), HttpOnly SameSite=Strict session cookie, 5-failure 429 lockout ignoring spoofed X-Forwarded-For, and CSRF protection on cookie-authed mutations', async () => {
    // 1. 503 PIN_NOT_CONFIGURED when SHIELD_PIN is unset
    const noPinApp = makeTestApp({ env: { SHIELD_PIN: '' } });
    try {
      const noPinRes = await noPinApp.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'content-type': 'application/json' },
        payload: { pin: TEST_SHIELD_PIN }
      });
      assert.equal(noPinRes.statusCode, 503);
      assert.equal(noPinRes.json().error, 'PIN_NOT_CONFIGURED');
    } finally {
      await noPinApp.close();
    }

    // 2. Login cookie attributes, brute-force lockout & spoofed X-Forwarded-For resistance
    const sql = createMockSql((q) => {
      if (q.includes('SELECT 1')) return [{ alive: 1 }];
      if (q.includes('FROM workspaces w')) {
        return [
          { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
          { id: 2, name: 'Food Niche', slug: 'food-niche', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (q.includes('FROM workspaces') && q.includes('WHERE id =')) {
        return [{ id: 2, name: 'Food Niche', slug: 'food-niche', icon: 'flame', is_default: false }];
      }
      if (q.includes('INSERT INTO workspace_settings') || q.includes('FROM workspace_settings')) {
        return [{
          workspace_id: 1,
          max_pin_age_days: 21,
          min_repin_count: 20,
          min_save_count: 0,
          default_serp_top_n: 20,
          execution_mode: 'fleet',
          extraction_targets: {},
          pin_graph_rules: {},
          has_cookie: false,
          cookie_health: 'missing',
          cookie_checked_at: null,
          cookie_last_error: null,
          rule_profiles: [],
          updated_at: '2026-12-01T00:00:00Z'
        }];
      }
      return [];
    });

    const app = makeTestApp({ sql });
    _resetLoginRateLimiterForTest();
    try {
      // Wrong PIN attempts 1..5 from untrusted remoteAddress 203.0.113.10 with rotating spoofed X-Forwarded-For -> 401
      for (let attempt = 1; attempt <= 5; attempt++) {
        const wrongRes = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          remoteAddress: '203.0.113.10',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': `198.51.100.${attempt}`
          },
          payload: { pin: '000000' }
        });
        assert.equal(wrongRes.statusCode, 401, `Wrong PIN attempt ${attempt} must return 401`);
      }

      // 6th attempt from same untrusted remoteAddress with a new spoofed X-Forwarded-For -> 429 + Retry-After: 600
      const lockedRes = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: '203.0.113.10',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '192.0.2.99'
        },
        payload: { pin: TEST_SHIELD_PIN }
      });
      assert.equal(lockedRes.statusCode, 429, '6th login attempt from untrusted IP must be locked out even with spoofed X-Forwarded-For');
      assert.equal(String(lockedRes.headers['retry-after'] || ''), '600');

      // Different IP (198.51.100.20) logs in cleanly with valid PIN and gets strict pae_session cookie + CSRF token
      const session = await loginTestSession(app, {
        pin: TEST_SHIELD_PIN,
        remoteAddress: '198.51.100.20'
      });
      assert.equal(session.res.statusCode, 200);
      const loginBody = session.res.json();
      assert.equal(loginBody.success, true);
      assert.equal(loginBody.authenticated, true);
      assert.ok(session.csrfToken.length >= 16);
      assert.match(session.setCookie, /^pae_session=/);
      assert.match(session.setCookie, /HttpOnly/i);
      assert.match(session.setCookie, /SameSite=Strict/i);
      assert.match(session.setCookie, /Path=\//i);
      assert.match(session.setCookie, /Max-Age=604800/i);

      // Cookie-authenticated SSR injects matching csrf-token meta tag & /api/health returns full diagnostics
      const ssrWithCookie = await app.inject({
        method: 'GET',
        url: '/radar',
        headers: { cookie: session.cookie }
      });
      assert.equal(ssrWithCookie.statusCode, 200);
      assert.ok(ssrWithCookie.body.includes(`<meta name="${CSRF_META_NAME}" content="${session.csrfToken}">`));

      const healthWithCookie = await app.inject({
        method: 'GET',
        url: '/api/health',
        headers: { cookie: session.cookie }
      });
      assert.equal(healthWithCookie.statusCode, 200);
      assert.equal(typeof healthWithCookie.json().commit, 'string');
      assert.ok(healthWithCookie.json().pool && typeof healthWithCookie.json().pool === 'object');

      // Cookie-authenticated mutating requests enforce CSRF header + same-origin Origin / Sec-Fetch-Site
      const mutations = [
        { method: 'POST', url: '/api/workspaces/switch', payload: { workspace_id: 2 } },
        { method: 'PATCH', url: '/api/workspaces/settings', payload: { max_pin_age_days: 21 } },
        { method: 'POST', url: '/api/auth/logout', payload: {} }
      ];

      for (const mut of mutations) {
        const missingCsrf = await app.inject({
          method: mut.method,
          url: mut.url,
          headers: {
            host: 'app.hymum.com',
            origin: 'https://app.hymum.com',
            'content-type': 'application/json',
            cookie: session.cookie
          },
          payload: mut.payload
        });
        assert.equal(missingCsrf.statusCode, 403, `${mut.method} ${mut.url} without CSRF token must return 403`);
        assert.equal(missingCsrf.json().error, 'CSRF_REJECTED');

        const wrongCsrf = await app.inject({
          method: mut.method,
          url: mut.url,
          headers: {
            host: 'app.hymum.com',
            origin: 'https://app.hymum.com',
            'content-type': 'application/json',
            cookie: session.cookie,
            [CSRF_HEADER_NAME]: 'forged-invalid-csrf-token'
          },
          payload: mut.payload
        });
        assert.equal(wrongCsrf.statusCode, 403, `${mut.method} ${mut.url} with wrong CSRF token must return 403`);
        assert.equal(wrongCsrf.json().error, 'CSRF_REJECTED');

        const badOrigin = await app.inject({
          method: mut.method,
          url: mut.url,
          headers: {
            host: 'app.hymum.com',
            origin: 'https://evil.example',
            'content-type': 'application/json',
            cookie: session.cookie,
            [CSRF_HEADER_NAME]: session.csrfToken
          },
          payload: mut.payload
        });
        assert.equal(badOrigin.statusCode, 403, `${mut.method} ${mut.url} with mismatched Origin must return 403`);
        assert.equal(badOrigin.json().error, 'CSRF_REJECTED');

        const crossSite = await app.inject({
          method: mut.method,
          url: mut.url,
          headers: {
            host: 'app.hymum.com',
            origin: 'https://app.hymum.com',
            'sec-fetch-site': 'cross-site',
            'content-type': 'application/json',
            cookie: session.cookie,
            [CSRF_HEADER_NAME]: session.csrfToken
          },
          payload: mut.payload
        });
        assert.equal(crossSite.statusCode, 403, `${mut.method} ${mut.url} with Sec-Fetch-Site: cross-site must return 403`);
        assert.equal(crossSite.json().error, 'CSRF_REJECTED');
      }

      // Valid CSRF + matching Origin succeeds on switch, settings patch, and logout
      const okSwitch = await app.inject({
        method: 'POST',
        url: '/api/workspaces/switch',
        headers: {
          host: 'app.hymum.com',
          origin: 'https://app.hymum.com',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          cookie: session.cookie,
          [CSRF_HEADER_NAME]: session.csrfToken
        },
        payload: { workspace_id: 2 }
      });
      assert.equal(okSwitch.statusCode, 200);

      const okPatch = await app.inject({
        method: 'PATCH',
        url: '/api/workspaces/settings',
        headers: {
          host: 'app.hymum.com',
          origin: 'https://app.hymum.com',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          cookie: session.cookie,
          [CSRF_HEADER_NAME]: session.csrfToken
        },
        payload: { max_pin_age_days: 21 }
      });
      assert.equal(okPatch.statusCode, 200);

      const okLogout = await app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: {
          host: 'app.hymum.com',
          origin: 'https://app.hymum.com',
          'sec-fetch-site': 'same-origin',
          cookie: session.cookie,
          [CSRF_HEADER_NAME]: session.csrfToken
        }
      });
      assert.equal(okLogout.statusCode, 200);
      assert.equal(okLogout.json().success, true);
      const logoutSetCookie = String(okLogout.headers['set-cookie'] || '');
      assert.match(logoutSetCookie, /pae_session=/);
      assert.match(logoutSetCookie, /Max-Age=0/i);
    } finally {
      _resetLoginRateLimiterForTest();
      await app.close();
    }
  });

  it('transitions POST /api/workspaces/cookie/test across missing, untested -> valid, valid -> expired, and decrypt_failed with zero network calls and zero cookie leaks', async () => {
    const rawSecretToken = 'topSecretLiveProbeToken_987654321';
    let ws2State = {
      pinterest_cookie_enc: null,
      cookie_health: 'missing',
      cookie_checked_at: null,
      cookie_last_error: null,
      updated_at: null
    };

    const sql = createMockSql((q, vals) => {
      if (q.includes('FROM workspaces w')) {
        return [
          { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
          { id: 2, name: 'Probe Workspace', slug: 'probe-ws', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (q.includes('INSERT INTO workspace_settings') && q.includes('pinterest_cookie_enc')) {
        ws2State = {
          pinterest_cookie_enc: String(vals[1] || ''),
          cookie_health: 'untested',
          cookie_checked_at: null,
          cookie_last_error: null,
          updated_at: '2026-12-01T10:00:00.000Z'
        };
        return [ws2State];
      }
      if ((q.includes('UPDATE workspace_settings') || q.includes('INSERT INTO workspace_settings')) && q.includes('cookie_health')) {
        const healthStates = ['missing', 'untested', 'valid', 'expired', 'decrypt_failed'];
        const nextHealth = vals.find((v) => healthStates.includes(String(v)))
          || healthStates.find((s) => q.includes(`'${s}'`));
        if (nextHealth) ws2State.cookie_health = String(nextHealth);
        ws2State.cookie_checked_at = '2026-12-01T10:05:00.000Z';
        if (nextHealth === 'valid') {
          ws2State.cookie_last_error = null;
        } else if (vals.some((v) => String(v || '').includes('SESSION_EXPIRED'))) {
          ws2State.cookie_last_error = 'SESSION_EXPIRED';
        }
        return [{
          workspace_id: 2,
          cookie_health: ws2State.cookie_health,
          cookie_checked_at: ws2State.cookie_checked_at,
          cookie_last_error: ws2State.cookie_last_error
        }];
      }
      if (q.includes('AS has_cookie') && q.includes('FROM workspace_settings')) {
        return [{
          has_cookie: Boolean(ws2State.pinterest_cookie_enc),
          cookie_health: ws2State.cookie_health,
          cookie_checked_at: ws2State.cookie_checked_at,
          cookie_last_error: ws2State.cookie_last_error,
          updated_at: ws2State.updated_at
        }];
      }
      if (q.includes('SELECT pinterest_cookie_enc') && q.includes('FROM workspace_settings')) {
        return [{ pinterest_cookie_enc: ws2State.pinterest_cookie_enc }];
      }
      return [];
    });

    await withMockedGlobalFetch(
      async () => {
        throw new Error('Unexpected real network fetch during injected cookie probe test');
      },
      async () => {
        // 1. missing state
        let probeCalls = 0;
        const missingApp = makeTestApp({
          sql,
          env: {
            PINTEREST_COOKIE_PROBE_FN: async () => {
              probeCalls += 1;
              return { valid: true };
            }
          }
        });
        try {
          const missRes = await missingApp.inject({
            method: 'POST',
            url: '/api/workspaces/cookie/test',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
          });
          assert.equal(missRes.statusCode, 200);
          assert.match(String(missRes.headers['cache-control'] || ''), /no-store/i);
          const missBody = missRes.json();
          assert.equal(missBody.success, true);
          assert.equal(missBody.cookie_health, 'missing');
          assert.equal(missBody.has_cookie, false);
          assert.ok(missBody.cookie_checked_at);
          assert.equal(probeCalls, 0, 'Missing cookie must not invoke live probe');

          // Save encrypted cookie -> untested
          const saveRes = await missingApp.inject({
            method: 'POST',
            url: '/api/workspaces/cookie',
            headers: {
              'x-api-key': TEST_API_KEY,
              'x-workspace-id': '2',
              'content-type': 'application/json'
            },
            payload: { cookie: `_pinterest_sess=${rawSecretToken}; _auth=1` }
          });
          assert.equal(saveRes.statusCode, 200);
          assert.equal(saveRes.json().cookie_health, 'untested');
          assert.equal(saveRes.body.includes(rawSecretToken), false);

          // 2. untested -> valid
          const validRes = await missingApp.inject({
            method: 'POST',
            url: '/api/workspaces/cookie/test',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
          });
          assert.equal(validRes.statusCode, 200);
          assert.match(String(validRes.headers['cache-control'] || ''), /no-store/i);
          const validBody = validRes.json();
          assert.equal(validBody.success, true);
          assert.equal(validBody.cookie_health, 'valid');
          assert.equal(validBody.has_cookie, true);
          assert.ok(validBody.cookie_checked_at);
          assert.equal(validBody.cookie_last_error, null);
          assert.equal(probeCalls, 1);
          assert.equal(validRes.body.includes(rawSecretToken), false, 'Cookie probe response must never leak raw cookie');
        } finally {
          await missingApp.close();
        }

        // 3. valid -> expired
        const expiredApp = makeTestApp({
          sql,
          env: {
            PINTEREST_COOKIE_PROBE_FN: async () => ({
              valid: false,
              status: 412,
              error: 'SESSION_EXPIRED'
            })
          }
        });
        try {
          const expRes = await expiredApp.inject({
            method: 'POST',
            url: '/api/workspaces/cookie/test',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
          });
          assert.equal(expRes.statusCode, 200);
          const expBody = expRes.json();
          assert.equal(expBody.success, true);
          assert.equal(expBody.cookie_health, 'expired');
          assert.equal(expBody.has_cookie, false);
          assert.ok(expBody.cookie_checked_at);
          assert.match(String(expBody.cookie_last_error || ''), /SESSION_EXPIRED/);
          assert.equal(expRes.body.includes(rawSecretToken), false);

          // P3-3: GET /api/workspaces/cookie aligns zone_routing_mode with expired health state
          const expiredGetRes = await expiredApp.inject({
            method: 'GET',
            url: '/api/workspaces/cookie',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
          });
          assert.equal(expiredGetRes.statusCode, 200);
          const expiredGetBody = expiredGetRes.json();
          assert.equal(expiredGetBody.cookie_health, 'expired');
          assert.equal(expiredGetBody.zone_routing_mode, 'guest_zero_cookie_fallback');
        } finally {
          await expiredApp.close();
        }

        // 4. decrypt_failed (wrong COOKIE_ENCRYPTION_KEY)
        let decryptProbeCalled = false;
        const badKeyApp = makeTestApp({
          sql,
          env: {
            COOKIE_ENCRYPTION_KEY: TEST_PREV_ENCRYPTION_KEY_HEX,
            PINTEREST_COOKIE_PROBE_FN: async () => {
              decryptProbeCalled = true;
              return { valid: true };
            }
          }
        });
        try {
          const decRes = await badKeyApp.inject({
            method: 'POST',
            url: '/api/workspaces/cookie/test',
            headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
          });
          assert.equal(decRes.statusCode, 200);
          const decBody = decRes.json();
          assert.equal(decBody.success, true);
          assert.equal(decBody.cookie_health, 'decrypt_failed');
          assert.equal(decBody.has_cookie, false);
          assert.equal(decBody.misconfigured, true);
          assert.ok(decBody.cookie_checked_at);
          assert.ok(decBody.cookie_last_error);
          assert.equal(decryptProbeCalled, false, 'decrypt_failed must not invoke live probe');
          assert.equal(decRes.body.includes(rawSecretToken), false);
        } finally {
          await badKeyApp.close();
        }
      }
    );
  });

  it('rejects explicit invalid x-api-key on SSR routes even with a valid session cookie (P3-1) and returns 405 + Allow on static API sub-paths (P3-2)', async () => {
    const sql = createMockSql((q) => {
      if (q.includes('FROM workspaces w')) {
        return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 }];
      }
      return [];
    });
    const app = makeTestApp({ sql });
    _resetLoginRateLimiterForTest();
    try {
      const session = await loginTestSession(app, { pin: TEST_SHIELD_PIN });
      assert.equal(session.res.statusCode, 200);

      // Sanity: valid session cookie alone renders /settings with 200
      const okSettings = await app.inject({
        method: 'GET',
        url: '/settings',
        headers: { cookie: session.cookie }
      });
      assert.equal(okSettings.statusCode, 200);

      // P3-1: Explicit invalid x-api-key standalone on SSR route -> 401 JSON UNAUTHORIZED (not 302 /login)
      const invalidKeyOnly = await app.inject({
        method: 'GET',
        url: '/settings',
        headers: { 'x-api-key': 'invalid-explicit-api-key' }
      });
      assert.equal(invalidKeyOnly.statusCode, 401);
      assert.equal(invalidKeyOnly.json().error, 'UNAUTHORIZED');

      // P3-1: Explicit invalid x-api-key combined with a valid pae_session cookie -> 401 JSON UNAUTHORIZED (not 200)
      const invalidKeyWithCookie = await app.inject({
        method: 'GET',
        url: '/settings',
        headers: {
          'x-api-key': 'invalid-explicit-api-key',
          cookie: session.cookie
        }
      });
      assert.equal(invalidKeyWithCookie.statusCode, 401);
      assert.equal(invalidKeyWithCookie.json().error, 'UNAUTHORIZED');

      // P3-2: Static sub-path 405 + Allow guards
      const authHeaders = { 'x-api-key': TEST_API_KEY };

      const getSwitch = await app.inject({
        method: 'GET',
        url: '/api/workspaces/switch',
        headers: authHeaders
      });
      assert.equal(getSwitch.statusCode, 405);
      assert.match(String(getSwitch.headers.allow || ''), /\bPOST\b/);

      const delSettings = await app.inject({
        method: 'DELETE',
        url: '/api/workspaces/settings',
        headers: authHeaders
      });
      assert.equal(delSettings.statusCode, 405);
      assert.ok(
        String(delSettings.headers.allow || '').includes('GET, POST, PUT, PATCH'),
        `Expected Allow header to include 'GET, POST, PUT, PATCH', got '${delSettings.headers.allow}'`
      );

      const getFolderItems = await app.inject({
        method: 'GET',
        url: '/api/folders/items',
        headers: authHeaders
      });
      assert.equal(getFolderItems.statusCode, 405);
      assert.ok(
        String(getFolderItems.headers.allow || '').includes('POST, DELETE'),
        `Expected Allow header to include 'POST, DELETE', got '${getFolderItems.headers.allow}'`
      );
    } finally {
      _resetLoginRateLimiterForTest();
      await app.close();
    }
  });
});

describe('03. Transactional Cookie Encryption Backfill Script', () => {
  it('skips safely on pre-012 DBs (to_regclass guard), encrypts plaintext, rotates prev-key, and flags duplicates without leaking secrets', async () => {
    const emptyDbSql = createMockSql((q) => {
      if (q.includes('to_regclass')) return [{ reg: null }];
      return [];
    });
    const skipped = await encryptWorkspaceCookies(emptyDbSql, {
      env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }
    });
    assert.equal(skipped.skippedMissingTable, true);
    assert.equal(skipped.total, 0);

    const prevCipher = encryptSecret('_pinterest_sess=sharedToken; _auth=1', {
      aad: buildWorkspaceCookieAad(2),
      env: { COOKIE_ENCRYPTION_KEY: TEST_PREV_ENCRYPTION_KEY_HEX }
    });
    const updates = [];
    const liveSql = createMockSql((q, vals) => {
      if (q.includes('to_regclass')) return [{ reg: 'public.workspace_settings' }];
      if (q.includes('SELECT workspace_id, pinterest_cookie_enc')) {
        return [
          { workspace_id: 1, pinterest_cookie_enc: '_pinterest_sess=sharedToken; _auth=1' },
          { workspace_id: 2, pinterest_cookie_enc: prevCipher },
          { workspace_id: 3, pinterest_cookie_enc: '_pinterest_sess=uniqueWs3Token; _auth=1' }
        ];
      }
      if (q.includes('UPDATE workspace_settings')) {
        updates.push({ wid: vals[1], enc: vals[0] });
        return [];
      }
      return [];
    });

    const summary = await encryptWorkspaceCookies(liveSql, {
      env: {
        COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX,
        COOKIE_ENCRYPTION_KEY_PREV: TEST_PREV_ENCRYPTION_KEY_HEX
      }
    });
    assert.equal(summary.encrypted, 2);
    assert.equal(summary.reencrypted, 1);
    assert.deepEqual(summary.duplicateWorkspaceGroups, [[1, 2]]);
    assert.equal(JSON.stringify(summary).includes('sharedToken'), false, 'Summary must never leak raw cookie tokens');
    assert.equal(updates.length, 3);
    assert.ok(updates.every((u) => isEncryptedSecret(u.enc)));
  });
});

describe('03. Phase 4A Settings, Watchlist Sweep Modes, Campaign Tracking & Scoped Cache Invalidation', () => {
  it('enforces Phase 4A constants, sweep mode normalization, pin_graph_rules, related_pins_status, and assertFolderInWorkspace contract', async () => {
    assert.deepEqual(VALID_TRACKING_SOURCES, ['search', 'newborn', 'related']);
    assert.deepEqual(VALID_WATCHLIST_TYPES, ['creator', 'domain', 'pin']);
    assert.deepEqual(VALID_WATCHLIST_SWEEP_MODES, ['metrics_only', 'full_sweep']);
    assert.equal(VALID_CREATOR_TRACKING_MODES, VALID_WATCHLIST_SWEEP_MODES);
    assert.deepEqual(VALID_WATCHLIST_SWEEP_INTERVALS, [7, 14, 21, 30]);

    assert.equal(DEFAULT_WORKSPACE_SETTINGS.watchlist_sweep_interval_days, 7);
    assert.equal(DEFAULT_WORKSPACE_SETTINGS.min_repin_count, 20);
    assert.equal(DEFAULT_WORKSPACE_SETTINGS.min_save_count, 0);
    assert.equal(DEFAULT_WORKSPACE_SETTINGS.extraction_targets.related_pins.enabled, true);
    assert.equal(DEFAULT_WORKSPACE_SETTINGS.extraction_targets.home_feed.enabled, false);
    assert.deepEqual(DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules, {
      auto_trigger_enabled: false,
      min_saves: 100,
      min_repins: 200,
      max_pin_age_days: 30,
      match_mode: 'any',
      linkless_only: false,
      max_pages: 20,
      seed_dedup_days: 14
    });

    assert.equal(normalizeWatchlistSweepMode(undefined), 'metrics_only');
    assert.equal(normalizeWatchlistSweepMode(''), 'metrics_only');
    assert.equal(normalizeWatchlistSweepMode('metrics_only'), 'metrics_only');
    assert.equal(normalizeWatchlistSweepMode('full_sweep'), 'full_sweep');
    assert.equal(normalizeWatchlistSweepMode('metrics_full_catalog'), 'full_sweep');
    assert.throws(
      () => normalizeWatchlistSweepMode('bogus_mode'),
      (err) => err.status === 400
    );

    const rules = normalizePinGraphRules({ auto_trigger_enabled: true, match_mode: 'ALL', min_saves: 250, seed_dedup_days: 21 });
    assert.equal(rules.auto_trigger_enabled, true);
    assert.equal(rules.match_mode, 'all');
    assert.equal(rules.min_saves, 250);
    assert.equal(rules.seed_dedup_days, 21);

    const statusDefault = buildRelatedPinsStatus(rules);
    assert.equal(statusDefault.enabled, true);
    assert.equal(statusDefault.auto_trigger_enabled, true);
    assert.equal(statusDefault.seed_dedup_days, 21);

    const statusDisabled = buildRelatedPinsStatus(rules, { enabledOverride: false });
    assert.equal(statusDisabled.enabled, false);
    assert.equal(statusDisabled.auto_trigger_enabled, true);

    const folderSql = createMockSql((q) => {
      if (q.includes('FROM keyword_folders')) {
        return [{
          id: 12,
          name: 'Autumn Decor',
          workspace_id: 2,
          serp_top_n: null,
          serp_crawl_enabled: true,
          newborn_crawl_enabled: false,
          velocity_tracking_enabled: true,
          pin_graph_rules: { auto_trigger_enabled: true },
          metadata: { status: 'active' }
        }];
      }
      return [];
    });
    const folder = await assertFolderInWorkspace(folderSql, 12, 2);
    assert.deepEqual(folder, {
      id: 12,
      name: 'Autumn Decor',
      workspace_id: 2,
      serp_top_n: null,
      serp_crawl_enabled: true,
      newborn_crawl_enabled: false,
      velocity_tracking_enabled: true,
      pin_graph_rules: { auto_trigger_enabled: true },
      metadata: { status: 'active' }
    });
  });

  it('persists watchlist_sweep_interval_days & related_pins_status on /api/workspaces/settings and migrates campaign tracking off newborn_candidates', async () => {
    let savedInterval = 7;
    let savedPinGraphRules = { ...DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules };
    const sql = createMockSql((q, vals) => {
      if (q.includes('FROM workspaces w')) {
        return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }];
      }
      if (q.includes('INSERT INTO workspace_settings')) {
        savedInterval = Number(vals[5]);
        savedPinGraphRules = typeof vals[8] === 'string' ? JSON.parse(vals[8]) : (vals[8]?.value ?? vals[8]);
        return [{
          workspace_id: 1,
          max_pin_age_days: vals[1],
          min_repin_count: vals[2],
          min_save_count: vals[3],
          default_serp_top_n: vals[4],
          watchlist_sweep_interval_days: savedInterval,
          execution_mode: vals[6],
          extraction_targets: DEFAULT_WORKSPACE_SETTINGS.extraction_targets,
          pin_graph_rules: savedPinGraphRules,
          has_cookie: false,
          cookie_health: 'missing',
          cookie_checked_at: null,
          cookie_last_error: null,
          rule_profiles: [],
          updated_at: '2026-12-02T00:00:00.000Z'
        }];
      }
      if (q.includes('FROM workspace_settings')) {
        return [{
          workspace_id: 1,
          max_pin_age_days: 30,
          min_repin_count: 20,
          min_save_count: 0,
          default_serp_top_n: 35,
          watchlist_sweep_interval_days: savedInterval,
          execution_mode: 'fleet',
          extraction_targets: DEFAULT_WORKSPACE_SETTINGS.extraction_targets,
          pin_graph_rules: savedPinGraphRules,
          has_cookie: false,
          cookie_health: 'missing',
          cookie_checked_at: null,
          cookie_last_error: null,
          rule_profiles: [],
          updated_at: '2026-12-02T00:00:00.000Z'
        }];
      }
      if (q.includes('FROM keyword_folders')) {
        return [{ id: 5, name: 'Recipes', workspace_id: 1, serp_top_n: null, serp_crawl_enabled: true, newborn_crawl_enabled: true, velocity_tracking_enabled: true, pin_graph_rules: {}, metadata: {} }];
      }
      if (q.includes('FROM workspace_newborn_pins')) {
        return [{ pin_id: '123456789012', seed_query: 'easy pasta', missing_in_master: false }];
      }
      if (q.includes('FROM campaign_tracked_pins') && q.includes('GROUP BY source_type')) {
        return [{ source_type: 'search', cnt: 3 }, { source_type: 'newborn', cnt: 2 }];
      }
      if (q.includes('FROM campaign_tracked_pins ctp')) {
        return [{
          folder_id: 5,
          workspace_id: 1,
          pin_id: '123456789012',
          source_type: 'newborn',
          title: 'Mac &amp; Cheese',
          board_name: 'Quick &amp; Easy',
          destination_url: 'https://recipes.example.com/mac?a=1&amp;b=2',
          seed_query: 'easy pasta'
        }, {
          folder_id: 5,
          workspace_id: 1,
          pin_id: '123456789013',
          source_type: 'newborn',
          title: 'Unsafe Link Pin',
          board_name: 'Test Board',
          destination_url: 'javascript:alert(1)',
          seed_query: 'easy pasta'
        }];
      }
      if (q.includes('FROM keyword_folder_items kfi')) {
        return [{ pin_id: '123456789012' }];
      }
      if (q.includes('DELETE FROM campaign_tracked_pins')) {
        return [{ pin_id: '123456789012', source_type: 'newborn' }];
      }
      if (q.includes('UPDATE workspace_newborn_pins')) {
        return [{ pin_id: '123456789012' }];
      }
      return [];
    });

    const app = makeTestApp({ sql });
    try {
      const patchRes = await app.inject({
        method: 'PATCH',
        url: '/api/workspaces/settings',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: {
          watchlist_sweep_interval_days: 15,
          pin_graph_rules: { auto_trigger_enabled: true, min_saves: 150, match_mode: 'all' }
        }
      });
      assert.equal(patchRes.statusCode, 200);
      const patchBody = patchRes.json();
      assert.equal(patchBody.watchlist_sweep_interval_days, 14, '15 must clamp to nearest valid interval 14');
      assert.equal(patchBody.settings.watchlist_sweep_interval_days, 14);
      assert.equal(patchBody.related_pins_status.enabled, true);
      assert.equal(patchBody.settings.related_pins_status.match_mode, 'all');

      const getRes = await app.inject({
        method: 'GET',
        url: '/api/workspaces/settings',
        headers: { 'x-api-key': TEST_API_KEY }
      });
      assert.equal(getRes.statusCode, 200);
      const getBody = getRes.json();
      assert.equal(getBody.watchlist_sweep_interval_days, 14);
      assert.equal(getBody.related_pins_status.min_saves, 150);
      assert.equal(getBody.settings.related_pins_status.enabled, true);
    } finally {
      await app.close();
    }

    // Reject retired source_type = 'creator'
    await assert.rejects(
      () => addCampaignTrackedPins(sql, { folderId: 5, workspaceId: 1, pinIds: ['123456789012'], sourceType: 'creator' }),
      (err) => err.status === 400
    );

    const addRes = await addCampaignTrackedPins(sql, { folderId: 5, workspaceId: 1, pinIds: ['123456789012'], sourceType: 'newborn' });
    assert.equal(addRes.promoted_from_newborn, 1);

    const listed = await listCampaignTrackedPins(sql, { folderId: 5, workspaceId: 1 });
    assert.equal(listed[0].title, 'Mac & Cheese');
    assert.equal(listed[0].board_name, 'Quick & Easy');
    assert.equal(listed[0].destination_url, 'https://recipes.example.com/mac?a=1&b=2');
    assert.equal(listed[1].destination_url, null, 'javascript: destination_url must be sanitized to null');

    // Reject 6-9 digit Pin IDs (strict 10..30 digits)
    const shortPinRes = await addCampaignTrackedPins(sql, { folderId: 5, workspaceId: 1, pinIds: ['123456789'], sourceType: 'newborn' });
    assert.equal(shortPinRes.added, 0);

    // Summary & sync inherit workspace_settings.default_serp_top_n (35) when folder.serp_top_n is NULL, and omit 'creator'
    const summary = await getCampaignTrackedPinsSummary(sql, { folderId: 5, workspaceId: 1 });
    assert.equal(summary.serp_top_n, 35);
    assert.deepEqual(summary.source_counts, { all: 5, search: 3, newborn: 2, related: 0 });
    assert.equal('creator' in summary.source_counts, false);

    const syncRes = await syncCampaignTopNSerpPins(sql, { folderId: 5, workspaceId: 1 });
    assert.equal(syncRes.top_n, 35);

    const remRes = await removeCampaignTrackedPin(sql, { folderId: 5, workspaceId: 1, pinId: '123456789012', sourceType: 'newborn' });
    assert.equal(remRes.removed, 1);

    // Zero queries against retired newborn_candidates table
    assert.equal(
      sql.calls.some((c) => /\bnewborn_candidates\b/i.test(c.sql)),
      false,
      'Campaign tracking must use workspace_newborn_pins, never retired newborn_candidates'
    );
  });

  it('supports watchlist sweep_mode/is_paused/entity-delete, decodes HTML creator names, omits cross-tenant competitor_profiles updates, and scopes /api/cache/invalidate', async () => {
    let watchlistRow = {
      id: 41,
      workspace_id: 1,
      entity_type: 'creator',
      entity_key: 'chef_baker',
      sweep_mode: 'full_sweep',
      is_paused: false,
      last_swept_at: null,
      next_sweep_at: null,
      notes: 'top creator',
      added_from_folder_id: null,
      created_at: '2026-12-02T00:00:00.000Z',
      updated_at: '2026-12-02T00:00:00.000Z'
    };

    const sql = createMockSql((q, vals) => {
      if (q.includes('FROM workspaces w')) {
        return [
          { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
          { id: 2, name: 'WS 2', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 0 }
        ];
      }
      if (q.includes('INSERT INTO workspace_watchlist')) {
        watchlistRow = {
          ...watchlistRow,
          entity_type: vals[1],
          entity_key: vals[2],
          sweep_mode: vals[3],
          is_paused: Boolean(vals[4]),
          notes: vals[5]
        };
        return [watchlistRow];
      }
      if (q.includes('UPDATE workspace_watchlist')) {
        watchlistRow = {
          ...watchlistRow,
          sweep_mode: vals[0] || watchlistRow.sweep_mode,
          is_paused: vals[1] !== null && vals[1] !== undefined ? Boolean(vals[1]) : watchlistRow.is_paused,
          notes: vals[2] !== null && vals[2] !== undefined ? vals[2] : watchlistRow.notes
        };
        return [watchlistRow];
      }
      if (q.includes('DELETE FROM workspace_watchlist') && q.includes('entity_type')) {
        const match = watchlistRow && watchlistRow.entity_type === vals[1] && watchlistRow.entity_key === vals[2];
        if (!match) return [];
        const deleted = { id: watchlistRow.id, entity_type: watchlistRow.entity_type, entity_key: watchlistRow.entity_key };
        watchlistRow = null;
        return [deleted];
      }
      if (q.includes('FROM workspace_watchlist w')) {
        return watchlistRow
          ? [{
              ...watchlistRow,
              creator_display_name: 'Chef &amp; Baker&#39;s Kitchen',
              pin_title: null
            }]
          : [];
      }
      if (q.includes('FROM workspace_watchlist') && q.includes('GROUP BY entity_type')) {
        return watchlistRow ? [{ entity_type: watchlistRow.entity_type, cnt: 1 }] : [];
      }
      if (q.includes('WITH creator_workspaces')) return [{ owned: true, other_workspace_count: 0 }];
      if (q.includes('FROM competitor_profiles')) return [{ id: 1, username: 'chef_baker', source_folder_id: null }];
      return [];
    });

    assert.equal(normalizeWatchlistEntityKey('creator', '@Chef_Baker'), 'chef_baker');
    assert.equal(normalizeWatchlistEntityKey('pin', '1234567890'), '1234567890');
    assert.equal(normalizeWatchlistEntityKey('pin', 'https://www.pinterest.com/pin/123456789012345678/?x=1'), '123456789012345678');
    assert.equal(normalizeWatchlistEntityKey('pin', '123456789'), '');
    assert.equal(normalizeWatchlistEntityKey('pin', '1234567890123456789012345678901'), '');
    const created = await upsertWatchlistItem(sql, {
      workspaceId: 1,
      entityType: 'creator',
      entityKey: '@Chef_Baker',
      creatorTrackingMode: 'metrics_full_catalog',
      isPaused: false
    });
    assert.equal(created.sweep_mode, 'full_sweep');
    assert.equal(created.creator_tracking_mode, 'metrics_full_catalog');
    assert.equal(created.is_paused, false);

    const listedFull = await listWatchlist(sql, { workspaceId: 1 });
    assert.equal(listedFull.items[0].sweep_mode, 'full_sweep');
    assert.equal(listedFull.items[0].creator_tracking_mode, 'metrics_full_catalog');

    const updated = await updateWatchlistItem(sql, {
      workspaceId: 1,
      id: 41,
      sweepMode: 'metrics_only',
      isPaused: true
    });
    assert.equal(updated.sweep_mode, 'metrics_only');
    assert.equal(updated.creator_tracking_mode, 'metrics_only');
    assert.equal(updated.is_paused, true);
    assert.equal(updated.is_active, false);
    assert.equal(
      sql.calls.some((c) => /UPDATE\s+competitor_profiles/i.test(c.sql)),
      false,
      'updateWatchlistItem must never mutate global competitor_profiles across tenants'
    );

    const listedDirect = await listWatchlist(sql, { workspaceId: 1 });
    assert.equal(listedDirect.items[0].creator_display_name, "Chef & Baker's Kitchen");
    assert.equal(listedDirect.items[0].display_label, "Chef & Baker's Kitchen");

    const app = makeTestApp({ sql });
    try {
      const getWl = await app.inject({
        method: 'GET',
        url: '/api/watchlist',
        headers: { 'x-api-key': TEST_API_KEY }
      });
      assert.equal(getWl.statusCode, 200);
      const wlBody = getWl.json();
      assert.deepEqual(wlBody.valid_sweep_modes, ['metrics_only', 'full_sweep']);
      assert.equal(wlBody.items[0].sweep_mode, 'metrics_only');
      assert.equal(wlBody.items[0].is_paused, true);
      assert.equal(wlBody.items[0].last_swept_at, null);
      assert.equal(wlBody.items[0].next_sweep_at, null);

      // Idempotent DELETE /api/watchlist by query params
      const del1 = await app.inject({
        method: 'DELETE',
        url: '/api/watchlist?entity_type=creator&entity_key=@Chef_Baker',
        headers: { 'x-api-key': TEST_API_KEY }
      });
      assert.equal(del1.statusCode, 200);
      assert.equal(del1.json().removed, true);
      assert.equal(del1.json().entity_key, 'chef_baker');

      // Second DELETE is idempotent 200 with removed: false
      const del2 = await app.inject({
        method: 'DELETE',
        url: '/api/watchlist',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: { entity_type: 'creator', entity_key: 'chef_baker' }
      });
      assert.equal(del2.statusCode, 200);
      assert.equal(del2.json().removed, false);

      // Direct helper check
      const delHelper = await removeWatchlistItemByEntity(sql, { workspaceId: 1, entityType: 'domain', entityKey: 'https://www.Example.com/page' });
      assert.equal(delHelper.removed, false);
      assert.equal(delHelper.entity_key, 'example.com');

      // POST /api/cache/invalidate scopes to active workspaceId unless scope === 'global'
      crossoverCache.set('ws:1:folder:10', { ok: 1 });
      crossoverCache.set('ws:2:folder:20', { ok: 2 });
      pulseMemoryCache.set('ws:1:pulse:all:default', { ok: 1 });
      pulseMemoryCache.set('ws:2:pulse:all:default', { ok: 2 });

      const wsInv = await app.inject({
        method: 'POST',
        url: '/api/cache/invalidate',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
        payload: { scope: 'workspace' }
      });
      assert.equal(wsInv.statusCode, 200);
      assert.equal(crossoverCache.get('ws:1:folder:10'), undefined);
      assert.deepEqual(crossoverCache.get('ws:2:folder:20'), { ok: 2 });
      assert.equal(pulseMemoryCache.get('ws:1:pulse:all:default'), undefined);
      assert.deepEqual(pulseMemoryCache.get('ws:2:pulse:all:default'), { ok: 2 });

      const globalInv = await app.inject({
        method: 'POST',
        url: '/api/cache/invalidate',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
        payload: { scope: 'global' }
      });
      assert.equal(globalInv.statusCode, 200);
      assert.equal(crossoverCache.get('ws:2:folder:20'), undefined);
      assert.equal(pulseMemoryCache.get('ws:2:pulse:all:default'), undefined);

      // Zero-VPS-Egress CB scoping: fleet-default /api/creators/full-sweep is NOT blocked by local Pinterest CB,
      // while direct mode (after 400/404 validation) returns 429 + X-Circuit-Breaker: OPEN
      await tripPinterestCircuitBreaker({}, 'Test CB Open', 60);
      try {
        const fleetNoCbRes = await app.inject({
          method: 'POST',
          url: '/api/creators/full-sweep',
          headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
          payload: {}
        });
        assert.equal(fleetNoCbRes.statusCode, 400);
        const sweepCbRes = await app.inject({
          method: 'POST',
          url: '/api/creators/full-sweep',
          headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
          payload: { username: 'chef_baker', execution_mode: 'direct' }
        });
        assert.equal(sweepCbRes.statusCode, 429);
        assert.equal(sweepCbRes.headers['x-circuit-breaker'], 'OPEN');
      } finally {
        resetPinterestCircuitBreaker();
      }
    } finally {
      await app.close();
    }
  });

  it('wraps createWorkspace & addCampaignPinGraphSeeds in runInTx, supports legacy breakout_max_pin_age_days + fleet fallback, and dispatches GitHub workflow for full_sweep watchlisted creators', async () => {
    // 1. createWorkspace runs INSERT INTO workspaces + INSERT INTO workspace_settings inside sql.begin
    let beganWorkspaceTx = false;
    const txQueries = [];
    const wsTxSql = createMockSql((q) => {
      if (q.includes('INSERT INTO workspaces')) {
        return [{ id: 9, name: 'Tx Studio', slug: 'tx-studio-abcd', icon: 'flame', is_default: false, owner_user_id: null }];
      }
      return [];
    });
    wsTxSql.begin = async (cb) => {
      beganWorkspaceTx = true;
      const tx = async (strings, ...vals) => {
        const q = strings.join('?').replace(/\s+/g, ' ').trim();
        txQueries.push(q);
        return wsTxSql(strings, ...vals);
      };
      tx.json = wsTxSql.json;
      return await cb(tx);
    };
    const newWs = await createWorkspace(wsTxSql, { name: 'Tx Studio', icon: 'flame' });
    assert.equal(beganWorkspaceTx, true, 'createWorkspace must execute inside runInTx/sql.begin');
    assert.equal(newWs.id, 9);
    assert.ok(txQueries.some((q) => q.includes('INSERT INTO workspaces')));
    assert.ok(txQueries.some((q) => q.includes('INSERT INTO workspace_settings')));

    // 2. addCampaignPinGraphSeeds enforces 10..30 digits, sorts ascending, and pre-inserts UMP stubs before seeds in runInTx
    let beganSeedTx = false;
    const seedOps = [];
    const seedSql = createMockSql((q) => {
      if (q.includes('FROM keyword_folders')) {
        return [{ id: 7, name: 'Seeds', workspace_id: 1, serp_top_n: null }];
      }
      return [];
    });
    seedSql.begin = async (cb) => {
      beganSeedTx = true;
      const tx = async (strings, ...vals) => {
        const q = strings.join('?').replace(/\s+/g, ' ').trim();
        seedOps.push({ q, vals });
        if (q.includes('INSERT INTO campaign_pin_graph_seeds')) {
          return [{ seed_pin_id: '1000000001', source_type: 'manual', status: 'queued' }, { seed_pin_id: '2000000002', source_type: 'manual', status: 'queued' }];
        }
        return [];
      };
      return await cb(tx);
    };
    const seedRes = await addCampaignPinGraphSeeds(seedSql, {
      folderId: 7,
      workspaceId: 1,
      pinIds: ['2000000002', '123456789', '1000000001', '9999999999999999999999999999999']
    });
    assert.equal(beganSeedTx, true, 'addCampaignPinGraphSeeds must execute inside runInTx');
    assert.equal(seedRes.added, 2);
    assert.equal(seedOps.length, 2);
    assert.ok(seedOps[0].q.includes('INSERT INTO universal_master_pins'), 'UMP stub pre-insert must execute first');
    assert.deepEqual(seedOps[0].vals[0], ['1000000001', '2000000002'], 'UMP stub pin IDs must be strictly 10..30 digits and sorted ASC');
    assert.ok(seedOps[1].q.includes('INSERT INTO campaign_pin_graph_seeds'), 'campaign_pin_graph_seeds insert must execute second');

    // 2B. P1-4: addCampaignTrackedPins runs inside runInTx and pre-inserts sorted UMP stubs before enrollCampaignTrackedPinsTx for unseen external/watchlist pins
    let beganTrackTx = false;
    const trackOps = [];
    const trackSql = createMockSql((q) => {
      if (q.includes('FROM keyword_folders')) {
        return [{ id: 8, name: 'External Pins', workspace_id: 1, serp_top_n: null }];
      }
      return [];
    });
    trackSql.begin = async (cb) => {
      beganTrackTx = true;
      const tx = async (strings, ...vals) => {
        const q = strings.join('?').replace(/\s+/g, ' ').trim();
        trackOps.push({ q, vals });
        if (q.includes('INSERT INTO campaign_tracked_pins')) {
          return [{ pin_id: '1000000001' }, { pin_id: '3000000003' }];
        }
        return [];
      };
      return await cb(tx);
    };
    const extTrackRes = await addCampaignTrackedPins(trackSql, {
      folderId: 8,
      workspaceId: 1,
      pinIds: ['3000000003', '1000000001'],
      sourceType: 'related',
      sourceRef: 'watchlist'
    });
    assert.equal(beganTrackTx, true, 'addCampaignTrackedPins must execute inside canonical runInTx');
    assert.equal(extTrackRes.added, 2);
    const umpStubIdx = trackOps.findIndex((o) => o.q.includes('INSERT INTO universal_master_pins'));
    const ctpInsertIdx = trackOps.findIndex((o) => o.q.includes('INSERT INTO campaign_tracked_pins'));
    assert.ok(umpStubIdx >= 0 && ctpInsertIdx > umpStubIdx, 'UMP stub pre-insert must run before campaign_tracked_pins insert');
    assert.equal(trackOps[umpStubIdx].vals[0], 'related');
    assert.deepEqual(trackOps[umpStubIdx].vals[1], ['1000000001', '3000000003']);

    // Verify search source maps stubPillar to 'keyword'
    trackOps.length = 0;
    await addCampaignTrackedPins(trackSql, {
      folderId: 8,
      workspaceId: 1,
      pinIds: ['2000000002'],
      sourceType: 'search',
      sourceRef: 'manual'
    });
    const searchStubOp = trackOps.find((o) => o.q.includes('INSERT INTO universal_master_pins'));
    assert.ok(searchStubOp);
    assert.equal(searchStubOp.vals[0], 'keyword');
    assert.deepEqual(searchStubOp.vals[1], ['2000000002']);

    // 3. updateWorkspaceSettings falls back to keyword_settings.breakout_max_pin_age_days and keeps execution_mode='fleet'
    let capturedMaxAge = null;
    let capturedExecMode = null;
    const settingsSql = createMockSql((q, vals) => {
      if (q.includes('FROM workspaces w')) {
        return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 }];
      }
      if (q.includes('INSERT INTO workspace_settings')) {
        capturedMaxAge = Number(vals[1]);
        capturedExecMode = String(vals[6]);
        return [{
          workspace_id: 1,
          max_pin_age_days: capturedMaxAge,
          min_repin_count: 20,
          min_save_count: 0,
          default_serp_top_n: 20,
          watchlist_sweep_interval_days: 7,
          execution_mode: capturedExecMode,
          extraction_targets: DEFAULT_WORKSPACE_SETTINGS.extraction_targets,
          pin_graph_rules: DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules,
          has_cookie: false,
          cookie_health: 'missing',
          cookie_checked_at: null,
          cookie_last_error: null,
          rule_profiles: [],
          updated_at: '2026-12-02T00:00:00.000Z'
        }];
      }
      if (q.includes('FROM workspace_settings')) {
        return [{
          workspace_id: 1,
          max_pin_age_days: 30,
          min_repin_count: 20,
          min_save_count: 0,
          default_serp_top_n: 20,
          watchlist_sweep_interval_days: 7,
          execution_mode: '',
          extraction_targets: DEFAULT_WORKSPACE_SETTINGS.extraction_targets,
          pin_graph_rules: DEFAULT_WORKSPACE_SETTINGS.pin_graph_rules,
          has_cookie: false,
          cookie_health: 'missing',
          cookie_checked_at: null,
          cookie_last_error: null,
          rule_profiles: [],
          updated_at: '2026-12-02T00:00:00.000Z'
        }];
      }
      return [];
    });
    const settingsApp = makeTestApp({ sql: settingsSql });
    try {
      const legacyPatch = await settingsApp.inject({
        method: 'PATCH',
        url: '/api/workspaces/settings',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: { keyword_settings: { breakout_max_pin_age_days: 45 }, execution_mode: 'invalid_mode' }
      });
      assert.equal(legacyPatch.statusCode, 200);
      assert.equal(capturedMaxAge, 45);
      assert.equal(capturedExecMode, 'fleet');
      assert.equal(legacyPatch.json().settings.execution_mode, 'fleet');
    } finally {
      await settingsApp.close();
    }

    // 4. POST /api/watchlist & PATCH /api/watchlist/:id zero-VPS-egress GitHub dispatch
    const stubInserts = [];
    const dispatchCalls = [];
    const wlSql = createMockSql((q, vals) => {
      if (q.includes('FROM workspaces w')) {
        return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 }];
      }
      if (q.includes('INSERT INTO workspace_watchlist')) {
        return [{
          id: 55,
          workspace_id: 1,
          entity_type: vals[1],
          entity_key: vals[2],
          sweep_mode: vals[3],
          is_paused: Boolean(vals[4]),
          notes: vals[5],
          created_at: '2026-12-02T00:00:00.000Z',
          updated_at: '2026-12-02T00:00:00.000Z'
        }];
      }
      if (q.includes('UPDATE workspace_watchlist')) {
        return [{
          id: 55,
          workspace_id: 1,
          entity_type: 'creator',
          entity_key: 'full_sweep_creator',
          sweep_mode: vals[0] || 'full_sweep',
          is_paused: Boolean(vals[1]),
          notes: '',
          created_at: '2026-12-02T00:00:00.000Z',
          updated_at: '2026-12-02T00:00:00.000Z'
        }];
      }
      if (q.includes('INSERT INTO competitor_profiles')) {
        stubInserts.push(vals);
        return [];
      }
      return [];
    });

    await withMockedGlobalFetch(
      async (url, init) => {
        dispatchCalls.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
        return new Response(null, { status: 204 });
      },
      async () => {
        // Without GITHUB_TOKEN -> skips dispatch cleanly
        const noTokenApp = makeTestApp({ sql: wlSql, env: { GITHUB_TOKEN: '' } });
        try {
          const rNoTok = await noTokenApp.inject({
            method: 'POST',
            url: '/api/watchlist',
            headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
            payload: { entity_type: 'creator', entity_key: '@full_sweep_creator', sweep_mode: 'full_sweep' }
          });
          assert.equal(rNoTok.statusCode, 201);
          assert.equal(rNoTok.json().fleet_dispatched, false);
          assert.equal(dispatchCalls.length, 0);
          assert.equal(stubInserts.length, 0);
        } finally {
          await noTokenApp.close();
        }

        // With GITHUB_TOKEN -> upserts stub competitor_profiles row + dispatches crawler-pipeline.yml (0 Pinterest HTTP calls)
        const withTokenApp = makeTestApp({
          sql: wlSql,
          env: { GITHUB_TOKEN: 'ghp_test_token_123456', GITHUB_REPOSITORY: 'org/repo' }
        });
        try {
          const rPost = await withTokenApp.inject({
            method: 'POST',
            url: '/api/watchlist',
            headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
            payload: { entity_type: 'creator', entity_key: '@full_sweep_creator', sweep_mode: 'full_sweep' }
          });
          assert.equal(rPost.statusCode, 201);
          assert.equal(rPost.json().fleet_dispatched, true);
          assert.equal(stubInserts.length, 1);
          assert.equal(dispatchCalls.length, 1);
          assert.match(dispatchCalls[0].url, /\/actions\/workflows\/crawler-pipeline\.yml\/dispatches$/);
          assert.deepEqual(dispatchCalls[0].body.inputs, {
            target_account: 'full_sweep_creator',
            crawl_mode: 'sharded_boards',
            workspace_id: '1'
          });

          const rPatch = await withTokenApp.inject({
            method: 'PATCH',
            url: '/api/watchlist/55',
            headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
            payload: { creator_tracking_mode: 'metrics_full_catalog', is_paused: false }
          });
          assert.equal(rPatch.statusCode, 200);
          assert.equal(rPatch.json().fleet_dispatched, true);
          assert.equal(rPatch.json().item.sweep_mode, 'full_sweep');
          assert.equal(rPatch.json().item.creator_tracking_mode, 'metrics_full_catalog');
          assert.equal(dispatchCalls.length, 2);

          // Paused creator must NOT dispatch GitHub workflow
          const rPaused = await withTokenApp.inject({
            method: 'PATCH',
            url: '/api/watchlist/55',
            headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
            payload: { sweep_mode: 'full_sweep', is_paused: true }
          });
          assert.equal(rPaused.statusCode, 200);
          assert.equal(rPaused.json().fleet_dispatched, false);
          assert.equal(dispatchCalls.length, 2);
        } finally {
          await withTokenApp.close();
        }
      }
    );
  });
});

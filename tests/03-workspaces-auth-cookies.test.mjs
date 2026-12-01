/**
 * tests/03-workspaces-auth-cookies.test.mjs
 *
 * Pure behavioral suite for multi-workspace CRUD, tenant switching,
 * strict `enc:v1:` cookie vault enforcement (zero plaintext fallback),
 * `UNENCRYPTED_SECRET_REJECTED` & wrong-key decrypt fail-closed handling,
 * default/last-workspace deletion guards + exact M1 `app_settings` key cleanup,
 * server-side `window.__PAE_ACTIVE_WORKSPACE_ID__` head rendering,
 * and `scripts/encrypt-workspace-cookies.mjs` transactional backfill.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  WORKSPACE_COOKIE_NAME,
  DEFAULT_WORKSPACE_SETTINGS,
  slugifyWorkspaceName,
  invalidateWorkspaceCache,
  saveWorkspaceCookie,
  clearWorkspaceCookie,
  resolveWorkspaceRawCookie,
  getWorkspaceCookieStatus,
  resolveActivePinterestCookie,
  deleteWorkspace
} from '../src/modules/workspaces/context.mjs';
import { getNewbornCookieStatus } from '../src/modules/newborn/settings.mjs';
import {
  encryptSecret,
  buildWorkspaceCookieAad,
  isEncryptedSecret
} from '../src/lib/secret-crypto.mjs';
import { buildCanonicalCacheKey, requestContextStorage } from '../src/http/security-and-response.mjs';
import { renderSharedDocumentHead } from '../src/ui/shared-head.mjs';
import { encryptWorkspaceCookies } from '../scripts/encrypt-workspace-cookies.mjs';
import {
  TEST_ENCRYPTION_KEY_HEX,
  TEST_PREV_ENCRYPTION_KEY_HEX,
  TEST_API_KEY,
  createMockSql,
  makeTestApp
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

  it('protects default & last-remaining workspace, deletes exact M1 app_settings keys, and isolates cache keys & SSR workspace head', async () => {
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

    // M1: exact canonical app_settings key array deleted, dead keys omitted
    const appSettingsDel = multiWsSql.calls.find((c) => c.sql.includes('DELETE FROM app_settings'));
    assert.ok(appSettingsDel, 'deleteWorkspace must clean workspace-scoped app_settings rows');
    const deletedKeys = appSettingsDel.values.find((v) => Array.isArray(v)) || [];
    assert.deepEqual(deletedKeys, [
      'keyword_crawl_settings_ws_3',
      'newborn_engine_settings_ws_3',
      'newborn_launchpad_cache_ws_3',
      'creator_hub_settings_ws_3'
    ]);
    assert.equal(deletedKeys.includes('newborn_settings_ws_3'), false);
    assert.equal(deletedKeys.includes('pin_qualification_rules_ws_3'), false);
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
  it('lists, switches (HttpOnly SameSite=Lax cookie), retires /api/newborn/cookie (404), avoids app_settings dual-write, and emits no-store', async () => {
    const encryptedWs1 = encryptSecret('_pinterest_sess=superSecretCookie999; _auth=1', {
      aad: buildWorkspaceCookieAad(1),
      env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }
    });
    const appSettingsWrites = [];
    const workspaceCookieWrites = [];

    const sql = createMockSql((query, vals) => {
      if (/INSERT INTO app_settings/i.test(query)) {
        appSettingsWrites.push(vals);
        return [];
      }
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

      // Canonical POST /api/workspaces/cookie writes encrypted ciphertext ONLY to workspace_settings (zero app_settings dual-write)
      const saveCookieRes = await app.inject({
        method: 'POST',
        url: '/api/workspaces/cookie',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
        payload: { cookie: '_pinterest_sess=ws1FreshToken_123456; _auth=1' }
      });
      assert.equal(saveCookieRes.statusCode, 200);
      assert.match(String(saveCookieRes.headers['cache-control'] || ''), /no-store/i);
      assert.equal(appSettingsWrites.length, 0);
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

      // /api/workspaces/settings & /api/watchlist emit private no-store
      const wsSettingsRes = await app.inject({ method: 'GET', url: '/api/workspaces/settings' });
      assert.equal(wsSettingsRes.statusCode, 200);
      assert.match(String(wsSettingsRes.headers['cache-control'] || ''), /no-store/i);

      const wlRes = await app.inject({ method: 'GET', url: '/api/watchlist' });
      assert.equal(wlRes.statusCode, 200);
      assert.match(String(wlRes.headers['cache-control'] || ''), /no-store/i);
    } finally {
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

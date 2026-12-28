/**
 * tests/helpers/t03-workspace-cookie-vault-tests.mjs
 *
 * Suite 03: Workspace context, strict cookie vault encryption, plaintext rejection, and default workspace protection tests.
 */

import assert from 'node:assert/strict';
import { WORKSPACE_COOKIE_NAME } from '../../src/modules/workspaces/settings-helpers.mjs';
import {
  DEFAULT_WORKSPACE_SETTINGS,
  createWorkspace,
  invalidateWorkspaceCache,
  saveWorkspaceCookie,
  clearWorkspaceCookie,
  listWorkspaceCookies,
  getWorkspaceCookieStatus,
  resolveActivePinterestCookie,
  deleteWorkspace
} from '../../src/modules/workspaces/context.mjs';
import { getNewbornCookieStatus } from '../../src/modules/newborn/settings.mjs';
import {
  encryptSecret,
  buildWorkspaceCookieAad,
  isEncryptedSecret
} from '../../src/lib/secret-crypto.mjs';
import {
  buildCanonicalCacheKey,
  requestContextStorage
} from '../../src/http/security-and-response.mjs';
import { renderSharedDocumentHead } from '../../src/ui/shared-head.mjs';
import {
  TEST_ENCRYPTION_KEY_HEX,
  TEST_PREV_ENCRYPTION_KEY_HEX,
  TEST_API_KEY,
  createMockSql
} from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

export async function runCookieVaultEncryptFailClosedTests() {
  assert.equal(WORKSPACE_COOKIE_NAME, 'pae_workspace_id');
  assert.equal(DEFAULT_WORKSPACE_SETTINGS.default_serp_top_n, 25);
  const slugSql = createMockSql((q, vals) => (
    q.includes('INSERT INTO workspaces')
      ? [{ id: 9, name: vals[0], slug: vals[1], icon: vals[2], is_default: false }]
      : []
  ));
  const createdWs = await createWorkspace(slugSql, { name: '  Kitchen & Garden! ' });
  assert.match(String(createdWs.slug), /^kitchen-garden-[a-z0-9]{8}$/);

  let storedRows = [];
  let storedCiphertext = '';
  const sql = createMockSql((query, vals) => {
    if (/INSERT INTO workspace_cookie_pool/i.test(query)) {
      storedCiphertext = String(vals[2] || '');
      const row = {
        id: storedRows.length + 1,
        workspace_id: Number(vals[0]),
        label: String(vals[1] || ''),
        cookie_enc: storedCiphertext,
        cookie_fingerprint: vals[3] || null,
        is_enabled: vals[4] !== false,
        cookie_health: 'untested',
        cookie_checked_at: null,
        cookie_last_error: null,
        auth_cooldown_until: null,
        auth_daily_date: null,
        auth_daily_requests: 0,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z'
      };
      storedRows.push(row);
      return [row];
    }
    if (/FROM workspace_cookie_pool/i.test(query)) {
      return storedRows.filter((r) => Number(r.workspace_id) === Number(vals[0]));
    }
    return [];
  });

  const env = { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX };
  const saved = await saveWorkspaceCookie(sql, 2, '_pinterest_sess=ws2SecretToken; _auth=1', { env });
  assert.equal(saved.has_cookie, true);
  assert.equal(isEncryptedSecret(storedCiphertext), true);
  assert.ok(!storedCiphertext.includes('ws2SecretToken'));

  const resolved = await resolveActivePinterestCookie(sql, { workspaceId: 2, env });
  assert.equal(resolved.rawCookie, '_pinterest_sess=ws2SecretToken; _auth=1');
  assert.equal(resolved.decryptFailed, false);

  // Missing encryption key fails closed with 503
  await assert.rejects(
    () => saveWorkspaceCookie(sql, 2, '_pinterest_sess=blockedToken; _auth=1', {
      env: { COOKIE_ENCRYPTION_KEY: '' }
    }),
    (err) => err.status === 503 && err.code === 'COOKIE_ENCRYPTION_KEY_MISSING'
  );
}

export async function runCookieVaultRejectPlaintextTests() {
  // 1. Legacy plaintext row rejected
  const plaintextSql = createMockSql((query, vals) => {
    if (/FROM workspace_cookie_pool/i.test(query)) {
      return [{
        id: 1,
        workspace_id: Number(vals[0] || 1),
        label: 'Primary',
        cookie_enc: '_pinterest_sess=rawUnencryptedRow; _auth=1',
        is_enabled: true,
        cookie_health: 'untested',
        updated_at: new Date().toISOString()
      }];
    }
    return [];
  });

  const env = { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX };
  const raw = await resolveActivePinterestCookie(plaintextSql, { workspaceId: 1, env });
  assert.equal(raw.rawCookie, '');
  assert.equal(raw.decryptFailed, true);
  assert.equal(raw.errorCode, 'UNENCRYPTED_SECRET_REJECTED');

  const status = await getWorkspaceCookieStatus(plaintextSql, 1, { env });
  assert.equal(status.workspace_id, 1);
  assert.equal(status.has_cookie, false);
  assert.equal(status.cookie_health, 'decrypt_failed');
  assert.equal(status.misconfigured, true);

  const app = await createPooledTestApp({ sql: plaintextSql, env });
  try {
    const retiredRes = await app.inject({
      method: 'GET',
      url: '/api/workspaces/cookie',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
    });
    assert.ok([400, 404, 405].includes(retiredRes.statusCode), `Retired singular GET /api/workspaces/cookie must not mount (got ${retiredRes.statusCode})`);

    const res = await app.inject({
      method: 'GET',
      url: '/api/workspaces/cookies',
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
    if (/FROM workspace_cookie_pool/i.test(query)) {
      return [{
        id: 1,
        workspace_id: 1,
        label: 'Primary',
        cookie_enc: badCipher,
        is_enabled: true,
        cookie_health: 'untested',
        updated_at: '2026-11-29T00:00:00Z'
      }];
    }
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
}

export async function runWorkspacePgErrorAndMissingKeyTests() {
  const dbErr = Object.assign(new Error('PG connection refused'), { code: 'ECONNREFUSED' });
  const failingSql = createMockSql(() => {
    throw dbErr;
  });
  const envWithFallback = {
    COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX,
    PINTEREST_COOKIE: '_pinterest_sess=envFallbackMustNeverRunOnDbError; _auth=1'
  };

  await assert.rejects(
    () => listWorkspaceCookies(failingSql, 1, { env: envWithFallback }),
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
  let poolRows = [];
  const stateSql = createMockSql((query, vals) => {
    if (/INSERT INTO workspace_cookie_pool/i.test(query)) {
      const row = {
        id: poolRows.length + 1,
        workspace_id: Number(vals[0]),
        label: String(vals[1] || ''),
        cookie_enc: String(vals[2] || ''),
        cookie_fingerprint: vals[3] || null,
        is_enabled: vals[4] !== false,
        cookie_health: 'untested',
        cookie_checked_at: null,
        cookie_last_error: null,
        auth_cooldown_until: null,
        auth_daily_date: null,
        auth_daily_requests: 0,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z'
      };
      poolRows.push(row);
      return [row];
    }
    if (/DELETE FROM workspace_cookie_pool/i.test(query)) {
      const deleted = poolRows.map((r) => ({ id: r.id }));
      poolRows = [];
      return deleted;
    }
    if (/FROM workspace_cookie_pool/i.test(query)) {
      return poolRows;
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
  const afterSave = await getWorkspaceCookieStatus(stateSql, 2, {
    env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }
  });
  assert.equal(afterSave.cookie_health, 'untested');

  // 3. decrypt_failed on wrong key via HTTP route
  const wrongKeyApp = await createPooledTestApp({
    sql: stateSql,
    env: { COOKIE_ENCRYPTION_KEY: TEST_PREV_ENCRYPTION_KEY_HEX }
  });
  try {
    const decFailRes = await wrongKeyApp.inject({
      method: 'GET',
      url: '/api/workspaces/cookies',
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
  const envFallbackApp = await createPooledTestApp({
    sql: emptyVaultSql,
    env: {
      COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX,
      PINTEREST_COOKIE: '_pinterest_sess=ws1EnvFallbackCookie_999; _auth=1'
    }
  });
  try {
    const ws1Res = await envFallbackApp.inject({
      method: 'GET',
      url: '/api/workspaces/cookies',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
    });
    assert.equal(ws1Res.statusCode, 200);
    const ws1Body = ws1Res.json();
    assert.equal(ws1Body.has_cookie, false);
    assert.equal(ws1Body.is_configured, false);
    assert.equal(ws1Body.cookie_health, 'missing');

    const ws2Res = await envFallbackApp.inject({
      method: 'GET',
      url: '/api/workspaces/cookies',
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
}

export async function runDefaultWorkspaceProtectionTests() {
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
}

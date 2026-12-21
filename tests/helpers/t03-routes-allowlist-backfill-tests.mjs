/**
 * tests/helpers/t03-routes-allowlist-backfill-tests.mjs
 *
 * Suite 03: Workspaces HTTP routes, public allowlist/health redaction, SSR invalid API key, and cookie backfill tests.
 */

import assert from 'node:assert/strict';
import {
  encryptSecret,
  buildWorkspaceCookieAad,
  isEncryptedSecret
} from '../../src/lib/secret-crypto.mjs';
import {
  SESSION_COOKIE_NAME,
  CSRF_HEADER_NAME,
  CSRF_META_NAME
} from '../../src/http/auth-gate.mjs';
import { _resetLoginRateLimiterForTest } from '../../src/http/client-ip.mjs';
import { sanitizeNextRedirectPath } from '../../src/lib/validators.mjs';
import { encryptWorkspaceCookies } from '../../scripts/encrypt-workspace-cookies.mjs';
import {
  TEST_ENCRYPTION_KEY_HEX,
  TEST_PREV_ENCRYPTION_KEY_HEX,
  TEST_API_KEY,
  TEST_SHIELD_PIN,
  createMockSql,
  loginTestSession
} from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

export async function runWorkspacesHttpRoutesTests() {
  const encryptedWs1 = encryptSecret('_pinterest_sess=superSecretCookie999; _auth=1', {
    aad: buildWorkspaceCookieAad(1),
    env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }
  });
  const poolRows = [{
    id: 1,
    workspace_id: 1,
    label: 'Primary',
    cookie_enc: encryptedWs1,
    cookie_fingerprint: 'a'.repeat(64),
    is_enabled: true,
    cookie_health: 'valid',
    cookie_checked_at: '2026-11-29T00:00:00Z',
    cookie_last_error: null,
    auth_cooldown_until: null,
    auth_daily_date: null,
    auth_daily_requests: 0,
    created_at: '2026-11-29T00:00:00Z',
    updated_at: '2026-11-29T00:00:00Z'
  }];
  const workspaceCookieWrites = [];

  const sql = createMockSql((query, vals) => {
    if (/INSERT INTO workspace_cookie_pool/i.test(query)) {
      workspaceCookieWrites.push({ wid: Number(vals[0]), stored: vals[2] });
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
        created_at: '2026-11-29T00:00:00Z',
        updated_at: '2026-11-29T00:00:00Z'
      };
      poolRows.push(row);
      return [row];
    }
    if (/FROM workspaces w/i.test(query)) {
      return [
        { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, folders_count: 1, watchlist_count: 0 },
        { id: 2, name: 'Food Niche', slug: 'food-niche', icon: 'flame', is_default: false, folders_count: 0, watchlist_count: 0 }
      ];
    }
    if (query.includes('FROM workspaces') && query.includes('WHERE id =')) {
      return [{ id: 2, name: 'Food Niche', slug: 'food-niche', icon: 'flame', is_default: false }];
    }
    if (/FROM workspace_cookie_pool/i.test(query)) {
      return poolRows.filter((r) => Number(r.workspace_id) === Number(vals[0]));
    }
    return [];
  });

  const app = await createPooledTestApp({ sql });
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

    // Canonical POST /api/workspaces/cookies writes encrypted ciphertext ONLY to workspace_cookie_pool
    const retiredSingular = await app.inject({
      method: 'POST',
      url: '/api/workspaces/cookie',
      headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
      payload: { cookie: '_pinterest_sess=shouldNotUseSingular; _auth=1' }
    });
    assert.ok(retiredSingular.statusCode === 404 || retiredSingular.statusCode === 405, `Retired POST /api/workspaces/cookie must return 404/405 (got ${retiredSingular.statusCode})`);

    const saveCookieRes = await app.inject({
      method: 'POST',
      url: '/api/workspaces/cookies',
      headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
      payload: { cookie: '_pinterest_sess=ws1FreshToken_123456; _auth=1' }
    });
    assert.equal(saveCookieRes.statusCode, 201);
    assert.match(String(saveCookieRes.headers['cache-control'] || ''), /no-store/i);
    assert.equal(workspaceCookieWrites.length, 1);
    assert.equal(isEncryptedSecret(workspaceCookieWrites[0].stored), true);

    const cookieRes = await app.inject({
      method: 'GET',
      url: '/api/workspaces/cookies',
      headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
    });
    assert.equal(cookieRes.statusCode, 200);
    assert.match(String(cookieRes.headers['cache-control'] || ''), /no-store/i);
    const body = cookieRes.json();
    assert.equal(body.has_cookie, true);
    assert.equal(body.preview, '[CONFIGURED]');
    assert.ok(Array.isArray(body.cookies));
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
}

export async function runPublicAllowlistHealthRedactionTests() {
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
  const app = await createPooledTestApp({ sql });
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
    assert.equal(extSpoofBody.success, true);
    assert.equal(extSpoofBody.ok, undefined);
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
    assert.equal(proxiedExtBody.success, true);
    assert.equal(proxiedExtBody.ok, undefined);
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
      assert.equal(loopbackBody.success, true);
      assert.equal(loopbackBody.ok, undefined);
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
    assert.equal(authBody.success, true);
    assert.equal(authBody.ok, undefined);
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
}

export async function runSsrInvalidApiKeyRejectionTests() {
  const sql = createMockSql((q) => {
    if (q.includes('FROM workspaces w')) {
      return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 }];
    }
    return [];
  });
  const app = await createPooledTestApp({ sql });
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
      String(delSettings.headers.allow || '').includes('GET, PATCH'),
      `Expected Allow header to include 'GET, PATCH', got '${delSettings.headers.allow}'`
    );

    const delFolderByKeyword = await app.inject({
      method: 'DELETE',
      url: '/api/folders/by-keyword',
      headers: authHeaders
    });
    assert.equal(delFolderByKeyword.statusCode, 405);
    assert.ok(
      String(delFolderByKeyword.headers.allow || '').includes('GET, HEAD'),
      `Expected Allow header to include 'GET, HEAD', got '${delFolderByKeyword.headers.allow}'`
    );
  } finally {
    _resetLoginRateLimiterForTest();
    await app.close();
  }
}

export async function runCookieEncryptionBackfillTests() {
  const emptyDbSql = createMockSql((q) => {
    if (q.includes('to_regclass')) return [{ reg: null }];
    return [];
  });
  const skipped = await encryptWorkspaceCookies(emptyDbSql, {
    env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }
  });
  assert.equal(skipped.skippedMissingTable, true);
  assert.equal(skipped.total, 0);

  // Missing required columns on workspace_cookie_pool must skip cleanly without crashing
  const legacyMissingColsSql = createMockSql((q) => {
    if (q.includes('to_regclass')) {
      return [{
        reg: 'public.workspace_cookie_pool',
        sm_reg: 'public.schema_migrations',
        has_id_col: true,
        has_workspace_col: true,
        has_cookie_col: false,
        has_fingerprint_col: false,
        has_updated_at_col: false
      }];
    }
    return [];
  });
  const skippedCols = await encryptWorkspaceCookies(legacyMissingColsSql, {
    env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }
  });
  assert.equal(skippedCols.skippedMissingColumns, true);
  assert.equal(skippedCols.total, 0);

  // Legacy V4 schema_migrations (e.g. 001/baseline_schema + 029) must skip before V6 wipe
  const legacyV4SchemaSql = createMockSql((q) => {
    if (q.includes('to_regclass')) {
      return [{
        reg: 'public.workspace_cookie_pool',
        sm_reg: 'public.schema_migrations',
        has_id_col: true,
        has_workspace_col: true,
        has_cookie_col: true,
        has_fingerprint_col: true,
        has_updated_at_col: true
      }];
    }
    if (q.includes('FROM public.schema_migrations')) {
      return [{ has_v6_baseline: false, has_legacy_migrations: true }];
    }
    return [];
  });
  const skippedLegacy = await encryptWorkspaceCookies(legacyV4SchemaSql, {
    env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }
  });
  assert.equal(skippedLegacy.skippedLegacySchema, true);
  assert.equal(skippedLegacy.total, 0);

  const prevCipher = encryptSecret('_pinterest_sess=sharedToken; _auth=1', {
    aad: buildWorkspaceCookieAad(2),
    env: { COOKIE_ENCRYPTION_KEY: TEST_PREV_ENCRYPTION_KEY_HEX }
  });
  const updates = [];
  const liveSql = createMockSql((q, vals) => {
    if (q.includes('to_regclass')) return [{ reg: 'public.workspace_cookie_pool' }];
    if (q.includes('SELECT id, workspace_id, cookie_enc, cookie_fingerprint')) {
      return [
        { id: 10, workspace_id: 1, cookie_enc: '_pinterest_sess=sharedToken; _auth=1', cookie_fingerprint: null },
        { id: 20, workspace_id: 2, cookie_enc: prevCipher, cookie_fingerprint: null },
        { id: 30, workspace_id: 3, cookie_enc: '_pinterest_sess=uniqueWs3Token; _auth=1', cookie_fingerprint: null }
      ];
    }
    if (q.includes('UPDATE workspace_cookie_pool')) {
      updates.push({ id: vals[2], enc: vals[0], fp: vals[1] });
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
  assert.equal(summary.fingerprintsBackfilled, 3);
  assert.deepEqual(summary.duplicateWorkspaceGroups, [[1, 2]]);
  assert.equal(JSON.stringify(summary).includes('sharedToken'), false, 'Summary must never leak raw cookie tokens');
  assert.equal(updates.length, 3);
  assert.ok(updates.every((u) => isEncryptedSecret(u.enc) && /^[0-9a-f]{64}$/.test(u.fp)));
}

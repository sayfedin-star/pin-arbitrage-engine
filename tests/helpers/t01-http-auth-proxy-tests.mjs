/**
 * tests/helpers/t01-http-auth-proxy-tests.mjs
 *
 * Suite 01: Fail-closed auth, redaction, and outbound proxy circuit-breaker gating tests.
 */

import assert from 'node:assert/strict';
import {
  verifyApiAuthentication,
  redactSecrets,
  getCorsHeaders,
  normalizePath,
  isValidPinId,
  clampLimit,
  buildCanonicalCacheKey,
  resolveRuntimeEnvMode,
  tripPinterestCircuitBreaker,
  resetPinterestCircuitBreaker
} from '../../src/http/security-and-response.mjs';
import { appendVaryHeader } from '../../src/http/compression.mjs';
import { createFastifyApp } from '../../src/server.mjs';
import {
  TEST_ENCRYPTION_KEY_HEX,
  TEST_API_KEY,
  TEST_SHIELD_PIN,
  createMockSql
} from './mock-harness.mjs';

export async function runFailClosedAuthAndRedactionTests(t) {
  const mkReq = (key = '', url = '/api/workspaces') => ({
    headers: key ? { 'x-api-key': key } : {},
    url
  });

  assert.equal(
    verifyApiAuthentication(mkReq(TEST_API_KEY), { API_SECRET_KEY: TEST_API_KEY, NODE_ENV: 'production' }).authorized,
    true
  );
  assert.equal(
    verifyApiAuthentication(mkReq('wrong-key'), { API_SECRET_KEY: TEST_API_KEY, NODE_ENV: 'production' }).authorized,
    false
  );

  // Zero-downtime API_SECRET_KEY_PREV rotation
  const prevKey = 'pae-prev-rotated-secret-key-987654';
  assert.equal(
    verifyApiAuthentication(mkReq(prevKey), {
      API_SECRET_KEY: TEST_API_KEY,
      API_SECRET_KEY_PREV: prevKey,
      NODE_ENV: 'production'
    }).authorized,
    true
  );
  assert.equal(
    verifyApiAuthentication(mkReq('not-current-or-prev'), {
      API_SECRET_KEY: TEST_API_KEY,
      API_SECRET_KEY_PREV: prevKey,
      NODE_ENV: 'production'
    }).authorized,
    false
  );

  // ?api_key= and ?key= query params are unconditionally rejected with 401
  const queryApiKeyAuth = verifyApiAuthentication(
    mkReq('', `/api/workspaces?api_key=${encodeURIComponent(TEST_API_KEY)}`),
    { API_SECRET_KEY: TEST_API_KEY, NODE_ENV: 'production' }
  );
  assert.equal(queryApiKeyAuth.authorized, false);
  assert.equal(queryApiKeyAuth.status, 401);

  const queryShortKeyAuth = verifyApiAuthentication(
    mkReq('', `/api/workspaces?key=${encodeURIComponent(TEST_API_KEY)}`),
    { API_SECRET_KEY: TEST_API_KEY, NODE_ENV: 'production' }
  );
  assert.equal(queryShortKeyAuth.authorized, false);
  assert.equal(queryShortKeyAuth.status, 401);

  // Unset NODE_ENV & ENVIRONMENT MUST fail closed (503 AUTH_MISCONFIGURED)
  const unsetAuth = verifyApiAuthentication(mkReq(''), { NODE_ENV: '', ENVIRONMENT: '' });
  assert.equal(unsetAuth.authorized, false);
  assert.equal(unsetAuth.status, 503);
  assert.equal(unsetAuth.payload.error, 'AUTH_MISCONFIGURED');

  // Prod misconfig when API_SECRET_KEY === SHIELD_PIN -> 503 AUTH_MISCONFIGURED
  const sameSecretAndPin = verifyApiAuthentication(mkReq(TEST_SHIELD_PIN), {
    API_SECRET_KEY: TEST_SHIELD_PIN,
    SHIELD_PIN: TEST_SHIELD_PIN,
    NODE_ENV: 'production',
    ENVIRONMENT: 'production'
  });
  assert.equal(sameSecretAndPin.authorized, false);
  assert.equal(sameSecretAndPin.status, 503);
  assert.equal(sameSecretAndPin.payload.error, 'AUTH_MISCONFIGURED');

  // Strict production precedence: ENVIRONMENT=development can NEVER override NODE_ENV=production (or vice versa)
  const mixed1 = verifyApiAuthentication(mkReq(''), { ENVIRONMENT: 'development', NODE_ENV: 'production' });
  const mixed2 = verifyApiAuthentication(mkReq(''), { ENVIRONMENT: 'production', NODE_ENV: 'development' });
  assert.equal(mixed1.authorized, false);
  assert.equal(mixed1.status, 503);
  assert.equal(mixed1.payload.error, 'AUTH_MISCONFIGURED');
  assert.equal(mixed2.authorized, false);
  assert.equal(mixed2.status, 503);
  assert.equal(mixed2.payload.error, 'AUTH_MISCONFIGURED');

  // Redaction catches Postgres DSNs, _pinterest_sess, ibk_* keys, base64 Bearer, cookie_encryption_key, x-api-key
  const redacted = redactSecrets(
    'postgres://postgres:Sup3rSecret@127.0.0.1:5432/pin_arbitrage _pinterest_sess=abc1234567890 ibk_live_abc1234567890XYZ Bearer AbCdEfGhIj+/==1234 cookie_encryption_key=deadbeef1234 x-api-key: secret999'
  );
  assert.equal(redacted.includes('Sup3rSecret'), false);
  assert.equal(redacted.includes('abc1234567890'), false);
  assert.equal(redacted.includes('ibk_live_'), false);
  assert.ok(redacted.includes('[REDACTED_INSTABOX_KEY]'));
  assert.equal(redacted.includes('AbCdEfGhIj+/==1234'), false);
  assert.equal(redacted.includes('deadbeef1234'), false);
  assert.equal(redacted.includes('secret999'), false);

  // appendVaryHeader merges comma-separated tokens cleanly without duplicates
  const hdrs = new Map([['vary', 'Origin']]);
  const mockReply = {
    getHeader: (k) => hdrs.get(String(k).toLowerCase()),
    header: (k, v) => hdrs.set(String(k).toLowerCase(), v)
  };
  appendVaryHeader(mockReply, 'Origin, Cookie');
  appendVaryHeader(mockReply, 'Accept-Encoding');
  assert.equal(hdrs.get('vary'), 'Origin, Cookie, Accept-Encoding');

  // Server fail-closed checks on unset env, key===PIN misconfig, !SQL_CLIENT 503 on /api/internal/ingest, retired self-update 404, and OPTIONS PUT/PATCH
  const unsetEnvApp = createFastifyApp({ NODE_ENV: '', ENVIRONMENT: '', DATABASE_URL: '' });
  const mixedProdApp = createFastifyApp({ ENVIRONMENT: 'development', NODE_ENV: 'production', DATABASE_URL: '' });
  const samePinApp = createFastifyApp({
    NODE_ENV: 'production',
    ENVIRONMENT: 'production',
    API_SECRET_KEY: TEST_SHIELD_PIN,
    SHIELD_PIN: TEST_SHIELD_PIN,
    DATABASE_URL: ''
  });
  const noDbAuthApp = createFastifyApp({
    NODE_ENV: 'production',
    ENVIRONMENT: 'production',
    API_SECRET_KEY: 'internal-secret-test',
    API_SECRET_KEY_PREV: prevKey,
    SHIELD_PIN: TEST_SHIELD_PIN,
    ALLOWED_ORIGINS: 'https://app.hymum.com',
    DATABASE_URL: ''
  });
  t.after(async () => {
    await unsetEnvApp.close();
    await mixedProdApp.close();
    await samePinApp.close();
    await noDbAuthApp.close();
  });

  const qRes = await unsetEnvApp.inject({ method: 'GET', url: '/api/workspaces' });
  assert.equal(qRes.statusCode, 503);
  assert.equal(qRes.json().error, 'AUTH_MISCONFIGURED');

  const mixedQueueRes = await mixedProdApp.inject({ method: 'GET', url: '/api/workspaces' });
  assert.equal(mixedQueueRes.statusCode, 503);
  assert.equal(mixedQueueRes.json().error, 'AUTH_MISCONFIGURED');

  const samePinQueueRes = await samePinApp.inject({
    method: 'GET',
    url: '/api/workspaces',
    headers: { 'x-api-key': TEST_SHIELD_PIN }
  });
  assert.equal(samePinQueueRes.statusCode, 503);
  assert.equal(samePinQueueRes.json().error, 'AUTH_MISCONFIGURED');

  // API_SECRET_KEY_PREV rotation succeeds over HTTP while ?api_key= and ?key= return 401
  const prevKeyWsRes = await noDbAuthApp.inject({
    method: 'GET',
    url: '/api/workspaces',
    headers: { 'x-api-key': prevKey }
  });
  assert.equal(prevKeyWsRes.statusCode, 200);
  assert.equal(prevKeyWsRes.json().success, true);
  assert.equal(prevKeyWsRes.json().ok, undefined);

  const qsApiKeyRes = await noDbAuthApp.inject({
    method: 'GET',
    url: '/api/workspaces?api_key=internal-secret-test'
  });
  assert.equal(qsApiKeyRes.statusCode, 401);

  const qsKeyRes = await noDbAuthApp.inject({
    method: 'GET',
    url: '/api/workspaces?key=internal-secret-test'
  });
  assert.equal(qsKeyRes.statusCode, 401);

  // Retired internal endpoints return 404
  for (const [m, u] of [
    ['POST', '/api/internal/self-update'],
    ['GET', '/api/internal/queue'],
    ['POST', '/api/internal/ingest']
  ]) {
    const retiredRes = await noDbAuthApp.inject({
      method: m,
      url: u,
      headers: { 'x-api-key': 'internal-secret-test' },
      ...(m === 'POST' ? { payload: { pins: [{ id: '123456789012' }] } } : {})
    });
    assert.equal(retiredRes.statusCode, 404, `Retired ${m} ${u} must return 404`);
    assert.equal(retiredRes.json().success, false);
    assert.equal(retiredRes.json().ok, undefined);
  }

  // Standardized no-DB 503 DB_UNAVAILABLE guard (including hardened boards/sections & latest-pins)
  for (const [m, u, payload] of [
    ['POST', '/api/workspaces', { name: 'No DB WS' }],
    ['GET', '/api/boards/123456/sections', undefined],
    ['GET', '/api/creators/testuser/latest-pins', undefined]
  ]) {
    const noDbRes = await noDbAuthApp.inject({
      method: m,
      url: u,
      headers: { 'x-api-key': 'internal-secret-test' },
      ...(payload ? { payload } : {})
    });
    assert.equal(noDbRes.statusCode, 503, `No-DB ${m} ${u} must fail closed with 503`);
    const body = noDbRes.json();
    assert.equal(body.success, false);
    assert.equal(body.ok, undefined);
    assert.equal(body.error, 'DB_UNAVAILABLE');
    assert.equal(body.message, 'Database connection unavailable.');
  }

  const optRes = await noDbAuthApp.inject({
    method: 'OPTIONS',
    url: '/keywords',
    headers: { origin: 'https://app.hymum.com' }
  });
  assert.equal(optRes.statusCode, 204);
  assert.match(String(optRes.headers['access-control-allow-methods'] || ''), /\bPUT\b/);
  assert.match(String(optRes.headers['access-control-allow-methods'] || ''), /\bPATCH\b/);

  assert.equal(normalizePath('//api///pins//'), '/api/pins');
  assert.equal(isValidPinId('123456789012345678'), true);
  assert.equal(isValidPinId('e1_obfuscated_id'), false);
  assert.equal(clampLimit('5000', 50, 200), 200);
  assert.equal(buildCanonicalCacheKey('pulse', { b: 2, a: 1 }), 'pulse?a=1&b=2');
  assert.equal(buildCanonicalCacheKey('watchlist', { sweep_mode: 'FULL_SWEEP' }), 'watchlist?sweep_mode=full_sweep');
  assert.equal(buildCanonicalCacheKey('creators', { account_type: 'Brand' }), 'creators?account_type=Brand');
  assert.equal(resolveRuntimeEnvMode({ NODE_ENV: 'production' }).isProd, true);

  const cors = getCorsHeaders('https://app.hymum.com', { ALLOWED_ORIGINS: 'https://app.hymum.com' });
  assert.equal(cors['Access-Control-Allow-Origin'], 'https://app.hymum.com');
}

export async function runOutboundProxyCbGateTests(t) {
  resetPinterestCircuitBreaker();
  const mockSql = createMockSql((q) => {
    if (q.includes('FROM competitor_boards cb')) {
      return [{ board_id: '123456', competitor_id: 11, username: 'testuser' }];
    }
    if (q.includes('FROM competitor_profiles cp')) {
      return [{ id: 11, username: 'testuser', direct_owned: true, has_full_sweep: true }];
    }
    if (q.includes('WITH creator_workspaces')) {
      return [{ owned: true, other_workspace_count: 0 }];
    }
    return [];
  });
  const app = createFastifyApp({
    NODE_ENV: 'production',
    ENVIRONMENT: 'production',
    API_SECRET_KEY: 'route-sec-secret',
    SHIELD_PIN: TEST_SHIELD_PIN,
    COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX,
    DATABASE_URL: '',
    SQL_CLIENT: mockSql
  });
  t.after(async () => {
    resetPinterestCircuitBreaker();
    await app.close();
  });

  const sevenProxyGets = [
    '/api/boards/123456/sections',
    '/api/creators/testuser/latest-pins',
    '/api/keywords/trends?term=pasta',
    '/api/keywords/trends/popular-pins?term=pasta',
    '/api/keywords/related-interests?term=pasta',
    '/api/keywords/typeahead?q=pasta',
    '/api/newborn/idea-intelligence?q=pasta'
  ];
  for (const url of sevenProxyGets) {
    const r = await app.inject({ method: 'GET', url });
    assert.equal(r.statusCode, 401, `Unauthenticated GET ${url} must return 401`);
  }

  await tripPinterestCircuitBreaker({}, 'Test CB Open', 60, 'www');
  await tripPinterestCircuitBreaker({}, 'Test CB Open Pidgets', 60, 'pidgets');
  await tripPinterestCircuitBreaker({}, 'Test CB Open Trends', 60, 'trends');
  for (const url of sevenProxyGets) {
    const r = await app.inject({
      method: 'GET',
      url,
      headers: { 'x-api-key': 'route-sec-secret' }
    });
    assert.equal(r.statusCode, 429, `Tripped Pinterest CB must block GET ${url} with 429`);
    assert.equal(r.headers['x-circuit-breaker'], 'OPEN');
  }
  resetPinterestCircuitBreaker();

  // Retired proxy endpoints return 404 when authenticated
  for (const retiredUrl of ['/api/discovery/typeahead?q=pasta', '/api/workflow/runs']) {
    const r = await app.inject({
      method: 'GET',
      url: retiredUrl,
      headers: { 'x-api-key': 'route-sec-secret' }
    });
    assert.equal(r.statusCode, 404, `Retired GET ${retiredUrl} must return 404`);
  }

  const badCountryRes = await app.inject({
    method: 'GET',
    url: '/api/keywords/trends?term=pasta&country=US%26evil%3D1',
    headers: { 'x-api-key': 'route-sec-secret' }
  });
  assert.equal(badCountryRes.statusCode, 400);

  const badNewbornCountryRes = await app.inject({
    method: 'GET',
    url: '/api/newborn/idea-intelligence?q=pasta&country=USA',
    headers: { 'x-api-key': 'route-sec-secret' }
  });
  assert.equal(badNewbornCountryRes.statusCode, 400);
}

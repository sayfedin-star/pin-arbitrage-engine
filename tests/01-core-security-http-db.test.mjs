/**
 * tests/01-core-security-http-db.test.mjs
 *
 * Pure behavioral suite for core security, strict AES-256-GCM cryptography,
 * SSRF net-guard, fail-closed auth & outbound proxy CB gating, HTTP compression/Vary,
 * DB transaction/savepoint/read-only helpers, sanitizeForJsonb/TtlSingleflightCache,
 * SQL guards, and full migration runner advisory-lock / reserved-session / pre-flight validation.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';

import {
  ENCRYPTED_SECRET_PREFIX,
  buildWorkspaceCookieAad,
  assertNoHeaderInjection,
  isEncryptedSecret,
  parseEncryptionKey,
  resolveEncryptionKeys,
  encryptSecret,
  decryptSecret,
  decryptSecretWithMeta
} from '../src/lib/secret-crypto.mjs';
import {
  SsrfBlockedError,
  IPV4_BLOCKLIST,
  IPV6_BLOCKLIST,
  normalizeHostLiteral,
  isBlockedIp,
  isBlockedHostname,
  validateSafeExternalUrl,
  resolveAndValidateHost,
  createPinnedSafeFetch
} from '../src/lib/net-guard.mjs';
import {
  verifyApiAuthentication,
  redactSecrets,
  getCorsHeaders,
  normalizePath,
  isValidPinId,
  clampLimit,
  buildCanonicalCacheKey,
  resolveRuntimeEnvMode,
  checkPinterestCircuitBreaker,
  tripPinterestCircuitBreaker,
  resetPinterestCircuitBreaker,
  registerDrainableQueue,
  drainRegisteredQueues
} from '../src/http/security-and-response.mjs';
import {
  COMPRESSION_THRESHOLD_BYTES,
  isCompressibleContentType,
  negotiateEncoding,
  compressBuffer,
  precompressStaticBuffer,
  registerPrecompressedBuffer,
  appendVaryHeader
} from '../src/http/compression.mjs';
import {
  applyLifetimeJitter,
  createSqlClient,
  jsonbParam,
  isReadOnlyQuery,
  isTransientPgConnectionError,
  isStatementTimeoutError,
  attachTransactionBridge,
  runInTx,
  runInSavepoint,
  withDbRetry
} from '../src/db/client.mjs';
import {
  assertSafeTableAlias,
  assertSafeSqlColumn,
  ACTIVE_CAMPAIGN_FOLDER_FILTER_SQL,
  ACTIVE_CREATOR_FOLDER_FILTER_SQL,
  ACTIVE_SERP_CAMPAIGN_FILTER_SQL,
  ACTIVE_NEWBORN_CAMPAIGN_FILTER_SQL,
  ACTIVE_VELOCITY_CAMPAIGN_FILTER_SQL,
  activeCampaignFolderFilterSql,
  activeCreatorFolderFilterSql,
  activeSerpCampaignFilterSql,
  activeNewbornCampaignFilterSql,
  activeVelocityCampaignFilterSql,
  shardModSql
} from '../src/lib/sql-guards.mjs';
import { TtlSingleflightCache } from '../src/lib/ttl-cache.mjs';
import {
  sanitizeRequestHost,
  isLoopbackIp,
  hasMalformedRequestTarget,
  normalizeRawUrlPathForRouter
} from '../src/lib/validators.mjs';
import { sanitizeForJsonb, Semaphore, normalizePinterestCookie } from '../src/utils.mjs';
import { AsyncTaskQueue, createFastifyApp, startServer, resolveDefaultListenHost } from '../src/server.mjs';
import {
  VALID_WORKFLOW_CHOICES,
  validateWorkflowChoiceInputs,
  dispatchGitHubWorkflow
} from '../src/http/github-workflow.mjs';
import {
  queryViralCreatorPins,
  queryBreakoutCreators,
  queryWinnersAndDomains
} from '../src/modules/pulse/pulse-queries-creators.mjs';
import {
  MIGRATION_ADVISORY_LOCK_ID,
  parseCliArgs,
  getMigrationFiles,
  splitSqlStatements,
  validateMigrationContent,
  applyMigration,
  runMigrations,
  listMigrations,
  calculateChecksum
} from '../scripts/migrate.mjs';
import { patchPostgresFiles } from '../scripts/patch-postgres.mjs';
import { verifyAcyclicModuleDag } from '../scripts/check-module-dag.mjs';
import {
  TEST_ENCRYPTION_KEY_HEX,
  TEST_PREV_ENCRYPTION_KEY_HEX,
  TEST_API_KEY,
  TEST_SHIELD_PIN,
  createMockSql,
  makeTestApp,
  loadMigrationBytes,
  readTempFileText,
  withTempSyntheticRepo,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';

function buildQueryText(strings) {
  return Array.isArray(strings) ? strings.join('?').replace(/\s+/g, ' ').trim() : String(strings || '');
}

describe('01. Strict AES-256-GCM Secret Crypto (Zero Plaintext Fallbacks)', () => {
  it('encrypts and decrypts with AAD binding and supports zero-downtime key rotation', () => {
    const aad1 = buildWorkspaceCookieAad(1);
    const aad2 = buildWorkspaceCookieAad(2);
    assert.equal(aad1, 'workspace:1:pinterest_cookie');
    assert.equal(parseEncryptionKey(TEST_ENCRYPTION_KEY_HEX).length, 32);

    const b64Key = Buffer.from(TEST_ENCRYPTION_KEY_HEX, 'hex').toString('base64');
    assert.equal(parseEncryptionKey(b64Key).length, 32);
    assert.throws(() => parseEncryptionKey('too-short'), (err) => err.code === 'INVALID_ENCRYPTION_KEY');

    const envPrimary = { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX };
    const envRotated = {
      COOKIE_ENCRYPTION_KEY: TEST_PREV_ENCRYPTION_KEY_HEX,
      COOKIE_ENCRYPTION_KEY_PREV: TEST_ENCRYPTION_KEY_HEX
    };
    assert.equal(resolveEncryptionKeys(envRotated).keys.length, 2);

    const plaintext = '_pinterest_sess=TWc9PSZtestToken12345; csrftoken=abc123; _auth=1';
    const ciphertext = encryptSecret(plaintext, { aad: aad1, env: envPrimary });
    assert.ok(ciphertext.startsWith(ENCRYPTED_SECRET_PREFIX));
    assert.equal(ciphertext.split(':').length, 5, 'enc:v1 format must be colon-delimited enc:v1:<iv>:<tag>:<ct>');
    assert.equal(isEncryptedSecret(ciphertext), true);

    assert.equal(decryptSecret(ciphertext, { aad: aad1, env: envPrimary }), plaintext);

    // Wrong AAD fails authentication
    assert.throws(
      () => decryptSecret(ciphertext, { aad: aad2, env: envPrimary }),
      (err) => err.code === 'SECRET_DECRYPT_FAILED' && err.status === 500
    );

    // Key rotation via COOKIE_ENCRYPTION_KEY_PREV succeeds and flags usedPrevKey
    const meta = decryptSecretWithMeta(ciphertext, { aad: aad1, env: envRotated });
    assert.equal(meta.plaintext, plaintext);
    assert.equal(meta.encrypted, true);
    assert.equal(meta.usedPrevKey, true);
  });

  it('fails closed on missing key (503), rejects legacy plaintext reads (500), and blocks CRLF injection', () => {
    const aad = buildWorkspaceCookieAad(7);
    const emptyEnv = { COOKIE_ENCRYPTION_KEY: '', COOKIE_ENCRYPTION_KEY_PREV: '' };

    assert.throws(
      () => encryptSecret('_pinterest_sess=abc; _auth=1', { aad, env: emptyEnv }),
      (err) => err.status === 503 && err.code === 'COOKIE_ENCRYPTION_KEY_MISSING'
    );

    assert.throws(
      () => decryptSecretWithMeta('_pinterest_sess=legacyPlaintext; _auth=1', {
        aad,
        env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }
      }),
      (err) => err.status === 500 && err.code === 'UNENCRYPTED_SECRET_REJECTED'
    );

    assert.equal(normalizePinterestCookie('_pinterest_sess=abc1234567890\r\nX-Injected: 1'), '');
    assert.equal(
      normalizePinterestCookie('TW9ja0Jhc2U2NFRva2VuMTIzNDU2Nzg5MDEyMzQ1Njc4OTA=='),
      '_auth=0; _pinterest_sess="TW9ja0Jhc2U2NFRva2VuMTIzNDU2Nzg5MDEyMzQ1Njc4OTA=="'
    );
    assert.throws(
      () => assertNoHeaderInjection('_pinterest_sess=abc\r\nX-Injected: 1'),
      (err) => err.status === 400 && err.code === 'INVALID_SECRET_CHARS'
    );

    const emptyMeta = decryptSecretWithMeta('   ', { aad, env: emptyEnv });
    assert.deepEqual(emptyMeta, { plaintext: '', encrypted: false, usedPrevKey: false });
  });
});

describe('01. SSRF Net-Guard (Pinned-IP, Private CIDRs & DNS Rebinding)', () => {
  it('blocks private IPv4/IPv6/cloud metadata/loopback literals and internal hostnames', () => {
    assert.ok(IPV4_BLOCKLIST.check('169.254.169.254', 'ipv4'));
    assert.ok(IPV6_BLOCKLIST.check('::ffff:127.0.0.1', 'ipv6'));
    assert.equal(normalizeHostLiteral('[::1]'), '::1');
    assert.equal(normalizeHostLiteral('Example.COM.'), 'example.com');

    for (const ip of ['127.0.0.1', '10.0.0.5', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fe80::1', 'fc00::1', '::ffff:10.0.0.1']) {
      assert.equal(isBlockedIp(ip), true, `Expected ${ip} blocked`);
    }
    assert.equal(isBlockedIp('1.1.1.1'), false);
    assert.equal(isBlockedIp('2606:4700:4700::1111'), false);

    assert.equal(isBlockedHostname('localhost'), true);
    assert.equal(isBlockedHostname('metadata.google.internal'), true);
    assert.equal(isBlockedHostname('db.corp.local'), true);
    assert.equal(isBlockedHostname('example.com'), false);

    assert.equal(validateSafeExternalUrl('http://169.254.169.254/latest/meta-data/').safe, false);
    assert.equal(validateSafeExternalUrl('ftp://example.com/file.txt').safe, false);
    const safeExt = validateSafeExternalUrl('https://example.com/ads.txt');
    assert.equal(safeExt.safe, true);
    assert.equal(safeExt.host, 'example.com');
    assert.equal(safeExt.parsed.hostname, 'example.com');
  });

  it('validates DNS answers and pins safe fetches without external network calls', async () => {
    await assert.rejects(
      () => resolveAndValidateHost('rebind.example.org', {
        lookupFn: async () => [{ address: '127.0.0.1', family: 4 }]
      }),
      SsrfBlockedError
    );

    const resolved = await resolveAndValidateHost('publisher.example.org', {
      lookupFn: async () => [{ address: '198.51.100.10', family: 4 }]
    }).catch((err) => err);
    assert.ok(resolved instanceof SsrfBlockedError, 'RFC 5737 TEST-NET-2 must be blocked');

    const okResolved = await resolveAndValidateHost('publisher.example.org', {
      lookupFn: async () => [{ address: '1.1.1.1', family: 4 }]
    });
    assert.equal(okResolved[0].address, '1.1.1.1');

    const safeFetch = createPinnedSafeFetch({
      lookupFn: async (host) => {
        if (host === 'evil-internal.org') return [{ address: '10.20.30.40', family: 4 }];
        return [{ address: '169.254.169.254', family: 4 }];
      }
    });

    await assert.rejects(() => safeFetch('https://evil-internal.org/secret'), SsrfBlockedError);
    await assert.rejects(() => safeFetch('http://127.0.0.1/admin'), SsrfBlockedError);
    await assert.rejects(() => safeFetch('https://metadata-rebind.example.org/latest'), SsrfBlockedError);
  });
});

describe('01. Fail-Closed Auth, Redaction, Outbound Proxy CB Gate, Compression & Queue Registry', () => {
  it('enforces fail-closed auth for unset/mixed NODE_ENV, key===PIN misconfig, key rotation, query-string rejection, !SQL_CLIENT 503, ibk_* redaction, Vary merging, OPTIONS PUT/PATCH, and retired self-update 404', async (t) => {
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

    const qRes = await unsetEnvApp.inject({ method: 'GET', url: '/api/internal/queue' });
    assert.equal(qRes.statusCode, 503);
    assert.equal(qRes.json().error, 'AUTH_MISCONFIGURED');

    const mixedQueueRes = await mixedProdApp.inject({ method: 'GET', url: '/api/internal/queue' });
    assert.equal(mixedQueueRes.statusCode, 503);
    assert.equal(mixedQueueRes.json().error, 'AUTH_MISCONFIGURED');

    const samePinQueueRes = await samePinApp.inject({
      method: 'GET',
      url: '/api/internal/queue',
      headers: { 'x-api-key': TEST_SHIELD_PIN }
    });
    assert.equal(samePinQueueRes.statusCode, 503);
    assert.equal(samePinQueueRes.json().error, 'AUTH_MISCONFIGURED');

    // API_SECRET_KEY_PREV rotation succeeds over HTTP while ?api_key= and ?key= return 401
    const prevKeyQueueRes = await noDbAuthApp.inject({
      method: 'GET',
      url: '/api/internal/queue',
      headers: { 'x-api-key': prevKey }
    });
    assert.equal(prevKeyQueueRes.statusCode, 200);

    const qsApiKeyRes = await noDbAuthApp.inject({
      method: 'GET',
      url: '/api/internal/queue?api_key=internal-secret-test'
    });
    assert.equal(qsApiKeyRes.statusCode, 401);

    const qsKeyRes = await noDbAuthApp.inject({
      method: 'GET',
      url: '/api/internal/queue?key=internal-secret-test'
    });
    assert.equal(qsKeyRes.statusCode, 401);

    // Retired POST /api/internal/self-update returns 404
    const selfUpdateRes = await noDbAuthApp.inject({
      method: 'POST',
      url: '/api/internal/self-update',
      headers: { 'x-api-key': 'internal-secret-test' }
    });
    assert.equal(selfUpdateRes.statusCode, 404);

    const ingestNoDbRes = await noDbAuthApp.inject({
      method: 'POST',
      url: '/api/internal/ingest',
      headers: { 'x-api-key': 'internal-secret-test' },
      payload: { pins: [{ id: '123456789012' }] }
    });
    assert.equal(ingestNoDbRes.statusCode, 503);
    assert.equal(ingestNoDbRes.json().error, 'DB_UNAVAILABLE');
    assert.equal(ingestNoDbRes.json().queued, false);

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
  });

  it('enforces auth + Pinterest circuit-breaker gating across all 7 live outbound proxy GET routes, retires dead proxy routes, and rejects country injection', async (t) => {
    resetPinterestCircuitBreaker();
    const mockSql = createMockSql(() => []);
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

    await tripPinterestCircuitBreaker({}, 'Test CB Open', 60);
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
  });

  it('rejects Host header path-confusion (P0-1), allows InstaBox underscore hosts, enforces loopback IP checks, blocks backslash differentials (P0-2), and honors explicit DATABASE_URL="" override (P2-1)', async (t) => {
    // Item 1: sanitizeRequestHost accepts underscore hostnames (e.g. InstaBox) and rejects injection characters
    assert.deepEqual(
      sanitizeRequestHost('m_agq2t32m5xv5joj67rqoze5h4u.instabox.sh'),
      { valid: true, host: 'm_agq2t32m5xv5joj67rqoze5h4u.instabox.sh', provided: true }
    );
    assert.deepEqual(
      sanitizeRequestHost('m_agq2t32m5xv5joj67rqoze5h4u.instabox.sh:443'),
      { valid: true, host: 'm_agq2t32m5xv5joj67rqoze5h4u.instabox.sh:443', provided: true }
    );
    for (const badHost of [
      '127.0.0.1/login',
      '127.0.0.1\\login',
      '127.0.0.1?x=1',
      '127.0.0.1#frag',
      'user@127.0.0.1',
      'example.com bad',
      'example.com\x07'
    ]) {
      assert.deepEqual(
        sanitizeRequestHost(badHost),
        { valid: false, host: null, provided: true },
        `sanitizeRequestHost must reject malformed Host '${badHost}'`
      );
    }

    // Item 3: isLoopbackIp unit assertions
    assert.equal(isLoopbackIp('127.0.0.1'), true);
    assert.equal(isLoopbackIp('::1'), true);
    assert.equal(isLoopbackIp('::ffff:127.0.0.1'), true);
    assert.equal(isLoopbackIp('10.0.0.42'), false);
    assert.equal(isLoopbackIp('198.51.100.25'), false);
    assert.equal(isLoopbackIp(''), false);
    assert.equal(isLoopbackIp(null), false);

    // P0-2 direct normalizePath assertions for raw & percent-encoded backslashes
    assert.equal(normalizePath('/domains/sub\\..\\..\\login'), '/login');
    assert.equal(normalizePath('/domains/sub%5C..%5C..%5Clogin'), '/login');

    const mockSql = createMockSql(() => []);
    const app = createFastifyApp({
      NODE_ENV: 'production',
      ENVIRONMENT: 'production',
      API_SECRET_KEY: TEST_API_KEY,
      SHIELD_PIN: TEST_SHIELD_PIN,
      COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX,
      DATABASE_URL: '',
      SQL_CLIENT: mockSql
    });
    t.after(async () => {
      await app.close();
    });

    // Item 1: InstaBox underscore Host header succeeds on /api/health (200, not 400 INVALID_HOST)
    const instaboxHealthRes = await app.inject({
      method: 'GET',
      url: '/api/health',
      remoteAddress: '10.0.0.42',
      headers: { host: 'm_agq2t32m5xv5joj67rqoze5h4u.instabox.sh' }
    });
    assert.equal(instaboxHealthRes.statusCode, 200);

    // P0-1 & Item 1: Malformed Host headers attempting path-confusion / special-char injection -> 400 INVALID_HOST
    for (const [method, url, host] of [
      ['GET', '/api/workspaces/settings', '127.0.0.1/login?'],
      ['GET', '/settings', '127.0.0.1/login?'],
      ['POST', '/api/cache/invalidate', '127.0.0.1/api/auth/logout?'],
      ['GET', '/api/health', '127.0.0.1\\login'],
      ['GET', '/api/health', '127.0.0.1?x=1'],
      ['GET', '/api/health', '127.0.0.1#frag'],
      ['GET', '/api/health', 'user@127.0.0.1'],
      ['GET', '/api/health', 'example.com bad']
    ]) {
      const res = await app.inject({
        method,
        url,
        remoteAddress: '10.0.0.42',
        headers: { host }
      });
      assert.equal(res.statusCode, 400, `Malformed Host '${host}' on ${method} ${url} must return 400`);
      assert.equal(res.json().error, 'INVALID_HOST');
    }

    // P0-2: Backslash (%5C / \) parser-differential traversal -> 400 BAD_REQUEST
    for (const url of [
      '/domains/sub.example.co.uk%5C..%5C..%5Clogin',
      '/api/creators/test%5C..%5C..%5C..%5Cassets%5Cjs/latest-pins'
    ]) {
      const res = await app.inject({ method: 'GET', url });
      assert.equal(res.statusCode, 400, `Backslash traversal GET ${url} must return 400`);
      assert.equal(res.json().error, 'BAD_REQUEST');
    }

    // P2-1: Explicit DATABASE_URL: '' must never fall back to process.env.DATABASE_URL
    const hasPrevDbUrl = Object.prototype.hasOwnProperty.call(process.env, 'DATABASE_URL');
    const prevDbUrl = process.env.DATABASE_URL;
    let isolatedDbApp = null;
    try {
      process.env.DATABASE_URL = 'postgres://user:pass@127.0.0.1:5432/should_not_connect';
      isolatedDbApp = createFastifyApp({
        NODE_ENV: 'production',
        ENVIRONMENT: 'production',
        API_SECRET_KEY: TEST_API_KEY,
        SHIELD_PIN: '918273',
        DATABASE_URL: ''
      });
      const cacheRes = await isolatedDbApp.inject({
        method: 'POST',
        url: '/api/cache/invalidate',
        headers: { 'x-api-key': TEST_API_KEY }
      });
      assert.equal(cacheRes.statusCode, 200);
    } finally {
      if (isolatedDbApp) await isolatedDbApp.close();
      if (hasPrevDbUrl) {
        process.env.DATABASE_URL = prevDbUrl;
      } else {
        delete process.env.DATABASE_URL;
      }
    }
  });

  it('closes #%2F and %2F parser differentials via unit, app.inject, and raw TCP HTTP/1.1 regression checks', async (t) => {
    // 1. Direct unit assertions on hasMalformedRequestTarget & normalizeRawUrlPathForRouter
    assert.equal(hasMalformedRequestTarget('/api/workspaces#%2F..%2F..%2Flogin'), true);
    assert.equal(hasMalformedRequestTarget('/api/workspaces?x=1#frag'), true);
    assert.equal(hasMalformedRequestTarget('/domains/x%2F..%2F..%2Flogin'), true);
    assert.equal(hasMalformedRequestTarget('/login?next=%2Fradar'), false);
    assert.equal(hasMalformedRequestTarget('/keywords/50%25%20off'), false);
    assert.equal(
      normalizeRawUrlPathForRouter('/domains/x%2F..%2F..%2Flogin'),
      '/domains/x%2F..%2F..%2Flogin'
    );

    // 2. Fastify app.inject assertions
    const app = createFastifyApp({
      NODE_ENV: 'production',
      ENVIRONMENT: 'production',
      API_SECRET_KEY: TEST_API_KEY,
      SHIELD_PIN: TEST_SHIELD_PIN,
      COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX,
      DATABASE_URL: '',
      SQL_CLIENT: createMockSql(() => [])
    });
    t.after(async () => {
      await app.close();
    });

    for (const badUrl of [
      '/domains/x%2F..%2F..%2Flogin',
      '/api/creators/test%2F..%2F..%2F..%2Fassets%2Fjs/latest-pins'
    ]) {
      const res = await app.inject({ method: 'GET', url: badUrl });
      assert.equal(res.statusCode, 400, `Unauthenticated GET ${badUrl} must return 400`);
      assert.equal(res.json().error, 'BAD_REQUEST');
    }

    for (const pubUrl of ['/assets/js/radar.js', '/login', '/pae-shell.js', '/api/health']) {
      const res = await app.inject({ method: 'GET', url: pubUrl });
      assert.equal(res.statusCode, 200, `Legitimate unauthenticated GET ${pubUrl} must return 200`);
    }

    // 3. Raw TCP HTTP/1.1 regression checks over ephemeral loopback server
    const sendRawHttp = (port, rawRequest) => new Promise((resolve, reject) => {
      const chunks = [];
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(rawRequest);
      });
      socket.setTimeout(5000, () => {
        socket.destroy(new Error('Raw TCP HTTP request timed out'));
      });
      socket.on('data', (chunk) => chunks.push(chunk));
      socket.on('error', reject);
      socket.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const sepIdx = raw.indexOf('\r\n\r\n');
        const head = sepIdx === -1 ? raw : raw.slice(0, sepIdx);
        const body = sepIdx === -1 ? '' : raw.slice(sepIdx + 4);
        const statusMatch = head.match(/^HTTP\/1\.[01]\s+(\d{3})\b/);
        const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
        let json = null;
        try {
          json = JSON.parse(body);
        } catch (_) {
          const lines = body.split('\r\n');
          if (lines.length >= 2) {
            try {
              json = JSON.parse(lines[1]);
            } catch (_) {}
          }
        }
        resolve({ statusCode, head, body, json });
      });
    });

    const srv = await startServer(0, '127.0.0.1', {
      NODE_ENV: 'production',
      ENVIRONMENT: 'production',
      INSTABOX_MACHINE_ID: '',
      API_SECRET_KEY: TEST_API_KEY,
      SHIELD_PIN: TEST_SHIELD_PIN,
      DATABASE_URL: '',
      SQL_CLIENT: createMockSql(() => [])
    });
    try {
      const port = srv.address()?.port;
      assert.ok(port > 0, 'Ephemeral loopback TCP server must bind a positive port');

      const buildRawGet = (target) => [
        `GET ${target} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Accept-Encoding: identity',
        'Connection: close',
        '',
        ''
      ].join('\r\n');

      for (const badTarget of [
        '/api/workspaces#%2F..%2F..%2Flogin',
        '/domains/x%2F..%2F..%2Flogin',
        '/api/creators/test%2F..%2F..%2F..%2Fassets%2Fjs/latest-pins'
      ]) {
        const res = await sendRawHttp(port, buildRawGet(badTarget));
        assert.equal(res.statusCode, 400, `Raw TCP GET ${badTarget} must return HTTP 400`);
        assert.equal(res.json?.error, 'BAD_REQUEST', `Raw TCP GET ${badTarget} must return JSON error BAD_REQUEST`);
      }

      const rawPostBad = [
        'POST /api/cache/invalidate#%2F..%2F..%2F..%2Fapi%2Fauth%2Flogout HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        'Content-Type: application/json',
        'Content-Length: 2',
        'Accept-Encoding: identity',
        'Connection: close',
        '',
        '{}'
      ].join('\r\n');
      const postBadRes = await sendRawHttp(port, rawPostBad);
      assert.equal(postBadRes.statusCode, 400, 'Raw TCP POST /api/cache/invalidate#%2F... must return HTTP 400');
      assert.equal(postBadRes.json?.error, 'BAD_REQUEST');

      for (const okTarget of ['/assets/js/radar.js', '/login', '/pae-shell.js', '/api/health']) {
        const res = await sendRawHttp(port, buildRawGet(okTarget));
        assert.equal(res.statusCode, 200, `Raw TCP GET ${okTarget} must return HTTP 200`);
      }
    } finally {
      await srv.fastify.close();
    }
  });

  it('handles compression negotiation, static precompression, circuit breaker, and AsyncTaskQueue concurrency/drain', async () => {
    assert.ok(COMPRESSION_THRESHOLD_BYTES > 0);
    assert.equal(isCompressibleContentType('application/json; charset=utf-8'), true);
    assert.equal(isCompressibleContentType('image/png'), false);
    assert.equal(negotiateEncoding('gzip, deflate, br'), 'br');
    assert.equal(negotiateEncoding('gzip'), 'gzip');

    const rawBuf = Buffer.from('{"hello":"world"}'.repeat(200), 'utf8');
    const brBuf = await compressBuffer(rawBuf, 'br');
    assert.ok(brBuf.length < rawBuf.length);
    const pre = precompressStaticBuffer(rawBuf);
    assert.ok(pre.br && pre.gzip);
    registerPrecompressedBuffer(rawBuf, pre);

    resetPinterestCircuitBreaker();
    assert.equal(await checkPinterestCircuitBreaker({}), null);
    await tripPinterestCircuitBreaker({}, 'test_429', 60);
    const trippedState = await checkPinterestCircuitBreaker({});
    assert.ok(trippedState);
    assert.equal(trippedState.active, true);
    assert.ok(trippedState.remaining_seconds > 0);
    resetPinterestCircuitBreaker();

    const q = new AsyncTaskQueue(1, 5);
    let maxConcurrent = 0;
    let activeNow = 0;
    const runWork = async (val) => {
      activeNow++;
      if (activeNow > maxConcurrent) maxConcurrent = activeNow;
      await new Promise((r) => setTimeout(r, 10));
      activeNow--;
      return val * 2;
    };
    const [r1, r2] = await Promise.all([q.add(() => runWork(10)), q.add(() => runWork(21))]);
    assert.equal(r1, 20);
    assert.equal(r2, 42);
    assert.equal(maxConcurrent, 1, 'AsyncTaskQueue(1) must serialize concurrent tasks');

    let drained = false;
    registerDrainableQueue({ drain: async () => { drained = true; } });
    await drainRegisteredQueues(500);
    assert.equal(drained, true);
  });
});

describe('01. DB Client Helpers, SQL Guards, sanitizeForJsonb & TtlSingleflightCache', () => {
  it('narrows isReadOnlyQuery safely, runs savepoints/retries, validates SQL guards, and handles DAG sanitizeForJsonb + forceRefresh epoch', async () => {
    // Benign read queries (including identifiers containing cluster/refresh/lock/call)
    assert.equal(isReadOnlyQuery('SELECT cluster_id, refresh_token, lock_key, call_count FROM my_table'), true);
    assert.equal(isReadOnlyQuery('WITH cte AS (SELECT id FROM pins) SELECT * FROM cte'), true);
    // Mutating / session-mutating functions & DDL/DML blocked
    assert.equal(isReadOnlyQuery("SELECT set_config('role', 'postgres', false)"), false);
    assert.equal(isReadOnlyQuery("SELECT pg_notify('ch', 'payload')"), false);
    assert.equal(isReadOnlyQuery('WITH del AS (DELETE FROM pins RETURNING id) SELECT * FROM del'), false);
    assert.equal(isReadOnlyQuery('CLUSTER my_table USING my_idx'), false);
    assert.equal(isReadOnlyQuery('REFRESH MATERIALIZED VIEW mv_test'), false);
    assert.equal(isReadOnlyQuery('LOCK TABLE pins IN ACCESS EXCLUSIVE MODE'), false);
    assert.equal(isReadOnlyQuery('CALL my_proc()'), false);

    assert.equal(isTransientPgConnectionError({ code: '57P01' }), true);
    assert.equal(isStatementTimeoutError({ code: '57014' }), true);
    const jittered = applyLifetimeJitter(300);
    assert.ok(jittered >= 200 && jittered <= 400);

    const mockSql = createMockSql(() => [{ ok: true }]);
    attachTransactionBridge(mockSql);
    const txOut = await runInTx(mockSql, async (tx) => {
      const spVal = await runInSavepoint(tx, 'test_sp', async (spTx) => {
        await spTx`SELECT 1;`;
        return 'saved';
      });
      return spVal;
    });
    assert.equal(txOut, 'saved');
    assert.ok(mockSql.calls.some((c) => c.sql.includes('SAVEPOINT test_sp')));
    assert.ok(mockSql.calls.some((c) => c.sql.includes('RELEASE SAVEPOINT test_sp')));

    let attempts = 0;
    const retried = await withDbRetry(async () => {
      attempts++;
      if (attempts === 1) {
        const e = new Error('connection reset');
        e.code = 'ECONNRESET';
        throw e;
      }
      return 'recovered';
    }, { retries: 2, baseDelayMs: 1 });
    assert.equal(retried, 'recovered');
    assert.equal(attempts, 2);

    // SQL guards
    assert.equal(assertSafeTableAlias('kf'), 'kf');
    assert.throws(() => assertSafeTableAlias('kf; DROP TABLE x'), TypeError);
    assert.equal(assertSafeSqlColumn('p.pin_id'), 'p.pin_id');
    assert.throws(() => assertSafeSqlColumn('pin_id; --'), TypeError);
    assert.match(ACTIVE_CAMPAIGN_FOLDER_FILTER_SQL('kf'), /pause_crawlers/);
    assert.match(ACTIVE_CREATOR_FOLDER_FILTER_SQL('kf'), /pause_competitors/);
    assert.equal(ACTIVE_CAMPAIGN_FOLDER_FILTER_SQL('kf').includes("#>> '{}'"), false);
    assert.equal(ACTIVE_CREATOR_FOLDER_FILTER_SQL('kf').includes("#>> '{}'"), false);
    assert.match(ACTIVE_SERP_CAMPAIGN_FILTER_SQL('kf'), /COALESCE\(kf\.serp_crawl_enabled, TRUE\) = TRUE/);
    assert.match(ACTIVE_NEWBORN_CAMPAIGN_FILTER_SQL('kf'), /COALESCE\(kf\.newborn_crawl_enabled, TRUE\) = TRUE/);
    assert.match(ACTIVE_VELOCITY_CAMPAIGN_FILTER_SQL('kf'), /COALESCE\(kf\.velocity_tracking_enabled, TRUE\) = TRUE/);
    assert.throws(() => ACTIVE_SERP_CAMPAIGN_FILTER_SQL('kf; DROP TABLE x'), TypeError);
    assert.throws(() => ACTIVE_NEWBORN_CAMPAIGN_FILTER_SQL('kf; DROP TABLE x'), TypeError);
    assert.throws(() => ACTIVE_VELOCITY_CAMPAIGN_FILTER_SQL('kf; DROP TABLE x'), TypeError);
    assert.ok(activeCampaignFolderFilterSql(mockSql, 'kf'));
    assert.ok(activeCreatorFolderFilterSql(mockSql, 'kf'));
    assert.ok(activeSerpCampaignFilterSql(mockSql, 'f'));
    assert.ok(activeNewbornCampaignFilterSql(mockSql, 'f'));
    assert.ok(activeVelocityCampaignFilterSql(mockSql, 'f'));
    assert.match(String(activeSerpCampaignFilterSql(null, 'f')), /COALESCE\(f\.serp_crawl_enabled, TRUE\) = TRUE/);
    assert.match(String(activeNewbornCampaignFilterSql(null, 'f')), /COALESCE\(f\.newborn_crawl_enabled, TRUE\) = TRUE/);
    assert.match(String(activeVelocityCampaignFilterSql(null, 'f')), /COALESCE\(f\.velocity_tracking_enabled, TRUE\) = TRUE/);
    assert.ok(shardModSql(mockSql, 'p.pin_id', 3, 20));
    assert.ok(shardModSql(mockSql, 'p.pin_id', 0, 1));

    // DAG-safe sanitizeForJsonb preserves shared refs, strips lone surrogates & breaks true cycles
    const shared = { label: 'ok\uD800bad\uDC00end' };
    const cleanDag = sanitizeForJsonb({ a: shared, b: shared });
    assert.equal(cleanDag.a.label, 'okbadend');
    assert.equal(cleanDag.b.label, 'okbadend');
    const cyclic = { name: 'root' };
    cyclic.self = cyclic;
    const cleanCyclic = sanitizeForJsonb(cyclic);
    assert.equal(cleanCyclic.self, '[Circular]');

    // Semaphore clamps <= 0 to 1
    const sem = new Semaphore(0);
    assert.equal(await sem.run(async () => 42), 42);

    // TtlSingleflightCache coalescing + forceRefresh epoch isolation
    const cache = new TtlSingleflightCache({ maxEntries: 10, defaultTtlMs: 5000 });
    let fetches = 0;
    const [a, b] = await Promise.all([
      cache.getOrFetch('k1', async () => { fetches++; return 'v1'; }),
      cache.getOrFetch('k1', async () => { fetches++; return 'v1'; })
    ]);
    assert.equal(a, 'v1');
    assert.equal(b, 'v1');
    assert.equal(fetches, 1);

    let resolveSlow;
    const slowPromise = cache.getOrFetch('k2', () => new Promise((r) => { resolveSlow = r; }));
    const fastResult = await cache.getOrFetch('k2', async () => 'fresh-value', { forceRefresh: true });
    assert.equal(fastResult, 'fresh-value');
    resolveSlow('stale-value');
    await slowPromise;
    assert.equal(cache.get('k2'), 'fresh-value', 'Stale pre-forceRefresh flight must not clobber fresh entry');

    // Item 2: resolveDefaultListenHost smart InstaBox-now / VPS-later default host selection
    assert.equal(
      resolveDefaultListenHost(
        undefined,
        { NODE_ENV: 'production', INSTABOX_MACHINE_ID: 'm_agq2t32m5xv5joj67rqoze5h4u' },
        { procEnv: {}, existsSync: () => false }
      ),
      '0.0.0.0'
    );
    assert.equal(
      resolveDefaultListenHost(
        undefined,
        {},
        { procEnv: { NODE_ENV: 'production' }, existsSync: (p) => p === '/data/app/.git' }
      ),
      '0.0.0.0'
    );
    assert.equal(
      resolveDefaultListenHost(
        undefined,
        { NODE_ENV: 'development', INSTABOX_MACHINE_ID: 'm_agq2t32m5xv5joj67rqoze5h4u' },
        { procEnv: {}, existsSync: () => true }
      ),
      '127.0.0.1'
    );
    assert.equal(
      resolveDefaultListenHost(
        undefined,
        { NODE_ENV: 'test', INSTABOX_MACHINE_ID: 'm_agq2t32m5xv5joj67rqoze5h4u' },
        { procEnv: {}, existsSync: () => true }
      ),
      '127.0.0.1'
    );
    assert.equal(
      resolveDefaultListenHost(
        undefined,
        { NODE_ENV: 'production', INSTABOX_MACHINE_ID: '' },
        { procEnv: {}, existsSync: () => false }
      ),
      '127.0.0.1'
    );
    assert.equal(
      resolveDefaultListenHost(
        undefined,
        { NODE_ENV: 'production', HOST: '127.0.0.1', INSTABOX_MACHINE_ID: 'm_agq2t32m5xv5joj67rqoze5h4u' },
        { procEnv: {}, existsSync: () => true }
      ),
      '127.0.0.1'
    );
    assert.equal(
      resolveDefaultListenHost(
        '127.0.0.1',
        { NODE_ENV: 'production', INSTABOX_MACHINE_ID: 'm_agq2t32m5xv5joj67rqoze5h4u' },
        { procEnv: {}, existsSync: () => true }
      ),
      '127.0.0.1'
    );

    // startServer fails closed in production without DATABASE_URL and defaults host to 127.0.0.1 on VPS vs 0.0.0.0 on InstaBox
    await assert.rejects(
      () => startServer(0, '127.0.0.1', { NODE_ENV: 'production', DATABASE_URL: '' }),
      /DATABASE_URL is not configured/i
    );
    const prevHostEnv = process.env.HOST;
    delete process.env.HOST;
    let prodDefaultHostServer = null;
    let instaboxProdHostServer = null;
    try {
      prodDefaultHostServer = await startServer(0, undefined, {
        NODE_ENV: 'production',
        ENVIRONMENT: 'production',
        INSTABOX_MACHINE_ID: '',
        API_SECRET_KEY: TEST_API_KEY,
        SHIELD_PIN: TEST_SHIELD_PIN,
        DATABASE_URL: '',
        SQL_CLIENT: createMockSql(() => [])
      });
      const prodAddr = prodDefaultHostServer.address();
      assert.equal(prodAddr?.address, '127.0.0.1', 'startServer must default host to 127.0.0.1 on dedicated VPS in production');
      assert.ok(prodAddr?.port > 0, 'startServer must bind an ephemeral loopback port');

      instaboxProdHostServer = await startServer(0, undefined, {
        NODE_ENV: 'production',
        ENVIRONMENT: 'production',
        INSTABOX_MACHINE_ID: 'm_agq2t32m5xv5joj67rqoze5h4u',
        API_SECRET_KEY: TEST_API_KEY,
        SHIELD_PIN: TEST_SHIELD_PIN,
        DATABASE_URL: '',
        SQL_CLIENT: createMockSql(() => [])
      });
      const instaboxAddr = instaboxProdHostServer.address();
      assert.equal(instaboxAddr?.address, '0.0.0.0', 'startServer must bind 0.0.0.0 on InstaBox in production');
      assert.ok(instaboxAddr?.port > 0, 'startServer must bind an ephemeral InstaBox port');
    } finally {
      if (prevHostEnv !== undefined) process.env.HOST = prevHostEnv;
      if (prodDefaultHostServer?.fastify) await prodDefaultHostServer.fastify.close();
      if (instaboxProdHostServer?.fastify) await instaboxProdHostServer.fastify.close();
    }
  });

  it('binds typed OID 3802 JSONB parameters via jsonbParam without string-to-primitive collapse and exposes .json across proxies', async () => {
    const client = createSqlClient('postgres://127.0.0.1:5432/pae_test', { max: 1 });
    try {
      assert.equal(client.options?.types?.json?.to, 3802);
      assert.equal(typeof client.json, 'function');
      assert.equal(typeof client.noRetry.json, 'function');

      // Null and undefined return null directly
      assert.equal(jsonbParam(client, null), null);
      assert.equal(jsonbParam(client, undefined), null);

      // Strips \u0000 and lone UTF-16 surrogates, then delegates to sql.json(clean)
      const sanitizedParam = jsonbParam(client, {
        title: 'ok\u0000\uD800bad\uDC00end',
        nested: ['a\u0000b']
      });
      assert.equal(sanitizedParam.type, 3802);
      assert.deepEqual(sanitizedParam.value, { title: 'okbadend', nested: ['ab'] });

      // Preserves exact string literals ("true", "null", "12345", "900000000000000001") without collapse
      for (const oid of [114, 3802]) {
        const serialize = client.options?.serializers?.[oid];
        const parse = client.options?.parsers?.[oid];
        assert.equal(typeof serialize, 'function', `Expected JSON serializer registered for OID ${oid}`);
        assert.equal(typeof parse, 'function', `Expected JSON parser registered for OID ${oid}`);

        for (const strVal of ['true', 'null', '12345', '900000000000000001']) {
          const bound = jsonbParam(client, strVal);
          assert.equal(bound.type, 3802);
          assert.equal(bound.value, strVal);
          const wire = serialize(bound.value);
          assert.equal(wire, JSON.stringify(strVal), `OID ${oid} must preserve ${strVal} as JSON string`);
          const decoded = parse(wire);
          assert.equal(typeof decoded, 'string');
          assert.equal(decoded, strVal);
        }

        assert.equal(serialize([{ pin_id: '1' }]), '[{"pin_id":"1"}]');
        assert.equal(serialize({ a: 1 }), '{"a":1}');
        assert.deepEqual(parse({ alreadyParsed: true }), { alreadyParsed: true });
      }

      // Proxy binding for sql.noRetry.json and custom target.json `this` binding
      const noRetryParam = jsonbParam(client.noRetry, '900000000000000001');
      assert.equal(noRetryParam.type, 3802);
      assert.equal(noRetryParam.value, '900000000000000001');

      const fakeBase = Object.assign(() => Promise.resolve([]), {
        tag: 'bound-target',
        json(v) {
          return { owner: this.tag, value: v };
        }
      });
      const bridged = attachTransactionBridge(fakeBase);
      assert.deepEqual(bridged.json({ ok: 1 }), { owner: 'bound-target', value: { ok: 1 } });
      assert.deepEqual(bridged.noRetry.json({ ok: 2 }), { owner: 'bound-target', value: { ok: 2 } });

      // Falls back to JSON.stringify(clean) when sql.json is absent, and uses mock sql.json when present
      assert.equal(jsonbParam(null, { k: 'v\u00001' }), '{"k":"v1"}');
      assert.equal(jsonbParam({}, 'true'), '"true"');
      assert.equal(jsonbParam({}, '900000000000000001'), '"900000000000000001"');
      assert.equal(jsonbParam(createMockSql(), { k: 'v\u00002' }), '{"k":"v2"}');
    } finally {
      await client.end({ timeout: 0 });
    }
  });

  it('patchPostgresFiles applies all 4 patches idempotently and prevents Bind from mutating parameters[i] on retry', async () => {
    const syntheticConnectionJs = [
      'function createHarness({ socket, options, b, Errors, error, idleTimer, lifeTimer, connectTimer, data, connected }) {',
      '  let chunk = Buffer.from("x")',
      '  let nextWriteTimer = null',
      '  let incoming = null',
      '  let remaining = 0',
      '  let incomings = null',
      '  function nextWrite(fn) {',
      '    const x = socket.write(chunk, fn)',
      '    nextWriteTimer !== null && clearImmediate(nextWriteTimer)',
      '    chunk = nextWriteTimer = null',
      '    return x',
      '  }',
      '  async function closed(hadError) {',
      '    incoming = Buffer.alloc(0)',
      '    remaining = 0',
      '    incomings = null',
      '    clearImmediate(nextWriteTimer)',
      "    socket.removeListener('data', data)",
      "    socket.removeListener('connect', connected)",
      '    idleTimer.cancel()',
      '    lifeTimer.cancel()',
      '    connectTimer.cancel()',
      '',
      '    socket.removeAllListeners()',
      '    socket = null',
      '  }',
      "  function Bind(parameters, types, statement = '', portal = '') {",
      '    let prev',
      '      , type',
      '',
      '    b().B().str(portal + b.N).str(statement + b.N).i16(0).i16(parameters.length)',
      '',
      '    parameters.forEach((x, i) => {',
      '      if (x === null)',
      '        return b.i32(0xFFFFFFFF)',
      '',
      '      type = types[i]',
      '      parameters[i] = x = type in options.serializers',
      '        ? options.serializers[type](x)',
      "        : '' + x",
      '',
      '      prev = b.i',
      '      b.inc(4).str(x).i32(b.i - prev - 4, prev)',
      '    })',
      '',
      '    b.i16(0)',
      '',
      '    return b.end()',
      '  }',
      '  return { nextWrite, closed, Bind }',
      '}',
      'createHarness'
    ].join('\n');

    const syntheticIndexJs = [
      'async function scope(sql, name, uncaughtError, PostgresError) {',
      '  try {',
      '    return await Promise.resolve(1)',
      '      } catch (e) {',
      '        await (name',
      '          ? sql`rollback to ${ sql(name) }`',
      '          : sql`rollback`',
      '        )',
      "        throw e instanceof PostgresError && e.code === '25P02' && uncaughtError || e",
      '      }',
      '}'
    ].join('\n');

    await withTempSyntheticRepo('pae-patch-pg-', {
      'node_modules/postgres/package.json': JSON.stringify({ name: 'postgres', version: '3.4.9' }),
      'node_modules/postgres/src/connection.js': syntheticConnectionJs,
      'node_modules/postgres/src/index.js': syntheticIndexJs
    }, async (rootDir) => {
      const first = patchPostgresFiles(rootDir);
      assert.equal(first.version, '3.4.9');
      assert.equal(first.nextWrite, 'patched');
      assert.equal(first.closed, 'patched');
      assert.equal(first.bindNonMutating, 'patched');
      assert.equal(first.rollback, 'patched');

      // Execute the patched Bind() twice on the SAME parameters array to simulate prepared-statement retry
      const patchedConnSrc = await readTempFileText(path.join(rootDir, 'node_modules', 'postgres', 'src', 'connection.js'));
      const createHarness = vm.runInNewContext(patchedConnSrc, {
        Buffer,
        clearImmediate
      });

      const recordedPayloads = [];
      let currentStrings = [];
      const b = () => {
        currentStrings = [];
        return b;
      };
      b.N = '\0';
      b.i = 0;
      b.B = () => b;
      b.i16 = () => b;
      b.i32 = () => b;
      b.inc = () => b;
      b.str = (s) => {
        currentStrings.push(s);
        b.i += String(s).length;
        return b;
      };
      b.end = () => {
        const snapshot = currentStrings.slice();
        recordedPayloads.push(snapshot);
        return snapshot;
      };

      const errorsSeen = [];
      const harness = createHarness({
        socket: null,
        options: { serializers: { 3802: (v) => JSON.stringify(v) } },
        b,
        Errors: { connection: (code) => Object.assign(new Error(code), { code }) },
        error: (err) => errorsSeen.push(err),
        idleTimer: { cancel() {} },
        lifeTimer: { cancel() {} },
        connectTimer: { cancel() {} },
        data: () => {},
        connected: () => {}
      });

      const params = [{ a: 1 }, 'true', '900000000000000001', null];
      const types = [3802, 3802, 3802, 3802];
      const pass1 = harness.Bind(params, types);
      assert.deepEqual(params, [{ a: 1 }, 'true', '900000000000000001', null], 'Bind must NOT mutate parameters[i] in-place');
      const pass2 = harness.Bind(params, types);
      assert.deepEqual(pass1, ['\0', '\0', '{"a":1}', '"true"', '"900000000000000001"']);
      assert.deepEqual(pass2, pass1, 'Retry Bind() must produce identical single-encoded JSONB wire bytes');
      assert.equal(recordedPayloads.length, 2);

      // Guarded nextWrite rejects cleanly when socket is null instead of throwing TypeError
      assert.equal(harness.nextWrite(), false);
      assert.equal(errorsSeen.length, 1);
      assert.equal(errorsSeen[0].code, 'CONNECTION_CLOSED');

      // Second patch pass is strictly idempotent across all 4 patches
      const second = patchPostgresFiles(rootDir);
      assert.equal(second.nextWrite, 'already_patched');
      assert.equal(second.closed, 'already_patched');
      assert.equal(second.bindNonMutating, 'already_patched');
      assert.equal(second.rollback, 'already_patched');
    });
  });

  it('verifyAcyclicModuleDag rejects raw ::jsonb casts, (#>> \'{}\')::jsonb unwraps, and dead exports across src/ and scripts/ while permitting static \'{}\'::jsonb', async () => {
    await withTempSyntheticRepo('pae-dag-clean-', {
      'src/clean.mjs': [
        'export function runClean(sql, val) {',
        "  return sql`SELECT COALESCE(metadata, '{}'::jsonb), COALESCE(tags, '[]'::jsonb), ${val}`;",
        '}'
      ].join('\n'),
      'scripts/worker.mjs': [
        "import { runClean } from '../src/clean.mjs';",
        'export function exec(sql) {',
        "  const q = sql`SELECT LOWER(elem #>> '{}') FROM jsonb_array_elements('[]'::jsonb) AS elem`;",
        '  return [runClean(sql, { a: 1 }), q];',
        '}'
      ].join('\n'),
      'tests/worker.test.mjs': "import { exec } from '../scripts/worker.mjs';\nvoid exec;\n"
    }, async (rootDir) => {
      const report = verifyAcyclicModuleDag(rootDir);
      assert.equal(report.ok, true);
      assert.deepEqual(report.rawJsonbViolations, []);
      assert.equal(report.totalDeadExportCount, 0);
    });

    await withTempSyntheticRepo('pae-dag-script-dead-', {
      'scripts/dead-script.mjs': 'export function unusedScriptExport() { return 1; }\n'
    }, async (rootDir) => {
      const report = verifyAcyclicModuleDag(rootDir);
      assert.equal(report.ok, false);
      assert.equal(report.totalDeadExportCount, 1);
      assert.ok(report.deadExports.some((e) => e.file === 'scripts/dead-script.mjs' && e.exports.includes('unusedScriptExport')));
    });

    await withTempSyntheticRepo('pae-dag-bad-', {
      'src/bad.mjs': [
        'export function badWrite(sql, x) {',
        '  return sql`INSERT INTO t (meta) VALUES (${JSON.stringify(x)}::jsonb)`;',
        '}',
        'export function badRead(sql) {',
        "  return sql`SELECT ((metadata #>> '{}')::jsonb)->>'status' FROM t`;",
        '}'
      ].join('\n'),
      'scripts/bad-job.mjs': [
        "import { badWrite, badRead } from '../src/bad.mjs';",
        'export function run(sql, payload) {',
        '  const a = sql`SELECT * FROM jsonb_to_recordset(${payload}::jsonb) AS u(id int)`;',
        "  const b = sql`SELECT (metadata #>> '{}')::jsonb FROM t`;",
        '  return [badWrite(sql, payload), badRead(sql), a, b];',
        '}'
      ].join('\n')
    }, async (rootDir) => {
      const report = verifyAcyclicModuleDag(rootDir);
      assert.equal(report.ok, false);
      assert.equal(report.rawJsonbViolations.length, 4);
      assert.ok(report.rawJsonbViolations.some((v) => v.startsWith('src/bad.mjs:2')));
      assert.ok(report.rawJsonbViolations.some((v) => v.startsWith('src/bad.mjs:5')));
      assert.ok(report.rawJsonbViolations.some((v) => v.startsWith('scripts/bad-job.mjs:3')));
      assert.ok(report.rawJsonbViolations.some((v) => v.startsWith('scripts/bad-job.mjs:4')));
    });
  });
});

describe('01. Migration Runner (Advisory Lock, Reserved Session, Non-Replayable CONCURRENTLY & Clean 001 Baseline)', () => {
  it('acquires pg_advisory_lock, unlocks in finally on success & error, and never closes injected sqlClient', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pae-w6-lock-'));
    try {
      await writeFile(path.join(tmpDir, '027a_valid_tx.sql'), 'SELECT 1;\n', 'utf8');

      const events = [];
      let injectedEndCalls = 0;
      const makeSpySql = ({ failApply = false } = {}) => {
        const fn = async (strings, ...values) => {
          const q = buildQueryText(strings);
          events.push({ kind: 'query', q, values });
          return [];
        };
        fn.unsafe = async (stmt) => {
          events.push({ kind: 'unsafe', stmt });
          if (failApply) throw new Error('simulated DDL failure');
          return [];
        };
        fn.begin = async (cb) => {
          events.push({ kind: 'begin' });
          const tx = async (strings, ...values) => {
            events.push({ kind: 'tx_query', q: buildQueryText(strings), values });
            return [];
          };
          tx.unsafe = async (stmt) => {
            events.push({ kind: 'tx_unsafe', stmt });
            if (failApply) throw new Error('simulated tx DDL failure');
            return [];
          };
          await cb(tx);
          events.push({ kind: 'commit' });
        };
        fn.end = async () => { injectedEndCalls++; };
        return fn;
      };

      const res = await runMigrations({ migrationsDir: tmpDir, sqlClient: makeSpySql() });
      assert.equal(res.applied, 1);
      assert.equal(injectedEndCalls, 0);

      const lockIdx = events.findIndex((e) => e.kind === 'query' && e.q.includes('pg_advisory_lock'));
      const appliedIdx = events.findIndex((e) => e.kind === 'query' && e.q.includes('FROM schema_migrations'));
      const commitIdx = events.findIndex((e) => e.kind === 'commit');
      const unlockIdx = events.findIndex((e) => e.kind === 'query' && e.q.includes('pg_advisory_unlock'));
      assert.ok(lockIdx >= 0 && appliedIdx > lockIdx && unlockIdx > commitIdx);
      assert.equal(events[lockIdx].values[0], MIGRATION_ADVISORY_LOCK_ID);
      assert.equal(events[unlockIdx].values[0], MIGRATION_ADVISORY_LOCK_ID);

      events.length = 0;
      await assert.rejects(
        () => runMigrations({ migrationsDir: tmpDir, sqlClient: makeSpySql({ failApply: true }) }),
        /simulated tx DDL failure/
      );
      assert.ok(events.some((e) => e.kind === 'query' && e.q.includes('pg_advisory_unlock')));
      assert.equal(injectedEndCalls, 0);

      let ownedEndCalls = 0;
      const ownedFactory = () => {
        const c = makeSpySql();
        c.end = async () => { ownedEndCalls++; };
        return c;
      };
      await runMigrations({ dbUrl: 'postgresql://u:p@127.0.0.1:5432/db', migrationsDir: tmpDir, dryRun: true, createClientFn: ownedFactory });
      await listMigrations({ dbUrl: 'postgresql://u:p@127.0.0.1:5432/db', migrationsDir: tmpDir, createClientFn: ownedFactory });
      assert.equal(ownedEndCalls, 2);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('pins a single sql.reserve() session for lock/tx/unlock/release and never replays failed CONCURRENTLY migrations', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pae-w6-reserve-'));
    try {
      await writeFile(path.join(tmpDir, '027AB_reserved_tx.sql'), 'ALTER TABLE public.demo ADD COLUMN x INT;\n', 'utf8');
      const discovered = getMigrationFiles(tmpDir);
      assert.equal(discovered.length, 1);
      assert.equal(discovered[0].version, '027ab');

      const makeReservedPoolMock = ({ failDdl = false } = {}) => {
        const log = [];
        const pool = async (strings) => { throw new Error(`Outer pool must NOT execute SQL: ${buildQueryText(strings)}`); };
        pool.unsafe = async () => { throw new Error('Outer pool.unsafe must NOT run'); };
        pool.begin = async () => { throw new Error('Outer pool.begin must NOT run'); };
        pool.end = async () => { throw new Error('Injected pool.end must NOT run'); };
        pool.reserve = async () => {
          log.push({ kind: 'reserve' });
          const conn = async (strings, ...values) => {
            log.push({ kind: 'conn_query', q: buildQueryText(strings), values });
            return [];
          };
          conn.unsafe = async (stmt) => {
            log.push({ kind: 'conn_unsafe', stmt });
            if (failDdl && stmt.includes('ALTER TABLE')) throw new Error('ECONNRESET mid-tx DDL failure');
            return [];
          };
          conn.release = () => { log.push({ kind: 'release' }); };
          return conn;
        };
        return { pool, log };
      };

      const classify = (log) => log.map((e) => {
        if (e.kind === 'reserve' || e.kind === 'release') return e.kind;
        if (e.kind === 'conn_unsafe') return (e.stmt === 'BEGIN' || e.stmt === 'COMMIT' || e.stmt === 'ROLLBACK') ? e.stmt : 'DDL';
        if (e.q.includes('pg_advisory_lock')) return 'LOCK';
        if (e.q.includes('pg_advisory_unlock')) return 'UNLOCK';
        if (e.q.includes('CREATE TABLE IF NOT EXISTS schema_migrations')) return 'ENSURE_SM';
        if (e.q.includes('FROM schema_migrations')) return 'SELECT_SM';
        if (e.q.includes('INSERT INTO schema_migrations')) return 'INSERT_SM';
        return e.q;
      });

      const okMock = makeReservedPoolMock({ failDdl: false });
      assert.equal((await runMigrations({ migrationsDir: tmpDir, sqlClient: okMock.pool })).applied, 1);
      assert.deepEqual(classify(okMock.log), ['reserve', 'LOCK', 'ENSURE_SM', 'SELECT_SM', 'BEGIN', 'DDL', 'INSERT_SM', 'COMMIT', 'UNLOCK', 'release']);

      const failMock = makeReservedPoolMock({ failDdl: true });
      await assert.rejects(() => runMigrations({ migrationsDir: tmpDir, sqlClient: failMock.pool }), /ECONNRESET mid-tx DDL failure/);
      assert.deepEqual(classify(failMock.log), ['reserve', 'LOCK', 'ENSURE_SM', 'SELECT_SM', 'BEGIN', 'DDL', 'ROLLBACK', 'UNLOCK', 'release']);

      // Non-transactional CONCURRENTLY mid-file failure must NEVER replay statement #1
      const concFile = path.join(tmpDir, '027b_conc_retry_test.sql');
      await writeFile(concFile, 'DROP INDEX CONCURRENTLY IF EXISTS public.idx_a;\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx_b ON public.t (col);\n', 'utf8');
      const executed = [];
      const concSql = async (strings) => { executed.push(buildQueryText(strings)); return []; };
      concSql.unsafe = async (stmt) => {
        executed.push(stmt);
        if (stmt.includes('CREATE INDEX CONCURRENTLY')) throw new Error('connection reset ECONNRESET timeout');
        return [];
      };
      concSql.begin = async () => { throw new Error('CONCURRENTLY migration must never enter sql.begin()'); };
      await assert.rejects(
        () => applyMigration(concSql, { version: '027b', name: 'conc_retry_test', filename: '027b_conc_retry_test.sql', filepath: concFile, numericPrefix: 27 }, { maxRetries: 3 }),
        /ECONNRESET/
      );
      assert.equal(executed.filter((s) => s.includes('DROP INDEX CONCURRENTLY')).length, 1);
      assert.equal(executed.filter((s) => s.includes('CREATE INDEX CONCURRENTLY')).length, 1);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('parses CLI flags cleanly, rejects unsafe migration DDL, validates clean LF-only 001_clean_schema.sql, and executes CONCURRENTLY non-transactionally', async () => {
    const parsedCli = parseCliArgs(
      [
        '--url=postgresql://pae:p=ss@db.example.internal:5432/pin_arbitrage?sslmode=require&application_name=pae-migrate',
        '--up-to=001',
        '--file=001_clean_schema.sql',
        '--dry-run',
        '--allow-offline'
      ],
      { DATABASE_URL: 'postgresql://fallback/db' }
    );
    assert.equal(parsedCli.dbUrl, 'postgresql://pae:p=ss@db.example.internal:5432/pin_arbitrage?sslmode=require&application_name=pae-migrate');
    assert.equal(parsedCli.upToVersion, '001');
    assert.equal(parsedCli.singleFile, '001_clean_schema.sql');
    assert.equal(parsedCli.dryRun, true);
    assert.equal(parsedCli.allowOffline, true);

    assert.equal(splitSqlStatements('SELECT 1; DO $$ BEGIN PERFORM 1; END $$;').length, 2);
    assert.equal(calculateChecksum('SELECT 1;').length, 64);

    assert.throws(() => validateMigrationContent({ version: '001', filename: '001_bad.sql', numericPrefix: 1 }, 'SELECT 1;\r\n'), /CRLF/);
    assert.throws(() => validateMigrationContent({ version: '001', filename: '001_bad.sql', numericPrefix: 1 }, 'BEGIN;\nSELECT 1;\nCOMMIT;\n'), /BEGIN\/COMMIT/);
    assert.throws(() => validateMigrationContent({ version: '001', filename: '001_bad.sql', numericPrefix: 1 }, "DELETE FROM public.schema_migrations WHERE version = '001';\n"), /DELETE FROM schema_migrations/i);
    assert.throws(() => validateMigrationContent({ version: '001', filename: '001_bad.sql', numericPrefix: 1 }, 'CREATE INDEX CONCURRENTLY idx_x ON t(c);\nUPDATE t SET c = 1;\n'), /CONCURRENTLY/);

    // Validate real on-disk clean-slate baseline 001_clean_schema.sql
    const files = getMigrationFiles();
    assert.equal(files.length, 1, 'Expected strictly 1 clean-slate migration file in scripts/migrations/');
    const baseline = files[0];
    assert.equal(baseline.version, '001');
    assert.equal(baseline.filename, '001_clean_schema.sql');

    const rawBytes = await loadMigrationBytes('001_clean_schema.sql');
    const crCount = rawBytes.filter((b) => b === 13).length;
    assert.equal(crCount, 0, '001_clean_schema.sql must be strictly LF-only (0 CR bytes)');
    const text = rawBytes.toString('utf8');
    assert.ok(text.includes('chk_ws_settings_cookie_enc_v1'), '001_clean_schema.sql must enforce enc:v1 cookie constraint');
    assert.ok(text.includes('workspace_newborn_pins'), '001_clean_schema.sql must define workspace_newborn_pins');
    assert.ok(text.includes('workspace_creator_tracked_pins'), '001_clean_schema.sql must define workspace_creator_tracked_pins');
    assert.ok(text.includes('keyword_expansions'), '001_clean_schema.sql must define keyword_expansions');
    assert.ok(text.includes('trends_cache'), '001_clean_schema.sql must define trends_cache');
    assert.ok(text.includes('watchlist_sweep_interval_days'), '001_clean_schema.sql must define watchlist_sweep_interval_days');
    assert.ok(text.includes('idx_ww_creator_sweep_due'), '001_clean_schema.sql must define idx_ww_creator_sweep_due');
    assert.ok(text.includes('idx_ump_visual_annotations_tags_gin'), '001_clean_schema.sql must define idx_ump_visual_annotations_tags_gin');
    assert.equal(text.includes('age_days NUMERIC DEFAULT 180'), false, 'candidate_graph_nodes.age_days must not default to 180');
    assert.ok(text.includes('ALTER TABLE public.candidate_graph_nodes ALTER COLUMN age_days DROP DEFAULT'), '001_clean_schema.sql must drop legacy age_days default');
    for (const retiredObj of [
      'pa_topic_clusters_page',
      'app_settings',
      'newborn_candidates',
      'newborn_rookie_accounts',
      'keyword_guided_capsules',
      'seed_guided_search_capsules'
    ]) {
      assert.equal(text.includes(retiredObj), false, `001_clean_schema.sql must contain zero references to retired object '${retiredObj}'`);
    }

    const valRes = validateMigrationContent(baseline, text);
    assert.equal(valRes.valid, true);
    assert.equal(valRes.skippedStrict, false, '001_clean_schema.sql must undergo strict >= 001 validation');

    // 001_clean_schema.sql runs transactionally in applyMigration mock including Phase 4A retirement cleanup
    const txStmts = [];
    let enteredTx = false;
    const mockTxSql = Object.assign(async () => [], {
      unsafe: async () => { throw new Error('001_clean_schema.sql must run inside tx'); },
      begin: async (cb) => {
        enteredTx = true;
        const tx = Object.assign(async () => [], { unsafe: async (s) => { txStmts.push(s); return []; } });
        await cb(tx);
      }
    });
    assert.equal((await applyMigration(mockTxSql, baseline)).success, true);
    assert.equal(enteredTx, true);
    assert.ok(txStmts.length > 0, '001_clean_schema.sql must execute DDL statements inside tx');
    assert.ok(
      txStmts.some((s) => /DROP TABLE IF EXISTS public\.app_settings/i.test(s)),
      'applyMigration for 001_clean_schema.sql must execute idempotent retirement table drop'
    );
    assert.ok(
      txStmts.some((s) => /DROP FUNCTION IF EXISTS public\.pa_topic_clusters_page/i.test(s)),
      'applyMigration for 001_clean_schema.sql must execute idempotent retirement function drop'
    );

    // Test non-transactional CONCURRENTLY execution via a temp synthetic .sql file in tmpDir
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pae-conc-nontx-'));
    try {
      const concFilename = '002_concurrent_indexes.sql';
      const concPath = path.join(tmpDir, concFilename);
      const concSqlText = [
        'DROP INDEX CONCURRENTLY IF EXISTS public.idx_synthetic_old;',
        'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_synthetic_new ON public.workspaces (slug);',
        ''
      ].join('\n');
      await writeFile(concPath, concSqlText, 'utf8');

      const concMig = {
        version: '002',
        name: 'concurrent_indexes',
        filename: concFilename,
        filepath: concPath,
        numericPrefix: 2
      };
      const concVal = validateMigrationContent(concMig, concSqlText);
      assert.equal(concVal.valid, true);
      assert.equal(concVal.skippedStrict, false);

      const nonTxStmts = [];
      let enteredNonTx = false;
      const mockNonTx = Object.assign(async () => [], {
        unsafe: async (s) => { nonTxStmts.push(s); return []; },
        begin: async () => { enteredNonTx = true; }
      });
      assert.equal((await applyMigration(mockNonTx, concMig)).success, true);
      assert.equal(enteredNonTx, false);
      assert.equal(nonTxStmts.length, 2);
      for (const stmt of nonTxStmts) {
        assert.match(stmt, /\bCONCURRENTLY\s+IF\s+(?:NOT\s+)?EXISTS\b/i);
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('01. Phase 4A.3 Workflow Choice Guard, Watchlist/Folder Fleet Parity & Pulse Boundary Sanitizer', () => {
  it('validates workflow_dispatch choice enums across all 4 workflows and rejects invalid choices with 400 BAD_REQUEST before token check or HTTP fetch', async () => {
    assert.deepEqual(VALID_WORKFLOW_CHOICES['crawler-pipeline.yml'].crawl_mode, ['sharded_boards', 'discovery', 'refresh']);
    assert.deepEqual(VALID_WORKFLOW_CHOICES['keyword-intelligence-velocity.yml'].crawl_scope, ['all_pins', 'active_serp']);
    assert.deepEqual(VALID_WORKFLOW_CHOICES['newborn-hunter.yml'].mode, ['auto_cycle', 'discovery', 'watchlist_poll', 'snowball', 'db_run']);
    assert.deepEqual(VALID_WORKFLOW_CHOICES['related-pins-crawler.yml'].mode, ['seed_deep', 'account_quick']);

    // Valid choices & unknown workflows pass
    assert.deepEqual(validateWorkflowChoiceInputs('crawler-pipeline.yml', { crawl_mode: 'sharded_boards' }), { ok: true });
    assert.deepEqual(validateWorkflowChoiceInputs('.github/workflows/keyword-intelligence-velocity.yml', { crawl_scope: 'active_serp' }), { ok: true });
    assert.deepEqual(validateWorkflowChoiceInputs('newborn-hunter.yml', { mode: 'db_run' }), { ok: true });
    assert.deepEqual(validateWorkflowChoiceInputs('related-pins-crawler.yml', { mode: 'account_quick' }), { ok: true });
    assert.deepEqual(validateWorkflowChoiceInputs('custom-unknown.yml', { mode: 'anything' }), { ok: true });
    assert.deepEqual(validateWorkflowChoiceInputs('crawler-pipeline.yml', {}), { ok: true });

    // Invalid choices across all 4 workflows fail with 400 BAD_REQUEST and 0 HTTP calls even without GITHUB_TOKEN
    let fetchCalls = 0;
    const invalidCases = [
      ['crawler-pipeline.yml', { crawl_mode: 'bogus_mode' }, 'crawl_mode'],
      ['keyword-intelligence-velocity.yml', { crawl_scope: 'displaced_only' }, 'crawl_scope'],
      ['newborn-hunter.yml', { mode: 'instant_scrape' }, 'mode'],
      ['related-pins-crawler.yml', { mode: 'full_graph' }, 'mode']
    ];
    await withMockedGlobalFetch(
      async () => {
        fetchCalls++;
        return new Response(null, { status: 204 });
      },
      async () => {
        for (const [wf, inputs, field] of invalidCases) {
          const check = validateWorkflowChoiceInputs(wf, inputs);
          assert.equal(check.ok, false);
          assert.equal(check.status, 400);
          assert.equal(check.code, 'BAD_REQUEST');
          assert.equal(check.error, 'BAD_REQUEST');
          assert.match(check.message, new RegExp(`Invalid ${field}`));

          const dispatched = await dispatchGitHubWorkflow(
            { GITHUB_TOKEN: '', GITHUB_PAT: '' },
            { workflowFile: wf, inputs }
          );
          assert.equal(dispatched.ok, false);
          assert.equal(dispatched.status, 400);
          assert.equal(dispatched.code, 'BAD_REQUEST');
          assert.equal(dispatched.missingToken, false);
          assert.equal(dispatched.hasToken, false);
          assert.match(dispatched.error, new RegExp(`Invalid ${field}`));
        }
      }
    );
    assert.equal(fetchCalls, 0, 'Invalid workflow choices must never invoke fetch');
  });

  it('supports GITHUB_PAT parity on /api/watchlist and seals /api/folders/:id/creators/bulk-pulse-track under Zero-VPS-Egress', async () => {
    const fetchLog = [];
    const dbWrites = [];
    const sql = createMockSql((q, vals) => {
      if (q.includes('FROM workspaces w')) {
        return [{ id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }];
      }
      if (q.includes('FROM keyword_folders')) {
        return [{ id: 12, name: 'Campaign 12', workspace_id: 1, serp_top_n: 20, metadata: { status: 'active' } }];
      }
      if (q.includes('INSERT INTO workspace_watchlist')) {
        return [{
          id: 91,
          workspace_id: 1,
          entity_type: vals[1],
          entity_key: vals[2],
          sweep_mode: vals[3],
          is_paused: Boolean(vals[4]),
          notes: ''
        }];
      }
      if (q.includes('INSERT INTO competitor_profiles')) {
        dbWrites.push({ table: 'competitor_profiles', vals });
        return [{ id: 404, username: 'pat_creator' }];
      }
      if (q.includes('INSERT INTO folder_competitor_items')) {
        dbWrites.push({ table: 'folder_competitor_items', vals });
        return [{ competitor_id: 404 }];
      }
      return [];
    });

    await withMockedGlobalFetch(
      async (url, init) => {
        fetchLog.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
        return new Response(null, { status: 204 });
      },
      async () => {
        // 1. Missing token -> bulk-pulse-track with sync_now: true fails closed 503 with 0 DB writes & 0 HTTP calls
        const noTokApp = makeTestApp({ sql, env: { GITHUB_TOKEN: '', GITHUB_PAT: '' } });
        try {
          const r503 = await noTokApp.inject({
            method: 'POST',
            url: '/api/folders/12/creators/bulk-pulse-track',
            headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
            payload: { usernames: ['pat_creator'], sync_now: true }
          });
          assert.equal(r503.statusCode, 503);
          assert.equal(r503.json().error, 'GITHUB_TOKEN_MISSING');
          assert.equal(dbWrites.length, 0, '503 GITHUB_TOKEN_MISSING must perform 0 DB writes');
          assert.equal(fetchLog.length, 0, '503 GITHUB_TOKEN_MISSING must perform 0 HTTP calls');
        } finally {
          await noTokApp.close();
        }

        // 2. GITHUB_PAT only -> both watchlist full_sweep and folder bulk-pulse-track dispatch crawler-pipeline.yml with 0 Pinterest HTTP calls
        const patApp = makeTestApp({
          sql,
          env: { GITHUB_TOKEN: '', GITHUB_PAT: 'ghp_pat_only_987654', GITHUB_REPOSITORY: 'org/repo' }
        });
        try {
          const wlRes = await patApp.inject({
            method: 'POST',
            url: '/api/watchlist',
            headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
            payload: { entity_type: 'creator', entity_key: '@pat_creator', sweep_mode: 'full_sweep' }
          });
          assert.equal(wlRes.statusCode, 201);
          assert.equal(wlRes.json().fleet_dispatched, true);

          const bulkRes = await patApp.inject({
            method: 'POST',
            url: '/api/folders/12/creators/bulk-pulse-track',
            headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
            payload: { usernames: ['pat_creator'], sync_now: true }
          });
          assert.equal(bulkRes.statusCode, 200);
          const bulkBody = bulkRes.json();
          assert.equal(bulkBody.fleet_dispatched, true);
          assert.equal(bulkBody.execution_mode, 'fleet');
          assert.equal(fetchLog.length, 2);
          assert.ok(fetchLog.every((c) => c.url.includes('api.github.com') && c.url.includes('crawler-pipeline.yml')));
          assert.deepEqual(fetchLog[1].body.inputs, {
            crawl_mode: 'refresh',
            folder_id: '12',
            workspace_id: '1'
          });
        } finally {
          await patApp.close();
        }
      }
    );
  });

  it('sanitizes URLs and decodes HTML entities at pulse-queries-creators.mjs return boundaries', async () => {
    const viralSql = createMockSql(() => [{
      pin_id: '1000000001',
      title: 'Damn Delicious&#174; &amp; Fresh',
      description: 'Best &quot;Pasta&quot;',
      alt_text: 'Alt &apos;Text&apos;',
      board_name: 'Quick &amp; Easy',
      destination_url: '&#106;avascript:alert(1)',
      image_url: 'https://i.pinimg.com/736x/ab.jpg'
    }]);
    const viralRows = await queryViralCreatorPins(viralSql, null, 1, '24h');
    assert.equal(viralRows[0].title, 'Damn Delicious® & Fresh');
    assert.equal(viralRows[0].description, 'Best "Pasta"');
    assert.equal(viralRows[0].alt_text, "Alt 'Text'");
    assert.equal(viralRows[0].board_name, 'Quick & Easy');
    assert.equal(viralRows[0].destination_url, '');
    assert.equal(viralRows[0].image_url, 'https://i.pinimg.com/736x/ab.jpg');

    const breakoutSql = createMockSql(() => [{
      id: 7,
      username: 'chef',
      display_name: 'Chef &amp; Co&#174;',
      bio: 'Recipes &amp; Tips',
      website_url: '&#x6a;avascript:alert(2)',
      avatar_url: 'https://i.pinimg.com/avatars/chef.jpg',
      driver_pins: [{
        pin_id: '1000000002',
        title: 'Soup &amp; Bread',
        board_name: 'Fall &amp; Winter',
        destination_url: 'https://chef.example.com/soup?a=1&amp;b=2',
        image_url: 'javascript:evil()'
      }]
    }]);
    const breakoutRows = await queryBreakoutCreators(breakoutSql, null, 1);
    assert.equal(breakoutRows[0].display_name, 'Chef & Co®');
    assert.equal(breakoutRows[0].bio, 'Recipes & Tips');
    assert.equal(breakoutRows[0].website_url, '');
    assert.equal(breakoutRows[0].driver_pins[0].title, 'Soup & Bread');
    assert.equal(breakoutRows[0].driver_pins[0].board_name, 'Fall & Winter');
    assert.equal(breakoutRows[0].driver_pins[0].destination_url, 'https://chef.example.com/soup?a=1&b=2');
    assert.equal(breakoutRows[0].driver_pins[0].image_url, '');

    const winnersSql = createMockSql((q) => {
      if (q.includes('FROM universal_master_pins')) {
        return [{
          pin_id: '1000000003',
          title: 'Cake &amp; Pie',
          description: 'Sweet &amp; Simple',
          board_name: 'Desserts &amp; More',
          link: '&#106;avascript:alert(3)',
          image_url: 'https://i.pinimg.com/736x/cd.jpg'
        }];
      }
      return [];
    });
    const { paWinners } = await queryWinnersAndDomains(winnersSql, 1, null);
    assert.equal(paWinners[0].title, 'Cake & Pie');
    assert.equal(paWinners[0].description, 'Sweet & Simple');
    assert.equal(paWinners[0].board_name, 'Desserts & More');
    assert.equal(paWinners[0].link, '');
    assert.equal(paWinners[0].image_url, 'https://i.pinimg.com/736x/cd.jpg');
  });
});

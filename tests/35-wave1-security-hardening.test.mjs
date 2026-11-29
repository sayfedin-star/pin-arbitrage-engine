import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import {
  ENCRYPTED_SECRET_PREFIX,
  buildWorkspaceCookieAad,
  isEncryptedSecret,
  encryptSecret,
  decryptSecret,
  decryptSecretWithMeta,
  _resetSecretCryptoWarningsForTest
} from '../src/lib/secret-crypto.mjs';
import { encryptWorkspaceCookies } from '../scripts/encrypt-workspace-cookies.mjs';
import {
  saveWorkspaceCookie,
  resolveWorkspaceRawCookie,
  resolveActivePinterestCookie
} from '../src/modules/workspaces/service.mjs';
import { getNewbornCookieStatus } from '../src/modules/newborn/settings.mjs';
import { normalizePinterestCookie } from '../src/utils.mjs';
import wakeShieldWorker, {
  ShieldRateLimiter,
  issueShieldCookieToken,
  renderWakingHtml,
  _resetWakeShieldState
} from '../workers/wake-shield/src/index.mjs';
import { createFastifyApp } from '../src/server.mjs';
import {
  verifyApiAuthentication,
  redactSecrets,
  tripPinterestCircuitBreaker,
  resetPinterestCircuitBreaker
} from '../src/http/security-and-response.mjs';
import { appendVaryHeader } from '../src/http/compression.mjs';
import { normalizeTrendCountry } from '../src/modules/keywords/trends-service.mjs';
import { deepMergePlain } from '../src/routes/newborn.mjs';
import { deepClonePlain } from '../src/modules/newborn/fleet-work-units.mjs';
import {
  verifySameOriginBrowserOrApiRequest,
  enforceBatchGlobalSavesRateLimit,
  _resetBatchGlobalSavesRateLimit
} from '../src/routes/urls-global-saves.mjs';
import {
  sanitizeHexColor,
  sanitizeDestinationUrl,
  sanitizeHttpUrl
} from '../src/core/pinterest/pin-metrics.mjs';
import { formatPin } from '../src/core/pinterest/pin-formatter.mjs';
import { getNewbornClientAppScript } from '../src/ui/newborn/newborn-client-app.mjs';
import { getKeywordsClientAppScript } from '../src/ui/keywords/keywords-client-app.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';

const KEY_V1 = '11'.repeat(32);
const KEY_V2 = '22'.repeat(32);

function makeNoopSql() {
  const sql = async () => [];
  sql.end = async () => {};
  return sql;
}

function stripScriptWrapper(htmlScript) {
  return String(htmlScript || '')
    .replace(/^\s*<script[^>]*>/i, '')
    .replace(/<\/script>\s*$/i, '');
}

test('Wave 1.5: AES-256-GCM cookie vault enforces AAD binding, key rotation, legacy dual-read, CRLF rejection, fail-closed prod, and idempotent backfill', async () => {
  _resetSecretCryptoWarningsForTest();
  const sampleCookie = '_pinterest_sess=TWc9PSZwave1_vault_secret_token_987654321; _auth=1';

  // 1. Encrypt & decrypt round-trip with workspace AAD
  const aadWs1 = buildWorkspaceCookieAad(1);
  const aadWs2 = buildWorkspaceCookieAad(2);
  const encrypted = encryptSecret(sampleCookie, {
    aad: aadWs1,
    env: { NODE_ENV: 'production', COOKIE_ENCRYPTION_KEY: KEY_V1 }
  });
  assert.equal(isEncryptedSecret(encrypted), true);
  assert.equal(encrypted.startsWith(ENCRYPTED_SECRET_PREFIX), true);
  assert.equal(encrypted.includes('wave1_vault_secret_token'), false);
  assert.equal(
    decryptSecret(encrypted, { aad: aadWs1, env: { COOKIE_ENCRYPTION_KEY: KEY_V1 } }),
    sampleCookie
  );

  // 2. Cross-workspace AAD tamper MUST throw
  assert.throws(
    () => decryptSecret(encrypted, { aad: aadWs2, env: { COOKIE_ENCRYPTION_KEY: KEY_V1 } }),
    (err) => err?.code === 'SECRET_DECRYPT_FAILED'
  );

  // 3. Key rotation via COOKIE_ENCRYPTION_KEY_PREV decrypts cleanly
  const rotated = decryptSecretWithMeta(encrypted, {
    aad: aadWs1,
    env: { COOKIE_ENCRYPTION_KEY: KEY_V2, COOKIE_ENCRYPTION_KEY_PREV: KEY_V1 }
  });
  assert.equal(rotated.plaintext, sampleCookie);
  assert.equal(rotated.usedPrevKey, true);
  assert.equal(rotated.encrypted, true);

  // 4. Legacy plaintext dual-read succeeds while warning once
  const legacyRead = decryptSecretWithMeta(sampleCookie, {
    aad: aadWs1,
    env: { COOKIE_ENCRYPTION_KEY: KEY_V1 }
  });
  assert.equal(legacyRead.plaintext, sampleCookie);
  assert.equal(legacyRead.legacyPlaintext, true);
  assert.equal(legacyRead.encrypted, false);

  // 5. CRLF / header-injection rejection in crypto & normalizePinterestCookie
  assert.equal(normalizePinterestCookie('_pinterest_sess=abc1234567890\r\nX-Injected: 1'), '');
  assert.throws(
    () => encryptSecret('_pinterest_sess=abc\r\nX-Bad: 1', {
      aad: aadWs1,
      env: { NODE_ENV: 'production', COOKIE_ENCRYPTION_KEY: KEY_V1 }
    }),
    (err) => err?.code === 'INVALID_SECRET_CHARS' && err?.status === 400
  );

  // 6. Fail-closed when COOKIE_ENCRYPTION_KEY missing in production OR unset NODE_ENV
  assert.throws(
    () => encryptSecret(sampleCookie, { aad: aadWs1, env: { NODE_ENV: 'production', ENVIRONMENT: 'production' } }),
    (err) => err?.code === 'COOKIE_ENCRYPTION_KEY_MISSING' && err?.status === 503
  );
  assert.throws(
    () => encryptSecret(sampleCookie, { aad: aadWs1, env: { NODE_ENV: '', ENVIRONMENT: '' } }),
    (err) => err?.code === 'COOKIE_ENCRYPTION_KEY_MISSING' && err?.status === 503
  );

  // 7. Workspace service stores ciphertext & decrypts transparently; backfill encrypts legacy rows idempotently
  const rows = new Map([
    [1, { workspace_id: 1, pinterest_cookie_enc: sampleCookie }],
    [2, { workspace_id: 2, pinterest_cookie_enc: null }]
  ]);
  const mockSql = async (strings, ...values) => {
    const q = strings.join(' ');
    if (/SELECT workspace_id, pinterest_cookie_enc\s+FROM workspace_settings/i.test(q)) {
      return Array.from(rows.values()).filter((r) => r.pinterest_cookie_enc && r.pinterest_cookie_enc.trim() !== '');
    }
    if (/UPDATE workspace_settings\s+SET pinterest_cookie_enc =/i.test(q)) {
      const [encVal, wid] = values;
      rows.set(Number(wid), { workspace_id: Number(wid), pinterest_cookie_enc: encVal });
      return [];
    }
    if (/INSERT INTO workspace_settings/i.test(q) && /pinterest_cookie_enc/i.test(q)) {
      const [wid, stored] = values;
      rows.set(Number(wid), { workspace_id: Number(wid), pinterest_cookie_enc: stored });
      return [];
    }
    if (/SELECT pinterest_cookie_enc(?:\s*,\s*updated_at)?\s+FROM workspace_settings/i.test(q)) {
      const wid = Number(values[0]);
      const row = rows.get(wid);
      return row ? [{ pinterest_cookie_enc: row.pinterest_cookie_enc, updated_at: '2026-11-29T00:00:00Z' }] : [];
    }
    return [];
  };
  mockSql.begin = async (fn) => fn(mockSql);

  await saveWorkspaceCookie(mockSql, 2, '_pinterest_sess=TWc9PSZws2_secret_value_123456; _auth=1', {
    env: { NODE_ENV: 'production', COOKIE_ENCRYPTION_KEY: KEY_V1 }
  });
  assert.equal(isEncryptedSecret(rows.get(2).pinterest_cookie_enc), true);
  assert.equal(
    (await resolveWorkspaceRawCookie(mockSql, 2, { env: { COOKIE_ENCRYPTION_KEY: KEY_V1 } })).rawCookie,
    '_pinterest_sess=TWc9PSZws2_secret_value_123456; _auth=1'
  );

  // Backfill encrypts legacy plaintext WS1 row, skips already-encrypted WS2 row
  const firstRun = await encryptWorkspaceCookies(mockSql, {
    env: { NODE_ENV: 'production', COOKIE_ENCRYPTION_KEY: KEY_V1 }
  });
  assert.equal(firstRun.encrypted, 1);
  assert.equal(firstRun.alreadyEncrypted, 1);
  assert.equal(isEncryptedSecret(rows.get(1).pinterest_cookie_enc), true);
  assert.equal(
    (await resolveWorkspaceRawCookie(mockSql, 1, { env: { COOKIE_ENCRYPTION_KEY: KEY_V1 } })).rawCookie,
    sampleCookie
  );

  // Idempotent second run encrypts 0 rows
  const secondRun = await encryptWorkspaceCookies(mockSql, {
    env: { NODE_ENV: 'production', COOKIE_ENCRYPTION_KEY: KEY_V1 }
  });
  assert.equal(secondRun.encrypted, 0);
  assert.equal(secondRun.alreadyEncrypted, 2);
});

test('Wave 1.1: Wake-Shield isolates SHIELD_PIN from header auth, overwrites x-api-key, enforces DO/KV rate limits, parses cooldownUntil, cancels bodies, and emits security headers', async () => {
  _resetWakeShieldState();
  const env = {
    SHIELD_PIN: 'pin-only-1234',
    API_SECRET_KEY: 'real-origin-api-secret-xyz',
    INSTABOX_API_KEY: 'ibk_test_key_1234567890',
    INSTABOX_MACHINE_ID: 'm_test_machine'
  };

  // 1. SHIELD_PIN MUST be rejected in x-api-key and Authorization: Bearer headers
  const pinHeaderRes = await wakeShieldWorker.fetch(
    new Request('https://app.hymum.com/api/overview', {
      headers: { 'x-api-key': env.SHIELD_PIN }
    }),
    env,
    {}
  );
  assert.equal(pinHeaderRes.status, 401);
  assert.equal(pinHeaderRes.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(pinHeaderRes.headers.get('X-Frame-Options'), 'DENY');

  const pinBearerRes = await wakeShieldWorker.fetch(
    new Request('https://app.hymum.com/api/overview', {
      headers: { Authorization: `Bearer ${env.SHIELD_PIN}` }
    }),
    env,
    {}
  );
  assert.equal(pinBearerRes.status, 401);

  // 2. Cookie-authenticated request with spoofed x-api-key header gets overwritten with API_SECRET_KEY
  const validCookie = await issueShieldCookieToken(env.SHIELD_PIN);
  const originalFetch = globalThis.fetch;
  let capturedOriginApiKey = null;
  let cancelledBodies = 0;

  try {
    globalThis.fetch = async (reqOrUrl) => {
      const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl);
      if (req.url.includes('/api/overview')) {
        capturedOriginApiKey = req.headers.get('x-api-key');
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    const proxyRes = await wakeShieldWorker.fetch(
      new Request('https://app.hymum.com/api/overview', {
        headers: {
          Cookie: `pae_shield_auth=${validCookie}`,
          'x-api-key': 'spoofed-wrong-key'
        }
      }),
      env,
      {}
    );
    assert.equal(proxyRes.status, 200);
    assert.equal(capturedOriginApiKey, env.API_SECRET_KEY, 'Worker must unconditionally overwrite x-api-key with API_SECRET_KEY');

    // 3. Past cooldownUntil timestamp in InstaBox meta MUST NOT mark machine as in cooldown
    _resetWakeShieldState();
    globalThis.fetch = async (reqOrUrl) => {
      const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl);
      if (req.url.includes('/api/health')) {
        return {
          ok: false,
          status: 502,
          bodyUsed: false,
          body: { cancel: async () => { cancelledBodies++; } }
        };
      }
      if (req.url.includes('/v1/machines/m_test_machine') && req.method === 'GET') {
        return new Response(JSON.stringify({
          state: 'running',
          runtime: { ready: true },
          cooldownUntil: '2020-01-01T00:00:00.000Z'
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    const wakeStatusRes = await wakeShieldWorker.fetch(
      new Request('https://app.hymum.com/api/shield-wake-status?meta=1', {
        headers: { 'x-api-key': env.API_SECRET_KEY }
      }),
      env,
      {}
    );
    assert.equal(wakeStatusRes.status, 200);
    const wakeStatusBody = await wakeStatusRes.json();
    assert.equal(wakeStatusBody.state, 'running', 'Past cooldownUntil must NOT trigger cooldown state');
    assert.equal(wakeStatusBody.cooldownUntil, null);
    assert.ok(cancelledBodies >= 1, 'Unread health response body must be cancelled');

    // 4. Cold wake on /api/* returns structured JSON 503 with Retry-After + security headers
    _resetWakeShieldState();
    let discardedTunnelBody = 0;
    globalThis.fetch = async (reqOrUrl) => {
      const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl);
      if (req.url.includes('api.instabox.sh')) {
        return new Response(JSON.stringify({ id: 'op_1', state: 'resuming', phase: 'booting' }), { status: 202 });
      }
      return {
        ok: false,
        status: 502,
        headers: new Headers(),
        bodyUsed: false,
        body: { cancel: async () => { discardedTunnelBody++; } }
      };
    };

    const coldApiRes = await wakeShieldWorker.fetch(
      new Request('https://app.hymum.com/api/keywords', {
        headers: { 'x-api-key': env.API_SECRET_KEY }
      }),
      env,
      {}
    );
    assert.equal(coldApiRes.status, 503);
    assert.ok(Number(coldApiRes.headers.get('Retry-After')) >= 1);
    assert.equal(coldApiRes.headers.get('X-Frame-Options'), 'DENY');
    const coldApiBody = await coldApiRes.json();
    assert.equal(coldApiBody.success, false);
    assert.equal(coldApiBody.error, 'INSTANCE_WAKING');
    assert.ok(discardedTunnelBody >= 1, 'Discarded tunnel-down response body must be cancelled');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 5. Optional KV rate-limit binding enforces cross-isolate PIN lockout
  const kvStore = new Map();
  const kvEnv = {
    ...env,
    SHIELD_RATE_LIMIT_KV: {
      get: async (k) => kvStore.get(k) ?? null,
      put: async (k, v) => { kvStore.set(k, v); },
      delete: async (k) => { kvStore.delete(k); }
    }
  };
  for (let i = 0; i < 5; i++) {
    const r = await wakeShieldWorker.fetch(
      new Request('https://app.hymum.com/api/shield-auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.77' },
        body: JSON.stringify({ pin: 'wrong-pin' })
      }),
      kvEnv,
      {}
    );
    assert.equal(r.status, 401);
  }
  const lockedRes = await wakeShieldWorker.fetch(
    new Request('https://app.hymum.com/api/shield-auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.77' },
      body: JSON.stringify({ pin: env.SHIELD_PIN })
    }),
    kvEnv,
    {}
  );
  assert.equal(lockedRes.status, 429);
  assert.ok(kvStore.size >= 1, 'KV rate-limit store must persist failure timestamps');

  // 6. Waking HTML clears both timers on timeout and extends budget during cooldown
  const wakingHtml = renderWakingHtml({ errorCode: 'machine_cooldown', retryAfterSeconds: 240 });
  assert.ok(wakingHtml.includes('maxPollSec'));
  assert.ok(wakingHtml.includes('clearInterval(secTimer)'));
});

test('Wave 1.2: Unset NODE_ENV fails closed with 503, /api/internal/ingest rejects !SQL_CLIENT with 503, redactSecrets catches ibk_*, Vary merges cleanly, OPTIONS lists PUT/PATCH', async (t) => {
  // 1. verifyApiAuthentication fails closed when NODE_ENV & ENVIRONMENT are unset/empty
  const unsetAuth = verifyApiAuthentication(
    { url: '/api/keywords', headers: new Headers() },
    { NODE_ENV: '', ENVIRONMENT: '' }
  );
  assert.equal(unsetAuth.authorized, false);
  assert.equal(unsetAuth.status, 503);
  assert.equal(unsetAuth.payload.error, 'AUTH_NOT_CONFIGURED');

  // 2. redactSecrets redacts bare ibk_* keys, base64 Bearer tokens, and cookie_encryption_key
  const redacted = redactSecrets(
    'ibk_live_abc1234567890XYZ Bearer AbCdEfGhIj+/==1234 cookie_encryption_key=deadbeef1234 x-api-key: secret999'
  );
  assert.equal(redacted.includes('ibk_live_'), false);
  assert.ok(redacted.includes('[REDACTED_INSTABOX_KEY]'));
  assert.equal(redacted.includes('AbCdEfGhIj+/==1234'), false);
  assert.equal(redacted.includes('deadbeef1234'), false);
  assert.equal(redacted.includes('secret999'), false);

  // 3. appendVaryHeader merges comma-separated tokens without clobbering existing headers
  const hdrs = new Map([['vary', 'Origin']]);
  const mockReply = {
    getHeader: (k) => hdrs.get(String(k).toLowerCase()),
    header: (k, v) => hdrs.set(String(k).toLowerCase(), v)
  };
  appendVaryHeader(mockReply, 'Origin, Cookie');
  appendVaryHeader(mockReply, 'Accept-Encoding');
  assert.equal(hdrs.get('vary'), 'Origin, Cookie, Accept-Encoding');

  // 4. Server with unset NODE_ENV fails closed on /api/internal/queue and /api/internal/ingest
  const unsetEnvApp = createFastifyApp({
    NODE_ENV: '',
    ENVIRONMENT: '',
    DATABASE_URL: ''
  });
  // Server with API_SECRET_KEY but no SQL_CLIENT returns 503 DB_UNAVAILABLE on /api/internal/ingest
  const noDbAuthApp = createFastifyApp({
    NODE_ENV: 'production',
    ENVIRONMENT: 'production',
    API_SECRET_KEY: 'internal-secret-test',
    ALLOWED_ORIGINS: 'https://app.hymum.com',
    DATABASE_URL: ''
  });
  t.after(async () => {
    await unsetEnvApp.close();
    await noDbAuthApp.close();
  });

  const qRes = await unsetEnvApp.inject({ method: 'GET', url: '/api/internal/queue' });
  assert.equal(qRes.statusCode, 503);
  assert.equal(qRes.json().error, 'AUTH_NOT_CONFIGURED');

  const ingestNoDbRes = await noDbAuthApp.inject({
    method: 'POST',
    url: '/api/internal/ingest',
    headers: { 'x-api-key': 'internal-secret-test' },
    payload: { pins: [{ id: '123456789012' }] }
  });
  assert.equal(ingestNoDbRes.statusCode, 503);
  assert.equal(ingestNoDbRes.json().error, 'DB_UNAVAILABLE');
  assert.equal(ingestNoDbRes.json().queued, false);

  // 5. OPTIONS advertises PUT & PATCH
  const optRes = await noDbAuthApp.inject({
    method: 'OPTIONS',
    url: '/keywords',
    headers: { origin: 'https://app.hymum.com' }
  });
  assert.equal(optRes.statusCode, 204);
  assert.match(String(optRes.headers['access-control-allow-methods'] || ''), /\bPUT\b/);
  assert.match(String(optRes.headers['access-control-allow-methods'] || ''), /\bPATCH\b/);
});

test('Wave 1.3: Outbound proxy GET routes enforce auth + CB, country allowlist rejects injection, prototype pollution blocked, global-saves & cookie/no-store hardened', async (t) => {
  resetPinterestCircuitBreaker();
  _resetBatchGlobalSavesRateLimit();

  const appSettingsWrites = [];
  const workspaceCookieWrites = [];
  const mockSql = async (strings, ...values) => {
    const q = strings.join(' ');
    if (/INSERT INTO app_settings/i.test(q)) {
      appSettingsWrites.push({ q, values });
      return [];
    }
    if (/INSERT INTO workspace_settings/i.test(q) && /pinterest_cookie_enc/i.test(q)) {
      workspaceCookieWrites.push({ wid: Number(values[0]), stored: values[1] });
      return [];
    }
    return [];
  };
  mockSql.end = async () => {};

  const app = createFastifyApp({
    NODE_ENV: 'production',
    ENVIRONMENT: 'production',
    API_SECRET_KEY: 'route-sec-secret',
    COOKIE_ENCRYPTION_KEY: KEY_V1,
    DATABASE_URL: '',
    SQL_CLIENT: mockSql
  });
  t.after(async () => {
    resetPinterestCircuitBreaker();
    await app.close();
  });

  // 1. All 9 newly gated outbound proxy GET routes return 401 without credentials
  const nineProxyGets = [
    '/api/boards/123456/sections',
    '/api/creators/testuser/latest-pins',
    '/api/keywords/trends?term=pasta',
    '/api/keywords/trends/popular-pins?term=pasta',
    '/api/keywords/related-interests?term=pasta',
    '/api/keywords/typeahead?q=pasta',
    '/api/discovery/typeahead?q=pasta',
    '/api/newborn/idea-intelligence?q=pasta',
    '/api/workflow/runs'
  ];
  for (const url of nineProxyGets) {
    const r = await app.inject({ method: 'GET', url });
    assert.equal(r.statusCode, 401, `Unauthenticated GET ${url} must return 401`);
  }

  // 2. When Pinterest circuit breaker is tripped, the 8 Pinterest proxy GETs return 429 while /api/workflow/runs is NOT blocked by Pinterest CB
  await tripPinterestCircuitBreaker({}, 'Test CB Open', 60);
  for (const url of nineProxyGets.slice(0, 8)) {
    const r = await app.inject({
      method: 'GET',
      url,
      headers: { 'x-api-key': 'route-sec-secret' }
    });
    assert.equal(r.statusCode, 429, `Tripped Pinterest CB must block GET ${url} with 429`);
  }
  const ghRunsRes = await app.inject({
    method: 'GET',
    url: '/api/workflow/runs',
    headers: { 'x-api-key': 'route-sec-secret' }
  });
  assert.notEqual(ghRunsRes.statusCode, 429, '/api/workflow/runs is GitHub API and must NOT be blocked by Pinterest CB');
  resetPinterestCircuitBreaker();

  // 3. Country allowlist rejects parameter injection with HTTP 400
  assert.equal(normalizeTrendCountry('us'), 'US');
  assert.equal(normalizeTrendCountry('US&days=99999'), null);
  assert.equal(normalizeTrendCountry('../etc'), null);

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

  // 4. Prototype-pollution guards in deepMergePlain & deepClonePlain
  const pollutedPayload = JSON.parse('{"__proto__":{"pollutedMerge":true},"constructor":{"prototype":{"pollutedCtor":true}},"safe":{"ok":1}}');
  const merged = deepMergePlain({}, pollutedPayload);
  assert.equal(({}).pollutedMerge, undefined);
  assert.equal(({}).pollutedCtor, undefined);
  assert.equal(merged.safe.ok, 1);

  const cloned = deepClonePlain(pollutedPayload);
  assert.equal(Object.prototype.hasOwnProperty.call(cloned, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(cloned, 'constructor'), false);
  assert.equal(cloned.safe.ok, 1);

  // 5. verifySameOriginBrowserOrApiRequest rejects forged x-api-key & accepts exact secret
  const forgedCheck = verifySameOriginBrowserOrApiRequest(
    { url: 'https://app.hymum.com/api/urls/batch-global-saves', headers: new Headers({ 'x-api-key': 'forged-key' }) },
    { API_SECRET_KEY: 'real-secret' }
  );
  assert.equal(forgedCheck.allowed, false);

  const validCheck = verifySameOriginBrowserOrApiRequest(
    { url: 'https://app.hymum.com/api/urls/batch-global-saves', headers: new Headers({ 'x-api-key': 'real-secret' }) },
    { API_SECRET_KEY: 'real-secret' }
  );
  assert.equal(validCheck.allowed, true);

  // 6. enforceBatchGlobalSavesRateLimit keys on cf-connecting-ip (sharing 1 bucket across spoofed X-Forwarded-For / request.ip)
  //    and falls back to socket.remoteAddress when cf-connecting-ip is absent
  _resetBatchGlobalSavesRateLimit();
  const now = 1_700_000_000_000;
  for (let i = 0; i < 3; i++) {
    const res = enforceBatchGlobalSavesRateLimit(
      {
        ip: `10.0.0.${i}`,
        socket: { remoteAddress: '127.0.0.1' },
        headers: new Headers({
          'cf-connecting-ip': '203.0.113.5',
          'x-forwarded-for': `198.51.100.${i}, 192.0.2.${i}`
        })
      },
      now + i,
      3,
      50
    );
    assert.equal(res.limited, false);
  }
  const spoofedXffAttempt = enforceBatchGlobalSavesRateLimit(
    {
      ip: '10.0.0.99',
      socket: { remoteAddress: '127.0.0.1' },
      headers: new Headers({
        'cf-connecting-ip': '203.0.113.5',
        'x-forwarded-for': '198.51.100.99'
      })
    },
    now + 10,
    3,
    50
  );
  assert.equal(spoofedXffAttempt.limited, true, 'Two requests with different X-Forwarded-For and same cf-connecting-ip must share one rate-limit bucket');

  // Socket remoteAddress fallback also ignores spoofed X-Forwarded-For and Fastify request.ip
  for (let i = 0; i < 3; i++) {
    enforceBatchGlobalSavesRateLimit(
      {
        ip: `198.51.100.${i}`,
        socket: { remoteAddress: '192.0.2.42' },
        headers: new Headers({ 'x-forwarded-for': `198.51.100.${i}` })
      },
      now + 20 + i,
      3,
      50
    );
  }
  const socketFallbackBlocked = enforceBatchGlobalSavesRateLimit(
    {
      ip: '198.51.100.250',
      socket: { remoteAddress: '192.0.2.42' },
      headers: new Headers({ 'x-forwarded-for': '198.51.100.250' })
    },
    now + 30,
    3,
    50
  );
  assert.equal(socketFallbackBlocked.limited, true, 'Socket remoteAddress fallback must ignore spoofed X-Forwarded-For and request.ip');

  // 7. Legacy /api/newborn/cookie is retired (404); canonical POST /api/workspaces/cookie on WS 1 writes encrypted ciphertext to workspace_settings ONLY (never app_settings)
  const retiredNbCookieRes = await app.inject({
    method: 'POST',
    url: '/api/newborn/cookie',
    headers: { 'x-api-key': 'route-sec-secret' },
    payload: { cookie: '_pinterest_sess=TWc9PSZws1_only_cookie_token_123456; _auth=1' }
  });
  assert.equal(retiredNbCookieRes.statusCode, 404);

  const wsCookieRes = await app.inject({
    method: 'POST',
    url: '/api/workspaces/cookie',
    headers: { 'x-api-key': 'route-sec-secret' },
    payload: { cookie: '_pinterest_sess=TWc9PSZws1_only_cookie_token_123456; _auth=1' }
  });
  assert.equal(wsCookieRes.statusCode, 200);
  assert.match(String(wsCookieRes.headers['cache-control'] || ''), /no-store/i);
  assert.equal(appSettingsWrites.length, 0, 'WS 1 /api/workspaces/cookie must NEVER dual-write to app_settings');
  assert.equal(workspaceCookieWrites.length, 1);
  assert.equal(isEncryptedSecret(workspaceCookieWrites[0].stored), true);

  // 8. /api/workspaces/settings & /api/watchlist emit private no-store
  const wsSettingsRes = await app.inject({ method: 'GET', url: '/api/workspaces/settings' });
  assert.equal(wsSettingsRes.statusCode, 200);
  assert.match(String(wsSettingsRes.headers['cache-control'] || ''), /no-store/i);

  const wlRes = await app.inject({ method: 'GET', url: '/api/watchlist' });
  assert.equal(wlRes.statusCode, 200);
  assert.match(String(wlRes.headers['cache-control'] || ''), /no-store/i);
});

test('Wave 1.4: Frontend XSS, CSS injection, write-side URL/hex validation, downloadHdAsset, and folderId sanitization', async (t) => {
  // 1. Write-side URL & hex validation rejects javascript:, data:, //evil.com, CSS injection
  assert.equal(sanitizeDestinationUrl('javascript:alert(1)'), '');
  assert.equal(sanitizeDestinationUrl('data:text/html,<script>alert(1)</script>'), '');
  assert.equal(sanitizeDestinationUrl('//evil.com/phish'), '');
  assert.equal(sanitizeDestinationUrl('/\\evil.com/phish'), '');
  assert.equal(sanitizeDestinationUrl('https://example.com/recipe?utm_source=pin'), 'https://example.com/recipe?utm_source=pin');

  assert.equal(sanitizeHttpUrl('javascript:alert(1)'), '');
  assert.equal(sanitizeHttpUrl('//evil.com/x'), '');
  assert.equal(sanitizeHttpUrl('/ideas/soup/123/', { pinterestBase: true }), 'https://www.pinterest.com/ideas/soup/123/');

  assert.equal(sanitizeHexColor('#abc'), '#aabbcc');
  assert.equal(sanitizeHexColor('#e11d48'), '#e11d48');
  assert.equal(sanitizeHexColor('red; background-image: url(https://evil.com)', '#888888'), '#888888');
  assert.equal(sanitizeHexColor('#11223344', '#888888'), '#888888');

  const formatted = formatPin({
    id: '123456789012',
    title: 'Malicious Pin Test',
    link: 'javascript:alert(document.cookie)',
    dominant_color: '#fff; background: url(https://evil.com/leak)',
    images: { orig: { url: 'javascript:alert(2)' } },
    board: { url: '//evil.com/board' },
    pin_join: {
      annotations_with_links: { 'Bad Tag': 'javascript:alert(3)' }
    }
  });
  assert.equal(formatted.link, '', 'formatPin must never fall back to unsanitized javascript: link');
  assert.equal(formatted.dominant_color, '#888888', 'formatPin must replace CSS-injection dominant_color');
  assert.equal(formatted.image_url, '');
  assert.equal(formatted.board_url, null);
  assert.equal(formatted.annotations[0].url, null);

  // 2. /pae-shell.js safeUrl & strict 6-digit safeColor
  const app = createFastifyApp({ NODE_ENV: 'test', DATABASE_URL: '', SQL_CLIENT: makeNoopSql() });
  t.after(async () => { await app.close(); });
  const shellRes = await app.inject({ method: 'GET', url: '/pae-shell.js' });
  const win = {
    URL,
    Headers,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    localStorage: { getItem: () => 'leaked-token-should-never-be-read' },
    fetch: async () => new Response('{}', { status: 200 })
  };
  win.window = win;
  win.globalThis = win;
  new vm.Script(shellRes.body, { filename: 'pae-shell.js' }).runInNewContext(win);

  assert.equal(win.PAE.safeUrl('javascript:alert(1)'), '#');
  assert.equal(win.PAE.safeUrl('//evil.com'), '#');
  assert.equal(win.PAE.safeUrl('/\\evil.com'), '#');
  assert.equal(win.PAE.safeUrl('https://ok.example/"onclick="x'), '#');
  assert.equal(win.PAE.safeUrl('https://ok.example/path'), 'https://ok.example/path');

  assert.equal(win.PAE.safeColor('#f0a'), '#ff00aa');
  assert.equal(win.PAE.safeColor('#123456'), '#123456');
  assert.equal(win.PAE.safeColor('red', '#6366f1'), '#6366f1');
  assert.equal(win.PAE.safeColor('rgb(1,2,3)', '#6366f1'), '#6366f1');
  assert.equal(win.PAE.safeColor('#12345678', '#6366f1'), '#6366f1');

  // 3. Newborn client app: getAuthHeaders never reads localStorage, formatBoardUrl blocks //evil.com & javascript:
  const nbSandbox = {
    URL,
    window: {
      localStorage: { getItem: () => 'secret-admin-key-from-storage' },
      PAEFormatters: win.PAEFormatters
    }
  };
  nbSandbox.globalThis = nbSandbox;
  new vm.Script(stripScriptWrapper(getNewbornClientAppScript()), { filename: 'newborn-client-app.js' }).runInNewContext(nbSandbox);
  const nbApp = nbSandbox.newbornStudioApp();
  const authHeaders = nbApp.getAuthHeaders();
  assert.equal(authHeaders['x-api-key'], undefined, 'newborn getAuthHeaders must never read localStorage API keys');
  assert.equal(nbApp.formatBoardUrl('javascript:alert(1)'), '');
  assert.equal(nbApp.formatBoardUrl('//evil.com/board'), '');
  assert.equal(nbApp.formatBoardUrl('/user/board/'), 'https://www.pinterest.com/user/board/');
  assert.equal(nbApp.safeColor('red;url(x)', '#6366f1'), '#6366f1');

  // 4. Keywords downloadHdAsset blocks javascript: URLs and sets rel="noopener noreferrer" on valid HTTPS downloads
  const createdAnchors = [];
  const kwSandbox = {
    URL,
    localStorage: { getItem: () => null },
    document: {
      createElement: () => {
        const el = { href: '', rel: '', target: '', download: '', click: () => {} };
        createdAnchors.push(el);
        return el;
      },
      body: { appendChild: () => {}, removeChild: () => {} }
    },
    window: {
      PAE: win.PAE,
      PAEFormatters: win.PAEFormatters
    }
  };
  kwSandbox.globalThis = kwSandbox;
  new vm.Script(stripScriptWrapper(getKeywordsClientAppScript()), { filename: 'keywords-client-app.js' }).runInNewContext(kwSandbox);
  const kwApp = kwSandbox.keywordStudio();

  await kwApp.downloadHdAsset('javascript:alert(1)', '12345');
  assert.equal(createdAnchors.length, 0, 'downloadHdAsset must refuse javascript: URLs');

  await kwApp.downloadHdAsset('https://i.pinimg.com/736x/aa/bb/cc.jpg', '12345');
  assert.equal(createdAnchors.length, 1);
  assert.equal(createdAnchors[0].href, 'https://i.pinimg.com/originals/aa/bb/cc.jpg');
  assert.equal(createdAnchors[0].rel, 'noopener noreferrer');

  // 5. getKeywordsPageHtml sanitizes folderId against script/attribute injection
  const kwHtml = getKeywordsPageHtml('', '', '42"><script>alert(1)</script>');
  assert.equal(kwHtml.includes('<script>alert(1)</script>'), false);
  assert.equal(kwHtml.includes('42"><script>'), false);

  // 6. URL apostrophes are percent-encoded as %27 instead of rejected while ", <, > remain blocked
  assert.equal(
    sanitizeDestinationUrl("https://example.com/chef's-pasta?tag=grandma's"),
    'https://example.com/chef%27s-pasta?tag=grandma%27s'
  );
  assert.equal(
    sanitizeHttpUrl("https://www.pinterest.com/ideas/chef's-pasta/123/"),
    'https://www.pinterest.com/ideas/chef%27s-pasta/123/'
  );
  assert.equal(
    win.PAE.safeUrl("https://example.com/chef's-pasta"),
    'https://example.com/chef%27s-pasta'
  );
  assert.equal(
    nbApp.formatBoardUrl("/chef's-kitchen/dinner's-ready/"),
    'https://www.pinterest.com/chef%27s-kitchen/dinner%27s-ready/'
  );
  assert.equal(sanitizeDestinationUrl('https://example.com/bad"quote'), '');
  assert.equal(win.PAE.safeUrl('https://example.com/bad<tag>'), '#');
});

test('Wave 1 Fix Pass: ShieldRateLimiter DO, SHIELD_PIN===API_SECRET_KEY guard, duplicate cookie detection, decrypt fail-closed, and strict production env precedence', async (t) => {
  // 1. ShieldRateLimiter Durable Object unit test (/check, /record, sliding window, /reset)
  const makeMemoryStorage = () => {
    const map = new Map();
    return {
      get: async (k) => map.get(k),
      put: async (k, v) => { map.set(k, v); },
      delete: async (k) => { map.delete(k); }
    };
  };
  const doInstance = new ShieldRateLimiter({ storage: makeMemoryStorage() }, {});
  const t0 = 1_750_000_000_000;

  let res = await doInstance.fetch(new Request('https://rate-limit.internal/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ipKey: '198.51.100.10', nowMs: t0, windowMs: 60_000, maxFailures: 3 })
  }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { limited: false, retryAfterSec: 0, count: 0 });

  for (let i = 0; i < 3; i++) {
    res = await doInstance.fetch(new Request('https://rate-limit.internal/record', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ipKey: '198.51.100.10', nowMs: t0 + (i * 1000), windowMs: 60_000, maxFailures: 3 })
    }));
    assert.equal(res.status, 200);
  }
  const locked = await (await doInstance.fetch(new Request('https://rate-limit.internal/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ipKey: '198.51.100.10', nowMs: t0 + 5000, windowMs: 60_000, maxFailures: 3 })
  }))).json();
  assert.equal(locked.limited, true);
  assert.equal(locked.count, 3);
  assert.ok(locked.retryAfterSec >= 55);

  // Sliding window expiration unlocks automatically
  const afterWindow = await (await doInstance.fetch(new Request('https://rate-limit.internal/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ipKey: '198.51.100.10', nowMs: t0 + 65_000, windowMs: 60_000, maxFailures: 3 })
  }))).json();
  assert.equal(afterWindow.limited, false);
  assert.equal(afterWindow.count, 0);

  // End-to-end Worker integration with SHIELD_RATE_LIMIT_DO binding + /reset on valid login
  _resetWakeShieldState();
  const doInstances = new Map();
  const doEnv = {
    SHIELD_PIN: 'distinct-pin-4455',
    API_SECRET_KEY: 'distinct-origin-secret-9988',
    SHIELD_RATE_LIMIT_DO: {
      idFromName: (name) => name,
      get: (id) => {
        if (!doInstances.has(id)) {
          doInstances.set(id, new ShieldRateLimiter({ storage: makeMemoryStorage() }, {}));
        }
        return doInstances.get(id);
      }
    }
  };
  for (let i = 0; i < 5; i++) {
    const failRes = await wakeShieldWorker.fetch(
      new Request('https://app.hymum.com/api/shield-auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.55' },
        body: JSON.stringify({ pin: 'bad-pin' })
      }),
      doEnv,
      {}
    );
    assert.equal(failRes.status, 401);
  }
  const doBlockedRes = await wakeShieldWorker.fetch(
    new Request('https://app.hymum.com/api/shield-auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.55' },
      body: JSON.stringify({ pin: doEnv.SHIELD_PIN })
    }),
    doEnv,
    {}
  );
  assert.equal(doBlockedRes.status, 429);

  // Reset DO state and verify successful login clears failures
  await doInstances.get('198.51.100.55').fetch(new Request('https://rate-limit.internal/reset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ipKey: '198.51.100.55' })
  }));
  const doSuccessRes = await wakeShieldWorker.fetch(
    new Request('https://app.hymum.com/api/shield-auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.55' },
      body: JSON.stringify({ pin: doEnv.SHIELD_PIN })
    }),
    doEnv,
    {}
  );
  assert.equal(doSuccessRes.status, 200);

  // 2. Reject SHIELD_PIN === API_SECRET_KEY fail-closed with 503 AUTH_MISCONFIGURED
  const sameSecretRes = await wakeShieldWorker.fetch(
    new Request('https://app.hymum.com/api/overview', {
      headers: { 'x-api-key': 'identical-secret-value' }
    }),
    { SHIELD_PIN: 'identical-secret-value', API_SECRET_KEY: 'identical-secret-value' },
    {}
  );
  assert.equal(sameSecretRes.status, 503);
  assert.equal((await sameSecretRes.json()).error, 'AUTH_MISCONFIGURED');

  // Browser HEAD /logout returns 200 with empty body and no Set-Cookie
  const headLogoutRes = await wakeShieldWorker.fetch(
    new Request('https://app.hymum.com/logout', { method: 'HEAD' }),
    doEnv,
    {}
  );
  assert.equal(headLogoutRes.status, 200);
  assert.equal(headLogoutRes.headers.get('Set-Cookie'), null);
  assert.equal(await headLogoutRes.text(), '');

  // 3. Duplicate cookie detection in encryptWorkspaceCookies returns workspace IDs only (no hashes/values)
  const sharedCookie = '_pinterest_sess=TWc9PSZduplicated_cookie_token_across_ws; _auth=1';
  const uniqueCookie = '_pinterest_sess=TWc9PSZunique_cookie_token_ws3_only; _auth=1';
  const dupRows = new Map([
    [1, { workspace_id: 1, pinterest_cookie_enc: sharedCookie }],
    [2, { workspace_id: 2, pinterest_cookie_enc: encryptSecret(sharedCookie, { aad: buildWorkspaceCookieAad(2), env: { COOKIE_ENCRYPTION_KEY: KEY_V1 } }) }],
    [3, { workspace_id: 3, pinterest_cookie_enc: uniqueCookie }]
  ]);
  const dupSql = async (strings, ...values) => {
    const q = strings.join(' ');
    if (/SELECT workspace_id, pinterest_cookie_enc\s+FROM workspace_settings/i.test(q)) {
      return Array.from(dupRows.values());
    }
    if (/UPDATE workspace_settings\s+SET pinterest_cookie_enc =/i.test(q)) {
      dupRows.set(Number(values[1]), { workspace_id: Number(values[1]), pinterest_cookie_enc: values[0] });
      return [];
    }
    return [];
  };
  dupSql.begin = async (fn) => fn(dupSql);
  const dupSummary = await encryptWorkspaceCookies(dupSql, { env: { COOKIE_ENCRYPTION_KEY: KEY_V1 } });
  assert.deepEqual(dupSummary.duplicateWorkspaceGroups, [[1, 2]]);
  assert.equal(JSON.stringify(dupSummary).includes('duplicated_cookie_token'), false);

  // 4. Decrypt failure fail-closed: resolveWorkspaceRawCookie returns decryptFailed=true,
  //    resolveActivePinterestCookie skips runtime/env fallbacks, and status endpoints report misconfigured
  const badCipher = encryptSecret(sharedCookie, { aad: buildWorkspaceCookieAad(1), env: { COOKIE_ENCRYPTION_KEY: KEY_V1 } });
  const badDecryptSql = async (strings) => {
    const q = strings.join(' ');
    if (/SELECT \(pinterest_cookie_enc IS NOT NULL/i.test(q)) {
      return [{ has_cookie: true, updated_at: '2026-11-29T00:00:00Z' }];
    }
    if (/SELECT pinterest_cookie_enc\s+FROM workspace_settings/i.test(q)) {
      return [{ pinterest_cookie_enc: badCipher }];
    }
    return [];
  };
  badDecryptSql.end = async () => {};

  const wrongKeyEnv = {
    NODE_ENV: 'production',
    ENVIRONMENT: 'production',
    COOKIE_ENCRYPTION_KEY: KEY_V2,
    PINTEREST_COOKIE: '_pinterest_sess=TWc9PSZfallback_env_cookie_must_not_be_used; _auth=1'
  };

  const wsRawFail = await resolveWorkspaceRawCookie(badDecryptSql, 1, { env: wrongKeyEnv });
  assert.equal(wsRawFail.decryptFailed, true);
  assert.equal(wsRawFail.rawCookie, '');

  const activeFail = await resolveActivePinterestCookie(badDecryptSql, {
    workspaceId: 1,
    env: wrongKeyEnv,
    runtimeCookie: '_pinterest_sess=TWc9PSZruntime_cookie_must_not_be_used; _auth=1'
  });
  assert.equal(activeFail.decryptFailed, true);
  assert.equal(activeFail.hasCookie, false);
  assert.equal(activeFail.rawCookie, '', 'Decrypt failure must NEVER fall back to runtimeCookie or env.PINTEREST_COOKIE');

  const nbStatusFail = await getNewbornCookieStatus(badDecryptSql, wrongKeyEnv, { workspaceId: 1 });
  assert.equal(nbStatusFail.has_cookie, false);
  assert.equal(nbStatusFail.is_configured, false);
  assert.equal(nbStatusFail.misconfigured, true);
  assert.equal(nbStatusFail.status, 'misconfigured');

  const misconfiguredApp = createFastifyApp({
    ...wrongKeyEnv,
    API_SECRET_KEY: 'misconfig-test-key',
    DATABASE_URL: '',
    SQL_CLIENT: badDecryptSql
  });
  t.after(async () => { await misconfiguredApp.close(); });

  const wsCookieGetFail = await misconfiguredApp.inject({
    method: 'GET',
    url: '/api/workspaces/cookie'
  });
  assert.equal(wsCookieGetFail.statusCode, 200);
  const wsCookieBody = wsCookieGetFail.json();
  assert.equal(wsCookieBody.has_cookie, false, 'GET /api/workspaces/cookie must NOT report configured on decrypt failure');
  assert.equal(wsCookieBody.is_configured, false);
  assert.equal(wsCookieBody.misconfigured, true);
  assert.equal(wsCookieBody.status, 'misconfigured');

  // 5. Strict production precedence: ENVIRONMENT=development can NEVER override NODE_ENV=production (or vice versa)
  const mixedProd1 = verifyApiAuthentication(
    { url: '/api/keywords', headers: new Headers() },
    { ENVIRONMENT: 'development', NODE_ENV: 'production' }
  );
  assert.equal(mixedProd1.authorized, false);
  assert.equal(mixedProd1.status, 503);
  assert.equal(mixedProd1.payload.error, 'AUTH_NOT_CONFIGURED');

  const mixedProd2 = verifyApiAuthentication(
    { url: '/api/keywords', headers: new Headers() },
    { ENVIRONMENT: 'production', NODE_ENV: 'development' }
  );
  assert.equal(mixedProd2.authorized, false);
  assert.equal(mixedProd2.status, 503);

  const mixedProdApp = createFastifyApp({
    ENVIRONMENT: 'development',
    NODE_ENV: 'production',
    DATABASE_URL: ''
  });
  t.after(async () => { await mixedProdApp.close(); });
  const mixedProdQueueRes = await mixedProdApp.inject({ method: 'GET', url: '/api/internal/queue' });
  assert.equal(mixedProdQueueRes.statusCode, 503);
  assert.equal(mixedProdQueueRes.json().error, 'AUTH_NOT_CONFIGURED');
});

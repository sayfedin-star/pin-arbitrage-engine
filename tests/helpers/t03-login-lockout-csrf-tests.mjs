/**
 * tests/helpers/t03-login-lockout-csrf-tests.mjs
 *
 * Suite 03: PIN_NOT_CONFIGURED (503), HttpOnly SameSite=Strict session cookie, 5-failure lockout, and CSRF tests.
 */

import assert from 'node:assert/strict';
import {
  CSRF_HEADER_NAME,
  CSRF_META_NAME
} from '../../src/http/auth-gate.mjs';
import { _resetLoginRateLimiterForTest } from '../../src/http/client-ip.mjs';
import {
  TEST_SHIELD_PIN,
  createMockSql,
  loginTestSession
} from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

export async function runLoginLockoutAndCsrfTests() {
  // 1. 503 PIN_NOT_CONFIGURED when SHIELD_PIN is unset
  const noPinApp = await createPooledTestApp({ env: { SHIELD_PIN: '' } });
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

  const app = await createPooledTestApp({ sql });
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
}

/**
 * tests/helpers/t03-cookie-live-probe-tests.mjs
 *
 * Suite 03: POST /api/workspaces/cookies/test live probe state transitions.
 */

import assert from 'node:assert/strict';
import {
  TEST_PREV_ENCRYPTION_KEY_HEX,
  TEST_API_KEY,
  createMockSql,
  withMockedGlobalFetch
} from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

export async function runWorkspaceCookieLiveProbeTests() {
  const rawSecretToken = 'topSecretLiveProbeToken_987654321';
  let poolRows = [];

  const sql = createMockSql((q, vals) => {
    if (q.includes('FROM workspaces w')) {
      return [
        { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 0 },
        { id: 2, name: 'Probe Workspace', slug: 'probe-ws', icon: 'flame', is_default: false, campaign_count: 0 }
      ];
    }
    if (/INSERT INTO workspace_cookie_pool/i.test(q)) {
      const row = {
        id: 1,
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
        created_at: '2026-12-01T10:00:00.000Z',
        updated_at: '2026-12-01T10:00:00.000Z'
      };
      poolRows = [row];
      return [row];
    }
    if (/UPDATE workspace_cookie_pool/i.test(q) && /cookie_health/i.test(q)) {
      const target = poolRows[0];
      if (!target) return [];
      const healthStates = ['untested', 'valid', 'expired', 'decrypt_failed'];
      const nextHealth = vals.find((v) => healthStates.includes(String(v)))
        || healthStates.find((s) => q.includes(`'${s}'`));
      if (nextHealth) target.cookie_health = String(nextHealth);
      target.cookie_checked_at = '2026-12-01T10:05:00.000Z';
      if (nextHealth === 'valid') target.cookie_last_error = null;
      else if (vals.some((v) => String(v || '').includes('SESSION_EXPIRED'))) target.cookie_last_error = 'SESSION_EXPIRED';
      else if (vals.some((v) => String(v || '').includes('SECRET_DECRYPT_FAILED'))) target.cookie_last_error = 'SECRET_DECRYPT_FAILED';
      return [target];
    }
    if (/FROM workspace_cookie_pool/i.test(q)) {
      return poolRows;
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
      const missingApp = await createPooledTestApp({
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
          url: '/api/workspaces/cookies/test',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
        });
        assert.equal(missRes.statusCode, 200);
        assert.match(String(missRes.headers['cache-control'] || ''), /no-store/i);
        const missBody = missRes.json();
        assert.equal(missBody.success, true);
        assert.equal(missBody.cookie_health, 'missing');
        assert.equal(missBody.has_cookie, false);
        assert.equal(missBody.cookie_checked_at, null);
        assert.equal(probeCalls, 0, 'Missing cookie must not invoke live probe');

        // Save encrypted cookie -> untested
        const saveRes = await missingApp.inject({
          method: 'POST',
          url: '/api/workspaces/cookies',
          headers: {
            'x-api-key': TEST_API_KEY,
            'x-workspace-id': '2',
            'content-type': 'application/json'
          },
          payload: { cookie: `_pinterest_sess=${rawSecretToken}; _auth=1` }
        });
        assert.equal(saveRes.statusCode, 201);
        assert.equal(saveRes.json().cookie_health, 'untested');
        assert.equal(saveRes.body.includes(rawSecretToken), false);

        // 2. untested -> valid (explicit test-env direct probe)
        const validRes = await missingApp.inject({
          method: 'POST',
          url: '/api/workspaces/cookies/test',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
          payload: { execution_mode: 'direct' }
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
      const expiredApp = await createPooledTestApp({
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
          url: '/api/workspaces/cookies/test',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2', 'content-type': 'application/json' },
          payload: { execution_mode: 'direct' }
        });
        assert.equal(expRes.statusCode, 200);
        const expBody = expRes.json();
        assert.equal(expBody.success, true);
        assert.equal(expBody.cookie_health, 'expired');
        assert.equal(expBody.has_cookie, true);
        assert.ok(expBody.cookie_checked_at);
        assert.match(String(expBody.cookie_last_error || ''), /SESSION_EXPIRED/);
        assert.equal(expRes.body.includes(rawSecretToken), false);

        // P3-3: GET /api/workspaces/cookies aligns zone_routing_mode with expired health state
        const expiredGetRes = await expiredApp.inject({
          method: 'GET',
          url: '/api/workspaces/cookies',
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
      const badKeyApp = await createPooledTestApp({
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
          url: '/api/workspaces/cookies/test',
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
}

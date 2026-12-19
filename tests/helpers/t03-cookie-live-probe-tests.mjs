/**
 * tests/helpers/t03-cookie-live-probe-tests.mjs
 *
 * Suite 03: POST /api/workspaces/cookie/test live probe state transitions.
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
          url: '/api/workspaces/cookie/test',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '2' }
        });
        assert.equal(expRes.statusCode, 200);
        const expBody = expRes.json();
        assert.equal(expBody.success, true);
        assert.equal(expBody.cookie_health, 'expired');
        assert.equal(expBody.has_cookie, true);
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
}

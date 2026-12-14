/**
 * tests/92-pr13-track2-auth-boundary.test.mjs
 *
 * PR #13 Track 2 — Origin Browser-Session Trust Boundary & Workflow Choice Parity:
 * 1. Canonical shared `isBrowserSessionRequest` detector in `src/http/auth-gate.mjs`
 *    across all 4 browser-originated signals and clean machine API-key requests.
 * 2. Strict HTTP 403 FORBIDDEN machine-only lockdown on:
 *    - `POST /api/cache/post-crawl-fanout`
 *    - `POST /api/newborn/scheduled-rehunt/trigger`
 *    - `POST /api/watchlist/pins/scheduled-related/trigger`
 *    covering direct sessions (with valid CSRF), edge-proxied browser requests with
 *    injected `x-api-key` / Bearer token, dev-bypass rejection, and clean machine execution.
 * 3. Strict 1-to-1 workflow-choice parity for `newborn-hunter.yml`
 *    (`['auto_cycle', 'discovery', 'db_run']`), HTTP 400 rejection of retired V5 modes
 *    (`watchlist_poll`, `snowball`), and live workflow hygiene compliance.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  SESSION_COOKIE_NAME,
  EDGE_SHIELD_COOKIE_NAME,
  EDGE_AUTH_HEADER_NAME,
  EDGE_AUTH_COOKIE_MARKER,
  CSRF_HEADER_NAME,
  isBrowserSessionRequest,
  _resetLoginRateLimiterForTest
} from '../src/http/auth-gate.mjs';
import {
  VALID_WORKFLOW_CHOICES,
  validateWorkflowChoiceInputs,
  dispatchGitHubWorkflow
} from '../src/http/github-workflow.mjs';
import { POST_CRAWL_FANOUT_PATH, _resetFanoutBurstWindowForTest } from '../src/modules/fanout/post-crawl-fanout.mjs';
import { _resetCacheEpochsForTest } from '../src/lib/cache-registry.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import {
  TEST_API_KEY,
  TEST_SHIELD_PIN,
  createMockSql,
  makeTestApp,
  loginTestSession,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';

const WORKSPACES_MOCK = [
  { id: 1, name: 'Default Workspace', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'Growth Workspace', slug: 'growth', icon: 'flame', is_default: false, campaign_count: 1 }
];

const MACHINE_ONLY_ENDPOINTS = [
  {
    name: 'post-crawl-fanout',
    path: POST_CRAWL_FANOUT_PATH,
    payload: { workspace_id: 1, source: 'newborn_hunter', scopes: ['newborn'] }
  },
  {
    name: 'scheduled-rehunt-trigger',
    path: '/api/newborn/scheduled-rehunt/trigger',
    payload: { workspace_id: 'all', dry_run: true }
  },
  {
    name: 'scheduled-related-trigger',
    path: '/api/watchlist/pins/scheduled-related/trigger',
    payload: { workspace_id: 'all', dry_run: true }
  }
];

function createBoundaryMockSql() {
  return createMockSql((q) => {
    if (/FROM workspaces/i.test(q)) return WORKSPACES_MOCK;
    if (/FROM workspace_settings/i.test(q)) return [];
    if (/FROM keyword_folders/i.test(q)) return [];
    if (/FROM campaign_pin_graph_seeds/i.test(q)) return [];
    return [];
  });
}

function countDomainSqlCalls(sql) {
  return sql.calls.filter((c) => !/FROM workspaces\b/i.test(c.sql)).length;
}

describe('92. PR #13 Track 2 — Origin Browser-Session Trust Boundary & Workflow Choice Parity', () => {
  it('1. detects all 4 browser-originated signals and passes clean machine API-key requests in isBrowserSessionRequest', () => {
    assert.equal(SESSION_COOKIE_NAME, 'pae_session');
    assert.equal(EDGE_SHIELD_COOKIE_NAME, 'pae_shield_auth');
    assert.equal(EDGE_AUTH_HEADER_NAME, 'x-pae-edge-auth');
    assert.equal(EDGE_AUTH_COOKIE_MARKER, 'cookie');

    // (a) Origin auth mode === 'session' (both request.authMode and request.paeAuthMode)
    assert.equal(isBrowserSessionRequest({ authMode: 'session', headers: {} }), true);
    assert.equal(isBrowserSessionRequest({ authMode: 'session' }), true);
    assert.equal(isBrowserSessionRequest({ paeAuthMode: 'session', headers: {} }), true);

    // (b) Edge provenance header === 'cookie' (case-insensitive, trimmed, Web Headers, folded/array)
    assert.equal(
      isBrowserSessionRequest({ authMode: 'api_key', headers: { 'x-pae-edge-auth': 'cookie' } }),
      true
    );
    assert.equal(
      isBrowserSessionRequest({ authMode: 'api_key', headers: { 'x-pae-edge-auth': '  COOKIE  ' } }),
      true
    );
    assert.equal(
      isBrowserSessionRequest({ authMode: 'api_key', headers: { 'X-PAE-Edge-Auth': 'Cookie' } }),
      true
    );
    assert.equal(
      isBrowserSessionRequest({ authMode: 'api_key', headers: new Headers({ 'X-PAE-Edge-Auth': ' cookie ' }) }),
      true
    );
    assert.equal(
      isBrowserSessionRequest({ authMode: 'api_key', headers: { 'x-pae-edge-auth': 'api_key, cookie' } }),
      true
    );
    assert.equal(
      isBrowserSessionRequest({ authMode: 'api_key', headers: { 'x-pae-edge-auth': ['api_key', 'COOKIE'] } }),
      true
    );

    // (c1) Edge shield cookie `pae_shield_auth` (including with spoofed api_key header, array cookie, Web Headers)
    assert.equal(
      isBrowserSessionRequest({
        authMode: 'api_key',
        headers: { 'x-pae-edge-auth': 'api_key', cookie: 'pae_shield_auth=1799999999.abcdef' }
      }),
      true
    );
    assert.equal(
      isBrowserSessionRequest({
        authMode: 'api_key',
        headers: { cookie: 'pae_workspace_id=2; PAE_SHIELD_AUTH=signed_token' }
      }),
      true
    );
    assert.equal(
      isBrowserSessionRequest({
        authMode: 'api_key',
        headers: { cookie: ['pae_workspace_id=1', 'pae_shield_auth=signed_token'], get: () => 'pae_workspace_id=1, pae_shield_auth=signed_token' }
      }),
      true
    );
    assert.equal(
      isBrowserSessionRequest({
        authMode: 'api_key',
        headers: new Headers({ Cookie: '  pae_shield_auth=signed_token' })
      }),
      true
    );

    // (c2) Origin session cookie `pae_session`
    assert.equal(
      isBrowserSessionRequest({
        authMode: 'api_key',
        headers: { 'x-pae-edge-auth': 'api_key', cookie: 'pae_session=1.2.nonce.sig' }
      }),
      true
    );
    assert.equal(
      isBrowserSessionRequest({
        authMode: 'api_key',
        headers: { Cookie: 'theme=dark; pae_session=1.2.nonce.sig' }
      }),
      true
    );
    assert.equal(
      isBrowserSessionRequest({
        authMode: 'api_key',
        headers: new Headers({ Cookie: 'pae_workspace_id=1;pae_session=1.2.nonce.sig' })
      }),
      true
    );

    // Clean machine API-key requests and non-matching cookies must return false
    assert.equal(isBrowserSessionRequest(null), false);
    assert.equal(isBrowserSessionRequest(undefined), false);
    assert.equal(isBrowserSessionRequest({}), false);
    assert.equal(
      isBrowserSessionRequest({ authMode: 'api_key', headers: { 'x-api-key': TEST_API_KEY } }),
      false
    );
    assert.equal(
      isBrowserSessionRequest({ authMode: 'api_key', headers: { 'x-pae-edge-auth': 'api_key' } }),
      false
    );
    assert.equal(
      isBrowserSessionRequest({
        authMode: 'api_key',
        headers: { 'x-pae-edge-auth': '  API_KEY  ', cookie: 'pae_workspace_id=2; pref=compact' }
      }),
      false
    );
    assert.equal(
      isBrowserSessionRequest({
        authMode: 'api_key',
        headers: { cookie: 'not_pae_session=1; pae_session_copy=2; my_pae_shield_auth=3; pae_shield_auth_v2=4' }
      }),
      false
    );
  });

  it('2. rejects all browser-session signals with HTTP 403 FORBIDDEN on post-crawl fanout and both scheduled fleet triggers', async () => {
    _resetLoginRateLimiterForTest();
    _resetFanoutBurstWindowForTest();
    _resetCacheEpochsForTest();

    const sql = createBoundaryMockSql();
    const app = makeTestApp({
      sql,
      env: { GITHUB_TOKEN: 'ghp_track2_test_token', GITHUB_REPOSITORY: 'owner/repo' }
    });

    try {
      const session = await loginTestSession(app, { pin: TEST_SHIELD_PIN, remoteAddress: '198.51.100.92' });
      assert.equal(session.res.statusCode, 200);
      assert.ok(session.cookie.startsWith(`${SESSION_COOKIE_NAME}=`));
      assert.ok(session.csrfToken.length > 0);

      const browserCases = [
        {
          label: 'direct-origin-session-with-valid-csrf',
          headers: {
            host: 'app.hymum.com',
            origin: 'https://app.hymum.com',
            'sec-fetch-site': 'same-origin',
            cookie: session.cookie,
            [CSRF_HEADER_NAME]: session.csrfToken,
            'content-type': 'application/json'
          }
        },
        {
          label: 'edge-proxied-api-key-plus-edge-auth-cookie',
          headers: {
            'x-api-key': TEST_API_KEY,
            [EDGE_AUTH_HEADER_NAME]: 'cookie',
            'content-type': 'application/json'
          }
        },
        {
          label: 'edge-proxied-api-key-plus-uppercase-edge-auth-cookie',
          headers: {
            'x-api-key': TEST_API_KEY,
            [EDGE_AUTH_HEADER_NAME]: '  COOKIE  ',
            'content-type': 'application/json'
          }
        },
        {
          label: 'edge-proxied-bearer-plus-edge-auth-cookie',
          headers: {
            authorization: `Bearer ${TEST_API_KEY}`,
            [EDGE_AUTH_HEADER_NAME]: 'cookie',
            'content-type': 'application/json'
          }
        },
        {
          label: 'edge-proxied-api-key-plus-shield-cookie-and-spoofed-api-key-header',
          headers: {
            'x-api-key': TEST_API_KEY,
            [EDGE_AUTH_HEADER_NAME]: 'api_key',
            cookie: `${EDGE_SHIELD_COOKIE_NAME}=1799999999.deadbeef; pae_workspace_id=1`,
            'content-type': 'application/json'
          }
        },
        {
          label: 'edge-proxied-api-key-plus-origin-session-cookie',
          headers: {
            'x-api-key': TEST_API_KEY,
            cookie: session.cookie,
            'content-type': 'application/json'
          }
        }
      ];

      let outboundCalls = 0;
      await withMockedGlobalFetch(
        async () => {
          outboundCalls += 1;
          return new Response(null, { status: 204 });
        },
        async () => {
          for (const endpoint of MACHINE_ONLY_ENDPOINTS) {
            // Unauthenticated request -> 401 UNAUTHORIZED
            const unauthRes = await app.inject({
              method: 'POST',
              url: endpoint.path,
              headers: { 'content-type': 'application/json' },
              payload: endpoint.payload
            });
            assert.equal(unauthRes.statusCode, 401, `${endpoint.name} unauth must return 401`);

            // Every browser-originated signal -> 403 FORBIDDEN (never CSRF_REJECTED, 0 domain SQL, 0 fetch)
            for (const bc of browserCases) {
              const domainCallsBefore = countDomainSqlCalls(sql);
              const res = await app.inject({
                method: 'POST',
                url: endpoint.path,
                headers: bc.headers,
                payload: endpoint.payload
              });
              const body = res.json();
              assert.equal(res.statusCode, 403, `${endpoint.name} [${bc.label}] must return 403`);
              assert.equal(body.success, false);
              assert.equal(body.error, 'FORBIDDEN', `${endpoint.name} [${bc.label}] must fail with route FORBIDDEN, not ${body.error}`);
              assert.match(body.message, new RegExp(`POST ${endpoint.path.replace(/\//g, '\\/')} requires API-key authentication`));
              assert.equal(countDomainSqlCalls(sql), domainCallsBefore, `${endpoint.name} [${bc.label}] must execute 0 domain SQL queries`);
            }
          }
        }
      );
      assert.equal(outboundCalls, 0, 'Rejected browser-session requests must trigger 0 outbound HTTP calls');

      // Dev-bypass mode (no API_SECRET_KEY / SHIELD_PIN) must also reject with 403 FORBIDDEN
      const devBypassApp = makeTestApp({
        sql: createBoundaryMockSql(),
        env: { API_SECRET_KEY: '', SHIELD_PIN: '' }
      });
      try {
        for (const endpoint of MACHINE_ONLY_ENDPOINTS) {
          const devRes = await devBypassApp.inject({
            method: 'POST',
            url: endpoint.path,
            headers: { 'content-type': 'application/json' },
            payload: endpoint.payload
          });
          assert.equal(devRes.statusCode, 403, `${endpoint.name} must reject dev_bypass with 403`);
          assert.equal(devRes.json().error, 'FORBIDDEN');
        }
      } finally {
        await devBypassApp.close();
      }
    } finally {
      _resetLoginRateLimiterForTest();
      _resetFanoutBurstWindowForTest();
      _resetCacheEpochsForTest();
      await app.close();
    }
  });

  it('3. preserves uninterrupted machine API-key execution (direct, edge api_key, and Bearer) on all 3 endpoints', async () => {
    _resetFanoutBurstWindowForTest();
    _resetCacheEpochsForTest();

    const sql = createBoundaryMockSql();
    const app = makeTestApp({
      sql,
      env: { GITHUB_TOKEN: 'ghp_track2_machine_token', GITHUB_REPOSITORY: 'owner/repo' }
    });

    const machineHeaderVariants = [
      {
        label: 'direct-x-api-key',
        headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' }
      },
      {
        label: 'edge-stamped-x-api-key',
        headers: {
          'x-api-key': TEST_API_KEY,
          [EDGE_AUTH_HEADER_NAME]: 'api_key',
          'content-type': 'application/json'
        }
      },
      {
        label: 'edge-stamped-bearer-token',
        headers: {
          authorization: `Bearer ${TEST_API_KEY}`,
          [EDGE_AUTH_HEADER_NAME]: 'api_key',
          'content-type': 'application/json'
        }
      }
    ];

    try {
      await withMockedGlobalFetch(
        async () => new Response(null, { status: 204 }),
        async () => {
          for (const variant of machineHeaderVariants) {
            for (const endpoint of MACHINE_ONLY_ENDPOINTS) {
              const res = await app.inject({
                method: 'POST',
                url: endpoint.path,
                headers: variant.headers,
                payload: endpoint.payload
              });
              assert.equal(res.statusCode, 200, `${endpoint.name} [${variant.label}] must succeed with 200`);
              assert.equal(res.json().success, true, `${endpoint.name} [${variant.label}] must return success=true`);
            }
          }
        }
      );
    } finally {
      _resetFanoutBurstWindowForTest();
      _resetCacheEpochsForTest();
      await app.close();
    }
  });

  it('4. enforces 1-to-1 V6 newborn-hunter.yml workflow-choice parity and HTTP 400 rejection of retired V5 modes', async () => {
    assert.deepEqual(
      [...VALID_WORKFLOW_CHOICES['newborn-hunter.yml'].mode],
      ['auto_cycle', 'discovery', 'db_run']
    );
    assert.equal(VALID_WORKFLOW_CHOICES['newborn-hunter.yml'].mode.includes('watchlist_poll'), false);
    assert.equal(VALID_WORKFLOW_CHOICES['newborn-hunter.yml'].mode.includes('snowball'), false);

    // Live workflow hygiene check passes cleanly on `.github/workflows/newborn-hunter.yml` (incl. post-hunt scopes)
    const hygiene = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.deepEqual([hygiene.ok, hygiene.workflowCount, hygiene.errors.length], [true, 8, 0]);

    const envGh = { GITHUB_TOKEN: 'ghp_track2_wf_token', GITHUB_REPOSITORY: 'owner/repo' };
    const dispatchedModes = [];

    await withMockedGlobalFetch(
      async (_url, init) => {
        const parsed = JSON.parse(String(init?.body || '{}'));
        dispatchedModes.push(parsed.inputs?.mode);
        return new Response(null, { status: 204 });
      },
      async () => {
        // All 3 valid V6 modes pass both choice validation and GitHub workflow dispatch
        for (const mode of ['auto_cycle', 'discovery', 'db_run']) {
          assert.deepEqual(validateWorkflowChoiceInputs('newborn-hunter.yml', { mode }), { ok: true });
          const res = await dispatchGitHubWorkflow(envGh, {
            workflowFile: 'newborn-hunter.yml',
            inputs: { mode, workspace_id: '1' }
          });
          assert.deepEqual([res.ok, res.status], [true, 204], `Valid mode "${mode}" must dispatch`);
        }

        // Retired V5 modes fail with HTTP 400 BAD_REQUEST and strictly 0 outbound fetch calls
        const countBeforeRetired = dispatchedModes.length;
        for (const retiredMode of ['watchlist_poll', 'snowball']) {
          const check = validateWorkflowChoiceInputs('newborn-hunter.yml', { mode: retiredMode });
          assert.equal(check.ok, false, `Retired mode "${retiredMode}" must fail validateWorkflowChoiceInputs`);
          assert.equal(check.status, 400);
          assert.equal(check.code, 'BAD_REQUEST');
          assert.equal(check.error, 'BAD_REQUEST');
          assert.match(check.message, /Allowed values: auto_cycle, discovery, db_run/);

          const disp = await dispatchGitHubWorkflow(envGh, {
            workflowFile: 'newborn-hunter.yml',
            inputs: { mode: retiredMode, workspace_id: '1' }
          });
          assert.equal(disp.ok, false, `Retired mode "${retiredMode}" must fail dispatchGitHubWorkflow`);
          assert.equal(disp.status, 400);
          assert.equal(disp.code, 'BAD_REQUEST');
          assert.equal(dispatchedModes.length, countBeforeRetired, `Retired mode "${retiredMode}" must make 0 outbound calls`);
        }

        // Fleet dispatch HTTP endpoint also rejects retired V5 modes with 400 and dispatches valid V6 mode
        const app = makeTestApp({
          sql: createBoundaryMockSql(),
          env: envGh
        });
        try {
          for (const retiredMode of ['watchlist_poll', 'snowball']) {
            const routeRes = await app.inject({
              method: 'POST',
              url: '/api/newborn/fleet-dispatch',
              headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
              payload: { mode: retiredMode }
            });
            assert.equal(routeRes.statusCode, 400, `POST /api/newborn/fleet-dispatch mode="${retiredMode}" must return 400`);
            assert.equal(dispatchedModes.length, countBeforeRetired);
          }

          const validRouteRes = await app.inject({
            method: 'POST',
            url: '/api/newborn/fleet-dispatch',
            headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
            payload: { mode: 'discovery', query: 'minimalist desk' }
          });
          assert.equal(validRouteRes.statusCode, 200);
          assert.equal(validRouteRes.json().dispatched, true);
        } finally {
          await app.close();
        }
      }
    );

    assert.deepEqual(dispatchedModes, ['auto_cycle', 'discovery', 'db_run', 'discovery']);
  });
});

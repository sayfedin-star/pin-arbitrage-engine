/**
 * tests/277-pr16c-zero-vps-egress-and-overnight-ceiling.test.mjs
 *
 * PR-16C Lane-B Pure-Behavioral Regression Suite (`<= 490 NL`, `0` `node:fs`, `0` public IPv4, LF-only):
 * - 277.1 VPS-native runtime auto-set (`startServer`) + fail-closed `503 VPS_AUTH_COOKIE_EGRESS_BLOCKED`
 *         + Pre-Launch Correction #2 Trends POST double-submit CSRF exemption
 * - 277.2 Async Fleet Cookie Probe (`cookie-probe.yml` schema, HTTP 200 fast-return, 503 missing token,
 *         409 `OVERNIGHT_ZONE_A_ACTIVE`, HTTP 202 fleet dispatch, `PAE_VPS_RUNTIME=1` direct block,
 *         L3 `cookie-probe.mjs` dual-sig & CLI `scripts/probe-workspace-cookies.mjs` redacted counts)
 * - 277.3 Settings UI HTTP 202 bounded polling (`testZoneACookie`, `testPoolCookie`, timeout, `destroy()`)
 * - 277.4 Zero bounded-direct production bypass & deleted `MAX_DIRECT_ENRICH_KEYWORDS`, `DIRECT_ENRICH_LIMIT_EXCEEDED`
 * - 277.5 20-runner ceiling (`16 + 2 + 2 <= 20`), `15m` TTL, Correction #3 `K<=1` `OVERNIGHT_ZONE_A_ACTIVE`
 *         matrix & Newborn route collision guards (`discover`, `resume`, `scheduled-rehunt`, `folders/:id/newborn-hunt`)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { startServer } from '../src/server.mjs';
import {
  COOKIE_ZONES, isVpsRuntimeZeroAuthEgress, assertVpsZeroAuthCookieEgress
} from '../src/core/pinterest/client-transport.mjs';
import { pinterestFetch, globalPinterestCircuitBreaker } from '../src/core/pinterest/client.mjs';
import { globalPinterestAimdController } from '../src/core/pinterest/aimd-controller.mjs';
import { resolveFleetLaneBudget } from '../src/lib/fleet-lane-budget.mjs';
import {
  OVERNIGHT_STATE_CACHE_KIND, OVERNIGHT_HEARTBEAT_TTL_MS,
  MAX_SCOPED_MANUAL_SHARDS_DURING_OVERNIGHT, writeOvernightStageHeartbeat
} from '../src/modules/overnight/overnight-state-store.mjs';
import { evaluateOvernightCollision } from '../src/modules/overnight/overnight-collision-guard.mjs';
import { resolveEffectiveExecutionMode } from '../src/modules/workspaces/settings-stage1-helpers.mjs';
import {
  defaultLivePinterestCookieProbe, persistCookieProbeHealth, executeWorkspaceCookiePoolProbe
} from '../src/modules/workspaces/cookie-probe.mjs';
import { VALID_WORKFLOW_CHOICES, DECLARED_WORKFLOW_INPUTS } from '../src/http/github-workflow-schemas.mjs';
import { dispatchGitHubWorkflow } from '../src/http/github-workflow.mjs';
import {
  parseProbeWorkspaceCookiesEnv, runProbeWorkspaceCookies
} from '../scripts/probe-workspace-cookies.mjs';
import { encryptSecret, buildWorkspaceCookieAad } from '../src/lib/secret-crypto.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';
import {
  OID_3802_SYM, TEST_ENCRYPTION_KEY_HEX,
  createMockSql, makeTestApp, makeWsHeaders, okJson, withMockedGlobalFetch
} from './helpers/mock-harness.mjs';

const RAW_COOKIE_A = '_pinterest_sess=pr16cSecretSessionAlpha_99112233; _auth=1';
const RAW_COOKIE_B = '_pinterest_sess=pr16cSecretSessionBeta_44556677; _auth=1';
const GH_ENV = {
  GITHUB_TOKEN: 'ghp_pr16c_lane_b_token_0123456789',
  GITHUB_REPOSITORY: 'owner/pin-arbitrage-engine',
  COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX
};

function encCookie(raw, wid = 1) {
  return encryptSecret(raw, {
    aad: buildWorkspaceCookieAad(wid),
    env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }
  });
}

function createOvernightSql(extraHandler = null) {
  const hbRows = new Map();
  const unwrap = (v) => (v && typeof v === 'object' && (v[OID_3802_SYM] || v.__jsonb) ? v.value : (typeof v === 'string' ? JSON.parse(v) : v));
  const sql = createMockSql((q, vals = []) => {
    const norm = q.replace(/\s+/g, ' ').trim();
    if (/INSERT INTO public\.trends_cache/i.test(norm) && vals[0] === OVERNIGHT_STATE_CACHE_KIND) {
      hbRows.set(String(vals[2]), { payload: structuredClone(unwrap(vals[3])), expires_at: vals[4], updated_at: vals[5] });
      return [{ payload: structuredClone(unwrap(vals[3])) }];
    }
    if (/SELECT .* FROM public\.trends_cache/i.test(norm) && vals[0] === OVERNIGHT_STATE_CACHE_KIND) {
      const r = hbRows.get(String(vals[2]));
      if (!r) return [];
      if (/expires_at > /i.test(norm) && vals.length >= 4 && Date.parse(r.expires_at) <= Date.parse(vals[3])) return [];
      return [structuredClone(r)];
    }
    if (/FROM workspaces\b/i.test(norm)) {
      return [
        { id: 1, name: 'WS1', slug: 'default', icon: 'home', is_default: true, campaign_count: 1 },
        { id: 2, name: 'WS2', slug: 'ws2', icon: 'flame', is_default: false, campaign_count: 0 }
      ];
    }
    return typeof extraHandler === 'function' ? extraHandler(q, vals) : [];
  });
  sql.json = (v) => ({ __jsonb: true, value: v });
  return sql;
}

describe('277.1 VPS-Native Runtime Block & Pre-Launch Correction #2 (Trends CSRF Exemption)', () => {
  it('auto-sets PAE_VPS_RUNTIME=1 in startServer outside test/CI and fails closed on AUTH_COOKIE/real cookies while exempting Trends POST double-submit CSRF', async () => {
    const savedEnv = {
      PAE_VPS_RUNTIME: process.env.PAE_VPS_RUNTIME,
      NODE_ENV: process.env.NODE_ENV,
      GITHUB_ACTIONS: process.env.GITHUB_ACTIONS
    };
    const restoreEnv = () => {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    };
    const bootSql = createMockSql(() => []);
    try {
      delete process.env.PAE_VPS_RUNTIME;
      delete process.env.GITHUB_ACTIONS;
      process.env.NODE_ENV = 'production';
      await assert.rejects(() => startServer(0, '127.0.0.1', { NODE_ENV: 'production' }), /DATABASE_URL is not configured/);
      assert.equal(process.env.PAE_VPS_RUNTIME, '1');

      delete process.env.PAE_VPS_RUNTIME;
      process.env.NODE_ENV = 'test';
      const sTest = await startServer(0, '127.0.0.1', { NODE_ENV: 'test', SQL_CLIENT: bootSql });
      try { assert.equal(process.env.PAE_VPS_RUNTIME, undefined); } finally { await sTest.fastify.close(); }

      delete process.env.PAE_VPS_RUNTIME;
      process.env.NODE_ENV = 'production';
      process.env.GITHUB_ACTIONS = 'true';
      await assert.rejects(() => startServer(0, '127.0.0.1', { NODE_ENV: 'production' }), /DATABASE_URL is not configured/);
      assert.equal(process.env.PAE_VPS_RUNTIME, undefined);

      process.env.PAE_VPS_RUNTIME = '0';
      delete process.env.GITHUB_ACTIONS;
      await assert.rejects(() => startServer(0, '127.0.0.1', { NODE_ENV: 'production' }), /DATABASE_URL is not configured/);
      assert.equal(process.env.PAE_VPS_RUNTIME, '0');
    } finally {
      restoreEnv();
    }

    assert.deepEqual([
      isVpsRuntimeZeroAuthEgress({ PAE_VPS_RUNTIME: '1' }),
      isVpsRuntimeZeroAuthEgress({ PAE_VPS_RUNTIME: '0' }),
      isVpsRuntimeZeroAuthEgress({})
    ], [true, false, false]);

    const vpsEnv = { PAE_VPS_RUNTIME: '1' };
    // AUTH_COOKIE / AUTH_SESSION / real cookies / non-Trends CSRF all fail closed BEFORE breaker/AIMD/network
    globalPinterestCircuitBreaker.reset();
    globalPinterestAimdController.reset();
    let netCalls = 0;
    const breakerBefore = globalPinterestCircuitBreaker.getState().totalFailures || 0;
    const aimdBefore = globalPinterestAimdController.getSnapshot().www_auth.totalRequests || 0;

    await assert.rejects(
      () => pinterestFetch('https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D', {
        zone: 'AUTH_COOKIE', cookie: RAW_COOKIE_A, env: vpsEnv,
        fetchImpl: async () => { netCalls += 1; return okJson({}); }
      }),
      (e) => e.status === 503 && e.code === 'VPS_AUTH_COOKIE_EGRESS_BLOCKED'
    );
    await assert.rejects(
      () => defaultLivePinterestCookieProbe(RAW_COOKIE_A, { env: vpsEnv, fetchImpl: async () => { netCalls += 1; return okJson({}); } }),
      (e) => e.status === 503 && e.code === 'VPS_AUTH_COOKIE_EGRESS_BLOCKED'
    );
    assert.throws(
      () => assertVpsZeroAuthCookieEgress({ zone: COOKIE_ZONES.AUTH_SESSION, headers: {}, url: 'https://www.pinterest.com/', method: 'GET', env: vpsEnv }),
      (e) => e.status === 503 && e.code === 'VPS_AUTH_COOKIE_EGRESS_BLOCKED'
    );
    assert.throws(
      () => assertVpsZeroAuthCookieEgress({ zone: 'ZERO_COOKIE', headers: { Cookie: '_pinterest_sess=abc; _auth=1' }, url: 'https://trends.pinterest.com/metrics/', method: 'POST', env: vpsEnv }),
      (e) => e.status === 503 && e.code === 'VPS_AUTH_COOKIE_EGRESS_BLOCKED'
    );
    assert.throws(
      () => assertVpsZeroAuthCookieEgress({ zone: 'ZERO_COOKIE', headers: { Cookie: 'csrftoken=deadbeef1234', 'X-CSRFToken': 'deadbeef1234' }, url: 'https://www.pinterest.com/search/pins/', method: 'POST', env: vpsEnv }),
      (e) => e.status === 503 && e.code === 'VPS_AUTH_COOKIE_EGRESS_BLOCKED'
    );
    assert.throws(
      () => assertVpsZeroAuthCookieEgress({ zone: 'ZERO_COOKIE', headers: { Cookie: 'csrftoken=deadbeef1234', 'X-CSRFToken': 'mismatch9999' }, url: 'https://trends.pinterest.com/metrics/', method: 'POST', env: vpsEnv }),
      (e) => e.status === 503 && e.code === 'VPS_AUTH_COOKIE_EGRESS_BLOCKED'
    );
    assert.throws(
      () => assertVpsZeroAuthCookieEgress({ zone: 'ZERO_COOKIE', headers: { Cookie: 'csrftoken=deadbeef1234', 'X-CSRFToken': 'deadbeef1234' }, url: 'https://trends.pinterest.com/metrics/', method: 'GET', env: vpsEnv }),
      (e) => e.status === 503 && e.code === 'VPS_AUTH_COOKIE_EGRESS_BLOCKED'
    );
    assert.deepEqual([
      netCalls,
      globalPinterestCircuitBreaker.getState().totalFailures || 0,
      globalPinterestAimdController.getSnapshot().www_auth.totalRequests || 0
    ], [0, breakerBefore, aimdBefore]);

    // Correction #2: ZERO_COOKIE Trends POST with synthetic double-submit csrftoken + matching X-CSRFToken MUST pass
    let trendsHeaders = null;
    const trendsRes = await pinterestFetch('https://trends.pinterest.com/metrics/', {
      method: 'POST', zone: 'ZERO_COOKIE', env: vpsEnv,
      body: JSON.stringify({ terms: ['linen'] }),
      fetchImpl: async (_u, init) => { trendsHeaders = init.headers; return okJson({ ok: true }); }
    });
    assert.equal(trendsRes.status, 200);
    assert.match(String(trendsHeaders.Cookie || ''), /^csrftoken=[0-9a-f]{32}$/i);
    assert.equal(trendsHeaders.Cookie, `csrftoken=${trendsHeaders['X-CSRFToken']}`);
  });
});

describe('277.2 Async Fleet Cookie Probe (Contract #3 + Correction #4) & Probe Worker CLI', () => {
  it('locks cookie-probe.yml schema, 200 fast-return, 503 token guard, 409 Zone-A block, 202 fleet dispatch, VPS direct block, and CLI redaction', async () => {
    assert.deepEqual(VALID_WORKFLOW_CHOICES['cookie-probe.yml'], {});
    assert.deepEqual([...DECLARED_WORKFLOW_INPUTS['cookie-probe.yml']].sort(), ['cookie_id', 'workspace_id']);
    const badDispatch = await dispatchGitHubWorkflow(GH_ENV, { workflowFile: 'cookie-probe.yml', inputs: { workspace_id: '2', extra_bad: '1' } });
    assert.equal(badDispatch.ok, false);

    // 1. Routes: missing 200, decrypt_failed 200, 503 GITHUB_TOKEN_MISSING, 202 fleet dispatch (bulk & single), VPS blocks direct, 409 K<=1 overnight
    const encA = encCookie(RAW_COOKIE_A, 1);
    let poolRows = [];
    const sql = createOvernightSql((q, vals = []) => {
      if (/UPDATE workspace_cookie_pool/i.test(q)) {
        const cid = Number(vals[2] ?? vals[1] ?? 1);
        const row = poolRows.find((r) => r.id === cid) || poolRows[0];
        if (!row) return [];
        row.cookie_health = /COALESCE/i.test(q) ? row.cookie_health : String(vals[0]);
        row.cookie_last_error = /COALESCE/i.test(q) ? vals[0] : vals[1];
        row.cookie_checked_at = '2026-12-30T10:00:00.000Z';
        return [{ ...row }];
      }
      if (/FROM workspace_cookie_pool/i.test(q)) {
        if (/WHERE id =/i.test(q)) return poolRows.filter((r) => r.id === Number(vals[0])).map((r) => ({ ...r }));
        return poolRows.map((r) => ({ ...r }));
      }
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: null }];
      return [];
    });

    const ghDispatches = [];
    let directProbes = 0;
    const probeSpy = async () => { directProbes += 1; return { valid: true, status: 200 }; };

    // Missing pool -> 200 fast-return even without GITHUB_TOKEN
    const noTokApp = makeTestApp({ sql, env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX, PINTEREST_COOKIE_PROBE_FN: probeSpy } });
    try {
      const rMiss = await noTokApp.inject({ method: 'POST', url: '/api/workspaces/cookies/test', headers: makeWsHeaders(1), payload: {} });
      assert.deepEqual([rMiss.statusCode, rMiss.json().cookie_health, directProbes], [200, 'missing', 0]);

      // Single & bulk decrypt_failed -> 200 fast-return without GITHUB_TOKEN
      poolRows = [{ id: 10, workspace_id: 1, label: 'Corrupt', cookie_enc: 'enc:v1:corrupted-payload', is_enabled: true, cookie_health: 'untested', cookie_checked_at: null, cookie_last_error: null, auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0 }];
      const rDec1 = await noTokApp.inject({ method: 'POST', url: '/api/workspaces/cookies/10/test', headers: makeWsHeaders(1), payload: {} });
      assert.deepEqual([rDec1.statusCode, rDec1.json().cookie_health, directProbes], [200, 'decrypt_failed', 0]);

      // Decryptable cookie + missing GITHUB_TOKEN -> 503 GITHUB_TOKEN_MISSING
      poolRows = [{ id: 11, workspace_id: 1, label: 'Good #1', cookie_enc: encA, is_enabled: true, cookie_health: 'valid', cookie_checked_at: '2026-12-29T00:00:00.000Z', cookie_last_error: null, auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0 }];
      const r503 = await noTokApp.inject({ method: 'POST', url: '/api/workspaces/cookies/test', headers: makeWsHeaders(1), payload: {} });
      assert.deepEqual([r503.statusCode, r503.json().code, directProbes], [503, 'GITHUB_TOKEN_MISSING', 0]);
    } finally { await noTokApp.close(); }

    // Fleet 202 dispatch + PAE_VPS_RUNTIME=1 rejects direct fallback -> forces Fleet 202
    const fleetApp = makeTestApp({ sql, env: { ...GH_ENV, PAE_VPS_RUNTIME: '1', PINTEREST_COOKIE_PROBE_FN: probeSpy } });
    try {
      await withMockedGlobalFetch(async (url, init) => {
        ghDispatches.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
        return new Response(null, { status: 204 });
      }, async () => {
        const rBulk = await fleetApp.inject({ method: 'POST', url: '/api/workspaces/cookies/test', headers: makeWsHeaders(1), payload: { execution_mode: 'direct' } });
        const bBulk = rBulk.json();
        assert.deepEqual([rBulk.statusCode, bBulk.queued, bBulk.execution_mode, bBulk.workflow, bBulk.target_cookie_id, directProbes], [202, true, 'fleet', 'cookie-probe.yml', null, 0]);
        assert.ok(ghDispatches[0].url.includes('/workflows/cookie-probe.yml/dispatches'));
        assert.deepEqual(ghDispatches[0].body.inputs, { workspace_id: '1' });

        const rSingle = await fleetApp.inject({ method: 'POST', url: '/api/workspaces/cookies/11/test', headers: makeWsHeaders(1), payload: {} });
        assert.deepEqual([rSingle.statusCode, rSingle.json().queued, rSingle.json().target_cookie_id], [202, true, 11]);
        assert.deepEqual(ghDispatches[1].body.inputs, { workspace_id: '1', cookie_id: '11' });

        // Active overnight daily_pulse + K=1 healthy cookie -> 409 OVERNIGHT_ZONE_A_ACTIVE (even with guest_only_discovery)
        await writeOvernightStageHeartbeat(sql, { stage: 'daily_pulse', workspaceScope: 'all', githubRunId: 'ov-cp-1' });
        const r409 = await fleetApp.inject({ method: 'POST', url: '/api/workspaces/cookies/11/test', headers: makeWsHeaders(1), payload: { guest_only_discovery: true } });
        assert.deepEqual([r409.statusCode, r409.json().code, r409.json().active_overnight_stage, r409.json().healthy_cookie_count, ghDispatches.length], [409, 'OVERNIGHT_ZONE_A_ACTIVE', 'daily_pulse', 1, 2]);
        assert.ok(Number(r409.headers['retry-after']) >= 1);
      });
    } finally { await fleetApp.close(); }

    // 2. Dual-signature persistCookieProbeHealth + CLI probe-workspace-cookies.mjs redacted counts only
    assert.throws(() => parseProbeWorkspaceCookiesEnv({ WORKSPACE_ID: '0' }), /WORKSPACE_ID/);
    assert.throws(() => parseProbeWorkspaceCookiesEnv({ WORKSPACE_ID: '1', COOKIE_ID: 'abc' }), /COOKIE_ID/);
    assert.deepEqual(parseProbeWorkspaceCookiesEnv({ WORKSPACE_ID: '2', COOKIE_ID: '7' }), { workspaceId: 2, targetCookieId: 7, perCookieTimeoutMs: 8000 });

    let cooldownRecorded = false;
    const cliRows = [
      { id: 1, workspace_id: 1, label: 'Alpha', cookie_enc: encA, is_enabled: true, cookie_health: 'untested', cookie_checked_at: null, cookie_last_error: null, auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0, aimd_target_rps: 2.0, aimd_generation: 1, backoff_strike_count: 0 },
      { id: 2, workspace_id: 1, label: 'Beta', cookie_enc: encCookie(RAW_COOKIE_B, 1), is_enabled: true, cookie_health: 'valid', cookie_checked_at: null, cookie_last_error: null, auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0, aimd_target_rps: 2.0, aimd_generation: 1, backoff_strike_count: 0 }
    ];
    const cliSql = createMockSql((q, vals = []) => {
      if (/UPDATE workspace_cookie_pool[\s\S]*auth_cooldown_until\s*=/i.test(q)) { cooldownRecorded = true; return [{ id: 2, aimd_target_rps: 1.0, aimd_generation: 2, backoff_strike_count: 1, auth_cooldown_until: '2026-12-30T10:05:00.000Z' }]; }
      if (/UPDATE workspace_cookie_pool/i.test(q)) {
        const cid = Number(vals[vals.length - 2] ?? 1);
        const r = cliRows.find((x) => x.id === cid) || cliRows[0];
        if (!/COALESCE/i.test(q)) r.cookie_health = String(vals[0]);
        r.cookie_checked_at = '2026-12-30T10:00:00.000Z';
        return [{ ...r }];
      }
      if (/FROM workspace_cookie_pool/i.test(q)) {
        if (/WHERE id =/i.test(q)) return cliRows.filter((r) => r.id === Number(vals[0])).map((r) => ({ ...r }));
        return cliRows.map((r) => ({ ...r }));
      }
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, guest_only_discovery: false, auth_max_concurrent_shards_per_cookie: null }];
      return [];
    });

    const objPersist = await persistCookieProbeHealth(cliSql, 1, 2, {
      valid: false, inconclusive: true, status: 429, rateLimited: true, retryAfterSec: 30, error: 'HTTP_429', env: GH_ENV
    });
    assert.deepEqual([cooldownRecorded, objPersist.cookieHealth], [true, 'valid']);

    const logs = [];
    const cliOut = await runProbeWorkspaceCookies({
      sqlClient: cliSql, env: { ...GH_ENV, WORKSPACE_ID: '1' },
      probeFn: async (raw) => (raw.includes('Alpha') ? { valid: true, status: 200 } : { valid: false, inconclusive: false, status: 401, error: 'HTTP_401' }),
      logger: { log: (line) => logs.push(String(line)) }
    });
    assert.deepEqual([cliOut.probedCount, cliOut.validCount, cliOut.expiredCount], [2, 1, 1]);
    assert.equal(logs.join('\n').includes('pr16cSecretSession'), false, 'CLI logs must never leak raw cookie bytes');
    const directExec = await executeWorkspaceCookiePoolProbe(cliSql, { workspaceId: 1, targetCookieId: 999, env: GH_ENV });
    assert.deepEqual([directExec.ok, directExec.notFound], [false, true]);
  });
});

describe('277.3 Settings UI HTTP 202 Bounded Polling & Unmount Cleanup', () => {
  it('polls GET /api/workspaces/cookies on 202, stops early on settlement, handles timeout, and aborts cleanly on destroy()', async () => {
    const keepAlive = setInterval(() => {}, 50); try {
      const mkRig = (fetchImpl) => instantiateStudioWithShell({
        shellCode: PAE_SHELL_TEXT, cmdCode: getClientJsAsset('command-palette').code,
        studioCode: getClientJsAsset('settings').code, factoryExpr: 'window.settingsApp()', pathname: '/settings', fetchImpl
      });

      // 1. Bulk 202 -> settles on poll #2 via cookie_checked_at > probe_requested_at
      let pollN = 0;
      const toasts1 = [];
      const rig1 = mkRig(async (url) => {
        if (String(url).includes('/api/workspaces/cookies/test')) {
          return okJson({ success: true, queued: true, execution_mode: 'fleet', workflow: 'cookie-probe.yml', probe_requested_at: '2026-12-30T10:00:00.000Z', pool_size: 1, enabled_count: 1, healthy_count: 0 }, 202);
        }
        pollN += 1;
        const settled = pollN >= 2;
        return okJson({
          success: true, pool_size: 1, enabled_count: 1, healthy_count: settled ? 1 : 0, cookie_health: settled ? 'valid' : 'untested',
          cookies: [{ id: 1, is_enabled: true, cookie_health: settled ? 'valid' : 'untested', cookie_checked_at: settled ? '2026-12-30T10:00:05.000Z' : null }]
        });
      });
      const app1 = rig1.appInstance;
      app1._cookieProbePollIntervalMs = 5;
      app1._cookieProbeMaxPolls = 6;
      app1.cookiePool = [{ id: 1, is_enabled: true, cookie_health: 'untested', cookie_checked_at: null }];
      app1.notify = (msg, kind) => toasts1.push({ msg, kind });
      await app1.testZoneACookie();
      assert.deepEqual([pollN, toasts1.map((t) => t.kind)], [2, ['info', 'success']]);

      // 2. Single 202 timeout -> stops at maxPolls and emits info toast
      let pollN2 = 0;
      const toasts2 = [];
      const rig2 = mkRig(async (url) => {
        if (String(url).includes('/api/workspaces/cookies/7/test')) {
          return okJson({ success: true, queued: true, execution_mode: 'fleet', workflow: 'cookie-probe.yml', probe_requested_at: '2026-12-30T10:00:00.000Z', target_cookie_id: 7 }, 202);
        }
        pollN2 += 1;
        return okJson({ success: true, pool_size: 1, enabled_count: 1, cookies: [{ id: 7, is_enabled: true, cookie_health: 'untested', cookie_checked_at: null }] });
      });
      const app2 = rig2.appInstance;
      app2._cookieProbePollIntervalMs = 5;
      app2._cookieProbeMaxPolls = 2;
      app2.cookiePool = [{ id: 7, is_enabled: true, cookie_health: 'untested', cookie_checked_at: null }];
      app2.notify = (msg, kind) => toasts2.push({ msg, kind });
      await app2.testPoolCookie(7);
      assert.deepEqual([pollN2, toasts2.map((t) => t.kind)], [2, ['info', 'info']]);

      // 3. destroy() cancels active poll timer immediately with 0 post-unmount toasts
      const toasts3 = [];
      const rig3 = mkRig(async () => okJson({ success: true, queued: true, probe_requested_at: '2026-12-30T10:00:00.000Z' }, 202));
      const app3 = rig3.appInstance;
      app3._cookieProbePollIntervalMs = 5_000;
      app3._cookieProbeMaxPolls = 10;
      app3.notify = (msg, kind) => toasts3.push({ msg, kind });
      const pending = app3.testZoneACookie();
      await new Promise((r) => setTimeout(r, 15));
      app3.destroy();
      await pending;
      assert.deepEqual([app3._cookieProbePollTimer, app3.isTestingCookie, toasts3.length], [null, false, 1]);
    } finally { clearInterval(keepAlive); }
  });
});

describe('277.4 Dead Surface Deletion & 277.5 20-Runner Ceiling, 15m TTL, Correction #3 & Newborn Guards', () => {
  it('enforces strict prod fleet mode (zero bounded-direct bypass), 16+2+2<=20 ceiling, 900s TTL, Correction #3 K<=1 Zone-A matrix, and Newborn route collision guards', async () => {
    assert.equal(resolveEffectiveExecutionMode({ requestedMode: 'direct', extraUnknownOption: true, env: { NODE_ENV: 'production' } }), 'fleet');
    const ovBudget = resolveFleetLaneBudget({ workflow: 'daily_pulse', triggerSource: 'overnight', zone: 'zone_b' });
    const tailBudget = resolveFleetLaneBudget({ workflow: 'newborn', triggerSource: 'overnight_tail', zone: 'zone_b' });
    assert.deepEqual([ovBudget.maxShards, tailBudget.maxShards, OVERNIGHT_HEARTBEAT_TTL_MS, MAX_SCOPED_MANUAL_SHARDS_DURING_OVERNIGHT], [16, 16, 900_000, 2]);
    assert.ok(ovBudget.maxShards + MAX_SCOPED_MANUAL_SHARDS_DURING_OVERNIGHT * 2 <= 20, '16 + 2 + 2 must stay <= 20');

    // Correction #3 matrix on evaluateOvernightCollision
    const nowMs = Date.parse('2026-12-30T03:00:00.000Z');
    const mkGuardSql = (poolRows, stage = 'daily_pulse', scope = 'all') => {
      const s = createOvernightSql((q) => {
        if (/FROM workspace_cookie_pool/i.test(q)) return poolRows;
        if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, guest_only_discovery: false }];
        return [];
      });
      return { sql: s, init: () => writeOvernightStageHeartbeat(s, { stage, workspaceScope: scope, githubRunId: 'ov-m1', nowMs }) };
    };
    const rowValid = (id) => ({ id, workspace_id: 1, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0 });
    const rowExpired = (id) => ({ id, workspace_id: 1, is_enabled: true, cookie_health: 'expired', auth_cooldown_until: null, auth_daily_date: null, auth_daily_requests: 0 });

    // K=0 Pure Guest (enabled_count=0) -> ALLOWED
    const g0 = mkGuardSql([]);
    await g0.init();
    const d0 = await evaluateOvernightCollision(g0.sql, { workflowFile: 'newborn-hunter.yml', workspaceId: 1, isScoped: true, isZoneA: true, nowMs: nowMs + 1000 });
    assert.deepEqual([d0.action, d0.shard_cap], ['allow', 2]);

    // K=1 healthy + guest_only_discovery:true on guest-capable newborn -> ALLOWED
    const g1 = mkGuardSql([rowValid(1)]);
    await g1.init();
    const d1Guest = await evaluateOvernightCollision(g1.sql, { workflowFile: 'newborn-hunter.yml', workspaceId: 1, isScoped: true, isZoneA: true, guestOnlyDiscovery: true, nowMs: nowMs + 1000 });
    assert.deepEqual([d1Guest.action, d1Guest.shard_cap], ['allow', 2]);

    // K=1 healthy + authenticated newborn -> BLOCKED 409 OVERNIGHT_ZONE_A_ACTIVE
    const d1Auth = await evaluateOvernightCollision(g1.sql, { workflowFile: 'newborn-hunter.yml', workspaceId: 1, isScoped: true, isZoneA: true, nowMs: nowMs + 1000 });
    assert.deepEqual([d1Auth.action, d1Auth.code, d1Auth.active_overnight_stage, d1Auth.healthy_cookie_count], ['block', 'OVERNIGHT_ZONE_A_ACTIVE', 'daily_pulse', 1]);

    // enabled=1, healthy=0 (expired) -> BLOCKED 409 OVERNIGHT_ZONE_A_ACTIVE
    const gExp = mkGuardSql([rowExpired(1)]);
    await gExp.init();
    const dExp = await evaluateOvernightCollision(gExp.sql, { workflowFile: 'related-pins-crawler.yml', workspaceId: 1, isScoped: true, isZoneA: true, nowMs: nowMs + 1000 });
    assert.deepEqual([dExp.action, dExp.code, dExp.healthy_cookie_count], ['block', 'OVERNIGHT_ZONE_A_ACTIVE', 0]);

    // K=2 healthy -> ALLOWED with shard_cap=2
    const g2 = mkGuardSql([rowValid(1), rowValid(2)]);
    await g2.init();
    const d2 = await evaluateOvernightCollision(g2.sql, { workflowFile: 'newborn-hunter.yml', workspaceId: 1, isScoped: true, isZoneA: true, nowMs: nowMs + 1000 });
    assert.deepEqual([d2.action, d2.shard_cap], ['allow', 2]);

    // Non-Zone-A overnight stage (creator_sync) & non-overlapping workspace scope ('2' vs target 1) -> ALLOWED
    const gNonZoneA = mkGuardSql([rowValid(1)], 'creator_sync', 'all');
    await gNonZoneA.init();
    assert.equal((await evaluateOvernightCollision(gNonZoneA.sql, { workflowFile: 'newborn-hunter.yml', workspaceId: 1, isScoped: true, isZoneA: true, nowMs: nowMs + 1000 })).action, 'allow');

    const gOtherWs = mkGuardSql([rowValid(1)], 'daily_pulse', '2');
    await gOtherWs.init();
    assert.equal((await evaluateOvernightCollision(gOtherWs.sql, { workflowFile: 'newborn-hunter.yml', workspaceId: 1, isScoped: true, isZoneA: true, nowMs: nowMs + 1000 })).action, 'allow');

    // Newborn route guards during active daily_pulse with K=1 vs K=2
    let activePool = [rowValid(1)];
    const nbSql = createOvernightSql((q) => {
      if (/FROM workspace_cookie_pool/i.test(q)) return activePool;
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, guest_only_discovery: false, execution_mode: 'fleet', newborn_settings: {} }];
      if (/FROM newborn_settings/i.test(q)) return [{ workspace_id: 1, settings_json: {} }];
      if (/FROM newborn_runs/i.test(q) && /SELECT/i.test(q)) {
        return [{ id: 404, workspace_id: 1, folder_id: 12, status: 'failed', mode: 'manual', execution_mode: 'fleet', shards_total: 6, seed_queries: ['cozy lamp', 'oak desk'], config: {} }];
      }
      if (/FROM keyword_folders/i.test(q)) return [{ id: 12, workspace_id: 1, name: 'Decor', newborn_crawl_enabled: true, metadata: {} }];
      if (/FROM keyword_folder_items/i.test(q)) return Array.from({ length: 12 }, (_, i) => ({ keyword: `kw ${i + 1}` }));
      if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 707, workspace_id: 1, folder_id: 12, status: 'queued', shards_total: 2 }];
      return [];
    });
    await writeOvernightStageHeartbeat(nbSql, { stage: 'daily_pulse', workspaceScope: 'all', githubRunId: 'ov-nb-1' });

    const nbDispatches = [];
    const nbApp = makeTestApp({ sql: nbSql, env: GH_ENV });
    try {
      await withMockedGlobalFetch(async (_u, init) => {
        nbDispatches.push(JSON.parse(String(init?.body || '{}')));
        return new Response(null, { status: 204 });
      }, async () => {
        // K=1 -> all 4 Newborn manual routes reject with 409 OVERNIGHT_ZONE_A_ACTIVE & 0 dispatches
        const rDisc = await nbApp.inject({ method: 'POST', url: '/api/newborn/discover', headers: makeWsHeaders(1), payload: { seed_queries: ['cozy lamp'] } });
        assert.deepEqual([rDisc.statusCode, rDisc.json().code], [409, 'OVERNIGHT_ZONE_A_ACTIVE']);

        const rRes = await nbApp.inject({ method: 'POST', url: '/api/newborn/runs/404/resume', headers: makeWsHeaders(1), payload: {} });
        assert.deepEqual([rRes.statusCode, rRes.json().code], [409, 'OVERNIGHT_ZONE_A_ACTIVE']);

        const rReh = await nbApp.inject({ method: 'POST', url: '/api/newborn/scheduled-rehunt/trigger', headers: makeWsHeaders(1), payload: { workspace_id: 1 } });
        assert.deepEqual([rReh.statusCode, rReh.json().code], [409, 'OVERNIGHT_ZONE_A_ACTIVE']);

        const rFol = await nbApp.inject({ method: 'POST', url: '/api/folders/12/newborn-hunt', headers: makeWsHeaders(1), payload: {} });
        assert.deepEqual([rFol.statusCode, rFol.json().code], [409, 'OVERNIGHT_ZONE_A_ACTIVE']);
        assert.equal(nbDispatches.length, 0);

        // trigger_source: 'overnight_tail' bypasses manual collision guard on scheduled-rehunt/trigger
        const rTail = await nbApp.inject({ method: 'POST', url: '/api/newborn/scheduled-rehunt/trigger', headers: makeWsHeaders(1), payload: { trigger_source: 'overnight_tail', dry_run: true } });
        assert.equal(rTail.statusCode, 200, rTail.body);

        // K=2 -> folder newborn-hunt proceeds with shard_cap=2 (<= 2 runners!)
        activePool = [rowValid(1), rowValid(2)];
        const rFolK2 = await nbApp.inject({ method: 'POST', url: '/api/folders/12/newborn-hunt', headers: makeWsHeaders(1), payload: {} });
        assert.equal(rFolK2.statusCode, 202, rFolK2.body);
        assert.ok(nbDispatches.length === 1 && Number(nbDispatches[0].inputs.shards) <= 2, `Expected <=2 shards during overnight, got ${nbDispatches[0]?.inputs?.shards}`);
      });
    } finally { await nbApp.close(); }
  });
});

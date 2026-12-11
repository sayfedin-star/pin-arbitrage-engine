/**
 * tests/16-phase-4a-seam-closure.test.mjs
 *
 * Pure-behavioral offline regression suite closing the Holistic Cross-Phase
 * Seam Audit findings (P0-1, P1-1..P1-4, and targeted P2 hardening).
 * Zero filesystem reads, zero public-IP dials, zero external network calls.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createSqlClient, jsonbParam } from '../src/db/client.mjs';
import { shardModSql, activeCampaignFolderFilterSql } from '../src/lib/sql-guards.mjs';
import { CircuitBreaker } from '../src/lib/circuit-breaker.mjs';
import { AimdConcurrencyController } from '../src/core/pinterest/aimd-controller.mjs';
import { _resetLoginRateLimiterForTest } from '../src/http/auth-gate.mjs';
import { validateWorkflowChoiceInputs, dispatchGitHubWorkflow } from '../src/http/github-workflow.mjs';
import { verifySameOriginBrowserOrApiRequest, _resetBatchGlobalSavesRateLimit } from '../src/routes/urls-global-saves.mjs';
import { upsertCandidateGraphEdges } from '../src/modules/related-pins/graph-writer.mjs';
import { createSqlRetryContext, createZoneASeedAuthState, fetchWithRetry } from '../scripts/lib/cluster-intel-http.mjs';
import { parseNewbornFleetArgs } from '../scripts/newborn-fleet.mjs';
import { runNewbornFleetDispatch } from '../scripts/lib/newborn-fleet-dispatch.mjs';
import { runAccountRelatedCrawler } from '../scripts/account-related-crawler.mjs';
import { parseAccountCrawlerRuntimeConfig } from '../scripts/lib/account-related-helpers.mjs';
import { flushToUnifiedPostgres } from '../scripts/lib/keyword-velocity-flush.mjs';
import { refreshRollingWindowGainsBatch } from '../scripts/lib/keyword-fleet-gains.mjs';
import {
  createMockSql,
  makeTestApp,
  loginTestSession,
  withMockedGlobalFetch,
  TEST_API_KEY,
  TEST_SHIELD_PIN
} from './helpers/mock-harness.mjs';

describe('16. Phase 4A Cross-Phase Seam Closure (P0-1, P1-1..P1-4 & P2)', () => {
  it('P0-1: createSqlRetryContext proxies .unsafe, .json, and .begin to real postgres@3.4.9 client without mock __sqlFrag or JSON.stringify fallback', async () => {
    let getterCalls = 0;
    const realSql = createSqlClient('postgres://pae_test:secret@127.0.0.1:5432/pae_test_db', {
      applicationName: 'pae-p0-1-unit'
    });
    try {
      const { sql, noRetrySql, sqlWithRetry } = createSqlRetryContext(() => {
        getterCalls++;
        return realSql;
      });

      assert.equal(getterCalls, 0, 'createSqlRetryContext must remain lazy at construction');
      assert.equal(sql.then, undefined, 'sql proxy must never expose .then as a thenable');
      assert.equal(noRetrySql.then, undefined, 'noRetrySql proxy must never expose .then as a thenable');
      assert.equal(sql.noRetry, noRetrySql, 'sql.noRetry must return noRetrySql proxy');
      assert.equal(getterCalls, 0, 'reading .then or .noRetry must not eagerly invoke getSqlFn');

      assert.equal(typeof sql.unsafe, 'function');
      assert.equal(typeof sql.json, 'function');
      assert.equal(typeof sql.begin, 'function');
      assert.equal(typeof noRetrySql.unsafe, 'function');
      assert.equal(typeof noRetrySql.json, 'function');
      assert.equal(typeof noRetrySql.begin, 'function');

      const frag20 = shardModSql(sql, 'pin_id', 3, 20);
      assert.equal(frag20.__sqlFrag, undefined, 'shardModSql(wTotal=20) must emit real postgres fragment, not mock __sqlFrag');
      assert.ok(Array.isArray(frag20.strings), 'postgres fragment must have strings array');
      assert.ok(frag20.strings.join('').includes('% 20'), 'shardModSql(wTotal=20) must preserve literal % 20 expression');

      const frag1 = shardModSql(sql, 'pin_id', 0, 1);
      assert.equal(frag1.__sqlFrag, undefined, 'shardModSql(wTotal=1) must emit real postgres fragment');

      const folderFrag = activeCampaignFolderFilterSql(noRetrySql, 'kf');
      assert.equal(folderFrag.__sqlFrag, undefined, 'activeCampaignFolderFilterSql must emit real postgres fragment');

      const jsonbVal = jsonbParam(sql, { hello: 'world' });
      assert.equal(typeof jsonbVal, 'object', 'jsonbParam must emit typed postgres Parameter, not JSON.stringify string');
      assert.equal(jsonbVal.type, 3802, 'jsonbParam must carry PG16 JSONB OID 3802');

      await sqlWithRetry(async (retrySql) => {
        const innerFrag = shardModSql(retrySql, 'cpgs.seed_pin_id', 7, 20);
        const innerFolder = activeCampaignFolderFilterSql(retrySql, 'kf');
        const innerJsonb = jsonbParam(retrySql, ['a', 'b']);
        assert.equal(innerFrag.__sqlFrag, undefined);
        assert.equal(innerFolder.__sqlFrag, undefined);
        assert.equal(typeof innerJsonb, 'object');
        assert.equal(innerJsonb.type, 3802);
      }, 1);
    } finally {
      await realSql.end({ timeout: 0 }).catch(() => {});
    }
  });

  it('P1-1: POST /api/urls/batch-global-saves allows TLS-terminated reverse proxy (Origin: https://host -> http://host) and rejects foreign Origin (403)', async () => {
    _resetBatchGlobalSavesRateLimit();
    _resetLoginRateLimiterForTest();

    const proxyOk = verifySameOriginBrowserOrApiRequest({
      protocol: 'http',
      fullUrl: 'http://app.example.com/api/urls/batch-global-saves',
      url: '/api/urls/batch-global-saves',
      authMode: 'session',
      headers: {
        host: 'app.example.com',
        origin: 'https://app.example.com',
        'sec-fetch-site': 'same-origin'
      }
    }, { NODE_ENV: 'production', API_SECRET_KEY: TEST_API_KEY });
    assert.equal(proxyOk.allowed, true, 'TLS-terminated proxy Origin host match must be allowed');

    const foreignHost = verifySameOriginBrowserOrApiRequest({
      protocol: 'http',
      fullUrl: 'http://app.example.com/api/urls/batch-global-saves',
      url: '/api/urls/batch-global-saves',
      authMode: 'session',
      headers: {
        host: 'app.example.com',
        origin: 'https://evil.attacker.test',
        'sec-fetch-site': 'same-origin'
      }
    }, { NODE_ENV: 'production', API_SECRET_KEY: TEST_API_KEY });
    assert.equal(foreignHost.allowed, false, 'Foreign-host Origin must be rejected even with session authMode');

    const sql = createMockSql((q) => {
      if (q.includes('FROM universal_master_pins ump')) {
        return [{ destination_url: 'https://example.org/post-1', url_global_saves: 512 }];
      }
      return [];
    });
    const app = makeTestApp({ sql, env: { NODE_ENV: 'production', ENVIRONMENT: 'production' } });
    try {
      const session = await loginTestSession(app, {
        headers: { host: 'app.example.com' }
      });
      assert.equal(session.res.statusCode, 200);

      const okRes = await app.inject({
        method: 'POST',
        url: '/api/urls/batch-global-saves',
        headers: {
          host: 'app.example.com',
          origin: 'https://app.example.com',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          cookie: session.cookie,
          'x-csrf-token': session.csrfToken
        },
        payload: { urls: ['https://example.org/post-1'] }
      });
      assert.equal(okRes.statusCode, 200, `Expected 200 behind TLS proxy, got ${okRes.statusCode}: ${okRes.body}`);
      assert.equal(okRes.json().results['https://example.org/post-1'], 512);

      const badSessionRes = await app.inject({
        method: 'POST',
        url: '/api/urls/batch-global-saves',
        headers: {
          host: 'app.example.com',
          origin: 'https://evil.attacker.test',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          cookie: session.cookie,
          'x-csrf-token': session.csrfToken
        },
        payload: { urls: ['https://example.org/post-1'] }
      });
      assert.equal(badSessionRes.statusCode, 403, 'Foreign Origin with session must return 403');

      const badApiKeyRes = await app.inject({
        method: 'POST',
        url: '/api/urls/batch-global-saves',
        headers: {
          host: 'app.example.com',
          origin: 'https://evil.attacker.test',
          'content-type': 'application/json',
          'x-api-key': TEST_API_KEY
        },
        payload: { urls: ['https://example.org/post-1'] }
      });
      assert.equal(badApiKeyRes.statusCode, 403, 'Foreign Origin with x-api-key must return 403');
    } finally {
      await app.close();
      _resetLoginRateLimiterForTest();
      _resetBatchGlobalSavesRateLimit();
    }
  });

  it('P1-2: graph-writer preserves NULL saves/repins on (NULL, NULL) conflict and upgrades cleanly once hydrated', async () => {
    const table = new Map();
    const applyConflictMerge = (existingVal, incomingVal) => {
      if (existingVal === null && incomingVal === null) return null;
      return Math.max(existingVal ?? 0, incomingVal ?? 0);
    };

    const sql = createMockSql((q, vals) => {
      if (/INSERT INTO candidate_graph_nodes/i.test(q)) {
        const rawChunk = vals.find((v) => typeof v === 'string' && v.startsWith('['));
        const rows = rawChunk ? JSON.parse(rawChunk) : [];
        for (const r of rows) {
          const key = `${r.seed_pin_id}:${r.candidate_pin_id}`;
          if (!table.has(key)) {
            table.set(key, { saves: r.saves, repins: r.repins });
          } else {
            const prev = table.get(key);
            table.set(key, {
              saves: applyConflictMerge(prev.saves, r.saves),
              repins: applyConflictMerge(prev.repins, r.repins)
            });
          }
        }
      }
      return [];
    });

    for (const mode of ['deep', 'quick']) {
      const seed = mode === 'deep' ? '100000000000000001' : '100000000000000002';
      const cand = '200000000000000001';

      // Pass 1 & Pass 2: both unhydrated (NULL, NULL) -> stays NULL
      await upsertCandidateGraphEdges(sql, [{ seed_pin_id: seed, candidate_pin_id: cand, saves: null, repins: null }], { mode });
      await upsertCandidateGraphEdges(sql, [{ seed_pin_id: seed, candidate_pin_id: cand, saves: null, repins: null }], { mode });
      assert.deepEqual(table.get(`${seed}:${cand}`), { saves: null, repins: null });

      // Pass 3: hydrated update upgrades NULL -> 75 / 12
      await upsertCandidateGraphEdges(sql, [{ seed_pin_id: seed, candidate_pin_id: cand, saves: 75, repins: 12 }], { mode });
      assert.deepEqual(table.get(`${seed}:${cand}`), { saves: 75, repins: 12 });

      // Pass 4: subsequent unhydrated re-crawl preserves hydrated 75 / 12
      await upsertCandidateGraphEdges(sql, [{ seed_pin_id: seed, candidate_pin_id: cand, saves: null, repins: null }], { mode });
      assert.deepEqual(table.get(`${seed}:${cand}`), { saves: 75, repins: 12 });
    }

    const insertSqls = sql.calls.filter((c) => /INSERT INTO candidate_graph_nodes/i.test(c.sql)).map((c) => c.sql);
    assert.ok(insertSqls.length >= 2);
    for (const stmt of insertSqls) {
      assert.match(stmt, /WHEN candidate_graph_nodes\.saves IS NULL AND EXCLUDED\.saves IS NULL THEN NULL/);
      assert.match(stmt, /WHEN candidate_graph_nodes\.repins IS NULL AND EXCLUDED\.repins IS NULL THEN NULL/);
      assert.equal(stmt.includes('COALESCE(x.repins, 0)'), false, 'INSERT must preserve unhydrated NULL repins');
    }
  });

  it('P1-3: workspace_id="all" scopes across all active workspaces in newborn-fleet & account-related-crawler while rejecting malformed IDs', async () => {
    // 1. newborn-fleet argument parsing
    assert.equal(parseNewbornFleetArgs(['--mode=dispatch'], { WORKSPACE_ID: 'all', NEWBORN_WORKSPACE_ID: '' }).workspaceId, null);
    assert.equal(parseNewbornFleetArgs(['--mode=dispatch'], {}).workspaceId, null);
    assert.equal(parseNewbornFleetArgs(['--mode=dispatch'], { WORKSPACE_ID: '3' }).workspaceId, 3);
    assert.throws(() => parseNewbornFleetArgs(['--mode=dispatch', '--workspace-id=notanint'], {}), RangeError);
    assert.throws(() => parseNewbornFleetArgs(['--mode=dispatch'], { WORKSPACE_ID: '0' }), RangeError);

    // 2. runNewbornFleetDispatch with workspaceId=null dispatches tasks for BOTH WS 1 and WS 2
    const dispatchSql = createMockSql((q, vals) => {
      if (/SELECT id FROM workspaces/i.test(q)) return [{ id: 1 }, { id: 2 }];
      if (/FROM workspace_settings/i.test(q)) return [];
      if (/FROM keyword_folder_items kfi/i.test(q)) {
        const wid = Number(vals[0] || 1);
        return [{ kfi_id: wid * 10, folder_id: wid * 100, keyword_id: wid * 1000, keyword: `ws${wid} dinner` }];
      }
      return [];
    });
    const dispatchRes = await runNewbornFleetDispatch({
      sql: dispatchSql,
      parsedArgs: parseNewbornFleetArgs(['--mode=dispatch', '--target-mode=discovery', '--force'], { WORKSPACE_ID: 'all' }),
      env: { WORKSPACE_ID: 'all' }
    });
    assert.deepEqual(dispatchRes.workspaceIds, [1, 2]);
    const dispatchedWsIds = [...new Set(dispatchRes.matrixTasks.map((t) => t.workspace_id))].sort();
    assert.deepEqual(dispatchedWsIds, ['1', '2'], 'workspace_id="all" must dispatch tasks for every workspace');

    // 3. account-related-crawler config parsing & multi-workspace @all run
    assert.equal(parseAccountCrawlerRuntimeConfig({ TARGET_ACCOUNT: 'all', WORKSPACE_ID: 'all' }, []).workspaceId, null);
    assert.equal(parseAccountCrawlerRuntimeConfig({ TARGET_ACCOUNT: 'all' }, []).workspaceId, null);
    assert.equal(parseAccountCrawlerRuntimeConfig({ TARGET_ACCOUNT: 'all', WORKSPACE_ID: '4' }, []).workspaceId, 4);
    assert.throws(() => parseAccountCrawlerRuntimeConfig({ TARGET_ACCOUNT: 'all', WORKSPACE_ID: 'bogus' }, []), RangeError);

    const accSql = createMockSql((q, vals) => {
      if (q.includes('INNER JOIN competitor_seed_pins csp') && q.includes('SELECT DISTINCT csp.workspace_id')) {
        return [
          { workspace_id: 1, username: 'ws1_creator' },
          { workspace_id: 2, username: 'ws2_creator' }
        ];
      }
      if (q.includes('FROM competitor_profiles')) {
        const u = vals[0];
        return [{ id: u === 'ws1_creator' ? 10 : 20, username: u, display_name: u }];
      }
      if (q.includes('SELECT pin_id') && q.includes('FROM competitor_seed_pins')) {
        return [{ pin_id: vals[0] === 1 ? '100000000000000011' : '200000000000000022' }];
      }
      if (q.includes('AS total_nodes')) return [{ total_nodes: 0, unique_candidates: 0, self_nodes: 0, rival_nodes: 0 }];
      if (q.includes('AS multi_hit_hubs')) return [{ multi_hit_hubs: 0 }];
      return [];
    });

    await runAccountRelatedCrawler(accSql, {
      env: { TARGET_ACCOUNT: 'all', WORKSPACE_ID: 'all', MAX_PAGES: '1' },
      argv: ['node', 'account-related-crawler.mjs'],
      fetchImpl: async () => new Response(JSON.stringify({ resource_response: { data: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      }),
      skipDelay: true
    });

    const seedQueries = accSql.calls.filter((c) => c.sql.includes('SELECT pin_id') && c.sql.includes('FROM competitor_seed_pins'));
    const queriedWorkspaces = seedQueries.map((c) => c.values[0]).sort((a, b) => a - b);
    assert.deepEqual(queriedWorkspaces, [1, 2], 'account-related-crawler with WORKSPACE_ID=all must process both WS 1 and WS 2');
  });

  it('P1-4: seed_deep sticky ZERO_COOKIE fallback + cookie_health="expired" persistence on 401 and 3x 412 without tripping breaker or AIMD', async () => {
    const authHeaders = { Cookie: '_pinterest_sess=secret_tok; _auth=1', 'X-CSRFToken': 'csrf123' };

    // Case A: 401 immediately persists expired & sticky-degrades page 2+ to ZERO_COOKIE
    const sql401 = createMockSql(() => []);
    const breaker401 = new CircuitBreaker({ failureThreshold: 2 });
    const aimd401 = new AimdConcurrencyController();
    const state401 = createZoneASeedAuthState({
      sql: sql401,
      workspaceId: 2,
      cookieSource: 'workspace:2:pinterest_cookie_enc'
    });
    const seenCookies401 = [];
    const fetch401 = async (_url, init) => {
      const hasCookie = Boolean(init?.headers?.Cookie || init?.headers?.cookie);
      seenCookies401.push(hasCookie);
      if (hasCookie) return new Response('', { status: 401 });
      return new Response(JSON.stringify({ resource_response: { data: [] } }), { status: 200 });
    };

    await fetchWithRetry('https://www.pinterest.com/resource/RelatedModulesResource/get/?p=1', authHeaders, 3, {
      fetchImpl: fetch401,
      circuitBreaker: breaker401,
      aimdController: aimd401,
      authState: state401,
      sleepImpl: async () => {}
    });
    await fetchWithRetry('https://www.pinterest.com/resource/RelatedModulesResource/get/?p=2', authHeaders, 3, {
      fetchImpl: fetch401,
      circuitBreaker: breaker401,
      aimdController: aimd401,
      authState: state401,
      sleepImpl: async () => {}
    });

    assert.deepEqual(seenCookies401, [true, false, false], 'Page 2 must skip auth cookie once degraded on 401');
    assert.equal(state401.degraded, true);
    assert.equal(breaker401.consecutiveFailures, 0, '401 must not increment host circuit breaker failures');
    assert.equal(breaker401.state, 'CLOSED', '401 must keep host circuit breaker CLOSED');
    assert.equal(breaker401.probeInFlight, false, '401 must release half-open probe cleanly');
    assert.equal(aimd401.getSnapshot()['www.pinterest.com'].totalThrottles, 0, '401 must not trip AIMD');
    const expiredWrites401 = sql401.calls.filter((c) => /cookie_health\s*=\s*'expired'/i.test(c.sql));
    assert.equal(expiredWrites401.length, 1, 'cookie_health=expired must be persisted exactly once');
    assert.ok(expiredWrites401[0].values.includes(2));

    // Case B: 3 consecutive 412s persist expired on the 3rd & sticky-degrade page 4+
    const sql412 = createMockSql(() => []);
    const breaker412 = new CircuitBreaker({ failureThreshold: 2 });
    const aimd412 = new AimdConcurrencyController();
    const state412 = createZoneASeedAuthState({
      sql: sql412,
      workspaceId: 3,
      cookieSource: 'workspace:3:pinterest_cookie_enc'
    });
    const seenCookies412 = [];
    const fetch412 = async (_url, init) => {
      const hasCookie = Boolean(init?.headers?.Cookie || init?.headers?.cookie);
      seenCookies412.push(hasCookie);
      if (hasCookie) return new Response('', { status: 412 });
      return new Response(JSON.stringify({ resource_response: { data: [] } }), { status: 200 });
    };

    for (let page = 1; page <= 4; page++) {
      await fetchWithRetry(`https://www.pinterest.com/resource/RelatedModulesResource/get/?p=${page}`, authHeaders, 3, {
        fetchImpl: fetch412,
        circuitBreaker: breaker412,
        aimdController: aimd412,
        authState: state412,
        sleepImpl: async () => {}
      });
      if (page < 3) {
        assert.equal(state412.degraded, false, `Must not sticky-degrade after ${page} transient 412(s)`);
        assert.equal(sql412.calls.length, 0, `Must not persist expired before 3rd consecutive 412`);
      }
    }
    assert.equal(state412.degraded, true, 'Must sticky-degrade after 3 consecutive 412s');
    assert.deepEqual(seenCookies412, [true, false, true, false, true, false, false], 'Page 4 must send ZERO cookies');
    assert.equal(breaker412.consecutiveFailures, 0, '412 must not increment host circuit breaker failures');
    assert.equal(breaker412.state, 'CLOSED', '412 must keep host circuit breaker CLOSED');
    assert.equal(breaker412.probeInFlight, false, '412 must release half-open probe cleanly');
    assert.equal(aimd412.getSnapshot()['www.pinterest.com'].totalThrottles, 0, '412 must not trip AIMD');
    const expiredWrites412 = sql412.calls.filter((c) => /cookie_health\s*=\s*'expired'/i.test(c.sql));
    assert.equal(expiredWrites412.length, 1);
  });

  it('P2: public /robots.txt & favicons return 200, /api/auth/login malformed bodies return 400 with 0 strike burn, workflow guards & UTC flush parity hold', async () => {
    _resetLoginRateLimiterForTest();
    const app = makeTestApp({ env: { NODE_ENV: 'production', ENVIRONMENT: 'production' } });
    try {
      for (const publicAsset of ['/robots.txt', '/favicon.svg', '/favicon.png', '/favicon.ico']) {
        const res = await app.inject({ method: 'GET', url: publicAsset });
        assert.equal(res.statusCode, 200, `${publicAsset} must return 200 unauthenticated (not 302 /login)`);
      }

      // Send 6 malformed login payloads from same IP -> all 400, 0 lockout strike burn
      const badRequests = [
        { headers: { 'content-type': 'text/plain' }, payload: '{"pin":"246810"}' },
        { headers: { 'content-type': 'application/json' }, payload: '[]' },
        { headers: { 'content-type': 'application/json' }, payload: 'null' },
        { headers: { 'content-type': 'application/json' }, payload: '{"pin":246810}' },
        { headers: { 'content-type': 'application/json' }, payload: '{"pin":{"nested":true}}' },
        { headers: {}, payload: undefined }
      ];
      for (const req of badRequests) {
        const badRes = await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          remoteAddress: '198.51.100.77',
          headers: req.headers,
          payload: req.payload
        });
        assert.equal(badRes.statusCode, 400, `Malformed login request must return 400, got ${badRes.statusCode}`);
      }

      // 7th request with valid PIN from same IP must succeed (proving 0 strikes were burned)
      const validLogin = await loginTestSession(app, { pin: TEST_SHIELD_PIN, remoteAddress: '198.51.100.77' });
      assert.equal(validLogin.res.statusCode, 200, 'Valid login after malformed requests must NOT be locked out');
    } finally {
      await app.close();
      _resetLoginRateLimiterForTest();
    }

    // Workflow whitespace choice, undeclared key, and >10 input cap guards (0 fetch calls)
    assert.equal(validateWorkflowChoiceInputs('crawler-pipeline.yml', { crawl_mode: '   ' }).ok, false);
    let ghFetchCalls = 0;
    await withMockedGlobalFetch(async () => {
      ghFetchCalls++;
      return new Response(null, { status: 204 });
    }, async () => {
      const undeclared = await dispatchGitHubWorkflow(
        { GITHUB_TOKEN: 'ghp_test_token_123456' },
        { workflowFile: 'crawler-pipeline.yml', inputs: { workspace_id: '1', bogus_key: 'x' } }
      );
      assert.equal(undeclared.ok, false);
      assert.equal(undeclared.status, 400);

      const tooMany = await dispatchGitHubWorkflow(
        { GITHUB_TOKEN: 'ghp_test_token_123456' },
        {
          workflowFile: 'custom-unknown.yml',
          inputs: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, 'v']))
        }
      );
      assert.equal(tooMany.ok, false);
      assert.equal(tooMany.status, 400);
    });
    assert.equal(ghFetchCalls, 0);

    // Explicit UTC date & single-day null repin velocity alignment in flush + gains scripts
    const flushSql = createMockSql(() => []);
    await flushToUnifiedPostgres(
      [{ pin_id: '300000000000000001', save_count: 15, repin_count: null, was_live_scraped: true }],
      null,
      null,
      { sql: flushSql, todayUtcIso: '2026-12-03' }
    );
    const snapSelect = flushSql.calls.find((c) => /FROM pins_daily_metrics/i.test(c.sql));
    assert.ok(snapSelect && /AT TIME ZONE 'UTC'/i.test(snapSelect.sql), 'flush must use explicit UTC date');
    assert.equal(/CURRENT_DATE/i.test(snapSelect.sql), false);

    let gainsRows = null;
    const gainsSql = createMockSql((q, vals) => {
      if (/FROM universal_master_pins/i.test(q)) {
        return [{ pin_id: '300000000000000001', created_at_pinterest: null, gains_5d: null, gains_7d: null, gains_10d: null, gains_15d: null, delta_repins_24h: null, daily_repin_velocity: 5 }];
      }
      if (/FROM pins_daily_metrics/i.test(q)) {
        return [{ pin_id: '300000000000000001', recorded_date: '2026-12-03', save_count: 15, repin_count: 4, daily_save_velocity: 0, is_hydrated: true }];
      }
      if (/UPDATE universal_master_pins/i.test(q)) {
        const chunkStr = vals.find((v) => typeof v === 'string' && v.startsWith('['));
        gainsRows = chunkStr ? JSON.parse(chunkStr) : null;
      }
      return [];
    });
    await refreshRollingWindowGainsBatch(gainsSql, { nowUtc: '2026-12-03T12:00:00Z' });
    const gainsSnapQ = gainsSql.calls.find((c) => /FROM pins_daily_metrics/i.test(c.sql));
    assert.ok(gainsSnapQ && /AT TIME ZONE 'UTC'/i.test(gainsSnapQ.sql));
    assert.equal(gainsRows?.[0]?.daily_repin_velocity, null, 'Single-day snapshot must clear daily_repin_velocity to null (not 0)');
  });
});

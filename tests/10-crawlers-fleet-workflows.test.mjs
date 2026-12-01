/**
 * tests/10-crawlers-fleet-workflows.test.mjs
 *
 * Pure behavioral suite for:
 * - Fleet Runner (`scripts/lib/fleet-runner.mjs`): null-prototype `parseCliFlags`,
 *   `writeGitHubOutput` `\r\n` heredoc, `runFleetLifecycle` `AbortSignal`,
 *   partition math, and InstaBox activity lease acquire/stop lifecycle
 * - Fleet CLI dispatchers (`keyword-fleet` keyset pagination, `creator-fleet`, `newborn-fleet`)
 * - Crawlers (`keyword-velocity-crawler` WS2+ cookie isolation + `429` non-tombstoning
 *   vs confirmed `404`, `creator-velocity-crawler`, `cluster-intelligence` `403` single cancel,
 *   undated `parsePinCandidate`, `linkless_only` recall, and Stage 2 fallback cap)
 * - Cloudflare Wake-Shield worker (`SHIELD_PIN` isolation, `AUTH_MISCONFIGURED` guard,
 *   proxy `x-api-key` overwrite, `cooldownUntil`, cold wake 503 JSON, KV & `ShieldRateLimiter` DO,
 *   `HEAD /logout`, `renderWakingHtml`)
 * - Live Read-Only verifier pure evaluators (`scripts/verify-live-readonly.mjs`) including `evaluatePgReadOnlyPayload`
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';

import {
  DEFAULT_FLEET_WORKER_TOTAL,
  parseCliFlags,
  resolveWorkerPartition,
  startInstaBoxActivityLease,
  writeGitHubOutput,
  runFleetLifecycle
} from '../scripts/lib/fleet-runner.mjs';
import {
  VALID_KEYWORD_FLEET_STAGES,
  parseKeywordFleetArgs,
  refreshRollingWindowGainsBatch
} from '../scripts/keyword-fleet.mjs';
import {
  VALID_CREATOR_FLEET_STAGES,
  parseCreatorFleetArgs
} from '../scripts/creator-fleet.mjs';
import {
  VALID_NEWBORN_FLEET_MODES,
  parseNewbornFleetArgs
} from '../scripts/newborn-fleet.mjs';
import {
  resolveKeywordMaxSerpTopN,
  resolveSerpCookieForKeyword,
  classifyInspectPinOutcome,
  inspectPinsConcurrently
} from '../scripts/keyword-velocity-crawler.mjs';
import {
  loadWatchlistCreatorContext
} from '../scripts/creator-velocity-crawler.mjs';
import {
  runAccountRelatedCrawler
} from '../scripts/account-related-crawler.mjs';
import {
  fetchQueuedCampaignPinGraphSeeds,
  markCampaignPinGraphSeedStatus,
  recordCampaignRelatedPins,
  fetchWithRetry,
  parsePinCandidate,
  evaluatePinGraphCandidateRules,
  enrichCandidatesWithPinMetrics
} from '../scripts/cluster-intelligence.mjs';
import { PinterestCircuitBreaker } from '../src/core/pinterest/client.mjs';
import wakeShieldWorker, {
  _resetWakeShieldState,
  ShieldRateLimiter,
  issueShieldCookieToken,
  renderWakingHtml
} from '../workers/wake-shield/src/index.mjs';
import {
  evaluateCreatorsPayload,
  evaluateDomainsPayload,
  evaluateWorkspaceSettingsPayload,
  evaluateCookieWriteOnlyPayload,
  evaluatePgReadOnlyPayload,
  evaluateHtmlBudgetsAndSymbols,
  selectSecondaryWorkspaceId,
  shaMatches
} from '../scripts/verify-live-readonly.mjs';
import {
  encryptSecret,
  buildWorkspaceCookieAad
} from '../src/lib/secret-crypto.mjs';
import {
  TEST_ENCRYPTION_KEY_HEX,
  createMockSql,
  createMockFetchRouter,
  withMockedGlobalFetch,
  readTempFileText
} from './helpers/mock-harness.mjs';

describe('10. Fleet Runner Lifecycle, Keyset Pagination & CLI Dispatch Parsers', () => {
  it('enforces null-prototype parseCliFlags, safe CRLF writeGitHubOutput heredoc, cooperative AbortSignal lifecycle, activity leases, and keyset rolling-gain pagination', async () => {
    assert.equal(DEFAULT_FLEET_WORKER_TOTAL, 20);
    const parsed = parseCliFlags(
      ['--mode=rollup', '--dry-run', '--__proto__=bad', '--', '--literal-pos'],
      { booleanFlags: ['dry-run'] }
    );
    assert.equal(Object.getPrototypeOf(parsed.flags), null);
    assert.equal(parsed.flags.mode, 'rollup');
    assert.equal(parsed.flags['dry-run'], true);
    assert.equal('__proto__' in parsed.flags, false);
    assert.deepEqual(parsed.positionals, ['--literal-pos']);

    // writeGitHubOutput handles \r\n safely with random heredoc delimiter
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pae-gh-out-'));
    try {
      const ghOut = path.join(tmpDir, 'out.txt');
      await writeGitHubOutput('crlf_val', 'line1\r\nline2', ghOut);
      const written = await readTempFileText(ghOut);
      assert.match(written, /^crlf_val<<PAE_EOF_[a-f0-9]{16}\nline1\r\nline2\nPAE_EOF_[a-f0-9]{16}\n$/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }

    // runFleetLifecycle passes cooperative AbortSignal to taskFn
    let sawSignal = null;
    await runFleetLifecycle(
      'fleet-signal-test',
      async ({ signal }) => {
        sawSignal = signal;
        return 'ok';
      },
      {
        requireDb: false,
        loadEnv: false,
        lease: { stop: async () => {} },
        registerSignalHandlers: false
      }
    );
    assert.ok(sawSignal instanceof AbortSignal);
    assert.equal(sawSignal.aborted, false);

    // refreshRollingWindowGainsBatch paginates by keyset cursor
    const executedPages = [];
    const keysetSql = createMockSql((q, values) => {
      executedPages.push({ q, values });
      if (/SELECT pin_id[\s\S]*FROM universal_master_pins/i.test(q)) {
        const cursor = values[0];
        if (cursor === '') return [{ pin_id: '1001' }, { pin_id: '1002' }];
        if (cursor === '1002') return [{ pin_id: '1003' }];
        return [];
      }
      return [];
    });
    const updatedCount = await refreshRollingWindowGainsBatch(keysetSql, { pageSize: 2 });
    assert.equal(updatedCount, 3);
    assert.equal(
      executedPages.filter((e) => /SELECT pin_id[\s\S]*FROM universal_master_pins/i.test(e.q)).length,
      2
    );

    const part = resolveWorkerPartition({ env: { WORKER_INDEX: '3', WORKER_TOTAL: '20' } });
    assert.equal(part.workerIndex, 3);
    assert.equal(part.workerTotal, 20);

    const mockFetch = createMockFetchRouter([
      { match: /\/activity-leases\//, status: 200, json: { ok: true } }
    ]);
    await withMockedGlobalFetch(mockFetch, async () => {
      const lease = startInstaBoxActivityLease('test-crawler', {
        apiKey: 'ib-test-key',
        machineId: 'm_test123',
        intervalMs: 60_000
      });
      await lease.ready;
      assert.equal(lease.active, true);
      await lease.stop();
      await lease.stop();
    });
    assert.equal(startInstaBoxActivityLease('noop', { apiKey: '', machineId: '' }).active, false);
    assert.ok(mockFetch.requests.some((r) => r.method === 'PUT' && r.url.includes('/activity-leases/')));
    assert.ok(mockFetch.requests.some((r) => r.method === 'DELETE' && r.url.includes('/activity-leases/')));

    assert.deepEqual(VALID_KEYWORD_FLEET_STAGES, ['dispatch', 'consolidate']);
    assert.equal(parseKeywordFleetArgs(['--stage=dispatch']).stage, 'dispatch');
    assert.throws(() => parseKeywordFleetArgs(['--stage=invalid']));

    assert.deepEqual(VALID_CREATOR_FLEET_STAGES, ['dispatch', 'consolidate']);
    assert.equal(parseCreatorFleetArgs(['--stage=consolidate']).stage, 'consolidate');

    assert.ok(VALID_NEWBORN_FLEET_MODES.includes('dispatch'));
    assert.equal(parseNewbornFleetArgs(['--mode=auto_cycle']).mode, 'auto_cycle');
  });
});

describe('10. Crawler Workspace Isolation, 429 Non-Tombstoning & Cluster Pin Graph Rules', () => {
  it('resolves keyword serp_top_n, enforces WS2+ cookie isolation, and never tombstones pins on HTTP 429 (vs confirmed 404)', async () => {
    const encryptedWs2 = encryptSecret('_pinterest_sess=ws2OnlyCookie; _auth=1', {
      aad: buildWorkspaceCookieAad(2),
      env: { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX }
    });
    const prevKey = process.env.COOKIE_ENCRYPTION_KEY;
    process.env.COOKIE_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY_HEX;
    try {
      const sql = createMockSql((q, vals) => {
        if (q.includes('MAX(COALESCE(kf.serp_top_n, 20))')) return [{ max_top_n: 35 }];
        if (q.includes('SELECT DISTINCT COALESCE(kf.workspace_id, 1)')) return [{ workspace_id: 2 }];
        if (q.includes('pinterest_cookie_enc') && q.includes('FROM workspace_settings')) {
          return Number(vals[0]) === 2 ? [{ pinterest_cookie_enc: encryptedWs2 }] : [];
        }
        return [];
      });

      assert.equal(await resolveKeywordMaxSerpTopN(sql, 42), 35);

      const ws2Cookie = await resolveSerpCookieForKeyword(sql, 42, {
        defaultCookie: '_pinterest_sess=ws1GlobalMustNotLeak; _auth=1'
      });
      assert.equal(ws2Cookie.cookie, '_pinterest_sess=ws2OnlyCookie; _auth=1');
      assert.equal(ws2Cookie.workspaceId, 2);
      assert.equal(ws2Cookie.disableGlobalCookieFallback, true);

      const emptyWs3Sql = createMockSql((q) => {
        if (q.includes('SELECT DISTINCT COALESCE(kf.workspace_id, 1)')) return [{ workspace_id: 3 }];
        return [];
      });
      const ws3Cookie = await resolveSerpCookieForKeyword(emptyWs3Sql, 99, {
        defaultCookie: '_pinterest_sess=ws1GlobalMustNotLeak; _auth=1'
      });
      assert.equal(ws3Cookie.cookie, '');
      assert.equal(ws3Cookie.disableGlobalCookieFallback, true);
    } finally {
      if (prevKey === undefined) delete process.env.COOKIE_ENCRYPTION_KEY;
      else process.env.COOKIE_ENCRYPTION_KEY = prevKey;
    }

    // Crawler-level 429 non-tombstoning vs confirmed 404
    const outcome429 = classifyInspectPinOutcome({ ok: false, status: 429, rate_limited: true, confirmed_deleted: true });
    assert.equal(outcome429.isRateLimited, true);
    assert.equal(outcome429.isConfirmed404, false);

    const outcome404 = classifyInspectPinOutcome({ ok: false, status: 404, confirmed_deleted: true });
    assert.equal(outcome404.isRateLimited, false);
    assert.equal(outcome404.isConfirmed404, true);

    const samplePin = { pin_id: '88800011122233', keyword_id: 1, save_count: null, is_hydrated: false, metadata: {} };
    const inspected429 = await inspectPinsConcurrently([samplePin], { id: 1, keyword: 'pasta' }, 'Test429', {
      forceDeepRefresh: true,
      skipJitter: true,
      rateLimitCooldownMs: 0,
      batchPidgetsFn: async () => new Map(),
      fetchPinHybridFn: async () => ({ ok: false, status: 429, rate_limited: true, error: 'HTTP 429' }),
      fetchPinFromPinterestFn: async () => ({ ok: false, status: 429, rate_limited: true, error: 'HTTP 429' })
    });
    assert.equal(inspected429.some((p) => p?.is_deleted === true), false);

    const inspected404 = await inspectPinsConcurrently([samplePin], { id: 1, keyword: 'pasta' }, 'Test404', {
      forceDeepRefresh: true,
      skipJitter: true,
      rateLimitCooldownMs: 0,
      batchPidgetsFn: async () => new Map(),
      fetchPinHybridFn: async () => ({ ok: false, status: 404, confirmed_deleted: true }),
      fetchPinFromPinterestFn: async () => ({ ok: false, status: 404, confirmed_deleted: true })
    });
    assert.equal(inspected404.length, 1);
    assert.equal(inspected404[0].is_deleted, true);
  });

  it('loads creator watchlist context, enforces cluster-intelligence 403 single-cancel, undated age, linkless_only recall, and Stage 2 fallback caps', async () => {
    const sql = createMockSql((q) => {
      if (q.includes('FROM workspace_watchlist')) return [{ username: 'topchef', wants_full: true, primary_workspace_id: 2 }];
      if (q.includes('FROM folder_competitor_items')) return [{ username: 'topchef', folder_workspace_id: 2 }];
      if (q.includes('FROM campaign_pin_graph_seeds cpgs')) {
        return [{
          folder_id: 10,
          workspace_id: 2,
          pin_id: '123456789012345',
          source_type: 'manual',
          status: 'queued',
          folder_name: 'Recipes',
          folder_pin_graph_rules: { auto_trigger_enabled: true, min_repins: 50 },
          workspace_pin_graph_rules: {}
        }];
      }
      if (q.includes('INSERT INTO campaign_tracked_pins')) return [{ pin_id: '223456789012345' }];
      return [];
    });

    const ctx = await loadWatchlistCreatorContext(sql);
    assert.equal(ctx.modeMap.get('topchef'), 'metrics_full_catalog');
    assert.equal(ctx.workspaceMap.get('topchef'), 2);

    const queued = await fetchQueuedCampaignPinGraphSeeds(sql, { workspaceId: 2 });
    assert.equal(queued.length, 1);
    assert.equal(await markCampaignPinGraphSeedStatus(sql, { folderId: 10, seedPinId: '123456789012345', status: 'crawled' }), true);

    const skipped = await recordCampaignRelatedPins(sql, {
      folderId: 10,
      workspaceId: 2,
      seedPinId: '123456789012345',
      candidates: [{ candidate_pin_id: '223456789012345', repin_count: 500 }],
      rules: { auto_trigger_enabled: false }
    });
    assert.equal(skipped.skippedReason, 'auto_trigger_disabled');

    const tracked = await recordCampaignRelatedPins(sql, {
      folderId: 10,
      workspaceId: 2,
      seedPinId: '123456789012345',
      candidates: [{ candidate_pin_id: '223456789012345', repin_count: 500 }],
      rules: { auto_trigger_enabled: true, min_repins: 100 }
    });
    assert.equal(tracked.tracked, 1);

    // fetchWithRetry 403 single cancel + single breaker failure
    let cancelCount = 0;
    const breaker403 = new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60000 });
    await assert.rejects(
      () => fetchWithRetry('https://www.pinterest.com/resource/RelatedModulesResource/get/', {}, 1, {
        circuitBreaker: breaker403,
        sleepImpl: async () => {},
        fetchImpl: async () => ({
          status: 403,
          ok: false,
          statusText: 'Forbidden',
          body: { cancel: async () => { cancelCount += 1; } }
        })
      }),
      /HTTP error 403/
    );
    assert.equal(cancelCount, 1);
    assert.equal(breaker403.getState().consecutiveFailures, 1);

    // parsePinCandidate omits fake 180d age when created_at missing
    const undated = parsePinCandidate({
      id: '22222222222222',
      title: 'Undated Candidate',
      repin_count: 15,
      images: { orig: { url: 'https://i.pinimg.com/originals/11/22/33/x.jpg', width: 800, height: 1200 } }
    }, '11111111111111');
    assert.equal(undated.pin_created_at, null);
    assert.equal(undated.age_days, null);
    assert.equal(undated.daily_velocity, 0);

    // linkless_only recall across lowercase/mixed-case organic vault & Pinterest self-links vs external domains
    assert.equal(evaluatePinGraphCandidateRules({ pin_id: '100100000001', repins: 600, domain: 'uploaded by user', destination_url: '' }, { linkless_only: true, min_repins: 500 }), true);
    assert.equal(evaluatePinGraphCandidateRules({ pin_id: '100100000002', repins: 600, domain: 'Uploaded by user', destination_url: '' }, { linkless_only: true, min_repins: 500 }), true);
    assert.equal(evaluatePinGraphCandidateRules({ pin_id: '100100000003', repins: 600, domain: 'organic', destination_url: '' }, { linkless_only: true, min_repins: 500 }), true);
    assert.equal(evaluatePinGraphCandidateRules({ pin_id: '100100000004', repins: 600, domain: 'pinterest.com', destination_url: 'https://www.pinterest.com/pin/100100000004/' }, { linkless_only: true, min_repins: 500 }), true);
    assert.equal(evaluatePinGraphCandidateRules({ pin_id: '100100000005', repins: 600, domain: 'example.com', destination_url: '' }, { linkless_only: true, min_repins: 500 }), false);
    assert.equal(evaluatePinGraphCandidateRules({ pin_id: '100100000006', repins: 600, domain: 'uploaded by user', destination_url: 'https://example.com/a' }, { linkless_only: true, min_repins: 500 }), false);

    // enrichCandidatesWithPinMetrics skips transient Pidgets errors & caps Stage 2 fallback calls
    let fallbackCount = 0;
    const enrichRes = await enrichCandidatesWithPinMetrics(
      '11111111111111',
      {},
      [
        { candidate_pin_id: '300000000001', saves: null, age_days: null, daily_velocity: 0 },
        { candidate_pin_id: '300000000002', saves: null, age_days: null, daily_velocity: 0 },
        { candidate_pin_id: '300000000003', saves: null, age_days: null, daily_velocity: 0 }
      ],
      {
        sql: async () => [],
        maxFallbackCalls: 1,
        fetchPinsBatchFromPidgets: async () => new Map([
          ['300000000001', { is_transient_error: true, is_missing: false }],
          ['300000000002', { is_transient_error: false, is_missing: true }],
          ['300000000003', { is_transient_error: false, is_missing: true }]
        ]),
        fetchPinDetails: async (id) => {
          fallbackCount += 1;
          return { id, repins: 55, saves: 60 };
        }
      }
    );
    assert.equal(fallbackCount, 1);
    assert.equal(enrichRes.enriched, 1);
  });

  it('scopes runAccountRelatedCrawler (@all, seed lookup, retention telemetry, and intersections) strictly by workspace_id', async () => {
    const accSql = createMockSql((q) => {
      if (q.includes('INNER JOIN competitor_seed_pins csp') && q.includes('SELECT DISTINCT cp.username')) {
        return [{ username: 'ws2_seed_creator' }];
      }
      if (q.includes('SELECT id, username, display_name') && q.includes('FROM competitor_profiles')) {
        return [{ id: 44, username: 'ws2_seed_creator', display_name: 'WS2 Seed Creator' }];
      }
      if (q.includes('SELECT pin_id') && q.includes('FROM competitor_seed_pins')) {
        return [{ pin_id: '1098245059167667976' }];
      }
      if (q.includes('AS total_nodes')) {
        return [{ total_nodes: 2, unique_candidates: 2, self_nodes: 1, rival_nodes: 1 }];
      }
      if (q.includes('AS multi_hit_hubs')) {
        return [{ multi_hit_hubs: 1 }];
      }
      return [];
    });

    const mockRelatedFetch = async () => new Response(
      JSON.stringify({ resource_response: { status: 'success', data: [] } }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );

    await runAccountRelatedCrawler(accSql, {
      env: { TARGET_ACCOUNT: 'all', WORKSPACE_ID: '2', MAX_PAGES: '1' },
      argv: ['node', 'account-related-crawler.mjs'],
      fetchImpl: mockRelatedFetch,
      skipDelay: true
    });

    const discoveryCall = accSql.calls.find(
      (c) => c.sql.includes('INNER JOIN competitor_seed_pins csp') && c.sql.includes('SELECT DISTINCT cp.username')
    );
    assert.ok(
      discoveryCall && discoveryCall.sql.includes('csp.workspace_id =') && discoveryCall.values.includes(2),
      '@all discovery join must scope competitor_seed_pins by csp.workspace_id = 2'
    );

    const seedLookupCall = accSql.calls.find(
      (c) => c.sql.includes('SELECT pin_id') && c.sql.includes('FROM competitor_seed_pins')
    );
    assert.ok(
      seedLookupCall && seedLookupCall.sql.includes('workspace_id =') && seedLookupCall.values.includes(2),
      'seed lookup must scope competitor_seed_pins by workspace_id = 2'
    );

    const retentionCall = accSql.calls.find((c) => c.sql.includes('AS total_nodes'));
    assert.ok(
      retentionCall && retentionCall.sql.includes('csp.workspace_id =') && retentionCall.values.includes(2),
      'retention telemetry query must scope competitor_seed_pins by csp.workspace_id = 2'
    );

    const intersectionsCall = accSql.calls.find((c) => c.sql.includes('AS multi_hit_hubs'));
    assert.ok(
      intersectionsCall && intersectionsCall.sql.includes('csp.workspace_id =') && intersectionsCall.values.includes(2),
      'multi-seed intersections query must scope competitor_seed_pins by csp.workspace_id = 2'
    );
  });
});

describe('10. Cloudflare Wake-Shield Worker, ShieldRateLimiter DO & Live Verifier Evaluators', () => {
  it('enforces SHIELD_PIN isolation, AUTH_MISCONFIGURED guard, proxy x-api-key overwrite, cooldownUntil, cold wake 503 JSON, KV & DO rate limits, HEAD /logout, and renderWakingHtml', async () => {
    _resetWakeShieldState();
    const env = {
      SHIELD_PIN: 'pin-only-1234',
      API_SECRET_KEY: 'real-origin-api-secret-xyz',
      INSTABOX_API_KEY: 'ibk_test_key_1234567890',
      INSTABOX_MACHINE_ID: 'm_test_machine'
    };

    // 1. SHIELD_PIN rejected in x-api-key and Authorization: Bearer
    const pinHeaderRes = await wakeShieldWorker.fetch(
      new Request('https://app.hymum.com/api/overview', { headers: { 'x-api-key': env.SHIELD_PIN } }),
      env,
      {}
    );
    assert.equal(pinHeaderRes.status, 401);
    assert.equal(pinHeaderRes.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(pinHeaderRes.headers.get('X-Frame-Options'), 'DENY');

    const pinBearerRes = await wakeShieldWorker.fetch(
      new Request('https://app.hymum.com/api/overview', { headers: { Authorization: `Bearer ${env.SHIELD_PIN}` } }),
      env,
      {}
    );
    assert.equal(pinBearerRes.status, 401);

    // 2. Reject SHIELD_PIN === API_SECRET_KEY fail-closed with 503 AUTH_MISCONFIGURED
    const sameSecretRes = await wakeShieldWorker.fetch(
      new Request('https://app.hymum.com/api/overview', { headers: { 'x-api-key': 'identical-secret-value' } }),
      { SHIELD_PIN: 'identical-secret-value', API_SECRET_KEY: 'identical-secret-value' },
      {}
    );
    assert.equal(sameSecretRes.status, 503);
    assert.equal((await sameSecretRes.json()).error, 'AUTH_MISCONFIGURED');

    // 3. Cookie-authenticated proxy overwrites x-api-key with API_SECRET_KEY; past cooldownUntil & cold wake 503 cancel bodies
    const validCookie = await issueShieldCookieToken(env.SHIELD_PIN);
    let capturedOriginApiKey = null;
    let cancelledBodies = 0;

    await withMockedGlobalFetch(async (reqOrUrl) => {
      const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl);
      if (req.url.includes('/api/overview')) {
        capturedOriginApiKey = req.headers.get('x-api-key');
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }, async () => {
      const proxyRes = await wakeShieldWorker.fetch(
        new Request('https://app.hymum.com/api/overview', {
          headers: { Cookie: `pae_shield_auth=${validCookie}`, 'x-api-key': 'spoofed-wrong-key' }
        }),
        env,
        {}
      );
      assert.equal(proxyRes.status, 200);
      assert.equal(capturedOriginApiKey, env.API_SECRET_KEY);
    });

    _resetWakeShieldState();
    await withMockedGlobalFetch(async (reqOrUrl) => {
      const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl);
      if (req.url.includes('/api/health')) {
        return { ok: false, status: 502, bodyUsed: false, body: { cancel: async () => { cancelledBodies += 1; } } };
      }
      if (req.url.includes('/v1/machines/m_test_machine') && req.method === 'GET') {
        return new Response(JSON.stringify({
          state: 'running',
          runtime: { ready: true },
          cooldownUntil: '2020-01-01T00:00:00.000Z'
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }, async () => {
      const wakeStatusRes = await wakeShieldWorker.fetch(
        new Request('https://app.hymum.com/api/shield-wake-status?meta=1', { headers: { 'x-api-key': env.API_SECRET_KEY } }),
        env,
        {}
      );
      assert.equal(wakeStatusRes.status, 200);
      const body = await wakeStatusRes.json();
      assert.equal(body.state, 'running');
      assert.equal(body.cooldownUntil, null);
      assert.ok(cancelledBodies >= 1);
    });

    _resetWakeShieldState();
    let discardedTunnelBody = 0;
    await withMockedGlobalFetch(async (reqOrUrl) => {
      const req = reqOrUrl instanceof Request ? reqOrUrl : new Request(reqOrUrl);
      if (req.url.includes('api.instabox.sh')) {
        return new Response(JSON.stringify({ id: 'op_1', state: 'resuming', phase: 'booting' }), { status: 202 });
      }
      return { ok: false, status: 502, headers: new Headers(), bodyUsed: false, body: { cancel: async () => { discardedTunnelBody += 1; } } };
    }, async () => {
      const coldApiRes = await wakeShieldWorker.fetch(
        new Request('https://app.hymum.com/api/keywords', { headers: { 'x-api-key': env.API_SECRET_KEY } }),
        env,
        {}
      );
      assert.equal(coldApiRes.status, 503);
      assert.ok(Number(coldApiRes.headers.get('Retry-After')) >= 1);
      assert.equal(coldApiRes.headers.get('X-Frame-Options'), 'DENY');
      const coldApiBody = await coldApiRes.json();
      assert.equal(coldApiBody.success, false);
      assert.equal(coldApiBody.error, 'INSTANCE_WAKING');
      assert.ok(discardedTunnelBody >= 1);
    });

    // 4. KV rate-limit lockout after 5 failed PIN attempts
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
    const lockedKvRes = await wakeShieldWorker.fetch(
      new Request('https://app.hymum.com/api/shield-auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.77' },
        body: JSON.stringify({ pin: env.SHIELD_PIN })
      }),
      kvEnv,
      {}
    );
    assert.equal(lockedKvRes.status, 429);
    assert.ok(kvStore.size >= 1);

    // 5. ShieldRateLimiter Durable Object unit & end-to-end Worker integration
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
    const initCheck = await (await doInstance.fetch(new Request('https://rate-limit.internal/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ipKey: '198.51.100.10', nowMs: t0, windowMs: 60_000, maxFailures: 3 })
    }))).json();
    assert.deepEqual(initCheck, { limited: false, retryAfterSec: 0, count: 0 });
    for (let i = 0; i < 3; i++) {
      await doInstance.fetch(new Request('https://rate-limit.internal/record', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ipKey: '198.51.100.10', nowMs: t0 + (i * 1000), windowMs: 60_000, maxFailures: 3 })
      }));
    }
    const doLocked = await (await doInstance.fetch(new Request('https://rate-limit.internal/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ipKey: '198.51.100.10', nowMs: t0 + 5000, windowMs: 60_000, maxFailures: 3 })
    }))).json();
    assert.equal(doLocked.limited, true);
    assert.equal(doLocked.count, 3);
    const afterWindow = await (await doInstance.fetch(new Request('https://rate-limit.internal/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ipKey: '198.51.100.10', nowMs: t0 + 65_000, windowMs: 60_000, maxFailures: 3 })
    }))).json();
    assert.equal(afterWindow.limited, false);

    _resetWakeShieldState();
    const doInstances = new Map();
    const doEnv = {
      SHIELD_PIN: 'distinct-pin-4455',
      API_SECRET_KEY: 'distinct-origin-secret-9988',
      SHIELD_RATE_LIMIT_DO: {
        idFromName: (name) => name,
        get: (id) => {
          if (!doInstances.has(id)) doInstances.set(id, new ShieldRateLimiter({ storage: makeMemoryStorage() }, {}));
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
    assert.equal((await wakeShieldWorker.fetch(
      new Request('https://app.hymum.com/api/shield-auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.55' },
        body: JSON.stringify({ pin: doEnv.SHIELD_PIN })
      }),
      doEnv,
      {}
    )).status, 429);

    await doInstances.get('198.51.100.55').fetch(new Request('https://rate-limit.internal/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ipKey: '198.51.100.55' })
    }));
    assert.equal((await wakeShieldWorker.fetch(
      new Request('https://app.hymum.com/api/shield-auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.55' },
        body: JSON.stringify({ pin: doEnv.SHIELD_PIN })
      }),
      doEnv,
      {}
    )).status, 200);

    // 6. HEAD /logout returns 200 with empty body and no Set-Cookie; renderWakingHtml clears secTimer
    const headLogoutRes = await wakeShieldWorker.fetch(
      new Request('https://app.hymum.com/logout', { method: 'HEAD' }),
      doEnv,
      {}
    );
    assert.equal(headLogoutRes.status, 200);
    assert.equal(headLogoutRes.headers.get('Set-Cookie'), null);
    assert.equal(await headLogoutRes.text(), '');

    const wakingHtml = renderWakingHtml({ errorCode: 'machine_cooldown', retryAfterSeconds: 240 });
    assert.ok(wakingHtml.includes('maxPollSec'));
    assert.ok(wakingHtml.includes('clearInterval(secTimer)'));
    _resetWakeShieldState();
  });

  it('evaluates live-readonly payloads and fails closed on empty/malformed/non-compliant PG_RO output', () => {
    assert.equal(evaluateCreatorsPayload({
      success: true,
      overview: { pins_tracked: 5000, combined_reach: 120000, total_impressions: 350000 },
      competitors: [{ username: 'chef1', monthly_reach: 120000 }]
    }).pass, true);

    assert.equal(evaluateDomainsPayload({
      success: true,
      domains: [{ domain: 'youtube.com', avg_velocity: 14.5 }]
    }).pass, true);

    assert.equal(evaluateWorkspaceSettingsPayload({
      success: true,
      workspace_id: 2,
      settings: { min_repin_count: 20, extraction_targets: { boards: { max_boards: 10 } } }
    }).pass, true);

    assert.equal(evaluateCookieWriteOnlyPayload({
      success: true,
      has_cookie: true,
      preview: '[CONFIGURED]',
      zone_routing_mode: 'two_zone_auth_plus_zero_cookie'
    }).pass, true);

    assert.equal(evaluateCookieWriteOnlyPayload({
      success: true,
      has_cookie: true,
      preview: '_pinterest_sess=leaked'
    }).pass, false);

    // evaluatePgReadOnlyPayload fail-closed checks
    assert.equal(evaluatePgReadOnlyPayload('').pass, false);
    assert.equal(evaluatePgReadOnlyPayload('').reason, 'MISSING_PG_RO_OUTPUT');
    assert.equal(evaluatePgReadOnlyPayload('{not-json').pass, false);
    assert.equal(evaluatePgReadOnlyPayload('{not-json').reason, 'INVALID_PG_RO_JSON');
    assert.equal(evaluatePgReadOnlyPayload(JSON.stringify({ unencrypted_cookies: 1, anchors_dropped: true })).pass, false);
    assert.equal(evaluatePgReadOnlyPayload(JSON.stringify({ unencrypted_cookies: 0, anchors_dropped: false })).pass, false);
    assert.equal(evaluatePgReadOnlyPayload(JSON.stringify({ unencrypted_cookies: 0, anchors_dropped: true })).pass, true);

    assert.equal(selectSecondaryWorkspaceId({ workspaces: [{ id: 1 }, { id: 3 }] }), 3);
    assert.equal(shaMatches('abcdef123456', 'abcdef1'), true);
    assert.equal(evaluateHtmlBudgetsAndSymbols({
      path: '/discover',
      html: '<div>Workspace Defaults</div>',
      maxBytes: 1024,
      forbiddenSymbols: ['settingsDrawerOpen'],
      requiredSubstrings: ['Workspace Defaults']
    }).pass, true);
  });
});

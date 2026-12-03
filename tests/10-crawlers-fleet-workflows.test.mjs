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
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';

import {
  DEFAULT_FLEET_WORKER_TOTAL,
  bootstrapUndiciKeepAliveDispatcher,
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
  parseCreatorFleetArgs,
  runCreatorFleetDispatch,
  runCreatorFleetConsolidate
} from '../scripts/creator-fleet.mjs';
import { matchesTargetBoard } from '../scripts/lib/creator-fleet-helpers.mjs';
import { runSingleAccountSwarm } from '../scripts/lib/creator-velocity-phase2.mjs';
import {
  VALID_NEWBORN_FLEET_MODES,
  parseNewbornFleetArgs
} from '../scripts/newborn-fleet.mjs';
import {
  DEEP_DNA_RECHECK_WINDOW_MS,
  hasCompleteStructuralDna,
  resolveKeywordMaxSerpTopN,
  resolveSerpCookieForKeyword,
  classifyInspectPinOutcome,
  inspectPinsConcurrently,
  flushToUnifiedPostgres
} from '../scripts/keyword-velocity-crawler.mjs';
import {
  isWatchlistFullSweepDue,
  loadWatchlistCreatorContext,
  stampWatchlistCreatorSweep,
  prehydrateCreatorCatalogWithPidgets,
  processCreatorCatalogPin,
  purgeDeadCreatorsImmediate,
  runPhase1ABatchPulse,
  runPhase1BWatchlistFullSweep,
  fetchTrackedCreatorPinsForWorker,
  runPhase2TrackedPinsHydration
} from '../scripts/creator-velocity-crawler.mjs';
import {
  crawlKeywordSERP
} from '../src/modules/keywords/serp-crawler.mjs';
import {
  prepareBatchIngestionPayload
} from '../src/modules/pins/ingest-normalizer.mjs';
import {
  reconcilePinMetricsAfterSnapshotDelete
} from '../src/modules/pins/snapshot-service.mjs';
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
import {
  pinterestFetch,
  setDefaultDispatcher,
  resolveDispatcherAndFetch,
  globalPinterestCircuitBreaker,
  globalPidgetsCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker,
  globalPinterestAimdController
} from '../src/core/pinterest/index.mjs';
import {
  PinterestCircuitBreaker,
  getDefaultDispatcher
} from '../src/core/pinterest/client.mjs';
import {
  NewbornCookieRouter,
  fetchRelatedModulesWithZoneA
} from '../src/modules/newborn/cookie-router.mjs';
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
        if (cursor === '') return [{ pin_id: '1001', gains_5d: 10 }, { pin_id: '1002', gains_5d: 10 }];
        if (cursor === '1002') return [{ pin_id: '1003', gains_5d: 10 }];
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

  it('bootstraps per-origin Undici Pool dispatchers (widgets:8, www:12, trends:4, api:4) with clean close() and preserves startInstaBoxActivityLease', async () => {
    assert.equal(typeof startInstaBoxActivityLease, 'function');

    let registeredDispatcher = null;
    const dispatcher = await bootstrapUndiciKeepAliveDispatcher((d) => {
      registeredDispatcher = d;
    });

    try {
      assert.ok(dispatcher, 'bootstrapUndiciKeepAliveDispatcher must return a multi-origin dispatcher');
      assert.equal(registeredDispatcher, dispatcher, 'setDefaultDispatcher callback must receive the dispatcher');
      assert.ok(dispatcher.pools instanceof Map, 'dispatcher.pools must be a Map of per-origin Undici Pools');

      const expectedLimits = {
        'https://widgets.pinterest.com': 8,
        'https://www.pinterest.com': 12,
        'https://trends.pinterest.com': 4,
        'https://api.pinterest.com': 4
      };

      for (const [origin, expectedConn] of Object.entries(expectedLimits)) {
        const pool = dispatcher.pools.get(origin);
        assert.ok(pool, `Expected Undici Pool for ${origin}`);
        assert.equal(
          dispatcher.getDispatcherForOrigin(`${origin}/resource/Test/`),
          pool,
          `getDispatcherForOrigin must return dedicated pool for ${origin}`
        );
        if (dispatcher.originLimits) {
          assert.equal(
            dispatcher.originLimits[origin],
            expectedConn,
            `Expected origin limit ${expectedConn} for ${origin}`
          );
        }
      }

      const fallbackDisp = dispatcher.getDispatcherForOrigin('https://example.com/health');
      assert.ok(fallbackDisp, 'External origins must resolve to fallback dispatcher');
      assert.notEqual(fallbackDisp, dispatcher.pools.get('https://www.pinterest.com'));
      assert.equal(typeof dispatcher.dispatch, 'function');
      assert.equal(typeof dispatcher.close, 'function');
    } finally {
      await dispatcher?.close?.();
    }
  });

  it('executes live undici@8 Pool/Agent requests across pinterestFetch, NewbornCookieRouter, fetchRelatedModulesWithZoneA, and fetchWithRetry without ABI errors and clears default dispatcher on teardown', async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: true,
        path: req.url,
        resource_response: { status: 'success', data: [{ id: '123456789012345' }] }
      }));
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });

    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const liveBreaker = new PinterestCircuitBreaker({ failureThreshold: 5, resetTimeoutMs: 60_000 });

    try {
      globalPinterestCircuitBreaker.reset();
      globalPidgetsCircuitBreaker.reset();
      globalTrendsCircuitBreaker.reset();
      globalPinterestApiCircuitBreaker.reset();
      globalPinterestAimdController.reset();

      await runFleetLifecycle(
        'undici8-live-compat',
        async ({ dispatcher }) => {
          assert.ok(dispatcher, 'runFleetLifecycle must bootstrap real Undici dispatcher');
          assert.equal(getDefaultDispatcher(), dispatcher, 'Default dispatcher must remain active during fleet run');

          const resolvedDefault = resolveDispatcherAndFetch(`${baseUrl}/resolved-default`);
          assert.equal(typeof resolvedDefault.fetchFn, 'function');
          assert.ok(resolvedDefault.effectiveDispatcher, 'resolveDispatcherAndFetch must expose active Undici dispatcher');

          const resolvedExplicit = resolveDispatcherAndFetch(`${baseUrl}/resolved-explicit`, { dispatcher });
          assert.equal(typeof resolvedExplicit.fetchFn, 'function');
          assert.ok(resolvedExplicit.effectiveDispatcher);

          // 1. pinterestFetch over live undici@8 dispatcher
          const pfRes = await pinterestFetch(`${baseUrl}/pinterest-fetch`, {
            circuitBreaker: liveBreaker
          });
          assert.equal(pfRes.status, 200);
          const pfBody = await pfRes.json();
          assert.equal(pfBody.path, '/pinterest-fetch');

          // 2. NewbornCookieRouter.requestJson over live undici@8 dispatcher
          const router = new NewbornCookieRouter({
            rawCookie: '',
            discoveryBreaker: liveBreaker
          });
          const routerRes = await router.requestJson(`${baseUrl}/router-json`, {
            endpointKey: 'pin_resource'
          });
          assert.equal(routerRes.ok, true);
          assert.equal(routerRes.status, 200);
          assert.equal(routerRes.data?.path, '/router-json');

          // 3. fetchRelatedModulesWithZoneA over live undici@8 dispatcher
          const relatedRes = await fetchRelatedModulesWithZoneA(`${baseUrl}/related-zone-a`, {
            rawCookie: '',
            circuitBreaker: liveBreaker
          });
          assert.equal(relatedRes.ok, true);
          assert.equal(relatedRes.status, 200);
          assert.equal(relatedRes.data?.path, '/related-zone-a');

          // 4. cluster-intelligence fetchWithRetry over live undici@8 dispatcher (both default & explicit)
          const retryResDefault = await fetchWithRetry(`${baseUrl}/cluster-retry-default`, {}, 1, {
            circuitBreaker: liveBreaker,
            sleepImpl: async () => {}
          });
          assert.equal(retryResDefault?.path, '/cluster-retry-default');

          const retryResExplicit = await fetchWithRetry(`${baseUrl}/cluster-retry-explicit`, {}, 1, {
            circuitBreaker: liveBreaker,
            dispatcher,
            sleepImpl: async () => {}
          });
          assert.equal(retryResExplicit?.path, '/cluster-retry-explicit');
        },
        {
          requireDb: false,
          loadEnv: false,
          setDefaultDispatcher,
          lease: { stop: async () => {} },
          registerSignalHandlers: false,
          skipStartupJitter: true
        }
      );

      assert.equal(getDefaultDispatcher(), null, 'runFleetLifecycle teardown must clear getDefaultDispatcher() back to null');
    } finally {
      setDefaultDispatcher(null);
      await new Promise((resolve) => server.close(() => resolve()));
      globalPinterestCircuitBreaker.reset();
      globalPidgetsCircuitBreaker.reset();
      globalTrendsCircuitBreaker.reset();
      globalPinterestApiCircuitBreaker.reset();
      globalPinterestAimdController.reset();
    }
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
        if (q.includes('AS max_top_n')) return [{ max_top_n: 35 }];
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

  it('evaluates hasCompleteStructuralDna without requiring image_signature and enforces 14-day metadata.deep_dna_checked_at cooldown', () => {
    assert.equal(DEEP_DNA_RECHECK_WINDOW_MS, 14 * 24 * 60 * 60 * 1000);
    const nowMs = Date.parse('2026-11-20T12:00:00Z');

    // Pin with created_at_pinterest + visual_annotations and NO image_signature must pass
    assert.equal(
      hasCompleteStructuralDna({
        pin_id: '77700011122233',
        is_hydrated: true,
        created_at_pinterest: '2026-11-01T10:00:00Z',
        visual_annotations: ['boho kitchen'],
        metadata: {}
      }, nowMs),
      true,
      'hasCompleteStructuralDna must NOT require image_signature when annotations + created_at exist'
    );

    // Legitimately annotationless pin with fresh (<14d) metadata.deep_dna_checked_at and NO image_signature must pass
    assert.equal(
      hasCompleteStructuralDna({
        pin_id: '77700011122234',
        is_hydrated: true,
        created_at_pinterest: '2026-11-01T10:00:00Z',
        visual_annotations: [],
        metadata: {
          deep_dna_checked_at: new Date(nowMs - (5 * 86_400_000)).toISOString()
        }
      }, nowMs),
      true,
      'Annotationless pin within 14-day metadata.deep_dna_checked_at cooldown must pass'
    );

    // Annotationless pin with stale (>=14d) metadata.deep_dna_checked_at must re-check
    assert.equal(
      hasCompleteStructuralDna({
        pin_id: '77700011122235',
        is_hydrated: true,
        created_at_pinterest: '2026-11-01T10:00:00Z',
        visual_annotations: [],
        metadata: {
          deep_dna_checked_at: new Date(nowMs - (15 * 86_400_000)).toISOString()
        }
      }, nowMs),
      false,
      'Annotationless pin past 14-day cooldown must return false'
    );

    // Annotationless pin with no deep_dna_checked_at, unhydrated stub, or missing created_at must return false
    assert.equal(
      hasCompleteStructuralDna({
        pin_id: '77700011122236',
        is_hydrated: true,
        created_at_pinterest: '2026-11-01T10:00:00Z',
        visual_annotations: [],
        metadata: {}
      }, nowMs),
      false
    );
    assert.equal(
      hasCompleteStructuralDna({
        pin_id: '77700011122237',
        is_hydrated: false,
        created_at_pinterest: '2026-11-01T10:00:00Z',
        visual_annotations: ['pasta'],
        metadata: {}
      }, nowMs),
      false
    );
    assert.equal(
      hasCompleteStructuralDna({
        pin_id: '77700011122238',
        is_hydrated: true,
        creation_method: 'unhydrated_stub',
        created_at_pinterest: '2026-11-01T10:00:00Z',
        visual_annotations: ['pasta'],
        metadata: {}
      }, nowMs),
      false
    );
    assert.equal(
      hasCompleteStructuralDna({
        pin_id: '77700011122239',
        is_hydrated: true,
        created_at_pinterest: null,
        visual_annotations: ['pasta'],
        metadata: {}
      }, nowMs),
      false
    );
  });

  it('loads creator watchlist context, enforces cluster-intelligence 403 single-cancel, undated age, linkless_only recall, and Stage 2 fallback caps', async () => {
    const sql = createMockSql((q) => {
      if (q.includes('workspace_watchlist')) {
        return [{
          username: 'topchef',
          workspace_id: 2,
          sweep_mode: 'full_sweep',
          is_paused: false,
          last_swept_at: null,
          next_sweep_at: null,
          watchlist_sweep_interval_days: 14,
          is_full_sweep_due: true
        }];
      }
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
    assert.equal(ctx.modeMap.get('topchef'), 'full_sweep');
    assert.equal(ctx.workspaceMap.get('topchef'), 2);
    assert.equal(ctx.fullSweepDueMap.get('topchef')?.length, 1);
    assert.equal(ctx.fullSweepDueMap.get('topchef')?.[0]?.watchlist_sweep_interval_days, 14);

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

  it('recovers cluster-intelligence fetchWithRetry HALF_OPEN probes cleanly on HTTP 503, HTTP 404, and mid-flight AbortController.abort() without deadlocking', async () => {
    try {
      globalPinterestCircuitBreaker.reset();
      globalPidgetsCircuitBreaker.reset();
      globalTrendsCircuitBreaker.reset();
      globalPinterestApiCircuitBreaker.reset();
      globalPinterestAimdController.reset();

      const targetUrl = 'https://www.pinterest.com/resource/RelatedModulesResource/get/';

      // 1. HTTP 503 during HALF_OPEN probe -> re-opens breaker, clears probeInFlight, allows next probe after cooldown
      const breaker503 = new PinterestCircuitBreaker({
        failureThreshold: 1,
        baseCooldownMs: 5_000,
        resetTimeoutMs: 5_000,
        jitterRatio: 0
      });
      breaker503.trip('HTTP 429', Date.now() - 10_000);
      await assert.rejects(
        () => fetchWithRetry(targetUrl, {}, 1, {
          circuitBreaker: breaker503,
          sleepImpl: async () => {},
          fetchImpl: async () => new Response('Service Unavailable', { status: 503 })
        })
      );
      assert.equal(breaker503.probeInFlight, false, 'HTTP 503 in HALF_OPEN must clear probeInFlight');
      assert.equal(breaker503.state, 'OPEN');
      assert.equal(
        breaker503.canExecute(Date.now() + 600_000),
        true,
        'Breaker must allow subsequent HALF_OPEN probe after cooldown (never permanently deadlocked)'
      );

      // 2. HTTP 404 during HALF_OPEN probe -> closes breaker immediately on 1st attempt with zero retry sleep
      const breaker404 = new PinterestCircuitBreaker({
        failureThreshold: 1,
        baseCooldownMs: 5_000,
        resetTimeoutMs: 5_000,
        jitterRatio: 0
      });
      breaker404.trip('HTTP 429', Date.now() - 10_000);
      let attempts404 = 0;
      await assert.rejects(
        () => fetchWithRetry(targetUrl, {}, 3, {
          circuitBreaker: breaker404,
          sleepImpl: async () => { throw new Error('HTTP 404 must not sleep/retry'); },
          fetchImpl: async () => {
            attempts404 += 1;
            return new Response('Not Found', { status: 404, statusText: 'Not Found' });
          }
        }),
        /HTTP error 404/
      );
      assert.equal(attempts404, 1, 'HTTP 404 must fail fast on attempt 1');
      assert.equal(breaker404.probeInFlight, false, 'HTTP 404 in HALF_OPEN must clear probeInFlight');
      assert.equal(breaker404.state, 'CLOSED', 'HTTP 404 is healthy reachability and must close HALF_OPEN breaker');
      assert.equal(breaker404.canExecute(), true);

      // 3. Mid-flight AbortController.abort() during HALF_OPEN probe -> releases probe without tripping or deadlocking
      const breakerAbort = new PinterestCircuitBreaker({
        failureThreshold: 1,
        baseCooldownMs: 5_000,
        resetTimeoutMs: 5_000,
        jitterRatio: 0
      });
      breakerAbort.trip('HTTP 429', Date.now() - 10_000);
      const ac = new AbortController();
      const pendingAbort = fetchWithRetry(targetUrl, {}, 2, {
        circuitBreaker: breakerAbort,
        signal: ac.signal,
        sleepImpl: async () => {},
        fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
          const onAbort = () => reject(new DOMException('Caller aborted probe', 'AbortError'));
          if (init?.signal?.aborted) return onAbort();
          init?.signal?.addEventListener('abort', onAbort, { once: true });
        })
      });
      await new Promise((r) => setTimeout(r, 15));
      ac.abort();
      await assert.rejects(pendingAbort, (err) => err?.name === 'AbortError');
      assert.equal(breakerAbort.probeInFlight, false, 'Mid-flight AbortError must release HALF_OPEN probeInFlight');
      assert.equal(breakerAbort.canExecute(), true, 'Subsequent canExecute() after aborted probe must return true');
    } finally {
      globalPinterestCircuitBreaker.reset();
      globalPidgetsCircuitBreaker.reset();
      globalTrendsCircuitBreaker.reset();
      globalPinterestApiCircuitBreaker.reset();
      globalPinterestAimdController.reset();
    }
  });

  it('preserves hydrated 0->12/8 organic velocity & repin deltas, suppresses unhydrated 0->12/8, and guards root_age_verified across processCreatorCatalogPin and crawlKeywordSERP', async () => {
    const nowMs = Date.now();
    const yesterdayIso = new Date(nowMs - 86_400_000).toISOString();
    const yesterdayDate = yesterdayIso.slice(0, 10);
    const threeDaysAgoIso = new Date(nowMs - (3 * 86_400_000)).toISOString();

    try {
      globalPinterestCircuitBreaker.reset();
      globalPidgetsCircuitBreaker.reset();
      globalTrendsCircuitBreaker.reset();
      globalPinterestApiCircuitBreaker.reset();
      globalPinterestAimdController.reset();

      // 1. processCreatorCatalogPin: Hydrated Day-1 0/0 -> Day-2 12/8 via Pidgets preserves velocity=12 & delta_repins=8, keeps root_age_verified=false
      const hydratedCollectors = { refreshedPins: [], masterPinsToSync: [] };
      const pidgetsHydrated = new Map([
        ['96000000000001', { pin_id: '96000000000001', saves: 12, repins: 8, has_explicit_saves: true, has_explicit_repins: true }]
      ]);
      const resHydrated = await processCreatorCatalogPin(
        {
          pin_id: '96000000000001',
          saves: 0,
          repins: 0,
          is_hydrated: true,
          last_updated_at: yesterdayIso,
          last_scraped_at: yesterdayIso,
          created_at_pinterest: threeDaysAgoIso,
          visual_annotations: ['Organic Pasta'],
          metadata: {}
        },
        {
          fallbackUsername: 'testcreator',
          useFreshnessGate: false,
          pidgetsMap: pidgetsHydrated,
          nowMs
        },
        hydratedCollectors
      );
      assert.equal(resHydrated.refreshed, true);
      assert.equal(resHydrated.usedPidgets, true);
      assert.equal(hydratedCollectors.refreshedPins[0]?.velocity, 12, 'Hydrated Day-1 0->12 must preserve velocity === 12');
      assert.equal(hydratedCollectors.refreshedPins[0]?.delta_repins, 8, 'Hydrated Day-1 0->8 must preserve delta_repins === 8');
      assert.equal(hydratedCollectors.masterPinsToSync[0]?.daily_repin_velocity, 8);
      const pidgetsPrepared = prepareBatchIngestionPayload(hydratedCollectors.masterPinsToSync, { pillar: 'creator' });
      assert.equal(
        pidgetsPrepared.rows[0]?.root_age_verified,
        false,
        'Shallow Pidgets creator refresh must keep root_age_verified === false'
      );

      // 2. processCreatorCatalogPin: Unhydrated Day-1 0/0 (is_hydrated: false) -> Day-2 12/8 suppresses BOTH velocity & repins to 0
      const unhydratedCollectors = { refreshedPins: [], masterPinsToSync: [] };
      const pidgetsUnhydrated = new Map([
        ['96000000000002', { pin_id: '96000000000002', saves: 12, repins: 8, has_explicit_saves: true, has_explicit_repins: true }]
      ]);
      const resUnhydrated = await processCreatorCatalogPin(
        {
          pin_id: '96000000000002',
          saves: 0,
          repins: 0,
          is_hydrated: false,
          last_updated_at: yesterdayIso,
          last_scraped_at: yesterdayIso,
          created_at_pinterest: threeDaysAgoIso,
          visual_annotations: ['Organic Pasta'],
          metadata: {}
        },
        {
          fallbackUsername: 'testcreator',
          useFreshnessGate: false,
          pidgetsMap: pidgetsUnhydrated,
          nowMs
        },
        unhydratedCollectors
      );
      assert.equal(resUnhydrated.refreshed, true);
      assert.equal(unhydratedCollectors.refreshedPins[0]?.velocity, 0, 'Unhydrated Day-1 0->12 must suppress velocity to 0');
      assert.equal(unhydratedCollectors.refreshedPins[0]?.delta_repins, 0, 'Unhydrated Day-1 0->8 must suppress delta_repins to 0');
      assert.equal(unhydratedCollectors.masterPinsToSync[0]?.daily_repin_velocity, 0);

      // 3. processCreatorCatalogPin: Deep PinResource/get (is_repin: false) forwards root_age_verified: true
      const deepCollectors = { refreshedPins: [], masterPinsToSync: [] };
      const resDeep = await processCreatorCatalogPin(
        {
          pin_id: '96000000000003',
          saves: 0,
          repins: 0,
          is_hydrated: true,
          last_updated_at: yesterdayIso,
          last_scraped_at: yesterdayIso,
          created_at_pinterest: null,
          visual_annotations: [],
          metadata: {}
        },
        {
          fallbackUsername: 'testcreator',
          useFreshnessGate: false,
          fetchPinFromPinResourceFn: async () => ({
            pin_id: '96000000000003',
            saves: 12,
            repins: 8,
            has_explicit_saves: true,
            has_explicit_repins: true,
            created_at: threeDaysAgoIso,
            is_repin: false,
            has_explicit_repin_flag: true,
            root_pin_id: '96000000000003',
            root_age_verified: true,
            visual_annotations: ['Organic Pasta']
          }),
          nowMs
        },
        deepCollectors
      );
      assert.equal(resDeep.refreshed, true);
      assert.equal(resDeep.usedPidgets, false);
      assert.equal(deepCollectors.refreshedPins[0]?.velocity, 12);
      assert.equal(deepCollectors.refreshedPins[0]?.delta_repins, 8);
      assert.equal(deepCollectors.masterPinsToSync[0]?.daily_repin_velocity, 8);
      assert.equal(deepCollectors.masterPinsToSync[0]?.root_age_verified, true);
      const deepPrepared = prepareBatchIngestionPayload(deepCollectors.masterPinsToSync, { pillar: 'creator' });
      assert.equal(
        deepPrepared.rows[0]?.root_age_verified,
        true,
        'Deep PinResource/get with is_repin: false must persist root_age_verified === true'
      );

      // 4. crawlKeywordSERP: verifies hydrated 0->12/8 vs unhydrated 0->12/8 and PinResource root_age_verified=true vs shallow Pidgets/SERP root_age_verified=false
      const serpSql = createMockSql((q) => {
        if (q.includes('UPDATE tracked_keywords') && q.includes('RETURNING id')) {
          return [{ id: 707 }];
        }
        if (q.includes('FROM tracked_keywords WHERE id =')) {
          return [{
            id: 707,
            keyword: 'organic pasta',
            target_pin_count: 10,
            crawl_pages_limit: 1,
            is_active: true,
            metadata: {}
          }];
        }
        if (q.includes('FROM pins_daily_metrics')) {
          return [
            { pin_id: '95000000000001', snapshot_date: yesterdayDate, save_count: 0, repin_count: 0, is_hydrated: true },
            { pin_id: '95000000000002', snapshot_date: yesterdayDate, save_count: 0, repin_count: 0, is_hydrated: false },
            { pin_id: '95000000000003', snapshot_date: yesterdayDate, save_count: 0, repin_count: 0, is_hydrated: true }
          ];
        }
        if (q.includes('FROM universal_master_pins') && q.includes('WHERE pin_id = ANY')) {
          return [
            {
              pin_id: '95000000000001',
              save_count: 0,
              repin_count: 0,
              created_at_pinterest: threeDaysAgoIso,
              is_hydrated: true,
              visual_annotations: ['Organic Pasta'],
              root_age_verified: false,
              metadata: {}
            },
            {
              pin_id: '95000000000004',
              save_count: 20,
              repin_count: 5,
              created_at_pinterest: threeDaysAgoIso,
              is_hydrated: true,
              visual_annotations: ['Organic Pasta'],
              root_age_verified: false,
              metadata: {}
            },
            {
              pin_id: '95000000000005',
              save_count: 30,
              repin_count: 6,
              created_at_pinterest: threeDaysAgoIso,
              is_hydrated: true,
              visual_annotations: ['Organic Pasta'],
              root_age_verified: false,
              metadata: {}
            },
            {
              pin_id: '95000000000006',
              save_count: 40,
              repin_count: 7,
              created_at_pinterest: threeDaysAgoIso,
              is_hydrated: true,
              visual_annotations: ['Organic Pasta'],
              root_age_verified: false,
              metadata: {}
            },
            {
              pin_id: '95000000000007',
              save_count: 50,
              repin_count: 8,
              created_at_pinterest: threeDaysAgoIso,
              is_hydrated: true,
              visual_annotations: ['Organic Pasta'],
              root_age_verified: false,
              metadata: {}
            }
          ];
        }
        if (q.includes('INSERT INTO universal_master_pins')) {
          return [
            { pin_id: '95000000000001', is_inserted: false },
            { pin_id: '95000000000002', is_inserted: false },
            { pin_id: '95000000000003', is_inserted: true },
            { pin_id: '95000000000004', is_inserted: false },
            { pin_id: '95000000000005', is_inserted: false },
            { pin_id: '95000000000006', is_inserted: false },
            { pin_id: '95000000000007', is_inserted: false }
          ];
        }
        return [];
      });

      const makeShallowSerpPin = (id, title) => ({
        id,
        type: 'pin',
        title,
        description: title,
        images: { '736x': { url: `https://i.pinimg.com/736x/aa/bb/cc/${id}.jpg`, width: 736, height: 1104 } },
        pinner: { username: 'serpchef' }
      });

      const serpMockFetch = createMockFetchRouter([
        {
          match: /BaseSearchResource\/get/i,
          json: {
            resource_response: {
              data: {
                results: [
                  makeShallowSerpPin('95000000000001', 'Hydrated Pidgets Pasta'),
                  makeShallowSerpPin('95000000000002', 'Unhydrated Deep Pasta'),
                  makeShallowSerpPin('95000000000003', 'Hydrated Deep Pasta'),
                  makeShallowSerpPin('95000000000004', 'Shallow Grid Pasta 4'),
                  makeShallowSerpPin('95000000000005', 'Shallow Grid Pasta 5'),
                  makeShallowSerpPin('95000000000006', 'Shallow Grid Pasta 6'),
                  makeShallowSerpPin('95000000000007', 'Shallow Grid Pasta 7')
                ]
              }
            }
          }
        },
        {
          match: /widgets\.pinterest\.com\/v3\/pidgets\/pins\/info/i,
          json: {
            status: 'success',
            data: [
              { id: '95000000000001', repin_count: 8, aggregated_pin_data: { aggregated_stats: { saves: 12 } } },
              { id: '95000000000002', repin_count: 8, aggregated_pin_data: { aggregated_stats: { saves: 12 } } },
              { id: '95000000000003', repin_count: 8, aggregated_pin_data: { aggregated_stats: { saves: 12 } } },
              { id: '95000000000004', repin_count: 5, aggregated_pin_data: { aggregated_stats: { saves: 22 } } },
              { id: '95000000000005', repin_count: 6, aggregated_pin_data: { aggregated_stats: { saves: 32 } } },
              { id: '95000000000006', repin_count: 7, aggregated_pin_data: { aggregated_stats: { saves: 42 } } },
              { id: '95000000000007', repin_count: 8, aggregated_pin_data: { aggregated_stats: { saves: 52 } } }
            ]
          }
        },
        {
          match: /PinResource\/get/i,
          handler: async (url) => {
            const matchId = decodeURIComponent(url).match(/"id"\s*:\s*"(\d+)"/);
            const pid = matchId ? matchId[1] : '95000000000003';
            return new Response(JSON.stringify({
              resource_response: {
                data: {
                  id: pid,
                  title: `Deep Hydrated ${pid}`,
                  created_at: threeDaysAgoIso,
                  is_repin: false,
                  repin_count: 8,
                  aggregated_pin_data: { aggregated_stats: { saves: 12 } },
                  pinner: { username: 'origchef' },
                  pin_join: { visual_annotation: ['Organic Pasta'] }
                }
              }
            }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
        }
      ]);

      await withMockedGlobalFetch(serpMockFetch, async () => {
        const crawlRes = await crawlKeywordSERP(serpSql, 707, {
          force: true,
          max_serp_pins: 10,
          crawl_pages: 1,
          disableGlobalCookieFallback: true,
          workspaceId: 1
        });
        assert.equal(crawlRes.success, true);
      });

      const umpIngestCall = serpSql.calls.find((c) => c.sql.includes('INSERT INTO universal_master_pins'));
      assert.ok(umpIngestCall, 'crawlKeywordSERP must persist crawled pins via ingestPinsBatch');
      const ingestedRows = JSON.parse(String(umpIngestCall.values[0]));
      const bySerpId = new Map(ingestedRows.map((r) => [r.pin_id, r]));

      // Pin 1 (hydrated Day-1 0/0, Pidgets-only): velocity=12, delta_repins_24h=8, daily_repin_velocity=8, root_age_verified=false
      assert.equal(bySerpId.get('95000000000001')?.daily_save_velocity, 12);
      assert.equal(bySerpId.get('95000000000001')?.delta_repins_24h, 8);
      assert.equal(bySerpId.get('95000000000001')?.daily_repin_velocity, 8);
      assert.equal(bySerpId.get('95000000000001')?.root_age_verified, false);

      // Pin 2 (unhydrated Day-1 0/0, deep PinResource is_repin=false): velocity=0, delta_repins_24h=0, daily_repin_velocity=0, root_age_verified=true
      assert.equal(bySerpId.get('95000000000002')?.daily_save_velocity, 0);
      assert.equal(bySerpId.get('95000000000002')?.delta_repins_24h, 0);
      assert.equal(bySerpId.get('95000000000002')?.daily_repin_velocity, 0);
      assert.equal(bySerpId.get('95000000000002')?.root_age_verified, true);

      // Pin 3 (hydrated Day-1 0/0, deep PinResource is_repin=false): velocity=12, delta_repins_24h=8, daily_repin_velocity=8, root_age_verified=true
      assert.equal(bySerpId.get('95000000000003')?.daily_save_velocity, 12);
      assert.equal(bySerpId.get('95000000000003')?.delta_repins_24h, 8);
      assert.equal(bySerpId.get('95000000000003')?.daily_repin_velocity, 8);
      assert.equal(bySerpId.get('95000000000003')?.root_age_verified, true);

      // Pins 4 & 5 (shallow SERP/Pidgets grid items): root_age_verified=false
      assert.equal(bySerpId.get('95000000000004')?.root_age_verified, false);
      assert.equal(bySerpId.get('95000000000005')?.root_age_verified, false);
    } finally {
      globalPinterestCircuitBreaker.reset();
      globalPidgetsCircuitBreaker.reset();
      globalTrendsCircuitBreaker.reset();
      globalPinterestApiCircuitBreaker.reset();
      globalPinterestAimdController.reset();
    }
  });

  it('propagates newborn (<=14d) 3-snapshot rolling gains (0->35->35 => gains_5d=35) across refreshRollingWindowGainsBatch, flushToUnifiedPostgres, and reconcilePinMetricsAfterSnapshotDelete', async () => {
    const newbornCreatedAt = '2026-11-14T00:00:00Z';

    // 1. refreshRollingWindowGainsBatch: created_at_pinterest from UMP attached only to snaps[0] -> persists gains_5d === 35
    const fleetSql = createMockSql((q, vals) => {
      if (/SELECT pin_id, created_at_pinterest[\s\S]*FROM universal_master_pins/i.test(q)) {
        if (vals[0] === '') {
          return [{
            pin_id: '97000000000001',
            created_at_pinterest: newbornCreatedAt,
            gains_5d: null,
            gains_7d: null,
            gains_10d: null,
            gains_15d: null,
            delta_repins_24h: null,
            daily_repin_velocity: 0
          }];
        }
        return [];
      }
      if (/FROM pins_daily_metrics/i.test(q)) {
        return [
          { pin_id: '97000000000001', recorded_date: '2026-11-20', save_count: 35, repin_count: 8, daily_save_velocity: 0, is_hydrated: true },
          { pin_id: '97000000000001', recorded_date: '2026-11-16', save_count: 35, repin_count: 6, daily_save_velocity: 35, is_hydrated: true },
          { pin_id: '97000000000001', recorded_date: '2026-11-15', save_count: 0, repin_count: 0, daily_save_velocity: 0, is_hydrated: true }
        ];
      }
      return [];
    });

    const fleetUpdated = await refreshRollingWindowGainsBatch(fleetSql, { nowUtc: '2026-11-20T12:00:00Z' });
    assert.equal(fleetUpdated, 1);
    const fleetUpdateCall = fleetSql.calls.find((c) => /UPDATE universal_master_pins ump/i.test(c.sql));
    assert.ok(fleetUpdateCall, 'refreshRollingWindowGainsBatch must persist updated rolling gains to universal_master_pins');
    const fleetChunk = JSON.parse(String(fleetUpdateCall.values[0]));
    assert.equal(fleetChunk[0]?.pin_id, '97000000000001');
    assert.equal(fleetChunk[0]?.gains_5d, 35, 'refreshRollingWindowGainsBatch must persist gains_5d === 35 for newborn 0->35->35');

    // 2. flushToUnifiedPostgres: passes gains_5d === 35 into ingestPinsBatch when created_at_pinterest is only on currentSnap
    const flushSql = createMockSql((q) => {
      if (/FROM pins_daily_metrics/i.test(q)) {
        return [
          { pin_id: '97000000000002', snapshot_date: '2026-11-16', save_count: 35, repin_count: 6, daily_save_velocity: 35, daily_repin_velocity: 6, is_hydrated: true },
          { pin_id: '97000000000002', snapshot_date: '2026-11-15', save_count: 0, repin_count: 0, daily_save_velocity: 0, daily_repin_velocity: 0, is_hydrated: true }
        ];
      }
      if (/INSERT INTO universal_master_pins/i.test(q)) {
        return [{ pin_id: '97000000000002', is_inserted: false }];
      }
      return [];
    });

    const enrichedPin = {
      pin_id: '97000000000002',
      keyword_id: 808,
      rank_position: 1,
      title: 'Newborn Garlic Pasta',
      save_count: 35,
      repin_count: 8,
      has_explicit_saves: true,
      has_explicit_repins: true,
      is_hydrated: true,
      was_live_scraped: true,
      created_at_pinterest: newbornCreatedAt,
      visual_annotations: ['Garlic Pasta'],
      metadata: {}
    };
    const kwRow = { id: 808, keyword: 'newborn garlic pasta' };
    await flushToUnifiedPostgres([enrichedPin], kwRow, null, {
      sql: flushSql,
      todayUtcIso: '2026-11-20'
    });
    const flushIngestCall = flushSql.calls.find((c) => /INSERT INTO universal_master_pins/i.test(c.sql));
    assert.ok(flushIngestCall, 'flushToUnifiedPostgres must delegate to ingestPinsBatch');
    const flushRows = JSON.parse(String(flushIngestCall.values[0]));
    assert.equal(flushRows[0]?.pin_id, '97000000000002');
    assert.equal(flushRows[0]?.gains_5d, 35, 'flushToUnifiedPostgres must pass gains_5d === 35 into ingestPinsBatch');

    // 3. reconcilePinMetricsAfterSnapshotDelete: computes daily_save_velocity === 35 on Day 1 and gains_5d === 35 on universal_master_pins
    const reconcileSql = createMockSql((q) => {
      if (/FROM pins_daily_metrics/i.test(q)) {
        return [
          {
            recorded_date: '2026-11-20',
            is_hydrated: true,
            save_count: 35,
            repin_count: 8,
            comment_count: 0,
            share_count: 0,
            daily_save_velocity: 0,
            daily_repin_velocity: 0,
            created_at_pinterest: newbornCreatedAt
          },
          {
            recorded_date: '2026-11-16',
            is_hydrated: true,
            save_count: 35,
            repin_count: 6,
            comment_count: 0,
            share_count: 0,
            daily_save_velocity: 0,
            daily_repin_velocity: 0,
            created_at_pinterest: null
          },
          {
            recorded_date: '2026-11-15',
            is_hydrated: true,
            save_count: 0,
            repin_count: 0,
            comment_count: 0,
            share_count: 0,
            daily_save_velocity: 0,
            daily_repin_velocity: 0,
            created_at_pinterest: null
          }
        ];
      }
      return [];
    });

    await reconcilePinMetricsAfterSnapshotDelete({ sql: reconcileSql, pinId: '97000000000003' });

    const pdmUpdateCall = reconcileSql.calls.find((c) => /UPDATE pins_daily_metrics pdm/i.test(c.sql));
    assert.ok(pdmUpdateCall, 'reconcilePinMetricsAfterSnapshotDelete must update bridged daily velocities');
    const pdmBatch = JSON.parse(String(pdmUpdateCall.values[0]));
    const day1Entry = pdmBatch.find((r) => r.recorded_date === '2026-11-16');
    assert.equal(day1Entry?.daily_save_velocity, 35, 'Day 1 (2026-11-16) recomputed daily_save_velocity must equal 35');

    const umpReconcileCall = reconcileSql.calls.find((c) => /UPDATE universal_master_pins/i.test(c.sql));
    assert.ok(umpReconcileCall, 'reconcilePinMetricsAfterSnapshotDelete must update universal_master_pins');
    const gains5dMatch = umpReconcileCall.sql.match(/gains_5d\s*=\s*\$(\d+)/i);
    assert.ok(gains5dMatch, 'UPDATE universal_master_pins must bind gains_5d');
    const reconciledGains5d = umpReconcileCall.values[Number(gains5dMatch[1]) - 1];
    assert.equal(reconciledGains5d, 35, 'reconcilePinMetricsAfterSnapshotDelete must persist gains_5d === 35 on universal_master_pins');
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

    // Auto-registration of a brand-new creator must NOT reference dropped account_type column
    const autoRegSql = createMockSql((q) => {
      if (q.includes('INSERT INTO competitor_profiles')) return [{ id: 99, username: 'fresh_new_creator' }];
      return [];
    });
    await runAccountRelatedCrawler(autoRegSql, {
      env: { TARGET_ACCOUNT: 'fresh_new_creator', WORKSPACE_ID: '1', MAX_PAGES: '1' },
      argv: ['node', 'account-related-crawler.mjs'],
      fetchImpl: mockRelatedFetch,
      skipDelay: true
    });
    const insertCompCall = autoRegSql.calls.find((c) => c.sql.includes('INSERT INTO competitor_profiles'));
    assert.ok(insertCompCall, 'auto-registration must insert into competitor_profiles');
    assert.equal(insertCompCall.sql.includes('account_type'), false, 'INSERT into competitor_profiles must omit dropped account_type column');
  });

  it('enforces immediate 0/0 & 1/1 dead-account purge in creator-fleet dispatch/consolidate and Phase 1A pulse without multi-strike or account_type exemptions', async () => {
    // 1. creator-fleet dispatch & consolidate invoke pruneDeadZeroOneCreators with requireMultiStrike: false and count workspace_creator_tracked_pins
    const pruneInvocations = [];
    const mockPruneFn = async (_sql, opts) => {
      pruneInvocations.push(opts);
      return { deleted_count: 2, deleted_ids: [11, 12], deleted_usernames: ['deadzero', 'deadone'], deleted_watchlist_count: 1 };
    };

    const fleetSql = createMockSql((q) => {
      if (q.includes('FROM public.workspace_creator_tracked_pins')) {
        return [{ active_tracked_pins: 42 }];
      }
      if (q.includes('AS full_sweep_due_creators')) {
        return [{ active_watchlist_creators: 5, paused_watchlist_creators: 1, full_sweep_due_creators: 2 }];
      }
      if (q.includes('AS sweep_mode') && q.includes('FROM competitor_profiles cp')) {
        return [
          { id: 101, username: 'activechef', sweep_mode: 'full_sweep', last_synced_at: null }
        ];
      }
      if (q.includes('WITH winners_agg AS')) {
        return [{
          id: 101,
          username: 'activechef',
          display_name: 'Active Chef',
          tracking_mode: 'full',
          impressions: 250000,
          views_delta_7d: 12000,
          total_audience: 85000,
          reach_delta_7d: 5000,
          total_pins: 320,
          total_boards: 12,
          follower_count: 9100,
          last_synced_at: '2026-12-01T00:00:00Z',
          qualified_winners: 14,
          catalog_pins: 310
        }];
      }
      return [];
    });

    const dispatchRes = await runCreatorFleetDispatch({
      sql: fleetSql,
      env: { WORKSPACE_ID: 'all', TARGET_ACCOUNT: 'all' },
      pruneDeadZeroOneCreatorsFn: mockPruneFn
    });
    assert.equal(dispatchRes.mode, 'creator_sweep');
    assert.equal(dispatchRes.taskCount, 20);
    assert.equal(dispatchRes.activeTrackedPinsCount, 42);
    assert.equal(dispatchRes.fullSweepDueCreators, 2);
    assert.equal(dispatchRes.matrixTasks[0]?.tracked_pins_total, 42);
    assert.deepEqual(pruneInvocations[0], { requireMultiStrike: false });

    const consolidateRes = await runCreatorFleetConsolidate({
      sql: fleetSql,
      env: { WORKSPACE_ID: 'all', TARGET_ACCOUNT: 'all', MODE: 'creator_sweep' },
      pruneDeadZeroOneCreatorsFn: mockPruneFn
    });
    assert.equal(consolidateRes.prunedCount, 2);
    assert.equal(consolidateRes.activeTrackedPinsCount, 42);
    assert.deepEqual(pruneInvocations[1], { requireMultiStrike: false });

    // Verify ZERO references to dropped columns and P2-2 idx_ump_creator_clean alignment across fleet SQL queries
    for (const call of fleetSql.calls) {
      assert.equal(/\baccount_type\b/i.test(call.sql), false, `creator-fleet SQL must never reference dropped account_type: ${call.sql}`);
      assert.equal(/\bcreator_tracking_mode\b/i.test(call.sql), false, `creator-fleet SQL must never reference dropped creator_tracking_mode: ${call.sql}`);
      assert.equal(/LTRIM\(BTRIM\(creator_username\)/i.test(call.sql), false, 'creator-fleet SQL must use REPLACE(COALESCE(creator_username, ...)) matching idx_ump_creator_clean');
    }
    assert.ok(
      fleetSql.calls.some((c) => c.sql.includes("LOWER(TRIM(BOTH FROM REPLACE(COALESCE(creator_username, ''), '@', '')))")),
      'creator-fleet consolidate queries must align with idx_ump_creator_clean'
    );

    // 2. Phase 1A immediate 0/0 & 1/1 purge in same pass (even if DB previously held non-zero reach), preserving asymmetric (1, 424208) and healthy creators
    const flushedChunks = [];
    const phase1aSql = createMockSql((q) => {
      if (q.includes('SELECT id, username') && q.includes('FROM public.competitor_profiles')) {
        return [{ id: 202, username: 'decayed_one_one' }];
      }
      if (q.includes('DELETE FROM public.competitor_seed_pins')) {
        return [];
      }
      if (q.includes('DELETE FROM public.workspace_watchlist')) {
        return [{ id: 77 }];
      }
      if (q.includes('DELETE FROM public.competitor_profiles')) {
        return [{ id: 202, username: 'decayed_one_one' }];
      }
      return [];
    });

    const userFetchCalls = [];
    const phase1aRes = await runPhase1ABatchPulse(
      phase1aSql,
      [
        { id: 201, username: 'dead_zero_zero', monthly_reach: 0, profile_views: 0 },
        { id: 202, username: 'decayed_one_one', monthly_reach: 45000, profile_views: 90000 },
        { id: 203, username: 'asymmetric_real', monthly_reach: 1, profile_views: 424208 },
        { id: 204, username: 'healthy_creator', monthly_reach: 10000, profile_views: 25000 }
      ],
      {
        skipJitter: true,
        fetchUserResourceFn: async (username, passedCookie) => {
          userFetchCalls.push({ username, passedCookie });
          if (username === 'dead_zero_zero') return { ok: true, monthly_reach: 0, profile_views: 0 };
          if (username === 'decayed_one_one') return { ok: true, monthly_reach: 1, profile_views: 1 };
          if (username === 'asymmetric_real') return { ok: true, monthly_reach: 1, profile_views: 424208, total_pins: 80, total_boards: 4 };
          return { ok: true, monthly_reach: 12000, profile_views: 30000, total_pins: 120, total_boards: 8 };
        },
        flushProfilesFn: async (_sql, chunk) => {
          flushedChunks.push(chunk);
        },
        // Simulate pruneDeadZeroOneCreators deleting only ID 201 (already 0/0 in DB), leaving 202 for immediate same-pass fallback delete
        pruneDeadZeroOneCreatorsFn: async (_sql, opts) => {
          assert.equal(opts.requireMultiStrike, false);
          assert.deepEqual(opts.competitorIds, [201, 202]);
          return { deleted_count: 1, deleted_ids: [201], deleted_usernames: ['dead_zero_zero'], deleted_watchlist_count: 1 };
        }
      }
    );

    // Every UserResource call must be strictly zero-cookie
    assert.equal(userFetchCalls.every((c) => c.passedCookie === ''), true);
    // Dead 0/0 and 1/1 must NEVER be flushed to competitor_profiles / snapshots
    const flushedIds = flushedChunks.flat().map((r) => r.competitor_id).sort((a, b) => a - b);
    assert.deepEqual(flushedIds, [203, 204], 'Only asymmetric (1/424208) and healthy creators may be flushed; 0/0 and 1/1 must be excluded');
    assert.equal(phase1aRes.deadIds.has(201), true);
    assert.equal(phase1aRes.deadIds.has(202), true);
    assert.equal(phase1aRes.prunedCount, 2, 'Both 0/0 and live-decayed 1/1 creators must be deleted immediately in the same pass');
    assert.ok(
      phase1aSql.calls.some((c) => c.sql.includes('DELETE FROM public.workspace_watchlist') && c.values.some((v) => Array.isArray(v) && v.includes('decayed_one_one'))),
      'Immediate same-pass purge must cascade delete matching workspace_watchlist creator entry'
    );
    assert.ok(
      phase1aSql.calls.some((c) => c.sql.includes('DELETE FROM public.competitor_profiles')),
      'Immediate same-pass purge must delete decayed 1/1 profile directly from competitor_profiles without multi-strike or last_synced_at gates'
    );

    // Direct purgeDeadCreatorsImmediate check with empty input
    const emptyPurge = await purgeDeadCreatorsImmediate(phase1aSql, []);
    assert.equal(emptyPurge.deleted_count, 0);
  });

  it('runs Phase 1B zero-cookie Full Sweep ONLY for eligible unpaused due watchlisted creators and stamps last_swept_at & next_sweep_at', async () => {
    const nowMs = Date.parse('2026-12-02T12:00:00Z');
    const pastIso = '2026-12-01T00:00:00Z';
    const futureIso = '2026-12-10T00:00:00Z';

    // Pure eligibility predicate verification
    assert.equal(isWatchlistFullSweepDue({ sweep_mode: 'full_sweep', is_paused: false, last_swept_at: null, next_sweep_at: null }, nowMs), true);
    assert.equal(isWatchlistFullSweepDue({ sweep_mode: 'full_sweep', is_paused: false, last_swept_at: pastIso, next_sweep_at: pastIso }, nowMs), true);
    assert.equal(isWatchlistFullSweepDue({ sweep_mode: 'full_sweep', is_paused: false, last_swept_at: pastIso, next_sweep_at: futureIso }, nowMs), false);
    assert.equal(isWatchlistFullSweepDue({ sweep_mode: 'full_sweep', is_paused: true, last_swept_at: null, next_sweep_at: null }, nowMs), false);
    assert.equal(isWatchlistFullSweepDue({ sweep_mode: 'metrics_only', is_paused: false, last_swept_at: null, next_sweep_at: null }, nowMs), false);

    const wlSql = createMockSql((q) => {
      if (q.includes('UPDATE public.workspace_watchlist ww')) {
        return [{ id: 1, workspace_id: 1, entity_key: 'stamped', last_swept_at: new Date(nowMs).toISOString(), next_sweep_at: futureIso, sweep_interval_days: 7 }];
      }
      if (q.includes('FROM public.workspace_watchlist ww') && q.includes('SELECT')) {
        return [
          { username: 'due_first_time', workspace_id: 1, sweep_mode: 'full_sweep', is_paused: false, last_swept_at: null, next_sweep_at: null, watchlist_sweep_interval_days: 7 },
          { username: 'due_overdue', workspace_id: 2, sweep_mode: 'full_sweep', is_paused: false, last_swept_at: '2026-11-10T00:00:00Z', next_sweep_at: pastIso, watchlist_sweep_interval_days: 14 },
          { username: 'not_yet_due', workspace_id: 1, sweep_mode: 'full_sweep', is_paused: false, last_swept_at: '2026-12-01T00:00:00Z', next_sweep_at: futureIso, watchlist_sweep_interval_days: 7 },
          { username: 'paused_full', workspace_id: 1, sweep_mode: 'full_sweep', is_paused: true, last_swept_at: null, next_sweep_at: null, watchlist_sweep_interval_days: 7 },
          { username: 'metrics_only_creator', workspace_id: 1, sweep_mode: 'metrics_only', is_paused: false, last_swept_at: null, next_sweep_at: null, watchlist_sweep_interval_days: 7 },
          { username: 'rate_limited_due', workspace_id: 1, sweep_mode: 'full_sweep', is_paused: false, last_swept_at: null, next_sweep_at: null, watchlist_sweep_interval_days: 21 }
        ];
      }
      return [];
    });

    const ctx = await loadWatchlistCreatorContext(wlSql, { nowMs });
    assert.equal(ctx.fullSweepDueMap.has('due_first_time'), true);
    assert.equal(ctx.fullSweepDueMap.has('due_overdue'), true);
    assert.equal(ctx.fullSweepDueMap.has('rate_limited_due'), true);
    assert.equal(ctx.fullSweepDueMap.has('not_yet_due'), false);
    assert.equal(ctx.fullSweepDueMap.has('paused_full'), false);
    assert.equal(ctx.fullSweepDueMap.has('metrics_only_creator'), false);

    const catalogCalls = [];
    const stampedUsers = [];
    const phase1bRes = await runPhase1BWatchlistFullSweep(
      wlSql,
      [
        { id: 301, username: 'due_first_time' },
        { id: 302, username: 'due_overdue' },
        { id: 303, username: 'not_yet_due' },
        { id: 304, username: 'paused_full' },
        { id: 305, username: 'metrics_only_creator' },
        { id: 306, username: 'folder_only_creator' },
        { id: 307, username: 'rate_limited_due' }
      ],
      ctx,
      {
        env: {}, // ZERO PINTEREST_COOKIE — proves zero hasAuthCookie gate!
        nowMs,
        syncFullCreatorCatalogFn: async (_sql, compId, username, opts) => {
          catalogCalls.push({ compId, username, opts });
          if (username === 'rate_limited_due') {
            return { ok: false, stopped_reason: 'rate_limited', boards_crawled: 0, boards_found: 1, board_pins_ingested: 0, created_pins_ingested: 0, errors: ['429'] };
          }
          return { ok: true, boards_crawled: 4, boards_found: 4, board_pins_ingested: 120, created_pins_ingested: 40, errors: [] };
        },
        stampWatchlistCreatorSweepFn: async (sqlArg, stampOpts) => {
          stampedUsers.push(stampOpts.username);
          return stampWatchlistCreatorSweep(sqlArg, stampOpts);
        }
      }
    );

    assert.equal(phase1bRes.eligibleCount, 3);
    assert.equal(phase1bRes.sweptCount, 2);
    assert.equal(phase1bRes.stampedCount, 2);
    assert.deepEqual(
      catalogCalls.map((c) => c.username).sort(),
      ['due_first_time', 'due_overdue', 'rate_limited_due'],
      'Phase 1B must run ONLY for unpaused full_sweep due watchlisted creators'
    );
    for (const c of catalogCalls) {
      assert.equal(c.opts.cookie, '', 'Phase 1B must execute zero-cookie without any hasAuthCookie gate');
      assert.equal(c.opts.syncBoardsFirst, true, 'Phase 1B must refresh boards first');
      assert.equal(c.opts.incremental, true, 'Phase 1B must pass incremental: true (P3-2)');
      assert.equal(c.opts.fastJitter, true, 'Phase 1B must pass fastJitter: true (P3-2)');
      assert.equal(c.opts.incrementalDays, 7, 'Phase 1B must pass 7d incremental fast-sync cutoff');
      assert.ok(c.opts.stopBeforeTimestamp, 'Phase 1B must compute ISO stopBeforeTimestamp for 7d cutoff');
    }
    assert.deepEqual(stampedUsers.sort(), ['due_first_time', 'due_overdue'], 'Rate-limited creator must NOT be stamped so it retries next sweep');

    const stampSqlCall = wlSql.calls.find((c) => c.sql.includes('UPDATE public.workspace_watchlist ww'));
    assert.ok(stampSqlCall, 'stampWatchlistCreatorSweep must execute UPDATE on workspace_watchlist');
    assert.ok(stampSqlCall.sql.includes('watchlist_sweep_interval_days'), 'Stamp SQL must read workspace_settings.watchlist_sweep_interval_days');
    assert.ok(stampSqlCall.sql.includes('last_swept_at = NOW()'), 'Stamp SQL must set last_swept_at = NOW()');
    assert.ok(stampSqlCall.sql.includes('next_sweep_at = NOW() + make_interval'), 'Stamp SQL must compute next_sweep_at via make_interval');
  });

  it('shards Phase 2 workspace_creator_tracked_pins via idx_wctp_active_mod20, skips paused watchlisted creators, and hydrates in 50-pin Pidgets batches', async () => {
    const nowMs = Date.parse('2026-12-02T12:00:00Z');
    const yesterdayIso = new Date(nowMs - 86_400_000).toISOString();
    const threeDaysAgoIso = new Date(nowMs - (3 * 86_400_000)).toISOString();

    // Generate 115 active tracked pins to prove exact [50, 50, 15] Pidgets batching
    const trackedRows = Array.from({ length: 115 }, (_, idx) => ({
      pin_id: String(98000000000000 + idx + 1),
      competitor_id: 501,
      workspace_id: 1,
      account_username: 'tracked_creator',
      board_name: 'Recipes',
      board_id: 'b-1',
      saves: idx === 0 ? 0 : 20,
      repins: idx === 0 ? 0 : 5,
      comments: 0,
      share_count: 0,
      velocity: 0,
      last_updated_at: yesterdayIso,
      created_at_pinterest: threeDaysAgoIso,
      last_scraped_at: yesterdayIso,
      visual_annotations: ['Dinner Recipes'],
      image_signature: null,
      is_hydrated: idx !== 1, // pin 0 hydrated organic 0->15; pin 1 unhydrated 0->15
      creation_method: 'pinterest_platform',
      is_repin: false,
      root_pin_id: null,
      root_age_verified: false,
      ump_metadata: {}
    }));
    trackedRows[1].saves = 0;
    trackedRows[1].repins = 0;

    const phase2Sql = createMockSql((q) => {
      if (q.includes('FROM public.workspace_creator_tracked_pins wctp')) {
        return trackedRows;
      }
      return [];
    });

    // 1. Verify SQL sharding predicate & paused-creator exclusion directly
    const fetched = await fetchTrackedCreatorPinsForWorker(phase2Sql, {
      workerIndex: 4,
      workerTotal: 20,
      workspaceId: 2,
      limit: 250,
      forceRefresh: true
    });
    assert.equal(fetched.length, 115);

    const shardQuery = phase2Sql.calls.find((c) => c.sql.includes('FROM public.workspace_creator_tracked_pins wctp'));
    assert.ok(shardQuery, 'Phase 2 must query public.workspace_creator_tracked_pins');
    assert.ok(shardQuery.sql.includes('wctp.is_active = TRUE'), 'Phase 2 must filter active tracked pins');
    assert.ok(
      phase2Sql.calls.some((c) => c.unsafe && c.sql === 'wctp.pin_id') || shardQuery.sql.includes('wctp.pin_id::text'),
      'Phase 2 must pass wctp.pin_id into shardModSql'
    );
    assert.match(
      shardQuery.sql,
      /\(\(ABS\(hashtext\(.+?::text\)::bigint\) % 20\) = \$\d+\)/,
      'Phase 2 must use shardModSql mod-20 expression matching idx_wctp_active_mod20'
    );
    assert.ok(shardQuery.values.includes(4), 'Phase 2 shard query must bind workerIndex = 4');
    assert.ok(
      shardQuery.sql.includes('NOT EXISTS') &&
      shardQuery.sql.includes('FROM public.workspace_watchlist ww') &&
      shardQuery.sql.includes('ww.workspace_id = wctp.workspace_id') &&
      shardQuery.sql.includes('COALESCE(ww.is_paused, FALSE) = TRUE'),
      'Phase 2 must exclude tracked pins belonging to paused watchlisted creators for that workspace'
    );
    assert.equal(/\baccount_type\b/i.test(shardQuery.sql), false);
    assert.equal(/\bcreator_tracking_mode\b/i.test(shardQuery.sql), false);

    // 2. Verify 50-pin Pidgets batching, velocity calculation, and ingestPinsBatch persistence
    const pidgetsBatchSizes = [];
    const ingestedPayloads = [];
    const phase2Res = await runPhase2TrackedPinsHydration(phase2Sql, {
      workerIndex: 4,
      workerTotal: 20,
      workspaceId: 1,
      forceRefresh: true,
      nowMs,
      skipJitter: true,
      batchPidgetsFn: async (batchIds) => {
        pidgetsBatchSizes.push(batchIds.length);
        const map = new Map();
        for (const id of batchIds) {
          map.set(id, {
            pin_id: id,
            saves: id === '98000000000001' || id === '98000000000002' ? 15 : 30,
            repins: 10,
            has_explicit_saves: true,
            has_explicit_repins: true
          });
        }
        return map;
      },
      ingestPinsBatchFn: async (_sql, chunk, opts) => {
        ingestedPayloads.push({ chunk, opts });
        return { inserted: chunk.length, updated: 0 };
      }
    });

    assert.deepEqual(pidgetsBatchSizes, [50, 50, 15], 'Phase 2 must chunk 115 tracked pins into exact 50-pin Pidgets batches');
    assert.equal(phase2Res.sliceCount, 115);
    assert.equal(phase2Res.refreshedCount, 115);
    assert.equal(phase2Res.pidgetsHitCount, 115);
    assert.equal(phase2Res.syncedCount, 115);

    const syncedById = new Map(ingestedPayloads.flatMap((p) => p.chunk).map((r) => [r.pin_id, r]));
    assert.equal(syncedById.get('98000000000001')?.daily_save_velocity, 15, 'Hydrated organic 0->15 tracked pin must compute velocity === 15 via calculateDailyVelocity');
    assert.equal(syncedById.get('98000000000002')?.daily_save_velocity, 0, 'Unhydrated 0->15 tracked pin must suppress initial backfill jump to 0');
    assert.equal(syncedById.get('98000000000003')?.daily_save_velocity, 10, 'Steady 20->30 tracked pin over 1d must compute velocity === 10');

    // Direct prehydrateCreatorCatalogWithPidgets dedup & 50-pin check
    const seenBatches = [];
    await prehydrateCreatorCatalogWithPidgets(trackedRows.slice(0, 60), {
      useFreshnessGate: false,
      includeAllValidPins: true,
      batchPidgetsFn: async (ids) => {
        seenBatches.push(ids.length);
        return new Map();
      }
    });
    assert.deepEqual(seenBatches, [50, 10]);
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

  it('enforces Phase 4A.3 P2-3 matchesTargetBoard null-safe slug matching, runSingleAccountSwarm board-scoped sync & Phase 2 filtering, and P1-3 creator-fleet workspace_id matrix tasks', async () => {
    // 1. matchesTargetBoard: exact, substring, hyphenated & -> and AND &-stripped slugs, full https:// URLs, board_id, and null-safety
    assert.equal(matchesTargetBoard({ board_id: 'b_1', name: 'Health & Wellness Recipes', url: '' }, ['health-and-wellness-recipes']), true);
    assert.equal(matchesTargetBoard({ board_id: 'b_1b', name: 'Dinner & Easy Recipes', url: null }, ['dinner-and-easy-recipes']), true);
    assert.equal(matchesTargetBoard({ board_id: 'b_1c', name: 'Dinner & Easy Recipes', url: null }, ['dinner-easy-recipes']), true);
    assert.equal(matchesTargetBoard({ board_id: 'b_1d', name: 'Dinner & Easy Recipes', url: null, username: 'chef' }, ['https://www.pinterest.com/chef/dinner-easy-recipes/?utm=1#top']), true);
    assert.equal(matchesTargetBoard({ board_id: 'b_1e', name: 'Dinner & Easy Recipes', url: null, username: 'chef' }, ['https://www.pinterest.com/chef/dinner-and-easy-recipes/']), true);
    assert.equal(matchesTargetBoard({ board_id: 'b_1f', name: 'Dinner & Easy Recipes', url: null, username: 'chef' }, ['www.pinterest.com/chef/dinner-easy-recipes/']), true);
    assert.equal(matchesTargetBoard({ board_id: 'b_2', name: 'Quick Dinner Ideas', url: '' }, ['dinner']), true);
    assert.equal(matchesTargetBoard({ board_id: 'b_3', name: null, url: '/chef/healthy-dinner-ideas/' }, ['healthy-dinner-ideas']), true);
    assert.equal(matchesTargetBoard({ board_id: 'b_4', name: null, url: 'https://www.pinterest.com/chef/pasta-night/' }, ['/chef/pasta-night/']), true);
    assert.equal(matchesTargetBoard({ board_id: '987654321', name: null, url: null }, ['987654321']), true);
    assert.equal(matchesTargetBoard({ board_id: 'b_5', name: null, url: null }, ['desserts']), false);
    assert.equal(matchesTargetBoard({ board_id: 'b_6', name: 'Salads', url: '/chef/salads/' }, ['desserts']), false);
    assert.equal(matchesTargetBoard({ board_id: 'b_7', name: 'Salads', url: '/chef/salads/' }, ['https://www.pinterest.com/chef/desserts/']), false);
    // Phase 4A.5 P2-1 precision checks: cross-owner, non-Pinterest host, profile URL / bare owner, prefix collision, & regional subdomains
    assert.equal(matchesTargetBoard({ board_id: 'b_8', name: 'Dinner Recipes', url: '/chef/dinner-recipes/' }, ['https://www.pinterest.com/otherchef/dinner-recipes/']), false, 'Cross-owner URL must not match');
    assert.equal(matchesTargetBoard({ board_id: 'b_8b', name: 'Dinner Recipes', url: null, username: 'chef' }, ['https://www.pinterest.com/otherchef/dinner-recipes/']), false, 'Cross-owner URL must respect board.username');
    assert.equal(matchesTargetBoard({ board_id: 'b_9', name: 'Dinner Recipes', url: '/chef/dinner-recipes/' }, ['https://evil.example.com/chef/dinner-recipes/']), false, 'Non-Pinterest URL must not match');
    assert.equal(matchesTargetBoard({ board_id: 'b_10', name: 'Breakfast Ideas', url: '/chef/breakfast-ideas/' }, ['https://www.pinterest.com/chef/']), false, 'Profile-only URL must not match owner boards');
    assert.equal(matchesTargetBoard({ board_id: 'b_11', name: 'Breakfast Ideas', url: '/chef/breakfast-ideas/' }, ['chef']), false, 'Bare owner handle must not match boardPath owner prefix');
    assert.equal(matchesTargetBoard({ board_id: 'b_12', name: 'Dinner Easy Recipes', url: '/chef/dinner-easy-recipes/' }, ['/chef/dinner/']), false, 'Multi-segment token must not prefix-match another board');
    assert.equal(matchesTargetBoard({ board_id: 'b_13', name: 'Dinner Recipes', url: '/chef/dinner-recipes/' }, ['uk.pinterest.com/chef/dinner-recipes']), true, 'Schemeless regional Pinterest subdomain must match');
    assert.equal(matchesTargetBoard({ board_id: 'b_14', name: 'Mac & Cheese', url: null, username: 'chef' }, ['https://www.pinterest.com/chef/mac-and-cheese/']), true, 'Multi-segment URL must match &-slug board when board.url is null and board.username matches');
    assert.equal(matchesTargetBoard({ board_id: 'b_14b', name: 'Mac & Cheese', url: null, username: '' }, ['https://www.pinterest.com/chef/mac-and-cheese/']), false, 'Multi-segment URL must not match ownerless board when url and username are empty');
    // Phase 4A.6 P2-2 & P3-2: NFKD diacritic folding, leading-slash profile path rejection, protocol-relative & backslash host checks
    assert.equal(matchesTargetBoard({ board_id: 'b_15', name: 'Café Décor', url: null }, ['cafe-decor']), true, 'NFKD diacritics must fold to ASCII slug');
    assert.equal(matchesTargetBoard({ board_id: 'b_16', name: 'Chef Picks', url: '/chef/chef-picks/' }, ['/chef/']), false, 'Leading-slash single-segment profile path must not substring-match board names');
    assert.equal(matchesTargetBoard({ board_id: 'b_17', name: 'Dinner Recipes', url: null }, ['//evil.example.com/chef/dinner-recipes/']), false, 'Protocol-relative non-Pinterest host must not match when board.url is null');
    assert.equal(matchesTargetBoard({ board_id: 'b_18', name: 'Dinner Recipes', url: '/chef/dinner-recipes/' }, ['//evil.example.com/chef/dinner-recipes/']), false, 'Protocol-relative non-Pinterest host must not match');
    assert.equal(matchesTargetBoard({ board_id: 'b_19', name: 'Dinner Recipes', url: '/chef/dinner-recipes/' }, ['https://pinterest.co.evil.io/chef/dinner-recipes/']), false, 'Lookalike pinterest.co.evil.io host must not match');
    assert.equal(matchesTargetBoard({ board_id: 'b_20', name: 'Dinner', url: '/chef/dinner/' }, ['https://www.pinterest.com/chef\\evil/dinner/']), false, 'Backslash-bearing URL token must not match');
    assert.equal(matchesTargetBoard({ board_id: 'b_21', name: 'Dinner Recipes', url: '/chef/dinner-recipes/' }, ['//www.pinterest.com/chef/dinner-recipes/']), true, 'Protocol-relative Pinterest host must match');

    // 2. runSingleAccountSwarm with targetBoardsInput: skips full-account syncCompetitorPins, handles b.name === null without TypeError, and scopes Phase 2 by matchedBoardIds
    let fullPinSyncCalls = 0;
    const crawledBoardIds = [];
    const swarmSql = createMockSql((q) => {
      if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
        return [{ id: 42, username: 'slug_chef', metadata: {}, tracking_mode: 'full' }];
      }
      if (q.includes('FROM competitor_boards')) {
        return [
          { board_id: 'brd_slug', name: null, url: '/slug_chef/healthy-dinners/', metadata: {} },
          { board_id: 'brd_amp', name: 'Health & Fitness', url: '/slug_chef/hf/', metadata: {} },
          { board_id: 'brd_other', name: 'Unrelated Desserts', url: '/slug_chef/desserts/', metadata: {} }
        ];
      }
      if (q.includes('FROM competitor_board_pins cbp')) {
        return [];
      }
      return [];
    });

    await runSingleAccountSwarm(
      swarmSql,
      {
        targetAccountInput: 'slug_chef',
        accountIdInput: 42,
        workspaceIdInput: 2,
        crawlMode: 'sharded_boards',
        targetBoardsInput: 'healthy-dinners, health-and-fitness',
        workerIndex: 0,
        workerTotal: 1,
        env: {}
      },
      {
        syncCompetitorProfileFn: async () => ({ id: 42, username: 'slug_chef' }),
        syncCompetitorBoardsFn: async () => ({ ok: true }),
        syncCompetitorPinsFn: async () => { fullPinSyncCalls += 1; return { ok: true }; },
        syncCompetitorBoardPinsFn: async (_sql, _id, _u, board) => { crawledBoardIds.push(board.board_id); return { ok: true }; }
      }
    );

    assert.equal(fullPinSyncCalls, 0, 'runSingleAccountSwarm must skip full-account syncCompetitorPins when target_boards is set');
    assert.deepEqual(crawledBoardIds, ['brd_slug', 'brd_amp'], 'runSingleAccountSwarm must crawl only matched boards safely including b.name === null');
    const phase2Call = swarmSql.calls.find((c) => c.sql.includes('FROM competitor_board_pins cbp'));
    assert.ok(phase2Call && phase2Call.sql.includes('cbp.board_id = ANY('), 'Phase 2 catalog slice must scope cbp.board_id = ANY(matchedBoardIds)');
    assert.deepEqual(phase2Call.values.find((v) => Array.isArray(v)), ['brd_slug', 'brd_amp']);

    // 3. runSingleAccountSwarm with targetBoardsInput matching 0 boards: skips Phase 2 query completely
    const zeroMatchSql = createMockSql((q) => {
      if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
        return [{ id: 42, username: 'slug_chef', metadata: {}, tracking_mode: 'full' }];
      }
      if (q.includes('FROM competitor_boards')) {
        return [{ board_id: 'brd_only', name: 'Salads', url: '/slug_chef/salads/', metadata: {} }];
      }
      return [];
    });
    let zeroMatchBoardCrawls = 0;
    await runSingleAccountSwarm(
      zeroMatchSql,
      {
        targetAccountInput: 'slug_chef',
        accountIdInput: 42,
        workspaceIdInput: 2,
        targetBoardsInput: 'nonexistent-board-slug',
        workerIndex: 0,
        workerTotal: 1,
        env: {}
      },
      {
        syncCompetitorProfileFn: async () => ({ id: 42, username: 'slug_chef' }),
        syncCompetitorBoardsFn: async () => ({ ok: true }),
        syncCompetitorPinsFn: async () => { fullPinSyncCalls += 1; return { ok: true }; },
        syncCompetitorBoardPinsFn: async () => { zeroMatchBoardCrawls += 1; return { ok: true }; }
      }
    );
    assert.equal(fullPinSyncCalls, 0);
    assert.equal(zeroMatchBoardCrawls, 0);
    assert.equal(zeroMatchSql.calls.some((c) => c.sql.includes('FROM competitor_board_pins cbp')), false, 'Phase 2 must be skipped when 0 boards match target_boards');

    // 4. creator-fleet.mjs matrixTasks propagate workspace_id in both Mode A and Mode B
    const fleetMockSql = createMockSql((q) => {
      if (q.includes('FROM competitor_profiles') && q.includes('ORDER BY')) {
        return [{ id: 10, username: 'fleet_ws_creator', monthly_reach: 50000, is_active: true }];
      }
      if (q.includes('FROM competitor_profiles') && q.includes('LIMIT 1')) {
        return [{ id: 10, username: 'fleet_ws_creator', display_name: 'Fleet Creator', monthly_reach: 50000, profile_views: 100000, total_pins: 20, is_active: true }];
      }
      return [];
    });

    const modeAWs2 = await runCreatorFleetDispatch({
      sql: fleetMockSql,
      env: { TARGET_ACCOUNT: 'all', WORKSPACE_ID: '2' },
      pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
    });
    assert.equal(modeAWs2.taskCount, 20);
    assert.ok(modeAWs2.matrixTasks.every((t) => t.workspace_id === '2'), 'Mode A matrixTasks must carry workspace_id="2"');

    const modeAAll = await runCreatorFleetDispatch({
      sql: fleetMockSql,
      env: { TARGET_ACCOUNT: 'all' },
      pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
    });
    assert.equal(modeAAll.taskCount, 20);
    assert.ok(modeAAll.matrixTasks.every((t) => t.workspace_id === 'all'), 'Mode A matrixTasks must default workspace_id="all"');

    const modeBWs3 = await runCreatorFleetDispatch({
      sql: fleetMockSql,
      env: { TARGET_ACCOUNT: 'fleet_ws_creator', WORKSPACE_ID: '3' },
      pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
    });
    assert.equal(modeBWs3.taskCount, 20);
    assert.ok(modeBWs3.matrixTasks.every((t) => t.workspace_id === '3'), 'Mode B matrixTasks must carry workspace_id="3"');
  });
});

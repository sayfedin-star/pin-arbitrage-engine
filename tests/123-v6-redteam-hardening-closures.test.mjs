/**
 * tests/123-v6-redteam-hardening-closures.test.mjs
 *
 * Regression proofs for all 5 P1 bugs, 3 P2 findings, and 4 deeper-sweep hardening closures:
 * 1. Zone-A single-owner authHooks (`harvester-surfaces-helpers`, `launchpad`, `auth-session-guard`, `cluster-intel-http`)
 * 2. Track F `authSignatureDict` return/forwarding (`serp-crawler-dual` -> `serp-crawler` -> `persistSerpTransaction`)
 * 3. Atomic intake rollback of `keyword_expansions`, existing folder `source_cluster_id`, & deferred cluster `last_run_id`
 * 4. Chained workflow `task_count == '0'` handoff, 504 retry idempotency, Stage-0 cancel race & `reapStaleNewbornRuns` race
 * 5. Pin Dossier `cp_do` active-only owner guard + zero global `metadata.claimed_domains` reads
 * 6. Non-US knowledge inheritance (`intake` + `serp-dossier-service` + `finalizeTaxonomyHarvest`)
 * 7. Escaped SQL `LIKE` wildcard in `queryClusterKeywordsPage`
 * 8. Active-only SERP creator auto-linking (`autoLinkSerpCreatorsToFoldersBatch`)
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createMockSql } from './helpers/mock-harness.mjs';
import { resetAllPinterestCircuitBreakers } from '../src/lib/circuit-breaker.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import { NewbornCookieRouter } from '../src/modules/newborn/cookie-router.mjs';
import { createZoneABurstRunner } from '../src/modules/newborn/harvester-surfaces-helpers.mjs';
import { refreshNewbornLaunchpadFeed } from '../src/modules/newborn/launchpad.mjs';
import { fetchWithRetry } from '../scripts/lib/cluster-intel-http.mjs';
import { executeDualSerpPasses } from '../src/modules/keywords/serp-crawler-dual.mjs';
import { crawlKeywordSERP } from '../src/modules/keywords/serp-crawler.mjs';
import { linkKeywordExpansionsOnIntakeTx, restoreIntakeExpansionsAndFolderClusterTx } from '../src/modules/keywords/intake-folder-tx.mjs';
import { rollbackSurgicalIntakeBatch } from '../src/modules/keywords/intake-rollback-tx.mjs';
import { createFleetBackedNewbornRun } from '../src/modules/newborn/run-queue-fleet.mjs';
import { handoffChainedNewbornRunIfWaiting } from '../src/modules/fanout/chained-newborn-handoff.mjs';
import { executePostCrawlFanout, _resetFanoutBurstWindowForTest } from '../src/modules/fanout/post-crawl-fanout.mjs';
import { reapStaleNewbornRuns } from '../src/modules/newborn/run-queue-state.mjs';
import { runNewbornFleetDispatch } from '../scripts/lib/newborn-fleet-dispatch.mjs';
import { loadPinMasterAndDomainSummary } from '../src/modules/pins/dossier-domain-summary.mjs';
import { enrichAndFormatCompetitorRows } from '../src/modules/creators/competitors-crud-helpers.mjs';
import { buildNewTrackedInsertPayloadsTx } from '../src/modules/keywords/keyword-knowledge-inheritance.mjs';
import { getKeywordSERPComparison } from '../src/modules/keywords/serp-dossier-service.mjs';
import { queryClusterKeywordsPage } from '../src/modules/newborn/cluster-keywords-repo.mjs';
import { linkSpecificCreatorsToEligibleFoldersSql } from '../src/modules/keywords/campaign-creators-autolink-sql.mjs';
import { finalizeTaxonomyHarvest } from '../src/modules/keywords/taxonomy-harvester-sync.mjs';

const mkRes = (status, body = {}, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json', ...headers }
});

describe('123.1 P1-1: Zone-A Single-Owner AuthHooks (Zero-Cookie Isolation & No Double-Counted 429 Cooldowns)', () => {
  it('shares router._authHooks in runZoneABurst so ZERO_COOKIE 429s never poison Auth and 1st bare Auth 429 trips cooldown once', async () => {
    resetAllPinterestCircuitBreakers();
    try {
      const cooldownCalls = [];
      const flushCalls = [];
      let cdGen = 1;
      let cdUntilIso = null;
      const sql = createMockSql((q, vals) => {
        if (/FROM workspace_cookie_pool/i.test(q)) {
          return [{ id: 1, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: cdUntilIso, auth_daily_date: '2026-12-19', auth_daily_requests: 5, aimd_target_rps: 2.0, aimd_generation: cdGen, backoff_strike_count: 0 }];
        }
        if (/auth_cooldown_until\s*=\s*GREATEST/i.test(q)) {
          cooldownCalls.push({ sql: q, vals });
          cdGen += 1;
          cdUntilIso = new Date(Date.now() + 90_000).toISOString();
          return [{ id: 1, aimd_target_rps: Number(vals?.[0] ?? 1.0), aimd_generation: cdGen, backoff_strike_count: Number(vals?.[1] ?? 1), auth_cooldown_until: cdUntilIso }];
        }
        if (/auth_daily_requests\s*=/i.test(q)) {
          flushCalls.push({ sql: q, vals });
          return [];
        }
        return [];
      });

      const responses = [
        () => mkRes(429, {}), // ZERO_COOKIE 429 #1 (must NOT affect Auth cooldown)
        () => mkRes(429, {}), // ZERO_COOKIE 429 #2 (must NOT affect Auth cooldown)
        () => mkRes(200, { resource_response: { data: [] } }), // Auth 200 OK (tracks 1 telemetry delta)
        () => mkRes(429, {})  // Auth bare 429 #1 (threshold = 1 -> MUST trip cooldown once without double-count!)
      ];
      let idx = 0;
      const router = new NewbornCookieRouter({
        sql,
        workspaceId: 7,
        rawCookie: '_auth=1; _pinterest_sess=test_valid_session_cookie_1234567890',
        cookieId: 1,
        cookieSource: 'workspace:7:pool:1',
        fetchImpl: async () => responses[idx++]()
      });
      const { runZoneABurst, isZoneADisabled } = createZoneABurstRunner({
        sql, router, wid: 7, cookieId: 1, cookieSource: 'workspace:7:pool:1',
        isRateLimitError: (err) => Number(err?.status ?? err?.httpStatus ?? 0) === 429
      });

      await runZoneABurst(async (r) => {
        await r.requestJson('https://www.pinterest.com/resource/InterestResource/get/', { zone: 'ZERO_COOKIE' });
        await r.requestJson('https://www.pinterest.com/resource/InterestResource/get/', { zone: 'ZERO_COOKIE' });
        assert.equal(cooldownCalls.length, 0, 'ZERO_COOKIE 429s must never poison Auth cooldown');
        assert.equal(router.poolSession.getPrimaryAuthHooks().getState().consecutive429Count, 0);
        assert.equal(isZoneADisabled(), false);
        const okRes = await r.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/', { endpointKey: 'related_modules', allowGuestRetry: false, allowSleepWhenAllCooling: false });
        assert.deepEqual([okRes.ok, cooldownCalls.length, isZoneADisabled()], [true, 0, false]);
        await r.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/', { endpointKey: 'related_modules', allowGuestRetry: false, allowSleepWhenAllCooling: false });
        assert.deepEqual([cooldownCalls.length, router.poolSession.getPrimaryAuthHooks().getState().consecutive429Count, Boolean(router.poolSession.getPrimaryAuthHooks().checkLocalSlotReady().cooling)], [1, 1, true]);
        const blocked = await r.requestJson('https://www.pinterest.com/resource/RelatedModulesResource/get/', { endpointKey: 'related_modules', allowGuestRetry: false, allowSleepWhenAllCooling: false });
        assert.deepEqual([blocked.ok, blocked.status, blocked.skippedAuthOnly, idx], [false, 429, true, 4]);
      });

      await router.flushTelemetry();
      assert.equal(cooldownCalls.length, 1, 'Single bare Auth 429 must immediately trip global cooldown strictly once');
      assert.equal(router.poolSession.getPrimaryAuthHooks().getState().consecutive429Count, 1, 'Single bare Auth 429 must not double-count consecutive429Count');
      assert.equal(isZoneADisabled(), false, 'Unified poolSession cooldown is non-permanent (isZoneADisabled stays false while slot cools)');
      assert.equal(router.poolSession.getPrimaryAuthHooks().checkLocalSlotReady().cooling, true, 'Unified poolSession slot must remain cooling after 429');
      assert.equal(flushCalls.length, 1, 'Telemetry delta from the 200 OK Auth request must flush cleanly');
    } finally {
      resetAllPinterestCircuitBreakers();
    }
  });

  it('does not double-count a single thrown bare 429 error across runZoneABurst and runWorkspaceAuthSession', async () => {
    const cooldownCalls = [];
    const sql = createMockSql((q, vals) => {
      if (/FROM workspace_cookie_pool/i.test(q)) return [{ id: 1, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null, aimd_target_rps: 2.0, aimd_generation: 1, backoff_strike_count: 0 }];
      if (/auth_cooldown_until\s*=\s*GREATEST/i.test(q)) { cooldownCalls.push(q); return [{ id: 1, aimd_target_rps: Number(vals?.[0] ?? 1.0), aimd_generation: 2, backoff_strike_count: Number(vals?.[1] ?? 1), auth_cooldown_until: new Date(Date.now() + 90_000).toISOString() }]; }
      return [];
    });
    const mockRouter = {
      canUseAuthSession: true,
      cookieId: 1,
      cookieSource: 'workspace:3:pool:1',
      _authState: {},
      requestJson: async () => ({ ok: true, status: 200, usedAuthCookie: true, data: {} })
    };
    const { runZoneABurst, isZoneADisabled } = createZoneABurstRunner({
      sql, router: mockRouter, wid: 3, cookieId: 1, cookieSource: 'workspace:3:pool:1',
      isRateLimitError: (e) => Number(e?.status || 0) === 429
    });
    await assert.rejects(
      () => runZoneABurst(async () => { throw Object.assign(new Error('HTTP 429'), { status: 429 }); }),
      /HTTP 429/
    );
    assert.equal(cooldownCalls.length, 1, 'Single thrown bare 429 must immediately trip cooldown strictly once (threshold = 1), not twice');
    assert.equal(mockRouter._authState.consecutive429Count, 1, 'Single thrown bare 429 must increment consecutive429Count strictly to 1, not double-count to 2');
    assert.equal(isZoneADisabled(), true, 'Zone-A burst runner must disable Zone-A once thrown 429 trips cooldown');
  });

  it('shares router._authHooks in refreshNewbornLaunchpadFeed and flushes ephemeral fetchWithRetry telemetry', async () => {
    resetAllPinterestCircuitBreakers();
    try {
      const cooldownCalls = [];
      const flushCalls = [];
      const sql = createMockSql((q, vals) => {
        if (/FROM workspace_cookie_pool/i.test(q)) return [{ id: 1, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null, aimd_target_rps: 2.0, aimd_generation: 1, backoff_strike_count: 0 }];
        if (/auth_cooldown_until\s*=\s*GREATEST/i.test(q)) { cooldownCalls.push(q); return [{ id: 1, aimd_target_rps: Number(vals?.[0] ?? 1.0), aimd_generation: 2, backoff_strike_count: Number(vals?.[1] ?? 1), auth_cooldown_until: new Date(Date.now() + 90_000).toISOString() }]; }
        if (/auth_daily_requests\s*=/i.test(q)) { flushCalls.push(q); return []; }
        return [];
      });
      await refreshNewbornLaunchpadFeed(sql, {
        workspaceId: 4,
        routerOptions: {
          fetchImpl: async () => mkRes(429, {}),
          env: { PINTEREST_COOKIE: '_auth=1; _pinterest_sess=valid_sess_1234567890' }
        },
        harvestTrendsFn: async () => ({ ok: true, trends: [] }),
        harvestZeroQueryFn: async (r) => {
          await r.requestJson('https://www.pinterest.com/resource/InterestResource/get/', { zone: 'ZERO_COOKIE' });
          await r.requestJson('https://www.pinterest.com/resource/InterestResource/get/', { zone: 'ZERO_COOKIE' });
          return { ok: true, popular_terms: [], ideas_for_you_terms: [] };
        }
      });
      assert.equal(cooldownCalls.length, 0, 'Launchpad ZERO_COOKIE 429s must never trip global Auth cooldown');

      const data = await fetchWithRetry(
        'https://www.pinterest.com/resource/RelatedModulesResource/get/',
        { Cookie: '_auth=1; _pinterest_sess=ephemeral_sess_1234567890' },
        1,
        {
          sql,
          workspaceId: 4,
          cookieId: 1,
          cookieSource: 'workspace:4:pool:1',
          fetchImpl: async () => mkRes(200, { resource_response: { data: [{ id: '123456789012' }] } })
        }
      );
      assert.ok(data?.resource_response);
      assert.equal(flushCalls.length, 1, 'Ephemeral fetchWithRetry authHooks must flush telemetry in finally');
    } finally {
      resetAllPinterestCircuitBreakers();
    }
  });
});

describe('123.2 P1-2: executeDualSerpPasses & crawlKeywordSERP Forward authSignatureDict for Guest Promoted Ads', () => {
  it('returns authSignatureDict from executeDualSerpPasses and resolves Guest e1_* promoted ads in crawlKeywordSERP', async () => {
    const adSig = '11223344556677889900aabbccddeeff';
    const adPinId = '900112233445566778';
    const makeOrg = (i) => {
      const hex = String(i).padStart(32, 'a');
      return {
        type: 'pin', id: `90011223344556${String(i).padStart(4, '0')}`, is_promoted: false, title: `Organic Sofa ${i}`,
        domain: 'orgbrand.com', link: `https://orgbrand.com/sofa-${i}`,
        image_signature: hex, images: { '736x': { url: `https://i.pinimg.com/736x/aa/aa/aa/${hex}.jpg` } },
        pinner: { username: 'orgbrand' }, aggregated_pin_data: { aggregated_stats: { saves: 120 + i } }
      };
    };
    // 10 organic pins fill targetCount=10; 11th Auth pin is excluded from preparedPins & authPromoted,
    // so ONLY authSignatureDict holds adSig -> adPinId!
    const authOrganicTop10 = Array.from({ length: 10 }, (_, idx) => makeOrg(idx + 1));
    const authPinBeyondTarget = {
      type: 'pin', id: adPinId, is_promoted: false, title: 'Beyond-Target Sofa',
      domain: 'adbrand.com', link: 'https://adbrand.com/sofa',
      image_signature: adSig, images: { '736x': { url: `https://i.pinimg.com/736x/11/22/33/${adSig}.jpg` } },
      pinner: { username: 'adbrand' }
    };
    const guestItemAd = {
      type: 'pin', id: 'e1_opaque_promoted_token', is_promoted: true, title: 'Sponsored Sofa',
      domain: 'adbrand.com', link: 'https://adbrand.com/sofa',
      image_signature: adSig, images: { '736x': { url: `https://i.pinimg.com/736x/11/22/33/${adSig}.jpg` } }
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      const hasAuth = String(init?.headers?.Cookie || init?.headers?.cookie || '').includes('_auth=1');
      if (String(url).includes('BaseSearchResource')) {
        return mkRes(200, {
          resource_response: {
            data: { results: hasAuth ? [...authOrganicTop10, authPinBeyondTarget] : [guestItemAd, ...authOrganicTop10.map((p, idx) => ({ ...p, id: `e1_org_guest_${idx}` }))] },
            bookmark: '-end-'
          }
        });
      }
      return mkRes(200, { resource_response: { data: {} } });
    };
    try {
      const dualSql = createMockSql((q) => (/SELECT cookie_health/i.test(q) ? [{ cookie_health: 'valid', auth_cooldown_until: null }] : []));
      const dualRes = await executeDualSerpPasses(dualSql, {
        workspaceId: 1, keywordId: 55, keywordText: 'linen sofa', query: 'linen sofa',
        rawCookie: '_auth=1; _pinterest_sess=test_cookie_for_dual_pass_12345',
        targetCount: 10, maxPages: 1
      });
      assert.ok(dualRes.authSignatureDict instanceof Map, 'executeDualSerpPasses must return authSignatureDict');
      assert.equal(dualRes.authSignatureDict.get(adSig)?.[0]?.pin_id, adPinId, 'authSignatureDict must index beyond-target Auth pin signature -> numeric pin_id');

      const crawlSql = createMockSql((q) => {
        if (/INSERT INTO workspace_keywords[\s\S]*crawl_lease_token/i.test(q)) return [{ id: 55 }];
        if (/FROM tracked_keywords tk/i.test(q)) {
          return [{ id: 55, keyword: 'linen sofa', target_pin_count: 10, capture_promoted_ads: true, first_tracked_at: '2026-12-01T00:00:00Z', metadata: {}, has_any_campaign_folder: false }];
        }
        if (/SELECT cookie_health/i.test(q)) return [{ cookie_health: 'valid', auth_cooldown_until: null }];
        if (/COUNT\(\*\)::int AS cnt/i.test(q)) return [{ cnt: 0 }];
        return [];
      });
      const crawlOut = await crawlKeywordSERP(crawlSql, 55, {
        workspaceId: 1, cookie: '_auth=1; _pinterest_sess=test_cookie_for_dual_pass_12345',
        max_serp_pins: 10, skip_top_enrich: true, probeNewCreators: false, enable_newborn_capture: false
      });
      assert.equal(crawlOut.success, true);
      const promoCall = crawlSql.calls.find((c) => /INSERT INTO keyword_serp_promoted_pins/i.test(c.sql));
      assert.ok(promoCall, 'Promoted pins upsert must execute');
      const unwrapJson = (v) => {
        if (Array.isArray(v)) return v;
        if (v && typeof v === 'object' && 'value' in v) return v.value;
        if (typeof v === 'string' && v.startsWith('[')) { try { return JSON.parse(v); } catch (_) { return null; } }
        return null;
      };
      const promoRows = promoCall.values.map(unwrapJson).find((v) => Array.isArray(v)) || [];
      const guestAdRow = promoRows.find((r) => r?.metadata?.seen_in_guest === true && r?.image_signature === adSig);
      assert.equal(guestAdRow?.pin_id, adPinId, 'crawlKeywordSERP must forward authSignatureDict so Guest e1_* promoted ad resolves to Auth numeric pin_id');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('123.3 P1-3: Atomic Intake Rollback Reverts keyword_expansions & Existing Folder source_cluster_id', () => {
  it('captures prior keyword_expansions snapshot, restores it BEFORE reaping tracked_keywords, and omits premature waiting_for_serp last_run_id write', async () => {
    const linkSql = createMockSql((q) => (/UPDATE keyword_expansions/i.test(q)
      ? [{ id: 701, folder_id: null, seed_keyword_id: null, tracked_keyword_id: null, next_folder_id: 99, next_seed_keyword_id: 501, next_tracked_keyword_id: 502 }]
      : []));
    const linked = await linkKeywordExpansionsOnIntakeTx(linkSql, {
      workspaceId: 2, folderId: 99, clusterId: 12,
      registeredKeywords: [{ id: 501, keyword: 'boho lamp' }, { id: 502, keyword: 'boho rattan lamp' }]
    });
    assert.equal(linked.updatedCount, 1);
    assert.equal(linked.priorExpansions[0].id, 701);
    assert.match(linkSql.calls[0].sql, /ORDER BY ke\.id ASC\s+FOR UPDATE/i);

    const callOrder = [];
    const rbSql = createMockSql((q) => {
      if (/UPDATE keyword_expansions/i.test(q)) { callOrder.push('restore_expansions'); return [{ id: 701 }]; }
      if (/UPDATE keyword_folders[\s\S]*SET source_cluster_id = NULL/i.test(q)) { callOrder.push('restore_folder_cluster'); return [{ id: 88 }]; }
      if (/DELETE FROM tracked_keywords/i.test(q)) { callOrder.push('reap_tracked'); return [{ id: 501 }]; }
      return [];
    });
    await rollbackSurgicalIntakeBatch(rbSql, {
      batchDelta: {
        workspaceId: 2, batchId: 'b_2_test', targetFolderId: 88,
        newlyInsertedTrackedKeywordIds: [501], newlyInsertedWorkspaceKeywordIds: [501], newlyInsertedFolderItemKeywordIds: [501],
        priorKeywordExpansions: linked.priorExpansions,
        stampedSourceClusterFolder: { folderId: 88, sourceClusterId: 12 }
      }
    });
    assert.deepEqual(callOrder, ['restore_expansions', 'restore_folder_cluster', 'reap_tracked'],
      'Rollback must restore keyword_expansions & folder source_cluster_id BEFORE reaping tracked_keywords');

    const revDirect = await restoreIntakeExpansionsAndFolderClusterTx(rbSql, { workspaceId: 2, priorExpansions: [] });
    assert.deepEqual(revDirect, { restoredExpansions: 0, restoredFolderCluster: false });

    const stageSql = createMockSql((q) => {
      if (/FROM newborn_keyword_clusters/i.test(q)) return [{ id: 12, workspace_id: 2, folder_id: 88, country: 'GB' }];
      if (/FROM keyword_folders/i.test(q)) return [{ id: 88, workspace_id: 2, newborn_crawl_enabled: true, metadata: {} }];
      if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 777, workspace_id: 2, status: 'waiting_for_serp' }];
      return [];
    });
    const staged = await createFleetBackedNewbornRun(stageSql, {
      workspaceId: 2, folderId: 88, clusterId: 12, seedQueries: ['boho lamp'],
      chainedAfterIntakeBatchId: 'intake_ws2_batch1',
      env: { GITHUB_PAT: 'ghp_test', GITHUB_REPOSITORY: 'org/repo' }
    });
    assert.equal(staged.status, 'waiting_for_serp');
    assert.equal(stageSql.calls.some((c) => /UPDATE newborn_keyword_clusters SET last_run_id/i.test(c.sql)), false,
      'waiting_for_serp staging must NOT prematurely overwrite cluster.last_run_id before SERP dispatches');
  });
});

describe('123.4 P1-4: Chained Workflow Zero-Task Handoff, Idempotent 504 Retry, Cancel Race & Reaper Safety', () => {
  it('keeps workflow consolidate fan-out active on task_count == 0 for chained runs and deduplicates 504 handoff retries', async () => {
    const wfCheck = verifyWorkflowVaultAndDualModeHygiene();
    assert.equal(wfCheck.ok, true, 'Workflow hygiene gate must verify zero-task chained consolidate fan-out');

    _resetFanoutBurstWindowForTest();
    let runStatus = 'waiting_for_serp';
    const dispatches = [];
    const sql = createMockSql((q) => {
      if (/UPDATE newborn_runs[\s\S]*status = 'queued'/i.test(q)) {
        if (runStatus !== 'waiting_for_serp') return [];
        runStatus = 'queued';
        return [{ id: 601, workspace_id: 1, folder_id: 14, cluster_id: null, shards_total: 2 }];
      }
      if (/SELECT id, workspace_id, folder_id, cluster_id, shards_total, status/i.test(q)) {
        return runStatus === 'queued' ? [{ id: 601, workspace_id: 1, folder_id: 14, cluster_id: null, shards_total: 2, status: 'queued' }] : [];
      }
      return [];
    });
    const dispatchFn = async (_env, req) => { dispatches.push(req.workflowFile); return { ok: true, status: 204 }; };
    const probes = {
      creators: async () => ({ due: 5 }),
      domains: async () => ({ due: 5 }),
      taxonomy: async () => ({ due: 5 })
    };
    const r1 = await executePostCrawlFanout({ sql, env: {}, workspaceId: 1, folderId: 14, intakeBatchId: 'batch_504', dispatchWorkflowFn: dispatchFn, probes });
    const r2 = await executePostCrawlFanout({ sql, env: {}, workspaceId: 1, folderId: 14, intakeBatchId: 'batch_504', dispatchWorkflowFn: dispatchFn, probes });
    assert.equal(r1.deferred_for_chained_newborn, true);
    assert.equal(r2.deferred_for_chained_newborn, true, '504 retry must still defer Stage-3 enrichment instead of double-firing');
    assert.deepEqual(dispatches, ['newborn-hunter.yml'], 'Retry must neither re-dispatch newborn-hunter nor fire Stage-3 prongs early');
    const directRetry = await handoffChainedNewbornRunIfWaiting({ sql, env: {}, workspaceId: 1, intakeBatchId: 'batch_504', dispatchWorkflowFn: dispatchFn });
    assert.equal(directRetry.already_handed_off, true);
  });

  it('guards reapStaleNewbornRuns with FOR UPDATE SKIP LOCKED + chained fail-forward and Stage-0 cancel race', async () => {
    const bgTasks = [];
    const reapSql = createMockSql((q) => (/UPDATE newborn_runs nr/i.test(q)
      ? [{ id: 801, prev_status: 'queued', workspace_id: 2, folder_id: 33, chained_after_intake_batch_id: 'batch_x' }]
      : []));
    const reaped = await reapStaleNewbornRuns(reapSql, { workspaceId: 2, ctx: { waitUntil: (p) => bgTasks.push(Promise.resolve(p)) } });
    assert.equal(reaped.reapedCount, 1);
    assert.match(reapSql.calls[0].sql, /FOR UPDATE SKIP LOCKED/i);
    assert.match(reapSql.calls[0].sql, /AND nr\.status = ts\.prev_status/i);
    assert.equal(bgTasks.length, 1, 'Reaping a chained run in queued state must fail-forward Stage-3 fan-out');
    await Promise.allSettled(bgTasks);

    let selectCount = 0;
    const cancelRaceSql = createMockSql((q) => {
      if (/FROM newborn_runs/i.test(q) && !/UPDATE/i.test(q)) {
        selectCount++;
        return selectCount === 1
          ? [{ id: 802, workspace_id: 2, folder_id: 33, run_type: 'discovery', status: 'queued', cancel_requested_at: null, selected_keywords: ['keto'], config_snapshot: {}, shards_total: 2 }]
          : [{ status: 'cancelled', cancel_requested_at: new Date().toISOString() }];
      }
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, newborn_settings: {}, pin_graph_rules: {} }];
      return [];
    });
    const stage0 = await runNewbornFleetDispatch({ sql: cancelRaceSql, parsedArgs: { targetMode: 'db_run', runId: 802, force: true, workspaceId: 2 }, env: {} });
    assert.equal(stage0.taskCount, 0, 'Concurrently cancelled run must not dispatch shards');
    assert.equal(stage0.skipReason, 'run_cancelled');
  });
});

describe('123.5 P1-5 & P2-6..8: Active-Only Owner, Zero claimed_domains Bleed, Non-US Hydration, LIKE Escape & Active SERP Auto-Link', () => {
  it('filters active non-deleted cp_do in dossier-domain-summary and ignores global metadata.claimed_domains', async () => {
    const pinSql = createMockSql(() => []);
    await loadPinMasterAndDomainSummary(pinSql, '123456789012', 1);
    assert.match(pinSql.calls[0].sql, /dom_owner_prof\.profile_status = 'active'[\s\S]*dom_owner_prof\.deleted_at IS NULL/i);

    const compSql = createMockSql(() => []);
    const formatted = await enrichAndFormatCompetitorRows(compSql, [{
      id: 9, username: 'alpha_creator', website_url: 'https://alpha.com/',
      metadata: { domain_verified: true, claimed_domains: ['leaked-ws2.com'] },
      profile_status: 'active', deleted_at: null
    }], 1);
    assert.deepEqual(formatted[0].verified_domains, ['alpha.com'], 'competitors-crud-helpers must never read global metadata.claimed_domains');
  });

  it('hydrates non-US countries with US fallback in intake & SERP dossier, resolves cluster country in finalizeTaxonomyHarvest, escapes LIKE wildcards, and filters active SERP pins in autoLinkSerpCreatorsToFoldersBatch', async () => {
    const gbSql = createMockSql((q, vals) => {
      if (/FROM UNNEST/i.test(q)) {
        const cc = vals.find((v) => v === 'GB' || v === 'US');
        if (cc === 'GB') return [{ term: 'tea cups', slug: 'tea-cups', mapped: true, pit_interest_id: '777', pit_search_volume: 4200, breadcrumbs: [], pit_updated_at: new Date().toISOString() }];
        if (cc === 'US') return [{ term: 'us only term', slug: 'us-only-term', mapped: true, pit_interest_id: '888', pit_search_volume: 9100, breadcrumbs: [], pit_updated_at: new Date().toISOString() }];
      }
      return [];
    });
    const payloads = await buildNewTrackedInsertPayloadsTx(gbSql, {
      missingToInsert: [{ keyword: 'tea cups', category: 'Home' }, { keyword: 'us only term', category: 'Home' }],
      workspaceId: 1, country: 'GB'
    });
    assert.equal(payloads.find((p) => p.keyword === 'tea cups')?.interest_id, '777');
    assert.equal(payloads.find((p) => p.keyword === 'us only term')?.interest_id, '888');

    const serpSql = createMockSql((q, vals) => {
      if (/FROM workspace_keywords/i.test(q) && !/FROM tracked_keywords tk/i.test(q)) return [{ id: 10, keyword_id: 10 }];
      if (/FROM tracked_keywords tk/i.test(q)) return [{ id: 10, keyword: 'tea cups', metadata: { intake_ws_1: { country: 'GB' } } }];
      if (/FROM UNNEST/i.test(q) && vals.includes('GB')) return [{ term: 'tea cups', slug: 'tea-cups', mapped: true, pit_interest_id: '777', pit_search_volume: 4200, breadcrumbs: [], pit_updated_at: new Date().toISOString() }];
      return [];
    });
    const serpOut = await getKeywordSERPComparison(serpSql, 10, { workspaceId: 1 });
    assert.equal(serpOut.keyword.interest_id, '777', 'SERP dossier must hydrate using keyword intake country GB');

    const finSql = createMockSql((q) => {
      if (/FROM newborn_keyword_clusters/i.test(q)) return [{ id: 5, cluster_id: 5, workspace_id: 1, seed_keyword: 'tea cups', country: 'GB', idea_page: {}, metadata: {} }];
      return [];
    });
    await finalizeTaxonomyHarvest(finSql, { slugs: ['tea-cups'], mode: 'cluster_sync', workspaceId: 1, clusterId: 5, country: '' });
    const pitCacheCall = finSql.calls.find((c) => /FROM pinterest_interest_taxonomy/i.test(c.sql));
    assert.ok(pitCacheCall && pitCacheCall.values.includes('GB'), 'finalizeTaxonomyHarvest must resolve cluster country GB before reading taxonomy cache');

    const likeSql = createMockSql(() => []);
    await queryClusterKeywordsPage(likeSql, { clusterId: 5, workspaceId: 1, q: '50%_off\\deal' });
    const pageCall = likeSql.calls.find((c) => /LIKE/i.test(c.sql));
    assert.match(pageCall.sql, /ESCAPE '\\'/);
    assert.ok(pageCall.values.includes('%50\\%\\_off\\\\deal%'));

    const linkCreatorSql = createMockSql((q) => (/SELECT DISTINCT ef\.workspace_id/i.test(q) ? [{ workspace_id: 1 }] : []));
    await linkSpecificCreatorsToEligibleFoldersSql(linkCreatorSql, [{ competitor_id: 11, username: 'chef_one' }]);
    const linkInsCall = linkCreatorSql.calls.find((c) => /INSERT INTO folder_competitor_items/i.test(c.sql));
    assert.ok(linkInsCall, 'linkSpecificCreatorsToEligibleFoldersSql must execute set-based folder_competitor_items insert');
    assert.match(linkInsCall.sql, /ksp\.is_displaced = FALSE/i);
  });
});

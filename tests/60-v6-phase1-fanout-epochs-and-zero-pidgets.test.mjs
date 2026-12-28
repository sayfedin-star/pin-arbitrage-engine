/**
 * tests/60-v6-phase1-fanout-epochs-and-zero-pidgets.test.mjs
 *
 * Wave 1.3 Slice B — Phase 1D Offline Behavioral Test Suite (< 450 LOC, zero node:fs):
 * 1. Zero-Pidgets Dual-SERP guest resolution lock (`serp-guest-resolver.mjs` + `serp-crawler-dual.mjs`).
 * 2. Unified 3-pronged post-crawl fan-out (`POST /api/cache/post-crawl-fanout`), auth/validation,
 *    folder & multi-workspace keyword resolution, sync flush, 20s burst coalescing & parallel selective dispatch.
 * 3. Async cache-epoch stale-write guard on `TtlSingleflightCache` (`taxonomy`, `newborn`, `watchlist`)
 *    & `mapEdgePrefixToRegistryScopes`.
 * 4. All 7 operational workflow contracts (`validateWorkflowChoiceInputs` & `dispatchGitHubWorkflow`)
 *    & `/api/health` 4-gate VM suspend idle telemetry.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  extractGuestOrganicCandidates,
  buildAuthSignatureDictionary,
  resolveGuestCandidatesWithMultiSignal
} from '../src/modules/keywords/serp-guest-resolver.mjs';
import { executeDualSerpPasses } from '../src/modules/keywords/serp-crawler-dual.mjs';
import {
  POST_CRAWL_FANOUT_PATH,
  executePostCrawlFanout,
  _resetFanoutBurstWindowForTest
} from '../src/modules/fanout/post-crawl-fanout.mjs';
import { TtlSingleflightCache } from '../src/lib/ttl-cache.mjs';
import {
  getWorkspaceScopeEpoch, isStaleAgainstEpoch, _resetCacheEpochsForTest
} from '../src/lib/cache-epochs.mjs';
import {
  crossoverCache, scopedTaxonomyCache, pulseMemoryCache,
  creatorIntelligenceCache, pinDossierCache, trendsCache,
  invalidateWorkspaceCaches
} from '../src/lib/cache-registry.mjs';
import { getCachedOrFetch, invalidateEdgeCache, invalidateWorkspaceEdgeCache } from '../src/http/security-and-response.mjs';
import { validateWorkflowChoiceInputs, dispatchGitHubWorkflow } from '../src/http/github-workflow.mjs';
import { TEST_API_KEY, TEST_SHIELD_PIN, createMockSql, loginTestSession, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const SIG_AUTH = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const SIG_DB = '1029384756aabbccddeeff0011223344';
const SIG_UNRESOLVED = 'ffeeddccbbaa99887766554433221100';
const imgForSig = (sig) => `https://i.pinimg.com/736x/${sig.slice(0, 2)}/${sig.slice(2, 4)}/${sig.slice(4, 6)}/${sig}.jpg`;
const mkDeferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };

describe('60. V6 Phase 1D — Zero-Pidgets Dual-SERP, Unified Fan-Out, Cache Epochs & 7 Workflow Contracts', () => {
  it('1. locks Zero Pidgets outbound HTTP calls in Dual-SERP Guest resolution (Auth sig map + UMP DB lookup)', async () => {
    const authRaw = [
      {
        type: 'pin', id: '100000000000101', title: 'Organic Match A', domain: 'decorstudio.com',
        link: 'https://decorstudio.com/cozy-living', images: { '736x': { url: imgForSig(SIG_AUTH) } },
        pinner: { username: 'studio_a', is_advertiser: true },
        aggregated_pin_data: { aggregated_stats: { saves: 420 } }, is_promoted: true
      },
      {
        type: 'pin', id: '100000000000102', title: 'Lower-Rank Tie', domain: 'otherblog.com',
        link: 'https://otherblog.com/alt', images: { '736x': { url: imgForSig(SIG_AUTH) } },
        pinner: { username: 'other_user' }, aggregated_pin_data: { aggregated_stats: { saves: 900 } }
      }
    ];
    const guestRaw = [
      { type: 'pin', id: '200000000000201', title: 'Direct Numeric', domain: 'directsite.com', link: 'https://directsite.com/p1', images: { '736x': { url: 'https://i.pinimg.com/736x/11/22/33/11223344556677889900aabbccddeeff.jpg' } } },
      { type: 'pin', id: 'e1_token_auth_match', title: 'Guest Auth Sig', domain: 'decorstudio.com', link: 'https://decorstudio.com/cozy-living', images: { '736x': { url: imgForSig(SIG_AUTH) } }, pinner: { username: 'studio_a' } },
      { type: 'pin', id: 'e1_token_db_match', title: 'Guest UMP Sig', domain: 'craftlab.io', link: 'https://craftlab.io/lamp', images: { '736x': { url: imgForSig(SIG_DB) } }, pinner: { username: 'craftlab' } },
      { type: 'pin', id: 'e1_token_unresolved', title: 'Unresolved Pin', domain: 'mystery.org', link: 'https://mystery.org/new', images: { '736x': { url: imgForSig(SIG_UNRESOLVED) } } }
    ];

    const authDict = buildAuthSignatureDictionary(authRaw);
    const { candidates, e1TokenCount, numericCount } = extractGuestOrganicCandidates(guestRaw, { targetCount: 25 });
    assert.deepEqual([candidates.length, e1TokenCount, numericCount], [4, 3, 1]);

    const umpSql = createMockSql((q) => (/JOIN universal_master_pins ump/i.test(q) ? [{ image_signature: SIG_DB, pin_id: '300000000000303' }] : []));
    const outboundCalls = [];
    const resolution = await withMockedGlobalFetch(async (url) => {
      outboundCalls.push(String(url));
      throw new Error(`Forbidden outbound HTTP call during guest resolution: ${url}`);
    }, async () => resolveGuestCandidatesWithMultiSignal(umpSql, {
      workspaceId: 2, keywordId: 44, guestCandidates: candidates, authSignatureDict: authDict
    }));

    assert.equal(outboundCalls.length, 0, 'Guest e1 resolver must make strictly 0 outbound HTTP / Pidgets calls when no unresolved creator_username exists');
    assert.equal(umpSql.calls.length, 2, 'Tier 2 queries universal_master_pins then keyword_popular_pins_history for remaining unresolved signatures');
    assert.match(umpSql.calls[0].sql, /JOIN universal_master_pins ump[\s\S]*ump\.image_signature = g\.image_signature/i);
    assert.match(umpSql.calls[1].sql, /FROM keyword_popular_pins_history kpph/i);
    assert.deepEqual(resolution.stats, {
      total_guest_organic: 4, direct_numeric: 1,
      tier0_auth_dict_resolved: 1, tier1_nested_resolved: 0, tier2_ump_sig_resolved: 1, tier3_pidgets_resolved: 0,
      tier1_auth_sig_resolved: 1, tier2_db_sig_resolved: 1, resolved_count: 3, unresolved_count: 1
    });
    const byTier = Object.fromEntries(resolution.resolvedGuestPins.map((p) => [p.resolution_tier, p]));
    assert.equal(byTier.direct_numeric.pin_id, '200000000000201');
    assert.equal(byTier.auth_page1_sig.pin_id, '100000000000101', 'Domain+creator tie-breaker beats unrelated higher-save pin');
    assert.equal(byTier.auth_page1_sig.raw_item.is_promoted, false, 'Promoted ad markers stripped on auth raw_item reuse');
    assert.equal(byTier.ump_signature_index.pin_id, '300000000000303');
    assert.equal(resolution.unresolvedGuestPins[0].image_signature, SIG_UNRESOLVED);

    // Full Dual-SERP pass lock: strictly BaseSearchResource/get only, 0 Pidgets calls
    const dualUrls = [];
    const dualSql = createMockSql((q) => (/JOIN universal_master_pins ump/i.test(q) ? [{ image_signature: SIG_DB, pin_id: '300000000000303' }] : []));
    const dualRes = await withMockedGlobalFetch(async (input, init) => {
      const u = String(typeof input === 'string' ? input : input?.url || '');
      dualUrls.push(u);
      assert.equal(/widgets\.pinterest\.com|pidgets/i.test(u), false, 'Dual-SERP must never call Pidgets');
      const hasCookie = Boolean(init?.headers?.Cookie || init?.headers?.cookie);
      const results = hasCookie ? [{ ...authRaw[0], is_promoted: false }] : guestRaw;
      return new Response(JSON.stringify({ resource_response: { data: { results }, bookmark: '-end-' } }), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }, async () => executeDualSerpPasses(dualSql, {
      workspaceId: 2, keywordId: 44, keywordText: 'cozy living', query: 'cozy%20living',
      rawCookie: '_pinterest_sess=test_sess_val; csrftoken=csrf123; _auth=1',
      targetCount: 25, maxPages: 1, excludePromoted: true,
      excludeBoardsAndSuggestions: true, excludeIgnoredPins: true, ignoredPinSet: new Set()
    }));

    assert.equal(dualUrls.length, 2, 'Exactly 1 Auth + 1 Guest BaseSearchResource request');
    assert.ok(dualUrls.every((u) => u.includes('/resource/BaseSearchResource/get/')));
    assert.equal(dualRes.guestResolution.stats.resolved_count, 3);
  });

  it('2. enforces POST /api/cache/post-crawl-fanout auth, validation, folder/multi-WS resolution, sync flush, 20s coalescing & parallel selective dispatch', async () => {
    _resetCacheEpochsForTest();
    _resetFanoutBurstWindowForTest();

    const ghDispatches = [];
    const multiWsSql = createMockSql((q, values) => {
      if (/SELECT workspace_id FROM keyword_folders/i.test(q)) return values[0] === 12 ? [{ workspace_id: 2 }] : [];
      if (/FROM keyword_folders kf/i.test(q)) return [{ folder_id: 12, folder_meta: {}, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true }];
      if (/SELECT DISTINCT workspace_id FROM workspace_keywords/i.test(q)) return values[0] === 77 ? [{ workspace_id: 1 }, { workspace_id: 3 }] : [];
      if (/FROM workspaces w/i.test(q) || /FROM workspace_settings/i.test(q)) return [{ taxonomy_refresh_days: 7, taxonomy_scope_include_related: true, folder_meta: {} }];
      if (/FROM slugged s/i.test(q)) return [{ has_due: true }];
      if (/SELECT EXISTS/i.test(q) && /valid_handles/i.test(q)) return [{ has_due: true }];
      if (/SELECT EXISTS/i.test(q) && /ext_domains/i.test(q)) return [{ has_due: false }];
      return [];
    });

    const app = await createPooledTestApp({ sql: multiWsSql, env: { GITHUB_TOKEN: 'ghp_fanout_test_token', GITHUB_REPOSITORY: 'owner/repo' } });
    try {
      assert.equal((await app.inject({ method: 'POST', url: POST_CRAWL_FANOUT_PATH, payload: { workspace_id: 1 } })).statusCode, 401);

      const sess = await loginTestSession(app, { pin: TEST_SHIELD_PIN, remoteAddress: '198.51.100.60' });
      const sessRes = await app.inject({
        method: 'POST', url: POST_CRAWL_FANOUT_PATH,
        headers: {
          host: 'app.hymum.com', origin: 'https://app.hymum.com', 'sec-fetch-site': 'same-origin',
          cookie: sess.cookie, 'x-pae-csrf': sess.csrfToken, 'content-type': 'application/json'
        },
        payload: { workspace_id: 1 }
      });
      assert.equal(sessRes.statusCode, 403, 'Browser session must be rejected with 403');

      const edgeCookieRes = await app.inject({
        method: 'POST', url: POST_CRAWL_FANOUT_PATH,
        headers: { 'x-api-key': TEST_API_KEY, 'x-pae-edge-auth': 'cookie', 'content-type': 'application/json' },
        payload: { workspace_id: 1 }
      });
      assert.equal(edgeCookieRes.statusCode, 403, 'Edge cookie-auth header must be rejected even with x-api-key');

      for (const badPayload of [
        { workspace_id: 0 }, { workspace_id: -3 }, { workspace_id: 'abc' },
        { folder_id: 0 }, { folder_id: 1.5 }, { keyword_id: -9 },
        { workspace_id: 1, run_id: 0 }, { workspace_id: 1, intake_batch_id: 'bad batch!' },
        { workspace_id: 1, source: 123 }, { workspace_id: 1, scopes: [42] }
      ]) {
        const badRes = await app.inject({
          method: 'POST', url: POST_CRAWL_FANOUT_PATH,
          headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
          payload: badPayload
        });
        assert.equal(badRes.statusCode, 400, `Expected 400 for ${JSON.stringify(badPayload)}`);
      }

      // Folder resolution (folder_id=12 -> ws=2), synchronous flush, selective dispatch (creators+taxonomy due, domains=0)
      crossoverCache.set('ws:2:folder:12', { stale: true });
      crossoverCache.set('ws:9:folder:12', { otherWs: true });
      await withMockedGlobalFetch(async (url, init) => {
        ghDispatches.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
        return new Response(null, { status: 204 });
      }, async () => {
        const res = await app.inject({
          method: 'POST', url: POST_CRAWL_FANOUT_PATH,
          headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
          payload: { folder_id: 12, source: 'keyword_fleet', scopes: ['folders'] }
        });
        assert.equal(res.statusCode, 200);
        const body = res.json();
        assert.deepEqual([body.success, body.flushed, body.workspace_id, body.folder_id], [true, true, 2, 12]);
        assert.equal(crossoverCache.get('ws:2:folder:12'), undefined, 'Affected workspace cache flushed synchronously');
        assert.deepEqual(crossoverCache.get('ws:9:folder:12'), { otherWs: true }, 'Sibling workspace cache untouched');
        assert.ok(body.epochs.scopes.folders >= 1 && getWorkspaceScopeEpoch(9, 'folders') === 0);
        assert.deepEqual([body.dispatched.creators.dispatched, body.dispatched.domains.dispatched, body.dispatched.taxonomy.dispatched], [true, false, true]);
      });

      assert.equal(ghDispatches.length, 2);
      assert.deepEqual(
        ghDispatches.map((c) => [c.url.includes('taxonomy-harvester.yml') ? 'tax' : 'cr', 'skip_wakeup' in c.body.inputs, c.body.inputs.trigger_source, c.body.inputs.workspace_id, c.body.inputs.folder_id]).sort(),
        [['cr', false, 'fanout', '2', '12'], ['tax', false, 'fanout', '2', '12']]
      );

      // Multi-workspace keyword_id resolution (keyword_id=77 -> ws [1, 3])
      scopedTaxonomyCache.set('ws:1:kw:77:tax', { ws: 1 });
      scopedTaxonomyCache.set('ws:3:kw:77:tax', { ws: 3 });
      scopedTaxonomyCache.set('ws:9:kw:77:tax', { ws: 9 });
      await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
        const multiRes = await app.inject({
          method: 'POST', url: POST_CRAWL_FANOUT_PATH,
          headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
          payload: { keyword_id: 77, source: 'keyword_fleet', scopes: ['keywords'] }
        });
        assert.equal(multiRes.statusCode, 200);
        const body = multiRes.json();
        assert.deepEqual(body.workspace_ids, [1, 3]);
        assert.deepEqual([scopedTaxonomyCache.get('ws:1:kw:77:tax'), scopedTaxonomyCache.get('ws:3:kw:77:tax')], [undefined, undefined]);
        assert.deepEqual(scopedTaxonomyCache.get('ws:9:kw:77:tax'), { ws: 9 });
        assert.ok(body.epochs['1'].scopes.keywords >= 1 && body.epochs['3'].scopes.keywords >= 1 && getWorkspaceScopeEpoch(9, 'keywords') === 0);
      });
    } finally {
      await app.close();
      crossoverCache.delete('ws:9:folder:12');
      scopedTaxonomyCache.delete('ws:9:kw:77:tax');
    }

    // Parallel dispatch concurrency + 20s per-(workspaceId, prong) burst coalescing + due>0 filter
    _resetFanoutBurstWindowForTest();
    let nowMs = 1_750_000_000_000;
    let inFlight = 0;
    let maxInFlight = 0;
    const dispatchedCalls = [];
    const dispatchGate = mkDeferred();
    const parallelStub = async (_env, opts) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      dispatchedCalls.push(opts);
      if (dispatchedCalls.length === 2) dispatchGate.resolve();
      await dispatchGate.promise;
      inFlight -= 1;
      return { ok: true, status: 204 };
    };

    const p1 = await executePostCrawlFanout({
      sql: async () => [], env: { GITHUB_TOKEN: 'ghp_t' }, workspaceId: 5, folderId: 21,
      source: 'keyword_fleet', dispatchWorkflowFn: parallelStub, nowFn: () => nowMs,
      probes: {
        creators: async () => ({ due: 3, has_due: true, reason: 'creators_due' }),
        domains: async () => ({ due: 0, has_due: false, reason: 'fresh' }),
        taxonomy: async () => ({ due: 1, has_due: true, reason: 'tracked_keywords_due' })
      }
    });
    assert.equal(maxInFlight, 2, 'Due prongs must dispatch concurrently via Promise.allSettled');
    assert.deepEqual([p1.dispatched.creators.dispatched, p1.dispatched.domains.dispatched, p1.dispatched.taxonomy.dispatched], [true, false, true]);
    assert.deepEqual(dispatchedCalls.map((d) => [d.workflowFile, 'skip_wakeup' in d.inputs, d.inputs.trigger_source]), [
      ['creator-profile-metrics.yml', false, 'fanout'],
      ['taxonomy-harvester.yml', false, 'fanout']
    ]);

    // P2-11 & P2-15: repeat folder 21 coalesces within 120s AND still flushes & bumps epochs; sibling folder 22 & ws-wide 'all' unblocked; ws-wide 'all' coalesces folder 23; ws 6 unblocked; failed 503 does not stamp burst window
    const allDueProbes = { creators: async () => ({ due: 2 }), domains: async () => ({ due: 1 }), taxonomy: async () => ({ due: 1 }) };
    const okDispatch = async (_e, opts) => { dispatchedCalls.push(opts); return { ok: true, status: 204 }; };
    nowMs += 10_000;
    const preEp5 = getWorkspaceScopeEpoch(5, 'folders');
    const p2Same = await executePostCrawlFanout({ sql: async () => [], env: { GITHUB_TOKEN: 'ghp_t' }, workspaceId: 5, folderId: 21, scopes: ['folders'], source: 'keyword_fleet', dispatchWorkflowFn: okDispatch, nowFn: () => nowMs, probes: allDueProbes });
    assert.deepEqual([p2Same.flushed, p2Same.epochs.scopes.folders > preEp5, p2Same.dispatched.creators.coalesced, p2Same.dispatched.taxonomy.coalesced, p2Same.dispatched.domains.dispatched, p2Same.dispatched.creators.retry_after_ms], [true, true, true, true, true, 110_000]);
    assert.equal('skip_wakeup' in dispatchedCalls.at(-1).inputs, false, 'domain-intelligence.yml fanout payload omits staging skip_wakeup');

    const p2Sib = await executePostCrawlFanout({ sql: async () => [], env: { GITHUB_TOKEN: 'ghp_t' }, workspaceId: 5, folderId: 22, source: 'keyword_fleet', dispatchWorkflowFn: okDispatch, nowFn: () => nowMs, probes: allDueProbes });
    assert.deepEqual([p2Sib.dispatched.creators.dispatched, p2Sib.dispatched.taxonomy.dispatched], [true, true]);

    const p2All = await executePostCrawlFanout({ sql: async () => [], env: { GITHUB_TOKEN: 'ghp_t' }, workspaceId: 5, folderId: null, source: 'keyword_fleet', dispatchWorkflowFn: okDispatch, nowFn: () => nowMs, probes: allDueProbes });
    assert.deepEqual([p2All.dispatched.creators.dispatched, p2All.dispatched.domains.dispatched, p2All.dispatched.taxonomy.dispatched], [true, true, true]);
    const p2F23 = await executePostCrawlFanout({ sql: async () => [], env: { GITHUB_TOKEN: 'ghp_t' }, workspaceId: 5, folderId: 23, source: 'keyword_fleet', dispatchWorkflowFn: okDispatch, nowFn: () => nowMs, probes: allDueProbes });
    assert.deepEqual([p2F23.dispatched.creators.coalesced, p2F23.dispatched.domains.coalesced, p2F23.dispatched.taxonomy.coalesced], [true, true, true]);

    const p2Ws6Fail = await executePostCrawlFanout({ sql: async () => [], env: { GITHUB_TOKEN: 'ghp_t' }, workspaceId: 6, folderId: 21, source: 'keyword_fleet', dispatchWorkflowFn: async () => ({ ok: false, status: 503 }), nowFn: () => nowMs, probes: allDueProbes });
    assert.deepEqual([p2Ws6Fail.dispatched.creators.dispatched, p2Ws6Fail.dispatched.creators.status], [false, 503]);
    const p2Ws6Retry = await executePostCrawlFanout({ sql: async () => [], env: { GITHUB_TOKEN: 'ghp_t' }, workspaceId: 6, folderId: 21, source: 'keyword_fleet', dispatchWorkflowFn: okDispatch, nowFn: () => nowMs, probes: allDueProbes });
    assert.deepEqual([p2Ws6Retry.dispatched.creators.dispatched, p2Ws6Retry.dispatched.domains.dispatched, p2Ws6Retry.dispatched.taxonomy.dispatched], [true, true, true]);

    // After 120s window expires (>= 120_000ms), prongs dispatch again; self_source skips own prong
    nowMs += 121_000;
    const p3 = await executePostCrawlFanout({
      sql: async () => [], env: { GITHUB_TOKEN: 'ghp_t' }, workspaceId: 5, source: 'creator_profile_metrics',
      dispatchWorkflowFn: okDispatch, nowFn: () => nowMs,
      probes: { creators: async () => ({ due: 5 }), domains: async () => ({ due: 0 }), taxonomy: async () => ({ due: 2 }) }
    });
    assert.deepEqual([p3.dispatched.creators.skipped, p3.dispatched.taxonomy.dispatched], ['self_source', true]);

    // Track B Decision 4A: chained waiting_for_serp -> queued handoff defers Stage-3 prongs; dispatch failure falls through immediately; no LIMIT 50 cap
    const handoffDispatches = [];
    const chainSql = createMockSql((q) => {
      if (/UPDATE newborn_runs[\s\S]*status = 'queued'/i.test(q)) {
        return [{ id: 811, workspace_id: 5, folder_id: 21, cluster_id: 33, shards_total: 20 }];
      }
      if (/SELECT id FROM workspaces/i.test(q)) return [{ id: 1 }, { id: 2 }];
      return [];
    });
    let prongCalled = false;
    const deferRes = await executePostCrawlFanout({
      sql: chainSql, env: { GITHUB_TOKEN: 'ghp_t' }, workspaceId: 5, folderId: 21,
      intakeBatchId: 'intake_ws_5_chain_1', runId: 811, source: 'keyword_fleet', nowFn: () => nowMs,
      dispatchWorkflowFn: async (_e, opts) => { handoffDispatches.push(opts); return { ok: true, status: 204 }; },
      probes: { creators: async () => { prongCalled = true; return { due: 1 }; }, domains: async () => ({ due: 1 }), taxonomy: async () => ({ due: 1 }) }
    });
    assert.deepEqual([deferRes.deferred_for_chained_newborn, deferRes.chained_newborn_run_id, deferRes.run_id, prongCalled], [true, 811, 811, false]);
    assert.deepEqual([handoffDispatches.length, handoffDispatches[0].workflowFile, handoffDispatches[0].inputs.run_id, handoffDispatches[0].inputs.mode], [1, 'newborn-hunter.yml', '811', 'db_run']);
    assert.ok(chainSql.calls.some((c) => /started_at\s*=\s*NOW\(\)[\s\S]*status\s*=\s*'waiting_for_serp'/i.test(c.sql)));

    const failHandoffRes = await executePostCrawlFanout({
      sql: chainSql, env: { GITHUB_TOKEN: 'ghp_t' }, workspaceId: 5, folderId: 21,
      intakeBatchId: 'intake_ws_5_chain_2', source: 'keyword_fleet', nowFn: () => nowMs + 130_000,
      dispatchWorkflowFn: async (_e, opts) => (opts.workflowFile === 'newborn-hunter.yml' ? { ok: false, status: 503, error: 'gh_down' } : { ok: true, status: 204 }),
      probes: { creators: async () => ({ due: 1 }), domains: async () => ({ due: 0 }), taxonomy: async () => ({ due: 0 }) }
    });
    assert.deepEqual([failHandoffRes.deferred_for_chained_newborn, failHandoffRes.dispatched.creators.dispatched], [false, true]);
    assert.ok(chainSql.calls.some((c) => /UPDATE newborn_runs[\s\S]*status = 'failed'/i.test(c.sql)));

    const decoupledRes = await executePostCrawlFanout({
      sql: chainSql, env: {}, workspaceId: null, folderId: null, keywordId: null,
      probes: { creators: async () => ({ due: 0 }), domains: async () => ({ due: 0 }), taxonomy: async () => ({ due: 0 }) }
    });
    assert.deepEqual([decoupledRes.due_probes_skipped, decoupledRes.workspace_ids], ['global_schedule_decoupled', []]);

    _resetFanoutBurstWindowForTest();
    _resetCacheEpochsForTest();
  });

  it('3. prevents stale in-flight cache poisoning across taxonomy/newborn/watchlist epoch bumps and invalidates edge prefixes', async () => {
    _resetCacheEpochsForTest();

    let edgeHits = 0;
    for (const prefix of ['newborn:inbox', 'watchlist:creators', 'taxonomy:tree']) {
      await getCachedOrFetch(`ws:3:${prefix}`, async () => ({ v: ++edgeHits }), 60_000, 60_000);
      await invalidateWorkspaceEdgeCache(3, prefix);
      await getCachedOrFetch(`ws:3:${prefix}`, async () => ({ v: ++edgeHits }), 60_000, 60_000);
    }
    assert.equal(edgeHits, 6);
    await invalidateEdgeCache();

    for (const scope of ['taxonomy', 'newborn', 'watchlist']) {
      const cache = new TtlSingleflightCache({ maxEntries: 32, scope });
      const keyWs1 = `ws:1:${scope}:item`;
      const keyWs2 = `ws:2:${scope}:item`;
      const gate1 = mkDeferred();
      const gate2 = mkDeferred();
      const preEpoch = getWorkspaceScopeEpoch(1, scope);

      const staleCallerPromise = cache.getOrLoad(keyWs1, async () => { await gate1.promise; return { v: 'stale_pre', scope }; });
      const ws2CallerPromise = cache.getOrLoad(keyWs2, async () => { await gate2.promise; return { v: 'ws2_ok', scope }; });

      // Invalidate workspace 1 while both loaders are in-flight
      invalidateWorkspaceCaches(1, { scopes: [scope] });
      assert.deepEqual([isStaleAgainstEpoch(1, scope, preEpoch), isStaleAgainstEpoch(2, scope, preEpoch)], [true, false]);

      // Post-invalidation caller starts fresh load instead of coalescing onto stale promise
      const freshVal = await cache.getOrLoad(keyWs1, async () => ({ v: 'fresh_post', scope }));
      assert.deepEqual([freshVal, cache.get(keyWs1)], [{ v: 'fresh_post', scope }, { v: 'fresh_post', scope }]);

      // Stale pre-invalidation loader resolves cleanly for its caller WITHOUT poisoning cache
      gate1.resolve();
      assert.deepEqual(await staleCallerPromise, { v: 'stale_pre', scope });
      assert.deepEqual(cache.get(keyWs1), { v: 'fresh_post', scope }, `Stale ${scope} loader must NOT poison cache`);
      assert.equal(cache.set(keyWs1, { poisoned: true }, { expectedEpoch: preEpoch }), null);

      // Sibling workspace 2 writes cleanly without collateral invalidation
      gate2.resolve();
      assert.deepEqual([await ws2CallerPromise, cache.get(keyWs2)], [{ v: 'ws2_ok', scope }, { v: 'ws2_ok', scope }]);
    }

    // Registered caches evict strictly for target workspace & new scope
    scopedTaxonomyCache.set('ws:1:folder:5:tax', { ws: 1 });
    scopedTaxonomyCache.set('ws:2:folder:5:tax', { ws: 2 });
    scopedTaxonomyCache.set('ws:1:kw:9:tax', { ws: 1 });
    trendsCache.set('autumn-decor', { v: 1 });
    invalidateWorkspaceCaches(1, { scopes: ['taxonomy'] });
    assert.deepEqual([scopedTaxonomyCache.get('ws:1:folder:5:tax'), scopedTaxonomyCache.get('ws:1:kw:9:tax'), trendsCache.get('autumn-decor'), scopedTaxonomyCache.get('ws:2:folder:5:tax')], [undefined, undefined, undefined, { ws: 2 }]);

    pulseMemoryCache.set('ws:1:pulse:all:top', { ws: 1 });
    pulseMemoryCache.set('ws:2:pulse:all:top', { ws: 2 });
    invalidateWorkspaceCaches(1, { scopes: ['newborn'] });
    assert.deepEqual([pulseMemoryCache.get('ws:1:pulse:all:top'), pulseMemoryCache.get('ws:2:pulse:all:top')], [undefined, { ws: 2 }]);

    creatorIntelligenceCache.set('ws:1:creator:chef', { ws: 1 });
    pinDossierCache.set('ws:1:pin:999', { ws: 1 });
    creatorIntelligenceCache.set('ws:2:creator:chef', { ws: 2 });
    invalidateWorkspaceCaches(1, { scopes: ['watchlist'] });
    assert.deepEqual([creatorIntelligenceCache.get('ws:1:creator:chef'), pinDossierCache.get('ws:1:pin:999'), creatorIntelligenceCache.get('ws:2:creator:chef')], [undefined, undefined, { ws: 2 }]);

    scopedTaxonomyCache.delete('ws:2:folder:5:tax');
    pulseMemoryCache.delete('ws:2:pulse:all:top');
    creatorIntelligenceCache.delete('ws:2:creator:chef');
    _resetCacheEpochsForTest();
  });

  it('4. validates all 7 operational workflow contracts (<=10 inputs, choices, undeclared rejection) & /api/health 4-gate VM idle telemetry', async () => {
    const validCases = [
      { wf: 'creator-profile-metrics.yml', inputs: { mode: 'due_only', workspace_id: '1', folder_id: '5', force_refresh: 'false', skip_wakeup: 'true', trigger_source: 'fanout' }, bad: { mode: 'invalid_mode' } },
      { wf: 'domain-intelligence.yml', inputs: { mode: 'full', workspace_id: '1', folder_id: '5', max_limit: '100', force_refresh: 'false', skip_wakeup: 'true', trigger_source: 'cron' }, bad: { mode: 'invalid_domain_mode' } },
      { wf: 'taxonomy-harvester.yml', inputs: { mode: 'workspace_sync', workspace_id: '1', folder_id: '', keyword_id: '', cluster_id: '', country: '', force_refresh: 'false', skip_wakeup: 'true', trigger_source: 'manual' }, bad: { trigger_source: 'webhook' } },
      { wf: 'keyword-intelligence-velocity.yml', inputs: { target_keyword: 'sourdough', intake_batch_id: 'b1', max_serp_pins: '25', max_catalog_inspect: '10', enable_serp_harvest: 'true', folder_id: '5', force_refresh: 'false', force_deep_refresh: 'false', workspace_id: '1' }, bad: null },
      { wf: 'crawler-pipeline.yml', inputs: { target_account: 'chef', crawl_mode: 'sharded_boards', max_pages: '5', personal_boards_only: 'true', target_boards: '[]', folder_id: '5', workspace_id: '1' }, bad: { crawl_mode: 'legacy_full' } },
      { wf: 'newborn-hunter.yml', inputs: { mode: 'auto_cycle', query: 'fall decor', shards: '20', run_id: '9', cluster_id: '4', workspace_id: '1', force: 'false' }, bad: { mode: 'unknown_hunt' } },
      { wf: 'related-pins-crawler.yml', inputs: { mode: 'seed_deep', seed_pin_id: '100000000000001', max_pages: '20', workspace_id: '1', folder_id: '5', force_recrawl: 'false' }, bad: { mode: 'bad_related_mode' } }
    ];

    assert.equal(validCases.length, 7);
    for (const [wf, key, choices] of [
      ['crawler-pipeline.yml', 'crawl_mode', ['sharded_boards', 'discovery', 'refresh', 'pulse_only']],
      ['newborn-hunter.yml', 'mode', ['auto_cycle', 'discovery', 'db_run']],
      ['related-pins-crawler.yml', 'mode', ['seed_deep']],
      ['related-pins-crawler.yml', 'trigger_source', ['manual']]
    ]) {
      for (const c of choices) assert.equal(validateWorkflowChoiceInputs(wf, { [key]: c }).ok, true);
    }
    assert.equal(validateWorkflowChoiceInputs('related-pins-crawler.yml', { mode: 'watchlist_pins' }).ok, false);
    assert.equal(validateWorkflowChoiceInputs('related-pins-crawler.yml', { trigger_source: 'overnight' }).ok, false);

    const envGh = { GITHUB_TOKEN: 'ghp_contract_test_token', GITHUB_REPOSITORY: 'owner/repo' };
    let outboundGhCount = 0;
    await withMockedGlobalFetch(async () => { outboundGhCount += 1; return new Response(null, { status: 204 }); }, async () => {
      for (const tc of validCases) {
        assert.ok(Object.keys(tc.inputs).length <= 10, `${tc.wf} must declare <= 10 inputs`);
        assert.equal(validateWorkflowChoiceInputs(tc.wf, tc.inputs).ok, true);
        const okRes = await dispatchGitHubWorkflow(envGh, { workflowFile: tc.wf, inputs: tc.inputs });
        assert.deepEqual([okRes.ok, okRes.status], [true, 204], `${tc.wf} valid contract must dispatch`);

        const beforeBad = outboundGhCount;
        const undeclared = await dispatchGitHubWorkflow(envGh, { workflowFile: tc.wf, inputs: { ...tc.inputs, undeclared_rogue: '1' } });
        assert.deepEqual([undeclared.ok, undeclared.status, outboundGhCount], [false, 400, beforeBad], `${tc.wf} must reject undeclared inputs`);

        if (tc.bad) {
          assert.equal(validateWorkflowChoiceInputs(tc.wf, tc.bad).ok, false);
          const badRes = await dispatchGitHubWorkflow(envGh, { workflowFile: tc.wf, inputs: tc.bad });
          assert.deepEqual([badRes.ok, badRes.status, outboundGhCount], [false, 400, beforeBad], `${tc.wf} must reject invalid choice`);
        }
      }
      assert.equal(validateWorkflowChoiceInputs('creator-profile-metrics.yml', { mode: 123 }).ok, false);
    });
    assert.equal(outboundGhCount, 7);

    // /api/health 4-gate VM idle telemetry: non-resetting self-probes + concurrent active_http_requests tracking
    let clockMs = 1_760_000_000_000;
    const slowGate = mkDeferred();
    const slowStarted = mkDeferred();
    const healthSql = createMockSql((q) => {
      if (/SELECT 1 as alive/i.test(q)) return [{ alive: 1 }];
      if (/FROM workspaces/i.test(q)) { slowStarted.resolve(); return slowGate.promise.then(() => [{ id: 1, name: 'Default' }]); }
      return [];
    });

    const app = await createPooledTestApp({ sql: healthSql, env: { ACTIVITY_NOW_FN: () => clockMs } });
    try {
      clockMs += 90_000;
      const h1 = (await app.inject({ method: 'GET', url: '/api/health', headers: { 'x-api-key': TEST_API_KEY } })).json();
      assert.deepEqual([h1.active_http_requests, h1.seconds_since_last_request], [0, 90]);

      clockMs += 45_000;
      const h2 = (await app.inject({ method: 'GET', url: '/api/health?probe=1', headers: { 'x-api-key': TEST_API_KEY } })).json();
      assert.deepEqual([h2.active_http_requests, h2.seconds_since_last_request], [0, 135]);

      const loopRes = (await app.inject({ method: 'GET', url: '/api/health', remoteAddress: '127.0.0.1' })).json();
      assert.deepEqual([loopRes.active_http_requests, loopRes.seconds_since_last_request], [0, 135]);

      const proxied = (await app.inject({ method: 'GET', url: '/api/health', remoteAddress: '127.0.0.1', headers: { 'x-forwarded-for': '203.0.113.10' } })).json();
      assert.equal(proxied.seconds_since_last_request, undefined, 'Proxied unauth /api/health must not leak idle telemetry');

      const slowReq = app.inject({ method: 'GET', url: '/api/workspaces', headers: { 'x-api-key': TEST_API_KEY } });
      await slowStarted.promise;
      const hDuring = (await app.inject({ method: 'GET', url: '/api/health', headers: { 'x-api-key': TEST_API_KEY } })).json();
      assert.equal(hDuring.active_http_requests, 1, 'In-flight non-health request must increment active_http_requests');

      slowGate.resolve();
      assert.equal((await slowReq).statusCode, 200);
      const hAfter = (await app.inject({ method: 'GET', url: '/api/health', headers: { 'x-api-key': TEST_API_KEY } })).json();
      assert.deepEqual([hAfter.active_http_requests, hAfter.seconds_since_last_request], [0, 0]);
    } finally {
      await app.close();
    }
  });
});

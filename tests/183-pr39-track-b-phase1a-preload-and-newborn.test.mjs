/**
 * tests/183-pr39-track-b-phase1a-preload-and-newborn.test.mjs
 *
 * PR #39 Track B Behavioral Regression Suite — Part 2 (`<= 490 NL`, 0 `node:fs`, 0 public IPv4):
 *  1. Phase 1B pool strictly folder-scoped `campaign_dismissed_pins` exclusion in
 *     `discoverOrderedDueVelocityPins`.
 *  2. Phase 1A chunked `ANY($1::int[])` RTT batch-preload (`ownerWorkspaces`, `maxSerpTopN`,
 *     `keywordCrawlContext`, `ignoredPins`), standalone `crawlKeywordSERP` compatibility,
 *     and Target #1 dead `syncKeywordTopNIntoCampaigns` deletion (keeping `resolveKeywordMaxSerpTopN`).
 *  3. Newborn 10-day cohort inheritance in `initializeFolderKeywordNewbornScheduleTx`.
 *  4. Target #7 Newborn per-shard PinResource ceiling (`MAX_NEWBORN_SHARD_PINRESOURCE = 500`,
 *     single-chunk & cumulative multi-chunk, zero `/settings` `daily_cap`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  resolveKeywordMaxSerpTopN,
  preloadPhase1AShardData,
  runPhase1ASerpHarvestForKeyword
} from '../scripts/lib/keyword-velocity-db.mjs';
import { discoverOrderedDueVelocityPins } from '../scripts/lib/phase1b-due-pins-sql.mjs';
import { runPhase1ASerpBatch } from '../scripts/lib/keyword-velocity-pools.mjs';
import { crawlKeywordSERP } from '../src/modules/keywords/serp-crawler.mjs';
import { initializeFolderKeywordNewbornScheduleTx } from '../src/modules/newborn/cadence-store.mjs';
import { computeNextNewbornRehuntAt } from '../src/modules/newborn/settings-schedule.mjs';
import { enrichAndScoreCandidates } from '../src/modules/newborn/harvester-hydration.mjs';
import { DEFAULT_NEWBORN_SETTINGS } from '../src/modules/newborn/settings-defaults.mjs';
import { evaluateWorkspaceSettingsPayload } from '../scripts/lib/verify-live-evaluators.mjs';
import { createMockSql, okJson, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

function makeOrgPin(i, base = 950000000001) {
  const sig = String(i + 1).padStart(32, 'e');
  return {
    type: 'pin',
    id: String(base + i),
    title: `Organic Pin ${i + 1}`,
    domain: 'decor.example.com',
    link: `https://decor.example.com/p/${i + 1}`,
    images: { orig: { url: `https://i.pinimg.com/originals/aa/bb/cc/${sig}.jpg` } },
    pinner: { username: `creator_${i + 1}` }
  };
}

function makePgFatalErr(code = '42703', msg = 'column "missing" does not exist') {
  return Object.assign(new Error(msg), { code, sqlState: code });
}

describe('183.1 Phase 1B Pool Strictly Folder-Scoped campaign_dismissed_pins Exclusion', () => {
  it('filters campaign_tracked_pins and folder-linked workspace_newborn_pins strictly by (workspace_id, folder_id, pin_id)', async () => {
    const folderSql = createMockSql(() => []);
    await discoverOrderedDueVelocityPins(folderSql, { mode: 'folder_pin_partition', workspaceId: 3, folderId: 19 });

    const ctpCall = folderSql.calls.find((c) => /FROM\s+campaign_tracked_pins\s+ctp/i.test(c.sql));
    const wnpFolderCall = folderSql.calls.find((c) => /FROM\s+workspace_newborn_pins\s+wnp/i.test(c.sql));
    assert.ok(ctpCall && wnpFolderCall, 'folder_pin_partition must query both campaign_tracked_pins and workspace_newborn_pins');

    assert.match(
      ctpCall.sql,
      /NOT EXISTS\s*\(\s*SELECT 1 FROM campaign_dismissed_pins cdp\s+WHERE cdp\.workspace_id = ctp\.workspace_id\s+AND cdp\.folder_id = ctp\.folder_id\s+AND cdp\.pin_id = ctp\.pin_id\s*\)/i,
      'discoverOrderedDueVelocityPins must enforce strictly folder-scoped campaign_dismissed_pins exclusion on ctp'
    );
    assert.match(
      wnpFolderCall.sql,
      /NOT EXISTS\s*\(\s*SELECT 1 FROM campaign_dismissed_pins cdp\s+WHERE cdp\.workspace_id = wnp\.workspace_id\s+AND cdp\.folder_id = \$\d+\s+AND cdp\.pin_id = wnp\.pin_id\s*\)/i,
      'discoverOrderedDueVelocityPins folder_pin_partition must enforce folder-scoped dismissal on wnp'
    );

    const globalSql = createMockSql(() => []);
    await discoverOrderedDueVelocityPins(globalSql, { mode: 'keyword_sweep', workspaceId: 3 });
    const wnpGlobalCall = globalSql.calls.find((c) => /FROM\s+workspace_newborn_pins\s+wnp/i.test(c.sql));
    assert.ok(wnpGlobalCall, 'keyword_sweep must query workspace_newborn_pins');
    assert.match(
      wnpGlobalCall.sql,
      /\(\s*wnp\.folder_id IS NULL\s+OR NOT EXISTS\s*\(\s*SELECT 1 FROM campaign_dismissed_pins cdp\s+WHERE cdp\.workspace_id = wnp\.workspace_id\s+AND cdp\.folder_id = wnp\.folder_id\s+AND cdp\.pin_id = wnp\.pin_id\s*\)\s*\)/i,
      'discoverOrderedDueVelocityPins keyword_sweep must preserve unfoldered pins (folder_id IS NULL) and enforce folder-scoped dismissal otherwise'
    );
  });
});

describe('183.2 Phase 1A Chunked RTT Batch-Preload & Target #1 Dead Plumbing Removal', () => {
  it('preloads ownerWorkspaces, maxSerpTopN, keywordCrawlContext & ignoredPins in chunked ANY($1::int[]) queries with 0 serial per-keyword RTTs', async () => {
    // 1. Direct chunking verification (5 keywords with chunkSize=2 => 3 chunks)
    const ownerChunks = [];
    const topNChunks = [];
    const ctxChunks = [];
    const ignChunks = [];
    const chunkSql = createMockSql((q, vals) => {
      if (/BOOL_OR\(is_active_owner\)/i.test(q)) {
        const ids = vals[0];
        ownerChunks.push(ids);
        return ids.map((kid) => ({ keyword_id: kid, workspace_id: kid % 2 === 0 ? 2 : 1, is_active_owner: true }));
      }
      if (/MAX\(top_n\)::int AS max_top_n/i.test(q) && /GROUP BY keyword_id, workspace_id/i.test(q)) {
        const ids = vals[0];
        topNChunks.push(ids);
        return ids.map((kid) => ({ keyword_id: kid, workspace_id: kid % 2 === 0 ? 2 : 1, max_top_n: 30 }));
      }
      if (/FROM tracked_keywords tk/i.test(q) && /tk\.id = ANY/i.test(q)) {
        const ids = vals[vals.length - 1];
        ctxChunks.push(ids);
        return ids.map((kid) => ({ id: kid, keyword: `kw_${kid}`, target_pin_count: 30, has_any_campaign_folder: true, metadata: {} }));
      }
      if (/FROM keyword_ignored_pins/i.test(q) && /keyword_id = ANY/i.test(q)) {
        const ids = vals[0];
        ignChunks.push(ids);
        return ids.includes(12) ? [{ workspace_id: 2, keyword_id: 12, pin_id: '950000000001' }] : [];
      }
      return [];
    });

    const pre = await preloadPhase1AShardData(chunkSql, [11, 12, 13, 14, 15], { chunkSize: 2 });
    assert.deepEqual(ownerChunks, [[11, 12], [13, 14], [15]]);
    assert.deepEqual(topNChunks, [[11, 12], [13, 14], [15]]);
    assert.deepEqual(ignChunks, [[11, 12], [13, 14], [15]]);
    assert.ok(ctxChunks.length >= 2);
    assert.deepEqual(pre.ownerWorkspacesByKw.get(12), [2]);
    assert.equal(pre.maxSerpTopNByWsKw.get('2:12'), 30);
    assert.equal(pre.crawlContextByWsKw.get('2:12')?.keyword, 'kw_12');
    assert.equal(pre.ignoredPinsByWsKw.get('2:12')?.has('950000000001'), true);

    // 2. End-to-end runPhase1ASerpBatch over 4 keywords fires 0 serial per-keyword owner/topN/context/ignored queries
    const serialCalls = [];
    const batchSql = createMockSql((q, vals) => {
      if (/BOOL_OR\(is_active_owner\)/i.test(q)) {
        return vals[0].map((kid) => ({ keyword_id: kid, workspace_id: 2, is_active_owner: true }));
      }
      if (/SELECT DISTINCT ws_id::int AS workspace_id/i.test(q)) { serialCalls.push('owner'); return [{ workspace_id: 2 }]; }
      if (/MAX\(top_n\)::int AS max_top_n/i.test(q) && /GROUP BY keyword_id, workspace_id/i.test(q)) {
        return vals[0].map((kid) => ({ keyword_id: kid, workspace_id: 2, max_top_n: 25 }));
      }
      if (/SELECT MAX\(top_n\)::int AS max_top_n/i.test(q)) { serialCalls.push('topN'); return [{ max_top_n: 25 }]; }
      if (/FROM tracked_keywords tk/i.test(q) && /tk\.id = ANY/i.test(q)) {
        return vals[vals.length - 1].map((kid) => ({ id: kid, keyword: `decor_${kid}`, target_pin_count: 25, has_any_campaign_folder: false, metadata: {} }));
      }
      if (/FROM tracked_keywords tk/i.test(q) && /WHERE tk\.id =/i.test(q)) { serialCalls.push('context'); return []; }
      if (/FROM keyword_ignored_pins/i.test(q) && /keyword_id = ANY/i.test(q)) {
        return [{ workspace_id: 2, keyword_id: 101, pin_id: '950000000001' }];
      }
      if (/SELECT pin_id FROM keyword_ignored_pins/i.test(q)) { serialCalls.push('ignored'); return []; }
      if (/INSERT INTO workspace_keywords[\s\S]*crawl_lease_token/i.test(q)) return [{ id: Number(vals[1]) }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, default_serp_top_n: 25, extraction_targets: {} }];
      return [];
    });

    const sixPins = Array.from({ length: 6 }, (_, i) => makeOrgPin(i));
    const batchRes = await withMockedGlobalFetch(
      async () => okJson({ resource_response: { bookmark: '-end-', data: { results: sixPins, guides: [] } } }),
      () => runPhase1ASerpBatch(batchSql, [101, 102, 103, 104], { concurrency: 2, cookie: '' })
    );
    assert.deepEqual(batchRes, { serpSuccessCount: 4, serpErrorCount: 0, allFailed: false });
    assert.deepEqual(serialCalls, [], 'Batch-preloaded Phase 1A shard must fire ZERO serial per-keyword owner/topN/context/ignored DB RTTs');

    // Verify preloaded ignoredPin 950000000001 was excluded from kw 101 guest/auth persistence
    const kw101HistoryCalls = batchSql.calls.filter((c) => /INSERT INTO keyword_serp_daily_history/i.test(c.sql));
    const kw101HasIgnored = kw101HistoryCalls.some((c) => {
      const raw = c.values[0]?.value ?? c.values[0];
      const rows = typeof raw === 'string' ? JSON.parse(raw) : (Array.isArray(raw) ? raw : []);
      return rows.some((r) => Number(r.keyword_id) === 101 && String(r.pin_id) === '950000000001');
    });
    assert.equal(kw101HasIgnored, false, 'Preloaded ignoredPin must be filtered from keyword 101 SERP persistence');

    // 3. Standalone single-keyword crawlKeywordSERP (no preload) remains 100% compatible
    let standaloneCtxCalled = false;
    let standaloneIgnCalled = false;
    const standaloneSql = createMockSql((q) => {
      if (/FROM tracked_keywords tk/i.test(q)) { standaloneCtxCalled = true; return [{ id: 501, keyword: 'rattan chair', target_pin_count: 25, metadata: {} }]; }
      if (/FROM keyword_ignored_pins/i.test(q)) { standaloneIgnCalled = true; return []; }
      if (/INSERT INTO workspace_keywords[\s\S]*crawl_lease_token/i.test(q)) return [{ id: 501 }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25 }];
      return [];
    });
    await withMockedGlobalFetch(
      async () => okJson({ resource_response: { bookmark: '-end-', data: { results: sixPins, guides: [] } } }),
      async () => {
        const res = await crawlKeywordSERP(standaloneSql, 501, { workspaceId: 1, force: true, cookie: '', skip_top_enrich: true });
        assert.equal(res.success, true);
      }
    );
    assert.deepEqual([standaloneCtxCalled, standaloneIgnCalled], [true, true]);

    // 4. Target #1 deletion & resolveKeywordMaxSerpTopN export preservation
    const topNSql = createMockSql(() => [{ max_top_n: 40 }]);
    assert.equal(await resolveKeywordMaxSerpTopN(topNSql, 501, { workspaceId: 2 }), 40);
    const harvestOut = await runPhase1ASerpHarvestForKeyword(batchSql, 101, {
      explicitWorkspaceId: 2,
      explicitMaxSerpPins: 25,
      crawlFn: async () => ({ success: true, lease_released: true, crawled_pins: 5 })
    });
    assert.equal(Object.hasOwn(harvestOut, 'syncRes'), false, 'Target #1: dead syncRes must be deleted');
    assert.equal(Object.hasOwn(harvestOut, 'syncWarning'), false, 'Target #1: dead syncWarning must be deleted');
    assert.equal(Object.hasOwn(harvestOut.workspaceResults[0], 'syncRes'), false);

    // 5. Fatal PG error inside preload rethrows; non-fatal error degrades safely
    const fatalPreSql = createMockSql(() => { throw makePgFatalErr('42703'); });
    await assert.rejects(() => preloadPhase1AShardData(fatalPreSql, [11, 12]), (e) => e?.code === '42703');
    const transientPreSql = createMockSql(() => { throw new Error('ECONNRESET'); });
    const degraded = await preloadPhase1AShardData(transientPreSql, [11, 12]);
    assert.deepEqual([degraded.ownerWorkspacesReliable, degraded.maxTopNReliable, degraded.ignoredPinsReliable], [false, false, false]);
  });
});

describe('183.3 Newborn 10-Day Cohort Fix in initializeFolderKeywordNewbornScheduleTx', () => {
  it('inherits existing kf.newborn_next_hunt_at when effectiveDays > 0, falls back to staggered date on NULL, and respects 0 = Once', async () => {
    const existingCohortIso = '2026-12-28T00:00:00.000Z';
    const baseMs = Date.parse('2026-12-23T12:00:00.000Z');

    // Case 1: Existing folder with newborn_next_hunt_at set -> newly linked keywords inherit exact folder cohort date
    const inheritSql = createMockSql((q) => {
      if (/SELECT kf\.newborn_cadence_days,\s*kf\.newborn_next_hunt_at/i.test(q)) {
        return [{ newborn_cadence_days: 10, newborn_next_hunt_at: existingCohortIso, default_newborn_cadence_days: 10 }];
      }
      if (/UPDATE keyword_folder_items/i.test(q)) return [{ keyword_id: 701 }, { keyword_id: 702 }];
      return [];
    });
    const inherited = await initializeFolderKeywordNewbornScheduleTx(inheritSql, {
      workspaceId: 2, folderId: 17, keywordIds: [701, 702], nowMs: baseMs
    });
    assert.deepEqual([inherited.updated_items, inherited.effective_cadence_days, inherited.next_hunt_at], [2, 10, existingCohortIso]);
    const itemUpd = inheritSql.calls.find((c) => /UPDATE keyword_folder_items/i.test(c.sql));
    assert.equal(itemUpd.values[0], existingCohortIso, 'Newly linked keyword_folder_items must inherit kf.newborn_next_hunt_at');

    // Also inherits when explicit cadenceDays (> 0) is provided by caller
    const explicitInherited = await initializeFolderKeywordNewbornScheduleTx(inheritSql, {
      workspaceId: 2, folderId: 17, keywordIds: [703], cadenceDays: 14, nowMs: baseMs
    });
    assert.deepEqual([explicitInherited.effective_cadence_days, explicitInherited.next_hunt_at], [14, existingCohortIso]);

    // Case 2: Fresh folder (newborn_next_hunt_at IS NULL) -> stamps deterministic staggered date
    const freshSql = createMockSql((q) => {
      if (/SELECT kf\.newborn_cadence_days/i.test(q)) {
        return [{ newborn_cadence_days: 10, newborn_next_hunt_at: null, default_newborn_cadence_days: 10 }];
      }
      if (/UPDATE keyword_folder_items/i.test(q)) return [{ keyword_id: 801 }];
      return [];
    });
    const expectedFresh = computeNextNewbornRehuntAt({ cadenceDays: 10, emptyCycles: 0, fromDate: new Date(baseMs), staggerKey: 17 });
    const freshRes = await initializeFolderKeywordNewbornScheduleTx(freshSql, {
      workspaceId: 2, folderId: 17, keywordIds: [801], nowMs: baseMs
    });
    assert.equal(freshRes.next_hunt_at, expectedFresh);

    // Case 3: Once-only (effectiveDays === 0) even with non-null folder timestamp -> next_hunt_at = null, 0 item/folder updates
    const onceSql = createMockSql((q) => {
      if (/SELECT kf\.newborn_cadence_days/i.test(q)) {
        return [{ newborn_cadence_days: 0, newborn_next_hunt_at: existingCohortIso, default_newborn_cadence_days: 10 }];
      }
      return [];
    });
    const onceRes = await initializeFolderKeywordNewbornScheduleTx(onceSql, {
      workspaceId: 2, folderId: 17, keywordIds: [901], nowMs: baseMs
    });
    assert.deepEqual([onceRes.updated_items, onceRes.effective_cadence_days, onceRes.next_hunt_at], [0, 0, null]);
    assert.equal(onceSql.calls.some((c) => /UPDATE keyword_folder_items|UPDATE keyword_folders/i.test(c.sql)), false);
  });
});

describe('183.4 Target #7 Newborn Per-Shard PinResource Ceiling (MAX_NEWBORN_SHARD_PINRESOURCE = 500)', () => {
  it('caps single-chunk and multi-chunk PinResource hydrations strictly at 500 highest-signal pins with zero /settings daily_cap', async () => {
    const nowMs = Date.parse('2026-12-23T06:00:00.000Z');
    const makeCtx = (candidateMap, hydratedIds, state) => ({
      sql: createMockSql(() => []),
      wid: 2,
      folderId: 19,
      settings: {
        qualification: { min_repin_count: 100, min_save_count: 0, min_age_days: 0, max_age_days: 30 },
        discovery: { hydration: { enable_pidgets_pretriage: false } }
      },
      router: { discoveryBreaker: { state: 'CLOSED', getRemainingCooldownMs: () => 0 } },
      hydratePinFn: async (pinId) => {
        hydratedIds.push(pinId);
        return {
          ok: true,
          status: 200,
          pin: {
            pin_id: pinId,
            title: `Hydrated ${pinId}`,
            save_count: 2000,
            repin_count: 500,
            is_hydrated: true,
            pin_resource_checked: true,
            root_age_verified: true,
            created_at_pinterest: '2026-12-15T00:00:00.000Z',
            visual_annotations: ['Decor']
          }
        };
      },
      nowMs,
      resolveRootPin: false,
      isShardMode: true,
      candidateMap,
      matchedRepinPinIds: new Set(),
      attemptedHydrationPinIds: new Set(),
      rootPinCache: new Map(),
      funnel: { matched_repins: 0, board_repins_unwrapped: 0, hydrated_pins: 0, db_pre_hydrated: 0 },
      ingestCandidate: (p) => { candidateMap.set(p.pin_id, { ...(candidateMap.get(p.pin_id) || {}), ...p }); },
      reportProgress: async () => {},
      state
    });

    // 1. Single chunk of 550 candidates -> strictly 500 PinResource calls prioritizing highest repin_count
    const singleMap = new Map();
    const singleIds = [];
    for (let i = 0; i < 550; i++) {
      const pid = String(960000000001 + i);
      singleIds.push(pid);
      singleMap.set(pid, { pin_id: pid, repin_count: 100 + i, save_count: 200 + i, is_hydrated: false, discovered_surfaces: ['pin_serp_capsules'] });
    }
    const singleHydrated = [];
    const singleState = { cancelledTriggered: false, hydrationRateLimitedGlobal: false, salvageTriggered: false, dbPreHydratedCount: 0 };
    const origWarn = console.warn;
    const warns = [];
    console.warn = (...a) => warns.push(a.join(' '));
    try {
      await enrichAndScoreCandidates(singleIds, makeCtx(singleMap, singleHydrated, singleState));
    } finally {
      console.warn = origWarn;
    }
    assert.equal(singleHydrated.length, 500, 'Single shard chunk must cap PinResource calls strictly at 500');
    assert.equal(singleState.shardPinResourceCount, 500);
    assert.equal(singleState.shardPinResourceCeilingHit, true);
    assert.ok(singleHydrated.includes(String(960000000001 + 549)), 'Highest-signal candidate must be prioritized inside top 500');
    assert.equal(singleHydrated.includes('960000000001'), false, 'Lowest-signal candidate beyond 500 must be skipped');
    assert.ok(warns.some((w) => /ceiling \(500\) reached/i.test(w)));

    // 2. Multi-chunk cumulative enforcement across 3 chunks (300 + 250 + 100 = 650 candidates -> 300 + 200 + 0 = 500 total)
    const multiHydrated = [];
    const multiState = { cancelledTriggered: false, hydrationRateLimitedGlobal: false, salvageTriggered: false, dbPreHydratedCount: 0 };
    const sharedAttempted = new Set();
    const sharedFunnel = { matched_repins: 0, board_repins_unwrapped: 0, hydrated_pins: 0, db_pre_hydrated: 0 };
    const runChunk = async (startOffset, count) => {
      const cmap = new Map();
      const ids = [];
      for (let i = 0; i < count; i++) {
        const pid = String(970000000001 + startOffset + i);
        ids.push(pid);
        cmap.set(pid, { pin_id: pid, repin_count: 500 + i, save_count: 1000 + i, is_hydrated: false, discovered_surfaces: ['pin_serp_capsules'] });
      }
      const ctx = makeCtx(cmap, multiHydrated, multiState);
      ctx.attemptedHydrationPinIds = sharedAttempted;
      ctx.funnel = sharedFunnel;
      await enrichAndScoreCandidates(ids, ctx);
    };
    console.warn = () => {};
    try {
      await runChunk(0, 300);
      assert.equal(multiHydrated.length, 300);
      await runChunk(300, 250);
      assert.equal(multiHydrated.length, 500, 'Chunk 2 must hydrate only remaining 200 budget to cap total at 500');
      await runChunk(550, 100);
      assert.equal(multiHydrated.length, 500, 'Chunk 3 after ceiling must fire 0 PinResource calls');
    } finally {
      console.warn = origWarn;
    }

    // 3. Zero /settings daily_cap or max_pin_hydrations_per_run sprawl
    assert.equal('max_pin_hydrations_per_run' in DEFAULT_NEWBORN_SETTINGS.discovery.hydration, false);
    assert.equal('daily_cap' in DEFAULT_NEWBORN_SETTINGS.discovery.hydration, false);
    assert.equal(
      evaluateWorkspaceSettingsPayload({
        success: true,
        workspace_id: 1,
        settings: {
          min_repin_count: 1500, default_serp_top_n: 25, max_pin_age_days: 30,
          default_newborn_cadence_days: 10, taxonomy_refresh_days: 7, taxonomy_scope_include_related: true,
          pin_graph_rules: { linkless_only: false, engine_mode: 'seo_pure', min_saves: 0, min_repins: 100, max_pin_age_days: 30 }
        },
        zone_a_guard: { parallel_mode: true }
      }).pass,
      true
    );
  });
});

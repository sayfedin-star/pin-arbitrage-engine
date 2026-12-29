/**
 * tests/190-pr41-keywords-pdm-tombstones-and-sig.test.mjs
 *
 * PR #41 Worker 3 (`sql-perf-and-tombstones`) Offline Behavioral & Contract Suite (`<= 490 NL`, 0 `node:fs`):
 *  1. Pillar 2: Shared set-based `buildKeywordsFilteredScopeCteSql` (0 `LEFT JOIN LATERAL` on
 *     `keyword_folder_items`), folder-driven `candidate_kw_ids` + all-folder `kw_folder_cfg`,
 *     `keywordsScopeKpisCache` hit/delimiter-safety/invalidation/`bypassCache`, & `GET /api/keywords?refresh=true`.
 *  2. Pillar 4: `prunePinsDailyMetricsBatch` global orphan pruning (`Math.min` starvation fix, 95d floor,
 *     `LEFT JOIN pin_policy`, preserved PK-top-1 `protected_rows` LATERAL, manual WS isolation & opt-in gate).
 *  3. Pillar 6: Gap B1 tombstone preservation (`0` `DELETE FROM keyword_ignored_pins` / `campaign_dismissed_pins`
 *     on both shared unlink & sole-owner pin purge).
 *  4. Pillar 7: All 3 `h.entity_key LIKE 'sig:%'` partial-index unlock predicates (`idx_ksdh_sig_entity_key`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  keywordsScopeKpisCache,
  getWorkspaceCacheRegistryStats,
  invalidateWorkspaceCaches,
  invalidateFolderCache
} from '../src/lib/cache-registry.mjs';
import { invalidateEdgeCache } from '../src/http/security-and-response.mjs';
import {
  buildKeywordsScopeSqlParts,
  buildKeywordsFilteredScopeCteSql,
  getCachedKeywordsScopePinKpis
} from '../src/modules/keywords/serp-dossier-kpi-sql.mjs';
import { listKeywords } from '../src/modules/keywords/serp-dossier-list.mjs';
import { prunePinsDailyMetricsBatch } from '../src/modules/system/retention-pruner-pdm-queries.mjs';
import { runTelemetryRetentionPruner } from '../src/modules/system/retention-pruner.mjs';
import { deletePinAtomicallyInWorkspace } from '../src/routes/pins-helpers.mjs';
import { promoteUnresolvedGuestPinsBatch } from '../src/modules/pins/batch-writer-joins.mjs';
import { executeFourTableGuestPromotionSql } from '../src/modules/pins/batch-writer-promotion-sql.mjs';
import {
  TEST_API_KEY,
  TWO_WORKSPACES_FIXTURE,
  createMockSql,
  makeTestApp,
  makeWsHeaders
} from './helpers/mock-harness.mjs';

function hasKeywordFolderItemsLateral(sqlText) {
  const blocks = String(sqlText || '').match(/LEFT\s+JOIN\s+LATERAL\s*\([\s\S]*?\)\s+[a-z_][a-z0-9_]*\s+ON\s+TRUE/gi) || [];
  return blocks.some((blk) => /\bkeyword_folder_items\b/i.test(blk));
}
const SIG_A = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

describe('190.1 Pillar 2 — Set-Based listKeywords Scope CTE & Zero keyword_folder_items LATERAL', () => {
  it('eliminates LEFT JOIN LATERAL on keyword_folder_items across all 3 queries and preserves folder-driven + multi-folder cfg semantics', async () => {
    invalidateWorkspaceCaches(null);

    // A. Folder-scoped (hasWs && fId !== null): main query + empty-page off > 0 fallback COUNT + KPI query
    const folderSql = createMockSql((q) => {
      if (/COUNT\(\*\)\s+FILTER\s*\(WHERE\s+fk\.eff_is_active/i.test(q)) {
        return [{ total: 4, active_count: 6, paused_count: 4 }];
      }
      if (/AS\s+total_active_pins/i.test(q)) {
        return [{ total_active_pins: 45, total_displaced_pins: 12 }];
      }
      return [];
    });

    const folderRes = await listKeywords(folderSql, {
      workspaceId: 2, folderId: 14, search: 'decor', status: 'PAUSED',
      limit: 10, offset: 20, includeMeta: true
    });
    assert.equal(folderSql.calls.length, 3, 'Expected main listKeywords + empty-page fallback COUNT + scope KPI query');
    assert.deepEqual(
      [folderRes.total, folderRes.active_count, folderRes.paused_count, folderRes.total_active_pins, folderRes.total_displaced_pins, folderRes.total_monitored_pins],
      [4, 6, 4, 45, 12, 57]
    );

    for (const [idx, call] of folderSql.calls.entries()) {
      assert.equal(hasKeywordFolderItemsLateral(call.sql), false, `Folder-scoped query #${idx} must have 0 LEFT JOIN LATERAL on keyword_folder_items`);
      assert.match(call.sql, /candidate_kw_ids AS\s*\([\s\S]*FROM keyword_folder_items kfi_ws[\s\S]*kfi_ws\.workspace_id = \$\d+[\s\S]*kfi_ws\.folder_id = \$\d+::int/i);
      const cfgMatch = call.sql.match(/kw_folder_cfg AS\s*\(([\s\S]*?)\),\s*scoped_kw_candidates AS/i);
      assert.ok(cfgMatch, `Folder-scoped query #${idx} must build set-based kw_folder_cfg before scoped_kw_candidates`);
      assert.match(cfgMatch[1], /MAX\(COALESCE\(kfi_q\.serp_top_n,\s*kf_q\.serp_top_n\)\)\s+AS\s+top_n/i);
      assert.match(cfgMatch[1], /BOOL_OR\(kfi_q\.is_active\)\s+AS\s+is_active/i);
      assert.match(cfgMatch[1], /kfi_q\.keyword_id IN \(SELECT keyword_id FROM candidate_kw_ids\)/i);
      assert.match(cfgMatch[1], /GROUP BY kfi_q\.keyword_id/i);
      assert.equal(/kfi_q\.folder_id\s*=/i.test(cfgMatch[1]), false, 'kw_folder_cfg must span ALL folders in workspace_id, never filter to single folder_id');
      assert.match(call.sql, /LOWER\(kf_s\.name\) LIKE/i, `Folder-scoped query #${idx} must keep folder-name LIKE search when search is set`);
    }
    assert.match(folderSql.calls[1].sql, /fk\.eff_is_active = FALSE/i, 'Empty-page fallback COUNT must enforce statusFilter');

    // B. Workspace-wide (hasWs && fId === null) with empty search: uses kw_folder_cfg UNION workspace_keywords & omits search EXISTS
    const wsSql = createMockSql((q) => {
      if (/paged_keywords AS/i.test(q)) {
        return [{ id: 10, keyword: 'minimalist lamp', active_pins_count: 8, displaced_pins_count: 2, _total_count: 1, _active_count: 1, _paused_count: 0, folders: [] }];
      }
      if (/AS\s+total_active_pins/i.test(q)) return [{ total_active_pins: 8, total_displaced_pins: 2 }];
      return [];
    });
    const wsRes = await listKeywords(wsSql, { workspaceId: 2, limit: 25, offset: 0, includeMeta: true });
    assert.equal(wsSql.calls.length, 2);
    assert.equal(wsRes.total_monitored_pins, 10);
    for (const [idx, call] of wsSql.calls.entries()) {
      assert.equal(hasKeywordFolderItemsLateral(call.sql), false, `Workspace-wide query #${idx} must have 0 LEFT JOIN LATERAL on keyword_folder_items`);
      assert.match(call.sql, /kw_folder_cfg AS\s*\([\s\S]*GROUP BY kfi_q\.keyword_id[\s\S]*candidate_kw_ids AS\s*\(\s*SELECT keyword_id FROM kw_folder_cfg\s+UNION\s+SELECT wk_ws\.keyword_id\s+FROM workspace_keywords wk_ws/i);
      assert.equal(/LOWER\(kf_s\.name\) LIKE/i.test(call.sql), false, 'Empty search must omit folder-name LIKE EXISTS branch');
    }

    // C. Global unscoped (!hasWs): 0 keyword_folder_items LATERAL + direct helper sanity
    const globalSql = createMockSql((q) => (/AS\s+total_active_pins/i.test(q) ? [{ total_active_pins: 15, total_displaced_pins: 5 }] : []));
    const scopeArgs = { effectiveWid: null, hasWs: false, folderId: null, pattern: null, statusFilter: 'ALL' };
    const scopeParts = buildKeywordsScopeSqlParts(globalSql, scopeArgs);
    await globalSql`WITH ${buildKeywordsFilteredScopeCteSql(globalSql, scopeArgs, scopeParts)} SELECT id FROM scoped_kw_candidates;`;
    const gKpis = await getCachedKeywordsScopePinKpis(globalSql, scopeArgs, scopeParts);
    assert.deepEqual(gKpis, { total_active_pins: 15, total_displaced_pins: 5, total_monitored_pins: 20 });
    for (const call of globalSql.calls) {
      assert.equal(hasKeywordFolderItemsLateral(call.sql), false);
      assert.match(call.sql, /kw_folder_cfg AS[\s\S]*LEFT JOIN kw_folder_cfg cfg_f ON cfg_f\.keyword_id = tk\.id/i);
    }

    // D. Fatal PG error rethrows; transient DB error returns null without poisoning cache
    const fatalSql = createMockSql(() => { throw Object.assign(new Error('column missing'), { code: '42703' }); });
    await assert.rejects(
      () => getCachedKeywordsScopePinKpis(fatalSql, { effectiveWid: 1, hasWs: true, folderId: null, pattern: null, statusFilter: 'ALL' }),
      (err) => err?.code === '42703'
    );
    let transientAttempt = 0;
    const transientSql = createMockSql(() => {
      transientAttempt += 1;
      if (transientAttempt === 1) throw new Error('ECONNRESET');
      return [{ total_active_pins: 9, total_displaced_pins: 1 }];
    });
    const transArgs = { effectiveWid: 1, hasWs: true, folderId: null, pattern: null, statusFilter: 'ALL' };
    assert.equal(await getCachedKeywordsScopePinKpis(transientSql, transArgs), null);
    assert.deepEqual(await getCachedKeywordsScopePinKpis(transientSql, transArgs), { total_active_pins: 9, total_displaced_pins: 1, total_monitored_pins: 10 });
  });
});

describe('190.2 Pillar 2 — keywordsScopeKpisCache Hit, Delimiter Safety, Invalidation & refresh=true Bypass', () => {
  it('registers keywordsScopeKpisCache with exact budget/scopes, caches hits with delimiter-safe keys, isolates workspaces & honors bypassCache', async () => {
    invalidateWorkspaceCaches(null);
    await invalidateEdgeCache();

    const stats = getWorkspaceCacheRegistryStats();
    const meta = stats.caches.keywordsScopeKpisCache;
    assert.ok(meta, 'keywordsScopeKpisCache must be registered in cache-registry.mjs');
    assert.deepEqual(
      [meta.scope, meta.workspace_scoped, meta.max_entries, meta.max_bytes, keywordsScopeKpisCache.defaultTtlMs],
      ['keywords', true, 300, 4 * 1024 * 1024, 60_000]
    );

    let kpiFetchCount = 0;
    const sql = createMockSql((q) => {
      if (/AS\s+total_active_pins/i.test(q)) {
        kpiFetchCount += 1;
        return [{ total_active_pins: kpiFetchCount * 10, total_displaced_pins: kpiFetchCount }];
      }
      return [];
    });

    // 1. Folder-scoped + workspace-wide cache hits & canonical key format
    const ws1Folder = { effectiveWid: 1, hasWs: true, folderId: 14, pattern: null, statusFilter: 'ALL' };
    const ws1All = { effectiveWid: 1, hasWs: true, folderId: null, pattern: null, statusFilter: 'ALL' };
    const ws2All = { effectiveWid: 2, hasWs: true, folderId: null, pattern: null, statusFilter: 'ALL' };

    const r1a = await getCachedKeywordsScopePinKpis(sql, ws1Folder);
    const r1b = await getCachedKeywordsScopePinKpis(sql, ws1Folder);
    assert.deepEqual(r1a, r1b);
    assert.equal(kpiFetchCount, 1, 'Second folder-scoped call must hit keywordsScopeKpisCache');

    await getCachedKeywordsScopePinKpis(sql, ws1All);
    await getCachedKeywordsScopePinKpis(sql, ws2All);
    assert.equal(kpiFetchCount, 3);

    const keys = Array.from(keywordsScopeKpisCache.keys());
    assert.ok(keys.some((k) => /^ws:1:folder:14:keywords:scope-kpis:s=ALL:q=:sql=\d+$/.test(k)), `Unexpected folder cache key: ${keys.join(', ')}`);
    assert.ok(keys.some((k) => /^ws:1:keywords:scope-kpis:s=ALL:q=:sql=\d+$/.test(k)), `Unexpected ws cache key: ${keys.join(', ')}`);

    // 2. Delimiter safety: colon/equals/percent injection in pattern must never collide
    const delim1 = await getCachedKeywordsScopePinKpis(sql, { effectiveWid: 1, hasWs: true, folderId: null, pattern: '%a:sql=999%', statusFilter: 'ALL' });
    const delim2 = await getCachedKeywordsScopePinKpis(sql, { effectiveWid: 1, hasWs: true, folderId: null, pattern: '%a%3Asql%3D999%', statusFilter: 'ALL' });
    assert.notEqual(delim1.total_active_pins, delim2.total_active_pins, 'Encoded delimiter patterns must map to distinct cache keys');
    assert.ok(Array.from(keywordsScopeKpisCache.keys()).some((k) => k.includes('q=%25a%3Asql%3D999%25:sql=')));

    // 3. !hasWs bypasses cache completely (0 cache keys added, every call hits SQL)
    const preNoWsKeys = keywordsScopeKpisCache.size;
    const preNoWsFetches = kpiFetchCount;
    await getCachedKeywordsScopePinKpis(sql, { effectiveWid: null, hasWs: false, folderId: null, pattern: null, statusFilter: 'ALL' });
    await getCachedKeywordsScopePinKpis(sql, { effectiveWid: null, hasWs: false, folderId: null, pattern: null, statusFilter: 'ALL' });
    assert.equal(kpiFetchCount, preNoWsFetches + 2, '!hasWs must bypass keywordsScopeKpisCache');
    assert.equal(keywordsScopeKpisCache.size, preNoWsKeys);

    // 4. bypassCache: true forces fresh DB read
    const beforeBypass = await getCachedKeywordsScopePinKpis(sql, ws1Folder);
    const afterBypass = await getCachedKeywordsScopePinKpis(sql, ws1Folder, null, { bypassCache: true });
    assert.ok(afterBypass.total_active_pins > beforeBypass.total_active_pins, 'bypassCache: true must fetch fresh KPIs');

    // 5. Invalidation across keywords, folders, pins scopes & invalidateFolderCache without bleeding WS2
    for (const evictWs1 of [
      () => invalidateWorkspaceCaches(1, { scopes: ['keywords'] }),
      () => invalidateWorkspaceCaches(1, { scopes: ['folders'] }),
      () => invalidateWorkspaceCaches(1, { scopes: ['pins'] }),
      () => invalidateFolderCache(14, 1)
    ]) {
      const ws1Pre = await getCachedKeywordsScopePinKpis(sql, ws1Folder);
      const ws2Pre = await getCachedKeywordsScopePinKpis(sql, ws2All);
      evictWs1();
      const ws2Post = await getCachedKeywordsScopePinKpis(sql, ws2All);
      assert.deepEqual(ws2Post, ws2Pre, 'WS1 invalidation must NOT evict WS2 keywordsScopeKpisCache');
      const ws1Post = await getCachedKeywordsScopePinKpis(sql, ws1Folder);
      assert.ok(ws1Post.total_active_pins > ws1Pre.total_active_pins, 'WS1 invalidation must force fresh KPI fetch on WS1');
    }

    // 6. GET /api/keywords?refresh=true wires bypassCache: forceRefresh end-to-end
    invalidateWorkspaceCaches(null);
    await invalidateEdgeCache();
    let routeKpiCalls = 0;
    const routeSql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/paged_keywords AS/i.test(q)) {
        return [{ id: 1, keyword: 'oak shelf', active_pins_count: 5, displaced_pins_count: 1, _total_count: 1, _active_count: 1, _paused_count: 0, folders: [] }];
      }
      if (/AS\s+total_active_pins/i.test(q)) {
        routeKpiCalls += 1;
        return [{ total_active_pins: routeKpiCalls * 100, total_displaced_pins: 5 }];
      }
      return [];
    });
    const app = makeTestApp({ sql: routeSql });
    try {
      const p1 = await app.inject({ method: 'GET', url: '/api/keywords?limit=10&offset=0', headers: makeWsHeaders(1) });
      const p2 = await app.inject({ method: 'GET', url: '/api/keywords?limit=10&offset=0', headers: makeWsHeaders(1) });
      assert.deepEqual([p1.statusCode, p2.statusCode, routeKpiCalls, p2.json().total_active_pins], [200, 200, 1, 100]);

      const p3 = await app.inject({ method: 'GET', url: '/api/keywords?limit=10&offset=0&refresh=true', headers: makeWsHeaders(1) });
      assert.equal(p3.statusCode, 200);
      assert.equal(routeKpiCalls, 2, 'GET /api/keywords?refresh=true must pass bypassCache: true to keywordsScopeKpisCache');
      assert.equal(p3.json().total_active_pins, 200);
      assert.equal(p3.json().total_monitored_pins, 205);
    } finally {
      await app.close();
    }
  });
});

describe('190.3 Pillar 4 — prunePinsDailyMetricsBatch Global Orphan Pruning & Starvation Fix', () => {
  it('fixes orphan starvation via Math.min(minCutoffDays, effOrphanCutoffDays), enforces 95d floor, keeps PK-top-1 protected_rows LATERAL & isolates manual mode', async () => {
    // A. Global sweep with minCutoffDays=180, default orphanCutoffDays=95 -> candidate_pdm scans 95d (NOT 180d!)
    const sql180 = createMockSql(() => [{ affected_count: 3, scanned_count: 3, last_recorded_date: '2026-01-01', last_pin_id: '101' }]);
    await prunePinsDailyMetricsBatch(sql180, { minCutoffDays: 180, lim: 500 });
    const q180 = sql180.calls[0];
    assert.equal(q180.values[0], 95, 'candidate_pdm cutoff must use Math.min(180, 95) = 95 so 95-179d orphans are not starved');
    assert.equal(q180.values[q180.values.length - 1], 95, 'Orphan eligibility cutoff must bind 95');
    assert.match(q180.sql, /pin_eval AS MATERIALIZED[\s\S]*JOIN pin_eval pe ON pe\.pin_id = c\.pin_id/i);
    assert.match(q180.sql, /WHERE c\.recorded_date > pe\.min_date/i);
    assert.match(q180.sql, /pe\.owner_count > 0 AND pe\.all_retention_enabled = TRUE[\s\S]*pe\.effective_retention_days/i);
    assert.match(q180.sql, /OR[\s\S]*pe\.owner_count = 0[\s\S]*c\.recorded_date < \(\(NOW\(\) AT TIME ZONE 'UTC'\)::date - \$\d+::int\)/i);

    // Must preserve post-LIMIT PK-top-1 LEFT JOIN LATERAL inside pin_eval (never regress to unbounded GROUP BY scan)
    assert.match(
      q180.sql,
      /pin_eval AS MATERIALIZED\s*\([\s\S]*ARRAY_AGG\(DISTINCT p_anchor\.recorded_date\)[\s\S]*LEFT JOIN LATERAL\s*\(\s*SELECT p3\.recorded_date FROM pins_daily_metrics p3\s+WHERE p3\.pin_id = wa\.pin_id AND p3\.recorded_date >= wa\.anchor_date\s+ORDER BY p3\.recorded_date ASC LIMIT 1\s*\)\s*p_anchor ON TRUE/i
    );

    // B. Global sweep with minCutoffDays=60, orphanCutoffDays=95 -> candidate_pdm scans 60d while orphan branch stays 95d
    const sql60 = createMockSql(() => []);
    await prunePinsDailyMetricsBatch(sql60, { minCutoffDays: 60, orphanCutoffDays: 95, lim: 500 });
    assert.equal(sql60.calls[0].values[0], 60, 'candidate_pdm cutoff must use Math.min(60, 95) = 60');
    assert.equal(sql60.calls[0].values[sql60.calls[0].values.length - 1], 95, 'Orphan eligibility cutoff must remain 95');

    // C. Global sweep with minCutoffDays=180, orphanCutoffDays=120.8 -> truncated to 120
    const sql120 = createMockSql(() => []);
    await prunePinsDailyMetricsBatch(sql120, { minCutoffDays: 180, orphanCutoffDays: 120.8, lim: 500 });
    assert.equal(sql120.calls[0].values[0], 120);
    assert.equal(sql120.calls[0].values[sql120.calls[0].values.length - 1], 120);

    // D. Hard 95-day floor rejects values below 95 or invalid inputs
    for (const badCutoff of [30, 0, -10, 94.9, null, 'abc', NaN]) {
      const floorSql = createMockSql(() => []);
      await prunePinsDailyMetricsBatch(floorSql, { minCutoffDays: 180, orphanCutoffDays: badCutoff, lim: 500 });
      assert.equal(floorSql.calls[0].values[0], 95, `orphanCutoffDays=${String(badCutoff)} must clamp candidate cutoff to 95`);
      assert.equal(floorSql.calls[0].values[floorSql.calls[0].values.length - 1], 95, `orphanCutoffDays=${String(badCutoff)} must enforce 95d floor`);
    }

    // E. Workspace manual mode (workspaceId !== null) NEVER touches orphans & keeps retentionDays cutoff
    for (const dryRun of [true, false]) {
      const wsManualSql = createMockSql(() => []);
      await prunePinsDailyMetricsBatch(wsManualSql, {
        minCutoffDays: 180, orphanCutoffDays: 95, workspaceId: 7, retentionDays: 60, lim: 500, dryRun
      });
      const call = wsManualSql.calls[0];
      assert.match(call.sql, /ws_target_pins AS MATERIALIZED/i);
      assert.match(call.sql, /pe\.owner_count = 1 AND pe\.exclusive_to_target = TRUE/i);
      assert.equal(/pe\.owner_count = 0/i.test(call.sql), false, 'Workspace manual mode must NEVER prune unowned orphans');
      assert.equal(call.values.includes(95), false, 'Workspace manual mode must use retentionDays (60), not orphanCutoffDays (95)');
      assert.ok(call.values.includes(60));
    }

    // F. Global orphan pruning remains gated behind shouldRunHistoryPrune (enabledWorkspaceCount > 0)
    const disabledSql = createMockSql(() => []);
    const disabledOut = await runTelemetryRetentionPruner(disabledSql, {});
    assert.equal(disabledOut.enabled_workspace_count, 0);
    assert.equal(disabledSql.calls.some((c) => /FROM pins_daily_metrics/i.test(c.sql)), false);
  });
});

describe('190.4 Pillar 6 — Gap B1 Tombstone Preservation on Shared & Sole-Owner Pin Delete', () => {
  it('executes 0 DELETEs on keyword_ignored_pins and campaign_dismissed_pins during both shared unlink and sole-owner purge', async () => {
    const pinId = '1098245059167667976';

    // A. Shared pin delete (other_workspace_count = 1 -> isSoleOwner = false)
    const sharedSql = createMockSql((q) => {
      if (/WITH caller_links AS/i.test(q)) return [{ owned: true, other_workspace_count: 1 }];
      return [];
    });
    const sharedRes = await deletePinAtomicallyInWorkspace(sharedSql, pinId, 1);
    assert.equal(sharedRes.isSoleOwner, false);
    assert.ok(sharedSql.calls.some((c) => /DELETE FROM keyword_serp_positions WHERE workspace_id =/i.test(c.sql)));
    assert.equal(sharedSql.calls.some((c) => /DELETE FROM universal_master_pins/i.test(c.sql)), false);
    assert.equal(sharedSql.calls.some((c) => /DELETE\s+FROM\s+(?:public\.)?keyword_ignored_pins\b/i.test(c.sql)), false, 'Shared pin delete must preserve keyword_ignored_pins tombstones');
    assert.equal(sharedSql.calls.some((c) => /DELETE\s+FROM\s+(?:public\.)?campaign_dismissed_pins\b/i.test(c.sql)), false, 'Shared pin delete must preserve campaign_dismissed_pins tombstones');

    // B. Sole-owner pin delete (other_workspace_count = 0 -> isSoleOwner = true)
    const soleSql = createMockSql((q) => {
      if (/WITH caller_links AS/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      return [];
    });
    const soleRes = await deletePinAtomicallyInWorkspace(soleSql, pinId, 1);
    assert.equal(soleRes.isSoleOwner, true);
    assert.ok(soleSql.calls.some((c) => /UPDATE workspace_keywords SET top_pin_id = NULL,\s*top_pin_title = NULL,\s*top_pin_image = NULL,\s*updated_at = NOW\(\)/i.test(c.sql)));
    assert.ok(soleSql.calls.some((c) => /DELETE FROM universal_master_pins WHERE pin_id =/i.test(c.sql)));
    assert.ok(soleSql.calls.some((c) => /UPDATE keyword_popular_pins_history SET resolved_pin_id = NULL WHERE resolved_pin_id =/i.test(c.sql)));
    assert.ok(soleSql.calls.some((c) => /DELETE FROM candidate_graph_nodes WHERE candidate_pin_id =/i.test(c.sql)));
    assert.ok(soleSql.calls.some((c) => /DELETE FROM cluster_seeds WHERE pin_id =/i.test(c.sql)));
    assert.equal(soleSql.calls.some((c) => /DELETE FROM keyword_serp_daily_history[\s\S]*ANY\(ARRAY/i.test(c.sql)), false, 'Sole-owner pin delete must omit dead 4th cross-WS keyword_serp_daily_history DELETE');
    assert.equal(soleSql.calls.some((c) => /DELETE FROM pins_daily_metrics\b/i.test(c.sql)), false, 'Sole-owner pin delete must rely on ON DELETE CASCADE (0 post-CASCADE pins_daily_metrics DELETE)');
    assert.equal(soleSql.calls.some((c) => /DELETE FROM competitor_board_pins\b/i.test(c.sql)), false, 'Sole-owner pin delete must rely on ON DELETE CASCADE (0 post-CASCADE competitor_board_pins DELETE)');
    assert.equal(soleSql.calls.some((c) => /DELETE FROM keyword_serp_positions WHERE pin_id =/i.test(c.sql)), false, 'Sole-owner pin delete must rely on ON DELETE CASCADE (0 post-CASCADE unscoped keyword_serp_positions DELETE)');
    assert.equal(soleSql.calls.some((c) => /DELETE\s+FROM\s+(?:public\.)?keyword_ignored_pins\b/i.test(c.sql)), false, 'Sole-owner pin delete must preserve keyword_ignored_pins tombstones');
    assert.equal(soleSql.calls.some((c) => /DELETE\s+FROM\s+(?:public\.)?campaign_dismissed_pins\b/i.test(c.sql)), false, 'Sole-owner pin delete must preserve campaign_dismissed_pins tombstones');

    // C. HTTP DELETE /api/pins/:pin_id end-to-end sole-owner purge is tenant-blind and preserves tombstones
    const httpSoleSql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/WITH caller_links AS/i.test(q)) return [{ owned: true, other_workspace_count: 0 }];
      return [];
    });
    const app = makeTestApp({ sql: httpSoleSql });
    try {
      const delRes = await app.inject({
        method: 'DELETE',
        url: `/api/pins/${pinId}`,
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1' }
      });
      assert.equal(delRes.statusCode, 200);
      const delBody = delRes.json();
      assert.deepEqual([delBody.deleted, 'purged' in delBody, 'unlinked_only' in delBody], [true, false, false]);
      assert.ok(httpSoleSql.calls.some((c) => /DELETE FROM universal_master_pins WHERE pin_id =/i.test(c.sql)));
      assert.ok(httpSoleSql.calls.some((c) => /top_pin_title = NULL,\s*top_pin_image = NULL/i.test(c.sql)));
      assert.ok(httpSoleSql.calls.some((c) => /UPDATE keyword_popular_pins_history SET resolved_pin_id = NULL/i.test(c.sql)));
      assert.equal(httpSoleSql.calls.some((c) => /DELETE\s+FROM\s+(?:public\.)?(?:keyword_ignored_pins|campaign_dismissed_pins)\b/i.test(c.sql)), false);
    } finally {
      await app.close();
    }
  });
});

describe('190.5 Pillar 7 — Partial-Index Unlock (h.entity_key LIKE \'sig:%\') Across All 3 Sites', () => {
  it('emits h.entity_key LIKE \'sig:%\' in batch-writer-joins lock probe and both batch-writer-promotion-sql CTEs', async () => {
    const tx = createMockSql((q) => {
      if (/FOR UPDATE SKIP LOCKED/i.test(q) && /has_work/i.test(q)) {
        return [{ workspace_id: 2, keyword_id: 19, image_signature: SIG_A, has_work: true }];
      }
      return [{ workspace_id: 2, keyword_id: 19, image_signature: SIG_A }];
    });

    await promoteUnresolvedGuestPinsBatch(tx, [{ pin_id: '555000000001', image_signature: SIG_A }]);
    assert.equal(tx.calls.length, 3, 'Must execute SET CONSTRAINTS + lock/work probe + 4-table promotion CTE');

    // Site 1: batch-writer-joins.mjs lock/work probe
    const probeSql = tx.calls[1].sql;
    assert.match(
      probeSql,
      /EXISTS\s*\(\s*SELECT 1 FROM keyword_serp_daily_history h WHERE h\.entity_key LIKE 'sig:%' AND h\.entity_key = ANY\(\$\d+::text\[\]\)\s*\)/i,
      'Site 1 (batch-writer-joins.mjs) must include h.entity_key LIKE \'sig:%\' before ANY(...)'
    );

    // Site 2 & Site 3: batch-writer-promotion-sql.mjs stranded_sig_history & deleted_sig_history
    const promoSql = tx.calls[2].sql;
    const strandedMatch = promoSql.match(/stranded_sig_history AS\s*\(([\s\S]*?)\),\s*sig_history_targets AS/i);
    assert.ok(strandedMatch, 'Expected stranded_sig_history CTE');
    assert.match(
      strandedMatch[1],
      /JOIN incoming_sigs inc ON h\.entity_key LIKE 'sig:%' AND h\.entity_key = \('sig:' \|\| inc\.image_signature\)/i,
      'Site 2 (stranded_sig_history) must include h.entity_key LIKE \'sig:%\' before equality join'
    );

    const deletedMatch = promoSql.match(/deleted_sig_history AS\s*\(([\s\S]*?)\),\s*synthetic_promo_history AS/i);
    assert.ok(deletedMatch, 'Expected deleted_sig_history CTE');
    assert.match(
      deletedMatch[1],
      /JOIN sig_history_targets sht\s+ON h\.workspace_id = sht\.workspace_id\s+AND h\.keyword_id = sht\.keyword_id\s+AND h\.entity_key LIKE 'sig:%'\s+AND h\.entity_key = \('sig:' \|\| sht\.image_signature\)/i,
      'Site 3 (deleted_sig_history) must include AND h.entity_key LIKE \'sig:%\' inside join on h'
    );

    // Direct call check: exactly 2 LIKE 'sig:%' predicates in promotion CTE (+ 1 in lock probe = 3 total)
    const directTx = createMockSql(() => []);
    await executeFourTableGuestPromotionSql(directTx, {
      lockedKeys: [{ workspace_id: 2, keyword_id: 19, image_signature: SIG_A }],
      deduped: [{ image_signature: SIG_A, pin_id: '555000000001', clean_domain: null, creator_username: null, destination_url: null, save_count: -1, is_hydrated: false }],
      imageSigs: [SIG_A]
    });
    const directCount = (directTx.calls[0].sql.match(/h\.entity_key LIKE 'sig:%'/g) || []).length;
    const probeCount = (probeSql.match(/h\.entity_key LIKE 'sig:%'/g) || []).length;
    assert.deepEqual([probeCount, directCount], [1, 2]);
  });
});

/**
 * tests/136-batch2-hub-stats-and-api-scale.test.mjs
 *
 * PAE V6 Batch 2 Offline Behavioral Suite — Part 1 (`<= 460 NL`, 0 `node:fs`, 0 public IPv4 dials):
 *  1. `folder_summary_stats` global sorting across all 6 sort keys & `[10, 25, 50]` pagination for 50 synthetic campaigns
 *  2. `(dirty_version, synced_version)` linearizable concurrency race + ABA stale-overwrite guard
 *  3. `<= 5` inline self-heal vs `> 5` instant snapshot (`stats_refreshing: true`) + single-flight background refresh
 *  4. `GET /api/folders/:id` write-through Header <-> Hub parity
 *  5. SQL-paginated `/api/folders/:id/crossover` (`paged_pins AS MATERIALIZED`), pre-filtered `GET /api/pulse/3d`
 *     (`OFFSET 0`), `GET /api/creators` (`default 25, max 200`), `GET /api/keywords?sort=total_pins`,
 *     `GET /api/folders/:id/creators`, `GET /api/newborn/candidates`, and `GET /api/watchlist` clamped cache key.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { parseFoldersHubQueryOptions } from '../src/modules/keywords/folders-read-hub-sql.mjs';
import { listFolders, getFolder } from '../src/modules/keywords/folders-read.mjs';
import {
  markFolderSummaryDirty,
  upsertFolderSummaryStatsRow,
  refreshFolderSummaryStats,
  scheduleBackgroundFolderSummaryRefresh
} from '../src/modules/keywords/folder-summary-stats.mjs';
import { queryAggregatedFolderPins } from '../src/modules/keywords/folders-crossover-sql.mjs';
import { buildPulseGainingPinsCtesSql } from '../src/modules/pulse/pulse-radar-window-sql.mjs';
import { listKeywords } from '../src/modules/keywords/serp-dossier-list.mjs';
import { listFolderCreatorsWithDiscovery } from '../src/modules/keywords/folders-creators-discovery.mjs';
import { listNewbornCandidates } from '../src/modules/newborn/queries-candidates.mjs';
import { invalidateWorkspaceCaches, foldersListCache } from '../src/lib/cache-registry.mjs';
import { execComposedSql } from '../src/lib/sql-fragments.mjs';
import { requestContextStorage } from '../src/http/security-and-response.mjs';
import { TWO_WORKSPACES_FIXTURE, createMockSql, makeTestApp, makeWsHeaders } from './helpers/mock-harness.mjs';

function make50CampaignRows(wid = 2) {
  const baseMs = Date.parse('2026-12-01T00:00:00.000Z');
  return Array.from({ length: 50 }, (_, idx) => {
    const id = idx + 1;
    const ts = new Date(baseMs + (id * 3_600_000)).toISOString();
    return {
      id,
      workspace_id: wid,
      project_id: 'default',
      name: `Campaign ${String(51 - id).padStart(2, '0')}`,
      description: `Synthetic scale campaign #${id}`,
      color: '#6366f1',
      icon: 'folder',
      source_cluster_id: null,
      serp_top_n: 25,
      effective_serp_top_n: 25,
      serp_crawl_enabled: true,
      newborn_crawl_enabled: true,
      newborn_cadence_days: 10,
      effective_newborn_cadence_days: 10,
      velocity_tracking_enabled: true,
      metadata: {},
      created_at: ts,
      updated_at: ts,
      keyword_count: ((id * 7) % 40) + 1,
      creator_count: (id % 12) + 1,
      pinned_domain_count: (id % 5),
      unique_pins_count: ((id * 31) % 500) + 10,
      active_pins_count: ((id * 17) % 200) + 5,
      vault_pins_count: id % 20,
      newborn_inbox_count: id % 15,
      domain_count: ((id * 13) % 90) + 2,
      discovered_creator_count: id % 25,
      taxonomy_terms_count: ((id * 19) % 140) + 3,
      promoted_ads_count: id % 7,
      pin_graph_seeds_count: id % 9,
      keywords_preview: [{ id: id * 10, keyword: `kw-${id}` }],
      _fss_dirty: false
    };
  });
}

function sortCampaignRows(rows, sort, sortDir) {
  const mul = sortDir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (sort === 'name') {
      const cmp = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      return cmp !== 0 ? cmp * mul : (a.id - b.id) * mul;
    }
    if (sort === 'updated_at') {
      const cmp = Date.parse(a.updated_at) - Date.parse(b.updated_at);
      return cmp !== 0 ? cmp * mul : a.id - b.id;
    }
    const diff = Number(a[sort] || 0) - Number(b[sort] || 0);
    if (diff !== 0) return diff * mul;
    return (b.unique_pins_count - a.unique_pins_count) || (a.id - b.id);
  });
}

function unwrapJsonbParam(v) {
  const raw = v && typeof v === 'object' && 'value' in v ? v.value : v;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

describe('136.1 folder_summary_stats 50-Campaign Global Sorting, Pagination & Validation', () => {
  it('validates all 6 sort keys + aliases, rejects invalid sort/sort_dir with 400, and paginates 50 campaigns across [10, 25, 50]', async () => {
    invalidateWorkspaceCaches(null);
    assert.deepEqual(
      parseFoldersHubQueryOptions({ sort: 'pins', sort_dir: 'asc', limit: '25', page: '2' }),
      { q: '', sort: 'unique_pins_count', sortDir: 'asc', limit: 25, offset: 25, page: 2 }
    );
    assert.equal(parseFoldersHubQueryOptions({ limit: '500' }).limit, 50, 'Hub limit must clamp strictly to 50');
    assert.equal(parseFoldersHubQueryOptions({ sort: 'name' }).sortDir, 'asc', 'name sort defaults to asc');
    assert.throws(() => parseFoldersHubQueryOptions({ sort: 'bogus_col' }), (e) => e?.status === 400);
    assert.throws(() => parseFoldersHubQueryOptions({ sort: 'name', sort_dir: 'sideways' }), (e) => e?.status === 400);

    const all50 = make50CampaignRows(2);
    const totalKwSum = all50.reduce((s, r) => s + r.keyword_count, 0);
    const hubSql = createMockSql((q, vals) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/FROM ws_folders wf[\s\S]*CROSS JOIN dirty_agg/i.test(q)) {
        const orderTail = q.slice(q.lastIndexOf('ORDER BY'));
        const isAsc = /^ORDER BY\s+[^,]+\bASC\b/i.test(orderTail);
        const sortKey = orderTail.match(/^ORDER BY\s+(?:LOWER\()?wf\.(\w+)/i)?.[1] || 'updated_at';
        const limitVal = Number(vals[vals.length - 2]);
        const offsetVal = Number(vals[vals.length - 1]);
        const likePattern = vals.find((v) => typeof v === 'string' && v.startsWith('%') && v.endsWith('%'));
        const needle = likePattern ? likePattern.slice(1, -1) : '';
        const filtered = needle
          ? all50.filter((r) => r.name.toLowerCase().includes(needle) || r.description.toLowerCase().includes(needle))
          : all50;
        const sorted = sortCampaignRows(filtered, sortKey, isAsc ? 'asc' : 'desc');
        return sorted.slice(offsetVal, offsetVal + limitVal).map((r) => ({
          ...r,
          _total_count: filtered.length,
          _dirty_folder_ids: [],
          _dirty_count: 0,
          _ws_total_folders: all50.length,
          _ws_total_keywords: totalKwSum
        }));
      }
      return [];
    });

    const sortKeys = ['unique_pins_count', 'domain_count', 'taxonomy_terms_count', 'keyword_count', 'name', 'updated_at'];
    for (const sortKey of sortKeys) {
      for (const dir of ['desc', 'asc']) {
        const expected = sortCampaignRows(all50, sortKey, dir);
        const p1 = await listFolders(hubSql, { workspaceId: 2, sort: sortKey, sortDir: dir, limit: 10, page: 1, bypassCache: true, includeMeta: true });
        const p2 = await listFolders(hubSql, { workspaceId: 2, sort: sortKey, sortDir: dir, limit: 10, page: 2, bypassCache: true, includeMeta: true });
        assert.deepEqual(p1.folders.map((f) => f.id), expected.slice(0, 10).map((f) => f.id), `Page 1 global order mismatch for ${sortKey} ${dir}`);
        assert.deepEqual(p2.folders.map((f) => f.id), expected.slice(10, 20).map((f) => f.id), `Page 2 global order mismatch for ${sortKey} ${dir}`);
        assert.deepEqual([p1.total, p1.total_pages, p1.has_more, p1.stats_refreshing], [50, 5, true, false]);
      }
    }

    // Verify [10, 25, 50] page sizes and HTTP 400 on invalid sort/sort_dir via GET /api/folders
    const app = makeTestApp({ sql: hubSql });
    try {
      for (const [lim, expPages, expHasMore] of [[10, 5, true], [25, 2, true], [50, 1, false]]) {
        const res = await app.inject({
          method: 'GET', url: `/api/folders?sort=unique_pins_count&sort_dir=desc&limit=${lim}&page=1`,
          headers: makeWsHeaders(2)
        });
        assert.equal(res.statusCode, 200);
        const body = res.json();
        assert.deepEqual([body.folders.length, body.total, body.limit, body.total_pages, body.has_more, body.total_keywords_count], [lim, 50, lim, expPages, expHasMore, totalKwSum]);
      }
      const qRes = await app.inject({ method: 'GET', url: '/api/folders?q=campaign%2001&limit=10', headers: makeWsHeaders(2) });
      assert.equal(qRes.statusCode, 200);
      assert.equal(qRes.json().folders.length, 1);

      const badSort = await app.inject({ method: 'GET', url: '/api/folders?sort=invalid_col', headers: makeWsHeaders(2) });
      assert.equal(badSort.statusCode, 400);
      const badDir = await app.inject({ method: 'GET', url: '/api/folders?sort=name&sort_dir=random', headers: makeWsHeaders(2) });
      assert.equal(badDir.statusCode, 400);
    } finally {
      await app.close();
    }
  });
});

describe('136.2 (dirty_version, synced_version) Race, Inline <=5 vs Background >5 & Header<->Hub Write-Through', () => {
  it('preserves dirty state on concurrent markFolderSummaryDirty during refreshFolderSummaryStats and enforces ABA stale-overwrite guard', async () => {
    // In-memory simulation of PostgreSQL folder_summary_stats MVCC version semantics
    const state = new Map([[10, { dirty_version: 2, synced_version: 0, unique_pins_count: 5 }]]);
    let concurrentBumped = false;
    const raceSql = createMockSql(async (q, vals) => {
      if (/INSERT INTO folder_summary_stats[\s\S]*dirty_version = folder_summary_stats\.dirty_version \+ 1/i.test(q)) {
        const cur = state.get(10);
        cur.dirty_version += 1;
        return [{ folder_id: 10 }];
      }
      if (/SELECT fss\.folder_id::int AS folder_id, fss\.dirty_version::bigint/i.test(q)) {
        const cur = state.get(10);
        return [{ folder_id: 10, dirty_version: cur.dirty_version }];
      }
      if (/FROM keyword_folders f[\s\S]*LEFT JOIN/i.test(q) && !/INSERT INTO folder_summary_stats/i.test(q)) {
        // Simulate concurrent mutation landing AFTER snap_ver=2 read and BEFORE batch upsert commits!
        if (!concurrentBumped) {
          concurrentBumped = true;
          await markFolderSummaryDirty(raceSql, 2, [10]);
        }
        return [{ id: 10, workspace_id: 2, name: 'Race Camp', keyword_count: 3, unique_pins_count: 42, domain_count: 4, taxonomy_terms_count: 7, keywords_preview: [] }];
      }
      if (/WITH incoming AS[\s\S]*INSERT INTO folder_summary_stats/i.test(q)) {
        assert.match(q, /WHERE EXCLUDED\.synced_version >= folder_summary_stats\.synced_version/i);
        assert.match(q, /synced_version = GREATEST\(folder_summary_stats\.synced_version, EXCLUDED\.synced_version\)/i);
        const recs = unwrapJsonbParam(vals[0]);
        for (const r of recs) {
          const cur = state.get(r.folder_id);
          if (r.snap_ver >= cur.synced_version) {
            cur.unique_pins_count = r.unique_pins_count;
            cur.synced_version = Math.max(cur.synced_version, r.snap_ver);
          }
        }
        return recs.map((r) => ({ folder_id: r.folder_id }));
      }
      if (/INSERT INTO folder_summary_stats[\s\S]*ON CONFLICT \(workspace_id, folder_id\) DO UPDATE/i.test(q)) {
        assert.match(q, /WHERE EXCLUDED\.synced_version >= folder_summary_stats\.synced_version/i);
        const snapVer = Number(vals[13]);
        const uniqPins = Number(vals[3]);
        const cur = state.get(10);
        if (snapVer >= cur.synced_version) {
          cur.unique_pins_count = uniqPins;
          cur.synced_version = Math.max(cur.synced_version, snapVer);
        }
        return [];
      }
      return [];
    });

    await refreshFolderSummaryStats(raceSql, 2, [10], { chunkSize: 10 });
    assert.deepEqual(state.get(10), { dirty_version: 3, synced_version: 2, unique_pins_count: 42 },
      'Concurrent markFolderSummaryDirty during refresh MUST leave synced_version (2) < dirty_version (3)');

    // ABA stale-overwrite guard: slow writer with snapVer=1 must NOT overwrite synced_version=2 row
    await upsertFolderSummaryStatsRow(raceSql, 2, { id: 10, unique_pins_count: 999 }, 1);
    assert.equal(state.get(10).unique_pins_count, 42, 'ABA guard must reject stale snapVer < synced_version');
    assert.equal(state.get(10).synced_version, 2);
  });

  it('inline self-heals <= 5 dirty folders, returns stats_refreshing: true with single-flight background refresh for > 5, and writes through on GET /api/folders/:id', async () => {
    invalidateWorkspaceCaches(null);
    foldersListCache.clear();

    // Case A: <= 5 dirty folders -> inline self-heal + re-read -> stats_refreshing: false
    let inlineHubReads = 0;
    let inlineRefreshes = 0;
    const inlineSql = createMockSql((q) => {
      if (/FROM ws_folders wf[\s\S]*CROSS JOIN dirty_agg/i.test(q)) {
        inlineHubReads += 1;
        const dirty = inlineHubReads === 1 ? [1, 2, 3, 4, 5] : [];
        return [{ ...make50CampaignRows(2)[0], _total_count: 5, _dirty_folder_ids: dirty, _dirty_count: dirty.length, _ws_total_folders: 5, _ws_total_keywords: 5 }];
      }
      if (/SELECT fss\.folder_id::int AS folder_id/i.test(q)) return [1, 2, 3, 4, 5].map((id) => ({ folder_id: id, dirty_version: 2 }));
      if (/WITH incoming AS[\s\S]*INSERT INTO folder_summary_stats/i.test(q)) { inlineRefreshes += 1; return [{ folder_id: 1 }]; }
      if (/FROM keyword_folders f/i.test(q)) return [{ id: 1, workspace_id: 2, name: 'Healed', keyword_count: 1, unique_pins_count: 15, keywords_preview: [] }];
      return [];
    });
    const inlineOut = await listFolders(inlineSql, { workspaceId: 2, bypassCache: true, includeMeta: true });
    assert.deepEqual([inlineOut.stats_refreshing, inlineHubReads, inlineRefreshes], [false, 2, 1], '<= 5 dirty folders must self-heal inline and re-read once');

    // Case B: > 5 dirty folders -> instant snapshot (stats_refreshing: true) + single-flight background refresh
    let bgStarted = 0;
    let releaseBg;
    const bgGate = new Promise((r) => { releaseBg = r; });
    const bgSql = createMockSql(async (q) => {
      if (/FROM ws_folders wf[\s\S]*CROSS JOIN dirty_agg/i.test(q)) {
        return [{ ...make50CampaignRows(3)[0], _total_count: 12, _dirty_folder_ids: [1, 2, 3, 4, 5, 6], _dirty_count: 6, _ws_total_folders: 12, _ws_total_keywords: 20 }];
      }
      if (/SELECT fss\.folder_id::int AS folder_id/i.test(q)) {
        bgStarted += 1;
        await bgGate;
        return [{ folder_id: 1, dirty_version: 2 }];
      }
      if (/FROM keyword_folders f/i.test(q)) return [{ id: 1, workspace_id: 3, name: 'Bg', keyword_count: 1, unique_pins_count: 9, keywords_preview: [] }];
      return [];
    });
    const instantOut = await listFolders(bgSql, { workspaceId: 3, bypassCache: true, includeMeta: true });
    assert.equal(instantOut.stats_refreshing, true, '> 5 dirty folders must return instant snapshot with stats_refreshing: true');
    // Second concurrent call on same (sql, workspaceId) must coalesce single-flight (returns false)
    assert.equal(scheduleBackgroundFolderSummaryRefresh(bgSql, 3, [1, 2, 3, 4, 5, 6]), false, 'Duplicate concurrent background refresh must coalesce single-flight');
    releaseBg();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(bgStarted >= 1);

    // Case C: PR #43 read-only GET /api/folders/:id snapshot + async background SWR upsert via ctx.waitUntil
    const wtSql = createMockSql((q) => {
      if (/discovered_creator_counts/i.test(q)) {
        return [{
          id: 77, workspace_id: 2, name: 'Header Parity', description: '', color: '#6366f1', icon: 'folder',
          keyword_count: 4, creator_count: 2, pinned_domain_count: 1, unique_pins_count: 88,
          active_pins_count: 70, vault_pins_count: 18, newborn_inbox_count: 6, domain_count: 14,
          discovered_creator_count: 9, taxonomy_terms_count: 33, promoted_ads_count: 2, pin_graph_seeds_count: 3,
          keywords_preview: [{ id: 1, keyword: 'oak shelf' }], metadata: {}, _snap_dirty_version: 5
        }];
      }
      if (/FROM keyword_folders f[\s\S]*LEFT JOIN folder_summary_stats fss/i.test(q)) {
        return [{
          id: 77, workspace_id: 2, name: 'Header Parity', description: '', color: '#6366f1', icon: 'folder',
          keyword_count: 4, creator_count: 2, pinned_domain_count: 1, unique_pins_count: 72,
          active_pins_count: 60, vault_pins_count: 12, newborn_inbox_count: 4, domain_count: 10,
          discovered_creator_count: 7, taxonomy_terms_count: 25, promoted_ads_count: 1, pin_graph_seeds_count: 2,
          keywords_preview: [{ id: 1, keyword: 'oak shelf' }], metadata: {},
          _fss_present: true, _fss_dirty: true
        }];
      }
      return [];
    });
    const bgTasks = [];
    const folderDetail = await requestContextStorage.run({ sql: wtSql, ctx: { waitUntil: (p) => bgTasks.push(p) } }, () => (
      getFolder(wtSql, 77, { workspaceId: 2, bypassCache: true })
    ));
    assert.equal(folderDetail.unique_pins_count, 72, 'GET /api/folders/:id must return instant folder_summary_stats snapshot without blocking');
    assert.equal(wtSql.calls.filter((c) => /INSERT INTO folder_summary_stats/i.test(c.sql)).length, 0, 'GET /api/folders/:id must execute 0 synchronous writes');
    assert.equal(bgTasks.length, 1, 'Dirty folder snapshot must schedule 1 background SWR refresh via ctx.waitUntil');
    await Promise.all(bgTasks);
    const wtCall = wtSql.calls.find((c) => /INSERT INTO folder_summary_stats/i.test(c.sql));
    assert.ok(wtCall, 'Background SWR refresh must persist updated KPIs into folder_summary_stats');
    assert.ok(wtCall.values.includes(88) && wtCall.values.includes(14) && wtCall.values.includes(33), 'Background SWR must persist Header KPIs identically to Hub');
  });
});

describe('136.3 Batch 2 API Scale Plans (Crossover, Pulse 3d, Creators, Keywords, Folder Creators, Newborn & Watchlist)', () => {
  it('enforces SQL-paginated crossover, pre-filtered Pulse 3d OFFSET 0, set-based keywords sort, bounded newborn & clamped creators/watchlist', async () => {
    // 1. SQL-paginated /api/folders/:id/crossover (paged_pins AS MATERIALIZED BEFORE ws_pin_anchors & ws_vel)
    const crossSql = createMockSql(() => []);
    await queryAggregatedFolderPins(crossSql, 14, 2, {
      queryOpts: { window: '24h', scope: 'all', sort: 'velocity_desc', page: 2, pageSize: 25, q: '', tags: [], tagMode: 'anchors', domain: '', creator: '' },
      totalKeywords: 5
    });
    const crossQ = crossSql.calls[0].sql;
    const pagedIdx = crossQ.indexOf('paged_pins AS MATERIALIZED');
    const anchorsIdx = crossQ.indexOf('ws_pin_anchors');
    const velIdx = crossQ.indexOf('ws_vel');
    assert.ok(pagedIdx > 0 && anchorsIdx > pagedIdx && velIdx > pagedIdx,
      'Crossover SQL must materialize paged_pins LIMIT/OFFSET strictly BEFORE ws_pin_anchors & ws_vel LATERAL');
    assert.ok(crossSql.calls[0].values.includes(25), 'Crossover SQL must bind pageSize=25 into LIMIT');

    // 2. Pre-filtered GET /api/pulse/3d plan health (OFFSET 0 optimization fence + pre-LATERAL predicates)
    let pulse3dSqlText = '';
    await execComposedSql((strings, ...vals) => {
      pulse3dSqlText = strings.reduce((acc, s, i) => acc + s + (i < vals.length ? `$${i + 1}` : ''), '');
      return [];
    }, ['', ''], buildPulseGainingPinsCtesSql({ is3d: true }));
    const offset0Idx = pulse3dSqlText.indexOf('OFFSET 0');
    const lateralIdx = pulse3dSqlText.indexOf('LATERAL (');
    assert.ok(offset0Idx > 0 && lateralIdx > offset0Idx, 'Pulse 3d must place OFFSET 0 pre-filter fence strictly BEFORE gains_3d LATERAL');
    assert.match(pulse3dSqlText, /lu\.is_hydrated = TRUE[\s\S]*COALESCE\(lu\.save_count, 0\) < 10000001[\s\S]*lu\.anchor_date < dt\.d_today[\s\S]*OFFSET 0/i);

    // 3. GET /api/keywords?sort=total_pins uses set-based kw_pin_counts CTE (zero per-row ksp LATERAL)
    const kwSql = createMockSql(() => []);
    await listKeywords(kwSql, { workspaceId: 2, sort: 'total_pins', limit: 25, offset: 0 });
    assert.match(kwSql.calls[0].sql, /kw_pin_counts AS[\s\S]*LEFT JOIN kw_pin_counts kc ON kc\.keyword_id = sf\.id/i);
    assert.equal(/LEFT JOIN LATERAL\s*\(\s*SELECT[^)]*FROM keyword_serp_positions/i.test(kwSql.calls[0].sql), false);

    // 4. GET /api/folders/:id/creators pushes SQL LIMIT/OFFSET in page_creators before velocity LATERAL
    const fcSql = createMockSql((q) => (/FROM keyword_folders/i.test(q) ? [{ id: 14, workspace_id: 2, name: 'Camp', metadata: {} }] : []));
    await listFolderCreatorsWithDiscovery(fcSql, 14, { workspaceId: 2, limit: 25, offset: 50 });
    const fcMain = fcSql.calls.find((c) => /page_creators AS MATERIALIZED/i.test(c.sql));
    assert.ok(fcMain, 'listFolderCreatorsWithDiscovery must materialize page_creators with SQL LIMIT/OFFSET');
    assert.match(fcMain.sql, /page_creators AS MATERIALIZED[\s\S]*LIMIT \$\d+ OFFSET \$\d+/i);
    assert.ok(fcMain.values.includes(25) && fcMain.values.includes(50));

    // 5. GET /api/newborn/candidates velocity sort bounds candidate_scope via LIMIT velCandidateWindow
    const nbSql = createMockSql(() => []);
    await listNewbornCandidates(nbSql, { workspace_id: 2, sort: 'save_velocity', limit: 25, offset: 0, skip_ownership_check: true });
    const nbMain = nbSql.calls.find((c) => /candidate_scope AS MATERIALIZED/i.test(c.sql));
    assert.ok(nbMain, 'listNewbornCandidates velocity sort must materialize bounded candidate_scope');
    assert.ok(nbMain.values.includes(250), 'candidate_scope LIMIT for (offset=0, limit=25) must be 250');

    // 6. GET /api/creators (default 25, max 200) & GET /api/watchlist clamped cache key (limit=999999 === limit=500)
    let watchlistDbReads = 0;
    const routeSql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/WITH watched_page AS/i.test(q)) { watchlistDbReads += 1; return []; }
      return [];
    });
    const app = makeTestApp({ sql: routeSql });
    try {
      const crDef = await app.inject({ method: 'GET', url: '/api/creators', headers: makeWsHeaders(2) });
      assert.equal(crDef.statusCode, 200);
      assert.equal(crDef.json().limit, 25, 'GET /api/creators must default limit to 25');

      const crMax = await app.inject({ method: 'GET', url: '/api/creators?limit=9999', headers: makeWsHeaders(2) });
      assert.equal(crMax.statusCode, 200);
      assert.equal(crMax.json().limit, 200, 'GET /api/creators must clamp limit to max 200');

      const wlBig = await app.inject({ method: 'GET', url: '/api/watchlist?limit=999999&offset=-50', headers: makeWsHeaders(2) });
      const wlClamped = await app.inject({ method: 'GET', url: '/api/watchlist?limit=500&offset=0', headers: makeWsHeaders(2) });
      assert.deepEqual([wlBig.statusCode, wlClamped.statusCode, watchlistDbReads], [200, 200, 1],
        'GET /api/watchlist must clamp limit/offset BEFORE cache key lookup so limit=999999 & limit=500 share 1 cached read');
    } finally {
      await app.close();
    }
  });
});

/**
 * tests/pg16/helpers/pr43-mig008-folder-and-creators-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration Proof Suite for PR #43 Part 1 (`<= 490 NL`, 0 `node:fs`):
 *  (a) Migration 008 clean apply, idempotency, x2 `--force` replay, canonical migration count (`8`),
 *      and `competitor_profiles.delta_reach_3d` / `delta_views_3d` DDL lock.
 *  (b) `getFolder()` read-only `folder_summary_stats` PK lookup (`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)`
 *      proving PK/index lookup + 0 writes inside `GET`) + real PG16 SWR stale background refresh.
 *  (c) Campaign + Global Creators 1-request SQL pagination (`filter=surges|watchlisted`, `totals_agg`,
 *      multi-chunk `?format=csv` streaming across >200 rows, `OR cc.is_linked` surface-filter fix,
 *      `folderCreatorsCache` hit & selective invalidation, `WS1 === WSN` isolation).
 *  (f) Stage 4 `delta_reach_3d` & `delta_views_3d` persistence (including `10,000,001` ceiling delta suppression).
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import { CANONICAL_V6_MIGRATIONS } from '../../../scripts/lib/migrate-cleanup.mjs';
import { runMigrations } from '../../../scripts/migrate.mjs';
import {
  folderCreatorsCache,
  folderDetailCache,
  invalidateFolderCache,
  invalidateWorkspaceCaches
} from '../../../src/lib/cache-registry.mjs';
import { requestContextStorage } from '../../../src/http/security-and-response.mjs';
import { getFolder } from '../../../src/modules/keywords/folders-read.mjs';
import { refreshFolderSummaryStats, markFolderSummaryDirty } from '../../../src/modules/keywords/folder-summary-stats.mjs';
import { listFolderCreatorsWithDiscovery } from '../../../src/modules/keywords/folders-creators-discovery.mjs';
import { listCompetitors } from '../../../src/modules/creators/competitors-crud.mjs';
import {
  loadCreatorHistoryBaselinesBatch,
  buildCreatorProfileMetricRecord,
  upsertCreatorProfileMetricsBatch
} from '../../../scripts/lib/creator-profile-metrics-queries.mjs';
import { PINTEREST_CEILING_VALUE } from '../../../src/core/pinterest/pin-metrics.mjs';
import { makeTestApp, makeWsHeaders } from '../../helpers/mock-harness.mjs';
import {
  EXPECTED_V6_BASE_TABLE_COUNT,
  createExplainRecorder,
  runWarmedCapturedExplain,
  assertExplainPerfLock
} from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_pr43_part1_rollback__');

async function withRolledBackTx(sql, fn) {
  try {
    await sql.begin(async (tx) => {
      await fn(tx);
      throw ROLLBACK_SENTINEL;
    });
  } catch (err) {
    if (err !== ROLLBACK_SENTINEL) throw err;
  }
}

async function createWs(db, slug) {
  const [ws] = await db`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`PR43 ${slug}`}, ${slug}, 'zap', FALSE)
    RETURNING id;
  `;
  await db`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return Number(ws.id);
}

async function proveMigration008(sql) {
  const expectedCount = CANONICAL_V6_MIGRATIONS.length;
  assert.ok(expectedCount >= 8, 'Canonical migrations must include 008_creator_deltas_3d');
  assert.ok(CANONICAL_V6_MIGRATIONS.some((m) => m.version === '008' && m.name === 'creator_deltas_3d'));

  const force1 = await runMigrations({ sqlClient: sql, force: true });
  const force2 = await runMigrations({ sqlClient: sql, force: true });
  const noop = await runMigrations({ sqlClient: sql });
  assert.deepEqual([force1.applied, force2.applied, noop.applied, noop.skipped], [expectedCount, expectedCount, 0, expectedCount]);

  const [inv] = await sql`
    SELECT
      (SELECT COUNT(*)::int FROM pg_tables WHERE schemaname = 'public') AS tables,
      (SELECT COUNT(*)::int FROM pg_matviews WHERE schemaname = 'public') AS matviews,
      (SELECT COUNT(*)::int FROM public.schema_migrations) AS migrations,
      (SELECT name FROM public.schema_migrations WHERE version = '008') AS mig008;
  `;
  assert.deepEqual([inv.tables, inv.matviews, inv.migrations, inv.mig008], [EXPECTED_V6_BASE_TABLE_COUNT, 0, expectedCount, 'creator_deltas_3d']);

  const cols = await sql`
    SELECT column_name, data_type, is_nullable, column_default
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'competitor_profiles'
      AND column_name IN ('delta_reach_3d', 'delta_views_3d')
    ORDER BY column_name ASC;
  `;
  assert.deepEqual(
    cols.map((c) => [c.column_name, c.data_type, c.is_nullable, c.column_default]),
    [
      ['delta_reach_3d', 'bigint', 'YES', null],
      ['delta_views_3d', 'bigint', 'YES', null]
    ],
    'Migrations 008+009 must define nullable BIGINT delta_reach_3d & delta_views_3d with no default (true NULL for un-baselined creators)'
  );
}

async function proveGetFolderReadOnlyPkExplainAndSwr(sql) {
  // 1. Warmed EXPLAIN (ANALYZE, BUFFERS, TIMING OFF) inside rolled-back tx with 200 seeded folders
  await withRolledBackTx(sql, async (tx) => {
    const wid = await createWs(tx, `pr43-gf-exp-${Date.now().toString(36)}`);
    const fRows = await tx`
      INSERT INTO public.keyword_folders (workspace_id, name, project_id)
      SELECT ${wid}::int, 'PR43 Explain Camp ' || g::text, 'default'
      FROM generate_series(1, 1500) g
      RETURNING id;
    `;
    const targetFid = Number(fRows[750].id);
    await tx`
      INSERT INTO public.folder_summary_stats (
        workspace_id, folder_id, keyword_count, unique_pins_count, active_pins_count,
        vault_pins_count, domain_count, discovered_creator_count, taxonomy_terms_count,
        dirty_version, synced_version, refreshed_at
      )
      SELECT ${wid}::int, kf.id, 3, 42, 30, 12, 5, 4, 18, 1, 1, NOW()
      FROM public.keyword_folders kf
      WHERE kf.workspace_id = ${wid};
    `;
    await tx`ANALYZE public.keyword_folders, public.folder_summary_stats, public.workspace_settings;`;
    await tx`SET LOCAL jit = off;`;

    const captured = [];
    const recTx = createExplainRecorder(tx, captured);
    folderDetailCache.clear();
    const det = await getFolder(recTx, targetFid, { workspaceId: wid, bypassCache: true });
    assert.equal(det?.unique_pins_count, 42);
    assert.equal(captured.length, 1, 'getFolder() must execute strictly 1 read-only snapshot query');
    const qText = captured[0].strings.join(' ');
    assert.equal(/\b(?:INSERT|UPDATE|DELETE)\b/i.test(qText), false, 'getFolder() must execute 0 writes inside GET');

    const exp = await runWarmedCapturedExplain(tx, captured[0]);
    const analysis = assertExplainPerfLock(exp, {
      label: 'PR43 getFolder() PK snapshot',
      requiredIndex: ['folder_summary_stats_pkey'],
      forbidSeqScanTables: ['folder_summary_stats', 'keyword_folders', 'universal_master_pins']
    });
    assert.ok(
      analysis.indexNames.includes('keyword_folders_pkey') || analysis.indexNames.includes('uq_kf_id_workspace'),
      `Expected keyword_folders PK/unique index, saw [${analysis.indexNames.join(', ')}]`
    );
    console.log(`[PR43-PG16-EXPLAIN] getFolder_pk: minMs=${exp.minMs.toFixed(3)}ms bufs=${analysis.totalSharedBlocks} idx=[${analysis.indexNames.join(',')}] seq=[${analysis.seqScanRelations.join(',')}]`);
  });

  // 2. Real PG16 SWR background refresh on dirty folder_summary_stats (temp workspace cleaned in finally)
  const swrWid = await createWs(sql, `pr43-gf-swr-${Date.now().toString(36)}`);
  try {
    const [folder] = await sql`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${swrWid}, 'PR43 SWR Camp', 'default') RETURNING id;`;
    const fid = Number(folder.id);
    const [kw] = await sql`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr43 swr kw ${swrWid}`}, ${`pr43-swr-kw-${swrWid}`}) RETURNING id;`;
    const pinId = `9943000${String(swrWid).padStart(11, '0')}`;
    await sql`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${swrWid}, ${kw.id}, TRUE);`;
    await sql`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${fid}, ${swrWid}, ${kw.id}, TRUE);`;
    await sql`INSERT INTO public.universal_master_pins (pin_id, title, creator_username, pin_status, save_count, is_hydrated) VALUES (${pinId}, 'PR43 SWR Pin', 'pr43_swr_creator', 'live', 120, TRUE);`;
    await sql`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${swrWid}, ${kw.id}, ${pinId}, 1, FALSE);`;
    await sql`
      INSERT INTO public.folder_summary_stats (workspace_id, folder_id, keyword_count, unique_pins_count, dirty_version, synced_version)
      VALUES (${swrWid}, ${fid}, 0, 0, 2, 1)
      ON CONFLICT (workspace_id, folder_id) DO UPDATE SET unique_pins_count = 0, dirty_version = 2, synced_version = 1;
    `;
    await markFolderSummaryDirty(sql, swrWid, fid);
    folderDetailCache.clear();

    const bgTasks = [];
    const instant = await requestContextStorage.run({ sql, ctx: { waitUntil: (p) => bgTasks.push(p) } }, () => (
      getFolder(sql, fid, { workspaceId: swrWid, bypassCache: true })
    ));
    assert.equal(instant.unique_pins_count, 0, 'Dirty getFolder() must return existing snapshot immediately without blocking');
    assert.equal(bgTasks.length, 1, 'Dirty getFolder() must schedule 1 background SWR refresh via ctx.waitUntil');
    await Promise.all(bgTasks);

    const [healedRow] = await sql`SELECT unique_pins_count, dirty_version, synced_version FROM public.folder_summary_stats WHERE workspace_id = ${swrWid} AND folder_id = ${fid};`;
    assert.equal(Number(healedRow.unique_pins_count), 1, 'SWR refresh must update folder_summary_stats unique_pins_count cleanly');
    assert.ok(Number(healedRow.synced_version) >= Number(healedRow.dirty_version), 'SWR refresh must advance synced_version >= dirty_version');
    const fresh = await getFolder(sql, fid, { workspaceId: swrWid });
    assert.equal(fresh.unique_pins_count, 1, 'Post-SWR getFolder() must serve refreshed unique_pins_count');
  } finally {
    await sql`DELETE FROM public.tracked_keywords WHERE canonical_keyword = ${`pr43-swr-kw-${swrWid}`};`.catch(() => {});
    await sql`DELETE FROM public.universal_master_pins WHERE pin_id = ${`9943000${String(swrWid).padStart(11, '0')}`};`.catch(() => {});
    await sql`DELETE FROM public.workspaces WHERE id = ${swrWid};`.catch(() => {});
    invalidateWorkspaceCaches(swrWid);
  }
}

async function proveCreatorsPaginationCsvCacheAndSurfaceFix(sql) {
  await withRolledBackTx(sql, async (tx) => {
    folderCreatorsCache.clear();
    const wid1 = await createWs(tx, `pr43-cr-ws1-${Date.now().toString(36)}`);
    const wid2 = await createWs(tx, `pr43-cr-ws2-${Date.now().toString(36)}`);
    const [f1a] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid1}, 'PR43 Cr Camp A', 'default') RETURNING id;`;
    const [f1b] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid1}, 'PR43 Cr Camp B', 'default') RETURNING id;`;
    const [f2a] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid2}, 'PR43 Cr WS2 Camp', 'default') RETURNING id;`;
    const [kw1] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('pr43 cr pag kw1', 'pr43-cr-pag-kw1') RETURNING id;`;
    const [kw2] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('pr43 cr pag kw2', 'pr43-cr-pag-kw2') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid1}, ${kw1.id}, TRUE), (${wid2}, ${kw2.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${f1a.id}, ${wid1}, ${kw1.id}, TRUE), (${f1b.id}, ${wid1}, ${kw1.id}, TRUE), (${f2a.id}, ${wid2}, ${kw2.id}, TRUE);`;

    // Seed 212 creators in WS1 Folder A (triggers 2-chunk CSV: 200 + 12) + 2 creators in WS2
    const [cpSurge] = await tx`INSERT INTO public.competitor_profiles (username, display_name, website_url, monthly_reach, delta_reach_24h, profile_views, total_pins, total_boards, profile_status) VALUES ('pr43_surge_star', 'Surge Star', 'https://surgestar.example.com', 500000, 45000, 900000, 200, 25, 'active') RETURNING id;`;
    const [cpCeil] = await tx`INSERT INTO public.competitor_profiles (username, display_name, website_url, monthly_reach, delta_reach_24h, profile_views, total_pins, total_boards, profile_status) VALUES ('pr43_ceil_10m', 'Ceiling 10M', 'https://ceil10m.example.com', ${PINTEREST_CEILING_VALUE}, 900000, ${PINTEREST_CEILING_VALUE}, 500, 50, 'active') RETURNING id;`;
    const [cpWl] = await tx`INSERT INTO public.competitor_profiles (username, display_name, website_url, monthly_reach, delta_reach_24h, profile_views, total_pins, total_boards, profile_status) VALUES ('pr43_wl_newborn', 'Watchlisted NB', 'https://wlnb.example.com', 250000, 0, 400000, 120, 18, 'active') RETURNING id;`;
    const [cpWs2] = await tx`INSERT INTO public.competitor_profiles (username, display_name, website_url, monthly_reach, delta_reach_24h, profile_views, total_pins, total_boards, profile_status) VALUES ('pr43_ws2_only', 'WS2 Isolated', 'https://ws2only.example.com', 900000, 88000, 1200000, 300, 30, 'active') RETURNING id;`;

    await tx`
      INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active, source)
      VALUES (${f1a.id}, ${wid1}, ${cpSurge.id}, TRUE, 'manual'),
             (${f1a.id}, ${wid1}, ${cpCeil.id}, TRUE, 'manual'),
             (${f1a.id}, ${wid1}, ${cpWl.id}, TRUE, 'manual'),
             (${f1b.id}, ${wid1}, ${cpSurge.id}, TRUE, 'manual'),
             (${f2a.id}, ${wid2}, ${cpWs2.id}, TRUE, 'manual');
    `;
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${wid1}, 'creator', 'pr43_wl_newborn');`;

    // Active SERP pin for cpSurge ONLY; Newborn pin for cpWl ONLY (proves OR cc.is_linked fix!)
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, creator_username, origin_creator_username, pinner_username, save_count, is_hydrated, pin_status)
      VALUES
        ('994310000000000001', 'Active SERP Surge', 'pr43_surge_star', 'pr43_surge_star', 'pr43_surge_star', 400, TRUE, 'live'),
        ('994310000000000002', 'Newborn WL Pin', 'pr43_wl_newborn', 'pr43_wl_newborn', 'pr43_wl_newborn', 300, TRUE, 'live'),
        ('994310000000000003', 'WS2 Only Pin', 'pr43_ws2_only', 'pr43_ws2_only', 'pr43_ws2_only', 500, TRUE, 'live');
    `;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${wid1}, ${kw1.id}, '994310000000000001', 1, FALSE), (${wid2}, ${kw2.id}, '994310000000000003', 1, FALSE);`;
    await tx`INSERT INTO public.workspace_newborn_pins (workspace_id, folder_id, pin_id, stage, qualified, golden_score) VALUES (${wid1}, ${f1a.id}, '994310000000000002', 'discovered', TRUE, 88);`;

    // Bulk seed 209 extra linked creators into WS1 Folder A to exceed 200-row CSV chunk size
    const extraCps = await tx`
      INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, delta_reach_24h, profile_views, total_pins, total_boards, profile_status)
      SELECT 'pr43_bulk_cr_' || lpad(g::text, 3, '0'), 'Bulk ' || g::text, 10000 + g, 0, 20000 + g, 10, 2, 'active'
      FROM generate_series(1, 209) g
      RETURNING id;
    `;
    await tx`
      INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active, source)
      SELECT ${f1a.id}::int, ${wid1}::int, id, TRUE, 'manual'
      FROM unnest(${extraCps.map((r) => Number(r.id))}::int[]) AS t(id);
    `;

    // 1. Campaign Creators SQL pagination + filter=surges|watchlisted + totals_agg + OR cc.is_linked fix
    const surgesRes = await listFolderCreatorsWithDiscovery(tx, f1a.id, { workspaceId: wid1, filter: 'surges', limit: 10, page: 1 });
    assert.deepEqual(surgesRes.creators.map((c) => c.username), ['pr43_surge_star'], 'filter=surges must include positive gainer and exclude 10M+ ceiling & 0-delta');
    assert.equal(surgesRes.totals.total_creators, 1, 'totals_agg must reflect filtered surge count');

    const wlRes = await listFolderCreatorsWithDiscovery(tx, f1a.id, { workspaceId: wid1, filter: 'watchlisted', limit: 10, page: 1 });
    assert.deepEqual(wlRes.creators.map((c) => c.username), ['pr43_wl_newborn'], 'filter=watchlisted must return watchlisted creator only');

    const nbSurf = await listFolderCreatorsWithDiscovery(tx, f1a.id, { workspaceId: wid1, surface: 'newborn', limit: 25, page: 1 });
    assert.deepEqual(nbSurf.creators.map((c) => c.username), ['pr43_wl_newborn'], 'OR cc.is_linked fix: linked creator with 0 newborn pins must NOT leak into surface=newborn');

    // 2. Global listCompetitors pagination + filter=surges + WS1 === WSN isolation
    const gWs1 = await listCompetitors(tx, { workspaceId: wid1, filter: 'surges', limit: 10, offset: 0, includeMeta: true });
    assert.deepEqual(gWs1.competitors.map((c) => c.username), ['pr43_surge_star']);
    const gWs2 = await listCompetitors(tx, { workspaceId: wid2, filter: 'surges', limit: 10, offset: 0, includeMeta: true });
    assert.deepEqual(gWs2.competitors.map((c) => c.username), ['pr43_ws2_only']);

    // 3. Multi-chunk ?format=csv (>200 rows) + folderCreatorsCache hit & selective invalidation on real PG16
    await refreshFolderSummaryStats(tx, wid1, [f1a.id, f1b.id]);
    const app = makeTestApp({ sql: tx });
    try {
      const csvRes = await app.inject({ method: 'GET', url: `/api/folders/${f1a.id}/creators?format=csv`, headers: makeWsHeaders(wid1) });
      assert.equal(csvRes.statusCode, 200);
      assert.match(String(csvRes.headers['content-type'] || ''), /text\/csv/i);
      const csvLines = csvRes.body.trim().split('\n');
      assert.equal(csvLines.length, 1 + 212, 'Multi-chunk CSV must stream header + all 212 WS1 rows across 2 SQL chunks (200+12)');
      assert.equal(csvRes.body.includes('pr43_ws2_only'), false, 'CSV export must never leak WS2 creator into WS1');

      const gCsv = await app.inject({ method: 'GET', url: '/api/creators?format=csv', headers: makeWsHeaders(wid1) });
      assert.equal(gCsv.statusCode, 200);
      assert.equal(gCsv.body.trim().split('\n').length, 1 + 212, 'Global /api/creators?format=csv must stream all 212 WS1 rows across 2 chunks');
      assert.equal(gCsv.body.includes('pr43_ws2_only'), false);

      // folderCreatorsCache HIT + selective invalidation on real PG16
      const captured = [];
      const recApp = makeTestApp({ sql: createExplainRecorder(tx, captured) });
      try {
        const p1 = await recApp.inject({ method: 'GET', url: `/api/folders/${f1a.id}/creators?page=1&limit=10`, headers: makeWsHeaders(wid1) });
        assert.equal(p1.statusCode, 200);
        assert.equal(p1.json().total, 212);
        const beforeHit = captured.length;
        const p2 = await recApp.inject({ method: 'GET', url: `/api/folders/${f1a.id}/creators?page=1&limit=10`, headers: makeWsHeaders(wid1) });
        assert.equal(p2.statusCode, 200);
        const discoveryAfterHit = captured.slice(beforeHit).filter((c) => /folder_creators_serp/i.test(c.strings.join(' ')));
        assert.equal(discoveryAfterHit.length, 0, '2nd identical GET must hit folderCreatorsCache with 0 discovery queries');

        // Populate sibling f1b, then invalidate f1a ONLY
        await recApp.inject({ method: 'GET', url: `/api/folders/${f1b.id}/creators?page=1&limit=10`, headers: makeWsHeaders(wid1) });
        invalidateFolderCache(f1a.id, wid1);
        const beforeSib = captured.length;
        await recApp.inject({ method: 'GET', url: `/api/folders/${f1b.id}/creators?page=1&limit=10`, headers: makeWsHeaders(wid1) });
        assert.equal(captured.slice(beforeSib).filter((c) => /folder_creators_serp/i.test(c.strings.join(' '))).length, 0, 'Sibling folder f1b must stay cached');
        const beforeEvicted = captured.length;
        await recApp.inject({ method: 'GET', url: `/api/folders/${f1a.id}/creators?page=1&limit=10`, headers: makeWsHeaders(wid1) });
        assert.equal(captured.slice(beforeEvicted).filter((c) => /folder_creators_serp/i.test(c.strings.join(' '))).length, 1, 'Evicted folder f1a must refetch from PG16');
      } finally {
        await recApp.close();
      }
    } finally {
      await app.close();
      folderCreatorsCache.clear();
    }
  });
}

async function proveStage4Delta3dPersistenceAndCeilingGuard(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const [cpNorm] = await tx`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, profile_status) VALUES ('pr43_s4_norm', 'Norm 3D', 100000, 200000, 'active') RETURNING id;`;
    const [cpCeil] = await tx`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, profile_status) VALUES ('pr43_s4_ceil', 'Ceil 3D', 8500000, 9000000, 'active') RETURNING id;`;

    await tx`
      INSERT INTO public.competitor_history_snapshots (competitor_id, recorded_date, monthly_reach, profile_views, total_pins, total_boards)
      VALUES
        (${cpNorm.id}, (NOW() AT TIME ZONE 'UTC')::date - 7, 100000, 200000, 80, 5),
        (${cpNorm.id}, (NOW() AT TIME ZONE 'UTC')::date - 3, 120000, 240000, 90, 6),
        (${cpNorm.id}, (NOW() AT TIME ZONE 'UTC')::date - 1, 145000, 290000, 95, 6),
        (${cpCeil.id}, (NOW() AT TIME ZONE 'UTC')::date - 7, 8000000, 8500000, 400, 20),
        (${cpCeil.id}, (NOW() AT TIME ZONE 'UTC')::date - 3, 8500000, 9000000, 410, 20),
        (${cpCeil.id}, (NOW() AT TIME ZONE 'UTC')::date - 1, 9000000, 9500000, 420, 20);
    `;

    const histMap = await loadCreatorHistoryBaselinesBatch(tx, [cpNorm.id, cpCeil.id]);
    assert.equal(Number(histMap.get(cpNorm.id)?.baseline3d?.monthly_reach), 120000);
    assert.equal(Number(histMap.get(cpNorm.id)?.baseline3d?.profile_views), 240000);

    const builtNorm = buildCreatorProfileMetricRecord(
      { id: cpNorm.id, username: 'pr43_s4_norm', monthly_reach: 145000, profile_views: 290000, total_pins: 95, total_boards: 6, follower_count: 4500 },
      { ok: true, account_type: 'business', monthly_reach: 175000, profile_views: 360000, total_pins: 100, total_boards: 7, follower_count: 5000 },
      histMap.get(cpNorm.id)
    );
    const builtCeil = buildCreatorProfileMetricRecord(
      { id: cpCeil.id, username: 'pr43_s4_ceil', monthly_reach: 9000000, profile_views: 9500000, total_pins: 420, total_boards: 20, follower_count: 88000 },
      { ok: true, account_type: 'business', monthly_reach: PINTEREST_CEILING_VALUE, profile_views: PINTEREST_CEILING_VALUE, total_pins: 430, total_boards: 21, follower_count: 90000 },
      histMap.get(cpCeil.id)
    );
    const recNorm = builtNorm.record;
    const recCeil = builtCeil.record;
    assert.deepEqual([builtNorm.ceilingSuppressed, builtCeil.ceilingSuppressed], [false, true]);
    assert.deepEqual([recNorm.delta_reach_3d, recNorm.delta_views_3d], [55000, 120000]);
    assert.deepEqual([recCeil.delta_reach_3d, recCeil.delta_views_3d], [0, 0], '10,000,001 ceiling must suppress 3d deltas in record builder');

    await upsertCreatorProfileMetricsBatch(tx, [recNorm, recCeil], { forceRefresh: true });
    const rows = await tx`
      SELECT username, monthly_reach, delta_reach_24h, delta_reach_3d, reach_delta_7d, profile_views, delta_views_24h, delta_views_3d, views_delta_7d
      FROM public.competitor_profiles
      WHERE username IN ('pr43_s4_norm', 'pr43_s4_ceil')
      ORDER BY username ASC;
    `;
    const byU = Object.fromEntries(rows.map((r) => [r.username, r]));
    assert.deepEqual(
      [Number(byU.pr43_s4_norm.delta_reach_24h), Number(byU.pr43_s4_norm.delta_reach_3d), Number(byU.pr43_s4_norm.reach_delta_7d), Number(byU.pr43_s4_norm.delta_views_3d)],
      [30000, 55000, 75000, 120000],
      'Stage 4 upsert must persist authentic delta_reach_3d and delta_views_3d'
    );
    assert.deepEqual(
      [Number(byU.pr43_s4_ceil.monthly_reach), Number(byU.pr43_s4_ceil.delta_reach_24h), Number(byU.pr43_s4_ceil.delta_reach_3d), Number(byU.pr43_s4_ceil.delta_views_3d)],
      [PINTEREST_CEILING_VALUE, 0, 0, 0],
      'Stage 4 upsert SQL must enforce 0 delta_reach_3d/delta_views_3d at 10,000,001 ceiling'
    );

    // Also verify snapshot JSONB metadata persists delta_reach_3d & delta_views_3d via jsonbParam
    const [snap] = await tx`
      SELECT metadata FROM public.competitor_history_snapshots
      WHERE competitor_id = ${cpNorm.id} AND recorded_date = (NOW() AT TIME ZONE 'UTC')::date;
    `;
    assert.ok(snap && snap.metadata && typeof snap.metadata === 'object');
    assert.equal(Number(snap.metadata.delta_reach_3d), 55000);
    assert.equal(Number(snap.metadata.delta_views_3d), 120000);
    // Keep jsonbParam exercised inside tx for strict OID 3802 coverage
    const [jbCheck] = await tx`SELECT pg_typeof(${jsonbParam(tx, { ok: true })})::text AS t;`;
    assert.equal(jbCheck.t, 'jsonb');
  });
}

export async function runPr43Mig008FolderAndCreatorsPg16Tests(sql) {
  await proveMigration008(sql);
  await proveGetFolderReadOnlyPkExplainAndSwr(sql);
  await proveCreatorsPaginationCsvCacheAndSurfaceFix(sql);
  await proveStage4Delta3dPersistenceAndCeilingGuard(sql);
}

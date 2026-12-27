/**
 * tests/pg16/helpers/pr04-hydration-velocity-scale-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration Proof Suite for PR-04 (`<= 485 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  1. `V-01` + `V-15`: Multi-WS Crossover isolation (`shared_24h_vel` sibling CTE, 0 WS1 leak on
 *     Day-1/1-snap/post-anchor WS2 pins, `CTE base_pins` 0-PDM EXPLAIN lock, all-unhydrated NULL summary).
 *  2. `V-22`: Rolling 7d/3d parity & 5-day legacy `ump.gains_7d` leak sweep, mid-window hydration
 *     jump suppression, exact `6d` vs `7d` span, staleness/gap bounds (`3d` 4d vs 10d; `7d` 5d), and
 *     non-NULL `has_*_ceiling_24h` booleans on single-snapshot pins.
 *  3. `V-20`: `listCreatorTrackedPins(..., { sort: 'gains_7d_desc' })` `CTE paged_tracked` pre-`ws_span`
 *     EXPLAIN lock + `<7d` legacy zero-leak & `saves_only`/`repins_only` split nullability.
 *  4. `V-21` + `P2 #8`: `queryDomainSerpPins` `serp_pin_ids` dedup pre-`ws_span`, `queryDomainMasterPins`
 *     `limited_pins` `LIMIT 5000` pre-`ws_span` EXPLAIN locks, and all-unhydrated `NULL` dossier totals.
 *  5-6. Delegates `V-03` `DORMANT`, `V-17` `minSaves=0`, and `V-05..V-08`/`P2 #9` hydration/upsert/C8
 *       stamping proofs to `pr04-hydration-upsert-filters-pg16-tests.mjs`.
 */

import assert from 'node:assert/strict';

import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import { queryAggregatedFolderPins, queryAnchoredPinWindowMetrics } from '../../../src/modules/keywords/folders-crossover-sql.mjs';
import { buildFolderCrossoverMatrix } from '../../../src/modules/keywords/folders-crossover-builders.mjs';
import { listCreatorTrackedPins } from '../../../src/modules/creators/tracked-pins-repo-sql.mjs';
import { queryDomainSerpPins, queryDomainMasterPins } from '../../../src/modules/domains/dossier-blueprint-queries.mjs';
import { getDomainDeepDossier } from '../../../src/modules/domains/dossier-blueprint-service.mjs';
import { createExplainRecorder } from './pg16-bench-utils.mjs';
import {
  withRolledBackTx,
  createIsolatedWs,
  explainCaptured,
  findPlanNodes,
  subtreeHasRelation,
  runPr04HydrationUpsertFiltersPg16Tests
} from './pr04-hydration-upsert-filters-pg16-tests.mjs';

const BASE_CX_OPTS = { scope: 'all', page: 1, pageSize: 25, q: '', tags: [], tagMode: 'anchors', domain: '', creator: '' };

async function proveV01V15MultiWsCrossoverIsolationAndNullability(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suf = `${Date.now().toString(36)}v01`;
    const ws1 = await createIsolatedWs(tx, `pr04-v01-ws1-${suf}`);
    const ws2 = await createIsolatedWs(tx, `pr04-v01-ws2-${suf}`);
    invalidateWorkspaceCaches(ws1);
    invalidateWorkspaceCaches(ws2);
    try {
      const [f1] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${ws1}, 'PR04 WS1 Camp', 'default') RETURNING id;`;
      const [f2] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${ws2}, 'PR04 WS2 Camp', 'default') RETURNING id;`;
      const [fNull] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${ws2}, 'PR04 WS2 Unhyd', 'default') RETURNING id;`;
      const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr04 v01 kw ${suf}`}, ${`pr04-v01-kw-${suf}`}) RETURNING id;`;
      const [kwNull] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr04 v15 kw ${suf}`}, ${`pr04-v15-kw-${suf}`}) RETURNING id;`;
      await tx`
        INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active, added_at) VALUES
          (${f1.id}, ${ws1}, ${kw.id}, TRUE, NOW() - INTERVAL '10 days'),
          (${f2.id}, ${ws2}, ${kw.id}, TRUE, NOW() - INTERVAL '2 days'),
          (${fNull.id}, ${ws2}, ${kwNull.id}, TRUE, NOW() - INTERVAL '2 days');
      `;

      const [pDay1, p1Snap, pPost, pUnhyd1, pUnhyd2] = [
        '999804010000000001', '999804010000000002', '999804010000000003',
        '999804010000000004', '999804010000000005'
      ];
      await tx`
        INSERT INTO public.universal_master_pins (
          pin_id, title, clean_domain, creator_username, save_count, repin_count, comment_count,
          daily_save_velocity, delta_saves_24h, daily_repin_velocity, delta_repins_24h,
          is_hydrated, first_discovered_at, last_scraped_at, created_at_pinterest, pin_status
        ) VALUES
          (${pDay1}, 'WS2 Day1 Shared', 'shared-pr04.com', 'maker_v01', 1000, 200, 5, 150, 150, 40, 40, TRUE, NOW() - INTERVAL '10 days', NOW(), NOW() - INTERVAL '30 days', 'live'),
          (${p1Snap}, 'WS2 1Snap Shared', 'shared-pr04.com', 'maker_v01', 600, 80, 2, 150, 150, 35, 35, TRUE, NOW() - INTERVAL '10 days', NOW(), NOW() - INTERVAL '30 days', 'live'),
          (${pPost}, 'WS2 PostAnchor Shared', 'shared-pr04.com', 'maker_v01', 510, 54, 1, 150, 150, 30, 30, TRUE, NOW() - INTERVAL '10 days', NOW(), NOW() - INTERVAL '30 days', 'live'),
          (${pUnhyd1}, 'Unhydrated One', 'unhyd-pr04.com', 'maker_unhyd', NULL, NULL, NULL, NULL, NULL, NULL, NULL, FALSE, NOW() - INTERVAL '2 days', NULL, NULL, 'live'),
          (${pUnhyd2}, 'Unhydrated Two', 'unhyd-pr04.com', 'maker_unhyd', NULL, NULL, NULL, NULL, NULL, NULL, NULL, FALSE, NOW() - INTERVAL '2 days', NULL, NULL, 'live');
      `;
      await tx`
        INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at, crawled_at) VALUES
          (${ws1}, ${kw.id}, ${pDay1}, 1, FALSE, NOW() - INTERVAL '10 days', NOW()),
          (${ws1}, ${kw.id}, ${p1Snap}, 2, FALSE, NOW() - INTERVAL '10 days', NOW()),
          (${ws1}, ${kw.id}, ${pPost}, 3, FALSE, NOW() - INTERVAL '10 days', NOW()),
          (${ws2}, ${kw.id}, ${pDay1}, 1, FALSE, NOW(), NOW()),
          (${ws2}, ${kw.id}, ${p1Snap}, 2, FALSE, NOW() - INTERVAL '2 days', NOW()),
          (${ws2}, ${kw.id}, ${pPost}, 3, FALSE, NOW() - INTERVAL '2 days', NOW()),
          (${ws2}, ${kwNull.id}, ${pUnhyd1}, 1, FALSE, NOW() - INTERVAL '2 days', NOW()),
          (${ws2}, ${kwNull.id}, ${pUnhyd2}, 2, FALSE, NOW() - INTERVAL '2 days', NOW());
      `;
      await tx`
        INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count, repin_count, is_hydrated) VALUES
          (${pDay1}, (NOW() AT TIME ZONE 'UTC')::date - 5, 400, 40, TRUE),
          (${pDay1}, (NOW() AT TIME ZONE 'UTC')::date - 1, 850, 160, TRUE),
          (${pDay1}, (NOW() AT TIME ZONE 'UTC')::date, 1000, 200, TRUE),
          (${p1Snap}, (NOW() AT TIME ZONE 'UTC')::date - 9, 100, 10, TRUE),
          (${p1Snap}, (NOW() AT TIME ZONE 'UTC')::date - 8, 250, 45, TRUE),
          (${p1Snap}, (NOW() AT TIME ZONE 'UTC')::date - 1, 600, 80, TRUE),
          (${pPost}, (NOW() AT TIME ZONE 'UTC')::date - 9, 100, 10, TRUE),
          (${pPost}, (NOW() AT TIME ZONE 'UTC')::date - 1, 500, 50, TRUE),
          (${pPost}, (NOW() AT TIME ZONE 'UTC')::date, 510, 54, TRUE);
      `;

      // WS2 24h: zero WS1 ump.daily_save_velocity=150 leak; pPost ranks #1 with 10 saves / 4 repins
      const rows24 = await queryAggregatedFolderPins(tx, f2.id, ws2, {
        queryOpts: { ...BASE_CX_OPTS, window: '24h', sort: 'velocity_desc' }
      });
      assert.equal(rows24[0].pin_id, pPost, 'V-01: WS2 post-anchor pin (vel=10) must rank #1 ahead of NULL-vel shared pins');
      const s24 = rows24[0]._sql_summary;
      assert.deepEqual(
        [Number(s24.saves_24h_total), Number(s24.repins_24h_total), Number(s24.saves_24h_cov), Number(s24.avg_daily_velocity)],
        [10, 4, 1, 10],
        'V-01: WS2 campaign_summary must compute strictly post-anchor 24h velocity with 0 WS1 leak'
      );

      // WS2 3d: only 1d post-anchor span -> saves_3d_total / repins_3d_total must be NULL
      const rows3d = await queryAggregatedFolderPins(tx, f2.id, ws2, {
        queryOpts: { ...BASE_CX_OPTS, window: '3d', sort: 'velocity_desc' }
      });
      assert.deepEqual([rows3d[0]._sql_summary.saves_3d_total, rows3d[0]._sql_summary.repins_3d_total], [null, null]);

      // EXPLAIN (FORMAT JSON): CTE base_pins executes 0 pins_daily_metrics scans on window=24h and window=all
      for (const win of ['24h', 'all']) {
        const cap = [];
        await queryAggregatedFolderPins(createExplainRecorder(tx, cap), f2.id, ws2, {
          queryOpts: { ...BASE_CX_OPTS, window: win, sort: 'velocity_desc' }
        });
        const plan = await explainCaptured(tx, cap[0]);
        const basePins = findPlanNodes(plan, (n) => n['Subplan Name'] === 'CTE base_pins');
        assert.equal(basePins.length, 1, `V-01 EXPLAIN (${win}): expected CTE base_pins`);
        assert.equal(subtreeHasRelation(basePins[0], 'pins_daily_metrics'), false, `V-01 EXPLAIN (${win}): CTE base_pins must have 0 pins_daily_metrics scans`);
        assert.equal(findPlanNodes(plan, (n) => n['Subplan Name'] === 'CTE shared_24h_vel').length, 1, `V-01 EXPLAIN (${win}): expected sibling CTE shared_24h_vel`);
      }

      // V-15: all-unhydrated campaign preserves NULL total_saves_all / total_repins_all & per-pin save_count
      const nullRows = await queryAggregatedFolderPins(tx, fNull.id, ws2, {
        queryOpts: { ...BASE_CX_OPTS, window: 'all', sort: 'saves_desc' }
      });
      const sNull = nullRows[0]._sql_summary;
      assert.deepEqual([sNull.total_saves_all, sNull.total_repins_all, Number(sNull.saves_all_cov), Number(sNull.repins_all_cov)], [null, null, 0, 0]);
      const matrix = await buildFolderCrossoverMatrix({
        sql: tx, folder: { id: fNull.id, workspace_id: ws2, name: 'PR04 WS2 Unhyd' },
        folderKeywords: [{ id: kwNull.id, keyword: `pr04 v15 kw ${suf}` }], totalKeywords: 1,
        workspaceId: ws2, pinRows: nullRows, sqlFilteredTotal: 2, sqlSummary: sNull
      });
      assert.deepEqual(matrix.summary.multi_window_gains.all, { saves: null, repins: null, saves_coverage: 0, repins_coverage: 0 });
      assert.deepEqual(matrix.all_pins.map((p) => [p.save_count, p.repin_count, p.comment_count]), [[null, null, null], [null, null, null]]);
    } finally {
      invalidateWorkspaceCaches(ws1);
      invalidateWorkspaceCaches(ws2);
    }
  });
}

async function proveV22Rolling7d3dParityAndLegacyLeak(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suf = `${Date.now().toString(36)}v22`;
    const ws = await createIsolatedWs(tx, `pr04-v22-${suf}`);
    const [folder] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${ws}, 'PR04 V22 Camp', 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr04 v22 kw ${suf}`}, ${`pr04-v22-kw-${suf}`}) RETURNING id;`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active, added_at) VALUES (${folder.id}, ${ws}, ${kw.id}, TRUE, NOW() - INTERVAL '20 days');`;

    const [pLeg5d, pMidHyd, pSpan6d, pSpan7d, pStale5d, p3d4d, p3d10d, p3d1Snap] = [
      '999804020000000001', '999804020000000002', '999804020000000003', '999804020000000004',
      '999804020000000005', '999804020000000006', '999804020000000007', '999804020000000008'
    ];
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, save_count, repin_count, gains_7d, is_hydrated,
        first_discovered_at, last_scraped_at, created_at_pinterest, pin_status
      ) VALUES
        (${pLeg5d}, 'Legacy 5d Leak', 600, 60, 999, TRUE, NOW() - INTERVAL '20 days', NOW(), NOW() - INTERVAL '40 days', 'live'),
        (${pMidHyd}, 'Mid-Window Hyd Jump', 5000, 100, 4900, TRUE, NOW() - INTERVAL '20 days', NOW(), NOW() - INTERVAL '40 days', 'live'),
        (${pSpan6d}, 'Exact 6d Span', 250, 25, 150, TRUE, NOW() - INTERVAL '20 days', NOW(), NOW() - INTERVAL '40 days', 'live'),
        (${pSpan7d}, 'Exact 7d Span', 250, 25, 150, TRUE, NOW() - INTERVAL '20 days', NOW(), NOW() - INTERVAL '40 days', 'live'),
        (${pStale5d}, '7d Stale 5d Old', 300, 30, 200, TRUE, NOW() - INTERVAL '20 days', NOW() - INTERVAL '5 days', NOW() - INTERVAL '40 days', 'live'),
        (${p3d4d}, '3d 4d-Stale OK', 900, 40, NULL, TRUE, NOW() - INTERVAL '20 days', NOW() - INTERVAL '4 days', NOW() - INTERVAL '40 days', 'live'),
        (${p3d10d}, '3d 10d-Stale Blocked', 900, 40, NULL, TRUE, NOW() - INTERVAL '20 days', NOW() - INTERVAL '10 days', NOW() - INTERVAL '40 days', 'live'),
        (${p3d1Snap}, '3d Single Snap', 200, 20, NULL, TRUE, NOW() - INTERVAL '20 days', NOW() - INTERVAL '1 day', NOW() - INTERVAL '40 days', 'live');
    `;
    await tx`
      INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active, added_at) VALUES
        (${folder.id}, ${ws}, ${pLeg5d}, 'newborn', TRUE, NOW() - INTERVAL '20 days'),
        (${folder.id}, ${ws}, ${pMidHyd}, 'newborn', TRUE, NOW() - INTERVAL '20 days'),
        (${folder.id}, ${ws}, ${pSpan6d}, 'newborn', TRUE, NOW() - INTERVAL '20 days'),
        (${folder.id}, ${ws}, ${pSpan7d}, 'newborn', TRUE, NOW() - INTERVAL '20 days'),
        (${folder.id}, ${ws}, ${pStale5d}, 'newborn', TRUE, NOW() - INTERVAL '20 days');
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at) VALUES
        (${ws}, ${kw.id}, ${p3d4d}, 1, FALSE, NOW() - INTERVAL '20 days'),
        (${ws}, ${kw.id}, ${p3d10d}, 2, FALSE, NOW() - INTERVAL '20 days'),
        (${ws}, ${kw.id}, ${p3d1Snap}, 3, FALSE, NOW() - INTERVAL '20 days');
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count, repin_count, is_hydrated) VALUES
        (${pLeg5d}, (NOW() AT TIME ZONE 'UTC')::date - 5, 100, 10, TRUE),
        (${pLeg5d}, (NOW() AT TIME ZONE 'UTC')::date, 600, 60, TRUE),
        (${pMidHyd}, (NOW() AT TIME ZONE 'UTC')::date - 7, 100, 10, TRUE),
        (${pMidHyd}, (NOW() AT TIME ZONE 'UTC')::date - 3, 0, 0, FALSE),
        (${pMidHyd}, (NOW() AT TIME ZONE 'UTC')::date, 5000, 100, TRUE),
        (${pSpan6d}, (NOW() AT TIME ZONE 'UTC')::date - 6, 100, 10, TRUE),
        (${pSpan6d}, (NOW() AT TIME ZONE 'UTC')::date, 250, 25, TRUE),
        (${pSpan7d}, (NOW() AT TIME ZONE 'UTC')::date - 7, 100, 10, TRUE),
        (${pSpan7d}, (NOW() AT TIME ZONE 'UTC')::date, 250, 25, TRUE),
        (${pStale5d}, (NOW() AT TIME ZONE 'UTC')::date - 12, 100, 10, TRUE),
        (${pStale5d}, (NOW() AT TIME ZONE 'UTC')::date - 5, 300, 30, TRUE),
        (${p3d4d}, (NOW() AT TIME ZONE 'UTC')::date - 7, 500, 20, TRUE),
        (${p3d4d}, (NOW() AT TIME ZONE 'UTC')::date - 4, 900, 40, TRUE),
        (${p3d10d}, (NOW() AT TIME ZONE 'UTC')::date - 13, 500, 20, TRUE),
        (${p3d10d}, (NOW() AT TIME ZONE 'UTC')::date - 10, 900, 40, TRUE),
        (${p3d1Snap}, (NOW() AT TIME ZONE 'UTC')::date - 1, 200, 20, TRUE);
    `;

    const [comp] = await tx`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, last_synced_at) VALUES (${`pr04_v22_${suf}`}, 'V22 Creator', 100000, 200000, NOW()) RETURNING id;`;
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, sweep_mode, is_paused) VALUES (${ws}, 'creator', ${`pr04_v22_${suf}`}, 'full_sweep', FALSE);`;
    await tx`
      INSERT INTO public.workspace_creator_tracked_pins (workspace_id, competitor_id, pin_id, enrollment_source, is_active, enrolled_at) VALUES
        (${ws}, ${comp.id}, ${pLeg5d}, 'manual_filter', TRUE, NOW() - INTERVAL '20 days'),
        (${ws}, ${comp.id}, ${pMidHyd}, 'manual_filter', TRUE, NOW() - INTERVAL '20 days'),
        (${ws}, ${comp.id}, ${pSpan6d}, 'manual_filter', TRUE, NOW() - INTERVAL '20 days'),
        (${ws}, ${comp.id}, ${pSpan7d}, 'manual_filter', TRUE, NOW() - INTERVAL '20 days'),
        (${ws}, ${comp.id}, ${pStale5d}, 'manual_filter', TRUE, NOW() - INTERVAL '20 days');
    `;

    const ctp = await listCreatorTrackedPins(tx, { workspaceId: ws, competitorId: comp.id, limit: 20 });
    const byId = new Map(ctp.items.map((r) => [r.pin_id, r]));
    assert.equal(byId.get(pLeg5d).gains_7d, null, 'V-22: <7d span must block stale legacy ump.gains_7d=999');
    assert.equal(byId.get(pMidHyd).gains_7d, 0, 'V-22: mid-window 100/hyd -> 0/unhyd -> 5000/hyd must suppress gains_7d to 0');
    assert.equal(byId.get(pSpan6d).gains_7d, null, 'V-22: exact 6d span must return null');
    assert.equal(byId.get(pSpan7d).gains_7d, 150, 'V-22: exact 7d span must return 150');
    assert.equal(byId.get(pStale5d).gains_7d, null, 'V-22: 5d-stale 7d window (>3d) must return null');

    const winRows = await queryAnchoredPinWindowMetrics(tx, folder.id, ws);
    const wById = new Map(winRows.map((r) => [r.pin_id, r]));
    assert.equal(Number(wById.get(p3d4d).ws_gains_3d), 400, 'V-22: 3d window allows 4d-stale pSparse (<=7d)');
    assert.equal(wById.get(p3d10d).ws_gains_3d, null, 'V-22: 3d window rejects 10d-stale (>7d)');
    assert.strictEqual(wById.get(p3d1Snap).has_save_ceiling_24h, false, 'V-22: single-snap has_save_ceiling_24h must be FALSE, never NULL');
    assert.strictEqual(wById.get(p3d1Snap).has_repin_ceiling_24h, false, 'V-22: single-snap has_repin_ceiling_24h must be FALSE, never NULL');
  });
}

async function proveV20TrackedPinsScalePlanLock(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suf = `${Date.now().toString(36)}v20`;
    const ws = await createIsolatedWs(tx, `pr04-v20-${suf}`);
    const [comp] = await tx`INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, profile_views, last_synced_at) VALUES (${`pr04_v20_${suf}`}, 'V20 Creator', 100000, 200000, NOW()) RETURNING id;`;
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, sweep_mode, is_paused) VALUES (${ws}, 'creator', ${`pr04_v20_${suf}`}, 'full_sweep', FALSE);`;

    const pTop = '999804030000000001';
    const pLeg = '999804030000000002';
    const pNullRep = '999804030000000003';
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, creator_username, save_count, repin_count, gains_7d,
        daily_save_velocity, delta_saves_24h, daily_repin_velocity, delta_repins_24h,
        is_hydrated, first_discovered_at, last_scraped_at, created_at_pinterest, pin_status
      ) VALUES
        (${pTop}, 'V20 Top 7d', ${`pr04_v20_${suf}`}, 900, 120, 400, 50, 50, 10, 10, TRUE, NOW() - INTERVAL '14 days', NOW(), NOW() - INTERVAL '30 days', 'live'),
        (${pLeg}, 'V20 Legacy 5d', ${`pr04_v20_${suf}`}, 800, 90, 888, 20, 20, 5, 5, TRUE, NOW() - INTERVAL '5 days', NOW(), NOW() - INTERVAL '30 days', 'live'),
        (${pNullRep}, 'V20 Null Repin', ${`pr04_v20_${suf}`}, 700, NULL, 250, 30, 30, NULL, NULL, TRUE, NOW() - INTERVAL '14 days', NOW(), NOW() - INTERVAL '30 days', 'live');
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count, repin_count, is_hydrated) VALUES
        (${pTop}, (NOW() AT TIME ZONE 'UTC')::date - 8, 500, 60, TRUE),
        (${pTop}, (NOW() AT TIME ZONE 'UTC')::date - 1, 850, 110, TRUE),
        (${pTop}, (NOW() AT TIME ZONE 'UTC')::date, 900, 120, TRUE),
        (${pLeg}, (NOW() AT TIME ZONE 'UTC')::date - 5, 400, 40, TRUE),
        (${pLeg}, (NOW() AT TIME ZONE 'UTC')::date, 800, 90, TRUE),
        (${pNullRep}, (NOW() AT TIME ZONE 'UTC')::date - 8, 450, NULL, TRUE),
        (${pNullRep}, (NOW() AT TIME ZONE 'UTC')::date - 1, 670, NULL, TRUE),
        (${pNullRep}, (NOW() AT TIME ZONE 'UTC')::date, 700, NULL, TRUE);
    `;
    await tx`
      INSERT INTO public.workspace_creator_tracked_pins (workspace_id, competitor_id, pin_id, enrollment_source, is_active, enrolled_at) VALUES
        (${ws}, ${comp.id}, ${pTop}, 'manual_filter', TRUE, NOW() - INTERVAL '14 days'),
        (${ws}, ${comp.id}, ${pLeg}, 'manual_filter', TRUE, NOW() - INTERVAL '5 days'),
        (${ws}, ${comp.id}, ${pNullRep}, 'manual_filter', TRUE, NOW() - INTERVAL '14 days');
    `;

    const cap = [];
    const res = await listCreatorTrackedPins(createExplainRecorder(tx, cap), {
      workspaceId: ws, competitorId: comp.id, sort: 'gains_7d_desc', limit: 5, offset: 0
    });
    const byId = new Map(res.items.map((r) => [r.pin_id, r]));
    assert.equal(res.items[0].pin_id, pTop, 'V-20: >=7d top gainer must rank #1');
    assert.deepEqual([byId.get(pTop).gains_7d, byId.get(pLeg).gains_7d], [400, null], 'V-20: <7d pin must block legacy ump.gains_7d=888');
    assert.deepEqual([byId.get(pNullRep).gains_7d, byId.get(pNullRep).delta_repins_24h], [250, null], 'V-20: saves_only/repins_only split preserves null repin delta');

    const mainEntry = cap.find((c) => /WITH tracked_scope AS MATERIALIZED[\s\S]*FROM paged_tracked pt/i.test(c.strings.join(' ')));
    assert.ok(mainEntry, 'V-20: expected tracked_scope -> paged_tracked main query');
    const plan = await explainCaptured(tx, mainEntry);
    const pagedNode = findPlanNodes(plan, (n) => n['Subplan Name'] === 'CTE paged_tracked');
    assert.equal(pagedNode.length, 1, 'V-20 EXPLAIN: must plan CTE paged_tracked');
    assert.ok(findPlanNodes(pagedNode[0], (n) => n['Node Type'] === 'Limit').length >= 1, 'V-20 EXPLAIN: CTE paged_tracked must apply Limit before outer ws_span');
  });
}

async function proveV21P28DomainDossierPlanAndNullability(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suf = `${Date.now().toString(36)}v21`;
    const ws = await createIsolatedWs(tx, `pr04-v21-${suf}`);
    const dom = `pr04-v21-${suf}.com`;
    const [kw1] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr04 v21 a ${suf}`}, ${`pr04-v21-a-${suf}`}) RETURNING id;`;
    const [kw2] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr04 v21 b ${suf}`}, ${`pr04-v21-b-${suf}`}) RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws}, ${kw1.id}, TRUE), (${ws}, ${kw2.id}, TRUE);`;

    const [p1, p2] = ['999804040000000001', '999804040000000002'];
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, clean_domain, domain, destination_url,
        save_count, repin_count, comment_count, share_count, reaction_count,
        is_hydrated, first_discovered_at, pin_status
      ) VALUES
        (${p1}, 'V21 Unhyd 1', ${dom}, ${dom}, ${`https://${dom}/p1`}, NULL, NULL, NULL, NULL, NULL, FALSE, NOW() - INTERVAL '3 days', 'live'),
        (${p2}, 'V21 Unhyd 2', ${dom}, ${dom}, ${`https://${dom}/p2`}, NULL, NULL, NULL, NULL, NULL, FALSE, NOW() - INTERVAL '3 days', 'live');
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at) VALUES
        (${ws}, ${kw1.id}, ${p1}, 1, FALSE, NOW() - INTERVAL '3 days'),
        (${ws}, ${kw2.id}, ${p1}, 2, FALSE, NOW() - INTERVAL '3 days'),
        (${ws}, ${kw1.id}, ${p2}, 3, FALSE, NOW() - INTERVAL '3 days'),
        (${ws}, ${kw2.id}, ${p2}, 4, FALSE, NOW() - INTERVAL '3 days');
    `;

    const guard = (err) => { throw err; };
    const capSerp = [];
    const serpRows = await queryDomainSerpPins(createExplainRecorder(tx, capSerp), {
      cleanDomain: dom, isOrganicVault: false, fId: null, kId: null, wid: ws, guardQueryTimeout: guard
    });
    assert.equal(serpRows.length, 4);
    const serpPlan = await explainCaptured(tx, capSerp[0]);
    assert.equal(findPlanNodes(serpPlan, (n) => n['Subplan Name'] === 'CTE serp_pin_ids').length, 1, 'V-21 EXPLAIN: queryDomainSerpPins must materialize deduplicated CTE serp_pin_ids');
    assert.equal(findPlanNodes(serpPlan, (n) => n['Subplan Name'] === 'CTE serp_pin_spans').length, 1, 'V-21 EXPLAIN: queryDomainSerpPins must compute ws_span once per distinct pin in CTE serp_pin_spans');

    const capMaster = [];
    const masterRows = await queryDomainMasterPins(createExplainRecorder(tx, capMaster), {
      cleanDomain: dom, isOrganicVault: false, fId: null, kId: null, wid: ws, guardQueryTimeout: guard
    });
    assert.equal(masterRows.length, 2);
    const masterPlan = await explainCaptured(tx, capMaster[0]);
    const limitedNode = findPlanNodes(masterPlan, (n) => n['Subplan Name'] === 'CTE limited_pins');
    assert.equal(limitedNode.length, 1, 'P2 #8 EXPLAIN: queryDomainMasterPins must materialize CTE limited_pins');
    assert.ok(findPlanNodes(limitedNode[0], (n) => n['Node Type'] === 'Limit').length >= 1, 'P2 #8 EXPLAIN: CTE limited_pins must apply LIMIT 5000 pre-ws_span');

    const dossier = await getDomainDeepDossier(tx, dom, { workspaceId: ws, fastPath: true });
    assert.deepEqual(
      [dossier.summary.total_saves, dossier.summary.total_repins, dossier.summary.total_comments, dossier.summary.total_shares, dossier.summary.total_reactions],
      [null, null, null, null, null],
      'V-13/V-21: all-unhydrated domain dossier must emit null aggregate totals (never 0)'
    );
  });
}

export async function runPr04HydrationVelocityScalePg16Tests(sql) {
  await proveV01V15MultiWsCrossoverIsolationAndNullability(sql);
  await proveV22Rolling7d3dParityAndLegacyLeak(sql);
  await proveV20TrackedPinsScalePlanLock(sql);
  await proveV21P28DomainDossierPlanAndNullability(sql);
  await runPr04HydrationUpsertFiltersPg16Tests(sql);
}

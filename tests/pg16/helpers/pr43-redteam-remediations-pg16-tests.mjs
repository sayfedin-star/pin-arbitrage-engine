/**
 * tests/pg16/helpers/pr43-redteam-remediations-pg16-tests.mjs
 *
 * Live PostgreSQL 16 Integration Proof Suite for PR #43 Red-Team Audit Remediations (`<= 490 NL`, 0 `node:fs`):
 *  - P1-1: 3-distinct-handle pin (`creator_username`, `origin_creator_username`, `pinner_username`) visible
 *    in BOTH Campaign Creators AND Global `/api/creators` across `surface=all` and specific surfaces
 *  - P1-2: Live CSV export emits raw negative integers (`-1500`, `-420`) while neutralizing formulas
 *  - P1-3: `reapOrphanedCreatorsAfterUnlink` short-circuits with 0 UMP scan when linked, and reaps unlinked
 *    orphans cleanly with 0 UMP seq scan (warmed EXPLAIN)
 *  - P2-4: `discovery=false` CSV export streams >200 linked rows completely
 *  - P2-5: Single-keyword `keywordIds` scoping excludes sibling keyword's newborn & tracked pins
 *  - P2-6: Backfill CLI preserves `manual_filter` `wctp` creators & explicitly bumps `folder_summary_stats.dirty_version`
 *  - P2-7 & P2-8: `healCreatorCeilings` zeros `delta_reach_3d`/`delta_views_3d` + snapshots; `queryDispatchTelemetryCounts`
 *    matches Stage 2 worker eligibility (excluding `metrics_only + auto_serp` `wctp` rows)
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import { PINTEREST_CEILING_VALUE } from '../../../src/core/pinterest/pin-metrics.mjs';
import { listFolderCreatorsWithDiscovery } from '../../../src/modules/keywords/folders-creators-discovery.mjs';
import { listCompetitors } from '../../../src/modules/creators/competitors-crud.mjs';
import { reapOrphanedCreatorsAfterUnlink } from '../../../src/modules/workspaces/entity-lifecycle.mjs';
import { buildFolderFiveSurfaceCreatorHandlesSql } from '../../../src/modules/workspaces/campaign-creators-surface-sql.mjs';
import { linkEligibleCampaignCreatorsToFoldersSql } from '../../../src/modules/keywords/campaign-creators-autolink-sql.mjs';
import { runCampaignCreatorsBackfillAndCleanup } from '../../../scripts/lib/creator-profile-metrics-backfill.mjs';
import { healCreatorCeilings, queryDispatchTelemetryCounts } from '../../../scripts/lib/creator-fleet-helpers.mjs';
import { makeTestApp, makeWsHeaders } from '../../helpers/mock-harness.mjs';
import {
  createExplainRecorder,
  runWarmedCapturedExplain,
  assertExplainPerfLock
} from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_pr43_redteam_rollback__');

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

async function createWs(tx, slug) {
  const [ws] = await tx`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`PR43 RT ${slug}`}, ${slug}, 'shield', FALSE)
    RETURNING id;
  `;
  await tx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return Number(ws.id);
}

async function proveP1ThreeDistinctHandlesAndCsv(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const wid = await createWs(tx, `rt-p1-12-${Date.now().toString(36)}`);
    const [folder] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid}, 'RT 3H Camp', 'default') RETURNING id;`;
    const fid = Number(folder.id);
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('pr43 rt 3h kw', 'pr43-rt-3h-kw') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${fid}, ${wid}, ${kw.id}, TRUE);`;

    // 3 distinct handles on BOTH active_serp and newborn pins
    const cps = await tx`
      INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, delta_reach_24h, profile_views, delta_views_24h, total_pins, total_boards, profile_status)
      VALUES
        ('pr43_rt_alpha', 'Alpha Neg', 120000, -1500, 240000, -420, 40, 4, 'active'),
        ('pr43_rt_beta', 'Beta Orig', 90000, 300, 180000, 120, 30, 3, 'active'),
        ('pr43_rt_gamma', 'Gamma Pin', 80000, 0, 160000, 0, 20, 2, 'active')
      RETURNING id, username;
    `;
    const idOf = Object.fromEntries(cps.map((r) => [r.username, Number(r.id)]));
    await tx`
      INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active, source)
      VALUES (${fid}, ${wid}, ${idOf.pr43_rt_alpha}, TRUE, 'serp_auto'),
             (${fid}, ${wid}, ${idOf.pr43_rt_beta}, TRUE, 'serp_auto'),
             (${fid}, ${wid}, ${idOf.pr43_rt_gamma}, TRUE, 'serp_auto');
    `;
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, creator_username, origin_creator_username, pinner_username, save_count, is_hydrated, pin_status)
      VALUES
        ('994380000000000001', '3H Active SERP', 'pr43_rt_alpha', 'pr43_rt_beta', 'pr43_rt_gamma', 300, TRUE, 'live'),
        ('994380000000000002', '3H Newborn', 'pr43_rt_alpha', 'pr43_rt_beta', 'pr43_rt_gamma', 200, TRUE, 'live');
    `;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${wid}, ${kw.id}, '994380000000000001', 1, FALSE);`;
    await tx`INSERT INTO public.workspace_newborn_pins (workspace_id, folder_id, pin_id, stage, qualified) VALUES (${wid}, ${fid}, '994380000000000002', 'discovered', TRUE);`;

    // P1-1: Campaign Creators across surface=all, active_serp, and newborn must include all 3 handles with accurate counts
    for (const [surf, expCount] of [['all', 2], ['active_serp', 1], ['newborn', 1]]) {
      const res = await listFolderCreatorsWithDiscovery(tx, fid, { workspaceId: wid, surface: surf, limit: 25, page: 1 });
      assert.deepEqual(
        res.creators.map((c) => c.username).sort(),
        ['pr43_rt_alpha', 'pr43_rt_beta', 'pr43_rt_gamma'],
        `P1-1 Campaign Creators surface=${surf} must include creator_username ('pr43_rt_alpha')`
      );
      const alpha = res.creators.find((c) => c.username === 'pr43_rt_alpha');
      assert.equal(alpha.campaign_pins_count, expCount, `P1-1 alpha campaign_pins_count on surface=${surf}`);
    }

    // P1-1: Global /api/creators (`listCompetitors`) on surface=active_serp & surface=newborn must include all 3 handles
    for (const surf of ['active_serp', 'newborn']) {
      const gRes = await listCompetitors(tx, { workspaceId: wid, surface: surf, limit: 25, offset: 0, includeMeta: true });
      assert.deepEqual(
        gRes.competitors.map((c) => c.username).sort(),
        ['pr43_rt_alpha', 'pr43_rt_beta', 'pr43_rt_gamma'],
        `P1-1 Global Creators surface=${surf} must include creator_username ('pr43_rt_alpha')`
      );
    }

    // P1-2 & P2-4: Seed 212 extra linked creators (215 total) + verify raw negative numbers in CSV & >200 discovery=false export
    const extraCps = await tx`
      INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, delta_reach_24h, profile_views, delta_views_24h, total_pins, total_boards, profile_status)
      SELECT 'pr43_rt_d2_' || lpad(g::text, 3, '0'), 'D2 ' || g::text, 10000 + g, -10 - g, 20000 + g, -5, 10, 2, 'active'
      FROM generate_series(1, 212) g
      RETURNING id;
    `;
    await tx`
      INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active, source)
      SELECT ${fid}::int, ${wid}::int, id, TRUE, 'manual'
      FROM unnest(${extraCps.map((r) => Number(r.id))}::int[]) AS t(id);
    `;
    const app = makeTestApp({ sql: tx });
    try {
      const discFalseCsv = await app.inject({ method: 'GET', url: `/api/folders/${fid}/creators?format=csv&discovery=false`, headers: makeWsHeaders(wid) });
      assert.equal(discFalseCsv.statusCode, 200);
      assert.equal(discFalseCsv.body.trim().split('\n').length, 1 + 215, 'P2-4: discovery=false CSV must export header + all 215 rows');
      assert.ok(discFalseCsv.body.includes('"-1500"') && discFalseCsv.body.includes('"-420"'), 'P1-2: Campaign CSV must emit raw negative integers without apostrophe');
      assert.equal(discFalseCsv.body.includes("'-1500") || discFalseCsv.body.includes("'-420"), false);

      const globalCsv = await app.inject({ method: 'GET', url: '/api/creators?format=csv', headers: makeWsHeaders(wid) });
      assert.equal(globalCsv.statusCode, 200);
      assert.equal(globalCsv.body.trim().split('\n').length, 1 + 215);
      assert.ok(globalCsv.body.includes('"-1500"') && globalCsv.body.includes('"-420"'), 'P1-2: Global CSV must emit raw negative integers without apostrophe');
    } finally {
      await app.close();
      invalidateWorkspaceCaches(wid);
    }
  });
}

async function proveP1OrphanShortCircuitAndP2ScopingBackfillFleet(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const wid = await createWs(tx, `rt-p13-p2-${Date.now().toString(36)}`);
    const [f1] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id, auto_track_serp_creators) VALUES (${wid}, 'RT Camp 1', 'default', TRUE) RETURNING id;`;
    const [f2] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id, auto_track_serp_creators) VALUES (${wid}, 'RT Camp 2', 'default', TRUE) RETURNING id;`;
    const [kw1] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('pr43 rt kw alpha', 'pr43-rt-kw-alpha') RETURNING id;`;
    const [kw2] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('pr43 rt kw beta', 'pr43-rt-kw-beta') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kw1.id}, TRUE), (${wid}, ${kw2.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${f1.id}, ${wid}, ${kw1.id}, TRUE), (${f1.id}, ${wid}, ${kw2.id}, TRUE);`;

    // Seed 2,500 filler pins for realistic PG16 EXPLAIN index enforcement
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, creator_username, pin_status, save_count, is_hydrated)
      SELECT ('9943700000' || lpad(g::text, 8, '0')), 'RT Filler ' || g::text, 'rt_fill_' || (g % 50)::text, 'live', g, TRUE
      FROM generate_series(1, 2500) g;
    `;

    const handles = [
      'pr43_rt_still_linked', 'pr43_rt_true_orphan',
      'pr43_rt_kw1_serp', 'pr43_rt_kw2_nb', 'pr43_rt_kw2_ctp',
      'pr43_rt_bf_manual_wctp', 'pr43_rt_bf_ghost',
      'pr43_rt_ceil_3d', 'pr43_rt_tel_mo_auto', 'pr43_rt_tel_mo_man', 'pr43_rt_tel_fs_auto'
    ];
    const cps = await tx`
      INSERT INTO public.competitor_profiles (username, display_name, profile_status)
      SELECT u, u, 'active' FROM unnest(${handles}::text[]) AS t(u)
      RETURNING id, username;
    `;
    const cid = Object.fromEntries(cps.map((r) => [r.username, Number(r.id)]));

    // P1-3: still_linked stays linked in f2; true_orphan has 0 links anywhere
    await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active, source) VALUES (${f2.id}, ${wid}, ${cid.pr43_rt_still_linked}, TRUE, 'manual');`;
    await tx`ANALYZE public.universal_master_pins, public.competitor_profiles, public.folder_competitor_items, public.workspace_watchlist, public.workspace_creator_tracked_pins;`;
    await tx`SET LOCAL jit = off;`;

    const shortCap = [];
    const shortRes = await reapOrphanedCreatorsAfterUnlink(createExplainRecorder(tx, shortCap), [cid.pr43_rt_still_linked], wid);
    assert.deepEqual(shortRes, []);
    assert.equal(shortCap.some((c) => /active_surface_handles|universal_master_pins/i.test(c.strings.join(' '))), false,
      'P1-3: linked creator must short-circuit with 0 active_surface_handles / universal_master_pins scan');

    const reapCap = [];
    const reapRes = await reapOrphanedCreatorsAfterUnlink(createExplainRecorder(tx, reapCap), [cid.pr43_rt_still_linked, cid.pr43_rt_true_orphan], wid);
    assert.deepEqual(reapRes, [cid.pr43_rt_true_orphan]);
    const surfQ = reapCap.find((c) => /active_surface_handles/i.test(c.strings.join(' ')));
    assert.ok(surfQ, 'Expected active_surface_handles query for unlinked orphan');
    const expReap = await runWarmedCapturedExplain(tx, surfQ);
    const aReap = assertExplainPerfLock(expReap, { label: 'PR43 RT P1-3 orphan reap', forbidSeqScanTables: ['universal_master_pins'] });
    console.log(`[PR43-RT-PG16-EXPLAIN] p1_3_orphan_reap: minMs=${expReap.minMs.toFixed(3)}ms bufs=${aReap.totalSharedBlocks} idx=[${aReap.indexNames.join(',')}] seq=[${aReap.seqScanRelations.join(',')}]`);

    // P2-5: Single-keyword scoping in buildFolderFiveSurfaceCreatorHandlesSql & linkEligibleCampaignCreatorsToFoldersSql
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, creator_username, pin_status, save_count, is_hydrated)
      VALUES
        ('994381000000000001', 'KW1 SERP', 'pr43_rt_kw1_serp', 'live', 100, TRUE),
        ('994381000000000002', 'KW2 Direct NB', 'pr43_rt_kw2_nb', 'live', 100, TRUE),
        ('994381000000000003', 'KW2 Tracked', 'pr43_rt_kw2_ctp', 'live', 100, TRUE);
    `;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${wid}, ${kw1.id}, '994381000000000001', 1, FALSE);`;
    await tx`INSERT INTO public.workspace_newborn_pins (workspace_id, folder_id, pin_id, source_keyword_id, seed_query, stage, qualified) VALUES (${wid}, ${f1.id}, '994381000000000002', ${kw2.id}, 'pr43 rt kw beta', 'discovered', TRUE);`;
    await tx`INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, seed_query, is_active) VALUES (${f1.id}, ${wid}, '994381000000000003', 'search', 'pr43 rt kw beta', TRUE);`;

    const kw1Handles = (await tx`${buildFolderFiveSurfaceCreatorHandlesSql(tx, { workspaceId: wid, folderId: f1.id, keywordId: kw1.id })} ORDER BY username ASC;`).map((r) => r.username);
    assert.deepEqual(kw1Handles, ['pr43_rt_kw1_serp'], 'P2-5: keywordId=kw1 must NOT pull kw2 newborn or tracked pins');
    const kw1Link = await linkEligibleCampaignCreatorsToFoldersSql(tx, { workspaceId: wid, folderId: f1.id, keywordIds: [kw1.id], dryRun: true });
    assert.equal(kw1Link.candidates, 1);
    const allKwHandles = (await tx`${buildFolderFiveSurfaceCreatorHandlesSql(tx, { workspaceId: wid, folderId: f1.id, keywordId: null })} ORDER BY username ASC;`).map((r) => r.username);
    assert.deepEqual(allKwHandles, ['pr43_rt_kw1_serp', 'pr43_rt_kw2_ctp', 'pr43_rt_kw2_nb'], 'Campaign-wide mode keeps all 3 handles');

    // P2-6: Backfill preserves manual_filter wctp creator & bumps folder_summary_stats.dirty_version
    await tx`
      INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, tracking_mode, is_active, source)
      VALUES
        (${f2.id}, ${wid}, ${cid.pr43_rt_bf_manual_wctp}, 'metrics_only', TRUE, 'serp_auto'),
        (${f2.id}, ${wid}, ${cid.pr43_rt_bf_ghost}, 'metrics_only', TRUE, 'serp_auto');
    `;
    await tx`
      INSERT INTO public.workspace_creator_tracked_pins (workspace_id, competitor_id, pin_id, source_folder_id, enrollment_source, is_active)
      VALUES (${wid}, ${cid.pr43_rt_bf_manual_wctp}, '994381000000000001', ${f2.id}, 'manual_filter', TRUE);
    `;
    await tx`
      INSERT INTO public.folder_summary_stats (workspace_id, folder_id, dirty_version, synced_version)
      VALUES (${wid}, ${f2.id}, 1, 1)
      ON CONFLICT (workspace_id, folder_id) DO UPDATE SET dirty_version = 1, synced_version = 1;
    `;
    const bfRes = await runCampaignCreatorsBackfillAndCleanup(tx, { workspaceId: wid, folderId: f2.id, dryRun: false });
    assert.equal(bfRes.cleanup.deleted, 1, 'P2-6: must delete only unreferenced ghost and preserve manual_filter wctp link');
    const f2Remain = (await tx`
      SELECT cp.username FROM public.folder_competitor_items fci JOIN public.competitor_profiles cp ON cp.id = fci.competitor_id
      WHERE fci.folder_id = ${f2.id} AND fci.workspace_id = ${wid} AND fci.is_active = TRUE ORDER BY cp.username ASC;
    `).map((r) => r.username);
    assert.deepEqual(f2Remain, ['pr43_rt_bf_manual_wctp', 'pr43_rt_still_linked']);
    const [fssRow] = await tx`SELECT dirty_version, synced_version FROM public.folder_summary_stats WHERE workspace_id = ${wid} AND folder_id = ${f2.id};`;
    assert.ok(Number(fssRow.dirty_version) > Number(fssRow.synced_version), 'P2-6: --apply must explicitly mark folder_summary_stats dirty');

    // P2-7: healCreatorCeilings zeros delta_reach_3d & delta_views_3d + persists 0s into snapshot metadata
    await tx`
      UPDATE public.competitor_profiles
      SET monthly_reach = ${PINTEREST_CEILING_VALUE}, profile_views = ${PINTEREST_CEILING_VALUE},
          delta_reach_24h = 50000, delta_reach_3d = 123456, reach_delta_7d = 200000,
          delta_views_24h = 60000, delta_views_3d = 654321, views_delta_7d = 300000,
          last_synced_at = NOW()
      WHERE id = ${cid.pr43_rt_ceil_3d};
    `;
    await healCreatorCeilings(tx, { includeSnapshots: true });
    const [healed] = await tx`SELECT delta_reach_3d, delta_views_3d FROM public.competitor_profiles WHERE id = ${cid.pr43_rt_ceil_3d};`;
    assert.deepEqual([Number(healed.delta_reach_3d), Number(healed.delta_views_3d)], [0, 0], 'P2-7: healCreatorCeilings must zero delta_reach_3d & delta_views_3d at 10M+ ceiling');
    const [healSnap] = await tx`SELECT metadata FROM public.competitor_history_snapshots WHERE competitor_id = ${cid.pr43_rt_ceil_3d} AND recorded_date = (NOW() AT TIME ZONE 'UTC')::date;`;
    assert.deepEqual([Number(healSnap?.metadata?.delta_reach_3d), Number(healSnap?.metadata?.delta_views_3d)], [0, 0]);

    // P2-8: queryDispatchTelemetryCounts excludes metrics_only+auto_serp wctp rows (matches Stage 2 eligibility 1:1)
    const widTel = await createWs(tx, `rt-p2-8-${Date.now().toString(36)}`);
    const [fTel] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${widTel}, 'RT Tel', 'default') RETURNING id;`;
    await tx`
      INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, tracking_mode, is_active, source)
      VALUES
        (${fTel.id}, ${widTel}, ${cid.pr43_rt_tel_mo_auto}, 'metrics_only', TRUE, 'serp_auto'),
        (${fTel.id}, ${widTel}, ${cid.pr43_rt_tel_mo_man}, 'metrics_only', TRUE, 'serp_auto'),
        (${fTel.id}, ${widTel}, ${cid.pr43_rt_tel_fs_auto}, 'full_sweep', TRUE, 'manual');
    `;
    await tx`
      INSERT INTO public.workspace_creator_tracked_pins (workspace_id, competitor_id, pin_id, source_folder_id, enrollment_source, is_active)
      VALUES
        (${widTel}, ${cid.pr43_rt_tel_mo_auto}, '994381000000000001', ${fTel.id}, 'auto_serp', TRUE),
        (${widTel}, ${cid.pr43_rt_tel_mo_man}, '994381000000000002', ${fTel.id}, 'manual_filter', TRUE),
        (${widTel}, ${cid.pr43_rt_tel_fs_auto}, '994381000000000003', ${fTel.id}, 'auto_serp', TRUE);
    `;
    const tel = await queryDispatchTelemetryCounts(tx, { workspaceId: widTel });
    assert.equal(tel.activeTrackedPinsCount, 2, 'P2-8: active_tracked_pins telemetry must exclude metrics_only+auto_serp and count manual_filter + full_sweep only');

    // OID 3802 jsonbParam sanity check inside tx
    const [jb] = await tx`SELECT pg_typeof(${jsonbParam(tx, { p1: true })})::text AS t;`;
    assert.equal(jb.t, 'jsonb');
    invalidateWorkspaceCaches(wid);
    invalidateWorkspaceCaches(widTel);
  });
}

export async function runPr43RedteamRemediationsPg16Tests(sql) {
  await proveP1ThreeDistinctHandlesAndCsv(sql);
  await proveP1OrphanShortCircuitAndP2ScopingBackfillFleet(sql);
}

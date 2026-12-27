/**
 * tests/pg16/helpers/pr1-redteam-remediation-pg16-tests.mjs
 *
 * Adversarial Real-PG16 Regression Suite Closing All 10 PR-1 Red-Team Findings (`<= 490 NL`, LF-only, 0 `node:fs`):
 *  - P0-1: Cross-campaign survival on folder unlink (`unlinkCreatorFromFolder` + `deleteCompetitor`) + sole-campaign reap.
 *  - P1-1: Real 2-connection PG16 concurrency proving 0 `SQLSTATE 40P01` deadlocks across `FOR NO KEY UPDATE` writers,
 *          `reapOrphanedCreatorsAfterUnlink` (`FOR UPDATE`), and `username ASC` child FK batch inserts on inverted `(id, username)`.
 *  - P1-2: Real 2-connection PG16 MVCC proof: `upsertWatchlistItem` & `enrollCreatorWorkspaceLink` (`FOR KEY SHARE`)
 *          block `sweepOrphanedCreatorsBatch` (`SKIP LOCKED`) so `competitor_profiles` + snapshots survive 100%.
 *  - P1-3: Single-scan `folder_pins` (`0` `ump_dc` scans) & `gate11c` `< 15ms * cpuScale` EXPLAIN proof.
 *  - P1-4: Post-30d `trends_cache` expiry personal exclusion across discovery, header counter & 5x4 handles SQL.
 *  - P2-1: Migration 010 non-string JSONB coercion safety (`[123, true, null, {"bad":"obj"}, ["nested"], "  @Valid_Handle  "]`).
 *  - P2-2: Global delete `remove_from_watchlist: false` preserves watchlist & writes strictly folder dismissals (`0` NULL row).
 *  - P2-3: Real 2-connection `lockCreatorDismissalTx` autolink-vs-dismissal serialization + `serp_auto` read defense-in-depth.
 *  - P2-4: `LIVE_FOLDER_METADATA_KEYS` allowlist strips `dismissed_creators` + ghost keys while preserving 4 Taxonomy keys.
 *  - P2-5: Workspace-scoped Class A 30d `kspp`/`ksgu` prune with `retention_enabled = FALSE` (partial indexes, sibling & history safe).
 */

import assert from 'node:assert/strict';

import { createSqlClient, jsonbParam } from '../../../src/db/client.mjs';
import { runMigrations } from '../../../scripts/migrate.mjs';
import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import { querySingleFolderWithCounts } from '../../../src/modules/keywords/folders-read-sql.mjs';
import { updateFolder } from '../../../src/modules/keywords/folders-crud.mjs';
import {
  listFolderCreatorsWithDiscovery, unlinkCreatorFromFolder, toggleFolderCreatorTracking
} from '../../../src/modules/keywords/folders-creators.mjs';
import { buildFolderFiveSurfaceCreatorHandlesSql } from '../../../src/modules/workspaces/campaign-creators-surface-sql.mjs';
import { linkSpecificCreatorsToEligibleFoldersSql } from '../../../src/modules/keywords/campaign-creators-autolink-sql.mjs';
import { deleteCompetitor, enrollCreatorWorkspaceLink } from '../../../src/modules/creators/competitors-seeds-and-admin.mjs';
import { markCompetitorRemoved404 } from '../../../src/modules/creators/competitors-seeds-repo.mjs';
import { upsertCompetitorHistorySnapshotsBatchSql } from '../../../src/modules/creators/competitors-snapshot-upsert-sql.mjs';
import { stampCreatorProfileAttemptedBatch } from '../../../src/modules/workspaces/creator-metrics-due-sql.mjs';
import { upsertWatchlistItem } from '../../../src/modules/workspaces/watchlist-service.mjs';
import { lockCreatorDismissalTx } from '../../../src/modules/workspaces/creator-dismissals-sql.mjs';
import { reapOrphanedCreatorsAfterUnlink, sweepOrphanedCreatorsBatch } from '../../../src/modules/workspaces/creator-orphan-reaper.mjs';
import { flushCreatorProfilesChunk } from '../../../scripts/lib/creator-velocity-profile-flush.mjs';
import { markExistingCreatorsPersonalChurn } from '../../../scripts/lib/creator-profile-metrics-links.mjs';
import { healCreatorCeilings } from '../../../scripts/lib/creator-fleet-helpers.mjs';
import {
  deleteInactivePromotedPinsBatch, deleteDisplacedGuestUnresolvedBatch
} from '../../../src/modules/system/retention-pruner-class-a-queries.mjs';
import { runTelemetryRetentionPruner } from '../../../src/modules/system/retention-pruner.mjs';
import {
  measurePg16CpuScale, createExplainRecorder, runWarmedCapturedExplain, assertExplainPerfLock
} from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_pr1_rt_rollback__');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mkDeferred = () => {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
};

async function withRolledBackTx(sql, fn) {
  try {
    await sql.begin(async (tx) => { await fn(tx); throw ROLLBACK_SENTINEL; });
  } catch (err) {
    if (err !== ROLLBACK_SENTINEL) throw err;
  }
}

async function createWs(db, slug, { retentionEnabled = false, retentionDays = 95, capturePromotedAds = false } = {}) {
  const [ws] = await db`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES (${`RT ${slug}`}, ${slug}, 'shield', FALSE) RETURNING id;`;
  await db`INSERT INTO public.workspace_settings (workspace_id, retention_enabled, retention_days, capture_promoted_ads) VALUES (${ws.id}, ${retentionEnabled}, ${retentionDays}, ${capturePromotedAds});`;
  return Number(ws.id);
}

function collectRelationScans(planNode, relationName, out = []) {
  if (!planNode || typeof planNode !== 'object') return out;
  if (planNode['Relation Name'] === relationName) {
    out.push({ node: planNode['Node Type'], alias: planNode.Alias || null, index: planNode['Index Name'] || null });
  }
  if (Array.isArray(planNode.Plans)) for (const child of planNode.Plans) collectRelationScans(child, relationName, out);
  return out;
}

async function proveP01P14P22P24AndP23ReadGuardOnPg16(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const sfx = Date.now().toString(36);
    const wid = await createWs(tx, `rt-core-${sfx}`);
    const [f1] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id, auto_track_serp_creators) VALUES (${wid}, 'RT Camp 1', 'default', TRUE) RETURNING id;`;
    const [f2] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id, auto_track_serp_creators) VALUES (${wid}, 'RT Camp 2', 'default', FALSE) RETURNING id;`;
    const [kw1, kw2, kwSole] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`rt kw1 ${sfx}`}, ${`rt-kw1-${sfx}`}), (${`rt kw2 ${sfx}`}, ${`rt-kw2-${sfx}`}), (${`rt kwsole ${sfx}`}, ${`rt-kwsole-${sfx}`}) RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kw1.id}, TRUE), (${wid}, ${kw2.id}, TRUE), (${wid}, ${kwSole.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${f1.id}, ${wid}, ${kw1.id}, TRUE), (${f2.id}, ${wid}, ${kw2.id}, TRUE), (${f1.id}, ${wid}, ${kwSole.id}, TRUE);`;

    // P0-1: Cross-campaign survival on folder unlink + immediate reap on sole campaign
    const [cpUnl, cpGuard, cpSole] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status, monthly_reach) VALUES ('rt_p01_unlink', 'Unlink', 'active', 120000), ('rt_p01_guard', 'Guard', 'active', 150000), ('rt_p01_sole', 'Sole', 'active', 90000) RETURNING id, username;`;
    await tx`INSERT INTO public.competitor_history_snapshots (competitor_id, monthly_reach, profile_views, recorded_date) VALUES (${cpUnl.id}, 120000, 220000, CURRENT_DATE - 1), (${cpGuard.id}, 150000, 260000, CURRENT_DATE - 1), (${cpSole.id}, 90000, 140000, CURRENT_DATE - 1);`;
    await tx`INSERT INTO public.universal_master_pins (pin_id, title, creator_username, pin_status, save_count, is_hydrated) VALUES ('992010000000000001', 'P01 U', 'rt_p01_unlink', 'live', 90, TRUE), ('992010000000000002', 'P01 G', 'rt_p01_guard', 'live', 95, TRUE), ('992010000000000003', 'P01 S', 'rt_p01_sole', 'live', 70, TRUE);`;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${wid}, ${kw1.id}, '992010000000000001', 1, FALSE), (${wid}, ${kw2.id}, '992010000000000001', 1, FALSE), (${wid}, ${kw1.id}, '992010000000000002', 2, FALSE), (${wid}, ${kw2.id}, '992010000000000002', 2, FALSE), (${wid}, ${kwSole.id}, '992010000000000003', 1, FALSE);`;
    await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active, source) VALUES (${f1.id}, ${wid}, ${cpUnl.id}, TRUE, 'serp_auto'), (${f1.id}, ${wid}, ${cpGuard.id}, TRUE, 'serp_auto'), (${f1.id}, ${wid}, ${cpSole.id}, TRUE, 'serp_auto');`;

    await unlinkCreatorFromFolder(tx, f1.id, cpUnl.id, { workspaceId: wid });
    const guardDel = await deleteCompetitor(tx, cpGuard.id, { workspaceId: wid, folderId: f1.id });
    assert.equal(guardDel.purged, false, 'P0-1: sibling unlinked Camp #2 discovery must prevent reaping');
    const wdcP01 = await tx`SELECT folder_id, username FROM public.workspace_dismissed_creators WHERE workspace_id = ${wid} AND username IN ('rt_p01_unlink', 'rt_p01_guard') ORDER BY username ASC, folder_id NULLS FIRST;`;
    assert.deepEqual(wdcP01.map((r) => [r.folder_id === null ? null : Number(r.folder_id), r.username]), [[Number(f1.id), 'rt_p01_guard'], [Number(f1.id), 'rt_p01_unlink']], 'P0-1: strictly (wid, f1.id) rows, 0 NULL');
    const f2Disc = await listFolderCreatorsWithDiscovery(tx, f2.id, { workspaceId: wid });
    const f2Count = await querySingleFolderWithCounts(tx, { fid: f2.id, wid });
    assert.deepEqual(f2Disc.creators.map((c) => c.username).sort(), ['rt_p01_guard', 'rt_p01_unlink']);
    assert.equal(Number(f2Count.discovered_creator_count), 2);
    const [survP01] = await tx`SELECT (SELECT COUNT(*)::int FROM public.competitor_profiles WHERE id IN (${cpUnl.id}, ${cpGuard.id})) AS cp_cnt, (SELECT COUNT(*)::int FROM public.competitor_history_snapshots WHERE competitor_id IN (${cpUnl.id}, ${cpGuard.id})) AS snap_cnt;`;
    assert.deepEqual([survP01.cp_cnt, survP01.snap_cnt], [2, 2], 'P0-1: profiles & snapshots survive Camp #1 unlink');

    const soleDel = await deleteCompetitor(tx, cpSole.id, { workspaceId: wid, folderId: f1.id });
    assert.equal(soleDel.purged, true, 'P0-1: sole-campaign unlink with 0 other non-dismissed surfaces reaps immediately');
    const [soleAfter] = await tx`SELECT (SELECT COUNT(*)::int FROM public.competitor_profiles WHERE id = ${cpSole.id}) AS cp_cnt, (SELECT COUNT(*)::int FROM public.competitor_history_snapshots WHERE competitor_id = ${cpSole.id}) AS snap_cnt, (SELECT COUNT(*)::int FROM public.workspace_dismissed_creators WHERE workspace_id = ${wid} AND username = 'rt_p01_sole' AND folder_id IS NULL) AS null_wdc;`;
    assert.deepEqual([soleAfter.cp_cnt, soleAfter.snap_cnt, soleAfter.null_wdc], [0, 0, 0]);

    // P1-4: Post-30d trends_cache expiry personal exclusion (0 trends_cache rows, unowned personal profiles)
    const [fPers] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid}, 'RT P1-4 Pers', 'default') RETURNING id;`;
    const [kwPers] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`rt pers ${sfx}`}, ${`rt-pers-${sfx}`}) RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kwPers.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${fPers.id}, ${wid}, ${kwPers.id}, TRUE);`;
    await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES ('rt_p14_biz', 'P14 Biz', 'active'), ('rt_p14_pers_dom', 'P14 Pers Dom', 'personal'), ('rt_p14_pers_cr', 'P14 Pers Cr', 'personal');`;
    await tx`DELETE FROM public.trends_cache WHERE filter_key IN ('rt_p14_pers_dom', 'rt_p14_pers_cr');`;
    await tx`INSERT INTO public.universal_master_pins (pin_id, title, creator_username, pin_status, save_count, is_hydrated, metadata) VALUES ('992020000000000001', 'P14 Dom', 'rt_p14_biz', 'live', 80, TRUE, ${jsonbParam(tx, { domain_official_user: { username: 'rt_p14_pers_dom' } })}), ('992020000000000002', 'P14 Cr', 'rt_p14_pers_cr', 'live', 80, TRUE, '{}'::jsonb);`;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${wid}, ${kwPers.id}, '992020000000000001', 1, FALSE), (${wid}, ${kwPers.id}, '992020000000000002', 2, FALSE);`;
    const p14Room = await listFolderCreatorsWithDiscovery(tx, fPers.id, { workspaceId: wid });
    const p14Hdr = await querySingleFolderWithCounts(tx, { fid: fPers.id, wid });
    const p14Handles = await tx`${buildFolderFiveSurfaceCreatorHandlesSql(tx, { workspaceId: wid, folderId: fPers.id })}`;
    assert.deepEqual(p14Room.creators.map((c) => c.username), ['rt_p14_biz']);
    assert.equal(Number(p14Hdr.discovered_creator_count), 1);
    assert.deepEqual(p14Handles.map((r) => r.username), ['rt_p14_biz']);

    // P2-2: Global delete remove_from_watchlist: false -> folder dismissals only, 0 NULL row, watchlist kept
    const [cpWl] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES ('rt_p22_wl', 'P22 WL', 'active') RETURNING id;`;
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${wid}, 'creator', 'rt_p22_wl');`;
    await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active, source) VALUES (${f1.id}, ${wid}, ${cpWl.id}, TRUE, 'manual'), (${f2.id}, ${wid}, ${cpWl.id}, TRUE, 'serp_auto');`;
    const p22Res = await deleteCompetitor(tx, cpWl.id, { workspaceId: wid, removeFromWatchlist: false });
    assert.deepEqual([p22Res.purged, p22Res.removed_from_watchlist], [false, false]);
    const p22Wdc = await tx`SELECT folder_id FROM public.workspace_dismissed_creators WHERE workspace_id = ${wid} AND username = 'rt_p22_wl' ORDER BY folder_id NULLS FIRST;`;
    const [p22WlRow] = await tx`SELECT COUNT(*)::int AS c FROM public.workspace_watchlist WHERE workspace_id = ${wid} AND entity_type = 'creator' AND entity_key = 'rt_p22_wl';`;
    assert.deepEqual(p22Wdc.map((r) => (r.folder_id === null ? null : Number(r.folder_id))), [Number(f1.id), Number(f2.id)].sort((a, b) => a - b));
    assert.equal(p22WlRow.c, 1);

    // P2-3 (read-side defense-in-depth): dismissed serp_auto suppressed, manual link preserved
    const [fGuard] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid}, 'RT P2-3 Read', 'default') RETURNING id;`;
    const [cpAutoDism, cpManDism] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES ('rt_p23_auto_dism', 'Auto Dism', 'active'), ('rt_p23_man_keep', 'Man Keep', 'active') RETURNING id;`;
    await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active, source) VALUES (${fGuard.id}, ${wid}, ${cpAutoDism.id}, TRUE, 'serp_auto'), (${fGuard.id}, ${wid}, ${cpManDism.id}, TRUE, 'manual');`;
    await tx`INSERT INTO public.workspace_dismissed_creators (workspace_id, folder_id, username) VALUES (${wid}, ${fGuard.id}, 'rt_p23_auto_dism'), (${wid}, ${fGuard.id}, 'rt_p23_man_keep');`;
    assert.deepEqual((await listFolderCreatorsWithDiscovery(tx, fGuard.id, { workspaceId: wid })).creators.map((c) => c.username), ['rt_p23_man_keep']);
    assert.equal(Number((await querySingleFolderWithCounts(tx, { fid: fGuard.id, wid })).discovered_creator_count), 1);

    // P2-4: LIVE_FOLDER_METADATA_KEYS allowlist strips dismissed_creators + ghost keys
    await updateFolder(tx, fGuard.id, {
      workspaceId: wid,
      metadata: {
        dismissed_creators: ['legacy_bad'], status: 'paused', pause_crawlers: true, auto_discover_creators: false,
        taxonomy_refresh_days: 14, taxonomy_scope_include_related: false,
        taxonomy_last_synced_at: '2026-12-20T00:00:00.000Z', taxonomy_sync_summary: { total: 5 }
      }
    });
    const [kfP24] = await tx`SELECT metadata FROM public.keyword_folders WHERE id = ${fGuard.id};`;
    assert.deepEqual(Object.keys(kfP24.metadata).sort(), ['taxonomy_last_synced_at', 'taxonomy_refresh_days', 'taxonomy_scope_include_related', 'taxonomy_sync_summary']);
  });
}

async function proveP13SingleScanAndP25ScopedRetentionOnPg16(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const sfx = Date.now().toString(36);
    const wsA = await createWs(tx, `rt-p13a-${sfx}`, { retentionEnabled: false, capturePromotedAds: true });
    const wsB = await createWs(tx, `rt-p13b-${sfx}`, { retentionEnabled: false, capturePromotedAds: true });
    const [folder] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wsA}, 'RT P1-3 500', 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`rt p13 kw ${sfx}`}, ${`rt-p13-kw-${sfx}`}) RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wsA}, ${kw.id}, TRUE), (${wsB}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${wsA}, ${kw.id}, TRUE);`;

    // P1-3: 500 SERP pins -> prove <= 1 UMP scan (0 ump_dc) + < 15ms * cpuScale
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, creator_username, save_count, is_hydrated, metadata)
      SELECT '992130000000' || LPAD(g::text, 6, '0'), 'P13 ' || g, 'p13d' || (g % 10) || '.example', 'p13_cr_' || (g % 12), 100 + g, TRUE,
        CASE WHEN g % 5 = 0 THEN jsonb_build_object('domain_official_user', jsonb_build_object('username', 'p13_dom_' || (g % 8))) ELSE '{}'::jsonb END
      FROM generate_series(1, 500) g;
    `;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) SELECT ${wsA}, ${kw.id}, '992130000000' || LPAD(g::text, 6, '0'), g, FALSE FROM generate_series(1, 500) g;`;
    await tx`ANALYZE public.universal_master_pins, public.keyword_serp_positions, public.keyword_folders, public.keyword_folder_items;`;
    await tx`SET LOCAL jit = off;`;
    const { cpuScale } = await measurePg16CpuScale(tx);

    const cap = [];
    const fRow = await querySingleFolderWithCounts(createExplainRecorder(tx, cap), { fid: folder.id, wid: wsA });
    assert.equal(Number(fRow.discovered_creator_count), 20);
    const exp = await runWarmedCapturedExplain(tx, cap[0], { warmup: 1, samples: 5 });
    const umpScans = collectRelationScans(exp.bestPlan.Plan, 'universal_master_pins');
    assert.equal(umpScans.length, 1, `P1-3: expected <=1 universal_master_pins scan, got ${JSON.stringify(umpScans)}`);
    assert.equal(umpScans.some((s) => s.alias === 'ump_dc'), false, 'P1-3: duplicate ump_dc scan must be eliminated');
    assertExplainPerfLock(exp, { label: 'P1-3.querySingleFolderWithCounts(500)', cpuScale, maxBaseMs: 15.0, maxTempWrittenBlocks: 0 });
    console.log(`[PR1-RT-EXPLAIN] P1-3 querySingleFolderWithCounts(500): minMs=${exp.minMs.toFixed(3)}ms scale=${cpuScale.toFixed(2)} bufs=${exp.analysis.totalSharedBlocks} umpScans=${umpScans.length}(${umpScans[0].alias})`);

    // P2-5: Workspace-scoped Class A 30d kspp/ksgu prune with retention_enabled=FALSE (partial index scans, sibling & history safe)
    const histPin = '992130000000000001';
    const [cpHist] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES (${`rt_p25_hist_${sfx}`}, 'P25 Hist', 'active') RETURNING id;`;
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${wsA}, 'creator', ${`rt_p25_hist_${sfx}`});`;
    await tx`INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count) VALUES (${histPin}, CURRENT_DATE - 140, 10), (${histPin}, CURRENT_DATE - 5, 20);`;
    await tx`INSERT INTO public.keyword_serp_daily_history (workspace_id, keyword_id, recorded_date, entity_key, pin_id, auth_rank) VALUES (${wsA}, ${kw.id}, CURRENT_DATE - 140, ${histPin}, ${histPin}, 1);`;
    await tx`INSERT INTO public.competitor_history_snapshots (competitor_id, monthly_reach, profile_views, recorded_date) VALUES (${cpHist.id}, 1000, 2000, CURRENT_DATE - 140), (${cpHist.id}, 1200, 2400, CURRENT_DATE - 2);`;
    await tx`
      INSERT INTO public.keyword_serp_promoted_pins (workspace_id, keyword_id, ad_identity_key, is_active_latest, last_seen_at, title)
      SELECT ${wsA}::int, ${kw.id}::int, 'p25_old_a', FALSE, NOW() - INTERVAL '45 days', 'old_a'
      UNION ALL SELECT ${wsA}::int, ${kw.id}::int, 'p25_fresh_a', FALSE, NOW() - INTERVAL '10 days', 'fresh_a'
      UNION ALL SELECT ${wsB}::int, ${kw.id}::int, 'p25_old_b', FALSE, NOW() - INTERVAL '45 days', 'old_b'
      UNION ALL SELECT ${wsA}::int, ${kw.id}::int, 'p25_act_a_' || g::text, TRUE, NOW(), repeat('a', 160) FROM generate_series(1, 5) g
      UNION ALL SELECT ${wsB}::int, ${kw.id}::int, 'p25_act_b_' || g::text, TRUE, NOW(), repeat('b', 160) FROM generate_series(1, 300) g;
    `;
    await tx`
      INSERT INTO public.keyword_serp_guest_unresolved (workspace_id, keyword_id, image_signature, guest_rank_position, last_known_guest_rank, is_displaced, displaced_date, last_seen_at)
      SELECT ${wsA}::int, ${kw.id}::int, 'bbbb0000111122223333444455550001', NULL::int, 2, TRUE, NOW() - INTERVAL '45 days', NOW() - INTERVAL '45 days'
      UNION ALL SELECT ${wsA}::int, ${kw.id}::int, 'bbbb0000111122223333444455550002', NULL::int, 3, TRUE, NOW() - INTERVAL '10 days', NOW() - INTERVAL '10 days'
      UNION ALL SELECT ${wsB}::int, ${kw.id}::int, 'bbbb0000111122223333444455550003', NULL::int, 4, TRUE, NOW() - INTERVAL '45 days', NOW() - INTERVAL '45 days'
      UNION ALL SELECT ${wsA}::int, ${kw.id}::int, md5('p25-act-' || g::text), g::int, g::int, FALSE, NULL::timestamptz, NOW() FROM generate_series(1, 250) g;
    `;
    await tx`ANALYZE public.workspace_settings, public.keyword_serp_promoted_pins, public.keyword_serp_guest_unresolved;`;

    const ksppCap = [];
    await deleteInactivePromotedPinsBatch(createExplainRecorder(tx, ksppCap), { workspaceId: wsA, ttlDays: 30, lim: 500, dryRun: true });
    assertExplainPerfLock(await runWarmedCapturedExplain(tx, ksppCap[0]), { label: 'P2-5 scoped kspp', requiredIndex: 'idx_kspp_inactive_retention', forbidSeqScanTables: ['keyword_serp_promoted_pins'] });
    const ksguCap = [];
    await deleteDisplacedGuestUnresolvedBatch(createExplainRecorder(tx, ksguCap), { workspaceId: wsA, ttlDays: 30, lim: 500, dryRun: true });
    assertExplainPerfLock(await runWarmedCapturedExplain(tx, ksguCap[0]), { label: 'P2-5 scoped ksgu', requiredIndex: 'idx_ksgu_displaced_retention', forbidSeqScanTables: ['keyword_serp_guest_unresolved'] });

    const p25Res = await runTelemetryRetentionPruner(tx, { workspaceId: wsA, requireOptIn: true, batchSize: 500, maxBatchesPerTable: 5 });
    assert.deepEqual([p25Res.classes.class_a.keyword_serp_promoted_pins, p25Res.classes.class_a.keyword_serp_guest_unresolved, p25Res.totals.class_b, p25Res.totals.class_c], [1, 1, 0, 0]);
    const [c] = await tx`
      SELECT
        (SELECT COUNT(*)::int FROM public.keyword_serp_promoted_pins WHERE ad_identity_key = 'p25_old_a') AS a1,
        (SELECT COUNT(*)::int FROM public.keyword_serp_promoted_pins WHERE ad_identity_key = 'p25_fresh_a') AS a2,
        (SELECT COUNT(*)::int FROM public.keyword_serp_promoted_pins WHERE ad_identity_key = 'p25_old_b') AS b1,
        (SELECT COUNT(*)::int FROM public.keyword_serp_guest_unresolved WHERE image_signature = 'bbbb0000111122223333444455550001') AS g1,
        (SELECT COUNT(*)::int FROM public.keyword_serp_guest_unresolved WHERE image_signature = 'bbbb0000111122223333444455550002') AS g2,
        (SELECT COUNT(*)::int FROM public.keyword_serp_guest_unresolved WHERE image_signature = 'bbbb0000111122223333444455550003') AS g3,
        (SELECT COUNT(*)::int FROM public.pins_daily_metrics WHERE pin_id = ${histPin}) AS pdm,
        (SELECT COUNT(*)::int FROM public.keyword_serp_daily_history WHERE workspace_id = ${wsA} AND keyword_id = ${kw.id}) AS ksdh,
        (SELECT COUNT(*)::int FROM public.competitor_history_snapshots WHERE competitor_id = ${cpHist.id}) AS chs;
    `;
    assert.deepEqual([c.a1, c.a2, c.b1, c.g1, c.g2, c.g3, c.pdm, c.ksdh, c.chs], [0, 1, 1, 0, 1, 1, 2, 1, 2]);
  });
}

async function proveP21Migration010NonStringSafetyOnPg16(sql) {
  const sfx = Date.now().toString(36);
  const tempWid = await createWs(sql, `rt-p21-${sfx}`);
  try {
    await sql`UPDATE public.workspace_settings SET extraction_targets = ${jsonbParam(sql, { dismissed_creator_handles: [123, true, null, { bad: 'obj' }, ['nested'], '  @Valid_Handle  ', 'preview_skip', '__system_skip'] })} WHERE workspace_id = ${tempWid};`;
    const [f] = await sql`INSERT INTO public.keyword_folders (workspace_id, name, project_id, metadata) VALUES (${tempWid}, 'RT P21 Camp', 'default', ${jsonbParam(sql, { dismissed_creators: [456, false, null, { bad: 1 }, ['arr'], '  @Valid_Folder_Handle  '] })}) RETURNING id;`;
    await runMigrations({ sqlClient: sql, force: true });
    const rows = await sql`SELECT folder_id, username FROM public.workspace_dismissed_creators WHERE workspace_id = ${tempWid} ORDER BY folder_id NULLS FIRST, username ASC;`;
    assert.deepEqual(rows.map((r) => [r.folder_id === null ? null : Number(r.folder_id), r.username]), [[null, 'valid_handle'], [Number(f.id), 'valid_folder_handle']]);
  } finally {
    await sql`DELETE FROM public.workspaces WHERE id = ${tempWid};`.catch(() => {});
    invalidateWorkspaceCaches(tempWid);
  }
}

async function proveTwoConnConcurrencyP11P12P23OnPg16(sql, dbUrl) {
  const sess1 = createSqlClient(dbUrl, { max: 2, applicationName: 'pae-pr1-rt-s1' });
  const sess2 = createSqlClient(dbUrl, { max: 2, applicationName: 'pae-pr1-rt-s2' });
  const sfx = Date.now().toString(36);
  const createdWsIds = [];
  const createdCpIds = [];
  const createdKwIds = [];
  const createdPinIds = [];

  try {
    const wid = await createWs(sql, `rt-2c-${sfx}`);
    createdWsIds.push(wid);
    const [f1] = await sql`INSERT INTO public.keyword_folders (workspace_id, name, project_id, auto_track_serp_creators) VALUES (${wid}, 'RT 2C Camp', 'default', TRUE) RETURNING id;`;
    const [kw] = await sql`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`rt 2c kw ${sfx}`}, ${`rt-2c-kw-${sfx}`}) RETURNING id;`;
    createdKwIds.push(Number(kw.id));
    await sql`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kw.id}, TRUE);`;
    await sql`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${f1.id}, ${wid}, ${kw.id}, TRUE);`;

    // P1-1: Inverted (id, username) cpZeta.id < cpAlpha.id -> 0 SQLSTATE 40P01 deadlocks
    const [cpZeta] = await sql`INSERT INTO public.competitor_profiles (username, display_name, profile_status, monthly_reach, profile_views, last_synced_at) VALUES (${`rt_dl_zeta_${sfx}`}, 'Zeta', 'active', 10000000, 10000000, NOW() - INTERVAL '2 hours') RETURNING id, username;`;
    const [cpAlpha] = await sql`INSERT INTO public.competitor_profiles (username, display_name, profile_status, monthly_reach, profile_views, last_synced_at) VALUES (${`rt_dl_alpha_${sfx}`}, 'Alpha', 'active', 10000000, 10000000, NOW() - INTERVAL '2 hours') RETURNING id, username;`;
    createdCpIds.push(Number(cpZeta.id), Number(cpAlpha.id));
    assert.ok(Number(cpZeta.id) < Number(cpAlpha.id));
    const [pZeta, pAlpha] = [`99221${String(Date.now()).slice(-11)}1`, `99221${String(Date.now()).slice(-11)}2`];
    createdPinIds.push(pZeta, pAlpha);
    await sql`INSERT INTO public.universal_master_pins (pin_id, title, creator_username, pin_status, is_hydrated) VALUES (${pZeta}, 'Z', ${cpZeta.username}, 'live', TRUE), (${pAlpha}, 'A', ${cpAlpha.username}, 'live', TRUE);`;
    await sql`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${wid}, ${kw.id}, ${pZeta}, 1, FALSE), (${wid}, ${kw.id}, ${pAlpha}, 2, FALSE);`;

    // 1A: FOR NO KEY UPDATE held in sess1 never blocks/deadlocks FK batch inserts in sess2
    const [nkHeld, nkRelease] = [mkDeferred(), mkDeferred()];
    const txNoKey = sess1.begin(async (tx1) => {
      await flushCreatorProfilesChunk(tx1, [{ competitor_id: cpZeta.id, monthly_reach: 10000000, profile_views: 10000000 }, { competitor_id: cpAlpha.id, monthly_reach: 10000000, profile_views: 10000000 }]);
      nkHeld.resolve();
      await nkRelease.promise;
    });
    try {
      await nkHeld.promise;
      await upsertCompetitorHistorySnapshotsBatchSql(sess2, [{ competitor_id: cpZeta.id, monthly_reach: 10000001, profile_views: 10000001 }, { competitor_id: cpAlpha.id, monthly_reach: 10000001, profile_views: 10000001 }]);
      assert.equal(await linkSpecificCreatorsToEligibleFoldersSql(sess2, [{ competitor_id: cpZeta.id, username: cpZeta.username }, { competitor_id: cpAlpha.id, username: cpAlpha.username }], { workspaceId: wid }), 2);
    } finally {
      nkRelease.resolve();
      await txNoKey;
    }

    // 1B: Concurrent rounds across remaining FOR NO KEY UPDATE writers + healCreatorCeilings vs snapshot FK upserts
    const pairIds = [Number(cpZeta.id), Number(cpAlpha.id)];
    const snapBatch = (d) => upsertCompetitorHistorySnapshotsBatchSql(sess2, [{ competitor_id: cpZeta.id, monthly_reach: 50000 + d, profile_views: 90000 + d }, { competitor_id: cpAlpha.id, monthly_reach: 60000 + d, profile_views: 95000 + d }]);
    await Promise.all([stampCreatorProfileAttemptedBatch(sess1, pairIds), snapBatch(1)]);
    await Promise.all([healCreatorCeilings(sess1), snapBatch(2)]);
    await Promise.all([markCompetitorRemoved404(sess1, { competitorIds: pairIds, httpStatus: 404 }), snapBatch(3)]);
    await sql`UPDATE public.competitor_profiles SET profile_status = 'active', deleted_at = NULL WHERE id = ANY(${pairIds}::int[]);`;
    await Promise.all([markExistingCreatorsPersonalChurn(sess1, pairIds), snapBatch(4)]);
    await sql`UPDATE public.competitor_profiles SET profile_status = 'active', deleted_at = NULL WHERE id = ANY(${pairIds}::int[]);`;
    await sql`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active, source) VALUES (${f1.id}, ${wid}, ${cpZeta.id}, TRUE, 'manual'), (${f1.id}, ${wid}, ${cpAlpha.id}, TRUE, 'manual') ON CONFLICT (folder_id, competitor_id) DO UPDATE SET is_active = TRUE;`;

    // 1C: Deterministic barrier proof: fresh FK snapshot INSERT acquires FOR KEY SHARE on cpAlpha FIRST (0 40P01 vs FOR UPDATE username ASC)
    await sql`DELETE FROM public.competitor_history_snapshots WHERE competitor_id = ANY(${pairIds}::int[]);`;
    const [alphaLocked, allowZetaLock] = [mkDeferred(), mkDeferred()];
    let snapDoneEarly = false;
    const txBarrier = sess1.begin(async (tx1) => {
      await tx1`SELECT id FROM public.competitor_profiles WHERE id = ${cpAlpha.id} FOR UPDATE;`;
      alphaLocked.resolve();
      await allowZetaLock.promise;
      await tx1`SELECT id FROM public.competitor_profiles WHERE id = ${cpZeta.id} FOR UPDATE;`;
    });
    let snapWait;
    try {
      await alphaLocked.promise;
      snapWait = snapBatch(5).then(() => { snapDoneEarly = true; });
      await sleep(80);
      assert.equal(snapDoneEarly, false, 'P1-1: username-ASC FK insert must wait on cpAlpha first');
    } finally {
      allowZetaLock.resolve();
      await Promise.all([txBarrier, snapWait].filter(Boolean));
    }
    for (let i = 0; i < 6; i += 1) {
      await Promise.all([sess1.begin((tx1) => reapOrphanedCreatorsAfterUnlink(tx1, pairIds, wid)), snapBatch(10 + i)]);
    }

    // P1-2: Watchlist (upsertWatchlistItem & enrollCreatorWorkspaceLink) vs sweepOrphanedCreatorsBatch MVCC
    for (const mode of ['upsertWatchlistItem', 'enrollCreatorWorkspaceLink']) {
      const uname = `rt_wl_mvcc_${mode === 'upsertWatchlistItem' ? 'u' : 'e'}_${sfx}`;
      const [cpWl] = await sql`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES (${uname}, 'WL MVCC', 'active') RETURNING id;`;
      createdCpIds.push(Number(cpWl.id));
      await sql`INSERT INTO public.competitor_history_snapshots (competitor_id, monthly_reach, profile_views, recorded_date) VALUES (${cpWl.id}, 42000, 84000, CURRENT_DATE - 1);`;
      const [wlLocked, wlRelease] = [mkDeferred(), mkDeferred()];
      const wlTx = sess1.begin(async (tx1) => {
        if (mode === 'upsertWatchlistItem') await upsertWatchlistItem(tx1, { workspaceId: wid, entityType: 'creator', entityKey: uname });
        else await enrollCreatorWorkspaceLink(tx1, { workspaceId: wid, username: uname, addToWatchlist: true });
        wlLocked.resolve();
        await wlRelease.promise;
      });
      try {
        await wlLocked.promise;
        const sweepRes = await sweepOrphanedCreatorsBatch(sess2, { limit: 500, dryRun: false });
        assert.equal(sweepRes.orphanIds.includes(Number(cpWl.id)), false, `P1-2 (${mode}): sweep must SKIP FOR KEY SHARE row`);
      } finally {
        wlRelease.resolve();
        await wlTx;
      }
      const [surv] = await sql`SELECT (SELECT COUNT(*)::int FROM public.competitor_profiles WHERE id = ${cpWl.id}) AS cp, (SELECT COUNT(*)::int FROM public.competitor_history_snapshots WHERE competitor_id = ${cpWl.id}) AS sn, (SELECT COUNT(*)::int FROM public.workspace_watchlist WHERE workspace_id = ${wid} AND entity_type = 'creator' AND entity_key = ${uname}) AS wl;`;
      assert.deepEqual([surv.cp, surv.sn, surv.wl], [1, 1, 1], `P1-2 (${mode}): profile, snapshots & watchlist must survive`);
    }

    // P2-3: 2-connection lockCreatorDismissalTx serialization (both directions -> 0 active serp_auto ghost)
    const [cpR1, cpR2] = await sql`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES (${`rt_p23_r1_${sfx}`}, 'R1', 'active'), (${`rt_p23_r2_${sfx}`}, 'R2', 'active') RETURNING id, username;`;
    createdCpIds.push(Number(cpR1.id), Number(cpR2.id));
    const [pR1, pR2] = [`99223${String(Date.now()).slice(-11)}1`, `99223${String(Date.now()).slice(-11)}2`];
    createdPinIds.push(pR1, pR2);
    await sql`INSERT INTO public.universal_master_pins (pin_id, title, creator_username, pin_status, is_hydrated) VALUES (${pR1}, 'R1', ${cpR1.username}, 'live', TRUE), (${pR2}, 'R2', ${cpR2.username}, 'live', TRUE);`;
    await sql`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${wid}, ${kw.id}, ${pR1}, 3, FALSE), (${wid}, ${kw.id}, ${pR2}, 4, FALSE);`;

    const [d1Locked, d1Release] = [mkDeferred(), mkDeferred()];
    let autoEarly = false;
    const d1Tx = sess1.begin(async (tx1) => {
      await toggleFolderCreatorTracking(tx1, f1.id, cpR1.id, { tracked: false, workspaceId: wid });
      d1Locked.resolve();
      await d1Release.promise;
    });
    let autoP1;
    try {
      await d1Locked.promise;
      autoP1 = linkSpecificCreatorsToEligibleFoldersSql(sess2, [{ competitor_id: cpR1.id, username: cpR1.username }], { workspaceId: wid }).then((n) => { autoEarly = true; return n; });
      await sleep(80);
      assert.equal(autoEarly, false, 'P2-3 Dir A: autolink must serialize on lockCreatorDismissalTx');
    } finally {
      d1Release.resolve();
    }
    assert.equal((await Promise.all([d1Tx, autoP1]))[1], 0);

    const [a2Locked, a2Release] = [mkDeferred(), mkDeferred()];
    let dismEarly = false;
    const a2Tx = sess1.begin(async (tx1) => {
      await lockCreatorDismissalTx(tx1, wid, cpR2.username);
      await tx1`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, tracking_mode, is_active, source) VALUES (${f1.id}, ${wid}, ${cpR2.id}, 'metrics_only', TRUE, 'serp_auto');`;
      a2Locked.resolve();
      await a2Release.promise;
    });
    let dismP2;
    try {
      await a2Locked.promise;
      dismP2 = toggleFolderCreatorTracking(sess2, f1.id, cpR2.id, { tracked: false, workspaceId: wid }).then((r) => { dismEarly = true; return r; });
      await sleep(80);
      assert.equal(dismEarly, false, 'P2-3 Dir B: dismissal must serialize on lockCreatorDismissalTx');
    } finally {
      a2Release.resolve();
    }
    await Promise.all([a2Tx, dismP2]);
    const [ghost] = await sql`SELECT (SELECT COUNT(*)::int FROM public.folder_competitor_items WHERE folder_id = ${f1.id} AND competitor_id IN (${cpR1.id}, ${cpR2.id}) AND is_active = TRUE) AS g, (SELECT COUNT(*)::int FROM public.workspace_dismissed_creators WHERE workspace_id = ${wid} AND folder_id = ${f1.id} AND username IN (${cpR1.username}, ${cpR2.username})) AS w;`;
    assert.deepEqual([ghost.g, ghost.w], [0, 2], 'P2-3: 0 active serp_auto ghosts & both folder dismissals persisted');
  } finally {
    await Promise.allSettled([sess1.end({ timeout: 3 }), sess2.end({ timeout: 3 })]);
    if (createdWsIds.length > 0) await sql`DELETE FROM public.workspaces WHERE id = ANY(${createdWsIds}::int[]) AND is_default = FALSE;`.catch(() => {});
    if (createdCpIds.length > 0) await sql`DELETE FROM public.competitor_profiles WHERE id = ANY(${createdCpIds}::int[]);`.catch(() => {});
    if (createdKwIds.length > 0) await sql`DELETE FROM public.tracked_keywords WHERE id = ANY(${createdKwIds}::int[]);`.catch(() => {});
    if (createdPinIds.length > 0) await sql`DELETE FROM public.universal_master_pins WHERE pin_id = ANY(${createdPinIds}::text[]);`.catch(() => {});
    for (const id of createdWsIds) invalidateWorkspaceCaches(id);
  }
}

export async function runPr1RedteamRemediationPg16Tests(sql, DATABASE_URL) {
  const dbUrl = String(DATABASE_URL || process.env.DATABASE_URL || '').trim();
  assert.ok(dbUrl, 'DATABASE_URL is required for PR-1 Red-Team 2-connection PG16 tests');
  await proveP01P14P22P24AndP23ReadGuardOnPg16(sql);
  await proveP13SingleScanAndP25ScopedRetentionOnPg16(sql);
  await proveP21Migration010NonStringSafetyOnPg16(sql);
  await proveTwoConnConcurrencyP11P12P23OnPg16(sql, dbUrl);
}

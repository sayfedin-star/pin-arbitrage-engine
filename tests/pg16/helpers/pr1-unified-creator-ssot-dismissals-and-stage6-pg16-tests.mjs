/**
 * tests/pg16/helpers/pr1-unified-creator-ssot-dismissals-and-stage6-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration Proof Suite for PR-1 (`<= 490 NL`, LF-only, 0 `node:fs`):
 *  1. Migration 010: double-replay `--force`, `verifyMigrationsDirectoryParity()`, PG16
 *     `UNIQUE NULLS NOT DISTINCT`, composite FK `ON DELETE CASCADE`, `chk_wdc_username_canon` 23514,
 *     and one-time backfill + stripping of legacy JSONB `dismissed_creator_handles` & `dismissed_creators`.
 *  2. Pillar A (Option 1A+ 5x4 SSOT): `domain_official_user`-only business creator -> `(FALSE, FALSE, TRUE)`,
 *     `creator_role: 'domain_owner'`, accurate `campaign_pins_count > 0` across `Role: All` & `Surface` filters,
 *     pure `Origin`/`Saved By`, 1:1 header counter parity, personal & raw CGN excluded, backfill & ghost cleanup.
 *  3. Pillar B (Option 2B Relational Dismissals & `WS1 === WSN`): sole-WS immediate reap, WS1 vs WS2 isolation
 *     across Stage 4 / Prong 1 / Reaper, Campaign #1 vs Campaign #2 isolation (even when keyword is in
 *     `workspace_keywords`), folder-delete -> global dismissal at 0 active folders, and atomic re-track clearance.
 *  4. Pillar C (Stage 6 Periodic Orphan Sweep): `sweepOrphanedCreatorsBatch` `dryRun: true` (0 writes) & live
 *     `SKIP LOCKED` cleanup honoring `WS1 === WSN` dismissals.
 *  5. Pillar D (Class A 30d Ephemeral Pruning & Real PG16 EXPLAIN): unconditional 30d `kspp`/`ksgu` pruning
 *     with `retention_enabled = FALSE` (0 real-history deletes), real `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)`
 *     proving `idx_kspp_inactive_retention` & `idx_ksgu_displaced_retention`, and 0 double-delete when enabled.
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import { CANONICAL_V6_MIGRATIONS } from '../../../scripts/lib/migrate-cleanup.mjs';
import { runMigrations } from '../../../scripts/migrate.mjs';
import { verifyMigrationsDirectoryParity } from '../../../scripts/lib/dag-migration-parity.mjs';
import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import { refreshFolderSummaryStats } from '../../../src/modules/keywords/folder-summary-stats.mjs';
import { getFolder } from '../../../src/modules/keywords/folders-read.mjs';
import {
  listFolderCreatorsWithDiscovery,
  linkCreatorToFolder,
  toggleFolderCreatorTracking
} from '../../../src/modules/keywords/folders-creators.mjs';
import {
  deleteCompetitor,
  enrollCreatorWorkspaceLink
} from '../../../src/modules/creators/competitors-seeds-and-admin.mjs';
import { markCompetitorRemoved404, pruneDeadZeroOneCreators } from '../../../src/modules/creators/competitors-seeds-repo.mjs';
import { stampCreatorProfileAttemptedBatch } from '../../../src/modules/workspaces/creator-metrics-due-sql.mjs';
import { flushCreatorProfilesChunk } from '../../../scripts/lib/creator-velocity-profile-flush.mjs';
import { upsertWatchlistItem } from '../../../src/modules/workspaces/watchlist-service.mjs';
import { sweepOrphanedCreatorsBatch } from '../../../src/modules/workspaces/creator-orphan-reaper.mjs';
import { probeCreatorsDue } from '../../../src/modules/fanout/fanout-due-probes.mjs';
import { collectDueCreatorMetricsUsernames } from '../../../scripts/lib/creator-profile-metrics-queries.mjs';
import { runCampaignCreatorsBackfillAndCleanup } from '../../../scripts/lib/creator-profile-metrics-backfill.mjs';
import {
  deleteInactivePromotedPinsBatch,
  deleteDisplacedGuestUnresolvedBatch
} from '../../../src/modules/system/retention-pruner-class-a-queries.mjs';
import { runTelemetryRetentionPruner } from '../../../src/modules/system/retention-pruner.mjs';
import {
  EXPECTED_V6_BASE_TABLE_COUNT,
  createExplainRecorder,
  runWarmedCapturedExplain,
  assertExplainPerfLock
} from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_pr1_rollback__');

async function withRolledBackTx(sql, fn) {
  try {
    await sql.begin(async (tx) => { await fn(tx); throw ROLLBACK_SENTINEL; });
  } catch (err) {
    if (err !== ROLLBACK_SENTINEL) throw err;
  }
}

async function createWs(db, slug, { retentionEnabled = false, retentionDays = 95, capturePromotedAds = false } = {}) {
  const [ws] = await db`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES (${`PR1 ${slug}`}, ${slug}, 'shield', FALSE) RETURNING id;`;
  await db`INSERT INTO public.workspace_settings (workspace_id, retention_enabled, retention_days, capture_promoted_ads) VALUES (${ws.id}, ${retentionEnabled}, ${retentionDays}, ${capturePromotedAds});`;
  return Number(ws.id);
}

async function assertPgErrInSavepoint(tx, spName, expectedCode, expectedConstraint, fn) {
  await tx.unsafe(`SAVEPOINT ${spName};`);
  try {
    let caught = null;
    try { await fn(tx); } catch (err) { caught = err; }
    assert.ok(caught, `${spName}: expected PG error ${expectedCode}`);
    assert.equal(caught.code, expectedCode, `${spName}: expected SQLSTATE ${expectedCode}, got ${caught.code} (${caught.message})`);
    if (expectedConstraint) assert.equal(caught.constraint_name, expectedConstraint, `${spName}: expected ${expectedConstraint}, got ${caught.constraint_name}`);
  } finally {
    await tx.unsafe(`ROLLBACK TO SAVEPOINT ${spName};`);
    await tx.unsafe(`RELEASE SAVEPOINT ${spName};`);
  }
}

async function proveMigration010ContractsOnPg16(sql) {
  assert.equal(verifyMigrationsDirectoryParity().ok, true);
  const suffix = Date.now().toString(36);
  const tempWid = await createWs(sql, `mig010-${suffix}`);
  let fid = null;
  try {
    await sql`UPDATE public.workspace_settings SET taxonomy_refresh_days = 14 WHERE workspace_id = ${tempWid};`;
    await sql`INSERT INTO public.workspace_dismissed_creators (workspace_id, folder_id, username) VALUES (${tempWid}, NULL, 'legacy_ws_one'), (${tempWid}, NULL, 'legacy_ws_two');`;
    const [folder] = await sql`INSERT INTO public.keyword_folders (workspace_id, name, project_id, metadata) VALUES (${tempWid}, 'PR1 Mig010 Camp', 'default', ${jsonbParam(sql, { dismissed_creators: ['@Legacy_Camp_One', 'legacy_camp_one'], taxonomy_refresh_days: 7 })}) RETURNING id;`;
    fid = Number(folder.id);

    // Double --force replay + idempotent no-op
    const f1 = await runMigrations({ sqlClient: sql, force: true });
    const f2 = await runMigrations({ sqlClient: sql, force: true });
    const noop = await runMigrations({ sqlClient: sql });
    const expectedMigCount = CANONICAL_V6_MIGRATIONS.length;
    assert.deepEqual([f1.applied, f2.applied, noop.applied, noop.skipped], [expectedMigCount, expectedMigCount, 0, expectedMigCount]);

    const wdcRows = await sql`
      SELECT folder_id, username FROM public.workspace_dismissed_creators
      WHERE workspace_id = ${tempWid}
      ORDER BY folder_id NULLS FIRST, username ASC;
    `;
    assert.deepEqual(
      wdcRows.map((r) => [r.folder_id === null ? null : Number(r.folder_id), r.username]),
      [[null, 'legacy_ws_one'], [null, 'legacy_ws_two'], [fid, 'legacy_camp_one']]
    );

    const [wsAfter] = await sql`SELECT taxonomy_refresh_days FROM public.workspace_settings WHERE workspace_id = ${tempWid};`;
    const [kfAfter] = await sql`SELECT metadata FROM public.keyword_folders WHERE id = ${fid};`;
    assert.deepEqual([Number(wsAfter.taxonomy_refresh_days), kfAfter.metadata.taxonomy_refresh_days, 'dismissed_creators' in kfAfter.metadata], [14, 7, false]);

    // PG16 UNIQUE NULLS NOT DISTINCT, chk_wdc_username_canon, composite FK & ON DELETE CASCADE
    await withRolledBackTx(sql, async (tx) => {
      const [otherWsFolder] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (1, ${`PR1 FK Other ${suffix}`}, 'default') RETURNING id;`;
      await assertPgErrInSavepoint(tx, 'sp_wdc_null_dup', '23505', 'uq_wdc_ws_folder_username', (db) =>
        db`INSERT INTO public.workspace_dismissed_creators (workspace_id, folder_id, username) VALUES (${tempWid}, NULL, 'legacy_ws_one');`
      );
      await assertPgErrInSavepoint(tx, 'sp_wdc_upper', '23514', 'chk_wdc_username_canon', (db) =>
        db`INSERT INTO public.workspace_dismissed_creators (workspace_id, folder_id, username) VALUES (${tempWid}, NULL, 'Bad_Upper');`
      );
      await assertPgErrInSavepoint(tx, 'sp_wdc_at', '23514', 'chk_wdc_username_canon', (db) =>
        db`INSERT INTO public.workspace_dismissed_creators (workspace_id, folder_id, username) VALUES (${tempWid}, NULL, '@at_sign');`
      );
      await assertPgErrInSavepoint(tx, 'sp_wdc_cross_fk', '23503', 'fk_wdc_folder_workspace', (db) =>
        db`INSERT INTO public.workspace_dismissed_creators (workspace_id, folder_id, username) VALUES (${tempWid}, ${otherWsFolder.id}, 'cross_ws_bad');`
      );
      await tx`DELETE FROM public.keyword_folders WHERE id = ${fid};`;
      const remAfterCascade = await tx`
        SELECT folder_id, username FROM public.workspace_dismissed_creators
        WHERE workspace_id = ${tempWid}
        ORDER BY folder_id NULLS FIRST, username ASC;
      `;
      assert.deepEqual(
        remAfterCascade.map((r) => [r.folder_id === null ? null : Number(r.folder_id), r.username]),
        [[null, 'legacy_ws_one'], [null, 'legacy_ws_two']],
        'ON DELETE CASCADE must remove folder-scoped dismissals while preserving workspace-global dismissals'
      );
    });

    const [inv] = await sql`SELECT COUNT(*)::int AS tables FROM pg_tables WHERE schemaname = 'public';`;
    assert.equal(inv.tables, EXPECTED_V6_BASE_TABLE_COUNT);
  } finally {
    await sql`DELETE FROM public.workspaces WHERE id = ${tempWid};`.catch(() => {});
    invalidateWorkspaceCaches(tempWid);
  }
}

async function provePillarAUnifiedFiveByFourSsotOnPg16(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suffix = Date.now().toString(36);
    const wid = await createWs(tx, `pa-${suffix}`);
    const [folder] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id, auto_track_serp_creators) VALUES (${wid}, 'PR1 Pillar A', 'default', TRUE) RETURNING id;`;
    const fid = Number(folder.id);
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr1 pa kw ${suffix}`}, ${`pr1-pa-kw-${suffix}`}) RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${fid}, ${wid}, ${kw.id}, TRUE);`;

    const [cpSite, cpOrigin, cpSaver, cpPersonal, cpCgn, cpStaleGhost] = await tx`
      INSERT INTO public.competitor_profiles (username, display_name, profile_status, monthly_reach, profile_views) VALUES
        ('pr1_site_owner_biz', 'Site Owner Biz', 'active', 250000, 500000),
        ('pr1_origin_biz', 'Origin Biz', 'active', 180000, 320000),
        ('pr1_saver_biz', 'Saver Biz', 'active', 90000, 140000),
        ('pr1_personal_site', 'Personal Site', 'personal', 0, 0),
        ('pr1_raw_cgn_only', 'Raw CGN', 'active', 70000, 110000),
        ('pr1_stale_zero_ghost', 'Stale Ghost', 'active', 60000, 90000)
      RETURNING id, username;
    `;
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, creator_username, origin_creator_username, pinner_username, pin_status, save_count, is_hydrated, metadata) VALUES
        ('991010000000000001', 'SERP Site Owner Pin', 'pr1_saver_biz', 'pr1_origin_biz', 'pr1_saver_biz', 'live', 120, TRUE, ${jsonbParam(tx, { domain_official_user: { username: 'pr1_site_owner_biz' } })}),
        ('991010000000000002', 'Newborn Site Owner Pin', 'pr1_saver_biz', 'pr1_origin_biz', 'pr1_saver_biz', 'live', 80, TRUE, ${jsonbParam(tx, { domain_official_user: { username: 'pr1_site_owner_biz' } })}),
        ('991010000000000003', 'Personal Site Pin', 'pr1_saver_biz', 'pr1_origin_biz', 'pr1_saver_biz', 'live', 50, TRUE, ${jsonbParam(tx, { domain_official_user: { username: 'pr1_personal_site' } })}),
        ('991010000000000004', 'Raw CGN Pin', 'pr1_raw_cgn_only', 'pr1_raw_cgn_only', NULL, 'live', 90, TRUE, '{}'::jsonb);
    `;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${wid}, ${kw.id}, '991010000000000001', 1, FALSE), (${wid}, ${kw.id}, '991010000000000003', 2, FALSE);`;
    await tx`INSERT INTO public.workspace_newborn_pins (workspace_id, folder_id, pin_id, stage, qualified) VALUES (${wid}, ${fid}, '991010000000000002', 'discovered', TRUE);`;
    await tx`INSERT INTO public.cluster_seeds (pin_id) VALUES ('991010000000000001') ON CONFLICT DO NOTHING;`;
    await tx`INSERT INTO public.candidate_graph_nodes (seed_pin_id, candidate_pin_id) VALUES ('991010000000000001', '991010000000000004') ON CONFLICT DO NOTHING;`;
    await tx`INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at) VALUES ('creator_non_business', 'GL', 'pr1_personal_site', '{"classification":"personal","is_personal_account":true}'::jsonb, NOW() + INTERVAL '30 days', NOW()) ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at, updated_at = NOW();`;
    // Seed a true 0-pin stale serp_auto ghost link
    await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, tracking_mode, is_active, source) VALUES (${fid}, ${wid}, ${cpStaleGhost.id}, 'metrics_only', TRUE, 'serp_auto');`;

    // Backfill dry-run (0 writes) -> apply (links pr1_site_owner_biz, pr1_origin_biz, pr1_saver_biz; purges+reaps pr1_stale_zero_ghost) -> idempotent 2nd apply
    const dryBf = await runCampaignCreatorsBackfillAndCleanup(tx, { workspaceId: wid, folderId: fid, dryRun: true });
    assert.deepEqual([dryBf.dry_run, dryBf.backfill.candidates, dryBf.cleanup.candidates], [true, 3, 1]);
    const apply1 = await runCampaignCreatorsBackfillAndCleanup(tx, { workspaceId: wid, folderId: fid, dryRun: false });
    assert.deepEqual([apply1.backfill.linked, apply1.cleanup.deleted, apply1.cleanup.orphans_reaped], [3, 1, 1]);
    assert.deepEqual(apply1.cleanup.reaped_competitor_ids, [Number(cpStaleGhost.id)]);
    const apply2 = await runCampaignCreatorsBackfillAndCleanup(tx, { workspaceId: wid, folderId: fid, dryRun: false });
    assert.deepEqual([apply2.backfill.linked, apply2.cleanup.deleted, apply2.cleanup.orphans_reaped], [0, 0, 0]);
    assert.ok(cpSite.id && cpOrigin.id && cpSaver.id && cpPersonal.id && cpCgn.id);

    // Header counter vs /creators 1:1 parity + Role & Surface purity
    await refreshFolderSummaryStats(tx, wid, [fid]);
    const [folderView, roomAll, roomSerp, roomNewborn, roomOrigin, roomSaved] = await Promise.all([
      getFolder(tx, fid, { workspaceId: wid, bypassCache: true }),
      listFolderCreatorsWithDiscovery(tx, fid, { workspaceId: wid, surface: 'all', role: 'all' }),
      listFolderCreatorsWithDiscovery(tx, fid, { workspaceId: wid, surface: 'active_serp', role: 'all' }),
      listFolderCreatorsWithDiscovery(tx, fid, { workspaceId: wid, surface: 'newborn', role: 'all' }),
      listFolderCreatorsWithDiscovery(tx, fid, { workspaceId: wid, surface: 'all', role: 'origin' }),
      listFolderCreatorsWithDiscovery(tx, fid, { workspaceId: wid, surface: 'all', role: 'saved_by' })
    ]);
    assert.deepEqual(roomAll.creators.map((c) => c.username).sort(), ['pr1_origin_biz', 'pr1_saver_biz', 'pr1_site_owner_biz']);
    assert.equal(folderView.header_counts.discovered_creator_count, roomAll.totals.total_creators);
    assert.equal(folderView.header_counts.discovered_creator_count, roomAll.pagination.total);

    const siteRow = roomAll.creators.find((c) => c.username === 'pr1_site_owner_biz');
    assert.deepEqual(
      [siteRow.is_origin_creator, siteRow.is_saved_by_pinner, siteRow.is_domain_owner, siteRow.creator_role, siteRow.campaign_pins_count],
      [false, false, true, 'domain_owner', 2]
    );
    assert.equal(roomSerp.creators.find((c) => c.username === 'pr1_site_owner_biz')?.campaign_pins_count, 1);
    assert.equal(roomNewborn.creators.find((c) => c.username === 'pr1_site_owner_biz')?.campaign_pins_count, 1);
    assert.deepEqual(roomOrigin.creators.map((c) => c.username), ['pr1_origin_biz'], 'Origin filter must stay 100% pure');
    assert.deepEqual(roomSaved.creators.map((c) => c.username), ['pr1_saver_biz'], 'Saved By filter must stay 100% pure');
  });
}

async function provePillarBRelationalDismissalsAndWsSymmetryOnPg16(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suffix = Date.now().toString(36);
    const ws1 = await createWs(tx, `pb-ws1-${suffix}`);
    const ws2 = await createWs(tx, `pb-ws2-${suffix}`);
    const [f1] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id, auto_track_serp_creators) VALUES (${ws1}, 'PB Camp 1', 'default', TRUE) RETURNING id;`;
    const [f2] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id, auto_track_serp_creators) VALUES (${ws1}, 'PB Camp 2', 'default', TRUE) RETURNING id;`;
    const [fWs2] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id, auto_track_serp_creators) VALUES (${ws2}, 'PB WS2 Camp', 'default', TRUE) RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr1 pb kw ${suffix}`}, ${`pr1-pb-kw-${suffix}`}) RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws1}, ${kw.id}, TRUE), (${ws2}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${f1.id}, ${ws1}, ${kw.id}, TRUE), (${f2.id}, ${ws1}, ${kw.id}, TRUE), (${fWs2.id}, ${ws2}, ${kw.id}, TRUE);`;

    const [cpSolo, cpShared, cpSplit] = await tx`
      INSERT INTO public.competitor_profiles (username, display_name, profile_status, last_synced_at) VALUES
        ('pr1_pb_solo', 'Solo', 'active', NOW() - INTERVAL '30 hours'),
        ('pr1_pb_shared', 'Shared', 'active', NOW() - INTERVAL '30 hours'),
        ('pr1_pb_split', 'Split', 'active', NOW() - INTERVAL '30 hours')
      RETURNING id, username;
    `;
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, creator_username, pin_status, save_count, is_hydrated) VALUES
        ('991020000000000001', 'Solo Pin', 'pr1_pb_solo', 'live', 60, TRUE),
        ('991020000000000002', 'Shared Pin', 'pr1_pb_shared', 'live', 60, TRUE),
        ('991020000000000003', 'Split Pin', 'pr1_pb_split', 'live', 60, TRUE);
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES
        (${ws1}, ${kw.id}, '991020000000000001', 1, FALSE), (${ws1}, ${kw.id}, '991020000000000002', 2, FALSE),
        (${ws2}, ${kw.id}, '991020000000000002', 1, FALSE), (${ws1}, ${kw.id}, '991020000000000003', 3, FALSE);
    `;
    await tx`
      INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active, source) VALUES
        (${f1.id}, ${ws1}, ${cpSolo.id}, TRUE, 'serp_auto'), (${f1.id}, ${ws1}, ${cpShared.id}, TRUE, 'serp_auto'),
        (${fWs2.id}, ${ws2}, ${cpShared.id}, TRUE, 'serp_auto'), (${f1.id}, ${ws1}, ${cpSplit.id}, TRUE, 'serp_auto'), (${f2.id}, ${ws1}, ${cpSplit.id}, TRUE, 'serp_auto');
    `;

    // 1. Sole-WS global delete writes (ws1, NULL, handle) BEFORE reaping -> immediate reap!
    const soloDel = await deleteCompetitor(tx, cpSolo.id, { workspaceId: ws1 });
    assert.equal(soloDel.purged, true, 'Sole-WS global delete must reap immediately even with live SERP pin in WS1');
    const [soloExists] = await tx`SELECT COUNT(*)::int AS c FROM public.competitor_profiles WHERE id = ${cpSolo.id};`;
    assert.equal(soloExists.c, 0);

    // 2. Shared WS1 vs WS2: WS1 global delete suppresses WS1 Stage 4 / Prong 1 / Room while preserving WS2
    const sharedDel = await deleteCompetitor(tx, cpShared.id, { workspaceId: ws1 });
    assert.equal(sharedDel.purged, false, 'Shared creator still active in WS2 must NOT be reaped');
    const ws1DueAfterShared = await collectDueCreatorMetricsUsernames(tx, { workspaceId: ws1 });
    const ws2DueAfterShared = await collectDueCreatorMetricsUsernames(tx, { workspaceId: ws2 });
    assert.equal(ws1DueAfterShared.includes('pr1_pb_shared'), false, 'WS1 Stage 4 must ignore WS1-dismissed creator');
    assert.equal(ws2DueAfterShared.includes('pr1_pb_shared'), true, 'WS2 Stage 4 must keep shared creator due');
    assert.equal((await probeCreatorsDue(tx, { workspaceId: ws2, folderId: fWs2.id })).has_due, true);

    // 3. Campaign #1 folder-scoped dismissal suppresses Camp #1 (even with kw in workspace_keywords!) while Camp #2 stays active
    const splitDel1 = await deleteCompetitor(tx, cpSplit.id, { workspaceId: ws1, folderId: f1.id });
    assert.equal(splitDel1.purged, false);
    const wdcSplit1 = await tx`SELECT folder_id FROM public.workspace_dismissed_creators WHERE workspace_id = ${ws1} AND username = 'pr1_pb_split';`;
    assert.deepEqual(wdcSplit1.map((r) => Number(r.folder_id)), [Number(f1.id)], 'With Camp #2 still active, only folder dismissal is written');
    assert.equal((await listFolderCreatorsWithDiscovery(tx, f1.id, { workspaceId: ws1 })).creators.some((c) => c.username === 'pr1_pb_split'), false);
    assert.equal((await listFolderCreatorsWithDiscovery(tx, f2.id, { workspaceId: ws1 })).creators.some((c) => c.username === 'pr1_pb_split'), true);
    assert.equal((await collectDueCreatorMetricsUsernames(tx, { workspaceId: ws1, folderId: f1.id })).includes('pr1_pb_split'), false);
    assert.equal((await collectDueCreatorMetricsUsernames(tx, { workspaceId: ws1, folderId: f2.id })).includes('pr1_pb_split'), true);
    assert.equal((await probeCreatorsDue(tx, { workspaceId: ws1, folderId: f1.id })).has_due, false);
    assert.equal((await probeCreatorsDue(tx, { workspaceId: ws1, folderId: f2.id })).has_due, true);

    // Unlink from last remaining Camp #2 -> writes strictly (ws1, f2) (0 NULL global row) AND reaps immediately when 0 non-dismissed surfaces remain!
    const splitDel2 = await deleteCompetitor(tx, cpSplit.id, { workspaceId: ws1, folderId: f2.id });
    assert.equal(splitDel2.purged, true, 'Folder delete leaving 0 non-dismissed surfaces must still reap immediately');
    const wdcSplit2 = await tx`SELECT folder_id FROM public.workspace_dismissed_creators WHERE workspace_id = ${ws1} AND username = 'pr1_pb_split' ORDER BY folder_id NULLS FIRST;`;
    assert.deepEqual(wdcSplit2.map((r) => (r.folder_id === null ? null : Number(r.folder_id))), [Number(f1.id), Number(f2.id)], 'P0-1: folder-scoped unlink must write strictly folder dismissals (0 workspace-wide NULL row)');

    // 4. Explicit re-tracking atomically clears matching dismissals (linkCreatorToFolder, enrollCreatorWorkspaceLink, upsertWatchlistItem)
    await linkCreatorToFolder(tx, f1.id, cpShared.id, { workspaceId: ws1 });
    const wdcSharedRe = await tx`SELECT folder_id FROM public.workspace_dismissed_creators WHERE workspace_id = ${ws1} AND username = 'pr1_pb_shared';`;
    assert.equal(wdcSharedRe.length, 0, 'linkCreatorToFolder must clear global + folder dismissal in same tx');

    await tx`INSERT INTO public.workspace_dismissed_creators (workspace_id, folder_id, username) VALUES (${ws1}, NULL, 'pr1_pb_shared'), (${ws1}, ${f1.id}, 'pr1_pb_shared'), (${ws1}, ${f2.id}, 'pr1_pb_shared');`;
    await enrollCreatorWorkspaceLink(tx, { workspaceId: ws1, folderId: f1.id, competitorId: cpShared.id, username: 'pr1_pb_shared', addToWatchlist: false });
    const wdcEnrollRem = await tx`SELECT folder_id FROM public.workspace_dismissed_creators WHERE workspace_id = ${ws1} AND username = 'pr1_pb_shared';`;
    assert.deepEqual(wdcEnrollRem.map((r) => Number(r.folder_id)), [Number(f2.id)], 'enrollCreatorWorkspaceLink clears global + f1 while preserving unrelated f2');

    await tx`INSERT INTO public.workspace_dismissed_creators (workspace_id, folder_id, username) VALUES (${ws1}, NULL, 'pr1_pb_shared') ON CONFLICT DO NOTHING;`;
    await upsertWatchlistItem(tx, { workspaceId: ws1, entityType: 'creator', entityKey: 'pr1_pb_shared' });
    const wdcWlRem = await tx`SELECT folder_id FROM public.workspace_dismissed_creators WHERE workspace_id = ${ws1} AND username = 'pr1_pb_shared' AND folder_id IS NULL;`;
    assert.equal(wdcWlRem.length, 0, 'upsertWatchlistItem must clear workspace-wide creator dismissal');

    // P2-B1 & P2-B2: Watchlisted creator unlinked from sole folder gets folder dismissal ONLY (0 global NULL row); id+tracked:false when unlinked also dismisses
    await deleteCompetitor(tx, cpShared.id, { workspaceId: ws1, folderId: f1.id });
    const wdcWlOnly = await tx`SELECT folder_id FROM public.workspace_dismissed_creators WHERE workspace_id = ${ws1} AND username = 'pr1_pb_shared' ORDER BY folder_id NULLS FIRST;`;
    assert.deepEqual(wdcWlOnly.map((r) => (r.folder_id === null ? null : Number(r.folder_id))), [Number(f1.id), Number(f2.id)], 'P2-B2: Watchlisted creator must NOT receive NULL global dismissal');
    await tx`DELETE FROM public.workspace_dismissed_creators WHERE workspace_id = ${ws1} AND folder_id = ${f1.id} AND username = 'pr1_pb_shared';`;
    await toggleFolderCreatorTracking(tx, f1.id, cpShared.id, { tracked: false, workspaceId: ws1 });
    const wdcUnlDismiss = await tx`SELECT folder_id FROM public.workspace_dismissed_creators WHERE workspace_id = ${ws1} AND folder_id = ${f1.id} AND username = 'pr1_pb_shared';`;
    assert.equal(wdcUnlDismiss.length, 1, 'P2-B1: unlinked numeric competitorId tracked:false must persist folder dismissal');
  });
}

async function provePillarCStage6OrphanSweepOnPg16(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suffix = Date.now().toString(36);
    const ws1 = await createWs(tx, `pc-ws1-${suffix}`);
    const ws2 = await createWs(tx, `pc-ws2-${suffix}`);
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr1 pc kw ${suffix}`}, ${`pr1-pc-kw-${suffix}`}) RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws1}, ${kw.id}, TRUE), (${ws2}, ${kw.id}, TRUE);`;

    const [cpUnowned, cpDismissedOnly, cpAliveWs2] = await tx`
      INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES
        (${`pr1_pc_unowned_${suffix}`}, 'Unowned', 'active'),
        (${`pr1_pc_dism_${suffix}`}, 'Dismissed Only', 'active'),
        (${`pr1_pc_alive_${suffix}`}, 'Alive WS2', 'active')
      RETURNING id, username;
    `;
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, creator_username, pin_status, is_hydrated) VALUES
        ('991030000000000001', 'Dism Pin', ${cpDismissedOnly.username}, 'live', TRUE),
        ('991030000000000002', 'Alive Pin', ${cpAliveWs2.username}, 'live', TRUE);
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES
        (${ws1}, ${kw.id}, '991030000000000001', 1, FALSE), (${ws1}, ${kw.id}, '991030000000000002', 2, FALSE), (${ws2}, ${kw.id}, '991030000000000002', 1, FALSE);
    `;
    await tx`INSERT INTO public.workspace_dismissed_creators (workspace_id, folder_id, username) VALUES (${ws1}, NULL, ${cpDismissedOnly.username}), (${ws1}, NULL, ${cpAliveWs2.username});`;

    // Dry-run: 0 writes, identifies both orphans and spares cpAliveWs2
    const dry = await sweepOrphanedCreatorsBatch(tx, { limit: 500, dryRun: true });
    assert.equal(dry.deleted, 0);
    assert.equal(dry.orphanIds.includes(Number(cpUnowned.id)), true);
    assert.equal(dry.orphanIds.includes(Number(cpDismissedOnly.id)), true);
    assert.equal(dry.orphanIds.includes(Number(cpAliveWs2.id)), false);

    // Live sweep deletes the 2 orphans and spares cpAliveWs2
    const live = await sweepOrphanedCreatorsBatch(tx, { limit: 500, dryRun: false });
    assert.ok(live.deleted >= 2);
    assert.equal(live.orphanIds.includes(Number(cpUnowned.id)), true);
    assert.equal(live.orphanIds.includes(Number(cpDismissedOnly.id)), true);
    assert.equal(live.orphanIds.includes(Number(cpAliveWs2.id)), false);
    const remaining = await tx`SELECT id FROM public.competitor_profiles WHERE id = ANY(${[cpUnowned.id, cpDismissedOnly.id, cpAliveWs2.id]}::int[]);`;
    assert.deepEqual(remaining.map((r) => Number(r.id)), [Number(cpAliveWs2.id)]);

    // P1-C1: Live PG16 execution proof for all 4 username-ASC-locked competitor_profiles batch writers on inverted (id, username) rows
    const [cpZeta, cpAlpha] = await tx`
      INSERT INTO public.competitor_profiles (username, display_name, profile_status, monthly_reach, profile_views, last_synced_at) VALUES
        (${`pr1_lock_zeta_${suffix}`}, 'Zeta', 'active', 0, 0, NOW() - INTERVAL '2 hours'),
        (${`pr1_lock_alpha_${suffix}`}, 'Alpha', 'active', 0, 0, NOW() - INTERVAL '2 hours')
      RETURNING id, username;
    `;
    const pairIds = [Number(cpZeta.id), Number(cpAlpha.id)];
    assert.equal(await stampCreatorProfileAttemptedBatch(tx, pairIds), 2);
    const flushed = await flushCreatorProfilesChunk(tx, [{ competitor_id: pairIds[0], monthly_reach: 12000, profile_views: 25000 }, { competitor_id: pairIds[1], monthly_reach: 15000, profile_views: 30000 }]);
    assert.equal(flushed.length, 2);
    await tx`UPDATE public.competitor_profiles SET dead_strike_count = 2, dead_strike_last_date = (NOW() AT TIME ZONE 'UTC')::date - 1 WHERE id = ANY(${pairIds}::int[]);`;
    assert.equal((await markCompetitorRemoved404(tx, { competitorIds: pairIds, httpStatus: 404 })).tombstoned_count, 2);
    await tx`UPDATE public.competitor_profiles SET profile_status = 'active', deleted_at = NULL, monthly_reach = 0, profile_views = 0, dead_strike_count = 2, dead_strike_last_date = (NOW() AT TIME ZONE 'UTC')::date - 1 WHERE id = ANY(${pairIds}::int[]);`;
    assert.equal((await pruneDeadZeroOneCreators(tx, { competitorIds: pairIds, includeUnsynced: true, deadReason: 'inactive' })).deleted_count, 2);
  });
}

async function provePillarDClassAEphemeralPruningAndExplainOnPg16(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suffix = Date.now().toString(36);
    const ws1 = await createWs(tx, `pd-ws1-${suffix}`, { retentionEnabled: false, retentionDays: 95, capturePromotedAds: true });
    const ws2 = await createWs(tx, `pd-ws2-${suffix}`, { retentionEnabled: false, retentionDays: 95 });
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr1 pd kw ${suffix}`}, ${`pr1-pd-kw-${suffix}`}) RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws1}, ${kw.id}, TRUE), (${ws2}, ${kw.id}, TRUE);`;

    const histPin = '991040000000000001';
    const [cpHist] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES (${`pr1_pd_hist_${suffix}`}, 'Hist', 'active') RETURNING id;`;
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${ws1}, 'creator', ${`pr1_pd_hist_${suffix}`});`;
    await tx`INSERT INTO public.universal_master_pins (pin_id, title, creator_username, pin_status, is_hydrated) VALUES (${histPin}, 'Hist Pin', ${`pr1_pd_hist_${suffix}`}, 'live', TRUE);`;

    // Real history rows (> 120d old) that MUST survive when retention_enabled = FALSE
    await tx`INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count) VALUES (${histPin}, CURRENT_DATE - 150, 10), (${histPin}, CURRENT_DATE - 120, 20), (${histPin}, CURRENT_DATE - 5, 30);`;
    await tx`INSERT INTO public.keyword_serp_daily_history (workspace_id, keyword_id, recorded_date, entity_key, pin_id, auth_rank) VALUES (${ws1}, ${kw.id}, CURRENT_DATE - 120, ${histPin}, ${histPin}, 2);`;
    await tx`INSERT INTO public.competitor_history_snapshots (competitor_id, monthly_reach, profile_views, recorded_date) VALUES (${cpHist.id}, 10000, 20000, CURRENT_DATE - 150), (${cpHist.id}, 12000, 24000, CURRENT_DATE - 120), (${cpHist.id}, 14000, 28000, CURRENT_DATE - 2);`;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced, displaced_date) VALUES (${ws1}, ${kw.id}, ${histPin}, NULL, 3, TRUE, NOW() - INTERVAL '120 days');`;

    // Seed active filler rows across capture_promoted_ads=TRUE workspaces + 2 old (>30d) & 1 fresh (10d) ephemeral rows in kspp & ksgu
    const fillWs = await tx`INSERT INTO public.workspaces (name, slug, icon, is_default) SELECT 'PR1 Fill ' || g, ${`pd-fill-${suffix}-`} || g, 'shield', FALSE FROM generate_series(1, 12) AS g RETURNING id;`;
    await tx`INSERT INTO public.workspace_settings (workspace_id, retention_enabled, retention_days, capture_promoted_ads) SELECT id, FALSE, 95, TRUE FROM UNNEST(${fillWs.map((r) => r.id)}::int[]) AS t(id);`;
    await tx`
      INSERT INTO public.keyword_serp_promoted_pins (workspace_id, keyword_id, ad_identity_key, is_active_latest, last_seen_at, title)
      SELECT ${ws1}::int, ${kw.id}::int, 'pr1_ad_old_ws1', FALSE, NOW() - INTERVAL '40 days', 'old1'
      UNION ALL SELECT ${ws2}::int, ${kw.id}::int, 'pr1_ad_old_ws2', FALSE, NOW() - INTERVAL '45 days', 'old2'
      UNION ALL SELECT ${ws1}::int, ${kw.id}::int, 'pr1_ad_fresh_ws1', FALSE, NOW() - INTERVAL '10 days', 'fresh1'
      UNION ALL SELECT w.id, ${kw.id}::int, 'pr1_ad_act_' || w.id::text || '_' || g::text, TRUE, NOW(), repeat('a', 160)
        FROM UNNEST(${[ws1, ...fillWs.map((r) => r.id)]}::int[]) AS w(id) CROSS JOIN generate_series(1, 30) AS g;
    `;
    await tx`
      INSERT INTO public.keyword_serp_guest_unresolved (workspace_id, keyword_id, image_signature, guest_rank_position, last_known_guest_rank, is_displaced, displaced_date, last_seen_at)
      SELECT ${ws1}::int, ${kw.id}::int, 'aaaa0000111122223333444455550001', NULL::int, 3, TRUE, NOW() - INTERVAL '40 days', NOW() - INTERVAL '40 days'
      UNION ALL SELECT ${ws2}::int, ${kw.id}::int, 'aaaa0000111122223333444455550002', NULL::int, 4, TRUE, NULL::timestamptz, NOW() - INTERVAL '42 days'
      UNION ALL SELECT ${ws1}::int, ${kw.id}::int, 'aaaa0000111122223333444455550003', NULL::int, 5, TRUE, NOW() - INTERVAL '10 days', NOW() - INTERVAL '10 days'
      UNION ALL SELECT ${ws1}::int, ${kw.id}::int, md5('pr1-ksgu-act-' || g::text), g::int, g::int, FALSE, NULL::timestamptz, NOW() FROM generate_series(1, 250) AS g;
    `;
    await tx`ANALYZE public.workspaces, public.workspace_settings, public.keyword_serp_promoted_pins, public.keyword_serp_guest_unresolved;`;
    await tx`SET LOCAL jit = off;`;

    // Real PG16 EXPLAIN (ANALYZE, BUFFERS, TIMING OFF) on production Class A dryRun queries (0 seq scans!)
    const ksppCap = [];
    await deleteInactivePromotedPinsBatch(createExplainRecorder(tx, ksppCap), { ttlDays: 30, lim: 500, dryRun: true });
    const expKspp = await runWarmedCapturedExplain(tx, ksppCap[0]);
    const aKspp = assertExplainPerfLock(expKspp, {
      label: 'PR1 Class A kspp 30d',
      requiredIndex: 'idx_kspp_inactive_retention',
      forbidSeqScanTables: ['keyword_serp_promoted_pins']
    });
    console.log(`[PR1-PG16-EXPLAIN] class_a_kspp_30d: minMs=${expKspp.minMs.toFixed(3)}ms idx=[${aKspp.indexNames.join(',')}]`);

    const ksguCap = [];
    await deleteDisplacedGuestUnresolvedBatch(createExplainRecorder(tx, ksguCap), { ttlDays: 30, lim: 500, dryRun: true });
    const expKsgu = await runWarmedCapturedExplain(tx, ksguCap[0]);
    const aKsgu = assertExplainPerfLock(expKsgu, {
      label: 'PR1 Class A ksgu 30d',
      requiredIndex: 'idx_ksgu_displaced_retention',
      forbidSeqScanTables: ['keyword_serp_guest_unresolved']
    });
    console.log(`[PR1-PG16-EXPLAIN] class_a_ksgu_30d: minMs=${expKsgu.minMs.toFixed(3)}ms idx=[${aKsgu.indexNames.join(',')}]`);

    // Execute Stage 6 retention pruner with retention_enabled = FALSE
    const offRes = await runTelemetryRetentionPruner(tx, { batchSize: 500, maxBatchesPerTable: 5 });
    assert.equal(offRes.enabled_workspace_count, 0);
    assert.ok(offRes.classes.class_a.keyword_serp_promoted_pins >= 2);
    assert.ok(offRes.classes.class_a.keyword_serp_guest_unresolved >= 2);

    const [afterOff] = await tx`
      SELECT
        (SELECT COUNT(*)::int FROM public.keyword_serp_promoted_pins WHERE ad_identity_key IN ('pr1_ad_old_ws1','pr1_ad_old_ws2')) AS old_kspp,
        (SELECT COUNT(*)::int FROM public.keyword_serp_promoted_pins WHERE ad_identity_key = 'pr1_ad_fresh_ws1') AS fresh_kspp,
        (SELECT COUNT(*)::int FROM public.keyword_serp_guest_unresolved WHERE image_signature IN ('aaaa0000111122223333444455550001','aaaa0000111122223333444455550002')) AS old_ksgu,
        (SELECT COUNT(*)::int FROM public.keyword_serp_guest_unresolved WHERE image_signature = 'aaaa0000111122223333444455550003') AS fresh_ksgu,
        (SELECT COUNT(*)::int FROM public.pins_daily_metrics WHERE pin_id = ${histPin}) AS pdm_cnt,
        (SELECT COUNT(*)::int FROM public.keyword_serp_daily_history WHERE workspace_id = ${ws1} AND keyword_id = ${kw.id}) AS ksdh_cnt,
        (SELECT COUNT(*)::int FROM public.competitor_history_snapshots WHERE competitor_id = ${cpHist.id}) AS chs_cnt,
        (SELECT COUNT(*)::int FROM public.keyword_serp_positions WHERE workspace_id = ${ws1} AND keyword_id = ${kw.id} AND pin_id = ${histPin}) AS ksp_cnt;
    `;
    assert.deepEqual(
      [afterOff.old_kspp, afterOff.fresh_kspp, afterOff.old_ksgu, afterOff.fresh_ksgu, afterOff.pdm_cnt, afterOff.ksdh_cnt, afterOff.chs_cnt, afterOff.ksp_cnt],
      [0, 1, 0, 1, 3, 1, 3, 1],
      'retention_enabled=FALSE must prune >30d ephemerals while deleting 0 rows from real history tables'
    );

    // With retention_enabled = TRUE: Class A prunes ephemerals once, Class B prunes opted-in history (0 double-deletion)
    await tx`UPDATE public.workspace_settings SET retention_enabled = TRUE, retention_days = 95 WHERE workspace_id = ${ws1};`;
    await tx`INSERT INTO public.keyword_serp_promoted_pins (workspace_id, keyword_id, ad_identity_key, is_active_latest, last_seen_at) VALUES (${ws1}, ${kw.id}, 'pr1_ad_on_ws1', FALSE, NOW() - INTERVAL '40 days');`;
    const onRes = await runTelemetryRetentionPruner(tx, { batchSize: 500, maxBatchesPerTable: 5 });
    assert.equal(onRes.enabled_workspace_count, 1);
    assert.equal(onRes.classes.class_a.keyword_serp_promoted_pins, 1);
    assert.equal('keyword_serp_promoted_pins' in onRes.classes.class_b, false);
    assert.equal(onRes.classes.class_b.keyword_serp_daily_history >= 1, true);
    assert.equal(onRes.classes.class_b.keyword_serp_positions >= 1, true);
  });
}

export async function runPr1UnifiedCreatorSsotDismissalsAndStage6Pg16Tests(sql) {
  await proveMigration010ContractsOnPg16(sql);
  await provePillarAUnifiedFiveByFourSsotOnPg16(sql);
  await provePillarBRelationalDismissalsAndWsSymmetryOnPg16(sql);
  await provePillarCStage6OrphanSweepOnPg16(sql);
  await provePillarDClassAEphemeralPruningAndExplainOnPg16(sql);
}

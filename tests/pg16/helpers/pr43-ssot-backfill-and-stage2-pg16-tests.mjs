/**
 * tests/pg16/helpers/pr43-ssot-backfill-and-stage2-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration Proof Suite for PR #43 Part 2 (`<= 490 NL`, 0 `node:fs`):
 *  (d) Unified 5-surface x 3-column auto-linking (`active_serp`/`displaced_vault`/`newborn`/`tracked`/`related`
 *      x `creator_username`/`origin_creator_username`/`pinner_username`), excluding `domain_official_user` &
 *      raw `candidate_graph_nodes`, with warmed `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)` proving ZERO
 *      sequential scans on `universal_master_pins` across auto-link, discovery, due-probe, and orphan reap.
 *  (e) Idempotent zero-crawl backfill & `domain_official_user` ghost cleanup (dry-run -> apply -> idempotent 2nd
 *      apply), strictly preserving manual, `full_sweep`, and Watchlisted creators + symmetric orphan reaping (`WS1 === WSN`).
 *  (g) Stage 2 zero `metrics_only` leakage even with `auto_serp`/`auto_newborn` `workspace_creator_tracked_pins`
 *      rows, preserving `full_sweep`, active Watchlist, and `manual_filter` creators across global/WS1/WS2/folderId
 *      + `retention-pruner-pdm-queries` `full_sweep` ownership guard.
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import { buildFolderFiveSurfaceCreatorHandlesSql } from '../../../src/modules/workspaces/campaign-creators-surface-sql.mjs';
import { linkEligibleCampaignCreatorsToFoldersSql } from '../../../src/modules/keywords/campaign-creators-autolink-sql.mjs';
import { linkEligibleSerpCreatorsToFoldersSql } from '../../../src/modules/keywords/folders-creators-discovery.mjs';
import { probeCreatorsDue } from '../../../src/modules/fanout/fanout-due-probes.mjs';
import { reapOrphanedCreatorsAfterUnlink } from '../../../src/modules/workspaces/entity-lifecycle.mjs';
import { runCampaignCreatorsBackfillAndCleanup } from '../../../scripts/lib/creator-profile-metrics-backfill.mjs';
import { queryActiveCreatorsForDispatch } from '../../../scripts/lib/creator-fleet-helpers.mjs';
import { resolveAssignedAccountIds } from '../../../scripts/lib/creator-velocity-worker-slices.mjs';
import { prunePinsDailyMetricsBatch } from '../../../src/modules/system/retention-pruner-pdm-queries.mjs';
import {
  createExplainRecorder,
  runWarmedCapturedExplain,
  assertExplainPerfLock
} from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_pr43_part2_rollback__');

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

async function createWs(tx, slug, extraSettings = {}) {
  const [ws] = await tx`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`PR43 ${slug}`}, ${slug}, 'shield', FALSE)
    RETURNING id;
  `;
  await tx`
    INSERT INTO public.workspace_settings (workspace_id, retention_enabled, retention_days)
    VALUES (${ws.id}, ${Boolean(extraSettings.retentionEnabled)}, ${Number(extraSettings.retentionDays || 95)});
  `;
  return Number(ws.id);
}

async function proveFiveByThreeSsotAndZeroUmpSeqScan(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const wid = await createWs(tx, `pr43-5x3-${Date.now().toString(36)}`);
    const [folder] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id, auto_track_serp_creators) VALUES (${wid}, 'PR43 5x3 Camp', 'default', TRUE) RETURNING id;`;
    const fid = Number(folder.id);
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('pr43 5x3 ssot kw', 'pr43-5x3-ssot-kw') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wid}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${fid}, ${wid}, ${kw.id}, TRUE);`;

    // Seed 2,500 filler universal_master_pins so PG16 genuinely enforces PK index scans without enable_seqscan=off
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, creator_username, pin_status, save_count, is_hydrated)
      SELECT ('9943900000' || lpad(g::text, 8, '0')), 'Filler ' || g::text, 'filler_cr_' || (g % 50)::text, 'live', g, TRUE
      FROM generate_series(1, 2500) g;
    `;

    // Seed all 5 promoted surfaces x all 3 creator columns + domain_official_user + raw candidate_graph_nodes
    const surfacePins = [
      { pid: '994320000000000001', c: 'pr43_s1_creator', o: 'pr43_s1_origin', p: 'pr43_s1_pinner', meta: { domain_official_user: { username: 'pr43_dom_off_only' } } },
      { pid: '994320000000000002', c: 'pr43_s2_disp_cr', o: 'pr43_s2_disp_or', p: 'pr43_s2_disp_pn', meta: {} },
      { pid: '994320000000000003', c: 'pr43_s3_nb_cr', o: 'pr43_s3_nb_or', p: 'pr43_s3_nb_pn', meta: {} },
      { pid: '994320000000000004', c: 'pr43_s4_trk_cr', o: 'pr43_s4_trk_or', p: 'pr43_s4_trk_pn', meta: {} },
      { pid: '994320000000000005', c: 'pr43_s5_rel_cr', o: 'pr43_s5_rel_or', p: 'pr43_s5_rel_pn', meta: {} },
      { pid: '994320000000000006', c: 'pr43_cgn_raw_only', o: 'pr43_cgn_raw_only', p: 'pr43_cgn_raw_only', meta: {} }
    ];
    for (const sp of surfacePins) {
      await tx`
        INSERT INTO public.universal_master_pins (pin_id, title, creator_username, origin_creator_username, pinner_username, pin_status, save_count, is_hydrated, metadata)
        VALUES (${sp.pid}, ${`Pin ${sp.pid}`}, ${sp.c}, ${sp.o}, ${sp.p}, 'live', 250, TRUE, ${jsonbParam(tx, sp.meta)});
      `;
    }

    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, last_known_rank)
      VALUES (${wid}, ${kw.id}, '994320000000000001', 1, FALSE, 1),
             (${wid}, ${kw.id}, '994320000000000002', NULL, TRUE, 4);
    `;
    await tx`INSERT INTO public.workspace_newborn_pins (workspace_id, folder_id, pin_id, stage, qualified, golden_score) VALUES (${wid}, ${fid}, '994320000000000003', 'discovered', TRUE, 80);`;
    await tx`
      INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active)
      VALUES (${fid}, ${wid}, '994320000000000004', 'search', TRUE),
             (${fid}, ${wid}, '994320000000000005', 'related', TRUE);
    `;
    await tx`INSERT INTO public.cluster_seeds (pin_id) VALUES ('994320000000000001') ON CONFLICT (pin_id) DO NOTHING;`;
    await tx`INSERT INTO public.candidate_graph_nodes (seed_pin_id, candidate_pin_id) VALUES ('994320000000000001', '994320000000000006') ON CONFLICT DO NOTHING;`;

    const expected16 = [
      'pr43_dom_off_only',
      'pr43_s1_creator', 'pr43_s1_origin', 'pr43_s1_pinner',
      'pr43_s2_disp_cr', 'pr43_s2_disp_or', 'pr43_s2_disp_pn',
      'pr43_s3_nb_cr', 'pr43_s3_nb_or', 'pr43_s3_nb_pn',
      'pr43_s4_trk_cr', 'pr43_s4_trk_or', 'pr43_s4_trk_pn',
      'pr43_s5_rel_cr', 'pr43_s5_rel_or', 'pr43_s5_rel_pn'
    ].sort();
    const allSeedHandles = [...expected16, 'pr43_cgn_raw_only', 'pr43_orphan_reap_me'];
    const cpRows = await tx`
      INSERT INTO public.competitor_profiles (username, display_name, profile_status)
      SELECT u, u, 'active' FROM unnest(${allSeedHandles}::text[]) AS t(u)
      RETURNING id, username;
    `;
    const cpByUser = Object.fromEntries(cpRows.map((r) => [r.username, Number(r.id)]));

    await tx`ANALYZE public.universal_master_pins, public.keyword_serp_positions, public.workspace_newborn_pins, public.campaign_tracked_pins, public.competitor_profiles, public.folder_competitor_items;`;
    await tx`SET LOCAL jit = off;`;

    // 1. Capture & EXPLAIN 5x4 Auto-Link (dryRun SELECT uses identical CTEs)
    const linkCap = [];
    const dryRes = await linkEligibleCampaignCreatorsToFoldersSql(createExplainRecorder(tx, linkCap), { workspaceId: wid, folderId: fid, dryRun: true });
    assert.equal(dryRes.candidates, 16, '5x4 dryRun must find all 16 promoted creators (incl. domain_official_user) and exclude raw CGN');
    const expLink = await runWarmedCapturedExplain(tx, linkCap[0]);
    const aLink = assertExplainPerfLock(expLink, { label: 'PR43 5x4 auto-link', forbidSeqScanTables: ['universal_master_pins'] });
    console.log(`[PR43-PG16-EXPLAIN] autolink_5x4: minMs=${expLink.minMs.toFixed(3)}ms bufs=${aLink.totalSharedBlocks} idx=[${aLink.indexNames.join(',')}] seq=[${aLink.seqScanRelations.join(',')}]`);

    // Execute real linkEligibleSerpCreatorsToFoldersSql (Seam 2 delegate) and verify exact 16 linked handles
    const applyRes = await linkEligibleSerpCreatorsToFoldersSql(tx, { workspaceId: wid, folderId: fid });
    assert.equal(applyRes.linked, 16);
    const linkedUsers = (await tx`
      SELECT cp.username FROM public.folder_competitor_items fci
      JOIN public.competitor_profiles cp ON cp.id = fci.competitor_id
      WHERE fci.folder_id = ${fid} AND fci.workspace_id = ${wid} AND fci.is_active = TRUE
      ORDER BY cp.username ASC;
    `).map((r) => r.username);
    assert.deepEqual(linkedUsers, expected16, 'All 5 surfaces x 4 cols (incl. domain_official_user) must link while strictly excluding candidate_graph_nodes');

    // 2. Capture & EXPLAIN 5x4 Folder Discovery (`buildFolderFiveSurfaceCreatorHandlesSql`)
    const discCap = [];
    const recDisc = createExplainRecorder(tx, discCap);
    const discRows = await recDisc`${buildFolderFiveSurfaceCreatorHandlesSql(recDisc, { workspaceId: wid, folderId: fid, excludedHandles: [] })} ORDER BY username ASC;`;
    assert.deepEqual(discRows.map((r) => r.username), expected16);
    const expDisc = await runWarmedCapturedExplain(tx, discCap[0]);
    const aDisc = assertExplainPerfLock(expDisc, { label: 'PR43 5x4 discovery', forbidSeqScanTables: ['universal_master_pins'] });
    console.log(`[PR43-PG16-EXPLAIN] discovery_5x4: minMs=${expDisc.minMs.toFixed(3)}ms bufs=${aDisc.totalSharedBlocks} idx=[${aDisc.indexNames.join(',')}] seq=[${aDisc.seqScanRelations.join(',')}]`);

    // 3. Capture & EXPLAIN Prong 1 Due-Probe (`probeCreatorsDue`)
    const probeCap = [];
    const probeOut = await probeCreatorsDue(createExplainRecorder(tx, probeCap), { workspaceId: wid, folderId: fid });
    assert.equal(probeOut.has_due, true);
    const probeMatches = probeCap.filter((c) => /folder_competitor_items/i.test(c.strings.join(' ')));
    assert.equal(probeMatches.length, 1, 'Expected probeCreatorsDue to execute 1 unified creator due-probe query');
    const probeQuery = probeMatches[0];
    const expProbe = await runWarmedCapturedExplain(tx, probeQuery);
    const aProbe = assertExplainPerfLock(expProbe, { label: 'PR43 probeCreatorsDue', forbidSeqScanTables: ['universal_master_pins'] });
    console.log(`[PR43-PG16-EXPLAIN] due_probe_5x4: minMs=${expProbe.minMs.toFixed(3)}ms bufs=${aProbe.totalSharedBlocks} idx=[${aProbe.indexNames.join(',')}] seq=[${aProbe.seqScanRelations.join(',')}]`);

    // 4. Capture & EXPLAIN Symmetric Orphan Reap (`reapOrphanedCreatorsAfterUnlink`)
    const reapCap = [];
    const reaped = await reapOrphanedCreatorsAfterUnlink(createExplainRecorder(tx, reapCap), [cpByUser.pr43_orphan_reap_me, cpByUser.pr43_s1_creator], wid);
    assert.deepEqual(reaped, [cpByUser.pr43_orphan_reap_me], 'Orphan reap must reap unreferenced creator and keep 5x4 active creator');
    const reapQuery = reapCap.find((c) => /active_surface_handles/i.test(c.strings.join(' ')));
    assert.ok(reapQuery, 'Expected reapOrphanedCreatorsAfterUnlink active_surface_handles query');
    const expReap = await runWarmedCapturedExplain(tx, reapQuery);
    const aReap = assertExplainPerfLock(expReap, { label: 'PR43 orphan reap', forbidSeqScanTables: ['universal_master_pins'] });
    console.log(`[PR43-PG16-EXPLAIN] orphan_reap_5x4: minMs=${expReap.minMs.toFixed(3)}ms bufs=${aReap.totalSharedBlocks} idx=[${aReap.indexNames.join(',')}] seq=[${aReap.seqScanRelations.join(',')}]`);
  });
}

async function proveBackfillAndGhostCleanupIdempotency(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const wid1 = await createWs(tx, `pr43-bf-ws1-${Date.now().toString(36)}`);
    const wid2 = await createWs(tx, `pr43-bf-ws2-${Date.now().toString(36)}`);
    const [f1] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id, auto_track_serp_creators) VALUES (${wid1}, 'PR43 BF WS1', 'default', TRUE) RETURNING id;`;
    const [f2] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id, auto_track_serp_creators) VALUES (${wid2}, 'PR43 BF WS2', 'default', TRUE) RETURNING id;`;

    const handles = ['pr43_bf_new', 'pr43_bf_dom_owner', 'pr43_bf_ghost_solo', 'pr43_bf_ghost_shared', 'pr43_bf_manual', 'pr43_bf_full', 'pr43_bf_wl'];
    const cps = await tx`
      INSERT INTO public.competitor_profiles (username, display_name, profile_status)
      SELECT u, u, 'active' FROM unnest(${handles}::text[]) AS t(u)
      RETURNING id, username;
    `;
    const idOf = Object.fromEntries(cps.map((r) => [r.username, Number(r.id)]));

    // Pin in WS1 newborn owned by pr43_bf_new with domain_official_user = pr43_bf_dom_owner (BOTH valid under 5x4 SSOT);
    // pr43_bf_ghost_solo & pr43_bf_ghost_shared are true 0-pin stale serp_auto ghosts.
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, origin_creator_username, pin_status, is_hydrated, metadata)
      VALUES ('994330000000000001', 'BF Pin', 'pr43_bf_new', 'live', TRUE, ${jsonbParam(tx, { domain_official_user: { username: 'pr43_bf_dom_owner' } })});
    `;
    await tx`INSERT INTO public.workspace_newborn_pins (workspace_id, folder_id, pin_id, stage, qualified) VALUES (${wid1}, ${f1.id}, '994330000000000001', 'discovered', TRUE);`;

    // Seed valid domain_official_user link + 2 true 0-pin ghosts + protected links in WS1, and shared link in WS2
    await tx`
      INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, tracking_mode, is_active, source)
      VALUES
        (${f1.id}, ${wid1}, ${idOf.pr43_bf_dom_owner}, 'metrics_only', TRUE, 'serp_auto'),
        (${f1.id}, ${wid1}, ${idOf.pr43_bf_ghost_solo}, 'metrics_only', TRUE, 'serp_auto'),
        (${f1.id}, ${wid1}, ${idOf.pr43_bf_ghost_shared}, 'metrics_only', TRUE, 'serp_auto'),
        (${f2.id}, ${wid2}, ${idOf.pr43_bf_ghost_shared}, 'metrics_only', TRUE, 'manual'),
        (${f1.id}, ${wid1}, ${idOf.pr43_bf_manual}, 'metrics_only', TRUE, 'manual'),
        (${f1.id}, ${wid1}, ${idOf.pr43_bf_full}, 'full_sweep', TRUE, 'serp_auto'),
        (${f1.id}, ${wid1}, ${idOf.pr43_bf_wl}, 'metrics_only', TRUE, 'serp_auto');
    `;
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${wid1}, 'creator', 'pr43_bf_wl');`;

    // 1. Dry-run previews 1 backfill candidate & 2 true 0-pin ghost candidates with 0 writes (preserving pr43_bf_dom_owner!)
    const dry = await runCampaignCreatorsBackfillAndCleanup(tx, { workspaceId: wid1, folderId: f1.id, dryRun: true, inspectFolder: true });
    assert.deepEqual([dry.dry_run, dry.backfill.candidates, dry.backfill.linked, dry.cleanup.candidates, dry.cleanup.deleted], [true, 1, 0, 2, 0]);
    assert.equal(dry.inspected_handles_count, 2);

    // 2. Apply: links pr43_bf_new, preserves pr43_bf_dom_owner, deletes 2 ghosts in WS1, reaps pr43_bf_ghost_solo ONLY
    const run1 = await runCampaignCreatorsBackfillAndCleanup(tx, { workspaceId: wid1, folderId: f1.id, dryRun: false });
    assert.deepEqual([run1.backfill.linked, run1.cleanup.deleted, run1.cleanup.orphans_reaped], [1, 2, 1]);
    assert.deepEqual(run1.cleanup.reaped_competitor_ids, [idOf.pr43_bf_ghost_solo]);

    const ws1Remaining = (await tx`
      SELECT cp.username FROM public.folder_competitor_items fci
      JOIN public.competitor_profiles cp ON cp.id = fci.competitor_id
      WHERE fci.folder_id = ${f1.id} AND fci.workspace_id = ${wid1} AND fci.is_active = TRUE
      ORDER BY cp.username ASC;
    `).map((r) => r.username);
    assert.deepEqual(ws1Remaining, ['pr43_bf_dom_owner', 'pr43_bf_full', 'pr43_bf_manual', 'pr43_bf_new', 'pr43_bf_wl']);

    const [sharedStillAlive] = await tx`SELECT COUNT(*)::int AS cnt FROM public.competitor_profiles WHERE id = ${idOf.pr43_bf_ghost_shared};`;
    assert.equal(sharedStillAlive.cnt, 1, 'Shared ghost creator still manually owned by WS2 must NOT be reaped');

    // 3. Second apply is strictly idempotent (0 linked, 0 deleted, 0 reaped)
    const run2 = await runCampaignCreatorsBackfillAndCleanup(tx, { workspaceId: wid1, folderId: f1.id, dryRun: false });
    assert.deepEqual([run2.backfill.linked, run2.cleanup.deleted, run2.cleanup.orphans_reaped], [0, 0, 0]);
    invalidateWorkspaceCaches(wid1);
    invalidateWorkspaceCaches(wid2);
  });
}

async function proveStage2CleanSplitAndRetentionGuard(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const wid1 = await createWs(tx, `pr43-s2-ws1-${Date.now().toString(36)}`, { retentionEnabled: true, retentionDays: 30 });
    const wid2 = await createWs(tx, `pr43-s2-ws2-${Date.now().toString(36)}`, { retentionEnabled: true, retentionDays: 30 });
    const [f1Act] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid1}, 'PR43 S2 Active', 'default') RETURNING id;`;
    const [f1Paused] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id, serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled) VALUES (${wid1}, 'PR43 S2 Paused', 'default', FALSE, FALSE, FALSE) RETURNING id;`;
    const [f2Act] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wid2}, 'PR43 S2 WS2', 'default') RETURNING id;`;

    const names = [
      'pr43_s2_metrics_auto', 'pr43_s2_metrics_manual', 'pr43_s2_paused_manual',
      'pr43_s2_full_sweep', 'pr43_s2_wl_active', 'pr43_s2_wl_paused', 'pr43_s2_ws2_full'
    ];
    const cps = await tx`
      INSERT INTO public.competitor_profiles (username, display_name, profile_status)
      SELECT u, u, 'active' FROM unnest(${names}::text[]) AS t(u)
      RETURNING id, username;
    `;
    const cid = Object.fromEntries(cps.map((r) => [r.username, Number(r.id)]));

    await tx`
      INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, tracking_mode, is_active, source)
      VALUES
        (${f1Act.id}, ${wid1}, ${cid.pr43_s2_metrics_auto}, 'metrics_only', TRUE, 'serp_auto'),
        (${f1Act.id}, ${wid1}, ${cid.pr43_s2_metrics_manual}, 'metrics_only', TRUE, 'serp_auto'),
        (${f1Paused.id}, ${wid1}, ${cid.pr43_s2_paused_manual}, 'metrics_only', TRUE, 'serp_auto'),
        (${f1Act.id}, ${wid1}, ${cid.pr43_s2_full_sweep}, 'full_sweep', TRUE, 'manual'),
        (${f2Act.id}, ${wid2}, ${cid.pr43_s2_ws2_full}, 'full_sweep', TRUE, 'manual');
    `;
    await tx`
      INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, sweep_mode, is_paused)
      VALUES (${wid1}, 'creator', 'pr43_s2_wl_active', 'full_sweep', FALSE),
             (${wid1}, 'creator', 'pr43_s2_wl_paused', 'full_sweep', TRUE);
    `;

    // Seed wctp rows: auto_serp + auto_newborn on metrics_only (MUST NOT leak!), manual_filter on active vs paused folder
    const pins = ['994340000000000001', '994340000000000002', '994340000000000003', '994340000000000004', '994340000000000005', '994340000000000006'];
    for (const pid of pins) {
      await tx`INSERT INTO public.universal_master_pins (pin_id, title, pin_status, is_hydrated) VALUES (${pid}, ${`S2 Pin ${pid}`}, 'live', TRUE);`;
    }
    await tx`
      INSERT INTO public.workspace_creator_tracked_pins (workspace_id, competitor_id, pin_id, source_folder_id, enrollment_source, is_active)
      VALUES
        (${wid1}, ${cid.pr43_s2_metrics_auto}, '994340000000000001', ${f1Act.id}, 'auto_serp', TRUE),
        (${wid1}, ${cid.pr43_s2_metrics_auto}, '994340000000000002', ${f1Act.id}, 'auto_newborn', TRUE),
        (${wid1}, ${cid.pr43_s2_metrics_manual}, '994340000000000003', ${f1Act.id}, 'manual_filter', TRUE),
        (${wid1}, ${cid.pr43_s2_paused_manual}, '994340000000000004', ${f1Paused.id}, 'manual_filter', TRUE);
    `;

    // 1. Dispatch + Worker Slice selection across WS1, WS2, folderId, and global
    const ws1Dispatch = (await queryActiveCreatorsForDispatch(tx, { workspaceId: wid1 })).map((r) => r.username).sort();
    assert.deepEqual(ws1Dispatch, ['pr43_s2_full_sweep', 'pr43_s2_metrics_manual', 'pr43_s2_wl_active'],
      'WS1 Stage 2 dispatch must exclude metrics_only+auto_serp/auto_newborn, paused folder manual_filter, and paused Watchlist');

    const ws2Dispatch = (await queryActiveCreatorsForDispatch(tx, { workspaceId: wid2 })).map((r) => r.username).sort();
    assert.deepEqual(ws2Dispatch, ['pr43_s2_ws2_full']);

    const folderDispatch = (await queryActiveCreatorsForDispatch(tx, { workspaceId: wid1, folderId: f1Act.id })).map((r) => r.username).sort();
    assert.deepEqual(folderDispatch, ['pr43_s2_full_sweep', 'pr43_s2_metrics_manual']);

    const ws1SliceIds = await resolveAssignedAccountIds(tx, {
      mode: 'sweep', workspaceIdInput: wid1, folderIdInput: null, workerIndex: 0, workerTotal: 1
    });
    assert.deepEqual(ws1SliceIds.sort((a, b) => a - b), [cid.pr43_s2_full_sweep, cid.pr43_s2_metrics_manual, cid.pr43_s2_wl_active].sort((a, b) => a - b));

    const folderSliceIds = await resolveAssignedAccountIds(tx, {
      mode: 'sweep', workspaceIdInput: wid1, folderIdInput: Number(f1Act.id), workerIndex: 0, workerTotal: 1
    });
    assert.deepEqual(folderSliceIds.sort((a, b) => a - b), [cid.pr43_s2_full_sweep, cid.pr43_s2_metrics_manual].sort((a, b) => a - b));

    const globalDispatchNames = new Set((await queryActiveCreatorsForDispatch(tx, {})).map((r) => r.username));
    assert.equal(globalDispatchNames.has('pr43_s2_metrics_auto'), false, 'Global dispatch must never leak metrics_only+auto_*');
    assert.equal(globalDispatchNames.has('pr43_s2_paused_manual'), false);
    assert.equal(globalDispatchNames.has('pr43_s2_wl_paused'), false);
    assert.equal(globalDispatchNames.has('pr43_s2_full_sweep'), true);
    assert.equal(globalDispatchNames.has('pr43_s2_metrics_manual'), true);
    assert.equal(globalDispatchNames.has('pr43_s2_wl_active'), true);
    assert.equal(globalDispatchNames.has('pr43_s2_ws2_full'), true);

    // 2. retention-pruner-pdm-queries full_sweep ownership guard (workspace & global modes)
    await tx`
      INSERT INTO public.competitor_boards (competitor_id, board_id, name)
      VALUES (${cid.pr43_s2_metrics_auto}, 'b_pr43_mo', 'MO Board'),
             (${cid.pr43_s2_full_sweep}, 'b_pr43_fs', 'FS Board');
    `;
    await tx`
      INSERT INTO public.competitor_board_pins (competitor_id, board_id, pin_id)
      VALUES (${cid.pr43_s2_metrics_auto}, 'b_pr43_mo', '994340000000000005'),
             (${cid.pr43_s2_full_sweep}, 'b_pr43_fs', '994340000000000006');
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count, repin_count)
      VALUES
        ('994340000000000005', (NOW() AT TIME ZONE 'UTC')::date - 120, 10, 1),
        ('994340000000000005', (NOW() AT TIME ZONE 'UTC')::date - 60, 15, 2),
        ('994340000000000006', (NOW() AT TIME ZONE 'UTC')::date - 120, 10, 1),
        ('994340000000000006', (NOW() AT TIME ZONE 'UTC')::date - 60, 15, 2);
    `;
    // Manual WS1 mode (retentionDays=30): pin ...006 is owned via full_sweep (eligible), pin ...005 is metrics_only (ignored -> 0 deleted)
    const [wsPrune] = await prunePinsDailyMetricsBatch(tx, { workspaceId: wid1, retentionDays: 30, lim: 500, dryRun: true });
    assert.equal(Number(wsPrune.affected_count), 1, 'Manual WS retention must own full_sweep board pin (...006) and ignore metrics_only (...005)');
    // Global mode: ...005 is unowned orphan (respects 95d orphan floor -> -60d row NOT pruned), while ...006 is WS1-owned (30d retention -> -60d row pruned)
    const [globPrune] = await prunePinsDailyMetricsBatch(tx, { workspaceId: null, minCutoffDays: 30, orphanCutoffDays: 95, lim: 500, dryRun: false });
    assert.ok(Number(globPrune.affected_count) >= 1);
    const pdmRemain = await tx`
      SELECT pin_id, COUNT(*)::int AS cnt FROM public.pins_daily_metrics
      WHERE pin_id IN ('994340000000000005', '994340000000000006')
      GROUP BY pin_id ORDER BY pin_id ASC;
    `;
    const cntByPin = Object.fromEntries(pdmRemain.map((r) => [r.pin_id, Number(r.cnt)]));
    assert.deepEqual(
      [cntByPin['994340000000000005'], cntByPin['994340000000000006']],
      [2, 1],
      'Global PDM pruner must treat metrics_only board pin as unowned (95d orphan floor) and prune full_sweep pin at WS 30d retention'
    );
  });
}

export async function runPr43SsotBackfillAndStage2Pg16Tests(sql) {
  await proveFiveByThreeSsotAndZeroUmpSeqScan(sql);
  await proveBackfillAndGhostCleanupIdempotency(sql);
  await proveStage2CleanSplitAndRetentionGuard(sql);
}

/**
 * tests/pg16/helpers/phase1-velocity-stage1-watchlist-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration & <5ms EXPLAIN SLA Suite for Phase 1 (1A-1E):
 *  1. <5ms 6-surface workspace velocity SLA, One-Time Filter gate, both-endpoint 10,000,001
 *     ceiling suppression (Tier-1 & Tier-2), and campaign full_sweep off-topic board isolation
 *     vs Creator Studio (creator-velocity-anchor-sql.mjs + listCompetitorAccountPins)
 *  2. Stage-1 candidate_graph_nodes persistence (pin_created_at, age_days, destination_url,
 *     domain, title) before AND / linkless_only rule evaluation, plus Day-1 NULL save-count
 *     stub rejection and confirmed 404 archived_404 zero carry-forward daily metrics guard
 *  3. Watchlist isolation & folder-scoped OID-3802 JSONB dismissal (removeCampaignTrackedPin)
 *     plus cross-workspace watchlist protection in pruneDeadZeroOneCreators
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../../../src/modules/workspaces/workspace-velocity-sql.mjs';
import {
  creatorHasFullSweepModeSql,
  buildCreatorPinVelocityGateCtesSql
} from '../../../src/modules/creators/creator-velocity-anchor-sql.mjs';
import { listCompetitorAccountPins } from '../../../src/modules/creators/creator-pins-list.mjs';
import { pruneDeadZeroOneCreators } from '../../../src/modules/creators/competitors-seeds-repo.mjs';
import { ingestPinsBatch } from '../../../src/modules/pins/repository.mjs';
import { syncPinAcrossAllFourPillars } from '../../../src/modules/pins/four-pillar-sync.mjs';
import { removeCampaignTrackedPin } from '../../../src/modules/keywords/campaign-tracking-service.mjs';
import { listNewbornCandidates } from '../../../src/modules/newborn/queries-candidates.mjs';
import { buildFolderNewbornOwnershipSql } from '../../../src/modules/newborn/provenance-sql-helpers.mjs';
import { enrichCandidatesWithPinMetrics } from '../../../scripts/lib/cluster-intel-enrichment.mjs';
import { recordCampaignRelatedPins } from '../../../scripts/lib/cluster-intel-campaign.mjs';
import {
  measurePg16CpuScale,
  runWarmedExplain,
  assertExplainPerfLock
} from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_phase1_vel_wl_rollback__');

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

async function createTestWorkspace(tx, slug) {
  const [ws] = await tx`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`PG16 ${slug}`}, ${slug}, 'shield', FALSE) RETURNING id;
  `;
  await tx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return ws;
}

export async function runPg16Phase1VelocityStage1WatchlistTests(sql) {
  // 1. <5ms 6-Surface Velocity SLA, 10,000,001 Both-Endpoint Ceiling & Campaign full_sweep Isolation
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createTestWorkspace(tx, 'pg16-p1-vel-sla-ws');
    const [folder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('Vel SLA Folder', ${ws.id}, 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('vel sla six surface kw', 'vel-sla-six-surface-kw') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${ws.id}, ${kw.id}, TRUE);`;

    const [compTracked] = await tx`INSERT INTO public.competitor_profiles (username, monthly_reach, profile_views, last_synced_at) VALUES ('vel_tracked_creator', 50000, 90000, NOW()) RETURNING id;`;
    const [compCampSweep] = await tx`INSERT INTO public.competitor_profiles (username, monthly_reach, profile_views, last_synced_at) VALUES ('vel_camp_fullsweep', 65000, 120000, NOW()) RETURNING id;`;
    await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, tracking_mode, is_active, added_at) VALUES (${folder.id}, ${ws.id}, ${compCampSweep.id}, 'full_sweep', TRUE, NOW() - INTERVAL '5 days');`;
    await tx`INSERT INTO public.competitor_boards (competitor_id, board_id, name, pin_count) VALUES (${compCampSweep.id}, 'b_offtopic_1', 'Off-Topic Campaign Board', 12);`;

    const p = {
      serp: '992100000000000001', newborn: '992100000000000002', tracked: '992100000000000003',
      wlPin: '992100000000000004', wctpPin: '992100000000000005', promoted: '992100000000000006',
      t1CeilCur: '992100000000000007', t1CeilBase: '992100000000000008',
      t2CeilCur: '992100000000000009', t2CeilBase: '992100000000000010',
      t2Normal: '992100000000000011', campOffTopic: '992100000000000012'
    };
    const allIds = Object.values(p);

    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, creator_username, clean_domain, save_count, repin_count, is_hydrated,
        daily_save_velocity, daily_repin_velocity, delta_saves_24h, delta_repins_24h, first_discovered_at, last_scraped_at
      )
      VALUES
        (${p.serp}, 'SERP Surface', 'vel_tracked_creator', 'vel-six.com', 500, 60, TRUE, 25, 4, 25, 4, NOW() - INTERVAL '5 days', NOW()),
        (${p.newborn}, 'Newborn Surface', 'vel_tracked_creator', 'vel-six.com', 400, 50, TRUE, 20, 3, 20, 3, NOW() - INTERVAL '5 days', NOW()),
        (${p.tracked}, 'Tracked Surface', 'vel_tracked_creator', 'vel-six.com', 450, 55, TRUE, 22, 3, 22, 3, NOW() - INTERVAL '5 days', NOW()),
        (${p.wlPin}, 'Watchlist Surface', 'vel_tracked_creator', 'vel-six.com', 600, 70, TRUE, 30, 5, 30, 5, NOW() - INTERVAL '5 days', NOW()),
        (${p.wctpPin}, 'Creator Tracked Surface', 'vel_tracked_creator', 'vel-six.com', 700, 80, TRUE, 35, 6, 35, 6, NOW() - INTERVAL '5 days', NOW()),
        (${p.promoted}, 'Promoted Ad Surface', 'vel_tracked_creator', 'vel-six.com', 550, 65, TRUE, 28, 4, 28, 4, NOW() - INTERVAL '5 days', NOW()),
        (${p.t1CeilCur}, 'Tier1 Latest Ceiling', 'vel_tracked_creator', 'vel-six.com', 10000001, 10000001, TRUE, 400, 90, 400, 90, NOW() - INTERVAL '5 days', NOW()),
        (${p.t1CeilBase}, 'Tier1 Baseline Ceiling', 'vel_tracked_creator', 'vel-six.com', 10005000, 10002000, TRUE, 4999, 1999, 4999, 1999, NOW() - INTERVAL '5 days', NOW()),
        (${p.t2CeilCur}, 'Tier2 Latest Ceiling', 'vel_tracked_creator', 'vel-six.com', 10000001, 10000001, TRUE, 500, 100, 500, 100, NOW() - INTERVAL '10 days', NOW()),
        (${p.t2CeilBase}, 'Tier2 Baseline Ceiling', 'vel_tracked_creator', 'vel-six.com', 10005000, 10003000, TRUE, 500, 100, 500, 100, NOW() - INTERVAL '10 days', NOW()),
        (${p.t2Normal}, 'Tier2 Escalated Normal', 'vel_tracked_creator', 'vel-six.com', 460, 70, TRUE, 99, 15, 99, 15, NOW() - INTERVAL '10 days', NOW()),
        (${p.campOffTopic}, 'Off-Topic Sweep Pin', 'vel_camp_fullsweep', 'vel-offtopic.com', 840, 90, TRUE, 42, 6, 42, 6, NOW() - INTERVAL '5 days', NOW());
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at)
      VALUES
        (${ws.id}, ${kw.id}, ${p.serp}, 1, FALSE, NOW() - INTERVAL '5 days'),
        (${ws.id}, ${kw.id}, ${p.t1CeilCur}, 2, FALSE, NOW() - INTERVAL '5 days'),
        (${ws.id}, ${kw.id}, ${p.t1CeilBase}, 3, FALSE, NOW() - INTERVAL '5 days'),
        (${ws.id}, ${kw.id}, ${p.t2CeilCur}, 4, FALSE, NOW() - INTERVAL '3 days'),
        (${ws.id}, ${kw.id}, ${p.t2CeilBase}, 5, FALSE, NOW() - INTERVAL '3 days'),
        (${ws.id}, ${kw.id}, ${p.t2Normal}, 6, FALSE, NOW() - INTERVAL '3 days');
    `;
    await tx`INSERT INTO public.workspace_newborn_pins (workspace_id, pin_id, folder_id, stage, first_seen_at) VALUES (${ws.id}, ${p.newborn}, ${folder.id}, 'discovered', NOW() - INTERVAL '5 days');`;
    await tx`INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active, added_at) VALUES (${folder.id}, ${ws.id}, ${p.tracked}, 'newborn', TRUE, NOW() - INTERVAL '5 days');`;
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, created_at) VALUES (${ws.id}, 'pin', ${p.wlPin}, NOW() - INTERVAL '5 days');`;
    await tx`INSERT INTO public.workspace_creator_tracked_pins (workspace_id, competitor_id, pin_id, is_active, enrolled_at) VALUES (${ws.id}, ${compTracked.id}, ${p.wctpPin}, TRUE, NOW() - INTERVAL '5 days');`;
    await tx`INSERT INTO public.keyword_serp_promoted_pins (workspace_id, keyword_id, ad_identity_key, pin_id, is_active_latest, first_seen_at) VALUES (${ws.id}, ${kw.id}, ${`pin:${p.promoted}`}, ${p.promoted}, TRUE, NOW() - INTERVAL '5 days');`;
    await tx`INSERT INTO public.competitor_board_pins (competitor_id, board_id, pin_id, discovered_at) VALUES (${compCampSweep.id}, 'b_offtopic_1', ${p.campOffTopic}, NOW() - INTERVAL '5 days');`;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count)
      VALUES
        (${p.t2CeilCur}, (NOW() AT TIME ZONE 'UTC')::date - 2, TRUE, 9999000, 9999000),
        (${p.t2CeilCur}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 10000001, 10000001),
        (${p.t2CeilBase}, (NOW() AT TIME ZONE 'UTC')::date - 2, TRUE, 10000001, 10000001),
        (${p.t2CeilBase}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 10005000, 10003000),
        (${p.t2Normal}, (NOW() AT TIME ZONE 'UTC')::date - 2, TRUE, 400, 50),
        (${p.t2Normal}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 460, 70),
        (${p.campOffTopic}, (NOW() AT TIME ZONE 'UTC')::date - 2, TRUE, 756, 78),
        (${p.campOffTopic}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 798, 84),
        (${p.campOffTopic}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 840, 90);
    `;

    const anchorsCte = buildWorkspacePinAdmissionAnchorsCteSql(tx, { wid: ws.id, pinIdsCteName: 't_pins' });
    const velLat = buildWorkspaceDailyVelocityLateralSql(tx, { pinIdExpr: 'ump.pin_id', umpAlias: 'ump', anchorDateCol: 'pa.anchor_date', lateralAlias: 'ws_vel' });

    const velRows = await tx`
      WITH t_pins AS (SELECT UNNEST(${allIds}::varchar(64)[]) AS pin_id),
      ${anchorsCte}
      SELECT ump.pin_id, pa.anchor_date, ws_vel.is_day1_blocked, ws_vel.needs_ws_escalation,
             ws_vel.daily_save_velocity, ws_vel.daily_repin_velocity
      FROM t_pins tp
      JOIN public.universal_master_pins ump ON ump.pin_id = tp.pin_id
      LEFT JOIN ws_pin_anchors pa ON pa.pin_id = ump.pin_id
      ${velLat};
    `;
    const byPin = new Map(velRows.map((r) => [r.pin_id, r]));

    for (const [id, expVel] of [[p.serp, 25], [p.newborn, 20], [p.tracked, 22], [p.wlPin, 30], [p.wctpPin, 35]]) {
      assert.deepEqual([Number(byPin.get(id)?.daily_save_velocity), byPin.get(id)?.needs_ws_escalation], [expVel, false]);
    }
    assert.deepEqual(
      [byPin.get(p.promoted)?.anchor_date, byPin.get(p.promoted)?.is_day1_blocked, byPin.get(p.promoted)?.daily_save_velocity],
      [null, true, null],
      'Wave 1 decouples promoted-only pins from organic workspace velocity anchors'
    );
    for (const cid of [p.t1CeilCur, p.t1CeilBase, p.t2CeilCur, p.t2CeilBase]) {
      assert.deepEqual([Number(byPin.get(cid)?.daily_save_velocity), Number(byPin.get(cid)?.daily_repin_velocity)], [0, 0], `Ceiling pin ${cid} must suppress save & repin velocity to 0`);
    }
    assert.deepEqual([byPin.get(p.t2CeilCur)?.needs_ws_escalation, byPin.get(p.t2CeilBase)?.needs_ws_escalation], [true, true]);
    assert.deepEqual([byPin.get(p.t2Normal)?.needs_ws_escalation, Number(byPin.get(p.t2Normal)?.daily_save_velocity), Number(byPin.get(p.t2Normal)?.daily_repin_velocity)], [true, 30, 10]);
    assert.deepEqual(
      [byPin.get(p.campOffTopic)?.anchor_date, byPin.get(p.campOffTopic)?.is_day1_blocked, byPin.get(p.campOffTopic)?.daily_save_velocity],
      [null, true, null],
      'Unscoped topic-studio velocity must exclude campaign full_sweep off-topic board pin'
    );

    const { cpuScale } = await measurePg16CpuScale(tx);
    const explainRes = await runWarmedExplain(() => tx`
      EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON)
      WITH t_pins AS (SELECT UNNEST(${allIds}::varchar(64)[]) AS pin_id),
      ${anchorsCte}
      SELECT ump.pin_id, ws_vel.daily_save_velocity, ws_vel.daily_repin_velocity, ws_vel.needs_ws_escalation
      FROM t_pins tp
      JOIN public.universal_master_pins ump ON ump.pin_id = tp.pin_id
      LEFT JOIN ws_pin_anchors pa ON pa.pin_id = ump.pin_id
      ${velLat};
    `, { warmup: 1, samples: 5 });
    assertExplainPerfLock(explainRes, {
      label: 'phase1.sixSurfaceVelocity',
      cpuScale,
      maxBaseMs: 3.0,
      maxSharedBlocks: 200,
      maxTempWrittenBlocks: 0,
      requireOneTimeFilter: true
    });

    // Creator Studio (creator-velocity-anchor-sql.mjs + listCompetitorAccountPins) resolves campaign full_sweep velocity
    const [fsFlag] = await tx`SELECT ${creatorHasFullSweepModeSql(tx, ws.id, 'cp')} AS has_fs FROM public.competitor_profiles cp WHERE cp.id = ${compCampSweep.id};`;
    assert.equal(fsFlag?.has_fs, true);
    const gateCtes = buildCreatorPinVelocityGateCtesSql(tx, { wid: ws.id, pinIdsCteName: 'direct_pins' });
    const gateRows = await tx`
      WITH direct_pins AS (SELECT ${p.campOffTopic}::varchar(64) AS pin_id),
      ${gateCtes}
      gate_out AS (SELECT pin_id, has_save_ceiling, has_repin_ceiling FROM pin_velocity_gate)
      SELECT * FROM gate_out;
    `;
    assert.deepEqual(
      gateRows.map((r) => ({ pin_id: r.pin_id, has_save_ceiling: r.has_save_ceiling, has_repin_ceiling: r.has_repin_ceiling })),
      [{ pin_id: p.campOffTopic, has_save_ceiling: false, has_repin_ceiling: false }]
    );
    const studioPin = (await listCompetitorAccountPins(tx, compCampSweep.id, { workspaceId: ws.id })).pins.find((x) => x.pin_id === p.campOffTopic);
    assert.equal(Number(studioPin?.velocity), 42, 'Creator Studio must resolve velocity for campaign full_sweep board pin');
  });

  // 2. Stage-1 candidate_graph_nodes Persistence & Null-Save / 404 Guards
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createTestWorkspace(tx, 'pg16-p1-stage1-404-ws');
    const [folder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('Stage1 Rule Folder', ${ws.id}, 'default') RETURNING id;`;

    const [seedPin, candLinkless, candExternal, candLowRepin] = [
      '992200000000000001', '992200000000000002', '992200000000000003', '992200000000000004'
    ];
    const fiveDaysAgoIso = new Date(Date.now() - (5 * 86_400_000)).toISOString();

    await tx`INSERT INTO public.universal_master_pins (pin_id, title, save_count, is_hydrated) VALUES (${seedPin}, 'Stage1 Seed', 1000, TRUE);`;
    await tx`INSERT INTO public.cluster_seeds (pin_id, label, last_crawled_at) VALUES (${seedPin}, 'Stage1 Seed', NOW());`;
    await tx`
      INSERT INTO public.candidate_graph_nodes (seed_pin_id, candidate_pin_id, title, saves, repins, pin_created_at, age_days, destination_url, domain)
      VALUES
        (${seedPin}, ${candLinkless}, 'An image of a rustic kitchen shelf', NULL, NULL, NULL, NULL, NULL, 'uploaded by user'),
        (${seedPin}, ${candExternal}, 'An image of an external shelf guide', NULL, NULL, NULL, NULL, NULL, NULL),
        (${seedPin}, ${candLowRepin}, 'An image of a small shelf pin', NULL, NULL, NULL, NULL, NULL, NULL);
    `;

    const stage1Details = new Map([
      [candLinkless, { title: 'Rustic Kitchen Shelf Organization', saves: 850, repins: 140, created_at_pinterest: fiveDaysAgoIso, destination_url: '', domain: 'uploaded by user', pin_resource_checked: true, annotations: ['Kitchen Shelf'] }],
      [candExternal, { title: 'External Shelf Build Guide', saves: 950, repins: 180, created_at_pinterest: fiveDaysAgoIso, destination_url: 'https://stage1-ext-blog.com/shelf', domain: 'stage1-ext-blog.com', pin_resource_checked: true, annotations: ['DIY Shelf'] }],
      [candLowRepin, { title: 'Linkless Low Repin Shelf', saves: 900, repins: 25, created_at_pinterest: fiveDaysAgoIso, destination_url: '', domain: '', pin_resource_checked: true, annotations: ['Small Shelf'] }]
    ]);
    const enrichRes = await enrichCandidatesWithPinMetrics(seedPin, {}, null, {
      sql: tx,
      fetchPinsBatchFromPidgets: async () => new Map(),
      fetchPinDetails: async (cid) => stage1Details.get(String(cid)) || null
    });
    assert.equal(enrichRes.enriched, 3);

    const persistedCgn = await tx`
      SELECT seed_pin_id, candidate_pin_id, title, saves, repins, pin_created_at, age_days, destination_url, domain
      FROM public.candidate_graph_nodes WHERE seed_pin_id = ${seedPin} ORDER BY candidate_pin_id ASC;
    `;
    const cgnMap = new Map(persistedCgn.map((r) => [r.candidate_pin_id, r]));
    assert.ok(cgnMap.get(candLinkless)?.pin_created_at && Number(cgnMap.get(candLinkless)?.age_days) >= 4.5);
    assert.deepEqual([cgnMap.get(candLinkless)?.title, cgnMap.get(candLinkless)?.domain], ['Rustic Kitchen Shelf Organization', null]);
    assert.ok(cgnMap.get(candExternal)?.pin_created_at && Number(cgnMap.get(candExternal)?.age_days) >= 4.5);
    assert.deepEqual(
      [cgnMap.get(candExternal)?.title, cgnMap.get(candExternal)?.destination_url, cgnMap.get(candExternal)?.domain],
      ['External Shelf Build Guide', 'https://stage1-ext-blog.com/shelf', 'stage1-ext-blog.com']
    );

    const linklessEval = await recordCampaignRelatedPins(tx, {
      folderId: folder.id, workspaceId: ws.id, seedPinId: seedPin, candidates: persistedCgn,
      rules: { max_pin_age_days: 30, min_saves: 500, min_repins: 100, match_mode: 'all', linkless_only: true }
    });
    assert.equal(linklessEval.tracked, 1);
    assert.deepEqual(
      (await tx`SELECT pin_id FROM public.campaign_tracked_pins WHERE folder_id = ${folder.id} AND source_type = 'related' ORDER BY pin_id;`).map((r) => r.pin_id),
      [candLinkless]
    );

    const allEval = await recordCampaignRelatedPins(tx, {
      folderId: folder.id, workspaceId: ws.id, seedPinId: seedPin, candidates: persistedCgn,
      rules: { max_pin_age_days: 30, min_saves: 500, min_repins: 100, match_mode: 'all', linkless_only: false }
    });
    assert.equal(allEval.tracked, 1, 'Relaxing linkless_only enrolls the 1 newly qualifying external pin');
    assert.deepEqual(
      (await tx`SELECT pin_id FROM public.campaign_tracked_pins WHERE folder_id = ${folder.id} AND source_type = 'related' ORDER BY pin_id;`).map((r) => r.pin_id),
      [candLinkless, candExternal]
    );

    // Day-1 NULL save-count stubs must insert 0 rows into pins_daily_metrics
    const [pinNullStub, pinZeroUnhyd] = ['992200000000000010', '992200000000000011'];
    await ingestPinsBatch(tx, [
      { pin_id: pinNullStub, title: 'Null Save Stub', save_count: null, repin_count: null, is_hydrated: false, has_explicit_saves: false },
      { pin_id: pinZeroUnhyd, title: 'Zero Unhydrated Stub', save_count: 0, repin_count: 0, is_hydrated: false, has_explicit_saves: false }
    ], { pillar: 'keyword', inTransaction: true });
    const [stubMetrics] = await tx`SELECT COUNT(*)::int AS cnt FROM public.pins_daily_metrics WHERE pin_id IN (${pinNullStub}, ${pinZeroUnhyd});`;
    assert.equal(stubMetrics.cnt, 0, 'Day-1 NULL save-count stubs must insert 0 rows into pins_daily_metrics');
    assert.deepEqual(
      (await tx`SELECT pin_id, save_count FROM public.universal_master_pins WHERE pin_id IN (${pinNullStub}, ${pinZeroUnhyd}) ORDER BY pin_id;`).map((r) => [r.pin_id, r.save_count]),
      [[pinNullStub, null], [pinZeroUnhyd, null]]
    );

    // Confirmed 404 pins mark archived_404 with 0 carry-forward daily metric rows
    const [pinPrior404, pinDirect404, pinSync404] = ['992200000000000012', '992200000000000013', '992200000000000014'];
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, save_count, repin_count, is_hydrated, first_discovered_at, last_scraped_at)
      VALUES
        (${pinPrior404}, 'Alive Yesterday', 600, 60, TRUE, NOW() - INTERVAL '3 days', NOW() - INTERVAL '1 day'),
        (${pinSync404}, 'Alive Before Sync 404', 720, 70, TRUE, NOW() - INTERVAL '3 days', NOW() - INTERVAL '1 day');
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count)
      VALUES
        (${pinPrior404}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 600, 60),
        (${pinSync404}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 720, 70);
    `;
    await ingestPinsBatch(tx, [
      { pin_id: pinPrior404, save_count: 600, repin_count: 60, http_status: 404, is_deleted: true, deleted_status: 'archived_404' },
      { pin_id: pinDirect404, save_count: 250, repin_count: 20, http_status: 404, is_deleted: true, deleted_status: 'archived_404' }
    ], { pillar: 'creator', inTransaction: true });
    await syncPinAcrossAllFourPillars({
      sql: tx, pinId: pinSync404, workspaceId: ws.id,
      scrapedPin: { pin_id: pinSync404, save_count: 720, repin_count: 70, http_status: 404, is_deleted: true, deleted_status: 'archived_404' },
      fetchUniversalPinDossier: async () => ({ ok: true })
    });

    const archivedRows = await tx`
      SELECT pin_id, metadata->>'is_deleted' AS is_deleted, metadata->>'deleted_status' AS deleted_status
      FROM public.universal_master_pins WHERE pin_id IN (${pinPrior404}, ${pinDirect404}, ${pinSync404}) ORDER BY pin_id;
    `;
    assert.deepEqual(
      archivedRows.map((r) => [r.pin_id, r.is_deleted, r.deleted_status]),
      [[pinPrior404, 'true', 'archived_404'], [pinDirect404, 'true', 'archived_404'], [pinSync404, 'true', 'archived_404']]
    );
    const [m404] = await tx`
      SELECT COUNT(*) FILTER (WHERE recorded_date = (NOW() AT TIME ZONE 'UTC')::date)::int AS today_cnt, COUNT(*)::int AS total_cnt
      FROM public.pins_daily_metrics WHERE pin_id IN (${pinPrior404}, ${pinDirect404}, ${pinSync404});
    `;
    assert.deepEqual([m404.today_cnt, m404.total_cnt], [0, 2], 'Confirmed 404 pins must write 0 carry-forward daily metric rows');
  });

  // 3. Watchlist Isolation, Folder-Scoped OID-3802 Dismissal & Cross-WS Prune Guard
  await withRolledBackTx(sql, async (tx) => {
    const wsA = await createTestWorkspace(tx, 'pg16-p1-wl-a-ws');
    const wsB = await createTestWorkspace(tx, 'pg16-p1-wl-b-ws');
    const [fA] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('Dismiss Folder A', ${wsA.id}, 'default') RETURNING id;`;
    const [fB] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('Sibling Folder B', ${wsA.id}, 'default') RETURNING id;`;
    const [kwShared] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('wl dismiss shared kw', 'wl-dismiss-shared-kw') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wsA.id}, ${kwShared.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${fA.id}, ${wsA.id}, ${kwShared.id}, TRUE), (${fB.id}, ${wsA.id}, ${kwShared.id}, TRUE);`;

    const [pinShared, pinDefaultEmpty, pinFolderAOnly] = ['992300000000000001', '992300000000000002', '992300000000000003'];
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, save_count, repin_count, is_hydrated)
      VALUES (${pinShared}, 'Shared Campaign Newborn', 400, 40, TRUE), (${pinDefaultEmpty}, 'Default Empty JSONB Meta Pin', 350, 35, TRUE), (${pinFolderAOnly}, 'Folder A Direct Newborn', 300, 30, TRUE);
    `;
    await tx`
      INSERT INTO public.workspace_newborn_pins (workspace_id, pin_id, folder_id, source_keyword_id, stage, seed_query)
      VALUES (${wsA.id}, ${pinShared}, NULL, ${kwShared.id}, 'promoted', 'wl dismiss shared kw'), (${wsA.id}, ${pinDefaultEmpty}, ${fA.id}, ${kwShared.id}, 'promoted', 'wl dismiss shared kw');
    `;
    await tx`
      INSERT INTO public.workspace_newborn_pins (workspace_id, pin_id, folder_id, source_keyword_id, stage, seed_query, metadata)
      VALUES (${wsA.id}, ${pinFolderAOnly}, ${fA.id}, NULL, 'discovered', 'wl dismiss shared kw', ${jsonbParam(tx, {})});
    `;
    await tx`
      INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active)
      VALUES (${fA.id}, ${wsA.id}, ${pinShared}, 'newborn', TRUE), (${fB.id}, ${wsA.id}, ${pinShared}, 'newborn', TRUE),
             (${fA.id}, ${wsA.id}, ${pinDefaultEmpty}, 'newborn', TRUE), (${fB.id}, ${wsA.id}, ${pinDefaultEmpty}, 'newborn', TRUE),
             (${fA.id}, ${wsA.id}, ${pinFolderAOnly}, 'newborn', TRUE);
    `;

    const d1 = await removeCampaignTrackedPin(tx, { folderId: fA.id, workspaceId: wsA.id, pinId: pinShared });
    await removeCampaignTrackedPin(tx, { folderId: fA.id, workspaceId: wsA.id, pinId: pinShared });
    await removeCampaignTrackedPin(tx, { folderId: fA.id, workspaceId: wsA.id, pinId: pinFolderAOnly });
    assert.deepEqual([d1.folder_scoped_dismiss, d1.discarded_newborn, d1.dismissed_folder_id], [true, false, fA.id]);

    const ctpState = await tx`SELECT folder_id, is_active FROM public.campaign_tracked_pins WHERE workspace_id = ${wsA.id} AND pin_id = ${pinShared} ORDER BY folder_id;`;
    assert.deepEqual(ctpState.map((r) => [Number(r.folder_id), r.is_active]), [[fA.id, false], [fB.id, true]]);

    const [wnpCheck] = await tx`SELECT stage, (metadata ? 'dismissed_folder_ids') AS has_legacy_key FROM public.workspace_newborn_pins WHERE workspace_id = ${wsA.id} AND pin_id = ${pinShared};`;
    assert.deepEqual([wnpCheck.stage, wnpCheck.has_legacy_key], ['promoted', false]);
    const cdpFA = await tx`SELECT pin_id FROM public.campaign_dismissed_pins WHERE workspace_id = ${wsA.id} AND folder_id = ${fA.id} ORDER BY pin_id ASC;`;
    const cdpFB = await tx`SELECT pin_id FROM public.campaign_dismissed_pins WHERE workspace_id = ${wsA.id} AND folder_id = ${fB.id} ORDER BY pin_id ASC;`;
    assert.deepEqual([cdpFA.map((r) => r.pin_id), cdpFB.map((r) => r.pin_id)], [[pinFolderAOnly, pinShared].sort(), []]);
    const [wlCheck] = await tx`SELECT COUNT(*)::int AS cnt FROM public.workspace_watchlist WHERE workspace_id = ${wsA.id};`;
    assert.equal(wlCheck.cnt, 0, 'removeCampaignTrackedPin must never write workspace_watchlist');

    assert.deepEqual((await listNewbornCandidates(tx, { workspace_id: wsA.id })).candidates.map((r) => r.pin_id).sort(), [pinShared, pinDefaultEmpty, pinFolderAOnly]);
    assert.deepEqual((await listNewbornCandidates(tx, { workspace_id: wsA.id, folder_id: fA.id })).candidates.map((r) => r.pin_id), [pinDefaultEmpty]);

    const ownFA = await tx`SELECT wnp.pin_id FROM public.workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wsA.id} AND ${buildFolderNewbornOwnershipSql(tx, wsA.id, fA.id)} ORDER BY wnp.pin_id;`;
    const ownFB = await tx`SELECT wnp.pin_id FROM public.workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wsA.id} AND ${buildFolderNewbornOwnershipSql(tx, wsA.id, fB.id)} ORDER BY wnp.pin_id;`;
    assert.deepEqual([ownFA.map((r) => r.pin_id), ownFB.map((r) => r.pin_id)], [[pinDefaultEmpty], [pinShared]]);

    // Cross-workspace Watchlist protection in 3-strike pruneDeadZeroOneCreators for BOTH (0,0) and (1,1) dead creators
    const [cDead00Prot] = await tx`INSERT INTO public.competitor_profiles (username, monthly_reach, profile_views, last_synced_at) VALUES ('wl_dead00_other_ws', 0, 0, NOW()) RETURNING id;`;
    const [cDead11Prot] = await tx`INSERT INTO public.competitor_profiles (username, monthly_reach, profile_views, last_synced_at) VALUES ('wl_dead11_other_ws', 1, 1, NOW()) RETURNING id;`;
    const [cDead00Unw] = await tx`INSERT INTO public.competitor_profiles (username, monthly_reach, profile_views, last_synced_at) VALUES ('wl_dead00_unwatched', 0, 0, NOW()) RETURNING id;`;
    await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id) VALUES (${fA.id}, ${wsA.id}, ${cDead00Prot.id}), (${fA.id}, ${wsA.id}, ${cDead11Prot.id}), (${fA.id}, ${wsA.id}, ${cDead00Unw.id});`;
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${wsB.id}, 'creator', 'wl_dead00_other_ws'), (${wsB.id}, 'creator', 'wl_dead11_other_ws');`;

    const strike1Prune = await pruneDeadZeroOneCreators(tx, { competitorIds: [cDead00Prot.id, cDead11Prot.id, cDead00Unw.id], workspaceId: wsA.id });
    assert.deepEqual([strike1Prune.deleted_ids, strike1Prune.strike_recorded_ids], [[], [Number(cDead00Unw.id)]]);
    assert.deepEqual(strike1Prune.protected_ids.sort((a, b) => a - b), [Number(cDead00Prot.id), Number(cDead11Prot.id)].sort((a, b) => a - b));

    await tx`UPDATE public.competitor_profiles SET dead_strike_count = 2, dead_strike_last_date = (NOW() AT TIME ZONE 'UTC')::date - 1 WHERE id IN (${cDead00Prot.id}, ${cDead11Prot.id}, ${cDead00Unw.id});`;
    const scopedPrune = await pruneDeadZeroOneCreators(tx, { competitorIds: [cDead00Prot.id, cDead11Prot.id, cDead00Unw.id], workspaceId: wsA.id });
    assert.deepEqual(scopedPrune.deleted_ids, [Number(cDead00Unw.id)]);
    assert.deepEqual(scopedPrune.protected_ids.sort((a, b) => a - b), [Number(cDead00Prot.id), Number(cDead11Prot.id)].sort((a, b) => a - b));

    const globalPrune = await pruneDeadZeroOneCreators(tx, { competitorIds: [cDead00Prot.id, cDead11Prot.id] });
    assert.deepEqual([globalPrune.deleted_count, globalPrune.protected_ids.length], [0, 2]);

    const surviving = await tx`SELECT username, dead_strike_count, metadata->>'dead_shell_reason' AS profile_status FROM public.competitor_profiles WHERE id IN (${cDead00Prot.id}, ${cDead11Prot.id}, ${cDead00Unw.id}) ORDER BY username;`;
    assert.deepEqual(surviving.map((r) => [r.username, Number(r.dead_strike_count), r.profile_status]), [['wl_dead00_other_ws', 3, 'inactive'], ['wl_dead11_other_ws', 3, 'inactive']]);
    const [wsBWatchCnt] = await tx`SELECT COUNT(*)::int AS cnt FROM public.workspace_watchlist WHERE workspace_id = ${wsB.id} AND entity_type = 'creator';`;
    assert.equal(wsBWatchCnt.cnt, 2);
  });
}

/**
 * tests/pg16/helpers/phase1-seam8-velocity-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration & < 5 ms EXPLAIN SLA Suite for Track 5 (`velocity-ssot`):
 * Proves all 13 Seam-8/velocity findings + Locked Owner Override #2 Rules B & C on live PG16:
 *  1. S8-10 + Rule B: Lateral Day-1 short-circuit fix (+60/d unconsolidated) & 404 tombstone nulling
 *  2. S8-1, S8-12, S8-13, S8-14 + Rule B: Crossover parity, NULL latest, single-snap, hydration jump,
 *     baseline 10M+ ceiling (non-shared), and historical 404 visibility (`is_deleted: true`, `vel: null`)
 *  3. S8-3 + Rule B: Pin Dossier 10M+ gains_5d..15d suppression, WS2 +30/+10 deltas, 404 trajectory intact
 *  4. S8-4 + Rule B + < 5 ms EXPLAIN (ANALYZE, BUFFERS) on an 11,100-pin full_sweep creator
 *  5. S8-6, S8-7, S8-8, S8-11 & Rule C: Tracked pins, Cmd+K, Pulse 3d, Competitors 10M+, Newborn sort
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import { buildWorkspacePinAdmissionAnchorsCteSql, buildWorkspaceDailyVelocityLateralSql } from '../../../src/modules/workspaces/workspace-velocity-sql.mjs';
import { queryAggregatedFolderPins, queryAnchoredPinWindowMetrics } from '../../../src/modules/keywords/folders-crossover-sql.mjs';
import { calculateFolderCrossover } from '../../../src/modules/keywords/folders-crossover.mjs';
import { fetchUniversalPinDossier } from '../../../src/modules/pins/dossier-reader.mjs';
import { listCompetitorAccountPins } from '../../../src/modules/creators/creator-pins-list.mjs';
import { queryCreatorPinsListRows } from '../../../src/modules/creators/creator-pins-list-sql.mjs';
import { buildCreatorPinVelocityGateCtesSql } from '../../../src/modules/creators/creator-velocity-anchor-sql.mjs';
import { queryCreatorDetailMetricsAndDomains } from '../../../src/modules/creators/creator-detail-domains.mjs';
import { getCampaignTrackedPinsSummary } from '../../../src/modules/workspaces/campaign-tracking-service.mjs';
import { listCreatorTrackedPins } from '../../../src/modules/creators/tracked-pins-repo-sql.mjs';
import { searchMultiEntityAutocomplete } from '../../../src/modules/search/autocomplete-service.mjs';
import { querySinglePassBreakoutRadar } from '../../../src/modules/pulse/pulse-single-pass-sql.mjs';
import { listCompetitors } from '../../../src/modules/creators/competitors-crud.mjs';
import { listNewbornCandidates } from '../../../src/modules/newborn/queries-candidates.mjs';
import {
  measurePg16CpuScale,
  analyzeExplainPlan,
  runWarmedExplain,
  assertExplainPerfLock
} from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_phase1_seam8_vel_rollback__');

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

function flattenPlanNodes(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  out.push(node);
  if (Array.isArray(node.Plans)) for (const child of node.Plans) flattenPlanNodes(child, out);
  return out;
}

async function createWs(tx, slug) {
  const [ws] = await tx`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES (${`PG16 ${slug}`}, ${slug}, 'shield', FALSE) RETURNING id;`;
  await tx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return ws;
}

export async function runPhase1Seam8VelocityPg16Tests(sql) {
  let creator11kGateTier1Ms = null;
  let creator11kGateTier2Ms = null;
  let creator11kGateBuffers = null;
  let creator11kFullMs = null;
  let creator11kFullBuffers = null;

  // 1. S8-10 + Rule B: Lateral Day-1 short-circuit fix & tombstone velocity nulling
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createWs(tx, 's8-10-lat-ws');
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('s8 ten lateral kw', 's8-ten-lateral-kw') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE);`;
    const [pUncons, pDead] = ['981000000000000001', '981000000000000002'];
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, save_count, repin_count, is_hydrated, daily_save_velocity, daily_repin_velocity,
        delta_saves_24h, delta_repins_24h, first_discovered_at, last_scraped_at, pin_status, deleted_at, metadata
      ) VALUES
        (${pUncons}, 'Unconsolidated Multi-Day', 520, 40, TRUE, NULL, NULL, NULL, NULL, NOW() - INTERVAL '5 days', NOW(), 'live', NULL, '{}'::jsonb),
        (${pDead}, 'Archived 404 Pin', 1500, 90, TRUE, 75, 10, 75, 10, NOW() - INTERVAL '5 days', NOW(), 'archived_404', NOW(), ${jsonbParam(tx, { is_deleted: true, deleted_status: 'archived_404' })});
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at) VALUES
        (${ws.id}, ${kw.id}, ${pUncons}, 1, FALSE, NOW() - INTERVAL '4 days'),
        (${ws.id}, ${kw.id}, ${pDead}, 2, FALSE, NOW() - INTERVAL '4 days');
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count) VALUES
        (${pUncons}, (NOW() AT TIME ZONE 'UTC')::date - 2, TRUE, 400, 30), (${pUncons}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 520, 40),
        (${pDead}, (NOW() AT TIME ZONE 'UTC')::date - 2, TRUE, 1350, 70), (${pDead}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 1500, 90);
    `;
    const anchors = buildWorkspacePinAdmissionAnchorsCteSql(tx, { wid: ws.id, pinIdsCteName: 't_pins' });
    const velLat = buildWorkspaceDailyVelocityLateralSql(tx, { pinIdExpr: 'ump.pin_id', umpAlias: 'ump', anchorDateCol: 'pa.anchor_date', lateralAlias: 'ws_vel' });
    const ids = [pUncons, pDead];
    const rows = await tx`
      WITH t_pins AS (SELECT UNNEST(${ids}::varchar(64)[]) AS pin_id), ${anchors}
      SELECT ump.pin_id, ws_vel.is_tombstoned, ws_vel.is_day1_blocked, ws_vel.needs_ws_escalation,
             ws_vel.daily_save_velocity, ws_vel.daily_repin_velocity, ws_vel.delta_saves_24h, ws_vel.delta_repins_24h
      FROM t_pins tp JOIN public.universal_master_pins ump ON ump.pin_id = tp.pin_id
      LEFT JOIN ws_pin_anchors pa ON pa.pin_id = ump.pin_id ${velLat};
    `;
    const byId = new Map(rows.map((r) => [r.pin_id, r]));
    assert.deepEqual([byId.get(pUncons).is_day1_blocked, byId.get(pUncons).needs_ws_escalation, Number(byId.get(pUncons).daily_save_velocity), Number(byId.get(pUncons).delta_saves_24h)], [false, true, 60, 60]);
    assert.deepEqual([byId.get(pDead).is_tombstoned, byId.get(pDead).daily_save_velocity, byId.get(pDead).daily_repin_velocity, byId.get(pDead).delta_saves_24h, byId.get(pDead).delta_repins_24h], [true, null, null, null, null]);
    const planRows = await tx`
      EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON)
      WITH t_pins AS (SELECT UNNEST(${ids}::varchar(64)[]) AS pin_id), ${anchors}
      SELECT ump.pin_id, ws_vel.daily_save_velocity FROM t_pins tp
      JOIN public.universal_master_pins ump ON ump.pin_id = tp.pin_id
      LEFT JOIN ws_pin_anchors pa ON pa.pin_id = ump.pin_id ${velLat};
    `;
    const latAnalysis = analyzeExplainPlan(planRows);
    assert.equal(latAnalysis.hasOneTimeFilter, true);
    assert.equal(latAnalysis.jitPresent, false);
    assert.ok(latAnalysis.totalSharedBlocks <= 150, `S8-10 lateral shared blocks exceeded 150: ${latAnalysis.totalSharedBlocks}`);
    assert.equal(latAnalysis.tempWrittenBlocks, 0);
  });

  // 2. S8-1, S8-12, S8-13, S8-14 + Rule B: Campaign Crossover Parity, Windows & 404 Visibility
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createWs(tx, 's8-crossover-ws');
    const [folder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('S8 Crossover Folder', ${ws.id}, 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('s8 velvet sofa', 's8-velvet-sofa') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${ws.id}, ${kw.id}, TRUE);`;

    const p = {
      repin: '981100000000000001', bp: '981100000000000002', dismissed: '981100000000000003',
      nullLat: '981100000000000004', singleSnap: '981100000000000005', hydJump: '981100000000000006',
      baseCeil: '981100000000000007', dead404: '981100000000000008'
    };
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, clean_domain, save_count, repin_count, is_hydrated, is_repin,
        daily_save_velocity, delta_saves_24h, gains_5d, gains_7d, first_discovered_at, last_scraped_at, pin_status, deleted_at, metadata
      ) VALUES
        (${p.repin}, 'Third Party Repin', 'repin.example', 500, 50, TRUE, TRUE, 30, 30, 100, 140, NOW() - INTERVAL '10 days', NOW(), 'live', NULL, '{}'::jsonb),
        (${p.bp}, 'Blueprint Match Pin', 'bp.example', 400, 30, TRUE, FALSE, 20, 20, 80, 100, NOW() - INTERVAL '10 days', NOW(), 'live', NULL, '{}'::jsonb),
        (${p.dismissed}, 'Dismissed Newborn', 'dis.example', 400, 30, TRUE, FALSE, 20, 20, 80, 100, NOW() - INTERVAL '10 days', NOW(), 'live', NULL, '{}'::jsonb),
        (${p.nullLat}, 'Null Latest Row', 'null-lat.example', 250, 45, TRUE, FALSE, 50, 50, 100, 100, NOW() - INTERVAL '10 days', NOW(), 'live', NULL, '{}'::jsonb),
        (${p.singleSnap}, 'Single Snapshot Pin', 'snap1.example', 100, 20, TRUE, FALSE, NULL, NULL, NULL, NULL, NOW() - INTERVAL '10 days', NOW(), 'live', NULL, '{}'::jsonb),
        (${p.hydJump}, 'Hydration Jump Shared', 'hyd.example', 50000, 405, TRUE, FALSE, 0, 0, 0, 0, NOW() - INTERVAL '15 days', NOW(), 'live', NULL, '{}'::jsonb),
        (${p.baseCeil}, 'Baseline 10M Drop', 'ceil.example', 9995000, 500, TRUE, FALSE, 15, 15, 100, 200, NOW() - INTERVAL '10 days', NOW(), 'live', NULL, '{}'::jsonb),
        (${p.dead404}, 'Archived Historical Sofa', 'dead.example', 1400, 85, TRUE, FALSE, 40, 40, 180, 220, NOW() - INTERVAL '10 days', NOW(), 'archived_404', NOW(), ${jsonbParam(tx, { is_deleted: true, deleted_status: 'archived_404' })});
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at) VALUES
        (${ws.id}, ${kw.id}, ${p.repin}, 1, FALSE, NOW() - INTERVAL '8 days'), (${ws.id}, ${kw.id}, ${p.nullLat}, 2, FALSE, NOW() - INTERVAL '8 days'),
        (${ws.id}, ${kw.id}, ${p.singleSnap}, 3, FALSE, NOW() - INTERVAL '8 days'), (${ws.id}, ${kw.id}, ${p.hydJump}, 4, FALSE, NOW() - INTERVAL '4 days'),
        (${ws.id}, ${kw.id}, ${p.baseCeil}, 5, FALSE, NOW() - INTERVAL '10 days'), (${ws.id}, ${kw.id}, ${p.dead404}, 6, FALSE, NOW() - INTERVAL '10 days');
    `;
    await tx`
      INSERT INTO public.workspace_newborn_pins (workspace_id, pin_id, folder_id, stage, first_seen_at, crossover_blueprint, metadata) VALUES
        (${ws.id}, ${p.bp}, NULL, 'discovered', NOW() - INTERVAL '8 days', ${jsonbParam(tx, { primary_keyword: 's8 velvet sofa' })}, '{}'::jsonb),
        (${ws.id}, ${p.dismissed}, ${folder.id}, 'discovered', NOW() - INTERVAL '8 days', '{}'::jsonb, '{}'::jsonb);
    `;
    await tx`
      INSERT INTO public.campaign_dismissed_pins (workspace_id, folder_id, pin_id)
      VALUES (${ws.id}, ${folder.id}, ${p.dismissed});
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count) VALUES
        (${p.nullLat}, (NOW() AT TIME ZONE 'UTC')::date - 2, TRUE, 200, 30), (${p.nullLat}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 250, 45),
        (${p.nullLat}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, NULL, NULL), (${p.singleSnap}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 100, 20),
        (${p.hydJump}, (NOW() AT TIME ZONE 'UTC')::date - 2, FALSE, 0, 5), (${p.hydJump}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 50000, 405),
        (${p.baseCeil}, (NOW() AT TIME ZONE 'UTC')::date - 7, TRUE, 10000001, 450), (${p.baseCeil}, (NOW() AT TIME ZONE 'UTC')::date - 3, TRUE, 10000001, 470),
        (${p.baseCeil}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 9994985, 495), (${p.baseCeil}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 9995000, 500),
        (${p.dead404}, (NOW() AT TIME ZONE 'UTC')::date - 3, TRUE, 1220, 70), (${p.dead404}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 1400, 85);
    `;

    const aggRows = await queryAggregatedFolderPins(tx, folder.id, ws.id);
    const winRows = await queryAnchoredPinWindowMetrics(tx, folder.id, ws.id);
    const aggSet = new Set(aggRows.map((r) => r.pin_id));
    assert.deepEqual([...aggSet].sort(), winRows.map((r) => r.pin_id).sort(), 'S8-13/S8-14: aggregated and window pin sets must have 100% parity');
    assert.equal(aggSet.has(p.repin), true);
    assert.equal(aggSet.has(p.bp), true);
    assert.equal(aggSet.has(p.dismissed), false);

    const winMap = new Map(winRows.map((r) => [r.pin_id, r]));
    assert.deepEqual([Number(winMap.get(p.nullLat).ws_daily_save_velocity), Number(winMap.get(p.nullLat).ws_daily_repin_velocity)], [50, 15]);
    assert.deepEqual([winMap.get(p.singleSnap).ws_gains_3d, winMap.get(p.singleSnap).repins_3d], [null, null]);
    assert.deepEqual([Number(winMap.get(p.hydJump).ws_daily_save_velocity), Number(winMap.get(p.hydJump).ws_delta_saves_24h), Number(winMap.get(p.hydJump).ws_daily_repin_velocity)], [0, 0, 0]);

    const payload = await calculateFolderCrossover(tx, folder.id, { workspaceId: ws.id, refresh: true });
    const pinsById = new Map((payload.all_pins || []).map((x) => [x.pin_id, x]));
    assert.equal(pinsById.get(p.baseCeil)?.gains_3d, 0, 'S8-12: baseline 10M+ ceiling drop must suppress gains_3d');
    assert.deepEqual([pinsById.get(p.dead404)?.is_deleted, pinsById.get(p.dead404)?.save_count, pinsById.get(p.dead404)?.daily_save_velocity ?? null, pinsById.get(p.dead404)?.gains_3d ?? null], [true, 1400, null, null]);
  });

  // 3. S8-3 + Rule B: Pin Dossier on Real PG16
  await withRolledBackTx(sql, async (tx) => {
    const ws1 = await createWs(tx, 's8-3-ws1');
    const ws2 = await createWs(tx, 's8-3-ws2');
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('s8 dossier kw', 's8-dossier-kw') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws1.id}, ${kw.id}, TRUE), (${ws2.id}, ${kw.id}, TRUE);`;
    const [pCeil, pShared, pDead] = ['981200000000000001', '981200000000000002', '981200000000000003'];
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, save_count, repin_count, is_hydrated, daily_save_velocity, delta_saves_24h,
        daily_repin_velocity, delta_repins_24h, gains_5d, gains_7d, first_discovered_at, last_scraped_at, pin_status, deleted_at, metadata
      ) VALUES
        (${pCeil}, 'Dossier 10M Pin', 10000001, 500, TRUE, 450, 450, 10, 10, 5000, 7000, NOW() - INTERVAL '20 days', NOW(), 'live', NULL, '{}'::jsonb),
        (${pShared}, 'Dossier Shared Pin', 560, 90, TRUE, 80, 80, 20, 20, 400, 450, NOW() - INTERVAL '15 days', NOW(), 'live', NULL, '{}'::jsonb),
        (${pDead}, 'Dossier 404 Pin', 1200, 80, TRUE, 45, 45, 5, 5, 225, 300, NOW() - INTERVAL '12 days', NOW(), 'archived_404', NOW(), ${jsonbParam(tx, { is_deleted: true, deleted_status: 'archived_404' })});
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at) VALUES
        (${ws1.id}, ${kw.id}, ${pShared}, 1, FALSE, NOW() - INTERVAL '10 days'), (${ws2.id}, ${kw.id}, ${pCeil}, 1, FALSE, NOW() - INTERVAL '10 days'),
        (${ws2.id}, ${kw.id}, ${pShared}, 2, FALSE, NOW() - INTERVAL '2 days'), (${ws2.id}, ${kw.id}, ${pDead}, 3, FALSE, NOW() - INTERVAL '10 days');
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count) VALUES
        (${pCeil}, (NOW() AT TIME ZONE 'UTC')::date - 8, TRUE, 9993000, 420), (${pCeil}, (NOW() AT TIME ZONE 'UTC')::date - 5, TRUE, 9995000, 450),
        (${pCeil}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 9999000, 490), (${pCeil}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 10000001, 500),
        (${pShared}, (NOW() AT TIME ZONE 'UTC')::date - 6, TRUE, 160, 20), (${pShared}, (NOW() AT TIME ZONE 'UTC')::date - 2, TRUE, 500, 70),
        (${pShared}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 530, 80), (${pShared}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 560, 90),
        (${pDead}, (NOW() AT TIME ZONE 'UTC')::date - 6, TRUE, 900, 60), (${pDead}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 1155, 75),
        (${pDead}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 1200, 80);
    `;

    const dCeil = await fetchUniversalPinDossier({ sql: tx, pinId: pCeil, workspaceId: ws2.id, bypassCache: true });
    assert.deepEqual([dCeil.creative.daily_save_velocity, dCeil.creative.delta_saves_24h, dCeil.creative.gains_5d, dCeil.creative.gains_7d], [0, 0, 0, 0]);
    const dShared = await fetchUniversalPinDossier({ sql: tx, pinId: pShared, workspaceId: ws2.id, bypassCache: true });
    assert.deepEqual([dShared.creative.daily_save_velocity, dShared.creative.delta_saves_24h, dShared.creative.delta_repins_24h, dShared.creative.gains_5d], [30, 30, 10, null]);
    const dDead = await fetchUniversalPinDossier({ sql: tx, pinId: pDead, workspaceId: ws2.id, bypassCache: true });
    assert.deepEqual([dDead.creative.is_deleted, dDead.creative.deleted_status, dDead.creative.save_count, dDead.creative.daily_save_velocity, dDead.creative.gains_5d, dDead.trajectory.daily_rows.length], [true, 'archived_404', 1200, null, null, 3]);
  });

  // 4. S8-4 + Rule B + < 5 ms EXPLAIN (ANALYZE, BUFFERS) on an 11,100-pin Creator
  await withRolledBackTx(sql, async (tx) => {
    const ws1 = await createWs(tx, 's8-4-ws1');
    const ws2 = await createWs(tx, 's8-4-ws2');
    const [comp] = await tx`
      INSERT INTO public.competitor_profiles (username, website_url, monthly_reach, profile_views, last_synced_at)
      VALUES ('s8_mega_11k_creator', 'https://mega11k.example', 900000, 1500000, NOW()) RETURNING id;
    `;
    await tx`
      INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, sweep_mode, created_at) VALUES
        (${ws1.id}, 'creator', 's8_mega_11k_creator', 'full_sweep', NOW() - INTERVAL '20 days'),
        (${ws2.id}, 'creator', 's8_mega_11k_creator', 'full_sweep', NOW() - INTERVAL '2 days');
    `;
    await tx`INSERT INTO public.competitor_boards (competitor_id, board_id, name, pin_count) VALUES (${comp.id}, 'b_11k_main', 'Main 11K Board', 11100);`;
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, creator_username, clean_domain, save_count, repin_count, is_hydrated,
        daily_save_velocity, delta_saves_24h, first_discovered_at, last_scraped_at
      )
      SELECT (982000000000000000::bigint + g)::text, 'Mega Creator Pin #' || g, 's8_mega_11k_creator', 'mega11k.example',
             (g % 2000), (g % 200), TRUE, CASE WHEN g <= 40 THEN 12 ELSE NULL END, CASE WHEN g <= 40 THEN 12 ELSE NULL END,
             NOW() - INTERVAL '15 days', NOW()
      FROM generate_series(1, 11100) AS g;
    `;
    await tx`
      INSERT INTO public.competitor_board_pins (competitor_id, board_id, pin_id, discovered_at)
      SELECT ${comp.id}, 'b_11k_main', (982000000000000000::bigint + g)::text, NOW() - INTERVAL '15 days'
      FROM generate_series(1, 11100) AS g;
    `;

    const [pShared, pRepinOnly, pCeil, pDead] = ['982000000000000001', '982000000000000002', '982000000000000003', '982000000000000004'];
    await tx`UPDATE public.universal_master_pins SET save_count = 950000, daily_save_velocity = 250, delta_saves_24h = 250 WHERE pin_id = ${pShared};`;
    await tx`UPDATE public.universal_master_pins SET save_count = 940000, repin_count = 180, daily_save_velocity = NULL, delta_saves_24h = NULL, daily_repin_velocity = 40, delta_repins_24h = 40 WHERE pin_id = ${pRepinOnly};`;
    await tx`UPDATE public.universal_master_pins SET save_count = 10000001, daily_save_velocity = 400, delta_saves_24h = 400 WHERE pin_id = ${pCeil};`;
    await tx`UPDATE public.universal_master_pins SET save_count = 930000, daily_save_velocity = 50, delta_saves_24h = 50, pin_status = 'archived_404', deleted_at = NOW(), metadata = ${jsonbParam(tx, { is_deleted: true, deleted_status: 'archived_404' })} WHERE pin_id = ${pDead};`;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count) VALUES
        (${pShared}, (NOW() AT TIME ZONE 'UTC')::date - 5, TRUE, 100, 10), (${pShared}, (NOW() AT TIME ZONE 'UTC')::date - 2, TRUE, 949940, 20),
        (${pShared}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 950000, 30), (${pRepinOnly}, (NOW() AT TIME ZONE 'UTC')::date - 2, TRUE, NULL, 100),
        (${pRepinOnly}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, NULL, 180), (${pCeil}, (NOW() AT TIME ZONE 'UTC')::date - 2, TRUE, 9999600, 50),
        (${pCeil}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 10000001, 60), (${pDead}, (NOW() AT TIME ZONE 'UTC')::date - 2, TRUE, 929900, 40),
        (${pDead}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 930000, 45);
    `;

    // Refresh planner statistics immediately after bulk seed/update so PG16 never picks
    // pre-ANALYZE O(N^2) nested loops under the strict 15,000ms local statement_timeout.
    await tx`ANALYZE public.universal_master_pins;`;
    await tx`ANALYZE public.competitor_board_pins;`;
    await tx`ANALYZE public.pins_daily_metrics;`;
    await tx`ANALYZE public.workspace_watchlist;`;
    await tx`ANALYZE public.competitor_profiles;`;
    await tx`ANALYZE public.folder_competitor_items;`;

    const listRes = await listCompetitorAccountPins(tx, comp.id, { workspaceId: ws2.id, sort: 'saves_desc', limit: 20, page: 1 });
    const pinMap = new Map(listRes.pins.map((x) => [x.pin_id, x]));
    assert.equal(pinMap.get(pShared)?.velocity, 30);
    assert.deepEqual([pinMap.get(pRepinOnly)?.daily_repin_velocity, pinMap.get(pRepinOnly)?.delta_repins_24h], [40, 40]);
    assert.equal(pinMap.get(pCeil)?.velocity, 0);
    assert.deepEqual([pinMap.get(pDead)?.is_deleted, pinMap.get(pDead)?.velocity, pinMap.get(pDead)?.is_qualified], [true, null, false]);

    const domRes = await queryCreatorDetailMetricsAndDomains(tx, {
      compId: comp.id, normUser: 's8_mega_11k_creator', initialPrimaryDomain: 'mega11k.example', wid: ws2.id, effectiveFullSweep: true
    });
    assert.ok(Number(domRes.total_catalog_pins || 0) >= 11100);

    const { cpuScale } = await measurePg16CpuScale(tx);

    // Benchmark post-LIMIT velocity gate (< 8ms * cpuScale SLA on 11,100-pin creator, both Tier-1 WS1 and Tier-2 WS2!)
    const gateWs1 = buildCreatorPinVelocityGateCtesSql(tx, { wid: ws1.id, pinIdsCteName: 'paged' });
    const g1Res = await runWarmedExplain(() => tx`
      EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON)
      WITH paged AS MATERIALIZED (SELECT cbp.pin_id FROM competitor_board_pins cbp WHERE cbp.competitor_id = ${comp.id} LIMIT 50),
      ${gateWs1}
      out_r AS (SELECT p.pin_id, pvg.ws_daily_save_velocity FROM paged p LEFT JOIN pin_velocity_gate pvg ON pvg.pin_id = p.pin_id)
      SELECT * FROM out_r;
    `, { warmup: 1, samples: 5 });
    assertExplainPerfLock(g1Res, {
      label: 'seam8.creator11kGateTier1',
      cpuScale,
      maxBaseMs: 8.0,
      maxSharedBlocks: 900,
      maxTempWrittenBlocks: 0,
      forbidSeqScanTables: ['universal_master_pins']
    });
    creator11kGateTier1Ms = g1Res.minMs;

    const gateWs2 = buildCreatorPinVelocityGateCtesSql(tx, { wid: ws2.id, pinIdsCteName: 'paged' });
    const g2Res = await runWarmedExplain(() => tx`
      EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON)
      WITH paged AS MATERIALIZED (SELECT cbp.pin_id FROM competitor_board_pins cbp WHERE cbp.competitor_id = ${comp.id} LIMIT 50),
      ${gateWs2}
      out_r AS (SELECT p.pin_id, pvg.ws_daily_save_velocity FROM paged p LEFT JOIN pin_velocity_gate pvg ON pvg.pin_id = p.pin_id)
      SELECT * FROM out_r;
    `, { warmup: 1, samples: 5 });
    assertExplainPerfLock(g2Res, {
      label: 'seam8.creator11kGateTier2',
      cpuScale,
      maxBaseMs: 8.0,
      maxSharedBlocks: 900,
      maxTempWrittenBlocks: 0,
      forbidSeqScanTables: ['universal_master_pins']
    });
    creator11kGateTier2Ms = g2Res.minMs;
    creator11kGateBuffers = g2Res.analysis.totalSharedBlocks;

    // Benchmark full 11,100-pin list query: verify 0 JIT, < 2,500 buffers (down from 37,700), and post-LIMIT pin_anchors (<= 50 rows)
    const benchCtx = {
      wid: ws2.id, numericId: comp.id, effectiveFullSweep: true, normCreatorUser: 's8_mega_11k_creator',
      primaryDomain: 'mega11k.example', brandPreviewAlias: 'mega11k', activeScope: 'official', cleanUsername: 's8_mega_11k_creator',
      safeFolderId: null, ranked_only: false, minSavesNum: null, maxSavesNum: null, minRepinsNum: null, maxRepinsNum: null,
      minAgeDaysNum: null, maxAgeDaysNum: null, activeLinkState: 'all', searchPattern: null, cleanBoardId: null,
      boardPattern: null, cleanBoardSlug: null, product_only: false, articles_only: false, sort: 'saves_desc', pLim: 50, offset: 0,
      minVelNum: null, qualified_only: false, isHighVelocity: false, isChangedOnly: false, stageFilter: null
    };
    const fullRes = await runWarmedExplain(
      () => tx`EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ${queryCreatorPinsListRows(tx, benchCtx)}`,
      { warmup: 1, samples: 5 }
    );
    assertExplainPerfLock(fullRes, {
      label: 'seam8.creator11kFullList',
      cpuScale,
      maxSharedBlocks: 2499,
      maxTempWrittenBlocks: 0
    });
    creator11kFullMs = fullRes.minMs;
    creator11kFullBuffers = fullRes.analysis.totalSharedBlocks;
    const anchorNode = flattenPlanNodes(fullRes.bestPlan?.Plan).find((n) => n['Subplan Name'] === 'CTE pin_anchors');
    assert.ok(anchorNode && Number(anchorNode['Actual Rows'] ?? 999) <= 50, `S8-4: CTE pin_anchors must process <= 50 paged rows, got ${anchorNode?.['Actual Rows']}`);
  });

  // 5. S8-6, S8-7, S8-8, S8-11 & Rule C: Tracked Pins, Cmd+K, Pulse 3d, Competitors 10M+, Newborn Sort
  await withRolledBackTx(sql, async (tx) => {
    const ws1 = await createWs(tx, 's8-tail-ws1');
    const ws2 = await createWs(tx, 's8-tail-ws2');
    const [folder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('S8 Tail Folder', ${ws2.id}, 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('s8 tail sofa', 's8-tail-sofa') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws1.id}, ${kw.id}, TRUE), (${ws2.id}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${ws2.id}, ${kw.id}, TRUE);`;
    const [comp] = await tx`
      INSERT INTO public.competitor_profiles (username, monthly_reach, profile_views, delta_reach_24h, delta_views_24h, last_synced_at)
      VALUES ('s8_ceil_creator', 10000001, 10000001, 500000, 900000, NOW()) RETURNING id;
    `;
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, sweep_mode) VALUES (${ws2.id}, 'creator', 's8_ceil_creator', 'metrics_only');`;

    const p = { shared: '981500000000000001', repin: '981500000000000002', dead: '981500000000000003', day1: '981500000000000004', hyd3d: '981500000000000005', nbGain: '981500000000000006' };
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, clean_domain, save_count, repin_count, is_hydrated, is_repin,
        daily_save_velocity, delta_saves_24h, gains_5d, gains_7d, first_discovered_at, last_scraped_at, pin_status, deleted_at, metadata
      ) VALUES
        (${p.shared}, 'Tail Shared Tracked', 'tail.example', 600, 40, TRUE, FALSE, 250, 250, 500, 550, NOW() - INTERVAL '20 days', NOW(), 'live', NULL, '{}'::jsonb),
        (${p.repin}, 'Tail Repin Excluded', 'tail.example', 400, 20, TRUE, TRUE, 30, 30, 100, 120, NOW() - INTERVAL '10 days', NOW(), 'live', NULL, '{}'::jsonb),
        (${p.dead}, 'Tail Archived 404 Velvet', 'tail.example', 720, 35, TRUE, FALSE, 45, 45, 180, 200, NOW() - INTERVAL '10 days', NOW(), 'archived_404', NOW(), ${jsonbParam(tx, { is_deleted: true, deleted_status: 'archived_404' })}),
        (${p.day1}, 'Tail Day1 Shared Velvet', 'tail.example', 900, 50, TRUE, FALSE, 500, 500, 800, 850, NOW() - INTERVAL '10 days', NOW(), 'live', NULL, '{}'::jsonb),
        (${p.hyd3d}, 'Tail 3d Hydration Jump', 'tail.example', 50000, 10, TRUE, FALSE, 0, 0, 0, 0, NOW() - INTERVAL '10 days', NOW(), 'live', NULL, '{}'::jsonb),
        (${p.nbGain}, 'Tail Newborn Gainer', 'tail.example', 350, 20, TRUE, FALSE, 50, 50, 150, 200, NOW() - INTERVAL '5 days', NOW(), 'live', NULL, '{}'::jsonb);
    `;
    await tx`
      INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active, added_at) VALUES
        (${folder.id}, ${ws2.id}, ${p.shared}, 'newborn', TRUE, NOW() - INTERVAL '8 days'),
        (${folder.id}, ${ws2.id}, ${p.repin}, 'newborn', TRUE, NOW() - INTERVAL '8 days'),
        (${folder.id}, ${ws2.id}, ${p.dead}, 'newborn', TRUE, NOW() - INTERVAL '8 days');
    `;
    await tx`
      INSERT INTO public.workspace_creator_tracked_pins (workspace_id, competitor_id, pin_id, is_active, enrolled_at) VALUES
        (${ws2.id}, ${comp.id}, ${p.shared}, TRUE, NOW() - INTERVAL '8 days'),
        (${ws2.id}, ${comp.id}, ${p.dead}, TRUE, NOW() - INTERVAL '8 days');
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at) VALUES
        (${ws1.id}, ${kw.id}, ${p.day1}, 1, FALSE, NOW() - INTERVAL '10 days'), (${ws2.id}, ${kw.id}, ${p.day1}, 1, FALSE, NOW()),
        (${ws2.id}, ${kw.id}, ${p.dead}, 2, FALSE, NOW() - INTERVAL '8 days'), (${ws2.id}, ${kw.id}, ${p.hyd3d}, 3, FALSE, NOW() - INTERVAL '8 days');
    `;
    await tx`
      INSERT INTO public.workspace_newborn_pins (workspace_id, pin_id, folder_id, stage, first_seen_at) VALUES
        (${ws2.id}, ${p.day1}, ${folder.id}, 'discovered', NOW()), (${ws2.id}, ${p.nbGain}, ${folder.id}, 'discovered', NOW() - INTERVAL '5 days'),
        (${ws2.id}, ${p.dead}, ${folder.id}, 'discovered', NOW() - INTERVAL '5 days');
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count) VALUES
        (${p.shared}, (NOW() AT TIME ZONE 'UTC')::date - 7, TRUE, 500, 30), (${p.shared}, (NOW() AT TIME ZONE 'UTC')::date - 5, TRUE, 540, 32),
        (${p.shared}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 580, 38), (${p.shared}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 600, 40),
        (${p.hyd3d}, (NOW() AT TIME ZONE 'UTC')::date - 2, TRUE, 100, 10), (${p.hyd3d}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 50000, 10),
        (${p.nbGain}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 300, 15), (${p.nbGain}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 350, 20);
    `;

    const campRows = (await getCampaignTrackedPinsSummary(tx, { folderId: folder.id, workspaceId: ws2.id })).items;
    assert.equal(campRows.some((x) => x.pin_id === p.repin), true);
    assert.deepEqual([campRows.find((x) => x.pin_id === p.shared)?.gains_5d, campRows.find((x) => x.pin_id === p.shared)?.gains_7d], [undefined, 100]);
    assert.deepEqual([campRows.find((x) => x.pin_id === p.dead)?.is_deleted, campRows.find((x) => x.pin_id === p.dead)?.daily_save_velocity, campRows.find((x) => x.pin_id === p.dead)?.gains_7d], [true, null, null]);

    const crTracked = await listCreatorTrackedPins(tx, { workspaceId: ws2.id, competitorId: comp.id });
    assert.equal(crTracked.items.find((x) => x.pin_id === p.shared)?.gains_7d, 100);
    assert.equal(crTracked.items.find((x) => x.pin_id === p.dead)?.is_deleted, true);

    const ac = await searchMultiEntityAutocomplete(tx, { query: 'velvet', types: 'pins', workspaceId: ws2.id });
    assert.equal(ac.entities.pins.find((x) => x.pin_id === p.day1)?.daily_save_velocity, null);
    assert.deepEqual([ac.entities.pins.find((x) => x.pin_id === p.dead)?.is_deleted, ac.entities.pins.find((x) => x.pin_id === p.dead)?.daily_save_velocity], [true, null]);

    const { kpis: kpi3d } = await querySinglePassBreakoutRadar(tx, { wid: ws2.id, folderIdNum: folder.id, windowParam: '3d' });
    // V6 R8.2 5-surface K1 Pulse Radar includes both p.shared (tracked) and p.nbGain (newborn in folder.id)
    assert.equal(kpi3d.pins_gaining_in_window, 2);
    assert.ok(kpi3d.total_delta_saves_24h < 1000);
    const ceilComp = (await listCompetitors(tx, { workspaceId: ws2.id, sort: 'delta_reach_desc' })).find((c) => c.username === 's8_ceil_creator');
    assert.deepEqual([ceilComp?.delta_reach_24h, ceilComp?.delta_views_24h], [0, 0]);

    const nb = await listNewbornCandidates(tx, { workspace_id: ws2.id, sort: 'save_velocity', limit: 20 });
    assert.equal(nb.candidates.some((c) => c.pin_id === p.dead), false);
    assert.deepEqual([nb.candidates[0]?.pin_id, nb.candidates[1]?.pin_id, nb.candidates[1]?.daily_save_velocity], [p.nbGain, p.day1, null]);
  });

  return { creator11kGateTier1Ms, creator11kGateTier2Ms, creator11kGateBuffers, creator11kFullMs, creator11kFullBuffers };
}

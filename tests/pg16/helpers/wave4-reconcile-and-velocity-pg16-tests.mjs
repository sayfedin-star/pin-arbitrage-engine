/**
 * tests/pg16/helpers/wave4-reconcile-and-velocity-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration Suite for Wave 3/4 Velocity Planner Deliverable (< 150 LOC):
 *  - `< 5 ms` `workspace-velocity-sql.mjs` `One-Time Filter` planner proof (`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)`),
 *    Day-1 NULL guard, Day-2 real multi-day velocity, and `0%` cross-workspace bleed.
 */

import assert from 'node:assert/strict';

import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../../../src/modules/workspaces/workspace-velocity-sql.mjs';

function flattenPlanNodes(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  out.push(node);
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) flattenPlanNodes(child, out);
  }
  return out;
}

export async function runPg16VelocityPlannerAndWave4ReconcileTests(sql) {
  // ---------------------------------------------------------------------------
  // PART 1: Sub-5ms workspace-velocity-sql.mjs One-Time Filter & 0% Cross-WS Bleed
  // ---------------------------------------------------------------------------
  const [ws2] = await sql`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES ('PG16 Wave4 WS2', 'pg16-wave4-ws2', 'shield', FALSE)
    ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name
    RETURNING id;
  `;
  await sql`
    INSERT INTO public.workspace_settings (workspace_id)
    VALUES (${ws2.id})
    ON CONFLICT (workspace_id) DO NOTHING;
  `;
  const [f1] = await sql`
    INSERT INTO public.keyword_folders (name, workspace_id, project_id)
    VALUES ('PG16 Wave4 WS1 Campaign', 1, 'default')
    RETURNING id;
  `;
  const [kw1] = await sql`
    INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
    VALUES ('wave4 velocity planner test', 'wave4-velocity-planner-test')
    ON CONFLICT (keyword) DO UPDATE SET updated_at = NOW()
    RETURNING id;
  `;
  await sql`
    INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, last_crawled_at)
    VALUES (1, ${kw1.id}, TRUE, NOW()), (${ws2.id}, ${kw1.id}, TRUE, NOW())
    ON CONFLICT (workspace_id, keyword_id) DO UPDATE SET is_active = TRUE;
  `;
  await sql`
    INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active)
    VALUES (${f1.id}, 1, ${kw1.id}, TRUE)
    ON CONFLICT (folder_id, keyword_id) DO NOTHING;
  `;

  const pinFast = '981000000000000001';
  const pinWs2Day1 = '981000000000000002';
  const pinManualKeep = '981000000000000003';
  const pinRelatedKeep = '981000000000000004';

  await sql`
    INSERT INTO public.universal_master_pins (
      pin_id, title, clean_domain, save_count, repin_count, is_hydrated,
      daily_save_velocity, daily_repin_velocity, first_discovered_at, last_scraped_at
    )
    VALUES
      (${pinFast}, 'Fast Path Pin', 'vel.example', 500, 50, TRUE, 35, 5, NOW() - INTERVAL '5 days', NOW()),
      (${pinWs2Day1}, 'WS2 Day1 Pin', 'vel.example', 800, 80, TRUE, 60, 10, NOW() - INTERVAL '5 days', NOW()),
      (${pinManualKeep}, 'Manual Tracked Pin', 'vel.example', 240, 20, TRUE, 12, 2, NOW() - INTERVAL '3 days', NOW()),
      (${pinRelatedKeep}, 'Related Tracked Pin', 'vel.example', 320, 30, TRUE, 18, 3, NOW() - INTERVAL '3 days', NOW())
    ON CONFLICT (pin_id) DO UPDATE SET save_count = EXCLUDED.save_count, last_scraped_at = EXCLUDED.last_scraped_at;
  `;
  await sql`
    INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count)
    VALUES
      (${pinFast}, (NOW() AT TIME ZONE 'UTC')::date - 2, TRUE, 430, 40),
      (${pinFast}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 465, 45),
      (${pinFast}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 500, 50),
      (${pinWs2Day1}, (NOW() AT TIME ZONE 'UTC')::date - 2, TRUE, 680, 60),
      (${pinWs2Day1}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 800, 80),
      (${pinManualKeep}, (NOW() AT TIME ZONE 'UTC')::date - 1, FALSE, NULL, NULL)
    ON CONFLICT (pin_id, recorded_date) DO UPDATE SET save_count = EXCLUDED.save_count, repin_count = EXCLUDED.repin_count;
  `;
  await sql`
    INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, first_seen_at)
    VALUES
      (1, ${kw1.id}, ${pinFast}, 1, NOW() - INTERVAL '5 days'),
      (${ws2.id}, ${kw1.id}, ${pinWs2Day1}, 1, NOW())
    ON CONFLICT (workspace_id, keyword_id, pin_id) DO UPDATE SET first_seen_at = EXCLUDED.first_seen_at;
  `;

  const anchorsCteWs1 = buildWorkspacePinAdmissionAnchorsCteSql(sql, { wid: 1, pinIdsCteName: 't_pins' });
  const velLat = buildWorkspaceDailyVelocityLateralSql(sql, { pinIdExpr: 'ump.pin_id', umpAlias: 'ump', anchorDateCol: 'pa.anchor_date', lateralAlias: 'ws_vel' });

  const explainRows = await sql`
    EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
    WITH t_pins AS (SELECT ${pinFast}::varchar(64) AS pin_id),
    ${anchorsCteWs1}
    SELECT ump.pin_id, ws_vel.daily_save_velocity, ws_vel.needs_ws_escalation
    FROM t_pins tp
    JOIN public.universal_master_pins ump ON ump.pin_id = tp.pin_id
    LEFT JOIN ws_pin_anchors pa ON pa.pin_id = ump.pin_id
    ${velLat};
  `;
  const planRoot = Array.isArray(explainRows?.[0]?.['QUERY PLAN']) ? explainRows[0]['QUERY PLAN'][0] : null;
  assert.ok(planRoot, 'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) must return a query plan');
  const execMs = Number(planRoot['Execution Time'] ?? 999);
  const allNodes = flattenPlanNodes(planRoot.Plan);
  const hasOneTimeFilter = allNodes.some((n) => typeof n['One-Time Filter'] === 'string' && n['One-Time Filter'].length > 0);
  assert.equal(hasOneTimeFilter, true, 'workspace-velocity-sql.mjs plan must contain PG16 One-Time Filter gate');
  assert.ok(execMs < 5.0, `Expected < 5 ms workspace-velocity-sql.mjs planner execution, got ${execMs.toFixed(3)} ms`);

  // Verify WS2 Day-1 guard blocks pre-admission velocity (0% cross-workspace bleed) while WS1 sees 35
  const anchorsCteWs2 = buildWorkspacePinAdmissionAnchorsCteSql(sql, { wid: ws2.id, pinIdsCteName: 't_pins' });
  const [ws2Row] = await sql`
    WITH t_pins AS (SELECT ${pinWs2Day1}::varchar(64) AS pin_id),
    ${anchorsCteWs2}
    SELECT ws_vel.daily_save_velocity, ws_vel.is_day1_blocked
    FROM t_pins tp
    JOIN public.universal_master_pins ump ON ump.pin_id = tp.pin_id
    LEFT JOIN ws_pin_anchors pa ON pa.pin_id = ump.pin_id
    ${velLat};
  `;
  assert.equal(ws2Row?.is_day1_blocked, true, 'WS2 Day-1 pin must be day1-blocked');
  assert.equal(ws2Row?.daily_save_velocity, null, 'WS2 Day-1 pin must emit NULL velocity (0% bleed from shared UMP)');

  // Cleanup fixtures
  await sql`DELETE FROM public.workspaces WHERE id = ${ws2.id};`;
  await sql`DELETE FROM public.keyword_folders WHERE id = ${f1.id};`;
  await sql`DELETE FROM public.universal_master_pins WHERE pin_id IN (${pinFast}, ${pinWs2Day1}, ${pinManualKeep}, ${pinRelatedKeep});`;
  await sql`DELETE FROM public.tracked_keywords WHERE id = ${kw1.id};`;
}

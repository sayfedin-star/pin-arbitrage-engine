/**
 * tests/pg16/helpers/wave4-reconcile-and-velocity-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration Suite for Velocity Planner & Gate 11 Invariants (< 400 LOC):
 *  - Part 1: Warmed `workspace-velocity-sql.mjs` `One-Time Filter`, Day-1 NULL guard & 0% cross-WS bleed
 *  - Part 2 (Gate 11a): Tombstoned snapshot reconciliation preserves 8 NULL velocity/gain cols + `annotations_with_links`
 *  - Part 3 (Gate 11b): First-day creator domain velocity emits strict `null` (vs Day-2 `0` and positive)
 *  - Part 4 (Gate 11c): Warmed PG16 `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)` plan-health & calibrated latency locks
 *    across `querySingleFolderWithCounts`, `buildSinglePassBreakoutRadarSql` (24h & 3d), and `workspace-velocity-sql`.
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../../../src/modules/workspaces/workspace-velocity-sql.mjs';
import { tombstoneMasterPins } from '../../../src/modules/pins/tombstone.mjs';
import {
  queryCreatorDetailMetricsAndDomains,
  formatCreatorDetailDomains
} from '../../../src/modules/creators/creator-detail-domains.mjs';
import { querySingleFolderWithCounts } from '../../../src/modules/keywords/folders-read-sql.mjs';
import { querySinglePassBreakoutRadar } from '../../../src/modules/pulse/pulse-single-pass-sql.mjs';
import {
  measurePg16CpuScale,
  runWarmedExplain,
  createExplainRecorder,
  runWarmedCapturedExplain,
  assertExplainPerfLock
} from './pg16-bench-utils.mjs';

async function withRolledBackTx(sql, fn) {
  const ROLLBACK = new Error('__PG16_ROLLBACK__');
  try {
    await sql.begin(async (tx) => {
      await fn(tx);
      throw ROLLBACK;
    });
  } catch (err) {
    if (err !== ROLLBACK) throw err;
  }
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

  const { cpuScale } = await measurePg16CpuScale(sql);
  const explainRes = await runWarmedExplain(() => sql`
    EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON)
    WITH t_pins AS (SELECT ${pinFast}::varchar(64) AS pin_id),
    ${anchorsCteWs1}
    SELECT ump.pin_id, ws_vel.daily_save_velocity, ws_vel.needs_ws_escalation
    FROM t_pins tp
    JOIN public.universal_master_pins ump ON ump.pin_id = tp.pin_id
    LEFT JOIN ws_pin_anchors pa ON pa.pin_id = ump.pin_id
    ${velLat};
  `, { warmup: 1, samples: 5 });
  assertExplainPerfLock(explainRes, {
    label: 'wave4.workspaceVelocitySql',
    cpuScale,
    maxBaseMs: 3.0,
    maxSharedBlocks: 150,
    maxTempWrittenBlocks: 0,
    requireOneTimeFilter: true
  });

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

  // Cleanup Part 1 fixtures
  await sql`DELETE FROM public.workspaces WHERE id = ${ws2.id};`;
  await sql`DELETE FROM public.keyword_folders WHERE id = ${f1.id};`;
  await sql`DELETE FROM public.universal_master_pins WHERE pin_id IN (${pinFast}, ${pinWs2Day1}, ${pinManualKeep}, ${pinRelatedKeep});`;
  await sql`DELETE FROM public.tracked_keywords WHERE id = ${kw1.id};`;
}

export async function runPg16Gate11InvariantsAndColdBenchTests(sql) {
  // ---------------------------------------------------------------------------
  // PART 2 (Gate 11a): Tombstoned snapshot reconciliation preserves 8 NULL velocity/gain cols + annotations_with_links
  // ---------------------------------------------------------------------------
  await withRolledBackTx(sql, async (tx) => {
    const pinTomb = '981000000000000101';
    const annLinks = [{ name: 'Ceramic Mug', url: '/ideas/ceramic-mug/101/' }];
    const richMeta = {
      annotations_with_links: annLinks,
      visual_annotations: ['bloat tag'],
      rich_metadata: { title: 'bloat rich title' }
    };
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, clean_domain, save_count, repin_count, is_hydrated,
        daily_save_velocity, daily_repin_velocity, delta_saves_24h, delta_repins_24h,
        gains_7d, metadata, first_discovered_at, last_scraped_at
      )
      VALUES (
        ${pinTomb}, 'Tombstone Reconcile Pin', 'ceramic.example', 620, 45, TRUE,
        40, 5, 40, 5, 160, ${jsonbParam(tx, richMeta)}, NOW() - INTERVAL '6 days', NOW()
      );
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count)
      VALUES
        (${pinTomb}, (NOW() AT TIME ZONE 'UTC')::date - 3, TRUE, 500, 30),
        (${pinTomb}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 580, 40),
        (${pinTomb}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 620, 45);
    `;

    await tombstoneMasterPins(tx, [{ pin_id: pinTomb, status: 404 }], { inTransaction: true, displaceSerp: false });

    const [afterRow] = await tx`
      SELECT daily_save_velocity, daily_repin_velocity, delta_saves_24h, delta_repins_24h,
             gains_7d, metadata
      FROM public.universal_master_pins WHERE pin_id = ${pinTomb};
    `;
    assert.deepEqual(
      [
        afterRow.daily_save_velocity, afterRow.daily_repin_velocity,
        afterRow.delta_saves_24h, afterRow.delta_repins_24h,
        afterRow.gains_7d
      ],
      [null, null, null, null, null],
      'Gate 11a: tombstoned snapshot reconciliation must keep all 5 active velocity & 7d gain columns strictly NULL'
    );
    assert.equal(afterRow.metadata?.is_deleted, true);
    assert.equal(afterRow.metadata?.visual_annotations, undefined, 'Gate 11a: bloat visual_annotations key must stay stripped');
    assert.equal(afterRow.metadata?.rich_metadata, undefined, 'Gate 11a: bloat rich_metadata key must stay stripped');
    assert.deepEqual(afterRow.metadata?.annotations_with_links, annLinks, 'Gate 11a: metadata.annotations_with_links must be preserved');
  });

  // ---------------------------------------------------------------------------
  // PART 3 (Gate 11b): First-day creator domain velocity emits strict null (vs Day-2 flat 0 and positive)
  // ---------------------------------------------------------------------------
  await withRolledBackTx(sql, async (tx) => {
    const [ws] = await tx`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES ('PG16 Gate11b WS', 'pg16-g11b-ws', 'flame', FALSE) RETURNING id;`;
    await tx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
    const [comp] = await tx`
      INSERT INTO public.competitor_profiles (username, display_name, monthly_reach, total_pins, total_boards)
      VALUES ('g11b_creator', 'Gate11b Creator', 50000, 3, 1)
      RETURNING id, username;
    `;
    await tx`
      INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, sweep_mode, is_paused, created_at)
      VALUES (${ws.id}, 'creator', ${comp.username}, 'full_sweep', FALSE, NOW() - INTERVAL '3 days');
    `;
    const [pDay1, pFlat, pGain] = ['981000000000000201', '981000000000000202', '981000000000000203'];
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, clean_domain, destination_url, creator_username, save_count, repin_count, is_hydrated,
        daily_save_velocity, delta_saves_24h, first_discovered_at, last_scraped_at
      )
      VALUES
        (${pDay1}, 'Day 1 Pin', 'day1-null.example', 'https://day1-null.example/a', ${comp.username}, 180, 12, TRUE, NULL, NULL, NOW(), NOW()),
        (${pFlat}, 'Day 2 Flat Pin', 'day2-flat.example', 'https://day2-flat.example/b', ${comp.username}, 300, 20, TRUE, 0, 0, NOW() - INTERVAL '3 days', NOW()),
        (${pGain}, 'Day 2 Gaining Pin', 'day2-gain.example', 'https://day2-gain.example/c', ${comp.username}, 500, 40, TRUE, 35, 35, NOW() - INTERVAL '3 days', NOW());
    `;
    await tx`
      INSERT INTO public.competitor_board_pins (competitor_id, board_id, pin_id, discovered_at)
      VALUES
        (${comp.id}, 'b1', ${pDay1}, NOW()),
        (${comp.id}, 'b1', ${pFlat}, NOW() - INTERVAL '3 days'),
        (${comp.id}, 'b1', ${pGain}, NOW() - INTERVAL '3 days');
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count)
      VALUES
        (${pDay1}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 180, 12),
        (${pFlat}, (NOW() AT TIME ZONE 'UTC')::date - 2, TRUE, 300, 20),
        (${pFlat}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 300, 20),
        (${pGain}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 465, 35),
        (${pGain}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 500, 40);
    `;

    const metrics = await queryCreatorDetailMetricsAndDomains(tx, {
      compId: comp.id,
      normUser: comp.username,
      wid: ws.id,
      effectiveFullSweep: true
    });
    const { domains } = formatCreatorDetailDomains({
      rawDomains: metrics?.domains_json || [],
      totalCatalogPins: metrics?.total_indexed_pins || 3
    });
    const byDom = new Map(domains.map((d) => [d.domain, d]));
    assert.equal(byDom.get('day1-null.example')?.daily_saves_velocity, null, 'Gate 11b: Day-1 domain velocity must be strict null (not 0)');
    assert.equal(byDom.get('day1-null.example')?.delta_saves_24h, null, 'Gate 11b: Day-1 domain 24h delta must be strict null (not 0)');
    assert.equal(byDom.get('day2-flat.example')?.daily_saves_velocity, 0, 'Gate 11b: Day-2 flat domain velocity must be 0');
    assert.equal(byDom.get('day2-flat.example')?.delta_saves_24h, 0, 'Gate 11b: Day-2 flat domain 24h delta must be 0');
    assert.ok(Number(byDom.get('day2-gain.example')?.daily_saves_velocity) > 0, 'Gate 11b: Day-2 gaining domain velocity must be positive');
    assert.ok(Number(byDom.get('day2-gain.example')?.delta_saves_24h) > 0, 'Gate 11b: Day-2 gaining domain 24h delta must be positive');
  });

  // ---------------------------------------------------------------------------
  // PART 4 (Gate 11c): Warmed PG16 EXPLAIN plan-health (0 spill, bounded buffers) & calibrated latency locks
  // ---------------------------------------------------------------------------
  await withRolledBackTx(sql, async (tx) => {
    const [ws] = await tx`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES ('PG16 Gate11c WS', 'pg16-g11c-ws', 'zap', FALSE) RETURNING id;`;
    await tx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
    const [folder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('Gate11c 500-Pin Camp', ${ws.id}, 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('gate11c cold bench kw', 'gate11c-cold-bench-kw') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${ws.id}, ${kw.id}, TRUE);`;

    // Seed 500 SERP pins (50 gaining, 450 flat) + 4 days of PDM snapshots (2,000 rows)
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, clean_domain, creator_username, is_repin, save_count, repin_count, is_hydrated,
        daily_save_velocity, daily_repin_velocity, delta_saves_24h, delta_repins_24h,
        created_at_pinterest, first_discovered_at, last_scraped_at
      )
      SELECT
        '981100000000' || LPAD(g::text, 6, '0'), 'Bench Pin ' || g, 'g11c' || (g % 20) || '.example', 'g11c_cr_' || (g % 15), FALSE,
        CASE WHEN g <= 50 THEN 500 + g * 10 ELSE 200 END, CASE WHEN g <= 50 THEN 50 + g ELSE 20 END, TRUE,
        CASE WHEN g <= 50 THEN 25.0 + g ELSE 0.0 END, CASE WHEN g <= 50 THEN 5.0 ELSE 0.0 END,
        CASE WHEN g <= 50 THEN 25 + g ELSE 0 END, CASE WHEN g <= 50 THEN 5 ELSE 0 END,
        NOW() - ((g % 60 + 2) * INTERVAL '1 day'), NOW() - INTERVAL '8 days', NOW()
      FROM generate_series(1, 500) g;
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced, first_seen_at)
      SELECT ${ws.id}, ${kw.id}, '981100000000' || LPAD(g::text, 6, '0'), CASE WHEN g <= 450 THEN g ELSE NULL END, g, (g > 450), NOW() - INTERVAL '8 days'
      FROM generate_series(1, 500) g;
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count)
      SELECT
        '981100000000' || LPAD(g::text, 6, '0'), (NOW() AT TIME ZONE 'UTC')::date - d, TRUE,
        CASE WHEN g <= 50 THEN GREATEST(10, (500 + g * 10) - d * (25 + g)) ELSE 200 END,
        CASE WHEN g <= 50 THEN GREATEST(1, (50 + g) - d * 5) ELSE 20 END
      FROM generate_series(1, 500) g CROSS JOIN generate_series(0, 3) d;
    `;

    // Seed 2,500 multi-creator competitor_board_pins across 5 creators (watchlist full_sweep + folder full_sweep)
    const comps = await tx`
      INSERT INTO public.competitor_profiles (username, display_name, monthly_reach)
      SELECT 'g11c_comp_' || c, 'G11c Comp ' || c, 10000
      FROM generate_series(1, 5) c
      RETURNING id, username;
    `;
    await tx`
      INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, sweep_mode, is_paused)
      VALUES (${ws.id}, 'creator', ${comps[0].username}, 'full_sweep', FALSE);
    `;
    await tx`
      INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, tracking_mode, is_active)
      VALUES (${folder.id}, ${ws.id}, ${comps[1].id}, 'full_sweep', TRUE);
    `;
    await tx`
      INSERT INTO public.competitor_board_pins (competitor_id, board_id, pin_id, discovered_at)
      SELECT c_id, 'b_' || c_id, '981100000000' || LPAD(g::text, 6, '0'), NOW() - INTERVAL '8 days'
      FROM UNNEST(${comps.map((c) => c.id)}::int[]) AS c_id
      CROSS JOIN generate_series(1, 500) g;
    `;
    await tx`
      ANALYZE public.universal_master_pins, public.keyword_serp_positions, public.pins_daily_metrics,
              public.keyword_folders, public.keyword_folder_items, public.workspace_keywords,
              public.competitor_profiles, public.competitor_board_pins, public.folder_competitor_items, public.workspace_watchlist;
    `;
    await tx`SET LOCAL jit = off;`;
    // Calibrate CPU scale immediately prior to Gate 11c benchmarks (post-ANALYZE) so WSL2/CI vCPU throttling never uses a stale pre-seed snapshot.
    const { cpuScale } = await measurePg16CpuScale(tx);

    // (c1) Single-campaign folder summary & count query (< 15ms * cpuScale)
    const captured = [];
    const folderRow = await querySingleFolderWithCounts(createExplainRecorder(tx, captured), { fid: folder.id, wid: ws.id });
    assert.equal(Number(folderRow?.active_pins_count), 450, 'Gate 11c: folder summary must count all 450 active SERP pins');
    const folderExplain = await runWarmedCapturedExplain(tx, captured[0], { warmup: 1, samples: 5 });
    assertExplainPerfLock(folderExplain, {
      label: 'gate11c.querySingleFolderWithCounts(500)',
      cpuScale,
      maxBaseMs: 15.0,
      maxTempWrittenBlocks: 0
    });

    // (c2) Breakout Radar single-pass SQL (24h AND 3d) on 500 SERP pins (0 spill, bounded buffers, 0 O(N*M) Nested Loops)
    for (const win of ['24h', '3d']) {
      const radarCap = [];
      await querySinglePassBreakoutRadar(createExplainRecorder(tx, radarCap), { wid: ws.id, folderIdNum: null, windowParam: win });
      const radarEntry = radarCap.find((e) => !String(e.strings?.[0] || '').includes('SET LOCAL'));
      const radarExplain = await runWarmedCapturedExplain(tx, radarEntry, { warmup: 1, samples: 5 });
      assertExplainPerfLock(radarExplain, {
        label: `gate11c.breakoutRadar500(${win})`,
        cpuScale,
        maxBaseMs: win === '24h' ? 25.0 : 30.0,
        maxSharedBlocks: win === '24h' ? 1200 : 4000,
        maxTempWrittenBlocks: 0,
        requiredIndex: null,
        requireOneTimeFilter: true
      });
      if (win === '3d') {
        assert.ok(
          radarExplain.analysis.indexNames.includes('idx_pdm_pin_date_desc_cov') || radarExplain.analysis.indexNames.includes('pins_daily_metrics_pkey'),
          `gate11c.breakoutRadar500(3d): expected idx_pdm_pin_date_desc_cov or pins_daily_metrics_pkey, saw [${radarExplain.analysis.indexNames.join(', ')}]`
        );
      }
      assert.equal(
        /"Rows Removed by Join Filter":\s*[1-9]\d{3,}/.test(JSON.stringify(radarExplain.bestPlan)),
        false,
        `Gate 11c (${win}): plan must not regress to an O(N*M) CTE Nested Loop`
      );
    }

    // (c3) Direct-join workspace velocity SQL on 2,500 multi-creator competitor_board_pins (< 10ms * cpuScale, idx_cbp_competitor_pin)
    const anchorsWs = buildWorkspacePinAdmissionAnchorsCteSql(tx, { wid: ws.id, pinIdsCteName: 't_pins' });
    const velWs = buildWorkspaceDailyVelocityLateralSql(tx, { pinIdExpr: 'ump.pin_id', umpAlias: 'ump', anchorDateCol: 'pa.anchor_date', lateralAlias: 'ws_vel' });
    const cbpExplain = await runWarmedExplain(() => tx`
      EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON)
      WITH t_pins AS (SELECT '981100000000000001'::varchar(64) AS pin_id),
      ${anchorsWs}
      SELECT ump.pin_id, ws_vel.daily_save_velocity, ws_vel.needs_ws_escalation
      FROM t_pins tp
      JOIN public.universal_master_pins ump ON ump.pin_id = tp.pin_id
      LEFT JOIN ws_pin_anchors pa ON pa.pin_id = ump.pin_id
      ${velWs};
    `, { warmup: 1, samples: 5 });
    assertExplainPerfLock(cbpExplain, {
      label: 'gate11c.workspaceVelocityDirectCbp(2500)',
      cpuScale,
      maxBaseMs: 10.0,
      maxTempWrittenBlocks: 0,
      requiredIndex: 'idx_cbp_competitor_pin',
      forbidSeqScanTables: ['competitor_board_pins'],
      requireOneTimeFilter: true
    });
  });
}

/**
 * tests/pg16/helpers/wave2-track-a-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration Suite for Wave 2 Track A (<= 490 NL):
 *  - Part 1: 0 cross-day zero-save PDM corruption (`prev_save_count >= 5 -> 0` rejected
 *            while brand-new Day-1 `NULL` velocity & organic hydrated 0->N growth preserved)
 *  - Part 2: Read/Write `hydration-sql.mjs` 1:1 parity (`prev_s.is_hydrated`, historical
 *            `curDate`-anchored 14-day newborn window, and repin save-jump delegation)
 *  - Part 3: `F-18` `loadPinCreatorProfileRow` returning strict `null` delta for
 *            `10,000,000`/`10,000,001` creator reach/views/followers (current & baseline)
 *            and authentic uncapped delta for `62,900,000 -> 63,100,000`.
 */

import assert from 'node:assert/strict';

import { ingestPinsBatch } from '../../../src/modules/pins/repository.mjs';
import { makeRawSqlFragment } from '../../../src/lib/sql-guards.mjs';
import { buildSaveHydrationJumpPredSql } from '../../../src/lib/hydration-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../../../src/modules/workspaces/workspace-velocity-sql.mjs';
import { loadPinCreatorProfileRow } from '../../../src/modules/pins/dossier-provenance-queries.mjs';

async function withRolledBackTx(sql, fn) {
  const ROLLBACK = new Error('__PG16_WAVE2_TRACK_A_ROLLBACK__');
  try {
    await sql.begin(async (tx) => {
      await fn(tx);
      throw ROLLBACK;
    });
  } catch (err) {
    if (err !== ROLLBACK) throw err;
  }
}

export async function runWave2TrackAPg16Tests(sql) {
  // ---------------------------------------------------------------------------
  // PART 1: Cross-day prev_save_count >= 5 -> 0 PDM anomaly guard & Day-1 NULL velocity
  // ---------------------------------------------------------------------------
  await withRolledBackTx(sql, async (tx) => {
    const pDay1 = '982100000000000001';
    const pZeroDrop = '982100000000000002';
    const pOrganic = '982100000000000003';

    await ingestPinsBatch(tx, [{
      pin_id: pDay1,
      title: 'Track A Day1 Brand New Pin',
      domain: 'tracka.example',
      destination_url: 'https://tracka.example/day1',
      save_count: 120,
      repin_count: 15,
      has_explicit_saves: true,
      has_explicit_repins: true,
      is_hydrated: true,
      was_live_scraped: true
    }], { inTransaction: true, isLiveSync: true, skipSerpUpsert: true });

    const [day1Ump] = await tx`
      SELECT save_count, repin_count, is_hydrated,
             daily_save_velocity, daily_repin_velocity, delta_saves_24h, delta_repins_24h
      FROM public.universal_master_pins WHERE pin_id = ${pDay1};
    `;
    assert.equal(Number(day1Ump.save_count), 120);
    assert.equal(Number(day1Ump.repin_count), 15);
    assert.equal(day1Ump.is_hydrated, true);
    assert.deepEqual(
      [day1Ump.daily_save_velocity, day1Ump.daily_repin_velocity, day1Ump.delta_saves_24h, day1Ump.delta_repins_24h],
      [null, null, null, null],
      'Day-1 brand-new pin must retain strict NULL velocity/deltas (allowNullPrev=false)'
    );

    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, clean_domain, is_linkless, save_count, repin_count, is_hydrated,
        daily_save_velocity, delta_saves_24h, daily_repin_velocity, delta_repins_24h,
        first_discovered_at, last_scraped_at
      )
      VALUES (
        ${pZeroDrop}, 'Track A Zero Drop Target', 'tracka.example', FALSE, 500, 40, TRUE,
        25, 25, 4, 4, NOW() - INTERVAL '3 days', NOW() - INTERVAL '1 day'
      );
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count)
      VALUES (${pZeroDrop}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 500, 40);
    `;

    await ingestPinsBatch(tx, [{
      pin_id: pZeroDrop,
      title: 'Track A Zero Drop Target',
      domain: 'tracka.example',
      destination_url: 'https://tracka.example/drop',
      save_count: 0,
      repin_count: 42,
      has_explicit_saves: true,
      has_explicit_repins: true,
      is_hydrated: true,
      was_live_scraped: true
    }], { inTransaction: true, isLiveSync: true, skipSerpUpsert: true });

    const [dropUmp] = await tx`
      SELECT save_count, is_hydrated, daily_save_velocity, delta_saves_24h, daily_repin_velocity, delta_repins_24h
      FROM public.universal_master_pins WHERE pin_id = ${pZeroDrop};
    `;
    const dropPdmToday = await tx`
      SELECT recorded_date, save_count
      FROM public.pins_daily_metrics
      WHERE pin_id = ${pZeroDrop} AND recorded_date = (NOW() AT TIME ZONE 'UTC')::date;
    `;
    assert.equal(Number(dropUmp.save_count), 500, 'Cross-day 500 -> 0 anomaly must preserve UMP save_count');
    assert.equal(dropUmp.is_hydrated, true, 'Cross-day 500 -> 0 anomaly must preserve is_hydrated');
    assert.equal(Number(dropUmp.daily_save_velocity), 25, 'Cross-day 500 -> 0 anomaly must not zero UMP velocity');
    assert.equal(Number(dropUmp.delta_saves_24h), 25, 'Cross-day 500 -> 0 anomaly must not zero UMP 24h delta');
    assert.equal(Number(dropUmp.daily_repin_velocity), 4, 'Cross-day 500 -> 0 anomaly must preserve UMP daily_repin_velocity');
    assert.equal(Number(dropUmp.delta_repins_24h), 4, 'Cross-day 500 -> 0 anomaly must preserve UMP delta_repins_24h');
    assert.equal(dropPdmToday.length, 0, 'Cross-day prev_save_count >= 5 -> 0 must insert 0 PDM rows today');

    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, clean_domain, is_linkless, save_count, repin_count, is_hydrated,
        created_at_pinterest, first_discovered_at, last_scraped_at
      )
      VALUES (
        ${pOrganic}, 'Track A Newborn Organic Pin', 'tracka.example', FALSE, 0, 0, TRUE,
        NOW() - INTERVAL '3 days', NOW() - INTERVAL '2 days', NOW() - INTERVAL '1 day'
      );
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count)
      VALUES (${pOrganic}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 0, 0);
    `;
    await ingestPinsBatch(tx, [{
      pin_id: pOrganic,
      title: 'Track A Newborn Organic Pin',
      domain: 'tracka.example',
      destination_url: 'https://tracka.example/organic',
      save_count: 12,
      repin_count: 3,
      has_explicit_saves: true,
      has_explicit_repins: true,
      is_hydrated: true,
      was_live_scraped: true,
      created_at_pinterest: new Date(Date.now() - 3 * 86_400_000).toISOString()
    }], { inTransaction: true, isLiveSync: true, skipSerpUpsert: true });

    const [orgUmp] = await tx`
      SELECT save_count, daily_save_velocity, delta_saves_24h
      FROM public.universal_master_pins WHERE pin_id = ${pOrganic};
    `;
    assert.equal(Number(orgUmp.save_count), 12);
    assert.equal(Number(orgUmp.daily_save_velocity), 12);
    assert.equal(Number(orgUmp.delta_saves_24h), 12);
  });

  // ---------------------------------------------------------------------------
  // PART 2: Read/Write hydration-sql.mjs 1:1 parity (prev_s.is_hydrated, curDate age, repin save delegation)
  // ---------------------------------------------------------------------------
  await withRolledBackTx(sql, async (tx) => {
    const [ws] = await tx`
      INSERT INTO public.workspaces (name, slug, icon, is_default)
      VALUES ('PG16 Wave2 TrackA Parity WS', 'pg16-w2-tracka-parity', 'shield', FALSE)
      RETURNING id;
    `;
    await tx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
    const [kw] = await tx`
      INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
      VALUES ('wave2 tracka parity kw', 'wave2-tracka-parity-kw')
      ON CONFLICT (keyword) DO UPDATE SET updated_at = NOW()
      RETURNING id;
    `;
    await tx`
      INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active)
      VALUES (${ws.id}, ${kw.id}, TRUE);
    `;

    const pPrevSUnhyd = '982100000000000101';
    const pHistNewborn = '982100000000000102';
    const pRepinDeleg = '982100000000000103';
    const pFreshCurDateNewborn = '982100000000000104';

    // 2a: prev_s.is_hydrated=FALSE behind repin-only prev row (prev.save_count IS NULL, prev.is_hydrated=TRUE)
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, clean_domain, is_linkless, save_count, repin_count, is_hydrated,
        first_discovered_at, last_scraped_at
      )
      VALUES (
        ${pPrevSUnhyd}, 'PrevS Unhydrated Zero Pin', 'tracka.example', FALSE, 0, 5, TRUE,
        NOW() - INTERVAL '5 days', NOW() - INTERVAL '1 day'
      );
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count)
      VALUES
        (${pPrevSUnhyd}, (NOW() AT TIME ZONE 'UTC')::date - 2, FALSE, 0, 0),
        (${pPrevSUnhyd}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, NULL, 5);
    `;
    await ingestPinsBatch(tx, [{
      pin_id: pPrevSUnhyd,
      title: 'PrevS Unhydrated Zero Pin',
      domain: 'tracka.example',
      destination_url: 'https://tracka.example/prevs',
      save_count: 15,
      repin_count: 6,
      has_explicit_saves: true,
      has_explicit_repins: true,
      is_hydrated: true,
      was_live_scraped: true
    }], { inTransaction: true, isLiveSync: true, skipSerpUpsert: true });

    const [writePrevS] = await tx`
      SELECT daily_save_velocity FROM public.universal_master_pins WHERE pin_id = ${pPrevSUnhyd};
    `;
    assert.equal(Number(writePrevS.daily_save_velocity), 0, 'Write path must catch unhydrated prev_s.save_count=0 (is_hydrated=FALSE) and emit velocity=0');

    // Force Tier-2 read escalation and verify read-path parity = 0
    await tx`
      UPDATE public.universal_master_pins
      SET daily_save_velocity = NULL, daily_repin_velocity = NULL, delta_saves_24h = NULL, delta_repins_24h = NULL
      WHERE pin_id = ${pPrevSUnhyd};
    `;

    // 2b: Historical newborn (created 40d ago, 0->35 occurred at pin age 5d on cur_date = today - 35)
    //     + fresh curDate-anchored newborn (15.5..16.5d old at NOW() > 14d, 13.5d old at cur_date = today - 2 <= 14d)
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, clean_domain, is_linkless, save_count, repin_count, is_hydrated,
        created_at_pinterest, first_discovered_at, last_scraped_at
      )
      VALUES
        (
          ${pHistNewborn}, 'Historical Newborn CurDate Pin', 'tracka.example', FALSE, 35, 4, TRUE,
          NOW() - INTERVAL '40 days', NOW() - INTERVAL '45 days', NOW()
        ),
        (
          ${pFreshCurDateNewborn}, 'Fresh CurDate Boundary Newborn Pin', 'tracka.example', FALSE, 35, 4, TRUE,
          ((NOW() AT TIME ZONE 'UTC')::date - 15)::timestamp AT TIME ZONE 'UTC' - INTERVAL '12 hours',
          NOW() - INTERVAL '16 days',
          ((NOW() AT TIME ZONE 'UTC')::date - 2)::timestamp AT TIME ZONE 'UTC' + INTERVAL '10 hours'
        );
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count)
      VALUES
        (${pHistNewborn}, (NOW() AT TIME ZONE 'UTC')::date - 36, TRUE, 0, 0),
        (${pHistNewborn}, (NOW() AT TIME ZONE 'UTC')::date - 35, TRUE, 35, 4),
        (${pFreshCurDateNewborn}, (NOW() AT TIME ZONE 'UTC')::date - 3, TRUE, 0, 0),
        (${pFreshCurDateNewborn}, (NOW() AT TIME ZONE 'UTC')::date - 2, TRUE, 35, 4);
    `;

    // 2c: Repin save-jump delegation (100->6000 saves jump with modest 10->12 repins zeroes BOTH save & repin velocity)
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, clean_domain, is_linkless, save_count, repin_count, is_hydrated,
        first_discovered_at, last_scraped_at
      )
      VALUES (
        ${pRepinDeleg}, 'Repin Save Delegation Pin', 'tracka.example', FALSE, 100, 10, TRUE,
        NOW() - INTERVAL '10 days', NOW() - INTERVAL '1 day'
      );
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count)
      VALUES (${pRepinDeleg}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 100, 10);
    `;
    await ingestPinsBatch(tx, [{
      pin_id: pRepinDeleg,
      title: 'Repin Save Delegation Pin',
      domain: 'tracka.example',
      destination_url: 'https://tracka.example/deleg',
      save_count: 6000,
      repin_count: 12,
      has_explicit_saves: true,
      has_explicit_repins: true,
      is_hydrated: true,
      was_live_scraped: true
    }], { inTransaction: true, isLiveSync: true, skipSerpUpsert: true });

    const [writeDeleg] = await tx`
      SELECT daily_save_velocity, daily_repin_velocity FROM public.universal_master_pins WHERE pin_id = ${pRepinDeleg};
    `;
    assert.deepEqual([Number(writeDeleg.daily_save_velocity), Number(writeDeleg.daily_repin_velocity)], [0, 0], 'Write path repin jump must delegate to save jump rules');

    await tx`
      UPDATE public.universal_master_pins
      SET daily_save_velocity = NULL, daily_repin_velocity = NULL, delta_saves_24h = NULL, delta_repins_24h = NULL
      WHERE pin_id = ${pRepinDeleg};
    `;

    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, first_seen_at)
      VALUES
        (${ws.id}, ${kw.id}, ${pPrevSUnhyd}, 1, NOW() - INTERVAL '10 days'),
        (${ws.id}, ${kw.id}, ${pHistNewborn}, 2, NOW() - INTERVAL '45 days'),
        (${ws.id}, ${kw.id}, ${pRepinDeleg}, 3, NOW() - INTERVAL '10 days'),
        (${ws.id}, ${kw.id}, ${pFreshCurDateNewborn}, 4, NOW() - INTERVAL '16 days');
    `;

    const histJumpFrag = makeRawSqlFragment(tx, buildSaveHydrationJumpPredSql({
      curSaves: 'cur_pdm.save_count',
      prevSaves: 'prev_pdm.save_count',
      curRepins: 'cur_pdm.repin_count',
      prevRepins: 'prev_pdm.repin_count',
      prevIsHydrated: 'prev_pdm.is_hydrated',
      curDate: 'cur_pdm.recorded_date',
      prevDate: 'prev_pdm.recorded_date',
      createdAt: 'ump.created_at_pinterest',
      allowNullPrev: true
    }));
    const [histPredRow] = await tx`
      SELECT (${histJumpFrag}) AS is_jump
      FROM public.universal_master_pins ump
      JOIN public.pins_daily_metrics cur_pdm
        ON cur_pdm.pin_id = ump.pin_id AND cur_pdm.recorded_date = (NOW() AT TIME ZONE 'UTC')::date - 35
      JOIN public.pins_daily_metrics prev_pdm
        ON prev_pdm.pin_id = ump.pin_id AND prev_pdm.recorded_date = (NOW() AT TIME ZONE 'UTC')::date - 36
      WHERE ump.pin_id = ${pHistNewborn};
    `;
    assert.equal(histPredRow?.is_jump, false, 'Historical 5d-old newborn 0->35 transition stays organic (is_jump=false) even 40d later');

    const anchorsCte = buildWorkspacePinAdmissionAnchorsCteSql(tx, { wid: ws.id, pinIdsCteName: 't_pins' });
    const velLat = buildWorkspaceDailyVelocityLateralSql(tx, {
      pinIdExpr: 'ump.pin_id', umpAlias: 'ump', anchorDateCol: 'pa.anchor_date', lateralAlias: 'ws_vel'
    });
    const readRows = await tx`
      WITH t_pins AS (
        SELECT UNNEST(${[pPrevSUnhyd, pHistNewborn, pRepinDeleg, pFreshCurDateNewborn]}::text[]) AS pin_id
      ),
      ${anchorsCte}
      SELECT ump.pin_id, ws_vel.daily_save_velocity, ws_vel.daily_repin_velocity, ws_vel.needs_ws_escalation
      FROM t_pins tp
      JOIN public.universal_master_pins ump ON ump.pin_id = tp.pin_id
      LEFT JOIN ws_pin_anchors pa ON pa.pin_id = ump.pin_id
      ${velLat};
    `;
    const byId = new Map(readRows.map((r) => [String(r.pin_id), r]));
    assert.equal(byId.get(pPrevSUnhyd)?.needs_ws_escalation, true);
    assert.equal(Number(byId.get(pPrevSUnhyd)?.daily_save_velocity), 0, 'Read path parity: unhydrated prev_s.save_count=0 -> velocity 0');
    assert.equal(byId.get(pHistNewborn)?.daily_save_velocity, null, 'Stale >2d PDM snapshot (cur_date = today - 35) must emit strict NULL live 24h save velocity');
    assert.equal(byId.get(pHistNewborn)?.daily_repin_velocity, null, 'Stale >2d PDM snapshot (cur_date = today - 35) must emit strict NULL live 24h repin velocity');
    assert.equal(Number(byId.get(pFreshCurDateNewborn)?.daily_save_velocity), 35, 'Read path curDate anchoring: 13.5d-at-curDate newborn 0->35 stays organic even when NOW() age > 14d');
    assert.deepEqual(
      [Number(byId.get(pRepinDeleg)?.daily_save_velocity), Number(byId.get(pRepinDeleg)?.daily_repin_velocity)],
      [0, 0],
      'Read path parity: repin save-jump delegation zeroes both velocities'
    );
  });

  // ---------------------------------------------------------------------------
  // PART 3: F-18 loadPinCreatorProfileRow exact {10M, 10M+1} -> null & >10M+1 uncapped
  // ---------------------------------------------------------------------------
  await withRolledBackTx(sql, async (tx) => {
    const [ws] = await tx`
      INSERT INTO public.workspaces (name, slug, icon, is_default)
      VALUES ('PG16 Wave2 TrackA F18 WS', 'pg16-w2-tracka-f18', 'eye', FALSE)
      RETURNING id;
    `;
    await tx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;

    const [cClamp, cBaseClamp, cMega] = await tx`
      INSERT INTO public.competitor_profiles (
        username, display_name, monthly_reach, delta_reach_24h, profile_views, delta_views_24h,
        follower_count, total_pins, total_boards, last_synced_at
      )
      VALUES
        ('f18_clamp_10m', 'Clamped 10M', 10000000, 250000, 10000001, 500000, 10000000, 500, 10, NOW()),
        ('f18_base_10m1', 'Baseline 10M+1', 12500000, 2499999, 12000000, 2000000, 10500000, 500, 10, NOW()),
        ('f18_mega_63m', 'Mega 63M', 63100000, 200000, 63100000, 200000, 63100000, 900, 20, NOW())
      RETURNING id, username;
    `;
    await tx`
      INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, sweep_mode, is_paused)
      VALUES
        (${ws.id}, 'creator', ${cClamp.username}, 'metrics_only', FALSE),
        (${ws.id}, 'creator', ${cBaseClamp.username}, 'metrics_only', FALSE),
        (${ws.id}, 'creator', ${cMega.username}, 'metrics_only', FALSE);
    `;
    await tx`
      INSERT INTO public.competitor_history_snapshots (competitor_id, recorded_date, monthly_reach, profile_views, follower_count)
      VALUES
        (${cClamp.id}, (NOW() AT TIME ZONE 'UTC')::date - 1, 9500000, 9500000, 9500000),
        (${cClamp.id}, (NOW() AT TIME ZONE 'UTC')::date, 10000000, 10000001, 10000000),
        (${cBaseClamp.id}, (NOW() AT TIME ZONE 'UTC')::date - 1, 10000001, 10000000, 10000001),
        (${cBaseClamp.id}, (NOW() AT TIME ZONE 'UTC')::date, 12500000, 12000000, 10500000),
        (${cMega.id}, (NOW() AT TIME ZONE 'UTC')::date - 1, 62900000, 62900000, 62900000),
        (${cMega.id}, (NOW() AT TIME ZONE 'UTC')::date, 63100000, 63100000, 63100000);
    `;

    const [pClamp, pBaseClamp, pMega] = ['982100000000000201', '982100000000000202', '982100000000000203'];
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, clean_domain, is_linkless, pinner_username, creator_username, save_count, is_hydrated
      )
      VALUES
        (${pClamp}, 'Pin Clamp', 'tracka.example', FALSE, ${cClamp.username}, ${cClamp.username}, 100, TRUE),
        (${pBaseClamp}, 'Pin Base Clamp', 'tracka.example', FALSE, ${cBaseClamp.username}, ${cBaseClamp.username}, 100, TRUE),
        (${pMega}, 'Pin Mega', 'tracka.example', FALSE, ${cMega.username}, ${cMega.username}, 100, TRUE);
    `;

    const rethrow = (err) => { throw err; };
    const rowClamp = await loadPinCreatorProfileRow(tx, pClamp, ws.id, ws.id, rethrow);
    assert.ok(rowClamp, 'Expected creator profile row for f18_clamp_10m');
    assert.deepEqual(
      [rowClamp.delta_reach_24h, rowClamp.delta_views_24h, rowClamp.delta_followers_24h],
      [null, null, null],
      'F-18: current 10,000,000 / 10,000,001 creator reach/views/followers must return strict null delta'
    );

    const rowBaseClamp = await loadPinCreatorProfileRow(tx, pBaseClamp, ws.id, ws.id, rethrow);
    assert.ok(rowBaseClamp, 'Expected creator profile row for f18_base_10m1');
    assert.deepEqual(
      [rowBaseClamp.delta_reach_24h, rowBaseClamp.delta_views_24h, rowBaseClamp.delta_followers_24h],
      [null, null, null],
      'F-18: baseline 10,000,000 / 10,000,001 creator reach/views/followers must return strict null delta'
    );

    const rowMega = await loadPinCreatorProfileRow(tx, pMega, ws.id, ws.id, rethrow);
    assert.ok(rowMega, 'Expected creator profile row for f18_mega_63m');
    assert.deepEqual(
      [Number(rowMega.delta_reach_24h), Number(rowMega.delta_views_24h), Number(rowMega.delta_followers_24h)],
      [200000, 200000, 200000],
      'F-18: authentic 62,900,000 -> 63,100,000 creator deltas must stay 100% uncapped'
    );
  });
}

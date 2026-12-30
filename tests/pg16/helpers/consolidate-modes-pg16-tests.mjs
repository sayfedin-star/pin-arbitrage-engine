/**
 * tests/pg16/helpers/consolidate-modes-pg16-tests.mjs
 *
 * Real PostgreSQL 16 E2E Verification Suite for PR-A Pre-Train #9 Stabilization (`<= 450 NL`,
 * LF-only, 0 BOM, 0 `node:fs`):
 *  1. `runKeywordFleetConsolidate` & `consolidateGlobalBroadcast` across global broadcast,
 *     targeted CSV, and workspace-isolated intake batches (`WS1 === WSN`) with SERP-only
 *     (`serp_crawl_enabled=TRUE, velocity_tracking_enabled=FALSE`) campaigns — proving `0`
 *     `42703` (`kf_a.is_paused`) failures on real PG16.
 *  2. `preloadPhase1AShardData` `activeNewbornCampaignFilterSql` parity on real PG16.
 *  3. Phase-1B forensics work-batch retention (`unfinishedBatches > 0`) vs clean deletion
 *     (`unfinishedBatches === 0`) during `runKeywordFleetConsolidate` on real PG16.
 *  4. Unconditional Wake-Shield `collectWakeShieldState` `INSERT ... ON CONFLICT DO UPDATE`
 *     miss escalation (`armed=false`, Night 1 -> same-day dedup -> Night 2 `consecutive_misses=2`)
 *     inside a rolled-back savepoint/transaction on real PG16.
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import { OVERNIGHT_STATE_CACHE_KIND } from '../../../src/modules/overnight/overnight-state-store.mjs';
import { consolidateGlobalBroadcast } from '../../../scripts/lib/keyword-fleet-consolidate-modes.mjs';
import { runKeywordFleetConsolidate } from '../../../scripts/lib/keyword-fleet-consolidate.mjs';
import { saveDailyPulseManifestSnapshot } from '../../../scripts/lib/keyword-fleet-manifest.mjs';
import { resetDailyPulseScopeResumeBudget } from '../../../scripts/lib/keyword-fleet-resume.mjs';
import { preloadPhase1AShardData } from '../../../scripts/lib/keyword-velocity-db.mjs';
import { collectPhase1BTelemetry, collectWakeShieldState } from '../../../scripts/lib/overnight-digest-queries.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_consolidate_modes_rollback__');

async function withRolledBackTx(sql, fn) {
  try {
    await sql.begin(async (tx) => { await fn(tx); throw ROLLBACK_SENTINEL; });
  } catch (err) {
    if (err !== ROLLBACK_SENTINEL) throw err;
  }
}

export async function runConsolidateModesPg16Tests(sql) {
  const tag = `pr15_cm_${Date.now()}`;
  const createdWsIds = [];
  const createdKwIds = [];
  const createdPinIds = [];
  const createdRunKeys = [];
  const todayUtc = new Date().toISOString().slice(0, 10);
  const resumeCounterKey = `daily_pulse_resume_count:${todayUtc}`;

  try {
    // 1. Seed 2 isolated workspaces (WS-A & WS-B) for WS1 === WSN symmetry
    const [wsA] = await sql`
      INSERT INTO public.workspaces (name, slug, icon, is_default)
      VALUES (${`PR15 Consolidate A ${tag}`}, ${`${tag}_a`}, 'zap', FALSE)
      RETURNING id::int AS id;
    `;
    const [wsB] = await sql`
      INSERT INTO public.workspaces (name, slug, icon, is_default)
      VALUES (${`PR15 Consolidate B ${tag}`}, ${`${tag}_b`}, 'zap', FALSE)
      RETURNING id::int AS id;
    `;
    const widA = Number(wsA.id);
    const widB = Number(wsB.id);
    createdWsIds.push(widA, widB);
    await sql`INSERT INTO public.workspace_settings (workspace_id) VALUES (${widA}), (${widB});`;

    // Folders in WS-A: SERP-only, Velocity+Newborn, All-Paused; Folder in WS-B: SERP-only
    const [fSerpOnly] = await sql`
      INSERT INTO public.keyword_folders (workspace_id, name, serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled)
      VALUES (${widA}, ${`SERP Only ${tag}`}, TRUE, FALSE, FALSE)
      RETURNING id::int AS id;
    `;
    const [fVelNb] = await sql`
      INSERT INTO public.keyword_folders (workspace_id, name, serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled)
      VALUES (${widA}, ${`Vel NB ${tag}`}, FALSE, TRUE, TRUE)
      RETURNING id::int AS id;
    `;
    const [fPaused] = await sql`
      INSERT INTO public.keyword_folders (workspace_id, name, serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled)
      VALUES (${widA}, ${`Paused ${tag}`}, FALSE, FALSE, FALSE)
      RETURNING id::int AS id;
    `;
    const [fWsB] = await sql`
      INSERT INTO public.keyword_folders (workspace_id, name, serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled)
      VALUES (${widB}, ${`WSB SERP ${tag}`}, TRUE, TRUE, FALSE)
      RETURNING id::int AS id;
    `;

    const kwTextSerp = `pr15 serp only ${tag}`;
    const kwTextVel = `pr15 vel nb ${tag}`;
    const kwTextPaused = `pr15 paused ${tag}`;
    const kwTextWsB = `pr15 wsb serp ${tag}`;
    const batchA = `intake_ws_${widA}_${tag.slice(-8)}`;
    const batchB = `intake_ws_${widB}_${tag.slice(-8)}`;

    const kwRows = await sql`
      INSERT INTO public.tracked_keywords (keyword, category)
      VALUES (${kwTextSerp}, 'Home'), (${kwTextVel}, 'Home'), (${kwTextPaused}, 'Home'), (${kwTextWsB}, 'Home')
      RETURNING id::int AS id, keyword;
    `;
    const kwByText = new Map(kwRows.map((r) => [r.keyword, Number(r.id)]));
    const kidSerp = kwByText.get(kwTextSerp);
    const kidVel = kwByText.get(kwTextVel);
    const kidPaused = kwByText.get(kwTextPaused);
    const kidWsB = kwByText.get(kwTextWsB);
    createdKwIds.push(kidSerp, kidVel, kidPaused, kidWsB);

    await sql`
      INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, last_crawled_at, last_crawl_status, metadata)
      VALUES
        (${widA}, ${kidSerp}, TRUE, NOW(), 'ok', ${jsonbParam(sql, { intake_batch_id: batchA })}),
        (${widA}, ${kidVel}, TRUE, NOW(), 'ok', ${jsonbParam(sql, {})}),
        (${widA}, ${kidPaused}, TRUE, NOW(), 'ok', ${jsonbParam(sql, { intake_batch_id: batchA })}),
        (${widB}, ${kidWsB}, TRUE, NOW(), 'ok', ${jsonbParam(sql, { intake_batch_id: batchB })});
    `;
    await sql`
      INSERT INTO public.keyword_folder_items (workspace_id, folder_id, keyword_id, is_active)
      VALUES
        (${widA}, ${fSerpOnly.id}, ${kidSerp}, TRUE),
        (${widA}, ${fVelNb.id}, ${kidVel}, TRUE),
        (${widA}, ${fPaused.id}, ${kidPaused}, TRUE),
        (${widB}, ${fWsB.id}, ${kidWsB}, TRUE);
    `;

    // Seed live hydrated pins on universal_master_pins + keyword_serp_positions
    const pinSerp = String(950000000000 + (widA * 10) + 1);
    const pinVel = String(950000000000 + (widA * 10) + 2);
    const pinWsB = String(950000000000 + (widB * 10) + 3);
    createdPinIds.push(pinSerp, pinVel, pinWsB);

    await sql`
      INSERT INTO public.universal_master_pins (
        pin_id, title, save_count, repin_count, daily_save_velocity, is_hydrated,
        created_at_pinterest, last_scraped_at, visual_annotations, metadata
      )
      VALUES
        (${pinSerp}, 'SERP Pin', 400, 40, 12, TRUE, NOW() - INTERVAL '10 days', NOW(), ${jsonbParam(sql, ['decor'])}, ${jsonbParam(sql, {})}),
        (${pinVel}, 'Vel Pin', 900, 90, 25, TRUE, NOW() - INTERVAL '10 days', NOW(), ${jsonbParam(sql, ['decor'])}, ${jsonbParam(sql, {})}),
        (${pinWsB}, 'WSB Pin', 500, 50, 15, TRUE, NOW() - INTERVAL '10 days', NOW(), ${jsonbParam(sql, ['decor'])}, ${jsonbParam(sql, {})})
      ON CONFLICT (pin_id) DO NOTHING;
    `;
    await sql`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, auth_last_seen_at)
      VALUES
        (${widA}, ${kidSerp}, ${pinSerp}, 1, FALSE, NOW()),
        (${widA}, ${kidVel}, ${pinVel}, 1, FALSE, NOW()),
        (${widB}, ${kidWsB}, ${pinWsB}, 1, FALSE, NOW());
    `;

    // 2. Real PG16 E2E: consolidateGlobalBroadcast (global, targeted CSV, intake WS-A & WS-B)
    const bcGlobal = await consolidateGlobalBroadcast(sql, {}, widA, 'all', '');
    assert.deepEqual(bcGlobal.keywordIds, [kidVel], 'Global broadcast includes velocity-enabled campaign only');

    const bcTargeted = await consolidateGlobalBroadcast(sql, {}, widA, `${kwTextSerp}, ${kwTextPaused}`, '');
    assert.deepEqual(bcTargeted.keywordIds, [kidSerp], 'Targeted CSV includes SERP-only campaign without 42703 and excludes all-paused');

    const bcIntakeA = await consolidateGlobalBroadcast(sql, {}, widA, '', batchA);
    assert.deepEqual(bcIntakeA.keywordIds, [kidSerp], 'WS-A intake includes SERP-only campaign and excludes paused & WS-B');

    const bcIntakeB = await consolidateGlobalBroadcast(sql, {}, widB, '', batchB);
    assert.deepEqual(bcIntakeB.keywordIds, [kidWsB], 'WS-B intake is strictly isolated (WS1 === WSN)');

    // 3. Real PG16 E2E: runKeywordFleetConsolidate across global, targeted, and intake modes (zero 42703!)
    const rGlobal = await runKeywordFleetConsolidate({
      sql, env: { MODE: 'keyword_sweep', TARGET_KEYWORD: 'all', WORKSPACE_ID: String(widA), STAGE1B_RESULT: 'skipped' }
    });
    assert.deepEqual([rGlobal.skipped, rGlobal.phase1b_incomplete_terminal], [false, false]);

    const rTargeted = await runKeywordFleetConsolidate({
      sql, env: { MODE: 'keyword_sweep', TARGET_KEYWORD: `${kwTextSerp}, ${kwTextPaused}`, WORKSPACE_ID: String(widA), STAGE1B_RESULT: 'skipped' }
    });
    assert.deepEqual([rTargeted.skipped, rTargeted.phase1b_incomplete_terminal], [false, false]);

    const rIntake = await runKeywordFleetConsolidate({
      sql, env: { MODE: 'keyword_sweep', WORKSPACE_ID: String(widA), INTAKE_BATCH_ID: batchA, STAGE1B_RESULT: 'skipped' }
    });
    assert.deepEqual([rIntake.skipped, rIntake.phase1b_incomplete_terminal], [false, false]);

    // 4. Real PG16 E2E: preloadPhase1AShardData activeNewbornCampaignFilterSql parity
    const preA = await preloadPhase1AShardData(sql, [kidSerp, kidVel, kidPaused], { explicitWorkspaceId: widA, explicitMaxSerpPins: 25 });
    assert.equal(preA.crawlContextByWsKw.get(`${widA}:${kidSerp}`)?.newborn_enabled_folder_id, null);
    assert.equal(Number(preA.crawlContextByWsKw.get(`${widA}:${kidVel}`)?.newborn_enabled_folder_id), Number(fVelNb.id));
    assert.equal(preA.crawlContextByWsKw.get(`${widA}:${kidPaused}`)?.newborn_enabled_folder_id, null);

    // 5. Real PG16 E2E: Phase-1B forensics work-batch retention vs clean cleanup
    const runClean = `pr15:clean:${tag}`;
    const runUnfinished = `pr15:unfin:${tag}`;
    createdRunKeys.push(runClean, runUnfinished);

    await sql`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, workspace_id, mode, pin_ids, status, completed_at)
      VALUES (${runClean}, 0, ${widA}, 'keyword_sweep', ARRAY[${pinVel}]::text[], 'completed', NOW());
    `;
    const cleanOut = await runKeywordFleetConsolidate({
      sql, env: { MODE: 'keyword_sweep', TARGET_KEYWORD: 'all', WORKSPACE_ID: String(widA), MANIFEST_KEY: runClean, STAGE1A_RESULT: 'success', STAGE1B_RESULT: 'success' }
    });
    assert.equal(cleanOut.phase1b_incomplete_terminal, false);
    const [cleanRem] = await sql`SELECT COUNT(*)::int AS cnt FROM public.phase1b_work_batches WHERE run_key = ${runClean};`;
    assert.equal(cleanRem.cnt, 0, 'Completed phase1b_work_batches must be cleaned up');

    // Mark pinVel unhydrated and exhaust daily resume cap so consolidate reaches terminal incomplete state
    const scopeKeyA = `w${widA}:global`;
    await sql`UPDATE public.universal_master_pins SET is_hydrated = FALSE WHERE pin_id = ${pinVel};`;
    await sql`
      INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      VALUES (
        'daily_pulse_resume_count', 'GL', ${resumeCounterKey},
        ${jsonbParam(sql, { resume_count: 2, resume_count_by_scope: { [scopeKeyA]: 2 }, last_remaining_by_scope: { [scopeKeyA]: 1 } })},
        NOW() + INTERVAL '24 hours', NOW()
      )
      ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
        payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at, updated_at = NOW();
    `;
    await sql`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, workspace_id, mode, pin_ids, status)
      VALUES (${runUnfinished}, 0, ${widA}, 'keyword_sweep', ARRAY[${pinVel}]::text[], 'pending');
    `;
    const unfinOut = await runKeywordFleetConsolidate({
      sql, env: { MODE: 'keyword_sweep', TARGET_KEYWORD: 'all', WORKSPACE_ID: String(widA), MANIFEST_KEY: runUnfinished, STAGE1A_RESULT: 'success', STAGE1B_RESULT: 'success', TRIGGER_SOURCE: 'manual' }
    });
    const [unfinRem] = await sql`SELECT COUNT(*)::int AS cnt FROM public.phase1b_work_batches WHERE run_key = ${runUnfinished};`;
    assert.equal(unfinRem.cnt, 1, 'Unfinished phase1b_work_batches must be RETAINED for forensics');
    assert.equal(unfinOut.phase1b_incomplete_terminal, true, 'Capped unfinished batch + remaining_due > 0 must set phase1b_incomplete_terminal=true');

    // 6. Real PG16 E2E: Unconditional Wake-Shield collectWakeShieldState INSERT ... ON CONFLICT DO UPDATE (rolled back)
    await withRolledBackTx(sql, async (tx) => {
      await tx`
        DELETE FROM public.trends_cache
        WHERE cache_kind = ${OVERNIGHT_STATE_CACHE_KIND} AND country = 'US' AND filter_key = 'wake_shield_state';
      `;
      const day1 = await collectWakeShieldState(tx, { utcDate: '2026-12-27', triggerOrigin: 'github_schedule', nowMs: Date.parse('2026-12-27T03:20:00Z') });
      const day1Dup = await collectWakeShieldState(tx, { utcDate: '2026-12-27', triggerOrigin: 'github_schedule', nowMs: Date.parse('2026-12-27T03:30:00Z') });
      const day2 = await collectWakeShieldState(tx, { utcDate: '2026-12-28', triggerOrigin: 'github_schedule', nowMs: Date.parse('2026-12-28T03:20:00Z') });
      assert.deepEqual([day1.armed, day1.consecutive_misses, day1Dup.consecutive_misses, day2.armed, day2.consecutive_misses], [false, 1, 1, false, 2]);
      // RT-NEW-16: same-day fired wake_shield_cron prevents false consecutive_misses bump on 03:17 backup rescue
      await tx`
        UPDATE public.trends_cache
        SET payload = ${jsonbParam(tx, { armed: true, last_fired_utc_date: '2026-12-29', last_fired_at: '2026-12-29T01:17:01Z', consecutive_misses: 0, last_miss_utc_date: null })}
        WHERE cache_kind = ${OVERNIGHT_STATE_CACHE_KIND} AND country = 'US' AND filter_key = 'wake_shield_state';
      `;
      const sameDay = await collectWakeShieldState(tx, { utcDate: '2026-12-29', triggerOrigin: 'github_schedule', nowMs: Date.parse('2026-12-29T03:20:00Z') });
      assert.deepEqual([sameDay.consecutive_misses, sameDay.last_miss_utc_date], [0, null]);

      // 7. Real PG16 E2E: AIS-RT-08 scoped manifest isolation (rejects manual + untagged rows) + AIS-RT-03 ghost-row DELETE
      const mDay = `pr15:man:${tag}`;
      const mOv = `pr15:ov:${tag}`;
      const mUntagged = `pr15:untagged:${tag}`;
      await tx`
        INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
        VALUES ('daily_pulse_manifest', 'GL', ${mUntagged}, ${jsonbParam(tx, { phase1b_pin_count: 5, phase1b_batch_count: 1 })}, NOW() + INTERVAL '24 hours', NOW());
      `;
      await saveDailyPulseManifestSnapshot(tx, { key: mDay, workspaceId: widA, targetUtcDate: todayUtc, triggerSource: 'manual', scopeKey: `w${widA}:global` });
      await tx`UPDATE public.trends_cache SET payload = payload || '{"transient_deferred_count":99}'::jsonb WHERE cache_kind = 'daily_pulse_manifest' AND country = 'GL' AND filter_key = ${mDay};`;
      await saveDailyPulseManifestSnapshot(tx, { key: mOv, workspaceId: widA, targetUtcDate: todayUtc, triggerSource: 'overnight', scopeKey: `w${widA}:global` });
      await tx`UPDATE public.trends_cache SET payload = payload || '{"transient_deferred_count":7}'::jsonb WHERE cache_kind = 'daily_pulse_manifest' AND country = 'GL' AND filter_key = ${mOv};`;
      const scopedTel = await collectPhase1BTelemetry(tx, { utcDate: todayUtc, workspaceId: widA, warnings: [], env: { STAGE1_RESULT: 'success', STAGE1_REMAINING_DUE: '0' } });
      assert.deepEqual([scopedTel.manifest_count, scopedTel.latest_transient_deferred, scopedTel.pidgets_deferred], [1, 7, 7]);
      await resetDailyPulseScopeResumeBudget(tx, { todayUtcIso: todayUtc, workspaceId: widA });
      const [ghostRem] = await tx`SELECT COUNT(*)::int AS cnt FROM public.trends_cache WHERE cache_kind = 'daily_pulse_resume_count' AND country = 'GL' AND filter_key = ${resumeCounterKey};`;
      assert.equal(ghostRem.cnt, 0, 'Resetting sole scope must DELETE ghost counter row');
    });
  } finally {
    if (createdRunKeys.length > 0) {
      await sql`DELETE FROM public.phase1b_work_batches WHERE run_key = ANY(${createdRunKeys}::text[]);`;
    }
    if (createdWsIds.length > 0) {
      await sql`DELETE FROM public.workspaces WHERE id = ANY(${createdWsIds}::int[]);`;
    }
    if (createdKwIds.length > 0) {
      await sql`DELETE FROM public.tracked_keywords WHERE id = ANY(${createdKwIds}::int[]);`;
    }
    if (createdPinIds.length > 0) {
      await sql`DELETE FROM public.universal_master_pins WHERE pin_id = ANY(${createdPinIds}::text[]);`;
    }
    await sql`DELETE FROM public.trends_cache WHERE cache_kind = 'daily_pulse_resume_count' AND country = 'GL' AND filter_key = ${resumeCounterKey};`;
  }
}

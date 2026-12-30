/**
 * tests/pg16/helpers/pr16b-stage8-digest-and-guard-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Verification Suite for PR-16B Lane 3 (`<= 360/490 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  (1) `phase1a-due-sql.mjs` exact parity between `evaluatePhase1AResumeCore` and `collectPhase1AAuthTelemetry`
 *      across active SERP folders, `serp_crawl_enabled = FALSE` paused folders, ungrouped active keywords,
 *      `'ok'` vs `'partial'`/`'soft_blocked'`, and `K = 0` vs `K = 1` multi-workspace (`WS-A` & `WS-B`).
 *  (2) Real `public.phase1b_work_batches` (`cardinality(pin_ids)`, `chk_p1b_wb_state_coherence`) &
 *      `public.trends_cache` (`daily_pulse_manifest`) cross-train timestamp + `github_run_id` isolation.
 *  (3) Pre-Agreed Contract C2: real `public.trends_cache` (`overnight_state` `run_guard:<UTC_DATE>`)
 *      manual `claimDailyGuard: true` -> cron suppression -> manual takeover -> `markOvernightDailyRunCompleted`.
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import {
  activePhase1aKeywordScopeSql,
  isPhase1aCompletedFreshSql,
  isPhase1aDueSql
} from '../../../src/modules/keywords/phase1a-due-sql.mjs';
import {
  OVERNIGHT_STATE_CACHE_KIND,
  claimOvernightDailyRunGuard,
  markOvernightDailyRunCompleted
} from '../../../src/modules/overnight/overnight-state-store.mjs';
import { evaluatePhase1AResumeCore } from '../../../scripts/lib/keyword-fleet-phase1a-resume.mjs';
import {
  collectPhase1AAuthTelemetry,
  collectPhase1BTelemetry,
  collectPhase1BWorkBatchOrphans
} from '../../../scripts/lib/overnight-digest-queries.mjs';
import { evaluateOvernightAnomalies } from '../../../scripts/overnight-digest.mjs';

async function provePhase1ADueSsotParityPg16(sql, tag) {
  const createdWsIds = [];
  const createdKwIds = [];
  const todayUtc = new Date().toISOString().slice(0, 10);
  const resumeKey = `daily_pulse_phase1a_resume_count:${todayUtc}`;

  try {
    // WS-A: K=0 Guest-only workspace; WS-B: K=1 Cookie-enabled workspace
    const [wsA] = await sql`
      INSERT INTO public.workspaces (name, slug, icon, is_default)
      VALUES (${`PR16B P1A K0 ${tag}`}, ${`${tag}_k0`}, 'zap', FALSE)
      RETURNING id::int AS id;`;
    const [wsB] = await sql`
      INSERT INTO public.workspaces (name, slug, icon, is_default)
      VALUES (${`PR16B P1A K1 ${tag}`}, ${`${tag}_k1`}, 'zap', FALSE)
      RETURNING id::int AS id;`;
    const widA = Number(wsA.id);
    const widB = Number(wsB.id);
    createdWsIds.push(widA, widB);
    await sql`INSERT INTO public.workspace_settings (workspace_id) VALUES (${widA}), (${widB});`;
    await sql`
      INSERT INTO public.workspace_cookie_pool (workspace_id, label, cookie_enc, cookie_health, is_enabled)
      VALUES (${widB}, 'PR16B Primary', 'enc:v1:pr16b_dummy_ciphertext', 'valid', TRUE);`;

    const [fActA] = await sql`
      INSERT INTO public.keyword_folders (workspace_id, name, serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled)
      VALUES (${widA}, ${`Active SERP A ${tag}`}, TRUE, FALSE, TRUE) RETURNING id::int AS id;`;
    const [fPausedA] = await sql`
      INSERT INTO public.keyword_folders (workspace_id, name, serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled)
      VALUES (${widA}, ${`Paused SERP A ${tag}`}, FALSE, FALSE, TRUE) RETURNING id::int AS id;`;
    const [fActB] = await sql`
      INSERT INTO public.keyword_folders (workspace_id, name, serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled)
      VALUES (${widB}, ${`Active SERP B ${tag}`}, TRUE, FALSE, TRUE) RETURNING id::int AS id;`;
    const [fPausedB] = await sql`
      INSERT INTO public.keyword_folders (workspace_id, name, serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled)
      VALUES (${widB}, ${`Paused SERP B ${tag}`}, FALSE, FALSE, TRUE) RETURNING id::int AS id;`;

    const kwNames = [
      `pr16b_a_ok_${tag}`, `pr16b_a_ungroup_ok_${tag}`, `pr16b_a_paused_due_${tag}`,
      `pr16b_b_ok_${tag}`, `pr16b_b_partial_${tag}`, `pr16b_b_softblk_${tag}`,
      `pr16b_b_ungroup_due_${tag}`, `pr16b_b_paused_due_${tag}`, `pr16b_b_inactive_${tag}`
    ];
    const kwRows = await sql`
      INSERT INTO public.tracked_keywords (keyword, category)
      SELECT unnest(${kwNames}::text[]), 'Home'
      RETURNING id::int AS id, keyword;`;
    const kw = new Map(kwRows.map((r) => [r.keyword, Number(r.id)]));
    createdKwIds.push(...kw.values());

    // WS-A (K=0): 2 active SERP-eligible ('ok' today: 1 in active folder + 1 ungrouped), 1 in paused SERP folder (never crawled -> must be EXCLUDED)
    await sql`
      INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, last_crawled_at, last_guest_crawled_at, last_crawl_status)
      VALUES
        (${widA}, ${kw.get(kwNames[0])}, TRUE, NOW(), NOW(), 'ok'),
        (${widA}, ${kw.get(kwNames[1])}, TRUE, NOW(), NOW(), 'ok'),
        (${widA}, ${kw.get(kwNames[2])}, TRUE, NULL, NULL, 'pending');`;
    await sql`
      INSERT INTO public.keyword_folder_items (workspace_id, folder_id, keyword_id, is_active)
      VALUES
        (${widA}, ${fActA.id}, ${kw.get(kwNames[0])}, TRUE),
        (${widA}, ${fPausedA.id}, ${kw.get(kwNames[2])}, TRUE);`;

    // WS-B (K=1): 1 'ok' today, 1 'partial' (guest-crawled today -> STILL DUE), 1 'soft_blocked' (guest-crawled today -> STILL DUE),
    //             1 ungrouped yesterday 'ok' (STILL DUE), 1 paused SERP folder (EXCLUDED), 1 inactive wk (EXCLUDED)
    await sql`
      INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, last_crawled_at, last_auth_crawled_at, last_guest_crawled_at, last_crawl_status)
      VALUES
        (${widB}, ${kw.get(kwNames[3])}, TRUE, NOW(), NOW(), NOW(), 'ok'),
        (${widB}, ${kw.get(kwNames[4])}, TRUE, NOW(), NULL, NOW(), 'partial'),
        (${widB}, ${kw.get(kwNames[5])}, TRUE, NOW(), NULL, NOW(), 'soft_blocked'),
        (${widB}, ${kw.get(kwNames[6])}, TRUE, NOW() - INTERVAL '2 days', NOW() - INTERVAL '2 days', NOW() - INTERVAL '2 days', 'ok'),
        (${widB}, ${kw.get(kwNames[7])}, TRUE, NULL, NULL, NULL, 'pending'),
        (${widB}, ${kw.get(kwNames[8])}, FALSE, NULL, NULL, NULL, 'pending');`;
    await sql`
      INSERT INTO public.keyword_folder_items (workspace_id, folder_id, keyword_id, is_active)
      VALUES
        (${widB}, ${fActB.id}, ${kw.get(kwNames[3])}, TRUE),
        (${widB}, ${fActB.id}, ${kw.get(kwNames[4])}, TRUE),
        (${widB}, ${fActB.id}, ${kw.get(kwNames[5])}, TRUE),
        (${widB}, ${fPausedB.id}, ${kw.get(kwNames[7])}, TRUE),
        (${widB}, ${fActB.id}, ${kw.get(kwNames[8])}, TRUE);`;

    // 1. K=0 WS-A: both resume evaluator and Stage 8 digest agree 2 active / 2 ok / 0 due (paused excluded), 0 anomalies!
    const resA = await evaluatePhase1AResumeCore(sql, {
      env: { STAGE1A_RESULT: 'success' }, phase1aSoftWallClockHit: false, inDagResume: true, todayUtcIso: todayUtc, workspaceId: widA
    });
    const digA = await collectPhase1AAuthTelemetry(sql, { utcDate: todayUtc, workspaceId: widA, warnings: [] });
    assert.deepEqual(
      [resA.remaining_phase1a_due, digA.active_keywords_total, digA.active_crawled_today, digA.uncrawled_keywords_today, digA.coverage_ratio, digA.cookie_enabled_workspaces],
      [0, 2, 2, 0, 1, 0]
    );
    const evA = evaluateOvernightAnomalies({ cookie_pool: { total_cookies: 0, enabled_cookies: 0, healthy_count: 0 }, phase1a_auth: digA });
    assert.deepEqual([evA.severity, evA.anomalies.length], ['ok', 0]);

    // 2. K=1 WS-B: exact parity — 4 active SERP-eligible (1 ok, 3 due: partial + soft_blocked + stale ungrouped; paused & inactive excluded)
    const resB = await evaluatePhase1AResumeCore(sql, {
      env: { STAGE1A_RESULT: 'success' }, phase1aSoftWallClockHit: false, inDagResume: true, todayUtcIso: todayUtc, workspaceId: widB
    });
    const digB = await collectPhase1AAuthTelemetry(sql, { utcDate: todayUtc, workspaceId: widB, warnings: [] });
    assert.deepEqual(
      [resB.remaining_phase1a_due, digB.active_keywords_total, digB.active_crawled_today, digB.uncrawled_keywords_today, digB.coverage_ratio, digB.cookie_enabled_workspaces],
      [3, 4, 1, 3, 0.25, 1]
    );
    assert.equal(resB.remaining_phase1a_due, digB.uncrawled_keywords_today, 'Exact SSOT parity between resume evaluator and digest');

    // 3. Direct SQL verification of guest_only claimMode & staleBeforeIso + folderId scope on real PG16
    const [guestOnlyCounts] = await sql`
      SELECT
        COUNT(*) FILTER (WHERE ${isPhase1aCompletedFreshSql(sql, { wkAlias: 'wk', utcDate: todayUtc, claimMode: 'guest_only' })})::int AS guest_done,
        COUNT(*) FILTER (WHERE ${isPhase1aDueSql(sql, { wkAlias: 'wk', utcDate: todayUtc, claimMode: 'guest_only' })})::int AS guest_due
      FROM public.workspace_keywords wk
      WHERE wk.workspace_id = ${widB} AND wk.is_active = TRUE
        AND ${activePhase1aKeywordScopeSql(sql, { wkAlias: 'wk', folderId: fActB.id })};`;
    assert.deepEqual([guestOnlyCounts.guest_done, guestOnlyCounts.guest_due], [3, 0], 'Folder B guest_only counts all 3 guest-crawled rows fresh');
  } finally {
    await sql`DELETE FROM public.trends_cache WHERE cache_kind = 'daily_pulse_phase1a_resume_count' AND country = 'GL' AND filter_key = ${resumeKey};`;
    if (createdWsIds.length > 0) await sql`DELETE FROM public.workspaces WHERE id = ANY(${createdWsIds}::int[]);`;
    if (createdKwIds.length > 0) await sql`DELETE FROM public.tracked_keywords WHERE id = ANY(${createdKwIds}::int[]);`;
  }
}

async function provePhase1BWorkBatchOrphansAndManifestFencePg16(sql, tag) {
  const createdWsIds = [];
  const createdRunKeys = [];
  const createdManifestKeys = [];
  const utcDate = '2026-12-29';
  const runStartIso = '2026-12-29T10:53:00.000Z';

  try {
    const [wsA] = await sql`
      INSERT INTO public.workspaces (name, slug, icon, is_default)
      VALUES (${`PR16B P1B A ${tag}`}, ${`${tag}_p1ba`}, 'zap', FALSE) RETURNING id::int AS id;`;
    const [wsB] = await sql`
      INSERT INTO public.workspaces (name, slug, icon, is_default)
      VALUES (${`PR16B P1B B ${tag}`}, ${`${tag}_p1bb`}, 'zap', FALSE) RETURNING id::int AS id;`;
    const widA = Number(wsA.id);
    const widB = Number(wsB.id);
    createdWsIds.push(widA, widB);
    await sql`INSERT INTO public.workspace_settings (workspace_id) VALUES (${widA}), (${widB});`;

    // State-coherent phase1b_work_batches rows (strictly respecting chk_p1b_wb_state_coherence)
    const rkStale = `pr16b:stale:${tag}`;
    const rkCurr = `pr16b:curr:${tag}`;
    const rkCurrSeed = `pr16b:seed:${tag}`;
    const rkOtherWs = `pr16b:otherws:${tag}`;
    createdRunKeys.push(rkStale, rkCurr, rkCurrSeed, rkOtherWs);

    await sql`
      INSERT INTO public.phase1b_work_batches (run_key, mode, workspace_id, batch_no, priority_tier, pin_ids, status, created_at)
      VALUES
        (${rkStale}, 'keyword_sweep', ${widA}, -1, 2, ARRAY[]::text[], 'seeded', '2026-12-29T02:45:00Z'::timestamptz),
        (${rkStale}, 'keyword_sweep', ${widA}, 0, 1, ARRAY['960000000001', '960000000002', '960000000003']::text[], 'pending', '2026-12-29T02:46:00Z'::timestamptz),
        (${rkCurr}, 'keyword_sweep', ${widA}, 0, 1, ARRAY['960000000011', '960000000012', '960000000013', '960000000014']::text[], 'pending', '2026-12-29T10:58:00Z'::timestamptz),
        (${rkOtherWs}, 'keyword_sweep', ${widB}, 0, 1, ARRAY['960000000099']::text[], 'pending', '2026-12-29T10:58:00Z'::timestamptz);`;
    await sql`
      INSERT INTO public.phase1b_work_batches (run_key, mode, workspace_id, batch_no, priority_tier, pin_ids, status, completed_at, created_at)
      VALUES (${rkStale}, 'keyword_sweep', ${widA}, 1, 1, ARRAY['960000000004']::text[], 'completed', NOW(), '2026-12-29T02:46:00Z'::timestamptz);`;
    await sql`
      INSERT INTO public.phase1b_work_batches (run_key, mode, workspace_id, batch_no, priority_tier, pin_ids, status, claimed_by, lease_token, claimed_at, lease_until, created_at)
      VALUES
        (${rkCurr}, 'keyword_sweep', ${widA}, 1, 1, ARRAY['960000000021', '960000000022']::text[], 'claimed', 'w0', 'tok_claimed_16b', NOW(), NOW() + INTERVAL '5 minutes', '2026-12-29T10:59:00Z'::timestamptz),
        (${rkCurrSeed}, 'keyword_sweep', ${widA}, -1, 2, ARRAY[]::text[], 'seeding', 'w0', 'tok_seeding_16b', NOW(), NOW() + INTERVAL '5 minutes', '2026-12-29T10:54:00Z'::timestamptz);`;

    const orphA = await collectPhase1BWorkBatchOrphans(sql, { utcDate, workspaceId: widA, runStartedAt: runStartIso, warnings: [] });
    assert.deepEqual(
      [orphA.current_unfinished_batches, orphA.current_unfinished_pins, orphA.current_seeding_incomplete, orphA.stale_unfinished_batches, orphA.stale_unfinished_pins],
      [2, 6, 1, 1, 3]
    );
    assert.deepEqual(orphA.current_run_keys, [rkCurr, rkCurrSeed].sort());

    // Complete current-train batches for WS-A -> Train #10 state (0 current orphans, 1 stale prior-train orphan)
    await sql`DELETE FROM public.phase1b_work_batches WHERE run_key = ANY(${[rkCurr, rkCurrSeed]}::text[]);`;
    const orphT10 = await collectPhase1BWorkBatchOrphans(sql, { utcDate, workspaceId: widA, runStartedAt: runStartIso, warnings: [] });
    assert.deepEqual([orphT10.current_unfinished_batches, orphT10.current_seeding_incomplete, orphT10.stale_unfinished_batches, orphT10.stale_unfinished_pins], [0, 0, 1, 3]);

    // Cross-train daily_pulse_manifest SQL fencing (timestamp + github_run_id, incl. bare row & null current githubRunId P1-2 lock)
    const [mkOldTs, mkBareOld, mkOldRunId, mkForeignRun, mkCurrRun] = [`pr16b:m_old:${tag}`, `pr16b:m_bare:${tag}`, `pr16b:m_oldrid:${tag}`, `pr16b:m_for:${tag}`, `pr16b:m_cur:${tag}`];
    createdManifestKeys.push(mkOldTs, mkBareOld, mkOldRunId, mkForeignRun, mkCurrRun);
    await sql`
      INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      VALUES
        ('daily_pulse_manifest', 'GL', ${mkOldTs}, ${jsonbParam(sql, { workspace_id: widA, target_utc_date: utcDate, trigger_source: 'overnight', scope_key: `w${widA}:global`, created_at: '2026-12-29T01:56:00.000Z', transient_deferred_count: 1724 })}, NOW() + INTERVAL '24 hours', '2026-12-29T11:05:00Z'::timestamptz),
        ('daily_pulse_manifest', 'GL', ${mkBareOld}, ${jsonbParam(sql, { workspace_id: widA, target_utc_date: utcDate, trigger_source: 'overnight', scope_key: `w${widA}:global`, transient_deferred_count: 888 })}, NOW() + INTERVAL '24 hours', '2026-12-29T01:56:00Z'::timestamptz),
        ('daily_pulse_manifest', 'GL', ${mkOldRunId}, ${jsonbParam(sql, { workspace_id: widA, target_utc_date: utcDate, trigger_source: 'overnight', scope_key: `w${widA}:global`, github_run_id: 'train9_run_id', created_at: '2026-12-29T01:56:00.000Z', transient_deferred_count: 1724 })}, NOW() + INTERVAL '24 hours', '2026-12-29T01:56:00Z'::timestamptz);`;
    const telNoRunId = await collectPhase1BTelemetry(sql, {
      utcDate, workspaceId: widA, githubRunId: null, runStartedAt: runStartIso,
      env: { STAGE1_RESULT: 'success', STAGE1_REMAINING_DUE: '0' }, warnings: []
    });
    assert.deepEqual([telNoRunId.manifest_count, telNoRunId.pidgets_deferred], [0, 0], 'Null githubRunId must still apply runStartedAt timestamp fence to prior github_run_id manifests');

    await sql`
      INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
      VALUES
        ('daily_pulse_manifest', 'GL', ${mkForeignRun}, ${jsonbParam(sql, { workspace_id: widA, target_utc_date: utcDate, trigger_source: 'overnight', scope_key: `w${widA}:global`, github_run_id: 'train9_pg16', created_at: '2026-12-29T11:00:00.000Z', transient_deferred_count: 777 })}, NOW() + INTERVAL '24 hours', '2026-12-29T11:00:00Z'::timestamptz),
        ('daily_pulse_manifest', 'GL', ${mkCurrRun}, ${jsonbParam(sql, { workspace_id: widA, target_utc_date: utcDate, trigger_source: 'overnight', scope_key: `w${widA}:global`, github_run_id: 'train10_pg16', created_at: '2026-12-29T11:10:00.000Z', transient_deferred_count: 0 })}, NOW() + INTERVAL '24 hours', '2026-12-29T11:10:00Z'::timestamptz);`;

    const telA = await collectPhase1BTelemetry(sql, {
      utcDate, workspaceId: widA, githubRunId: 'train10_pg16', runStartedAt: runStartIso,
      env: { STAGE1_RESULT: 'success', STAGE1_REMAINING_DUE: '0' }, warnings: []
    });
    assert.deepEqual([telA.manifest_count, telA.pidgets_deferred, telA.total_transient_deferred], [1, 0, 0]);
  } finally {
    if (createdRunKeys.length > 0) await sql`DELETE FROM public.phase1b_work_batches WHERE run_key = ANY(${createdRunKeys}::text[]);`;
    if (createdManifestKeys.length > 0) await sql`DELETE FROM public.trends_cache WHERE cache_kind = 'daily_pulse_manifest' AND country = 'GL' AND filter_key = ANY(${createdManifestKeys}::text[]);`;
    if (createdWsIds.length > 0) await sql`DELETE FROM public.workspaces WHERE id = ANY(${createdWsIds}::int[]);`;
  }
}

async function proveContractC2DailyRunGuardPg16(sql) {
  const testDate = '2099-12-29';
  const freshDate = '2099-12-30';
  const guardKeys = [`run_guard:${testDate}`, `run_guard:${freshDate}`];
  const t0 = Date.parse('2099-12-29T01:17:05.000Z');

  try {
    await sql`DELETE FROM public.trends_cache WHERE cache_kind = ${OVERNIGHT_STATE_CACHE_KIND} AND country = 'US' AND filter_key = ANY(${guardKeys}::text[]);`;

    // 1. Default claimDailyGuard=false manual run writes ZERO run_guard row
    const noClaim = await claimOvernightDailyRunGuard(sql, {
      utcDate: freshDate, githubRunId: 'pg16_man_noclaim', triggerOrigin: 'manual', workspaceScope: 'all', nowMs: t0
    });
    assert.deepEqual([noClaim.claimed, noClaim.already_ran, noClaim.bypass_reason], [true, false, 'manual']);
    const [noRow] = await sql`SELECT COUNT(*)::int AS cnt FROM public.trends_cache WHERE cache_kind = ${OVERNIGHT_STATE_CACHE_KIND} AND country = 'US' AND filter_key = ${`run_guard:${freshDate}`};`;
    assert.equal(noRow.cnt, 0);

    // 2. Manual all-scope claimDailyGuard: true persists guard and suppresses automated wake_shield_cron & github_schedule
    const man1 = await claimOvernightDailyRunGuard(sql, {
      utcDate: testDate, githubRunId: 'pg16_man_1', triggerOrigin: 'manual', workspaceScope: 'all', claimDailyGuard: true, nowMs: t0
    });
    assert.deepEqual([man1.claimed, man1.already_ran, man1.guard_claimed], [true, false, true]);

    const cronBlocked = await claimOvernightDailyRunGuard(sql, {
      utcDate: testDate, githubRunId: 'pg16_cron_1', triggerOrigin: 'wake_shield_cron', workspaceScope: 'all', nowMs: t0 + 30_000
    });
    const backupBlocked = await claimOvernightDailyRunGuard(sql, {
      utcDate: testDate, githubRunId: 'pg16_sched_1', triggerOrigin: 'github_schedule', workspaceScope: 'all', nowMs: t0 + 60_000
    });
    assert.deepEqual([cronBlocked.claimed, cronBlocked.already_ran, cronBlocked.existing?.github_run_id], [false, true, 'pg16_man_1']);
    assert.deepEqual([backupBlocked.claimed, backupBlocked.already_ran, backupBlocked.existing?.manual_override], [false, true, true]);

    // 3. Emergency manual re-run takeover records previous_github_run_id / previous_trigger_origin and completes cleanly
    const man2 = await claimOvernightDailyRunGuard(sql, {
      utcDate: testDate, githubRunId: 'pg16_man_2', triggerOrigin: 'manual', workspaceScope: 'all', claimDailyGuard: true, nowMs: t0 + 120_000
    });
    assert.deepEqual([man2.claimed, man2.already_ran, man2.guard_claimed], [true, false, true]);

    const done = await markOvernightDailyRunCompleted(sql, {
      utcDate: testDate, githubRunId: 'pg16_man_2', status: 'completed', nowMs: t0 + 180_000
    });
    assert.deepEqual(
      [done.updated, done.payload?.github_run_id, done.payload?.previous_github_run_id, done.payload?.previous_trigger_origin, done.payload?.status, Boolean(done.payload?.completed_at)],
      [true, 'pg16_man_2', 'pg16_man_1', 'manual', 'completed', true]
    );

    // 4. Subsequent automated schedule remains suppressed after manual completion
    const postDoneBlocked = await claimOvernightDailyRunGuard(sql, {
      utcDate: testDate, githubRunId: 'pg16_sched_2', triggerOrigin: 'github_schedule', workspaceScope: 'all', nowMs: t0 + 240_000
    });
    assert.deepEqual([postDoneBlocked.claimed, postDoneBlocked.already_ran, postDoneBlocked.existing?.status], [false, true, 'completed']);
  } finally {
    await sql`DELETE FROM public.trends_cache WHERE cache_kind = ${OVERNIGHT_STATE_CACHE_KIND} AND country = 'US' AND filter_key = ANY(${guardKeys}::text[]);`;
  }
}

export async function runPr16bStage8DigestAndGuardPg16Tests(sql) {
  const tag = `pr16b_${Date.now()}`;
  await provePhase1ADueSsotParityPg16(sql, tag);
  await provePhase1BWorkBatchOrphansAndManifestFencePg16(sql, tag);
  await proveContractC2DailyRunGuardPg16(sql);
}

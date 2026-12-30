/**
 * tests/272-pr16b-stage8-failclosed-and-run-scoping.test.mjs
 *
 * PR-16B Lane 3 Offline Behavioral Regression Suite (`<= 470/490 NL`, LF-only, 0 BOM, 0 `node:fs`, 0 public IPv4):
 *  272.1 `phase1a-due-sql.mjs` SSOT unit coverage (`utcDate`, `staleBeforeIso`, `claimMode`, `folderId`, fail-closed `TypeError`)
 *        and runtime wiring parity across `evaluatePhase1AResumeCore` & `collectPhase1AAuthTelemetry`.
 *  272.2 Exact Train #9 fail-closed reproduction (814 active kw: 592 ok + 222 partial/soft_blocked, `STAGE1A_P3_REMAINING_PHASE1A_DUE='222'`,
 *        19 current-train pending `phase1b_work_batches` = 3,232 pins) + `active_keywords_total=0` / `seeding_incomplete` edge locks.
 *  272.3 Exact Train #10 cross-train bleed isolation (`01:56Z` prior manifest `transient_deferred_count=1724` + `02:46Z` stale
 *        `phase1b_work_batches` vs `10:53Z` `PREFLIGHT_RUN_STARTED_AT` -> 0 `pidgets_deferred`, 0 critical orphans, 1 non-fatal stale warning).
 *  272.4 `K = 0` Guest-only workspace clean completion (814 ok today, 0 cookies -> `coverage_ratio=1`, 0 anomalies, `severity='ok'`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  activePhase1aKeywordScopeSql,
  isPhase1aCompletedFreshSql,
  isPhase1aDueSql
} from '../src/modules/keywords/phase1a-due-sql.mjs';
import { evaluatePhase1AResumeCore } from '../scripts/lib/keyword-fleet-phase1a-resume.mjs';
import {
  collectPhase1AAuthTelemetry,
  collectPhase1BTelemetry,
  collectPhase1BWorkBatchOrphans
} from '../scripts/lib/overnight-digest-queries.mjs';
import {
  DEFAULT_PHASE1A_INCOMPLETE_CRITICAL_COUNT,
  evaluateOvernightAnomalies,
  runOvernightDigest,
  shouldFailClosedOvernightDigest,
  buildAnomalyWebhookPayload
} from '../scripts/overnight-digest.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const SILENT = { log() {}, error() {} };

function unwrapParam(val) {
  const raw = (val && typeof val === 'object' && 'value' in val) ? val.value : val;
  return typeof raw === 'string' ? JSON.parse(raw) : structuredClone(raw);
}

function makeStage8Sql({
  manifests = [],
  resumeCounter = null,
  workBatchOrphanRow = null,
  cookieStats = { total_cookies: 2, enabled_cookies: 2, healthy_count: 2, cooldown_count: 0, expired_count: 0, total_daily_requests: 320, max_cookie_daily_requests: 180 },
  phase1aAuthRows = [],
  phase1aCoverageRow = null,
  throwOnQuery = null
} = {}) {
  const store = new Map();
  const keyOf = (k, c, fk) => `${k}|${c}|${fk}`;
  const sql = createMockSql((q, vals) => {
    if (typeof throwOnQuery === 'function') throwOnQuery(q, vals);
    if (/INSERT INTO public\.trends_cache/i.test(q)) {
      const row = { cache_kind: vals[0], country: vals[1], filter_key: vals[2], payload: unwrapParam(vals[3]), expires_at: vals[4], updated_at: vals[5] };
      store.set(keyOf(vals[0], vals[1], vals[2]), row);
      return [{ payload: structuredClone(row.payload) }];
    }
    if (/UPDATE public\.trends_cache/i.test(q)) {
      const k = keyOf(vals[2], vals[3], vals[4]);
      const row = store.get(k);
      if (!row) return [];
      row.payload = { ...row.payload, ...unwrapParam(vals[0]) };
      return [{ payload: structuredClone(row.payload) }];
    }
    if (/DELETE FROM public\.trends_cache/i.test(q)) {
      return store.delete(keyOf(vals[0], vals[1], vals[2])) ? [{ filter_key: vals[2] }] : [];
    }
    if (/FROM public\.trends_cache/i.test(q) && /daily_pulse_manifest/i.test(q)) {
      const out = manifests.map((m, i) => ({
        cache_kind: 'daily_pulse_manifest',
        filter_key: m.filter_key || `daily-pulse:m${i}`,
        payload: structuredClone(m.payload ?? m),
        updated_at: m.updated_at || m.payload?.created_at || '2026-12-29T11:10:00.000Z'
      }));
      if (resumeCounter) {
        out.push({ cache_kind: 'daily_pulse_resume_count', filter_key: 'daily_pulse_resume_count:2026-12-29', payload: structuredClone(resumeCounter), updated_at: '2026-12-29T11:15:00.000Z' });
      }
      return out;
    }
    if (/FROM public\.trends_cache/i.test(q) && /filter_key LIKE 'digest:%'/i.test(q)) return [];
    if (/FROM public\.phase1b_work_batches/i.test(q)) return workBatchOrphanRow ? [workBatchOrphanRow] : [];
    if (/FROM public\.workspace_cookie_pool/i.test(q)) return [cookieStats];
    if (/FROM public\.workspaces w[\s\S]*workspace_keywords/i.test(q)) return phase1aAuthRows;
    if (/AS active_keywords_total[\s\S]*FROM public\.workspace_keywords wk/i.test(q)) return phase1aCoverageRow ? [phase1aCoverageRow] : [];
    if (/pg_database_size/i.test(q)) return [{ db_size_bytes: 150 * 1024 * 1024 }];
    return [];
  });
  return { sql, store };
}

const BASE_OK_ENV = {
  GITHUB_RUN_ID: 'train9_run_id',
  PREFLIGHT_UTC_DATE: '2026-12-29',
  PREFLIGHT_TRIGGER_ORIGIN: 'wake_shield_cron',
  PREFLIGHT_SCHEDULED_FOR_UTC: '2026-12-29T01:17:00.000Z',
  PREFLIGHT_RUN_STARTED_AT: '2026-12-29T01:17:05.000Z',
  STAGE0_RESULT: 'success',
  STAGE1_RESULT: 'success',
  STAGE1A_P2_RESULT: 'skipped',
  STAGE1A_P3_RESULT: 'skipped',
  STAGE1P2_RESULT: 'skipped',
  STAGE1P3_RESULT: 'skipped',
  STAGE2_RESULT: 'success',
  STAGE3_RESULT: 'success',
  STAGE3P2_RESULT: 'skipped',
  STAGE4_RESULT: 'success',
  STAGE5_RESULT: 'success',
  STAGE6_RESULT: 'success',
  STAGE7_RESULT: 'success',
  STAGE7_HTTP_STATUS: '200',
  STAGE7_TAIL_STAGE: 'idle',
  STAGE7_DISPATCHED_COUNT: '0',
  STAGE7_ERROR_COUNT: '0',
  STAGE7_OUTCOME_OK: 'true'
};

describe('272.1 phase1a-due-sql.mjs SSOT Validation, Builders & Runtime Wiring', () => {
  it('builds canonical active scope, freshness, and due predicates across utcDate, staleBeforeIso, claimMode & folderId', () => {
    const mockSql = createMockSql(() => []);

    const globalScope = activePhase1aKeywordScopeSql(mockSql, { wkAlias: 'wk' }).text;
    assert.match(globalScope, /FROM public\.keyword_folder_items kfi JOIN public\.keyword_folders kf/i);
    assert.match(globalScope, /kfi\.is_active = TRUE AND \(COALESCE\(kf\.serp_crawl_enabled, TRUE\) = TRUE\)/i);
    assert.match(globalScope, /OR NOT EXISTS \(SELECT 1 FROM public\.keyword_folder_items kfi_u/i);
    assert.doesNotMatch(globalScope, /\bkf\.(?:is_active|is_paused|paused_at)\b/i);

    const folderScope = activePhase1aKeywordScopeSql(mockSql, { wkAlias: 'wk_f', folderId: 42 }).text;
    assert.match(folderScope, /kfi\.folder_id = 42 AND kfi\.is_active = TRUE/i);
    assert.match(folderScope, /kfi\.workspace_id = wk_f\.workspace_id/i);
    assert.equal(folderScope.includes('NOT EXISTS'), false, 'Explicit folderId must exclude ungrouped keywords');

    const compUtcAll = isPhase1aCompletedFreshSql(mockSql, { wkAlias: 'wk', utcDate: '2026-12-29', claimMode: 'all' }).text;
    const compUtcDual = isPhase1aCompletedFreshSql(mockSql, { wkAlias: 'wk', utcDate: '2026-12-29', claimMode: 'dual' }).text;
    const dueUtcAll = isPhase1aDueSql(mockSql, { wkAlias: 'wk', utcDate: '2026-12-29', claimMode: 'all' }).text;
    assert.equal(compUtcAll, compUtcDual);
    assert.match(compUtcAll, /wk\.last_crawled_at IS NOT NULL AND \(wk\.last_crawled_at AT TIME ZONE 'UTC'\)::date >= '2026-12-29'::date/i);
    assert.match(compUtcAll, /COALESCE\(wk\.last_crawl_status, 'pending'\) = 'ok'/i);
    assert.equal(dueUtcAll, `NOT (${compUtcAll})`);

    const compGuest = isPhase1aCompletedFreshSql(mockSql, { wkAlias: 'wk', utcDate: '2026-12-29', claimMode: 'guest_only' }).text;
    assert.match(compGuest, /wk\.last_guest_crawled_at IS NOT NULL AND \(wk\.last_guest_crawled_at AT TIME ZONE 'UTC'\)::date >= '2026-12-29'::date/i);
    assert.match(compGuest, /OR \(\(wk\.last_crawled_at IS NOT NULL/i);

    const compStale = isPhase1aCompletedFreshSql(mockSql, { wkAlias: 'wk2', staleBeforeIso: '2026-12-29T01:17:00.123456Z', claimMode: 'all' }).text;
    const dueStale = isPhase1aDueSql(mockSql, { wkAlias: 'wk2', staleBeforeIso: '2026-12-29T01:17:00+02:00', claimMode: 'guest_only' }).text;
    assert.match(compStale, /wk2\.last_crawled_at >= '2026-12-29T01:17:00\.123456Z'::timestamptz/i);
    assert.match(dueStale, /^NOT \(\(\(wk2\.last_guest_crawled_at IS NOT NULL AND wk2\.last_guest_crawled_at >= '2026-12-29T01:17:00\+02:00'::timestamptz\)/i);
  });

  it('fails closed with TypeError on invalid dates, timestamps, aliases, claimMode, folderId & wires runtime callers', async () => {
    const mockSql = createMockSql(() => []);
    const badCalls = [
      () => isPhase1aCompletedFreshSql(mockSql, {}),
      () => isPhase1aDueSql(mockSql, { utcDate: '2026-02-30' }),
      () => isPhase1aCompletedFreshSql(mockSql, { utcDate: '2026-13-01' }),
      () => isPhase1aCompletedFreshSql(mockSql, { utcDate: '2026-12-29; DROP TABLE workspaces' }),
      () => isPhase1aCompletedFreshSql(mockSql, { utcDate: 20261229 }),
      () => isPhase1aCompletedFreshSql(mockSql, { staleBeforeIso: '2026-02-30T00:00:00Z' }),
      () => isPhase1aCompletedFreshSql(mockSql, { staleBeforeIso: '2026-12-29T01:17:00+19:00' }),
      () => isPhase1aCompletedFreshSql(mockSql, { staleBeforeIso: '2026-12-29T01:17:00-19:00' }),
      () => isPhase1aCompletedFreshSql(mockSql, { staleBeforeIso: '2026-12-29T01:17:00+15:00' }),
      () => isPhase1aCompletedFreshSql(mockSql, { staleBeforeIso: '2026-12-29 01:00:00Z' }),
      () => isPhase1aCompletedFreshSql(mockSql, { staleBeforeIso: 'not-a-timestamp' }),
      () => isPhase1aCompletedFreshSql(mockSql, { utcDate: '2026-12-29', claimMode: 'invalid' }),
      () => isPhase1aCompletedFreshSql(mockSql, { utcDate: '2026-12-29', wkAlias: 'wk; DROP' }),
      () => activePhase1aKeywordScopeSql(mockSql, { wkAlias: '123bad' }),
      () => activePhase1aKeywordScopeSql(mockSql, { folderId: 0 }),
      () => activePhase1aKeywordScopeSql(mockSql, { folderId: -4 }),
      () => activePhase1aKeywordScopeSql(mockSql, { folderId: 1.5 }),
      () => activePhase1aKeywordScopeSql(mockSql, { folderId: '42' }),
      () => activePhase1aKeywordScopeSql(mockSql, { folderId: Number.NaN })
    ];
    for (const fn of badCalls) {
      assert.throws(fn, TypeError);
    }

    // Verify runtime callers wire all 3 SSOT builders with 0 retired kf columns
    const resSql = createMockSql((q) => (/AS phase1a_due_count/i.test(q) ? [{ phase1a_due_count: 12 }] : []));
    const resEval = await evaluatePhase1AResumeCore(resSql, {
      env: { STAGE1A_RESULT: 'success' }, phase1aSoftWallClockHit: true, inDagResume: true, todayUtcIso: '2026-12-29', folderId: 7
    });
    assert.equal(resEval.remaining_phase1a_due, 12);
    const dueCall = resSql.calls.find((c) => /AS phase1a_due_count/i.test(c.sql));
    assert.match(dueCall.sql, /kfi\.folder_id = 7 AND kfi\.is_active = TRUE AND \(COALESCE\(kf\.serp_crawl_enabled, TRUE\) = TRUE\)/i);
    assert.match(dueCall.sql, /NOT \(\(\(wk\.last_crawled_at IS NOT NULL/i);

    const covSql = createMockSql((q) => (
      /AS active_keywords_total/i.test(q)
        ? [{ active_keywords_total: 814, active_crawled_today: 592, uncrawled_due_today: 222, stranded_leases_count: 0 }]
        : []
    ));
    const p1a = await collectPhase1AAuthTelemetry(covSql, { utcDate: '2026-12-29', workspaceId: null, warnings: [] });
    assert.deepEqual([p1a.active_keywords_total, p1a.active_crawled_today, p1a.uncrawled_keywords_today, p1a.coverage_ratio], [814, 592, 222, 0.7273]);
    const q2 = covSql.calls.find((c) => /AS active_keywords_total/i.test(c.sql));
    assert.match(q2.sql, /AS uncrawled_due_today/i);
    assert.doesNotMatch(q2.sql, /workspace_cookie_pool/i);
  });
});

describe('272.2 Exact Train #9 Fail-Closed Reproduction & Stage 1A / Phase 1B Orphan Edge Locks', () => {
  it('reproduces Train #9 (814 kw: 592 ok + 222 partial/soft_blocked, STAGE1A_P3 due=222, 19 pending batches=3,232 pins) as critical fail-closed', async () => {
    assert.equal(DEFAULT_PHASE1A_INCOMPLETE_CRITICAL_COUNT, 10, 'Critical threshold MUST remain locked at 10');

    const train9Db = makeStage8Sql({
      manifests: [{
        payload: {
          version: 1, mode: 'keyword_sweep', target_utc_date: '2026-12-29', trigger_source: 'overnight',
          scope_key: 'wall:global', github_run_id: 'train9_run_id', created_at: '2026-12-29T02:30:00.000Z',
          transient_deferred_count: 0, soft_wall_clock_hit: false
        },
        updated_at: '2026-12-29T02:45:00.000Z'
      }],
      phase1aAuthRows: [{
        workspace_id: 2, enabled_cookies: 2, crawled_keywords_today: 814, clean_auth_keywords_today: 592,
        soft_blocked_today: 110, partial_today: 112, missing_auth_today: 222, degraded_keywords_today: 222
      }],
      phase1aCoverageRow: { active_keywords_total: 814, active_crawled_today: 592, uncrawled_due_today: 222, stranded_leases_count: 0 },
      workBatchOrphanRow: {
        current_unfinished_batches: 19, current_unfinished_pins: 3232, current_seeding_incomplete: 0,
        current_run_keys: ['daily-pulse:keyword_sweep:all:train9'], stale_unfinished_batches: 0, stale_unfinished_pins: 0
      }
    });

    const digest = await runOvernightDigest({
      sql: train9Db.sql, nowMs: Date.parse('2026-12-29T04:00:00.000Z'), logger: SILENT,
      env: {
        ...BASE_OK_ENV,
        STAGE1A_P2_RESULT: 'success', STAGE1A_P2_REMAINING_PHASE1A_DUE: '310', STAGE1A_P2_NEEDS_PHASE1A_RESUME: 'true',
        STAGE1A_P3_RESULT: 'success', STAGE1A_P3_REMAINING_PHASE1A_DUE: '222', STAGE1A_P3_NEEDS_PHASE1A_RESUME: 'false'
      }
    });

    const incAnom = digest.anomalies.find((a) => a.code === 'phase1a_incomplete_coverage');
    const authAnom = digest.anomalies.find((a) => a.code === 'phase1a_auth_degradation');
    const batchAnom = digest.anomalies.find((a) => a.code === 'phase1b_orphaned_batches');
    assert.deepEqual([digest.severity, digest.fail_closed, shouldFailClosedOvernightDigest(digest)], ['critical', true, true]);
    assert.deepEqual([incAnom?.severity, incAnom?.uncrawled_keywords_today, incAnom?.terminal_remaining_phase1a_due], ['critical', 222, 222]);
    assert.deepEqual([authAnom?.severity, authAnom?.soft_blocked_today, authAnom?.degraded_keywords_today], ['critical', 110, 222]);
    assert.deepEqual([batchAnom?.severity, batchAnom?.current_unfinished_batches, batchAnom?.current_unfinished_pins], ['critical', 19, 3232]);
    assert.match(digest.markdown, /\| Phase 1B Work Batches \| current_unfinished=19 \(3232 pins\) · stale_prior=0 \(0 pins\) \|/);

    const wh = buildAnomalyWebhookPayload(digest);
    assert.deepEqual(
      [wh.summary.phase1a_terminal_remaining_due, wh.summary.phase1b_current_unfinished_batches, wh.summary.phase1b_current_unfinished_pins, wh.summary.phase1b_stale_unfinished_batches],
      [222, 19, 3232, 0]
    );
  });

  it('enforces Stage 1A env reconciliation when active_keywords_total=0, soft_blocked escalation, and seeding_incomplete orphan gate', () => {
    // 1. active_keywords_total=0 with STAGE1A_P2 remaining=10 -> critical
    const zeroTotCrit = evaluateOvernightAnomalies(
      { phase1a_auth: { active_keywords_total: 0, active_crawled_today: 0 } },
      { env: { STAGE1A_P2_RESULT: 'success', STAGE1A_P2_REMAINING_PHASE1A_DUE: '10', STAGE1A_P2_NEEDS_PHASE1A_RESUME: 'false' } }
    );
    assert.deepEqual([zeroTotCrit.severity, shouldFailClosedOvernightDigest(zeroTotCrit), zeroTotCrit.anomalies.map((a) => `${a.severity}:${a.code}`)], ['critical', true, ['critical:phase1a_incomplete_coverage']]);

    // 2. active_keywords_total=0 with terminal needs_phase1a_resume=true -> critical
    const zeroTotNeedRes = evaluateOvernightAnomalies(
      { phase1a_auth: { active_keywords_total: 0, active_crawled_today: 0 } },
      { env: { STAGE1_RESULT: 'success', STAGE1_REMAINING_PHASE1A_DUE: '0', STAGE1_NEEDS_PHASE1A_RESUME: 'true' } }
    );
    assert.deepEqual([zeroTotNeedRes.severity, zeroTotNeedRes.anomalies.map((a) => `${a.severity}:${a.code}`)], ['critical', ['critical:phase1a_incomplete_coverage']]);

    // 3. active_keywords_total=0 with 1 <= terminalRemaining < 10 and !terminalNeedsResume -> warning
    const zeroTotWarn = evaluateOvernightAnomalies(
      { phase1a_auth: { active_keywords_total: 0, active_crawled_today: 0 } },
      { env: { STAGE1_RESULT: 'success', STAGE1_REMAINING_PHASE1A_DUE: '5', STAGE1_NEEDS_PHASE1A_RESUME: 'false' } }
    );
    assert.deepEqual([zeroTotWarn.severity, shouldFailClosedOvernightDigest(zeroTotWarn), zeroTotWarn.anomalies.map((a) => `${a.severity}:${a.code}`)], ['warning', false, ['warning:phase1a_incomplete_coverage']]);

    // 4. DB reported 814/814 crawled, but terminal env reported 222 remaining -> reconciled to 222 uncrawled & 0.7273 coverage (critical)
    const envReconciled = evaluateOvernightAnomalies(
      {
        cookie_pool: { enabled_cookies: 2, total_cookies: 2, healthy_count: 2 },
        phase1a_auth: {
          cookie_enabled_workspaces: 1, enabled_cookies: 2, crawled_keywords_today: 814, clean_auth_keywords_today: 780,
          soft_blocked_today: 12, partial_today: 22, missing_auth_today: 34, degraded_keywords_today: 34,
          active_keywords_total: 814, active_crawled_today: 814, uncrawled_keywords_today: 0, coverage_ratio: 1
        }
      },
      { env: { STAGE1A_P3_RESULT: 'success', STAGE1A_P3_REMAINING_PHASE1A_DUE: '222', STAGE1A_P3_NEEDS_PHASE1A_RESUME: 'false' } }
    );
    const recCov = envReconciled.anomalies.find((a) => a.code === 'phase1a_incomplete_coverage');
    const recAuth = envReconciled.anomalies.find((a) => a.code === 'phase1a_auth_degradation');
    assert.deepEqual([recCov?.severity, recCov?.uncrawled_keywords_today, recCov?.coverage_ratio, recAuth?.severity], ['critical', 222, 0.7273, 'critical']);

    // 5. current_seeding_incomplete > 0 with 0 pending batches still fires critical phase1b_orphaned_batches
    const seedInc = evaluateOvernightAnomalies({
      phase1b_batches: { current_unfinished_batches: 0, current_unfinished_pins: 0, current_seeding_incomplete: 1, current_run_keys: ['dp:seeding'] }
    });
    assert.deepEqual([seedInc.severity, shouldFailClosedOvernightDigest(seedInc), seedInc.anomalies.map((a) => `${a.severity}:${a.code}`)], ['critical', true, ['critical:phase1b_orphaned_batches']]);

    // 6. P1-3: phase1b_orphaned_batches suppressed on cancelled / preflight-failed / daily-pulse skipped trains (preserving critical when daily-pulse ran)
    const orphanBatch = { current_unfinished_batches: 5, current_unfinished_pins: 400, current_seeding_incomplete: 1, current_run_keys: ['dp:cancel'] };
    for (const [label, stages, expSev] of [
      ['daily-pulse cancelled', [{ id: 'preflight-guard', label: 'Stage 0', result: 'success' }, { id: 'daily-pulse', label: 'Stage 1', result: 'cancelled' }], 'warning'],
      ['preflight failed', [{ id: 'preflight-guard', label: 'Stage 0', result: 'failure' }, { id: 'daily-pulse', label: 'Stage 1', result: 'skipped' }], 'critical'],
      ['daily-pulse skipped', [{ id: 'preflight-guard', label: 'Stage 0', result: 'success' }, { id: 'daily-pulse', label: 'Stage 1', result: 'skipped' }], 'ok']
    ]) {
      const sup = evaluateOvernightAnomalies({ stages, phase1b_batches: orphanBatch });
      assert.equal(sup.anomalies.some((a) => a.code === 'phase1b_orphaned_batches'), false, `Must suppress phase1b_orphaned_batches on ${label}`);
      assert.equal(sup.severity, expSev, label);
    }
    const ranOrphan = evaluateOvernightAnomalies({
      stages: [{ id: 'preflight-guard', label: 'Stage 0', result: 'success' }, { id: 'daily-pulse', label: 'Stage 1', result: 'success' }],
      phase1b_batches: orphanBatch
    });
    assert.deepEqual([ranOrphan.severity, ranOrphan.anomalies.map((a) => `${a.severity}:${a.code}`)], ['critical', ['critical:phase1b_orphaned_batches']]);
  });
});

describe('272.3 Exact Train #10 Cross-Train Bleed Isolation & Fatal PG Propagation', () => {
  it('fences 01:56Z prior manifest & 02:46Z stale batches from 10:53Z train (0 pidgets_deferred, 0 critical, 1 stale warning)', async () => {
    const train10Db = makeStage8Sql({
      manifests: [
        {
          filter_key: 'daily-pulse:train10:curr',
          payload: {
            version: 1, mode: 'keyword_sweep', target_utc_date: '2026-12-29', trigger_source: 'overnight',
            scope_key: 'wall:global', github_run_id: 'train10_run_id', created_at: '2026-12-29T11:10:00.000Z',
            transient_deferred_count: 0, soft_wall_clock_hit: false
          },
          updated_at: '2026-12-29T11:15:00.000Z'
        },
        {
          filter_key: 'daily-pulse:train9:foreign_id',
          payload: {
            version: 1, mode: 'keyword_sweep', target_utc_date: '2026-12-29', trigger_source: 'overnight',
            scope_key: 'wall:global', github_run_id: 'train9_run_id', created_at: '2026-12-29T10:55:00.000Z',
            transient_deferred_count: 999, soft_wall_clock_hit: true
          },
          updated_at: '2026-12-29T10:55:00.000Z'
        },
        {
          filter_key: 'daily-pulse:train9:0156z',
          payload: {
            version: 1, mode: 'keyword_sweep', target_utc_date: '2026-12-29', trigger_source: 'overnight',
            scope_key: 'wall:global', created_at: '2026-12-29T01:56:00.000Z',
            transient_deferred_count: 1724, soft_wall_clock_hit: true
          },
          updated_at: '2026-12-29T01:56:00.000Z'
        }
      ],
      phase1aAuthRows: [{
        workspace_id: 2, enabled_cookies: 2, crawled_keywords_today: 814, clean_auth_keywords_today: 814,
        soft_blocked_today: 0, partial_today: 0, missing_auth_today: 0, degraded_keywords_today: 0
      }],
      phase1aCoverageRow: { active_keywords_total: 814, active_crawled_today: 814, uncrawled_due_today: 0, stranded_leases_count: 0 },
      workBatchOrphanRow: {
        current_unfinished_batches: 0, current_unfinished_pins: 0, current_seeding_incomplete: 0,
        current_run_keys: [], stale_unfinished_batches: 19, stale_unfinished_pins: 3232
      }
    });

    const digest = await runOvernightDigest({
      sql: train10Db.sql, nowMs: Date.parse('2026-12-29T12:00:00.000Z'), logger: SILENT,
      env: {
        ...BASE_OK_ENV,
        GITHUB_RUN_ID: 'train10_run_id',
        PREFLIGHT_TRIGGER_ORIGIN: 'manual',
        PREFLIGHT_SCHEDULED_FOR_UTC: '',
        PREFLIGHT_RUN_STARTED_AT: '2026-12-29T10:53:00.000Z',
        STAGE1_REMAINING_DUE: '0',
        STAGE1_REMAINING_PHASE1A_DUE: '0',
        STAGE1_NEEDS_RESUME: 'false',
        STAGE1_NEEDS_PHASE1A_RESUME: 'false'
      }
    });

    assert.deepEqual(
      [
        digest.phase1b.manifest_count,
        digest.phase1b.pidgets_deferred,
        digest.phase1b.remaining_due,
        digest.phase1b_batches.current_unfinished_batches,
        digest.phase1b_batches.stale_unfinished_batches,
        digest.phase1b_batches.stale_unfinished_pins,
        digest.severity,
        shouldFailClosedOvernightDigest(digest),
        digest.anomalies.map((a) => `${a.severity}:${a.code}`)
      ],
      [1, 0, 0, 0, 19, 3232, 'warning', false, ['warning:phase1b_stale_orphan_batches']]
    );

    // Verify SQL fence & cardinality(pin_ids) (zero pin_count) + Gate G6 fatal PG error propagation
    const p1bSql = train10Db.sql.calls.find((c) => /daily_pulse_manifest/i.test(c.sql))?.sql || '';
    const wbSql = train10Db.sql.calls.find((c) => /FROM public\.phase1b_work_batches/i.test(c.sql))?.sql || '';
    assert.match(p1bSql, /payload->>'github_run_id'[\s\S]*INTERVAL '60 seconds'/i);
    assert.match(wbSql, /COALESCE\(cardinality\(pin_ids\), 0\)/i);
    assert.equal(/\bpin_count\b/i.test(wbSql), false, 'phase1b_work_batches has no pin_count column');

    const fatalErr = Object.assign(new Error('relation "phase1b_work_batches" does not exist'), { code: '42P01' });
    const fatalSql = createMockSql(() => { throw fatalErr; });
    await assert.rejects(
      () => collectPhase1BWorkBatchOrphans(fatalSql, { utcDate: '2026-12-29', workspaceId: null, runStartedAt: '2026-12-29T10:53:00Z', warnings: [] }),
      (e) => e === fatalErr
    );

    // Direct collectPhase1BTelemetry unit check: drops metadata-tagged row with stale updated_at AND drops prior github_run_id row when current githubRunId is null (P1-2)
    const staleUpdatedSql = createMockSql(() => ([
      { cache_kind: 'daily_pulse_manifest', filter_key: 'm_old', payload: { target_utc_date: '2026-12-29', trigger_source: 'overnight', transient_deferred_count: 555 }, updated_at: '2026-12-29T01:56:00.000Z' },
      { cache_kind: 'daily_pulse_manifest', filter_key: 'm_old_rid', payload: { github_run_id: 'train9_run_id', created_at: '2026-12-29T01:56:00.000Z', transient_deferred_count: 1724 }, updated_at: '2026-12-29T01:56:00.000Z' },
      { cache_kind: 'daily_pulse_manifest', filter_key: 'm_old_rid_nocreated', payload: { github_run_id: 'train9_run_id', transient_deferred_count: 888 }, updated_at: '2026-12-29T01:56:00.000Z' }
    ]));
    const fenced = await collectPhase1BTelemetry(staleUpdatedSql, {
      utcDate: '2026-12-29', workspaceId: null, githubRunId: 'train10_run_id', runStartedAt: '2026-12-29T10:53:00.000Z',
      env: { STAGE1_RESULT: 'success', STAGE1_REMAINING_DUE: '0' }, warnings: []
    });
    const fencedNoRunId = await collectPhase1BTelemetry(staleUpdatedSql, {
      utcDate: '2026-12-29', workspaceId: null, githubRunId: null, runStartedAt: '2026-12-29T10:53:00.000Z',
      env: { STAGE1_RESULT: 'success', STAGE1_REMAINING_DUE: '0' }, warnings: []
    });
    assert.deepEqual([fenced.manifest_count, fenced.pidgets_deferred, fencedNoRunId.manifest_count, fencedNoRunId.pidgets_deferred], [0, 0, 0, 0]);
  });
});

describe('272.4 K = 0 Guest-Only Workspace Clean Completion', () => {
  it('passes with coverage_ratio=1, 0 anomalies, and severity=ok when all 814 keywords finish ok with 0 cookies', async () => {
    const guestDb = makeStage8Sql({
      cookieStats: { total_cookies: 0, enabled_cookies: 0, healthy_count: 0, cooldown_count: 0, expired_count: 0, total_daily_requests: 0, max_cookie_daily_requests: 0 },
      phase1aAuthRows: [],
      phase1aCoverageRow: { active_keywords_total: 814, active_crawled_today: 814, uncrawled_due_today: 0, stranded_leases_count: 0 },
      workBatchOrphanRow: { current_unfinished_batches: 0, current_unfinished_pins: 0, current_seeding_incomplete: 0, current_run_keys: [], stale_unfinished_batches: 0, stale_unfinished_pins: 0 }
    });

    const digest = await runOvernightDigest({
      sql: guestDb.sql, nowMs: Date.parse('2026-12-29T04:00:00.000Z'), logger: SILENT,
      env: {
        ...BASE_OK_ENV,
        STAGE1_REMAINING_DUE: '0',
        STAGE1_REMAINING_PHASE1A_DUE: '0',
        STAGE1_NEEDS_RESUME: 'false',
        STAGE1_NEEDS_PHASE1A_RESUME: 'false'
      }
    });
    assert.deepEqual(
      [digest.phase1a_auth.active_keywords_total, digest.phase1a_auth.coverage_ratio, digest.phase1a_auth.uncrawled_keywords_today, digest.anomalies.length, digest.severity, shouldFailClosedOvernightDigest(digest)],
      [814, 1, 0, 0, 'ok', false]
    );
  });
});

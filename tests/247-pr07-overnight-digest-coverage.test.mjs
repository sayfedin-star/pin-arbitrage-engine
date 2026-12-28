/**
 * tests/247-pr07-overnight-digest-coverage.test.mjs
 *
 * PR-07 Wave 1 Track 2 Behavioral Regression Suite (`<= 490 NL`, LF-only, 0 `node:fs`, 0 public IPv4):
 * - 247.1 [P1-2] Phase 1A Active-Keyword Coverage & Stranded-Lease Telemetry (Train #6 332/814 blindspot closed)
 * - 247.2 [P0-2] Recovered Intermediate `phase1b-pass2` Failure Downgrade (`stage_recovered` vs `stage_failure`)
 * - 247.3 [P1-1] Decoupled `remaining_due` vs `pidgets_deferred` (`phase1b_remaining_due` 1..25 warn / >25 crit)
 * - 247.4 [P2-2] SSOT `renderMarkdownTable` Pipe/Newline Escaping & Clean `·` Step Summary Separators
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { renderMarkdownTable } from '../scripts/lib/fleet-matrix.mjs';
import { collectPhase1BTelemetry, collectPhase1AAuthTelemetry } from '../scripts/lib/overnight-digest-queries.mjs';
import {
  evaluateOvernightAnomalies,
  runOvernightDigest,
  shouldFailClosedOvernightDigest,
  buildAnomalyWebhookPayload,
  renderOvernightDigestMarkdown
} from '../scripts/overnight-digest.mjs';
import { runOvernightPreflight } from '../scripts/overnight-preflight.mjs';
import { OVERNIGHT_STATE_CACHE_KIND } from '../src/modules/overnight/overnight-state-store.mjs';
import { createMockSql, readTempFileText, withTempSyntheticRepo } from './helpers/mock-harness.mjs';

const NOW_MS = Date.parse('2026-12-27T05:00:00.000Z');
const SILENT = { log() {}, error() {} };
const OK_STAGES_ENV = {
  GITHUB_RUN_ID: 'pr07_run_1',
  PREFLIGHT_UTC_DATE: '2026-12-27',
  PREFLIGHT_TRIGGER_ORIGIN: 'wake_shield_cron',
  PREFLIGHT_SCHEDULED_FOR_UTC: '2026-12-27T01:17:00.000Z',
  PREFLIGHT_RUN_STARTED_AT: '2026-12-27T01:17:05.000Z',
  STAGE0_RESULT: 'success',
  STAGE1_RESULT: 'success',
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

function unwrapParam(val) {
  const raw = (val && typeof val === 'object' && 'value' in val) ? val.value : val;
  return typeof raw === 'string' ? JSON.parse(raw) : structuredClone(raw);
}

function createDigestMockSql({
  manifests = [],
  resumeCounter = null,
  cookieStats = { total_cookies: 2, enabled_cookies: 2, healthy_count: 2, cooldown_count: 0, expired_count: 0, total_daily_requests: 120, max_cookie_daily_requests: 80 },
  phase1aAuthRows = [],
  phase1aCoverageRow = null,
  throwOnQuery = null
} = {}) {
  const store = new Map();
  const keyOf = (kind, country, fk) => `${kind}|${country}|${fk}`;
  const sql = createMockSql((q, vals) => {
    if (typeof throwOnQuery === 'function') throwOnQuery(q, vals);
    if (/INSERT INTO public\.trends_cache/i.test(q)) {
      const k = keyOf(vals[0], vals[1], vals[2]);
      const row = { cache_kind: vals[0], country: vals[1], filter_key: vals[2], payload: unwrapParam(vals[3]), expires_at: vals[4], updated_at: vals[5] };
      store.set(k, row);
      return [{ payload: structuredClone(row.payload) }];
    }
    if (/UPDATE public\.trends_cache/i.test(q)) {
      const k = keyOf(vals[2], vals[3], vals[4]);
      const row = store.get(k);
      if (!row) return [];
      row.payload = { ...row.payload, ...unwrapParam(vals[0]) };
      row.updated_at = vals[1];
      return [{ payload: structuredClone(row.payload) }];
    }
    if (/DELETE FROM public\.trends_cache/i.test(q)) {
      const k = keyOf(vals[0], vals[1], vals[2]);
      return store.delete(k) ? [{ filter_key: vals[2] }] : [];
    }
    if (/FROM public\.trends_cache/i.test(q) && /daily_pulse_manifest/i.test(q)) {
      const out = manifests.map((m, idx) => ({
        cache_kind: 'daily_pulse_manifest', filter_key: `daily-pulse:m${idx}`, payload: structuredClone(m), updated_at: new Date(NOW_MS - idx * 60_000).toISOString()
      }));
      if (resumeCounter) {
        out.push({ cache_kind: 'daily_pulse_resume_count', filter_key: 'daily_pulse_resume_count:2026-12-27', payload: structuredClone(resumeCounter), updated_at: new Date(NOW_MS - 30_000).toISOString() });
      }
      return out;
    }
    if (/FROM public\.trends_cache/i.test(q) && /filter_key LIKE 'digest:%'/i.test(q)) return [];
    if (/FROM public\.workspace_cookie_pool/i.test(q)) return [cookieStats];
    if (/FROM public\.workspaces w[\s\S]*workspace_keywords/i.test(q)) return phase1aAuthRows;
    if (/AS active_keywords_total[\s\S]*FROM public\.workspace_keywords wk/i.test(q)) {
      return phase1aCoverageRow ? [phase1aCoverageRow] : [];
    }
    if (/pg_database_size/i.test(q)) return [{ db_size_bytes: 120 * 1024 * 1024 }];
    return [];
  });
  return { sql, store };
}

function countUnescapedPipes(line) {
  let count = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '|' && (i === 0 || line[i - 1] !== '\\')) count += 1;
  }
  return count;
}

describe('247.1 [P1-2] Phase 1A Active-Keyword Coverage & Stranded-Lease Telemetry', () => {
  it('closes the Train #6 332/814 silent drop blindspot across SQL, anomalies, fail-closed gate, Markdown & webhook', async () => {
    const train6Db = createDigestMockSql({
      phase1aAuthRows: [{
        workspace_id: 2, enabled_cookies: 2, crawled_keywords_today: 482, clean_auth_keywords_today: 468,
        soft_blocked_today: 4, partial_today: 10, missing_auth_today: 14, degraded_keywords_today: 14
      }],
      phase1aCoverageRow: { active_keywords_total: 814, active_crawled_today: 482, stranded_leases_count: 8 }
    });

    const digest = await runOvernightDigest({ sql: train6Db.sql, nowMs: NOW_MS, logger: SILENT, env: OK_STAGES_ENV });
    const covSql = train6Db.sql.calls.find((c) => /AS active_keywords_total[\s\S]*FROM public\.workspace_keywords wk/i.test(c.sql));
    assert.ok(covSql, 'Expected ALL-workspace active coverage SQL query');
    assert.doesNotMatch(covSql.sql, /workspace_cookie_pool/i, 'Active coverage SQL must span ALL active workspaces, not only cookie-enabled');
    assert.match(covSql.sql, /wk\.is_active = TRUE/i);
    assert.match(covSql.sql, /wk\.crawl_lease_token IS NOT NULL/i);
    assert.doesNotMatch(covSql.sql, /crawl_lease_until\s*<=\s*NOW\(\)/i, 'Stage 8 runs post-Phase 1A so unexpired crashed-shard leases must also count as stranded');

    assert.deepEqual(
      [
        digest.phase1a_auth.active_keywords_total,
        digest.phase1a_auth.active_crawled_today,
        digest.phase1a_auth.uncrawled_keywords_today,
        digest.phase1a_auth.coverage_ratio,
        digest.phase1a_auth.stranded_leases_count
      ],
      [814, 482, 332, 0.5921, 8]
    );
    const covAnom = digest.anomalies.find((a) => a.code === 'phase1a_incomplete_coverage');
    const leaseAnom = digest.anomalies.find((a) => a.code === 'phase1a_stranded_leases');
    assert.equal(digest.anomalies.some((a) => a.code === 'phase1a_auth_degradation'), false, 'Auth degradation was only 2.9%');
    assert.deepEqual(
      [covAnom?.severity, covAnom?.uncrawled_keywords_today, covAnom?.coverage_ratio, leaseAnom?.severity, leaseAnom?.stranded_leases_count],
      ['critical', 332, 0.5921, 'warning', 8]
    );
    assert.deepEqual([digest.severity, digest.fail_closed, shouldFailClosedOvernightDigest(digest)], ['critical', true, true]);
    assert.match(digest.markdown, /\| Phase 1A Active Coverage \| 482\/814 crawled \(59\.2%, uncrawled=332, stranded_leases=8\) \|/);

    const wh = buildAnomalyWebhookPayload(digest);
    assert.deepEqual(
      [
        wh.summary.phase1a_active_keywords_total,
        wh.summary.phase1a_active_crawled_today,
        wh.summary.phase1a_uncrawled_keywords_today,
        wh.summary.phase1a_coverage_ratio,
        wh.summary.phase1a_stranded_leases_count
      ],
      [814, 482, 332, 0.5921, 8]
    );
  });

  it('enforces exact warning vs critical thresholds, Guest-only coverage, stage-skip gating, legacy compatibility & fatal PG rethrow', async () => {
    // 1. 100% coverage & 0 stranded leases -> ok
    const fullCov = evaluateOvernightAnomalies({
      phase1a_auth: { active_keywords_total: 814, active_crawled_today: 814, uncrawled_keywords_today: 0, coverage_ratio: 1, stranded_leases_count: 0 }
    });
    assert.deepEqual([fullCov.severity, fullCov.anomalies.length], ['ok', 0]);

    // 2. Warning band: 1 <= uncrawled < 10 && coverage_ratio >= 0.95 (including exact 95.0% boundary 19/20)
    for (const [tot, crawled, expUncrawled] of [[814, 810, 4], [20, 19, 1], [200, 191, 9]]) {
      const r = evaluateOvernightAnomalies({ phase1a_auth: { active_keywords_total: tot, active_crawled_today: crawled } });
      const a = r.anomalies.find((x) => x.code === 'phase1a_incomplete_coverage');
      assert.deepEqual([r.severity, a?.severity, a?.uncrawled_keywords_today, shouldFailClosedOvernightDigest(r)], ['warning', 'warning', expUncrawled, false], `${crawled}/${tot}`);
    }

    // 3. Critical band: uncrawled >= 10 (even if >= 95%) OR coverage_ratio < 0.95 (even if uncrawled < 10)
    for (const [tot, crawled, label] of [[1000, 990, '10 uncrawled @ 99%'], [100, 94, '6 uncrawled @ 94%'], [10, 9, '1 uncrawled @ 90%']]) {
      const r = evaluateOvernightAnomalies({ phase1a_auth: { active_keywords_total: tot, active_crawled_today: crawled } });
      const a = r.anomalies.find((x) => x.code === 'phase1a_incomplete_coverage');
      assert.deepEqual([r.severity, a?.severity, shouldFailClosedOvernightDigest(r)], ['critical', 'critical', true], label);
    }

    // 4. Stranded leases alone (0 uncrawled) emits warning phase1a_stranded_leases only
    const leaseOnly = evaluateOvernightAnomalies({
      phase1a_auth: { active_keywords_total: 100, active_crawled_today: 100, stranded_leases_count: 3 }
    });
    assert.deepEqual([leaseOnly.severity, leaseOnly.anomalies.map((a) => `${a.severity}:${a.code}`)], ['warning', ['warning:phase1a_stranded_leases']]);

    // 5. Guest-only deployment (0 cookies) still fires critical phase1a_incomplete_coverage
    const guestDrop = evaluateOvernightAnomalies({
      cookie_pool: { total_cookies: 0, enabled_cookies: 0, healthy_count: 0 },
      phase1a_auth: { cookie_enabled_workspaces: 0, enabled_cookies: 0, active_keywords_total: 100, active_crawled_today: 50, stranded_leases_count: 2 }
    });
    assert.deepEqual(
      [guestDrop.severity, guestDrop.anomalies.map((a) => a.code)],
      ['critical', ['phase1a_incomplete_coverage', 'phase1a_stranded_leases']]
    );

    // 6. Suppressed cleanly when preflight failed, any stage cancelled, daily-pulse skipped/cancelled, or legacy 0 active_keywords_total
    const incompleteP1a = { active_keywords_total: 814, active_crawled_today: 482, uncrawled_keywords_today: 332, coverage_ratio: 0.5921, stranded_leases_count: 8 };
    const suppressedCases = [
      [{ id: 'preflight-guard', label: 'Stage 0', result: 'failure' }, { id: 'daily-pulse', label: 'Stage 1', result: 'skipped' }],
      [{ id: 'preflight-guard', label: 'Stage 0', result: 'success' }, { id: 'daily-pulse', label: 'Stage 1', result: 'success' }, { id: 'creator-sync', label: 'Stage 2', result: 'cancelled' }],
      [{ id: 'preflight-guard', label: 'Stage 0', result: 'success' }, { id: 'daily-pulse', label: 'Stage 1', result: 'skipped' }],
      [{ id: 'preflight-guard', label: 'Stage 0', result: 'success' }, { id: 'daily-pulse', label: 'Stage 1', result: 'cancelled' }]
    ];
    for (const stages of suppressedCases) {
      const ev = evaluateOvernightAnomalies({ stages, phase1a_auth: incompleteP1a });
      assert.equal(ev.anomalies.some((a) => a.code === 'phase1a_incomplete_coverage' || a.code === 'phase1a_stranded_leases'), false);
    }
    const legacy = evaluateOvernightAnomalies({
      phase1a_auth: { cookie_enabled_workspaces: 1, enabled_cookies: 2, crawled_keywords_today: 20, clean_auth_keywords_today: 20 }
    });
    assert.deepEqual([legacy.severity, legacy.anomalies.length], ['ok', 0]);

    // 7. Fatal PG error (42703) inside coverage query propagates out of collectPhase1AAuthTelemetry
    const fatalErr = Object.assign(new Error('column wk.crawl_lease_token does not exist'), { code: '42703' });
    const fatalDb = createDigestMockSql({
      throwOnQuery: (q) => { if (/AS active_keywords_total/i.test(q)) throw fatalErr; }
    });
    await assert.rejects(
      () => collectPhase1AAuthTelemetry(fatalDb.sql, { utcDate: '2026-12-27', workspaceId: 2, warnings: [] }),
      (e) => e === fatalErr
    );
  });
});

describe('247.2 [P0-2] Recovered Intermediate phase1b-pass2 Failure Downgrade', () => {
  it('emits warning stage_recovered when Pass 3 succeeds cleanly and preserves critical stage_failure otherwise', async () => {
    // 1. End-to-end: Pass 2 failed (leaving stale Pass-2 manifest 120 deferred), Pass 3 succeeded with 0 remaining & needs_resume=false
    const recDb = createDigestMockSql({
      manifests: [{ transient_deferred_count: 120 }, { transient_deferred_count: 500 }],
      resumeCounter: { remaining_due: 120, last_remaining_due: 120 },
      phase1aCoverageRow: { active_keywords_total: 814, active_crawled_today: 814, stranded_leases_count: 0 }
    });
    await runOvernightPreflight({
      sql: recDb.sql, nowMs: Date.parse('2026-12-27T01:17:05.000Z'),
      getSystemSettingsFn: async () => ({ overnight_stages: {} }),
      env: { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TRIGGER_ORIGIN: 'wake_shield_cron', GITHUB_RUN_ID: 'pr07_p2_rec' }
    });
    const recDigest = await runOvernightDigest({
      sql: recDb.sql, nowMs: NOW_MS, logger: SILENT,
      env: {
        ...OK_STAGES_ENV,
        GITHUB_RUN_ID: 'pr07_p2_rec',
        STAGE1_NEEDS_RESUME: 'true', STAGE1_REMAINING_DUE: '500',
        STAGE1P2_RESULT: 'failure', STAGE1P2_NEEDS_RESUME: 'true', STAGE1P2_REMAINING_DUE: '120',
        STAGE1P3_RESULT: 'success', STAGE1P3_NEEDS_RESUME: 'false', STAGE1P3_REMAINING_DUE: '0'
      }
    });
    assert.deepEqual(
      [
        recDigest.severity,
        shouldFailClosedOvernightDigest(recDigest),
        recDigest.phase1b.pidgets_deferred,
        recDigest.phase1b.recovered_transient_deferred,
        recDigest.anomalies.map((a) => `${a.severity}:${a.code}:${a.stage}`)
      ],
      ['warning', false, 0, 620, ['warning:stage_recovered:phase1b-pass2']]
    );
    assert.equal(recDb.store.get(`${OVERNIGHT_STATE_CACHE_KIND}|US|run_guard:2026-12-27`)?.payload?.status, 'completed_with_warnings');

    // 2. Fail-closed cases: Pass 3 skipped, Pass 3 failed, unresolved pidgets_deferred > 0, terminal_needs_resume=true, or non-pass2 stage failed
    const failCases = [
      {
        label: 'Pass 3 skipped',
        stages: [{ id: 'phase1b-pass2', label: 'Stage 1 (Pass 2)', result: 'failure' }, { id: 'phase1b-pass3', label: 'Stage 1 (Pass 3)', result: 'skipped' }],
        phase1b: { pidgets_deferred: 0, terminal_needs_resume: false },
        wantStage: 'phase1b-pass2'
      },
      {
        label: 'Pass 3 failed',
        stages: [{ id: 'phase1b-pass2', label: 'Stage 1 (Pass 2)', result: 'failure' }, { id: 'phase1b-pass3', label: 'Stage 1 (Pass 3)', result: 'failure' }],
        phase1b: { pidgets_deferred: 0, terminal_needs_resume: false },
        wantStage: 'phase1b-pass2'
      },
      {
        label: 'Pass 3 succeeded but pidgets_deferred > 0',
        stages: [{ id: 'phase1b-pass2', label: 'Stage 1 (Pass 2)', result: 'failure' }, { id: 'phase1b-pass3', label: 'Stage 1 (Pass 3)', result: 'success' }],
        phase1b: { pidgets_deferred: 15, terminal_needs_resume: false },
        wantStage: 'phase1b-pass2'
      },
      {
        label: 'Pass 3 succeeded but terminal_needs_resume=true',
        stages: [{ id: 'phase1b-pass2', label: 'Stage 1 (Pass 2)', result: 'failure' }, { id: 'phase1b-pass3', label: 'Stage 1 (Pass 3)', result: 'success' }],
        phase1b: { pidgets_deferred: 0, terminal_needs_resume: true },
        wantStage: 'phase1b-pass2'
      },
      {
        label: 'Stage 2 failed despite Pass 3 success',
        stages: [{ id: 'creator-sync', label: 'Stage 2', result: 'failure' }, { id: 'phase1b-pass3', label: 'Stage 1 (Pass 3)', result: 'success' }],
        phase1b: { pidgets_deferred: 0, terminal_needs_resume: false },
        wantStage: 'creator-sync'
      }
    ];
    for (const tc of failCases) {
      const ev = evaluateOvernightAnomalies({ stages: tc.stages, phase1b: tc.phase1b });
      const sf = ev.anomalies.find((a) => a.code === 'stage_failure' && a.stage === tc.wantStage);
      assert.deepEqual([ev.severity, sf?.severity, ev.anomalies.some((a) => a.code === 'stage_recovered')], ['critical', 'critical', false], tc.label);
    }
  });
});

describe('247.3 [P1-1] Decoupled Phase 1B remaining_due vs pidgets_deferred', () => {
  it('keeps pidgets_deferred strictly for Pidgets deferrals and emits phase1b_remaining_due (1..25 warning, >25 critical)', async () => {
    // 1. Live SQL telemetry: 0 transient deferrals + 18 remaining_due -> pidgets_deferred=0, remaining_due=18
    const decDb = createDigestMockSql({
      manifests: [{ transient_deferred_count: 0, soft_wall_clock_hit: false }],
      resumeCounter: { remaining_due: 18, last_remaining_due: 18 },
      phase1aCoverageRow: { active_keywords_total: 100, active_crawled_today: 100, stranded_leases_count: 0 }
    });
    const telLive = await collectPhase1BTelemetry(decDb.sql, {
      utcDate: '2026-12-27', workspaceId: null, warnings: [],
      env: { STAGE1_RESULT: 'success', STAGE1_NEEDS_RESUME: 'false', STAGE1_REMAINING_DUE: '18' }
    });
    assert.deepEqual([telLive.pidgets_deferred, telLive.remaining_due, telLive.recovered_transient_deferred], [0, 18, 0]);

    // 2. Null SQL fallback also decouples remaining_due from pidgets_deferred while honoring STAGE1_PIDGETS_DEFERRED
    const telNoSql = await collectPhase1BTelemetry(null, {
      utcDate: '2026-12-27', workspaceId: null, warnings: [],
      env: { STAGE1_RESULT: 'success', STAGE1_REMAINING_DUE: '18' }
    });
    assert.deepEqual([telNoSql.pidgets_deferred, telNoSql.remaining_due], [0, 18]);
    const telExplicit = await collectPhase1BTelemetry(null, {
      utcDate: '2026-12-27', workspaceId: null, warnings: [],
      env: { STAGE1_RESULT: 'success', STAGE1_REMAINING_DUE: '18', STAGE1_PIDGETS_DEFERRED: '7' }
    });
    assert.deepEqual([telExplicit.pidgets_deferred, telExplicit.remaining_due], [7, 18]);

    // 3. End-to-end digest: 18 residual pins with 0 deferrals & soft_wall_clock_hit=false is noise-suppressed (ok); with soft_wall_clock_hit=true -> warning phase1b_remaining_due
    const okCleanDigest = await runOvernightDigest({
      sql: decDb.sql, nowMs: NOW_MS, logger: SILENT,
      env: { ...OK_STAGES_ENV, STAGE1_NEEDS_RESUME: 'false', STAGE1_REMAINING_DUE: '18' }
    });
    assert.deepEqual([okCleanDigest.severity, okCleanDigest.anomalies.length], ['ok', 0]);

    const warnDb = createDigestMockSql({
      manifests: [{ transient_deferred_count: 0, soft_wall_clock_hit: true }],
      resumeCounter: { remaining_due: 18, last_remaining_due: 18 },
      phase1aCoverageRow: { active_keywords_total: 100, active_crawled_today: 100, stranded_leases_count: 0 }
    });
    const warnDigest = await runOvernightDigest({
      sql: warnDb.sql, nowMs: NOW_MS, logger: SILENT,
      env: { ...OK_STAGES_ENV, STAGE1_NEEDS_RESUME: 'false', STAGE1_REMAINING_DUE: '18' }
    });
    assert.deepEqual(
      [warnDigest.severity, shouldFailClosedOvernightDigest(warnDigest), warnDigest.anomalies.map((a) => `${a.severity}:${a.code}`)],
      ['warning', false, ['warning:phase1b_remaining_due']]
    );

    // 4. Exact boundary checks: 1..25 without soft_wall_clock_hit/transient_deferred -> suppressed; with soft_wall_clock_hit -> warning; 26 -> critical; pidgets_deferred>0 or terminal_needs_resume suppresses duplicate phase1b_remaining_due
    const rNoise = evaluateOvernightAnomalies({ phase1b: { pidgets_deferred: 0, remaining_due: 25, terminal_needs_resume: false, soft_wall_clock_hit: false, total_transient_deferred: 0 } });
    const r1 = evaluateOvernightAnomalies({ phase1b: { pidgets_deferred: 0, remaining_due: 1, terminal_needs_resume: false, soft_wall_clock_hit: true } });
    const r25 = evaluateOvernightAnomalies({ phase1b: { pidgets_deferred: 0, remaining_due: 25, terminal_needs_resume: false, total_transient_deferred: 3 } });
    const r26 = evaluateOvernightAnomalies({ phase1b: { pidgets_deferred: 0, remaining_due: 26, terminal_needs_resume: false } });
    const rDef = evaluateOvernightAnomalies({ phase1b: { pidgets_deferred: 5, remaining_due: 30, terminal_needs_resume: false } });
    const rRes = evaluateOvernightAnomalies({ phase1b: { pidgets_deferred: 0, remaining_due: 10, terminal_needs_resume: true } });
    assert.deepEqual(
      [
        rNoise.anomalies.length,
        r1.anomalies.map((a) => `${a.severity}:${a.code}`),
        r25.anomalies.map((a) => `${a.severity}:${a.code}`),
        r26.anomalies.map((a) => `${a.severity}:${a.code}`),
        shouldFailClosedOvernightDigest(r26),
        rDef.anomalies.map((a) => `${a.severity}:${a.code}`),
        rRes.anomalies.map((a) => `${a.severity}:${a.code}`)
      ],
      [
        0,
        ['warning:phase1b_remaining_due'],
        ['warning:phase1b_remaining_due'],
        ['critical:phase1b_remaining_due'],
        true,
        ['critical:pidgets_deferred'],
        ['critical:pidgets_deferred']
      ]
    );
  });
});

describe('247.4 [P2-2] SSOT Markdown Table Pipe Escaping & Clean Step Summary Separators', () => {
  it('escapes unescaped pipes and collapses newlines in renderMarkdownTable without double-escaping and renders crisp summaries', async () => {
    // 1. Direct SSOT renderMarkdownTable sanitization
    const tbl = renderMarkdownTable(
      ['Col | A', 'Col \\| B', 'Line\nBreak'],
      [
        ['val | 1', 'already \\| escaped', 'foo\r\nbar\nbaz'],
        [null, undefined, 42]
      ],
      ['left', 'center', 'right']
    );
    const lines = tbl.trim().split('\n');
    assert.deepEqual(lines, [
      '| Col \\| A | Col \\| B | Line Break |',
      '| :--- | :---: | ---: |',
      '| val \\| 1 | already \\| escaped | foo bar baz |',
      '|  |  | 42 |'
    ]);
    for (const line of lines) {
      assert.equal(countUnescapedPipes(line), 4, `Expected exactly 4 unescaped column delimiters in: ${line}`);
    }

    // 2. Stage 0 overnight-preflight Step Summary uses crisp ' · ' separator (zero raw/escaped pipes in cell)
    await withTempSyntheticRepo('pae-247-pre-', { 'sum.md': '' }, async (dir) => {
      const sumPath = path.join(dir, 'sum.md');
      const preDb = createDigestMockSql();
      await runOvernightPreflight({
        sql: preDb.sql, nowMs: NOW_MS,
        getSystemSettingsFn: async () => ({
          overnight_stages: { stage2_creator_sync: true, stage3_taxonomy: false, stage4_creator_metrics: true, stage5_domain_intel: true }
        }),
        env: { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TRIGGER_ORIGIN: 'manual', GITHUB_RUN_ID: 'pr07_md', GITHUB_STEP_SUMMARY: sumPath }
      });
      const sumText = await readTempFileText(sumPath);
      assert.match(sumText, /\| Overnight Stages \| S2:ON · S3:OFF · S4:ON · S5:ON \|/);
      for (const line of sumText.split('\n').filter((l) => l.startsWith('| '))) {
        assert.equal(countUnescapedPipes(line), 3, `Broken preflight table row: ${line}`);
      }
    });

    // 3. Stage 8 renderOvernightDigestMarkdown uses ' · ' on Stage 7 Tail Drain & Cookie Daily Requests with zero broken columns
    const md = renderOvernightDigestMarkdown({
      utc_date: '2026-12-27', severity: 'ok', trigger_origin: 'wake_shield_cron', workspace_scope: 'all', github_run_id: 'pr07_md_8',
      stages: [{ id: 'daily-pulse', label: 'Stage 1 - Daily Pulse', result: 'success' }],
      cron_drift: { trigger_origin: 'wake_shield_cron', scheduled_for_utc: '2026-12-27T01:17:00Z', run_started_at: '2026-12-27T01:17:05Z', drift_minutes: 0.1 },
      phase1a_auth: { cookie_enabled_workspaces: 1, crawled_keywords_today: 814, clean_auth_keywords_today: 814, degraded_keywords_today: 0, soft_blocked_today: 0, partial_today: 0, missing_auth_today: 0, active_keywords_total: 814, active_crawled_today: 814, uncrawled_keywords_today: 0, coverage_ratio: 1, stranded_leases_count: 0 },
      phase1b: { pidgets_deferred: 0, latest_transient_deferred: 0, total_transient_deferred: 0, recovered_transient_deferred: 0, remaining_due: 0 },
      stage7: { result: 'success', http_status: 200, tail_stage: 'idle', dispatched_count: 0, error_count: 0 },
      cookie_pool: { total_cookies: 2, enabled_cookies: 2, healthy_count: 2, cooldown_count: 0, expired_count: 0, total_daily_requests: 600, max_cookie_daily_requests: 310 },
      database: { db_size_bytes: 120 * 1024 * 1024, top_tables: [] },
      webhook: { sent: false, skipped_reason: 'no_anomalies' },
      anomalies: []
    });
    assert.match(md, /\| Stage 7 Tail Drain \| result=success · http=200 · stage=idle · dispatched=0 · errors=0 \|/);
    assert.match(md, /\| Cookie Daily Requests \(UTC\) \| total=600 · max_single_cookie=310 \|/);
    assert.equal(md.includes('\\|'), false, 'Healthy digest markdown must not need escaped pipes in normal cells');
    for (const line of md.split('\n').filter((l) => l.startsWith('| '))) {
      assert.equal(countUnescapedPipes(line), 3, `Expected 2-column table row with 3 pipes: ${line}`);
    }
  });
});

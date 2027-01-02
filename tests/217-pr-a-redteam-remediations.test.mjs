/**
 * tests/217-pr-a-redteam-remediations.test.mjs
 *
 * PR #50 Independent Red-Team Audit Remediation Suite (`<= 490 NL`, 0 `node:fs`, 0 public IPv4):
 * - 217.1 [P0-1] Manual Phase-1B-Only Catch-Up 20-Shard Scaling & Clean Same-Day Resume Budget (`self_resume` loop-proof)
 * - 217.2 [P0-2] Stale `24h` Velocity `NULL` Semantics, `[G1]` Smart Bulk-Pruning Safety & Ceiling/Jump `0` Preservation
 * - 217.3 [P1-1] Pin Dossier Hero KPI Ribbon Staleness Parity (Preserving Historical Ledger Rows & Hydration Baselines)
 * - 217.4 [P1-2] Zero Residual `updated_at` Spoofs of `last_scraped_at` (Dossier Master Record & Pulse `active_pins_24h`)
 * - 217.5 [P1-3] Unified Stage-0 / Worker Due-Pin Predicate (`annotationSatisfiedSql` + `target_utc_date` Rollover Anchor)
 * - 217.6 [P1-4] + [P2-1] Shard-Scoped Multi-Batch 600s Fail-Fast (0 Sleeps, 0 Breaker-Reset Thrashing) & Forensic 429 Logs
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { resolveFleetLaneBudget } from '../src/lib/fleet-lane-budget.mjs';
import { runKeywordFleetDispatch } from '../scripts/lib/keyword-fleet-dispatch.mjs';
import {
  evaluateAndDispatchDailyPulseResume,
  resetDailyPulseScopeResumeBudget
} from '../scripts/lib/keyword-fleet-resume.mjs';
import {
  buildPhase1BDuePinPredicateSql,
  countDueVelocityPins
} from '../scripts/lib/keyword-velocity-due-sql.mjs';
import { discoverOrderedDueVelocityPins } from '../scripts/lib/phase1b-due-pins-sql.mjs';
import { runOvernightPreflight } from '../scripts/overnight-preflight.mjs';
import { inspectAndFlushVelocitySlice } from '../scripts/lib/keyword-velocity-phase1b.mjs';
import { runGlobalKeywordSweepMode } from '../scripts/lib/keyword-velocity-mode-a.mjs';
import { queryPruneFolderPinCandidates } from '../src/modules/keywords/folders-pruning-sql.mjs';
import { buildUnifiedDossier } from '../src/modules/pins/dossier-builder.mjs';
import { buildPulseKpiCtesSql } from '../src/modules/pulse/pulse-radar-window-sql.mjs';
import { globalPidgetsCircuitBreaker } from '../src/lib/circuit-breaker.mjs';
import { fetchPinsBatchFromPidgets } from '../src/core/pinterest/pin-pidgets.mjs';
import { PAE_SHELL_TEXT } from '../src/ui/shell-asset.mjs';
import { getClientJsAsset } from '../src/ui/client-assets.mjs';
import { TEST_API_KEY, createMockSql, withMockedGlobalFetch } from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';
import { instantiateStudioWithShell } from './helpers/ui-shell-alpine-audit.mjs';

const WS_HDR = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' };
const WORKSPACES_FIXTURE = [
  { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 }
];

function unwrapParam(val) {
  const raw = (val && typeof val === 'object' && Object.prototype.hasOwnProperty.call(val, 'value')) ? val.value : val;
  if (typeof raw === 'string') { try { return JSON.parse(raw); } catch (_) { return raw; } }
  return structuredClone(raw);
}

function makeCompletePin(pinId) {
  return {
    pin_id: pinId,
    keyword_id: 1,
    title: `Pin ${pinId}`,
    save_count: 180,
    repin_count: 40,
    is_hydrated: true,
    is_deep_hydrated: true,
    created_at_pinterest: '2026-10-01T00:00:00Z',
    creation_method: 'pin_resource',
    visual_annotations: ['Oak Desk'],
    last_scraped_at: '2026-12-23T01:00:00Z',
    metadata: { deep_dna_checked_at: '2026-12-20T01:00:00Z' }
  };
}

describe('217.1 [P0-1] Manual Phase-1B Catch-Up 20-Shard Scaling & Clean Same-Day Resume Lifecycle', () => {
  it('scales manual enable_serp_harvest=false catch-ups to 20 shards, caps on overnight/fanout, resets on manual/preflight, and bounds self_resume', async () => {
    // 1. Lane budget: pure Phase-1B interactive -> 20; mixed interactive -> 20; fanout -> 6
    assert.equal(resolveFleetLaneBudget({ workflow: 'daily_pulse', triggerSource: 'manual', phase1bOnly: true, keywordCount: 721 }).maxShards, 20);
    assert.equal(resolveFleetLaneBudget({ workflow: 'daily_pulse', triggerSource: 'self_resume', phase1bOnly: true, keywordCount: 721 }).maxShards, 20);
    assert.equal(resolveFleetLaneBudget({ workflow: 'daily_pulse', triggerSource: 'manual', phase1bOnly: false, keywordCount: 721 }).maxShards, 20);
    assert.equal(resolveFleetLaneBudget({ workflow: 'daily_pulse', triggerSource: 'fanout', phase1bOnly: true, keywordCount: 721 }).maxShards, 6);

    // 2. End-to-end live-like 721-keyword / 2,735-pin manual catch-up scales to 20 shards & resets saturated wall:global=2/2 counter
    const kws721 = Array.from({ length: 721 }, (_, i) => ({ id: i + 1, keyword: `kw_${i + 1}`, category: 'Home', effective_serp_top_n: 25 }));
    const todayUtc = new Date().toISOString().slice(0, 10);
    let resumeRow = {
      resume_count: 2,
      max_resumes: 2,
      remaining_due: 2733,
      last_remaining_due: 2733,
      scope_key: 'wall:global',
      resume_count_by_scope: { 'wall:global': 2 },
      last_remaining_by_scope: { 'wall:global': 2733 }
    };
    let activeOvernightHb = null;
    const makeCatchupSql = () => createMockSql((q, vals) => {
      if (/FROM public\.trends_cache/i.test(q) && vals[0] === 'overnight_state') {
        return activeOvernightHb ? [{ filter_key: 'active_stage', payload: activeOvernightHb, expires_at: new Date(Date.now() + 300_000).toISOString() }] : [];
      }
      if (/DELETE FROM trends_cache/i.test(q) && vals[0] === 'daily_pulse_resume_count') {
        resumeRow = null;
        return [];
      }
      if (/FROM trends_cache/i.test(q) && vals[0] === 'daily_pulse_resume_count') {
        return resumeRow ? [{ payload: structuredClone(resumeRow) }] : [];
      }
      if (/UPDATE trends_cache SET payload =/i.test(q) && vals[1] === 'daily_pulse_resume_count') {
        resumeRow = unwrapParam(vals[0]);
        return [];
      }
      if (/INSERT INTO trends_cache/i.test(q) && vals[0] === 'daily_pulse_resume_count') {
        resumeRow = unwrapParam(vals[2]);
        return [];
      }
      if (/FROM tracked_keywords tk/i.test(q)) return kws721;
      if (/AS remaining/i.test(q)) return [{ remaining: 2735 }];
      return [];
    });

    const manualCatchup = await runKeywordFleetDispatch({
      sql: makeCatchupSql(),
      env: { WORKSPACE_ID: 'all', ENABLE_SERP_HARVEST: 'false', TRIGGER_SOURCE: 'manual' }
    });
    assert.deepEqual([manualCatchup.phase1aTaskCount, manualCatchup.phase1bTaskCount, manualCatchup.laneBudget.maxShards], [0, 12, 20]);
    assert.equal(resumeRow, null);

    // 3. Active overnight collision STILL caps manual Phase-1B-only sweep to <= 4 shards
    activeOvernightHb = { stage: 'creator_sync', workflow: 'crawler-pipeline.yml', workspace_scope: 'all', github_run_id: 'ov-1', expires_at: new Date(Date.now() + 300_000).toISOString() };
    const duringOvernight = await runKeywordFleetDispatch({
      sql: makeCatchupSql(),
      env: { WORKSPACE_ID: 'all', ENABLE_SERP_HARVEST: 'false', TRIGGER_SOURCE: 'manual' }
    });
    assert.ok(duringOvernight.laneBudget.maxShards <= 4 && duringOvernight.phase1bTaskCount <= 4, 'Active overnight heartbeat must cap manual catch-up to <= 4 shards');
    activeOvernightHb = null;

    // 4. Recursive self_resume does NOT reset resume counter, preserving strict max_resumes=2 termination
    resumeRow = {
      resume_count: 1, max_resumes: 2, remaining_due: 900, last_remaining_due: 900,
      scope_key: 'wall:global', resume_count_by_scope: { 'wall:global': 1 }, last_remaining_by_scope: { 'wall:global': 900 }
    };
    const selfResumeDisp = await runKeywordFleetDispatch({
      sql: makeCatchupSql(),
      env: { WORKSPACE_ID: 'all', ENABLE_SERP_HARVEST: 'false', TRIGGER_SOURCE: 'self_resume' }
    });
    assert.deepEqual([selfResumeDisp.phase1bTaskCount, resumeRow.resume_count, resumeRow.resume_count_by_scope['wall:global']], [12, 1, 1]);

    // 5. POST /api/keywords/dispatch-workflow forwards trigger_source='self_resume' for machine daily_pulse_self_resume callbacks
    const ghDispatches = [];
    const routeSql = createMockSql((q) => (/FROM workspaces w/i.test(q) ? WORKSPACES_FIXTURE : []));
    const app = await createPooledTestApp({
      sql: routeSql,
      env: { GITHUB_TOKEN: 'ghp_test_token', GITHUB_REPOSITORY: 'owner/repo', PAE_EXECUTION_MODE: 'fleet' }
    });
    try {
      await withMockedGlobalFetch(async (_url, init) => {
        ghDispatches.push(JSON.parse(String(init?.body || '{}')));
        return new Response(null, { status: 204 });
      }, async () => {
        const res = await app.inject({
          method: 'POST', url: '/api/keywords/dispatch-workflow', headers: WS_HDR,
          payload: { workspace_id: 'all', enable_serp_harvest: false, force_fleet: true, source: 'daily_pulse_self_resume' }
        });
        assert.equal(res.statusCode, 200, res.body);
      });
    } finally {
      await app.close();
    }
    assert.equal(ghDispatches[0]?.inputs?.trigger_source, 'self_resume');
    assert.equal(ghDispatches[0]?.inputs?.enable_serp_harvest, 'false');

    // 6. Fresh overnight-preflight (should_run=true) resets same-day resume counter cleanly
    const nowMs = Date.parse(`${todayUtc}T04:00:00.000Z`);
    resumeRow = { resume_count: 2, max_resumes: 2, remaining_due: 500, last_remaining_due: 500, scope_key: 'wall:global', resume_count_by_scope: { 'wall:global': 2 }, last_remaining_by_scope: { 'wall:global': 500 } };
    const preSql = createMockSql((q, vals) => {
      if (/DELETE FROM trends_cache/i.test(q) && vals[0] === 'daily_pulse_resume_count') { resumeRow = null; return []; }
      if (/FROM trends_cache/i.test(q) && vals[0] === 'daily_pulse_resume_count') return resumeRow ? [{ payload: structuredClone(resumeRow) }] : [];
      if (/UPDATE trends_cache SET payload =/i.test(q) && vals[1] === 'daily_pulse_resume_count') { resumeRow = unwrapParam(vals[0]); return []; }
      return [];
    });
    const preOut = await runOvernightPreflight({
      sql: preSql, nowMs, getSystemSettingsFn: async () => ({ overnight_stages: {} }),
      env: { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TRIGGER_ORIGIN: 'manual', GITHUB_RUN_ID: 'man-ov-2', WORKSPACE_ID: 'all' }
    });
    assert.deepEqual([preOut.should_run, resumeRow], [true, null]);

    // 7. Standalone resetDailyPulseScopeResumeBudget + evaluateAndDispatchDailyPulseResume bounds recursive loop strictly at 2/2
    const remQueue = [400, 150, 40];
    const loopSql = createMockSql((q, vals) => {
      if (/AS remaining/i.test(q)) return [{ remaining: remQueue.shift() ?? 0 }];
      if (/DELETE FROM trends_cache/i.test(q) && vals[0] === 'daily_pulse_resume_count') { resumeRow = null; return []; }
      if (/FROM trends_cache/i.test(q) && vals[0] === 'daily_pulse_resume_count') return resumeRow ? [{ payload: structuredClone(resumeRow) }] : [];
      if (/UPDATE trends_cache SET payload =/i.test(q) && vals[1] === 'daily_pulse_resume_count') { resumeRow = unwrapParam(vals[0]); return []; }
      if (/INSERT INTO trends_cache/i.test(q) && vals[0] === 'daily_pulse_resume_count') { resumeRow = unwrapParam(vals[2]); return []; }
      return [];
    });
    await resetDailyPulseScopeResumeBudget(loopSql, { todayUtcIso: todayUtc, workspaceId: null, nowMs });
    const fetchStub = async () => new Response(JSON.stringify({ success: true }), { status: 200 });
    const evalEnv = { STAGE1B_RESULT: 'success', TRIGGER_SOURCE: 'self_resume', APP_PUBLIC_URL: 'https://app.example.com', API_SECRET_KEY: TEST_API_KEY };
    const r1 = await evaluateAndDispatchDailyPulseResume(loopSql, { env: evalEnv, transientDeferredCount: 50, nowMs, fetchImpl: fetchStub });
    const r2 = await evaluateAndDispatchDailyPulseResume(loopSql, { env: evalEnv, transientDeferredCount: 20, nowMs, fetchImpl: fetchStub });
    const r3 = await evaluateAndDispatchDailyPulseResume(loopSql, { env: evalEnv, transientDeferredCount: 10, nowMs, fetchImpl: fetchStub });
    assert.deepEqual([r1.resume_dispatched, r1.resume_count, r2.resume_dispatched, r2.resume_count, r3.resume_dispatched, r3.capped, r3.reason], [true, 1, true, 2, false, true, 'max_resumes_reached']);
  });
});

describe('217.2 [P0-2] Stale 24h Velocity NULL Semantics & [G1] Smart Bulk-Pruning Protection', () => {
  it('never qualifies stale >2d pins as 0/d in queryPruneFolderPinCandidates while keeping ceiling/hydration-jump suppression at 0', async () => {
    const pruneSql = createMockSql(() => []);
    await queryPruneFolderPinCandidates(pruneSql, { fid: 9, wid: 1, scope: 'all_non_active', maxDailySaveVelocity: 0 });
    const sqlText = pruneSql.calls[0]?.sql || '';
    assert.match(sqlText, /WHERE ws_vel\.daily_save_velocity IS NOT NULL\s+AND ws_vel\.daily_save_velocity <=/i);
    assert.match(sqlText, /ws_save_lat\.cur_date < \(\(NOW\(\) AT TIME ZONE 'UTC'\)::date - 2\)\s+THEN NULL::double precision/i);
    assert.match(sqlText, /\(ws_gate\.last_scraped_at AT TIME ZONE 'UTC'\)::date < \(\(NOW\(\) AT TIME ZONE 'UTC'\)::date - 2\) THEN NULL::double precision/i);
    assert.equal(/cur_date < \(\(NOW\(\) AT TIME ZONE 'UTC'\)::date - 2\)\s+THEN 0::/i.test(sqlText), false);

    // Ceiling 10,000,001 pin scraped freshly MUST still suppress to 0 (not null)
    const ceilDossier = buildUnifiedDossier({
      cleanPinId: '991100000001',
      pin: { pin_id: '991100000001', title: '10M Pin', save_count: 10_000_001, repin_count: 1000, is_hydrated: true, last_scraped_at: '2026-12-25T05:00:00Z' },
      trajectoryRows: [
        { pin_id: '991100000001', snapshot_date: '2026-12-24', save_count: 9_999_000, repin_count: 950, is_hydrated: true },
        { pin_id: '991100000001', snapshot_date: '2026-12-25', save_count: 10_000_001, repin_count: 1000, is_hydrated: true }
      ],
      referenceNow: '2026-12-25'
    });
    assert.deepEqual([ceilDossier.creative.daily_save_velocity, ceilDossier.creative.delta_saves_24h], [0, 0]);
  });
});

describe('217.3 [P1-1] Pin Dossier Hero KPI Ribbon Parity on Stale >2d Pins', () => {
  it('renders em-dash (null) in hero KPIs on stale >2d pins while preserving historical ledger deltas and hydration-jump labels', () => {
    const staleDossier = buildUnifiedDossier({
      cleanPinId: '468374430024181036',
      pin: {
        pin_id: '468374430024181036', title: 'High Protein Bowl', save_count: 1459, repin_count: 1443,
        daily_save_velocity: 46, daily_repin_velocity: 46, delta_saves_24h: 46, delta_repins_24h: 46,
        is_hydrated: true, last_scraped_at: '2026-12-24T10:40:00Z'
      },
      trajectoryRows: [
        { pin_id: '468374430024181036', snapshot_date: '2026-12-23', save_count: 1413, repin_count: 1397, is_hydrated: true },
        { pin_id: '468374430024181036', snapshot_date: '2026-12-24', save_count: 1459, repin_count: 1443, is_hydrated: true }
      ],
      referenceNow: '2026-12-27'
    });
    const { appInstance } = instantiateStudioWithShell({
      shellCode: PAE_SHELL_TEXT,
      cmdCode: getClientJsAsset('command-palette').code,
      studioCode: getClientJsAsset('pin-details').code,
      factoryExpr: "window.pinDetailApp('468374430024181036')",
      pathname: '/pin/468374430024181036'
    });
    appInstance.dossier = staleDossier;
    assert.deepEqual(
      [
        appInstance.isLive24hTelemetryStale(),
        appInstance.getLive24hVelocityNum(),
        appInstance.formatLive24hVelocity(),
        appInstance.format24hSaveDelta(),
        appInstance.isPositive24hGain(),
        appInstance.isNegative24hGain(),
        appInstance.getLive24hVelocitySign(),
        appInstance.formatLifetimeVelocityCaption()
      ],
      [true, null, '—', '—', false, false, 0, 'Lifetime: —']
    );
    // Historical Snapshot Log row retains authentic +46/d & +46 24h
    const headRow = appInstance.dossier.trajectory.daily_rows[0];
    assert.deepEqual([appInstance.formatRowVelocity(headRow), appInstance.formatDayDelta(headRow)], ['+46/d', '+46 24h']);

    // Hydration jump dossier still renders 'Hydrated baseline' (not affected by staleness guard)
    const jumpDossier = buildUnifiedDossier({
      cleanPinId: '468374430024181036',
      pin: { pin_id: '468374430024181036', title: 'Hydrated Jump', save_count: 50, repin_count: 5, is_hydrated: true, last_scraped_at: '2026-12-25T05:00:00Z' },
      trajectoryRows: [
        { pin_id: '468374430024181036', snapshot_date: '2026-12-24', save_count: null, repin_count: null, is_hydrated: false },
        { pin_id: '468374430024181036', snapshot_date: '2026-12-25', save_count: 50, repin_count: 5, is_hydrated: true }
      ],
      referenceNow: '2026-12-25'
    });
    appInstance.dossier = jumpDossier;
    assert.deepEqual([appInstance.isLive24hTelemetryStale(), appInstance.format24hSaveDelta(), appInstance.formatLive24hVelocity()], [false, 'Hydrated baseline', '—']);
  });
});

describe('217.4 [P1-2] Zero Residual updated_at Spoofs of last_scraped_at', () => {
  it('keeps creative.last_scraped_at null on unhydrated SERP-touched pins and excludes lu.updated_at from Pulse active_pins_24h', () => {
    const dossier = buildUnifiedDossier({
      cleanPinId: '991200000001',
      pin: {
        pin_id: '991200000001', title: 'SERP Stub', save_count: null, repin_count: null,
        is_hydrated: false, last_scraped_at: null, updated_at: '2026-12-25T10:46:00.000Z'
      },
      newbornContextRow: {
        pin_id: '991200000001', save_count: 80, last_seen_at: '2026-12-25T10:46:00.000Z', updated_at: '2026-12-25T10:46:00.000Z'
      },
      trajectoryRows: [],
      referenceNow: '2026-12-25'
    });
    assert.equal(dossier.creative.last_scraped_at, null);
    assert.equal(dossier.trajectory.daily_rows.length, 0);

    const kpiSql = buildPulseKpiCtesSql({ windowDays: 1, domEligibleFrag: 'TRUE' }).strings.join('');
    assert.match(kpiSql, /GREATEST\(lu\.last_scraped_at,\s*lu\.local_anchor_ts\)\s*>=\s*wc\.win_cutoff/i);
    assert.equal(/GREATEST\(lu\.last_scraped_at,\s*lu\.updated_at/i.test(kpiSql), false);
  });
});

describe('217.5 [P1-3] Unified Stage-0 & Worker Due-Pin Predicate + target_utc_date Rollover Anchor', () => {
  it('shares annotationSatisfiedSql across countDueVelocityPins, discoverOrderedDueVelocityPins, and dynamic queue workers with target_utc_date anchor', async () => {
    const dueSql = createMockSql(() => [{ remaining: 3 }]);
    await countDueVelocityPins(dueSql, { todayUtcIso: '2026-12-25', velocityKeywordIds: [1], enforceDailyFreshnessCap: true, emptyAnnotationRetryEnabled: true, emptyAnnotationRetryDays: 7 });
    assert.match(dueSql.calls[0].sql, /OR NOT \(COALESCE\(jsonb_typeof\(ump\.visual_annotations\) = 'array'/i);
    assert.match(dueSql.calls[0].sql, /deep_dna_checked_at[\s\S]*INTERVAL '7 days'/i);
    assert.match(dueSql.calls[0].sql, /\(ump\.is_hydrated = TRUE AND ump\.save_count IS NOT NULL\)\s+OR\s+COALESCE\(ump\.metadata->>'hydration_attempted_utc',\s*''\)\s*<\s*\$\d+/i);

    const discSql = createMockSql(() => []);
    await discoverOrderedDueVelocityPins(discSql, {
      mode: 'keyword_sweep', scopedKeywordIds: [1], includeStandalonePools: false,
      targetUtcDate: '2026-12-25', enforceDailyFreshnessCap: true, emptyAnnotationRetryEnabled: true, emptyAnnotationRetryDays: 7
    });
    assert.match(discSql.calls[0].sql, /'2026-12-25'::date/i);
    assert.match(discSql.calls[0].sql, /COALESCE\(ump\.metadata->>'hydration_attempted_utc',\s*''\) >= '2026-12-25'/i);
    assert.match(discSql.calls[0].sql, /deep_dna_checked_at[\s\S]*INTERVAL '7 days'/i);

    const anchoredPred = buildPhase1BDuePinPredicateSql(dueSql, { alias: 'ump', targetUtcDate: '2026-12-25', enforceDailyFreshnessCap: true }).text;
    assert.match(anchoredPred, /\(ump\.last_scraped_at AT TIME ZONE 'UTC'\)::date >= '2026-12-25'::date/i);
    assert.match(anchoredPred, /COALESCE\(ump\.metadata->>'hydration_attempted_utc',\s*''\) >= '2026-12-25'/i);

    const workerSql = createMockSql(() => []);
    await runGlobalKeywordSweepMode({
      sql: workerSql,
      cfg: {
        fleetPhase: 'phase1b', workerIndex: 0, workerTotal: 2, compactMatrix: true,
        rawTargetKeyword: 'all', targetKeyword: '', workspaceIdInput: 1, enableSerpHarvest: false,
        maxCatalogInspect: 0, targetUtcDate: '2026-12-25', enforceDailyFreshnessCap: true
      }
    });
    const serpQuery = workerSql.calls.find((c) => /FROM keyword_serp_positions ksp/i.test(c.sql));
    assert.ok(serpQuery && /'2026-12-25'::date/i.test(serpQuery.sql), 'Mode A dynamic queue worker must anchor due predicate to manifest target_utc_date');
  });
});

describe('217.6 [P1-4] + [P2-1] Shard-Scoped Multi-Batch 600s Fail-Fast & Forensic 429 Header Logging', () => {
  it('fails fast across 3 streaming batches with 1 fetch, 0 sleeps, immediate OPEN breaker (600s) and allowlisted 429 header logs only', async () => {
    globalPidgetsCircuitBreaker.reset();
    const origReset = globalPidgetsCircuitBreaker.reset.bind(globalPidgetsCircuitBreaker);
    const origWarn = console.warn;
    let breakerResets = 0;
    let fetchCalls = 0;
    const sleepCalls = [];
    const warns = [];

    globalPidgetsCircuitBreaker.reset = (...args) => {
      breakerResets += 1;
      return origReset(...args);
    };
    console.warn = (...a) => warns.push(a.join(' '));

    try {
      const pins750 = Array.from({ length: 750 }, (_, i) => makeCompletePin(String(930000000000 + i)));
      const res = await inspectAndFlushVelocitySlice({
        sql: null,
        pins: pins750,
        context: { id: 1 },
        sliceLabel: 'ShardFailFastTest',
        streamBatchSize: 250,
        retryConfig: { emptyAnnotationRetryEnabled: true, emptyAnnotationRetryDays: 7 },
        inspectOptions: {
          nowMs: Date.parse('2026-12-25T10:00:00Z'),
          skipJitter: true,
          batchPidgetsFn: (ids, opts) => fetchPinsBatchFromPidgets(ids, {
            ...opts,
            concurrency: 1,
            randomFn: () => 0,
            sleepFn: async (ms) => { sleepCalls.push(ms); },
            retrySleepFn: async (ms) => { sleepCalls.push(ms); },
            circuitBreaker: globalPidgetsCircuitBreaker,
            fetchImpl: async () => {
              fetchCalls += 1;
              return new Response('Too Many Requests', {
                status: 429,
                headers: {
                  'retry-after': '15',
                  'x-pinterest-rate-limited': 'true',
                  'x-envoy-upstream-service-time': '84',
                  'set-cookie': '_pinterest_sess=TOP_SECRET_COOKIE_NEVER_LOG; HttpOnly'
                }
              });
            }
          })
        }
      });

      assert.deepEqual(sleepCalls, [], '600s fail-fast must execute 0 probe sleeps across all 3 streaming batches');
      assert.equal(fetchCalls, 1, 'Only 1 fetch on first 429 across all 3 streaming batches');
      assert.equal(breakerResets, 0, 'Must perform 0 destructive breaker resets');
      assert.equal(globalPidgetsCircuitBreaker.getState().consecutiveTrips, 1);
      assert.equal(globalPidgetsCircuitBreaker.isOpen(), true, 'First 429 must leave pidgets circuit breaker OPEN');
      assert.ok(globalPidgetsCircuitBreaker.getRemainingCooldownMs() > 590_000, 'Breaker must stay OPEN for ~600s');
      assert.equal(res.transientDeferredCount, 750, 'All 750 pins across all 3 batches must be cleanly deferred');

      // [P2-1] Sanitized forensic 429 header logging with zero set-cookie leakage
      const joinedWarns = warns.join('\n');
      assert.match(joinedWarns, /chunk=1\/5/);
      assert.match(joinedWarns, /elapsedMs=\d+/);
      assert.match(joinedWarns, /xPinterestRateLimited=true/);
      assert.match(joinedWarns, /xEnvoyUpstreamMs=84/);
      assert.equal(joinedWarns.includes('TOP_SECRET_COOKIE_NEVER_LOG'), false, 'set-cookie must NEVER appear in 429 logs');
    } finally {
      globalPidgetsCircuitBreaker.reset = origReset;
      console.warn = origWarn;
      globalPidgetsCircuitBreaker.reset();
    }
  });
});

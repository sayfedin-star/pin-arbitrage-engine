/**
 * tests/255-pr12-aimd-phase1a-lanes-overnight.test.mjs
 *
 * PR-12 Behavioral Regression Suite — L1 AIMD Wire-RTT & Idle Reset, L4 Phase-1A Work-Stealing
 * & Resume Latch, L5 4-Lane Auth Attribution, L6 Queue Max & Wake-Shield/Trap #2, L7 Stage 0.
 * Strictly <= 490 NL, LF-only, 0 BOM, 0 fs reads, 0 public IPv4, 0 ESLint warnings.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { AIMD_RPS_POLICY } from '../src/lib/cookie-runtime-policy.mjs';
import { encryptSecret, buildWorkspaceCookieAad } from '../src/lib/secret-crypto.mjs';
import { dedupePositiveIdListPreserveOrder } from '../src/lib/validators.mjs';
import { resolveFleetLaneBudget } from '../src/lib/fleet-lane-budget.mjs';
import { recordSlotLatencyAndCheckStepDown, evaluateAimdSuccessProposal } from '../src/modules/workspaces/cookie-fleet-pacer.mjs';
import { createCookiePoolSession } from '../src/modules/workspaces/cookie-pool-session.mjs';
import { resetIdleAimdCookiePoolTargets } from '../src/modules/workspaces/auth-session-sql.mjs';
import { loadWorkspaceCookiePool } from '../src/modules/workspaces/cookie-pool.mjs';
import { incrementAuthLaneDailySql, normalizeAuthLane } from '../src/modules/workspaces/auth-lane-telemetry-sql.mjs';
import { reapStaleNewbornRuns } from '../src/modules/newborn/run-queue-state.mjs';
import { persistNewbornShardCompletion } from '../src/modules/newborn/shard-telemetry-sql.mjs';
import { runOvernightTailDrain } from '../src/routes/overnight-routes.mjs';
import { saveDailyPulseManifestSnapshot, loadDailyPulseManifestSnapshot } from '../scripts/lib/keyword-fleet-manifest.mjs';
import { runGlobalKeywordSweepMode } from '../scripts/lib/keyword-velocity-mode-a.mjs';
import { runPhase1ASerpBatch } from '../scripts/lib/keyword-velocity-pools.mjs';
import { evaluatePhase1AResumeCore, DAILY_PULSE_PHASE1A_RESUME_CACHE_KIND } from '../scripts/lib/keyword-fleet-phase1a-resume.mjs';
import { runKeywordFleetConsolidate } from '../scripts/lib/keyword-fleet-consolidate.mjs';
import { evaluateOvernightAnomalies } from '../scripts/overnight-digest.mjs';
import { collectWakeShieldState } from '../scripts/lib/overnight-digest-queries.mjs';
import { runOvernightPreflight } from '../scripts/overnight-preflight.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import { EXPECTED_WORKFLOWS } from '../scripts/lib/workflow-hygiene-rules.mjs';
import { createMockSql, loadWorkflowText, withTempSyntheticRepo, TEST_ENCRYPTION_KEY_HEX } from './helpers/mock-harness.mjs';

const VALID_COOKIE = '_pinterest_sess=pr12testcookievalue1234567890abcdef; csrftoken=pr12csrf0123456789; _auth=1';
const SETUP_NODE_SHA = 'actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444';
const CACHE_SHA = 'actions/cache@caa296126883cff596d87d8935842f9db880ef25';

function makeRouterSql(routes = []) {
  return createMockSql((sqlText, values) => {
    for (const r of routes) {
      if (r.match.test(sqlText)) return typeof r.handler === 'function' ? r.handler({ sql: sqlText, values }) : r.rows;
    }
    return [];
  });
}

function parseMaybeJson(val) {
  if (typeof val === 'string') { try { return JSON.parse(val); } catch { return val; } }
  return val;
}

async function buildLiveWorkflowRepoMap() {
  const wfEntries = await Promise.all(EXPECTED_WORKFLOWS.map(async (name) => [`.github/workflows/${name}`, await loadWorkflowText(name)]));
  return {
    ...Object.fromEntries(wfEntries),
    '.github/actions/setup-db-bridge/action.yml': "inputs:\n  machine-id:\n    default: ''\n  db-hostname:\n    default: ''\n  shard-index:\n    default: ''\nruns:\n  using: 'node24'\n  main: 'main.mjs'\n  post: 'post.mjs'\n  post-if: 'always()'\n",
    '.github/actions/setup-db-bridge/main.mjs': 'export {};\n',
    '.github/actions/setup-db-bridge/post.mjs': 'export {};\n',
    '.github/actions/setup-pae-node/action.yml': `runs:\n  using: 'composite'\n  steps:\n    - uses: ${SETUP_NODE_SHA}\n    - uses: ${CACHE_SHA}\n      with:\n        path: node_modules\n        key: \${{ hashFiles('package.json', 'package-lock.json', 'scripts/patch-postgres.mjs') }}\n    - shell: bash\n      run: npm ci --omit=dev\n`,
    '.github/actions/notify-fanout/action.yml': "inputs:\n  app-public-url:\n    required: true\n  api-secret-key:\n    required: true\n  scopes:\n    required: true\nruns:\n  using: 'node24'\n  main: 'main.mjs'\n",
    '.github/actions/notify-fanout/main.mjs': 'export {};\n'
  };
}

describe('255.1 PR-12 L1: Wire-RTT-Only AIMD, Floor-Latch Fix, >=6h Idle Reset, Startup Stagger & Stage 8 Canary', () => {
  it('samples wire RTT only via onAuthRequestSent (no double-sampling on skipTelemetry:true), scales +0.15 over 20 kw at 2.5 pages/kw, and enforces 5000ms brownout valve', async () => {
    assert.deepEqual(
      [AIMD_RPS_POLICY.latencyWindow, AIMD_RPS_POLICY.p95HealthyCeilingMs, AIMD_RPS_POLICY.p95RecoveryMaxMs, AIMD_RPS_POLICY.p95StepDownMs, AIMD_RPS_POLICY.latencyFloorRps],
      [20, 3500, 4500, 5000, 1.0]
    );

    const nowMs = Date.UTC(2026, 3, 15, 2, 0, 0);
    let dbRps = 2.0, dbGen = 1;
    const sql = makeRouterSql([
      { match: /FROM\s+workspace_cookie_pool/i, handler: () => [{ id: 101, is_enabled: true, cookie_health: 'valid', aimd_target_rps: dbRps, aimd_generation: dbGen, backoff_strike_count: 0, auth_cooldown_until: null }] },
      { match: /UPDATE\s+workspace_cookie_pool/i, handler: ({ values }) => { dbRps = Number(values[0]); dbGen += 1; return [{ id: 101, aimd_target_rps: dbRps, aimd_generation: dbGen, backoff_strike_count: 0, auth_cooldown_until: null }]; } }
    ]);
    const session = createCookiePoolSession(sql, 7, {
      cookies: [{ id: 101, rawCookie: VALID_COOKIE, formattedCookie: VALID_COOKIE, aimdTargetRps: 2.0, aimdGeneration: 1, backoffStrikeCount: 0, isEnabled: true }],
      nowFn: () => nowMs
    });
    const sel = await session.selectActiveCookie({ nowMs });
    assert.equal(sel.ok, true);

    // 19 healthy pages + skipTelemetry:true onAuthSuccess must not double-push latency samples
    for (let i = 0; i < 19; i++) {
      await sel.authHooks.onAuthRequestSent({ latencyMs: 2200, nowMs });
      await sel.authHooks.onAuthSuccess({ skipTelemetry: true, latencyMs: 6000, nowMs });
    }
    assert.equal(sel.slot.recentLatenciesMs.length, 19);

    // 20th sample is a single 5500ms outlier -> sorted[18] = 2200ms (< 3500ms), NO step-down, and 20th healthy kw scales +0.15 -> 2.15
    await sel.authHooks.onAuthRequestSent({ latencyMs: 5500, nowMs });
    assert.equal(sel.slot.recentLatenciesMs.length, 20);
    await sel.authHooks.onAuthSuccess({ skipTelemetry: true, nowMs });
    assert.equal(sel.slot.aimdTargetRps, 2.15);

    // 2nd brownout spike pushes sorted[18] to 5100ms >= 5000ms -> proactive * 0.75 step-down (2.15 * 0.75 = 1.6125)
    await sel.authHooks.onAuthRequestSent({ latencyMs: 5100, nowMs });
    assert.equal(sel.slot.aimdTargetRps, 1.6125);
  });

  it('prevents AIMD floor-latch at latencyFloorRps=1.0 & minRps=0.25: <4500ms recovers +0.15 and floor no-ops never wipe healthy/latency windows', () => {
    const slot = { aimdTargetRps: 0.25, aimdGeneration: 4, backoffStrikeCount: 0, consecutiveHealthyCount: 0, recentLatenciesMs: [] };
    for (let i = 0; i < 20; i++) {
      const lat = recordSlotLatencyAndCheckStepDown(slot, 4000);
      assert.equal(lat.latencyStepDownTriggered, false);
    }
    let lastProp = null;
    for (let i = 0; i < 20; i++) lastProp = evaluateAimdSuccessProposal(slot);
    assert.deepEqual([lastProp.shouldCas, lastProp.action, lastProp.nextTargetRps], [true, 'additive_increase', 0.4]);

    // At latencyFloorRps=1.0 and minRps=0.25, >=5000ms brownout resets consecutiveHealthyCount=0 while keeping recentLatenciesMs sliding
    for (const floorRps of [1.0, 0.25]) {
      const latched = { aimdTargetRps: floorRps, aimdGeneration: 4, backoffStrikeCount: 2, consecutiveHealthyCount: 15, recentLatenciesMs: [] };
      let trig = null;
      for (let i = 0; i < 20; i++) trig = recordSlotLatencyAndCheckStepDown(latched, 5500);
      assert.equal(latched.consecutiveHealthyCount, 0);
      assert.deepEqual([trig.latencyStepDownTriggered, trig.brownoutActive, trig.stepDownProposal, latched.recentLatenciesMs.length], [false, true, null, 20]);
    }
  });

  it('resets >=6h idle strike-free cookies via K-aware SSOT (1.15 for K<=1, 2.0 for K>=2, 1.5 clamp for K<=1) in resetIdleAimdCookiePoolTargets and loadWorkspaceCookiePool', async () => {
    const env = { COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX };
    const enc = encryptSecret(VALID_COOKIE, { aad: buildWorkspaceCookieAad(9), env });
    const oldTs = new Date(Date.now() - (8 * 3_600_000)).toISOString();
    const freshTs = new Date(Date.now() - (1 * 3_600_000)).toISOString();

    const directSql = makeRouterSql([
      { match: /UPDATE\s+workspace_cookie_pool/i, rows: [{ id: 11, aimd_target_rps: 1.15, aimd_generation: 6 }] }
    ]);
    const directRes = await resetIdleAimdCookiePoolTargets(directSql, 9);
    assert.deepEqual([directRes.ok, directRes.resetCount, directRes.resetIds], [true, 1, [11]]);
    assert.match(directSql.calls[0].sql, /WITH\s+ws_counts\s+AS[\s\S]*::real[\s\S]*aimd_generation\s*=\s*p\.aimd_generation\s*\+\s*1[\s\S]*p\.backoff_strike_count\s*=\s*0[\s\S]*INTERVAL\s*'6 hours'/i);
    assert.deepEqual([1.15, 1.5, 2].every((v) => directSql.calls[0].values.includes(v)), true);

    // Eligible >=6h idle K=1 cookie triggers UPDATE and returns 1.15 RPS
    const idleSql = makeRouterSql([
      { match: /UPDATE\s+workspace_cookie_pool/i, rows: [{ id: 11, aimd_target_rps: 1.15, aimd_generation: 6 }] },
      { match: /FROM\s+workspace_cookie_pool/i, rows: [{ id: 11, label: 'c1', cookie_enc: enc, is_enabled: true, cookie_health: 'valid', aimd_target_rps: 0.25, aimd_generation: 5, backoff_strike_count: 0, auth_cooldown_until: null, updated_at: oldTs, cookie_checked_at: oldTs, created_at: oldTs }] },
      { match: /FROM\s+workspace_settings/i, rows: [{ auth_max_concurrent_shards_per_cookie: null }] }
    ]);
    const idlePool = await loadWorkspaceCookiePool(idleSql, 9, { env });
    assert.deepEqual([idlePool.cookies.length, idlePool.cookies[0].aimdTargetRps, idlePool.cookies[0].aimdGeneration], [1, 1.15, 6]);
    assert.equal(idleSql.calls.filter((c) => /UPDATE\s+workspace_cookie_pool/i.test(c.sql)).length, 1);

    // Non-idle or struck K=2 cookies do NOT trigger UPDATE
    const struckSql = makeRouterSql([
      { match: /FROM\s+workspace_cookie_pool/i, rows: [
        { id: 12, label: 'struck', cookie_enc: enc, is_enabled: true, cookie_health: 'valid', aimd_target_rps: 0.25, aimd_generation: 5, backoff_strike_count: 1, auth_cooldown_until: null, updated_at: oldTs, cookie_checked_at: oldTs, created_at: oldTs },
        { id: 13, label: 'recent', cookie_enc: enc, is_enabled: true, cookie_health: 'valid', aimd_target_rps: 0.5, aimd_generation: 3, backoff_strike_count: 0, auth_cooldown_until: null, updated_at: freshTs, cookie_checked_at: freshTs, created_at: oldTs }
      ] },
      { match: /FROM\s+workspace_settings/i, rows: [{ auth_max_concurrent_shards_per_cookie: null }] }
    ]);
    const struckPool = await loadWorkspaceCookiePool(struckSql, 9, { env });
    assert.deepEqual([struckPool.cookies.length, struckSql.calls.filter((c) => /UPDATE\s+workspace_cookie_pool/i.test(c.sql)).length], [2, 0]);
  });

  it('applies Phase-1A stagger once at worker startup and skips it on subsequent batches (skipPhaseStagger:true)', async () => {
    const slept = [];
    const sql = makeRouterSql([{ match: /.*/, rows: [] }]);
    const makeCache = () => ({
      getOrLoad: async () => ({ poolSession: { computePhaseStaggerMs: () => 450 } }),
      flushAll: async () => {}
    });
    const crawlFn = async () => ({ success: true, crawled_pins: 10, lease_released: true });

    await runPhase1ASerpBatch(sql, [101], {
      explicitWorkspaceId: 1, shardContextCache: makeCache(), crawlFn,
      sleepFn: async (ms) => { slept.push(ms); }, allowPhaseStaggerInTest: true, skipPhaseStagger: false
    });
    await runPhase1ASerpBatch(sql, [102], {
      explicitWorkspaceId: 1, shardContextCache: makeCache(), crawlFn,
      sleepFn: async (ms) => { slept.push(ms); }, allowPhaseStaggerInTest: true, skipPhaseStagger: true
    });
    assert.deepEqual(slept, [450], 'Startup stagger must fire once when skipPhaseStagger=false and be suppressed on skipPhaseStagger=true');
  });

  it('emits Stage 8 cookie_aimd_floor_latched as warning alone and escalates to critical when combined with phase1a_incomplete_coverage', () => {
    const cleanStages = [{ id: 'daily-pulse', label: 'Stage 1', result: 'success' }];
    const warnOut = evaluateOvernightAnomalies({
      stages: cleanStages,
      cookie_pool: { total_cookies: 2, healthy_count: 2, aimd_floor_latched_count: 1, min_aimd_target_rps: 0.25 },
      phase1a_auth: { active_keywords_total: 100, active_crawled_today: 100, uncrawled_keywords_today: 0 }
    });
    const warnItem = warnOut.anomalies.find((a) => a.code === 'cookie_aimd_floor_latched');
    assert.ok(warnItem);
    assert.equal(warnItem.severity, 'warning');
    assert.equal(warnItem.phase1a_incomplete_coverage, false);

    const critOut = evaluateOvernightAnomalies({
      stages: cleanStages,
      cookie_pool: { total_cookies: 2, healthy_count: 2, aimd_floor_latched_count: 1, min_aimd_target_rps: 0.25 },
      phase1a_auth: { active_keywords_total: 100, active_crawled_today: 80, uncrawled_keywords_today: 20 }
    });
    const critItem = critOut.anomalies.find((a) => a.code === 'cookie_aimd_floor_latched');
    assert.ok(critItem);
    assert.equal(critItem.severity, 'critical');
    assert.equal(critItem.phase1a_incomplete_coverage, true);
  });
});

describe('255.2 PR-12 L4 & L7: Order-Preserving Dedupe, workerTotal>=1 Work-Stealing, Phase-1A Resume Latch, Pre-Mutation Snapshot & Stage 0', () => {
  it('dedupePositiveIdListPreserveOrder preserves original order and round-trips serpKeywordIds through Daily Pulse manifest', async () => {
    assert.deepEqual(dedupePositiveIdListPreserveOrder([42, '7', 42, -5, 0, 'bad', 19, 7, 3]), [42, 7, 19, 3]);

    let savedPayload = null;
    const sql = makeRouterSql([
      {
        match: /INSERT\s+INTO\s+trends_cache/i,
        handler: ({ values }) => { savedPayload = parseMaybeJson(values[2]); return []; }
      },
      {
        match: /SELECT\s+payload\s+FROM\s+trends_cache/i,
        handler: () => [{ payload: savedPayload }]
      }
    ]);
    await saveDailyPulseManifestSnapshot(sql, {
      key: 'dp:test:order', serpKeywordIds: [99, 12, 99, 5, 44], velocityKeywordIds: [99, 12, 5]
    });
    const loaded = await loadDailyPulseManifestSnapshot(sql, 'dp:test:order');
    assert.deepEqual(loaded.serpKeywordIds, [99, 12, 5, 44], 'serpKeywordIds must preserve priority order');
    assert.deepEqual(loaded.velocityKeywordIds, [5, 12, 99]);
  });

  it('activates Phase-1A 3-CTE round-robin folder-interleaved work-stealing sweep even at workerTotal === 1', async () => {
    const sql = makeRouterSql([
      { match: /FROM\s+workspace_keywords\s+wk[\s\S]*workspace_cookie_pool/i, rows: [{ workspace_id: 4, queue_depth: 5, auth_max_concurrent_shards_per_cookie: null, healthy_count: 1, min_target_rps: 2.0 }] },
      { match: /FOR\s+UPDATE\s+OF\s+wk\s+SKIP\s+LOCKED/i, rows: [] },
      { match: /.*/, rows: [] }
    ]);
    await runGlobalKeywordSweepMode({
      sql,
      cfg: {
        mode: 'keyword_sweep', fleetPhase: 'phase1a', enableSerpHarvest: true,
        workerIndex: 0, workerTotal: 1, rawTargetKeyword: 'all', targetKeyword: 'all'
      }
    });
    const claimCall = sql.calls.find((c) => /FOR\s+UPDATE\s+OF\s+wk\s+SKIP\s+LOCKED/i.test(c.sql));
    assert.ok(claimCall, 'workerTotal=1 must run 3-CTE round-robin FOR UPDATE OF wk SKIP LOCKED claim loop');
    assert.match(claimCall.sql, /kw_folder_agg\s+AS\s+MATERIALIZED[\s\S]*MIN\(kfi\.folder_id\)\s+FILTER[\s\S]*AS\s+active_min_folder_id[\s\S]*folder_progressed_count[\s\S]*ranked\s+AS[\s\S]*ROW_NUMBER\(\)\s+OVER[\s\S]*PARTITION\s+BY\s+e\.workspace_id,\s*e\.primary_folder_id,\s*DATE_TRUNC\('day',\s*e\.last_crawled_at\s+AT\s+TIME\s+ZONE\s+'UTC'\)[\s\S]*AS\s+effective_round[\s\S]*claimed\s+AS[\s\S]*ORDER\s+BY[\s\S]*r\.stale_day\s+ASC\s+NULLS\s+FIRST,\s*r\.effective_round\s+ASC,\s*r\.folder_rn\s+ASC,\s*hashtext\(/i);
    assert.equal(/\bNOT\s+EXISTS\b/i.test(claimCall.sql), false, '0-SubPlan lease claim must contain ZERO NOT EXISTS SubPlans');
    const rankedBlock = claimCall.sql.match(/ranked\s+AS\s*\(([\s\S]*?)\),\s*claimed\s+AS/i)?.[1] || '';
    assert.equal(/\bLIMIT\b/i.test(rankedBlock), false, 'ranked CTE must contain ZERO LIMIT so 4-shard SKIP LOCKED never exits prematurely');
  });

  it('enforces monotonic needs_phase1a_resume latch (maxResumes=2, no_progress halt, isolated cache kind)', async () => {
    let counterRow = null;
    let dueCount = 40;
    const sql = makeRouterSql([
      { match: /AS\s+phase1a_due_count/i, handler: () => [{ phase1a_due_count: dueCount }] },
      { match: /SELECT\s+payload\s+FROM\s+trends_cache/i, handler: () => (counterRow ? [{ payload: counterRow }] : []) },
      {
        match: /INSERT\s+INTO\s+trends_cache/i,
        handler: ({ values }) => {
          assert.equal(values[0], DAILY_PULSE_PHASE1A_RESUME_CACHE_KIND);
          counterRow = parseMaybeJson(values[2]);
          return [];
        }
      }
    ]);
    const baseOpts = { env: { STAGE1A_RESULT: 'success' }, phase1aSoftWallClockHit: true, inDagResume: true, todayUtcIso: '2026-04-15' };

    const r1 = await evaluatePhase1AResumeCore(sql, baseOpts);
    assert.equal(r1.needs_phase1a_resume, true);
    assert.equal(r1.resume_count, 1);

    // Same remaining_due=40 -> halts with no_progress
    const rStall = await evaluatePhase1AResumeCore(sql, baseOpts);
    assert.equal(rStall.needs_phase1a_resume, false);
    assert.equal(rStall.reason, 'no_progress');

    // Progress made (15 < 40) -> 2nd resume allowed
    dueCount = 15;
    const r2 = await evaluatePhase1AResumeCore(sql, baseOpts);
    assert.equal(r2.needs_phase1a_resume, true);
    assert.equal(r2.resume_count, 2);

    // Further progress (5 < 15) -> capped at maxResumes=2
    dueCount = 5;
    const rCap = await evaluatePhase1AResumeCore(sql, baseOpts);
    assert.equal(rCap.needs_phase1a_resume, false);
    assert.equal(rCap.capped, true);
    assert.equal(rCap.reason, 'max_resumes_reached');
  });

  it('snapshots Phase-1B remaining_due BEFORE catchPage1NewbornPinsSql in runKeywordFleetConsolidate', async () => {
    const order = [];
    const sql = makeRouterSql([
      {
        match: /SELECT\s+payload\s+FROM\s+trends_cache/i,
        rows: [{ payload: { mode: 'keyword_sweep', velocity_keyword_ids: [10], target_utc_date: '2026-04-15', soft_wall_clock_hit: true } }]
      },
      {
        match: /COUNT\(DISTINCT\s+(?:pool_pins|ksp)\.pin_id\)::int\s+AS\s+remaining/i,
        handler: () => { order.push('snapshot_due'); return [{ remaining: 0 }]; }
      },
      {
        match: /INSERT\s+INTO\s+workspace_newborn_pins/i,
        handler: () => { order.push('catch_page1_newborn'); return [{ pin_id: '100000000001' }]; }
      },
      { match: /.*/, rows: [] }
    ]);
    const res = await runKeywordFleetConsolidate({
      sql,
      env: { MODE: 'keyword_sweep', WORKSPACE_ID: '1', TARGET_KEYWORD: 'all', MANIFEST_KEY: 'dp:snap', STAGE1A_RESULT: 'skipped' }
    });
    const snapIdx = order.indexOf('snapshot_due');
    const catchIdx = order.indexOf('catch_page1_newborn');
    assert.ok(snapIdx !== -1 && catchIdx !== -1 && snapIdx < catchIdx, `expected snapshot_due before catch_page1_newborn, got ${JSON.stringify(order)}`);
    assert.equal(res.resume?.needs_resume, false);
  });

  it('enforces INTERACTIVE_BASE_CAP=20 and Stage 0 stage2_has_due (false when empty, true when due, fail-open on transient DB error)', async () => {
    const interactiveBudget = resolveFleetLaneBudget({ workflow: 'daily_pulse', triggerSource: 'interactive', zone: 'zone_b', guestOnly: true });
    assert.equal(interactiveBudget.baseCap, 20);
    assert.equal(interactiveBudget.maxShards, 20);

    const makePreflightSql = () => makeRouterSql([
      { match: /INSERT\s+INTO\s+(?:public\.)?trends_cache/i, rows: [{ filter_key: 'daily_run_guard:2026-04-15' }] },
      { match: /UPDATE\s+(?:public\.)?workspace_cookie_pool/i, rows: [] },
      { match: /.*/, rows: [] }
    ]);
    const sysFn = async () => ({ overnight_stages: { stage2_creator_sync: true, stage3_taxonomy: true, stage4_creator_metrics: true, stage5_domain_intel: true } });

    const emptyOut = await runOvernightPreflight({
      sql: makePreflightSql(), env: { INPUT_TRIGGER_ORIGIN: 'manual' },
      getSystemSettingsFn: sysFn, queryActiveCreatorsForDispatchFn: async () => []
    });
    assert.equal(emptyOut.stage2_has_due, false);

    const dueOut = await runOvernightPreflight({
      sql: makePreflightSql(), env: { INPUT_TRIGGER_ORIGIN: 'manual' },
      getSystemSettingsFn: sysFn, queryActiveCreatorsForDispatchFn: async () => [{ id: 55 }]
    });
    assert.equal(dueOut.stage2_has_due, true);

    const failOpenOut = await runOvernightPreflight({
      sql: makePreflightSql(), env: { INPUT_TRIGGER_ORIGIN: 'manual' },
      getSystemSettingsFn: sysFn, queryActiveCreatorsForDispatchFn: async () => { throw new Error('transient network blip'); }
    });
    assert.equal(failOpenOut.stage2_has_due, true);

    await assert.rejects(
      () => runOvernightPreflight({
        sql: makePreflightSql(), env: { INPUT_TRIGGER_ORIGIN: 'manual' },
        getSystemSettingsFn: sysFn,
        queryActiveCreatorsForDispatchFn: async () => { throw Object.assign(new Error('missing rel'), { code: '42P01' }); }
      }),
      (err) => err?.code === '42P01'
    );
  });
});

describe('255.3 PR-12 L5 & L6: 4-Lane auth_lane_daily, yielded_to_next_night, Self-Arming Wake-Shield, Gate G4 queue:max & Trap #2', () => {
  it('incrementAuthLaneDailySql atomically upserts all 4 lanes with jsonbParam, rejects unknown lanes, and rethrows fatal PG errors', async () => {
    for (const lane of ['stage1a_serp', 'folder_intake', 'newborn_hunt', 'related_pins']) {
      assert.equal(normalizeAuthLane(lane), lane);
      const sql = makeRouterSql([{ match: /INSERT\s+INTO\s+trends_cache/i, rows: [] }]);
      const ok = await incrementAuthLaneDailySql(sql, 5, { authLane: lane, deltaSum: 12, utcDate: '2026-04-15' });
      assert.equal(ok, true);
      assert.equal(sql.calls.length, 1);
      assert.match(sql.calls[0].sql, /35 days[\s\S]*ARRAY\[\$\d+::text\]/i);
      assert.equal(sql.calls[0].values[1], 'ws:5:2026-04-15');
    }
    const noopSql = makeRouterSql([]);
    assert.equal(await incrementAuthLaneDailySql(noopSql, 5, { authLane: 'unknown_lane', deltaSum: 5 }), false);
    assert.equal(noopSql.calls.length, 0);

    const fatalSql = makeRouterSql([
      { match: /INSERT\s+INTO\s+trends_cache/i, handler: () => { throw Object.assign(new Error('undefined column'), { code: '42703' }); } }
    ]);
    await assert.rejects(
      () => incrementAuthLaneDailySql(fatalSql, 5, { authLane: 'related_pins', deltaSum: 3 }),
      (err) => err?.code === '42703'
    );
  });

  it('returns stage: yielded_to_next_night when an active non-kickoff_tail overnight heartbeat is present', async () => {
    const nowMs = Date.UTC(2026, 3, 15, 2, 10, 0);
    const sql = makeRouterSql([
      {
        match: /FROM\s+(?:public\.)?trends_cache/i,
        rows: [{ payload: { stage: 'daily_pulse', workflow: 'keyword-intelligence-velocity.yml', updated_at: new Date(nowMs - 60_000).toISOString() }, expires_at: new Date(nowMs + 300_000).toISOString() }]
      }
    ]);
    const out = await runOvernightTailDrain(sql, { nowMs, triggerSource: 'overnight_tail' });
    assert.equal(out.stage, 'yielded_to_next_night');
    assert.equal(out.active_overnight_stage, 'daily_pulse');
    assert.equal(out.dispatched_count, 0);
  });

  it('implements wake_shield_state unconditional escalation (preflight arms, digest upserts misses, warning <2, critical >=2 even when unarmed)', async () => {
    let wsPayload = null;
    const preflightSql = makeRouterSql([
      { match: /INSERT\s+INTO\s+(?:public\.)?trends_cache/i, handler: ({ sql: q, values }) => { if (values.includes('wake_shield_state') || /wake_shield_state/i.test(q)) wsPayload = parseMaybeJson(values[2]); return [{ filter_key: 'daily_run_guard:2026-04-15' }]; } },
      { match: /.*/, rows: [] }
    ]);
    const pf = await runOvernightPreflight({
      sql: preflightSql, env: { INPUT_TRIGGER_ORIGIN: 'wake_shield_cron' },
      nowMs: Date.UTC(2026, 3, 15, 1, 17, 0),
      getSystemSettingsFn: async () => ({ overnight_stages: { stage2_creator_sync: false } })
    });
    assert.equal(pf.wake_shield_armed, true);
    assert.equal(wsPayload.armed, true);
    assert.equal(wsPayload.consecutive_misses, 0);

    // Unarmed with consecutive_misses >= 2 -> critical (unconditional escalation)
    const unarmedAnom = evaluateOvernightAnomalies({
      stages: [], trigger_origin: 'github_schedule', wake_shield_state: { armed: false, consecutive_misses: 5 }
    }).anomalies.find((a) => a.code === 'wake_shield_missed_rescue');
    assert.equal(unarmedAnom?.severity, 'critical');

    // Armed: miss 1 -> warning, same-day idempotent -> still 1, miss 2 next day -> critical
    const wsSql = makeRouterSql([
      { match: /SELECT\s+payload\s+FROM\s+public\.trends_cache/i, handler: () => [{ payload: wsPayload }] },
      {
        match: /(?:INSERT\s+INTO|UPDATE)\s+(?:public\.)?trends_cache/i,
        handler: ({ values }) => {
          const rawJson = values.find((v) => { const p = parseMaybeJson(v); return p && typeof p === 'object' && 'consecutive_misses' in p; });
          if (rawJson !== undefined) wsPayload = parseMaybeJson(rawJson);
          return [];
        }
      }
    ]);
    const m1 = await collectWakeShieldState(wsSql, { utcDate: '2026-04-16', triggerOrigin: 'github_schedule', nowMs: Date.UTC(2026, 3, 16, 3, 17, 0) });
    assert.equal(m1.consecutive_misses, 1);
    const m1Dup = await collectWakeShieldState(wsSql, { utcDate: '2026-04-16', triggerOrigin: 'github_schedule', nowMs: Date.UTC(2026, 3, 16, 3, 25, 0) });
    assert.equal(m1Dup.consecutive_misses, 1);
    const warn1 = evaluateOvernightAnomalies({ stages: [], trigger_origin: 'github_schedule', wake_shield_state: m1 }).anomalies.find((a) => a.code === 'wake_shield_missed_rescue');
    assert.equal(warn1?.severity, 'warning');

    const m2 = await collectWakeShieldState(wsSql, { utcDate: '2026-04-17', triggerOrigin: 'github_schedule', nowMs: Date.UTC(2026, 3, 17, 3, 17, 0) });
    assert.equal(m2.consecutive_misses, 2);
    const crit2 = evaluateOvernightAnomalies({ stages: [], trigger_origin: 'github_schedule', wake_shield_state: m2 }).anomalies.find((a) => a.code === 'wake_shield_missed_rescue');
    assert.equal(crit2?.severity, 'critical');
  });

  it('enforces Gate G4 queue:max + cancel-in-progress:false and Trap #2 240m queued watchdog + started_at reset', async () => {
    const baseline = await buildLiveWorkflowRepoMap();
    await withTempSyntheticRepo('pae-pr12-g4-ok-', baseline, async (dir) => {
      const okRes = verifyWorkflowVaultAndDualModeHygiene(dir);
      assert.deepEqual(okRes.errors, []);
    });

    const badCombo = {
      ...baseline,
      '.github/workflows/overnight-orchestrator.yml': baseline['.github/workflows/overnight-orchestrator.yml']
        .replace(/cancel-in-progress:\s*false/, 'cancel-in-progress: true')
    };
    await withTempSyntheticRepo('pae-pr12-g4-bad-', badCombo, async (dir) => {
      assert.throws(() => verifyWorkflowVaultAndDualModeHygiene(dir), /forbidden concurrency combination queue: max/i);
    });

    const missingQueueMax = {
      ...baseline,
      '.github/workflows/keyword-intelligence-velocity.yml': baseline['.github/workflows/keyword-intelligence-velocity.yml']
        .replace(/^\s*queue:\s*max\s*$/m, '')
    };
    await withTempSyntheticRepo('pae-pr12-g4-noq-', missingQueueMax, async (dir) => {
      assert.throws(() => verifyWorkflowVaultAndDualModeHygiene(dir), /keyword-intelligence-velocity\.yml: concurrency must set queue: max/i);
    });

    // Trap #2: default maxQueuedMin = 240 & started_at = NOW() reset on queued -> running
    const reapSql = makeRouterSql([{ match: /UPDATE\s+newborn_runs/i, rows: [] }]);
    await reapStaleNewbornRuns(reapSql, { nowMs: Date.UTC(2026, 3, 15, 5, 0, 0) });
    assert.ok(reapSql.calls[0].values.includes(240), 'reapStaleNewbornRuns must default maxQueuedMin to 240');
    assert.ok(reapSql.calls[0].values.some((v) => typeof v === 'string' && v.includes('240m')));

    const shardSql = makeRouterSql([{ match: /UPDATE\s+newborn_runs/i, rows: [] }]);
    await persistNewbornShardCompletion(shardSql, {
      runRowId: 88, workspaceId: 1, shardIndex: 0,
      shardSummary: { shard_index: 0, status: 'completed', auth_zone_requests: 7 },
      progressDetail: 'Shard 1/2 done'
    });
    assert.match(shardSql.calls[0].sql, /started_at\s*=\s*CASE\s+WHEN\s+status\s*=\s*'queued'\s+AND\s+cancel_requested_at\s+IS\s+NULL\s+THEN\s+NOW\(\)\s+ELSE\s+started_at\s+END/i);
  });
});

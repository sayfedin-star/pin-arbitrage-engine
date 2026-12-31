/**
 * tests/283-phase1a-resume-cooldown-and-digest.test.mjs
 *
 * PR-17A Wave 2 Offline Behavioral Suite (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`, 0 public IPv4):
 *  283.1 `run_started_at` manifest round-trip (explicit ISO, env fallback, created_at fallback, zero-task).
 *  283.2 Workflow propagation: `workflow_call.inputs` only (not `workflow_dispatch`) + 5 Stage-1 calls + 4 job envs.
 *  283.3 `evaluatePhase1AResumeCore` (`phase1aAuthDeferredCount` never short-circuited; `no_recoverable_auth_cookies`).
 *  283.4 Single-runner bounded cooldown wait (`<= 600s`, `<= 120s` chunks, heartbeat refresh, early wake, skip guards).
 *  283.5 `'missing'` cookie-health predicate fix in `resolvePhase1ACookieAwareCap`.
 *  283.6 `TRENDS_CACHE_KINDS` & `system_settings` freshness-toggle wiring across dispatch, consolidate, and digest.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { TRENDS_CACHE_KINDS } from '../src/lib/trends-cache-kinds.mjs';
import { saveDailyPulseManifestSnapshot, loadDailyPulseManifestSnapshot } from '../scripts/lib/keyword-fleet-manifest.mjs';
import { evaluatePhase1AResumeCore, DAILY_PULSE_PHASE1A_RESUME_CACHE_KIND } from '../scripts/lib/keyword-fleet-phase1a-resume.mjs';
import { runKeywordFleetDispatch } from '../scripts/lib/keyword-fleet-dispatch.mjs';
import { resolvePhase1ACookieAwareCap } from '../scripts/lib/keyword-fleet-dispatch-folder-queries.mjs';
import { runKeywordFleetConsolidate } from '../scripts/lib/keyword-fleet-consolidate.mjs';
import { collectPhase1BTelemetry } from '../scripts/lib/overnight-digest-phase1b-sql.mjs';
import { splitWorkflowJobs, splitJobSteps, normalizeStepLines, scanYamlSectionEntries } from '../scripts/lib/workflow-hygiene-rules.mjs';
import { createMockSql, loadWorkflowText } from './helpers/mock-harness.mjs';

const TODAY_UTC = new Date().toISOString().slice(0, 10);

function unwrapParam(val) {
  const raw = (val && typeof val === 'object' && 'value' in val) ? val.value : val;
  return typeof raw === 'string' ? JSON.parse(raw) : structuredClone(raw);
}

function makeManifestStoreSql() {
  const store = new Map();
  const sql = createMockSql((q, vals) => {
    if (/INSERT\s+INTO\s+trends_cache/i.test(q) && vals[0] === TRENDS_CACHE_KINDS.DAILY_PULSE_MANIFEST) {
      store.set(String(vals[1]), unwrapParam(vals[2]));
      return [];
    }
    if (/SELECT\s+payload[\s\S]*FROM\s+trends_cache/i.test(q) && vals[0] === TRENDS_CACHE_KINDS.DAILY_PULSE_MANIFEST) {
      const hit = store.get(String(vals[1]));
      return hit ? [{ payload: structuredClone(hit) }] : [];
    }
    return [];
  });
  return { sql, store };
}

function extractOnSection(wfText, subKey) {
  const lines = String(wfText || '').split('\n');
  let inOn = false;
  let inSub = false;
  const out = [];
  for (const line of lines) {
    if (!inOn) { if (/^on:\s*(?:#.*)?$/.test(line)) inOn = true; continue; }
    if (/^\S/.test(line)) break;
    if (!inSub) { if (new RegExp(`^  ${subKey}:\\s*(?:#.*)?$`).test(line)) inSub = true; continue; }
    if (/^  [a-zA-Z0-9_-]+:/.test(line)) break;
    out.push(line);
  }
  return out.join('\n');
}

describe('283.1 run_started_at Manifest Round-Trip & TRENDS_CACHE_KINDS', () => {
  it('stores and loads run_started_at via explicit arg, env fallback, created_at fallback, and zero-task overnight manifest', async () => {
    const { sql, store } = makeManifestStoreSql();
    const explicitIso = '2026-12-31T01:17:05.000Z';
    const envIso = '2026-12-31T02:05:10.000Z';

    await saveDailyPulseManifestSnapshot(sql, {
      key: 'dp:explicit', workspaceId: 1, serpKeywordIds: [10], runStartedAt: explicitIso, env: { RUN_STARTED_AT: envIso }
    });
    assert.equal(store.get('dp:explicit').run_started_at, explicitIso);
    assert.equal((await loadDailyPulseManifestSnapshot(sql, 'dp:explicit')).runStartedAt, explicitIso);

    await saveDailyPulseManifestSnapshot(sql, {
      key: 'dp:env', workspaceId: 1, serpKeywordIds: [11], env: { RUN_STARTED_AT: envIso }
    });
    assert.equal(store.get('dp:env').run_started_at, envIso);
    assert.equal((await loadDailyPulseManifestSnapshot(sql, 'dp:env')).runStartedAt, envIso);

    await saveDailyPulseManifestSnapshot(sql, {
      key: 'dp:fallback', workspaceId: 1, serpKeywordIds: [12], env: { RUN_STARTED_AT: 'not-a-timestamp' }
    });
    const fbRow = store.get('dp:fallback');
    assert.equal(fbRow.run_started_at, fbRow.created_at);
    assert.equal((await loadDailyPulseManifestSnapshot(sql, 'dp:fallback')).runStartedAt, fbRow.created_at);

    // Legacy payload without run_started_at falls back to created_at on read
    store.set('dp:legacy', { mode: 'keyword_sweep', created_at: '2026-12-30T01:17:00.000Z' });
    assert.equal((await loadDailyPulseManifestSnapshot(sql, 'dp:legacy')).runStartedAt, '2026-12-30T01:17:00.000Z');
    assert.equal(DAILY_PULSE_PHASE1A_RESUME_CACHE_KIND, TRENDS_CACHE_KINDS.DAILY_PULSE_PHASE1A_RESUME_COUNT);

    // Zero-task overnight manifest also stamps run_started_at
    const zeroOut = await runKeywordFleetDispatch({
      sql, env: { WORKSPACE_ID: 'all', TRIGGER_SOURCE: 'overnight', ENABLE_SERP_HARVEST: 'false', RUN_STARTED_AT: explicitIso }
    });
    assert.equal(store.get(zeroOut.manifestKey)?.run_started_at, explicitIso);
  });
});

describe('283.2 Workflow run_started_at Contract #5 Propagation', () => {
  it('declares run_started_at strictly under workflow_call.inputs, wires all 4 job envs, and passes it into all 5 Stage-1 calls only', async () => {
    const kwi = await loadWorkflowText('keyword-intelligence-velocity.yml');
    const dispatchInputs = extractOnSection(kwi, 'workflow_dispatch');
    const callInputs = extractOnSection(kwi, 'workflow_call');
    assert.equal(/\brun_started_at\s*:/m.test(dispatchInputs), false, 'run_started_at must NOT be in workflow_dispatch.inputs');
    assert.match(callInputs, /^      run_started_at:\s*$/m, 'run_started_at must be declared under workflow_call.inputs');

    const kwiJobs = splitWorkflowJobs(kwi);
    for (const jobId of ['dispatch', 'phase1a-serp', 'phase1b-velocity', 'consolidate']) {
      const steps = splitJobSteps(kwiJobs.get(jobId)).steps;
      const runStep = steps.find((st) => st.join('\n').includes('scripts/keyword-'));
      assert.ok(runStep, `Missing execution step in ${jobId}`);
      const secIndent = (runStep[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2;
      const envEntries = new Map(scanYamlSectionEntries(normalizeStepLines(runStep), secIndent, 'env'));
      assert.equal(envEntries.get('RUN_STARTED_AT'), "${{ inputs.run_started_at || '' }}", `${jobId} must wire RUN_STARTED_AT`);
    }

    const ov = await loadWorkflowText('overnight-orchestrator.yml');
    const ovJobs = splitWorkflowJobs(ov);
    for (const jobId of ['daily-pulse', 'phase1a-pass2', 'phase1a-pass3', 'phase1b-pass2', 'phase1b-pass3']) {
      const jobText = (ovJobs.get(jobId) || []).join('\n');
      assert.match(jobText, /run_started_at:\s*\$\{\{\s*needs\.preflight-guard\.outputs\.run_started_at\s*\}\}/, `${jobId} must pass run_started_at`);
    }
    for (const jobId of ['creator-sync', 'taxonomy-harvester', 'taxonomy-harvester-pass2', 'creator-profile-metrics', 'domain-intelligence']) {
      const jobText = (ovJobs.get(jobId) || []).join('\n');
      assert.equal(/\brun_started_at\s*:/.test(jobText), false, `${jobId} must NOT receive run_started_at`);
    }
  });
});

describe('283.3 evaluatePhase1AResumeCore (H10B): auth deferrals & no_recoverable_auth_cookies', () => {
  it('never short-circuits phase1aAuthDeferredCount > 0 when phase1aSoftWallClockHit is false and stops when 0 recoverable cookies exist', async () => {
    const mkResumeSql = ({ due = 15, recoverable = 1, manifestPayload = null } = {}) => createMockSql((q, vals) => {
      if (/AS\s+phase1a_due_count/i.test(q)) return [{ phase1a_due_count: due }];
      if (/AS\s+recoverable_cookie_count/i.test(q)) return recoverable === null ? [] : [{ recoverable_cookie_count: recoverable }];
      if (/SELECT\s+payload\s+FROM\s+trends_cache/i.test(q) && vals[0] === TRENDS_CACHE_KINDS.DAILY_PULSE_MANIFEST) {
        return manifestPayload ? [{ payload: manifestPayload }] : [];
      }
      return [];
    });

    // Explicit phase1aAuthDeferredCount=4 + phase1aSoftWallClockHit=false -> MUST resume
    const rExplicit = await evaluatePhase1AResumeCore(mkResumeSql({ due: 15, recoverable: 2 }), {
      env: { STAGE1A_RESULT: 'success', TRIGGER_SOURCE: 'overnight' },
      phase1aSoftWallClockHit: false, phase1aAuthDeferredCount: 4, inDagResume: true, todayUtcIso: TODAY_UTC, workspaceId: 1
    });
    assert.deepEqual([rExplicit.needs_phase1a_resume, rExplicit.remaining_phase1a_due, rExplicit.reason], [true, 15, 'in_dag_phase1a_resume_requested']);

    // Explicit phase1aSoftWallClockHit=false + omitted phase1aAuthDeferredCount + manifest has phase1a_auth_deferred_count=3 -> MUST NOT short-circuit
    const rManifest = await evaluatePhase1AResumeCore(mkResumeSql({ due: 10, recoverable: 1, manifestPayload: { phase1a_soft_wall_clock_hit: false, phase1a_auth_deferred_count: 3 } }), {
      env: { STAGE1A_RESULT: 'success', TRIGGER_SOURCE: 'overnight' }, manifestKey: 'dp:m1',
      phase1aSoftWallClockHit: false, inDagResume: true, todayUtcIso: TODAY_UTC, workspaceId: 1
    });
    assert.deepEqual([rManifest.needs_phase1a_resume, rManifest.reason], [true, 'in_dag_phase1a_resume_requested']);

    // Explicit both false/0 -> clean no wall-clock hit
    const rClean = await evaluatePhase1AResumeCore(mkResumeSql({ due: 10, recoverable: 1 }), {
      env: { STAGE1A_RESULT: 'success', TRIGGER_SOURCE: 'overnight' },
      phase1aSoftWallClockHit: false, phase1aAuthDeferredCount: 0, inDagResume: true, todayUtcIso: TODAY_UTC, workspaceId: 1
    });
    assert.deepEqual([rClean.needs_phase1a_resume, rClean.reason], [false, 'phase1a_clean_no_wall_clock_hit']);

    // 0 enabled valid/untested cookies across due workspaces -> no_recoverable_auth_cookies (even with auth deferrals > 0)
    const zeroCookieSql = mkResumeSql({ due: 12, recoverable: 0 });
    const rNoCookies = await evaluatePhase1AResumeCore(zeroCookieSql, {
      env: { STAGE1A_RESULT: 'success', TRIGGER_SOURCE: 'overnight' },
      phase1aSoftWallClockHit: false, phase1aAuthDeferredCount: 12, inDagResume: true, todayUtcIso: TODAY_UTC, workspaceId: 1
    });
    assert.deepEqual([rNoCookies.needs_phase1a_resume, rNoCookies.remaining_phase1a_due, rNoCookies.reason], [false, 12, 'no_recoverable_auth_cookies']);
    const recQ = zeroCookieSql.calls.find((c) => /AS\s+recoverable_cookie_count/i.test(c.sql))?.sql || '';
    assert.match(recQ, /IN \('valid', 'untested'\)/i);
    assert.match(recQ, /wcp\.workspace_id IN/i);
  });
});

describe('283.4 Single-Runner Bounded Cooldown Wait in keyword-fleet-dispatch.mjs', () => {
  function makeWaitSql({ states = [], overnightHb = null, kwCount = 2 } = {}) {
    let idx = 0;
    let hbWrites = 0;
    const kws = Array.from({ length: kwCount }, (_, i) => ({
      id: i + 1, keyword: `kw ${i}`, effective_serp_top_n: 25, target_pin_count: 25, last_crawled_at: null, is_uncrawled: true
    }));
    const sql = createMockSql((q, vals) => {
      if (/FROM\s+workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25 }];
      if (/FROM\s+system_settings/i.test(q)) return [{ overnight_stages: { enforce_daily_freshness_cap: false } }];
      if (/FROM\s+keyword_folders\s+kf/i.test(q)) return [{ id: 9, name: 'F9', workspace_id: 1, serp_top_n: 25, serp_crawl_enabled: true, velocity_tracking_enabled: true, newborn_crawl_enabled: true }];
      if (/AS\s+has_active_velocity/i.test(q)) return [{ linked_count: 1, has_active_serp: true, has_active_velocity: true, has_active_campaign_folder: true, has_workspace_keyword: true, has_active_workspace_keyword: true }];
      if (/AS\s+recoverable_count/i.test(q)) {
        const s = states[Math.min(idx, states.length - 1)];
        idx += 1;
        return s ? [s] : [];
      }
      if (/FROM\s+workspace_cookie_pool/i.test(q)) return [];
      if (vals.includes(TRENDS_CACHE_KINDS.OVERNIGHT_STATE) && vals.includes('active_stage')) {
        if (/^INSERT/i.test(q.trim())) { hbWrites += 1; return []; }
        return overnightHb ? [{ payload: overnightHb }] : [];
      }
      if (/AS\s+remaining/i.test(q)) return [{ remaining: 0 }];
      if (/FROM\s+tracked_keywords\s+tk/i.test(q) || /FROM\s+keyword_folder_items/i.test(q)) return kws;
      if (/FROM\s+tracked_keywords/i.test(q)) return [kws[0]];
      return [];
    });
    return { sql, getHbWrites: () => hbWrites };
  }

  it('waits in <=120s chunks with heartbeat refreshes, wakes early on healthy cookie, caps at 600s, and skips >600s / manual', async () => {
    const t0 = Date.parse('2026-12-31T02:00:00.000Z');

    // 1. 250s cooldown on overnight -> chunks [120s, 120s, 10s], heartbeat refreshed every tick (1 initial + 3 ticks = 4)
    let now1 = t0;
    const sleeps1 = [];
    const cd250 = new Date(t0 + 250_000).toISOString();
    const w1 = makeWaitSql({
      states: [
        { recoverable_count: 1, healthy_count: 0, min_cooldown_until: cd250 },
        { recoverable_count: 1, healthy_count: 0, min_cooldown_until: cd250 },
        { recoverable_count: 1, healthy_count: 0, min_cooldown_until: cd250 },
        { recoverable_count: 1, healthy_count: 1, min_cooldown_until: null }
      ]
    });
    const out1 = await runKeywordFleetDispatch({
      sql: w1.sql, env: { WORKSPACE_ID: '1', TRIGGER_SOURCE: 'overnight', ENABLE_SERP_HARVEST: 'true' },
      nowFn: () => now1, sleepImpl: async (ms) => { sleeps1.push(ms); now1 += ms; }
    });
    assert.deepEqual(sleeps1, [120_000, 120_000, 10_000]);
    assert.deepEqual([out1.authCooldownWait.waited, out1.authCooldownWait.waitedMs, out1.authCooldownWait.reason], [true, 250_000, 'cookie_healthy']);
    assert.equal(w1.getHbWrites(), 4, 'Expected 1 initial + 3 per-tick heartbeat writes');

    // 2. Early wake after tick 1 when cookie becomes healthy
    let now2 = t0;
    const sleeps2 = [];
    const w2 = makeWaitSql({
      states: [
        { recoverable_count: 1, healthy_count: 0, min_cooldown_until: new Date(t0 + 480_000).toISOString() },
        { recoverable_count: 1, healthy_count: 1, min_cooldown_until: null }
      ]
    });
    const out2 = await runKeywordFleetDispatch({
      sql: w2.sql, env: { WORKSPACE_ID: '1', TRIGGER_SOURCE: 'self_resume', ENABLE_SERP_HARVEST: 'true' },
      nowFn: () => now2, sleepImpl: async (ms) => { sleeps2.push(ms); now2 += ms; }
    });
    assert.deepEqual([sleeps2, out2.authCooldownWait.reason, w2.getHbWrites()], [[120_000], 'cookie_healthy', 0]);

    // 3. Cooldown extends mid-wait -> strictly capped at <= 600s across 5 x 120s chunks
    let now3 = t0;
    const sleeps3 = [];
    const w3 = makeWaitSql({
      states: [
        { recoverable_count: 1, healthy_count: 0, min_cooldown_until: new Date(t0 + 300_000).toISOString() },
        { recoverable_count: 1, healthy_count: 0, min_cooldown_until: new Date(t0 + 900_000).toISOString() }
      ]
    });
    const out3 = await runKeywordFleetDispatch({
      sql: w3.sql, env: { WORKSPACE_ID: '1', TRIGGER_SOURCE: 'overnight', ENABLE_SERP_HARVEST: 'true' },
      nowFn: () => now3, sleepImpl: async (ms) => { sleeps3.push(ms); now3 += ms; }
    });
    assert.deepEqual(sleeps3, [120_000, 120_000, 120_000, 120_000, 120_000]);
    assert.deepEqual([out3.authCooldownWait.waitedMs, out3.authCooldownWait.reason], [600_000, 'wait_budget_exhausted']);

    // 4. self_resume refreshes active overnight heartbeat on each tick when overnight IS active
    let now4 = t0;
    const sleeps4 = [];
    const w4 = makeWaitSql({
      overnightHb: { active: true, stage: 'daily_pulse', workflow: 'keyword-intelligence-velocity.yml', expires_at: new Date(t0 + 300_000).toISOString() },
      states: [
        { recoverable_count: 1, healthy_count: 0, min_cooldown_until: new Date(t0 + 90_000).toISOString() },
        { recoverable_count: 1, healthy_count: 1, min_cooldown_until: null }
      ]
    });
    await runKeywordFleetDispatch({
      sql: w4.sql, env: { WORKSPACE_ID: '1', TRIGGER_SOURCE: 'self_resume', ENABLE_SERP_HARVEST: 'true' },
      nowFn: () => now4, sleepImpl: async (ms) => { sleeps4.push(ms); now4 += ms; }
    });
    assert.deepEqual([sleeps4, w4.getHbWrites()], [[90_000], 1]);

    // 5. Skip wait when cooldown > 600s or manual trigger
    const sleepsSkip = [];
    const wOver = makeWaitSql({ states: [{ recoverable_count: 1, healthy_count: 0, min_cooldown_until: new Date(t0 + 601_000).toISOString() }] });
    const outOver = await runKeywordFleetDispatch({
      sql: wOver.sql, env: { WORKSPACE_ID: '1', TRIGGER_SOURCE: 'overnight', ENABLE_SERP_HARVEST: 'true' },
      nowFn: () => t0, sleepImpl: async (ms) => { sleepsSkip.push(ms); }
    });
    const wManual = makeWaitSql({ states: [{ recoverable_count: 1, healthy_count: 0, min_cooldown_until: new Date(t0 + 60_000).toISOString() }] });
    const outManual = await runKeywordFleetDispatch({
      sql: wManual.sql, env: { WORKSPACE_ID: '1', TRIGGER_SOURCE: 'manual', ENABLE_SERP_HARVEST: 'true' },
      nowFn: () => t0, sleepImpl: async (ms) => { sleepsSkip.push(ms); }
    });
    assert.deepEqual([sleepsSkip.length, outOver.authCooldownWait.reason, outManual.authCooldownWait.reason], [0, 'cooldown_out_of_window', 'skipped']);
  });
});

describe('283.5 missing Cookie-Health Predicate Fix & 283.6 Freshness Toggle + TRENDS_CACHE_KINDS Wiring', () => {
  it('excludes missing cookies in resolvePhase1ACookieAwareCap and reads system_settings in dispatch, consolidate, and digest', async () => {
    const capSql = createMockSql(() => [{
      workspace_id: 1, queue_depth: 5, auth_max_concurrent_shards_per_cookie: null,
      enabled_count: 2, healthy_count: 1, min_target_rps: 1.15
    }]);
    await resolvePhase1ACookieAwareCap(capSql, { plannedShards: 4, workspaceId: null, serpKeywordIds: [1, 2, 3] });
    const q = capSql.calls[0]?.sql || '';
    assert.equal((q.match(/IN \('valid', 'untested'\)/gi) || []).length, 2, 'Both healthy_count & min_target_rps must restrict to valid/untested');
    assert.doesNotMatch(q, /NOT IN \('expired', 'decrypt_failed'\)/i);

    // dispatch reads system_settings
    const dispSql = createMockSql((s) => {
      if (/FROM\s+system_settings/i.test(s)) return [{ overnight_stages: { enforce_daily_freshness_cap: true } }];
      if (/FROM\s+tracked_keywords/i.test(s)) return [{ id: 1, keyword: 'k1', effective_serp_top_n: 25, target_pin_count: 25, last_crawled_at: null, is_uncrawled: true }];
      if (/AS\s+remaining/i.test(s)) return [{ remaining: 0 }];
      return [];
    });
    await runKeywordFleetDispatch({ sql: dispSql, env: { WORKSPACE_ID: '1', TRIGGER_SOURCE: 'manual', ENABLE_SERP_HARVEST: 'false' } });
    assert.equal(dispSql.calls.some((c) => /FROM\s+system_settings/i.test(c.sql)), true);

    // consolidate reads system_settings and forwards phase1aAuthDeferredCount from manifest
    const consSql = createMockSql((s, vals) => {
      if (/FROM\s+system_settings/i.test(s)) return [{ overnight_stages: { enforce_daily_freshness_cap: true } }];
      if (/AS\s+target_pin_count[\s\S]*FROM\s+tracked_keywords\s+tk/i.test(s)) return [{ id: 1, keyword: 'k1', category: 'Home', target_pin_count: 25, total_inspected_pins: 1 }];
      if (/SELECT\s+payload[\s\S]*FROM\s+trends_cache/i.test(s) && vals[0] === TRENDS_CACHE_KINDS.DAILY_PULSE_MANIFEST) {
        return [{ payload: { mode: 'keyword_sweep', velocity_keyword_ids: [1], phase1a_soft_wall_clock_hit: false, phase1a_auth_deferred_count: 5, run_started_at: '2026-12-31T01:17:05.000Z' } }];
      }
      if (/AS\s+phase1a_due_count/i.test(s)) return [{ phase1a_due_count: 5 }];
      if (/AS\s+recoverable_cookie_count/i.test(s)) return [{ recoverable_cookie_count: 0 }];
      if (/AS\s+remaining/i.test(s)) return [{ remaining: 0 }];
      return [];
    });
    const consOut = await runKeywordFleetConsolidate({
      sql: consSql, env: { MODE: 'keyword_sweep', WORKSPACE_ID: '1', TARGET_KEYWORD: 'all', MANIFEST_KEY: 'dp:c', STAGE1A_RESULT: 'success', STAGE1B_RESULT: 'success', TRIGGER_SOURCE: 'overnight' }
    });
    assert.equal(consSql.calls.some((c) => /FROM\s+system_settings/i.test(c.sql)), true);
    assert.deepEqual([consOut.needs_phase1a_resume, consOut.phase1a_resume.reason], [false, 'no_recoverable_auth_cookies']);

    // overnight-digest-phase1b-sql reads system_settings on live countDueVelocityPins path and uses TRENDS_CACHE_KINDS
    const digSql = createMockSql((s) => {
      if (/FROM\s+system_settings/i.test(s)) return [{ overnight_stages: { enforce_daily_freshness_cap: true } }];
      if (/AS\s+remaining/i.test(s)) return [{ remaining: 7 }];
      return [];
    });
    const digTel = await collectPhase1BTelemetry(digSql, {
      utcDate: TODAY_UTC, workspaceId: 1, warnings: [],
      env: { STAGE0_RESULT: 'success', STAGE1_RESULT: 'failure', STAGE1_REMAINING_DUE: '' }
    });
    assert.equal(digSql.calls.some((c) => /FROM\s+system_settings/i.test(c.sql)), true);
    const tcSql = digSql.calls.find((c) => /FROM\s+public\.trends_cache/i.test(c.sql))?.sql || '';
    assert.match(tcSql, new RegExp(`'${TRENDS_CACHE_KINDS.DAILY_PULSE_MANIFEST}'`));
    assert.match(tcSql, new RegExp(`'${TRENDS_CACHE_KINDS.DAILY_PULSE_RESUME_COUNT}'`));
    assert.equal(digTel.remaining_due, 7);
  });
});

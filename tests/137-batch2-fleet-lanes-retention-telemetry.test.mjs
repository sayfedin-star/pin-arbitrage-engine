/**
 * tests/137-batch2-fleet-lanes-retention-telemetry.test.mjs
 *
 * PAE V6 Batch 2 Offline Behavioral Suite — Part 2 (`<= 460 NL`, 0 `node:fs`, 0 public IPv4 dials):
 *  1. Free-tier 20-runner lane budgets (`resolveFleetLaneBudget` across all 7 workflows & 5 lanes) & `PG_POOL_MAX=2`
 *  2. Widened stagger persistence across `cadence-store.mjs` consolidation (`staggerKey: folderId`)
 *  3. Sequential `rehunt_chain` (`newborn_max_daily_campaigns`, active guard, `concurrency_scope`) & `related_drain`
 *  4. `daily_pulse_resume_count` max-2 cap & same-day UTC hydration skip
 *  5. `65,535`-byte GitHub workflow inputs payload guard & persistent 120s `trends_cache` `fanout_coalesce`
 *  6. `POST /api/workspaces/retention/prune` (`dry_run` + workspace-only Class B/exclusive Class C) &
 *     `GET /api/health` / `GET /api/workspaces/storage` disk telemetry (`70%` warning / `85%` critical / `unknown`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { resolveFleetLaneBudget } from '../src/lib/fleet-lane-budget.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import { computeNextNewbornRehuntAt } from '../src/modules/newborn/settings-schedule.mjs';
import {
  initializeFolderKeywordNewbornScheduleTx,
  syncFolderNewbornScheduleOnUpdate,
  advanceNewbornCadenceAfterRun
} from '../src/modules/newborn/cadence-store.mjs';
import { triggerDueNewbornRehunts } from '../src/modules/newborn/rehunt-scheduler.mjs';
import { launchManualRelatedSeedDeep } from '../src/modules/related-pins/seed-deep-dispatch.mjs';
import { evaluateAndDispatchDailyPulseResume } from '../scripts/lib/keyword-fleet-manifest.mjs';
import { evaluateHydrationGuard } from '../scripts/lib/keyword-velocity-guard.mjs';
import { dispatchGitHubWorkflow } from '../src/http/github-workflow.mjs';
import { executePostCrawlFanout, _resetFanoutBurstWindowForTest } from '../src/modules/fanout/post-crawl-fanout.mjs';
import { collectDiskTelemetry } from '../src/db/disk-telemetry.mjs';
import { TWO_WORKSPACES_FIXTURE, createMockSql, makeTestApp, makeWsHeaders, withMockedGlobalFetch } from './helpers/mock-harness.mjs';

describe('137.1 Free-Tier 20-Runner Lane Budgets & PG_POOL_MAX=2 Fleet Parity', () => {
  it('enforces 2-regime resolveFleetLaneBudget caps across all 7 workflows and verifies PG_POOL_MAX tiers on all live workflows', () => {
    const dpSched = resolveFleetLaneBudget({ workflow: 'daily_pulse', env: { GITHUB_EVENT_NAME: 'schedule' } });
    assert.deepEqual([dpSched.regime, dpSched.lane, dpSched.repoCap, dpSched.baseCap, dpSched.maxShards], ['overnight', 'overnight', 20, 16, 16]);
    assert.equal(resolveFleetLaneBudget({ workflow: 'creator_sync', triggerSource: 'overnight' }).maxShards, 16);
    for (const wf of ['taxonomy', 'creator_metrics', 'domain_intel']) {
      const b = resolveFleetLaneBudget({ workflow: wf, triggerSource: 'cron' });
      assert.deepEqual([b.regime, b.lane, b.maxShards, b.maxConcurrentRunsPerWorkspace, b.repoCap], ['overnight', 'overnight', 16, 1, 20]);
    }

    // Overnight tail lanes (scheduled_rehunt & overnight_tail): 16/20 overnight regime + 1 concurrent run/workspace
    const rehunt = resolveFleetLaneBudget({ workflow: 'newborn', runType: 'scheduled_rehunt' });
    assert.deepEqual([rehunt.regime, rehunt.lane, rehunt.maxShards, rehunt.maxConcurrentRunsPerWorkspace], ['overnight', 'overnight_tail', 16, 1]);
    const tailBudget = resolveFleetLaneBudget({ workflow: 'related_pins', triggerSource: 'overnight_tail' });
    assert.deepEqual([tailBudget.regime, tailBudget.lane, tailBudget.maxShards, tailBudget.maxConcurrentRunsPerWorkspace], ['overnight', 'overnight_tail', 16, 1]);

    // Fanout lane: 6 shards each (3 simultaneous prongs = 18 <= 20 free-tier cap!)
    const fanSum = ['creator_metrics', 'domain_intel', 'taxonomy']
      .map((wf) => resolveFleetLaneBudget({ workflow: wf, triggerSource: 'fanout' }).maxShards)
      .reduce((a, b) => a + b, 0);
    assert.equal(fanSum, 18);
    assert.ok(fanSum <= dpSched.repoCap);

    // Daytime interactive lane: unified INTERACTIVE_BASE_CAP=20 across all workflows
    assert.equal(resolveFleetLaneBudget({ workflow: 'daily_pulse', keywordCount: 199 }).maxShards, 20);
    assert.equal(resolveFleetLaneBudget({ workflow: 'daily_pulse', keywordCount: 200 }).maxShards, 20);
    assert.equal(resolveFleetLaneBudget({ workflow: 'newborn', keywordCount: 250 }).maxShards, 20);
    assert.equal(resolveFleetLaneBudget({ workflow: 'creator_sync', keywordCount: 500 }).maxShards, 20);
    assert.equal(resolveFleetLaneBudget({ workflow: 'related_pins', triggerSource: 'manual' }).maxShards, 20);

    // Live workflow audit confirms 10 workflows, 27 DB jobs, and 0 violations
    const audit = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.equal(audit.ok, true, `Workflow hygiene failed: ${audit.errors.join(' | ')}`);
    assert.deepEqual([audit.workflowCount, audit.dbJobCount], [10, 27]);
  });
});

describe('137.2 Widened Stagger Persistence, Sequential rehunt_chain & related_drain', () => {
  it('spreads 50 folders across full cadence window and preserves staggerKey=folderId across all 3 cadence-store transitions', async () => {
    const baseIso = '2026-12-01T14:30:00.000Z';
    const baseMs = Date.parse(baseIso);
    const offsets10d = new Set();
    for (let fid = 1; fid <= 50; fid++) {
      const next = computeNextNewbornRehuntAt({ cadenceDays: 10, emptyCycles: 0, fromDate: new Date(baseMs), staggerKey: fid });
      const days = Math.round((Date.parse(next) - Date.UTC(2026, 11, 1)) / 86_400_000);
      assert.ok(days >= 10 && days <= 19, `10d stagger must stay in [10, 19], got ${days} for fid=${fid}`);
      offsets10d.add(days);
    }
    assert.ok(offsets10d.size >= 8, `50 folders must spread across widened 10d window (got ${offsets10d.size} distinct days)`);

    // Verify cadence-store passes staggerKey: folderId on init, update, and post-run consolidation
    const expectedF17 = computeNextNewbornRehuntAt({ cadenceDays: 10, emptyCycles: 0, fromDate: new Date(baseMs), staggerKey: 17 });
    const cadSql = createMockSql((q) => {
      if (/SELECT kf\.newborn_cadence_days/i.test(q)) return [{ newborn_cadence_days: 10, default_newborn_cadence_days: 10 }];
      if (/SELECT id, folder_id, keyword_id, newborn_last_hunted_at/i.test(q)) {
        return [{ id: 1, folder_id: 17, keyword_id: 501, newborn_last_hunted_at: baseIso, newborn_empty_cycles: 0 }];
      }
      if (/SELECT kfi\.id, kfi\.folder_id, kfi\.keyword_id, kfi\.newborn_empty_cycles/i.test(q)) {
        return [{ id: 1, folder_id: 17, keyword_id: 501, newborn_empty_cycles: 0, newborn_cadence_days: 10, newborn_crawl_enabled: true, default_newborn_cadence_days: 10, keyword: 'linen lamp' }];
      }
      if (/MIN\(kfi\.newborn_next_hunt_at\)/i.test(q)) {
        return [{ folder_id: 17, newborn_crawl_enabled: true, newborn_cadence_days: 10, default_newborn_cadence_days: 10, min_next_hunt_at: expectedF17, active_items_count: 1 }];
      }
      return [];
    });

    const initOut = await initializeFolderKeywordNewbornScheduleTx(cadSql, { workspaceId: 2, folderId: 17, keywordIds: [501], nowMs: baseMs });
    assert.equal(initOut.next_hunt_at, expectedF17);

    const updOut = await syncFolderNewbornScheduleOnUpdate(cadSql, { workspaceId: 2, folderId: 17, newbornCrawlEnabled: true, newbornCadenceDays: 10, nowMs: baseMs });
    assert.equal(updOut.next_hunt_at, expectedF17);

    const advOut = await advanceNewbornCadenceAfterRun(cadSql, { workspaceId: 2, folderId: 17, seedQueries: ['linen lamp'], netNewPinsCount: 3, nowMs: baseMs });
    assert.deepEqual([advOut.updated_items, advOut.updated_folders], [1, 1]);
    const itemUpdCall = cadSql.calls.find((c) => /UPDATE keyword_folder_items kfi[\s\S]*newborn_empty_cycles/i.test(c.sql));
    const rawItems = itemUpdCall.values[0]?.value ?? itemUpdCall.values[0];
    const parsedItems = typeof rawItems === 'string' ? JSON.parse(rawItems) : rawItems;
    assert.equal(parsedItems[0].next_hunt_at, expectedF17, 'Post-run consolidation must preserve deterministic folderId stagger');
  });

  it('enforces sequential rehunt_chain guards (active, daily quota, chain deferral, concurrency_scope) & related_drain active-lease guard', async () => {
    const dispatchedGh = [];
    const rehuntSql = createMockSql((q) => {
      if (/SELECT DISTINCT workspace_id::int AS workspace_id[\s\S]*FROM newborn_runs/i.test(q)) return [{ workspace_id: 2 }]; // WS2 already active
      if (/COUNT\(\*\)::int AS runs_today[\s\S]*FROM newborn_runs/i.test(q)) return [{ workspace_id: 3, runs_today: 5 }]; // WS3 hit daily quota 5/5
      if (/AS due_keywords[\s\S]*FROM keyword_folders kf/i.test(q)) {
        return [
          { folder_id: 201, workspace_id: 2, folder_name: 'WS2 Active', newborn_crawl_enabled: true, newborn_cadence_days: 10, ws_default_cadence_days: 10, ws_max_daily_campaigns: 5, metadata: {}, due_keywords: ['alpha'] },
          { folder_id: 301, workspace_id: 3, folder_name: 'WS3 Quota', newborn_crawl_enabled: true, newborn_cadence_days: 10, ws_default_cadence_days: 10, ws_max_daily_campaigns: 5, metadata: {}, due_keywords: ['beta'] },
          { folder_id: 401, workspace_id: 4, folder_name: 'WS4 First', newborn_crawl_enabled: true, newborn_cadence_days: 10, ws_default_cadence_days: 10, ws_max_daily_campaigns: 5, metadata: {}, due_keywords: ['gamma', 'delta'] },
          { folder_id: 402, workspace_id: 4, folder_name: 'WS4 Second', newborn_crawl_enabled: true, newborn_cadence_days: 10, ws_default_cadence_days: 10, ws_max_daily_campaigns: 5, metadata: {}, due_keywords: ['epsilon'] }
        ];
      }
      if (/FROM keyword_folders\b/i.test(q)) {
        return [{ id: 401, workspace_id: 4, name: 'WS4 First', newborn_crawl_enabled: true, metadata: {} }];
      }
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 4, guest_only_discovery: true, extraction_targets: {} }];
      if (/FROM newborn_settings/i.test(q)) return [{ workspace_id: 4, settings_json: {} }];
      if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 901, workspace_id: 4, folder_id: 401, run_type: 'scheduled_rehunt', status: 'queued', shards_total: 8 }];
      return [];
    });

    const out = await withMockedGlobalFetch(async (url, init) => {
      dispatchedGh.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
      return new Response(null, { status: 204 });
    }, () => triggerDueNewbornRehunts(rehuntSql, {
      env: { GITHUB_TOKEN: 'ghp_test_tok', GITHUB_REPOSITORY: 'owner/repo' },
      source: 'daily_pulse_stage2',
      nowMs: Date.parse('2026-12-20T06:00:00.000Z')
    }));

    assert.equal(out.dispatched.length, 1);
    assert.equal(out.dispatched[0].folder_id, 401);
    assert.equal(dispatchedGh.length, 1);
    assert.equal(dispatchedGh[0].body.inputs.concurrency_scope, 'scheduled_rehunt');
    assert.ok(Number(dispatchedGh[0].body.inputs.shards) <= 20);
    assert.deepEqual(
      out.skipped.map((s) => [s.folder_id, s.reason]),
      [[201, 'workspace_rehunt_active'], [301, 'workspace_daily_quota_reached'], [402, 'workspace_chain_deferred']]
    );

    // Canonical manual Related Pins dispatch: 90m cluster_seeds active-lease guard & trigger_source='manual'
    const manualDispatches = [];
    let leased = false;
    const manualSql = createMockSql((q, vals) => {
      if (/INSERT INTO cluster_seeds/i.test(q)) {
        if (leased) return [];
        leased = true;
        return (vals.find(Array.isArray) || []).map((pin_id) => ({ pin_id }));
      }
      return [];
    });
    const manualRes = await withMockedGlobalFetch(async (_url, init) => {
      manualDispatches.push(JSON.parse(String(init?.body || '{}')).inputs);
      return new Response(null, { status: 204 });
    }, () => launchManualRelatedSeedDeep(manualSql, {
      workspaceId: 4,
      pinIds: ['900000000001', '900000000002'],
      verifiedPinOwnership: true,
      env: { GITHUB_TOKEN: 'ghp_test_tok', GITHUB_REPOSITORY: 'owner/repo' }
    }));
    const claimSql = manualSql.calls.find((c) => /INSERT INTO cluster_seeds/i.test(c.sql))?.sql || '';
    assert.match(claimSql, /cluster_seeds\.crawl_lease_until IS NULL[\s\S]*cluster_seeds\.crawl_lease_until < NOW\(\)/i, 'Manual extract must guard active cluster_seeds leases');
    assert.deepEqual([manualRes.ok, manualRes.seed_count, manualDispatches[0].trigger_source, manualDispatches[0].mode], [true, 2, 'manual', 'seed_deep']);
    const conflictRes = await launchManualRelatedSeedDeep(manualSql, {
      workspaceId: 4,
      pinIds: ['900000000001'],
      verifiedPinOwnership: true,
      env: { GITHUB_TOKEN: 'ghp_test_tok', GITHUB_REPOSITORY: 'owner/repo' }
    });
    assert.deepEqual([conflictRes.ok, conflictRes.status, conflictRes.code], [false, 409, 'SEED_LEASE_ACTIVE']);
  });
});

describe('137.3 Daily Pulse Max-2 Resume, Same-Day UTC Skip, 65,535B Payload Guard & Persistent 120s Fanout Coalesce', () => {
  it('caps daily_pulse_resume_count at 2/UTC day and skips same-day UTC hydrated pins in evaluateHydrationGuard', async () => {
    let resumeCountInDb = 0;
    const resumeCalls = [];
    const resumeSql = createMockSql((q) => {
      if (/AS remaining/i.test(q)) return [{ remaining: 42 }];
      if (/SELECT payload[\s\S]*FROM trends_cache/i.test(q)) {
        return resumeCountInDb > 0 ? [{ payload: { resume_count: resumeCountInDb } }] : [];
      }
      if (/INSERT INTO trends_cache/i.test(q)) { resumeCountInDb += 1; return []; }
      return [];
    });
    const env = { APP_PUBLIC_URL: 'https://app.example.com', API_SECRET_KEY: 'sk_test_123' };
    const fetchStub = async (url, init) => { resumeCalls.push({ url: String(url), body: JSON.parse(String(init.body)) }); return new Response('{"ok":true}', { status: 202 }); };
    const fixedNow = Date.parse('2026-12-20T05:00:00.000Z');

    const r1 = await evaluateAndDispatchDailyPulseResume(resumeSql, { env, workspaceId: 2, folderId: 9, nowMs: fixedNow, fetchImpl: fetchStub, sleepImpl: async () => {} });
    const r2 = await evaluateAndDispatchDailyPulseResume(resumeSql, { env, workspaceId: 2, folderId: 9, nowMs: fixedNow + 60_000, fetchImpl: fetchStub, sleepImpl: async () => {} });
    const r3 = await evaluateAndDispatchDailyPulseResume(resumeSql, { env, workspaceId: 2, folderId: 9, nowMs: fixedNow + 120_000, fetchImpl: fetchStub, sleepImpl: async () => {} });
    assert.deepEqual([r1.resume_dispatched, r1.resume_count, r2.resume_dispatched, r2.resume_count, r3.resume_dispatched, r3.capped, r3.reason],
      [true, 1, true, 2, false, true, 'max_resumes_reached']);
    assert.equal(resumeCalls.length, 2);
    assert.deepEqual([resumeCalls[0].body.enable_serp_harvest, resumeCalls[0].body.force_refresh], [false, false]);

    // Same-day UTC skip in evaluateHydrationGuard
    const hydratedPin = {
      pin_id: '900000001234', is_hydrated: true, save_count: 120, repin_count: 15,
      created_at_pinterest: '2026-11-01T00:00:00.000Z', visual_annotations: ['Oak Desk'],
      last_scraped_at: '2026-12-20T01:00:00.000Z', metadata: {}
    };
    const sameDayRes = evaluateHydrationGuard(hydratedPin, Date.parse('2026-12-20T05:00:00.000Z'), { enforceDailyFreshnessCap: true });
    assert.deepEqual([sameDayRes.shouldFetch, sameDayRes.sameDaySkipped, sameDayRes.reason], [false, true, 'same_day_utc_hydrated_skip']);
    const forcedRes = evaluateHydrationGuard(hydratedPin, Date.parse('2026-12-20T05:00:00.000Z'), { force: true, enforceDailyFreshnessCap: true });
    assert.deepEqual([forcedRes.shouldFetch, forcedRes.lane], [true, 'pidgets']);
    const nextDayRes = evaluateHydrationGuard(hydratedPin, Date.parse('2026-12-21T00:05:00.000Z'), { enforceDailyFreshnessCap: true });
    assert.deepEqual([nextDayRes.shouldFetch, nextDayRes.lane, nextDayRes.sameDaySkipped], [true, 'pidgets', false]);
  });

  it('rejects >65,535-byte workflow inputs payload with 400 and persists 120s fanout coalesce across cold restarts in trends_cache', async () => {
    let outbound = 0;
    const ghEnv = { GITHUB_TOKEN: 'ghp_test_tok', GITHUB_REPOSITORY: 'owner/repo' };
    await withMockedGlobalFetch(async () => { outbound += 1; return new Response(null, { status: 204 }); }, async () => {
      const oversize = await dispatchGitHubWorkflow(ghEnv, {
        workflowFile: 'keyword-intelligence-velocity.yml',
        inputs: { target_keyword: 'k'.repeat(65_600), workspace_id: '1' }
      });
      assert.deepEqual([oversize.ok, oversize.status, oversize.code, outbound], [false, 400, 'BAD_REQUEST', 0]);

      const okSmall = await dispatchGitHubWorkflow(ghEnv, {
        workflowFile: 'keyword-intelligence-velocity.yml',
        inputs: { target_keyword: 'oak desk', workspace_id: '1' }
      });
      assert.deepEqual([okSmall.ok, outbound], [true, 1]);
    });

    // Persistent 120s trends_cache fanout_coalesce survives in-memory restart
    _resetFanoutBurstWindowForTest();
    const persistedMap = new Map();
    let clockMs = 1_950_000_000_000;
    const persistSql = createMockSql((q, vals) => {
      if (/INSERT INTO trends_cache/i.test(q) && vals.includes('fanout_coalesce')) {
        const key = String(vals[1] || '');
        const rawPayload = vals[2] && typeof vals[2] === 'object' && 'value' in vals[2] ? vals[2].value : vals[2];
        const parsed = typeof rawPayload === 'string' ? JSON.parse(rawPayload) : rawPayload;
        persistedMap.set(key, parsed);
        return [];
      }
      if (/FROM trends_cache/i.test(q) && vals.includes('fanout_coalesce')) {
        const keys = vals.find(Array.isArray) || [];
        return keys.filter((k) => persistedMap.has(k)).map((k) => ({ filter_key: k, payload: persistedMap.get(k) }));
      }
      return [];
    });

    let dispCount = 0;
    const first = await executePostCrawlFanout({
      sql: persistSql, env: ghEnv, workspaceId: 2, folderId: 11, source: 'keyword_fleet', nowFn: () => clockMs,
      dispatchWorkflowFn: async () => { dispCount += 1; return { ok: true, status: 204 }; },
      probes: { creators: async () => ({ due: 1 }), domains: async () => ({ due: 0 }), taxonomy: async () => ({ due: 0 }) }
    });
    assert.deepEqual([first.dispatched.creators.dispatched, dispCount], [true, 1]);
    assert.ok(persistedMap.has('2:creators:folder:11'), 'Must persist fanout_coalesce stamp into trends_cache');

    // Simulate VPS process restart by clearing in-memory burst window; 30s later must still coalesce from DB!
    _resetFanoutBurstWindowForTest();
    clockMs += 30_000;
    const afterRestart = await executePostCrawlFanout({
      sql: persistSql, env: ghEnv, workspaceId: 2, folderId: 11, source: 'keyword_fleet', nowFn: () => clockMs,
      dispatchWorkflowFn: async () => { dispCount += 1; return { ok: true, status: 204 }; },
      probes: { creators: async () => ({ due: 1 }), domains: async () => ({ due: 0 }), taxonomy: async () => ({ due: 0 }) }
    });
    assert.deepEqual([afterRestart.dispatched.creators.coalesced, afterRestart.dispatched.creators.retry_after_ms, dispCount], [true, 90_000, 1]);
    _resetFanoutBurstWindowForTest();
  });
});

describe('137.4 POST /api/workspaces/retention/prune & Disk Telemetry (/api/health + /api/workspaces/storage)', () => {
  it('classifies ok/warning/critical/unknown disk thresholds and serves /api/health (auth vs unauth), /api/workspaces/storage & /api/workspaces/retention/prune', async () => {
    const mkStatfs = (usedPct) => () => ({ bsize: 1000, blocks: 1000, bavail: 1000 - (usedPct * 10) });
    const pgSizeSql = createMockSql((q) => {
      if (/pg_database_size/i.test(q)) return [{ database_size_bytes: 52_428_800 }];
      if (/pg_total_relation_size/i.test(q)) return [{ table_name: 'pins_daily_metrics', total_bytes: 20_000_000, table_bytes: 15_000_000, index_bytes: 5_000_000, estimated_rows: 100000 }];
      return [];
    });

    const dOk = await collectDiskTelemetry({ sql: pgSizeSql, statfsSyncFn: mkStatfs(55) });
    const dWarn = await collectDiskTelemetry({ sql: pgSizeSql, statfsSyncFn: mkStatfs(70) });
    const dCrit = await collectDiskTelemetry({ sql: pgSizeSql, statfsSyncFn: mkStatfs(85) });
    const dUnk = await collectDiskTelemetry({ sql: pgSizeSql, statfsSyncFn: () => { throw new Error('ENOSYS'); } });
    assert.deepEqual([dOk.alert_level, dWarn.alert_level, dCrit.alert_level, dUnk.alert_level, dUnk.available], ['ok', 'warning', 'critical', 'unknown', false]);
    assert.deepEqual([dOk.thresholds.warning_pct, dOk.thresholds.critical_pct, dOk.database_size_bytes, dOk.top_tables[0].table_name], [70, 85, 52_428_800, 'pins_daily_metrics']);

    // HTTP routes: /api/health (auth vs unauth), /api/workspaces/storage, POST /api/workspaces/retention/prune
    const apiSql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, retention_enabled: false, retention_days: 120, newborn_max_daily_campaigns: 7 }];
      if (/pg_database_size/i.test(q)) return [{ database_size_bytes: 12_345_678 }];
      if (/pg_total_relation_size/i.test(q)) return [{ table_name: 'universal_master_pins', total_bytes: 8_000_000, table_bytes: 6_000_000, index_bytes: 2_000_000, estimated_rows: 5000 }];
      if (/SELECT COUNT\(\*\)::int AS cnt[\s\S]*FROM keyword_serp_daily_history/i.test(q)) return [{ cnt: 14 }];
      if (/DELETE FROM keyword_serp_daily_history/i.test(q)) return [{ keyword_id: 1 }, { keyword_id: 2 }];
      if (/candidate_pdm AS MATERIALIZED/i.test(q)) return [{ affected_count: 3, scanned_count: 3, last_recorded_date: '2026-01-01', last_pin_id: '100' }];
      return [];
    });
    const app = makeTestApp({ sql: apiSql });
    try {
      const unauthHealth = await app.inject({ method: 'GET', url: '/api/health' });
      assert.equal(unauthHealth.statusCode, 200);
      assert.equal('disk' in unauthHealth.json(), false, 'Unauthenticated /api/health must omit disk telemetry');

      const authHealth = await app.inject({ method: 'GET', url: '/api/health', headers: makeWsHeaders(2) });
      assert.equal(authHealth.statusCode, 200);
      assert.equal(authHealth.json().disk?.thresholds?.warning_pct, 70);
      assert.equal(authHealth.json().disk?.thresholds?.critical_pct, 85);

      const storRes = await app.inject({ method: 'GET', url: '/api/workspaces/storage', headers: makeWsHeaders(2) });
      assert.equal(storRes.statusCode, 200);
      assert.deepEqual(Object.keys(storRes.json()).sort(), ['disk', 'success', 'workspace_id']);
      assert.equal('retention' in storRes.json(), false, 'Lean /api/workspaces/storage must omit duplicated retention object');
      assert.equal('mount_path' in (storRes.json().disk || {}), true, 'disk telemetry must expose mount_path');

      // POST /api/workspaces/retention/prune dry_run=true -> 0 DELETEs executed, strictly workspace-scoped
      const dryRes = await app.inject({
        method: 'POST', url: '/api/workspaces/retention/prune', headers: makeWsHeaders(2),
        payload: JSON.stringify({ dry_run: true, retention_days: 60 })
      });
      assert.equal(dryRes.statusCode, 200);
      assert.deepEqual([dryRes.json().mode, dryRes.json().dry_run, dryRes.json().retention_days, dryRes.json().totals.class_b, dryRes.json().totals.class_c],
        ['workspace_manual', true, 60, 14, 3]);
      assert.equal(apiSql.calls.some((c) => /\bDELETE FROM\b/i.test(c.sql)), false, 'dry_run=true must run 0 DELETE queries');

      // POST /api/workspaces/retention/prune dry_run=false -> executes workspace-only Class B & exclusive Class C deletes
      const execRes = await app.inject({
        method: 'POST', url: '/api/workspaces/retention/prune', headers: makeWsHeaders(2),
        payload: JSON.stringify({ dry_run: false, retention_days: 95 })
      });
      assert.equal(execRes.statusCode, 200);
      assert.deepEqual([execRes.json().dry_run, execRes.json().classes.class_b.keyword_serp_daily_history, execRes.json().classes.class_c.pins_daily_metrics], [false, 2, 3]);
      const pdmExecQ = apiSql.calls.find((c) => /DELETE FROM pins_daily_metrics/i.test(c.sql));
      assert.match(pdmExecQ.sql, /exclusive_to_target\s*=\s*TRUE/i, 'Manual workspace prune must restrict Class C to exclusively owned pins');

      // Strict 400 validation
      for (const badBody of [{ dry_run: 'yes' }, { retention_days: 29 }, { retention_days: 3651 }, { retention_days: 'abc' }]) {
        const bad = await app.inject({ method: 'POST', url: '/api/workspaces/retention/prune', headers: makeWsHeaders(2), payload: JSON.stringify(badBody) });
        assert.equal(bad.statusCode, 400);
      }
    } finally {
      await app.close();
    }
  });
});

/**
 * tests/179-pr38-redteam-guard-reclaim-and-tail-caps.test.mjs
 *
 * PR #38 Red-Team Remediation Regression Suite (`<= 490 NL`, 0 `node:fs`, Node 24 ref-safe):
 * - 179.1 [P1-1 & P1-2 store]: Atomic expired / `cancelled` / `preflight_failed` run_guard reclaim
 * - 179.2 [P1-5 guard]: `syncStage0OvernightHeartbeatOrCap` `overnight_tail` exemption & heartbeat preservation
 * - 179.3 [P1-5 related-pins]: `cluster-intel-runner.mjs` (`plan-crawl` & `plan-enrich`) manual <= 4 vs `overnight_tail` uncapped
 * - 179.4 [P1-5 newborn]: `newborn-fleet-dispatch.mjs` (`db_run` & `auto_cycle`) manual <= 4 vs `overnight_tail` uncapped
 * - 179.5 [P2-3 manifest]: `keyword-fleet-manifest.mjs` 24-hour TTL across snapshot, soft-wall-clock, and deferral writes
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  OVERNIGHT_STATE_CACHE_KIND,
  writeOvernightStageHeartbeat,
  readOvernightStageHeartbeat,
  claimOvernightDailyRunGuard,
  markOvernightDailyRunCompleted
} from '../src/modules/overnight/overnight-state-store.mjs';
import { syncStage0OvernightHeartbeatOrCap } from '../src/modules/overnight/overnight-collision-guard.mjs';
import { runClusterIntelligenceMain } from '../scripts/lib/cluster-intel-runner.mjs';
import { runNewbornFleetDispatch } from '../scripts/lib/newborn-fleet-dispatch.mjs';
import {
  saveDailyPulseManifestSnapshot,
  recordDailyPulseSoftWallClockHit,
  recordDailyPulseTransientDeferrals
} from '../scripts/lib/keyword-fleet-manifest.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const T0 = Date.parse('2026-04-20T01:17:00.000Z');
const T_BACKUP = Date.parse('2026-04-20T03:17:00.000Z');

function createOvernightReclaimSql(extraHandler = null) {
  const rows = new Map();
  const unwrap = (v) => (v && typeof v === 'object' && Object.prototype.hasOwnProperty.call(v, 'value') ? v.value : (typeof v === 'string' ? JSON.parse(v) : v));
  const keyOf = (k, c, f) => `${k}|${c}|${f}`;

  const sql = createMockSql((q, params) => {
    const norm = q.replace(/\s+/g, ' ').trim();
    if (/INSERT INTO public\.trends_cache/i.test(norm) && params[0] === OVERNIGHT_STATE_CACHE_KIND) {
      const [kind, country, fk, rawPayload, expIso, updIso] = params;
      const k = keyOf(kind, country, fk);
      const val = structuredClone(unwrap(rawPayload));
      if (/ON CONFLICT .* DO UPDATE[\s\S]*WHERE\s+public\.trends_cache\.expires_at\s*<=/i.test(norm)) {
        const cur = rows.get(k);
        if (cur) {
          const isExpired = Date.parse(cur.expires_at) <= Date.parse(params[6] || updIso);
          const status = String(cur.payload?.status || '');
          const reclaimable = isExpired || status === 'cancelled' || status === 'preflight_failed';
          if (!reclaimable) return [];
        }
        rows.set(k, { cache_kind: kind, country, filter_key: fk, payload: val, expires_at: expIso, updated_at: updIso });
        return [{ payload: structuredClone(val) }];
      }
      rows.set(k, { cache_kind: kind, country, filter_key: fk, payload: val, expires_at: expIso, updated_at: updIso });
      return [];
    }
    if (/UPDATE public\.trends_cache/i.test(norm) && /payload\s*=\s*payload\s*\|\|/i.test(norm)) {
      const [rawPatch, updIso, kind, country, fk] = params;
      const cur = rows.get(keyOf(kind, country, fk));
      if (!cur) return [];
      if (params.length >= 6) {
        const storedRun = String(cur.payload?.github_run_id || '').trim();
        if (storedRun && storedRun !== String(params[5] || '')) return [];
      }
      cur.payload = { ...cur.payload, ...unwrap(rawPatch) };
      cur.updated_at = updIso;
      return [{ payload: structuredClone(cur.payload) }];
    }
    if (/SELECT .* FROM public\.trends_cache/i.test(norm) && params[0] === OVERNIGHT_STATE_CACHE_KIND) {
      const cur = rows.get(keyOf(params[0], params[1], String(params[2])));
      if (!cur) return [];
      if (/expires_at > /i.test(norm) && params.length >= 4 && Date.parse(cur.expires_at) <= Date.parse(params[3])) return [];
      return [structuredClone(cur)];
    }
    return typeof extraHandler === 'function' ? extraHandler(q, params) : [];
  });
  sql._rows = rows;
  return sql;
}

async function withPatchedProcessEnv(patch, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(patch)) {
    saved[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = String(v);
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe('179.1 [P1-1 & P1-2] Atomic run_guard Reclaim on Expiry, Cancelled, or Preflight-Failed', () => {
  it('blocks unexpired running/completed/completed_with_errors/failed rows, reclaims expired, cancelled, and preflight_failed', async () => {
    const sql = createOvernightReclaimSql();

    // 1. Primary 01:17 UTC wake_shield_cron claims run_guard
    const c1 = await claimOvernightDailyRunGuard(sql, {
      utcDate: '2026-04-20', githubRunId: 'ws-0117', triggerOrigin: 'wake_shield_cron', nowMs: T0
    });
    assert.deepEqual([c1.claimed, c1.already_ran], [true, false]);
    const insertSql = sql.calls.find((c) => /INSERT INTO public\.trends_cache/i.test(c.sql))?.sql || '';
    assert.match(insertSql, /ON CONFLICT \(cache_kind, country, filter_key\) DO UPDATE SET/i);
    assert.match(insertSql, /WHERE public\.trends_cache\.expires_at <=/i);
    assert.match(insertSql, /IN \('cancelled', 'preflight_failed'\)/i);

    // 2. Unexpired non-reclaimable statuses MUST still block 03:17 UTC backup
    for (const st of ['running', 'completed', 'completed_with_errors', 'failed']) {
      if (st !== 'running') {
        const m = await markOvernightDailyRunCompleted(sql, { utcDate: '2026-04-20', githubRunId: 'ws-0117', status: st, nowMs: T0 + 60_000 });
        assert.deepEqual([m.updated, m.payload?.status], [true, st]);
      }
      const blocked = await claimOvernightDailyRunGuard(sql, {
        utcDate: '2026-04-20', githubRunId: 'gh-0317', triggerOrigin: 'github_schedule', nowMs: T_BACKUP
      });
      assert.deepEqual([blocked.claimed, blocked.already_ran], [false, true], `Status "${st}" must NOT be reclaimed`);
    }

    // 3. P1-1: Expired row (expires_at <= nowMs, >48h later) IS atomically reclaimed
    const reclaimedExp = await claimOvernightDailyRunGuard(sql, {
      utcDate: '2026-04-20', githubRunId: 'gh-exp-reclaim', triggerOrigin: 'github_schedule', nowMs: T0 + 48 * 3_600_000 + 1_000
    });
    assert.deepEqual([reclaimedExp.claimed, reclaimedExp.already_ran], [true, false]);
    assert.equal(sql._rows.get('overnight_state|US|run_guard:2026-04-20')?.payload?.github_run_id, 'gh-exp-reclaim');

    // 4. P1-2: `cancelled` status is preserved by markOvernightDailyRunCompleted and reclaimed by 03:17 UTC backup
    const mCancel = await markOvernightDailyRunCompleted(sql, {
      utcDate: '2026-04-20', githubRunId: 'gh-exp-reclaim', status: 'cancelled', nowMs: T0 + 48 * 3_600_000 + 5_000
    });
    assert.deepEqual([mCancel.updated, mCancel.payload?.status], [true, 'cancelled']);
    const reclaimedCancel = await claimOvernightDailyRunGuard(sql, {
      utcDate: '2026-04-20', githubRunId: 'gh-0317-after-cancel', triggerOrigin: 'github_schedule', nowMs: T0 + 48 * 3_600_000 + 10_000
    });
    assert.deepEqual([reclaimedCancel.claimed, reclaimedCancel.already_ran], [true, false]);
    assert.equal(sql._rows.get('overnight_state|US|run_guard:2026-04-20')?.payload?.github_run_id, 'gh-0317-after-cancel');

    // 5. P1-2: `preflight_failed` status is preserved and reclaimed by 03:17 UTC backup
    const mPreflight = await markOvernightDailyRunCompleted(sql, {
      utcDate: '2026-04-20', githubRunId: 'gh-0317-after-cancel', status: 'preflight_failed', nowMs: T0 + 48 * 3_600_000 + 15_000
    });
    assert.deepEqual([mPreflight.updated, mPreflight.payload?.status], [true, 'preflight_failed']);
    const reclaimedPf = await claimOvernightDailyRunGuard(sql, {
      utcDate: '2026-04-20', githubRunId: 'gh-0317-after-pf', triggerOrigin: 'github_schedule', nowMs: T0 + 48 * 3_600_000 + 20_000
    });
    assert.deepEqual([reclaimedPf.claimed, reclaimedPf.already_ran], [true, false]);
    assert.equal(sql._rows.get('overnight_state|US|run_guard:2026-04-20')?.payload?.github_run_id, 'gh-0317-after-pf');
  });
});

describe('179.2 [P1-5] syncStage0OvernightHeartbeatOrCap Exempts overnight_tail Without Clobbering Heartbeat', () => {
  it('returns exempt uncapped budget for overnight_tail and preserves active Stage 6 heartbeat', async () => {
    const sql = createOvernightReclaimSql();
    await writeOvernightStageHeartbeat(sql, {
      stage: 'maintenance_retention', workspaceScope: 'all', githubRunId: 'ov-s6', ttlMs: 600_000, nowMs: T0
    });

    const tailSync = await syncStage0OvernightHeartbeatOrCap(sql, {
      stage: 'newborn_hunter', workflowFile: 'newborn-hunter.yml',
      triggerSource: 'overnight_tail', workspaceScope: 'all', githubRunId: 'tail-99', baseMaxShards: 20, nowMs: T0 + 10_000
    });
    assert.deepEqual(
      { maxShards: tailSync.maxShards, capped: tailSync.capped, overnightActive: tailSync.overnightActive, exempt: tailSync.exempt },
      { maxShards: 20, capped: false, overnightActive: false, exempt: true }
    );
    const hbAfter = await readOvernightStageHeartbeat(sql, { nowMs: T0 + 10_000 });
    assert.deepEqual([hbAfter?.stage, hbAfter?.github_run_id], ['maintenance_retention', 'ov-s6']);

    const manualSync = await syncStage0OvernightHeartbeatOrCap(sql, {
      stage: 'related_pins', workflowFile: 'related-pins-crawler.yml',
      triggerSource: 'manual', workspaceScope: '1', baseMaxShards: 12, nowMs: T0 + 10_000
    });
    assert.deepEqual(
      { maxShards: manualSync.maxShards, capped: manualSync.capped, overnightActive: manualSync.overnightActive, activeStage: manualSync.activeStage },
      { maxShards: 4, capped: true, overnightActive: true, activeStage: 'maintenance_retention' }
    );
  });
});

describe('179.3 [P1-5] Related Pins Stage 0 (plan-crawl & plan-enrich) <= 4 Manual Cap vs overnight_tail Uncapped', () => {
  it('caps manual plan-crawl and plan-enrich to <= 4 shards while overnight is active and leaves overnight_tail uncapped', async () => {
    const nowMs = Date.now();
    const seeds20 = Array.from({ length: 20 }, (_, i) => ({
      pin_id: String(700000000000 + i), workspace_id: 1, label: `Seed ${i + 1}`, max_pages: 60, campaign_links: []
    }));
    const sql = createOvernightReclaimSql((q) => {
      if (/COUNT\(DISTINCT cgn\.candidate_pin_id\)/i.test(q)) return [{ cnt: 5000 }];
      return [];
    });
    await writeOvernightStageHeartbeat(sql, { stage: 'daily_pulse', workspaceScope: 'all', githubRunId: 'ov-dp', ttlMs: 600_000, nowMs });

    const runPlan = (jobMode, triggerSource) => withPatchedProcessEnv(
      { TRIGGER_SOURCE: triggerSource, WORKSPACE_ID: '1', CRAWL_MODE: 'seed_deep', TARGET_PIN_ID: seeds20.map((s) => s.pin_id).join(','), MAX_PAGES: '60', GITHUB_OUTPUT: undefined },
      () => runClusterIntelligenceMain({
        getSql: () => sql, sql, noRetrySql: sql, sqlWithRetry: (fn) => fn(),
        enrichCandidatesWithPinMetrics: async () => {},
        buildTargetPinSeeds: () => seeds20,
        jobMode
      })
    );

    const crawlManual = await runPlan('plan-crawl', 'manual');
    assert.deepEqual([crawlManual.maxShards, crawlManual.shardCount], [4, 4]);

    const enrichManual = await runPlan('plan-enrich', 'manual');
    assert.deepEqual([enrichManual.maxShards, enrichManual.enrichShardCount], [4, 4]);

    const crawlTail = await runPlan('plan-crawl', 'overnight_tail');
    assert.ok(crawlTail.maxShards > 4 && crawlTail.shardCount > 4, `Expected overnight_tail crawl uncapped, got ${crawlTail.shardCount}/${crawlTail.maxShards}`);

    const enrichTail = await runPlan('plan-enrich', 'overnight_tail');
    assert.ok(enrichTail.maxShards > 4 && enrichTail.enrichShardCount > 4, `Expected overnight_tail enrich uncapped, got ${enrichTail.enrichShardCount}/${enrichTail.maxShards}`);
  });
});

describe('179.4 [P1-5] Newborn Stage 0 (db_run & auto_cycle) <= 4 Manual Cap vs overnight_tail Uncapped', () => {
  it('caps manual db_run and multi-workspace auto_cycle to <= 4 shards during active overnight while keeping overnight_tail uncapped', async () => {
    const nowMs = Date.now();
    const manyKeywords = Array.from({ length: 16 }, (_, i) => `cozy autumn lamp ${i + 1}`);
    const wsIds6 = [1, 2, 3, 4, 5, 6];
    const mkSql = () => createOvernightReclaimSql((q) => {
      if (/FROM newborn_runs\s+WHERE id =/i.test(q)) {
        return [{
          id: 501, workspace_id: 1, run_type: 'discovery', status: 'queued', cancel_requested_at: null,
          selected_keywords: manyKeywords, seed_queries: manyKeywords, shards_total: 12,
          cluster_id: null, folder_id: null, telemetry: {},
          config_snapshot: { country: 'US', discovery: { guest_only_discovery: true, surfaces: { search: { enabled: true }, ideas_feeds: { enabled: false }, home_feed: { enabled: false }, boards: { enabled: false } } } }
        }];
      }
      if (/FROM workspaces/i.test(q)) return wsIds6.map((id) => ({ id }));
      if (/FROM workspace_settings/i.test(q)) {
        return [{
          workspace_id: 1, guest_only_discovery: true, auth_max_concurrent_shards_per_cookie: 4,
          extraction_targets: { newborn_discovery: { enabled: true, mode: 'discovery', guest_only_discovery: true, surfaces: { search: { enabled: true }, ideas_feeds: { enabled: false }, home_feed: { enabled: false }, boards: { enabled: false } } } },
          pin_graph_rules: {}
        }];
      }
      if (/UPDATE newborn_runs[\s\S]*RETURNING id/i.test(q)) return [{ id: 501 }];
      return [];
    });

    const sql = mkSql();
    await writeOvernightStageHeartbeat(sql, { stage: 'creator_sync', workspaceScope: 'all', githubRunId: 'ov-cs', ttlMs: 600_000, nowMs });

    const dbManual = await runNewbornFleetDispatch({
      sql, parsedArgs: { targetMode: 'db_run', runId: 501, workspaceId: 1, shards: 12 },
      env: { TRIGGER_SOURCE: 'manual' }, nowMs: nowMs + 1000
    });
    assert.equal(dbManual.taskCount, 4, `Expected manual db_run capped to 4 shards, got ${dbManual.taskCount}`);

    const dbTail = await runNewbornFleetDispatch({
      sql, parsedArgs: { targetMode: 'db_run', runId: 501, workspaceId: 1, shards: 12 },
      env: { TRIGGER_SOURCE: 'overnight_tail' }, nowMs: nowMs + 1000
    });
    assert.ok(dbTail.taskCount > 4, `Expected overnight_tail db_run uncapped (>4), got ${dbTail.taskCount}`);

    // auto_cycle across 6 active workspaces (each requesting 4 shards = 24 desired) -> manual MUST cap <= 4!
    const autoManual = await runNewbornFleetDispatch({
      sql, parsedArgs: { targetMode: 'discovery', workspaceId: null, seedQueries: manyKeywords, shards: 4 },
      env: { TRIGGER_SOURCE: 'manual' }, nowMs: nowMs + 1000
    });
    assert.equal(autoManual.taskCount, 4, `Expected manual auto_cycle capped to 4 even across 6 workspaces, got ${autoManual.taskCount}`);

    const autoTail = await runNewbornFleetDispatch({
      sql, parsedArgs: { targetMode: 'discovery', workspaceId: null, seedQueries: manyKeywords, shards: 4 },
      env: { TRIGGER_SOURCE: 'overnight_tail' }, nowMs: nowMs + 1000
    });
    assert.ok(autoTail.taskCount > 4, `Expected overnight_tail auto_cycle uncapped (>4), got ${autoTail.taskCount}`);
  });
});

describe('179.5 [P2-3] daily_pulse_manifest 24-Hour TTL Across All Manifest Upserts', () => {
  it('writes NOW() + INTERVAL 24 hours (and 0 INTERVAL 6 hours) in snapshot, soft-wall-clock, and deferral helpers', async () => {
    const sql = createMockSql(() => []);
    sql.json = (v) => v;

    await saveDailyPulseManifestSnapshot(sql, { key: 'daily-pulse:keyword_sweep:all:1:abc', serpKeywordIds: [1], velocityKeywordIds: [1] });
    await recordDailyPulseSoftWallClockHit(sql, { manifestKey: 'daily-pulse:keyword_sweep:all:1:abc', workerIndex: 0, remainingCount: 5 });
    await recordDailyPulseTransientDeferrals(sql, { manifestKey: 'daily-pulse:keyword_sweep:all:1:abc', workerIndex: 0, deferredCount: 3 });

    assert.equal(sql.calls.length, 3);
    for (const call of sql.calls) {
      assert.match(call.sql, /NOW\(\)\s*\+\s*INTERVAL\s*'24 hours'/i, `Expected 24h TTL in: ${call.sql}`);
      assert.equal(/INTERVAL\s*'6 hours'/i.test(call.sql), false, 'Must not write 6-hour TTL for daily_pulse_manifest');
    }
  });
});

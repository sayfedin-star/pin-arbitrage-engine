/**
 * tests/177-pr38-overnight-heartbeat-and-collision-guard.test.mjs
 *
 * PR #38 Pillar 3 Regression Suite (`<= 490 NL`, 0 `node:fs`, Node 24 ref-safe mocks):
 * - 177.1 Overnight state store: heartbeat write/read/TTL clamp/expiry/run-id-scoped clear
 * - 177.2 Atomic daily run guard (`wake_shield_cron` vs `github_schedule` vs `manual`) & completion
 * - 177.3 Persistent Stage 8 digest write/read prior-day delta lookup & typed `jsonbParam`
 * - 177.4 Post-crawl fan-out HTTP 202 defer (sync cache flush, 0 runners, Retry-After) + rollup self-heal
 * - 177.5 Fastify manual dispatch HTTP 409 OVERNIGHT_STAGE_ACTIVE, `force: true` override, scoped allow
 * - 177.6 Stage 0 heartbeat refresh & `<= 4` shard cap across Stages 1, 2, 4, 5 & Stage 6 heartbeat
 * - 177.7 `isFatalPgSqlError` propagation vs non-fatal graceful degradation
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  OVERNIGHT_STATE_CACHE_KIND, OVERNIGHT_HEARTBEAT_TTL_MS, MAX_SCOPED_MANUAL_SHARDS_DURING_OVERNIGHT,
  OVERNIGHT_STAGE_WORKFLOWS, writeOvernightStageHeartbeat, readOvernightStageHeartbeat,
  clearOvernightStageHeartbeat, claimOvernightDailyRunGuard, markOvernightDailyRunCompleted,
  writeOvernightDigestRow, readLatestPreviousOvernightDigest
} from '../src/modules/overnight/overnight-state-store.mjs';
import {
  evaluateOvernightCollision, syncStage0OvernightHeartbeatOrCap
} from '../src/modules/overnight/overnight-collision-guard.mjs';
import {
  executePostCrawlFanout, POST_CRAWL_FANOUT_PATH, _resetFanoutBurstWindowForTest
} from '../src/modules/fanout/post-crawl-fanout.mjs';
import {
  maybeAutoDispatchDomainEnrichment, resetRollupSelfHealCooldownForTest
} from '../src/modules/domains/rollup-self-heal.mjs';
import { getWorkspaceScopeEpoch, _resetCacheEpochsForTest } from '../src/lib/cache-epochs.mjs';
import { runKeywordFleetDispatch } from '../scripts/lib/keyword-fleet-dispatch.mjs';
import { runCreatorFleetDispatch } from '../scripts/creator-fleet.mjs';
import { runPlanForTest as runCreatorMetricsPlan } from '../scripts/creator-profile-metrics.mjs';
import { runDomainEnrichPlan, parseDomainEnrichArgs } from '../scripts/domain-enrich.mjs';
import { runMaintenanceRetention } from '../scripts/maintenance-retention.mjs';
import {
  TEST_API_KEY, TWO_WORKSPACES_FIXTURE, createMockSql, makeTestApp, makeWsHeaders, withMockedGlobalFetch
} from './helpers/mock-harness.mjs';

const GH_ENV = { GITHUB_TOKEN: 'ghp_pr38_pillar3_test_token', GITHUB_REPOSITORY: 'owner/pae' };
const T0 = Date.parse('2026-04-20T01:17:00.000Z');

function createOvernightStateSql(extraHandler = null) {
  const rows = new Map();
  const jsonCalls = [];
  const unwrap = (v) => (v && typeof v === 'object' && v.__jsonb === true ? v.value : (typeof v === 'string' ? JSON.parse(v) : v));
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
          const isExp = Date.parse(cur.expires_at) <= Date.parse(params[6] || updIso);
          const st = String(cur.payload?.status || '');
          if (!isExp && st !== 'cancelled' && st !== 'preflight_failed') return [];
        }
        rows.set(k, { cache_kind: kind, country, filter_key: fk, payload: val, expires_at: expIso, updated_at: updIso });
        return [{ payload: structuredClone(val) }];
      }
      rows.set(k, { cache_kind: kind, country, filter_key: fk, payload: val, expires_at: expIso, updated_at: updIso });
      return [];
    }
    if (/DELETE FROM public\.trends_cache/i.test(norm) && params[0] === OVERNIGHT_STATE_CACHE_KIND) {
      const [kind, country, fk] = params;
      const k = keyOf(kind, country, fk);
      const cur = rows.get(k);
      if (!cur) return [];
      if (params.length >= 5) {
        const expired = Date.parse(cur.expires_at) <= Date.parse(params[3]);
        const storedRun = String(cur.payload?.github_run_id || '').trim();
        if (!expired && storedRun && storedRun !== String(params[4] || '')) return [];
      }
      rows.delete(k);
      return [{ filter_key: fk }];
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
      const [kind, country] = [params[0], params[1]];
      if (/filter_key LIKE 'digest:%'/i.test(norm)) {
        const upper = String(params[2]);
        const excl = params.length >= 4 ? String(params[3]) : null;
        return [...rows.values()]
          .filter((r) => r.cache_kind === kind && r.country === country && r.filter_key.startsWith('digest:') && r.filter_key < upper)
          .filter((r) => !excl || String(r.payload?.github_run_id || '') !== excl)
          .sort((a, b) => b.filter_key.localeCompare(a.filter_key))
          .slice(0, 1)
          .map((r) => structuredClone(r));
      }
      const cur = rows.get(keyOf(kind, country, String(params[2])));
      if (!cur) return [];
      if (/expires_at > /i.test(norm) && params.length >= 4 && Date.parse(cur.expires_at) <= Date.parse(params[3])) return [];
      return [structuredClone(cur)];
    }
    return typeof extraHandler === 'function' ? extraHandler(q, params) : [];
  });
  sql.json = (val) => { jsonCalls.push(val); return { __jsonb: true, value: val }; };
  sql._jsonCalls = jsonCalls;
  return sql;
}

describe('177.1 Overnight Heartbeat Store (Write, Read, TTL Clamp/Expiry & Run-ID-Safe Clear)', () => {
  it('writes/reads heartbeat with clamped TTL, expires cleanly, and enforces run-id-scoped clear', async () => {
    const sql = createOvernightStateSql();
    assert.deepEqual(
      [OVERNIGHT_STATE_CACHE_KIND, OVERNIGHT_HEARTBEAT_TTL_MS, MAX_SCOPED_MANUAL_SHARDS_DURING_OVERNIGHT, OVERNIGHT_STAGE_WORKFLOWS.daily_pulse],
      ['overnight_state', 600_000, 4, 'keyword-intelligence-velocity.yml']
    );

    const wLow = await writeOvernightStageHeartbeat(sql, { stage: 'daily_pulse', githubRunId: 'run-100', ttlMs: 5_000, nowMs: T0 });
    assert.deepEqual([wLow.ttl_ms, wLow.workflow], [60_000, 'keyword-intelligence-velocity.yml']);

    const wHigh = await writeOvernightStageHeartbeat(sql, { stage: 'creator_sync', workspaceScope: '2', githubRunId: 'run-200', ttlMs: 9_999_999, nowMs: T0 });
    assert.equal(wHigh.ttl_ms, 900_000);
    assert.equal(typeof sql._jsonCalls[1], 'object', 'Must bind raw JS object via jsonbParam (never JSON.stringify)');

    const active = await readOvernightStageHeartbeat(sql, { nowMs: T0 + 300_000 });
    assert.deepEqual(
      [active.active, active.stage, active.workflow, active.workspace_scope, active.github_run_id, active.remaining_ms, active.retry_after_seconds],
      [true, 'creator_sync', 'crawler-pipeline.yml', '2', 'run-200', 600_000, 600]
    );

    // Mismatched older run CANNOT clear active newer run's heartbeat
    assert.equal((await clearOvernightStageHeartbeat(sql, { githubRunId: 'run-100', nowMs: T0 + 300_000 })).cleared, false);
    assert.ok(await readOvernightStageHeartbeat(sql, { nowMs: T0 + 300_000 }));

    // Expired heartbeat reads as null and can be cleared even by another run id
    assert.equal(await readOvernightStageHeartbeat(sql, { nowMs: T0 + 900_001 }), null);
    assert.equal((await clearOvernightStageHeartbeat(sql, { githubRunId: 'run-999', nowMs: T0 + 900_001 })).cleared, true);

    // Matching run clears; null githubRunId clears unconditionally; benign non-heartbeat mock returns null
    await writeOvernightStageHeartbeat(sql, { stage: 'domain_intelligence', githubRunId: 'run-300', nowMs: T0 });
    assert.equal((await clearOvernightStageHeartbeat(sql, { githubRunId: 'run-300', nowMs: T0 + 1000 })).cleared, true);
    await writeOvernightStageHeartbeat(sql, { stage: 'preflight', githubRunId: 'run-400', nowMs: T0 });
    assert.equal((await clearOvernightStageHeartbeat(sql)).cleared, true);
    assert.equal(await readOvernightStageHeartbeat(null), null);
    assert.equal(await readOvernightStageHeartbeat(createMockSql(() => [{ id: 1, count: 99 }])), null);
  });
});

describe('177.2 Atomic Same-UTC-Day Run Guard (Wake-Shield vs GitHub Schedule vs Manual)', () => {
  it('blocks duplicate automated trigger, allows same run_id idempotently, never blocks manual, and marks completed', async () => {
    const sql = createOvernightStateSql();

    const manual1 = await claimOvernightDailyRunGuard(sql, { utcDate: '2026-04-20', githubRunId: 'man-1', triggerOrigin: 'manual', nowMs: T0 });
    assert.deepEqual(manual1, { claimed: true, already_ran: false, bypass_reason: 'manual', utc_date: '2026-04-20', existing: null });

    const first = await claimOvernightDailyRunGuard(sql, { utcDate: '2026-04-20', githubRunId: 'ws-run-1', triggerOrigin: 'wake_shield_cron', nowMs: T0 });
    assert.deepEqual([first.claimed, first.already_ran], [true, false]);

    const idem = await claimOvernightDailyRunGuard(sql, { utcDate: '2026-04-20', githubRunId: 'ws-run-1', triggerOrigin: 'wake_shield_cron', nowMs: T0 + 5_000 });
    assert.deepEqual([idem.claimed, idem.already_ran], [true, false]);

    const backup = await claimOvernightDailyRunGuard(sql, { utcDate: '2026-04-20', githubRunId: 'gh-run-2', triggerOrigin: 'github_schedule', nowMs: T0 + 7_200_000 });
    assert.deepEqual([backup.claimed, backup.already_ran, backup.existing?.github_run_id], [false, true, 'ws-run-1']);

    const manual2 = await claimOvernightDailyRunGuard(sql, { utcDate: '2026-04-20', githubRunId: 'man-2', triggerOrigin: 'manual', nowMs: T0 + 8_000_000 });
    assert.deepEqual([manual2.claimed, manual2.bypass_reason], [true, 'manual']);

    assert.equal((await markOvernightDailyRunCompleted(sql, { utcDate: '2026-04-20', githubRunId: 'gh-run-2', status: 'completed', nowMs: T0 + 9_000_000 })).updated, false);
    const done = await markOvernightDailyRunCompleted(sql, { utcDate: '2026-04-20', githubRunId: 'ws-run-1', status: 'completed', nowMs: T0 + 9_000_000 });
    assert.deepEqual([done.updated, done.payload?.status, Boolean(done.payload?.completed_at)], [true, 'completed', true]);
  });
});

describe('177.3 Persistent Stage 8 Digest Audit Row & Prior-Day Delta Lookup', () => {
  it('upserts daily digest rows and reads strictly prior digest excluding current run', async () => {
    const sql = createOvernightStateSql();
    await writeOvernightDigestRow(sql, { utcDate: '2026-04-18', githubRunId: 'r-18', payload: { db_size_bytes: 100_000_000 }, nowMs: T0 - 2 * 86_400_000 });
    await writeOvernightDigestRow(sql, { utcDate: '2026-04-19', githubRunId: 'r-19', payload: { db_size_bytes: 112_000_000 }, nowMs: T0 - 86_400_000 });
    await writeOvernightDigestRow(sql, { utcDate: '2026-04-20', githubRunId: 'r-20', payload: { db_size_bytes: 120_000_000 }, nowMs: T0 });

    const prev = await readLatestPreviousOvernightDigest(sql, { beforeUtcDate: '2026-04-20' });
    assert.deepEqual([prev.utc_date, prev.payload.db_size_bytes], ['2026-04-19', 112_000_000]);

    const prevExcl = await readLatestPreviousOvernightDigest(sql, { beforeUtcDate: '2026-04-20', excludeRunId: 'r-19' });
    assert.deepEqual([prevExcl.utc_date, prevExcl.payload.db_size_bytes], ['2026-04-18', 100_000_000]);
    assert.equal(await readLatestPreviousOvernightDigest(sql, { beforeUtcDate: '2026-04-18' }), null);
  });
});

describe('177.4 Post-Crawl Fan-Out HTTP 202 Defer (Caches Flushed Sync, 0 Runners) & Rollup Self-Heal', () => {
  it('flushes caches synchronously, spends 0 runners, and returns HTTP 202 + Retry-After on active overnight', async () => {
    _resetFanoutBurstWindowForTest();
    _resetCacheEpochsForTest();
    resetRollupSelfHealCooldownForTest();

    const nowMs = Date.now();
    const sql = createOvernightStateSql((q) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/AS has_due/i.test(q)) return [{ has_due: true }];
      return [];
    });
    await writeOvernightStageHeartbeat(sql, { stage: 'taxonomy_harvester', workspaceScope: 'all', githubRunId: 'ov-1', ttlMs: 300_000, nowMs });

    let ghCalls = 0;
    const beforeEpoch = getWorkspaceScopeEpoch(1, 'all');
    const fanoutRes = await executePostCrawlFanout({
      sql, env: GH_ENV, workspaceId: 1, source: 'crawler',
      dispatchWorkflowFn: async () => { ghCalls += 1; return { ok: true, status: 204 }; },
      nowFn: () => nowMs + 10_000
    });
    assert.deepEqual([fanoutRes.flushed, fanoutRes.deferred_overnight_active, fanoutRes.active_stage, ghCalls], [true, true, 'taxonomy_harvester', 0]);
    assert.ok(fanoutRes.retry_after_seconds >= 280 && fanoutRes.retry_after_seconds <= 300);
    assert.notEqual(getWorkspaceScopeEpoch(1, 'all'), beforeEpoch, 'Workspace cache epoch must flush synchronously');

    const resumeRes = await executePostCrawlFanout({
      sql, env: GH_ENV, workspaceId: 1, source: 'taxonomy_auto_resume', event: 'mode=workspace_sync',
      dispatchWorkflowFn: async () => { ghCalls += 1; return { ok: true, status: 204 }; },
      nowFn: () => nowMs + 10_000
    });
    assert.deepEqual([resumeRes.flushed, resumeRes.deferred_overnight_active, ghCalls], [true, true, 0]);

    const selfHeal = await maybeAutoDispatchDomainEnrichment(sql, {
      workspaceId: 1, env: GH_ENV, nowMs: nowMs + 10_000,
      dispatchFn: async () => { ghCalls += 1; return { ok: true, status: 204 }; }
    });
    assert.deepEqual([selfHeal.status, selfHeal.dispatched, ghCalls], ['deferred_overnight_active', false, 0]);

    const app = makeTestApp({ sql, env: GH_ENV });
    try {
      await withMockedGlobalFetch(async () => { ghCalls += 1; return new Response(null, { status: 204 }); }, async () => {
        const res = await app.inject({
          method: 'POST', url: POST_CRAWL_FANOUT_PATH,
          headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
          payload: { workspace_id: 1, source: 'crawler' }
        });
        assert.equal(res.statusCode, 202, res.body);
        assert.ok(Number(res.headers['retry-after']) >= 1, 'Retry-After header required on 202 defer');
        const body = res.json();
        assert.deepEqual([body.flushed, body.deferred_overnight_active, body.code, body.active_stage], [true, true, 'DEFERRED_OVERNIGHT_ACTIVE', 'taxonomy_harvester']);
      });
      assert.equal(ghCalls, 0);
    } finally {
      await app.close();
    }
  });
});

describe('177.5 Fastify Manual Dispatch Collision Guard (409 Block, force Override & Scoped Allow)', () => {
  it('blocks full-workspace sweep with 409 + Retry-After, allows force:true and scoped lookups, skips overnight_tail', async () => {
    const nowMs = Date.now();
    const sql = createOvernightStateSql((q) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/FROM keyword_folders/i.test(q)) return [{ id: 10, name: 'Test', serp_crawl_enabled: true, velocity_tracking_enabled: true, metadata: {} }];
      if (/FROM workspace_keywords|FROM tracked_keywords/i.test(q)) return [{ id: 55, keyword_id: 55, kw: 'autumn rug', keyword: 'autumn rug', is_active: true }];
      return [];
    });
    await writeOvernightStageHeartbeat(sql, { stage: 'daily_pulse', workspaceScope: 'all', githubRunId: 'ov-dp-1', ttlMs: 600_000, nowMs });

    const diffStage = await evaluateOvernightCollision(sql, { workflowFile: 'crawler-pipeline.yml', workspaceId: 1, isScoped: false, nowMs: nowMs + 1000 });
    assert.deepEqual([diffStage.action, diffStage.shard_cap], ['allow', 4]);

    let fetches = 0;
    const app = makeTestApp({ sql, env: { ...GH_ENV, PAE_FLEET_DISPATCH_COOLDOWN_MS: '60000' } });
    try {
      await withMockedGlobalFetch(async () => { fetches += 1; return new Response(null, { status: 204 }); }, async () => {
        const blocked = await app.inject({ method: 'POST', url: '/api/keywords/dispatch-workflow', headers: makeWsHeaders(1), payload: {} });
        assert.equal(blocked.statusCode, 409, blocked.body);
        assert.ok(Number(blocked.headers['retry-after']) >= 1);
        assert.deepEqual([blocked.json().code, blocked.json().active_stage, fetches], ['OVERNIGHT_STAGE_ACTIVE', 'daily_pulse', 0]);

        const wildBlocked = await app.inject({ method: 'POST', url: '/api/keywords/dispatch-workflow', headers: makeWsHeaders(1), payload: { target_keyword: 'all' } });
        assert.equal(wildBlocked.statusCode, 409, wildBlocked.body);
        assert.equal(fetches, 0);

        const forced = await app.inject({ method: 'POST', url: '/api/keywords/dispatch-workflow', headers: makeWsHeaders(1), payload: { force: true } });
        assert.equal(forced.statusCode, 200, forced.body);
        assert.deepEqual([forced.json().overnight_override, forced.json().shard_cap, fetches], [true, 4, 1]);

        const scoped = await app.inject({ method: 'POST', url: '/api/keywords/dispatch-workflow', headers: makeWsHeaders(1), payload: { target_keyword: 'autumn rug' } });
        assert.equal(scoped.statusCode, 200, scoped.body);
        assert.deepEqual([scoped.json().overnight_active, scoped.json().shard_cap, fetches], [true, 4, 2]);

        const retiredTail = await app.inject({
          method: 'POST', url: '/api/watchlist/pins/scheduled-related/trigger',
          headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
          payload: { source: 'overnight_tail', trigger_source: 'overnight_tail', dry_run: true }
        });
        assert.equal(retiredTail.statusCode, 404, 'Retired scheduled-related trigger must return 404');

        const tailRes = await app.inject({
          method: 'POST', url: '/api/overnight/tail-drain/start',
          headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
          payload: { source: 'overnight_tail', trigger_source: 'overnight_tail', dry_run: true }
        });
        assert.equal(tailRes.statusCode, 200, tailRes.body);
        assert.deepEqual([tailRes.json().trigger_source, tailRes.json().stage, tailRes.json().dispatched_count], ['overnight_tail', 'yielded_to_next_night', 0]);
      });
    } finally {
      await app.close();
    }
  });
});

describe('177.6 Stage 0 Heartbeat Refresh & Manual <= 4 Shard Cap (Stages 1, 2, 4, 5 & Stage 6)', () => {
  it('refreshes heartbeat on triggerSource=overnight and caps manual Stage 0 shards to <= 4 across planners', async () => {
    const nowMs = Date.now();
    const manyKeywords = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, keyword: `kw-${i + 1}`, target_pin_count: 25, effective_serp_top_n: 25 }));
    const manyCreators = Array.from({ length: 1400 }, (_, i) => ({ id: i + 1, username: `creator_${i + 1}`, total_pins: 500 }));
    const manyDomains = Array.from({ length: 400 }, (_, i) => ({ domain: `site${i + 1}.example.com`, is_whois_due: true, is_ads_due: true }));

    const sql = createOvernightStateSql((q) => {
      if (/FROM scoped_external_domains/i.test(q)) return manyDomains;
      if (/SELECT vh\.username FROM valid_handles/i.test(q)) return manyCreators.map((c) => ({ username: c.username }));
      if (/FROM tracked_keywords|workspace_keywords/i.test(q) && /SELECT/i.test(q)) return manyKeywords;
      if (/FROM competitor_profiles/i.test(q) && /SELECT/i.test(q)) return manyCreators.slice(0, 350);
      if (/COUNT\(DISTINCT/i.test(q)) return [{ total: 5000 }];
      if (/AS full_sweep_due_creators/i.test(q)) return [{ active_watchlist_creators: 350, paused_watchlist_creators: 0, full_sweep_due_creators: 30 }];
      return [];
    });

    const sOvernight = await syncStage0OvernightHeartbeatOrCap(sql, {
      stage: 'taxonomy_harvester', triggerSource: 'overnight', workspaceScope: 'all', githubRunId: 'ov-s3', baseMaxShards: 20, nowMs
    });
    assert.deepEqual([sOvernight.maxShards, sOvernight.capped, sOvernight.overnightActive], [20, false, true]);

    const sManual = await syncStage0OvernightHeartbeatOrCap(sql, {
      stage: 'taxonomy_harvester', triggerSource: 'manual', workspaceScope: '1', baseMaxShards: 12, nowMs: nowMs + 1000
    });
    assert.deepEqual([sManual.maxShards, sManual.capped, sManual.overnightActive], [4, true, true]);

    const kwManual = await runKeywordFleetDispatch({ sql, env: { WORKSPACE_ID: '1', TRIGGER_SOURCE: 'manual', ENABLE_SERP_HARVEST: 'true' } });
    assert.ok(kwManual.laneBudget.maxShards <= 4 && kwManual.phase1aTaskCount <= 4 && kwManual.phase1bTaskCount <= 4);

    await runKeywordFleetDispatch({ sql, env: { WORKSPACE_ID: 'all', TRIGGER_SOURCE: 'overnight', GITHUB_RUN_ID: 'ov-s1', ENABLE_SERP_HARVEST: 'true' } });
    assert.equal((await readOvernightStageHeartbeat(sql))?.stage, 'daily_pulse');

    const crManual = await runCreatorFleetDispatch({
      sql, env: { WORKSPACE_ID: '1', TRIGGER_SOURCE: 'manual', TARGET_ACCOUNT: 'all' },
      pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
    });
    assert.equal(crManual.taskCount, 4, `Expected creator shards capped to 4, got ${crManual.taskCount}`);

    const cmManual = await runCreatorMetricsPlan(sql, { mode: 'due_only', workspaceId: 1, folderId: null, forceRefresh: false, triggerSource: 'manual', env: {} });
    assert.deepEqual([cmManual.maxShards, cmManual.shardCount], [4, 4]);

    const dmManual = await runDomainEnrichPlan(sql, parseDomainEnrichArgs(['--plan', '--mode=full', '--workspace-id=1', '--trigger-source=manual'], {}));
    assert.deepEqual([dmManual.maxShards, dmManual.shardCount], [4, 4]);

    const callsBeforeS6 = sql.calls.length;
    await runMaintenanceRetention({ sql, argv: ['--dry-run', '--skip-analyze'], env: { TRIGGER_SOURCE: 'overnight', GITHUB_RUN_ID: 'ov-s6' } });
    const s6Calls = sql.calls.slice(callsBeforeS6);
    assert.ok(
      s6Calls.some((c) => /INSERT INTO public\.trends_cache/i.test(c.sql) && JSON.stringify(c.values).includes('"maintenance_retention"') && JSON.stringify(c.values).includes('"ov-s6"')),
      'Stage 6 must write maintenance_retention heartbeat during execution'
    );
    assert.equal(await readOvernightStageHeartbeat(sql), null, 'Stage 6 must clear maintenance_retention heartbeat on exit (P0-1)');
  });
});

describe('177.7 Fatal PG SQL Error Propagation vs Non-Fatal Degradation', () => {
  it('rethrows fatal SQLSTATE 42P01 across all state-store ops and degrades cleanly on transient 08006', async () => {
    const fatalSql = createMockSql(() => { throw Object.assign(new Error('relation "public.trends_cache" does not exist'), { code: '42P01' }); });
    fatalSql.json = (v) => v;
    await assert.rejects(() => writeOvernightStageHeartbeat(fatalSql, { stage: 'daily_pulse' }), /42P01|does not exist/);
    await assert.rejects(() => readOvernightStageHeartbeat(fatalSql), /42P01|does not exist/);
    await assert.rejects(() => clearOvernightStageHeartbeat(fatalSql, { githubRunId: 'r1' }), /42P01|does not exist/);
    await assert.rejects(() => claimOvernightDailyRunGuard(fatalSql, { utcDate: '2026-04-20', triggerOrigin: 'github_schedule' }), /42P01|does not exist/);
    await assert.rejects(() => markOvernightDailyRunCompleted(fatalSql, { utcDate: '2026-04-20', githubRunId: 'r1' }), /42P01|does not exist/);
    await assert.rejects(() => writeOvernightDigestRow(fatalSql, { utcDate: '2026-04-20', payload: { ok: true } }), /42P01|does not exist/);
    await assert.rejects(() => readLatestPreviousOvernightDigest(fatalSql, { beforeUtcDate: '2026-04-20' }), /42P01|does not exist/);

    const transientSql = createMockSql(() => { throw Object.assign(new Error('connection failure'), { code: '08006' }); });
    transientSql.json = (v) => v;
    assert.equal(await writeOvernightStageHeartbeat(transientSql, { stage: 'daily_pulse' }), null);
    assert.equal(await readOvernightStageHeartbeat(transientSql), null);
    assert.equal((await clearOvernightStageHeartbeat(transientSql, { githubRunId: 'r1' })).cleared, false);
    assert.equal((await claimOvernightDailyRunGuard(transientSql, { utcDate: '2026-04-20', triggerOrigin: 'github_schedule' })).bypass_reason, 'guard_error');
    assert.equal((await markOvernightDailyRunCompleted(transientSql, { utcDate: '2026-04-20', githubRunId: 'r1' })).updated, false);
    assert.equal(await writeOvernightDigestRow(transientSql, { utcDate: '2026-04-20', payload: { ok: true } }), null);
    assert.equal(await readLatestPreviousOvernightDigest(transientSql, { beforeUtcDate: '2026-04-20' }), null);
  });
});

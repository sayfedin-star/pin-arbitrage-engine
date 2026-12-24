/**
 * tests/139-batch2-audit-remediations.test.mjs
 *
 * Behavioral regression suite locking all 8 Batch 2 zero-trust audit remediations (`<= 450 NL`, 0 `node:fs`):
 *  - [P0-1] Failed `scheduled_rehunt` chain gate (`completed`-only) + same-day folder cooldown + 3/day WS failure cap
 *  - [P1-1] Split PG16 `set_config` strictly BEFORE `pg_advisory_xact_lock(706165900, wid)` + `55P03` lock catch
 *  - [P1-2] Multi-workspace zero-starvation (`ws_daily_rehunt`, `NOT EXISTS nr_ws`, `ROW_NUMBER() OVER (PARTITION BY dc.workspace_id)`)
 *  - [P1-3] `related-pins-crawler.yml` `success()` Chain-Drain gate + `trends_cache` `related_drain_count` daily cap
 *  - [P1-4] `listFolders(..., { scheduleBackground: false })` + automatic `tx`-handle guard inside `scheduleBackgroundFolderSummaryRefresh`
 *  - [P2-1] `GET /api/creators?search=` filtered `total`/`has_more` (`_total_count` stripped) + multi-page UI `fetchCompetitors`
 *  - [P2-2] `invalidateWorkspaceMutation(..., { skipFolderDirty: true })` & single `markFolderSummaryDirty` in `invalidateFolderCrossCaches`
 *  - [P2-3] Campaign Hub UI default page size aligned to `50` (`folders-hub-controls.mjs`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { consolidateNewbornDbRun } from '../scripts/lib/newborn-fleet-consolidate-helpers.mjs';
import { triggerDueNewbornRehunts } from '../src/modules/newborn/rehunt-scheduler.mjs';
import { refreshDomainIntelligenceRollup } from '../src/modules/domains/rollup-refresh-service.mjs';
import { drainStrandedCampaignGraphSeeds } from '../src/modules/related-pins/seed-deep-dispatch.mjs';
import { listFolders } from '../src/modules/keywords/folders-read.mjs';
import { scheduleBackgroundFolderSummaryRefresh } from '../src/modules/keywords/folder-summary-stats.mjs';
import { listCompetitors } from '../src/modules/creators/competitors-crud.mjs';
import { invalidateWorkspaceMutation } from '../src/modules/workspaces/workspace-invalidation.mjs';
import { invalidateWorkspaceCaches } from '../src/lib/cache-registry.mjs';
import { requestContextStorage } from '../src/http/security-and-response.mjs';
import { getDashboardClientCreatorsMembers } from '../src/ui/dashboard/dashboard-client-creators.mjs';
import { getFoldersHubControlMembers } from '../src/ui/folders/folders-hub-controls.mjs';
import { splitWorkflowJobs, splitJobSteps } from '../scripts/lib/workflow-hygiene-rules.mjs';
import {
  TWO_WORKSPACES_FIXTURE,
  createMockSql,
  makeTestApp,
  makeWsHeaders,
  okJson,
  loadWorkflowText,
  withMockedGlobalFetch
} from './helpers/mock-harness.mjs';

const makeDirtyHubRow = (wid = 5) => ({
  id: 1, workspace_id: wid, project_id: 'default', name: 'Scale Campaign 01', description: '', color: '#6366f1', icon: 'folder',
  source_cluster_id: null, serp_top_n: 25, effective_serp_top_n: 25, serp_crawl_enabled: true, newborn_crawl_enabled: true,
  newborn_cadence_days: 10, effective_newborn_cadence_days: 10, velocity_tracking_enabled: true, metadata: {},
  created_at: '2026-12-20T00:00:00.000Z', updated_at: '2026-12-20T00:00:00.000Z', keyword_count: 3, creator_count: 1,
  pinned_domain_count: 1, unique_pins_count: 20, active_pins_count: 15, vault_pins_count: 5, newborn_inbox_count: 2,
  domain_count: 4, discovered_creator_count: 2, taxonomy_terms_count: 6, promoted_ads_count: 0, pin_graph_seeds_count: 1,
  keywords_preview: [], _total_count: 12, _dirty_folder_ids: [1, 2, 3, 4, 5, 6], _dirty_count: 6, _ws_total_folders: 12, _ws_total_keywords: 36
});

describe('139.1 [P0-1 / Batch 3] scheduled_rehunt Chain Advance (Non-Cancelled), Same-Day Cooldown & 3/Day Failure Cap', () => {
  it('advances triggerScheduledRehuntChain on completed/partial/partial_rate_limited/failed runs while never advancing cancelled runs', async () => {
    const scenarios = [
      { label: 'failed', row: { shards_total: 2, shards_completed: 0, shards_failed: 2, telemetry: {} }, wantStatus: 'failed', wantChain: true },
      { label: 'cancelled', row: { cancel_requested_at: '2026-12-21T01:00:00Z', shards_total: 2, shards_completed: 1, shards_failed: 0, telemetry: {} }, wantStatus: 'cancelled', wantChain: false },
      { label: 'partial', row: { shards_total: 2, shards_completed: 1, shards_failed: 1, telemetry: {} }, wantStatus: 'partial', wantChain: true },
      { label: 'partial_rate_limited', row: { shards_total: 1, shards_completed: 1, shards_failed: 0, telemetry: { shards: { s0: { status: 'partial_rate_limited', scrolled_pins: 5 } } } }, wantStatus: 'partial_rate_limited', wantChain: true },
      { label: 'completed', row: { shards_total: 2, shards_completed: 2, shards_failed: 0, telemetry: { shards: { s0: { status: 'completed', scrolled_pins: 10 }, s1: { status: 'completed', scrolled_pins: 8 } } } }, wantStatus: 'completed', wantChain: true }
    ];

    const env = { APP_PUBLIC_URL: 'https://app.example.test', API_SECRET_KEY: 'pat-secret-test' };
    for (const sc of scenarios) {
      const chainCalls = [];
      const sql = createMockSql((q) => {
        if (/FROM newborn_runs\s+WHERE id =/i.test(q)) {
          return [{
            id: 901, workspace_id: 4, folder_id: 41, run_type: 'scheduled_rehunt', status: 'running',
            cancel_requested_at: null, seed_queries: ['oak shelf'], selected_keywords: ['oak shelf'],
            config_snapshot: {}, surfaces_used: ['guest'], candidates_discovered: 10, candidates_qualified: 2,
            golden_pins_count: 1, rookie_creators_count: 1, ...sc.row
          }];
        }
        if (/FROM newborn_run_candidates rc/i.test(q)) {
          return [{ verified_winners: 2, golden_pins_count: 1, rookie_creators_count: 1, db_net_new_pins: 2 }];
        }
        return [];
      });

      const out = await consolidateNewbornDbRun(sql, {
        runId: 901, requestedWid: 4, nowMs: Date.parse('2026-12-21T02:00:00Z'), env,
        fetchImpl: async (url, init) => {
          chainCalls.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
          return okJson({ success: true }, 200);
        }
      });

      assert.equal(out.consolidatedRun.status, sc.wantStatus, `scenario ${sc.label} status mismatch`);
      assert.equal(out.consolidatedRun.rehunt_chain.eligible, sc.wantChain, `scenario ${sc.label} rehunt_chain.eligible`);
      assert.equal(out.consolidatedRun.rehunt_chain.triggered, sc.wantChain, `scenario ${sc.label} rehunt_chain.triggered`);
      assert.equal(chainCalls.length, sc.wantChain ? 1 : 0, `scenario ${sc.label} chain fetch call count`);
      if (sc.wantChain) {
        assert.match(chainCalls[0].url, /\/api\/newborn\/scheduled-rehunt\/trigger\?source=rehunt_chain$/);
        assert.deepEqual(chainCalls[0].body, { workspace_id: 4, source: 'rehunt_chain' });
      }
    }
  });

  it('enforces same-day failed-folder SQL cooldown and skips workspaces at failed_today >= 3', async () => {
    const sql = createMockSql((q) => {
      if (/SELECT DISTINCT workspace_id::int AS workspace_id[\s\S]*FROM newborn_runs/i.test(q)) return [];
      if (/COUNT\(\*\)::int AS runs_today[\s\S]*failed_today/i.test(q)) return [{ workspace_id: 7, runs_today: 3, failed_today: 3 }];
      if (/WITH ws_daily_rehunt AS/i.test(q)) {
        return [{
          folder_id: 701, workspace_id: 7, folder_name: 'Failing Camp', newborn_crawl_enabled: true,
          newborn_cadence_days: 10, ws_default_cadence_days: 10, ws_max_daily_campaigns: 10,
          metadata: {}, due_keywords: ['broken kw']
        }];
      }
      return [];
    });

    const res = await triggerDueNewbornRehunts(sql, {
      workspaceId: 7, dryRun: true, nowMs: Date.parse('2026-12-21T03:00:00Z'),
      env: { GITHUB_TOKEN: 'ghp_test', GITHUB_REPOSITORY: 'o/r' }
    });

    assert.deepEqual([res.dispatched_count, res.skipped_count], [0, 1]);
    assert.equal(res.skipped[0].reason, 'workspace_daily_failure_cap_reached');
    assert.deepEqual([res.skipped[0].failed_today, res.skipped[0].max_daily_failed], [3, 3]);

    const dailyQ = sql.calls.find((c) => /failed_today/i.test(c.sql) && !/WITH ws_daily_rehunt/i.test(c.sql));
    assert.match(dailyQ.sql, /status\s*<>\s*'cancelled'/i, 'Daily count must include failed runs (only exclude cancelled)');

    const dueQ = sql.calls.find((c) => /WITH ws_daily_rehunt AS/i.test(c.sql));
    assert.match(dueQ.sql, /COALESCE\(wdr\.ws_failed_today,\s*0\)\s*<\s*\$\d+/i);
    assert.ok(dueQ.values.includes(3), 'SQL failure cap parameter must bind MAX_DAILY_FAILED_REHUNTS_PER_WORKSPACE=3');
    assert.match(
      dueQ.sql,
      /nr\.run_type\s*=\s*'scheduled_rehunt'\s+AND\s+nr\.status\s+IN\s*\('failed',\s*'partial',\s*'partial_rate_limited'\)\s+AND\s+nr\.started_at\s*>=\s*\$\d+::timestamptz/i,
      'Must exclude folders with a failed/partial scheduled_rehunt started today UTC'
    );
  });
});

describe('139.2 [P1-1] Split PG16 Lock-Wait Timeout Config Before pg_advisory_xact_lock & 55P03 Catch', () => {
  it('executes set_config in a prior tx statement before pg_advisory_xact_lock, restores lock_timeout=0, and catches 55P03 cleanly', async () => {
    const waitedStmts = [];
    let trySeen = false;
    const okSql = createMockSql((q, vals) => {
      if (/pg_try_advisory_xact_lock/i.test(q)) { trySeen = true; return [{ lock_acquired: false }]; }
      if (trySeen) waitedStmts.push({ sql: q, vals: [...vals] });
      if (/pg_advisory_xact_lock\(/i.test(q)) return [{ lock_wait: '', lock_acquired: true }];
      return [];
    });

    const okRes = await refreshDomainIntelligenceRollup(okSql, { workspaceId: 9, lockWaitMs: 30000, lockRetries: 0, throwOnError: true });
    assert.equal(okRes.completed, true);
    assert.ok(waitedStmts.length >= 3, 'Waited tx must run set_config, then advisory lock, then restore timeouts');
    assert.match(waitedStmts[0].sql, /set_config\('statement_timeout'/i);
    assert.match(waitedStmts[0].sql, /set_config\('lock_timeout'/i);
    assert.equal(/pg_advisory_xact_lock/i.test(waitedStmts[0].sql), false, 'set_config and pg_advisory_xact_lock must NEVER share a statement');
    assert.equal(waitedStmts[0].vals[1], '30000');
    assert.match(waitedStmts[1].sql, /pg_advisory_xact_lock\(706165900,\s*\$\d+\)/i);
    assert.equal(/set_config/i.test(waitedStmts[1].sql), false);
    assert.equal(waitedStmts[1].vals[0], 9);
    assert.match(waitedStmts[2].sql, /set_config\('lock_timeout',\s*'0',\s*true\)/i);

    // SQLSTATE 55P03 on pg_advisory_xact_lock returns graceful lock_contention skip (no throw)
    const lockTimeoutSql = createMockSql((q) => {
      if (/pg_try_advisory_xact_lock/i.test(q)) return [{ lock_acquired: false }];
      if (/pg_advisory_xact_lock\(/i.test(q)) throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
      return [];
    });
    const skippedRes = await refreshDomainIntelligenceRollup(lockTimeoutSql, { workspaceId: 9, lockWaitMs: 30000, lockRetries: 0, throwOnError: true });
    assert.deepEqual(
      [skippedRes.skipped, skippedRes.skip_reason, skippedRes.completed, skippedRes.workspaces_skipped, skippedRes.all_skipped],
      [true, 'lock_contention', false, 1, true]
    );

    // Non-55P03 SQL error (e.g. 57014) is NOT swallowed when throwOnError=true
    const stmtTimeoutSql = createMockSql((q) => {
      if (/pg_try_advisory_xact_lock/i.test(q)) return [{ lock_acquired: false }];
      if (/pg_advisory_xact_lock\(/i.test(q)) throw Object.assign(new Error('statement timeout'), { code: '57014' });
      return [];
    });
    await assert.rejects(
      () => refreshDomainIntelligenceRollup(stmtTimeoutSql, { workspaceId: 9, lockWaitMs: 30000, lockRetries: 0, throwOnError: true }),
      (err) => err?.code === '57014'
    );
  });
});

describe('139.3 [P1-2] Multi-Workspace Zero-Starvation in Global triggerDueNewbornRehunts', () => {
  it('partitions due folders per workspace via ROW_NUMBER() = 1 before LIMIT so 50 overdue campaigns in WS 1 cannot starve WS 2', async () => {
    const ws1Due = Array.from({ length: 50 }, (_, i) => ({
      folder_id: 100 + i, workspace_id: 1, folder_name: `WS1 Camp ${i + 1}`, earliest_due: `2026-11-01T00:${String(i).padStart(2, '0')}:00Z`,
      newborn_crawl_enabled: true, newborn_cadence_days: 10, ws_default_cadence_days: 10, ws_max_daily_campaigns: 5, metadata: {}, due_keywords: [`ws1_kw_${i}`]
    }));
    const ws2Due = [{
      folder_id: 201, workspace_id: 2, folder_name: 'WS2 Camp 1', earliest_due: '2026-12-20T00:00:00Z',
      newborn_crawl_enabled: true, newborn_cadence_days: 10, ws_default_cadence_days: 10, ws_max_daily_campaigns: 5, metadata: {}, due_keywords: ['ws2_kw_1']
    }];

    const sql = createMockSql((q, vals) => {
      if (/WITH ws_daily_rehunt AS/i.test(q)) {
        const rnIdx = q.indexOf('ROW_NUMBER() OVER (PARTITION BY dc.workspace_id ORDER BY dc.earliest_due ASC, dc.folder_id ASC) AS ws_rank');
        const wsRankIdx = q.indexOf('ws_rank = 1');
        const limitIdx = q.lastIndexOf('LIMIT');
        assert.ok(rnIdx > 0 && wsRankIdx > rnIdx && limitIdx > wsRankIdx, 'ROW_NUMBER() PARTITION BY workspace_id + ws_rank = 1 must execute strictly before LIMIT');
        assert.match(q, /NOT EXISTS\s*\(\s*SELECT 1 FROM newborn_runs nr_ws/i, 'Active rehunt workspaces must be excluded in SQL');
        assert.match(q, /COALESCE\(wdr\.ws_runs_today,\s*0\)\s*<\s*\$\d+/i, 'Quota-exhausted workspaces must be excluded in SQL via internalized daily cap');
        assert.equal(vals.includes(5), true, 'Internalized newborn_max_daily_campaigns=5 must be bound into SQL');
        const allCandidates = [...ws1Due, ...ws2Due].sort((a, b) => a.earliest_due.localeCompare(b.earliest_due));
        const seenWs = new Set();
        return allCandidates.filter((r) => {
          if (seenWs.has(r.workspace_id)) return false;
          seenWs.add(r.workspace_id);
          return true;
        }).slice(0, Number(vals[vals.length - 1]) || 25);
      }
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: vals[0], guest_only_discovery: true, extraction_targets: {} }];
      return [];
    });

    const out = await triggerDueNewbornRehunts(sql, {
      workspaceId: null, limit: 25, dryRun: true, nowMs: Date.parse('2026-12-21T04:00:00Z'),
      env: { GITHUB_TOKEN: 'ghp_test', GITHUB_REPOSITORY: 'o/r' }
    });
    assert.equal(out.dispatched_count, 2, 'Global trigger must dispatch both WS 1 and WS 2 without starvation');
    assert.deepEqual(out.dispatched.map((d) => [d.workspace_id, d.folder_id]), [[1, 100], [2, 201]]);
  });
});

describe('139.4 [P1-3] related-pins-crawler.yml success() Chain-Drain Gate & trends_cache Daily Cap', () => {
  it('gates Chain-Drain step on success() && needs.crawl-seeds.result == success and enforces UTC-day related_drain_count cap', async () => {
    const wfYaml = await loadWorkflowText('related-pins-crawler.yml');
    const consolidateSteps = splitJobSteps(splitWorkflowJobs(wfYaml).get('consolidate') || []).steps;
    const drainStep = consolidateSteps.find((lines) => lines.join('\n').includes('Chain-Drain Remaining Queued Campaign Pin Graph Seeds'));
    assert.ok(drainStep, 'related-pins-crawler.yml consolidate job must contain Chain-Drain step');
    const drainText = drainStep.join('\n');
    assert.match(drainText, /^\s*if:\s*success\(\)\s*&&\s*needs\.crawl-seeds\.result\s*==\s*'success'\s*$/m);
    assert.equal(/\balways\(\)/i.test(drainText), false, 'Chain-Drain step must NEVER use always()');

    const nowMs = Date.parse('2026-12-21T10:00:00Z');
    let storedCount = 9;
    let ghDispatches = 0;
    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/INSERT INTO cluster_seeds/i.test(q)) return (vals.find(Array.isArray) || []).map((pin_id) => ({ pin_id }));
      if (/FROM campaign_pin_graph_seeds cpgs/i.test(q)) return [{ workspace_id: 2, pin_id: '777000111222', workspace_pin_graph_rules: { max_pages: 15 } }];
      if (/FROM trends_cache[\s\S]*cache_kind\s*=\s*\$\d+/i.test(q)) return [{ filter_key: 'related_drain_count:2:2026-12-21', payload: { drain_count: storedCount } }];
      if (/INSERT INTO trends_cache/i.test(q)) {
        const parsed = typeof vals[2] === 'string' ? JSON.parse(vals[2]) : vals[2];
        storedCount = Number(parsed?.drain_count || storedCount);
        return [];
      }
      return [];
    });

    await withMockedGlobalFetch(async () => {
      ghDispatches += 1;
      return new Response(null, { status: 204 });
    }, async () => {
      const env = { GITHUB_TOKEN: 'ghp_drain', GITHUB_REPOSITORY: 'owner/repo' };
      const pass10 = await drainStrandedCampaignGraphSeeds(sql, { workspaceId: 2, source: 'related_drain', maxDailyDrains: 10, nowMs, env });
      assert.deepEqual([pass10.dispatched_count, pass10.skipped_count, ghDispatches], [1, 0, 1]);
      assert.deepEqual([pass10.dispatched[0].drain_count, pass10.dispatched[0].max_daily_drains], [10, 10]);

      const cacheInsert = sql.calls.find((c) => /INSERT INTO trends_cache/i.test(c.sql));
      assert.ok(cacheInsert, 'Successful related_drain must persist counter in trends_cache');
      assert.deepEqual([cacheInsert.values[0], cacheInsert.values[1], cacheInsert.paramOids[2]], ['related_drain_count', 'related_drain_count:2:2026-12-21', 3802]);

      const capped = await drainStrandedCampaignGraphSeeds(sql, { workspaceId: 2, source: 'related_drain', maxDailyDrains: 10, nowMs, env });
      assert.deepEqual([capped.dispatched_count, capped.skipped_count, ghDispatches], [0, 1, 1], 'At cap (10/10), must skip with 0 GitHub dispatches');
      assert.equal(capped.skipped[0].reason, 'related_drain_daily_cap_reached');

      const app = makeTestApp({ sql, env });
      try {
        const routeRes = await app.inject({
          method: 'POST', url: '/api/watchlist/pins/scheduled-related/trigger?source=related_drain',
          headers: makeWsHeaders(2), payload: { workspace_id: 2 }
        });
        assert.equal(routeRes.statusCode, 200);
        const body = routeRes.json();
        assert.deepEqual([body.success, body.source, body.dispatched_count, body.skipped_count], [true, 'related_drain', 0, 1]);
        assert.equal(body.skipped[0].reason, 'related_drain_daily_cap_reached');
      } finally {
        await app.close();
      }
    });
  });
});

describe('139.5 [P1-4] scheduleBackground: false Opt-Out & Automatic Transaction-Handle Guard', () => {
  it('sets stats_refreshing: true without firing background refresh when scheduleBackground=false OR on a tx handle', async () => {
    invalidateWorkspaceCaches(null);
    let bgQueries = 0;
    const poolSql = createMockSql((q) => {
      if (/FROM ws_folders wf[\s\S]*CROSS JOIN dirty_agg/i.test(q)) return [makeDirtyHubRow(5)];
      if (/SELECT fss\.folder_id|INSERT INTO folder_summary_stats/i.test(q)) { bgQueries += 1; return []; }
      return [];
    });

    const optOut = await listFolders(poolSql, { workspaceId: 5, bypassCache: true, includeMeta: true, scheduleBackground: false });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual([optOut.stats_refreshing, bgQueries], [true, 0]);

    let txSnap = null;
    let directSchedResult = null;
    await poolSql.begin(async (tx) => {
      assert.deepEqual([typeof tx.savepoint, typeof tx.begin], ['function', 'undefined']);
      directSchedResult = scheduleBackgroundFolderSummaryRefresh(tx, 5, [1, 2, 3, 4, 5, 6]);
      txSnap = await listFolders(tx, { workspaceId: 5, bypassCache: true, includeMeta: true });
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual([directSchedResult, txSnap.stats_refreshing, bgQueries], [false, true, 0]);
  });
});

describe('139.6 [P2-1] Search-Filtered GET /api/creators Pagination & Multi-Page /creators UI Fetch', () => {
  it('computes search-filtered total/has_more, strips _total_count, and paginates UI fetchCompetitors across limit=200 pages', async () => {
    invalidateWorkspaceCaches(null);
    const makeCpRow = (id, username, totalCount) => ({
      id, username, display_name: `Creator ${id}`, avatar_url: null, website_url: null, metadata: {},
      is_watchlisted: false, watchlist_id: null, watchlist_sweep_mode: null, watchlist_is_paused: false,
      discovery_source: 'manual', is_active: true, tracking_mode: 'metrics_only', has_full_sweep: false,
      custom_label: '', campaigns: [], monthly_reach: 1000, delta_reach_24h: 10, reach_delta_7d: 50,
      profile_views: 5000, delta_views_24h: 20, views_delta_7d: 100, total_pins: 40, delta_pins_24h: 1,
      pins_delta_7d: 5, total_boards: 3, delta_boards_24h: 0, boards_delta_7d: 0, follower_count: 200,
      profile_status: 'active', deleted_at: null, last_pin_at: null, last_synced_at: null,
      updated_at: '2026-12-20T00:00:00Z', created_at: '2026-12-01T00:00:00Z', _total_count: totalCount
    });

    const sql = createMockSql((q, vals) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/AS total_profiles/i.test(q)) return [{ total_profiles: 100, active_count: 100, paused_count: 0, total_audience: 500000, total_impressions: 900000, combined_reach: 500000, total_pins_tracked: 4000 }];
      if (/COUNT\(\*\) OVER\(\)::int AS _total_count/i.test(q)) {
        return Number(vals[vals.length - 1] || 0) > 0 ? [] : [makeCpRow(1, 'foo_one', 3), makeCpRow(2, 'foo_two', 3), makeCpRow(3, 'foo_three', 3)];
      }
      if (/SELECT COUNT\(\*\)::int AS total\s+FROM competitor_profiles/i.test(q)) return [{ total: 3 }];
      return [];
    });

    const plainList = await listCompetitors(sql, { workspaceId: 2, search: 'foo' });
    assert.ok(Array.isArray(plainList) && plainList.length === 3 && !('_total_count' in plainList[0]));

    const app = makeTestApp({ sql });
    try {
      const r1 = (await app.inject({ method: 'GET', url: '/api/creators?search=foo&limit=25&offset=0', headers: makeWsHeaders(2) })).json();
      assert.deepEqual([r1.total, r1.has_more, r1.competitors.length, r1.overview.total_scoped_creators], [3, false, 3, 100]);
      assert.equal(r1.competitors.some((c) => '_total_count' in c), false);

      const r2 = (await app.inject({ method: 'GET', url: '/api/creators?search=foo&limit=25&offset=25', headers: makeWsHeaders(2) })).json();
      assert.deepEqual([r2.total, r2.has_more, r2.competitors.length], [3, false, 0]);
    } finally {
      await app.close();
    }

    const uiMembers = new Function(`return ({\n${getDashboardClientCreatorsMembers()}\n});`)();
    const requestedUrls = [];
    const ctx = Object.assign(Object.create(null), uiMembers, {
      scopedFolderId: null, folderFilter: '', competitors: [], _competitorsLoaded: false,
      competitorPage: 1, competitorPageSize: 10, competitorSort: 'gain_24h_desc', competitorFilter: 'all', competitorSearch: '',
      competitorTotal: 0, competitorTotalPages: 1, competitorHasMore: false, isLoading: false,
      _nextGate: () => ({ signal: null, isCurrent: () => true }),
      getCreatorSelectionKey: (c) => String(c?.username || '').toLowerCase(),
      freezeRows: (rows) => rows, loadWatchlistStatus: () => {}, _refreshIcons: () => {},
      paeApiJson: async (url) => {
        requestedUrls.push(url);
        return { ok: true, data: { competitors: Array.from({ length: 10 }, (_, i) => ({ id: i + 1, username: `cr_${i + 1}` })), total: 450, page: 1, limit: 10, total_pages: 45, has_more: true } };
      }
    });
    await ctx.fetchCompetitors(false);
    assert.deepEqual(requestedUrls, ['/api/creators?limit=10&page=1&offset=0&sort=gain_24h_desc']);
    assert.deepEqual([ctx.competitors.length, ctx.competitorTotal, ctx.competitorTotalPages, ctx.competitorHasMore, ctx._competitorsLoaded], [10, 450, 45, true, true]);
  });
});

describe('139.7 [P2-2] Single markFolderSummaryDirty Write in invalidateFolderCrossCaches (skipFolderDirty)', () => {
  it('suppresses hook dirty write when skipFolderDirty=true and executes strictly 1 dirty upsert on folder mutation route', async () => {
    const unitSql = createMockSql(() => []);
    await requestContextStorage.run({ sql: unitSql, ctx: null }, async () => {
      invalidateWorkspaceMutation(2, { folderId: 11, scopes: ['folders'], skipFolderDirty: true });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(unitSql.calls.filter((c) => /INSERT INTO folder_summary_stats/i.test(c.sql)).length, 0);

      invalidateWorkspaceMutation(2, { folderId: 11, scopes: ['folders'], skipFolderDirty: false });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(unitSql.calls.filter((c) => /INSERT INTO folder_summary_stats/i.test(c.sql)).length, 1);
    });

    const routeSql = createMockSql((q) => {
      if (/FROM workspaces/i.test(q)) return TWO_WORKSPACES_FIXTURE;
      if (/FROM keyword_folders\b/i.test(q)) return [{ id: 11, workspace_id: 2, name: 'Camp 11', metadata: {} }];
      return [];
    });
    const app = makeTestApp({ sql: routeSql });
    try {
      // Exercises invalidateFolderCrossCaches directly without service-layer invalidateFolderCache firing
      const delRes = await app.inject({ method: 'DELETE', url: '/api/folders/11/pin-graph-seeds/777000111222', headers: makeWsHeaders(2) });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(delRes.statusCode, 200);
      const dirtyCalls = routeSql.calls.filter((c) => /INSERT INTO folder_summary_stats/i.test(c.sql));
      assert.equal(dirtyCalls.length, 1, 'invalidateFolderCrossCaches must perform strictly 1 markFolderSummaryDirty write (0 double amplification)');
    } finally {
      await app.close();
    }
  });
});

describe('139.8 [P2-3] Campaign Hub UI Default Page Size Aligned to 50', () => {
  it('defaults folderHubLimit to 50 across init, URL builder, fallback setter, response handler, and range text', () => {
    const members = new Function(`return ({\n${getFoldersHubControlMembers()}\n});`)();
    const hub = Object.assign(Object.create(null), members, {
      activeFolderId: null, folderHubSearch: '', foldersList: [], foldersLoading: false,
      loadFolders: async () => {}, formatNumber: (n) => String(n),
      _buildUrl: (base, params) => `${base}?${new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString()}`
    });

    assert.equal(hub.folderHubLimit, 50);
    assert.equal(hub.buildHubFoldersUrl(), '/api/folders?sort=updated_at&sort_dir=desc&limit=50&page=1');
    hub.setFolderHubLimit('999');
    assert.equal(hub.folderHubLimit, 50, 'Invalid limit must fall back to 50');
    hub.applyHubFoldersResponse({ folders: Array.from({ length: 50 }, (_, i) => ({ id: i + 1 })), total: 80, page: 1 });
    assert.deepEqual([hub.folderHubLimit, hub.folderHubTotalPages], [50, 2]);
    hub.folderHubPage = 2;
    hub.foldersList = Array.from({ length: 30 }, (_, i) => ({ id: 51 + i }));
    assert.equal(hub.getFolderHubRangeText(), 'Showing 51–80 of 80');
  });
});

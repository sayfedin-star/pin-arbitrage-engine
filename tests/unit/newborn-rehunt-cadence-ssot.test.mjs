/**
 * tests/unit/newborn-rehunt-cadence-ssot.test.mjs
 *
 * PR #37 Item 1 — Newborn Scheduled Re-Hunt Cadence SSOT Regression Suite (`<= 490 NL`):
 *  1. Scheduled dispatch (`dryRun` and live) NEVER prematurely updates `keyword_folders.newborn_next_hunt_at`
 *     or `keyword_folder_items.newborn_next_hunt_at`, and omits misleading pre-commit `next_hunt_at`.
 *  2. Legacy folders (`kfi.newborn_next_hunt_at IS NULL`) remain overdue/recoverable after run failure,
 *     GitHub dispatch failure, stale-run reaping, or operator cancellation (zero 10–19d silent skips).
 *  3. Modern folders (`kfi.newborn_next_hunt_at` populated) suffer zero UI/DB split-brain while queued,
 *     failed, or cancelled; `advanceNewbornCadenceAfterRun` (via `consolidateNewbornDbRun`) is the sole
 *     post-commit cadence writer (preserving 2-empty-cycle `30d` relaxation and deterministic stagger).
 *  4. `newborn_runs` (`pg_advisory_xact_lock` + 6h active-run dedup + same-day failed/partial guard)
 *     prevents double-dispatch both sequentially and under concurrent pre-query races.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { triggerDueNewbornRehunts } from '../../src/modules/newborn/rehunt-scheduler.mjs';
import { cancelNewbornRun } from '../../src/modules/newborn/run-queue-fleet.mjs';
import { computeNextNewbornRehuntAt } from '../../src/modules/newborn/settings-schedule.mjs';
import { consolidateNewbornDbRun } from '../../scripts/lib/newborn-fleet-consolidate-helpers.mjs';
import { createMockSql, withMockedGlobalFetch } from '../helpers/mock-harness.mjs';

const GH_ENV = { GITHUB_PAT: 'ghp_test_token', GITHUB_REPOSITORY: 'owner/repo' };
const SIX_HOURS_MS = 6 * 3_600_000;
const DAY_1_MS = Date.parse('2026-12-18T01:17:00.000Z');
const DAY_1_LATER_MS = Date.parse('2026-12-18T03:00:00.000Z');
const DAY_2_MS = Date.parse('2026-12-19T01:17:00.000Z');
const OVERDUE_ISO = '2026-12-15T00:00:00.000Z';
const ACTIVE_STATUSES = new Set(['waiting_for_serp', 'queued', 'running']);
const COOLDOWN_STATUSES = new Set(['failed', 'partial', 'partial_rate_limited']);

const unwrapJsonb = (val) => {
  const inner = val && typeof val === 'object' && 'value' in val ? val.value : val;
  return typeof inner === 'string' ? JSON.parse(inner) : inner;
};

const utcDayStartMs = (ms) => {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
};

/**
 * Stateful in-memory PG16 harness faithfully modelling `keyword_folders`,
 * `keyword_folder_items`, `newborn_runs`, `pg_advisory_xact_lock`, and `dueItemFilterSql`.
 */
function createStatefulNewbornDb({ folders = [], items = [], runs = [], bypassDuePreFilter = false } = {}) {
  const state = {
    folders: folders.map((f) => ({
      newborn_crawl_enabled: true, newborn_cadence_days: 10, newborn_last_hunted_at: null,
      newborn_next_hunt_at: null, metadata: {}, created_at: '2026-12-01T00:00:00.000Z', ...f
    })),
    items: items.map((it) => ({
      is_active: true, newborn_last_hunted_at: null, newborn_next_hunt_at: null, newborn_empty_cycles: 0, ...it
    })),
    runs: runs.map((r) => ({ ...r })),
    nextRunId: 500,
    advisoryLocks: [],
    clockMs: DAY_1_MS
  };

  const isItemDue = (folder, item, nowMs) => {
    if (!item.is_active || !(Number(folder.newborn_cadence_days ?? 10) > 0)) return false;
    if (item.newborn_next_hunt_at !== null) return Date.parse(item.newborn_next_hunt_at) <= nowMs;
    if (folder.newborn_next_hunt_at !== null && Date.parse(folder.newborn_next_hunt_at) <= nowMs) return true;
    return item.newborn_last_hunted_at === null && folder.newborn_last_hunted_at === null;
  };

  const hasActiveRun = ({ wid, fid = null, isScheduledRehunt = false, nowMs, windowMs = SIX_HOURS_MS }) =>
    state.runs.some((r) => r.workspace_id === wid && ACTIVE_STATUSES.has(r.status)
      && Date.parse(r.started_at) > nowMs - windowMs
      && ((isScheduledRehunt && r.run_type === 'scheduled_rehunt') || (fid !== null ? r.folder_id === fid : r.folder_id === null)));

  const sql = createMockSql((q, vals) => {
    if (/pg_advisory_xact_lock/i.test(q)) { state.advisoryLocks.push(vals[0]); return [{ pg_advisory_xact_lock: '' }]; }
    if (/WITH target_stale AS[\s\S]*UPDATE newborn_runs nr/i.test(q)) {
      const [targetWid, exclId, rawNow, qMin, , rMin, , cMin] = vals;
      const nowMs = Date.parse(rawNow || new Date(state.clockMs).toISOString());
      const reaped = [];
      for (const r of state.runs) {
        if ((targetWid !== null && r.workspace_id !== targetWid) || (exclId !== null && r.id === exclId)) continue;
        const ageMin = (nowMs - Date.parse(r.started_at)) / 60_000;
        const stale = (r.status === 'queued' && ageMin > Number(qMin || 30))
          || (r.status === 'running' && ageMin > Number(rMin || 210))
          || (r.status === 'waiting_for_serp' && ageMin > Number(cMin || 150));
        if (!stale) continue;
        const prev = r.status;
        r.status = 'failed'; r.progress_stage = 'failed'; r.completed_at = new Date(nowMs).toISOString();
        reaped.push({ id: r.id, prev_status: prev, workspace_id: r.workspace_id, folder_id: r.folder_id, chained_after_intake_batch_id: null });
      }
      return reaped;
    }
    if (/SELECT DISTINCT workspace_id::int AS workspace_id[\s\S]*FROM newborn_runs/i.test(q)) {
      if (bypassDuePreFilter) return [];
      const [nowIso, targetWid] = vals;
      const nowMs = Date.parse(nowIso);
      const wids = new Set(state.runs
        .filter((r) => (targetWid === null || r.workspace_id === targetWid) && r.run_type === 'scheduled_rehunt'
          && ACTIVE_STATUSES.has(r.status) && Date.parse(r.started_at) > nowMs - SIX_HOURS_MS)
        .map((r) => r.workspace_id));
      return Array.from(wids, (workspace_id) => ({ workspace_id }));
    }
    if (/COUNT\(\*\)::int AS runs_today[\s\S]*failed_today[\s\S]*FROM newborn_runs/i.test(q) && !/WITH ws_daily_rehunt/i.test(q)) {
      const dayStart = Date.parse(vals[0]);
      const targetWid = vals[1];
      const byWs = new Map();
      for (const r of state.runs) {
        if ((targetWid !== null && r.workspace_id !== targetWid) || r.run_type !== 'scheduled_rehunt'
          || r.status === 'cancelled' || Date.parse(r.started_at) < dayStart) continue;
        const cur = byWs.get(r.workspace_id) || { workspace_id: r.workspace_id, runs_today: 0, failed_today: 0 };
        cur.runs_today += 1;
        if (r.status === 'failed') cur.failed_today += 1;
        byWs.set(r.workspace_id, cur);
      }
      return Array.from(byWs.values());
    }
    if (/WITH ws_daily_rehunt AS[\s\S]*FROM keyword_folders kf/i.test(q)) {
      const dayStartMs = utcDayStartMs(state.clockMs);
      const targetWid = vals[1];
      return state.folders.flatMap((f) => {
        if (!f.newborn_crawl_enabled || (targetWid !== null && f.workspace_id !== targetWid)) return [];
        if (!bypassDuePreFilter) {
          if (hasActiveRun({ wid: f.workspace_id, fid: f.id, isScheduledRehunt: true, nowMs: state.clockMs })) return [];
          const blockedToday = state.runs.some((r) => r.workspace_id === f.workspace_id && r.folder_id === f.id
            && r.run_type === 'scheduled_rehunt' && COOLDOWN_STATUSES.has(r.status) && Date.parse(r.started_at) >= dayStartMs);
          if (blockedToday) return [];
        }
        const dueKws = state.items
          .filter((it) => it.folder_id === f.id && it.workspace_id === f.workspace_id && isItemDue(f, it, state.clockMs))
          .map((it) => it.keyword.toLowerCase()).sort();
        return dueKws.length === 0 ? [] : [{
          folder_id: f.id, workspace_id: f.workspace_id, folder_name: f.name,
          newborn_crawl_enabled: f.newborn_crawl_enabled, newborn_cadence_days: f.newborn_cadence_days,
          newborn_last_hunted_at: f.newborn_last_hunted_at, newborn_next_hunt_at: f.newborn_next_hunt_at,
          metadata: f.metadata, ws_default_cadence_days: 10, ws_max_daily_campaigns: 5, due_keywords: dueKws
        }];
      });
    }
    if (/FROM keyword_folders\b/i.test(q) && !/MIN\(kfi\.newborn_next_hunt_at\)/i.test(q) && !/UPDATE keyword_folders/i.test(q)) {
      return state.folders.filter((f) => f.id === Number(vals[0]) && f.workspace_id === Number(vals[1]));
    }
    if (/FROM workspace_settings/i.test(q)) {
      return [{ workspace_id: Number(vals[0]) || 1, guest_only_discovery: true, default_newborn_cadence_days: 10, newborn_max_daily_campaigns: 5, extraction_targets: {}, pin_graph_rules: {}, newborn_settings: {} }];
    }
    if (/SELECT nr\.id AS dedup_active_run_id/i.test(q)) {
      const [wid, fid, , isSched, nowIso, hours] = vals;
      const hit = state.runs.find((r) => r.workspace_id === Number(wid) && ACTIVE_STATUSES.has(r.status)
        && Date.parse(r.started_at) > Date.parse(nowIso) - (Number(hours || 6) * 3_600_000)
        && ((fid !== null && r.folder_id === fid) || (fid === null && r.folder_id === null) || (Boolean(isSched) && r.run_type === 'scheduled_rehunt')));
      return hit ? [{ dedup_active_run_id: hit.id }] : [];
    }
    if (/active_fleet_run_count/i.test(q)) {
      const [wid, isSched, , nowIso] = vals;
      const count = state.runs.filter((r) => r.workspace_id === Number(wid) && r.execution_mode === 'fleet'
        && ['queued', 'running'].includes(r.status) && Date.parse(r.started_at) > Date.parse(nowIso) - SIX_HOURS_MS
        && (Boolean(isSched) ? r.run_type === 'scheduled_rehunt' : r.run_type !== 'scheduled_rehunt')).length;
      return [{ active_fleet_run_count: count }];
    }
    if (/INSERT INTO newborn_runs/i.test(q)) {
      const [runType, status, stage, detail, pct, fid, cid, chainedId, seedJson, selJson, cfgJson, shardsTotal, telJson, wid] = vals;
      if (hasActiveRun({ wid, fid, isScheduledRehunt: runType === 'scheduled_rehunt', nowMs: state.clockMs })) return [];
      const row = {
        id: ++state.nextRunId, workspace_id: wid, folder_id: fid, cluster_id: cid,
        chained_after_intake_batch_id: chainedId, run_type: runType, status, execution_mode: 'fleet',
        progress_stage: stage, progress_detail: detail, progress_pct: pct,
        seed_queries: unwrapJsonb(seedJson), selected_keywords: unwrapJsonb(selJson), config_snapshot: unwrapJsonb(cfgJson),
        shards_total: shardsTotal, shards_completed: 0, shards_failed: 0, cookie_mode: 'pending',
        telemetry: unwrapJsonb(telJson), surfaces_used: [], cancel_requested_at: null,
        github_run_id: null, github_run_url: null, started_at: new Date(state.clockMs).toISOString(), completed_at: null
      };
      state.runs.push(row);
      return [row];
    }
    if (/UPDATE newborn_runs/i.test(q)) {
      const r = state.runs.find((x) => x.id === Number(/SET (?:status = 'failed'|status = \$1)/i.test(q) ? vals[vals.length - 1] : vals[0]));
      if (!r) return [];
      if (/SET status = 'failed'[\s\S]*error_message/i.test(q)) { r.status = 'failed'; r.progress_stage = 'failed'; r.completed_at = new Date(state.clockMs).toISOString(); }
      else if (/SET cancel_requested_at/i.test(q)) { r.cancel_requested_at = new Date(state.clockMs).toISOString(); }
      else if (/SET status = 'cancelled'/i.test(q) && ACTIVE_STATUSES.has(r.status)) { r.status = 'cancelled'; r.progress_stage = 'cancelled'; r.completed_at = new Date(state.clockMs).toISOString(); }
      else if (/SET status = \$1, progress_stage = \$2/i.test(q)) { r.status = vals[0]; r.progress_stage = vals[1]; r.completed_at = new Date(state.clockMs).toISOString(); }
      return [];
    }
    if (/FROM newborn_runs[\s\S]*WHERE id = \$1/i.test(q)) return state.runs.filter((r) => r.id === Number(vals[0]));
    if (/verified_winners[\s\S]*FROM newborn_run_candidates/i.test(q)) return [{ verified_winners: 0, golden_pins_count: 0, rookie_creators_count: 0, db_net_new_pins: 0 }];
    if (/SELECT kfi\.id, kfi\.folder_id, kfi\.keyword_id, kfi\.newborn_empty_cycles/i.test(q)) {
      const [wid, fid, rawQueries] = vals;
      const queries = Array.isArray(rawQueries) ? new Set(rawQueries) : null;
      return state.items
        .filter((it) => it.workspace_id === Number(wid) && it.is_active && (fid === null || it.folder_id === fid) && (!queries || queries.has(it.keyword.toLowerCase())))
        .map((it) => {
          const f = state.folders.find((x) => x.id === it.folder_id && x.workspace_id === Number(wid));
          return {
            id: it.id, folder_id: it.folder_id, keyword_id: it.keyword_id, newborn_empty_cycles: it.newborn_empty_cycles,
            newborn_cadence_days: f?.newborn_cadence_days ?? 10, newborn_crawl_enabled: f?.newborn_crawl_enabled ?? true,
            default_newborn_cadence_days: 10, keyword: it.keyword.toLowerCase()
          };
        });
    }
    if (/UPDATE keyword_folder_items kfi[\s\S]*newborn_empty_cycles/i.test(q)) {
      const wid = Number(vals[1]);
      for (const u of unwrapJsonb(vals[0])) {
        const it = state.items.find((x) => x.workspace_id === wid && x.folder_id === u.folder_id && x.keyword_id === u.keyword_id);
        if (it) { it.newborn_last_hunted_at = u.last_hunted_at; it.newborn_empty_cycles = u.empty_cycles; it.newborn_next_hunt_at = u.next_hunt_at; }
      }
      return [];
    }
    if (/MIN\(kfi\.newborn_next_hunt_at\) AS min_next_hunt_at/i.test(q)) {
      const [fids, wid] = vals;
      return state.folders.filter((f) => f.workspace_id === Number(wid) && (Array.isArray(fids) ? fids : []).includes(f.id)).map((f) => {
        const active = state.items.filter((it) => it.workspace_id === Number(wid) && it.folder_id === f.id && it.is_active);
        const dates = active.map((it) => it.newborn_next_hunt_at).filter(Boolean).sort();
        return {
          folder_id: f.id, newborn_crawl_enabled: f.newborn_crawl_enabled, newborn_cadence_days: f.newborn_cadence_days,
          default_newborn_cadence_days: 10, min_next_hunt_at: dates[0] || null, active_items_count: active.length
        };
      });
    }
    if (/UPDATE keyword_folders kf[\s\S]*newborn_next_hunt_at/i.test(q)) {
      const wid = Number(vals[1]);
      for (const u of unwrapJsonb(vals[0])) {
        const f = state.folders.find((x) => x.workspace_id === wid && x.id === u.folder_id);
        if (f) { if (u.last_hunted_at) f.newborn_last_hunted_at = u.last_hunted_at; f.newborn_next_hunt_at = u.next_hunt_at; }
      }
      return [];
    }
    return [];
  });

  return { sql, state };
}

describe('PR #37 Item 1 — Newborn Scheduled Re-Hunt Cadence SSOT', () => {
  it('never mutates keyword_folders.newborn_next_hunt_at on dryRun or live scheduled dispatch and omits speculative next_hunt_at', async () => {
    const { sql, state } = createStatefulNewbornDb({
      folders: [{ id: 10, workspace_id: 1, name: 'Modern Camp', newborn_last_hunted_at: '2026-12-05T00:00:00.000Z', newborn_next_hunt_at: OVERDUE_ISO }],
      items: [{ id: 1, workspace_id: 1, folder_id: 10, keyword_id: 101, keyword: 'linen curtain', newborn_last_hunted_at: '2026-12-05T00:00:00.000Z', newborn_next_hunt_at: OVERDUE_ISO }]
    });

    const dryRes = await triggerDueNewbornRehunts(sql, { env: GH_ENV, dryRun: true, nowMs: DAY_1_MS });
    assert.deepEqual([dryRes.ok, dryRes.dispatched_count], [true, 1]);
    assert.equal(Object.hasOwn(dryRes.dispatched[0], 'next_hunt_at'), false, 'dryRun payload must not emit speculative next_hunt_at');
    assert.equal(state.folders[0].newborn_next_hunt_at, OVERDUE_ISO);

    await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
      const liveRes = await triggerDueNewbornRehunts(sql, { env: GH_ENV, nowMs: DAY_1_MS });
      assert.deepEqual([liveRes.ok, liveRes.dispatched_count, liveRes.error_count], [true, 1, 0]);
      assert.equal(Object.hasOwn(liveRes.dispatched[0], 'next_hunt_at'), false, 'live payload must not claim premature next_hunt_at');
      assert.equal(state.folders[0].newborn_next_hunt_at, OVERDUE_ISO, 'folder cadence must remain untouched until post-commit consolidation');
      assert.equal(state.items[0].newborn_next_hunt_at, OVERDUE_ISO, 'item cadence must remain untouched until post-commit consolidation');
      assert.equal(sql.calls.some((c) => /UPDATE keyword_folders/i.test(c.sql)), false, 'zero UPDATE keyword_folders during dispatch');
      assert.equal(sql.calls.some((c) => /UPDATE keyword_folder_items/i.test(c.sql)), false, 'zero UPDATE keyword_folder_items during dispatch');
    });
  });

  it('keeps legacy folders (kfi.newborn_next_hunt_at IS NULL) recoverable after failed, dispatch-failed, or cancelled runs (zero 10-19d skip)', async () => {
    // 2a. Legacy folder failing during consolidation -> blocked same-day, recovered Day 2 (+1d, NOT +10..19d)
    const { sql, state } = createStatefulNewbornDb({
      folders: [{ id: 11, workspace_id: 1, name: 'Legacy Camp', newborn_last_hunted_at: '2026-12-05T00:00:00.000Z', newborn_next_hunt_at: OVERDUE_ISO }],
      items: [{ id: 1, workspace_id: 1, folder_id: 11, keyword_id: 201, keyword: 'oak bench', newborn_last_hunted_at: null, newborn_next_hunt_at: null }]
    });

    await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
      const d1 = await triggerDueNewbornRehunts(sql, { env: GH_ENV, nowMs: DAY_1_MS });
      assert.equal(d1.dispatched_count, 1);
      assert.equal(state.folders[0].newborn_next_hunt_at, OVERDUE_ISO);

      const cons = await consolidateNewbornDbRun(sql, { runId: d1.dispatched[0].run_id, requestedWid: 1, nowMs: DAY_1_MS + 600_000, env: {} });
      assert.equal(cons.consolidatedRun.status, 'failed');
      assert.equal(state.folders[0].newborn_next_hunt_at, OVERDUE_ISO, 'failed consolidation must leave legacy folder overdue');

      state.clockMs = DAY_1_LATER_MS;
      const sameDay = await triggerDueNewbornRehunts(sql, { env: GH_ENV, nowMs: DAY_1_LATER_MS });
      assert.deepEqual([sameDay.due_folders_found, sameDay.dispatched_count], [0, 0]);

      state.clockMs = DAY_2_MS;
      const nextDay = await triggerDueNewbornRehunts(sql, { env: GH_ENV, nowMs: DAY_2_MS });
      assert.deepEqual([nextDay.due_folders_found, nextDay.dispatched_count, nextDay.dispatched[0].folder_id], [1, 1, 11]);
    });

    // 2b. Legacy folder whose dispatched run is cancelled -> immediately recoverable on next trigger
    const cancelledDb = createStatefulNewbornDb({
      folders: [{ id: 12, workspace_id: 2, name: 'Legacy Cancelled', newborn_last_hunted_at: '2026-12-05T00:00:00.000Z', newborn_next_hunt_at: OVERDUE_ISO }],
      items: [{ id: 2, workspace_id: 2, folder_id: 12, keyword_id: 202, keyword: 'ceramic vase', newborn_last_hunted_at: null, newborn_next_hunt_at: null }]
    });
    await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
      const first = await triggerDueNewbornRehunts(cancelledDb.sql, { workspaceId: 2, env: GH_ENV, nowMs: DAY_1_MS });
      assert.equal(first.dispatched_count, 1);
      const cancelRes = await cancelNewbornRun(cancelledDb.sql, first.dispatched[0].run_id, { workspaceId: 2, env: GH_ENV });
      assert.deepEqual([cancelRes.ok, cancelRes.cancelled, cancelRes.status], [true, true, 'cancelled']);
      assert.equal(cancelledDb.state.folders[0].newborn_next_hunt_at, OVERDUE_ISO);

      const retry = await triggerDueNewbornRehunts(cancelledDb.sql, { workspaceId: 2, env: GH_ENV, nowMs: DAY_1_LATER_MS });
      assert.deepEqual([retry.dispatched_count, retry.dispatched[0].folder_id], [1, 12]);
    });

    // 2c. GitHub dispatch 502 failure -> marks run failed, zero premature folder mutation, recovers Day 2
    const ghFailDb = createStatefulNewbornDb({
      folders: [{ id: 13, workspace_id: 3, name: 'GH Dispatch Fail', newborn_last_hunted_at: '2026-12-05T00:00:00.000Z', newborn_next_hunt_at: OVERDUE_ISO }],
      items: [{ id: 3, workspace_id: 3, folder_id: 13, keyword_id: 203, keyword: 'rattan lamp', newborn_last_hunted_at: null, newborn_next_hunt_at: null }]
    });
    await withMockedGlobalFetch(async () => new Response('Bad Gateway', { status: 502 }), async () => {
      const failRes = await triggerDueNewbornRehunts(ghFailDb.sql, { workspaceId: 3, env: GH_ENV, nowMs: DAY_1_MS });
      assert.deepEqual([failRes.ok, failRes.dispatched_count, failRes.error_count], [false, 0, 1]);
      assert.equal(ghFailDb.state.folders[0].newborn_next_hunt_at, OVERDUE_ISO);
      assert.equal(ghFailDb.state.runs[0].status, 'failed');
    });
    ghFailDb.state.clockMs = DAY_2_MS;
    await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
      const recovered = await triggerDueNewbornRehunts(ghFailDb.sql, { workspaceId: 3, env: GH_ENV, nowMs: DAY_2_MS });
      assert.deepEqual([recovered.ok, recovered.dispatched_count, recovered.dispatched[0].folder_id], [true, 1, 13]);
    });
  });

  it('prevents UI/DB split-brain on modern folders and delegates sole post-commit cadence writing to advanceNewbornCadenceAfterRun', async () => {
    const { sql, state } = createStatefulNewbornDb({
      folders: [{ id: 20, workspace_id: 1, name: 'Modern Relaxed', newborn_cadence_days: 10, newborn_last_hunted_at: '2026-12-05T00:00:00.000Z', newborn_next_hunt_at: OVERDUE_ISO }],
      items: [{ id: 10, workspace_id: 1, folder_id: 20, keyword_id: 301, keyword: 'linen throw', newborn_last_hunted_at: '2026-12-05T00:00:00.000Z', newborn_next_hunt_at: OVERDUE_ISO, newborn_empty_cycles: 1 }]
    });

    await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
      const d1 = await triggerDueNewbornRehunts(sql, { env: GH_ENV, nowMs: DAY_1_MS });
      assert.equal(d1.dispatched_count, 1);
      // Zero UI/DB split-brain while queued OR after cancellation
      assert.equal(state.folders[0].newborn_next_hunt_at, state.items[0].newborn_next_hunt_at);
      assert.equal(state.folders[0].newborn_next_hunt_at, OVERDUE_ISO);

      await cancelNewbornRun(sql, d1.dispatched[0].run_id, { workspaceId: 1, env: GH_ENV });
      assert.equal(state.folders[0].newborn_next_hunt_at, OVERDUE_ISO);
      assert.equal(state.items[0].newborn_next_hunt_at, OVERDUE_ISO);

      // Re-dispatch and complete with 0 net-new pins -> consolidator advances BOTH kfi and kf coherently to 30d staggered date
      const d2 = await triggerDueNewbornRehunts(sql, { env: GH_ENV, nowMs: DAY_1_LATER_MS });
      assert.equal(d2.dispatched_count, 1);
      const run = state.runs[state.runs.length - 1];
      run.shards_total = 1;
      run.shards_completed = 1;
      run.telemetry = { shards: { '0': { status: 'completed', scrolled_pins: 10, net_new_pins: 0 } } };

      const consNowMs = DAY_1_LATER_MS + 900_000;
      const cons = await consolidateNewbornDbRun(sql, { runId: run.id, requestedWid: 1, nowMs: consNowMs, env: {} });
      assert.equal(cons.consolidatedRun.status, 'completed');

      const expectedRelaxedIso = computeNextNewbornRehuntAt({ cadenceDays: 10, emptyCycles: 2, fromDate: new Date(consNowMs), staggerKey: 20 });
      assert.equal(state.items[0].newborn_empty_cycles, 2);
      assert.equal(state.items[0].newborn_next_hunt_at, expectedRelaxedIso);
      assert.equal(state.folders[0].newborn_next_hunt_at, expectedRelaxedIso, 'folder and item cadence must advance coherently post-commit');
      assert.equal(state.folders[0].newborn_last_hunted_at, new Date(consNowMs).toISOString());

      state.clockMs = DAY_2_MS;
      const nextDay = await triggerDueNewbornRehunts(sql, { env: GH_ENV, nowMs: DAY_2_MS });
      assert.deepEqual([nextDay.due_folders_found, nextDay.dispatched_count], [0, 0]);
    });
  });

  it('prevents double-dispatch via newborn_runs SSOT lease (sequential active guard, concurrent advisory-lock dedup, and stale reaping)', async () => {
    // 4a. Sequential repeat trigger while active run is queued within 6h
    const seqDb = createStatefulNewbornDb({
      folders: [{ id: 30, workspace_id: 4, name: 'Dedup Camp', newborn_next_hunt_at: OVERDUE_ISO }],
      items: [{ id: 30, workspace_id: 4, folder_id: 30, keyword_id: 401, keyword: 'boucle chair', newborn_next_hunt_at: OVERDUE_ISO }]
    });
    let ghCalls = 0;
    await withMockedGlobalFetch(async () => { ghCalls += 1; return new Response(null, { status: 204 }); }, async () => {
      const r1 = await triggerDueNewbornRehunts(seqDb.sql, { workspaceId: 4, env: GH_ENV, nowMs: DAY_1_MS });
      const r2 = await triggerDueNewbornRehunts(seqDb.sql, { workspaceId: 4, env: GH_ENV, nowMs: DAY_1_MS + 60_000 });
      assert.deepEqual([r1.dispatched_count, r2.dispatched_count, ghCalls], [1, 0, 1]);
      assert.deepEqual(r2.active_rehunt_workspaces, [4]);
      assert.equal(seqDb.state.folders[0].newborn_next_hunt_at, OVERDUE_ISO);
    });

    // 4b. Concurrent race bypassing SQL pre-filter -> transactional pg_advisory_xact_lock + 6h dedup
    const raceDb = createStatefulNewbornDb({
      folders: [{ id: 31, workspace_id: 5, name: 'Race Camp', newborn_next_hunt_at: OVERDUE_ISO }],
      items: [{ id: 31, workspace_id: 5, folder_id: 31, keyword_id: 402, keyword: 'walnut shelf', newborn_next_hunt_at: OVERDUE_ISO }],
      bypassDuePreFilter: true
    });
    let raceGhCalls = 0;
    await withMockedGlobalFetch(async () => { raceGhCalls += 1; return new Response(null, { status: 204 }); }, async () => {
      const first = await triggerDueNewbornRehunts(raceDb.sql, { workspaceId: 5, env: GH_ENV, nowMs: DAY_1_MS });
      const second = await triggerDueNewbornRehunts(raceDb.sql, { workspaceId: 5, env: GH_ENV, nowMs: DAY_1_MS + 10_000 });
      assert.deepEqual([first.dispatched_count, second.dispatched_count, raceGhCalls], [1, 0, 1]);
      assert.ok(second.skipped.some((s) => s.folder_id === 31 && s.reason === 'workspace_rehunt_active'));
      assert.ok(raceDb.state.advisoryLocks.includes('newborn_fleet_ws:5'));
    });

    // 4c. Stale queued run (>30m) gets reaped to failed -> overdue legacy folder stays untouched and recovers on Day 2
    const staleDb = createStatefulNewbornDb({
      folders: [{ id: 32, workspace_id: 6, name: 'Stale Camp', newborn_last_hunted_at: '2026-12-05T00:00:00.000Z', newborn_next_hunt_at: OVERDUE_ISO }],
      items: [{ id: 32, workspace_id: 6, folder_id: 32, keyword_id: 403, keyword: 'brass sconce', newborn_last_hunted_at: null, newborn_next_hunt_at: null }],
      runs: [{ id: 499, workspace_id: 6, folder_id: 32, run_type: 'scheduled_rehunt', status: 'queued', execution_mode: 'fleet', started_at: '2026-12-18T00:10:00.000Z' }]
    });
    await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
      const reaped = await triggerDueNewbornRehunts(staleDb.sql, { workspaceId: 6, env: GH_ENV, nowMs: DAY_1_MS });
      assert.deepEqual([reaped.reaped_stale_runs, reaped.dispatched_count, staleDb.state.runs[0].status], [1, 0, 'failed']);
      assert.equal(staleDb.state.folders[0].newborn_next_hunt_at, OVERDUE_ISO);

      staleDb.state.clockMs = DAY_2_MS;
      const recovered = await triggerDueNewbornRehunts(staleDb.sql, { workspaceId: 6, env: GH_ENV, nowMs: DAY_2_MS });
      assert.deepEqual([recovered.dispatched_count, recovered.dispatched[0].folder_id], [1, 32]);
    });
  });
});

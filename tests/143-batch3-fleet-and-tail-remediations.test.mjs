/**
 * tests/143-batch3-fleet-and-tail-remediations.test.mjs
 *
 * Behavioral regression locks for Batch 3 independent red-team remediations (0 node:fs, LF-only):
 *  1. P1-3: `newborn-fleet-dispatch.mjs` + `newborn-fleet-dispatch-tasks.mjs` thread `cookiePoolSummary`
 *     into `planNewbornFleetShards()` so `mode=auto_cycle` / `mode=discovery` honor Zone-A `K * M` caps
 *     (`[1..6]`, legacy `M=0`/`M=20` -> `4`) while preserving Pure Guest (`guest_only_discovery`, `K=0`) `20/20` scaling.
 *  2. P2-1a: `newborn-hunter.yml` Stage 2 `consolidate` advances `rehunt_chain` on Stage-0 `task_count == '0'`
 *     skips (excluding `skip_reason == 'run_cancelled'`) while keeping workflow hygiene strictly green.
 *  3. P2-1b: Single-workspace `runOvernightTailDrain({ workspaceId: 2 })` persists `overnight_scope_all: false`,
 *     forwards `global_handoff: false` in `triggerScheduledRehuntChain`, and keeps `rehunt_chain` isolated to WS2.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  AUTH_MAX_SHARDS_PER_COOKIE_BOUNDS,
  DEFAULT_AUTH_MAX_SHARDS_PER_COOKIE,
  assertWorkspaceSettingsPatchBounds,
  normalizeAuthMaxShardsPerCookie
} from '../src/modules/workspaces/settings-helpers.mjs';
import { runOvernightTailDrain } from '../src/routes/overnight-routes.mjs';
import { runNewbornFleetDispatch } from '../scripts/lib/newborn-fleet-dispatch.mjs';
import { consolidateNewbornDbRun } from '../scripts/lib/newborn-fleet-consolidate-helpers.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  loadWorkflowText,
  withMockedGlobalFetch,
  okJson
} from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const AUTH_HDR = (wid = 1) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json'
});

describe('143.1 [P1-3] Newborn Stage-0 cookiePoolSummary Pass-Through (auto_cycle/discovery K*M Cap)', () => {
  it('enforces Zone-A K*M [1..6] cap on auto_cycle/discovery (legacy M=0/20 -> 4), preserves 20/20 on Pure Guest/K=0, and rejects 0/7 PATCH bounds', async () => {
    const twentyKeywords = Array.from({ length: 20 }, (_, i) => `boho vase ${i + 1}`);
    const makeDispatchSql = ({ healthyCookies, maxPerCookie, guestOnly = false }) => createMockSql((q) => {
      if (/SELECT id FROM workspaces/i.test(q)) return [{ id: 1 }];
      if (/FROM workspace_settings/i.test(q)) {
        return [{
          workspace_id: 1,
          guest_only_discovery: guestOnly,
          auth_max_concurrent_shards_per_cookie: maxPerCookie,
          extraction_targets: {
            search: { enabled: true, target_pins: 500 },
            boards: { enabled: true, max_boards_per_keyword: 5, target_pins_per_board: 100 },
            idea_page: { enabled: true, target_pins: 250 },
            home_feed: { enabled: false, target_pins: 250 }
          },
          pin_graph_rules: {}
        }];
      }
      if (/FROM workspace_cookie_pool/i.test(q)) {
        return Array.from({ length: healthyCookies }, (_, i) => ({
          id: i + 1, workspace_id: 1, is_enabled: true, cookie_health: 'valid', auth_cooldown_until: null
        }));
      }
      return [];
    });

    const baseArgs = { targetMode: 'discovery', workspaceId: 1, seedQueries: twentyKeywords, seedBoards: [], seedPinIds: [], shards: null };
    const env = { TRIGGER_SOURCE: 'overnight_tail' };

    const capped = await runNewbornFleetDispatch({
      sql: makeDispatchSql({ healthyCookies: 1, maxPerCookie: 4, guestOnly: false }),
      parsedArgs: baseArgs,
      env
    });
    assert.equal(capped.taskCount, 4, 'K=1, M=4 must cap Stage-0 discovery/auto_cycle to 4 shards (not 20)');

    const twoCookies = await runNewbornFleetDispatch({
      sql: makeDispatchSql({ healthyCookies: 2, maxPerCookie: 3, guestOnly: false }),
      parsedArgs: baseArgs,
      env
    });
    assert.equal(twoCookies.taskCount, 6, 'K=2, M=3 must cap Stage-0 discovery/auto_cycle to 6 shards');

    const pureGuest = await runNewbornFleetDispatch({
      sql: makeDispatchSql({ healthyCookies: 1, maxPerCookie: 4, guestOnly: true }),
      parsedArgs: baseArgs,
      env
    });
    const zeroK = await runNewbornFleetDispatch({
      sql: makeDispatchSql({ healthyCookies: 0, maxPerCookie: 4, guestOnly: false }),
      parsedArgs: baseArgs,
      env
    });
    const legacyZeroM = await runNewbornFleetDispatch({
      sql: makeDispatchSql({ healthyCookies: 1, maxPerCookie: 0, guestOnly: false }),
      parsedArgs: baseArgs,
      env
    });
    const legacyOverM = await runNewbornFleetDispatch({
      sql: makeDispatchSql({ healthyCookies: 1, maxPerCookie: 20, guestOnly: false }),
      parsedArgs: baseArgs,
      env
    });
    const maxSafeM = await runNewbornFleetDispatch({
      sql: makeDispatchSql({ healthyCookies: 1, maxPerCookie: 6, guestOnly: false }),
      parsedArgs: baseArgs,
      env
    });
    assert.deepEqual([pureGuest.taskCount, zeroK.taskCount, legacyZeroM.taskCount, legacyOverM.taskCount, maxSafeM.taskCount], [16, 16, 2, 16, 6]);

    // Backend NULL | [1..20] SSOT normalizer & strict HTTP 400 PATCH bounds
    assert.deepEqual(AUTH_MAX_SHARDS_PER_COOKIE_BOUNDS, [1, 20]);
    assert.strictEqual(DEFAULT_AUTH_MAX_SHARDS_PER_COOKIE, null);
    assert.strictEqual(normalizeAuthMaxShardsPerCookie(null), null);
    assert.doesNotThrow(() => assertWorkspaceSettingsPatchBounds({ auth_max_concurrent_shards_per_cookie: null }));
    for (const v of [1, 2, 4, 6, 8, 12, 20]) {
      assert.equal(normalizeAuthMaxShardsPerCookie(v), v);
      assert.doesNotThrow(() => assertWorkspaceSettingsPatchBounds({ auth_max_concurrent_shards_per_cookie: v }));
    }
    for (const bad of [undefined, '', true, false, Number.NaN, 0, -2, 21, '0', '21']) {
      assert.strictEqual(normalizeAuthMaxShardsPerCookie(bad), null, `normalizeAuthMaxShardsPerCookie(${String(bad)}) must fall back to null (Auto Adaptive)`);
    }
    assert.equal(normalizeAuthMaxShardsPerCookie(0, 3), 3);
    assert.strictEqual(normalizeAuthMaxShardsPerCookie(null, 3), null);
    assert.strictEqual(normalizeAuthMaxShardsPerCookie(undefined, 21), null);
    for (const badPatch of [0, -1, 21, '0', '21', 2.5, '', true]) {
      assert.throws(
        () => assertWorkspaceSettingsPatchBounds({ auth_max_concurrent_shards_per_cookie: badPatch }),
        (err) => err?.status === 400 && /between 1 and 20/i.test(err?.message || '')
      );
    }
  });
});

describe('143.2 [P2-1] Stage 7 Overnight Tail Skip-Chain Advance & Single-Workspace Scope Isolation', () => {
  it('wires Step 4b Stage-0 skip rehunt_chain advance in newborn-hunter.yml while preserving 10/27/27 workflow hygiene', async () => {
    const nbYml = await loadWorkflowText('newborn-hunter.yml');
    assert.match(nbYml, /4b\. Advance Scheduled Re-Hunt Chain on Stage-0 Skip/);
    assert.match(nbYml, /needs\.dispatch\.outputs\.task_count == '0' && inputs\.concurrency_scope == 'scheduled_rehunt' && needs\.dispatch\.outputs\.skip_reason != 'run_cancelled'/);
    assert.match(nbYml, /endpoint:\s*'\/api\/newborn\/scheduled-rehunt\/trigger\?source=rehunt_chain'/);

    const hygiene = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.equal(hygiene.ok, true);
    assert.deepEqual([hygiene.workflowCount, hygiene.dbJobCount, hygiene.setupActionCount], [10, 27, 27]);
  });

  it('persists overnight_scope_all=false for single-workspace tail drain and keeps rehunt_chain isolated to that workspace', async () => {
    let insertedTelemetry = null;
    const singleWsSql = createMockSql((q, params) => {
      if (/due_keywords[\s\S]*FROM keyword_folders kf/i.test(q)) {
        return [{ folder_id: 22, workspace_id: 2, folder_name: 'WS2 Camp', newborn_crawl_enabled: true, newborn_cadence_days: 10, ws_default_cadence_days: 10, metadata: {}, due_keywords: ['linen lamp'] }];
      }
      if (/FROM keyword_folders\b/i.test(q)) return [{ id: 22, workspace_id: 2, name: 'WS2 Camp', newborn_crawl_enabled: true, metadata: {} }];
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 2, guest_only_discovery: false, extraction_targets: {}, pin_graph_rules: {} }];
      if (/INSERT INTO newborn_runs/i.test(q)) {
        for (const p of params) {
          const unwrapped = p && typeof p === 'object' && 'value' in p ? p.value : p;
          const obj = typeof unwrapped === 'string' ? (() => { try { return JSON.parse(unwrapped); } catch { return null; } })() : unwrapped;
          if (obj && typeof obj === 'object' && 'shards' in obj && 'funnel' in obj) insertedTelemetry = obj;
        }
        return [{ id: 960, workspace_id: 2, status: 'queued', shards_total: 4 }];
      }
      return [];
    });

    await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
      const res = await runOvernightTailDrain(singleWsSql, {
        workspaceId: 2,
        env: { GITHUB_PAT: 'pat_test', GITHUB_REPOSITORY: 'owner/repo' },
        nowMs: Date.parse('2026-12-21T03:30:00Z')
      });
      assert.equal(res.stage, 'newborn_rehunt');
      assert.equal(insertedTelemetry?.overnight_scope_all, false, 'Single-workspace overnight tail must stamp overnight_scope_all: false');
    });

    // Consolidate forwards global_handoff: false when overnight_scope_all === false
    const postedChain = [];
    const consSql = createMockSql((q) => {
      if (/FROM newborn_runs/i.test(q) && /WHERE id =/i.test(q)) {
        return [{
          id: 960, workspace_id: 2, folder_id: 22, run_type: 'scheduled_rehunt',
          status: 'running', cancel_requested_at: null, shards_total: 1, shards_completed: 1, shards_failed: 0,
          selected_keywords: ['linen lamp'], seed_queries: ['linen lamp'], surfaces_used: ['pin_serp_capsules'],
          telemetry: { overnight_scope_all: false, shards: { '0': { status: 'completed', scrolled_pins: 5 } } }
        }];
      }
      if (/FROM newborn_run_candidates/i.test(q)) return [{ verified_winners: 0, golden_pins_count: 0, db_net_new_pins: 0 }];
      if (/FROM newborn_run_work_items/i.test(q)) return [{ total_work_items: 1, pending_work_items: 0, completed_work_items: 1, completed_keywords: ['linen lamp'] }];
      return [];
    });
    await consolidateNewbornDbRun(consSql, {
      runId: 960, requestedWid: 2, nowMs: Date.parse('2026-12-21T03:45:00Z'),
      env: { APP_PUBLIC_URL: 'https://pae.example.test', API_SECRET_KEY: TEST_API_KEY },
      fetchImpl: async (url, init) => {
        postedChain.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
        return okJson({ success: true });
      }
    });
    assert.equal(postedChain.length, 1);
    assert.deepEqual(postedChain[0].body, { workspace_id: 2, source: 'rehunt_chain', global_handoff: false });

    // HTTP POST /api/newborn/scheduled-rehunt/trigger?source=rehunt_chain honors global_handoff: false (never drains WS1!)
    const ws1OnlyDueSql = createMockSql((q, params) => {
      if (/FROM workspaces/i.test(q)) return [{ id: 1, name: 'WS1', slug: 'ws1', is_default: true }, { id: 2, name: 'WS2', slug: 'ws2', is_default: false }];
      if (/due_keywords[\s\S]*FROM keyword_folders kf/i.test(q)) {
        return params.includes(2) ? [] : [{ folder_id: 11, workspace_id: 1, folder_name: 'WS1 Camp', newborn_crawl_enabled: true, newborn_cadence_days: 10, ws_default_cadence_days: 10, metadata: {}, due_keywords: ['oak lamp'] }];
      }
      return [];
    });
    const app = await createPooledTestApp({ sql: ws1OnlyDueSql, env: { GITHUB_PAT: 'pat_test', GITHUB_REPOSITORY: 'owner/repo' } });
    const origNow = Date.now;
    try {
      Date.now = () => Date.parse('2026-12-21T03:45:00Z');
      const scopedRes = await app.inject({
        method: 'POST',
        url: '/api/newborn/scheduled-rehunt/trigger?source=rehunt_chain',
        headers: AUTH_HDR(2),
        payload: JSON.stringify({ workspace_id: 2, source: 'rehunt_chain', global_handoff: false })
      });
      assert.equal(scopedRes.statusCode, 200, scopedRes.body);
      const body = scopedRes.json();
      assert.deepEqual([body.stage, body.dispatched_count, 'related_pins' in body], ['idle', 0, false]);
    } finally {
      Date.now = origNow;
      await app.close();
    }
  });
});

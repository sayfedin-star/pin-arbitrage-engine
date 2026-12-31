/**
 * tests/198-pr43-stage2-clean-split-and-retention.test.mjs
 *
 * PR #43 Stage 2 Clean Split & Retention Pruner Guard Behavioral Suite (`<= 490 NL`, 0 `node:fs`):
 *  1. Stage 2 Dispatch (`queryActiveCreatorsForDispatch` + `runCreatorFleetDispatch`):
 *     - Closes the hidden `workspace_creator_tracked_pins` (`wctp`) `auto_serp` / `auto_newborn` backdoor
 *     - Enforces `fci.tracking_mode = 'full_sweep'` on campaign branches (global, workspace, folder-scoped)
 *     - Preserves explicit `manual_filter` tracked pins on active non-paused campaigns & active unpaused Watchlist
 *     - Enforces `WS1 === WSN` workspace isolation, `removed_404`/`personal` exclusion & `0` wasted shards
 *  2. Stage 2 Worker Slicing (`resolveAssignedAccountIds` + `runMultiAccountBatchPhase2Slice`):
 *     - 1:1 SQL eligibility parity with dispatch across global, workspace, and folder-scoped sweeps
 *     - Preserves deterministic `MOD(row_idx, workerTotal)` and Option-A `% 20` `shardModSql` bucketing
 *     - Blocks hostile SQL table aliases fail-closed (`TypeError`)
 *  3. Creator Studio `tracked-pins-repo.mjs` & Nightly Board Gate (`creator-velocity-board-gate.mjs`):
 *     - Preserves `autoEnrollCreatorTrackedPinsBatch` symmetric `workspaceOwnsCreatorSql` & monotonic `manual_filter`
 *     - Verifies owner-locked nightly board gate excludes `metrics_only` and `wctp`-only creators
 *  4. Retention Pruner `full_sweep` Guard (`prunePinsDailyMetricsBatch`):
 *     - Guards BOTH `folder_competitor_items` -> `competitor_board_pins` branches (`workspaceId !== null` & `null`)
 *       with `fci.is_active = TRUE AND fci.tracking_mode = 'full_sweep'` while keeping `wctp` & orphan floors intact
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { runCreatorFleetDispatch } from '../scripts/creator-fleet.mjs';
import { queryActiveCreatorsForDispatch } from '../scripts/lib/creator-fleet-helpers.mjs';
import {
  stage2TrackedPinEligibilitySql,
  stage2FolderEligibilityJoinsSql,
  stage2FolderEligibilityWhereSql
} from '../scripts/lib/creator-velocity-context.mjs';
import { resolveAssignedAccountIds } from '../scripts/lib/creator-velocity-worker-slices.mjs';
import { runMultiAccountBatchPhase2Slice } from '../scripts/lib/creator-velocity-worker-slices-helpers.mjs';
import { syncPhase1ABoardsMetadataPass } from '../scripts/lib/creator-velocity-board-gate.mjs';
import {
  autoEnrollCreatorTrackedPinsBatch,
  enrollCreatorTrackedPinsByIds
} from '../src/modules/creators/tracked-pins-repo.mjs';
import { prunePinsDailyMetricsBatch } from '../src/modules/system/retention-pruner-pdm-queries.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

function assertStage2TrackedPinGuardSql(sqlText, { wctpAlias = 'wctp', cpAlias = 'cp', label = 'query' } = {}) {
  const fciBlockRe = new RegExp(
    `FROM\\s+folder_competitor_items\\s+fci_w\\s+JOIN\\s+keyword_folders\\s+kf_w\\s+` +
    `ON\\s+kf_w\\.id\\s*=\\s*fci_w\\.folder_id\\s+AND\\s+kf_w\\.workspace_id\\s*=\\s*fci_w\\.workspace_id\\s+` +
    `WHERE\\s+fci_w\\.workspace_id\\s*=\\s*${wctpAlias}\\.workspace_id\\s+` +
    `AND\\s+fci_w\\.competitor_id\\s*=\\s*${cpAlias}\\.id\\s+AND\\s+fci_w\\.is_active\\s*=\\s*TRUE\\s+` +
    `AND\\s*\\(COALESCE\\(kf_w\\.serp_crawl_enabled,\\s*TRUE\\)\\s*=\\s*TRUE[\\s\\S]*?velocity_tracking_enabled[\\s\\S]*?\\)\\s+` +
    `AND\\s*\\(${wctpAlias}\\.enrollment_source\\s*=\\s*'manual_filter'\\s+OR\\s+fci_w\\.tracking_mode\\s*=\\s*'full_sweep'\\)`,
    'i'
  );
  assert.match(sqlText, fciBlockRe, `${label}: wctp fci_w branch must join active kf_w and require manual_filter OR fci_w.tracking_mode = 'full_sweep'`);

  const wwBlockRe = new RegExp(
    `FROM\\s+workspace_watchlist\\s+ww_w\\s+LEFT\\s+JOIN\\s+workspace_settings\\s+ws_w\\s+ON\\s+ws_w\\.workspace_id\\s*=\\s*ww_w\\.workspace_id\\s+` +
    `WHERE\\s+ww_w\\.workspace_id\\s*=\\s*${wctpAlias}\\.workspace_id\\s+AND\\s+ww_w\\.entity_type\\s*=\\s*'creator'\\s+` +
    `AND\\s+ww_w\\.entity_key\\s*=\\s*${cpAlias}\\.username\\s+AND\\s+ww_w\\.is_paused\\s*=\\s*FALSE\\s+` +
    `AND\\s*\\([\\s\\S]*?ws_w\\.watchlist_daily_metrics_enabled[\\s\\S]*?ww_w\\.sweep_mode\\s*=\\s*'full_sweep'`,
    'i'
  );
  assert.match(sqlText, wwBlockRe, `${label}: wctp ww_w branch must enforce bare ww_w.is_paused = FALSE and watchlistCreatorActivePredicateSql`);
  assert.match(
    sqlText,
    new RegExp(`ww\\.workspace_id\\s*=\\s*${wctpAlias}\\.workspace_id[\\s\\S]*ww\\.entity_key\\s*=\\s*${cpAlias}\\.username[\\s\\S]*COALESCE\\(ww\\.is_paused,\\s*FALSE\\)\\s*=\\s*TRUE`, 'i'),
    `${label}: must preserve trackedCreatorPinWatchlistGuardSql paused guard`
  );
}

function assertStage2FolderEligibilitySql(sqlText, label) {
  assert.match(
    sqlText,
    /LEFT\s+JOIN\s+workspace_watchlist\s+ww_f\s+ON\s+ww_f\.workspace_id\s*=\s*fci\.workspace_id\s+AND\s+ww_f\.entity_type\s*=\s*'creator'\s+AND\s+ww_f\.entity_key\s*=\s*cp\.username\s+AND\s+ww_f\.is_paused\s*=\s*FALSE/i,
    `${label}: must LEFT JOIN active unpaused workspace_watchlist ww_f scoped to fci.workspace_id`
  );
  assert.match(
    sqlText,
    /LEFT\s+JOIN\s+LATERAL\s*\(\s*SELECT\s+1\s+AS\s+ok\s+FROM\s+workspace_creator_tracked_pins\s+wctp\s+WHERE\s+COALESCE\(fci\.tracking_mode,\s*''\)\s*<>\s*'full_sweep'\s+AND\s+wctp\.workspace_id\s*=\s*fci\.workspace_id\s+AND\s+wctp\.competitor_id\s*=\s*cp\.id\s+AND\s+wctp\.is_active\s*=\s*TRUE\s+AND\s+wctp\.enrollment_source\s*=\s*'manual_filter'/i,
    `${label}: must short-circuit LATERAL manual_filter wctp probe scoped to fci.workspace_id (never matching auto_serp/auto_newborn)`
  );
  assert.match(
    sqlText,
    /\(fci\.tracking_mode\s*=\s*'full_sweep'\s+OR\s+\(ww_f\.id\s+IS\s+NOT\s+NULL\s+AND\s+\([\s\S]*?ws_f\.watchlist_daily_metrics_enabled[\s\S]*?\)\)\s+OR\s+wctp_m\.ok\s+IS\s+NOT\s+NULL\)/i,
    `${label}: folder eligibility WHERE must accept strictly full_sweep, active watchlist, or manual_filter wctp`
  );
}

describe('198.1 Stage 2 Dispatch (queryActiveCreatorsForDispatch & runCreatorFleetDispatch) — Zero metrics_only Leakage', () => {
  it('enforces strict 3-branch Stage 2 selection across global and WS1===WS2 sweeps, closes wctp auto_serp/auto_newborn backdoor, and excludes removed_404 + personal', async () => {
    const capturedByScope = {};
    for (const [tag, workspaceId] of [['global', null], ['ws1', 1], ['ws2', 2]]) {
      const sql = createMockSql(() => []);
      await queryActiveCreatorsForDispatch(sql, { workspaceId, folderId: null });
      assert.equal(sql.calls.length, 1);
      const q = sql.calls[0].sql;
      capturedByScope[tag] = q;

      // Branch 1: active unpaused Watchlist creators with bare ww.is_paused = FALSE
      assert.match(
        q,
        /FROM\s+workspace_watchlist\s+ww\s+LEFT\s+JOIN\s+workspace_settings\s+ws\s+ON\s+ws\.workspace_id\s*=\s*ww\.workspace_id\s+WHERE\s+ww\.entity_type\s*=\s*'creator'[\s\S]*?ww\.is_paused\s*=\s*FALSE[\s\S]*?ww\.entity_key\s*=\s*cp\.username[\s\S]*?watchlist_daily_metrics_enabled/i,
        `${tag}: Branch 1 must select active unpaused workspace_watchlist creators`
      );
      // Branch 2: active campaign folder_competitor_items STRICTLY tracking_mode = 'full_sweep'
      assert.match(
        q,
        /FROM\s+folder_competitor_items\s+fci\s+JOIN\s+keyword_folders\s+kf\s+ON\s+kf\.id\s*=\s*fci\.folder_id\s+AND\s+kf\.workspace_id\s*=\s*fci\.workspace_id\s+WHERE\s+fci\.competitor_id\s*=\s*cp\.id\s+AND\s+fci\.is_active\s*=\s*TRUE\s+AND\s+fci\.tracking_mode\s*=\s*'full_sweep'/i,
        `${tag}: Branch 2 must require fci.tracking_mode = 'full_sweep' (blocking bare metrics_only campaign rows)`
      );
      // Branch 3: wctp strictly manual_filter OR owning active full_sweep campaign OR active unpaused Watchlist
      assertStage2TrackedPinGuardSql(q, { wctpAlias: 'wctp', cpAlias: 'cp', label: `dispatch:${tag}` });

      // Outer profile status guards: both removed_404 and personal excluded
      assert.match(q, /COALESCE\(cp\.profile_status,\s*'active'\)\s*<>\s*'removed_404'/i, `${tag}: must exclude removed_404`);
      assert.match(q, /COALESCE\(cp\.profile_status,\s*'active'\)\s*<>\s*'personal'/i, `${tag}: must exclude personal profiles`);

      if (workspaceId !== null) {
        assert.equal(sql.calls[0].values.includes(workspaceId), true, `${tag}: must bind workspaceId=${workspaceId}`);
      }
    }

    // Strict WS1 === WSN symmetry: identical SQL shape for WS1 and WS2
    assert.equal(capturedByScope.ws1, capturedByScope.ws2, 'WS1 and WS2 dispatch SQL must be byte-for-byte symmetric');
  });

  it('guards folder-scoped dispatch strictly against metrics_only leakage without widening to unrelated Watchlist creators and emits 0 shards when 0 creators qualify', async () => {
    const folderSql = createMockSql(() => []);
    await queryActiveCreatorsForDispatch(folderSql, { workspaceId: 2, folderId: 17 });
    const fq = folderSql.calls[0].sql;
    assert.match(fq, /fci\.folder_id\s*=\s*\$\d+/i);
    assert.equal(fq.includes('OR EXISTS ('), false, 'Folder-scoped dispatch must preserve zero OR EXISTS ( contract');
    assert.equal(folderSql.calls[0].values.includes(17), true);
    assert.equal(folderSql.calls[0].values.includes(2), true);
    assertStage2FolderEligibilitySql(fq, 'dispatch:folder17');

    // Prod shape proof: 1,462 metrics_only creators with only auto_serp pins -> queryActiveCreatorsForDispatch returns [] -> 0 wasted shards!
    const zeroEligibleSql = createMockSql((q) => {
      if (/FROM\s+public\.workspace_creator_tracked_pins\s+wctp/i.test(q)) return [{ active_tracked_pins: 1032 }];
      if (/active_watchlist_creators/i.test(q)) return [{ active_watchlist_creators: 0, paused_watchlist_creators: 0, full_sweep_due_creators: 0 }];
      if (/campaign_full_sweep_due/i.test(q)) return [{ campaign_full_sweep_due: 0 }];
      return [];
    });
    const dispatchRes = await runCreatorFleetDispatch({
      sql: zeroEligibleSql,
      env: { TARGET_ACCOUNT: 'all', WORKSPACE_ID: '1' },
      pruneDeadZeroOneCreatorsFn: async () => ({ deleted_count: 0 })
    });
    assert.deepEqual(
      [dispatchRes.mode, dispatchRes.taskCount, dispatchRes.matrixTasks.length, dispatchRes.activeTrackedPinsCount],
      ['creator_sweep', 0, 0, 1032],
      'Zero Stage-2-eligible creators must emit strictly 0 shards even when 1,032 auto_serp wctp rows exist'
    );
  });
});

describe('198.2 Stage 2 Worker Slicing (resolveAssignedAccountIds) & Mode C Phase-2 (runMultiAccountBatchPhase2Slice)', () => {
  it('enforces 1:1 Stage 2 clean-split parity across global, WS1===WS2, and folder-scoped worker slicing with deterministic modulo partitioning', async () => {
    const sliceQueries = {};
    for (const [tag, workspaceIdInput] of [['global', null], ['ws1', 1], ['ws2', 2]]) {
      const sql = createMockSql(() => [{ id: 101 }, { id: 205 }]);
      const ids = await resolveAssignedAccountIds(sql, {
        mode: 'creator_sweep',
        folderIdInput: null,
        workspaceIdInput,
        accountIdsInput: [],
        allAccountIdsInput: [],
        hasExplicitAccountIdsEnv: false,
        workerIndex: 3,
        workerTotal: 20
      });
      assert.deepEqual(ids, [101, 205]);
      const q = sql.calls[0].sql;
      sliceQueries[tag] = q;

      assert.match(q, /WITH\s+candidate_creator_ids\s+AS/i);
      // Branch 2: campaign fci strictly tracking_mode = 'full_sweep'
      assert.match(
        q,
        /SELECT\s+fci\.competitor_id\s+AS\s+id\s+FROM\s+folder_competitor_items\s+fci\s+JOIN\s+keyword_folders\s+kf\s+ON\s+kf\.id\s*=\s*fci\.folder_id\s+AND\s+kf\.workspace_id\s*=\s*fci\.workspace_id\s+WHERE\s+fci\.is_active\s*=\s*TRUE\s+AND\s+fci\.tracking_mode\s*=\s*'full_sweep'/i,
        `${tag}: worker slice Branch 2 must require fci.tracking_mode = 'full_sweep'`
      );
      // Branch 3: wctp eligibility SSOT with cp_t alias
      assertStage2TrackedPinGuardSql(q, { wctpAlias: 'wctp', cpAlias: 'cp_t', label: `slice:${tag}` });
      // Deterministic worker modulo partitioning & status guards
      assert.match(q, /ROW_NUMBER\(\)\s+OVER\s*\(ORDER\s+BY\s+cp\.id\s+ASC\)/i);
      assert.match(q, /WHERE\s+MOD\(row_idx,\s*\$\d+\)\s*=\s*\$\d+/i);
      assert.equal(sql.calls[0].values[sql.calls[0].values.length - 2], 20);
      assert.equal(sql.calls[0].values[sql.calls[0].values.length - 1], 3);
      assert.match(q, /removed_404/i);
      assert.match(q, /'personal'/i);

      if (workspaceIdInput !== null) {
        assert.match(q, /AND\s+ww\.workspace_id\s*=\s*\$/i);
        assert.match(q, /AND\s+fci\.workspace_id\s*=\s*\$/i);
        assert.match(q, /AND\s+wctp\.workspace_id\s*=\s*\$/i);
      }
    }
    assert.equal(sliceQueries.ws1, sliceQueries.ws2, 'WS1 and WS2 worker slice SQL must be byte-for-byte symmetric');

    // Folder-scoped worker slice parity
    const folderSliceSql = createMockSql(() => [{ id: 77 }]);
    const folderIds = await resolveAssignedAccountIds(folderSliceSql, {
      mode: 'creator_sweep',
      folderIdInput: 17,
      workspaceIdInput: 2,
      accountIdsInput: [],
      allAccountIdsInput: [],
      hasExplicitAccountIdsEnv: false,
      workerIndex: 1,
      workerTotal: 4
    });
    assert.deepEqual(folderIds, [77]);
    const fsq = folderSliceSql.calls[0].sql;
    assertStage2FolderEligibilitySql(fsq, 'slice:folder17');
    assert.match(fsq, /WHERE\s+MOD\(row_idx,\s*\$\d+\)\s*=\s*\$\d+/i);
    assert.deepEqual(folderSliceSql.calls[0].values, [17, 2, 2, 4, 1]);
  });

  it('guards Mode C runMultiAccountBatchPhase2Slice with stage2TrackedPinEligibilitySql, preserves mod-20 sharding & rejects hostile aliases', async () => {
    // 20-worker exact % 20 bucket
    const sql20 = createMockSql(() => []);
    await runMultiAccountBatchPhase2Slice(sql20, [11, 22], {
      workerIndex: 7, workerTotal: 20, workspaceIdInput: 2, phase2FreshHours: 18
    });
    const call20 = sql20.calls.find((c) => /candidate_tracked/i.test(c.sql));
    assert.ok(call20, '20-worker Mode C Phase 2 must execute candidate_tracked query');
    const q20 = call20.sql;
    assertStage2TrackedPinGuardSql(q20, { wctpAlias: 'wctp', cpAlias: 'cp', label: 'modeC:phase2:20' });
    assert.match(q20, /\(ABS\(hashtext\(wctp\.pin_id::text\)::bigint\)\s*%\s*20\)\s*=\s*\$/i, '20-worker Mode C Phase 2 must hit exact % 20 bucket');
    assert.match(q20, /removed_404/i);
    assert.match(q20, /'personal'/i);

    // 4-worker dynamic % 20 = ANY(buckets::bigint[]) bucket array parity
    const sql4 = createMockSql(() => []);
    await runMultiAccountBatchPhase2Slice(sql4, [11, 22], {
      workerIndex: 1, workerTotal: 4, workspaceIdInput: 1, phase2FreshHours: 18
    });
    const call4 = sql4.calls.find((c) => /candidate_tracked/i.test(c.sql));
    assert.ok(call4, '4-worker Mode C Phase 2 must execute candidate_tracked query');
    const q4 = call4.sql;
    assertStage2TrackedPinGuardSql(q4, { wctpAlias: 'wctp', cpAlias: 'cp', label: 'modeC:phase2:4' });
    assert.match(q4, /\(ABS\(hashtext\(wctp\.pin_id::text\)::bigint\)\s*%\s*20\)\s*=\s*ANY\(/i, '4-worker Mode C Phase 2 must use Option-A % 20 bucket array');
    assert.ok(call4.values.some((v) => Array.isArray(v) && v.join(',') === '1,5,9,13,17'));

    // Live postgres.js dual-shape `sql.unsafe` compatibility check
    const unsafeCalls = [];
    const dualSql = createMockSql(() => []);
    dualSql.unsafe = (raw) => {
      unsafeCalls.push(raw);
      return { __isSqlFragment: true, text: raw, values: [] };
    };
    await dualSql`SELECT 1 WHERE ${stage2TrackedPinEligibilitySql(dualSql, { wctpAlias: 'wctp', cpAlias: 'cp' })}`;
    await dualSql`SELECT 1 FROM folder_competitor_items fci ${stage2FolderEligibilityJoinsSql(dualSql, { fciAlias: 'fci', cpAlias: 'cp' })} WHERE ${stage2FolderEligibilityWhereSql(dualSql, { fciAlias: 'fci' })}`;
    assert.ok(unsafeCalls.includes('wctp.enrollment_source'), 'Dual-shape helper must emit raw column fragments via sql.unsafe when present');
    assert.ok(unsafeCalls.includes('fci.tracking_mode'));

    // Hostile alias injection rejected fail-closed
    for (const badAlias of ['wctp; DROP TABLE competitor_profiles;--', '1bad', 'cp.id', '']) {
      assert.throws(() => stage2TrackedPinEligibilitySql(sql20, { wctpAlias: badAlias }), TypeError);
      assert.throws(() => stage2TrackedPinEligibilitySql(sql20, { cpAlias: badAlias }), TypeError);
      assert.throws(() => stage2FolderEligibilityJoinsSql(sql20, { fciAlias: badAlias }), TypeError);
      assert.throws(() => stage2FolderEligibilityWhereSql(sql20, { fciAlias: badAlias }), TypeError);
    }
  });
});

describe('198.3 Creator Studio Tracked-Pins Monotonic Source & Nightly Board Gate Continuity', () => {
  it('preserves autoEnrollCreatorTrackedPinsBatch symmetric WS1===WS2 UX while guaranteeing manual_filter is monotonic and never downgraded', async () => {
    for (const wid of [1, 2]) {
      const sql = createMockSql((q) => {
        if (/SELECT\s+cp\.id,\s*cp\.username\s+AS\s+username_lower/i.test(q)) return [{ id: 50, username_lower: 'metrics_chef' }];
        if (/INSERT\s+INTO\s+public\.workspace_creator_tracked_pins/i.test(q)) return [{ competitor_id: 50, pin_id: '88800000000001' }];
        return [];
      });
      const res = await autoEnrollCreatorTrackedPinsBatch(sql, {
        workspaceId: wid,
        enrollmentSource: 'auto_serp',
        sourceFolderId: 12,
        items: [{ pin_id: '88800000000001', creator_username: 'metrics_chef' }]
      });
      assert.equal(res.enrolled_count, 1);
      const ins = sql.calls.find((c) => /INSERT\s+INTO\s+public\.workspace_creator_tracked_pins/i.test(c.sql));
      assert.ok(ins);
      assert.match(
        ins.sql,
        /WHEN\s+public\.workspace_creator_tracked_pins\.enrollment_source\s*=\s*'manual_filter'\s+THEN\s+'manual_filter'/i,
        `WS${wid}: auto_serp must never downgrade manual_filter enrollment_source`
      );
      assert.match(ins.sql, /folder_competitor_items\s+fci_own[\s\S]*fci_own\.is_active\s*=\s*TRUE/i);
      assert.equal(ins.values.includes(wid), true);
    }

    const manualSql = createMockSql((q) => {
      if (/WITH\s+visible_pins|SELECT\s+DISTINCT\s+ump\.pin_id/i.test(q)) return [{ pin_id: '88800000000001' }];
      if (/INSERT\s+INTO\s+public\.workspace_creator_tracked_pins/i.test(q)) return [{ pin_id: '88800000000001' }];
      return [];
    });
    const manRes = await enrollCreatorTrackedPinsByIds(manualSql, {
      workspaceId: 2, competitorId: 50, pinIds: ['88800000000001'], enrollmentSource: 'manual_filter'
    });
    assert.deepEqual(manRes, { enrolled_count: 1, pin_ids: ['88800000000001'] });
    const manIns = manualSql.calls.find((c) => /INSERT\s+INTO\s+public\.workspace_creator_tracked_pins/i.test(c.sql));
    assert.match(manIns.sql, /enrollment_source\s*=\s*EXCLUDED\.enrollment_source/i, 'Manual enroll must upgrade auto_serp -> manual_filter');
  });

  it('keeps owner-locked nightly board gate strictly on Watchlist + full_sweep campaign creators (0 metrics_only / wctp leakage)', async () => {
    const synced = [];
    const gateSql = createMockSql((q) => {
      if (/FROM\s+public\.competitor_profiles\s+cp/i.test(q)) return [{ id: 10 }];
      if (/boards_baseline_indexed_at/i.test(q)) return [{ id: 10, boards_baseline_indexed_at: '2026-12-01T00:00:00Z' }];
      return [];
    });
    const out = await syncPhase1ABoardsMetadataPass(
      gateSql,
      [{ competitorId: 10, username: 'full_chef' }, { competitorId: 20, username: 'metrics_only_chef' }],
      {
        ownerLockedBoardsMeta: true,
        workspaceId: 2,
        skipJitter: true,
        syncBoardsMetadataFn: async (_s, t) => { synced.push(t.competitorId); return { ok: true }; }
      }
    );
    assert.deepEqual([out.boardsSyncedCount, out.eligibleBoardsCount, out.skippedBoardsCount, synced], [1, 1, 1, [10]]);
    const gateQuery = gateSql.calls[0].sql;
    assert.match(gateQuery, /fci\.tracking_mode\s*=\s*'full_sweep'/i);
    assert.equal(/LOWER\s*\(\s*COALESCE\s*\(\s*fci\.tracking_mode/i.test(gateQuery), false);
    assert.equal(/workspace_creator_tracked_pins/i.test(gateQuery), false, 'Nightly board gate must never widen via wctp');
  });
});

describe('198.4 Retention Pruner full_sweep Guard (prunePinsDailyMetricsBatch)', () => {
  it('guards folder_competitor_items -> competitor_board_pins with fci.is_active = TRUE AND fci.tracking_mode = full_sweep across global and WS1===WS2 manual modes', async () => {
    const fciFullSweepBranchRe = /FROM\s+competitor_board_pins\s+cbp_f\s+JOIN\s+folder_competitor_items\s+fci\s+ON\s+fci\.competitor_id\s*=\s*cbp_f\.competitor_id\s+WHERE\s+[^\n]*?\bAND\s+fci\.is_active\s*=\s*TRUE\s+AND\s+fci\.tracking_mode\s*=\s*'full_sweep'/gi;

    // 1. Global sweep (`workspaceId: null`) — ws_anchors branch guarded
    const globalSql = createMockSql(() => [{ affected_count: 5, scanned_count: 10, last_recorded_date: '2026-01-10', last_pin_id: '501' }]);
    await prunePinsDailyMetricsBatch(globalSql, { minCutoffDays: 180, orphanCutoffDays: 95, workspaceId: null, lim: 500, dryRun: false });
    const gq = globalSql.calls[0].sql;
    const gMatches = gq.match(fciFullSweepBranchRe) || [];
    assert.equal(gMatches.length, 1, 'Global PDM pruner must guard its ws_anchors fci -> cbp_f branch with fci.is_active = TRUE AND fci.tracking_mode = full_sweep');
    assert.match(gq, /FROM\s+workspace_creator_tracked_pins\s+wctp\s+WHERE\s+wctp\.pin_id\s+IN\s*\(SELECT\s+pin_id\s+FROM\s+candidate_pins\)/i, 'wctp anchor ownership must remain intact');
    assert.equal(globalSql.calls[0].values[0], 95, 'Global orphan starvation fix Math.min(180, 95) = 95 must remain intact');

    // 2. Workspace manual mode (`workspaceId: 1` vs `workspaceId: 2`, dryRun true & false) — BOTH ws_target_pins & ws_anchors branches guarded
    const wsManualSqlByWid = {};
    for (const wid of [1, 2]) {
      for (const dryRun of [true, false]) {
        const wsSql = createMockSql(() => []);
        await prunePinsDailyMetricsBatch(wsSql, {
          minCutoffDays: 180, orphanCutoffDays: 95, workspaceId: wid, retentionDays: 60, lim: 500, dryRun
        });
        const wq = wsSql.calls[0].sql;
        if (!dryRun) wsManualSqlByWid[wid] = wq;
        const wMatches = wq.match(fciFullSweepBranchRe) || [];
        assert.equal(
          wMatches.length,
          2,
          `WS${wid} manual (dryRun=${dryRun}) must guard BOTH ws_target_pins and ws_anchors fci -> cbp_f branches with fci.is_active = TRUE AND fci.tracking_mode = full_sweep`
        );
        assert.match(wq, /WHERE\s+fci\.workspace_id\s*=\s*\$\d+\s+AND\s+fci\.is_active\s*=\s*TRUE\s+AND\s+fci\.tracking_mode\s*=\s*'full_sweep'/i);
        assert.match(wq, /WHERE\s+cbp_f\.pin_id\s+IN\s*\(SELECT\s+pin_id\s+FROM\s+candidate_pins\)\s+AND\s+fci\.is_active\s*=\s*TRUE\s+AND\s+fci\.tracking_mode\s*=\s*'full_sweep'/i);
        assert.equal(wsSql.calls[0].values.includes(wid), true);
      }
    }
    assert.equal(wsManualSqlByWid[1], wsManualSqlByWid[2], 'WS1 and WS2 manual PDM pruner SQL must be byte-for-byte symmetric');
  });
});

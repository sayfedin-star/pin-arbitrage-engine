/**
 * tests/64-v6-phase1-infra-fanout-fleet.test.mjs
 *
 * Pure behavioral offline regression suite (< 430 LOC, zero node:fs) for Phase 1 Track 1:
 *   1. Zero-Secret Vault Isolation (`CV-1`, `CV-2`), Dual-Mode 24/7 VPS/InstaBox Infra
 *      (`VPS-1`, `VPS-2`, `VPS-3`), and Workflow `S7-5` Cache Scopes via `workflow-hygiene-check.mjs`.
 *   2. Singleflight Fan-Out Burst Coalescer (`S10-1`), Post-Dispatch Burst Stamping (`S10-4`),
 *      clean fan-out payloads (`VPS-3`), and Fatal PG SQL Error Rethrows (`S5-5`).
 *   3. `> 40` Comma-Separated `TARGET_KEYWORD`s without `INTAKE_BATCH_ID` across Mode A & Mode C
 *      (`S10-2`) and `compactMode=true` Stage-1 Expansion `is_active` + Paused-Folder Guards (`S10-3`).
 *   4. Strict Boolean Workflow Input Validation (`S10-5`) & Zone-A Related Cookie Router Telemetry (`CV-3`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import {
  resolveTunnelTransportTier,
  runTunnelCliLauncher
} from '../scripts/lib/db-ws-tunnel-launcher.mjs';
import {
  executePostCrawlFanout,
  _resetFanoutBurstWindowForTest
} from '../src/modules/fanout/post-crawl-fanout.mjs';
import { _resetCacheEpochsForTest } from '../src/lib/cache-epochs.mjs';
import { createFleetBackedNewbornRun } from '../src/modules/newborn/run-queue-fleet-create.mjs';
import { runKeywordFleetDispatch } from '../scripts/lib/keyword-fleet-dispatch.mjs';
import { readWorkerRuntimeConfig } from '../scripts/keyword-velocity-crawler.mjs';
import { runGlobalKeywordSweepMode } from '../scripts/lib/keyword-velocity-mode-a.mjs';
import { runFolderPinPartitionMode } from '../scripts/lib/keyword-velocity-modes-bc.mjs';
import { runStage1ExpansionSlice } from '../scripts/lib/keyword-fleet-expansion.mjs';
import {
  parseStrictWorkflowBoolean,
  dispatchGitHubWorkflow
} from '../src/http/github-workflow.mjs';
import {
  buildBaseXhrHeaders
} from '../src/core/pinterest/client-transport.mjs';
import { pinterestRequestJson } from '../src/core/pinterest/index.mjs';
import { createWorkspacePinterestAuthHooks } from '../src/modules/workspaces/auth-session-guard.mjs';
import {
  TEST_API_KEY,
  createMockSql,
  makeTestApp,
  withMockedGlobalFetch,
  withTempSyntheticRepo
} from './helpers/mock-harness.mjs';

const mkDeferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

describe('64. V6 Phase 1 Track 1 — Dual-Mode Infra, Zero-Secret Workflows, Singleflight Fan-Out & >40-Kw Fleet', () => {
  it('1. [CV-1/CV-2/VPS-1..3/S7-5] verifies live repo workflow hygiene and rejects synthetic regressions', async () => {
    const live = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.deepEqual([live.ok, live.workflowCount, live.errors.length], [true, 10, 0]);

    const mkBridge = () => [
      '      - uses: ./.github/actions/setup-db-bridge',
      '        env:\n          DATABASE_URL: ${{ secrets.DATABASE_URL }}',
      "        with:\n          api-secret-key: ${{ secrets.API_SECRET_KEY }}\n          app-public-url: ${{ vars.APP_PUBLIC_URL || secrets.APP_PUBLIC_URL || 'https://app.hymum.com' }}"
    ].join('\n');
    const makeBaseWorkflows = () => ({
      'ci.yml': "jobs:\n  deploy_and_verify:\n    steps:\n      - name: 3. Automated Deploy\n        run: |\n          if [ ! -f scripts/instabox/cli.mjs ]; then exit 0; fi\n          node scripts/instabox/cli.mjs deploy\n      - name: 4. Post-Deploy Live Read-Only Verification\n        env:\n          APP_PUBLIC_URL: ${{ vars.APP_PUBLIC_URL || secrets.APP_PUBLIC_URL || 'https://app.hymum.com' }}\n        run: node scripts/verify-live-readonly.mjs\n      - name: 5. Optional Host VM Read-Only Diagnostics\n        run: |\n          if [ ! -f scripts/instabox/cli.mjs ]; then exit 0; fi\n          node scripts/instabox/cli.mjs verify-live\n",
      'crawler-pipeline.yml': `jobs:\n  dispatch:\n    timeout-minutes: 30\n    steps:\n${mkBridge()}\n  crawl-fleet:\n    strategy:\n      max-parallel: 20\n    steps:\n${mkBridge()}\n`,
      'creator-profile-metrics.yml': `env:\n  PG_POOL_MAX: '3'\njobs:\n  plan-metrics:\n    timeout-minutes: 30\n    steps:\n${mkBridge()}\n  sync-metrics:\n    strategy:\n      max-parallel: 20\n    steps:\n${mkBridge()}\n  finalize-and-notify:\n    timeout-minutes: 30\n    steps:\n${mkBridge()}\n      - run: node scripts/creator-profile-metrics.mjs --finalize\n      - uses: ./.github/actions/notify-fanout\n        with:\n          app-public-url: \${{ vars.APP_PUBLIC_URL || secrets.APP_PUBLIC_URL || 'https://app.hymum.com' }}\n          api-secret-key: \${{ secrets.API_SECRET_KEY }}\n          scopes: '["creators","watchlist","pins","folders","pulse"]'\n`,
      'domain-intelligence.yml': `env:\n  PG_POOL_MAX: '3'\njobs:\n  plan-domains:\n    timeout-minutes: 30\n    steps:\n${mkBridge()}\n  enrich-domains:\n    strategy:\n      max-parallel: 20\n    steps:\n${mkBridge()}\n  notify-cache:\n    runs-on: ubuntu-slim\n    steps:\n      - name: 2. Invalidate VPS Domains Cache\n        uses: ./.github/actions/notify-fanout\n        with:\n          app-public-url: \${{ vars.APP_PUBLIC_URL || secrets.APP_PUBLIC_URL || 'https://app.hymum.com' }}\n          api-secret-key: \${{ secrets.API_SECRET_KEY }}\n          scopes: '["domains","pins","folders","pulse"]'\n`,
      'keyword-intelligence-velocity.yml': `jobs:\n  dispatch:\n    timeout-minutes: 30\n    steps:\n${mkBridge()}\n  phase1a-serp:\n    strategy:\n      max-parallel: 20\n    steps:\n${mkBridge()}\n      - env:\n          COOKIE_ENCRYPTION_KEY: \${{ secrets.COOKIE_ENCRYPTION_KEY }}\n        run: node scripts/keyword-velocity-crawler.mjs\n  consolidate:\n    steps:\n${mkBridge()}\n      - run: echo consolidate\n`,
      'newborn-hunter.yml': `on:\n  workflow_dispatch:\njobs:\n  dispatch:\n    timeout-minutes: 30\n    steps:\n${mkBridge()}\n  hunter-fleet:\n    strategy:\n      max-parallel: 20\n    steps:\n${mkBridge()}\n  consolidate:\n    steps:\n${mkBridge()}\n      - uses: ./.github/actions/notify-fanout\n        with:\n          app-public-url: \${{ vars.APP_PUBLIC_URL || secrets.APP_PUBLIC_URL || 'https://app.hymum.com' }}\n          api-secret-key: \${{ secrets.API_SECRET_KEY }}\n          scopes: '["newborn", "pulse", "folders", "domains", "creators", "keywords", "search", "pins"]'\n`,
      'overnight-orchestrator.yml': "on:\n  schedule:\n    - cron: '17 3 * * *'\nconcurrency:\n  group: overnight-turbo-train\n  cancel-in-progress: false\njobs:\n  daily-pulse:\n    uses: ./.github/workflows/keyword-intelligence-velocity.yml\n    with:\n      trigger_source: 'overnight'\n",
      'related-pins-crawler.yml': `on:\n  workflow_dispatch:\njobs:\n  check-seeds:\n    timeout-minutes: 30\n    steps:\n${mkBridge()}\n  crawl-seeds:\n    strategy:\n      max-parallel: 20\n    steps:\n${mkBridge()}\n      - env:\n          COOKIE_ENCRYPTION_KEY: \${{ secrets.COOKIE_ENCRYPTION_KEY }}\n        run: node scripts/cluster-intelligence.mjs --job=crawl\n  enrich-candidates:\n    strategy:\n      max-parallel: 20\n    steps:\n${mkBridge()}\n`,
      'taxonomy-harvester.yml': `env:\n  PG_POOL_MAX: '3'\njobs:\n  plan-fleet:\n    timeout-minutes: 30\n    steps:\n${mkBridge()}\n  harvest-shard:\n    strategy:\n      max-parallel: 20\n    steps:\n${mkBridge()}\n      - run: node scripts/taxonomy-harvester.mjs --from-manifest\n  finalize-and-notify:\n    steps:\n${mkBridge()}\n      - run: node scripts/taxonomy-harvester.mjs --finalize\n`
    });
    const toRepoFiles = (wfs, actionYml) => ({
      '.github/actions/setup-db-bridge/action.yml': actionYml,
      '.github/actions/setup-db-bridge/main.mjs': 'export {};\n',
      '.github/actions/setup-db-bridge/post.mjs': 'export {};\n',
      ...Object.fromEntries(Object.entries(wfs).map(([k, v]) => [`.github/workflows/${k}`, v]))
    });

    const badWfs = makeBaseWorkflows();
    badWfs['crawler-pipeline.yml'] += '      - name: Bad\n        env:\n          COOKIE_ENCRYPTION_KEY: ${{ secrets.COOKIE_ENCRYPTION_KEY }}\n';
    badWfs['domain-intelligence.yml'] = "env:\n  DB_HOSTNAME: 'db.hymum.com'\n" + badWfs['domain-intelligence.yml'];
    badWfs['related-pins-crawler.yml'] += '      - env:\n          COOKIE_ENCRYPTION_KEY_PREV: ${{ secrets.COOKIE_ENCRYPTION_KEY_PREV }}\n';
    await withTempSyntheticRepo('pae-wf-bad-', toRepoFiles(badWfs, "machine-id:\n  default: 'm_bad'\n"), async (tmpRoot) => {
      assert.throws(() => verifyWorkflowVaultAndDualModeHygiene(tmpRoot), (err) => (
        err.message.includes('crawler-pipeline.yml') &&
        err.message.includes('enrich-candidates') &&
        err.message.includes("DB_HOSTNAME: 'db.hymum.com'") &&
        err.message.includes('setup-db-bridge/action.yml')
      ));
    });
  });

  it('2. [VPS-2] enforces dual-mode transport resolution & CF Access fallback in db-ws-tunnel-launcher', async () => {
    assert.equal(resolveTunnelTransportTier({ env: { DATABASE_URL: 'postgresql://pg:pw@db.hymum.com:5432/db' } }).tier, 'direct');
    assert.equal(
      resolveTunnelTransportTier({ env: { DATABASE_URL: 'postgresql://pg:pw@127.0.0.1:5432/db', CF_ACCESS_CLIENT_ID: 'only-id', DB_HOSTNAME: 'db.hymum.com' } }).tier,
      'unconfigured_loopback'
    );

    let probeCalls = 0;
    let spawnBin = '';
    let spawnArgs = null;
    const child = Object.assign(new EventEmitter(), {
      pid: 77701,
      unref() {},
      kill() { this.emit('exit', 0); }
    });
    const autoDefaultHost = await runTunnelCliLauncher({
      entryScriptPath: 'scripts/lib/db-ws-tunnel-launcher.mjs',
      argv: [],
      env: {
        DATABASE_URL: 'postgresql://pg:pw@127.0.0.1:5432/db',
        CF_ACCESS_CLIENT_ID: 'cid',
        CF_ACCESS_CLIENT_SECRET: 'csec',
        DB_HOSTNAME: '',
        PAE_TUNNEL_PROBE_ATTEMPTS: '3',
        PAE_TUNNEL_PROBE_DELAY_MS: '0'
      },
      probeFn: async () => { probeCalls += 1; return probeCalls >= 2; },
      spawnFn: (bin, args) => { spawnBin = bin; spawnArgs = args; return child; },
      sleepFn: async () => {},
      logger: { log() {}, error() {} }
    });
    assert.deepEqual([autoDefaultHost.exitCode, autoDefaultHost.mode, autoDefaultHost.pid], [0, 'cf_access', 77701]);
    assert.equal(spawnBin, 'cloudflared');
    assert.equal(spawnArgs.includes('db.hymum.com'), true, 'Empty DB_HOSTNAME with CF secrets falls back to db.hymum.com');
  });

  it('3. [S10-1/S10-4/S5-5/VPS-3] singleflights 5 concurrent fan-out callers, stamps post-dispatch time, stays retryable on 503, and rethrows fatal PG errors', async () => {
    _resetFanoutBurstWindowForTest();
    _resetCacheEpochsForTest();

    let clockMs = 1_800_000_000_000;
    const gate = mkDeferred();
    const dispatched = [];
    let probeCalls = 0;
    const dueProbes = {
      creators: async () => { probeCalls += 1; return { due: 2, has_due: true }; },
      domains: async () => { probeCalls += 1; return { due: 1, has_due: true }; },
      taxonomy: async () => { probeCalls += 1; return { due: 3, has_due: true }; }
    };
    const slowDispatch = async (_e, opts) => {
      dispatched.push(opts);
      if (dispatched.length === 3) gate.resolve();
      await gate.promise;
      clockMs = 1_800_000_005_000;
      return { ok: true, status: 204 };
    };

    const five = await Promise.all(
      Array.from({ length: 5 }, () => executePostCrawlFanout({
        sql: async () => [],
        env: { GITHUB_TOKEN: 'ghp_sf' },
        workspaceId: 4,
        folderId: 18,
        source: 'keyword_fleet',
        dispatchWorkflowFn: slowDispatch,
        nowFn: () => clockMs,
        probes: dueProbes
      }))
    );

    assert.equal(dispatched.length, 3, '5 concurrent callers must coalesce to strictly 1 dispatch per due prong (3 total, not 15)');
    assert.equal(probeCalls, 3, 'Singleflight must also deduplicate concurrent probes to 1 per prong');
    assert.ok(dispatched.every((d) => !('skip_wakeup' in d.inputs)), 'App fan-out payloads must omit staging skip_wakeup');
    assert.equal(five.filter((r) => r.dispatched.creators.dispatched).length, 1);
    assert.equal(five.filter((r) => r.dispatched.creators.coalesced).length, 4);

    // S10-4: post-dispatch stamp at T0+5000 keeps T0+22000 within 120s window (retry_after_ms=103000)
    clockMs = 1_800_000_022_000;
    const postCheck = await executePostCrawlFanout({
      sql: async () => [], env: { GITHUB_TOKEN: 'ghp_sf' }, workspaceId: 4, folderId: 18,
      source: 'keyword_fleet', dispatchWorkflowFn: slowDispatch, nowFn: () => clockMs, probes: dueProbes
    });
    assert.deepEqual([postCheck.dispatched.creators.coalesced, postCheck.dispatched.creators.retry_after_ms], [true, 103_000]);

    // 503 failure must clear in-flight entry in finally without stamping burst window
    const failGate = mkDeferred();
    let failCount = 0;
    const failRes = await Promise.all([
      executePostCrawlFanout({
        sql: async () => [], env: { GITHUB_TOKEN: 'ghp_sf' }, workspaceId: 9, folderId: 1,
        source: 'keyword_fleet', nowFn: () => clockMs, probes: { creators: async () => ({ due: 1 }), domains: async () => ({ due: 0 }), taxonomy: async () => ({ due: 0 }) },
        dispatchWorkflowFn: async () => { failCount += 1; failGate.resolve(); await failGate.promise; return { ok: false, status: 503, error: 'upstream_503' }; }
      }),
      executePostCrawlFanout({
        sql: async () => [], env: { GITHUB_TOKEN: 'ghp_sf' }, workspaceId: 9, folderId: 1,
        source: 'keyword_fleet', nowFn: () => clockMs, probes: { creators: async () => ({ due: 1 }), domains: async () => ({ due: 0 }), taxonomy: async () => ({ due: 0 }) },
        dispatchWorkflowFn: async () => { failCount += 1; return { ok: false, status: 503 }; }
      })
    ]);
    assert.equal(failCount, 1);
    assert.equal(failRes[0].dispatched.creators.dispatched, false);

    let retryCount = 0;
    const retryRes = await executePostCrawlFanout({
      sql: async () => [], env: { GITHUB_TOKEN: 'ghp_sf' }, workspaceId: 9, folderId: 1,
      source: 'keyword_fleet', nowFn: () => clockMs, probes: { creators: async () => ({ due: 1 }), domains: async () => ({ due: 0 }), taxonomy: async () => ({ due: 0 }) },
      dispatchWorkflowFn: async () => { retryCount += 1; return { ok: true, status: 204 }; }
    });
    assert.deepEqual([retryCount, retryRes.dispatched.creators.dispatched], [1, true]);

    // S5-5: fatal PG SQL errors propagate cleanly from resolveFanoutWorkspaceIds & createFleetBackedNewbornRun
    const fatal42p01 = Object.assign(new Error('relation "keyword_folders" does not exist'), { code: '42P01' });
    await assert.rejects(
      () => executePostCrawlFanout({ sql: async () => { throw fatal42p01; }, workspaceId: null, folderId: 18, keywordId: null }),
      (e) => e === fatal42p01
    );
    const fatal42703 = Object.assign(new Error('column "bogus_col" does not exist'), { code: '42703' });
    const reapFailSql = createMockSql((q) => {
      if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, extraction_targets: {} }];
      if (/UPDATE\s+newborn_runs/i.test(q)) throw fatal42703;
      return [];
    });
    await assert.rejects(
      () => createFleetBackedNewbornRun(reapFailSql, { workspaceId: 1, seedQueries: ['decor'], env: { GITHUB_TOKEN: 'ghp_tok', GITHUB_REPOSITORY: 'owner/repo' } }),
      (e) => e === fatal42703
    );

    _resetFanoutBurstWindowForTest();
    _resetCacheEpochsForTest();
  });

  it('4. [S10-2/S10-3] scopes >40 comma TARGET_KEYWORDs without INTAKE_BATCH_ID in Mode A & Mode C and guards compact Stage-1 expansion SQL', async () => {
    const kws45 = Array.from({ length: 45 }, (_, i) => `autumn_kw_${i + 1}`);
    const idByKw = new Map(kws45.map((k, idx) => [k, 1001 + idx]));

    // Mode A (>40 comma keywords, no INTAKE_BATCH_ID)
    const modeASql = createMockSql((q, vals) => {
      if (/FROM\s+workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25 }];
      if (/has_workspace_keyword/i.test(q)) return [{ linked_count: 0, has_workspace_keyword: true, has_active_workspace_keyword: true }];
      if (/FROM\s+tracked_keywords\s+WHERE\s+LOWER\(keyword\)/i.test(q)) {
        const kw = String(vals[0] || '');
        return [{ id: idByKw.get(kw) || 1001, keyword: kw, category: 'General', metadata: {} }];
      }
      if (/COUNT/i.test(q)) return [{ cnt: 0, total: 0, total_count: 0 }];
      return [];
    });
    const dispA = await runKeywordFleetDispatch({
      sql: modeASql,
      env: { TARGET_KEYWORD: kws45.join(','), WORKSPACE_ID: '1', DYNAMIC_SHARD_SIZING: 'true', RUN_KEYWORD_EXPANSION: 'false' }
    });
    assert.equal(dispA.taskCount, 12);
    assert.ok(Buffer.byteLength(JSON.stringify(dispA.matrixTasks), 'utf8') < 256 * 1024);
    const unionSerpA = dispA.phase1aMatrixTasks.flatMap((t) => (t.serp_keyword_ids ? t.serp_keyword_ids.split(',').map(Number) : [])).sort((a, b) => a - b);
    assert.equal(unionSerpA.length, 45, 'Mode A >40 comma dispatch must emit 100% of 45 SERP keyword IDs across Phase 1A shards');
    assert.ok(dispA.matrixTasks.every((t) => t.compact_matrix === true && t.target_keyword === '' && t.scoped_keywords === true && t.velocity_keyword_ids.split(',').length === 45 && !('keyword_ids' in t) && !('all_keyword_ids' in t) && !('all_serp_keyword_ids' in t)));

    // Feeding shard 0 into Mode A Stage 1 must run SQL for its scoped velocity/SERP IDs (never 0 queries!)
    const shard0A = dispA.matrixTasks[0];
    const workerASql = createMockSql(() => []);
    await runGlobalKeywordSweepMode({
      sql: workerASql,
      cfg: {
        workerIndex: shard0A.worker_index,
        workerTotal: shard0A.worker_total,
        compactMatrix: shard0A.compact_matrix,
        scopedKeywordsEnv: shard0A.scoped_keywords,
        rawTargetKeyword: shard0A.target_keyword,
        serpKeywordIdsInput: [],
        velocityKeywordIdsInput: shard0A.velocity_keyword_ids.split(',').map(Number),
        allSerpKeywordIdsInput: [],
        workspaceIdInput: 1,
        enableSerpHarvest: false,
        hasExplicitKeywordIdsEnv: false,
        hasExplicitAllKeywordIdsEnv: true
      }
    });
    const phase1bA = workerASql.calls.find((c) => /FROM keyword_serp_positions ksp/i.test(c.sql));
    assert.ok(phase1bA, 'Mode A Stage 1 must execute scoped Phase 1B SQL (never silent 0-query drop)');
    assert.equal(phase1bA.values[0].length, 45);

    // Mode C (FOLDER_ID=7 + >40 comma keywords, no INTAKE_BATCH_ID)
    const folderRows45 = kws45.map((kw, i) => ({ id: 2001 + i, keyword: kw, target_pin_count: 25, effective_serp_top_n: 25 }));
    const modeCSql = createMockSql((q) => {
      if (/FROM\s+workspace_settings/i.test(q)) return [{ workspace_id: 1, default_serp_top_n: 25 }];
      if (/FROM\s+keyword_folders/i.test(q)) return [{ id: 7, workspace_id: 1, name: 'Fall', serp_crawl_enabled: true, velocity_tracking_enabled: true, serp_top_n: 25, workspace_default_serp_top_n: 25, metadata: {} }];
      if (/FROM\s+keyword_folder_items/i.test(q)) return folderRows45;
      if (/COUNT/i.test(q)) return [{ cnt: 0, total: 0 }];
      return [];
    });
    const dispC = await runKeywordFleetDispatch({
      sql: modeCSql,
      env: { FOLDER_ID: '7', TARGET_KEYWORD: kws45.join(','), WORKSPACE_ID: '1', DYNAMIC_SHARD_SIZING: 'true', RUN_KEYWORD_EXPANSION: 'false' }
    });
    assert.equal(dispC.taskCount, 12);
    assert.ok(Buffer.byteLength(JSON.stringify(dispC.matrixTasks), 'utf8') < 256 * 1024);
    const unionSerpC = dispC.phase1aMatrixTasks.flatMap((t) => (t.serp_keyword_ids ? t.serp_keyword_ids.split(',').map(Number) : [])).sort((a, b) => a - b);
    assert.equal(unionSerpC.length, 45, 'Mode C >40 comma dispatch must emit all 45 scoped SERP IDs across Phase 1A shards');

    const shard0C = dispC.matrixTasks[0];
    const workerCSql = createMockSql((q) => (/FROM\s+keyword_folders/i.test(q) ? [{ id: 7, name: 'Fall', serp_crawl_enabled: true, velocity_tracking_enabled: true, workspace_id: 1 }] : []));
    await runFolderPinPartitionMode({
      sql: workerCSql,
      cfg: {
        workerIndex: shard0C.worker_index,
        workerTotal: shard0C.worker_total,
        folderIdInput: 7,
        workspaceIdInput: 1,
        compactMatrix: shard0C.compact_matrix,
        scopedKeywordsEnv: shard0C.scoped_keywords,
        rawTargetKeyword: '',
        serpKeywordIdsInput: shard0C.serp_keyword_ids ? shard0C.serp_keyword_ids.split(',').map(Number) : [],
        velocityKeywordIdsInput: shard0C.velocity_keyword_ids.split(',').map(Number),
        allSerpKeywordIdsInput: [],
        enableSerpHarvest: false
      }
    });
    const phase1bC = workerCSql.calls.find((c) => /FROM keyword_serp_positions ksp/i.test(c.sql));
    assert.ok(phase1bC, 'Mode C Stage 1 must run Phase 1B strictly scoped to the 45 keyword IDs');
    assert.equal(workerCSql.calls.some((c) => /campaign_tracked_pins|workspace_newborn_pins/i.test(c.sql)), false, 'Scoped Mode C must NEVER blow out to unscoped folder tracked/newborn pins');
    assert.ok(phase1bC.values.some((v) => Array.isArray(v) && v.length === 45), 'Mode C Phase 1B must bind the 45 scoped keyword IDs');

    // S10-2 End-to-End Entrypoint Wiring: SCOPED_KEYWORD_IDS env -> readWorkerRuntimeConfig() -> Mode A & Mode C
    const envKeys = [
      'MODE', 'COMPACT_MATRIX', 'SCOPED_KEYWORDS', 'SCOPED_KEYWORD_IDS', 'TARGET_KEYWORD',
      'WORKSPACE_ID', 'FOLDER_ID', 'WORKER_INDEX', 'WORKER_TOTAL', 'ENABLE_SERP_HARVEST',
      'SERP_KEYWORD_IDS', 'VELOCITY_KEYWORD_IDS', 'INTAKE_BATCH_ID'
    ];
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    try {
      for (const k of envKeys) delete process.env[k];
      Object.assign(process.env, {
        MODE: 'keyword_sweep', COMPACT_MATRIX: 'true', SCOPED_KEYWORDS: 'true',
        SCOPED_KEYWORD_IDS: '301,302,303', TARGET_KEYWORD: '', WORKSPACE_ID: '1',
        WORKER_INDEX: '0', WORKER_TOTAL: '1', ENABLE_SERP_HARVEST: 'false'
      });
      const cfgA = readWorkerRuntimeConfig();
      assert.deepEqual([cfgA.scopedKeywordsEnv, cfgA.scopedKeywordIdsInput], [true, [301, 302, 303]]);
      const e2eSqlA = createMockSql(() => []);
      await runGlobalKeywordSweepMode({ sql: e2eSqlA, cfg: cfgA });
      const e2eP1bA = e2eSqlA.calls.find((c) => /FROM keyword_serp_positions ksp/i.test(c.sql));
      assert.ok(e2eP1bA && e2eP1bA.values.some((v) => Array.isArray(v) && v.join(',') === '301,302,303'), 'readWorkerRuntimeConfig must wire SCOPED_KEYWORD_IDS end-to-end into Mode A');

      process.env.MODE = 'folder_pin_partition';
      process.env.FOLDER_ID = '7';
      const cfgC = readWorkerRuntimeConfig();
      assert.deepEqual([cfgC.folderIdInput, cfgC.scopedKeywordIdsInput], [7, [301, 302, 303]]);
      const e2eSqlC = createMockSql((q) => (/FROM\s+keyword_folders/i.test(q) ? [{ id: 7, name: 'Fall', serp_crawl_enabled: true, velocity_tracking_enabled: true, workspace_id: 1 }] : []));
      await runFolderPinPartitionMode({ sql: e2eSqlC, cfg: cfgC });
      const e2eP1bC = e2eSqlC.calls.find((c) => /FROM keyword_serp_positions ksp/i.test(c.sql));
      assert.ok(e2eP1bC && e2eP1bC.values.some((v) => Array.isArray(v) && v.join(',') === '301,302,303'), 'readWorkerRuntimeConfig must wire SCOPED_KEYWORD_IDS end-to-end into Mode C');
      assert.equal(e2eSqlC.calls.some((c) => /campaign_tracked_pins|workspace_newborn_pins/i.test(c.sql)), false);
    } finally {
      for (const k of envKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    }

    // S10-3: compactMode=true expansion SQL enforces wk.is_active=TRUE + paused-folder guard across all 3 branches
    for (const opts of [
      { compactMode: true, workspaceId: 1, intakeBatchId: 'intake_ws_1_b1' },
      { compactMode: true, workspaceId: 1, scopedTerms: ['cozy mug'] },
      { compactMode: true, workspaceId: 1, folderId: 7 }
    ]) {
      const expSql = createMockSql(() => []);
      await runStage1ExpansionSlice(expSql, opts);
      assert.equal(expSql.calls.length, 1);
      assert.match(expSql.calls[0].sql, /wk\.is_active\s*=\s*TRUE/i);
      assert.match(expSql.calls[0].sql, /serp_crawl_enabled[\s\S]*newborn_crawl_enabled[\s\S]*velocity_tracking_enabled/i);
      assert.equal(/pause_crawlers|block_fleet|block_gha_fleet/i.test(expSql.calls[0].sql), false);
    }
  });

  it('5. [S10-5/CV-3] enforces strict boolean workflow inputs and passes auth telemetry args in cookie-router-related', async () => {
    assert.deepEqual(parseStrictWorkflowBoolean(true), { ok: true, value: 'true' });
    assert.deepEqual(parseStrictWorkflowBoolean('1'), { ok: true, value: 'true' });
    assert.deepEqual(parseStrictWorkflowBoolean('false'), { ok: true, value: 'false' });
    assert.deepEqual(parseStrictWorkflowBoolean('0'), { ok: true, value: 'false' });
    assert.deepEqual(parseStrictWorkflowBoolean('yes'), { ok: false, value: null });
    assert.deepEqual(parseStrictWorkflowBoolean('invalid'), { ok: false, value: null });

    const envGh = { GITHUB_TOKEN: 'ghp_bool', GITHUB_REPOSITORY: 'owner/repo' };
    let ghCalls = 0;
    let lastBody = null;
    await withMockedGlobalFetch(async (_u, init) => {
      ghCalls += 1;
      lastBody = JSON.parse(String(init?.body || '{}'));
      return new Response(null, { status: 204 });
    }, async () => {
      const bad = await dispatchGitHubWorkflow(envGh, { workflowFile: 'keyword-intelligence-velocity.yml', inputs: { force_refresh: 'nope' } });
      assert.deepEqual([bad.ok, bad.status, ghCalls], [false, 400, 0]);
      const ok = await dispatchGitHubWorkflow(envGh, { workflowFile: 'keyword-intelligence-velocity.yml', inputs: { force_refresh: 'false', force_deep_refresh: '0', enable_serp_harvest: '1' } });
      assert.deepEqual([ok.ok, ghCalls, lastBody.inputs.force_refresh, lastBody.inputs.force_deep_refresh, lastBody.inputs.enable_serp_harvest], [true, 1, 'false', 'false', 'true']);
    });

    const routeSql = createMockSql((q) => (/FROM keyword_folder_items/i.test(q) && /COUNT\(\*\)/i.test(q) ? [{ total_cnt: 1, active_cnt: 1 }] : (/FROM keyword_folders/i.test(q) ? [{ id: 10, workspace_id: 1, serp_crawl_enabled: true, velocity_tracking_enabled: true, metadata: {} }] : [])));
    const app = makeTestApp({ sql: routeSql, env: envGh });
    try {
      const badRoute = await app.inject({
        method: 'POST', url: '/api/keywords/dispatch-workflow',
        headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
        payload: { folder_id: 10, force_refresh: 'definitely_not_bool' }
      });
      assert.equal(badRoute.statusCode, 400);

      let dispatchedInputs = null;
      await withMockedGlobalFetch(async (_u, init) => {
        dispatchedInputs = JSON.parse(String(init?.body || '{}')).inputs;
        return new Response(null, { status: 204 });
      }, async () => {
        const okRoute = await app.inject({
          method: 'POST', url: '/api/keywords/dispatch-workflow',
          headers: { 'x-api-key': TEST_API_KEY, 'x-workspace-id': '1', 'content-type': 'application/json' },
          payload: { folder_id: 10, force_refresh: 'false', force_deep_refresh: '0' }
        });
        assert.equal(okRoute.statusCode, 200);
        assert.deepEqual([dispatchedInputs.force_refresh, dispatchedInputs.force_deep_refresh], ['false', 'false']);
      });
    } finally {
      await app.close();
    }

    // CV-3: pinterestRequestJson + RelatedModulesResource (AUTH_SESSION) + authHooks update PG16 auth counters/cooldowns
    const url64 = 'https://www.pinterest.com/resource/RelatedModulesResource/get/?data=%7B%7D';
    const cookie64 = '_pinterest_sess=abc; csrftoken=xyz; _auth=1';
    const hdrs64 = buildBaseXhrHeaders({ sourceUrl: '/pin/100000000001/', handler: 'www/pin/[id].js' });
    const telSql = createMockSql(() => []);
    const hooks200 = createWorkspacePinterestAuthHooks({ sql: telSql, workspaceId: 2, cookieId: 1, cookieSource: 'workspace:2:pool:1' });
    const res200 = await pinterestRequestJson(url64, {
      endpointKey: 'related_modules',
      cookie: cookie64,
      headers: hdrs64,
      skipCircuitBreaker: true,
      allowGuestRetry: false,
      authHooks: hooks200,
      fetchImpl: async () => new Response(JSON.stringify({ resource_response: { data: [] } }), { status: 200, headers: { 'content-type': 'application/json' } })
    });
    assert.equal(res200.ok, true);
    assert.equal(hooks200.getState().pendingRequests, 1);
    await hooks200.flushTelemetry();
    assert.ok(telSql.calls.some((c) => /UPDATE\s+workspace_cookie_pool[\s\S]*auth_daily_requests/i.test(c.sql)), '200 auth response must flush batched pool cookie auth request telemetry');

    const cdSql = createMockSql(() => []);
    const res429 = await pinterestRequestJson(url64, {
      endpointKey: 'related_modules',
      cookie: cookie64,
      headers: hdrs64,
      skipCircuitBreaker: true,
      allowGuestRetry: false,
      authHooks: createWorkspacePinterestAuthHooks({ sql: cdSql, workspaceId: 2, cookieId: 1, cookieSource: 'workspace:2:pool:1' }),
      fetchImpl: async () => new Response('rate limited', { status: 429, headers: { 'retry-after': '120' } })
    });
    assert.equal(res429.status, 429);
    assert.ok(cdSql.calls.some((c) => /UPDATE\s+workspace_cookie_pool[\s\S]*auth_cooldown_until/i.test(c.sql)), '429 auth response must record pool cookie auth cooldown');
  });
});

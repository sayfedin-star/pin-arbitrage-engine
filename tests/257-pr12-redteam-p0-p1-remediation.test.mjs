/**
 * tests/257-pr12-redteam-p0-p1-remediation.test.mjs
 *
 * PR-12 Red-Team Remediation Behavioral Regression Suite — P0-1, P0-2, P1-1, P1-2, P1-3, P1-4.
 * Strictly <= 490 NL, LF-only, 0 BOM, 0 fs reads, 0 public IPv4, 0 ESLint warnings.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
  OVERNIGHT_STATE_CACHE_KIND, writeOvernightStageHeartbeat, readOvernightStageHeartbeat
} from '../src/modules/overnight/overnight-state-store.mjs';
import { runMaintenanceRetention } from '../scripts/maintenance-retention.mjs';
import { runOvernightTailDrain } from '../src/routes/overnight-routes.mjs';
import { evaluateOvernightAnomalies } from '../scripts/overnight-digest.mjs';
import {
  fetchDueOwnedClusterSeeds, fetchRecentlyCrawledOwnedSeeds, fetchOwnedSeedsNeedingEnrichment
} from '../scripts/lib/cluster-intel-campaign.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import { EXPECTED_WORKFLOWS } from '../scripts/lib/workflow-hygiene-rules.mjs';
import { launchManualRelatedSeedDeep } from '../src/modules/related-pins/seed-deep-dispatch.mjs';
import { resolveSeedsQueue } from '../scripts/lib/cluster-intel-seeds-queue.mjs';
import { runClusterIntelligenceMain } from '../scripts/lib/cluster-intel-runner.mjs';
import { finalizeRelatedSeedStatuses } from '../scripts/lib/cluster-intel-staging.mjs';
import { loadPinRelatedPinsContext } from '../src/modules/pins/dossier-related.mjs';
import {
  evaluatePinGraphCandidateRules, buildMasterRecordFromRelatedCandidate
} from '../src/modules/related-pins/rule-evaluator.mjs';
import {
  OID_3802_SYM, createMockSql, makeTestApp, makeWsHeaders, withMockedGlobalFetch, loadWorkflowText, withTempSyntheticRepo
} from './helpers/mock-harness.mjs';

const GH_ENV = { GITHUB_TOKEN: 'ghp_pr12_redteam_token_012345', GITHUB_REPOSITORY: 'acme/pin-arbitrage-engine' };
const SETUP_NODE_SHA = 'actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444';
const CACHE_SHA = 'actions/cache@caa296126883cff596d87d8935842f9db880ef25';

function createOvernightHeartbeatSql(extraHandler = null) {
  const rows = new Map();
  const unwrap = (v) => (v && typeof v === 'object' && v[OID_3802_SYM] ? v.value : (typeof v === 'string' ? JSON.parse(v) : v));
  const keyOf = (k, c, f) => `${k}|${c}|${f}`;
  const sql = createMockSql((q, params = []) => {
    const norm = q.replace(/\s+/g, ' ').trim();
    if (/INSERT INTO public\.trends_cache/i.test(norm) && params[0] === OVERNIGHT_STATE_CACHE_KIND) {
      const [kind, country, fk, rawPayload, expIso, updIso] = params;
      const val = structuredClone(unwrap(rawPayload));
      rows.set(keyOf(kind, country, fk), { cache_kind: kind, country, filter_key: fk, payload: val, expires_at: expIso, updated_at: updIso });
      return [{ payload: structuredClone(val) }];
    }
    if (/SELECT payload, expires_at(?:, updated_at)? FROM public\.trends_cache/i.test(norm) && params[0] === OVERNIGHT_STATE_CACHE_KIND) {
      const r = rows.get(keyOf(params[0], params[1], params[2]));
      return r ? [{ payload: structuredClone(r.payload), expires_at: r.expires_at, updated_at: r.updated_at }] : [];
    }
    if (/DELETE FROM public\.trends_cache/i.test(norm) && params[0] === OVERNIGHT_STATE_CACHE_KIND) {
      const k = keyOf(params[0], params[1], params[2]);
      const cur = rows.get(k);
      if (!cur) return [];
      let idx = 3;
      if (/payload->>'github_run_id'\s*=/i.test(norm)) {
        const nowIso = params[idx++];
        const reqRun = params[idx++];
        if (Date.parse(cur.expires_at) > Date.parse(nowIso) && cur.payload?.github_run_id && cur.payload.github_run_id !== reqRun) return [];
      }
      if (/payload->>'stage'\s*=\s*'kickoff_tail'/i.test(norm)) idx++;
      if (/payload->>'stage'\s*=\s*\$/i.test(norm)) {
        const reqStage = params[idx++];
        if (cur.payload?.stage !== reqStage) return [];
      }
      rows.delete(k);
      return [{ filter_key: params[2] }];
    }
    if (typeof extraHandler === 'function') return extraHandler(q, params);
    return [];
  });
  sql.rows = rows;
  return sql;
}

async function withEnvOverrides(overrides, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k];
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

describe('257.1 [P0-1] Stage 6 Heartbeat Clear, Stage 7 Same-Run Fallback & Stage 8 stage7_yielded', () => {
  it('clears maintenance_retention heartbeat on normal & error exit so Stage 7 executes instead of yielding', async () => {
    const sql = createOvernightHeartbeatSql();
    let seenDuringExec = null;

    await runMaintenanceRetention({
      sql,
      argv: ['--skip-analyze'],
      env: { TRIGGER_SOURCE: 'overnight', GITHUB_RUN_ID: 'run-p01-ok', STAGE5_RESULT: 'skipped' },
      runRollupRefreshFn: async () => {
        seenDuringExec = await readOvernightStageHeartbeat(sql);
        return { success: true, workspaces_refreshed: 0, total_rows: 0 };
      }
    });
    assert.deepEqual([seenDuringExec?.stage, seenDuringExec?.github_run_id], ['maintenance_retention', 'run-p01-ok']);
    assert.equal(await readOvernightStageHeartbeat(sql), null, 'Stage 6 normal exit must clear maintenance_retention heartbeat');

    const tailAfterOk = await runOvernightTailDrain(sql, { source: 'overnight_tail', triggerSource: 'overnight_tail', githubRunId: 'run-p01-ok' });
    assert.notEqual(tailAfterOk.stage, 'yielded_to_next_night');
    assert.equal(tailAfterOk.stage, 'idle');

    // Error path: Stage 6 throws mid-run -> finally still clears maintenance_retention heartbeat
    await assert.rejects(
      () => runMaintenanceRetention({
        sql,
        argv: ['--skip-analyze'],
        env: { TRIGGER_SOURCE: 'overnight', GITHUB_RUN_ID: 'run-p01-err', STAGE5_RESULT: 'skipped' },
        runRollupRefreshFn: async () => { throw new Error('simulated rollup boom'); }
      }),
      /simulated rollup boom/
    );
    assert.equal(await readOvernightStageHeartbeat(sql), null, 'Stage 6 error exit must still clear maintenance_retention heartbeat');
  });

  it('bypasses self-yield strictly for same-run overnight_tail handoff while cross-run, missing runId & rehunt_chain yield without clearing', async () => {
    const nowMs = Date.UTC(2026, 4, 1, 2, 30, 0);
    const sql = createOvernightHeartbeatSql((q) => {
      if (/FROM workspaces w/i.test(q)) return [{ id: 1, name: 'Default', is_default: true }];
      return [];
    });
    await writeOvernightStageHeartbeat(sql, {
      stage: 'domain_intel', workflow: 'domain-enrichment.yml', workspaceScope: 'all', githubRunId: 'run-777', nowMs
    });

    // Cross-run, missing runId, and rehunt_chain MUST yield and leave Stage 5 heartbeat untouched
    const crossRun = await runOvernightTailDrain(sql, { source: 'overnight_tail', triggerSource: 'overnight_tail', githubRunId: 'run-888', nowMs });
    assert.deepEqual([crossRun.stage, crossRun.dispatched_count, crossRun.active_overnight_stage], ['yielded_to_next_night', 0, 'domain_intel']);

    const noRunId = await runOvernightTailDrain(sql, { source: 'overnight_tail', triggerSource: 'overnight_tail', githubRunId: null, nowMs });
    assert.deepEqual([noRunId.stage, noRunId.dispatched_count], ['yielded_to_next_night', 0]);

    const rehuntSameRun = await runOvernightTailDrain(sql, { source: 'rehunt_chain', triggerSource: 'overnight_tail', githubRunId: 'run-777', nowMs });
    assert.deepEqual([rehuntSameRun.stage, rehuntSameRun.dispatched_count], ['yielded_to_next_night', 0]);
    assert.equal((await readOvernightStageHeartbeat(sql, { nowMs }))?.stage, 'domain_intel', 'Yielding paths must never clear upstream heartbeat');

    // Same-run Stage 7 overnight_tail via HTTP route proceeds cleanly (NOT yielded)
    const app = makeTestApp({ sql, env: GH_ENV });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/overnight/tail-drain/start?trigger_source=overnight_tail&github_run_id=run-777',
        headers: makeWsHeaders(1),
        payload: { dry_run: true }
      });
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(res.json().stage, 'idle');
      assert.notEqual(res.json().stage, 'yielded_to_next_night');
    } finally {
      await app.close();
    }

    // Stage 8 digest emits stage7_yielded warning (and keeps stage7_error critical on real errors)
    const yieldAnom = evaluateOvernightAnomalies({
      stages: [{ id: 'daily-pulse', label: 'Stage 1', result: 'success' }],
      stage7: { result: 'success', http_status: 200, outcome_ok: true, tail_stage: 'yielded_to_next_night', error_count: 0 }
    }).anomalies.find((a) => a.code === 'stage7_yielded');
    assert.deepEqual([yieldAnom?.code, yieldAnom?.severity], ['stage7_yielded', 'warning']);

    const errAnom = evaluateOvernightAnomalies({
      stages: [{ id: 'daily-pulse', label: 'Stage 1', result: 'success' }],
      stage7: { result: 'failure', http_status: 500, outcome_ok: false, tail_stage: 'yielded_to_next_night', error_count: 1 }
    }).anomalies.find((a) => a.code === 'stage7_error');
    assert.deepEqual([errAnom?.code, errAnom?.severity], ['stage7_error', 'critical']);
  });
});

describe('257.2 [P0-2] 8-Surface Tenant-Safe Ownership LATERAL (Zero COALESCE Short-Circuits)', () => {
  it('filters all 8 ownership branches by workspace_id = 2 across fetchRecentlyCrawledOwnedSeeds & fetchOwnedSeedsNeedingEnrichment', async () => {
    const recentSql = createMockSql(() => [
      { pin_id: '200000000002', workspace_id: 2, workspace_pin_graph_rules: {} },
      { pin_id: '200000000003', workspace_id: 2, workspace_pin_graph_rules: {} },
      { pin_id: '200000000099', workspace_id: null, workspace_pin_graph_rules: {} }
    ]);
    const recent = await fetchRecentlyCrawledOwnedSeeds(recentSql, {
      workspaceFilterId: 2, runStartedAt: '2026-04-20T00:00:00.000Z'
    });
    assert.deepEqual(recent.map((r) => [r.pin_id, r.workspace_id]), [['200000000002', 2], ['200000000003', 2]]);
    const recentQ = recentSql.calls[0].sql;
    assert.doesNotMatch(recentQ, /SELECT\s+COALESCE\s*\(/i, 'Must NOT contain bare COALESCE(filterWid, ...) short-circuit');
    assert.match(recentQ, /INNER JOIN LATERAL/i);
    for (const alias of ['cpgs', 'ww', 'ctp', 'ksp', 'wnp', 'wctp', 'fci', 'ww_c']) {
      assert.match(recentQ, new RegExp(`AND\\s+${alias}\\.workspace_id\\s*=\\s*\\$\\d+::int`, 'i'), `Missing workspace filter on ${alias}`);
    }
    assert.equal(recentSql.calls[0].values.filter((v) => v === 2).length, 8);

    const enrichSql = createMockSql(() => [
      { seed_pin_id: '200000000002', workspace_id: 2 },
      { seed_pin_id: '200000000004', workspace_id: 2 },
      { seed_pin_id: '200000000099', workspace_id: null }
    ]);
    const enrich = await fetchOwnedSeedsNeedingEnrichment(enrichSql, { workspaceFilterId: 2, shardIdx: 0, shardTotal: 20 });
    assert.deepEqual(enrich.map((r) => [r.seed_pin_id, r.workspace_id]), [['200000000002', 2], ['200000000004', 2]]);
    const enrichQ = enrichSql.calls[0].sql;
    assert.doesNotMatch(enrichQ, /SELECT\s+COALESCE\s*\(/i);
    assert.match(enrichQ, /FROM candidate_graph_nodes cgn[\s\S]*INNER JOIN LATERAL/i);
    assert.match(enrichQ, /GROUP BY cgn\.seed_pin_id, owner_ws\.workspace_id/i);
    for (const alias of ['cpgs', 'ww', 'ctp', 'ksp', 'wnp', 'wctp', 'fci', 'ww_c']) {
      assert.match(enrichQ, new RegExp(`AND\\s+${alias}\\.workspace_id\\s*=\\s*\\$\\d+::int`, 'i'));
    }

    // Unfiltered fetchDueOwnedClusterSeeds emits 0 extra workspace bind params (values[0] === 14)
    const dueSql = createMockSql(() => []);
    await fetchDueOwnedClusterSeeds(dueSql, { limit: 100 });
    assert.equal(dueSql.calls[0].values[0], 14);
    assert.doesNotMatch(dueSql.calls[0].sql, /cpgs\.workspace_id\s*=/i);
  });
});

describe('257.3 [P1-1] Gate G4 Single-Retry Pre-Output Failure Fallbacks & kickoff-tail github_run_id', () => {
  it('passes live workflows and rejects removal of phase1a-pass2/phase1b-pass2 single-retry guards or kickoff-tail github_run_id', async () => {
    const baseline = await buildLiveWorkflowRepoMap();
    await withTempSyntheticRepo('pae-p11-ok-', baseline, async (dir) => {
      assert.deepEqual(verifyWorkflowVaultAndDualModeHygiene(dir).errors, []);
    });

    const ov = baseline['.github/workflows/overnight-orchestrator.yml'];
    const negCases = [
      ['p3', ov.replace(/\|\|\s*\(needs\.phase1a-pass3\.result == 'failure' && needs\.phase1a-pass3\.outputs\.needs_resume == '' && !\(needs\.daily-pulse\.result == 'failure' && needs\.daily-pulse\.outputs\.needs_phase1a_resume == ''\)\)/g, ''), /job:phase1b-pass2/i],
      ['p2', ov.replace(/\|\|\s*\(needs\.phase1a-pass2\.result == 'failure' && needs\.phase1a-pass2\.outputs\.needs_resume == '' && !\(needs\.daily-pulse\.result == 'failure' && needs\.daily-pulse\.outputs\.needs_phase1a_resume == ''\)\)/g, ''), /job:phase1b-pass2/i],
      ['p2-noguard', ov.replace("needs.phase1a-pass2.outputs.needs_resume == '' && !(needs.daily-pulse.result == 'failure' && needs.daily-pulse.outputs.needs_phase1a_resume == '')", "needs.phase1a-pass2.outputs.needs_resume == ''"), /job:phase1b-pass2/i],
      ['p3-noguard', ov.replace("needs.phase1a-pass3.outputs.needs_resume == '' && !(needs.daily-pulse.result == 'failure' && needs.daily-pulse.outputs.needs_phase1a_resume == '')", "needs.phase1a-pass3.outputs.needs_resume == ''"), /job:phase1b-pass2/i],
      ['p1a2-nofb', ov.replace(/\|\|\s*\(needs\.daily-pulse\.result == 'failure' && needs\.daily-pulse\.outputs\.needs_phase1a_resume == ''\)/g, ''), /job:phase1a-pass2/i],
      ['rid', ov.replace(/&github_run_id=\$\{\{\s*github\.run_id\s*\}\}/g, ''), /job:kickoff-tail.*github_run_id/i]
    ];
    for (const [tag, mutatedOv, re] of negCases) {
      await withTempSyntheticRepo(`pae-p11-${tag}-`, { ...baseline, '.github/workflows/overnight-orchestrator.yml': mutatedOv }, async (dir) => {
        assert.throws(() => verifyWorkflowVaultAndDualModeHygiene(dir), re, `Expected rejection for ${tag}`);
      });
    }
  });
});

describe('257.4 [P1-2] 50-Pin CSV Dispatch, Fail-Closed Lease Union & Missing-Manifest Guard', () => {
  it('dispatches full 50-pin CSV, fails closed on lease-token DB error, unions leased + explicit pins, and rejects missing manifest on <=1 pin', async () => {
    const fiftyPins = Array.from({ length: 50 }, (_, i) => String(510000000001n + BigInt(i)));
    const dispatchedInputs = [];
    const dispatchSql = createMockSql((q, vals) => {
      if (/INSERT INTO cluster_seeds/i.test(q)) return (vals.find(Array.isArray) || []).map((pin_id) => ({ pin_id }));
      return [];
    });
    await withMockedGlobalFetch(async (_url, init) => {
      dispatchedInputs.push(JSON.parse(String(init?.body || '{}')).inputs);
      return new Response(null, { status: 204 });
    }, async () => {
      const res = await launchManualRelatedSeedDeep(dispatchSql, {
        workspaceId: 1, pinIds: fiftyPins, verifiedPinOwnership: true, env: GH_ENV
      });
      assert.equal(res.ok, true);
      assert.equal(res.seed_count, 50);
      assert.deepEqual(dispatchedInputs[0].seed_pin_id.split(','), fiftyPins);
    });

    // resolveSeedsQueue fails closed on lease-token DB error (no silent .catch -> [])
    const tok = crypto.randomUUID();
    const failSql = createMockSql((q) => {
      if (/FROM cluster_seeds[\s\S]*crawl_lease_token/i.test(q)) throw Object.assign(new Error('ECONNRESET lease read'), { code: '08006' });
      return [];
    });
    await assert.rejects(
      () => resolveSeedsQueue({
        sql: failSql, sqlWithRetry: (fn) => fn(), crawlMode: 'seed_deep', workspaceFilterId: 1, folderFilterId: null,
        rawIdsAll: [fiftyPins[0]], shardIdx: null, shardTot: 1, applySeedSharding: false,
        dispatchLeaseToken: tok, buildTargetPinSeeds: (ids) => ids.map((pin_id) => ({ pin_id }))
      }),
      /ECONNRESET lease read/
    );

    // resolveSeedsQueue unions leasedPinIds with explicit rawIdsAll sorted deterministically
    const unionSql = createMockSql((q) => {
      if (/FROM cluster_seeds[\s\S]*crawl_lease_token/i.test(q)) return [{ pin_id: fiftyPins[0] }, { pin_id: fiftyPins[1] }];
      if (/SELECT pin_id, label/i.test(q)) return fiftyPins.slice(0, 3).map((pin_id) => ({ pin_id, label: pin_id, is_competitor: false, velocity: 0 }));
      return [];
    });
    const unionOut = await resolveSeedsQueue({
      sql: unionSql, sqlWithRetry: (fn) => fn(), crawlMode: 'seed_deep', workspaceFilterId: 1, folderFilterId: null,
      rawIdsAll: [fiftyPins[2], fiftyPins[1]], shardIdx: null, shardTot: 1, applySeedSharding: false,
      dispatchLeaseToken: tok, buildTargetPinSeeds: (ids) => ids.map((pin_id) => ({ pin_id }))
    });
    assert.deepEqual(unionOut.seeds.map((s) => s.pin_id), fiftyPins.slice(0, 3));

    // cluster-intel-runner fails closed on missing manifest when rawIdsAll.length <= 1
    const emptyManifestSql = createMockSql(() => []);
    await withEnvOverrides({
      CRAWL_MODE: 'seed_deep', WORKSPACE_ID: '1', MANIFEST_KEY: 'rel:missing:key', TARGET_PIN_IDS: fiftyPins[0]
    }, async () => {
      await assert.rejects(
        () => runClusterIntelligenceMain({ getSql: () => emptyManifestSql, sql: emptyManifestSql, sqlWithRetry: (fn) => fn(), jobMode: 'crawl' }),
        /manifest.*could not be loaded/i
      );
    });
  });
});

describe('257.5 [P1-3] finalizeRelatedSeedStatuses Uncrawled Failure Transition & Finalize Lease Release', () => {
  it('marks uncrawled queued campaign_pin_graph_seeds failed (protecting foreign leases & last_crawled_at) and releases callerLeaseToken on check-seeds failure', async () => {
    const tok = crypto.randomUUID();
    const [pCrawled, pUncrawledA, pUncrawledB] = ['610000000001', '610000000002', '610000000003'];
    const marked = [];
    const sql = createMockSql((q) => {
      if (/SELECT cs\.pin_id FROM cluster_seeds cs/i.test(q)) return [{ pin_id: pCrawled }];
      return [];
    });

    // Folder-scoped branch
    await finalizeRelatedSeedStatuses(sql, {
      seeds: [{ pin_id: pCrawled }, { pin_id: pUncrawledA }, { pin_id: pUncrawledB }],
      workspaceFilterId: 2, folderFilterId: 15, runStartedAt: '2026-04-20T00:00:00Z',
      callerLeaseToken: tok,
      markCampaignPinGraphSeedStatus: async (_db, args) => { marked.push(args); }
    });
    const failUpdate = sql.calls.find((c) => /UPDATE campaign_pin_graph_seeds cpgs[\s\S]*SET status = 'failed'/i.test(c.sql));
    assert.ok(failUpdate, 'Must UPDATE uncrawled queued campaign_pin_graph_seeds to failed');
    assert.doesNotMatch(failUpdate.sql, /last_crawled_at\s*=/i, 'Must preserve last_crawled_at untouched');
    assert.match(failUpdate.sql, /cpgs\.status = 'queued'[\s\S]*NOT EXISTS[\s\S]*cs_l\.crawl_lease_until > NOW\(\)[\s\S]*IS DISTINCT FROM/i);
    assert.deepEqual(failUpdate.values[0], [pUncrawledA, pUncrawledB]);

    // checkSeedsFailed=true skips crawled query and transitions ALL seeds via jsonb_to_recordset branch when workspace/folder filters are null
    const linkSql = createMockSql(() => []);
    await finalizeRelatedSeedStatuses(linkSql, {
      seeds: [{ pin_id: pUncrawledA, campaign_links: [{ workspace_id: 2, folder_id: 15 }] }],
      callerLeaseToken: tok, checkSeedsFailed: true, markCampaignPinGraphSeedStatus: async () => {}
    });
    assert.equal(linkSql.calls.some((c) => /SELECT cs\.pin_id FROM cluster_seeds cs/i.test(c.sql)), false);
    const linkFail = linkSql.calls.find((c) => /UPDATE campaign_pin_graph_seeds cpgs[\s\S]*jsonb_to_recordset/i.test(c.sql));
    assert.ok(linkFail, 'Fallback campaign_links path must run set-based jsonb_to_recordset UPDATE');

    // --job=finalize with CHECK_SEEDS_RESULT=failure runs finalize BEFORE releasing callerLeaseToken (and falls back to token-only release when seeds empty)
    const finOrder = [];
    const finSql = createMockSql((q) => {
      if (/UPDATE campaign_pin_graph_seeds cpgs[\s\S]*SET status = 'failed'/i.test(q)) finOrder.push('fail_cpgs');
      if (/UPDATE cluster_seeds[\s\S]*crawl_lease_token = NULL/i.test(q)) finOrder.push('release_lease');
      if (/FROM cluster_seeds[\s\S]*crawl_lease_token = /i.test(q)) return [{ pin_id: pUncrawledA }];
      return [];
    });
    await withEnvOverrides({
      CRAWL_MODE: 'seed_deep', WORKSPACE_ID: '2', FOLDER_ID: '15',
      CHECK_SEEDS_RESULT: 'failure', DISPATCH_LEASE_TOKEN: tok, TARGET_PIN_IDS: pUncrawledA, MANIFEST_KEY: ''
    }, async () => {
      await runClusterIntelligenceMain({
        getSql: () => finSql, sql: finSql, sqlWithRetry: (fn) => fn(),
        buildTargetPinSeeds: (ids) => ids.map((pin_id) => ({ pin_id })),
        jobMode: 'finalize', dispatchLeaseToken: tok
      });
    });
    assert.deepEqual(finOrder, ['fail_cpgs', 'release_lease']);
  });
});

describe('257.6 [P1-4] Dossier force_recrawl & Swept Watchlist Live Queued + Strict parseFiniteNonNeg', () => {
  it('preserves has_crawled on force_recrawl cpgs, widens ww_own for swept paused watchlist pins, and rejects empty/boolean/array coercions in rule-evaluator', async () => {
    const sql = createMockSql(() => [{
      seed_count: 1, has_crawled: true, ws_last_crawled_at: '2026-04-19T00:00:00.000Z',
      seed_status: 'queued', total_related_pins: 1, nodes_json: [], reverse_edges_json: [], arbitrage_json: null
    }]);
    const ctx = await loadPinRelatedPinsContext(sql, '710000000001', { workspaceId: 2 });
    assert.deepEqual([ctx.seed_status, ctx.last_crawled_at], ['queued', '2026-04-19T00:00:00.000Z']);
    const q = sql.calls[0].sql;
    assert.match(q, /\(cpgs\.status = 'crawled' OR cpgs\.last_crawled_at IS NOT NULL\) AS is_crawled/i);
    assert.match(q, /cpgs_own\.status = 'crawled' OR cpgs_own\.last_crawled_at IS NOT NULL/i);
    assert.match(q, /ww_own\.is_paused = FALSE OR ww_own\.last_swept_at IS NOT NULL/i);

    // Strict parseFiniteNonNeg rejects "", "   ", true, false, [], {}, NaN, Infinity, -1 (no Number("") -> 0 or Number(true) -> 1 coercion!)
    for (const badVal of ['', '   ', true, false, [], {}, NaN, Infinity, -1]) {
      const rec = buildMasterRecordFromRelatedCandidate({ candidate_pin_id: '710000000002', saves: badVal, repins: badVal });
      assert.deepEqual([rec.save_count, rec.repin_count], [null, null], `Bad numeric ${JSON.stringify(badVal)} must yield null`);
      assert.equal(evaluatePinGraphCandidateRules({ candidate_pin_id: '710000000002', saves: badVal, repins: 50, age_days: 5 }, { max_pin_age_days: 30, min_saves: 1, min_repins: 0 }), false);
      assert.equal(evaluatePinGraphCandidateRules({ candidate_pin_id: '710000000002', saves: 50, repins: 50, age_days: badVal }, { max_pin_age_days: 30, min_saves: 10, min_repins: 0 }), false);
    }
    // Valid numeric strings & Evergreen 0 still pass cleanly
    const validRec = buildMasterRecordFromRelatedCandidate({ candidate_pin_id: '710000000002', saves: '250', repins: 0 });
    assert.deepEqual([validRec.save_count, validRec.repin_count], [250, 0]);
    assert.equal(evaluatePinGraphCandidateRules({ candidate_pin_id: '710000000002', saves: '250', repins: null, age_days: null }, { max_pin_age_days: 0, min_saves: 100, min_repins: 0 }), true);
  });
});

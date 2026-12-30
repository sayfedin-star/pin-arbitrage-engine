/**
 * tests/184-pr39-track-c-workflows-and-creator-cleanup.test.mjs
 *
 * PR #39 Track C Behavioral & Workflow Hygiene Verification (`<= 490 NL`, LF-only, 0 `node:fs`):
 *  1. Live workflow contracts: `phase1a-serp` `PG_POOL_MAX: '2'` exemption, `skip_wakeup`
 *     strictly `workflow_call`-only (`<= 10` `workflow_dispatch` inputs), post-preflight
 *     `skip_wakeup: 'true'` / `skip-wakeup: 'true'` across `overnight-orchestrator.yml`,
 *     and Target #6 removal of duplicate matrix env fields in `keyword-intelligence-velocity.yml`.
 *  2. Synthetic negative hygiene locks in `workflow-hygiene-check.mjs`:
 *     - Accepts `PG_POOL_MAX: '2'` ONLY on `keyword-intelligence-velocity.yml [job:phase1a-serp]`
 *     - Rejects `'1'` / `'3'` on `phase1a-serp`
 *     - Rejects `'2'` on EVERY other 20-shard matrix job (`phase1b-velocity`, `crawl-fleet`,
 *       `harvest-shard`, `sync-metrics`, `enrich-domains`, `hunter-fleet`, `crawl-seeds`, `enrich-candidates`)
 *     - Rejects `> 10` `workflow_dispatch` inputs on `keyword-intelligence-velocity.yml` and `crawler-pipeline.yml`
 *  3. Target #3 Creator Mode-A Phase-2 deletion, overnight dedup shim removal, and full
 *     daytime Mode B (`single_account_swarm`) & Mode C (`multi_account_batch`) continuity.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import {
  EXPECTED_WORKFLOWS,
  countWorkflowDispatchInputs,
  splitWorkflowJobs,
  splitJobSteps,
  normalizeStepLines,
  scanYamlSectionEntries,
  hasYamlKeyInSection,
  SETUP_BRIDGE_ACTION_RE
} from '../scripts/lib/workflow-hygiene-rules.mjs';
import { runCreatorVelocityWorker } from '../scripts/creator-velocity-crawler.mjs';
import { runModeACreatorSweep } from '../scripts/lib/creator-velocity-phase1b.mjs';
import { runSingleAccountSwarm } from '../scripts/lib/creator-velocity-swarm.mjs';
import { runMultiAccountBatchWorker } from '../scripts/lib/creator-velocity-worker-slices.mjs';
import {
  resolveCreatorForceRefresh,
  buildCreatorPhase2FreshnessClause,
  isWithinCreatorPidgetsDedupWindow
} from '../scripts/lib/creator-velocity-velocity.mjs';
import {
  createMockSql,
  loadWorkflowText,
  withTempSyntheticRepo
} from './helpers/mock-harness.mjs';

const SETUP_NODE_SHA = 'actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444';
const CACHE_SHA = 'actions/cache@caa296126883cff596d87d8935842f9db880ef25';

async function buildLiveBaselineRepoMap() {
  const wfEntries = await Promise.all(
    EXPECTED_WORKFLOWS.map(async (name) => [`.github/workflows/${name}`, await loadWorkflowText(name)])
  );
  return {
    ...Object.fromEntries(wfEntries),
    '.github/actions/setup-db-bridge/action.yml': [
      'inputs:', '  machine-id:', "    default: ''", '  db-hostname:', "    default: ''",
      '  shard-index:', "    default: ''",
      'runs:', "  using: 'node24'", "  main: 'main.mjs'", "  post: 'post.mjs'", "  post-if: 'always()'"
    ].join('\n') + '\n',
    '.github/actions/setup-db-bridge/main.mjs': 'export {};\n',
    '.github/actions/setup-db-bridge/post.mjs': 'export {};\n',
    '.github/actions/setup-pae-node/action.yml': [
      'runs:', "  using: 'composite'", '  steps:',
      `    - uses: ${SETUP_NODE_SHA} # v5.0.0`,
      `    - uses: ${CACHE_SHA} # v5.1.0`,
      '      with:', '        path: node_modules',
      "        key: ${{ hashFiles('package.json', 'package-lock.json', 'scripts/patch-postgres.mjs') }}",
      '    - shell: bash', '      run: npm ci --omit=dev'
    ].join('\n') + '\n',
    '.github/actions/notify-fanout/action.yml': [
      'inputs:', '  app-public-url:', '    required: true', '  api-secret-key:', '    required: true',
      '  scopes:', '    required: true', 'runs:', "  using: 'node24'", "  main: 'main.mjs'"
    ].join('\n') + '\n',
    '.github/actions/notify-fanout/main.mjs': 'export {};\n'
  };
}

function getSectionBlock(yamlText, sectionName) {
  const lines = String(yamlText || '').split('\n');
  const start = lines.findIndex((l) => new RegExp(`^  ${sectionName}:\\s*(?:#.*)?$`).test(l));
  if (start === -1) return '';
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\S/.test(lines[i]) || /^  [a-zA-Z0-9_-]+:/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

function replaceJobPoolMax(yamlText, jobName, newPoolVal) {
  const lines = String(yamlText || '').split('\n');
  const jobHeaderIdx = lines.findIndex((l) => l === `  ${jobName}:`);
  assert.ok(jobHeaderIdx !== -1, `Job ${jobName} not found`);
  let endIdx = lines.length;
  for (let i = jobHeaderIdx + 1; i < lines.length; i++) {
    if (/^  [a-zA-Z0-9_-]+:\s*(?:#.*)?$/.test(lines[i]) || /^[a-zA-Z0-9_-]+:/.test(lines[i])) {
      endIdx = i;
      break;
    }
  }
  let replaced = false;
  for (let i = jobHeaderIdx + 1; i < endIdx; i++) {
    if (/^      PG_POOL_MAX:\s*['"]?\d+['"]?\s*$/.test(lines[i])) {
      lines[i] = `      PG_POOL_MAX: '${newPoolVal}'`;
      replaced = true;
      break;
    }
  }
  assert.equal(replaced, true, `PG_POOL_MAX line not found inside job ${jobName}`);
  return lines.join('\n');
}

function findSetupBridgeStep(jobLines) {
  const { steps } = splitJobSteps(jobLines || []);
  const found = steps.find((s) => SETUP_BRIDGE_ACTION_RE.test(s.join('\n')));
  assert.ok(found, 'Expected setup-db-bridge step');
  return found;
}

describe('184.1 Live Workflow Hygiene, skip_wakeup Wiring & Target #6 Matrix Dedup', () => {
  it('passes live 10-workflow hygiene and enforces PG_POOL_MAX, workflow_call-only skip_wakeup, overnight skip_wakeup & Target #6', async () => {
    const live = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.deepEqual([live.ok, live.workflowCount, live.dbJobCount, live.setupActionCount, live.errors.length], [true, 10, 27, 27, 0]);

    const kwi = await loadWorkflowText('keyword-intelligence-velocity.yml');
    const cr = await loadWorkflowText('crawler-pipeline.yml');
    const ov = await loadWorkflowText('overnight-orchestrator.yml');

    // 1. workflow_dispatch stays <= 10 inputs; skip_wakeup is strictly workflow_call-only
    assert.equal(countWorkflowDispatchInputs(kwi), 10);
    assert.equal(countWorkflowDispatchInputs(cr), 9);
    assert.equal(getSectionBlock(kwi, 'workflow_dispatch').includes('skip_wakeup:'), false, 'Daily Pulse must NOT add skip_wakeup to workflow_dispatch');
    assert.equal(getSectionBlock(cr, 'workflow_dispatch').includes('skip_wakeup:'), false, 'Creator Sync must NOT add skip_wakeup to workflow_dispatch');
    assert.match(getSectionBlock(kwi, 'workflow_call'), /skip_wakeup:[\s\S]*?type:\s*string[\s\S]*?default:\s*'false'/);
    assert.match(getSectionBlock(cr, 'workflow_call'), /skip_wakeup:[\s\S]*?type:\s*string[\s\S]*?default:\s*'false'/);

    // Stage 0 dispatch setup-db-bridge wires skip-wakeup expression in both workflows
    for (const [label, wfText] of [['keyword-intelligence-velocity.yml', kwi], ['crawler-pipeline.yml', cr]]) {
      const dispatchJob = splitWorkflowJobs(wfText).get('dispatch');
      const bridgeStep = findSetupBridgeStep(dispatchJob);
      const secIndent = (bridgeStep[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2;
      assert.equal(
        hasYamlKeyInSection(normalizeStepLines(bridgeStep), secIndent, 'with', 'skip-wakeup', /^\$\{\{\s*inputs\.skip_wakeup\s*\|\|\s*'false'\s*\}\}$/),
        true,
        `${label} [job:dispatch] must wire skip-wakeup: \${{ inputs.skip_wakeup || 'false' }}`
      );
    }

    // Stage 0 dispatch step in Daily Pulse forwards FORCE_REFRESH & FORCE_DEEP_REFRESH so forced runs size Phase 1B accurately
    const kwiJobs = splitWorkflowJobs(kwi);
    const dispatchRunStep = splitJobSteps(kwiJobs.get('dispatch')).steps.find((s) => s.join('\n').includes('keyword-fleet.mjs --stage=dispatch'));
    assert.ok(dispatchRunStep, 'keyword-intelligence-velocity.yml [job:dispatch] must invoke keyword-fleet.mjs --stage=dispatch');
    const dispatchRunIndent = (dispatchRunStep[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2;
    const dispatchEnvMap = new Map(scanYamlSectionEntries(normalizeStepLines(dispatchRunStep), dispatchRunIndent, 'env'));
    assert.equal(
      dispatchEnvMap.get('FORCE_REFRESH'),
      "${{ format('{0}', inputs.force_refresh) == 'true' && 'true' || 'false' }}",
      'Stage 0 dispatch must forward FORCE_REFRESH'
    );
    assert.equal(
      dispatchEnvMap.get('FORCE_DEEP_REFRESH'),
      "${{ format('{0}', inputs.force_deep_refresh) == 'true' && 'true' || 'false' }}",
      'Stage 0 dispatch must forward FORCE_DEEP_REFRESH'
    );

    // 2. PG_POOL_MAX: '2' on phase1a-serp, '1' on phase1b-velocity & crawl-fleet
    assert.equal(hasYamlKeyInSection(splitJobSteps(kwiJobs.get('phase1a-serp')).headerLines, 4, 'env', 'PG_POOL_MAX', /^['"]?2['"]?$/), true);
    assert.equal(hasYamlKeyInSection(splitJobSteps(kwiJobs.get('phase1b-velocity')).headerLines, 4, 'env', 'PG_POOL_MAX', /^['"]?1['"]?$/), true);
    assert.equal(hasYamlKeyInSection(splitJobSteps(splitWorkflowJobs(cr).get('crawl-fleet')).headerLines, 4, 'env', 'PG_POOL_MAX', /^['"]?1['"]?$/), true);

    // 3. Target #6 workflow-side pure duplicate matrix fields removed while MANIFEST_KEY + SERP/VELOCITY fallback stay intact
    for (const jobName of ['phase1a-serp', 'phase1b-velocity']) {
      const workerStep = splitJobSteps(kwiJobs.get(jobName)).steps.find((s) => s.join('\n').includes('keyword-velocity-crawler.mjs'));
      assert.ok(workerStep, `${jobName} must invoke keyword-velocity-crawler.mjs`);
      const secIndent = (workerStep[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2;
      const envMap = new Map(scanYamlSectionEntries(normalizeStepLines(workerStep), secIndent, 'env'));
      for (const removedKey of ['KEYWORD_IDS', 'ALL_KEYWORD_IDS', 'ALL_SERP_KEYWORD_IDS']) {
        assert.equal(envMap.has(removedKey), false, `${jobName} must remove ${removedKey}`);
      }
      const stepText = workerStep.join('\n');
      for (const removedExpr of ['matrix.keyword_ids', 'matrix.all_keyword_ids', 'matrix.all_serp_keyword_ids']) {
        assert.equal(stepText.includes(removedExpr), false, `${jobName} must remove ${removedExpr}`);
      }
      for (const keptKey of ['MANIFEST_KEY', 'SERP_KEYWORD_IDS', 'VELOCITY_KEYWORD_IDS']) {
        assert.equal(envMap.has(keptKey), true, `${jobName} must keep ${keptKey}`);
      }
    }

    // 4. overnight-orchestrator.yml wires skip_wakeup: 'true' / skip-wakeup: 'true' on ALL post-preflight stages (keeping preflight wakeup enabled)
    const ovJobs = splitWorkflowJobs(ov);
    const preflightBridge = findSetupBridgeStep(ovJobs.get('preflight-guard'));
    const preIndent = (preflightBridge[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2;
    assert.equal(
      hasYamlKeyInSection(normalizeStepLines(preflightBridge), preIndent, 'with', 'skip-wakeup', /^['"]?true['"]?$/),
      false,
      'Stage 0 preflight-guard must NOT skip wakeup'
    );
    for (const callerStage of ['daily-pulse', 'phase1b-pass2', 'creator-sync', 'taxonomy-harvester', 'taxonomy-harvester-pass2', 'creator-profile-metrics', 'domain-intelligence']) {
      assert.equal(
        hasYamlKeyInSection(ovJobs.get(callerStage), 4, 'with', 'skip_wakeup', /^['"]?true['"]?$/),
        true,
        `overnight-orchestrator.yml [job:${callerStage}] must pass skip_wakeup: 'true'`
      );
    }
    for (const inlineStage of ['maintenance-retention', 'overnight-digest']) {
      const bridge = findSetupBridgeStep(ovJobs.get(inlineStage));
      const secIndent = (bridge[0].match(/^(\s*)-\s/)?.[1]?.length ?? 6) + 2;
      assert.equal(
        hasYamlKeyInSection(normalizeStepLines(bridge), secIndent, 'with', 'skip-wakeup', /^['"]?true['"]?$/),
        true,
        `overnight-orchestrator.yml [job:${inlineStage}] must pass skip-wakeup: 'true' on setup-db-bridge`
      );
    }
    assert.equal(/skip_wakeup:\s*['"]?false['"]?/.test(ov), false, 'overnight-orchestrator.yml must not leave any skip_wakeup: false');
  });
});

describe('184.2 Synthetic Hygiene Locks: phase1a-serp PG_POOL_MAX Exemption & <= 10 Dispatch Inputs', () => {
  it('accepts PG_POOL_MAX=2 ONLY on phase1a-serp, rejects 2 on every other Stage-1 matrix job, and enforces <= 10 dispatch inputs', async () => {
    const base = await buildLiveBaselineRepoMap();

    await withTempSyntheticRepo('pae-pr39c-ok-', base, (rootDir) => {
      const res = verifyWorkflowVaultAndDualModeHygiene(rootDir);
      assert.equal(res.ok, true, `Baseline synthetic repo failed: ${res.errors.join(' | ')}`);
    });

    // Reject PG_POOL_MAX: '1' and '3' on phase1a-serp
    for (const badPool of ['1', '3']) {
      const mutatedKwi = replaceJobPoolMax(base['.github/workflows/keyword-intelligence-velocity.yml'], 'phase1a-serp', badPool);
      await withTempSyntheticRepo('pae-pr39c-p1a-', { ...base, '.github/workflows/keyword-intelligence-velocity.yml': mutatedKwi }, (rootDir) => {
        assert.throws(
          () => verifyWorkflowVaultAndDualModeHygiene(rootDir),
          /keyword-intelligence-velocity\.yml \[job:phase1a-serp\]: expected PG_POOL_MAX: '2'/,
          `phase1a-serp must reject PG_POOL_MAX: '${badPool}'`
        );
      });
    }

    // Reject PG_POOL_MAX: '2' on EVERY 20-shard Zone-B / other Stage-1 matrix job
    const strictOnePoolJobs = [
      ['keyword-intelligence-velocity.yml', 'phase1b-velocity'],
      ['crawler-pipeline.yml', 'crawl-fleet'],
      ['taxonomy-harvester.yml', 'harvest-shard'],
      ['creator-profile-metrics.yml', 'sync-metrics'],
      ['domain-intelligence.yml', 'enrich-domains'],
      ['newborn-hunter.yml', 'hunter-fleet'],
      ['related-pins-crawler.yml', 'crawl-seeds'],
      ['related-pins-crawler.yml', 'enrich-candidates']
    ];
    for (const [wfName, jobName] of strictOnePoolJobs) {
      const rel = `.github/workflows/${wfName}`;
      const mutated = replaceJobPoolMax(base[rel], jobName, '2');
      await withTempSyntheticRepo('pae-pr39c-z1-', { ...base, [rel]: mutated }, (rootDir) => {
        assert.throws(
          () => verifyWorkflowVaultAndDualModeHygiene(rootDir),
          new RegExp(`${wfName.replace('.', '\\.')} \\[job:${jobName}\\]: expected PG_POOL_MAX: '1'`),
          `${wfName} [job:${jobName}] must reject PG_POOL_MAX: '2'`
        );
      });
    }

    // Reject > 10 workflow_dispatch inputs on keyword-intelligence-velocity.yml (e.g., accidentally adding skip_wakeup to workflow_dispatch)
    const kwi11Inputs = base['.github/workflows/keyword-intelligence-velocity.yml'].replace(
      "      trigger_source:\n        description: 'Dispatch origin: manual, self_resume, fanout, or overnight'",
      "      skip_wakeup:\n        description: 'Bad 11th dispatch input'\n        required: false\n        type: string\n        default: 'false'\n      trigger_source:\n        description: 'Dispatch origin: manual, self_resume, fanout, or overnight'"
    );
    await withTempSyntheticRepo('pae-pr39c-kwi11-', { ...base, '.github/workflows/keyword-intelligence-velocity.yml': kwi11Inputs }, (rootDir) => {
      assert.throws(
        () => verifyWorkflowVaultAndDualModeHygiene(rootDir),
        /keyword-intelligence-velocity\.yml: declares 11 workflow_dispatch inputs \(max 10\)/
      );
    });

    // Reject > 10 workflow_dispatch inputs on crawler-pipeline.yml
    const cr11Inputs = base['.github/workflows/crawler-pipeline.yml'].replace(
      "      trigger_source:\n        description: 'Dispatch origin: manual, fanout, or overnight'",
      "      extra_one:\n        type: string\n        default: ''\n      extra_two:\n        type: string\n        default: ''\n      trigger_source:\n        description: 'Dispatch origin: manual, fanout, or overnight'"
    );
    await withTempSyntheticRepo('pae-pr39c-cr11-', { ...base, '.github/workflows/crawler-pipeline.yml': cr11Inputs }, (rootDir) => {
      assert.throws(
        () => verifyWorkflowVaultAndDualModeHygiene(rootDir),
        /crawler-pipeline\.yml: declares 11 workflow_dispatch inputs \(max 10\)/
      );
    });
  });
});

describe('184.3 Target #3 Creator Mode-A Phase-2 Deletion & Daytime Mode B/C Continuity', () => {
  it('runs Mode A Phase 1A + Phase 1B with zero Phase-2 tracked-pin queries and strips overnight dedup shim', async () => {
    const sql = createMockSql(() => []);
    const sweepRes = await runModeACreatorSweep(
      sql,
      [{ id: 10, username: 'alpha_creator' }],
      { crawlMode: 'refresh', workspaceIdInput: 1, maxPages: 3, personalBoardsOnly: true },
      {
        loadWatchlistCreatorContextFn: async () => ({ fullSweepDueMap: new Map(), dailyMetricsBlockedUsernames: new Set() }),
        runPhase1ABatchPulseFn: async () => ({ accountsProcessed: 1, flushedCount: 1, failedBatches: 0, droppedCreators: 0, deadIds: new Set(), prunedCount: 0 }),
        runPhase1BWatchlistFullSweepFn: async () => ({ eligibleCount: 0, attemptedCount: 0, sweptCount: 0, stampedCount: 0, skippedCount: 1, errors: [] })
      }
    );
    assert.equal(sweepRes.aborted, false);
    assert.equal('phase2Res' in sweepRes, false, 'Mode A must no longer return phase2Res');
    assert.equal(sql.calls.some((c) => /workspace_creator_tracked_pins/i.test(c.sql)), false, 'Mode A must perform 0 Phase-2 tracked pin SQL queries');

    const pulseOnlyRes = await runModeACreatorSweep(
      sql,
      [{ id: 10, username: 'alpha_creator' }],
      { crawlMode: 'pulse_only', workspaceIdInput: 1 },
      {
        loadWatchlistCreatorContextFn: async () => ({ fullSweepDueMap: new Map(), dailyMetricsBlockedUsernames: new Set() }),
        runPhase1ABatchPulseFn: async () => ({ accountsProcessed: 1, flushedCount: 1, failedBatches: 0, droppedCreators: 0, deadIds: new Set(), prunedCount: 0 })
      }
    );
    assert.equal(pulseOnlyRes.phase1bRes.skippedReason, 'pulse_only');
    assert.equal('phase2Res' in pulseOnlyRes, false);

    // Overnight dedup shim removed from creator-velocity-velocity.mjs
    assert.equal(resolveCreatorForceRefresh({ env: { GITHUB_EVENT_NAME: 'workflow_dispatch', TRIGGER_SOURCE: 'overnight' } }), true);
    assert.equal(resolveCreatorForceRefresh({ env: { GITHUB_EVENT_NAME: 'workflow_dispatch', TRIGGER_SOURCE: 'overnight', FORCE_REFRESH: 'false' } }), false);
    const clauseSql = createMockSql(() => []);
    await clauseSql`SELECT 1 WHERE ${buildCreatorPhase2FreshnessClause(clauseSql, { forceRefresh: false, env: { TRIGGER_SOURCE: 'overnight' } })}`;
    assert.equal(/hydration_attempted_utc/i.test(clauseSql.calls[0]?.sql || ''), false);
    assert.match(clauseSql.calls[0]?.sql || '', /MAKE_INTERVAL\(mins =>/i);

    const nowMs = Date.parse('2026-12-23T06:00:00.000Z');
    assert.equal(isWithinCreatorPidgetsDedupWindow('2026-12-23T05:54:00.000Z', nowMs), true);
    assert.equal(isWithinCreatorPidgetsDedupWindow('2026-12-23T03:00:00.000Z', nowMs), false);
  });

  it('keeps daytime Mode B (single_account_swarm) and Mode C (multi_account_batch) 100% intact via direct imports and worker entrypoint', async () => {
    // Mode B direct import from creator-velocity-swarm.mjs
    const modeBEvents = [];
    const modeBSql = createMockSql((q) => {
      if (/SELECT id, username FROM competitor_profiles/i.test(q)) return [{ id: 71, username: 'mode_b_chef' }];
      if (/FROM competitor_boards/i.test(q)) return [{ board_id: 'b_71', name: 'Dinners', url: '/mode_b_chef/dinners/', metadata: {} }];
      if (/FROM competitor_board_pins cbp/i.test(q)) return [];
      return [];
    });
    await runSingleAccountSwarm(
      modeBSql,
      { targetAccountInput: 'mode_b_chef', accountIdInput: 71, workspaceIdInput: 2, crawlMode: 'sharded_boards', workerIndex: 0, workerTotal: 1, env: {} },
      {
        syncCompetitorProfileFn: async () => { modeBEvents.push('profile'); return { id: 71, username: 'mode_b_chef' }; },
        syncCompetitorBoardsFn: async () => { modeBEvents.push('boards'); return { ok: true }; },
        syncCompetitorPinsFn: async () => { modeBEvents.push('pins'); return { ok: true }; },
        syncCompetitorBoardPinsFn: async (_s, _id, _u, b) => { modeBEvents.push(`board:${b.board_id}`); return { ok: true }; },
        stampWatchlistCreatorSweepFn: async () => { modeBEvents.push('stamp'); return []; }
      }
    );
    assert.deepEqual(modeBEvents, ['profile', 'boards', 'pins', 'board:b_71', 'stamp']);
    assert.ok(modeBSql.calls.some((c) => /FROM competitor_board_pins cbp/i.test(c.sql)), 'Mode B must still run catalog slice query');

    // Mode C multi_account_batch worker executes full profile -> boards -> created pins -> board crawl -> batch tracked-pin slice
    const modeCEvents = [];
    const modeCSql = createMockSql((q) => {
      if (/FROM competitor_boards/i.test(q)) return [{ board_id: 'b_81', name: 'Salads', url: '/mode_c_chef/salads/', metadata: {} }];
      if (/FROM public\.workspace_creator_tracked_pins wctp/i.test(q)) return [];
      return [];
    });
    const modeCRes = await runMultiAccountBatchWorker(
      modeCSql,
      [{ id: 81, username: 'mode_c_chef' }],
      { crawlMode: 'sharded_boards', workspaceIdInput: 2, workerIndex: 0, workerTotal: 1 },
      {
        syncCompetitorProfileFn: async () => { modeCEvents.push('profile'); return { ok: true }; },
        syncCompetitorBoardsFn: async () => { modeCEvents.push('boards'); return { ok: true }; },
        syncCompetitorPinsFn: async () => { modeCEvents.push('pins'); return { ok: true }; },
        syncCompetitorBoardPinsFn: async (_s, _id, _u, b) => { modeCEvents.push(`board:${b.board_id}`); return { ok: true }; },
        stampWatchlistCreatorSweepFn: async () => { modeCEvents.push('stamp'); return [{ id: 1 }]; }
      }
    );
    assert.deepEqual(modeCEvents, ['profile', 'boards', 'pins', 'board:b_81', 'stamp']);
    assert.deepEqual([modeCRes.mode, modeCRes.accountsProcessed, modeCRes.boardsCrawled, modeCRes.stampedCount], ['multi_account_batch', 1, 1, 1]);
    assert.ok(modeCSql.calls.some((c) => /FROM public\.workspace_creator_tracked_pins wctp/i.test(c.sql)), 'Mode C must keep its tracked-pins Phase-2 slice intact');

    // Worker entrypoint MODE='creator_sweep' runs cleanly with 0 assigned accounts and returns { phase1aRes, phase1bRes }
    const emptyWorkerRes = await runCreatorVelocityWorker({
      sql: createMockSql(() => []),
      env: { MODE: 'creator_sweep', ACCOUNT_IDS: '', WORKSPACE_ID: '1' }
    });
    assert.equal('phase2Res' in emptyWorkerRes, false);
    assert.deepEqual([emptyWorkerRes.phase1aRes.accountsProcessed, emptyWorkerRes.phase1bRes.eligibleCount], [0, 0]);
  });
});

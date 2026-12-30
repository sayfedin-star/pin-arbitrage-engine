/**
 * tests/104-workflow-ws-bridge-hygiene.test.mjs
 *
 * Dedicated offline unit, static closure & real child-subprocess E2E suite (< 420 LOC, 0 node:fs):
 *   1. Live repo audit of all 8 workflows, all 22 DB-connected jobs invoking Node 24
 *      `.github/actions/setup-db-bridge`, `ubuntu-slim` notify job, Stage 0 30m timeouts,
 *      zero hardcoded machine IDs, zero manual PID cleanup blocks, zero crawler `INSTABOX_*` env,
 *      and 100% bare-Node static closure of `main.mjs` & `post.mjs` (0 imports into `scripts/instabox/`).
 *   2. Negative synthetic regression coverage across all modernized workflow & action rules.
 *   3. Direct behavioral & real child-subprocess E2E execution of `.github/actions/setup-db-bridge/{main,post}.mjs`
 *      across all 3 transport tiers (Tier 1 `cloudflared`, Tier 2 WS bridge, Tier 3 direct DSN),
 *      both WITH and WITHOUT a capsule CLI present (100% passing even if `scripts/instabox/` is deleted).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isBuiltin } from 'node:module';

import { inspectStaticImportClosure } from '../scripts/lib/dag-file-hygiene.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import { withTempSyntheticRepo } from './helpers/mock-harness.mjs';
import {
  runSetupDbBridgeBehavioralTests,
  runSetupDbBridgeSubprocessE2eTests
} from './helpers/setup-db-bridge-e2e-tests.mjs';
import { runSetupDbBridgeCapsuleSubprocessE2eTests } from './helpers/setup-db-bridge-capsule-subprocess-e2e-tests.mjs';
import {
  buildNotifyPayloadForTest,
  runNotifyFanoutForTest
} from '../.github/actions/notify-fanout/main.mjs';

const EXPECTED_27_DB_JOBS = Object.freeze([
  'cookie-probe.yml:probe-cookies',
  'crawler-pipeline.yml:consolidate',
  'crawler-pipeline.yml:crawl-fleet',
  'crawler-pipeline.yml:dispatch',
  'creator-profile-metrics.yml:finalize-and-notify',
  'creator-profile-metrics.yml:plan-metrics',
  'creator-profile-metrics.yml:sync-metrics',
  'domain-intelligence.yml:enrich-domains',
  'domain-intelligence.yml:plan-domains',
  'keyword-intelligence-velocity.yml:consolidate',
  'keyword-intelligence-velocity.yml:dispatch',
  'keyword-intelligence-velocity.yml:phase1a-serp',
  'keyword-intelligence-velocity.yml:phase1b-velocity',
  'newborn-hunter.yml:consolidate',
  'newborn-hunter.yml:dispatch',
  'newborn-hunter.yml:hunter-fleet',
  'overnight-orchestrator.yml:maintenance-retention',
  'overnight-orchestrator.yml:overnight-digest',
  'overnight-orchestrator.yml:preflight-guard',
  'related-pins-crawler.yml:check-seeds',
  'related-pins-crawler.yml:consolidate',
  'related-pins-crawler.yml:crawl-seeds',
  'related-pins-crawler.yml:enrich-candidates',
  'related-pins-crawler.yml:plan-enrich',
  'taxonomy-harvester.yml:finalize-and-notify',
  'taxonomy-harvester.yml:harvest-shard',
  'taxonomy-harvester.yml:plan-fleet'
]);

const CANONICAL_APP_URL_EXPR = "${{ vars.APP_PUBLIC_URL || secrets.APP_PUBLIC_URL || 'https://app.hymum.com' }}";

function makeGoodActionYml() {
  return [
    "name: 'Setup Database Bridge'",
    'inputs:',
    '  machine-id:',
    "    default: ''",
    '  db-hostname:',
    "    default: ''",
    'runs:',
    "  using: 'node24'",
    "  main: 'main.mjs'",
    "  post: 'post.mjs'",
    "  post-if: 'always()'"
  ].join('\n');
}

function makeGoodBridgeStep({
  includeApiKey = true,
  appUrlExpr = CANONICAL_APP_URL_EXPR,
  includeStepDbUrl = true
} = {}) {
  const lines = [
    '      - name: Setup Database Bridge',
    '        uses: ./.github/actions/setup-db-bridge'
  ];
  if (includeStepDbUrl) {
    lines.push('        env:', '          DATABASE_URL: ${{ secrets.DATABASE_URL }}');
  }
  lines.push(
    '        with:',
    '          instabox-api-key: ${{ secrets.INSTABOX_API_KEY }}',
    '          machine-id: ${{ secrets.INSTABOX_MACHINE_ID || vars.INSTABOX_MACHINE_ID }}',
    "          db-hostname: ${{ vars.DB_HOSTNAME || '' }}"
  );
  if (appUrlExpr !== null) lines.push(`          app-public-url: ${appUrlExpr}`);
  if (includeApiKey) lines.push('          api-secret-key: ${{ secrets.API_SECRET_KEY }}');
  return lines.join('\n');
}

function makeBaseWorkflows() {
  return {
    'ci.yml': [
      'jobs:',
      '  deploy_and_verify:',
      '    steps:',
      '      - name: 3. Automated Deploy',
      '        run: |',
      '          if [ ! -f scripts/instabox/cli.mjs ]; then exit 0; fi',
      '          node scripts/instabox/cli.mjs deploy',
      '      - name: 4. Post-Deploy Live Read-Only Verification',
      '        env:',
      `          APP_PUBLIC_URL: ${CANONICAL_APP_URL_EXPR}`,
      '        run: node scripts/verify-live-readonly.mjs',
      '      - name: 5. Optional Host VM Read-Only Diagnostics',
      '        run: |',
      '          if [ ! -f scripts/instabox/cli.mjs ]; then exit 0; fi',
      '          node scripts/instabox/cli.mjs verify-live'
    ].join('\n') + '\n',
    'crawler-pipeline.yml': [
      'jobs:',
      '  dispatch:',
      '    timeout-minutes: 30',
      '    steps:',
      makeGoodBridgeStep(),
      '      - name: Run Dispatcher',
      '        run: node scripts/creator-fleet.mjs --stage=dispatch'
    ].join('\n') + '\n',
    'creator-profile-metrics.yml': [
      'jobs:',
      '  plan-metrics:',
      '    timeout-minutes: 30',
      '    steps:',
      makeGoodBridgeStep(),
      '  finalize-and-notify:',
      '    timeout-minutes: 30',
      '    steps:',
      makeGoodBridgeStep(),
      '      - run: for SCOPE in creators watchlist pins folders pulse; do echo $SCOPE; done'
    ].join('\n') + '\n',
    'domain-intelligence.yml': [
      'jobs:',
      '  plan-domains:',
      '    timeout-minutes: 30',
      '    steps:',
      makeGoodBridgeStep(),
      '  notify-cache:',
      '    runs-on: ubuntu-slim',
      '    steps:',
      '      - run: for SCOPE in domains pins folders pulse; do echo $SCOPE; done'
    ].join('\n') + '\n',
    'keyword-intelligence-velocity.yml': [
      'jobs:',
      '  dispatch:',
      '    timeout-minutes: 30',
      '    steps:',
      makeGoodBridgeStep(),
      '  phase1a-serp:',
      '    steps:',
      makeGoodBridgeStep(),
      '      - name: Run Worker',
      '        env:',
      '          COOKIE_ENCRYPTION_KEY: ${{ secrets.COOKIE_ENCRYPTION_KEY }}',
      '        run: node scripts/keyword-velocity-crawler.mjs',
      '  phase1b-velocity:',
      '    needs: [dispatch, phase1a-serp]',
      '    steps:',
      makeGoodBridgeStep(),
      '      - name: Run Phase 1B Worker',
      '        run: node scripts/keyword-velocity-crawler.mjs',
      '  consolidate:',
      '    steps:',
      makeGoodBridgeStep(),
      "      - name: Consolidate\n        if: needs.dispatch.outputs.task_count != '0' || inputs.intake_batch_id != ''",
      '        run: echo consolidate'
    ].join('\n') + '\n',
    'newborn-hunter.yml': [
      'on:',
      '  workflow_dispatch:',
      'jobs:',
      '  dispatch:',
      '    timeout-minutes: 30',
      '    steps:',
      makeGoodBridgeStep(),
      '  consolidate:',
      '    steps:',
      makeGoodBridgeStep(),
      '      - run: \'{scopes: ["newborn", "pulse", "folders", "domains", "creators", "keywords", "search", "pins"]}\''
    ].join('\n') + '\n',
    'overnight-orchestrator.yml': `on:\n  schedule:\n    - cron: '17 3 * * *'\nconcurrency:\n  group: overnight-turbo-train\n  cancel-in-progress: false\njobs:\n  daily-pulse:\n    uses: ./.github/workflows/keyword-intelligence-velocity.yml\n    with:\n      trigger_source: 'overnight'\n  maintenance-retention:\n    if: always() && !cancelled()\n    timeout-minutes: 20\n    env:\n      PG_POOL_MAX: '4'\n    steps:\n${makeGoodBridgeStep()}\n      - run: node scripts/maintenance-retention.mjs\n`,
    'related-pins-crawler.yml': [
      'on:',
      '  workflow_dispatch:',
      'jobs:',
      '  check-seeds:',
      '    timeout-minutes: 30',
      '    steps:',
      makeGoodBridgeStep(),
      '  crawl-seeds:',
      '    steps:',
      makeGoodBridgeStep(),
      '      - name: Crawl',
      '        env:',
      '          COOKIE_ENCRYPTION_KEY: ${{ secrets.COOKIE_ENCRYPTION_KEY }}',
      '        run: node scripts/cluster-intelligence.mjs --job=crawl'
    ].join('\n') + '\n',
    'taxonomy-harvester.yml': [
      'jobs:',
      '  plan-fleet:',
      '    timeout-minutes: 30',
      '    steps:',
      makeGoodBridgeStep(),
      '  harvest-shard:',
      '    steps:',
      makeGoodBridgeStep(),
      '      - name: 4. Execute Zero-Discovery Taxonomy Shard',
      '        run: node scripts/taxonomy-harvester.mjs --from-manifest',
      '  finalize-and-notify:',
      '    steps:',
      makeGoodBridgeStep(),
      '      - name: 4. Finalize',
      '        run: node scripts/taxonomy-harvester.mjs --finalize'
    ].join('\n') + '\n'
  };
}

describe('104. Node 24 setup-db-bridge Action, 27-Job Workflow Hygiene & Subprocess E2E', () => {
  it('1. verifies live repository Node 24 action, all 27 DB-connected jobs & bare-Node import closure (0 capsule AST imports)', () => {
    const live = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.deepEqual([live.ok, live.workflowCount, live.errors.length], [true, 10, 0]);
    assert.equal(live.dbJobCount, 27, 'All 27 DB-connected jobs across the fleet + overnight orchestrator + cookie-probe must be audited');
    assert.equal(live.setupActionCount, 27, 'All 27 DB-connected jobs must invoke ./.github/actions/setup-db-bridge');
    assert.deepEqual([...live.dbJobs].sort(), [...EXPECTED_27_DB_JOBS]);
    assert.equal(live.dbJobs.includes('creator-profile-metrics.yml:finalize-and-notify'), true);
    assert.equal(live.dbJobs.includes('domain-intelligence.yml:notify-cache'), false);

    // Bare-Node closure lock for .github/actions/{setup-db-bridge,notify-fanout}/*.mjs (0 third-party deps, 0 scripts/instabox/ imports)
    for (const entry of [
      '.github/actions/setup-db-bridge/main.mjs',
      '.github/actions/setup-db-bridge/post.mjs',
      '.github/actions/notify-fanout/main.mjs'
    ]) {
      const closure = inspectStaticImportClosure(entry, process.cwd());
      assert.equal(closure.ok, true, `${entry} closure failed: ${JSON.stringify(closure)}`);
      assert.deepEqual(closure.bareThirdPartySpecifiers, []);
      assert.deepEqual(closure.dynamicThirdPartySpecifiers, []);
      assert.deepEqual(closure.missingRelativeImports, []);
      assert.equal(
        closure.visitedFiles.some((f) => f.includes('scripts/instabox/') || f.includes('workers/wake-shield/')),
        false,
        `${entry} must NEVER statically or dynamically import scripts/instabox/ or workers/wake-shield/`
      );
      assert.ok(closure.builtinSpecifiers.every((s) => s.startsWith('node:') && isBuiltin(s)));
    }
  });

  it('2. rejects synthetic action.yml & workflow modernization regressions', async () => {
    const captureErr = async (workflows, actionYml) => {
      let msg = '';
      await withTempSyntheticRepo('pae-104-reg-', {
        '.github/actions/setup-db-bridge/action.yml': actionYml,
        '.github/actions/setup-db-bridge/main.mjs': 'export {};\n',
        '.github/actions/setup-db-bridge/post.mjs': 'export {};\n',
        ...Object.fromEntries(Object.entries(workflows).map(([k, v]) => [`.github/workflows/${k}`, v]))
      }, async (tmpRoot) => {
        try {
          verifyWorkflowVaultAndDualModeHygiene(tmpRoot);
        } catch (err) {
          msg = err.message;
        }
      });
      return msg;
    };

    const goodAct = makeGoodActionYml();
    // (a) Invalid action.yml (composite runtime, missing post/post-if, hardcoded machine ID)
    const badAct = "inputs:\n  machine-id:\n    default: 'm_agq2t32m5xv5joj67rqoze5h4u'\nruns:\n  using: 'composite'\n";
    const actMsg = await captureErr(makeBaseWorkflows(), badAct);
    assert.ok(actMsg.includes("using: 'node24'"));
    assert.ok(actMsg.includes("post: 'post.mjs'"));
    assert.ok(actMsg.includes('hardcode machine ID'));

    // (b) Missing api-secret-key / app-public-url / DATABASE_URL on setup-db-bridge (vs job-level DATABASE_URL allowed)
    const noApiKey = makeBaseWorkflows();
    noApiKey['crawler-pipeline.yml'] = ['jobs:', '  dispatch:', '    timeout-minutes: 30', '    steps:', makeGoodBridgeStep({ includeApiKey: false })].join('\n') + '\n';
    assert.ok((await captureErr(noApiKey, goodAct)).includes('api-secret-key'));

    const noAppUrl = makeBaseWorkflows();
    noAppUrl['newborn-hunter.yml'] = ['on:', '  workflow_dispatch:', 'jobs:', '  dispatch:', '    timeout-minutes: 30', '    steps:', makeGoodBridgeStep({ appUrlExpr: null }), '  consolidate:', '    steps:', makeGoodBridgeStep(), '      - run: \'{scopes: ["newborn", "pulse", "folders", "domains", "creators", "keywords", "search", "pins"]}\''].join('\n') + '\n';
    assert.ok((await captureErr(noAppUrl, goodAct)).includes('app-public-url'));

    const noDbUrl = makeBaseWorkflows();
    noDbUrl['domain-intelligence.yml'] = ['jobs:', '  plan-domains:', '    timeout-minutes: 30', '    steps:', makeGoodBridgeStep({ includeStepDbUrl: false }), '  notify-cache:', '    runs-on: ubuntu-slim', '    steps:', '      - run: for SCOPE in domains pins folders pulse; do echo $SCOPE; done'].join('\n') + '\n';
    assert.ok((await captureErr(noDbUrl, goodAct)).includes('DATABASE_URL'));

    const jobEnvDbUrl = makeBaseWorkflows();
    jobEnvDbUrl['domain-intelligence.yml'] = ['jobs:', '  plan-domains:', '    timeout-minutes: 30', '    env:', '      DATABASE_URL: ${{ secrets.DATABASE_URL }}', '    steps:', makeGoodBridgeStep({ includeStepDbUrl: false }), '  notify-cache:', '    runs-on: ubuntu-slim', '    steps:', '      - run: for SCOPE in domains pins folders pulse; do echo $SCOPE; done'].join('\n') + '\n';
    assert.equal((await captureErr(jobEnvDbUrl, goodAct)).includes('DATABASE_URL'), false);

    // (c) Manual PID cleanup, crawler INSTABOX_* env, hardcoded machine ID, redundant cache:'npm', non-ubuntu-slim, Stage 0 < 30m, schedule on manual workflow, un-gated ci.yml
    const dirty = makeBaseWorkflows();
    dirty['crawler-pipeline.yml'] += [
      '      - name: Bad Run Step',
      '        env:',
      '          INSTABOX_API_KEY: ${{ secrets.INSTABOX_API_KEY }}',
      '        run: echo /tmp/pae-cloudflared.pid'
    ].join('\n') + '\n';
    dirty['creator-profile-metrics.yml'] = dirty['creator-profile-metrics.yml']
      .replace('timeout-minutes: 30', 'timeout-minutes: 10');
    dirty['domain-intelligence.yml'] = dirty['domain-intelligence.yml']
      .replace('runs-on: ubuntu-slim', 'runs-on: ubuntu-latest');
    dirty['newborn-hunter.yml'] = "on:\n  schedule:\n    - cron: '0 0 * * *'\n  workflow_dispatch:\n" + dirty['newborn-hunter.yml'].slice(dirty['newborn-hunter.yml'].indexOf('jobs:'));
    dirty['keyword-intelligence-velocity.yml'] += '      - run: echo /api/newborn/scheduled-rehunt/trigger /api/watchlist/pins/scheduled-related/trigger\n';
    dirty['taxonomy-harvester.yml'] += [
      '      - uses: actions/setup-node@v5',
      '        with:',
      '          node-version: 22',
      "          cache: 'npm'",
      '      - uses: actions/cache@v5',
      '        with:',
      '          path: node_modules',
      '      - run: sudo dpkg -i /tmp/cloudflared.deb'
    ].join('\n') + '\n';
    dirty['ci.yml'] = 'jobs:\n  deploy_and_verify:\n    steps:\n      - run: curl https://api.instabox.sh/v1/machines/m_agq2t32m5xv5joj67rqoze5h4u/start\n';

    const dirtyMsg = await captureErr(dirty, goodAct);
    for (const expected of [
      'manual tunnel-PID cleanup', 'crawler run step must not inject InstaBox env',
      'ubuntu-slim', 'Stage 0 timeout-minutes must be >= 30',
      '0 schedule triggers', 'retired Step 8 Newborn trigger', 'retired /api/watchlist/pins/scheduled-related/trigger endpoint is forbidden across all workflows.',
      "redundant cache: 'npm'", 'inline cloudflared bash install',
      'hardcoded machine ID', 'file-existence gated'
    ]) {
      assert.ok(dirtyMsg.includes(expected), `Missing dirty error: ${expected}`);
    }

    // (d) Private SSH key exposure rejected + strictHardening + fleet parallelism checks
    const sshLeak = makeBaseWorkflows();
    sshLeak['ci.yml'] = sshLeak['ci.yml'].replace(
      'run: node scripts/verify-live-readonly.mjs',
      '  VPS_SSH_PRIVATE_KEY: ${{ secrets.VPS_SSH_PRIVATE_KEY }}\n        run: node scripts/verify-live-readonly.mjs'
    );
    const sshMsg = await captureErr(sshLeak, goodAct);
    assert.ok(sshMsg.includes('Step 4+') && sshMsg.includes('VPS_SSH_PRIVATE_KEY'));

    const strictMsg = await captureErr(makeBaseWorkflows(), goodAct);
    for (const expected of [
      'shard-index', 'Step 3 SSH deploy branch', 'VPS_DEPLOY_HOOK_URL',
      'fail closed (else exit 1)', 'Step 5 verify-live must inject canonical APP_PUBLIC_URL',
      'Stage 1 shard timeout-minutes must be >= 45',
      'DB-connected planner/consolidation timeout-minutes must be >= 30'
    ]) {
      assert.ok(strictMsg.includes(expected), `Missing strict error: ${expected}`);
    }

    const parMsg = await captureErr({
      'domain-intelligence.yml': "env:\n  PG_POOL_MAX: '2'\njobs:\n  enrich-domains:\n    strategy:\n      max-parallel: 5\n  notify-cache:\n    runs-on: ubuntu-slim\n    steps:\n      - uses: ./.github/actions/setup-pae-node\n      - name: 2. Invalidate VPS Domains Cache\n        uses: ./.github/actions/notify-fanout\n        with:\n          app-public-url: https://bad.example\n          workspace-id: '2'\n          workspace-id-mode: 'raw'\n",
      'creator-profile-metrics.yml': "env:\n  PG_POOL_MAX: '4'\njobs:\n  sync-metrics:\n    strategy:\n      max-parallel: 20\n  finalize-and-notify:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n",
      'crawler-pipeline.yml': "jobs:\n  crawl-fleet:\n    strategy:\n      max-parallel: 20\n    steps:\n      - run: echo bun.lock\n",
      'related-pins-crawler.yml': "on:\n  workflow_dispatch:\njobs:\n  crawl-seeds:\n    strategy:\n      max-parallel: 20\n    steps:\n      - env:\n          MAX_PAGES: ${{ inputs.max_pages || '60' }}\n        run: node scripts/cluster-intelligence.mjs --job=crawl\n"
    }, goodAct);
    for (const expected of [
      'max-parallel: 20',
      "PG_POOL_MAX: '2'",
      'must wire workspace-id:',
      'must NOT set workspace-id-mode: raw',
      'must not invoke setup-pae-node',
      'missing COMPACT_MATRIX',
      "must not hardcode '60' fallback",
      'missing bun.lock',
      'setup-pae-node/action.yml',
      'notify-fanout/action.yml',
      'notify-fanout must wire canonical app-public-url'
    ]) {
      assert.ok(parMsg.includes(expected), `Missing W1-A hygiene error: ${expected}\nGot: ${parMsg}`);
    }
    assert.equal(parMsg.includes("domain-intelligence.yml: expected top-level PG_POOL_MAX"), false, "top-level PG_POOL_MAX: '2' must be accepted");

    let badSetupNodeMsg = '';
    await withTempSyntheticRepo('pae-104-bad-node-', {
      '.github/actions/setup-db-bridge/action.yml': goodAct,
      '.github/actions/setup-db-bridge/main.mjs': 'export {};\n',
      '.github/actions/setup-db-bridge/post.mjs': 'export {};\n',
      '.github/actions/setup-pae-node/action.yml': "runs:\n  using: 'composite'\n  steps:\n    - uses: actions/setup-node@v5\n      with:\n        cache: 'npm'\n    - uses: actions/cache@v5\n      with:\n        path: node_modules\n        key: ${{ hashFiles('bun.lock') }}\n"
    }, async (tmpRoot) => {
      try { verifyWorkflowVaultAndDualModeHygiene(tmpRoot); } catch (err) { badSetupNodeMsg = err.message; }
    });
    for (const expected of ["redundant cache: 'npm'", "include 'package.json'", "include 'package-lock.json'", "include 'scripts/patch-postgres.mjs'", 'missing bun.lock', '--omit=dev']) {
      assert.ok(badSetupNodeMsg.includes(expected), `Missing setup-pae-node error: ${expected}`);
    }
  });

  it('3. verifies hyphenated INPUT_* precedence, Tier 1 cloudflared provisioning, GITHUB_STATE & post cleanup behaviorally', async () => {
    await runSetupDbBridgeBehavioralTests();
  });

  it('4. executes .github/actions/setup-db-bridge/{main,post}.mjs real child subprocesses end-to-end across all tiers (capsule-present & capsule-absent)', async () => {
    await runSetupDbBridgeSubprocessE2eTests();
  });

  it('5. verifies tunnel-first strict lease persistence & real on-disk capsule CLI subprocesses (acquire-lease, post release, recover --shard-index & fail-open 429)', async () => {
    await runSetupDbBridgeCapsuleSubprocessE2eTests();
  });

  it('6. verifies bare Node 24 notify-fanout action payload building, global invalidation, auth headers, retries & secret redaction', async () => {
    const globalPayload = buildNotifyPayloadForTest({
      'INPUT_EVENT': 'domain_intelligence',
      'INPUT_SCOPES': '["domains", "pins", "folders", "pulse"]'
    });
    assert.deepEqual(globalPayload, { event: 'domain_intelligence', scopes: ['domains', 'pins', 'folders', 'pulse'] });
    assert.equal('workspace_id' in globalPayload, false);

    const fanoutPayload = buildNotifyPayloadForTest({
      'INPUT_SOURCE': 'newborn_hunter',
      'INPUT_SCOPES': 'newborn,pulse',
      'INPUT_WORKSPACE-ID': '7',
      'INPUT_FOLDER-ID': '12',
      'INPUT_RUN-ID': '99',
      'INPUT_INTAKE-BATCH-ID': 'intake_ws_7_b1'
    });
    assert.deepEqual(fanoutPayload, {
      source: 'newborn_hunter', scopes: ['newborn', 'pulse'],
      workspace_id: 7, folder_id: 12, run_id: 99, intake_batch_id: 'intake_ws_7_b1'
    });

    const rawWsPayload = buildNotifyPayloadForTest({
      'INPUT_SOURCE': 'schedule', 'INPUT_WORKSPACE-ID': 'all', 'INPUT_WORKSPACE-ID-MODE': 'raw'
    });
    assert.deepEqual(rawWsPayload, { source: 'schedule', workspace_id: 'all' });

    const skipped = await runNotifyFanoutForTest({ env: { 'INPUT_APP-PUBLIC-URL': 'https://app.hymum.com' }, logger: { log() {} } });
    assert.deepEqual([skipped.ok, skipped.skipped, skipped.attempts], [true, true, 0]);

    const seenCalls = [];
    const logs = [];
    const retryRes = await runNotifyFanoutForTest({
      env: {
        'INPUT_APP-PUBLIC-URL': 'https://app.hymum.com/',
        'INPUT_API-SECRET-KEY': 'sec_super_secret_123',
        'INPUT_AUTH-HEADER': 'authorization',
        'INPUT_ENDPOINT': '/api/cache/invalidate',
        'INPUT_EVENT': 'creator_profile_metrics',
        'INPUT_SCOPES': '["creators","watchlist","pins","pulse"]',
        'INPUT_MAX-ATTEMPTS': '3'
      },
      retryBackoffMs: 0,
      sleepImpl: async () => {},
      logger: { log: (m) => logs.push(m) },
      fetchImpl: async (url, init) => {
        seenCalls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        return seenCalls.length === 1
          ? new Response('upstream sec_super_secret_123 down', { status: 503 })
          : new Response('{"ok":true}', { status: 200 });
      }
    });
    assert.deepEqual([retryRes.ok, retryRes.status, retryRes.attempts], [true, 200, 2]);
    assert.equal(seenCalls[0].url, 'https://app.hymum.com/api/cache/invalidate');
    assert.equal(seenCalls[0].headers.Authorization, 'Bearer sec_super_secret_123');
    assert.equal('workspace_id' in seenCalls[0].body, false);

    const failLogs = [];
    const failRes = await runNotifyFanoutForTest({
      env: {
        'INPUT_APP-PUBLIC-URL': 'https://app.hymum.com',
        'INPUT_API-SECRET-KEY': 'sec_leak_check_999',
        'INPUT_MAX-ATTEMPTS': '1'
      },
      logger: { log: (m) => failLogs.push(m) },
      fetchImpl: async () => new Response('err sec_leak_check_999', { status: 500 })
    });
    assert.deepEqual([failRes.ok, failRes.status], [false, 500]);
    assert.equal(failLogs.join('\n').includes('sec_leak_check_999'), false, 'Secrets must be redacted in non-fatal logs');
  });
});

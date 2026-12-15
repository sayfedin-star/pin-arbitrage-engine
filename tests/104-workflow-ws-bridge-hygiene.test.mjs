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
import {
  validateFleetParallelismSpecs,
  validateWorkflowHygieneSpecs,
  verifyFleetParallelismHygiene,
  verifyWorkflowVaultAndDualModeHygiene
} from '../scripts/lib/workflow-hygiene-check.mjs';
import {
  runSetupDbBridgeBehavioralTests,
  runSetupDbBridgeSubprocessE2eTests
} from './helpers/setup-db-bridge-e2e-tests.mjs';
import { runSetupDbBridgeCapsuleSubprocessE2eTests } from './helpers/setup-db-bridge-capsule-subprocess-e2e-tests.mjs';

const EXPECTED_22_DB_JOBS = Object.freeze([
  'crawler-pipeline.yml:consolidate',
  'crawler-pipeline.yml:crawl-fleet',
  'crawler-pipeline.yml:dispatch',
  'creator-profile-metrics.yml:plan-metrics',
  'creator-profile-metrics.yml:sync-metrics',
  'domain-intelligence.yml:enrich-domains',
  'domain-intelligence.yml:plan-domains',
  'domain-intelligence.yml:rollup-and-notify',
  'keyword-intelligence-velocity.yml:consolidate',
  'keyword-intelligence-velocity.yml:crawl-fleet',
  'keyword-intelligence-velocity.yml:dispatch',
  'newborn-hunter.yml:consolidate',
  'newborn-hunter.yml:dispatch',
  'newborn-hunter.yml:hunter-fleet',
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
      '  notify-cache:',
      '    runs-on: ubuntu-slim',
      '    steps:',
      '      - run: for SCOPE in creators watchlist pins pulse; do echo $SCOPE; done'
    ].join('\n') + '\n',
    'domain-intelligence.yml': [
      'jobs:',
      '  plan-domains:',
      '    timeout-minutes: 30',
      '    steps:',
      makeGoodBridgeStep(),
      '  rollup-and-notify:',
      '    steps:',
      makeGoodBridgeStep(),
      '      - name: 5. Invalidate VPS Domains Cache',
      '        run: for SCOPE in domains pins folders pulse; do echo $SCOPE; done'
    ].join('\n') + '\n',
    'keyword-intelligence-velocity.yml': [
      'jobs:',
      '  dispatch:',
      '    timeout-minutes: 30',
      '    steps:',
      makeGoodBridgeStep(),
      '  crawl-fleet:',
      '    steps:',
      makeGoodBridgeStep(),
      '      - name: Run Worker',
      '        env:',
      '          COOKIE_ENCRYPTION_KEY: ${{ secrets.COOKIE_ENCRYPTION_KEY }}',
      '        run: node scripts/keyword-velocity-crawler.mjs',
      '  consolidate:',
      '    steps:',
      makeGoodBridgeStep(),
      '      - name: Trigger Scheduled Re-Hunt',
      '        run: echo /api/newborn/scheduled-rehunt/trigger /api/watchlist/pins/scheduled-related/trigger'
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

describe('104. Node 24 setup-db-bridge Action, 22-Job Workflow Hygiene & Subprocess E2E', () => {
  it('1. verifies live repository Node 24 action, all 22 DB-connected jobs & bare-Node import closure (0 capsule AST imports)', () => {
    const live = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.deepEqual([live.ok, live.workflowCount, live.errors.length], [true, 8, 0]);
    assert.equal(live.dbJobCount, 22, 'All 22 DB-connected jobs across the 7 fleet workflows must be audited');
    assert.equal(live.setupActionCount, 22, 'All 22 DB-connected jobs must invoke ./.github/actions/setup-db-bridge');
    assert.deepEqual([...live.dbJobs].sort(), [...EXPECTED_22_DB_JOBS]);
    assert.equal(live.dbJobs.includes('creator-profile-metrics.yml:notify-cache'), false);

    const fleet = verifyFleetParallelismHygiene(process.cwd());
    assert.deepEqual([fleet.ok, fleet.errors.length], [true, 0]);

    // Bare-Node closure lock for .github/actions/setup-db-bridge/{main,post}.mjs (0 third-party deps, 0 scripts/instabox/ imports)
    for (const entry of [
      '.github/actions/setup-db-bridge/main.mjs',
      '.github/actions/setup-db-bridge/post.mjs'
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

  it('2. rejects synthetic action.yml & workflow modernization regressions', () => {
    const baseWfs = makeBaseWorkflows();
    const goodAct = makeGoodActionYml();
    assert.equal(validateWorkflowHygieneSpecs({ workflows: baseWfs, actionYml: goodAct }).ok, true);

    // (a) Invalid action.yml (composite runtime, missing post/post-if, hardcoded machine ID)
    const badAct = "inputs:\n  machine-id:\n    default: 'm_agq2t32m5xv5joj67rqoze5h4u'\nruns:\n  using: 'composite'\n";
    const actRes = validateWorkflowHygieneSpecs({ workflows: baseWfs, actionYml: badAct });
    assert.equal(actRes.ok, false);
    assert.ok(actRes.errors.some((e) => e.includes("using: 'node24'")));
    assert.ok(actRes.errors.some((e) => e.includes("post: 'post.mjs'")));
    assert.ok(actRes.errors.some((e) => e.includes('hardcode machine ID')));

    // (b) Missing api-secret-key / app-public-url / DATABASE_URL on setup-db-bridge (vs job-level DATABASE_URL allowed)
    const noApiKey = makeBaseWorkflows();
    noApiKey['crawler-pipeline.yml'] = ['jobs:', '  dispatch:', '    timeout-minutes: 30', '    steps:', makeGoodBridgeStep({ includeApiKey: false })].join('\n') + '\n';
    assert.ok(validateWorkflowHygieneSpecs({ workflows: noApiKey, actionYml: goodAct }).errors.some((e) => e.includes('api-secret-key')));

    const noAppUrl = makeBaseWorkflows();
    noAppUrl['newborn-hunter.yml'] = ['on:', '  workflow_dispatch:', 'jobs:', '  dispatch:', '    timeout-minutes: 30', '    steps:', makeGoodBridgeStep({ appUrlExpr: null }), '  consolidate:', '    steps:', makeGoodBridgeStep(), '      - run: \'{scopes: ["newborn", "pulse", "folders", "domains", "creators", "keywords", "search", "pins"]}\''].join('\n') + '\n';
    assert.ok(validateWorkflowHygieneSpecs({ workflows: noAppUrl, actionYml: goodAct }).errors.some((e) => e.includes('app-public-url')));

    const noDbUrl = makeBaseWorkflows();
    noDbUrl['domain-intelligence.yml'] = ['jobs:', '  plan-domains:', '    timeout-minutes: 30', '    steps:', makeGoodBridgeStep({ includeStepDbUrl: false }), '  rollup-and-notify:', '    steps:', makeGoodBridgeStep(), '      - name: 5. Invalidate VPS Domains Cache', '        run: for SCOPE in domains pins folders pulse; do echo $SCOPE; done'].join('\n') + '\n';
    assert.ok(validateWorkflowHygieneSpecs({ workflows: noDbUrl, actionYml: goodAct }).errors.some((e) => e.includes('DATABASE_URL')));

    const jobEnvDbUrl = makeBaseWorkflows();
    jobEnvDbUrl['domain-intelligence.yml'] = ['jobs:', '  plan-domains:', '    timeout-minutes: 30', '    env:', '      DATABASE_URL: ${{ secrets.DATABASE_URL }}', '    steps:', makeGoodBridgeStep({ includeStepDbUrl: false }), '  rollup-and-notify:', '    steps:', makeGoodBridgeStep(), '      - name: 5. Invalidate VPS Domains Cache', '        run: for SCOPE in domains pins folders pulse; do echo $SCOPE; done'].join('\n') + '\n';
    assert.equal(validateWorkflowHygieneSpecs({ workflows: jobEnvDbUrl, actionYml: goodAct }).ok, true);

    // (c) Manual PID cleanup, crawler INSTABOX_* env, hardcoded machine ID, redundant cache:'npm', non-ubuntu-slim, Stage 0 < 30m, schedule on manual workflow, un-gated ci.yml
    const dirty = makeBaseWorkflows();
    dirty['crawler-pipeline.yml'] += [
      '      - name: Bad Run Step',
      '        env:',
      '          INSTABOX_API_KEY: ${{ secrets.INSTABOX_API_KEY }}',
      '        run: echo /tmp/pae-cloudflared.pid'
    ].join('\n') + '\n';
    dirty['creator-profile-metrics.yml'] = dirty['creator-profile-metrics.yml']
      .replace('runs-on: ubuntu-slim', 'runs-on: ubuntu-latest')
      .replace('timeout-minutes: 30', 'timeout-minutes: 10');
    dirty['newborn-hunter.yml'] = "on:\n  schedule:\n    - cron: '0 0 * * *'\n  workflow_dispatch:\n" + dirty['newborn-hunter.yml'].slice(dirty['newborn-hunter.yml'].indexOf('jobs:'));
    dirty['keyword-intelligence-velocity.yml'] = dirty['keyword-intelligence-velocity.yml'].replace('/api/newborn/scheduled-rehunt/trigger', '/api/other');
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

    const dirtyRes = validateWorkflowHygieneSpecs({ workflows: dirty, actionYml: goodAct });
    assert.equal(dirtyRes.ok, false);
    assert.ok(dirtyRes.errors.some((e) => e.includes('manual tunnel-PID cleanup')));
    assert.ok(dirtyRes.errors.some((e) => e.includes('crawler run step must not inject InstaBox env')));
    assert.ok(dirtyRes.errors.some((e) => e.includes('ubuntu-slim')));
    assert.ok(dirtyRes.errors.some((e) => e.includes('Stage 0 timeout-minutes must be >= 30')));
    assert.ok(dirtyRes.errors.some((e) => e.includes('newborn-hunter.yml') && e.includes('0 schedule triggers')));
    assert.ok(dirtyRes.errors.some((e) => e.includes('due Newborn re-hunt trigger')));
    assert.ok(dirtyRes.errors.some((e) => e.includes("redundant cache: 'npm'")));
    assert.ok(dirtyRes.errors.some((e) => e.includes('inline cloudflared bash install')));
    assert.ok(dirtyRes.errors.some((e) => e.includes('hardcoded machine ID')));
    assert.ok(dirtyRes.errors.some((e) => e.includes('file-existence gated')));

    // (d) Private SSH key exposure rejected across ALL synthetic & live checks + strictHardening negative regressions
    const sshLeak = makeBaseWorkflows();
    sshLeak['ci.yml'] = sshLeak['ci.yml'].replace(
      'run: node scripts/verify-live-readonly.mjs',
      '  VPS_SSH_PRIVATE_KEY: ${{ secrets.VPS_SSH_PRIVATE_KEY }}\n        run: node scripts/verify-live-readonly.mjs'
    );
    const sshLeakRes = validateWorkflowHygieneSpecs({ workflows: sshLeak, actionYml: goodAct });
    assert.equal(sshLeakRes.ok, false);
    assert.ok(sshLeakRes.errors.some((e) => e.includes('Step 4+') && e.includes('VPS_SSH_PRIVATE_KEY')));

    const strictFail = validateWorkflowHygieneSpecs({ workflows: makeBaseWorkflows(), actionYml: goodAct, strictHardening: true });
    assert.equal(strictFail.ok, false);
    assert.ok(strictFail.errors.some((e) => e.includes('shard-index')));
    assert.ok(strictFail.errors.some((e) => e.includes('Step 3 SSH deploy branch')));
    assert.ok(strictFail.errors.some((e) => e.includes('VPS_DEPLOY_HOOK_URL')));
    assert.ok(strictFail.errors.some((e) => e.includes('fail closed (else exit 1)')));
    assert.ok(strictFail.errors.some((e) => e.includes('Step 5 verify-live must inject canonical APP_PUBLIC_URL')));
    assert.ok(strictFail.errors.some((e) => e.includes('Stage 1 shard timeout-minutes must be >= 45')));
    assert.ok(strictFail.errors.some((e) => e.includes('DB-connected planner/consolidation timeout-minutes must be >= 30')));

    // (e) Fleet parallelism regression check
    const badPar = validateFleetParallelismSpecs({
      workflows: { 'domain-intelligence.yml': "env:\n  PG_POOL_MAX: '1'\njobs:\n  enrich-domains:\n    strategy:\n      max-parallel: 5\n" },
      actionYml: goodAct
    });
    assert.equal(badPar.ok, false);
    assert.ok(badPar.errors.some((e) => e.includes('max-parallel: 20')));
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
});

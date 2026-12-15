/**
 * tests/104-workflow-ws-bridge-hygiene.test.mjs
 *
 * Dedicated offline unit & live-repo audit suite (< 400 LOC, zero node:fs) for:
 *   1. Live repository audit of all 8 workflows (all 22 DB-connected jobs across 7 fleet workflows,
 *      20 setup-instabox-db invocations, 2 Node-managed Taxonomy Harvester jobs) & action.yml.
 *   2. Exact behavioral verification of Step 1 `evalHealth(code, raw)` extracted directly from
 *      `.github/actions/setup-instabox-db/action.yml` (fail-closed on `active_db_bridge_sockets > 0`
 *      and any `/bridge.*socket/i` numeric counter > 0).
 *   3. Negative synthetic regression coverage for action.yml & workflow hygiene rules.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  evaluateActionStep1HealthGate,
  validateFleetParallelismAndWakeupSpecs,
  validateWorkflowHygieneSpecs,
  verifyFleetParallelismAndWakeupHygiene,
  verifyWorkflowVaultAndDualModeHygiene
} from '../scripts/lib/workflow-hygiene-check.mjs';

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

const PID_CLEANUP_STEP = [
  '      - name: Safety Cleanup',
  '        if: always()',
  '        run: |',
  '          if [ -f /tmp/pae-cloudflared.pid ]; then',
  '            kill "$(cat /tmp/pae-cloudflared.pid)" 2>/dev/null || true',
  '            rm -f /tmp/pae-cloudflared.pid',
  '          fi'
].join('\n');

function makeGoodActionYml() {
  return [
    'inputs:',
    '  machine-id:',
    "    default: ''",
    '  db-hostname:',
    "    default: ''",
    'runs:',
    '  steps:',
    '    - name: 1. Smart Guard & Live State Wakeup',
    '      run: |',
    '        if [ -z "${IB_API_KEY}" ]; then exit 0; fi',
    '        const evalHealth = (code, raw) => {',
    '          const h = JSON.parse(raw || "{}");',
    '          let bridgeSockets = Number.isFinite(h.active_db_bridge_sockets) ? h.active_db_bridge_sockets : 0;',
    '          for (const [k, v] of Object.entries(h)) {',
    '            if (/bridge.*socket/i.test(k) && typeof v === "number" && Number.isFinite(v) && v > bridgeSockets) bridgeSockets = v;',
    '          }',
    '          return (h.active_http_requests === 0 && h.seconds_since_last_request >= 120 && bridgeSockets <= 0) ? "idle" : "busy";',
    '        };',
    '        const { ensureInstaBoxMachineReady } = await import(modUrl);',
    '        await ensureInstaBoxMachineReady({});',
    '    - name: 1b. Restore cached cloudflared',
    "      if: inputs.cf-access-client-id != '' && inputs.cf-access-client-secret != ''",
    '    - name: 2. Establish Verified 3-Tier PostgreSQL DB Bridge',
    '      env:',
    '        APP_PUBLIC_URL: ${{ inputs.app-public-url }}',
    '        API_SECRET_KEY: ${{ inputs.api-secret-key }}',
    '      run: |',
    '        if [ -n "${CF_ACCESS_CLIENT_ID}" ] && [ -n "${CF_ACCESS_CLIENT_SECRET}" ]; then',
    '          EFFECTIVE_DB_HOSTNAME="${DB_HOSTNAME:-db.hymum.com}"',
    '        fi',
    '        TUNNEL_MOD_PATH="${GITHUB_WORKSPACE:-.}/scripts/lib/taxonomy-harvester-tunnel.mjs"',
    '        node "${TUNNEL_MOD_PATH}"',
    '        const { ensureInstaBoxMachineReady } = await import(modUrl);',
    '        await ensureInstaBoxMachineReady({});'
  ].join('\n');
}

function makeGoodSetupStep({
  includeApiKey = true,
  appUrlExpr = CANONICAL_APP_URL_EXPR,
  includeStepDbUrl = true
} = {}) {
  const lines = [
    '      - name: Setup InstaBox DB Tunnel',
    '        uses: ./.github/actions/setup-instabox-db'
  ];
  if (includeStepDbUrl) {
    lines.push('        env:', '          DATABASE_URL: ${{ secrets.DATABASE_URL }}');
  }
  lines.push(
    '        with:',
    '          instabox-api-key: ${{ secrets.INSTABOX_API_KEY }}',
    "          machine-id: ${{ secrets.INSTABOX_API_KEY != '' && (vars.INSTABOX_MACHINE_ID || 'm_agq2t32m5xv5joj67rqoze5h4u') || '' }}",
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
      '      - run: |',
      '          if [ -z "${IB_API_KEY}" ]; then exit 0; fi',
      '      - name: 4. Post-Deploy Live Read-Only Verification',
      '        env:',
      `          APP_PUBLIC_URL: ${CANONICAL_APP_URL_EXPR}`
    ].join('\n') + '\n',
    'crawler-pipeline.yml': [
      'jobs:',
      '  dispatch:',
      '    steps:',
      makeGoodSetupStep(),
      PID_CLEANUP_STEP
    ].join('\n') + '\n',
    'creator-profile-metrics.yml': [
      'jobs:',
      '  plan-metrics:',
      '    steps:',
      makeGoodSetupStep(),
      PID_CLEANUP_STEP,
      '  notify-cache:',
      '    steps:',
      '      - run: for SCOPE in creators watchlist pins pulse; do echo $SCOPE; done'
    ].join('\n') + '\n',
    'domain-intelligence.yml': [
      'jobs:',
      '  rollup-and-notify:',
      '    steps:',
      makeGoodSetupStep(),
      '      - name: 5. Invalidate VPS Domains Cache',
      '        run: for SCOPE in domains pins folders pulse; do echo $SCOPE; done',
      PID_CLEANUP_STEP
    ].join('\n') + '\n',
    'keyword-intelligence-velocity.yml': [
      'jobs:',
      '  crawl-fleet:',
      '    steps:',
      makeGoodSetupStep(),
      '      - name: Run Worker',
      '        env:',
      '          COOKIE_ENCRYPTION_KEY: ${{ secrets.COOKIE_ENCRYPTION_KEY }}',
      PID_CLEANUP_STEP
    ].join('\n') + '\n',
    'newborn-hunter.yml': [
      'jobs:',
      '  consolidate:',
      '    steps:',
      makeGoodSetupStep(),
      '      - run: \'{scopes: ["newborn", "pulse", "folders", "domains", "creators", "keywords", "search", "pins"]}\'',
      PID_CLEANUP_STEP
    ].join('\n') + '\n',
    'related-pins-crawler.yml': [
      'jobs:',
      '  crawl-seeds:',
      '    steps:',
      makeGoodSetupStep(),
      '      - name: Crawl',
      '        env:',
      '          COOKIE_ENCRYPTION_KEY: ${{ secrets.COOKIE_ENCRYPTION_KEY }}',
      PID_CLEANUP_STEP
    ].join('\n') + '\n',
    'taxonomy-harvester.yml': [
      'jobs:',
      '  plan-fleet:',
      '    steps:',
      makeGoodSetupStep(),
      PID_CLEANUP_STEP,
      '  harvest-shard:',
      '    steps:',
      "      - if: steps.tunnel-mode.outputs.enabled == 'true'",
      '      - name: 3. Install',
      '        env:',
      '          CF_TUNNEL_ENABLED: ${{ steps.tunnel-mode.outputs.enabled }}',
      '      - name: 4. Execute Zero-Discovery Taxonomy Shard',
      '        env:',
      '          DATABASE_URL: ${{ secrets.DATABASE_URL }}',
      '          API_SECRET_KEY: ${{ secrets.API_SECRET_KEY }}',
      `          APP_PUBLIC_URL: ${CANONICAL_APP_URL_EXPR}`,
      '        run: node scripts/taxonomy-harvester.mjs --from-manifest',
      PID_CLEANUP_STEP,
      '  finalize-and-notify:',
      '    steps:',
      "      - if: steps.tunnel-mode.outputs.enabled == 'true'",
      '      - name: 3. Install',
      '        env:',
      '          CF_TUNNEL_ENABLED: ${{ steps.tunnel-mode.outputs.enabled }}',
      '      - name: 4. Finalize',
      '        env:',
      '          DATABASE_URL: ${{ secrets.DATABASE_URL }}',
      '          API_SECRET_KEY: ${{ secrets.API_SECRET_KEY }}',
      `          APP_PUBLIC_URL: ${CANONICAL_APP_URL_EXPR}`,
      '        run: node scripts/taxonomy-harvester.mjs --finalize',
      PID_CLEANUP_STEP
    ].join('\n') + '\n'
  };
}

describe('104. Workflow WebSocket DB Bridge Hygiene, Step 1 Idle Gate & 22-Job Live Audit', () => {
  it('1. verifies live repository action.yml and all 22 DB-connected jobs across 7 fleet workflows', () => {
    const live = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.deepEqual([live.ok, live.workflowCount, live.errors.length], [true, 8, 0]);
    assert.equal(live.dbJobCount, 22, 'All 22 DB-connected jobs across the 7 fleet workflows must be audited');
    assert.equal(live.setupActionCount, 20, '20 DB jobs invoke setup-instabox-db (2 Taxonomy jobs use Node-managed tunnel)');
    assert.deepEqual([...live.dbJobs].sort(), [...EXPECTED_22_DB_JOBS]);
    assert.equal(live.dbJobs.includes('creator-profile-metrics.yml:notify-cache'), false);

    const fleet = verifyFleetParallelismAndWakeupHygiene(process.cwd());
    assert.deepEqual([fleet.ok, fleet.errors.length], [true, 0]);
  });

  it('2. executes live Step 1 evalHealth gate and fails closed on active_db_bridge_sockets or /bridge.*socket/i > 0', () => {
    const runGate = (code, body) => evaluateActionStep1HealthGate(
      code,
      typeof body === 'string' ? body : JSON.stringify(body),
      { rootDir: process.cwd() }
    );

    assert.equal(runGate('200', { active_http_requests: 0, seconds_since_last_request: 120, active_db_bridge_sockets: 0 }), 'idle');
    assert.equal(runGate('200', { active_http_requests: 0, seconds_since_last_request: 300 }), 'idle');
    assert.equal(runGate('200', { active_http_requests: 0, seconds_since_last_request: 300, active_db_bridge_sockets: 0, bridge_socket_mode: 'ws' }), 'idle');

    assert.match(runGate('200', { active_http_requests: 0, seconds_since_last_request: 600, active_db_bridge_sockets: 1 }), /^busy:.*bridge=1/);
    assert.match(runGate('200', { active_http_requests: 0, seconds_since_last_request: 600, active_db_bridge_sockets: 0, ws_bridge_active_sockets: 4 }), /^busy:.*bridge=4/);
    assert.match(runGate('200', { active_http_requests: 0, seconds_since_last_request: 600, DbBridgeClientSockets: 2 }), /^busy:.*bridge=2/);
    assert.match(runGate('200', { active_http_requests: 1, seconds_since_last_request: 600, active_db_bridge_sockets: 0 }), /^busy:active=1/);
    assert.match(runGate('200', { active_http_requests: 0, seconds_since_last_request: 119, active_db_bridge_sockets: 0 }), /^busy:.*idle_s=119/);

    assert.equal(runGate('000', '{}'), null);
    assert.equal(runGate('', '{}'), null);
    assert.equal(runGate('503', '{}'), 'http_503');
    assert.equal(runGate('200', '{malformed'), 'parse_error');
    assert.equal(runGate('200', '{}'), 'missing_fields');
    assert.equal(runGate('200', 'null'), 'missing_fields');
    assert.equal(runGate('200', '[]'), 'missing_fields');
  });

  it('3. rejects synthetic action.yml regressions (empty-CF exit 0 bypass, missing bridge-socket gate, bad Step 2 delegation)', () => {
    const baseWfs = makeBaseWorkflows();
    const goodAct = makeGoodActionYml();
    assert.equal(validateWorkflowHygieneSpecs({ workflows: baseWfs, actionYml: goodAct }).ok, true);

    // (a) Old unconditional CF-empty exit 0 bypass must be rejected
    const withOldBypass = goodAct.replace(
      'if [ -n "${CF_ACCESS_CLIENT_ID}" ] && [ -n "${CF_ACCESS_CLIENT_SECRET}" ]; then',
      'if [ -z "${CF_ACCESS_CLIENT_ID}" ] || [ -z "${CF_ACCESS_CLIENT_SECRET}" ]; then exit 0; fi\n        if [ -n "${CF_ACCESS_CLIENT_ID}" ] && [ -n "${CF_ACCESS_CLIENT_SECRET}" ]; then'
    );
    const bypassRes = validateWorkflowHygieneSpecs({ workflows: baseWfs, actionYml: withOldBypass });
    assert.equal(bypassRes.ok, false);
    assert.ok(bypassRes.errors.some((e) => e.includes('must NOT unconditionally exit 0')));

    // (b) Missing bridge-socket check in Step 1 evalHealth must be rejected
    const noBridgeGate = goodAct
      .replace(/active_db_bridge_sockets/g, 'legacy_counter')
      .replace(/\/bridge\.\*socket\/i/g, '/legacy_only/i');
    const noBridgeRes = validateWorkflowHygieneSpecs({ workflows: baseWfs, actionYml: noBridgeGate });
    assert.equal(noBridgeRes.ok, false);
    assert.ok(noBridgeRes.errors.some((e) => e.includes('evalHealth')));

    // (c) Step 2 non-zero-arg CLI invocation or missing APP_PUBLIC_URL / API_SECRET_KEY must be rejected
    const badStep2Args = goodAct
      .replace('node "${TUNNEL_MOD_PATH}"', 'node "${TUNNEL_MOD_PATH}" --unexpected-flag')
      .replace('        API_SECRET_KEY: ${{ inputs.api-secret-key }}\n', '');
    const badStep2Res = validateWorkflowHygieneSpecs({ workflows: baseWfs, actionYml: badStep2Args });
    assert.equal(badStep2Res.ok, false);
    assert.ok(badStep2Res.errors.some((e) => e.includes('zero-argument')));
    assert.ok(badStep2Res.errors.some((e) => e.includes('API_SECRET_KEY')));

    // (d) Fewer than 4 ensureInstaBoxMachineReady refs fails wakeup validation
    const lowWake = goodAct.replace(/ensureInstaBoxMachineReady/g, 'otherHelper');
    const lowWakeRes = validateFleetParallelismAndWakeupSpecs({ workflows: baseWfs, actionYml: lowWake });
    assert.equal(lowWakeRes.ok, false);
    assert.ok(lowWakeRes.errors.some((e) => e.includes('ensureInstaBoxMachineReady')));
  });

  it('4. rejects synthetic fleet workflow regressions (missing api-secret-key, app-public-url, DATABASE_URL, PID cleanup, harvest-shard WS env)', () => {
    const goodAct = makeGoodActionYml();

    // (a) Missing api-secret-key on setup-instabox-db
    const noApiKey = makeBaseWorkflows();
    noApiKey['crawler-pipeline.yml'] = ['jobs:', '  dispatch:', '    steps:', makeGoodSetupStep({ includeApiKey: false }), PID_CLEANUP_STEP].join('\n') + '\n';
    const r1 = validateWorkflowHygieneSpecs({ workflows: noApiKey, actionYml: goodAct });
    assert.equal(r1.ok, false);
    assert.ok(r1.errors.some((e) => e.includes('crawler-pipeline.yml [job:dispatch]') && e.includes('api-secret-key')));

    // (b) Missing or non-canonical app-public-url on setup-instabox-db
    const noAppUrl = makeBaseWorkflows();
    noAppUrl['newborn-hunter.yml'] = ['jobs:', '  consolidate:', '    steps:', makeGoodSetupStep({ appUrlExpr: null }), '      - run: \'{scopes: ["newborn", "pulse", "folders", "domains", "creators", "keywords", "search", "pins"]}\'', PID_CLEANUP_STEP].join('\n') + '\n';
    const r2 = validateWorkflowHygieneSpecs({ workflows: noAppUrl, actionYml: goodAct });
    assert.equal(r2.ok, false);
    assert.ok(r2.errors.some((e) => e.includes('newborn-hunter.yml [job:consolidate]') && e.includes('app-public-url')));

    // (c) Missing DATABASE_URL on setup-instabox-db (rejected), vs job-level DATABASE_URL env (accepted)
    const noDbUrl = makeBaseWorkflows();
    noDbUrl['domain-intelligence.yml'] = ['jobs:', '  rollup-and-notify:', '    steps:', makeGoodSetupStep({ includeStepDbUrl: false }), '      - name: 5. Invalidate VPS Domains Cache', '        run: for SCOPE in domains pins folders pulse; do echo $SCOPE; done', PID_CLEANUP_STEP].join('\n') + '\n';
    const r3 = validateWorkflowHygieneSpecs({ workflows: noDbUrl, actionYml: goodAct });
    assert.equal(r3.ok, false);
    assert.ok(r3.errors.some((e) => e.includes('domain-intelligence.yml [job:rollup-and-notify]') && e.includes('DATABASE_URL')));

    const jobEnvDbUrl = makeBaseWorkflows();
    jobEnvDbUrl['domain-intelligence.yml'] = ['jobs:', '  rollup-and-notify:', '    env:', '      DATABASE_URL: ${{ secrets.DATABASE_URL }}', '    steps:', makeGoodSetupStep({ includeStepDbUrl: false }), '      - name: 5. Invalidate VPS Domains Cache', '        run: for SCOPE in domains pins folders pulse; do echo $SCOPE; done', PID_CLEANUP_STEP].join('\n') + '\n';
    assert.equal(validateWorkflowHygieneSpecs({ workflows: jobEnvDbUrl, actionYml: goodAct }).ok, true);

    // (d) Missing if: always() PID cleanup step on DB job
    const noCleanup = makeBaseWorkflows();
    noCleanup['related-pins-crawler.yml'] = ['jobs:', '  crawl-seeds:', '    steps:', makeGoodSetupStep()].join('\n') + '\n';
    const r4 = validateWorkflowHygieneSpecs({ workflows: noCleanup, actionYml: goodAct });
    assert.equal(r4.ok, false);
    assert.ok(r4.errors.some((e) => e.includes('related-pins-crawler.yml [job:crawl-seeds]') && e.includes('/tmp/pae-cloudflared.pid')));

    // (e) taxonomy-harvester.yml harvest-shard missing API_SECRET_KEY / APP_PUBLIC_URL
    const badTax = makeBaseWorkflows();
    badTax['taxonomy-harvester.yml'] = badTax['taxonomy-harvester.yml']
      .replace('          API_SECRET_KEY: ${{ secrets.API_SECRET_KEY }}\n          APP_PUBLIC_URL: ' + CANONICAL_APP_URL_EXPR + '\n        run: node scripts/taxonomy-harvester.mjs --from-manifest', '        run: node scripts/taxonomy-harvester.mjs --from-manifest');
    const r5 = validateWorkflowHygieneSpecs({ workflows: badTax, actionYml: goodAct });
    assert.equal(r5.ok, false);
    assert.ok(r5.errors.some((e) => e.includes('taxonomy-harvester.yml [job:harvest-shard]') && e.includes('API_SECRET_KEY')));
    assert.ok(r5.errors.some((e) => e.includes('taxonomy-harvester.yml [job:harvest-shard]') && e.includes('APP_PUBLIC_URL')));
  });
});

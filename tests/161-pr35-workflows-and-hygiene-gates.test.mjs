/**
 * tests/161-pr35-workflows-and-hygiene-gates.test.mjs
 *
 * PR #35 CI/CD Supply-Chain, Deploy Lock, Concurrency & Static Hygiene Gates (`<= 490 NL`, 0 node:fs):
 *  1. Live verification of all 9 workflows + `.github/actions/setup-pae-node/action.yml`:
 *     - P1-01: `ci.yml` `deploy_and_verify` locked to `refs/heads/main` (push + dispatch) & `environment: production`
 *     - P2-06: strict SSH `VPS_SSH_KNOWN_HOSTS` fail-closed + `StrictHostKeyChecking=yes` + bare-Node webhook deploy
 *     - P2-07: 40-char SHA pinning on all third-party `uses:`, 29/29 `persist-credentials: false`, PG16 `@sha256` digest
 *     - P2-03: `::add-mask::` CR/LF stripping across all 4 workflows + `consolidate` CSV masking
 *     - P2-04: unified concurrency across 6 worker workflows & workspace-scoped `newborn-hunter.yml` (0 `inputs.run_id`)
 *     - P3-09: zero `${{ ... }}` in `run:` blocks + `URLSearchParams` encoding for `taxonomy_auto_resume`
 *  2. Negative synthetic regressions for every static security invariant (incl. P3-10 `scripts/instabox/*.mjs` scan).
 *  3. Behavioral subprocess verification of `taxonomy-harvester.yml` Step 5a `URLSearchParams` output safety.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import { EXPECTED_WORKFLOWS } from '../scripts/lib/workflow-hygiene-rules.mjs';
import {
  loadWorkflowText,
  readTempFileText,
  withTempSyntheticRepo
} from './helpers/mock-harness.mjs';

const CHECKOUT_SHA = 'actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09';
const SETUP_NODE_SHA = 'actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444';
const CACHE_SHA = 'actions/cache@caa296126883cff596d87d8935842f9db880ef25';
const PG16_PINNED = 'postgres:16-alpine@sha256:e7642ac3e515e24afb33f63eb6a21f3326e4c0ae6110129f5ef206ee48502c93';

async function buildBaselineRepoMap() {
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

describe('161.1 PR #35 Live Workflow Supply-Chain, Deploy Lock & Concurrency Audit', () => {
  it('passes strict live hygiene across all 10 workflows, 32 pinned checkouts, and all PR #35 contracts', async () => {
    const live = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.deepEqual([live.ok, live.workflowCount, live.dbJobCount, live.setupActionCount, live.errors.length], [true, 10, 27, 27, 0]);

    const wfTexts = Object.fromEntries(
      await Promise.all(EXPECTED_WORKFLOWS.map(async (n) => [n, await loadWorkflowText(n)]))
    );

    // P2-07: exact 32 pinned actions/checkout steps with persist-credentials: false across all 10 workflows
    let checkoutCount = 0;
    let persistFalseCount = 0;
    for (const txt of Object.values(wfTexts)) {
      checkoutCount += (txt.match(new RegExp(CHECKOUT_SHA.replace('/', '\\/'), 'g')) || []).length;
      persistFalseCount += (txt.match(/^\s*persist-credentials:\s*false\b/gm) || []).length;
    }
    assert.equal(checkoutCount, 32, 'All 32 actions/checkout steps must pin the verified v5.1.0 SHA');
    assert.equal(persistFalseCount, 32, 'All 32 actions/checkout steps must set persist-credentials: false');

    // P1-01 & P2-06: ci.yml deploy lock, production environment, strict SSH, HTTPS webhook, PG16 digest
    const ci = wfTexts['ci.yml'];
    assert.ok(ci.includes(PG16_PINNED), 'ci.yml must pin postgres:16-alpine multi-arch sha256 digest');
    assert.ok(ci.includes(SETUP_NODE_SHA), 'ci.yml must pin actions/setup-node to verified SHA');
    assert.match(ci, /if:\s*github\.ref == 'refs\/heads\/main' && \(github\.event_name == 'push' \|\| github\.event_name == 'workflow_dispatch'\)/);
    assert.match(ci, /^\s{4}environment:\s*production\s*$/m);
    assert.equal(/StrictHostKeyChecking=(?:accept-new|no)\b/i.test(ci), false, 'ci.yml must never allow TOFU accept-new or no');
    assert.match(ci, /StrictHostKeyChecking=yes/);
    assert.match(ci, /VPS_SSH_KNOWN_HOSTS[^\n]*is required/i);
    assert.match(ci, /elif \[ -n "\$\{VPS_DEPLOY_HOOK_URL\}" \]; then\n\s+node scripts\/ci-deploy-webhook\.mjs\n\s+exit 0/);
    assert.equal(/\bcurl\b/.test(ci), false, 'ci.yml must delegate webhook deploy to bare-Node scripts/ci-deploy-webhook.mjs (0 curl argv)');

    // P2-04: unified concurrency across 6 worker workflows & workspace-serialized newborn-hunter.yml
    const expectedUnifiedGroups = [
      ['crawler-pipeline.yml', 'group: creator-sync-${{ github.ref }}'],
      ['creator-profile-metrics.yml', 'group: creator-profile-metrics-${{ github.ref }}'],
      ['domain-intelligence.yml', 'group: domain-intelligence-${{ github.ref }}'],
      ['keyword-intelligence-velocity.yml', 'group: daily-pulse-${{ github.ref }}'],
      ['taxonomy-harvester.yml', 'group: taxonomy-harvester-${{ github.ref }}'],
      ['related-pins-crawler.yml', 'group: related-pins-${{ github.ref }}'],
      ['newborn-hunter.yml', "group: newborn-hunter-${{ github.ref }}-ws-${{ inputs.workspace_id || 'all' }}-${{ inputs.concurrency_scope == 'scheduled_rehunt' && 'rehunt' || 'manual' }}"]
    ];
    for (const [wfName, expectedLine] of expectedUnifiedGroups) {
      assert.ok(wfTexts[wfName].includes(expectedLine), `${wfName}: expected unified concurrency "${expectedLine}"`);
      assert.equal(wfTexts[wfName].includes('global-all'), false, `${wfName}: must not split global-all`);
    }
    assert.equal(wfTexts['newborn-hunter.yml'].includes("format('run-{0}', inputs.run_id)"), false);

    // P3-09 & P2-03: env-passed shard indices, env-passed Stage 1 failure results, URLSearchParams event, consolidate CSV mask
    assert.match(wfTexts['creator-profile-metrics.yml'], /--worker-index="\$\{WORKER_INDEX\}" --worker-total="\$\{WORKER_TOTAL\}"/);
    assert.match(wfTexts['domain-intelligence.yml'], /--skip-rollup --worker-index="\$\{WORKER_INDEX\}" --worker-total="\$\{WORKER_TOTAL\}"/);
    assert.match(wfTexts['keyword-intelligence-velocity.yml'], /phase1a-serp=\$\{PHASE1A_RESULT\}, phase1b-velocity=\$\{PHASE1B_RESULT\}/);
    assert.match(wfTexts['taxonomy-harvester.yml'], /new URLSearchParams\(\{/);
    assert.match(wfTexts['taxonomy-harvester.yml'], /event:\s*\$\{\{\s*steps\.resume_event\.outputs\.event\s*\}\}/);
  });
});

describe('161.2 PR #35 Negative Synthetic Regression Locks (All 8 Static Security Gates)', () => {
  it('passes baseline synthetic repo and rejects every single PR #35 security regression cleanly', async () => {
    const base = await buildBaselineRepoMap();

    await withTempSyntheticRepo('pae-161-base-', base, (rootDir) => {
      const res = verifyWorkflowVaultAndDualModeHygiene(rootDir);
      assert.equal(res.ok, true, `Baseline synthetic repo must pass: ${res.errors.join(' | ')}`);
    });

    const ci = base['.github/workflows/ci.yml'];
    const kwi = base['.github/workflows/keyword-intelligence-velocity.yml'];
    const nb = base['.github/workflows/newborn-hunter.yml'];
    const cpm = base['.github/workflows/creator-profile-metrics.yml'];
    const tax = base['.github/workflows/taxonomy-harvester.yml'];
    const cr = base['.github/workflows/crawler-pipeline.yml'];
    const setupNode = base['.github/actions/setup-pae-node/action.yml'];

    const cases = [
      // P1-01
      [
        'ci.yml unguarded workflow_dispatch bypass',
        {
          '.github/workflows/ci.yml': ci.replace(
            "if: github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch')",
            "if: (github.event_name == 'push' && github.ref == 'refs/heads/main') || github.event_name == 'workflow_dispatch'"
          )
        },
        /deploy_and_verify.*refs\/heads\/main/i
      ],
      [
        'ci.yml outer-parens unguarded workflow_dispatch bypass',
        {
          '.github/workflows/ci.yml': ci.replace(
            "if: github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch')",
            "if: (github.event_name == 'push' && github.ref == 'refs/heads/main' || github.event_name == 'workflow_dispatch')"
          )
        },
        /deploy_and_verify.*refs\/heads\/main/i
      ],
      [
        'ci.yml nested AND+OR unguarded workflow_dispatch bypass',
        {
          '.github/workflows/ci.yml': ci.replace(
            "if: github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch')",
            "if: success() && ((github.event_name == 'push' && github.ref == 'refs/heads/main') || github.event_name == 'workflow_dispatch')"
          )
        },
        /deploy_and_verify.*refs\/heads\/main/i
      ],
      [
        'ci.yml negated refs/heads/main bypass',
        {
          '.github/workflows/ci.yml': ci.replace(
            "if: github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch')",
            "if: !(github.ref == 'refs/heads/main') && github.event_name == 'workflow_dispatch'"
          )
        },
        /deploy_and_verify.*refs\/heads\/main/i
      ],
      [
        'ci.yml missing environment: production',
        { '.github/workflows/ci.yml': ci.replace('    environment: production\n', '') },
        /environment:\s*production/i
      ],
      [
        'ci.yml Step 3 unguarded workflow_dispatch',
        {
          '.github/workflows/ci.yml': ci.replace(
            "if: github.ref == 'refs/heads/main' && (github.event_name == 'push' || (github.event_name == 'workflow_dispatch' && inputs.mode == 'deploy_and_verify'))",
            "if: (github.event_name == 'push' && github.ref == 'refs/heads/main') || (github.event_name == 'workflow_dispatch' && inputs.mode == 'deploy_and_verify')"
          )
        },
        /Step 3 if:.*refs\/heads\/main/i
      ],
      // P2-06
      [
        'ci.yml StrictHostKeyChecking=accept-new',
        { '.github/workflows/ci.yml': ci.replace('StrictHostKeyChecking=yes', 'StrictHostKeyChecking=accept-new') },
        /StrictHostKeyChecking=accept-new/i
      ],
      [
        'ci.yml StrictHostKeyChecking=no',
        { '.github/workflows/ci.yml': ci.replace('StrictHostKeyChecking=yes', 'StrictHostKeyChecking=no') },
        /StrictHostKeyChecking=accept-new and StrictHostKeyChecking=no are forbidden/i
      ],
      [
        'ci.yml missing fail-closed VPS_SSH_KNOWN_HOSTS guard',
        {
          '.github/workflows/ci.yml': ci.replace(
            /if \[ -z "\$\{VPS_SSH_KNOWN_HOSTS\}" \][\s\S]*?fi\n/,
            '# removed known_hosts check\n'
          )
        },
        /VPS_SSH_KNOWN_HOSTS/i
      ],
      [
        'ci.yml missing bare-Node scripts/ci-deploy-webhook.mjs delegation',
        {
          '.github/workflows/ci.yml': ci.replace('node scripts/ci-deploy-webhook.mjs', 'echo noop')
        },
        /VPS_DEPLOY_HOOK_URL.*ci-deploy-webhook\.mjs/i
      ],
      [
        'ci.yml re-introducing curl Bearer argv secret leak',
        {
          '.github/workflows/ci.yml': ci.replace(
            'node scripts/ci-deploy-webhook.mjs',
            'curl --fail -X POST "${VPS_DEPLOY_HOOK_URL}" -H "Authorization: Bearer ${API_SECRET_KEY}"'
          )
        },
        /\[Gate G4\] forbidden secret\/auth header in curl argv/i
      ],
      // P2-07
      [
        'workflow unpinned actions/checkout@v5',
        { '.github/workflows/crawler-pipeline.yml': cr.replace(CHECKOUT_SHA, 'actions/checkout@v5') },
        /unpinned third-party uses "actions\/checkout@v5"/i
      ],
      [
        'setup-pae-node unpinned actions/setup-node@v5',
        { '.github/actions/setup-pae-node/action.yml': setupNode.replace(SETUP_NODE_SHA, 'actions/setup-node@v5') },
        /setup-pae-node\/action\.yml.*unpinned third-party uses/i
      ],
      [
        'extra composite action unpinned uses',
        { '.github/actions/custom-helper/action.yml': "runs:\n  using: 'composite'\n  steps:\n    - uses: actions/cache@v5\n" },
        /custom-helper\/action\.yml.*unpinned third-party uses/i
      ],
      [
        'actions/checkout missing persist-credentials: false',
        { '.github/workflows/crawler-pipeline.yml': cr.replace('          persist-credentials: false\n', '') },
        /persist-credentials:\s*false/i
      ],
      [
        'ci.yml unpinned postgres:16-alpine image',
        { '.github/workflows/ci.yml': ci.replace(PG16_PINNED, 'postgres:16-alpine') },
        /postgres service image must pin a 64-char sha256 digest/i
      ],
      // P3-11 permissions & forbidden triggers
      [
        'missing top-level permissions',
        { '.github/workflows/crawler-pipeline.yml': cr.replace('permissions:\n  contents: read\n', '') },
        /explicit top-level permissions with contents: read/i
      ],
      [
        'top-level permissions: write-all',
        { '.github/workflows/crawler-pipeline.yml': cr.replace('permissions:\n  contents: read', 'permissions: write-all') },
        /forbidden top-level write\/write-all permissions/i
      ],
      [
        'job-level id-token: write permission',
        { '.github/workflows/crawler-pipeline.yml': cr.replace('    timeout-minutes: 30', '    permissions:\n      id-token: write\n    timeout-minutes: 30') },
        /forbidden job-level write permission "id-token: write"/i
      ],
      [
        'top-level flow-map actions: write permission',
        { '.github/workflows/crawler-pipeline.yml': cr.replace('permissions:\n  contents: read', 'permissions: { contents: read, actions: write }') },
        /forbidden top-level write\/write-all permissions/i
      ],
      [
        'pull_request_target block trigger',
        { '.github/workflows/ci.yml': ci.replace('  pull_request:\n', '  pull_request_target:\n') },
        /forbidden workflow trigger "pull_request_target"/i
      ],
      [
        'workflow_run inline array trigger',
        { '.github/workflows/crawler-pipeline.yml': cr.replace('on:\n  workflow_dispatch:', 'on: [workflow_dispatch, workflow_run]\n#') },
        /forbidden workflow trigger "workflow_run"/i
      ],
      // P3-09 expressions in run: & raw taxonomy event
      [
        '${{ ... }} in single-line workflow run:',
        {
          '.github/workflows/creator-profile-metrics.yml': cpm.replace(
            '--worker-index="${WORKER_INDEX}"',
            '--worker-index=${{ matrix.worker_index }}'
          )
        },
        /forbidden \$\{\{ \.\.\. \}\} interpolation inside run: block/i
      ],
      [
        '${{ ... }} in block-scalar action run:',
        {
          '.github/actions/setup-pae-node/action.yml': setupNode + '      run: |\n        echo ${{ inputs.omit-dev }}\n'
        },
        /setup-pae-node\/action\.yml.*forbidden \$\{\{ \.\.\. \}\} interpolation inside run:/i
      ],
      [
        'taxonomy-harvester raw event string interpolation',
        {
          '.github/workflows/taxonomy-harvester.yml': tax.replace(
            'event: ${{ steps.resume_event.outputs.event }}',
            'event: "mode=${{ inputs.mode }}"'
          )
        },
        /raw event query string interpolation is forbidden/i
      ],
      // P2-03 ::add-mask:: CR/LF & consolidate CSV token masking
      [
        'unsanitized ::add-mask:: without tr -d \\r\\n',
        {
          '.github/workflows/newborn-hunter.yml': nb.replace(
            'pae_read_and_mask_event_input query NEWBORN_QUERY csv',
            "_mask() { printf '::add-mask::%s\\n' \"$1\"; }; _mask \"$NEWBORN_QUERY\""
          )
        },
        /::add-mask:: step must strip CR\/LF/i
      ],
      [
        'keyword-intelligence-velocity consolidate missing CSV token masking',
        {
          '.github/workflows/keyword-intelligence-velocity.yml': (() => {
            const idx = kwi.indexOf('\n  consolidate:\n');
            return kwi.slice(0, idx) + kwi.slice(idx).replace('pae_read_and_mask_event_input target_keyword TARGET_KEYWORD csv', 'pae_read_and_mask_event_input target_keyword TARGET_KEYWORD raw');
          })()
        },
        /consolidate.*mask individual CSV tokens/i
      ],
      // P2-04 & P1-1 concurrency regressions
      [
        'newborn-hunter keying concurrency on inputs.run_id',
        {
          '.github/workflows/newborn-hunter.yml': nb.replace(
            "group: newborn-hunter-${{ github.ref }}-ws-${{ inputs.workspace_id || 'all' }}-${{ inputs.concurrency_scope == 'scheduled_rehunt' && 'rehunt' || 'manual' }}",
            "group: newborn-hunter-run-${{ inputs.run_id }}"
          )
        },
        /must NOT key on inputs\.run_id/i
      ],
      [
        'newborn-hunter unseparated single per-workspace concurrency (missing manual/rehunt lane split)',
        {
          '.github/workflows/newborn-hunter.yml': nb.replace(
            "group: newborn-hunter-${{ github.ref }}-ws-${{ inputs.workspace_id || 'all' }}-${{ inputs.concurrency_scope == 'scheduled_rehunt' && 'rehunt' || 'manual' }}",
            "group: newborn-hunter-${{ github.ref }}-ws-${{ inputs.workspace_id || 'all' }}"
          )
        },
        /separate bounded manual vs rehunt lanes/i
      ],
      [
        'newborn-hunter missing inputs.workspace_id scoping',
        {
          '.github/workflows/newborn-hunter.yml': nb.replace(
            "group: newborn-hunter-${{ github.ref }}-ws-${{ inputs.workspace_id || 'all' }}-${{ inputs.concurrency_scope == 'scheduled_rehunt' && 'rehunt' || 'manual' }}",
            "group: newborn-hunter-${{ github.ref }}-${{ inputs.concurrency_scope == 'scheduled_rehunt' && 'rehunt' || 'manual' }}"
          )
        },
        /must scope per workspace via inputs\.workspace_id/i
      ],
      [
        'newborn-hunter undeclared inputs.run_mode',
        {
          '.github/workflows/newborn-hunter.yml': nb.replace(
            "inputs.concurrency_scope == 'scheduled_rehunt'",
            "inputs.run_mode == 'scheduled_rehunt'"
          )
        },
        /undeclared inputs\.run_mode/i
      ],
      [
        'worker workflow disjoint global-all concurrency split',
        {
          '.github/workflows/domain-intelligence.yml': base['.github/workflows/domain-intelligence.yml'].replace(
            'group: domain-intelligence-${{ github.ref }}',
            "group: domain-intelligence-${{ github.ref }}-${{ inputs.folder_id != '' && format('folder-{0}', inputs.folder_id) || 'global-all' }}"
          )
        },
        /concurrency\.group must be unified per workflow\+ref/i
      ],
      // P3-10 / PR38-P4 blacklisted machine ID in scripts/instabox/*.mjs & workers/wake-shield/**
      [
        'hardcoded InstaBox machine ID in scripts/instabox/http-client.mjs',
        {
          'scripts/instabox/http-client.mjs': "export const BAD = 'm_agq2t32m5xv5joj67rqoze5h4u';\n"
        },
        /scripts\/instabox\/http-client\.mjs: hardcoded production machine ID is forbidden/i
      ],
      [
        'hardcoded InstaBox machine ID in workers/wake-shield/wrangler.toml',
        {
          'workers/wake-shield/wrangler.toml': 'INSTABOX_MACHINE_ID = "m_agq2t32m5xv5joj67rqoze5h4u"\n'
        },
        /workers\/wake-shield\/wrangler\.toml: hardcoded production machine ID is forbidden/i
      ],
      [
        'hardcoded InstaBox machine ID in workers/wake-shield/src/origin-proxy.mjs',
        {
          'workers/wake-shield/src/origin-proxy.mjs': "export const MACHINE_ID = 'm_agq2t32m5xv5joj67rqoze5h4u';\n"
        },
        /workers\/wake-shield\/src\/origin-proxy\.mjs: hardcoded production machine ID is forbidden/i
      ]
    ];

    for (const [label, overrides, pattern] of cases) {
      await withTempSyntheticRepo('pae-161-neg-', { ...base, ...overrides }, (rootDir) => {
        assert.throws(
          () => verifyWorkflowVaultAndDualModeHygiene(rootDir),
          pattern,
          `Expected failure matching ${pattern} for case: ${label}`
        );
      });
    }
  });
});

describe('161.3 Behavioral Subprocess Lock: taxonomy-harvester.yml URLSearchParams GITHUB_OUTPUT Encoder', () => {
  it('percent-encodes &, =, CR, LF, and workflow command tokens into a single safe GITHUB_OUTPUT line', async () => {
    const taxYml = await loadWorkflowText('taxonomy-harvester.yml');
    const codeMatch = taxYml.match(/node --input-type=module -e '\n([\s\S]*?)\n\s*'/);
    assert.ok(codeMatch && codeMatch[1], 'taxonomy-harvester.yml Step 5a must contain the Node URLSearchParams encoder');

    await withTempSyntheticRepo('pae-161-qs-', { 'gh-out.txt': '' }, async (rootDir) => {
      const ghOutPath = path.join(rootDir, 'gh-out.txt');
      execFileSync(process.execPath, ['--input-type=module', '-e', codeMatch[1]], {
        env: {
          ...process.env,
          GITHUB_OUTPUT: ghOutPath,
          RESUME_MODE: 'campaign_sync&injected=1',
          RESUME_KW: '42\r\n::stop-commands::end',
          RESUME_CLUSTER: '7=9',
          RESUME_COUNTRY: 'US&extra=bad',
          RESUME_TRIGGER: 'manual\nevil_output=pwned'
        },
        stdio: 'pipe'
      });

      const outText = await readTempFileText(ghOutPath);
      const lines = outText.trimEnd().split('\n');
      assert.equal(lines.length, 1, 'GITHUB_OUTPUT must contain strictly 1 encoded line (0 newline breakout)');
      assert.ok(lines[0].startsWith('event='), 'Line must start with event=');
      assert.equal(outText.includes('\r'), false, 'Output must contain zero CR bytes');

      const qs = lines[0].slice('event='.length);
      const parsed = new URLSearchParams(qs);
      assert.equal(parsed.get('injected'), null, 'Embedded &injected=1 must not inject a query param');
      assert.equal(parsed.get('extra'), null, 'Embedded &extra=bad must not inject a query param');
      assert.equal(parsed.get('mode'), 'campaign_sync&injected=1');
      assert.equal(parsed.get('kw'), '42\r\n::stop-commands::end');
      assert.equal(parsed.get('cluster'), '7=9');
      assert.equal(parsed.get('country'), 'US&extra=bad');
      assert.equal(parsed.get('trigger'), 'manual\nevil_output=pwned');
    });
  });
});

/**
 * tests/240-pr06-ci-security-redaction-parity.test.mjs
 *
 * PR-06 CI Security Hardening, Redaction Parity & Iron Gate G4 Suite (`<= 490 NL`, LF-only, 0 `node:fs`, 0 public IPv4):
 *  240.1 Bare-Node `scripts/ci-deploy-webhook.mjs` import closure, exact Step 3 HTTP contract,
 *        fail-closed `https:` + zero-userinfo + `redirect: 'error'` + bounded drain + secret redaction + CLI E2E.
 *  240.2 1:1 Secret Redaction Parity (`src/lib/ci-redaction.mjs` vs standalone `.github/actions/notify-fanout/main.mjs`),
 *        all 6 new secret field pairs (12 fields), behavioral idempotency & 0-external-import closure.
 *  240.3 `DISPATCH_LEASE_TOKEN` no-env/$GITHUB_EVENT_PATH mask lock, `NEWBORN_PIN_IDS` `_mask`,
 *        permanent Iron Gate G4 regressions (curl argv secrets, generalized `::add-mask::`, lease env leaks),
 *        and clean modular `workflow-hygiene-ci.mjs` split (0 forwarding shims, 0 cycles).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { isBuiltin } from 'node:module';
import path from 'node:path';

import {
  redactDeployWebhookText,
  runCiDeployWebhook,
  validateDeployWebhookUrl
} from '../scripts/ci-deploy-webhook.mjs';
import {
  getSecretFieldNamesForTest as getCiSecretFieldNames,
  redactCredentialSecrets
} from '../src/lib/ci-redaction.mjs';
import {
  getSecretFieldNamesForTest as getNotifySecretFieldNames,
  redactCredentialSecretsForTest as notifyRedactCredentialSecrets
} from '../.github/actions/notify-fanout/main.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import * as hygieneRules from '../scripts/lib/workflow-hygiene-rules.mjs';
import { inspectStaticImportClosure } from '../scripts/lib/dag-file-hygiene.mjs';
import { loadWorkflowText, withTempSyntheticRepo } from './helpers/mock-harness.mjs';

const SETUP_NODE_SHA = 'actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444';
const CACHE_SHA = 'actions/cache@caa296126883cff596d87d8935842f9db880ef25';

const NEW_SECRET_FIELD_PAIRS = Object.freeze([
  ['overnight_alert_webhook_url', 'overnight-alert-webhook-url'],
  ['cloudflare_api_token', 'cloudflare-api-token'],
  ['cloudflare_account_id', 'cloudflare-account-id'],
  ['dispatch_lease_token', 'dispatch-lease-token'],
  ['instabox_machine_id', 'instabox-machine-id'],
  ['database_url', 'database-url']
]);

async function buildLiveBaselineRepoMap() {
  const wfEntries = await Promise.all(
    hygieneRules.EXPECTED_WORKFLOWS.map(async (name) => [`.github/workflows/${name}`, await loadWorkflowText(name)])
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

function makeTrackedResponse(bodyText, status) {
  let [cancelled, closed, sent] = [false, false, false];
  const res = new Response(new ReadableStream({
    pull(ctrl) {
      if (!sent) { sent = true; ctrl.enqueue(new TextEncoder().encode(bodyText)); }
      else { closed = true; ctrl.close(); }
    },
    cancel() { cancelled = true; }
  }), { status, headers: { 'content-type': 'application/json' } });
  return { res, wasDrained: () => closed || cancelled };
}

function makeOversizedResponse(status = 500) {
  let [cancelled, pulls] = [false, 0];
  const res = new Response(new ReadableStream({
    pull(ctrl) { pulls += 1; ctrl.enqueue(new Uint8Array(32 * 1024).fill(65)); },
    cancel() { cancelled = true; }
  }), { status });
  return { res, getState: () => ({ cancelled, pulls }) };
}

describe('240.1 Bare-Node scripts/ci-deploy-webhook.mjs Closure, Contract & Fail-Closed Redaction', () => {
  it('maintains 0 third-party imports, enforces strict https:/zero-userinfo/redirect:error, and preserves Step 3 HTTP contract', async () => {
    const closure = inspectStaticImportClosure('scripts/ci-deploy-webhook.mjs', process.cwd());
    assert.deepEqual(
      [closure.ok, closure.bareThirdPartySpecifiers, closure.dynamicThirdPartySpecifiers, closure.missingRelativeImports],
      [true, [], [], []]
    );
    assert.ok(closure.builtinSpecifiers.every((s) => s.startsWith('node:') && isBuiltin(s)));
    assert.ok(closure.visitedFiles.includes('src/lib/ci-redaction.mjs'));

    // Exact Step 3 HTTP contract + Undici body drain on 2xx
    const seen = [];
    const logs = [];
    const tracked200 = makeTrackedResponse('{"deployed":true}', 200);
    const okRes = await runCiDeployWebhook({
      env: {
        VPS_DEPLOY_HOOK_URL: 'https://deploy.example.test/hooks/SuperSecretHookSeg99?sig=QuerySecretVal88',
        API_SECRET_KEY: 'pae_deploy_secret_key_777',
        EXPECTED_COMMIT_SHA: 'deadbeef1234567890abcdef1234567890abcdef',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_REPOSITORY: 'owner/pin-arbitrage-engine'
      },
      logger: { log: (m) => logs.push(m), error: (m) => logs.push(m) },
      fetchImpl: async (url, init) => { seen.push({ url, init }); return tracked200.res; }
    });
    assert.deepEqual([okRes.ok, okRes.status, tracked200.wasDrained()], [true, 200, true]);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, 'https://deploy.example.test/hooks/SuperSecretHookSeg99?sig=QuerySecretVal88');
    assert.equal(seen[0].init.method, 'POST');
    assert.equal(seen[0].init.redirect, 'error');
    assert.ok(seen[0].init.signal instanceof AbortSignal);
    assert.deepEqual(seen[0].init.headers, {
      Authorization: 'Bearer pae_deploy_secret_key_777',
      'Content-Type': 'application/json'
    });
    assert.deepEqual(JSON.parse(seen[0].init.body), {
      expected_sha: 'deadbeef1234567890abcdef1234567890abcdef',
      commit_sha: 'deadbeef1234567890abcdef1234567890abcdef',
      ref: 'refs/heads/main',
      repository: 'owner/pin-arbitrage-engine'
    });
    const okLogs = logs.join('\n');
    for (const secret of ['pae_deploy_secret_key_777', 'SuperSecretHookSeg99', 'QuerySecretVal88']) {
      assert.equal(okLogs.includes(secret), false, `Success log leaked "${secret}"`);
    }

    // Fail-closed URL & env validation (strict https:, 0 userinfo, 0 cleartext even on loopback, non-empty API_SECRET_KEY)
    let badFetchHits = 0;
    const forbidFetch = async () => { badFetchHits += 1; return new Response('ok', { status: 200 }); };
    const silent = { log() {}, error() {} };
    for (const badUrl of [
      '',
      'not a url',
      'http://deploy.example.test/hook',
      'http://127.0.0.1:8080/hook',
      'ftp://deploy.example.test/hook',
      'https://admin:embedded_pw_42@deploy.example.test/hook'
    ]) {
      assert.throws(() => validateDeployWebhookUrl(badUrl));
      const r = await runCiDeployWebhook({
        env: { VPS_DEPLOY_HOOK_URL: badUrl, API_SECRET_KEY: 'key_999' },
        fetchImpl: forbidFetch,
        logger: silent
      });
      assert.deepEqual([r.ok, r.status], [false, 0]);
      assert.equal(r.error.includes('embedded_pw_42'), false);
    }
    const noKeyRes = await runCiDeployWebhook({
      env: { VPS_DEPLOY_HOOK_URL: 'https://deploy.example.test/hook', API_SECRET_KEY: '   ' },
      fetchImpl: forbidFetch,
      logger: silent
    });
    assert.deepEqual([noKeyRes.ok, noKeyRes.status, badFetchHits], [false, 0, 0]);
    assert.match(noKeyRes.error, /API_SECRET_KEY/);
  });

  it('redacts non-2xx errors, cancels oversized bodies, scrubs thrown fetch errors, and fails closed via CLI subprocess', async () => {
    const errLogs = [];
    const hookUrl = 'https://deploy.example.test/hook/HookPathToken_ABC999?token=HookQueryToken_XYZ888';
    const apiKey = 'pae_bearer_secret_555';
    const res502 = await runCiDeployWebhook({
      env: { VPS_DEPLOY_HOOK_URL: hookUrl, API_SECRET_KEY: apiKey, EXPECTED_COMMIT_SHA: 'abc1234' },
      logger: { log: (m) => errLogs.push(m), error: (m) => errLogs.push(m) },
      fetchImpl: async () => new Response(
        `failed ${hookUrl} Bearer ${apiKey} postgres://u:db_pw_333@db/pae enc:v1:iv1:tg1:ct1`,
        { status: 502 }
      )
    });
    assert.deepEqual([res502.ok, res502.status], [false, 502]);
    const combined502 = `${res502.error}\n${errLogs.join('\n')}`;
    for (const leak of [apiKey, 'HookPathToken_ABC999', 'HookQueryToken_XYZ888', 'db_pw_333', 'iv1:tg1:ct1']) {
      assert.equal(combined502.includes(leak), false, `502 output leaked "${leak}"`);
    }

    const huge = makeOversizedResponse(500);
    const hugeRes = await runCiDeployWebhook({
      env: { VPS_DEPLOY_HOOK_URL: hookUrl, API_SECRET_KEY: apiKey },
      logger: { log() {}, error() {} },
      fetchImpl: async () => huge.res
    });
    assert.deepEqual([hugeRes.ok, hugeRes.status, huge.getState().cancelled, huge.getState().pulls <= 4], [false, 500, true, true]);

    const throwRes = await runCiDeployWebhook({
      env: { VPS_DEPLOY_HOOK_URL: hookUrl, API_SECRET_KEY: apiKey },
      logger: { log() {}, error() {} },
      fetchImpl: async () => {
        throw Object.assign(new Error(`redirect blocked for ${hookUrl}`), {
          cause: new Error(`auth Bearer ${apiKey} rejected`)
        });
      }
    });
    assert.deepEqual([throwRes.ok, throwRes.status], [false, 0]);
    for (const leak of [apiKey, 'HookPathToken_ABC999', 'HookQueryToken_XYZ888']) {
      assert.equal(throwRes.error.includes(leak), false, `Thrown error leaked "${leak}"`);
    }

    assert.equal(
      redactDeployWebhookText('cloudflare_api_token=cf_live_999', { apiSecretKey: 'x', webhookUrl: '' }).includes('cf_live_999'),
      false
    );

    const cliFail = spawnSync(process.execPath, [path.resolve(process.cwd(), 'scripts/ci-deploy-webhook.mjs')], {
      encoding: 'utf8',
      env: {
        ...process.env,
        VPS_DEPLOY_HOOK_URL: 'http://deploy.example.test/secret_cli_path_99?sig=cli_q_88',
        API_SECRET_KEY: 'cli_bearer_secret_77'
      }
    });
    assert.equal(cliFail.status, 1);
    const cliOut = `${cliFail.stdout}\n${cliFail.stderr}`;
    for (const leak of ['secret_cli_path_99', 'cli_q_88', 'cli_bearer_secret_77']) {
      assert.equal(cliOut.includes(leak), false, `CLI output leaked "${leak}"`);
    }
    assert.match(cliFail.stderr, /must use https:/i);
  });
});

describe('240.2 1:1 Secret Redaction Field-List Parity & Standalone notify-fanout Closure', () => {
  it('enforces exact 1:1 SECRET_FIELD_LIST parity, redacts all 6 new field pairs idempotently, and keeps notify-fanout 0-external-import', () => {
    const ciFields = getCiSecretFieldNames();
    const nfFields = getNotifySecretFieldNames();
    assert.deepEqual([...ciFields], [...nfFields], 'src/lib/ci-redaction.mjs and notify-fanout/main.mjs SECRET_FIELD_LIST must match 1:1');

    const allNewFields = NEW_SECRET_FIELD_PAIRS.flat();
    for (const field of allNewFields) {
      assert.ok(ciFields.includes(field), `src/lib/ci-redaction.mjs missing secret field "${field}"`);
      assert.ok(nfFields.includes(field), `notify-fanout/main.mjs missing secret field "${field}"`);
    }

    // Behavioral redaction parity across key=val, JSON "key": "val", and ?key=val query forms + idempotency
    for (const [idx, field] of allNewFields.entries()) {
      const val = `raw_secret_val_${idx}_XyZ987`;
      const samples = [
        `${field}=${val} ok=1`,
        `{"${field}": "${val}", "safe": true}`,
        `https://app.hymum.com/cb?${field}=${val}&keep=yes`
      ];
      for (const sample of samples) {
        const ciOut = redactCredentialSecrets(sample);
        const nfOut = notifyRedactCredentialSecrets(sample);
        assert.equal(ciOut, nfOut, `Behavioral redaction mismatch for ${field}: ci="${ciOut}" vs nf="${nfOut}"`);
        assert.equal(ciOut.includes(val), false, `Failed to redact ${field} value in "${sample}" -> "${ciOut}"`);
        assert.ok(ciOut.includes('[REDACTED]'), `Expected [REDACTED] marker for ${field} in "${ciOut}"`);
        assert.equal(redactCredentialSecrets(ciOut), ciOut, `ci-redaction must be idempotent for ${field}`);
        assert.equal(notifyRedactCredentialSecrets(nfOut), nfOut, `notify-fanout redaction must be idempotent for ${field}`);
      }
    }

    // database_url with postgres:// URI remains idempotent (no double redaction corruption)
    const pgSample = 'database_url="postgres://pg:super_pg_pw@db.internal:5432/pae"';
    const pgCi = redactCredentialSecrets(pgSample);
    const pgNf = notifyRedactCredentialSecrets(pgSample);
    assert.equal(pgCi, pgNf);
    assert.equal(pgCi.includes('super_pg_pw'), false);
    assert.equal(redactCredentialSecrets(pgCi), pgCi);

    // Zero-external-import closure for ubuntu-slim sparse-checkout
    const nfClosure = inspectStaticImportClosure('.github/actions/notify-fanout/main.mjs', process.cwd());
    assert.deepEqual(
      [nfClosure.ok, nfClosure.visitedFiles, nfClosure.bareThirdPartySpecifiers, nfClosure.dynamicThirdPartySpecifiers],
      [true, ['.github/actions/notify-fanout/main.mjs'], [], []]
    );
  });
});

describe('240.3 Permanent Iron Gate G4, DISPATCH_LEASE_TOKEN Event-Path Masking & Modular Hygiene Split', () => {
  it('verifies live workflows, zero forwarding shims, clean hygiene DAG closures, and rejects every Gate G4 regression', async () => {
    const live = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.deepEqual([live.ok, live.workflowCount, live.dbJobCount, live.setupActionCount, live.errors.length], [true, 9, 25, 25, 0]);

    // Clean-break modular split: zero forwarding shims on workflow-hygiene-rules.mjs
    assert.equal('checkCiWorkflow' in hygieneRules, false, 'workflow-hygiene-rules.mjs must NOT keep a checkCiWorkflow shim');
    assert.equal('checkOvernightOrchestratorWorkflow' in hygieneRules, false, 'workflow-hygiene-rules.mjs must NOT keep a checkOvernightOrchestratorWorkflow shim');
    assert.equal(typeof hygieneRules.unwrapParens, 'function');
    assert.equal(typeof hygieneRules.splitTopLevelOp, 'function');

    const rulesClosure = inspectStaticImportClosure('scripts/lib/workflow-hygiene-rules.mjs', process.cwd());
    assert.deepEqual(rulesClosure.visitedFiles, ['scripts/lib/workflow-hygiene-rules.mjs']);
    for (const mod of ['scripts/lib/workflow-hygiene-ci.mjs', 'scripts/lib/workflow-hygiene-security.mjs', 'scripts/lib/workflow-hygiene-gates.mjs', 'scripts/lib/workflow-hygiene-check.mjs']) {
      const c = inspectStaticImportClosure(mod, process.cwd());
      assert.deepEqual([c.ok, c.bareThirdPartySpecifiers.length, c.dynamicThirdPartySpecifiers.length], [true, 0, 0], `${mod} closure failed`);
    }

    // Live workflow contracts: related-pins DISPATCH_LEASE_TOKEN, newborn NEWBORN_PIN_IDS, ci.yml Step 3 & untouched Step 3b
    const [rpYml, nbYml, ciYml] = await Promise.all([
      loadWorkflowText('related-pins-crawler.yml'),
      loadWorkflowText('newborn-hunter.yml'),
      loadWorkflowText('ci.yml')
    ]);
    assert.equal(/^\s*DISPATCH_LEASE_TOKEN:/m.test(rpYml), false, 'related-pins-crawler.yml must NOT expose DISPATCH_LEASE_TOKEN in step env:');
    assert.equal((rpYml.match(/DISPATCH_LEASE_TOKEN="\$\(jq -r '\.inputs\.dispatch_lease_token \/\/ ""' "\$GITHUB_EVENT_PATH"/g) || []).length, 2);
    assert.equal((rpYml.match(/_mask "\$DISPATCH_LEASE_TOKEN"/g) || []).length, 2);
    assert.equal((rpYml.match(/\bexport DISPATCH_LEASE_TOKEN\b/g) || []).length, 2);
    assert.match(nbYml, /_mask "\$\{NEWBORN_PIN_IDS\}"/);
    assert.match(ciYml, /elif \[ -n "\$\{VPS_DEPLOY_HOOK_URL\}" \]; then\n\s+node scripts\/ci-deploy-webhook\.mjs\n\s+exit 0/);
    assert.match(ciYml, /npx --yes wrangler@4\.177\.0 deploy --config workers\/wake-shield\/wrangler\.toml/);

    // Negative synthetic Iron Gate G4 regressions
    const base = await buildLiveBaselineRepoMap();
    const cr = base['.github/workflows/crawler-pipeline.yml'];
    const setupNode = base['.github/actions/setup-pae-node/action.yml'];
    const cases = [
      [
        'curl Bearer header in workflow run:',
        { '.github/workflows/crawler-pipeline.yml': cr.replace('curl -s --max-time 3 https://api.ipify.org', 'curl -s -H "Authorization: Bearer ${API_SECRET_KEY}" https://example.test') },
        /\[Gate G4\] forbidden secret\/auth header in curl argv/i
      ],
      [
        'multiline curl with secret URL env var in workflow run:',
        { '.github/workflows/crawler-pipeline.yml': cr.replace('curl -s --max-time 3 https://api.ipify.org', 'curl --fail \\\n            -X POST "${OVERNIGHT_ALERT_WEBHOOK_URL}"') },
        /\[Gate G4\] forbidden secret\/auth header in curl argv/i
      ],
      [
        'curl -u user:pass in workflow run:',
        { '.github/workflows/crawler-pipeline.yml': cr.replace('curl -s --max-time 3 https://api.ipify.org', 'curl -s -u "admin:pw" https://example.test') },
        /\[Gate G4\] forbidden secret\/auth header in curl argv/i
      ],
      [
        'curl with x-api-key header in composite action run:',
        { '.github/actions/setup-pae-node/action.yml': setupNode + '      run: curl -H "x-api-key: $API_SECRET_KEY" https://example.test\n' },
        /setup-pae-node\/action\.yml.*\[Gate G4\] forbidden secret\/auth header in curl argv/i
      ],
      [
        'generalized ::add-mask:: bypass masking unrelated var after tr -d line',
        {
          '.github/workflows/related-pins-crawler.yml': rpYml.replace(
            'if [ -n "$DISPATCH_LEASE_TOKEN" ]; then _mask "$DISPATCH_LEASE_TOKEN"; fi',
            'echo "::add-mask::$UNRELATED_RAW_SECRET"'
          )
        },
        /::add-mask:: step must strip CR\/LF/i
      ],
      [
        'generalized ::add-mask:: bypass in action manifest',
        { '.github/actions/setup-pae-node/action.yml': setupNode + '      run: printf "::add-mask::%s\\n" "$RAW_TOKEN"\n' },
        /setup-pae-node\/action\.yml.*::add-mask:: step must strip CR\/LF/i
      ],
      [
        'DISPATCH_LEASE_TOKEN re-added to step env:',
        {
          '.github/workflows/related-pins-crawler.yml': rpYml.replace(
            "          TRIGGER_SOURCE: ${{ inputs.trigger_source || 'manual' }}\n        run: |",
            "          TRIGGER_SOURCE: ${{ inputs.trigger_source || 'manual' }}\n          DISPATCH_LEASE_TOKEN: ${{ inputs.dispatch_lease_token || '' }}\n        run: |"
          )
        },
        /\[Gate G4\] forbidden DISPATCH_LEASE_TOKEN \/ inputs\.dispatch_lease_token in env:/i
      ],
      [
        'renamed env var binding inputs.dispatch_lease_token',
        {
          '.github/workflows/related-pins-crawler.yml': rpYml.replace(
            "          TRIGGER_SOURCE: ${{ inputs.trigger_source || 'manual' }}\n        run: |",
            "          TRIGGER_SOURCE: ${{ inputs.trigger_source || 'manual' }}\n          LEASE_ALIAS: ${{ inputs.dispatch_lease_token || '' }}\n        run: |"
          )
        },
        /\[Gate G4\] forbidden DISPATCH_LEASE_TOKEN \/ inputs\.dispatch_lease_token in env:/i
      ],
      [
        'related-pins crawl-seeds missing _mask "$DISPATCH_LEASE_TOKEN"',
        {
          '.github/workflows/related-pins-crawler.yml': rpYml.replace(
            'if [ -n "$DISPATCH_LEASE_TOKEN" ]; then _mask "$DISPATCH_LEASE_TOKEN"; fi',
            '# dropped mask'
          )
        },
        /related-pins-crawler\.yml \[job:crawl-seeds\]: \[Gate G4\] must read DISPATCH_LEASE_TOKEN/i
      ],
      [
        'related-pins consolidate missing $GITHUB_EVENT_PATH jq read',
        {
          '.github/workflows/related-pins-crawler.yml': (() => {
            const idx = rpYml.indexOf('\n  consolidate:\n');
            return rpYml.slice(0, idx) + rpYml.slice(idx).replace(
              'DISPATCH_LEASE_TOKEN="$(jq -r \'.inputs.dispatch_lease_token // ""\' "$GITHUB_EVENT_PATH" 2>/dev/null | tr -d \'\\r\\n\' || true)"',
              'DISPATCH_LEASE_TOKEN=""'
            );
          })()
        },
        /related-pins-crawler\.yml \[job:consolidate\]: \[Gate G4\] must read DISPATCH_LEASE_TOKEN/i
      ],
      [
        'newborn-hunter hunter-fleet missing NEWBORN_PIN_IDS _mask',
        {
          '.github/workflows/newborn-hunter.yml': nbYml.replace('_mask "${NEWBORN_PIN_IDS}"', '# dropped pin mask')
        },
        /newborn-hunter\.yml \[job:hunter-fleet\]: \[Gate G4\] NEWBORN_PIN_IDS must be masked/i
      ]
    ];

    for (const [label, overrides, pattern] of cases) {
      await withTempSyntheticRepo('pae-240-g4-', { ...base, ...overrides }, (rootDir) => {
        assert.throws(
          () => verifyWorkflowVaultAndDualModeHygiene(rootDir),
          pattern,
          `Expected Gate G4 failure matching ${pattern} for: ${label}`
        );
      });
    }
  });
});

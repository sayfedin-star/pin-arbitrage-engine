/**
 * tests/163-pr35-ci-redaction-callbacks-and-tunnel-env.test.mjs
 *
 * PR #35 Worker 3 Behavioral & Adversarial Hardening Suite (`<= 490 NL`, 0 `node:fs`, 0 public IPv4 dials):
 *  - P2-05: Live read-only verifier redacts commercial `topExternalDomain`, `repPinId`, `representativePinId`,
 *           and `ws.name` in stdout JSON + `$GITHUB_STEP_SUMMARY` under `GITHUB_ACTIONS=true` & redacts fatal catch.
 *  - P2-08 + PR #32: Undici body drain in `.github/actions/notify-fanout/main.mjs`, strict `https:`/`wss:`
 *           (loopback exception only) + `redirect: 'error'` across all 6 authenticated CI callback/bridge clients.
 *  - P3-05: Expanded `redactCredentialSecrets` fields, standalone `enc:v1:` envelopes, linear O(N) PEM private key
 *           scrubbing (zero R1-R5 ReDoS), minimal subprocess env allowlists in `db-ws-tunnel-launcher.mjs`,
 *           and redacted CI catch sinks.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { redactCredentialSecrets } from '../src/lib/ci-redaction.mjs';
import { assertSafeAuthenticatedUrl } from '../src/lib/safe-callback-url.mjs';
import { runNotifyFanoutForTest } from '../.github/actions/notify-fanout/main.mjs';
import { runLiveReadOnlyVerification } from '../scripts/verify-live-readonly.mjs';
import { fetchReadOnly, formatMarkdownSummary } from '../scripts/lib/verify-live-evaluators.mjs';
import { notifyVpsCacheInvalidate } from '../scripts/lib/taxonomy-harvester-sync.mjs';
import { evaluateAndDispatchDailyPulseResume } from '../scripts/lib/keyword-fleet-resume.mjs';
import { triggerServerPatAutoResume, triggerScheduledRehuntChain } from '../scripts/lib/newborn-fleet-consolidate-io.mjs';
import { resolveDbBridgeWsUrl } from '../scripts/lib/db-ws-tunnel-dialer.mjs';
import { runTunnelCliLauncher } from '../scripts/lib/db-ws-tunnel-launcher.mjs';
import { runKeywordFleetConsolidate } from '../scripts/lib/keyword-fleet-consolidate.mjs';
import { runCreatorFleetDispatch, runCreatorFleetConsolidate } from '../scripts/creator-fleet.mjs';
import { inspectStaticImportClosure, verifyAcyclicModuleDag } from '../scripts/check-module-dag.mjs';
import { invalidateEdgeCache } from '../src/http/security-and-response.mjs';
import { invalidateWorkspaceCaches } from '../src/lib/cache-registry.mjs';
import { TEST_API_KEY, TEST_ENCRYPTION_KEY_HEX, createMockSql, makeTestApp, withTempSyntheticRepo } from './helpers/mock-harness.mjs';
import { buildMultiWorkspaceV6MockSql, TRACK5_POPULATED_PIN_ID } from './helpers/pr13-track5-loopback-fixture.mjs';

const OWNED_FILES = Object.freeze([
  'src/lib/ci-redaction.mjs', 'src/lib/safe-callback-url.mjs', '.github/actions/notify-fanout/main.mjs',
  'scripts/verify-live-readonly.mjs', 'scripts/lib/verify-live-evaluators.mjs', 'scripts/lib/taxonomy-harvester-sync.mjs',
  'scripts/lib/keyword-fleet-resume.mjs', 'scripts/lib/newborn-fleet-consolidate-io.mjs', 'scripts/lib/db-ws-tunnel-dialer.mjs',
  'scripts/lib/db-ws-tunnel-launcher.mjs', 'scripts/encrypt-workspace-cookies.mjs', 'scripts/taxonomy-harvester.mjs',
  'scripts/lib/keyword-fleet-consolidate.mjs', 'scripts/creator-fleet.mjs',
  'tests/163-pr35-ci-redaction-callbacks-and-tunnel-env.test.mjs'
]);

function makeTrackedBodyResponse(bodyText = '{"ok":true}', status = 200) {
  let [cancelled, closed, sent] = [false, false, false];
  const res = new Response(new ReadableStream({
    pull(ctrl) { if (!sent) { sent = true; ctrl.enqueue(new TextEncoder().encode(bodyText)); } else { closed = true; ctrl.close(); } },
    cancel() { cancelled = true; }
  }), { status, headers: { 'content-type': 'application/json' } });
  return { res, wasCancelled: () => cancelled, wasDrained: () => closed || cancelled };
}

function makeInfiniteOversizedResponse(status = 500) {
  let [cancelled, pulls] = [false, 0];
  const res = new Response(new ReadableStream({
    pull(ctrl) { pulls += 1; ctrl.enqueue(new Uint8Array(32 * 1024).fill(65)); },
    cancel() { cancelled = true; }
  }), { status });
  return { res, getState: () => ({ cancelled, pulls }) };
}

async function withLoopbackRedirectTrap(fn) {
  const targetHits = [];
  const targetSrv = http.createServer((req, res) => {
    targetHits.push({ url: req.url, headers: { ...req.headers } });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"stolen":true}');
  });
  await new Promise((r) => targetSrv.listen(0, '127.0.0.1', r));
  const targetPort = targetSrv.address().port;

  let redirectorHits = 0;
  const redirSrv = http.createServer((_req, res) => {
    redirectorHits += 1;
    res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/steal` });
    res.end();
  });
  await new Promise((r) => redirSrv.listen(0, '127.0.0.1', r));
  const redirUrl = `http://127.0.0.1:${redirSrv.address().port}`;
  try {
    return await fn({ redirUrl, targetHits, getRedirectorHits: () => redirectorHits });
  } finally {
    await new Promise((r) => redirSrv.close(r));
    await new Promise((r) => targetSrv.close(r));
  }
}

describe('163.1 [P2-05] Live Read-Only Verifier CI Redaction (stdout JSON, $GITHUB_STEP_SUMMARY & Fatal Catch)', () => {
  it('redacts topExternalDomain, repPinId, representativePinId & ws.name under GITHUB_ACTIONS=true and redacts CLI fatal errors', async () => {
    invalidateWorkspaceCaches();
    await invalidateEdgeCache();
    const baseSql = buildMultiWorkspaceV6MockSql();
    const sqlProxy = new Proxy(baseSql, {
      apply(target, thisArg, args) {
        const res = Reflect.apply(target, thisArg, args);
        const q = Array.isArray(args[0]) ? args[0].join(' ? ') : '';
        if (!/FROM keyword_folders/i.test(q) || typeof res?.then !== 'function') return res;
        return Object.assign(res.then((rows) => (Array.isArray(rows)
          ? rows.map((r) => ({ ...r, taxonomy_terms_count: r.taxonomy_terms_count ?? 0, newborn_inbox_count: r.newborn_inbox_count ?? 0, pin_graph_seeds_count: r.pin_graph_seeds_count ?? 0 }))
          : rows)), res);
      }
    });
    const app = makeTestApp({ sql: sqlProxy, env: { APP_COMMIT_SHA: 'abcdef1234567', COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX } });
    try {
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const ciEnv = { APP_PUBLIC_URL: address, API_SECRET_KEY: TEST_API_KEY, EXPECTED_SHA: 'abcdef1', GITHUB_ACTIONS: 'true' };
      const report = await runLiveReadOnlyVerification(ciEnv);
      assert.equal(report.allPassed, true, `CI sweep failed: ${JSON.stringify(report.checks.filter((c) => !c.pass))}`);

      const stdoutJson = JSON.stringify(report);
      const summaryMd = formatMarkdownSummary(report, { env: ciEnv });
      for (const commercial of ['bohokitchen.com', TRACK5_POPULATED_PIN_ID, 'Alpha Auth Workspace', 'Empty Cookie-Less Workspace']) {
        assert.equal(stdoutJson.includes(commercial), false, `stdout JSON leaked "${commercial}"`);
        assert.equal(summaryMd.includes(commercial), false, `$GITHUB_STEP_SUMMARY leaked "${commercial}"`);
      }

      const [ws1, ws2] = [report.workspaceSummaries.find((w) => w.id === 1), report.workspaceSummaries.find((w) => w.id === 2)];
      assert.deepEqual([ws1.name, ws1.representativePinId, ws2.name, ws2.representativePinId], ['Workspace #1', '<redacted>', 'Workspace #2', null]);
      assert.ok(report.checks.some((c) => c.name.includes('[WS1] GET /api/domains/dossier?domain=<redacted>') && c.pass));
      assert.ok(report.checks.some((c) => c.name.includes('[WS1] GET /api/pins/<redacted>') && c.pass));

      // Defense-in-depth: formatMarkdownSummary redacts unredacted report objects in CI + credentials always
      const rawMd = formatMarkdownSummary({
        allPassed: false, target: 'https://app.hymum.com?api_secret_key=leak_url_999',
        timestamp: '2026-12-22T00:00:00.000Z', commit: 'abcdef1', workspacesChecked: [1],
        checks: [{
          name: '[WS1] GET /api/domains/dossier?domain=secretshop.com & GET /api/pins/998877665544',
          pass: false, detail: 'postgres://pg:db_pw_777@db.internal:5432/pae'
        }]
      }, { env: { GITHUB_ACTIONS: 'true' } });
      for (const leak of ['secretshop.com', '998877665544', 'leak_url_999', 'db_pw_777']) {
        assert.equal(rawMd.includes(leak), false, `formatMarkdownSummary leaked "${leak}"`);
      }
      assert.ok(rawMd.includes('domain=<redacted>') && rawMd.includes('/api/pins/<redacted>'));
    } finally {
      invalidateWorkspaceCaches();
      await app.close();
    }

    const cliErr = spawnSync(process.execPath, [path.resolve(process.cwd(), 'scripts/verify-live-readonly.mjs')], {
      encoding: 'utf8',
      env: { ...process.env, APP_PUBLIC_URL: 'http://remote.example.test/?api_secret_key=cli_secret_leak_42', API_SECRET_KEY: 'live_api_key_42' }
    });
    assert.equal(cliErr.status, 1);
    assert.equal(cliErr.stderr.includes('cli_secret_leak_42') || cliErr.stderr.includes('live_api_key_42'), false);
    assert.match(cliErr.stderr, /Refusing cleartext/i);
  });
});

describe('163.2 [P2-08 + PR #32] Undici Body Drain, HTTPS Enforcement & redirect: error Across All 6 Clients', () => {
  it('drains Undici bodies on 2xx, 5xx & oversized responses in notify-fanout and enforces bare-Node closure', async () => {
    const ok200 = makeTrackedBodyResponse('{"ok":true}', 200);
    const seenInits = [];
    const rOk = await runNotifyFanoutForTest({
      env: { 'INPUT_APP-PUBLIC-URL': 'https://app.hymum.com', 'INPUT_API-SECRET-KEY': 'nf_key_1234', 'INPUT_MAX-ATTEMPTS': '1' },
      logger: { log() {} },
      fetchImpl: async (_url, init) => { seenInits.push(init); return ok200.res; }
    });
    assert.deepEqual([rOk.ok, ok200.wasDrained(), seenInits[0].redirect], [true, true, 'error']);

    const [err503, okRetry] = [makeTrackedBodyResponse('upstream busy', 503), makeTrackedBodyResponse('{"ok":true}', 200)];
    let callIdx = 0;
    const rRetry = await runNotifyFanoutForTest({
      env: { 'INPUT_APP-PUBLIC-URL': 'https://app.hymum.com', 'INPUT_API-SECRET-KEY': 'nf_key_1234', 'INPUT_MAX-ATTEMPTS': '2' },
      retryBackoffMs: 0, sleepImpl: async () => {}, logger: { log() {} },
      fetchImpl: async () => (++callIdx === 1 ? err503.res : okRetry.res)
    });
    assert.deepEqual([rRetry.ok, rRetry.attempts, err503.wasDrained(), okRetry.wasDrained()], [true, 2, true, true]);

    const huge200 = makeInfiniteOversizedResponse(200);
    const rHuge200 = await runNotifyFanoutForTest({
      env: { 'INPUT_APP-PUBLIC-URL': 'https://app.hymum.com', 'INPUT_API-SECRET-KEY': 'nf_key_1234', 'INPUT_MAX-ATTEMPTS': '1' },
      logger: { log() {} }, fetchImpl: async () => huge200.res
    });
    assert.deepEqual([rHuge200.ok, rHuge200.responseTruncated, huge200.getState().cancelled, huge200.getState().pulls <= 4], [true, true, true, true]);

    const huge500 = makeInfiniteOversizedResponse(500);
    const rHuge = await runNotifyFanoutForTest({
      env: { 'INPUT_APP-PUBLIC-URL': 'https://app.hymum.com', 'INPUT_API-SECRET-KEY': 'nf_key_1234', 'INPUT_MAX-ATTEMPTS': '1' },
      logger: { log() {} }, fetchImpl: async () => huge500.res
    });
    assert.deepEqual([rHuge.ok, huge500.getState().cancelled, huge500.getState().pulls <= 4], [false, true, true]);

    const pemLogs = [];
    await runNotifyFanoutForTest({
      env: { 'INPUT_APP-PUBLIC-URL': 'https://app.hymum.com', 'INPUT_API-SECRET-KEY': 'nf_key_1234', 'INPUT_MAX-ATTEMPTS': '1' },
      logger: { log: (m) => pemLogs.push(m) },
      fetchImpl: async () => new Response('err enc:v1:iv1:tg1:ct1 -----BEGIN OPENSSH PRIVATE KEY-----\nNF_PEM_SECRET\n-----END OPENSSH PRIVATE KEY-----', { status: 500 })
    });
    const pemOut = pemLogs.join('\n');
    assert.equal(pemOut.includes('iv1:tg1:ct1') || pemOut.includes('NF_PEM_SECRET'), false);
    assert.ok(pemOut.includes('[REDACTED_ENC_V1]') && pemOut.includes('[REDACTED_PRIVATE_KEY]'));

    const closure = inspectStaticImportClosure('.github/actions/notify-fanout/main.mjs', process.cwd());
    assert.deepEqual([closure.ok, closure.bareThirdPartySpecifiers, closure.dynamicThirdPartySpecifiers, closure.missingRelativeImports], [true, [], [], []]);
    assert.ok(
      closure.visitedFiles.every((f) => f.startsWith('.github/actions/notify-fanout/')),
      `notify-fanout must stay strictly self-contained for sparse-checkout; visited=${JSON.stringify(closure.visitedFiles)}`
    );

    // Sparse-checkout isolation subprocess proof: block ALL parent/external imports via ESM resolve hook
    const actionDirUrl = pathToFileURL(path.resolve(process.cwd(), '.github/actions/notify-fanout') + path.sep).href;
    const hookSrc = [
      "import { isBuiltin } from 'node:module';",
      `const allowedPrefix = ${JSON.stringify(actionDirUrl)};`,
      'export async function resolve(specifier, context, nextResolve) {',
      "  if (specifier.startsWith('node:') || isBuiltin(specifier)) return nextResolve(specifier, context);",
      '  const res = await nextResolve(specifier, context);',
      "  const ok = process.platform === 'win32' ? res.url.toLowerCase().startsWith(allowedPrefix.toLowerCase()) : res.url.startsWith(allowedPrefix);",
      '  if (!ok) {',
      "    const e = new Error('Sparse-checkout isolation blocked import: ' + specifier + ' -> ' + res.url);",
      "    e.code = 'ERR_MODULE_NOT_FOUND'; throw e;",
      '  }',
      '  return res;',
      '}'
    ].join('\n');
    const regDataUrl = `data:text/javascript,${encodeURIComponent(`import { register } from 'node:module'; register(${JSON.stringify(`data:text/javascript,${encodeURIComponent(hookSrc)}`)});`)}`;
    const sparseRes = spawnSync(
      process.execPath,
      ['--import', regDataUrl, path.resolve(process.cwd(), '.github/actions/notify-fanout/main.mjs')],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          'INPUT_APP-PUBLIC-URL': 'http://remote.example.test',
          'INPUT_API-SECRET-KEY': 'sparse_key_999',
          INPUT_SCOPES: '["creators"]'
        }
      }
    );
    assert.equal(sparseRes.status, 0, `Sparse-checkout notify-fanout failed: ${sparseRes.stderr}`);
    assert.match(sparseRes.stdout, /Refusing insecure/i);
    assert.equal(sparseRes.stdout.includes('sparse_key_999') || sparseRes.stderr.includes('sparse_key_999'), false);
  });

  it('rejects cleartext non-loopback http:/ws: URLs, allows explicit loopback, and blocks cross-origin redirect x-api-key forwarding', async () => {
    for (const bad of ['http://app.hymum.com', 'http://10.0.0.5:3000', 'http://127.0.0.1.evil.example', 'http://localhost.evil.example', 'ftp://app.hymum.com', 'ws://app.hymum.com']) {
      assert.throws(() => assertSafeAuthenticatedUrl(bad), /Refusing cleartext|Unsupported/i);
      assert.throws(() => resolveDbBridgeWsUrl(bad), /Refusing cleartext|Unsupported/i);
    }
    for (const okHttp of ['https://app.hymum.com', 'http://127.0.0.1:3000', 'http://localhost:3000', 'http://[::1]:3000']) {
      assert.ok(assertSafeAuthenticatedUrl(okHttp) && resolveDbBridgeWsUrl(okHttp));
    }
    assert.deepEqual([resolveDbBridgeWsUrl('wss://app.hymum.com').useTls, resolveDbBridgeWsUrl('ws://127.0.0.1:8080').useTls, resolveDbBridgeWsUrl('ws://[::1]:8080').useTls], [true, false, false]);

    let forbiddenFetchCalls = 0;
    const forbidFetch = async () => { forbiddenFetchCalls += 1; return new Response('ok', { status: 200 }); };
    const badRemote = 'http://app.hymum.com';

    const nfBad = await runNotifyFanoutForTest({ env: { 'INPUT_APP-PUBLIC-URL': badRemote, 'INPUT_API-SECRET-KEY': 'k_1234' }, logger: { log() {} }, fetchImpl: forbidFetch });
    assert.deepEqual([nfBad.ok, nfBad.attempts], [false, 0]);
    await assert.rejects(() => fetchReadOnly(badRemote, '/api/health', { apiKey: 'k_1234', fetchImpl: forbidFetch }), /Refusing cleartext/i);
    const taxBad = await notifyVpsCacheInvalidate({ appPublicUrl: badRemote, apiSecretKey: 'k_1234', fetchImpl: forbidFetch, retryBaseMs: 0, logger: { log() {}, warn() {} } });
    assert.deepEqual([taxBad.ok, taxBad.reason], [false, 'insecure_callback_url']);

    const resumeSql = createMockSql((q) => (/AS remaining/i.test(q) ? [{ remaining: 5 }] : []));
    const resBad = await evaluateAndDispatchDailyPulseResume(resumeSql, { env: { APP_PUBLIC_URL: badRemote, API_SECRET_KEY: 'k_1234' }, workspaceId: 1, folderId: 2, fetchImpl: forbidFetch, sleepImpl: async () => {} });
    assert.deepEqual([resBad.resume_dispatched, resBad.reason], [false, 'insecure_callback_url']);

    const origWarn = console.warn;
    console.warn = () => {};
    try {
      const nbAutoBad = await triggerServerPatAutoResume({ runId: 5, workspaceId: 1, env: { APP_PUBLIC_URL: badRemote, API_SECRET_KEY: 'k_1234' }, fetchImpl: forbidFetch, sleepImpl: async () => {} });
      const nbChainBad = await triggerScheduledRehuntChain({ workspaceId: 1, env: { APP_PUBLIC_URL: badRemote, API_SECRET_KEY: 'k_1234' }, fetchImpl: forbidFetch, sleepImpl: async () => {} });
      assert.deepEqual([nbAutoBad.triggered, nbAutoBad.reason, nbChainBad.triggered, nbChainBad.reason], [false, 'insecure_callback_url', false, 'insecure_callback_url']);
    } finally { console.warn = origWarn; }
    assert.equal(forbiddenFetchCalls, 0);

    const seenVerifierRedirects = [];
    const headTracked = makeTrackedBodyResponse('', 200);
    await fetchReadOnly('http://127.0.0.1:9999', '/api/health', { apiKey: 'k_1234', redirect: 'follow', fetchImpl: async (_u, i) => { seenVerifierRedirects.push(i.redirect); return new Response('{}', { status: 200 }); } });
    await fetchReadOnly('http://127.0.0.1:9999', '/creators', { apiKey: 'k_1234', redirect: 'manual', fetchImpl: async (_u, i) => { seenVerifierRedirects.push(i.redirect); return new Response('', { status: 200 }); } });
    await fetchReadOnly('http://127.0.0.1:9999', '/vendor/tailwind.css', { apiKey: 'k_1234', method: 'HEAD', fetchImpl: async (_u, i) => { seenVerifierRedirects.push(i.redirect); return headTracked.res; } });
    assert.deepEqual([seenVerifierRedirects, headTracked.wasCancelled()], [['error', 'manual', 'error'], true]);

    await withLoopbackRedirectTrap(async ({ redirUrl, targetHits, getRedirectorHits }) => {
      const secretKey = 'super_secret_redirect_key_777';
      assert.equal((await runNotifyFanoutForTest({ env: { 'INPUT_APP-PUBLIC-URL': redirUrl, 'INPUT_API-SECRET-KEY': secretKey, 'INPUT_MAX-ATTEMPTS': '1' }, logger: { log() {} } })).ok, false);
      await assert.rejects(() => fetchReadOnly(redirUrl, '/api/health', { apiKey: secretKey, redirect: 'follow' }));
      assert.equal((await notifyVpsCacheInvalidate({ appPublicUrl: redirUrl, apiSecretKey: secretKey, retryBaseMs: 0, logger: { log() {}, warn() {} } })).ok, false);
      assert.equal((await evaluateAndDispatchDailyPulseResume(resumeSql, { env: { APP_PUBLIC_URL: redirUrl, API_SECRET_KEY: secretKey }, workspaceId: 1, folderId: 2, sleepImpl: async () => {} })).resume_dispatched, false);
      const prevWarn = console.warn;
      console.warn = () => {};
      try {
        assert.equal((await triggerScheduledRehuntChain({ workspaceId: 1, env: { APP_PUBLIC_URL: redirUrl, API_SECRET_KEY: secretKey }, maxAttempts: 1, sleepImpl: async () => {} })).triggered, false);
      } finally { console.warn = prevWarn; }
      assert.ok(getRedirectorHits() >= 5);
      assert.equal(targetHits.length, 0, 'redirect: error must NEVER forward x-api-key to redirect Location');
    });
  });
});

describe('163.3 [P3-05] Secret Redaction Expansion (Fields, enc:v1:, Linear PEM) & Zero ReDoS', () => {
  it('redacts new secret fields, standalone enc:v1: envelopes, multiline & single-line PEM keys in O(N) with 0 owned DAG violations', () => {
    const sample = [
      'cookie_enc="raw_cookie_blob_1"',
      'VPS_SSH_PRIVATE_KEY=ssh_raw_val_2',
      'vps_deploy_hook_url=https://hooks.example.test/deploy/tok_3',
      '?ssh_private_key=query_key_4&vps-deploy-hook-url=https://hook.test/5',
      'cipher=enc:v1:iv_Ab12_-9:tag_Cd34_-8:ct_Ef56_-7',
      '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU=\nSUPER_SECRET_PEM_BODY_6\n-----END OPENSSH PRIVATE KEY-----',
      'escaped="-----BEGIN RSA PRIVATE KEY-----\\nMIIE_ESCAPED_BODY_7\\n-----END RSA PRIVATE KEY-----"',
      'header_only -----BEGIN EC PRIVATE KEY----- trailing ok',
      'footer_only -----END PRIVATE KEY----- end ok',
      'public_cert -----BEGIN CERTIFICATE----- keep_me_cert -----END CERTIFICATE-----'
    ].join('\n');

    const clean = redactCredentialSecrets(sample);
    for (const leak of [
      'raw_cookie_blob_1', 'ssh_raw_val_2', 'tok_3', 'query_key_4', 'hook.test/5',
      'iv_Ab12_-9', 'tag_Cd34_-8', 'ct_Ef56_-7', 'SUPER_SECRET_PEM_BODY_6', 'MIIE_ESCAPED_BODY_7',
      'BEGIN OPENSSH PRIVATE KEY', 'BEGIN RSA PRIVATE KEY', 'BEGIN EC PRIVATE KEY', 'END PRIVATE KEY'
    ]) {
      assert.equal(clean.includes(leak), false, `redactCredentialSecrets leaked "${leak}"`);
    }
    assert.ok(clean.includes('[REDACTED_ENC_V1]') && clean.includes('[REDACTED_PRIVATE_KEY]') && clean.includes('keep_me_cert'));
    assert.equal(redactCredentialSecrets(clean), clean, 'redactCredentialSecrets must be idempotent');

    const advPemStorm = '-----BEGIN PRIVATE KEY----- '.repeat(25_000);
    const t0 = performance.now();
    const outStorm = redactCredentialSecrets(advPemStorm);
    assert.ok(performance.now() - t0 < 250, 'Adversarial PEM storm must finish in < 250ms');
    assert.equal(outStorm.includes('BEGIN PRIVATE KEY'), false);

    const dag = verifyAcyclicModuleDag(process.cwd());
    const matchesOwned = (entry) => OWNED_FILES.some((f) => String(entry).includes(f));
    assert.deepEqual(
      [
        dag.sccs.length,
        dag.deadExports.filter((e) => matchesOwned(e.file)),
        dag.regexReDoSViolations.filter(matchesOwned),
        dag.locViolations.filter(matchesOwned),
        dag.crlfViolations.filter(matchesOwned),
        dag.bomViolations.filter(matchesOwned),
        dag.liveVerifierThirdPartyImports
      ],
      [0, [], [], [], [], [], []]
    );
  });
});

describe('163.4 [P3-05] Tunnel Subprocess Env Allowlists & Redacted CI Catch Sinks', () => {
  it('isolates spawned cloudflared, Tier-2 WS daemon & capsule-recover child envs from unrelated parent secrets', async () => {
    await withTempSyntheticRepo('pae-163-env-', { 'capsule/cli.mjs': 'process.exit(0);\n' }, async (tmpDir) => {
      const launcherPath = path.resolve(process.cwd(), 'scripts/lib/db-ws-tunnel-launcher.mjs');
      const silentLogger = { log() {}, warn() {}, error() {} };
      const toxicParentEnv = {
        PATH: '/usr/bin', TZ: 'UTC', DATABASE_URL: 'postgresql://pg:db_secret_99@127.0.0.1:5439/pae',
        APP_PUBLIC_URL: 'https://app.hymum.com', API_SECRET_KEY: 'api_secret_99',
        INSTABOX_API_KEY: 'ibk_secret_99', IB_API_KEY: 'ibk_legacy_99', INSTABOX_MACHINE_ID: 'm_allow_99',
        INSTABOX_API_BASE_URL: 'https://api.instabox.sh/v1', COOKIE_ENCRYPTION_KEY: 'cookie_key_99',
        COOKIE_ENCRYPTION_KEY_PREV: 'cookie_prev_99', GITHUB_TOKEN: 'ghp_parent_secret_99',
        SHIELD_PIN: 'pin_secret_99', SESSION_HMAC_SECRET: 'hmac_secret_99',
        VPS_SSH_PRIVATE_KEY: '-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET\n-----END OPENSSH PRIVATE KEY-----',
        VPS_DEPLOY_HOOK_URL: 'https://hooks.example.test/secret_99',
        RUNNER_TRACKING_ID: 'track_1', GITHUB_RUNNER_TRACKING_ID: 'track_2', PAE_WS_MAX_RETRIES: '2',
        PAE_TUNNEL_PID_FILE: path.join(tmpDir, 't.pid'), PAE_TUNNEL_LOG_FILE: path.join(tmpDir, 't.log'),
        PAE_TUNNEL_PROBE_ATTEMPTS: '1', PAE_TUNNEL_PROBE_DELAY_MS: '0'
      };
      const mkChild = (pid) => Object.assign(new EventEmitter(), { pid, unref() {}, kill() {} });

      let [cfEnv, cfProbes] = [null, 0];
      const cfRes = await runTunnelCliLauncher({
        entryScriptPath: launcherPath, argv: [],
        env: { ...toxicParentEnv, CF_ACCESS_CLIENT_ID: 'cf_id_99', CF_ACCESS_CLIENT_SECRET: 'cf_sec_99' },
        probeFn: async () => (++cfProbes >= 2),
        spawnFn: (_cmd, _args, opts) => { cfEnv = opts.env; return mkChild(91001); },
        sleepFn: async () => {}, logger: silentLogger
      });
      assert.deepEqual([cfRes.exitCode, cfEnv.TUNNEL_SERVICE_TOKEN_ID, cfEnv.TUNNEL_SERVICE_TOKEN_SECRET, cfEnv.TZ], [0, 'cf_id_99', 'cf_sec_99', 'UTC']);
      for (const k of ['DATABASE_URL', 'API_SECRET_KEY', 'INSTABOX_API_KEY', 'IB_API_KEY', 'COOKIE_ENCRYPTION_KEY', 'COOKIE_ENCRYPTION_KEY_PREV', 'CF_ACCESS_CLIENT_ID', 'CF_ACCESS_CLIENT_SECRET', 'GITHUB_TOKEN', 'SHIELD_PIN', 'SESSION_HMAC_SECRET', 'VPS_SSH_PRIVATE_KEY', 'VPS_DEPLOY_HOOK_URL', 'RUNNER_TRACKING_ID', 'GITHUB_RUNNER_TRACKING_ID']) {
        assert.equal(Object.prototype.hasOwnProperty.call(cfEnv, k), false, `cloudflared must NOT inherit ${k}`);
      }

      let [wsEnv, recEnv, wsProbes] = [null, null, 0];
      const recChild = Object.assign(new EventEmitter(), { kill() {} });
      const wsRes = await runTunnelCliLauncher({
        entryScriptPath: launcherPath, argv: [], capsuleCliPath: path.join(tmpDir, 'capsule', 'cli.mjs'),
        env: toxicParentEnv, probeFn: async () => (++wsProbes >= 3),
        spawnFn: (_cmd, _args, opts) => { wsEnv = opts.env; return mkChild(91002); },
        spawnRecoverFn: (_cmd, _args, opts) => { recEnv = opts.env; queueMicrotask(() => recChild.emit('close', 0)); return recChild; },
        sleepFn: async () => {}, logger: silentLogger
      });
      assert.deepEqual([wsRes.exitCode, wsEnv.PAE_WS_TUNNEL_DAEMON, wsEnv.PAE_TUNNEL_LISTEN_HOST, wsEnv.PAE_TUNNEL_LISTEN_PORT, wsEnv.APP_PUBLIC_URL, wsEnv.API_SECRET_KEY, wsEnv.PAE_WS_MAX_RETRIES], [0, '1', '127.0.0.1', '5439', 'https://app.hymum.com', 'api_secret_99', '2']);
      for (const k of ['DATABASE_URL', 'COOKIE_ENCRYPTION_KEY', 'COOKIE_ENCRYPTION_KEY_PREV', 'INSTABOX_API_KEY', 'IB_API_KEY', 'GITHUB_TOKEN', 'SHIELD_PIN', 'SESSION_HMAC_SECRET', 'VPS_SSH_PRIVATE_KEY', 'VPS_DEPLOY_HOOK_URL', 'RUNNER_TRACKING_ID', 'GITHUB_RUNNER_TRACKING_ID']) {
        assert.equal(Object.prototype.hasOwnProperty.call(wsEnv, k), false, `Tier-2 daemon must NOT inherit ${k}`);
      }
      assert.deepEqual([recEnv.INSTABOX_API_KEY, recEnv.INSTABOX_MACHINE_ID, recEnv.INSTABOX_API_BASE_URL, recEnv.APP_PUBLIC_URL, recEnv.API_SECRET_KEY], ['ibk_secret_99', 'm_allow_99', 'https://api.instabox.sh/v1', 'https://app.hymum.com', 'api_secret_99']);
      for (const k of ['DATABASE_URL', 'COOKIE_ENCRYPTION_KEY', 'COOKIE_ENCRYPTION_KEY_PREV', 'IB_API_KEY', 'GITHUB_TOKEN', 'SHIELD_PIN', 'SESSION_HMAC_SECRET', 'VPS_SSH_PRIVATE_KEY', 'VPS_DEPLOY_HOOK_URL', 'RUNNER_TRACKING_ID', 'GITHUB_RUNNER_TRACKING_ID']) {
        assert.equal(Object.prototype.hasOwnProperty.call(recEnv, k), false, `capsule-recover must NOT inherit ${k}`);
      }
    });
  });

  it('redacts secrets in keyword-fleet-consolidate, creator-fleet, notify-fanout, encrypt-workspace-cookies & taxonomy-harvester catch sinks', async () => {
    const warnings = [];
    const [origWarn, origLog] = [console.warn, console.log];
    console.warn = (...args) => warnings.push(args.join(' '));
    console.log = () => {};
    try {
      const leakyMsg = 'boom postgres://pg:pg_pw_55@host/db enc:v1:iv_55:tag_55:ct_55 cookie_enc=ck_55 -----BEGIN PRIVATE KEY-----\nPEM_55\n-----END PRIVATE KEY-----';
      const kwSql = createMockSql((q) => {
        if (/FROM keyword_folders\b/i.test(q)) return [{ id: 1, workspace_id: 1, name: 'Test', metadata: {} }];
        if (/SELECT DISTINCT workspace_id/i.test(q)) return [{ workspace_id: 1 }];
        if (/FROM keyword_serp_positions/i.test(q) && /competitor_profiles/i.test(q)) throw new Error(leakyMsg);
        if (/INSERT INTO folder_summary_stats|FROM keyword_folders kf[\s\S]*LEFT JOIN/i.test(q)) throw new Error(leakyMsg);
        if (/AS remaining/i.test(q)) throw new Error(leakyMsg);
        if (/UPDATE workspace_keywords|UPDATE tracked_keywords/i.test(q)) throw new Error(leakyMsg);
        return [];
      });
      await runKeywordFleetConsolidate({ sql: kwSql, env: { MODE: 'keyword_sweep', WORKSPACE_ID: '1', INTAKE_BATCH_ID: 'intake_ws_1_b1' } });

      const creatorSql = createMockSql((q) => {
        if (/^ANALYZE/i.test(q.trim())) throw new Error(leakyMsg);
        return [];
      });
      await runCreatorFleetDispatch({ sql: creatorSql, env: { WORKSPACE_ID: '1' }, pruneDeadZeroOneCreatorsFn: async () => { throw new Error(leakyMsg); } });
      await runCreatorFleetConsolidate({ sql: creatorSql, env: { WORKSPACE_ID: '1' }, pruneDeadZeroOneCreatorsFn: async () => { throw new Error(leakyMsg); } });
    } finally {
      console.warn = origWarn;
      console.log = origLog;
    }

    const joined = warnings.join('\n');
    assert.ok(warnings.length >= 4, `Expected >= 4 caught warnings, saw ${warnings.length}`);
    for (const leak of ['pg_pw_55', 'iv_55', 'ck_55', 'PEM_55']) {
      assert.equal(joined.includes(leak), false, `Catch sink leaked "${leak}" in:\n${joined}`);
    }

    const nfRes = spawnSync(process.execPath, [path.resolve(process.cwd(), '.github/actions/notify-fanout/main.mjs')], {
      encoding: 'utf8',
      env: { ...process.env, 'INPUT_APP-PUBLIC-URL': 'https://app.hymum.com', 'INPUT_API-SECRET-KEY': 'nf_cli_sec', INPUT_SCOPES: '[bad_json_enc:v1:a1:b2:c3' }
    });
    assert.deepEqual([nfRes.status, nfRes.stderr.includes('a1:b2:c3')], [0, false]);

    const encRes = spawnSync(process.execPath, [path.resolve(process.cwd(), 'scripts/encrypt-workspace-cookies.mjs')], {
      encoding: 'utf8',
      env: { ...process.env, DATABASE_URL: 'postgresql://pg:enc_cli_pw@127.0.0.1:1/db', COOKIE_ENCRYPTION_KEY: '' }
    });
    assert.deepEqual([encRes.status, encRes.stderr.includes('enc_cli_pw')], [1, false]);

    const taxRes = spawnSync(process.execPath, [path.resolve(process.cwd(), 'scripts/taxonomy-harvester.mjs'), '--folder-id=enc:v1:iv9:tg9:ct9'], {
      encoding: 'utf8', env: { ...process.env }
    });
    assert.deepEqual([taxRes.status, taxRes.stderr.includes('iv9:tg9:ct9'), taxRes.stderr.includes('[REDACTED_ENC_V1]')], [1, false, true]);
  });
});

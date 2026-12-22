/**
 * tests/164-pr35-instabox-supply-chain-and-machine-id.test.mjs
 *
 * PR #35 Offline Behavioral Regression Suite for `scripts/instabox/*`:
 * 1. P2-07: Digest-pinned `postgres:16-alpine@sha256:...` in `scripts/instabox/boot-sync.sh`
 *    (zero floating tags, LF-only, valid bash syntax) and fail-closed `npm ci` in
 *    `scripts/instabox/deploy-preflight.mjs` (zero `npm install` fallback).
 * 2. P3-10: Zero hardcoded production machine ID (`m_agq2t32m5xv5joj67rqoze5h4u`) in
 *    `scripts/instabox/*`; fail-closed `requireInstaboxMachineId` across all helpers,
 *    lifecycle/lease/deploy/verify routines, and all 6 CLI subcommands (plus real subprocess),
 *    while preserving explicit `--machine-id` / `INSTABOX_MACHINE_ID` and 24/7 VPS no-key skip.
 * 3. P3-05: Self-contained `redactCapsuleSecrets` expansion (PEM keys, `enc:v1:*`, GitHub/Bearer/
 *    Basic/InstaBox tokens, cookies, URL creds, KV/JSON/env secrets, linear adversarial timing)
 *    and redacted `formatFatalCliError` / `runInstaboxCli` error sinks with intact capsule closure.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { isBuiltin } from 'node:module';

import {
  INSTABOX_DEFAULTS,
  requireInstaboxMachineId,
  buildCiWakeIdempotencyKey,
  parseCliArgs,
  redactCapsuleSecrets
} from '../scripts/instabox/http-client.mjs';
import { buildRemoteDeployScript } from '../scripts/instabox/deploy-preflight.mjs';
import { deployToInstaBox, verifyInstaBoxLiveReadOnly } from '../scripts/instabox/deploy-and-verify.mjs';
import { ensureInstaBoxMachineReady } from '../scripts/instabox/lifecycle.mjs';
import {
  probeInstaBoxPostgresReady,
  touchFreePlanRuntimeIfDue
} from '../scripts/instabox/lifecycle-probes.mjs';
import {
  acquireLeaseBestEffort,
  releaseActivityLease,
  wakeAndLease,
  recoverMachine
} from '../scripts/instabox/lease.mjs';
import {
  VALID_SUBCOMMANDS,
  formatFatalCliError,
  runInstaboxCli
} from '../scripts/instabox/cli.mjs';
import { inspectStaticImportClosure } from '../scripts/lib/dag-file-hygiene.mjs';

const PINNED_PG16_IMAGE = 'postgres:16-alpine@sha256:e7642ac3e515e24afb33f63eb6a21f3326e4c0ae6110129f5ef206ee48502c93';
const FORBIDDEN_LEGACY_MACHINE_ID = 'm_agq2t32m5xv5joj67rqoze5h4u';

const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' }
});

function resolveBashBin() {
  const bins = process.platform === 'win32'
    ? ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe', 'bash']
    : ['bash', '/bin/bash'];
  for (const bin of bins) {
    if (spawnSync(bin, ['--version'], { encoding: 'utf8' }).status === 0) return bin;
  }
  return null;
}

describe('164. PR #35 — InstaBox Supply-Chain Pinning, Fail-Closed Machine ID & CLI Redaction', () => {
  it('1. P2-07: pins postgres:16-alpine digest in boot-sync.sh (LF-only) and removes npm install fallback in deploy-preflight.mjs', () => {
    const bashBin = resolveBashBin();
    assert.ok(bashBin, 'Bash executable required for boot-sync.sh and deploy script verification');

    // (a) boot-sync.sh: valid syntax, LF-only, pinned PG16 digest, zero floating tags, zero npm install fallback
    const syntaxCheck = spawnSync(bashBin, ['-n', 'scripts/instabox/boot-sync.sh'], { encoding: 'utf8' });
    assert.equal(syntaxCheck.status, 0, syntaxCheck.stderr);

    const crCheck = spawnSync(bashBin, ['-c', 'LC_ALL=C grep -q $\'\\r\' scripts/instabox/boot-sync.sh'], { encoding: 'utf8' });
    assert.equal(crCheck.status, 1, 'scripts/instabox/boot-sync.sh must be strictly LF-only (0 CR bytes)');

    const pinnedHit = spawnSync(
      bashBin,
      ['-c', `grep -Fq "${PINNED_PG16_IMAGE}" scripts/instabox/boot-sync.sh`],
      { encoding: 'utf8' }
    );
    assert.equal(pinnedHit.status, 0, `boot-sync.sh must pin ${PINNED_PG16_IMAGE}`);

    const unpinnedHit = spawnSync(
      bashBin,
      ['-c', 'grep -nE "postgres:16-alpine([^@]|$)" scripts/instabox/boot-sync.sh'],
      { encoding: 'utf8' }
    );
    assert.equal(unpinnedHit.status, 1, `Found unpinned postgres:16-alpine tag in boot-sync.sh: ${unpinnedHit.stdout}`);

    const npmInstallInBoot = spawnSync(
      bashBin,
      ['-c', 'grep -nE "\\bnpm[[:space:]]+install\\b" scripts/instabox/boot-sync.sh'],
      { encoding: 'utf8' }
    );
    assert.equal(npmInstallInBoot.status, 1, `Found forbidden npm install in boot-sync.sh: ${npmInstallInBoot.stdout}`);

    // Extracted embedded root helper (`PGBOOT_EOF`) parses cleanly under bash -n and uses the pinned digest
    const extractedHelper = spawnSync(
      bashBin,
      ['-c', "awk '/<<.PGBOOT_EOF./{f=1;next} /^PGBOOT_EOF$/{f=0} f' scripts/instabox/boot-sync.sh"],
      { encoding: 'utf8' }
    );
    assert.equal(extractedHelper.status, 0, extractedHelper.stderr);
    assert.ok(extractedHelper.stdout.includes(PINNED_PG16_IMAGE), 'Embedded pae-boot-postgres.sh must pin PG16 digest');
    assert.equal(/postgres:16-alpine(?!@sha256:)/.test(extractedHelper.stdout), false);
    const helperSyntax = spawnSync(bashBin, ['-n'], { input: extractedHelper.stdout, encoding: 'utf8' });
    assert.equal(helperSyntax.status, 0, helperSyntax.stderr);

    // (b) deploy-preflight.mjs: fail-closed `npm ci` with ZERO `npm install` fallback
    const deployScript = buildRemoteDeployScript({ appDir: '/data/app' });
    const deployLines = deployScript.split('\n');
    assert.ok(deployLines.includes('set -euo pipefail'));
    assert.ok(deployLines.includes('npm ci --omit=dev --no-audit --no-fund'), 'Deploy script must run standalone fail-closed npm ci');
    assert.equal(/\bnpm\s+install\b/.test(deployScript), false, 'Deploy script must NOT contain npm install fallback');
    assert.equal(/\|\|\s*npm\b/.test(deployScript), false, 'Deploy script must NOT contain || npm fallback');

    // Behavioral bash proof: when `npm ci` fails under `set -euo pipefail`, execution aborts immediately without calling `npm install`
    const npmLine = deployLines.find((l) => l.includes('npm ci'));
    assert.ok(npmLine);
    const failProbe = spawnSync(
      bashBin,
      ['-c', `set -euo pipefail\nnpm() { echo "CALLED:$*"; return 1; }\n${npmLine}\necho "SHOULD_NOT_REACH"\n`],
      { encoding: 'utf8' }
    );
    assert.notEqual(failProbe.status, 0, 'Deploy npm ci failure must abort non-zero');
    assert.equal(failProbe.stdout.trim(), 'CALLED:ci --omit=dev --no-audit --no-fund');
    assert.equal(failProbe.stdout.includes('install'), false);
    assert.equal(failProbe.stdout.includes('SHOULD_NOT_REACH'), false);
  });

  it('2. P3-10: removes hardcoded production machine ID completely and fails closed whenever INSTABOX_MACHINE_ID is unset', async () => {
    // (a) No hardcoded machine ID in INSTABOX_DEFAULTS or parseCliArgs defaults
    assert.equal('defaultMachineId' in INSTABOX_DEFAULTS, false);
    assert.equal(JSON.stringify(INSTABOX_DEFAULTS).includes(FORBIDDEN_LEGACY_MACHINE_ID), false);
    assert.equal(parseCliArgs(['wake-and-lease'], {}).machineId, '');
    assert.equal(parseCliArgs(['deploy', '--machine-id=m_explicit'], {}).machineId, 'm_explicit');
    assert.equal(parseCliArgs(['deploy'], { INSTABOX_MACHINE_ID: 'm_env_primary', IB_MACHINE_ID: 'm_env_legacy' }).machineId, 'm_env_primary');
    assert.equal(parseCliArgs(['deploy'], { INSTABOX_MACHINE_ID: '   ', IB_MACHINE_ID: 'm_env_legacy' }).machineId, 'm_env_legacy');

    // (b) Direct helper fail-closed validation (`requireInstaboxMachineId` & `buildCiWakeIdempotencyKey`)
    for (const [raw, env] of [
      [undefined, null],
      [null, {}],
      ['', {}],
      ['   \t ', {}],
      ['', { INSTABOX_MACHINE_ID: 'm_should_not_override_explicit_empty' }],
      [undefined, { INSTABOX_MACHINE_ID: '  ', IB_MACHINE_ID: '' }]
    ]) {
      assert.throws(() => requireInstaboxMachineId(raw, env), /INSTABOX_MACHINE_ID is required/i);
    }
    assert.equal(requireInstaboxMachineId('  m_ok_1  '), 'm_ok_1');
    assert.equal(requireInstaboxMachineId(undefined, { INSTABOX_MACHINE_ID: 'm_ok_env' }), 'm_ok_env');
    assert.equal(requireInstaboxMachineId(null, { IB_MACHINE_ID: 'm_ok_ib' }), 'm_ok_ib');

    for (const badId of [undefined, null, '', '   ']) {
      assert.throws(() => buildCiWakeIdempotencyKey(badId, 1_760_000_040_000), /INSTABOX_MACHINE_ID is required/i);
    }
    assert.equal(buildCiWakeIdempotencyKey('m_ok_1', 1_760_000_060_000), `ci-wake-m_ok_1-${Math.floor(1_760_000_060_000 / 60_000)}`);

    // (c) All runtime operations fail closed with ZERO HTTP calls when apiKey is set and machineId is missing
    let fetchCalls = 0;
    const forbiddenFetch = async () => {
      fetchCalls += 1;
      return jsonRes({ state: 'running' });
    };
    const silentLogger = { log() {}, warn() {} };
    const missingIdCases = [
      ['ensureInstaBoxMachineReady', () => ensureInstaBoxMachineReady({ apiKey: 'ibk_test', env: {}, fetchImpl: forbiddenFetch, logger: silentLogger })],
      ['wakeAndLease', () => wakeAndLease({ apiKey: 'ibk_test', env: {}, fetchImpl: forbiddenFetch, logger: silentLogger })],
      ['acquireLeaseBestEffort', () => acquireLeaseBestEffort({ apiKey: 'ibk_test', env: {}, fetchImpl: forbiddenFetch, logger: silentLogger })],
      ['releaseActivityLease(with leaseId)', () => releaseActivityLease({ apiKey: 'ibk_test', leaseId: 'lease-1', env: {}, fetchImpl: forbiddenFetch })],
      ['releaseActivityLease(no leaseId)', () => releaseActivityLease({ apiKey: 'ibk_test', env: {}, fetchImpl: forbiddenFetch })],
      ['recoverMachine', () => recoverMachine({ apiKey: 'ibk_test', env: {}, fetchImpl: forbiddenFetch, logger: silentLogger })],
      ['deployToInstaBox', () => deployToInstaBox({ apiKey: 'ibk_test', noHealthPulse: true, env: {}, fetchImpl: forbiddenFetch, logger: silentLogger })],
      ['verifyInstaBoxLiveReadOnly', () => verifyInstaBoxLiveReadOnly({ apiKey: 'ibk_test', env: {}, fetchImpl: forbiddenFetch })],
      ['probeInstaBoxPostgresReady', () => probeInstaBoxPostgresReady({ apiKey: 'ibk_test', env: {}, fetchImpl: forbiddenFetch })],
      ['touchFreePlanRuntimeIfDue(due)', () => touchFreePlanRuntimeIfDue({
        apiKey: 'ibk_test',
        env: {},
        free: true,
        state: 'running',
        maxRunMinutes: 120,
        runStartedAt: '2026-12-21T01:45:00.000Z',
        nowMs: Date.parse('2026-12-21T03:35:00.000Z'),
        fetchImpl: forbiddenFetch,
        logger: silentLogger
      })]
    ];
    for (const [label, fn] of missingIdCases) {
      await assert.rejects(fn, /INSTABOX_MACHINE_ID is required/i, `${label} must fail closed when machineId is unset`);
    }
    assert.equal(fetchCalls, 0, 'Fail-closed missing machineId must issue strictly 0 HTTP requests');

    // (d) All 6 CLI subcommands fail closed via runInstaboxCli when apiKey is set & machineId is missing
    for (const sub of VALID_SUBCOMMANDS) {
      let stdout = '';
      let stderr = '';
      const res = await runInstaboxCli(
        [sub, '--json'],
        { INSTABOX_API_KEY: 'ibk_cli_no_machine' },
        { writeOut: (s) => { stdout += s; }, writeErr: (s) => { stderr += s; }, fetchImpl: forbiddenFetch }
      );
      const parsed = JSON.parse(stdout);
      assert.deepEqual([res.exitCode, parsed.ok, parsed.subcommand, parsed.machineId], [1, false, sub, null], `CLI ${sub} must fail closed`);
      assert.match(parsed.error, /INSTABOX_MACHINE_ID is required/i);
      assert.equal(parsed.error.includes('ibk_cli_no_machine'), false);
      assert.equal(stderr.includes('ibk_cli_no_machine'), false);
    }
    assert.equal(fetchCalls, 0);

    // (e) Real subprocess `node scripts/instabox/cli.mjs` fails closed without machine ID, succeeds with explicit machine ID, and skips cleanly without apiKey
    const cleanEnv = { ...process.env };
    delete cleanEnv.INSTABOX_MACHINE_ID;
    delete cleanEnv.IB_MACHINE_ID;
    delete cleanEnv.INSTABOX_API_KEY;
    delete cleanEnv.IB_API_KEY;

    const failSubproc = spawnSync(process.execPath, ['scripts/instabox/cli.mjs', 'acquire-lease', '--json'], {
      encoding: 'utf8',
      cwd: process.cwd(),
      env: { ...cleanEnv, INSTABOX_API_KEY: 'ibk_subproc_secret_99' }
    });
    assert.equal(failSubproc.status, 1);
    const failJson = JSON.parse(failSubproc.stdout.trim());
    assert.deepEqual([failJson.ok, failJson.machineId], [false, null]);
    assert.match(failJson.error, /INSTABOX_MACHINE_ID is required/i);
    assert.equal((failSubproc.stdout + failSubproc.stderr).includes('ibk_subproc_secret_99'), false);

    const skipSubproc = spawnSync(process.execPath, ['scripts/instabox/cli.mjs', 'wake-and-lease', '--json'], {
      encoding: 'utf8',
      cwd: process.cwd(),
      env: cleanEnv
    });
    assert.equal(skipSubproc.status, 0, skipSubproc.stderr);
    const skipJson = JSON.parse(skipSubproc.stdout.trim());
    assert.deepEqual([skipJson.ok, skipJson.skipped, skipJson.reason, skipJson.machineId], [true, true, 'no_api_key', null]);

    // Seamless operation when explicit machineId IS supplied via --machine-id or INSTABOX_MACHINE_ID
    const okUrls = [];
    let okOut = '';
    const okCli = await runInstaboxCli(
      ['acquire-lease', '--machine-id=m_explicit_ok', '--lease-id=lease-explicit-1', '--json'],
      { INSTABOX_API_KEY: 'ibk_explicit_ok' },
      {
        writeOut: (s) => { okOut += s; },
        writeErr: () => {},
        fetchImpl: async (url) => { okUrls.push(String(url)); return jsonRes({ ok: true }, 200); }
      }
    );
    assert.equal(okCli.exitCode, 0);
    assert.deepEqual([JSON.parse(okOut).ok, JSON.parse(okOut).machineId, JSON.parse(okOut).active], [true, 'm_explicit_ok', true]);
    assert.equal(okUrls.length, 1);
    assert.ok(okUrls[0].includes('/machines/m_explicit_ok/activity-leases/lease-explicit-1'));

    // Verify ZERO occurrences of legacy hardcoded machine ID anywhere under scripts/instabox/*
    const bashBin = resolveBashBin();
    assert.ok(bashBin);
    const hardcodedScan = spawnSync(
      bashBin,
      ['-c', `grep -rnF "${FORBIDDEN_LEGACY_MACHINE_ID}" scripts/instabox/`],
      { encoding: 'utf8' }
    );
    assert.equal(hardcodedScan.status, 1, `Hardcoded machine ID still present under scripts/instabox/: ${hardcodedScan.stdout}`);
  });

  it('3. P3-05: scrubs all credential/PEM/enc:v1/token classes linearly across redactCapsuleSecrets & cli.mjs error sinks while keeping capsule closure self-contained', async () => {
    const rawPem = [
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMw==',
      '-----END OPENSSH PRIVATE KEY-----'
    ].join('\n');
    const rawTruncPem = '-----BEGIN RSA PRIVATE KEY-----';
    const rawCert = '-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEF\n-----END CERTIFICATE-----';
    const rawEncV1 = 'enc:v1:a1b2c3d4_iv:e5f6g7h8-tag:i9j0k1l2_ciphertext';
    const rawCookieKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const rawSecrets = [
      'ibk_short4',
      'ibk_live_secret_token_98765',
      'ghp_0123456789abcdefABCDEF',
      'github_pat_11AAABBBCCC0123456789',
      'SuperBearerJwt123',
      'dXNlcjpwYXNzMTIz',
      'PgTopSecret99',
      'HttpsBasicPw88',
      'pintSessValueXYZ',
      'my_raw_cookie_enc_val',
      'https://hooks.example.test/deploy/secretHook99',
      'jsonSecretValue77',
      rawCookieKey,
      'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMw=='
    ];

    const dirtyMsg = [
      `ib=ibk_short4 full=ibk_live_secret_token_98765`,
      `gh=ghp_0123456789abcdefABCDEF pat=github_pat_11AAABBBCCC0123456789`,
      `Authorization: Bearer SuperBearerJwt123 Proxy-Authorization: Basic dXNlcjpwYXNzMTIz`,
      `dsn=postgres://pg:PgTopSecret99@127.0.0.1:5432/pin_arbitrage https://svc:HttpsBasicPw88@api.example.test/x`,
      `Cookie: _pinterest_sess=pintSessValueXYZ; _auth=1`,
      `vault=${rawEncV1}`,
      `pem=${rawPem} trunc=${rawTruncPem} cert=${rawCert}`,
      `cookie_enc=my_raw_cookie_enc_val vps_deploy_hook_url=https://hooks.example.test/deploy/secretHook99`,
      `{"api_secret_key":"jsonSecretValue77"} raw=${rawCookieKey}`
    ].join(' ');

    const scrubbed = redactCapsuleSecrets(dirtyMsg, [rawCookieKey]);
    for (const leaked of rawSecrets) {
      assert.equal(scrubbed.includes(leaked), false, `redactCapsuleSecrets leaked secret: ${leaked}`);
    }
    assert.ok(scrubbed.includes('[REDACTED_PRIVATE_KEY]'));
    assert.ok(scrubbed.includes('[REDACTED_ENC_V1]'));
    assert.ok(scrubbed.includes('[REDACTED_INSTABOX_KEY]'));
    assert.ok(scrubbed.includes('[REDACTED_GH_TOKEN]'));
    assert.ok(scrubbed.includes('[REDACTED_GH_PAT]'));
    assert.ok(scrubbed.includes('[REDACTED_COOKIE]'));
    assert.ok(scrubbed.includes(rawCert), 'Non-private-key PEM certificates must remain readable');
    assert.equal(scrubbed.includes(rawTruncPem), false, 'Truncated single-line PEM private key header must be scrubbed');

    // Linear O(N) performance lock on adversarial repeated PEM headers with zero END markers
    const adversarial = '-----BEGIN PRIVATE KEY-----'.repeat(2000);
    const t0 = performance.now();
    const advOut = redactCapsuleSecrets(adversarial);
    const elapsedMs = performance.now() - t0;
    assert.equal(advOut.includes('BEGIN PRIVATE KEY'), false);
    assert.ok(elapsedMs < 250, `Expected linear PEM scrub (<250ms), took ${elapsedMs.toFixed(1)}ms`);

    // formatFatalCliError (cli.mjs:145 top-level catch sink) redacts both pattern secrets and env-derived raw secrets
    const fatalLine = formatFatalCliError(
      new Error(`crash Bearer SuperBearerJwt123 ${rawEncV1} ${rawPem} naked=${rawCookieKey} dsn=postgresql://u:PgTopSecret99@127.0.0.1:5432/db`),
      { COOKIE_ENCRYPTION_KEY: rawCookieKey, INSTABOX_API_KEY: 'ibk_fatal_env_key_123' }
    );
    assert.ok(fatalLine.startsWith('[instabox] Fatal CLI error: ') && fatalLine.endsWith('\n'));
    for (const s of ['SuperBearerJwt123', rawEncV1, 'b3BlbnNzaC1rZXktdjE', rawCookieKey, 'PgTopSecret99']) {
      assert.equal(fatalLine.includes(s), false, `formatFatalCliError leaked: ${s}`);
    }

    // runInstaboxCli human & --json catch blocks + invalid subcommand sink redact secrets completely
    let catchErrOut = '';
    const catchRes = await runInstaboxCli(
      ['acquire-lease', '--machine-id=m_red'],
      { INSTABOX_API_KEY: 'ibk_catch_secret_99', API_SECRET_KEY: 'raw_api_secret_xyz99' },
      {
        writeOut: () => {},
        writeErr: (s) => { catchErrOut += s; },
        fetchImpl: async () => {
          throw new Error(`boom ibk_catch_secret_99 raw_api_secret_xyz99 ${rawEncV1} ${rawPem}`);
        }
      }
    );
    assert.equal(catchRes.exitCode, 0); // acquire-lease fails open on fetch error, redacting leaseError
    let deployErrOut = '';
    const deployCatch = await runInstaboxCli(
      ['deploy', '--machine-id=m_red', '--no-health-pulse'],
      { INSTABOX_API_KEY: 'ibk_catch_secret_99', API_SECRET_KEY: 'raw_api_secret_xyz99' },
      {
        writeOut: () => {},
        writeErr: (s) => { deployErrOut += s; },
        fetchImpl: async () => {
          throw new Error(`fatal ibk_catch_secret_99 raw_api_secret_xyz99 ${rawEncV1} ${rawPem}`);
        },
        extraOpts: { maxWakeAttempts: 1, execReadyMaxAttempts: 1, wakeRetryDelayMs: 0 }
      }
    );
    assert.equal(deployCatch.exitCode, 1);
    for (const leaked of ['ibk_catch_secret_99', 'raw_api_secret_xyz99', rawEncV1, 'b3BlbnNzaC1rZXktdjE']) {
      assert.equal(catchErrOut.includes(leaked), false, `acquire-lease stderr leaked: ${leaked}`);
      assert.equal(deployErrOut.includes(leaked), false, `deploy catch stderr leaked: ${leaked}`);
    }

    let badSubErr = '';
    const badSubRes = await runInstaboxCli(
      ['bad_ibk_subcmd_secret_99'],
      { INSTABOX_API_KEY: 'ibk_subcmd_secret_99' },
      { writeOut: () => {}, writeErr: (s) => { badSubErr += s; } }
    );
    assert.equal(badSubRes.exitCode, 2);
    assert.equal(badSubErr.includes('ibk_subcmd_secret_99'), false);

    // Self-contained capsule closure lock remains 100% intact (zero external imports outside scripts/instabox/)
    const closure = inspectStaticImportClosure('scripts/instabox/cli.mjs', process.cwd());
    assert.equal(closure.ok, true, `Capsule closure failed: ${JSON.stringify(closure)}`);
    assert.deepEqual(closure.bareThirdPartySpecifiers, []);
    assert.deepEqual(closure.dynamicThirdPartySpecifiers, []);
    assert.deepEqual(closure.missingRelativeImports, []);
    assert.ok(closure.visitedFiles.every((f) => f.startsWith('scripts/instabox/')));
    assert.ok(closure.builtinSpecifiers.every((s) => s.startsWith('node:') && isBuiltin(s)));
  });
});

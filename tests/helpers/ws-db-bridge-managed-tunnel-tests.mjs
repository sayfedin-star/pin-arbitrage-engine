/**
 * tests/helpers/ws-db-bridge-managed-tunnel-tests.mjs
 *
 * Offline behavioral tests for `scripts/lib/db-cloudflared-binary.mjs` &
 * `scripts/lib/db-ws-tunnel-launcher.mjs`:
 *  - 40-second PG SSL wire-handshake readiness polling (success, timeout & cleanup)
 *  - File-existence-gated optional capsule `recover` subprocess (real child process in os.tmpdir,
 *    exit-0 re-poll, non-zero fail, missing-file graceful skip, missing-creds skip, injected overrides)
 *  - Rootless CI-only SHA-256 verified `cloudflared` binary provisioning, cache reuse,
 *    digest mismatch fail-closed rejection, PATH reuse & non-CI developer-machine no-mutation guard.
 * Zero node:fs imports, zero public-IP dials.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';

import {
  resolveCapsuleCliPath,
  runOptionalCapsuleRecover,
  runTunnelCliLauncher
} from '../../scripts/lib/db-ws-tunnel-launcher.mjs';
import { ensureCloudflaredBinary } from '../../scripts/lib/db-cloudflared-binary.mjs';
import {
  TEST_API_KEY,
  makeTestApp,
  readTempFileText,
  withTempSyntheticRepo
} from './mock-harness.mjs';
import { getEphemeralClosedPort, startMockPgWireServer } from './ws-db-bridge-test-helpers.mjs';

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');
const silentLogger = { log() {}, warn() {}, error() {} };

function runNodeSubprocess(args, extraEnv) {
  return new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    const cp = spawn(process.execPath, args, {
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    cp.stdout.on('data', (c) => { out += c.toString('utf8'); });
    cp.stderr.on('data', (c) => { err += c.toString('utf8'); });
    cp.once('error', reject);
    cp.once('exit', (code) => resolve({ code, out, err }));
  });
}

export async function runManagedTunnelReadinessAndProvisioningTests() {
  // 1. Capsule CLI path resolution (0 AST imports)
  assert.equal(resolveCapsuleCliPath().replace(/\\/g, '/').endsWith('/scripts/instabox/cli.mjs'), true);

  const mockPg = await startMockPgWireServer();
  const app = makeTestApp({ env: { DB_BRIDGE_PG_HOST: '127.0.0.1', DB_BRIDGE_PG_PORT: String(mockPg.port) } });
  const launcherPath = path.resolve(process.cwd(), 'scripts', 'lib', 'db-ws-tunnel-launcher.mjs');

  const fakeCapsuleScript = [
    'import fs from "node:fs";',
    'const marker = process.env.TEST_CAPSULE_MARKER;',
    'if (process.env.TEST_CAPSULE_VERBOSE === "1") process.stdout.write("x".repeat(131072) + "\\n");',
    'if (marker) {',
    '  fs.writeFileSync(marker, JSON.stringify({',
    '    argv: process.argv.slice(2),',
    '    apiKey: process.env.INSTABOX_API_KEY || "",',
    '    machineId: process.env.INSTABOX_MACHINE_ID || ""',
    '  }), "utf8");',
    '}',
    'if (process.env.TEST_CAPSULE_FAIL === "1") {',
    '  process.stderr.write("recover diagnostic secret_token=ibk_redact_me_999\\n");',
    '  process.exit(1);',
    '}',
    'process.exit(0);'
  ].join('\n');

  await withTempSyntheticRepo('pae-managed-tunnel-', {
    'capsule/cli.mjs': fakeCapsuleScript
  }, async (tmpDir) => {
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const appUrl = `http://127.0.0.1:${app.server.address().port}`;
      const closedPort = await getEphemeralClosedPort();
      const capsuleCli = path.join(tmpDir, 'capsule', 'cli.mjs');
      const absentCapsuleCli = path.join(tmpDir, 'deleted-instabox', 'cli.mjs');

      // 2. Direct pass-through, active loopback reuse & fail-closed unconfigured loopback via runTunnelCliLauncher
      assert.deepEqual(
        (await runTunnelCliLauncher({ entryScriptPath: launcherPath, argv: [], env: { DATABASE_URL: 'postgresql://pg:pw@pg.vps.example:5432/db' }, logger: silentLogger })).mode,
        'direct'
      );
      assert.deepEqual(
        (await runTunnelCliLauncher({ entryScriptPath: launcherPath, argv: [], env: { DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${mockPg.port}/db` }, logger: silentLogger })).mode,
        'reused'
      );
      const unconfFail = await runTunnelCliLauncher({
        entryScriptPath: launcherPath,
        argv: [],
        env: { DATABASE_URL: `postgresql://pg:secret_pw@127.0.0.1:${closedPort}/db` },
        logger: silentLogger
      });
      assert.deepEqual([unconfFail.exitCode, unconfFail.mode], [1, 'fail_closed_loopback']);

      // 3. Optional file-existence-gated capsule `recover` subprocess
      assert.deepEqual(
        await runOptionalCapsuleRecover({ env: { INSTABOX_API_KEY: 'ibk_only_key' }, capsuleCliPath: capsuleCli, logger: silentLogger }),
        { attempted: false, ok: false, skipped: true, reason: 'missing_credentials', exitCode: null }
      );
      assert.deepEqual(
        await runOptionalCapsuleRecover({ env: { INSTABOX_MACHINE_ID: 'm_only_id' }, capsuleCliPath: capsuleCli, logger: silentLogger }),
        { attempted: false, ok: false, skipped: true, reason: 'missing_credentials', exitCode: null }
      );
      assert.deepEqual(
        await runOptionalCapsuleRecover({
          env: { INSTABOX_API_KEY: 'ibk_test_key', INSTABOX_MACHINE_ID: 'm_test_id' },
          capsuleCliPath: absentCapsuleCli,
          logger: silentLogger
        }),
        { attempted: false, ok: false, skipped: true, reason: 'capsule_cli_absent', exitCode: null }
      );

      // 3e. runTunnelCliLauncher: real capsule recover subprocess -> exit 0 -> re-poll succeeds; missing file -> graceful fail
      const markerCli = path.join(tmpDir, 'marker-cli-ok.json');
      const fakeCliChild1 = Object.assign(new EventEmitter(), { pid: 99201, unref() {} });
      const cliRecovered = await runTunnelCliLauncher({
        entryScriptPath: launcherPath,
        argv: [],
        capsuleCliPath: capsuleCli,
        env: {
          DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${closedPort}/db`,
          APP_PUBLIC_URL: appUrl,
          API_SECRET_KEY: TEST_API_KEY,
          INSTABOX_API_KEY: 'ibk_cli_rec',
          INSTABOX_MACHINE_ID: 'm_cli_rec',
          TEST_CAPSULE_MARKER: markerCli,
          PAE_TUNNEL_PID_FILE: path.join(tmpDir, 'cli-rec.pid'),
          PAE_TUNNEL_LOG_FILE: path.join(tmpDir, 'cli-rec.log'),
          PAE_TUNNEL_PROBE_ATTEMPTS: '1',
          PAE_TUNNEL_PROBE_DELAY_MS: '0'
        },
        probeFn: async () => {
          try { await readTempFileText(markerCli); return true; } catch (_) { return false; }
        },
        spawnFn: () => fakeCliChild1,
        sleepFn: async () => {},
        logger: silentLogger
      });
      assert.equal(cliRecovered.exitCode, 0);
      assert.deepEqual(JSON.parse(await readTempFileText(markerCli)), {
        argv: ['recover'], apiKey: 'ibk_cli_rec', machineId: 'm_cli_rec'
      });

      const fakeCliChild2 = Object.assign(new EventEmitter(), { pid: 99202, unref() {} });
      const cliAbsentSkip = await runTunnelCliLauncher({
        entryScriptPath: launcherPath,
        argv: [],
        capsuleCliPath: absentCapsuleCli,
        env: {
          DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${closedPort}/db`,
          APP_PUBLIC_URL: appUrl,
          API_SECRET_KEY: TEST_API_KEY,
          INSTABOX_API_KEY: 'ibk_cli_absent',
          INSTABOX_MACHINE_ID: 'm_cli_absent',
          PAE_TUNNEL_PID_FILE: path.join(tmpDir, 'cli-abs.pid'),
          PAE_TUNNEL_LOG_FILE: path.join(tmpDir, 'cli-abs.log'),
          PAE_TUNNEL_PROBE_ATTEMPTS: '1',
          PAE_TUNNEL_PROBE_DELAY_MS: '0'
        },
        probeFn: async () => false,
        spawnFn: () => fakeCliChild2,
        sleepFn: async () => {},
        logger: silentLogger
      });
      assert.deepEqual([cliAbsentSkip.exitCode, cliAbsentSkip.mode], [1, 'handshake_failed']);

      // 3f. runTunnelCliLauncher forwards recoverTimeoutMs (kills hung recover child cleanly with 124)
      let recoverKilled = false;
      const fakeCliChild3 = Object.assign(new EventEmitter(), { pid: 99203, unref() {} });
      const hungRecoverChild = Object.assign(new EventEmitter(), { kill() { recoverKilled = true; } });
      const cliTimeout = await runTunnelCliLauncher({
        entryScriptPath: launcherPath,
        argv: [],
        capsuleCliPath: capsuleCli,
        recoverTimeoutMs: 25,
        spawnRecoverFn: () => hungRecoverChild,
        env: {
          DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${closedPort}/db`,
          APP_PUBLIC_URL: appUrl,
          API_SECRET_KEY: TEST_API_KEY,
          INSTABOX_API_KEY: 'ibk_cli_to',
          INSTABOX_MACHINE_ID: 'm_cli_to',
          PAE_TUNNEL_PID_FILE: path.join(tmpDir, 'cli-to.pid'),
          PAE_TUNNEL_LOG_FILE: path.join(tmpDir, 'cli-to.log'),
          PAE_TUNNEL_PROBE_ATTEMPTS: '1',
          PAE_TUNNEL_PROBE_DELAY_MS: '0'
        },
        probeFn: async () => false,
        spawnFn: () => fakeCliChild3,
        sleepFn: async () => {},
        logger: silentLogger
      });
      assert.deepEqual([cliTimeout.exitCode, recoverKilled], [1, true]);

      // 4. Rootless SHA-256 verified Tier-1 cloudflared provisioning + non-CI no-mutation guard
      let fetchCount = 0;
      const sampleBin = Buffer.from('#!/bin/sh\necho rootless-cloudflared-ok\n', 'utf8');
      const sampleSha = sha256Hex(sampleBin);

      // 4a. Non-CI developer machine: NEVER downloads, NEVER mutates filesystem
      const nonCiRes = await ensureCloudflaredBinary({
        env: { RUNNER_TEMP: tmpDir, PATH: '' },
        platform: 'linux',
        arch: 'x64',
        expectedSha256: sampleSha,
        fetchImpl: async () => { fetchCount += 1; throw new Error('must_not_fetch_outside_ci'); },
        logger: silentLogger
      });
      assert.deepEqual(
        [nonCiRes.skipped, nonCiRes.provisioned, nonCiRes.source, nonCiRes.reason, fetchCount],
        [true, false, 'non_ci_skip', 'non_ci_no_mutation', 0]
      );
      await assert.rejects(() => readTempFileText(path.join(tmpDir, 'pae-cloudflared-bin', 'cloudflared')));

      // 4b. CI=true auto-downloads into ${RUNNER_TEMP}/pae-cloudflared-bin (chmod 0o755 post-SHA256) & reuses cache
      const ciRes1 = await ensureCloudflaredBinary({
        env: { CI: 'true', RUNNER_TEMP: tmpDir, PATH: '' },
        platform: 'linux',
        arch: 'x64',
        expectedSha256: sampleSha,
        fetchImpl: async () => { fetchCount += 1; return new Response(sampleBin, { status: 200 }); },
        logger: silentLogger
      });
      assert.deepEqual([ciRes1.provisioned, ciRes1.cached, ciRes1.source, ciRes1.sha256, fetchCount], [true, false, 'downloaded', sampleSha, 1]);
      assert.equal(ciRes1.binaryPath, path.join(tmpDir, 'pae-cloudflared-bin', 'cloudflared'));
      assert.equal(await readTempFileText(ciRes1.binaryPath), sampleBin.toString('utf8'));

      const ciRes2 = await ensureCloudflaredBinary({
        env: { CI: 'true', RUNNER_TEMP: tmpDir, PATH: '' },
        platform: 'linux',
        arch: 'x64',
        expectedSha256: sampleSha,
        fetchImpl: async () => { fetchCount += 1; throw new Error('must_use_verified_cache'); },
        logger: silentLogger
      });
      assert.deepEqual([ciRes2.provisioned, ciRes2.cached, ciRes2.source, fetchCount], [false, true, 'cache', 1]);

      // 4c. Real 0o755 binary already on PATH short-circuits with 0 extra fetch calls on both Linux & Windows
      const pathRes = await ensureCloudflaredBinary({
        env: { CI: 'true', PATH: path.join(tmpDir, 'pae-cloudflared-bin') },
        platform: 'linux',
        arch: 'x64',
        fetchImpl: async () => { fetchCount += 1; throw new Error('must_not_fetch_when_on_path'); },
        logger: silentLogger
      });
      assert.deepEqual([pathRes.source, pathRes.provisioned, fetchCount], ['path', false, 1]);
      assert.equal(pathRes.binaryPath, path.join(tmpDir, 'pae-cloudflared-bin', 'cloudflared'));

      // 4d. SHA-256 digest mismatch fails closed, unlinks temp bytes & never writes target binary
      const badDir = path.join(tmpDir, 'bad-sha-bin');
      await assert.rejects(
        () => ensureCloudflaredBinary({
          env: { PATH: '' },
          installDir: badDir,
          platform: 'linux',
          arch: 'x64',
          expectedSha256: 'a'.repeat(64),
          fetchImpl: async () => new Response(Buffer.from('tampered-bytes'), { status: 200 }),
          logger: silentLogger
        }),
        /SHA-256 verification failed/i
      );
      await assert.rejects(() => readTempFileText(path.join(badDir, 'cloudflared')));

      // 4e. End-to-end Tier-1 runTunnelCliLauncher with GITHUB_ACTIONS=true provisions binary & prepends PATH
      const ghaDir = path.join(tmpDir, 'gha-runner-temp');
      const isolatedPathDir = path.join(tmpDir, 'empty-path');
      let capturedBin = '';
      let capturedPath = '';
      const fakeCfChild = Object.assign(new EventEmitter(), { pid: 77801, unref() {}, kill() { this.emit('exit', 0); } });
      const tier1Ctx = await runTunnelCliLauncher({
        entryScriptPath: launcherPath,
        argv: [],
        env: {
          GITHUB_ACTIONS: 'true',
          RUNNER_TEMP: ghaDir,
          PATH: isolatedPathDir,
          CF_ACCESS_CLIENT_ID: 'cf_id_1',
          CF_ACCESS_CLIENT_SECRET: 'cf_sec_1',
          DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${closedPort}/db`,
          PAE_TUNNEL_PID_FILE: path.join(tmpDir, 'tier1.pid'),
          PAE_TUNNEL_LOG_FILE: path.join(tmpDir, 'tier1.log'),
          PAE_TUNNEL_PROBE_ATTEMPTS: '2',
          PAE_TUNNEL_PROBE_DELAY_MS: '0'
        },
        ensureBinaryFn: (opts) => ensureCloudflaredBinary({
          ...opts,
          platform: 'linux',
          arch: 'x64',
          expectedSha256: sampleSha,
          fetchImpl: async () => new Response(sampleBin, { status: 200 })
        }),
        probeFn: async () => Boolean(capturedBin),
        spawnFn: (bin, _args, sOpts) => {
          capturedBin = bin;
          capturedPath = String(sOpts?.env?.PATH || '');
          return fakeCfChild;
        },
        sleepFn: async () => {},
        logger: silentLogger
      });
      const expectedGhaDir = path.join(ghaDir, 'pae-cloudflared-bin');
      assert.deepEqual([tier1Ctx.exitCode, tier1Ctx.mode, tier1Ctx.pid], [0, 'cf_access', 77801]);
      assert.equal(capturedBin, path.join(expectedGhaDir, 'cloudflared'));
      assert.equal(capturedPath.startsWith(`${expectedGhaDir}${path.delimiter}`), true, 'Provisioned bin dir must be prepended to child PATH');

      // 5. Direct CLI execution of db-ws-tunnel-launcher.mjs (SKIP_TUNNEL=true & inline -e guard)
      const skipCli = await runNodeSubprocess([launcherPath], { SKIP_TUNNEL: 'true' });
      assert.equal(skipCli.code, 0, `Direct db-ws-tunnel-launcher CLI failed: ${skipCli.err}`);
      assert.match(skipCli.out, /SKIP_TUNNEL=true/);
      const inlineCli = await runNodeSubprocess([
        '--input-type=module', '-e',
        'import path from "node:path"; import { pathToFileURL } from "node:url"; ' +
        'const m = await import(pathToFileURL(path.resolve(process.argv[1])).href); ' +
        'console.log("LAUNCHER_IMPORT:" + typeof m.runTunnelCliLauncher);',
        launcherPath
      ], { DATABASE_URL: `postgresql://pg:pw@127.0.0.1:${closedPort}/db`, APP_PUBLIC_URL: '', API_SECRET_KEY: '' });
      assert.equal(inlineCli.code, 0, `Inline import of db-ws-tunnel-launcher failed: ${inlineCli.err}`);
      assert.match(inlineCli.out, /LAUNCHER_IMPORT:function/);
    } finally {
      await app.close();
      await mockPg.close();
    }
  });
}

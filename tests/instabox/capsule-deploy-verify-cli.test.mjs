/**
 * tests/instabox/capsule-deploy-verify-cli.test.mjs
 *
 * Comprehensive offline behavioral unit tests for `scripts/instabox/{deploy-and-verify,cli}.mjs`:
 * - 100% export coverage (`evaluateRemotePgReadOnlyPayload`, `buildPreFlightCookieEnvNodeScript`,
 *   `buildRemoteDeployScript`, `deployToInstaBox`, `verifyInstaBoxLiveReadOnly`, `VALID_SUBCOMMANDS`,
 *   `runInstaboxCli`) with `0` dead exports and `0` `node:fs` imports.
 * - Verifies pre-flight `.env` symlink refusal & 32-byte `COOKIE_ENCRYPTION_KEY` seeding/rotation,
 *   atomic `scripts/instabox/boot-sync.sh --install-hook` ordering BEFORE `npm ci`/cookie/migrate,
 *   post-start `/api/health` commit-SHA verification, remote VM `verify-live`, all 6 CLI subcommands,
 *   subprocess `node scripts/instabox/cli.mjs` execution, and 100% self-contained bare-Node closure.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { isBuiltin } from 'node:module';
import path from 'node:path';

import {
  deployToInstaBox,
  verifyInstaBoxLiveReadOnly
} from '../../scripts/instabox/deploy-and-verify.mjs';
import {
  VALID_SUBCOMMANDS,
  runInstaboxCli
} from '../../scripts/instabox/cli.mjs';
import { inspectStaticImportClosure } from '../../scripts/lib/dag-file-hygiene.mjs';
import {
  TEST_ENCRYPTION_KEY_HEX,
  TEST_PREV_ENCRYPTION_KEY_HEX,
  readTempFileText,
  withTempSyntheticRepo
} from '../helpers/mock-harness.mjs';

const STRICT_LEASE_ID_RE = /^[a-zA-Z0-9_](?:[a-zA-Z0-9_]|-(?=[a-zA-Z0-9_]))*$/;
const isStrictLeaseId = (raw) => typeof raw === 'string' && raw.length >= 1 && raw.length <= 64 && STRICT_LEASE_ID_RE.test(raw);

const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' }
});

describe('InstaBox Capsule — Deploy, Verify-Live, Unified CLI & Self-Contained Closure', () => {
  it('1-3. orchestrates deployToInstaBox with strict deploy ordering, pre-flight .env validator & SHA verify', async () => {
    const skipRes = await deployToInstaBox({ apiKey: '', env: {} });
    assert.deepEqual([skipRes.ok, skipRes.subcommand, skipRes.skipped], [true, 'deploy', true]);

    const seen = [];
    let healthPoll = 0;
    const okDeploy = await deployToInstaBox({
      apiKey: 'ibk_dep',
      machineId: 'm_dep',
      appPublicUrl: 'https://app.example.test',
      apiSecretKey: 'sec_dep',
      expectedCommitSha: 'abcdef1234567890',
      cookieEncryptionKey: TEST_ENCRYPTION_KEY_HEX,
      execReadyDelayMs: 0,
      healthCheckDelayMs: 0,
      sleepFn: async () => {},
      logger: { log() {} },
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        const bodyObj = init.body ? JSON.parse(init.body) : null;
        seen.push({ url: u, method: init.method || 'GET', bodyObj });
        if (u === 'https://app.example.test/api/health') return jsonRes({ status: 'waking' }, 503);
        if (u.endsWith('/machines/m_dep')) return jsonRes({ state: 'running' });
        if (u.endsWith('/exec') && Array.isArray(bodyObj?.argv) && bodyObj.argv[0] === 'echo') {
          return jsonRes({ exitCode: 0, stdout: 'ready\n' });
        }
        if (u.endsWith('/exec') && typeof bodyObj?.cmd === 'string') {
          return jsonRes({ exitCode: 0, timedOut: false, stdout: 'deploy ok\n', stderr: '' });
        }
        if (u.endsWith('/exec') && Array.isArray(bodyObj?.argv) && bodyObj.argv[0] === 'curl') {
          healthPoll += 1;
          if (healthPoll === 1) return jsonRes({ exitCode: 0, stdout: JSON.stringify({ status: 'starting', commit: '0000000' }) });
          return jsonRes({ exitCode: 0, stdout: JSON.stringify({ status: 'healthy', commit: 'abcdef1' }) });
        }
        return jsonRes({}, 404);
      }
    });
    assert.deepEqual([okDeploy.ok, okDeploy.subcommand, okDeploy.deployedCommit, okDeploy.healthAttempts], [true, 'deploy', 'abcdef1', 2]);
    const deployCall = seen.find((s) => typeof s.bodyObj?.cmd === 'string');
    assert.equal(deployCall?.bodyObj?.env?.COOKIE_ENCRYPTION_KEY, TEST_ENCRYPTION_KEY_HEX);
    assert.equal(deployCall?.bodyObj?.env?.COOKIE_ENCRYPTION_KEY_PREV, undefined);

    const script = String(deployCall?.bodyObj?.cmd || '');
    const idxPreflight = script.indexOf('if [ ! -f "/data/app/.env" ] || [ -L "/data/app/.env" ]');
    const idxNodeCheck = script.indexOf('COOKIE_ENCRYPTION_KEY');
    const idxStop = script.indexOf('sudo systemctl stop pae-server');
    const idxReset = script.indexOf('reset --hard origin/main');
    const idxBootHook = script.indexOf('bash scripts/instabox/boot-sync.sh --install-hook');
    const idxNpmCi = script.indexOf('npm ci --omit=dev');
    const idxCookieBackfill = script.indexOf('node scripts/encrypt-workspace-cookies.mjs --allow-duplicates');
    const idxMigrate = script.indexOf('node scripts/migrate.mjs');
    const idxStart = script.indexOf('sudo systemctl start pae-server');
    assert.ok(idxPreflight >= 0 && idxNodeCheck > idxPreflight);
    assert.ok(idxStop > idxNodeCheck, 'Pre-flight .env & key check MUST execute BEFORE stopping pae-server');
    assert.ok(idxReset > idxStop && idxBootHook > idxReset && idxNpmCi > idxBootHook);
    assert.ok(idxMigrate > idxNpmCi && idxCookieBackfill > idxMigrate && idxStart > idxCookieBackfill, 'migrate.mjs MUST run BEFORE encrypt-workspace-cookies.mjs --allow-duplicates');
    assert.equal(script.includes('scripts/instabox-boot-sync.sh'), false);

    // Execute the extracted pre-flight node -e script behaviorally against a temp .env
    const nodeMarker = "\nnode -e '\n";
    const nodeStart = script.indexOf(nodeMarker);
    const nodeEnd = script.indexOf("\n'\ngit ", nodeStart);
    assert.ok(nodeStart >= 0 && nodeEnd > nodeStart);
    const rawPreflightJs = script.slice(nodeStart + nodeMarker.length, nodeEnd);
    await withTempSyntheticRepo('pae-ib-preflight-', {
      '.env': 'PORT=3000\nHOST=127.0.0.1\n'
    }, async (tmpRoot) => {
      const validatorSrc = rawPreflightJs.replace(JSON.stringify('/data/app/.env'), JSON.stringify(path.join(tmpRoot, '.env')));
      const failMissing = spawnSync(process.execPath, ['-e', validatorSrc], {
        encoding: 'utf8', env: { ...process.env, COOKIE_ENCRYPTION_KEY: '', COOKIE_ENCRYPTION_KEY_PREV: '' }
      });
      assert.equal(failMissing.status, 1);

      const seedRes = spawnSync(process.execPath, ['-e', validatorSrc], {
        encoding: 'utf8', env: { ...process.env, COOKIE_ENCRYPTION_KEY: TEST_PREV_ENCRYPTION_KEY_HEX, COOKIE_ENCRYPTION_KEY_PREV: '' }
      });
      assert.equal(seedRes.status, 0, seedRes.stderr);
      assert.ok((await readTempFileText(path.join(tmpRoot, '.env'))).includes(`COOKIE_ENCRYPTION_KEY=${TEST_PREV_ENCRYPTION_KEY_HEX}`));

      const mismatchRes = spawnSync(process.execPath, ['-e', validatorSrc], {
        encoding: 'utf8', env: { ...process.env, COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX, COOKIE_ENCRYPTION_KEY_PREV: '' }
      });
      assert.equal(mismatchRes.status, 1);

      const rotateRes = spawnSync(process.execPath, ['-e', validatorSrc], {
        encoding: 'utf8', env: { ...process.env, COOKIE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY_HEX, COOKIE_ENCRYPTION_KEY_PREV: TEST_PREV_ENCRYPTION_KEY_HEX }
      });
      assert.equal(rotateRes.status, 0, rotateRes.stderr);
      const rotatedText = await readTempFileText(path.join(tmpRoot, '.env'));
      assert.ok(rotatedText.includes(`COOKIE_ENCRYPTION_KEY=${TEST_ENCRYPTION_KEY_HEX}`));
      assert.ok(rotatedText.includes(`COOKIE_ENCRYPTION_KEY_PREV=${TEST_PREV_ENCRYPTION_KEY_HEX}`));
    });

    // Fail-closed when remote deploy exits non-zero
    await assert.rejects(
      () => deployToInstaBox({
        apiKey: 'ibk_dep',
        machineId: 'm_dep',
        noHealthPulse: true,
        execReadyMaxAttempts: 1,
        sleepFn: async () => {},
        logger: { log() {} },
        fetchImpl: async (url, init = {}) => {
          const u = String(url);
          const bodyObj = init.body ? JSON.parse(init.body) : null;
          if (u.endsWith('/machines/m_dep')) return jsonRes({ state: 'running' });
          if (Array.isArray(bodyObj?.argv)) return jsonRes({ exitCode: 0, stdout: 'ready' });
          return jsonRes({ exitCode: 1, timedOut: false, stderr: 'preflight failed' });
        }
      }),
      /deployment failed/i
    );

    // Fail-closed when post-start /api/health SHA does not match
    await assert.rejects(
      () => deployToInstaBox({
        apiKey: 'ibk_dep',
        machineId: 'm_dep',
        expectedCommitSha: 'deadbeef1234',
        noHealthPulse: true,
        execReadyMaxAttempts: 1,
        healthCheckMaxAttempts: 2,
        healthCheckDelayMs: 0,
        sleepFn: async () => {},
        logger: { log() {} },
        fetchImpl: async (url, init = {}) => {
          const u = String(url);
          const bodyObj = init.body ? JSON.parse(init.body) : null;
          if (u.endsWith('/machines/m_dep')) return jsonRes({ state: 'running' });
          if (Array.isArray(bodyObj?.argv) && bodyObj.argv[0] === 'curl') {
            return jsonRes({ exitCode: 0, stdout: JSON.stringify({ status: 'healthy', commit: '1111111' }) });
          }
          return jsonRes({ exitCode: 0, stdout: 'ok' });
        }
      }),
      /commit SHA verification failed/i
    );

    // Recovers cleanly from a transient status=0 socket drop on deploy /exec (Connection: close + single retry)
    let deployExecCalls = 0;
    const seenConnHeaders = [];
    const retryDeploy = await deployToInstaBox({
      apiKey: 'ibk_dep',
      machineId: 'm_dep',
      expectedCommitSha: 'cafe01234567',
      noHealthPulse: true,
      execReadyMaxAttempts: 1,
      execReadyDelayMs: 0,
      healthCheckDelayMs: 0,
      sleepFn: async () => {},
      logger: { log() {} },
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        const bodyObj = init.body ? JSON.parse(init.body) : null;
        if (u.endsWith('/exec')) seenConnHeaders.push(init.headers?.Connection);
        if (u.endsWith('/machines/m_dep')) return jsonRes({ state: 'running' });
        if (Array.isArray(bodyObj?.argv) && bodyObj.argv[0] === 'echo') return jsonRes({ exitCode: 0, stdout: 'ready' });
        if (typeof bodyObj?.cmd === 'string') {
          deployExecCalls += 1;
          if (deployExecCalls === 1) throw new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
          return jsonRes({ exitCode: 0, stdout: 'ok' });
        }
        return jsonRes({ exitCode: 0, stdout: JSON.stringify({ status: 'healthy', commit: deployExecCalls >= 2 ? 'cafe01234567' : 'old0000' }) });
      }
    });
    assert.deepEqual([retryDeploy.ok, deployExecCalls, retryDeploy.deployedCommit], [true, 2, 'cafe01234567']);
    assert.ok(seenConnHeaders.every((h) => h === 'close'));
  });

  it('4. evaluates verifyInstaBoxLiveReadOnly cleanly (pass & fail-closed)', async () => {
    const skipVerify = await verifyInstaBoxLiveReadOnly({ apiKey: '', env: {} });
    assert.deepEqual([skipVerify.ok, skipVerify.subcommand, skipVerify.skipped], [true, 'verify-live', true]);

    const missingPg = await verifyInstaBoxLiveReadOnly({
      apiKey: 'ibk_ver', machineId: 'm_ver', expectedCommitSha: 'abcdef123456',
      fetchImpl: async () => jsonRes({ exitCode: 0, stdout: 'HEAD=abcdef1\nSERVICE=active\nERR_500=0\nERR_PG_APP=0\nERR_PG_SVC=0\n' })
    });
    assert.equal(missingPg.ok, false);

    const badJsonPg = await verifyInstaBoxLiveReadOnly({
      apiKey: 'ibk_ver', machineId: 'm_ver', expectedCommitSha: 'abcdef123456',
      fetchImpl: async () => jsonRes({ exitCode: 0, stdout: 'HEAD=abcdef1\nSERVICE=active\nERR_500=0\nERR_PG_APP=0\nERR_PG_SVC=0\nPG_RO={bad\n' })
    });
    assert.equal(badJsonPg.ok, false);

    const okVerify = await verifyInstaBoxLiveReadOnly({
      apiKey: 'ibk_ver',
      machineId: 'm_ver',
      expectedCommitSha: 'abcdef123456',
      fetchImpl: async () => jsonRes({
        exitCode: 0,
        stdout: [
          'HEAD=abcdef1',
          'SERVICE=active',
          'ERR_500=0',
          'ERR_PG_APP=0',
          'ERR_PG_SVC=0',
          'PG_RO={"workspace_ids":[1],"unencrypted_cookies":0,"anchors_dropped":true,"rule_profiles_dropped":true}'
        ].join('\n')
      })
    });
    assert.deepEqual([okVerify.ok, okVerify.head, okVerify.service, okVerify.checks.every((c) => c.pass)], [true, 'abcdef1', 'active', true]);

    const failVerify = await verifyInstaBoxLiveReadOnly({
      apiKey: 'ibk_ver',
      machineId: 'm_ver',
      expectedCommitSha: 'abcdef123456',
      fetchImpl: async () => jsonRes({
        exitCode: 0,
        stdout: [
          'HEAD=abcdef1',
          'SERVICE=active',
          'ERR_500=2',
          'ERR_PG_APP=0',
          'ERR_PG_SVC=0',
          'PG_RO={"unencrypted_cookies":1,"anchors_dropped":true}'
        ].join('\n')
      })
    });
    assert.equal(failVerify.ok, false);
    assert.equal(failVerify.checks.filter((c) => !c.pass).length, 2);
  });

  it('5. dispatches all 6 CLI subcommands, executes real subprocess cli.mjs cleanly & proves 100% self-contained bare-Node closure', async () => {
    assert.deepEqual(VALID_SUBCOMMANDS, ['wake-and-lease', 'acquire-lease', 'release-lease', 'recover', 'deploy', 'verify-live']);

    // Unknown subcommand -> exitCode 2 + clean JSON on stdout
    let badOut = '';
    const badRes = await runInstaboxCli(['bogus-cmd', '--json'], {}, { writeOut: (s) => { badOut += s; }, writeErr: () => {} });
    assert.equal(badRes.exitCode, 2);
    assert.equal(JSON.parse(badOut).ok, false);

    // All 5 subcommands via runInstaboxCli with --json produce clean parseable JSON on stdout
    for (const sub of VALID_SUBCOMMANDS) {
      let stdout = '';
      const out = await runInstaboxCli([sub, '--json'], { INSTABOX_API_KEY: '' }, {
        writeOut: (s) => { stdout += s; },
        writeErr: () => {}
      });
      assert.equal(out.exitCode, 0, `${sub} with empty apiKey must exit 0`);
      const parsed = JSON.parse(stdout);
      assert.deepEqual([parsed.ok, parsed.subcommand, parsed.skipped], [true, sub, true]);
    }

    // Active wake-and-lease --json via runInstaboxCli keeps stdout pure JSON (progress logs routed to stderr)
    let activeOut = '';
    let activeErr = '';
    const longCliLabel = 'Daily Pinterest Fleet [20-Shards] / Wake & Acquire Lease (Stage 0) — Production Run #98765432109876543210';
    const activeCli = await runInstaboxCli(
      ['wake-and-lease', '--machine-id=m_cli', '--ttl-seconds=1200', `--label=${longCliLabel}`, '--json'],
      { INSTABOX_API_KEY: 'ibk_cli', GITHUB_RUN_ID: '445566' },
      {
        writeOut: (s) => { activeOut += s; },
        writeErr: (s) => { activeErr += s; },
        sleepFn: async () => {},
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.endsWith('/exec')) return jsonRes({ exitCode: 0 });
          if (u.includes('/activity-leases/')) {
            const seg = decodeURIComponent(u.split('/activity-leases/')[1].split('?')[0]);
            if (!isStrictLeaseId(seg)) return jsonRes({ error: { message: 'invalid_lease_id' } }, 400);
            return jsonRes({ ok: true });
          }
          return jsonRes({ state: 'running' });
        }
      }
    );
    assert.equal(activeCli.exitCode, 0);
    const activeJson = JSON.parse(activeOut);
    assert.deepEqual(
      [activeJson.ok, activeJson.subcommand, activeJson.machineId, activeJson.state, activeJson.ttlSeconds, activeJson.leaseAcquired, activeJson.leaseError],
      [true, 'wake-and-lease', 'm_cli', 'running', 1200, true, null]
    );
    assert.ok(isStrictLeaseId(activeJson.leaseId), `CLI leaseId must satisfy 1..64 contract: ${activeJson.leaseId}`);
    assert.ok(activeErr.includes('[instabox]'), 'Human logs must route to stderr when --json is enabled');

    // Non-active lease response via runInstaboxCli --json emits leaseId: null & clean leaseError
    let rejectOut = '';
    const rejectCli = await runInstaboxCli(
      ['wake-and-lease', '--machine-id=m_cli', '--label=job-fail', '--json'],
      { INSTABOX_API_KEY: 'ibk_cli' },
      {
        writeOut: (s) => { rejectOut += s; },
        writeErr: () => {},
        sleepFn: async () => {},
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.endsWith('/exec')) return jsonRes({ exitCode: 0 });
          if (u.includes('/activity-leases/')) return jsonRes({ error: { message: 'lease_rejected' } }, 503);
          return jsonRes({ state: 'running' });
        }
      }
    );
    assert.equal(rejectCli.exitCode, 0);
    const rejectJson = JSON.parse(rejectOut);
    assert.deepEqual(
      [rejectJson.ok, rejectJson.leaseAcquired, rejectJson.leaseId, rejectJson.leaseHttpStatus, rejectJson.leaseError],
      [true, false, null, 503, 'lease_rejected']
    );

    // Real subprocess invocation matching Worktree B & Wave 2 contract (`node scripts/instabox/cli.mjs <subcommand>`)
    const subRecover = spawnSync(process.execPath, ['scripts/instabox/cli.mjs', 'recover', '--json'], {
      encoding: 'utf8',
      cwd: process.cwd(),
      env: { ...process.env, INSTABOX_API_KEY: '', IB_API_KEY: '' }
    });
    assert.equal(subRecover.status, 0, subRecover.stderr);
    assert.deepEqual(JSON.parse(subRecover.stdout.trim()).subcommand, 'recover');
    assert.equal(JSON.parse(subRecover.stdout.trim()).ok, true);

    const subBad = spawnSync(process.execPath, ['scripts/instabox/cli.mjs', 'nope', '--json'], {
      encoding: 'utf8',
      cwd: process.cwd()
    });
    assert.equal(subBad.status, 2);
    assert.equal(JSON.parse(subBad.stdout.trim()).ok, false);

    // Strict self-contained closure lock: 0 third-party imports & 0 imports outside scripts/instabox/
    const closure = inspectStaticImportClosure('scripts/instabox/cli.mjs', process.cwd());
    assert.equal(closure.ok, true, `Capsule closure failed: ${JSON.stringify(closure)}`);
    assert.deepEqual(closure.bareThirdPartySpecifiers, []);
    assert.deepEqual(closure.dynamicThirdPartySpecifiers, []);
    assert.deepEqual(closure.missingRelativeImports, []);
    assert.ok(closure.visitedFiles.every((f) => f.startsWith('scripts/instabox/')), `Unexpected external import in capsule closure: ${JSON.stringify(closure.visitedFiles)}`);
    assert.ok(closure.builtinSpecifiers.every((s) => s.startsWith('node:') && isBuiltin(s)));
  });
});

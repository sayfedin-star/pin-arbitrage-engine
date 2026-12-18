/**
 * tests/instabox/capsule-lease-id-e2e.test.mjs
 *
 * Real Subprocess Round-Trip E2E Proof for the Deterministic `1..64` Character
 * Capsule Activity-Lease Identifier Contract (`0` `node:fs` imports, `0` public IP dials):
 * - Mock InstaBox HTTP server strictly enforces `1..64` ASCII `[a-zA-Z0-9_-]` (no leading/trailing
 *   `-`, no `--`) on BOTH `PUT` and `DELETE /v1/machines/{id}/activity-leases/{leaseId}` -> `HTTP 400`.
 * - Proves `100+` char workflow & job names with spaces/brackets/punctuation acquire (`HTTP 200`)
 *   and release (`HTTP 200` and idempotent `HTTP 404`) through `runSetupDbBridgeMain` ->
 *   `GITHUB_STATE` -> `runSetupDbBridgePost` spawning real `scripts/instabox/cli.mjs` with `0`
 *   exit status and `0` warnings.
 * - Proves concurrent runs/processes preserve distinct intact tails, overlong explicit caller IDs
 *   (`> 64` chars sharing identical first 64 chars) never collide and release deterministically,
 *   and non-active lease failures expose `leaseError`, null `leaseId`, and never poison `GITHUB_STATE`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';

import {
  runSetupDbBridgeMain,
  runSetupDbBridgePost
} from '../../scripts/lib/setup-db-bridge-action.mjs';

const BRIDGE_STATE_KEYS = Object.freeze({
  daemonPid: 'PAE_BRIDGE_DAEMON_PID',
  pidFile: 'PAE_BRIDGE_PID_FILE',
  leaseId: 'PAE_BRIDGE_LEASE_ID',
  machineId: 'PAE_BRIDGE_MACHINE_ID',
  apiBaseUrl: 'PAE_BRIDGE_API_BASE_URL'
});
import {
  readTempFileText,
  withTempSyntheticRepo
} from '../helpers/mock-harness.mjs';

const STRICT_LEASE_ID_RE = /^[a-zA-Z0-9_](?:[a-zA-Z0-9_]|-(?=[a-zA-Z0-9_]))*$/;
const isStrictLeaseId = (raw) => typeof raw === 'string' && raw.length >= 1 && raw.length <= 64 && STRICT_LEASE_ID_RE.test(raw);
const CAPSULE_CLI_PATH = path.resolve(process.cwd(), 'scripts', 'instabox', 'cli.mjs');

function parseGitHubStateToEnv(rawText) {
  const out = {};
  for (const line of String(rawText || '').split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq > 0) out[`STATE_${line.slice(0, eq)}`] = line.slice(eq + 1);
  }
  return out;
}

function runCapsuleCli(args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const mergedEnv = { ...process.env, ...extraEnv };
    delete mergedEnv.PAE_CAPSULE_CLI_PATH;
    const cp = spawn(process.execPath, [CAPSULE_CLI_PATH, ...args], {
      env: mergedEnv,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    cp.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    cp.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    cp.once('error', reject);
    cp.once('close', (code) => {
      let parsed = null;
      try { parsed = JSON.parse(stdout.trim()); } catch (_) {}
      resolve({ code, stdout, stderr, parsed });
    });
  });
}

function startStrictMockInstaboxServer() {
  const state = {
    events: [],
    leases: new Map(),
    leasePutFailure: null,
    leaseDelete404: false
  };

  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c.toString('utf8'); });
      req.on('end', () => {
        const method = req.method || 'GET';
        const url = req.url || '/';
        const send = (code, payload) => {
          state.events.push({ method, url, status: code });
          res.writeHead(code, { 'content-type': 'application/json', connection: 'close' });
          res.end(JSON.stringify(payload));
        };

        if (method === 'GET' && /^\/v1\/machines\/[^/]+$/.test(url)) {
          return send(200, { state: 'running' });
        }
        if (method === 'POST' && /^\/v1\/machines\/[^/]+\/exec$/.test(url)) {
          return send(200, { exitCode: 0, stdout: '1\n' });
        }

        const leaseMatch = /^\/v1\/machines\/([^/]+)\/activity-leases\/(.*)$/.exec(url.split('?')[0]);
        if (leaseMatch && (method === 'PUT' || method === 'DELETE')) {
          let leaseId = '';
          try { leaseId = decodeURIComponent(leaseMatch[2]); } catch (_) { leaseId = ''; }
          if (!isStrictLeaseId(leaseId)) {
            return send(400, {
              error: {
                code: 'invalid_lease_id',
                message: `Invalid activity lease identifier (${leaseId.length} chars)`
              }
            });
          }
          if (method === 'PUT') {
            if (state.leasePutFailure) {
              return send(
                state.leasePutFailure.status || 400,
                state.leasePutFailure.body || { error: { message: 'lease_rejected' } }
              );
            }
            let parsed = {};
            try { parsed = JSON.parse(body || '{}'); } catch (_) {}
            state.leases.set(leaseId, { active: true, released: false, ...parsed });
            return send(200, { ok: true, leaseId });
          }
          const existing = state.leases.get(leaseId);
          if (state.leaseDelete404 || !existing) {
            if (existing) state.leases.set(leaseId, { ...existing, active: false, released: true });
            return send(404, { error: { code: 'not_found' }, leaseId });
          }
          state.leases.set(leaseId, { ...existing, active: false, released: true });
          return send(200, { ok: true, released: true, leaseId });
        }
        return send(404, { error: { code: 'not_found', url } });
      });
    });

    srv.once('error', reject);
    srv.listen({ host: '127.0.0.1', port: 0 }, () => {
      srv.off('error', reject);
      resolve({
        baseUrl: `http://127.0.0.1:${srv.address().port}/v1`,
        state,
        reset() {
          state.events.length = 0;
          state.leases.clear();
          state.leasePutFailure = null;
          state.leaseDelete404 = false;
        },
        close: () => new Promise((r) => srv.close(() => r()))
      });
    });
  });
}

describe('InstaBox Capsule — Strict 1..64 Lease-ID Subprocess Round-Trip E2E', () => {
  it('1. strict mock rejects invalid PUT/DELETE lease IDs with HTTP 400 & 100+ char workflow/job names round-trip via GITHUB_STATE with 0 warnings', async () => {
    const mockIb = await startStrictMockInstaboxServer();
    try {
      // Prove mock server independently enforces HTTP 400 on invalid lease identifiers for BOTH PUT and DELETE
      for (const badId of ['a'.repeat(65), '-leading', 'trailing-', 'double--dash', 'has space']) {
        const putBad = await fetch(`${mockIb.baseUrl}/machines/m_chk/activity-leases/${encodeURIComponent(badId)}`, { method: 'PUT', body: '{}' });
        const delBad = await fetch(`${mockIb.baseUrl}/machines/m_chk/activity-leases/${encodeURIComponent(badId)}`, { method: 'DELETE' });
        assert.equal(putBad.status, 400, `Mock must reject PUT ${badId} with 400`);
        assert.equal(delBad.status, 400, `Mock must reject DELETE ${badId} with 400`);
      }

      const longWorkflow = '[Fleet 20-Shards] Pinterest Discovery & Domain Enrichment Pipeline (Stage 0 / Production)';
      const longJob = 'Wake InstaBox VM & Acquire Activity Lease [Shard #0 of 20] — Primary Coordinator!!';
      assert.ok((`${longWorkflow}-${longJob}`).length > 120);

      await withTempSyntheticRepo('pae-lease64-e2e-', {}, async (tmpDir) => {
        // (a) 100+ char GITHUB_WORKFLOW + GITHUB_JOB -> HTTP 200 acquire -> GITHUB_STATE -> HTTP 200 release (0 warnings)
        mockIb.reset();
        const warningsA = [];
        const loggerA = { log() {}, warn: (m) => warningsA.push(m), error: (m) => warningsA.push(m) };
        const stateFileA = path.join(tmpDir, 'long-workflow.state');

        const mainA = await runSetupDbBridgeMain({
          env: {
            GITHUB_STATE: stateFileA,
            GITHUB_WORKFLOW: longWorkflow,
            GITHUB_JOB: longJob,
            GITHUB_RUN_ID: '14829304756',
            INSTABOX_API_BASE_URL: mockIb.baseUrl,
            'INPUT_SKIP-WAKEUP': 'false',
            'INPUT_SKIP-TUNNEL': 'true',
            'INPUT_INSTABOX-API-KEY': 'ibk_lease64_test',
            'INPUT_MACHINE-ID': 'm_lease64_a'
          },
          logger: loggerA
        });
        assert.deepEqual([mainA.ok, mainA.exitCode, warningsA.length], [true, 0, 0]);
        assert.ok(isStrictLeaseId(mainA.leaseId), `Expected valid 1..64 leaseId, got ${mainA.leaseId}`);
        assert.match(mainA.leaseId, /^pae-.+-r14829304756-p\d+-[0-9a-f]{8}$/);
        assert.equal(mockIb.state.leases.get(mainA.leaseId)?.active, true);
        assert.equal(mockIb.state.events.find((e) => e.method === 'PUT')?.status, 200);

        const stateEnvA = parseGitHubStateToEnv(await readTempFileText(stateFileA));
        assert.equal(stateEnvA[`STATE_${BRIDGE_STATE_KEYS.leaseId}`], mainA.leaseId);

        const postA = await runSetupDbBridgePost({
          env: {
            ...stateEnvA,
            'INPUT_INSTABOX-API-KEY': 'ibk_lease64_test',
            'INPUT_MACHINE-ID': 'm_lease64_a'
          },
          logger: loggerA
        });
        assert.deepEqual([postA.ok, postA.exitCode, postA.leaseAttempted, postA.leaseReleased, warningsA.length], [true, 0, true, true, 0]);
        assert.equal(mockIb.state.leases.get(mainA.leaseId)?.released, true);
        const delEvtA = mockIb.state.events.find((e) => e.method === 'DELETE');
        assert.equal(delEvtA?.status, 200);
        assert.equal(delEvtA?.url, `/v1/machines/m_lease64_a/activity-leases/${mainA.leaseId}`);

        // (b) Explicit 100+ char INPUT_LEASE-LABEL with punctuation + idempotent HTTP 404 release (0 warnings)
        mockIb.reset();
        mockIb.state.leaseDelete404 = true;
        const warningsB = [];
        const loggerB = { log() {}, warn: (m) => warningsB.push(m), error: (m) => warningsB.push(m) };
        const stateFileB = path.join(tmpDir, 'long-label-404.state');

        const mainB = await runSetupDbBridgeMain({
          env: {
            GITHUB_STATE: stateFileB,
            GITHUB_RUN_ID: '14829304757',
            INSTABOX_API_BASE_URL: mockIb.baseUrl,
            'INPUT_SKIP-WAKEUP': 'false',
            'INPUT_SKIP-TUNNEL': 'true',
            'INPUT_INSTABOX-API-KEY': 'ibk_lease64_test',
            'INPUT_MACHINE-ID': 'm_lease64_b',
            'INPUT_LEASE-LABEL': `${longWorkflow} / ${longJob}`
          },
          logger: loggerB
        });
        assert.deepEqual([mainB.ok, mainB.exitCode, warningsB.length], [true, 0, 0]);
        assert.ok(isStrictLeaseId(mainB.leaseId));
        const stateEnvB = parseGitHubStateToEnv(await readTempFileText(stateFileB));
        const postB = await runSetupDbBridgePost({
          env: {
            ...stateEnvB,
            'INPUT_INSTABOX-API-KEY': 'ibk_lease64_test',
            'INPUT_MACHINE-ID': 'm_lease64_b'
          },
          logger: loggerB
        });
        assert.deepEqual([postB.ok, postB.exitCode, postB.leaseAttempted, postB.leaseReleased, warningsB.length], [true, 0, true, true, 0]);
        assert.equal(mockIb.state.events.find((e) => e.method === 'DELETE')?.status, 404);
      });
    } finally {
      await mockIb.close();
    }
  });

  it('2. concurrent processes with identical 100+ char labels preserve distinct tails & overlong explicit IDs never collide across acquire/release', async () => {
    const mockIb = await startStrictMockInstaboxServer();
    try {
      const identicalLongLabel = '[Fleet 20-Shards] Identical Concurrent Worker Shard [Domain Enrich & Profile Metrics] (Production Pipeline) #999999';
      assert.ok(identicalLongLabel.length > 100);

      // (a) Spawn 4 concurrent real cli.mjs wake-and-lease subprocesses across distinct run IDs + distinct child PIDs
      const concurrentRuns = ['99001', '99001', '99002', '99002'];
      const acqResults = await Promise.all(
        concurrentRuns.map((runId) => runCapsuleCli(
          ['wake-and-lease', '--machine-id=m_conc', `--label=${identicalLongLabel}`, '--json'],
          { INSTABOX_API_KEY: 'ibk_conc', INSTABOX_API_BASE_URL: mockIb.baseUrl, GITHUB_RUN_ID: runId }
        ))
      );
      const concurrentLeaseIds = new Set();
      for (let i = 0; i < acqResults.length; i++) {
        const res = acqResults[i];
        assert.equal(res.code, 0, res.stderr);
        assert.equal(res.parsed?.leaseAcquired, true);
        assert.ok(isStrictLeaseId(res.parsed.leaseId));
        assert.match(res.parsed.leaseId, new RegExp(`^pae-.+-r${concurrentRuns[i]}-p\\d+-[0-9a-f]{8}$`));
        concurrentLeaseIds.add(res.parsed.leaseId);
      }
      assert.equal(concurrentLeaseIds.size, 4, 'Concurrent processes with identical 100+ char labels must never collide');

      // (b) Overlong explicit caller-supplied IDs (>64 chars sharing identical first 64 chars)
      const sharedPrefix64 = 'explicit-caller-lease-identifier-with-identical-first-64-chars-x';
      assert.equal(sharedPrefix64.length, 64);
      const rawOverA = `${sharedPrefix64}-shard-alpha`;
      const rawOverB = `${sharedPrefix64}-shard-beta`;

      const explicitA = await runCapsuleCli(
        ['wake-and-lease', '--machine-id=m_exp', `--lease-id=${rawOverA}`, '--json'],
        { INSTABOX_API_KEY: 'ibk_exp', INSTABOX_API_BASE_URL: mockIb.baseUrl }
      );
      const explicitB = await runCapsuleCli(
        ['wake-and-lease', '--machine-id=m_exp', `--lease-id=${rawOverB}`, '--json'],
        { INSTABOX_API_KEY: 'ibk_exp', INSTABOX_API_BASE_URL: mockIb.baseUrl }
      );
      assert.deepEqual([explicitA.code, explicitA.parsed?.leaseAcquired, explicitB.code, explicitB.parsed?.leaseAcquired], [0, true, 0, true]);
      const normA = explicitA.parsed.leaseId;
      const normB = explicitB.parsed.leaseId;
      assert.ok(isStrictLeaseId(normA) && isStrictLeaseId(normB) && normA !== normB);

      // Release A by raw overlong ID (deterministic hash parity) & release B by normalized ID (byte-for-byte idempotency)
      const relRawA = await runCapsuleCli(
        ['release-lease', '--machine-id=m_exp', `--lease-id=${rawOverA}`, '--json'],
        { INSTABOX_API_KEY: 'ibk_exp', INSTABOX_API_BASE_URL: mockIb.baseUrl }
      );
      const relNormB = await runCapsuleCli(
        ['release-lease', '--machine-id=m_exp', `--lease-id=${normB}`, '--json'],
        { INSTABOX_API_KEY: 'ibk_exp', INSTABOX_API_BASE_URL: mockIb.baseUrl }
      );
      assert.deepEqual([relRawA.code, relRawA.parsed?.released, relRawA.parsed?.leaseId], [0, true, normA]);
      assert.deepEqual([relNormB.code, relNormB.parsed?.released, relNormB.parsed?.leaseId], [0, true, normB]);
      assert.equal(mockIb.state.leases.get(normA)?.released, true);
      assert.equal(mockIb.state.leases.get(normB)?.released, true);
    } finally {
      await mockIb.close();
    }
  });

  it('3. non-active wake-and-lease response exposes leaseError, emits null leaseId, and prevents GITHUB_STATE teardown deletion', async () => {
    const mockIb = await startStrictMockInstaboxServer();
    try {
      mockIb.state.leasePutFailure = {
        status: 400,
        body: { error: { code: 'lease_limit', message: 'Max active leases reached for machine' } }
      };

      await withTempSyntheticRepo('pae-lease-nonactive-', {}, async (tmpDir) => {
        const stateFile = path.join(tmpDir, 'nonactive.state');
        const mainRes = await runSetupDbBridgeMain({
          env: {
            GITHUB_STATE: stateFile,
            GITHUB_RUN_ID: '14829304799',
            INSTABOX_API_BASE_URL: mockIb.baseUrl,
            'INPUT_SKIP-WAKEUP': 'false',
            'INPUT_SKIP-TUNNEL': 'true',
            'INPUT_INSTABOX-API-KEY': 'ibk_nonactive',
            'INPUT_MACHINE-ID': 'm_nonactive',
            'INPUT_LEASE-LABEL': 'nonactive-lease-test'
          },
          logger: { log() {}, warn() {}, error() {} }
        });

        assert.deepEqual([mainRes.ok, mainRes.exitCode, mainRes.leaseId], [true, 0, null]);
        assert.deepEqual(
          [
            mainRes.wakeResult?.parsed?.leaseAcquired,
            mainRes.wakeResult?.parsed?.leaseId,
            mainRes.wakeResult?.parsed?.leaseHttpStatus,
            mainRes.wakeResult?.parsed?.leaseError
          ],
          [false, null, 400, 'Max active leases reached for machine']
        );

        // GITHUB_STATE must NOT record an unacquired lease
        await assert.rejects(() => readTempFileText(stateFile));

        const postRes = await runSetupDbBridgePost({
          env: {
            'INPUT_INSTABOX-API-KEY': 'ibk_nonactive',
            'INPUT_MACHINE-ID': 'm_nonactive',
            INSTABOX_API_BASE_URL: mockIb.baseUrl
          },
          logger: { log() {}, warn() {}, error() {} }
        });
        assert.deepEqual(
          [postRes.ok, postRes.exitCode, postRes.leaseId, postRes.leaseAttempted, postRes.leaseReleased, postRes.leaseSkippedReason],
          [true, 0, null, false, false, 'no_lease_id']
        );
        assert.equal(mockIb.state.events.filter((e) => e.method === 'DELETE').length, 0);
      });
    } finally {
      await mockIb.close();
    }
  });
});

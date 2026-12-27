/**
 * tests/175-pr37-stage67-observability-and-retention-scope.test.mjs
 *
 * PR #37 Items 3 & 4 Behavioral & Regression Locks (`<= 490 NL`, LF-only, 0 `node:fs`, 0 public IPv4):
 *  1. Item 3a (`overnight-routes.mjs`): HTTP 502 + `{ success: false }` on `result.ok === false`
 *     (both Newborn & Related Pins dispatch failures), secret redaction in error payloads, and
 *     HTTP 200 + consistent telemetry across `cutoff_reached`, `idle`, `newborn_rehunt`, `related_pins_drain`.
 *  2. Item 3b (`notify-fanout/main.mjs` & `action.yml`): bounded JSON summary logging on 2xx/502,
 *     secret redaction + 64 KiB cap cancellation, `fail-on-error: 'true'` vs `'false'` (unit + CLI
 *     subprocesses + Node 24 Linux ref'd abort-aware timeout mock), and single-file bare-Node closure.
 *  3. Item 4 (`maintenance-retention.mjs` & `retention-pruner.mjs`): strict `WORKSPACE_ID`/`--workspace-id`
 *     validation (fail-closed on invalid values), Stage 6 opt-in scoping (`requireOptIn: true`, Class A skipped,
 *     Class B/C strictly workspace-isolated without wiping opt-out or sibling workspaces), outputs & Step Summary.
 *  4. Workflow wiring (`overnight-orchestrator.yml` Stage 6 `WORKSPACE_ID` + Stage 7 `fail-on-error: 'true'`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';

import { runOvernightTailDrain } from '../src/routes/overnight-routes.mjs';
import { runNotifyFanoutForTest } from '../.github/actions/notify-fanout/main.mjs';
import {
  parseMaintenanceRetentionArgs,
  runMaintenanceRetention
} from '../scripts/maintenance-retention.mjs';
import { runTelemetryRetentionPruner } from '../src/modules/system/retention-pruner.mjs';
import { verifyWorkflowVaultAndDualModeHygiene } from '../scripts/lib/workflow-hygiene-check.mjs';
import { inspectStaticImportClosure } from '../scripts/check-module-dag.mjs';
import {
  createMockSql,
  loadWorkflowText,
  makeWsHeaders,
  readTempFileText,
  withMockedGlobalFetch,
  withTempSyntheticRepo
} from './helpers/mock-harness.mjs';
import { createPooledTestApp } from './helpers/test-app-lifecycle.mjs';

const BEFORE_CUTOFF_MS = Date.parse('2026-12-22T03:30:00.000Z');
const AFTER_CUTOFF_MS = Date.parse('2026-12-22T08:15:00.000Z');
const GH_ENV = { GITHUB_PAT: 'ghp_test_token_1234567890', GITHUB_REPOSITORY: 'owner/repo', OVERNIGHT_TAIL_CUTOFF_UTC: '08:00' };

function makeAbortAwareNeverFetch(onCall = null) {
  return async (url, init) => {
    if (typeof onCall === 'function') onCall(url, init);
    return await new Promise((_, reject) => {
      const sig = init?.signal;
      let keepAlive = null;
      const fail = () => {
        if (keepAlive !== null) { clearTimeout(keepAlive); keepAlive = null; }
        reject(sig?.reason || new DOMException('The operation was aborted.', 'AbortError'));
      };
      if (sig?.aborted) { fail(); return; }
      // Keep Node 24 Linux event loop ref'd like a live TCP socket until abort fires (bf295713).
      keepAlive = setTimeout(fail, 30_000);
      sig?.addEventListener('abort', fail, { once: true });
    });
  };
}

function makeInfiniteOversizedResponse(status = 200) {
  let [cancelled, pulls] = [false, 0];
  const res = new Response(new ReadableStream({
    pull(ctrl) { pulls += 1; ctrl.enqueue(new Uint8Array(32 * 1024).fill(65)); },
    cancel() { cancelled = true; }
  }), { status, headers: { 'content-type': 'application/json' } });
  return { res, getState: () => ({ cancelled, pulls }) };
}

function makeNewbornDueSql() {
  return createMockSql((q) => {
    if (/due_keywords[\s\S]*FROM keyword_folders kf/i.test(q)) {
      return [{
        folder_id: 10, workspace_id: 1, folder_name: 'Due Camp',
        newborn_crawl_enabled: true, newborn_cadence_days: 10, ws_default_cadence_days: 10,
        metadata: {}, due_keywords: ['linen lamp']
      }];
    }
    if (/FROM keyword_folders\b/i.test(q)) return [{ id: 10, workspace_id: 1, name: 'Due Camp', newborn_crawl_enabled: true, metadata: {} }];
    if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: 1, guest_only_discovery: false, extraction_targets: {}, pin_graph_rules: {} }];
    if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: 910, workspace_id: 1, status: 'queued', shards_total: 4 }];
    return [];
  });
}

function makeRelatedSeedSql() {
  return createMockSql((q) => {
    if (/FROM campaign_pin_graph_seeds cpgs/i.test(q)) {
      return [{ workspace_id: 1, pin_id: '777777777777', workspace_pin_graph_rules: { max_pages: 10 } }];
    }
    if (/INSERT INTO cluster_seeds/i.test(q)) {
      return [{ pin_id: '777777777777' }];
    }
    return [];
  });
}

async function runCliAsync(args, env) {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let [stdout, stderr] = ['', ''];
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

async function withLoopbackServer(handler, fn) {
  const srv = http.createServer(handler);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  try {
    return await fn(url);
  } finally {
    await new Promise((r) => srv.close(r));
  }
}

describe('175.1 [Item 3a] POST /api/overnight/tail-drain/start HTTP 502 on Dispatch Failure & 200 Telemetry', () => {
  it('returns HTTP 502 + success:false on Newborn or Related Pins dispatch errors and HTTP 200 + consistent fields for all healthy stages', async () => {
    const origDateNow = Date.now;
    try {
      Date.now = () => BEFORE_CUTOFF_MS;

      // 1. Newborn dispatch error (GitHub 502) -> runOvernightTailDrain ok:false & HTTP 502, success: false, secret-redacted
      const nbErrApp = await createPooledTestApp({ sql: makeNewbornDueSql(), env: GH_ENV });
      try {
        await withMockedGlobalFetch(
          async () => new Response('upstream failure token=ghp_leak_nb_9999999999', { status: 502 }),
          async () => {
            const direct = await runOvernightTailDrain(makeNewbornDueSql(), { env: GH_ENV, nowMs: BEFORE_CUTOFF_MS });
            assert.deepEqual([direct.ok, direct.stage, direct.error_count], [false, 'newborn_rehunt', 1]);
            const res = await nbErrApp.inject({
              method: 'POST', url: '/api/overnight/tail-drain/start?trigger_source=overnight_tail',
              headers: makeWsHeaders(1), payload: '{}'
            });
            assert.equal(res.statusCode, 502, `Newborn dispatch failure must return HTTP 502, got ${res.statusCode}: ${res.body}`);
            const body = res.json();
            assert.deepEqual(
              [body.success, body.error, body.stage, body.reason, body.dispatched_count, body.error_count, body.newborn?.error_count],
              [false, 'OVERNIGHT_TAIL_DISPATCH_FAILED', 'newborn_rehunt', 'newborn_dispatch_errors', 0, 1, 1]
            );
            assert.equal(res.body.includes('ghp_leak_nb_9999999999'), false, '502 body must redact leaked tokens');
          }
        );
      } finally {
        await nbErrApp.close();
      }

      // 2. Related Pins dispatch error (GitHub 502) -> HTTP 502, success: false
      const rpErrApp = await createPooledTestApp({ sql: makeRelatedSeedSql(), env: GH_ENV });
      try {
        await withMockedGlobalFetch(
          async () => new Response('github dispatch down', { status: 502 }),
          async () => {
            const res = await rpErrApp.inject({
              method: 'POST', url: '/api/overnight/tail-drain/start?trigger_source=overnight_tail',
              headers: makeWsHeaders(1), payload: '{}'
            });
            assert.equal(res.statusCode, 502, `Related Pins dispatch failure must return HTTP 502, got ${res.statusCode}: ${res.body}`);
            const body = res.json();
            assert.deepEqual(
              [body.success, body.error, body.stage, body.reason, body.handoff_to_related_pins, body.dispatched_count, body.error_count, body.related_pins?.error_count],
              [false, 'OVERNIGHT_TAIL_DISPATCH_FAILED', 'related_pins_drain', 'related_pins_dispatch_errors', true, 0, 1, 1]
            );
          }
        );
      } finally {
        await rpErrApp.close();
      }

      // 3. Healthy HTTP 200: idle
      const idleApp = await createPooledTestApp({ sql: createMockSql(() => []), env: GH_ENV });
      try {
        const res = await idleApp.inject({ method: 'POST', url: '/api/overnight/tail-drain/start?trigger_source=overnight_tail', headers: makeWsHeaders(1), payload: '{}' });
        assert.equal(res.statusCode, 200);
        const b = res.json();
        assert.deepEqual([b.success, b.stage, b.reason, b.cutoff_reached, b.handoff_to_related_pins, b.dispatched_count, b.error_count], [true, 'idle', 'no_due_work', false, true, 0, 0]);
      } finally { await idleApp.close(); }

      // 4. Healthy HTTP 200: newborn_rehunt
      const nbOkApp = await createPooledTestApp({ sql: makeNewbornDueSql(), env: GH_ENV });
      try {
        await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
          const res = await nbOkApp.inject({ method: 'POST', url: '/api/overnight/tail-drain/start?trigger_source=overnight_tail', headers: makeWsHeaders(1), payload: '{}' });
          assert.equal(res.statusCode, 200);
          const b = res.json();
          assert.deepEqual([b.success, b.stage, b.reason, b.handoff_to_related_pins, b.dispatched_count, b.error_count, b.newborn?.dispatched_count], [true, 'newborn_rehunt', 'newborn_rehunt_dispatched', false, 1, 0, 1]);
        });
      } finally { await nbOkApp.close(); }

      // 5. Healthy HTTP 200: related_pins_drain
      const rpOkApp = await createPooledTestApp({ sql: makeRelatedSeedSql(), env: GH_ENV });
      try {
        await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
          const res = await rpOkApp.inject({
            method: 'POST', url: '/api/overnight/tail-drain/start?trigger_source=overnight_tail',
            headers: makeWsHeaders(1), payload: '{}'
          });
          assert.equal(res.statusCode, 200);
          const body = res.json();
          assert.deepEqual(
            [body.success, body.stage, body.reason, body.handoff_to_related_pins, body.dispatched_count, body.error_count, body.related_pins?.dispatched_count],
            [true, 'related_pins_drain', 'related_pins_dispatched', true, 1, 0, 1]
          );
        });
      } finally {
        await rpOkApp.close();
      }

      // 1b. P2-2 globalHandoff: both scoped WS1 and global WS2 Newborn dispatch errors are preserved & summed
      const dualErrSql = createMockSql((q, params) => {
        const isScopedWs1 = params.includes(1);
        if (/due_keywords[\s\S]*FROM keyword_folders kf/i.test(q)) {
          return [isScopedWs1
            ? { folder_id: 10, workspace_id: 1, folder_name: 'WS1', newborn_crawl_enabled: true, newborn_cadence_days: 10, ws_default_cadence_days: 10, metadata: {}, due_keywords: ['lamp'] }
            : { folder_id: 20, workspace_id: 2, folder_name: 'WS2', newborn_crawl_enabled: true, newborn_cadence_days: 10, ws_default_cadence_days: 10, metadata: {}, due_keywords: ['rug'] }];
        }
        if (/FROM keyword_folders\b/i.test(q)) return [{ id: isScopedWs1 ? 10 : 20, workspace_id: isScopedWs1 ? 1 : 2, name: 'Camp', newborn_crawl_enabled: true, metadata: {} }];
        if (/FROM workspace_settings/i.test(q)) return [{ workspace_id: isScopedWs1 ? 1 : 2, guest_only_discovery: false, extraction_targets: {}, pin_graph_rules: {} }];
        if (/INSERT INTO newborn_runs/i.test(q)) return [{ id: isScopedWs1 ? 910 : 920, workspace_id: isScopedWs1 ? 1 : 2, status: 'queued', shards_total: 4 }];
        return [];
      });
      await withMockedGlobalFetch(async () => new Response('gh down', { status: 502 }), async () => {
        const merged = await runOvernightTailDrain(dualErrSql, { workspaceId: 1, globalHandoff: true, env: GH_ENV, nowMs: BEFORE_CUTOFF_MS });
        assert.deepEqual([merged.ok, merged.error_count, merged.newborn.error_count, merged.newborn.errors.map((e) => e.folder_id)], [false, 2, 2, [10, 20]]);
      });

      // 6. Healthy HTTP 200: cutoff_reached (08:15 UTC)
      Date.now = () => AFTER_CUTOFF_MS;
      const cutApp = await createPooledTestApp({ sql: createMockSql(() => []), env: GH_ENV });
      try {
        const res = await cutApp.inject({ method: 'POST', url: '/api/overnight/tail-drain/start?trigger_source=overnight_tail', headers: makeWsHeaders(1), payload: '{}' });
        assert.equal(res.statusCode, 200);
        const b = res.json();
        assert.deepEqual([b.success, b.stage, b.reason, b.cutoff_reached, b.handoff_to_related_pins, b.dispatched_count, b.error_count], [true, 'cutoff_reached', 'morning_cutoff_reached', true, false, 0, 0]);
      } finally { await cutApp.close(); }
    } finally {
      Date.now = origDateNow;
    }
  });
});

describe('175.2 [Item 3b] notify-fanout Bounded JSON Summary, Redaction & fail-on-error Contract', () => {
  it('logs bounded redacted JSON summaries on 2xx/502, caps oversized 2xx streams, and enforces fail-on-error on missing config/502/timeout', async () => {
    const closure = inspectStaticImportClosure('.github/actions/notify-fanout/main.mjs', process.cwd());
    assert.deepEqual(closure.visitedFiles, ['.github/actions/notify-fanout/main.mjs']);

    // 1. 2xx structured summary logging distinguishes all Stage 7 states and scrubs embedded secrets
    const logs = [];
    const logger = { log: (m) => logs.push(String(m)), error: (m) => logs.push(`ERR:${m}`) };
    const secretKey = 'sec_stage7_notify_key_777';
    const tailPayload = {
      success: true, ok: true, stage: 'related_pins_drain', cutoff_reached: false,
      reason: `related_pins_dispatched Bearer tok_secret_999 ${secretKey} postgres://u:pw_secret@db/pae`,
      handoff_to_related_pins: true, dispatched_count: 1, error_count: 0,
      newborn: { ok: true, due_folders_found: 0, dispatched_count: 0, skipped_count: 0, error_count: 0 },
      related_pins: { scanned_workspaces: 1, dispatched_count: 1, skipped_count: 0, error_count: 0 },
      secret_extra_blob: 'SHOULD_NOT_BE_PROJECTED_SECRET_EXTRA'
    };
    const okRes = await runNotifyFanoutForTest({
      env: {
        'INPUT_APP-PUBLIC-URL': 'https://app.hymum.com',
        'INPUT_API-SECRET-KEY': secretKey,
        'INPUT_ENDPOINT': '/api/overnight/tail-drain/start?trigger_source=overnight_tail',
        'INPUT_FAIL-ON-ERROR': 'true',
        'INPUT_MAX-ATTEMPTS': '1',
        'INPUT_LABEL': 'Overnight Tail Drain kickoff'
      },
      logger,
      fetchImpl: async () => new Response(JSON.stringify(tailPayload), { status: 200, headers: { 'content-type': 'application/json' } })
    });
    assert.deepEqual([okRes.ok, okRes.status, okRes.failOnError], [true, 200, true]);
    assert.deepEqual(
      [okRes.responseSummary.stage, okRes.responseSummary.handoff_to_related_pins, okRes.responseSummary.dispatched_count, okRes.responseSummary.related_pins.dispatched_count],
      ['related_pins_drain', true, 1, 1]
    );
    const joinedOk = logs.join('\n');
    assert.match(joinedOk, /Response summary \(Overnight Tail Drain kickoff\):/);
    assert.equal(joinedOk.includes(secretKey) || joinedOk.includes('tok_secret_999') || joinedOk.includes('pw_secret') || joinedOk.includes('SHOULD_NOT_BE_PROJECTED_SECRET_EXTRA'), false);

    // 2. Oversized 2xx body cancels mid-stream (<= 4 pulls) and stays bounded
    const huge200 = makeInfiniteOversizedResponse(200);
    const truncLogs = [];
    const truncRes = await runNotifyFanoutForTest({
      env: { 'INPUT_APP-PUBLIC-URL': 'https://app.hymum.com', 'INPUT_API-SECRET-KEY': secretKey, 'INPUT_MAX-ATTEMPTS': '1' },
      logger: { log: (m) => truncLogs.push(String(m)) },
      fetchImpl: async () => huge200.res
    });
    assert.deepEqual([truncRes.ok, truncRes.responseTruncated, huge200.getState().cancelled, huge200.getState().pulls <= 4], [true, true, true, true]);
    assert.match(truncLogs.join('\n'), /body truncated: exceeded 65536 byte limit/i);

    // 3. Missing API_SECRET_KEY / APP_PUBLIC_URL with fail-on-error=true vs false
    const missKeyNonFatal = await runNotifyFanoutForTest({ env: { 'INPUT_APP-PUBLIC-URL': 'https://app.hymum.com' }, logger: { log() {} } });
    const missKeyFatal = await runNotifyFanoutForTest({ env: { 'INPUT_APP-PUBLIC-URL': 'https://app.hymum.com', 'INPUT_FAIL-ON-ERROR': 'true' }, logger: { log() {} } });
    const missUrlFatal = await runNotifyFanoutForTest({ env: { 'INPUT_API-SECRET-KEY': secretKey, 'INPUT_FAIL-ON-ERROR': 'true' }, logger: { log() {} } });
    assert.deepEqual([missKeyNonFatal.ok, missKeyFatal.ok, missKeyFatal.error, missUrlFatal.ok, missUrlFatal.error], [true, false, 'MISSING_API_SECRET_KEY', false, 'MISSING_APP_PUBLIC_URL']);

    // 4. Abort-aware timeout mock (Node 24 Linux bf295713 ref'd keepAlive timer)
    const toRes = await runNotifyFanoutForTest({
      env: { 'INPUT_APP-PUBLIC-URL': 'https://app.hymum.com', 'INPUT_API-SECRET-KEY': secretKey, 'INPUT_TIMEOUT-SECONDS': '1', 'INPUT_MAX-ATTEMPTS': '1', 'INPUT_FAIL-ON-ERROR': 'true' },
      retryBackoffMs: 0, sleepImpl: async () => {}, logger: { log() {}, error() {} }, fetchImpl: makeAbortAwareNeverFetch()
    });
    assert.deepEqual([toRes.ok, toRes.status, toRes.attempts, toRes.failOnError], [false, 0, 1, true]);

    // 4b. App-origin JSON 502 (max-attempts=3) MUST NOT retry into stateful 200 idle; HTML 502 & Wake-Shield 503 INSTANCE_WAKING MUST still retry
    let app502Calls = 0;
    const app502Res = await runNotifyFanoutForTest({
      env: { 'INPUT_APP-PUBLIC-URL': 'https://app.hymum.com', 'INPUT_API-SECRET-KEY': secretKey, 'INPUT_MAX-ATTEMPTS': '3', 'INPUT_FAIL-ON-ERROR': 'true' },
      retryBackoffMs: 0, sleepImpl: async () => {}, logger: { log() {}, error() {} },
      fetchImpl: async () => (++app502Calls === 1
        ? new Response(JSON.stringify({ success: false, error: 'OVERNIGHT_TAIL_DISPATCH_FAILED', stage: 'newborn_rehunt', error_count: 1 }), { status: 502, headers: { 'content-type': 'application/json' } })
        : new Response(JSON.stringify({ success: true, stage: 'idle', reason: 'no_due_work', error_count: 0 }), { status: 200, headers: { 'content-type': 'application/json' } }))
    });
    assert.deepEqual([app502Res.ok, app502Res.status, app502Res.attempts, app502Calls], [false, 502, 1, 1]);

    for (const [labelCase, firstResp] of [
      ['html-502', () => new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } })],
      ['wake-503', () => new Response(JSON.stringify({ success: false, error: 'INSTANCE_WAKING' }), { status: 503, headers: { 'content-type': 'application/json' } })]
    ]) {
      let n = 0;
      const retryOk = await runNotifyFanoutForTest({
        env: { 'INPUT_APP-PUBLIC-URL': 'https://app.hymum.com', 'INPUT_API-SECRET-KEY': secretKey, 'INPUT_MAX-ATTEMPTS': '3', 'INPUT_FAIL-ON-ERROR': 'true' },
        retryBackoffMs: 0, sleepImpl: async () => {}, logger: { log() {}, error() {} },
        fetchImpl: async () => (++n === 1 ? firstResp() : new Response(JSON.stringify({ success: true, stage: 'idle' }), { status: 200, headers: { 'content-type': 'application/json' } }))
      });
      assert.deepEqual([retryOk.ok, retryOk.status, retryOk.attempts], [true, 200, 2], `${labelCase} must retry to HTTP 200`);
    }

    // 5. Real CLI subprocess exit codes (stateful loopback 502->200 with max-attempts=3 + missing secret + bad scopes)
    const mainScript = path.resolve(process.cwd(), '.github/actions/notify-fanout/main.mjs');
    const missSubFatal = spawnSync(process.execPath, [mainScript], { encoding: 'utf8', env: { ...process.env, 'INPUT_APP-PUBLIC-URL': 'https://app.hymum.com', 'INPUT_API-SECRET-KEY': '', 'INPUT_FAIL-ON-ERROR': 'true' } });
    const missSubSoft = spawnSync(process.execPath, [mainScript], { encoding: 'utf8', env: { ...process.env, 'INPUT_APP-PUBLIC-URL': 'https://app.hymum.com', 'INPUT_API-SECRET-KEY': '', 'INPUT_FAIL-ON-ERROR': 'false' } });
    assert.deepEqual([missSubFatal.status, missSubSoft.status], [1, 0]);
    const badJsonFatal = spawnSync(process.execPath, [mainScript], { encoding: 'utf8', env: { ...process.env, 'INPUT_APP-PUBLIC-URL': 'https://app.hymum.com', 'INPUT_API-SECRET-KEY': 'rawK99', 'INPUT_SCOPES': '[rawK99_enc:v1:iv1:tg1:ct1', 'INPUT_FAIL-ON-ERROR': 'true' } });
    assert.deepEqual([badJsonFatal.status, badJsonFatal.stderr.includes('rawK99'), badJsonFatal.stderr.includes('iv1:tg1:ct1'), badJsonFatal.stderr.includes('***')], [1, false, false, true]);

    let [serverMode, cliHits] = ['stateful_502', 0];
    await withLoopbackServer((_req, res) => {
      cliHits += 1;
      res.setHeader('content-type', 'application/json');
      if (serverMode === 'stateful_502' && cliHits === 1) {
        res.writeHead(502);
        res.end(JSON.stringify({ success: false, error: 'OVERNIGHT_TAIL_DISPATCH_FAILED', stage: 'newborn_rehunt', reason: 'newborn_dispatch_errors', dispatched_count: 0, error_count: 1, newborn: { ok: false, error_count: 1 } }));
      } else {
        res.writeHead(200);
        res.end(JSON.stringify({ success: true, ok: true, stage: 'idle', reason: 'no_due_work', cutoff_reached: false, handoff_to_related_pins: true, dispatched_count: 0, error_count: 0 }));
      }
    }, async (loopbackUrl) => {
      const baseCliEnv = {
        ...process.env, 'INPUT_APP-PUBLIC-URL': loopbackUrl, 'INPUT_API-SECRET-KEY': secretKey,
        'INPUT_ENDPOINT': '/api/overnight/tail-drain/start?trigger_source=overnight_tail', 'INPUT_MAX-ATTEMPTS': '3', 'INPUT_LABEL': 'Stage 7 CLI'
      };
      cliHits = 0;
      const sub502Fatal = await runCliAsync([mainScript], { ...baseCliEnv, 'INPUT_FAIL-ON-ERROR': 'true' });
      assert.deepEqual([sub502Fatal.status, cliHits], [1, 1], 'CLI with max-attempts=3 must stop on Attempt 1 app 502 and exit 1');
      assert.match(sub502Fatal.stdout, /Response summary \(Stage 7 CLI\):.*"stage":"newborn_rehunt".*"error_count":1/);

      cliHits = 0;
      const sub502Soft = await runCliAsync([mainScript], { ...baseCliEnv, 'INPUT_FAIL-ON-ERROR': 'false' });
      assert.deepEqual([sub502Soft.status, cliHits], [0, 1]);

      serverMode = '200';
      const sub200Fatal = await runCliAsync([mainScript], { ...baseCliEnv, 'INPUT_FAIL-ON-ERROR': 'true' });
      assert.equal(sub200Fatal.status, 0, sub200Fatal.stderr);
      assert.match(sub200Fatal.stdout, /Response summary \(Stage 7 CLI\):.*"stage":"idle".*"reason":"no_due_work"/);
    });
  });
});

describe('175.3 [Item 4] Stage 6 maintenance-retention.mjs WORKSPACE_ID Parsing, Opt-In Scoping & Workflow Wiring', () => {
  it('validates WORKSPACE_ID/--workspace-id fail-closed and scopes Stage 6 pruning strictly to opted-in target workspace without wiping siblings or opt-out workspaces', async () => {
    // 1. Parsing: all/empty/unset -> null, strict positive int -> number, CLI overrides env, invalid throws RangeError
    assert.equal(parseMaintenanceRetentionArgs([], {}).workspaceId, null);
    assert.equal(parseMaintenanceRetentionArgs([], { WORKSPACE_ID: '' }).workspaceId, null);
    assert.equal(parseMaintenanceRetentionArgs([], { WORKSPACE_ID: 'all' }).workspaceId, null);
    assert.equal(parseMaintenanceRetentionArgs([], { WORKSPACE_ID: 'ALL' }).workspaceId, null);
    assert.equal(parseMaintenanceRetentionArgs([], { WORKSPACE_ID: '7' }).workspaceId, 7);
    assert.equal(parseMaintenanceRetentionArgs(['--workspace-id=7'], {}).workspaceId, 7);
    assert.equal(parseMaintenanceRetentionArgs(['--workspace-id', '12'], {}).workspaceId, 12);
    assert.equal(parseMaintenanceRetentionArgs(['--workspace_id=15'], {}).workspaceId, 15);
    assert.equal(parseMaintenanceRetentionArgs(['--workspace-id=9'], { WORKSPACE_ID: '3' }).workspaceId, 9);
    assert.equal(parseMaintenanceRetentionArgs(['--workspace-id=all'], { WORKSPACE_ID: '3' }).workspaceId, null);

    for (const [argv, env] of [
      [[], { WORKSPACE_ID: 'abc' }],
      [[], { WORKSPACE_ID: '0' }],
      [[], { WORKSPACE_ID: '-1' }],
      [[], { WORKSPACE_ID: '7.5' }],
      [['--workspace-id=abc'], {}],
      [['--workspace-id=0'], {}],
      [['--workspace-id=-5'], {}],
      [['--workspace-id'], {}]
    ]) {
      assert.throws(() => parseMaintenanceRetentionArgs(argv, env), RangeError, `Expected RangeError for argv=${JSON.stringify(argv)} env=${JSON.stringify(env)}`);
    }

    // CLI subprocess with invalid WORKSPACE_ID exits 1 with redacted message
    const badCli = spawnSync(
      process.execPath,
      [path.resolve(process.cwd(), 'scripts/maintenance-retention.mjs'), '--workspace-id=enc:v1:iv7:tg7:ct7'],
      { encoding: 'utf8', env: { ...process.env, DATABASE_URL: '' } }
    );
    assert.deepEqual([badCli.status, badCli.stderr.includes('iv7:tg7:ct7'), badCli.stderr.includes('[REDACTED_ENC_V1]')], [1, false, true]);

    // 2. Opt-out workspace (WORKSPACE_ID=7, retention_enabled=FALSE): 0 Class A/B/C deletes, ANALYZE still runs, scope surfaced
    await withTempSyntheticRepo('pae-175-optout-', { 'gh-out.txt': '', 'gh-sum.md': '' }, async (tmpDir) => {
      const outPath = path.join(tmpDir, 'gh-out.txt');
      const sumPath = path.join(tmpDir, 'gh-sum.md');
      const optOutSql = createMockSql((q) => {
        if (/FROM workspace_settings[\s\S]*WHERE workspace_id =/i.test(q)) return [{ retention_enabled: false, retention_days: 95 }];
        return [];
      });
      const res = await runMaintenanceRetention({
        sql: optOutSql,
        env: { WORKSPACE_ID: '7', GITHUB_OUTPUT: outPath, GITHUB_STEP_SUMMARY: sumPath }
      });
      assert.deepEqual(
        [res.workspace_id, res.workspace_scope, res.prune.mode, res.prune.workspace_id, res.prune.enabled_workspace_count, res.total_deleted, res.analyzed_tables],
        [7, 'workspace:7', 'workspace_sweep', 7, 0, 0, 34]
      );
      const optOutDeletes = optOutSql.calls.filter((c) => /^\s*(?:WITH[\s\S]*)?DELETE FROM\b/i.test(c.sql));
      assert.equal(optOutDeletes.some((c) => !/DELETE FROM keyword_serp_(?:promoted_pins|guest_unresolved)\b/i.test(c.sql)), false, 'Opt-out workspace must execute 0 Class B/C history or global Class A DELETE queries');
      assert.ok(optOutDeletes.length === 2 && optOutDeletes.every((c) => c.values.includes(7)), 'P2-5: Opt-out workspace-scoped sweep runs strictly workspace-scoped (ws=7) Class A 30d kspp/ksgu ephemeral prunes');
      assert.equal(optOutSql.calls.some((c) => /WHERE retention_enabled = TRUE/i.test(c.sql)), false, 'Scoped run must NOT query all-workspace retention list');
      const ghOut = await readTempFileText(outPath);
      const ghSum = await readTempFileText(sumPath);
      assert.match(ghOut, /^workspace_scope=workspace:7$/m);
      assert.match(ghSum, /Workspace #7 \(opt-in scoped\)/);
    });

    // 3. Opt-in workspace (WORKSPACE_ID=7, retention_enabled=TRUE): Class A skipped, Class B filtered to ws=7, Class C exclusive_to_target=TRUE
    const optInSql = createMockSql((q) => {
      if (/FROM workspace_settings[\s\S]*WHERE workspace_id =/i.test(q)) return [{ retention_enabled: true, retention_days: 60 }];
      if (/DELETE FROM keyword_serp_positions/i.test(q)) return [{ pin_id: '101' }, { pin_id: '102' }];
      if (/DELETE FROM pins_daily_metrics/i.test(q)) return [{ affected_count: 3, scanned_count: 3, last_recorded_date: '2026-01-01', last_pin_id: '101' }];
      return [];
    });
    const optInRes = await runMaintenanceRetention({ sql: optInSql, env: { WORKSPACE_ID: '7' } });
    assert.deepEqual(
      [optInRes.workspace_id, optInRes.prune.mode, optInRes.prune.enabled_workspace_count, optInRes.prune.totals.class_a, optInRes.prune.totals.class_b, optInRes.prune.totals.class_c, optInRes.total_deleted],
      [7, 'workspace_sweep', 1, 0, 2, 3, 5]
    );
    assert.equal(optInSql.calls.some((c) => /DELETE FROM (?:trends_cache|pinterest_interest_taxonomy)|UPDATE (?:workspace|tracked)_keywords target/i.test(c.sql)), false, 'Scoped Stage 6 must skip global Class A mutations');
    const kspDel = optInSql.calls.find((c) => /DELETE FROM keyword_serp_positions/i.test(c.sql));
    assert.ok(kspDel && kspDel.values.includes(7) && /ksp\.workspace_id\s*=\s*\$\d+/i.test(kspDel.sql), 'Class B delete must filter strictly to workspace_id = 7');
    const pdmDel = optInSql.calls.find((c) => /DELETE FROM pins_daily_metrics/i.test(c.sql));
    assert.ok(pdmDel && /exclusive_to_target\s*=\s*TRUE/i.test(pdmDel.sql) && /owner_count\s*=\s*1/i.test(pdmDel.sql), 'Class C delete must protect shared sibling-workspace pins');

    // 4. Manual API compatibility: without requireOptIn, runTelemetryRetentionPruner keeps mode=workspace_manual even if retention_enabled=FALSE
    const manualSql = createMockSql((q) => {
      if (/FROM workspace_settings[\s\S]*WHERE workspace_id =/i.test(q)) return [{ retention_enabled: false, retention_days: 95 }];
      if (/DELETE FROM keyword_serp_positions/i.test(q)) return [{ pin_id: '55' }];
      return [];
    });
    const manualRes = await runTelemetryRetentionPruner(manualSql, { workspaceId: 7, dryRun: false, maxBatchesPerTable: 1 });
    assert.deepEqual([manualRes.mode, manualRes.workspace_id, manualRes.totals.class_b], ['workspace_manual', 7, 1]);

    // 5. Global scope (WORKSPACE_ID=all) preserves global_sweep + Class A + workflow hygiene wiring
    const globalSql = createMockSql((q) => {
      if (/DELETE FROM trends_cache/i.test(q)) return [{ cache_kind: 'manifest' }];
      return [];
    });
    const globalRes = await runMaintenanceRetention({ sql: globalSql, env: { WORKSPACE_ID: 'all' } });
    assert.deepEqual([globalRes.workspace_id, globalRes.workspace_scope, globalRes.prune.mode, globalRes.prune.totals.class_a], [null, 'all', 'global_sweep', 1]);

    // 6. Workflow wiring & 9/24/24 hygiene gate
    const liveHygiene = verifyWorkflowVaultAndDualModeHygiene(process.cwd());
    assert.equal(liveHygiene.ok, true, `Workflow hygiene failed: ${liveHygiene.errors.join(' | ')}`);
    const ovYml = await loadWorkflowText('overnight-orchestrator.yml');
    assert.match(ovYml, /WORKSPACE_ID:\s*\$\{\{\s*inputs\.workspace_id\s*\|\|\s*'all'\s*\}\}/);
    assert.match(ovYml, /kickoff-tail:[\s\S]*?fail-on-error:\s*'true'/);
  });
});

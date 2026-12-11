/**
 * tests/helpers/t10-fleet-runner-undici-tests.mjs
 *
 * Extracted behavioral tests for Suite 10 Part 1:
 * Fleet Runner lifecycle, null-prototype CLI flags, CRLF heredoc, keyset pagination,
 * per-origin Undici Keep-Alive dispatcher, and live undici@8 Pool/Agent compatibility.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';

import {
  DEFAULT_FLEET_WORKER_TOTAL,
  bootstrapUndiciKeepAliveDispatcher,
  parseCliFlags,
  resolveWorkerPartition,
  startInstaBoxActivityLease,
  writeGitHubOutput,
  runFleetLifecycle
} from '../../scripts/lib/fleet-runner.mjs';
import {
  VALID_KEYWORD_FLEET_STAGES,
  parseKeywordFleetArgs,
  refreshRollingWindowGainsBatch
} from '../../scripts/keyword-fleet.mjs';
import {
  VALID_CREATOR_FLEET_STAGES,
  parseCreatorFleetArgs
} from '../../scripts/creator-fleet.mjs';
import {
  VALID_NEWBORN_FLEET_MODES,
  parseNewbornFleetArgs
} from '../../scripts/newborn-fleet.mjs';
import { fetchWithRetry } from '../../scripts/cluster-intelligence.mjs';
import {
  pinterestFetch,
  setDefaultDispatcher,
  resolveDispatcherAndFetch,
  globalPinterestCircuitBreaker,
  globalPidgetsCircuitBreaker,
  globalTrendsCircuitBreaker,
  globalPinterestApiCircuitBreaker,
  globalPinterestAimdController
} from '../../src/core/pinterest/index.mjs';
import {
  PinterestCircuitBreaker,
  getDefaultDispatcher
} from '../../src/core/pinterest/client.mjs';
import {
  NewbornCookieRouter,
  fetchRelatedModulesWithZoneA
} from '../../src/modules/newborn/cookie-router.mjs';
import {
  createMockSql,
  createMockFetchRouter,
  withMockedGlobalFetch,
  readTempFileText
} from './mock-harness.mjs';

export async function runFleetRunnerAndCliParsersTests() {
  assert.equal(DEFAULT_FLEET_WORKER_TOTAL, 20);
  const parsed = parseCliFlags(
    ['--mode=rollup', '--dry-run', '--__proto__=bad', '--', '--literal-pos'],
    { booleanFlags: ['dry-run'] }
  );
  assert.equal(Object.getPrototypeOf(parsed.flags), null);
  assert.equal(parsed.flags.mode, 'rollup');
  assert.equal(parsed.flags['dry-run'], true);
  assert.equal('__proto__' in parsed.flags, false);
  assert.deepEqual(parsed.positionals, ['--literal-pos']);

  // writeGitHubOutput handles \r\n safely with random heredoc delimiter
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pae-gh-out-'));
  try {
    const ghOut = path.join(tmpDir, 'out.txt');
    await writeGitHubOutput('crlf_val', 'line1\r\nline2', ghOut);
    const written = await readTempFileText(ghOut);
    assert.match(written, /^crlf_val<<PAE_EOF_[a-f0-9]{16}\nline1\r\nline2\nPAE_EOF_[a-f0-9]{16}\n$/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }

  // runFleetLifecycle passes cooperative AbortSignal to taskFn
  let sawSignal = null;
  await runFleetLifecycle(
    'fleet-signal-test',
    async ({ signal }) => {
      sawSignal = signal;
      return 'ok';
    },
    {
      requireDb: false,
      loadEnv: false,
      lease: { stop: async () => {} },
      registerSignalHandlers: false
    }
  );
  assert.ok(sawSignal instanceof AbortSignal);
  assert.equal(sawSignal.aborted, false);

  // refreshRollingWindowGainsBatch paginates by keyset cursor
  const executedPages = [];
  const keysetSql = createMockSql((q, values) => {
    executedPages.push({ q, values });
    if (/SELECT pin_id[\s\S]*FROM universal_master_pins/i.test(q)) {
      const cursor = values[0];
      if (cursor === '') return [{ pin_id: '1001', gains_5d: 10 }, { pin_id: '1002', gains_5d: 10 }];
      if (cursor === '1002') return [{ pin_id: '1003', gains_5d: 10 }];
      return [];
    }
    return [];
  });
  const updatedCount = await refreshRollingWindowGainsBatch(keysetSql, { pageSize: 2 });
  assert.equal(updatedCount, 3);
  assert.equal(
    executedPages.filter((e) => /SELECT pin_id[\s\S]*FROM universal_master_pins/i.test(e.q)).length,
    2
  );

  const part = resolveWorkerPartition({ env: { WORKER_INDEX: '3', WORKER_TOTAL: '20' } });
  assert.equal(part.workerIndex, 3);
  assert.equal(part.workerTotal, 20);

  const mockFetch = createMockFetchRouter([
    { match: /\/activity-leases\//, status: 200, json: { ok: true } }
  ]);
  await withMockedGlobalFetch(mockFetch, async () => {
    const lease = startInstaBoxActivityLease('test-crawler', {
      apiKey: 'ib-test-key',
      machineId: 'm_test123',
      intervalMs: 60_000
    });
    await lease.ready;
    assert.equal(lease.active, true);
    await lease.stop();
    await lease.stop();
  });
  assert.equal(startInstaBoxActivityLease('noop', { apiKey: '', machineId: '' }).active, false);
  assert.ok(mockFetch.requests.some((r) => r.method === 'PUT' && r.url.includes('/activity-leases/')));
  assert.ok(mockFetch.requests.some((r) => r.method === 'DELETE' && r.url.includes('/activity-leases/')));

  assert.deepEqual(VALID_KEYWORD_FLEET_STAGES, ['dispatch', 'consolidate']);
  assert.equal(parseKeywordFleetArgs(['--stage=dispatch']).stage, 'dispatch');
  assert.throws(() => parseKeywordFleetArgs(['--stage=invalid']));

  assert.deepEqual(VALID_CREATOR_FLEET_STAGES, ['dispatch', 'consolidate']);
  assert.equal(parseCreatorFleetArgs(['--stage=consolidate']).stage, 'consolidate');

  assert.ok(VALID_NEWBORN_FLEET_MODES.includes('dispatch'));
  assert.equal(parseNewbornFleetArgs(['--mode=discovery']).mode, 'discovery');
  assert.equal(parseNewbornFleetArgs(['--mode=auto_cycle']).mode, 'discovery');
}

export async function runUndiciKeepAliveDispatcherTests() {
  assert.equal(typeof startInstaBoxActivityLease, 'function');

  let registeredDispatcher = null;
  const dispatcher = await bootstrapUndiciKeepAliveDispatcher((d) => {
    registeredDispatcher = d;
  });

  try {
    assert.ok(dispatcher, 'bootstrapUndiciKeepAliveDispatcher must return a multi-origin dispatcher');
    assert.equal(registeredDispatcher, dispatcher, 'setDefaultDispatcher callback must receive the dispatcher');
    assert.ok(dispatcher.pools instanceof Map, 'dispatcher.pools must be a Map of per-origin Undici Pools');

    const expectedLimits = {
      'https://widgets.pinterest.com': 8,
      'https://www.pinterest.com': 12,
      'https://trends.pinterest.com': 4,
      'https://api.pinterest.com': 4
    };

    for (const [origin, expectedConn] of Object.entries(expectedLimits)) {
      const pool = dispatcher.pools.get(origin);
      assert.ok(pool, `Expected Undici Pool for ${origin}`);
      assert.equal(
        dispatcher.getDispatcherForOrigin(`${origin}/resource/Test/`),
        pool,
        `getDispatcherForOrigin must return dedicated pool for ${origin}`
      );
      if (dispatcher.originLimits) {
        assert.equal(
          dispatcher.originLimits[origin],
          expectedConn,
          `Expected origin limit ${expectedConn} for ${origin}`
        );
      }
    }

    const fallbackDisp = dispatcher.getDispatcherForOrigin('https://example.com/health');
    assert.ok(fallbackDisp, 'External origins must resolve to fallback dispatcher');
    assert.notEqual(fallbackDisp, dispatcher.pools.get('https://www.pinterest.com'));
    assert.equal(typeof dispatcher.dispatch, 'function');
    assert.equal(typeof dispatcher.close, 'function');
  } finally {
    await dispatcher?.close?.();
  }
}

export async function runUndici8LiveCompatTests() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ok: true,
      path: req.url,
      resource_response: { status: 'success', data: [{ id: '123456789012345' }] }
    }));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const liveBreaker = new PinterestCircuitBreaker({ failureThreshold: 5, baseCooldownMs: 60_000 });

  try {
    globalPinterestCircuitBreaker.reset();
    globalPidgetsCircuitBreaker.reset();
    globalTrendsCircuitBreaker.reset();
    globalPinterestApiCircuitBreaker.reset();
    globalPinterestAimdController.reset();

    await runFleetLifecycle(
      'undici8-live-compat',
      async ({ dispatcher }) => {
        assert.ok(dispatcher, 'runFleetLifecycle must bootstrap real Undici dispatcher');
        assert.equal(getDefaultDispatcher(), dispatcher, 'Default dispatcher must remain active during fleet run');

        const resolvedDefault = resolveDispatcherAndFetch(`${baseUrl}/resolved-default`);
        assert.equal(typeof resolvedDefault.fetchFn, 'function');
        assert.ok(resolvedDefault.effectiveDispatcher, 'resolveDispatcherAndFetch must expose active Undici dispatcher');

        const resolvedExplicit = resolveDispatcherAndFetch(`${baseUrl}/resolved-explicit`, { dispatcher });
        assert.equal(typeof resolvedExplicit.fetchFn, 'function');
        assert.ok(resolvedExplicit.effectiveDispatcher);

        // 1. pinterestFetch over live undici@8 dispatcher
        const pfRes = await pinterestFetch(`${baseUrl}/pinterest-fetch`, {
          circuitBreaker: liveBreaker
        });
        assert.equal(pfRes.status, 200);
        const pfBody = await pfRes.json();
        assert.equal(pfBody.path, '/pinterest-fetch');

        // 2. NewbornCookieRouter.requestJson over live undici@8 dispatcher
        const router = new NewbornCookieRouter({
          rawCookie: '',
          discoveryBreaker: liveBreaker
        });
        const routerRes = await router.requestJson(`${baseUrl}/router-json`, {
          endpointKey: 'pin_resource'
        });
        assert.equal(routerRes.ok, true);
        assert.equal(routerRes.status, 200);
        assert.equal(routerRes.data?.path, '/router-json');

        // 3. fetchRelatedModulesWithZoneA over live undici@8 dispatcher
        const relatedRes = await fetchRelatedModulesWithZoneA(`${baseUrl}/related-zone-a`, {
          rawCookie: '',
          circuitBreaker: liveBreaker
        });
        assert.equal(relatedRes.ok, true);
        assert.equal(relatedRes.status, 200);
        assert.equal(relatedRes.data?.path, '/related-zone-a');

        // 4. cluster-intelligence fetchWithRetry over live undici@8 dispatcher (both default & explicit)
        const retryResDefault = await fetchWithRetry(`${baseUrl}/cluster-retry-default`, {}, 1, {
          circuitBreaker: liveBreaker,
          sleepImpl: async () => {}
        });
        assert.equal(retryResDefault?.path, '/cluster-retry-default');

        const retryResExplicit = await fetchWithRetry(`${baseUrl}/cluster-retry-explicit`, {}, 1, {
          circuitBreaker: liveBreaker,
          dispatcher,
          sleepImpl: async () => {}
        });
        assert.equal(retryResExplicit?.path, '/cluster-retry-explicit');
      },
      {
        requireDb: false,
        loadEnv: false,
        setDefaultDispatcher,
        lease: { stop: async () => {} },
        registerSignalHandlers: false,
        skipStartupJitter: true
      }
    );

    assert.equal(getDefaultDispatcher(), null, 'runFleetLifecycle teardown must clear getDefaultDispatcher() back to null');
  } finally {
    setDefaultDispatcher(null);
    await new Promise((resolve) => server.close(() => resolve()));
    globalPinterestCircuitBreaker.reset();
    globalPidgetsCircuitBreaker.reset();
    globalTrendsCircuitBreaker.reset();
    globalPinterestApiCircuitBreaker.reset();
    globalPinterestAimdController.reset();
  }
}

/**
 * tests/helpers/t01-db-helpers-jsonb-tests.mjs
 *
 * Suite 01: DB client read-only narrowing, savepoints, SQL guards, TtlSingleflightCache, and OID 3802 JSONB tests.
 */

import assert from 'node:assert/strict';
import {
  createSqlClient,
  jsonbParam,
  isTransientPgConnectionError,
  isStatementTimeoutError,
  runInTx,
  runInSavepoint,
  withDbRetry
} from '../../src/db/client.mjs';
import { isReadOnlyQuery } from '../../src/db/sql-readonly.mjs';
import { attachTransactionBridge } from '../../src/db/tx-bridge.mjs';
import {
  assertSafeTableAlias,
  assertSafeSqlColumn,
  ACTIVE_CAMPAIGN_FOLDER_FILTER_SQL,
  activeCampaignFolderFilterSql,
  activeCreatorFolderFilterSql,
  activeSerpCampaignFilterSql,
  activeNewbornCampaignFilterSql,
  activeVelocityCampaignFilterSql,
  shardModSql
} from '../../src/lib/sql-guards.mjs';
import { TtlSingleflightCache } from '../../src/lib/ttl-cache.mjs';
import { sanitizeForJsonb, Semaphore } from '../../src/utils.mjs';
import { startServer, resolveDefaultListenHost } from '../../src/server.mjs';
import { TEST_API_KEY, TEST_SHIELD_PIN, createMockSql } from './mock-harness.mjs';

export async function runDbHelpersGuardsCacheTests() {
  // Benign read queries (including identifiers containing cluster/refresh/lock/call)
  assert.equal(isReadOnlyQuery('SELECT cluster_id, refresh_token, lock_key, call_count FROM my_table'), true);
  assert.equal(isReadOnlyQuery('WITH cte AS (SELECT id FROM pins) SELECT * FROM cte'), true);
  // Mutating / session-mutating functions & DDL/DML blocked
  assert.equal(isReadOnlyQuery("SELECT set_config('role', 'postgres', false)"), false);
  assert.equal(isReadOnlyQuery("SELECT pg_notify('ch', 'payload')"), false);
  assert.equal(isReadOnlyQuery('WITH del AS (DELETE FROM pins RETURNING id) SELECT * FROM del'), false);
  assert.equal(isReadOnlyQuery('CLUSTER my_table USING my_idx'), false);
  assert.equal(isReadOnlyQuery('REFRESH MATERIALIZED VIEW mv_test'), false);
  assert.equal(isReadOnlyQuery('LOCK TABLE pins IN ACCESS EXCLUSIVE MODE'), false);
  assert.equal(isReadOnlyQuery('CALL my_proc()'), false);

  assert.equal(isTransientPgConnectionError({ code: '57P01' }), true);
  assert.equal(isStatementTimeoutError({ code: '57014' }), true);
  const jitterClient = createSqlClient('postgres://127.0.0.1:5432/pae_test', { max: 1, max_lifetime: 300 });
  const jittered = jitterClient.options.max_lifetime();
  assert.ok(jittered >= 200 && jittered <= 400);
  await jitterClient.end({ timeout: 0 });

  const mockSql = createMockSql(() => [{ ok: true }]);
  attachTransactionBridge(mockSql);
  const txOut = await runInTx(mockSql, async (tx) => {
    const spVal = await runInSavepoint(tx, 'test_sp', async (spTx) => {
      await spTx`SELECT 1;`;
      return 'saved';
    });
    return spVal;
  });
  assert.equal(txOut, 'saved');
  assert.ok(mockSql.calls.some((c) => c.sql.includes('SAVEPOINT test_sp')));
  assert.ok(mockSql.calls.some((c) => c.sql.includes('RELEASE SAVEPOINT test_sp')));

  let attempts = 0;
  const retried = await withDbRetry(async () => {
    attempts++;
    if (attempts === 1) {
      const e = new Error('connection reset');
      e.code = 'ECONNRESET';
      throw e;
    }
    return 'recovered';
  }, { retries: 2, baseDelayMs: 1 });
  assert.equal(retried, 'recovered');
  assert.equal(attempts, 2);

  // SQL guards
  assert.equal(assertSafeTableAlias('kf'), 'kf');
  assert.throws(() => assertSafeTableAlias('kf; DROP TABLE x'), TypeError);
  assert.equal(assertSafeSqlColumn('p.pin_id'), 'p.pin_id');
  assert.throws(() => assertSafeSqlColumn('pin_id; --'), TypeError);
  assert.match(ACTIVE_CAMPAIGN_FOLDER_FILTER_SQL('kf'), /COALESCE\(kf\.serp_crawl_enabled, TRUE\) = TRUE/);
  assert.match(ACTIVE_CAMPAIGN_FOLDER_FILTER_SQL('kf'), /COALESCE\(kf\.newborn_crawl_enabled, TRUE\) = TRUE/);
  assert.match(ACTIVE_CAMPAIGN_FOLDER_FILTER_SQL('kf'), /COALESCE\(kf\.velocity_tracking_enabled, TRUE\) = TRUE/);
  assert.equal(ACTIVE_CAMPAIGN_FOLDER_FILTER_SQL('kf').includes('metadata'), false);
  assert.match(String(activeCreatorFolderFilterSql(null, 'kf')), /COALESCE\(kf\.serp_crawl_enabled, TRUE\) = TRUE/);
  assert.equal(String(activeCreatorFolderFilterSql(null, 'kf')).includes('metadata'), false);
  assert.throws(() => activeSerpCampaignFilterSql(mockSql, 'kf; DROP TABLE x'), TypeError);
  assert.throws(() => activeNewbornCampaignFilterSql(mockSql, 'kf; DROP TABLE x'), TypeError);
  assert.throws(() => activeVelocityCampaignFilterSql(mockSql, 'kf; DROP TABLE x'), TypeError);
  assert.ok(activeCampaignFolderFilterSql(mockSql, 'kf'));
  assert.ok(activeCreatorFolderFilterSql(mockSql, 'kf'));
  assert.ok(activeSerpCampaignFilterSql(mockSql, 'f'));
  assert.ok(activeNewbornCampaignFilterSql(mockSql, 'f'));
  assert.ok(activeVelocityCampaignFilterSql(mockSql, 'f'));
  assert.match(String(activeSerpCampaignFilterSql(null, 'f')), /COALESCE\(f\.serp_crawl_enabled, TRUE\) = TRUE/);
  assert.match(String(activeNewbornCampaignFilterSql(null, 'f')), /COALESCE\(f\.newborn_crawl_enabled, TRUE\) = TRUE/);
  assert.match(String(activeVelocityCampaignFilterSql(null, 'f')), /COALESCE\(f\.velocity_tracking_enabled, TRUE\) = TRUE/);
  assert.ok(shardModSql(mockSql, 'p.pin_id', 3, 20));
  assert.ok(shardModSql(mockSql, 'p.pin_id', 0, 1));

  // DAG-safe sanitizeForJsonb preserves shared refs, strips lone surrogates & breaks true cycles
  const shared = { label: 'ok\uD800bad\uDC00end' };
  const cleanDag = sanitizeForJsonb({ a: shared, b: shared });
  assert.equal(cleanDag.a.label, 'okbadend');
  assert.equal(cleanDag.b.label, 'okbadend');
  const cyclic = { name: 'root' };
  cyclic.self = cyclic;
  const cleanCyclic = sanitizeForJsonb(cyclic);
  assert.equal(cleanCyclic.self, '[Circular]');

  // Semaphore clamps <= 0 to 1
  const sem = new Semaphore(0);
  assert.equal(await sem.run(async () => 42), 42);

  // TtlSingleflightCache coalescing + forceRefresh epoch isolation
  const cache = new TtlSingleflightCache({ maxEntries: 10, defaultTtlMs: 5000 });
  let fetches = 0;
  const [a, b] = await Promise.all([
    cache.getOrFetch('k1', async () => { fetches++; return 'v1'; }),
    cache.getOrFetch('k1', async () => { fetches++; return 'v1'; })
  ]);
  assert.equal(a, 'v1');
  assert.equal(b, 'v1');
  assert.equal(fetches, 1);

  let resolveSlow;
  const slowPromise = cache.getOrFetch('k2', () => new Promise((r) => { resolveSlow = r; }));
  const fastResult = await cache.getOrFetch('k2', async () => 'fresh-value', { forceRefresh: true });
  assert.equal(fastResult, 'fresh-value');
  resolveSlow('stale-value');
  await slowPromise;
  assert.equal(cache.get('k2'), 'fresh-value', 'Stale pre-forceRefresh flight must not clobber fresh entry');

  // Item 2: resolveDefaultListenHost 24/7 VPS loopback hardening (0.0.0.0 ONLY with explicit HOST or production INSTABOX_MACHINE_ID)
  assert.equal(
    resolveDefaultListenHost(
      undefined,
      { NODE_ENV: 'production', INSTABOX_MACHINE_ID: 'm_agq2t32m5xv5joj67rqoze5h4u' },
      { procEnv: {} }
    ),
    '0.0.0.0'
  );
  // Dedicated 24/7 VPS production without INSTABOX_MACHINE_ID or HOST binds strictly 127.0.0.1 (zero /data/app/.git filesystem heuristic)
  assert.equal(
    resolveDefaultListenHost(
      undefined,
      {},
      { procEnv: { NODE_ENV: 'production' } }
    ),
    '127.0.0.1'
  );
  assert.equal(
    resolveDefaultListenHost(
      undefined,
      { NODE_ENV: 'production', INSTABOX_MACHINE_ID: '   ' },
      { procEnv: {} }
    ),
    '127.0.0.1'
  );
  assert.equal(
    resolveDefaultListenHost(
      undefined,
      { NODE_ENV: 'development', INSTABOX_MACHINE_ID: 'm_agq2t32m5xv5joj67rqoze5h4u' },
      { procEnv: {} }
    ),
    '127.0.0.1'
  );
  assert.equal(
    resolveDefaultListenHost(
      undefined,
      { NODE_ENV: 'test', INSTABOX_MACHINE_ID: 'm_agq2t32m5xv5joj67rqoze5h4u' },
      { procEnv: {} }
    ),
    '127.0.0.1'
  );
  assert.equal(
    resolveDefaultListenHost(
      undefined,
      { NODE_ENV: 'production', INSTABOX_MACHINE_ID: '' },
      { procEnv: {} }
    ),
    '127.0.0.1'
  );
  assert.equal(
    resolveDefaultListenHost(
      undefined,
      { NODE_ENV: 'production', HOST: '0.0.0.0' },
      { procEnv: {} }
    ),
    '0.0.0.0'
  );
  assert.equal(
    resolveDefaultListenHost(
      undefined,
      { NODE_ENV: 'production', HOST: '127.0.0.1', INSTABOX_MACHINE_ID: 'm_agq2t32m5xv5joj67rqoze5h4u' },
      { procEnv: {} }
    ),
    '127.0.0.1'
  );
  assert.equal(
    resolveDefaultListenHost(
      '127.0.0.1',
      { NODE_ENV: 'production', INSTABOX_MACHINE_ID: 'm_agq2t32m5xv5joj67rqoze5h4u' },
      { procEnv: {} }
    ),
    '127.0.0.1'
  );

  // startServer fails closed in production without DATABASE_URL and defaults host to 127.0.0.1 on VPS vs 0.0.0.0 on InstaBox
  await assert.rejects(
    () => startServer(0, '127.0.0.1', { NODE_ENV: 'production', DATABASE_URL: '' }),
    /DATABASE_URL is not configured/i
  );
  const prevHostEnv = process.env.HOST;
  delete process.env.HOST;
  let prodDefaultHostServer = null;
  let instaboxProdHostServer = null;
  try {
    prodDefaultHostServer = await startServer(0, undefined, {
      NODE_ENV: 'production',
      ENVIRONMENT: 'production',
      INSTABOX_MACHINE_ID: '',
      API_SECRET_KEY: TEST_API_KEY,
      SHIELD_PIN: TEST_SHIELD_PIN,
      DATABASE_URL: '',
      SQL_CLIENT: createMockSql(() => [])
    });
    const prodAddr = prodDefaultHostServer.address();
    assert.equal(prodAddr?.address, '127.0.0.1', 'startServer must default host to 127.0.0.1 on dedicated VPS in production');
    assert.ok(prodAddr?.port > 0, 'startServer must bind an ephemeral loopback port');

    instaboxProdHostServer = await startServer(0, undefined, {
      NODE_ENV: 'production',
      ENVIRONMENT: 'production',
      INSTABOX_MACHINE_ID: 'm_agq2t32m5xv5joj67rqoze5h4u',
      API_SECRET_KEY: TEST_API_KEY,
      SHIELD_PIN: TEST_SHIELD_PIN,
      DATABASE_URL: '',
      SQL_CLIENT: createMockSql(() => [])
    });
    const instaboxAddr = instaboxProdHostServer.address();
    assert.equal(instaboxAddr?.address, '0.0.0.0', 'startServer must bind 0.0.0.0 on InstaBox in production');
    assert.ok(instaboxAddr?.port > 0, 'startServer must bind an ephemeral InstaBox port');
  } finally {
    if (prevHostEnv !== undefined) process.env.HOST = prevHostEnv;
    if (prodDefaultHostServer?.fastify) await prodDefaultHostServer.fastify.close();
    if (instaboxProdHostServer?.fastify) await instaboxProdHostServer.fastify.close();
  }
}

export async function runTypedJsonbParamTests() {
  const client = createSqlClient('postgres://127.0.0.1:5432/pae_test', { max: 1 });
  try {
    assert.equal(client.options?.types?.json?.to, 3802);
    assert.equal(typeof client.json, 'function');
    assert.equal(typeof client.noRetry.json, 'function');

    // Null and undefined return null directly
    assert.equal(jsonbParam(client, null), null);
    assert.equal(jsonbParam(client, undefined), null);

    // Strips \u0000 and lone UTF-16 surrogates, then delegates to sql.json(clean)
    const sanitizedParam = jsonbParam(client, {
      title: 'ok\u0000\uD800bad\uDC00end',
      nested: ['a\u0000b']
    });
    assert.equal(sanitizedParam.type, 3802);
    assert.deepEqual(sanitizedParam.value, { title: 'okbadend', nested: ['ab'] });

    // Preserves exact string literals ("true", "null", "12345", "900000000000000001") without collapse
    for (const oid of [114, 3802]) {
      const serialize = client.options?.serializers?.[oid];
      const parse = client.options?.parsers?.[oid];
      assert.equal(typeof serialize, 'function', `Expected JSON serializer registered for OID ${oid}`);
      assert.equal(typeof parse, 'function', `Expected JSON parser registered for OID ${oid}`);

      for (const strVal of ['true', 'null', '12345', '900000000000000001']) {
        const bound = jsonbParam(client, strVal);
        assert.equal(bound.type, 3802);
        assert.equal(bound.value, strVal);
        const wire = serialize(bound.value);
        assert.equal(wire, JSON.stringify(strVal), `OID ${oid} must preserve ${strVal} as JSON string`);
        const decoded = parse(wire);
        assert.equal(typeof decoded, 'string');
        assert.equal(decoded, strVal);
      }

      assert.equal(serialize([{ pin_id: '1' }]), '[{"pin_id":"1"}]');
      assert.equal(serialize({ a: 1 }), '{"a":1}');
      assert.deepEqual(parse({ alreadyParsed: true }), { alreadyParsed: true });
    }

    // Proxy binding for sql.noRetry.json and custom target.json `this` binding
    const noRetryParam = jsonbParam(client.noRetry, '900000000000000001');
    assert.equal(noRetryParam.type, 3802);
    assert.equal(noRetryParam.value, '900000000000000001');

    const fakeBase = Object.assign(() => Promise.resolve([]), {
      tag: 'bound-target',
      json(v) {
        return { owner: this.tag, value: v };
      }
    });
    const bridged = attachTransactionBridge(fakeBase);
    assert.deepEqual(bridged.json({ ok: 1 }), { owner: 'bound-target', value: { ok: 1 } });
    assert.deepEqual(bridged.noRetry.json({ ok: 2 }), { owner: 'bound-target', value: { ok: 2 } });

    // Falls back to JSON.stringify(clean) when sql.json is absent, and returns OID-3802 Oid3802Param box on mock sql.json
    assert.equal(jsonbParam(null, { k: 'v\u00001' }), '{"k":"v1"}');
    assert.equal(jsonbParam({}, 'true'), '"true"');
    assert.equal(jsonbParam({}, '900000000000000001'), '"900000000000000001"');
    const mockSqlForJson = createMockSql();
    const mockParam = jsonbParam(mockSqlForJson, { k: 'v\u00002' });
    assert.equal(mockParam.oid, 3802);
    assert.equal(mockParam.serialized, '{"k":"v2"}');
    assert.deepEqual(mockParam.raw, { k: 'v2' });
    assert.equal(mockParam.ownerClient, mockSqlForJson);
  } finally {
    await client.end({ timeout: 0 });
  }
}

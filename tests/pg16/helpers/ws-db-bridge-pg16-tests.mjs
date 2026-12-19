/**
 * tests/pg16/helpers/ws-db-bridge-pg16-tests.mjs
 *
 * Real PostgreSQL 16 End-to-End Proof for the Zero-Dependency RFC 6455 WebSocket DB Bridge:
 *   postgres.js pool -> loopback client tunnel -> HTTP 101 WS bridge -> real PostgreSQL 16
 * Verifies:
 *   1. 8-byte PG SSL wire handshake probe over the live loopback WS tunnel.
 *   2. 16 concurrent pooled SQL queries across 4 active bridge sockets + `/api/health`
 *      `active_db_bridge_sockets >= 1` & `seconds_since_last_request === 0` double-lock.
 *   3. 2 MiB (`2 * 1024 * 1024` bytes) parameter payload streamed end-to-end through 32 KiB
 *      RFC 6455 binary frames with exact `octet_length` and `md5` parity on PG16 (zero DDL).
 *   4. Clean pool + tunnel + server teardown with `active_db_bridge_sockets === 0`.
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { createSqlClient } from '../../../src/db/client.mjs';
import { createFastifyApp } from '../../../src/server.mjs';
import {
  probePgWireHandshake,
  createDbWsTunnelServer
} from '../../../scripts/lib/db-ws-tunnel-client.mjs';

const BRIDGE_PG16_API_KEY = 'pae-pg16-ws-bridge-test-key-90210';
const BRIDGE_PG16_PIN = '739152';

function rewriteDsnToLoopbackPort(rawDsn, port) {
  const parsed = new URL(rawDsn);
  parsed.hostname = '127.0.0.1';
  parsed.port = String(port);
  return parsed.toString();
}

export async function runWsDbBridgePg16Tests(sql, databaseUrl) {
  let clockMs = 1_760_000_000_000;
  // Prevent app.close() from terminating the shared PG16 integration pool used by subsequent suites.
  const nonClosingSql = new Proxy(sql, {
    get(target, prop, receiver) {
      if (prop === 'end') return async () => {};
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    }
  });
  const app = createFastifyApp({
    NODE_ENV: 'test',
    ENVIRONMENT: 'test',
    DATABASE_URL: databaseUrl,
    SQL_CLIENT: nonClosingSql,
    API_SECRET_KEY: BRIDGE_PG16_API_KEY,
    SHIELD_PIN: BRIDGE_PG16_PIN,
    ACTIVITY_NOW_FN: () => clockMs
  });

  let tunnel = null;
  let tunneledSql = null;
  try {
    await app.listen({ host: '127.0.0.1', port: 0 });
    const appPort = app.server.address().port;

    tunnel = await createDbWsTunnelServer({
      host: '127.0.0.1',
      port: 0,
      appPublicUrl: `http://127.0.0.1:${appPort}`,
      apiSecretKey: BRIDGE_PG16_API_KEY
    });

    // 1. 8-byte PG SSL wire handshake over live WS bridge -> real PG16
    assert.equal(
      await probePgWireHandshake('127.0.0.1', tunnel.port, 5_000),
      true,
      'Live loopback WS tunnel must complete 8-byte PG16 SSL wire handshake'
    );

    // 2. Concurrent pooled queries across 4 bridge sockets + health double-lock
    const tunneledDsn = rewriteDsnToLoopbackPort(databaseUrl, tunnel.port);
    tunneledSql = createSqlClient(tunneledDsn, {
      max: 4,
      applicationName: 'pae-ws-bridge-pg16'
    });

    const concurrent = await Promise.all(
      Array.from({ length: 16 }, (_, idx) => tunneledSql`SELECT ${idx + 1}::int AS n, current_database() AS db_name`)
    );
    assert.equal(concurrent.length, 16);
    assert.deepEqual(
      concurrent.map((rows) => Number(rows[0].n)),
      Array.from({ length: 16 }, (_, idx) => idx + 1)
    );

    // Advance fake clock by +300s while pooled bridge sockets remain open -> idle MUST stay 0!
    clockMs += 300_000;
    const authHealth = (await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { 'x-api-key': BRIDGE_PG16_API_KEY }
    })).json();
    const loopHealth = (await app.inject({
      method: 'GET',
      url: '/api/health',
      remoteAddress: '127.0.0.1'
    })).json();
    assert.ok(authHealth.active_db_bridge_sockets >= 1, 'Pooled PG16 connections must register active_db_bridge_sockets >= 1');
    assert.equal(authHealth.seconds_since_last_request, 0, 'Active bridge sockets must lock seconds_since_last_request to 0');
    assert.equal(loopHealth.active_db_bridge_sockets, authHealth.active_db_bridge_sockets);
    assert.equal(loopHealth.seconds_since_last_request, 0);

    // 3. 2 MiB batch payload streamed end-to-end through 32 KiB WS frames -> PG16
    const targetBytes = 2 * 1024 * 1024;
    const payload2MiB = 'PAE_WS_BRIDGE_2MIB_BLOCK_0123456789ABCDEF'.repeat(Math.ceil(targetBytes / 41)).slice(0, targetBytes);
    const expectedMd5 = createHash('md5').update(payload2MiB, 'utf8').digest('hex');

    const [bigRow] = await tunneledSql`
      SELECT octet_length(${payload2MiB}::text)::int AS byte_len,
             md5(${payload2MiB}::text) AS payload_md5
    `;
    assert.equal(Number(bigRow.byte_len), targetBytes, 'PG16 must receive exact 2 MiB payload via 32 KiB WS frames');
    assert.equal(bigRow.payload_md5, expectedMd5, 'PG16 MD5 digest of 2 MiB payload must match byte-for-byte');

    // 4. Clean teardown releases all bridge sockets back to 0
    await tunneledSql.end({ timeout: 5 });
    tunneledSql = null;
    await tunnel.close();
    tunnel = null;

    await new Promise((r) => setTimeout(r, 50));
    const afterHealth = (await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { 'x-api-key': BRIDGE_PG16_API_KEY }
    })).json();
    assert.equal(afterHealth.active_db_bridge_sockets, 0, 'Closed tunnel must release all bridge sockets to 0');
  } finally {
    if (tunneledSql) await tunneledSql.end({ timeout: 2 }).catch(() => {});
    if (tunnel) await tunnel.close().catch(() => {});
    await app.close();
  }
}

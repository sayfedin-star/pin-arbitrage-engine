/**
 * tests/pg16/helpers/jsonb-tx-lock-tests.mjs
 *
 * Extracted PG16 integration tests Part 3:
 * Typed OID 3802 JSONB bindings via jsonbParam, PG16 error propagation on
 * cookie resolution, runInTx/runInSavepoint partial rollback, and advisory lock contention.
 */

import assert from 'node:assert/strict';

import { createSqlClient, runInTx, runInSavepoint, jsonbParam } from '../../../src/db/client.mjs';
import { resolveWorkspaceRawCookie, resolveActivePinterestCookie } from '../../../src/modules/workspaces/context.mjs';

export async function runPg16JsonbAndCookieErrorTests(sql) {
  assert.equal(jsonbParam(sql, null), null);
  assert.equal(jsonbParam(sql, undefined), null);

  const probeObj = {
    boolStr: 'true',
    nullStr: 'null',
    bigPinId: '900000000000000001',
    cleaned: 'hello\u0000world'
  };

  const [probe] = await sql`
    SELECT
      obj_val,
      jsonb_typeof(obj_val) AS obj_type,
      jsonb_typeof(obj_val->'boolStr') AS bool_str_type,
      jsonb_typeof(obj_val->'nullStr') AS null_str_type,
      jsonb_typeof(obj_val->'bigPinId') AS big_pin_type,
      obj_val->>'boolStr' AS bool_str_val,
      obj_val->>'nullStr' AS null_str_val,
      obj_val->>'bigPinId' AS big_pin_val,
      obj_val->>'cleaned' AS cleaned_val,
      jsonb_typeof(s_true) AS s_true_type,
      s_true AS s_true_val,
      jsonb_typeof(s_null) AS s_null_type,
      s_null AS s_null_val,
      jsonb_typeof(s_pin) AS s_pin_type,
      s_pin AS s_pin_val,
      s_nul AS s_nul_val
    FROM (
      SELECT
        ${jsonbParam(sql, probeObj)} AS obj_val,
        ${jsonbParam(sql, 'true')} AS s_true,
        ${jsonbParam(sql, 'null')} AS s_null,
        ${jsonbParam(sql, '900000000000000001')} AS s_pin,
        ${jsonbParam(sql, 'abc\u0000def')} AS s_nul
    ) AS t;
  `;

  assert.equal(probe.obj_type, 'object');
  assert.deepEqual(probe.obj_val, {
    boolStr: 'true',
    nullStr: 'null',
    bigPinId: '900000000000000001',
    cleaned: 'helloworld'
  });
  assert.equal(probe.bool_str_type, 'string');
  assert.equal(probe.null_str_type, 'string');
  assert.equal(probe.big_pin_type, 'string');
  assert.equal(probe.bool_str_val, 'true');
  assert.equal(probe.null_str_val, 'null');
  assert.equal(probe.big_pin_val, '900000000000000001');
  assert.equal(probe.cleaned_val, 'helloworld');

  assert.equal(probe.s_true_type, 'string', 'Scalar "true" must remain a JSONB string');
  assert.equal(probe.s_true_val, 'true');
  assert.equal(probe.s_null_type, 'string', 'Scalar "null" must remain a JSONB string');
  assert.equal(probe.s_null_val, 'null');
  assert.equal(probe.s_pin_type, 'string', 'Scalar "900000000000000001" must remain a JSONB string');
  assert.equal(probe.s_pin_val, '900000000000000001');
  assert.equal(probe.s_nul_val, 'abcdef', 'NUL byte must be stripped before PG16 JSONB bind');

  // Verify resolveWorkspaceRawCookie & resolveActivePinterestCookie rethrow real PG16 errors without WS1 env/runtime fallback
  await runInTx(sql, async (tx) => {
    await tx`SET LOCAL search_path = pg_temp;`;
    let rawThrewInside = false;
    await assert.rejects(
      () => runInSavepoint(tx, 'raw_cookie_pg_err', async (spTx) => {
        try {
          await resolveWorkspaceRawCookie(spTx, 1);
        } catch (err) {
          rawThrewInside = String(err?.code || '') === '42P01';
          throw err;
        }
      }),
      (err) => String(err?.code || '') === '42P01'
    );
    assert.equal(rawThrewInside, true, 'resolveWorkspaceRawCookie must rethrow real PG16 error');

    let activeThrewInside = false;
    await assert.rejects(
      () => runInSavepoint(tx, 'active_cookie_pg_err', async (spTx) => {
        try {
          await resolveActivePinterestCookie(spTx, {
            workspaceId: 1,
            env: { PINTEREST_COOKIE: '_pinterest_sess=forbiddenEnvFallback; _auth=1' },
            runtimeCookie: '_pinterest_sess=forbiddenRuntimeFallback; _auth=1'
          });
        } catch (err) {
          activeThrewInside = String(err?.code || '') === '42P01';
          throw err;
        }
      }),
      (err) => String(err?.code || '') === '42P01'
    );
    assert.equal(activeThrewInside, true, 'resolveActivePinterestCookie must rethrow PG16 error without WS1 env/runtime fallback');
  });
}

export async function runPg16TxSavepointAndLockTests(sql, databaseUrl) {
  await runInTx(sql, async (tx) => {
    await tx`CREATE TEMP TABLE IF NOT EXISTS _pg16_sp_test (id int primary key) ON COMMIT DROP;`;
    await tx`INSERT INTO _pg16_sp_test VALUES (1);`;
    await assert.rejects(
      () => runInSavepoint(tx, 'rollback_me', async (spTx) => {
        await spTx`INSERT INTO _pg16_sp_test VALUES (2);`;
        throw new Error('intentional_rollback');
      }),
      /intentional_rollback/
    );
    const rows = await tx`SELECT id FROM _pg16_sp_test ORDER BY id;`;
    assert.deepEqual(rows.map((r) => Number(r.id)), [1]);
  });

  const lockKey = 706165999;
  const sql2 = createSqlClient(databaseUrl, { max: 1, applicationName: 'pae-pg16-lock-peer' });
  try {
    await runInTx(sql, async (tx) => {
      const [acquired] = await tx`SELECT pg_try_advisory_xact_lock(${lockKey}) AS ok;`;
      assert.equal(acquired.ok, true);
      const [contended] = await sql2`SELECT pg_try_advisory_lock(${lockKey}) AS ok;`;
      assert.equal(contended.ok, false);
    });
  } finally {
    await sql2.end({ timeout: 3 });
  }

  // Phase 1.6 P1-2: Prove real PG16 planner uses partial indexes idx_ump_image_signature and idx_ump_clean_domain
  // ONLY when queries include the matching `IS NOT NULL AND <> ''` partial-index predicates.
  const collectIndexNames = (planNode, acc = []) => {
    if (!planNode || typeof planNode !== 'object') return acc;
    if (planNode['Index Name']) acc.push(planNode['Index Name']);
    if (Array.isArray(planNode.Plans)) {
      for (const child of planNode.Plans) collectIndexNames(child, acc);
    }
    return acc;
  };

  const extractPlanRoot = (row) => {
    const raw = row?.['QUERY PLAN'];
    const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(arr) ? arr[0]?.Plan : null;
  };

  await runInTx(sql, async (tx) => {
    await tx`SET LOCAL enable_seqscan = off;`;
    const sampleSigs = [{ image_signature: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4' }];
    const sampleDomains = [{ clean_domain: 'example.com' }];

    const [sigWithPred] = await tx`
      EXPLAIN (FORMAT JSON)
      SELECT DISTINCT ON (g.image_signature) g.image_signature, ump.pin_id
      FROM jsonb_to_recordset(${jsonbParam(tx, sampleSigs)}) AS g(image_signature text)
      JOIN universal_master_pins ump
        ON ump.image_signature = g.image_signature
       AND ump.image_signature IS NOT NULL
       AND ump.image_signature <> '';
    `;
    const sigWithIndexes = collectIndexNames(extractPlanRoot(sigWithPred));
    assert.ok(
      sigWithIndexes.includes('idx_ump_image_signature'),
      `PG16 must use idx_ump_image_signature on jsonb_to_recordset JOIN with partial predicate; got [${sigWithIndexes.join(', ')}]`
    );

    const [sigWithoutPred] = await tx`
      EXPLAIN (FORMAT JSON)
      SELECT DISTINCT ON (g.image_signature) g.image_signature, ump.pin_id
      FROM jsonb_to_recordset(${jsonbParam(tx, sampleSigs)}) AS g(image_signature text)
      JOIN universal_master_pins ump
        ON ump.image_signature = g.image_signature;
    `;
    const sigWithoutIndexes = collectIndexNames(extractPlanRoot(sigWithoutPred));
    assert.equal(
      sigWithoutIndexes.includes('idx_ump_image_signature'),
      true,
      `007 simplifies idx_ump_image_signature to WHERE image_signature IS NOT NULL so equality JOIN uses idx_ump_image_signature; got [${sigWithoutIndexes.join(', ')}]`
    );

    const [domWithPred] = await tx`
      EXPLAIN (FORMAT JSON)
      SELECT d.clean_domain, ump.pin_id
      FROM jsonb_to_recordset(${jsonbParam(tx, sampleDomains)}) AS d(clean_domain text)
      JOIN universal_master_pins ump
        ON ump.clean_domain = d.clean_domain
       AND ump.clean_domain IS NOT NULL
       AND ump.clean_domain <> '';
    `;
    const domWithIndexes = collectIndexNames(extractPlanRoot(domWithPred));
    assert.ok(
      domWithIndexes.includes('idx_ump_clean_domain'),
      `PG16 must use idx_ump_clean_domain on JOIN with partial predicate; got [${domWithIndexes.join(', ')}]`
    );

    const [domWithoutPred] = await tx`
      EXPLAIN (FORMAT JSON)
      SELECT d.clean_domain, ump.pin_id
      FROM jsonb_to_recordset(${jsonbParam(tx, sampleDomains)}) AS d(clean_domain text)
      JOIN universal_master_pins ump
        ON ump.clean_domain = d.clean_domain;
    `;
    const domWithoutIndexes = collectIndexNames(extractPlanRoot(domWithoutPred));
    assert.equal(
      domWithoutIndexes.includes('idx_ump_clean_domain'),
      false,
      'Without partial predicate, PG16 cannot prove JOIN excludes empty string for idx_ump_clean_domain'
    );
  });
}

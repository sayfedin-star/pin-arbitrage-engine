/**
 * tests/pg16/helpers/mig017-pr13-phase1b-work-batches-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Verification Suite for PR-13 Migration 017 (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  (1) `--force` double migration replay idempotency (`17` canonical migrations `001..017`, `46` base tables,
 *      `0` matviews/views, `4` functions, `4` triggers), 4 obsolete `% 20` indexes dropped & 2 preserved.
 *  (2) `phase1b_work_batches` catalog telemetry (`relpersistence = 'p'` LOGGED, `fillfactor = 70`, heap & TOAST
 *      `0.05`/`10` autovacuum `reloptions`), `ON DELETE CASCADE` on workspace deletion, `23514` SAVEPOINT CHECK
 *      enforcement across all 9 constraint bounds, and `23505` UNIQUE enforcement on `(run_key, batch_no)`.
 *  (3) 2-connection (`sql` + `sql2`) concurrent `FOR UPDATE SKIP LOCKED` zero-duplicate claiming, row-lock skip,
 *      expired-lease recovery, `attempt_count < 3` & `requeue_count < 10` bounds, cross-worker 429 tail requeue
 *      (non-penalized `attempt_count`, `requeue_count + 1`, lease-fenced), unconditional `consolidate` cleanup,
 *      and Class A `24h` retention (`dryRun === live`).
 *  (4) Post-`ANALYZE` (`SET LOCAL jit = off`, >= 250 batches) warmed `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF,
 *      FORMAT JSON)` via `runWarmedExplain` proving `Index Scan using idx_p1b_wb_claimable` + `LockRows` with
 *      `0` `Sort` nodes on `claimNextPhase1BWorkBatchForTest`'s exact claim query.
 */

import assert from 'node:assert/strict';

import { createSqlClient, runInSavepoint } from '../../../src/db/client.mjs';
import { CANONICAL_V6_MIGRATIONS } from '../../../scripts/lib/migrate-cleanup.mjs';
import { runMigrations } from '../../../scripts/migrate.mjs';
import {
  cleanupPhase1BWorkBatchesForRun,
  claimNextPhase1BWorkBatchForTest,
  completePhase1BWorkBatchForTest,
  requeuePhase1BWorkBatchForTest,
  failPhase1BWorkBatchForTest
} from '../../../scripts/lib/phase1b-work-batches.mjs';
import { runTelemetryRetentionPruner } from '../../../src/modules/system/retention-pruner.mjs';
import {
  EXPECTED_V6_BASE_TABLE_COUNT,
  measurePg16CpuScale,
  runWarmedExplain,
  assertExplainPerfLock,
  createExplainRecorder
} from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_mig017_rollback__');

async function withRolledBackTx(sql, fn) {
  try {
    await sql.begin(async (tx) => { await fn(tx); throw ROLLBACK_SENTINEL; });
  } catch (err) {
    if (err !== ROLLBACK_SENTINEL) throw err;
  }
}

async function createIsoWs(db, slug) {
  const [ws] = await db`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES (${`Mig017 ${slug}`}, ${slug}, 'zap', FALSE) RETURNING id;`;
  await db`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return Number(ws.id);
}

async function assertPgErrorInSavepoint(tx, spName, expectedCode, expectedConstraint, fn) {
  await assert.rejects(
    () => runInSavepoint(tx, spName, fn),
    (err) => {
      if (String(err?.code || '') !== expectedCode) return false;
      const seen = String(err?.constraint_name || err?.constraint || '');
      return !expectedConstraint || !seen || seen === expectedConstraint;
    },
    `Expected SQLSTATE ${expectedCode} (${expectedConstraint || 'any'}) in ${spName}`
  );
}

async function proveMig017ReplayAndCatalog(sql) {
  assert.equal(CANONICAL_V6_MIGRATIONS.length, 17, 'Expected strictly 17 canonical migrations (001..017)');
  assert.deepEqual(CANONICAL_V6_MIGRATIONS[16], { version: '017', name: 'phase1b_work_batches' });

  const force1 = await runMigrations({ sqlClient: sql, force: true });
  const force2 = await runMigrations({ sqlClient: sql, force: true });
  const passNoop = await runMigrations({ sqlClient: sql });
  assert.deepEqual([force1.applied, force2.applied, passNoop.applied, passNoop.skipped], [17, 17, 0, 17]);

  const [inv] = await sql`
    SELECT
      (SELECT COUNT(*)::int FROM pg_tables WHERE schemaname = 'public') AS tables,
      (SELECT COUNT(*)::int FROM pg_matviews WHERE schemaname = 'public') AS matviews,
      (SELECT COUNT(*)::int FROM pg_views v JOIN pg_class c ON c.relname = v.viewname JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = v.schemaname
        WHERE v.schemaname = 'public' AND c.relkind = 'v'
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e')) AS user_views,
      (SELECT COUNT(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.classid = 'pg_proc'::regclass AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e')) AS funcs,
      (SELECT COUNT(*)::int FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND NOT t.tgisinternal) AS triggers,
      (SELECT COUNT(*)::int FROM public.schema_migrations) AS migrations,
      to_regclass('public.idx_ksp_hashtext_mod20') AS drop_ksp,
      to_regclass('public.idx_ctp_active_mod20') AS drop_ctp,
      to_regclass('public.idx_wnp_active_mod20') AS drop_wnp,
      to_regclass('public.idx_ww_pin_active_mod20') AS drop_ww,
      to_regclass('public.idx_cbp_hashtext_mod20') AS keep_cbp,
      to_regclass('public.idx_wctp_active_mod20') AS keep_wctp,
      to_regclass('public.phase1b_work_batches') AS tbl_wb,
      to_regclass('public.idx_p1b_wb_workspace_id') AS idx_ws,
      to_regclass('public.idx_p1b_wb_claimable') AS idx_claimable,
      to_regclass('public.idx_p1b_wb_created_at') AS idx_created;
  `;
  assert.deepEqual(
    [inv.tables, inv.matviews, inv.user_views, inv.funcs, inv.triggers, inv.migrations],
    [EXPECTED_V6_BASE_TABLE_COUNT, 0, 0, 4, 4, 17]
  );
  assert.deepEqual([inv.drop_ksp, inv.drop_ctp, inv.drop_wnp, inv.drop_ww], [null, null, null, null]);
  assert.ok(inv.keep_cbp && inv.keep_wctp && inv.tbl_wb && inv.idx_ws && inv.idx_claimable && inv.idx_created);

  const [cat] = await sql`
    SELECT c.relpersistence::text AS relpersistence, c.reloptions, tc.reloptions AS toast_reloptions
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_class tc ON tc.oid = c.reltoastrelid
    WHERE n.nspname = 'public' AND c.relname = 'phase1b_work_batches';
  `;
  assert.equal(cat?.relpersistence, 'p', 'phase1b_work_batches must be LOGGED (relpersistence = p)');
  const heapOpts = cat?.reloptions || [];
  const toastOpts = cat?.toast_reloptions || [];
  for (const opt of [
    'fillfactor=70',
    'autovacuum_vacuum_scale_factor=0.05',
    'autovacuum_vacuum_threshold=10',
    'autovacuum_analyze_scale_factor=0.05',
    'autovacuum_analyze_threshold=10'
  ]) {
    assert.ok(heapOpts.includes(opt), `phase1b_work_batches missing heap reloption ${opt}: [${heapOpts.join(', ')}]`);
  }
  for (const opt of ['autovacuum_vacuum_scale_factor=0.05', 'autovacuum_vacuum_threshold=10']) {
    assert.ok(toastOpts.includes(opt), `phase1b_work_batches missing TOAST reloption ${opt}: [${toastOpts.join(', ')}]`);
  }
}

async function proveConstraintsAndCascade(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const sfx = Date.now().toString(36);
    const wsId = await createIsoWs(tx, `casc-${sfx}`);
    const cascKey = `mig017-casc-${sfx}`;
    await tx`
      INSERT INTO public.phase1b_work_batches (run_key, mode, workspace_id, batch_no, priority_tier, pin_ids)
      VALUES (${cascKey}, 'keyword_sweep', ${wsId}, 0, 1, ${['900170000001']}::text[]);
    `;
    await tx`DELETE FROM public.workspaces WHERE id = ${wsId};`;
    const [rem] = await tx`SELECT COUNT(*)::int AS cnt FROM public.phase1b_work_batches WHERE run_key = ${cascKey};`;
    assert.equal(rem.cnt, 0, 'Deleting workspace must ON DELETE CASCADE phase1b_work_batches rows');

    const baseKey = `mig017-chk-${sfx}`;
    const pins501 = Array.from({ length: 501 }, (_, i) => String(900171000000 + i));
    await assertPgErrorInSavepoint(tx, 'sp_empty_pins', '23514', 'chk_p1b_wb_pin_ids_bounds', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids) VALUES (${baseKey}, 0, ARRAY[]::text[]);
    `);
    await assertPgErrorInSavepoint(tx, 'sp_501_pins', '23514', 'chk_p1b_wb_pin_ids_bounds', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids) VALUES (${baseKey}, 0, ${pins501}::text[]);
    `);
    await assertPgErrorInSavepoint(tx, 'sp_blank_key', '23514', 'chk_p1b_wb_run_key_nonempty', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids) VALUES ('   ', 0, ${['900170000001']}::text[]);
    `);
    await assertPgErrorInSavepoint(tx, 'sp_bad_status', '23514', 'chk_p1b_wb_status', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids, status) VALUES (${baseKey}, 0, ${['900170000001']}::text[], 'bogus');
    `);
    await assertPgErrorInSavepoint(tx, 'sp_bad_tier', '23514', 'chk_p1b_wb_priority_tier', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, priority_tier, pin_ids) VALUES (${baseKey}, 0, 4, ${['900170000001']}::text[]);
    `);
    await assertPgErrorInSavepoint(tx, 'sp_bad_mode', '23514', 'chk_p1b_wb_mode', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, mode, batch_no, pin_ids) VALUES (${baseKey}, 'invalid_mode', 0, ${['900170000001']}::text[]);
    `);
    await assertPgErrorInSavepoint(tx, 'sp_neg_batch', '23514', 'chk_p1b_wb_batch_no_nonneg', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids) VALUES (${baseKey}, -1, ${['900170000001']}::text[]);
    `);
    await assertPgErrorInSavepoint(tx, 'sp_neg_attempt', '23514', 'chk_p1b_wb_attempt_nonneg', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids, attempt_count) VALUES (${baseKey}, 0, ${['900170000001']}::text[], -1);
    `);
    await assertPgErrorInSavepoint(tx, 'sp_neg_requeue', '23514', 'chk_p1b_wb_requeue_nonneg', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids, requeue_count) VALUES (${baseKey}, 0, ${['900170000001']}::text[], -1);
    `);

    await tx`INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids) VALUES (${baseKey}, 0, ${['900170000001']}::text[]);`;
    await assertPgErrorInSavepoint(tx, 'sp_dup_batch', '23505', 'uq_p1b_wb_run_batch', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids) VALUES (${baseKey}, 0, ${['900170000002']}::text[]);
    `);
  });
}

async function proveTwoSessionSkipLockedLifecycleAndRetention(sql, databaseUrl) {
  const sfx = Date.now().toString(36);
  const runConc = `mig017-conc-${sfx}`;
  const runLock = `mig017-lock-${sfx}`;
  const runLife = `mig017-life-${sfx}`;
  const runRet = `mig017-ret-${sfx}`;
  const allKeys = [runConc, runLock, runLife, runRet];
  let retWsId = null;
  const sql2 = createSqlClient(databaseUrl, { max: 2, applicationName: 'pae-pg16-mig017-s2' });

  try {
    // 1. Two-session concurrent FOR UPDATE SKIP LOCKED claiming: 6 batches -> 0 duplicates, 100% union
    await sql`
      INSERT INTO public.phase1b_work_batches (run_key, mode, batch_no, priority_tier, pin_ids)
      SELECT ${runConc}, 'keyword_sweep', g, (CASE WHEN g < 2 THEN 1 WHEN g < 4 THEN 2 ELSE 3 END)::smallint,
             ARRAY['9001720000' || lpad(g::text, 2, '0')]::text[]
      FROM generate_series(0, 5) AS g;
    `;
    const drainWorker = async (client, label) => {
      const got = [];
      for (let i = 0; i < 10; i++) {
        const wb = await claimNextPhase1BWorkBatchForTest(client, { runKey: runConc, claimedBy: label, leaseSeconds: 300 });
        if (!wb) break;
        got.push(Number(wb.batch_id));
        const done = await completePhase1BWorkBatchForTest(client, { batchId: wb.batch_id, leaseToken: wb.lease_token });
        assert.equal(done, true);
      }
      return got;
    };
    const [w1Ids, w2Ids] = await Promise.all([drainWorker(sql, 'w1/2'), drainWorker(sql2, 'w2/2')]);
    const combined = [...w1Ids, ...w2Ids];
    assert.equal(combined.length, 6, 'Both workers combined must claim all 6 batches');
    assert.equal(new Set(combined).size, 6, 'Concurrent SKIP LOCKED claims must have 0 duplicate batch_ids');

    // 2. Deterministic lock-skip proof: sql holds FOR UPDATE on batch 0 -> sql2 skips straight to batch 1
    await sql`
      INSERT INTO public.phase1b_work_batches (run_key, mode, batch_no, priority_tier, pin_ids)
      VALUES
        (${runLock}, 'keyword_sweep', 0, 1, ${['900173000001']}::text[]),
        (${runLock}, 'keyword_sweep', 1, 1, ${['900173000002']}::text[]);
    `;
    let releaseLock;
    const holdPromise = new Promise((r) => { releaseLock = r; });
    let s1Locked;
    const waitLocked = new Promise((r) => { s1Locked = r; });
    const s1Tx = sql.begin(async (tx1) => {
      await tx1`SELECT batch_id FROM public.phase1b_work_batches WHERE run_key = ${runLock} AND batch_no = 0 FOR UPDATE;`;
      s1Locked();
      await holdPromise;
    });
    await waitLocked;
    const skippedClaim = await claimNextPhase1BWorkBatchForTest(sql2, { runKey: runLock, claimedBy: 's2-skip', leaseSeconds: 300 });
    assert.equal(Number(skippedClaim?.batch_no), 1, 'Session 2 SKIP LOCKED must skip locked batch_no=0 and claim batch_no=1');
    releaseLock();
    await s1Tx;

    // 3. Expired-lease recovery, attempt_count < 3, 429 tail requeue (non-penalized attempt_count, lease-fenced), requeue_count < 10 & consolidate cleanup
    await sql`
      INSERT INTO public.phase1b_work_batches (run_key, mode, batch_no, priority_tier, pin_ids)
      VALUES (${runLife}, 'keyword_sweep', 0, 1, ${['900174000001', '900174000002', '900174000003']}::text[]);
    `;
    const c1 = await claimNextPhase1BWorkBatchForTest(sql, { runKey: runLife, claimedBy: 'w1', leaseSeconds: 300 });
    assert.deepEqual([Number(c1.attempt_count), Number(c1.requeue_count), c1.status], [1, 0, 'claimed']);

    // Stale/wrong lease token rejected by lease fence
    assert.equal(await requeuePhase1BWorkBatchForTest(sql2, { batchId: c1.batch_id, leaseToken: 'wrong-token', remainingPinIds: ['900174000002'], lastError: 'pidgets_circuit_open' }), false);

    // Cross-worker 429 tail requeue: attempt_count NOT penalized (returns to 0), requeue_count -> 1, pin_ids shrunk to tail
    const rqOk = await requeuePhase1BWorkBatchForTest(sql, { batchId: c1.batch_id, leaseToken: c1.lease_token, remainingPinIds: ['900174000002', '900174000003'], lastError: 'pidgets_circuit_open' });
    assert.equal(rqOk, true);
    const [afterRq] = await sql`SELECT status, attempt_count, requeue_count, pin_ids, claimed_by, lease_token, last_error FROM public.phase1b_work_batches WHERE batch_id = ${c1.batch_id};`;
    assert.deepEqual([afterRq.status, Number(afterRq.attempt_count), Number(afterRq.requeue_count), afterRq.pin_ids, afterRq.claimed_by, afterRq.lease_token, afterRq.last_error], ['pending', 0, 1, ['900174000002', '900174000003'], null, null, 'pidgets_circuit_open']);

    // Session 2 steals requeued tail, then simulates crash via expired lease_until -> Session 1 recovers with attempt_count=2
    const c2 = await claimNextPhase1BWorkBatchForTest(sql2, { runKey: runLife, claimedBy: 'w2', leaseSeconds: 300 });
    assert.deepEqual([Number(c2.attempt_count), Number(c2.requeue_count), c2.pin_ids], [1, 1, ['900174000002', '900174000003']]);
    await sql`UPDATE public.phase1b_work_batches SET lease_until = NOW() - INTERVAL '10 seconds' WHERE batch_id = ${c2.batch_id};`;
    const c3 = await claimNextPhase1BWorkBatchForTest(sql, { runKey: runLife, claimedBy: 'w1-recover', leaseSeconds: 300 });
    assert.deepEqual([Number(c3.attempt_count), c3.claimed_by], [2, 'w1-recover']);

    // attempt_count === 3 cap blocks further claims even if lease expires
    await sql`UPDATE public.phase1b_work_batches SET attempt_count = 3, lease_until = NOW() - INTERVAL '10 seconds' WHERE batch_id = ${c3.batch_id};`;
    assert.equal(await claimNextPhase1BWorkBatchForTest(sql2, { runKey: runLife, claimedBy: 'w2-cap' }), null);

    // requeue_count === 10 cap blocks further claims even when status = 'pending'
    await sql`UPDATE public.phase1b_work_batches SET status = 'pending', attempt_count = 0, requeue_count = 10, lease_until = NULL WHERE batch_id = ${c3.batch_id};`;
    assert.equal(await claimNextPhase1BWorkBatchForTest(sql2, { runKey: runLife, claimedBy: 'w2-rqcap' }), null);

    // failPhase1BWorkBatch marks terminal failed
    await sql`UPDATE public.phase1b_work_batches SET status = 'claimed', requeue_count = 9, lease_token = 'tok-fail' WHERE batch_id = ${c3.batch_id};`;
    assert.equal(await failPhase1BWorkBatchForTest(sql, { batchId: c3.batch_id, leaseToken: 'tok-fail', lastError: 'max_requeues_exceeded' }), true);
    const [afterFail] = await sql`SELECT status, requeue_count, lease_until FROM public.phase1b_work_batches WHERE batch_id = ${c3.batch_id};`;
    assert.deepEqual([afterFail.status, Number(afterFail.requeue_count), afterFail.lease_until], ['failed', 10, null]);

    // Unconditional consolidate cleanup removes all rows for runLife while preserving runLock
    const deletedLife = await cleanupPhase1BWorkBatchesForRun(sql, runLife);
    assert.equal(deletedLife, 1);
    const [remLock] = await sql`SELECT COUNT(*)::int AS cnt FROM public.phase1b_work_batches WHERE run_key = ${runLock};`;
    assert.equal(remLock.cnt, 2, 'Consolidate cleanup must scope strictly to run_key');

    // 4. Class A 24h retention sweep: dryRun === live & preserves fresh rows
    retWsId = await createIsoWs(sql, `ret-${sfx}`);
    await sql`
      INSERT INTO public.phase1b_work_batches (run_key, mode, workspace_id, batch_no, priority_tier, pin_ids, created_at)
      VALUES
        (${runRet}, 'keyword_sweep', ${retWsId}, 0, 1, ${['900175000001']}::text[], NOW() - INTERVAL '26 hours'),
        (${runRet}, 'keyword_sweep', ${retWsId}, 1, 2, ${['900175000002']}::text[], NOW() - INTERVAL '30 hours'),
        (${runRet}, 'keyword_sweep', ${retWsId}, 2, 2, ${['900175000003']}::text[], NOW() - INTERVAL '2 hours');
    `;
    const dryRet = await runTelemetryRetentionPruner(sql, { workspaceId: retWsId, dryRun: true, requireOptIn: true, concurrency: 1 });
    const liveRet = await runTelemetryRetentionPruner(sql, { workspaceId: retWsId, dryRun: false, requireOptIn: true, concurrency: 1 });
    assert.deepEqual([dryRet.classes.class_a.phase1b_work_batches, liveRet.classes.class_a.phase1b_work_batches], [2, 2]);
    const remRet = await sql`SELECT batch_no FROM public.phase1b_work_batches WHERE run_key = ${runRet};`;
    assert.deepEqual(remRet.map((r) => Number(r.batch_no)), [2], 'Fresh <24h batch must survive Class A 24h retention sweep');
  } finally {
    await sql2.end({ timeout: 5 });
    await sql`DELETE FROM public.phase1b_work_batches WHERE run_key = ANY(${allKeys}::text[]);`;
    if (retWsId) await sql`DELETE FROM public.workspaces WHERE id = ${retWsId};`;
  }
}

async function proveClaimablePartialIndexExplain(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const sfx = Date.now().toString(36);
    const targetRun = `mig017-exp-target-${sfx}`;
    const otherRun = `mig017-exp-other-${sfx}`;

    // Seed >= 250 batches (40 pending on targetRun + 220 pending/completed across otherRun) so planner chooses idx_p1b_wb_claimable
    await tx`
      INSERT INTO public.phase1b_work_batches (run_key, mode, batch_no, priority_tier, pin_ids, status)
      SELECT ${targetRun}, 'keyword_sweep', g, (1 + (g % 3))::smallint, ARRAY['900176100' || lpad(g::text, 4, '0')]::text[], 'pending'
      FROM generate_series(0, 39) AS g
      UNION ALL
      SELECT ${otherRun}, 'keyword_sweep', g, (1 + (g % 3))::smallint, ARRAY['900176200' || lpad(g::text, 4, '0')]::text[],
             CASE WHEN g < 140 THEN 'completed' ELSE 'pending' END
      FROM generate_series(0, 259) AS g;
    `;
    await tx`ANALYZE public.phase1b_work_batches;`;
    await tx`SET LOCAL jit = off;`;

    const { cpuScale } = await measurePg16CpuScale(tx);

    // Capture exact claimNextPhase1BWorkBatchForTest SQL inside a rolled-back savepoint
    const captured = [];
    try {
      await runInSavepoint(tx, 'sp_capture_claim_sql', async (sp) => {
        const recSp = createExplainRecorder(sp, captured);
        const claimed = await claimNextPhase1BWorkBatchForTest(recSp, { runKey: targetRun, claimedBy: 'exp-w1', leaseToken: 'exp-tok', leaseSeconds: 300 });
        assert.ok(claimed && Number(claimed.priority_tier) === 1);
        throw ROLLBACK_SENTINEL;
      });
    } catch (err) {
      if (err !== ROLLBACK_SENTINEL) throw err;
    }
    assert.equal(captured.length, 1, 'Expected exactly 1 captured claim query');
    const claimEntry = captured[0];

    const claimExplain = await runWarmedExplain(async (explainOpts) => {
      let planRows = null;
      try {
        await runInSavepoint(tx, 'sp_explain_claim', async (sp) => {
          const head = `EXPLAIN (${explainOpts})\n${claimEntry.strings[0]}`;
          const tpl = Object.assign([head, ...claimEntry.strings.slice(1)], { raw: [head, ...claimEntry.strings.raw.slice(1)] });
          planRows = await sp(tpl, ...claimEntry.values);
          throw ROLLBACK_SENTINEL;
        });
      } catch (err) {
        if (err !== ROLLBACK_SENTINEL) throw err;
      }
      return planRows;
    }, { warmup: 1, samples: 5 });

    const analysis = assertExplainPerfLock(claimExplain, {
      label: 'Mig017 claimNextPhase1BWorkBatch idx_p1b_wb_claimable',
      cpuScale,
      maxBaseMs: 25,
      maxTempWrittenBlocks: 0,
      requiredIndex: ['idx_p1b_wb_claimable'],
      requiredNodeTypes: ['Index Scan', 'LockRows'],
      forbidSeqScanTables: ['phase1b_work_batches']
    });
    assert.equal(
      analysis.nodeTypes.includes('Sort'),
      false,
      `claimNextPhase1BWorkBatch must execute with 0 Sort nodes, got [${analysis.nodeTypes.join(', ')}]`
    );
  });
}

export async function runMig017Pr13Phase1BWorkBatchesPg16Tests(sql, databaseUrl) {
  await proveMig017ReplayAndCatalog(sql);
  await proveConstraintsAndCascade(sql);
  await proveTwoSessionSkipLockedLifecycleAndRetention(sql, databaseUrl);
  await proveClaimablePartialIndexExplain(sql);
}

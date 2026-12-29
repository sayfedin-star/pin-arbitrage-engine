/**
 * tests/pg16/helpers/mig017-pr13-phase1b-work-batches-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Verification Suite for PR-13 Migration 017 (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  (1) `--force` double migration replay idempotency (`17` canonical migrations `001..017`, `46` base tables,
 *      `0` matviews/views, `4` functions, `4` triggers), 4 obsolete `% 20` indexes dropped via hygiene & 2 preserved.
 *  (2) `phase1b_work_batches` catalog telemetry (`relpersistence = 'p'` LOGGED, `fillfactor = 85`, `pin_ids` LZ4
 *      `attcompression = 'l'`, heap & TOAST `0.05`/`10` autovacuum `reloptions`, 5 split indexes),
 *      `ON DELETE CASCADE` on workspace deletion, `fk_p1b_wb_folder_ws` `ON DELETE SET NULL (folder_id)` preserving
 *      `workspace_id`, `23514` SAVEPOINT CHECK enforcement (`chk_p1b_wb_state_coherence`, 2D/NULL/empty `pin_ids`,
 *      `batch_no >= -1`, `folder_id > 0`), and `23505` UNIQUE enforcement on `(run_key, batch_no)`.
 *  (3) 2-connection (`sql` + `sql2`) concurrent `FOR UPDATE SKIP LOCKED` zero-duplicate claiming, row-lock skip,
 *      expired-lease recovery, `attempt_count < 3` & `requeue_count < 10` bounds, cross-worker 429 tail requeue,
 *      unconditional `consolidate` cleanup, and scoped + global (`workspace_id IS NULL`) Class A `24h` retention.
 *  (4) Real-PG16 `batch_no = -1` leader seeding + warmed `EXPLAIN` index locks via sibling helper.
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
import { EXPECTED_V6_BASE_TABLE_COUNT } from './pg16-bench-utils.mjs';
import { runMig017Pr13ExplainAndSeedingPg16Tests } from './mig017-pr13-explain-and-seeding-pg16-tests.mjs';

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
  const allowed = Array.isArray(expectedConstraint) ? expectedConstraint : (expectedConstraint ? [expectedConstraint] : []);
  await assert.rejects(
    () => runInSavepoint(tx, spName, fn),
    (err) => {
      if (String(err?.code || '') !== expectedCode) return false;
      const seen = String(err?.constraint_name || err?.constraint || '');
      return allowed.length === 0 || !seen || allowed.includes(seen);
    },
    `Expected SQLSTATE ${expectedCode} (${allowed.join('|') || 'any'}) in ${spName}`
  );
}

async function proveMig017ReplayAndCatalog(sql) {
  const totalMigs = CANONICAL_V6_MIGRATIONS.length;
  assert.ok(totalMigs >= 18, `Expected at least 18 canonical migrations (001..018+), got ${totalMigs}`);
  assert.deepEqual(CANONICAL_V6_MIGRATIONS[16], { version: '017', name: 'phase1b_work_batches' });

  const force1 = await runMigrations({ sqlClient: sql, force: true });
  const force2 = await runMigrations({ sqlClient: sql, force: true });
  const passNoop = await runMigrations({ sqlClient: sql });
  assert.deepEqual([force1.applied, force2.applied, passNoop.applied, passNoop.skipped], [totalMigs, totalMigs, 0, totalMigs]);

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
      to_regclass('public.idx_p1b_wb_workspace_created') AS idx_ws_created,
      to_regclass('public.idx_p1b_wb_folder_ws') AS idx_folder_ws,
      to_regclass('public.idx_p1b_wb_pending') AS idx_pending,
      to_regclass('public.idx_p1b_wb_claimed_lease') AS idx_claimed_lease,
      to_regclass('public.idx_p1b_wb_created_at') AS idx_created,
      to_regclass('public.idx_p1b_wb_workspace_id') AS old_idx_ws,
      to_regclass('public.idx_p1b_wb_claimable') AS old_idx_claimable;
  `;
  assert.deepEqual(
    [inv.tables, inv.matviews, inv.user_views, inv.funcs, inv.triggers, inv.migrations],
    [EXPECTED_V6_BASE_TABLE_COUNT, 0, 0, 4, 4, totalMigs]
  );
  assert.deepEqual([inv.drop_ksp, inv.drop_ctp, inv.drop_wnp, inv.drop_ww, inv.old_idx_ws, inv.old_idx_claimable], [null, null, null, null, null, null]);
  assert.ok(inv.keep_cbp && inv.keep_wctp && inv.tbl_wb && inv.idx_ws_created && inv.idx_folder_ws && inv.idx_pending && inv.idx_claimed_lease && inv.idx_created);

  const [cat] = await sql`
    SELECT c.relpersistence::text AS relpersistence, c.reloptions, tc.reloptions AS toast_reloptions,
           (SELECT a.attcompression::text FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'pin_ids' AND NOT a.attisdropped) AS pin_ids_compression
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_class tc ON tc.oid = c.reltoastrelid
    WHERE n.nspname = 'public' AND c.relname = 'phase1b_work_batches';
  `;
  assert.equal(cat?.relpersistence, 'p', 'phase1b_work_batches must be LOGGED (relpersistence = p)');
  assert.equal(cat?.pin_ids_compression, 'l', 'phase1b_work_batches.pin_ids must use LZ4 compression (attcompression = l)');
  const heapOpts = cat?.reloptions || [];
  const toastOpts = cat?.toast_reloptions || [];
  for (const opt of [
    'fillfactor=85',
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
    const wsA = await createIsoWs(tx, `casc-a-${sfx}`);
    const wsB = await createIsoWs(tx, `casc-b-${sfx}`);
    const [folderA] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wsA}, 'Mig017 Folder A', 'default') RETURNING id;`;

    // fk_p1b_wb_folder_ws: cross-workspace (folder_id, workspace_id) rejected with 23503; folder delete sets ONLY folder_id = NULL preserving workspace_id
    const fkKey = `mig017-fk-${sfx}`;
    await assertPgErrorInSavepoint(tx, 'sp_fk_cross_ws', '23503', 'fk_p1b_wb_folder_ws', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, mode, workspace_id, folder_id, batch_no, priority_tier, pin_ids)
      VALUES (${fkKey}, 'folder_pin_partition', ${wsB}, ${folderA.id}, 0, 1, ${['900170000001']}::text[]);
    `);
    await tx`
      INSERT INTO public.phase1b_work_batches (run_key, mode, workspace_id, folder_id, batch_no, priority_tier, pin_ids)
      VALUES (${fkKey}, 'folder_pin_partition', ${wsA}, ${folderA.id}, 0, 1, ${['900170000001']}::text[]);
    `;
    await tx`DELETE FROM public.keyword_folders WHERE id = ${folderA.id};`;
    const [afterFolderDel] = await tx`SELECT workspace_id, folder_id FROM public.phase1b_work_batches WHERE run_key = ${fkKey} AND batch_no = 0;`;
    assert.deepEqual([Number(afterFolderDel?.workspace_id), afterFolderDel?.folder_id], [wsA, null], 'fk_p1b_wb_folder_ws ON DELETE SET NULL (folder_id) must preserve workspace_id');

    // Workspace deletion cascades cleanly
    await tx`DELETE FROM public.workspaces WHERE id = ${wsA};`;
    const [rem] = await tx`SELECT COUNT(*)::int AS cnt FROM public.phase1b_work_batches WHERE run_key = ${fkKey};`;
    assert.equal(rem.cnt, 0, 'Deleting workspace must ON DELETE CASCADE phase1b_work_batches rows');

    const baseKey = `mig017-chk-${sfx}`;
    const pins501 = Array.from({ length: 501 }, (_, i) => String(900171000000 + i));
    await assertPgErrorInSavepoint(tx, 'sp_empty_pins', '23514', 'chk_p1b_wb_pin_ids_bounds', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids) VALUES (${baseKey}, 0, ARRAY[]::text[]);
    `);
    await assertPgErrorInSavepoint(tx, 'sp_501_pins', '23514', 'chk_p1b_wb_pin_ids_bounds', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids) VALUES (${baseKey}, 0, ${pins501}::text[]);
    `);
    await assertPgErrorInSavepoint(tx, 'sp_2d_pins', '23514', 'chk_p1b_wb_pin_ids_bounds', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids) VALUES (${baseKey}, 0, ARRAY[ARRAY['900170000001'], ARRAY['900170000002']]::text[]);
    `);
    await assertPgErrorInSavepoint(tx, 'sp_null_elem_pins', '23514', 'chk_p1b_wb_pin_ids_bounds', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids) VALUES (${baseKey}, 0, ARRAY['900170000001', NULL]::text[]);
    `);
    await assertPgErrorInSavepoint(tx, 'sp_empty_elem_pins', '23514', 'chk_p1b_wb_pin_ids_bounds', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids) VALUES (${baseKey}, 0, ARRAY['900170000001', '']::text[]);
    `);
    await assertPgErrorInSavepoint(tx, 'sp_sentinel_nonempty_pins', '23514', 'chk_p1b_wb_pin_ids_bounds', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, status, pin_ids) VALUES (${baseKey}, -1, 'seeded', ${['900170000001']}::text[]);
    `);
    await assertPgErrorInSavepoint(tx, 'sp_blank_key', '23514', 'chk_p1b_wb_run_key_nonempty', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids) VALUES ('   ', 0, ${['900170000001']}::text[]);
    `);
    await assertPgErrorInSavepoint(tx, 'sp_bad_status', '23514', ['chk_p1b_wb_status', 'chk_p1b_wb_state_coherence'], (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids, status) VALUES (${baseKey}, 0, ${['900170000001']}::text[], 'bogus');
    `);
    await assertPgErrorInSavepoint(tx, 'sp_bad_tier', '23514', 'chk_p1b_wb_priority_tier', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, priority_tier, pin_ids) VALUES (${baseKey}, 0, 4, ${['900170000001']}::text[]);
    `);
    await assertPgErrorInSavepoint(tx, 'sp_bad_mode', '23514', 'chk_p1b_wb_mode', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, mode, batch_no, pin_ids) VALUES (${baseKey}, 'invalid_mode', 0, ${['900170000001']}::text[]);
    `);
    await assertPgErrorInSavepoint(tx, 'sp_batch_lt_m1', '23514', 'chk_p1b_wb_batch_no_bounds', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids) VALUES (${baseKey}, -2, ${['900170000001']}::text[]);
    `);
    await assertPgErrorInSavepoint(tx, 'sp_folder_zero', '23514', 'chk_p1b_wb_folder_id_pos', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, folder_id, batch_no, pin_ids) VALUES (${baseKey}, 0, 0, ${['900170000001']}::text[]);
    `);
    await assertPgErrorInSavepoint(tx, 'sp_neg_attempt', '23514', 'chk_p1b_wb_attempt_nonneg', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids, attempt_count) VALUES (${baseKey}, 0, ${['900170000001']}::text[], -1);
    `);
    await assertPgErrorInSavepoint(tx, 'sp_neg_requeue', '23514', 'chk_p1b_wb_requeue_nonneg', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids, requeue_count) VALUES (${baseKey}, 0, ${['900170000001']}::text[], -1);
    `);

    // chk_p1b_wb_state_coherence (23514) across pending, claimed, completed, failed & batch_no=-1 sentinel
    await assertPgErrorInSavepoint(tx, 'sp_coh_pending_lease', '23514', 'chk_p1b_wb_state_coherence', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids, status, lease_token) VALUES (${baseKey}, 0, ${['900170000001']}::text[], 'pending', 'leaked-tok');
    `);
    await assertPgErrorInSavepoint(tx, 'sp_coh_claimed_nolease', '23514', 'chk_p1b_wb_state_coherence', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids, status) VALUES (${baseKey}, 0, ${['900170000001']}::text[], 'claimed');
    `);
    await assertPgErrorInSavepoint(tx, 'sp_coh_claimed_blanktok', '23514', 'chk_p1b_wb_state_coherence', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids, status, claimed_by, lease_token, claimed_at, lease_until)
      VALUES (${baseKey}, 0, ${['900170000001']}::text[], 'claimed', 'w1', '   ', NOW(), NOW() + INTERVAL '5 minutes');
    `);
    await assertPgErrorInSavepoint(tx, 'sp_coh_completed_nots', '23514', 'chk_p1b_wb_state_coherence', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids, status) VALUES (${baseKey}, 0, ${['900170000001']}::text[], 'completed');
    `);
    await assertPgErrorInSavepoint(tx, 'sp_coh_failed_lease', '23514', 'chk_p1b_wb_state_coherence', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids, status, lease_token) VALUES (${baseKey}, 0, ${['900170000001']}::text[], 'failed', 'tok');
    `);
    await assertPgErrorInSavepoint(tx, 'sp_coh_sentinel_pending', '23514', 'chk_p1b_wb_state_coherence', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids, status) VALUES (${baseKey}, -1, ARRAY[]::text[], 'pending');
    `);
    await assertPgErrorInSavepoint(tx, 'sp_coh_work_seeded', '23514', 'chk_p1b_wb_state_coherence', (sp) => sp`
      INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids, status) VALUES (${baseKey}, 0, ${['900170000001']}::text[], 'seeded');
    `);

    await tx`INSERT INTO public.phase1b_work_batches (run_key, batch_no, pin_ids, status) VALUES (${baseKey}, -1, ARRAY[]::text[], 'seeded');`;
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
  const runRetNull = `mig017-retnull-${sfx}`;
  const allKeys = [runConc, runLock, runLife, runRet, runRetNull];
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
    assert.equal(await requeuePhase1BWorkBatchForTest(sql2, { batchId: c1.batch_id, leaseToken: 'wrong-token', remainingPinIds: ['900174000002'], lastError: 'pidgets_circuit_open' }), false);

    const rqOk = await requeuePhase1BWorkBatchForTest(sql, { batchId: c1.batch_id, leaseToken: c1.lease_token, remainingPinIds: ['900174000002', '900174000003'], lastError: 'pidgets_circuit_open' });
    assert.equal(rqOk, true);
    const [afterRq] = await sql`SELECT status, attempt_count, requeue_count, pin_ids, claimed_by, lease_token, last_error FROM public.phase1b_work_batches WHERE batch_id = ${c1.batch_id};`;
    assert.deepEqual([afterRq.status, Number(afterRq.attempt_count), Number(afterRq.requeue_count), afterRq.pin_ids, afterRq.claimed_by, afterRq.lease_token, afterRq.last_error], ['pending', 0, 1, ['900174000002', '900174000003'], null, null, 'pidgets_circuit_open']);

    const c2 = await claimNextPhase1BWorkBatchForTest(sql2, { runKey: runLife, claimedBy: 'w2', leaseSeconds: 300 });
    assert.deepEqual([Number(c2.attempt_count), Number(c2.requeue_count), c2.pin_ids], [1, 1, ['900174000002', '900174000003']]);
    await sql`UPDATE public.phase1b_work_batches SET lease_until = NOW() - INTERVAL '10 seconds' WHERE batch_id = ${c2.batch_id};`;
    const c3 = await claimNextPhase1BWorkBatchForTest(sql, { runKey: runLife, claimedBy: 'w1-recover', leaseSeconds: 300 });
    assert.deepEqual([Number(c3.attempt_count), c3.claimed_by], [2, 'w1-recover']);

    // attempt_count === 3 blocks expired-lease recovery
    await sql`UPDATE public.phase1b_work_batches SET attempt_count = 3, lease_until = NOW() - INTERVAL '10 seconds' WHERE batch_id = ${c3.batch_id};`;
    assert.equal(await claimNextPhase1BWorkBatchForTest(sql2, { runKey: runLife, claimedBy: 'w2-cap' }), null);

    // requeue_count === 10 blocks pending claims (state-coherent pending reset)
    await sql`UPDATE public.phase1b_work_batches SET status = 'pending', attempt_count = 0, requeue_count = 10, claimed_by = NULL, lease_token = NULL, claimed_at = NULL, lease_until = NULL WHERE batch_id = ${c3.batch_id};`;
    assert.equal(await claimNextPhase1BWorkBatchForTest(sql2, { runKey: runLife, claimedBy: 'w2-rqcap' }), null);

    // failPhase1BWorkBatch marks terminal failed with lease fields cleared (state-coherent)
    await sql`UPDATE public.phase1b_work_batches SET status = 'claimed', requeue_count = 9, claimed_by = 'w1', lease_token = 'tok-fail', claimed_at = NOW(), lease_until = NOW() + INTERVAL '5 minutes', completed_at = NULL WHERE batch_id = ${c3.batch_id};`;
    assert.equal(await failPhase1BWorkBatchForTest(sql, { batchId: c3.batch_id, leaseToken: 'tok-fail', remainingPinIds: ['900174000003'], lastError: 'max_requeues_exceeded' }), true);
    const [afterFail] = await sql`SELECT status, lease_token, lease_until, pin_ids FROM public.phase1b_work_batches WHERE batch_id = ${c3.batch_id};`;
    assert.deepEqual([afterFail.status, afterFail.lease_token, afterFail.lease_until], ['failed', null, null]);

    const deletedLife = await cleanupPhase1BWorkBatchesForRun(sql, runLife);
    assert.equal(deletedLife, 1);
    const [remLock] = await sql`SELECT COUNT(*)::int AS cnt FROM public.phase1b_work_batches WHERE run_key = ${runLock};`;
    assert.equal(remLock.cnt, 2, 'Consolidate cleanup must scope strictly to run_key');

    // 4. Scoped & global (workspace_id IS NULL) Class A 24h retention sweep: dryRun === live & preserves fresh rows
    retWsId = await createIsoWs(sql, `ret-${sfx}`);
    await sql`
      INSERT INTO public.phase1b_work_batches (run_key, mode, workspace_id, batch_no, priority_tier, pin_ids, created_at)
      VALUES
        (${runRet}, 'keyword_sweep', ${retWsId}, 0, 1, ${['900175000001']}::text[], NOW() - INTERVAL '26 hours'),
        (${runRet}, 'keyword_sweep', ${retWsId}, 1, 2, ${['900175000002']}::text[], NOW() - INTERVAL '30 hours'),
        (${runRet}, 'keyword_sweep', ${retWsId}, 2, 2, ${['900175000003']}::text[], NOW() - INTERVAL '2 hours'),
        (${runRetNull}, 'keyword_sweep', NULL, 0, 1, ${['900175000004']}::text[], NOW() - INTERVAL '27 hours'),
        (${runRetNull}, 'keyword_sweep', NULL, 1, 1, ${['900175000005']}::text[], NOW() - INTERVAL '1 hour');
    `;
    const dryRet = await runTelemetryRetentionPruner(sql, { workspaceId: retWsId, dryRun: true, requireOptIn: true, concurrency: 1 });
    const liveRet = await runTelemetryRetentionPruner(sql, { workspaceId: retWsId, dryRun: false, requireOptIn: true, concurrency: 1 });
    assert.deepEqual([dryRet.classes.class_a.phase1b_work_batches, liveRet.classes.class_a.phase1b_work_batches], [2, 2]);
    const remRet = await sql`SELECT batch_no FROM public.phase1b_work_batches WHERE run_key = ${runRet};`;
    assert.deepEqual(remRet.map((r) => Number(r.batch_no)), [2], 'Fresh <24h batch must survive scoped Class A 24h retention');
    const [nullStillThere] = await sql`SELECT COUNT(*)::int AS cnt FROM public.phase1b_work_batches WHERE run_key = ${runRetNull};`;
    assert.equal(nullStillThere.cnt, 2, 'Scoped workspace retention must not delete workspace_id IS NULL rows');

    const dryGlobal = await runTelemetryRetentionPruner(sql, { workspaceId: null, dryRun: true, requireOptIn: true, concurrency: 1 });
    const liveGlobal = await runTelemetryRetentionPruner(sql, { workspaceId: null, dryRun: false, requireOptIn: true, concurrency: 1 });
    assert.ok(dryGlobal.classes.class_a.phase1b_work_batches >= 1 && dryGlobal.classes.class_a.phase1b_work_batches === liveGlobal.classes.class_a.phase1b_work_batches);
    const remRetNull = await sql`SELECT batch_no FROM public.phase1b_work_batches WHERE run_key = ${runRetNull};`;
    assert.deepEqual(remRetNull.map((r) => Number(r.batch_no)), [1], 'Global Class A retention must reap >24h workspace_id IS NULL rows while preserving fresh <24h rows');
  } finally {
    await sql2.end({ timeout: 5 });
    await sql`DELETE FROM public.phase1b_work_batches WHERE run_key = ANY(${allKeys}::text[]);`;
    if (retWsId) await sql`DELETE FROM public.workspaces WHERE id = ${retWsId};`;
  }
}

export async function runMig017Pr13Phase1BWorkBatchesPg16Tests(sql, databaseUrl) {
  await proveMig017ReplayAndCatalog(sql);
  await proveConstraintsAndCascade(sql);
  await proveTwoSessionSkipLockedLifecycleAndRetention(sql, databaseUrl);
  await runMig017Pr13ExplainAndSeedingPg16Tests(sql);
}

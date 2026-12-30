/**
 * tests/pg16/helpers/mig017-pr13-explain-and-seeding-pg16-tests.mjs
 *
 * Sibling PG16 Verification Helper for PR-13 Migration 017 (`<= 490 NL`, LF-only, 0 BOM, 0 `node:fs`):
 *  (1) Real-PG16 `ensurePhase1BWorkBatchesSeededForTest`: `batch_no = -1` leader seeding, 0-pin run sentinel,
 *      crashed-leader expired-lease takeover, and GHA re-run re-seeding after `cleanupPhase1BWorkBatchesForRun`.
 *  (2) Warmed `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON)` locks proving:
 *      - `0 Sort` `Index Scan` + `LockRows` on `idx_p1b_wb_pending` even with 20 actively `'claimed'` Tier-1
 *        rows at the front of `targetRun`,
 *      - `0 Sort` `Index Scan` + `LockRows` on `idx_p1b_wb_claimed_lease` (expired-lease recovery),
 *      - `uq_p1b_wb_run_batch` index scan on `cleanupPhase1BWorkBatchesForRun`,
 *      - `0 Sort` `Index Scan` on `idx_p1b_wb_workspace_created` (scoped retention) & `idx_p1b_wb_created_at`
 *        (global `workspace_id IS NULL` retention),
 *      - Preserved valid `idx_cbp_hashtext_mod20` & `idx_wctp_active_mod20`.
 */

import assert from 'node:assert/strict';

import { runInSavepoint } from '../../../src/db/client.mjs';
import {
  cleanupPhase1BWorkBatchesForRun,
  ensurePhase1BWorkBatchesSeededForTest,
  claimNextPhase1BWorkBatchForTest
} from '../../../scripts/lib/phase1b-work-batches.mjs';
import { deleteStalePhase1BWorkBatchesBatch } from '../../../src/modules/system/retention-pruner-class-a-ephemeral-queries.mjs';
import {
  measurePg16CpuScale,
  runWarmedExplain,
  assertExplainPerfLock,
  createExplainRecorder
} from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_mig017_exp_rollback__');

async function withRolledBackTx(sql, fn) {
  try {
    await sql.begin(async (tx) => { await fn(tx); throw ROLLBACK_SENTINEL; });
  } catch (err) {
    if (err !== ROLLBACK_SENTINEL) throw err;
  }
}

async function createIsoWs(db, slug) {
  const [ws] = await db`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES (${`Mig017Exp ${slug}`}, ${slug}, 'zap', FALSE) RETURNING id;`;
  await db`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return Number(ws.id);
}

async function runSavepointWarmedExplain(tx, spName, entry) {
  return runWarmedExplain(async (explainOpts) => {
    let planRows = null;
    try {
      await runInSavepoint(tx, spName, async (sp) => {
        const head = `EXPLAIN (${explainOpts})\n${entry.strings[0]}`;
        const tpl = Object.assign([head, ...entry.strings.slice(1)], { raw: [head, ...entry.strings.raw.slice(1)] });
        planRows = await sp(tpl, ...entry.values);
        throw ROLLBACK_SENTINEL;
      });
    } catch (err) {
      if (err !== ROLLBACK_SENTINEL) throw err;
    }
    return planRows;
  }, { warmup: 1, samples: 5 });
}

async function proveRealPg16SeedingLifecycle(sql) {
  const sfx = Date.now().toString(36);
  const runSeeded = `mig017-seed-ok-${sfx}`;
  const runZero = `mig017-seed-zero-${sfx}`;
  const runTakeover = `mig017-seed-takeover-${sfx}`;
  const allKeys = [runSeeded, runZero, runTakeover];
  const pinIds = [`90017800001${sfx.slice(-3)}`, `90017800002${sfx.slice(-3)}`].map((s) => s.replace(/\D/g, '1').slice(0, 14));
  let wsId = null;
  let kwId = null;

  try {
    wsId = await createIsoWs(sql, `seed-${sfx}`);
    const [folder] = await sql`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wsId}, 'Seed Folder', 'default') RETURNING id;`;
    const [emptyFolder] = await sql`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wsId}, 'Empty Folder', 'default') RETURNING id;`;
    const [kw] = await sql`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`mig017 seed kw ${sfx}`}, ${`mig017-seed-kw-${sfx}`}) RETURNING id;`;
    kwId = Number(kw.id);
    await sql`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${wsId}, ${kwId}, TRUE);`;
    for (let i = 0; i < pinIds.length; i++) {
      await sql`
        INSERT INTO public.universal_master_pins (pin_id, title, save_count, repin_count, is_hydrated, creation_method, created_at_pinterest, last_scraped_at, pin_status)
        VALUES (${pinIds[i]}, ${`Seed Pin ${i}`}, 100, 10, TRUE, 'pidgets', NOW() - INTERVAL '10 days', NOW() - INTERVAL '3 days', 'live')
        ON CONFLICT (pin_id) DO NOTHING;
      `;
      await sql`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced) VALUES (${wsId}, ${kwId}, ${pinIds[i]}, ${i + 1}, FALSE);`;
    }

    // 1. Leader seeding via batch_no = -1 sentinel + work batches; 2nd call skips cleanly
    const s1 = await ensurePhase1BWorkBatchesSeededForTest(sql, {
      runKey: runSeeded, mode: 'folder_pin_partition', workspaceId: wsId, folderId: Number(folder.id), workerTotal: 1
    });
    const s2 = await ensurePhase1BWorkBatchesSeededForTest(sql, {
      runKey: runSeeded, mode: 'folder_pin_partition', workspaceId: wsId, folderId: Number(folder.id), workerTotal: 1
    });
    assert.deepEqual([s1.seeded, s1.pinCount, s1.batchCount >= 1, s2.seeded, s2.alreadySeeded], [true, 2, true, false, true]);
    const seededRows = await sql`SELECT batch_no, status, pin_ids, lease_token FROM public.phase1b_work_batches WHERE run_key = ${runSeeded} ORDER BY batch_no ASC;`;
    assert.equal(Number(seededRows[0]?.batch_no), -1);
    assert.deepEqual([seededRows[0]?.status, seededRows[0]?.pin_ids, seededRows[0]?.lease_token], ['seeded', [], null]);
    assert.ok(seededRows.length >= 2 && Number(seededRows[1]?.batch_no) === 0 && seededRows[1]?.status === 'pending');

    // 2. 0-pin run inserts strictly batch_no = -1 sentinel ('seeded') so followers skip without re-running discovery
    const z1 = await ensurePhase1BWorkBatchesSeededForTest(sql, {
      runKey: runZero, mode: 'folder_pin_partition', workspaceId: wsId, folderId: Number(emptyFolder.id), workerTotal: 1
    });
    const z2 = await ensurePhase1BWorkBatchesSeededForTest(sql, {
      runKey: runZero, mode: 'folder_pin_partition', workspaceId: wsId, folderId: Number(emptyFolder.id), workerTotal: 1
    });
    assert.deepEqual([z1.seeded, z1.pinCount, z1.batchCount, z2.seeded, z2.alreadySeeded], [true, 0, 0, false, true]);
    const zeroRows = await sql`SELECT batch_no, status, pin_ids FROM public.phase1b_work_batches WHERE run_key = ${runZero};`;
    assert.equal(zeroRows.length, 1);
    assert.deepEqual([Number(zeroRows[0].batch_no), zeroRows[0].status, zeroRows[0].pin_ids], [-1, 'seeded', []]);

    // 3. GHA re-run re-seeding with identical runKey after cleanupPhase1BWorkBatchesForRun (before runTakeover purges incomplete prior runs on same folder scope)
    const cleaned = await cleanupPhase1BWorkBatchesForRun(sql, runSeeded);
    assert.ok(cleaned >= 2);
    const reSeeded = await ensurePhase1BWorkBatchesSeededForTest(sql, {
      runKey: runSeeded, mode: 'folder_pin_partition', workspaceId: wsId, folderId: Number(folder.id), workerTotal: 1
    });
    assert.deepEqual([reSeeded.seeded, reSeeded.pinCount, reSeeded.batchCount >= 1], [true, 2, true]);

    // 4. Crashed-leader expired-lease takeover on batch_no = -1
    await sql`
      INSERT INTO public.phase1b_work_batches (run_key, mode, workspace_id, folder_id, batch_no, priority_tier, pin_ids, status, claimed_by, lease_token, claimed_at, lease_until)
      VALUES (${runTakeover}, 'folder_pin_partition', ${wsId}, ${Number(folder.id)}, -1, 1, ARRAY[]::text[], 'seeding', 'dead-w1', 'dead-seed-tok', NOW() - INTERVAL '5 minutes', NOW() - INTERVAL '10 seconds');
    `;
    const t1 = await ensurePhase1BWorkBatchesSeededForTest(sql, {
      runKey: runTakeover, mode: 'folder_pin_partition', workspaceId: wsId, folderId: Number(folder.id), workerTotal: 1
    });
    assert.deepEqual([t1.seeded, t1.pinCount, t1.batchCount >= 1], [true, 2, true]);
    const [afterTakeover] = await sql`SELECT status, attempt_count, lease_token FROM public.phase1b_work_batches WHERE run_key = ${runTakeover} AND batch_no = -1;`;
    assert.deepEqual([afterTakeover?.status, Number(afterTakeover?.attempt_count), afterTakeover?.lease_token], ['seeded', 1, null]);
  } finally {
    await sql`DELETE FROM public.phase1b_work_batches WHERE run_key = ANY(${allKeys}::text[]);`;
    if (wsId) await sql`DELETE FROM public.workspaces WHERE id = ${wsId};`;
    if (kwId) await sql`DELETE FROM public.tracked_keywords WHERE id = ${kwId};`;
    await sql`DELETE FROM public.universal_master_pins WHERE pin_id = ANY(${pinIds}::text[]);`;
  }
}

async function proveMig017SplitIndexExplains(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const sfx = Date.now().toString(36);
    const wsExp = await createIsoWs(tx, `exp-${sfx}`);
    const targetRun = `mig017-exp-target-${sfx}`;
    const expiredRun = `mig017-exp-lease-${sfx}`;
    const otherRun = `mig017-exp-other-${sfx}`;

    // Target run: 20 actively 'claimed' Tier-1 rows at the front (batch_no 0..19) + 15 'pending' rows (batch_no 20..34)
    await tx`
      INSERT INTO public.phase1b_work_batches (run_key, mode, workspace_id, batch_no, priority_tier, pin_ids, status, claimed_by, lease_token, claimed_at, lease_until, created_at)
      SELECT ${targetRun}, 'keyword_sweep', ${wsExp}, g, 1::smallint, ARRAY['900179100' || lpad(g::text, 4, '0')]::text[],
             'claimed', 'active-w', 'tok-t-' || g::text, NOW(), NOW() + INTERVAL '5 minutes', NOW() - INTERVAL '1 hour'
      FROM generate_series(0, 19) AS g;
    `;
    await tx`
      INSERT INTO public.phase1b_work_batches (run_key, mode, workspace_id, batch_no, priority_tier, pin_ids, status, created_at)
      SELECT ${targetRun}, 'keyword_sweep', ${wsExp}, g, (1 + (g % 3))::smallint, ARRAY['900179200' || lpad(g::text, 4, '0')]::text[],
             'pending', NOW() - INTERVAL '1 hour'
      FROM generate_series(20, 34) AS g;
    `;
    // Expired-lease run: 20 active non-expired claimed rows + 5 expired claimed rows (0 pending rows!)
    await tx`
      INSERT INTO public.phase1b_work_batches (run_key, mode, batch_no, priority_tier, pin_ids, status, claimed_by, lease_token, claimed_at, lease_until, attempt_count, created_at)
      SELECT ${expiredRun}, 'keyword_sweep', g, 1::smallint, ARRAY['900179300' || lpad(g::text, 4, '0')]::text[],
             'claimed', 'lease-w', 'tok-l-' || g::text, NOW() - INTERVAL '2 minutes',
             CASE WHEN g < 20 THEN NOW() + INTERVAL '5 minutes' ELSE NOW() - ((30 + g)::text || ' seconds')::interval END,
             1::smallint, NOW() - INTERVAL '1 hour'
      FROM generate_series(0, 24) AS g;
    `;
    // Background rows (1,500 total): 120 old wsExp (-26h) + 60 fresh wsExp + 600 older NULL-ws (-30h) + 720 fresh NULL-ws
    await tx`
      INSERT INTO public.phase1b_work_batches (run_key, mode, workspace_id, batch_no, priority_tier, pin_ids, status, completed_at, created_at)
      SELECT ${otherRun}, 'keyword_sweep',
             CASE WHEN g < 180 THEN ${wsExp}::int ELSE NULL::int END,
             g, (1 + (g % 3))::smallint, ARRAY['900179400' || lpad(g::text, 4, '0')]::text[],
             CASE WHEN g < 1100 THEN 'completed' ELSE 'pending' END,
             CASE WHEN g < 1100 THEN NOW() - INTERVAL '1 hour' ELSE NULL::timestamptz END,
             CASE WHEN g < 120 THEN NOW() - INTERVAL '26 hours'
                  WHEN g >= 180 AND g < 780 THEN NOW() - INTERVAL '30 hours'
                  ELSE NOW() - INTERVAL '1 hour' END
      FROM generate_series(0, 1499) AS g;
    `;
    await tx`ANALYZE public.phase1b_work_batches;`;
    await tx`SET LOCAL jit = off;`;

    const { cpuScale } = await measurePg16CpuScale(tx);

    // 1. idx_p1b_wb_pending: 0 Sort Index Scan + LockRows EVEN WITH 20 active 'claimed' Tier-1 rows at front of targetRun
    const pendingCaptured = [];
    try {
      await runInSavepoint(tx, 'sp_cap_pending', async (sp) => {
        const recSp = createExplainRecorder(sp, pendingCaptured);
        const wb = await claimNextPhase1BWorkBatchForTest(recSp, { runKey: targetRun, claimedBy: 'exp-w1', leaseToken: 'exp-tok1', leaseSeconds: 300 });
        assert.ok(wb && Number(wb.batch_no) >= 20 && Number(wb.priority_tier) === 1);
        throw ROLLBACK_SENTINEL;
      });
    } catch (err) { if (err !== ROLLBACK_SENTINEL) throw err; }
    assert.ok(pendingCaptured.length >= 1);
    const pendingExp = await runSavepointWarmedExplain(tx, 'sp_exp_pending', pendingCaptured[0]);
    const pendingAn = assertExplainPerfLock(pendingExp, {
      label: 'Mig017 idx_p1b_wb_pending (with 20 claimed Tier-1 rows at front)',
      cpuScale, maxBaseMs: 25, maxTempWrittenBlocks: 0,
      requiredIndex: ['idx_p1b_wb_pending'],
      requiredNodeTypes: ['Index Scan', 'LockRows'],
      forbidSeqScanTables: ['phase1b_work_batches']
    });
    assert.equal(pendingAn.nodeTypes.includes('Sort'), false, `idx_p1b_wb_pending must have 0 Sort nodes: [${pendingAn.nodeTypes.join(', ')}]`);

    // 2. idx_p1b_wb_claimed_lease: 0 Sort Index Scan + LockRows on expired-lease recovery (Step 2)
    const leaseCaptured = [];
    try {
      await runInSavepoint(tx, 'sp_cap_lease', async (sp) => {
        const recSp = createExplainRecorder(sp, leaseCaptured);
        const wb = await claimNextPhase1BWorkBatchForTest(recSp, { runKey: expiredRun, claimedBy: 'exp-w2', leaseToken: 'exp-tok2', leaseSeconds: 300 });
        assert.ok(wb && Number(wb.batch_no) >= 20);
        throw ROLLBACK_SENTINEL;
      });
    } catch (err) { if (err !== ROLLBACK_SENTINEL) throw err; }
    const leaseEntry = leaseCaptured.find((c) => /lease_until\s*<\s*NOW\(\)/i.test(c.strings.join(' ')));
    assert.ok(leaseEntry, 'Expected Step 2 expired-lease recovery query to be captured');
    const leaseExp = await runSavepointWarmedExplain(tx, 'sp_exp_lease', leaseEntry);
    const leaseAn = assertExplainPerfLock(leaseExp, {
      label: 'Mig017 idx_p1b_wb_claimed_lease (expired-lease recovery)',
      cpuScale, maxBaseMs: 25, maxTempWrittenBlocks: 0,
      requiredIndex: ['idx_p1b_wb_claimed_lease'],
      requiredNodeTypes: ['Index Scan', 'LockRows'],
      forbidSeqScanTables: ['phase1b_work_batches']
    });
    assert.equal(leaseAn.nodeTypes.includes('Sort'), false, `idx_p1b_wb_claimed_lease must have 0 Sort nodes: [${leaseAn.nodeTypes.join(', ')}]`);

    // 3. uq_p1b_wb_run_batch on cleanupPhase1BWorkBatchesForRun
    const cleanupCaptured = [];
    try {
      await runInSavepoint(tx, 'sp_cap_cleanup', async (sp) => {
        const recSp = createExplainRecorder(sp, cleanupCaptured);
        const n = await cleanupPhase1BWorkBatchesForRun(recSp, targetRun);
        assert.equal(n, 35);
        throw ROLLBACK_SENTINEL;
      });
    } catch (err) { if (err !== ROLLBACK_SENTINEL) throw err; }
    const cleanupEntry = cleanupCaptured.find((c) => /DELETE FROM public\.phase1b_work_batches/i.test(c.strings.join(' ')));
    assert.ok(cleanupEntry, 'Expected DELETE phase1b_work_batches query from cleanupPhase1BWorkBatchesForRun');
    const cleanupExp = await runSavepointWarmedExplain(tx, 'sp_exp_cleanup', cleanupEntry);
    assertExplainPerfLock(cleanupExp, {
      label: 'Mig017 cleanupPhase1BWorkBatchesForRun uq_p1b_wb_run_batch',
      cpuScale, maxBaseMs: 25, maxTempWrittenBlocks: 0,
      requiredIndex: ['uq_p1b_wb_run_batch'],
      forbidSeqScanTables: ['phase1b_work_batches']
    });

    // 4. idx_p1b_wb_workspace_created on scoped retention (0 Sort, LIMIT 10 over 120 old wsExp rows)
    const wsRetCaptured = [];
    try {
      await runInSavepoint(tx, 'sp_cap_ws_ret', async (sp) => {
        const recSp = createExplainRecorder(sp, wsRetCaptured);
        await deleteStalePhase1BWorkBatchesBatch(recSp, { workspaceId: wsExp, ttlHours: 24, lim: 10, dryRun: false });
        throw ROLLBACK_SENTINEL;
      });
    } catch (err) { if (err !== ROLLBACK_SENTINEL) throw err; }
    assert.equal(wsRetCaptured.length, 1);
    const wsRetExp = await runSavepointWarmedExplain(tx, 'sp_exp_ws_ret', wsRetCaptured[0]);
    const wsRetAn = assertExplainPerfLock(wsRetExp, {
      label: 'Mig017 scoped retention idx_p1b_wb_workspace_created',
      cpuScale, maxBaseMs: 25, maxTempWrittenBlocks: 0,
      requiredIndex: ['idx_p1b_wb_workspace_created'],
      requiredNodeTypes: ['Index Scan'],
      forbidSeqScanTables: ['phase1b_work_batches']
    });
    assert.equal(wsRetAn.nodeTypes.includes('Sort'), false, `Scoped retention must have 0 Sort nodes: [${wsRetAn.nodeTypes.join(', ')}]`);

    // 5. idx_p1b_wb_created_at on global (workspace_id IS NULL) retention (0 Sort, LIMIT 10 over 720 old rows)
    const glRetCaptured = [];
    try {
      await runInSavepoint(tx, 'sp_cap_gl_ret', async (sp) => {
        const recSp = createExplainRecorder(sp, glRetCaptured);
        await deleteStalePhase1BWorkBatchesBatch(recSp, { workspaceId: null, ttlHours: 24, lim: 10, dryRun: false });
        throw ROLLBACK_SENTINEL;
      });
    } catch (err) { if (err !== ROLLBACK_SENTINEL) throw err; }
    assert.equal(glRetCaptured.length, 1);
    const glRetExp = await runSavepointWarmedExplain(tx, 'sp_exp_gl_ret', glRetCaptured[0]);
    const glRetAn = assertExplainPerfLock(glRetExp, {
      label: 'Mig017 global retention idx_p1b_wb_created_at',
      cpuScale, maxBaseMs: 25, maxTempWrittenBlocks: 0,
      requiredIndex: ['idx_p1b_wb_created_at'],
      requiredNodeTypes: ['Index Scan'],
      forbidSeqScanTables: ['phase1b_work_batches']
    });
    assert.equal(glRetAn.nodeTypes.includes('Sort'), false, `Global retention must have 0 Sort nodes: [${glRetAn.nodeTypes.join(', ')}]`);

    // 6. Preserved valid idx_cbp_hashtext_mod20 & idx_wctp_active_mod20
    const preserved = await tx`
      SELECT c.relname, i.indisvalid
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname IN ('idx_cbp_hashtext_mod20', 'idx_wctp_active_mod20')
      ORDER BY c.relname ASC;
    `;
    assert.deepEqual(
      preserved.map((r) => [r.relname, r.indisvalid]),
      [['idx_cbp_hashtext_mod20', true], ['idx_wctp_active_mod20', true]],
      'Preserved idx_cbp_hashtext_mod20 & idx_wctp_active_mod20 must remain present and indisvalid=TRUE'
    );
  });
}

export async function runMig017Pr13ExplainAndSeedingPg16Tests(sql) {
  await proveRealPg16SeedingLifecycle(sql);
  await proveMig017SplitIndexExplains(sql);
}

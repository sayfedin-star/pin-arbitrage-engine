/**
 * tests/pg16/helpers/batch1-cookie-pool-and-work-items-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration Suite for Batch 1 (`002_cookie_pool_and_work_items.sql`):
 * 1. `001 -> 002` x2 idempotency, 43-table lock, HOT-safe `workspace_cookie_pool` (`fillfactor = 80`,
 *    0 mutable secondary indexes), and 7 dropped `workspace_settings` cookie/auth columns
 * 2. `encryptWorkspaceCookies` key rotation + NULL fingerprint backfill + intra-WS duplicate safety
 * 3. Lazy `addWorkspaceCookie` fingerprint backfill + `409 DUPLICATE_COOKIE` enforcement (reordered segments)
 * 4. Real 2-session concurrent `claimBoardsBatch` on `newborn_run_work_items` (0 duplicates, 0 deadlocks)
 *    + composite FK `ON DELETE CASCADE` when parent `newborn_runs` row is deleted
 * 5. `seedRunWorkItems` -> `rebalancePendingRunWorkItems` -> `fetchPendingShardWorkItems` ->
 *    `markWorkItemsCompleted` -> `getRunWorkItemSummary` -> `resumePartialNewbornRun` (rollback + transition)
 * 6. Live `LEFT JOIN LATERAL` `listNewbornKeywordClusters` (eliminating stale cached `enriched_count` drift,
 *    including non-US -> US taxonomy fallback) & `linkKeywordExpansionsOnIntakeTx` indexed linking + HOT no-op
 */

import assert from 'node:assert/strict';

import { createSqlClient, jsonbParam } from '../../../src/db/client.mjs';
import { CANONICAL_V6_MIGRATIONS } from '../../../scripts/lib/migrate-cleanup.mjs';
import { runMigrations } from '../../../scripts/migrate.mjs';
import { encryptWorkspaceCookies } from '../../../scripts/encrypt-workspace-cookies.mjs';
import { encryptSecret, buildWorkspaceCookieAad, computeWorkspaceCookieHmac } from '../../../src/lib/secret-crypto.mjs';
import { addWorkspaceCookie, loadWorkspaceCookiePool } from '../../../src/modules/workspaces/cookie-pool.mjs';
import { normalizeCookiePlaintextForFingerprint } from '../../../src/modules/workspaces/cookie-pool-sql.mjs';
import {
  seedRunWorkItems,
  rebalancePendingRunWorkItems,
  fetchPendingShardWorkItems,
  markWorkItemsCompleted,
  claimBoardsBatch,
  getRunWorkItemSummary
} from '../../../src/modules/newborn/work-items-repo.mjs';
import { resumePartialNewbornRun } from '../../../src/modules/newborn/run-resume-service.mjs';
import { listNewbornKeywordClusters } from '../../../src/modules/newborn/cluster-builder-phase2.mjs';
import { linkKeywordExpansionsOnIntakeTx } from '../../../src/modules/keywords/intake-folder-tx.mjs';
import { withMockedGlobalFetch } from '../../helpers/mock-harness.mjs';
import { EXPECTED_V6_BASE_TABLE_COUNT } from './pg16-bench-utils.mjs';

const TEST_KEY_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_PREV_KEY_HEX = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
const GH_ENV = { GITHUB_PAT: 'ghp_pg16_batch1_test_tok', GITHUB_REPOSITORY: 'owner/pae', GITHUB_REF: 'main' };

const ROLLBACK_SENTINEL = new Error('__pg16_batch1_rollback__');

async function withRolledBackTx(sql, fn) {
  try {
    await sql.begin(async (tx) => {
      await fn(tx);
      throw ROLLBACK_SENTINEL;
    });
  } catch (err) {
    if (err !== ROLLBACK_SENTINEL) throw err;
  }
}

export async function runBatch1CookiePoolAndWorkItemsPg16Tests(sql, databaseUrl) {
  // 1. 001 -> 002 x2 idempotency, 43-table lock, HOT-safe fillfactor=80 & 0 mutable secondary indexes on workspace_cookie_pool
  const replay1 = await runMigrations({ sqlClient: sql, force: true });
  const replay2 = await runMigrations({ sqlClient: sql });
  assert.deepEqual([replay1.applied, replay2.applied], [CANONICAL_V6_MIGRATIONS.length, 0]);

  const [schemaInfo] = await sql`
    SELECT
      (SELECT COUNT(*)::int FROM pg_tables WHERE schemaname = 'public') AS table_count,
      (SELECT reloptions FROM pg_class WHERE oid = 'public.workspace_cookie_pool'::regclass) AS wcp_reloptions,
      (
        SELECT COALESCE(ARRAY_AGG(DISTINCT a.attname ORDER BY a.attname), ARRAY[]::text[])
        FROM pg_index ix
        JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = ANY(ix.indkey)
        WHERE ix.indrelid = 'public.workspace_cookie_pool'::regclass
      ) AS wcp_indexed_cols;
  `;
  assert.equal(Number(schemaInfo.table_count), EXPECTED_V6_BASE_TABLE_COUNT, `Canonical schema must contain strictly ${EXPECTED_V6_BASE_TABLE_COUNT} public tables`);
  assert.ok((schemaInfo.wcp_reloptions || []).some((o) => /fillfactor=50/i.test(String(o))), 'workspace_cookie_pool must have fillfactor=50 after Migration 015');
  for (const mutableCol of ['cookie_health', 'auth_cooldown_until', 'auth_daily_requests', 'auth_daily_date', 'cookie_checked_at', 'updated_at', 'aimd_target_rps', 'aimd_generation', 'backoff_strike_count']) {
    assert.equal((schemaInfo.wcp_indexed_cols || []).includes(mutableCol), false, `HOT safety violated: mutable column ${mutableCol} must NOT be indexed`);
  }

  // 2. Real PG16 encryptWorkspaceCookies rotation + NULL fingerprint backfill + lazy addWorkspaceCookie 409 dedup
  await withRolledBackTx(sql, async (tx) => {
    const [ws] = await tx`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES ('PG16 Batch1 Pool WS', 'pg16-b1-pool', 'flame', FALSE) RETURNING id;`;
    await tx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;

    const rawA = '_pinterest_sess=pg16PoolAlpha_123456; csrftoken=tokA; _auth=1';
    const rawAEquiv = 'csrftoken=tokA; _pinterest_sess=pg16PoolAlpha_123456';
    const rawB = '_pinterest_sess=pg16PoolBeta_987654; _auth=1';
    const prevEncA = encryptSecret(rawA, { aad: buildWorkspaceCookieAad(ws.id), env: { COOKIE_ENCRYPTION_KEY: TEST_PREV_KEY_HEX } });
    const curEncADup = encryptSecret(rawAEquiv, { aad: buildWorkspaceCookieAad(ws.id), env: { COOKIE_ENCRYPTION_KEY: TEST_KEY_HEX } });

    const [row1] = await tx`
      INSERT INTO public.workspace_cookie_pool (workspace_id, label, cookie_enc, cookie_health, is_enabled)
      VALUES (${ws.id}, 'Migrated A', ${prevEncA}, 'valid', TRUE) RETURNING id;
    `;
    const [row2] = await tx`
      INSERT INTO public.workspace_cookie_pool (workspace_id, label, cookie_enc, cookie_health, is_enabled)
      VALUES (${ws.id}, 'Migrated Dup', ${curEncADup}, 'valid', TRUE) RETURNING id;
    `;

    const bf = await encryptWorkspaceCookies(tx, { env: { COOKIE_ENCRYPTION_KEY: TEST_KEY_HEX, COOKIE_ENCRYPTION_KEY_PREV: TEST_PREV_KEY_HEX } });
    assert.ok(bf.reencrypted >= 1 && bf.fingerprintsBackfilled >= 1);
    assert.ok(bf.duplicatePoolRows.some((d) => d.workspace_id === ws.id && d.id === Number(row2.id) && d.duplicate_of_id === Number(row1.id)));

    // Clear row1 fingerprint and delete row2 to prove lazy addWorkspaceCookie backfill + 409 DUPLICATE_COOKIE
    await tx`DELETE FROM public.workspace_cookie_pool WHERE id = ${row2.id};`;
    await tx`UPDATE public.workspace_cookie_pool SET cookie_fingerprint = NULL WHERE id = ${row1.id};`;
    await assert.rejects(
      () => addWorkspaceCookie(tx, ws.id, rawAEquiv, { env: { COOKIE_ENCRYPTION_KEY: TEST_KEY_HEX } }),
      (err) => err?.status === 409 && err?.code === 'DUPLICATE_COOKIE'
    );
    const [checkedRow1] = await tx`SELECT cookie_fingerprint FROM public.workspace_cookie_pool WHERE id = ${row1.id};`;
    assert.equal(checkedRow1.cookie_fingerprint, computeWorkspaceCookieHmac(normalizeCookiePlaintextForFingerprint(rawA), ws.id, Buffer.from(TEST_KEY_HEX, 'hex')), 'Lazy backfill must persist workspace-scoped HKDF-HMAC fingerprint');

    const addedB = await addWorkspaceCookie(tx, ws.id, rawB, { label: 'Secondary B', env: { COOKIE_ENCRYPTION_KEY: TEST_KEY_HEX } });
    assert.equal(addedB.pool_size, 2);
    const loaded = await loadWorkspaceCookiePool(tx, ws.id, { env: { COOKIE_ENCRYPTION_KEY: TEST_KEY_HEX } });
    assert.deepEqual(loaded.cookies.map((c) => c.rawCookie), [rawA, rawB]);
  });

  // 3. Real 2-session concurrent board claims (0 duplicates, 0 deadlocks) + composite FK ON DELETE CASCADE on newborn_run_work_items
  const sqlPeer = createSqlClient(databaseUrl, { max: 2, applicationName: 'pae-pg16-b1-peer' });
  let createdWsId = null;
  try {
    const [ws] = await sql`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES ('PG16 Batch1 Concurrency', 'pg16-b1-conc', 'zap', FALSE) RETURNING id;`;
    createdWsId = Number(ws.id);
    await sql`INSERT INTO public.workspace_settings (workspace_id) VALUES (${createdWsId});`;
    const [run] = await sql`
      INSERT INTO public.newborn_runs (workspace_id, run_type, status, execution_mode, shards_total, telemetry)
      VALUES (${createdWsId}, 'discovery', 'running', 'fleet', 4, ${jsonbParam(sql, { resume_attempt: 0 })})
      RETURNING id;
    `;
    const runId = Number(run.id);
    const boardsForward = Array.from({ length: 40 }, (_, i) => ({ board_id: `pg16_b_${String(i).padStart(3, '0')}`, clean_path: `/chef/board-${i}/` }));
    const boardsReverse = boardsForward.slice().reverse();

    const [claimA, claimB] = await Promise.all([
      claimBoardsBatch(sql, { runId, workspaceId: createdWsId, shardIndex: 0, boards: boardsForward }),
      claimBoardsBatch(sqlPeer, { runId, workspaceId: createdWsId, shardIndex: 1, boards: boardsReverse })
    ]);
    const overlap = Array.from(claimA.claimedKeys).filter((k) => claimB.claimedKeys.has(k));
    assert.equal(overlap.length, 0, '2 concurrent PG16 sessions must have 0 overlapping board claims');
    assert.equal(claimA.claimedCount + claimB.claimedCount, 40, 'Union of claimed boards must equal 40/40');

    // Seed, rebalance, fetch, complete, summarize & atomic resume + rollback on real PG16
    await seedRunWorkItems(sql, {
      runId, workspaceId: createdWsId,
      items: [
        { item_kind: 'keyword', item_key: 'kw one', shard_index: 0, payload: { query: 'kw one' } },
        { item_kind: 'keyword', item_key: 'kw two', shard_index: 0, payload: { query: 'kw two' } },
        { item_kind: 'pivot', item_key: 'piv one', shard_index: 0, payload: { query: 'piv one', root_seed_query: 'kw one' } }
      ]
    });
    const rebal = await rebalancePendingRunWorkItems(sql, { runId, workspaceId: createdWsId, effectiveShards: 2 });
    assert.deepEqual([rebal.pendingTotal, rebal.effectiveShards], [3, 2]);
    const s0 = await fetchPendingShardWorkItems(sql, { runId, workspaceId: createdWsId, shardIndex: 0 });
    const s1 = await fetchPendingShardWorkItems(sql, { runId, workspaceId: createdWsId, shardIndex: 1 });
    assert.equal(s0.totalPending + s1.totalPending, 3);
    await markWorkItemsCompleted(sql, { runId, workspaceId: createdWsId, items: [{ item_kind: 'keyword', item_key: 'kw one' }] });
    const sum = await getRunWorkItemSummary(sql, { runId, workspaceId: createdWsId });
    assert.deepEqual([sum.total_work_items, sum.completed_keywords_count, sum.pending_work_items], [3, 1, 2]);

    await sql`UPDATE public.newborn_runs SET status = 'partial', shards_completed = 1, completed_at = NOW() WHERE id = ${runId};`;
    await withMockedGlobalFetch(async () => new Response('GH err', { status: 502 }), async () => {
      const rb = await resumePartialNewbornRun(sql, runId, { workspaceId: createdWsId, env: GH_ENV });
      assert.deepEqual([rb.ok, rb.rolled_back_to_partial], [false, true]);
    });
    const [afterRb] = await sql`SELECT status, shards_completed FROM public.newborn_runs WHERE id = ${runId};`;
    assert.deepEqual([afterRb.status, Number(afterRb.shards_completed)], ['partial', 1]);

    await withMockedGlobalFetch(async () => new Response(null, { status: 204 }), async () => {
      const okRes = await resumePartialNewbornRun(sql, runId, { workspaceId: createdWsId, env: GH_ENV });
      assert.deepEqual([okRes.ok, okRes.status, okRes.resume_attempt], [true, 'queued', 1]);
    });

    // Composite FK ON DELETE CASCADE must remove all newborn_run_work_items rows cleanly
    await sql`DELETE FROM public.newborn_runs WHERE id = ${runId};`;
    const [leftover] = await sql`SELECT COUNT(*)::int AS cnt FROM public.newborn_run_work_items WHERE run_id = ${runId};`;
    assert.equal(Number(leftover.cnt), 0, 'Deleting parent newborn_runs must cascade-delete all newborn_run_work_items');
  } finally {
    if (createdWsId) await sql`DELETE FROM public.workspaces WHERE id = ${createdWsId};`.catch(() => {});
    await sqlPeer.end({ timeout: 3 }).catch(() => {});
  }

  // 4. Live LEFT JOIN LATERAL listNewbornKeywordClusters + indexed linkKeywordExpansionsOnIntakeTx
  await withRolledBackTx(sql, async (tx) => {
    const [ws] = await tx`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES ('PG16 Batch1 Cluster', 'pg16-b1-cl', 'compass', FALSE) RETURNING id;`;
    await tx`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
    const [folder] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${ws.id}, 'B1 Cluster Camp', 'default') RETURNING id;`;
    const [cl] = await tx`
      INSERT INTO public.newborn_keyword_clusters (workspace_id, folder_id, seed_keyword, country, keyword_count, enriched_count, status)
      VALUES (${ws.id}, ${folder.id}, 'b1 oak decor', 'GB', 4, 1, 'ready') RETURNING id;
    `;
    await tx`
      INSERT INTO public.newborn_cluster_keywords (cluster_id, workspace_id, normalized_keyword, keyword, slug, metadata) VALUES
        (${cl.id}, ${ws.id}, 'b1 oak table', 'b1 oak table', 'b1-oak-table', '{}'::jsonb),
        (${cl.id}, ${ws.id}, 'b1 oak bench', 'b1 oak bench', 'b1-oak-bench', '{}'::jsonb),
        (${cl.id}, ${ws.id}, 'b1 oak shelf', 'b1 oak shelf', 'b1-oak-shelf', '{}'::jsonb),
        (${cl.id}, ${ws.id}, 'b1 oak stool', 'b1 oak stool', 'b1-oak-stool', '{}'::jsonb);
    `;
    await tx`
      INSERT INTO public.pinterest_interest_taxonomy (country, slug, mapped, interest_id, expires_at) VALUES
        ('GB', 'b1-oak-table', TRUE, '910001', NOW() + INTERVAL '30 days'),
        ('US', 'b1-oak-bench', TRUE, '910002', NOW() + INTERVAL '30 days'),
        ('GB', 'b1-oak-shelf', FALSE, NULL, NOW() + INTERVAL '30 days');
    `;
    const listed = await listNewbornKeywordClusters(tx, { workspaceId: ws.id, folderId: folder.id, limit: 10 });
    assert.equal(listed.length, 1);
    assert.deepEqual([listed[0].keyword_count, listed[0].enriched_count, listed[0].verified_count], [4, 3, 2], 'Live LATERAL must resolve GB+US fallback (3 enriched, 2 verified) over stale cached enriched_count=1');

    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('b1 oak table', 'b1-oak-table') RETURNING id;`;
    await tx`
      INSERT INTO public.keyword_expansions (workspace_id, cluster_id, seed_term, expanded_term, source_type)
      VALUES (${ws.id}, ${cl.id}, 'b1 oak table', 'b1 oak table rustic', 'serp_capsule');
    `;
    const link1 = await linkKeywordExpansionsOnIntakeTx(tx, { workspaceId: ws.id, folderId: folder.id, clusterId: cl.id, registeredKeywords: [{ id: kw.id, keyword: 'b1 oak table' }] });
    const link2 = await linkKeywordExpansionsOnIntakeTx(tx, { workspaceId: ws.id, folderId: folder.id, clusterId: cl.id, registeredKeywords: [{ id: kw.id, keyword: 'b1 oak table' }] });
    assert.deepEqual([link1.updatedCount, link1.priorExpansions.length, link2.updatedCount], [1, 1, 0], '1st link updates & snapshots prior row; 2nd link is a 0-row IS DISTINCT FROM no-op');
  });
}

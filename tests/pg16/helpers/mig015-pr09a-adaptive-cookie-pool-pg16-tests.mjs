/**
 * tests/pg16/helpers/mig015-pr09a-adaptive-cookie-pool-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Verification Suite for PR-09A Migration 015 (<= 490 NL, LF-only, 0 node:fs):
 *  (a) Clean-slate 001..015 2-pass & --force x2 idempotency (0 attnum churn), plus rolled-back
 *      pre-015 $mig012_guard$ / $mig015_ws$ simulation (legacy 4 -> NULL once; non-4 preserved;
 *      post-015 explicit 4, 12, NULL preserved across --force replays).
 *  (b) DB CHECK constraints & storage tuning: workspace_settings [NULL, 1..20] vs 23514 on [0,-1,21];
 *      workspace_cookie_pool fillfactor=50, autovacuum 5/0.05, AIMD CHECK bounds [0.25..10.0], >=1, >=0,
 *      and 0 secondary indexes on mutable AIMD/health/cooldown columns.
 *  (c) Real 2-session concurrent casUpdateCookieAimdSql 429 race at aimd_generation=7 (1 winner 2.0->1.0,
 *      gen=8, graduated 15s cooldown; peer gets won=false with row gen=8 & rps=1.0).
 *  (d) Real PG16 HKDF-HMAC dual-key rotation + legacy SHA-256 upgrade via encryptWorkspaceCookies &
 *      lazy addWorkspaceCookie + WS1 !== WS2 distinct HMACs for identical cookie.
 *  (e) Real PG16 2-session concurrent claimPhase1AKeywordLeaseBatch (FOR UPDATE SKIP LOCKED, 0 overlap,
 *      0 deadlocks), warmed EXPLAIN proving idx_wk_active_lease_claim usage, and forced-throw
 *      runPhase1AWorkStealingSweep proving COUNT(*) WHERE crawl_lease_token IS NOT NULL === 0.
 */

import assert from 'node:assert/strict';

import { createSqlClient, runInSavepoint } from '../../../src/db/client.mjs';
import { CANONICAL_V6_MIGRATIONS } from '../../../scripts/lib/migrate-cleanup.mjs';
import { applyMigration, getMigrationFiles, runMigrations } from '../../../scripts/migrate.mjs';
import {
  buildWorkspaceCookieAad,
  encryptSecret,
  computeWorkspaceCookieHmac
} from '../../../src/lib/secret-crypto.mjs';
import {
  computeCookieFingerprint,
  normalizeCookiePlaintextForFingerprint
} from '../../../src/modules/workspaces/cookie-pool-sql.mjs';
import { addWorkspaceCookie } from '../../../src/modules/workspaces/cookie-pool.mjs';
import { casUpdateCookieAimdSql } from '../../../src/modules/workspaces/auth-session-sql.mjs';
import { encryptWorkspaceCookies } from '../../../scripts/encrypt-workspace-cookies.mjs';
import {
  claimPhase1AKeywordLeaseBatch,
  runPhase1AWorkStealingSweep
} from '../../../scripts/lib/keyword-velocity-lease-queue.mjs';
import { loadPhase1AWorkStealingWorkspaces } from '../../../scripts/lib/keyword-velocity-pools.mjs';
import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_mig015_rollback__');
const KEY_CUR_HEX = '66'.repeat(32);
const KEY_PREV_HEX = '77'.repeat(32);
const KEY_CUR_BUF = Buffer.from(KEY_CUR_HEX, 'hex');
const KEY_PREV_BUF = Buffer.from(KEY_PREV_HEX, 'hex');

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

async function createIsoWs(db, slug) {
  const [ws] = await db`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`Mig015 ${slug}`}, ${slug}, 'zap', FALSE)
    RETURNING id;
  `;
  await db`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return Number(ws.id);
}

async function assert23514(tx, spName, constraintName, fn) {
  await assert.rejects(
    () => runInSavepoint(tx, spName, fn),
    (err) => {
      if (String(err?.code || '') !== '23514') return false;
      const seen = String(err?.constraint_name || err?.constraint || '');
      return !seen || seen === constraintName;
    },
    `${spName}: expected SQLSTATE 23514 (${constraintName})`
  );
}

async function readAttnums(sql, tableName) {
  const rows = await sql`
    SELECT a.attname, a.attnum::int AS attnum
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = ${tableName} AND a.attnum > 0 AND NOT a.attisdropped
    ORDER BY a.attnum ASC;
  `;
  return rows.map((r) => `${r.attname}:${r.attnum}`);
}

async function proveMigrationIdempotencyAndPromotion(sql) {
  assert.ok(CANONICAL_V6_MIGRATIONS.length >= 15);
  assert.deepEqual(CANONICAL_V6_MIGRATIONS.find((m) => m.version === '015'), { version: '015', name: 'adaptive_cookie_pool_and_lease_index' });

  const sfx = Date.now().toString(36);
  const wsIds = [];
  try {
    const wsPost4 = await createIsoWs(sql, `m15-post4-${sfx}`);
    const wsPost12 = await createIsoWs(sql, `m15-post12-${sfx}`);
    const wsPostNull = await createIsoWs(sql, `m15-postnull-${sfx}`);
    wsIds.push(wsPost4, wsPost12, wsPostNull);
    await sql`UPDATE public.workspace_settings SET auth_max_concurrent_shards_per_cookie = 4 WHERE workspace_id = ${wsPost4};`;
    await sql`UPDATE public.workspace_settings SET auth_max_concurrent_shards_per_cookie = 12 WHERE workspace_id = ${wsPost12};`;
    await sql`UPDATE public.workspace_settings SET auth_max_concurrent_shards_per_cookie = NULL WHERE workspace_id = ${wsPostNull};`;

    const wsAttBefore = await readAttnums(sql, 'workspace_settings');
    const wcpAttBefore = await readAttnums(sql, 'workspace_cookie_pool');
    const force1 = await runMigrations({ sqlClient: sql, force: true });
    const force2 = await runMigrations({ sqlClient: sql, force: true });
    const idlePass = await runMigrations({ sqlClient: sql });
    assert.deepEqual([force1.applied, force2.applied, idlePass.applied], [CANONICAL_V6_MIGRATIONS.length, CANONICAL_V6_MIGRATIONS.length, 0]);
    assert.deepEqual(await readAttnums(sql, 'workspace_settings'), wsAttBefore, '0 attnum churn on workspace_settings');
    assert.deepEqual(await readAttnums(sql, 'workspace_cookie_pool'), wcpAttBefore, '0 attnum churn on workspace_cookie_pool');

    const postRows = await sql`
      SELECT workspace_id, auth_max_concurrent_shards_per_cookie AS cap
      FROM public.workspace_settings WHERE workspace_id = ANY(${wsIds}::int[]);
    `;
    const byW = new Map(postRows.map((r) => [Number(r.workspace_id), r.cap === null ? null : Number(r.cap)]));
    assert.deepEqual([byW.get(wsPost4), byW.get(wsPost12), byW.get(wsPostNull)], [4, 12, null]);

    // Rolled-back TX simulation of pre-015 state: legacy 4 -> NULL once, non-4 (3, 6) preserved, post-015 explicit 4 & 12 preserved
    const migFiles = getMigrationFiles();
    const mig012 = migFiles.find((m) => m.version === '012');
    const mig015 = migFiles.find((m) => m.version === '015');
    assert.ok(mig012 && mig015);
    await withRolledBackTx(sql, async (tx) => {
      await tx`ALTER TABLE public.workspace_cookie_pool DROP COLUMN aimd_target_rps;`;
      const wsLeg4 = await createIsoWs(tx, `m15-leg4-${sfx}`);
      const wsLeg3 = await createIsoWs(tx, `m15-leg3-${sfx}`);
      const wsLeg6 = await createIsoWs(tx, `m15-leg6-${sfx}`);
      await tx`UPDATE public.workspace_settings SET auth_max_concurrent_shards_per_cookie = 4 WHERE workspace_id = ${wsLeg4};`;
      await tx`UPDATE public.workspace_settings SET auth_max_concurrent_shards_per_cookie = 3 WHERE workspace_id = ${wsLeg3};`;
      await tx`UPDATE public.workspace_settings SET auth_max_concurrent_shards_per_cookie = 6 WHERE workspace_id = ${wsLeg6};`;

      await applyMigration(tx, mig012);
      await applyMigration(tx, mig015);
      const afterFirst = await tx`
        SELECT workspace_id, auth_max_concurrent_shards_per_cookie AS cap
        FROM public.workspace_settings WHERE workspace_id = ANY(${[wsLeg4, wsLeg3, wsLeg6]}::int[]);
      `;
      const m1 = new Map(afterFirst.map((r) => [Number(r.workspace_id), r.cap === null ? null : Number(r.cap)]));
      assert.deepEqual([m1.get(wsLeg4), m1.get(wsLeg3), m1.get(wsLeg6)], [null, 3, 6], '$mig015_ws$ promotes legacy 4->NULL once and preserves 3 & 6');

      // Post-015 explicit 4 & 12 survive 012 + 015 replay untouched
      await tx`UPDATE public.workspace_settings SET auth_max_concurrent_shards_per_cookie = 4 WHERE workspace_id = ${wsLeg4};`;
      await tx`UPDATE public.workspace_settings SET auth_max_concurrent_shards_per_cookie = 12 WHERE workspace_id = ${wsLeg6};`;
      await applyMigration(tx, mig012);
      await applyMigration(tx, mig015);
      const afterReplay = await tx`
        SELECT workspace_id, auth_max_concurrent_shards_per_cookie AS cap
        FROM public.workspace_settings WHERE workspace_id = ANY(${[wsLeg4, wsLeg3, wsLeg6]}::int[]);
      `;
      const m2 = new Map(afterReplay.map((r) => [Number(r.workspace_id), r.cap === null ? null : Number(r.cap)]));
      assert.deepEqual([m2.get(wsLeg4), m2.get(wsLeg3), m2.get(wsLeg6)], [4, 3, 12], 'Post-015 explicit 4 & 12 must survive 012+015 replay');
    });
  } finally {
    if (wsIds.length > 0) {
      await sql`DELETE FROM public.workspaces WHERE id = ANY(${wsIds}::int[]) AND is_default = FALSE;`.catch(() => {});
      for (const wid of wsIds) invalidateWorkspaceCaches(wid);
    }
  }
}

async function proveConstraintsAndStorageTuning(sql) {
  const [colMeta] = await sql`
    SELECT is_nullable, column_default
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'workspace_settings'
      AND column_name = 'auth_max_concurrent_shards_per_cookie';
  `;
  assert.deepEqual([colMeta?.is_nullable, colMeta?.column_default], ['YES', null]);

  const [relRow] = await sql`
    SELECT c.reloptions
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'workspace_cookie_pool';
  `;
  const relOpts = Array.isArray(relRow?.reloptions) ? relRow.reloptions : [];
  for (const expected of [
    'fillfactor=50',
    'autovacuum_vacuum_threshold=5',
    'autovacuum_vacuum_scale_factor=0.05',
    'autovacuum_analyze_threshold=5',
    'autovacuum_analyze_scale_factor=0.05'
  ]) {
    assert.ok(relOpts.includes(expected), `workspace_cookie_pool missing reloption ${expected} (got ${relOpts.join(', ')})`);
  }

  const wcpIndexes = await sql`
    SELECT indexname, indexdef
    FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'workspace_cookie_pool';
  `;
  const mutableRe = /\b(aimd_target_rps|aimd_generation|backoff_strike_count|cookie_health|cookie_checked_at|cookie_last_error|auth_cooldown_until|auth_daily_requests|auth_daily_date|updated_at)\b/i;
  for (const idx of wcpIndexes) {
    assert.equal(mutableRe.test(String(idx.indexdef || '')), false, `Mutable column indexed on workspace_cookie_pool: ${idx.indexname}`);
  }

  await withRolledBackTx(sql, async (tx) => {
    const wid = await createIsoWs(tx, `m15-chk-${Date.now().toString(36)}`);
    for (const valid of [null, 1, 4, 12, 20]) {
      await tx`UPDATE public.workspace_settings SET auth_max_concurrent_shards_per_cookie = ${valid} WHERE workspace_id = ${wid};`;
    }
    for (const bad of [0, -1, 21]) {
      await assert23514(tx, `sp_ws_cap_${Math.abs(bad)}`, 'chk_ws_settings_auth_max_shards', async () => {
        await tx`UPDATE public.workspace_settings SET auth_max_concurrent_shards_per_cookie = ${bad} WHERE workspace_id = ${wid};`;
      });
    }
    const enc = encryptSecret('_pinterest_sess=mig015Chk_123456; _auth=1', { aad: buildWorkspaceCookieAad(wid), env: { COOKIE_ENCRYPTION_KEY: KEY_CUR_HEX } });
    const [ck] = await tx`
      INSERT INTO public.workspace_cookie_pool (workspace_id, label, cookie_enc, cookie_health, aimd_target_rps, aimd_generation, backoff_strike_count)
      VALUES (${wid}, 'Chk', ${enc}, 'valid', 2.0, 1, 0) RETURNING id;
    `;
    await assert23514(tx, 'sp_rps_lo', 'chk_wcp_aimd_target_rps', () => tx`UPDATE public.workspace_cookie_pool SET aimd_target_rps = 0.24 WHERE id = ${ck.id};`);
    await assert23514(tx, 'sp_rps_hi', 'chk_wcp_aimd_target_rps', () => tx`UPDATE public.workspace_cookie_pool SET aimd_target_rps = 10.01 WHERE id = ${ck.id};`);
    await assert23514(tx, 'sp_gen_0', 'chk_wcp_aimd_generation', () => tx`UPDATE public.workspace_cookie_pool SET aimd_generation = 0 WHERE id = ${ck.id};`);
    await assert23514(tx, 'sp_str_neg', 'chk_wcp_backoff_strike_count', () => tx`UPDATE public.workspace_cookie_pool SET backoff_strike_count = -1 WHERE id = ${ck.id};`);
  });
}

async function proveConcurrentCasAimdRace(sql, sqlPeer) {
  const sfx = Date.now().toString(36);
  let wid = null;
  try {
    wid = await createIsoWs(sql, `m15-cas-${sfx}`);
    const enc = encryptSecret('_pinterest_sess=mig015CasRace_999999; _auth=1', { aad: buildWorkspaceCookieAad(wid), env: { COOKIE_ENCRYPTION_KEY: KEY_CUR_HEX } });
    const [ck] = await sql`
      INSERT INTO public.workspace_cookie_pool (workspace_id, label, cookie_enc, cookie_health, aimd_target_rps, aimd_generation, backoff_strike_count)
      VALUES (${wid}, 'CAS Race', ${enc}, 'valid', 2.0, 7, 0) RETURNING id;
    `;
    const cid = Number(ck.id);
    const nowMs = Date.now();
    const [r1, r2] = await Promise.all([
      casUpdateCookieAimdSql(sql, wid, cid, { expectedGeneration: 7, nextTargetRps: 1.0, nextStrikeCount: 1, cooldownSec: 15, reason: 'pg16_race_a', nowMs }),
      casUpdateCookieAimdSql(sqlPeer, wid, cid, { expectedGeneration: 7, nextTargetRps: 1.0, nextStrikeCount: 1, cooldownSec: 15, reason: 'pg16_race_b', nowMs })
    ]);
    const winners = [r1, r2].filter((r) => r.won === true);
    const losers = [r1, r2].filter((r) => r.won === false);
    assert.deepEqual([winners.length, losers.length], [1, 1], 'Exactly 1 PG16 session must win gen=7 CAS');
    for (const r of [r1, r2]) {
      assert.deepEqual(
        [r.ok, Number(r.row?.aimd_generation), Number(r.row?.aimd_target_rps), Number(r.row?.backoff_strike_count)],
        [true, 8, 1.0, 1]
      );
      const cdMs = Date.parse(String(r.row?.auth_cooldown_until || ''));
      assert.ok(Number.isFinite(cdMs) && cdMs >= nowMs + 10_000, 'Graduated 15s cooldown must be persisted');
    }
  } finally {
    if (wid) await sql`DELETE FROM public.workspaces WHERE id = ${wid} AND is_default = FALSE;`.catch(() => {});
  }
}

async function provePg16HkdfRotationAndCrossWsIsolation(sql) {
  const sfx = Date.now().toString(36);
  await withRolledBackTx(sql, async (tx) => {
    const wsA = await createIsoWs(tx, `m15-hkdf-a-${sfx}`);
    const wsB = await createIsoWs(tx, `m15-hkdf-b-${sfx}`);
    const rawShared = '_pinterest_sess=mig015HkdfShared_112233; _auth=1';
    const rawSharedReordered = '_auth=1; _pinterest_sess=mig015HkdfShared_112233';
    const rawLegacy = '_pinterest_sess=mig015HkdfLegacy_445566; _auth=1';
    const canonShared = normalizeCookiePlaintextForFingerprint(rawShared);
    const canonLegacy = normalizeCookiePlaintextForFingerprint(rawLegacy);
    const legacyShaShared = computeCookieFingerprint(rawShared);

    const encPrevA = encryptSecret(rawShared, { aad: buildWorkspaceCookieAad(wsA), env: { COOKIE_ENCRYPTION_KEY: KEY_PREV_HEX } });
    const encCurB = encryptSecret(rawShared, { aad: buildWorkspaceCookieAad(wsB), env: { COOKIE_ENCRYPTION_KEY: KEY_CUR_HEX } });
    const encLegacyA = encryptSecret(rawLegacy, { aad: buildWorkspaceCookieAad(wsA), env: { COOKIE_ENCRYPTION_KEY: KEY_CUR_HEX } });

    const [rowA] = await tx`
      INSERT INTO public.workspace_cookie_pool (workspace_id, label, cookie_enc, cookie_fingerprint, cookie_health)
      VALUES (${wsA}, 'PrevA', ${encPrevA}, ${computeWorkspaceCookieHmac(canonShared, wsA, KEY_PREV_BUF)}, 'valid') RETURNING id;
    `;
    const [rowB] = await tx`
      INSERT INTO public.workspace_cookie_pool (workspace_id, label, cookie_enc, cookie_fingerprint, cookie_health)
      VALUES (${wsB}, 'CurB', ${encCurB}, ${legacyShaShared}, 'valid') RETURNING id;
    `;
    const [rowLeg] = await tx`
      INSERT INTO public.workspace_cookie_pool (workspace_id, label, cookie_enc, cookie_fingerprint, cookie_health)
      VALUES (${wsA}, 'LegA', ${encLegacyA}, ${computeCookieFingerprint(rawLegacy)}, 'valid') RETURNING id;
    `;

    const envBoth = { COOKIE_ENCRYPTION_KEY: KEY_CUR_HEX, COOKIE_ENCRYPTION_KEY_PREV: KEY_PREV_HEX };
    const rot1 = await encryptWorkspaceCookies(tx, { env: envBoth });
    assert.ok(rot1.reencrypted >= 1 && rot1.fingerprintsBackfilled >= 3);
    assert.ok(rot1.duplicateWorkspaceGroups.some((g) => Array.isArray(g) && g.includes(wsA) && g.includes(wsB)));

    const rowsAfter = await tx`
      SELECT id, workspace_id, cookie_fingerprint
      FROM public.workspace_cookie_pool
      WHERE id = ANY(${[rowA.id, rowB.id, rowLeg.id]}::int[]);
    `;
    const byId = new Map(rowsAfter.map((r) => [Number(r.id), r.cookie_fingerprint]));
    const expWsA = computeWorkspaceCookieHmac(canonShared, wsA, KEY_CUR_BUF);
    const expWsB = computeWorkspaceCookieHmac(canonShared, wsB, KEY_CUR_BUF);
    assert.equal(byId.get(Number(rowA.id)), expWsA);
    assert.equal(byId.get(Number(rowB.id)), expWsB);
    assert.notEqual(expWsA, expWsB, 'WS1 !== WS2 distinct HKDF-HMACs for identical cookie');
    assert.notEqual(expWsA, legacyShaShared);
    assert.equal(byId.get(Number(rowLeg.id)), computeWorkspaceCookieHmac(canonLegacy, wsA, KEY_CUR_BUF));

    // Lazy addWorkspaceCookie upgrade from legacy SHA-256 + 409 DUPLICATE_COOKIE (tx path)
    await tx`UPDATE public.workspace_cookie_pool SET cookie_fingerprint = ${legacyShaShared} WHERE id = ${rowA.id};`;
    await assert.rejects(
      () => addWorkspaceCookie(tx, wsA, rawSharedReordered, { env: envBoth }),
      (err) => err?.status === 409 && err?.code === 'DUPLICATE_COOKIE'
    );
    const [rechecked] = await tx`SELECT cookie_fingerprint FROM public.workspace_cookie_pool WHERE id = ${rowA.id};`;
    assert.equal(rechecked.cookie_fingerprint, expWsA);
  });

  // P2-1: Real top-level sql.begin pool commits lazy HKDF-HMAC upgrade BEFORE rejecting 409 DUPLICATE_COOKIE
  let wsPool = null;
  try {
    wsPool = await createIsoWs(sql, `m15-hkdf-pool-${sfx}`);
    const rawPool = '_pinterest_sess=mig015RealPoolCommit_778899; _auth=1';
    const rawPoolReordered = '_auth=1; _pinterest_sess=mig015RealPoolCommit_778899';
    const legacyPoolSha = computeCookieFingerprint(rawPool);
    const expPoolHmac = computeWorkspaceCookieHmac(normalizeCookiePlaintextForFingerprint(rawPool), wsPool, KEY_CUR_BUF);
    const encPool = encryptSecret(rawPool, { aad: buildWorkspaceCookieAad(wsPool), env: { COOKIE_ENCRYPTION_KEY: KEY_CUR_HEX } });
    const [poolRow] = await sql`
      INSERT INTO public.workspace_cookie_pool (workspace_id, label, cookie_enc, cookie_fingerprint, cookie_health)
      VALUES (${wsPool}, 'RealPoolLeg', ${encPool}, ${legacyPoolSha}, 'valid') RETURNING id;
    `;
    await assert.rejects(
      () => addWorkspaceCookie(sql, wsPool, rawPoolReordered, { env: { COOKIE_ENCRYPTION_KEY: KEY_CUR_HEX } }),
      (err) => err?.status === 409 && err?.code === 'DUPLICATE_COOKIE'
    );
    const [committedRow] = await sql`SELECT cookie_fingerprint FROM public.workspace_cookie_pool WHERE id = ${poolRow.id};`;
    assert.equal(committedRow.cookie_fingerprint, expPoolHmac, 'Top-level sql.begin must commit lazy HKDF-HMAC backfill before throwing 409');
  } finally {
    if (wsPool) await sql`DELETE FROM public.workspaces WHERE id = ${wsPool} AND is_default = FALSE;`.catch(() => {});
  }
}

async function proveConcurrentWorkStealingExplainAndZeroStranded(sql, sqlPeer) {
  const sfx = Date.now().toString(36);
  let wid = null;
  const kwIds = [];
  try {
    wid = await createIsoWs(sql, `m15-lease-${sfx}`);
    const seedCount = 240;
    const kwNames = Array.from({ length: seedCount }, (_, i) => `mig015_ws_${sfx}_${String(i).padStart(4, '0')}`);
    const insertedKws = await sql`
      INSERT INTO public.tracked_keywords (keyword, category)
      SELECT kw, 'Mig015Test' FROM UNNEST(${kwNames}::text[]) AS kw
      RETURNING id;
    `;
    for (const r of insertedKws) kwIds.push(Number(r.id));
    await sql`
      INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, last_crawled_at)
      SELECT ${wid}, kid, TRUE, NULL FROM UNNEST(${kwIds}::int[]) AS kid;
    `;
    await sql`ANALYZE public.workspace_keywords;`;

    // Warmed EXPLAIN proving idx_wk_active_lease_claim usage on real PG16 with campaign guard & UNNEST exclusion
    await withRolledBackTx(sql, async (tx) => {
      await tx`SET LOCAL enable_seqscan = OFF;`;
      const planRows = await tx`
        EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)
        SELECT wk.workspace_id, wk.keyword_id FROM public.workspace_keywords wk
        WHERE wk.is_active = TRUE AND wk.workspace_id = ANY(${[wid]}::int[])
          AND (wk.crawl_lease_until IS NULL OR wk.crawl_lease_until < NOW())
          AND (
            EXISTS (
              SELECT 1 FROM public.keyword_folder_items kfi
              JOIN public.keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
              WHERE kfi.workspace_id = wk.workspace_id AND kfi.keyword_id = wk.keyword_id AND kfi.is_active = TRUE AND COALESCE(kf.serp_crawl_enabled, TRUE) = TRUE
            )
            OR NOT EXISTS (SELECT 1 FROM public.keyword_folder_items kfi_any WHERE kfi_any.workspace_id = wk.workspace_id AND kfi_any.keyword_id = wk.keyword_id)
          )
          AND NOT EXISTS (
            SELECT 1 FROM UNNEST(${[wid]}::int[], ${[kwIds[0]]}::int[]) AS ex(workspace_id, keyword_id)
            WHERE ex.workspace_id = wk.workspace_id AND ex.keyword_id = wk.keyword_id
          )
        ORDER BY wk.workspace_id, wk.last_crawled_at ASC NULLS FIRST, wk.keyword_id LIMIT 12 FOR UPDATE SKIP LOCKED;`;
      const planText = planRows.map((r) => r['QUERY PLAN']).join('\n');
      assert.ok(planText.includes('idx_wk_active_lease_claim'), `Expected idx_wk_active_lease_claim in PG16 EXPLAIN plan:\n${planText}`);
    });

    // P1-1: Real PG16 serp_crawl_enabled=FALSE exclusion, same-day 'partial' retry & >12 soft-blocked non-starvation
    const [pausedFolder] = await sql`
      INSERT INTO public.keyword_folders (workspace_id, name, serp_crawl_enabled, newborn_crawl_enabled, velocity_tracking_enabled)
      VALUES (${wid}, 'Mig015 Serp Paused', FALSE, FALSE, FALSE) RETURNING id;`;
    const pausedKids = kwIds.slice(0, 5);
    const partialKids = kwIds.slice(5, 8);
    const softBlockKids = new Set(kwIds.slice(8, 23)); // 15 > batchSize(12)
    await sql`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) SELECT ${pausedFolder.id}, ${wid}, kid, TRUE FROM UNNEST(${pausedKids}::int[]) AS kid;`;
    await sql`UPDATE public.workspace_keywords SET last_crawled_at = NOW(), last_crawl_status = 'partial' WHERE workspace_id = ${wid} AND keyword_id = ANY(${partialKids}::int[]);`;
    await sql`UPDATE public.workspace_keywords SET last_crawled_at = NOW(), last_crawl_status = 'ok' WHERE workspace_id = ${wid} AND keyword_id = ANY(${kwIds.slice(30)}::int[]);`;
    const staleBeforeIso = new Date(Date.now() - 3_600_000).toISOString();
    const wsLoad = await loadPhase1AWorkStealingWorkspaces(sql, { workspaceId: wid, totalWorkers: 4, staleBeforeIso });
    assert.equal(wsLoad[0]?.queueDepth, 25, 'loadPhase1AWorkStealingWorkspaces must exclude 5 serp_crawl_enabled=FALSE rows (30 - 5 = 25)');
    const sweptKids = [];
    const sweepRes = await runPhase1AWorkStealingSweep(sql, {
      workspaceIds: [wid], batchSize: 12, staleBeforeIso,
      processBatch: async (rows) => {
        for (const r of rows) {
          const kid = Number(r.keyword_id);
          sweptKids.push(kid);
          if (!softBlockKids.has(kid)) {
            await sql`UPDATE public.workspace_keywords SET last_crawled_at = NOW(), last_crawl_status = 'ok' WHERE workspace_id = ${wid} AND keyword_id = ${kid};`;
          }
        }
      }
    });
    assert.equal(sweepRes.rowsProcessed, 25, 'Must sweep all 25 eligible rows (15 soft-blocked + 3 partial + 7 healthy) without starving past batch 1');
    assert.ok(pausedKids.every((k) => !sweptKids.includes(k)), 'serp_crawl_enabled=FALSE keywords must NEVER be claimed');
    assert.ok(partialKids.every((k) => sweptKids.includes(k)), 'Same-day partial keywords MUST be claimed');

    await sql`DELETE FROM public.keyword_folder_items WHERE folder_id = ${pausedFolder.id};`;
    await sql`UPDATE public.workspace_keywords SET last_crawled_at = NULL, last_crawl_status = 'pending', crawl_lease_token = NULL, crawl_lease_until = NULL WHERE workspace_id = ${wid};`;

    // 2-session concurrent FOR UPDATE SKIP LOCKED claim: 0 overlap, 0 deadlocks
    const tokA = '11111111-1111-4111-8111-111111111111';
    const tokB = '22222222-2222-4222-8222-222222222222';
    const [batchA, batchB] = await Promise.all([
      claimPhase1AKeywordLeaseBatch(sql, { workspaceIds: [wid], leaseToken: tokA, batchSize: 15 }),
      claimPhase1AKeywordLeaseBatch(sqlPeer, { workspaceIds: [wid], leaseToken: tokB, batchSize: 15 })
    ]);
    assert.deepEqual([batchA.length, batchB.length], [15, 15]);
    const setA = new Set(batchA.map((r) => Number(r.keyword_id)));
    const overlap = batchB.filter((r) => setA.has(Number(r.keyword_id)));
    assert.equal(overlap.length, 0, 'Concurrent FOR UPDATE SKIP LOCKED batches must have 0 overlap');

    await sql`UPDATE public.workspace_keywords SET crawl_lease_token = NULL, crawl_lease_until = NULL WHERE workspace_id = ${wid};`;

    // Forced-throw runPhase1AWorkStealingSweep -> COUNT(*) WHERE crawl_lease_token IS NOT NULL === 0
    await assert.rejects(
      () => runPhase1AWorkStealingSweep(sql, {
        workspaceIds: [wid],
        batchSize: 12,
        processBatch: async (rows) => {
          assert.equal(rows.length, 12);
          throw new Error('pg16_forced_worker_crash');
        }
      }),
      /pg16_forced_worker_crash/
    );
    const [stranded] = await sql`
      SELECT COUNT(*)::int AS cnt
      FROM public.workspace_keywords
      WHERE workspace_id = ${wid} AND crawl_lease_token IS NOT NULL;
    `;
    assert.equal(stranded.cnt, 0, 'Forced-throw sweep must leave 0 stranded crawl_lease_token rows');
  } finally {
    if (wid) await sql`DELETE FROM public.workspaces WHERE id = ${wid} AND is_default = FALSE;`.catch(() => {});
    if (kwIds.length > 0) await sql`DELETE FROM public.tracked_keywords WHERE id = ANY(${kwIds}::int[]);`.catch(() => {});
  }
}

export async function runMig015Pr09aAdaptiveCookiePoolPg16Tests(sql, databaseUrl) {
  await proveMigrationIdempotencyAndPromotion(sql);
  await proveConstraintsAndStorageTuning(sql);
  const sqlPeer = createSqlClient(databaseUrl, { max: 2, applicationName: 'pae-pg16-mig015-peer' });
  try {
    await proveConcurrentCasAimdRace(sql, sqlPeer);
    await provePg16HkdfRotationAndCrossWsIsolation(sql);
    await proveConcurrentWorkStealingExplainAndZeroStranded(sql, sqlPeer);
  } finally {
    await sqlPeer.end({ timeout: 5 });
  }
}

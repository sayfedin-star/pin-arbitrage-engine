/**
 * tests/pg16/helpers/pr09b-retention-toast-reclamation-pg16-tests.mjs
 *
 * Real PG16 Integration & Warmed EXPLAIN Suite for PR-09B (`<= 490 NL`, LF-only, 0 `node:fs`):
 *  1. PG16 catalog TOAST & dead-tuple identity (`collectDiskTelemetry` + `GET /api/workspaces/storage`,
 *     0 FSM/VM ghost on `reltoastrelid = 0`, `WS1 !== WS2` `promoted_ads`, 0 cache cross-tenant bleed).
 *  2. Multi-workspace Class C (`pdm`/`kpph`/`chs`), Class B (`ksp` displaced) & Class A (`7d` disabled vs
 *     `30d` enabled promoted TTL + 7-lane global `dryRun` 1:1 parity) with warmed `EXPLAIN` locks
 *     (`idx_pdm_recorded_date`, `idx_kpph_recorded_date_keyset`, `idx_ksp_displaced_retention`, `Hash Join`
 *     on `pin_eval`/`kpph_eval`/`comp_eval`, 0 Nested Loop Join Filter blowups, `LEFT JOIN LATERAL` proof).
 *  3. 2-connection (`sql` + `sql2`) advisory lock mutual exclusion (`706165910`, Fastify `409` + Stage-6
 *     `skipped_lock` + reverse unwind + concurrent `WS2` `200 OK`) & physical `clear-promoted` modes
 *     (`vacuumed_shared`, non-blocking `55P03` `vacuumed_busy`, `truncated` -> `pg_relation_size === 0`).
 */

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createSqlClient, jsonbParam, runInSavepoint } from '../../../src/db/client.mjs';
import { collectDiskTelemetry } from '../../../src/db/disk-telemetry.mjs';
import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import { RETENTION_LOCK_CLASS_ID } from '../../../src/modules/system/retention-locks.mjs';
import { readWorkspacePromotedAdsTelemetry } from '../../../src/modules/system/promoted-reclamation.mjs';
import { runTelemetryRetentionPruner } from '../../../src/modules/system/retention-pruner.mjs';
import { prunePinsDailyMetricsBatch } from '../../../src/modules/system/retention-pruner-pdm-queries.mjs';
import { pruneKeywordPopularPinsHistoryBatch, pruneCompetitorHistorySnapshotsBatch } from '../../../src/modules/system/retention-pruner-shared-queries.mjs';
import { deleteDisplacedSerpPositionsBatch } from '../../../src/modules/system/retention-pruner-queries.mjs';
import { deleteInactivePromotedPinsBatch } from '../../../src/modules/system/retention-pruner-class-a-queries.mjs';
import { runMaintenanceRetention } from '../../../scripts/maintenance-retention.mjs';
import { makeTestApp, makeWsHeaders } from '../../helpers/mock-harness.mjs';
import { measurePg16CpuScale, createExplainRecorder, runWarmedCapturedExplain, assertExplainPerfLock } from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_pr09b_rollback__');

async function withRolledBackTx(sql, fn) {
  try { await sql.begin(async (tx) => { await fn(tx); throw ROLLBACK_SENTINEL; }); }
  catch (err) { if (err !== ROLLBACK_SENTINEL) throw err; }
}

async function createWs(db, slug, { retentionEnabled = false, retentionDays = 95, capturePromotedAds = false } = {}) {
  const [ws] = await db`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES (${`PR09B ${slug}`}, ${slug}, 'database', FALSE) RETURNING id;`;
  await db`INSERT INTO public.workspace_settings (workspace_id, retention_enabled, retention_days, capture_promoted_ads) VALUES (${ws.id}, ${retentionEnabled}, ${retentionDays}, ${capturePromotedAds});`;
  return Number(ws.id);
}

function subtreeHasCteScan(node, cteName) {
  if (!node || typeof node !== 'object') return false;
  if (node['Node Type'] === 'CTE Scan' && node['CTE Name'] === cteName) return true;
  return Array.isArray(node.Plans) && node.Plans.some((c) => subtreeHasCteScan(c, cteName));
}

function inspectEvalPlan(planRoot, evalCteName, candCteName) {
  let hasEvalHashJoin = false;
  const nestedLoopJoinFilterBlowups = [];
  const evalSub = `CTE ${evalCteName}`;
  const walk = (n, activeCte = null) => {
    if (!n || typeof n !== 'object') return;
    const sub = typeof n['Subplan Name'] === 'string' && n['Subplan Name'].startsWith('CTE ') ? n['Subplan Name'] : activeCte;
    if (n['Node Type'] === 'Hash Join' && subtreeHasCteScan(n, evalCteName)) hasEvalHashJoin = true;
    const inTargetScope = sub === 'CTE doomed' || sub === evalSub || subtreeHasCteScan(n, evalCteName) || subtreeHasCteScan(n, candCteName);
    if (inTargetScope && n['Node Type'] === 'Nested Loop' && Number(n['Rows Removed by Join Filter'] || 0) > 0) {
      nestedLoopJoinFilterBlowups.push({ cte: sub, joinFilter: n['Join Filter'] || null, removed: Number(n['Rows Removed by Join Filter']) });
    }
    if (Array.isArray(n.Plans)) for (const c of n.Plans) walk(c, sub);
  };
  walk(planRoot?.Plan);
  return { hasEvalHashJoin, nestedLoopJoinFilterBlowups };
}

async function proveCatalogToastDeadTupleAndStorageIsolation(sql, databaseUrl) {
  const sfx = Date.now().toString(36);
  const ws1 = await createWs(sql, `t1-${sfx}`, { capturePromotedAds: false });
  const ws2 = await createWs(sql, `t2-${sfx}`, { capturePromotedAds: true });
  const pinIds = [];
  let kwIds = [];
  try {
    const [f1, f2] = await sql`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${ws1}, 'S1', 'default'), (${ws2}, 'S2', 'default') RETURNING id;`;
    kwIds = (await sql`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) SELECT ${`pr09b stor kw ${sfx} `} || g::text, ${`pr09b-stor-kw-${sfx}-`} || g::text FROM generate_series(1, 10) AS g RETURNING id;`).map((r) => Number(r.id));

    for (let i = 1; i <= 16; i += 1) {
      const pid = `990910000000${String(i).padStart(6, '0')}`;
      pinIds.push(pid);
      await sql`INSERT INTO public.universal_master_pins (pin_id, title, pin_status, metadata) VALUES (${pid}, ${`Toast ${i}`}, 'live', ${jsonbParam(sql, { pr09b_toast_hex: randomBytes(10240).toString('hex') })});`;
    }
    for (const r of await sql`INSERT INTO public.universal_master_pins (pin_id, title, pin_status) SELECT '990910100000' || LPAD(g::text, 6, '0'), 'Ksp ' || g::text, 'live' FROM generate_series(1, 150) AS g RETURNING pin_id;`) {
      pinIds.push(r.pin_id);
    }

    await sql`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced) SELECT ${ws1}::int, k.id, '990910100000' || LPAD(g::text, 6, '0'), g::int, g::int, FALSE FROM UNNEST(${kwIds}::int[]) AS k(id) CROSS JOIN generate_series(1, 150) AS g;`;
    await sql`DELETE FROM public.keyword_serp_positions WHERE workspace_id = ${ws1} AND keyword_id = ${kwIds[0]} AND rank_position <= 40;`;
    await sql`
      INSERT INTO public.keyword_serp_promoted_pins (workspace_id, keyword_id, ad_identity_key, is_active_latest, advertiser_name)
      SELECT ${ws1}::int, ${kwIds[0]}::int, 'pr09b_s1_ad_' || g::text, FALSE, 'S1' FROM generate_series(1, 6) AS g
      UNION ALL SELECT ${ws2}::int, ${kwIds[0]}::int, 'pr09b_s2_ad_' || g::text, TRUE, 'S2' FROM generate_series(1, 2) AS g;
    `;
    await sql`INSERT INTO public.folder_summary_stats (workspace_id, folder_id, promoted_ads_count, dirty_version) VALUES (${ws1}, ${f1.id}, 6, 1), (${ws2}, ${f2.id}, 2, 1) ON CONFLICT (workspace_id, folder_id) DO UPDATE SET promoted_ads_count = EXCLUDED.promoted_ads_count;`;
    await sql`ANALYZE public.universal_master_pins, public.keyword_serp_positions, public.keyword_serp_promoted_pins;`;
    await sql`SELECT pg_stat_force_next_flush();`;
    await sql`SELECT pg_stat_clear_snapshot();`;

    const catAll = await sql`
      SELECT c.relname AS table_name, c.reltoastrelid::oid::int AS toast_oid,
             pg_total_relation_size(c.oid)::bigint AS total_bytes,
             GREATEST(0, pg_table_size(c.oid) - CASE WHEN c.reltoastrelid <> 0 THEN COALESCE(pg_total_relation_size(c.reltoastrelid), 0) ELSE 0 END)::bigint AS table_bytes,
             CASE WHEN c.reltoastrelid <> 0 THEN COALESCE(pg_total_relation_size(c.reltoastrelid), 0) ELSE 0 END::bigint AS toast_bytes,
             pg_indexes_size(c.oid)::bigint AS index_bytes, COALESCE(st.n_dead_tup, 0)::bigint AS dead_tuples
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_stat_user_tables st ON st.relid = c.oid
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY pg_total_relation_size(c.oid) DESC, c.relname ASC;
    `;
    const zeroToast = catAll.filter((r) => Number(r.toast_oid) === 0);
    assert.ok(zeroToast.some((r) => r.table_name === 'keyword_serp_positions'), 'keyword_serp_positions must have reltoastrelid = 0');
    for (const r of zeroToast) {
      assert.equal(Number(r.toast_bytes), 0, `${r.table_name}: reltoastrelid=0 must report strictly toast_bytes=0`);
      assert.equal(Number(r.table_bytes) + Number(r.toast_bytes) + Number(r.index_bytes), Number(r.total_bytes), `${r.table_name}: byte identity`);
    }

    const snap = await collectDiskTelemetry({ sql, forceRefresh: true });
    assert.equal(snap.top_tables.length, 5);
    assert.equal(Object.hasOwn(snap, 'promoted_ads'), false);
    const catByName = new Map(catAll.slice(0, 5).map((r) => [r.table_name, r]));
    for (const t of snap.top_tables) {
      assert.equal(t.table_bytes + t.toast_bytes + t.index_bytes, t.total_bytes, `${t.table_name}: table+toast+index === total`);
      const cat = catByName.get(t.table_name);
      assert.ok(cat, `${t.table_name} must match PG16 catalog Top-5`);
      assert.deepEqual(
        [t.total_bytes, t.table_bytes, t.toast_bytes, t.index_bytes, t.dead_tuples],
        [Number(cat.total_bytes), Number(cat.table_bytes), Number(cat.toast_bytes), Number(cat.index_bytes), Number(cat.dead_tuples)]
      );
    }
    const umpRow = snap.top_tables.find((t) => t.table_name === 'universal_master_pins');
    const kspRow = snap.top_tables.find((t) => t.table_name === 'keyword_serp_positions');
    assert.ok(umpRow && umpRow.toast_bytes > 0, `universal_master_pins expected toast_bytes > 0, got ${JSON.stringify(umpRow)}`);
    assert.ok(kspRow && kspRow.toast_bytes === 0 && kspRow.dead_tuples >= 40, `keyword_serp_positions expected toast=0 & dead>=40, got ${JSON.stringify(kspRow)}`);

    const [ksppMeta] = await sql`SELECT pg_total_relation_size('public.keyword_serp_promoted_pins'::regclass)::bigint AS rel_bytes, COUNT(*)::int AS total_rows FROM public.keyword_serp_promoted_pins;`;
    const expEst = (n) => Math.round(Number(ksppMeta.rel_bytes) * (n / Math.max(n, Number(ksppMeta.total_rows))));
    const promCap = [];
    const promRec = createExplainRecorder(sql.noRetry || sql, promCap);
    await readWorkspacePromotedAdsTelemetry(new Proxy(promRec, { get: (t, p, r) => (p === 'noRetry' ? t : Reflect.get(t, p, r)) }), ws1);
    const promExp = await runWarmedCapturedExplain(sql, promCap[0], { warmup: 1, samples: 3 });
    const [promNodes, hasRel] = [[], (n, rel) => Boolean(n && typeof n === 'object' && (n['Relation Name'] === rel || (Array.isArray(n.Plans) && n.Plans.some((c) => hasRel(c, rel)))))];
    const walkProm = (n) => { if (!n || typeof n !== 'object') return; promNodes.push(n); if (Array.isArray(n.Plans)) n.Plans.forEach(walkProm); };
    walkProm(promExp.bestPlan?.Plan);
    assert.ok(promNodes.some((n) => n['Relation Name'] === 'pg_class' || n['Index Name'] === 'pg_class_oid_index'), 'promoted telemetry must read pg_class.reltuples');
    const fbInitPlans = promNodes.filter((n) => /^InitPlan\b/.test(String(n['Subplan Name'] || '')) && hasRel(n, 'keyword_serp_promoted_pins'));
    assert.ok(fbInitPlans.length === 1 && Number(fbInitPlans[0]['Actual Loops'] || 0) === 0, 'fallback COUNT(*) InitPlan must stay never-executed (Actual Loops=0) post-ANALYZE');
    const routeSql = createSqlClient(databaseUrl, { max: 4, applicationName: 'pae-pg16-pr09b-storage' });
    const app = makeTestApp({ sql: routeSql });
    try {
      const r1 = await app.inject({ method: 'GET', url: '/api/workspaces/storage', headers: makeWsHeaders(ws1) });
      const r2 = await app.inject({ method: 'GET', url: '/api/workspaces/storage', headers: makeWsHeaders(ws2) });
      assert.deepEqual([r1.statusCode, r2.statusCode], [200, 200]);
      const [b1, b2] = [r1.json(), r2.json()];
      assert.deepEqual([Object.keys(b1).sort(), Object.keys(b2).sort(), b1.workspace_id, b2.workspace_id], [['disk', 'success', 'workspace_id'], ['disk', 'success', 'workspace_id'], ws1, ws2]);
      assert.deepEqual(b1.disk.promoted_ads, { capture_enabled: false, residual_rows: 6, phantom_campaign_count: 6, estimated_bytes: expEst(6) });
      assert.deepEqual(b2.disk.promoted_ads, { capture_enabled: true, residual_rows: 2, phantom_campaign_count: 2, estimated_bytes: expEst(2) });
      assert.ok(b1.disk.promoted_ads.estimated_bytes > b2.disk.promoted_ads.estimated_bytes);
      assert.equal(Object.hasOwn(await collectDiskTelemetry({ sql: routeSql }), 'promoted_ads'), false, '0 cross-tenant bleed into collectDiskTelemetry cache');
    } finally { await app.close(); await routeSql.end({ timeout: 5 }).catch(() => {}); }
  } finally {
    if (pinIds.length > 0) await sql`DELETE FROM public.universal_master_pins WHERE pin_id = ANY(${pinIds}::text[]);`.catch(() => {});
    if (kwIds.length > 0) await sql`DELETE FROM public.tracked_keywords WHERE id = ANY(${kwIds}::int[]);`.catch(() => {});
    await sql`DELETE FROM public.workspaces WHERE id = ANY(${[ws1, ws2]}::int[]);`.catch(() => {});
    invalidateWorkspaceCaches(ws1); invalidateWorkspaceCaches(ws2);
  }
}

async function proveClassCAndClassBPlansAndParity(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const sfx = Date.now().toString(36);
    const ws1 = await createWs(tx, `c1-${sfx}`, { retentionEnabled: true, retentionDays: 60 });
    const ws2 = await createWs(tx, `c2-${sfx}`, { retentionEnabled: false, retentionDays: 60 });
    const ws3 = await createWs(tx, `c3-${sfx}`, { retentionEnabled: true, retentionDays: 120 });
    const [f1, f2, f3] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${ws1}, 'C1', 'default'), (${ws2}, 'C2', 'default'), (${ws3}, 'C3', 'default') RETURNING id;`;
    const [pExclWs1, pExclWs2, pSharedTodayNoPdm, pSharedBothOn] = ['990920000000000001', '990920000000000002', '990920000000000003', '990920000000000004'];

    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, pin_status)
      SELECT '990920100000' || LPAD(g::text, 6, '0'), 'W1 ' || g::text, 'live' FROM generate_series(1, 40) AS g
      UNION ALL SELECT '990920200000' || LPAD(g::text, 6, '0'), 'W2 ' || g::text, 'live' FROM generate_series(1, 40) AS g
      UNION ALL SELECT '990920300000' || LPAD(g::text, 6, '0'), 'KF ' || g::text, 'live' FROM generate_series(1, 350) AS g
      UNION ALL SELECT UNNEST(${[pExclWs1, pExclWs2, pSharedTodayNoPdm, pSharedBothOn]}::text[]), 'Sent', 'live';
    `;
    const kwIds = (await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) SELECT ${`pr09b ckw ${sfx} `} || LPAD(g::text, 2, '0'), ${`pr09b-ckw-${sfx}-`} || LPAD(g::text, 2, '0') FROM generate_series(1, 42) AS g RETURNING id;`).map((r) => Number(r.id));
    const [kwMain, kwMaxOld, kwShared] = [kwIds[0], kwIds[40], kwIds[41]];

    // Class C1 PDM: 40 excl WS1, 40 identical excl WS2, + shared pin added TODAY by WS2(disabled) with 0 PDM rows >= today
    await tx`
      INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key, created_at)
      SELECT ${ws1}::int, 'pin', '990920100000' || LPAD(g::text, 6, '0'), NOW() - INTERVAL '180 days' FROM generate_series(1, 40) AS g
      UNION ALL SELECT ${ws2}::int, 'pin', '990920200000' || LPAD(g::text, 6, '0'), NOW() - INTERVAL '180 days' FROM generate_series(1, 40) AS g
      UNION ALL VALUES
        (${ws1}::int, 'pin', ${pExclWs1}::text, NOW() - INTERVAL '180 days'), (${ws2}::int, 'pin', ${pExclWs2}::text, NOW() - INTERVAL '180 days'),
        (${ws1}::int, 'pin', ${pSharedTodayNoPdm}::text, NOW() - INTERVAL '180 days'), (${ws2}::int, 'pin', ${pSharedTodayNoPdm}::text, NOW()),
        (${ws1}::int, 'pin', ${pSharedBothOn}::text, NOW() - INTERVAL '180 days'), (${ws3}::int, 'pin', ${pSharedBothOn}::text, NOW() - INTERVAL '160 days');
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count)
      SELECT pin_id, recorded_date, save_count FROM (
        SELECT p.pin_id, ((NOW() AT TIME ZONE 'UTC')::date - d.age) AS recorded_date, 100 AS save_count
        FROM (SELECT '990920100000' || LPAD(g::text, 6, '0') AS pin_id FROM generate_series(1, 40) AS g UNION ALL SELECT '990920200000' || LPAD(g::text, 6, '0') FROM generate_series(1, 40) AS g UNION ALL VALUES (${pExclWs1}), (${pExclWs2})) p
        CROSS JOIN UNNEST(ARRAY[200, 180, 150, 120, 10]) AS d(age)
        UNION ALL SELECT '990920100000' || LPAD(g::text, 6, '0'), ((NOW() AT TIME ZONE 'UTC')::date - d.age), 110 FROM generate_series(1, 40) AS g CROSS JOIN generate_series(1, 55) AS d(age) WHERE d.age <> 10
        UNION ALL SELECT '990920200000' || LPAD(g::text, 6, '0'), ((NOW() AT TIME ZONE 'UTC')::date - d.age), 110 FROM generate_series(1, 40) AS g CROSS JOIN generate_series(1, 55) AS d(age) WHERE d.age <> 10
        UNION ALL SELECT ${pSharedTodayNoPdm}::text, ((NOW() AT TIME ZONE 'UTC')::date - d.age), 200 FROM UNNEST(ARRAY[200, 150, 120, 10]) AS d(age)
        UNION ALL SELECT ${pSharedBothOn}::text, ((NOW() AT TIME ZONE 'UTC')::date - d.age), 300 FROM UNNEST(ARRAY[200, 180, 170, 160, 90, 10]) AS d(age)
      ) pdm_rows ORDER BY recorded_date ASC, pin_id ASC;
    `;

    // Class C2 KPPH, Class C3 CHS, Class B displaced KSP
    await tx`
      INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, first_tracked_at)
      SELECT ${ws1}::int, id, TRUE, NOW() - INTERVAL '180 days' FROM UNNEST(${kwIds.slice(0, 25)}::int[]) AS t(id)
      UNION ALL SELECT ${ws3}::int, id, TRUE, NOW() - INTERVAL '180 days' FROM UNNEST(${kwIds.slice(25, 40)}::int[]) AS t(id)
      UNION ALL VALUES (${ws1}::int, ${kwMaxOld}::int, TRUE, NOW() - INTERVAL '180 days'), (${ws1}::int, ${kwShared}::int, TRUE, NOW() - INTERVAL '180 days'), (${ws2}::int, ${kwShared}::int, TRUE, NOW());
    `;
    await tx`
      INSERT INTO public.keyword_popular_pins_history (keyword_id, country, recorded_date, slot_rank, image_signature, image_url)
      SELECT keyword_id, country, recorded_date, slot_rank, image_signature, image_url FROM (
        SELECT k.id AS keyword_id, 'US'::char(2) AS country, ((NOW() AT TIME ZONE 'UTC')::date - d.age) AS recorded_date, s.slot::smallint AS slot_rank, md5('kpph-' || k.id || '-' || d.age || '-' || s.slot) AS image_signature, 'https://i.pinimg.com/1.jpg' AS image_url
        FROM UNNEST(${[...kwIds.slice(0, 40), kwShared]}::int[]) AS k(id) CROSS JOIN UNNEST(ARRAY[200, 180, 150, 120, 90, 10]) AS d(age) CROSS JOIN generate_series(1, 2) AS s(slot)
        UNION ALL SELECT k.id, 'US'::char(2), ((NOW() AT TIME ZONE 'UTC')::date - d.age), s.slot::smallint, md5('kpphr-' || k.id || '-' || d.age || '-' || s.slot), 'https://i.pinimg.com/1.jpg' FROM UNNEST(${kwIds.slice(0, 40)}::int[]) AS k(id) CROSS JOIN generate_series(1, 50) AS d(age) CROSS JOIN generate_series(1, 2) AS s(slot) WHERE d.age <> 10
        UNION ALL SELECT ${kwMaxOld}::int, 'US'::char(2), ((NOW() AT TIME ZONE 'UTC')::date - d.age), 1::smallint, md5('kpph-max-' || d.age), 'https://i.pinimg.com/2.jpg' FROM UNNEST(ARRAY[200, 180, 150, 110]) AS d(age)
      ) kpph_rows ORDER BY recorded_date ASC, keyword_id ASC, slot_rank ASC;
    `;
    const compIds = (await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) SELECT ${`pr09bc_${sfx}_`} || LPAD(g::text, 2, '0'), 'C ' || g::text, 'active' FROM generate_series(1, 45) AS g RETURNING id;`).map((r) => Number(r.id));
    const [compWs1Sent, compShared] = [compIds[0], compIds[44]];
    await tx`
      INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active, added_at)
      SELECT ${f1.id}::int, ${ws1}::int, id, TRUE, NOW() - INTERVAL '180 days' FROM UNNEST(${compIds.slice(0, 30)}::int[]) AS t(id)
      UNION ALL SELECT ${f3.id}::int, ${ws3}::int, id, TRUE, NOW() - INTERVAL '180 days' FROM UNNEST(${compIds.slice(30, 44)}::int[]) AS t(id)
      UNION ALL VALUES (${f1.id}::int, ${ws1}::int, ${compShared}::int, TRUE, NOW() - INTERVAL '180 days'), (${f2.id}::int, ${ws2}::int, ${compShared}::int, TRUE, NOW());
    `;
    await tx`INSERT INTO public.competitor_history_snapshots (competitor_id, monthly_reach, profile_views, recorded_date) SELECT c.id, 10000, 20000, ((NOW() AT TIME ZONE 'UTC')::date - d.age) FROM UNNEST(${compIds}::int[]) AS c(id) CROSS JOIN UNNEST(ARRAY[200, 180, 150, 120, 90, 10]) AS d(age);`;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced, displaced_date, updated_at)
      SELECT CASE WHEN g <= 250 THEN ${ws1}::int ELSE ${ws2}::int END, ${kwMain}::int, '990920300000' || LPAD(g::text, 6, '0'),
             CASE WHEN g <= 325 THEN g::int ELSE NULL::int END, g::int, (g > 325),
             CASE WHEN g > 325 THEN NOW() - INTERVAL '10 days' ELSE NULL::timestamptz END, NOW()
      FROM generate_series(1, 345) AS g
      UNION ALL VALUES
        (${ws1}::int, ${kwMain}::int, '990920300000000346', NULL::int, 6, TRUE, NOW() - INTERVAL '90 days', NOW()),
        (${ws1}::int, ${kwMain}::int, '990920300000000347', NULL::int, 7, TRUE, NOW() - INTERVAL '95 days', NOW()),
        (${ws1}::int, ${kwMain}::int, '990920300000000348', NULL::int, 8, TRUE, NULL::timestamptz, NOW() - INTERVAL '90 days'),
        (${ws1}::int, ${kwMain}::int, '990920300000000349', NULL::int, 9, TRUE, NULL::timestamptz, NOW() - INTERVAL '95 days'),
        (${ws2}::int, ${kwMain}::int, '990920300000000350', NULL::int, 10, TRUE, NOW() - INTERVAL '90 days', NOW());
    `;
    await tx`ANALYZE public.pins_daily_metrics, public.workspace_watchlist, public.workspace_settings, public.keyword_popular_pins_history, public.workspace_keywords, public.competitor_history_snapshots, public.folder_competitor_items, public.keyword_serp_positions;`;
    await tx`SET LOCAL jit = off;`;
    const { cpuScale } = await measurePg16CpuScale(tx);

    // Warmed EXPLAIN locks on all 4 PR-09B O(N) queries (global + workspace-scoped)
    const explainCases = [
      ['pdm_global', 'pin_eval', 'candidate_pdm', 'idx_pdm_recorded_date', null, (db) => prunePinsDailyMetricsBatch(db, { minCutoffDays: 60, lim: 5000, dryRun: true })],
      ['pdm_ws1', 'pin_eval', 'candidate_pdm', 'idx_pdm_recorded_date', null, (db) => prunePinsDailyMetricsBatch(db, { workspaceId: ws1, retentionDays: 60, lim: 5000, dryRun: true })],
      ['kpph_global', 'kpph_eval', 'candidate_kpph', 'idx_kpph_recorded_date_keyset', null, (db) => pruneKeywordPopularPinsHistoryBatch(db, { minCutoffDays: 60, lim: 5000, dryRun: true })],
      ['kpph_ws1', 'kpph_eval', 'candidate_kpph', 'idx_kpph_recorded_date_keyset', null, (db) => pruneKeywordPopularPinsHistoryBatch(db, { workspaceId: ws1, retentionDays: 60, lim: 5000, dryRun: true })],
      ['chs_global', 'comp_eval', 'candidate_chs', null, null, (db) => pruneCompetitorHistorySnapshotsBatch(db, { minCutoffDays: 60, lim: 5000, dryRun: true })],
      ['chs_ws1', 'comp_eval', 'candidate_chs', null, null, (db) => pruneCompetitorHistorySnapshotsBatch(db, { workspaceId: ws1, retentionDays: 60, lim: 5000, dryRun: true })],
      ['ksp_disp_ws1', null, null, 'idx_ksp_displaced_retention', ['keyword_serp_positions'], (db) => deleteDisplacedSerpPositionsBatch(db, { workspaceId: ws1, retentionDays: 60, lim: 5000, dryRun: true })],
      ['ksp_disp_global', null, null, 'idx_ksp_displaced_retention', ['keyword_serp_positions'], (db) => deleteDisplacedSerpPositionsBatch(db, { retentionDays: 60, lim: 5000, dryRun: true })]
    ];
    for (const [label, evalCte, candCte, reqIdx, forbidSeq, runFn] of explainCases) {
      const cap = [];
      await runFn(createExplainRecorder(tx, cap));
      assert.equal(cap.length, 1);
      const exp = await runWarmedCapturedExplain(tx, cap[0], { warmup: 1, samples: 5 });
      const a = assertExplainPerfLock(exp, { label: `PR09B ${label}`, cpuScale, maxBaseMs: 60, requiredIndex: reqIdx, requiredNodeTypes: evalCte ? ['Hash Join'] : null, forbidSeqScanTables: forbidSeq });
      if (evalCte) {
        const diag = inspectEvalPlan(exp.bestPlan, evalCte, candCte);
        assert.equal(diag.hasEvalHashJoin, true, `${label}: expected Hash Join over ${evalCte}, nodes=[${a.nodeTypes.join(',')}]`);
        assert.deepEqual(diag.nestedLoopJoinFilterBlowups, [], `${label}: 0 Nested Loop Join Filter blowups allowed`);
      }
      console.log(`[PR09B-PG16-EXPLAIN] ${label}: minMs=${exp.minMs.toFixed(3)}ms bufs=${a.totalSharedBlocks} idx=[${a.indexNames.join(',')}]`);
    }

    const readPdmAges = async (db, pid) => (await db`SELECT ((NOW() AT TIME ZONE 'UTC')::date - recorded_date)::int AS age FROM public.pins_daily_metrics WHERE pin_id = ${pid} ORDER BY age DESC;`).map((r) => Number(r.age));

    // Workspace-scoped dryRun === apply parity & WS1 === WS2 symmetry (rolled back via SAVEPOINT)
    await assert.rejects(() => runInSavepoint(tx, 'pr09b_ws_scoped', async (sp) => {
      const [[pdmDry1], [pdmDry2]] = [await prunePinsDailyMetricsBatch(sp, { workspaceId: ws1, retentionDays: 60, lim: 5000, dryRun: true }), await prunePinsDailyMetricsBatch(sp, { workspaceId: ws2, retentionDays: 60, lim: 5000, dryRun: true })];
      const [[pdmApp1], [pdmApp2]] = [await prunePinsDailyMetricsBatch(sp, { workspaceId: ws1, retentionDays: 60, lim: 5000, dryRun: false }), await prunePinsDailyMetricsBatch(sp, { workspaceId: ws2, retentionDays: 60, lim: 5000, dryRun: false })];
      assert.deepEqual([pdmDry1.affected_count, pdmDry2.affected_count, pdmApp1.affected_count, pdmApp2.affected_count], [82, 82, 82, 82], 'WS1 === WS2 manual PDM parity');
      assert.deepEqual(await readPdmAges(sp, pExclWs1), [200, 180, 10]);
      assert.deepEqual(await readPdmAges(sp, pSharedTodayNoPdm), [200, 150, 120, 10], 'LEFT JOIN LATERAL keeps WS2-today shared pin intact in ws1 manual prune');
      assert.deepEqual(await readPdmAges(sp, pSharedBothOn), [200, 180, 170, 160, 90, 10]);

      const [[kpphDry], [kpphApp]] = [await pruneKeywordPopularPinsHistoryBatch(sp, { workspaceId: ws1, retentionDays: 60, lim: 5000, dryRun: true }), await pruneKeywordPopularPinsHistoryBatch(sp, { workspaceId: ws1, retentionDays: 60, lim: 5000, dryRun: false })];
      assert.deepEqual([kpphDry.affected_count, kpphApp.affected_count], [145, 145]);
      assert.deepEqual((await sp`SELECT ((NOW() AT TIME ZONE 'UTC')::date - recorded_date)::int AS age FROM public.keyword_popular_pins_history WHERE keyword_id = ${kwMaxOld} ORDER BY age DESC;`).map((r) => Number(r.age)), [200, 180, 110]);
      assert.equal((await sp`SELECT COUNT(*)::int AS c FROM public.keyword_popular_pins_history WHERE keyword_id = ${kwShared};`)[0].c, 12);

      const [[chsDry], [chsApp]] = [await pruneCompetitorHistorySnapshotsBatch(sp, { workspaceId: ws1, retentionDays: 60, lim: 5000, dryRun: true }), await pruneCompetitorHistorySnapshotsBatch(sp, { workspaceId: ws1, retentionDays: 60, lim: 5000, dryRun: false })];
      assert.deepEqual([chsDry.affected_count, chsApp.affected_count], [90, 90]);
      assert.deepEqual((await sp`SELECT ((NOW() AT TIME ZONE 'UTC')::date - recorded_date)::int AS age FROM public.competitor_history_snapshots WHERE competitor_id = ${compWs1Sent} ORDER BY age DESC;`).map((r) => Number(r.age)), [200, 180, 10]);
      assert.equal((await sp`SELECT COUNT(*)::int AS c FROM public.competitor_history_snapshots WHERE competitor_id = ${compShared};`)[0].c, 6);

      const [kspDry] = await deleteDisplacedSerpPositionsBatch(sp, { workspaceId: ws1, retentionDays: 60, lim: 5000, dryRun: true });
      const kspApp = await deleteDisplacedSerpPositionsBatch(sp, { workspaceId: ws1, retentionDays: 60, lim: 5000, dryRun: false });
      assert.deepEqual([kspDry.cnt, kspApp.length], [4, 4]);
      throw ROLLBACK_SENTINEL;
    }), (e) => e === ROLLBACK_SENTINEL);

    await assert.rejects(() => runInSavepoint(tx, 'pr09b_low_work_mem_multibatch', async (sp) => {
      await sp`SET LOCAL work_mem = '64kB';`;
      const mbDry = await runTelemetryRetentionPruner(sp, { workspaceId: ws1, retentionDays: 60, batchSize: 15, dryRun: true });
      const mbApp = await runTelemetryRetentionPruner(sp, { workspaceId: ws1, retentionDays: 60, batchSize: 15, dryRun: false });
      assert.deepEqual([mbDry.pins_daily_metrics, mbApp.pins_daily_metrics, mbDry.keyword_popular_pins_history, mbApp.keyword_popular_pins_history], [82, 82, 145, 145]);
      const [[remP], [remK]] = [await prunePinsDailyMetricsBatch(sp, { workspaceId: ws1, retentionDays: 60, lim: 5000, dryRun: true }), await pruneKeywordPopularPinsHistoryBatch(sp, { workspaceId: ws1, retentionDays: 60, lim: 5000, dryRun: true })];
      assert.deepEqual([remP.affected_count, remK.affected_count], [0, 0], '0 eligible rows skipped across multi-batch keyset scan at work_mem=64kB');
      throw ROLLBACK_SENTINEL;
    }), (e) => e === ROLLBACK_SENTINEL);

    // Global sweep dryRun === apply parity & multi-workspace protection proofs
    const [[gPdmDry], [gPdmApp]] = [await prunePinsDailyMetricsBatch(tx, { minCutoffDays: 60, lim: 5000, dryRun: true }), await prunePinsDailyMetricsBatch(tx, { minCutoffDays: 60, lim: 5000, dryRun: false })];
    assert.equal(gPdmApp.affected_count, gPdmDry.affected_count);
    assert.ok(gPdmApp.affected_count >= 83);
    assert.deepEqual(await readPdmAges(tx, pSharedTodayNoPdm), [200, 150, 120, 10], 'LEFT JOIN LATERAL protects WS2(disabled) pin added TODAY with 0 PDM rows >= today');
    assert.deepEqual(await readPdmAges(tx, pSharedBothOn), [200, 180, 160, 90, 10]);
    assert.deepEqual(await readPdmAges(tx, pExclWs2), [200, 180, 150, 120, 10]);

    const [[gKpphDry], [gKpphApp]] = [await pruneKeywordPopularPinsHistoryBatch(tx, { minCutoffDays: 60, lim: 5000, dryRun: true }), await pruneKeywordPopularPinsHistoryBatch(tx, { minCutoffDays: 60, lim: 5000, dryRun: false })];
    assert.equal(gKpphApp.affected_count, gKpphDry.affected_count);
    assert.equal((await tx`SELECT COUNT(*)::int AS c FROM public.keyword_popular_pins_history WHERE keyword_id = ${kwShared};`)[0].c, 12);

    const [[gChsDry], [gChsApp]] = [await pruneCompetitorHistorySnapshotsBatch(tx, { minCutoffDays: 60, lim: 5000, dryRun: true }), await pruneCompetitorHistorySnapshotsBatch(tx, { minCutoffDays: 60, lim: 5000, dryRun: false })];
    assert.equal(gChsApp.affected_count, gChsDry.affected_count);
    assert.equal((await tx`SELECT COUNT(*)::int AS c FROM public.competitor_history_snapshots WHERE competitor_id = ${compShared};`)[0].c, 6);

    const [gKspDry] = await deleteDisplacedSerpPositionsBatch(tx, { retentionDays: 60, lim: 5000, dryRun: true });
    const gKspApp = await deleteDisplacedSerpPositionsBatch(tx, { retentionDays: 60, lim: 5000, dryRun: false });
    assert.equal(gKspApp.length, gKspDry.cnt);
    assert.ok(gKspApp.length >= 4);
    assert.equal((await tx`SELECT COUNT(*)::int AS c FROM public.keyword_serp_positions WHERE workspace_id = ${ws2} AND pin_id = '990920300000000350';`)[0].c, 1);
  });
}

async function proveClassAPromotedTtlAndGlobalDryRunParity(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const sfx = Date.now().toString(36);
    const wsOff = await createWs(tx, `ca-off-${sfx}`, { retentionEnabled: false, capturePromotedAds: false });
    const wsOn = await createWs(tx, `ca-on-${sfx}`, { retentionEnabled: false, capturePromotedAds: true });
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword, metadata, updated_at) VALUES (${`pr09b ca kw ${sfx}`}, ${`pr09b-ca-kw-${sfx}`}, ${jsonbParam(tx, { [`intake_ws_${wsOff}`]: { created_at: '2020-01-01T00:00:00Z' }, keep_flag: true })}, NOW() - INTERVAL '60 days') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, metadata, updated_at) VALUES (${wsOff}, ${kw.id}, TRUE, ${jsonbParam(tx, { intake_batch_id: 'old-b1', intake_batches: { 'old-b1': { created_at: '2020-01-01T00:00:00Z' } } })}, NOW() - INTERVAL '60 days');`;
    await tx`INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at) VALUES ('pr09b_tc', 'US', ${`exp1-${sfx}`}, '{}'::jsonb, NOW() - INTERVAL '2 hours'), ('pr09b_tc', 'US', ${`exp2-${sfx}`}, '{}'::jsonb, NOW() - INTERVAL '1 hour'), ('pr09b_tc', 'US', ${`live-${sfx}`}, '{}'::jsonb, NOW() + INTERVAL '2 hours');`;
    await tx`INSERT INTO public.pinterest_interest_taxonomy (country, slug, mapped, interest_id, expires_at) VALUES ('US', ${`pr09b-unm1-${sfx}`}, FALSE, NULL, NOW() - INTERVAL '1 day'), ('US', ${`pr09b-unm2-${sfx}`}, FALSE, NULL, NOW() - INTERVAL '2 days'), ('US', ${`pr09b-map1-${sfx}`}, TRUE, '9909123', NOW() - INTERVAL '1 day'), ('US', ${`pr09b-fresh-${sfx}`}, FALSE, NULL, NOW() + INTERVAL '10 days');`;
    await tx`
      INSERT INTO public.keyword_serp_guest_unresolved (workspace_id, keyword_id, image_signature, guest_rank_position, last_known_guest_rank, is_displaced, displaced_date, last_seen_at) VALUES
        (${wsOff}, ${kw.id}, 'bbbb0000111122223333444455550001', NULL, 2, TRUE, NOW() - INTERVAL '40 days', NOW() - INTERVAL '40 days'),
        (${wsOff}, ${kw.id}, 'bbbb0000111122223333444455550002', NULL, 3, TRUE, NULL, NOW() - INTERVAL '40 days'),
        (${wsOff}, ${kw.id}, 'bbbb0000111122223333444455550003', NULL, 4, TRUE, NOW() - INTERVAL '10 days', NOW() - INTERVAL '10 days');
    `;
    await tx`
      INSERT INTO public.keyword_serp_promoted_pins (workspace_id, keyword_id, ad_identity_key, is_active_latest, last_seen_at) VALUES
        (${wsOff}, ${kw.id}, 'pr09b_off_8d_inact', FALSE, NOW() - INTERVAL '8 days'), (${wsOff}, ${kw.id}, 'pr09b_off_8d_act', TRUE, NOW() - INTERVAL '8 days'),
        (${wsOff}, ${kw.id}, 'pr09b_off_5d_inact', FALSE, NOW() - INTERVAL '5 days'), (${wsOff}, ${kw.id}, 'pr09b_off_5d_act', TRUE, NOW() - INTERVAL '5 days'),
        (${wsOn}, ${kw.id}, 'pr09b_on_8d_inact', FALSE, NOW() - INTERVAL '8 days'), (${wsOn}, ${kw.id}, 'pr09b_on_35d_inact', FALSE, NOW() - INTERVAL '35 days'),
        (${wsOn}, ${kw.id}, 'pr09b_on_35d_act', TRUE, NOW() - INTERVAL '35 days');
    `;
    const [cpOrph1, cpOrph2, cpOwned] = await tx`INSERT INTO public.competitor_profiles (username, display_name, profile_status) VALUES (${`pr09b_o1_${sfx}`}, 'O1', 'active'), (${`pr09b_o2_${sfx}`}, 'O2', 'active'), (${`pr09b_own_${sfx}`}, 'Own', 'active') RETURNING id, username;`;
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${wsOff}, 'creator', ${cpOwned.username});`;

    assert.equal((await deleteInactivePromotedPinsBatch(tx, { workspaceId: wsOff, dryRun: true }))[0].cnt, 2);
    assert.equal((await deleteInactivePromotedPinsBatch(tx, { workspaceId: wsOn, dryRun: true }))[0].cnt, 1);

    const readSnap = async () => (await tx`
      SELECT (SELECT COUNT(*)::int FROM public.trends_cache WHERE cache_kind = 'pr09b_tc') AS tc,
             (SELECT COUNT(*)::int FROM public.pinterest_interest_taxonomy WHERE slug LIKE ${`pr09b-%-${sfx}`}) AS pit,
             (SELECT COUNT(*)::int FROM public.keyword_serp_guest_unresolved WHERE workspace_id = ${wsOff}) AS ksgu,
             (SELECT COUNT(*)::int FROM public.keyword_serp_promoted_pins WHERE workspace_id IN (${wsOff}, ${wsOn})) AS kspp,
             (SELECT COUNT(*)::int FROM public.competitor_profiles WHERE id IN (${cpOrph1.id}, ${cpOrph2.id}, ${cpOwned.id})) AS cp,
             (SELECT metadata ? 'intake_batches' FROM public.workspace_keywords WHERE workspace_id = ${wsOff} AND keyword_id = ${kw.id}) AS wk_has,
             (SELECT metadata ? ${`intake_ws_${wsOff}`} FROM public.tracked_keywords WHERE id = ${kw.id}) AS tk_has;
    `)[0];
    const beforeDry = await readSnap();
    const dry = await runTelemetryRetentionPruner(tx, { dryRun: true, batchSize: 500, orphanCreatorBatchSize: 500 });
    assert.deepEqual(await readSnap(), beforeDry, 'Global dryRun: true must perform 0 mutations across all 7 Class A lanes');
    for (const [k, minExp] of [['trends_cache', 2], ['pinterest_interest_taxonomy', 2], ['workspace_keywords_intake_batches', 1], ['tracked_keywords_intake_meta', 1], ['keyword_serp_guest_unresolved', 2], ['keyword_serp_promoted_pins', 3], ['orphaned_creators', 2]]) {
      assert.ok(dry.classes.class_a[k] >= minExp, `dryRun Class A ${k}=${dry.classes.class_a[k]} expected >= ${minExp}`);
    }

    const live = await runTelemetryRetentionPruner(tx, { dryRun: false, batchSize: 500, orphanCreatorBatchSize: 500 });
    assert.deepEqual(live.classes.class_a, dry.classes.class_a, 'Global Class A dryRun: true must match dryRun: false 1:1');
    const ksppSurv = (await tx`SELECT ad_identity_key FROM public.keyword_serp_promoted_pins WHERE workspace_id IN (${wsOff}, ${wsOn}) ORDER BY ad_identity_key ASC;`).map((r) => r.ad_identity_key);
    assert.deepEqual(ksppSurv, ['pr09b_off_5d_act', 'pr09b_off_5d_inact', 'pr09b_on_35d_act', 'pr09b_on_8d_inact']);
    const afterLive = await readSnap();
    assert.deepEqual([afterLive.tc, afterLive.pit, afterLive.ksgu, afterLive.kspp, afterLive.cp, afterLive.wk_has, afterLive.tk_has], [1, 2, 1, 4, 1, false, false]);
  });
}

async function proveAdvisoryLocksAndPromotedReclamation(sql, databaseUrl) {
  const sfx = Date.now().toString(36);
  const ws1 = await createWs(sql, `lk1-${sfx}`);
  const ws2 = await createWs(sql, `lk2-${sfx}`);
  let kwId = null;
  const sql2 = createSqlClient(databaseUrl, { max: 2, applicationName: 'pae-pg16-pr09b-peer' });
  const routeSql = createSqlClient(databaseUrl, { max: 4, applicationName: 'pae-pg16-pr09b-app' });
  const app = makeTestApp({ sql: routeSql, env: { PAE_RETENTION_PRUNE_COOLDOWN_MS: '0' } });
  const post = (url, wid, payload = {}) => app.inject({ method: 'POST', url, headers: makeWsHeaders(wid), payload });
  let lockConn = null;
  try {
    const [f1, f2] = await sql`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${ws1}, 'L1', 'default'), (${ws2}, 'L2', 'default') RETURNING id;`;
    kwId = Number((await sql`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr09b lk kw ${sfx}`}, ${`pr09b-lk-kw-${sfx}`}) RETURNING id;`)[0].id);

    // 1. 2-connection Advisory Lock Mutual Exclusion (WS1 locked -> 409/Stage-6 skipped_lock; WS2 200 OK; unlock -> WS1 200 OK)
    lockConn = await sql2.reserve();
    assert.equal((await lockConn`SELECT pg_try_advisory_lock(${RETENTION_LOCK_CLASS_ID}, ${ws1}) AS locked;`)[0].locked, true);
    const [p409, c409] = [await post('/api/workspaces/retention/prune', ws1, { dry_run: true }), await post('/api/workspaces/retention/clear-promoted', ws1)];
    assert.deepEqual([p409.statusCode, p409.json().code, p409.headers['retry-after']], [409, 'PRUNE_IN_PROGRESS', '5']);
    assert.deepEqual([c409.statusCode, c409.json().code, c409.headers['retry-after']], [409, 'CLEAR_PROMOTED_IN_PROGRESS', '5']);

    const s6Ws = await runMaintenanceRetention({ sql: routeSql, argv: [`--workspace-id=${ws1}`, '--dry-run', '--skip-analyze'], env: {} });
    const s6All = await runMaintenanceRetention({ sql: routeSql, argv: ['--dry-run', '--skip-analyze'], env: {} });
    assert.deepEqual([s6Ws.skipped_lock, s6Ws.prune.skipped_lock, s6All.skipped_lock, s6All.prune.skipped_lock], [true, true, true, true]);
    assert.equal((await lockConn`SELECT pg_try_advisory_lock(${RETENTION_LOCK_CLASS_ID}, 0) AS locked;`)[0].locked, true, 'Global Stage-6 contention must unwind lock 0');
    await lockConn`SELECT pg_advisory_unlock(${RETENTION_LOCK_CLASS_ID}, 0);`;

    const [pWs2, cWs2] = [await post('/api/workspaces/retention/prune', ws2, { dry_run: true }), await post('/api/workspaces/retention/clear-promoted', ws2)];
    assert.deepEqual([pWs2.statusCode, pWs2.json().workspace_id, cWs2.statusCode, cWs2.json().workspace_id], [200, ws2, 200, ws2]);

    await lockConn`SELECT pg_advisory_unlock(${RETENTION_LOCK_CLASS_ID}, ${ws1});`;
    lockConn.release();
    lockConn = null;
    assert.deepEqual([(await post('/api/workspaces/retention/prune', ws1, { dry_run: true })).statusCode, (await post('/api/workspaces/retention/clear-promoted', ws1)).statusCode], [200, 200]);

    // 2. Physical Reclamation Modes: vacuumed_shared -> vacuumed_busy (55P03) -> truncated (pg_relation_size === 0)
    await sql`DELETE FROM public.keyword_serp_promoted_pins;`;
    const seedAds = async (wid, fid, prefix, n) => {
      await sql`INSERT INTO public.keyword_serp_promoted_pins (workspace_id, keyword_id, ad_identity_key, is_active_latest, advertiser_name) SELECT ${wid}::int, ${kwId}::int, ${prefix} || g::text, FALSE, 'Ad' FROM generate_series(1, ${n}::int) AS g;`;
      await sql`INSERT INTO public.folder_summary_stats (workspace_id, folder_id, promoted_ads_count, dirty_version) VALUES (${wid}, ${fid}, ${n}, 1) ON CONFLICT (workspace_id, folder_id) DO UPDATE SET promoted_ads_count = EXCLUDED.promoted_ads_count;`;
    };

    await seedAds(ws1, f1.id, 'sh1_', 4);
    await seedAds(ws2, f2.id, 'sh2_', 2);
    const shRes = await post('/api/workspaces/retention/clear-promoted', ws1);
    assert.equal(shRes.statusCode, 200, shRes.body);
    assert.deepEqual([shRes.json().deleted_count, shRes.json().folder_stats_reset, shRes.json().reclamation_mode, shRes.json().vacuum_status], [4, 1, 'vacuumed_shared', 'completed']);
    const [shChk] = await sql`
      SELECT (SELECT COUNT(*)::int FROM public.keyword_serp_promoted_pins WHERE workspace_id = ${ws1}) AS w1,
             (SELECT COUNT(*)::int FROM public.keyword_serp_promoted_pins WHERE workspace_id = ${ws2}) AS w2,
             (SELECT promoted_ads_count FROM public.folder_summary_stats WHERE workspace_id = ${ws1} AND folder_id = ${f1.id}) AS f1_c,
             (SELECT promoted_ads_count FROM public.folder_summary_stats WHERE workspace_id = ${ws2} AND folder_id = ${f2.id}) AS f2_c;
    `;
    assert.deepEqual([shChk.w1, shChk.w2, shChk.f1_c, shChk.f2_c], [0, 2, 0, 2]);

    await sql`DELETE FROM public.keyword_serp_promoted_pins WHERE workspace_id = ${ws2};`;
    await seedAds(ws1, f1.id, 'busy_', 4);
    let releaseHold;
    const holdGate = new Promise((r) => { releaseHold = r; });
    let markHeld;
    const heldReady = new Promise((r) => { markHeld = r; });
    const holdTx = sql2.begin(async (tx2) => { await tx2`SELECT COUNT(*)::int FROM public.keyword_serp_promoted_pins;`; markHeld(); await holdGate; });
    await heldReady;
    try {
      const t0 = performance.now();
      const busyRes = await post('/api/workspaces/retention/clear-promoted', ws1);
      const busyMs = performance.now() - t0;
      assert.equal(busyRes.statusCode, 200, busyRes.body);
      assert.deepEqual([busyRes.json().deleted_count, busyRes.json().reclamation_mode, busyRes.json().vacuum_status], [4, 'vacuumed_busy', 'completed']);
      assert.ok(busyMs < 2500, `vacuumed_busy must fail-fast on 55P03, took ${busyMs.toFixed(1)}ms`);
    } finally { releaseHold(); await holdTx; }

    await seedAds(ws1, f1.id, 'trunc_', 5);
    assert.ok(Number((await sql`SELECT pg_relation_size('public.keyword_serp_promoted_pins'::regclass)::bigint AS b;`)[0].b) > 0);
    const trRes = await post('/api/workspaces/retention/clear-promoted', ws1);
    assert.equal(trRes.statusCode, 200, trRes.body);
    assert.deepEqual([trRes.json().deleted_count, trRes.json().folder_stats_reset, trRes.json().reclamation_mode, trRes.json().vacuum_status], [5, 1, 'truncated', 'completed']);
    assert.equal(Number((await sql`SELECT pg_relation_size('public.keyword_serp_promoted_pins'::regclass)::bigint AS b;`)[0].b), 0);
  } finally {
    if (lockConn) { await lockConn`SELECT pg_advisory_unlock_all();`.catch(() => {}); lockConn.release(); }
    await app.close().catch(() => {});
    await routeSql.end({ timeout: 5 }).catch(() => {});
    await sql2.end({ timeout: 5 }).catch(() => {});
    if (kwId) await sql`DELETE FROM public.tracked_keywords WHERE id = ${kwId};`.catch(() => {});
    await sql`DELETE FROM public.workspaces WHERE id = ANY(${[ws1, ws2]}::int[]);`.catch(() => {});
    invalidateWorkspaceCaches(ws1);
    invalidateWorkspaceCaches(ws2);
  }
}

export async function runPr09bRetentionToastReclamationPg16Tests(sql, databaseUrl) {
  await proveCatalogToastDeadTupleAndStorageIsolation(sql, databaseUrl);
  await proveClassCAndClassBPlansAndParity(sql);
  await proveClassAPromotedTtlAndGlobalDryRunParity(sql);
  await proveAdvisoryLocksAndPromotedReclamation(sql, databaseUrl);
}

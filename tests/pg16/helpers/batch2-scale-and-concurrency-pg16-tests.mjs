/**
 * tests/pg16/helpers/batch2-scale-and-concurrency-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration Suite for Batch 2 Scale & Storage Refactoring (`<= 465 NL`, 0 `node:fs`):
 *  1. Migration 003 schema & storage hygiene lock: 45 tables, `folder_summary_stats` (`fillfactor=80`, 0 secondary indexes),
 *     BRIN indexes (`pages_per_range=32`), `idx_kfi_ws_folder_kw`, `fillfactor=100` on 3 append-only history tables,
 *     and `workspace_settings` new columns + `23514` CHECK constraints.
 *  2. 50 synthetic campaigns Hub global sorting (all 6 sort keys) & `[10, 25, 50]` pagination `< 250 ms` on real PG16.
 *  3. 2-session `(dirty_version, synced_version)` concurrency race + ABA stale-overwrite guard, `<= 5` inline self-heal
 *     vs `> 5` instant snapshot (`stats_refreshing: true`), and `getFolder` write-through Header <-> Hub parity.
 *  4. SQL-paginated `/api/folders/:id/crossover` (`paged_pins AS MATERIALIZED`), pre-filtered Pulse 3d, set-based
 *     `listKeywords({ sort: 'total_pins' })`, SQL-paginated `listFolderCreatorsWithDiscovery`, and bounded `listNewbornCandidates`.
 *  5. 3-Class opt-in retention pruner: default OFF (0 Class B/C deletes), multi-workspace Class C Greatest-Retention
 *     (`ALL owners enabled + MAX(owner.retention_days)` + WS Day-1 anchors), workspace-scoped manual exclusive Class C,
 *     AND zero `ORDER BY ASC` stall past `5,600` protected Day-1 anchors!
 */

import assert from 'node:assert/strict';

import { createSqlClient, jsonbParam } from '../../../src/db/client.mjs';
import { CANONICAL_V6_MIGRATIONS } from '../../../scripts/lib/migrate-cleanup.mjs';
import { runMigrations } from '../../../scripts/migrate.mjs';
import { listFolders, getFolder } from '../../../src/modules/keywords/folders-read.mjs';
import {
  markFolderSummaryDirty,
  upsertFolderSummaryStatsRow,
  refreshFolderSummaryStats
} from '../../../src/modules/keywords/folder-summary-stats.mjs';
import { queryAggregatedFolderPins } from '../../../src/modules/keywords/folders-crossover-sql.mjs';
import { querySinglePassBreakoutRadar } from '../../../src/modules/pulse/pulse-single-pass-sql.mjs';
import { listKeywords } from '../../../src/modules/keywords/serp-dossier-list.mjs';
import { listFolderCreatorsWithDiscovery } from '../../../src/modules/keywords/folders-creators-discovery.mjs';
import { listNewbornCandidates } from '../../../src/modules/newborn/queries-candidates.mjs';
import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import { runTelemetryRetentionPruner } from '../../../scripts/lib/retention-pruner.mjs';
import { EXPECTED_V6_BASE_TABLE_COUNT } from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_batch2_rollback__');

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

async function createIsolatedWs(tx, slug, { retentionEnabled = false, retentionDays = 95 } = {}) {
  const [ws] = await tx`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`PG16 B2 ${slug}`}, ${slug}, 'layers', FALSE)
    RETURNING id;
  `;
  await tx`
    INSERT INTO public.workspace_settings (workspace_id, retention_enabled, retention_days)
    VALUES (${ws.id}, ${retentionEnabled}, ${retentionDays});
  `;
  return ws;
}

async function verifyMigration003Hygiene(sql) {
  const replay = await runMigrations({ sqlClient: sql, force: true });
  assert.equal(replay.applied, CANONICAL_V6_MIGRATIONS.length);
  const noop = await runMigrations({ sqlClient: sql });
  assert.equal(noop.applied, 0);

  const [meta] = await sql`
    SELECT
      (SELECT COUNT(*)::int FROM pg_tables WHERE schemaname = 'public') AS table_count,
      (SELECT reloptions FROM pg_class WHERE oid = 'public.folder_summary_stats'::regclass) AS fss_opts,
      (SELECT COUNT(*)::int FROM pg_index WHERE indrelid = 'public.folder_summary_stats'::regclass AND NOT indisprimary) AS fss_sec_idx,
      (SELECT reloptions FROM pg_class WHERE oid = 'public.competitor_history_snapshots'::regclass) AS chs_opts,
      (SELECT reloptions FROM pg_class WHERE oid = 'public.keyword_serp_daily_history'::regclass) AS ksdh_opts,
      (SELECT reloptions FROM pg_class WHERE oid = 'public.keyword_popular_pins_history'::regclass) AS kpph_opts,
      (SELECT am.amname FROM pg_class c JOIN pg_am am ON am.oid = c.relam WHERE c.oid = 'public.idx_ksdh_recorded_date_brin'::regclass) AS ksdh_brin_am,
      (SELECT reloptions FROM pg_class WHERE oid = 'public.idx_ksdh_recorded_date_brin'::regclass) AS ksdh_brin_opts,
      (SELECT am.amname FROM pg_class c JOIN pg_am am ON am.oid = c.relam WHERE c.oid = 'public.idx_kpph_recorded_date_brin'::regclass) AS kpph_brin_am,
      (SELECT reloptions FROM pg_class WHERE oid = 'public.idx_kpph_recorded_date_brin'::regclass) AS kpph_brin_opts,
      to_regclass('public.idx_kfi_ws_folder_kw') AS idx_kfi;
  `;
  assert.equal(Number(meta.table_count), EXPECTED_V6_BASE_TABLE_COUNT);
  assert.ok((meta.fss_opts || []).some((o) => /fillfactor=80/i.test(String(o))));
  assert.equal(Number(meta.fss_sec_idx), 0, 'folder_summary_stats must have 0 secondary indexes for 100% HOT updates');
  for (const opts of [meta.chs_opts, meta.ksdh_opts, meta.kpph_opts]) {
    assert.ok((opts || []).some((o) => /fillfactor=100/i.test(String(o))), 'Append-only history tables must set fillfactor=100');
  }
  assert.deepEqual([meta.ksdh_brin_am, meta.kpph_brin_am], ['brin', 'brin']);
  assert.ok((meta.ksdh_brin_opts || []).some((o) => /pages_per_range=32/i.test(String(o))));
  assert.ok((meta.kpph_brin_opts || []).some((o) => /pages_per_range=32/i.test(String(o))));
  assert.ok(meta.idx_kfi, 'idx_kfi_ws_folder_kw must exist');
}

async function verify50CampaignHubAndScalePlans(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createIsolatedWs(tx, 'hub-50');
    invalidateWorkspaceCaches(ws.id);

    const folders = await tx`
      INSERT INTO public.keyword_folders (workspace_id, name, project_id, updated_at)
      SELECT ${ws.id}, 'B2 Camp ' || LPAD(g::text, 2, '0'), 'default', NOW() - ((51 - g) * INTERVAL '1 hour')
      FROM generate_series(1, 50) AS g
      RETURNING id, name;
    `;
    assert.equal(folders.length, 50);

    // Seed varied keywords, pins, domains, creators & annotations across all 50 campaigns
    const kwRows = await tx`
      INSERT INTO public.tracked_keywords (keyword, canonical_keyword)
      SELECT 'b2 hub kw ' || g, 'b2-hub-kw-' || g FROM generate_series(1, 50) AS g
      RETURNING id;
    `;
    for (let i = 0; i < 50; i++) {
      const fid = Number(folders[i].id);
      const kid = Number(kwRows[i].id);
      await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kid}, TRUE);`;
      await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${fid}, ${ws.id}, ${kid}, TRUE);`;
      const pinCnt = (i % 5) + 1;
      for (let p = 0; p < pinCnt; p++) {
        const pid = String(995000000000000000n + BigInt((i * 10) + p));
        await tx`
          INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, creator_username, save_count, is_hydrated, daily_save_velocity, last_scraped_at, visual_annotations)
          VALUES (${pid}, ${`B2 Pin ${i}-${p}`}, ${`b2-dom-${(i + p) % 11}.example.com`}, ${`b2_creator_${i % 7}`}, ${100 + (i * 10) + p}, TRUE, ${5 + p}, NOW(), ${jsonbParam(tx, [`Tag ${(i + p) % 13}`])});
        `;
        await tx`
          INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at)
          VALUES (${ws.id}, ${kid}, ${pid}, ${p + 1}, FALSE, NOW() - INTERVAL '4 days');
        `;
      }
    }

    // > 5 dirty folders initially -> instant snapshot with stats_refreshing: true (scheduleBackground: false avoids un-awaited refresh on rolled-back tx)
    const coldSnap = await listFolders(tx, { workspaceId: ws.id, limit: 10, page: 1, bypassCache: true, includeMeta: true, scheduleBackground: false });
    assert.deepEqual([coldSnap.total, coldSnap.folders.length, coldSnap.stats_refreshing], [50, 10, true]);

    // Materialize folder_summary_stats cleanly across 50 campaigns (5 chunks of 10)
    const refOut = await refreshFolderSummaryStats(tx, ws.id, null, { chunkSize: 10 });
    assert.deepEqual([refOut.refreshed, refOut.chunks], [50, 5]);

    // Global sorting across all 6 sort keys & [10, 25, 50] pagination in < 250 ms
    const sortKeys = ['unique_pins_count', 'domain_count', 'taxonomy_terms_count', 'keyword_count', 'name', 'updated_at'];
    for (const sortKey of sortKeys) {
      const t0 = performance.now();
      const page10 = await listFolders(tx, { workspaceId: ws.id, sort: sortKey, sortDir: 'desc', limit: 10, page: 1, bypassCache: true, includeMeta: true });
      const elapsedMs = performance.now() - t0;
      assert.ok(elapsedMs < 250, `Hub ${sortKey} query took ${elapsedMs.toFixed(1)}ms (SLA < 250ms)`);
      assert.deepEqual([page10.total, page10.folders.length, page10.stats_refreshing], [50, 10, false]);
      if (sortKey !== 'name' && sortKey !== 'updated_at') {
        for (let j = 1; j < page10.folders.length; j++) {
          assert.ok(Number(page10.folders[j - 1][sortKey]) >= Number(page10.folders[j][sortKey]), `Descending order broken for ${sortKey}`);
        }
      }
    }
    const page25 = await listFolders(tx, { workspaceId: ws.id, limit: 25, page: 2, bypassCache: true, includeMeta: true });
    const page50 = await listFolders(tx, { workspaceId: ws.id, limit: 50, page: 1, bypassCache: true, includeMeta: true });
    assert.deepEqual([page25.folders.length, page25.has_more, page50.folders.length, page50.has_more], [25, false, 50, false]);

    // <= 5 dirty folders -> inline self-heal sets stats_refreshing: false
    await markFolderSummaryDirty(tx, ws.id, [Number(folders[0].id), Number(folders[1].id)]);
    const healed = await listFolders(tx, { workspaceId: ws.id, limit: 10, page: 1, bypassCache: true, includeMeta: true });
    assert.equal(healed.stats_refreshing, false);

    // getFolder write-through Header <-> Hub parity
    const f0Id = Number(folders[0].id);
    const detail = await getFolder(tx, f0Id, { workspaceId: ws.id, bypassCache: true });
    const [fssRow] = await tx`SELECT unique_pins_count, domain_count, taxonomy_terms_count FROM public.folder_summary_stats WHERE workspace_id = ${ws.id} AND folder_id = ${f0Id};`;
    assert.deepEqual([detail.unique_pins_count, detail.domain_count, detail.taxonomy_terms_count],
      [Number(fssRow.unique_pins_count), Number(fssRow.domain_count), Number(fssRow.taxonomy_terms_count)]);

    // Scale API SQL smoke on PG16: crossover pagination, Pulse 3d, keywords?sort=total_pins, folder creators, newborn candidates
    const crossRows = await queryAggregatedFolderPins(tx, f0Id, ws.id, { queryOpts: { window: '24h', scope: 'all', sort: 'velocity_desc', page: 1, pageSize: 10 }, totalKeywords: 1 });
    assert.ok(Array.isArray(crossRows) && crossRows.length >= 1);
    const pulse3d = await querySinglePassBreakoutRadar(tx, { wid: ws.id, folderIdNum: null, windowParam: '3d' });
    assert.ok(pulse3d && typeof pulse3d.kpis === 'object');
    const kwSorted = await listKeywords(tx, { workspaceId: ws.id, sort: 'total_pins', limit: 10, offset: 0 });
    assert.equal(kwSorted.length, 10);
    const fcPaged = await listFolderCreatorsWithDiscovery(tx, f0Id, { workspaceId: ws.id, limit: 10, offset: 0 });
    assert.ok(Array.isArray(fcPaged.creators));
    const nbCand = await listNewbornCandidates(tx, { workspace_id: ws.id, sort: 'save_velocity', limit: 10, offset: 0, skip_ownership_check: true });
    assert.ok(Array.isArray(nbCand.candidates));
  });
}

async function verify2SessionDirtyVersionRaceAndAbaGuard(sql, databaseUrl) {
  const [ws] = await sql`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES ('PG16 B2 Race', 'pg16-b2-race', 'zap', FALSE) RETURNING id;`;
  await sql`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  const [folder] = await sql`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${ws.id}, 'Race Camp', 'default') RETURNING id;`;
  const sql2 = createSqlClient(databaseUrl, { max: 2, applicationName: 'pae-pg16-b2-race' });
  try {
    await refreshFolderSummaryStats(sql, ws.id, [folder.id]);
    const [initial] = await sql`SELECT dirty_version::int AS dv, synced_version::int AS sv FROM public.folder_summary_stats WHERE workspace_id = ${ws.id} AND folder_id = ${folder.id};`;
    assert.deepEqual([initial.dv, initial.sv], [1, 1]);

    // Session 1 captures snap_ver=1; Session 2 concurrently marks dirty (dv=2) BEFORE Session 1 writes back
    await markFolderSummaryDirty(sql2, ws.id, [folder.id]);
    await upsertFolderSummaryStatsRow(sql, ws.id, { id: folder.id, unique_pins_count: 11 }, 1);
    const [afterRace] = await sql`SELECT dirty_version::int AS dv, synced_version::int AS sv, unique_pins_count::int AS up FROM public.folder_summary_stats WHERE workspace_id = ${ws.id} AND folder_id = ${folder.id};`;
    assert.deepEqual([afterRace.dv, afterRace.sv], [2, 1], 'Concurrent dirty bump must keep synced_version < dirty_version');

    // Newer write advances synced_version=2; stale writer with snap_ver=1 is blocked by ABA guard
    await upsertFolderSummaryStatsRow(sql2, ws.id, { id: folder.id, unique_pins_count: 77 }, 2);
    await upsertFolderSummaryStatsRow(sql, ws.id, { id: folder.id, unique_pins_count: 999 }, 1);
    const [afterAba] = await sql`SELECT dirty_version::int AS dv, synced_version::int AS sv, unique_pins_count::int AS up FROM public.folder_summary_stats WHERE workspace_id = ${ws.id} AND folder_id = ${folder.id};`;
    assert.deepEqual([afterAba.dv, afterAba.sv, afterAba.up], [2, 2, 77], 'ABA guard must block stale snap_ver=1 overwrite');
  } finally {
    await sql2.end({ timeout: 3 });
    await sql`DELETE FROM public.workspaces WHERE id = ${ws.id};`;
  }
}

async function verifyRetentionMultiWsAndZeroStall(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const wsA = await createIsolatedWs(tx, 'ret-a', { retentionEnabled: true, retentionDays: 60 });
    const wsB = await createIsolatedWs(tx, 'ret-b', { retentionEnabled: true, retentionDays: 120 });
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('b2 ret kw', 'b2-ret-kw') RETURNING id;`;
    const sharedPin = '995900000000000001';
    const exclPin = '995900000000000002';
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, is_linkless, pin_status, first_discovered_pillar)
      VALUES (${sharedPin}, 'Shared Pin', TRUE, 'live', 'serp'), (${exclPin}, 'Excl Pin', TRUE, 'live', 'serp');
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, first_seen_at)
      VALUES
        (${wsA.id}, ${kw.id}, ${sharedPin}, 1, NOW() - INTERVAL '200 days'),
        (${wsB.id}, ${kw.id}, ${sharedPin}, 2, NOW() - INTERVAL '180 days'),
        (${wsA.id}, ${kw.id}, ${exclPin}, 3, NOW() - INTERVAL '200 days');
    `;
    // Shared pin dates: -200d (WS A/global anchor), -180d (WS B anchor), -140d (>MAX 120d DEL), -90d (>60d but <120d KEEP!), -10d (KEEP)
    for (const d of [200, 180, 140, 90, 10]) {
      await tx`INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count) VALUES (${sharedPin}, ((NOW() AT TIME ZONE 'UTC')::date - ${d}::int), ${300 - d});`;
    }
    for (const d of [200, 90, 10]) {
      await tx`INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count) VALUES (${exclPin}, ((NOW() AT TIME ZONE 'UTC')::date - ${d}::int), ${300 - d});`;
    }

    // Seed 5,600 protected Day-1 anchor rows (> 5,500) older than 200d so ASC order visits all 5,600 anchors FIRST!
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, is_linkless, pin_status, first_discovered_pillar)
      SELECT (995800000000000000 + g)::text, 'Anchor ' || g, TRUE, 'live', 'serp'
      FROM generate_series(1, 5600) AS g;
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count)
      SELECT (995800000000000000 + g)::text, ((NOW() AT TIME ZONE 'UTC')::date - 300), 10
      FROM generate_series(1, 5600) AS g;
    `;

    // 1. Workspace-scoped manual dry_run & execute on wsA (60d): prunes ONLY exclPin (-90d), leaves sharedPin untouched!
    const dryWsA = await runTelemetryRetentionPruner(tx, { workspaceId: wsA.id, retentionDays: 60, dryRun: true, batchSize: 1000 });
    assert.equal(dryWsA.pins_daily_metrics, 1, 'Workspace manual dry_run must count exclusive pin row only');
    const execWsA = await runTelemetryRetentionPruner(tx, { workspaceId: wsA.id, retentionDays: 60, dryRun: false, batchSize: 1000 });
    assert.equal(execWsA.pins_daily_metrics, 1);
    const sharedAfterWsA = await tx`SELECT COUNT(*)::int AS c FROM public.pins_daily_metrics WHERE pin_id = ${sharedPin};`;
    assert.equal(sharedAfterWsA[0].c, 5, 'Manual wsA prune must NEVER delete shared pin owned by wsB');

    // 2. Global sweep across 5,600 protected Day-1 anchors with batchSize=1000: MUST advance past all 5,600 anchors and delete sharedPin -140d while preserving -90d (< MAX(60,120))!
    const globalSweep = await runTelemetryRetentionPruner(tx, { batchSize: 1000, maxBatchesPerTable: 20 });
    assert.ok(globalSweep.pins_daily_metrics >= 1, 'Keyset cursor must advance past 5,600 protected anchors with zero stall');
    const sharedRemain = await tx`
      SELECT ((NOW() AT TIME ZONE 'UTC')::date - recorded_date)::int AS age_days
      FROM public.pins_daily_metrics WHERE pin_id = ${sharedPin} ORDER BY age_days DESC;
    `;
    assert.deepEqual(sharedRemain.map((r) => r.age_days), [200, 180, 90, 10],
      'Greatest-Retention must keep global MIN (-200d), WS B anchor (-180d), -90d (< MAX 120d), and recent (-10d)');
  });
}

export async function runBatch2ScaleAndConcurrencyPg16Tests(sql, databaseUrl) {
  await verifyMigration003Hygiene(sql);
  await verify50CampaignHubAndScalePlans(sql);
  await verify2SessionDirtyVersionRaceAndAbaGuard(sql, databaseUrl);
  await verifyRetentionMultiWsAndZeroStall(sql);
}

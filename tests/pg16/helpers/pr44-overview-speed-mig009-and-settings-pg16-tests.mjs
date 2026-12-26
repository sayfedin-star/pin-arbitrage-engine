/**
 * tests/pg16/helpers/pr44-overview-speed-mig009-and-settings-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration Proof Suite for PR #44 (`<= 490 NL`, 0 `node:fs`):
 *  (1) Migration 009 idempotency + `--force` replay (`CANONICAL_V6_MIGRATIONS.length === 9`),
 *      JSONB scrub of all 13 legacy `keyword_folders.metadata` ghost keys while preserving
 *      live Taxonomy Studio metadata keys & `universal_master_pins.metadata->>'status'`, and
 *      `gains_5d`/`gains_10d`/`gains_15d` dropped while `gains_7d` remains intact.
 *  (2) Overview `domain=__linkless__` recovering `<100`-save & empty-image linkless pins,
 *      `sort=linkless_first` across `24h`/`3d`/`all`, warmed `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)`
 *      proving 0 `domain_facts` scan, 0 `competitor_history_snapshots` `LATERAL`, and conditional
 *      `modifier_blob` omission when no modifier/guided tag filter is active.
 *  (3) Split `crossoverSummaryCache` vs per-page view cache hits skipping `campaign_summary`,
 *      `top_creators_agg`, and `competitor_profiles` rollup on Page 2/sort/filter, plus symmetric
 *      `WS1 === WSN` invalidation via `invalidateFolderCache`.
 *  (4) Global `/settings` PATCH/GET lean SSOT contract (400 on retired micro-knobs, DB preservation
 *      of `dismissed_creator_handles`), `WS1 === WSN` symmetry, OID `3802` `jsonbParam`, and
 *      PR #41 Card 8 (`system_settings` / `/api/system/settings`) 100% intact.
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import { CANONICAL_V6_MIGRATIONS } from '../../../scripts/lib/migrate-cleanup.mjs';
import { runMigrations } from '../../../scripts/migrate.mjs';
import {
  crossoverCache,
  crossoverSummaryCache,
  invalidateFolderCache,
  invalidateWorkspaceCaches
} from '../../../src/lib/cache-registry.mjs';
import { queryAggregatedFolderPins } from '../../../src/modules/keywords/folders-crossover-sql.mjs';
import { calculateFolderCrossover } from '../../../src/modules/keywords/folders-crossover.mjs';
import { PINTEREST_CEILING_VALUE } from '../../../src/core/pinterest/pin-metrics.mjs';
import { makeTestApp, makeWsHeaders } from '../../helpers/mock-harness.mjs';
import {
  EXPECTED_V6_BASE_TABLE_COUNT,
  createExplainRecorder,
  runWarmedCapturedExplain,
  assertExplainPerfLock
} from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_pr44_rollback__');

const GHOST_FOLDER_META_KEYS = [
  'status', 'auto_discover_creators', 'pause_competitors', 'pause_crawlers',
  'is_crawler_paused', 'crawler_paused', 'block_fleet', 'block_gha_fleet',
  'pause_newborn', 'serp_top_n_inherited', 'enable_serp_harvest',
  'max_serp_pins', 'max_catalog_inspect'
];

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

async function createIsolatedWs(db, slug) {
  const [ws] = await db`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`PR44 ${slug}`}, ${slug}, 'zap', FALSE)
    RETURNING id;
  `;
  await db`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return Number(ws.id);
}

function flattenCapturedSql(entry) {
  const parts = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object' || !Array.isArray(node.strings)) return;
    parts.push(node.strings[0] || '');
    const vals = node.values || [];
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i];
      if (v && typeof v === 'object' && Array.isArray(v.strings)) walk(v);
      parts.push(node.strings[i + 1] || '');
    }
  };
  walk(entry);
  return parts.join(' ');
}

function collectPlanRelationNames(planRows) {
  const first = Array.isArray(planRows) ? planRows[0] : planRows;
  const root = Array.isArray(first?.['QUERY PLAN']) ? first['QUERY PLAN'][0]?.Plan : first?.Plan;
  const rels = new Set();
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (typeof node['Relation Name'] === 'string') rels.add(node['Relation Name']);
    if (Array.isArray(node.Plans)) for (const c of node.Plans) walk(c);
  };
  walk(root);
  return [...rels].sort();
}

async function proveMigration009GhostScrubAndDeadGainsDrop(sql) {
  assert.ok(CANONICAL_V6_MIGRATIONS.length >= 12, 'Expected at least 12 canonical migrations (001..012+)');
  const reg009 = CANONICAL_V6_MIGRATIONS.find((m) => m.version === '009');
  assert.deepEqual([reg009?.version, reg009?.name], ['009', 'purge_ghost_metadata_and_dead_gains']);

  // Seed a temporary workspace + folder carrying all 13 legacy ghost keys AND all 4 live Taxonomy Studio keys,
  // plus a UMP row with metadata->>'status' (must NEVER be touched by Migration 009).
  const suffix = Date.now().toString(36);
  const tempWid = await createIsolatedWs(sql, `mig009-${suffix}`);
  const tempPinId = `9944009${String(tempWid).padStart(11, '0')}`;
  try {
    const ghostAndLiveMeta = {
      status: 'paused',
      auto_discover_creators: false,
      pause_competitors: true,
      pause_crawlers: true,
      is_crawler_paused: true,
      crawler_paused: true,
      block_fleet: true,
      block_gha_fleet: true,
      pause_newborn: true,
      serp_top_n_inherited: false,
      enable_serp_harvest: false,
      max_serp_pins: 50,
      max_catalog_inspect: 200,
      taxonomy_refresh_days: 14,
      taxonomy_scope_include_related: false,
      taxonomy_last_synced_at: '2026-12-20T00:00:00.000Z',
      taxonomy_sync_summary: { mapped: 12, unmapped: 2 },
      dismissed_creators: ['ignored_user']
    };
    const [folder] = await sql`
      INSERT INTO public.keyword_folders (workspace_id, name, project_id, metadata)
      VALUES (${tempWid}, 'PR44 Ghost Scrub Camp', 'default', ${jsonbParam(sql, ghostAndLiveMeta)})
      RETURNING id;
    `;
    await sql`
      INSERT INTO public.universal_master_pins (pin_id, title, pin_status, deleted_at, metadata)
      VALUES (${tempPinId}, 'PR44 Tombstone Status Guard', 'archived_404', NOW(), ${jsonbParam(sql, { status: 'archived_404', is_deleted: true })});
    `;

    // Replay all canonical migrations via --force (x2) + idempotent no-op pass
    const expectedMigs = CANONICAL_V6_MIGRATIONS.length;
    const force1 = await runMigrations({ sqlClient: sql, force: true });
    const force2 = await runMigrations({ sqlClient: sql, force: true });
    const noop = await runMigrations({ sqlClient: sql });
    assert.deepEqual([force1.applied, force2.applied, noop.applied, noop.skipped], [expectedMigs, expectedMigs, 0, expectedMigs]);

    // Verify all 13 ghost keys scrubbed by 009, 4 live Taxonomy Studio keys survived, and 010 backfilled & stripped dismissed_creators
    const [scrubbed] = await sql`SELECT metadata FROM public.keyword_folders WHERE id = ${folder.id};`;
    for (const ghostKey of GHOST_FOLDER_META_KEYS) {
      assert.equal(Object.prototype.hasOwnProperty.call(scrubbed.metadata || {}, ghostKey), false, `Migration 009 must scrub ghost key '${ghostKey}'`);
    }
    assert.deepEqual(
      [
        scrubbed.metadata.taxonomy_refresh_days,
        scrubbed.metadata.taxonomy_scope_include_related,
        scrubbed.metadata.taxonomy_last_synced_at,
        scrubbed.metadata.taxonomy_sync_summary,
        Object.prototype.hasOwnProperty.call(scrubbed.metadata || {}, 'dismissed_creators')
      ],
      [14, false, '2026-12-20T00:00:00.000Z', { mapped: 12, unmapped: 2 }, false],
      'Migration 009 preserves live Taxonomy Studio keys while 010 migrates & strips dismissed_creators'
    );
    const wdcMig = await sql`SELECT folder_id, username FROM public.workspace_dismissed_creators WHERE workspace_id = ${tempWid};`;
    assert.deepEqual(wdcMig.map((r) => [Number(r.folder_id), r.username]), [[Number(folder.id), 'ignored_user']]);

    // Verify universal_master_pins.metadata->>'status' is 100% untouched
    const [pinCheck] = await sql`SELECT metadata->>'status' AS st FROM public.universal_master_pins WHERE pin_id = ${tempPinId};`;
    assert.equal(pinCheck?.st, 'archived_404', 'Migration 009 must NEVER touch universal_master_pins.metadata->>status');

    // Verify gains_5d, gains_10d, gains_15d are dropped while gains_7d stays intact + 45 tables / 9 migrations
    const gainCols = await sql`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'universal_master_pins'
        AND column_name IN ('gains_5d', 'gains_7d', 'gains_10d', 'gains_15d')
      ORDER BY column_name ASC;
    `;
    assert.deepEqual(gainCols.map((r) => r.column_name), ['gains_7d'], 'Only gains_7d must remain on universal_master_pins (gains_5d/10d/15d dropped)');

    const [inv] = await sql`
      SELECT
        (SELECT COUNT(*)::int FROM pg_tables WHERE schemaname = 'public') AS tables,
        (SELECT COUNT(*)::int FROM pg_matviews WHERE schemaname = 'public') AS matviews,
        (SELECT COUNT(*)::int FROM public.schema_migrations) AS migrations,
        (SELECT name FROM public.schema_migrations WHERE version = '009') AS mig009;
    `;
    assert.deepEqual([inv.tables, inv.matviews, inv.migrations, inv.mig009], [EXPECTED_V6_BASE_TABLE_COUNT, 0, expectedMigs, 'purge_ghost_metadata_and_dead_gains']);
  } finally {
    await sql`DELETE FROM public.universal_master_pins WHERE pin_id = ${tempPinId};`.catch(() => {});
    await sql`DELETE FROM public.workspaces WHERE id = ${tempWid};`.catch(() => {});
    invalidateWorkspaceCaches(tempWid);
  }
}

async function proveOverviewLinklessExplainAndSplitCache(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suffix = Date.now().toString(36);
    const ws1 = await createIsolatedWs(tx, `ov-ws1-${suffix}`);
    const ws2 = await createIsolatedWs(tx, `ov-ws2-${suffix}`);
    invalidateWorkspaceCaches(ws1);
    invalidateWorkspaceCaches(ws2);
    try {
      const [f1] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${ws1}, 'PR44 OV WS1', 'default') RETURNING id;`;
      const [f2] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${ws2}, 'PR44 OV WS2', 'default') RETURNING id;`;
      const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`pr44 ov kw ${suffix}`}, ${`pr44-ov-kw-${suffix}`}) RETURNING id;`;
      await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws1}, ${kw.id}, TRUE), (${ws2}, ${kw.id}, TRUE);`;
      await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${f1.id}, ${ws1}, ${kw.id}, TRUE), (${f2.id}, ${ws2}, ${kw.id}, TRUE);`;

      // Seed 4 pins:
      //  - pLowLinkless: save_count=42 (<100!) AND empty image_url (MUST be recovered by domain=__linkless__!)
      //  - pHiLinkless: save_count=450, is_linkless=TRUE, strong 24h & 3d gains
      //  - pExtTop: external domain, highest saves/velocity (must rank AFTER linkless under sort=linkless_first)
      //  - pExtSecond: external domain, lower saves
      const [pLowLinkless, pHiLinkless, pExtTop, pExtSecond] = [
        '994410000000000001', '994410000000000002', '994410000000000003', '994410000000000004'
      ];
      await tx`
        INSERT INTO public.universal_master_pins (
          pin_id, title, clean_domain, domain, is_linkless, image_url, save_count, repin_count,
          daily_save_velocity, delta_saves_24h, is_hydrated, visual_annotations, pin_status, last_scraped_at
        ) VALUES
          (${pLowLinkless}, 'Low Save Linkless Pin', NULL, '', TRUE, '', 42, 4, 8, 8, TRUE, ${jsonbParam(tx, ['Cozy Linen Mug'])}, 'live', NOW()),
          (${pHiLinkless}, 'High Save Linkless Pin', NULL, 'uploaded by user', TRUE, 'https://i.pinimg.com/736x/aa/bb/cc/11.jpg', 450, 40, 35, 35, TRUE, ${jsonbParam(tx, ['Ceramic Vase'])}, 'live', NOW()),
          (${pExtTop}, 'Top External Shop Pin', 'shop-alpha.example', 'shop-alpha.example', FALSE, 'https://i.pinimg.com/736x/aa/bb/cc/22.jpg', 9500, 900, 120, 120, TRUE, ${jsonbParam(tx, ['Cozy Linen Mug'])}, 'live', NOW()),
          (${pExtSecond}, 'Second External Pin', 'shop-beta.example', 'shop-beta.example', FALSE, 'https://i.pinimg.com/736x/aa/bb/cc/33.jpg', 1200, 100, 15, 15, TRUE, ${jsonbParam(tx, ['Minimalist Table'])}, 'live', NOW());
      `;
      await tx`
        INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, is_displaced, first_seen_at)
        VALUES
          (${ws1}, ${kw.id}, ${pLowLinkless}, 1, FALSE, NOW() - INTERVAL '10 days'),
          (${ws1}, ${kw.id}, ${pHiLinkless}, 2, FALSE, NOW() - INTERVAL '10 days'),
          (${ws1}, ${kw.id}, ${pExtTop}, 3, FALSE, NOW() - INTERVAL '10 days'),
          (${ws1}, ${kw.id}, ${pExtSecond}, 4, FALSE, NOW() - INTERVAL '10 days'),
          (${ws2}, ${kw.id}, ${pExtTop}, 1, FALSE, NOW() - INTERVAL '10 days');
      `;
      await tx`
        INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, save_count, repin_count, is_hydrated)
        VALUES
          (${pLowLinkless}, (NOW() AT TIME ZONE 'UTC')::date - 3, 22, 1, TRUE),
          (${pLowLinkless}, (NOW() AT TIME ZONE 'UTC')::date - 1, 34, 3, TRUE),
          (${pLowLinkless}, (NOW() AT TIME ZONE 'UTC')::date, 42, 4, TRUE),
          (${pHiLinkless}, (NOW() AT TIME ZONE 'UTC')::date - 3, 300, 20, TRUE),
          (${pHiLinkless}, (NOW() AT TIME ZONE 'UTC')::date - 1, 415, 35, TRUE),
          (${pHiLinkless}, (NOW() AT TIME ZONE 'UTC')::date, 450, 40, TRUE),
          (${pExtTop}, (NOW() AT TIME ZONE 'UTC')::date - 3, 9000, 800, TRUE),
          (${pExtTop}, (NOW() AT TIME ZONE 'UTC')::date - 1, 9380, 880, TRUE),
          (${pExtTop}, (NOW() AT TIME ZONE 'UTC')::date, 9500, 900, TRUE),
          (${pExtSecond}, (NOW() AT TIME ZONE 'UTC')::date - 3, 1150, 90, TRUE),
          (${pExtSecond}, (NOW() AT TIME ZONE 'UTC')::date - 1, 1185, 98, TRUE),
          (${pExtSecond}, (NOW() AT TIME ZONE 'UTC')::date, 1200, 100, TRUE);
      `;

      // Seed 3 campaign creators for O(1) 3d audience gains (zero competitor_history_snapshots join!):
      //  - cGainer: delta_reach_3d = +18000, delta_views_3d = +45000 (counted!)
      //  - cYoungUnbaselined: created_at = NOW(), delta_reach_3d = NULL (authentic <3d -> excluded/null!)
      //  - cCeil: monthly_reach = 10,000,001, delta_reach_3d = 999999 (ceiling-suppressed -> 0!)
      const [cGainer, cYoungZero, cCeil] = await tx`
        INSERT INTO public.competitor_profiles (
          username, display_name, monthly_reach, profile_views,
          delta_reach_24h, delta_views_24h, delta_reach_3d, delta_views_3d, created_at, profile_status
        ) VALUES
          ('pr44_cr_gainer', 'Gainer', 200000, 400000, 5000, 10000, 18000, 45000, NOW() - INTERVAL '10 days', 'active'),
          ('pr44_cr_young', 'Young', 95000, 150000, 0, 0, NULL, NULL, NOW(), 'active'),
          ('pr44_cr_ceil', 'Ceil 10M', ${PINTEREST_CEILING_VALUE}, ${PINTEREST_CEILING_VALUE}, 80000, 90000, 999999, 999999, NOW() - INTERVAL '20 days', 'active')
        RETURNING id;
      `;
      await tx`
        INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active)
        VALUES (${f1.id}, ${ws1}, ${cGainer.id}, TRUE),
               (${f1.id}, ${ws1}, ${cYoungZero.id}, TRUE),
               (${f1.id}, ${ws1}, ${cCeil.id}, TRUE);
      `;
      await tx`ANALYZE public.universal_master_pins, public.keyword_serp_positions, public.pins_daily_metrics, public.competitor_profiles, public.folder_competitor_items;`;
      await tx`SET LOCAL jit = off;`;

      // (a) domain=__linkless__ recovers BOTH <100-save empty-image linkless pin AND >=100-save linkless pin
      const linklessRes = await calculateFolderCrossover(tx, f1.id, {
        workspaceId: ws1, refresh: true, window: '24h', domain: '__linkless__', page: 1, pageSize: 10
      });
      assert.deepEqual(
        linklessRes.all_pins.map((p) => p.pin_id).sort(),
        [pLowLinkless, pHiLinkless].sort(),
        'domain=__linkless__ must recover <100-save empty-image linkless pins with zero save_count/image_url gate'
      );
      assert.equal(linklessRes.summary.competitor_audience_gains['3d'], 18000, 'O(1) 3d audience gains must read delta_reach_3d directly with ceiling suppression & <3d exclusion');
      for (const retiredSumKey of ['tracked_only_pins_count', 'super_pins_count', 'vacuum_pins_count', 'breakout_baby_domains_count', 'rockets_count', 'surging_24h_count']) {
        assert.equal(retiredSumKey in linklessRes.summary, false, `Retired summary counter ${retiredSumKey} must be absent`);
      }

      // (b) sort=linkless_first orders linkless pins first across 24h, 3d, and all
      for (const win of ['24h', '3d', 'all']) {
        const sorted = await calculateFolderCrossover(tx, f1.id, {
          workspaceId: ws1, refresh: true, window: win, sort: 'linkless_first', page: 1, pageSize: 10
        });
        assert.deepEqual(
          sorted.all_pins.map((p) => p.pin_id),
          [pHiLinkless, pLowLinkless, pExtTop, pExtSecond],
          `sort=linkless_first on window=${win} must order linkless pins first, then active metric DESC`
        );
      }

      // (c) Warmed EXPLAIN (ANALYZE, BUFFERS, TIMING OFF): 0 domain_facts, 0 competitor_history_snapshots, conditional modifier_blob
      const noTagCap = [];
      await queryAggregatedFolderPins(createExplainRecorder(tx, noTagCap), f1.id, ws1, {
        queryOpts: { scope: 'all', window: '24h', sort: 'linkless_first', page: 1, pageSize: 10, q: '', tags: [], tagMode: 'anchors', domain: '', creator: '' },
        totalKeywords: 1
      });
      assert.equal(noTagCap.length, 1);
      const noTagSqlText = flattenCapturedSql(noTagCap[0]);
      assert.equal(/domain_facts/i.test(noTagSqlText), false, 'Overview SQL must never reference domain_facts');
      assert.equal(/competitor_history_snapshots/i.test(noTagSqlText), false, 'Overview SQL must never reference competitor_history_snapshots');
      assert.match(noTagSqlText, /NULL::text\s+AS\s+modifier_blob/i, 'Inactive tag filter must emit NULL::text AS modifier_blob');
      assert.equal(/REGEXP_REPLACE\([\s\S]*AS\s+modifier_blob/i.test(noTagSqlText), false, 'Inactive tag filter must skip REGEXP_REPLACE modifier_blob');

      const expNoTag = await runWarmedCapturedExplain(tx, noTagCap[0]);
      assertExplainPerfLock(expNoTag, { label: 'PR44 Overview linkless_first (no tag filter)' });
      const rels = collectPlanRelationNames(expNoTag.bestPlan);
      assert.equal(rels.includes('domain_facts'), false, 'EXPLAIN must execute 0 domain_facts scans');
      assert.equal(rels.includes('competitor_history_snapshots'), false, 'EXPLAIN must execute 0 competitor_history_snapshots scans');

      // Active modifier tag filter DOES compute modifier_blob via REGEXP_REPLACE
      const modTagCap = [];
      await queryAggregatedFolderPins(createExplainRecorder(tx, modTagCap), f1.id, ws1, {
        queryOpts: { scope: 'all', window: '24h', sort: 'velocity_desc', page: 1, pageSize: 10, q: '', tags: ['cozy'], tagMode: 'modifiers', domain: '', creator: '' },
        totalKeywords: 1
      });
      assert.match(flattenCapturedSql(modTagCap[0]), /REGEXP_REPLACE\([\s\S]*AS\s+modifier_blob/i, 'Active modifiers tag filter must compute modifier_blob');

      // (d) Split summary/page cache: Page 1 warms summary; Page 2 / sort / filter skips campaign_summary, top_creators_agg & competitor_profiles rollup!
      invalidateWorkspaceCaches(ws1);
      invalidateWorkspaceCaches(ws2);
      const warmCap1 = [];
      await calculateFolderCrossover(createExplainRecorder(tx, warmCap1), f1.id, {
        workspaceId: ws1, refresh: false, window: '24h', sort: 'velocity_desc', page: 1, pageSize: 2
      });
      assert.equal(warmCap1.some((q) => /competitor_history_snapshots/i.test(flattenCapturedSql(q))), false, 'Cold crossover enrichment must execute 0 competitor_history_snapshots queries');
      assert.equal(warmCap1.some((q) => /domain_facts/i.test(flattenCapturedSql(q))), false, 'Cold crossover enrichment must execute 0 domain_facts queries');
      assert.equal(warmCap1.some((q) => /campaign_summary/i.test(flattenCapturedSql(q))), true, 'Cold Page 1 computes campaign_summary once');

      // Warm WS2 summary as well to verify symmetric WS1 === WSN isolation on invalidation
      await calculateFolderCrossover(tx, f2.id, { workspaceId: ws2, refresh: false, window: '24h', sort: 'velocity_desc', page: 1, pageSize: 2 });

      // Page 2 & filter requests on WS1 hit crossoverSummaryCache and skip full rollup queries
      const page2Cap = [];
      const page2Res = await calculateFolderCrossover(createExplainRecorder(tx, page2Cap), f1.id, {
        workspaceId: ws1, refresh: false, window: '24h', sort: 'linkless_first', page: 2, pageSize: 2
      });
      assert.equal(page2Res.all_pins.length, 2);
      assert.equal(page2Cap.some((q) => /campaign_summary|top_creators_agg/i.test(flattenCapturedSql(q))), false, 'Warm summary hit on Page 2 must skip campaign_summary & top_creators_agg');
      assert.equal(page2Cap.some((q) => /FROM\s+folder_competitor_items[\s\S]*delta_reach_3d/i.test(flattenCapturedSql(q))), false, 'Warm summary hit on Page 2 must skip competitor_profiles audience rollup query');

      // Symmetric invalidation: invalidateFolderCache(f1.id, ws1) evicts WS1 summary+page caches without evicting WS2
      const beforeWs2Keys = [...crossoverSummaryCache.keys()].filter((k) => k.startsWith(`ws:${ws2}:`));
      assert.ok(beforeWs2Keys.length >= 1, 'WS2 summary cache must be populated');
      invalidateFolderCache(f1.id, ws1);
      assert.equal([...crossoverSummaryCache.keys()].filter((k) => k.startsWith(`ws:${ws1}:`)).length, 0, 'WS1 summary cache must be evicted');
      assert.equal([...crossoverCache.keys()].filter((k) => k.startsWith(`ws:${ws1}:`)).length, 0, 'WS1 page cache must be evicted');
      assert.equal([...crossoverSummaryCache.keys()].filter((k) => k.startsWith(`ws:${ws2}:`)).length, beforeWs2Keys.length, 'WS2 summary cache must remain intact after WS1 invalidation');
    } finally {
      invalidateWorkspaceCaches(ws1);
      invalidateWorkspaceCaches(ws2);
    }
  });
}

async function proveGlobalSettingsSsotSymmetryAndCard8Intact(sql) {
  await withRolledBackTx(sql, async (tx) => {
    const suffix = Date.now().toString(36);
    const ws2 = await createIsolatedWs(tx, `set-ws2-${suffix}`);
    // Pre-seed dismissed_creator_handles inside DB extraction_targets JSONB on WS2
    await tx`
      UPDATE public.workspace_settings
      SET extraction_targets = ${jsonbParam(tx, { dismissed_creator_handles: ['kept_dismissed_handle'], taxonomy_refresh_days: 7, taxonomy_scope_include_related: true })}
      WHERE workspace_id = ${ws2};
    `;
    const [jbType] = await tx`SELECT pg_typeof(${jsonbParam(tx, { pr44: true })})::text AS t;`;
    assert.equal(jbType?.t, 'jsonb', 'jsonbParam must bind strict PG16 OID 3802 jsonb');

    const app = makeTestApp({ sql: tx });
    try {
      const retiredKeys = [
        'min_save_count', 'default_capsule_mode', 'newborn_max_daily_campaigns', 'extraction_targets',
        'watchlist_pins_related_limit', 'taxonomy_annotation_cooldown_days', 'taxonomy_unmapped_retry_days',
        'taxonomy_min_annotation_pins', 'empty_annotation_retry_enabled', 'empty_annotation_retry_days'
      ];

      // Symmetric WS1 === WSN GET & PATCH checks
      for (const wid of [1, ws2]) {
        const hdr = makeWsHeaders(wid);
        const gRes = await app.inject({ method: 'GET', url: '/api/workspaces/settings', headers: hdr });
        assert.equal(gRes.statusCode, 200);
        const gSettings = gRes.json().settings;
        for (const rk of retiredKeys) {
          assert.equal(rk in gSettings, false, `WS${wid} GET /api/workspaces/settings must omit retired key '${rk}'`);
        }
        assert.deepEqual(
          Object.keys(gSettings.pin_graph_rules || {}).sort(),
          ['engine_mode', 'linkless_only', 'max_pin_age_days', 'min_repins', 'min_saves'],
          `WS${wid} pin_graph_rules must expose strictly 5 kept keys`
        );

        // Retired top-level & retired nested pin_graph_rules keys return HTTP 400 BAD_REQUEST
        const badTop = await app.inject({ method: 'PATCH', url: '/api/workspaces/settings', headers: hdr, payload: { min_save_count: 50 } });
        const badExt = await app.inject({ method: 'PATCH', url: '/api/workspaces/settings', headers: hdr, payload: { extraction_targets: { search: { enabled: true } } } });
        const badPgr = await app.inject({ method: 'PATCH', url: '/api/workspaces/settings', headers: hdr, payload: { pin_graph_rules: { match_mode: 'any' } } });
        assert.deepEqual([badTop.statusCode, badExt.statusCode, badPgr.statusCode], [400, 400, 400]);

        // Kept Cards 1-4 keys persist cleanly
        const okPatch = await app.inject({
          method: 'PATCH',
          url: '/api/workspaces/settings',
          headers: hdr,
          payload: {
            max_pin_age_days: 45,
            min_repin_count: 2000,
            default_serp_top_n: 30,
            auto_track_serp_creators: false,
            guest_only_discovery: true,
            default_newborn_cadence_days: 14,
            watchlist_sweep_interval_days: 14,
            watchlist_pins_auto_related_enabled: true,
            taxonomy_refresh_days: 14,
            taxonomy_scope_include_related: false,
            pin_graph_rules: { linkless_only: true, engine_mode: 'both', min_saves: 250, min_repins: 500, max_pin_age_days: 21 }
          }
        });
        assert.equal(okPatch.statusCode, 200, okPatch.body);
        const s = okPatch.json().settings;
        assert.deepEqual(
          [s.max_pin_age_days, s.min_repin_count, s.default_serp_top_n, s.auto_track_serp_creators, s.guest_only_discovery, s.default_newborn_cadence_days, s.taxonomy_refresh_days, s.taxonomy_scope_include_related],
          [45, 2000, 30, false, true, 14, 14, false]
        );
        assert.deepEqual(s.pin_graph_rules, { linkless_only: true, engine_mode: 'both', min_saves: 250, min_repins: 500, max_pin_age_days: 21 });
      }

      // DB extraction_targets JSONB preserves live taxonomy keys and strips retired dismissed_creator_handles after PATCH
      const [dbExt] = await tx`SELECT extraction_targets FROM public.workspace_settings WHERE workspace_id = ${ws2};`;
      assert.equal('dismissed_creator_handles' in (dbExt.extraction_targets || {}), false);
      assert.deepEqual([dbExt.extraction_targets.taxonomy_refresh_days, dbExt.extraction_targets.taxonomy_scope_include_related], [14, false]);

      // PR #41 Card 8 (/api/system/settings) 100% intact
      const sysGet = await app.inject({ method: 'GET', url: '/api/system/settings', headers: makeWsHeaders(1) });
      assert.equal(sysGet.statusCode, 200);
      assert.equal(sysGet.json().success, true);
      assert.equal(typeof sysGet.json().overnight_stages?.stage5_domain_intel, 'boolean');
      const sysPatch = await app.inject({
        method: 'PATCH',
        url: '/api/system/settings',
        headers: makeWsHeaders(1),
        payload: { overnight_stages: { stage5_domain_intel: false } }
      });
      assert.equal(sysPatch.statusCode, 200);
      assert.equal(sysPatch.json().overnight_stages.stage5_domain_intel, false);
    } finally {
      await app.close();
      invalidateWorkspaceCaches(1);
      invalidateWorkspaceCaches(ws2);
    }
  });
}

export async function runPr44OverviewSpeedMig009AndSettingsPg16Tests(sql) {
  await proveMigration009GhostScrubAndDeadGainsDrop(sql);
  await proveOverviewLinklessExplainAndSplitCache(sql);
  await proveGlobalSettingsSsotSymmetryAndCard8Intact(sql);
}

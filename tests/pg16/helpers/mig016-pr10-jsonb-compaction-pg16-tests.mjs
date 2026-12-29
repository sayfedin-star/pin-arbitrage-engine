/**
 * tests/pg16/helpers/mig016-pr10-jsonb-compaction-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Verification Suite for PR-10 Migration 016 (<= 480 NL, LF-only, 0 BOM, 0 node:fs):
 *  (1) Migration 016 replay (16 canonical migrations 001..016, pass2.applied === 0, --force x2),
 *      45/0/0/4/4 catalog invariants, unpartitioned relkind='r' on PDM & KSDH, and LZ4 compression
 *      (attcompression='l') on UMP.{metadata,description} & PIT.{breadcrumbs,related_interests,ideas_pivots}.
 *  (2) Pre-016 legacy UMP/PIT backfill inside rolled-back tx: dead board keys stripped, all 8 non-standard
 *      annotations_with_links preserved byte-for-byte, positional PIT tuples with untouched breadcrumbs,
 *      intact timestamps, pass-2 0-update idempotency (pg_stat_get_xact_tuples_updated delta === 0), and
 *      live Pin Dossier / Campaign Crossover / Domain Dossier / Taxonomy / Migration 011 SQL execution.
 *  (3) Retired idx_ksdh_pin_id === null, 9 preserved indexes, DEFERRABLE rank swap, and warmed
 *      EXPLAIN (ANALYZE, BUFFERS, TIMING OFF) Index Scan locks on idx_ksdh_ws_pin_date (0 Seq Scans).
 */

import assert from 'node:assert/strict';

import { jsonbParam, runInSavepoint } from '../../../src/db/client.mjs';
import { CANONICAL_V6_MIGRATIONS } from '../../../scripts/lib/migrate-cleanup.mjs';
import { runMigrations } from '../../../scripts/migrate.mjs';
import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import { fetchUniversalPinDossier } from '../../../src/modules/pins/dossier-reader.mjs';
import { buildPinSerpCampaignsAndNewbornSql } from '../../../src/modules/pins/dossier-serp-history-sql.mjs';
import { calculateFolderCrossover } from '../../../src/modules/keywords/folders-crossover.mjs';
import { getDomainDeepDossier } from '../../../src/modules/domains/dossier-blueprint-service.mjs';
import { getInterestTaxonomyCacheEntry } from '../../../src/modules/keywords/trends-cache.mjs';
import { hydrateStage0TaxonomyBatch } from '../../../src/modules/newborn/stage0-taxonomy-hydrator.mjs';
import { reconcileTrackedKeywordsFromTaxonomy } from '../../../src/modules/keywords/taxonomy-service.mjs';
import { listKeywords } from '../../../src/modules/keywords/serp-dossier-list.mjs';
import { getKeywordSERPComparison } from '../../../src/modules/keywords/serp-dossier-service.mjs';
import { loadMigrationBytes } from '../../helpers/mock-harness.mjs';
import {
  EXPECTED_V6_BASE_TABLE_COUNT, measurePg16CpuScale, runWarmedExplain,
  assertExplainPerfLock, createExplainRecorder, runWarmedCapturedExplain
} from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_mig016_rollback__');

async function withRolledBackTx(sql, fn) {
  try {
    await sql.begin(async (tx) => { await fn(tx); throw ROLLBACK_SENTINEL; });
  } catch (err) {
    if (err !== ROLLBACK_SENTINEL) throw err;
  }
}

async function createIsoWs(db, slug) {
  const [ws] = await db`INSERT INTO public.workspaces (name, slug, icon, is_default) VALUES (${`Mig016 ${slug}`}, ${slug}, 'zap', FALSE) RETURNING id;`;
  await db`INSERT INTO public.workspace_settings (workspace_id) VALUES (${ws.id});`;
  return Number(ws.id);
}

async function proveMig016ReplayAndCatalogInvariants(sql) {
  const expectedMigCount = CANONICAL_V6_MIGRATIONS.length;
  assert.ok(expectedMigCount >= 16, `Expected at least 16 canonical migrations, got ${expectedMigCount}`);
  assert.deepEqual(CANONICAL_V6_MIGRATIONS.find((m) => m.version === '016'), { version: '016', name: 'pg16_jsonb_compaction_and_safe_indexes' });

  const force1 = await runMigrations({ sqlClient: sql, force: true });
  const force2 = await runMigrations({ sqlClient: sql, force: true });
  const pass2 = await runMigrations({ sqlClient: sql });
  assert.deepEqual([force1.applied, force2.applied, pass2.applied, pass2.skipped], [expectedMigCount, expectedMigCount, 0, expectedMigCount]);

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
      (SELECT relkind::text FROM pg_class WHERE oid = 'public.pins_daily_metrics'::regclass) AS pdm_relkind,
      (SELECT relkind::text FROM pg_class WHERE oid = 'public.keyword_serp_daily_history'::regclass) AS ksdh_relkind;
  `;
  assert.deepEqual(
    [inv.tables, inv.matviews, inv.user_views, inv.funcs, inv.triggers, inv.migrations, inv.pdm_relkind, inv.ksdh_relkind],
    [EXPECTED_V6_BASE_TABLE_COUNT, 0, 0, 4, 4, expectedMigCount, 'r', 'r'],
    'Migration 016 must preserve canonical base tables, 0 matviews/views, 4 funcs, 4 triggers, canonical migrations, and unpartitioned PDM/KSDH'
  );

  const lz4Rows = await sql`
    SELECT c.relname, a.attname, a.attcompression::text AS attcompression
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND NOT a.attisdropped
      AND ((c.relname = 'universal_master_pins' AND a.attname IN ('metadata', 'description'))
        OR (c.relname = 'pinterest_interest_taxonomy' AND a.attname IN ('breadcrumbs', 'related_interests', 'ideas_pivots')))
    ORDER BY c.relname ASC, a.attname ASC;
  `;
  assert.deepEqual(
    lz4Rows.map((r) => [r.relname, r.attname, r.attcompression]),
    [
      ['pinterest_interest_taxonomy', 'breadcrumbs', 'l'],
      ['pinterest_interest_taxonomy', 'ideas_pivots', 'l'],
      ['pinterest_interest_taxonomy', 'related_interests', 'l'],
      ['universal_master_pins', 'description', 'l'],
      ['universal_master_pins', 'metadata', 'l']
    ],
    'All 5 UMP & PIT TOAST columns must have pg_attribute.attcompression = l (lz4)'
  );
}

async function provePre016BackfillAndIdempotency(sql) {
  const sql016 = (await loadMigrationBytes('016_pg16_jsonb_compaction_and_safe_indexes.sql')).toString('utf8');
  const sql011 = (await loadMigrationBytes('011_serp_hysteresis_and_promoted_toggle.sql')).toString('utf8');
  const sfx = Date.now().toString(36);
  let wsId = null;

  try {
    await withRolledBackTx(sql, async (tx) => {
      wsId = await createIsoWs(tx, `bf-${sfx}`);
      const [folder] = await tx`INSERT INTO public.keyword_folders (workspace_id, name, project_id) VALUES (${wsId}, 'Mig016 Campaign', 'default') RETURNING id;`;
      const pitTerm = `mig016 autumn decor ${sfx}`;
      const pitSlug = `mig016-autumn-decor-${sfx}`;
      const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${pitTerm}, ${pitSlug}) RETURNING id;`;
      await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${wsId}, ${kw.id}, TRUE);`;
      await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${wsId}, ${kw.id}, TRUE);`;

      const pinA = '991601000000000001';
      const pinB = '991601000000000002';
      const domainName = `mig016-brand-${sfx}.com`;
      const awlA = [
        { name: 'Cozy Boho Kitchen', idea_id: '901122334455', url: '/ideas/cozy-boho-kitchen/901122334455/' },
        { name: 'Warm Fall Living', idea_id: '901122334456', url: 'https://www.pinterest.com/ideas/warm-fall-living/901122334456/' },
        { name: 'Funny Christmas Games', url: '/shopping/funny-christmas-games/925963044688/' },
        { name: 'How To Do Christmas Nail Art', url: '/answers/how-to-do-christmas-nail-art/929927311511/' },
        { name: 'Recette Sant\u00e9', idea_id: '956400406326', url: '/ideas/recette-sant\u00e9/956400406326/' },
        { name: "Libby's Pumpkin Pie Recipe", idea_id: '904045420376', url: '/ideas/libby%27s-pumpkin-pie-recipe/904045420376/' },
        { name: 'Reese\u2019s Christmas Cookies', idea_id: '905611541444', url: '/ideas/reese%E2%80%99s-christmas-cookies/905611541444/' },
        { name: '\u06a9\u0648\u06a9\u06cc', idea_id: '902226605871', url: '/ideas/%DA%A9%D9%88%DA%A9%DB%8C/902226605871/' },
        { name: 'How To Make Perfect Brussels Sprouts', idea_id: '912320156882', url: '/ideas/how-to-make-brussels-sprouts/912320156882/' }
      ];
      const awlB = [
        { name: 'Rustic Fall Wreath', idea_id: '901122334457', url: '/ideas/rustic-fall-wreath/901122334457/' },
        { name: 'Simple Fall Christmas Nails', idea_id: '897256120791', url: '/ideas/simple-fall--christmas-nails/897256120791/' },
        { name: 'Fall Soup', idea_id: '12345', url: '/ideas/fall-soup/12345/?utm=1#top' },
        { name: 'Tag Only' }
      ];
      const legacyMetaA = {
        board_cover_url: 'https://i.pinimg.com/200x/cover.jpg', board_thumbnail_url: 'https://i.pinimg.com/200x/thumb.jpg', board_name: 'Meta Board Dup A',
        pinner: { username: 'legacy_pinner', full_name: 'Legacy Pinner', follower_count: 3200 },
        domain_official_user: { username: 'legacy_brand', full_name: 'Legacy Brand', follower_count: 8400 },
        seo_title: 'Legacy Distinct SEO Title', seo_description: 'Legacy distinct search meta description for pin A.', annotations_with_links: awlA
      };
      const legacyMetaB = { board_cover_url: 'https://i.pinimg.com/200x/cover-b.jpg', board_name: 'Meta Board Dup B', annotations_with_links: awlB };

      await tx`
        INSERT INTO public.universal_master_pins (
          pin_id, title, description, domain, clean_domain, destination_url, is_linkless,
          board_name, save_count, repin_count, is_hydrated, pin_status, visual_annotations, metadata, last_scraped_at, updated_at
        ) VALUES
          (${pinA}, 'Legacy Compaction Pin A', 'Main description for Pin A.', ${domainName}, ${domainName}, ${`https://${domainName}/pin-a`}, FALSE,
           'Legacy Top Board A', 620, 95, TRUE, 'live', ${jsonbParam(tx, awlA.map((a) => a.name))},
           ${jsonbParam(tx, legacyMetaA)}, '2026-06-01T11:30:00Z'::timestamptz, '2026-06-01T12:00:00Z'::timestamptz),
          (${pinB}, 'Legacy Compaction Pin B', 'Main description for Pin B.', ${domainName}, ${domainName}, ${`https://${domainName}/pin-b`}, FALSE,
           'Legacy Top Board B', 180, 22, TRUE, 'live', ${jsonbParam(tx, awlB.map((a) => a.name))},
           ${jsonbParam(tx, legacyMetaB)}, '2026-06-02T11:30:00Z'::timestamptz, '2026-06-02T12:00:00Z'::timestamptz);
      `;
      await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced, auth_last_seen_at) VALUES (${wsId}, ${kw.id}, ${pinA}, 1, 1, FALSE, NOW()), (${wsId}, ${kw.id}, ${pinB}, 2, 2, FALSE, NOW());`;
      await tx`INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active) VALUES (${folder.id}, ${wsId}, ${pinA}, 'search', TRUE);`;

      const legacyCrumbs = [{ name: 'Home Decor', id: '910001' }, { name: 'Seasonal', id: '910002', url: 'https://www.pinterest.com/ideas/custom-seasonal/910002/' }];
      const legacyRel = [
        { name: 'Food &amp; Drink', id: '900101', url: '/ideas/food-drink/900101/' },
        { name: 'Custom Alias', id: '900102', url: '/ideas/editorial-slug/900102/' },
        { name: 'Shopping Hub', url: '/shopping/holiday-gifts/900103/' },
        { name: 'Bare Rel' }
      ];
      const legacyPiv = [
        { label: 'Boho &amp; Cozy', full_name: 'Boho &amp; Cozy', url: '/ideas/boho-cozy/900201/' },
        { label: 'Short', full_name: 'Full Expanded &amp; Name', url: '/ideas/full-expanded-name/900202/' },
        { label: 'Piv Q', full_name: 'Piv Q', url: '/ideas/piv-q/900203/?a=1#b' },
        { label: 'Answers Piv', full_name: 'Answers Piv', url: '/answers/how-to-paint/900205/' }
      ];
      const pitUpdatedIso = '2026-06-03T10:00:00.000Z';
      const pitExpiresIso = new Date(Date.now() + 30 * 86400_000).toISOString();
      await tx`
        INSERT INTO public.pinterest_interest_taxonomy (
          country, slug, mapped, interest_id, name, url_name, canonical_url,
          search_volume, has_explicit_volume, breadcrumbs, related_interests, ideas_pivots, updated_at, expires_at
        ) VALUES (
          'US', ${pitSlug}, TRUE, '9160160', 'Mig016 Autumn Decor', ${pitSlug}, ${`https://www.pinterest.com/ideas/${pitSlug}/9160160/`},
          48000, TRUE, ${jsonbParam(tx, legacyCrumbs)}, ${jsonbParam(tx, legacyRel)}, ${jsonbParam(tx, legacyPiv)},
          ${pitUpdatedIso}::timestamptz, ${pitExpiresIso}::timestamptz
        );
      `;

      // Pass 1: Execute Migration 016 SQL directly against legacy fixtures
      await tx.unsafe(sql016);

      const [deadRem] = await tx`SELECT COUNT(*)::int AS cnt FROM public.universal_master_pins WHERE metadata ?| ARRAY['board_cover_url', 'board_thumbnail_url', 'board_name']::text[];`;
      assert.equal(deadRem.cnt, 0, '0 UMP rows may retain board_cover_url, board_thumbnail_url, or metadata.board_name');

      const [rowA, rowB] = await tx`SELECT pin_id, board_name, metadata, last_scraped_at, updated_at FROM public.universal_master_pins WHERE pin_id IN (${pinA}, ${pinB}) ORDER BY pin_id ASC;`;
      assert.deepEqual(
        [rowA.board_name, new Date(rowA.updated_at).toISOString(), new Date(rowA.last_scraped_at).toISOString(), new Date(rowB.updated_at).toISOString(), new Date(rowB.last_scraped_at).toISOString()],
        ['Legacy Top Board A', '2026-06-01T12:00:00.000Z', '2026-06-01T11:30:00.000Z', '2026-06-02T12:00:00.000Z', '2026-06-02T11:30:00.000Z']
      );
      assert.deepEqual(
        [rowA.metadata.pinner?.username, rowA.metadata.domain_official_user?.username, rowA.metadata.seo_title, rowA.metadata.seo_description],
        ['legacy_pinner', 'legacy_brand', 'Legacy Distinct SEO Title', 'Legacy distinct search meta description for pin A.']
      );
      assert.deepEqual(rowA.metadata.annotations_with_links, [
        { name: 'Cozy Boho Kitchen', idea_id: '901122334455' },
        { name: 'Warm Fall Living', idea_id: '901122334456' },
        awlA[2], awlA[3], awlA[4], awlA[5], awlA[6], awlA[7], awlA[8]
      ], 'Derivable AWL URLs stripped & classes 1..6 preserved byte-for-byte');
      assert.deepEqual(rowB.metadata.annotations_with_links, [
        { name: 'Rustic Fall Wreath', idea_id: '901122334457' },
        awlB[1], awlB[2], awlB[3]
      ], 'Derivable AWL URL stripped & classes 7..8 preserved byte-for-byte');

      const [pitAfter] = await tx`
        SELECT updated_at, expires_at,
          (SELECT bool_and(jsonb_typeof(e) = 'object') FROM jsonb_array_elements(breadcrumbs) e) AS bc_all_obj,
          (SELECT bool_and(jsonb_typeof(e) = 'array') FROM jsonb_array_elements(related_interests) e) AS rel_all_arr,
          (SELECT bool_and(jsonb_typeof(e) = 'array') FROM jsonb_array_elements(ideas_pivots) e) AS piv_all_arr
        FROM public.pinterest_interest_taxonomy WHERE country = 'US' AND slug = ${pitSlug};
      `;
      assert.deepEqual([pitAfter.bc_all_obj, pitAfter.rel_all_arr, pitAfter.piv_all_arr], [true, true, true]);
      assert.deepEqual([new Date(pitAfter.updated_at).toISOString(), new Date(pitAfter.expires_at).toISOString()], [pitUpdatedIso, pitExpiresIso]);

      // Pass 2: Re-execute Migration 016 SQL and assert strictly 0 tuple updates on both UMP and PIT
      const [statBefore] = await tx`SELECT pg_stat_get_xact_tuples_updated('public.universal_master_pins'::regclass)::bigint AS ump_upd, pg_stat_get_xact_tuples_updated('public.pinterest_interest_taxonomy'::regclass)::bigint AS pit_upd;`;
      await tx.unsafe(sql016);
      const [statAfter] = await tx`SELECT pg_stat_get_xact_tuples_updated('public.universal_master_pins'::regclass)::bigint AS ump_upd, pg_stat_get_xact_tuples_updated('public.pinterest_interest_taxonomy'::regclass)::bigint AS pit_upd;`;
      assert.equal(Number(statAfter.ump_upd) - Number(statBefore.ump_upd), 0, 'Migration 016 pass 2 must update 0 UMP tuples');
      assert.equal(Number(statAfter.pit_upd) - Number(statBefore.pit_upd), 0, 'Migration 016 pass 2 must update 0 PIT tuples');

      // Live Pin Dossier, Campaign Crossover, and Domain Dossier return 100% intact < 65 KiB payloads
      const dossier = await fetchUniversalPinDossier({ sql: tx, pinId: pinA, workspaceId: wsId, bypassCache: true });
      assert.equal(dossier.success, true);
      assert.ok(Buffer.byteLength(JSON.stringify(dossier), 'utf8') < 65 * 1024, 'Pin Dossier must stay < 65 KiB');
      const det = new Map(dossier.creative.visual_annotations_detailed.map((a) => [a.name, a]));
      assert.deepEqual(
        [det.get('Cozy Boho Kitchen')?.url, det.get('Warm Fall Living')?.url, det.get('Funny Christmas Games')?.url, det.get('How To Do Christmas Nail Art')?.url, det.get('How To Make Perfect Brussels Sprouts')?.url],
        ['https://www.pinterest.com/ideas/cozy-boho-kitchen/901122334455/', 'https://www.pinterest.com/ideas/warm-fall-living/901122334456/', 'https://www.pinterest.com/shopping/funny-christmas-games/925963044688/', 'https://www.pinterest.com/answers/how-to-do-christmas-nail-art/929927311511/', 'https://www.pinterest.com/ideas/how-to-make-brussels-sprouts/912320156882/']
      );
      assert.equal(dossier.seo.seo_title, 'Legacy Distinct SEO Title');

      const crossover = await calculateFolderCrossover(tx, folder.id, { workspaceId: wsId, refresh: true });
      assert.ok(Buffer.byteLength(JSON.stringify(crossover), 'utf8') < 65 * 1024 && (crossover.all_pins || []).some((p) => p.pin_id === pinA));

      const domDossier = await getDomainDeepDossier(tx, domainName, { workspaceId: wsId, fastPath: true });
      assert.ok(Buffer.byteLength(JSON.stringify(domDossier), 'utf8') < 65 * 1024 && domDossier.domain === domainName);

      // Compacted PIT readers + breadcrumb SQL consumers (reconcile, serp-dossier-list, serp-dossier-service, Mig 011 SQL)
      const cacheEntry = await getInterestTaxonomyCacheEntry(tx, pitSlug, { country: 'US' });
      assert.equal(cacheEntry.hit, true);
      assert.deepEqual(cacheEntry.payload.related_interests, [
        { name: 'Food &amp; Drink', key: 'Food &amp; Drink', id: '900101', url: '/ideas/food-drink/900101/' },
        { name: 'Custom Alias', key: 'Custom Alias', id: '900102', url: '/ideas/editorial-slug/900102/' },
        { name: 'Shopping Hub', key: 'Shopping Hub', id: '', url: '/shopping/holiday-gifts/900103/' },
        { name: 'Bare Rel', key: 'Bare Rel', id: '', url: '/ideas/bare-rel/' }
      ]);
      assert.deepEqual(cacheEntry.payload.ideas_pivots, [
        { label: 'Boho &amp; Cozy', full_name: 'Boho &amp; Cozy', url: '/ideas/boho-cozy/900201/', id: '900201' },
        { label: 'Short', full_name: 'Full Expanded &amp; Name', url: '/ideas/full-expanded-name/900202/', id: '900202' },
        { label: 'Piv Q', full_name: 'Piv Q', url: '/ideas/piv-q/900203/?a=1#b', id: '900203' },
        { label: 'Answers Piv', full_name: 'Answers Piv', url: '/answers/how-to-paint/900205/', id: '' }
      ]);

      const stage0 = await hydrateStage0TaxonomyBatch(tx, [pitTerm], { country: 'US' });
      assert.deepEqual([stage0.dbHitCount, stage0.liveFetchedCount], [1, 0]);
      assert.deepEqual(stage0.taxonomyBySlug.get(pitSlug)?.related_interests, cacheEntry.payload.related_interests);
      assert.deepEqual(stage0.taxonomyBySlug.get(pitSlug)?.ideas_pivots, cacheEntry.payload.ideas_pivots);

      await reconcileTrackedKeywordsFromTaxonomy(tx, { country: 'US', slugs: [pitSlug] });
      const kwList = await listKeywords(tx, { workspaceId: wsId, folderId: folder.id, bypassCache: true });
      assert.equal(kwList.length, 1);
      assert.ok(Array.isArray(kwList[0].seo_breadcrumbs) && kwList[0].seo_breadcrumbs.length === 2);

      const serpComp = await getKeywordSERPComparison(tx, kw.id, null, { workspaceId: wsId, country: 'US', forceRefresh: true });
      assert.ok(serpComp && serpComp.keyword);

      await tx`UPDATE public.tracked_keywords SET seo_breadcrumbs = '[]'::jsonb, interest_id = NULL, search_volume = NULL, taxonomy_checked_at = NULL WHERE id = ${kw.id};`;
      await tx.unsafe(sql011);
      const [tkAfter011] = await tx`SELECT interest_id, search_volume, seo_breadcrumbs FROM public.tracked_keywords WHERE id = ${kw.id};`;
      assert.deepEqual([tkAfter011.interest_id, Number(tkAfter011.search_volume), tkAfter011.seo_breadcrumbs.length], ['9160160', 48000, 2]);
    });
  } finally {
    if (wsId) invalidateWorkspaceCaches(wsId);
  }
}

async function provePreservedIndexesDeferrableAndKsdhExplain(sql) {
  const [idxState] = await sql`
    SELECT
      to_regclass('public.idx_ksdh_pin_id') AS retired_ksdh_pin_id,
      to_regclass('public.idx_ump_search_trgm') AS idx_ump_search_trgm,
      to_regclass('public.idx_cbp_hashtext_mod20') AS idx_cbp_hashtext_mod20,
      to_regclass('public.idx_ksp_ws_kw_displaced_cov') AS idx_ksp_ws_kw_displaced_cov,
      to_regclass('public.idx_ksdh_pin_null_sig') AS idx_ksdh_pin_null_sig,
      to_regclass('public.idx_ksdh_ws_pin_date') AS idx_ksdh_ws_pin_date,
      to_regclass('public.idx_ksdh_ws_sig_date') AS idx_ksdh_ws_sig_date,
      to_regclass('public.idx_ksdh_sig_entity_key') AS idx_ksdh_sig_entity_key,
      to_regclass('public.idx_ksdh_ws_recorded_date') AS idx_ksdh_ws_recorded_date,
      to_regclass('public.idx_ksdh_keyword_id') AS idx_ksdh_keyword_id;
  `;
  assert.equal(idxState.retired_ksdh_pin_id, null, 'idx_ksdh_pin_id must be dropped by Migration 016');
  for (const col of [
    'idx_ump_search_trgm', 'idx_cbp_hashtext_mod20', 'idx_ksp_ws_kw_displaced_cov',
    'idx_ksdh_pin_null_sig', 'idx_ksdh_ws_pin_date', 'idx_ksdh_ws_sig_date',
    'idx_ksdh_sig_entity_key', 'idx_ksdh_ws_recorded_date', 'idx_ksdh_keyword_id'
  ]) assert.ok(idxState[col], `Expected preserved index ${col} to exist`);

  const defCons = await sql`
    SELECT conname, contype::text AS contype, condeferrable FROM pg_constraint
    WHERE conrelid = 'public.keyword_serp_positions'::regclass AND conname IN ('uq_ksp_auth_rank', 'uq_ksp_guest_rank')
    ORDER BY conname ASC;
  `;
  assert.deepEqual(defCons.map((r) => [r.conname, r.contype, r.condeferrable]), [['uq_ksp_auth_rank', 'u', true], ['uq_ksp_guest_rank', 'u', true]]);

  await withRolledBackTx(sql, async (tx) => {
    const sfx = Date.now().toString(36);
    const ws1 = await createIsoWs(tx, `exp-a-${sfx}`);
    const ws2 = await createIsoWs(tx, `exp-b-${sfx}`);
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES (${`mig016 explain kw ${sfx}`}, ${`mig016-explain-kw-${sfx}`}) RETURNING id;`;
    const swapPin1 = '991602000000000001';
    const swapPin2 = '991602000000000002';
    const targetSig = '16161616161616161616161616161616';
    await tx`INSERT INTO public.universal_master_pins (pin_id, title, image_signature, pin_status) VALUES (${swapPin1}, 'Swap Target Pin 1', ${targetSig}, 'live'), (${swapPin2}, 'Swap Target Pin 2', NULL, 'live');`;
    await tx`INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, is_displaced) VALUES (${ws1}, ${kw.id}, ${swapPin1}, 1, 1, FALSE), (${ws1}, ${kw.id}, ${swapPin2}, 2, 2, FALSE);`;

    // Prove DEFERRABLE rank swap executes cleanly
    await tx.unsafe('SET CONSTRAINTS uq_ksp_auth_rank, uq_ksp_guest_rank, uq_ksgu_guest_rank DEFERRED;');
    await tx`UPDATE public.keyword_serp_positions SET rank_position = 2, guest_rank_position = 2 WHERE workspace_id = ${ws1} AND keyword_id = ${kw.id} AND pin_id = ${swapPin1};`;
    await tx`UPDATE public.keyword_serp_positions SET rank_position = 1, guest_rank_position = 1 WHERE workspace_id = ${ws1} AND keyword_id = ${kw.id} AND pin_id = ${swapPin2};`;
    await tx.unsafe('SET CONSTRAINTS uq_ksp_auth_rank, uq_ksp_guest_rank, uq_ksgu_guest_rank IMMEDIATE;');

    // Seed >= 3,000 multi-workspace KSDH rows (1,600 WS1 + 1,600 WS2 + targetPin rows)
    await tx`
      INSERT INTO public.keyword_serp_daily_history (workspace_id, keyword_id, recorded_date, entity_key, pin_id, auth_rank)
      SELECT ${ws1}::int, ${kw.id}::int, (CURRENT_DATE - (g % 90))::date, '9916091111000' || lpad(g::text, 5, '0'), '9916091111000' || lpad(g::text, 5, '0'), ((g % 25) + 1)::smallint FROM generate_series(1, 1600) AS g
      UNION ALL
      SELECT ${ws2}::int, ${kw.id}::int, (CURRENT_DATE - (g % 90))::date, '9916092222000' || lpad(g::text, 5, '0'), '9916092222000' || lpad(g::text, 5, '0'), ((g % 25) + 1)::smallint FROM generate_series(1, 1600) AS g;
    `;
    await tx`
      INSERT INTO public.keyword_serp_daily_history (workspace_id, keyword_id, recorded_date, entity_key, pin_id, auth_rank)
      VALUES (${ws1}, ${kw.id}, CURRENT_DATE, ${swapPin1}, ${swapPin1}, 1), (${ws1}, ${kw.id}, CURRENT_DATE - 1, ${swapPin1}, ${swapPin1}, 2), (${ws1}, ${kw.id}, CURRENT_DATE - 2, ${swapPin1}, ${swapPin1}, 3), (${ws2}, ${kw.id}, CURRENT_DATE, ${swapPin1}, ${swapPin1}, 4), (${ws2}, ${kw.id}, CURRENT_DATE - 1, ${swapPin1}, ${swapPin1}, 5);
    `;
    await tx`ANALYZE public.workspaces, public.keyword_serp_daily_history;`;

    const { cpuScale } = await measurePg16CpuScale(tx);

    // 1. Sole-owner workspace-expanded KSDH DELETE (savepoint-rolled back each sample so matching rows exist on every run)
    const delExplain = await runWarmedExplain(async (opts) => {
      let planRows = null;
      try {
        await runInSavepoint(tx, 'sp_ksdh_del_exp', async (sp) => {
          planRows = await sp.unsafe(`EXPLAIN (${opts}) DELETE FROM public.keyword_serp_daily_history WHERE workspace_id = ANY(ARRAY(SELECT id FROM public.workspaces)) AND pin_id = $1;`, [swapPin1]);
          throw ROLLBACK_SENTINEL;
        });
      } catch (err) { if (err !== ROLLBACK_SENTINEL) throw err; }
      return planRows;
    }, { warmup: 1, samples: 5 });
    assertExplainPerfLock(delExplain, { label: 'Mig016 sole-owner KSDH DELETE', cpuScale, maxBaseMs: 25, maxTempWrittenBlocks: 0, requiredIndex: ['idx_ksdh_ws_pin_date'], requiredNodeTypes: ['Index Scan'], forbidSeqScanTables: ['keyword_serp_daily_history'] });

    // 2. buildPinSerpCampaignsAndNewbornSql (cleanWid = ws1)
    const capWs1 = [];
    await buildPinSerpCampaignsAndNewbornSql(createExplainRecorder(tx, capWs1), swapPin1, ws1);
    const ws1Explain = await runWarmedCapturedExplain(tx, capWs1[0], { warmup: 1, samples: 5 });
    assertExplainPerfLock(ws1Explain, { label: 'Mig016 dossier KSDH (cleanWid=ws1)', cpuScale, maxBaseMs: 25, maxTempWrittenBlocks: 0, requiredIndex: ['idx_ksdh_ws_pin_date'], requiredNodeTypes: ['Index Scan'], forbidSeqScanTables: ['keyword_serp_daily_history'] });

    // 3. buildPinSerpCampaignsAndNewbornSql (cleanWid = null)
    const capNull = [];
    await buildPinSerpCampaignsAndNewbornSql(createExplainRecorder(tx, capNull), swapPin1, null);
    const nullExplain = await runWarmedCapturedExplain(tx, capNull[0], { warmup: 1, samples: 5 });
    assertExplainPerfLock(nullExplain, { label: 'Mig016 dossier KSDH (cleanWid=null)', cpuScale, maxBaseMs: 25, maxTempWrittenBlocks: 0, requiredIndex: ['idx_ksdh_ws_pin_date'], requiredNodeTypes: ['Index Scan'], forbidSeqScanTables: ['keyword_serp_daily_history'] });
  });
}

export async function runMig016Pr10JsonbCompactionPg16Tests(sql) {
  await proveMig016ReplayAndCatalogInvariants(sql);
  await provePre016BackfillAndIdempotency(sql);
  await provePreservedIndexesDeferrableAndKsdhExplain(sql);
}

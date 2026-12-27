/**
 * tests/pg16/helpers/phase2-features-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration Suite for PAE V6 Phase 2 (Pillars 2A-2D) (< 485 LOC, 0 node:fs):
 *  1. Default PG16 JIT off (`SHOW jit === 'off'`) & sacred schema lock (38 tables, 4 functions, CANONICAL_V6_MIGRATIONS.length)
 *  2. Pillar 2A: 404/410 tombstone law + Displaced Vault routing, 5-surface unified taxonomy,
 *     9-tag Apriori Pairs & Triplets, 1:1 Pin Inspector all-slugs intersection, 0 Watchlist/Creator/Ad bleed,
 *     and 3-tier Include-Related persistence
 *  3. Pillar 2B: 3-tab 24h/3d Breakout Radar single-pass SQL (< 15ms cold, 0 JIT), 30d Fresh Rockets,
 *     uncapped 3d Vault Surges with flat 24h velocity, save-only gains, and deterministic HTTP 304 Weak ETag
 *  4. Pillar 2C: Server-paginated Campaign Overview v10 (< 65 KiB), authentic 3d Competitor Audience Gains,
 *     active-search-guarded single & atomic bulk dismissal, and unified hydrated Pin Graph Seeds 1:1 parity
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import { CANONICAL_V6_MIGRATIONS } from '../../../scripts/lib/migrate-cleanup.mjs';
import { invalidateWorkspaceCaches } from '../../../src/lib/cache-registry.mjs';
import { recheckPinAnnotationsZeroCookie } from '../../../src/modules/pins/annotations-recheck.mjs';
import { getScopedTaxonomyIntelligence, getScopedTaxonomyPins } from '../../../src/modules/keywords/scoped-taxonomy-engine.mjs';
import { updateFolder, getFolder } from '../../../src/modules/keywords/folders-crud.mjs';
import { listFolderSelectors } from '../../../src/modules/keywords/folders-read.mjs';
import { refreshFolderSummaryStats } from '../../../src/modules/keywords/folder-summary-stats.mjs';
import { calculateFolderCrossover } from '../../../src/modules/keywords/folders-crossover.mjs';
import { removeCampaignTrackedPin, bulkDismissCampaignTrackedPins } from '../../../src/modules/keywords/campaign-tracking-service.mjs';
import { listNewbornCandidates, getNewbornOverview } from '../../../src/modules/newborn/queries.mjs';
import { listCampaignPinGraphSeeds } from '../../../src/modules/workspaces/pin-graph-seeds-service.mjs';
import { querySinglePassBreakoutRadar } from '../../../src/modules/pulse/pulse-single-pass-sql.mjs';
import { getGlobal24hPulseService } from '../../../src/modules/pulse/service.mjs';
import { TEST_API_KEY, makeTestApp } from '../../helpers/mock-harness.mjs';
import {
  EXPECTED_V6_BASE_TABLE_COUNT,
  measurePg16CpuScale,
  createExplainRecorder,
  runWarmedCapturedExplain,
  assertExplainPerfLock
} from './pg16-bench-utils.mjs';

const ROLLBACK_SENTINEL = new Error('__pg16_phase2_rollback__');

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

async function createIsolatedWs(tx, slug, taxOpts = {}) {
  const [ws] = await tx`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES (${`PG16 P2 ${slug}`}, ${slug}, 'zap', FALSE)
    RETURNING id;
  `;
  const refreshDays = Number.isInteger(taxOpts?.taxonomy_refresh_days) ? taxOpts.taxonomy_refresh_days : 7;
  const includeRel = typeof taxOpts?.taxonomy_scope_include_related === 'boolean' ? taxOpts.taxonomy_scope_include_related : true;
  await tx`
    INSERT INTO public.workspace_settings (workspace_id, taxonomy_refresh_days, taxonomy_scope_include_related)
    VALUES (${ws.id}, ${refreshDays}, ${includeRel});
  `;
  return ws;
}

export async function runPhase2FeaturesPg16Tests(sql) {
  // 1. Default PG16 JIT off & Sacred Schema Lock (38 tables, 4 functions, canonical migrations)
  const [jitRow] = await sql`SHOW jit;`;
  assert.equal(String(jitRow?.jit || '').toLowerCase(), 'off', 'createSqlClient must default PostgreSQL session jit=off');

  const [tblCnt] = await sql`
    SELECT COUNT(*)::int AS cnt
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE';
  `;
  const [fnCnt] = await sql`
    SELECT COUNT(*)::int AS cnt
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN (
        'pae_sync_clean_domain',
        'pae_sync_canonical_keyword',
        'trg_normalize_pinned_domain',
        'pae_extract_annotation_tags'
      );
  `;
  const [migCnt] = await sql`SELECT COUNT(*)::int AS cnt FROM public.schema_migrations;`;
  assert.deepEqual([tblCnt.cnt, fnCnt.cnt, migCnt.cnt], [EXPECTED_V6_BASE_TABLE_COUNT, 4, CANONICAL_V6_MIGRATIONS.length], `Sacred Phase 2 lock: ${EXPECTED_V6_BASE_TABLE_COUNT} tables / 4 functions / ${CANONICAL_V6_MIGRATIONS.length} migrations`);

  // 2. Pillar 2A: Tombstones, 5-Surface Unified Taxonomy, 9-Tag Pairs & Triplets, 1:1 Inspector & Include-Related
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createIsolatedWs(tx, 'p2a-taxonomy', { taxonomy_refresh_days: 7, taxonomy_scope_include_related: true });
    invalidateWorkspaceCaches(ws.id);
    const [folder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('P2A Ceramics', ${ws.id}, 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('p2a tactile ceramics', 'p2a-tactile-ceramics') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${ws.id}, ${kw.id}, TRUE);`;

    const nineTags = Array.from({ length: 9 }, (_, i) => {
      if (i === 6) return 'Handcrafted Stoneware';
      if (i === 7) return 'Wabi Sabi Mug';
      if (i === 8) return 'Minimalist Ceramic';
      return `Ceramic Craft Tag ${String(i + 1).padStart(3, '0')}`;
    });
    const [pLive1, pLive2, pDead404, pRelated, pWlNoise, pCrNoise, pAdNoise] = [
      '997100000000000001', '997100000000000002', '997100000000000003',
      '997100000000000004', '997100000000000005', '997100000000000006', '997100000000000007'
    ];
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, clean_domain, is_repin, save_count, repin_count, is_hydrated,
        daily_save_velocity, daily_repin_velocity, delta_saves_24h, delta_repins_24h,
        gains_7d, first_discovered_at, last_scraped_at, visual_annotations
      ) VALUES
        (${pLive1}, 'Live Stoneware 1', 'pottery.example', FALSE, 1200, 90, TRUE, 30, 5, 30, 5, 120, NOW() - INTERVAL '10 days', NOW(), ${jsonbParam(tx, nineTags)}),
        (${pLive2}, 'Live Stoneware 2', 'clay.example', FALSE, 900, 60, TRUE, 20, 4, 20, 4, 90, NOW() - INTERVAL '10 days', NOW(), ${jsonbParam(tx, nineTags)}),
        (${pDead404}, 'Annotated 404 Mug', 'archive.example', FALSE, 1850, 110, TRUE, 45, 9, 45, 9, 160, NOW() - INTERVAL '10 days', NOW() - INTERVAL '2 days', ${jsonbParam(tx, ['Handcrafted Stoneware', 'Wabi Sabi Mug', 'Minimalist Ceramic'])}),
        (${pRelated}, 'Related Kiln Bowl', 'kiln.example', FALSE, 640, 40, TRUE, 14, 2, 14, 2, 55, NOW() - INTERVAL '10 days', NOW(), ${jsonbParam(tx, ['Related Kiln Glaze'])}),
        (${pWlNoise}, 'Watchlist Noise', 'wl.example', FALSE, 5000, 200, TRUE, 99, 10, 99, 10, 400, NOW() - INTERVAL '10 days', NOW(), ${jsonbParam(tx, ['Watchlist Bleed Tag'])}),
        (${pCrNoise}, 'Creator Board Noise', 'cr.example', FALSE, 4000, 150, TRUE, 88, 10, 88, 10, 300, NOW() - INTERVAL '10 days', NOW(), ${jsonbParam(tx, ['Creator Bleed Tag'])}),
        (${pAdNoise}, 'Promoted Ad Noise', 'ad.example', FALSE, 3000, 100, TRUE, 77, 10, 77, 10, 250, NOW() - INTERVAL '10 days', NOW(), ${jsonbParam(tx, ['Promoted Ad Bleed Tag'])});
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced, first_seen_at)
      VALUES
        (${ws.id}, ${kw.id}, ${pLive1}, 1, 1, FALSE, NOW() - INTERVAL '8 days'),
        (${ws.id}, ${kw.id}, ${pLive2}, 2, 2, FALSE, NOW() - INTERVAL '8 days'),
        (${ws.id}, ${kw.id}, ${pDead404}, 3, 3, FALSE, NOW() - INTERVAL '8 days');
    `;
    for (const [pid, s0, s1] of [[pLive1, 1170, 1200], [pLive2, 880, 900], [pRelated, 626, 640]]) {
      await tx`
        INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count)
        VALUES
          (${pid}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, ${s0}, 40),
          (${pid}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, ${s1}, 45);
      `;
    }
    await tx`INSERT INTO public.cluster_seeds (pin_id, label, last_crawled_at) VALUES (${pLive1}, 'P2A Seed', NOW() - INTERVAL '3 days');`;
    await tx`INSERT INTO public.campaign_pin_graph_seeds (folder_id, workspace_id, seed_pin_id, status, last_crawled_at) VALUES (${folder.id}, ${ws.id}, ${pLive1}, 'crawled', NOW() - INTERVAL '3 days');`;
    await tx`INSERT INTO public.candidate_graph_nodes (seed_pin_id, candidate_pin_id, title, saves, extracted_at) VALUES (${pLive1}, ${pRelated}, 'Related Kiln Bowl', 640, NOW() - INTERVAL '2 days');`;

    // Noise across retired surfaces (Watchlist, Competitor Boards, Promoted Ads) -> 0 bleed allowed
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${ws.id}, 'pin', ${pWlNoise});`;
    const [cpNoise] = await tx`INSERT INTO public.competitor_profiles (username) VALUES ('p2a_noise_creator') RETURNING id;`;
    await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active, tracking_mode) VALUES (${folder.id}, ${ws.id}, ${cpNoise.id}, TRUE, 'full_sweep');`;
    await tx`INSERT INTO public.competitor_board_pins (competitor_id, board_id, pin_id, discovered_at) VALUES (${cpNoise.id}, 'b_noise', ${pCrNoise}, NOW());`;
    await tx`INSERT INTO public.keyword_serp_promoted_pins (workspace_id, keyword_id, ad_identity_key, pin_id, last_auth_slot, is_active_latest) VALUES (${ws.id}, ${kw.id}, 'ad_p2a_noise', ${pAdNoise}, 1, TRUE);`;

    // Tombstone pDead404 via real Zero-Cookie recheck handler (404 law + atomic Displaced Vault routing + 0 pdm writes)
    const tombRes = await recheckPinAnnotationsZeroCookie({
      sql: tx, pinId: pDead404, workspaceId: ws.id,
      fetchPinResourceFn: async () => ({ ok: false, status: 404, confirmed_deleted: true })
    });
    assert.deepEqual(
      [tombRes.ok, tombRes.status, tombRes.confirmed_deleted, tombRes.is_deleted, tombRes.deleted_status],
      [false, 404, true, true, 'archived_404'],
      '404 recheck must report confirmed_deleted 404 envelope while atomically tombstoning UMP & displacing SERP'
    );
    const [tombUmp] = await tx`
      SELECT save_count, title, clean_domain, visual_annotations, daily_save_velocity, daily_repin_velocity,
             delta_saves_24h, delta_repins_24h, gains_7d, metadata
      FROM public.universal_master_pins WHERE pin_id = ${pDead404};
    `;
    assert.equal(Number(tombUmp.save_count), 1850, '404 tombstone must preserve historical saves');
    assert.equal(tombUmp.visual_annotations.length, 3, '404 tombstone must preserve visual_annotations');
    assert.deepEqual(
      [tombUmp.daily_save_velocity, tombUmp.daily_repin_velocity, tombUmp.delta_saves_24h, tombUmp.delta_repins_24h, tombUmp.gains_7d],
      [null, null, null, null, null],
      '404 tombstone must null all 5 active velocity & 7d gain columns'
    );
    assert.equal(tombUmp.metadata?.is_deleted, true);
    assert.ok(tombUmp.metadata?.deleted_at, '404 tombstone must stamp deleted_at');
    const [tombPdm] = await tx`SELECT COUNT(*)::int AS cnt FROM public.pins_daily_metrics WHERE pin_id = ${pDead404};`;
    assert.equal(tombPdm.cnt, 0, '404 tombstone must write 0 rows to pins_daily_metrics');
    const [tombSerp] = await tx`SELECT is_displaced, rank_position, last_known_rank FROM public.keyword_serp_positions WHERE workspace_id = ${ws.id} AND keyword_id = ${kw.id} AND pin_id = ${pDead404};`;
    assert.deepEqual([tombSerp.is_displaced, tombSerp.rank_position, tombSerp.last_known_rank], [true, null, 3], '404 must displace active SERP pin to Displaced Vault');

    const campTax = await getScopedTaxonomyIntelligence(tx, { scope: 'campaign', folderId: folder.id, workspaceId: ws.id, surface: 'all', tab: 'pairs', pairsMode: 'triplets', refresh: true });
    assert.deepEqual(
      Object.keys(campTax.surface_counts).filter((k) => !k.endsWith('_count') && k !== 'total_unique_slugs').sort(),
      ['active_serp', 'all', 'displaced_vault', 'newborn', 'related']
    );
    assert.equal('creators' in campTax.surface_counts || 'promoted_ads' in campTax.surface_counts || 'organic_serp' in campTax.surface_counts, false);
    assert.equal('explorer' in campTax || 'category_trees' in campTax || campTax.tabs.arbitrage_gaps !== undefined || campTax.tabs.unmapped_emerging !== undefined, false);
    assert.ok(Buffer.byteLength(JSON.stringify(campTax), 'utf8') < 65 * 1024, 'Scoped taxonomy payload must stay strictly < 65 KiB');
    assert.deepEqual([campTax.surface_counts.all, campTax.surface_counts.active_serp, campTax.surface_counts.displaced_vault, campTax.surface_counts.related, campTax.surface_counts.tombstoned_annotated_pins_count, campTax.surface_counts.zero_annotation_pins_count], [4, 2, 1, 1, 1, 0]);
    for (const bleed of ['watchlist-bleed-tag', 'creator-bleed-tag', 'promoted-ad-bleed-tag']) {
      assert.equal(campTax.tabs.top_interests.some((r) => r.slug === bleed), false, `Retired surface bleed detected: ${bleed}`);
    }
    const pair95_100 = campTax.tabs.pairs_triplets.pairs.find((p) => p.slugs.includes('handcrafted-stoneware') && p.slugs.includes('minimalist-ceramic'));
    const trip95_98_100 = campTax.tabs.pairs_triplets.triplets.find((t) =>
      t.slugs.includes('handcrafted-stoneware') && t.slugs.includes('wabi-sabi-mug') && t.slugs.includes('minimalist-ceramic')
    );
    assert.ok(pair95_100 && pair95_100.pin_count === 3 && pair95_100.tombstoned_count === 1, '9-tag Apriori must mine tag #7 + #9 including annotated 404 pin');
    assert.ok(trip95_98_100 && trip95_98_100.pin_count === 3 && trip95_98_100.tombstoned_count === 1, '9-tag Apriori must mine 3-tag triplet #7+#8+#9');
    assert.equal(Number(trip95_98_100.velocity_avg), 25, 'Live-only velocity_avg must average 30 & 20 (=25), excluding tombstoned null');

    const insp = await getScopedTaxonomyPins(tx, {
      scope: 'campaign', folderId: folder.id, workspaceId: ws.id, surface: 'all',
      tags: ['Handcrafted Stoneware', 'Wabi Sabi Mug', 'Minimalist Ceramic'], mode: 'all'
    });
    assert.equal(insp.total, trip95_98_100.pin_count, '1:1 Pin Inspector count must match mined triplet pin_count');
    assert.equal(insp.pins.find((p) => p.pin_id === pLive1)?.visual_annotations?.length, 9, 'Pin Inspector must return all 9 canonical tags');
    assert.equal(insp.pins.find((p) => p.pin_id === pDead404)?.is_tombstoned, true);

    // Keyword scope + Include-Related persistence via folder.metadata
    await updateFolder(tx, folder.id, { workspaceId: ws.id, taxonomy_scope_include_related: false });
    const campNoRel = await getScopedTaxonomyIntelligence(tx, { scope: 'campaign', folderId: folder.id, workspaceId: ws.id, surface: 'all', refresh: true });
    assert.deepEqual([campNoRel.include_related, campNoRel.include_related_source, campNoRel.surface_counts.related], [false, 'campaign_folder', 0]);
    const kwTax = await getScopedTaxonomyIntelligence(tx, { scope: 'keyword', keywordId: kw.id, workspaceId: ws.id, folderId: folder.id, surface: 'all', refresh: true });
    assert.equal(kwTax.include_related, false, 'Keyword taxonomy scoped to folder must inherit folder include_related=false');
    invalidateWorkspaceCaches(ws.id);
  });

  // 3. Pillar 2B: 3-Tab 24h/3d Breakout Radar Single-Pass SQL (< 15ms), 30d Rockets, Flat-24h 3d Vault Surges & 304 ETag
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createIsolatedWs(tx, 'p2b-radar');
    invalidateWorkspaceCaches(ws.id);
    const [folder] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('P2B Radar Camp', ${ws.id}, 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('p2b linen drapery', 'p2b-linen-drapery') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${folder.id}, ${ws.id}, ${kw.id}, TRUE);`;

    const [pBrk, pFresh20, pOld35, pVault3d, pRepinOnly, pWlOnly, pAdOnly] = [
      '997200000000000001', '997200000000000002', '997200000000000003',
      '997200000000000004', '997200000000000005', '997200000000000006', '997200000000000007'
    ];
    await tx`
      INSERT INTO public.universal_master_pins (
        pin_id, title, clean_domain, creator_username, is_repin, save_count, repin_count, is_hydrated,
        daily_save_velocity, delta_saves_24h, delta_repins_24h, created_at_pinterest, first_discovered_at, last_scraped_at
      ) VALUES
        (${pBrk}, 'Breakout Linen', 'drape.example', 'linen_guru', FALSE, 1240, 80, TRUE, 40, 40, 5, NOW() - INTERVAL '60 days', NOW() - INTERVAL '10 days', NOW()),
        (${pFresh20}, 'Fresh 20d Rocket', 'fresh.example', 'fresh_studio', FALSE, 535, 30, TRUE, 35, 35, 3, NOW() - INTERVAL '20 days', NOW() - INTERVAL '10 days', NOW()),
        (${pOld35}, 'Aged 35d Non-Rocket', 'aged.example', 'aged_studio', FALSE, 830, 40, TRUE, 30, 30, 2, NOW() - INTERVAL '35 days', NOW() - INTERVAL '10 days', NOW()),
        (${pVault3d}, 'Flat 24h 3d Vault Surge', 'vault.example', 'vault_creator', FALSE, 485, 25, TRUE, 0, 0, 0, NOW() - INTERVAL '50 days', NOW() - INTERVAL '10 days', NOW()),
        (${pRepinOnly}, 'Repin Only Zero Saves', 'repin.example', 'repin_user', FALSE, 600, 900, TRUE, 0, 0, 500, NOW() - INTERVAL '12 days', NOW() - INTERVAL '10 days', NOW()),
        (${pWlOnly}, 'Watchlist Only Bleed', 'wlrad.example', 'wl_user', FALSE, 9000, 300, TRUE, 250, 250, 20, NOW() - INTERVAL '10 days', NOW() - INTERVAL '10 days', NOW()),
        (${pAdOnly}, 'Ad Only Bleed', 'adrad.example', 'ad_user', FALSE, 8000, 200, TRUE, 220, 220, 15, NOW() - INTERVAL '10 days', NOW() - INTERVAL '10 days', NOW());
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, guest_rank_position, last_known_rank, is_displaced, first_seen_at)
      VALUES
        (${ws.id}, ${kw.id}, ${pBrk}, 2, 5, 2, FALSE, NOW() - INTERVAL '8 days'),
        (${ws.id}, ${kw.id}, ${pFresh20}, 4, NULL, 4, FALSE, NOW() - INTERVAL '8 days'),
        (${ws.id}, ${kw.id}, ${pOld35}, 6, NULL, 6, FALSE, NOW() - INTERVAL '8 days'),
        (${ws.id}, ${kw.id}, ${pVault3d}, NULL, NULL, 7, TRUE, NOW() - INTERVAL '8 days'),
        (${ws.id}, ${kw.id}, ${pRepinOnly}, 9, NULL, 9, FALSE, NOW() - INTERVAL '8 days');
    `;
    await tx`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, repin_count)
      VALUES
        (${pBrk}, (NOW() AT TIME ZONE 'UTC')::date - 3, TRUE, 1120, 60),
        (${pBrk}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 1200, 75),
        (${pBrk}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 1240, 80),
        (${pFresh20}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 500, 25),
        (${pFresh20}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 535, 30),
        (${pOld35}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 800, 38),
        (${pOld35}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 830, 40),
        (${pVault3d}, (NOW() AT TIME ZONE 'UTC')::date - 3, TRUE, 400, 20),
        (${pVault3d}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 485, 25),
        (${pVault3d}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 485, 25),
        (${pRepinOnly}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 600, 400),
        (${pRepinOnly}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 600, 900);
    `;
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${ws.id}, 'pin', ${pWlOnly});`;
    await tx`INSERT INTO public.keyword_serp_promoted_pins (workspace_id, keyword_id, ad_identity_key, pin_id, last_auth_slot, is_active_latest) VALUES (${ws.id}, ${kw.id}, 'ad_p2b_noise', ${pAdOnly}, 1, TRUE);`;

    // EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) single-pass 3d Radar SQL (< 15ms * cpuScale, 0 JIT)
    await tx`SET LOCAL jit = off;`;
    const { cpuScale } = await measurePg16CpuScale(tx);
    const radarCap = [];
    await querySinglePassBreakoutRadar(createExplainRecorder(tx, radarCap), { wid: ws.id, folderIdNum: null, windowParam: '3d' });
    const radarQ = radarCap.find((c) => /WITH active_campaigns/i.test(c.strings.join(' ')));
    assert.ok(radarQ, 'querySinglePassBreakoutRadar must emit single-pass Breakout Radar SQL');
    const radarRes = await runWarmedCapturedExplain(tx, radarQ, { warmup: 1, samples: 5 });
    assertExplainPerfLock(radarRes, {
      label: 'phase2.breakoutRadar3d',
      cpuScale,
      maxBaseMs: 15.0,
      maxSharedBlocks: 300,
      maxTempWrittenBlocks: 0,
      requireOneTimeFilter: true
    });

    const p24 = await getGlobal24hPulseService(tx, {}, { workspaceId: ws.id, window: '24h', forceRefresh: true });
    const p3d = await getGlobal24hPulseService(tx, {}, { workspaceId: ws.id, window: '3d', forceRefresh: true });
    assert.equal(p24.creator_breakouts, undefined, 'Creator Breakouts must remain retired');
    assert.equal(p24.fresh_rocket_pins.some((p) => p.pin_id === pFresh20), true, '20d Fresh Rocket must appear in <=30d lens');
    assert.equal(p24.fresh_rocket_pins.some((p) => p.pin_id === pOld35), false, '35d pin must stay outside <=30d Fresh Rockets');
    for (const bad of [pRepinOnly, pWlOnly, pAdOnly]) {
      assert.equal(p24.breakout_pins.some((p) => p.pin_id === bad), false, `Save-only / pure-scope guard must exclude ${bad}`);
      assert.equal(p3d.breakout_pins.some((p) => p.pin_id === bad), false, `3d pure-scope guard must exclude ${bad}`);
    }
    const v3d = p3d.vault_surge_pins.find((p) => p.pin_id === pVault3d);
    assert.ok(v3d && Number(v3d.window_saves_gain) === 85, 'Uncapped 3d Vault Surge with flat 24h velocity must surface with +85 3d gain');

    // Deterministic Weak ETag 304 + retired 7d HTTP 400 over live Fastify inject
    const app = makeTestApp({ sql: tx });
    try {
      const hdrs = { 'x-api-key': TEST_API_KEY, 'x-workspace-id': String(ws.id) };
      const r400 = await app.inject({ method: 'GET', url: '/api/pulse/7d', headers: hdrs });
      assert.equal(r400.statusCode, 400);
      const r1 = await app.inject({ method: 'GET', url: '/api/pulse/24h', headers: hdrs });
      const r2 = await app.inject({ method: 'GET', url: '/api/pulse/24h', headers: hdrs });
      assert.equal(r1.statusCode, 200);
      assert.equal(r1.headers.etag, r2.headers.etag, 'Cached Radar snapshot must yield deterministic Weak ETag');
      assert.equal(r1.json().generated_at, r2.json().generated_at);
      const r304 = await app.inject({ method: 'GET', url: '/api/pulse/24h', headers: { ...hdrs, 'if-none-match': r1.headers.etag } });
      assert.deepEqual([r304.statusCode, r304.body], [304, '']);
    } finally {
      invalidateWorkspaceCaches(ws.id);
      await app.close();
    }
  });

  // 4. Pillar 2C: Server-Paginated Overview v10 (< 65 KiB), Authentic 3d Competitor Reach, Active-Search Dismiss & Unified Pin Graph Seeds
  await withRolledBackTx(sql, async (tx) => {
    const ws = await createIsolatedWs(tx, 'p2c-campaigns');
    invalidateWorkspaceCaches(ws.id);
    const [fMain] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('P2C Main Camp', ${ws.id}, 'default') RETURNING id;`;
    const [fSib] = await tx`INSERT INTO public.keyword_folders (name, workspace_id, project_id) VALUES ('P2C Sibling Camp', ${ws.id}, 'default') RETURNING id;`;
    const [kw] = await tx`INSERT INTO public.tracked_keywords (keyword, canonical_keyword) VALUES ('p2c oak dining table', 'p2c-oak-dining-table') RETURNING id;`;
    await tx`INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active) VALUES (${ws.id}, ${kw.id}, TRUE);`;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${fMain.id}, ${ws.id}, ${kw.id}, TRUE);`;

    // Seed 31 campaign pins so Overview v10 exercises server-side 25-pin default pagination (< 65 KiB)
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, is_repin, save_count, repin_count, is_hydrated, daily_save_velocity, first_discovered_at, last_scraped_at)
      SELECT ('99730000000000' || LPAD(g::text, 4, '0')), 'Oak Dining Pin #' || g, 'oak' || (g % 5) || '.example', FALSE, 500 + (g * 20), 40, TRUE, 10 + (g % 15), NOW() - INTERVAL '10 days', NOW()
      FROM generate_series(1, 31) AS g;
    `;
    await tx`
      INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced, first_seen_at)
      SELECT ${ws.id}, ${kw.id}, ('99730000000000' || LPAD(g::text, 4, '0')), g, g, FALSE, NOW() - INTERVAL '8 days'
      FROM generate_series(1, 26) AS g;
    `;
    const [pActive1, pNbDismiss, pRelDismiss, pSeedQueued, pSeedAuto, pNbOnlySeed] = [
      '997300000000000001', '997300000000000027', '997300000000000028', '997300000000000029', '997300000000000030', '997300000000000031'
    ];
    await tx`
      INSERT INTO public.workspace_newborn_pins (workspace_id, pin_id, folder_id, stage, metadata, first_seen_at)
      VALUES
        (${ws.id}, ${pNbDismiss}, ${fMain.id}, 'discovered', '{}'::jsonb, NOW() - INTERVAL '5 days'),
        (${ws.id}, ${pNbOnlySeed}, ${fMain.id}, 'discovered', '{}'::jsonb, NOW() - INTERVAL '5 days');
    `;
    await tx`
      INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active, added_at)
      VALUES
        (${fMain.id}, ${ws.id}, ${pActive1}, 'newborn', TRUE, NOW() - INTERVAL '4 days'),
        (${fMain.id}, ${ws.id}, ${pNbDismiss}, 'newborn', TRUE, NOW() - INTERVAL '4 days'),
        (${fMain.id}, ${ws.id}, ${pRelDismiss}, 'related', TRUE, NOW() - INTERVAL '4 days'),
        (${fSib.id}, ${ws.id}, ${pRelDismiss}, 'related', TRUE, NOW() - INTERVAL '4 days');
    `;
    await tx`INSERT INTO public.workspace_watchlist (workspace_id, entity_type, entity_key) VALUES (${ws.id}, 'pin', ${pNbDismiss});`;

    // Authentic O(1) 3d Competitor Audience Gains (creator A has delta_reach_3d = +24,000; creator B < 3d old with 0 -> excluded from 3d)
    const [compA] = await tx`INSERT INTO public.competitor_profiles (username, monthly_reach, delta_reach_24h, delta_reach_3d, reach_delta_7d) VALUES ('p2c_comp_3d', 124000, 8000, 24000, 50000) RETURNING id;`;
    const [compB] = await tx`INSERT INTO public.competitor_profiles (username, monthly_reach, delta_reach_24h, delta_reach_3d, reach_delta_7d) VALUES ('p2c_comp_7d_only', 500000, 1000, 0, 90000) RETURNING id;`;
    await tx`INSERT INTO public.folder_competitor_items (folder_id, workspace_id, competitor_id, is_active) VALUES (${fMain.id}, ${ws.id}, ${compA.id}, TRUE), (${fMain.id}, ${ws.id}, ${compB.id}, TRUE);`;
    await tx`
      INSERT INTO public.competitor_history_snapshots (competitor_id, monthly_reach, recorded_date)
      VALUES
        (${compA.id}, 100000, (NOW() AT TIME ZONE 'UTC')::date - 3),
        (${compA.id}, 124000, (NOW() AT TIME ZONE 'UTC')::date),
        (${compB.id}, 410000, (NOW() AT TIME ZONE 'UTC')::date - 7);
    `;

    // Unified Pin Graph Seeds: 1 manual queued + 1 manual upgraded to crawled + 1 automatic crawled (bare numeric ID)
    await tx`
      INSERT INTO public.campaign_pin_graph_seeds (folder_id, workspace_id, seed_pin_id, source_type, status)
      VALUES (${fMain.id}, ${ws.id}, ${pSeedQueued}, 'manual', 'queued'), (${fMain.id}, ${ws.id}, ${pActive1}, 'manual', 'queued');
    `;
    await tx`
      INSERT INTO public.cluster_seeds (pin_id, label, last_crawled_at)
      VALUES
        (${pActive1}, 'Manual Crawled Upgrade', NOW() - INTERVAL '1 day'),
        (${pSeedAuto}, 'Auto Seed Numeric', NOW() - INTERVAL '2 days'),
        (${pNbOnlySeed}, 'Auto Seed Newborn Only', NOW() - INTERVAL '2 days');
    `;
    await tx`INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active) VALUES (${fMain.id}, ${ws.id}, ${pSeedAuto}, 'related', TRUE);`;

    const overview = await calculateFolderCrossover(tx, fMain.id, { workspaceId: ws.id, refresh: true, window: '3d', page: 1, limit: 25 });
    const overviewBytes = Buffer.byteLength(JSON.stringify(overview), 'utf8');
    assert.equal(overview._crossover_schema_v, 10);
    assert.equal(overview.all_pins.length, 25);
    assert.equal(overview.tag_pairs, undefined);
    assert.ok(overviewBytes < 65 * 1024, `Overview v10 default 25-pin payload (${overviewBytes} B) must stay < 65 KiB`);
    assert.equal(overview.summary.competitor_audience_gains['3d'], 24000, 'Authentic 3d competitor audience gain must exclude 7d-only fallback');

    // Unified hydrated Pin Graph Seeds 1:1 parity across all 4 readers (including newborn-only metadata='{}' pin for 3VL NULL safety)
    const seeds = await listCampaignPinGraphSeeds(tx, { folderId: fMain.id, workspaceId: ws.id });
    assert.equal(seeds.length, 4);
    assert.ok(seeds.some((s) => s.seed_pin_id === pNbOnlySeed && s.is_manual === false), 'Non-dismissed newborn-only pin (metadata={}) must be included as auto seed');
    assert.deepEqual([seeds.find((s) => s.seed_pin_id === pSeedQueued)?.status, seeds.find((s) => s.seed_pin_id === pSeedQueued)?.title], ['queued', 'Oak Dining Pin #29']);
    assert.equal(seeds.find((s) => s.seed_pin_id === pActive1)?.status, 'crawled', 'Crawled manual seed must auto-upgrade status to crawled');
    const autoSeed = seeds.find((s) => s.seed_pin_id === pSeedAuto);
    assert.deepEqual([autoSeed?.is_manual, autoSeed?.can_remove, autoSeed?.status], [false, false, 'crawled']);
    await refreshFolderSummaryStats(tx, ws.id, [fMain.id]);
    const folderDet = await getFolder(tx, fMain.id, { workspaceId: ws.id, bypassCache: true });
    assert.equal('tracked_only_pins_count' in folderDet, false);
    assert.ok(folderDet.header_counts && typeof folderDet.header_counts.taxonomy_terms_count === 'number');
    assert.deepEqual([folderDet.newborn_inbox_count, folderDet.unique_pins_count], [2, overview.summary.total_unique_pins],
      'Non-dismissed newborn pins (metadata={}) must be counted in getFolder newborn_inbox_count & unique_pins_count');
    const selectors = await listFolderSelectors(tx, { workspaceId: ws.id });
    const selMain = selectors.find((f) => Number(f.id) === Number(fMain.id));
    assert.deepEqual(
      [folderDet.pin_graph_seeds_count, selMain?.pin_graph_seeds_count, overview.folder.pin_graph_seeds_count, seeds.length],
      [4, 4, 4, 4],
      'Unified pin_graph_seeds_count must match 1:1 across detail, selector, overview & drawer'
    );

    // Active-search-guarded single & atomic bulk dismissal
    const singleGuard = await removeCampaignTrackedPin(tx, { folderId: fMain.id, workspaceId: ws.id, pinId: pActive1 });
    assert.deepEqual([singleGuard.dismissed_count, singleGuard.active_search_skipped_count], [0, 1]);
    const bulkRes = await bulkDismissCampaignTrackedPins(tx, {
      folderId: fMain.id, workspaceId: ws.id, pinIds: [pActive1, pNbDismiss, pRelDismiss, pNbOnlySeed]
    });
    assert.deepEqual([bulkRes.dismissed_count, bulkRes.active_search_skipped_count], [3, 1]);
    const [nbAfter] = await tx`SELECT stage, metadata FROM public.workspace_newborn_pins WHERE workspace_id = ${ws.id} AND pin_id = ${pNbDismiss};`;
    const cdpRows = await tx`SELECT pin_id FROM public.campaign_dismissed_pins WHERE workspace_id = ${ws.id} AND folder_id = ${fMain.id} ORDER BY pin_id ASC;`;
    assert.equal(nbAfter.stage, 'discovered', 'Campaign dismiss must never globally set stage=discarded');
    assert.equal(nbAfter.metadata?.dismissed_folder_ids, undefined, 'Campaign dismiss must never write retired dismissed_folder_ids JSONB');
    assert.deepEqual(cdpRows.map((r) => r.pin_id), [pNbDismiss, pRelDismiss, pNbOnlySeed].sort(), 'campaign_dismissed_pins must persist dismissed campaign pins');
    const [wlStill] = await tx`SELECT COUNT(*)::int AS cnt FROM public.workspace_watchlist WHERE workspace_id = ${ws.id} AND entity_key = ${pNbDismiss};`;
    const [sibStill] = await tx`SELECT is_active FROM public.campaign_tracked_pins WHERE folder_id = ${fSib.id} AND workspace_id = ${ws.id} AND pin_id = ${pRelDismiss};`;
    assert.deepEqual([wlStill.cnt, sibStill.is_active], [1, true], 'Campaign dismiss must leave workspace_watchlist and sibling campaigns untouched');
    await refreshFolderSummaryStats(tx, ws.id, [fMain.id]);
    const folderAfter = await getFolder(tx, fMain.id, { workspaceId: ws.id, bypassCache: true });
    const overviewAfter = await calculateFolderCrossover(tx, fMain.id, { workspaceId: ws.id, refresh: true, window: '3d', page: 1, limit: 25 });
    const seedsAfter = await listCampaignPinGraphSeeds(tx, { folderId: fMain.id, workspaceId: ws.id });
    assert.deepEqual([folderAfter.newborn_inbox_count, folderAfter.unique_pins_count, folderAfter.pin_graph_seeds_count, seedsAfter.length],
      [0, overviewAfter.summary.total_unique_pins, 3, 3],
      'Folder summary & pin graph seeds must exclude folder-scoped campaign_dismissed_pins after dismiss and match /crossover 1:1');

    // PR-07b parity: shared-keyword cross-folder SERP pin owned by fSib + archived_404 tombstone in fMain must NOT inflate header/overview counts
    const pDeadNb = '997300000000000099';
    await tx`
      INSERT INTO public.universal_master_pins (pin_id, title, clean_domain, is_repin, save_count, repin_count, is_hydrated, pin_status, deleted_at, first_discovered_at, last_scraped_at)
      VALUES (${pDeadNb}, 'Dead Tombstone Newborn', 'dead.example', FALSE, 40, 5, TRUE, 'archived_404', NOW(), NOW() - INTERVAL '5 days', NOW());
    `;
    await tx`INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active) VALUES (${fSib.id}, ${ws.id}, ${kw.id}, TRUE);`;
    await tx`
      INSERT INTO public.workspace_newborn_pins (workspace_id, pin_id, folder_id, stage, metadata, first_seen_at)
      VALUES
        (${ws.id}, ${pActive1}, ${fSib.id}, 'discovered', '{}'::jsonb, NOW() - INTERVAL '2 days'),
        (${ws.id}, ${pDeadNb}, ${fMain.id}, 'discovered', '{}'::jsonb, NOW() - INTERVAL '2 days');
    `;
    await refreshFolderSummaryStats(tx, ws.id, [fMain.id, fSib.id]);
    const fMainP = await getFolder(tx, fMain.id, { workspaceId: ws.id, bypassCache: true });
    const fSibP = await getFolder(tx, fSib.id, { workspaceId: ws.id, bypassCache: true });
    const candMain = await listNewbornCandidates(tx, { workspace_id: ws.id, folder_id: fMain.id, stage: 'discovered' });
    const candSib = await listNewbornCandidates(tx, { workspace_id: ws.id, folder_id: fSib.id, stage: 'discovered' });
    const ovMain = await getNewbornOverview(tx, {}, { workspaceId: ws.id, folderId: fMain.id, includeHighlights: true, includeCookieEnc: false });
    const ovSib = await getNewbornOverview(tx, {}, { workspaceId: ws.id, folderId: fSib.id, includeHighlights: true, includeCookieEnc: false });
    assert.deepEqual(
      [fMainP.newborn_inbox_count, candMain.total, ovMain.counts.discovered_count, fSibP.newborn_inbox_count, candSib.total, ovSib.counts.discovered_count],
      [0, 0, 0, 1, 1, 1],
      'newborn_inbox_count must match /api/newborn/candidates & /api/newborn/overview 1:1 across overlapping folders and 404 tombstones'
    );
    invalidateWorkspaceCaches(ws.id);
  });
}

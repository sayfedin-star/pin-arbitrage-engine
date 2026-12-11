/**
 * tests/pg16/helpers/phase4-s2b-taxonomy-pg16-tests.mjs
 *
 * Real PostgreSQL 16 Integration Suite for PAE V6 Phase 4 Session 2B (< 360 LOC, 0 node:fs):
 * - 6-surface Campaign Taxonomy (`all`, `active_serp`, `vault`, `newborn` incl. `folder_id IS NULL`,
 *   `related` graph seeds/candidates, `keywords_pivots`) + lazy pin inspector + WS1/WS2 isolation
 * - Promoted Ads `has_dossier` telemetry & WS1/WS2 isolation (`listKeywordPromotedPins`, `listFolderPromotedPins`)
 * - Keyword Studio eager Newborn + `taxonomy_explorer` (`getKeywordSERPComparison`)
 * - Per-campaign `taxonomy_refresh_days` + `reset_taxonomy_refresh_days` (`updateFolder` / `getFolder`)
 * - Real SQL `harvestTaxonomyForScope` 100-year cache persistence, anti-poisoning & domain back-sync
 */

import assert from 'node:assert/strict';

import { jsonbParam } from '../../../src/db/client.mjs';
import { ingestPinsBatch } from '../../../src/modules/pins/repository.mjs';
import {
  getCampaignTaxonomyIntelligence,
  getCampaignTaxonomyPins
} from '../../../src/modules/keywords/campaign-taxonomy-service.mjs';
import {
  persistSerpPromotedPinsTx,
  listKeywordPromotedPins,
  listFolderPromotedPins
} from '../../../src/modules/keywords/serp-promoted-store.mjs';
import { getKeywordSERPComparison } from '../../../src/modules/keywords/serp-dossier-service.mjs';
import { updateFolder, getFolder } from '../../../src/modules/keywords/folders-crud.mjs';
import { setInterestTaxonomyCacheEntry, setInterestTaxonomyCacheBatch } from '../../../src/modules/keywords/trends-cache.mjs';
import { getWorkspaceSettings, updateWorkspaceSettings } from '../../../src/modules/workspaces/context.mjs';
import { harvestTaxonomyForScope } from '../../../scripts/lib/taxonomy-harvester-core.mjs';
import { runPinFormatAndTaxonomyDataHygiene } from '../../../scripts/hygiene-pin-formats-and-taxonomy.mjs';

export async function runPg16Phase4S2bTaxonomyTests(sql) {
  const [ws2] = await sql`
    INSERT INTO public.workspaces (name, slug, icon, is_default)
    VALUES ('PG16 S2B WS2', 'pg16-s2b-ws2', 'layers', FALSE)
    ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name
    RETURNING id;
  `;
  await sql`
    INSERT INTO public.workspace_settings (workspace_id, extraction_targets)
    VALUES (${ws2.id}, ${jsonbParam(sql, { taxonomy_refresh_days: 14 })})
    ON CONFLICT (workspace_id) DO UPDATE SET extraction_targets = EXCLUDED.extraction_targets;
  `;

  const [f1] = await sql`
    INSERT INTO public.keyword_folders (name, workspace_id, project_id, metadata)
    VALUES ('PG16 S2B WS1 Campaign', 1, 'default', ${jsonbParam(sql, {})})
    RETURNING id;
  `;
  const [f2] = await sql`
    INSERT INTO public.keyword_folders (name, workspace_id, project_id, metadata)
    VALUES ('PG16 S2B WS2 Campaign', ${ws2.id}, 'default', ${jsonbParam(sql, {})})
    RETURNING id;
  `;

  const [kw1] = await sql`
    INSERT INTO public.tracked_keywords (keyword, canonical_keyword, category)
    VALUES ('s2b sheet pan dinner', 's2b-sheet-pan-dinner', 'Food')
    ON CONFLICT (keyword) DO UPDATE SET updated_at = NOW()
    RETURNING id;
  `;
  const [kw2] = await sql`
    INSERT INTO public.tracked_keywords (keyword, canonical_keyword, category)
    VALUES ('s2b unmapped niche query', 's2b-unmapped-niche-query', 'Food')
    ON CONFLICT (keyword) DO UPDATE SET updated_at = NOW()
    RETURNING id;
  `;

  await sql`
    INSERT INTO public.workspace_keywords (workspace_id, keyword_id, is_active, last_crawled_at)
    VALUES (1, ${kw1.id}, TRUE, NOW()), (1, ${kw2.id}, TRUE, NOW()), (${ws2.id}, ${kw1.id}, TRUE, NOW())
    ON CONFLICT (workspace_id, keyword_id) DO UPDATE SET is_active = TRUE, last_crawled_at = NOW();
  `;
  await sql`
    INSERT INTO public.keyword_folder_items (folder_id, workspace_id, keyword_id, is_active)
    VALUES (${f1.id}, 1, ${kw1.id}, TRUE), (${f1.id}, 1, ${kw2.id}, TRUE), (${f2.id}, ${ws2.id}, ${kw1.id}, TRUE)
    ON CONFLICT (folder_id, keyword_id) DO NOTHING;
  `;

  // Seed pins covering Active SERP (x2), Displaced Vault, Newborn (folder_id IS NULL), Related, Tracked Search-only & WS2
  const pinActive1 = '970000000000000101';
  const pinActive2 = '970000000000000102';
  const pinVault = '970000000000000103';
  const pinNewbornNullFolder = '970000000000000104';
  const pinRelatedCand = '970000000000000105';
  const pinWs2Only = '970000000000000106';
  const pinTrackedSearchOnly = '970000000000000107';
  const pinOwnedDossier = '970000000000000108';
  const pinRepinOnly = '970000000000000109';
  const pinInternalHost = '970000000000000110';

  await ingestPinsBatch(sql, [
    { pin_id: pinActive1, title: 'Garlic Sheet Pan Chicken', clean_domain: 'dinners.example', domain: 'dinners.example', save_count: 1200, repin_count: 200, daily_save_velocity: 40, is_hydrated: true, visual_annotations: ['Sheet Pan Meals', 'Weeknight Dinner', 'Healthy Chicken'] },
    { pin_id: pinActive2, title: 'Roasted Veggie Sheet Pan', clean_domain: 'dinners.example', domain: 'dinners.example', save_count: 800, repin_count: 140, daily_save_velocity: 25, is_hydrated: true, visual_annotations: ['Sheet Pan Meals', 'Weeknight Dinner'] },
    { pin_id: pinVault, title: 'Archived Sheet Pan Salmon', clean_domain: 'vault.example', domain: 'vault.example', save_count: 600, repin_count: 90, daily_save_velocity: 15, is_hydrated: true, visual_annotations: ['Sheet Pan Meals', 'Baked Salmon'] },
    { pin_id: pinNewbornNullFolder, title: 'Fresh Newborn Sheet Pan', clean_domain: 'newborn.example', domain: 'newborn.example', save_count: 350, repin_count: 70, daily_save_velocity: 30, is_hydrated: true, visual_annotations: ['Newborn Dinner', 'Sheet Pan Meals'] },
    { pin_id: pinRelatedCand, title: 'Related Graph Skillet', clean_domain: 'related.example', domain: 'related.example', save_count: 950, repin_count: 160, daily_save_velocity: 22, is_hydrated: true, visual_annotations: ['Related Skillet', 'Weeknight Dinner'] },
    { pin_id: pinWs2Only, title: 'WS2 Private Pin', clean_domain: 'ws2private.example', domain: 'ws2private.example', save_count: 5000, repin_count: 900, daily_save_velocity: 99, is_hydrated: true, visual_annotations: ['WS2 Secret Tag'] },
    { pin_id: pinTrackedSearchOnly, title: 'Tracked Search Only Pin', clean_domain: 'tracked-s2b.com', domain: 'tracked-s2b.com', save_count: 420, repin_count: 60, daily_save_velocity: 18, is_hydrated: true, visual_annotations: ['Tracked Search Tag'] },
    { pin_id: pinOwnedDossier, title: 'Owned Dossier Pin', clean_domain: 'owned-s2b-dossier.com', domain: 'owned-s2b-dossier.com', save_count: 500, repin_count: 80, daily_save_velocity: 12, is_hydrated: true, is_repin: false, visual_annotations: [] },
    { pin_id: pinRepinOnly, title: 'Repin Only Domain Pin', clean_domain: 'repin-only-s2b.com', domain: 'repin-only-s2b.com', save_count: 300, repin_count: 40, daily_save_velocity: 5, is_hydrated: true, is_repin: true, visual_annotations: [] },
    { pin_id: pinInternalHost, title: 'Pinterest Shortener Pin', clean_domain: 'pin.it', domain: 'pin.it', save_count: 150, repin_count: 20, daily_save_velocity: 2, is_hydrated: true, is_repin: false, visual_annotations: [] }
  ], { pillar: 'keyword' });
  await sql`UPDATE public.universal_master_pins SET is_repin = TRUE, clean_domain = 'repin-only-s2b.com' WHERE pin_id = ${pinRepinOnly};`;
  await sql`UPDATE public.universal_master_pins SET clean_domain = 'pin.it' WHERE pin_id = ${pinInternalHost};`;

  // Backdate first_discovered_at & insert pins_daily_metrics so workspace-anchored 24h velocity resolves cleanly
  await sql`
    UPDATE public.universal_master_pins
    SET first_discovered_at = NOW() - INTERVAL '10 days',
        daily_save_velocity = CASE pin_id
          WHEN ${pinActive1} THEN 40
          WHEN ${pinActive2} THEN 25
          WHEN ${pinVault} THEN 15
          WHEN ${pinNewbornNullFolder} THEN 30
          WHEN ${pinRelatedCand} THEN 22
          ELSE 99
        END
    WHERE pin_id IN (${pinActive1}, ${pinActive2}, ${pinVault}, ${pinNewbornNullFolder}, ${pinRelatedCand}, ${pinWs2Only});
  `;
  for (const [pid, vel] of [[pinActive1, 40], [pinActive2, 25], [pinVault, 15], [pinNewbornNullFolder, 30], [pinRelatedCand, 22]]) {
    await sql`
      INSERT INTO public.pins_daily_metrics (pin_id, recorded_date, is_hydrated, save_count, daily_save_velocity)
      VALUES
        (${pid}, (NOW() AT TIME ZONE 'UTC')::date - 2, TRUE, 500, ${vel}),
        (${pid}, (NOW() AT TIME ZONE 'UTC')::date - 1, TRUE, 540, ${vel}),
        (${pid}, (NOW() AT TIME ZONE 'UTC')::date, TRUE, 580, ${vel})
      ON CONFLICT (pin_id, recorded_date) DO UPDATE SET save_count = EXCLUDED.save_count, daily_save_velocity = EXCLUDED.daily_save_velocity;
    `;
  }

  // Active SERP (x2), Displaced Vault (x1), and WS2-only SERP
  await sql`
    INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced, first_seen_at)
    VALUES
      (1, ${kw1.id}, ${pinActive1}, 1, 1, FALSE, NOW() - INTERVAL '5 days'),
      (1, ${kw1.id}, ${pinActive2}, 2, 2, FALSE, NOW() - INTERVAL '5 days'),
      (1, ${kw1.id}, ${pinVault}, NULL, 4, TRUE, NOW() - INTERVAL '5 days'),
      (${ws2.id}, ${kw1.id}, ${pinWs2Only}, 1, 1, FALSE, NOW() - INTERVAL '5 days')
    ON CONFLICT (workspace_id, keyword_id, pin_id) DO NOTHING;
  `;

  // Newborn pin with folder_id IS NULL attributed to f1 via source_keyword_id = kw1.id
  await sql`
    INSERT INTO public.workspace_newborn_pins (workspace_id, pin_id, stage, folder_id, source_keyword_id, seed_query, first_seen_at)
    VALUES (1, ${pinNewbornNullFolder}, 'discovered', NULL, ${kw1.id}, 's2b sheet pan dinner', NOW() - INTERVAL '4 days')
    ON CONFLICT (workspace_id, pin_id) DO NOTHING;
  `;

  // Related surface: crawled campaign_pin_graph_seeds -> candidate_graph_nodes
  await sql`
    INSERT INTO public.campaign_pin_graph_seeds (folder_id, workspace_id, seed_pin_id, source_type, status, last_crawled_at, created_at)
    VALUES (${f1.id}, 1, ${pinActive1}, 'search', 'crawled', NOW() - INTERVAL '4 days', NOW() - INTERVAL '5 days')
    ON CONFLICT (folder_id, seed_pin_id) DO NOTHING;
  `;
  await sql`
    INSERT INTO public.candidate_graph_nodes (seed_pin_id, candidate_pin_id, title, saves, repins, extracted_at)
    VALUES (${pinActive1}, ${pinRelatedCand}, 'Related Graph Skillet', 950, 160, NOW() - INTERVAL '4 days')
    ON CONFLICT (seed_pin_id, candidate_pin_id) DO NOTHING;
  `;

  // Legacy search-source tracked-only pin (NOT on SERP): must NOT create a phantom 'tracked' bucket in V6 Taxonomy Studio
  await sql`
    INSERT INTO public.campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, is_active, added_at)
    VALUES (${f1.id}, 1, ${pinTrackedSearchOnly}, 'search', TRUE, NOW() - INTERVAL '4 days')
    ON CONFLICT DO NOTHING;
  `;

  // Keyword expansions overlapping kw1 ('s2b sheet pan dinner') across two source_types + 1 distinct expansion
  await sql`
    INSERT INTO public.keyword_expansions (workspace_id, folder_id, seed_keyword_id, seed_term, expanded_term, display_label, source_type, expansion_score)
    VALUES
      (1, ${f1.id}, ${kw1.id}, 's2b sheet pan dinner', 's2b sheet pan dinner', 'S2B Sheet Pan Dinner', 'ideas_pivot', 95),
      (1, ${f1.id}, ${kw1.id}, 's2b sheet pan dinner', 's2b sheet pan dinner', 'S2B Sheet Pan Dinner', 'seo_related_interest', 90),
      (1, ${f1.id}, ${kw1.id}, 's2b sheet pan dinner', 's2b crispy veggies', 'S2B Crispy Veggies', 'ideas_pivot', 85),
      (1, ${f1.id}, ${kw1.id}, 's2b sheet pan dinner', 's2b crispy veggies', 'S2B Crispy Veggies', 'seo_related_interest', 80)
    ON CONFLICT (workspace_id, seed_term, expanded_term, source_type, country) DO NOTHING;
  `;

  // Pre-seed one permanent interest_taxonomy dictionary row for 'sheet-pan-meals'
  await sql`
    INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
    VALUES (
      'interest_taxonomy', 'US', 'sheet-pan-meals',
      ${jsonbParam(sql, { mapped: true, interest_id: '991001', name: 'Sheet Pan Meals', search_volume: 280000, seo_breadcrumbs: ['Food', 'Dinner', 'Sheet Pan'] })},
      NOW() + INTERVAL '100 years', NOW()
    )
    ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW();
  `;

  // 1. Real PG16 V6 6-Surface Campaign Taxonomy Intelligence + WS1/WS2 isolation (0 phantom 'tracked' bucket)
  const taxAll = await getCampaignTaxonomyIntelligence(sql, f1.id, { workspaceId: 1, surface: 'all' });
  assert.equal(taxAll.success, true);
  assert.equal(taxAll.surface_counts.all, 5, 'V6 All surface must strictly equal deduplicated union of 5 canonical surfaces (0 phantom tracked bucket)');
  assert.equal(taxAll.surface_counts.organic_serp, 3, 'Organic SERP must include 2 active + 1 displaced vault without tracked-only search inflation');
  assert.equal(taxAll.surface_counts.newborn, 1, 'Newborn surface must include folder_id IS NULL match via source_keyword_id');
  assert.equal(taxAll.surface_counts.related, 1, 'Related surface must include crawled graph seed candidate');
  assert.equal(taxAll.surface_counts.creators, 0);
  assert.equal(taxAll.surface_counts.promoted_ads, 0);
  assert.equal(taxAll.explorer.rows.some((r) => r.slug === 'ws2-secret-tag'), false, 'WS1 taxonomy must never leak WS2 pins');
  assert.equal(taxAll.explorer.rows.some((r) => r.slug === 'tracked-search-tag'), false, 'Phantom tracked search bucket must be excluded from V6 Taxonomy Studio');
  assert.equal(new Set(taxAll.explorer.rows.map((r) => r.slug)).size, taxAll.explorer.rows.length, 'explorer.rows must emit strictly unique slugs');
  const spmRow = taxAll.explorer.rows.find((r) => r.slug === 'sheet-pan-meals');
  assert.ok(spmRow && spmRow.search_volume === 280000 && spmRow.category_tree === 'Food > Dinner > Sheet Pan');
  assert.ok(taxAll.tabs.cross_surface_matrix.pairs.some((p) => p.slugs.includes('sheet-pan-meals') && p.slugs.includes('weeknight-dinner')));

  const taxNoRel = await getCampaignTaxonomyIntelligence(sql, f1.id, { workspaceId: 1, surface: 'all', includeRelated: false });
  assert.deepEqual([taxNoRel.include_related, taxNoRel.surface_counts.all, taxNoRel.surface_counts.related], [false, 4, 0]);
  assert.equal(taxNoRel.explorer.rows.some((r) => r.slug === 'related-skillet'), false, 'includeRelated=false must exclude Related surface annotations');

  for (const [surf, expectedSlugs] of [
    ['organic_serp', ['healthy-chicken', 'baked-salmon']],
    ['newborn', ['newborn-dinner']],
    ['related', ['related-skillet']]
  ]) {
    const sRes = await getCampaignTaxonomyIntelligence(sql, f1.id, { workspaceId: 1, surface: surf });
    for (const expectedSlug of expectedSlugs) {
      assert.ok(sRes.explorer.rows.some((r) => r.slug === expectedSlug), `Surface ${surf} must contain ${expectedSlug}`);
    }
    if (surf === 'organic_serp') {
      assert.equal(sRes.explorer.rows.some((r) => r.slug === 'tracked-search-tag'), false, 'Tracked-only search pin must not appear on organic_serp');
    }
  }
  await assert.rejects(() => getCampaignTaxonomyIntelligence(sql, f1.id, { workspaceId: ws2.id }), (e) => e.status === 404);

  // 2. Real PG16 Lazy Matching Pins Inspector (`getCampaignTaxonomyPins`) + phantom-tracked exclusion & surface badges
  const matchedPair = await getCampaignTaxonomyPins(sql, f1.id, {
    workspaceId: 1, surface: 'all', tags: ['Sheet Pan Meals', 'Weeknight Dinner'], mode: 'all'
  });
  assert.deepEqual(matchedPair.pins.map((p) => p.pin_id).sort(), [pinActive1, pinActive2]);
  assert.ok(matchedPair.pins.every((p) => p.has_dossier === true && p.daily_save_velocity > 0));
  const trackedOnlyPinRes = await getCampaignTaxonomyPins(sql, f1.id, {
    workspaceId: 1, surface: 'all', tags: ['Tracked Search Tag'], mode: 'all'
  });
  assert.equal(trackedOnlyPinRes.pins.length, 0, 'Phantom tracked search pin must not leak into V6 Taxonomy pins inspector');
  const relPinRes = await getCampaignTaxonomyPins(sql, f1.id, {
    workspaceId: 1, surface: 'related', tags: ['Related Skillet'], mode: 'all'
  });
  assert.deepEqual([relPinRes.pins.length, relPinRes.pins[0]?.pin_id, relPinRes.pins[0]?.surface_badge], [1, pinRelatedCand, 'Related']);

  // 3. Real PG16 Promoted Ads `has_dossier` telemetry & WS1/WS2 isolation
  await persistSerpPromotedPinsTx(sql, {
    workspaceId: 1, keywordId: kw1.id,
    authPromoted: [
      { pin_id: pinActive1, slot: 1, advertiser_name: 'SheetPan Brand', title: 'Sponsored Pan', destination_url: 'https://dinners.example/ad' },
      { pin_id: null, image_signature: 'abcdef0123456789abcdef0123456789', slot: 3, advertiser_name: 'Unresolved Ad', title: 'No Dossier Ad', destination_url: 'https://ext.example/ad' }
    ]
  });
  await sql`UPDATE public.keyword_serp_promoted_pins SET first_seen_at = NOW() - INTERVAL '4 days' WHERE workspace_id = 1 AND keyword_id = ${kw1.id};`;

  const kwAdsWs1 = await listKeywordPromotedPins(sql, kw1.id, { workspaceId: 1 });
  const folderAdsWs1 = await listFolderPromotedPins(sql, f1.id, { workspaceId: 1 });
  const kwAdsWs2 = await listKeywordPromotedPins(sql, kw1.id, { workspaceId: ws2.id });
  assert.equal(kwAdsWs2.promoted_pins.length, 0, 'WS2 must not see WS1 promoted ads');
  for (const res of [kwAdsWs1, folderAdsWs1]) {
    const withD = res.promoted_pins.find((p) => p.pin_id === pinActive1);
    const noD = res.promoted_pins.find((p) => p.pin_id === null);
    assert.deepEqual([withD?.has_dossier, withD?.save_count, withD?.repin_count, withD?.internal_pin_href], [true, 1200, 200, `/pin/${pinActive1}`]);
    assert.deepEqual([noD?.has_dossier, noD?.save_count, noD?.repin_count, noD?.daily_save_velocity, noD?.internal_pin_href], [false, null, null, null, null]);
  }

  // 4. Real PG16 Keyword Studio eager Newborn + `taxonomy_explorer` + Zero-404 `has_domain_dossier` (`getKeywordSERPComparison`)
  const serpComp = await getKeywordSERPComparison(sql, kw1.id, null, { workspaceId: 1 });
  assert.equal(serpComp.newborn_count, 1);
  assert.equal(serpComp.newborn_pins[0].pin_id, pinNewbornNullFolder);
  assert.equal(serpComp.taxonomy_explorer.dictionary_entries['sheet-pan-meals']?.search_volume, 280000);
  assert.ok(serpComp.visual_intelligence.power_pairs.length >= 1);

  await sql`
    INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced, first_seen_at)
    VALUES
      (1, ${kw2.id}, ${pinOwnedDossier}, 1, 1, FALSE, NOW() - INTERVAL '3 days'),
      (1, ${kw2.id}, ${pinRepinOnly}, 2, 2, FALSE, NOW() - INTERVAL '3 days'),
      (1, ${kw2.id}, ${pinInternalHost}, 3, 3, FALSE, NOW() - INTERVAL '3 days')
    ON CONFLICT (workspace_id, keyword_id, pin_id) DO NOTHING;
  `;
  const kw2Comp = await getKeywordSERPComparison(sql, kw2.id, null, { workspaceId: 1 });
  assert.equal(kw2Comp.current_pins.find((p) => p.pin_id === pinOwnedDossier)?.has_domain_dossier, true, 'Discovery-owned public domain must stamp has_domain_dossier=true');
  assert.equal(kw2Comp.current_pins.find((p) => p.pin_id === pinRepinOnly)?.has_domain_dossier, false, 'Repin-only domain must stamp has_domain_dossier=false');
  assert.equal(kw2Comp.current_pins.find((p) => p.pin_id === pinInternalHost)?.has_domain_dossier, false, 'Internal pin.it host must stamp has_domain_dossier=false');

  // 5. Real PG16 Per-Campaign `taxonomy_refresh_days` + `reset_taxonomy_refresh_days`
  const u14 = await updateFolder(sql, f2.id, { taxonomy_refresh_days: 30, workspaceId: ws2.id });
  assert.deepEqual([u14.taxonomy_refresh_days, u14.effective_taxonomy_refresh_days], [30, 30]);
  const uReset = await updateFolder(sql, f2.id, { reset_taxonomy_refresh_days: true, workspaceId: ws2.id });
  assert.deepEqual([uReset.taxonomy_refresh_days, uReset.effective_taxonomy_refresh_days], [null, 14]);
  const fRead = await getFolder(sql, f2.id, { workspaceId: ws2.id });
  assert.deepEqual([fRead.taxonomy_refresh_days, fRead.effective_taxonomy_refresh_days], [null, 14]);

  // 6. Real PG16 `harvestTaxonomyForScope`: 100-year cache write, anti-poisoning & domain back-sync
  const hSummary = await harvestTaxonomyForScope(sql, {
    mode: 'campaign_sync', workspaceId: 1, folderId: f1.id, forceRefresh: false,
    maxTerms: 3, concurrency: 1, jitterMinMs: 0, jitterMaxMs: 0,
    fetchOutcomeFn: async (term) => {
      const low = String(term || '').toLowerCase();
      if (low.includes('sheet pan dinner')) {
        return {
          outcome: 'mapped', found: true, transient_error: false, http_status: 200,
          data: { id: '992002', name: 'S2B Sheet Pan Dinner', internal_search_count: 345000, seo_breadcrumbs: ['Food', 'Dinner'], canonical_url: 'https://www.pinterest.com/ideas/s2b-sheet-pan-dinner/992002/' }
        };
      }
      if (low.includes('unmapped niche')) {
        return { outcome: 'unmapped', found: false, transient_error: false, http_status: 404, reason: 'http_404' };
      }
      return { outcome: 'transient_error', found: false, transient_error: true, http_status: 503, reason: 'http_503' };
    }
  });
  assert.equal(hSummary.mapped, 1);
  assert.equal(hSummary.unmapped, 1);
  assert.equal(hSummary.transient_errors, 1);

  const [tcMapped] = await sql`SELECT payload, (expires_at > NOW() + INTERVAL '50 years') AS is_100y FROM public.trends_cache WHERE cache_kind = 'interest_taxonomy' AND country = 'US' AND filter_key = 's2b-sheet-pan-dinner';`;
  const [tcUnmapped] = await sql`SELECT payload FROM public.trends_cache WHERE cache_kind = 'interest_taxonomy' AND country = 'US' AND filter_key = 's2b-unmapped-niche-query';`;
  const [tcTransient] = await sql`SELECT payload FROM public.trends_cache WHERE cache_kind = 'interest_taxonomy' AND country = 'US' AND filter_key IN ('s2b-crispy-veggies', 'weeknight-dinner');`;
  const [kwSynced] = await sql`SELECT search_volume, interest_id, taxonomy_checked_at FROM public.tracked_keywords WHERE id = ${kw1.id};`;
  const [expSynced] = await sql`SELECT search_volume, interest_id, has_taxonomy FROM public.keyword_expansions WHERE workspace_id = 1 AND folder_id = ${f1.id} AND expanded_term = 's2b sheet pan dinner';`;
  const [folderStamped] = await sql`SELECT metadata->>'taxonomy_last_synced_at' AS synced_at FROM public.keyword_folders WHERE id = ${f1.id};`;

  assert.equal(tcMapped?.payload?.mapped, true);
  assert.equal(tcMapped?.is_100y, true);
  assert.equal(tcUnmapped?.payload?.mapped, false);
  assert.equal(tcTransient, undefined, 'Transient 503 must write 0 rows to trends_cache');
  assert.equal(Number(kwSynced?.search_volume), 345000);
  assert.equal(kwSynced?.interest_id, '992002');
  assert.ok(kwSynced?.taxonomy_checked_at);
  assert.equal(Number(expSynced?.search_volume), 345000);
  assert.equal(expSynced?.has_taxonomy, true);
  assert.ok(folderStamped?.synced_at);

  // 7. V6 Real PG16 Set-Deduplicated Branch Pins, Day-1 Honest Null Velocity, Tree Filter & Standalone Isolation
  const pinDay1 = '970000000000000111';
  await ingestPinsBatch(sql, [{
    pin_id: pinDay1, title: 'Day1 Chicken Wrap', clean_domain: 'day1wraps.example', domain: 'day1wraps.example',
    save_count: 120, repin_count: 10, daily_save_velocity: null, is_hydrated: true, is_repin: false,
    visual_annotations: ['Day1 Wrap Recipes', 'Day1 Chicken Wraps', 'Day1 Solo Idea']
  }], { pillar: 'keyword' });
  await sql`UPDATE public.universal_master_pins SET first_discovered_at = NOW(), daily_save_velocity = NULL WHERE pin_id = ${pinDay1};`;
  await sql`
    INSERT INTO public.keyword_serp_positions (workspace_id, keyword_id, pin_id, rank_position, last_known_rank, is_displaced, first_seen_at)
    VALUES (${ws2.id}, ${kw1.id}, ${pinDay1}, 2, 2, FALSE, NOW())
    ON CONFLICT (workspace_id, keyword_id, pin_id) DO NOTHING;
  `;
  await setInterestTaxonomyCacheBatch(sql, [
    { slug: 'day1-wrap-recipes', payload: { mapped: true, interest_id: '993001', name: 'Day1 Wrap Recipes', search_volume: 140000, seo_breadcrumbs: ['Food', 'Meal Planning', 'Lunch', 'Day1 Wrap Recipes'] } },
    { slug: 'day1-chicken-wraps', payload: { mapped: true, interest_id: '993002', name: 'Day1 Chicken Wraps', search_volume: 90000, seo_breadcrumbs: ['Food', 'Meal Planning', 'Lunch', 'Day1 Chicken Wraps'] } },
    { slug: 'day1-solo-idea', payload: { mapped: true, interest_id: '993003', name: 'Day1 Solo Idea', search_volume: 55000, seo_breadcrumbs: ['Day1 Solo Idea'] } }
  ], { country: 'US' });

  const taxF2 = await getCampaignTaxonomyIntelligence(sql, f2.id, { workspaceId: ws2.id, surface: 'all' });
  const lunchBranch = taxF2.category_trees.find((t) => t.category_tree === 'Food > Meal Planning > Lunch');
  assert.ok(lunchBranch, 'Self-leaf annotations must unify under Food > Meal Planning > Lunch');
  assert.equal(lunchBranch.pin_count, 1, 'Shared Day-1 pin across 2 tags must set-deduplicate to 1');
  assert.equal(lunchBranch.velocity_sum, null, 'Day-1 pin must emit honest null branch velocity (never 0)');
  assert.deepEqual(
    [taxF2.tabs.hierarchy_tree.standalone.key, taxF2.tabs.hierarchy_tree.standalone.term_count, taxF2.tabs.hierarchy_tree.standalone.pin_count, taxF2.tabs.hierarchy_tree.standalone.velocity_sum],
    ['__standalone__', 1, 1, undefined]
  );

  const treePins = await getCampaignTaxonomyPins(sql, f2.id, { workspaceId: ws2.id, surface: 'all', tree: 'Food > Meal Planning' });
  assert.deepEqual([treePins.mode, treePins.pins.length, treePins.pins[0]?.pin_id, treePins.pins[0]?.daily_save_velocity], ['tree', 1, pinDay1, null]);
  assert.deepEqual([...treePins.pins[0].matching_tags].sort(), ['Day1 Chicken Wraps', 'Day1 Wrap Recipes']);
  const stPins = await getCampaignTaxonomyPins(sql, f2.id, { workspaceId: ws2.id, surface: 'all', tree: '__standalone__' });
  assert.deepEqual([stPins.pins.length, stPins.pins[0]?.pin_id, stPins.pins[0]?.matching_tags], [1, pinDay1, ['Day1 Solo Idea']]);
  const boundaryMiss = await getCampaignTaxonomyPins(sql, f2.id, { workspaceId: ws2.id, surface: 'all', tree: 'Food > Meal' });
  assert.equal(boundaryMiss.total, 0, 'Segment-boundary filter Food > Meal must not match Food > Meal Planning');

  // 8. Real PG16 HOT-Update Check on trends_cache ('interest_taxonomy'): updating keeps expires_at byte-identical
  await setInterestTaxonomyCacheEntry(sql, 's2b-hot-check', { mapped: true, interest_id: '994001', search_volume: 1000 }, { country: 'US' });
  const [hotBefore] = await sql`SELECT expires_at FROM public.trends_cache WHERE cache_kind = 'interest_taxonomy' AND country = 'US' AND filter_key = 's2b-hot-check';`;
  await setInterestTaxonomyCacheBatch(sql, [{ slug: 's2b-hot-check', payload: { mapped: true, interest_id: '994001', search_volume: 2500 } }], { country: 'US' });
  const [hotAfter] = await sql`SELECT payload, expires_at FROM public.trends_cache WHERE cache_kind = 'interest_taxonomy' AND country = 'US' AND filter_key = 's2b-hot-check';`;
  assert.equal(new Date(hotAfter.expires_at).getTime(), new Date(hotBefore.expires_at).getTime(), 'PG16 HOT update must leave expires_at unchanged');
  assert.equal(Number(hotAfter.payload?.search_volume), 2500);

  // 9. Real PG16 Workspace Settings Round-Trip for all new Taxonomy & Watchlist Auto-Related keys
  const wsPatch = {
    default_taxonomy_refresh_days: 14, taxonomy_unmapped_retry_days: 60, taxonomy_daily_harvest_limit: 2200,
    taxonomy_interactive_sync_limit: 750, taxonomy_min_annotation_pins: 2, taxonomy_scope_include_related: false,
    watchlist_pins_auto_related_enabled: true, watchlist_pins_related_limit: 40
  };
  await updateWorkspaceSettings(sql, ws2.id, wsPatch);
  const wsRead = await getWorkspaceSettings(sql, ws2.id);
  for (const [k, v] of Object.entries(wsPatch)) assert.equal(wsRead[k], v, `PG16 workspace_settings.${k} must round-trip`);
  assert.deepEqual(Object.keys(wsRead.extraction_targets).sort(), ['boards', 'home_feed', 'idea_page', 'related_pins', 'search']);

  // 10. Real PG16 Pin Format & Unverified Zero-Volume Hygiene (P1-1 + P1-2)
  const pinIdeaInternal = '970000000000000112';
  const pinIdeaGoLinkless = '970000000000000113';
  const pinOutboundFalseIdea = '970000000000000114';
  await sql`
    INSERT INTO public.universal_master_pins (pin_id, title, is_linkless, is_video, domain, clean_domain, destination_url, creation_method, metadata)
    VALUES
      (${pinIdeaInternal}, 'Authentic Internal Idea', TRUE, FALSE, NULL, NULL, 'https://www.pinterest.com/pin/970000000000000112/', 'idea_pin', ${jsonbParam(sql, { format: 'IDEA PIN', is_idea_pin: true })}),
      (${pinIdeaGoLinkless}, 'Authentic Go-Linkless Idea', TRUE, FALSE, NULL, NULL, 'https://pin.it/abc123', 'idea_pin', ${jsonbParam(sql, { format: 'IDEA PIN', is_idea_pin: true, is_go_linkless: true })}),
      (${pinOutboundFalseIdea}, 'Outbound False Idea', FALSE, FALSE, 'blog.example', 'blog.example', 'https://blog.example/post', 'idea_pin', ${jsonbParam(sql, { format: 'IDEA PIN', is_idea_pin: true })})
    ON CONFLICT (pin_id) DO NOTHING;
  `;
  await sql`
    INSERT INTO public.trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
    VALUES
      ('interest_taxonomy', 'US', 's2b-hyg-unverified-zero', ${jsonbParam(sql, { mapped: true, interest_id: '995001', search_volume: 0, internal_search_count: 0 })}, NOW() + INTERVAL '100 years', NOW()),
      ('interest_taxonomy', 'US', 's2b-hyg-explicit-zero', ${jsonbParam(sql, { mapped: true, interest_id: '995002', search_volume: 0, has_explicit_volume: true })}, NOW() + INTERVAL '100 years', NOW())
    ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW();
  `;
  const hygDry = await runPinFormatAndTaxonomyDataHygiene(sql, { dryRun: true });
  assert.deepEqual([hygDry.candidateIdeaPinRows, hygDry.candidateZeroVolumeRows], [1, 1], 'PG16 hygiene dryRun must target strictly the 1 outbound pin and 1 unverified zero row');
  const hygRun1 = await runPinFormatAndTaxonomyDataHygiene(sql, { dryRun: false });
  assert.deepEqual([hygRun1.repairedIdeaPinRows, hygRun1.normalizedZeroVolumeRows], [1, 1]);
  const hygRun2 = await runPinFormatAndTaxonomyDataHygiene(sql, { dryRun: false });
  assert.deepEqual([hygRun2.repairedIdeaPinRows, hygRun2.normalizedZeroVolumeRows], [0, 0], 'PG16 hygiene must be 100% idempotent');
  const hygPins = await sql`SELECT pin_id, creation_method, metadata FROM public.universal_master_pins WHERE pin_id IN (${pinIdeaInternal}, ${pinIdeaGoLinkless}, ${pinOutboundFalseIdea}) ORDER BY pin_id;`;
  assert.equal(hygPins[0].metadata?.format, 'IDEA PIN', 'Authentic linkless Idea Pin with pinterest.com URL must be untouched');
  assert.equal(hygPins[1].metadata?.format, 'IDEA PIN', 'Authentic is_go_linkless Idea Pin must be untouched');
  assert.deepEqual([hygPins[2].metadata?.format, hygPins[2].metadata?.is_idea_pin, hygPins[2].creation_method], ['STANDARD IMAGE', undefined, 'pinterest_platform']);
  const hygTc = await sql`SELECT filter_key, payload FROM public.trends_cache WHERE cache_kind = 'interest_taxonomy' AND filter_key IN ('s2b-hyg-unverified-zero', 's2b-hyg-explicit-zero') ORDER BY filter_key;`;
  assert.equal(hygTc[0].payload?.search_volume, 0, 'Authentic has_explicit_volume=true 0 must remain 0');
  assert.deepEqual([hygTc[1].payload?.search_volume, hygTc[1].payload?.internal_search_count], [null, null], 'Unverified 0 search_volume & internal_search_count must become null');

  // Cleanup test tenant & campaign fixtures
  await sql`DELETE FROM public.candidate_graph_nodes WHERE seed_pin_id = ${pinActive1};`;
  await sql`DELETE FROM public.workspaces WHERE id = ${ws2.id};`;
  await sql`DELETE FROM public.keyword_folders WHERE id = ${f1.id};`;
  await sql`DELETE FROM public.tracked_keywords WHERE id IN (${kw1.id}, ${kw2.id});`;
  await sql`DELETE FROM public.universal_master_pins WHERE pin_id IN (${pinActive1}, ${pinActive2}, ${pinVault}, ${pinNewbornNullFolder}, ${pinRelatedCand}, ${pinWs2Only}, ${pinTrackedSearchOnly}, ${pinOwnedDossier}, ${pinRepinOnly}, ${pinInternalHost}, ${pinDay1}, ${pinIdeaInternal}, ${pinIdeaGoLinkless}, ${pinOutboundFalseIdea});`;
  await sql`DELETE FROM public.trends_cache WHERE cache_kind = 'interest_taxonomy' AND filter_key IN ('sheet-pan-meals', 's2b-sheet-pan-dinner', 's2b-unmapped-niche-query', 's2b-crispy-veggies', 'day1-wrap-recipes', 'day1-chicken-wraps', 'day1-solo-idea', 's2b-hot-check', 's2b-hyg-unverified-zero', 's2b-hyg-explicit-zero');`;
}

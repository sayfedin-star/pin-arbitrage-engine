/**
 * tests/helpers/t04-ingest-core-tests.mjs
 *
 * Suite 04: ingestPinsBatch Snowflake dedupe, creator_hub gating, 13 canonical UMP columns,
 * normalizeCandidateForMasterIngest persistence, Pinterest idea URL/slug parsing, and internal ingest auth.
 */

import assert from 'node:assert/strict';
import { ingestPinsBatch } from '../../src/modules/pins/repository.mjs';
import { syncPinAcrossAllFourPillars } from '../../src/modules/pins/four-pillar-sync.mjs';
import { prepareBatchIngestionPayload } from '../../src/modules/pins/ingest-normalizer.mjs';
import { normalizeCandidateForMasterIngest } from '../../src/modules/keywords/campaign-enrollment.mjs';
import { formatPin } from '../../src/core/pinterest/pins.mjs';
import { buildRichPinMetadataPayload } from '../../src/domain/pin-intelligence-meta.mjs';
import { normalizeSurfaceCandidatePin } from '../../src/modules/newborn/surface-normalizers.mjs';
import { slugifyInterestTerm } from '../../src/domain/interest-slug.mjs';
import { extractIdeaIdFromUrl } from '../../src/core/pinterest/pin-formatter-annotations.mjs';
import { buildUnifiedDossier } from '../../src/modules/pins/dossier-builder.mjs';
import {
  buildPinCategoryRows,
  computePinTaxonomySummaryStats,
  buildPinTagCooccurrencePairsAndTriplets
} from '../../src/modules/pins/dossier-taxonomy.mjs';
import { TEST_API_KEY, createMockSql } from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

const makeUmpInsertSql = (pinId) => createMockSql((q) => {
  if (q.includes('INSERT INTO universal_master_pins')) return [{ pin_id: pinId, is_inserted: true }];
  if (q.includes('INSERT INTO keyword_serp_positions') || q.includes('INSERT INTO competitor_board_pins')) return [{ pin_id: pinId }];
  return [];
});

export async function runIngestBatchSnowflakeDedupeTests() {
  const sql = makeUmpInsertSql('123456789012345678');
  const result = await ingestPinsBatch(sql, [
    { pin_id: 'e1_obfuscated_bad_id', title: 'Must Be Rejected', save_count: 999 },
    {
      pin_id: '123456789012345678', title: 'Cozy Boho Kitchen', domain: 'youtube.com',
      destination_url: 'https://www.youtube.com/watch?v=abc', save_count: 420, repin_count: 85,
      has_explicit_saves: true, has_explicit_repins: true, reactions: { '1': 11, '13': 4 },
      keyword_id: 10, rank_position: 2, competitor_id: 5, board_id: '998877665544'
    },
    {
      pin_id: '123456789012345678', save_count: 510, repin_count: 92,
      has_explicit_saves: true, has_explicit_repins: true, reactions: { '1': 11, '13': 4 },
      keyword_id: 10, rank_position: 1
    }
  ], { pillar: 'keyword', inTransaction: true });

  assert.equal(result.ok, true);
  assert.equal(result.ingested, 1);

  const umpQuery = sql.calls.find((c) => c.sql.includes('INSERT INTO universal_master_pins'));
  assert.ok(umpQuery, 'Must execute universal_master_pins batch upsert');
  assert.ok(!umpQuery.values.some((v) => String(v).includes('e1_obfuscated_bad_id')));

  // Symmetric positive update on save_count / repin_count + monotonic GREATEST counters
  assert.match(umpQuery.sql, /WHEN COALESCE\(EXCLUDED\.save_count,\s*0\)\s*>\s*0 THEN EXCLUDED\.save_count/i);
  assert.match(umpQuery.sql, /WHEN COALESCE\(EXCLUDED\.repin_count,\s*0\)\s*>\s*0 THEN EXCLUDED\.repin_count/i);
  for (const col of ['comment_count', 'share_count', 'reaction_count']) {
    assert.match(umpQuery.sql, new RegExp(`${col}\\s*=\\s*GREATEST\\(`, 'i'));
  }
  assert.equal(/\bfirst_saved_at\b|\blast_resaved_at\b|\bgains_(?:5|10|15)d\b/i.test(umpQuery.sql), false, 'ingestPinsBatch must omit dropped first_saved_at, last_resaved_at, and retired gains_5d/10d/15d columns');
  assert.match(umpQuery.sql, /\bgains_7d\b/i, 'ingestPinsBatch must preserve live gains_7d column');
  assert.equal(/prev\.save_count\s*<\s*100\s+AND\s+rb\.save_count\s*>=\s*500/i.test(umpQuery.sql), false, 'Removed legacy <100 & >=500 SQL divergence must stay absent');
  assert.ok(
    umpQuery.sql.includes("ARRAY['rich_metadata','story_pin_data','carousel_data','embed_data','native_pin_stats','pin_join_annotations','shopping_data','videos','images','raw_pin','board_cover_url','board_thumbnail_url','board_name']::text[]"),
    'Upsert must strip all 13 TOAST blob keys from existing metadata'
  );
  assert.ok(
    umpQuery.sql.includes("'board_id','is_product','is_video','is_repin','root_pin_id'") && umpQuery.sql.includes("'has_explicit_repin_flag'"),
    'Upsert must strip all 25 FORBIDDEN_UMP_METADATA_KEYS (including mirror keys & has_explicit_repin_flag) from metadata'
  );
  assert.ok(
    umpQuery.sql.includes("universal_master_pins.metadata->'reactions' <> '{}'::jsonb"),
    'Upsert must preserve existing non-empty reactions object against empty EXCLUDED reactions'
  );

  const payloadArg = JSON.parse(String(umpQuery.values[0]));
  assert.equal(payloadArg.length, 1);
  assert.equal(payloadArg[0].pin_id, '123456789012345678');
  assert.equal(payloadArg[0].save_count, 510);
  assert.equal(payloadArg[0].clean_domain, 'youtube.com');
  assert.equal(payloadArg[0].reaction_count, 15, 'Scalar reaction_count must derive from reactions breakdown when top-level reaction_count is omitted');
}

export async function runIngestCreatorHubFilterTests() {
  const sql = makeUmpInsertSql('223456789012345678');
  const recentIso = new Date(Date.now() - 3 * 86400_000).toISOString();
  const res = await ingestPinsBatch(sql, [
    { pin_id: '223456789012345678', save_count: 300, repin_count: 40, created_at_pinterest: recentIso },
    { pin_id: '323456789012345678', save_count: 2, repin_count: 0, created_at_pinterest: recentIso }
  ], 'testcreator', { pillar: 'creator_hub', filterQualified: true, rules: { min_saves: 50, max_age_days: 60 } });
  assert.deepEqual([res.ok, res.filtered, res.ingested], [true, 1, 1]);
}

export async function runIngestCanonicalUmpHydrationTests() {
  const sql = makeUmpInsertSql('423456789012345678');
  const richPin = {
    pin_id: '423456789012345678', title: 'Organic Newborn Pasta', domain: 'myblog.com',
    destination_url: 'https://myblog.com/pasta', save_count: 12, repin_count: 4,
    has_explicit_saves: true, has_explicit_repins: true, is_hydrated: true,
    is_repin: true, seo_noindex_reason: 'user_opt_out',
    canonical_pin_id: '987654321098765', root_pin_id: '987654321098765', root_age_verified: true,
    upload_provenance: 'SHARE_EXTENSION_IOS', is_linkless: true, is_carousel: true, has_ai_disclosure: true,
    board_url: 'https://www.pinterest.com/repinchef/pasta-night/', board_order_modified_at: '2026-11-18T10:30:00.000Z',
    pinner_username: 'repinchef', origin_creator_username: 'originchef', created_at_pinterest: '2026-11-15T08:00:00.000Z'
  };

  const res = await ingestPinsBatch(sql, [richPin], { pillar: 'keyword', inTransaction: true });
  assert.deepEqual([res.ok, res.ingested], [true, 1]);

  const umpQuery = sql.calls.find((c) => c.sql.includes('INSERT INTO universal_master_pins'));
  assert.ok(umpQuery, 'ingestPinsBatch must execute universal_master_pins CTE upsert');

  // 1. Serialized row payload carries all 13 canonical UMP columns + is_hydrated
  const rowsPayload = JSON.parse(String(umpQuery.values[0]));
  assert.equal(rowsPayload.length, 1);
  const row = rowsPayload[0];
  const expectedFields = {
    is_repin: true, seo_noindex_reason: 'user_opt_out',
    canonical_pin_id: '987654321098765', root_pin_id: '987654321098765', root_age_verified: true,
    upload_provenance: 'SHARE_EXTENSION_IOS', is_linkless: false, is_carousel: true, has_ai_disclosure: true,
    board_url: 'https://www.pinterest.com/repinchef/pasta-night/', board_order_modified_at: '2026-11-18T10:30:00.000Z',
    pinner_username: 'repinchef', origin_creator_username: 'originchef', is_hydrated: true
  };
  for (const [k, expected] of Object.entries(expectedFields)) assert.equal(row[k], expected, `Row field ${k}`);

  // 2. All 13 canonical columns wired into UMP upsert SQL
  for (const col of Object.keys(expectedFields).filter((k) => k !== 'is_hydrated')) {
    assert.match(umpQuery.sql, new RegExp(`\\b${col}\\b`, 'i'), `UMP batch SQL must wire column ${col}`);
  }

  // 3. pins_daily_metrics wires is_hydrated monotonically
  const pdmSqlMatch = umpQuery.sql.match(/INSERT INTO pins_daily_metrics[\s\S]*/i);
  assert.ok(pdmSqlMatch, 'Batch CTE must upsert pins_daily_metrics');
  assert.match(pdmSqlMatch[0], /\bis_hydrated\b/i, 'pins_daily_metrics insert must write is_hydrated');
  assert.match(pdmSqlMatch[0], /pins_daily_metrics\.is_hydrated\s+OR\s+EXCLUDED\.is_hydrated/i, 'pins_daily_metrics ON CONFLICT must monotonically OR is_hydrated');

  // 4. 3-State Velocity Math SQL Parity
  const lateralMatch = umpQuery.sql.match(/LEFT JOIN LATERAL\s*\(([\s\S]*?)\)\s*prev/i);
  assert.ok(lateralMatch, 'evaluated_batch must include LEFT JOIN LATERAL (...) prev');
  assert.match(lateralMatch[1], /pm\.is_hydrated/i, 'LATERAL prev join must select pm.is_hydrated');
  assert.equal(/AND\s+pm\.save_count\s+IS\s+NOT\s+NULL/i.test(lateralMatch[1]), false, 'LATERAL prev join must NOT filter out unhydrated NULL save_count baselines');
  assert.match(umpQuery.sql, /prev\.is_hydrated\s+AS\s+prev_is_hydrated/i);
  assert.match(umpQuery.sql, /is_unhydrated_baseline/i);
  assert.match(umpQuery.sql, /WHEN\s+eb\.is_unhydrated_baseline[\s\S]*?0::double precision/i);
  assert.match(umpQuery.sql, /WHEN\s+eb\.is_unhydrated_baseline[\s\S]*?NULL::bigint/i);
  assert.match(umpQuery.sql, /prev\.save_count\s*=\s*0\s+AND\s+COALESCE\(prev\.is_hydrated,\s*FALSE\)\s*=\s*TRUE/i);
  assert.match(umpQuery.sql, /rb\.save_count\s*<\s*25/i);
  assert.match(umpQuery.sql, /rb\.save_count\s*<\s*50/i);
  assert.match(umpQuery.sql, /<=\s*14/i);
  assert.match(umpQuery.sql, /eb\.prev_save_count\s*>\s*0\s+OR\s*\(\s*eb\.prev_save_count\s*=\s*0\s+AND\s+COALESCE\(eb\.prev_is_hydrated,\s*FALSE\)\s*=\s*TRUE\s*\)/i);
}

export async function runNormalizeCandidateForMasterTests() {
  const sql = makeUmpInsertSql('523456789012345678');
  const deepCheckedIso = '2026-11-19T08:00:00.000Z';
  const candidate = {
    pin_id: '523456789012345678', title: 'Promoted Autumn Soup', clean_domain: null, destination_url: null,
    created_at_pinterest: '2026-11-16T12:00:00.000Z', save_count: 140, repin_count: 55,
    is_repin: false, root_pin_id: '523456789012345678', root_age_verified: true,
    seo_noindex_reason: 'user_opt_out', canonical_pin_id: '523456789012345678',
    upload_provenance: 'SHARE_EXTENSION_IOS', is_linkless: true, is_carousel: true, has_ai_disclosure: true,
    board_id: '776655443322', board_name: 'Fall Soups', board_url: 'https://www.pinterest.com/chef_origin/fall-soups/',
    board_order_modified_at: '2026-11-18T10:30:00.000Z', pinner_username: 'chef_origin', origin_creator_username: 'chef_origin',
    visual_annotations: [], metadata: { deep_dna_checked_at: deepCheckedIso }
  };

  const ingestRes = await ingestPinsBatch(sql, [normalizeCandidateForMasterIngest(candidate)], { pillar: 'newborn', inTransaction: true });
  assert.deepEqual([ingestRes.ok, ingestRes.ingested], [true, 1]);

  const umpQuery = sql.calls.find((c) => c.sql.includes('INSERT INTO universal_master_pins'));
  assert.ok(umpQuery);
  const persistedRow = JSON.parse(String(umpQuery.values[0]))[0];
  for (const [k, expected] of Object.entries({
    pin_id: '523456789012345678', root_age_verified: true, root_pin_id: null, canonical_pin_id: null,
    is_repin: false, upload_provenance: 'SHARE_EXTENSION_IOS', is_linkless: true, is_carousel: true,
    has_ai_disclosure: true, board_url: 'https://www.pinterest.com/chef_origin/fall-soups/',
    pinner_username: 'chef_origin', origin_creator_username: 'chef_origin'
  })) {
    assert.equal(persistedRow[k], expected, `persistedRow.${k}`);
  }
  assert.equal(persistedRow.metadata?.deep_dna_checked_at, deepCheckedIso);

  // formatPin infers root_age_verified=true on original non-repin pins (non-self root_pin_id=null), false on unverified repins
  const baseFmt = { created_at: 'Mon, 16 Nov 2026 12:00:00 +0000', origin_pinner: { username: 'origchef' }, repin_count: 20, aggregated_pin_data: { aggregated_stats: { saves: 80 } } };
  const originalFormatted = formatPin({ ...baseFmt, id: '623456789012345678', canonical_pin_id: '623456789012345678', title: 'Original Autumn Soup', is_repin: false, pinner: { username: 'origchef' } });
  assert.deepEqual([originalFormatted.root_age_verified, originalFormatted.root_pin_id, originalFormatted.canonical_pin_id], [true, null, null]);
  const repinFormatted = formatPin({ ...baseFmt, id: '623456789012345679', title: 'Repinned Soup', is_repin: true, canonical_pin_id: '623456789012345678', pinner: { username: 'repinner1' } });
  assert.deepEqual([repinFormatted.root_age_verified, repinFormatted.canonical_pin_id], [false, '623456789012345678']);
  const selfSurface = normalizeSurfaceCandidatePin({ id: '623456789012345678', canonical_pin_id: '623456789012345678', title: 'Self Surface' });
  assert.equal(selfSurface.canonical_pin_id, null);
  assert.equal(buildRichPinMetadataPayload({ pin_id: '623456789012345678', canonical_pin_id: '623456789012345678' }).canonical_pin_id, undefined);
  assert.equal(buildRichPinMetadataPayload({ pin_id: '623456789012345679', canonical_pin_id: '623456789012345678' }).canonical_pin_id, '623456789012345678');

  // prepareBatchIngestionPayload infers root_age_verified=true ONLY with explicit is_repin=false; shallow omitted is_repin stays false
  const basePrep = { created_at_pinterest: '2026-11-16T12:00:00.000Z', save_count: 50, has_explicit_saves: true };
  const prepared = prepareBatchIngestionPayload([
    { ...basePrep, pin_id: '723456789012345678', title: 'Original Explicit Non-Repin Pin', is_repin: false, pinner_username: 'origchef', origin_creator_username: 'origchef' },
    { ...basePrep, pin_id: '723456789012345679', title: 'Unverified Repin', is_repin: true, pinner_username: 'repinner1', origin_creator_username: 'origchef' },
    { ...basePrep, pin_id: '723456789012345680', title: 'Explicitly Root-Verified Repin', is_repin: true, root_pin_id: '723456789012345678', root_age_verified: true, pinner_username: 'repinner1', origin_creator_username: 'origchef' },
    { ...basePrep, pin_id: '723456789012345681', title: 'Shallow BaseSearchResource Grid Pin', visual_annotations: ['Autumn Soup', 'Cozy Dinner'], pinner_username: 'gridchef' }
  ], { pillar: 'keyword' });

  const byPinId = new Map(prepared.rows.map((r) => [r.pin_id, r]));
  assert.deepEqual([byPinId.get('723456789012345678')?.root_age_verified, byPinId.get('723456789012345678')?.root_pin_id], [true, null]);
  assert.equal(byPinId.get('723456789012345679')?.root_age_verified, false);
  assert.equal(byPinId.get('723456789012345680')?.root_age_verified, true);
  assert.equal(byPinId.get('723456789012345681')?.root_age_verified, false, 'Shallow grid pin with omitted is_repin must NOT infer root_age_verified=true');
  assert.equal(byPinId.get('723456789012345681')?.root_pin_id, null, 'Shallow grid pin with omitted is_repin must keep root_pin_id=null');

  // syncPinAcrossAllFourPillars with omitted is_repin must NOT fabricate metaToStore.is_repin=false or root_age_verified=true
  const syncSql = makeUmpInsertSql('723456789012345682');
  await syncPinAcrossAllFourPillars({
    sql: syncSql, pinId: '723456789012345682', workspaceId: 1,
    scrapedPin: {
      pin_id: '723456789012345682', title: 'Shallow Sync Without is_repin', created_at_pinterest: '2026-11-16T12:00:00.000Z',
      visual_annotations: ['Autumn Soup'], saves: 75, repins: 12, has_explicit_saves: true, has_explicit_repins: true
    },
    fetchUniversalPinDossier: async () => ({ pin_id: '723456789012345682' })
  });
  const syncUmpQuery = syncSql.calls.find((c) => c.sql.includes('INSERT INTO universal_master_pins'));
  assert.ok(syncUmpQuery, 'syncPinAcrossAllFourPillars must delegate to ingestPinsBatch');
  const syncPersistedRow = JSON.parse(String(syncUmpQuery.values[0]))[0];
  assert.equal(syncPersistedRow.root_age_verified, false, 'syncPinAcrossAllFourPillars with omitted is_repin must keep root_age_verified=false');
  assert.equal(syncPersistedRow.root_pin_id, null);
  assert.equal(syncSql.calls.some((c) => /\bnewborn_candidates\b/i.test(c.sql)), false, 'syncPinAcrossAllFourPillars must NEVER write to dropped newborn_candidates table');
}

export async function runIdeaUrlAndAnnotationSlugTests() {
  const sampleUrl = 'https://www.pinterest.com/ideas/boho-living-room/912345678/';
  assert.equal(extractIdeaIdFromUrl(sampleUrl), '912345678');
  assert.equal(slugifyInterestTerm('Boho Living Room!'), 'boho-living-room');

  // Inline dossier-taxonomy.mjs replaces retired annotations-intel.mjs (<= 9 canonical annotations + pairs/triplets)
  const catRows = buildPinCategoryRows({
    visualAnnotations: ['Boho &amp; Modern Living', 'Cozy &amp; Warm', 'Home Decor'],
    detailedAnnotations: [{ name: 'Cozy &amp; Warm', url: 'https://www.pinterest.com/ideas/cozy-warm/987654321/' }],
    taxonomyCacheRows: [
      { filter_key: 'boho-modern-living', payload: { id: '912345678', url_name: 'boho-modern-living', internal_search_count: 15000, seo_breadcrumbs: ['Home Decor'] } },
      { filter_key: 'cozy-warm', payload: { id: '987654321', url_name: 'cozy-warm', internal_search_count: 4200, seo_breadcrumbs: ['Home Decor'] } }
    ]
  });
  assert.deepEqual(catRows.map((r) => r.term), ['Boho & Modern Living', 'Cozy & Warm', 'Home Decor']);
  assert.equal(catRows[0].idea_url, 'https://www.pinterest.com/ideas/boho-modern-living/912345678/');
  assert.deepEqual(computePinTaxonomySummaryStats(catRows), { total_search_volume: 19200, resolved_count: 2 });

  const cooc = buildPinTagCooccurrencePairsAndTriplets({
    pinId: '888777666555444',
    visualAnnotations: ['Boho Living', 'Cozy Warm', 'Home Decor'],
    siblingTagRows: [{ pin_id: '888777666555445', visual_annotations: ['Boho Living', 'Cozy Warm', 'Home Decor'] }]
  });
  assert.equal(cooc.winning_tag_pairs.length, 3);
  assert.equal(cooc.winning_tag_triplets.length, 1);
  assert.equal(cooc.winning_tag_triplets[0].support, 2);

  const dossier = buildUnifiedDossier({
    cleanPinId: '888777666555444',
    pin: {
      pin_id: '888777666555444', title: 'Boho Living Pin', save_count: 100,
      visual_annotations: ['Boho &amp; Modern Living', 'Cozy &amp; Warm'],
      sibling_tag_rows: [{ pin_id: '888777666555445', visual_annotations: ['Boho &amp; Modern Living', 'Cozy &amp; Warm'] }]
    }
  });
  assert.equal(dossier.seo.winning_tag_pairs.length, 1);
  assert.equal(dossier.seo.winning_tag_pairs[0].support, 2);

  // Retired GET /api/pins/:pin_id/annotations-intel returns 404 NOT_FOUND
  const retiredApp = await createPooledTestApp({ sql: createMockSql(() => []) });
  try {
    const res = await retiredApp.inject({ method: 'GET', url: '/api/pins/888777666555444/annotations-intel', headers: { 'x-api-key': TEST_API_KEY } });
    assert.equal(res.statusCode, 404);
  } finally {
    await retiredApp.close();
  }
}

export async function runInternalIngestAuthTests() {
  const app = await createPooledTestApp({ sql: createMockSql(() => [{ pin_id: '555666777888999', is_inserted: true }]) });
  try {
    const unauth = await app.inject({ method: 'POST', url: '/api/internal/ingest', payload: { pins: [{ pin_id: '555666777888999' }] } });
    assert.equal(unauth.statusCode, 401);

    // Retired POST /api/internal/ingest returns 404 even when authenticated
    const retired = await app.inject({
      method: 'POST', url: '/api/internal/ingest',
      headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
      payload: { creator: 'testcreator', pins: [{ pin_id: '555666777888999', save_count: 100 }] }
    });
    assert.equal(retired.statusCode, 404);
    assert.equal(retired.json().success, false);
    assert.equal(retired.json().ok, undefined);
  } finally {
    await app.close();
  }
}

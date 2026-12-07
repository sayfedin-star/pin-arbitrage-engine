/**
 * tests/helpers/t04-ingest-candidate-norm-tests.mjs
 *
 * Suite 04: normalizeCandidateForMaster persistence, Pinterest idea URL/slug parsing, and internal ingest auth tests.
 */

import assert from 'node:assert/strict';
import { ingestPinsBatch } from '../../src/modules/pins/repository.mjs';
import { syncPinAcrossAllFourPillars } from '../../src/modules/pins/four-pillar-sync.mjs';
import { prepareBatchIngestionPayload } from '../../src/modules/pins/ingest-normalizer.mjs';
import {
  normalizeCandidateForMasterIngest
} from '../../src/modules/keywords/campaign-enrollment.mjs';
import { formatPin } from '../../src/core/pinterest/pins.mjs';
import { slugifyInterestTerm } from '../../src/modules/keywords/trends-service.mjs';
import {
  extractIdeaIdFromUrl,
  extractSlugFromIdeaUrl,
  extractStoredPinAnnotations,
  formatFeedUpdateTime,
  buildIdeasLink,
  resolveAnnotationsIntel,
  fetchPinAnnotationsIntel
} from '../../src/modules/pins/annotations-intel.mjs';
import { TEST_API_KEY, createMockSql, makeTestApp } from './mock-harness.mjs';

export async function runNormalizeCandidateForMasterTests() {
  const sql = createMockSql((q) => {
    if (q.includes('INSERT INTO universal_master_pins')) {
      return [{ pin_id: '523456789012345678', is_inserted: true }];
    }
    return [];
  });

  const deepCheckedIso = '2026-11-19T08:00:00.000Z';
  const candidate = {
    pin_id: '523456789012345678',
    title: 'Promoted Autumn Soup',
    clean_domain: null,
    destination_url: null,
    created_at_pinterest: '2026-11-16T12:00:00.000Z',
    save_count: 140,
    repin_count: 55,
    is_repin: false,
    root_pin_id: '523456789012345678',
    root_age_verified: true,
    seo_noindex_reason: 'user_opt_out',
    canonical_pin_id: '523456789012345678',
    upload_provenance: 'SHARE_EXTENSION_IOS',
    is_linkless: true,
    is_carousel: true,
    has_ai_disclosure: true,
    board_id: '776655443322',
    board_name: 'Fall Soups',
    board_url: 'https://www.pinterest.com/chef_origin/fall-soups/',
    board_order_modified_at: '2026-11-18T10:30:00.000Z',
    pinner_username: 'chef_origin',
    origin_creator_username: 'chef_origin',
    visual_annotations: [],
    metadata: {
      deep_dna_checked_at: deepCheckedIso
    }
  };

  const masterRecord = normalizeCandidateForMasterIngest(candidate);
  const ingestRes = await ingestPinsBatch(sql, [masterRecord], { pillar: 'newborn', inTransaction: true });
  assert.equal(ingestRes.ok, true);
  assert.equal(ingestRes.ingested, 1);

  const umpQuery = sql.calls.find((c) => c.sql.includes('INSERT INTO universal_master_pins'));
  assert.ok(umpQuery);
  const persistedRow = JSON.parse(String(umpQuery.values[0]))[0];
  assert.equal(persistedRow.pin_id, '523456789012345678');
  assert.equal(persistedRow.root_age_verified, true);
  assert.equal(persistedRow.root_pin_id, '523456789012345678');
  assert.equal(persistedRow.is_repin, false);
  assert.equal(persistedRow.upload_provenance, 'SHARE_EXTENSION_IOS');
  assert.equal(persistedRow.is_linkless, true);
  assert.equal(persistedRow.is_carousel, true);
  assert.equal(persistedRow.has_ai_disclosure, true);
  assert.equal(persistedRow.board_url, 'https://www.pinterest.com/chef_origin/fall-soups/');
  assert.equal(persistedRow.pinner_username, 'chef_origin');
  assert.equal(persistedRow.origin_creator_username, 'chef_origin');
  assert.equal(persistedRow.metadata?.deep_dna_checked_at, deepCheckedIso);

  // formatPin infers root_age_verified=true on original non-repin pins, false on unverified repins
  const originalFormatted = formatPin({
    id: '623456789012345678',
    title: 'Original Autumn Soup',
    created_at: 'Mon, 16 Nov 2026 12:00:00 +0000',
    is_repin: false,
    pinner: { username: 'origchef' },
    origin_pinner: { username: 'origchef' },
    repin_count: 20,
    aggregated_pin_data: { aggregated_stats: { saves: 80 } }
  });
  assert.equal(originalFormatted.root_age_verified, true);
  assert.equal(originalFormatted.root_pin_id, '623456789012345678');

  const repinFormatted = formatPin({
    id: '623456789012345679',
    title: 'Repinned Soup',
    created_at: 'Mon, 16 Nov 2026 12:00:00 +0000',
    is_repin: true,
    canonical_pin_id: '623456789012345678',
    pinner: { username: 'repinner1' },
    origin_pinner: { username: 'origchef' },
    repin_count: 20,
    aggregated_pin_data: { aggregated_stats: { saves: 80 } }
  });
  assert.equal(repinFormatted.root_age_verified, false);

  // prepareBatchIngestionPayload infers root_age_verified=true ONLY with explicit is_repin=false; shallow omitted is_repin stays false
  const prepared = prepareBatchIngestionPayload([
    {
      pin_id: '723456789012345678',
      title: 'Original Explicit Non-Repin Pin',
      created_at_pinterest: '2026-11-16T12:00:00.000Z',
      is_repin: false,
      pinner_username: 'origchef',
      origin_creator_username: 'origchef',
      save_count: 50,
      has_explicit_saves: true
    },
    {
      pin_id: '723456789012345679',
      title: 'Unverified Repin',
      created_at_pinterest: '2026-11-16T12:00:00.000Z',
      is_repin: true,
      pinner_username: 'repinner1',
      origin_creator_username: 'origchef',
      save_count: 50,
      has_explicit_saves: true
    },
    {
      pin_id: '723456789012345680',
      title: 'Explicitly Root-Verified Repin',
      created_at_pinterest: '2026-11-16T12:00:00.000Z',
      is_repin: true,
      root_pin_id: '723456789012345678',
      root_age_verified: true,
      pinner_username: 'repinner1',
      origin_creator_username: 'origchef',
      save_count: 50,
      has_explicit_saves: true
    },
    {
      pin_id: '723456789012345681',
      title: 'Shallow BaseSearchResource Grid Pin',
      created_at_pinterest: '2026-11-16T12:00:00.000Z',
      visual_annotations: ['Autumn Soup', 'Cozy Dinner'],
      pinner_username: 'gridchef',
      save_count: 50,
      has_explicit_saves: true
    }
  ], { pillar: 'keyword' });

  const byPinId = new Map(prepared.rows.map((r) => [r.pin_id, r]));
  assert.equal(byPinId.get('723456789012345678')?.root_age_verified, true);
  assert.equal(byPinId.get('723456789012345678')?.root_pin_id, '723456789012345678');
  assert.equal(byPinId.get('723456789012345679')?.root_age_verified, false);
  assert.equal(byPinId.get('723456789012345680')?.root_age_verified, true);
  assert.equal(
    byPinId.get('723456789012345681')?.root_age_verified,
    false,
    'Shallow grid pin with omitted is_repin must NOT infer root_age_verified=true'
  );
  assert.equal(
    byPinId.get('723456789012345681')?.root_pin_id,
    null,
    'Shallow grid pin with omitted is_repin must keep root_pin_id=null'
  );

  // syncPinAcrossAllFourPillars with omitted is_repin must NOT fabricate metaToStore.is_repin=false or root_age_verified=true
  const syncSql = createMockSql((q) => {
    if (q.includes('INSERT INTO universal_master_pins')) {
      return [{ pin_id: '723456789012345682', is_inserted: true }];
    }
    return [];
  });
  await syncPinAcrossAllFourPillars({
    sql: syncSql,
    pinId: '723456789012345682',
    workspaceId: 1,
    scrapedPin: {
      pin_id: '723456789012345682',
      title: 'Shallow Sync Without is_repin',
      created_at_pinterest: '2026-11-16T12:00:00.000Z',
      visual_annotations: ['Autumn Soup'],
      saves: 75,
      repins: 12,
      has_explicit_saves: true,
      has_explicit_repins: true
    },
    fetchUniversalPinDossier: async () => ({ pin_id: '723456789012345682' })
  });
  const syncUmpQuery = syncSql.calls.find((c) => c.sql.includes('INSERT INTO universal_master_pins'));
  assert.ok(syncUmpQuery, 'syncPinAcrossAllFourPillars must delegate to ingestPinsBatch');
  const syncPersistedRow = JSON.parse(String(syncUmpQuery.values[0]))[0];
  assert.equal(
    syncPersistedRow.root_age_verified,
    false,
    'syncPinAcrossAllFourPillars with omitted is_repin must keep root_age_verified=false'
  );
  assert.equal(syncPersistedRow.root_pin_id, null);
  assert.equal(
    syncSql.calls.some((c) => /\bnewborn_candidates\b/i.test(c.sql)),
    false,
    'syncPinAcrossAllFourPillars must NEVER write to dropped newborn_candidates table'
  );
}

export async function runIdeaUrlAndAnnotationSlugTests() {
  assert.equal(extractIdeaIdFromUrl('https://www.pinterest.com/ideas/boho-living-room/912345678/'), '912345678');
  assert.equal(extractSlugFromIdeaUrl('https://www.pinterest.com/ideas/boho-living-room/912345678/'), 'boho-living-room');
  assert.equal(slugifyInterestTerm('Boho Living Room!'), 'boho-living-room');
  assert.equal(
    buildIdeasLink({ urlName: 'boho-living-room', annotationId: '912345678', term: 'Boho Living Room' }),
    'https://www.pinterest.com/ideas/boho-living-room/912345678/'
  );
  assert.equal(formatFeedUpdateTime('2026-11-15T12:00:00Z'), 'Nov 15, 2026');
  assert.equal(formatFeedUpdateTime('1970-01-01T00:00:00Z'), null);
  assert.equal(formatFeedUpdateTime(null), null);

  const stored = extractStoredPinAnnotations({
    visual_annotations: ['Boho Living Room'],
    metadata: {
      annotations_with_links: {
        'Boho Living Room': 'https://www.pinterest.com/ideas/boho-living-room/912345678/'
      }
    }
  });
  assert.ok(Array.isArray(stored.items) && stored.items.length >= 1);
  assert.equal(stored.items[0].idea_id, '912345678');
  const intel = await resolveAnnotationsIntel({
    annotations: stored.items,
    fetchInterestFn: async () => ({
      success: true,
      id: '912345678',
      url_name: 'boho-living-room',
      internal_search_count: 15000,
      seo_breadcrumbs: ['Home Decor']
    })
  });
  assert.ok(intel && Array.isArray(intel.annotations));
  assert.equal(intel.resolved_count, 1);
  assert.equal(intel.total_search_volume, 15000);

  // fetchPinAnnotationsIntel reads universal_master_pins + workspace_newborn_pins (0 newborn_candidates) and decodes HTML entities
  const annSql = createMockSql(() => [{
    pin_id: '888777666555444',
    visual_annotations: ['Boho &amp; Modern Living'],
    metadata: {},
    newborn_metadata: {
      annotations_with_links: [
        { name: 'Cozy &amp; Warm', url: 'https://www.pinterest.com/ideas/cozy-warm/987654321/' }
      ]
    }
  }]);
  const fetchedIntel = await fetchPinAnnotationsIntel({
    sql: annSql,
    pinId: '888777666555444',
    workspaceId: 2,
    fetchInterestFn: async (term) => ({
      success: true,
      id: '987654321',
      url_name: slugifyInterestTerm(term),
      internal_search_count: 4200,
      seo_breadcrumbs: ['Home Decor']
    })
  });
  assert.equal(fetchedIntel.found, true);
  assert.deepEqual(
    fetchedIntel.payload.annotations.map((a) => a.annotation),
    ['Boho & Modern Living', 'Cozy & Warm']
  );
  assert.ok(
    annSql.calls[0].sql.includes('workspace_newborn_pins') && !/\bnewborn_candidates\b/i.test(annSql.calls[0].sql),
    'fetchPinAnnotationsIntel must query workspace_newborn_pins and never newborn_candidates'
  );
}

export async function runInternalIngestAuthTests() {
  const sql = createMockSql(() => [{ pin_id: '555666777888999', is_inserted: true }]);
  const app = makeTestApp({ sql });
  try {
    const unauth = await app.inject({
      method: 'POST',
      url: '/api/internal/ingest',
      payload: { pins: [{ pin_id: '555666777888999' }] }
    });
    assert.equal(unauth.statusCode, 401);

    // Retired POST /api/internal/ingest returns 404 even when authenticated
    const retired = await app.inject({
      method: 'POST',
      url: '/api/internal/ingest',
      headers: { 'x-api-key': TEST_API_KEY, 'content-type': 'application/json' },
      payload: {
        creator: 'testcreator',
        pins: [{ pin_id: '555666777888999', save_count: 100 }]
      }
    });
    assert.equal(retired.statusCode, 404);
    assert.equal(retired.json().success, false);
    assert.equal(retired.json().ok, undefined);
  } finally {
    await app.close();
  }
}

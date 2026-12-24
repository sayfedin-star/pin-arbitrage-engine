/**
 * tests/helpers/phase4-pin-dossier-backend-tests.mjs
 *
 * Shared fixtures & behavioral test helpers for PAE V6 Phase 4 Pillar 4-2 Backend
 * (`tests/88-phase4-pin-dossier-backend.test.mjs`):
 * - Untruncated 100-tag visual annotations, taxonomy & annotations-intel serialization
 * - Clean Dual Attribution (Saved by vs Origin Creator vs Official Domain Owner) zero-bleed checks
 */

import assert from 'node:assert/strict';

import { buildUnifiedDossier } from '../../src/modules/pins/dossier-builder.mjs';
import { buildCreatorSummaryPayload } from '../../src/modules/pins/dossier-creator-context.mjs';
import { loadPinCreatorProfileRow } from '../../src/modules/pins/dossier-provenance-queries.mjs';
import { TEST_API_KEY, createMockSql } from './mock-harness.mjs';
import { createPooledTestApp } from './test-app-lifecycle.mjs';

export const WORKSPACES_FIXTURE = [
  { id: 1, name: 'Default', slug: 'default', icon: 'briefcase', is_default: true, campaign_count: 1 },
  { id: 2, name: 'WS Two', slug: 'ws-2', icon: 'flame', is_default: false, campaign_count: 1 }
];

export const WS_HDR = (wid = 1) => ({
  'x-api-key': TEST_API_KEY,
  'x-workspace-id': String(wid),
  'content-type': 'application/json'
});

const LOCKED_TOP_KEYS = [
  'campaigns', 'creative', 'creator_summary', 'domain_summary', 'dual_serp',
  'focused_keyword_id', 'newborn_context', 'pin_id', 'related_pins', 'seo', 'success', 'trajectory', 'watchlist'
];

export async function runPhase4Untruncated100TagsTests() {
  const tags12 = Array.from({ length: 12 }, (_, i) => `Craft Signal ${String(i + 1).padStart(3, '0')}`);
  const linked12 = tags12.map((name, i) => ({
    name,
    idea_id: String(8000000 + i),
    url: `https://www.pinterest.com/ideas/craft-signal-${String(i + 1).padStart(3, '0')}/${8000000 + i}/`
  }));
  const taxRows9 = tags12.slice(0, 9).map((name, i) => ({
    filter_key: `craft-signal-${String(i + 1).padStart(3, '0')}`,
    payload: {
      mapped: true,
      id: String(8000000 + i),
      url_name: `craft-signal-${String(i + 1).padStart(3, '0')}`,
      internal_search_count: (i + 1) * 1000,
      seo_breadcrumbs: ['DIY and Crafts', 'Handmade', name]
    }
  }));
  const objects12 = tags12.map((label) => ({ label }));

  const sql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
    if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
    if (/WITH pin_row AS/i.test(q)) {
      return [{
        pin_id: '880000000100',
        title: 'Kernel 5 9-Tag Pin',
        clean_domain: 'craftstudio.com',
        domain: 'craftstudio.com',
        destination_url: 'https://craftstudio.com/guide',
        is_linkless: false,
        save_count: 1200,
        repin_count: 140,
        is_hydrated: true,
        visual_annotations: tags12,
        taxonomy_cache_rows: taxRows9,
        metadata: {
          annotations_with_links: linked12,
          seo_related_interests: tags12,
          visual_objects: objects12,
          deep_dna_checked_at: '2026-12-10T00:00:00.000Z'
        }
      }];
    }
    if (/FROM universal_master_pins ump/i.test(q) && /newborn_metadata/i.test(q)) {
      return [{
        pin_id: '880000000100',
        visual_annotations: tags12,
        metadata: { annotations_with_links: linked12 },
        newborn_metadata: {}
      }];
    }
    return [];
  });

  const app = await createPooledTestApp({
    sql,
    env: {
      FETCH_INTEREST_VOLUME: async (term) => ({
        success: true,
        id: '8000001',
        name: term,
        url_name: term.toLowerCase().replace(/\s+/g, '-'),
        internal_search_count: 25000,
        seo_breadcrumbs: ['DIY and Crafts', 'Handmade']
      })
    }
  });
  try {
    const res1 = await app.inject({ method: 'GET', url: '/api/pins/880000000100', headers: WS_HDR(1) });
    assert.equal(res1.statusCode, 200, res1.body);
    const body = res1.json();
    assert.deepEqual(Object.keys(body).sort(), LOCKED_TOP_KEYS);
    assert.equal(body.creative.visual_annotations.length, 9, 'visual_annotations must enforce Kernel 5 <= 9 ceiling in PinResource order');
    assert.equal(body.creative.visual_annotations_detailed.length, 9);
    assert.equal(body.creative.visual_annotations_detailed[8].idea_id, '8000008');
    assert.equal(body.seo.pin_category_rows.length, 9);
    assert.equal(body.seo.pin_category_rows[8].taxonomy_status, 'mapped');
    assert.ok(Array.isArray(body.seo.winning_tag_pairs));
    assert.ok(Array.isArray(body.seo.winning_tag_triplets));
    assert.equal(body.seo.related_interests.length, 12);
    assert.equal(body.seo.visual_objects.length, 12);
    assert.equal(body.domain_summary.clean_domain, 'craftstudio.com');
    assert.deepEqual(['gains_5d' in body.creative, 'gains_10d' in body.creative, 'gains_15d' in body.creative], [false, false, false]);
    assert.equal('gains_7d' in body.creative, true);

    const nonWsCalls = sql.calls.filter((c) => !/FROM workspaces w/i.test(c.sql));
    assert.equal(nonWsCalls.length, 6, `GET /api/pins/:pin_id must preserve exact 6 DB queries, got ${nonWsCalls.length}`);

    const etag = res1.headers.etag;
    assert.ok(etag && etag.startsWith('W/'), 'GET /api/pins/:pin_id must emit a Weak ETag');
    const res304 = await app.inject({
      method: 'GET',
      url: '/api/pins/880000000100',
      headers: { ...WS_HDR(1), 'if-none-match': etag }
    });
    assert.equal(res304.statusCode, 304, 'Matching If-None-Match must return 304 Not Modified');

    const intelRes = await app.inject({ method: 'GET', url: '/api/pins/880000000100/annotations-intel', headers: WS_HDR(1) });
    assert.equal(intelRes.statusCode, 404, 'Retired /annotations-intel route must return 404');
  } finally {
    await app.close();
  }
}

export async function runPhase4DualAttributionZeroBleedTests() {
  const millionaireProfile = {
    id: 501,
    username: 'millionaire_brand',
    display_name: 'Millionaire Brand HQ',
    avatar_url: 'https://i.pinimg.com/280x280/millionaire.jpg',
    website_url: 'https://millionairebrand.com/',
    bio: 'Official 10M+ audience commercial brand',
    profile_status: 'active',
    is_watchlisted: true,
    is_paused: false,
    watchlist_status: 'full_sweep',
    monthly_reach: 10000000,
    delta_reach_24h: 45000,
    profile_views: 25000000,
    delta_views_24h: 110000,
    follower_count: 1200000,
    following_count: 42,
    total_pins: 4800,
    total_boards: 38,
    workspace_held_pins: 310,
    workspace_tracked_pins: 125,
    delta_followers_24h: 420,
    delta_pins_24h: 8,
    delta_boards_24h: 1,
    pin_saves_velocity_24h: 350.5,
    pin_saves_gained_24h: 310,
    is_creator_tracked_pin: true,
    last_synced_at: '2026-12-12T10:00:00.000Z',
    metadata: { is_verified_merchant: true }
  };

  // A. Personal repinner saves tracked millionaire origin creator's pin -> ZERO identity bleed onto Saved by
  const bleedSql = createMockSql((q) => {
    if (/FROM workspaces w/i.test(q)) return WORKSPACES_FIXTURE;
    if (/WITH visible_links/i.test(q)) return [{ owned: true, anchor_ts: '2026-12-01T00:00:00.000Z' }];
    if (/WITH pin_row AS/i.test(q)) {
      return [{
        pin_id: '880000000201',
        title: 'Brown Butter Cookies',
        pinner_username: 'sarah_personal_repinner',
        origin_creator_username: 'millionaire_brand',
        creator_username: 'millionaire_brand',
        is_repin: true,
        clean_domain: 'sallysbakingaddiction.com',
        domain: 'sallysbakingaddiction.com',
        destination_url: 'https://sallysbakingaddiction.com/brown-butter/',
        is_linkless: false,
        save_count: 640,
        repin_count: 90,
        is_hydrated: true,
        saved_by_non_biz_payload: { classification: 'personal', is_personal_account: true },
        saved_by_is_tracked: true,
        origin_creator_is_tracked: true,
        origin_creator_profile_status: 'active',
        official_owner_handle: 'sallysbaking',
        official_owner_is_tracked: true,
        official_owner_profile_status: 'active',
        metadata: {
          creator_is_verified_merchant: true,
          pinner: { username: 'sarah_personal_repinner', full_name: 'Sarah Repins', image_small_url: 'https://i.pinimg.com/75x75/sarah.jpg' },
          origin_pinner: { username: 'millionaire_brand', full_name: 'Millionaire Brand', image_small_url: 'https://i.pinimg.com/75x75/mill.jpg', follower_count: 1200000, is_verified_merchant: true },
          domain_official_user: { username: 'sallysbaking', full_name: "Sally's Baking", follower_count: 850000, is_verified_merchant: true }
        }
      }];
    }
    if (/WITH matched_creator AS/i.test(q)) return [millionaireProfile];
    return [];
  });

  const app = await createPooledTestApp({ sql: bleedSql });
  try {
    const res = await app.inject({ method: 'GET', url: '/api/pins/880000000201', headers: WS_HDR(1) });
    assert.equal(res.statusCode, 200, res.body);
    const { creator_summary: cs, domain_summary: ds } = res.json();
    assert.equal('account_type' in cs, false, 'creator_summary must never expose legacy account_type');

    assert.deepEqual({
      username: cs.username,
      saved_by_username: cs.saved_by_username,
      display_name: cs.display_name,
      avatar_url: cs.avatar_url,
      saved_by_is_personal: cs.saved_by_is_personal,
      saved_by_is_tracked: cs.saved_by_is_tracked,
      is_owned: cs.is_owned,
      competitor_id: cs.competitor_id,
      is_verified_merchant: cs.is_verified_merchant,
      is_watchlisted: cs.is_watchlisted,
      watchlist_status: cs.watchlist_status,
      is_paused: cs.is_paused,
      bio: cs.bio,
      website_url: cs.website_url,
      website_domain: cs.website_domain,
      total_audience: cs.total_audience,
      impressions: cs.impressions,
      follower_count: cs.follower_count,
      following_count: cs.following_count,
      total_pins: cs.total_pins,
      total_boards: cs.total_boards,
      delta_reach_24h: cs.delta_reach_24h,
      delta_views_24h: cs.delta_views_24h,
      last_synced_at: cs.last_synced_at,
      is_removed_404: cs.is_removed_404,
      removed_at: cs.removed_at
    }, {
      username: 'sarah_personal_repinner',
      saved_by_username: 'sarah_personal_repinner',
      display_name: 'Sarah Repins',
      avatar_url: 'https://i.pinimg.com/75x75/sarah.jpg',
      saved_by_is_personal: true,
      saved_by_is_tracked: false,
      is_owned: false,
      competitor_id: null,
      is_verified_merchant: false,
      is_watchlisted: false,
      watchlist_status: 'not_watched',
      is_paused: false,
      bio: null,
      website_url: null,
      website_domain: null,
      total_audience: null,
      impressions: null,
      follower_count: null,
      following_count: null,
      total_pins: null,
      total_boards: null,
      delta_reach_24h: null,
      delta_views_24h: null,
      last_synced_at: null,
      is_removed_404: false,
      removed_at: null
    });

    assert.equal(cs.origin_creator_username, 'millionaire_brand');
    assert.equal(cs.has_distinct_origin_creator, true);
    assert.deepEqual(cs.origin_creator, {
      username: 'millionaire_brand',
      display_name: 'Millionaire Brand HQ',
      profile_url: 'https://www.pinterest.com/millionaire_brand/',
      avatar_url: 'https://i.pinimg.com/280x280/millionaire.jpg',
      follower_count: 1200000,
      is_verified_merchant: true,
      is_tracked_in_workspace: true,
      is_tracked: true,
      has_creator_studio: true,
      is_campaign_tracked: false,
      is_watchlisted: false,
      account_kind: 'business',
      profile_status: 'active',
      is_personal_account: false,
      is_removed_404: false,
      removed_at: null
    });

    const expectedOwner = {
      username: 'sallysbaking',
      full_name: "Sally's Baking",
      follower_count: 850000,
      is_verified_merchant: true,
      is_tracked_in_workspace: true,
      is_tracked: true,
      has_creator_studio: true,
      is_campaign_tracked: false,
      is_watchlisted: false,
      account_kind: 'business',
      profile_status: 'active',
      is_personal_account: false,
      is_removed_404: false,
      removed_at: null
    };
    assert.deepEqual(cs.official_domain_owner, expectedOwner);
    assert.deepEqual(ds.official_domain_owner, expectedOwner);
    assert.equal(cs.has_distinct_official_domain_owner, true);
    assert.equal(ds.has_distinct_official_domain_owner, true);
  } finally {
    await app.close();
  }

  // B. Repinner with NO pinner full_name/avatar must NOT inherit origin_pinner's full_name/avatar
  const noPinnerMetaSummary = buildCreatorSummaryPayload({
    creatorProfile: millionaireProfile,
    creatorUsername: 'plain_repinner',
    snapMeta: {
      creator_is_verified_merchant: true,
      pinner: { username: 'plain_repinner' },
      origin_pinner: {
        username: 'millionaire_brand',
        full_name: 'Millionaire Brand',
        image_small_url: 'https://i.pinimg.com/75x75/mill.jpg',
        is_verified_merchant: true
      }
    }
  });
  assert.deepEqual(
    [noPinnerMetaSummary.username, noPinnerMetaSummary.display_name, noPinnerMetaSummary.avatar_url, noPinnerMetaSummary.is_owned, noPinnerMetaSummary.is_verified_merchant, noPinnerMetaSummary.total_audience],
    ['plain_repinner', null, null, false, false, null]
  );
  assert.equal(noPinnerMetaSummary.has_distinct_origin_creator, true);
  assert.equal(noPinnerMetaSummary.origin_creator.username, 'millionaire_brand');

  // C. Tracked repinner + distinct tracked origin creator (via origin_creator_profile) both keep their own identities
  const trackedRepinner = {
    id: 702,
    username: 'tracked_curator',
    display_name: 'Tracked Curator Studio',
    avatar_url: 'https://i.pinimg.com/280x280/curator.jpg',
    website_url: 'https://curatorstudio.com/',
    bio: 'Curator bio',
    profile_status: 'active',
    is_watchlisted: false,
    is_paused: false,
    watchlist_status: 'not_watched',
    monthly_reach: 50000,
    profile_views: 90000,
    follower_count: 4200,
    total_pins: 320,
    total_boards: 12,
    metadata: { is_verified_merchant: false },
    origin_creator_profile: {
      id: 501,
      username: 'millionaire_brand',
      display_name: 'Millionaire Brand HQ',
      avatar_url: 'https://i.pinimg.com/280x280/millionaire.jpg',
      follower_count: 1200000,
      profile_status: 'removed_404',
      metadata: { profile_status: 'removed_404', removed_at: '2026-12-11T00:00:00.000Z', is_verified_merchant: true }
    }
  };
  const dualTrackedDossier = buildUnifiedDossier({
    cleanPinId: '880000000202',
    pin: {
      pin_id: '880000000202',
      title: 'Dual Tracked Repin',
      pinner_username: 'tracked_curator',
      origin_creator_username: 'millionaire_brand',
      is_repin: true,
      is_linkless: true,
      save_count: 200
    },
    creatorProfile: trackedRepinner
  });
  assert.deepEqual(
    [dualTrackedDossier.creator_summary.username, dualTrackedDossier.creator_summary.is_owned, dualTrackedDossier.creator_summary.saved_by_is_tracked, dualTrackedDossier.creator_summary.total_audience, dualTrackedDossier.creator_summary.is_removed_404],
    ['tracked_curator', true, true, 50000, false]
  );
  assert.deepEqual(
    [dualTrackedDossier.creator_summary.origin_creator.username, dualTrackedDossier.creator_summary.origin_creator.is_tracked_in_workspace, dualTrackedDossier.creator_summary.origin_creator.has_creator_studio, dualTrackedDossier.creator_summary.origin_creator.is_removed_404, dualTrackedDossier.creator_summary.origin_creator.removed_at],
    ['millionaire_brand', true, false, true, '2026-12-11T00:00:00.000Z']
  );

  // K2 has_creator_studio: false must NEVER be overridden to true even when matched profile/is_tracked exists
  const k2Denied = buildUnifiedDossier({
    cleanPinId: '880000000203',
    pin: {
      pin_id: '880000000203', title: 'K2 Denied Test',
      pinner_username: 'tracked_curator', origin_creator_username: 'origin_unowned',
      saved_by_attr_flags: { has_creator_studio: false, profile_status: 'active' },
      origin_creator_attr_flags: { has_creator_studio: false, profile_status: 'active' },
      official_owner_handle: 'owner_unowned',
      official_owner_attr_flags: { has_creator_studio: false, profile_status: 'active' },
      clean_domain: 'ownerunowned.com', is_linkless: false,
      metadata: { domain_official_user: { username: 'owner_unowned', full_name: 'Owner Unowned' } }
    },
    creatorProfile: trackedRepinner
  });
  assert.equal(k2Denied.creator_summary.saved_by_has_creator_studio, false, 'K2 saved_by has_creator_studio:false must not be overridden');
  assert.equal(k2Denied.creator_summary.origin_creator.has_creator_studio, false, 'K2 origin has_creator_studio:false must not be overridden');
  assert.equal(k2Denied.creator_summary.official_domain_owner.has_creator_studio, false, 'K2 official_owner has_creator_studio:false must not be overridden');

  // D. SQL priority & removed_404 guard verification: Saved by at priority 1, zero domain_official_user bleed, matched_creator excludes removed_404/deleted
  const provSql = createMockSql(() => []);
  await loadPinCreatorProfileRow(provSql, '880000000202', 2, 2);
  const creatorQ = provSql.calls[0]?.sql || '';
  assert.ok(creatorQ.includes('cp.profile_status'), 'loadPinCreatorProfileRow must select cp.profile_status');
  assert.match(creatorQ, /COALESCE\(cp\.profile_status,\s*'active'\)\s*<>\s*'removed_404'[\s\S]*cp\.deleted_at\s+IS\s+NULL/i, 'matched_creator must exclude removed_404 and deleted_at rows');
  assert.ok(creatorQ.includes('origin_creator_profile'), 'loadPinCreatorProfileRow must project distinct origin_creator_profile');
  assert.equal(creatorQ.includes("metadata->'domain_official_user'"), false, 'matched_creator must never fallback to domain_official_user');
  const p1Idx = creatorQ.indexOf('pinner_username');
  const prio1Idx = creatorQ.indexOf('1 AS priority');
  assert.ok(p1Idx > 0 && p1Idx < prio1Idx, 'pinner_username (Saved by) must take priority 1 in loadPinCreatorProfileRow');
}

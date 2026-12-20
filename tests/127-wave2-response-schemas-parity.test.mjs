/**
 * tests/127-wave2-response-schemas-parity.test.mjs
 *
 * Wave 2 Phase 2B — Top-18 High-Payload Fastify `fast-json-stringify` Response Schema Parity Suite.
 *
 * Verifies:
 * 1. Recursive structural invariant: EVERY object node (root, nested object, array item object)
 *    across all 15 new schemas sets `additionalProperties: true`.
 * 2. Real Fastify route registration (`onRoute`) confirms all 20 hot endpoints (18 routes + aliases)
 *    compile `schema.response[200]` via `buildOkResponseSchema`.
 * 3. Real Fastify `preSerialization` -> wire `JSON.parse(res.payload)` deep-strict equality across
 *    all 15 schemas (and dual-mode variants) with populated values, explicit `null` fields,
 *    floats, mixed string/object arrays, and `_extra_sentinel: 'kept'` at root + nested levels,
 *    plus non-200 error envelope preservation (`400`, `404`, `429`, `500`, `503`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';

import { buildOkResponseSchema } from '../src/routes/schemas/shared-primitives.mjs';
import {
  KEYWORDS_LIST_200_SCHEMA, KEYWORD_SERP_COMPARE_200_SCHEMA, KEYWORD_DISPLACED_200_SCHEMA,
  SCOPED_TAXONOMY_200_SCHEMA, SCOPED_TAXONOMY_PINS_200_SCHEMA, SEARCH_AUTOCOMPLETE_200_SCHEMA
} from '../src/routes/schemas/keywords-taxonomy-schemas.mjs';
import {
  FOLDERS_LIST_200_SCHEMA, FOLDER_CROSSOVER_200_SCHEMA, FOLDER_CREATORS_200_SCHEMA,
  FOLDER_PINNED_DOMAINS_200_SCHEMA, NEWBORN_CANDIDATES_200_SCHEMA
} from '../src/routes/schemas/folders-newborn-schemas.mjs';
import {
  CREATOR_ALL_PINS_200_SCHEMA, CREATOR_TOP_URLS_200_SCHEMA,
  CREATOR_BOARDS_200_SCHEMA, PIN_RELATED_PINS_200_SCHEMA
} from '../src/routes/schemas/creators-related-schemas.mjs';
import { keywordsCrudRoutesPlugin } from '../src/routes/keywords-crud-routes.mjs';
import { keywordsSerpRoutesPlugin } from '../src/routes/keywords-serp-routes.mjs';
import { keywordsExpansionRoutesPlugin } from '../src/routes/keywords-expansion-routes.mjs';
import { foldersRoutesPlugin } from '../src/routes/folders.mjs';
import { newbornCandidatesRoutesPlugin } from '../src/routes/newborn-candidates-routes.mjs';
import { creatorsAnalyticsRoutesPlugin } from '../src/routes/creators-analytics-routes.mjs';
import { creatorsBoardsRoutesPlugin } from '../src/routes/creators-boards-routes.mjs';
import { registerPinRelatedRoutes } from '../src/routes/pins-related-routes.mjs';
import { sanitizeKeywordSummaryRow, sanitizeSerpReadRow } from '../src/modules/keywords/serp-dossier-list.mjs';
import { formatDisplacedPinRow } from '../src/modules/keywords/displaced-helpers.mjs';
import { listFolderCreators } from '../src/modules/keywords/folders-creators.mjs';
import { listFolderPinnedDomains } from '../src/modules/keywords/folders-pruning.mjs';
import { enrichCandidateRow } from '../src/modules/newborn/queries-candidates-helpers.mjs';
import { listCompetitorAccountPins } from '../src/modules/creators/creator-pins-list.mjs';
import { createMockSql } from './helpers/mock-harness.mjs';

const ALL_WAVE2_SCHEMAS = {
  KEYWORDS_LIST_200_SCHEMA, KEYWORD_SERP_COMPARE_200_SCHEMA, KEYWORD_DISPLACED_200_SCHEMA,
  SCOPED_TAXONOMY_200_SCHEMA, SCOPED_TAXONOMY_PINS_200_SCHEMA, SEARCH_AUTOCOMPLETE_200_SCHEMA,
  FOLDERS_LIST_200_SCHEMA, FOLDER_CROSSOVER_200_SCHEMA, FOLDER_CREATORS_200_SCHEMA,
  FOLDER_PINNED_DOMAINS_200_SCHEMA, NEWBORN_CANDIDATES_200_SCHEMA,
  CREATOR_ALL_PINS_200_SCHEMA, CREATOR_TOP_URLS_200_SCHEMA,
  CREATOR_BOARDS_200_SCHEMA, PIN_RELATED_PINS_200_SCHEMA
};

function assertAllObjectNodesOpen(node, pathLabel) {
  if (!node || typeof node !== 'object') return;
  const types = Array.isArray(node.type) ? node.type : (node.type ? [node.type] : []);
  if (types.includes('object') || node.properties) {
    assert.equal(node.additionalProperties, true, `${pathLabel} must set additionalProperties: true`);
  }
  if (node.properties && typeof node.properties === 'object') {
    for (const [k, child] of Object.entries(node.properties)) {
      assertAllObjectNodesOpen(child, `${pathLabel}.properties.${k}`);
    }
  }
  if (node.items && typeof node.items === 'object') {
    assertAllObjectNodesOpen(node.items, `${pathLabel}.items`);
  }
}

const PARITY_CASES = [
  {
    name: 'GET /api/keywords', url: '/p/keywords', schema: KEYWORDS_LIST_200_SCHEMA,
    payload: {
      success: true, total: 2, active_count: 1, paused_count: 1, limit: 50, offset: 0, page: 1, total_pages: 1,
      has_more: false, source: 'unified_postgres', _extra_sentinel: 'kept',
      keywords: [{
        id: 101, keyword: 'japandi bedroom', canonical_keyword: 'japandi-bedroom', category: 'Home Decor',
        interest_id: '9001', search_volume: 12500.5,
        seo_breadcrumbs: ['Home Decor', { name: 'Bedroom', url: 'https://www.pinterest.com/ideas/bedroom/1/' }],
        taxonomy_checked_at: null, target_pin_count: 25, last_crawled_at: '2026-12-19T10:00:00.000Z',
        last_auth_crawled_at: null, last_guest_crawled_at: null, last_crawl_status: null,
        top_pin_id: null, top_pin_title: null, top_pin_image: null, is_active: true, tags: ['minimalist'],
        metadata: { custom_flag: true }, created_at: '2026-12-01T00:00:00.000Z', updated_at: null,
        active_pins_count: 24, displaced_pins_count: 3, snapshots_count: 24, total_pins_count: 27,
        folders: [{ id: 7, name: 'Decor', color: '#ec4899', _extra_sentinel: 'kept' }],
        popular_pins: [], _extra_sentinel: 'kept'
      }]
    }
  },
  {
    name: 'GET /api/keywords/serp-compare (active)', url: '/p/serp-compare', schema: KEYWORD_SERP_COMPARE_200_SCHEMA,
    payload: {
      success: true, status: 'active', snapshot_date: '2026-12-19', has_history: true, taxonomy_updated_at: null,
      _extra_sentinel: 'kept',
      keyword: {
        id: 101, keyword: 'japandi bedroom', search_volume: null, is_active: true,
        seo_breadcrumbs: [{ name: 'Home', url: 'https://www.pinterest.com/ideas/home/1/' }],
        taxonomy_chain: ['Home'], popular_pins: [], metadata: {}, _extra_sentinel: 'kept'
      },
      taxonomy_chain: ['Home'],
      current_pins: [{
        pin_id: '100000000001', title: 'Warm Oak Bed', domain: 'studio.example.com',
        rank_position: 1, prev_rank_position: null, guest_rank_position: 2,
        save_count: 420, repin_count: null, daily_save_velocity: 14.5, delta_saves_24h: null,
        is_displaced: false, is_day1_blocked: true, is_linkless: false,
        annotations: ['oak bed', { name: 'japandi' }], metadata: { note: 'ok' }, _extra_sentinel: 'kept'
      }],
      dropped_out_pins: [], unresolved_guest_pins: [{ image_signature: 'sig1', guest_rank_position: 9 }],
      promoted_pins: [], promoted_count: 0, newborn_count: 1,
      newborn_stage_counts: { discovered: 1, watchlist: 0, promoted: 0, discarded: 0, _extra_sentinel: 'kept' },
      newborn_pins: [], expansions: [], popular_pins: [], core_anchors: [], guides: [],
      dual_serp_stats: { dual_count: 1, auth_only_count: 0, guest_only_count: 0, auth_total: 1, guest_resolved_total: 1, guest_unresolved_total: 1, promoted_active_count: 0, promoted_total_count: 0 },
      total_displaced_count: 0, total_catalog_pins_count: 1, displaced_unresolved_total: 0,
      intelligence: { top_domain: 'studio.example.com' },
      velocity_chart: { points: [14.5, null], explosive: 0, trending: 1, steady: 0, stagnant: 0 },
      stats: { total: 1, climbed: 0, dropped: 0, stable: 0, new_entries: 1, dropped_out: 0 }
    }
  },
  {
    name: 'GET /api/keywords/displaced (+ alias)', url: '/p/displaced', schema: KEYWORD_DISPLACED_200_SCHEMA,
    payload: {
      success: true, keyword_id: 101, filter: 'all', total: 2, all_total: 2, resolved_total: 1,
      unresolved_total: 1, displaced_unresolved_total: 1, limit: 10, offset: 0, page: 1, total_pages: 1,
      _extra_sentinel: 'kept',
      pins: [
        {
          vault_kind: 'resolved', keyword_id: 101, pin_id: '100000000002', image_signature: null,
          title: 'Resolved Pin', domain: 'example.com', last_known_rank: 4, last_known_guest_rank: null,
          save_count: 300, daily_save_velocity: 3.2, vacuum_opportunity_score: 77.5,
          is_displaced: true, is_unresolved_guest: false, is_day1_blocked: false,
          annotations: ['tag1'], metadata: {}, _extra_sentinel: 'kept'
        },
        {
          vault_kind: 'unresolved', keyword_id: 101, pin_id: null, image_signature: 'abcd1234',
          title: 'Guest Pin', domain: '', last_known_rank: null, last_known_guest_rank: 8,
          save_count: null, daily_save_velocity: null, vacuum_opportunity_score: null,
          is_displaced: true, is_unresolved_guest: true, is_day1_blocked: true,
          annotations: [], metadata: {}, _extra_sentinel: 'kept'
        }
      ]
    }
  },
  {
    name: 'GET /api/folders/:id/taxonomy & /api/keywords/:keywordId/taxonomy', url: '/p/taxonomy', schema: SCOPED_TAXONOMY_200_SCHEMA,
    payload: {
      success: true, folder_id: 7, keyword_id: null, workspace_id: 1,
      surface: 'all', include_related: true, include_related_source: 'workspace_default', last_updated_at: null,
      _extra_sentinel: 'kept', surface_counts: { all: 40, serp: 25 }, summary: { total_terms: 12 }, telemetry: { cache_hit: false },
      category_capsules: [{ path: 'Home Decor', name: 'Home Decor', kind: 'branch', term_count: 10, pin_count: 25, share_pct: 62.5, velocity_sum: 88.4, _extra_sentinel: 'kept' }],
      tabs: {
        hierarchy_tree: { roots: [{ path: 'Home Decor', name: 'Home Decor', depth: 0 }], standalone: null, _extra_sentinel: 'kept' },
        top_interests: [{ slug: 'japandi', label: 'Japandi', search_volume: null, pin_count: 12, share_pct: 30.0, daily_save_velocity: 18.2, branch: 'Home Decor', freshness: 'fresh', is_tracked: true, _extra_sentinel: 'kept' }],
        pairs_triplets: {
          active_mode: 'pairs',
          pairs: [{ key: 'a+b', tuple_size: 2, label: 'Japandi + Oak', slugs: ['japandi', 'oak'], pin_count: 6, share_pct: 15.0, daily_save_velocity: 9.5, total_saves: 1200, avg_saves: 200, domain_count: 3, lift: 2.4, anchor_volume: null, _extra_sentinel: 'kept' }],
          pairs_total: 1, pairs_page: 1, pairs_limit: 25, pairs_total_pages: 1,
          triplets: [], triplets_total: 0, triplets_page: 1, triplets_limit: 25, triplets_total_pages: 1
        },
        pagination: {
          top_interests: { total: 1, page: 1, limit: 25, total_pages: 1, sort: 'velocity' },
          pairs: { total: 1, page: 1, limit: 25, total_pages: 1, sort: 'velocity' },
          triplets: { total: 0, page: 1, limit: 25, total_pages: 1, sort: 'velocity' }
        }
      }
    }
  },
  {
    name: 'GET /api/folders/:id/taxonomy/pins & /api/keywords/:keywordId/taxonomy/pins', url: '/p/taxonomy-pins', schema: SCOPED_TAXONOMY_PINS_200_SCHEMA,
    payload: {
      success: true, folder_id: 7, keyword_id: null, workspace_id: 1, surface: 'all', include_related: false,
      tree: null, tags: ['japandi'], mode: 'tags', sort: 'velocity', total: 1, page: 1, limit: 24, offset: 0,
      total_pages: 1, _extra_sentinel: 'kept',
      pins: [{
        pin_id: '100000000003', title: 'Linen Curtains', image_url: 'https://i.pinimg.com/a.jpg',
        domain: 'decor.example.com', clean_domain: 'decor.example.com', destination_url: null,
        save_count: 540, repin_count: null, daily_save_velocity: 11.3, delta_saves_24h: null,
        is_linkless: false, is_deleted: false, visual_annotations: ['japandi', { name: 'linen' }],
        matched_tags: ['japandi'], surfaces: ['serp'], _extra_sentinel: 'kept'
      }]
    }
  },
  {
    name: 'GET /api/search/autocomplete', url: '/p/autocomplete', schema: SEARCH_AUTOCOMPLETE_200_SCHEMA,
    payload: {
      success: true, source: 'unified_postgres', query: 'jap', took_ms: 4, degraded: null, _extra_sentinel: 'kept',
      counts: { keywords: 1, creators: 1, folders: 1, domains: 1, pins: 1, total: 5 },
      entities: {
        keywords: [{ type: 'keyword', id: 101, label: 'japandi', keyword: 'japandi', slug: 'japandi', category: 'Home', is_active: true, active_pin_count: 10, search_volume: null, url: '/keywords/japandi', _extra_sentinel: 'kept' }],
        creators: [{ type: 'creator', id: 5, username: 'studio', display_name: 'Studio', avatar_url: '', monthly_reach: 120000, follower_count: 4500, total_pins: 310, url: '/creators/@studio' }],
        folders: [{ type: 'folder', id: 7, name: 'Decor', description: '', color: '#ec4899', icon: 'folder', keyword_count: 4, url: '/campaigns/7' }],
        domains: [{ type: 'domain', domain: 'decor.example.com', total_pins: 40, active_serp_pins: 12, total_saves: 9500, avg_velocity: 8.4, ad_network: 'mediavine', age_years: 4.5, url: '/domains/decor.example.com' }],
        pins: [{ type: 'pin', pin_id: '100000000004', title: 'Pin', domain: '', image_url: '', creator_username: 'studio', save_count: 50, daily_save_velocity: null, is_deleted: false, deleted_status: null, url: '/pin/100000000004' }]
      }
    }
  },
  {
    name: 'GET /api/folders (list mode)', url: '/p/folders-list', schema: FOLDERS_LIST_200_SCHEMA,
    payload: {
      success: true, workspace_id: 1, _extra_sentinel: 'kept',
      folders: [{
        id: 7, workspace_id: 1, name: 'Decor', description: null, color: '#ec4899', icon: 'folder',
        source_cluster_id: null, serp_top_n: null, effective_serp_top_n: 25,
        serp_crawl_enabled: true, newborn_crawl_enabled: true, auto_track_serp_creators: null,
        taxonomy_terms_count: null, keyword_count: 4, creator_count: 2, pin_graph_seeds_count: 1,
        header_counts: { unique_pins_count: 40, promoted_ads_count: 0, keyword_count: 4, taxonomy_terms_count: null, discovered_creator_count: 2, domain_count: 8, pinned_domain_count: 1, newborn_inbox_count: 3, pin_graph_seeds_count: 1 },
        pin_graph_rules: {}, metadata: {}, _extra_sentinel: 'kept'
      }]
    }
  },
  {
    name: 'GET /api/folders?id=7 (single-folder mode)', url: '/p/folders-single', schema: FOLDERS_LIST_200_SCHEMA,
    payload: {
      success: true, _extra_sentinel: 'kept',
      folder: { id: 7, workspace_id: 1, name: 'Decor', serp_top_n: null, effective_serp_top_n: 25, auto_track_serp_creators: null, header_counts: null, metadata: {}, _extra_sentinel: 'kept' }
    }
  },
  {
    name: 'GET /api/folders/:id/crossover', url: '/p/crossover', schema: FOLDER_CROSSOVER_200_SCHEMA,
    payload: {
      success: true, _extra_sentinel: 'kept',
      crossover: {
        _crossover_schema_v: 10, window: '24h', has_super_pins: true, _extra_sentinel: 'kept',
        folder: { id: 7, name: 'Decor', serp_top_n: null, metadata: {} },
        summary: {
          total_keywords: 4, total_unique_pins: 25, avg_daily_velocity: 6.7,
          scope_counts: { all: 25, active_only: 20 }, keyword_counts: [],
          competitor_audience_gains: { '24h': 100, '3d': null, all: 500 },
          multi_window_gains: { '24h': { saves: null, repins: null } }
        },
        filters: { scope: 'all', sort: 'velocity_desc', q: '', tags: [], tag_mode: 'anchors', domain: '', creator: '', surging_24h: false, fresh_14d: false, young_domains: false, linkless: false },
        pagination: { page: 1, page_size: 10, total: 1, total_filtered: 1, total_pages: 1, has_prev: false, has_next: false },
        all_pins: [{
          pin_id: '100000000005', title: 'Oak Table', image_url: '', domain: 'decor.example.com',
          is_linkless: false, is_deleted: false, save_count: 900, repin_count: null,
          daily_save_velocity: 12.4, effective_velocity: 12.4, delta_saves_24h: null,
          is_day1_blocked: false, pin_age_days: 18.5, folder_age_days: 5, domain_age_days: null,
          creator_username: 'studio', creator_attribution: { has_creator_studio: true, profile_status: null },
          creation_method: null, format: 'Standard Image', overlap_count: 2, overlap_percentage: 50.0,
          min_rank: 2, tracked_sources: ['serp'], provenance_sources: ['serp'], surfaces: ['serp'],
          visual_annotations: ['oak'], rankings: [{ keyword_id: 101, keyword: 'japandi', rank_position: 2, is_displaced: false, _extra_sentinel: 'kept' }],
          _extra_sentinel: 'kept'
        }],
        top_creators: [],
        seasonality: { status: 'insufficient_data', composite_wave: [], rolling_months: [], peak_months: [], recommended_launch_window: 'Add data', trends_loaded_count: 0 }
      }
    }
  },
  {
    name: 'GET /api/folders/:id/creators (discovery + string id)', url: '/p/folder-creators', schema: FOLDER_CREATORS_200_SCHEMA,
    payload: {
      success: true, folder_id: 7, total: 2, limit: 25, offset: 0, has_more: false,
      auto_discover_creators: true, vault_scope: 'high_signal', _extra_sentinel: 'kept',
      pagination: { page: 1, limit: 25, offset: 0, total: 2, total_pages: 1, has_more: false },
      totals: { total_creators: 2 },
      creators: [
        { id: 12, competitor_id: 12, username: 'studio', display_name: 'Studio', monthly_reach: 55000, delta_reach_24h: null, total_pins: 200, is_tracked: true, verified_domain: true, _extra_sentinel: 'kept' },
        { id: 'serp_guest', competitor_id: null, username: 'guest', display_name: null, monthly_reach: null, delta_reach_24h: null, total_pins: null, is_tracked: false, verified_domain: null }
      ]
    }
  },
  {
    name: 'GET /api/folders/:id/creators?mode=linked_ids', url: '/p/folder-creators-ids', schema: FOLDER_CREATORS_200_SCHEMA,
    payload: {
      success: true, folder_id: 7, mode: 'linked_ids', total: 1, limit: 1, offset: 0, has_more: false,
      linked_ids: [12], linked_usernames: ['studio'], _extra_sentinel: 'kept'
    }
  },
  {
    name: 'GET /api/folders/:id/domains & /pinned-domains', url: '/p/folder-domains', schema: FOLDER_PINNED_DOMAINS_200_SCHEMA,
    payload: {
      success: true, folder_id: 7, total: 1, limit: 25, offset: 0, has_more: false, pinned_domain_count: 1, _extra_sentinel: 'kept',
      pagination: { page: 1, limit: 25, offset: 0, total: 1, total_pages: 1, has_more: false },
      domains: [{ id: 1, folder_id: 7, domain: 'decor.example.com', notes: null, total_pins: 14, total_saves: 2500, daily_saves_velocity: 4.5, age_years: null, has_domain_dossier: true, is_watchlisted: false, _extra_sentinel: 'kept' }],
      pinned_domains: [{ id: 1, folder_id: 7, domain: 'decor.example.com', notes: null, total_pins: 14, total_saves: 2500, daily_saves_velocity: 4.5, age_years: null, has_domain_dossier: true, is_watchlisted: false, _extra_sentinel: 'kept' }]
    }
  },
  {
    name: 'GET /api/newborn/candidates', url: '/p/newborn-candidates', schema: NEWBORN_CANDIDATES_200_SCHEMA,
    payload: {
      success: true, total: 1, limit: 10, offset: 0, run_id: null, _extra_sentinel: 'kept',
      candidates: [{
        id: 55, workspace_id: 1, folder_id: 7, run_id: null, pin_id: '100000000006',
        stage: 'discovered', first_surface: 'search', title: 'Fresh Pin', description: null,
        board_id: '777888999', board_name: 'New Ideas', clean_domain: null, is_linkless: true,
        is_golden_pin: true, golden_score: 86.4, save_count: 120, repin_count: 45,
        age_days: 3.5, caught_age_days: 2, daily_save_velocity: null, delta_saves_24h: null,
        discovered_surfaces: ['search'], visual_annotations: ['fresh', { name: 'diy' }],
        creator_attribution: { has_creator_studio: false }, metadata: {}, _extra_sentinel: 'kept'
      }]
    }
  },
  {
    name: 'GET /api/creators/all-pins & /api/creators/boards/:boardId/pins', url: '/p/creator-all-pins', schema: CREATOR_ALL_PINS_200_SCHEMA,
    payload: {
      success: true, board_id: '777888999', total: 1, scope_total: 1, catalog_total: 1, external_pins_total: 0,
      curator_pins_total: 0, ecosystem_catalog_total: 1, primary_domain: 'decor.example.com',
      verified_domains: ['decor.example.com'], include_curators: false, scope: 'official',
      qualified_total: 1, ranked_total: 1, active_serp_total: 1, vault_serp_total: 0, high_velocity_total: 1,
      page: 1, limit: 10, offset: 0, total_pages: 1, has_more: false, _extra_sentinel: 'kept',
      board_kpis: { total_pins: 1, indexed_pins: 1, total_saves: null, winning_pins_count: 1, product_pins_count: 0, _extra_sentinel: 'kept' },
      boards: [{ board_id: '777888999', board_name: 'Living Room', pin_count: 1 }],
      pins: [{
        pin_id: '100000000007', title: 'Sofa', board_id: '777888999', board_name: 'Living Room',
        save_count: 200, saves: 200, repin_count: null, repins: null, velocity: 5.5,
        daily_save_velocity: 5.5, daily_repin_velocity: null, delta_saves_24h: null, age_days: 12,
        stage: 'MATURE', is_linkless: false, is_deleted: false, deleted_at: null, deleted_status: null,
        annotations: ['sofa'], _extra_sentinel: 'kept'
      }]
    }
  },
  {
    name: 'GET /api/creators/top-urls', url: '/p/creator-top-urls', schema: CREATOR_TOP_URLS_200_SCHEMA,
    payload: {
      success: true, total: 1, primary_domain: 'decor.example.com', verified_domains: ['decor.example.com'],
      include_curators: false, scope: 'all', page: 1, limit: 10, total_pages: 1, _extra_sentinel: 'kept',
      urls: [{
        clean_slug: '/japandi-bedroom', sample_url: 'https://decor.example.com/japandi-bedroom',
        top_pin_image: null, domain: 'decor.example.com', pin_count: 4, official_pin_count: 4,
        curator_pin_count: 0, total_saves: 1400, avg_saves: 350, total_repins: 120, velocity_24h: null,
        latest_pin_age_days: 5, age_span_days: 14, pin_age_label: 'Latest: 5d old · Span: 14d',
        is_domain_watchlisted: false, has_domain_dossier: true, is_product: false, is_affiliate: false,
        first_pin_date: '2026-12-01T00:00:00.000Z', last_pin_date: null,
        ranked_keywords: [{ keyword: 'japandi', keyword_slug: 'japandi', rank_position: 3, guest_rank_position: null, is_displaced: false, _extra_sentinel: 'kept' }],
        _extra_sentinel: 'kept'
      }]
    }
  },
  {
    name: 'GET /api/creators/boards', url: '/p/creator-boards', schema: CREATOR_BOARDS_200_SCHEMA,
    payload: {
      success: true, sort: 'pins_desc', total: 1, page: 1, limit: 10, total_pages: 1, _extra_sentinel: 'kept',
      boards: [{
        id: 10, competitor_id: 5, board_id: '777888999', name: 'Living Room', url: '/studio/living-room/',
        pin_count: 140, follower_count: 850, section_count: 3, total_saves: 9200, total_repins: null,
        gain_24h: 12.5, last_pinned_at: null, board_created_at: '2024-01-01T00:00:00.000Z',
        is_new_board: false, board_vase: [{ name: 'Living Room' }], metadata: { privacy: 'public' }, _extra_sentinel: 'kept'
      }]
    }
  },
  {
    name: 'GET /api/pins/:pin_id/related-pins', url: '/p/pin-related', schema: PIN_RELATED_PINS_200_SCHEMA,
    payload: {
      success: true, seed_pin_id: '100000000001', engine_mode: 'seo_pure', seed_status: 'crawled',
      last_crawled_at: '2026-12-19T00:00:00.000Z', total_related_pins: 1, filtered_total: 1, fresh_30d_count: 1,
      sort: 'extracted', dir: 'desc', launch_url: '/api/pins/100000000001/related-pins/crawl', limit: 10, offset: 0,
      summary: { total_extracted: 1, fresh_30d_count: 1, linked_count: 1, linkless_count: 0, unique_domains_count: 1, tracked_count: 0, top_saves: 500, top_velocity: 9.5, _extra_sentinel: 'kept' },
      arbitrage_summary: null, live_preview: null, _extra_sentinel: 'kept',
      nodes: [{
        candidate_pin_id: '100000000008', pin_id: '100000000008', seed_pin_id: '100000000001',
        title: 'Related Lamp', ocr_text: null, image_url: '', dominant_color: '#888888', aspect_ratio: 0.67,
        save_count: 500, repin_count: null, save_rate: null, daily_save_velocity: 9.5, velocity_source: 'verified_24h',
        is_day1_baseline: false, domain: 'decor.example.com', clean_domain: 'decor.example.com',
        destination_url: 'https://decor.example.com/lamp', is_linkless: false, is_product: false, is_video: false,
        creation_method: null, creator_username: null, creator_name: null, pin_created_at: null, created_at_pinterest: null,
        age_days: 12.5, extracted_at: '2026-12-19T00:00:00.000Z', in_newborn_inbox: false, newborn_stage: null,
        has_dossier: true, is_watchlisted: false, is_tracked: true,
        tracked_campaigns: [{ folder_id: 7, name: 'Decor', _extra_sentinel: 'kept' }], _extra_sentinel: 'kept'
      }],
      related_pins: [{ candidate_pin_id: '100000000008', pin_id: '100000000008', aspect_ratio: '2:3', save_count: null, _extra_sentinel: 'kept' }],
      reverse_edges: [{ seed_pin_id: '100000000009', candidate_pin_id: '100000000001', seed_title: 'Seed', seed_save_count: null, seed_domain: null, seed_is_linkless: true, has_dossier: false, _extra_sentinel: 'kept' }]
    }
  }
];

describe('127. Wave 2 Phase 2B — Top-18 Response Schemas Zero-Stripping & Nullability Parity', () => {
  it('enforces additionalProperties: true on EVERY root, nested, and item object schema node across all 15 new schemas', () => {
    assert.equal(Object.keys(ALL_WAVE2_SCHEMAS).length, 15);
    for (const [name, schema] of Object.entries(ALL_WAVE2_SCHEMAS)) {
      assertAllObjectNodesOpen(schema, name);
    }
  });

  it('wires compiled 200 response schemas onto all 20 hot target routes during real Fastify plugin registration', async () => {
    const app = Fastify();
    const registered = new Map();
    app.addHook('onRoute', (routeOptions) => {
      const methods = Array.isArray(routeOptions.method) ? routeOptions.method : [routeOptions.method];
      for (const m of methods) {
        if (m === 'GET') registered.set(routeOptions.url, routeOptions.schema?.response || null);
      }
    });
    for (const plugin of [
      keywordsCrudRoutesPlugin, keywordsSerpRoutesPlugin, keywordsExpansionRoutesPlugin,
      foldersRoutesPlugin, newbornCandidatesRoutesPlugin, creatorsAnalyticsRoutesPlugin, creatorsBoardsRoutesPlugin
    ]) await app.register(plugin);
    registerPinRelatedRoutes(app);
    await app.ready();

    const expectedRoutes = [
      '/api/keywords/serp-compare', '/api/folders/:id/crossover', '/api/folders/:id/taxonomy',
      '/api/keywords/:keywordId/taxonomy', '/api/folders/:id/taxonomy/pins', '/api/keywords/:keywordId/taxonomy/pins',
      '/api/newborn/candidates', '/api/creators/all-pins', '/api/creators/top-urls',
      '/api/creators/boards', '/api/creators/boards/:boardId/pins', '/api/folders',
      '/api/keywords', '/api/keywords/displaced', '/api/keywords/:keywordId/displaced',
      '/api/pins/:pin_id/related-pins', '/api/search/autocomplete', '/api/folders/:id/creators',
      '/api/folders/:id/domains', '/api/folders/:id/pinned-domains'
    ];
    for (const url of expectedRoutes) {
      const respMap = registered.get(url);
      assert.ok(respMap?.[200], `Expected compiled 200 schema on GET ${url}`);
      assert.equal(respMap[200].additionalProperties, true, `GET ${url} 200 schema must be open`);
      for (const errCode of [400, 404, 429, 500, 503]) assert.ok(respMap[errCode], `Expected error schema ${errCode} on GET ${url}`);
    }
    await app.close();
  });

  it('preserves exact deepEqual parity (0 stripped keys, 0 coerced nulls, non-200 envelopes intact) via real Fastify serialization', async () => {
    const app = Fastify();
    const captured = new Map();
    app.addHook('preSerialization', async (request, _reply, payload) => { captured.set(request.url, structuredClone(payload)); return payload; });
    for (const tc of PARITY_CASES) app.get(tc.url, buildOkResponseSchema(tc.schema), async () => tc.payload);
    for (const status of [400, 404, 429, 500, 503]) {
      app.get(`/err/${status}`, buildOkResponseSchema(KEYWORDS_LIST_200_SCHEMA), async (_req, reply) => (
        reply.code(status).send({ success: false, error: `ERR_${status}`, message: `Simulated ${status}`, retry_after: status === 429 ? 60 : null, degraded: status === 503 ? true : null, _extra_sentinel: 'kept' })
      ));
    }
    for (const tc of PARITY_CASES) {
      const res = await app.inject({ method: 'GET', url: tc.url });
      assert.equal(res.statusCode, 200, `${tc.name} failed with ${res.statusCode}: ${res.payload}`);
      const wire = JSON.parse(res.payload);
      assert.deepStrictEqual(wire, JSON.parse(JSON.stringify(captured.get(tc.url))), `Serialization drift detected for ${tc.name}`);
      assert.equal(wire._extra_sentinel, 'kept', `Root _extra_sentinel stripped on ${tc.name}`);
    }
    for (const status of [400, 404, 429, 500, 503]) {
      const res = await app.inject({ method: 'GET', url: `/err/${status}` });
      assert.equal(res.statusCode, status);
      const wire = JSON.parse(res.payload);
      assert.deepStrictEqual([wire.success, wire.error, wire._extra_sentinel], [false, `ERR_${status}`, 'kept']);
    }
    await app.close();
  });

  it('casts PG16 stringified BIGINT/NUMERIC columns across all 7 mappers with zero HTTP 500s under Fastify serialization', async () => {
    const folderRow = { id: 7, workspace_id: 1, name: 'Decor' };
    const creatorsSql = createMockSql(() => [{
      folder_item_id: 1, folder_id: 7, competitor_id: 12, username: 'studio', display_name: 'Studio',
      monthly_reach: '450000', profile_views: '920000', follower_count: '12000', total_pins: '240', total_boards: '12',
      profile_status: 'active', deleted_at: null, last_synced_at: '2026-12-19T00:00:00.000Z', last_pin_at: null, website_url: null
    }]);
    const domainsSql = createMockSql(() => [{
      id: 1, folder_id: 7, domain: 'decor.example.com', notes: null, pinned_at: '2026-12-19T00:00:00.000Z',
      total_pins: '14', total_saves: '98000', avg_velocity: '6.75', ad_network: 'mediavine', age_years: '4.50'
    }]);
    const allPinsSql = createMockSql((q) => (/competitor_board_pins|direct_pins|pin_id/i.test(q) && /full_count/i.test(q) ? [{
      pin_id: '100000000099', title: 'Chair', save_count: '3400', repin_count: '210', comment_count: '19', share_count: '4',
      velocity: '8.5', daily_repin_velocity: '1.5', delta_saves_24h: '25', delta_repins_24h: '3', full_count: '1'
    }] : []));
    const [folderCreators, pinnedDomains, allPinsData] = await Promise.all([
      listFolderCreators(creatorsSql, 7, { workspaceId: 1, verifiedFolder: folderRow }),
      listFolderPinnedDomains(domainsSql, 7, { workspaceId: 1, verifiedFolder: folderRow }),
      listCompetitorAccountPins(allPinsSql, 12, { workspaceId: 1, prefetchedProfile: { id: 12, username: 'studio', website_url: '', metadata: {}, has_full_sweep: true } })
    ]);
    const pgCases = [
      ['/pg/kw', KEYWORDS_LIST_200_SCHEMA, { success: true, keywords: [sanitizeKeywordSummaryRow({ id: 1, keyword: 'oak', search_volume: '25000', target_pin_count: 25 })] }, (w) => assert.strictEqual(w.keywords[0].search_volume, 25000)],
      ['/pg/serp', KEYWORD_SERP_COMPARE_200_SCHEMA, { success: true, current_pins: [sanitizeSerpReadRow({ pin_id: '100000000001', save_count: '1200', repin_count: '340', delta_saves_24h: '45', delta_repins_24h: '12', daily_save_velocity: '14.5', calculated_daily_velocity: '14.5' })] }, (w) => assert.deepStrictEqual([w.current_pins[0].save_count, w.current_pins[0].delta_saves_24h], [1200, 45])],
      ['/pg/disp', KEYWORD_DISPLACED_200_SCHEMA, { success: true, pins: [formatDisplacedPinRow({ pin_id: '100000000002', save_count: '800', delta_saves_24h: '20', delta_repins_24h: '5', daily_repin_velocity: '2.5', calculated_daily_velocity: '7.25', vacuum_opportunity_score: '66.5' })] }, (w) => assert.deepStrictEqual([w.pins[0].delta_saves_24h, w.pins[0].calculated_daily_velocity], [20, 7.25])],
      ['/pg/cr', FOLDER_CREATORS_200_SCHEMA, { success: true, folder_id: 7, creators: folderCreators }, (w) => assert.deepStrictEqual([w.creators[0].monthly_reach, w.creators[0].profile_views], [450000, 920000])],
      ['/pg/dom', FOLDER_PINNED_DOMAINS_200_SCHEMA, { success: true, folder_id: 7, domains: pinnedDomains, pinned_domains: pinnedDomains }, (w) => assert.deepStrictEqual([w.domains[0].total_saves, w.domains[0].age_years], [98000, 4.5])],
      ['/pg/nb', NEWBORN_CANDIDATES_200_SCHEMA, { success: true, candidates: [enrichCandidateRow({ pin_id: '100000000003', save_count: '520', repin_count: '180', golden_score: '84.25', age_days: '3.5', metadata: {} })] }, (w) => assert.deepStrictEqual([w.candidates[0].save_count, w.candidates[0].golden_score], [520, 84.25])],
      ['/pg/all', CREATOR_ALL_PINS_200_SCHEMA, { success: true, ...allPinsData }, (w) => assert.deepStrictEqual([w.pins[0].save_count, w.pins[0].comment_count], [3400, 19])]
    ];
    const app = Fastify();
    for (const [url, schema, payload] of pgCases) app.get(url, buildOkResponseSchema(schema), async () => payload);
    for (const [url, , , check] of pgCases) {
      const res = await app.inject({ method: 'GET', url });
      assert.equal(res.statusCode, 200, `${url} returned ${res.statusCode}: ${res.payload}`);
      check(JSON.parse(res.payload));
    }
    await app.close();
  });
});

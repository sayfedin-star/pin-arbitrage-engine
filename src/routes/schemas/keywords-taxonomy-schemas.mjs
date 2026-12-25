/**
 * src/routes/schemas/keywords-taxonomy-schemas.mjs
 *
 * Layer-5a `fast-json-stringify` JSON Response Schemas for Keywords, SERP Compare,
 * Displaced Vault, Scoped Taxonomy (Campaign & Keyword), Taxonomy Pins & Autocomplete.
 * Every object and nested object sets `additionalProperties: true` and uses nullable
 * union types so `null` is never coerced and unknown dynamic fields are never stripped.
 */

import {
  BOOL,
  NULLABLE_STR,
  NULLABLE_NUM,
  NULLABLE_INT,
  NULLABLE_BOOL,
  NULLABLE_STR_ARRAY,
  FLEX_OBJ,
  FLEX_OBJ_ARRAY,
  propsOf,
  openObject,
  openArrayOf
} from './shared-primitives.mjs';

const FLEX_MIXED_ARRAY = {
  type: ['array', 'null'],
  items: { type: ['string', 'object', 'null'], additionalProperties: true }
};

const NULLABLE_NUM_ARRAY = {
  type: ['array', 'null'],
  items: NULLABLE_NUM
};

const SERP_PIN_ITEM_PROPS = {
  keyword_id: NULLABLE_INT,
  ...propsOf(NULLABLE_STR, [
    'pin_id', 'image_signature', 'vault_kind', 'title', 'description', 'alt_text',
    'seo_alt_text', 'seo_title', 'domain', 'clean_domain', 'destination_url',
    'image_url', 'creator_username', 'board_name', 'dominant_color', 'creation_method',
    'serp_presence', 'displaced_origin', 'pin_status', 'deleted_status', 'deleted_at',
    'created_at_pinterest', 'first_seen_at', 'displaced_date', 'last_scraped_at',
    'crawled_at', 'guest_first_seen_at', 'guest_last_seen_at', 'auth_last_seen_at',
    'created_at'
  ]),
  ...propsOf(NULLABLE_INT, [
    'rank_position', 'prev_rank_position', 'guest_rank_position', 'prev_guest_rank_position',
    'last_known_rank', 'last_known_guest_rank', 'rank_movement', 'guest_rank_movement',
    'guest_seen_count', 'comment_count', 'current_comments', 'share_count', 'current_shares'
  ]),
  ...propsOf(NULLABLE_NUM, [
    'save_count', 'current_saves', 'repin_count', 'current_repins',
    'daily_save_velocity', 'calculated_daily_velocity', 'daily_repin_velocity',
    'delta_saves_24h', 'delta_repins_24h', 'vacuum_opportunity_score', 'pin_age_days'
  ]),
  ...propsOf(NULLABLE_BOOL, [
    'is_displaced', 'is_unresolved_guest', 'is_day1_blocked', 'is_product',
    'is_video', 'is_linkless', 'is_deleted', 'has_domain_dossier'
  ]),
  annotations: FLEX_MIXED_ARRAY,
  visual_annotations: FLEX_MIXED_ARRAY,
  metadata: FLEX_OBJ
};

const TUPLE_ROW_PROPS = {
  ...propsOf(NULLABLE_STR, ['key', 'label', 'anchor_volume_source', 'anchor_volume_label', 'branch']),
  slugs: NULLABLE_STR_ARRAY,
  ...propsOf(NULLABLE_INT, ['tuple_size', 'pin_count', 'tombstoned_count', 'domain_count', 'kw_count']),
  ...propsOf(NULLABLE_NUM, [
    'share_pct', 'daily_save_velocity', 'velocity_avg',
    'total_saves', 'avg_saves', 'lift', 'anchor_volume'
  ]),
  is_standalone: NULLABLE_BOOL
};

const TAXONOMY_TAB_PAGINATION_SCHEMA = openObject({
  ...propsOf(NULLABLE_INT, ['total', 'page', 'limit', 'total_pages']),
  sort: NULLABLE_STR
}, { nullable: true });

export const KEYWORDS_LIST_200_SCHEMA = openObject({
  success: BOOL,
  ...propsOf(NULLABLE_INT, ['total', 'active_count', 'paused_count', 'limit', 'offset', 'page', 'total_pages']),
  has_more: NULLABLE_BOOL,
  source: NULLABLE_STR,
  keywords: openArrayOf({
    id: NULLABLE_INT,
    ...propsOf(NULLABLE_STR, [
      'keyword', 'canonical_keyword', 'category', 'interest_id', 'taxonomy_checked_at',
      'last_crawled_at', 'last_auth_crawled_at', 'last_guest_crawled_at', 'last_crawl_status',
      'top_pin_id', 'top_pin_title', 'top_pin_image', 'created_at', 'updated_at'
    ]),
    search_volume: NULLABLE_NUM,
    ...propsOf(NULLABLE_INT, [
      'target_pin_count', 'active_pins_count', 'displaced_pins_count',
      'snapshots_count', 'total_pins_count'
    ]),
    is_active: NULLABLE_BOOL,
    seo_breadcrumbs: FLEX_MIXED_ARRAY,
    tags: FLEX_MIXED_ARRAY,
    popular_pins: FLEX_OBJ_ARRAY,
    folders: openArrayOf({
      id: NULLABLE_INT,
      ...propsOf(NULLABLE_STR, ['name', 'color'])
    }, { nullable: true }),
    metadata: FLEX_OBJ
  }, { nullable: true })
});

export const KEYWORD_SERP_COMPARE_200_SCHEMA = openObject({
  success: BOOL,
  ...propsOf(NULLABLE_STR, ['status', 'snapshot_date', 'taxonomy_updated_at']),
  has_history: NULLABLE_BOOL,
  keyword: openObject({
    id: NULLABLE_INT,
    ...propsOf(NULLABLE_STR, [
      'keyword', 'canonical_keyword', 'category', 'interest_id', 'taxonomy_checked_at',
      'taxonomy_status', 'last_crawled_at', 'last_auth_crawled_at', 'last_guest_crawled_at',
      'last_crawl_status', 'top_pin_id', 'top_pin_title', 'top_pin_image', 'updated_at'
    ]),
    search_volume: NULLABLE_NUM,
    target_pin_count: NULLABLE_INT,
    is_active: NULLABLE_BOOL,
    seo_breadcrumbs: FLEX_MIXED_ARRAY,
    taxonomy_chain: FLEX_MIXED_ARRAY,
    popular_pins: FLEX_OBJ_ARRAY,
    metadata: FLEX_OBJ
  }, { nullable: true }),
  taxonomy_chain: FLEX_MIXED_ARRAY,
  current_pins: openArrayOf(SERP_PIN_ITEM_PROPS, { nullable: true }),
  dropped_out_pins: openArrayOf(SERP_PIN_ITEM_PROPS, { nullable: true }),
  ...propsOf(FLEX_OBJ_ARRAY, [
    'unresolved_guest_pins', 'promoted_pins', 'newborn_pins',
    'popular_pins', 'expansions', 'core_anchors', 'guides'
  ]),
  ...propsOf(NULLABLE_INT, [
    'promoted_count', 'newborn_count', 'total_displaced_count',
    'total_catalog_pins_count', 'displaced_unresolved_total'
  ]),
  newborn_stage_counts: openObject(propsOf(NULLABLE_INT, ['discovered', 'watchlist', 'promoted', 'discarded']), { nullable: true }),
  dual_serp_stats: openObject(propsOf(NULLABLE_INT, [
    'dual_count', 'auth_only_count', 'guest_only_count', 'auth_total',
    'guest_resolved_total', 'guest_unresolved_total',
    'promoted_active_count', 'promoted_total_count'
  ]), { nullable: true }),
  intelligence: FLEX_OBJ,
  velocity_chart: openObject({
    points: NULLABLE_NUM_ARRAY,
    ...propsOf(NULLABLE_INT, ['explosive', 'trending', 'steady', 'stagnant'])
  }, { nullable: true }),
  stats: openObject(propsOf(NULLABLE_INT, ['total', 'climbed', 'dropped', 'stable', 'new_entries', 'dropped_out']), { nullable: true })
});

export const KEYWORD_DISPLACED_200_SCHEMA = openObject({
  success: BOOL,
  keyword_id: NULLABLE_INT,
  filter: NULLABLE_STR,
  ...propsOf(NULLABLE_INT, [
    'total', 'all_total', 'resolved_total', 'unresolved_total',
    'displaced_unresolved_total', 'limit', 'offset', 'page', 'total_pages'
  ]),
  pins: openArrayOf(SERP_PIN_ITEM_PROPS, { nullable: true })
});

export const SCOPED_TAXONOMY_200_SCHEMA = openObject({
  success: BOOL,
  ...propsOf(NULLABLE_INT, ['folder_id', 'keyword_id', 'workspace_id']),
  ...propsOf(NULLABLE_STR, ['surface', 'include_related_source', 'last_updated_at']),
  include_related: NULLABLE_BOOL,
  ...propsOf(FLEX_OBJ, ['surface_counts', 'summary', 'telemetry']),
  category_capsules: openArrayOf({
    ...propsOf(NULLABLE_STR, ['path', 'name', 'kind']),
    ...propsOf(NULLABLE_INT, ['term_count', 'pin_count']),
    ...propsOf(NULLABLE_NUM, ['share_pct', 'velocity_sum'])
  }, { nullable: true }),
  tabs: openObject({
    hierarchy_tree: openObject({
      roots: FLEX_OBJ_ARRAY,
      standalone: FLEX_OBJ
    }, { nullable: true }),
    top_interests: openArrayOf({
      ...propsOf(NULLABLE_STR, ['slug', 'label', 'track_term', 'branch', 'freshness', 'match_mode']),
      ...propsOf(NULLABLE_INT, ['pin_count', 'tombstoned_count']),
      ...propsOf(NULLABLE_NUM, ['search_volume', 'share_pct', 'daily_save_velocity']),
      ...propsOf(NULLABLE_BOOL, ['is_standalone', 'is_tracked'])
    }, { nullable: true }),
    pairs_triplets: openObject({
      active_mode: NULLABLE_STR,
      pairs: openArrayOf(TUPLE_ROW_PROPS, { nullable: true }),
      triplets: openArrayOf(TUPLE_ROW_PROPS, { nullable: true }),
      ...propsOf(NULLABLE_INT, [
        'pairs_total', 'pairs_page', 'pairs_limit', 'pairs_total_pages',
        'triplets_total', 'triplets_page', 'triplets_limit', 'triplets_total_pages'
      ])
    }, { nullable: true }),
    pagination: openObject({
      top_interests: TAXONOMY_TAB_PAGINATION_SCHEMA,
      pairs: TAXONOMY_TAB_PAGINATION_SCHEMA,
      triplets: TAXONOMY_TAB_PAGINATION_SCHEMA
    }, { nullable: true })
  }, { nullable: true })
});

export const SCOPED_TAXONOMY_PINS_200_SCHEMA = openObject({
  success: BOOL,
  ...propsOf(NULLABLE_INT, ['folder_id', 'keyword_id', 'workspace_id', 'total', 'page', 'limit', 'offset', 'total_pages']),
  ...propsOf(NULLABLE_STR, ['surface', 'tree', 'mode', 'sort']),
  include_related: NULLABLE_BOOL,
  tags: NULLABLE_STR_ARRAY,
  pins: openArrayOf({
    ...propsOf(NULLABLE_STR, [
      'pin_id', 'title', 'image_url', 'domain', 'clean_domain', 'destination_url',
      'creator_username', 'board_name', 'dominant_color', 'created_at_pinterest', 'deleted_status',
      'image_signature', 'deleted_at', 'last_scraped_at', 'last_synced_at', 'creation_method',
      'displaced_origin', 'surface_badge', 'internal_pin_href'
    ]),
    ...propsOf(NULLABLE_NUM, ['save_count', 'repin_count', 'daily_save_velocity', 'delta_saves_24h', 'pin_age_days', 'age_days']),
    ...propsOf(NULLABLE_INT, ['rank_position', 'guest_rank_position', 'displaced_rank', 'last_known_rank', 'last_known_guest_rank']),
    ...propsOf(NULLABLE_BOOL, ['is_linkless', 'is_video', 'is_product', 'is_deleted', 'is_tracked', 'is_day1_blocked', 'is_tombstoned', 'has_dossier']),
    visual_annotations: FLEX_MIXED_ARRAY,
    matching_tags: NULLABLE_STR_ARRAY,
    surfaces: NULLABLE_STR_ARRAY
  }, { nullable: true })
});

export const SEARCH_AUTOCOMPLETE_200_SCHEMA = openObject({
  success: BOOL,
  ...propsOf(NULLABLE_STR, ['source', 'query']),
  ...propsOf(NULLABLE_INT, ['min_chars_required', 'took_ms']),
  degraded: NULLABLE_BOOL,
  results: FLEX_OBJ_ARRAY,
  counts: openObject(propsOf(NULLABLE_INT, ['keywords', 'creators', 'folders', 'domains', 'pins', 'total']), { nullable: true }),
  entities: openObject({
    keywords: openArrayOf({
      id: NULLABLE_INT,
      ...propsOf(NULLABLE_STR, ['type', 'label', 'keyword', 'slug', 'category', 'url']),
      is_active: NULLABLE_BOOL,
      active_pin_count: NULLABLE_INT,
      search_volume: NULLABLE_NUM
    }, { nullable: true }),
    creators: openArrayOf({
      id: NULLABLE_INT,
      ...propsOf(NULLABLE_STR, ['type', 'username', 'display_name', 'avatar_url', 'url']),
      monthly_reach: NULLABLE_NUM,
      ...propsOf(NULLABLE_INT, ['follower_count', 'total_pins'])
    }, { nullable: true }),
    folders: openArrayOf({
      id: NULLABLE_INT,
      ...propsOf(NULLABLE_STR, ['type', 'name', 'description', 'color', 'icon', 'url']),
      keyword_count: NULLABLE_INT
    }, { nullable: true }),
    domains: openArrayOf({
      ...propsOf(NULLABLE_STR, ['type', 'domain', 'ad_network', 'url']),
      ...propsOf(NULLABLE_INT, ['total_pins', 'active_serp_pins']),
      ...propsOf(NULLABLE_NUM, ['total_saves', 'avg_velocity', 'age_years'])
    }, { nullable: true }),
    pins: openArrayOf({
      ...propsOf(NULLABLE_STR, ['type', 'pin_id', 'title', 'domain', 'image_url', 'creator_username', 'deleted_status', 'url']),
      ...propsOf(NULLABLE_NUM, ['save_count', 'daily_save_velocity']),
      is_deleted: NULLABLE_BOOL
    }, { nullable: true })
  }, { nullable: true })
});

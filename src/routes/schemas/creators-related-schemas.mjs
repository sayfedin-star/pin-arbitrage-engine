/**
 * src/routes/schemas/creators-related-schemas.mjs
 *
 * Layer-5a `fast-json-stringify` JSON Response Schemas for Creator All-Pins,
 * Creator Board Pins, Creator Top URLs, Creator Boards & Pin Related Pins.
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

const NULLABLE_ID = { type: ['integer', 'string', 'null'] };
const NULLABLE_NUM_OR_STR = { type: ['number', 'string', 'null'] };
const FLEX_MIXED_ARRAY = {
  type: ['array', 'null'],
  items: { type: ['string', 'object', 'null'], additionalProperties: true }
};

const RELATED_PIN_NODE_PROPS = {
  ...propsOf(NULLABLE_STR, [
    'candidate_pin_id', 'pin_id', 'seed_pin_id', 'title', 'ocr_text',
    'image_url', 'dominant_color', 'velocity_source', 'domain', 'clean_domain',
    'destination_url', 'creation_method', 'creator_username', 'creator_name',
    'pin_created_at', 'created_at_pinterest', 'extracted_at', 'newborn_stage'
  ]),
  aspect_ratio: NULLABLE_NUM_OR_STR,
  ...propsOf(NULLABLE_NUM, [
    'save_count', 'repin_count', 'save_rate', 'daily_save_velocity', 'age_days'
  ]),
  ...propsOf(NULLABLE_BOOL, [
    'is_day1_baseline', 'is_linkless', 'is_product', 'is_video',
    'in_newborn_inbox', 'has_dossier', 'is_watchlisted', 'is_tracked'
  ]),
  tracked_campaigns: openArrayOf({
    folder_id: NULLABLE_INT,
    name: NULLABLE_STR
  }, { nullable: true })
};

export const CREATORS_LIST_200_SCHEMA = openObject({
  success: BOOL,
  workspace_id: NULLABLE_INT,
  workspace_scoped: NULLABLE_BOOL,
  ...propsOf(NULLABLE_INT, ['total', 'limit', 'offset']),
  has_more: NULLABLE_BOOL,
  overview: openObject({
    ...propsOf(NULLABLE_INT, ['tracked_profiles', 'total_scoped_creators', 'active_count', 'paused_count']),
    ...propsOf(NULLABLE_NUM, ['total_audience', 'total_impressions', 'avg_monthly_views', 'combined_reach', 'pins_tracked']),
    top_competitor: openObject({
      handle: NULLABLE_STR,
      reach: NULLABLE_STR
    }, { nullable: true })
  }, { nullable: true }),
  competitors: FLEX_OBJ_ARRAY
});

export const CREATOR_ALL_PINS_200_SCHEMA = openObject({
  success: BOOL,
  board_id: NULLABLE_ID,
  ...propsOf(NULLABLE_INT, [
    'total', 'scope_total', 'catalog_total', 'external_pins_total',
    'curator_pins_total', 'ecosystem_catalog_total', 'qualified_total',
    'ranked_total', 'active_serp_total', 'vault_serp_total', 'high_velocity_total',
    'page', 'limit', 'offset', 'total_pages'
  ]),
  ...propsOf(NULLABLE_BOOL, ['has_more', 'include_curators']),
  ...propsOf(NULLABLE_STR, ['primary_domain', 'scope']),
  verified_domains: NULLABLE_STR_ARRAY,
  board_kpis: openObject({
    ...propsOf(NULLABLE_INT, ['total_pins', 'indexed_pins', 'winning_pins_count', 'product_pins_count']),
    total_saves: NULLABLE_NUM
  }, { nullable: true }),
  boards: openArrayOf({
    board_id: NULLABLE_ID,
    board_name: NULLABLE_STR,
    pin_count: NULLABLE_INT
  }, { nullable: true }),
  pins: openArrayOf({
    board_id: NULLABLE_ID,
    ...propsOf(NULLABLE_STR, [
      'pin_id', 'title', 'description', 'alt_text', 'board_name', 'board_slug',
      'image_url', 'destination_url', 'clean_domain', 'domain', 'dominant_color',
      'active_keyword', 'active_keyword_slug', 'attribution_source',
      'curator_username', 'creator_username', 'stage', 'pin_status',
      'deleted_at', 'deleted_status', 'created_at_pinterest', 'first_seen_at',
      'creation_method'
    ]),
    ...propsOf(NULLABLE_NUM, [
      'save_count', 'saves', 'repin_count', 'repins', 'comment_count', 'comments',
      'share_count', 'velocity', 'daily_save_velocity', 'daily_repin_velocity',
      'delta_saves_24h', 'delta_repins_24h', 'age_days'
    ]),
    ...propsOf(NULLABLE_BOOL, [
      'is_linkless', 'is_product', 'is_video', 'is_qualified', 'is_ranked',
      'is_active_serp', 'is_vault_serp', 'is_tracked', 'is_deleted', 'is_removed_404'
    ]),
    annotations: FLEX_MIXED_ARRAY,
    visual_annotations: FLEX_MIXED_ARRAY
  }, { nullable: true })
});

export const CREATOR_TOP_URLS_200_SCHEMA = openObject({
  success: BOOL,
  ...propsOf(NULLABLE_INT, ['total', 'page', 'limit', 'total_pages']),
  ...propsOf(NULLABLE_STR, ['primary_domain', 'scope']),
  verified_domains: NULLABLE_STR_ARRAY,
  include_curators: NULLABLE_BOOL,
  urls: openArrayOf({
    ...propsOf(NULLABLE_STR, [
      'clean_slug', 'sample_url', 'top_pin_image', 'domain',
      'pin_age_label', 'first_pin_date', 'last_pin_date'
    ]),
    ...propsOf(NULLABLE_INT, [
      'pin_count', 'official_pin_count', 'curator_pin_count',
      'avg_saves', 'latest_pin_age_days', 'age_span_days'
    ]),
    ...propsOf(NULLABLE_NUM, ['total_saves', 'total_repins', 'velocity_24h']),
    ...propsOf(NULLABLE_BOOL, ['is_domain_watchlisted', 'has_domain_dossier', 'is_product', 'is_affiliate']),
    ranked_keywords: openArrayOf({
      ...propsOf(NULLABLE_STR, ['keyword', 'keyword_slug', 'displaced_origin']),
      ...propsOf(NULLABLE_INT, ['rank_position', 'guest_rank_position', 'last_known_rank', 'last_known_guest_rank']),
      is_displaced: NULLABLE_BOOL
    }, { nullable: true })
  }, { nullable: true })
});

export const CREATOR_BOARDS_200_SCHEMA = openObject({
  success: BOOL,
  sort: NULLABLE_STR,
  ...propsOf(NULLABLE_INT, ['total', 'page', 'limit', 'total_pages']),
  boards: openArrayOf({
    board_id: NULLABLE_ID,
    ...propsOf(NULLABLE_INT, [
      'id', 'competitor_id', 'pin_count', 'indexed_pin_count', 'follower_count',
      'section_count', 'prev_pin_count', 'pin_count_delta', 'follower_count_delta',
      'section_count_delta', 'saves_gain_last_sweep', 'repins_gain_last_sweep',
      'pins_gain_last_sweep', 'board_age_days'
    ]),
    ...propsOf(NULLABLE_NUM, ['total_saves', 'total_repins', 'gain_24h']),
    ...propsOf(NULLABLE_STR, [
      'name', 'url', 'slug', 'description', 'image_cover_url',
      'prev_last_pinned_at', 'first_indexed_at', 'last_metadata_synced_at',
      'last_swept_at', 'last_pinned_at', 'board_created_at', 'created_at', 'updated_at'
    ]),
    ...propsOf(NULLABLE_BOOL, ['is_new_board', 'is_collaborative', 'is_group_board']),
    board_vase: FLEX_OBJ_ARRAY,
    metadata: FLEX_OBJ
  }, { nullable: true })
});

export const PIN_RELATED_PINS_200_SCHEMA = openObject({
  success: BOOL,
  ...propsOf(NULLABLE_STR, [
    'seed_pin_id', 'engine_mode', 'seed_status', 'last_crawled_at',
    'launch_url', 'sort', 'dir'
  ]),
  ...propsOf(NULLABLE_INT, [
    'total_related_pins', 'filtered_total', 'fresh_30d_count', 'limit', 'offset'
  ]),
  summary: openObject({
    ...propsOf(NULLABLE_INT, [
      'total_extracted', 'fresh_30d_count', 'linked_count',
      'linkless_count', 'unique_domains_count', 'tracked_count'
    ]),
    ...propsOf(NULLABLE_NUM, ['top_saves', 'top_velocity'])
  }, { nullable: true }),
  ...propsOf(FLEX_OBJ, ['arbitrage_summary', 'live_preview']),
  nodes: openArrayOf(RELATED_PIN_NODE_PROPS, { nullable: true }),
  related_pins: openArrayOf(RELATED_PIN_NODE_PROPS, { nullable: true }),
  reverse_edges: openArrayOf({
    ...propsOf(NULLABLE_STR, [
      'seed_pin_id', 'candidate_pin_id', 'seed_title', 'seed_image_url',
      'seed_dominant_color', 'seed_domain', 'ocr_text', 'extracted_at'
    ]),
    seed_save_count: NULLABLE_NUM,
    ...propsOf(NULLABLE_BOOL, ['seed_is_linkless', 'has_dossier'])
  }, { nullable: true })
});

/**
 * src/routes/schemas/pin-dossier-schema.mjs
 *
 * Layer-5a `fast-json-stringify` JSON Response Schema for `GET /api/pins/:pin_id`.
 * Every object and nested object sets `additionalProperties: true`
 * and uses nullable union types for optional/nullable DB columns.
 */

import {
  BOOL,
  STR,
  INT,
  NULLABLE_STR,
  NULLABLE_NUM,
  NULLABLE_INT,
  STR_ARRAY,
  FLEX_OBJ,
  OPEN_OBJ_ARRAY,
  propsOf,
  openObject,
  openArrayOf
} from './shared-primitives.mjs';

const SHARED_OWNER_ACTOR_PROPS = {
  username: NULLABLE_STR,
  follower_count: NULLABLE_INT,
  ...propsOf(BOOL, ['is_verified_merchant', 'is_tracked_in_workspace', 'is_tracked', 'is_personal_account', 'is_removed_404']),
  removed_at: NULLABLE_STR
};

const OFFICIAL_DOMAIN_OWNER_SCHEMA = openObject({
  ...SHARED_OWNER_ACTOR_PROPS,
  full_name: NULLABLE_STR
}, { nullable: true });

const ORIGIN_CREATOR_SCHEMA = openObject({
  ...SHARED_OWNER_ACTOR_PROPS,
  ...propsOf(NULLABLE_STR, ['display_name', 'profile_url', 'avatar_url'])
}, { nullable: true });

export const PIN_DOSSIER_200_SCHEMA = openObject({
  success: BOOL,
  pin_id: STR,
  focused_keyword_id: NULLABLE_INT,
  watchlist: openObject({
    is_watchlisted: BOOL,
    item_id: NULLABLE_INT
  }),
  creative: openObject({
    ...propsOf(NULLABLE_STR, [
      'title', 'description', 'alt_text', 'destination_url', 'tracked_link',
      'clean_domain', 'domain_display', 'image_url', 'dominant_color',
      'deep_dna_checked_at', 'empty_annotation_retried_at', 'created_at_pinterest',
      'first_discovered_at', 'first_discovered_pillar', 'last_scraped_at',
      'creation_method', 'upload_provenance', 'image_signature', 'canonical_pin_id',
      'root_pin_id', 'deleted_status', 'deleted_at', 'pinner_username',
      'origin_creator_username', 'board_id', 'board_name', 'board_url',
      'board_order_modified_at'
    ]),
    ...propsOf(BOOL, [
      'is_linkless', 'is_repin', 'is_canonical_root', 'canonical_has_dossier',
      'root_age_verified', 'is_hydrated', 'is_video', 'is_idea_pin', 'is_product',
      'is_carousel', 'has_ai_disclosure', 'is_deleted', 'is_day1_baseline'
    ]),
    ...propsOf(FLEX_OBJ, ['image_dimensions', 'reactions']),
    visual_annotations: STR_ARRAY,
    visual_annotations_detailed: OPEN_OBJ_ARRAY,
    ...propsOf(NULLABLE_INT, ['board_pin_count', 'comment_count', 'share_count', 'reaction_count']),
    ...propsOf(NULLABLE_NUM, [
      'save_count', 'repin_count', 'url_global_saves', 'daily_save_velocity',
      'daily_repin_velocity', 'delta_saves_24h', 'delta_repins_24h',
      'gains_5d', 'gains_7d', 'gains_10d', 'gains_15d'
    ])
  }),
  seo: openObject({
    is_indexed_google: BOOL,
    ...propsOf(NULLABLE_STR, ['noindex_reason', 'canonical_url', 'seo_title', 'seo_description']),
    category_breadcrumbs: { type: 'array', items: { type: ['string', 'object', 'null'], additionalProperties: true } },
    dominant_category_trees: openArrayOf({
      root: STR,
      path: STR_ARRAY,
      path_text: STR,
      matched_annotations: STR_ARRAY,
      hit_count: INT,
      max_search_volume: NULLABLE_NUM
    }),
    pin_category_rows: OPEN_OBJ_ARRAY,
    related_interests: { type: 'array' },
    visual_objects: { type: 'array' }
  }),
  creator_summary: openObject({
    ...propsOf(NULLABLE_INT, [
      'competitor_id', 'follower_count', 'following_count', 'total_pins', 'total_boards',
      'workspace_held_pins', 'workspace_tracked_pins', 'delta_followers_24h',
      'delta_pins_24h', 'delta_boards_24h'
    ]),
    ...propsOf(NULLABLE_STR, [
      'username', 'display_name', 'profile_url', 'avatar_url', 'website_url',
      'website_domain', 'bio', 'saved_by_username', 'origin_creator_username',
      'removed_at', 'watchlist_status', 'last_synced_at'
    ]),
    ...propsOf(BOOL, [
      'is_verified_merchant', 'is_owned', 'saved_by_is_personal', 'saved_by_is_tracked',
      'has_distinct_origin_creator', 'has_distinct_official_domain_owner',
      'is_removed_404', 'is_watchlisted', 'is_paused', 'is_creator_tracked_pin'
    ]),
    origin_creator: ORIGIN_CREATOR_SCHEMA,
    official_domain_owner: OFFICIAL_DOMAIN_OWNER_SCHEMA,
    ...propsOf(NULLABLE_NUM, [
      'total_audience', 'impressions', 'delta_reach_24h', 'delta_views_24h',
      'pin_saves_velocity_24h', 'pin_saves_gained_24h'
    ])
  }),
  domain_summary: openObject({
    ...propsOf(BOOL, [
      'is_linkless', 'is_shared_host', 'is_watchlisted', 'has_domain_dossier',
      'saved_by_is_personal', 'saved_by_is_tracked', 'has_distinct_official_domain_owner'
    ]),
    ...propsOf(NULLABLE_STR, ['clean_domain', 'display_label', 'saved_by_username', 'refreshed_at']),
    official_domain_owner: OFFICIAL_DOMAIN_OWNER_SCHEMA,
    ...propsOf(NULLABLE_INT, ['total_pins', 'active_serp_pins', 'catalog_only_pins']),
    ...propsOf(NULLABLE_NUM, ['daily_saves_velocity', 'avg_velocity']),
    facts: FLEX_OBJ
  }),
  dual_serp: openObject({
    highest_rank: NULLABLE_INT,
    ...propsOf(INT, ['active_count', 'displaced_count']),
    ranking_keywords: OPEN_OBJ_ARRAY
  }),
  trajectory: openObject({
    order: STR,
    is_day1_baseline: BOOL,
    anchor_date: NULLABLE_STR,
    daily_rows: OPEN_OBJ_ARRAY
  }),
  related_pins: openObject({
    ...propsOf(NULLABLE_STR, ['seed_status', 'last_crawled_at', 'launch_url']),
    total_related_pins: INT,
    ...propsOf(NULLABLE_INT, ['filtered_total', 'fresh_30d_count']),
    ...propsOf(FLEX_OBJ, ['summary', 'arbitrage_summary']),
    ...propsOf(OPEN_OBJ_ARRAY, ['nodes', 'reverse_edges'])
  }),
  campaigns: OPEN_OBJ_ARRAY,
  newborn_context: FLEX_OBJ
});

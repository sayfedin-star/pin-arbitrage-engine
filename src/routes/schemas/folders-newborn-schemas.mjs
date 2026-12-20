/**
 * src/routes/schemas/folders-newborn-schemas.mjs
 *
 * Layer-5a `fast-json-stringify` JSON Response Schemas for Folders List,
 * Campaign Crossover, Folder Creators, Folder Pinned Domains & Newborn Candidates.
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
  NULLABLE_INT_ARRAY,
  FLEX_OBJ,
  FLEX_OBJ_ARRAY,
  propsOf,
  openObject,
  openArrayOf
} from './shared-primitives.mjs';

const NULLABLE_ID = { type: ['integer', 'string', 'null'] };
const FLEX_MIXED_ARRAY = {
  type: ['array', 'null'],
  items: { type: ['string', 'object', 'null'], additionalProperties: true }
};

const FOLDER_ITEM_PROPS = {
  id: NULLABLE_INT,
  ...propsOf(NULLABLE_INT, [
    'workspace_id', 'source_cluster_id', 'serp_top_n', 'effective_serp_top_n',
    'newborn_cadence_days', 'effective_newborn_cadence_days', 'taxonomy_refresh_days',
    'effective_taxonomy_refresh_days', 'taxonomy_terms_count', 'keyword_count',
    'item_count', 'creator_count', 'discovered_creator_count', 'pinned_domain_count',
    'domain_count', 'pin_count', 'unique_pins_count', 'total_unique_pins',
    'active_pins_count', 'vault_pins_count', 'newborn_inbox_count',
    'promoted_ads_count', 'pin_graph_seeds_count'
  ]),
  header_counts: openObject(propsOf(NULLABLE_INT, [
    'unique_pins_count', 'promoted_ads_count', 'keyword_count', 'taxonomy_terms_count',
    'discovered_creator_count', 'domain_count', 'pinned_domain_count',
    'newborn_inbox_count', 'pin_graph_seeds_count'
  ]), { nullable: true }),
  ...propsOf(NULLABLE_STR, [
    'name', 'description', 'color', 'icon', 'project_id',
    'newborn_last_hunted_at', 'newborn_next_hunt_at', 'taxonomy_last_synced_at',
    'created_at', 'updated_at'
  ]),
  ...propsOf(NULLABLE_BOOL, [
    'serp_crawl_enabled', 'newborn_crawl_enabled', 'auto_track_serp_creators',
    'velocity_tracking_enabled', 'taxonomy_scope_include_related',
    'effective_taxonomy_scope_include_related'
  ]),
  keywords_preview: FLEX_OBJ_ARRAY,
  ...propsOf(FLEX_OBJ, ['pin_graph_rules', 'metadata'])
};

const FOLDER_ITEM_SCHEMA = openObject(FOLDER_ITEM_PROPS, { nullable: true });

const FOLDER_PAGINATION_SCHEMA = openObject({
  ...propsOf(NULLABLE_INT, ['page', 'limit', 'offset', 'total', 'total_pages']),
  has_more: NULLABLE_BOOL
}, { nullable: true });

const FOLDER_PINNED_DOMAIN_ITEM_PROPS = {
  id: NULLABLE_INT,
  folder_id: NULLABLE_INT,
  ...propsOf(NULLABLE_STR, ['domain', 'notes', 'ad_network', 'created_at', 'pinned_at']),
  ...propsOf(NULLABLE_INT, ['total_pins', 'active_serp_pins']),
  ...propsOf(NULLABLE_NUM, ['total_saves', 'daily_saves_velocity', 'age_years']),
  ...propsOf(NULLABLE_BOOL, ['has_domain_dossier', 'is_watchlisted'])
};

export const FOLDERS_LIST_200_SCHEMA = openObject({
  success: BOOL,
  workspace_id: NULLABLE_INT,
  folder: FOLDER_ITEM_SCHEMA,
  folders: openArrayOf(FOLDER_ITEM_PROPS, { nullable: true })
});

export const FOLDER_CROSSOVER_200_SCHEMA = openObject({
  success: BOOL,
  crossover: openObject({
    _crossover_schema_v: NULLABLE_INT,
    ...propsOf(NULLABLE_BOOL, ['degraded', 'cooldown_cached', 'has_super_pins']),
    window: NULLABLE_STR,
    folder: FOLDER_ITEM_SCHEMA,
    summary: openObject({
      ...propsOf(NULLABLE_INT, [
        'total_keywords', 'total_unique_pins', 'unique_creative_pins_count',
        'active_pins_count', 'active_serp_slots_count', 'vault_pins_count',
        'tracked_only_pins_count', 'super_pins_count', 'newborn_pins_count',
        'related_pins_count', 'tracked_pins_count', 'vacuum_pins_count',
        'breakout_baby_domains_count', 'rockets_count', 'surging_24h_count',
        'universal_tags_count', 'monopoly_domain_count', 'monopoly_creator_count',
        'pin_graph_seeds_count'
      ]),
      avg_daily_velocity: NULLABLE_NUM,
      ...propsOf(FLEX_OBJ, ['scope_counts', 'competitor_audience_gains', 'multi_window_gains']),
      keyword_counts: FLEX_OBJ_ARRAY
    }, { nullable: true }),
    filters: openObject({
      ...propsOf(NULLABLE_STR, ['scope', 'sort', 'q', 'tag_mode', 'domain', 'creator']),
      tags: NULLABLE_STR_ARRAY,
      ...propsOf(NULLABLE_BOOL, ['surging_24h', 'fresh_14d', 'young_domains', 'linkless'])
    }, { nullable: true }),
    pagination: openObject({
      ...propsOf(NULLABLE_INT, ['page', 'page_size', 'total', 'total_filtered', 'total_pages']),
      ...propsOf(NULLABLE_BOOL, ['has_prev', 'has_next'])
    }, { nullable: true }),
    all_pins: openArrayOf({
      ...propsOf(NULLABLE_STR, [
        'pin_id', 'title', 'image_url', 'domain', 'deleted_status',
        'creator_username', 'creation_method', 'format', 'newborn_seed_query'
      ]),
      ...propsOf(NULLABLE_BOOL, [
        'is_linkless', 'is_deleted', 'is_day1_blocked', 'is_breakout_baby_domain',
        'is_vacuum_pin', 'has_active_rank', 'has_vault_rank', 'is_super_pin',
        'is_tracked_pin', 'is_newborn_tracked', 'can_remove_tracked', 'is_repin'
      ]),
      ...propsOf(NULLABLE_NUM, [
        'save_count', 'repin_count', 'daily_save_velocity', 'effective_velocity',
        'delta_saves_24h', 'delta_repins_24h', 'daily_repin_velocity',
        'gains_3d', 'repins_gains_3d', 'pin_age_days', 'folder_age_days',
        'domain_age_days', 'overlap_percentage'
      ]),
      ...propsOf(NULLABLE_INT, [
        'overlap_count', 'min_rank', 'rankings_total', 'visual_annotations_total'
      ]),
      creator_attribution: openObject({
        has_creator_studio: NULLABLE_BOOL,
        profile_status: NULLABLE_STR
      }, { nullable: true }),
      ...propsOf(NULLABLE_STR_ARRAY, ['tracked_sources', 'provenance_sources', 'surfaces']),
      visual_annotations: FLEX_MIXED_ARRAY,
      rankings: openArrayOf({
        keyword_id: NULLABLE_INT,
        ...propsOf(NULLABLE_STR, ['keyword', 'displaced_origin']),
        ...propsOf(NULLABLE_INT, ['rank_position', 'guest_rank_position', 'last_known_rank', 'last_known_guest_rank']),
        is_displaced: NULLABLE_BOOL
      }, { nullable: true })
    }, { nullable: true }),
    top_creators: FLEX_OBJ_ARRAY,
    seasonality: openObject({
      ...propsOf(NULLABLE_STR, ['status', 'recommended_launch_window']),
      trends_loaded_count: NULLABLE_INT,
      composite_wave: FLEX_OBJ_ARRAY,
      rolling_months: FLEX_MIXED_ARRAY,
      peak_months: FLEX_MIXED_ARRAY
    }, { nullable: true })
  }, { nullable: true })
});

export const FOLDER_CREATORS_200_SCHEMA = openObject({
  success: BOOL,
  folder_id: NULLABLE_INT,
  ...propsOf(NULLABLE_STR, ['mode', 'vault_scope']),
  auto_discover_creators: NULLABLE_BOOL,
  ...propsOf(NULLABLE_INT, ['total', 'limit', 'offset']),
  has_more: NULLABLE_BOOL,
  pagination: FOLDER_PAGINATION_SCHEMA,
  totals: FLEX_OBJ,
  linked_ids: NULLABLE_INT_ARRAY,
  linked_usernames: NULLABLE_STR_ARRAY,
  creators: openArrayOf({
    id: NULLABLE_ID,
    competitor_id: NULLABLE_INT,
    ...propsOf(NULLABLE_STR, [
      'username', 'display_name', 'avatar_url', 'website_url', 'custom_label',
      'profile_status', 'last_pin_at', 'last_synced_at', 'source', 'role'
    ]),
    ...propsOf(NULLABLE_NUM, [
      'monthly_reach', 'profile_views', 'delta_reach_24h', 'delta_24h',
      'delta_views_24h', 'daily_saves_velocity'
    ]),
    ...propsOf(NULLABLE_INT, [
      'follower_count', 'total_pins', 'total_boards',
      'folder_pins_count', 'serp_pins_count', 'pin_count'
    ]),
    ...propsOf(NULLABLE_BOOL, [
      'is_tracked', 'is_linked', 'is_watchlisted', 'is_personal_account',
      'has_creator_studio', 'is_removed_404', 'verified_domain'
    ])
  }, { nullable: true })
});

export const FOLDER_PINNED_DOMAINS_200_SCHEMA = openObject({
  success: BOOL,
  ...propsOf(NULLABLE_INT, ['folder_id', 'total', 'limit', 'offset', 'pinned_domain_count']),
  has_more: NULLABLE_BOOL,
  pagination: FOLDER_PAGINATION_SCHEMA,
  domains: openArrayOf(FOLDER_PINNED_DOMAIN_ITEM_PROPS, { nullable: true }),
  pinned_domains: openArrayOf(FOLDER_PINNED_DOMAIN_ITEM_PROPS, { nullable: true })
});

export const NEWBORN_CANDIDATES_200_SCHEMA = openObject({
  success: BOOL,
  ...propsOf(NULLABLE_INT, ['total', 'limit', 'offset', 'run_id']),
  candidates: openArrayOf({
    ...propsOf(NULLABLE_INT, ['id', 'workspace_id', 'folder_id', 'run_id']),
    board_id: NULLABLE_ID,
    ...propsOf(NULLABLE_STR, [
      'pin_id', 'stage', 'first_surface', 'title', 'description', 'alt_text',
      'image_url', 'dominant_color', 'destination_url', 'domain', 'clean_domain',
      'upload_provenance', 'raw_creation_method', 'creation_method', 'image_signature',
      'seo_noindex_reason', 'canonical_pin_id', 'root_pin_id', 'created_at_pinterest',
      'first_seen_at', 'last_seen_at', 'creator_username', 'pinner_username',
      'origin_creator_username', 'effective_creator_username', 'board_name',
      'board_url', 'pin_board_name', 'pin_board_url', 'creator_profile_status',
      'seed_query', 'created_at', 'updated_at'
    ]),
    ...propsOf(NULLABLE_NUM, [
      'golden_score', 'save_count', 'repin_count', 'comment_count', 'share_count',
      'reaction_count', 'age_days', 'caught_age_days', 'daily_save_velocity',
      'daily_repin_velocity', 'delta_saves_24h', 'delta_repins_24h'
    ]),
    ...propsOf(NULLABLE_BOOL, [
      'is_golden_pin', 'is_rookie_outlier', 'is_linkless', 'is_product', 'is_video',
      'is_carousel', 'has_ai_disclosure', 'is_repin', 'root_age_verified',
      'is_hydrated', 'creator_has_studio', 'creator_domain_verified'
    ]),
    discovered_surfaces: NULLABLE_STR_ARRAY,
    visual_annotations: FLEX_MIXED_ARRAY,
    ...propsOf(FLEX_OBJ, ['creator_attribution', 'metadata'])
  }, { nullable: true })
});

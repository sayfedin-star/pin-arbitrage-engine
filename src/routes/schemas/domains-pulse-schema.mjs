/**
 * src/routes/schemas/domains-pulse-schema.mjs
 *
 * Layer-5a `fast-json-stringify` JSON Response Schemas for
 * `GET /api/domains` (`DOMAINS_LIST_200_SCHEMA`), `GET /api/domains/dossier` (`DOMAIN_DOSSIER_200_SCHEMA`),
 * and `GET /api/pulse/24h` (`PULSE_24H_200_SCHEMA`).
 * Strictly enforces `additionalProperties: true` and nullable union types on every object/nested object.
 */

import {
  BOOL,
  STR,
  NULLABLE_STR,
  NULLABLE_NUM,
  NULLABLE_INT,
  NULLABLE_BOOL,
  NULLABLE_STR_ARRAY,
  NULLABLE_INT_ARRAY,
  FLEX_OBJ,
  FLEX_OBJ_ARRAY,
  PAGINATION_META_PROPERTIES,
  propsOf,
  openObject,
  openArrayOf
} from './shared-primitives.mjs';

export const DOMAINS_LIST_200_SCHEMA = openObject({
  success: BOOL,
  workspace_id: NULLABLE_INT,
  ...propsOf(NULLABLE_BOOL, ['workspace_scoped', 'pinned_scoped', 'cached']),
  ...PAGINATION_META_PROPERTIES,
  total_domains: NULLABLE_INT,
  overview: openObject({
    ...propsOf(NULLABLE_INT, ['total_domains', 'baby_giants_count']),
    ...propsOf(NULLABLE_NUM, ['top5_monopoly_pct', 'avg_pins_per_url'])
  }, { nullable: true }),
  linkless_summary: FLEX_OBJ,
  missing_age_domains: NULLABLE_STR_ARRAY,
  missing_ad_domains: NULLABLE_STR_ARRAY,
  domains: openArrayOf({
    domain: STR,
    is_linkless: NULLABLE_BOOL,
    ...propsOf(NULLABLE_INT, [
      'total_pins', 'catalog_only_pins', 'unique_urls', 'active_serp_pins',
      'top3_pins', 'top10_pins', 'rank_11_50_pins', 'displaced_pins',
      'best_rank', 'total_saves', 'total_repins', 'accounts_count', 'age_days'
    ]),
    ...propsOf(NULLABLE_NUM, [
      'pins_per_url', 'avg_rank', 'visibility_score', 'avg_saves',
      'daily_saves_velocity', 'avg_velocity', 'age_years', 'decay_rate_pct'
    ]),
    sample_accounts: NULLABLE_STR_ARRAY,
    ...propsOf(NULLABLE_STR, [
      'official_owner_username', 'official_owner_full_name', 'official_owner_source',
      'domain_created_at', 'domain_expires_at', 'age_status',
      'ad_network', 'ad_manager_domain', 'primary_pub_id',
      'previous_ad_network', 'ad_switched_at', 'ads_txt_status'
    ]),
    ...propsOf(NULLABLE_BOOL, [
      'official_owner_verified', 'official_owner_is_tracked',
      'official_owner_is_personal', 'is_shared_host'
    ]),
    ad_network_history: { type: ['array', 'null'], items: { type: ['object', 'string', 'null'], additionalProperties: true } }
  }, { nullable: true })
});

export const PULSE_24H_200_SCHEMA = openObject({
  success: BOOL,
  degraded: NULLABLE_BOOL,
  generated_at: NULLABLE_STR,
  filters: openObject({
    folder_id: { type: ['string', 'integer', 'null'] },
    window: NULLABLE_STR
  }, { nullable: true }),
  kpis: openObject({
    window: NULLABLE_STR,
    ...propsOf(NULLABLE_INT, [
      'total_active_serp_pins', 'total_active_serp_slots', 'pins_gaining_24h_count',
      'fresh_rocket_pins_30d_count', 'fresh_rocket_pins_14d_count',
      'domainless_viral_pins_count', 'vault_surge_pins_count',
      'active_pins_24h', 'active_domains_24h', 'active_creators_24h'
    ]),
    ...propsOf(NULLABLE_NUM, [
      'total_24h_saves_velocity', 'total_window_saves_gain', 'total_24h_repins_delta',
      'avg_velocity_24h', 'max_velocity_24h', 'total_delta_saves_24h'
    ])
  }, { nullable: true }),
  breakout_pins: FLEX_OBJ_ARRAY,
  fresh_rocket_pins: FLEX_OBJ_ARRAY,
  vault_surge_pins: FLEX_OBJ_ARRAY,
  truncation: openObject({
    is_truncated: BOOL,
    stripped_verbose_fields: BOOL,
    ...propsOf(NULLABLE_INT, [
      'trim_rounds', 'payload_bytes', 'max_bytes',
      'breakout_pins_total', 'breakout_pins_returned',
      'fresh_rocket_pins_total', 'fresh_rocket_pins_returned',
      'vault_surge_pins_total', 'vault_surge_pins_returned'
    ])
  }, { nullable: true })
});

export const DOMAIN_DOSSIER_200_SCHEMA = openObject({
  success: BOOL,
  domain: STR,
  ...propsOf(NULLABLE_STR, ['official_owner_username', 'official_owner_full_name', 'official_owner_source']),
  ...propsOf(NULLABLE_BOOL, [
    'official_owner_verified', 'official_owner_is_tracked', 'official_owner_is_personal',
    'is_shared_host', 'needs_age_enrichment', 'needs_ad_enrichment', 'degraded'
  ]),
  age_info: openObject({
    ...propsOf(NULLABLE_STR, [
      'domain', 'age_status', 'lookup_status', 'lookup_source',
      'domain_created_at', 'domain_expires_at', 'created_date', 'registered_at', 'expires_at'
    ]),
    age_days: NULLABLE_INT,
    age_years: NULLABLE_NUM,
    needs_enrichment: NULLABLE_BOOL
  }, { nullable: true }),
  ad_info: openObject({
    ...propsOf(NULLABLE_STR, [
      'domain', 'current_ad_network', 'ad_network', 'previous_ad_network',
      'switched_at', 'ad_switched_at', 'ads_txt_status', 'ad_manager_domain',
      'primary_pub_id', 'raw_header_snippet'
    ]),
    needs_enrichment: NULLABLE_BOOL,
    ad_network_history: { type: ['array', 'null'], items: { type: ['object', 'string', 'null'], additionalProperties: true } }
  }, { nullable: true }),
  summary: openObject({
    ...propsOf(NULLABLE_INT, [
      'total_pins', 'all_catalog_pins_count', 'catalog_only_pins_count', 'active_surface_pins_count',
      'visual_pins_count', 'active_pins_count', 'active_total_saves', 'top3_pins', 'top10_pins',
      'rank_11_50_pins', 'displaced_pins_count', 'displaced_total_count', 'displaced_remaining_count',
      'unique_urls', 'upload_boards_count', 'all_unique_urls_count', 'active_unique_urls_count',
      'vault_unique_urls_count', 'ranked_keywords_count', 'active_slots_count', 'displaced_slots_count',
      'total_saves', 'total_repins', 'total_comments', 'total_shares', 'total_reactions', 'visual_saves',
      'total_delta_saves_24h', 'total_gains_7d', 'min_pin_age_days', 'max_pin_age_days', 'best_rank',
      'accounts_count', 'vulnerable_pins_count', 'decaying_monopoly_count', 'sister_domains_count'
    ]),
    ...propsOf(NULLABLE_NUM, [
      'pins_per_url', 'avg_saves', 'daily_saves_velocity', 'total_daily_velocity',
      'avg_velocity', 'avg_rank', 'visibility_score'
    ]),
    ...propsOf(NULLABLE_BOOL, [
      'is_organic_vault', 'official_owner_verified', 'official_owner_is_tracked',
      'official_owner_is_personal', 'is_shared_host'
    ]),
    ...propsOf(NULLABLE_STR, ['official_owner_username', 'official_owner_full_name', 'official_owner_source'])
  }, { nullable: true }),
  ranked_pins: openArrayOf({
    pin_id: STR,
    ...propsOf(NULLABLE_STR, [
      'title', 'description', 'alt_text', 'destination_url', 'clean_slug', 'image_url',
      'creator_username', 'creator_display_name', 'board_name', 'dominant_color', 'aspect_ratio',
      'creation_method', 'created_at_pinterest', 'first_discovered_at', 'first_seen_at',
      'primary_keyword', 'primary_keyword_slug', 'detected_angle', 'intent_tag', 'badge_color',
      'serp_presence', 'displaced_origin'
    ]),
    ...propsOf(NULLABLE_INT, [
      'saves', 'raw_saves', 'repins', 'comments', 'shares', 'reactions', 'url_global_saves',
      'delta_saves_24h', 'delta_repins_24h', 'gains_7d', 'pin_age_days',
      'best_rank', 'best_grace_rank', 'best_vault_rank', 'best_vault_guest_rank',
      'last_known_rank', 'last_known_guest_rank', 'keywords_count', 'vulnerability_score'
    ]),
    ...propsOf(NULLABLE_NUM, ['velocity', 'repin_velocity']),
    ...propsOf(NULLABLE_BOOL, [
      'is_hydrated', 'is_video', 'has_alt_text', 'is_displaced', 'is_grace', 'is_vulnerable',
      'creator_is_tracked_in_workspace', 'creator_is_personal_account'
    ]),
    domain_official_user: FLEX_OBJ,
    visual_annotations: NULLABLE_STR_ARRAY,
    pillars: NULLABLE_STR_ARRAY,
    serp_appearances: openArrayOf({
      ...propsOf(NULLABLE_INT, [
        'keyword_id', 'rank_position', 'auth_rank_position', 'guest_rank_position',
        'prev_rank_position', 'rank_delta', 'last_known_rank', 'last_known_guest_rank'
      ]),
      ...propsOf(NULLABLE_STR, ['keyword_name', 'keyword_slug', 'serp_presence', 'displaced_origin', 'first_seen_at', 'displaced_date']),
      is_displaced: NULLABLE_BOOL,
      vacuum_opportunity_score: NULLABLE_NUM
    }, { nullable: true })
  }, { nullable: true }),
  catalog_pins: FLEX_OBJ_ARRAY,
  money_urls: openArrayOf({
    ...propsOf(NULLABLE_STR, ['clean_slug', 'board_name', 'sample_url', 'displaced_origin', 'created_at_pinterest', 'newest_pin_date', 'oldest_pin_date']),
    ...propsOf(NULLABLE_INT, [
      'pins_count', 'active_pins_count', 'vault_pins_count', 'total_saves', 'total_repins',
      'total_comments', 'total_shares', 'total_reactions', 'url_global_saves',
      'delta_saves_24h', 'delta_repins_24h', 'gains_7d', 'best_rank', 'best_grace_rank',
      'best_vault_rank', 'best_vault_guest_rank',
      'min_pin_age_days', 'max_pin_age_days', 'angle_multiplier'
    ]),
    daily_velocity: NULLABLE_NUM,
    ...propsOf(NULLABLE_BOOL, ['is_upload_board', 'is_vulnerable']),
    keywords: NULLABLE_STR_ARRAY,
    angles_targeted: NULLABLE_STR_ARRAY,
    pin_ids: NULLABLE_STR_ARRAY
  }, { nullable: true }),
  keyword_monopoly: openArrayOf({
    ...propsOf(NULLABLE_INT, [
      'keyword_id', 'active_slots', 'grace_slots', 'displaced_slots', 'best_rank', 'best_grace_rank',
      'best_vault_rank', 'best_vault_guest_rank',
      'total_saves', 'active_total_saves', 'delta_saves_24h', 'gains_7d',
      'min_pin_age_days', 'max_pin_age_days', 'unique_urls_count', 'top_slot_share_pct'
    ]),
    ...propsOf(NULLABLE_NUM, ['daily_velocity', 'serp_share_pct']),
    ...propsOf(NULLABLE_STR, [
      'keyword_name', 'keyword_slug', 'newest_pin_date', 'oldest_pin_date',
      'strategy', 'strategy_label', 'top_slot_pin_id'
    ]),
    is_decaying_monopoly: NULLABLE_BOOL,
    ranks: NULLABLE_INT_ARRAY,
    grace_ranks: NULLABLE_INT_ARRAY,
    vault_ranks: NULLABLE_INT_ARRAY,
    vault_guest_ranks: NULLABLE_INT_ARRAY,
    slot_refs: openArrayOf({
      pin_id: STR,
      ...propsOf(NULLABLE_INT, ['rank_position', 'guest_rank_position', 'last_known_rank', 'last_known_guest_rank']),
      is_displaced: NULLABLE_BOOL,
      ...propsOf(NULLABLE_STR, ['serp_presence', 'displaced_origin'])
    }, { nullable: true })
  }, { nullable: true }),
  accounts: openArrayOf({
    ...propsOf(NULLABLE_STR, ['username', 'display_name', 'role', 'role_label', 'ownership_role']),
    ...propsOf(NULLABLE_INT, ['pins_count', 'total_saves', 'gains_7d', 'top10_count']),
    daily_velocity: NULLABLE_NUM,
    ...propsOf(NULLABLE_BOOL, ['is_official_owner', 'is_tracked_in_workspace', 'is_personal_account']),
    sister_domains: openArrayOf({
      domain: NULLABLE_STR,
      pins_count: NULLABLE_INT
    }, { nullable: true })
  }, { nullable: true }),
  visual_dna: openObject({
    visual_tags_cloud: openArrayOf({ tag: NULLABLE_STR, count: NULLABLE_INT }, { nullable: true }),
    dominant_colors_palette: openArrayOf({ color: NULLABLE_STR, count: NULLABLE_INT, percentage: NULLABLE_NUM }, { nullable: true }),
    aspect_ratios: FLEX_OBJ,
    top_title_keywords: openArrayOf({ word: NULLABLE_STR, count: NULLABLE_INT }, { nullable: true })
  }, { nullable: true })
});

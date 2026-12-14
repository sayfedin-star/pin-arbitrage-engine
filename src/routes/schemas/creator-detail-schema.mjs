/**
 * src/routes/schemas/creator-detail-schema.mjs
 *
 * Layer-5a `fast-json-stringify` JSON Response Schema for `GET /api/creators/detail`.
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
  FLEX_OBJ,
  FLEX_OBJ_ARRAY,
  propsOf,
  openObject,
  openArrayOf
} from './shared-primitives.mjs';

const DELTA_PAIR_SCHEMA = openObject({
  change: NULLABLE_NUM,
  percent: NULLABLE_NUM
}, { nullable: true });

const SHARED_CREATOR_FLAG_PROPS = propsOf(NULLABLE_BOOL, [
  'verified_domain', 'is_bio_domain_verified', 'is_bio_shared_host',
  'is_verified_merchant', 'has_domain_dossier', 'is_removed_404',
  'at_reach_cap', 'at_views_cap'
]);

const SHARED_CREATOR_DOMAIN_STR_PROPS = propsOf(NULLABLE_STR, [
  'primary_verified_domain', 'bio_domain', 'removed_at',
  'last_pin_at', 'oldest_board_at', 'oldest_indexed_pin_at'
]);

const SHARED_CREATOR_COUNT_PROPS = propsOf(NULLABLE_INT, [
  'total_pins', 'indexed_public_pins_count', 'curator_domain_pins_count'
]);

export const CREATOR_DETAIL_200_SCHEMA = openObject({
  success: BOOL,
  has_full_sweep: BOOL,
  ...propsOf(NULLABLE_BOOL, ['campaign_full_sweep', 'is_watchlisted', 'is_paused', 'include_curators']),
  watchlist_mode: NULLABLE_STR,
  campaigns: FLEX_OBJ_ARRAY,
  verified_domains: NULLABLE_STR_ARRAY,
  ...SHARED_CREATOR_FLAG_PROPS,
  ...SHARED_CREATOR_DOMAIN_STR_PROPS,
  ...SHARED_CREATOR_COUNT_PROPS,
  top_urls_count: NULLABLE_INT,
  profile: openObject({
    id: NULLABLE_INT,
    ...propsOf(NULLABLE_STR, [
      'username', 'handle', 'display_name', 'avatar_url', 'bio', 'website_url', 'website_domain',
      'boards_baseline_indexed_at', 'boards_last_synced_at', 'notes', 'last_pin_date',
      'last_synced_at', 'created_at', 'updated_at'
    ]),
    ...SHARED_CREATOR_FLAG_PROPS,
    ...SHARED_CREATOR_DOMAIN_STR_PROPS,
    ...SHARED_CREATOR_COUNT_PROPS,
    verified_domains: NULLABLE_STR_ARRAY,
    ...propsOf(NULLABLE_BOOL, ['is_official_domain_watchlisted', 'has_official_domain_dossier']),
    campaigns: FLEX_OBJ_ARRAY,
    ...propsOf(NULLABLE_NUM, ['monthly_reach', 'profile_views']),
    ...propsOf(NULLABLE_INT, ['follower_count', 'following_count', 'total_boards']),
    metadata: FLEX_OBJ
  }, { nullable: true }),
  domains: openArrayOf({
    domain: STR,
    ...propsOf(NULLABLE_BOOL, ['is_primary', 'is_verified_domain', 'is_watchlisted', 'has_domain_dossier']),
    ...propsOf(NULLABLE_INT, ['pin_count', 'total_saves']),
    ...propsOf(NULLABLE_NUM, ['share_pct', 'daily_saves_velocity', 'delta_saves_24h'])
  }, { nullable: true }),
  linkless_summary: openObject({
    pin_count: NULLABLE_INT,
    share_pct: NULLABLE_NUM
  }, { nullable: true }),
  domain_ecosystem: openObject({
    primary_domain: NULLABLE_STR,
    ...propsOf(NULLABLE_INT, [
      'official_pins', 'official_saves', 'official_urls',
      'external_pins', 'external_saves', 'curator_pins', 'curator_saves',
      'ecosystem_total_pins', 'ecosystem_total_saves', 'ecosystem_unique_urls'
    ])
  }, { nullable: true }),
  account_age: openObject({
    days: NULLABLE_INT,
    created_at: NULLABLE_STR
  }, { nullable: true }),
  strategy_age: openObject({
    days: NULLABLE_INT,
    ...propsOf(NULLABLE_STR, ['oldest_board_date', 'oldest_board_at', 'oldest_indexed_pin_at'])
  }, { nullable: true }),
  engagement: openObject({
    ...propsOf(NULLABLE_INT, ['total_saves', 'total_repins', 'total_catalog_saves', 'total_catalog_repins', 'total_shares']),
    ...propsOf(NULLABLE_NUM, ['delta_saves_24h', 'delta_repins_24h'])
  }, { nullable: true }),
  pinning_velocity: openObject({
    pins_per_day: NULLABLE_STR,
    ...propsOf(NULLABLE_INT, ['pins_added', 'days_span', 'pacing_estimate', 'winning_pins_count']),
    ...propsOf(NULLABLE_NUM, ['winning_hit_rate_pct', 'pins_per_winner'])
  }, { nullable: true }),
  deltas: openObject({
    reach: DELTA_PAIR_SCHEMA,
    views: DELTA_PAIR_SCHEMA,
    followers: DELTA_PAIR_SCHEMA,
    pins: DELTA_PAIR_SCHEMA
  }, { nullable: true }),
  snapshots: openArrayOf({
    ...propsOf(NULLABLE_INT, ['id', 'competitor_id', 'follower_count', 'total_pins', 'total_boards']),
    ...propsOf(NULLABLE_NUM, ['monthly_reach', 'profile_views']),
    ...propsOf(NULLABLE_STR, ['recorded_date', 'created_at']),
    metadata: FLEX_OBJ
  }, { nullable: true }),
  boards: openArrayOf({
    ...propsOf(NULLABLE_INT, [
      'id', 'pin_count', 'follower_count', 'section_count', 'prev_pin_count',
      'pin_count_delta', 'follower_count_delta', 'section_count_delta',
      'total_saves', 'total_repins', 'saves_gain_last_sweep',
      'repins_gain_last_sweep', 'pins_gain_last_sweep', 'board_age_days'
    ]),
    ...propsOf(NULLABLE_STR, [
      'board_id', 'name', 'url', 'image_cover_url', 'prev_last_pinned_at',
      'first_indexed_at', 'last_metadata_synced_at', 'last_swept_at',
      'last_pinned_at', 'board_created_at', 'created_at'
    ]),
    board_vase: FLEX_OBJ_ARRAY,
    is_new_board: NULLABLE_BOOL
  }, { nullable: true })
});

/**
 * src/routes/schemas/domains-pulse-schema.mjs
 *
 * Layer-5a `fast-json-stringify` JSON Response Schemas for
 * `GET /api/domains` (`DOMAINS_LIST_200_SCHEMA`) and `GET /api/pulse/24h` (`PULSE_24H_200_SCHEMA`).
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
    ...propsOf(NULLABLE_INT, ['total_domains', 'baby_giants_count', 'multi_account_count']),
    ...propsOf(NULLABLE_NUM, ['top5_monopoly_pct', 'avg_pins_per_url'])
  }, { nullable: true }),
  missing_age_domains: NULLABLE_STR_ARRAY,
  missing_ad_domains: NULLABLE_STR_ARRAY,
  domains: openArrayOf({
    domain: STR,
    ...propsOf(NULLABLE_INT, [
      'total_pins', 'catalog_only_pins', 'unique_urls', 'active_serp_pins',
      'top3_pins', 'top10_pins', 'rank_11_50_pins', 'displaced_pins',
      'best_rank', 'total_saves', 'total_repins', 'accounts_count', 'age_days'
    ]),
    ...propsOf(NULLABLE_NUM, [
      'pins_per_url', 'avg_rank', 'visibility_score', 'avg_saves',
      'daily_saves_velocity', 'avg_velocity', 'age_years', 'decay_rate_pct', 'arbitrage_score'
    ]),
    sample_accounts: NULLABLE_STR_ARRAY,
    sample_accounts_meta: openArrayOf({
      username: STR,
      ...propsOf(NULLABLE_BOOL, ['is_tracked_in_workspace', 'is_personal_account', 'is_official_owner'])
    }, { nullable: true }),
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
  payload_budget: FLEX_OBJ
});

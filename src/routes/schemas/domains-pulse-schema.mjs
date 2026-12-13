/**
 * src/routes/schemas/domains-pulse-schema.mjs
 *
 * Layer-5a zero-import `fast-json-stringify` JSON Response Schemas for
 * `GET /api/domains` (`DOMAINS_LIST_200_SCHEMA`) and `GET /api/pulse/24h` (`PULSE_24H_200_SCHEMA`).
 * Strictly enforces `additionalProperties: true` and nullable union types on every object/nested object.
 */

const NULLABLE_STR = { type: ['string', 'null'] };
const NULLABLE_NUM = { type: ['number', 'null'] };
const NULLABLE_INT = { type: ['integer', 'null'] };
const NULLABLE_BOOL = { type: ['boolean', 'null'] };
const FLEX_OBJ = { type: ['object', 'null'], additionalProperties: true };
const FLEX_OBJ_ARRAY = { type: ['array', 'null'], items: { type: 'object', additionalProperties: true } };

export const DOMAINS_LIST_200_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    success: { type: 'boolean' },
    workspace_id: NULLABLE_INT,
    workspace_scoped: NULLABLE_BOOL,
    pinned_scoped: NULLABLE_BOOL,
    cached: NULLABLE_BOOL,
    page: NULLABLE_INT,
    limit: NULLABLE_INT,
    total: NULLABLE_INT,
    total_domains: NULLABLE_INT,
    total_pages: NULLABLE_INT,
    overview: {
      type: ['object', 'null'],
      additionalProperties: true,
      properties: {
        total_domains: NULLABLE_INT,
        top5_monopoly_pct: NULLABLE_NUM,
        baby_giants_count: NULLABLE_INT,
        multi_account_count: NULLABLE_INT,
        avg_pins_per_url: NULLABLE_NUM
      }
    },
    missing_age_domains: { type: ['array', 'null'], items: { type: 'string' } },
    missing_ad_domains: { type: ['array', 'null'], items: { type: 'string' } },
    domains: {
      type: ['array', 'null'],
      items: {
        type: 'object',
        additionalProperties: true,
        properties: {
          domain: { type: 'string' },
          total_pins: NULLABLE_INT,
          catalog_only_pins: NULLABLE_INT,
          unique_urls: NULLABLE_INT,
          pins_per_url: NULLABLE_NUM,
          active_serp_pins: NULLABLE_INT,
          top3_pins: NULLABLE_INT,
          top10_pins: NULLABLE_INT,
          rank_11_50_pins: NULLABLE_INT,
          displaced_pins: NULLABLE_INT,
          best_rank: NULLABLE_INT,
          avg_rank: NULLABLE_NUM,
          visibility_score: NULLABLE_NUM,
          total_saves: NULLABLE_INT,
          avg_saves: NULLABLE_NUM,
          total_repins: NULLABLE_INT,
          daily_saves_velocity: NULLABLE_NUM,
          avg_velocity: NULLABLE_NUM,
          accounts_count: NULLABLE_INT,
          sample_accounts: { type: ['array', 'null'], items: { type: 'string' } },
          sample_accounts_meta: {
            type: ['array', 'null'],
            items: {
              type: 'object',
              additionalProperties: true,
              properties: {
                username: { type: 'string' },
                is_tracked_in_workspace: NULLABLE_BOOL,
                is_personal_account: NULLABLE_BOOL,
                is_official_owner: NULLABLE_BOOL
              }
            }
          },
          official_owner_username: NULLABLE_STR,
          official_owner_full_name: NULLABLE_STR,
          official_owner_verified: NULLABLE_BOOL,
          official_owner_source: NULLABLE_STR,
          official_owner_is_tracked: NULLABLE_BOOL,
          official_owner_is_personal: NULLABLE_BOOL,
          is_shared_host: NULLABLE_BOOL,
          domain_created_at: NULLABLE_STR,
          domain_expires_at: NULLABLE_STR,
          age_days: NULLABLE_INT,
          age_years: NULLABLE_NUM,
          age_status: NULLABLE_STR,
          ad_network: NULLABLE_STR,
          ad_manager_domain: NULLABLE_STR,
          primary_pub_id: NULLABLE_STR,
          previous_ad_network: NULLABLE_STR,
          ad_switched_at: NULLABLE_STR,
          ad_network_history: { type: ['array', 'null'], items: { type: ['object', 'string', 'null'], additionalProperties: true } },
          ads_txt_status: NULLABLE_STR,
          decay_rate_pct: NULLABLE_NUM,
          arbitrage_score: NULLABLE_NUM
        }
      }
    }
  }
};

export const PULSE_24H_200_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    success: { type: 'boolean' },
    degraded: NULLABLE_BOOL,
    generated_at: NULLABLE_STR,
    filters: {
      type: ['object', 'null'],
      additionalProperties: true,
      properties: {
        folder_id: { type: ['string', 'integer', 'null'] },
        window: NULLABLE_STR
      }
    },
    kpis: {
      type: ['object', 'null'],
      additionalProperties: true,
      properties: {
        window: NULLABLE_STR,
        total_active_serp_pins: NULLABLE_INT,
        total_active_serp_slots: NULLABLE_INT,
        pins_gaining_24h_count: NULLABLE_INT,
        total_24h_saves_velocity: NULLABLE_NUM,
        total_window_saves_gain: NULLABLE_NUM,
        total_24h_repins_delta: NULLABLE_NUM,
        fresh_rocket_pins_30d_count: NULLABLE_INT,
        fresh_rocket_pins_14d_count: NULLABLE_INT,
        domainless_viral_pins_count: NULLABLE_INT,
        vault_surge_pins_count: NULLABLE_INT,
        active_pins_24h: NULLABLE_INT,
        active_domains_24h: NULLABLE_INT,
        active_creators_24h: NULLABLE_INT,
        avg_velocity_24h: NULLABLE_NUM,
        max_velocity_24h: NULLABLE_NUM,
        total_delta_saves_24h: NULLABLE_NUM
      }
    },
    breakout_pins: FLEX_OBJ_ARRAY,
    fresh_rocket_pins: FLEX_OBJ_ARRAY,
    vault_surge_pins: FLEX_OBJ_ARRAY,
    payload_budget: FLEX_OBJ
  }
};

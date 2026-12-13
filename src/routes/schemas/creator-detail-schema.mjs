/**
 * src/routes/schemas/creator-detail-schema.mjs
 *
 * Layer-5a zero-import `fast-json-stringify` JSON Response Schema for `GET /api/creators/detail`.
 * Strictly enforces `additionalProperties: true` and nullable union types on every object/nested object.
 */

const NULLABLE_STR = { type: ['string', 'null'] };
const NULLABLE_NUM = { type: ['number', 'null'] };
const NULLABLE_INT = { type: ['integer', 'null'] };
const NULLABLE_BOOL = { type: ['boolean', 'null'] };

const DELTA_PAIR_SCHEMA = {
  type: ['object', 'null'],
  additionalProperties: true,
  properties: {
    change: NULLABLE_NUM,
    percent: NULLABLE_NUM
  }
};

export const CREATOR_DETAIL_200_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    success: { type: 'boolean' },
    has_full_sweep: { type: 'boolean' },
    campaign_full_sweep: NULLABLE_BOOL,
    is_watchlisted: NULLABLE_BOOL,
    is_paused: NULLABLE_BOOL,
    watchlist_mode: NULLABLE_STR,
    include_curators: NULLABLE_BOOL,
    campaigns: { type: ['array', 'null'], items: { type: 'object', additionalProperties: true } },
    verified_domain: NULLABLE_BOOL,
    verified_domains: { type: ['array', 'null'], items: { type: 'string' } },
    primary_verified_domain: NULLABLE_STR,
    bio_domain: NULLABLE_STR,
    is_bio_domain_verified: NULLABLE_BOOL,
    is_bio_shared_host: NULLABLE_BOOL,
    is_verified_merchant: NULLABLE_BOOL,
    has_domain_dossier: NULLABLE_BOOL,
    is_removed_404: NULLABLE_BOOL,
    removed_at: NULLABLE_STR,
    at_reach_cap: NULLABLE_BOOL,
    at_views_cap: NULLABLE_BOOL,
    total_pins: NULLABLE_INT,
    indexed_public_pins_count: NULLABLE_INT,
    curator_domain_pins_count: NULLABLE_INT,
    last_pin_at: NULLABLE_STR,
    oldest_board_at: NULLABLE_STR,
    oldest_indexed_pin_at: NULLABLE_STR,
    top_urls_count: NULLABLE_INT,
    profile: {
      type: ['object', 'null'],
      additionalProperties: true,
      properties: {
        id: NULLABLE_INT,
        username: NULLABLE_STR,
        handle: NULLABLE_STR,
        display_name: NULLABLE_STR,
        avatar_url: NULLABLE_STR,
        bio: NULLABLE_STR,
        website_url: NULLABLE_STR,
        website_domain: NULLABLE_STR,
        verified_domain: NULLABLE_BOOL,
        verified_domains: { type: ['array', 'null'], items: { type: 'string' } },
        primary_verified_domain: NULLABLE_STR,
        bio_domain: NULLABLE_STR,
        is_bio_domain_verified: NULLABLE_BOOL,
        is_bio_shared_host: NULLABLE_BOOL,
        is_verified_merchant: NULLABLE_BOOL,
        is_official_domain_watchlisted: NULLABLE_BOOL,
        has_official_domain_dossier: NULLABLE_BOOL,
        has_domain_dossier: NULLABLE_BOOL,
        is_removed_404: NULLABLE_BOOL,
        removed_at: NULLABLE_STR,
        at_reach_cap: NULLABLE_BOOL,
        at_views_cap: NULLABLE_BOOL,
        campaigns: { type: ['array', 'null'], items: { type: 'object', additionalProperties: true } },
        monthly_reach: NULLABLE_NUM,
        profile_views: NULLABLE_NUM,
        follower_count: NULLABLE_INT,
        following_count: NULLABLE_INT,
        total_pins: NULLABLE_INT,
        indexed_public_pins_count: NULLABLE_INT,
        curator_domain_pins_count: NULLABLE_INT,
        total_boards: NULLABLE_INT,
        boards_baseline_indexed_at: NULLABLE_STR,
        boards_last_synced_at: NULLABLE_STR,
        notes: NULLABLE_STR,
        last_pin_at: NULLABLE_STR,
        last_pin_date: NULLABLE_STR,
        oldest_board_at: NULLABLE_STR,
        oldest_indexed_pin_at: NULLABLE_STR,
        last_synced_at: NULLABLE_STR,
        created_at: NULLABLE_STR,
        updated_at: NULLABLE_STR,
        metadata: { type: ['object', 'null'], additionalProperties: true }
      }
    },
    domains: {
      type: ['array', 'null'],
      items: {
        type: 'object',
        additionalProperties: true,
        properties: {
          domain: { type: 'string' },
          is_primary: { type: 'boolean' },
          is_verified_domain: NULLABLE_BOOL,
          pin_count: { type: 'integer' },
          share_pct: { type: 'number' },
          total_saves: { type: 'integer' },
          daily_saves_velocity: { type: 'number' },
          delta_saves_24h: NULLABLE_NUM,
          is_watchlisted: { type: 'boolean' },
          has_domain_dossier: NULLABLE_BOOL
        }
      }
    },
    linkless_summary: {
      type: ['object', 'null'],
      additionalProperties: true,
      properties: {
        pin_count: NULLABLE_INT,
        share_pct: NULLABLE_NUM
      }
    },
    domain_ecosystem: {
      type: ['object', 'null'],
      additionalProperties: true,
      properties: {
        primary_domain: NULLABLE_STR,
        official_pins: NULLABLE_INT,
        official_saves: NULLABLE_INT,
        official_urls: NULLABLE_INT,
        external_pins: NULLABLE_INT,
        external_saves: NULLABLE_INT,
        curator_pins: NULLABLE_INT,
        curator_saves: NULLABLE_INT,
        ecosystem_total_pins: NULLABLE_INT,
        ecosystem_total_saves: NULLABLE_INT,
        ecosystem_unique_urls: NULLABLE_INT
      }
    },
    account_age: {
      type: ['object', 'null'],
      additionalProperties: true,
      properties: { days: NULLABLE_INT, created_at: NULLABLE_STR }
    },
    strategy_age: {
      type: ['object', 'null'],
      additionalProperties: true,
      properties: {
        days: NULLABLE_INT,
        oldest_board_date: NULLABLE_STR,
        oldest_board_at: NULLABLE_STR,
        oldest_indexed_pin_at: NULLABLE_STR
      }
    },
    engagement: {
      type: ['object', 'null'],
      additionalProperties: true,
      properties: {
        total_saves: NULLABLE_INT,
        total_repins: NULLABLE_INT,
        total_catalog_saves: NULLABLE_INT,
        total_catalog_repins: NULLABLE_INT,
        total_shares: NULLABLE_INT,
        delta_saves_24h: NULLABLE_NUM,
        delta_repins_24h: NULLABLE_NUM
      }
    },
    pinning_velocity: {
      type: ['object', 'null'],
      additionalProperties: true,
      properties: {
        pins_per_day: NULLABLE_STR,
        pins_added: NULLABLE_INT,
        days_span: NULLABLE_INT,
        pacing_estimate: NULLABLE_INT,
        winning_pins_count: NULLABLE_INT,
        winning_hit_rate_pct: NULLABLE_NUM,
        pins_per_winner: NULLABLE_NUM
      }
    },
    deltas: {
      type: ['object', 'null'],
      additionalProperties: true,
      properties: {
        reach: DELTA_PAIR_SCHEMA,
        views: DELTA_PAIR_SCHEMA,
        followers: DELTA_PAIR_SCHEMA,
        pins: DELTA_PAIR_SCHEMA
      }
    },
    snapshots: {
      type: ['array', 'null'],
      items: {
        type: 'object',
        additionalProperties: true,
        properties: {
          id: NULLABLE_INT,
          competitor_id: NULLABLE_INT,
          monthly_reach: NULLABLE_NUM,
          profile_views: NULLABLE_NUM,
          follower_count: NULLABLE_INT,
          total_pins: NULLABLE_INT,
          total_boards: NULLABLE_INT,
          recorded_date: NULLABLE_STR,
          metadata: { type: ['object', 'null'], additionalProperties: true },
          created_at: NULLABLE_STR
        }
      }
    },
    boards: {
      type: ['array', 'null'],
      items: {
        type: 'object',
        additionalProperties: true,
        properties: {
          id: NULLABLE_INT,
          board_id: NULLABLE_STR,
          name: NULLABLE_STR,
          url: NULLABLE_STR,
          image_cover_url: NULLABLE_STR,
          board_vase: { type: ['array', 'null'], items: { type: 'object', additionalProperties: true } },
          pin_count: NULLABLE_INT,
          follower_count: NULLABLE_INT,
          section_count: NULLABLE_INT,
          prev_pin_count: NULLABLE_INT,
          pin_count_delta: NULLABLE_INT,
          follower_count_delta: NULLABLE_INT,
          section_count_delta: NULLABLE_INT,
          prev_last_pinned_at: NULLABLE_STR,
          first_indexed_at: NULLABLE_STR,
          is_new_board: NULLABLE_BOOL,
          last_metadata_synced_at: NULLABLE_STR,
          total_saves: NULLABLE_INT,
          total_repins: NULLABLE_INT,
          saves_gain_last_sweep: NULLABLE_INT,
          repins_gain_last_sweep: NULLABLE_INT,
          pins_gain_last_sweep: NULLABLE_INT,
          last_swept_at: NULLABLE_STR,
          last_pinned_at: NULLABLE_STR,
          board_created_at: NULLABLE_STR,
          board_age_days: NULLABLE_INT,
          created_at: NULLABLE_STR
        }
      }
    }
  }
};

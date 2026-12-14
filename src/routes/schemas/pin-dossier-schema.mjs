/**
 * src/routes/schemas/pin-dossier-schema.mjs
 *
 * Layer-5a `fast-json-stringify` JSON Response Schema for `GET /api/pins/:pin_id` (`< 270 LOC`).
 * Zero local imports. Every object and nested object sets `additionalProperties: true`
 * and uses nullable union types for optional/nullable DB columns.
 */

const OFFICIAL_DOMAIN_OWNER_SCHEMA = {
  type: ['object', 'null'],
  additionalProperties: true,
  properties: {
    username: { type: ['string', 'null'] },
    full_name: { type: ['string', 'null'] },
    follower_count: { type: ['integer', 'null'] },
    is_verified_merchant: { type: 'boolean' },
    is_tracked_in_workspace: { type: 'boolean' },
    is_tracked: { type: 'boolean' },
    is_personal_account: { type: 'boolean' },
    is_removed_404: { type: 'boolean' },
    removed_at: { type: ['string', 'null'] }
  }
};

const ORIGIN_CREATOR_SCHEMA = {
  type: ['object', 'null'],
  additionalProperties: true,
  properties: {
    username: { type: ['string', 'null'] },
    display_name: { type: ['string', 'null'] },
    profile_url: { type: ['string', 'null'] },
    avatar_url: { type: ['string', 'null'] },
    follower_count: { type: ['integer', 'null'] },
    is_verified_merchant: { type: 'boolean' },
    is_tracked_in_workspace: { type: 'boolean' },
    is_tracked: { type: 'boolean' },
    is_personal_account: { type: 'boolean' },
    is_removed_404: { type: 'boolean' },
    removed_at: { type: ['string', 'null'] }
  }
};

export const PIN_DOSSIER_200_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    success: { type: 'boolean' },
    pin_id: { type: 'string' },
    focused_keyword_id: { type: ['integer', 'null'] },
    watchlist: {
      type: 'object',
      additionalProperties: true,
      properties: {
        is_watchlisted: { type: 'boolean' },
        item_id: { type: ['integer', 'null'] }
      }
    },
    creative: {
      type: 'object',
      additionalProperties: true,
      properties: {
        title: { type: ['string', 'null'] },
        description: { type: ['string', 'null'] },
        alt_text: { type: ['string', 'null'] },
        destination_url: { type: ['string', 'null'] },
        tracked_link: { type: ['string', 'null'] },
        clean_domain: { type: ['string', 'null'] },
        is_linkless: { type: 'boolean' },
        domain_display: { type: ['string', 'null'] },
        image_url: { type: ['string', 'null'] },
        dominant_color: { type: ['string', 'null'] },
        image_dimensions: { type: ['object', 'null'], additionalProperties: true },
        visual_annotations: { type: 'array', items: { type: 'string' } },
        visual_annotations_detailed: {
          type: 'array',
          items: { type: 'object', additionalProperties: true }
        },
        deep_dna_checked_at: { type: ['string', 'null'] },
        empty_annotation_retried_at: { type: ['string', 'null'] },
        created_at_pinterest: { type: ['string', 'null'] },
        first_discovered_at: { type: ['string', 'null'] },
        first_discovered_pillar: { type: ['string', 'null'] },
        last_scraped_at: { type: ['string', 'null'] },
        creation_method: { type: ['string', 'null'] },
        upload_provenance: { type: ['string', 'null'] },
        image_signature: { type: ['string', 'null'] },
        is_repin: { type: 'boolean' },
        is_canonical_root: { type: 'boolean' },
        canonical_pin_id: { type: ['string', 'null'] },
        canonical_has_dossier: { type: 'boolean' },
        root_pin_id: { type: ['string', 'null'] },
        root_age_verified: { type: 'boolean' },
        is_hydrated: { type: 'boolean' },
        is_video: { type: 'boolean' },
        is_idea_pin: { type: 'boolean' },
        is_product: { type: 'boolean' },
        is_carousel: { type: 'boolean' },
        has_ai_disclosure: { type: 'boolean' },
        is_deleted: { type: 'boolean' },
        deleted_status: { type: ['string', 'null'] },
        deleted_at: { type: ['string', 'null'] },
        pinner_username: { type: ['string', 'null'] },
        origin_creator_username: { type: ['string', 'null'] },
        board_id: { type: ['string', 'null'] },
        board_name: { type: ['string', 'null'] },
        board_url: { type: ['string', 'null'] },
        board_pin_count: { type: ['integer', 'null'] },
        board_order_modified_at: { type: ['string', 'null'] },
        save_count: { type: ['number', 'null'] },
        repin_count: { type: ['number', 'null'] },
        comment_count: { type: ['integer', 'null'] },
        share_count: { type: ['integer', 'null'] },
        reaction_count: { type: ['integer', 'null'] },
        reactions: { type: ['object', 'null'], additionalProperties: true },
        url_global_saves: { type: ['number', 'null'] },
        daily_save_velocity: { type: ['number', 'null'] },
        daily_repin_velocity: { type: ['number', 'null'] },
        delta_saves_24h: { type: ['number', 'null'] },
        delta_repins_24h: { type: ['number', 'null'] },
        gains_5d: { type: ['number', 'null'] },
        gains_7d: { type: ['number', 'null'] },
        gains_10d: { type: ['number', 'null'] },
        gains_15d: { type: ['number', 'null'] },
        is_day1_baseline: { type: 'boolean' }
      }
    },
    seo: {
      type: 'object',
      additionalProperties: true,
      properties: {
        is_indexed_google: { type: 'boolean' },
        noindex_reason: { type: ['string', 'null'] },
        canonical_url: { type: ['string', 'null'] },
        seo_title: { type: ['string', 'null'] },
        seo_description: { type: ['string', 'null'] },
        category_breadcrumbs: { type: 'array', items: { type: ['string', 'object', 'null'], additionalProperties: true } },
        dominant_category_trees: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: true,
            properties: {
              root: { type: 'string' },
              path: { type: 'array', items: { type: 'string' } },
              path_text: { type: 'string' },
              matched_annotations: { type: 'array', items: { type: 'string' } },
              hit_count: { type: 'integer' },
              max_search_volume: { type: ['number', 'null'] }
            }
          }
        },
        pin_category_rows: {
          type: 'array',
          items: { type: 'object', additionalProperties: true }
        },
        related_interests: { type: 'array' },
        visual_objects: { type: 'array' }
      }
    },
    creator_summary: {
      type: 'object',
      additionalProperties: true,
      properties: {
        competitor_id: { type: ['integer', 'null'] },
        username: { type: ['string', 'null'] },
        display_name: { type: ['string', 'null'] },
        profile_url: { type: ['string', 'null'] },
        avatar_url: { type: ['string', 'null'] },
        website_url: { type: ['string', 'null'] },
        website_domain: { type: ['string', 'null'] },
        bio: { type: ['string', 'null'] },
        is_verified_merchant: { type: 'boolean' },
        is_owned: { type: 'boolean' },
        saved_by_username: { type: ['string', 'null'] },
        saved_by_is_personal: { type: 'boolean' },
        saved_by_is_tracked: { type: 'boolean' },
        origin_creator_username: { type: ['string', 'null'] },
        has_distinct_origin_creator: { type: 'boolean' },
        origin_creator: ORIGIN_CREATOR_SCHEMA,
        official_domain_owner: OFFICIAL_DOMAIN_OWNER_SCHEMA,
        has_distinct_official_domain_owner: { type: 'boolean' },
        is_removed_404: { type: 'boolean' },
        removed_at: { type: ['string', 'null'] },
        watchlist_status: { type: ['string', 'null'] },
        is_watchlisted: { type: 'boolean' },
        is_paused: { type: 'boolean' },
        is_creator_tracked_pin: { type: 'boolean' },
        total_audience: { type: ['number', 'null'] },
        impressions: { type: ['number', 'null'] },
        follower_count: { type: ['integer', 'null'] },
        following_count: { type: ['integer', 'null'] },
        total_pins: { type: ['integer', 'null'] },
        total_boards: { type: ['integer', 'null'] },
        workspace_held_pins: { type: ['integer', 'null'] },
        workspace_tracked_pins: { type: ['integer', 'null'] },
        delta_reach_24h: { type: ['number', 'null'] },
        delta_views_24h: { type: ['number', 'null'] },
        delta_followers_24h: { type: ['integer', 'null'] },
        delta_pins_24h: { type: ['integer', 'null'] },
        delta_boards_24h: { type: ['integer', 'null'] },
        pin_saves_velocity_24h: { type: ['number', 'null'] },
        pin_saves_gained_24h: { type: ['number', 'null'] },
        last_synced_at: { type: ['string', 'null'] }
      }
    },
    domain_summary: {
      type: 'object',
      additionalProperties: true,
      properties: {
        is_linkless: { type: 'boolean' },
        clean_domain: { type: ['string', 'null'] },
        display_label: { type: ['string', 'null'] },
        is_shared_host: { type: 'boolean' },
        is_watchlisted: { type: 'boolean' },
        has_domain_dossier: { type: 'boolean' },
        saved_by_username: { type: ['string', 'null'] },
        saved_by_is_personal: { type: 'boolean' },
        saved_by_is_tracked: { type: 'boolean' },
        official_domain_owner: OFFICIAL_DOMAIN_OWNER_SCHEMA,
        has_distinct_official_domain_owner: { type: 'boolean' },
        total_pins: { type: ['integer', 'null'] },
        active_serp_pins: { type: ['integer', 'null'] },
        catalog_only_pins: { type: ['integer', 'null'] },
        daily_saves_velocity: { type: ['number', 'null'] },
        avg_velocity: { type: ['number', 'null'] },
        refreshed_at: { type: ['string', 'null'] },
        facts: { type: ['object', 'null'], additionalProperties: true }
      }
    },
    dual_serp: {
      type: 'object',
      additionalProperties: true,
      properties: {
        highest_rank: { type: ['integer', 'null'] },
        active_count: { type: 'integer' },
        displaced_count: { type: 'integer' },
        ranking_keywords: {
          type: 'array',
          items: { type: 'object', additionalProperties: true }
        }
      }
    },
    trajectory: {
      type: 'object',
      additionalProperties: true,
      properties: {
        order: { type: 'string' },
        is_day1_baseline: { type: 'boolean' },
        anchor_date: { type: ['string', 'null'] },
        daily_rows: {
          type: 'array',
          items: { type: 'object', additionalProperties: true }
        }
      }
    },
    related_pins: {
      type: 'object',
      additionalProperties: true,
      properties: {
        seed_status: { type: ['string', 'null'] },
        last_crawled_at: { type: ['string', 'null'] },
        total_related_pins: { type: 'integer' },
        filtered_total: { type: ['integer', 'null'] },
        fresh_30d_count: { type: ['integer', 'null'] },
        launch_url: { type: ['string', 'null'] },
        summary: { type: ['object', 'null'], additionalProperties: true },
        arbitrage_summary: { type: ['object', 'null'], additionalProperties: true },
        nodes: { type: 'array', items: { type: 'object', additionalProperties: true } },
        reverse_edges: { type: 'array', items: { type: 'object', additionalProperties: true } }
      }
    },
    campaigns: { type: 'array', items: { type: 'object', additionalProperties: true } },
    newborn_context: { type: ['object', 'null'], additionalProperties: true }
  }
};

/**
 * src/routes/schemas/hot-responses.mjs
 *
 * Layer-5a `fast-json-stringify` JSON Response Schemas for hot API endpoints.
 * Zero local imports.
 *
 * Every object and nested object schema explicitly enables `additionalProperties: true`
 * and uses nullable union types for optional/nullable DB columns so Fastify's compiled
 * serializer preserves all legitimate dynamic fields cleanly without null coercion errors.
 */

export const API_ERROR_RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    success: { type: 'boolean' },
    error: { type: ['string', 'null'] },
    message: { type: ['string', 'null'] },
    retry_after: { type: ['number', 'null'] },
    retry_after_seconds: { type: ['integer', 'null'] },
    host: { type: ['string', 'null'] },
    reason: { type: ['string', 'null'] },
    degraded: { type: ['boolean', 'null'] },
    hint: { type: ['string', 'null'] }
  }
};

export const API_ERROR_RESPONSES = {
  400: API_ERROR_RESPONSE_SCHEMA,
  401: API_ERROR_RESPONSE_SCHEMA,
  403: API_ERROR_RESPONSE_SCHEMA,
  404: API_ERROR_RESPONSE_SCHEMA,
  409: API_ERROR_RESPONSE_SCHEMA,
  429: API_ERROR_RESPONSE_SCHEMA,
  500: API_ERROR_RESPONSE_SCHEMA,
  503: API_ERROR_RESPONSE_SCHEMA
};

export const HEALTH_RESPONSE_200_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    success: { type: 'boolean' },
    status: { type: 'string' },
    server: { type: 'string' },
    database: { type: 'string' },
    database_pool: { type: ['object', 'null'], additionalProperties: true },
    pool: { type: ['object', 'null'], additionalProperties: true },
    topology: { type: 'string' },
    commit: { type: 'string' },
    uptime_seconds: { type: 'number' },
    active_http_requests: { type: 'integer' },
    seconds_since_last_request: { type: 'integer' },
    background_queue: {
      type: ['object', 'null'],
      additionalProperties: true,
      properties: {
        pending: { type: 'integer' },
        active: { type: 'integer' },
        max_pending: { type: 'integer' }
      }
    },
    timestamp: { type: 'string' },
    error: { type: ['string', 'null'] }
  }
};

export const WORKSPACES_LIST_200_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    success: { type: 'boolean' },
    active_workspace_id: { type: 'integer' },
    workspaces: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: true,
        properties: {
          id: { type: 'integer' },
          name: { type: 'string' },
          slug: { type: 'string' },
          icon: { type: ['string', 'null'] },
          is_default: { type: 'boolean' },
          owner_user_id: { type: ['integer', 'null'] },
          campaign_count: { type: 'integer' },
          created_at: { type: ['string', 'null'] },
          updated_at: { type: ['string', 'null'] }
        }
      }
    }
  }
};

const PIN_GRAPH_RULES_SCHEMA = {
  type: ['object', 'null'],
  additionalProperties: false,
  properties: {
    auto_trigger_enabled: { type: 'boolean' },
    min_saves: { type: 'integer' },
    min_repins: { type: 'integer' },
    max_pin_age_days: { type: 'integer' },
    match_mode: { type: 'string' },
    linkless_only: { type: 'boolean' },
    max_pages: { type: 'integer' },
    seed_dedup_days: { type: 'integer' },
    engine_mode: { type: 'string' }
  }
};

const RELATED_PINS_STATUS_SCHEMA = {
  type: ['object', 'null'],
  additionalProperties: false,
  properties: {
    enabled: { type: 'boolean' },
    auto_trigger_enabled: { type: 'boolean' },
    min_saves: { type: 'integer' },
    min_repins: { type: 'integer' },
    max_pin_age_days: { type: 'integer' },
    match_mode: { type: 'string' },
    linkless_only: { type: 'boolean' },
    max_pages: { type: 'integer' },
    seed_dedup_days: { type: 'integer' },
    engine_mode: { type: 'string' }
  }
};

const EXTRACTION_SURFACE_TARGET_SCHEMA = {
  type: ['object', 'null'],
  additionalProperties: false,
  properties: {
    enabled: { type: 'boolean' },
    target_pins: { type: 'integer' }
  }
};

export const WORKSPACE_SETTINGS_200_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    success: { type: 'boolean' },
    workspace_id: { type: 'integer' },
    guest_only_discovery: { type: ['boolean', 'null'] },
    default_taxonomy_refresh_days: { type: ['integer', 'null'] },
    taxonomy_annotation_cooldown_days: { type: ['integer', 'null'] },
    taxonomy_unmapped_retry_days: { type: ['integer', 'null'] },
    taxonomy_daily_harvest_limit: { type: ['integer', 'null'] },
    taxonomy_interactive_sync_limit: { type: ['integer', 'null'] },
    taxonomy_min_annotation_pins: { type: ['integer', 'null'] },
    taxonomy_scope_include_related: { type: ['boolean', 'null'] },
    empty_annotation_retry_enabled: { type: ['boolean', 'null'] },
    empty_annotation_retry_days: { type: ['integer', 'null'] },
    default_capsule_mode: { type: ['string', 'null'] },
    watchlist_daily_metrics_enabled: { type: ['boolean', 'null'] },
    watchlist_full_sweep_enabled: { type: ['boolean', 'null'] },
    watchlist_sweep_interval_days: { type: ['integer', 'null'] },
    watchlist_pins_auto_related_enabled: { type: ['boolean', 'null'] },
    watchlist_pins_related_limit: { type: ['integer', 'null'] },
    pin_graph_rules: PIN_GRAPH_RULES_SCHEMA,
    related_pins_status: RELATED_PINS_STATUS_SCHEMA,
    schedule: {
      type: ['object', 'null'],
      additionalProperties: false,
      properties: {
        auto_track_enabled: { type: 'boolean' },
        cadence: { type: 'string' },
        interval_minutes: { type: 'number' },
        watchlist_poll_interval_minutes: { type: 'number' },
        in_target_window: { type: 'boolean' },
        current_utc_hour: { type: 'integer' },
        target_window_utc: {
          type: 'object',
          additionalProperties: false,
          properties: {
            start_hour: { type: 'integer' },
            end_hour: { type: 'integer' }
          }
        },
        cooldown_active: { type: 'boolean' },
        cooldown_remaining_seconds: { type: 'integer' },
        discovery_due: { type: 'boolean' },
        watchlist_poll_due: { type: 'boolean' },
        last_discovery_run_at: { type: ['string', 'null'] },
        last_watchlist_poll_at: { type: ['string', 'null'] },
        next_discovery_at: { type: ['string', 'null'] },
        next_watchlist_poll_at: { type: ['string', 'null'] }
      }
    },
    cookie_status: {
      type: ['object', 'null'],
      additionalProperties: false,
      properties: {
        has_cookie: { type: 'boolean' },
        is_configured: { type: 'boolean' },
        guest_only_discovery: { type: ['boolean', 'null'] },
        misconfigured: { type: ['boolean', 'null'] },
        status: { type: ['string', 'null'] },
        error_code: { type: ['string', 'null'] },
        preview: { type: 'string' },
        zone_routing_mode: { type: 'string' },
        auth_surfaces_unlocked: { type: 'array', items: { type: 'string' } },
        zero_cookie_surfaces: { type: 'array', items: { type: 'string' } },
        source: { type: 'string' },
        cookie_health: { type: ['string', 'null'] },
        cookie_checked_at: { type: ['string', 'null'] },
        cookie_last_error: { type: ['string', 'null'] }
      }
    },
    surfaces_catalog: {
      type: ['array', 'null'],
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          label: { type: 'string' },
          endpoint: { type: 'string' },
          cookie_zone: { type: 'string' },
          guest_fallback_supported: { type: 'boolean' },
          default_enabled: { type: 'boolean' },
          default_max_pages: { type: 'integer' }
        }
      }
    },
    valid_upload_provenance: {
      type: ['array', 'null'],
      items: { type: 'string' }
    },
    l1_interests_catalog: {
      type: ['array', 'null'],
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          slug: { type: 'string' },
          label: { type: 'string' }
        }
      }
    },
    supported_trend_types: {
      type: ['array', 'null'],
      items: { type: 'string' }
    },
    supported_countries: {
      type: ['array', 'null'],
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          code: { type: 'string' },
          label: { type: 'string' }
        }
      }
    },
    valid_watchlist_sweep_intervals: {
      type: ['array', 'null'],
      items: { type: 'integer' }
    },
    valid_newborn_cadence_days: {
      type: ['array', 'null'],
      items: { type: 'integer' }
    },
    valid_taxonomy_refresh_days: {
      type: ['array', 'null'],
      items: { type: 'integer' }
    },
    valid_taxonomy_annotation_cooldown_days: {
      type: ['array', 'null'],
      items: { type: 'integer' }
    },
    valid_taxonomy_unmapped_retry_days: {
      type: ['array', 'null'],
      items: { type: 'integer' }
    },
    valid_taxonomy_min_annotation_pins: {
      type: ['array', 'null'],
      items: { type: 'integer' }
    },
    valid_related_pin_engine_modes: {
      type: ['array', 'null'],
      items: { type: 'string' }
    },
    valid_default_capsule_modes: {
      type: ['array', 'null'],
      items: { type: 'string' }
    },
    valid_empty_annotation_retry_days: {
      type: ['array', 'null'],
      items: { type: 'integer' }
    },
    settings: {
      type: ['object', 'null'],
      additionalProperties: false,
      properties: {
        workspace_id: { type: 'integer' },
        max_pin_age_days: { type: ['integer', 'null'] },
        min_repin_count: { type: ['integer', 'null'] },
        min_save_count: { type: ['integer', 'null'] },
        default_serp_top_n: { type: ['integer', 'null'] },
        auto_track_serp_creators: { type: ['boolean', 'null'] },
        guest_only_discovery: { type: ['boolean', 'null'] },
        default_newborn_cadence_days: { type: ['integer', 'null'] },
        default_taxonomy_refresh_days: { type: ['integer', 'null'] },
        taxonomy_annotation_cooldown_days: { type: ['integer', 'null'] },
        taxonomy_unmapped_retry_days: { type: ['integer', 'null'] },
        taxonomy_daily_harvest_limit: { type: ['integer', 'null'] },
        taxonomy_interactive_sync_limit: { type: ['integer', 'null'] },
        taxonomy_min_annotation_pins: { type: ['integer', 'null'] },
        taxonomy_scope_include_related: { type: ['boolean', 'null'] },
        empty_annotation_retry_enabled: { type: ['boolean', 'null'] },
        empty_annotation_retry_days: { type: ['integer', 'null'] },
        watchlist_daily_metrics_enabled: { type: ['boolean', 'null'] },
        watchlist_full_sweep_enabled: { type: ['boolean', 'null'] },
        watchlist_sweep_interval_days: { type: ['integer', 'null'] },
        watchlist_pins_auto_related_enabled: { type: ['boolean', 'null'] },
        watchlist_pins_related_limit: { type: ['integer', 'null'] },
        execution_mode: { type: ['string', 'null'] },
        default_capsule_mode: { type: ['string', 'null'] },
        extraction_targets: {
          type: ['object', 'null'],
          additionalProperties: false,
          properties: {
            search: EXTRACTION_SURFACE_TARGET_SCHEMA,
            boards: {
              type: ['object', 'null'],
              additionalProperties: false,
              properties: {
                enabled: { type: 'boolean' },
                max_boards: { type: 'integer' },
                target_pins_per_board: { type: 'integer' }
              }
            },
            idea_page: EXTRACTION_SURFACE_TARGET_SCHEMA,
            home_feed: EXTRACTION_SURFACE_TARGET_SCHEMA,
            related_pins: EXTRACTION_SURFACE_TARGET_SCHEMA
          }
        },
        pin_graph_rules: PIN_GRAPH_RULES_SCHEMA,
        related_pins_status: RELATED_PINS_STATUS_SCHEMA,
        has_cookie: { type: ['boolean', 'null'] },
        cookie_health: { type: ['string', 'null'] },
        cookie_checked_at: { type: ['string', 'null'] },
        cookie_last_error: { type: ['string', 'null'] },
        updated_at: { type: ['string', 'null'] }
      }
    }
  }
};

export const WATCHLIST_GET_200_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    success: { type: 'boolean' },
    workspace_id: { type: 'integer' },
    valid_entity_types: {
      type: ['array', 'null'],
      items: { type: 'string' }
    },
    valid_sweep_modes: {
      type: ['array', 'null'],
      items: { type: 'string' }
    },
    valid_creator_tracking_modes: {
      type: ['array', 'null'],
      items: { type: 'string' }
    },
    counts: {
      type: 'object',
      additionalProperties: true,
      properties: {
        all: { type: 'integer' },
        creator: { type: 'integer' },
        domain: { type: 'integer' },
        pin: { type: 'integer' }
      }
    },
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: true,
        properties: {
          id: { type: ['integer', 'null'] },
          workspace_id: { type: 'integer' },
          entity_type: { type: 'string' },
          entity_key: { type: 'string' },
          sweep_mode: { type: ['string', 'null'] },
          creator_tracking_mode: { type: ['string', 'null'] },
          is_paused: { type: ['boolean', 'null'] },
          last_swept_at: { type: ['string', 'null'] },
          next_sweep_at: { type: ['string', 'null'] },
          notes: { type: ['string', 'null'] },
          added_from_folder_id: { type: ['integer', 'null'] },
          creator_display_name: { type: ['string', 'null'] },
          creator_delta_reach_24h: { type: ['number', 'null'] },
          creator_delta_views_24h: { type: ['number', 'null'] },
          pin_title: { type: ['string', 'null'] },
          has_dossier: { type: ['boolean', 'null'] },
          has_domain_dossier: { type: ['boolean', 'null'] },
          related_count: { type: ['integer', 'null'] },
          pin_related_count: { type: ['integer', 'null'] },
          display_label: { type: ['string', 'null'] },
          is_active: { type: ['boolean', 'null'] },
          added_at: { type: ['string', 'null'] },
          created_at: { type: ['string', 'null'] },
          updated_at: { type: ['string', 'null'] },
          campaigns: {
            type: ['array', 'null'],
            items: {
              type: 'object',
              additionalProperties: true
            }
          }
        }
      }
    }
  }
};

export const FOLDER_DETAIL_200_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    success: { type: 'boolean' },
    folder: {
      type: ['object', 'null'],
      additionalProperties: true,
      properties: {
        id: { type: 'integer' },
        workspace_id: { type: ['integer', 'null'] },
        name: { type: ['string', 'null'] },
        description: { type: ['string', 'null'] },
        color: { type: ['string', 'null'] },
        icon: { type: ['string', 'null'] },
        serp_top_n: { type: ['integer', 'null'] },
        effective_serp_top_n: { type: ['integer', 'null'] },
        serp_crawl_enabled: { type: ['boolean', 'null'] },
        newborn_crawl_enabled: { type: ['boolean', 'null'] },
        newborn_cadence_days: { type: ['integer', 'null'] },
        effective_newborn_cadence_days: { type: ['integer', 'null'] },
        newborn_last_hunted_at: { type: ['string', 'null'] },
        newborn_next_hunt_at: { type: ['string', 'null'] },
        auto_track_serp_creators: { type: ['boolean', 'null'] },
        velocity_tracking_enabled: { type: ['boolean', 'null'] },
        taxonomy_refresh_days: { type: ['integer', 'null'] },
        effective_taxonomy_refresh_days: { type: ['integer', 'null'] },
        taxonomy_scope_include_related: { type: ['boolean', 'null'] },
        effective_taxonomy_scope_include_related: { type: ['boolean', 'null'] },
        taxonomy_last_synced_at: { type: ['string', 'null'] },
        taxonomy_terms_count: { type: ['integer', 'null'] },
        keyword_count: { type: ['integer', 'null'] },
        item_count: { type: ['integer', 'null'] },
        creator_count: { type: ['integer', 'null'] },
        discovered_creator_count: { type: ['integer', 'null'] },
        pinned_domain_count: { type: ['integer', 'null'] },
        domain_count: { type: ['integer', 'null'] },
        pin_count: { type: ['integer', 'null'] },
        unique_pins_count: { type: ['integer', 'null'] },
        total_unique_pins: { type: ['integer', 'null'] },
        active_pins_count: { type: ['integer', 'null'] },
        vault_pins_count: { type: ['integer', 'null'] },
        tracked_only_pins_count: { type: ['integer', 'null'] },
        newborn_inbox_count: { type: ['integer', 'null'] },
        promoted_ads_count: { type: ['integer', 'null'] },
        pin_graph_seeds_count: { type: ['integer', 'null'] },
        pin_graph_rules: { type: ['object', 'null'], additionalProperties: true },
        metadata: { type: ['object', 'null'], additionalProperties: true },
        items: {
          type: ['array', 'null'],
          items: { type: 'object', additionalProperties: true }
        }
      }
    }
  }
};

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

export const WORKSPACE_SETTINGS_200_SCHEMA = {
  type: 'object',
  additionalProperties: true,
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
    related_pins_status: { type: ['object', 'null'], additionalProperties: true },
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
      additionalProperties: true,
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
        extraction_targets: { type: ['object', 'null'], additionalProperties: true },
        pin_graph_rules: { type: ['object', 'null'], additionalProperties: true },
        related_pins_status: { type: ['object', 'null'], additionalProperties: true },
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

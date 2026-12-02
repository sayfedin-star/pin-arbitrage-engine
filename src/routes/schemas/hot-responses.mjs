/**
 * src/routes/schemas/hot-responses.mjs
 *
 * Layer-5a `fast-json-stringify` JSON Response Schemas for hot API endpoints.
 * Zero local imports.
 *
 * Every object and nested object schema explicitly enables `additionalProperties: true`
 * so Fastify's compiled serializer preserves all legitimate dynamic fields required
 * by UI studios and behavioral tests while accelerating hot-path serialization.
 */

export const HEALTH_RESPONSE_200_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean' },
    status: { type: 'string' },
    server: { type: 'string' },
    database: { type: 'string' },
    database_pool: { type: ['object', 'null'], additionalProperties: true },
    pool: { type: ['object', 'null'], additionalProperties: true },
    topology: { type: 'string' },
    commit: { type: 'string' },
    uptime_seconds: { type: 'number' },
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
    settings: {
      type: 'object',
      additionalProperties: true,
      properties: {
        workspace_id: { type: 'integer' },
        max_pin_age_days: { type: 'integer' },
        min_repin_count: { type: 'integer' },
        min_save_count: { type: 'integer' },
        default_serp_top_n: { type: 'integer' },
        execution_mode: { type: 'string' },
        extraction_targets: { type: ['object', 'null'], additionalProperties: true },
        pin_graph_rules: { type: ['object', 'null'], additionalProperties: true },
        has_cookie: { type: 'boolean' },
        cookie_health: { type: ['string', 'null'] },
        cookie_checked_at: { type: ['string', 'null'] },
        cookie_last_error: { type: ['string', 'null'] },
        rule_profiles: { type: ['array', 'null'] },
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
      type: 'array',
      items: { type: 'string' }
    },
    valid_creator_tracking_modes: {
      type: 'array',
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
          creator_tracking_mode: { type: ['string', 'null'] },
          notes: { type: ['string', 'null'] },
          added_from_folder_id: { type: ['integer', 'null'] },
          display_label: { type: ['string', 'null'] },
          is_active: { type: 'boolean' },
          added_at: { type: ['string', 'null'] },
          created_at: { type: ['string', 'null'] },
          updated_at: { type: ['string', 'null'] },
          campaigns: {
            type: 'array',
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

/**
 * src/routes/schemas/hot-responses.mjs
 *
 * Layer-5a `fast-json-stringify` JSON Response Schemas for hot API endpoints.
 * Preserves every strict closed-object schema (`WORKSPACE_SETTINGS_200_SCHEMA`)
 * and every open-object response contract with nullable union safety.
 */

import {
  BOOL,
  STR,
  INT,
  NUM,
  NULLABLE_STR,
  NULLABLE_NUM,
  NULLABLE_INT,
  NULLABLE_BOOL,
  STR_ARRAY,
  NULLABLE_STR_ARRAY,
  NULLABLE_INT_ARRAY,
  FLEX_OBJ,
  FLEX_OBJ_ARRAY,
  WORKSPACE_ID_INT_PROP,
  propsOf,
  openObject,
  closedObject,
  openArrayOf
} from './shared-primitives.mjs';

const DISK_TOP_TABLE_SCHEMA = openObject({
  table_name: STR,
  ...propsOf(NUM, ['total_bytes', 'table_bytes', 'index_bytes', 'estimated_rows'])
});

const DISK_TELEMETRY_SCHEMA = openObject({
  available: BOOL,
  ...propsOf(NULLABLE_NUM, ['total_bytes', 'used_bytes', 'free_bytes', 'usage_pct', 'database_size_bytes']),
  alert_level: STR,
  thresholds: openObject(propsOf(INT, ['warning_pct', 'critical_pct']), { nullable: true }),
  top_tables: { type: 'array', items: DISK_TOP_TABLE_SCHEMA },
  collected_at: NULLABLE_STR
}, { nullable: true });

export const HEALTH_RESPONSE_200_SCHEMA = openObject({
  success: BOOL,
  ...propsOf(STR, ['status', 'server', 'database', 'topology', 'commit', 'timestamp']),
  ...propsOf(FLEX_OBJ, ['database_pool', 'pool']),
  uptime_seconds: NUM,
  ...propsOf(INT, ['active_http_requests', 'active_db_bridge_sockets', 'seconds_since_last_request']),
  background_queue: openObject(propsOf(INT, ['pending', 'active', 'max_pending']), { nullable: true }),
  disk: DISK_TELEMETRY_SCHEMA,
  error: NULLABLE_STR
});

export const WORKSPACE_STORAGE_200_SCHEMA = openObject({
  success: BOOL,
  ...WORKSPACE_ID_INT_PROP,
  retention: openObject({
    retention_enabled: BOOL,
    retention_days: INT,
    newborn_max_daily_campaigns: NULLABLE_INT
  }, { nullable: true }),
  disk: DISK_TELEMETRY_SCHEMA
});

export const WORKSPACE_RETENTION_PRUNE_200_SCHEMA = openObject({
  success: BOOL,
  ...WORKSPACE_ID_INT_PROP,
  mode: STR,
  dry_run: BOOL,
  retention_days: NULLABLE_INT,
  budget_exhausted: BOOL,
  classes: openObject({
    class_a: FLEX_OBJ,
    class_b: FLEX_OBJ,
    class_c: FLEX_OBJ
  }, { nullable: true }),
  totals: openObject(propsOf(INT, ['class_a', 'class_b', 'class_c', 'total']), { nullable: true })
});

export const WORKSPACES_LIST_200_SCHEMA = openObject({
  success: BOOL,
  active_workspace_id: INT,
  workspaces: openArrayOf({
    id: INT,
    ...propsOf(STR, ['name', 'slug']),
    ...propsOf(NULLABLE_STR, ['icon', 'created_at', 'updated_at']),
    is_default: BOOL,
    owner_user_id: NULLABLE_INT,
    campaign_count: INT
  })
});

const SHARED_PIN_GRAPH_RULE_PROPS = {
  linkless_only: BOOL,
  ...propsOf(INT, ['min_saves', 'min_repins', 'max_pin_age_days', 'max_pages', 'seed_dedup_days']),
  ...propsOf(STR, ['match_mode', 'engine_mode'])
};

const PIN_GRAPH_RULES_SCHEMA = closedObject(SHARED_PIN_GRAPH_RULE_PROPS, { nullable: true });

const RELATED_PINS_STATUS_SCHEMA = closedObject({
  enabled: BOOL,
  ...SHARED_PIN_GRAPH_RULE_PROPS
}, { nullable: true });

const EXTRACTION_SURFACE_TARGET_SCHEMA = closedObject({
  enabled: BOOL,
  target_pins: INT
}, { nullable: true });

const SHARED_WORKSPACE_SETTING_PROPS = {
  ...propsOf(NULLABLE_BOOL, [
    'guest_only_discovery', 'taxonomy_scope_include_related',
    'empty_annotation_retry_enabled', 'watchlist_daily_metrics_enabled',
    'watchlist_full_sweep_enabled', 'watchlist_pins_auto_related_enabled',
    'retention_enabled'
  ]),
  ...propsOf(NULLABLE_INT, [
    'default_taxonomy_refresh_days', 'taxonomy_annotation_cooldown_days',
    'taxonomy_unmapped_retry_days', 'taxonomy_min_annotation_pins',
    'empty_annotation_retry_days', 'watchlist_sweep_interval_days',
    'watchlist_pins_related_limit', 'auth_max_concurrent_shards_per_cookie',
    'newborn_max_daily_campaigns', 'retention_days'
  ]),
  default_capsule_mode: NULLABLE_STR,
  pin_graph_rules: PIN_GRAPH_RULES_SCHEMA,
  related_pins_status: RELATED_PINS_STATUS_SCHEMA
};

const ZONE_A_GUARD_SCHEMA = closedObject({
  daily_requests: INT,
  daily_date: NULLABLE_STR,
  cooldown_until: NULLABLE_STR,
  is_cooling_down: BOOL,
  parallel_mode: BOOL,
  ...propsOf(NULLABLE_INT, ['pool_size', 'healthy_count', 'cooling_count', 'expired_count'])
}, { nullable: true });

const POOL_COOKIE_ITEM_PROPS = {
  id: INT,
  ...WORKSPACE_ID_INT_PROP,
  label: STR,
  is_enabled: BOOL,
  cookie_health: STR,
  ...propsOf(NULLABLE_STR, ['cookie_checked_at', 'cookie_last_error', 'auth_cooldown_until', 'auth_daily_date', 'created_at', 'updated_at']),
  is_cooling_down: BOOL,
  ...propsOf(INT, ['cooldown_remaining_sec', 'auth_daily_requests'])
};

const POOL_COOKIE_ITEM_SCHEMA = closedObject(POOL_COOKIE_ITEM_PROPS, { nullable: true });

const POOL_PROBE_RESULT_ITEM_SCHEMA = closedObject({
  cookie_id: INT,
  label: NULLABLE_STR,
  is_valid: BOOL,
  inconclusive: BOOL,
  cookie_health: STR,
  ...propsOf(NULLABLE_STR, ['cookie_checked_at', 'cookie_last_error'])
});

const COOKIE_STATUS_SHARED_PROPS = {
  success: BOOL,
  ...WORKSPACE_ID_INT_PROP,
  ...propsOf(BOOL, ['has_cookie', 'is_configured']),
  ...propsOf(NULLABLE_BOOL, ['guest_only_discovery', 'misconfigured', 'is_valid', 'inconclusive']),
  ...propsOf(NULLABLE_STR, ['status', 'error_code', 'cookie_health', 'cookie_checked_at', 'cookie_last_error', 'preview']),
  zone_routing_mode: STR,
  ...propsOf(NULLABLE_INT, [
    'pool_size', 'enabled_count', 'healthy_count', 'cooling_count', 'expired_count',
    'auth_max_concurrent_shards_per_cookie', 'deleted_id', 'deleted_count'
  ]),
  zone_a_guard: ZONE_A_GUARD_SCHEMA,
  cookie: POOL_COOKIE_ITEM_SCHEMA,
  results: { type: ['array', 'null'], items: POOL_PROBE_RESULT_ITEM_SCHEMA }
};

export const WORKSPACE_COOKIE_STATUS_200_SCHEMA = closedObject(COOKIE_STATUS_SHARED_PROPS);

export const WORKSPACE_COOKIES_LIST_200_SCHEMA = closedObject({
  ...COOKIE_STATUS_SHARED_PROPS,
  cookies: { type: 'array', items: closedObject(POOL_COOKIE_ITEM_PROPS) }
});

export const WORKSPACE_SETTINGS_200_SCHEMA = closedObject({
  success: BOOL,
  ...WORKSPACE_ID_INT_PROP,
  ...SHARED_WORKSPACE_SETTING_PROPS,
  schedule: closedObject({
    ...propsOf(BOOL, ['auto_track_enabled', 'in_target_window', 'cooldown_active', 'discovery_due', 'watchlist_poll_due']),
    cadence: STR,
    ...propsOf(NUM, ['interval_minutes', 'watchlist_poll_interval_minutes']),
    ...propsOf(INT, ['current_utc_hour', 'cooldown_remaining_seconds']),
    target_window_utc: closedObject(propsOf(INT, ['start_hour', 'end_hour'])),
    ...propsOf(NULLABLE_STR, ['last_discovery_run_at', 'last_watchlist_poll_at', 'next_discovery_at', 'next_watchlist_poll_at'])
  }, { nullable: true }),
  cookie_status: closedObject({
    ...propsOf(BOOL, ['has_cookie', 'is_configured']),
    ...propsOf(NULLABLE_BOOL, ['guest_only_discovery', 'misconfigured']),
    ...propsOf(NULLABLE_STR, ['status', 'error_code', 'cookie_health', 'cookie_checked_at', 'cookie_last_error']),
    ...propsOf(STR, ['preview', 'zone_routing_mode', 'source']),
    ...propsOf(STR_ARRAY, ['auth_surfaces_unlocked', 'zero_cookie_surfaces']),
    ...propsOf(NULLABLE_INT, ['pool_size', 'enabled_count', 'healthy_count', 'cooling_count', 'expired_count'])
  }, { nullable: true }),
  zone_a_guard: ZONE_A_GUARD_SCHEMA,
  ...propsOf(NULLABLE_STR_ARRAY, [
    'valid_related_pin_engine_modes', 'valid_default_capsule_modes'
  ]),
  ...propsOf(NULLABLE_INT_ARRAY, [
    'valid_watchlist_sweep_intervals', 'valid_newborn_cadence_days',
    'valid_taxonomy_refresh_days', 'valid_taxonomy_annotation_cooldown_days',
    'valid_taxonomy_unmapped_retry_days', 'valid_taxonomy_min_annotation_pins',
    'valid_empty_annotation_retry_days'
  ]),
  settings: closedObject({
    ...WORKSPACE_ID_INT_PROP,
    ...propsOf(NULLABLE_INT, [
      'max_pin_age_days', 'min_repin_count', 'min_save_count', 'default_serp_top_n', 'default_newborn_cadence_days',
      'pool_size', 'enabled_count', 'healthy_count', 'cooling_count', 'expired_count'
    ]),
    auto_track_serp_creators: NULLABLE_BOOL,
    ...SHARED_WORKSPACE_SETTING_PROPS,
    execution_mode: NULLABLE_STR,
    extraction_targets: closedObject({
      search: EXTRACTION_SURFACE_TARGET_SCHEMA,
      boards: closedObject({
        enabled: BOOL,
        max_boards_per_keyword: INT,
        target_pins_per_board: INT
      }, { nullable: true }),
      idea_page: EXTRACTION_SURFACE_TARGET_SCHEMA,
      home_feed: EXTRACTION_SURFACE_TARGET_SCHEMA
    }, { nullable: true }),
    has_cookie: NULLABLE_BOOL,
    ...propsOf(NULLABLE_STR, ['cookie_health', 'cookie_checked_at', 'cookie_last_error', 'updated_at'])
  }, { nullable: true })
});

export const WATCHLIST_GET_200_SCHEMA = openObject({
  success: BOOL,
  ...WORKSPACE_ID_INT_PROP,
  ...propsOf(NULLABLE_STR_ARRAY, ['valid_entity_types', 'valid_sweep_modes', 'valid_creator_tracking_modes', 'watched_domains']),
  counts: openObject(propsOf(INT, ['all', 'creator', 'domain', 'pin'])),
  items: openArrayOf({
    ...WORKSPACE_ID_INT_PROP,
    ...propsOf(STR, ['entity_type', 'entity_key']),
    ...propsOf(NULLABLE_INT, [
      'id', 'added_from_folder_id', 'competitor_id', 'related_count', 'pin_related_count',
      'creator_total_pins', 'creator_total_boards', 'creator_follower_count',
      'creator_delta_pins_24h', 'creator_delta_boards_24h', 'creator_activity_days',
      'domain_total_pins'
    ]),
    ...propsOf(NULLABLE_STR, [
      'sweep_mode', 'creator_tracking_mode', 'last_swept_at', 'next_sweep_at',
      'notes', 'creator_display_name', 'creator_avatar_url', 'creator_website_url',
      'creator_verified_domain', 'linked_watched_domain',
      'creator_last_pin_at', 'creator_last_pin_source', 'creator_activity_bucket',
      'creator_activity_label', 'creator_last_synced_at',
      'creator_profile_status', 'creator_deleted_at',
      'pin_title', 'pin_image_url', 'pin_domain', 'pin_status', 'pin_deleted_at', 'domain_ad_network',
      'display_label', 'added_at', 'created_at', 'updated_at'
    ]),
    ...propsOf(NULLABLE_BOOL, ['is_paused', 'has_dossier', 'has_domain_dossier', 'is_active', 'creator_is_removed_404', 'creator_is_personal', 'has_creator_studio', 'pin_is_removed_404']),
    ...propsOf(NULLABLE_NUM, [
      'creator_monthly_reach', 'creator_profile_views',
      'creator_delta_reach_24h', 'creator_delta_views_24h',
      'creator_reach_delta_7d', 'creator_views_delta_7d',
      'pin_save_count', 'pin_repin_count', 'pin_daily_save_velocity', 'pin_daily_repin_velocity',
      'pin_delta_saves_24h', 'pin_delta_repins_24h',
      'domain_total_saves', 'domain_daily_saves_velocity', 'domain_age_years'
    ]),
    ...propsOf(NULLABLE_STR_ARRAY, ['tags', 'creator_verified_domains', 'linked_watched_domains']),
    campaigns: FLEX_OBJ_ARRAY
  })
});

export const FOLDER_DETAIL_200_SCHEMA = openObject({
  success: BOOL,
  folder: openObject({
    id: INT,
    ...propsOf(NULLABLE_INT, [
      'workspace_id', 'source_cluster_id', 'serp_top_n', 'effective_serp_top_n', 'newborn_cadence_days',
      'effective_newborn_cadence_days', 'taxonomy_refresh_days', 'effective_taxonomy_refresh_days',
      'taxonomy_terms_count', 'keyword_count', 'item_count', 'creator_count',
      'discovered_creator_count', 'pinned_domain_count', 'domain_count', 'pin_count',
      'unique_pins_count', 'total_unique_pins', 'active_pins_count', 'vault_pins_count',
      'newborn_inbox_count', 'promoted_ads_count', 'pin_graph_seeds_count'
    ]),
    header_counts: openObject(propsOf(NULLABLE_INT, [
      'unique_pins_count', 'promoted_ads_count', 'keyword_count', 'taxonomy_terms_count',
      'discovered_creator_count', 'domain_count', 'pinned_domain_count',
      'newborn_inbox_count', 'pin_graph_seeds_count'
    ]), { nullable: true }),
    ...propsOf(NULLABLE_STR, [
      'name', 'description', 'color', 'icon', 'newborn_last_hunted_at',
      'newborn_next_hunt_at', 'taxonomy_last_synced_at'
    ]),
    ...propsOf(NULLABLE_BOOL, [
      'serp_crawl_enabled', 'newborn_crawl_enabled', 'auto_track_serp_creators',
      'velocity_tracking_enabled', 'taxonomy_scope_include_related', 'effective_taxonomy_scope_include_related'
    ]),
    ...propsOf(FLEX_OBJ, ['pin_graph_rules', 'metadata'])
  }, { nullable: true })
});

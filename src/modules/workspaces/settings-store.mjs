/**
 * Workspace Settings Persistence Store (`src/modules/workspaces/settings-store.mjs`)
 *
 * Layer-3 module handling DB reads and validated upserts for `workspace_settings` (< 400 LOC).
 */

import { jsonbParam } from '../../db/client.mjs';
import { invalidateWorkspaceCaches } from '../../lib/cache-registry.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_SETTINGS,
  VALID_RELATED_PIN_ENGINE_MODES,
  parsePositiveWorkspaceId,
  normalizeWatchlistSweepInterval,
  normalizeWatchlistPinsRelatedLimit,
  normalizeNewbornCadenceDays,
  normalizeTaxonomyRefreshDays,
  normalizeTaxonomyAnnotationCooldownDays,
  normalizeTaxonomyUnmappedRetryDays,
  normalizeTaxonomyDailyHarvestLimit,
  normalizeTaxonomyInteractiveSyncLimit,
  normalizeTaxonomyMinAnnotationPins,
  normalizeTaxonomyScopeIncludeRelated,
  normalizeEmptyAnnotationRetryEnabled,
  normalizeEmptyAnnotationRetryDays,
  normalizeDefaultCapsuleMode,
  normalizeExtractionTargets,
  normalizePinGraphRules,
  buildRelatedPinsStatus
} from './settings-helpers.mjs';
import {
  assertWorkspaceSettingsPatchObjects,
  extractExtraExtractionTargetKeys,
  syncNewbornSettingsJsonFromWorkspace
} from './settings-stage1-helpers.mjs';
import {
  decryptWorkspaceCookieValue,
  formatResolvedActiveCookie
} from './cookie-vault.mjs';

const VALID_EXECUTION_MODES = new Set(['auto', 'direct', 'fleet']);

function buildDefaultWorkspaceSettings(wid, { includeCookieDefaults = true } = {}) {
  const pinGraphRules = normalizePinGraphRules();
  return {
    ...DEFAULT_WORKSPACE_SETTINGS,
    extraction_targets: normalizeExtractionTargets(),
    pin_graph_rules: pinGraphRules,
    related_pins_status: buildRelatedPinsStatus(pinGraphRules),
    workspace_id: wid,
    ...(includeCookieDefaults
      ? { has_cookie: false, cookie_health: 'missing', cookie_checked_at: null, cookie_last_error: null }
      : {})
  };
}

function normalizeExecutionMode(raw, fallback = 'fleet') {
  const mode = String(raw ?? fallback ?? 'fleet').trim().toLowerCase();
  return VALID_EXECUTION_MODES.has(mode) ? mode : 'fleet';
}

function parseOptionalBoolean(patch, key, fallback) {
  const val = patch?.[key];
  if (val !== undefined && val !== null && typeof val !== 'boolean') {
    throw Object.assign(new Error(`${key} must be a boolean.`), { status: 400, statusCode: 400 });
  }
  return typeof val === 'boolean' ? val : Boolean(fallback);
}

function parseJsonObjectSafe(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
    } catch (_) {
      return {};
    }
  }
  return {};
}

function clampProjectedInt(val, fallback, min, max) {
  if (val === undefined || val === null || val === '' || typeof val === 'boolean') return fallback;
  const n = Math.round(Number(val));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

/**
 * Strictly allowlisted `workspace_settings` wire projector.
 * [INVARIANT: ZERO-SECRET-LEAK] NEVER exposes `pinterest_cookie_enc`, `rawCookie`, or `newborn_settings`.
 */
function projectWorkspaceSettingsRow(row, wid, fallback = null) {
  if (!row) return buildDefaultWorkspaceSettings(wid, { includeCookieDefaults: true });
  const fb = fallback || DEFAULT_WORKSPACE_SETTINGS;
  const hasCookie = Boolean(
    row.has_cookie ?? (typeof row.pinterest_cookie_enc === 'string' && row.pinterest_cookie_enc.length > 0)
  );
  const rawExtTargets = parseJsonObjectSafe(row.extraction_targets);
  const pickExt = (extKey, rowKey = extKey) => (
    rawExtTargets[extKey] !== undefined && rawExtTargets[extKey] !== null ? rawExtTargets[extKey] : row[rowKey]
  );
  const defaultTaxonomyRefreshDays = normalizeTaxonomyRefreshDays(pickExt('taxonomy_refresh_days', 'default_taxonomy_refresh_days'), fb.default_taxonomy_refresh_days ?? 7);
  const taxonomyAnnotationCooldownDays = normalizeTaxonomyAnnotationCooldownDays(pickExt('taxonomy_annotation_cooldown_days'), fb.taxonomy_annotation_cooldown_days ?? 60);
  const taxonomyUnmappedRetryDays = normalizeTaxonomyUnmappedRetryDays(pickExt('taxonomy_unmapped_retry_days'), fb.taxonomy_unmapped_retry_days ?? 30);
  const taxonomyDailyHarvestLimit = normalizeTaxonomyDailyHarvestLimit(pickExt('taxonomy_daily_harvest_limit'), fb.taxonomy_daily_harvest_limit ?? 1500);
  const taxonomyInteractiveSyncLimit = normalizeTaxonomyInteractiveSyncLimit(pickExt('taxonomy_interactive_sync_limit'), fb.taxonomy_interactive_sync_limit ?? 5000);
  const taxonomyMinAnnotationPins = normalizeTaxonomyMinAnnotationPins(pickExt('taxonomy_min_annotation_pins'), fb.taxonomy_min_annotation_pins ?? 1);
  const taxonomyScopeIncludeRelated = normalizeTaxonomyScopeIncludeRelated(
    rawExtTargets.taxonomy_scope_include_related !== undefined ? rawExtTargets.taxonomy_scope_include_related : row.taxonomy_scope_include_related,
    fb.taxonomy_scope_include_related ?? true
  );
  const emptyAnnotationRetryEnabled = normalizeEmptyAnnotationRetryEnabled(
    rawExtTargets.empty_annotation_retry_enabled !== undefined ? rawExtTargets.empty_annotation_retry_enabled : row.empty_annotation_retry_enabled,
    fb.empty_annotation_retry_enabled ?? true
  );
  const emptyAnnotationRetryDays = normalizeEmptyAnnotationRetryDays(
    pickExt('empty_annotation_retry_days'),
    fb.empty_annotation_retry_days ?? 7
  );
  const defaultCapsuleMode = normalizeDefaultCapsuleMode(
    pickExt('default_capsule_mode'),
    fb.default_capsule_mode ?? 'smart_compound'
  );
  const pinGraphRules = normalizePinGraphRules(row.pin_graph_rules, fb.pin_graph_rules);
  const pickBool = (key, def) => (typeof row[key] === 'boolean' ? row[key] : Boolean(fb[key] ?? def));
  return {
    ...DEFAULT_WORKSPACE_SETTINGS,
    workspace_id: Number(row.workspace_id ?? wid),
    max_pin_age_days: clampProjectedInt(row.max_pin_age_days, fb.max_pin_age_days ?? 30, 1, 3650),
    min_repin_count: clampProjectedInt(row.min_repin_count, fb.min_repin_count ?? 1500, 0, 10_000_000),
    min_save_count: clampProjectedInt(row.min_save_count, fb.min_save_count ?? 0, 0, 10_000_000),
    default_serp_top_n: clampProjectedInt(row.default_serp_top_n, fb.default_serp_top_n ?? 25, 5, 100),
    auto_track_serp_creators: pickBool('auto_track_serp_creators', true),
    guest_only_discovery: pickBool('guest_only_discovery', false),
    default_newborn_cadence_days: normalizeNewbornCadenceDays(row.default_newborn_cadence_days, fb.default_newborn_cadence_days ?? 10),
    default_taxonomy_refresh_days: defaultTaxonomyRefreshDays,
    taxonomy_annotation_cooldown_days: taxonomyAnnotationCooldownDays,
    taxonomy_unmapped_retry_days: taxonomyUnmappedRetryDays,
    taxonomy_daily_harvest_limit: taxonomyDailyHarvestLimit,
    taxonomy_interactive_sync_limit: taxonomyInteractiveSyncLimit,
    taxonomy_min_annotation_pins: taxonomyMinAnnotationPins,
    taxonomy_scope_include_related: taxonomyScopeIncludeRelated,
    empty_annotation_retry_enabled: emptyAnnotationRetryEnabled,
    empty_annotation_retry_days: emptyAnnotationRetryDays,
    watchlist_daily_metrics_enabled: pickBool('watchlist_daily_metrics_enabled', true),
    watchlist_full_sweep_enabled: pickBool('watchlist_full_sweep_enabled', true),
    watchlist_sweep_interval_days: normalizeWatchlistSweepInterval(row.watchlist_sweep_interval_days, fb.watchlist_sweep_interval_days ?? 7),
    watchlist_pins_auto_related_enabled: pickBool('watchlist_pins_auto_related_enabled', false),
    watchlist_pins_related_limit: normalizeWatchlistPinsRelatedLimit(row.watchlist_pins_related_limit, fb.watchlist_pins_related_limit ?? 30),
    execution_mode: normalizeExecutionMode(row.execution_mode, fb.execution_mode),
    default_capsule_mode: defaultCapsuleMode,
    extraction_targets: normalizeExtractionTargets(rawExtTargets, fb.extraction_targets),
    pin_graph_rules: pinGraphRules,
    related_pins_status: buildRelatedPinsStatus(pinGraphRules),
    has_cookie: hasCookie,
    cookie_health: row.cookie_health || (hasCookie ? 'untested' : 'missing'),
    cookie_checked_at: row.cookie_checked_at || null,
    cookie_last_error: row.cookie_last_error || null,
    ...(row.updated_at !== undefined ? { updated_at: row.updated_at } : {})
  };
}

const BASE_SETTINGS_SELECT_COLS = [
  'workspace_id', 'max_pin_age_days', 'min_repin_count', 'min_save_count', 'default_serp_top_n',
  'auto_track_serp_creators', 'guest_only_discovery', 'default_newborn_cadence_days',
  'watchlist_daily_metrics_enabled', 'watchlist_full_sweep_enabled', 'watchlist_sweep_interval_days',
  'watchlist_pins_auto_related_enabled', 'watchlist_pins_related_limit',
  'execution_mode', 'extraction_targets', 'pin_graph_rules',
  "(pinterest_cookie_enc IS NOT NULL AND pinterest_cookie_enc <> '') AS has_cookie",
  'cookie_health', 'cookie_checked_at', 'cookie_last_error', 'updated_at'
];

async function selectWorkspaceSettingsRow(sql, wid, { includeNewborn = false, includeCookieEnc = false } = {}) {
  const cols = [
    ...BASE_SETTINGS_SELECT_COLS,
    ...(includeNewborn ? ['newborn_settings'] : []),
    ...(includeCookieEnc ? ['pinterest_cookie_enc'] : [])
  ];
  const rows = typeof sql.unsafe === 'function'
    ? await sql`SELECT ${sql.unsafe(cols.join(', '))} FROM workspace_settings WHERE workspace_id = ${wid} LIMIT 1;`
    : await sql`
        SELECT
          workspace_id, max_pin_age_days, min_repin_count, min_save_count, default_serp_top_n,
          auto_track_serp_creators, guest_only_discovery, default_newborn_cadence_days,
          watchlist_daily_metrics_enabled, watchlist_full_sweep_enabled, watchlist_sweep_interval_days,
          watchlist_pins_auto_related_enabled, watchlist_pins_related_limit,
          execution_mode, extraction_targets, pin_graph_rules,
          (pinterest_cookie_enc IS NOT NULL AND pinterest_cookie_enc <> '') AS has_cookie,
          cookie_health, cookie_checked_at, cookie_last_error, updated_at
        FROM workspace_settings
        WHERE workspace_id = ${wid}
        LIMIT 1;
      `;
  return Array.isArray(rows) ? (rows[0] || null) : null;
}

/**
 * Reads unified workspace settings (falling back cleanly to defaults when offline or uninitialized).
 * NEVER selects or attaches `pinterest_cookie_enc`, `rawCookie`, or `newborn_settings`.
 */
export async function getWorkspaceSettings(sql, workspaceId = DEFAULT_WORKSPACE_ID) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (!sql || typeof sql !== 'function') {
    return buildDefaultWorkspaceSettings(wid, { includeCookieDefaults: false });
  }
  const row = await selectWorkspaceSettingsRow(sql, wid);
  return projectWorkspaceSettingsRow(row, wid);
}

/**
 * Single-PK unified loader returning strictly segregated `{ wsSettings, newbornSettings, resolvedCookie }`.
 * - `wsSettings` is allowlist-projected (NEVER includes `pinterest_cookie_enc`, `rawCookie`, or `newborn_settings`).
 * - NEVER swallows PostgreSQL/transport errors (DB failures always propagate).
 */
export async function getWorkspaceSettingsBundle(
  sql,
  workspaceId = DEFAULT_WORKSPACE_ID,
  { includeNewborn = false, includeCookieEnc = false, env = process.env } = {}
) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (!sql || typeof sql !== 'function') {
    return {
      wsSettings: buildDefaultWorkspaceSettings(wid, { includeCookieDefaults: false }),
      newbornSettings: includeNewborn ? null : undefined,
      resolvedCookie: includeCookieEnc
        ? formatResolvedActiveCookie({ rawCookie: '', source: 'none', decryptFailed: false }, wid)
        : null
    };
  }

  const row = await selectWorkspaceSettingsRow(sql, wid, { includeNewborn, includeCookieEnc });
  const wsSettings = projectWorkspaceSettingsRow(row, wid);
  const newbornSettings = includeNewborn
    ? (row
        ? {
            newborn_settings: row.newborn_settings,
            max_pin_age_days: row.max_pin_age_days,
            min_repin_count: row.min_repin_count,
            min_save_count: row.min_save_count,
            guest_only_discovery: row.guest_only_discovery,
            extraction_targets: row.extraction_targets,
            pin_graph_rules: row.pin_graph_rules,
            updated_at: row.updated_at
          }
        : null)
    : undefined;
  const resolvedCookie = includeCookieEnc
    ? formatResolvedActiveCookie(decryptWorkspaceCookieValue(row?.pinterest_cookie_enc, wid, { env }), wid)
    : null;

  return { wsSettings, newbornSettings, resolvedCookie };
}

/**
 * Updates unified workspace settings with strict bounds validation.
 */
export async function updateWorkspaceSettings(sql, workspaceId, patch = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  assertWorkspaceSettingsPatchObjects(patch);
  const rawExistingRow = (sql && typeof sql === 'function')
    ? await selectWorkspaceSettingsRow(sql, wid, { includeNewborn: true })
    : null;
  const current = projectWorkspaceSettingsRow(rawExistingRow, wid);
  const rawExistingExt = parseJsonObjectSafe(rawExistingRow?.extraction_targets);

  const clamp = (val, fallback, min, max) => {
    if (val === undefined || val === null || val === '' || (typeof val !== 'number' && typeof val !== 'string')) return fallback;
    const n = Math.round(Number(val));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };

  const maxPinAgeDays = clamp(patch.max_pin_age_days ?? patch.keyword_settings?.breakout_max_pin_age_days, current.max_pin_age_days, 1, 3650);
  const minRepinCount = clamp(patch.min_repin_count, current.min_repin_count, 0, 10_000_000);
  const minSaveCount = clamp(patch.min_save_count, current.min_save_count, 0, 10_000_000);
  const defaultSerpTopN = clamp(patch.default_serp_top_n, current.default_serp_top_n, 5, 100);
  const autoTrackSerpCreators = parseOptionalBoolean(patch, 'auto_track_serp_creators', current.auto_track_serp_creators ?? true);
  const guestOnlyDiscovery = parseOptionalBoolean(patch, 'guest_only_discovery', current.guest_only_discovery ?? false);
  const defaultNewbornCadenceDays = normalizeNewbornCadenceDays(patch.default_newborn_cadence_days, current.default_newborn_cadence_days ?? 10);
  const watchlistDailyMetricsEnabled = parseOptionalBoolean(patch, 'watchlist_daily_metrics_enabled', current.watchlist_daily_metrics_enabled ?? true);
  const watchlistFullSweepEnabled = parseOptionalBoolean(patch, 'watchlist_full_sweep_enabled', current.watchlist_full_sweep_enabled ?? true);
  const watchlistSweepIntervalDays = normalizeWatchlistSweepInterval(patch.watchlist_sweep_interval_days, current.watchlist_sweep_interval_days);
  const watchlistPinsAutoRelatedEnabled = parseOptionalBoolean(patch, 'watchlist_pins_auto_related_enabled', current.watchlist_pins_auto_related_enabled ?? false);
  const watchlistPinsRelatedLimit = normalizeWatchlistPinsRelatedLimit(patch.watchlist_pins_related_limit, current.watchlist_pins_related_limit ?? 30);

  if (patch.execution_mode !== undefined && patch.execution_mode !== null && typeof patch.execution_mode !== 'string') {
    throw Object.assign(new Error('execution_mode must be a string.'), { status: 400, statusCode: 400 });
  }
  const executionMode = normalizeExecutionMode(patch.execution_mode, current.execution_mode);
  if (patch.pin_graph_rules && typeof patch.pin_graph_rules === 'object' && patch.pin_graph_rules.engine_mode !== undefined && patch.pin_graph_rules.engine_mode !== null && patch.pin_graph_rules.engine_mode !== '') {
    const rawEngine = typeof patch.pin_graph_rules.engine_mode === 'string'
      ? patch.pin_graph_rules.engine_mode.trim().toLowerCase()
      : '';
    if (!VALID_RELATED_PIN_ENGINE_MODES.includes(rawEngine)) {
      throw Object.assign(new Error(`Invalid pin_graph_rules.engine_mode. Allowed values: ${VALID_RELATED_PIN_ENGINE_MODES.join(', ')}`), { status: 400, statusCode: 400 });
    }
  }
  const extractionTargets = normalizeExtractionTargets(patch.extraction_targets, current.extraction_targets);
  const patchExt = (patch.extraction_targets && typeof patch.extraction_targets === 'object') ? patch.extraction_targets : null;
  const pickIncoming = (topKey, extKey = topKey) => (patch[topKey] !== undefined ? patch[topKey] : patchExt?.[extKey]);
  const defaultTaxonomyRefreshDays = normalizeTaxonomyRefreshDays(
    pickIncoming('default_taxonomy_refresh_days', 'taxonomy_refresh_days'),
    current.default_taxonomy_refresh_days ?? 7,
    { strict: true }
  );
  const taxonomyAnnotationCooldownDays = normalizeTaxonomyAnnotationCooldownDays(
    pickIncoming('taxonomy_annotation_cooldown_days'),
    current.taxonomy_annotation_cooldown_days ?? 60,
    { strict: true }
  );
  const taxonomyUnmappedRetryDays = normalizeTaxonomyUnmappedRetryDays(
    pickIncoming('taxonomy_unmapped_retry_days'),
    current.taxonomy_unmapped_retry_days ?? 30,
    { strict: true }
  );
  const taxonomyDailyHarvestLimit = normalizeTaxonomyDailyHarvestLimit(
    pickIncoming('taxonomy_daily_harvest_limit'),
    current.taxonomy_daily_harvest_limit ?? 1500,
    { strict: true }
  );
  const taxonomyInteractiveSyncLimit = normalizeTaxonomyInteractiveSyncLimit(
    pickIncoming('taxonomy_interactive_sync_limit'),
    current.taxonomy_interactive_sync_limit ?? 5000,
    { strict: true }
  );
  const taxonomyMinAnnotationPins = normalizeTaxonomyMinAnnotationPins(
    pickIncoming('taxonomy_min_annotation_pins'),
    current.taxonomy_min_annotation_pins ?? 1,
    { strict: true }
  );
  const taxonomyScopeIncludeRelated = normalizeTaxonomyScopeIncludeRelated(
    pickIncoming('taxonomy_scope_include_related'),
    current.taxonomy_scope_include_related ?? true,
    { strict: true }
  );
  const emptyAnnotationRetryEnabled = normalizeEmptyAnnotationRetryEnabled(
    pickIncoming('empty_annotation_retry_enabled'),
    current.empty_annotation_retry_enabled ?? true,
    { strict: true }
  );
  const emptyAnnotationRetryDays = normalizeEmptyAnnotationRetryDays(
    pickIncoming('empty_annotation_retry_days'),
    current.empty_annotation_retry_days ?? 7,
    { strict: true }
  );
  const defaultCapsuleMode = normalizeDefaultCapsuleMode(
    pickIncoming('default_capsule_mode'),
    current.default_capsule_mode ?? 'smart_compound',
    { strict: true }
  );
  const extraExistingExt = extractExtraExtractionTargetKeys(rawExistingExt);
  const extractionTargetsForDb = {
    ...extraExistingExt,
    ...extractionTargets,
    default_capsule_mode: defaultCapsuleMode,
    taxonomy_refresh_days: defaultTaxonomyRefreshDays,
    taxonomy_annotation_cooldown_days: taxonomyAnnotationCooldownDays,
    taxonomy_unmapped_retry_days: taxonomyUnmappedRetryDays,
    taxonomy_daily_harvest_limit: taxonomyDailyHarvestLimit,
    taxonomy_interactive_sync_limit: taxonomyInteractiveSyncLimit,
    taxonomy_min_annotation_pins: taxonomyMinAnnotationPins,
    taxonomy_scope_include_related: taxonomyScopeIncludeRelated,
    empty_annotation_retry_enabled: emptyAnnotationRetryEnabled,
    empty_annotation_retry_days: emptyAnnotationRetryDays
  };
  const incomingPinGraphPatch = (patch.pin_graph_rules && typeof patch.pin_graph_rules === 'object' && !Array.isArray(patch.pin_graph_rules))
    ? {
        ...patch.pin_graph_rules,
        ...(patch.pin_graph_rules.max_pages === undefined && patch.pin_graph_max_pages !== undefined
          ? { max_pages: patch.pin_graph_max_pages }
          : {})
      }
    : (patch.pin_graph_max_pages !== undefined ? { max_pages: patch.pin_graph_max_pages } : undefined);
  const pinGraphRules = normalizePinGraphRules(incomingPinGraphPatch, current.pin_graph_rules);
  const syncedNewbornJson = syncNewbornSettingsJsonFromWorkspace(rawExistingRow?.newborn_settings, {
    maxPinAgeDays,
    minRepinCount,
    minSaveCount,
    guestOnlyDiscovery,
    extractionTargets,
    engineMode: pinGraphRules.engine_mode
  });

  const [saved] = await sql`
    INSERT INTO workspace_settings (
      workspace_id, max_pin_age_days, min_repin_count, min_save_count, default_serp_top_n,
      auto_track_serp_creators, default_newborn_cadence_days, watchlist_daily_metrics_enabled,
      watchlist_full_sweep_enabled, watchlist_sweep_interval_days, execution_mode,
      extraction_targets, pin_graph_rules, guest_only_discovery,
      watchlist_pins_auto_related_enabled, watchlist_pins_related_limit, updated_at
    ) VALUES (
      ${wid}, ${maxPinAgeDays}, ${minRepinCount}, ${minSaveCount}, ${defaultSerpTopN},
      ${autoTrackSerpCreators}, ${defaultNewbornCadenceDays}, ${watchlistDailyMetricsEnabled},
      ${watchlistFullSweepEnabled}, ${watchlistSweepIntervalDays}, ${executionMode},
      ${jsonbParam(sql, extractionTargetsForDb)}, ${jsonbParam(sql, pinGraphRules)}, ${guestOnlyDiscovery},
      ${watchlistPinsAutoRelatedEnabled}, ${watchlistPinsRelatedLimit}, NOW()
    )
    ON CONFLICT (workspace_id) DO UPDATE SET
      max_pin_age_days = EXCLUDED.max_pin_age_days,
      min_repin_count = EXCLUDED.min_repin_count,
      min_save_count = EXCLUDED.min_save_count,
      default_serp_top_n = EXCLUDED.default_serp_top_n,
      auto_track_serp_creators = EXCLUDED.auto_track_serp_creators,
      default_newborn_cadence_days = EXCLUDED.default_newborn_cadence_days,
      watchlist_daily_metrics_enabled = EXCLUDED.watchlist_daily_metrics_enabled,
      watchlist_full_sweep_enabled = EXCLUDED.watchlist_full_sweep_enabled,
      watchlist_sweep_interval_days = EXCLUDED.watchlist_sweep_interval_days,
      execution_mode = EXCLUDED.execution_mode,
      extraction_targets = EXCLUDED.extraction_targets,
      pin_graph_rules = EXCLUDED.pin_graph_rules,
      guest_only_discovery = EXCLUDED.guest_only_discovery,
      watchlist_pins_auto_related_enabled = EXCLUDED.watchlist_pins_auto_related_enabled,
      watchlist_pins_related_limit = EXCLUDED.watchlist_pins_related_limit,
      newborn_settings = CASE WHEN ${syncedNewbornJson !== null} THEN ${jsonbParam(sql, syncedNewbornJson ?? {})} ELSE workspace_settings.newborn_settings END,
      updated_at = NOW()
    RETURNING
      workspace_id, max_pin_age_days, min_repin_count, min_save_count, default_serp_top_n,
      auto_track_serp_creators, guest_only_discovery, default_newborn_cadence_days,
      watchlist_daily_metrics_enabled, watchlist_full_sweep_enabled, watchlist_sweep_interval_days,
      watchlist_pins_auto_related_enabled, watchlist_pins_related_limit,
      execution_mode, extraction_targets, pin_graph_rules,
      (pinterest_cookie_enc IS NOT NULL AND pinterest_cookie_enc <> '') AS has_cookie,
      cookie_health, cookie_checked_at, cookie_last_error, updated_at;
  `;

  invalidateWorkspaceCaches(wid, { scopes: ['workspace_settings', 'folders'] });
  return projectWorkspaceSettingsRow(saved, wid, {
    max_pin_age_days: maxPinAgeDays, min_repin_count: minRepinCount, min_save_count: minSaveCount,
    default_serp_top_n: defaultSerpTopN, auto_track_serp_creators: autoTrackSerpCreators,
    guest_only_discovery: guestOnlyDiscovery, default_newborn_cadence_days: defaultNewbornCadenceDays,
    default_taxonomy_refresh_days: defaultTaxonomyRefreshDays,
    taxonomy_annotation_cooldown_days: taxonomyAnnotationCooldownDays,
    taxonomy_unmapped_retry_days: taxonomyUnmappedRetryDays,
    taxonomy_daily_harvest_limit: taxonomyDailyHarvestLimit,
    taxonomy_interactive_sync_limit: taxonomyInteractiveSyncLimit,
    taxonomy_min_annotation_pins: taxonomyMinAnnotationPins,
    taxonomy_scope_include_related: taxonomyScopeIncludeRelated,
    empty_annotation_retry_enabled: emptyAnnotationRetryEnabled,
    empty_annotation_retry_days: emptyAnnotationRetryDays,
    watchlist_daily_metrics_enabled: watchlistDailyMetricsEnabled,
    watchlist_full_sweep_enabled: watchlistFullSweepEnabled,
    watchlist_sweep_interval_days: watchlistSweepIntervalDays,
    watchlist_pins_auto_related_enabled: watchlistPinsAutoRelatedEnabled,
    watchlist_pins_related_limit: watchlistPinsRelatedLimit,
    execution_mode: executionMode, default_capsule_mode: defaultCapsuleMode,
    extraction_targets: extractionTargets, pin_graph_rules: pinGraphRules
  });
}

/**
 * Workspace Settings Persistence Store (`src/modules/workspaces/settings-store.mjs`)
 *
 * Layer-3 module handling DB reads and validated upserts for `workspace_settings` (`< 300 LOC`),
 * strictly segregated from `public.workspace_cookie_pool` projections (`cookiePoolSummary`).
 */

import { jsonbParam } from '../../db/client.mjs';
import { parseJsonObject } from '../../utils.mjs';
import { invalidateWorkspaceMutation } from './workspace-invalidation.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_SETTINGS,
  parsePositiveWorkspaceId,
  normalizeWatchlistSweepInterval,
  normalizeWatchlistPinsRelatedLimit,
  normalizeNewbornCadenceDays,
  normalizeTaxonomyRefreshDays,
  normalizeTaxonomyAnnotationCooldownDays,
  normalizeTaxonomyUnmappedRetryDays,
  normalizeTaxonomyMinAnnotationPins,
  normalizeTaxonomyScopeIncludeRelated,
  normalizeEmptyAnnotationRetryEnabled,
  normalizeEmptyAnnotationRetryDays,
  normalizeDefaultCapsuleMode,
  normalizeExtractionTargets,
  normalizePinGraphRules,
  assertWorkspaceSettingsPatchBounds
} from './settings-helpers.mjs';
import {
  assertWorkspaceSettingsPatchObjects,
  extractExtraExtractionTargetKeys
} from './settings-stage1-helpers.mjs';
import { buildZoneAGuardTelemetry } from './auth-session-sql.mjs';
import {
  buildCookiePoolSummaryProjection,
  selectWorkspaceCookiePoolRowsSql
} from './cookie-pool-sql.mjs';
import {
  resolvePrimaryCookieFromPoolRows,
  verifyWorkspaceCookiePoolRows
} from './cookie-pool.mjs';

const EXT_TARGET_FIELD_SPECS = [
  { key: 'taxonomy_refresh_days', def: 7, norm: normalizeTaxonomyRefreshDays },
  { key: 'taxonomy_annotation_cooldown_days', def: 60, norm: normalizeTaxonomyAnnotationCooldownDays },
  { key: 'taxonomy_unmapped_retry_days', def: 30, norm: normalizeTaxonomyUnmappedRetryDays },
  { key: 'taxonomy_min_annotation_pins', def: 1, norm: normalizeTaxonomyMinAnnotationPins },
  { key: 'taxonomy_scope_include_related', def: true, norm: normalizeTaxonomyScopeIncludeRelated, allowNull: true },
  { key: 'empty_annotation_retry_enabled', def: true, norm: normalizeEmptyAnnotationRetryEnabled, allowNull: true },
  { key: 'empty_annotation_retry_days', def: 7, norm: normalizeEmptyAnnotationRetryDays },
  { key: 'default_capsule_mode', def: 'smart_compound', norm: normalizeDefaultCapsuleMode }
];

function resolveExtTargetFields(getter, fallback, opts) {
  const out = {};
  for (const spec of EXT_TARGET_FIELD_SPECS) {
    out[spec.key] = spec.norm(getter(spec), fallback[spec.key] ?? spec.def, opts);
  }
  return out;
}

function buildDefaultWorkspaceSettings(wid) {
  return {
    ...DEFAULT_WORKSPACE_SETTINGS,
    extraction_targets: normalizeExtractionTargets(),
    pin_graph_rules: normalizePinGraphRules(),
    workspace_id: wid
  };
}

function parseOptionalBoolean(patch, key, fallback) {
  const val = patch?.[key];
  return typeof val === 'boolean' ? val : Boolean(fallback);
}

const parseJsonObjectSafe = (raw) => parseJsonObject(raw, { fallback: {} });

function clampInt(val, fallback, min, max) {
  if (val === undefined || val === null || val === '' || typeof val === 'boolean') return fallback;
  const n = Math.round(Number(val));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

const pickValidatedInt = (val, fallback) => (val === undefined || val === null ? fallback : Number(val));

/**
 * Strictly allowlisted `workspace_settings` wire projector (`0` cookie secrets or duplicated pool counters).
 */
function projectWorkspaceSettingsRow(row, wid, fallback = null) {
  if (!row) return buildDefaultWorkspaceSettings(wid);
  const fb = fallback || DEFAULT_WORKSPACE_SETTINGS;
  const rawExtTargets = parseJsonObjectSafe(row.extraction_targets);
  const extFields = resolveExtTargetFields(
    (s) => (rawExtTargets[s.key] !== undefined && (s.allowNull || rawExtTargets[s.key] !== null)
      ? rawExtTargets[s.key]
      : row[s.key]),
    fb
  );
  const pinGraphRules = normalizePinGraphRules(row.pin_graph_rules, fb.pin_graph_rules);
  const pickBool = (key, def) => (typeof row[key] === 'boolean' ? row[key] : Boolean(fb[key] ?? def));
  return {
    ...DEFAULT_WORKSPACE_SETTINGS,
    workspace_id: Number(row.workspace_id ?? wid),
    max_pin_age_days: clampInt(row.max_pin_age_days, fb.max_pin_age_days ?? 30, 1, 3650),
    min_repin_count: clampInt(row.min_repin_count, fb.min_repin_count ?? 1500, 0, 10_000_000),
    min_save_count: clampInt(row.min_save_count, fb.min_save_count ?? 0, 0, 10_000_000),
    default_serp_top_n: clampInt(row.default_serp_top_n, fb.default_serp_top_n ?? 25, 5, 50),
    auto_track_serp_creators: pickBool('auto_track_serp_creators', true),
    guest_only_discovery: pickBool('guest_only_discovery', false),
    default_newborn_cadence_days: normalizeNewbornCadenceDays(row.default_newborn_cadence_days, fb.default_newborn_cadence_days ?? 10),
    ...extFields,
    watchlist_daily_metrics_enabled: pickBool('watchlist_daily_metrics_enabled', true),
    watchlist_full_sweep_enabled: pickBool('watchlist_full_sweep_enabled', true),
    watchlist_sweep_interval_days: normalizeWatchlistSweepInterval(row.watchlist_sweep_interval_days, fb.watchlist_sweep_interval_days ?? 7),
    watchlist_pins_auto_related_enabled: pickBool('watchlist_pins_auto_related_enabled', false),
    watchlist_pins_related_limit: normalizeWatchlistPinsRelatedLimit(row.watchlist_pins_related_limit, fb.watchlist_pins_related_limit ?? 30),
    auth_max_concurrent_shards_per_cookie: clampInt(row.auth_max_concurrent_shards_per_cookie, fb.auth_max_concurrent_shards_per_cookie ?? 4, 0, 20),
    newborn_max_daily_campaigns: clampInt(row.newborn_max_daily_campaigns, fb.newborn_max_daily_campaigns ?? 5, 1, 50),
    retention_enabled: pickBool('retention_enabled', false),
    retention_days: clampInt(row.retention_days, fb.retention_days ?? 95, 30, 3650),
    extraction_targets: normalizeExtractionTargets(rawExtTargets, fb.extraction_targets),
    pin_graph_rules: pinGraphRules,
    ...(row.updated_at !== undefined ? { updated_at: row.updated_at } : {})
  };
}

async function selectWorkspaceSettingsRow(sql, wid) {
  const rows = await sql`
    SELECT
      workspace_id, max_pin_age_days, min_repin_count, min_save_count, default_serp_top_n,
      auto_track_serp_creators, guest_only_discovery, default_newborn_cadence_days,
      watchlist_daily_metrics_enabled, watchlist_full_sweep_enabled, watchlist_sweep_interval_days,
      watchlist_pins_auto_related_enabled, watchlist_pins_related_limit,
      auth_max_concurrent_shards_per_cookie, newborn_max_daily_campaigns, retention_enabled, retention_days,
      extraction_targets, pin_graph_rules, updated_at
    FROM workspace_settings
    WHERE workspace_id = ${wid}
    LIMIT 1;
  `;
  return Array.isArray(rows) ? (rows[0] || null) : null;
}

/**
 * Reads unified workspace settings (`0` secrets, `0` duplicated cookie pool counters).
 */
export async function getWorkspaceSettings(sql, workspaceId = DEFAULT_WORKSPACE_ID) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (!sql || typeof sql !== 'function') {
    return buildDefaultWorkspaceSettings(wid);
  }
  const row = await selectWorkspaceSettingsRow(sql, wid);
  return projectWorkspaceSettingsRow(row, wid);
}

/**
 * Unified loader returning strictly segregated `{ wsSettings, newbornSettings, resolvedCookie, zoneAGuard, cookiePoolSummary }`.
 * NEVER leaks ciphertext or plaintext onto `wsSettings` and NEVER swallows DB errors.
 */
export async function getWorkspaceSettingsBundle(
  sql,
  workspaceId = DEFAULT_WORKSPACE_ID,
  { includeNewborn = false, includeCookieEnc = false, env = process.env, shardIndex = 0 } = {}
) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (!sql || typeof sql !== 'function') {
    const emptySummary = buildCookiePoolSummaryProjection([], { workspaceId: wid });
    return {
      wsSettings: buildDefaultWorkspaceSettings(wid),
      newbornSettings: includeNewborn ? null : undefined,
      resolvedCookie: includeCookieEnc ? resolvePrimaryCookieFromPoolRows([], wid, { env, shardIndex }) : null,
      zoneAGuard: buildZoneAGuardTelemetry([]),
      cookiePoolSummary: emptySummary
    };
  }

  const [row, poolRows] = await Promise.all([
    selectWorkspaceSettingsRow(sql, wid),
    selectWorkspaceCookiePoolRowsSql(sql, wid, { includeEnc: includeCookieEnc, enabledOnly: false })
  ]);

  const maxShardsPerCookie = clampInt(row?.auth_max_concurrent_shards_per_cookie, 4, 0, 20);
  const summaryRows = includeCookieEnc
    ? verifyWorkspaceCookiePoolRows(poolRows, wid, { env })
    : poolRows;
  const cookiePoolSummary = buildCookiePoolSummaryProjection(summaryRows, {
    workspaceId: wid,
    guestOnlyDiscovery: Boolean(row?.guest_only_discovery === true),
    authMaxConcurrentShardsPerCookie: maxShardsPerCookie
  });
  const wsSettings = projectWorkspaceSettingsRow(row, wid);
  const newbornSettings = includeNewborn
    ? (row
        ? {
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
    ? resolvePrimaryCookieFromPoolRows(poolRows, wid, { env, shardIndex, silent: true })
    : null;
  const zoneAGuard = cookiePoolSummary.zone_a_guard;

  return { wsSettings, newbornSettings, resolvedCookie, zoneAGuard, cookiePoolSummary };
}

/**
 * Updates unified workspace settings (strictly validated up-front; HTTP 400 on any invalid value).
 */
export async function updateWorkspaceSettings(sql, workspaceId, patch = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  assertWorkspaceSettingsPatchObjects(patch);
  assertWorkspaceSettingsPatchBounds(patch);
  const rawExistingRow = (sql && typeof sql === 'function')
    ? await selectWorkspaceSettingsRow(sql, wid)
    : null;
  const current = projectWorkspaceSettingsRow(rawExistingRow, wid);
  const rawExistingExt = parseJsonObjectSafe(rawExistingRow?.extraction_targets);
  const pick = pickValidatedInt;

  const maxPinAgeDays = pick(patch.max_pin_age_days, current.max_pin_age_days);
  const minRepinCount = pick(patch.min_repin_count, current.min_repin_count);
  const minSaveCount = pick(patch.min_save_count, current.min_save_count);
  const defaultSerpTopN = pick(patch.default_serp_top_n, current.default_serp_top_n);
  const autoTrackSerpCreators = parseOptionalBoolean(patch, 'auto_track_serp_creators', current.auto_track_serp_creators ?? true);
  const guestOnlyDiscovery = parseOptionalBoolean(patch, 'guest_only_discovery', current.guest_only_discovery ?? false);
  const defaultNewbornCadenceDays = normalizeNewbornCadenceDays(patch.default_newborn_cadence_days, current.default_newborn_cadence_days ?? 10);
  const watchlistDailyMetricsEnabled = parseOptionalBoolean(patch, 'watchlist_daily_metrics_enabled', current.watchlist_daily_metrics_enabled ?? true);
  const watchlistFullSweepEnabled = parseOptionalBoolean(patch, 'watchlist_full_sweep_enabled', current.watchlist_full_sweep_enabled ?? true);
  const watchlistSweepIntervalDays = normalizeWatchlistSweepInterval(patch.watchlist_sweep_interval_days, current.watchlist_sweep_interval_days);
  const watchlistPinsAutoRelatedEnabled = parseOptionalBoolean(patch, 'watchlist_pins_auto_related_enabled', current.watchlist_pins_auto_related_enabled ?? false);
  const watchlistPinsRelatedLimit = pick(patch.watchlist_pins_related_limit, current.watchlist_pins_related_limit ?? 30);
  const authMaxConcurrentShardsPerCookie = pick(patch.auth_max_concurrent_shards_per_cookie, current.auth_max_concurrent_shards_per_cookie ?? 4);
  const newbornMaxDailyCampaigns = pick(patch.newborn_max_daily_campaigns, current.newborn_max_daily_campaigns ?? 5);
  const retentionEnabled = parseOptionalBoolean(patch, 'retention_enabled', current.retention_enabled ?? false);
  const retentionDays = pick(patch.retention_days, current.retention_days ?? 95);
  const extractionTargets = normalizeExtractionTargets(patch.extraction_targets, current.extraction_targets);
  const patchExt = (patch.extraction_targets && typeof patch.extraction_targets === 'object') ? patch.extraction_targets : null;
  const extFields = resolveExtTargetFields(
    (s) => (patch[s.key] !== undefined ? patch[s.key] : patchExt?.[s.key]),
    current,
    { strict: true }
  );
  const extractionTargetsForDb = {
    ...extractExtraExtractionTargetKeys(rawExistingExt),
    ...extractionTargets,
    ...Object.fromEntries(EXT_TARGET_FIELD_SPECS.map((s) => [s.key, extFields[s.key]]))
  };
  const pinGraphRules = normalizePinGraphRules(patch.pin_graph_rules, current.pin_graph_rules);

  const [saved] = await sql`
    INSERT INTO workspace_settings (
      workspace_id, max_pin_age_days, min_repin_count, min_save_count, default_serp_top_n,
      auto_track_serp_creators, default_newborn_cadence_days, watchlist_daily_metrics_enabled,
      watchlist_full_sweep_enabled, watchlist_sweep_interval_days,
      extraction_targets, pin_graph_rules, guest_only_discovery,
      watchlist_pins_auto_related_enabled, watchlist_pins_related_limit,
      auth_max_concurrent_shards_per_cookie, newborn_max_daily_campaigns, retention_enabled, retention_days, updated_at
    ) VALUES (
      ${wid}, ${maxPinAgeDays}, ${minRepinCount}, ${minSaveCount}, ${defaultSerpTopN},
      ${autoTrackSerpCreators}, ${defaultNewbornCadenceDays}, ${watchlistDailyMetricsEnabled},
      ${watchlistFullSweepEnabled}, ${watchlistSweepIntervalDays},
      ${jsonbParam(sql, extractionTargetsForDb)}, ${jsonbParam(sql, pinGraphRules)}, ${guestOnlyDiscovery},
      ${watchlistPinsAutoRelatedEnabled}, ${watchlistPinsRelatedLimit},
      ${authMaxConcurrentShardsPerCookie}, ${newbornMaxDailyCampaigns}, ${retentionEnabled}, ${retentionDays}, NOW()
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
      extraction_targets = EXCLUDED.extraction_targets,
      pin_graph_rules = EXCLUDED.pin_graph_rules,
      guest_only_discovery = EXCLUDED.guest_only_discovery,
      watchlist_pins_auto_related_enabled = EXCLUDED.watchlist_pins_auto_related_enabled,
      watchlist_pins_related_limit = EXCLUDED.watchlist_pins_related_limit,
      auth_max_concurrent_shards_per_cookie = EXCLUDED.auth_max_concurrent_shards_per_cookie,
      newborn_max_daily_campaigns = EXCLUDED.newborn_max_daily_campaigns,
      retention_enabled = EXCLUDED.retention_enabled,
      retention_days = EXCLUDED.retention_days,
      updated_at = NOW()
    RETURNING
      workspace_id, max_pin_age_days, min_repin_count, min_save_count, default_serp_top_n,
      auto_track_serp_creators, guest_only_discovery, default_newborn_cadence_days,
      watchlist_daily_metrics_enabled, watchlist_full_sweep_enabled, watchlist_sweep_interval_days,
      watchlist_pins_auto_related_enabled, watchlist_pins_related_limit,
      auth_max_concurrent_shards_per_cookie, newborn_max_daily_campaigns, retention_enabled, retention_days,
      extraction_targets, pin_graph_rules, updated_at;
  `;

  invalidateWorkspaceMutation(wid, { scopes: ['workspace_settings', 'folders'] });
  return projectWorkspaceSettingsRow(saved, wid, {
    max_pin_age_days: maxPinAgeDays, min_repin_count: minRepinCount, min_save_count: minSaveCount,
    default_serp_top_n: defaultSerpTopN, auto_track_serp_creators: autoTrackSerpCreators,
    guest_only_discovery: guestOnlyDiscovery, default_newborn_cadence_days: defaultNewbornCadenceDays,
    ...extFields,
    watchlist_daily_metrics_enabled: watchlistDailyMetricsEnabled,
    watchlist_full_sweep_enabled: watchlistFullSweepEnabled,
    watchlist_sweep_interval_days: watchlistSweepIntervalDays,
    watchlist_pins_auto_related_enabled: watchlistPinsAutoRelatedEnabled,
    watchlist_pins_related_limit: watchlistPinsRelatedLimit,
    auth_max_concurrent_shards_per_cookie: authMaxConcurrentShardsPerCookie,
    newborn_max_daily_campaigns: newbornMaxDailyCampaigns,
    retention_enabled: retentionEnabled,
    retention_days: retentionDays,
    extraction_targets: extractionTargets, pin_graph_rules: pinGraphRules
  });
}

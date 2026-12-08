/**
 * Workspace Settings Persistence Store (`src/modules/workspaces/settings-store.mjs`)
 *
 * Layer-3 module handling DB reads and validated upserts for `workspace_settings`.
 */

import { jsonbParam } from '../../db/client.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_SETTINGS,
  VALID_RELATED_PIN_ENGINE_MODES,
  parsePositiveWorkspaceId,
  normalizeWatchlistSweepInterval,
  normalizeNewbornCadenceDays,
  normalizeExtractionTargets,
  normalizePinGraphRules,
  buildRelatedPinsStatus
} from './settings-helpers.mjs';
import {
  decryptWorkspaceCookieValue,
  formatResolvedActiveCookie
} from './cookie-vault.mjs';

function buildDefaultWorkspaceSettings(wid, { includeCookieDefaults = true } = {}) {
  const pinGraphRules = normalizePinGraphRules();
  return {
    ...DEFAULT_WORKSPACE_SETTINGS,
    extraction_targets: normalizeExtractionTargets(),
    pin_graph_rules: pinGraphRules,
    related_pins_status: buildRelatedPinsStatus(pinGraphRules),
    guest_only_discovery: DEFAULT_WORKSPACE_SETTINGS.guest_only_discovery,
    watchlist_daily_metrics_enabled: DEFAULT_WORKSPACE_SETTINGS.watchlist_daily_metrics_enabled,
    watchlist_full_sweep_enabled: DEFAULT_WORKSPACE_SETTINGS.watchlist_full_sweep_enabled,
    watchlist_sweep_interval_days: DEFAULT_WORKSPACE_SETTINGS.watchlist_sweep_interval_days,
    workspace_id: wid,
    ...(includeCookieDefaults
      ? {
          has_cookie: false,
          cookie_health: 'missing',
          cookie_checked_at: null,
          cookie_last_error: null
        }
      : {})
  };
}

/**
 * Strictly allowlisted `workspace_settings` wire projector.
 * [INVARIANT: ZERO-SECRET-LEAK] NEVER exposes `pinterest_cookie_enc`, `rawCookie`, or `newborn_settings`.
 */
function projectWorkspaceSettingsRow(row, wid) {
  if (!row) return buildDefaultWorkspaceSettings(wid, { includeCookieDefaults: true });
  const hasCookie = Boolean(
    row.has_cookie ?? (typeof row.pinterest_cookie_enc === 'string' && row.pinterest_cookie_enc.length > 0)
  );
  const pinGraphRules = normalizePinGraphRules(row.pin_graph_rules);
  const sweepIntervalDays = normalizeWatchlistSweepInterval(row.watchlist_sweep_interval_days, 7);
  const newbornCadenceDays = normalizeNewbornCadenceDays(row.default_newborn_cadence_days, 10);
  const autoTrackSerpCreators = typeof row.auto_track_serp_creators === 'boolean'
    ? row.auto_track_serp_creators
    : true;
  const guestOnlyDiscovery = typeof row.guest_only_discovery === 'boolean'
    ? row.guest_only_discovery
    : false;
  const watchlistDailyMetricsEnabled = typeof row.watchlist_daily_metrics_enabled === 'boolean'
    ? row.watchlist_daily_metrics_enabled
    : true;
  const watchlistFullSweepEnabled = typeof row.watchlist_full_sweep_enabled === 'boolean'
    ? row.watchlist_full_sweep_enabled
    : true;
  const rawMode = String(row.execution_mode ?? '').trim().toLowerCase();
  const executionMode = ['auto', 'direct', 'fleet'].includes(rawMode) ? rawMode : 'fleet';
  return {
    ...DEFAULT_WORKSPACE_SETTINGS,
    workspace_id: Number(row.workspace_id ?? wid),
    max_pin_age_days: Number(row.max_pin_age_days ?? 30),
    min_repin_count: Number(row.min_repin_count ?? 1500),
    min_save_count: Number(row.min_save_count ?? 0),
    default_serp_top_n: Number(row.default_serp_top_n ?? 25),
    auto_track_serp_creators: autoTrackSerpCreators,
    guest_only_discovery: guestOnlyDiscovery,
    default_newborn_cadence_days: newbornCadenceDays,
    watchlist_daily_metrics_enabled: watchlistDailyMetricsEnabled,
    watchlist_full_sweep_enabled: watchlistFullSweepEnabled,
    watchlist_sweep_interval_days: sweepIntervalDays,
    execution_mode: executionMode,
    extraction_targets: normalizeExtractionTargets(row.extraction_targets),
    pin_graph_rules: pinGraphRules,
    related_pins_status: buildRelatedPinsStatus(pinGraphRules),
    has_cookie: hasCookie,
    cookie_health: row.cookie_health || (hasCookie ? 'untested' : 'missing'),
    cookie_checked_at: row.cookie_checked_at || null,
    cookie_last_error: row.cookie_last_error || null,
    ...(row.updated_at !== undefined ? { updated_at: row.updated_at } : {})
  };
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

  const [row] = await sql`
    SELECT
      workspace_id,
      max_pin_age_days,
      min_repin_count,
      min_save_count,
      default_serp_top_n,
      auto_track_serp_creators,
      guest_only_discovery,
      default_newborn_cadence_days,
      watchlist_daily_metrics_enabled,
      watchlist_full_sweep_enabled,
      watchlist_sweep_interval_days,
      execution_mode,
      extraction_targets,
      pin_graph_rules,
      (pinterest_cookie_enc IS NOT NULL AND pinterest_cookie_enc <> '') AS has_cookie,
      cookie_health,
      cookie_checked_at,
      cookie_last_error,
      updated_at
    FROM workspace_settings
    WHERE workspace_id = ${wid}
    LIMIT 1;
  `;
  return projectWorkspaceSettingsRow(row, wid);
}

/**
 * Single-PK unified loader returning strictly segregated `{ wsSettings, newbornSettings, resolvedCookie }`.
 * - `wsSettings` is allowlist-projected (NEVER includes `pinterest_cookie_enc`, `rawCookie`, or `newborn_settings`).
 * - NEVER swallows PostgreSQL/transport errors (DB failures always propagate).
 * - Decryption uses `decryptWorkspaceCookieValue` with the exact 5-code crypto catch.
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

  let rows;
  if (includeNewborn && includeCookieEnc) {
    rows = await sql`
      SELECT
        workspace_id, max_pin_age_days, min_repin_count, min_save_count,
        default_serp_top_n, auto_track_serp_creators, guest_only_discovery, default_newborn_cadence_days,
        watchlist_daily_metrics_enabled, watchlist_full_sweep_enabled,
        watchlist_sweep_interval_days, execution_mode, extraction_targets, pin_graph_rules,
        newborn_settings, pinterest_cookie_enc,
        (pinterest_cookie_enc IS NOT NULL AND pinterest_cookie_enc <> '') AS has_cookie,
        cookie_health, cookie_checked_at, cookie_last_error, updated_at
      FROM workspace_settings
      WHERE workspace_id = ${wid}
      LIMIT 1;
    `;
  } else if (includeNewborn) {
    rows = await sql`
      SELECT
        workspace_id, max_pin_age_days, min_repin_count, min_save_count,
        default_serp_top_n, auto_track_serp_creators, guest_only_discovery, default_newborn_cadence_days,
        watchlist_daily_metrics_enabled, watchlist_full_sweep_enabled,
        watchlist_sweep_interval_days, execution_mode, extraction_targets, pin_graph_rules,
        newborn_settings,
        (pinterest_cookie_enc IS NOT NULL AND pinterest_cookie_enc <> '') AS has_cookie,
        cookie_health, cookie_checked_at, cookie_last_error, updated_at
      FROM workspace_settings
      WHERE workspace_id = ${wid}
      LIMIT 1;
    `;
  } else if (includeCookieEnc) {
    rows = await sql`
      SELECT
        workspace_id, max_pin_age_days, min_repin_count, min_save_count,
        default_serp_top_n, auto_track_serp_creators, guest_only_discovery, default_newborn_cadence_days,
        watchlist_daily_metrics_enabled, watchlist_full_sweep_enabled,
        watchlist_sweep_interval_days, execution_mode, extraction_targets, pin_graph_rules,
        pinterest_cookie_enc,
        (pinterest_cookie_enc IS NOT NULL AND pinterest_cookie_enc <> '') AS has_cookie,
        cookie_health, cookie_checked_at, cookie_last_error, updated_at
      FROM workspace_settings
      WHERE workspace_id = ${wid}
      LIMIT 1;
    `;
  } else {
    rows = await sql`
      SELECT
        workspace_id, max_pin_age_days, min_repin_count, min_save_count,
        default_serp_top_n, auto_track_serp_creators, guest_only_discovery, default_newborn_cadence_days,
        watchlist_daily_metrics_enabled, watchlist_full_sweep_enabled,
        watchlist_sweep_interval_days, execution_mode, extraction_targets, pin_graph_rules,
        (pinterest_cookie_enc IS NOT NULL AND pinterest_cookie_enc <> '') AS has_cookie,
        cookie_health, cookie_checked_at, cookie_last_error, updated_at
      FROM workspace_settings
      WHERE workspace_id = ${wid}
      LIMIT 1;
    `;
  }

  const row = Array.isArray(rows) ? (rows[0] || null) : null;
  const wsSettings = projectWorkspaceSettingsRow(row, wid);
  const newbornSettings = includeNewborn
    ? (row
        ? {
            newborn_settings: row.newborn_settings,
            max_pin_age_days: row.max_pin_age_days,
            min_repin_count: row.min_repin_count,
            min_save_count: row.min_save_count,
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
  const current = await getWorkspaceSettings(sql, wid);

  const clamp = (val, fallback, min, max) => {
    if (val === undefined || val === null || val === '' || (typeof val !== 'number' && typeof val !== 'string')) return fallback;
    const n = Math.round(Number(val));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };

  const rawMaxPinAgeDays = patch.max_pin_age_days ?? patch.keyword_settings?.breakout_max_pin_age_days;
  const maxPinAgeDays = clamp(rawMaxPinAgeDays, current.max_pin_age_days, 1, 3650);
  const minRepinCount = clamp(patch.min_repin_count, current.min_repin_count, 0, 10_000_000);
  const minSaveCount = clamp(patch.min_save_count, current.min_save_count, 0, 10_000_000);
  const defaultSerpTopN = clamp(patch.default_serp_top_n, current.default_serp_top_n, 5, 100);
  if (patch.auto_track_serp_creators !== undefined && patch.auto_track_serp_creators !== null && typeof patch.auto_track_serp_creators !== 'boolean') {
    throw Object.assign(new Error('auto_track_serp_creators must be a boolean.'), { status: 400, statusCode: 400 });
  }
  const autoTrackSerpCreators = typeof patch.auto_track_serp_creators === 'boolean'
    ? patch.auto_track_serp_creators
    : Boolean(current.auto_track_serp_creators ?? true);
  if (patch.guest_only_discovery !== undefined && patch.guest_only_discovery !== null && typeof patch.guest_only_discovery !== 'boolean') {
    throw Object.assign(new Error('guest_only_discovery must be a boolean.'), { status: 400, statusCode: 400 });
  }
  const guestOnlyDiscovery = typeof patch.guest_only_discovery === 'boolean'
    ? patch.guest_only_discovery
    : Boolean(current.guest_only_discovery ?? false);
  const defaultNewbornCadenceDays = normalizeNewbornCadenceDays(
    patch.default_newborn_cadence_days,
    current.default_newborn_cadence_days ?? 10
  );
  if (patch.watchlist_daily_metrics_enabled !== undefined && patch.watchlist_daily_metrics_enabled !== null && typeof patch.watchlist_daily_metrics_enabled !== 'boolean') {
    throw Object.assign(new Error('watchlist_daily_metrics_enabled must be a boolean.'), { status: 400, statusCode: 400 });
  }
  if (patch.watchlist_full_sweep_enabled !== undefined && patch.watchlist_full_sweep_enabled !== null && typeof patch.watchlist_full_sweep_enabled !== 'boolean') {
    throw Object.assign(new Error('watchlist_full_sweep_enabled must be a boolean.'), { status: 400, statusCode: 400 });
  }
  const watchlistDailyMetricsEnabled = typeof patch.watchlist_daily_metrics_enabled === 'boolean'
    ? patch.watchlist_daily_metrics_enabled
    : Boolean(current.watchlist_daily_metrics_enabled ?? true);
  const watchlistFullSweepEnabled = typeof patch.watchlist_full_sweep_enabled === 'boolean'
    ? patch.watchlist_full_sweep_enabled
    : Boolean(current.watchlist_full_sweep_enabled ?? true);
  const watchlistSweepIntervalDays = normalizeWatchlistSweepInterval(
    patch.watchlist_sweep_interval_days,
    current.watchlist_sweep_interval_days
  );
  if (patch.execution_mode !== undefined && patch.execution_mode !== null && typeof patch.execution_mode !== 'string') {
    throw Object.assign(new Error('execution_mode must be a string.'), { status: 400, statusCode: 400 });
  }
  const rawMode = String(patch.execution_mode ?? current.execution_mode ?? 'fleet').trim().toLowerCase();
  const executionMode = ['auto', 'direct', 'fleet'].includes(rawMode) ? rawMode : 'fleet';
  if (patch.pin_graph_rules && typeof patch.pin_graph_rules === 'object' && patch.pin_graph_rules.engine_mode !== undefined && patch.pin_graph_rules.engine_mode !== null && patch.pin_graph_rules.engine_mode !== '') {
    const rawEngine = typeof patch.pin_graph_rules.engine_mode === 'string'
      ? patch.pin_graph_rules.engine_mode.trim().toLowerCase()
      : '';
    if (!VALID_RELATED_PIN_ENGINE_MODES.includes(rawEngine)) {
      throw Object.assign(new Error(`Invalid pin_graph_rules.engine_mode. Allowed values: ${VALID_RELATED_PIN_ENGINE_MODES.join(', ')}`), { status: 400, statusCode: 400 });
    }
  }
  const extractionTargets = normalizeExtractionTargets(patch.extraction_targets, current.extraction_targets);
  const pinGraphRules = normalizePinGraphRules(patch.pin_graph_rules, current.pin_graph_rules);

  const [saved] = await sql`
    INSERT INTO workspace_settings (
      workspace_id,
      max_pin_age_days,
      min_repin_count,
      min_save_count,
      default_serp_top_n,
      auto_track_serp_creators,
      default_newborn_cadence_days,
      watchlist_daily_metrics_enabled,
      watchlist_full_sweep_enabled,
      watchlist_sweep_interval_days,
      execution_mode,
      extraction_targets,
      pin_graph_rules,
      guest_only_discovery,
      updated_at
    ) VALUES (
      ${wid},
      ${maxPinAgeDays},
      ${minRepinCount},
      ${minSaveCount},
      ${defaultSerpTopN},
      ${autoTrackSerpCreators},
      ${defaultNewbornCadenceDays},
      ${watchlistDailyMetricsEnabled},
      ${watchlistFullSweepEnabled},
      ${watchlistSweepIntervalDays},
      ${executionMode},
      ${jsonbParam(sql, extractionTargets)},
      ${jsonbParam(sql, pinGraphRules)},
      ${guestOnlyDiscovery},
      NOW()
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
      updated_at = NOW()
    RETURNING
      workspace_id,
      max_pin_age_days,
      min_repin_count,
      min_save_count,
      default_serp_top_n,
      auto_track_serp_creators,
      guest_only_discovery,
      default_newborn_cadence_days,
      watchlist_daily_metrics_enabled,
      watchlist_full_sweep_enabled,
      watchlist_sweep_interval_days,
      execution_mode,
      extraction_targets,
      pin_graph_rules,
      (pinterest_cookie_enc IS NOT NULL AND pinterest_cookie_enc <> '') AS has_cookie,
      cookie_health,
      cookie_checked_at,
      cookie_last_error,
      updated_at;
  `;

  const hasCookie = Boolean(saved?.has_cookie);
  const savedPinGraphRules = normalizePinGraphRules(saved?.pin_graph_rules, pinGraphRules);
  const savedSweepInterval = normalizeWatchlistSweepInterval(
    saved?.watchlist_sweep_interval_days,
    watchlistSweepIntervalDays
  );
  const savedCadenceDays = normalizeNewbornCadenceDays(
    saved?.default_newborn_cadence_days,
    defaultNewbornCadenceDays
  );
  const savedAutoTrack = typeof saved?.auto_track_serp_creators === 'boolean'
    ? saved.auto_track_serp_creators
    : autoTrackSerpCreators;
  const savedGuestOnly = typeof saved?.guest_only_discovery === 'boolean'
    ? saved.guest_only_discovery
    : guestOnlyDiscovery;
  const savedDailyMetrics = typeof saved?.watchlist_daily_metrics_enabled === 'boolean'
    ? saved.watchlist_daily_metrics_enabled
    : watchlistDailyMetricsEnabled;
  const savedFullSweep = typeof saved?.watchlist_full_sweep_enabled === 'boolean'
    ? saved.watchlist_full_sweep_enabled
    : watchlistFullSweepEnabled;
  const savedRawMode = String(saved?.execution_mode ?? executionMode ?? 'fleet').trim().toLowerCase();
  const savedExecutionMode = ['auto', 'direct', 'fleet'].includes(savedRawMode) ? savedRawMode : 'fleet';
  return {
    ...saved,
    workspace_id: Number(saved?.workspace_id ?? wid),
    default_serp_top_n: Number(saved?.default_serp_top_n ?? defaultSerpTopN),
    auto_track_serp_creators: savedAutoTrack,
    guest_only_discovery: savedGuestOnly,
    default_newborn_cadence_days: savedCadenceDays,
    watchlist_daily_metrics_enabled: savedDailyMetrics,
    watchlist_full_sweep_enabled: savedFullSweep,
    watchlist_sweep_interval_days: savedSweepInterval,
    execution_mode: savedExecutionMode,
    has_cookie: hasCookie,
    cookie_health: saved?.cookie_health || (hasCookie ? 'untested' : 'missing'),
    cookie_checked_at: saved?.cookie_checked_at || null,
    cookie_last_error: saved?.cookie_last_error || null,
    extraction_targets: normalizeExtractionTargets(saved?.extraction_targets, extractionTargets),
    pin_graph_rules: savedPinGraphRules,
    related_pins_status: buildRelatedPinsStatus(savedPinGraphRules)
  };
}

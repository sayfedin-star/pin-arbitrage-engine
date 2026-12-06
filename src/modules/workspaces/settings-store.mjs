/**
 * Workspace Settings Persistence Store (`src/modules/workspaces/settings-store.mjs`)
 *
 * Layer-3 module handling DB reads and validated upserts for `workspace_settings`.
 */

import { jsonbParam } from '../../db/client.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_SETTINGS,
  parsePositiveWorkspaceId,
  normalizeWatchlistSweepInterval,
  normalizeNewbornCadenceDays,
  normalizeExtractionTargets,
  normalizePinGraphRules,
  buildRelatedPinsStatus
} from './settings-helpers.mjs';

/**
 * Reads unified workspace settings (falling back cleanly to defaults when offline or uninitialized).
 */
export async function getWorkspaceSettings(sql, workspaceId = DEFAULT_WORKSPACE_ID) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  if (!sql || typeof sql !== 'function') {
    const pinGraphRules = normalizePinGraphRules();
    return {
      ...DEFAULT_WORKSPACE_SETTINGS,
      extraction_targets: normalizeExtractionTargets(),
      pin_graph_rules: pinGraphRules,
      related_pins_status: buildRelatedPinsStatus(pinGraphRules),
      watchlist_sweep_interval_days: DEFAULT_WORKSPACE_SETTINGS.watchlist_sweep_interval_days,
      workspace_id: wid
    };
  }

  const [row] = await sql`
    SELECT
      workspace_id,
      max_pin_age_days,
      min_repin_count,
      min_save_count,
      default_serp_top_n,
      auto_track_serp_creators,
      default_newborn_cadence_days,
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
  if (!row) {
    const pinGraphRules = normalizePinGraphRules();
    return {
      ...DEFAULT_WORKSPACE_SETTINGS,
      extraction_targets: normalizeExtractionTargets(),
      pin_graph_rules: pinGraphRules,
      related_pins_status: buildRelatedPinsStatus(pinGraphRules),
      watchlist_sweep_interval_days: DEFAULT_WORKSPACE_SETTINGS.watchlist_sweep_interval_days,
      workspace_id: wid,
      has_cookie: false,
      cookie_health: 'missing',
      cookie_checked_at: null,
      cookie_last_error: null
    };
  }
  const hasCookie = Boolean(row.has_cookie);
  const pinGraphRules = normalizePinGraphRules(row.pin_graph_rules);
  const sweepIntervalDays = normalizeWatchlistSweepInterval(row.watchlist_sweep_interval_days, 7);
  const newbornCadenceDays = normalizeNewbornCadenceDays(row.default_newborn_cadence_days, 10);
  const autoTrackSerpCreators = typeof row.auto_track_serp_creators === 'boolean'
    ? row.auto_track_serp_creators
    : true;
  const rawMode = String(row.execution_mode ?? '').trim().toLowerCase();
  const executionMode = ['auto', 'direct', 'fleet'].includes(rawMode) ? rawMode : 'fleet';
  return {
    ...DEFAULT_WORKSPACE_SETTINGS,
    ...row,
    workspace_id: Number(row.workspace_id),
    max_pin_age_days: Number(row.max_pin_age_days ?? 30),
    min_repin_count: Number(row.min_repin_count ?? 20),
    min_save_count: Number(row.min_save_count ?? 0),
    default_serp_top_n: Number(row.default_serp_top_n ?? 25),
    auto_track_serp_creators: autoTrackSerpCreators,
    default_newborn_cadence_days: newbornCadenceDays,
    watchlist_sweep_interval_days: sweepIntervalDays,
    execution_mode: executionMode,
    extraction_targets: normalizeExtractionTargets(row.extraction_targets),
    pin_graph_rules: pinGraphRules,
    related_pins_status: buildRelatedPinsStatus(pinGraphRules),
    has_cookie: hasCookie,
    cookie_health: row.cookie_health || (hasCookie ? 'untested' : 'missing'),
    cookie_checked_at: row.cookie_checked_at || null,
    cookie_last_error: row.cookie_last_error || null
  };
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
  const defaultNewbornCadenceDays = normalizeNewbornCadenceDays(
    patch.default_newborn_cadence_days,
    current.default_newborn_cadence_days ?? 10
  );
  const watchlistSweepIntervalDays = normalizeWatchlistSweepInterval(
    patch.watchlist_sweep_interval_days,
    current.watchlist_sweep_interval_days
  );
  if (patch.execution_mode !== undefined && patch.execution_mode !== null && typeof patch.execution_mode !== 'string') {
    throw Object.assign(new Error('execution_mode must be a string.'), { status: 400, statusCode: 400 });
  }
  const rawMode = String(patch.execution_mode ?? current.execution_mode ?? 'fleet').trim().toLowerCase();
  const executionMode = ['auto', 'direct', 'fleet'].includes(rawMode) ? rawMode : 'fleet';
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
      watchlist_sweep_interval_days,
      execution_mode,
      extraction_targets,
      pin_graph_rules,
      updated_at
    ) VALUES (
      ${wid},
      ${maxPinAgeDays},
      ${minRepinCount},
      ${minSaveCount},
      ${defaultSerpTopN},
      ${autoTrackSerpCreators},
      ${defaultNewbornCadenceDays},
      ${watchlistSweepIntervalDays},
      ${executionMode},
      ${jsonbParam(sql, extractionTargets)},
      ${jsonbParam(sql, pinGraphRules)},
      NOW()
    )
    ON CONFLICT (workspace_id) DO UPDATE SET
      max_pin_age_days = EXCLUDED.max_pin_age_days,
      min_repin_count = EXCLUDED.min_repin_count,
      min_save_count = EXCLUDED.min_save_count,
      default_serp_top_n = EXCLUDED.default_serp_top_n,
      auto_track_serp_creators = EXCLUDED.auto_track_serp_creators,
      default_newborn_cadence_days = EXCLUDED.default_newborn_cadence_days,
      watchlist_sweep_interval_days = EXCLUDED.watchlist_sweep_interval_days,
      execution_mode = EXCLUDED.execution_mode,
      extraction_targets = EXCLUDED.extraction_targets,
      pin_graph_rules = EXCLUDED.pin_graph_rules,
      updated_at = NOW()
    RETURNING
      workspace_id,
      max_pin_age_days,
      min_repin_count,
      min_save_count,
      default_serp_top_n,
      auto_track_serp_creators,
      default_newborn_cadence_days,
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
  const savedRawMode = String(saved?.execution_mode ?? executionMode ?? 'fleet').trim().toLowerCase();
  const savedExecutionMode = ['auto', 'direct', 'fleet'].includes(savedRawMode) ? savedRawMode : 'fleet';
  return {
    ...saved,
    workspace_id: Number(saved?.workspace_id ?? wid),
    default_serp_top_n: Number(saved?.default_serp_top_n ?? defaultSerpTopN),
    auto_track_serp_creators: savedAutoTrack,
    default_newborn_cadence_days: savedCadenceDays,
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

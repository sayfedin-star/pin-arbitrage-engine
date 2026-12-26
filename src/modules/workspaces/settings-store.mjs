/**
 * Workspace Settings Persistence Store (`src/modules/workspaces/settings-store.mjs`)
 *
 * Layer-3 module handling DB reads and validated upserts for `workspace_settings` (`< 300 LOC`),
 * strictly segregated from `public.workspace_cookie_pool` projections (`cookiePoolSummary`).
 */

import { jsonbParam, runInTx } from '../../db/client.mjs';
import { parseJsonObject } from '../../utils.mjs';
import { invalidateWorkspaceMutation } from './workspace-invalidation.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  DEFAULT_WORKSPACE_SETTINGS,
  DEFAULT_AUTH_MAX_SHARDS_PER_COOKIE,
  WORKSPACE_OPERATIONAL_DEFAULTS,
  parsePositiveWorkspaceId,
  normalizeWatchlistSweepInterval,
  normalizeNewbornCadenceDays,
  normalizeTaxonomyRefreshDays,
  normalizeTaxonomyScopeIncludeRelated,
  normalizeWorkspacePinGraphRules,
  normalizeAuthMaxShardsPerCookie,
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
  { key: 'taxonomy_scope_include_related', def: true, norm: normalizeTaxonomyScopeIncludeRelated, allowNull: true }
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
    pin_graph_rules: normalizeWorkspacePinGraphRules(),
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
  const pinGraphRules = normalizeWorkspacePinGraphRules(row.pin_graph_rules, fb.pin_graph_rules);
  const pickBool = (key, def) => (typeof row[key] === 'boolean' ? row[key] : Boolean(fb[key] ?? def));
  return {
    ...DEFAULT_WORKSPACE_SETTINGS,
    workspace_id: Number(row.workspace_id ?? wid),
    max_pin_age_days: clampInt(row.max_pin_age_days, fb.max_pin_age_days ?? 30, 1, 3650),
    min_repin_count: clampInt(row.min_repin_count, fb.min_repin_count ?? 1500, 0, 10_000_000),
    default_serp_top_n: clampInt(row.default_serp_top_n, fb.default_serp_top_n ?? 25, 5, 50),
    auto_track_serp_creators: pickBool('auto_track_serp_creators', true),
    guest_only_discovery: pickBool('guest_only_discovery', false),
    default_newborn_cadence_days: normalizeNewbornCadenceDays(row.default_newborn_cadence_days, fb.default_newborn_cadence_days ?? 10),
    ...extFields,
    watchlist_daily_metrics_enabled: pickBool('watchlist_daily_metrics_enabled', true),
    watchlist_full_sweep_enabled: pickBool('watchlist_full_sweep_enabled', true),
    watchlist_sweep_interval_days: normalizeWatchlistSweepInterval(row.watchlist_sweep_interval_days, fb.watchlist_sweep_interval_days ?? 7),
    watchlist_pins_auto_related_enabled: pickBool('watchlist_pins_auto_related_enabled', false),
    auth_max_concurrent_shards_per_cookie: normalizeAuthMaxShardsPerCookie(
      row.auth_max_concurrent_shards_per_cookie,
      fb.auth_max_concurrent_shards_per_cookie ?? DEFAULT_AUTH_MAX_SHARDS_PER_COOKIE
    ),
    retention_enabled: pickBool('retention_enabled', false),
    retention_days: clampInt(row.retention_days, fb.retention_days ?? 95, 30, 3650),
    capture_promoted_ads: pickBool('capture_promoted_ads', false),
    pin_graph_rules: pinGraphRules,
    ...(row.updated_at !== undefined ? { updated_at: row.updated_at } : {})
  };
}

async function selectWorkspaceSettingsRow(sql, wid, { forUpdate = false } = {}) {
  const lockSql = forUpdate ? sql`FOR UPDATE` : sql``;
  const rows = await sql`
    SELECT
      workspace_id, max_pin_age_days, min_repin_count, default_serp_top_n,
      auto_track_serp_creators, guest_only_discovery, default_newborn_cadence_days,
      watchlist_daily_metrics_enabled, watchlist_full_sweep_enabled, watchlist_sweep_interval_days,
      watchlist_pins_auto_related_enabled,
      auth_max_concurrent_shards_per_cookie, retention_enabled, retention_days, capture_promoted_ads,
      extraction_targets, pin_graph_rules, updated_at
    FROM workspace_settings
    WHERE workspace_id = ${wid}
    LIMIT 1
    ${lockSql};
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

  const maxShardsPerCookie = normalizeAuthMaxShardsPerCookie(
    row?.auth_max_concurrent_shards_per_cookie,
    DEFAULT_AUTH_MAX_SHARDS_PER_COOKIE
  );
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
            guest_only_discovery: row.guest_only_discovery,
            pin_graph_rules: normalizeWorkspacePinGraphRules(row.pin_graph_rules),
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
  const pick = pickValidatedInt;
  const lockForDisable = patch?.capture_promoted_ads === false;

  const { saved, fallback, deactivatedPromoted } = await runInTx(sql, async (tx) => {
    const rawExistingRow = (tx && typeof tx === 'function')
      ? await selectWorkspaceSettingsRow(tx, wid, { forUpdate: lockForDisable })
      : null;
    const current = projectWorkspaceSettingsRow(rawExistingRow, wid);
    const rawExistingExt = parseJsonObjectSafe(rawExistingRow?.extraction_targets);

    const maxPinAgeDays = pick(patch.max_pin_age_days, current.max_pin_age_days);
    const minRepinCount = pick(patch.min_repin_count, current.min_repin_count);
    const defaultSerpTopN = pick(patch.default_serp_top_n, current.default_serp_top_n);
    const autoTrackSerpCreators = parseOptionalBoolean(patch, 'auto_track_serp_creators', current.auto_track_serp_creators ?? true);
    const guestOnlyDiscovery = parseOptionalBoolean(patch, 'guest_only_discovery', current.guest_only_discovery ?? false);
    const defaultNewbornCadenceDays = normalizeNewbornCadenceDays(patch.default_newborn_cadence_days, current.default_newborn_cadence_days ?? 10);
    const watchlistDailyMetricsEnabled = parseOptionalBoolean(patch, 'watchlist_daily_metrics_enabled', current.watchlist_daily_metrics_enabled ?? true);
    const watchlistFullSweepEnabled = parseOptionalBoolean(patch, 'watchlist_full_sweep_enabled', current.watchlist_full_sweep_enabled ?? true);
    const watchlistSweepIntervalDays = normalizeWatchlistSweepInterval(patch.watchlist_sweep_interval_days, current.watchlist_sweep_interval_days);
    const watchlistPinsAutoRelatedEnabled = parseOptionalBoolean(patch, 'watchlist_pins_auto_related_enabled', current.watchlist_pins_auto_related_enabled ?? false);
    const authMaxConcurrentShardsPerCookie = pick(
      patch.auth_max_concurrent_shards_per_cookie,
      current.auth_max_concurrent_shards_per_cookie ?? DEFAULT_AUTH_MAX_SHARDS_PER_COOKIE
    );
    const retentionEnabled = parseOptionalBoolean(patch, 'retention_enabled', current.retention_enabled ?? false);
    const retentionDays = pick(patch.retention_days, current.retention_days ?? 95);
    const capturePromotedAds = parseOptionalBoolean(patch, 'capture_promoted_ads', current.capture_promoted_ads ?? false);
    const extFields = resolveExtTargetFields((s) => patch[s.key], current, { strict: true });
    const extractionTargetsForDb = {
      ...extractExtraExtractionTargetKeys(rawExistingExt),
      ...Object.fromEntries(EXT_TARGET_FIELD_SPECS.map((s) => [s.key, extFields[s.key]]))
    };
    const pinGraphRules = normalizeWorkspacePinGraphRules(patch.pin_graph_rules, current.pin_graph_rules);

    const [upserted] = await tx`
      INSERT INTO workspace_settings (
        workspace_id, max_pin_age_days, min_repin_count, min_save_count, default_serp_top_n,
        auto_track_serp_creators, default_newborn_cadence_days, watchlist_daily_metrics_enabled,
        watchlist_full_sweep_enabled, watchlist_sweep_interval_days,
        extraction_targets, pin_graph_rules, guest_only_discovery,
        watchlist_pins_auto_related_enabled, watchlist_pins_related_limit,
        auth_max_concurrent_shards_per_cookie, newborn_max_daily_campaigns, retention_enabled, retention_days, capture_promoted_ads, updated_at
      ) VALUES (
        ${wid}, ${maxPinAgeDays}, ${minRepinCount}, ${WORKSPACE_OPERATIONAL_DEFAULTS.min_save_count}, ${defaultSerpTopN},
        ${autoTrackSerpCreators}, ${defaultNewbornCadenceDays}, ${watchlistDailyMetricsEnabled},
        ${watchlistFullSweepEnabled}, ${watchlistSweepIntervalDays},
        ${jsonbParam(tx, extractionTargetsForDb)}, ${jsonbParam(tx, pinGraphRules)}, ${guestOnlyDiscovery},
        ${watchlistPinsAutoRelatedEnabled}, ${WORKSPACE_OPERATIONAL_DEFAULTS.watchlist_pins_related_limit},
        ${authMaxConcurrentShardsPerCookie}, ${WORKSPACE_OPERATIONAL_DEFAULTS.newborn_max_daily_campaigns}, ${retentionEnabled}, ${retentionDays}, ${capturePromotedAds}, NOW()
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
        capture_promoted_ads = EXCLUDED.capture_promoted_ads,
        updated_at = NOW()
      RETURNING
        workspace_id, max_pin_age_days, min_repin_count, default_serp_top_n,
        auto_track_serp_creators, guest_only_discovery, default_newborn_cadence_days,
        watchlist_daily_metrics_enabled, watchlist_full_sweep_enabled, watchlist_sweep_interval_days,
        watchlist_pins_auto_related_enabled,
        auth_max_concurrent_shards_per_cookie, retention_enabled, retention_days, capture_promoted_ads,
        extraction_targets, pin_graph_rules, updated_at;
    `;

    const turningOffPromoted = current.capture_promoted_ads === true && capturePromotedAds === false;
    if (turningOffPromoted) {
      await tx`
        WITH targets AS (
          SELECT workspace_id, keyword_id, ad_identity_key
          FROM keyword_serp_promoted_pins
          WHERE workspace_id = ${wid}
            AND is_active_latest = TRUE
          ORDER BY workspace_id ASC, keyword_id ASC, ad_identity_key ASC
          FOR UPDATE
        )
        UPDATE keyword_serp_promoted_pins kspp
        SET is_active_latest = FALSE,
            updated_at = NOW()
        FROM targets t
        WHERE kspp.workspace_id = t.workspace_id
          AND kspp.keyword_id = t.keyword_id
          AND kspp.ad_identity_key = t.ad_identity_key
          AND kspp.is_active_latest = TRUE;
      `;
    }

    return {
      saved: upserted,
      deactivatedPromoted: turningOffPromoted,
      fallback: {
        max_pin_age_days: maxPinAgeDays, min_repin_count: minRepinCount,
        default_serp_top_n: defaultSerpTopN, auto_track_serp_creators: autoTrackSerpCreators,
        guest_only_discovery: guestOnlyDiscovery, default_newborn_cadence_days: defaultNewbornCadenceDays,
        ...extFields,
        watchlist_daily_metrics_enabled: watchlistDailyMetricsEnabled,
        watchlist_full_sweep_enabled: watchlistFullSweepEnabled,
        watchlist_sweep_interval_days: watchlistSweepIntervalDays,
        watchlist_pins_auto_related_enabled: watchlistPinsAutoRelatedEnabled,
        auth_max_concurrent_shards_per_cookie: authMaxConcurrentShardsPerCookie,
        retention_enabled: retentionEnabled,
        retention_days: retentionDays,
        capture_promoted_ads: capturePromotedAds,
        pin_graph_rules: pinGraphRules
      }
    };
  });

  invalidateWorkspaceMutation(wid, {
    scopes: deactivatedPromoted ? ['workspace_settings', 'folders', 'keywords'] : ['workspace_settings', 'folders']
  });
  return projectWorkspaceSettingsRow(saved, wid, fallback);
}

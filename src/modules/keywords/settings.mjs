/**
 * Keyword Settings, Workspace SERP Quota Configuration & Dynamic Registration (`< 300 LOC`)
 *
 * Aligns 100% to V6 Clean-Slate `workspace_settings.default_serp_top_n` (`25`, `5..50`),
 * `auto_track_serp_creators` (`true`), `default_newborn_cadence_days` (`10`), and
 * workspace-scoped `keyword_folder_items.serp_top_n` / `keyword_serp_positions (workspace_id, keyword_id, pin_id)`.
 */

import { clampSerpTopN } from '../../lib/validators.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  WORKSPACE_OPERATIONAL_DEFAULTS,
  parsePositiveWorkspaceId,
  normalizeNewbornCadenceDays,
  getWorkspaceSettingsBundle,
  resolveActivePinterestCookie,
  resolveEffectiveExecutionMode
} from '../workspaces/context.mjs';

const MIN_SERP_QUOTA = 5;
const MAX_SERP_QUOTA = 50;
const DEFAULT_SERP_QUOTA = 25;

export function clampSerpQuota(value, fallback = DEFAULT_SERP_QUOTA) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.max(MIN_SERP_QUOTA, Math.min(MAX_SERP_QUOTA, Math.round(parsed)));
}

export { clampSerpTopN };

/**
 * Precedence resolver for SERP pin harvest quota:
 * explicitMaxPins > folderMaxPins > keywordTargetPins > appSettings.default_serp_top_n/max_serp_pins > keywordPagesLimit * 25 > 25
 */
export function resolveEffectiveSerpQuota({
  explicitMaxPins = null,
  keywordTargetPins = null,
  keywordPagesLimit = null,
  folderMaxPins = null,
  appSettings = null
} = {}) {
  const candidates = [
    explicitMaxPins,
    folderMaxPins,
    keywordTargetPins,
    appSettings?.default_serp_top_n,
    appSettings?.max_serp_pins,
    (keywordPagesLimit !== undefined && keywordPagesLimit !== null && keywordPagesLimit !== '' && Number(keywordPagesLimit) > 0)
      ? Number(keywordPagesLimit) * 25
      : null
  ];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === '') continue;
    const num = Number(candidate);
    if (Number.isFinite(num) && num > 0) {
      return clampSerpQuota(num, DEFAULT_SERP_QUOTA);
    }
  }
  return DEFAULT_SERP_QUOTA;
}

/**
 * Retrieves workspace-scoped keyword crawl intelligence settings from `workspace_settings` SSOT.
 * Never returns raw Pinterest cookies.
 */
export async function getAppSettings(
  sql,
  { workspaceId = DEFAULT_WORKSPACE_ID, env = null, wsSettings = null, resolvedCookie = null } = {}
) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  let defaultSerpTopN = DEFAULT_SERP_QUOTA;
  let autoTrackSerpCreators = true;
  let capturePromotedAds = false;
  let defaultNewbornCadenceDays = 10;
  let maxPinAgeDays = 30;
  let minRepinCount = 1500;
  const minSaveCount = WORKSPACE_OPERATIONAL_DEFAULTS.min_save_count;
  const executionMode = resolveEffectiveExecutionMode({ requestedMode: null, env });
  let pinGraphRules = {};

  const bundle = (!wsSettings && sql && typeof sql === 'function')
    ? await getWorkspaceSettingsBundle(sql, wid, { includeCookieEnc: !resolvedCookie, env })
    : null;
  const row = wsSettings || bundle?.wsSettings || null;
  if (row) {
    if (row.default_serp_top_n != null) defaultSerpTopN = clampSerpTopN(row.default_serp_top_n, DEFAULT_SERP_QUOTA);
    if (typeof row.auto_track_serp_creators === 'boolean') autoTrackSerpCreators = row.auto_track_serp_creators;
    if (typeof row.capture_promoted_ads === 'boolean') capturePromotedAds = row.capture_promoted_ads;
    if (row.default_newborn_cadence_days != null) {
      defaultNewbornCadenceDays = normalizeNewbornCadenceDays(row.default_newborn_cadence_days, 10);
    }
    if (row.max_pin_age_days != null) maxPinAgeDays = Math.max(1, Math.min(3650, Math.round(Number(row.max_pin_age_days) || 30)));
    if (row.min_repin_count != null) minRepinCount = Math.max(0, Math.round(Number(row.min_repin_count) || 0));
    if (row.pin_graph_rules && typeof row.pin_graph_rules === 'object') pinGraphRules = row.pin_graph_rules;
  }

  const cookieState = resolvedCookie
    || bundle?.resolvedCookie
    || await resolveActivePinterestCookie(sql, { workspaceId: wid, env });
  if (cookieState?.decryptFailed) {
    const err = new Error(`Workspace ${wid} Pinterest cookie decryption failed (${cookieState.errorCode || 'SECRET_DECRYPT_FAILED'}).`);
    err.status = 500;
    err.statusCode = 500;
    err.code = cookieState.errorCode || 'SECRET_DECRYPT_FAILED';
    throw err;
  }

  return {
    workspace_id: wid,
    enable_serp_harvest: true,
    default_serp_top_n: defaultSerpTopN,
    auto_track_serp_creators: autoTrackSerpCreators,
    capture_promoted_ads: capturePromotedAds,
    default_newborn_cadence_days: defaultNewbornCadenceDays,
    max_serp_pins: defaultSerpTopN,
    max_catalog_inspect: 0,
    exclude_promoted: true,
    exclude_boards_and_suggestions: true,
    exclude_ignored_pins: true,
    execution_mode: executionMode,
    max_pin_age_days: maxPinAgeDays,
    min_repin_count: minRepinCount,
    min_save_count: minSaveCount,
    pin_graph_rules: pinGraphRules,
    has_pinterest_cookie: Boolean(cookieState?.hasCookie)
  };
}

export { batchRegisterKeywords, resolveKeywordBySlug } from './keyword-registration.mjs';

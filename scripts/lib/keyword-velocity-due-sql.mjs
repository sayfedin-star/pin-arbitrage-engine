/**
 * scripts/lib/keyword-velocity-due-sql.mjs
 *
 * Canonical Layer-6 SSOT for Phase 1B due-pin SQL predicates & unified 6-surface
 * due-pin SQL kernel (shared by Stage 0 `dispatch`, Stage 1B `phase1b-due-pins-sql.mjs`,
 * Pass 2 `keyword-velocity-hydrate.mjs`, Hub flush `keyword-velocity-flush.mjs`,
 * and Stage 2 `keyword-fleet-resume.mjs`).
 */

import { normalizePositiveIntList as normalizePositiveIdList } from '../../src/lib/validators.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import {
  activeVelocityCampaignFilterSql, assertSafeTableAlias, makeRawSqlFragment, trackedCreatorPinWatchlistGuardSql
} from '../../src/lib/sql-guards.mjs';
import {
  buildCampaignNotDismissedPinSql, buildNewbornNotDismissedPinSql
} from '../../src/modules/workspaces/campaign-dismissals-sql.mjs';
import {
  creatorNotPersonalStatusSql, creatorNotRemoved404StatusSql
} from '../../src/modules/workspaces/entity-status-sql.mjs';
import {
  normalizeEmptyAnnotationRetryEnabled, normalizeEmptyAnnotationRetryDays
} from '../../src/modules/workspaces/settings-helpers.mjs';
import { toIsoOrNull } from '../../src/utils.mjs';
import { isWildcardTarget, splitCsv, toPositiveIntOrNull } from './fleet-matrix.mjs';

const ISO_TS_PG_REGEX = '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:[.][0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})$';

export function normalizeDueTargetTerms(targetTermsOrCsv) {
  if (Array.isArray(targetTermsOrCsv)) {
    return Array.from(new Set(targetTermsOrCsv.map((t) => String(t ?? '').trim().toLowerCase()).filter(Boolean)));
  }
  const raw = String(targetTermsOrCsv || '').trim().toLowerCase();
  if (!raw || isWildcardTarget(raw)) return [];
  return splitCsv(raw, { lower: true, unique: true });
}

function buildAnnotationSatisfiedSql(alias, { emptyAnnotationRetryEnabled = true, emptyAnnotationRetryDays = 7 } = {}) {
  const a = assertSafeTableAlias(alias);
  const retryEnabled = normalizeEmptyAnnotationRetryEnabled(emptyAnnotationRetryEnabled, true);
  const retryDays = normalizeEmptyAnnotationRetryDays(emptyAnnotationRetryDays, 7);
  const hasAnnotationsSql = `COALESCE(jsonb_typeof(${a}.visual_annotations) = 'array' AND jsonb_array_length(${a}.visual_annotations) > 0, FALSE)`;
  const hasCheckedSql = `COALESCE(${a}.metadata->>'deep_dna_checked_at', '') ~ '${ISO_TS_PG_REGEX}'`;
  const hasRetriedSql = `COALESCE(${a}.metadata->>'empty_annotation_retried_at', '') ~ '${ISO_TS_PG_REGEX}'`;
  return retryEnabled
    ? `(${hasAnnotationsSql} OR (${hasCheckedSql} AND (${hasRetriedSql} OR CASE WHEN ${hasCheckedSql} THEN (${a}.metadata->>'deep_dna_checked_at')::timestamptz <= NOW() AND (${a}.metadata->>'deep_dna_checked_at')::timestamptz > NOW() - INTERVAL '${retryDays} days' ELSE FALSE END)))`
    : `(${hasAnnotationsSql} OR ${hasCheckedSql})`;
}

/**
 * Canonical Phase 1B worker due-pin predicate (3-valued NULL-safe, 100% De Morgan equivalent
 * to `buildDueFilterSql` using `>= cleanDay::date` consistently).
 */
export function buildPhase1BDuePinPredicateSql(targetSql, {
  alias = 'ump', bypassSameDaySkip = false, targetUtcDate = null,
  enforceDailyFreshnessCap = false, runStartedAt = null,
  emptyAnnotationRetryEnabled = true, emptyAnnotationRetryDays = 7
} = {}) {
  if (bypassSameDaySkip) return makeRawSqlFragment(targetSql, '');
  const a = assertSafeTableAlias(alias);
  const annotationSatisfiedSql = buildAnnotationSatisfiedSql(a, { emptyAnnotationRetryEnabled, emptyAnnotationRetryDays });
  if (enforceDailyFreshnessCap === true) {
    const cleanTargetDay = /^\d{4}-\d{2}-\d{2}$/.test(String(targetUtcDate || '')) ? String(targetUtcDate) : null;
    const scrapedSameDaySql = cleanTargetDay
      ? `(${a}.last_scraped_at AT TIME ZONE 'UTC')::date >= '${cleanTargetDay}'::date`
      : `(${a}.last_scraped_at AT TIME ZONE 'UTC')::date >= (NOW() AT TIME ZONE 'UTC')::date`;
    const attemptedTodaySql = cleanTargetDay
      ? `COALESCE(${a}.metadata->>'hydration_attempted_utc', '') >= '${cleanTargetDay}'`
      : `COALESCE(${a}.metadata->>'hydration_attempted_utc', '') >= to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD')`;
    return makeRawSqlFragment(targetSql, `AND NOT (
      (${a}.last_scraped_at IS NOT NULL AND ${scrapedSameDaySql}
        AND ${a}.is_hydrated = TRUE AND ${a}.save_count IS NOT NULL AND ${a}.created_at_pinterest IS NOT NULL
        AND COALESCE(${a}.creation_method, '') <> 'unhydrated_stub' AND ${annotationSatisfiedSql})
      OR (${attemptedTodaySql}
        AND (${a}.save_count IS NULL OR ${a}.is_hydrated = FALSE))
    )`);
  }
  const cleanRunStartedAt = toIsoOrNull(runStartedAt);
  if (!cleanRunStartedAt) return makeRawSqlFragment(targetSql, '');
  const attemptedThisRunSql = `(CASE WHEN COALESCE(${a}.metadata->>'hydration_attempted_at', '') ~ '${ISO_TS_PG_REGEX}' THEN (${a}.metadata->>'hydration_attempted_at')::timestamptz >= '${cleanRunStartedAt}'::timestamptz ELSE FALSE END)`;
  return makeRawSqlFragment(targetSql, `AND NOT (
    (${a}.last_scraped_at IS NOT NULL AND ${a}.last_scraped_at >= '${cleanRunStartedAt}'::timestamptz
      AND ${a}.is_hydrated = TRUE AND ${a}.save_count IS NOT NULL AND ${a}.created_at_pinterest IS NOT NULL
      AND COALESCE(${a}.creation_method, '') <> 'unhydrated_stub' AND ${annotationSatisfiedSql})
    OR (${attemptedThisRunSql}
      AND (${a}.save_count IS NULL OR ${a}.is_hydrated = FALSE))
  )`);
}

/**
 * Canonical per-`(workspace_id, keyword_id)` active-velocity EXISTS predicate SSOT shared by
 * Pass-2 hydration (`keyword-velocity-hydrate.mjs`) and unscoped Hub flushes (`keyword-velocity-flush.mjs`).
 */
export function buildActiveVelocityWsKeywordExistsSql(db, kspAlias = 'ksp') {
  const a = assertSafeTableAlias(kspAlias);
  const wsCol = makeRawSqlFragment(db, `${a}.workspace_id`);
  const kwCol = makeRawSqlFragment(db, `${a}.keyword_id`);
  return db`(
    EXISTS (
      SELECT 1 FROM keyword_folder_items kfi
      JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
      WHERE kfi.workspace_id = ${wsCol} AND kfi.keyword_id = ${kwCol}
        AND kfi.is_active = TRUE AND ${activeVelocityCampaignFilterSql(db, 'kf')}
    )
    OR (
      EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${wsCol} AND wk.keyword_id = ${kwCol} AND wk.is_active = TRUE)
      AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_any WHERE kfi_any.workspace_id = ${wsCol} AND kfi_any.keyword_id = ${kwCol})
    )
  )`;
}

function buildActiveVelocityWsKeywordsCteSql(db, { wid = null, kwIds = [], kid = null, cleanTerms = [] } = {}) {
  const kwFilterKfi = kid !== null ? db`AND kfi.keyword_id = ${kid}` : (kwIds.length > 0 ? db`AND kfi.keyword_id = ANY(${kwIds}::int[])` : db``);
  const kwFilterWk = kid !== null ? db`AND wk.keyword_id = ${kid}` : (kwIds.length > 0 ? db`AND wk.keyword_id = ANY(${kwIds}::int[])` : db``);
  const tkJoinKfi = cleanTerms.length > 0 ? db`JOIN tracked_keywords tk ON tk.id = kfi.keyword_id` : db``;
  const tkJoinWk = cleanTerms.length > 0 ? db`JOIN tracked_keywords tk ON tk.id = wk.keyword_id` : db``;
  const termsFilter = cleanTerms.length > 0 ? db`AND LOWER(tk.keyword) = ANY(${cleanTerms})` : db``;
  return db`
    WITH active_velocity_ws_keywords AS MATERIALIZED (
      SELECT DISTINCT kfi.workspace_id, kfi.keyword_id
      FROM keyword_folder_items kfi
      JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
      ${tkJoinKfi}
      WHERE kfi.is_active = TRUE ${kwFilterKfi}
        AND (${wid}::int IS NULL OR kf.workspace_id = ${wid})
        AND ${activeVelocityCampaignFilterSql(db, 'kf')} ${termsFilter}
      UNION
      SELECT wk.workspace_id, wk.keyword_id
      FROM workspace_keywords wk
      ${tkJoinWk}
      WHERE wk.is_active = TRUE ${kwFilterWk}
        AND (${wid}::int IS NULL OR wk.workspace_id = ${wid}) ${termsFilter}
        AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi_any WHERE kfi_any.workspace_id = wk.workspace_id AND kfi_any.keyword_id = wk.keyword_id)
    )`;
}

function buildUmpSurfaceParts(db, pinColExpr, includeUmpJoin, liveUmpSql, dueSql) {
  if (!includeUmpJoin) return { joinSql: db``, whereSql: db`` };
  const pinCol = makeRawSqlFragment(db, pinColExpr);
  return {
    joinSql: db`JOIN universal_master_pins ump ON ump.pin_id = ${pinCol}`,
    whereSql: db`AND ${liveUmpSql} ${dueSql}`
  };
}

/**
 * Unified Surface 1 (`keyword_serp_positions`) SQL builder across Modes A (`keyword_sweep`),
 * B (`pin_partition`), and C (`folder_pin_partition`). Enforces active-velocity workspace/folder
 * ownership on 100% of queries (whether `wid` is null or non-null, `kwIds`/`cleanTerms` empty or set).
 */
export function buildSerpDueSurfaceSql(db, {
  wid = null, fid = null, kid = null, kwIds = [], cleanTerms = [],
  includeCte = true, includeRankMeta = false, liveUmpSql = null, dueSql = null
} = {}) {
  const notIgnoredSql = db`NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)`;
  const ump = buildUmpSurfaceParts(db, 'ksp.pin_id', includeRankMeta, liveUmpSql, dueSql);
  const selectHeadSql = includeRankMeta
    ? db`SELECT DISTINCT ON (ksp.pin_id) ksp.pin_id, ksp.is_displaced,
        LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999), COALESCE(ksp.last_known_rank, 9999), COALESCE(ksp.last_known_guest_rank, 9999))::int AS best_rank`
    : db`SELECT ksp.pin_id`;
  const orderBySql = includeRankMeta
    ? db`ORDER BY ksp.pin_id ASC, ksp.is_displaced ASC,
        LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999), COALESCE(ksp.last_known_rank, 9999), COALESCE(ksp.last_known_guest_rank, 9999)) ASC`
    : db``;

  if (fid !== null) {
    const tkJoinSql = cleanTerms.length > 0 ? db`JOIN tracked_keywords tk ON tk.id = ksp.keyword_id` : db``;
    const termsFilterSql = cleanTerms.length > 0 ? db`AND LOWER(tk.keyword) = ANY(${cleanTerms})` : db``;
    const kwFilterSql = kwIds.length > 0 ? db`AND ksp.keyword_id = ANY(${kwIds}::int[])` : db``;
    return db`
      ${selectHeadSql}
      FROM keyword_serp_positions ksp
      JOIN keyword_folder_items kfi ON kfi.workspace_id = ksp.workspace_id AND kfi.keyword_id = ksp.keyword_id
      JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
      ${tkJoinSql} ${ump.joinSql}
      WHERE kfi.folder_id = ${fid} AND (${wid}::int IS NULL OR kfi.workspace_id = ${wid})
        AND kfi.is_active = TRUE AND ${activeVelocityCampaignFilterSql(db, 'kf')}
        ${termsFilterSql} ${kwFilterSql} AND ksp.pin_id IS NOT NULL AND ksp.pin_id <> ''
        ${ump.whereSql} AND ${notIgnoredSql}
      ${orderBySql}`;
  }

  const cteSql = includeCte ? buildActiveVelocityWsKeywordsCteSql(db, { wid, kwIds, kid, cleanTerms }) : db``;
  const kspKwFilterSql = kid !== null ? db`AND ksp.keyword_id = ${kid}` : (kwIds.length > 0 ? db`AND ksp.keyword_id = ANY(${kwIds}::int[])` : db``);
  return db`
    ${cteSql}
    ${selectHeadSql}
    FROM keyword_serp_positions ksp
    JOIN active_velocity_ws_keywords awk ON awk.workspace_id = ksp.workspace_id AND awk.keyword_id = ksp.keyword_id
    ${ump.joinSql}
    WHERE (${wid}::int IS NULL OR ksp.workspace_id = ${wid}) ${kspKwFilterSql}
      AND ksp.pin_id IS NOT NULL AND ksp.pin_id <> '' ${ump.whereSql} AND ${notIgnoredSql}
    ${orderBySql}`;
}

/** Surface 2 (`campaign_tracked_pins`) SSOT builder shared by Stage 0/1B/2. */
export function buildCampaignTrackedDueSurfaceSql(db, { wid = null, fid = null, includeUmpJoin = false, liveUmpSql = null, dueSql = null } = {}) {
  const ctpNotDismissedSql = buildCampaignNotDismissedPinSql(db, { workspaceIdExpr: 'ctp.workspace_id', folderIdExpr: 'ctp.folder_id', pinIdExpr: 'ctp.pin_id' });
  const ump = buildUmpSurfaceParts(db, 'ctp.pin_id', includeUmpJoin, liveUmpSql, dueSql);
  const selectSql = includeUmpJoin ? db`SELECT DISTINCT ctp.pin_id` : db`SELECT ctp.pin_id`;
  const folderCondSql = fid !== null ? db`ctp.folder_id = ${fid} AND` : db``;
  return db`
    ${selectSql} FROM campaign_tracked_pins ctp
    JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ctp.workspace_id ${ump.joinSql}
    WHERE ${folderCondSql} ctp.is_active = TRUE AND ctp.pin_id ~ '^[0-9]{10,30}$'
      AND (${wid}::int IS NULL OR ctp.workspace_id = ${wid}) AND ${activeVelocityCampaignFilterSql(db, 'kf')}
      AND ${ctpNotDismissedSql} ${ump.whereSql}`;
}

/** Surface 3 (`workspace_watchlist` pin) SSOT builder shared by Stage 0/1B/2. */
export function buildWatchlistPinDueSurfaceSql(db, { wid = null, includeUmpJoin = false, liveUmpSql = null, dueSql = null } = {}) {
  const ump = buildUmpSurfaceParts(db, 'ww.entity_key', includeUmpJoin, liveUmpSql, dueSql);
  const selectSql = includeUmpJoin ? db`SELECT DISTINCT ww.entity_key AS pin_id` : db`SELECT ww.entity_key AS pin_id`;
  return db`
    ${selectSql} FROM workspace_watchlist ww
    LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id ${ump.joinSql}
    WHERE ww.entity_type = 'pin' AND ww.is_paused = FALSE
      AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
      AND ww.entity_key ~ '^[0-9]{10,30}$' AND (${wid}::int IS NULL OR ww.workspace_id = ${wid}) ${ump.whereSql}`;
}

/** Surface 4 (`workspace_newborn_pins`) SSOT builder shared by Stage 0/1B/2. */
export function buildNewbornDueSurfaceSql(db, {
  wid = null, fid = null, bindDismissFolderId = false, includeUmpJoin = false, liveUmpSql = null, dueSql = null
} = {}) {
  const wnpNotDismissedSql = buildNewbornNotDismissedPinSql(db, (fid !== null && bindDismissFolderId) ? { wnpAlias: 'wnp', folderId: fid } : { wnpAlias: 'wnp' });
  const ump = buildUmpSurfaceParts(db, 'wnp.pin_id', includeUmpJoin, liveUmpSql, dueSql);
  const selectSql = includeUmpJoin ? db`SELECT DISTINCT wnp.pin_id` : db`SELECT wnp.pin_id`;
  if (fid !== null) {
    return db`
      ${selectSql} FROM workspace_newborn_pins wnp
      JOIN keyword_folders kf ON kf.id = wnp.folder_id AND kf.workspace_id = wnp.workspace_id ${ump.joinSql}
      WHERE wnp.folder_id = ${fid} AND wnp.stage IN ('discovered', 'watchlist', 'promoted')
        AND wnp.pin_id ~ '^[0-9]{10,30}$' AND (${wid}::int IS NULL OR wnp.workspace_id = ${wid})
        AND ${activeVelocityCampaignFilterSql(db, 'kf')} AND ${wnpNotDismissedSql} ${ump.whereSql}`;
  }
  return db`
    ${selectSql} FROM workspace_newborn_pins wnp ${ump.joinSql}
    LEFT JOIN keyword_folders kf ON kf.id = wnp.folder_id AND kf.workspace_id = wnp.workspace_id
    WHERE wnp.stage IN ('discovered', 'watchlist', 'promoted') AND wnp.pin_id ~ '^[0-9]{10,30}$'
      AND (${wid}::int IS NULL OR wnp.workspace_id = ${wid})
      AND (wnp.folder_id IS NULL OR ${activeVelocityCampaignFilterSql(db, 'kf')})
      AND ${wnpNotDismissedSql} ${ump.whereSql}`;
}

/** Surface 5 (`workspace_creator_tracked_pins`) SSOT builder with active ownership & creator guards. */
export function buildCreatorTrackedDueSurfaceSql(db, { wid = null, includeUmpJoin = false, liveUmpSql = null, dueSql = null } = {}) {
  const ump = buildUmpSurfaceParts(db, 'wctp.pin_id', includeUmpJoin, liveUmpSql, dueSql);
  const selectSql = includeUmpJoin ? db`SELECT DISTINCT wctp.pin_id` : db`SELECT wctp.pin_id`;
  return db`
    ${selectSql} FROM public.workspace_creator_tracked_pins wctp
    INNER JOIN public.competitor_profiles cp ON cp.id = wctp.competitor_id ${ump.joinSql}
    WHERE wctp.is_active = TRUE AND wctp.pin_id ~ '^[0-9]{10,30}$'
      AND (${wid}::int IS NULL OR wctp.workspace_id = ${wid})
      AND ${creatorNotRemoved404StatusSql(db, 'cp')} AND ${creatorNotPersonalStatusSql(db, 'cp')}
      AND ${trackedCreatorPinWatchlistGuardSql(db, { wctpAlias: 'wctp', cpAlias: 'cp' })}
      AND (
        EXISTS (
          SELECT 1 FROM folder_competitor_items fci_own
          JOIN keyword_folders kf_own ON kf_own.id = fci_own.folder_id AND kf_own.workspace_id = fci_own.workspace_id
          WHERE fci_own.workspace_id = wctp.workspace_id AND fci_own.competitor_id = wctp.competitor_id
            AND fci_own.is_active = TRUE
            AND (wctp.source_folder_id IS NULL OR fci_own.folder_id = wctp.source_folder_id)
            AND ${activeVelocityCampaignFilterSql(db, 'kf_own')}
        )
        OR EXISTS (
          SELECT 1 FROM workspace_watchlist ww_own
          LEFT JOIN workspace_settings ws_own ON ws_own.workspace_id = ww_own.workspace_id
          WHERE ww_own.workspace_id = wctp.workspace_id AND ww_own.entity_type = 'creator'
            AND ww_own.entity_key = cp.username AND ww_own.is_paused = FALSE
            AND COALESCE(ws_own.watchlist_daily_metrics_enabled, TRUE) = TRUE
        )
      ) ${ump.whereSql}`;
}

/** Surface 6 (`competitor_board_pins` full-sweep watchlist) SSOT builder with daily-metrics toggle & creator guards. */
export function buildCreatorBoardDueSurfaceSql(db, { wid = null, includeUmpJoin = false, liveUmpSql = null, dueSql = null } = {}) {
  const ump = buildUmpSurfaceParts(db, 'cbp.pin_id', includeUmpJoin, liveUmpSql, dueSql);
  const selectSql = includeUmpJoin ? db`SELECT DISTINCT cbp.pin_id` : db`SELECT cbp.pin_id`;
  return db`
    ${selectSql} FROM competitor_board_pins cbp
    JOIN competitor_profiles cp ON cp.id = cbp.competitor_id
    JOIN workspace_watchlist ww ON ww.entity_type = 'creator' AND ww.entity_key = cp.username
    LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id ${ump.joinSql}
    WHERE ww.is_paused = FALSE AND ww.sweep_mode = 'full_sweep'
      AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
      AND ${creatorNotRemoved404StatusSql(db, 'cp')} AND ${creatorNotPersonalStatusSql(db, 'cp')}
      AND cbp.pin_id ~ '^[0-9]{10,30}$' AND (${wid}::int IS NULL OR ww.workspace_id = ${wid}) ${ump.whereSql}`;
}

function buildDueFilterSql(sql, cleanDay, {
  forceRefresh = false, enforceDailyFreshnessCap = false, runStartedAt = null,
  emptyAnnotationRetryEnabled = true, emptyAnnotationRetryDays = 7
} = {}) {
  if (forceRefresh) return sql``;
  const annotationSatisfiedSql = makeRawSqlFragment(sql, buildAnnotationSatisfiedSql('ump', { emptyAnnotationRetryEnabled, emptyAnnotationRetryDays }));
  if (enforceDailyFreshnessCap === true) {
    return sql`AND (
        ump.is_hydrated = FALSE
        OR ump.save_count IS NULL
        OR ump.last_scraped_at IS NULL
        OR (ump.last_scraped_at AT TIME ZONE 'UTC')::date < ${cleanDay}::date
        OR ump.created_at_pinterest IS NULL
        OR COALESCE(ump.creation_method, '') = 'unhydrated_stub'
        OR NOT ${annotationSatisfiedSql}
      ) AND ((ump.is_hydrated = TRUE AND ump.save_count IS NOT NULL) OR COALESCE(ump.metadata->>'hydration_attempted_utc', '') < ${cleanDay})`;
  }
  const cleanRunStartedAt = toIsoOrNull(runStartedAt);
  if (!cleanRunStartedAt) return sql``;
  const notAttemptedThisRunSql = makeRawSqlFragment(sql, `(CASE WHEN COALESCE(ump.metadata->>'hydration_attempted_at', '') ~ '${ISO_TS_PG_REGEX}' THEN (ump.metadata->>'hydration_attempted_at')::timestamptz < '${cleanRunStartedAt}'::timestamptz ELSE TRUE END)`);
  return sql`AND (
      ump.is_hydrated = FALSE
      OR ump.save_count IS NULL
      OR ump.last_scraped_at IS NULL
      OR ump.last_scraped_at < ${cleanRunStartedAt}::timestamptz
      OR ump.created_at_pinterest IS NULL
      OR COALESCE(ump.creation_method, '') = 'unhydrated_stub'
      OR NOT ${annotationSatisfiedSql}
    ) AND ((ump.is_hydrated = TRUE AND ump.save_count IS NOT NULL) OR ${notAttemptedThisRunSql})`;
}

/**
 * Unified 6-surface due velocity pin counter SSOT shared by Stage 0 `dispatch` and Stage 2 `consolidate`.
 * Uses the exact same 6 surface builders and active-velocity guards as `discoverOrderedDueVelocityPins`.
 */
export async function countDueVelocityPins(sql, {
  todayUtcIso = new Date().toISOString().slice(0, 10),
  workspaceId = null, folderId = null, targetKeyword = '', targetTerms = null,
  intakeBatchId = '', velocityKeywordIds = [], forceRefresh = false,
  enforceDailyFreshnessCap = false, runStartedAt = null,
  emptyAnnotationRetryEnabled = true, emptyAnnotationRetryDays = 7
} = {}) {
  if (typeof sql !== 'function') return 0;
  const cleanDay = /^\d{4}-\d{2}-\d{2}$/.test(String(todayUtcIso || '')) ? String(todayUtcIso) : new Date().toISOString().slice(0, 10);
  const wid = toPositiveIntOrNull(workspaceId);
  const fid = toPositiveIntOrNull(folderId);
  const kwIds = normalizePositiveIdList(velocityKeywordIds);
  const cleanTerms = normalizeDueTargetTerms(targetTerms ?? targetKeyword);
  const isTargetedRun = Boolean(String(intakeBatchId || '').trim() || cleanTerms.length > 0);
  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump');
  const dueCondSql = buildDueFilterSql(sql, cleanDay, { forceRefresh, enforceDailyFreshnessCap, runStartedAt, emptyAnnotationRetryEnabled, emptyAnnotationRetryDays });
  const readRemaining = (rows) => Math.max(0, Number(rows?.[0]?.remaining ?? rows?.[0]?.total ?? rows?.[0]?.cnt ?? 0));

  if (isTargetedRun && kwIds.length === 0 && cleanTerms.length === 0) return 0;

  if (fid !== null) {
    const serpSql = buildSerpDueSurfaceSql(sql, { wid, fid, kwIds, cleanTerms, includeCte: false, includeRankMeta: false });
    const standaloneSql = !isTargetedRun
      ? sql`
          UNION ${buildCampaignTrackedDueSurfaceSql(sql, { wid, fid })}
          UNION ${buildNewbornDueSurfaceSql(sql, { wid, fid })}`
      : sql``;
    const rows = await sql`
      SELECT COUNT(DISTINCT pool_pins.pin_id)::int AS remaining
      FROM (${serpSql} ${standaloneSql}) pool_pins
      JOIN universal_master_pins ump ON ump.pin_id = pool_pins.pin_id
      WHERE ${liveUmpSql} ${dueCondSql};`;
    return readRemaining(rows);
  }

  const cteSql = buildActiveVelocityWsKeywordsCteSql(sql, { wid, kwIds, cleanTerms });
  const serpSql = buildSerpDueSurfaceSql(sql, { wid, kwIds, cleanTerms, includeCte: false, includeRankMeta: false });
  if (isTargetedRun) {
    const rows = await sql`
      ${cteSql}
      SELECT COUNT(DISTINCT pool_pins.pin_id)::int AS remaining
      FROM (${serpSql}) pool_pins
      JOIN universal_master_pins ump ON ump.pin_id = pool_pins.pin_id
      WHERE ${liveUmpSql} ${dueCondSql};`;
    return readRemaining(rows);
  }

  const rows = await sql`
    ${cteSql}
    SELECT COUNT(DISTINCT pool_pins.pin_id)::int AS remaining
    FROM (
      ${serpSql}
      UNION ${buildCampaignTrackedDueSurfaceSql(sql, { wid })}
      UNION ${buildWatchlistPinDueSurfaceSql(sql, { wid })}
      UNION ${buildNewbornDueSurfaceSql(sql, { wid })}
      UNION ${buildCreatorTrackedDueSurfaceSql(sql, { wid })}
      UNION ${buildCreatorBoardDueSurfaceSql(sql, { wid })}
    ) pool_pins
    JOIN universal_master_pins ump ON ump.pin_id = pool_pins.pin_id
    WHERE ${liveUmpSql} ${dueCondSql};`;
  return readRemaining(rows);
}

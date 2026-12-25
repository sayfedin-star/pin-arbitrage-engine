/**
 * scripts/lib/keyword-velocity-due-sql.mjs
 *
 * Canonical Layer-6 SSOT for Phase 1B due-pin SQL predicates & unified 6-pool
 * due-pin counting / modulo-20 bucket distribution (shared by Stage 0 `dispatch`,
 * Phase 1B workers `keyword-velocity-hydrate.mjs`, and Stage 2 `keyword-fleet-resume.mjs`).
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { liveMasterPinPredicateSql } from '../../src/lib/live-pin-sql.mjs';
import {
  activeVelocityCampaignFilterSql,
  assertSafeTableAlias,
  makeRawSqlFragment,
  trackedCreatorPinWatchlistGuardSql
} from '../../src/lib/sql-guards.mjs';
import {
  normalizeEmptyAnnotationRetryEnabled,
  normalizeEmptyAnnotationRetryDays
} from '../../src/modules/workspaces/settings-helpers.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';

const ISO_TS_PG_REGEX = '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:[.][0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})$';

function normalizePositiveIdList(ids) {
  return Array.from(new Set(
    (Array.isArray(ids) ? ids : []).map(toPositiveIntOrNull).filter((n) => n !== null)
  )).sort((a, b) => a - b);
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
 * Canonical Phase 1B worker due-pin predicate (3-valued NULL-safe, aligned with `evaluateHydrationGuard`,
 * `isSameDayUnhydratableSkip`, `countDueVelocityPins`, and `queryDueVelocityMod20Buckets`).
 * Scopes `hydration_attempted_utc` strictly to unhydrated/null-save pins and supports Stage-0 `targetUtcDate`.
 */
export function buildPhase1BDuePinPredicateSql(targetSql, {
  alias = 'ump',
  bypassSameDaySkip = false,
  targetUtcDate = null,
  emptyAnnotationRetryEnabled = true,
  emptyAnnotationRetryDays = 7
} = {}) {
  if (bypassSameDaySkip) return makeRawSqlFragment(targetSql, '');
  const a = assertSafeTableAlias(alias);
  const annotationSatisfiedSql = buildAnnotationSatisfiedSql(a, { emptyAnnotationRetryEnabled, emptyAnnotationRetryDays });
  const cleanTargetDay = /^\d{4}-\d{2}-\d{2}$/.test(String(targetUtcDate || '')) ? String(targetUtcDate) : null;
  const scrapedSameDaySql = cleanTargetDay
    ? `(${a}.last_scraped_at AT TIME ZONE 'UTC')::date >= '${cleanTargetDay}'::date`
    : `(${a}.last_scraped_at AT TIME ZONE 'UTC')::date = (NOW() AT TIME ZONE 'UTC')::date`;
  const attemptedTodaySql = cleanTargetDay
    ? `COALESCE(${a}.metadata->>'hydration_attempted_utc', '') = '${cleanTargetDay}'`
    : `COALESCE(${a}.metadata->>'hydration_attempted_utc', '') = to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD')`;
  return makeRawSqlFragment(targetSql, `AND NOT (
    (${a}.last_scraped_at IS NOT NULL AND ${scrapedSameDaySql}
      AND ${a}.is_hydrated = TRUE AND ${a}.save_count IS NOT NULL AND ${a}.created_at_pinterest IS NOT NULL
      AND COALESCE(${a}.creation_method, '') <> 'unhydrated_stub' AND ${annotationSatisfiedSql})
    OR (${attemptedTodaySql}
      AND (${a}.save_count IS NULL OR ${a}.is_hydrated = FALSE))
  )`);
}

function buildDueVelocityPoolSubquerySql(sql, {
  workspaceId = null,
  folderId = null,
  targetKeyword = '',
  intakeBatchId = '',
  velocityKeywordIds = []
} = {}) {
  const notIgnoredSql = sql`NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ksp.workspace_id AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)`;
  const ctpNotDismissedSql = sql`NOT EXISTS (SELECT 1 FROM campaign_dismissed_pins cdp WHERE cdp.workspace_id = ctp.workspace_id AND cdp.folder_id = ctp.folder_id AND cdp.pin_id = ctp.pin_id)`;
  const wnpNotDismissedSql = sql`(wnp.folder_id IS NULL OR NOT EXISTS (SELECT 1 FROM campaign_dismissed_pins cdp WHERE cdp.workspace_id = wnp.workspace_id AND cdp.folder_id = wnp.folder_id AND cdp.pin_id = wnp.pin_id))`;
  const wid = toPositiveIntOrNull(workspaceId);
  const fid = toPositiveIntOrNull(folderId);
  const kwIds = normalizePositiveIdList(velocityKeywordIds);
  const isTargetedRun = Boolean(String(intakeBatchId || '').trim() || String(targetKeyword || '').trim());

  if (fid !== null) {
    const folderKwFilterSql = (isTargetedRun && kwIds.length > 0) ? sql`AND ksp.keyword_id = ANY(${kwIds}::int[])` : sql``;
    const folderStandaloneSql = !isTargetedRun
      ? sql`
          UNION
          SELECT ctp.pin_id FROM campaign_tracked_pins ctp
          JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ctp.workspace_id
          WHERE ctp.folder_id = ${fid} AND ctp.is_active = TRUE AND ctp.pin_id ~ '^[0-9]{10,30}$'
            AND (${wid}::int IS NULL OR ctp.workspace_id = ${wid}) AND ${activeVelocityCampaignFilterSql(sql, 'kf')}
            AND ${ctpNotDismissedSql}
          UNION
          SELECT wnp.pin_id FROM workspace_newborn_pins wnp
          JOIN keyword_folders kf ON kf.id = wnp.folder_id AND kf.workspace_id = wnp.workspace_id
          WHERE wnp.folder_id = ${fid} AND wnp.stage IN ('discovered', 'watchlist', 'promoted') AND wnp.pin_id ~ '^[0-9]{10,30}$'
            AND (${wid}::int IS NULL OR wnp.workspace_id = ${wid}) AND ${activeVelocityCampaignFilterSql(sql, 'kf')}
            AND ${wnpNotDismissedSql}`
      : sql``;
    return {
      empty: false,
      isTargetedKeywordOnly: false,
      poolSql: sql`
        SELECT ksp.pin_id FROM keyword_folder_items kfi
        JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
        JOIN keyword_serp_positions ksp ON ksp.workspace_id = kfi.workspace_id AND ksp.keyword_id = kfi.keyword_id
        WHERE kfi.folder_id = ${fid} AND (${wid}::int IS NULL OR kfi.workspace_id = ${wid})
          AND kfi.is_active = TRUE AND ${activeVelocityCampaignFilterSql(sql, 'kf')} ${folderKwFilterSql} AND ${notIgnoredSql}
        ${folderStandaloneSql}`
    };
  }

  if (isTargetedRun) {
    if (kwIds.length === 0) return { empty: true, isTargetedKeywordOnly: true, poolSql: null, wid, kwIds, notIgnoredSql };
    return { empty: false, isTargetedKeywordOnly: true, poolSql: null, wid, kwIds, notIgnoredSql };
  }

  const serpPoolSql = kwIds.length > 0
    ? sql`SELECT ksp.pin_id FROM keyword_serp_positions ksp WHERE ksp.keyword_id = ANY(${kwIds}::int[]) AND (${wid}::int IS NULL OR ksp.workspace_id = ${wid}) AND ${notIgnoredSql} UNION`
    : sql``;
  return {
    empty: false,
    isTargetedKeywordOnly: false,
    poolSql: sql`
      ${serpPoolSql}
      SELECT ctp.pin_id FROM campaign_tracked_pins ctp
      JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ctp.workspace_id
      WHERE ctp.is_active = TRUE AND ctp.pin_id ~ '^[0-9]{10,30}$'
        AND (${wid}::int IS NULL OR ctp.workspace_id = ${wid}) AND ${activeVelocityCampaignFilterSql(sql, 'kf')}
        AND ${ctpNotDismissedSql}
      UNION
      SELECT ww.entity_key AS pin_id FROM workspace_watchlist ww
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      WHERE ww.entity_type = 'pin' AND ww.is_paused = FALSE AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
        AND ww.entity_key ~ '^[0-9]{10,30}$' AND (${wid}::int IS NULL OR ww.workspace_id = ${wid})
      UNION
      SELECT wnp.pin_id FROM workspace_newborn_pins wnp
      LEFT JOIN keyword_folders kf ON kf.id = wnp.folder_id AND kf.workspace_id = wnp.workspace_id
      WHERE wnp.stage IN ('discovered', 'watchlist', 'promoted') AND wnp.pin_id ~ '^[0-9]{10,30}$'
        AND (${wid}::int IS NULL OR wnp.workspace_id = ${wid})
        AND (wnp.folder_id IS NULL OR ${activeVelocityCampaignFilterSql(sql, 'kf')})
        AND ${wnpNotDismissedSql}
      UNION
      SELECT wctp.pin_id FROM public.workspace_creator_tracked_pins wctp
      INNER JOIN public.competitor_profiles cp ON cp.id = wctp.competitor_id
      WHERE wctp.is_active = TRUE AND wctp.pin_id ~ '^[0-9]{10,30}$'
        AND (${wid}::int IS NULL OR wctp.workspace_id = ${wid})
        AND ${trackedCreatorPinWatchlistGuardSql(sql, { wctpAlias: 'wctp', cpAlias: 'cp' })}
      UNION
      SELECT cbp.pin_id FROM competitor_board_pins cbp
      JOIN competitor_profiles cp ON cp.id = cbp.competitor_id
      JOIN workspace_watchlist ww ON ww.entity_type = 'creator' AND ww.entity_key = cp.username
      LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
      WHERE ww.is_paused = FALSE AND ww.sweep_mode = 'full_sweep' AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
        AND cbp.pin_id ~ '^[0-9]{10,30}$' AND (${wid}::int IS NULL OR ww.workspace_id = ${wid})`
  };
}

function buildDueFilterSql(sql, cleanDay, {
  forceRefresh = false,
  emptyAnnotationRetryEnabled = true,
  emptyAnnotationRetryDays = 7
} = {}) {
  if (forceRefresh) return sql``;
  // Exact De Morgan equivalent of `buildPhase1BDuePinPredicateSql` (shared `buildAnnotationSatisfiedSql`
  // + unhydrated-only `hydration_attempted_utc` exclusion) guaranteeing 0 Stage-0 vs Worker divergence.
  const annotationSatisfiedSql = makeRawSqlFragment(
    sql,
    buildAnnotationSatisfiedSql('ump', { emptyAnnotationRetryEnabled, emptyAnnotationRetryDays })
  );
  return sql`AND (
      ump.is_hydrated = FALSE
      OR ump.save_count IS NULL
      OR ump.last_scraped_at IS NULL
      OR (ump.last_scraped_at AT TIME ZONE 'UTC')::date < ${cleanDay}::date
      OR ump.created_at_pinterest IS NULL
      OR COALESCE(ump.creation_method, '') = 'unhydrated_stub'
      OR NOT ${annotationSatisfiedSql}
    ) AND ((ump.is_hydrated = TRUE AND ump.save_count IS NOT NULL) OR COALESCE(ump.metadata->>'hydration_attempted_utc', '') <> ${cleanDay})`;
}

/**
 * Unified 6-pool due velocity pin counter SSOT shared by Stage 0 `dispatch` and Stage 2 `consolidate`.
 * Parity-aligned with `buildPhase1BDuePinPredicateSql` so `hydration_attempted_utc` only skips unhydrated stubs.
 */
export async function countDueVelocityPins(sql, {
  todayUtcIso = new Date().toISOString().slice(0, 10),
  workspaceId = null,
  folderId = null,
  targetKeyword = '',
  intakeBatchId = '',
  velocityKeywordIds = [],
  forceRefresh = false,
  emptyAnnotationRetryEnabled = true,
  emptyAnnotationRetryDays = 7
} = {}) {
  if (typeof sql !== 'function') return 0;
  const cleanDay = /^\d{4}-\d{2}-\d{2}$/.test(String(todayUtcIso || ''))
    ? String(todayUtcIso)
    : new Date().toISOString().slice(0, 10);
  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump');
  const dueCondSql = buildDueFilterSql(sql, cleanDay, { forceRefresh, emptyAnnotationRetryEnabled, emptyAnnotationRetryDays });
  const scope = buildDueVelocityPoolSubquerySql(sql, { workspaceId, folderId, targetKeyword, intakeBatchId, velocityKeywordIds });
  if (scope.empty) return 0;
  const readRemaining = (rows) => Math.max(0, Number(rows?.[0]?.remaining ?? rows?.[0]?.total ?? rows?.[0]?.cnt ?? 0));

  if (scope.isTargetedKeywordOnly) {
    const rows = await sql`
      SELECT COUNT(DISTINCT ksp.pin_id)::int AS remaining
      FROM keyword_serp_positions ksp
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE ksp.keyword_id = ANY(${scope.kwIds}::int[]) AND (${scope.wid}::int IS NULL OR ksp.workspace_id = ${scope.wid})
        AND ${scope.notIgnoredSql} AND ${liveUmpSql} ${dueCondSql};`;
    return readRemaining(rows);
  }
  const rows = await sql`
    SELECT COUNT(DISTINCT pool_pins.pin_id)::int AS remaining
    FROM (${scope.poolSql}) pool_pins
    JOIN universal_master_pins ump ON ump.pin_id = pool_pins.pin_id
    WHERE ${liveUmpSql} ${dueCondSql};`;
  return readRemaining(rows);
}

/**
 * Queries distinct modulo-20 hash buckets (`0..19`) containing currently due Phase 1B pins
 * for retry-pass anti-pinning fan-out across fresh Azure IPs.
 */
export async function queryDueVelocityMod20Buckets(sql, {
  todayUtcIso = new Date().toISOString().slice(0, 10),
  workspaceId = null,
  folderId = null,
  targetKeyword = '',
  intakeBatchId = '',
  velocityKeywordIds = [],
  forceRefresh = false,
  emptyAnnotationRetryEnabled = true,
  emptyAnnotationRetryDays = 7
} = {}) {
  if (typeof sql !== 'function') return [];
  const cleanDay = /^\d{4}-\d{2}-\d{2}$/.test(String(todayUtcIso || ''))
    ? String(todayUtcIso)
    : new Date().toISOString().slice(0, 10);
  const liveUmpSql = liveMasterPinPredicateSql(sql, 'ump');
  const dueCondSql = buildDueFilterSql(sql, cleanDay, { forceRefresh, emptyAnnotationRetryEnabled, emptyAnnotationRetryDays });
  const scope = buildDueVelocityPoolSubquerySql(sql, { workspaceId, folderId, targetKeyword, intakeBatchId, velocityKeywordIds });
  if (scope.empty) return [];
  try {
    const rows = scope.isTargetedKeywordOnly
      ? await sql`
          SELECT DISTINCT (ABS(hashtext(ksp.pin_id::text)::bigint) % 20)::int AS mod20_bucket
          FROM keyword_serp_positions ksp
          JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
          WHERE ksp.keyword_id = ANY(${scope.kwIds}::int[]) AND (${scope.wid}::int IS NULL OR ksp.workspace_id = ${scope.wid})
            AND ${scope.notIgnoredSql} AND ${liveUmpSql} ${dueCondSql}
          ORDER BY mod20_bucket ASC;`
      : await sql`
          SELECT DISTINCT (ABS(hashtext(pool_pins.pin_id::text)::bigint) % 20)::int AS mod20_bucket
          FROM (${scope.poolSql}) pool_pins
          JOIN universal_master_pins ump ON ump.pin_id = pool_pins.pin_id
          WHERE ${liveUmpSql} ${dueCondSql}
          ORDER BY mod20_bucket ASC;`;
    return Array.from(new Set(
      (Array.isArray(rows) ? rows : [])
        .map((r) => (r?.mod20_bucket !== undefined && r?.mod20_bucket !== null ? Number(r.mod20_bucket) : NaN))
        .filter((b) => Number.isInteger(b) && b >= 0 && b < 20)
    )).sort((a, b) => a - b);
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return [];
  }
}

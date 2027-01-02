/**
 * src/modules/creators/competitors-strike-gate-sql.mjs
 *
 * Layer-4 pure leaf (`~95 NL`, 0 SCCs) for the unified `SSOT-L11-B` 3-Strike Gate
 * shared by `markCompetitorRemoved404` and `markExistingCreatorsPersonalChurn`.
 * - Locks active non-`removed_404`, non-`personal`, `deleted_at IS NULL` rows in
 *   `ORDER BY cp.username ASC FOR NO KEY UPDATE` (0 lock upgrades, 0 `40P01` deadlocks).
 * - Enforces at most 1 strike per UTC calendar day.
 * - On Strikes 1 & 2 (`effectiveStrike < 3`), updates ONLY unindexed
 *   `(dead_strike_count, dead_strike_last_date, last_synced_at, updated_at)` with ZERO
 *   `metadata` write to preserve 100% HOT updates against `idx_cp_verified_website_domain`.
 */

import {
  creatorNotPersonalStatusSql,
  creatorNotRemoved404StatusSql
} from '../workspaces/entity-status-sql.mjs';

function normalizeUtcDateOrNull(utcDateIso) {
  if (typeof utcDateIso !== 'string') return null;
  const trimmed = utcDateIso.trim();
  return /^\d{4}-\d{2}-\d{2}/.test(trimmed) ? trimmed.slice(0, 10) : null;
}

function normalizePositiveIds(rawIds) {
  return Array.from(new Set(
    (Array.isArray(rawIds) ? rawIds : [])
      .map(Number)
      .filter((id) => Number.isInteger(id) && id > 0)
  )).sort((a, b) => a - b);
}

function resolveRowStrikeState(row, fallbackUtcDate) {
  const prev = Math.max(0, Math.min(3, Math.trunc(Number(row?.dead_strike_count ?? 0) || 0)));
  const rawDate = row?.dead_strike_last_date;
  const lastDate = rawDate instanceof Date
    ? rawDate.toISOString().slice(0, 10)
    : (typeof rawDate === 'string' && rawDate.trim() ? rawDate.trim().slice(0, 10) : null);
  const isNewDay = row?.is_new_utc_day !== undefined && row?.is_new_utc_day !== null
    ? Boolean(row.is_new_utc_day)
    : (!lastDate || lastDate < fallbackUtcDate);
  const effectiveStrike = row?.effective_strike_count !== undefined && row?.effective_strike_count !== null
    ? Math.max(0, Math.min(3, Math.trunc(Number(row.effective_strike_count) || 0)))
    : (isNewDay ? Math.min(3, prev + 1) : prev);
  return { isNewDay, effectiveStrike };
}

/**
 * Locks eligible active `competitor_profiles` rows in `ORDER BY cp.username ASC FOR NO KEY UPDATE`,
 * stamps Strikes 1 & 2 via a 100%-HOT update (0 `metadata` write), skips same-UTC-day repeats,
 * and returns partitioned `{ strikeRecordedIds, sameDaySkippedIds, strike3Ids }`.
 */
export async function partitionAndStampNonDestructiveStrikesTx(tx, {
  competitorIds,
  utcDateIso = null,
  includeAlreadyRemoved404 = false
} = {}) {
  const cleanIds = normalizePositiveIds(competitorIds);
  const empty = {
    strikeRecordedIds: [],
    sameDaySkippedIds: [],
    strike3Ids: [],
    ...(includeAlreadyRemoved404 ? { alreadyRemoved404Ids: [] } : {})
  };
  if (typeof tx !== 'function' || cleanIds.length === 0) return empty;

  const targetDate = normalizeUtcDateOrNull(utcDateIso);
  const fallbackUtcDate = targetDate || new Date().toISOString().slice(0, 10);
  const notPersonalSql = creatorNotPersonalStatusSql(tx, 'cp');
  const notRemoved404Sql = creatorNotRemoved404StatusSql(tx, 'cp');
  const statusGuardSql = includeAlreadyRemoved404
    ? tx`((${notRemoved404Sql} AND cp.deleted_at IS NULL) OR cp.profile_status = 'removed_404')`
    : tx`(${notRemoved404Sql} AND cp.deleted_at IS NULL)`;

  const lockedRows = await tx`
    SELECT
      cp.id,
      cp.username,
      cp.profile_status,
      COALESCE(cp.dead_strike_count, 0)::int AS dead_strike_count,
      cp.dead_strike_last_date,
      (
        cp.dead_strike_last_date IS NULL
        OR cp.dead_strike_last_date < COALESCE(${targetDate}::date, (NOW() AT TIME ZONE 'UTC')::date)
      ) AS is_new_utc_day,
      (
        CASE
          WHEN cp.dead_strike_last_date IS NULL
            OR cp.dead_strike_last_date < COALESCE(${targetDate}::date, (NOW() AT TIME ZONE 'UTC')::date)
            THEN LEAST(3, COALESCE(cp.dead_strike_count, 0) + 1)
          ELSE COALESCE(cp.dead_strike_count, 0)
        END
      )::int AS effective_strike_count
    FROM competitor_profiles cp
    WHERE cp.id = ANY(${cleanIds}::int[])
      AND ${notPersonalSql}
      AND ${statusGuardSql}
    ORDER BY username ASC
    FOR NO KEY UPDATE;
  `;

  const strikeRecordedIds = [];
  const sameDaySkippedIds = [];
  const strike3Ids = [];
  const alreadyRemoved404Ids = [];
  const seen = new Set();

  for (const row of (Array.isArray(lockedRows) ? lockedRows : [])) {
    const id = Number(row?.id);
    if (!Number.isInteger(id) || id <= 0 || seen.has(id)) continue;
    seen.add(id);
    if (includeAlreadyRemoved404 && String(row?.profile_status || '').trim().toLowerCase() === 'removed_404') {
      alreadyRemoved404Ids.push(id);
      continue;
    }
    const { isNewDay, effectiveStrike } = resolveRowStrikeState(row, fallbackUtcDate);
    if (!isNewDay) { sameDaySkippedIds.push(id); continue; }
    if (effectiveStrike >= 3) strike3Ids.push(id);
    else strikeRecordedIds.push(id);
  }

  if (strikeRecordedIds.length > 0) {
    const sortedStrikeIds = [...strikeRecordedIds].sort((a, b) => a - b);
    await tx`
      UPDATE competitor_profiles AS cp
      SET dead_strike_count = LEAST(3, COALESCE(cp.dead_strike_count, 0) + 1)::smallint,
          dead_strike_last_date = GREATEST(
            cp.dead_strike_last_date,
            COALESCE(${targetDate}::date, (NOW() AT TIME ZONE 'UTC')::date)
          ),
          last_synced_at = NOW(),
          updated_at = NOW()
      WHERE cp.id = ANY(${sortedStrikeIds}::int[])
        AND (
          cp.dead_strike_last_date IS NULL
          OR cp.dead_strike_last_date < COALESCE(${targetDate}::date, (NOW() AT TIME ZONE 'UTC')::date)
        );
    `;
  }

  return {
    strikeRecordedIds: strikeRecordedIds.sort((a, b) => a - b),
    sameDaySkippedIds: sameDaySkippedIds.sort((a, b) => a - b),
    strike3Ids: strike3Ids.sort((a, b) => a - b),
    ...(includeAlreadyRemoved404 ? { alreadyRemoved404Ids: alreadyRemoved404Ids.sort((a, b) => a - b) } : {})
  };
}

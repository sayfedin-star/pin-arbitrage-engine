/**
 * src/modules/creators/competitors-dead-strikes-sql.mjs
 *
 * Layer-4 SQL executor for Pillar B (`L11`: 3-Strike Dead-Creator SSOT):
 * - Scoped live `(0,0)` / `(1,1)` probes increment `dead_strike_count` at most once per UTC day
 *   (`dead_strike_last_date IS NULL OR dead_strike_last_date < (NOW() AT TIME ZONE 'UTC')::date`,
 *   capped at `3`), keeping Strikes 1 & 2 non-destructive (`0` DELETEs, `0` `trends_cache` writes,
 *   `FOR NO KEY UPDATE` so child FK `FOR KEY SHARE` inserts never block).
 * - Watchlisted creators across ANY workspace (`workspace_watchlist.entity_type = 'creator'`,
 *   unfiltered by `workspace_id` or `is_paused`) and permanent `'personal'` / `'removed_404'`
 *   tombstones are strictly immune from deletion forever.
 * - Strike 3+ non-watchlisted creators are atomically unlinked/purged (preserving 100% of
 *   `universal_master_pins`) and cached for 30 days in `trends_cache` (`creator_non_business`,
 *   `classification = 'dead_shell'`).
 * - Unscoped sweeps (`scopedIds === null`, e.g. `creator-fleet.mjs`) NEVER increment strikes,
 *   NEVER mutate watchlisted rows, and strictly reap non-watchlisted dead-metric rows at `>= 3`.
 */

import { runInTx } from '../../db/client.mjs';
import { normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { reapOrphanedCreatorsAfterUnlink } from '../workspaces/entity-lifecycle.mjs';
import { workspaceOwnsCreatorSql } from '../workspaces/ownership-sql.mjs';
import {
  creatorNotPersonalStatusSql,
  creatorNotRemoved404Sql,
  upsertCreatorNonBusinessCacheBatch
} from '../workspaces/creator-metrics-due-sql.mjs';

function resolveEffectiveStrikeCount(row, todayUtc) {
  if (row?.effective_strike_count !== undefined && row?.effective_strike_count !== null) {
    return Math.max(0, Math.min(3, Math.trunc(Number(row.effective_strike_count) || 0)));
  }
  const prev = Math.max(0, Math.min(3, Math.trunc(Number(row?.dead_strike_count ?? 0) || 0)));
  const rawLastDate = row?.dead_strike_last_date;
  const lastDateStr = rawLastDate instanceof Date
    ? rawLastDate.toISOString().slice(0, 10)
    : (typeof rawLastDate === 'string' && rawLastDate.trim() ? rawLastDate.trim().slice(0, 10) : null);
  return (!lastDateStr || lastDateStr < todayUtc) ? Math.min(3, prev + 1) : prev;
}

export async function executeDeadCreatorStrikesOrPurgeTx(sql, {
  scopedIds = null,
  scopedWid = null,
  includeUnsynced = false,
  confirmedDead = false,
  cleanDeadReason = 'inactive'
} = {}) {
  let deletedRows = [];
  let unlinkedIds = [];
  const protectedIds = [];
  const strikeRecordedIds = [];

  await runInTx(sql, async (tx) => {
    const wsOwnerPredSql = scopedWid !== null ? workspaceOwnsCreatorSql(tx, scopedWid, 'cp') : tx`TRUE`;
    const notRemoved404PredSql = creatorNotRemoved404Sql(tx, 'cp');
    const notPersonalPredSql = creatorNotPersonalStatusSql(tx, 'cp');
    const anyWsWatchlistedPredSql = tx`EXISTS (
      SELECT 1 FROM workspace_watchlist ww
      WHERE ww.entity_type = 'creator'
        AND ww.entity_key = cp.username
    )`;

    const doomedRows = scopedIds
      ? await tx`
          SELECT
            cp.id, cp.username,
            COALESCE(cp.dead_strike_count, 0)::int AS dead_strike_count,
            cp.dead_strike_last_date,
            CASE
              WHEN cp.dead_strike_last_date IS NULL OR cp.dead_strike_last_date < (NOW() AT TIME ZONE 'UTC')::date
                THEN LEAST(3, COALESCE(cp.dead_strike_count, 0) + 1)
              ELSE COALESCE(cp.dead_strike_count, 0)
            END::int AS effective_strike_count,
            ${anyWsWatchlistedPredSql} AS is_watchlisted
          FROM competitor_profiles cp
          WHERE cp.id = ANY(${scopedIds}::int[])
            AND ${wsOwnerPredSql}
            AND ${notRemoved404PredSql}
            AND ${notPersonalPredSql}
            AND (${includeUnsynced}::boolean = TRUE OR cp.last_synced_at IS NOT NULL)
            AND (
              ${Boolean(confirmedDead)}::boolean = TRUE
              OR (COALESCE(cp.monthly_reach, 0) = 0 AND COALESCE(cp.profile_views, 0) = 0)
              OR (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
            )
          ORDER BY cp.username ASC
          FOR NO KEY UPDATE;
        `
      : await tx`
          SELECT
            cp.id, cp.username,
            COALESCE(cp.dead_strike_count, 0)::int AS dead_strike_count,
            cp.dead_strike_last_date,
            COALESCE(cp.dead_strike_count, 0)::int AS effective_strike_count,
            FALSE AS is_watchlisted
          FROM competitor_profiles cp
          WHERE ${wsOwnerPredSql}
            AND cp.last_synced_at IS NOT NULL
            AND ${notRemoved404PredSql}
            AND ${notPersonalPredSql}
            AND NOT ${anyWsWatchlistedPredSql}
            AND cp.dead_strike_count >= 3
            AND (
              (COALESCE(cp.monthly_reach, 0) = 0 AND COALESCE(cp.profile_views, 0) = 0)
              OR (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
            )
          ORDER BY cp.username ASC
          FOR UPDATE;
        `;

    if (!Array.isArray(doomedRows) || doomedRows.length === 0) return;

    const todayUtc = new Date().toISOString().slice(0, 10);
    const eligibleRows = [];
    for (const row of doomedRows) {
      const numId = Number(row.id);
      if (!Number.isInteger(numId) || numId <= 0) continue;
      if (row.is_watchlisted === true) {
        protectedIds.push(numId);
        continue;
      }
      if (scopedIds) {
        if (resolveEffectiveStrikeCount(row, todayUtc) < 3) strikeRecordedIds.push(numId);
        else eligibleRows.push(row);
      } else {
        const rawCount = row?.effective_strike_count ?? row?.dead_strike_count;
        if (rawCount !== undefined && rawCount !== null && Number(rawCount) < 3) continue;
        eligibleRows.push(row);
      }
    }

    if (protectedIds.length > 0 && scopedIds) {
      const sortedProtectedIds = [...protectedIds].sort((a, b) => a - b);
      await tx`
        UPDATE competitor_profiles AS cp
        SET dead_strike_count = CASE
              WHEN cp.dead_strike_last_date IS NULL OR cp.dead_strike_last_date < (NOW() AT TIME ZONE 'UTC')::date
                THEN LEAST(3, COALESCE(cp.dead_strike_count, 0) + 1)::smallint
              ELSE COALESCE(cp.dead_strike_count, 0)::smallint
            END,
            dead_strike_last_date = GREATEST(cp.dead_strike_last_date, (NOW() AT TIME ZONE 'UTC')::date),
            last_synced_at = NOW(),
            updated_at = NOW(),
            metadata = (CASE WHEN jsonb_typeof(cp.metadata) = 'object' THEN cp.metadata ELSE '{}'::jsonb END)
              || jsonb_build_object('dead_shell_reason', ${cleanDeadReason}::text)
        WHERE cp.id = ANY(${sortedProtectedIds}::int[]);
      `;
    }

    if (strikeRecordedIds.length > 0) {
      const sortedStrikeIds = [...strikeRecordedIds].sort((a, b) => a - b);
      await tx`
        UPDATE competitor_profiles AS cp
        SET dead_strike_count = CASE
              WHEN cp.dead_strike_last_date IS NULL OR cp.dead_strike_last_date < (NOW() AT TIME ZONE 'UTC')::date
                THEN LEAST(3, COALESCE(cp.dead_strike_count, 0) + 1)::smallint
              ELSE COALESCE(cp.dead_strike_count, 0)::smallint
            END,
            dead_strike_last_date = GREATEST(cp.dead_strike_last_date, (NOW() AT TIME ZONE 'UTC')::date),
            last_synced_at = NOW(),
            updated_at = NOW()
        WHERE cp.id = ANY(${sortedStrikeIds}::int[]);
      `;
    }

    if (eligibleRows.length === 0) return;

    const idsToDelete = eligibleRows.map((r) => Number(r.id)).filter((id) => Number.isInteger(id) && id > 0);
    if (idsToDelete.length > 0) {
      if (scopedWid !== null) {
        await tx`
          DELETE FROM workspace_creator_tracked_pins
          WHERE workspace_id = ${scopedWid}
            AND competitor_id = ANY(${idsToDelete}::int[]);
        `;

        await tx`
          DELETE FROM folder_competitor_items fci
          USING keyword_folders kf
          WHERE fci.folder_id = kf.id
            AND kf.workspace_id = ${scopedWid}
            AND fci.competitor_id = ANY(${idsToDelete}::int[]);
        `;

        const reapedIds = await reapOrphanedCreatorsAfterUnlink(tx, idsToDelete, scopedWid);
        const reapedSet = new Set(reapedIds);
        deletedRows = eligibleRows.filter((r) => reapedSet.has(Number(r.id)));
        unlinkedIds = idsToDelete.filter((id) => !reapedSet.has(id));
        if (unlinkedIds.length > 0 && scopedIds) {
          const sortedUnlinkedIds = [...unlinkedIds].sort((a, b) => a - b);
          await tx`
            UPDATE competitor_profiles AS cp
            SET dead_strike_count = 3::smallint,
                dead_strike_last_date = GREATEST(cp.dead_strike_last_date, (NOW() AT TIME ZONE 'UTC')::date),
                last_synced_at = NOW(),
                updated_at = NOW()
            WHERE cp.id = ANY(${sortedUnlinkedIds}::int[]);
          `;
        }
      } else {
        await tx`
          DELETE FROM workspace_creator_tracked_pins wctp
          USING competitor_profiles cp
          WHERE wctp.competitor_id = cp.id
            AND wctp.competitor_id = ANY(${idsToDelete}::int[])
            AND NOT EXISTS (
              SELECT 1 FROM workspace_watchlist ww
              WHERE ww.entity_type = 'creator'
                AND ww.entity_key = cp.username
            );
        `;

        await tx`
          DELETE FROM folder_competitor_items fci
          USING competitor_profiles cp
          WHERE fci.competitor_id = cp.id
            AND fci.competitor_id = ANY(${idsToDelete}::int[])
            AND NOT EXISTS (
              SELECT 1 FROM workspace_watchlist ww
              WHERE ww.entity_type = 'creator'
                AND ww.entity_key = cp.username
            );
        `;

        deletedRows = await tx`
          DELETE FROM competitor_profiles cp
          WHERE cp.id = ANY(${idsToDelete}::int[])
            AND ${notRemoved404PredSql}
            AND ${notPersonalPredSql}
            AND NOT EXISTS (
              SELECT 1 FROM workspace_watchlist ww
              WHERE ww.entity_type = 'creator'
                AND ww.entity_key = cp.username
            )
          RETURNING cp.id, cp.username;
        `;
      }

      const purgedUsernames = (Array.isArray(deletedRows) ? deletedRows : [])
        .map((r) => normalizePinterestUsername(r.username) || String(r.username || '').replace(/^@+/, '').trim().toLowerCase())
        .filter(Boolean);
      if (purgedUsernames.length > 0) {
        await upsertCreatorNonBusinessCacheBatch(
          tx,
          purgedUsernames.map((handle) => ({
            handle,
            classification: 'dead_shell',
            is_personal_account: false,
            httpStatus: 200
          }))
        );
      }
    }
  });

  return {
    deleted_count: Array.isArray(deletedRows) ? deletedRows.length : 0,
    deleted_ids: (Array.isArray(deletedRows) ? deletedRows : []).map((r) => Number(r.id)),
    deleted_usernames: (Array.isArray(deletedRows) ? deletedRows : [])
      .map((r) => normalizePinterestUsername(r.username) || String(r.username || '').replace(/^@+/, '').trim().toLowerCase())
      .filter(Boolean),
    unlinked_count: unlinkedIds.length,
    unlinked_ids: unlinkedIds,
    deleted_watchlist_count: 0,
    protected_ids: protectedIds,
    strike_recorded_ids: strikeRecordedIds,
    tombstoned_count: 0,
    tombstoned_ids: []
  };
}

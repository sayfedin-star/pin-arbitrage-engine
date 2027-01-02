/**
 * src/modules/creators/competitors-dead-strikes-sql.mjs
 *
 * Layer-4 SQL executor for Pillar B (`L11`: 3-Strike Dead-Creator SSOT):
 * - Disjoint retryable phases (`runInRetryableTx`) eliminate intra-transaction lock upgrades:
 *   - Phase 1 (Strikes 1 & 2 + cross-WS watchlisted rows) locks strictly non-delete rows via
 *     `ORDER BY cp.username ASC FOR NO KEY UPDATE` (0 deletes, 0 `trends_cache`, 0 child FK
 *     `FOR KEY SHARE` blocking) and short-circuits immediately when all scoped IDs are handled.
 *   - Phase 2 (Strike 3+ non-watchlisted delete/unlink, both scoped & unscoped) locks targets
 *     from first touch via `ORDER BY cp.username ASC FOR UPDATE` (0 lock upgrade, 0 `40P01`
 *     against concurrent `competitor_boards` / `folder_competitor_items` / `competitor_board_pins`
 *     writers), deletes in deterministic `cp.username ASC` order (preserving 100% of
 *     `universal_master_pins`), and caches 30d `dead_shell` in `trends_cache`.
 * - Watchlisted creators across ANY workspace (`workspace_watchlist.entity_type = 'creator'`,
 *   unfiltered by `workspace_id` or `is_paused`) and permanent `'personal'` / `'removed_404'`
 *   tombstones are strictly immune from deletion forever.
 * - Unscoped sweeps (`scopedIds === null`, e.g. `creator-fleet.mjs`) NEVER increment strikes,
 *   NEVER mutate watchlisted rows, and strictly reap non-watchlisted dead-metric rows at `>= 3`.
 */

import { runInRetryableTx } from '../../db/client.mjs';
import { normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { reapOrphanedCreatorsAfterUnlink } from '../workspaces/entity-lifecycle.mjs';
import { workspaceOwnsCreatorSql } from '../workspaces/ownership-sql.mjs';
import { upsertCreatorNonBusinessCacheBatch } from '../workspaces/creator-metrics-due-sql.mjs';
import { creatorNotPersonalStatusSql, creatorNotRemoved404StatusSql } from '../workspaces/entity-status-sql.mjs';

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

function buildEffectiveStrikeExprSql(tx) {
  return tx`CASE
    WHEN cp.dead_strike_last_date IS NULL OR cp.dead_strike_last_date < (NOW() AT TIME ZONE 'UTC')::date
      THEN LEAST(3, COALESCE(cp.dead_strike_count, 0) + 1)
    ELSE COALESCE(cp.dead_strike_count, 0)
  END`;
}

function buildAnyWsWatchlistedPredSql(tx) {
  return tx`EXISTS (
    SELECT 1 FROM workspace_watchlist ww
    WHERE ww.entity_type = 'creator'
      AND ww.entity_key = cp.username
  )`;
}

function buildScopedDeadMetricPredSql(tx, includeUnsynced, confirmedDead) {
  return tx`(${includeUnsynced}::boolean = TRUE OR cp.last_synced_at IS NOT NULL)
    AND (
      ${Boolean(confirmedDead)}::boolean = TRUE
      OR (COALESCE(cp.monthly_reach, 0) = 0 AND COALESCE(cp.profile_views, 0) = 0)
      OR (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
    )`;
}

export async function executeDeadCreatorStrikesOrPurgeTx(sql, {
  scopedIds = null,
  scopedWid = null,
  includeUnsynced = false,
  confirmedDead = false,
  cleanDeadReason = 'inactive'
} = {}) {
  const cleanScopedIds = scopedIds !== null
    ? Array.from(new Set((Array.isArray(scopedIds) ? scopedIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0)))
    : null;
  if (cleanScopedIds !== null && cleanScopedIds.length === 0) {
    return {
      deleted_count: 0, deleted_ids: [], deleted_usernames: [],
      unlinked_count: 0, unlinked_ids: [], deleted_watchlist_count: 0,
      protected_ids: [], strike_recorded_ids: [], tombstoned_count: 0, tombstoned_ids: []
    };
  }

  let deletedRows = [];
  let unlinkedIds = [];
  let protectedIds = [];
  let strikeRecordedIds = [];
  let remainingDeleteIds = cleanScopedIds;

  // Phase 1 (scoped only): non-destructive Strikes 1/2 & watchlisted stamps under FOR NO KEY UPDATE.
  if (cleanScopedIds !== null) {
    const scopedSet = new Set(cleanScopedIds);
    const phase1 = await runInRetryableTx(sql, async (tx) => {
      const attemptProtected = [];
      const attemptStrikeRecorded = [];
      const attemptHandled = new Set();
      const wsOwnerPredSql = scopedWid !== null ? workspaceOwnsCreatorSql(tx, scopedWid, 'cp') : tx`TRUE`;
      const notRemoved404PredSql = creatorNotRemoved404StatusSql(tx, 'cp');
      const notPersonalPredSql = creatorNotPersonalStatusSql(tx, 'cp');
      const anyWsWatchlistedPredSql = buildAnyWsWatchlistedPredSql(tx);
      const effectiveStrikeSql = buildEffectiveStrikeExprSql(tx);
      const scopedMetricPredSql = buildScopedDeadMetricPredSql(tx, includeUnsynced, confirmedDead);

      const nonDeleteRows = await tx`
        SELECT
          cp.id, cp.username,
          COALESCE(cp.dead_strike_count, 0)::int AS dead_strike_count,
          cp.dead_strike_last_date,
          (${effectiveStrikeSql})::int AS effective_strike_count,
          ${anyWsWatchlistedPredSql} AS is_watchlisted
        FROM competitor_profiles cp
        WHERE cp.id = ANY(${cleanScopedIds}::int[])
          AND ${wsOwnerPredSql}
          AND ${notRemoved404PredSql}
          AND ${notPersonalPredSql}
          AND ${scopedMetricPredSql}
          AND (${anyWsWatchlistedPredSql} OR (${effectiveStrikeSql}) < 3)
        ORDER BY cp.username ASC
        FOR NO KEY UPDATE;
      `;
      if (!Array.isArray(nonDeleteRows) || nonDeleteRows.length === 0) {
        return { protectedIds: attemptProtected, strikeRecordedIds: attemptStrikeRecorded, handledSet: attemptHandled };
      }

      const todayUtc = new Date().toISOString().slice(0, 10);
      for (const row of nonDeleteRows) {
        const numId = Number(row.id);
        if (!Number.isInteger(numId) || numId <= 0 || !scopedSet.has(numId) || attemptHandled.has(numId)) continue;
        if (row.is_watchlisted === true) {
          attemptProtected.push(numId);
          attemptHandled.add(numId);
        } else if (resolveEffectiveStrikeCount(row, todayUtc) < 3) {
          attemptStrikeRecorded.push(numId);
          attemptHandled.add(numId);
        }
      }

      if (attemptProtected.length > 0) {
        const sortedProtectedIds = [...attemptProtected].sort((a, b) => a - b);
        await tx`
          UPDATE competitor_profiles AS cp
          SET dead_strike_count = CASE
                WHEN cp.dead_strike_last_date IS NULL OR cp.dead_strike_last_date < (NOW() AT TIME ZONE 'UTC')::date
                  THEN LEAST(2, COALESCE(cp.dead_strike_count, 0) + 1)::smallint
                ELSE LEAST(2, COALESCE(cp.dead_strike_count, 0))::smallint
              END,
              dead_strike_last_date = GREATEST(cp.dead_strike_last_date, (NOW() AT TIME ZONE 'UTC')::date),
              last_synced_at = NOW(),
              updated_at = NOW(),
              metadata = (CASE WHEN jsonb_typeof(cp.metadata) = 'object' THEN cp.metadata ELSE '{}'::jsonb END)
                || jsonb_build_object('dead_shell_reason', ${cleanDeadReason}::text)
          WHERE cp.id = ANY(${sortedProtectedIds}::int[]);
        `;
      }

      if (attemptStrikeRecorded.length > 0) {
        const sortedStrikeIds = [...attemptStrikeRecorded].sort((a, b) => a - b);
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

      return { protectedIds: attemptProtected, strikeRecordedIds: attemptStrikeRecorded, handledSet: attemptHandled };
    });

    protectedIds = phase1.protectedIds;
    strikeRecordedIds = phase1.strikeRecordedIds;
    remainingDeleteIds = cleanScopedIds.filter((id) => !phase1.handledSet.has(id));
  }

  // Phase 2: destructive Strike-3+ unlink/purge locked upfront via ORDER BY cp.username ASC FOR UPDATE.
  if (cleanScopedIds === null || remainingDeleteIds.length > 0) {
    const remainingSet = remainingDeleteIds ? new Set(remainingDeleteIds) : null;
    const phase2 = await runInRetryableTx(sql, async (tx) => {
      let attemptDeletedRows = [];
      let attemptUnlinkedIds = [];
      const wsOwnerPredSql = scopedWid !== null ? workspaceOwnsCreatorSql(tx, scopedWid, 'cp') : tx`TRUE`;
      const notRemoved404PredSql = creatorNotRemoved404StatusSql(tx, 'cp');
      const notPersonalPredSql = creatorNotPersonalStatusSql(tx, 'cp');
      const anyWsWatchlistedPredSql = buildAnyWsWatchlistedPredSql(tx);

      const doomedRows = remainingDeleteIds !== null
        ? await tx`
            SELECT
              cp.id, cp.username,
              COALESCE(cp.dead_strike_count, 0)::int AS dead_strike_count,
              cp.dead_strike_last_date,
              (${buildEffectiveStrikeExprSql(tx)})::int AS effective_strike_count,
              FALSE AS is_watchlisted
            FROM competitor_profiles cp
            WHERE cp.id = ANY(${remainingDeleteIds}::int[])
              AND ${wsOwnerPredSql}
              AND ${notRemoved404PredSql}
              AND ${notPersonalPredSql}
              AND NOT ${anyWsWatchlistedPredSql}
              AND ${buildScopedDeadMetricPredSql(tx, includeUnsynced, confirmedDead)}
              AND (${buildEffectiveStrikeExprSql(tx)}) >= 3
            ORDER BY cp.username ASC
            FOR UPDATE;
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

      if (!Array.isArray(doomedRows) || doomedRows.length === 0) {
        return { deletedRows: attemptDeletedRows, unlinkedIds: attemptUnlinkedIds };
      }

      const todayUtc = new Date().toISOString().slice(0, 10);
      const eligibleRows = [];
      const seenEligible = new Set();
      for (const row of doomedRows) {
        const numId = Number(row.id);
        if (!Number.isInteger(numId) || numId <= 0 || seenEligible.has(numId)) continue;
        if (remainingSet && !remainingSet.has(numId)) continue;
        if (row.is_watchlisted === true) continue;
        if (remainingDeleteIds !== null) {
          if (resolveEffectiveStrikeCount(row, todayUtc) < 3) continue;
        } else {
          const rawCount = row?.effective_strike_count ?? row?.dead_strike_count;
          if (rawCount !== undefined && rawCount !== null && Number(rawCount) < 3) continue;
        }
        seenEligible.add(numId);
        eligibleRows.push(row);
      }

      const idsToDelete = eligibleRows.map((r) => Number(r.id)).filter((id) => Number.isInteger(id) && id > 0);
      if (idsToDelete.length === 0) {
        return { deletedRows: attemptDeletedRows, unlinkedIds: attemptUnlinkedIds };
      }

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
        attemptDeletedRows = eligibleRows.filter((r) => reapedSet.has(Number(r.id)));
        attemptUnlinkedIds = idsToDelete.filter((id) => !reapedSet.has(id));
        if (attemptUnlinkedIds.length > 0 && cleanScopedIds !== null) {
          const sortedUnlinkedIds = [...attemptUnlinkedIds].sort((a, b) => a - b);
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

        attemptDeletedRows = await tx`
          WITH locked_doomed AS (
            SELECT cp.id
            FROM competitor_profiles cp
            WHERE cp.id = ANY(${idsToDelete}::int[])
              AND ${notRemoved404PredSql}
              AND ${notPersonalPredSql}
              AND NOT EXISTS (
                SELECT 1 FROM workspace_watchlist ww
                WHERE ww.entity_type = 'creator'
                  AND ww.entity_key = cp.username
              )
            ORDER BY cp.username ASC
            FOR UPDATE
          )
          DELETE FROM competitor_profiles cp
          USING locked_doomed ld
          WHERE cp.id = ld.id
          RETURNING cp.id, cp.username;
        `;
      }

      const purgedUsernames = (Array.isArray(attemptDeletedRows) ? attemptDeletedRows : [])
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

      return { deletedRows: attemptDeletedRows, unlinkedIds: attemptUnlinkedIds };
    });

    deletedRows = phase2.deletedRows;
    unlinkedIds = phase2.unlinkedIds;
  }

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

/**
 * src/modules/creators/competitors-seeds-repo.mjs
 *
 * Layer 1 helper extracted from `competitors-seeds-and-admin.mjs`:
 * - Immediate zero-tolerance (0, 0) & (1, 1) dead-account purge (`pruneDeadZeroOneCreators`)
 * - Natural-key shard ID resolver (`resolveLocalCompetitorId`)
 */

import { jsonbParam, runInTx } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { redactCreator, redactText } from '../../lib/ci-redaction.mjs';
import { pruneOrphanCandidateGraphNodes } from '../related-pins/graph-writer.mjs';
import { reapOrphanedCreatorsAfterUnlink } from '../workspaces/entity-lifecycle.mjs';
import { workspaceOwnsCreatorSql } from '../workspaces/ownership-sql.mjs';
import { creatorNotRemoved404Sql } from '../fanout/creator-metrics-due-sql.mjs';

/**
 * Non-destructive `Removed · 404` business competitor tombstone marker for confirmed HTTP `404` / `410`.
 * Preserves 100% of `competitor_profiles`, `folder_competitor_items`, `competitor_history_snapshots`,
 * and `workspace_creator_tracked_pins` while freezing 24h deltas to `0`, stamping `activity_status = 'removed_404'`,
 * `metadata.profile_status = 'removed_404'`, `metadata.http_status = 404 | 410`, and preserving
 * the first-seen `metadata.removed_at` timestamp immutably.
 */
export async function markCompetitorRemoved404(sql, {
  competitorIds = null,
  entries = null,
  httpStatus = 404,
  nowIso = new Date().toISOString()
} = {}) {
  const emptyRes = { tombstoned_count: 0, tombstoned_ids: [], tombstoned_rows: [] };
  if (typeof sql !== 'function') return emptyRes;

  const byStatus = new Map();
  const addId = (rawId, rawStatus) => {
    const id = Number(rawId);
    if (!Number.isInteger(id) || id <= 0) return;
    const st = Number(rawStatus) === 410 ? 410 : 404;
    if (!byStatus.has(st)) byStatus.set(st, new Set());
    byStatus.get(st).add(id);
  };
  if (Array.isArray(entries)) {
    for (const entry of entries) addId(entry?.id ?? entry?.competitorId, entry?.httpStatus ?? entry?.status ?? httpStatus);
  }
  if (Array.isArray(competitorIds)) {
    for (const id of competitorIds) addId(id, httpStatus);
  }
  if (byStatus.size === 0) return emptyRes;

  const stampIso = typeof nowIso === 'string' && nowIso.trim() ? nowIso.trim() : new Date().toISOString();
  const tombstonedIds = [];
  const tombstonedRows = [];

  for (const [statusCode, idSet] of byStatus.entries()) {
    const sortedIds = [...idSet].sort((a, b) => a - b);
    const basePatch = { profile_status: 'removed_404', http_status: statusCode };
    const firstSeenPatch = { removed_at: stampIso };
    const updated = await sql`
      UPDATE competitor_profiles AS cp
      SET
        profile_status = 'removed_404',
        deleted_at = COALESCE(cp.deleted_at, NOW()),
        activity_status = 'removed_404',
        delta_reach_24h = 0,
        delta_views_24h = 0,
        delta_pins_24h = 0,
        delta_boards_24h = 0,
        last_synced_at = NOW(),
        updated_at = NOW(),
        metadata = (
          CASE WHEN jsonb_typeof(cp.metadata) = 'object' THEN cp.metadata ELSE '{}'::jsonb END
        ) || ${jsonbParam(sql, basePatch)}
          || CASE
            WHEN jsonb_typeof(cp.metadata) = 'object'
              AND COALESCE(NULLIF(BTRIM(cp.metadata->>'removed_at'), ''), '') <> ''
            THEN '{}'::jsonb
            ELSE ${jsonbParam(sql, firstSeenPatch)}
          END
      WHERE cp.id = ANY(${sortedIds}::int[])
      RETURNING cp.id, cp.username, cp.metadata->>'removed_at' AS removed_at;
    `;
    const rows = Array.isArray(updated) && updated.length > 0
      ? updated
      : sortedIds.map((id) => ({ id, username: '', removed_at: stampIso }));
    for (const r of rows) {
      const rid = Number(r?.id);
      if (Number.isInteger(rid) && rid > 0) tombstonedIds.push(rid);
      tombstonedRows.push({
        id: rid,
        username: r?.username || '',
        http_status: statusCode,
        removed_at: r?.removed_at || stampIso
      });
    }
  }

  const dedupedIds = [...new Set(tombstonedIds)].sort((a, b) => a - b);
  return {
    tombstoned_count: dedupedIds.length,
    tombstoned_ids: dedupedIds,
    tombstoned_rows: tombstonedRows
  };
}

/**
 * Single-strike dead `(0,0)` / `(1,1)` shell creator pruning.
 * - Confirmed `404` / `410` (`deadReason: 'not_found' | 'gone'`) NEVER deletes or unlinks enrolled
 *   business competitors: delegates to non-destructive `markCompetitorRemoved404`.
 * - Live `(0,0)` / `(1,1)` dead shells: immediately purges non-watchlisted dead shells while
 *   strictly protecting `removed_404` tombstones and explicit cross-workspace watchlisted handles.
 */
export async function pruneDeadZeroOneCreators(sql, {
  competitorIds = null,
  includeUnsynced = false,
  confirmedDead = false,
  deadReason = 'inactive',
  httpStatus = 404,
  workspaceId = null
} = {}) {
  const emptyRes = {
    deleted_count: 0, deleted_ids: [], deleted_usernames: [],
    unlinked_count: 0, unlinked_ids: [],
    deleted_watchlist_count: 0, protected_ids: [],
    tombstoned_count: 0, tombstoned_ids: []
  };
  if (!sql) return emptyRes;

  const scopedIds = Array.isArray(competitorIds)
    ? [...new Set(competitorIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))]
    : null;
  if (Array.isArray(competitorIds) && scopedIds.length === 0) return emptyRes;
  const scopedWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const rawReason = String(deadReason || '').trim().toLowerCase();
  const isNotFoundReason = rawReason === 'not_found' || rawReason === 'gone' || rawReason === 'removed_404';
  if (isNotFoundReason) {
    if (!scopedIds || scopedIds.length === 0) return emptyRes;
    const tombRes = await markCompetitorRemoved404(sql, {
      competitorIds: scopedIds,
      httpStatus: (Number(httpStatus) === 410 || rawReason === 'gone') ? 410 : 404
    });
    return {
      ...emptyRes,
      protected_ids: tombRes.tombstoned_ids,
      tombstoned_count: tombRes.tombstoned_count,
      tombstoned_ids: tombRes.tombstoned_ids,
      removed_404: tombRes.tombstoned_count > 0
    };
  }
  const cleanDeadReason = 'inactive';

  let deletedRows = [];
  let unlinkedIds = [];
  const protectedIds = [];

  await runInTx(sql, async (tx) => {
    const wsOwnerPredSql = scopedWid !== null ? workspaceOwnsCreatorSql(tx, scopedWid, 'cp') : tx`TRUE`;
    const notRemoved404PredSql = creatorNotRemoved404Sql(tx, 'cp');
    const anyWsWatchlistedPredSql = tx`EXISTS (
      SELECT 1 FROM workspace_watchlist ww
      WHERE (
        ww.entity_type = 'creator'
        AND LOWER(ww.entity_key) = LOWER(cp.username)
      ) OR (
        ww.entity_type = 'board'
        AND (
          LOWER(ww.entity_key) LIKE LOWER(cp.username) || '/%'
          OR EXISTS (
            SELECT 1 FROM competitor_boards cb_ww
            WHERE cb_ww.competitor_id = cp.id
              AND LOWER(ww.entity_key) = LOWER(cb_ww.board_id)
          )
        )
      )
    )`;
    const doomedRows = scopedIds
      ? await tx`
          SELECT
            cp.id, cp.username,
            ${anyWsWatchlistedPredSql} AS is_watchlisted
          FROM competitor_profiles cp
          WHERE cp.id = ANY(${scopedIds}::int[])
            AND ${wsOwnerPredSql}
            AND ${notRemoved404PredSql}
            AND (${includeUnsynced}::boolean = TRUE OR cp.last_synced_at IS NOT NULL)
            AND (
              ${Boolean(confirmedDead)}::boolean = TRUE
              OR (COALESCE(cp.monthly_reach, 0) = 0 AND COALESCE(cp.profile_views, 0) = 0)
              OR (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
            )
          ORDER BY cp.id ASC
          FOR UPDATE;
        `
      : await tx`
          SELECT
            cp.id, cp.username,
            ${anyWsWatchlistedPredSql} AS is_watchlisted
          FROM competitor_profiles cp
          WHERE ${wsOwnerPredSql}
            AND ${notRemoved404PredSql}
            AND (${includeUnsynced}::boolean = TRUE OR cp.last_synced_at IS NOT NULL)
            AND (
              (COALESCE(cp.monthly_reach, 0) = 0 AND COALESCE(cp.profile_views, 0) = 0)
              OR (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
            )
          ORDER BY cp.id ASC
          FOR UPDATE;
        `;

    if (!Array.isArray(doomedRows) || doomedRows.length === 0) return;

    const eligibleRows = [];
    for (const row of doomedRows) {
      const numId = Number(row.id);
      if (!Number.isInteger(numId) || numId <= 0) continue;
      if (row.is_watchlisted === true) {
        protectedIds.push(numId);
      } else {
        eligibleRows.push(row);
      }
    }

    if (protectedIds.length > 0) {
      const sortedProtectedIds = [...protectedIds].sort((a, b) => a - b);
      await tx`
        UPDATE competitor_profiles AS cp
        SET last_synced_at = NOW(),
            updated_at = NOW(),
            metadata = (CASE WHEN jsonb_typeof(cp.metadata) = 'object' THEN cp.metadata ELSE '{}'::jsonb END)
              || jsonb_build_object('profile_status', ${cleanDeadReason}::text)
        WHERE cp.id = ANY(${sortedProtectedIds}::int[]);
      `;
    }

    if (eligibleRows.length === 0) return;

    const idsToDelete = eligibleRows.map((r) => Number(r.id)).filter((id) => Number.isInteger(id) && id > 0);
    if (idsToDelete.length > 0) {
      if (scopedWid !== null) {
        const deletedSeeds = await tx`
          DELETE FROM competitor_seed_pins
          WHERE workspace_id = ${scopedWid}
            AND competitor_id = ANY(${idsToDelete}::int[])
          RETURNING pin_id;
        `;
        if (Array.isArray(deletedSeeds) && deletedSeeds.length > 0) {
          await pruneOrphanCandidateGraphNodes(tx, deletedSeeds.map((r) => r.pin_id));
        }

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
      } else {
        const deletedSeeds = await tx`
          DELETE FROM competitor_seed_pins csp
          USING competitor_profiles cp
          WHERE csp.competitor_id = cp.id
            AND csp.competitor_id = ANY(${idsToDelete}::int[])
            AND NOT EXISTS (
              SELECT 1 FROM workspace_watchlist ww
              WHERE (ww.entity_type = 'creator' AND LOWER(ww.entity_key) = LOWER(cp.username))
                 OR (ww.entity_type = 'pin' AND LOWER(ww.entity_key) = LOWER(csp.pin_id))
            )
          RETURNING csp.pin_id;
        `;
        if (Array.isArray(deletedSeeds) && deletedSeeds.length > 0) {
          await pruneOrphanCandidateGraphNodes(tx, deletedSeeds.map((r) => r.pin_id));
        }

        await tx`
          DELETE FROM workspace_creator_tracked_pins wctp
          USING competitor_profiles cp
          WHERE wctp.competitor_id = cp.id
            AND wctp.competitor_id = ANY(${idsToDelete}::int[])
            AND NOT EXISTS (
              SELECT 1 FROM workspace_watchlist ww
              WHERE (ww.entity_type = 'creator' AND LOWER(ww.entity_key) = LOWER(cp.username))
                 OR (ww.entity_type = 'pin' AND LOWER(ww.entity_key) = LOWER(wctp.pin_id))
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
                AND LOWER(ww.entity_key) = LOWER(cp.username)
            );
        `;

        deletedRows = await tx`
          DELETE FROM competitor_profiles cp
          WHERE cp.id = ANY(${idsToDelete}::int[])
            AND ${notRemoved404PredSql}
            AND NOT EXISTS (
              SELECT 1 FROM workspace_watchlist ww
              WHERE (
                ww.entity_type = 'creator'
                AND LOWER(ww.entity_key) = LOWER(cp.username)
              ) OR (
                ww.entity_type = 'board'
                AND (
                  LOWER(ww.entity_key) LIKE LOWER(cp.username) || '/%'
                  OR EXISTS (
                    SELECT 1 FROM competitor_boards cb_ww
                    WHERE cb_ww.competitor_id = cp.id
                      AND LOWER(ww.entity_key) = LOWER(cb_ww.board_id)
                  )
                )
              )
            )
          RETURNING cp.id, cp.username;
        `;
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
    tombstoned_count: 0,
    tombstoned_ids: []
  };
}

/**
 * Hardened Natural-Key Shard ID Resolver
 */
export async function resolveLocalCompetitorId(sql, competitorIdentifier, { expectedUsername = '', throwOnError = false } = {}) {
  if (!competitorIdentifier || !sql) return null;
  if (typeof competitorIdentifier !== 'string' && typeof competitorIdentifier !== 'number') return null;
  if (expectedUsername && typeof expectedUsername !== 'string') return null;
  const raw = String(competitorIdentifier).trim();
  const isNumeric = /^\d+$/.test(raw);
  const cleanExpected = expectedUsername ? normalizePinterestUsername(expectedUsername) : null;

  if (isNumeric) {
    const numId = parseInt(raw, 10);
    if (!Number.isSafeInteger(numId) || numId <= 0) return null;
    try {
      const [verified] = cleanExpected
        ? await sql`SELECT id FROM competitor_profiles WHERE id = ${numId} AND LOWER(username) = ${cleanExpected} LIMIT 1;`
        : await sql`SELECT id FROM competitor_profiles WHERE id = ${numId} LIMIT 1;`;
      return verified?.id || null;
    } catch (err) {
      if (throwOnError || isFatalPgSqlError(err)) throw err;
      console.warn(`[resolveLocalCompetitorId] Numeric check failed for ID ${numId}:`, redactSecrets(redactText(err?.message || String(err))));
      return null;
    }
  }

  const cleanUser = cleanExpected || normalizePinterestUsername(raw);
  if (!cleanUser) return null;
  try {
    const [row] = await sql`SELECT id FROM competitor_profiles WHERE LOWER(username) = ${cleanUser} LIMIT 1;`;
    return row?.id || null;
  } catch (err) {
    if (throwOnError || isFatalPgSqlError(err)) throw err;
    console.warn(`[resolveLocalCompetitorId] Query error for ${redactCreator(cleanUser)}:`, redactSecrets(redactText(err?.message || String(err), { handles: [cleanUser] })));
    return null;
  }
}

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

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseStrikeDates(rawMeta) {
  let obj = rawMeta;
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj); } catch (_) { obj = null; }
  }
  const arr = Array.isArray(obj?.dead_strike_dates) ? obj.dead_strike_dates : [];
  return [...new Set(arr.map((s) => String(s || '').trim().slice(0, 10)).filter((s) => ISO_DATE_RE.test(s)))].sort();
}

/**
 * Multi-strike & `full_sweep`/catalog-protected dead `(0,0)` / `(1,1)` creator purge (`W1`).
 * - When `requireMultiStrike: true` (default) OR the creator has any `full_sweep` watchlist row
 *   or persisted catalog (`competitor_boards` / `competitor_board_pins`), requires `>= 2` distinct
 *   UTC dates recorded in `competitor_profiles.metadata->'dead_strike_dates'` before unlinking/purging.
 * - When `workspaceId` is provided, after multi-strike confirmation unlinks ONLY `workspaceId`
 *   and atomically reaps `competitor_profiles` inside the same tx iff zero sibling workspaces remain.
 * - Preserves unsynced (`last_synced_at IS NULL`) stubs unless `includeUnsynced: true`.
 */
export async function pruneDeadZeroOneCreators(sql, {
  competitorIds = null,
  requireMultiStrike = true,
  includeUnsynced = false,
  confirmedDead = false,
  workspaceId = null,
  nowUtcDate = null
} = {}) {
  const emptyRes = {
    deleted_count: 0, deleted_ids: [], deleted_usernames: [],
    unlinked_count: 0, unlinked_ids: [],
    deleted_watchlist_count: 0, strike_recorded_ids: [], protected_ids: []
  };
  if (!sql) return emptyRes;

  const scopedIds = Array.isArray(competitorIds)
    ? [...new Set(competitorIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))]
    : null;
  if (Array.isArray(competitorIds) && scopedIds.length === 0) return emptyRes;
  const scopedWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;

  const todayUtc = (typeof nowUtcDate === 'string' && ISO_DATE_RE.test(nowUtcDate.trim()))
    ? nowUtcDate.trim()
    : new Date().toISOString().slice(0, 10);

  let deletedRows = [];
  let unlinkedIds = [];
  let deletedWatchlistCount = 0;
  const strikeRecordedIds = [];
  const protectedIds = [];

  await runInTx(sql, async (tx) => {
    const doomedRows = scopedIds
      ? await tx`
          SELECT
            cp.id, cp.username, cp.metadata,
            EXISTS (
              SELECT 1 FROM workspace_watchlist ww
              WHERE ww.entity_type = 'creator' AND LOWER(ww.entity_key) = LOWER(cp.username) AND ww.sweep_mode = 'full_sweep'
            ) AS has_full_sweep_watchlist,
            EXISTS (SELECT 1 FROM competitor_board_pins cbp WHERE cbp.competitor_id = cp.id) AS has_catalog_pins,
            EXISTS (SELECT 1 FROM competitor_boards cb WHERE cb.competitor_id = cp.id) AS has_catalog_boards
          FROM competitor_profiles cp
          WHERE cp.id = ANY(${scopedIds}::int[])
            AND (${includeUnsynced}::boolean = TRUE OR cp.last_synced_at IS NOT NULL)
            AND (
              ${Boolean(confirmedDead)}::boolean = TRUE
              OR (COALESCE(cp.monthly_reach, 0) = 0 AND COALESCE(cp.profile_views, 0) = 0)
              OR (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
            )
          FOR UPDATE;
        `
      : await tx`
          SELECT
            cp.id, cp.username, cp.metadata,
            EXISTS (
              SELECT 1 FROM workspace_watchlist ww
              WHERE ww.entity_type = 'creator' AND LOWER(ww.entity_key) = LOWER(cp.username) AND ww.sweep_mode = 'full_sweep'
            ) AS has_full_sweep_watchlist,
            EXISTS (SELECT 1 FROM competitor_board_pins cbp WHERE cbp.competitor_id = cp.id) AS has_catalog_pins,
            EXISTS (SELECT 1 FROM competitor_boards cb WHERE cb.competitor_id = cp.id) AS has_catalog_boards
          FROM competitor_profiles cp
          WHERE (${includeUnsynced}::boolean = TRUE OR cp.last_synced_at IS NOT NULL)
            AND (
              (COALESCE(cp.monthly_reach, 0) = 0 AND COALESCE(cp.profile_views, 0) = 0)
              OR (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
            )
          FOR UPDATE;
        `;

    if (!Array.isArray(doomedRows) || doomedRows.length === 0) return;

    const eligibleRows = [];
    const strikeUpdates = [];

    for (const row of doomedRows) {
      const numId = Number(row.id);
      if (!Number.isInteger(numId) || numId <= 0) continue;
      const isProtected = Boolean(row.has_full_sweep_watchlist || row.has_catalog_pins || row.has_catalog_boards);
      const prevStrikes = parseStrikeDates(row.metadata);
      const nextStrikes = prevStrikes.includes(todayUtc)
        ? prevStrikes.slice(-7)
        : [...prevStrikes, todayUtc].sort().slice(-7);
      const needsMultiStrike = Boolean(requireMultiStrike || isProtected);
      if (needsMultiStrike && nextStrikes.length < 2) {
        strikeRecordedIds.push(numId);
        if (isProtected) protectedIds.push(numId);
        strikeUpdates.push({ id: numId, strikes: nextStrikes });
      } else {
        eligibleRows.push(row);
      }
    }

    if (strikeUpdates.length > 0) {
      const sortedStrikes = strikeUpdates.sort((a, b) => a.id - b.id);
      await tx`
        UPDATE competitor_profiles AS cp
        SET metadata = (CASE WHEN jsonb_typeof(cp.metadata) = 'object' THEN cp.metadata ELSE '{}'::jsonb END)
          || jsonb_build_object('dead_strike_dates', u.strikes),
            updated_at = NOW()
        FROM jsonb_to_recordset(${jsonbParam(tx, sortedStrikes)}) AS u(id int, strikes jsonb)
        WHERE cp.id = u.id;
      `;
    }

    if (eligibleRows.length === 0) return;

    const idsToDelete = eligibleRows.map((r) => Number(r.id)).filter((id) => Number.isInteger(id) && id > 0);
    const usernamesToDelete = [...new Set(
      eligibleRows.map((r) => normalizePinterestUsername(r.username)).filter(Boolean)
    )];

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

        if (usernamesToDelete.length > 0) {
          const wwDeleted = await tx`
            DELETE FROM workspace_watchlist
            WHERE workspace_id = ${scopedWid}
              AND entity_type = 'creator'
              AND LOWER(entity_key) = ANY(${usernamesToDelete}::text[])
            RETURNING id;
          `;
          deletedWatchlistCount = Array.isArray(wwDeleted) ? wwDeleted.length : 0;
        }

        const reapedIds = await reapOrphanedCreatorsAfterUnlink(tx, idsToDelete, scopedWid);
        const reapedSet = new Set(reapedIds);
        deletedRows = eligibleRows.filter((r) => reapedSet.has(Number(r.id)));
        unlinkedIds = idsToDelete.filter((id) => !reapedSet.has(id));
      } else {
        const deletedSeeds = await tx`
          DELETE FROM competitor_seed_pins
          WHERE competitor_id = ANY(${idsToDelete}::int[])
          RETURNING pin_id;
        `;
        if (Array.isArray(deletedSeeds) && deletedSeeds.length > 0) {
          await pruneOrphanCandidateGraphNodes(tx, deletedSeeds.map((r) => r.pin_id));
        }

        await tx`
          DELETE FROM workspace_creator_tracked_pins
          WHERE competitor_id = ANY(${idsToDelete}::int[]);
        `;

        await tx`
          DELETE FROM folder_competitor_items
          WHERE competitor_id = ANY(${idsToDelete}::int[]);
        `;

        if (usernamesToDelete.length > 0) {
          const wwDeleted = await tx`
            DELETE FROM workspace_watchlist
            WHERE entity_type = 'creator'
              AND LOWER(entity_key) = ANY(${usernamesToDelete}::text[])
            RETURNING id;
          `;
          deletedWatchlistCount = Array.isArray(wwDeleted) ? wwDeleted.length : 0;
        }

        deletedRows = await tx`
          DELETE FROM competitor_profiles
          WHERE id = ANY(${idsToDelete}::int[])
          RETURNING id, username;
        `;
      }
    }
  });

  return {
    deleted_count: Array.isArray(deletedRows) ? deletedRows.length : 0,
    deleted_ids: (Array.isArray(deletedRows) ? deletedRows : []).map((r) => Number(r.id)),
    deleted_usernames: (Array.isArray(deletedRows) ? deletedRows : [])
      .map((r) => normalizePinterestUsername(r.username))
      .filter(Boolean),
    unlinked_count: unlinkedIds.length,
    unlinked_ids: unlinkedIds,
    deleted_watchlist_count: deletedWatchlistCount,
    strike_recorded_ids: strikeRecordedIds,
    protected_ids: protectedIds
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

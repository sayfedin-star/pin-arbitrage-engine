/**
 * src/modules/creators/competitors-seeds-repo.mjs
 *
 * Layer 1 helper extracted from `competitors-seeds-and-admin.mjs`:
 * - Immediate zero-tolerance (0, 0) & (1, 1) dead-account purge (`pruneDeadZeroOneCreators`)
 * - Natural-key shard ID resolvers (`resolveLocalCompetitorId`, `resolveNumericCompetitorId`)
 */

import { runInTx } from '../../db/client.mjs';
import { normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { redactCreator, redactText } from '../../lib/ci-redaction.mjs';
import { pruneOrphanCandidateGraphNodes } from '../related-pins/graph-writer.mjs';

/**
 * Atomically and permanently purges any synced competitor profile matching
 * (monthly_reach = 0 AND profile_views = 0) OR (monthly_reach = 1 AND profile_views = 1)
 * in a single pass, cascading all child tables and workspace watchlist rows while leaving
 * 100% of pins in `universal_master_pins`, SERP, Campaigns, and Newborn untouched.
 *
 * Preserves unsynced (`last_synced_at IS NULL`) stubs until their profile sync runs
 * unless `includeUnsynced: true` is passed after a live sync confirms `(0, 0)` / `(1, 1)`.
 */
export async function pruneDeadZeroOneCreators(sql, {
  competitorIds = null,
  requireMultiStrike = false,
  includeUnsynced = false
} = {}) {
  if (!sql) return { deleted_count: 0, deleted_ids: [], deleted_usernames: [], deleted_watchlist_count: 0 };
  void requireMultiStrike;

  const scopedIds = Array.isArray(competitorIds)
    ? [...new Set(competitorIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))]
    : null;
  if (Array.isArray(competitorIds) && scopedIds.length === 0) {
    return { deleted_count: 0, deleted_ids: [], deleted_usernames: [], deleted_watchlist_count: 0 };
  }

  let deletedRows = [];
  let deletedWatchlistCount = 0;

  await runInTx(sql, async (tx) => {
    const doomedRows = scopedIds
      ? await tx`
          SELECT id, username
          FROM competitor_profiles
          WHERE id = ANY(${scopedIds}::int[])
            AND (${includeUnsynced}::boolean = TRUE OR last_synced_at IS NOT NULL)
            AND (
              (COALESCE(monthly_reach, 0) = 0 AND COALESCE(profile_views, 0) = 0)
              OR (COALESCE(monthly_reach, 0) = 1 AND COALESCE(profile_views, 0) = 1)
            );
        `
      : await tx`
          SELECT id, username
          FROM competitor_profiles
          WHERE (${includeUnsynced}::boolean = TRUE OR last_synced_at IS NOT NULL)
            AND (
              (COALESCE(monthly_reach, 0) = 0 AND COALESCE(profile_views, 0) = 0)
              OR (COALESCE(monthly_reach, 0) = 1 AND COALESCE(profile_views, 0) = 1)
            );
        `;

    if (!Array.isArray(doomedRows) || doomedRows.length === 0) {
      return;
    }

    const idsToDelete = doomedRows.map((r) => Number(r.id)).filter((id) => Number.isInteger(id) && id > 0);
    const usernamesToDelete = [...new Set(
      doomedRows.map((r) => normalizePinterestUsername(r.username)).filter(Boolean)
    )];

    if (idsToDelete.length > 0) {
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
            AND LOWER(LTRIM(BTRIM(entity_key), '@')) = ANY(${usernamesToDelete}::text[])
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
  });

  return {
    deleted_count: Array.isArray(deletedRows) ? deletedRows.length : 0,
    deleted_ids: (Array.isArray(deletedRows) ? deletedRows : []).map((r) => Number(r.id)),
    deleted_usernames: (Array.isArray(deletedRows) ? deletedRows : [])
      .map((r) => normalizePinterestUsername(r.username))
      .filter(Boolean),
    deleted_watchlist_count: deletedWatchlistCount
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
      if (throwOnError) throw err;
      console.warn(`[resolveLocalCompetitorId] Numeric check failed for ID ${numId}:`, redactText(err.message));
      return null;
    }
  }

  const cleanUser = cleanExpected || normalizePinterestUsername(raw);
  if (!cleanUser) return null;
  try {
    const [row] = await sql`SELECT id FROM competitor_profiles WHERE LOWER(username) = ${cleanUser} LIMIT 1;`;
    return row?.id || null;
  } catch (err) {
    if (throwOnError) throw err;
    console.warn(`[resolveLocalCompetitorId] Query error for ${redactCreator(cleanUser)}:`, redactText(err.message, { handles: [cleanUser] }));
    return null;
  }
}

export async function resolveNumericCompetitorId(sql, competitorId) {
  return resolveLocalCompetitorId(sql, competitorId);
}

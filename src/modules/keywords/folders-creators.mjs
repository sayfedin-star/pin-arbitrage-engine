/**
 * src/modules/keywords/folders-creators.mjs
 *
 * Extracted Campaign Folder Creator linking, discovery, bulk pulse tracking,
 * and post-SERP creator auto-discovery (`< 500 LOC`).
 * Zero dead-creator exemptions; reads campaign pins from SSOT tables.
 */

import { normalizePinterestUsername, RESERVED_PINTEREST_PATHS, decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { runInTx } from '../../db/client.mjs';
import { syncCompetitorProfile } from '../creators/competitors-crud.mjs';
import { preserveUnownedWs1CreatorIfNeeded } from '../creators/competitors-seeds-and-admin.mjs';
import { invalidateFolderCache } from '../../lib/cache-registry.mjs';
import { safeWaitUntil } from '../../http/security-and-response.mjs';
import {
  DEFAULT_WORKSPACE_ID, assertFolderInWorkspace, parsePositiveWorkspaceId, resolveActivePinterestCookie
} from '../workspaces/context.mjs';
import { parseStrictPositiveInt, reapOrphanedCreatorsAfterUnlink } from '../workspaces/entity-lifecycle.mjs';
import { isAliveFolderCreatorRow, makeHttpError } from './folders-crud-helpers.mjs';

export {
  listFolderCreatorsWithDiscovery,
  autoDiscoverFolderCreatorsForKeyword
} from './folders-creators-discovery.mjs';

export async function linkCreatorToFolder(sql, folderId, competitorId, { workspaceId = null } = {}) {
  const fid = parseStrictPositiveInt(folderId);
  const cid = parseStrictPositiveInt(competitorId);
  if (!fid || !cid) throw makeHttpError('Invalid folderId or competitorId', 400);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await assertFolderInWorkspace(sql, fid, wid);

  if (wid > DEFAULT_WORKSPACE_ID) {
    const preserved = await preserveUnownedWs1CreatorIfNeeded(sql, { workspaceId: wid, competitorId: cid });
    if (preserved.preservedWs1) invalidateFolderCache(null, DEFAULT_WORKSPACE_ID);
  }
  const [item] = await sql`
    INSERT INTO folder_competitor_items (folder_id, workspace_id, competitor_id, added_at)
    VALUES (${fid}, ${wid}, ${cid}, NOW())
    ON CONFLICT (folder_id, competitor_id) DO NOTHING
    RETURNING *;
  `;
  await sql`UPDATE keyword_folders SET updated_at = NOW() WHERE id = ${fid} AND workspace_id = ${wid};`;
  invalidateFolderCache(fid, wid);
  return item || { folder_id: fid, competitor_id: cid, already_linked: true };
}

export async function unlinkCreatorFromFolder(sql, folderId, competitorId, { workspaceId = null } = {}) {
  const numericFolder = parseStrictPositiveInt(folderId);
  const numericComp = parseStrictPositiveInt(competitorId);
  if (!numericFolder || !numericComp) throw makeHttpError('Invalid folderId or competitorId', 400);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await assertFolderInWorkspace(sql, numericFolder, wid);

  const deletedRow = await runInTx(sql, async (tx) => {
    const deleted = await tx`
      DELETE FROM folder_competitor_items
      WHERE folder_id = ${numericFolder} AND competitor_id = ${numericComp}
      RETURNING id, competitor_id;
    `;
    await tx`UPDATE competitor_profiles SET source_folder_id = NULL, updated_at = NOW() WHERE id = ${numericComp} AND source_folder_id = ${numericFolder};`;
    await tx`UPDATE keyword_folders SET updated_at = NOW() WHERE id = ${numericFolder} AND workspace_id = ${wid};`;
    if (wid > DEFAULT_WORKSPACE_ID && Array.isArray(deleted) && deleted.length > 0) {
      await reapOrphanedCreatorsAfterUnlink(tx, [numericComp], wid);
    }
    return Array.isArray(deleted) ? deleted[0] : null;
  });

  invalidateFolderCache(numericFolder, wid);
  return deletedRow || { success: true };
}

export async function listFolderCreators(sql, folderId, { workspaceId = null } = {}) {
  const fid = parseStrictPositiveInt(folderId);
  if (!fid) return [];
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await assertFolderInWorkspace(sql, fid, wid);

  const rows = await sql`
    SELECT
      fci.id AS folder_item_id, fci.folder_id, fci.competitor_id, fci.added_at,
      cp.username, cp.display_name, cp.avatar_url, cp.monthly_reach, cp.profile_views,
      cp.total_pins, cp.total_boards, cp.follower_count, cp.activity_status, cp.last_synced_at
    FROM folder_competitor_items fci
    JOIN competitor_profiles cp ON cp.id = fci.competitor_id
    WHERE fci.folder_id = ${fid}
      AND fci.workspace_id = ${wid}
      AND (COALESCE(cp.monthly_reach, 0) > 0 OR COALESCE(cp.profile_views, 0) > 0)
      AND NOT (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
    ORDER BY fci.added_at DESC;
  `;

  return (rows || []).filter(isAliveFolderCreatorRow).map((r) => ({
    ...r,
    avatar_url: sanitizeHttpUrl(r.avatar_url) || null,
    display_name: r.display_name ? decodeHtmlEntities(String(r.display_name)) : r.username
  }));
}

export function resolveFolderCreatorTrackingMode(raw, fallback = 'pulse_only') {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== 'string') {
    throw makeHttpError('Invalid tracking_mode. Allowed values: pulse_only, metrics_only, full_sweep, full.', 400);
  }
  const clean = raw.trim().toLowerCase();
  if (!clean) return fallback;
  if (clean === 'pulse_only' || clean === 'metrics_only' || clean === 'full_sweep' || clean === 'full') return clean;
  if (clean === 'metrics_full_catalog') return 'full_sweep';
  throw makeHttpError(`Invalid tracking_mode '${clean}'. Allowed values: pulse_only, metrics_only, full_sweep, full.`, 400);
}

export async function toggleFolderCreatorTracking(sql, folderId, competitorIdOrUsername, { linkOnly = false, tracked = undefined, workspaceId = null } = {}) {
  const fid = parseStrictPositiveInt(folderId);
  if (!fid) throw makeHttpError('Invalid folder ID', 400);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await assertFolderInWorkspace(sql, fid, wid);

  const isNumericInput = typeof competitorIdOrUsername === 'number' ||
    (typeof competitorIdOrUsername === 'string' && /^-?\d+(?:\.\d+)?$/.test(competitorIdOrUsername.trim()));
  let competitorId = parseStrictPositiveInt(competitorIdOrUsername);
  if (isNumericInput && !competitorId) {
    throw makeHttpError('Valid positive integer competitor_id is required.', 400);
  }
  if (!competitorId && typeof competitorIdOrUsername === 'string') {
    const cleanUser = normalizePinterestUsername(competitorIdOrUsername.trim().replace(/^serp_/i, ''));
    if (!cleanUser) {
      throw makeHttpError('Valid Pinterest creator username is required.', 400);
    }
    const [existing] = await sql`SELECT id FROM competitor_profiles WHERE LOWER(username) = ${cleanUser} LIMIT 1;`;
    if (existing) {
      competitorId = existing.id;
    } else if (tracked === false) {
      return { success: true, is_tracked: false, auto_discovered: true, folder_id: fid, competitor_id: null };
    } else {
      const [created] = await sql`
        INSERT INTO competitor_profiles (
          username, display_name, is_active, tracking_mode, custom_label, source_folder_id,
          metadata, created_at, updated_at
        )
        VALUES (
          ${cleanUser}, ${cleanUser}, TRUE, 'pulse_only', '', NULL,
          '{}'::jsonb, NOW(), NOW()
        )
        ON CONFLICT (username) DO NOTHING
        RETURNING id;
      `;
      competitorId = created?.id;
      if (!competitorId) {
        const [raced] = await sql`SELECT id FROM competitor_profiles WHERE LOWER(username) = ${cleanUser} LIMIT 1;`;
        competitorId = raced?.id;
      }
    }
  }

  if (!competitorId) throw makeHttpError('Invalid competitor ID or username', 400);

  const [existingLink] = await sql`
    SELECT id FROM folder_competitor_items WHERE folder_id = ${fid} AND competitor_id = ${competitorId} LIMIT 1;
  `;

  if (existingLink) {
    if (linkOnly && tracked !== false) {
      return { success: true, is_tracked: true, auto_discovered: false, already_linked: true, folder_id: fid, competitor_id: competitorId };
    }
    if (tracked === true) {
      return { success: true, is_tracked: true, auto_discovered: false, already_linked: true, folder_id: fid, competitor_id: competitorId };
    }
    await unlinkCreatorFromFolder(sql, fid, competitorId, { workspaceId: wid });
    return { success: true, is_tracked: false, auto_discovered: true, folder_id: fid, competitor_id: competitorId };
  }
  if (tracked === false) {
    return { success: true, is_tracked: false, auto_discovered: true, folder_id: fid, competitor_id: null };
  }
  await linkCreatorToFolder(sql, fid, competitorId, { workspaceId: wid });
  return { success: true, is_tracked: true, auto_discovered: false, folder_id: fid, competitor_id: competitorId };
}

export async function bulkPulseTrackFolderCreators(sql, folderId, options = {}, { env = null, ctx = null, workspaceId = null } = {}) {
  const fid = Number(folderId);
  if (!fid) throw new Error('Invalid folder ID');
  const effectiveWid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const trackingMode = resolveFolderCreatorTrackingMode(options.tracking_mode, 'pulse_only');
  const folder = await assertFolderInWorkspace(sql, fid, effectiveWid);
  const resolvedCookieObj = await resolveActivePinterestCookie(sql, { workspaceId: effectiveWid, env }).catch(() => ({ rawCookie: '' }));
  const wsCookie = String(resolvedCookieObj?.rawCookie || '').trim();

  const customLabel = (typeof options.custom_label === 'string' && options.custom_label.trim())
    ? options.custom_label.trim()
    : `SERP Auto • ${folder.name || 'Folder ' + fid}`;

  let targetUsernames = [];
  if (Array.isArray(options.usernames) && options.usernames.length > 0) {
    targetUsernames = options.usernames.map((u) => normalizePinterestUsername(u)).filter((u) => u && !RESERVED_PINTEREST_PATHS.has(u));
  } else {
    const serpCreators = await sql`
      WITH folder_handles AS (
        SELECT DISTINCT LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS username
        FROM keyword_folder_items kfi
        JOIN keyword_serp_positions ksp ON ksp.keyword_id = kfi.keyword_id
        JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
        WHERE kfi.folder_id = ${fid} AND ksp.is_displaced IS FALSE
          AND NOT EXISTS (
            SELECT 1 FROM keyword_ignored_pins kip
            WHERE kip.workspace_id = ${effectiveWid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
          )
          AND ump.creator_username IS NOT NULL AND BTRIM(ump.creator_username) <> ''
          AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) NOT IN ('uploaded by user', 'uploaded by pinner', 'pinterest', 'anonymous')
        UNION
        SELECT DISTINCT LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) AS username
        FROM campaign_tracked_pins ctp
        JOIN universal_master_pins ump ON ump.pin_id = ctp.pin_id
        WHERE ctp.folder_id = ${fid} AND ctp.workspace_id = ${effectiveWid} AND ctp.is_active = TRUE
          AND ump.creator_username IS NOT NULL AND BTRIM(ump.creator_username) <> ''
          AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) NOT IN ('uploaded by user', 'uploaded by pinner', 'pinterest', 'anonymous')
      )
      SELECT fh.username
      FROM folder_handles fh
      JOIN competitor_profiles cp ON LOWER(TRIM(BOTH FROM REPLACE(COALESCE(cp.username, ''), '@', ''))) = fh.username
      WHERE (COALESCE(cp.monthly_reach, 0) > 0 OR COALESCE(cp.profile_views, 0) > 0)
        AND NOT (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1);
    `;
    targetUsernames = (serpCreators || []).map((r) => normalizePinterestUsername(r.username)).filter((u) => u && !RESERVED_PINTEREST_PATHS.has(u));
  }

  targetUsernames = [...new Set(targetUsernames)];
  if (targetUsernames.length === 0) {
    return { success: true, folder_id: fid, tracked_count: 0, custom_label: customLabel, tracking_mode: trackingMode, synced_count: 0, pruned_dead_count: 0, items: [] };
  }
  if (effectiveWid > DEFAULT_WORKSPACE_ID) {
    let preservedAny = false;
    for (const uname of targetUsernames) {
      if ((await preserveUnownedWs1CreatorIfNeeded(sql, { workspaceId: effectiveWid, username: uname })).preservedWs1) preservedAny = true;
    }
    if (preservedAny) invalidateFolderCache(null, DEFAULT_WORKSPACE_ID);
  }

  const linkedRows = await sql`
    WITH target_handles AS (SELECT UNNEST(${targetUsernames}::text[]) AS username),
    upserted_profiles AS (
      INSERT INTO competitor_profiles (username, display_name, is_active, tracking_mode, custom_label, source_folder_id, created_at, updated_at)
      SELECT th.username, th.username, TRUE, ${trackingMode}, '', NULL, NOW(), NOW()
      FROM target_handles th
      ON CONFLICT (username) DO NOTHING
      RETURNING id, username
    ),
    all_profiles AS (
      SELECT id, username FROM upserted_profiles
      UNION
      SELECT cp.id, cp.username FROM competitor_profiles cp JOIN target_handles th ON LOWER(cp.username) = LOWER(th.username)
    )
    INSERT INTO folder_competitor_items (folder_id, workspace_id, competitor_id, custom_label, source, added_at)
    SELECT ${fid}, ${effectiveWid}, ap.id, ${customLabel}, 'serp_auto', NOW()
    FROM all_profiles ap
    ON CONFLICT (folder_id, competitor_id) DO UPDATE SET
      custom_label = COALESCE(NULLIF(TRIM(folder_competitor_items.custom_label), ''), EXCLUDED.custom_label),
      source = COALESCE(NULLIF(TRIM(folder_competitor_items.source), ''), 'serp_auto')
    RETURNING folder_id, competitor_id;
  `;

  await sql`UPDATE keyword_folders SET updated_at = NOW() WHERE id = ${fid} AND workspace_id = ${effectiveWid};`;
  invalidateFolderCache(fid, effectiveWid);

  let syncedCount = 0;
  let prunedDeadCount = 0;
  if (options.sync_now === true) {
    for (const username of targetUsernames.slice(0, 10)) {
      try {
        const syncRes = await syncCompetitorProfile(sql, username, wsCookie, { pulseOnly: true, disableGlobalCookieFallback: true, workspaceId: effectiveWid });
        if (syncRes?.pruned) prunedDeadCount++;
        else syncedCount++;
      } catch (err) {
        console.warn(`[BulkPulseTrack] Initial sync failed for ${username}:`, err.message);
      }
    }
    const backgroundTargets = targetUsernames.slice(10);
    if (backgroundTargets.length > 0 && ctx && typeof ctx.waitUntil === 'function') {
      safeWaitUntil(ctx, async () => {
        for (const username of backgroundTargets) {
          await syncCompetitorProfile(sql, username, wsCookie, { pulseOnly: true, disableGlobalCookieFallback: true, workspaceId: effectiveWid }).catch(() => {});
        }
      }, 'bulk_pulse_track_sync');
    }
  }

  return { success: true, folder_id: fid, tracked_count: Math.max(0, linkedRows.length - prunedDeadCount), custom_label: customLabel, tracking_mode: trackingMode, synced_count: syncedCount, pruned_dead_count: prunedDeadCount, items: linkedRows };
}

/**
 * src/modules/keywords/folders-creators.mjs
 *
 * Extracted Campaign Folder Creator linking, discovery,
 * and post-SERP creator auto-discovery (`< 200 LOC`).
 * Zero dead-creator exemptions; reads campaign pins from SSOT tables.
 */

import { createHttpError } from '../../http/security-and-response.mjs';
import { normalizePinterestUsername, decodeHtmlEntities, isValidCreatorHandle } from '../../domain/normalizers.mjs';
import { toNullableNumber } from '../../lib/validators.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { sanitizeHttpUrl, sanitizeDestinationUrl } from '../../domain/wire-sanitizer.mjs';
import { sanitizeStoredCeilingDelta } from '../../core/pinterest/pin-metrics.mjs';
import { runInTx } from '../../db/client.mjs';
import { invalidateFolderCache } from '../../lib/cache-registry.mjs';
import { queryDomainsWithDossierSet } from '../domains/enrichment-scope-sql.mjs';
import {
  DEFAULT_WORKSPACE_ID, resolveVerifiedFolder, parsePositiveWorkspaceId
} from '../workspaces/context.mjs';
import {
  creatorAttributionFlagsSql,
  creatorIsPersonalSql
} from '../workspaces/entity-status-sql.mjs';
import {
  clearCreatorDismissal,
  dismissCreatorInFolder,
  lockCreatorDismissalTx
} from '../workspaces/creator-dismissals-sql.mjs';
import {
  parseStrictPositiveInt,
  reapOrphanedCreatorsAfterUnlink
} from '../workspaces/entity-lifecycle.mjs';
import { lookupCreatorNonBusinessCacheBatch } from '../workspaces/creator-metrics-due-sql.mjs';

export {
  listFolderCreatorsWithDiscovery,
  autoDiscoverFolderCreatorsForKeyword
} from './folders-creators-discovery.mjs';

export async function linkCreatorToFolder(sql, folderId, competitorId, { workspaceId = null, verifiedFolder = null } = {}) {
  const fid = parseStrictPositiveInt(folderId);
  const cid = parseStrictPositiveInt(competitorId);
  if (!fid || !cid) throw createHttpError(400, 'Invalid folderId or competitorId');
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await resolveVerifiedFolder(sql, fid, wid, verifiedFolder);

  const item = await runInTx(sql, async (tx) => {
    const [profRow] = await tx`SELECT username FROM competitor_profiles WHERE id = ${cid} LIMIT 1;`;
    const cleanUser = normalizePinterestUsername(profRow?.username || '');
    if (cleanUser) {
      await lockCreatorDismissalTx(tx, wid, cleanUser);
    }
    const [row] = await tx`
      INSERT INTO folder_competitor_items (folder_id, workspace_id, competitor_id, tracking_mode, is_active, added_at)
      VALUES (${fid}, ${wid}, ${cid}, 'metrics_only', TRUE, NOW())
      ON CONFLICT (folder_id, competitor_id) DO UPDATE SET
        is_active = TRUE
      RETURNING *;
    `;
    if (cleanUser) {
      await clearCreatorDismissal(tx, wid, cleanUser, { folderId: fid });
    }
    await tx`UPDATE keyword_folders SET updated_at = NOW() WHERE id = ${fid} AND workspace_id = ${wid};`;
    return row || null;
  });
  invalidateFolderCache(fid, wid);
  return item || { folder_id: fid, competitor_id: cid, already_linked: true };
}

export async function unlinkCreatorFromFolder(sql, folderId, competitorId, { workspaceId = null, verifiedFolder = null } = {}) {
  const numericFolder = parseStrictPositiveInt(folderId);
  const numericComp = parseStrictPositiveInt(competitorId);
  if (!numericFolder || !numericComp) throw createHttpError(400, 'Invalid folderId or competitorId');
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await resolveVerifiedFolder(sql, numericFolder, wid, verifiedFolder);

  const deletedRow = await runInTx(sql, async (tx) => {
    const [prof] = await tx`SELECT username FROM competitor_profiles WHERE id = ${numericComp} LIMIT 1;`;
    const cleanUser = normalizePinterestUsername(prof?.username || '');
    if (cleanUser) {
      await lockCreatorDismissalTx(tx, wid, cleanUser);
    }
    const updated = await tx`
      UPDATE folder_competitor_items
      SET is_active = FALSE
      WHERE folder_id = ${numericFolder} AND workspace_id = ${wid} AND competitor_id = ${numericComp}
        AND is_active = TRUE
      RETURNING id, competitor_id;
    `;
    await tx`UPDATE keyword_folders SET updated_at = NOW() WHERE id = ${numericFolder} AND workspace_id = ${wid};`;
    if (Array.isArray(updated) && updated.length > 0) {
      if (cleanUser) {
        await dismissCreatorInFolder(tx, wid, numericFolder, cleanUser);
      }
      const [rem] = await tx`
        SELECT
          EXISTS (
            SELECT 1 FROM folder_competitor_items fci
            WHERE fci.workspace_id = ${wid} AND fci.competitor_id = ${numericComp} AND fci.is_active = TRUE
          ) AS has_active_folder,
          EXISTS (
            SELECT 1 FROM workspace_watchlist ww
            WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'creator'
              AND (${cleanUser}::text <> '' AND ww.entity_key = ${cleanUser})
          ) AS has_watchlist;
      `;
      if (!rem?.has_active_folder && !rem?.has_watchlist) {
        await tx`
          UPDATE workspace_creator_tracked_pins
          SET is_active = FALSE, updated_at = NOW()
          WHERE workspace_id = ${wid} AND competitor_id = ${numericComp} AND is_active = TRUE;
        `;
      }
      await reapOrphanedCreatorsAfterUnlink(tx, [numericComp], wid);
    }
    return Array.isArray(updated) ? updated[0] : null;
  });

  invalidateFolderCache(numericFolder, wid);
  return deletedRow || { success: true };
}

export async function listFolderCreators(sql, folderId, { workspaceId = null, verifiedFolder = null } = {}) {
  const fid = parseStrictPositiveInt(folderId);
  if (!fid) return [];
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await resolveVerifiedFolder(sql, fid, wid, verifiedFolder);

  const isPersonalSql = creatorIsPersonalSql(sql, { cpAlias: 'cp' });
  const attributionSql = creatorAttributionFlagsSql(sql, { workspaceId: wid, folderId: fid, cpAlias: 'cp', usernameExpr: 'cp.username' });

  const rows = await sql`
    SELECT
      fci.id AS folder_item_id, fci.folder_id, fci.competitor_id, fci.added_at,
      cp.username, cp.display_name, cp.avatar_url, cp.website_url, cp.monthly_reach, cp.profile_views,
      COALESCE(cp.delta_reach_24h, 0)::bigint AS delta_reach_24h, COALESCE(cp.delta_views_24h, 0)::bigint AS delta_views_24h,
      (ww.id IS NOT NULL) AS is_watchlisted, ww.id AS watchlist_id, ww.sweep_mode AS watchlist_sweep_mode, COALESCE(ww.is_paused, FALSE) AS watchlist_is_paused,
      cp.total_pins, cp.total_boards, cp.follower_count, cp.profile_status, cp.deleted_at, cp.last_synced_at, cp.last_pin_at,
      ${attributionSql} AS creator_attribution
    FROM folder_competitor_items fci
    JOIN competitor_profiles cp ON cp.id = fci.competitor_id
    LEFT JOIN workspace_watchlist ww ON ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND ww.entity_key = cp.username
    WHERE fci.folder_id = ${fid}
      AND fci.workspace_id = ${wid}
      AND fci.is_active = TRUE
      AND NOT COALESCE(${isPersonalSql}, FALSE)
    ORDER BY fci.added_at DESC;
  `;

  const filtered = (rows || [])
    .filter((r) => isValidCreatorHandle(r?.username) && String(r?.profile_status || '').toLowerCase() !== 'personal');
  const candidateDomains = Array.from(new Set(
    filtered.map((r) => normalizeExternalDomain(sanitizeDestinationUrl(r.website_url) || '')).filter(Boolean)
  ));
  const dossierDomainSet = candidateDomains.length > 0
    ? await queryDomainsWithDossierSet(sql, wid, candidateDomains)
    : new Set();

  return filtered.map((r) => {
    const safeWebsite = sanitizeDestinationUrl(r.website_url) || null;
    const normDom = normalizeExternalDomain(safeWebsite || '');
    const attr = (r.creator_attribution && typeof r.creator_attribution === 'object') ? r.creator_attribution : null;
    const profStatus = String(attr?.profile_status || r.profile_status || 'active').toLowerCase();
    const isHydrated = r.last_synced_at != null;
    return {
      ...r,
      monthly_reach: toNullableNumber(r.monthly_reach),
      profile_views: toNullableNumber(r.profile_views),
      delta_reach_24h: sanitizeStoredCeilingDelta(Number(r.monthly_reach || 0), r.delta_reach_24h),
      delta_views_24h: sanitizeStoredCeilingDelta(Number(r.profile_views || 0), r.delta_views_24h),
      is_watchlisted: Boolean(r.is_watchlisted),
      watchlist_id: r.watchlist_id != null ? Number(r.watchlist_id) : null,
      watchlist_sweep_mode: r.watchlist_sweep_mode || null,
      watchlist_is_paused: Boolean(r.watchlist_is_paused),
      follower_count: toNullableNumber(r.follower_count),
      total_pins: isHydrated && r.total_pins != null ? Number(r.total_pins) : null,
      total_boards: isHydrated && r.total_boards != null ? Number(r.total_boards) : null,
      profile_status: profStatus,
      is_personal_account: profStatus === 'personal',
      is_removed_404: profStatus === 'removed_404' || r.deleted_at != null,
      removed_at: r.deleted_at || null,
      last_pin_at: r.last_pin_at ? new Date(r.last_pin_at).toISOString() : null,
      website_url: safeWebsite,
      has_domain_dossier: Boolean(normDom && dossierDomainSet.has(normDom)),
      avatar_url: sanitizeHttpUrl(r.avatar_url) || null,
      display_name: r.display_name ? decodeHtmlEntities(String(r.display_name)) : r.username
    };
  });
}

export async function toggleFolderCreatorTracking(sql, folderId, competitorIdOrUsername, { linkOnly = false, tracked = undefined, workspaceId = null, verifiedFolder = null } = {}) {
  const fid = parseStrictPositiveInt(folderId);
  if (!fid) throw createHttpError(400, 'Invalid folder ID');
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  await resolveVerifiedFolder(sql, fid, wid, verifiedFolder);

  const isNumericInput = typeof competitorIdOrUsername === 'number' ||
    (typeof competitorIdOrUsername === 'string' && /^-?\d+(?:\.\d+)?$/.test(competitorIdOrUsername.trim()));
  let competitorId = parseStrictPositiveInt(competitorIdOrUsername);
  if (isNumericInput && !competitorId) {
    throw createHttpError(400, 'Valid positive integer competitor_id is required.');
  }
  if (!competitorId && typeof competitorIdOrUsername === 'string') {
    const cleanUser = normalizePinterestUsername(competitorIdOrUsername.trim().replace(/^serp_/i, ''));
    if (!cleanUser) {
      throw createHttpError(400, 'Valid Pinterest creator username is required.');
    }
    const [existing] = await sql`SELECT id, profile_status FROM competitor_profiles WHERE username = ${cleanUser} LIMIT 1;`;
    if (existing) {
      if (String(existing.profile_status || '').toLowerCase() === 'personal') {
        throw createHttpError(422, `@${cleanUser} is a Pinterest Personal Account lacking business reach metrics and cannot be tracked.`, { code: 'PERSONAL_ACCOUNT_NOT_ELIGIBLE' });
      }
      competitorId = existing.id;
    } else if (tracked === false) {
      await runInTx(sql, async (tx) => {
        await lockCreatorDismissalTx(tx, wid, cleanUser);
        await dismissCreatorInFolder(tx, wid, fid, cleanUser);
        const [racedCp] = await tx`SELECT id FROM competitor_profiles WHERE username = ${cleanUser} LIMIT 1;`;
        if (racedCp?.id) {
          const racedId = Number(racedCp.id);
          await tx`
            UPDATE folder_competitor_items
            SET is_active = FALSE
            WHERE folder_id = ${fid} AND workspace_id = ${wid} AND competitor_id = ${racedId}
              AND is_active = TRUE;
          `;
          await reapOrphanedCreatorsAfterUnlink(tx, [racedId], wid);
        }
      });
      invalidateFolderCache(fid, wid);
      return { success: true, is_tracked: false, auto_discovered: true, folder_id: fid, competitor_id: null };
    } else {
      const nonBizMap = await lookupCreatorNonBusinessCacheBatch(sql, [cleanUser]);
      const cached = nonBizMap.get(cleanUser);
      if (cached && (String(cached.classification || '').toLowerCase() === 'personal' || cached.is_personal_account === true)) {
        throw createHttpError(422, `@${cleanUser} is a Pinterest Personal Account lacking business reach metrics and cannot be tracked.`, { code: 'PERSONAL_ACCOUNT_NOT_ELIGIBLE' });
      }
      const [created] = await sql`
        INSERT INTO competitor_profiles (
          username, display_name, profile_status, metadata, created_at, updated_at
        )
        VALUES (
          ${cleanUser}, ${cleanUser}, 'active', '{}'::jsonb, NOW(), NOW()
        )
        ON CONFLICT (username) DO NOTHING
        RETURNING id;
      `;
      competitorId = created?.id;
      if (!competitorId) {
        const [raced] = await sql`SELECT id FROM competitor_profiles WHERE username = ${cleanUser} LIMIT 1;`;
        competitorId = raced?.id;
      }
    }
  }

  if (!competitorId) throw createHttpError(400, 'Invalid competitor ID or username');

  const [existingLink] = await sql`
    SELECT id, is_active FROM folder_competitor_items WHERE folder_id = ${fid} AND workspace_id = ${wid} AND competitor_id = ${competitorId} LIMIT 1;
  `;

  if (existingLink && existingLink.is_active !== false) {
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
    await runInTx(sql, async (tx) => {
      const [profRow] = await tx`SELECT username FROM competitor_profiles WHERE id = ${competitorId} LIMIT 1;`;
      const cleanDismissUser = normalizePinterestUsername(profRow?.username || '');
      if (cleanDismissUser) {
        await lockCreatorDismissalTx(tx, wid, cleanDismissUser);
        await dismissCreatorInFolder(tx, wid, fid, cleanDismissUser);
      }
      await tx`
        UPDATE folder_competitor_items
        SET is_active = FALSE
        WHERE folder_id = ${fid} AND workspace_id = ${wid} AND competitor_id = ${competitorId}
          AND is_active = TRUE;
      `;
      await reapOrphanedCreatorsAfterUnlink(tx, [competitorId], wid);
    });
    invalidateFolderCache(fid, wid);
    return { success: true, is_tracked: false, auto_discovered: true, folder_id: fid, competitor_id: null };
  }
  await linkCreatorToFolder(sql, fid, competitorId, { workspaceId: wid });
  return { success: true, is_tracked: true, auto_discovered: false, folder_id: fid, competitor_id: competitorId };
}

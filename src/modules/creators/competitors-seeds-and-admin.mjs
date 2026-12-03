/**
 * src/modules/creators/competitors-seeds-and-admin.mjs
 *
 * Layer 1 helper for Competitors CRUD:
 * - Immediate zero-tolerance 0/0 & 1/1 dead-account purge (`pruneDeadZeroOneCreators`)
 * - Workspace ownership guard (`assertCompetitorInWorkspace`)
 * - Competitor & snapshot deletion, status toggle, and ID resolution
 */

import { runInTx } from '../../db/client.mjs';
import { decodeHtmlEntities, normalizePinterestUsername } from '../../domain/normalizers.mjs';
import {
  isWireDecoded,
  markWireDecoded,
  sanitizeDestinationUrl,
  sanitizeHttpUrl,
  sanitizeWireMetadata
} from '../../domain/wire-sanitizer.mjs';
import { pruneOrphanCandidateGraphNodes } from '../related-pins/graph-writer.mjs';
import { parseStrictPositiveInt } from '../workspaces/entity-lifecycle.mjs';

export function sanitizeCreatorProfileWire(p, { skipDisplayNameDecode = false, skipBioDecode = false } = {}) {
  if (!p || typeof p !== 'object') return p;
  if (isWireDecoded(p)) return p;
  const displayName = p.display_name != null && p.display_name !== ''
    ? (skipDisplayNameDecode ? String(p.display_name) : decodeHtmlEntities(String(p.display_name)))
    : (p.username || p.display_name || '');
  const out = {
    ...p,
    display_name: displayName,
    ...(p.bio !== undefined ? { bio: p.bio != null ? (skipBioDecode ? String(p.bio) : decodeHtmlEntities(String(p.bio))) : null } : {}),
    ...(p.custom_label !== undefined ? { custom_label: p.custom_label != null ? decodeHtmlEntities(String(p.custom_label)) : null } : {}),
    avatar_url: p.avatar_url ? (sanitizeHttpUrl(String(p.avatar_url), { allowRelative: false }) || null) : null,
    website_url: p.website_url ? (sanitizeDestinationUrl(String(p.website_url)) || null) : null,
    ...(p.metadata !== undefined ? { metadata: p.metadata != null ? sanitizeWireMetadata(p.metadata) : null } : {})
  };
  return markWireDecoded(out);
}

export {
  pruneDeadZeroOneCreators,
  resolveLocalCompetitorId,
  resolveNumericCompetitorId
} from './competitors-seeds-repo.mjs';

const NUMERIC_LITERAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

/**
 * Verify that a competitor profile belongs to the specified workspace via folder_competitor_items,
 * workspace_watchlist, workspace_creator_tracked_pins, or source_folder_id.
 */
export async function assertCompetitorInWorkspace(sql, idOrUsername, workspaceId, { allowDefaultUnowned = false } = {}) {
  const wid = Number(workspaceId);
  if (!Number.isInteger(wid) || wid <= 0) {
    const err = new Error('Valid positive integer workspaceId is required');
    err.status = 400;
    throw err;
  }
  if (typeof idOrUsername === 'number' && (!Number.isSafeInteger(idOrUsername) || idOrUsername <= 0)) {
    const err = new Error('Valid positive integer competitor_id or Pinterest username is required.');
    err.status = 400;
    throw err;
  }
  const raw = String(idOrUsername ?? '').trim().replace(/^serp_/i, '');
  if (raw && NUMERIC_LITERAL_RE.test(raw) && parseStrictPositiveInt(raw) === null) {
    const err = new Error('Valid positive integer competitor_id or Pinterest username is required.');
    err.status = 400;
    throw err;
  }
  const isNumeric = /^\d+$/.test(raw);
  const numId = isNumeric ? parseInt(raw, 10) : NaN;
  const cleanUser = !isNumeric ? normalizePinterestUsername(raw) : '';
  if (!numId && !cleanUser) {
    const err = new Error('Valid creator id or username is required');
    err.status = 400;
    throw err;
  }

  let profile = null;
  if (!isNaN(numId) && numId > 0) {
    const [row] = await sql`SELECT id, username, source_folder_id FROM competitor_profiles WHERE id = ${numId} LIMIT 1;`;
    profile = row || null;
  } else if (cleanUser) {
    const [row] = await sql`SELECT id, username, source_folder_id FROM competitor_profiles WHERE LOWER(username) = ${cleanUser} LIMIT 1;`;
    profile = row || null;
  }

  const targetId = profile?.id ? Number(profile.id) : (!isNaN(numId) && numId > 0 ? numId : null);
  const targetUser = cleanUser || (profile?.username ? normalizePinterestUsername(profile.username) : '');

  const rows = await sql`
    WITH creator_workspaces AS (
      SELECT DISTINCT kf.workspace_id AS wid
      FROM folder_competitor_items fci
      JOIN keyword_folders kf ON kf.id = fci.folder_id
      WHERE (${targetId}::int IS NOT NULL AND fci.competitor_id = ${targetId})
      UNION
      SELECT DISTINCT ww.workspace_id AS wid
      FROM workspace_watchlist ww
      WHERE ww.entity_type = 'creator'
        AND (${targetUser}::text <> '' AND LOWER(ww.entity_key) = ${targetUser})
      UNION
      SELECT DISTINCT kf.workspace_id AS wid
      FROM competitor_profiles cp
      JOIN keyword_folders kf ON kf.id = cp.source_folder_id
      WHERE (${targetId}::int IS NOT NULL AND cp.id = ${targetId})
      UNION
      SELECT DISTINCT wctp.workspace_id AS wid
      FROM workspace_creator_tracked_pins wctp
      WHERE (${targetId}::int IS NOT NULL AND wctp.competitor_id = ${targetId})
    )
    SELECT
      BOOL_OR(wid = ${wid}) AS owned,
      COUNT(*) FILTER (WHERE wid <> ${wid})::int AS other_workspace_count
    FROM creator_workspaces;
  `;

  const row = Array.isArray(rows) ? rows[0] : null;
  const owned = Boolean(row?.owned);
  const otherWorkspaceCount = Number(row?.other_workspace_count || 0);
  const allowedAsDefaultUnowned = Boolean(
    allowDefaultUnowned && wid === 1 && Boolean(profile) && otherWorkspaceCount === 0
  );
  if (!owned && !allowedAsDefaultUnowned) {
    const label = !isNumeric ? `@${cleanUser}` : `#${numId}`;
    const err = new Error(`Creator ${label} not found in current workspace`);
    err.status = 404;
    throw err;
  }

  return {
    id: targetId,
    username: targetUser,
    otherWorkspaceCount
  };
}

/**
 * Delete a single snapshot by ID (workspace-scoped when options.workspaceId is provided)
 */
export async function deleteCompetitorSnapshot(sql, snapshotId, options = {}) {
  if (!snapshotId) throw new Error('snapshotId is required');
  const numId = parseInt(snapshotId, 10);
  const rawWid = options?.workspaceId ?? options?.workspace_id ?? null;
  const wid = Number.isInteger(Number(rawWid)) && Number(rawWid) > 0 ? Number(rawWid) : null;
  if (!isNaN(numId)) {
    if (wid !== null) {
      const [snap] = await sql`SELECT id, competitor_id FROM competitor_history_snapshots WHERE id = ${numId} LIMIT 1;`;
      if (!snap) {
        const err = new Error('Creator snapshot not found in current workspace');
        err.status = 404;
        throw err;
      }
      const ownership = await assertCompetitorInWorkspace(sql, snap.competitor_id, wid, { allowDefaultUnowned: wid === 1 });
      if (Number(ownership?.otherWorkspaceCount || 0) > 0) {
        const err = new Error('Creator is shared across multiple workspaces; historical snapshots cannot be deleted globally.');
        err.status = 409;
        err.code = 'CREATOR_SNAPSHOT_SHARED';
        throw err;
      }
    }
    await sql`DELETE FROM competitor_history_snapshots WHERE id = ${numId};`;
  }
  return { success: true };
}

/**
 * Delete a competitor profile (workspace-scoped unlink when options.workspaceId is provided;
 * cascades global profile purge only when caller is the sole owner or when invoked internally without workspaceId).
 */
export async function deleteCompetitor(sql, idOrUsername, options = {}) {
  if (!sql) throw new Error('Database client is required');
  const raw = String(idOrUsername ?? '').trim().replace(/^serp_/i, '');
  const isNumeric = /^\d+$/.test(raw);
  const numId = isNumeric ? parseInt(raw, 10) : NaN;
  const cleanUser = !isNumeric ? normalizePinterestUsername(raw) : '';
  const rawWid = options?.workspaceId ?? options?.workspace_id ?? null;
  const wid = Number.isInteger(Number(rawWid)) && Number(rawWid) > 0 ? Number(rawWid) : null;

  let ownership = null;
  if (wid !== null) {
    ownership = await assertCompetitorInWorkspace(sql, idOrUsername, wid, { allowDefaultUnowned: wid === 1 });
  }
  const isSoleOwner = wid === null || Number(ownership?.otherWorkspaceCount || 0) === 0;

  let targetUsername = ownership?.username || cleanUser;
  let targetId = ownership?.id || ((!isNaN(numId) && numId > 0) ? numId : null);

  await runInTx(sql, async (tx) => {
    let targetProfile = null;
    if (!isNaN(numId) && numId > 0) {
      const [row] = await tx`SELECT id, username FROM competitor_profiles WHERE id = ${numId} LIMIT 1;`;
      targetProfile = row || { id: numId, username: targetUsername };
    } else if (cleanUser) {
      const [row] = await tx`SELECT id, username FROM competitor_profiles WHERE LOWER(username) = ${cleanUser} LIMIT 1;`;
      targetProfile = row || { id: targetId, username: cleanUser };
    }

    targetId = targetProfile?.id ? Number(targetProfile.id) : targetId;
    targetUsername = cleanUser || (targetProfile?.username ? normalizePinterestUsername(targetProfile.username) : targetUsername);

    if (wid !== null) {
      if (targetId) {
        await tx`
          DELETE FROM folder_competitor_items fci
          USING keyword_folders kf
          WHERE fci.folder_id = kf.id
            AND kf.workspace_id = ${wid}
            AND fci.competitor_id = ${targetId};
        `;
        await tx`
          DELETE FROM workspace_creator_tracked_pins
          WHERE workspace_id = ${wid}
            AND competitor_id = ${targetId};
        `;
        await tx`
          DELETE FROM competitor_seed_pins
          WHERE workspace_id = ${wid}
            AND competitor_id = ${targetId};
        `;
        await tx`
          UPDATE competitor_profiles cp
          SET source_folder_id = NULL, updated_at = NOW()
          WHERE cp.id = ${targetId}
            AND cp.source_folder_id IS NOT NULL
            AND (
              EXISTS (SELECT 1 FROM keyword_folders kf WHERE kf.id = cp.source_folder_id AND kf.workspace_id = ${wid})
              OR NOT EXISTS (SELECT 1 FROM keyword_folders kf WHERE kf.id = cp.source_folder_id)
            );
        `;
      }
      if (targetUsername) {
        await tx`
          DELETE FROM workspace_watchlist
          WHERE workspace_id = ${wid}
            AND entity_type = 'creator'
            AND LOWER(entity_key) = ${targetUsername};
        `;
      }
    }

    if (isSoleOwner) {
      if (targetId) {
        await tx`DELETE FROM competitor_board_pins WHERE competitor_id = ${targetId};`;
        await tx`DELETE FROM competitor_boards WHERE competitor_id = ${targetId};`;
        await tx`DELETE FROM competitor_history_snapshots WHERE competitor_id = ${targetId};`;
        const deletedSeeds = await tx`
          DELETE FROM competitor_seed_pins
          WHERE competitor_id = ${targetId}
          RETURNING pin_id;
        `;
        if (Array.isArray(deletedSeeds) && deletedSeeds.length > 0) {
          await pruneOrphanCandidateGraphNodes(tx, deletedSeeds.map((r) => r.pin_id));
        }
        await tx`DELETE FROM workspace_creator_tracked_pins WHERE competitor_id = ${targetId};`;
        await tx`DELETE FROM folder_competitor_items WHERE competitor_id = ${targetId};`;
      }

      if (targetUsername) {
        await tx`
          DELETE FROM workspace_watchlist
          WHERE entity_type = 'creator' AND LOWER(entity_key) = ${targetUsername};
        `;
        await tx`DELETE FROM competitor_profiles WHERE LOWER(username) = ${targetUsername};`;
      }
      if (targetId) {
        await tx`DELETE FROM competitor_profiles WHERE id = ${targetId};`;
      }

      await tx`DELETE FROM competitor_profiles WHERE username IS NULL OR TRIM(username) = '';`;
    }
  });

  return {
    ok: true,
    deleted: targetUsername || targetId,
    purged: isSoleOwner,
    unlinked_only: !isSoleOwner
  };
}

/**
 * Update competitor active status (pause / resume)
 */
export async function updateCompetitorStatus(sql, idOrUsername, isActive, options = {}) {
  const rawWid = options?.workspaceId ?? options?.workspace_id ?? null;
  const wid = Number.isInteger(Number(rawWid)) && Number(rawWid) > 0 ? Number(rawWid) : null;
  if (wid !== null) {
    const ownership = await assertCompetitorInWorkspace(sql, idOrUsername, wid, { allowDefaultUnowned: wid === 1 });
    if (Number(ownership?.otherWorkspaceCount || 0) > 0) {
      const err = new Error('Creator is shared across multiple workspaces; global status cannot be modified.');
      err.status = 409;
      err.code = 'CREATOR_SHARED';
      throw err;
    }
  }
  const rawStr = String(idOrUsername ?? '').trim().replace(/^serp_/i, '');
  const isNumericId = /^\d+$/.test(rawStr);
  const numId = isNumericId ? parseInt(rawStr, 10) : NaN;
  if (isNumericId && numId > 0) {
    const [row] = await sql`
      UPDATE competitor_profiles
      SET is_active = ${Boolean(isActive)}, updated_at = NOW()
      WHERE id = ${numId}
      RETURNING *;
    `;
    return sanitizeCreatorProfileWire(row);
  }
  const clean = normalizePinterestUsername(rawStr);
  const [row] = await sql`
    UPDATE competitor_profiles
    SET is_active = ${Boolean(isActive)}, updated_at = NOW()
    WHERE LOWER(username) = ${clean}
    RETURNING *;
  `;
  return sanitizeCreatorProfileWire(row);
}

/**
 * Atomically enrolls a creator handle into `workspace_watchlist` (and optional
 * `folder_competitor_items`) without touching `competitor_profiles`.
 */
export async function enrollCreatorWorkspaceLink(sql, { workspaceId, folderId = null, username, competitorId = null } = {}) {
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const cleanUsername = normalizePinterestUsername(username);
  const fid = (folderId !== null && folderId !== undefined && String(folderId).trim() !== '' && Number.isInteger(Number(folderId)) && Number(folderId) > 0)
    ? Number(folderId) : null;
  const cid = (competitorId !== null && competitorId !== undefined && Number.isInteger(Number(competitorId)) && Number(competitorId) > 0)
    ? Number(competitorId) : null;
  if (!sql || !wid || !cleanUsername) return { linkedWatchlist: false, linkedFolder: false };

  await sql`
    INSERT INTO workspace_watchlist (workspace_id, entity_type, entity_key, sweep_mode, is_paused, created_at, updated_at)
    VALUES (${wid}, 'creator', ${cleanUsername}, 'metrics_only', FALSE, NOW(), NOW())
    ON CONFLICT (workspace_id, entity_type, entity_key) DO NOTHING;
  `;
  let linkedFolder = false;
  if (fid !== null && cid !== null) {
    await sql`
      INSERT INTO folder_competitor_items (folder_id, workspace_id, competitor_id, added_at)
      VALUES (${fid}, ${wid}, ${cid}, NOW())
      ON CONFLICT (folder_id, competitor_id) DO NOTHING;
    `;
    linkedFolder = true;
  }
  return { linkedWatchlist: true, linkedFolder };
}

/**
 * Before `workspaceId > 1` co-enrolls an existing unowned default WS1 creator,
 * persists an explicit WS1 watchlist link so WS1 never silently loses ownership.
 */
export async function preserveUnownedWs1CreatorIfNeeded(sql, { workspaceId, username = '', competitorId = null } = {}) {
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const cleanUsername = username ? normalizePinterestUsername(username) : '';
  const cid = (competitorId !== null && competitorId !== undefined && Number.isInteger(Number(competitorId)) && Number(competitorId) > 0)
    ? Number(competitorId) : null;
  if (!sql || !wid || wid <= 1 || (!cleanUsername && !cid)) return { preservedWs1: false, username: '' };

  const [unowned] = await sql`
    SELECT cp.id, cp.username
    FROM competitor_profiles cp
    WHERE ((${cid}::int IS NOT NULL AND cp.id = ${cid}) OR (${cleanUsername}::text <> '' AND LOWER(cp.username) = ${cleanUsername}))
      AND NOT EXISTS (SELECT 1 FROM folder_competitor_items fci WHERE fci.competitor_id = cp.id)
      AND NOT EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.entity_type = 'creator' AND LOWER(LTRIM(BTRIM(ww.entity_key), '@')) = LOWER(cp.username))
      AND NOT EXISTS (SELECT 1 FROM keyword_folders kf WHERE kf.id = cp.source_folder_id)
      AND NOT EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.competitor_id = cp.id)
    LIMIT 1;
  `;
  const unownedUsername = typeof unowned?.username === 'string' ? normalizePinterestUsername(unowned.username) : '';
  if (!unowned?.id || !unownedUsername || (cleanUsername && unownedUsername !== cleanUsername)) {
    return { preservedWs1: false, username: '' };
  }
  await sql`
    INSERT INTO workspace_watchlist (workspace_id, entity_type, entity_key, sweep_mode, is_paused, created_at, updated_at)
    VALUES (1, 'creator', ${unownedUsername}, 'metrics_only', FALSE, NOW(), NOW())
    ON CONFLICT (workspace_id, entity_type, entity_key) DO NOTHING;
  `;
  return { preservedWs1: true, username: unownedUsername };
}

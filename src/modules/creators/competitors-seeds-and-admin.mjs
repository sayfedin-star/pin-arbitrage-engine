/**
 * src/modules/creators/competitors-seeds-and-admin.mjs
 *
 * Layer 3/4a helper for Competitors CRUD:
 * - Immediate zero-tolerance 0/0 & 1/1 dead-account purge (`pruneDeadZeroOneCreators`)
 * - 100% Symmetric Workspace Ownership Guard (`assertCompetitorInWorkspace` via `ownership-sql.mjs` SSOT)
 * - Competitor & snapshot deletion, workspace link enrollment, and ID resolution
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
import {
  parseStrictPositiveInt,
  reapOrphanedCreatorsAfterUnlink
} from '../workspaces/entity-lifecycle.mjs';
import {
  workspaceOwnsCreatorSql,
  workspaceHasFullSweepCreatorSql
} from '../workspaces/ownership-sql.mjs';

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
  resolveLocalCompetitorId
} from './competitors-seeds-repo.mjs';

const NUMERIC_LITERAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

function parseCreatorGuardTarget(idOrUsername) {
  if (idOrUsername === null || idOrUsername === undefined || typeof idOrUsername === 'boolean' || typeof idOrUsername === 'object') {
    throw Object.assign(new Error('Valid creator id or username is required'), { status: 400 });
  }
  if (typeof idOrUsername === 'number' && (!Number.isSafeInteger(idOrUsername) || idOrUsername <= 0)) {
    throw Object.assign(new Error('Valid positive integer competitor_id or Pinterest username is required.'), { status: 400 });
  }
  const raw = String(idOrUsername).trim().replace(/^serp_/i, '');
  if (raw && NUMERIC_LITERAL_RE.test(raw) && parseStrictPositiveInt(raw) === null) {
    throw Object.assign(new Error('Valid positive integer competitor_id or Pinterest username is required.'), { status: 400 });
  }
  const isNumeric = /^\d+$/.test(raw);
  const numId = isNumeric ? parseInt(raw, 10) : NaN;
  const cleanUser = !isNumeric ? normalizePinterestUsername(raw) : '';
  if (!numId && !cleanUser) {
    throw Object.assign(new Error('Valid creator id or username is required'), { status: 400 });
  }
  return isNumeric
    ? { kind: 'id', isNumeric: true, id: numId, username: '', label: `#${numId}` }
    : { kind: 'username', isNumeric: false, id: NaN, username: cleanUser, label: `@${cleanUser}` };
}

function normalizeGuardWatchlistMode(rawMode, hasFullSweep) {
  const clean = typeof rawMode === 'string' ? rawMode.trim().toLowerCase() : '';
  if (clean === 'full_sweep' || clean === 'metrics_only' || clean === 'not_watched') return clean;
  return hasFullSweep ? 'full_sweep' : 'not_watched';
}

/**
 * Symmetrically verifies that a creator profile belongs to `workspaceId` via the 3 canonical V6
 * workspace link tables (`folder_competitor_items`, `workspace_watchlist`, `workspace_creator_tracked_pins`).
 * Zero Workspace 1 exemptions (`WS1 === WSN`) and zero `competitor_profiles.source_folder_id` queries.
 */
export async function assertCompetitorInWorkspace(sql, idOrUsername, workspaceId) {
  const wid = Number(workspaceId);
  if (!Number.isInteger(wid) || wid <= 0) {
    throw Object.assign(new Error('Valid positive integer workspaceId is required'), { status: 400 });
  }
  const { id: numId, username: cleanUser, label } = parseCreatorGuardTarget(idOrUsername);

  const fallbackId = (!isNaN(numId) && numId > 0) ? numId : null;
  const rows = fallbackId !== null
    ? await sql`
        WITH target AS (SELECT cp.* FROM competitor_profiles cp WHERE cp.id = ${fallbackId} LIMIT 1),
        creator_workspaces AS (
          SELECT DISTINCT kf.workspace_id AS wid FROM folder_competitor_items fci JOIN keyword_folders kf ON kf.id = fci.folder_id
          WHERE fci.competitor_id = COALESCE((SELECT t.id FROM target t LIMIT 1), ${fallbackId}::int)
          UNION
          SELECT DISTINCT ww.workspace_id AS wid FROM workspace_watchlist ww
          WHERE ww.entity_type = 'creator' AND LOWER(ww.entity_key) = (SELECT LOWER(t.username) FROM target t LIMIT 1)
          UNION
          SELECT DISTINCT wctp.workspace_id AS wid FROM workspace_creator_tracked_pins wctp
          WHERE wctp.competitor_id = COALESCE((SELECT t.id FROM target t LIMIT 1), ${fallbackId}::int)
        ),
        ws_agg AS (SELECT BOOL_OR(wid = ${wid}) AS owned, COUNT(*) FILTER (WHERE wid <> ${wid})::int AS other_workspace_count FROM creator_workspaces),
        ws_watch AS (
          SELECT ww.sweep_mode, ww.is_paused FROM workspace_watchlist ww
          WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND LOWER(ww.entity_key) = (SELECT LOWER(t.username) FROM target t LIMIT 1) LIMIT 1
        )
        SELECT t.*,
          COALESCE(wa.owned, ${workspaceOwnsCreatorSql(sql, wid, 't')}, FALSE) AS owned,
          COALESCE(wa.other_workspace_count, 0)::int AS other_workspace_count,
          CASE WHEN wsw.sweep_mode = 'full_sweep' AND COALESCE(wsw.is_paused, FALSE) = FALSE THEN 'full_sweep' WHEN wsw.sweep_mode IS NOT NULL THEN 'metrics_only' ELSE 'not_watched' END AS watchlist_mode,
          COALESCE((wsw.sweep_mode = 'full_sweep' AND COALESCE(wsw.is_paused, FALSE) = FALSE), ${workspaceHasFullSweepCreatorSql(sql, wid, 't')}, FALSE) AS has_full_sweep
        FROM ws_agg wa LEFT JOIN target t ON TRUE LEFT JOIN ws_watch wsw ON TRUE;
      `
    : await sql`
        WITH target AS (SELECT cp.* FROM competitor_profiles cp WHERE LOWER(cp.username) = ${cleanUser} LIMIT 1),
        creator_workspaces AS (
          SELECT DISTINCT kf.workspace_id AS wid FROM folder_competitor_items fci JOIN keyword_folders kf ON kf.id = fci.folder_id
          WHERE fci.competitor_id = (SELECT t.id FROM target t LIMIT 1)
          UNION
          SELECT DISTINCT ww.workspace_id AS wid FROM workspace_watchlist ww
          WHERE ww.entity_type = 'creator' AND LOWER(ww.entity_key) = ${cleanUser}
          UNION
          SELECT DISTINCT wctp.workspace_id AS wid FROM workspace_creator_tracked_pins wctp
          WHERE wctp.competitor_id = (SELECT t.id FROM target t LIMIT 1)
        ),
        ws_agg AS (SELECT BOOL_OR(wid = ${wid}) AS owned, COUNT(*) FILTER (WHERE wid <> ${wid})::int AS other_workspace_count FROM creator_workspaces),
        ws_watch AS (
          SELECT ww.sweep_mode, ww.is_paused FROM workspace_watchlist ww
          WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'creator' AND LOWER(ww.entity_key) = ${cleanUser} LIMIT 1
        )
        SELECT t.*,
          COALESCE(wa.owned, ${workspaceOwnsCreatorSql(sql, wid, 't')}, FALSE) AS owned,
          COALESCE(wa.other_workspace_count, 0)::int AS other_workspace_count,
          CASE WHEN wsw.sweep_mode = 'full_sweep' AND COALESCE(wsw.is_paused, FALSE) = FALSE THEN 'full_sweep' WHEN wsw.sweep_mode IS NOT NULL THEN 'metrics_only' ELSE 'not_watched' END AS watchlist_mode,
          COALESCE((wsw.sweep_mode = 'full_sweep' AND COALESCE(wsw.is_paused, FALSE) = FALSE), ${workspaceHasFullSweepCreatorSql(sql, wid, 't')}, FALSE) AS has_full_sweep
        FROM ws_agg wa LEFT JOIN target t ON TRUE LEFT JOIN ws_watch wsw ON TRUE;
      `;

  const row = Array.isArray(rows) ? (rows[0] || null) : null;
  const owned = Boolean(row?.owned ?? row?.direct_owned);
  const otherWorkspaceCount = Number(row?.other_workspace_count || 0);
  if (!owned) {
    throw Object.assign(new Error(`Creator ${label} not found in current workspace`), { status: 404 });
  }

  const targetId = row?.id != null && Number.isFinite(Number(row.id)) ? Number(row.id) : fallbackId;
  const targetUser = cleanUser || (row?.username ? normalizePinterestUsername(row.username) : '');
  const hasFullSweep = Boolean(row?.has_full_sweep);
  const watchlistMode = normalizeGuardWatchlistMode(row?.watchlist_mode, hasFullSweep);

  const hasFullProfile = Boolean(
    row &&
    row.id != null &&
    typeof row.username === 'string' &&
    row.username.trim() !== '' &&
    (
      Object.prototype.hasOwnProperty.call(row, 'monthly_reach') ||
      Object.prototype.hasOwnProperty.call(row, 'website_url') ||
      Object.prototype.hasOwnProperty.call(row, 'display_name') ||
      Object.prototype.hasOwnProperty.call(row, 'total_pins')
    )
  );
  let profile = null;
  if (hasFullProfile) {
    const {
      owned: _owned,
      direct_owned: _directOwned,
      other_workspace_count: _otherCount,
      has_full_sweep: _hasFull,
      watchlist_mode: _watchMode,
      ...profileFields
    } = row;
    profile = profileFields;
  }

  return {
    id: targetId,
    username: targetUser,
    otherWorkspaceCount,
    hasFullSweep,
    watchlistMode,
    profile
  };
}

/**
 * Batched fail-closed creator ownership guard (`O(1)` DB query for `N` targets).
 * Preserves exact input-order 400/404 Error parity with `assertCompetitorInWorkspace`.
 */
export async function assertCompetitorsInWorkspace(sql, targets = [], workspaceId) {
  const wid = Number(workspaceId);
  if (!Number.isInteger(wid) || wid <= 0) {
    throw Object.assign(new Error('Valid positive integer workspaceId is required'), { status: 400 });
  }
  if (!Array.isArray(targets) || targets.length === 0) return [];
  if (targets.length === 1) return [await assertCompetitorInWorkspace(sql, targets[0], wid)];

  const parsedTargets = [];
  const idSet = new Set();
  const userSet = new Set();
  for (const item of targets) {
    const parsed = parseCreatorGuardTarget(item);
    if (parsed.kind === 'id') idSet.add(parsed.id);
    else userSet.add(parsed.username);
    parsedTargets.push(parsed);
  }
  const ids = Array.from(idSet);
  const users = Array.from(userSet);
  const rows = await sql`
    WITH matched_profiles AS (
      SELECT cp.id, LOWER(cp.username) AS norm_username, cp.username, ${workspaceHasFullSweepCreatorSql(sql, wid, 'cp')} AS has_full_sweep
      FROM competitor_profiles cp
      WHERE ((${ids.length > 0} AND cp.id = ANY(${ids}::int[])) OR (${users.length > 0} AND LOWER(cp.username) = ANY(${users}::text[])))
        AND ${workspaceOwnsCreatorSql(sql, wid, 'cp')}
    ),
    watched_handles AS (
      SELECT LOWER(ww.entity_key) AS norm_username, ww.sweep_mode, ww.is_paused
      FROM workspace_watchlist ww
      WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'creator'
        AND ((${users.length > 0} AND LOWER(ww.entity_key) = ANY(${users}::text[])) OR LOWER(ww.entity_key) IN (SELECT norm_username FROM matched_profiles))
    )
    SELECT mp.id, COALESCE(mp.username, wh.norm_username) AS username,
      CASE WHEN wh.sweep_mode = 'full_sweep' AND COALESCE(wh.is_paused, FALSE) = FALSE THEN 'full_sweep' WHEN wh.sweep_mode IS NOT NULL THEN 'metrics_only' ELSE 'not_watched' END AS watchlist_mode,
      COALESCE((wh.sweep_mode = 'full_sweep' AND COALESCE(wh.is_paused, FALSE) = FALSE), mp.has_full_sweep, FALSE) AS has_full_sweep
    FROM matched_profiles mp FULL OUTER JOIN watched_handles wh ON wh.norm_username = mp.norm_username;
  `;
  const byId = new Map();
  const byUser = new Map();
  for (const r of (Array.isArray(rows) ? rows : [])) {
    const rawId = r?.id != null ? Number(r.id) : NaN;
    const rid = Number.isFinite(rawId) && rawId > 0 ? rawId : null;
    const rUser = normalizePinterestUsername(r?.username);
    const hasFullSweep = Boolean(r?.has_full_sweep);
    const entry = { id: rid, username: rUser, otherWorkspaceCount: 0, hasFullSweep, watchlistMode: normalizeGuardWatchlistMode(r?.watchlist_mode, hasFullSweep), profile: null };
    if (rid !== null) byId.set(rid, entry);
    if (rUser) byUser.set(rUser, entry);
  }
  return parsedTargets.map((t) => {
    const found = t.kind === 'id' ? byId.get(t.id) : byUser.get(t.username);
    if (!found) throw Object.assign(new Error(`Creator ${t.label} not found in current workspace`), { status: 404 });
    return found;
  });
}

/**
 * Delete a single snapshot by ID atomically inside `runInTx` with a parent
 * `competitor_profiles FOR UPDATE` lock and sole-owner workspace check.
 */
export async function deleteCompetitorSnapshot(sql, snapshotId, options = {}) {
  if (!snapshotId) throw new Error('snapshotId is required');
  const numId = parseInt(snapshotId, 10);
  const rawWid = options?.workspaceId ?? options?.workspace_id ?? null;
  const wid = Number.isInteger(Number(rawWid)) && Number(rawWid) > 0 ? Number(rawWid) : null;
  if (!isNaN(numId)) {
    await runInTx(sql, async (tx) => {
      if (wid !== null) {
        const [snap] = await tx`
          SELECT id, competitor_id
          FROM competitor_history_snapshots
          WHERE id = ${numId}
          LIMIT 1;
        `;
        if (!snap || snap.competitor_id == null) {
          const err = new Error('Creator snapshot not found in current workspace');
          err.status = 404;
          throw err;
        }
        const compId = Number(snap.competitor_id);
        // Lock parent creator row FOR UPDATE before sole-owner verification & DELETE (canonical parent->child lock order)
        await tx`
          SELECT id
          FROM competitor_profiles
          WHERE id = ${compId}
          FOR UPDATE;
        `;
        let ownership;
        try {
          ownership = await assertCompetitorInWorkspace(tx, compId, wid);
        } catch (ownErr) {
          if (ownErr?.status === 404) {
            const err = new Error('Creator snapshot not found in current workspace');
            err.status = 404;
            throw err;
          }
          throw ownErr;
        }
        if (Number(ownership?.otherWorkspaceCount || 0) > 0) {
          const err = new Error('Creator is shared across multiple workspaces; historical snapshots cannot be deleted globally.');
          err.status = 409;
          err.code = 'CREATOR_SNAPSHOT_SHARED';
          throw err;
        }
        await tx`
          DELETE FROM competitor_history_snapshots
          WHERE id = ${numId} AND competitor_id = ${compId};
        `;
        return;
      }
      await tx`DELETE FROM competitor_history_snapshots WHERE id = ${numId};`;
    });
  }
  return { success: true };
}

/**
 * Delete a competitor profile (workspace-scoped atomic unlink + in-tx orphan reap when
 * `options.workspaceId` is provided; global purge only when invoked internally without `workspaceId`,
 * e.g., dead 0/0 or 1/1 creator ingest gate). Zero TOCTOU cross-tenant race.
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
    ownership = await assertCompetitorInWorkspace(sql, idOrUsername, wid);
  }

  let targetUsername = ownership?.username || cleanUser;
  let targetId = ownership?.id || ((!isNaN(numId) && numId > 0) ? numId : null);
  let purged = false;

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
        const deletedSeeds = await tx`
          DELETE FROM competitor_seed_pins
          WHERE workspace_id = ${wid}
            AND competitor_id = ${targetId}
          RETURNING pin_id;
        `;
        if (Array.isArray(deletedSeeds) && deletedSeeds.length > 0) {
          await pruneOrphanCandidateGraphNodes(tx, deletedSeeds.map((r) => r.pin_id));
        }
      }
      if (targetUsername) {
        await tx`
          DELETE FROM workspace_watchlist
          WHERE workspace_id = ${wid}
            AND entity_type = 'creator'
            AND LOWER(entity_key) = ${targetUsername};
        `;
      }
      // Atomically check remaining ownership across all 3 link tables inside the same transaction
      if (targetId) {
        const reaped = await reapOrphanedCreatorsAfterUnlink(tx, [targetId], wid);
        purged = reaped.includes(targetId);
      }
    } else {
      purged = true;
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
    purged,
    unlinked_only: !purged
  };
}

function normalizeRequestedSweepMode(rawMode) {
  const s = String(rawMode || '').trim().toLowerCase();
  if (s === 'full_sweep' || s === 'full') return 'full_sweep';
  return 'metrics_only';
}

/**
 * Atomically enrolls a creator handle into `workspace_watchlist` (strict `metrics_only` default,
 * upgrading to `full_sweep` when explicitly requested) and optional `folder_competitor_items`
 * without mutating global `competitor_profiles`.
 */
export async function enrollCreatorWorkspaceLink(sql, {
  workspaceId,
  folderId = null,
  username,
  competitorId = null,
  sweepMode = null,
  trackingMode = null
} = {}) {
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const cleanUsername = normalizePinterestUsername(username);
  const fid = (folderId !== null && folderId !== undefined && String(folderId).trim() !== '' && Number.isInteger(Number(folderId)) && Number(folderId) > 0)
    ? Number(folderId) : null;
  const cid = (competitorId !== null && competitorId !== undefined && Number.isInteger(Number(competitorId)) && Number(competitorId) > 0)
    ? Number(competitorId) : null;
  if (!sql || !wid || !cleanUsername) return { linkedWatchlist: false, linkedFolder: false };

  const requestedRaw = sweepMode !== null && sweepMode !== undefined ? sweepMode : trackingMode;
  const resolvedSweepMode = normalizeRequestedSweepMode(requestedRaw);
  const isExplicitFull = resolvedSweepMode === 'full_sweep';

  await sql`
    INSERT INTO workspace_watchlist (workspace_id, entity_type, entity_key, sweep_mode, is_paused, added_from_folder_id, created_at, updated_at)
    VALUES (${wid}, 'creator', ${cleanUsername}, ${resolvedSweepMode}, FALSE, ${fid}, NOW(), NOW())
    ON CONFLICT (workspace_id, entity_type, entity_key) DO UPDATE SET
      sweep_mode = CASE WHEN ${isExplicitFull} THEN 'full_sweep' ELSE workspace_watchlist.sweep_mode END,
      is_paused = CASE WHEN ${isExplicitFull} THEN FALSE ELSE workspace_watchlist.is_paused END,
      added_from_folder_id = COALESCE(workspace_watchlist.added_from_folder_id, EXCLUDED.added_from_folder_id),
      updated_at = NOW();
  `;
  let linkedFolder = false;
  if (fid !== null && cid !== null) {
    await sql`
      INSERT INTO folder_competitor_items (folder_id, workspace_id, competitor_id, tracking_mode, added_at)
      VALUES (${fid}, ${wid}, ${cid}, ${resolvedSweepMode}, NOW())
      ON CONFLICT (folder_id, competitor_id) DO UPDATE SET
        tracking_mode = CASE WHEN ${isExplicitFull} THEN 'full_sweep' ELSE folder_competitor_items.tracking_mode END;
    `;
    linkedFolder = true;
  }
  return { linkedWatchlist: true, linkedFolder, sweepMode: resolvedSweepMode };
}

/**
 * src/modules/newborn/cadence-store.mjs
 *
 * Layer-4a Newborn Periodic Re-Hunt Cadence Persistence (`< 220 LOC`).
 * Manages `keyword_folders.{newborn_last_hunted_at, newborn_next_hunt_at}` and
 * `keyword_folder_items.{newborn_last_hunted_at, newborn_next_hunt_at, newborn_empty_cycles}`
 * with 2-empty-cycle automatic relaxation to `30d` and `0 = Once` support.
 *
 * Zero imports from `run-queue.mjs` or `harvester.mjs` so the module DAG remains strictly acyclic.
 */

import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { computeNextNewbornRehuntAt, parseNullableNewbornCadenceDays } from './settings-schedule.mjs';

/**
 * Resolves the effective Newborn cadence (days) for a campaign folder (`0 | 7 | 10 | 14 | 30`).
 */
export async function resolveEffectiveFolderCadenceDays(db, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  folderId = null,
  explicitCadenceDays = undefined
} = {}) {
  if (explicitCadenceDays !== undefined && explicitCadenceDays !== null) {
    return Number(explicitCadenceDays);
  }
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const fid = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  if (!db || typeof db !== 'function') return 10;

  if (fid !== null) {
    const rows = await db`
      SELECT kf.newborn_cadence_days, ws.default_newborn_cadence_days
      FROM keyword_folders kf
      LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
      WHERE kf.id = ${fid} AND kf.workspace_id = ${wid}
      LIMIT 1;
    `;
    const r = rows?.[0];
    if (r) {
      if (r.newborn_cadence_days !== null && r.newborn_cadence_days !== undefined) return Number(r.newborn_cadence_days);
      if (r.default_newborn_cadence_days !== null && r.default_newborn_cadence_days !== undefined) return Number(r.default_newborn_cadence_days);
    }
    return 10;
  }

  const wsRows = await db`
    SELECT default_newborn_cadence_days
    FROM workspace_settings
    WHERE workspace_id = ${wid}
    LIMIT 1;
  `;
  const wsDefault = wsRows?.[0]?.default_newborn_cadence_days;
  return (wsDefault !== null && wsDefault !== undefined) ? Number(wsDefault) : 10;
}

/**
 * Initializes `newborn_next_hunt_at` on newly linked `keyword_folder_items` (and the parent folder
 * if it does not yet have a scheduled timestamp). Respects `0 = Once` (`NULL`).
 */
export async function initializeFolderKeywordNewbornScheduleTx(db, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  folderId,
  keywordIds = [],
  cadenceDays = undefined,
  nowMs = Date.now()
} = {}) {
  if (!db || typeof db !== 'function') return { updated_items: 0, next_hunt_at: null };
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const fid = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  if (!fid) return { updated_items: 0, next_hunt_at: null };

  const cleanKids = Array.from(new Set(
    (Array.isArray(keywordIds) ? keywordIds : [keywordIds])
      .map((id) => Number(id))
      .filter((n) => Number.isInteger(n) && n > 0)
  ));

  const effectiveDays = await resolveEffectiveFolderCadenceDays(db, {
    workspaceId: wid,
    folderId: fid,
    explicitCadenceDays: cadenceDays
  });
  const nextHuntIso = computeNextNewbornRehuntAt({
    cadenceDays: effectiveDays,
    emptyCycles: 0,
    fromDate: new Date(nowMs)
  });

  let updatedItems = 0;
  if (cleanKids.length > 0 && nextHuntIso !== null) {
    const res = await db`
      UPDATE keyword_folder_items
      SET newborn_next_hunt_at = COALESCE(newborn_next_hunt_at, ${nextHuntIso}::timestamptz)
      WHERE folder_id = ${fid}
        AND workspace_id = ${wid}
        AND keyword_id = ANY(${cleanKids}::int[])
        AND is_active = TRUE
        AND newborn_cadence_override_days IS DISTINCT FROM 0
      RETURNING keyword_id;
    `;
    updatedItems = Array.isArray(res) ? res.length : 0;
  }

  if (nextHuntIso !== null) {
    await db`
      UPDATE keyword_folders
      SET newborn_next_hunt_at = COALESCE(newborn_next_hunt_at, ${nextHuntIso}::timestamptz)
      WHERE id = ${fid}
        AND workspace_id = ${wid}
        AND newborn_crawl_enabled = TRUE;
    `;
  }

  return { updated_items: updatedItems, effective_cadence_days: effectiveDays, next_hunt_at: nextHuntIso };
}

/**
 * Recomputes folder & item `newborn_next_hunt_at` when a folder's `newborn_cadence_days`
 * or `newborn_crawl_enabled` setting changes.
 */
export async function syncFolderNewbornScheduleOnUpdate(db, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  folderId,
  newbornCrawlEnabled = true,
  newbornCadenceDays = null,
  nowMs = Date.now()
} = {}) {
  if (!db || typeof db !== 'function') return null;
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const fid = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  if (!fid) return null;

  if (newbornCrawlEnabled === false) {
    await db`
      UPDATE keyword_folders
      SET newborn_next_hunt_at = NULL, updated_at = NOW()
      WHERE id = ${fid} AND workspace_id = ${wid};
    `;
    await db`
      UPDATE keyword_folder_items
      SET newborn_next_hunt_at = NULL
      WHERE folder_id = ${fid} AND workspace_id = ${wid};
    `;
    return { next_hunt_at: null };
  }

  const effectiveDays = await resolveEffectiveFolderCadenceDays(db, {
    workspaceId: wid,
    folderId: fid,
    explicitCadenceDays: newbornCadenceDays !== null ? newbornCadenceDays : undefined
  });

  const items = await db`
    SELECT id, newborn_last_hunted_at, newborn_empty_cycles, newborn_cadence_override_days
    FROM keyword_folder_items
    WHERE folder_id = ${fid}
      AND workspace_id = ${wid}
      AND is_active = TRUE;
  `;

  let earliestNextMs = null;
  for (const item of (items || [])) {
    const itemBase = (item.newborn_cadence_override_days !== null && item.newborn_cadence_override_days !== undefined)
      ? Number(item.newborn_cadence_override_days)
      : effectiveDays;
    const anchorDate = item.newborn_last_hunted_at ? new Date(item.newborn_last_hunted_at) : new Date(nowMs);
    const nextIso = computeNextNewbornRehuntAt({
      cadenceDays: itemBase,
      emptyCycles: Number(item.newborn_empty_cycles || 0),
      fromDate: anchorDate
    });
    await db`
      UPDATE keyword_folder_items
      SET newborn_next_hunt_at = ${nextIso}::timestamptz
      WHERE id = ${item.id}
        AND workspace_id = ${wid};
    `;
    if (nextIso) {
      const ms = Date.parse(nextIso);
      if (Number.isFinite(ms) && (earliestNextMs === null || ms < earliestNextMs)) {
        earliestNextMs = ms;
      }
    }
  }

  const folderFallbackIso = computeNextNewbornRehuntAt({
    cadenceDays: effectiveDays,
    emptyCycles: 0,
    fromDate: new Date(nowMs)
  });
  const folderNextIso = earliestNextMs !== null ? new Date(earliestNextMs).toISOString() : folderFallbackIso;
  await db`
    UPDATE keyword_folders
    SET newborn_next_hunt_at = ${folderNextIso}::timestamptz
    WHERE id = ${fid} AND workspace_id = ${wid};
  `;
  return { effective_cadence_days: effectiveDays, next_hunt_at: folderNextIso };
}

/**
 * Advances Newborn periodic re-hunt cadence state after a completed discovery/rehunt run:
 * - Stamps `newborn_last_hunted_at = NOW()`
 * - Resets `newborn_empty_cycles = 0` when `netNewPinsCount > 0`, otherwise increments by 1
 * - Applies automatic 2-empty-cycle relaxation to `30d` via `computeNextNewbornRehuntAt`
 * - Sets `newborn_next_hunt_at = NULL` when cadence is `0` (Once)
 */
export async function advanceNewbornCadenceAfterRun(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  folderId = null,
  seedQueries = [],
  netNewPinsCount = 0,
  nowMs = Date.now()
} = {}) {
  if (!sql || typeof sql !== 'function') return { updated_items: 0, updated_folders: 0 };
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const fid = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  const cleanQueries = Array.from(new Set(
    (Array.isArray(seedQueries) ? seedQueries : [])
      .map((q) => String(q || '').trim().toLowerCase())
      .filter(Boolean)
  ));
  if (fid === null && cleanQueries.length === 0) {
    return { updated_items: 0, updated_folders: 0 };
  }

  const nowIso = new Date(nowMs).toISOString();
  const hasNetNew = Number(netNewPinsCount || 0) > 0;

  const targetItems = cleanQueries.length > 0
    ? await sql`
        SELECT
          kfi.id, kfi.folder_id, kfi.newborn_empty_cycles, kfi.newborn_cadence_override_days,
          kf.newborn_cadence_days, kf.newborn_crawl_enabled,
          ws.default_newborn_cadence_days
        FROM keyword_folder_items kfi
        JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
        JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
        LEFT JOIN workspace_settings ws ON ws.workspace_id = kfi.workspace_id
        WHERE kfi.workspace_id = ${wid}
          AND kfi.is_active = TRUE
          AND (${fid}::int IS NULL OR kfi.folder_id = ${fid})
          AND LOWER(tk.keyword) = ANY(${cleanQueries}::text[]);
      `
    : await sql`
        SELECT
          kfi.id, kfi.folder_id, kfi.newborn_empty_cycles, kfi.newborn_cadence_override_days,
          kf.newborn_cadence_days, kf.newborn_crawl_enabled,
          ws.default_newborn_cadence_days
        FROM keyword_folder_items kfi
        JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
        LEFT JOIN workspace_settings ws ON ws.workspace_id = kfi.workspace_id
        WHERE kfi.workspace_id = ${wid}
          AND kfi.folder_id = ${fid}
          AND kfi.is_active = TRUE;
      `;

  const touchedFolderIds = new Set();
  if (fid !== null) touchedFolderIds.add(fid);
  let updatedItems = 0;

  for (const row of (targetItems || [])) {
    const baseCadence = row.newborn_cadence_override_days
      ?? row.newborn_cadence_days
      ?? row.default_newborn_cadence_days
      ?? 10;
    const nextEmptyCycles = hasNetNew ? 0 : (Number(row.newborn_empty_cycles || 0) + 1);
    const nextHuntAt = row.newborn_crawl_enabled === false
      ? null
      : computeNextNewbornRehuntAt({
          cadenceDays: baseCadence,
          emptyCycles: nextEmptyCycles,
          fromDate: new Date(nowMs)
        });
    await sql`
      UPDATE keyword_folder_items
      SET
        newborn_last_hunted_at = ${nowIso}::timestamptz,
        newborn_empty_cycles = ${nextEmptyCycles},
        newborn_next_hunt_at = ${nextHuntAt}::timestamptz
      WHERE id = ${row.id}
        AND workspace_id = ${wid};
    `;
    updatedItems++;
    if (row.folder_id) touchedFolderIds.add(Number(row.folder_id));
  }

  let updatedFolders = 0;
  for (const targetFid of touchedFolderIds) {
    const [agg] = await sql`
      SELECT
        kf.newborn_crawl_enabled,
        kf.newborn_cadence_days,
        ws.default_newborn_cadence_days,
        MIN(kfi.newborn_next_hunt_at) AS min_next_hunt_at,
        COUNT(kfi.id)::int AS active_items_count
      FROM keyword_folders kf
      LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
      LEFT JOIN keyword_folder_items kfi
        ON kfi.folder_id = kf.id AND kfi.workspace_id = kf.workspace_id AND kfi.is_active = TRUE
      WHERE kf.id = ${targetFid} AND kf.workspace_id = ${wid}
      GROUP BY kf.id, kf.newborn_crawl_enabled, kf.newborn_cadence_days, ws.default_newborn_cadence_days;
    `;
    if (!agg) continue;

    let folderNextIso = null;
    if (agg.newborn_crawl_enabled !== false) {
      if (agg.min_next_hunt_at) {
        folderNextIso = new Date(agg.min_next_hunt_at).toISOString();
      } else if (Number(agg.active_items_count || 0) === 0) {
        const folderBase = agg.newborn_cadence_days ?? agg.default_newborn_cadence_days ?? 10;
        folderNextIso = computeNextNewbornRehuntAt({
          cadenceDays: folderBase,
          emptyCycles: hasNetNew ? 0 : 1,
          fromDate: new Date(nowMs)
        });
      }
    }

    await sql`
      UPDATE keyword_folders
      SET
        newborn_last_hunted_at = ${nowIso}::timestamptz,
        newborn_next_hunt_at = ${folderNextIso}::timestamptz,
        updated_at = NOW()
      WHERE id = ${targetFid} AND workspace_id = ${wid};
    `;
    updatedFolders++;
  }

  return {
    updated_items: updatedItems,
    updated_folders: updatedFolders,
    has_net_new_pins: hasNetNew
  };
}

/**
 * Sets or clears per-keyword `keyword_folder_items.newborn_cadence_override_days` (`0 | 7 | 10 | 14 | 30 | null`)
 * and recomputes affected item & folder `newborn_next_hunt_at` timestamps inside the caller's workspace.
 */
export async function updateKeywordNewbornCadenceOverride(db, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  keywordId,
  folderId = null,
  cadenceDays = null,
  nowMs = Date.now()
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const kid = Number.isInteger(Number(keywordId)) && Number(keywordId) > 0 ? Number(keywordId) : null;
  const fid = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  const parsed = parseNullableNewbornCadenceDays(cadenceDays, 'newborn_cadence_override_days');
  const nextOverride = parsed.provided ? parsed.value : null;
  if (!db || typeof db !== 'function' || !kid) {
    return { updated_items: 0, newborn_cadence_override_days: nextOverride };
  }

  const rows = await db`
    UPDATE keyword_folder_items kfi
    SET newborn_cadence_override_days = ${nextOverride}::smallint
    WHERE kfi.workspace_id = ${wid}
      AND kfi.keyword_id = ${kid}
      AND (${fid}::int IS NULL OR kfi.folder_id = ${fid})
    RETURNING kfi.id, kfi.folder_id, kfi.newborn_last_hunted_at, kfi.newborn_empty_cycles;
  `;

  const touchedFolders = new Set();
  const updatedRows = Array.isArray(rows) ? rows : [];
  for (const row of updatedRows) {
    const rowFid = Number(row.folder_id);
    if (Number.isInteger(rowFid) && rowFid > 0) touchedFolders.add(rowFid);
    const effectiveBase = nextOverride !== null
      ? nextOverride
      : await resolveEffectiveFolderCadenceDays(db, { workspaceId: wid, folderId: rowFid || null });
    const anchorDate = row.newborn_last_hunted_at ? new Date(row.newborn_last_hunted_at) : new Date(nowMs);
    const nextIso = computeNextNewbornRehuntAt({
      cadenceDays: effectiveBase,
      emptyCycles: Number(row.newborn_empty_cycles || 0),
      fromDate: anchorDate
    });
    await db`
      UPDATE keyword_folder_items
      SET newborn_next_hunt_at = ${nextIso}::timestamptz
      WHERE id = ${row.id}
        AND workspace_id = ${wid};
    `;
  }

  for (const targetFid of touchedFolders) {
    const [agg] = await db`
      SELECT
        kf.newborn_crawl_enabled,
        MIN(kfi.newborn_next_hunt_at) AS min_next_hunt_at
      FROM keyword_folders kf
      LEFT JOIN keyword_folder_items kfi
        ON kfi.folder_id = kf.id AND kfi.workspace_id = kf.workspace_id AND kfi.is_active = TRUE
      WHERE kf.id = ${targetFid} AND kf.workspace_id = ${wid}
      GROUP BY kf.id, kf.newborn_crawl_enabled;
    `;
    if (!agg) continue;
    const folderNextIso = agg.newborn_crawl_enabled !== false && agg.min_next_hunt_at
      ? new Date(agg.min_next_hunt_at).toISOString()
      : null;
    await db`
      UPDATE keyword_folders
      SET newborn_next_hunt_at = ${folderNextIso}::timestamptz, updated_at = NOW()
      WHERE id = ${targetFid} AND workspace_id = ${wid};
    `;
  }

  return { updated_items: updatedRows.length, newborn_cadence_override_days: nextOverride };
}

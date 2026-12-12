/**
 * src/modules/newborn/cadence-store.mjs
 *
 * Layer-4a Newborn Periodic Re-Hunt Cadence Persistence (`< 450 LOC`).
 * Manages `keyword_folders.{newborn_last_hunted_at, newborn_next_hunt_at}` and
 * `keyword_folder_items.{newborn_last_hunted_at, newborn_next_hunt_at, newborn_empty_cycles}`
 * with 2-empty-cycle automatic relaxation to `30d` and `0 = Once` support.
 * Zero imports from `run-queue.mjs` or `harvester.mjs` so the module DAG remains strictly acyclic.
 */

import { jsonbParam } from '../../db/client.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { computeNextNewbornRehuntAt, parseNullableNewbornCadenceDays } from './settings-schedule.mjs';

function sortItemScheduleRows(rows) {
  const deduped = new Map();
  for (const r of rows) {
    deduped.set(r.keyword_id > 0 ? `${r.folder_id}:${r.keyword_id}` : `id:${r.id}`, r);
  }
  return Array.from(deduped.values()).sort(
    (a, b) => (a.folder_id - b.folder_id) || (a.keyword_id - b.keyword_id) || (a.id - b.id)
  );
}

async function bulkUpdateItemNextHuntAt(db, wid, rawRows) {
  const sortedRows = sortItemScheduleRows(rawRows);
  if (sortedRows.length === 0) return 0;
  await db`
    WITH updates AS (
      SELECT r.id, r.folder_id, r.keyword_id, r.next_hunt_at::timestamptz AS next_hunt_at
      FROM jsonb_to_recordset(${jsonbParam(db, sortedRows)}) AS r(
        id bigint, folder_id int, keyword_id int, next_hunt_at text
      )
      ORDER BY r.folder_id ASC, r.keyword_id ASC, r.id ASC
    )
    UPDATE keyword_folder_items kfi
    SET newborn_next_hunt_at = u.next_hunt_at
    FROM updates u
    WHERE kfi.workspace_id = ${wid}
      AND ((u.keyword_id > 0 AND kfi.folder_id = u.folder_id AND kfi.keyword_id = u.keyword_id)
        OR (u.keyword_id <= 0 AND kfi.id = u.id))
      AND kfi.newborn_next_hunt_at IS DISTINCT FROM u.next_hunt_at;
  `;
  return sortedRows.length;
}

/**
 * Resolves the effective Newborn cadence (days) for a campaign folder (`0 | 7 | 10 | 14 | 30`).
 */
export async function resolveEffectiveFolderCadenceDays(db, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  folderId = null,
  explicitCadenceDays = undefined
} = {}) {
  if (explicitCadenceDays !== undefined && explicitCadenceDays !== null) return Number(explicitCadenceDays);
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
    SELECT default_newborn_cadence_days FROM workspace_settings WHERE workspace_id = ${wid} LIMIT 1;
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
    (Array.isArray(keywordIds) ? keywordIds : [keywordIds]).map(Number).filter((n) => Number.isInteger(n) && n > 0)
  )).sort((a, b) => a - b);

  const effectiveDays = await resolveEffectiveFolderCadenceDays(db, {
    workspaceId: wid, folderId: fid, explicitCadenceDays: cadenceDays
  });
  const nextHuntIso = computeNextNewbornRehuntAt({
    cadenceDays: effectiveDays, emptyCycles: 0, fromDate: new Date(nowMs)
  });

  let updatedItems = 0;
  if (cleanKids.length > 0 && nextHuntIso !== null) {
    const res = await db`
      UPDATE keyword_folder_items
      SET newborn_next_hunt_at = COALESCE(newborn_next_hunt_at, ${nextHuntIso}::timestamptz)
      WHERE folder_id = ${fid} AND workspace_id = ${wid}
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
      WHERE id = ${fid} AND workspace_id = ${wid} AND newborn_crawl_enabled = TRUE;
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
    await db`UPDATE keyword_folders SET newborn_next_hunt_at = NULL, updated_at = NOW() WHERE id = ${fid} AND workspace_id = ${wid};`;
    await db`UPDATE keyword_folder_items SET newborn_next_hunt_at = NULL WHERE folder_id = ${fid} AND workspace_id = ${wid};`;
    return { next_hunt_at: null };
  }

  const effectiveDays = await resolveEffectiveFolderCadenceDays(db, {
    workspaceId: wid, folderId: fid, explicitCadenceDays: newbornCadenceDays !== null ? newbornCadenceDays : undefined
  });

  const items = await db`
    SELECT id, folder_id, keyword_id, newborn_last_hunted_at, newborn_empty_cycles, newborn_cadence_override_days
    FROM keyword_folder_items
    WHERE folder_id = ${fid} AND workspace_id = ${wid} AND is_active = TRUE
    ORDER BY folder_id ASC, keyword_id ASC;
  `;

  let earliestNextMs = null;
  const rawUpdates = [];
  for (const item of (Array.isArray(items) ? items : [])) {
    const itemBase = (item.newborn_cadence_override_days !== null && item.newborn_cadence_override_days !== undefined)
      ? Number(item.newborn_cadence_override_days)
      : effectiveDays;
    const anchorDate = item.newborn_last_hunted_at ? new Date(item.newborn_last_hunted_at) : new Date(nowMs);
    const nextIso = computeNextNewbornRehuntAt({
      cadenceDays: itemBase, emptyCycles: Number(item.newborn_empty_cycles || 0), fromDate: anchorDate
    });
    rawUpdates.push({
      id: Number(item.id || 0),
      folder_id: Number(item.folder_id || fid),
      keyword_id: Number(item.keyword_id || 0),
      next_hunt_at: nextIso
    });
    if (nextIso) {
      const ms = Date.parse(nextIso);
      if (Number.isFinite(ms) && (earliestNextMs === null || ms < earliestNextMs)) earliestNextMs = ms;
    }
  }

  await bulkUpdateItemNextHuntAt(db, wid, rawUpdates);

  const folderFallbackIso = computeNextNewbornRehuntAt({
    cadenceDays: effectiveDays, emptyCycles: 0, fromDate: new Date(nowMs)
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
 * Advances Newborn periodic re-hunt cadence state after a completed discovery/rehunt run.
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
    (Array.isArray(seedQueries) ? seedQueries : []).map((q) => String(q || '').trim().toLowerCase()).filter(Boolean)
  ));
  if (fid === null && cleanQueries.length === 0) return { updated_items: 0, updated_folders: 0 };

  const nowIso = new Date(nowMs).toISOString();
  const hasNetNew = Number(netNewPinsCount || 0) > 0;

  const targetItems = cleanQueries.length > 0
    ? await sql`
        SELECT kfi.id, kfi.folder_id, kfi.keyword_id, kfi.newborn_empty_cycles, kfi.newborn_cadence_override_days,
               kf.newborn_cadence_days, kf.newborn_crawl_enabled, ws.default_newborn_cadence_days
        FROM keyword_folder_items kfi
        JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
        JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
        LEFT JOIN workspace_settings ws ON ws.workspace_id = kfi.workspace_id
        WHERE kfi.workspace_id = ${wid} AND kfi.is_active = TRUE
          AND (${fid}::int IS NULL OR kfi.folder_id = ${fid})
          AND LOWER(tk.keyword) = ANY(${cleanQueries}::text[])
        ORDER BY kfi.folder_id ASC, kfi.keyword_id ASC;
      `
    : await sql`
        SELECT kfi.id, kfi.folder_id, kfi.keyword_id, kfi.newborn_empty_cycles, kfi.newborn_cadence_override_days,
               kf.newborn_cadence_days, kf.newborn_crawl_enabled, ws.default_newborn_cadence_days
        FROM keyword_folder_items kfi
        JOIN keyword_folders kf ON kf.id = kfi.folder_id AND kf.workspace_id = kfi.workspace_id
        LEFT JOIN workspace_settings ws ON ws.workspace_id = kfi.workspace_id
        WHERE kfi.workspace_id = ${wid} AND kfi.folder_id = ${fid} AND kfi.is_active = TRUE
        ORDER BY kfi.folder_id ASC, kfi.keyword_id ASC;
      `;

  const touchedFolderIds = new Set();
  if (fid !== null) touchedFolderIds.add(fid);
  const rawItemUpdates = [];

  for (const row of (Array.isArray(targetItems) ? targetItems : [])) {
    const baseCadence = row.newborn_cadence_override_days ?? row.newborn_cadence_days ?? row.default_newborn_cadence_days ?? 10;
    const nextEmptyCycles = hasNetNew ? 0 : (Number(row.newborn_empty_cycles || 0) + 1);
    const nextHuntAt = row.newborn_crawl_enabled === false
      ? null
      : computeNextNewbornRehuntAt({ cadenceDays: baseCadence, emptyCycles: nextEmptyCycles, fromDate: new Date(nowMs) });
    const rowFid = Number(row.folder_id || fid || 0);
    rawItemUpdates.push({
      id: Number(row.id || 0),
      folder_id: rowFid,
      keyword_id: Number(row.keyword_id || 0),
      last_hunted_at: nowIso,
      empty_cycles: nextEmptyCycles,
      next_hunt_at: nextHuntAt
    });
    if (rowFid > 0) touchedFolderIds.add(rowFid);
  }

  const sortedItemRows = sortItemScheduleRows(rawItemUpdates);
  const updatedItems = sortedItemRows.length;
  if (updatedItems > 0) {
    await sql`
      WITH updates AS (
        SELECT r.id, r.folder_id, r.keyword_id,
               r.last_hunted_at::timestamptz AS last_hunted_at,
               r.empty_cycles, r.next_hunt_at::timestamptz AS next_hunt_at
        FROM jsonb_to_recordset(${jsonbParam(sql, sortedItemRows)}) AS r(
          id bigint, folder_id int, keyword_id int,
          last_hunted_at text, empty_cycles smallint, next_hunt_at text
        )
        ORDER BY r.folder_id ASC, r.keyword_id ASC, r.id ASC
      )
      UPDATE keyword_folder_items kfi
      SET newborn_last_hunted_at = u.last_hunted_at,
          newborn_empty_cycles = u.empty_cycles,
          newborn_next_hunt_at = u.next_hunt_at
      FROM updates u
      WHERE kfi.workspace_id = ${wid}
        AND ((u.keyword_id > 0 AND kfi.folder_id = u.folder_id AND kfi.keyword_id = u.keyword_id)
          OR (u.keyword_id <= 0 AND kfi.id = u.id));
    `;
  }

  const sortedFolderIds = Array.from(touchedFolderIds).filter((id) => Number.isInteger(id) && id > 0).sort((a, b) => a - b);
  let updatedFolders = 0;
  if (sortedFolderIds.length > 0) {
    const aggRows = await sql`
      SELECT kf.id AS folder_id, kf.newborn_crawl_enabled, kf.newborn_cadence_days,
             ws.default_newborn_cadence_days, MIN(kfi.newborn_next_hunt_at) AS min_next_hunt_at,
             COUNT(kfi.id)::int AS active_items_count
      FROM keyword_folders kf
      LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
      LEFT JOIN keyword_folder_items kfi
        ON kfi.folder_id = kf.id AND kfi.workspace_id = kf.workspace_id AND kfi.is_active = TRUE
      WHERE kf.id = ANY(${sortedFolderIds}::int[]) AND kf.workspace_id = ${wid}
      GROUP BY kf.id, kf.newborn_crawl_enabled, kf.newborn_cadence_days, ws.default_newborn_cadence_days
      ORDER BY kf.id ASC;
    `;

    const sortedFolderUpdates = [];
    for (const agg of (Array.isArray(aggRows) ? aggRows : [])) {
      const targetFid = Number(agg.folder_id || sortedFolderIds[0]);
      if (!Number.isInteger(targetFid) || targetFid <= 0) continue;
      let folderNextIso = null;
      if (agg.newborn_crawl_enabled !== false) {
        if (agg.min_next_hunt_at) {
          folderNextIso = new Date(agg.min_next_hunt_at).toISOString();
        } else if (Number(agg.active_items_count || 0) === 0) {
          const folderBase = agg.newborn_cadence_days ?? agg.default_newborn_cadence_days ?? 10;
          folderNextIso = computeNextNewbornRehuntAt({
            cadenceDays: folderBase, emptyCycles: hasNetNew ? 0 : 1, fromDate: new Date(nowMs)
          });
        }
      }
      sortedFolderUpdates.push({ folder_id: targetFid, last_hunted_at: nowIso, next_hunt_at: folderNextIso });
    }
    sortedFolderUpdates.sort((a, b) => a.folder_id - b.folder_id);

    if (sortedFolderUpdates.length > 0) {
      await sql`
        WITH folder_updates AS (
          SELECT r.folder_id, r.last_hunted_at::timestamptz AS last_hunted_at, r.next_hunt_at::timestamptz AS next_hunt_at
          FROM jsonb_to_recordset(${jsonbParam(sql, sortedFolderUpdates)}) AS r(
            folder_id int, last_hunted_at text, next_hunt_at text
          )
          ORDER BY r.folder_id ASC
        )
        UPDATE keyword_folders kf
        SET newborn_last_hunted_at = fu.last_hunted_at,
            newborn_next_hunt_at = fu.next_hunt_at,
            updated_at = NOW()
        FROM folder_updates fu
        WHERE kf.id = fu.folder_id AND kf.workspace_id = ${wid};
      `;
      updatedFolders = sortedFolderUpdates.length;
    }
  }

  return { updated_items: updatedItems, updated_folders: updatedFolders, has_net_new_pins: hasNetNew };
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
    WITH locked AS (
      SELECT kfi.id, kfi.folder_id, kfi.keyword_id
      FROM keyword_folder_items kfi
      WHERE kfi.workspace_id = ${wid} AND kfi.keyword_id = ${kid}
        AND (${fid}::int IS NULL OR kfi.folder_id = ${fid})
      ORDER BY kfi.folder_id ASC, kfi.keyword_id ASC
      FOR NO KEY UPDATE
    )
    UPDATE keyword_folder_items kfi
    SET newborn_cadence_override_days = ${nextOverride}::smallint
    FROM locked l
    WHERE kfi.id = l.id AND kfi.workspace_id = ${wid}
    RETURNING kfi.id, kfi.folder_id, kfi.keyword_id, kfi.newborn_last_hunted_at, kfi.newborn_empty_cycles;
  `;

  const updatedRows = Array.isArray(rows) ? rows : [];
  const sortedFolderIds = Array.from(new Set(
    updatedRows.map((r) => Number(r.folder_id)).filter((n) => Number.isInteger(n) && n > 0)
  )).sort((a, b) => a - b);

  const folderCadenceMap = new Map();
  if (nextOverride === null && sortedFolderIds.length > 0) {
    const folderRows = await db`
      SELECT kf.id AS folder_id, kf.newborn_cadence_days, ws.default_newborn_cadence_days
      FROM keyword_folders kf
      LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
      WHERE kf.id = ANY(${sortedFolderIds}::int[]) AND kf.workspace_id = ${wid}
      ORDER BY kf.id ASC;
    `;
    for (const fr of (Array.isArray(folderRows) ? folderRows : [])) {
      const fIdNum = Number(fr.folder_id);
      if (!Number.isInteger(fIdNum) || fIdNum <= 0) continue;
      const eff = fr.newborn_cadence_days !== null && fr.newborn_cadence_days !== undefined
        ? Number(fr.newborn_cadence_days)
        : (fr.default_newborn_cadence_days !== null && fr.default_newborn_cadence_days !== undefined
          ? Number(fr.default_newborn_cadence_days)
          : 10);
      folderCadenceMap.set(fIdNum, eff);
    }
  }

  const rawItemUpdates = updatedRows.map((row) => {
    const rowFid = Number(row.folder_id || fid || 0);
    const effectiveBase = nextOverride !== null ? nextOverride : (folderCadenceMap.get(rowFid) ?? 10);
    const anchorDate = row.newborn_last_hunted_at ? new Date(row.newborn_last_hunted_at) : new Date(nowMs);
    return {
      id: Number(row.id || 0),
      folder_id: rowFid,
      keyword_id: Number(row.keyword_id || kid),
      next_hunt_at: computeNextNewbornRehuntAt({
        cadenceDays: effectiveBase, emptyCycles: Number(row.newborn_empty_cycles || 0), fromDate: anchorDate
      })
    };
  });

  await bulkUpdateItemNextHuntAt(db, wid, rawItemUpdates);

  if (sortedFolderIds.length > 0) {
    const aggRows = await db`
      SELECT kf.id AS folder_id, kf.newborn_crawl_enabled, MIN(kfi.newborn_next_hunt_at) AS min_next_hunt_at
      FROM keyword_folders kf
      LEFT JOIN keyword_folder_items kfi
        ON kfi.folder_id = kf.id AND kfi.workspace_id = kf.workspace_id AND kfi.is_active = TRUE
      WHERE kf.id = ANY(${sortedFolderIds}::int[]) AND kf.workspace_id = ${wid}
      GROUP BY kf.id, kf.newborn_crawl_enabled
      ORDER BY kf.id ASC;
    `;
    const sortedFolderUpdates = [];
    for (const agg of (Array.isArray(aggRows) ? aggRows : [])) {
      const targetFid = Number(agg.folder_id || sortedFolderIds[0]);
      if (!Number.isInteger(targetFid) || targetFid <= 0) continue;
      sortedFolderUpdates.push({
        folder_id: targetFid,
        next_hunt_at: agg.newborn_crawl_enabled !== false && agg.min_next_hunt_at
          ? new Date(agg.min_next_hunt_at).toISOString()
          : null
      });
    }
    sortedFolderUpdates.sort((a, b) => a.folder_id - b.folder_id);

    if (sortedFolderUpdates.length > 0) {
      await db`
        WITH folder_updates AS (
          SELECT r.folder_id, r.next_hunt_at::timestamptz AS next_hunt_at
          FROM jsonb_to_recordset(${jsonbParam(db, sortedFolderUpdates)}) AS r(folder_id int, next_hunt_at text)
          ORDER BY r.folder_id ASC
        )
        UPDATE keyword_folders kf
        SET newborn_next_hunt_at = fu.next_hunt_at, updated_at = NOW()
        FROM folder_updates fu
        WHERE kf.id = fu.folder_id AND kf.workspace_id = ${wid};
      `;
    }
  }

  return { updated_items: updatedRows.length, newborn_cadence_override_days: nextOverride };
}

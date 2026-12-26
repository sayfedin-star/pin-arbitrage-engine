/**
 * src/modules/creators/tracked-pins-repo.mjs
 *
 * Strict L3 leaf repository for `public.workspace_creator_tracked_pins`.
 * Imports ONLY from `../../db/client.mjs`, `../../domain/normalizers.mjs`,
 * and L2 `../../core/pinterest/pin-metrics.mjs` (0 SCCs).
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { jsonbParam, runInTx } from '../../db/client.mjs';
import { normalizePinterestUsername, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { reapOrphanedCreatorsAfterUnlink } from '../workspaces/entity-lifecycle.mjs';
import { workspaceOwnsCreatorSql } from '../workspaces/ownership-sql.mjs';
import { assertPinAdmissibleInWorkspace } from '../workspaces/pin-admission-sql.mjs';
import { listCreatorTrackedPins } from './tracked-pins-repo-sql.mjs';

export { listCreatorTrackedPins };

const VALID_ENROLLMENT_SOURCES = new Set(['manual_filter', 'auto_serp', 'auto_newborn']);
const PIN_ID_RE = /^[0-9]{10,30}$/;
const SQL_BATCH_CHUNK_SIZE = 500;
const MAX_TRACKED_PIN_IDS = 500;

const resolveWorkspaceId = (raw) => parseStrictPositiveInt(raw) ?? 1;
const resolveOptionalPositiveInt = (raw) => parseStrictPositiveInt(raw);

function normalizeEnrollmentSource(raw, fallback = 'manual_filter') {
  const clean = toSafePrimitiveString(raw).trim().toLowerCase();
  if (VALID_ENROLLMENT_SOURCES.has(clean)) return clean;
  return fallback;
}

function normalizePinId(raw) {
  const clean = toSafePrimitiveString(raw).trim();
  return PIN_ID_RE.test(clean) ? clean : '';
}

function compareTextAsc(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Automatically enrolls discovered pins into `workspace_creator_tracked_pins`
 * whenever their creator/origin/pinner handle matches a known `competitor_profiles` row
 * (or an explicit `competitor_id` is supplied).
 *
 * Deduplicates `(workspaceId, competitorId, pinId)` and sorts deterministically
 * `ORDER BY cp.username ASC, r.pin_id ASC` to align FK `FOR KEY SHARE` locks and avoid `21000` / `40P01`.
 */
export async function autoEnrollCreatorTrackedPinsBatch(
  sqlOrTx,
  { workspaceId = 1, items = [], enrollmentSource = 'auto_serp', sourceFolderId = null } = {}
) {
  if (!sqlOrTx || !Array.isArray(items) || items.length === 0) {
    return { enrolled_count: 0 };
  }

  const wid = resolveWorkspaceId(workspaceId);
  const source = normalizeEnrollmentSource(enrollmentSource, 'auto_serp');
  const folderId = resolveOptionalPositiveInt(sourceFolderId);

  const normalizedItems = [];
  const handlesToResolve = new Set();

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const pinId = normalizePinId(item.pin_id ?? item.pinId ?? item.id);
    if (!pinId) continue;

    const explicitCompId = resolveOptionalPositiveInt(item.competitor_id ?? item.competitorId);
    const handles = [];
    for (const candidate of [
      item.creator_username,
      item.origin_creator_username,
      item.pinner_username
    ]) {
      const normalized = normalizePinterestUsername(candidate);
      if (normalized && !handles.includes(normalized)) {
        handles.push(normalized);
        handlesToResolve.add(normalized);
      }
    }

    if (explicitCompId || handles.length > 0) {
      normalizedItems.push({ pinId, explicitCompId, handles });
    }
  }

  if (normalizedItems.length === 0) {
    return { enrolled_count: 0 };
  }

  return await runInTx(sqlOrTx, async (tx) => {
    const handleToCompId = new Map();
    if (handlesToResolve.size > 0) {
      const handleList = [...handlesToResolve].sort(compareTextAsc);
      for (let offset = 0; offset < handleList.length; offset += SQL_BATCH_CHUNK_SIZE) {
        const batchHandles = handleList.slice(offset, offset + SQL_BATCH_CHUNK_SIZE);
        const compRows = await tx`
          SELECT cp.id, cp.username AS username_lower
          FROM public.competitor_profiles cp
          WHERE cp.username = ANY(${batchHandles}::text[])
            AND ${workspaceOwnsCreatorSql(tx, wid, 'cp')}
        `;
        for (const row of (compRows || [])) {
          const cid = resolveOptionalPositiveInt(row?.id);
          const uname = String(row?.username_lower || '').trim().toLowerCase();
          if (cid && uname) {
            handleToCompId.set(uname, cid);
          }
        }
      }
    }

    const dedupMap = new Map();
    for (const entry of normalizedItems) {
      const matchedCompIds = new Set();
      if (entry.explicitCompId) {
        matchedCompIds.add(entry.explicitCompId);
      }
      for (const h of entry.handles) {
        const cid = handleToCompId.get(h);
        if (cid) matchedCompIds.add(cid);
      }
      for (const cid of matchedCompIds) {
        const key = `${cid}:${entry.pinId}`;
        if (!dedupMap.has(key)) {
          dedupMap.set(key, { competitor_id: cid, pin_id: entry.pinId });
        }
      }
    }

    if (dedupMap.size === 0) {
      return { enrolled_count: 0 };
    }

    const sortedPairs = [...dedupMap.values()].sort((a, b) => {
      if (a.competitor_id !== b.competitor_id) return a.competitor_id - b.competitor_id;
      return compareTextAsc(a.pin_id, b.pin_id);
    });

    let enrolledCount = 0;
    for (let offset = 0; offset < sortedPairs.length; offset += SQL_BATCH_CHUNK_SIZE) {
      const batchPairs = sortedPairs.slice(offset, offset + SQL_BATCH_CHUNK_SIZE);
      const rows = await tx`
        INSERT INTO public.workspace_creator_tracked_pins (
          workspace_id,
          competitor_id,
          pin_id,
          enrollment_source,
          source_folder_id,
          is_active,
          enrolled_at,
          updated_at
        )
        SELECT
          ${wid}::integer,
          r.competitor_id,
          r.pin_id,
          ${source}::varchar(24),
          ${folderId}::integer,
          TRUE,
          NOW(),
          NOW()
        FROM jsonb_to_recordset(${jsonbParam(tx, batchPairs)}) AS r(
          competitor_id integer,
          pin_id text
        )
        JOIN public.competitor_profiles cp ON cp.id = r.competitor_id
        JOIN public.universal_master_pins ump ON ump.pin_id = r.pin_id
        WHERE ${workspaceOwnsCreatorSql(tx, wid, 'cp')}
        ORDER BY cp.username ASC, r.pin_id ASC
        ON CONFLICT (workspace_id, competitor_id, pin_id) DO UPDATE SET
          is_active = TRUE,
          enrollment_source = CASE
            WHEN public.workspace_creator_tracked_pins.enrollment_source = 'manual_filter'
            THEN 'manual_filter'
            ELSE EXCLUDED.enrollment_source
          END,
          source_folder_id = COALESCE(
            EXCLUDED.source_folder_id,
            public.workspace_creator_tracked_pins.source_folder_id
          ),
          updated_at = NOW()
        WHERE public.workspace_creator_tracked_pins.is_active IS DISTINCT FROM TRUE
          OR (
            CASE
              WHEN public.workspace_creator_tracked_pins.enrollment_source = 'manual_filter'
              THEN 'manual_filter'
              ELSE EXCLUDED.enrollment_source
            END
          ) IS DISTINCT FROM public.workspace_creator_tracked_pins.enrollment_source
          OR COALESCE(
            EXCLUDED.source_folder_id,
            public.workspace_creator_tracked_pins.source_folder_id
          ) IS DISTINCT FROM public.workspace_creator_tracked_pins.source_folder_id
        RETURNING competitor_id, pin_id
      `;
      enrolledCount += Array.isArray(rows) ? rows.length : 0;
    }

    return { enrolled_count: enrolledCount };
  });
}

/**
 * Enrolls explicit pin IDs for a specific competitor into `workspace_creator_tracked_pins`.
 * Sorts deterministically `ORDER BY pin_id ASC`.
 */
export async function enrollCreatorTrackedPinsByIds(
  sqlOrTx,
  { workspaceId = 1, competitorId, pinIds = [], enrollmentSource = 'manual_filter', sourceFolderId = null } = {}
) {
  if (!sqlOrTx) throw new Error('Database client (sql) is required.');
  const wid = resolveWorkspaceId(workspaceId);
  const cid = resolveOptionalPositiveInt(competitorId);
  if (!cid) {
    const err = new Error('Valid competitorId is required.');
    err.status = 400;
    throw err;
  }

  const source = normalizeEnrollmentSource(enrollmentSource, 'manual_filter');
  const folderId = resolveOptionalPositiveInt(sourceFolderId);

  if (Array.isArray(pinIds) && pinIds.length > MAX_TRACKED_PIN_IDS) {
    const err = new Error(`At most ${MAX_TRACKED_PIN_IDS} pin_ids may be enrolled per request.`);
    err.status = 400;
    err.statusCode = 400;
    throw err;
  }

  const uniquePinIds = [...new Set(
    (Array.isArray(pinIds) ? pinIds : [])
      .map((id) => normalizePinId(id))
      .filter(Boolean)
  )].sort(compareTextAsc);

  if (uniquePinIds.length === 0) {
    return { enrolled_count: 0, pin_ids: [] };
  }

  return await runInTx(sqlOrTx, async (tx) => {
    const { admissiblePinIds } = await assertPinAdmissibleInWorkspace(tx, uniquePinIds, wid, {
      competitorId: cid,
      requireCreatorLink: true,
      throwOnMissing: true
    });
    if (admissiblePinIds.length === 0) {
      return { enrolled_count: 0, pin_ids: [] };
    }
    const payload = admissiblePinIds.map((pin_id) => ({ pin_id }));
    const enrolledIdsSet = new Set();
    for (let offset = 0; offset < payload.length; offset += SQL_BATCH_CHUNK_SIZE) {
      const batchPayload = payload.slice(offset, offset + SQL_BATCH_CHUNK_SIZE);
      const rows = await tx`
        INSERT INTO public.workspace_creator_tracked_pins (
          workspace_id,
          competitor_id,
          pin_id,
          enrollment_source,
          source_folder_id,
          is_active,
          enrolled_at,
          updated_at
        )
        SELECT
          ${wid}::integer,
          ${cid}::integer,
          r.pin_id,
          ${source}::varchar(24),
          ${folderId}::integer,
          TRUE,
          NOW(),
          NOW()
        FROM jsonb_to_recordset(${jsonbParam(tx, batchPayload)}) AS r(pin_id text)
        JOIN public.competitor_profiles cp ON cp.id = ${cid}::integer
        JOIN public.universal_master_pins ump ON ump.pin_id = r.pin_id
        WHERE ${workspaceOwnsCreatorSql(tx, wid, 'cp')}
        ORDER BY r.pin_id ASC
        ON CONFLICT (workspace_id, competitor_id, pin_id) DO UPDATE SET
          is_active = TRUE,
          enrollment_source = EXCLUDED.enrollment_source,
          source_folder_id = COALESCE(
            EXCLUDED.source_folder_id,
            public.workspace_creator_tracked_pins.source_folder_id
          ),
          updated_at = NOW()
        WHERE public.workspace_creator_tracked_pins.is_active IS DISTINCT FROM TRUE
          OR EXCLUDED.enrollment_source IS DISTINCT FROM public.workspace_creator_tracked_pins.enrollment_source
          OR COALESCE(
            EXCLUDED.source_folder_id,
            public.workspace_creator_tracked_pins.source_folder_id
          ) IS DISTINCT FROM public.workspace_creator_tracked_pins.source_folder_id
        RETURNING pin_id
      `;
      for (const row of (Array.isArray(rows) ? rows : [])) {
        const pid = String(row?.pin_id || '');
        if (pid) enrolledIdsSet.add(pid);
      }
    }

    const enrolledIds = [...enrolledIdsSet].sort(compareTextAsc);

    return {
      enrolled_count: enrolledIds.length,
      pin_ids: enrolledIds
    };
  });
}

/**
 * Removes tracked creator pins by IDs or clears all tracked pins for a competitor in a workspace.
 */
export async function removeCreatorTrackedPins(
  sqlOrTx,
  { workspaceId = 1, competitorId = null, pinIds = [], allForCompetitor = false } = {}
) {
  if (!sqlOrTx) throw new Error('Database client (sql) is required.');
  const wid = resolveWorkspaceId(workspaceId);
  const cid = resolveOptionalPositiveInt(competitorId);

  if (allForCompetitor) {
    if (!cid) {
      const err = new Error('competitorId is required when allForCompetitor is true.');
      err.status = 400;
      throw err;
    }
    const rows = await runInTx(sqlOrTx, async (tx) => {
      const deleted = await tx`
        DELETE FROM public.workspace_creator_tracked_pins
        WHERE workspace_id = ${wid}
          AND competitor_id = ${cid}
        RETURNING pin_id, competitor_id
      `;
      const removedCompIds = [...new Set(
        (deleted || []).map((r) => Number(r?.competitor_id ?? cid)).filter((n) => Number.isInteger(n) && n > 0)
      )];
      if (removedCompIds.length > 0) {
        await reapOrphanedCreatorsAfterUnlink(tx, removedCompIds, wid);
      }
      return deleted;
    });
    return { removed_count: Array.isArray(rows) ? rows.length : 0 };
  }

  if (Array.isArray(pinIds) && pinIds.length > MAX_TRACKED_PIN_IDS) {
    const err = new Error(`At most ${MAX_TRACKED_PIN_IDS} pin_ids may be removed per request.`);
    err.status = 400;
    err.statusCode = 400;
    throw err;
  }

  const cleanPinIds = [...new Set(
    (Array.isArray(pinIds) ? pinIds : [])
      .map((id) => normalizePinId(id))
      .filter(Boolean)
  )].sort(compareTextAsc);

  if (cleanPinIds.length === 0) {
    return { removed_count: 0 };
  }

  const rows = await runInTx(sqlOrTx, async (tx) => {
    const deleted = [];
    for (let offset = 0; offset < cleanPinIds.length; offset += SQL_BATCH_CHUNK_SIZE) {
      const batchPinIds = cleanPinIds.slice(offset, offset + SQL_BATCH_CHUNK_SIZE);
      const batchDeleted = cid
        ? await tx`
            DELETE FROM public.workspace_creator_tracked_pins
            WHERE workspace_id = ${wid}
              AND competitor_id = ${cid}
              AND pin_id = ANY(${batchPinIds}::text[])
            RETURNING pin_id, competitor_id
          `
        : await tx`
            DELETE FROM public.workspace_creator_tracked_pins
            WHERE workspace_id = ${wid}
              AND pin_id = ANY(${batchPinIds}::text[])
            RETURNING pin_id, competitor_id
          `;
      if (Array.isArray(batchDeleted) && batchDeleted.length > 0) deleted.push(...batchDeleted);
    }
    const removedCompIds = [...new Set(
      deleted.map((r) => Number(r?.competitor_id ?? cid)).filter((n) => Number.isInteger(n) && n > 0)
    )];
    if (removedCompIds.length > 0) {
      await reapOrphanedCreatorsAfterUnlink(tx, removedCompIds, wid);
    }
    return deleted;
  });

  return { removed_count: Array.isArray(rows) ? rows.length : 0 };
}

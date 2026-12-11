/**
 * src/modules/creators/tracked-pins-repo.mjs
 *
 * Strict L3 leaf repository for `public.workspace_creator_tracked_pins`.
 * Imports ONLY from `../../db/client.mjs`, `../../domain/normalizers.mjs`,
 * and L2 `../../core/pinterest/pin-metrics.mjs` (0 SCCs).
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { jsonbParam, runInTx } from '../../db/client.mjs';
import { decodeHtmlEntities, normalizePinterestUsername, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { reapOrphanedCreatorsAfterUnlink } from '../workspaces/entity-lifecycle.mjs';
import { workspaceOwnsCreatorSql } from '../workspaces/ownership-sql.mjs';
import { assertPinAdmissibleInWorkspace } from '../workspaces/pin-admission-sql.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';

const VALID_ENROLLMENT_SOURCES = new Set(['manual_filter', 'auto_serp', 'auto_newborn']);
const PIN_ID_RE = /^[0-9]{10,30}$/;

const sanitizeTrackedImageUrl = (raw) => sanitizeHttpUrl(toSafePrimitiveString(raw), { allowRelative: false }) || null;
const sanitizeTrackedDestUrl = (raw) => {
  const s = toSafePrimitiveString(raw).trim();
  return (s.startsWith('/') && !s.startsWith('//')) ? null : (sanitizeDestinationUrl(s) || null);
};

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
 * `ORDER BY competitor_id ASC, pin_id ASC` to avoid PostgreSQL `21000` / `40P01`.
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
      const compRows = await tx`
        SELECT cp.id, LOWER(cp.username::text) AS username_lower
        FROM public.competitor_profiles cp
        WHERE LOWER(cp.username::text) = ANY(${handleList}::text[])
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
      FROM jsonb_to_recordset(${jsonbParam(tx, sortedPairs)}) AS r(
        competitor_id integer,
        pin_id text
      )
      JOIN public.competitor_profiles cp ON cp.id = r.competitor_id
      JOIN public.universal_master_pins ump ON ump.pin_id = r.pin_id
      WHERE ${workspaceOwnsCreatorSql(tx, wid, 'cp')}
      ORDER BY r.competitor_id ASC, r.pin_id ASC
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
      RETURNING competitor_id, pin_id
    `;

    return { enrolled_count: Array.isArray(rows) ? rows.length : 0 };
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
      FROM jsonb_to_recordset(${jsonbParam(tx, payload)}) AS r(pin_id text)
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
      RETURNING pin_id
    `;

    const enrolledIds = Array.isArray(rows)
      ? rows.map((row) => String(row.pin_id || '')).filter(Boolean).sort(compareTextAsc)
      : [];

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

  const cleanPinIds = [...new Set(
    (Array.isArray(pinIds) ? pinIds : [])
      .map((id) => normalizePinId(id))
      .filter(Boolean)
  )].sort(compareTextAsc);

  if (cleanPinIds.length === 0) {
    return { removed_count: 0 };
  }

  const rows = await runInTx(sqlOrTx, async (tx) => {
    const deleted = cid
      ? await tx`
          DELETE FROM public.workspace_creator_tracked_pins
          WHERE workspace_id = ${wid}
            AND competitor_id = ${cid}
            AND pin_id = ANY(${cleanPinIds}::text[])
          RETURNING pin_id, competitor_id
        `
      : await tx`
          DELETE FROM public.workspace_creator_tracked_pins
          WHERE workspace_id = ${wid}
            AND pin_id = ANY(${cleanPinIds}::text[])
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

/**
 * Lists active tracked creator pins for a workspace (and optional competitor) with decoded metadata.
 */
export async function listCreatorTrackedPins(
  sql,
  { workspaceId = 1, competitorId = null, sourceFolderId = null, limit = 100, offset = 0 } = {}
) {
  if (!sql) throw new Error('Database client (sql) is required.');
  const wid = resolveWorkspaceId(workspaceId);
  const cid = resolveOptionalPositiveInt(competitorId);
  const fid = resolveOptionalPositiveInt(sourceFolderId);
  const parsedLimit = Number(limit);
  const safeLimit = Number.isFinite(parsedLimit) ? Math.min(500, Math.max(1, Math.floor(parsedLimit))) : 100;
  const parsedOffset = Number(offset);
  const safeOffset = Number.isFinite(parsedOffset) ? Math.max(0, Math.floor(parsedOffset)) : 0;

  const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: 'tracked_scope',
    pinIdColumn: 'pin_id',
    anchorCteName: 'ws_pin_anchors'
  });
  const velocityLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'ump.pin_id',
    umpAlias: 'ump',
    anchorDateCol: 'pa.anchor_date',
    lateralAlias: 'ws_vel'
  });

  const [countRows, rows] = await Promise.all([
    sql`
      SELECT COUNT(*)::int AS total
      FROM public.workspace_creator_tracked_pins
      WHERE workspace_id = ${wid}
        AND (${cid}::int IS NULL OR competitor_id = ${cid})
        AND (${fid}::int IS NULL OR source_folder_id = ${fid})
        AND is_active = TRUE
    `,
    sql`
      WITH tracked_scope AS MATERIALIZED (
        SELECT
          t.workspace_id, t.competitor_id, t.pin_id, t.enrollment_source,
          t.source_folder_id, t.is_active, t.enrolled_at, t.updated_at
        FROM public.workspace_creator_tracked_pins t
        WHERE t.workspace_id = ${wid}
          AND (${cid}::int IS NULL OR t.competitor_id = ${cid})
          AND (${fid}::int IS NULL OR t.source_folder_id = ${fid})
          AND t.is_active = TRUE
      ),
      ${anchorsCteSql},
      paged_tracked AS (
        SELECT
          t.workspace_id, t.competitor_id, t.pin_id, t.enrollment_source,
          t.source_folder_id, t.is_active, t.enrolled_at, t.updated_at,
          pa.anchor_date,
          cp.username, cp.display_name AS creator_display_name,
          ump.title, ump.description, ump.image_url, ump.destination_url,
          ump.domain, ump.clean_domain, ump.is_linkless, ump.board_id, ump.board_name,
          ump.save_count, ump.repin_count, ump.comment_count, ump.share_count,
          ws_vel.daily_save_velocity AS daily_save_velocity,
          ws_vel.delta_saves_24h AS delta_saves_24h,
          ws_vel.delta_repins_24h AS delta_repins_24h,
          ump.gains_7d AS raw_gains_7d,
          ump.created_at_pinterest, ump.last_scraped_at,
          ump.is_hydrated, ump.is_video, ump.is_product
        FROM tracked_scope t
        JOIN public.competitor_profiles cp ON cp.id = t.competitor_id
        JOIN public.universal_master_pins ump ON ump.pin_id = t.pin_id
        LEFT JOIN ws_pin_anchors pa ON pa.pin_id = t.pin_id
        ${velocityLateralSql}
        ORDER BY ws_vel.daily_save_velocity DESC NULLS LAST, t.enrolled_at DESC, t.pin_id ASC
        LIMIT ${safeLimit}
        OFFSET ${safeOffset}
      )
      SELECT
        pt.workspace_id, pt.competitor_id, pt.pin_id, pt.enrollment_source,
        pt.source_folder_id, pt.is_active, pt.enrolled_at, pt.updated_at,
        pt.username, pt.creator_display_name,
        pt.title, pt.description, pt.image_url, pt.destination_url,
        pt.domain, pt.clean_domain, pt.is_linkless, pt.board_id, pt.board_name,
        pt.save_count, pt.repin_count, pt.comment_count, pt.share_count,
        pt.daily_save_velocity, pt.delta_saves_24h, pt.delta_repins_24h,
        CASE WHEN COALESCE(ws_span.elapsed_days, 0) >= 7 THEN pt.raw_gains_7d ELSE NULL END AS gains_7d,
        pt.created_at_pinterest, pt.last_scraped_at,
        pt.is_hydrated, pt.is_video, pt.is_product
      FROM paged_tracked pt
      LEFT JOIN LATERAL (
        SELECT COALESCE(MAX(pdm.recorded_date) - MIN(pdm.recorded_date), 0)::int AS elapsed_days
        FROM pins_daily_metrics pdm
        WHERE pt.anchor_date IS NOT NULL
          AND pt.anchor_date < (NOW() AT TIME ZONE 'UTC')::date
          AND pdm.pin_id = pt.pin_id
          AND pdm.recorded_date >= pt.anchor_date
          AND pdm.save_count IS NOT NULL
      ) ws_span ON TRUE
      ORDER BY pt.daily_save_velocity DESC NULLS LAST, pt.enrolled_at DESC, pt.pin_id ASC
    `
  ]);

  const total = Number(countRows?.[0]?.total ?? 0);
  const items = (rows || []).map((row) => ({
    ...row,
    creator_display_name: row.creator_display_name ? decodeHtmlEntities(row.creator_display_name) : null,
    title: row.title ? decodeHtmlEntities(row.title) : null,
    description: row.description ? decodeHtmlEntities(row.description) : null,
    board_name: row.board_name ? decodeHtmlEntities(row.board_name) : null,
    image_url: sanitizeTrackedImageUrl(row.image_url),
    destination_url: sanitizeTrackedDestUrl(row.destination_url),
    save_count: row.save_count !== null && row.save_count !== undefined && row.save_count !== '' && Number.isFinite(Number(row.save_count)) ? Number(row.save_count) : null,
    repin_count: row.repin_count !== null && row.repin_count !== undefined && row.repin_count !== '' && Number.isFinite(Number(row.repin_count)) ? Number(row.repin_count) : null,
    daily_save_velocity: row.daily_save_velocity !== null && row.daily_save_velocity !== undefined && row.daily_save_velocity !== '' && Number.isFinite(Number(row.daily_save_velocity)) ? Number(row.daily_save_velocity) : null,
    delta_saves_24h: row.delta_saves_24h !== null && row.delta_saves_24h !== undefined && row.delta_saves_24h !== '' && Number.isFinite(Number(row.delta_saves_24h)) ? Number(row.delta_saves_24h) : null,
    delta_repins_24h: row.delta_repins_24h !== null && row.delta_repins_24h !== undefined && row.delta_repins_24h !== '' && Number.isFinite(Number(row.delta_repins_24h)) ? Number(row.delta_repins_24h) : null,
    gains_7d: row.gains_7d !== null && row.gains_7d !== undefined && row.gains_7d !== '' && Number.isFinite(Number(row.gains_7d)) ? Number(row.gains_7d) : null
  }));

  return {
    items,
    total,
    limit: safeLimit,
    offset: safeOffset,
    page: Math.floor(safeOffset / safeLimit) + 1,
    total_pages: Math.max(1, Math.ceil(total / safeLimit))
  };
}

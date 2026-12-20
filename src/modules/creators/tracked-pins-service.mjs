/**
 * src/modules/creators/tracked-pins-service.mjs
 *
 * Layer 2 — Account Studio Tracked Pins service backing:
 * - GET /api/creators/tracked-pins
 * - POST /api/creators/tracked-pins/bulk (`mode: 'ids'` AND `mode: 'filter'`)
 * - DELETE /api/creators/tracked-pins
 */

import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { runInTx } from '../../db/client.mjs';
import { escapeSqlWildcards } from '../../utils.mjs';
import { normalizePinterestUsername, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { resolveLocalCompetitorId } from './competitors-crud.mjs';
import { workspaceOwnsCreatorSql } from '../workspaces/ownership-sql.mjs';
import { buildCreatorPinVelocityGateCtesSql, creatorHasFullSweepModeSql } from './creator-velocity-anchor-sql.mjs';
import {
  CREATOR_PLACEHOLDER_HANDLES,
  resolveCreatorVerifiedDomainsFromDb
} from './creator-verified-domains-sql.mjs';
import {
  enrollCreatorTrackedPinsByIds,
  removeCreatorTrackedPins,
  listCreatorTrackedPins
} from './tracked-pins-repo.mjs';
import { handleQuickPeekPinTrack } from './quick-peek-track.mjs';

const VALID_ENROLLMENT_SOURCES = new Set(['manual_filter', 'auto_serp', 'auto_newborn']);

function parseOptionalNumber(raw, { min = -Infinity, max = Infinity, integer = false } = {}) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'number' && typeof raw !== 'string') return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const val = integer ? Math.floor(n) : n;
  return Math.min(max, Math.max(min, val));
}

const parseWorkspaceId = (raw) => parseStrictPositiveInt(raw) ?? 1;

function normalizeLinkState(raw) {
  const clean = toSafePrimitiveString(raw || 'all').trim().toLowerCase();
  if (clean === 'linked' || clean === 'linkless') return clean;
  return 'all';
}

async function resolveCreatorTarget(sql, { competitorId = null, username = '' } = {}) {
  const rawCid = toSafePrimitiveString(competitorId).trim();
  const hasNumericId = /^\d+$/.test(rawCid);
  const cleanUser = normalizePinterestUsername(toSafePrimitiveString(username) || (!hasNumericId ? rawCid : ''));
  const lookupArg = hasNumericId ? parseInt(rawCid, 10) : cleanUser;
  const resolvedId = await resolveLocalCompetitorId(sql, lookupArg, {
    expectedUsername: cleanUser,
    throwOnError: true
  });
  if (!resolvedId) {
    return { competitorId: null, username: '' };
  }
  const [row] = await sql`SELECT username, website_url, metadata FROM public.competitor_profiles WHERE id = ${resolvedId} LIMIT 1;`;
  const resolvedUser = normalizePinterestUsername(row?.username || cleanUser);
  return {
    competitorId: Number(resolvedId),
    username: resolvedUser,
    websiteUrl: row?.website_url || '',
    metadata: row?.metadata || {}
  };
}

/**
 * Lists active tracked pins for a creator (or whole workspace when no creator filter is passed).
 */
export async function getTrackedPinsForCreator(
  sql,
  {
    workspaceId = 1,
    competitorId = null,
    username = '',
    sourceFolderId = null,
    enrollmentFilter = 'all',
    q = '',
    sort = 'velocity_desc',
    limit = 10,
    offset = 0
  } = {}
) {
  const wid = parseWorkspaceId(workspaceId);
  const folderId = parseOptionalNumber(sourceFolderId, { min: 1, integer: true });
  let targetCompId = null;
  if (competitorId !== null && competitorId !== undefined && toSafePrimitiveString(competitorId).trim() !== '' || toSafePrimitiveString(username).trim() !== '') {
    const resolved = await resolveCreatorTarget(sql, { competitorId, username });
    if (!resolved.competitorId) {
      return { items: [], total: 0, limit: Math.min(100, Math.max(1, Number(limit) || 10)), offset: Number(offset) || 0, page: 1, total_pages: 1 };
    }
    targetCompId = resolved.competitorId;
  }
  return await listCreatorTrackedPins(sql, {
    workspaceId: wid,
    competitorId: targetCompId,
    sourceFolderId: folderId,
    enrollmentFilter,
    q,
    sort,
    limit,
    offset
  });
}

/**
 * Bulk-enrolls creator pins into `public.workspace_creator_tracked_pins` via either:
 * - `mode: 'ids'` (explicit pin_id list sorted `ORDER BY pin_id ASC`)
 * - `mode: 'filter'` (single server-side `INSERT ... SELECT ... ORDER BY pin_id ASC ON CONFLICT DO UPDATE`)
 */
export async function bulkEnrollTrackedPins(
  sql,
  {
    workspaceId = 1,
    competitorId = null,
    username = '',
    mode = 'ids',
    pinId = '',
    pinIds = [],
    action = 'enroll',
    filters = {},
    includeCurators = false,
    scope = '',
    enrollmentSource = 'manual_filter',
    sourceFolderId = null,
    fetchPinsBatchFromPidgetsFn = undefined
  } = {}
) {
  if (!sql) throw new Error('Database client (sql) is required.');
  const wid = parseWorkspaceId(workspaceId);
  if (mode !== undefined && mode !== null && typeof mode !== 'string') {
    const err = new Error('mode must be "ids", "filter", or "quick_peek_pin".');
    err.status = 400;
    throw err;
  }
  const cleanMode = toSafePrimitiveString(mode || 'ids').trim().toLowerCase();
  if (cleanMode !== 'ids' && cleanMode !== 'filter' && cleanMode !== 'quick_peek_pin') {
    const err = new Error('mode must be "ids", "filter", or "quick_peek_pin".');
    err.status = 400;
    throw err;
  }

  const target = await resolveCreatorTarget(sql, { competitorId, username });
  if (!target.competitorId) {
    const err = new Error('Valid competitorId or username is required.');
    err.status = 404;
    throw err;
  }

  const cleanSource = toSafePrimitiveString(enrollmentSource).trim().toLowerCase();
  const source = VALID_ENROLLMENT_SOURCES.has(cleanSource) ? cleanSource : 'manual_filter';
  const folderId = parseOptionalNumber(sourceFolderId, { min: 1, integer: true });

  if (cleanMode === 'quick_peek_pin') {
    const resolvedPinId = toSafePrimitiveString(pinId || (Array.isArray(pinIds) ? pinIds[0] : '')).trim();
    return await handleQuickPeekPinTrack(sql, {
      workspaceId: wid,
      competitorId: target.competitorId,
      pinId: resolvedPinId,
      action,
      sourceFolderId: folderId,
      ...(typeof fetchPinsBatchFromPidgetsFn === 'function' ? { fetchPinsBatchFromPidgetsFn } : {})
    });
  }

  if (cleanMode === 'ids') {
    if (Array.isArray(pinIds) && pinIds.some((p) => typeof p !== 'string' && typeof p !== 'number')) {
      const err = new Error('Valid pin_ids are required.');
      err.status = 400;
      throw err;
    }
    const res = await enrollCreatorTrackedPinsByIds(sql, {
      workspaceId: wid,
      competitorId: target.competitorId,
      pinIds,
      enrollmentSource: source,
      sourceFolderId: folderId
    });
    return {
      mode: 'ids',
      competitor_id: target.competitorId,
      enrolled_count: res.enrolled_count,
      pin_ids: res.pin_ids
    };
  }

  // Server-side `mode: 'filter'` single INSERT ... SELECT ... ORDER BY pin_id ASC ON CONFLICT DO UPDATE
  const f = (filters && typeof filters === 'object') ? filters : {};
  const minAgeDays = parseOptionalNumber(f.min_age_days, { min: 0, max: 36500, integer: true });
  const maxAgeDays = parseOptionalNumber(f.max_age_days, { min: 0, max: 36500, integer: true });
  const minSaves = parseOptionalNumber(f.min_saves, { min: 0, integer: true });
  const maxSaves = parseOptionalNumber(f.max_saves, { min: 0, integer: true });
  const minRepins = parseOptionalNumber(f.min_repins, { min: 0, integer: true });
  const maxRepins = parseOptionalNumber(f.max_repins, { min: 0, integer: true });
  const minVelocity24h = parseOptionalNumber(f.min_velocity_24h ?? f.min_velocity, { min: 0 });
  const boardId = toSafePrimitiveString(f.board_id).trim() || null;
  const rawBoardName = toSafePrimitiveString(f.board ?? f.board_name).trim();
  const boardNameLower = rawBoardName ? rawBoardName.toLowerCase() : null;
  const rawBoardSlug = boardNameLower ? boardNameLower.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') : null;
  const boardSlug = rawBoardSlug || null;
  const linkState = normalizeLinkState(f.link_state ?? f.link_filter);
  const rawQuery = toSafePrimitiveString(f.q ?? f.search).trim();
  const searchPattern = rawQuery ? `%${escapeSqlWildcards(rawQuery.toLowerCase())}%` : null;
  const normCreator = target.username;
  const cleanScope = toSafePrimitiveString(scope || f.scope).trim().toLowerCase();
  const wantCurators = Boolean(
    includeCurators === true || includeCurators === 'true'
    || f.include_curators === true || f.include_curators === 'true'
    || cleanScope === 'ecosystem' || cleanScope === 'all'
  );
  let safeVerifiedDomains = [];
  let safeBrandAliases = [];
  if (wantCurators) {
    const verifiedInfo = await resolveCreatorVerifiedDomainsFromDb(sql, {
      compId: target.competitorId,
      username: normCreator,
      websiteUrl: target.websiteUrl || '',
      metadata: target.metadata || {},
      wid,
      effectiveFullSweep: true
    });
    safeVerifiedDomains = Array.isArray(verifiedInfo?.verifiedDomains) ? verifiedInfo.verifiedDomains : [];
    safeBrandAliases = Array.isArray(verifiedInfo?.brandPreviewAliases) ? verifiedInfo.brandPreviewAliases : [];
  }
  const matchCuratorsOnDomains = wantCurators && safeVerifiedDomains.length > 0;

  const rows = await runInTx(sql, async (tx) => {
    const velocityGateCtesSql = buildCreatorPinVelocityGateCtesSql(tx, { wid, pinIdsCteName: 'candidate_pins' });
    return tx`
    WITH target_creator AS (
      SELECT cp.id, cp.username, ${creatorHasFullSweepModeSql(tx, wid, 'cp')} AS has_full_sweep
      FROM public.competitor_profiles cp
      WHERE cp.id = ${target.competitorId}::integer
        AND ${workspaceOwnsCreatorSql(tx, wid, 'cp')}
      LIMIT 1
    ),
    candidate_pins AS MATERIALIZED (
      SELECT DISTINCT
        ump.pin_id,
        CASE
          WHEN ump.save_count >= 10000001
            OR (ump.save_count IS NOT NULL AND (ump.save_count - COALESCE(ump.delta_saves_24h, ROUND(ump.daily_save_velocity::numeric)::bigint, 0)) >= 10000001)
            THEN 0::bigint
          ELSE ump.delta_saves_24h
        END AS delta_saves_24h,
        CASE
          WHEN ump.save_count >= 10000001
            OR (ump.save_count IS NOT NULL AND (ump.save_count - COALESCE(ump.delta_saves_24h, ROUND(ump.daily_save_velocity::numeric)::bigint, 0)) >= 10000001)
            THEN 0::double precision
          ELSE ump.daily_save_velocity
        END AS daily_save_velocity
      FROM target_creator tc
      JOIN public.universal_master_pins ump ON ump.pin_id ~ '^[0-9]{10,30}$'
      LEFT JOIN public.competitor_board_pins cbp
        ON tc.has_full_sweep = TRUE
       AND cbp.pin_id = ump.pin_id
       AND cbp.competitor_id = tc.id
      LEFT JOIN public.competitor_boards cb
        ON tc.has_full_sweep = TRUE
       AND cb.competitor_id = cbp.competitor_id
       AND cb.board_id = cbp.board_id
      WHERE ${liveMasterPinPredicateSql(tx, 'ump')}
        AND (
          (tc.has_full_sweep = TRUE AND cbp.competitor_id = tc.id)
          OR (
            (
              (
                ${normCreator}::text <> ''
                AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ${normCreator}
              )
              OR (
                ${matchCuratorsOnDomains} = TRUE
                AND ump.clean_domain IS NOT NULL
                AND ump.clean_domain <> ''
                AND ump.clean_domain = ANY(${safeVerifiedDomains}::text[])
                AND NOT (LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ANY(${CREATOR_PLACEHOLDER_HANDLES}::text[]))
                AND NOT (LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', ''))) = ANY(${safeBrandAliases}::text[]))
              )
            )
            AND (
              EXISTS (
                SELECT 1 FROM keyword_serp_positions ksp
                WHERE ksp.workspace_id = ${wid} AND ksp.pin_id = ump.pin_id
                  AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
                  AND (
                    EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${wid} AND wk.keyword_id = ksp.keyword_id)
                    OR EXISTS (SELECT 1 FROM keyword_folder_items kfi JOIN keyword_folders kf ON kf.id = kfi.folder_id WHERE kfi.keyword_id = ksp.keyword_id AND kfi.workspace_id = ${wid} AND kf.workspace_id = ${wid})
                  )
              )
              OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${wid} AND ctp.pin_id = ump.pin_id AND ctp.is_active = TRUE)
              OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${wid} AND wnp.pin_id = ump.pin_id)
              OR EXISTS (SELECT 1 FROM workspace_creator_tracked_pins wctp WHERE wctp.workspace_id = ${wid} AND wctp.pin_id = ump.pin_id AND wctp.is_active = TRUE)
              OR EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'pin' AND ww.entity_key = ump.pin_id)
            )
          )
        )
        AND (${minAgeDays}::int IS NULL OR (ump.created_at_pinterest IS NOT NULL AND ump.created_at_pinterest <= NOW() - make_interval(days => ${minAgeDays}::int)))
        AND (${maxAgeDays}::int IS NULL OR (ump.created_at_pinterest IS NOT NULL AND ump.created_at_pinterest >= NOW() - make_interval(days => ${maxAgeDays}::int)))
        AND (${minSaves}::bigint IS NULL OR COALESCE(ump.save_count, 0) >= ${minSaves}::bigint)
        AND (${maxSaves}::bigint IS NULL OR COALESCE(ump.save_count, 0) <= ${maxSaves}::bigint)
        AND (${minRepins}::bigint IS NULL OR COALESCE(ump.repin_count, 0) >= ${minRepins}::bigint)
        AND (${maxRepins}::bigint IS NULL OR COALESCE(ump.repin_count, 0) <= ${maxRepins}::bigint)
        AND (${boardId}::text IS NULL OR cbp.board_id = ${boardId} OR ump.board_id = ${boardId})
        AND (${boardNameLower}::text IS NULL OR LOWER(TRIM(COALESCE(cb.name, ump.board_name, ''))) = ${boardNameLower} OR (${boardSlug}::text IS NOT NULL AND ump.board_slug = ${boardSlug}))
        AND (
          ${linkState} = 'all'
          OR (${linkState} = 'linked' AND COALESCE(ump.is_linkless, FALSE) = FALSE AND COALESCE(ump.destination_url, '') <> '')
          OR (${linkState} = 'linkless' AND (COALESCE(ump.is_linkless, FALSE) = TRUE OR COALESCE(ump.destination_url, '') = ''))
        )
        AND (
          ${searchPattern}::text IS NULL
          OR LOWER(COALESCE(ump.title, '')) LIKE ${searchPattern} ESCAPE '\\'
          OR LOWER(COALESCE(ump.description, '')) LIKE ${searchPattern} ESCAPE '\\'
          OR LOWER(COALESCE(ump.board_name, '')) LIKE ${searchPattern} ESCAPE '\\'
          OR ump.clean_domain LIKE ${searchPattern} ESCAPE '\\'
        )
    ),
    ${velocityGateCtesSql}
    matched_pins AS (
      SELECT cp_cand.pin_id
      FROM candidate_pins cp_cand
      LEFT JOIN pin_velocity_gate pvg ON pvg.pin_id = cp_cand.pin_id
      WHERE ${minVelocity24h}::double precision IS NULL
         OR COALESCE(
              CASE WHEN pvg.pin_id IS NOT NULL THEN cp_cand.delta_saves_24h ELSE NULL END,
              CASE WHEN pvg.pin_id IS NOT NULL THEN cp_cand.daily_save_velocity ELSE NULL END,
              0
            ) >= ${minVelocity24h}::double precision
    )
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
      ${target.competitorId}::integer,
      mp.pin_id,
      ${source}::varchar(24),
      ${folderId}::integer,
      TRUE,
      NOW(),
      NOW()
    FROM matched_pins mp
    JOIN public.competitor_profiles cp ON cp.id = ${target.competitorId}::integer
    WHERE ${workspaceOwnsCreatorSql(tx, wid, 'cp')}
    ORDER BY mp.pin_id ASC
    ON CONFLICT (workspace_id, competitor_id, pin_id) DO UPDATE SET
      is_active = TRUE,
      enrollment_source = EXCLUDED.enrollment_source,
      source_folder_id = COALESCE(
        EXCLUDED.source_folder_id,
        public.workspace_creator_tracked_pins.source_folder_id
      ),
      updated_at = NOW()
    RETURNING pin_id;
  `;
  });

  const enrolledIds = Array.isArray(rows)
    ? rows.map((r) => String(r.pin_id || '')).filter(Boolean).sort()
    : [];

  return {
    mode: 'filter',
    competitor_id: target.competitorId,
    enrolled_count: enrolledIds.length,
    pin_ids: enrolledIds
  };
}

/**
 * Deletes tracked pins for a creator or explicit pin IDs in the workspace.
 */
export async function deleteTrackedPinsForCreator(
  sql,
  { workspaceId = 1, competitorId = null, username = '', pinIds = [], allForCompetitor = false } = {}
) {
  const wid = parseWorkspaceId(workspaceId);
  let targetCompId = null;
  if ((competitorId !== null && competitorId !== undefined && toSafePrimitiveString(competitorId).trim() !== '') || toSafePrimitiveString(username).trim() !== '') {
    const resolved = await resolveCreatorTarget(sql, { competitorId, username });
    targetCompId = resolved.competitorId;
    if (!targetCompId) {
      return { removed_count: 0 };
    }
  }
  return await removeCreatorTrackedPins(sql, {
    workspaceId: wid,
    competitorId: targetCompId,
    pinIds,
    allForCompetitor
  });
}

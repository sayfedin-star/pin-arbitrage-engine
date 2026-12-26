/**
 * src/modules/creators/tracked-pins-repo-sql.mjs
 *
 * Extracted Layer-3 read query helper for `public.workspace_creator_tracked_pins` (`< 220 LOC`).
 * Anchors tracked creator pins strictly via `workspace-velocity-sql.mjs` (campaign `full_sweep`
 * enabled for Creator-scoped views), recomputes post-anchor `gains_7d` with canonical hydration
 * Rules 1-5 & `>= 10,000,001` ceiling suppression (`S8-6`), and keeps cataloged `404` pins
 * visible with `is_deleted: true` and `NULL` live velocity/gains.
 */

import { escapeSqlWildcards } from '../../utils.mjs';
import { makeRawSqlFragment as makeRawFrag } from '../../lib/sql-guards.mjs';
import { PINTEREST_METRIC_CEILING, ROLLING_GAINS_7D_MIN_SPAN_DAYS } from '../../lib/hydration-sql.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { liveMasterPinPredicateSql, isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import { decodeHtmlEntities, toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from '../workspaces/workspace-velocity-sql.mjs';
import {
  buildWorkspaceGains7dLateralSql,
  buildWorkspaceGains7dSelectSql
} from '../workspaces/workspace-gains-lateral-sql.mjs';

const VALID_ENROLLMENT_FILTERS = new Set(['all', 'auto', 'manual']);

export function mapEnrollmentBadge(source) {
  const clean = toSafePrimitiveString(source).trim().toLowerCase();
  if (clean === 'manual_filter') return 'Manual +Track';
  if (clean === 'auto_serp' || clean === 'auto_newborn') return 'Auto Top-20';
  return 'Manual +Track';
}

/** Shared SSOT `ON CONFLICT DO UPDATE` guard for `workspace_creator_tracked_pins` (`auto` = fill-only folder & sticky active source). */
export function buildWctpOnConflictUpsertSql(tx, { mode = 'manual' } = {}) {
  const isAuto = mode === 'auto';
  const tbl = 'public.workspace_creator_tracked_pins';
  const nextSource = isAuto
    ? `CASE WHEN ${tbl}.enrollment_source = 'manual_filter' THEN 'manual_filter' WHEN EXCLUDED.enrollment_source = 'manual_filter' THEN 'manual_filter' WHEN ${tbl}.is_active = TRUE THEN ${tbl}.enrollment_source ELSE EXCLUDED.enrollment_source END`
    : 'EXCLUDED.enrollment_source';
  const nextFolder = isAuto
    ? `COALESCE(${tbl}.source_folder_id, EXCLUDED.source_folder_id)`
    : `COALESCE(EXCLUDED.source_folder_id, ${tbl}.source_folder_id)`;
  return makeRawFrag(
    tx,
    `ON CONFLICT (workspace_id, competitor_id, pin_id) DO UPDATE SET `
      + `is_active = TRUE, enrollment_source = ${nextSource}, source_folder_id = ${nextFolder}, updated_at = NOW() `
      + `WHERE ${tbl}.is_active IS DISTINCT FROM TRUE OR (${nextSource}) IS DISTINCT FROM ${tbl}.enrollment_source OR ${nextFolder} IS DISTINCT FROM ${tbl}.source_folder_id`
  );
}

function resolvePrePageOrderClause(sql, sort) {
  const s = toSafePrimitiveString(sort || 'velocity_desc').trim().toLowerCase();
  const map = {
    saves_desc: 'ump.save_count DESC NULLS LAST, t.enrolled_at DESC NULLS LAST, t.pin_id ASC',
    repins_desc: 'ump.repin_count DESC NULLS LAST, ump.save_count DESC NULLS LAST, t.pin_id ASC',
    newest: 't.enrolled_at DESC NULLS LAST, t.pin_id ASC',
    oldest: 't.enrolled_at ASC NULLS LAST, t.pin_id ASC'
  };
  return map[s] ? makeRawFrag(sql, map[s]) : null;
}

function resolveTrackedOrderClause(sql, sort) {
  const s = toSafePrimitiveString(sort || 'velocity_desc').trim().toLowerCase();
  const map = {
    velocity_desc: 'ws_vel.daily_save_velocity DESC NULLS LAST, t.enrolled_at DESC, t.pin_id ASC',
    saves_desc: 'ump.save_count DESC NULLS LAST, t.enrolled_at DESC NULLS LAST, t.pin_id ASC',
    repins_desc: 'ump.repin_count DESC NULLS LAST, ump.save_count DESC NULLS LAST, t.pin_id ASC',
    gains_7d_desc: 'est_gains_7d DESC NULLS LAST, ws_vel.daily_save_velocity DESC NULLS LAST, t.pin_id ASC',
    newest: 't.enrolled_at DESC NULLS LAST, t.pin_id ASC',
    oldest: 't.enrolled_at ASC NULLS LAST, t.pin_id ASC'
  };
  return makeRawFrag(sql, map[s] || map.velocity_desc);
}

function resolveOuterTrackedOrderClause(sql, sort) {
  const s = toSafePrimitiveString(sort || 'velocity_desc').trim().toLowerCase();
  const map = {
    velocity_desc: 'pt.daily_save_velocity DESC NULLS LAST, pt.enrolled_at DESC, pt.pin_id ASC',
    saves_desc: 'pt.save_count DESC NULLS LAST, pt.enrolled_at DESC NULLS LAST, pt.pin_id ASC',
    repins_desc: 'pt.repin_count DESC NULLS LAST, pt.save_count DESC NULLS LAST, pt.pin_id ASC',
    gains_7d_desc: 'gains_7d DESC NULLS LAST, pt.daily_save_velocity DESC NULLS LAST, pt.pin_id ASC',
    newest: 'pt.enrolled_at DESC NULLS LAST, pt.pin_id ASC',
    oldest: 'pt.enrolled_at ASC NULLS LAST, pt.pin_id ASC'
  };
  return makeRawFrag(sql, map[s] || map.velocity_desc);
}

const sanitizeTrackedImageUrl = (raw) => sanitizeHttpUrl(toSafePrimitiveString(raw), { allowRelative: false }) || null;
const sanitizeTrackedDestUrl = (raw) => {
  const s = toSafePrimitiveString(raw).trim();
  return (s.startsWith('/') && !s.startsWith('//')) ? null : (sanitizeDestinationUrl(s) || null);
};

const resolveWorkspaceId = (raw) => parseStrictPositiveInt(raw) ?? 1;
const resolveOptionalPositiveInt = (raw) => parseStrictPositiveInt(raw);

/**
 * Lists active tracked creator pins for a workspace (and optional competitor) with decoded metadata.
 */
export async function listCreatorTrackedPins(
  sql,
  {
    workspaceId = 1,
    competitorId = null,
    sourceFolderId = null,
    enrollmentFilter = 'all',
    q = '',
    sort = 'velocity_desc',
    limit = 10,
    offset = 0
  } = {}
) {
  if (!sql) throw new Error('Database client (sql) is required.');
  const wid = resolveWorkspaceId(workspaceId);
  const cid = resolveOptionalPositiveInt(competitorId);
  const fid = resolveOptionalPositiveInt(sourceFolderId);
  const rawEnrollFilter = toSafePrimitiveString(enrollmentFilter || 'all').trim().toLowerCase();
  const safeEnrollFilter = VALID_ENROLLMENT_FILTERS.has(rawEnrollFilter) ? rawEnrollFilter : 'all';
  const cleanSearch = toSafePrimitiveString(q).trim();
  const searchPattern = cleanSearch ? `%${escapeSqlWildcards(cleanSearch.toLowerCase())}%` : null;
  const parsedLimit = Number(limit);
  const safeLimit = Number.isFinite(parsedLimit) ? Math.min(100, Math.max(1, Math.floor(parsedLimit))) : 10;
  const parsedOffset = Number(offset);
  const safeOffset = Number.isFinite(parsedOffset) ? Math.max(0, Math.floor(parsedOffset)) : 0;
  const cleanSort = toSafePrimitiveString(sort || 'velocity_desc').trim().toLowerCase();
  const isGains7dSort = cleanSort === 'gains_7d_desc';
  const prePageOrderFrag = resolvePrePageOrderClause(sql, cleanSort);
  const canPaginateBeforeVelocity = prePageOrderFrag !== null;
  const innerOrderFrag = resolveTrackedOrderClause(sql, cleanSort);
  const outerOrderFrag = resolveOuterTrackedOrderClause(sql, cleanSort);

  const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid,
    pinIdsCteName: canPaginateBeforeVelocity ? 'paged_keys' : 'tracked_scope',
    pinIdColumn: 'pin_id',
    anchorCteName: 'ws_pin_anchors',
    includeCampaignFullSweepCreators: true,
    pinIdsAlreadyDistinct: true,
    smallTargetSet: canPaginateBeforeVelocity
  });
  const velocityLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'ump.pin_id',
    umpAlias: 'ump',
    anchorDateCol: 'pa.anchor_date',
    lateralAlias: 'ws_vel',
    mode: canPaginateBeforeVelocity ? 'both' : 'saves_only'
  });
  const postLimitRepinLateralSql = canPaginateBeforeVelocity
    ? sql``
    : buildWorkspaceDailyVelocityLateralSql(sql, {
      pinIdExpr: 'pt.pin_id',
      umpAlias: 'pt',
      anchorDateCol: 'pt.live_anchor_date',
      lateralAlias: 'ws_repin',
      knownLive: true,
      mode: 'repins_only'
    });
  const deltaRepinsSelectSql = canPaginateBeforeVelocity
    ? sql`pt.delta_repins_24h`
    : sql`CASE WHEN pt.is_deleted THEN NULL::bigint ELSE ws_repin.delta_repins_24h END AS delta_repins_24h`;
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const minSpanDaysSql = makeRawFrag(sql, String(ROLLING_GAINS_7D_MIN_SPAN_DAYS));
  const ceilLitSql = makeRawFrag(sql, String(PINTEREST_METRIC_CEILING));
  const gains7dAnchorExprSql = sql`
    CASE
      WHEN (NOT ${livePinSql})
        OR pa.anchor_date IS NULL
        OR pgs.min_date IS NULL
        OR pgs.max_date IS NULL
        OR (pgs.max_date - pgs.min_date) < ${minSpanDaysSql}
        OR pa.anchor_date > (LEAST((NOW() AT TIME ZONE 'UTC')::date, pgs.max_date) - ${minSpanDaysSql})
      THEN NULL::date
      ELSE pa.anchor_date
    END AS gains_7d_anchor_date`;
  const estGains7dExprSql = isGains7dSort
    ? sql`
      CASE
        WHEN (NOT ${livePinSql})
          OR pa.anchor_date IS NULL
          OR pgs.min_date IS NULL
          OR pgs.max_date IS NULL
          OR (pgs.max_date - pgs.min_date) < ${minSpanDaysSql}
          OR pa.anchor_date > (LEAST((NOW() AT TIME ZONE 'UTC')::date, pgs.max_date) - ${minSpanDaysSql})
        THEN NULL::bigint
        WHEN COALESCE(ump.save_count, 0) >= ${ceilLitSql} THEN 0::bigint
        WHEN ump.gains_7d IS NOT NULL
          AND (ump.first_discovered_at IS NULL OR (ump.first_discovered_at AT TIME ZONE 'UTC')::date <= (LEAST((NOW() AT TIME ZONE 'UTC')::date, pgs.max_date) - ${minSpanDaysSql}))
          AND (ump.last_scraped_at IS NULL OR (ump.last_scraped_at AT TIME ZONE 'UTC')::date >= (pa.anchor_date + ${minSpanDaysSql}))
        THEN CASE
          WHEN ump.gains_7d >= ${ceilLitSql}
            OR (ump.save_count IS NOT NULL AND (ump.save_count - ump.gains_7d) >= ${ceilLitSql})
          THEN 0::bigint
          ELSE GREATEST(0::bigint, ump.gains_7d)
        END
        WHEN ws_vel.daily_save_velocity IS NOT NULL
        THEN ROUND(GREATEST(0::numeric, ws_vel.daily_save_velocity::numeric) * ${minSpanDaysSql})::bigint
        ELSE NULL::bigint
      END AS est_gains_7d`
    : sql`NULL::bigint AS est_gains_7d`;
  const gains7dLateralSql = buildWorkspaceGains7dLateralSql(sql, {
    pinIdExpr: 'pt.pin_id',
    umpAlias: 'pt',
    anchorDateCol: 'pt.gains_7d_anchor_date',
    isDeletedExpr: 'pt.is_deleted',
    lateralAlias: 'ws_span',
    minElapsedDays: ROLLING_GAINS_7D_MIN_SPAN_DAYS,
    clampToUtcNow: true,
    fallbackCurrentSaves: true
  });
  const gains7dSelectSql = buildWorkspaceGains7dSelectSql(sql, {
    umpAlias: 'pt',
    anchorDateCol: 'pt.gains_7d_anchor_date',
    isDeletedExpr: 'pt.is_deleted',
    lateralAlias: 'ws_span',
    masterGainsCol: 'raw_gains_7d',
    minElapsedDays: ROLLING_GAINS_7D_MIN_SPAN_DAYS,
    outputAlias: 'gains_7d'
  });

  const pagedTrackedCtesSql = canPaginateBeforeVelocity
    ? sql`
      paged_keys AS MATERIALIZED (
        SELECT
          t.workspace_id, t.competitor_id, t.pin_id, t.enrollment_source,
          t.source_folder_id, t.is_active, t.enrolled_at, t.updated_at
        FROM tracked_scope t
        JOIN public.universal_master_pins ump ON ump.pin_id = t.pin_id
        WHERE (
          ${searchPattern}::text IS NULL
          OR LOWER(COALESCE(ump.title, '')) LIKE ${searchPattern} ESCAPE '\\'
          OR ump.clean_domain LIKE ${searchPattern} ESCAPE '\\'
          OR LOWER(COALESCE(ump.board_name, '')) LIKE ${searchPattern} ESCAPE '\\'
          OR t.pin_id LIKE ${searchPattern} ESCAPE '\\'
        )
        ORDER BY ${prePageOrderFrag}
        LIMIT ${safeLimit}
        OFFSET ${safeOffset}
      ),
      ${anchorsCteSql},
      paged_tracked AS MATERIALIZED (
        SELECT
          t.workspace_id, t.competitor_id, t.pin_id, t.enrollment_source,
          t.source_folder_id, t.is_active, t.enrolled_at, t.updated_at,
          pa.anchor_date, ${gains7dAnchorExprSql},
          ump.title, ump.description, ump.image_url, ump.destination_url,
          ump.domain, ump.clean_domain, ump.is_linkless, ump.board_id, ump.board_name,
          ump.save_count, ump.repin_count, ump.comment_count, ump.share_count,
          (NOT ${livePinSql}) AS is_deleted,
          ump.pin_status, ump.deleted_at,
          CASE WHEN ump.pin_status IS NOT NULL AND ump.pin_status <> 'live' THEN ump.pin_status ELSE NULL END AS deleted_status,
          ump.first_discovered_at,
          ws_vel.daily_save_velocity AS daily_save_velocity,
          ws_vel.delta_saves_24h AS delta_saves_24h,
          ws_vel.delta_repins_24h AS delta_repins_24h,
          ump.gains_7d AS raw_gains_7d,
          ump.created_at_pinterest, ump.last_scraped_at,
          ump.is_hydrated, ump.is_video, ump.is_product
        FROM paged_keys t
        JOIN public.universal_master_pins ump ON ump.pin_id = t.pin_id
        CROSS JOIN pdm_global_span pgs
        LEFT JOIN ws_pin_anchors pa ON pa.pin_id = t.pin_id
        ${velocityLateralSql}
      )`
    : sql`
      ${anchorsCteSql},
      paged_tracked AS MATERIALIZED (
        SELECT
          t.workspace_id, t.competitor_id, t.pin_id, t.enrollment_source,
          t.source_folder_id, t.is_active, t.enrolled_at, t.updated_at,
          pa.anchor_date,
          CASE WHEN (NOT ${livePinSql}) THEN NULL::date ELSE pa.anchor_date END AS live_anchor_date,
          ${gains7dAnchorExprSql},
          ump.title, ump.description, ump.image_url, ump.destination_url,
          ump.domain, ump.clean_domain, ump.is_linkless, ump.board_id, ump.board_name,
          ump.save_count, ump.repin_count, ump.comment_count, ump.share_count,
          (NOT ${livePinSql}) AS is_deleted,
          ump.pin_status, ump.deleted_at,
          CASE WHEN ump.pin_status IS NOT NULL AND ump.pin_status <> 'live' THEN ump.pin_status ELSE NULL END AS deleted_status,
          ump.first_discovered_at,
          ws_vel.daily_save_velocity AS daily_save_velocity,
          ws_vel.delta_saves_24h AS delta_saves_24h,
          ump.daily_repin_velocity AS daily_repin_velocity,
          ump.delta_repins_24h AS delta_repins_24h,
          ump.gains_7d AS raw_gains_7d,
          ${estGains7dExprSql},
          ump.created_at_pinterest, ump.last_scraped_at,
          ump.is_hydrated, ump.is_video, ump.is_product
        FROM tracked_scope t
        JOIN public.universal_master_pins ump ON ump.pin_id = t.pin_id
        CROSS JOIN pdm_global_span pgs
        LEFT JOIN ws_pin_anchors pa ON pa.pin_id = t.pin_id
        ${velocityLateralSql}
        WHERE (
          ${searchPattern}::text IS NULL
          OR LOWER(COALESCE(ump.title, '')) LIKE ${searchPattern} ESCAPE '\\'
          OR ump.clean_domain LIKE ${searchPattern} ESCAPE '\\'
          OR LOWER(COALESCE(ump.board_name, '')) LIKE ${searchPattern} ESCAPE '\\'
          OR t.pin_id LIKE ${searchPattern} ESCAPE '\\'
        )
        ORDER BY ${innerOrderFrag}
        LIMIT ${safeLimit}
        OFFSET ${safeOffset}
      )`;

  const [countRows, rows] = await Promise.all([
    sql`
      SELECT COUNT(*)::int AS total
      FROM public.workspace_creator_tracked_pins t
      JOIN public.universal_master_pins ump ON ump.pin_id = t.pin_id
      WHERE t.workspace_id = ${wid}
        AND (${cid}::int IS NULL OR t.competitor_id = ${cid})
        AND (${fid}::int IS NULL OR t.source_folder_id = ${fid})
        AND t.is_active = TRUE
        AND (
          ${safeEnrollFilter} = 'all'
          OR (${safeEnrollFilter} = 'manual' AND t.enrollment_source = 'manual_filter')
          OR (${safeEnrollFilter} = 'auto' AND t.enrollment_source IN ('auto_serp', 'auto_newborn'))
        )
        AND (
          ${searchPattern}::text IS NULL
          OR LOWER(COALESCE(ump.title, '')) LIKE ${searchPattern} ESCAPE '\\'
          OR ump.clean_domain LIKE ${searchPattern} ESCAPE '\\'
          OR LOWER(COALESCE(ump.board_name, '')) LIKE ${searchPattern} ESCAPE '\\'
          OR t.pin_id LIKE ${searchPattern} ESCAPE '\\'
        )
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
          AND (
            ${safeEnrollFilter} = 'all'
            OR (${safeEnrollFilter} = 'manual' AND t.enrollment_source = 'manual_filter')
            OR (${safeEnrollFilter} = 'auto' AND t.enrollment_source IN ('auto_serp', 'auto_newborn'))
          )
      ),
      pdm_global_span AS MATERIALIZED (
        SELECT
          (SELECT pdm_min.recorded_date FROM public.pins_daily_metrics pdm_min ORDER BY pdm_min.recorded_date ASC LIMIT 1) AS min_date,
          (SELECT pdm_max.recorded_date FROM public.pins_daily_metrics pdm_max ORDER BY pdm_max.recorded_date DESC LIMIT 1) AS max_date
      ),
      ${pagedTrackedCtesSql}
      SELECT
        pt.workspace_id, pt.competitor_id, pt.pin_id, pt.enrollment_source,
        pt.source_folder_id, pt.is_active, pt.enrolled_at, pt.updated_at,
        cp.username, cp.display_name AS creator_display_name,
        pt.title, pt.description, pt.image_url, pt.destination_url,
        pt.domain, pt.clean_domain, pt.is_linkless, pt.board_id, pt.board_name,
        pt.save_count, pt.repin_count, pt.comment_count, pt.share_count,
        pt.is_deleted, pt.pin_status, pt.deleted_at, pt.deleted_status,
        pt.daily_save_velocity, pt.delta_saves_24h, ${deltaRepinsSelectSql},
        ${gains7dSelectSql},
        pt.created_at_pinterest, pt.last_scraped_at,
        pt.is_hydrated, pt.is_video, pt.is_product
      FROM paged_tracked pt
      JOIN public.competitor_profiles cp ON cp.id = pt.competitor_id
      ${postLimitRepinLateralSql}
      ${gains7dLateralSql}
      ORDER BY ${outerOrderFrag}
    `
  ]);

  const total = Number(countRows?.[0]?.total ?? 0);
  const items = (rows || []).map((row) => {
    const isDeleted = Boolean(row.is_deleted === true || isPinTombstoned(row));
    return {
      ...row,
      enrollment_badge: mapEnrollmentBadge(row.enrollment_source),
      is_deleted: isDeleted,
      is_removed_404: isDeleted,
      pin_status: row.pin_status || (isDeleted ? 'archived_404' : 'live'),
      deleted_at: row.deleted_at || null,
      deleted_status: (row.pin_status && row.pin_status !== 'live') ? row.pin_status : (row.deleted_status || (isDeleted ? 'archived_404' : null)),
      creator_display_name: row.creator_display_name ? decodeHtmlEntities(row.creator_display_name) : null,
      title: row.title ? decodeHtmlEntities(row.title) : null,
      description: row.description ? decodeHtmlEntities(row.description) : null,
      board_name: row.board_name ? decodeHtmlEntities(row.board_name) : null,
      image_url: sanitizeTrackedImageUrl(row.image_url),
      destination_url: sanitizeTrackedDestUrl(row.destination_url),
      save_count: row.save_count !== null && row.save_count !== undefined && row.save_count !== '' && Number.isFinite(Number(row.save_count)) ? Number(row.save_count) : null,
      repin_count: row.repin_count !== null && row.repin_count !== undefined && row.repin_count !== '' && Number.isFinite(Number(row.repin_count)) ? Number(row.repin_count) : null,
      daily_save_velocity: isDeleted ? null : (row.daily_save_velocity !== null && row.daily_save_velocity !== undefined && row.daily_save_velocity !== '' && Number.isFinite(Number(row.daily_save_velocity)) ? Number(row.daily_save_velocity) : null),
      delta_saves_24h: isDeleted ? null : (row.delta_saves_24h !== null && row.delta_saves_24h !== undefined && row.delta_saves_24h !== '' && Number.isFinite(Number(row.delta_saves_24h)) ? Number(row.delta_saves_24h) : null),
      delta_repins_24h: isDeleted ? null : (row.delta_repins_24h !== null && row.delta_repins_24h !== undefined && row.delta_repins_24h !== '' && Number.isFinite(Number(row.delta_repins_24h)) ? Number(row.delta_repins_24h) : null),
      gains_7d: isDeleted ? null : (row.gains_7d !== null && row.gains_7d !== undefined && row.gains_7d !== '' && Number.isFinite(Number(row.gains_7d)) ? Number(row.gains_7d) : null)
    };
  });

  return {
    items,
    total,
    limit: safeLimit,
    offset: safeOffset,
    page: Math.floor(safeOffset / safeLimit) + 1,
    total_pages: Math.max(1, Math.ceil(total / safeLimit))
  };
}

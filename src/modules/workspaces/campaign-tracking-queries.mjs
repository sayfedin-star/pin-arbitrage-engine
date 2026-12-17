/**
 * Campaign Tracked Pins Read Queries (`src/modules/workspaces/campaign-tracking-queries.mjs`)
 *
 * Extracted read-time query leaf from `campaign-tracking-service.mjs` (`< 300 LOC`, 0 SCCs)
 * providing workspace-anchored velocity & post-anchor rolling-gain projections for Campaign
 * Tracked Pins, Kernel 1 `campaign_dismissed_pins` exclusion (with Active Top-N SERP
 * auto-resurrection), Global Repin Liberation (`0` `is_repin` filter), `>= 10,000,001`
 * ceiling guards, and historical `404`/`410` visibility (`pin_status = 'live'`).
 */

import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { makeRawSqlFragment as makeRawFrag } from '../../lib/sql-guards.mjs';
import { isPinTombstoned } from '../../lib/live-pin-sql.mjs';
import { campaignNotDismissedPinSql } from './campaign-scope-sql.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  VALID_TRACKING_SOURCES,
  parsePositiveWorkspaceId,
  resolveVerifiedFolder,
  getWorkspaceSettings
} from './context.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql,
  buildSaveHydrationJumpPredSql
} from './workspace-velocity-sql.mjs';

async function resolveEffectiveCampaignSerpTopN(sql, folder, workspaceId) {
  if (folder?.serp_top_n !== null && folder?.serp_top_n !== undefined && folder?.serp_top_n !== '') {
    const parsed = Math.round(Number(folder.serp_top_n));
    if (Number.isFinite(parsed) && parsed >= 5) {
      return Math.min(100, Math.max(5, parsed));
    }
  }
  const settings = await getWorkspaceSettings(sql, workspaceId);
  const wsDefault = Math.round(Number(settings?.default_serp_top_n ?? 25));
  return Number.isFinite(wsDefault) ? Math.min(100, Math.max(5, wsDefault)) : 25;
}

const CEIL = 10000001;
const ROLLING_WINDOWS = [5, 7, 10, 15];

const sanitizeCampaignWireUrl = (raw) => (raw ? (sanitizeHttpUrl(String(raw), { allowRelative: false }) || null) : null);

function buildCampaignWindowLateralSql(sql) {
  const aggCols = ROLLING_WINDOWS.map((w) => `
          (ARRAY_AGG(m.save_count ORDER BY m.recorded_date DESC) FILTER (WHERE m.recorded_date <= (m.latest_date - make_interval(days => ${w}))::date))[1] AS base_saves_${w}d,
          (ARRAY_AGG(m.recorded_date ORDER BY m.recorded_date DESC) FILTER (WHERE m.recorded_date <= (m.latest_date - make_interval(days => ${w}))::date))[1] AS base_date_${w}d,
          (ARRAY_AGG(m.repin_count ORDER BY m.recorded_date DESC) FILTER (WHERE m.recorded_date <= (m.latest_date - make_interval(days => ${w}))::date))[1] AS base_repins_${w}d,
          (ARRAY_AGG(m.is_hydrated ORDER BY m.recorded_date DESC) FILTER (WHERE m.recorded_date <= (m.latest_date - make_interval(days => ${w}))::date))[1] AS base_hyd_${w}d,
          COALESCE(BOOL_OR(m.save_count >= ${CEIL}) FILTER (WHERE m.recorded_date >= (m.latest_date - make_interval(days => ${w}))::date), FALSE) AS mid_ceil_${w}d`).join(',');

  const outCols = ROLLING_WINDOWS.map((w) => {
    const hydPred = buildSaveHydrationJumpPredSql({
      curSaves: 's.latest_saves',
      prevSaves: `s.base_saves_${w}d`,
      curRepins: 's.latest_repins',
      prevRepins: `s.base_repins_${w}d`,
      prevIsHydrated: `s.base_hyd_${w}d`,
      curDate: 's.latest_date',
      prevDate: `s.base_date_${w}d`,
      createdAt: 'p.created_at_pinterest'
    });
    const ceilPred = `(COALESCE(p.save_count, 0) >= ${CEIL} OR COALESCE(s.latest_saves, 0) >= ${CEIL} OR COALESCE(s.base_saves_${w}d, 0) >= ${CEIL} OR COALESCE(s.mid_ceil_${w}d, FALSE))`;
    return `
        ${ceilPred} AS has_ceiling_${w}d,
        CASE
          WHEN COALESCE(s.elapsed_days, 0) < ${w} OR s.latest_saves IS NULL OR s.base_saves_${w}d IS NULL OR s.base_date_${w}d IS NULL THEN NULL::bigint
          WHEN ${ceilPred} OR ${hydPred} THEN 0::bigint
          ELSE GREATEST(0, s.latest_saves - s.base_saves_${w}d)::bigint
        END AS ws_gains_${w}d`;
  }).join(',');

  return makeRawFrag(sql, `LEFT JOIN LATERAL (
      SELECT
        s.elapsed_days,${outCols}
      FROM (
        SELECT
          COALESCE(MAX(pdm.recorded_date) - MIN(pdm.recorded_date), 0)::int AS elapsed_days,
          MAX(pdm.recorded_date) AS latest_date,
          (ARRAY_AGG(pdm.save_count ORDER BY pdm.recorded_date DESC))[1] AS latest_saves,
          (ARRAY_AGG(pdm.repin_count ORDER BY pdm.recorded_date DESC))[1] AS latest_repins,${aggCols.replace(/\bm\./g, 'pdm.')}
        FROM (
          SELECT
            pdm_in.recorded_date,
            pdm_in.save_count,
            pdm_in.repin_count,
            pdm_in.is_hydrated,
            MAX(pdm_in.recorded_date) OVER () AS latest_date
          FROM pins_daily_metrics pdm_in
          WHERE NOT ws_vel.is_tombstoned
            AND resolved_anchor.anchor_date IS NOT NULL
            AND resolved_anchor.anchor_date < (NOW() AT TIME ZONE 'UTC')::date
            AND pdm_in.pin_id = p.pin_id
            AND pdm_in.recorded_date >= resolved_anchor.anchor_date
            AND pdm_in.save_count IS NOT NULL
        ) pdm
      ) s
    ) ws_span ON TRUE`);
}

function buildCampaignGainSelectSql(sql) {
  const isSharedSql = `(p.first_discovered_at IS NULL OR resolved_anchor.anchor_date > (p.first_discovered_at AT TIME ZONE 'UTC')::date)`;
  const parts = ROLLING_WINDOWS.map((w) => `
      CASE
        WHEN ws_vel.is_tombstoned OR COALESCE(ws_span.elapsed_days, 0) < ${w} THEN NULL::bigint
        WHEN COALESCE(p.save_count, 0) >= ${CEIL} OR COALESCE(ws_span.has_ceiling_${w}d, FALSE) THEN 0::bigint
        WHEN ${isSharedSql} THEN ws_span.ws_gains_${w}d
        WHEN ws_span.ws_gains_${w}d IS NOT NULL THEN ws_span.ws_gains_${w}d
        WHEN p.gains_${w}d IS NULL THEN NULL::bigint
        WHEN p.gains_${w}d >= ${CEIL} OR (p.save_count IS NOT NULL AND (p.save_count - p.gains_${w}d) >= ${CEIL}) THEN 0::bigint
        ELSE p.gains_${w}d
      END AS gains_${w}d`);
  return makeRawFrag(sql, parts.join(',\n'));
}

function buildActiveCampaignTrackedFromWhereSql(sql, { fid, wid }) {
  const notDismissedSql = campaignNotDismissedPinSql(sql, wid, 'ctp.folder_id', 'ctp.pin_id');
  return sql`
    FROM campaign_tracked_pins ctp
    LEFT JOIN universal_master_pins ump_f ON ump_f.pin_id = ctp.pin_id
    LEFT JOIN workspace_newborn_pins wnp
      ON wnp.workspace_id = ctp.workspace_id
     AND wnp.pin_id = ctp.pin_id
    WHERE ctp.folder_id = ${fid}
      AND ctp.workspace_id = ${wid}
      AND ctp.is_active = TRUE
      AND (
        ${notDismissedSql}
        OR EXISTS (
          SELECT 1
          FROM keyword_folder_items kfi_as
          JOIN keyword_serp_positions ksp_as
            ON ksp_as.workspace_id = ${wid}
           AND ksp_as.keyword_id = kfi_as.keyword_id
           AND ksp_as.pin_id = ctp.pin_id
          WHERE kfi_as.folder_id = ${fid}
            AND kfi_as.workspace_id = ${wid}
            AND ksp_as.is_displaced = FALSE
            AND (ksp_as.rank_position >= 1 OR ksp_as.guest_rank_position >= 1)
            AND NOT EXISTS (
              SELECT 1 FROM keyword_ignored_pins kip_as
              WHERE kip_as.workspace_id = ${wid} AND kip_as.keyword_id = ksp_as.keyword_id AND kip_as.pin_id = ksp_as.pin_id
            )
        )
      )`;
}

/**
 * Lists tracked pins for a Campaign, enriched with live `universal_master_pins` metrics and decoded HTML entities.
 */
export async function listCampaignTrackedPins(sql, { folderId, workspaceId, sourceType = null, limit = 250, offset = 0, verifiedFolder = null } = {}) {
  await resolveVerifiedFolder(sql, folderId, workspaceId, verifiedFolder);
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanSource = sourceType && VALID_TRACKING_SOURCES.includes(String(sourceType).toLowerCase())
    ? String(sourceType).toLowerCase()
    : null;
  const lim = Math.max(1, Math.min(500, Number(limit) || 250));
  const off = Math.max(0, Number(offset) || 0);

  const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(sql, {
    wid, pinIdsCteName: 'paged_ctp', pinIdColumn: 'pin_id', anchorCteName: 'ws_pin_anchors', smallTargetSet: lim <= 100
  });
  const velLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'p.pin_id', umpAlias: 'p', anchorDateCol: 'resolved_anchor.anchor_date', lateralAlias: 'ws_vel'
  });
  const wsSpanLateralSql = buildCampaignWindowLateralSql(sql);
  const gainsSelectSql = buildCampaignGainSelectSql(sql);
  const baseFromWhereSql = buildActiveCampaignTrackedFromWhereSql(sql, { fid, wid });
  const rows = await sql`
    WITH paged_ctp AS (
      SELECT
        ctp.folder_id, ctp.workspace_id, ctp.pin_id, ctp.source_type, ctp.source_ref,
        COALESCE(NULLIF(TRIM(ctp.seed_query), ''), NULLIF(TRIM(wnp.seed_query), '')) AS seed_query,
        ctp.is_active, ctp.added_at,
        (LEAST(ctp.added_at, COALESCE(wnp.first_seen_at, ctp.added_at)) AT TIME ZONE 'UTC')::date AS anchor_date,
        ump_f.title, ump_f.board_name, ump_f.image_url, ump_f.clean_domain, ump_f.domain,
        ump_f.destination_url, ump_f.creator_username, ump_f.save_count, ump_f.repin_count,
        ump_f.metadata, ump_f.pin_status, ump_f.deleted_at, ump_f.created_at_pinterest, ump_f.last_scraped_at, ump_f.first_discovered_at,
        ump_f.delta_saves_24h, ump_f.delta_repins_24h, ump_f.daily_save_velocity, ump_f.daily_repin_velocity,
        ump_f.gains_5d, ump_f.gains_7d, ump_f.gains_10d, ump_f.gains_15d
      ${baseFromWhereSql}
        AND (${cleanSource}::text IS NULL OR ctp.source_type = ${cleanSource})
      ORDER BY ctp.added_at DESC
      LIMIT ${lim} OFFSET ${off}
    ),
    ${anchorsCteSql}
    SELECT
      p.folder_id, p.workspace_id, p.pin_id, p.source_type, p.source_ref, p.seed_query, p.is_active, p.added_at,
      p.title, p.board_name, p.image_url, COALESCE(p.clean_domain, p.domain, '') AS domain,
      p.destination_url, p.creator_username, p.save_count, p.repin_count,
      ws_vel.is_tombstoned AS is_deleted,
      CASE
        WHEN ws_vel.is_tombstoned AND p.pin_status IS NOT NULL AND p.pin_status <> 'live' THEN p.pin_status
        WHEN ws_vel.is_tombstoned AND jsonb_typeof(p.metadata) = 'object' THEN p.metadata->>'deleted_status'
        ELSE NULL
      END AS deleted_status,
      ws_vel.daily_save_velocity, ws_vel.daily_repin_velocity, ws_vel.delta_saves_24h, ws_vel.delta_repins_24h,
      ${gainsSelectSql},
      p.created_at_pinterest, p.last_scraped_at
    FROM paged_ctp p
    LEFT JOIN ws_pin_anchors pa ON pa.pin_id = p.pin_id
    LEFT JOIN LATERAL (SELECT COALESCE(pa.anchor_date, p.anchor_date) AS anchor_date) resolved_anchor ON TRUE
    ${velLateralSql}
    ${wsSpanLateralSql}
    ORDER BY ws_vel.daily_save_velocity DESC NULLS LAST, p.added_at DESC;
  `;

  const toOptNum = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  return (Array.isArray(rows) ? rows : []).map((r) => {
    const isDeleted = Boolean(r.is_deleted === true || isPinTombstoned(r));
    const liveNum = (v) => (isDeleted ? null : toOptNum(v));
    return {
      ...r,
      is_deleted: isDeleted,
      deleted_status: r.deleted_status || (isDeleted ? 'archived_404' : null),
      daily_save_velocity: liveNum(r.daily_save_velocity),
      daily_repin_velocity: liveNum(r.daily_repin_velocity),
      delta_saves_24h: liveNum(r.delta_saves_24h),
      delta_repins_24h: liveNum(r.delta_repins_24h),
      gains_5d: liveNum(r.gains_5d), gains_7d: liveNum(r.gains_7d),
      gains_10d: liveNum(r.gains_10d), gains_15d: liveNum(r.gains_15d),
      title: decodeHtmlEntities(r.title || ''),
      board_name: decodeHtmlEntities(r.board_name || ''),
      image_url: sanitizeCampaignWireUrl(r.image_url),
      destination_url: sanitizeCampaignWireUrl(r.destination_url)
    };
  });
}

/**
 * Returns enriched tracked pins plus per-source counts (`all`, `search`, `newborn`, `related`).
 */
export async function getCampaignTrackedPinsSummary(sql, { folderId, workspaceId, sourceType = null, limit = 250, offset = 0, verifiedFolder = null } = {}) {
  const folder = await resolveVerifiedFolder(sql, folderId, workspaceId, verifiedFolder);
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;

  const baseFromWhereSql = buildActiveCampaignTrackedFromWhereSql(sql, { fid, wid });
  const [items, countRows, effectiveSerpTopN] = await Promise.all([
    listCampaignTrackedPins(sql, { folderId: fid, workspaceId: wid, sourceType, limit, offset, verifiedFolder: folder }),
    sql`
      SELECT ctp.source_type AS source_type, COUNT(*)::int AS cnt
      ${baseFromWhereSql}
      GROUP BY source_type;
    `,
    resolveEffectiveCampaignSerpTopN(sql, folder, wid)
  ]);

  const sourceCounts = { all: 0, search: 0, newborn: 0, related: 0 };
  for (const row of (Array.isArray(countRows) ? countRows : [])) {
    const key = String(row.source_type || '').toLowerCase();
    const cnt = Number(row.cnt || 0);
    if (key in sourceCounts) {
      sourceCounts[key] = cnt;
      sourceCounts.all += cnt;
    }
  }
  if (sourceCounts.all === 0 && items.length > 0) {
    for (const item of items) {
      const key = String(item.source_type || '').toLowerCase();
      if (key in sourceCounts) {
        sourceCounts[key] += 1;
        sourceCounts.all += 1;
      }
    }
  }

  return {
    folder_id: fid,
    workspace_id: wid,
    serp_top_n: effectiveSerpTopN,
    items,
    total: sourceType && sourceCounts[String(sourceType).toLowerCase()] != null
      ? sourceCounts[String(sourceType).toLowerCase()]
      : sourceCounts.all,
    source_counts: sourceCounts
  };
}

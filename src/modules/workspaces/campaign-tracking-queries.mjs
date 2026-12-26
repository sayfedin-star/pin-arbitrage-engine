/**
 * Campaign Tracked Pins Read Queries (`src/modules/workspaces/campaign-tracking-queries.mjs`)
 *
 * Extracted read-time query leaf from `campaign-tracking-service.mjs` (`< 220 NL`, 0 SCCs)
 * providing workspace-anchored velocity & post-anchor `gains_7d` projections via
 * `workspace-gains-lateral-sql.mjs` (zero retired `5d/10d/15d` SQL), Kernel 1
 * `campaign_dismissed_pins` exclusion (with Active Top-N SERP auto-resurrection),
 * Global Repin Liberation (`0` `is_repin` filter), `>= 10,000,001` ceiling guards,
 * and historical `404`/`410` visibility.
 */

import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import { sqlFrag, execComposedSql, fragSqlAdapter } from '../../lib/sql-fragments.mjs';
import { clampSerpTopN } from '../../lib/validators.mjs';
import { ROLLING_GAINS_7D_MIN_SPAN_DAYS } from '../../lib/hydration-sql.mjs';
import { isPinTombstoned, resolveCanonicalDeletedStatus } from '../../lib/live-pin-sql.mjs';
import { buildCampaignNotDismissedPinSql } from './campaign-dismissals-sql.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  VALID_TRACKING_SOURCES,
  parsePositiveWorkspaceId,
  resolveVerifiedFolder,
  getWorkspaceSettings
} from './context.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from './workspace-velocity-sql.mjs';
import {
  buildWorkspaceGains7dLateralSql,
  buildWorkspaceGains7dSelectSql
} from './workspace-gains-lateral-sql.mjs';

async function resolveEffectiveCampaignSerpTopN(sql, folder, workspaceId) {
  const folderTopN = clampSerpTopN(folder?.serp_top_n, null, { allowNull: true });
  if (folderTopN !== null) {
    return folderTopN;
  }
  const settings = await getWorkspaceSettings(sql, workspaceId);
  return clampSerpTopN(settings?.default_serp_top_n, 25);
}

const sanitizeCampaignWireUrl = (raw) => (raw ? (sanitizeHttpUrl(String(raw), { allowRelative: false }) || null) : null);

function buildActiveCampaignTrackedFromWhereFrag({ fid, wid }) {
  const notDismissedSql = buildCampaignNotDismissedPinSql(fragSqlAdapter, {
    workspaceId: wid,
    folderIdExpr: 'ctp.folder_id',
    pinIdExpr: 'ctp.pin_id'
  });
  return sqlFrag`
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
async function listCampaignTrackedPins(sql, { folderId, workspaceId, sourceType = null, limit = 250, offset = 0, verifiedFolder = null } = {}) {
  await resolveVerifiedFolder(sql, folderId, workspaceId, verifiedFolder);
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanSource = sourceType && VALID_TRACKING_SOURCES.includes(String(sourceType).toLowerCase())
    ? String(sourceType).toLowerCase()
    : null;
  const lim = Math.max(1, Math.min(500, Number(limit) || 250));
  const off = Math.max(0, Number(offset) || 0);

  const anchorsCteSql = buildWorkspacePinAdmissionAnchorsCteSql(fragSqlAdapter, {
    wid, pinIdsCteName: 'paged_ctp', pinIdColumn: 'pin_id', anchorCteName: 'ws_pin_anchors', smallTargetSet: lim <= 100
  });
  const velLateralSql = buildWorkspaceDailyVelocityLateralSql(fragSqlAdapter, {
    pinIdExpr: 'p.pin_id', umpAlias: 'p', anchorDateCol: 'resolved_anchor.anchor_date', lateralAlias: 'ws_vel'
  });
  const wsSpanLateralSql = buildWorkspaceGains7dLateralSql(fragSqlAdapter, {
    pinIdExpr: 'p.pin_id', umpAlias: 'p', anchorDateCol: 'resolved_anchor.anchor_date',
    isDeletedExpr: 'ws_vel.is_tombstoned', lateralAlias: 'ws_span', minElapsedDays: ROLLING_GAINS_7D_MIN_SPAN_DAYS
  });
  const gainsSelectSql = buildWorkspaceGains7dSelectSql(fragSqlAdapter, {
    umpAlias: 'p', anchorDateCol: 'resolved_anchor.anchor_date',
    isDeletedExpr: 'ws_vel.is_tombstoned', lateralAlias: 'ws_span', minElapsedDays: ROLLING_GAINS_7D_MIN_SPAN_DAYS
  });
  const baseFromWhereFrag = buildActiveCampaignTrackedFromWhereFrag({ fid, wid });

  const rows = await execComposedSql(sql, [
    `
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
        ump_f.gains_7d
      `,
    `
        AND (`, `::text IS NULL OR ctp.source_type = `, `)
      ORDER BY ctp.added_at DESC
      LIMIT `, ` OFFSET `, `
    ),
    `,
    `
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
      `,
    `,
      p.created_at_pinterest, p.last_scraped_at
    FROM paged_ctp p
    LEFT JOIN ws_pin_anchors pa ON pa.pin_id = p.pin_id
    LEFT JOIN LATERAL (SELECT COALESCE(pa.anchor_date, p.anchor_date) AS anchor_date) resolved_anchor ON TRUE
    `,
    `
    `,
    `
    ORDER BY ws_vel.daily_save_velocity DESC NULLS LAST, p.added_at DESC;
  `
  ], baseFromWhereFrag, cleanSource, cleanSource, lim, off, anchorsCteSql, gainsSelectSql, velLateralSql, wsSpanLateralSql);

  const toOptNum = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  return (Array.isArray(rows) ? rows : []).map((r) => {
    const isDeleted = Boolean(r.is_deleted === true || isPinTombstoned(r));
    const liveNum = (v) => (isDeleted ? null : toOptNum(v));
    return {
      ...r,
      is_deleted: isDeleted,
      deleted_status: isDeleted ? resolveCanonicalDeletedStatus(r) : null,
      daily_save_velocity: liveNum(r.daily_save_velocity),
      daily_repin_velocity: liveNum(r.daily_repin_velocity),
      delta_saves_24h: liveNum(r.delta_saves_24h),
      delta_repins_24h: liveNum(r.delta_repins_24h),
      gains_7d: liveNum(r.gains_7d),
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

  const baseFromWhereFrag = buildActiveCampaignTrackedFromWhereFrag({ fid, wid });
  const [items, countRows, effectiveSerpTopN] = await Promise.all([
    listCampaignTrackedPins(sql, { folderId: fid, workspaceId: wid, sourceType, limit, offset, verifiedFolder: folder }),
    execComposedSql(sql, [
      `SELECT ctp.source_type AS source_type, COUNT(*)::int AS cnt `,
      ` GROUP BY source_type;`
    ], baseFromWhereFrag),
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

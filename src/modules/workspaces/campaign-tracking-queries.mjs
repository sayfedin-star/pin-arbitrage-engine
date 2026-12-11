/**
 * Campaign Tracked Pins Read Queries (`src/modules/workspaces/campaign-tracking-queries.mjs`)
 *
 * Extracted read-time query leaf from `campaign-tracking-service.mjs` (`< 200 LOC`, 0 SCCs)
 * providing workspace-anchored velocity & rolling-gain projections for Campaign Tracked Pins.
 */

import { decodeHtmlEntities } from '../../domain/normalizers.mjs';
import { sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';
import {
  DEFAULT_WORKSPACE_ID,
  VALID_TRACKING_SOURCES,
  parsePositiveWorkspaceId,
  resolveVerifiedFolder
} from './context.mjs';
import {
  buildWorkspacePinAdmissionAnchorsCteSql,
  buildWorkspaceDailyVelocityLateralSql
} from './workspace-velocity-sql.mjs';
import { resolveEffectiveCampaignSerpTopN } from './campaign-serp-sync.mjs';
import { buildNotDismissedInFolderSql } from '../newborn/provenance-sql-helpers.mjs';

const sanitizeCampaignWireUrl = (raw) => (raw ? (sanitizeHttpUrl(String(raw), { allowRelative: false }) || null) : null);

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
    wid,
    pinIdsCteName: 'paged_ctp',
    pinIdColumn: 'pin_id',
    anchorCteName: 'ws_pin_anchors'
  });
  const velLateralSql = buildWorkspaceDailyVelocityLateralSql(sql, {
    pinIdExpr: 'p.pin_id',
    umpAlias: 'ump',
    anchorDateCol: 'resolved_anchor.anchor_date',
    lateralAlias: 'ws_vel'
  });

  const notDismissedSql = buildNotDismissedInFolderSql(sql, fid, 'wnp');
  const rows = await sql`
    WITH paged_ctp AS (
      SELECT
        ctp.folder_id,
        ctp.workspace_id,
        ctp.pin_id,
        ctp.source_type,
        ctp.source_ref,
        COALESCE(
          NULLIF(TRIM(ctp.seed_query), ''),
          NULLIF(TRIM(wnp.seed_query), '')
        ) AS seed_query,
        ctp.is_active,
        ctp.added_at,
        (LEAST(ctp.added_at, COALESCE(wnp.first_seen_at, ctp.added_at)) AT TIME ZONE 'UTC')::date AS anchor_date
      FROM campaign_tracked_pins ctp
      LEFT JOIN workspace_newborn_pins wnp
        ON wnp.workspace_id = ctp.workspace_id
       AND wnp.pin_id = ctp.pin_id
      WHERE ctp.folder_id = ${fid}
        AND ctp.workspace_id = ${wid}
        AND ctp.is_active = TRUE
        AND (wnp.pin_id IS NULL OR ${notDismissedSql})
        AND (${cleanSource}::text IS NULL OR ctp.source_type = ${cleanSource})
      ORDER BY ctp.added_at DESC
      LIMIT ${lim} OFFSET ${off}
    ),
    ${anchorsCteSql}
    SELECT
      p.folder_id,
      p.workspace_id,
      p.pin_id,
      p.source_type,
      p.source_ref,
      p.seed_query,
      p.is_active,
      p.added_at,
      ump.title,
      ump.board_name,
      ump.image_url,
      COALESCE(ump.clean_domain, ump.domain, '') AS domain,
      ump.destination_url,
      ump.creator_username,
      ump.save_count,
      ump.repin_count,
      ws_vel.daily_save_velocity,
      ws_vel.daily_repin_velocity,
      ws_vel.delta_saves_24h,
      ws_vel.delta_repins_24h,
      CASE
        WHEN COALESCE(ws_span.elapsed_days, 0) < 5 OR ump.gains_5d IS NULL THEN NULL
        WHEN COALESCE(ump.save_count, 0) >= 10000001
          OR ump.gains_5d >= 10000001
          OR (ump.save_count IS NOT NULL AND (ump.save_count - ump.gains_5d) >= 10000001)
          THEN 0::bigint
        ELSE ump.gains_5d
      END AS gains_5d,
      CASE
        WHEN COALESCE(ws_span.elapsed_days, 0) < 7 OR ump.gains_7d IS NULL THEN NULL
        WHEN COALESCE(ump.save_count, 0) >= 10000001
          OR ump.gains_7d >= 10000001
          OR (ump.save_count IS NOT NULL AND (ump.save_count - ump.gains_7d) >= 10000001)
          THEN 0::bigint
        ELSE ump.gains_7d
      END AS gains_7d,
      CASE
        WHEN COALESCE(ws_span.elapsed_days, 0) < 10 OR ump.gains_10d IS NULL THEN NULL
        WHEN COALESCE(ump.save_count, 0) >= 10000001
          OR ump.gains_10d >= 10000001
          OR (ump.save_count IS NOT NULL AND (ump.save_count - ump.gains_10d) >= 10000001)
          THEN 0::bigint
        ELSE ump.gains_10d
      END AS gains_10d,
      CASE
        WHEN COALESCE(ws_span.elapsed_days, 0) < 15 OR ump.gains_15d IS NULL THEN NULL
        WHEN COALESCE(ump.save_count, 0) >= 10000001
          OR ump.gains_15d >= 10000001
          OR (ump.save_count IS NOT NULL AND (ump.save_count - ump.gains_15d) >= 10000001)
          THEN 0::bigint
        ELSE ump.gains_15d
      END AS gains_15d,
      ump.created_at_pinterest,
      ump.last_scraped_at
    FROM paged_ctp p
    LEFT JOIN universal_master_pins ump ON ump.pin_id = p.pin_id
    LEFT JOIN ws_pin_anchors pa ON pa.pin_id = p.pin_id
    LEFT JOIN LATERAL (SELECT COALESCE(pa.anchor_date, p.anchor_date) AS anchor_date) resolved_anchor ON TRUE
    ${velLateralSql}
    LEFT JOIN LATERAL (
      SELECT COALESCE(MAX(pdm.recorded_date) - MIN(pdm.recorded_date), 0)::int AS elapsed_days
      FROM pins_daily_metrics pdm
      WHERE resolved_anchor.anchor_date < (NOW() AT TIME ZONE 'UTC')::date
        AND pdm.pin_id = p.pin_id
        AND pdm.recorded_date >= resolved_anchor.anchor_date
    ) ws_span ON TRUE
    ORDER BY ws_vel.daily_save_velocity DESC NULLS LAST, p.added_at DESC;
  `;

  return (Array.isArray(rows) ? rows : []).map((r) => ({
    ...r,
    title: decodeHtmlEntities(r.title || ''),
    board_name: decodeHtmlEntities(r.board_name || ''),
    image_url: sanitizeCampaignWireUrl(r.image_url),
    destination_url: sanitizeCampaignWireUrl(r.destination_url)
  }));
}

/**
 * Returns enriched tracked pins plus per-source counts (`all`, `search`, `newborn`, `related`).
 */
export async function getCampaignTrackedPinsSummary(sql, { folderId, workspaceId, sourceType = null, limit = 250, offset = 0, verifiedFolder = null } = {}) {
  const folder = await resolveVerifiedFolder(sql, folderId, workspaceId, verifiedFolder);
  const fid = Number(folderId);
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;

  const notDismissedSummarySql = buildNotDismissedInFolderSql(sql, fid, 'wnp');
  const [items, countRows, effectiveSerpTopN] = await Promise.all([
    listCampaignTrackedPins(sql, { folderId: fid, workspaceId: wid, sourceType, limit, offset, verifiedFolder: folder }),
    sql`
      SELECT ctp.source_type AS source_type, COUNT(*)::int AS cnt
      FROM campaign_tracked_pins ctp
      LEFT JOIN workspace_newborn_pins wnp
        ON wnp.workspace_id = ctp.workspace_id
       AND wnp.pin_id = ctp.pin_id
      WHERE ctp.folder_id = ${fid}
        AND ctp.workspace_id = ${wid}
        AND ctp.is_active = TRUE
        AND (wnp.pin_id IS NULL OR ${notDismissedSummarySql})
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

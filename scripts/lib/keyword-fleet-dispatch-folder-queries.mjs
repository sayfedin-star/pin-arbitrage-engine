/**
 * scripts/lib/keyword-fleet-dispatch-folder-queries.mjs
 *
 * Extracted Stage 0 keyword fleet helper parsers, standalone velocity counters,
 * and folder-scoped keyword dispatch queries (`< 240 LOC`).
 * Re-exported via `scripts/lib/keyword-fleet-dispatch-queries.mjs`.
 */

import { parseJsonObject } from '../../src/utils.mjs';
import {
  activeSerpCampaignFilterSql,
  activeVelocityCampaignFilterSql,
  trackedCreatorPinWatchlistGuardSql
} from '../../src/lib/sql-guards.mjs';

export function resolveStage0ExpansionConfig(env = {}, keywordRows = [], effectiveWid = null, intakeBatchId = null) {
  const explicitEnv = String(env?.RUN_KEYWORD_EXPANSION ?? '').trim().toLowerCase();
  const validWid = Number.isSafeInteger(Number(effectiveWid)) && Number(effectiveWid) > 0 ? Number(effectiveWid) : null;
  const widKey = validWid !== null ? `intake_ws_${validWid}` : null;
  const cleanBatchId = typeof intakeBatchId === 'string' && intakeBatchId.trim() ? intakeBatchId.trim() : null;
  const rows = Array.isArray(keywordRows) ? keywordRows : [];
  const intakeEntries = [];
  for (const row of rows) {
    let entry = null;
    if (cleanBatchId) {
      const wkMeta = parseJsonObject(row?.wk_metadata, { fallback: {}, unwrapDoubleEncoded: true });
      const wkBatch = wkMeta?.intake_batches && typeof wkMeta.intake_batches === 'object' && !Array.isArray(wkMeta.intake_batches)
        ? wkMeta.intake_batches[cleanBatchId]
        : null;
      if (wkBatch && typeof wkBatch === 'object' && !Array.isArray(wkBatch)) {
        entry = wkBatch;
      } else if (widKey) {
        const tkMeta = parseJsonObject(row?.metadata, { fallback: {}, unwrapDoubleEncoded: true });
        const tkBatches = tkMeta?.[widKey]?.batches;
        const tkBatch = tkBatches && typeof tkBatches === 'object' && !Array.isArray(tkBatches) ? tkBatches[cleanBatchId] : null;
        if (tkBatch && typeof tkBatch === 'object' && !Array.isArray(tkBatch)) entry = tkBatch;
      }
    }
    if (!entry && widKey) {
      const tkMeta = parseJsonObject(row?.metadata, { fallback: {}, unwrapDoubleEncoded: true });
      const legacy = tkMeta?.[widKey];
      if (legacy && typeof legacy === 'object' && !Array.isArray(legacy)) entry = legacy;
    }
    if (entry) intakeEntries.push(entry);
  }

  let shouldRun = true;
  if (explicitEnv === 'true' || explicitEnv === 'false' || explicitEnv === '1' || explicitEnv === '0') {
    shouldRun = explicitEnv !== 'false' && explicitEnv !== '0';
  } else if (intakeEntries.length > 0) {
    const hasTrue = intakeEntries.some((m) => m.run_expansion === true);
    const hasFalse = intakeEntries.some((m) => m.run_expansion === false);
    if (hasFalse && !hasTrue) shouldRun = false;
  }

  const envCountry = String(env?.TREND_COUNTRY ?? '').trim().toUpperCase();
  const metaCountry = intakeEntries
    .map((m) => String(m?.country ?? '').trim().toUpperCase())
    .find((c) => /^[A-Z]{2}$/.test(c));
  const country = (/^[A-Z]{2}$/.test(envCountry) ? envCountry : '') || metaCountry || 'US';
  return { shouldRun, country };
}

export async function fetchStandaloneVelocityCounts(sql, workspaceId = null) {
  const [
    trackedCntRows,
    watchlistCntRows,
    newbornCntRows,
    creatorTrackedCntRows,
    fullSweepBoardCntRows
  ] = await Promise.all([
    workspaceId !== null
      ? sql`
          SELECT COUNT(DISTINCT ctp.pin_id)::int AS total
          FROM campaign_tracked_pins ctp
          JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ctp.workspace_id
          LEFT JOIN universal_master_pins ump ON ump.pin_id = ctp.pin_id
          WHERE ctp.is_active = TRUE
            AND kf.workspace_id = ${workspaceId}
            AND COALESCE(ump.metadata->>'is_deleted', 'false') <> 'true'
            AND COALESCE(ump.metadata->>'deleted_status', '') <> 'archived_404'
            AND ${activeVelocityCampaignFilterSql(sql, 'kf')};
        `
      : sql`
          SELECT COUNT(DISTINCT ctp.pin_id)::int AS total
          FROM campaign_tracked_pins ctp
          JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ctp.workspace_id
          LEFT JOIN universal_master_pins ump ON ump.pin_id = ctp.pin_id
          WHERE ctp.is_active = TRUE
            AND COALESCE(ump.metadata->>'is_deleted', 'false') <> 'true'
            AND COALESCE(ump.metadata->>'deleted_status', '') <> 'archived_404'
            AND ${activeVelocityCampaignFilterSql(sql, 'kf')};
        `,
    workspaceId !== null
      ? sql`
          SELECT COUNT(DISTINCT ww.entity_key)::int AS total
          FROM workspace_watchlist ww
          LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
          LEFT JOIN universal_master_pins ump ON ump.pin_id = ww.entity_key
          WHERE ww.entity_type = 'pin'
            AND ww.is_paused = FALSE
            AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
            AND COALESCE(ump.metadata->>'is_deleted', 'false') <> 'true'
            AND COALESCE(ump.metadata->>'deleted_status', '') <> 'archived_404'
            AND ww.workspace_id = ${workspaceId};
        `
      : sql`
          SELECT COUNT(DISTINCT ww.entity_key)::int AS total
          FROM workspace_watchlist ww
          LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
          LEFT JOIN universal_master_pins ump ON ump.pin_id = ww.entity_key
          WHERE ww.entity_type = 'pin'
            AND ww.is_paused = FALSE
            AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
            AND COALESCE(ump.metadata->>'is_deleted', 'false') <> 'true'
            AND COALESCE(ump.metadata->>'deleted_status', '') <> 'archived_404';
        `,
    workspaceId !== null
      ? sql`
          SELECT COUNT(DISTINCT wnp.pin_id)::int AS total
          FROM workspace_newborn_pins wnp
          LEFT JOIN keyword_folders kf ON kf.id = wnp.folder_id AND kf.workspace_id = wnp.workspace_id
          LEFT JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
          WHERE wnp.stage <> 'discarded'
            AND wnp.workspace_id = ${workspaceId}
            AND COALESCE(ump.metadata->>'is_deleted', 'false') <> 'true'
            AND COALESCE(ump.metadata->>'deleted_status', '') <> 'archived_404'
            AND (wnp.folder_id IS NULL OR ${activeVelocityCampaignFilterSql(sql, 'kf')});
        `
      : sql`
          SELECT COUNT(DISTINCT wnp.pin_id)::int AS total
          FROM workspace_newborn_pins wnp
          LEFT JOIN keyword_folders kf ON kf.id = wnp.folder_id AND kf.workspace_id = wnp.workspace_id
          LEFT JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
          WHERE wnp.stage <> 'discarded'
            AND COALESCE(ump.metadata->>'is_deleted', 'false') <> 'true'
            AND COALESCE(ump.metadata->>'deleted_status', '') <> 'archived_404'
            AND (wnp.folder_id IS NULL OR ${activeVelocityCampaignFilterSql(sql, 'kf')});
        `,
    workspaceId !== null
      ? sql`
          SELECT COUNT(DISTINCT wctp.pin_id)::int AS total
          FROM public.workspace_creator_tracked_pins wctp
          INNER JOIN public.competitor_profiles cp ON cp.id = wctp.competitor_id
          LEFT JOIN universal_master_pins ump ON ump.pin_id = wctp.pin_id
          WHERE wctp.is_active = TRUE
            AND wctp.workspace_id = ${workspaceId}
            AND COALESCE(ump.metadata->>'is_deleted', 'false') <> 'true'
            AND COALESCE(ump.metadata->>'deleted_status', '') <> 'archived_404'
            AND ${trackedCreatorPinWatchlistGuardSql(sql, { wctpAlias: 'wctp', cpAlias: 'cp' })};
        `
      : sql`
          SELECT COUNT(DISTINCT wctp.pin_id)::int AS total
          FROM public.workspace_creator_tracked_pins wctp
          INNER JOIN public.competitor_profiles cp ON cp.id = wctp.competitor_id
          LEFT JOIN universal_master_pins ump ON ump.pin_id = wctp.pin_id
          WHERE wctp.is_active = TRUE
            AND COALESCE(ump.metadata->>'is_deleted', 'false') <> 'true'
            AND COALESCE(ump.metadata->>'deleted_status', '') <> 'archived_404'
            AND ${trackedCreatorPinWatchlistGuardSql(sql, { wctpAlias: 'wctp', cpAlias: 'cp' })};
        `,
    workspaceId !== null
      ? sql`
          SELECT COUNT(DISTINCT cbp.pin_id)::int AS total
          FROM competitor_board_pins cbp
          JOIN competitor_profiles cp ON cp.id = cbp.competitor_id
          JOIN workspace_watchlist ww
            ON ww.entity_type = 'creator'
           AND LOWER(ww.entity_key) = LOWER(cp.username)
          LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
          LEFT JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
          WHERE ww.is_paused = FALSE
            AND ww.sweep_mode = 'full_sweep'
            AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
            AND COALESCE(ump.metadata->>'is_deleted', 'false') <> 'true'
            AND COALESCE(ump.metadata->>'deleted_status', '') <> 'archived_404'
            AND ww.workspace_id = ${workspaceId};
        `
      : sql`
          SELECT COUNT(DISTINCT cbp.pin_id)::int AS total
          FROM competitor_board_pins cbp
          JOIN competitor_profiles cp ON cp.id = cbp.competitor_id
          JOIN workspace_watchlist ww
            ON ww.entity_type = 'creator'
           AND LOWER(ww.entity_key) = LOWER(cp.username)
          LEFT JOIN workspace_settings ws ON ws.workspace_id = ww.workspace_id
          LEFT JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
          WHERE ww.is_paused = FALSE
            AND ww.sweep_mode = 'full_sweep'
            AND COALESCE(ws.watchlist_daily_metrics_enabled, TRUE) = TRUE
            AND COALESCE(ump.metadata->>'is_deleted', 'false') <> 'true'
            AND COALESCE(ump.metadata->>'deleted_status', '') <> 'archived_404';
        `
  ]);

  return {
    campaignTrackedPinsCount: Number(trackedCntRows?.[0]?.total || 0),
    watchlistPinsCount: Number(watchlistCntRows?.[0]?.total || 0),
    newbornInboxPinsCount: Number(newbornCntRows?.[0]?.total || 0),
    creatorTrackedPinsCount: Number(creatorTrackedCntRows?.[0]?.total || 0),
    fullSweepWatchlistBoardPinsCount: Number(fullSweepBoardCntRows?.[0]?.total || 0)
  };
}

/**
 * Counts distinct active SERP + Displaced Vault pins across a set of velocity-active keywords
 * (excluding tombstoned and confirmed-deleted 404 pins) for exact Stage-0 `effectivePinWorkload`.
 */
export async function fetchVelocityKeywordsExistingPinCount(sql, { velocityKeywordIds = [], workspaceId = null } = {}) {
  if (typeof sql !== 'function' || !Array.isArray(velocityKeywordIds) || velocityKeywordIds.length === 0) return 0;
  const cleanIds = Array.from(new Set(
    velocityKeywordIds.map((id) => Number(id)).filter((n) => Number.isInteger(n) && n > 0)
  ));
  if (cleanIds.length === 0) return 0;
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const rows = await sql`
    SELECT COUNT(DISTINCT ksp.pin_id)::int AS total
    FROM keyword_serp_positions ksp
    LEFT JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE ksp.keyword_id = ANY(${cleanIds}::int[])
      AND (${wid}::int IS NULL OR ksp.workspace_id = ${wid}::int)
      AND COALESCE(ump.metadata->>'is_deleted', 'false') <> 'true'
      AND COALESCE(ump.metadata->>'deleted_status', '') <> 'archived_404'
      AND NOT EXISTS (
        SELECT 1 FROM keyword_ignored_pins kip
        WHERE kip.workspace_id = ksp.workspace_id
          AND kip.keyword_id = ksp.keyword_id
          AND kip.pin_id = ksp.pin_id
      );
  `;
  return Number(rows?.[0]?.total || 0);
}

export async function fetchFolderRowForDispatch(sql, { folderId, workspaceId = null }) {
  const [folderRow] = workspaceId !== null
    ? await sql`
        SELECT
          kf.id, kf.name, kf.description, kf.metadata,
          kf.serp_top_n, kf.serp_crawl_enabled, kf.velocity_tracking_enabled,
          kf.workspace_id::int AS workspace_id,
          COALESCE(ws.default_serp_top_n, 25)::int AS workspace_default_serp_top_n
        FROM keyword_folders kf
        LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
        WHERE kf.id = ${folderId} AND kf.workspace_id = ${workspaceId}
        LIMIT 1;
      `
    : await sql`
        SELECT
          kf.id, kf.name, kf.description, kf.metadata,
          kf.serp_top_n, kf.serp_crawl_enabled, kf.velocity_tracking_enabled,
          kf.workspace_id::int AS workspace_id,
          COALESCE(ws.default_serp_top_n, 25)::int AS workspace_default_serp_top_n
        FROM keyword_folders kf
        LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
        WHERE kf.id = ${folderId}
        LIMIT 1;
      `;
  return folderRow || null;
}

export async function fetchFolderKeywordsForDispatch(sql, {
  folderId,
  scopedTerms = null,
  effectiveSerpEnabled = true,
  velocityEnabled = true
}) {
  return Promise.all([
    effectiveSerpEnabled
      ? (scopedTerms
        ? sql`
            SELECT
              tk.id, tk.keyword, tk.category,
              COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25)::int AS target_pin_count,
              wk.last_crawled_at,
              COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25)::int AS effective_serp_top_n
            FROM keyword_folder_items kfi
            JOIN keyword_folders kf ON kf.id = kfi.folder_id
            LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
            JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
            LEFT JOIN workspace_keywords wk ON wk.workspace_id = kf.workspace_id AND wk.keyword_id = tk.id
            WHERE kfi.folder_id = ${folderId}
              AND kfi.is_active = TRUE
              AND LOWER(tk.keyword) = ANY(${scopedTerms})
              AND ${activeSerpCampaignFilterSql(sql, 'kf')}
            ORDER BY wk.last_crawled_at ASC NULLS FIRST, kfi.added_at ASC;
          `
        : sql`
            SELECT
              tk.id, tk.keyword, tk.category,
              COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25)::int AS target_pin_count,
              wk.last_crawled_at,
              COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25)::int AS effective_serp_top_n
            FROM keyword_folder_items kfi
            JOIN keyword_folders kf ON kf.id = kfi.folder_id
            LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
            JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
            LEFT JOIN workspace_keywords wk ON wk.workspace_id = kf.workspace_id AND wk.keyword_id = tk.id
            WHERE kfi.folder_id = ${folderId}
              AND kfi.is_active = TRUE
              AND ${activeSerpCampaignFilterSql(sql, 'kf')}
            ORDER BY wk.last_crawled_at ASC NULLS FIRST, kfi.added_at ASC;
          `)
      : Promise.resolve([]),
    velocityEnabled
      ? (scopedTerms
        ? sql`
            SELECT tk.id
            FROM keyword_folder_items kfi
            JOIN keyword_folders kf ON kf.id = kfi.folder_id
            JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
            WHERE kfi.folder_id = ${folderId}
              AND kfi.is_active = TRUE
              AND LOWER(tk.keyword) = ANY(${scopedTerms})
              AND ${activeVelocityCampaignFilterSql(sql, 'kf')}
            ORDER BY tk.id ASC;
          `
        : sql`
            SELECT tk.id
            FROM keyword_folder_items kfi
            JOIN keyword_folders kf ON kf.id = kfi.folder_id
            JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
            WHERE kfi.folder_id = ${folderId}
              AND kfi.is_active = TRUE
              AND ${activeVelocityCampaignFilterSql(sql, 'kf')}
            ORDER BY tk.id ASC;
          `)
      : Promise.resolve([])
  ]);
}

/**
 * Counts distinct active velocity-eligible pins across a campaign folder so Stage 0
 * never blindly boots idle `0-kw` runners for small or freshly added folders.
 */
export async function fetchFolderExistingPinCount(sql, { folderId, workspaceId = null } = {}) {
  if (typeof sql !== 'function' || !folderId) return 0;
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const rows = await sql`
    SELECT COUNT(DISTINCT fp.pin_id)::int AS total
    FROM (
      SELECT ksp.pin_id
      FROM keyword_serp_positions ksp
      JOIN keyword_folder_items kfi ON kfi.keyword_id = ksp.keyword_id
      JOIN keyword_folders kf ON kf.id = kfi.folder_id
      WHERE kfi.folder_id = ${folderId}
        AND kfi.is_active = TRUE
        AND ksp.workspace_id = kf.workspace_id
        AND (${wid}::int IS NULL OR kf.workspace_id = ${wid}::int)
      UNION
      SELECT ctp.pin_id
      FROM campaign_tracked_pins ctp
      WHERE ctp.folder_id = ${folderId}
        AND ctp.is_active = TRUE
        AND (${wid}::int IS NULL OR ctp.workspace_id = ${wid}::int)
      UNION
      SELECT wnp.pin_id
      FROM workspace_newborn_pins wnp
      WHERE wnp.folder_id = ${folderId}
        AND wnp.stage <> 'discarded'
        AND (${wid}::int IS NULL OR wnp.workspace_id = ${wid}::int)
    ) fp
    LEFT JOIN universal_master_pins ump ON ump.pin_id = fp.pin_id
    WHERE COALESCE(ump.metadata->>'is_deleted', 'false') <> 'true'
      AND COALESCE(ump.metadata->>'deleted_status', '') <> 'archived_404';
  `;
  return Number(rows?.[0]?.total || 0);
}

/**
 * Counts distinct existing SERP vault pins for a single keyword (for right-sized Mode B sharding).
 */
export async function fetchKeywordExistingPinCount(sql, { keywordId, workspaceId = null } = {}) {
  if (typeof sql !== 'function' || !keywordId) return 0;
  const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const rows = await sql`
    SELECT COUNT(DISTINCT ksp.pin_id)::int AS total
    FROM keyword_serp_positions ksp
    LEFT JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
    WHERE ksp.keyword_id = ${keywordId}
      AND (${wid}::int IS NULL OR ksp.workspace_id = ${wid}::int)
      AND COALESCE(ump.metadata->>'is_deleted', 'false') <> 'true'
      AND COALESCE(ump.metadata->>'deleted_status', '') <> 'archived_404';
  `;
  return Number(rows?.[0]?.total || 0);
}

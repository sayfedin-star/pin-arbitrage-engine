/**
 * scripts/lib/keyword-fleet-dispatch-folder-queries.mjs
 *
 * Extracted Stage 0 keyword fleet helper parsers, standalone velocity counters,
 * and folder-scoped keyword dispatch queries (`< 240 LOC`).
 * Re-exported via `scripts/lib/keyword-fleet-dispatch-queries.mjs`.
 */

import { safeNormalizeMetadata } from '../../src/modules/keywords/service.mjs';
import {
  activeSerpCampaignFilterSql,
  activeVelocityCampaignFilterSql,
  isCampaignFolderMetadataPaused
} from '../../src/lib/sql-guards.mjs';

export function clampSerpTopN(value, fallback = 25) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(100, Math.max(5, n));
}

export function parseOptionalWorkspaceId(rawVal) {
  const clean = String(rawVal || '').trim();
  if (!clean || clean.toLowerCase() === 'all') return null;
  if (!/^\d+$/.test(clean)) {
    throw new RangeError(`Invalid WORKSPACE_ID "${rawVal}": must be a positive integer or "all".`);
  }
  const parsed = Number(clean);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new RangeError(`Invalid WORKSPACE_ID "${rawVal}": must be a positive integer or "all".`);
  }
  return parsed;
}

export function isFolderMetadataPaused(meta) {
  return isCampaignFolderMetadataPaused(safeNormalizeMetadata(meta));
}

export function resolveStage0ExpansionConfig(env = {}, keywordRows = [], effectiveWid = null) {
  const explicitEnv = String(env?.RUN_KEYWORD_EXPANSION ?? '').trim().toLowerCase();
  const validWid = Number.isSafeInteger(Number(effectiveWid)) && Number(effectiveWid) > 0 ? Number(effectiveWid) : null;
  const widKey = validWid !== null ? `intake_ws_${validWid}` : null;
  const intakeEntries = widKey
    ? (Array.isArray(keywordRows) ? keywordRows : [])
        .map((row) => safeNormalizeMetadata(row?.metadata)?.[widKey])
        .filter((m) => m && typeof m === 'object' && !Array.isArray(m))
    : [];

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
  const [trackedCntRows, watchlistCntRows, newbornCntRows] = await Promise.all([
    workspaceId !== null
      ? sql`
          SELECT COUNT(DISTINCT ctp.pin_id)::int AS total
          FROM campaign_tracked_pins ctp
          JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ctp.workspace_id
          WHERE ctp.is_active = TRUE
            AND kf.workspace_id = ${workspaceId}
            AND ${activeVelocityCampaignFilterSql(sql, 'kf')};
        `
      : sql`
          SELECT COUNT(DISTINCT ctp.pin_id)::int AS total
          FROM campaign_tracked_pins ctp
          JOIN keyword_folders kf ON kf.id = ctp.folder_id AND kf.workspace_id = ctp.workspace_id
          WHERE ctp.is_active = TRUE
            AND ${activeVelocityCampaignFilterSql(sql, 'kf')};
        `,
    workspaceId !== null
      ? sql`
          SELECT COUNT(DISTINCT entity_key)::int AS total
          FROM workspace_watchlist
          WHERE entity_type = 'pin'
            AND is_paused = FALSE
            AND workspace_id = ${workspaceId};
        `
      : sql`
          SELECT COUNT(DISTINCT entity_key)::int AS total
          FROM workspace_watchlist
          WHERE entity_type = 'pin'
            AND is_paused = FALSE;
        `,
    workspaceId !== null
      ? sql`
          SELECT COUNT(DISTINCT wnp.pin_id)::int AS total
          FROM workspace_newborn_pins wnp
          LEFT JOIN keyword_folders kf ON kf.id = wnp.folder_id AND kf.workspace_id = wnp.workspace_id
          WHERE wnp.stage IN ('discovered', 'watchlist', 'promoted')
            AND wnp.workspace_id = ${workspaceId}
            AND (wnp.folder_id IS NULL OR ${activeVelocityCampaignFilterSql(sql, 'kf')});
        `
      : sql`
          SELECT COUNT(DISTINCT wnp.pin_id)::int AS total
          FROM workspace_newborn_pins wnp
          LEFT JOIN keyword_folders kf ON kf.id = wnp.folder_id AND kf.workspace_id = wnp.workspace_id
          WHERE wnp.stage IN ('discovered', 'watchlist', 'promoted')
            AND (wnp.folder_id IS NULL OR ${activeVelocityCampaignFilterSql(sql, 'kf')});
        `
  ]);

  return {
    campaignTrackedPinsCount: Number(trackedCntRows?.[0]?.total || 0),
    watchlistPinsCount: Number(watchlistCntRows?.[0]?.total || 0),
    newbornInboxPinsCount: Number(newbornCntRows?.[0]?.total || 0)
  };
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
  try {
    const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
    const rows = await sql`
      SELECT COUNT(DISTINCT pin_id)::int AS total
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
      ) folder_pins;
    `;
    return Number(rows?.[0]?.total || 0);
  } catch (_) {
    return 0;
  }
}

/**
 * Counts distinct existing SERP vault pins for a single keyword (for right-sized Mode B sharding).
 */
export async function fetchKeywordExistingPinCount(sql, { keywordId, workspaceId = null } = {}) {
  if (typeof sql !== 'function' || !keywordId) return 0;
  try {
    const wid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
    const rows = await sql`
      SELECT COUNT(DISTINCT pin_id)::int AS total
      FROM keyword_serp_positions
      WHERE keyword_id = ${keywordId}
        AND (${wid}::int IS NULL OR workspace_id = ${wid}::int);
    `;
    return Number(rows?.[0]?.total || 0);
  } catch (_) {
    return 0;
  }
}

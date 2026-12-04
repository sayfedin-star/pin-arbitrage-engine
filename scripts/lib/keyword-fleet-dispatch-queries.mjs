/**
 * scripts/lib/keyword-fleet-dispatch-queries.mjs
 *
 * Database queries & pause/quota guards for Stage 0 `keyword-fleet-dispatch.mjs`.
 * - Gates active SERP campaigns via `activeSerpCampaignFilterSql(sql, 'kf')`.
 * - Gates Velocity tracking counts via `activeVelocityCampaignFilterSql(sql, 'kf')`.
 * - Inherits SERP Top-N via `COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 20)`.
 */

import { safeNormalizeMetadata, computePagesForQuota } from '../../src/modules/keywords/service.mjs';
import {
  activeSerpCampaignFilterSql,
  activeVelocityCampaignFilterSql,
  isCampaignFolderMetadataPaused
} from '../../src/lib/sql-guards.mjs';

export function clampSerpTopN(value, fallback = 20) {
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

export async function ensureKeywordRow(sql, kwStr, defaultTargetPins, workspaceId = null) {
  let [row] = await sql`
    SELECT id, keyword, category, target_pin_count, is_active, metadata
    FROM tracked_keywords WHERE LOWER(keyword) = ${kwStr};
  `;
  if (row) {
    if (!row.is_active) {
      await sql`
        UPDATE tracked_keywords
        SET is_active = TRUE, updated_at = NOW()
        WHERE id = ${row.id}
          AND NOT EXISTS (
            SELECT 1
            FROM keyword_folder_items kfi
            JOIN keyword_folders kf ON kf.id = kfi.folder_id
            WHERE kfi.keyword_id = ${row.id}
              AND COALESCE(kf.workspace_id, 1) <> COALESCE(${workspaceId}::int, 1)
          );
      `;
    }
    return row;
  }
  const defaultPages = computePagesForQuota(defaultTargetPins);
  [row] = await sql`
    INSERT INTO tracked_keywords (keyword, category, target_pin_count, crawl_pages_limit, inspection_mode, is_active)
    VALUES (${kwStr}, 'General', ${defaultTargetPins}, ${defaultPages}, 'full_catalog', TRUE)
    ON CONFLICT (keyword) DO UPDATE SET is_active = TRUE, updated_at = NOW()
    RETURNING id, keyword, category, target_pin_count, metadata;
  `;
  return row || null;
}

export function resolveStage0ExpansionConfig(env = {}, keywordRows = [], effectiveWid = 1) {
  const explicitEnv = String(env?.RUN_KEYWORD_EXPANSION ?? '').trim().toLowerCase();
  const widKey = `intake_ws_${Number(effectiveWid) || 1}`;
  const intakeEntries = (Array.isArray(keywordRows) ? keywordRows : [])
    .map((row) => safeNormalizeMetadata(row?.metadata)?.[widKey])
    .filter((m) => m && typeof m === 'object' && !Array.isArray(m));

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

export async function resolveKeywordCampaignSwitches(sql, kwLower, workspaceId = null) {
  const rows = workspaceId !== null
    ? await sql`
        SELECT
          COUNT(*) FILTER (WHERE COALESCE(kf.workspace_id, 1) = ${workspaceId})::int AS linked_count,
          COUNT(*)::int AS total_linked_count,
          COALESCE(BOOL_OR(${activeSerpCampaignFilterSql(sql, 'kf')}) FILTER (WHERE COALESCE(kf.workspace_id, 1) = ${workspaceId}), FALSE) AS has_active_serp,
          COALESCE(BOOL_OR(${activeVelocityCampaignFilterSql(sql, 'kf')}) FILTER (WHERE COALESCE(kf.workspace_id, 1) = ${workspaceId}), FALSE) AS has_active_velocity
        FROM tracked_keywords tk
        JOIN keyword_folder_items kfi ON kfi.keyword_id = tk.id
        JOIN keyword_folders kf ON kf.id = kfi.folder_id
        WHERE LOWER(tk.keyword) = ${kwLower};
      `
    : await sql`
        SELECT
          COUNT(*)::int AS linked_count,
          COUNT(*)::int AS total_linked_count,
          COALESCE(BOOL_OR(${activeSerpCampaignFilterSql(sql, 'kf')}), FALSE) AS has_active_serp,
          COALESCE(BOOL_OR(${activeVelocityCampaignFilterSql(sql, 'kf')}), FALSE) AS has_active_velocity
        FROM tracked_keywords tk
        JOIN keyword_folder_items kfi ON kfi.keyword_id = tk.id
        JOIN keyword_folders kf ON kf.id = kfi.folder_id
        WHERE LOWER(tk.keyword) = ${kwLower};
      `;
  const row = rows?.[0];
  const linkedCount = Number(row?.linked_count || 0);
  const totalLinkedCount = Number(row?.total_linked_count || 0);
  if (linkedCount === 0) {
    if (workspaceId !== null && (totalLinkedCount > 0 || Number(workspaceId) !== 1)) {
      return { serpAllowed: false, velocityAllowed: false, blocked: true, foreignBlocked: true };
    }
    return { serpAllowed: true, velocityAllowed: true, blocked: false, foreignBlocked: false };
  }
  const serpAllowed = row?.has_active_serp === true;
  const velocityAllowed = row?.has_active_velocity === true;
  return { serpAllowed, velocityAllowed, blocked: !serpAllowed && !velocityAllowed, foreignBlocked: false };
}

export async function resolveKeywordEffectiveSerpTopN(sql, keywordId, fallback = 20) {
  const rows = await sql`
    SELECT MAX(COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 20))::int AS effective_serp_top_n
    FROM keyword_folder_items kfi
    JOIN keyword_folders kf ON kf.id = kfi.folder_id
    LEFT JOIN workspace_settings ws ON ws.workspace_id = COALESCE(kf.workspace_id, 1)
    WHERE kfi.keyword_id = ${keywordId}
      AND ${activeSerpCampaignFilterSql(sql, 'kf')};
  `;
  const raw = rows?.[0]?.effective_serp_top_n;
  return raw !== null && raw !== undefined ? clampSerpTopN(raw, fallback) : fallback;
}

export async function fetchActiveSerpKeywords(sql, { workspaceId = null, globalFallbackSerpPins = 20 } = {}) {
  return workspaceId !== null
    ? await sql`
        SELECT
          tk.id, tk.keyword, tk.category, tk.target_pin_count,
          COALESCE((
            SELECT MAX(COALESCE(kfi2.serp_top_n, kf2.serp_top_n, ws2.default_serp_top_n, 20))::int
            FROM keyword_folder_items kfi2
            JOIN keyword_folders kf2 ON kf2.id = kfi2.folder_id
            LEFT JOIN workspace_settings ws2 ON ws2.workspace_id = COALESCE(kf2.workspace_id, 1)
            WHERE kfi2.keyword_id = tk.id
              AND COALESCE(kf2.workspace_id, 1) = ${workspaceId}
              AND ${activeSerpCampaignFilterSql(sql, 'kf2')}
          ), ${globalFallbackSerpPins})::int AS effective_serp_top_n
        FROM tracked_keywords tk
        WHERE tk.is_active = TRUE
          AND (
            (${workspaceId}::int = 1 AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.keyword_id = tk.id))
            OR EXISTS (
              SELECT 1
              FROM keyword_folder_items kfi
              JOIN keyword_folders kf ON kf.id = kfi.folder_id
              WHERE kfi.keyword_id = tk.id
                AND COALESCE(kf.workspace_id, 1) = ${workspaceId}
                AND ${activeSerpCampaignFilterSql(sql, 'kf')}
            )
          )
        ORDER BY tk.last_crawled_at ASC NULLS FIRST, tk.id ASC;
      `
    : await sql`
        SELECT
          tk.id, tk.keyword, tk.category, tk.target_pin_count,
          COALESCE((
            SELECT MAX(COALESCE(kfi2.serp_top_n, kf2.serp_top_n, ws2.default_serp_top_n, 20))::int
            FROM keyword_folder_items kfi2
            JOIN keyword_folders kf2 ON kf2.id = kfi2.folder_id
            LEFT JOIN workspace_settings ws2 ON ws2.workspace_id = COALESCE(kf2.workspace_id, 1)
            WHERE kfi2.keyword_id = tk.id
              AND ${activeSerpCampaignFilterSql(sql, 'kf2')}
          ), ${globalFallbackSerpPins})::int AS effective_serp_top_n
        FROM tracked_keywords tk
        WHERE tk.is_active = TRUE
          AND (
            NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.keyword_id = tk.id)
            OR EXISTS (
              SELECT 1
              FROM keyword_folder_items kfi
              JOIN keyword_folders kf ON kf.id = kfi.folder_id
              WHERE kfi.keyword_id = tk.id
                AND ${activeSerpCampaignFilterSql(sql, 'kf')}
            )
          )
        ORDER BY tk.last_crawled_at ASC NULLS FIRST, tk.id ASC;
      `;
}

export async function fetchActiveVelocityKeywords(sql, { workspaceId = null } = {}) {
  return workspaceId !== null
    ? await sql`
        SELECT tk.id, tk.keyword, tk.category, tk.target_pin_count
        FROM tracked_keywords tk
        WHERE tk.is_active = TRUE
          AND (
            (${workspaceId}::int = 1 AND NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.keyword_id = tk.id))
            OR EXISTS (
              SELECT 1
              FROM keyword_folder_items kfi
              JOIN keyword_folders kf ON kf.id = kfi.folder_id
              WHERE kfi.keyword_id = tk.id
                AND COALESCE(kf.workspace_id, 1) = ${workspaceId}
                AND ${activeVelocityCampaignFilterSql(sql, 'kf')}
            )
          )
        ORDER BY tk.id ASC;
      `
    : await sql`
        SELECT tk.id, tk.keyword, tk.category, tk.target_pin_count
        FROM tracked_keywords tk
        WHERE tk.is_active = TRUE
          AND (
            NOT EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.keyword_id = tk.id)
            OR EXISTS (
              SELECT 1
              FROM keyword_folder_items kfi
              JOIN keyword_folders kf ON kf.id = kfi.folder_id
              WHERE kfi.keyword_id = tk.id
                AND ${activeVelocityCampaignFilterSql(sql, 'kf')}
            )
          )
        ORDER BY tk.id ASC;
      `;
}

export async function fetchStandaloneVelocityCounts(sql, workspaceId = null) {
  const [trackedCntRows, watchlistCntRows, newbornCntRows] = await Promise.all([
    (workspaceId !== null
      ? sql`
          SELECT COUNT(DISTINCT ctp.pin_id)::int AS total
          FROM campaign_tracked_pins ctp
          JOIN keyword_folders kf ON kf.id = ctp.folder_id
          WHERE ctp.is_active = TRUE
            AND COALESCE(kf.workspace_id, 1) = ${workspaceId}
            AND ${activeVelocityCampaignFilterSql(sql, 'kf')};
        `
      : sql`
          SELECT COUNT(DISTINCT ctp.pin_id)::int AS total
          FROM campaign_tracked_pins ctp
          JOIN keyword_folders kf ON kf.id = ctp.folder_id
          WHERE ctp.is_active = TRUE
            AND ${activeVelocityCampaignFilterSql(sql, 'kf')};
        `).catch(() => [{ total: 0 }]),
    (workspaceId !== null
      ? sql`
          SELECT COUNT(DISTINCT entity_key)::int AS total
          FROM workspace_watchlist
          WHERE entity_type = 'pin'
            AND COALESCE(is_paused, FALSE) = FALSE
            AND COALESCE(workspace_id, 1) = ${workspaceId};
        `
      : sql`
          SELECT COUNT(DISTINCT entity_key)::int AS total
          FROM workspace_watchlist
          WHERE entity_type = 'pin'
            AND COALESCE(is_paused, FALSE) = FALSE;
        `).catch(() => [{ total: 0 }]),
    (workspaceId !== null
      ? sql`
          SELECT COUNT(DISTINCT wnp.pin_id)::int AS total
          FROM workspace_newborn_pins wnp
          LEFT JOIN keyword_folders kf ON kf.id = wnp.folder_id
          WHERE wnp.stage IN ('discovered', 'watchlist', 'promoted')
            AND wnp.workspace_id = ${workspaceId}
            AND (wnp.folder_id IS NULL OR ${activeVelocityCampaignFilterSql(sql, 'kf')});
        `
      : sql`
          SELECT COUNT(DISTINCT wnp.pin_id)::int AS total
          FROM workspace_newborn_pins wnp
          LEFT JOIN keyword_folders kf ON kf.id = wnp.folder_id
          WHERE wnp.stage IN ('discovered', 'watchlist', 'promoted')
            AND (wnp.folder_id IS NULL OR ${activeVelocityCampaignFilterSql(sql, 'kf')});
        `).catch(() => [{ total: 0 }])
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
          COALESCE(kf.workspace_id, 1)::int AS workspace_id,
          COALESCE(ws.default_serp_top_n, 20)::int AS workspace_default_serp_top_n
        FROM keyword_folders kf
        LEFT JOIN workspace_settings ws ON ws.workspace_id = COALESCE(kf.workspace_id, 1)
        WHERE kf.id = ${folderId} AND COALESCE(kf.workspace_id, 1) = ${workspaceId}
        LIMIT 1;
      `
    : await sql`
        SELECT
          kf.id, kf.name, kf.description, kf.metadata,
          kf.serp_top_n, kf.serp_crawl_enabled, kf.velocity_tracking_enabled,
          COALESCE(kf.workspace_id, 1)::int AS workspace_id,
          COALESCE(ws.default_serp_top_n, 20)::int AS workspace_default_serp_top_n
        FROM keyword_folders kf
        LEFT JOIN workspace_settings ws ON ws.workspace_id = COALESCE(kf.workspace_id, 1)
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
              tk.id, tk.keyword, tk.category, tk.target_pin_count, tk.last_crawled_at,
              COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 20)::int AS effective_serp_top_n
            FROM keyword_folder_items kfi
            JOIN keyword_folders kf ON kf.id = kfi.folder_id
            LEFT JOIN workspace_settings ws ON ws.workspace_id = COALESCE(kf.workspace_id, 1)
            JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
            WHERE kfi.folder_id = ${folderId}
              AND LOWER(tk.keyword) = ANY(${scopedTerms})
              AND ${activeSerpCampaignFilterSql(sql, 'kf')}
            ORDER BY tk.last_crawled_at ASC NULLS FIRST, kfi.added_at ASC;
          `
        : sql`
            SELECT
              tk.id, tk.keyword, tk.category, tk.target_pin_count, tk.last_crawled_at,
              COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 20)::int AS effective_serp_top_n
            FROM keyword_folder_items kfi
            JOIN keyword_folders kf ON kf.id = kfi.folder_id
            LEFT JOIN workspace_settings ws ON ws.workspace_id = COALESCE(kf.workspace_id, 1)
            JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
            WHERE kfi.folder_id = ${folderId}
              AND ${activeSerpCampaignFilterSql(sql, 'kf')}
            ORDER BY tk.last_crawled_at ASC NULLS FIRST, kfi.added_at ASC;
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
              AND ${activeVelocityCampaignFilterSql(sql, 'kf')}
            ORDER BY tk.id ASC;
          `)
      : Promise.resolve([])
  ]);
}

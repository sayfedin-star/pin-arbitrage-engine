/**
 * src/routes/domains-helpers.mjs
 *
 * Workspace domain allowlist resolution (`workspace_watchlist`, `folder_pinned_domains`,
 * `campaign_tracked_pins`, `keyword_serp_positions`, `workspace_newborn_pins`,
 * `workspace_creator_tracked_pins`, active full_sweep `competitor_board_pins`, and
 * hydrated linkless `uploaded by user`), scope validators, overview KPI recomputation,
 * and cache invalidation helpers for `src/routes/domains.mjs`.
 */

import { isTransientPgConnectionError } from '../db/client.mjs';
import { assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import { assertKeywordInWorkspace } from '../modules/keywords/displaced-and-tombstones.mjs';
import { invalidateWorkspaceEdgeCache, redactSecrets } from '../http/security-and-response.mjs';

export function isOrganicVaultName(rawValue) {
  const s = String(rawValue || '').trim().toLowerCase();
  return s === 'uploaded by user' || s === 'uploaded-by-user' || s === 'organic';
}

function normalizeDomainKey(rawValue) {
  const clean = String(rawValue || '').trim().toLowerCase();
  if (clean === 'uploaded by user' || clean === 'uploaded-by-user' || clean === 'organic') {
    return 'uploaded by user';
  }
  return clean.replace(/^www\./, '');
}

export function getErrorStatus(err, fallback = 500) {
  for (const candidate of [err?.status, err?.statusCode]) {
    const status = Number(candidate);
    if (Number.isInteger(status) && status >= 400 && status < 600) return status;
  }
  if (isTransientPgConnectionError(err)) return 503;
  return fallback;
}

export async function validateFolderScope(sql, rawFolderId, numericWid) {
  if (rawFolderId === null || rawFolderId === undefined) return null;
  const trimmed = String(rawFolderId).trim();
  if (!trimmed) return null;
  const fid = Number(trimmed);
  if (!Number.isInteger(fid) || fid <= 0) {
    const err = new Error('Valid numeric folder_id is required.');
    err.status = 400;
    throw err;
  }
  await assertFolderInWorkspace(sql, fid, numericWid);
  return fid;
}

export async function validateKeywordScope(sql, rawKeywordId, numericWid) {
  if (rawKeywordId === null || rawKeywordId === undefined) return null;
  const trimmed = String(rawKeywordId).trim();
  if (!trimmed) return null;
  const kid = Number(trimmed);
  if (!Number.isInteger(kid) || kid <= 0) {
    const err = new Error('Valid numeric keyword_id is required.');
    err.status = 400;
    throw err;
  }
  await assertKeywordInWorkspace(sql, kid, numericWid);
  return kid;
}

/**
 * Resolves the exact set of normalized domains owned by `numericWid` across all V6 surfaces:
 * - Excludes third-party repins (`COALESCE(ump.is_repin, FALSE) = FALSE`)
 * - Gates `competitor_board_pins` strictly by active, unpaused `full_sweep` watchlist enrollment
 * - Excludes discarded newborn pins (`stage <> 'discarded'`)
 * - Includes `'uploaded by user'` iff the workspace owns >= 1 hydrated linkless non-repin pin
 */
export async function queryAllowedDomainSet(sql, numericWid) {
  const runSafe = async (label, promise) => {
    try {
      return await promise;
    } catch (err) {
      console.warn(`[domains-route] ${label} query error:`, redactSecrets(err?.message || String(err)));
      throw err;
    }
  };

  const [
    watchRows,
    watchPinRows,
    pinnedRows,
    trackedRows,
    serpRows,
    newbornRows,
    creatorTrackedRows,
    creatorRows
  ] = await Promise.all([
    runSafe('workspace_watchlist', sql`
      SELECT LOWER(TRIM(entity_key)) AS dom
      FROM workspace_watchlist
      WHERE workspace_id = ${numericWid}
        AND entity_type = 'domain'
        AND entity_key IS NOT NULL;
    `),
    runSafe('workspace_watchlist_pins', sql`
      SELECT DISTINCT
        CASE
          WHEN ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' THEN LOWER(TRIM(ump.clean_domain))
          WHEN ump.clean_domain IS NULL AND COALESCE(ump.is_linkless, FALSE) = TRUE AND COALESCE(ump.is_hydrated, FALSE) = TRUE THEN 'uploaded by user'
          ELSE NULL
        END AS dom
      FROM workspace_watchlist ww
      JOIN universal_master_pins ump ON ump.pin_id = ww.entity_key
      WHERE ww.workspace_id = ${numericWid}
        AND ww.entity_type = 'pin'
        AND COALESCE(ump.is_repin, FALSE) = FALSE;
    `),
    runSafe('folder_pinned_domains', sql`
      SELECT DISTINCT LOWER(TRIM(fpd.domain)) AS dom
      FROM folder_pinned_domains fpd
      JOIN keyword_folders kf ON kf.id = fpd.folder_id
      WHERE kf.workspace_id = ${numericWid}
        AND fpd.domain IS NOT NULL;
    `),
    runSafe('campaign_tracked_pins', sql`
      SELECT DISTINCT
        CASE
          WHEN ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' THEN LOWER(TRIM(ump.clean_domain))
          WHEN ump.clean_domain IS NULL AND COALESCE(ump.is_linkless, FALSE) = TRUE AND COALESCE(ump.is_hydrated, FALSE) = TRUE THEN 'uploaded by user'
          ELSE NULL
        END AS dom
      FROM campaign_tracked_pins ctp
      JOIN universal_master_pins ump ON ump.pin_id = ctp.pin_id
      WHERE ctp.workspace_id = ${numericWid}
        AND ctp.is_active = TRUE
        AND COALESCE(ump.is_repin, FALSE) = FALSE;
    `),
    runSafe('keyword_serp_positions', sql`
      SELECT DISTINCT
        CASE
          WHEN ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' THEN LOWER(TRIM(ump.clean_domain))
          WHEN ump.clean_domain IS NULL AND COALESCE(ump.is_linkless, FALSE) = TRUE AND COALESCE(ump.is_hydrated, FALSE) = TRUE THEN 'uploaded by user'
          ELSE NULL
        END AS dom
      FROM keyword_serp_positions ksp
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE ksp.workspace_id = ${numericWid}
        AND COALESCE(ump.is_repin, FALSE) = FALSE
        AND (
          EXISTS (
            SELECT 1 FROM keyword_folder_items kfi
            JOIN keyword_folders kf ON kf.id = kfi.folder_id
            WHERE kfi.keyword_id = ksp.keyword_id AND kf.workspace_id = ${numericWid}
          )
          OR EXISTS (
            SELECT 1 FROM workspace_keywords wk
            WHERE wk.workspace_id = ${numericWid} AND wk.keyword_id = ksp.keyword_id
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${numericWid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        );
    `),
    runSafe('workspace_newborn_pins', sql`
      SELECT DISTINCT
        CASE
          WHEN ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' THEN LOWER(TRIM(ump.clean_domain))
          WHEN ump.clean_domain IS NULL AND COALESCE(ump.is_linkless, FALSE) = TRUE AND COALESCE(ump.is_hydrated, FALSE) = TRUE THEN 'uploaded by user'
          ELSE NULL
        END AS dom
      FROM workspace_newborn_pins wnp
      JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
      WHERE wnp.workspace_id = ${numericWid}
        AND wnp.stage <> 'discarded'
        AND COALESCE(ump.is_repin, FALSE) = FALSE;
    `),
    runSafe('workspace_creator_tracked_pins', sql`
      SELECT DISTINCT
        CASE
          WHEN ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' THEN LOWER(TRIM(ump.clean_domain))
          WHEN ump.clean_domain IS NULL AND COALESCE(ump.is_linkless, FALSE) = TRUE AND COALESCE(ump.is_hydrated, FALSE) = TRUE THEN 'uploaded by user'
          ELSE NULL
        END AS dom
      FROM workspace_creator_tracked_pins wctp
      JOIN universal_master_pins ump ON ump.pin_id = wctp.pin_id
      WHERE wctp.workspace_id = ${numericWid}
        AND wctp.is_active = TRUE
        AND COALESCE(ump.is_repin, FALSE) = FALSE;
    `),
    runSafe('competitor_board_pins', sql`
      SELECT DISTINCT
        CASE
          WHEN ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' THEN LOWER(TRIM(ump.clean_domain))
          WHEN ump.clean_domain IS NULL AND COALESCE(ump.is_linkless, FALSE) = TRUE AND COALESCE(ump.is_hydrated, FALSE) = TRUE THEN 'uploaded by user'
          ELSE NULL
        END AS dom
      FROM workspace_watchlist ww_fs
      JOIN competitor_profiles cp ON LOWER(cp.username) = LOWER(ww_fs.entity_key)
      JOIN competitor_board_pins cbp ON cbp.competitor_id = cp.id
      JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
      WHERE ww_fs.workspace_id = ${numericWid}
        AND ww_fs.entity_type = 'creator'
        AND ww_fs.sweep_mode = 'full_sweep'
        AND ww_fs.is_paused = FALSE
        AND COALESCE(ump.is_repin, FALSE) = FALSE;
    `)
  ]);

  const allowed = new Set();
  for (const list of [watchRows, watchPinRows, pinnedRows, trackedRows, serpRows, newbornRows, creatorTrackedRows, creatorRows]) {
    for (const r of (list || [])) {
      const d = normalizeDomainKey(r?.dom);
      if (d) allowed.add(d);
    }
  }
  return allowed;
}

/**
 * Single-query membership probe verifying whether `cleanDomain` belongs to `numericWid`
 * across all 8 V6 surfaces (replaces 8-slot `queryAllowedDomainSet` on single-domain endpoints).
 */
export async function queryIsDomainAllowedInWorkspace(sql, numericWid, cleanDomain) {
  const targetDomain = normalizeDomainKey(cleanDomain);
  if (!targetDomain) return false;
  const isOrganic = targetDomain === 'uploaded by user';
  const wwwDomain = `www.${targetDomain}`;

  const rows = await sql`
    SELECT (
      (${!isOrganic}::boolean AND EXISTS (
        SELECT 1 FROM workspace_watchlist ww
        WHERE ww.workspace_id = ${numericWid}
          AND ww.entity_type = 'domain'
          AND ww.entity_key IS NOT NULL
          AND LOWER(TRIM(ww.entity_key)) IN (${targetDomain}, ${wwwDomain})
      ))
      OR (${!isOrganic}::boolean AND EXISTS (
        SELECT 1 FROM folder_pinned_domains fpd
        JOIN keyword_folders kf ON kf.id = fpd.folder_id
        WHERE kf.workspace_id = ${numericWid}
          AND fpd.domain IS NOT NULL
          AND LOWER(TRIM(fpd.domain)) IN (${targetDomain}, ${wwwDomain})
      ))
      OR EXISTS (
        SELECT 1 FROM universal_master_pins ump
        WHERE COALESCE(ump.is_repin, FALSE) = FALSE
          AND (
            (${isOrganic}::boolean AND ump.clean_domain IS NULL AND COALESCE(ump.is_linkless, FALSE) = TRUE AND COALESCE(ump.is_hydrated, FALSE) = TRUE)
            OR (${!isOrganic}::boolean AND ump.clean_domain IN (${targetDomain}, ${wwwDomain}))
          )
          AND (
            EXISTS (
              SELECT 1 FROM workspace_watchlist ww_p
              WHERE ww_p.workspace_id = ${numericWid}
                AND ww_p.entity_type = 'pin'
                AND ww_p.entity_key = ump.pin_id
            )
            OR EXISTS (
              SELECT 1 FROM campaign_tracked_pins ctp
              WHERE ctp.workspace_id = ${numericWid}
                AND ctp.pin_id = ump.pin_id
                AND ctp.is_active = TRUE
            )
            OR EXISTS (
              SELECT 1 FROM keyword_serp_positions ksp
              WHERE ksp.workspace_id = ${numericWid}
                AND ksp.pin_id = ump.pin_id
                AND (
                  EXISTS (
                    SELECT 1 FROM keyword_folder_items kfi
                    JOIN keyword_folders kf ON kf.id = kfi.folder_id
                    WHERE kfi.keyword_id = ksp.keyword_id AND kf.workspace_id = ${numericWid}
                  )
                  OR EXISTS (
                    SELECT 1 FROM workspace_keywords wk
                    WHERE wk.workspace_id = ${numericWid} AND wk.keyword_id = ksp.keyword_id
                  )
                )
                AND NOT EXISTS (
                  SELECT 1 FROM keyword_ignored_pins kip
                  WHERE kip.workspace_id = ${numericWid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
                )
            )
            OR EXISTS (
              SELECT 1 FROM workspace_newborn_pins wnp
              WHERE wnp.workspace_id = ${numericWid}
                AND wnp.pin_id = ump.pin_id
                AND wnp.stage <> 'discarded'
            )
            OR EXISTS (
              SELECT 1 FROM workspace_creator_tracked_pins wctp
              WHERE wctp.workspace_id = ${numericWid}
                AND wctp.pin_id = ump.pin_id
                AND wctp.is_active = TRUE
            )
            OR EXISTS (
              SELECT 1 FROM competitor_board_pins cbp
              JOIN competitor_profiles cp ON cp.id = cbp.competitor_id
              JOIN workspace_watchlist ww_fs
                ON ww_fs.workspace_id = ${numericWid}
               AND ww_fs.entity_type = 'creator'
               AND ww_fs.sweep_mode = 'full_sweep'
               AND ww_fs.is_paused = FALSE
               AND LOWER(ww_fs.entity_key) = LOWER(cp.username)
              WHERE cbp.pin_id = ump.pin_id
            )
          )
      )
    ) AS allowed;
  `;

  return Boolean(Array.isArray(rows) && rows[0]?.allowed);
}

export async function queryPinnedDomainSet(sql, numericWid, validatedFolderId) {
  try {
    const rows = validatedFolderId
      ? await sql`
          SELECT DISTINCT LOWER(TRIM(fpd.domain)) AS dom
          FROM folder_pinned_domains fpd
          WHERE fpd.folder_id = ${validatedFolderId}
            AND fpd.domain IS NOT NULL;
        `
      : await sql`
          SELECT DISTINCT LOWER(TRIM(fpd.domain)) AS dom
          FROM folder_pinned_domains fpd
          JOIN keyword_folders kf ON kf.id = fpd.folder_id
          WHERE kf.workspace_id = ${numericWid}
            AND fpd.domain IS NOT NULL;
        `;
    const pinned = new Set();
    for (const r of (rows || [])) {
      const d = normalizeDomainKey(r?.dom);
      if (d) pinned.add(d);
    }
    return pinned;
  } catch (err) {
    console.warn('[domains-route] queryPinnedDomainSet error:', redactSecrets(err?.message || String(err)));
    throw err;
  }
}

export function buildEmptyDomainsResponse({ page, limit, workspaceId, workspaceScoped, pinnedScoped = false }) {
  return {
    overview: { total_domains: 0, top5_monopoly_pct: 0, baby_giants_count: 0, multi_account_count: 0, avg_pins_per_url: 0 },
    domains: [],
    missing_age_domains: [],
    missing_ad_domains: [],
    page,
    limit,
    total: 0,
    total_domains: 0,
    total_pages: 1,
    workspace_id: workspaceId,
    workspace_scoped: Boolean(workspaceScoped),
    pinned_scoped: Boolean(pinnedScoped)
  };
}

export async function bustDomainCaches(workspaceId = null) {
  await invalidateWorkspaceEdgeCache(workspaceId, 'domains:leaderboard', 'domains:dossier');
}
